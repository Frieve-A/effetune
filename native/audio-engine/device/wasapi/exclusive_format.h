#pragma once

#include "sample_format.h"

#include <algorithm>
#include <array>
#include <cstdint>

namespace effetune::audio {

inline auto wasapiExclusiveRates(std::uint32_t pipelineRate) noexcept {
  constexpr std::array<std::uint32_t, 8> standardRates{44100,  48000,  88200,  96000,
                                                       176400, 192000, 352800, 384000};
  const auto split = std::lower_bound(standardRates.begin(), standardRates.end(), pipelineRate);
  std::array<std::uint32_t, standardRates.size()> ordered{};
  const auto lower = std::copy(split, standardRates.end(), ordered.begin());
  std::reverse_copy(standardRates.begin(), split, lower);
  return ordered;
}

inline constexpr std::array wasapiExclusiveSampleFormats{
    WasapiSampleFormat{4, 32, false}, WasapiSampleFormat{4, 32, true},
    WasapiSampleFormat{4, 24, false}, WasapiSampleFormat{3, 24, false},
    WasapiSampleFormat{2, 16, false}};

// WASAPI periods are expressed in 100 ns units.
inline std::int64_t wasapiExclusivePeriod(std::uint32_t bufferMs,
                                          std::int64_t minimumPeriod) noexcept {
  return std::max(std::int64_t{bufferMs} * 10'000, minimumPeriod);
}

inline std::int64_t wasapiAlignedPeriod(std::uint32_t frames, std::uint32_t rate) noexcept {
  return (std::int64_t{frames} * 10'000'000 + rate / 2) / rate;
}

} // namespace effetune::audio
