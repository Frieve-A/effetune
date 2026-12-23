#pragma once

#include <cstdint>
#include <functional>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace effetune::audio {

enum class DeviceDirection { Output, Input };
enum class DeviceResetReason {
  Unavailable,
  DefaultChanged,
  FormatChanged,
  Rerouted,
  Stopped,
  Interrupted,
  StreamError,
  Stalled,
};
enum class DeviceError {
  None,
  Unavailable,
  Busy,
  UnsupportedFormat,
  Permission,
  Internal,
  ExclusiveNotAllowed,
  ChannelsUnavailable,
};
struct DeviceBufferSettings {
  std::uint32_t wasapiBufferMs{50};
  std::uint32_t coreAudioBufferFrames{512};
  std::uint32_t pulseBufferMs{40};
  std::uint32_t alsaPeriodFrames{512};
  std::uint32_t alsaPeriods{3};
  bool wasapiExclusive{};
};
inline constexpr char systemAudioId[] = "system-audio";

inline std::string_view deviceErrorName(DeviceError value) {
  switch (value) {
  case DeviceError::Unavailable:
    return "unavailable";
  case DeviceError::Permission:
    return "permission";
  case DeviceError::Busy:
    return "busy";
  case DeviceError::ExclusiveNotAllowed:
    return "exclusiveNotAllowed";
  case DeviceError::ChannelsUnavailable:
    return "channelsUnavailable";
  case DeviceError::UnsupportedFormat:
    return "unsupportedFormat";
  default:
    return "internal";
  }
}

struct DeviceInfo {
  std::string id;
  std::string name;
  std::uint32_t channels{};
  bool isDefault{};
};

struct DeviceList {
  std::string backend;
  std::vector<DeviceInfo> outputs;
  std::vector<DeviceInfo> inputs;
};

struct DeviceSelection {
  std::string id{"default"};
  std::vector<std::uint32_t> channels;
  // The user chose these channels, so a missing one is an error instead of being left out.
  bool exact{};
};

struct DeviceRequest {
  DeviceSelection selection;
  std::uint32_t pipelineRate{48000};
  DeviceBufferSettings buffer{};
  bool measureClock{};
  std::string loopbackEndpointId{};
};

struct DeviceStreamFormat {
  std::uint32_t sampleRate{};
  std::uint32_t channels{};
  std::uint32_t selectedChannels{};
  std::uint32_t periodFrames{};
  std::uint32_t latencyFrames{};
  bool synchronousInput{};
  std::uint32_t bufferFrames{};
};

struct DeviceClock {
  std::uint64_t position{};
  std::uint64_t timeNs{};
  bool discontinuity{};
  std::uint64_t deviceTimeNs{};
};

struct DeviceCallbacks {
  void *context{};
  // Each planar span stores one contiguous frames-sized range per channel.
  void (*render)(void *, std::span<float>, std::span<const float>, std::uint32_t,
                 DeviceClock) noexcept {};
  void (*capture)(void *, std::span<const float>, std::uint32_t, DeviceClock) noexcept {};
  // Reset notifications can arrive from a backend provider or audio thread.
  void (*reset)(void *, DeviceDirection, DeviceResetReason) noexcept {};
};

struct TapApp {
  std::string token;
  std::string name;
  std::string outputName;
  bool sameOutput{};
  std::string identity{}, incarnation{};
};

class ProcessTap {
public:
  virtual ~ProcessTap() = default;
  virtual std::vector<TapApp> list(const std::string &outputUid) = 0;
  // Waiting never creates a tap. A separate snapshot keeps dialog selections valid.
  virtual void watch(bool) {}
  virtual bool watchChanged() { return false; }
  virtual std::vector<TapApp> watchList(const std::string &uid) { return list(uid); }
  // The control thread pins the candidate before launching the capture worker.
  // Discovery may continue while the worker prepares, starts, or stops this selection.
  virtual bool select(const std::string &token) = 0;
  virtual std::string prepare(const std::string &outputUid, DeviceStreamFormat &format) = 0;
  virtual std::string start(const std::string &outputUid, const std::function<bool()> &current) = 0;
  virtual std::string health(const std::string &outputUid) = 0;
  virtual std::uint64_t frames() const noexcept = 0;
  virtual bool stop() noexcept = 0;
};

class AudioDevice {
public:
  virtual ~AudioDevice() = default;

  virtual DeviceError list(DeviceList &result) = 0;
  virtual std::unique_ptr<ProcessTap> makeProcessTap() { return {}; }
  virtual std::string outputUid() const { return {}; }
  // Opening fails with ChannelsUnavailable when an exact selection does not exist. The physical
  // channel count in the result and the channel names are valid in that case too.
  virtual DeviceError openOutput(const DeviceRequest &request, DeviceStreamFormat &result) = 0;
  // Capture lifetime follows selection independently of the output stream.
  virtual DeviceError replaceInput(const DeviceRequest *request, DeviceStreamFormat &result) = 0;
  virtual DeviceError start() = 0;
  virtual bool outputStopped() const noexcept { return false; }
  virtual void stop() noexcept = 0;
  virtual void close() noexcept = 0;
  virtual void poll() noexcept = 0;
  virtual void openControlPanel(void *) {}
  // The names of all physical channels of the open device, or nothing when the driver has none.
  virtual std::vector<std::string> channelNames(DeviceDirection) const { return {}; }
};

std::unique_ptr<AudioDevice> makeWasapiDevice(DeviceCallbacks callbacks);
std::unique_ptr<AudioDevice> makeMiniaudioDevice(DeviceCallbacks callbacks,
                                                 bool useTestNull = false);

} // namespace effetune::audio
