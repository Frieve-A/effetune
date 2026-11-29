#pragma once
#include <chrono>
#include <cstdint>

namespace effetune::audio {
// The steady clock, in nanoseconds, that bounds each wait for a VST 3 host's answer. The
// audio thread keeps waiting without a deadline, like a built-in effect, and only checks
// the stall limit between these waits (user ruling 2026-11-29).
struct DeadlineClock {
  static std::int64_t now() noexcept {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
  }
};
} // namespace effetune::audio
