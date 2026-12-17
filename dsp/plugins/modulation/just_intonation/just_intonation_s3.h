#ifndef EFFETUNE_JUST_INTONATION_S3_H
#define EFFETUNE_JUST_INTONATION_S3_H

#include <array>
#include <cstddef>
#include <cstdint>

namespace effetune::plugins::modulation::just_intonation {

// 47-tap unity-DC lowpass at 9 kHz / 48 kHz, Kaiser beta 13. Both analysis and
// synthesis must stay flat through 4 kHz to cancel the original partials.
struct ModelRateFilter final {
  static constexpr std::int64_t kRadius = 23;

  template <typename Reader> float apply(std::int64_t center, Reader &&read) const noexcept {
    auto value = taps_[0] * static_cast<double>(read(center));
    for (std::int64_t offset = 1; offset <= kRadius; ++offset) {
      const auto samples =
          static_cast<double>(read(center - offset)) + static_cast<double>(read(center + offset));
      value += taps_[static_cast<std::size_t>(offset)] * samples;
    }
    return static_cast<float>(value);
  }

private:
  static constexpr std::array<double, kRadius + 1> taps_ = {
      0.3750000014904574,     0.290627273220893,       0.10733978392249503,
      -0.03649537741380265,   -0.06578977089806706,    -0.01807444272519532,
      0.024350460737202633,   0.023244233507929066,    6.709122428214081e-18,
      -0.012091267093681808,  -0.006516724667153093,   0.002429790926738238,
      0.004261994571581405,   0.001062089872906763,    -0.0012338184285644086,
      -0.0009729565566805379, -4.451902805018151e-19,  0.0003041384527426067,
      0.00011792497342967983, -2.9577993634112288e-05, -3.177847104073158e-05,
      -4.190370705348609e-06, 1.955092605698638e-06,   2.5859477224281045e-07};
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
