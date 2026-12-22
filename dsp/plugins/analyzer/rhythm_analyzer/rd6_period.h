#pragma once
#include "effetune/dsp/portable_math.h"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <memory>

namespace effetune::plugins::analyzer::rhythm_a3 {
inline constexpr double kBeatRate = 24000.0, kBeatDt = 256.0 / kBeatRate;
inline constexpr double kBeatLatency = 512.0 / kBeatRate, kBeatT0 = kBeatDt - kBeatLatency;
inline constexpr double kForecastLead = 1.25 + 57. * .09375;

inline int tempoBin(double period) noexcept {
  return int(std::round(60. * dsp::portableLog(187.5 / period) / dsp::kLn10));
}

// Local score over the strongest end point in each period.
struct PeriodEvidence {
  static constexpr int cap = 142, ring = 144;

  struct Band {
    int cls = 0;
    double decay = 0, gain = 0, bias = 0;
    struct Max {
      unsigned data[ring]{}, head = 0, tail = 0;
      void push(unsigned now, unsigned p, float (&scores)[ring][cap + 1]) noexcept {
        if (head != tail && now - data[head] >= p)
          head = (head + 1) % ring;
        while (head != tail) {
          auto i = (tail + ring - 1) % ring;
          if (scores[data[i] % ring][p] > scores[now % ring][p])
            break;
          tail = i;
        }
        data[tail] = now;
        tail = (tail + 1) % ring;
      }
    };
    struct State {
      Max index;
      double judge = 0, adjustment = 0;
      double support = 0, age = 0, rank = 0, raw = 0, sum = 0, history = 0, ac = 0, x = 0, y = 0,
             pred[4]{};
    } s;
  } row[cap]{};
  struct State {
    float alpha[ring][cap + 1]{}, act[1024]{};
    double energy = .006, active = 0, peak = .14, prior = .25, avg = .06, prevAttack = 0,
           coherence = 0, consistency = .35;
    float treble[1024]{};
    double certainty = .25;
    double means[5] = {.035, .04, .04, .025, .01};
    double accumulated[61]{}, broadband[1024]{}, tempo[61]{}, scale = 0;
    bool weak = false;
  } s;
  int low = 23, high = 141, winner = 0;

  void prepare(int first, int last) noexcept {
    low = first;
    high = last;
    for (int p = low; p <= high; ++p) {
      auto &b = row[p];
      b.cls = tempoBin(p);
      b.decay = dsp::portableExp(-kBeatDt * p / 5.);
      b.gain = (1. - b.decay) * dsp::portableExp(.17 * dsp::portableLog(52. / p));
      const double offset = dsp::portableLog(p / 54.);
      b.bias = dsp::portableExp(-.22 * (offset * offset));
    }
  }
  void reset() noexcept {
    std::construct_at(&s);
    for (int p = low; p <= high; ++p)
      row[p].s = Band::State{};
  }

  void update(std::int64_t tn, float a, const float *tempo, const float *ctx) noexcept {
    const auto t = unsigned(tn);
    double peakTempo = 0;
    for (int i = 0; i <= 60; ++i) {
      double rate = t < 64 ? 1. / (t + 1) : .016;
      s.tempo[i] += rate * (tempo[i] - s.tempo[i]);
      s.accumulated[i] += std::max(1. / (tn + 1), .0035) * (tempo[i] - s.accumulated[i]);
      peakTempo = std::max(peakTempo, double(tempo[i]));
    }
    s.prior += .005 * (peakTempo - s.prior);
    s.act[t & 1023] = a;
    s.avg += .005 * (a - s.avg);
    s.energy += .003 * ((a - s.avg) * (a - s.avg) - s.energy);
    s.peak = std::max(double(a), s.peak * .996);
    s.active = std::max(double(a), s.active * .98);
    double attack = 0;
    for (int i = 0; i < 5; ++i) {
      s.means[i] += .008 * (ctx[i] - s.means[i]);
      attack += .2 * (std::min(5., ctx[i] / (.0005 + s.means[i])) - 1.);
    }
    s.broadband[t & 1023] = .2 * (ctx[0] + ctx[1] + ctx[2] + ctx[3] + ctx[4]);
    s.treble[t & 1023] = ctx[4];
    // Retain credible tempo evidence while the pulse remains coherent.
    s.certainty = std::max(s.prior, s.certainty * (s.coherence > .20 ? .9997 : .992));
    const double ambiguity = std::clamp((.60 - s.certainty) / .16, 0., 1.);
    s.scale = std::clamp(3 * s.avg + .46 * s.peak, .08, .6);
    double x = .45 * s.act[(t - 1) & 1023] + .275 * (a + s.act[(t - 2) & 1023]);
    double v = (x - .5 * s.avg) / s.scale;
    double pulse = v / (1. + .4 * std::abs(v));
    double reward = pulse + 0.16 * attack * std::clamp((.57 - s.prior) * 5., 0., 1.) *
                                std::clamp((s.coherence - .15) * 5., 0., 1.);
    const double sharp =
        std::clamp(1.5 * (std::sqrt(s.energy) / std::max(.012, s.avg) - 2.2), 0., 1.);
    const double regular = std::clamp(4. * (s.coherence - .66), 0., 1.);
    const double prior = .38 + 1.5 * sharp * regular + 1.8 * std::max(0., 1. - tn / 260.);
    const double flux = std::min(6., ctx[0] / std::max(s.means[0], 1.e-5));
    const double observed = (.5 * (s.prevAttack + flux) - 1.) * .32;
    s.prevAttack = flux;
    double strongest = 0;
    int best = low;
    for (int p = low; p <= high; ++p) {
      auto &b = row[p];
      auto &q = b.s;
      auto &prev = s.alpha[(t + ring - p) % ring];
      double retained =
          std::max(double(prev[p]), std::max(prev[p - 1], prev[p + 1]) - .05 * b.gain);
      double score = std::max(0., retained * b.decay + reward * b.gain);
      s.alpha[t % ring][p] = float(score);
      q.index.push(t, p, s.alpha);
      auto recent = q.index.data[q.index.head];
      q.age = double(t - recent) + 1;
      q.support = s.alpha[recent % ring][p];
      q.raw = q.support * b.bias;
      int k = b.cls;
      double prob = s.tempo[k] + .45 * (s.tempo[k - 1] + s.tempo[k + 1]);
      double z = q.pred[t & 3] - 5. / p;
      q.pred[t & 3] = std::max(0., 1. - .2 * std::abs(p - q.age - 3));
      q.x += .005 * (observed * z - q.x);
      q.y += .005 * (z * z - q.y);
      double quality = q.x / std::sqrt(q.y + .012) * (1. + .3 * (p - 50) / 50.);
      double boost = std::clamp(1. + 3. * quality, .60, 1.65);
      q.rank = q.raw * (1. + prior * prob) * (s.coherence < .30 ? 1. : boost);
      const double lag = .7 * s.act[(t - p) & 1023] + .3 * s.act[(t - 2 * p) & 1023] - s.avg;
      q.ac += .003 * ((a - s.avg) * lag - q.ac);
      double ac = std::min(.99, q.ac / std::max(.0003, s.energy));
      strongest = std::max(strongest, ac);

      q.history += std::max(1. / (tn + 1), 1. / 100.) * (q.rank - q.history);
      q.sum = q.rank * (1. - 0.18) + q.history * 0.18;
    }
    // The oldest sample is 619 hops behind the current tick at p=70.
    // Read the same time from both activation and flux histories.
    if (t >= 128) {
      const auto mass = [&](int p) {
        int k = row[p].cls;
        return .35 * (s.tempo[k] + s.tempo[k - 1] + s.tempo[k + 1]) +
               .65 * (s.accumulated[k] + s.accumulated[k - 1] + s.accumulated[k + 1]);
      };
      for (int p = low; p * 2 <= high; ++p) {
        auto &fast = row[p].s;
        auto &slow = row[2 * p].s;
        if (((t + p) & 7) == 0) {
          double half = 0, quarter = 0, halfA = 0, quarterA = 0, even = 0, odd = 0;
          double highHalf = 0, highQuarter = 0, down = 0, up = 0;
          int age = int(fast.age);
          if (age < 4)
            age += p;
          int n = int(std::min<std::int64_t>(8, (tn - age - 4) / p));
          if (n >= 4) {
            for (int j = 0; j < n; ++j) {
              auto at = t - age - j * p;
              double pulsePeak = 0, h = 0, q0 = 0, q1 = 0;
              for (int d = -4; d <= 4; ++d) {
                auto i = at + d;
                highHalf += s.treble[(i - p / 2) & 1023];
                highQuarter +=
                    .5 * (s.treble[(i - p / 4) & 1023] + s.treble[(i - 3 * p / 4) & 1023]);
                if (j < (n & ~1))
                  ((j & 1) ? up : down) += s.broadband[i & 1023];
                half += s.broadband[(i - p / 2) & 1023];
                quarter +=
                    .5 * (s.broadband[(i - p / 4) & 1023] + s.broadband[(i - 3 * p / 4) & 1023]);
                pulsePeak = std::max(pulsePeak, double(s.act[i & 1023]));
                h = std::max(h, double(s.act[(i - p / 2) & 1023]));
                q0 = std::max(q0, double(s.act[(i - p / 4) & 1023]));
                q1 = std::max(q1, double(s.act[(i - 3 * p / 4) & 1023]));
              }
              halfA += h;
              quarterA += .5 * (q0 + q1);
              if (j < (n & ~1))
                ((j & 1) ? odd : even) += pulsePeak;
            }
            const double level = std::abs(odd - even) / (.02 + odd + even);
            const double drive = (half - quarter) / (.001 + half + quarter);
            const double beat = (halfA - quarterA) / (.02 + halfA + quarterA);
            const double a1 = mass(p), a2 = mass(2 * p);
            const double priorGap = (a1 - a2) / (.02 + a1 + a2);
            const double bias = std::clamp((p - 38.) / 18., -1., 1.);
            double weight = 0.15 * (.40 * std::clamp(5. * drive - .35, -1., 1.) + .27 * beat +
                                    .17 * priorGap + .16 * bias - .3 * level);
            fast.judge += .12 * (weight - fast.judge);

            // Compare beat subdivisions and alternating accents only when both
            // tempo hypotheses carry mass and their phases are compatible.
            const double alignment = std::abs(std::remainder(slow.age - fast.age, double(p))) / p;
            const double fit = std::clamp((.25 - alignment) * 7., 0., 1.);
            const double highDrive = (highHalf - highQuarter) / (.02 + highHalf + highQuarter);
            const double change = std::abs(up - down) / (.02 + up + down);
            const double shape = std::clamp((p - 36.) / 18., -.75, 1.);
            const double signal =
                .25 * highDrive + .75 * drive - .135 - .50 * (change - .1) + .15 * shape;
            const double relevance = std::clamp((s.coherence - .10) * 4., 0., 1.);
            const double rivalry = std::clamp((std::min(a1, a2) - .02) / .21, 0., 1.);
            const double family = std::clamp((a1 + a2 - .22) / .25, 0., 1.);
            const double reliability = fit * relevance * rivalry * ambiguity * family;
            const double accent = std::clamp((change + .15 * level - .04) / .12, 0., 1.);
            const double directed = signal < 0 ? signal * accent : signal;
            fast.adjustment +=
                .05 * (reliability * std::clamp(directed - .055, -.4, .4) - fast.adjustment);
          }
        }
        const double vote = std::clamp(fast.judge, -.65, .65);
        fast.sum *= 1. + vote;
        slow.sum *= 1. - vote;
        if (p * 2 + 1 <= high)
          row[p * 2 + 1].s.sum *= 1. - vote;
      }
      // Preserve each group's peak when revising its relative level. Otherwise
      // removing support from a pulse could promote an unrelated subdivision.
      for (int p = low; p * 2 <= high; ++p) {
        auto &fast = row[p].s;
        const double shift = std::clamp(1.85 * fast.adjustment, -.5, .5);
        if (std::abs(shift) < 1.e-5)
          continue;
        auto &slow = row[2 * p].s;
        const int tail = std::min(2 * p + 1, high);
        auto &other = row[tail].s;
        const double pair = std::max(slow.sum, other.sum);
        const double peak = std::max(fast.sum, pair);
        if (peak <= .00001)
          continue;
        const double post = std::max(fast.sum * (1. + shift), pair * (1. - shift));
        const double scale = peak / post;
        fast.sum *= scale * (1. + shift);
        slow.sum *= scale * (1. - shift);
        if (tail != 2 * p)
          other.sum *= scale * (1. - shift);
      }
    }
    for (int p = low; p <= high; ++p)
      if (row[p].s.sum > row[best].s.sum)
        best = p;
    auto &q = row[best].s;
    winner = best;
    s.coherence += .02 * (strongest - s.coherence);
    s.consistency += .01 * (q.support - s.consistency);
    s.weak = s.consistency < .39 && s.coherence < .40;
  }
};

// Common posterior and period competition for both output clocks.
// Track a pulse and its interleaved partner at each candidate metrical level.
// The observation at the common onset is removed before comparing levels.
struct OctaveContrast {
  static constexpr int bins = 6;
  struct Sample {
    float band[bins]{};
  } smooth[1024]{};
  float flux[8][5]{};

  void input(unsigned t, const PeriodEvidence &local, const float *forecast,
             const float *ctx) noexcept {
    std::copy_n(ctx, 5, flux[t & 7]);
    auto &m = smooth[(t - 3) & 1023];
    m = Sample{};
    for (unsigned j = 0; j <= 6; ++j) {
      const float w = j == 0 || j == 6 ? .5f : 1.f;
      const auto z = flux[(t - j) & 7];
      m.band[0] = std::max(m.band[0], local.s.act[(t - j) & 1023]);
      m.band[1] = std::max(m.band[1], forecast[(t - j - 12) & 31]);
      m.band[2] += w * z[0];
      m.band[3] += w * (z[1] + z[2]);
      m.band[4] += w * (z[3] + z[4]);
      m.band[5] += w * z[4];
    }
  }

  static double probability(const PeriodEvidence &local, int p, bool longTerm) noexcept {
    int k = local.row[p].cls;
    const auto a = longTerm ? local.s.accumulated : local.s.tempo;
    return a[k] + a[k - 1] + a[k + 1] + .5 * (a[k - 2] + a[k + 2]);
  }

  static int peak(const PeriodEvidence &local, double p) noexcept {
    const int first = std::max(local.low, int(std::ceil(.93 * p)));
    const int last = std::min(local.high, int(std::floor(1.07 * p)));
    int best = 0;
    for (int i = first; i <= last; ++i)
      if (best == 0 || local.row[i].s.sum > local.row[best].s.sum)
        best = i;
    return best;
  }

  struct Prior {
    double fast = 0, slow = 0, elapsed = 0, tempo = 0, confidence = 0;
    double mass = 0, lead = 0, quality = 0, novelty = 0;
    double onset[bins]{}, shortOnset[bins]{};
  } last[2]{};
  static double saturate(double x) noexcept { return std::clamp(x, 0., 1.); }

  void observe(unsigned t, Prior &u, const PeriodEvidence &local, int fast,
               int slow) const noexcept {
    const auto &a = local.row[fast].s;
    const auto &b = local.row[slow].s;
    if (t < 145 || a.sum <= 0. || b.sum <= 0.)
      return;
    const double gap = std::abs(std::remainder((a.age - b.age) / fast, 1.));
    const double p = std::abs(slow - 2 * fast) <= 1 ? .5 * slow : fast;
    double delay = gap < .17 ? std::fmod(b.age, p) : a.age;
    if (delay < 3.)
      delay += p;
    const int n = std::min(12, int((t - delay - 4.) / p)) & ~1;
    if (n < 4)
      return;

    for (const auto &q : last)
      if (std::abs(q.fast - fast) < .1 * fast)
        u = q;
    u.fast = fast;
    u.slow = slow;
    u.elapsed += 8.;
    const double val = .36 * (probability(local, fast, false) - probability(local, slow, false)) +
                       .64 * (probability(local, fast, true) - probability(local, slow, true));
    // Use the weaker parity so that events common to both clocks do not
    // count twice. Compare with a further subdivision as a local floor.
    double level[bins][3]{};
    for (int j = 0; j < n; ++j) {
      const auto beat = t - unsigned(delay + p * j + .5);
      const auto mid = t - unsigned(delay + p * (j + .5) + .5);
      for (int k = 0; k < bins; ++k) {
        level[k][j & 1] += 2 * smooth[beat & 1023].band[k];
        level[k][2] += smooth[mid & 1023].band[k];
      }
    }
    double change = 0., texture = 0.;
    for (int k = 0; k < bins; ++k) {
      const double low = std::min(level[k][0], level[k][1]), mid = level[k][2];
      const double floor = k <= 1 ? .03 : .003;
      const double cue = (low - mid) / (floor + low + mid);
      u.shortOnset[k] += std::max(8. / u.elapsed, .1) * (cue - u.shortOnset[k]);
      const double diff = u.shortOnset[k] - u.onset[k];
      if (k < 2)
        change += diff * .5;
      else
        texture += diff * .25;
      u.onset[k] += std::max(8. / u.elapsed, .008) * (cue - u.onset[k]);
    }
    const double alignment = u.tempo > 0. ? -1. : 1.;
    const double innovation = saturate((alignment * (.35 * change + .65 * texture) - 0.05) * 5.);
    u.novelty = std::max(u.novelty * .935, innovation);
    const double quality = std::min(a.raw, b.raw) / (.01 + std::max(a.raw, b.raw));
    u.quality += std::max(8. / u.elapsed, .12) * (quality - u.quality);
    const double sign = val >= 0. ? 1. : -1.;
    const double certainty = saturate((std::abs(val) - 0.24) / (1. - 0.24));
    const double rate = 8. / 950.0;
    const double release = u.tempo * val < 0. ? 0.35 * u.novelty : 0.;
    const double amount = certainty * certainty;
    u.mass += rate * (amount - u.mass) - u.mass * release;
    u.tempo += rate * (sign * amount - u.tempo) - u.tempo * release;
    u.confidence += std::max(8. / u.elapsed, .05) * (val - u.confidence);
    const double support = (a.support - b.support) / (.02 + a.support + b.support);
    u.lead += std::max(8. / u.elapsed, .06) * (support - u.lead);
  }

  void refresh(unsigned t, const PeriodEvidence &local) noexcept {
    Prior next[2]{};
    const auto center = local.winner;
    const int fast = peak(local, .5 * center), slow = peak(local, 2. * center);
    if (fast)
      observe(t, next[0], local, fast, center);
    if (slow)
      observe(t, next[1], local, center, slow);
    std::copy_n(next, 2, last);
  }

  // Retain the height of the stronger peak, allowing either level to take
  // its place without inflating the family relative to other tempos.
  template <class Bands> void revise(Bands &row, int low, int high) const noexcept {
    for (const auto &u : last) {
      if (!u.fast)
        continue;
      const double trust =
          saturate((u.quality - 0.4) / .15) * saturate((std::abs(u.tempo) - 0.18) * 8.);
      if (trust == 0.)
        continue;
      const int f = std::max(low, int(u.fast * .91 + .5)),
                ff = std::min(high, int(u.fast * 1.09 + .5));
      const int s = std::max(low, int(u.slow * .91 + .5)),
                ss = std::min(high, int(u.slow * 1.09 + .5));
      double a = 0., b = 0.;
      for (int p = f; p <= ff; ++p)
        a = std::max(a, row[p].across);
      for (int p = s; p <= ss; ++p)
        b = std::max(b, row[p].across);
      if (std::min(a, b) <= 0.)
        continue;
      const double prior = u.tempo / (u.mass + .01);
      const double initial = dsp::portableLog(a / b);
      const double advice = 0.22 * prior + 0.75 * u.lead + 0.1 * u.confidence;
      const double ratio = dsp::portableExp(trust * (advice - 0.18 * initial));
      const double norm = std::max(a, b) / std::max(a * ratio, b);
      for (int p = f; p <= ff; ++p)
        row[p].across *= norm * ratio;
      for (int p = s; p <= ss; ++p)
        row[p].across *= norm;
    }
  }
};
} // namespace effetune::plugins::analyzer::rhythm_a3
