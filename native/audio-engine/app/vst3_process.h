#pragma once
#include "vst3-host/protocol/vst3_frame.h"
#include "vst3-host/protocol/vst3_shm.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>

namespace effetune::audio {
// Arguments for one host node process (PROTOCOL 3.1). Paths are UTF-8.
struct Vst3Launch {
  std::string host;
  std::string module;
  std::string cid;
  bool offline = false;
  unsigned rate = 0;
  unsigned maxFrames = 0;
  unsigned channels = 0;
};

// One effetune-vst3-host --node process with its shared memory, wake objects and
// control pipes. A reader thread decodes the host's control frames into an inbox.
// Everything but idle(), submit() and await() runs on the control thread.
class Vst3Process {
public:
  Vst3Process() noexcept = default;
  Vst3Process(const Vst3Process &) = delete;
  Vst3Process &operator=(const Vst3Process &) = delete;
  ~Vst3Process() { stop(); }

  bool start(const Vst3Launch &launch);
  // Closes the host's stdin, then kills the host if it does not exit promptly.
  void stop() noexcept;
  bool exited() noexcept;
  // True once the host's stdout reached its end (the host exited or broke the stream).
  bool ended() const noexcept { return ended_.load(std::memory_order_acquire); }
  // Makes a pending or later await() return false at once; start() clears it.
  void abort() noexcept;
  void resume() noexcept { aborted_.store(false, std::memory_order_release); }
  bool aborted() const noexcept { return aborted_.load(std::memory_order_acquire); }

  const vst3shm::View &shm() const noexcept { return shm_; }
  // True when no request is outstanding, so the engine may write the next input.
  bool idle() const noexcept;
  // Posts the block already written to shared memory, unless the previous
  // request is still outstanding.
  bool submit() noexcept;
  // Waits for the answer to the last request until deadlineNs on the
  // DeadlineClock scale, or until abort().
  bool await(std::int64_t deadlineNs) noexcept;

  bool send(const vst3frame::JsonValue &json, const std::vector<std::uint8_t> &bytes = {});
  // Lets the host bring its editor window to the front once (Windows; elsewhere nothing).
  void allowForeground() noexcept;
  // Moves the control frames received so far to the end of out.
  void poll(std::deque<vst3frame::Message> &out);

private:
  bool sendBytes(const void *bytes, std::size_t size) noexcept;
  // Blocking read from the host's stdout; returns 0 at the end of the stream.
  std::ptrdiff_t receive(void *bytes, std::size_t size) noexcept;
  void startReader();
  void stopProcess() noexcept;

  std::thread reader_;
  std::mutex inboxLock_;
  std::deque<vst3frame::Message> inbox_;
  std::atomic<bool> ended_{false};
  std::atomic<bool> aborted_{false};
  vst3shm::View shm_;
  std::size_t mappedBytes_ = 0;
#if defined(_WIN32)
  void *mapping_ = nullptr;
  void *request_ = nullptr;
  void *response_ = nullptr;
  void *process_ = nullptr;
  void *stdin_ = nullptr;
  void *stdout_ = nullptr;
#else
  int pid_ = -1;
  int stdin_ = -1;
  int stdout_ = -1;
#endif
};

// The host executable installed beside the running engine.
std::string defaultVst3HostPath();
} // namespace effetune::audio
