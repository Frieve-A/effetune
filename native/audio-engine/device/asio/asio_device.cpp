#include "device/asio/asio_device.h"
#include "device/asio/asio_thread.h"
#include "device/planar_buffer.h"

#include <objbase.h>

#include "device/asio/asio_samples.h"

#include <iasiodrv.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <numeric>

namespace effetune::audio {
namespace {
using namespace std::chrono_literals;
constexpr std::string_view idPrefix = "asio:";
constexpr auto maxChannels = maxDeviceSelectionChannels;
// Drivers send several notifications while they reconfigure themselves.
constexpr std::uint64_t resetSettleNs = 500'000'000;

DeviceError classify(ASIOError error) noexcept {
  switch (error) {
  case ASE_OK:
    return DeviceError::None;
  case ASE_NotPresent:
    return DeviceError::Unavailable;
  case ASE_NoClock:
    return DeviceError::UnsupportedFormat;
  default:
    return DeviceError::Internal;
  }
}

std::string ansiToUtf8(std::string_view text) {
  std::wstring wide(text.size(), L'\0');
  const auto length = static_cast<int>(text.size());
  wide.resize(static_cast<std::size_t>(
      MultiByteToWideChar(CP_ACP, 0, text.data(), length, wide.data(), length)));
  return utf8(wide.c_str());
}

IASIO *createRegisteredDriver(const std::wstring &text) {
  CLSID clsid;
  void *driver = nullptr;
  auto hr = CLSIDFromString(text.c_str(), &clsid);
  // An ASIO driver uses its class identifier as its interface identifier too.
  if (SUCCEEDED(hr))
    hr = CoCreateInstance(clsid, nullptr, CLSCTX_INPROC_SERVER, clsid, &driver);
  if (FAILED(hr))
    std::fprintf(stderr, "ASIO driver creation failed (HRESULT 0x%08lX).\n",
                 static_cast<unsigned long>(hr));
  return static_cast<IASIO *>(driver);
}

class AsioDevice final : public AudioDevice {
public:
  AsioDevice(DeviceCallbacks callbacks, AsioEnvironment environment)
      : callbacks_(callbacks), environment_(std::move(environment)) {}
  ~AsioDevice() override { close(); }

  DeviceError list(DeviceList &result) override {
    DeviceList others;
    environment_.otherInputs->list(others);
    result = {"ASIO", {}, {}};
    // The real channel count is known only after loading the driver, which listing must not do.
    for (const auto &driver : usableAsioDrivers(environment_.registrations()))
      result.outputs.push_back({driver.id, driver.name, maxChannels, false});
    result.inputs = result.outputs;
    std::move(others.inputs.begin(), others.inputs.end(), std::back_inserter(result.inputs));
    return DeviceError::None;
  }

  DeviceError openOutput(const DeviceRequest &request, DeviceStreamFormat &result) override {
    if (thread_)
      return DeviceError::Internal;
    const auto drivers = usableAsioDrivers(environment_.registrations());
    const auto selected = std::find_if(drivers.begin(), drivers.end(), [&](const auto &driver) {
      return driver.id == request.selection.id;
    });
    if (selected == drivers.end())
      return DeviceError::Unavailable;
    thread_ = std::make_unique<AsioThread>();
    const auto error = thread_->run([&] { return openDriver(selected->clsid, request); });
    if (error != DeviceError::None) {
      closeDriver();
      result.channels = format_.channels;
      return error;
    }
    id_ = selected->id;
    result = format_;
    return DeviceError::None;
  }

  DeviceError replaceInput(const DeviceRequest *request, DeviceStreamFormat &result) override {
    // Once no callback is running, the next one sees either no input or the complete selection.
    delivering_.store(false);
    waitForCallbacks();
    result = {};
    ownInput_ = false;
    if (!request || !request->selection.id.starts_with(idPrefix))
      return environment_.otherInputs->replaceInput(request, result);
    environment_.otherInputs->replaceInput(nullptr, result);
    if (!isOpen() || request->selection.id != id_)
      return DeviceError::Unavailable;
    ownInput_ = true;
    // An automatic selection stays within the session width that the output already needs.
    const auto physical = request->selection.channels.empty()
                              ? std::min(inputCount_, requestedOutputs_)
                              : inputCount_;
    const auto error = selectDeviceChannels(physical, request->selection, selectedInputs_, result);
    if (error != DeviceError::None)
      return error;
    result = format_;
    result.channels = inputCount_;
    result.selectedChannels = static_cast<std::uint32_t>(selectedInputs_.size());
    result.latencyFrames = inputLatency_;
    delivering_.store(true);
    return DeviceError::None;
  }

  DeviceError start() override {
    if (!isOpen())
      return DeviceError::Internal;
    observed_ = position_.load();
    lastProgressNs_ = environment_.monotonicNs();
    if (panelOpen_.load()) {
      state_.store(State::Active);
      thread_->post([this] {
        if (state_.load() == State::Active && startDriver() != DeviceError::None)
          startFailed_.store(true);
      });
      return DeviceError::None;
    }
    const auto error = thread_->run([this] { return startDriver(); });
    if (error == DeviceError::None)
      state_.store(State::Active);
    return error;
  }

  void stop() noexcept override {
    if (!isOpen())
      return;
    state_.store(State::Silent);
    if (!panelOpen_.load()) {
      if (running_.load())
        playSilence();
      thread_->run([this] { stopDriver(); });
    }
    waitForCallbacks();
  }

  void close() noexcept override {
    stop();
    closeDriver();
    environment_.otherInputs->close();
  }

  void poll() noexcept override {
    if (!isOpen())
      return;
    const auto now = environment_.monotonicNs();
    // Reopening would wait for the panel, which may also hold up the driver's callbacks.
    if (panelOpen_.load()) {
      lastProgressNs_ = now;
      return;
    }
    if (startFailed_.exchange(false))
      requestReset(DeviceResetReason::StreamError);
    auto notified = notifiedNs_.load();
    if (notified && now >= notified + resetSettleNs &&
        notifiedNs_.compare_exchange_strong(notified, 0))
      requestReset(DeviceResetReason::FormatChanged);
    const auto position = position_.load();
    if (state_.load() != State::Active || position != observed_) {
      observed_ = position;
      lastProgressNs_ = now;
      return;
    }
    const auto timeout = std::max<std::uint64_t>(
        2'000'000'000u, format_.bufferFrames * 10'000'000'000u / format_.sampleRate);
    if (now - lastProgressNs_ >= timeout) {
      lastProgressNs_ = now;
      requestReset(DeviceResetReason::Stalled);
    }
  }

  void openControlPanel(void *owner) override {
    if (!isOpen() || panelOpen_.exchange(true))
      return;
    thread_->post([this, owner = static_cast<HWND>(owner)] {
      ownWindow(owner);
      check("controlPanel", driver_->controlPanel());
      panelOpen_.store(false);
    });
  }

  std::vector<std::string> channelNames(DeviceDirection direction) const override {
    if (direction == DeviceDirection::Output)
      return outputNames_;
    return ownInput_ ? inputNames_ : std::vector<std::string>{};
  }

private:
  // Idle callbacks must not touch the driver buffers, which may not exist.
  enum class State { Idle, Silent, Active };

  bool isOpen() const noexcept { return state_.load() != State::Idle; }

  void requestReset(DeviceResetReason reason) noexcept {
    if (callbacks_.reset)
      callbacks_.reset(callbacks_.context, DeviceDirection::Output, reason);
  }

  // The methods from here to closeDriver run on the STA thread.

  DeviceError check(const char *operation, ASIOError error) noexcept {
    if (error != ASE_OK)
      logFailure(operation, error);
    return classify(error);
  }

  void logFailure(const char *operation, ASIOError error) noexcept {
    char message[256]{};
    driver_->getErrorMessage(message);
    message[sizeof(message) - 1] = '\0';
    std::fprintf(stderr, "ASIO %s failed (%d): %s\n", operation, static_cast<int>(error), message);
  }

  // The names come in the system code page and can fill the whole field without a terminator.
  std::vector<std::string> readNames(ASIOBool input, std::uint32_t count) {
    std::vector<std::string> names;
    for (std::uint32_t channel = 0; channel < count; ++channel) {
      ASIOChannelInfo info{};
      info.channel = static_cast<ASIOInt32>(channel);
      info.isInput = input;
      if (check("getChannelInfo", driver_->getChannelInfo(&info)) != DeviceError::None)
        return {};
      names.push_back(ansiToUtf8({info.name, strnlen(info.name, sizeof(info.name))}));
    }
    return names;
  }

  DeviceError openDriver(const std::wstring &clsid, const DeviceRequest &request) {
    format_ = {};
    driver_ = environment_.createDriver(clsid);
    if (!driver_)
      return DeviceError::Unavailable;
    if (driver_->init(thread_->window()) != ASIOTrue) {
      logFailure("init", ASIOFalse);
      return DeviceError::Busy;
    }
    ASIOInt32 inputs = 0, outputs = 0;
    auto error = check("getChannels", driver_->getChannels(&inputs, &outputs));
    if (error != DeviceError::None)
      return error;
    const auto &channels = request.selection.channels;
    requestedOutputs_ = channels.empty()
                            ? maxChannels
                            : std::min(static_cast<std::uint32_t>(channels.size()), maxChannels);
    const auto physicalOutputs = static_cast<std::uint32_t>(std::max(outputs, 0));
    inputCount_ = static_cast<std::uint32_t>(std::max(inputs, 0));
    outputNames_ = readNames(ASIOFalse, physicalOutputs);
    inputNames_ = readNames(ASIOTrue, inputCount_);
    std::vector<std::uint32_t> selectedOutputs;
    if (request.selection.exact) {
      error = selectDeviceChannels(physicalOutputs, request.selection, selectedOutputs, format_);
      if (error != DeviceError::None)
        return error;
    } else {
      selectedOutputs.resize(std::min(requestedOutputs_, physicalOutputs));
      std::iota(selectedOutputs.begin(), selectedOutputs.end(), 0u);
    }
    outputCount_ = static_cast<std::uint32_t>(selectedOutputs.size());
    // A measurement must not play part of its signal into a missing channel.
    if (!outputCount_ || (request.measureClock && outputCount_ < channels.size()))
      return DeviceError::UnsupportedFormat;

    if (driver_->canSampleRate(request.pipelineRate) == ASE_OK)
      check("setSampleRate", driver_->setSampleRate(request.pipelineRate));
    ASIOSampleRate rate = 0;
    error = check("getSampleRate", driver_->getSampleRate(&rate));
    if (error != DeviceError::None)
      return error;
    if (!(rate >= 8000 && rate <= 384000))
      return DeviceError::UnsupportedFormat;
    // The preferred buffer size can depend on the sample rate.
    ASIOInt32 minimum = 0, maximum = 0, preferred = 0, granularity = 0;
    error = check("getBufferSize",
                  driver_->getBufferSize(&minimum, &maximum, &preferred, &granularity));
    if (error != DeviceError::None)
      return error;
    if (preferred <= 0)
      return DeviceError::Internal;

    buffers_.clear();
    for (const auto channel : selectedOutputs)
      buffers_.push_back({ASIOFalse, static_cast<ASIOInt32>(channel), {}});
    // Every input gets a buffer because the selection can change while the driver runs.
    for (std::uint32_t channel = 0; channel < inputCount_; ++channel)
      buffers_.push_back({ASIOTrue, static_cast<ASIOInt32>(channel), {}});
    instance.store(this);
    error = check("createBuffers",
                  driver_->createBuffers(buffers_.data(), static_cast<ASIOInt32>(buffers_.size()),
                                         preferred, &driverCallbacks));
    if (error != DeviceError::None)
      return error;
    buffersCreated_ = true;
    samples_.clear();
    for (const auto &buffer : buffers_) {
      ASIOChannelInfo info{};
      info.channel = buffer.channelNum;
      info.isInput = buffer.isInput;
      error = check("getChannelInfo", driver_->getChannelInfo(&info));
      if (error != DeviceError::None)
        return error;
      const auto sample = AsioSampleFormat::from(info.type);
      if (!sample)
        return DeviceError::UnsupportedFormat;
      samples_.push_back(*sample);
    }

    const auto frames = static_cast<std::uint32_t>(preferred);
    format_.bufferFrames = frames;
    silence(0);
    silence(1);
    // The driver adjusts its latencies to whether outputReady has been called.
    outputReady_ = driver_->outputReady() == ASE_OK;
    ASIOInt32 inputLatency = 0, outputLatency = 0;
    error = check("getLatencies", driver_->getLatencies(&inputLatency, &outputLatency));
    if (error != DeviceError::None)
      return error;

    const auto sampleRate = static_cast<std::uint32_t>(std::lround(rate));
    inputLatency_ = static_cast<std::uint32_t>(std::max(inputLatency, 0));
    format_ = {sampleRate,
               physicalOutputs,
               outputCount_,
               frames,
               static_cast<std::uint32_t>(std::max(outputLatency, 0)),
               request.measureClock || sampleRate == request.pipelineRate,
               frames};
    input_.assign(std::size_t(frames) * std::min(inputCount_, maxChannels), 0.0f);
    output_.assign(std::size_t(frames) * outputCount_, 0.0f);
    // Notifications caused by opening are dropped, or they would reopen the device forever.
    discontinuity_.store(false);
    notifiedNs_.store(0);
    startFailed_.store(false);
    state_.store(State::Silent);
    return DeviceError::None;
  }

  DeviceError startDriver() noexcept {
    if (running_.load())
      return DeviceError::None;
    const auto error = check("start", driver_->start());
    running_.store(error == DeviceError::None);
    return error;
  }

  void stopDriver() noexcept {
    if (running_.exchange(false))
      check("stop", driver_->stop());
  }

  void releaseDriver() noexcept {
    if (!driver_)
      return;
    stopDriver();
    state_.store(State::Idle);
    waitForCallbacks();
    if (buffersCreated_)
      check("disposeBuffers", driver_->disposeBuffers());
    buffersCreated_ = false;
    // Some drivers deliver a last callback after they have stopped.
    if (instance.load())
      Sleep(15);
    driver_->Release();
    driver_ = nullptr;
    instance.store(nullptr);
  }

  void ownWindow(HWND owner) noexcept {
    if (!IsWindow(owner))
      owner = nullptr;
    SetWindowLongPtrW(thread_->window(), GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(owner));
    // An owner on another thread attaches the input queues of the two threads, so a hung driver
    // would also freeze the application's input.
    if (owner)
      AttachThreadInput(GetCurrentThreadId(), GetWindowThreadProcessId(owner, nullptr), FALSE);
  }

  void closeDriver() {
    if (!thread_)
      return;
    thread_->run([this] { releaseDriver(); });
    thread_.reset();
    delivering_.store(false);
    id_.clear();
  }

  // Lets the driver's two buffers play out so that stopping does not repeat audible samples.
  void playSilence() noexcept {
    const auto target = silentBlocks_.load() + 2;
    const auto limit = std::min<std::chrono::nanoseconds>(
        std::chrono::nanoseconds(std::uint64_t(format_.bufferFrames) * 4'000'000'000u /
                                 format_.sampleRate),
        500ms);
    const auto deadline = std::chrono::steady_clock::now() + limit;
    while (silentBlocks_.load() < target && std::chrono::steady_clock::now() < deadline)
      Sleep(1);
  }

  void waitForCallbacks() const noexcept {
    const auto deadline = std::chrono::steady_clock::now() + 1s;
    while (inFlight_.load() && std::chrono::steady_clock::now() < deadline)
      std::this_thread::yield();
  }

  // The methods from here on run on the driver's callback thread.

  void process(unsigned half) noexcept {
    const auto now = environment_.monotonicNs();
    inFlight_.fetch_add(1);
    const auto state = state_.load();
    if (state != State::Idle) {
      if (state == State::Active) {
        render(half, now);
      } else {
        silence(half);
        silentBlocks_.fetch_add(1);
      }
      if (outputReady_)
        driver_->outputReady();
    }
    inFlight_.fetch_sub(1);
  }

  void render(unsigned half, std::uint64_t now) noexcept {
    const std::size_t frames = format_.bufferFrames;
    std::span<const float> input;
    if (delivering_.load()) {
      for (std::size_t i = 0; i < selectedInputs_.size(); ++i) {
        const auto channel = outputCount_ + selectedInputs_[i];
        samples_[channel].decode(buffers_[channel].buffers[half],
                                 std::span(input_).subspan(i * frames, frames));
      }
      input = std::span(input_).first(selectedInputs_.size() * frames);
    }
    DeviceClock clock{position_.load(std::memory_order_relaxed), now,
                      discontinuity_.exchange(false), now};
    if (!input.empty() && !format_.synchronousInput) {
      if (callbacks_.capture)
        callbacks_.capture(callbacks_.context, input, format_.bufferFrames, clock);
      input = {};
    }
    clock.deviceTimeNs += std::uint64_t(format_.latencyFrames) * 1'000'000'000 / format_.sampleRate;
    std::fill(output_.begin(), output_.end(), 0.0f);
    if (callbacks_.render)
      callbacks_.render(callbacks_.context, output_, input, format_.bufferFrames, clock);
    for (std::size_t channel = 0; channel < outputCount_; ++channel)
      samples_[channel].encode(std::span(output_).subspan(channel * frames, frames),
                               buffers_[channel].buffers[half]);
    position_.fetch_add(frames, std::memory_order_relaxed);
  }

  void silence(unsigned half) noexcept {
    for (std::size_t channel = 0; channel < outputCount_; ++channel)
      samples_[channel].silence(buffers_[channel].buffers[half], format_.bufferFrames);
  }

  // Notifications arrive on any thread, even during a driver call, so they only leave a mark.

  void notify() noexcept {
    if (isOpen())
      notifiedNs_.store(environment_.monotonicNs());
  }

  ASIOInt32 message(ASIOInt32 selector, ASIOInt32 value) noexcept {
    switch (selector) {
    case kAsioSelectorSupported:
      return value == kAsioEngineVersion || value == kAsioResetRequest ||
             value == kAsioBufferSizeChange || value == kAsioResyncRequest ||
             value == kAsioLatenciesChanged || value == kAsioOverload;
    case kAsioEngineVersion:
      return 2;
    case kAsioResetRequest:
    case kAsioBufferSizeChange:
    case kAsioLatenciesChanged:
      notify();
      return 1;
    case kAsioResyncRequest:
    case kAsioOverload:
      discontinuity_.store(true);
      return 1;
    default:
      return 0;
    }
  }

  void rateChanged(ASIOSampleRate rate) noexcept {
    if (rate != 0 && std::abs(rate - format_.sampleRate) >= 1)
      notify();
  }

  // ASIO callbacks carry no context, and only one driver is open at a time.
  static inline std::atomic<AsioDevice *> instance{};
  static ASIOCallbacks driverCallbacks;

  DeviceCallbacks callbacks_;
  AsioEnvironment environment_;
  std::unique_ptr<AsioThread> thread_;
  std::string id_;
  IASIO *driver_{};
  bool buffersCreated_{};
  bool outputReady_{};
  DeviceStreamFormat format_;
  std::uint32_t requestedOutputs_{};
  std::uint32_t outputCount_{};
  std::uint32_t inputCount_{};
  std::uint32_t inputLatency_{};
  std::vector<std::string> outputNames_, inputNames_;
  bool ownInput_{};
  // The selected outputs come first, then all inputs, in both lists.
  std::vector<ASIOBufferInfo> buffers_;
  std::vector<AsioSampleFormat> samples_;
  std::vector<float> input_, output_;
  std::vector<std::uint32_t> selectedInputs_;
  std::atomic<State> state_{State::Idle};
  std::atomic<bool> delivering_{};
  std::atomic<bool> running_{};
  std::atomic<bool> panelOpen_{};
  std::atomic<bool> startFailed_{};
  std::atomic<bool> discontinuity_{};
  std::atomic<unsigned> inFlight_{};
  std::atomic<std::uint64_t> silentBlocks_{};
  std::atomic<std::uint64_t> position_{};
  // The time of the latest change notification, or 0.
  std::atomic<std::uint64_t> notifiedNs_{};
  std::uint64_t observed_{};
  std::uint64_t lastProgressNs_{};
};

ASIOCallbacks AsioDevice::driverCallbacks{
    [](ASIOInt32 half, ASIOBool) {
      if (auto *device = instance.load())
        device->process(half & 1);
    },
    [](ASIOSampleRate rate) {
      if (auto *device = instance.load())
        device->rateChanged(rate);
    },
    [](ASIOInt32 selector, ASIOInt32 value, void *, double *) -> ASIOInt32 {
      auto *device = instance.load();
      return device ? device->message(selector, value) : 0;
    },
    [](ASIOTime *, ASIOInt32 half, ASIOBool) -> ASIOTime * {
      if (auto *device = instance.load())
        device->process(half & 1);
      return nullptr;
    }};
} // namespace

std::unique_ptr<AudioDevice> makeAsioDevice(DeviceCallbacks callbacks,
                                            AsioEnvironment environment) {
  return std::make_unique<AsioDevice>(callbacks, std::move(environment));
}

std::unique_ptr<AudioDevice> makeAsioDevice(DeviceCallbacks callbacks) {
  return makeAsioDevice(callbacks, {readAsioRegistrations, createRegisteredDriver, monotonicNs,
                                    makeWasapiDevice(callbacks)});
}

} // namespace effetune::audio
