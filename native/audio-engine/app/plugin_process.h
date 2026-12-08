#pragma once
#include "plugin-host/protocol/plugin_frame.h"
#include "plugin-host/protocol/plugin_shm.h"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <thread>

namespace effetune::audio {
// Arguments for one host node process (PROTOCOL 3.1). Paths are UTF-8.
struct PluginHostLaunch {
  std::string host;
  std::string module;
  std::string cid;
  bool offline = false;
  unsigned rate = 0;
  unsigned maxFrames = 0;
  unsigned channels = 0;
  std::string format = "vst3";
};

// One effetune-plugin-host --node process with its shared memory, wake objects and
// control pipes. A reader thread decodes the host's control frames into an inbox.
// Everything but idle(), submit() and await() runs on the control thread.
class PluginHostProcess {
public:
  PluginHostProcess() noexcept = default;
  PluginHostProcess(const PluginHostProcess &) = delete;
  PluginHostProcess &operator=(const PluginHostProcess &) = delete;
  ~PluginHostProcess() { stop(); }

  bool start(const PluginHostLaunch &launch);
  // Closes the host's stdin, then kills the host if it does not exit promptly.
  void stop() noexcept;
  bool exited() noexcept;
  // True once the host's stdout reached its end (the host exited or broke the stream).
  bool ended() const noexcept { return ended_.load(std::memory_order_acquire); }
  // Makes a pending or later await() return false at once; start() clears it.
  void abort() noexcept;
  void resume() noexcept { aborted_.store(false, std::memory_order_release); }
  bool aborted() const noexcept { return aborted_.load(std::memory_order_acquire); }

  const pluginshm::View &shm() const noexcept { return shm_; }
  // True when no request is outstanding, so the engine may write the next input.
  bool idle() const noexcept;
  // Posts the block already written to shared memory, unless the previous
  // request is still outstanding.
  bool submit() noexcept;
  // Waits for the answer to the last request until deadlineNs on the
  // DeadlineClock scale, or until abort().
  bool await(std::int64_t deadlineNs) noexcept;

  bool send(const pluginframe::JsonValue &json, const std::vector<std::uint8_t> &bytes = {});
  // Lets the host bring its editor window to the front once (Windows; elsewhere nothing).
  void allowForeground() noexcept;
  // Moves the control frames received so far to the end of out.
  void poll(std::deque<pluginframe::Message> &out);

private:
  bool sendBytes(const void *bytes, std::size_t size) noexcept;
  // Blocking read from the host's stdout; returns 0 at the end of the stream.
  std::ptrdiff_t receive(void *bytes, std::size_t size) noexcept;
  void startReader();
  void stopProcess() noexcept;

  std::thread reader_;
  std::mutex inboxLock_;
  std::deque<pluginframe::Message> inbox_;
  std::atomic<bool> ended_{false};
  std::atomic<bool> aborted_{false};
  pluginshm::View shm_;
  std::size_t mappedBytes_ = 0;
#if defined(_WIN32)
  void *mapping_ = nullptr;
  void *request_ = nullptr;
  void *response_ = nullptr;
  void *process_ = nullptr;
  void *stdin_ = nullptr;
  void *stdout_ = nullptr;
#else
#if defined(ET_AUDIO_ENGINE_EMBEDDED)
  struct MobileUnit;
  MobileUnit *mobile_ = nullptr;
#endif
  int pid_ = -1;
  int stdin_ = -1;
  int stdout_ = -1;
#endif
};

// The host executable installed beside the running engine.
std::string defaultPluginHostPath();
} // namespace effetune::audio
