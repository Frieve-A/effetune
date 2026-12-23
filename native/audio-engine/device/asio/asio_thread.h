#pragma once

#include "device/windows_support.h"

#include <deque>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <thread>

namespace effetune::audio {

// The single-threaded apartment that owns a driver. Commands run one at a time in posting order and
// only from the thread's own loop, so a message loop inside a driver never nests them.
class AsioThread {
public:
  AsioThread();
  // Finishes the queued commands first.
  ~AsioThread();
  AsioThread(const AsioThread &) = delete;
  AsioThread &operator=(const AsioThread &) = delete;

  void post(std::function<void()> command);
  template <typename Command> auto run(Command command) {
    auto task = std::make_shared<std::packaged_task<decltype(command())()>>(std::move(command));
    auto result = task->get_future();
    post([task] { (*task)(); });
    return result.get();
  }
  // A hidden top-level window for the driver. Only commands may use it.
  HWND window() const noexcept { return window_; }

private:
  void loop() noexcept;

  std::mutex mutex_;
  std::deque<std::function<void()>> commands_;
  HANDLE wake_{};
  HWND window_{};
  bool ending_{};
  std::thread thread_;
};

} // namespace effetune::audio
