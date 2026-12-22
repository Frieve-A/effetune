#pragma once
#include "rd6_period.h"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <span>

namespace effetune::plugins::analyzer::rhythm_a3 {
// Match observations to the current grid without renumbering surviving beats.
// All positions are in hops relative to the current recording/range epoch.
class BeatTimeline {
public:
  static constexpr unsigned kCapacity = 12;
  struct Observation {
    double period, offset, strength, phaseLock, phaseTime;
    double activation, future, level, flux, carried;
    bool carries;
  };

  // Position and identity are independent. Internal proposals are not published.
  struct Beat {
    double at, period;
    std::uint32_t id;
    double phase;
    double doubt = 0., proposed = 0., balance = 0.;
    std::int64_t check = 0;
    int stage = 0;
  };
  std::span<const Beat> latest() const noexcept { return {list.a, list.n}; }

private:
  struct Window {
    unsigned n = 0;
    Beat a[kCapacity]{};
  };

  struct Signal {
    double a, predicted, level, flux, p, phase, weight;
  } x[256]{};
  Window list{};
  std::int64_t t = -1, audible = -1;
  std::uint32_t id = 0;
  double frontier = -1., last = -1.e4;
  static double wrap(double gap, double period) noexcept {
    return gap - std::nearbyint(gap / period) * period;
  }
  static double clip(double x) noexcept { return std::clamp(x, 0., 1.); }

  // Use only the preceding two pulse neighborhoods. Their widths measure
  // temporal uncertainty and the difference of centers indicates drift.
  double adjustForecast(const Observation &z, double estimate) const noexcept {
    const double interval = z.period;
    if (estimate < interval + 7.)
      return estimate;
    struct ShapeEstimate {
      double width, mean;
    };
    const auto shape = [&](double center) {
      const auto b = std::int64_t(std::nearbyint(center));
      double total = 1.e-10, first = 0., second = 0.;
      for (auto k = b - 7; k <= b + 7; ++k) {
        const double val = x[k & 255].a;
        const double d = k - center;
        const double weight = val * val / (1. + .05 * d * d);
        total += weight;
        first += weight * d;
        second += weight * d * d;
      }
      const double mean = first / total;
      const double width = std::sqrt(std::max(0., second / total - mean * mean));
      return ShapeEstimate{std::clamp(2. * width - 2.1, -1., 1.), mean};
    };
    const auto current = shape(estimate - interval);
    const auto earlier = (estimate >= 2. * interval + 7. && 2. * interval <= 245.)
                             ? shape(estimate - 2. * interval)
                             : current;
    const double motion = std::clamp(current.mean - earlier.mean, -1., 1.);
    return estimate + .2 * (current.width + earlier.width) + .15 * motion;
  }

  // A strong new maximum can reveal that the original prediction was early.
  // Its final rising sample must already be present, as must the next sample.
  void crest(Beat &b, double previous, double next) const noexcept {
    const double age = t - b.at;
    if (b.stage != 0 || age > 9. || age < -5. || t < 5)
      return;
    const auto peak = t - 1;
    const double value = x[peak & 255].a, left = x[(peak - 1) & 255].a, right = x[t & 255].a;
    if (value < left || value < right)
      return;
    double total = 0., moment = 0., activation = 0., level = 0.;
    const auto first = std::max<std::int64_t>(0, std::int64_t(std::nearbyint(b.at)) - 7);
    for (auto i = first; i <= t; ++i) {
      const double d = i - b.at;
      if (std::abs(d) > 7.)
        continue;
      const auto &v = x[i & 255];
      const double w = v.a * v.a / (1. + .055 * d * d);
      total += w;
      moment += w * d;
      activation = std::max(activation, v.a);
      level += v.level;
    }
    if (activation / (.005 + level / std::max<std::int64_t>(1, t - first + 1)) < .32 ||
        value < .9 * activation || total < 1.e-7)
      return;
    const double sub = .5 * (right - left) / (1.e-6 + 2. * value - left - right);
    const double predicted = peak - b.at + sub;
    if (std::abs(predicted) > 7.)
      return;
    const double center = moment / total;
    const double delta =
        center + (predicted - center) + .24 + .65 * std::clamp(value * 3. - 1., -1., 1.);
    if (delta < 1.)
      return;
    const double observed = b.at + std::min(.8 * delta, 6.);
    if (observed <= frontier || observed - previous < 23.4375 || next - observed < 23.4375)
      return;
    b.at = observed;
    b.stage = 1;
  }

  // Wait for independent phase observations to confirm a less distinct shift.
  void endorse(const Observation &z, Beat &b, double previous, double next) const noexcept {
    const double age = t - b.at;
    if (b.stage > 0 || age < 7. || age > 175.)
      return;
    if (!b.stage) {
      const auto centerTick = std::int64_t(std::nearbyint(b.at));
      double mass = 1.e-10, sum = 0., variance = 0., peak = 0.;
      for (auto i = std::max<std::int64_t>(0, centerTick - 7); i <= centerTick + 7; ++i) {
        const double a = x[i & 255].a;
        const double d = i - b.at;
        const double w = a * a / (1. + .05 * d * d);
        mass += w;
        sum += w * d;
        variance += w * d * d;
        peak = std::max(peak, a);
      }
      const double mean = sum / mass;
      const double width = std::sqrt(std::max(0., variance / mass - mean * mean));
      const double quality = std::min(1., peak / (.5 * z.level + .04));
      const double center = mean + .04 + .25 * std::clamp(2. * width - 1.8, -1., 1.);
      const double move = .8 * std::clamp(center, -6., 6.) * quality;
      b.proposed = b.at + move;
      if (std::abs(move) < .6 || b.proposed - previous < 23.4375 || next - b.proposed < 23.4375) {
        b.stage = 1;
        return;
      }
      // Moving back can overtake an issued forecast; require independent
      // corroboration over a longer interval before making this revision.
      const double uncertainty = std::min(1., .3 * width + .7 * (1. - quality));
      b.balance = (move < 0. ? 60. : 10.) * (1. + uncertainty) / (1. + std::abs(move));
      b.stage = -1;
    }
    const double p = b.period;
    if (std::abs(z.period - p) > .14 * p)
      return;
    const double error = wrap(t + z.offset - b.at, z.period);
    if (std::abs(error) > .20 * p)
      return;
    const double other = wrap(t + z.phaseTime - b.at, z.phaseLock);
    const bool agree = std::abs(z.phaseLock - p) < .14 * p && std::abs(other) < .20 * p;
    const double phase = agree ? error + .15 * (other - error) : error;
    const double gap = b.proposed - b.at;
    const double support = ((gap > 0. ? phase : -phase) - .5 * std::abs(gap)) * 1.25;
    b.balance -= std::max(0., std::clamp(support, -1., 1.) + .08) * z.strength;
    if (b.balance > 0. || b.proposed <= frontier || b.proposed - previous < 23.4375 ||
        next - b.proposed < 23.4375)
      return;
    b.at = b.proposed;
    b.stage = 1;
  }

  // Search a variable-width interval centered on the projected phase.
  // Evidence beyond the current input is excluded, including at the stream end.
  struct Fit {
    double at, weak, width, strength;
  };
  Fit settle(double base, double p, double old) const noexcept {
    const auto anchor = std::int64_t(std::nearbyint(base));
    double mass = 0., peak = 0., sum = 0., shift = 0., amp = 0., flux = 0., level = 0.;
    const int radius = std::min(12, int(.31 * p));
    for (int j = -radius; j <= radius; ++j) {
      const auto i = anchor + j;
      if (i < 0 || i > t || t - i > 255)
        continue;
      const auto &v = x[i & 255];
      const double a = v.a * v.a, d = i - base;
      const double w = a * a * (1. - .52 * std::abs(j) / radius) / (1. + .05 * d * d);
      sum += w;
      shift += w * d;
      peak = std::max(v.a, peak);
      mass += v.a;
      amp = std::max(v.flux, amp);
      flux += v.flux;
      level += v.level;
    }
    const double confidence = clip((peak - .36) * 4.);
    const double width = clip((mass / (.001 + peak) - 2.65) * 1.5);
    const double texture = clip((flux / (.0002 + amp) - 3.) * .5);
    const double correction = -.30 + .60 * confidence * width * texture;
    const double gain = .90 - .20 * width;
    const double measurement = base + gain * shift / (sum + .0001) + .04 + correction;
    const double delta = old + p - measurement;
    const double pull = std::abs(delta) < .22 * p ? .16 * std::clamp(delta, -2.5, 2.5) : 0.;
    return {measurement + pull, 1. - clip(20. * peak / (level + .001)),
            clip((mass / (peak + .001) - 2.) / 4.), confidence};
  }

  struct Landmark {
    double center, strength;
  };
  Landmark sampleAt(double at, bool future = false) const noexcept {
    double total = 0., delta = 0., maximum = 0., energy = 0.;
    const auto center = std::int64_t(std::nearbyint(at));
    for (int j = -6; j <= 6; ++j) {
      const auto i = center + j;
      if (i < 0 || i > t || i <= t - 256)
        continue;
      const auto &v = x[i & 255];
      const double a = future ? v.predicted : v.a;
      const double d = i - at;
      const double w = a * a / (1. + .06 * d * d);
      total += w;
      delta += w * d;
      maximum = std::max(maximum, a);
      energy += v.level;
    }
    return {delta / (total + .000001), clip(12. * maximum / (energy + .001))};
  }

public:
  void update(const Observation &z, bool quiet) noexcept {
    ++t;
    if (!quiet)
      audible = t;
    x[t & 255] = {z.activation, z.future, z.level, z.flux, z.period, z.offset, .5 + z.strength};
    const double p = z.phaseLock;
    double grid = t + z.phaseTime;
    const double err = wrap(t + z.offset - grid, p);
    const bool pair = std::abs(p - z.period) < .12 * p;
    if (pair && std::abs(err) < .18 * p)
      grid += .85 * err;
    if (z.carries && z.carried >= 1. && list.n < kCapacity) {
      const double gap = z.carried - (list.n ? list.a[list.n - 1].at : last);
      if (gap >= 17.) {
        const double delta = wrap(grid - z.carried, p);
        const double phase = std::abs(delta) < .18 * p ? z.carried + delta : z.carried;
        list.a[list.n++] = {std::min(adjustForecast(z, z.carried), t + kForecastLead), p, ++id,
                            phase};
      }
    }
    // Ordered edit distance. Advance a trajectory without relabeling neighboring beats.
    const unsigned n = list.n;
    double g[kCapacity]{};
    unsigned m = 0;
    double u = grid - std::floor((grid - frontier) / p) * p;
    for (; u <= t + 7.; u += p)
      if (u > frontier && u >= 1. && m < kCapacity)
        g[m++] = u;
    double cost[kCapacity + 1][kCapacity + 1];
    unsigned char move[kCapacity + 1][kCapacity + 1];
    cost[0][0] = 0.;
    for (unsigned j = 1; j <= m; ++j) {
      cost[0][j] = double(j);
      move[0][j] = 2;
    }
    for (unsigned i = 1; i <= n; ++i) {
      cost[i][0] = double(i);
      move[i][0] = 1;
      const auto &a = list.a[i - 1];
      const double penalty = 1. / (.40 * std::min(a.period, p));
      for (unsigned j = 1; j <= m; ++j) {
        const double d = (g[j - 1] - a.phase) * penalty;
        double best = cost[i - 1][j - 1] + d * d;
        unsigned char action = 0;
        if (cost[i - 1][j] + 1. < best) {
          best = cost[i - 1][j] + 1.;
          action = 1;
        }
        if (cost[i][j - 1] + 1. < best) {
          best = cost[i][j - 1] + 1.;
          action = 2;
        }
        cost[i][j] = best;
        move[i][j] = action;
      }
    }
    unsigned match[kCapacity]{};
    bool occupied[kCapacity]{};
    for (unsigned i = n, j = m; i + j;) {
      const int action = move[i][j];
      if (!action) {
        occupied[j - 1] = true;
        match[--i] = j--;
      } else if (action == 1)
        --i;
      else
        --j;
    }

    Window next{};
    for (unsigned i = 0; i < n; ++i) {
      Beat b = list.a[i];
      const double age = t - b.phase;
      if (match[i]) {
        const double d = g[match[i] - 1] - b.phase;
        const double step = age < 5. ? .04 : (age < .5 * p ? .12 : .022);
        b.phase += step * d;
        b.period = p;
        b.doubt = std::max(0., b.doubt - 1.);
      } else {
        b.doubt += .5 + .5 * z.strength;
        if (b.doubt > .82 * p && age > .32 * p)
          continue;
      }
      const double prev = next.n ? next.a[next.n - 1].at : last;
      const double following = i + 1 == list.n ? 1.e10 : list.a[i + 1].at;
      crest(b, prev, following);
      endorse(z, b, prev, following);
      if (age > 4. && t >= b.check) {
        const auto fit = settle(b.phase, p, prev);
        const double rate = fit.at < b.at ? 4.8 : 1.;
        const double due = 4. + rate * .14 * p * (fit.width + .85 * fit.weak + .55);
        const double relax = clip(age / (p * 1.35));
        const double margin =
            1.7 * (1.25 - .3 * fit.strength) * (1. - .93 * clip((relax - .1) * 1.22));
        if (age > due && std::abs(fit.at - b.at) > margin && fit.at > frontier &&
            fit.at - prev > .50 * p && following - fit.at > .50 * p) {
          b.at = fit.at;
          b.stage = 1;
        }
        b.check = t + int(3. + .20 * p * relax);
      }
      next.a[next.n++] = b;
    }
    // Add a newly corroborated beat under a fresh ID. Require near-total
    // support or a strong pulse inside a pair separated by two periods.
    for (unsigned j = 0; j < m && next.n < kCapacity; ++j) {
      if (occupied[j])
        continue;
      const double at = g[j];
      if (at > audible && t > audible)
        continue;
      const double age = t - at;
      if (at - last < .55 * p)
        continue;
      unsigned i = 0;
      while (i < next.n && next.a[i].at < at)
        ++i;
      if ((i > 0 && at - next.a[i - 1].at < .55 * p) || (i < next.n && next.a[i].at - at < .55 * p))
        continue;
      double b;
      if (age < 0. && z.strength >= 1. && pair && std::abs(err) < .09 * p && t > 12) {
        b = at + .4 * sampleAt(at - 12., true).center;
        if (b > t + kForecastLead || b < 1.)
          continue;
      } else if (age > .28 * p) {
        const auto peak = sampleAt(at);
        double valid = 0., total = 0.;
        for (int k = 0; k <= 120 && k <= t; k += 8) {
          const auto &f = x[(t - k) & 255];
          const double agreement = clip(1. - std::abs(wrap(t - k + f.phase - at, f.p)) / (.21 * p));
          valid += f.weight * agreement;
          total += f.weight;
        }
        const double support = .4 * peak.strength + .6 * valid / total;
        if (support < 1. && (!i || i >= next.n || peak.strength < .8 ||
                             std::abs(next.a[i].at - next.a[i - 1].at - 2 * p) > .14 * p ||
                             std::abs(at - next.a[i - 1].at - p) > .13 * p || support < .90))
          continue;
        b = at - .12 + .90 * peak.center;
      } else
        continue;
      if ((i > 0 && b - next.a[i - 1].at < .50 * p) || (i < next.n && next.a[i].at - b < .50 * p))
        continue;
      if (b <= frontier || b - last < .50 * p)
        continue;
      for (unsigned k = next.n; k > i; --k)
        next.a[k] = next.a[k - 1];
      next.a[i] = {b, p, ++id, at};
      ++next.n;
    }
    list = next;
  }
  // A continuous stream freezes the prefix after 184 hops. On silence discard
  // unreached forecasts. At EOF the final window includes the forecast horizon.
  enum class Boundary { Running, Silence, End };
  template <class Emit> void retire(Boundary boundary, Emit emit) noexcept {
    const double limit = boundary == Boundary::Running   ? t - 184.
                         : boundary == Boundary::Silence ? double(t)
                                                         : t + 7.;
    if (limit <= frontier)
      return;
    unsigned n = 0;
    for (unsigned i = 0; i < list.n; ++i) {
      const auto a = list.a[i];
      if (a.at <= limit) {
        emit(a);
        last = a.at;
      } else
        list.a[n++] = a;
    }
    list.n = n;
    frontier = limit;
  }
};
} // namespace effetune::plugins::analyzer::rhythm_a3
