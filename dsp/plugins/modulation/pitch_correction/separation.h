#pragma once
#include "movement.h"
#include <limits>
namespace effetune::plugins::modulation::pitch_correction {
struct Partial {
  int v, h, lo, hi, group, winner;
  float x, ratio, power, confidence, norm, strength;
  // A compact mixture of Hann lobes along the predicted trajectory.
  std::array<float, 9> positions;
  std::array<float, 192> shape;
  float weight(int bin) const noexcept { return shape[bin - lo]; }
  void profile() noexcept {
    // Deposit each sampled main lobe once. Bridge the gap between successive
    // lobes when a high harmonic sweeps by more than two bins per sample.
    constexpr float weights[] = {.04f, .24f, .55f, .88f, 1, .88f, .55f, .24f, .04f};
    std::fill_n(shape.data(), hi - lo + 1, 0.f);
    for (int j = 0; j < 9; j++) {
      float position = positions[j];
      int a = std::max(lo, int(position + .5f) - 2), b = std::min(hi, int(position + .5f) + 2);
      for (int k = a; k <= b; k++) {
        float d = position - k, w = 1.f - .16f * d * d;
        w *= w;
        w *= w;
        shape[k - lo] += weights[j] * w * w;
      }
      if (j && std::abs(position - positions[j - 1]) > 2.f) {
        float bridge = weights[j] * 1.5f / std::abs(position - positions[j - 1]);
        a = std::max(lo, int(std::ceil(std::min(position, positions[j - 1]))));
        b = std::min(hi, int(std::max(position, positions[j - 1])));
        for (int k = a; k <= b; k++)
          shape[k - lo] += bridge;
      }
    }
  }
};

class Separation {
public:
  struct History {
    float confidence = 0, power = 0;
  };
  using HarmonicHistory = std::array<History, kHarmonics>;
  std::unique_ptr<Partial[]> partials;
  std::unique_ptr<HarmonicHistory[]> history;
  int count = 0;
  Power measured, total;
  // The two quietest bins per band track broadband attacks without
  // counting isolated tonal peaks. Interpolate for a smooth stereo mask.
  void measureFloor(int bins) noexcept {
    constexpr int size = 16;
    float previous = 0;
    for (int start = 1; start < bins; start += size) {
      float low = std::numeric_limits<float>::max(), next = low;
      for (int b = start; b < std::min(start + size, bins); ++b) {
        float x = measured[b];
        next = std::min(next, std::max(x, low));
        low = std::min(low, x);
      }
      float value = (std::min(next, 10.f * low) + low) * 5.f;
      if (start == 1)
        previous = value;
      for (int j = 0; j < size && start + j < bins; ++j)
        floor[start + j] = previous + (value - previous) * ((j + .5f) / size);
      previous = value;
    }
  }
  float gain(const Partial &p, int bin, float confidence) const noexcept {
    // A lone weak skirt can own the entire predicted power. Limit its
    // share of the measured signal when the diffuse background is strong.
    const float predicted = total[bin];
    if (predicted <= 1.e-20f)
      return 0;
    const float noise = floor[bin];
    const float supported = std::max(predicted, std::min(.4f * measured[bin], 8.f * noise));
    const float tonal = std::min(1.f, (predicted + .0005f * p.power) / (2.f * noise + 1.e-25f));
    return confidence * p.power * p.weight(bin) / supported * tonal;
  }
  std::array<float, kMaxVoices> energy;
  void start() noexcept {
    count = 0;
    total.fill(0);
    energy.fill(0);
    nearest.fill(-1);
  }
  void add(const Voices &voices, int index, float binHz, int bins) noexcept {
    auto &v = voices[index];
    if (!v.id)
      return;
    for (int h = 1; h <= kHarmonics; h++) {
      auto &p = partials[count];
      p.v = index;
      p.h = h;
      p.ratio = v.ratio(h);
      p.x = p.ratio * v.f[kHalf] / binHz;
      if (p.x >= bins - 1)
        break;
      float lo = p.x, hi = lo;
      for (int j = 0; j < 9; j++) {
        auto x = p.positions[j] = p.ratio * v.f[kHalf + 3 * (j - 4)] / binHz;
        lo = std::min(lo, x);
        hi = std::max(hi, x);
      }
      p.lo = std::max(1, int(lo - 2));
      p.hi = std::min(bins - 1, int(hi + 2.5f));
      if (p.hi - p.lo >= int(p.shape.size()))
        continue;
      p.profile();
      p.norm = 0;
      p.power = 0;
      for (int b = p.lo; b <= p.hi; b++) {
        auto w = p.weight(b);
        p.norm += w * w;
        p.power += measured[b] * w;
      }
      if (p.power <= 1.e-17f || p.norm <= 0)
        continue;
      p.power /= p.norm;
      int bin = int(p.x + .5f);
      p.winner = p.group = count;
      for (int b = std::max(0, bin - 1); b <= std::min(bins - 1, bin + 1); ++b) {
        int j = nearest[b];
        if (j < 0)
          continue;
        auto &other = partials[j];
        bool same = true;
        for (int k = 0; k < 9; k++)
          same &= std::abs(p.positions[k] - other.positions[k]) < 1.f;
        if (same) {
          p.group = other.group;
          break;
        }
      }
      nearest[bin] = count;
      ++count;
      for (int b = p.lo; b <= p.hi; b++)
        total[b] += p.power * p.weight(b);
    }
  }
  void fit(int first, int end) noexcept {
    for (int i = first; i < end; i++) {
      auto &p = partials[i];
      float dot = 0;
      for (int b = p.lo; b <= p.hi; b++)
        dot += p.weight(b) * (measured[b] - total[b]);
      float change = std::max(-p.power * .9f, dot / p.norm);
      p.power += change;
      for (int b = p.lo; b <= p.hi; b++)
        total[b] += change * p.weight(b);
    }
  }
  void finish(int first, int end) noexcept {
    for (int i = first; i < end; i++) {
      auto &p = partials[i];
      float xy = 0, xx = 0, yy = 0;
      for (int b = p.lo; b <= p.hi; b++) {
        float x = measured[b], y = total[b];
        xy += x * y;
        xx += x * x;
        yy += y * y;
      }
      const float similarity = xy / std::sqrt(std::max(xx * yy, 1.e-35f));
      float width = std::abs(p.positions[8] - p.positions[0]);
      p.confidence =
          std::clamp((similarity - .65f + .22f * std::min(1.f, width * .25f)) * 4.f, 0.f, 1.f);
      // Smooth confidence and ownership, keeping instantaneous power
      // for reconstruction so that the mask follows the current signal.
      auto &last = history[p.v][p.h - 1];
      if (last.power > 0) {
        p.confidence += .45f * (last.confidence - p.confidence);
        last.power += .35f * (p.power - last.power);
      } else
        last.power = p.power;
      last.confidence = p.confidence;
      p.strength = last.power;
      energy[p.v] += p.power * p.ratio * p.confidence;
      auto &root = partials[p.group];
      if (p.strength > partials[root.winner].strength)
        root.winner = i;
    }
  }

  void resetVoice(int index) noexcept { history[index] = {}; }

private:
  Power floor{};
  std::array<int, kMaxBins> nearest;
};
} // namespace effetune::plugins::modulation::pitch_correction
