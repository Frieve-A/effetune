#pragma once
#include "rd6_period.h"
#include "tc_tcn_weights.h"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <iterator>

namespace effetune::plugins::analyzer::rhythm_a3 {
// Keep the estimation state continuous when support for an audible click
// vanishes. A steady energy floor is not an onset, even at high gain.
struct PulseGate {
  float broadband[512]{}, beats[512]{};
  bool allow = false;
  bool accept(std::int64_t t, const float *flux, float x, double p, bool quiet) noexcept {
    const auto now = unsigned(t);
    broadband[now & 511] = .2f * (flux[0] + flux[1] + flux[2] + flux[3] + flux[4]);
    beats[now & 511] = x;
    if (quiet)
      return allow = false;
    if (t < 23)
      return allow = true;
    if ((now & 3) && allow)
      return true;
    const int n = t >= 267 ? 256 : int(t - 11);
    float recent = 0, prior = 0;
    for (unsigned i = 0; i < 6; ++i) {
      recent += broadband[(now - i) & 511];
      prior += broadband[(now - i - 6) & 511];
    }
    float var = 0, total = 0, s = 0, q = 0, a = 0, b = 0;
    for (int i = 0; i < n; ++i) {
      const float d = recent - prior;
      total += recent;
      var += d * d;
      const float head = broadband[(now - i) & 511];
      const float mid = broadband[(now - i - 6) & 511];
      const float z = beats[(now - i) & 511];
      s += head;
      q += head * head;
      a += z;
      b += z * z;
      recent += mid - head;
      prior += broadband[(now - i - 12) & 511] - mid;
    }
    if (n < 64)
      return allow = n * q > (1.f + .16f * .16f) * s * s;
    if (n * var <= .0169f * total * total)
      return allow = false;
    // Sparse transients with a diffuse neural response must supply
    // independent phase evidence, not just high spectral contrast.
    if (n >= 96 && n * q > 8.84f * s * s && n * b < 2.96f * a * a && p > 0.) {
      float cosine = 0, sine = 0;
      for (int i = 0; i < n; ++i) {
        const float phase = float(i / p);
        const float u = 4.f * std::abs(phase - int(phase) - .5f) - 1.f;
        const float f = broadband[(now - i) & 511];
        cosine += u * f;
        sine += (phase - int(phase) < .5f ? 1.f : -1.f) * (1.f - std::abs(u)) * f;
      }
      if (cosine * cosine + sine * sine < .16f * s * s)
        return allow = false;
    }
    return allow = true;
  }
};

/*
 * The opening listener is an independent causal reader of the activation,
 * local flux, and tempo outputs. It never feeds back into the main lattice.
 */
// Local causal cues: tempo agreement at an observed interval, a previous
// prediction made for this onset, and contrast versus a decaying envelope.
struct OpeningEvidence {
  struct Mark {
    double at = -1.e3, strength = 0.;
  };
  Mark peaks[6]{};
  double recent[5]{.026, .03, .03, .025, .01};
  double smooth = .05, maximum = .08, previous = 0., lag = 0., lastLevel = 0., attack = 0.;
  double tempo[61]{}, n = 0.;
  double x[36]{};
  double chosen = 0., supported = 0.;
  static double clip(double x) noexcept { return std::clamp(x, 0., 1.); }
  static double agree(double gap, double period) noexcept {
    return clip(1. - std::abs(gap - period) / (.145 * period + 1.));
  }
  int index(double p) const noexcept { return std::clamp(tempoBin(p), 2, 58); }
  template <class T> static double mass(const T *row, int i) noexcept {
    return row[i] + .8 * (row[i - 1] + row[i + 1]) + .25 * (row[i - 2] + row[i + 2]);
  }
  void sample(double t, double a, const float *votes, const float *v, double forecast,
              double minimum, double limit, double period, double phase, double score) noexcept {
    ++n;
    const double rate = std::max(.05, 1. / n);
    int dominant = 0;
    double raw = 0.;
    for (int j = 0; j <= 60; ++j) {
      tempo[j] += rate * (votes[j] - tempo[j]);
      raw = std::max(raw, double(votes[j]));
      if (tempo[j] > tempo[dominant])
        dominant = j;
    }
    double contrast = 0., total = 0.;
    for (int j = 0; j < 5; ++j) {
      contrast += .2 * std::min(3., v[j] / (.002 + recent[j]));
      recent[j] += .07 * (v[j] - recent[j]);
      total += v[j];
    }
    const double envelope = std::max(contrast, .72 * attack);
    const double delta = a - previous;
    const double level = clip(1.8 * a + .27 * envelope + .70 * forecast) * clip(.5 + 4. * a);
    const double predicted = 187.5 / dsp::portableDecadePower(dominant / 60.);
    const double lock = clip(1. - std::abs(phase - 1.25) / (.16 * period + 1.));
    double best = -1., support = 0., half = 0., primary = 0., strength = 0., earlier = 0.,
           vote = 0., history = 0.;
    auto test = [&](double p) {
      if (p < minimum || p > limit)
        return;
      double full = 0., secondary = 0., other = 0.;
      for (const auto &o : peaks) {
        const double gap = t - o.at;
        if (gap > 2.3 * p)
          break;
        full += o.strength * agree(gap, p);
        secondary += o.strength * agree(gap, 2. * p);
        other += o.strength * agree(gap, .5 * p);
      }
      const int k = index(p);
      const double now = mass(votes, k), late = mass(tempo, k);
      const double scale = clip(1. - std::abs(p - 52.) / 39.);
      const double w = 1.7 * now + 1.1 * late + .28 * scale + .65 * full + .4 * secondary +
                       .15 * other + .4 * agree(period, p) * lock * (.35 + score);
      if (w > best) {
        best = w;
        chosen = p;
        vote = now;
        history = late;
        support = full + .65 * secondary;
        half = other;
        primary = full;
        earlier = secondary;
        strength = scale;
      }
    };
    test(std::clamp(52., minimum, limit));
    test(period);
    test(predicted);
    for (const auto &o : peaks) {
      const double gap = t - o.at;
      if (gap > 2 * limit)
        break;
      test(gap);
      test(gap * 2.);
      test(gap * .5);
    }
    const double fresh = a / (.04 + maximum);
    const double change = (total - lastLevel) / (.1 + total + lastLevel);
    const double rateCue = agree(chosen, period);
    const double values[] = {1.,
                             a,
                             std::sqrt(a),
                             delta,
                             previous,
                             smooth,
                             std::min(2., fresh),
                             maximum,
                             forecast,
                             lag,
                             contrast,
                             attack,
                             total,
                             v[0],
                             v[1],
                             v[4],
                             change,
                             lock,
                             score,
                             lock * score,
                             support,
                             half,
                             primary,
                             earlier,
                             level * support,
                             level,
                             raw,
                             vote,
                             history,
                             rateCue,
                             rateCue * lock,
                             strength,
                             (period - 52.) / 52.,
                             (chosen - 52.) / 52.,
                             std::min(n * .06, 1.),
                             clip((.08 - total) * 10.)};
    static_assert(sizeof(values) == sizeof(x));
    std::copy_n(values, std::size(values), x);
    supported = clip(.12 + 1.25 * vote + .5 * history + .68 * support + .12 * half);
    // A broad physical onset can fill several adjacent frames. Give its
    // strongest representative one vote in each candidate interval.
    if (n >= 3. && level > .12) {
      if (t - peaks[0].at > 8.) {
        for (int j = 5; j > 0; --j)
          peaks[j] = peaks[j - 1];
        peaks[0] = {t, level};
      } else if (level > peaks[0].strength)
        peaks[0] = {t, level};
    }
    previous = a;
    lastLevel = total;
    lag = std::max(forecast, .75 * lag);
    attack = envelope;
    smooth += .10 * (a - smooth);
    maximum = std::max(a, .95 * maximum);
  }

  // The second classifier requires agreement on both phase and interval.
  double score(const double (&coefficients)[36]) const noexcept {
    double z = 0.;
    for (int i = 0; i < 36; ++i)
      z += coefficients[i] * x[i];
    return 1. / (1. + dsp::portableExp(-z));
  }
};

struct OpeningListener {
  OpeningEvidence evidence;
  double sent = -1e3, heard = -1e3;
  double firstFull = 0, initial = 0, middlePeak = 0, early = 0, lastPower = 0;
  double last = 0, recent = 0, bass = 0, high = 0;
  unsigned active = 0, count = 0, announcements = 0;
  struct Result {
    double at, period, support;
    bool show;
    operator bool() const { return period > 0; }
  };
  struct Onset {
    double at = -1e3, value = 0;
  };
  Onset onset[8]{};
  static double limit(double z) noexcept { return std::clamp(z, 0., 1.); }
  static double mass(const float *tempo, int k) noexcept {
    return k > 0 && k < 60 ? tempo[k] + .75 * (tempo[k - 1] + tempo[k + 1]) : 0.;
  }
  static int index(double p) noexcept { return tempoBin(p); }
  static double overlap(double gap, double p) noexcept {
    return limit(1. - std::abs(gap - p) / (.14 * p + 1.));
  }
  struct Rating {
    double score = 0, period = 0, vote = 0, lag = 0;
  };
  Rating rate(double at, const float *tempo, double p, Result base) const noexcept {
    const double vote = mass(tempo, index(p));
    double pulse = 0;
    for (const auto &o : onset) {
      const double gap = at - o.at;
      if (gap > 2.3 * p)
        break;
      pulse += o.value * (overlap(gap, p) + .6 * overlap(gap, 2 * p) + .2 * overlap(gap, .5 * p));
    }
    const double prior = 1. - std::min(1., std::abs(p - 51.0) / (.8 * 51.0));
    const double anchor = base ? overlap(base.period, p) * (.25 + .75 * base.support) : 0;
    const double score = 0.46 * anchor + 0.8 * pulse + 0.19 * prior + 2.6 * vote;
    return {score, p, vote, pulse};
  }
  Result proposal(double at, const float *tempo, double minimum, double maximum,
                  Result base) const noexcept {
    auto top = rate(at, tempo, std::clamp(base ? base.period : 51.0, minimum, maximum), base);
    auto tryPeriod = [&](double p) {
      if (p < minimum || p > maximum)
        return;
      const auto w = rate(at, tempo, p, base);
      if (w.score > top.score)
        top = w;
    };
    int k = index(std::clamp(51.0, minimum, maximum));
    const int upper = index(minimum);
    for (int j = index(maximum); j <= upper; ++j)
      if (mass(tempo, j) > mass(tempo, k))
        k = j;
    tryPeriod(std::clamp(187.5 / dsp::portableDecadePower(k / 60.), minimum, maximum));
    // Test recent intervals at their observed, half and double durations.
    // No second lattice or extra inference is needed.
    for (const auto &o : onset) {
      const double gap = at - o.at;
      if (gap > 2 * maximum)
        break;
      tryPeriod(gap);
      tryPeriod(gap / 2);
      tryPeriod(gap * 2);
    }
    if (base && overlap(base.period, top.period) > 0)
      return base;
    const double support = limit(.12 + 1.7 * top.vote + .68 * top.lag);
    return {at, top.period, active <= 4.0 ? .15 : support, true};
  }
  Result listen(double t, float a, const float *tempo, const float *flux, bool quiet, bool allowed,
                float previousForecast, double minimum, double maximum, Result base, double modal,
                double offset, double strengthOfPhase) noexcept {
    if (quiet) {
      evidence = OpeningEvidence{};
      active = 0;
      recent = bass = high = last = 0;
      return {};
    }
    Result wanted = base;
    if (count < 2) {
      const double prediction = active >= 12 ? previousForecast : 0.;
      const bool front = active++ < 4.0;
      const double rise = a - last;
      last = a;
      const double low = flux[1], bright = flux[4], edge = flux[0];
      bass = std::max(low, .78 * bass);
      high = std::max(bright, .78 * high);
      const double power = std::max(bass, 3.0 * high);
      const double level = std::max(.0, power - 0.75 * recent);
      recent += .06 * (power - recent);
      const bool attack = rise >= 0.035 && level >= 0.1 &&
                          (high >= 0.008 || bass >= 0.38 || (edge >= 0.12 && bright > .004));
      const bool agreement = prediction > 0.24 && a > .07 && rise > .025 && power > .06;
      bool pulse = (a >= .16 && attack) || agreement;
      bool marked = a >= .075 && rise >= .018;
      if (active <= 7) {
        // A cut in sustained audio can excite every band once. OctaveContrast
        // delayed growth with both the initial frame and subsequent decay.
        const double strength = edge + .05 * low + .2 * flux[2] + 1.4 * bright;
        const double total = low + edge + flux[2] + flux[3] + bright;
        if (active == 1) {
          firstFull = total;
          initial = strength;
          middlePeak = early = lastPower = 0.;
        }
        const double excess = strength - .75 * initial - middlePeak;
        const bool second =
            active > 1 && excess >= .07 && edge + bright >= .08 && (a >= .09 || a - early >= .04);
        const bool another = active >= 3 && strength - lastPower > .22 && a >= .09;
        const bool growth = total >= firstFull * 1.2;
        const bool independent = (second || another) &&
                                 flux[2] + .5 * (edge + .45 * flux[3]) >= .26 &&
                                 (active >= 3 || growth);
        // Allow a leading low drum or an especially clear accent directly.
        // A direct trigger alone does not vote on the next beat interval.
        const bool deep = active == 1 && low >= .38 && a >= .17 && edge + flux[2] >= .16 &&
                          low > flux[2] && low > edge;
        const bool pair =
            active == 2 && low >= .56 && a > .16 && (low > 1.1 * flux[2] || edge > .15);
        const bool frontAccent = active == 1 && a > .50 && edge >= .14 && low + flux[2] >= .25;
        const bool drum = active >= 3 && edge >= .09 && bright + flux[3] >= .08 &&
                          low + flux[2] >= .21 && a >= .07;
        if (active <= 6)
          pulse = independent || deep || pair || frontAccent;
        pulse = pulse || drum;
        if (front)
          marked = independent || drum;
        if (active > 1)
          middlePeak = std::max(middlePeak * .75, strength);
        early = std::max(.75 * early, double(a));
        lastPower = strength;
      }
      const double now = t + 1.25;
      const double since = now - onset[0].at;
      if (!base && pulse && allowed && (since > 8 || (announcements == 0 && active <= 6)) &&
          now - sent >= minimum) {
        const auto option = proposal(now, tempo, minimum, maximum, {});
        if ((now - heard) >= 0.5 * option.period && (announcements == 0 || option.support >= 0.34))
          wanted = option;
      }
      if (base && base.show)
        wanted = proposal(base.at, tempo, minimum, maximum, base);
      // Follow an independent pulse path until the regular estimates are
      // established. No extra frames are consumed by the reactive observer.
      if (t < 150) {
        evidence.sample(t, a, tempo, flux, prediction, minimum, maximum, modal, offset,
                        strengthOfPhase);
        if (!wanted && allowed && active >= 12 && now - sent >= minimum) {
          const double probability = evidence.score(tc::kTemporal);
          const double agreementScore = evidence.score(tc::kJoint);
          if (probability + 0.55 * agreementScore >= 0.91) {
            auto observed = Result{now, evidence.chosen, evidence.supported, true};

            if (now - heard >= .5 * observed.period && (!announcements || observed.support >= .34))
              wanted = observed;
          }
        }
      }
      if (marked && since >= 0) {
        const auto val = limit(.4 * power + 1.55 * a);
        if (since > 8) {
          for (int j = 7; j > 0; --j)
            onset[j] = onset[j - 1];
          onset[0] = {now, val};
        } else if (val > onset[0].value) {
          onset[0] = {now, val};
        }
      }
    }
    if (count < 2 && base && base.show)
      ++count;
    if (!wanted || wanted.at - sent < minimum - 1e-8)
      return {};
    sent = wanted.at;
    if (count < 2 && wanted.show) {
      ++announcements;
      heard = sent;
    }
    return wanted;
  }
};
} // namespace effetune::plugins::analyzer::rhythm_a3
