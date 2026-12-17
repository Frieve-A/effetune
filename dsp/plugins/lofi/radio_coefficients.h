#pragma once

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace effetune::plugins::lofi::radio {
inline double besselI0(double value) noexcept {
  const double half = value * 0.5;
  double sum = 1.0;
  double term = 1.0;
  for (int index = 1; index <= 24; ++index) {
    term *= half / static_cast<double>(index);
    const double addition = term * term;
    sum += addition;
    if (addition < sum * 1.0e-16) {
      break;
    }
  }
  return sum;
}

inline double normalizedSinc(double value) noexcept {
  constexpr double kPi = 3.1415926535897932384626433832795;
  const double absolute = value < 0.0 ? -value : value;
  return absolute < 1.0e-12 ? 1.0 : std::sin(kPi * value) / (kPi * value);
}

inline void designCoefficients(std::vector<float> &coefficients, std::uint32_t input_rate,
                               std::uint32_t output_rate, double pass_hz,
                               std::uint32_t interpolation, std::uint32_t taps_per_phase) {
  constexpr double kKaiserBeta100Db = 10.06126;
  coefficients.resize(static_cast<std::size_t>(interpolation) * taps_per_phase);
  // The windowed-sinc -6 dB point must sit at the middle of the designed
  // transition band, not at the audio pass edge. The family stop edge is the
  // first image/fold boundary, lower_rate - pass_hz, so the midpoint is
  // lower_rate / 2. Placing the sinc cutoff at pass_hz instead started the
  // Kaiser transition droop far below the pass edge (about -3.3 dB at
  // 38 kHz for the 53 kHz MPX/Core boundary), attenuating the stereo
  // subchannel against the L+R main path.
  const std::uint32_t lower_rate = input_rate < output_rate ? input_rate : output_rate;
  const double stop_hz = static_cast<double>(lower_rate) - pass_hz;
  const double cutoff = 0.5 * (pass_hz + stop_hz) / static_cast<double>(input_rate);
  const double delay = 0.5 * static_cast<double>(taps_per_phase - 1u);
  const double inverse_i0 = 1.0 / besselI0(kKaiserBeta100Db);
  for (std::uint32_t phase = 0u; phase < interpolation; ++phase) {
    const double fraction = static_cast<double>(phase) / static_cast<double>(interpolation);
    double sum = 0.0;
    for (std::uint32_t tap = 0u; tap < taps_per_phase; ++tap) {
      const double distance = fraction - delay + static_cast<double>(tap);
      // The Kaiser window must follow the polyphase fraction exactly like
      // the sinc does, so that every phase samples one continuous
      // prototype. Anchoring the window to the tap grid made the phases'
      // transition-band responses differ, which turned rational resamplers
      // with L >= 2 into cyclostationary systems that modulate content near
      // the output Nyquist down to low frequencies (measured -39 dB leakage
      // of 90-96 kHz noise to 0-6 kHz in the 480k->192k L=2/M=5 decimator;
      // -120 dB with the shifted window).
      const double window_position = delay > 0.0 ? distance / delay : 0.0;
      double radicand = 1.0 - window_position * window_position;
      if (radicand < 0.0) {
        radicand = 0.0;
      }
      const double window = besselI0(kKaiserBeta100Db * std::sqrt(radicand)) * inverse_i0;
      const double coefficient = 2.0 * cutoff * normalizedSinc(2.0 * cutoff * distance) * window;
      coefficients[static_cast<std::size_t>(phase) * taps_per_phase + tap] =
          static_cast<float>(coefficient);
      sum += coefficient;
    }
    if (sum != 0.0) {
      const float inverse_sum = static_cast<float>(1.0 / sum);
      for (std::uint32_t tap = 0u; tap < taps_per_phase; ++tap) {
        coefficients[static_cast<std::size_t>(phase) * taps_per_phase + tap] *= inverse_sum;
      }
    }
  }
}
} // namespace effetune::plugins::lofi::radio
