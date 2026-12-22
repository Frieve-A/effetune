#pragma once

#include <algorithm>
#include <array>
#include <cmath>

namespace effetune::plugins::analyzer {

// Causal, pitch-wise features from the two already available display FFTs.
// Absolute level and shared harmonics are useful for separating tails from
// pitch-activity errors. The source's past pitch heads are also available here.
struct PedalFeatures {
  static constexpr unsigned width = 29u;
  static float probabilityFeature(float p) noexcept {
    p = std::clamp(p, .0001F, .9999F);
    return .25F * std::log(p / (1.F - p));
  }
  template <class Window> static float absoluteChangeLow(const Window &w, unsigned pitch) noexcept {
    float change = 0.F;
    for (unsigned h = 0; h < 3u; ++h) {
      const auto b = w.bins[pitch][h];
      change += w.logmag[w.current][b] - w.logmag[1u - w.current][b];
    }
    return change / 3.F + w.absolutePeak[w.current] - w.absolutePeak[1u - w.current];
  }
  template <class Window>
  static std::array<float, 8> windowFeatures(const Window &w, unsigned pitch) noexcept {
    const auto &now = w.logmag[w.current];
    const auto &prev = w.logmag[1u - w.current];
    const auto peak = w.absolutePeak[w.current];
    const auto oldPeak = w.absolutePeak[1u - w.current];
    float low = 0.F, odd = 0.F, high = 0.F, contrast = 0.F, oddContrast = 0.F;
    float change = 0.F, oddChange = 0.F;
    for (unsigned h = 0; h < 8u; ++h) {
      const auto b = w.bins[pitch][h];
      const auto a = now[b];
      const auto flank = .5F * (now[b - 2u] + now[b + 2u]);
      if (h < 3u) {
        low += a;
        contrast += a - flank;
        change += a - prev[b];
      } else {
        high += a;
      }
      if ((h & 1u) == 0u) {
        odd += a;
        oddContrast += a - flank;
        oddChange += a - prev[b];
      }
    }
    const auto amplify = [&](float x) { return .25F * (x + peak + 8.F); };
    return {amplify(now[w.bins[pitch][0]]),
            amplify(low / 3.F),
            amplify(odd / 4.F),
            amplify(high / 5.F),
            contrast / 3.F,
            oddContrast / 4.F,
            change / 3.F + peak - oldPeak,
            oddChange / 4.F + peak - oldPeak};
  }
  template <class Network, class Harmonics>
  static std::array<float, width> extract(const Network &network, const Harmonics &live,
                                          unsigned pitch, float display, float fine, bool floor,
                                          float density) noexcept {
    auto feature = std::array<float, width>{};
    feature[0] = probabilityFeature(display);
    for (unsigned h = 0; h < 4u; ++h)
      feature[1 + h] = probabilityFeature(network.probability(pitch, h));
    feature[5] = fine;
    feature[6] = floor ? 1.F : 0.F;
    const auto main = windowFeatures(live.main, pitch);
    const auto fast = windowFeatures(live.fast, pitch);
    std::copy_n(main.data(), main.size(), feature.data() + 7u);
    feature[15] = fast[0];
    feature[16] = fast[1];
    feature[17] = fast[4];
    feature[18] = fast[1] - main[1];
    feature[19] = .25F * (live.main.absolutePeak[live.main.current] + 8.F);
    feature[20] =
        live.main.absolutePeak[live.main.current] - live.main.absolutePeak[1u - live.main.current];
    const auto other = [&](int n) {
      return n >= 0 && n < 88 ? network.probability(static_cast<unsigned>(n), 0u) : 0.F;
    };
    feature[21] = other(static_cast<int>(pitch) - 12);
    feature[22] = other(static_cast<int>(pitch) - 19);
    feature[23] = other(static_cast<int>(pitch) - 24);
    feature[24] = other(static_cast<int>(pitch) + 12);
    feature[25] = std::max(other(static_cast<int>(pitch) - 1), other(static_cast<int>(pitch) + 1));
    feature[26] = density;
    feature[27] = (static_cast<float>(pitch) - 43.5F) / 43.5F;
    feature[28] = fast[6];
    for (auto &v : feature)
      v = std::clamp(v, -6.F, 6.F);
    return feature;
  }
};

} // namespace effetune::plugins::analyzer
