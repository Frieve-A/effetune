#pragma once
#include "rd6_math.h"
#include "rd6_opening.h"
#include "rd6_period.h"
#include "rd6_timeline.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>

namespace effetune::plugins::analyzer::rhythm_a3 {
struct Rd6Event {
  double tick = 0.0, period = 0.0;
  std::int64_t decision = 0;
  bool shown = false;
};

// A common period/phase posterior feeds independent forward, fixed-lag and
// display paths. Revisions to the timeline never feed back into this filter.
class Rd6Decoder {
public:
  static constexpr std::uint32_t kMinInterval = 23u, kMaxInterval = 141u;
  static constexpr std::uint32_t kChains = kMaxInterval - kMinInterval + 1u;
  static constexpr std::uint32_t kStates = (kMinInterval + kMaxInterval) * kChains / 2u;
  static constexpr std::uint32_t kBlock = 94u, kLag = 94u, kBack = kBlock + kLag + 1u;
  struct Preview {
    std::array<Rd6Event, kBack / kMinInterval + 2u> beats{};
    std::uint32_t count = 0u;
    double period = 0.0;
  };
  struct Sink {
    void *context = nullptr;
    void (*forward)(void *, const Rd6Event &) = nullptr;
    void (*analysis)(void *, const Rd6Event &) = nullptr;
  } sink;

private:
  // Only the period of a real-time announcement is decided here. The phase,
  // confidence, committed anchors and both clocks remain independent.
  struct AnnouncementPeriod {
    double previous = 0., last = -1.e3, earlier = 0., raw = 0.;
    int count = 0, pending = 0;

    static bool close(double value, double period) noexcept {
      return period > 0. && std::abs(value / period - 1.) < .21;
    }
    static double tempo(const PeriodEvidence &local, double period) noexcept {
      const int index = int(std::nearbyint(period));
      if (index < local.low || index > local.high)
        return 0.;
      return OctaveContrast::probability(local, index, false) +
             OctaveContrast::probability(local, index, true);
    }

    double choose(const Rd6Decoder &d, double at, double period) noexcept {
      const double spacing = at - last;
      if (spacing <= 0. || spacing >= 2.65 * previous)
        count = 0;
      const bool octave = close(2. * period, previous) || close(period, 2. * previous);
      double value = period;
      int held = 0;
      // The long average uses a fixed coefficient of .0035 after 286 hops.
      // A broken sequence must independently establish a new run of reports.
      const auto t = d.tick_ - 1;
      if (octave && count >= 8 && t >= 286) {
        const bool repeated = close(raw, period);
        if (!(repeated && (pending >= 2 || close(earlier, period)))) {
          const bool faster = period < previous;
          const double other = faster ? period * 2. : period * .5;
          const double support = tempo(d.local, period) - tempo(d.local, other);
          // Count only evidence specific to this pulse, using the last
          // 20 already observed phase estimates at the proposed tempo.
          int matches = 0;
          for (int i = 0; i < 20; ++i) {
            const auto &e = d.s.grid[(t - i) & 255];
            if (std::abs(e.p - period) < .13 * period &&
                std::abs(std::remainder(at - t + i - e.phase, period)) < .115 * period)
              ++matches;
          }
          const bool aligned = close(d.clock.period, previous);
          const double error = std::abs(std::remainder((at - d.clock.at) / d.clock.period, 1.));
          const double retained = aligned ? 1. - .5 * std::min(1., error / .18) : 0.;
          // A candidate double rate adds a disputed subdivision. It requires
          // stronger support than the return to the slower common pulse.
          const double evidence = support + matches / 20. - .5 * retained + (faster ? -1. : 1.);
          if (evidence < .5) {
            value = aligned ? previous + .5 * (d.clock.period - previous) : previous;
            held = repeated ? pending + 1 : 1;
          }
        }
      }
      pending = held;
      earlier = spacing;
      last = at;
      raw = period;
      previous = value;
      if (count < 8)
        ++count;
      return value;
    }
  };

  // The preview has a separate clock to avoid disturbing fixed-lag decisions.
  // A short excursion of the forward predictor must not dislodge a viable grid.
  struct Clock {
    double period = 0, at = 0, dissent = 0, disagreement = 0;
    void follow(double t, double p, double phase, double quality) noexcept {
      const double w = .55 + .75 * quality;
      const bool consistent = std::abs(p - period) < .11 * period;
      dissent = consistent ? std::max(0., dissent - 1.) : dissent + w;
      if (period == 0. || t < 2. * period || dissent >= .45 * period) {
        period = p;
        at = t + phase;
        dissent = disagreement = 0.;
        return;
      }
      if (!consistent)
        return;
      const double delta = std::remainder(t + phase - at, period);
      at = t + phase - delta;
      period += .06 * (p - period);
      if (std::abs(delta) > .21 * p)
        disagreement += w;
      else
        disagreement = std::max(0., disagreement - 1.);
      if (disagreement >= .36 * p) {
        at = t + phase;
        disagreement = 0.;
      } else if (std::abs(delta) <= .21 * p) {
        at += .12 * delta;
      }
    }
  } clock;
  OpeningListener opening;
  AnnouncementPeriod announced;
  OctaveContrast contrast;
  PulseGate gate;
  PeriodEvidence local;
  static constexpr int cap = kMaxInterval + 1, size = kStates;
  std::int64_t tick_ = 0;
  // exp(-75 * |src-dst| / src) < 3e-5 for |src-dst| >= 20 and src <= 141.
  static constexpr int radius = 20;
  struct Band {
    int pos = 0, width = 0, cls = 0, lo = cap, hi = 0;

    double evidence = 0, cycle = 0;
    double transition[2 * radius + 1]{}, re = 0, im = 0, sum = 0, input = 0, across = 0;
  } row[cap]{};
  struct State {
    double alpha[size]{};
    double evidence = 0, norm = 0, tone = 0, slow = 0, score = 0, strength = 0;
    double nearest = 0, period = 0, prev = 0, issued = 1.25, span = 0;
    struct Frame {
      double p, phase, weight;
    };
    Frame grid[256]{};
    double cursor = -1.e3, previousTime = -1.e3;
    std::int64_t committed = 0, quiet = -1000;
    bool visible = false;
    double periodSupport = 0.;
    // Only used when translating an existing forecast into a published
    // time. These thresholds must never affect the internal pulse lattice.
    float prediction[32]{}, bass[512]{};
    double published = -1.e3;
    unsigned issuedCount = 0;
    bool heard = false;
  } s;
  double sine[size]{}, cosine[size]{};
  int low = 23, high = 141, ready = 23, totalStates = 0;
  double minimum = 23.4375, maximum = 140.625;

public:
  // Prepare immutable range-specific tables before advancing the stream.
  void prepare(double minBpm, double maxBpm) noexcept {
    minimum = 60 / (maxBpm * kBeatDt);
    maximum = 60 / (minBpm * kBeatDt);
    low = int(std::nearbyint(minimum));
    high = int(std::nearbyint(maximum));
    totalStates = 0;
    for (int p = low; p <= high; ++p) {
      auto &b = row[p];
      b = Band{};
      b.pos = totalStates;
      b.width = (p + 15) / 16;

      b.cls = tempoBin(p);
      for (int j = 0; j < p; ++j) {
        double u = 2. * dsp::kPi * (j - .5 * (b.width - 1)) / p;
        cosine[totalStates] = dsp::portableCos(u);
        sine[totalStates] = dsp::portableSin(u);
        ++totalStates;
      }
    }
    for (int src = low; src <= high; ++src) {
      double sum = 0;
      const int first = std::max(low, src - radius), last = std::min(high, src + radius);
      for (int p = first; p <= last; ++p) {
        auto &b = row[p];
        double w = dsp::portableExp(-75.0 * std::abs(src - p) / src);
        if (w < 3.e-5)
          continue;
        b.lo = std::min(src, b.lo);
        b.hi = src;
        b.transition[src - p + radius] = w;
        sum += w;
      }
      for (int p = first; p <= last; ++p)
        row[p].transition[src - p + radius] /= sum;
    }
    local.prepare(low, high);
    reset();
  }
  void reset() noexcept {
    local.reset();
    std::construct_at(&contrast);
    gate = PulseGate{};
    clock = Clock{};
    opening = OpeningListener{};
    announced = AnnouncementPeriod{};
    // Reinitialize large buffers in place, including on small worklet stacks.
    std::construct_at(&s);
    tick_ = 0;
    ready = low;
    std::fill_n(s.alpha, totalStates, 1.);
    s.norm = totalStates;
    for (int p = low; p <= high; ++p) {
      auto &b = row[p];
      b.sum = p;
      b.re = b.im = 0;
      b.evidence = 0;
      b.cycle = 1;
    }
  }
  void prepareTransitions(unsigned part) noexcept {
    const int end = low + (high + 1 - low) * part / 4;
    for (; ready < end; ++ready) {
      auto &b = row[ready];
      double f = 0;
      for (int q = b.lo; q <= b.hi; ++q)
        f += row[q].cycle * b.transition[q - ready + radius];
      b.input = f;
    }
  }

private:
  void update(float a, const float *tempo, bool quiet, const float *ctx) noexcept {
    const auto t = tick_++;
    local.update(t, a, tempo, ctx);
    contrast.input(unsigned(t), local, s.prediction, ctx);
    if ((t & 7) == 0)
      contrast.refresh(unsigned(t), local);
    const double peak = std::max(.0001, local.row[local.winner].s.sum);
    const double influence = 0.075 * std::clamp((t - 120) / 180., 0., 1.);

    prepareTransitions(4);
    ready = low;
    double prior[61]{}, scale = 0;
    const double alpha = 0.01 + 0.02 * std::max(0., 1. - t / 275.);
    for (int i = 0; i <= 60; ++i) {
      prior[i] = dsp::portableExp(alpha * dsp::portableLog(std::max(1.e-4, double(tempo[i]))));
    }

    // Consecutive active frames share most of their receptive field.
    // On regular signals temper this repeated evidence against the tempo prior.
    const double coherent = std::clamp((local.s.coherence - .20) * 4., 0., 1.);
    const double supported = std::clamp((local.s.prior - .25) * 4., 0., 1.);
    const double bounded = std::clamp((1.02 - local.s.coherence) * 6., 0., 1.);
    const double amount = std::clamp((t - 165) / 110., 0., 1.) * coherent * supported * bounded;
    double odds = dsp::portableExp((1. - .48 * amount) * dsp::portableLog(15. * a / (1. - a)));

    double observed = 0;

    int best = low;
    for (int p = low; p <= high; ++p) {
      auto &b = row[p];
      const double vote = local.row[p].s.sum / peak;
      const double weight = 1. + influence * (vote - 1.);
      const double off = prior[b.cls] * weight / s.norm;
      const double on = off * odds;
      double sum = 0, re = 0, im = 0;
      const int end = b.pos + b.width;
      for (int j = b.pos + p - 1; j >= end; --j) {
        double v = s.alpha[j - 1] * off;
        s.alpha[j] = v;
        sum += v;
        re += v * cosine[j];
        im += v * sine[j];
      }
      for (int j = end - 1; j >= b.pos; --j) {
        double v = (j > b.pos ? s.alpha[j - 1] : b.input) * on;
        s.alpha[j] = v;
        sum += v;
        re += v * cosine[j];
        im += v * sine[j];
      }
      b.sum = sum;
      b.re = re;
      b.im = im;
      b.cycle = s.alpha[b.pos + p - 1];
      observed += sum / (prior[b.cls] * weight);
      scale += sum;
      if (sum > row[best].sum)
        best = p;
    }
    s.norm = scale;
    s.evidence = dsp::portableLog(16. * observed * (1. - a) / 15.);
    s.tone += kBeatDt / .5 * (s.evidence - s.tone);
    s.slow += kBeatDt / 2 * (s.evidence - s.slow);
    s.visible = s.tone > 0. || (s.visible && s.slow > .02);
    s.strength = 1. / (1. + dsp::portableExp(-tc::kConfidence[0] - tc::kConfidence[1] * s.tone));
    {
      s.visible = local.s.active > 0.04 || s.visible;
      s.strength = std::max(
          s.strength, std::clamp(.65 * local.s.consistency + .65 * local.s.coherence, 0., 1.));
    }
    if (quiet) {
      s.visible = false;
      s.tone = s.slow = s.strength = 0;
      s.quiet = t;
    }
    {
      int lo = low, hi = low;
      double w = 0, top = 0;
      for (int p = low; p <= high; ++p) {
        while (hi <= high && hi <= p * (1 + 0.15))
          w += row[hi++].sum;
        while (lo < hi && lo < p * (1 - 0.15))
          w -= row[lo++].sum;

        if (w > top) {
          top = w;
          best = p;
        }
      }
      int exact = best;
      for (int p = low; p <= high; ++p)
        if (std::abs(p - best) <= 0.15 * best && row[p].sum > row[exact].sum)
          exact = p;
      best = exact;
    }

    const int modal = best;
    double top = -1;

    double depth = 0.42;
    if (t >= 80 && local.s.coherence < .2)
      depth *= 0.35;
    for (int p = low; p <= high; ++p) {
      double mass = 0;
      const int width = std::max(2, p / 18);
      for (int j = std::max(low, p - width); j <= std::min(high, p + width); ++j)
        mass += row[j].sum * (1. - std::abs(j - p) / double(width + 1));
      const double strength = mass / s.norm;
      const double pulse = local.row[p].s.sum;
      const double q = pulse * (1. + depth * strength);
      row[p].across = q;
      if (q > top) {
        top = q;
        best = p;
      }
    }
    contrast.revise(row, low, high);
    // The long posterior provides an independent period when local pulses
    // are irregular. A persistent but weak challenger should still be able
    // to recover when its phase receives fresh support.
    const double unsteady = std::clamp((.50 - local.s.coherence) * 3., 0., 1.);
    const bool agree = std::abs(best - modal) < .1 * modal;
    const bool consistent = std::abs(s.prev - s.span) < .14 * s.prev && t - s.issued < 1.5 * s.prev;
    const bool changed = std::abs(best - int(s.prev)) >= .1 * int(s.prev);
    const double rate = std::max(1. / (t + 1), agree && consistent && changed ? .01 : .005);
    double strongest = 0.;
    for (int p = low; p <= high; ++p) {
      auto &u = row[p];
      const double val = std::max(0., u.across / (.00001 + top) - .65) / .35;
      u.evidence += rate * (val - u.evidence);
      const double intensity = std::clamp(u.sum / s.norm, 0., 1.);
      const double support = u.across * (1. + .08 * u.evidence) + top * 1.9 * unsteady * intensity;
      if (support > strongest) {
        strongest = support;
        best = p;
      }
    }
    if (top <= 0 || t < 215)
      best = modal;
    // Before two to three complete periods have elapsed, retain phase
    // support from other bands, even if they prefer a different period.
    if (t < 150) {
      for (int p = low; p <= high; ++p)
        if (row[p].sum > row[best].sum)
          best = p;
    }
    double re = 0, im = 0, mass = 0;
    double allRe = 0, allIm = 0;
    for (int p = low; p <= high; ++p) {
      const auto &b = row[p];
      if (t < 150) {
        allRe += b.re;
        allIm += b.im;
      }
      if (std::abs(p - best) > best * 0.12)
        continue;
      re += b.re;
      im += b.im;
      mass += b.sum;
    }
    // Sub-hop period correction is safe only for two nearby clocks.
    double period = best;
    if (s.prev > 0. && std::abs(s.prev - best) < .12 * best && t - s.issued < 1.4 * best &&
        std::abs(s.span - best) < .12 * best)
      period += .18 * (s.span - period);
    s.period = std::clamp(period, minimum, maximum);
    const double mix = t < 150 ? .45 : 0.;
    const double phase = -rd6_math::atan2(im + mix * (allIm - im), re + mix * (allRe - re)) *
                             s.period / (2 * dsp::kPi) -
                         .35;
    const auto &q = local.row[best].s;
    s.nearest = std::remainder(-q.age, double(best));
    const double role = std::clamp((mass / s.norm - .10) * 3., 0., 1.);
    const double diff = std::abs(std::remainder((phase - s.nearest) / best, 1.));
    if (t - s.issued < s.period + 1 && std::abs(s.period - s.prev) < .12 * s.period && t >= best) {
      double gap = std::abs(std::remainder((t + s.nearest + 0.28 - s.issued) / best, 1.));
      int center = int(std::nearbyint(t + 0.28 - s.issued));
      if (gap > .24 && center >= 4 && center <= best) {
        int age = 0;
        float rating = 0;
        for (int d = center - 3; d <= std::min(best, center + 3); ++d) {
          auto score = local.s.alpha[(t + 1 - d) % PeriodEvidence::ring][best];
          if (score > rating) {
            age = d;
            rating = score;
          }
        }
        if (rating > q.support * (1. - 0.14))
          s.nearest = best - age;
      }
    }
    if (std::abs(s.nearest) < 11) {
      double sum = 0, shift = 0;
      for (int p = low; p <= high; ++p) {
        auto &u = local.row[p].s;
        double w = u.raw - .8 * q.raw;
        if (w <= 0)
          continue;
        double rel = p - u.age - s.nearest;
        if (std::abs(rel) > 6)
          continue;
        sum += w;
        shift += w * rel;
      }
      if (sum > 0)
        s.nearest += shift / sum;
    }
    if (t < 215) {
      s.nearest = phase;
    } else {
      // Distinguish a likely period (posterior mass) from a localized
      // phase at that period (length of the mean resultant).
      const double trust = std::sqrt(re * re + im * im) / std::max(mass, 1.e-8);
      const double certainty = std::clamp((mass / s.norm - .05) * 2., 0., 1.);
      if (role > 0. && std::abs(s.nearest - phase) < .15 * best)
        s.nearest += .1 * role * (phase - s.nearest);
      if (role > .35 && diff > .16)
        s.nearest = phase;
      if (diff <= .16 && std::abs(phase - s.nearest) < .18 * best)
        s.nearest += .45 * certainty * trust * (phase - s.nearest);
      // Correct the phase bias associated with broad, low activation
      // peaks versus sharp pulses. No extra audio frames are consumed.
      const double strength = std::clamp((local.s.peak - .25) * 2.5, 0., 1.);
      s.nearest += 1.5 * (strength - .5);
    }
    s.nearest += .28;
    s.score = std::sqrt(re * re + im * im) / s.norm;
    s.periodSupport = s.heard ? s.strength : std::min(s.strength, 1.35 * s.score);
    // The first tempo can be credible even when different phases
    // compete. Combine phase concentration and neighboring tempo bins.
    if (!quiet && t < 240) {
      const int k = local.row[best].cls;
      const auto &bins = local.s.tempo;
      const double vote = bins[k] + bins[k - 1] + bins[k + 1];
      const double opinion = 1.5 * s.score + .75 * vote;
      // Preserve the order of the confidence update used during replay.
      const double credibility = std::min(1., std::max(s.periodSupport, opinion));
      s.periodSupport += credibility - s.periodSupport;
    }
    s.grid[t & 255] = {s.period, s.nearest, .5 + s.score};
    clock.follow(double(t), s.period, s.nearest, s.score);
  }
  // Forward events consume only the current estimate. Their timestamp can
  // lead the decision clock, but never exceed its configured horizon.
  struct PulseOffset {
    double offset, contrast;
  };
  template <unsigned N>
  static PulseOffset locate(const float (&a)[N], double when, bool square) noexcept {
    const auto k = static_cast<std::int64_t>(std::nearbyint(when));
    double low = a[k & (N - 1)], high = low, total = 0;
    for (int i = -5; i <= 5; ++i) {
      const double sample = a[(k + i) & (N - 1)];
      low = std::min(low, sample);
      high = std::max(high, sample);
      total += sample;
    }
    double sum = 0, moment = 0;
    for (int i = -5; i <= 5; ++i) {
      const double y = a[(k + i) & (N - 1)] - low;
      const double weight = square ? y * y : y;
      sum += weight;
      moment += (k + i - when) * weight;
    }
    return {moment / std::max(sum, 1.e-12),
            std::clamp(.5 * (high - low) / (total / 11 + 1.e-6), 0., 1.)};
  }
  double renderTime(double at, double lead, double forecast) noexcept {
    // Score the position of the previous actual forecast, whose full onset
    // window is now observable. Compare it to a forecast made 12 ticks back.
    double change = 0.;
    const double p = s.period, diff = p - (at - s.issued);
    if (shown() && s.issuedCount >= 2 && forecast > 4. && lead >= 3.5 && tick_ - 1 >= p + 8 &&
        std::abs(diff) < .14 * p && std::abs(p - s.prev) < .12 * p) {
      const double previous = locate(local.s.act, s.issued, true).offset + diff + .28;
      const double predicted = locate(s.prediction, at - 12, false).offset + .08;
      // Use the half-beat attack only as a local timing observation.
      // Subtract the typical timing of the three preceding subdivisions.
      auto half = [&](int j) {
        const double pos = at - (j + .5) * p;
        return pos < 5. ? PulseOffset{} : locate(s.bass, pos, false);
      };
      const auto recent = half(0);
      double sum = 0., moment = 0.;
      for (int j = 1; j <= 3; ++j) {
        const auto q = half(j);
        sum += q.contrast;
        moment += q.offset * q.contrast;
      }
      const double onset = recent.contrast * (recent.offset + .15 - moment / std::max(1.e-8, sum));
      const double desired = .9 * (.375 * (previous + predicted) + .25 * onset);
      // Leave room for the very next legal announcement and never move
      // the nominal internal period, decision or history clock.
      const double room = std::ceil(lead + minimum - forecast) + forecast - minimum - lead;
      change = std::min({std::clamp(desired, std::max(-1.2, 2.50 - lead), 1.2), forecast - lead,
                         std::max(0., room)});
    }
    // A detected pulse can overtake the 12-tick forecast. Require
    // stronger evidence once the initial period has settled.
    if (shown() && lead > 2.50) {
      const auto center = static_cast<std::int64_t>(std::nearbyint(at - 12));
      float peak = 0;
      for (int i = -5; i <= 5; ++i)
        peak = std::max(peak, s.prediction[(center + i) & 31]);
      const float threshold = tick_ - 1 < 215 ? .5f : 1.5f;
      if (local.s.act[(tick_ - 1) & 1023] > threshold * peak)
        change = 2.50 - lead;
    }
    ++s.issuedCount;
    s.published = std::max(at + change, s.published + minimum);
    return s.published;
  }
  OpeningListener::Result predict(bool quiet) noexcept {
    auto t = tick_ - 1;
    double lead = s.nearest;
    if (quiet)
      return {};
    const double forecast =
        t - s.quiet <= 2 * s.period ? std::min(kForecastLead, 3.59375) : kForecastLead;
    if (local.s.weak && t >= 175.0 && s.score < 0.55) {
      double a = local.s.act[t & 1023], prev = local.s.act[(t - 1) & 1023];
      if (a <= .025 || a <= prev || a + .35 * (a - prev) <= .75 * local.s.scale ||
          t - s.issued < minimum)
        return {};
      lead = 1.65;
    } else if (lead > forecast || lead < -1.0)
      return {};
    if (!s.visible && lead > 0)
      return {};
    double at = t + lead;
    if (at - s.issued < minimum)
      return {};
    if (at - s.issued < 0.63 * s.period && at - s.issued < 0.63 * s.prev &&
        std::abs(s.span - s.prev) < .16 * s.prev)
      return {};
    const double published = renderTime(at, lead, forecast);
    s.span = at - s.issued;
    s.issued = at;
    s.prev = s.period;
    if (shown())
      s.heard = true;
    return {published, s.period, s.periodSupport, shown()};
  }
  double refine(double at, double period, bool preview) const noexcept {
    // Use estimates near the beat to constrain a projection from the later
    // block edge. The newest estimate consumed here is at the decision tick.
    const auto middle = std::int64_t(std::nearbyint(at));
    double mass = 0, offset = 0;
    for (int j = -16; j <= 54; j += 4) {
      const auto tick = middle + j;
      if (tick < 0 || tick >= tick_ || tick < tick_ - 256)
        continue;
      const auto &f = s.grid[tick & 255];
      if (std::abs(f.p - period) > .15 * period)
        continue;
      const double error = std::remainder((tick - at) + f.phase, f.p);
      if (std::abs(error) > .18 * period)
        continue;
      mass += f.weight;
      offset += error * f.weight;
    }
    if (mass > 0)
      at += .28 * offset / mass;
    // Center the local activation with a broader support window. A strong
    // nearby peak can correct a timing slip without following distant noise.
    const auto pos = std::int64_t(std::nearbyint(at));
    double sum = 0, shift = 0;
    for (int d = -8; d <= 8; ++d) {
      const auto i = pos + d;
      if (i < 0 || i >= tick_)
        continue;
      const double a = local.s.act[i & 1023], square = a * a, phase = i - at;
      const double w = square * (square + (preview ? 1. : 0.)) * (1. - .065 * std::abs(d)) /
                       (1. + .05 * phase * phase);
      sum += w;
      shift += w * phase;
    }
    if (preview)
      return at - .25 + 0.56 * shift / (sum + .0001);
    return at + .04 + .74 * shift / (sum + .0001);
  }
  // Reproject the same estimates onto the uncommitted region. A committed
  // event can anchor the phase but is never edited by a later observation.
  template <class Add> void path(Add add, bool preview = false) const noexcept {
    const auto t = tick_ - 1;
    if (t < s.committed || s.period == 0)
      return;
    // Preview hysteresis is independent from fixed-lag selection.
    double p = preview ? clock.period : s.period;
    // Wait for a committed anchor and a localized phase before using the
    // recent distribution to challenge the instantaneous winner.
    if (!preview && t >= 80 && s.cursor >= 0. && s.score >= .30) {
      double nearby = 0, slower = 0, faster = 0, sum = 0, ls = 0, fs = 0;
      for (int i = 0; i <= 68; i += 4) {
        const auto &f = s.grid[(t - i) & 255];
        if (std::abs(f.p - p) < .11 * p) {
          nearby += f.weight;
          sum += f.p * f.weight;
        }
        if (std::abs(f.p - 2. * p) < .22 * p) {
          slower += f.weight;
          ls += f.p * f.weight;
        }
        if (std::abs(f.p - .5 * p) < .055 * p) {
          faster += f.weight;
          fs += f.p * f.weight;
        }
      }
      if (slower > 1.6 * nearby && slower > faster && slower > 7.)
        p = ls / slower;
      else if (faster > 1.6 * nearby && faster > 7.)
        p = fs / faster;
      else if (nearby > 0)
        p = .65 * p + .35 * sum / nearby;
    }
    double at = preview ? clock.at : t + s.nearest;
    if (!preview && std::abs(s.period - p) > .12 * p) {
      for (int i = 0; i <= 68; i += 4) {
        const auto &f = s.grid[(t - i) & 255];
        if (std::abs(f.p - p) < .09 * p) {
          at = t - i + f.phase;
          break;
        }
      }
    }
    at -= std::nearbyint((at - s.committed) / p) * p;
    {
      double shift = 0, sum = 0;
      for (int i = 0; i <= std::min<std::int64_t>(t, 160); i += 4) {
        const auto &f = s.grid[(t - i) & 255];
        if (std::abs(f.p - p) > .1 * p)
          continue;
        double d = std::remainder((t - i - at) + f.phase, f.p);
        if (std::abs(d) > .22 * p)
          continue;
        shift += f.weight * d;
        sum += f.weight;
      }
      if (sum > 0)
        at += .8 * shift / sum;
      if (s.cursor >= 0) {
        const double keep = std::remainder(s.cursor - at, p);
        if (std::abs(keep) < .14 * p)
          at += .23 * keep;
      }
    }
    // The provisional display tolerates more local compression than
    // immutable beat placement at the boundary of each projection.
    const double minStep = std::max(double(low), (preview ? 0.65 : .75) * p);
    double tail = s.cursor;
    for (; at < t + 6; at += p) {
      double beat = refine(at, p, preview);
      if (beat < s.committed - .5 && beat > s.committed - .5 - .22 * p)
        beat = double(s.committed);
      if (beat - tail > 1.6 * p && beat - tail < 2.4 * p && tail + p >= s.committed &&
          tail + p <= t && tail >= 0) {
        tail += p;
        add(tail);
      }
      if (beat < s.cursor + minStep && beat > s.cursor + .55 * p)
        beat = s.cursor + minStep;
      if (beat < s.committed - .5 || beat > t || beat - tail < minStep)
        continue;
      add(beat);
      tail = beat;
    }
  }
  // Measure the width of the detected pulse and the physical transient
  // independently. A diffuse accent is centered later than a sharp attack.
  double position(double at) const noexcept {
    const auto center = std::int64_t(std::nearbyint(at));
    double mass = 0., peak = 0., flux = 0., highFlux = 0.;
    for (int d = -8; d <= 8; ++d) {
      const auto t = center + d;
      if (t < 0 || t >= tick_)
        continue;
      const double x = local.s.act[t & 1023];
      const double y = local.s.broadband[t & 1023];
      peak = std::max(peak, x);
      mass += x;
      highFlux = std::max(highFlux, y);
      flux += y;
    }
    const auto ramp = [](double x) { return std::clamp(x, 0., 1.); };
    const double confidence = ramp((peak - 0.36) * 4.);
    const double width = ramp((mass / (.001 + peak) - 2.65) * 1.5);
    const double texture = ramp((flux / (.0002 + highFlux) - 3.0) * .5);
    const double correction = -0.3 + 0.6 * confidence * width * texture;
    // When interval and measured period agree, a small phase correction
    // reduces the effect of within-pulse jitter. At changes let the current
    // pulse determine the position without a pull from the previous cycle.
    const double observed = at + correction;
    const double residual = s.period - (observed - s.previousTime);
    const double pull =
        std::abs(residual) < .22 * s.period ? .16 * std::clamp(residual, -2.5, 2.5) : 0.;
    const double modified = std::min(observed + pull, double(tick_ - 1));
    return at < 1. ? at : std::max(1., modified);
  }
  void advance(bool flush) noexcept {
    if (tick_ <= s.committed || (!flush && (tick_ < kLag + kBlock || tick_ % kBlock)))
      return;
    auto end = flush ? tick_ : tick_ - kLag;
    double tail = s.cursor;
    path([&](double at) {
      if (at >= end - .5 || at <= tail)
        return;
      s.previousTime = position(at);
      if (sink.analysis)
        sink.analysis(sink.context, {s.previousTime, s.period, tick_ - 1, true});
      tail = at;
    });
    s.cursor = tail;
    s.committed = end;
  }

public:
  BeatTimeline::Observation push(float activation, const float *tempo, bool quiet, const float *ctx,
                                 float future) noexcept {
    // Keep saturated float32 sigmoid outputs strictly inside (0,1) so the
    // posterior retains nonzero finite mass, even through long silent runs.
    const float a = std::clamp(activation, 0x1p-126f, 0x1.fffffep-1f);
    s.prediction[tick_ & 31] = future;
    s.bass[tick_ & 511] = ctx[0];
    update(a, tempo, quiet, ctx);
    gate.accept(tick_ - 1, ctx, a, s.period, quiet);
    const auto candidate = predict(quiet);
    const OpeningListener::Result output = opening.listen(
        double(tick_ - 1), a, tempo, ctx, quiet, gate.allow, s.prediction[(tick_ - 13) & 31],
        minimum, maximum, candidate, s.period, s.nearest, s.score);
    if (output) {
      s.periodSupport = output.support;
      const double pulse = announced.choose(*this, output.at, output.period);
      if (sink.forward)
        sink.forward(sink.context, {output.at - 1.25, pulse, tick_ - 1, output.show});
    }
    advance(false);
    const auto t = tick_ - 1;
    return {s.period,     s.nearest,     s.score,
            clock.period, clock.at - t,  a,
            future,       local.s.scale, local.s.broadband[t & 1023],
            output.at,    output.show};
  }
  Preview preview() const noexcept {
    Preview result;
    result.period = clock.period;
    path(
        [&](double at) {
          if (result.count < result.beats.size())
            result.beats[result.count++] = {at, clock.period, tick_ - 1, true};
        },
        true);
    return result;
  }
  void tempogram(float *out, float &bpm) const noexcept {
    std::fill_n(out, 192, 0.f);
    for (int p = low; p <= high; ++p) {
      const double bin = 48. * dsp::portableLog2(5625. / (30. * p)) - .5;
      const int j = int(bin);
      const float fraction = float(bin - j);
      out[j] += float(row[p].sum) * (1.f - fraction);
      out[j + 1] += float(row[p].sum) * fraction;
    }
    float peak = *std::max_element(out, out + 192);
    if (peak > 0)
      for (int j = 0; j < 192; ++j)
        out[j] /= peak;
    bpm = s.period > 0 ? float(5625. / s.period) : 0;
  }
  std::int64_t ticks() const noexcept { return tick_; }
  double period() const noexcept { return s.period; }
  double evidence() const noexcept { return s.evidence; }
  double shortEvidence() const noexcept { return s.tone; }
  double confidence() const noexcept { return s.periodSupport; }
  double displayStrength() const noexcept { return s.strength; }
  bool shown() const noexcept { return s.visible && gate.allow; }
  std::int64_t committed() const noexcept { return s.committed; }
  void flush() noexcept { advance(true); }
};
} // namespace effetune::plugins::analyzer::rhythm_a3
