#include "app/device_host.h"
#include <algorithm>
#include <iostream>
#include <stdexcept>

using namespace effetune::audio;

namespace {
constexpr unsigned frames = 128;

void require(bool ok, const char *message) {
  if (!ok)
    throw std::runtime_error(message);
}

// Delivers its input with the output callback, and calls back while an input is being switched,
// before the host can queue the matching session command.
class SynchronousDevice final : public AudioDevice {
public:
  explicit SynchronousDevice(DeviceCallbacks callbacks) : callbacks_(callbacks) { active = this; }
  ~SynchronousDevice() override { active = nullptr; }

  DeviceError list(DeviceList &result) override {
    result = {"wasapi", {{"output", "Output", 2, true}}, {}};
    return DeviceError::None;
  }
  DeviceError openOutput(const DeviceRequest &request, DeviceStreamFormat &result) override {
    outputSelection = request.selection;
    if (missingOutput) {
      result.channels = 2;
      return DeviceError::ChannelsUnavailable;
    }
    result = {48000, 2, 2, frames, frames, false, frames};
    return DeviceError::None;
  }
  // The identifier is the number of input channels.
  DeviceError replaceInput(const DeviceRequest *request, DeviceStreamFormat &result) override {
    inputSelection = request ? request->selection : DeviceSelection{};
    inputChannels_ = request ? unsigned(std::stoul(request->selection.id)) : 0;
    result = {};
    if (inputChannels_)
      result = {48000, inputChannels_, inputChannels_, frames, frames, true, frames};
    if (running_)
      callback();
    return DeviceError::None;
  }
  DeviceError start() override {
    running_ = true;
    return DeviceError::None;
  }
  void stop() noexcept override { running_ = false; }
  void close() noexcept override { running_ = false; }
  void poll() noexcept override {}
  void openControlPanel(void *owner) override { panelOwner = owner; }

  void callback() {
    const std::vector<float> input(std::size_t(inputChannels_) * frames, .25f);
    callbacks_.render(callbacks_.context, output, input, frames, {});
  }

  static inline SynchronousDevice *active = nullptr;
  std::vector<float> output = std::vector<float>(2 * frames);
  void *panelOwner = nullptr;
  DeviceSelection outputSelection, inputSelection;
  bool missingOutput = false;

private:
  DeviceCallbacks callbacks_;
  unsigned inputChannels_ = 0;
  bool running_ = false;
};

void testSynchronousInput() {
  DeviceHost host("wasapi");
  auto &device = *SynchronousDevice::active;
  SessionFormat format;
  require(host.open(format, "default", "none", {}) == DeviceError::None, "Open the output");
  require(host.start() == DeviceError::None, "Start the output");
  device.callback();

  for (const char *input : {"2", "1", "none", "2"}) {
    const auto position = host.session.position();
    require(host.replaceInput(input) == DeviceError::None, "Switch the input");
    require(host.session.position() == position + frames,
            "A mismatched input block interrupted the output");
    device.callback();
    require(host.takeReset() == 0, "A mismatched input block reset the device");
  }

  for (unsigned i = 0; i < 1000; ++i)
    device.callback();
  require(std::all_of(device.output.begin(), device.output.end(),
                      [](float sample) { return sample == .25f; }),
          "The switched input was not rendered");
  DeviceHost::ClockSnapshot clock{};
  require(host.clock(clock) && clock.captureTarget == 0 && clock.captureRatio == 0. &&
              clock.captureConverterDelay == 0.,
          "Synchronous input reported capture FIFO delays");

  host.openControlPanel(&host);
  require(device.panelOwner == &host, "The control panel request did not reach the device");
}

void testChannelMaps() {
  DeviceHost host("wasapi");
  auto &device = *SynchronousDevice::active;
  using Channels = std::vector<unsigned>;
  const auto selected = [&](const Channels &output, bool exactOutput, const Channels &input,
                            bool exactInput) {
    return device.outputSelection.channels == output &&
           device.outputSelection.exact == exactOutput && device.inputSelection.channels == input &&
           device.inputSelection.exact == exactInput;
  };
  SessionFormat format;
  require(host.open(format, "output", "2", {}, {}, {5, 4}, {3, 2}) == DeviceError::None &&
              selected({5, 4}, true, {3, 2}, true),
          "The chosen channels did not reach the device");
  device.outputSelection = device.inputSelection = {};
  require(host.recover(false) == DeviceError::None && selected({5, 4}, true, {3, 2}, true),
          "Recovery lost the chosen channels");
  require(host.replaceInput("2") == DeviceError::None && selected({5, 4}, true, {}, false),
          "A new input kept the previous channels");

  device.missingOutput = true;
  require(host.recover(false) == DeviceError::ChannelsUnavailable && !host.session.isOpen() &&
              host.physicalOutputs().count == 2,
          "A missing channel was replaced or its device was not described");
  device.missingOutput = false;
  require(host.openMeasurement(48000, "output", 2, "1", {0}, 0, 0, false, {}, {5, 4}) ==
                  DeviceError::None &&
              device.outputSelection.channels == Channels{5, 4} && device.outputSelection.exact,
          "A measurement did not use the chosen outputs");
}
} // namespace

namespace effetune::audio {
std::unique_ptr<AudioDevice> makeWasapiDevice(DeviceCallbacks callbacks) {
  return std::make_unique<SynchronousDevice>(callbacks);
}
} // namespace effetune::audio

int main() {
  try {
    testSynchronousInput();
    testChannelMaps();
    std::cout << "device host: ok\n";
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
