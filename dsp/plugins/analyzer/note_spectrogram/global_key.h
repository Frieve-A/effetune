#pragma once
#include "chord_key_weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace effetune::plugins::analyzer::harmony {
// Accumulate evidence for each key independently of the local key's hysteresis.
class GlobalKey final {
  double probability_[24]{}, weighted_[24]{}, pitch_[12]{}, bass_[12]{};
  double pendingPitch_[12]{}, pendingBass_[12]{};
  double totalWeight_ = 0;
  std::uint64_t votes_ = 0;

public:
  std::uint8_t push(const std::array<float, 25> &scores, const float *bass,
                    const std::uint8_t *planes, std::uint64_t row) noexcept {
    using namespace chord_key_weights;
    if (row < kKeyLag)
      return 255;
    // Only use completed 100 ms windows for the chroma and bass profiles.
    constexpr auto period = 5u;
    for (unsigned j = 0; j < 12; ++j)
      pendingBass_[j] += std::exp(bass[j]);
    for (unsigned j = 0; j < 88; ++j)
      pendingPitch_[(j + 21) % 12] += planes[4 * j + 1];
    if ((row + 1) % period == 0) {
      for (unsigned j = 0; j < 12; ++j) {
        pitch_[j] += pendingPitch_[j] / 255.;
        bass_[j] += pendingBass_[j];
        pendingPitch_[j] = pendingBass_[j] = 0;
      }
    }
    if (std::max_element(scores.begin(), scores.end()) != scores.begin() + 24) {
      const double weight = std::sqrt(row * .001);
      ++votes_;
      totalWeight_ += weight;
      for (unsigned i = 0; i < 24; ++i) {
        const double p = std::exp(scores[i]);
        probability_[i] += p;
        weighted_[i] += weight * p;
      }
    }
    if (!votes_)
      return 255;

    const auto &coeff = globalCoefficients;
    const double inverseVotes = 1. / votes_;
    const double inverseWeight = 1. / std::max(1., totalWeight_);
    const double scale = 1. / std::max(1., double((row + 1) / period) * period - kKeyLag);
    double level = 0, minor = 0;
    for (unsigned j = 0; j < 12; ++j) {
      level += pitch_[j] * scale;
      minor += probability_[j + 12] * inverseVotes;
    }
    const double modeBias =
        coeff[3] + coeff[8] * (minor - .5) + coeff[9] * (std::log(.1 + level) - 1.);
    double chroma[24], norm = .001;
    for (unsigned j = 0; j < 12; ++j) {
      chroma[j + 12] = chroma[j] = pitch_[j] * scale - level / 12.;
      norm += chroma[j] * chroma[j];
    }
    const double profileWeight = coeff[2] / std::sqrt(norm);
    double bestScore = -1.e30;
    std::uint8_t best = 255;
    for (unsigned i = 0; i < 24; ++i) {
      const auto mode = i / 12, root = i % 12;
      const auto relative = (1 - mode) * 12 + (root + 9 + 6 * mode) % 12;
      const auto parallel = (i + 12) % 24, subdominant = 12 * mode + (root + 5) % 12;
      double correlation = 0;
      for (unsigned j = 0; j < 12; ++j)
        correlation += tonalProfile[mode][j] * chroma[root + j];
      const double score =
          inverseVotes *
              (coeff[0] * probability_[i] + coeff[5] * probability_[relative] +
               coeff[6] * probability_[parallel] + coeff[7] * probability_[subdominant]) +
          coeff[1] * bass_[root] * scale + correlation * profileWeight + modeBias * mode +
          coeff[4] * weighted_[i] * inverseWeight;
      if (score > bestScore) {
        best = static_cast<std::uint8_t>(i);
        bestScore = score;
      }
    }
    return best;
  }
};
} // namespace effetune::plugins::analyzer::harmony
