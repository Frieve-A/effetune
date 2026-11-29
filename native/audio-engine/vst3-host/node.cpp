// --node ...: one plug-in instance served to the audio engine (PROTOCOL 3 and 4). The main
// thread loads the plug-in, answers the control frames and owns the controller; the audio
// thread answers each shared-memory block with IAudioProcessor::process.
#include "editor.h"
#include "entry.h"
#include "midi.h"
#include "protocol/vst3_frame.h"
#include "protocol/vst3_wake.h"
#include "state.h"

#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/vstspeaker.h"
#include "public.sdk/source/common/memorystream.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <iterator>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#ifdef _WIN32
#include <io.h>
#else
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>
#endif

namespace {
using namespace effetune::vst3shm;
using namespace Steinberg;
using namespace Steinberg::Vst;
using effetune::vst3frame::JsonValue;
using Object = JsonValue::Object;

constexpr auto kHeartbeatPeriod = std::chrono::milliseconds(15);
// A state reply waits this long for the audio thread to hand the queued edits to the
// plug-in before the main thread hands them over itself.
constexpr auto kEditWait = std::chrono::milliseconds(50);
// Ruling 14: the host takes no state (getState) until this long after the processor last
// received an edit or a program change. Some plug-ins (Waves) corrupt their heap when getState
// follows an applied edit within tens of milliseconds.
constexpr auto kEditSettle = std::chrono::milliseconds(300);
using Clock = std::chrono::steady_clock;

unsigned long long number(const std::map<std::string, std::string> &options, const char *key) {
  const auto found = options.find(key);
  return found == options.end() ? 0 : std::strtoull(found->second.c_str(), nullptr, 10);
}

// H-24: the speaker arrangement for n engine channels.
SpeakerArrangement arrangement(std::uint32_t channels) {
  switch (channels) {
  case 1:
    return SpeakerArr::kMono;
  case 2:
    return SpeakerArr::kStereo;
  case 6:
    return SpeakerArr::k51;
  case 8:
    return SpeakerArr::k71Music;
  case 12:
    return SpeakerArr::k71_4;
  default:
    return (SpeakerArrangement(1) << channels) - 1;
  }
}

std::ptrdiff_t readInput(void *buffer, std::size_t size) {
#ifdef _WIN32
  DWORD got = 0;
  const DWORD chunk = size > 0x40000000 ? 0x40000000 : DWORD(size);
  return ReadFile(GetStdHandle(STD_INPUT_HANDLE), buffer, chunk, &got, nullptr) ? got : 0;
#else
  for (;;) {
    const ssize_t got = read(0, buffer, size);
    if (got >= 0 || errno != EINTR)
      return got > 0 ? got : 0;
  }
#endif
}

// The control frames leave through a private copy of stdout, and stdout itself becomes stderr,
// because plug-ins print to stdout and their text would corrupt the frames. The copy is
// close-on-exec so a child process started by a plug-in cannot keep the pipe open past our exit.
#ifdef _WIN32
HANDLE frameOutput = nullptr;

void takeOutput() {
  DuplicateHandle(GetCurrentProcess(), GetStdHandle(STD_OUTPUT_HANDLE), GetCurrentProcess(),
                  &frameOutput, 0, FALSE, DUPLICATE_SAME_ACCESS);
  SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE));
  _dup2(_fileno(stderr), _fileno(stdout));
}
#else
int frameOutput = -1;

void takeOutput() {
  frameOutput = fcntl(1, F_DUPFD_CLOEXEC, 0);
  dup2(2, 1);
}
#endif

void writeOutput(const std::vector<std::uint8_t> &bytes) {
  static std::mutex mutex;
  std::lock_guard lock(mutex);
  const auto *cursor = reinterpret_cast<const char *>(bytes.data());
  for (std::size_t left = bytes.size(); left;) {
#ifdef _WIN32
    DWORD written = 0;
    if (!WriteFile(frameOutput, cursor, DWORD(left), &written, nullptr) || !written)
      return;
#else
    const ssize_t written = write(frameOutput, cursor, left);
    if (written < 0 && errno == EINTR)
      continue;
    if (written <= 0)
      return;
#endif
    cursor += written;
    left -= std::size_t(written);
  }
}

void send(Object message, const std::vector<std::uint8_t> &bytes = {}) {
  writeOutput(effetune::vst3frame::encode(JsonValue(std::move(message)), bytes));
}

std::vector<std::uint8_t> streamBytes(MemoryStream &stream) {
  const auto *data = reinterpret_cast<const std::uint8_t *>(stream.getData());
  return std::vector<std::uint8_t>(data, data + stream.getSize());
}

// Edits and restart requests from the plug-in. Plug-ins may call these from any thread.
class Handler final : public IComponentHandler, public IComponentHandler2 {
public:
  tresult PLUGIN_API beginEdit(ParamID) override { return kResultOk; }
  tresult PLUGIN_API performEdit(ParamID id, ParamValue value) override {
    std::lock_guard lock(mutex);
    edits.emplace_back(id, value);
    ++queued;
    return kResultOk;
  }
  tresult PLUGIN_API endEdit(ParamID) override {
    edited.store(true);
    return kResultOk;
  }
  tresult PLUGIN_API restartComponent(int32 flags) override {
    restart.fetch_or(flags);
    return kResultOk;
  }
  tresult PLUGIN_API setDirty(TBool state) override {
    if (state)
      edited.store(true);
    return kResultOk;
  }
  tresult PLUGIN_API requestOpenEditor(FIDString) override { return kResultFalse; }
  tresult PLUGIN_API startGroupEdit() override { return kResultOk; }
  tresult PLUGIN_API finishGroupEdit() override { return kResultOk; }
  tresult PLUGIN_API queryInterface(const TUID iid, void **obj) override {
    QUERY_INTERFACE(iid, obj, FUnknown::iid, IComponentHandler)
    QUERY_INTERFACE(iid, obj, IComponentHandler::iid, IComponentHandler)
    QUERY_INTERFACE(iid, obj, IComponentHandler2::iid, IComponentHandler2)
    *obj = nullptr;
    return kNoInterface;
  }
  uint32 PLUGIN_API addRef() override { return 1; }
  uint32 PLUGIN_API release() override { return 1; }

  // An edit the host made: it goes to the processor but is not reported back as a
  // plug-in edit.
  void queue(ParamID id, ParamValue value) {
    std::lock_guard lock(mutex);
    edits.emplace_back(id, value);
    ++queued;
  }
  // Drops the edits a newly applied state supersedes.
  void discard() {
    std::lock_guard lock(mutex);
    edits.clear();
    markApplied(queued);
  }
  std::uint64_t pending() {
    std::lock_guard lock(mutex);
    return queued;
  }
  void markApplied(std::uint64_t count) {
    auto current = applied.load();
    while (current < count && !applied.compare_exchange_weak(current, count)) {
    }
  }

  std::mutex mutex;
  // Parameter changes for the next block: host edits and the controller's performEdit.
  std::vector<std::pair<ParamID, ParamValue>> edits;
  // Edits queued so far, and how many of them the processor has received.
  std::uint64_t queued = 0;
  std::atomic<std::uint64_t> applied{0};
  std::atomic<bool> edited{false};
  std::atomic<int32> restart{0};
};

class Node {
public:
  Node(View shm, Wake request, Wake response, std::map<std::string, std::string> options)
      : shm_(shm), request_(request), response_(response), options_(std::move(options)),
        maxFrames_(std::uint32_t(number(options_, "--max-block"))),
        channels_(std::uint32_t(number(options_, "--channels"))),
        rate_(double(number(options_, "--rate"))), offline_(options_["--mode"] == "offline") {}

  [[noreturn]] void run() {
    // The control thread wakes the event loop, so the loop exists before it starts.
    effetune::vst3host::startEvents(shm_.header().heartbeat);
    std::thread([this] { serveAudio(); }).detach();
    std::thread([this] { readControl(); }).detach();
    for (;;) {
      shm_.header().heartbeat.fetch_add(1, std::memory_order_relaxed);
      effetune::vst3host::waitEvents(waitTime());
      std::deque<effetune::vst3frame::Message> frames;
      {
        std::lock_guard lock(mutex_);
        frames.swap(inbox_);
      }
      for (auto &frame : frames)
        handle(frame);
      if (editor_.takeClosed())
        send({{"type", "editorClosed"}});
      if (loaded_)
        service();
    }
  }

private:
  // The engine's closed stdin ends the host from this thread, because the main thread may be
  // hung in the plug-in. The exit skips deactivation and the plug-in libraries' unload code,
  // either of which a hung or misbehaving plug-in can block. On Windows _Exit still runs
  // ExitProcess, whose DLL detach notifications can fault or block in a plug-in;
  // TerminateProcess skips them.
  [[noreturn]] void readControl() {
    effetune::vst3frame::Message frame;
    while (effetune::vst3frame::decode(readInput, frame)) {
      {
        std::lock_guard lock(mutex_);
        inbox_.push_back(std::move(frame));
      }
      effetune::vst3host::wakeEvents();
    }
#ifdef _WIN32
    TerminateProcess(GetCurrentProcess(), 0);
#endif
    std::_Exit(0);
  }

  void handle(effetune::vst3frame::Message &frame) {
    const auto type = frame.json.GetString("type").value_or("");
    const double rev = frame.json.GetNumber("rev").value_or(0);
    if (type == "hello") {
      // The plug-in starts at its defaults, which the engine's revision may already name.
      rev_ = rev;
      const char *failure = load();
      if (failure)
        fail(failure);
      else
        sendReady();
    } else if (type == "configure") {
      // The engine's channel count changed: reload in place with the current state.
      const auto channels = std::uint32_t(frame.json.GetNumber("channels").value_or(0));
      const auto state = loaded_ ? captureState() : std::vector<std::uint8_t>();
      channels_ = channels;
      if (!found_ || !channels || channels > kMaxChannels)
        fail(found_ ? "channels" : "load");
      else if (reload(loaded_ ? &state : nullptr))
        sendReady();
    } else if (!loaded_) {
      if (type == "setState")
        send({{"type", "stateApplied"}, {"rev", rev}, {"ok", false}});
      else if (type == "presetImport")
        send(withRequest(frame, {{"type", "presetResult"}, {"ok", false}, {"reason", "notReady"}}));
      else if (type == "presetExport")
        send(withRequest(frame, {{"type", "presetData"}, {"ok", false}}));
    } else if (type == "editor") {
      // The owner window's native handle, in decimal.
      const std::string owner(frame.json.GetString("owner").value_or(""));
      if (!frame.json.GetBool("open").value_or(false))
        closeEditor();
      else if (!controller_ ||
               !editor_.open(*controller_, classInfo_.name(),
                             {frame.json.GetBool("dark").value_or(true),
                              std::uint32_t(frame.json.GetNumber("background").value_or(0x171717))},
                             std::strtoull(owner.c_str(), nullptr, 10)))
        send({{"type", "editorClosed"}});
    } else if (type == "setState") {
      const bool ok = applyState(frame.bytes);
      settleHostState();
      send({{"type", "stateApplied"}, {"rev", rev}, {"ok", ok}});
      // A rejected state leaves the plug-in at its previous revision.
      if (ok)
        rev_ = rev;
    } else if (type == "getState") {
      Object reply = withRequest(frame, {{"type", "state"}, {"reason", "fetch"}});
      defer(false, [this, reply]() mutable {
        reply.insert_or_assign("rev", rev_);
        send(std::move(reply), captureState());
      });
    } else if (type == "reset") {
      if (!reload(nullptr))
        return;
      settleHostState();
      rev_ = rev;
      defer(false, [this] {
        send({{"type", "state"}, {"rev", rev_}, {"reason", "reset"}}, captureState());
      });
    } else if (type == "setParam") {
      setParam(ParamID(frame.json.GetNumber("pid").value_or(0)),
               frame.json.GetNumber("value").value_or(0),
               frame.json.GetBool("end").value_or(false));
    } else if (type == "getParams") {
      sendParams();
    } else if (type == "presetImport") {
      defer(false, [this, frame] { importPreset(frame); });
    } else if (type == "presetExport") {
      Object reply = withRequest(frame, {{"type", "presetData"}});
      defer(false, [this, reply]() mutable {
        auto bytes =
            effetune::vst3state::exportPreset(classInfo_.ID(), *component_, controller_.get());
        reply.insert_or_assign("ok", !bytes.empty());
        send(std::move(reply), bytes);
      });
    }
  }

  static Object withRequest(const effetune::vst3frame::Message &frame, Object reply) {
    if (const auto *id = frame.json.Find("requestId"))
      reply.insert_or_assign("requestId", *id);
    return reply;
  }

  void setParam(ParamID pid, ParamValue value, bool end) {
    if (controller_)
      controller_->setParamNormalized(pid, value);
    handler_.queue(pid, value);
    if (end)
      markEdited(programPid_ && *programPid_ == pid ? "program" : "edit");
  }

  void sendParams() {
    JsonValue::Array params;
    JsonValue programs = nullptr;
    programPid_.reset();
    if (controller_) {
      programs = effetune::vst3state::describePrograms(*controller_);
      params = effetune::vst3state::describeParams(*controller_, programs);
      if (const auto pid = programs.GetNumber("pid"))
        programPid_ = ParamID(*pid);
    }
    send({{"type", "params"},
          {"editor", editorAvailable()},
          {"params", std::move(params)},
          {"programs", std::move(programs)}});
  }

  // H-26: a refused file leaves the previous state in place. An imported preset is a program
  // change, so its state reply waits for kEditSettle as well.
  void importPreset(const effetune::vst3frame::Message &frame) {
    const auto previous = captureState();
    const char *failure = effetune::vst3state::importPreset(frame.bytes, classInfo_.ID(),
                                                            *component_, controller_.get());
    if (failure)
      applyState(previous);
    settleHostState();
    Object result = withRequest(frame, {{"type", "presetResult"}, {"ok", !failure}});
    if (failure) {
      result.emplace("reason", failure);
      send(std::move(result));
      return;
    }
    editedAt_ = Clock::now();
    defer(false, [this, result]() mutable {
      send({{"type", "state"}, {"rev", rev_}, {"reason", "preset"}}, captureState());
      send(std::move(result));
    });
  }

  // After the host replaced the whole state: earlier edits are superseded, and what the
  // plug-in reports while applying it is not a user edit.
  void settleHostState() {
    handler_.discard();
    handler_.edited.store(false);
    handler_.restart.fetch_and(~int32(kParamValuesChanged));
    replies_.erase(std::remove_if(replies_.begin(), replies_.end(),
                                  [](const Reply &reply) { return reply.edit; }),
                   replies_.end());
    editReason_ = nullptr;
  }

  // The one pending edit reply keeps "program" over the edits a plug-in reports while it
  // loads the program.
  void markEdited(const char *reason) {
    if (!editReason_ || std::strcmp(reason, "program") == 0)
      editReason_ = reason;
    editedAt_ = Clock::now();
    defer(true, [this] {
      send({{"type", "state"}, {"rev", rev_}, {"reason", editReason_}}, captureState());
      editReason_ = nullptr;
    });
  }

  // A state reply waits until the processor received every edit queued before it, so the
  // body reflects them. One pending edit reply covers later edits too.
  void defer(bool edit, std::function<void()> reply) {
    const auto target = handler_.pending();
    if (edit) {
      for (auto &pending : replies_) {
        if (pending.edit) {
          pending.target = target;
          pending.send = std::move(reply);
          return;
        }
      }
    }
    replies_.push_back({target, Clock::now(), edit, std::move(reply)});
  }

  // Every reply takes the state (getState), so each waits for kEditSettle after the last
  // edit the processor received. A reply may defer another reply or drop the pending edit
  // reply (settleHostState), so the scan restarts after each one sent.
  void sendReplies() {
    noteApplied();
    if (replies_.empty())
      return;
    const auto now = Clock::now();
    const auto applied = handler_.applied.load();
    // Without blocks (a stopped or paused stream) the main thread hands the edits over.
    for (const auto &reply : replies_) {
      if (reply.target > applied && now - reply.since >= kEditWait) {
        flushEdits();
        noteApplied();
        break;
      }
    }
    for (std::size_t i = 0; i < replies_.size();) {
      if (Clock::now() - editedAt_ < kEditSettle)
        return;
      if (replies_[i].target > handler_.applied.load()) {
        ++i;
        continue;
      }
      auto reply = std::move(replies_[i].send);
      replies_.erase(replies_.begin() + std::ptrdiff_t(i));
      reply();
      i = 0;
    }
  }

  // Takes the time the processor received new edits (from blocks or flushEdits) or MIDI-mapped
  // changes as the time of the last edit; it is observed once per turn of the main loop, which
  // only lengthens the wait.
  void noteApplied() {
    const auto applied = handler_.applied.load();
    const auto midi = midiChanges_.load(std::memory_order_relaxed);
    if (applied == seenApplied_ && midi == seenMidi_)
      return;
    seenApplied_ = applied;
    seenMidi_ = midi;
    editedAt_ = Clock::now();
  }

  // The main loop wakes for the settle deadline of a waiting reply as well as the heartbeat.
  // A reply past the deadline waits for its edits, which the heartbeat turns check.
  std::chrono::milliseconds waitTime() const {
    if (replies_.empty())
      return kHeartbeatPeriod;
    const auto left =
        std::chrono::ceil<std::chrono::milliseconds>(editedAt_ + kEditSettle - Clock::now());
    return left.count() > 0 && left < kHeartbeatPeriod ? left : kHeartbeatPeriod;
  }

  // Hands the queued edits to the processor with an empty block (the SDK's parameter flush).
  void flushEdits() {
    pauseAudio();
    flushChanges_.clearQueue();
    std::uint64_t count = 0;
    {
      std::lock_guard lock(handler_.mutex);
      for (const auto &[pid, value] : handler_.edits) {
        int32 index = 0;
        if (auto *queue = flushChanges_.addParameterData(pid, index))
          queue->addPoint(0, value, index);
      }
      handler_.edits.clear();
      count = handler_.queued;
    }
    outputChanges_.clearQueue();
    ProcessData data;
    data.processMode = offline_ ? kOffline : kRealtime;
    data.symbolicSampleSize = kSample32;
    data.numSamples = 0;
    bindBuses(data, 0);
    data.inputParameterChanges = &flushChanges_;
    data.outputParameterChanges = &outputChanges_;
    data.processContext = &context_;
    processor_->process(data);
    handler_.markApplied(count);
    resumeAudio();
  }

  // Every bus the plug-in declares gets buffers, as the SDK's host does; plug-ins may read the
  // buffers of a bus the host left inactive. The main buses carry the engine's channels, the
  // other buses a silent input and a discarded output.
  void prepareBuses(int32 inputs, int32 outputs) {
    const auto channelsOf = [this](BusDirection dir, int32 bus) {
      SpeakerArrangement arrangement = 0;
      processor_->getBusArrangement(dir, bus, arrangement);
      return SpeakerArr::getChannelCount(arrangement);
    };
    const auto isMain = [this](BusDirection dir, int32 bus) {
      return bus == 0 && (dir == kOutput || !instrument_);
    };
    std::size_t aux = 0;
    for (const auto dir : {kInput, kOutput})
      for (int32 bus = 0, count = dir == kInput ? inputs : outputs; bus < count; ++bus)
        if (!isMain(dir, bus))
          aux += std::size_t(channelsOf(dir, bus));
    auxPointers_.assign(aux, nullptr);
    silence_.assign(maxFrames_, 0.0f);
    discard_.assign(maxFrames_, 0.0f);
    for (std::uint32_t channel = 0; channel < channels_; ++channel) {
      mainIn_[channel] = shm_.input(channel);
      mainOut_[channel] = shm_.output(channel);
    }
    std::size_t next = 0;
    for (const auto dir : {kInput, kOutput}) {
      auto &buses = dir == kInput ? inBuses_ : outBuses_;
      buses.assign(std::size_t(dir == kInput ? inputs : outputs), AudioBusBuffers{});
      for (int32 bus = 0; bus < int32(buses.size()); ++bus) {
        AudioBusBuffers &buffers = buses[std::size_t(bus)];
        if (isMain(dir, bus)) {
          buffers.numChannels = int32(channels_);
          buffers.channelBuffers32 = dir == kInput ? mainIn_ : mainOut_;
          continue;
        }
        buffers.numChannels = channelsOf(dir, bus);
        buffers.channelBuffers32 = buffers.numChannels ? &auxPointers_[next] : nullptr;
        for (int32 channel = 0; channel < buffers.numChannels; ++channel)
          auxPointers_[next++] = dir == kInput ? silence_.data() : discard_.data();
      }
    }
  }

  // Fills the bus fields of one process call.
  void bindBuses(ProcessData &data, std::uint32_t frames) {
    std::memset(silence_.data(), 0, sizeof(float) * frames);
    for (auto *buses : {&inBuses_, &outBuses_})
      for (auto &buffers : *buses)
        buffers.silenceFlags = 0;
    data.numInputs = int32(inBuses_.size());
    data.inputs = inBuses_.empty() ? nullptr : inBuses_.data();
    data.numOutputs = int32(outBuses_.size());
    data.outputs = outBuses_.data();
  }

  void sendReady() {
    send({{"type", "ready"},
          {"latency", double(latency_)},
          {"tail", double(processor_->getTailSamples())},
          {"kind", instrument_ ? "inst" : "fx"},
          {"editor", editorAvailable()}});
  }

  bool editorAvailable() const { return controller_ && effetune::vst3host::windowsSupported(); }

  void closeEditor() {
    if (!editor_.isOpen())
      return;
    editor_.close();
    send({{"type", "editorClosed"}});
  }

  void fail(const char *reason) {
    unload();
    shm_.header().status.store(kFailed, std::memory_order_release);
    send({{"type", "failed"}, {"reason", reason}});
  }

  // Applies what the plug-in asked for since the last turn of the main loop.
  void service() {
    const int32 restart = handler_.restart.exchange(0);
    if (restart & (kReloadComponent | kIoChanged)) {
      const auto previous = latency_;
      const auto state = captureState();
      if (!reload(&state))
        return;
      if (latency_ != previous)
        send({{"type", "latencyChanged"}, {"latency", double(latency_)}});
    } else if (restart & kLatencyChanged) {
      // H-18: the audio thread stays out of process while the plug-in restarts.
      pauseAudio();
      processor_->setProcessing(false);
      component_->setActive(false);
      component_->setActive(true);
      latency_ = processor_->getLatencySamples();
      if (latency_ > std::uint32_t(rate_)) {
        fail("latency");
        return;
      }
      shm_.header().latency = latency_;
      processor_->setProcessing(true);
      resumeAudio();
      send({{"type", "latencyChanged"}, {"latency", double(latency_)}});
    }
    if ((restart & kMidiCCAssignmentChanged) && loaded_) {
      pauseAudio();
      midi_.map(controller_);
      resumeAudio();
    }
    if (restart & kParamValuesChanged)
      handler_.edited.store(true);
    std::vector<std::pair<ParamID, ParamValue>> outputs;
    {
      std::lock_guard lock(outputMutex_);
      outputs.swap(outputs_);
    }
    if (controller_)
      for (const auto &[pid, value] : outputs)
        controller_->setParamNormalized(pid, value);
    if (handler_.edited.exchange(false))
      markEdited("edit");
    sendReplies();
  }

  // Returns the failure reason, or nullptr once the plug-in is processing.
  const char *load() {
    std::string error;
    module_ = VST3::Hosting::Module::create(options_["--module"], error);
    if (!module_) {
      std::fprintf(stderr, "effetune-vst3-host: %s\n", error.c_str());
      return "load";
    }
    std::string cid = options_["--class"];
    for (char &c : cid)
      c = char(std::toupper(static_cast<unsigned char>(c)));
    for (const auto &info : module_->getFactory().classInfos()) {
      std::string id = info.ID().toString();
      for (char &c : id)
        c = char(std::toupper(static_cast<unsigned char>(c)));
      if (info.category() == kVstAudioEffectClass && id == cid) {
        classInfo_ = info;
        found_ = true;
      }
    }
    if (!found_)
      return "class";
    if (const char *failure = instantiate())
      return failure;
    resumeAudio();
    return nullptr;
  }

  const char *instantiate() {
    static HostApplication *const context = new HostApplication;
    PluginContextFactory::instance().setPluginContext(context);
    provider_ = owned(new PlugProvider(module_->getFactory(), classInfo_, true));
    if (!provider_->initialize())
      return "load";
    component_ = provider_->getComponentPtr();
    controller_ = provider_->getControllerPtr();
    processor_ = U::cast<IAudioProcessor>(component_);
    if (!component_ || !processor_)
      return "load";
    if (controller_)
      controller_->setComponentHandler(&handler_);
    const int32 inputs = component_->getBusCount(kAudio, kInput);
    const int32 outputs = component_->getBusCount(kAudio, kOutput);
    // Without a main audio input with channels the plug-in is an instrument; some instruments
    // declare an input bus that has no channels.
    BusInfo inputBus{};
    instrument_ = inputs == 0 || component_->getBusInfo(kAudio, kInput, 0, inputBus) != kResultOk ||
                  inputBus.busType != kMain || inputBus.channelCount == 0;
    if (outputs < 1)
      return "channels";
    std::vector<SpeakerArrangement> in(static_cast<std::size_t>(inputs)),
        out(static_cast<std::size_t>(outputs));
    for (int32 i = 0; i < inputs; ++i)
      processor_->getBusArrangement(kInput, i, in[std::size_t(i)]);
    for (int32 i = 0; i < outputs; ++i)
      processor_->getBusArrangement(kOutput, i, out[std::size_t(i)]);
    if (!instrument_)
      in[0] = arrangement(channels_);
    out[0] = arrangement(channels_);
    processor_->setBusArrangements(in.data(), inputs, out.data(), outputs);
    SpeakerArrangement actual = 0;
    if (processor_->getBusArrangement(kOutput, 0, actual) != kResultOk || actual != out[0] ||
        (!instrument_ &&
         (processor_->getBusArrangement(kInput, 0, actual) != kResultOk || actual != in[0])))
      return "channels";
    if (!instrument_)
      component_->activateBus(kAudio, kInput, 0, true);
    component_->activateBus(kAudio, kOutput, 0, true);
    // A plug-in need not activate its event input itself; many instruments then ignore notes.
    if (component_->getBusCount(kEvent, kInput) > 0)
      component_->activateBus(kEvent, kInput, 0, true);
    prepareBuses(inputs, outputs);
    ProcessSetup setup{offline_ ? kOffline : kRealtime, kSample32, int32(maxFrames_), rate_};
    if (processor_->canProcessSampleSize(kSample32) != kResultTrue ||
        processor_->setupProcessing(setup) != kResultOk)
      return "setup";
    if (component_->setActive(true) != kResultOk)
      return "setup";
    latency_ = processor_->getLatencySamples();
    if (latency_ > std::uint32_t(rate_)) {
      component_->setActive(false);
      return "latency";
    }
    shm_.header().latency = latency_;
    syncController();
    midi_.map(controller_);
    processor_->setProcessing(true);
    loaded_ = true;
    return nullptr;
  }

  // Hands the component's state to the controller, as hosts do after every component change.
  void syncController() {
    if (!controller_)
      return;
    MemoryStream stream;
    if (component_->getState(&stream) == kResultOk) {
      stream.seek(0, IBStream::kIBSeekSet, nullptr);
      controller_->setComponentState(&stream);
    }
  }

  // Also releases what a failed instantiate() left behind.
  void unload() {
    closeEditor();
    if (loaded_) {
      pauseAudio();
      loaded_ = false;
      processor_->setProcessing(false);
      component_->setActive(false);
    }
    if (controller_)
      controller_->setComponentHandler(nullptr);
    processor_ = nullptr;
    controller_ = nullptr;
    component_ = nullptr;
    provider_ = nullptr;
  }

  // Recreates the plug-in in place and restores state, or leaves it at its defaults. Audio
  // resumes only once the state is in place (plan 2.5, 2.6).
  bool reload(const std::vector<std::uint8_t> *state) {
    unload();
    if (const char *failure = instantiate()) {
      fail(failure);
      return false;
    }
    if (state)
      applyState(*state);
    resumeAudio();
    return true;
  }

  bool applyState(const std::vector<std::uint8_t> &body) {
    std::vector<std::uint8_t> component, controller;
    if (!effetune::vst3frame::unpackBody(body, component, controller))
      return false;
    MemoryStream componentStream(component.data(), TSize(component.size()));
    if (component_->setState(&componentStream) != kResultOk)
      return false;
    if (controller_) {
      componentStream.seek(0, IBStream::kIBSeekSet, nullptr);
      controller_->setComponentState(&componentStream);
      if (!controller.empty()) {
        MemoryStream controllerStream(controller.data(), TSize(controller.size()));
        controller_->setState(&controllerStream);
      }
    }
    return true;
  }

  std::vector<std::uint8_t> captureState() {
    MemoryStream component, controller;
    component_->getState(&component);
    if (controller_)
      controller_->getState(&controller);
    return effetune::vst3frame::packBody(streamBytes(component), streamBytes(controller));
  }

  // The engine stops trusting answers while the status is not ready; the audio thread then
  // copies the input instead of calling process.
  void pauseAudio() {
    // Only a ready processor may pause. kFailed stays terminal until the engine stops this host.
    auto &status = shm_.header().status;
    std::uint32_t ready = kReady;
    status.compare_exchange_strong(ready, kStarting, std::memory_order_seq_cst);
    processing_.store(false, std::memory_order_seq_cst);
    while (inProcess_.load(std::memory_order_seq_cst))
      std::this_thread::yield();
  }

  void resumeAudio() {
    processing_.store(true, std::memory_order_seq_cst);
    std::uint32_t starting = kStarting;
    if (!shm_.header().status.compare_exchange_strong(starting, kReady, std::memory_order_seq_cst))
      processing_.store(false, std::memory_order_seq_cst);
  }

  [[noreturn]] void serveAudio() {
    Header &header = shm_.header();
    std::uint32_t done = header.resSeq.load(std::memory_order_relaxed);
    for (;;) {
      const std::uint32_t posted = header.reqSeq.load(std::memory_order_acquire);
      if (posted == done) {
        request_.wait(header.reqSeq, done, -1);
        continue;
      }
      inProcess_.store(true, std::memory_order_seq_cst);
      const bool failed = header.status.load(std::memory_order_acquire) == kFailed;
      const bool processing = !failed && processing_.load(std::memory_order_seq_cst);
      // H-22: offline, a block waits for the plug-in to finish reconfiguring instead of
      // passing the input through. A failed plug-in answers so that the engine can stop.
      if (!processing && offline_ && !failed) {
        inProcess_.store(false, std::memory_order_seq_cst);
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
        continue;
      }
      if (processing) {
        if (!processBlock(header)) {
          processing_.store(false, std::memory_order_seq_cst);
          header.status.store(kFailed, std::memory_order_release);
          copyThrough(header);
        }
      } else {
        copyThrough(header);
      }
      inProcess_.store(false, std::memory_order_seq_cst);
      header.resSeq.store(posted, std::memory_order_release);
      response_.signal(header.resSeq);
      done = posted;
    }
  }

  void copyThrough(const Header &header) {
    const std::uint32_t channels = header.channels < kMaxChannels ? header.channels : kMaxChannels;
    const std::uint32_t frames = header.frames < maxFrames_ ? header.frames : maxFrames_;
    for (std::uint32_t channel = 0; channel < channels; ++channel)
      std::memcpy(shm_.output(channel), shm_.input(channel), sizeof(float) * frames);
  }

  bool processBlock(Header &header) {
    const std::uint32_t frames = header.frames < maxFrames_ ? header.frames : maxFrames_;
    if (header.channels != channels_) {
      copyThrough(header);
      return true;
    }
    if (header.flags & (kReset | kStreamBoundary)) {
      processor_->setProcessing(false);
      processor_->setProcessing(true);
    }
    inputChanges_.clearQueue();
    outputChanges_.clearQueue();
    std::uint64_t drained = 0;
    if (handler_.mutex.try_lock()) {
      for (const auto &[pid, value] : handler_.edits) {
        int32 index = 0;
        if (auto *queue = inputChanges_.addParameterData(pid, index))
          queue->addPoint(0, value, index);
      }
      handler_.edits.clear();
      drained = handler_.queued;
      handler_.mutex.unlock();
    }
    context_.sampleRate = rate_;
    IEventList *events = midi_.prepare(shm_, frames, inputChanges_, context_);
    ProcessData data;
    data.processMode = offline_ ? kOffline : kRealtime;
    data.symbolicSampleSize = kSample32;
    data.numSamples = int32(frames);
    bindBuses(data, frames);
    data.inputParameterChanges = &inputChanges_;
    data.outputParameterChanges = &outputChanges_;
    data.inputEvents = events;
    data.processContext = &context_;
    if (processor_->process(data) != kResultOk)
      return false;
    handler_.markApplied(drained);
    context_.projectTimeSamples += frames;
    // Ruling 17: MIDI-mapped changes are edits for kEditSettle, and the controller follows them.
    const auto &mapped = midi_.changes();
    if (!mapped.empty())
      midiChanges_.fetch_add(1, std::memory_order_relaxed);
    const int32 count = outputChanges_.getParameterCount();
    if ((count || !mapped.empty()) && outputMutex_.try_lock()) {
      outputs_.insert(outputs_.end(), mapped.begin(), mapped.end());
      for (int32 i = 0; i < count; ++i) {
        auto *queue = outputChanges_.getParameterData(i);
        int32 offset = 0;
        ParamValue value = 0;
        if (queue && queue->getPointCount() > 0 &&
            queue->getPoint(queue->getPointCount() - 1, offset, value) == kResultOk)
          outputs_.emplace_back(queue->getParameterId(), value);
      }
      outputMutex_.unlock();
    }
    header.latency = latency_;
    return true;
  }

  View shm_;
  Wake request_, response_;
  std::map<std::string, std::string> options_;
  std::uint32_t maxFrames_, channels_;
  double rate_;
  bool offline_;

  std::mutex mutex_;
  std::deque<effetune::vst3frame::Message> inbox_;

  VST3::Hosting::Module::Ptr module_;
  VST3::Hosting::ClassInfo classInfo_;
  bool found_ = false;
  IPtr<PlugProvider> provider_;
  IPtr<IComponent> component_;
  IPtr<IAudioProcessor> processor_;
  IPtr<IEditController> controller_;
  Handler handler_;
  effetune::vst3host::Editor editor_;
  bool loaded_ = false, instrument_ = false;
  // The process buffers of every bus (prepareBuses).
  std::vector<AudioBusBuffers> inBuses_, outBuses_;
  Sample32 *mainIn_[kMaxChannels] = {}, *mainOut_[kMaxChannels] = {};
  std::vector<Sample32 *> auxPointers_;
  std::vector<float> silence_, discard_;
  std::uint32_t latency_ = 0;
  double rev_ = 0;

  struct Reply {
    std::uint64_t target;
    Clock::time_point since;
    bool edit;
    std::function<void()> send;
  };
  std::vector<Reply> replies_;
  // The last edit or program change the processor received (kEditSettle), and the applied
  // count it was observed at.
  Clock::time_point editedAt_{};
  std::uint64_t seenApplied_ = 0;
  // Blocks whose MIDI changed parameters, and the count noteApplied last saw.
  std::atomic<std::uint64_t> midiChanges_{0};
  std::uint64_t seenMidi_ = 0;
  // The reason of the pending edit reply, if there is one.
  const char *editReason_ = nullptr;
  std::optional<ParamID> programPid_;
  ParameterChanges flushChanges_{64};

  std::atomic<bool> processing_{false}, inProcess_{false};
  ParameterChanges inputChanges_{64}, outputChanges_{64};
  effetune::vst3host::MidiInput midi_;
  ProcessContext context_{};
  std::mutex outputMutex_;
  std::vector<std::pair<ParamID, ParamValue>> outputs_;
};
} // namespace

int runNode(int argc, char **argv) {
#ifndef _WIN32
  std::signal(SIGPIPE, SIG_IGN);
#endif
  takeOutput();
  std::map<std::string, std::string> options;
  for (int i = 2; i + 1 < argc; i += 2)
    options[argv[i]] = argv[i + 1];
  const auto maxFrames = std::uint32_t(number(options, "--max-block"));
  const auto channels = std::uint32_t(number(options, "--channels"));
  if (!maxFrames || !channels || channels > kMaxChannels || options["--module"].empty() ||
      !options.count("--shm")) {
    std::fputs("effetune-vst3-host: invalid --node arguments\n", stderr);
    return 2;
  }
  const Layout layout(maxFrames);
#ifdef _WIN32
  const auto handle = [&](const char *key) { return HANDLE(std::uintptr_t(number(options, key))); };
  void *mapped = MapViewOfFile(handle("--shm"), FILE_MAP_ALL_ACCESS, 0, 0, layout.size);
  const Wake request(handle("--wake-req")), response(handle("--wake-res"));
#else
  const int shmFd = int(number(options, "--shm"));
  void *mapped = mmap(nullptr, layout.size, PROT_READ | PROT_WRITE, MAP_SHARED, shmFd, 0);
  close(shmFd); // The mapping stays valid; plug-in child processes must not inherit the fd.
  if (mapped == MAP_FAILED)
    mapped = nullptr;
  const Wake request, response;
#endif
  const View shm = mapped ? View(mapped, layout) : View();
  if (!mapped || shm.header().magic != kMagic || shm.header().version != kVersion) {
    std::fputs("effetune-vst3-host: shared memory is not usable\n", stderr);
    return 2;
  }
  static Node node(shm, request, response, std::move(options));
  node.run();
}
