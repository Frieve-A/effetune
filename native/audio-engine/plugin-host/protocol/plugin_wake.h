#pragma once
// The wake primitive both processes use on the shared sequence words. It pulls in
// OS headers, so only the files that wait or signal include it.
#include "plugin_shm.h"

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#elif defined(__APPLE__)
#include <os/clock.h>
#include <os/os_sync_wait_on_address.h>
#else
#include <climits>
#include <ctime>
#include <linux/futex.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif

namespace effetune::pluginshm {
// Wakes the other process when a sequence word changes. Windows signals an
// auto-reset event per direction; Linux and macOS wait on the word itself.
// wait() may return early, so callers recheck the word.
class Wake {
public:
#if defined(_WIN32)
  explicit Wake(HANDLE event = nullptr) noexcept : event_(event) {}
  HANDLE handle() const noexcept { return event_; }
#endif

  void signal(std::atomic<std::uint32_t> &word) const noexcept {
#if defined(_WIN32)
    (void)word;
    SetEvent(event_);
#elif defined(__APPLE__)
    os_sync_wake_by_address_any(&word, sizeof(word), OS_SYNC_WAKE_BY_ADDRESS_SHARED);
#else
    syscall(SYS_futex, &word, FUTEX_WAKE, INT_MAX, nullptr, nullptr, 0);
#endif
  }

  // Waits while word still holds seen, for at most timeoutNs (negative waits
  // without a limit).
  void wait(std::atomic<std::uint32_t> &word, std::uint32_t seen,
            std::int64_t timeoutNs) const noexcept {
#if defined(_WIN32)
    (void)seen;
    (void)word;
    // Rounds up so that a wait shorter than 1 ms does not turn into a busy loop.
    WaitForSingleObject(event_, timeoutNs < 0 ? INFINITE : DWORD((timeoutNs + 999999) / 1000000));
#elif defined(__APPLE__)
    if (timeoutNs < 0)
      os_sync_wait_on_address(&word, seen, sizeof(word), OS_SYNC_WAIT_ON_ADDRESS_SHARED);
    else
      os_sync_wait_on_address_with_timeout(&word, seen, sizeof(word),
                                           OS_SYNC_WAIT_ON_ADDRESS_SHARED,
                                           OS_CLOCK_MACH_ABSOLUTE_TIME, std::uint64_t(timeoutNs));
#else
    timespec limit{time_t(timeoutNs / 1000000000), long(timeoutNs % 1000000000)};
    syscall(SYS_futex, &word, FUTEX_WAIT, seen, timeoutNs < 0 ? nullptr : &limit, nullptr, 0);
#endif
  }

private:
#if defined(_WIN32)
  HANDLE event_;
#endif
};
} // namespace effetune::pluginshm
