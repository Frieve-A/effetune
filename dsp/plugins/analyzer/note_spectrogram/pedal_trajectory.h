#pragma once

#include "pedal_features.h"
#include "pedal_trajectory_weights.h"

namespace effetune::plugins::analyzer {
// A small causal trajectory estimator. The raw model and internal control
// probabilities are unchanged; correction is applied at display publication.
class PedalTrajectory final {
  static constexpr unsigned kWidth = 8u;
  static constexpr unsigned kInput = 33u;
  static constexpr float kLimit = 0x1.599999999999ap+1F;
  std::array<std::array<float, kWidth>, 88> states{};
  std::array<float, 88> deltas{};
  std::array<bool, 88> previousActive{};
  std::array<float, 4> shared{};
  static float sigmoid(float x) noexcept { return 1.F / (1.F + std::exp(-x)); }

public:
  bool densityReady = false;
  float density = 0.F;
  void clear() noexcept {
    states = {};
    deltas = {};
    previousActive = {};
    shared = {};
    densityReady = false;
    density = 0.F;
  }
  void begin() noexcept { densityReady = false; }
  template <class Network, class Harmonics>
  void prepareShared(const Network &network, const Harmonics &live, unsigned low, unsigned high,
                     bool floor) noexcept {
    unsigned n = 0, m = 0, drop = 0;
    float dropped = 0.F, rise = 0.F;
    for (unsigned pitch = low; pitch <= high; ++pitch) {
      const auto change = std::clamp(PedalFeatures::absoluteChangeLow(live.main, pitch), -6.F, 6.F);
      const auto old = previousActive[pitch];
      const auto now = !floor && network.probability(pitch, 0u) > .5F;
      previousActive[pitch] = now;
      if (old) {
        ++n;
        drop += change < -.7F;
        dropped += std::clamp(-change, 0.F, 3.F);
      }
      if (now) {
        ++m;
        rise += std::clamp(change, 0.F, 3.F);
      }
    }
    shared = {dropped / std::max(1u, n), static_cast<float>(drop) / std::max(1u, n),
              rise / std::max(1u, m),
              std::clamp((static_cast<float>(m) - static_cast<float>(n)) / (n + 1.F), -3.F, 3.F)};
  }
  void update(unsigned pitch, const std::array<float, PedalFeatures::width> &feature) noexcept {
    using namespace pedal_trajectory_weights;
    std::array<float, kInput> inputFeature{};
    std::copy_n(feature.data(), PedalFeatures::width, inputFeature.data());
    std::copy_n(shared.data(), 4u, inputFeature.data() + PedalFeatures::width);
    auto &next = states[pitch];
    const auto previous = next;
    for (unsigned j = 0; j < kWidth; ++j) {
      std::array<float, 3> input{}, state{};
      for (unsigned gate = 0; gate < 3; ++gate) {
        const auto unit = gate * kWidth + j;
        input[gate] = bias[unit];
        state[gate] = recBias[unit];
        for (unsigned i = 0; i < kInput; ++i)
          input[gate] += inputFeature[i] * projection[unit * kInput + i];
        for (unsigned i = 0; i < kWidth; ++i)
          state[gate] += previous[i] * recurrent[unit * kWidth + i];
      }
      const auto r = sigmoid(input[0] + state[0]);
      const auto z = sigmoid(input[1] + state[1]);
      const auto n = std::tanh(input[2] + r * state[2]);
      next[j] = (1.F - z) * n + z * previous[j];
    }
    float value = headBias[0];
    for (unsigned i = 0; i < kWidth; ++i)
      value += next[i] * headWeights[i];
    deltas[pitch] = kLimit * std::tanh(value);
  }
  float apply(float p, unsigned pitch) const noexcept {
    const auto d = deltas[pitch];
    if (d == 0.F || p <= 0.F)
      return p;
    return sigmoid(4.F * PedalFeatures::probabilityFeature(p) + d);
  }
};

} // namespace effetune::plugins::analyzer
