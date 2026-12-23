#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <string>

namespace effetune::audio {

inline std::string utf8(const wchar_t *text) {
  const int size =
      WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, -1, nullptr, 0, nullptr, nullptr);
  if (size <= 1)
    return {};
  std::string result(static_cast<std::size_t>(size), '\0');
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text, -1, result.data(), size, nullptr,
                      nullptr);
  result.pop_back();
  return result;
}

inline std::uint64_t monotonicNs() noexcept {
  LARGE_INTEGER counter{};
  QueryPerformanceCounter(&counter);
  static const auto ticksPerSecond = [] {
    LARGE_INTEGER frequency{};
    QueryPerformanceFrequency(&frequency);
    return static_cast<std::uint64_t>(frequency.QuadPart);
  }();
  const auto ticks = static_cast<std::uint64_t>(counter.QuadPart);
  return ticks / ticksPerSecond * 1000000000u +
         ticks % ticksPerSecond * 1000000000u / ticksPerSecond;
}

} // namespace effetune::audio
