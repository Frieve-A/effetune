#include "device/asio/asio_device.h"
#include "device/windows_support.h"

#include <objbase.h>

#include "device/asio/asio_samples.h"

#include <iasiodrv.h>

#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <thread>

using namespace effetune::audio;

namespace {
int failures = 0;
void check(bool condition, const char *message) {
  if (!condition) {
    std::fprintf(stderr, "FAIL: %s\n", message);
    ++failures;
  }
}

constexpr wchar_t clsid[] = L"{11111111-2222-3333-4444-55555555abcd}";
constexpr char driverId[] = "asio:{11111111-2222-3333-4444-55555555ABCD}";
constexpr std::uint64_t millisecond = 1'000'000;
std::atomic<std::uint64_t> clockNs{millisecond};
std::uint64_t testClock() noexcept { return clockNs.load(); }

using Events = std::vector<std::string>;

struct FakeDriver final : IASIO {
  ASIOInt32 frames = 4;
  ASIOInt32 inputs = 4, outputs = 2;
  ASIOSampleRate rate = 48000;
  bool fixedRate{};
  ASIOSampleType type = ASIOSTFloat32LSB;
  std::map<std::string, ASIOError> errors;
  bool notifyWhileOpening{};

  ASIOCallbacks *callbacks{};
  std::vector<std::array<std::vector<float>, 2>> memory;
  std::atomic<bool> silentAtStop{};
  std::atomic<bool> panelShown{}, closePanel{};
  std::thread::id thread;
  std::atomic<bool> foreignCall{};

  std::vector<ASIOInt32> createdOutputs;

  Events events() {
    std::lock_guard lock(mutex_);
    return events_;
  }
  void clearEvents() {
    std::lock_guard lock(mutex_);
    events_.clear();
  }
  void fire(ASIOInt32 half = 0) { callbacks->bufferSwitch(half, ASIOTrue); }
  void notify(ASIOInt32 selector) { callbacks->asioMessage(selector, 0, nullptr, nullptr); }
  // Outputs come first in the order in which the device creates its buffers.
  float *buffer(std::size_t index, std::size_t half = 0) { return memory[index][half].data(); }

  bool silent() { return buffer(0, 0)[0] == 0 && buffer(0, 1)[0] == 0; }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void **) override { return E_NOINTERFACE; }
  ULONG STDMETHODCALLTYPE AddRef() override { return 1; }
  ULONG STDMETHODCALLTYPE Release() override {
    record("release");
    return 0;
  }
  ASIOBool init(void *window) override {
    thread = std::this_thread::get_id();
    check(IsWindow(static_cast<HWND>(window)), "The driver receives a window");
    return record("init") == ASE_OK ? ASIOTrue : ASIOFalse;
  }
  void getDriverName(char *name) override { *name = '\0'; }
  ASIOInt32 getDriverVersion() override { return 1; }
  void getErrorMessage(char *text) override { *text = '\0'; }
  ASIOError start() override { return record("start"); }
  ASIOError stop() override {
    silentAtStop = silent();
    return record("stop");
  }
  ASIOError getChannels(ASIOInt32 *in, ASIOInt32 *out) override {
    *in = inputs;
    *out = outputs;
    return record("getChannels");
  }
  ASIOError getLatencies(ASIOInt32 *in, ASIOInt32 *out) override {
    *in = 7;
    *out = 48;
    return record("getLatencies");
  }
  ASIOError getBufferSize(ASIOInt32 *minimum, ASIOInt32 *maximum, ASIOInt32 *preferred,
                          ASIOInt32 *granularity) override {
    *minimum = *maximum = *preferred = frames;
    *granularity = 0;
    return record("getBufferSize");
  }
  ASIOError canSampleRate(ASIOSampleRate) override { return fixedRate ? ASE_NoClock : ASE_OK; }
  ASIOError getSampleRate(ASIOSampleRate *result) override {
    *result = rate;
    return record("getSampleRate");
  }
  ASIOError setSampleRate(ASIOSampleRate value) override {
    rate = value;
    return record("setSampleRate");
  }
  ASIOError getClockSources(ASIOClockSource *, ASIOInt32 *) override { return ASE_NotPresent; }
  ASIOError setClockSource(ASIOInt32) override { return ASE_NotPresent; }
  ASIOError getSamplePosition(ASIOSamples *, ASIOTimeStamp *) override { return ASE_NotPresent; }
  ASIOError getChannelInfo(ASIOChannelInfo *info) override {
    info->type = type;
    // Real drivers can fill the whole field without a terminator.
    std::memset(info->name, info->isInput ? 'i' : 'o', sizeof(info->name));
    info->name[1] = static_cast<char>('1' + info->channel);
    return record("getChannelInfo");
  }
  ASIOError createBuffers(ASIOBufferInfo *infos, ASIOInt32 count, ASIOInt32 size,
                          ASIOCallbacks *target) override {
    check(size == frames, "The preferred buffer size is used");
    // Twice the frames also leaves room for 64-bit samples.
    const std::vector<float> half(static_cast<std::size_t>(size) * 2);
    memory.assign(static_cast<std::size_t>(count), {{half, half}});
    createdOutputs.clear();
    for (ASIOInt32 i = 0; i < count && infos[i].isInput == ASIOFalse; ++i)
      createdOutputs.push_back(infos[i].channelNum);
    for (std::size_t i = 0; i < memory.size(); ++i)
      for (std::size_t index = 0; index < 2; ++index)
        infos[i].buffers[index] = buffer(i, index);
    callbacks = target;
    if (notifyWhileOpening) {
      notify(kAsioResetRequest);
      callbacks->sampleRateDidChange(96000);
    }
    return record("createBuffers");
  }
  ASIOError disposeBuffers() override { return record("disposeBuffers"); }
  ASIOError controlPanel() override {
    record("panel");
    panelShown = true;
    while (!closePanel) {
      MSG message;
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE))
        DispatchMessageW(&message);
      Sleep(1);
    }
    closePanel = false;
    record("panelClosed");
    panelShown = false;
    return ASE_OK;
  }
  ASIOError future(ASIOInt32, void *) override { return ASE_InvalidParameter; }
  ASIOError outputReady() override {
    // Callbacks also call this method, on their own thread.
    return std::this_thread::get_id() == thread ? record("outputReady") : ASE_OK;
  }

private:
  ASIOError record(const char *name) {
    if (std::this_thread::get_id() != thread)
      foreignCall = true;
    std::lock_guard lock(mutex_);
    events_.emplace_back(name);
    const auto error = errors.find(name);
    return error == errors.end() ? ASE_OK : error->second;
  }
  std::mutex mutex_;
  Events events_;
};

struct FakeInputs final : AudioDevice {
  explicit FakeInputs(Events &target) : events(target) {}
  DeviceError list(DeviceList &result) override {
    result = {"WASAPI", {{"speaker", "Speaker", 2, true}}, {{"mic", "Mic", 1, true}}};
    return DeviceError::None;
  }
  DeviceError openOutput(const DeviceRequest &, DeviceStreamFormat &) override {
    return DeviceError::Internal;
  }
  DeviceError replaceInput(const DeviceRequest *request, DeviceStreamFormat &result) override {
    events.push_back(request ? request->selection.id : "none");
    result = {};
    return DeviceError::None;
  }
  DeviceError start() override { return DeviceError::Internal; }
  void stop() noexcept override {}
  void close() noexcept override {}
  void poll() noexcept override {}
  Events &events;
};

struct Fixture {
  FakeDriver driver;
  Events innerInputs;
  Events delivered;
  std::vector<float> input;
  std::vector<DeviceClock> clocks;
  std::vector<DeviceResetReason> resets;
  std::unique_ptr<AudioDevice> device;
  DeviceStreamFormat output, inputFormat;

  Fixture() {
    DeviceCallbacks callbacks;
    callbacks.context = this;
    callbacks.render = [](void *context, std::span<float> out, std::span<const float> in,
                          std::uint32_t, DeviceClock clock) noexcept {
      auto &self = *static_cast<Fixture *>(context);
      self.delivered.push_back(in.empty() ? "render" : "renderInput");
      if (!in.empty())
        self.input.assign(in.begin(), in.end());
      self.clocks.push_back(clock);
      std::fill(out.begin(), out.end(), 0.5f);
    };
    callbacks.capture = [](void *context, std::span<const float> in, std::uint32_t,
                           DeviceClock) noexcept {
      auto &self = *static_cast<Fixture *>(context);
      self.delivered.push_back("capture");
      self.input.assign(in.begin(), in.end());
    };
    callbacks.reset = [](void *context, DeviceDirection, DeviceResetReason reason) noexcept {
      static_cast<Fixture *>(context)->resets.push_back(reason);
    };
    device = makeAsioDevice(
        callbacks, {[] { return std::vector<AsioRegistration>{{L"Fake", clsid, L"kernel32.dll"}}; },
                    [this](const std::wstring &) { return &driver; }, testClock,
                    std::make_unique<FakeInputs>(innerInputs)});
  }

  DeviceError open(std::uint32_t rate = 48000, std::vector<std::uint32_t> channels = {0, 1},
                   bool measure = false) {
    return device->openOutput({{driverId, std::move(channels)}, rate, {}, measure}, output);
  }
  DeviceError select(const char *id, std::vector<std::uint32_t> channels = {}) {
    const DeviceRequest request{{id, std::move(channels)}};
    return device->replaceInput(&request, inputFormat);
  }
  DeviceError openExact(std::vector<std::uint32_t> channels, bool measure = false) {
    return device->openOutput({{driverId, std::move(channels), true}, 48000, {}, measure}, output);
  }
  DeviceError selectExact(std::vector<std::uint32_t> channels) {
    const DeviceRequest request{{driverId, std::move(channels), true}};
    return device->replaceInput(&request, inputFormat);
  }
  void pollAfter(std::uint64_t milliseconds) {
    clockNs += milliseconds * millisecond;
    device->poll();
  }
  void showPanel() {
    device->openControlPanel(nullptr);
    while (!driver.panelShown)
      Sleep(1);
  }
  void hidePanel() {
    driver.closePanel = true;
    while (driver.panelShown)
      Sleep(1);
    // The device learns of the closing just after the driver returns.
    Sleep(20);
  }
};

void testLifetime() {
  Fixture test;
  check(test.open() == DeviceError::None, "A driver opens");
  check(test.output.sampleRate == 48000 && test.output.selectedChannels == 2 &&
            test.output.bufferFrames == 4 && test.output.latencyFrames == 48,
        "The opened format describes the driver");
  check(test.device->start() == DeviceError::None, "A driver starts");
  test.driver.fire(1);
  check(test.driver.buffer(0, 1)[0] == 0.5f && test.driver.buffer(1, 1)[3] == 0.5f,
        "Rendered samples reach every output");
  test.driver.fire();
  check(test.clocks.size() == 2 && test.clocks[1].position == 4 &&
            test.clocks[1].deviceTimeNs - test.clocks[1].timeNs == millisecond,
        "The clock counts frames and includes the output latency");
  test.device->stop();
  test.driver.fire();
  check(test.driver.buffer(0)[0] == 0 && test.clocks.size() == 2, "A stopped device is silent");
  test.device->close();
  test.driver.fire();
  test.device->close();
  check(test.driver.events() ==
            Events{"init",           "getChannels",    "getChannelInfo", "getChannelInfo",
                   "getChannelInfo", "getChannelInfo", "getChannelInfo", "getChannelInfo",
                   "setSampleRate",  "getSampleRate",  "getBufferSize",  "createBuffers",
                   "getChannelInfo", "getChannelInfo", "getChannelInfo", "getChannelInfo",
                   "getChannelInfo", "getChannelInfo", "outputReady",    "getLatencies",
                   "start",          "stop",           "disposeBuffers", "release"},
        "Driver calls are ordered");
  check(!test.driver.foreignCall, "Every driver call stays on its thread");
  check(test.open() == DeviceError::None, "A closed device reopens");
}

void testStopPlaysSilence() {
  Fixture test;
  // Half a second per buffer gives the slow callbacks below plenty of time.
  test.driver.frames = 24000;
  test.open();
  test.device->start();
  test.driver.fire(0);
  test.driver.fire(1);
  check(!test.driver.silent(), "Both buffers are audible before stopping");
  std::thread callbacks([&] {
    for (ASIOInt32 half = 0; !test.driver.silent(); half ^= 1) {
      Sleep(50);
      test.driver.fire(half);
    }
  });
  test.device->stop();
  callbacks.join();
  check(test.driver.silentAtStop, "Both buffers are silenced before the driver stops");
}

void testPanel() {
  Fixture test;
  test.open();
  test.driver.clearEvents();
  test.showPanel();
  test.device->openControlPanel(nullptr);
  check(test.device->start() == DeviceError::None, "Starting does not wait for the panel");
  check(test.driver.events() == Events{"panel"}, "Commands wait for the panel");
  test.hidePanel();
  test.device->stop();
  check(test.driver.events() == Events{"panel", "panelClosed", "start", "stop"},
        "Commands run after the panel, which opens only once");

  test.device->start();
  test.driver.clearEvents();
  test.showPanel();
  test.device->stop();
  test.driver.fire();
  check(test.driver.buffer(0)[0] == 0, "Stopping behind the panel silences the driver");
  test.device->start();
  test.driver.fire();
  check(test.driver.buffer(0)[0] == 0.5f, "Starting behind the panel resumes the driver");
  test.driver.notify(kAsioResetRequest);
  test.pollAfter(5000);
  check(test.resets.empty(), "Resets and stalls are held behind the panel");
  test.hidePanel();
  test.pollAfter(100);
  test.pollAfter(100);
  check(test.resets == std::vector{DeviceResetReason::FormatChanged},
        "One held reset follows the panel");
  check(test.driver.events() == Events{"panel", "panelClosed"}, "The driver kept running");

  Fixture failing;
  failing.open();
  failing.driver.errors["start"] = ASE_HWMalfunction;
  failing.showPanel();
  failing.device->start();
  failing.hidePanel();
  failing.device->poll();
  check(failing.resets == std::vector{DeviceResetReason::StreamError},
        "A delayed start failure requests recovery");
}

void testInput() {
  Fixture test;
  test.open();
  test.device->start();
  test.driver.clearEvents();
  test.driver.fire();
  check(test.output.synchronousInput && test.delivered == Events{"render"},
        "No input is delivered before selection");

  check(test.select(driverId) == DeviceError::None && test.inputFormat.selectedChannels == 2 &&
            test.inputFormat.channels == 4 && test.inputFormat.synchronousInput,
        "Automatic input stays within the requested output width");
  test.driver.buffer(2)[0] = 0.25f;
  test.driver.buffer(5)[3] = -0.25f;
  test.driver.fire();
  check(test.delivered.back() == "renderInput" && test.input.size() == 8 && test.input[0] == 0.25f,
        "Matching rates deliver input with the output");
  check(test.select(driverId, {3}) == DeviceError::None, "Input channels change live");
  test.driver.fire();
  check(test.input.size() == 4 && test.input[3] == -0.25f, "The selected channel is delivered");
  check(test.select(driverId, {4}) == DeviceError::UnsupportedFormat, "Missing inputs are refused");
  check(test.select("asio:{other}") == DeviceError::Unavailable, "Another driver is refused");

  test.innerInputs.clear();
  check(test.select(systemAudioId) == DeviceError::None &&
            test.innerInputs == Events{systemAudioId},
        "Other inputs use the inner device");
  test.driver.fire();
  check(test.delivered.back() == "render", "Other inputs stop driver delivery");
  test.select(driverId);
  check(test.innerInputs.back() == "none", "Driver input releases the inner device");
  test.device->replaceInput(nullptr, test.inputFormat);
  test.driver.fire();
  check(test.delivered.back() == "render", "Removing the input stops its delivery");
  check(test.driver.events().empty(), "Changing inputs never calls the driver");

  Fixture mismatch;
  mismatch.driver.rate = 44100;
  mismatch.driver.fixedRate = true;
  mismatch.open();
  mismatch.select(driverId);
  mismatch.device->start();
  mismatch.driver.fire();
  check(mismatch.output.sampleRate == 44100 && !mismatch.output.synchronousInput &&
            mismatch.delivered == Events{"capture", "render"},
        "Different rates deliver input before the output");

  Fixture measurement;
  measurement.driver.rate = 44100;
  measurement.driver.fixedRate = true;
  measurement.open(48000, {0, 1}, true);
  check(measurement.output.synchronousInput, "Measurements always use synchronous input");
}

void testChosenChannels() {
  Fixture test;
  test.driver.inputs = test.driver.outputs = 20;
  check(test.openExact({18, 3}) == DeviceError::None && test.output.channels == 20 &&
            test.output.selectedChannels == 2,
        "Any physical output can be chosen");
  check(test.driver.createdOutputs == std::vector<ASIOInt32>{18, 3},
        "The chosen outputs keep their order");
  const auto names = test.device->channelNames(DeviceDirection::Output);
  check(names.size() == 20 && names[2] == "o3" + std::string(30, 'o'),
        "Every physical output is named");
  test.device->start();
  test.driver.clearEvents();
  check(test.selectExact({19, 2}) == DeviceError::None, "Any physical input can be chosen");
  test.driver.buffer(2 + 19)[0] = 0.25f;
  test.driver.buffer(2 + 2)[0] = -0.25f;
  test.driver.fire();
  check(test.input.size() == 8 && test.input[0] == 0.25f && test.input[4] == -0.25f,
        "The chosen inputs keep their order");
  check(test.selectExact({20}) == DeviceError::ChannelsUnavailable &&
            test.inputFormat.channels == 20 && test.inputFormat.selectedChannels == 0,
        "A missing chosen input is reported with the physical count");
  test.driver.fire();
  check(test.delivered.back() == "render", "A missing chosen input delivers nothing");
  check(test.driver.events().empty(), "Choosing inputs never calls the driver");
  check(test.device->channelNames(DeviceDirection::Input).size() == 20, "Inputs are named");
  test.select(systemAudioId);
  check(test.device->channelNames(DeviceDirection::Input).empty(),
        "Other inputs do not take the driver's names");

  for (const bool measure : {false, true}) {
    Fixture missing;
    check(missing.openExact({0, 2}, measure) == DeviceError::ChannelsUnavailable &&
              missing.output.channels == 2 && missing.driver.memory.empty() &&
              missing.device->channelNames(DeviceDirection::Output).size() == 2,
          "A missing chosen output is refused and the existing ones stay known");
    check(missing.openExact({1}) == DeviceError::None, "Another choice opens afterwards");
  }
}

void testFormats() {
  constexpr std::array samples{0.0f, 0.5f, -0.5f, -1.0f, 2.0f, -2.0f};
  constexpr std::array types{ASIOSTInt16LSB,   ASIOSTInt24LSB,   ASIOSTInt32LSB,
                             ASIOSTInt32LSB16, ASIOSTInt32LSB18, ASIOSTInt32LSB20,
                             ASIOSTInt32LSB24, ASIOSTFloat32LSB, ASIOSTFloat64LSB};
  for (const auto type : types) {
    const auto format = AsioSampleFormat::from(type);
    if (!format) {
      check(false, "A supported format is recognized");
      continue;
    }
    std::array<std::uint8_t, samples.size() * 8> bytes{};
    std::array<float, samples.size()> decoded{};
    format->encode(samples, bytes.data());
    format->decode(bytes.data(), decoded);
    for (std::size_t i = 0; i < samples.size(); ++i) {
      const float expected =
          format->pcm.floating ? samples[i] : std::clamp(samples[i], -1.0f, 1.0f);
      check(std::abs(decoded[i] - expected) < 1.0f / 16384, "Samples survive conversion");
    }
  }
  std::int32_t aligned[2];
  constexpr std::array fullScale{1.0f, -1.0f};
  AsioSampleFormat::from(ASIOSTInt32LSB24)->encode(fullScale, aligned);
  check(aligned[0] == 0x7fffff && aligned[1] == -0x800000,
        "Right-justified samples keep their range and sign");
  check(!AsioSampleFormat::from(ASIOSTInt32MSB) && !AsioSampleFormat::from(ASIOSTDSDInt8LSB1),
        "Other formats are refused");
}

void testResets() {
  Fixture test;
  test.driver.notifyWhileOpening = true;
  test.open();
  test.device->start();
  test.pollAfter(600);
  check(test.resets.empty(), "Notifications while opening are ignored");

  test.driver.callbacks->sampleRateDidChange(0);
  test.driver.callbacks->sampleRateDidChange(48000);
  test.pollAfter(600);
  check(test.resets.empty(), "An unchanged rate is ignored");

  test.driver.fire();
  test.driver.notify(kAsioResetRequest);
  test.pollAfter(400);
  test.driver.notify(kAsioLatenciesChanged);
  test.pollAfter(400);
  check(test.resets.empty(), "A burst delays the reset");
  test.driver.fire();
  test.pollAfter(100);
  test.pollAfter(600);
  check(test.resets == std::vector{DeviceResetReason::FormatChanged}, "A burst makes one reset");

  test.driver.callbacks->sampleRateDidChange(96000);
  test.pollAfter(500);
  check(test.resets.size() == 2, "A rate change makes a reset");

  test.driver.notify(kAsioResyncRequest);
  test.driver.fire();
  test.driver.fire();
  check(test.clocks[test.clocks.size() - 2].discontinuity && !test.clocks.back().discontinuity,
        "A resync marks the next block");

  test.resets.clear();
  test.pollAfter(0);
  test.pollAfter(1999);
  check(test.resets.empty(), "A short pause is not a stall");
  test.pollAfter(1);
  check(test.resets == std::vector{DeviceResetReason::Stalled}, "A halted driver stalls");
}

void testErrors() {
  const auto failure = [](const char *operation, ASIOError error) {
    Fixture test;
    test.driver.errors[operation] = error;
    return test.open();
  };
  check(failure("init", ASE_HWMalfunction) == DeviceError::Busy, "A failed init is busy");
  check(failure("getChannels", ASE_NotPresent) == DeviceError::Unavailable,
        "Missing hardware is unavailable");
  check(failure("getSampleRate", ASE_NoClock) == DeviceError::UnsupportedFormat,
        "A missing clock is a format problem");
  check(failure("createBuffers", ASE_NoMemory) == DeviceError::Internal,
        "Failed buffers are an internal problem");

  Fixture unregistered;
  DeviceStreamFormat format;
  check(unregistered.device->openOutput({{"asio:{other}", {}}}, format) == DeviceError::Unavailable,
        "An unregistered driver is unavailable");
  Fixture silent;
  silent.driver.outputs = 0;
  check(silent.open() == DeviceError::UnsupportedFormat, "A driver needs an output");
  Fixture narrow;
  check(narrow.open(48000, {0, 1, 2}, true) == DeviceError::UnsupportedFormat,
        "A measurement needs every requested output");
  check(narrow.open(48000, {0, 1, 2}) == DeviceError::None && narrow.output.selectedChannels == 2,
        "Playback uses the outputs that exist");

  Fixture foreign;
  foreign.driver.type = ASIOSTInt24MSB;
  check(foreign.open() == DeviceError::UnsupportedFormat, "An unsupported format is refused");
  auto events = foreign.driver.events();
  check(events.size() > 2 && events[events.size() - 2] == "disposeBuffers" &&
            events.back() == "release",
        "A failed open releases what it created");
  foreign.device->close();
  check(foreign.driver.events() == events, "Closing after a failed open does nothing");
}

void testEnumeration() {
  const std::array registrations{
      AsioRegistration{L"Fake", clsid, L"\"kernel32.dll\""},
      AsioRegistration{L"Missing library", clsid, L"effetune-missing-driver.dll"},
      AsioRegistration{L"Bad class", L"invalid", L"kernel32.dll"}};
  const auto drivers = usableAsioDrivers(registrations);
  check(drivers.size() == 1 && drivers[0].id == driverId && drivers[0].name == "Fake",
        "Only usable drivers are listed");
  Fixture test;
  DeviceList list;
  check(test.device->list(list) == DeviceError::None && list.backend == "ASIO" &&
            list.outputs.size() == 1 && list.outputs[0].channels == 16 &&
            !list.outputs[0].isDefault && list.inputs.size() == 2 &&
            list.inputs[0].id == driverId && list.inputs[1].id == "mic",
        "Drivers and the other inputs are listed");
  check(test.driver.events().empty(), "Listing never loads a driver");
}
} // namespace

int main() {
  testLifetime();
  testStopPlaysSilence();
  testPanel();
  testInput();
  testChosenChannels();
  testFormats();
  testResets();
  testErrors();
  testEnumeration();
  if (!failures)
    std::puts("asio device tests passed");
  return failures != 0;
}
