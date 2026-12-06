#pragma once
#include "device_host.h"
#include "frame.h"
#include <mutex>
#include <thread>

namespace effetune::audio {
class ProcessTapControl : public std::enable_shared_from_this<ProcessTapControl> {
public:
  ProcessTapControl(std::shared_ptr<DeviceHost> device, bool test);
  ~ProcessTapControl();
  bool supported() const noexcept { return bool(tap_); }
  bool busy() const noexcept { return reserved_.load() != 0; }
  bool current(unsigned generation) const noexcept {
    return generation && current_.load() == generation;
  }
  // Reader thread. Invalidate the selection before any queued source can reach render.
  void observe(Frame &frame);
  void parentGone() noexcept;
  void finishAfterEof();
  void invalidate(const char *reason) noexcept;
  // Control thread. Return true for a handled command.
  bool handle(const Frame &frame);
  void poll();
  bool defer(const Frame &frame) const;

private:
  enum class Phase { Idle, Preparing, Registered, Started, Flowing, Stopping, Released };
  void pollWatch();
  void run(unsigned generation, std::string uid);
  void report(unsigned generation, std::string_view state, std::string_view reason = {});
  const std::shared_ptr<DeviceHost> owner_;
  DeviceHost &device_;
  std::unique_ptr<ProcessTap> tap_;
  std::thread worker_;
  std::vector<TapApp> apps_;
  std::atomic<unsigned> reserved_{0}, current_{0};
  unsigned lastGeneration_ = 0; // Reader only.
  std::atomic<const char *> cancelled_{nullptr};
  std::atomic<Phase> phase_{Phase::Idle};
  std::atomic<bool> start_{false}, localWanted_{true}, inputWanted_{true};
  std::atomic<std::uint64_t> cancelTime_{0};
  DeviceStreamFormat format_{};
  unsigned selectedOutputGeneration_ = 0;
  unsigned selectedResetGeneration_ = 0;
  std::string selectedUid_;
  std::mutex gate_;
  std::string failure_;
  bool installed_ = false, prepared_ = false, processing_ = false, stopUnconfirmed_ = false;
  unsigned watchId_ = 0, watchOutput_ = 0;
  bool refreshWatch_ = false, wakeSent_ = false;
  std::string watchIdentity_, skipIncarnation_;
  std::optional<TapApp> matched_;
};
} // namespace effetune::audio
