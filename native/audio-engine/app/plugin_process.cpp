#include "plugin_process.h"
#include "host/deadline_clock.h"
#include "plugin-host/protocol/plugin_wake.h"

#include <atomic>
#include <chrono>
#include <cstring>
#include <vector>

#if !defined(_WIN32)
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <spawn.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif
extern char **environ;
#endif

namespace effetune::audio {
namespace {
constexpr int kExitGraceMs = 200;

std::vector<std::string> nodeArguments(const PluginHostLaunch &launch) {
  return {"--node",
          "--format",
          launch.format,
          "--module",
          launch.module,
          "--class",
          launch.cid,
          "--mode",
          launch.offline ? "offline" : "realtime",
          "--rate",
          std::to_string(launch.rate),
          "--max-block",
          std::to_string(launch.maxFrames),
          "--channels",
          std::to_string(launch.channels)};
}

#if defined(_WIN32)
std::wstring wide(const std::string &utf8) {
  const int length = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), int(utf8.size()), nullptr, 0);
  std::wstring text(std::size_t(length), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, utf8.data(), int(utf8.size()), text.data(), length);
  return text;
}

std::string narrow(const std::wstring &text) {
  const int length =
      WideCharToMultiByte(CP_UTF8, 0, text.data(), int(text.size()), nullptr, 0, nullptr, nullptr);
  std::string utf8(std::size_t(length), '\0');
  WideCharToMultiByte(CP_UTF8, 0, text.data(), int(text.size()), utf8.data(), length, nullptr,
                      nullptr);
  return utf8;
}

// Quotes one argument so that CommandLineToArgvW returns it unchanged.
void appendQuoted(std::wstring &line, const std::wstring &argument) {
  if (!line.empty())
    line += L' ';
  if (!argument.empty() && argument.find_first_of(L" \t\"") == std::wstring::npos) {
    line += argument;
    return;
  }
  line += L'"';
  std::size_t slashes = 0;
  for (const wchar_t c : argument) {
    if (c == L'\\') {
      ++slashes;
      continue;
    }
    line.append(c == L'"' ? slashes * 2 + 1 : slashes, L'\\');
    slashes = 0;
    line += c;
  }
  line.append(slashes * 2, L'\\');
  line += L'"';
}

std::wstring handleValue(HANDLE handle) { return std::to_wstring(std::uintptr_t(handle)); }

// Host processes die with the engine, because the job closes with the engine.
HANDLE hostJob() {
  static const HANDLE job = [] {
    HANDLE created = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (created && !SetInformationJobObject(created, JobObjectExtendedLimitInformation, &limits,
                                            sizeof(limits))) {
      CloseHandle(created);
      created = nullptr;
    }
    return created;
  }();
  return job;
}

void closeHandle(void *&handle) noexcept {
  if (handle)
    CloseHandle(handle);
  handle = nullptr;
}
#else
void closeFd(int &fd) noexcept {
  if (fd >= 0)
    close(fd);
  fd = -1;
}

// Keeps a descriptor clear of the child's 0, 1 and 3 so that its dup2 always copies.
bool moveAbove3(int &fd) {
  if (fd > 3)
    return true;
  const int moved = fcntl(fd, F_DUPFD_CLOEXEC, 4);
  close(fd);
  fd = moved;
  return fd >= 0;
}

bool cloexecPipe(int fds[2]) {
#if defined(__APPLE__)
  if (pipe(fds) != 0)
    return false;
  fcntl(fds[0], F_SETFD, FD_CLOEXEC);
  fcntl(fds[1], F_SETFD, FD_CLOEXEC);
#else
  if (pipe2(fds, O_CLOEXEC) != 0)
    return false;
#endif
  return moveAbove3(fds[0]) && moveAbove3(fds[1]);
}

int sharedMemory(std::size_t size) {
#if defined(__APPLE__)
  static std::atomic<unsigned> serial{0};
  const std::string name =
      "/effetune-pluginHost-" + std::to_string(getpid()) + "-" + std::to_string(serial++);
  int fd = shm_open(name.c_str(), O_RDWR | O_CREAT | O_EXCL, 0600);
  if (fd < 0)
    return -1;
  shm_unlink(name.c_str());
  fcntl(fd, F_SETFD, FD_CLOEXEC);
#else
  int fd = memfd_create("effetune-plugin-host", MFD_CLOEXEC);
  if (fd < 0)
    return -1;
#endif
  if (ftruncate(fd, off_t(size)) != 0 || !moveAbove3(fd)) {
    closeFd(fd);
    return -1;
  }
  return fd;
}
#endif
} // namespace

#if defined(_WIN32)
bool PluginHostProcess::start(const PluginHostLaunch &launch) {
  stop();
  const pluginshm::Layout layout(launch.maxFrames);
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  mapping_ =
      CreateFileMappingW(INVALID_HANDLE_VALUE, &inherit, PAGE_READWRITE,
                         DWORD(std::uint64_t(layout.size) >> 32), DWORD(layout.size), nullptr);
  void *mapped =
      mapping_ ? MapViewOfFile(mapping_, FILE_MAP_ALL_ACCESS, 0, 0, layout.size) : nullptr;
  request_ = CreateEventW(&inherit, FALSE, FALSE, nullptr);
  response_ = CreateEventW(&inherit, FALSE, FALSE, nullptr);
  HANDLE childIn = nullptr, childOut = nullptr, childErr = nullptr;
  bool ok = mapped && request_ && response_ && CreatePipe(&childIn, &stdin_, &inherit, 0) &&
            CreatePipe(&stdout_, &childOut, &inherit, 0) &&
            SetHandleInformation(stdin_, HANDLE_FLAG_INHERIT, 0) &&
            SetHandleInformation(stdout_, HANDLE_FLAG_INHERIT, 0);
  if (mapped) {
    shm_ = pluginshm::View(mapped, layout);
    mappedBytes_ = layout.size;
    shm_.header().magic = pluginshm::kMagic;
    shm_.header().version = pluginshm::kVersion;
  }
  const HANDLE engineErr = GetStdHandle(STD_ERROR_HANDLE);
  if (ok && engineErr && engineErr != INVALID_HANDLE_VALUE)
    DuplicateHandle(GetCurrentProcess(), engineErr, GetCurrentProcess(), &childErr, 0, TRUE,
                    DUPLICATE_SAME_ACCESS);

  std::wstring line;
  appendQuoted(line, wide(launch.host));
  for (const auto &argument : nodeArguments(launch))
    appendQuoted(line, wide(argument));
  for (const auto &[flag, handle] :
       {std::pair{L"--shm", mapping_}, std::pair{L"--wake-req", request_},
        std::pair{L"--wake-res", response_}}) {
    appendQuoted(line, flag);
    appendQuoted(line, handleValue(handle));
  }

  std::vector<HANDLE> inherited{mapping_, request_, response_, childIn, childOut};
  if (childErr)
    inherited.push_back(childErr);
  HANDLE job = hostJob();
  SIZE_T attributeBytes = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &attributeBytes);
  std::vector<unsigned char> attributeStorage(attributeBytes);
  auto *attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributeStorage.data());
  ok = ok && job && InitializeProcThreadAttributeList(attributes, 2, 0, &attributeBytes);
  const bool attributesReady = ok;
  ok = ok &&
       UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited.data(),
                                 inherited.size() * sizeof(HANDLE), nullptr, nullptr) &&
       UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job),
                                 nullptr, nullptr);
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = childIn;
  startup.StartupInfo.hStdOutput = childOut;
  startup.StartupInfo.hStdError = childErr;
  startup.lpAttributeList = attributes;
  PROCESS_INFORMATION info{};
  const std::wstring application = wide(launch.host);
  ok = ok && CreateProcessW(application.c_str(), line.data(), nullptr, nullptr, TRUE,
                            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr,
                            &startup.StartupInfo, &info);
  if (attributesReady)
    DeleteProcThreadAttributeList(attributes);
  for (HANDLE handle : {childIn, childOut, childErr})
    if (handle)
      CloseHandle(handle);
  if (!ok) {
    stop();
    return false;
  }
  CloseHandle(info.hThread);
  process_ = info.hProcess;
  // The parent copies stay private once the child holds its own.
  for (HANDLE handle : {mapping_, request_, response_})
    SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
  startReader();
  return true;
}

void PluginHostProcess::stopProcess() noexcept {
  closeHandle(stdin_);
  if (process_ && WaitForSingleObject(process_, kExitGraceMs) != WAIT_OBJECT_0) {
    TerminateProcess(process_, 1);
    WaitForSingleObject(process_, INFINITE);
  }
  closeHandle(process_);
  if (reader_.joinable())
    reader_.join();
  closeHandle(stdout_);
  if (shm_.base)
    UnmapViewOfFile(shm_.base);
  shm_ = {};
  mappedBytes_ = 0;
  closeHandle(mapping_);
  closeHandle(request_);
  closeHandle(response_);
}

bool PluginHostProcess::exited() noexcept {
  return !process_ || WaitForSingleObject(process_, 0) == WAIT_OBJECT_0;
}

bool PluginHostProcess::sendBytes(const void *bytes, std::size_t size) noexcept {
  const auto *cursor = static_cast<const char *>(bytes);
  while (size) {
    DWORD written = 0;
    const DWORD chunk = size > 0x40000000 ? 0x40000000 : DWORD(size);
    if (!stdin_ || !WriteFile(stdin_, cursor, chunk, &written, nullptr))
      return false;
    cursor += written;
    size -= written;
  }
  return true;
}

std::ptrdiff_t PluginHostProcess::receive(void *bytes, std::size_t size) noexcept {
  DWORD read = 0;
  const DWORD chunk = size > 0x40000000 ? 0x40000000 : DWORD(size);
  return stdout_ && ReadFile(stdout_, bytes, chunk, &read, nullptr) ? std::ptrdiff_t(read) : 0;
}

std::string defaultPluginHostPath() {
  std::wstring path(MAX_PATH, L'\0');
  DWORD length = 0;
  while ((length = GetModuleFileNameW(nullptr, path.data(), DWORD(path.size()))) == path.size())
    path.resize(path.size() * 2);
  path.resize(length);
  path.resize(path.find_last_of(L"\\/") + 1);
  return narrow(path + L"effetune-plugin-host.exe");
}
#else
bool PluginHostProcess::start(const PluginHostLaunch &launch) {
  stop();
  const pluginshm::Layout layout(launch.maxFrames);
  int shmFd = sharedMemory(layout.size);
  int inPipe[2] = {-1, -1}, outPipe[2] = {-1, -1};
  void *mapped = shmFd >= 0
                     ? mmap(nullptr, layout.size, PROT_READ | PROT_WRITE, MAP_SHARED, shmFd, 0)
                     : MAP_FAILED;
  bool ok = mapped != MAP_FAILED && cloexecPipe(inPipe) && cloexecPipe(outPipe);
  if (mapped != MAP_FAILED) {
    shm_ = pluginshm::View(mapped, layout);
    mappedBytes_ = layout.size;
    shm_.header().magic = pluginshm::kMagic;
    shm_.header().version = pluginshm::kVersion;
  }

  std::vector<std::string> arguments{launch.host};
  for (auto &argument : nodeArguments(launch))
    arguments.push_back(std::move(argument));
  arguments.insert(arguments.end(), {"--shm", "3"});
  std::vector<char *> argv;
  for (auto &argument : arguments)
    argv.push_back(argument.data());
  argv.push_back(nullptr);

  posix_spawn_file_actions_t actions;
  posix_spawnattr_t attributes;
  const bool actionsReady = ok && posix_spawn_file_actions_init(&actions) == 0;
  const bool attributesReady = actionsReady && posix_spawnattr_init(&attributes) == 0;
  ok = attributesReady && posix_spawn_file_actions_adddup2(&actions, inPipe[0], 0) == 0 &&
       posix_spawn_file_actions_adddup2(&actions, outPipe[1], 1) == 0 &&
       posix_spawn_file_actions_adddup2(&actions, shmFd, 3) == 0;
#if defined(__APPLE__)
  ok = ok && posix_spawn_file_actions_addinherit_np(&actions, 2) == 0 &&
       posix_spawnattr_setflags(&attributes, POSIX_SPAWN_CLOEXEC_DEFAULT) == 0;
#endif
  pid_t pid = -1;
  ok = ok &&
       posix_spawn(&pid, launch.host.c_str(), &actions, &attributes, argv.data(), environ) == 0;
  if (attributesReady)
    posix_spawnattr_destroy(&attributes);
  if (actionsReady)
    posix_spawn_file_actions_destroy(&actions);
  closeFd(shmFd);
  closeFd(inPipe[0]);
  closeFd(outPipe[1]);
  stdin_ = inPipe[1];
  stdout_ = outPipe[0];
  if (!ok) {
    stop();
    return false;
  }
  pid_ = pid;
  startReader();
  return true;
}

void PluginHostProcess::stopProcess() noexcept {
  closeFd(stdin_);
  if (pid_ > 0) {
    int status = 0;
    bool reaped = false;
    for (int waited = 0; !reaped && waited < kExitGraceMs; waited += 5) {
      reaped = waitpid(pid_, &status, WNOHANG) == pid_;
      if (!reaped)
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    if (!reaped) {
      kill(pid_, SIGKILL);
      while (waitpid(pid_, &status, 0) < 0 && errno == EINTR) {
      }
    }
  }
  pid_ = -1;
  if (reader_.joinable())
    reader_.join();
  closeFd(stdout_);
  if (shm_.base)
    munmap(shm_.base, mappedBytes_);
  shm_ = {};
  mappedBytes_ = 0;
}

bool PluginHostProcess::exited() noexcept {
  int status = 0;
  if (pid_ > 0 && waitpid(pid_, &status, WNOHANG) == pid_)
    pid_ = -1;
  return pid_ <= 0;
}

bool PluginHostProcess::sendBytes(const void *bytes, std::size_t size) noexcept {
  const auto *cursor = static_cast<const char *>(bytes);
  while (size) {
    const ssize_t written = stdin_ >= 0 ? write(stdin_, cursor, size) : -1;
    if (written < 0 && errno == EINTR)
      continue;
    if (written <= 0)
      return false;
    cursor += written;
    size -= std::size_t(written);
  }
  return true;
}

std::ptrdiff_t PluginHostProcess::receive(void *bytes, std::size_t size) noexcept {
  for (;;) {
    const ssize_t got = stdout_ >= 0 ? read(stdout_, bytes, size) : 0;
    if (got >= 0 || errno != EINTR)
      return got > 0 ? got : 0;
  }
}

std::string defaultPluginHostPath() {
  std::string path;
#if defined(__APPLE__)
  std::uint32_t size = 0;
  _NSGetExecutablePath(nullptr, &size);
  path.resize(size);
  if (_NSGetExecutablePath(path.data(), &size) != 0)
    return {};
  path.resize(std::strlen(path.c_str()));
#else
  path.resize(4096);
  const ssize_t length = readlink("/proc/self/exe", path.data(), path.size());
  path.resize(length > 0 ? std::size_t(length) : 0);
#endif
  path.resize(path.find_last_of('/') + 1);
  return path + "effetune-plugin-host";
}
#endif

void PluginHostProcess::stop() noexcept {
  stopProcess();
  std::lock_guard lock(inboxLock_);
  inbox_.clear();
}

void PluginHostProcess::startReader() {
  ended_.store(false, std::memory_order_release);
  aborted_.store(false, std::memory_order_release);
  reader_ = std::thread([this] {
    const auto read = [this](void *bytes, std::size_t size) { return receive(bytes, size); };
    for (pluginframe::Message message; pluginframe::decode(read, message);) {
      std::lock_guard lock(inboxLock_);
      inbox_.push_back(std::move(message));
    }
    ended_.store(true, std::memory_order_release);
  });
}

void PluginHostProcess::poll(std::deque<pluginframe::Message> &out) {
  std::lock_guard lock(inboxLock_);
  for (auto &message : inbox_)
    out.push_back(std::move(message));
  inbox_.clear();
}

bool PluginHostProcess::send(const pluginframe::JsonValue &json,
                             const std::vector<std::uint8_t> &bytes) {
  const auto frame = pluginframe::encode(json, bytes);
  return sendBytes(frame.data(), frame.size());
}

void PluginHostProcess::allowForeground() noexcept {
#if defined(_WIN32)
  if (process_)
    AllowSetForegroundWindow(GetProcessId(process_));
#endif
}

void PluginHostProcess::abort() noexcept {
  aborted_.store(true, std::memory_order_release);
  if (!shm_.base)
    return;
#if defined(_WIN32)
  pluginshm::Wake(response_).signal(shm_.header().resSeq);
#else
  pluginshm::Wake().signal(shm_.header().resSeq);
#endif
}

bool PluginHostProcess::idle() const noexcept {
  const auto &header = shm_.header();
  return header.resSeq.load(std::memory_order_acquire) ==
         header.reqSeq.load(std::memory_order_relaxed);
}

bool PluginHostProcess::submit() noexcept {
  auto &header = shm_.header();
  const std::uint32_t posted = header.reqSeq.load(std::memory_order_relaxed);
  if (header.resSeq.load(std::memory_order_acquire) != posted)
    return false;
  header.reqSeq.store(posted + 1, std::memory_order_release);
#if defined(_WIN32)
  pluginshm::Wake(request_).signal(header.reqSeq);
#else
  pluginshm::Wake().signal(header.reqSeq);
#endif
  return true;
}

bool PluginHostProcess::await(std::int64_t deadlineNs) noexcept {
  auto &header = shm_.header();
  const std::uint32_t posted = header.reqSeq.load(std::memory_order_relaxed);
#if defined(_WIN32)
  const pluginshm::Wake wake(response_);
#else
  const pluginshm::Wake wake;
#endif
  for (;;) {
    const std::uint32_t seen = header.resSeq.load(std::memory_order_acquire);
    if (seen == posted)
      return true;
    if (aborted_.load(std::memory_order_acquire))
      return false;
    const std::int64_t remaining = deadlineNs - DeadlineClock::now();
    if (remaining <= 0)
      return false;
    wake.wait(header.resSeq, seen, remaining);
  }
}
} // namespace effetune::audio
