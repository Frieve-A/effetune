#pragma once
#include "chord_key_weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace effetune::plugins::analyzer::harmony {
class ChordRefinement final {
  struct Label {
    std::uint8_t root = 255, quality = 255, bass = 255;
    bool operator==(const Label &other) const noexcept {
      return root == other.root && quality == other.quality && bass == other.bass;
    }
  };
  struct State {
    Label original{}, adjusted{};
    int inversion = -1;
    unsigned age = 0;
    void remember(int code, bool changed) noexcept {
      age = inversion == code && changed ? std::min(2u, age + 1) : 0u;
      inversion = code;
    }
  };
  State immediate_{}, confirmed_{};
  std::uint8_t previousBass_ = 255, run_ = 0;
  float seventh_[12][3]{}, delayedSeventh_[12][3]{}, low_[12]{}, presence_[12]{};
  float fast_[146]{}, slow_[146]{};
  float lower_[12]{}, upper_[12]{}, onsets_[12]{}, weightedLow_[12]{};
  std::uint8_t recentBass_[8]{};
  unsigned history_ = 0;

  // Compare major seventh, minor seventh and dominant seventh against their triads.
  void observe(const float *chord, const float *bass, const std::uint8_t *planes) noexcept {
    for (unsigned root = 0; root < 12; ++root) {
      low_[root] += .25F * (std::max(-6.F, bass[root]) - low_[root]);
      float peak = 0;
      for (unsigned note = (root + 3) % 12; note < 29; note += 12)
        peak = std::max(peak, planes[4 * note + 1] / 255.F);
      presence_[root] += .20F * (peak - presence_[root]);
      const auto *row = chord + 11 * root;
      for (unsigned i = 0; i < 3; ++i) {
        const float seventh = row[4 + i], triad = row[i % 2];
        if (std::max(seventh, triad) > -5.F) {
          const auto delta = std::clamp(seventh - triad, -3.F, 3.F);
          seventh_[root][i] += .25F * (delta - seventh_[root][i]);
          delayedSeventh_[root][i] += .5F * (delta - delayedSeventh_[root][i]);
        } else {
          seventh_[root][i] *= .5F;
          delayedSeventh_[root][i] *= .5F;
        }
      }
    }
  }
  Label refine(State &state, Label input, const float *chord, const float *bass,
               bool delayed) const noexcept {
    if (delayed && input == state.original)
      return state.adjusted;
    state.original = input;
    const auto prior = state.adjusted;
    auto &output = state.adjusted;
    output = input;
    const auto root = input.root;
    if (root >= 12)
      return output;
    if (input.quality < 2) {
      const auto *row = chord + 11 * root;
      const auto evidence = [&](unsigned i) {
        const auto score = row[i + 4];
        const auto delta = std::clamp(score - row[input.quality], -3.F, 3.F);
        const auto average = delayed ? delayedSeventh_[root][i] : seventh_[root][i];
        float adjusted = delta + (average - delta) * (delayed ? .5F : .6F);
        if (prior.root == root && prior.quality == i + 4)
          adjusted += .5F;
        if (i == 1)
          adjusted -= .5F;
        return score > -6.F ? adjusted : -10.F;
      };
      const unsigned best = !input.quality && evidence(2) > evidence(0) ? 2 : input.quality;
      if (evidence(best) > (delayed ? .25F : .5F))
        output.quality = static_cast<std::uint8_t>(best + 4);
    }
    if (!delayed && input.bass != root) {
      const auto delta = bass[root] - bass[input.bass];
      auto support = delta + .5F * (low_[root] - low_[input.bass] - delta);
      if (prior.root == root && prior.bass == root)
        support += .5F;
      support += 3.F * (presence_[root] - presence_[input.bass]);
      if (support > 1.F)
        output.bass = root;
    }
    return output;
  }
  void updateInversions(const float *chord, const float *bass, const std::uint8_t *planes,
                        Label live, Label stable) noexcept {
    if (live.root >= 12 || stable.root >= 12) {
      history_ = 0;
      return;
    }
    for (unsigned j = 7; j > 0; --j)
      recentBass_[j] = recentBass_[j - 1];
    recentBass_[0] = live.bass;
    float lower[12]{}, upper[12]{}, onsets[12]{}, weighted[12]{};
    for (unsigned j = 0; j < 88; ++j) {
      const auto root = (j + 21) % 12;
      const float value = planes[4 * j + 1] / 255.F;
      if (j < 32) {
        lower[root] += value;
        onsets[root] += planes[4 * j + 2] / 255.F;
        weighted[root] += value * (32 - j) / 32.F;
      } else
        upper[root] += value;
    }
    for (unsigned j = 0; j < 12; ++j) {
      lower_[j] += (lower[j] - lower_[j]) * (history_ ? .22F : 1.F);
      upper_[j] += (upper[j] - upper_[j]) * (history_ ? .22F : 1.F);
      onsets_[j] += (onsets[j] - onsets_[j]) * (history_ ? .2F : 1.F);
      weightedLow_[j] += (weighted[j] - weightedLow_[j]) * (history_ ? .19F : 1.F);
    }
    // The first 133 lanes are chord probabilities, followed by 13 bass probabilities.
    for (unsigned j = 0; j < 146; ++j) {
      const float value = std::exp(j < 133 ? chord[j] : bass[j - 133]);
      fast_[j] += (value - fast_[j]) * (history_ ? .275F : 1.F);
      slow_[j] += (value - slow_[j]) * (history_ ? .085F : 1.F);
    }
    history_ = std::min(history_ + 1, 8u);
  }
  std::uint8_t chooseBass(State &state, Label label, Label live, Label stable, const float *bass,
                          bool delayed) const noexcept {
    using namespace chord_key_weights;
    const unsigned root = label.root, quality = label.quality;
    if (root >= 12) {
      state.remember(-1, false);
      return label.bass;
    }
    const auto &original = delayed ? stable : live;
    if (!history_) {
      const auto pick = original.quality == quality ? original.bass : label.bass;
      state.remember(int(root * 12 + pick), label.bass != pick);
      return pick;
    }
    const auto &weights = delayed ? inversionStable : inversionLive;
    const unsigned chordIndex = root * 11 + quality;
    float bestScore = -1.e20F;
    auto best = label.bass;
    for (const auto &entry : kVocabulary) {
      if (entry[0] != quality)
        continue;
      const unsigned pitch = (root + entry[1]) % 12;
      float count = 0;
      for (unsigned j = 0; j < history_; ++j)
        count += recentBass_[j] == pitch;
      const float logBass = std::max(-8.F, bass[pitch]);
      const std::array<float, 19> features = {
          float(pitch == live.bass),
          float(pitch == stable.bass),
          float(pitch == live.bass && root == live.root && quality == live.quality),
          float(pitch == stable.bass && root == stable.root && quality == stable.quality),
          count * .125F,
          lower_[pitch],
          weightedLow_[pitch],
          upper_[pitch],
          onsets_[pitch],
          logBass,
          fast_[133 + pitch],
          slow_[133 + pitch],
          float(pitch == root),
          float(entry[1] == 7),
          float(quality >= 4 && quality <= 6 && entry[1] == (quality == 4 ? 11 : 10)),
          float(pitch == root) * lower_[pitch],
          fast_[chordIndex] * fast_[133 + pitch],
          slow_[chordIndex] * slow_[133 + pitch],
          std::min(0.F, logBass + 2)};
      float score = 0;
      for (unsigned i = 0; i < features.size(); ++i)
        score += weights[i] * features[i];
      if (int(root * 12 + pitch) == state.inversion)
        score += delayed ? .5F : std::max(0.F, .2F - .2F * state.age);
      if (label.bass == pitch && !delayed)
        score += .35F;
      if (pitch == root)
        score += delayed ? .1F : -.25F;
      if (label.bass == root && pitch != root)
        score -= delayed ? 2.F : .5F;
      if (score > bestScore) {
        bestScore = score;
        best = static_cast<std::uint8_t>(pitch);
      }
    }
    state.remember(int(root * 12 + best), label.bass != best);
    return best;
  }

public:
  void apply(std::uint8_t *output, const float *chord, const float *bass,
             const std::uint8_t *planes) noexcept {
    const Label live{output[0], output[1], output[2]}, stable{output[3], output[4], output[5]};
    observe(chord, bass, planes);
    updateInversions(chord, bass, planes, live, stable);
    const auto now = refine(immediate_, live, chord, bass, false);
    const auto delayed = refine(confirmed_, stable, chord, bass, true);
    output[1] = now.quality;
    output[2] = chooseBass(immediate_, now, live, stable, bass, false);
    // Preserve the first new bass after three matching readings.
    if (run_ == 3 && live.bass != previousBass_) {
      output[1] = live.quality;
      output[2] = live.bass;
    }
    run_ = static_cast<std::uint8_t>(previousBass_ == live.bass ? std::min(3, int(run_) + 1) : 1);
    previousBass_ = live.bass;
    output[4] = delayed.quality;
    output[5] = chooseBass(confirmed_, delayed, live, stable, bass, true);
  }
};
} // namespace effetune::plugins::analyzer::harmony
