#pragma once

#include "../../analyzer/note_spectrogram/matrix_rows.h"
#include "scale_weights.h"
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
using Mask = std::array<float, 2>;
constexpr unsigned kDown = 0, kUp = 1;

struct ScaleMap {
  std::array<bool, 12> member{};
  std::array<int, 12> shift{};
  bool down = false, up = false;
};

inline ScaleMap makeScaleMap(int key, int from, int to) noexcept {
  const auto degrees = [](int code) {
    return std::array<int, 7>{0,
                              2 - (code & 1),
                              4 - ((code >> 1) & 1),
                              5 + (code / 16 == 1),
                              7 - (code / 16 == 2),
                              9 - ((code >> 2) & 1),
                              11 - ((code >> 3) & 1)};
  };
  const auto source = degrees(from), target = degrees(to);
  ScaleMap map;
  // Pair by degree, since a sharp fourth and a flat fifth have the same pitch.
  for (unsigned i = 0; i < source.size(); ++i) {
    const int pc = (key + source[i]) % 12;
    const int shift = target[i] - source[i];
    map.member[pc] = true;
    map.shift[pc] = shift;
    map.down |= shift < 0;
    map.up |= shift > 0;
  }
  return map;
}

struct Peak {
  int bin;
  float x, magnitude, pan, alignment, curvature, prominence;
  float past, future;
  Mask mask;
  std::array<double, 2> phase;
};

struct Frame {
  alignas(16) std::array<Spectrum, 2> spectrum;
  std::array<Peak, kMaxBins / 2> peaks;
  std::array<int, kMaxBins> owner;
  int count, key;
  bool down, up;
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

struct Candidate {
  int note, next;
  std::array<float, 62> features;
};

// A pitch hypothesis with eight harmonic observations. Columns 3-5 depend on the model.
inline Candidate candidate(const Frame &frame, const Peak &p, int bins, float rate, int k,
                           float level) noexcept {
  const double midi = 69.0 + 12.0 * std::log2(p.x * (rate / kWindow) / (440.0 * k));
  const auto note = static_cast<int>(std::nearbyint(midi));
  const int next = note + (midi > note) - (midi < note);
  Candidate result{note,
                   next,
                   {std::clamp((note - 56) / 30.0F, -1.5F, 1.5F), 1.0F / k,
                    static_cast<float>(2 * std::abs(midi - note)), 0, 0, 0, p.prominence,
                    p.curvature, std::abs(p.pan - .5F), p.past, p.future, p.alignment, level,
                    0.0F}};
  for (int h = 1; h <= 8; ++h) {
    const auto x = p.x * (static_cast<float>(h) / k);
    const auto *q = frame.at(std::min(bins - 1, static_cast<int>(std::nearbyint(x))));
    if (!q)
      continue;
    const float gap = (q->x - x) / (.72F + .008F * x);
    const float support = std::exp(-.5F * gap * gap);
    auto *f = result.features.data() + 14 + (h - 1) * 6;
    f[0] = support;
    f[1] = support * std::clamp(std::log(q->magnitude / p.magnitude) / 3, -1.0F, 1.0F);
    f[2] = support * std::min(1.0F, 4.0F * std::abs(q->pan - p.pan));
    f[3] = support * q->prominence;
    f[4] = support * std::abs(q->alignment - p.alignment);
    f[5] = support * std::abs((q->future - q->past) - (p.future - p.past));
  }
  return result;
}

inline float infer(const Frame &frame, const Peak &p, int bins, float rate, int scale,
                   const Directions &directions) noexcept {
  std::array<float, 120> embedding;
  const bool adapted = scale != kNatural && frame.key < 12;
  const auto level = std::log(p.magnitude / frame.maximum) / 5;
  for (int k = 1; k <= 10; ++k) {
    auto row = candidate(frame, p, bins, rate, k, level);
    auto &features = row.features;
    const auto degree = classify(row.note, frame.key, scale, directions);
    features[3] = degree == Degree::Move;
    features[4] = degree == Degree::Shared;
    features[5] = classify(row.next, frame.key, scale, directions) == Degree::Move;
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

inline void embedScale(const float *features, float *out) noexcept {
  std::array<float, 24> hidden;
  dense<62, 24>(features, scale_model::parentWeights, scale_model::parentBias, hidden.data());
  dense<24, 8>(hidden.data(), scale_model::embeddingWeights, scale_model::embeddingBias, out);
}

inline Mask scaleMask(const std::array<float, 80> &embedding,
                      const std::array<int, 20> &moves) noexcept {
  std::array<float, 24> joint;
  dense<80, 24>(embedding.data(), scale_model::jointWeights, scale_model::jointBias, joint.data());
  auto logits = scale_model::logitBias;
  analyzer::harmnet_detail::accumulateRows<24, 24>(logits.data(), scale_model::logitWeights.data(),
                                                   joint.data());
  // Exclude the three SIMD padding columns. Group identical moves before the
  // softmax division, weighting the unknown class by one half on the dry path.
  const float maximum = *std::max_element(logits.begin(), logits.begin() + 21);
  float down = 0, up = 0, hold = .5F * std::exp(logits[20] - maximum);
  for (unsigned i = 0; i < moves.size(); ++i) {
    const float weight = std::exp(logits[i] - maximum);
    if (moves[i] < 0)
      down += weight;
    else if (moves[i] > 0)
      up += weight;
    else
      hold += weight;
  }
  const float total = down + up + hold;
  const float lower = down / total;
  return {lower, std::min(up / total, 1.0F - lower)};
}

inline Mask inferScales(const Frame &frame, const Peak &p, int bins, float rate,
                        const ScaleMap &map) noexcept {
  std::array<float, 80> embedding;
  std::array<int, 20> moves;
  const auto level = std::log(p.magnitude / frame.maximum) / 5;
  for (int i = 0; i < 10; ++i) {
    auto row = candidate(frame, p, bins, rate, i + 1, level);
    const int nearest = (row.note + 240) % 12, next = (row.next + 240) % 12;
    row.features[3] = map.member[nearest];
    row.features[4] = map.member[next];
    moves[i] = map.shift[nearest];
    moves[10 + i] = map.shift[next];
    embedScale(row.features.data(), embedding.data() + 8 * i);
  }
  return scaleMask(embedding, moves);
}
} // namespace effetune::plugins::modulation::mode_swap
