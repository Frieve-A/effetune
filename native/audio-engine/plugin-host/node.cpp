// --node ...: one plug-in instance served to the audio engine (PROTOCOL 3 and 4). The main
// thread loads the plug-in, answers the control frames and owns the controller; the audio
// thread answers each shared-memory block with IAudioProcessor::process.
#include "backend.h"
#include "entry.h"
#include "protocol/plugin_wake.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <iterator>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#if defined(_WIN32)
#include "../device/wasapi/render_priority.h"

#include <avrt.h>
#include <io.h>
#else
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <AudioToolbox/AudioWorkInterval.h>
#include <limits>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <mach/thread_policy.h>
#include <os/workgroup.h>
#elif defined(__linux__)
#include <pthread.h>
#include <sched.h>
#include <sys/resource.h>
#endif
#endif

namespace {
using namespace effetune::pluginhost;
using namespace effetune::pluginshm;
using effetune::pluginframe::JsonValue;
using Object = JsonValue::Object;

constexpr auto kHeartbeatPeriod = std::chrono::milliseconds(15);
// A state reply waits this long for the audio thread to hand the queued edits to the
// plug-in before the main thread hands them over itself.
constexpr auto kEditWait = std::chrono::milliseconds(50);
// Ruling 14: the host takes no state (getState) until this long after the processor last
// received an edit or a program change. Some plug-ins (Waves) corrupt their heap when getState
// follows an applied edit within tens of milliseconds.
constexpr auto kEditSettle = std::chrono::milliseconds(300);
using Clock = std::chrono::steady_clock;

unsigned long long number(const std::map<std::string, std::string> &options, const char *key) {
  const auto found = options.find(key);
  return found == options.end() ? 0 : std::strtoull(found->second.c_str(), nullptr, 10);
}
std::ptrdiff_t readInput(void *buffer, std::size_t size) {
#ifdef _WIN32
  DWORD got = 0;
  const DWORD chunk = size > 0x40000000 ? 0x40000000 : DWORD(size);
  return ReadFile(GetStdHandle(STD_INPUT_HANDLE), buffer, chunk, &got, nullptr) ? got : 0;
#else
  for (;;) {
    const ssize_t got = read(0, buffer, size);
    if (got >= 0 || errno != EINTR)
      return got > 0 ? got : 0;
  }
#endif
}

// The control frames leave through a private copy of stdout, and stdout itself becomes stderr,
// because plug-ins print to stdout and their text would corrupt the frames. The copy is
// close-on-exec so a child process started by a plug-in cannot keep the pipe open past our exit.
#ifdef _WIN32
HANDLE frameOutput = nullptr;

void takeOutput() {
  DuplicateHandle(GetCurrentProcess(), GetStdHandle(STD_OUTPUT_HANDLE), GetCurrentProcess(),
                  &frameOutput, 0, FALSE, DUPLICATE_SAME_ACCESS);
  SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE));
  _dup2(_fileno(stderr), _fileno(stdout));
}
#else
int frameOutput = -1;

void takeOutput() {
  frameOutput = fcntl(1, F_DUPFD_CLOEXEC, 0);
  dup2(2, 1);
}
#endif

void writeOutput(const std::vector<std::uint8_t> &bytes) {
  static std::mutex mutex;
  std::lock_guard lock(mutex);
  const auto *cursor = reinterpret_cast<const char *>(bytes.data());
  for (std::size_t left = bytes.size(); left;) {
#ifdef _WIN32
    DWORD written = 0;
    if (!WriteFile(frameOutput, cursor, DWORD(left), &written, nullptr) || !written)
      return;
#else
    const ssize_t written = write(frameOutput, cursor, left);
    if (written < 0 && errno == EINTR)
      continue;
    if (written <= 0)
      return;
#endif
    cursor += written;
    left -= std::size_t(written);
  }
}

void send(Object message, const std::vector<std::uint8_t> &bytes = {}) {
  writeOutput(effetune::pluginframe::encode(JsonValue(std::move(message)), bytes));
}

#if defined(__APPLE__)
// The render thread must not call stdio, so it records its first scheduling failure here and
// the main loop prints it.
constexpr int kNoFailureCode = std::numeric_limits<int>::min();
std::atomic<const char *> audioFailureStep{nullptr};
std::atomic<int> audioFailureCode{kNoFailureCode};

void recordAudioFailure(const char *step, int code = kNoFailureCode) noexcept {
  if (audioFailureStep.load(std::memory_order_relaxed))
    return;
  audioFailureCode.store(code, std::memory_order_relaxed);
  audioFailureStep.store(step, std::memory_order_release);
}

void reportAudioFailure() {
  const char *step = audioFailureStep.exchange(nullptr, std::memory_order_acquire);
  if (!step)
    return;
  const int code = audioFailureCode.load(std::memory_order_relaxed);
  if (code == kNoFailureCode)
    std::fprintf(stderr, "effetune-plugin-host: %s failed\n", step);
  else
    std::fprintf(stderr, "effetune-plugin-host: %s failed (%d)\n", step, code);
}

// Keeps the calling thread in a standalone audio work interval for the object's lifetime. Each
// served block is one interval whose deadline is estimated from the block's duration, measured
// from the moment the thread starts the block. Without a usable interval the thread keeps
// rendering under its time-constraint policy alone.
class AudioInterval {
public:
  explicit AudioInterval(double ticksPerFrame) noexcept : ticksPerFrame_(ticksPerFrame) {
    if (ticksPerFrame_ <= 0)
      return;
    interval_ =
        AudioWorkIntervalCreate("EffeTune plug-in host", OS_CLOCK_MACH_ABSOLUTE_TIME, nullptr);
    if (!interval_)
      fail("audio work interval create");
    else if (const int error = os_workgroup_join(interval_, &token_))
      fail("audio work interval join", error);
    else
      joined_ = true;
  }
  AudioInterval(const AudioInterval &) = delete;
  AudioInterval &operator=(const AudioInterval &) = delete;
  ~AudioInterval() { release(); }

  void start(std::uint32_t frames) noexcept {
    if (!joined_)
      return;
    const std::uint64_t now = mach_absolute_time();
    const auto deadline = now + static_cast<std::uint64_t>(frames * ticksPerFrame_);
    if (const int error = os_workgroup_interval_start(interval_, now, deadline, nullptr))
      fail("audio work interval start", error);
    else
      started_ = true;
  }

  void finish() noexcept {
    if (!started_)
      return;
    started_ = false;
    if (const int error = os_workgroup_interval_finish(interval_, nullptr))
      fail("audio work interval finish", error);
  }

private:
  // Reports the first failure only: the interval is dropped and never used again.
  void fail(const char *step, int error = kNoFailureCode) noexcept {
    recordAudioFailure(step, error);
    release();
  }

  void release() noexcept {
    if (joined_)
      os_workgroup_leave(interval_, &token_);
    if (interval_)
      os_release(interval_);
    interval_ = nullptr;
    joined_ = started_ = false;
  }

  double ticksPerFrame_;
  os_workgroup_interval_t interval_ = nullptr;
  os_workgroup_join_token_s token_{};
  bool joined_ = false, started_ = false;
};
#endif

class Node {
public:
  Node(View shm, Wake request, Wake response, std::map<std::string, std::string> options)
      : shm_(shm), request_(request), response_(response), options_(std::move(options)),
        maxFrames_(std::uint32_t(number(options_, "--max-block"))),
        channels_(std::uint32_t(number(options_, "--channels"))),
        rate_(double(number(options_, "--rate"))), offline_(options_["--mode"] == "offline") {
#ifdef __APPLE__
    if (options_["--format"] == "au")
      backend_ = makeAuBackend(shm_, maxFrames_, rate_, offline_);
    else
#endif
      backend_ = makeVstBackend(shm_, maxFrames_, rate_, offline_);
  }

  [[noreturn]] void run() {
    // The control thread wakes the event loop, so the loop exists before it starts.
    effetune::pluginhost::startEvents(shm_.header().heartbeat);
    std::thread([this] { serveAudio(); }).detach();
    std::thread([this] { readControl(); }).detach();
    for (;;) {
      shm_.header().heartbeat.fetch_add(1, std::memory_order_relaxed);
      effetune::pluginhost::waitEvents(waitTime());
      std::deque<effetune::pluginframe::Message> frames;
      {
        std::lock_guard lock(mutex_);
        frames.swap(inbox_);
      }
      for (auto &frame : frames)
        handle(frame);
#if defined(__APPLE__)
      reportAudioFailure();
#endif
      if (backend_->takeClosed())
        send({{"type", "editorClosed"}});
      if (loaded_)
        service();
    }
  }

private:
  // The engine's closed stdin ends the host from this thread, because the main thread may be
  // hung in the plug-in. The exit skips deactivation and the plug-in libraries' unload code,
  // either of which a hung or misbehaving plug-in can block. On Windows _Exit still runs
  // ExitProcess, whose DLL detach notifications can fault or block in a plug-in;
  // TerminateProcess skips them.
  [[noreturn]] void readControl() {
    effetune::pluginframe::Message frame;
    while (effetune::pluginframe::decode(readInput, frame)) {
      {
        std::lock_guard lock(mutex_);
        inbox_.push_back(std::move(frame));
      }
      effetune::pluginhost::wakeEvents();
    }
#ifdef _WIN32
    TerminateProcess(GetCurrentProcess(), 0);
#endif
    std::_Exit(0);
  }

  void handle(effetune::pluginframe::Message &frame) {
    const auto type = frame.json.GetString("type").value_or("");
    const double rev = frame.json.GetNumber("rev").value_or(0);
    if (type == "hello") {
      // The plug-in starts at its defaults, which the engine's revision may already name.
      rev_ = rev;
      const char *failure = backend_->load(options_["--module"], options_["--class"]);
      if (failure)
        fail(failure);
      else if (reload(nullptr))
        sendReady();
    } else if (type == "configure") {
      // A loaded instance must hand over its settled state to the new layout.
      const auto channels = std::uint32_t(frame.json.GetNumber("channels").value_or(0));
      if (!backend_->found || !channels || channels > kMaxChannels)
        fail(backend_->found ? "channels" : "load");
      else if (loaded_) {
        configureChannels_ = channels;
        requestReload();
      } else if (reload(nullptr, channels))
        sendReady();
    } else if (!loaded_) {
      if (type == "setState")
        send({{"type", "stateApplied"}, {"rev", rev}, {"ok", false}});
      else if (type == "presetImport")
        send(withRequest(frame, {{"type", "presetResult"}, {"ok", false}, {"reason", "notReady"}}));
      else if (type == "presetExport")
        send(withRequest(frame, {{"type", "presetData"}, {"ok", false}}));
    } else if (type == "editor") {
      // The owner window's native handle, in decimal.
      const std::string owner(frame.json.GetString("owner").value_or(""));
      if (!frame.json.GetBool("open").value_or(false))
        closeEditor();
      else if (!backend_->openEditor(
                   {frame.json.GetBool("dark").value_or(true),
                    std::uint32_t(frame.json.GetNumber("background").value_or(0x171717))},
                   std::strtoull(owner.c_str(), nullptr, 10)))
        send({{"type", "editorClosed"}});
    } else if (type == "setState") {
      const bool ok = backend_->applyState(frame.bytes);
      settleHostState();
      send({{"type", "stateApplied"}, {"rev", rev}, {"ok", ok}});
      // A rejected state leaves the plug-in at its previous revision.
      if (ok)
        rev_ = rev;
    } else if (type == "getState") {
      Object reply = withRequest(frame, {{"type", "state"}, {"reason", "fetch"}});
      defer(false, [this, reply]() mutable {
        reply.insert_or_assign("rev", rev_);
        send(std::move(reply), backend_->captureState());
      });
    } else if (type == "reset") {
      if (!reload(nullptr))
        return;
      settleHostState();
      rev_ = rev;
      defer(false, [this] {
        send({{"type", "state"}, {"rev", rev_}, {"reason", "reset"}}, backend_->captureState());
      });
    } else if (type == "setParam") {
      setParam(std::uint32_t(frame.json.GetNumber("pid").value_or(0)),
               frame.json.GetNumber("value").value_or(0),
               frame.json.GetBool("end").value_or(false));
    } else if (type == "getParams") {
      sendParams();
    } else if (type == "presetImport") {
      defer(false, [this, frame] { importPreset(frame); });
    } else if (type == "presetExport") {
      Object reply = withRequest(frame, {{"type", "presetData"}});
      defer(false, [this, reply]() mutable {
        auto bytes = backend_->exportPreset();
        reply.insert_or_assign("ok", !bytes.empty());
        send(std::move(reply), bytes);
      });
    }
  }

  static Object withRequest(const effetune::pluginframe::Message &frame, Object reply) {
    if (const auto *id = frame.json.Find("requestId"))
      reply.insert_or_assign("requestId", *id);
    return reply;
  }

  void setParam(std::uint32_t pid, double value, bool end) {
    backend_->setParam(pid, value);
    if (end)
      markEdited(programPid_ && *programPid_ == pid ? "program" : "edit");
  }

  void sendParams() {
    JsonValue programs = nullptr;
    auto params = backend_->describeParams(programs);
    const auto pid = programs.GetUInt32("pid");
    programPid_ = pid;
    send({{"type", "params"},
          {"editor", backend_->editorAvailable()},
          {"params", std::move(params)},
          {"programs", std::move(programs)}});
  }

  // H-26: a refused file leaves the previous state in place. An imported preset is a program
  // change, so its state reply waits for kEditSettle as well.
  void importPreset(const effetune::pluginframe::Message &frame) {
    const auto previous = backend_->captureState();
    const char *failure = backend_->importPreset(frame.bytes);
    if (failure)
      backend_->applyState(previous);
    settleHostState();
    Object result = withRequest(frame, {{"type", "presetResult"}, {"ok", !failure}});
    if (failure) {
      result.emplace("reason", failure);
      send(std::move(result));
      return;
    }
    editedAt_ = Clock::now();
    defer(false, [this, result]() mutable {
      send({{"type", "state"}, {"rev", rev_}, {"reason", "preset"}}, backend_->captureState());
      send(std::move(result));
    });
  }

  // After the host replaced the whole state: earlier edits are superseded, and what the
  // plug-in reports while applying it is not a user edit.
  void settleHostState() {
    backend_->discardEdits();
    replies_.erase(std::remove_if(replies_.begin(), replies_.end(),
                                  [](const Reply &reply) { return reply.edit; }),
                   replies_.end());
    editReason_ = nullptr;
  }

  // The one pending edit reply keeps "program" over the edits a plug-in reports while it
  // loads the program.
  void markEdited(const char *reason) {
    if (!editReason_ || std::strcmp(reason, "program") == 0)
      editReason_ = reason;
    editedAt_ = Clock::now();
    defer(true, [this] {
      send({{"type", "state"}, {"rev", rev_}, {"reason", editReason_}}, backend_->captureState());
      editReason_ = nullptr;
    });
  }

  // A state reply waits until the processor received every edit queued before it, so the
  // body reflects them. One pending edit reply covers later edits too.
  void defer(bool edit, std::function<void()> reply) {
    const auto target = backend_->pending();
    if (edit) {
      for (auto &pending : replies_) {
        if (pending.edit) {
          pending.target = target;
          pending.send = std::move(reply);
          return;
        }
      }
    }
    replies_.push_back({target, Clock::now(), edit, std::move(reply)});
  }

  // Every reply takes the state (getState), so each waits for kEditSettle after the last
  // edit the processor received. A reply may defer another reply or drop the pending edit
  // reply (settleHostState), so the scan restarts after each one sent.
  void sendReplies() {
    noteApplied();
    if (replies_.empty())
      return;
    const auto now = Clock::now();
    const auto applied = backend_->applied();
    // Without blocks (a stopped or paused stream) the main thread hands the edits over.
    for (const auto &reply : replies_) {
      if (reply.target > applied && now - reply.since >= kEditWait) {
        pauseAudio();
        backend_->flushEdits();
        resumeAudio();
        noteApplied();
        break;
      }
    }
    for (std::size_t i = 0; i < replies_.size();) {
      if (Clock::now() - editedAt_ < kEditSettle)
        return;
      // Only noteApplied() has dated the edits up to this count.
      if (replies_[i].target > seenApplied_) {
        ++i;
        continue;
      }
      auto reply = std::move(replies_[i].send);
      replies_.erase(replies_.begin() + std::ptrdiff_t(i));
      reply();
      i = 0;
    }
  }

  // Takes the time the processor received new edits (from blocks or flushEdits) or MIDI-mapped
  // changes as the time of the last edit; it is observed once per turn of the main loop, which
  // only lengthens the wait.
  void noteApplied() {
    const auto applied = backend_->applied();
    const auto midi = backend_->midiChanges();
    if (applied == seenApplied_ && midi == seenMidi_)
      return;
    seenApplied_ = applied;
    seenMidi_ = midi;
    editedAt_ = Clock::now();
  }

  // The main loop wakes for the settle deadline of a waiting reply as well as the heartbeat.
  // A reply past the deadline waits for its edits, which the heartbeat turns check.
  std::chrono::milliseconds waitTime() const {
    if (replies_.empty())
      return kHeartbeatPeriod;
    const auto left =
        std::chrono::ceil<std::chrono::milliseconds>(editedAt_ + kEditSettle - Clock::now());
    return left.count() > 0 && left < kHeartbeatPeriod ? left : kHeartbeatPeriod;
  }

  void sendReady() {
    send({{"type", "ready"},
          {"latency", double(backend_->latency)},
          {"tail", double(backend_->tail())},
          {"kind", backend_->instrument ? "inst" : "fx"},
          {"editor", backend_->editorAvailable()}});
  }

  void closeEditor() {
    if (backend_->closeEditor())
      send({{"type", "editorClosed"}});
  }

  void unload() {
    closeEditor();
    pauseAudio();
    backend_->unload();
    loaded_ = false;
  }

  void fail(const char *reason) {
    unload();
    shm_.header().status.store(kFailed, std::memory_order_release);
    send({{"type", "failed"}, {"reason", reason}});
  }

  void requestReload() {
    if (reloadPending_)
      return;
    reloadPending_ = true;
    defer(false, [this] {
      reloadPending_ = false;
      // Edit reports must reach the engine before ready, and outstanding commands must
      // finish on the instance that received them.
      if (!replies_.empty()) {
        requestReload();
        return;
      }
      pauseAudio();
      noteApplied();
      if (backend_->pending() > seenApplied_ || Clock::now() - editedAt_ < kEditSettle) {
        // An edit was queued or applied after the reload request.
        resumeAudio();
        requestReload();
        return;
      }
      const auto state = backend_->captureState();
      const auto channels = std::exchange(configureChannels_, 0u);
      if (reload(&state, channels)) {
        if (channels)
          sendReady();
        else
          sendTiming();
      }
    });
  }

  void sendTiming() {
    send({{"type", "timingChanged"},
          {"latency", double(backend_->latency)},
          {"tail", double(backend_->tail())}});
  }

  // Applies what the plug-in asked for since the last turn of the main loop.
  void service() {
    const auto changes = backend_->changes();
    if (changes & Backend::reload)
      requestReload();
    else if (changes & Backend::latencyChanged) {
      pauseAudio();
      backend_->updateLatency();
      if (backend_->latency > std::uint32_t(rate_)) {
        fail("latency");
        return;
      }
      shm_.header().latency = backend_->latency;
      resumeAudio();
    }
    if (!(changes & Backend::reload) &&
        (changes & (Backend::latencyChanged | Backend::tailChanged)))
      sendTiming();
    if (changes & Backend::midiChanged) {
      pauseAudio();
      backend_->updateMidi();
      resumeAudio();
    }
    if (backend_->takeEdited())
      markEdited("edit");
    sendReplies();
  }

  bool reload(const std::vector<std::uint8_t> *state, std::uint32_t channels = 0) {
    unload();
    if (channels)
      channels_ = channels;
    if (const char *failure = backend_->instantiate(channels_)) {
      fail(failure);
      return false;
    }
    loaded_ = true;
    if (backend_->latency > std::uint32_t(rate_)) {
      fail("latency");
      return false;
    }
    shm_.header().latency = backend_->latency;
    if (state)
      backend_->applyState(*state);
    resumeAudio();
    return true;
  }

  // The engine stops trusting answers while the status is not ready; the audio thread then
  // copies the input instead of calling process.
  void pauseAudio() {
    // Only a ready processor may pause. kFailed stays terminal until the engine stops this host.
    auto &status = shm_.header().status;
    std::uint32_t ready = kReady;
    status.compare_exchange_strong(ready, kStarting, std::memory_order_seq_cst);
    processing_.store(false, std::memory_order_seq_cst);
    while (inProcess_.load(std::memory_order_seq_cst))
      std::this_thread::yield();
  }

  void resumeAudio() {
    processing_.store(true, std::memory_order_seq_cst);
    std::uint32_t starting = kStarting;
    if (!shm_.header().status.compare_exchange_strong(starting, kReady, std::memory_order_seq_cst))
      processing_.store(false, std::memory_order_seq_cst);
  }

#if defined(_WIN32)
  void restoreAudioPriority() noexcept {
    if (mmcssTask_)
      return;
    DWORD index = 0;
    const HANDLE task = AvSetMmThreadCharacteristicsW(L"Pro Audio", &index);
    if (!task)
      return;
    if (AvSetMmThreadPriority(task, AVRT_PRIORITY_CRITICAL))
      mmcssTask_ = task;
    else
      AvRevertMmThreadCharacteristics(task);
  }
#endif

  void prepareAudioThread() noexcept {
    if (offline_)
      return;
#if defined(_WIN32)
    restoreAudioPriority();
#elif defined(__APPLE__)
    mach_timebase_info_data_t timebase{};
    if (rate_ <= 0 || mach_timebase_info(&timebase) != KERN_SUCCESS || !timebase.numer)
      return;
    // The device thread waits for this reply within one block period.
    const double periodTicks = (maxFrames_ / rate_) * 1e9 * timebase.denom / timebase.numer;
    if (periodTicks < 2 || periodTicks > std::numeric_limits<std::uint32_t>::max())
      return;
    const auto period = static_cast<std::uint32_t>(periodTicks);
    thread_time_constraint_policy_data_t policy{period, period / 2, period, TRUE};
    const thread_t thread = mach_thread_self();
    const kern_return_t result = thread_policy_set(thread, THREAD_TIME_CONSTRAINT_POLICY,
                                                   reinterpret_cast<thread_policy_t>(&policy),
                                                   THREAD_TIME_CONSTRAINT_POLICY_COUNT);
    mach_port_deallocate(mach_task_self(), thread);
    if (result != KERN_SUCCESS) {
      recordAudioFailure("time-constraint policy", result);
      return;
    }
    ticksPerFrame_ = periodTicks / maxFrames_;
#elif defined(__linux__)
    // Match the device's FIFO eligibility so this thread does not outrank its caller.
    rlimit limit{};
    if (geteuid() != 0 && (getrlimit(RLIMIT_RTPRIO, &limit) != 0 ||
                           limit.rlim_cur < rlim_t(sched_get_priority_max(SCHED_FIFO))))
      return;
    sched_param parameter{};
    parameter.sched_priority = sched_get_priority_min(SCHED_FIFO);
    pthread_setschedparam(pthread_self(), SCHED_FIFO, &parameter);
#endif
  }

  [[noreturn]] void serveAudio() {
    prepareAudioThread();
#if defined(__APPLE__)
    AudioInterval interval(ticksPerFrame_);
#endif
#if defined(_WIN32)
    const bool observeRender = mmcssTask_ && rate_ > 0;
    // Mirror the WASAPI render thread's overload rule.
    effetune::audio::WasapiRenderPriority renderPriority;
    using Change = effetune::audio::WasapiRenderPriority::Change;
    Change change = Change::None;
#endif
    const auto render = [&](std::uint32_t frames) {
#if defined(_WIN32)
      if (!observeRender)
        return backend_->render(frames);
      const auto started = Clock::now();
      const bool rendered = backend_->render(frames);
      const auto elapsed = Clock::now() - started;
      const auto workNs = std::chrono::duration_cast<std::chrono::nanoseconds>(elapsed).count();
      const auto audioNs = static_cast<std::uint64_t>(frames * 1e9 / rate_);
      change = renderPriority.observe(static_cast<std::uint64_t>(workNs), audioNs);
      return rendered;
#else
      return backend_->render(frames);
#endif
    };
    Header &header = shm_.header();
    std::uint32_t done = header.resSeq.load(std::memory_order_relaxed);
    for (;;) {
      const std::uint32_t posted = header.reqSeq.load(std::memory_order_acquire);
      if (posted == done) {
        request_.wait(header.reqSeq, done, -1);
        continue;
      }
      inProcess_.store(true, std::memory_order_seq_cst);
      const bool failed = header.status.load(std::memory_order_acquire) == kFailed;
      const bool processing = !failed && processing_.load(std::memory_order_seq_cst);
      // H-22: offline, a block waits for the plug-in to finish reconfiguring instead of
      // passing the input through. A failed plug-in answers so that the engine can stop.
      if (!processing && offline_ && !failed) {
        inProcess_.store(false, std::memory_order_seq_cst);
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
        continue;
      }
#if defined(__APPLE__)
      interval.start(std::min(header.frames, maxFrames_));
#endif
      if (processing) {
        if (header.channels != channels_) {
          copyThrough(header);
        } else if (!render(std::min(header.frames, maxFrames_))) {
          processing_.store(false, std::memory_order_seq_cst);
          header.status.store(kFailed, std::memory_order_release);
          copyThrough(header);
        }
      } else {
        copyThrough(header);
      }
#if defined(__APPLE__)
      interval.finish();
#endif
      inProcess_.store(false, std::memory_order_seq_cst);
      header.resSeq.store(posted, std::memory_order_release);
      response_.signal(header.resSeq);
#if defined(_WIN32)
      // Hand back the block before changing thread priority.
      if (change == Change::Demote && mmcssTask_ && AvRevertMmThreadCharacteristics(mmcssTask_))
        mmcssTask_ = nullptr;
      else if (change == Change::Restore)
        restoreAudioPriority();
      change = Change::None;
#endif
      done = posted;
    }
  }

  void copyThrough(const Header &header) {
    const std::uint32_t channels = header.channels < kMaxChannels ? header.channels : kMaxChannels;
    const std::uint32_t frames = header.frames < maxFrames_ ? header.frames : maxFrames_;
    for (std::uint32_t channel = 0; channel < channels; ++channel)
      std::memcpy(shm_.output(channel), shm_.input(channel), sizeof(float) * frames);
  }

  View shm_;
  Wake request_, response_;
  std::map<std::string, std::string> options_;
  std::uint32_t maxFrames_, channels_;
  double rate_;
  bool offline_;
#if defined(_WIN32)
  HANDLE mmcssTask_ = nullptr;
#elif defined(__APPLE__)
  // Mach ticks per frame for the render thread's deadlines; zero leaves it without a work interval.
  double ticksPerFrame_ = 0;
#endif

  std::mutex mutex_;
  std::deque<effetune::pluginframe::Message> inbox_;
  double rev_ = 0;

  struct Reply {
    std::uint64_t target;
    Clock::time_point since;
    bool edit;
    std::function<void()> send;
  };
  std::vector<Reply> replies_;
  bool reloadPending_ = false;
  std::uint32_t configureChannels_ = 0;
  // The last edit or program change the processor received (kEditSettle), and the applied
  // count it was observed at.
  Clock::time_point editedAt_{};
  std::uint64_t seenApplied_ = 0;
  // Blocks whose MIDI changed parameters, and the count noteApplied last saw.
  std::uint64_t seenMidi_ = 0;
  // The reason of the pending edit reply, if there is one.
  const char *editReason_ = nullptr;
  std::optional<std::uint32_t> programPid_;
  std::atomic<bool> processing_{false}, inProcess_{false};
  std::unique_ptr<Backend> backend_;
  bool loaded_ = false;
};
} // namespace

int runNode(int argc, char **argv) {
#ifndef _WIN32
  std::signal(SIGPIPE, SIG_IGN);
#endif
  takeOutput();
  std::map<std::string, std::string> options;
  for (int i = 2; i + 1 < argc; i += 2)
    options[argv[i]] = argv[i + 1];
  const auto maxFrames = std::uint32_t(number(options, "--max-block"));
  const auto channels = std::uint32_t(number(options, "--channels"));
  if (!maxFrames || !channels || channels > kMaxChannels ||
      (options["--format"] != "au" && options["--module"].empty()) || !options.count("--shm")) {
    std::fputs("effetune-plugin-host: invalid --node arguments\n", stderr);
    return 2;
  }
  const Layout layout(maxFrames);
#ifdef _WIN32
  const auto handle = [&](const char *key) { return HANDLE(std::uintptr_t(number(options, key))); };
  void *mapped = MapViewOfFile(handle("--shm"), FILE_MAP_ALL_ACCESS, 0, 0, layout.size);
  const Wake request(handle("--wake-req")), response(handle("--wake-res"));
#else
  const int shmFd = int(number(options, "--shm"));
  void *mapped = mmap(nullptr, layout.size, PROT_READ | PROT_WRITE, MAP_SHARED, shmFd, 0);
  close(shmFd); // The mapping stays valid; plug-in child processes must not inherit the fd.
  if (mapped == MAP_FAILED)
    mapped = nullptr;
  const Wake request, response;
#endif
  const View shm = mapped ? View(mapped, layout) : View();
  if (!mapped || shm.header().magic != kMagic || shm.header().version != kVersion) {
    std::fputs("effetune-plugin-host: shared memory is not usable\n", stderr);
    return 2;
  }
  static Node node(shm, request, response, std::move(options));
  node.run();
}
