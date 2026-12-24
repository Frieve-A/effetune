#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <numbers>
namespace effetune::plugins::modulation::pitch_correction {
constexpr int kWindow = 6144, kHop = 640, kStep = 160, kHalf = 20, kMaxVoices = 32, kMaxWarps = 7,
              kHarmonics = 96;
constexpr int kMaxBins = 12800 * kWindow / 44100 + 2;
constexpr float kTau = 2 * std::numbers::pi_v<float>;
using Spectrum = std::array<float, kWindow>;
using Power = std::array<float, kMaxBins>;
using Curve = std::array<float, kHalf * 2 + 1>;
struct Voice {
  Curve f{}, delta{};
  float b = 0;
  int id = 0;
  float ratio(int k) const noexcept { return k * std::sqrt(1 + b * k * k); }
  float spread() const noexcept {
    float s = 0, ss = 0;
    for (int i = kHalf - 6; i <= kHalf + 6; i++) {
      s += delta[i];
      ss += delta[i] * delta[i];
    }
    return std::sqrt(std::max(0.f, (ss - s * s / 13) / 13));
  }
};
using Voices = std::unique_ptr<Voice[]>;

// Invert the source phase at each trajectory knot. The integer cycle
// offset is fixed for the whole frame, including both stereo channels.
struct Warp {
  Curve offset;
  void prepare(const Voice &v, float cycles, float rate) noexcept {
    Curve source{}, destination{};
    destination[kHalf] = cycles * rate;
    for (int dir : {-1, 1})
      for (int i = kHalf + dir; i >= 0 && i <= 2 * kHalf; i += dir) {
        int j = i - dir;
        float d = dir * (kStep * .5f) * (v.f[i] + v.f[j]);
        source[i] = source[j] + d;
        destination[i] = destination[j] + d + dir * (kStep * .5f) * (v.delta[i] + v.delta[j]);
      }
    int j = 0;
    for (int i = 0; i <= 2 * kHalf; i++) {
      while (j < 2 * kHalf - 1 && source[j + 1] < destination[i])
        ++j;
      offset[i] = kStep * (j - i + (destination[i] - source[j]) / (source[j + 1] - source[j]));
    }
  }
  float read(const Spectrum &x, int i) const noexcept {
    const int pos = i - kWindow / 2 + kHalf * kStep;
    const float u = i + offset[pos / kStep] +
                    (offset[pos / kStep + 1] - offset[pos / kStep]) * (float(pos % kStep) / kStep);
    int j = static_cast<int>(u);
    if (j < 1 || j >= kWindow - 2)
      return 0;
    float t = u - j;
    float a = x[j - 1], b = x[j], c = x[j + 1], d = x[j + 2];
    return b + .5f * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  }
};

struct Phase {
  int id = 0;
  float center = 0;
  std::array<float, kHarmonics> partial{};
  void advance(const Voice &v, float rate) noexcept {
    if (!v.id || v.id != id) {
      id = v.id;
      center = 0;
      partial.fill(0);
      return;
    }
    float d = 0;
    for (int j = kHalf - kHop / kStep; j < kHalf; ++j)
      d += v.delta[j] + v.delta[j + 1];
    d *= .5f * kStep / rate;
    center += d;
    center -= std::round(center);
    for (int i = 0; i < kHarmonics; ++i) {
      auto &x = partial[i];
      x += d * v.ratio(i + 1);
      x -= std::round(x);
    }
  }
};
} // namespace effetune::plugins::modulation::pitch_correction
