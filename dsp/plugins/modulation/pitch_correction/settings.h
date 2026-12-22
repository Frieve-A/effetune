#pragma once
#include <cmath>

namespace effetune::plugins::modulation::pitch_correction {
struct Settings {
  float amount = 1, speed = 250, reference = 440;
  int scale = 0, key = 0;

  // Note Spectrogram labels pitches on a fixed A440 grid. Match each target
  // to the closest analyzer row, and translate detected keys in reverse.
  int analyzerOffset() const noexcept {
    return reference == 440 ? 0 : static_cast<int>(std::round(12 * std::log2(reference / 440)));
  }
  int autoKey(int detected) const noexcept {
    if (detected >= 24)
      return detected;
    return (detected / 12) * 12 + (detected + 12 - analyzerOffset()) % 12;
  }
};
} // namespace effetune::plugins::modulation::pitch_correction
