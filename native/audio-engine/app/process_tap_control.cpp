#include "process_tap_control.h"
#include "host/clocked_fifo.h"
#include "host/io_pipeline.h"
#include "tests/null_process_tap.h"
#include <algorithm>
#include <cstring>
#include <iostream>

namespace effetune::audio {
namespace {
using Object = JsonValue::Object;
using namespace std::chrono_literals;
void send(Object object) { writeFrame(std::cout, {FrameKind::Control, std::move(object), {}}); }

} // namespace

std::unique_ptr<ProcessTap> DeviceHost::makeProcessTap(bool test) {
  if (!device_)
    return {};
  testProcessTap_ = test;
  std::unique_ptr<ProcessTap> tap;
  if (test)
    tap = std::make_unique<NullProcessTap>(DeviceCallbacks{this, render, capture, reset});
  else
    tap = device_->makeProcessTap();
  tapCapable_ = bool(tap);
  return tap;
}
std::string DeviceHost::tapOutputUid() const {
  return testProcessTap_ ? (session.isOpen() ? "null-out" : "") : device_->outputUid();
}

ProcessTapControl::ProcessTapControl(std::shared_ptr<DeviceHost> device, bool test)
    : owner_(std::move(device)), device_(*owner_), tap_(device_.makeProcessTap(test)) {}
ProcessTapControl::~ProcessTapControl() {
  current_.store(0);
  if (worker_.joinable())
    worker_.join();
}

void ProcessTapControl::report(unsigned gen, std::string_view state, std::string_view reason) {
  Object m{{"type", "inputState"},
           {"source", "processTap"},
           {"generation", double(gen)},
           {"state", std::string(state)}};
  if (!reason.empty())
    m.emplace("reason", std::string(reason == "permissionUnknown" ? "unconfirmed" : reason));
  send(std::move(m));
}

void ProcessTapControl::invalidate(const char *reason) noexcept {
  std::lock_guard lock(gate_);
  if (!current_.exchange(0))
    return;
  if (std::string_view(reason) != "localDisabled")
    device_.muteTapInput(true);
  cancelled_.store(reason);
  cancelTime_.store(ClockedFifo::nowNs());
}

void ProcessTapControl::parentGone() noexcept { invalidate("cancelled"); }

void ProcessTapControl::finishAfterEof() {
  if (!worker_.joinable())
    return;
  const auto deadline = std::chrono::steady_clock::now() + 1s;
  while (phase_.load() != Phase::Released && std::chrono::steady_clock::now() < deadline)
    std::this_thread::sleep_for(2ms);
  if (phase_.load() == Phase::Released)
    worker_.join();
  else
    // The parent has gone and the device callback has stopped. A blocked consent dialog
    // must not prolong the lifetime of the exiting sidecar. The worker owns its callback
    // context until it returns or the OS finishes the normal process exit.
    worker_.detach();
}

void ProcessTapControl::observe(Frame &frame) {
  if (!supported())
    return;
  auto &m = frame.message;
  const auto type = m.GetString("type");
  const auto gen = m.GetUInt32("generation").value_or(0);
  frame.tapSelection = 0;
  if (type == "prepareTap" && gen > lastGeneration_) {
    lastGeneration_ = gen;
    if (!busy()) {
      cancelled_.store(nullptr);
      cancelTime_.store(0);
      current_.store(gen);
      reserved_.store(gen);
    }
    return;
  }
  const auto selection = reserved_.load();
  const bool physicalLocal =
      type == "setNetworkOutputLocalDelay" && !m.GetUInt32("branch").value_or(0);
  if (physicalLocal)
    localWanted_.store(m.GetBool("localEnabled").value_or(true));
  if (type == "openSession")
    inputWanted_.store(true);
  if (type == "setInputMix")
    inputWanted_.store(m.GetBool("enabled").value_or(false));
  if (!selection)
    return;
  if (type == "stopTap") {
    if (gen == selection) {
      const bool localOff = m.GetString("reason") == "localDisabled";
      if (localOff)
        localWanted_.store(false);
      invalidate(localOff ? "localDisabled" : "cancelled");
    }
    return;
  }
  const char *reason = nullptr;
  if (physicalLocal && !localWanted_.load())
    reason = "localDisabled";
  else if (type == "openSession" || type == "closeSession" || type == "stopStream" ||
           type == "replaceInput" || type == "testDeviceReset" || type == "startParallel")
    reason = "outputChanged";
  else if ((type == "setNetworkReceiveSession" && m.GetBool("active").value_or(false)) ||
           (type == "setInputMix" && !m.GetBool("enabled").value_or(false)) ||
           (type == "setPowerProcessingState" &&
            (m.GetString("processingDirective") == "zero-output-transport" ||
             m.GetString("processingDirective") == "force-monitoring")))
    reason = "conflict";
  if (reason) {
    frame.tapSelection = selection;
    invalidate(reason);
  }
}

bool ProcessTapControl::defer(const Frame &frame) const {
  return frame.tapSelection && frame.tapSelection == reserved_.load();
}
bool ProcessTapControl::handle(const Frame &frame) {
  const auto &m = frame.message;
  const auto type = m.GetString("type");
  if (!supported())
    return false;
  if (type == "configurePipeline") {
    // Instruments and effects that synthesize their own signal share the histories
    // with the tap, even when they start playing after capture is already active.
    if (m.GetBool("masterBypass").value_or(false))
      return false;
    const auto *plugins = m.Find("plugins");
    const auto offset = m.GetUInt32("descriptorOffset").value_or(0);
    const auto bytes = m.GetUInt32("descriptorBytes").value_or(0);
    if (!plugins || !plugins->IsArray() || offset > frame.attachment.size() ||
        bytes > frame.attachment.size() - offset || bytes != 8 + 12 * plugins->AsArray().size())
      return false;
    const auto *descriptor = frame.attachment.data() + offset;
    constexpr std::string_view sources[]{"OscillatorPlugin",
                                         "HumGeneratorPlugin",
                                         "NoiseBlenderPlugin",
                                         "SoundFontPlayerPlugin",
                                         "SFZNotePlayerPlugin",
                                         "CassetteArtifactsPlugin",
                                         "TapeArtifactsPlugin",
                                         "VinylArtifactsPlugin",
                                         "VinylSimulatorPlugin",
                                         "AMRadioSimulatorPlugin",
                                         "FMRadioSimulatorPlugin",
                                         "SWRadioSimulatorPlugin",
                                         "TVAudioSimulatorPlugin",
                                         "Vst3Plugin",
                                         "AuPlugin"};
    for (const auto &plugin : plugins->AsArray()) {
      const auto name =
          plugin.GetString("pluginType").value_or(plugin.GetString("type").value_or(""));
      if (plugin.GetBool("skip").value_or(false) ||
          std::find(std::begin(sources), std::end(sources), name) == std::end(sources))
        continue;
      // Plugin metadata and descriptor rows are joined by instance ID, not array order.
      for (unsigned i = 8; i < bytes; i += 12) {
        const auto *node = descriptor + i;
        std::uint32_t id;
        std::memcpy(&id, node, sizeof(id));
        if (plugin.GetUInt32("id") == id && node[4] && node[8]) {
          device_.preserveMixedHistory();
          return false;
        }
      }
    }
    return false;
  }
  const auto gen = m.GetUInt32("generation").value_or(0);
  if (type == "watchTapApp") {
    watchId_ = m.GetUInt32("requestId").value_or(0);
    watchIdentity_ = std::string(m.GetString("identity").value_or(""));
    skipIncarnation_ = std::string(m.GetString("skipIncarnation").value_or(""));
    refreshWatch_ = true;
    wakeSent_ = false;
    matched_.reset();
    tap_->watch(watchId_ && !watchIdentity_.empty());
  } else if (type == "listTapApps") {
    apps_ = tap_->list(device_.tapOutputUid());
    JsonValue::Array items;
    for (const auto &app : apps_)
      items.emplace_back(Object{{"token", app.token},
                                {"name", app.name},
                                {"outputName", app.outputName},
                                {"sameOutput", app.sameOutput},
                                {"identity", app.identity},
                                {"incarnation", app.incarnation}});
    send({{"type", "tapApps"},
          {"requestId", double(m.GetUInt32("requestId").value_or(0))},
          {"apps", std::move(items)}});
  } else if (type == "prepareTap") {
    if (worker_.joinable() && reserved_.load() == gen)
      return true;
    if (!gen || reserved_.load() != gen || worker_.joinable()) {
      report(gen, "failed", "cancelled");
      return true;
    }
    const auto token = std::string(m.GetString("token").value_or(""));
    const auto app =
        std::find_if(apps_.begin(), apps_.end(), [&](const TapApp &a) { return a.token == token; });
    const TapApp *entry = matched_ && matched_->token == token ? &*matched_
                          : app != apps_.end()                 ? &*app
                                                               : nullptr;
    auto *io = device_.session.io();
    const auto uid = device_.tapOutputUid();
    const char *error = nullptr;
    if (current_.load() != gen)
      error = "cancelled";
    else if (!entry)
      error = "targetEnded";
    else if (uid.empty() || !entry->sameOutput || !device_.running() || device_.recoveryId() ||
             device_.outputFormat().selectedChannels != 2)
      error = "outputChanged";
    else if (!localWanted_.load() || !io || io->appliedLocalGain.load() != 1 ||
             io->pendingDelayRequest)
      error = "localDisabled";
    else if (!inputWanted_.load() || device_.session.branch(1) || !device_.tapInputAvailable() ||
             device_.tapSourceConflict() || !device_.commandsSettled())
      error = "conflict";
    else if (!device_.tapReturnReady())
      error = "outputChanged";
    else if (!tap_->select(token))
      error = "targetEnded";
    if (error) {
      failure_ = error;
      phase_.store(Phase::Released);
    } else {
      selectedUid_ = uid;
      selectedOutputGeneration_ = device_.outputGeneration();
      selectedResetGeneration_ = device_.deviceResetGeneration();
      phase_.store(Phase::Preparing);
      start_.store(false);
      report(gen, "preparing");
      worker_ = std::thread(&ProcessTapControl::run, shared_from_this(), gen, uid);
    }
  } else if (type == "startTap") {
    if (gen && current_.load() == gen && prepared_) {
      if (device_.outputGeneration() != selectedOutputGeneration_ ||
          device_.tapOutputUid() != selectedUid_)
        invalidate("outputChanged");
      else
        start_.store(true);
    }
  } else if (type != "stopTap")
    return false;
  return true;
}

void ProcessTapControl::run(unsigned gen, std::string uid) {
  const auto selected = [&] {
    return current_.load() == gen && selectedResetGeneration_ == device_.deviceResetGeneration() &&
           localWanted_.load() && inputWanted_.load() && !device_.tapSourceConflict();
  };
  const auto readyToStart = [&] { return selected() && device_.tapReturnReady(); };
  try {
    failure_ = readyToStart() ? tap_->prepare(uid, format_) : "cancelled";
    if (failure_.empty() && (format_.selectedChannels != 2 || !format_.periodFrames ||
                             format_.sampleRate < 8000 || format_.sampleRate > 384000))
      failure_ = "inputLost";
    auto nextCheck = std::chrono::steady_clock::now();
    const auto healthy = [&] {
      if (std::chrono::steady_clock::now() >= nextCheck) {
        failure_ = tap_->health(uid);
        nextCheck = std::chrono::steady_clock::now() + 100ms;
      }
      return failure_.empty();
    };
    if (failure_.empty()) {
      phase_.store(Phase::Registered);
      while (readyToStart() && !start_.load() && healthy())
        std::this_thread::sleep_for(2ms);
    }
    if (failure_.empty() && readyToStart() && start_.load()) {
      failure_ = tap_->start(uid, readyToStart);
      if (failure_.empty()) {
        phase_.store(Phase::Started);
        auto lastInput = std::chrono::steady_clock::now();
        auto lastReturn = lastInput;
        const auto timeout = std::chrono::nanoseconds(std::max<std::uint64_t>(
            2000000000, 10000000000ULL * format_.periodFrames / format_.sampleRate));
        std::uint64_t frames = 0;
        while (selected() && device_.tapReturnAlive() && healthy()) {
          const auto now = std::chrono::steady_clock::now();
          if (const auto count = tap_->frames(); count > frames) {
            frames = count;
            lastInput = now;
            phase_.store(Phase::Flowing);
          } else if (now - lastInput >= timeout) {
            failure_ = frames ? "inputLost" : "unconfirmed";
            break;
          }
          if (device_.tapInputRendered())
            lastReturn = now;
          else if (now - lastReturn >= timeout) {
            failure_ = "inputLost";
            break;
          }
          std::this_thread::sleep_for(2ms);
        }
      }
    }
    if (failure_.empty() && current_.load() == gen)
      failure_ = "outputChanged";
  } catch (const std::exception &error) {
    std::cerr << "App audio: " << error.what() << '\n';
    failure_ = "unconfirmed";
  }
  {
    std::lock_guard lock(gate_);
    if (localWanted_.load())
      device_.muteTapInput(true);
    phase_.store(Phase::Stopping);
    std::uint64_t unset = 0;
    cancelTime_.compare_exchange_strong(unset, ClockedFifo::nowNs());
  }
  if (!tap_->stop())
    failure_ = "stopUnconfirmed";
  device_.muteTapInput(true);
  phase_.store(Phase::Released);
}

// Called by the existing control loop. HAL enumeration only follows an OS notification,
// a newly selected output, or an explicit watch request. No tap is registered while waiting.
void ProcessTapControl::pollWatch() {
  if (!watchId_ || !device_.session.isOpen())
    return;
  const auto output = device_.outputGeneration();
  if (tap_->watchChanged() || refreshWatch_ || output != watchOutput_) {
    refreshWatch_ = false;
    watchOutput_ = output;
    matched_.reset();
    auto candidates = tap_->watchList(device_.tapOutputUid());
    for (const auto &app : candidates) {
      if (app.identity != watchIdentity_)
        continue;
      if (matched_) {
        matched_.reset(); // More than one launch of the same app is ambiguous.
        return;
      }
      matched_ = app;
    }
    if (!matched_) {
      skipIncarnation_.clear();
      wakeSent_ = false;
    }
  }
  if (!matched_ || !matched_->sameOutput ||
      (!skipIncarnation_.empty() && skipIncarnation_ == matched_->incarnation) ||
      !localWanted_.load() || !inputWanted_.load() || device_.recoveryId() ||
      !device_.tapInputAvailable() || device_.session.branch(1) || device_.tapSourceConflict())
    return;
  if (!device_.running() || !device_.tapReturnReady()) {
    if (!wakeSent_) {
      wakeSent_ = true;
      send({{"type", "tapWake"}, {"requestId", double(watchId_)}});
    }
    return;
  }
  if (!device_.commandsSettled() || !device_.renderedCommands() ||
      device_.session.io()->pendingDelayRequest)
    return;
  send({{"type", "tapMatch"},
        {"requestId", double(watchId_)},
        {"token", matched_->token},
        {"name", matched_->name},
        {"outputName", matched_->outputName},
        {"incarnation", matched_->incarnation}});
  watchId_ = 0;
  tap_->watch(false);
}

void ProcessTapControl::poll() {
  const auto gen = reserved_.load();
  if (stopUnconfirmed_)
    return;
  if (!gen) {
    pollWatch();
    return;
  }
  const auto phase = phase_.load();
  const auto cancelled = cancelTime_.load();
  if (cancelled && phase != Phase::Released && ClockedFifo::nowNs() - cancelled > 1500000000) {
    stopUnconfirmed_ = true;
    report(gen, "failed", "stopUnconfirmed");
    return;
  }
  if (phase == Phase::Released) {
    if (worker_.joinable())
      worker_.join();
    if (failure_ == "stopUnconfirmed") {
      stopUnconfirmed_ = true;
      report(gen, "failed", failure_);
      return;
    }
    if (installed_ && !device_.switchTapInput({}))
      return;
    // Release ownership before the terminal reply authorizes the next selection.
    const char *reason;
    {
      std::lock_guard lock(gate_);
      reason = cancelled_.load();
      installed_ = prepared_ = processing_ = false;
      phase_.store(Phase::Idle);
      device_.muteTapInput(false);
      current_.store(0);
      reserved_.store(0);
    }
    if (failure_ == "permissionDenied" || failure_ == "permissionUnknown" ||
        failure_ == "unconfirmed")
      report(gen, "failed", failure_);
    else if (reason || failure_ == "cancelled")
      report(gen, "stopped", reason ? reason : "cancelled");
    else
      report(gen, "failed", failure_);
    failure_.clear();
    return;
  }
  if (current_.load() != gen)
    return;
  if (phase == Phase::Registered && !prepared_) {
    device_.muteTapInput(true);
    installed_ = true;
    if (!device_.switchTapInput(format_))
      return;
    prepared_ = true;
    send({{"type", "tapPrepared"}, {"generation", double(gen)}});
  }
  if (phase == Phase::Flowing && !processing_ && device_.tapInputRendered() &&
      device_.tapReturnReady()) {
    {
      std::lock_guard lock(gate_);
      if (current_.load() != gen || phase_.load() != Phase::Flowing)
        return;
      processing_ = true;
      device_.muteTapInput(false);
    }
    report(gen, "processing");
  }
}
} // namespace effetune::audio
