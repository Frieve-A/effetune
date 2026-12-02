#ifndef EFFETUNE_JUST_INTONATION_S3_H
#define EFFETUNE_JUST_INTONATION_S3_H

#include <array>
#include <cstddef>
#include <cstdint>

namespace effetune::plugins::modulation::just_intonation {

// Integer-grid impulse of the 48 kHz S3 zero-phase response
// sum(h[m] cos(w m)), with 24 normalized Blackman-windowed 10 kHz sinc
// coefficients at half-integer positions m. Its sinc tails do not have
// finite support; keep +/-47 samples for deterministic bounded lookahead.
struct ModelRateFilter final {
  static constexpr std::int64_t kRadius = 47;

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
  static constexpr std::array<double, 48> taps_ = {
      4.16734178278644007e-01,  2.98234741980852869e-01,  7.03568932873823161e-02,
      -5.67130322760263580e-02, -4.16281806824821063e-02, 7.39181330766193641e-03,
      1.62661641042369381e-02,  2.24644809260154260e-03,  -3.61898728305767858e-03,
      -1.20510369031366985e-03, 2.46467505472094950e-04,  5.90639278618375341e-05,
      -2.81301773913736342e-06, -1.61386918696299064e-06, 2.05828909780568503e-06,
      -1.89297989069622807e-06, 1.64570417446850692e-06,  -1.41844834662847863e-06,
      1.22750706020406664e-06,  -1.07032658219069488e-06, 9.40960932572718067e-07,
      -8.33775670005219849e-07, 7.44176751379596602e-07,  -6.68580642619598375e-07,
      6.04224184241886064e-07,  -5.48974397421644889e-07, 5.01174081869552868e-07,
      -4.59524460168399262e-07, 4.22997992117687960e-07,  -3.90773957574530595e-07,
      3.62190745610557752e-07,  -3.36710295636630241e-07, 3.13891380489435268e-07,
      -2.93369354396194604e-07, 2.74840661556620403e-07,  -2.58050879317628379e-07,
      2.42785408619342058e-07,  -2.28862164574662741e-07, 2.16125791394593258e-07,
      -2.04443048872939015e-07, 1.93699106574608815e-07,  -1.83794546793330377e-07,
      1.74642925055562559e-07,  -1.66168772298882356e-07, 1.58305949287274733e-07,
      -1.50996283752088262e-07, 1.44188435806987675e-07,  -1.37836948770585221e-07,
  };
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
