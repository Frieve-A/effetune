#pragma once

#include "direction_weights.h"
#include "mask.h"

namespace effetune::plugins::modulation::mode_swap {

// Each absolute sixth or seventh has its own recurrent state. The caller
// resets all 14 states together when their pitch assignments change.
struct DirectionTracker {
  using State = std::array<float, 16>;
  static constexpr int kRadius = 9;
  std::array<float, kNotes> fundamental;
  std::array<State, 14> states;
  Directions logits;

  explicit DirectionTracker(float rate) {
    for (int i = 0; i < kNotes; ++i)
      fundamental[i] = static_cast<float>(440 * std::exp2((i + kFirstNote - 69) / 12.0));
    binsPerHz = kWindow / rate;
    reset();
  }

  void reset() noexcept {
    states.fill({});
    logits.fill(0);
  }

  static float predict(const float *features, State &state) noexcept {
    using namespace direction_model;
    State encoded;
    dense<76, 16>(features, encodeWeights, encodeBias, encoded.data());
    auto input = inputBias, recurrent = recurrentBias;
    analyzer::harmnet_detail::accumulateRows<16, 48>(input.data(), inputWeights.data(),
                                                     encoded.data());
    analyzer::harmnet_detail::accumulateRows<16, 48>(recurrent.data(), recurrentWeights.data(),
                                                     state.data());
    float result = outputBias[0];
    for (unsigned i = 0; i < state.size(); ++i) {
      const float resetGate = 1 / (1 + std::exp(-(input[i] + recurrent[i])));
      const float updateGate = 1 / (1 + std::exp(-(input[16 + i] + recurrent[16 + i])));
      const float candidate = std::tanh(input[32 + i] + resetGate * recurrent[32 + i]);
      state[i] = candidate + updateGate * (state[i] - candidate);
      result += outputWeights[i] * state[i];
    }
    return result;
  }

  void advance(const Frame &frame, bool stereo, int key) noexcept {
    const auto &left = frame.spectrum[0], &right = frame.spectrum[stereo ? 1 : 0];
    // Use the unthresholded spectrum, including the separately packed Nyquist
    // bin. The mask's peak normalization only covers the band below 12.8 kHz.
    std::array<float, kWindow / 2 + 1> mag;
    mag[0] = std::sqrt(left[0] * left[0] + right[0] * right[0]) + 1e-9F;
    mag.back() = std::sqrt(left[1] * left[1] + right[1] * right[1]) + 1e-9F;
    float maximum = std::max(mag[0], mag.back());
    for (int b = 1; b < kWindow / 2; ++b) {
      const int i = b * 2;
      mag[b] = std::sqrt(left[i] * left[i] + left[i + 1] * left[i + 1] + right[i] * right[i] +
                         right[i + 1] * right[i + 1]) +
               1e-9F;
      maximum = std::max(maximum, mag[b]);
    }
    const float scale = .045F * maximum + 1e-8F;
    // Zero padding lets all 19-note neighborhoods share the same feature array.
    std::array<float, (kNotes + 2 * kRadius) * 4> features{};
    for (int n = 0; n < kNotes; ++n) {
      auto *f = features.data() + (n + kRadius) * 4;
      for (int h = 1; h <= 5 && h * fundamental[n] < 6000; ++h) {
        const float x = h * fundamental[n] * binsPerHz;
        const auto center = static_cast<int>(std::nearbyint(x));
        int b = center - 2;
        for (int j = b + 1; j <= center + 2; ++j)
          if (mag[j] > mag[b])
            b = j;
        const float m = mag[b], l = mag[b - 1], r = mag[b + 1];
        if (m < l || m < r)
          continue;
        const float d = .5F * std::log(r / l) / std::max(std::log(m * m / (l * r)), .005F);
        const float error = (b + std::clamp(d, -.5F, .5F) - x) / (.26F + .009F * x);
        const float amplitude = m * std::exp(-.5F * error * error);
        const int i = b * 2;
        const float pan = (right[i] * right[i] + right[i + 1] * right[i + 1]) / (m * m);
        f[std::min(h - 1, 2)] += amplitude;
        f[3] += amplitude * (pan - .5F);
      }
      f[3] /= f[0] + f[1] + f[2] + scale;
      for (int j = 0; j < 3; ++j)
        f[j] = std::log1p(f[j] / scale);
    }
    unsigned state = 0;
    for (int n = 0; n < kNotes; ++n) {
      const int degree = (n + kFirstNote - key) % 12;
      if (degree == 9 || degree == 11)
        logits[n] = predict(features.data() + 4 * n, states[state++]);
    }
  }

private:
  float binsPerHz;
};
} // namespace effetune::plugins::modulation::mode_swap
