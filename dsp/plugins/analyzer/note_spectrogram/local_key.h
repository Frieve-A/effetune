#pragma once
#include "chord_key_weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
namespace effetune::plugins::analyzer::harmony {
// Track the local winner with a margin and a minimum streak.
struct KeyTracker {
  std::uint8_t current = 255u;
  std::uint8_t streak = 0u;

  void push(const std::array<float, 25> &scores, std::uint64_t row) noexcept {
    using namespace chord_key_weights;
    if (row < kKeyLag ||
        std::any_of(scores.begin(), scores.end(), [](float v) { return std::isnan(v); }))
      return;
    const auto best =
        static_cast<std::uint8_t>(std::max_element(scores.begin(), scores.end()) - scores.begin());
    if (current == 255u) {
      current = best;
    } else if (scores[best] - scores[current] > kKeyMargin) {
      if (++streak >= kKeyStreak) {
        current = best;
        streak = 0u;
      }
    } else {
      streak = 0u;
    }
  }
};

struct LocalKey {
  using Pitch = std::array<float, 12>;
  using Features = std::array<float, 18>;
  std::array<Pitch, 5> tone{};
  std::array<Pitch, 11> held{};
  std::array<double, 12> cadence{};
  std::array<double, 24> memory{};
  std::array<float, 24> fast{}, slow{}, proba{}, probb{};
  std::array<float, 24> sum{};
  float approach[12] = {};
  float historyRisk[24] = {}, dialect[24] = {};
  int previous = 255, current = 255, streak = 0, index = 0, cursor = 0;
  float switchingCost = 0.f;
  float evidence = 0.f, remaining = 1.f, singleVoice = 0.f;
  double minor = 0., churn = 0.;
  static Pitch normalize(Pitch h, bool root) {
    float mean = 0;
    for (auto &v : h) {
      if (root)
        v = std::sqrt(v);
      mean += v;
    }
    mean /= 12.f;
    float den = .01f;
    for (auto &v : h) {
      v -= mean;
      den += v * v;
    }
    const float r = 1 / std::sqrt(den);
    for (auto &v : h)
      v *= r;
    return h;
  }
  static float project(const Pitch &h, const float *basis, int k) {
    float z = 0;
    for (int j = 0; j < 12; j++)
      z += h[j] * basis[k * 12 + j];
    return z + z;
  }
  static float net(const Features &h, const Features &mu) {
    using namespace chord_key_weights::local_key;

    float hidden[5] = {};
    float y = 0;
    for (int i = 0; i < 18; i++) {
      float a = h[i] - mu[i];
      y += a * w[i];
      for (int j = 0; j < 5; j++)
        hidden[j] += a * layer1[i * 5 + j];
    }
    for (int j = 0; j < 5; j++)
      y += std::tanh(hidden[j] + bias[j]) * layer2[j];
    return y;
  }
  int push(const std::uint8_t *planes, const float *key, const std::uint8_t *label) noexcept {
    using namespace chord_key_weights::local_key;

    const int base = label[6], root = label[3], q = label[4];
    constexpr double r20 = 1 - 0.9993070929904525;
    constexpr double r30 = 1 - 0.9995380086305193;
    constexpr double r08 = 1 - 0.9828205985452511;
    churn += r20 * (3000. * (base < 24 && previous < 24 && previous != base) - churn);
    previous = base;
    minor += r20 * ((q == 5) - minor);
    const double fraction = (minor - .12) * 10.;
    double gate = 8. * std::clamp(fraction, 0., 1.) * std::clamp((churn - 3.) / 3., 0., 1.);
    for (int j = 0; j < 12; j++)
      cadence[j] += r08 * ((root == (j + 7) % 12 && (q == 0 || q == 6)) - cadence[j]);
    // Retain the instantaneous key evidence even after the ten-second warm-up.
    // The context weight increases over the first 500 hops and when key estimates fluctuate.
    const float mix = (index * .02f) / 12.f;
    Pitch pc{}, mass{};
    for (int j = 0; j < 88; j++) {
      pc[(j + 9) % 12] += std::max(0.f, (planes[4 * j] + planes[4 * j + 1]) * (.5f / 255) - .05f);
      mass[(j + 9) % 12] += planes[4 * j + 1] * (1.f / 255);
    }
    held[cursor] = mass;
    cursor = (cursor + 1) % 11;
    for (int i = 0; i < 5; i++) {
      float a = i == 4 ? fastPitchRate[0] : rate[i];
      for (int j = 0; j < 12; j++)
        tone[i][j] += a * (pc[j] - tone[i][j]);
    }
    auto p2 = normalize(tone[0], false), p06 = normalize(tone[4], false),
         p4 = normalize(tone[2], false);
    // Projection is linear, so a single contrast projection suffices.
    for (int j = 0; j < 12; ++j)
      p06[j] -= p4[j];
    auto s1 = normalize(tone[1], true), s4 = normalize(tone[2], true),
         s12 = normalize(tone[3], true);
    std::array<Features, 24> x{};
    float prob[24];
    Features mu{};
    float maxp = 0, maxs = -10;
    for (int k = 0; k < 24; k++) {
      auto &f = x[k];
      float s = std::max(key[k], -12.f);
      float z = prob[k] = std::exp(key[k]);
      fast[k] = !index ? s : fast[k] + rate[4] * (s - fast[k]);
      slow[k] = !index ? s : slow[k] + rate[5] * (s - slow[k]);
      proba[k] = !index ? z : proba[k] + rate[5] * (z - proba[k]);
      probb[k] = !index ? z : probb[k] + rate[3] * (z - probb[k]);
      f[0] = std::max(key[k], -7.f) / 3;
      f[1] = (fast[k] - slow[k]) * .5f;
      f[2] = project(p2, kk, k);
      f[3] = project(s1, scale, k);
      f[4] = project(s4, scale, k);
      f[5] = project(s12, scale, k);
      f[6] = 2 * proba[k];
      f[11] = 2 * probb[k];
      f[12] = project(p06, kk, k);
      f[13] = k >= 12;
      maxp = std::max(z, maxp);
      maxs = std::max(f[4], maxs);
      bool tonic = root == k % 12 && (q == k / 12 || q == 4 + k / 12);
      memory[k] += r30 * (z + (tonic ? 1. + 2. * cadence[k % 12] : 0.) - memory[k]);
    }
    const bool first = index == chord_key_weights::kKeyLag;
    if (index < 500)
      index++;
    if (base >= 24) {
      current = 255;
      streak = 0;
      return base;
    }
    if (current == 255)
      current = base;
    for (int k = 0; k < 24; k++) {
      int rel = k < 12 ? 12 + (k + 9) % 12 : (k + 3) % 12, par = (k + 12) % 24;
      auto &f = x[k];
      f[7] = x[rel][0];
      f[8] = x[par][0];
      f[9] = x[k / 12 * 12 + (k + 7) % 12][0];
      f[10] = x[k / 12 * 12 + (k + 5) % 12][0];
      f[14] = maxs * f[4];
      f[15] = maxp * f[0];
      f[16] = x[rel][11];
      f[17] = x[par][11];
      for (int j = 0; j < 18; j++)
        mu[j] += f[j];
    }
    for (auto &v : mu)
      v /= 24;

    const float context = std::clamp(mix + 0.015f * float(churn), 0.f, .85f);
    float values[24];
    for (int k = 0; k < 24; k++) {
      float a = 0;
      for (int i = 0; i < 7; i++)
        a += x[k][i] * abdWeight[i == 6 ? 7 : i];
      float b = .45f * a + .55f * net(x[k], mu);
      values[k] = context * float(b + gate * memory[k]) + (1.f - context) * key[k];
    }
    for (int i = 0; i < 24; i++) {
      float tonic = root == i % 12 && (q == i / 12 || q == 4 + i / 12);
      float strong = tonic * std::min(1.f, float(cadence[i % 12]) * 2.f);
      sum[i] += .0045f * (prob[i] + .25f * tonic + .5f * strong - sum[i]);
      float historical = mix * 1.2f * sum[i] * std::clamp(1.f + x[i][4] - x[i][5], 0.f, 1.f);
      float strongTonic = strong * mix;
      values[i] += historical + .5f * strongTonic;
    }
    int best = int(std::max_element(values, values + 24) - values);
    {
      // Minimize the expected adjustment cost of the current notes under the four leading
      // hypotheses.
      int top[4] = {-1, -1, -1, -1};
      for (int i = 0; i < 24; ++i) {
        int j = 3;
        if (top[j] >= 0 && values[top[j]] >= values[i])
          continue;
        while (j > 0 && (top[j - 1] < 0 || values[top[j - 1]] < values[i])) {
          top[j] = top[j - 1];
          --j;
        }
        top[j] = i;
      }
      float weight[4] = {};
      float norm = 0;
      for (int i = 0; i < 4; i++) {
        weight[i] = std::exp((values[top[i]] - values[best]));
        norm += weight[i];
      }
      float total = .05F;
      for (int j = 0; j < 12; j++)
        total += mass[j];
      float risk[4] = {};
      for (int i = 0; i < 4; i++)
        for (int k = 0; k < i; k++) {
          float cost = 0;
          int a = top[i], b = top[k];
          for (int j = 0; j < 12; j++) {
            int u = (12 + j - a % 12) % 12 + 12 * (a / 12);
            int v = (12 + j - b % 12) % 12 + 12 * (b / 12);
            cost += mass[j] * ((move[u] != move[v]) + std::abs(cents[u] - cents[v]) * .05f);
          }
          risk[i] += cost * weight[k];
          risk[k] += cost * weight[i];
        }

      // Target the most benign expected processing error, relative to average candidate risk.
      float weighted = 0;
      for (int i = 0; i < 4; i++)
        weighted += risk[i] * weight[i];
      constexpr float speed = .01f;
      float center = weighted / norm;
      for (float &h : historyRisk)
        h *= 1 - speed;
      for (int i = 0; i < 4; i++)
        historyRisk[top[i]] +=
            speed * std::clamp(3.f * (risk[i] - center) / (norm * total), -1.f, 1.f);
      for (int j = 0; j < 24; j++)
        values[j] -= mix * historyRisk[j];
      best = int(std::max_element(values, values + 24) - values);
    }
    {
      // Resolve relative major/minor pairs from dominant sevenths, cadences and the observed bass.
      // Recent arrival from the dominant, decaying over valid key observations.
      for (int j = 0; j < 12; j++) {
        bool dominant = root == (j + 7) % 12 && (q == 0 || q == 6);
        approach[j] = dominant ? 1.f : approach[j] * .985f;
      }
      for (int k = 0; k < 24; ++k) {
        int p = k % 12;
        bool tonic = root == p && (q == k / 12 || q == 4 + k / 12);
        bool seventh = root == (p + 7) % 12 && q == 6;
        float anchor = (label[5] == p) ? .4f : 0.f;
        float third = mass[(p + 4 - k / 12) % 12], opposite = mass[(p + 3 + k / 12) % 12];
        float support = std::clamp(.6f + third - .5f * opposite, 0.f, 1.75f);
        float obs = .5f * seventh + tonic * (anchor + 1.6f * approach[p]) * support;
        dialect[k] += .005f * (obs - dialect[k]);
      }
      const float winner = values[best];
      for (int k = 0; k < 12; k++) {
        int r = 12 + (k + 9) % 12;
        if (values[r] > winner - 2.f && values[k] > winner - 2.f) {
          float contrast = std::clamp(2.f * (dialect[k] - dialect[r]), -.7f, .7f);
          contrast *= std::clamp(2.f + std::min(values[r], values[k]) - winner, 0.f, 1.f);
          values[k] += mix * contrast;
          values[r] -= mix * contrast;
        }
      }
    }
    // Short-term key likelihoods settle before the harmonic context. A confident
    // posterior hands control to the context sooner, without a fixed time cutoff.
    evidence += maxp;
    remaining *= 1.f - .00075f * (1.f + .5f * (1.6f * maxp - 1.f));
    // Isolated voices provide weaker instantaneous tonic cues than octave doublings.
    const float peak = *std::max_element(mass.begin(), mass.end());
    const float isolated = std::max(0.f, 1.f - std::abs(peak - 1.f) * 2.f);
    singleVoice += 0.004f * (isolated - singleVoice);
    const float trust = 1.f - std::clamp((singleVoice - 0.35f) / .2f, 0.f, 1.f);
    const float opening = std::min(1.f, 3.f * remaining) * trust;
    const float prior = 1.f / (1.f + .02f * evidence);
    float totalMass = .25f;
    for (float level : mass)
      totalMass += level;
    // A chord in root position helps resolve the mode until the key posterior settles.
    float chordMode = 0.f;
    if (root == label[5] && (q <= 1 || q == 4 || q == 5))
      chordMode = (q & 1 ? -1.5f : 1.5f) * std::max(0.f, 1.f - evidence / 16.f);
    const float norm = .5f / totalMass;
    best = 0;
    for (int k = 0; k < 24; ++k) {
      const int candidateRoot = k % 12;
      // A root and its fifth support the tonic. A sounding minor second weakens it.
      const float anchor = norm * (mass[candidateRoot] + .5f * mass[(candidateRoot + 7) % 12] -
                                   mass[(candidateRoot + 1) % 12]);
      values[k] += opening * (std::max(key[k], -9.f) - values[k]);
      values[k] += prior * (.5f * x[k][2] + 6.f * anchor) * trust;
      if (candidateRoot == label[3])
        values[k] += k < 12 ? chordMode : -chordMode;
      if (values[k] > values[best])
        best = k;
    }
    if (first)
      current = best;
    // Fade the transient switching penalty as new evidence accumulates.
    switchingCost *= 0.99f;
    const float lead = values[best] - values[current];
    float adjusted = lead;
    adjusted -= 0.62f * (fast[best] - fast[current]);
    adjusted -= switchingCost;
    adjusted += fast[best] < fast[current] ? 0.45f : 0.f;
    const float blend = std::clamp(mix * 2.f, 0.f, 1.f) * (1.f - opening);
    float margin = 1.8f + blend * (2.f - 1.8f);
    margin += (.9f - margin) * opening;
    const float score = lead + blend * (adjusted - lead);
    if (score > margin && best != current) {
      if (++streak >= 5) {
        float cost = 0;
        for (int j = 0; j < 12; j++) {
          int a = (12 + j - current % 12) % 12 + 12 * (current / 12);
          int b = (12 + j - best % 12) % 12 + 12 * (best / 12);
          float sustained = held[0][j];
          for (int i = 1; i < 11; i++)
            sustained = std::min(sustained, held[i][j]);
          cost += sustained * ((move[a] != move[b]) + std::abs(cents[b] - cents[a]) / 20.f);
        }
        if (score > margin + 0.25f * std::min(2.f, cost) * (1.f - opening)) {
          switchingCost = 0.96f;
          current = best;
          streak = 0;
        }
      }
    } else
      streak = 0;
    return current;
  }
};

} // namespace effetune::plugins::analyzer::harmony
