#pragma once

#include "../../analyzer/note_spectrogram/matrix_rows.h"
#include "tuned_weights.h"
#include "weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace effetune::plugins::modulation::mode_swap {
constexpr int kWindow = 6144, kHop = 640, kMaxBins = 12800 * kWindow / 44100;
constexpr int kUnknown = 255;
constexpr int kNatural = 0, kHarmonic = 1, kMelodic = 2;
constexpr int kFirstNote = 24, kNotes = 84;
using Directions = std::array<float, kNotes>;
using Spectrum = std::array<float, kWindow>;

struct Peak {
  int bin;
  float x, magnitude, pan, alignment, curvature, prominence;
  float past, future, mask;
  double phase;
};

struct Frame {
  alignas(16) std::array<Spectrum, 2> spectrum;
  std::array<Peak, kMaxBins / 2> peaks;
  std::array<int, kMaxBins> owner;
  int count, key;
  float maximum;
  std::uint64_t segment;

  const Peak *at(int bin) const noexcept { return owner[bin] < 0 ? nullptr : &peaks[owner[bin]]; }

  void findPeaks(int bins, bool stereo) noexcept {
    std::array<float, kMaxBins> magnitude;
    const auto &left = spectrum[0];
    const auto &right = spectrum[stereo ? 1 : 0];
    maximum = 0;
    for (int b = 0; b < bins; ++b) {
      const int i = 2 * b;
      const auto power = left[i] * left[i] + right[i] * right[i] +
                         (b ? left[i + 1] * left[i + 1] + right[i + 1] * right[i + 1] : 0.0F);
      magnitude[b] = std::sqrt(power) + 1e-12F;
      maximum = std::max(maximum, magnitude[b]);
    }
    count = 0;
    owner.fill(-1);
    for (int b = 1; b < bins - 1; ++b) {
      const float m = magnitude[b];
      if (!(m > magnitude[b - 1] && m >= magnitude[b + 1] && m > .005F * maximum))
        continue;
      const auto u = std::log(m / magnitude[b - 1]), v = std::log(m / magnitude[b + 1]);
      auto &p = peaks[count];
      p.bin = b;
      p.x = b + .5F * (u - v) / (u + v + 1e-7F);
      p.magnitude = m;
      p.curvature = std::min(2.0F, u + v);
      const int i = 2 * b;
      p.pan = (right[i] * right[i] + right[i + 1] * right[i + 1]) / (m * m);
      p.alignment = 2.0F * (left[i] * right[i] + left[i + 1] * right[i + 1]) / (m * m);
      float sum = 0;
      for (int j = b - 7; j <= b + 7; ++j)
        sum += magnitude[j < 0 ? -1 - j : j >= bins ? 2 * bins - 1 - j : j];
      p.prominence = std::clamp((15 * m / sum - 1.8F) * .6F, 0.0F, 1.0F);
      for (int j = std::max(0, b - 5); j <= std::min(bins - 1, b + 5); ++j) {
        const float distance = std::abs(p.x - j);
        if (distance < 5.5F && (!at(j) || distance <= std::abs(at(j)->x - j)))
          owner[j] = count;
      }
      ++count;
    }
  }
};

inline float persistence(const Peak &p, const Frame &other) noexcept {
  const auto *q = other.at(p.bin);
  if (!q)
    return 0;
  const float d = (p.x - q->x) / (.68F + .003F * p.x);
  return std::exp(-d * d) * std::min(q->magnitude / p.magnitude, 1.0F);
}

enum class Degree { Move, Shared, Other };

inline Degree classify(int note, int key, int scale, const Directions &directions) noexcept {
  const int degree = (note - key + 240) % 12;
  if (degree == 0 || degree == 2 || degree == 5 || degree == 7)
    return Degree::Shared;
  if (key >= 12)
    return degree == 3 || degree == 8 || degree == 10 ? Degree::Move : Degree::Other;
  if (degree == 4)
    return Degree::Move;
  if (degree != 9 && degree != 11)
    return Degree::Other;
  const auto index = static_cast<unsigned>(note - kFirstNote);
  if ((scale == kHarmonic && degree == 11) ||
      (scale == kMelodic && index < directions.size() && directions[index] > 0))
    return Degree::Shared;
  return Degree::Move;
}

template <unsigned Rows, unsigned Columns>
inline void dense(const float *in, const std::array<float, Rows * Columns> &weights,
                  std::array<float, Columns> bias, float *out) noexcept {
  analyzer::harmnet_detail::accumulateRows<Rows, Columns>(bias.data(), weights.data(), in);
  for (unsigned i = 0; i < Columns; ++i)
    out[i] = std::max(0.0F, bias[i]);
}

inline float infer(const Frame &frame, const Peak &p, int bins, float rate, int scale,
                   const Directions &directions) noexcept {
  std::array<float, 120> embedding;
  const bool adapted = scale != kNatural && frame.key < 12;
  const auto level = std::log(p.magnitude / frame.maximum) / 5;
  // Each possible fundamental supplies a pitch hypothesis and eight harmonic observations.
  for (int k = 1; k <= 10; ++k) {
    const double midi = 69.0 + 12.0 * std::log2(p.x * (rate / kWindow) / (440.0 * k));
    const auto note = static_cast<int>(std::nearbyint(midi));
    const auto degree = classify(note, frame.key, scale, directions);
    const int next = note + (midi > note) - (midi < note);
    std::array<float, 62> features = {
        std::clamp((note - 56) / 30.0F, -1.5F, 1.5F),
        1.0F / k,
        static_cast<float>(2 * std::abs(midi - note)),
        degree == Degree::Move ? 1.0F : 0.0F,
        degree == Degree::Shared ? 1.0F : 0.0F,
        classify(next, frame.key, scale, directions) == Degree::Move ? 1.0F : 0.0F,
        p.prominence,
        p.curvature,
        std::abs(p.pan - .5F),
        p.past,
        p.future,
        p.alignment,
        level,
        0.0F};
    for (int h = 1; h <= 8; ++h) {
      const auto x = p.x * (static_cast<float>(h) / k);
      const auto *q = frame.at(std::min(bins - 1, static_cast<int>(std::nearbyint(x))));
      if (!q)
        continue;
      const float gap = (q->x - x) / (.72F + .008F * x);
      const float support = std::exp(-.5F * gap * gap);
      auto *f = features.data() + 14 + (h - 1) * 6;
      f[0] = support;
      f[1] = support * std::clamp(std::log(q->magnitude / p.magnitude) / 3, -1.0F, 1.0F);
      f[2] = support * std::min(1.0F, 4.0F * std::abs(q->pan - p.pan));
      f[3] = support * q->prominence;
      f[4] = support * std::abs(q->alignment - p.alignment);
      f[5] = support * std::abs((q->future - q->past) - (p.future - p.past));
    }
    std::array<float, 40> hidden;
    dense<62, 40>(features.data(), adapted ? tuned::parentWeights : model::parentWeights,
                  adapted ? tuned::parentBias : model::parentBias, hidden.data());
    dense<40, 12>(hidden.data(), adapted ? tuned::embeddingWeights : model::embeddingWeights,
                  adapted ? tuned::embeddingBias : model::embeddingBias,
                  embedding.data() + 12 * (k - 1));
  }
  std::array<float, 36> joint;
  dense<120, 36>(embedding.data(), adapted ? tuned::jointWeights : model::jointWeights,
                 adapted ? tuned::jointBias : model::jointBias, joint.data());
  float result = adapted ? tuned::logitBias[0] : model::logitBias[0];
  const auto &logitWeights = adapted ? tuned::logitWeights : model::logitWeights;
  for (unsigned i = 0; i < joint.size(); ++i)
    result += joint[i] * logitWeights[i];
  return 1.0F / (1.0F + std::exp(adapted ? -result : -1.25F * result));
}
} // namespace effetune::plugins::modulation::mode_swap
