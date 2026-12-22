#ifndef EFFETUNE_HARMONY_INPUT_H
#define EFFETUNE_HARMONY_INPUT_H

#include <algorithm>
#include <array>
#include <cmath>

namespace effetune::plugins::analyzer {
class HarmonyInput final {
public:
  void reset() noexcept {
    peak_ = 0.0;
    gain_ = 1.0F;
    shift_ = 0.0F;
    peak_scale_ = 1.0F;
    confidence_ = 0.0F;
    tap_ = 1.0F;
    rows_ = 0;
  }

  void begin(double rms) noexcept {
    peak_ = std::max(rms, 0.993 * peak_);
    const double multiplier = 0.093 / std::max(peak_, 1.0e-6);
    gain_ = static_cast<float>(multiplier);
    shift_ = static_cast<float>(20.0 * std::log10(multiplier));
    peak_scale_ = std::pow(10.0F, shift_ * .05F);
    const auto db = 20.0 * std::log10(std::max(peak_, 1.0e-7));
    const float u = std::clamp(static_cast<float>((db + 102.0) / 6.0), 0.0F, 1.0F);
    tap_ = u * u * (3.0F - 2.0F * u);
    if (rows_ < 3)
      ++rows_;
    if (rows_ < 3)
      tap_ = 1.0F;
  }

  float gain() const noexcept { return gain_; }
  float peakScale() const noexcept { return peak_scale_; }

  template <class Network, class ChordHead>
  void fold(const Network &network, std::array<float, 88> &levels, ChordHead &chord) noexcept {
    // The top two age-two pitch probabilities supply evidence for quiet notes.
    float high = 0.0F, first = 0.0F, next = 0.0F;
    for (unsigned pitch = 0; pitch < 88; ++pitch) {
      const float value = network.probability(pitch, 1u);
      if (pitch >= 17)
        high = std::max(high, value);
      if (value > first) {
        next = first;
        first = value;
      } else if (value > next) {
        next = value;
      }
    }
    const float evidence = std::max((high - .10F) / .30F, (next - .15F) / .50F);
    confidence_ = std::max(.97F * confidence_, std::clamp(evidence, 0.0F, 1.0F));

    auto offset = shift_;
    offset -= 66.0F * (1.0F - confidence_);
    offset -= 120.0F * (1.0F - tap_);
    if (offset != 0.0F)
      for (auto &level : levels)
        if (level > -239.0F)
          level += offset;

    if (tap_ < 1.0F) {
      const struct Envelope {
        const Network &network;
        float tap;
        float probability(unsigned pitch, unsigned age) const {
          return tap * network.probability(pitch, age);
        }
        float onset(unsigned pitch) const { return tap * network.onset(pitch); }
      } envelope{network, tap_};
      chord.fold(envelope, levels);
    } else {
      chord.fold(network, levels);
    }
  }

private:
  double peak_ = 0.0;
  float gain_ = 1.0F, shift_ = 0.0F, peak_scale_ = 1.0F, confidence_ = 0.0F, tap_ = 1.0F;
  int rows_ = 0;
};
} // namespace effetune::plugins::analyzer
#endif
