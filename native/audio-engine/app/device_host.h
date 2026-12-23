#pragma once

#include "device/device.h"
#include "frame.h"
#include "host/file_fifo.h"
#include "host/session.h"
#include "measurement.h"
#include "plugin_proxy.h"
#include <array>
#include <atomic>
#include <chrono>
#include <deque>
#include <functional>
#include <optional>
#include <vector>

namespace effetune::audio {
DeviceBufferSettings deviceBufferSettings(const JsonValue &message);
// Returns no channels for an absent list and nothing for a malformed one.
std::optional<std::vector<unsigned>> channelList(const JsonValue &message, const char *key);

class DeviceHost {
public:
  explicit DeviceHost(std::string_view backend, bool muteOutput = false);
  ~DeviceHost();
  FileFifo file;
  Session session;
  // One kernel set per branch, because both branches may hold the same node IDs.
  PluginHostKernels pluginHost{0};
  PluginHostKernels pluginHostParallel{1};
  DeviceList list();
  void openControlPanel(void *owner) {
    if (device_)
      device_->openControlPanel(owner);
  }
  std::unique_ptr<ProcessTap> makeProcessTap(bool test);
  std::string tapOutputUid() const;
  unsigned outputGeneration() const noexcept { return outputGeneration_; }
  unsigned deviceResetGeneration() const noexcept { return resetGeneration_.load(); }
  bool tapInputAvailable() const noexcept { return inputId_.empty() || inputId_ == "none"; }
  bool tapReturnAlive() const noexcept;
  bool tapReturnReady() const noexcept { return tapReturnReady_.load() && tapReturnAlive(); }
  bool tapCapable() const noexcept { return tapCapable_; }
  bool tapInputRendered() const noexcept { return tapInputRendered_.load(); }
  unsigned physicalDelayRequest() const noexcept { return physicalDelayRequest_.load(); }
  int physicalLocalGain() const noexcept { return physicalLocalGain_.load(); }
  bool renderedCommands() const noexcept { return renderedCommands_.load() == written_.load(); }
  bool tapSourceConflict() const noexcept { return tapSourceConflict_.load(); }
  void muteTapInput(bool mute) noexcept { tapInputMuted_.store(mute); }
  void preserveMixedHistory() noexcept { mixedHistory_.store(true); }
  bool switchTapInput(const DeviceStreamFormat &format);
  DeviceError openMeasurement(unsigned rate, const std::string &outputId, unsigned channels,
                              const std::string &inputId, std::vector<unsigned> indices,
                              unsigned deviceRate, unsigned captureRate, bool synchronous,
                              DeviceBufferSettings buffer, std::vector<unsigned> outputMap = {});
  void closeMeasurement() noexcept;
  bool measuring() const noexcept { return measuring_.load(); }
  Measurement measurement;
  std::span<const unsigned> measurementIndices() const noexcept { return measurementIndices_; }
  bool physical() const noexcept { return device_ != nullptr; }
  bool running() const noexcept { return running_; }
  void beginAsset() noexcept {
    assetDeadline_ = std::chrono::steady_clock::now() + std::chrono::seconds(2);
  }
  void endAsset() noexcept { assetDeadline_.reset(); }
  bool assetBusy() const noexcept { return assetDeadline_.has_value(); }
  DeviceError open(SessionFormat &format, const std::string &output, const std::string &input,
                   DeviceBufferSettings buffer, const std::string &loopbackEndpointId = {},
                   std::vector<unsigned> outputMap = {}, std::vector<unsigned> inputMap = {});
  DeviceError start();
  void stop() noexcept;
  void stall() noexcept;
  void close() noexcept;
  void poll() noexcept;
  // Request ownership without blocking. Continue polling timers and input while
  // the callback ramps to silence. A stopped device transfers immediately.
  bool acquire() noexcept;
  void release() noexcept;
  bool submit(std::function<void(Session &)> action);
  bool submit(std::function<void(Session &)> action, std::function<void()> finish);
  void finishCommands();
  void waitForOutput(unsigned branch, std::function<bool(const OutputStage &)> ready,
                     std::function<void()> finish);
  bool commandsSettled() const noexcept {
    return written_.load(std::memory_order_acquire) == consumed_.load(std::memory_order_acquire);
  }
  bool commandsFinished() const noexcept { return commandsSettled() && completions_.empty(); }
  DeviceError replaceInput(const std::string &id, const std::string &loopbackEndpointId = {},
                           std::vector<unsigned> inputMap = {});
  DeviceError recover(bool inputOnly);
  DeviceError recoverReset(int reasons);
  bool resetTestDevice(unsigned sampleRate, unsigned channels, std::string_view unavailableId,
                       bool loseInput);
  unsigned endpointEpoch(unsigned branch) const { return endpointEpochs_.at(branch); }
  bool startParallel(bool selectB);
  bool rebuilt() const noexcept { return rebuilt_; }
  unsigned recoveryId() const noexcept { return pendingRecovery_; }
  bool releaseRecovery(unsigned id, std::function<void()> released);
  bool readTestOutput(unsigned &frames, float &peak);
  bool setTestInput(float level);
  int takeReset() noexcept { return reset_.exchange(0, std::memory_order_acq_rel); }
  const DeviceStreamFormat &outputFormat() const noexcept { return output_; }
  const std::string &backend() const noexcept { return backend_; }
  const DeviceStreamFormat &inputFormat() const noexcept { return input_; }
  struct PhysicalChannels {
    unsigned count{};
    std::vector<std::string> names;
  };
  // These stay valid after a device was refused because a selected channel does not exist.
  const PhysicalChannels &physicalOutputs() const noexcept { return physicalOutputs_; }
  const PhysicalChannels &physicalInputs() const noexcept { return physicalInputs_; }
  struct ClockSnapshot {
    std::uint64_t timeNs, pipelineFrame, feedDelay, feedUnderruns, captureUnderruns;
    double converterDelay, captureRatio, captureConverterDelay;
    unsigned captureState, feedTarget, captureTarget;
  };
  bool clock(ClockSnapshot &out) const noexcept;
  std::uint64_t discontinuities() const noexcept { return discontinuities_.load(); }
  std::uint64_t callbackOverruns() const noexcept {
    return overruns_.load(std::memory_order_relaxed);
  }
  DeviceError inputError() const noexcept { return inputError_; }

private:
  enum class Owner { Audio, Requested, Control, Returned };
  static void render(void *, std::span<float>, std::span<const float>, unsigned,
                     DeviceClock) noexcept;
  static void capture(void *, std::span<const float>, unsigned, DeviceClock) noexcept;
  static void reset(void *, DeviceDirection, DeviceResetReason) noexcept;
  void renderOutput(std::span<float>, std::span<const float>, unsigned, DeviceClock) noexcept;
  bool exchangeCapture(unsigned channels, unsigned rate, bool muteInput, bool fromTap);
  void applyCommands() noexcept;
  std::unique_ptr<AudioDevice> device_;
  std::atomic<bool> measuring_{false};
  std::vector<unsigned> measurementIndices_;
  DeviceStreamFormat output_{}, input_{};
  DeviceError inputError_ = DeviceError::None;
  SessionFormat requested_;
  std::string outputId_, inputId_, loopbackEndpointId_;
  // The physical channels that the user chose, or empty to use the first ones.
  std::vector<unsigned> outputMap_, inputMap_;
  PhysicalChannels physicalOutputs_, physicalInputs_;
  DeviceBufferSettings buffer_;
  std::string backend_;
  bool reopening_ = false, rebuilt_ = false;
  bool openedOnce_ = false;
  std::array<unsigned, 2> endpointEpochs_{};
  unsigned lastRecovery_ = 0, pendingRecovery_ = 0;
  std::atomic<Owner> owner_{Owner::Control};
  std::atomic<int> reset_{0};
  std::atomic<bool> captureReady_{false};
  // Control owns this gate while playback is stopped. Capture callbacks only
  // try it once.
  std::atomic<bool> captureBusy_{true};
  std::atomic<std::uint64_t> captureGeneration_{0};
  // Producer overwrites each slot only after the audio consumer has returned
  // it.
  std::array<std::function<void(Session &)>, 64> commands_;
  std::deque<std::pair<std::uint64_t, std::function<void()>>> completions_;
  struct OutputWait {
    unsigned branch;
    std::function<bool(const OutputStage &)> ready;
    std::function<void()> finish;
  };
  std::vector<OutputWait> outputWaits_;
  std::atomic<std::uint64_t> written_{0}, consumed_{0};
  std::uint64_t reclaimed_ = 0;
  std::atomic<std::uint64_t> clockSequence_{0}, timeNs_{0}, position_{0}, feedDelay_{0},
      feedUnderruns_{0}, captureUnderruns_{0}, discontinuities_{0}, overruns_{0};
  std::atomic<double> converterDelay_{0}, captureRatio_{1}, captureConverterDelay_{0};
  std::atomic<unsigned> captureState_{0}, feedTarget_{0}, captureTarget_{0};
  bool running_ = false, resumeAfterStall_ = false;
  unsigned outputGeneration_ = 0;
  std::atomic<unsigned> resetGeneration_{0};
  bool tapCapable_ = false, testProcessTap_ = false;
  std::atomic<bool> tapSourceConflict_{false}, tapInputMuted_{false}, tapReturnReady_{false};
  std::atomic<bool> tapInputRendered_{false};
  std::atomic<unsigned> physicalDelayRequest_{0};
  std::atomic<int> physicalLocalGain_{-1};
  std::atomic<std::uint64_t> renderedCommands_{0};
  enum class TapPark { Idle, Requested, Parked };
  std::atomic<bool> mixedHistory_{false};
  bool tapSwitchPending_ = false;
  std::atomic<TapPark> tapPark_{TapPark::Idle};
  std::atomic<std::uint64_t> lastRenderNs_{0}, lastTapReturnNs_{0}, outputTimeoutNs_{2000000000};
  const bool muteOutput_;
  std::chrono::steady_clock::time_point deadline_{};
  std::optional<std::chrono::steady_clock::time_point> assetDeadline_;
};
} // namespace effetune::audio
