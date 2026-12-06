#pragma once
#include "device/device.h"
#include <array>
#include <atomic>
#include <chrono>
#include <thread>

namespace effetune::audio {
// Opt-in fixture for the timed null device's stdio integration tests.
class NullProcessTap final : public ProcessTap {
public:
  explicit NullProcessTap(DeviceCallbacks callbacks) : callbacks_(callbacks) {}
  ~NullProcessTap() override { stop(); }
  std::vector<TapApp> list(const std::string &uid) override {
    std::vector<TapApp> apps{
        {"allow", "Player", "Null output", !uid.empty(), "fixture-player", "test-birth"},
        {"deny", "Denied player", "Null output", !uid.empty()},
        {"delayed", "Waiting player", "Null output", !uid.empty()},
        {"blocked", "Unanswered request", "Null output", !uid.empty()},
        {"silent", "Silent player", "Null output", !uid.empty()},
        {"lost", "Stopped input", "Null output", !uid.empty()}};
    if (frames_.load())
      apps.push_back({"second", "Second player", "Null output", !uid.empty()});
    return apps;
  }
  bool select(const std::string &token) override {
    token_ = token;
    return true;
  }
  std::string prepare(const std::string &, DeviceStreamFormat &f) override {
    if (token_ == "deny")
      return "permissionDenied";
    if (token_ == "delayed")
      std::this_thread::sleep_for(std::chrono::milliseconds(300));
    if (token_ == "blocked")
      std::this_thread::sleep_for(std::chrono::seconds(5));
    if (token_ != "allow" && token_ != "second" && token_ != "delayed" && token_ != "blocked" &&
        token_ != "lost" && token_ != "silent")
      return "targetEnded";
    lost_ = token_ == "lost";
    silent_ = token_ == "silent";
    f = {48000, 2, 2, 480, 0, false};
    frames_ = 0;
    return {};
  }
  std::string start(const std::string &, const std::function<bool()> &current) override {
    if (!current())
      return "cancelled";
    stop();
    stopRequested_.store(false);
    thread_ = std::thread([this] {
      std::array<float, 960> pcm{};
      pcm.fill(silent_ ? 0.f : .25f);
      while (!stopRequested_.load()) {
        if (!lost_ || frames_.load() < 4800) {
          callbacks_.capture(callbacks_.context, pcm, 480, {frames_.load(), 0, false});
          frames_.fetch_add(480);
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
      }
    });
    return {};
  }
  std::string health(const std::string &) override { return {}; }
  std::uint64_t frames() const noexcept override { return frames_.load(); }
  bool stop() noexcept override {
    stopRequested_.store(true);
    if (thread_.joinable())
      thread_.join();
    return true;
  }

private:
  DeviceCallbacks callbacks_;
  std::string token_;
  std::atomic<std::uint64_t> frames_{0};
  bool lost_ = false, silent_ = false;
  std::atomic<bool> stopRequested_{false};
  std::thread thread_;
};
} // namespace effetune::audio
