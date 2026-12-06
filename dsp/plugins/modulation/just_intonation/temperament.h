#ifndef EFFETUNE_JUST_INTONATION_TEMPERAMENT_H
#define EFFETUNE_JUST_INTONATION_TEMPERAMENT_H

#include "effetune/dsp/portable_math.h"
#include <array>
#include <cstdint>

namespace effetune::plugins::modulation::just_intonation {

using CentRow = std::array<double, 12>;

inline std::array<CentRow, 2> temperamentRows() noexcept {
  constexpr CentRow ratios = {1.0,       16.0 / 15.0, 9.0 / 8.0,   6.0 / 5.0,
                              5.0 / 4.0, 4.0 / 3.0,   45.0 / 32.0, 3.0 / 2.0,
                              8.0 / 5.0, 5.0 / 3.0,   16.0 / 9.0,  15.0 / 8.0};
  std::array<CentRow, 2> cents{};
  for (auto i = 0u; i < ratios.size(); ++i)
    cents[0][i] = 1200.0 * dsp::portableLog2(ratios[i]) - 100.0 * i;
  cents[1] = cents[0];
  cents[1][10] = 1200.0 * dsp::portableLog2(9.0 / 5.0) - 1000.0;
  return cents;
}

inline CentRow rotateTemperament(const CentRow &base, std::uint32_t key) noexcept {
  CentRow cents{};
  for (auto pitch = 0u; pitch < cents.size(); ++pitch)
    cents[pitch] = base[(pitch + 12u - key) % 12u];
  return cents;
}

} // namespace effetune::plugins::modulation::just_intonation

#endif
