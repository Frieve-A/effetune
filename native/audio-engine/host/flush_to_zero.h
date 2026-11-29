#pragma once

#include <cstdint>
#if defined(__x86_64__) || defined(_M_X64)
#include <xmmintrin.h>
#endif

namespace effetune::audio {
// Flushes denormals to zero on the calling thread. Every thread that renders audio
// uses it, so partitions computed on a worker match those the audio thread computes.
inline void enableFlushToZero() noexcept {
#if defined(__x86_64__) || defined(_M_X64)
  _mm_setcsr(_mm_getcsr() | 0x8040u);
#elif defined(__aarch64__)
  std::uint64_t fpcr;
  __asm__ volatile("mrs %0, fpcr" : "=r"(fpcr));
  fpcr |= std::uint64_t{1} << 24;
  __asm__ volatile("msr fpcr, %0" : : "r"(fpcr));
#endif
}
} // namespace effetune::audio
