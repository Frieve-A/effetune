#pragma once
#include "../../analyzer/note_spectrogram/spectral_analysis.h"
#include "movement.h"
#include "pffft.h"
#include "settings.h"
#include <memory>
#include <span>
namespace effetune::plugins::modulation::pitch_correction {
constexpr int kMeasure = 2 * kStep;
struct Peak {
  float hz, power;
};
template <int N> struct Analysis {
  std::unique_ptr<PFFFT_Setup, decltype(&pffft_destroy_setup)> setup{pffft_new_setup(N, PFFFT_REAL),
                                                                     pffft_destroy_setup};
  alignas(16) std::array<float, N> time, work, prior{}, spectrum{}, window;
  std::array<Peak, N / 2> peaks;
  std::array<float, N / 2> power;
  int count = 0;
  Analysis() {
    for (int i = 0; i < N; ++i)
      window[i] = .5f - .5f * std::cos(kTau * i / N);
  }
  template <class Ring> void run(const Ring &ring, unsigned center, float rate) noexcept {
    for (int i = 0; i < N; i++)
      time[i] = window[i] * ring[(center + i - N / 2) % ring.size()];
    pffft_transform_ordered(setup.get(), time.data(), spectrum.data(), work.data(), PFFFT_FORWARD);
    float maxPower = 0;
    for (int b = 1; b < N / 2; ++b) {
      float x = spectrum[2 * b], y = spectrum[2 * b + 1];
      power[b] = x * x + y * y;
      maxPower = std::max(maxPower, power[b]);
    }
    count = 0;
    power[0] = 0;
    for (int b = 2; b < N / 2 - 1; b++) {
      if (power[b] < maxPower * 1.e-5f || power[b] < 1.e-10f || power[b] < power[b - 1] ||
          power[b] <= power[b + 1])
        continue;
      float x = spectrum[2 * b], y = spectrum[2 * b + 1], u = prior[2 * b], v = prior[2 * b + 1];
      float cycles = std::atan2(y * u - x * v, x * u + y * v) / kTau;
      cycles += std::round(float(b * kMeasure) / N - cycles);
      peaks[count++] = {cycles * rate / kMeasure, power[b]};
    }
    prior = spectrum;
  }
  Peak *find(float hz, float width) noexcept {
    auto *p = std::lower_bound(peaks.data(), peaks.data() + count, hz - width,
                               [](const Peak &p, float x) { return p.hz < x; });
    Peak *best = nullptr;
    for (; p < peaks.data() + count && p->hz < hz + width; ++p)
      if (!best || std::abs(p->hz - hz) < std::abs(best->hz - hz))
        best = p;
    return best;
  }
};
struct Point {
  float hz = 0, b = 0;
  int id = 0;
};
struct Track {
  Point point;
  float anchor = 0, velocity = 0, weight = 0, slope = 0, support = 0;
  int missing = 0;
  std::array<Point, 32> history{};
  int target = -1, rendered = 0, key = 255, scale = -1;
  float reference = 0;
  std::array<float, 128> cost{};
  float filtered = 0, previous = 0;
  Curve correction{};
};
class Tracker {
  float rate_;
  analyzer::RetuneSpectralAnalysis ns_;
  Analysis<2048> short_;
  Analysis<4096> long_;
  std::array<float, 8192> ring_{};
  std::array<float, 88> activity_{}, cents_{}, odds_{};
  std::span<Track> tracks_;
  std::array<std::array<float, 88>, 32> notes_{};
  std::uint64_t tick_ = 0;
  unsigned index_ = 0;
  int nextId_ = 0;
  bool automatic_ = false;

  static float read(const std::uint8_t *p) noexcept {
    float value;
    std::memcpy(&value, p, 4);
    return value;
  }
  void record(const std::uint8_t *data) noexcept {
    for (int i = 0; i < 88; i++) {
      float p = 0;
      for (int j = 0; j < 5; j++)
        p = std::max(p, read(data + analyzer::kIntermediateOffset + 4 + 4 * (5 * i + j)));
      activity_[i] = p;
      cents_[i] = read(data + analyzer::kPitchCentsOffset + 4 * i);
      // Two-state max-product recursion in odds form.
      odds_[i] = std::clamp(odds_[i], .016f, 62.6f) * p / (1.001f - p);
    }
  }
  void update() noexcept {
    const unsigned center = static_cast<unsigned>(tick_) - 4096 + kStep;
    notes_[index_ % 32] = activity_;
    short_.run(ring_, center, rate_);
    bool bass = false;
    for (int i = 0; i < 26; i++)
      bass |= odds_[i] > 1;
    for (auto &t : tracks_)
      bass |= t.point.id && t.point.hz < 100;
    if (bass)
      long_.run(ring_, center, rate_);
    std::array<float, 88> births{};
    for (int i = 0; i < 88; i++) {
      if (odds_[i] <= 1 || activity_[i] < .5f)
        continue;
      float f = 27.5f * std::exp2((i + cents_[i] * .01f) / 12);
      bool used = false;
      for (auto &t : tracks_)
        if (t.point.id &&
            (std::abs(t.point.hz - f) < .055f * f || std::abs(t.anchor - f) < .05f * f))
          used = true;
      if (!used) {
        float support = 0;
        for (int k = 1; k <= 5; k++) {
          auto peak =
              f < 100 ? long_.find(k * f, .035f * k * f) : short_.find(k * f, .035f * k * f);
          if (peak)
            support += 1.f / k;
        }
        births[i] = activity_[i] * support;
      }
    }
    for (auto &t : tracks_) {
      if (t.point.id)
        continue;
      int i = int(std::max_element(births.begin(), births.end()) - births.begin());
      if (!births[i])
        break;
      births[i] = 0;
      float f = 27.5f * std::exp2((i + cents_[i] * .01f) / 12);
      t.anchor = f;
      t.point = {f, 0, ++nextId_};
      t.velocity = t.slope = t.weight = 0;
      t.missing = 0;
    }
    for (auto &t : tracks_) {
      if (t.point.id) {
        if (t.point.hz < 100 && bass)
          measure(t, long_);
        else
          measure(t, short_);
      }
      t.history[index_ % 32] = t.point;
    }
    index_++;
  }
  template <int N> void measure(Track &t, Analysis<N> &analysis) noexcept {
    auto &p = t.point;
    float predicted = p.hz + t.velocity;
    int row = std::clamp(int(std::round(12 * std::log2(predicted / 27.5f))), 0, 87);
    t.support = activity_[row];
    for (int j = std::max(row - 1, 0); j <= std::min(row + 1, 87); j++) {
      float observed = 27.5f * std::exp2((j + cents_[j] * .01f) / 12);
      if (std::abs(predicted - observed) < .05f * observed && activity_[j] >= t.support) {
        t.support = activity_[j];
        if (t.support > .5f)
          t.anchor = observed;
      }
    }
    // Weighted regression of squared, octave-normalized partial frequencies.
    double w = 0, x = 0, y = 0, xx = 0, xy = 0;
    for (int h = 1; h <= 16; h++) {
      const float expected = predicted * h * std::sqrt(1 + p.b * h * h);
      if (expected > 12000)
        break;
      auto *peak = analysis.find(
          expected, std::min(.42f * predicted,
                             std::max(rate_ / N * .6f, expected * (t.weight ? .019f : .045f))));
      if (!peak)
        continue;
      bool overlap = false;
      for (auto &other : tracks_) {
        if (&other == &t || !other.point.id)
          continue;
        float k = std::round(peak->hz / other.point.hz);
        float d = std::abs(other.point.hz * k * std::sqrt(1 + other.point.b * k * k) - peak->hz);
        if (k >= 1 && d < rate_ / N && d < std::abs(expected - peak->hz)) {
          overlap = true;
          break;
        }
      }
      if (overlap)
        continue;
      float z = peak->hz / h;
      double a = h * h, b = z * z, q = peak->power * h;
      w += q;
      x += q * a;
      y += q * b;
      xx += q * a * a;
      xy += q * a * b;
    }
    if ((w == 0 || t.support < .3f) && ++t.missing >= 9) {
      p = {};
      return;
    }
    if (!w)
      return;
    if (t.support >= .3f)
      t.missing = 0;
    auto variance = xx - x * x / w;
    if (variance > 0) {
      t.slope += float((xy - x * y / w) / (predicted * predicted));
      t.weight += float(variance);
      p.b = std::clamp(t.slope / (t.weight + 50000), 0.f, .002f);
    }
    float measured = static_cast<float>(std::sqrt(y / (w + p.b * x)));
    float gain = t.weight > 0 ? .82f : 1;
    float residual = measured - predicted;
    p.hz = std::clamp(predicted + gain * residual, t.anchor * .947f, t.anchor * 1.056f);
    t.velocity = std::clamp(.75f * t.velocity + .32f * residual, -p.hz * .028f, p.hz * .028f);
  }

  int targetNote(Track &t, const Voice &voice, int age, bool fresh) const noexcept {
    constexpr int masks[] = {0xfff, 0xfff, 0xab5, 0x6ad, 0x5ab, 0xad5,
                             0x6b5, 0x5ad, 0x56b, 0x9ad, 0xaad};
    const bool automatic = settings.scale == 1;
    if (fresh || t.scale != settings.scale || (!automatic && t.key != settings.key) ||
        t.reference != settings.reference) {
      t.cost.fill(0);
      t.key = automatic ? key() : settings.key;
      t.scale = settings.scale;
      t.reference = settings.reference;
    }
    const auto frame = index_ - 1 - age;
    const int analyzerOffset = settings.analyzerOffset();
    // With a uniform switch cost the predecessor is either the same note or
    // the previous minimum. One forward row persists, future rows are folded
    // backwards over the available five hops of lookahead.
    constexpr float switchCost = 4;
    using Costs = std::array<float, 128>;
    Costs future{};
    const auto step = [&](Costs &cost, int hop) {
      const auto row = (frame + hop * kHop / kMeasure) % 32;
      const float observed = 69 + 12 * std::log2(t.history[row].hz / settings.reference);
      const int scale = automatic ? (t.key >= 24 ? 0 : t.key >= 12 ? 7 : 2) : t.scale;
      float minimum = 1000;
      const int nearest = static_cast<int>(observed);
      for (int n = nearest - 4; n <= nearest + 4; ++n) {
        const float distance = n - observed;
        const int midi = n + analyzerOffset;
        const float activity = midi >= 21 && midi <= 108 ? notes_[row][midi - 21] : 0;
        if (scale && !(masks[scale] & (1 << ((n + 24 - t.key) % 12))))
          cost[n] = 1000;
        else
          cost[n] += distance * distance - .25f * activity;
        minimum = std::min(minimum, cost[n]);
      }
      for (int n = 0; n < 128; ++n)
        cost[n] = std::abs(n - nearest) > 4
                      ? (hop ? switchCost : 1000.f)
                      : std::min(hop ? switchCost : 1000.f, cost[n] - minimum);
    };
    for (int hop = 5; hop > 0; --hop) {
      if (t.history[(frame + hop * kHop / kMeasure) % 32].id == voice.id)
        step(future, hop);
    }
    step(t.cost, 0);
    float best = 1000;
    int target = 0;
    for (int n = 0; n < 128; ++n) {
      float score = t.cost[n] + future[n];
      if (score < best) {
        best = score;
        target = n;
      }
    }
    if (automatic && t.target >= 0 && target != t.target && t.key != key()) {
      t.key = key();
      t.cost.fill(0);
      step(t.cost, 0);
      target = static_cast<int>(std::min_element(t.cost.begin(), t.cost.end()) - t.cost.begin());
    }
    for (auto &cost : t.cost)
      cost = std::min(cost, switchCost);
    return target;
  }
  void trajectory(Voice &v, Track &t, int age, float alpha, float slope) noexcept {
    auto sample = [&](int j) { return t.history[(index_ - 1 - age + j / 2) % 32]; };
    Point center = sample(0);
    v.id = center.id;
    if (!v.id)
      return;
    v.b = center.b;
    auto hz = [&](int j) {
      auto p = sample(j);
      return p.id == v.id ? p.hz : center.hz;
    };
    for (int j = -kHalf; j <= kHalf; j += 2) {
      float a = hz(j);
      if (j > -kHalf && j < kHalf)
        a = .2f * (hz(j - 2) + hz(j + 2)) + .6f * a;
      v.f[j + kHalf] = a;
      if (j > -kHalf)
        v.f[j + kHalf - 1] = .5f * (a + v.f[j + kHalf - 2]);
    }
    const bool fresh = t.rendered != v.id;
    t.rendered = v.id;
    float average = 0;
    int count = 0;
    for (int j = -38; j <= kHalf; j += 2) {
      auto p = sample(j);
      if (p.id == v.id) {
        average += p.hz;
        ++count;
      }
    }
    float mean = 69 + 12 * std::log2(average / count / settings.reference);
    int target = targetNote(t, v, age, fresh);
    if (fresh)
      t.filtered = t.previous = target - mean;
    std::copy(t.correction.begin() + kHop / kStep, t.correction.end(), t.correction.begin());
    float filtered = t.filtered, previous = t.previous;
    for (int j = fresh ? 0 : kHalf - kHop / kStep + 1; j <= 2 * kHalf; j++) {
      const auto distance = target - 69 - 12 * std::log2(v.f[j] / settings.reference);
      filtered = distance + (filtered - previous) * alpha - (distance - previous) * slope;
      previous = distance;
      // A one-ulp difference in the pitch ratio accumulates as phase drift.
      // Round only after converting the ratio to a frequency shift.
      const double octaves = settings.amount * filtered / 12.0;
      t.correction[j] = static_cast<float>(v.f[j] * (std::exp2(octaves) - 1));
      if (j == kHalf) {
        t.filtered = filtered;
        t.previous = previous;
        t.target = target;
      }
    }
    v.delta = t.correction;
  }

public:
  Settings settings;
  explicit Tracker(float rate) : rate_(rate) {
    ns_.configure(21, 108, false);
    ns_.prepare({rate, 1u, 16u});
  }
  bool ready() const noexcept { return ns_.ready() && short_.setup && long_.setup; }
  int key() const noexcept { return automatic_ ? settings.autoKey(ns_.currentKey()) : 255; }
  void setTracks(std::span<Track> tracks) noexcept { tracks_ = tracks; }
  void reset(bool boundary = false) noexcept {
    if (!boundary)
      tick_ = 0;
    index_ = 0;
    odds_.fill(0);
    activity_.fill(0);
    std::fill(tracks_.begin(), tracks_.end(), Track{});
    ring_.fill(0);
    short_.prior.fill(0);
    long_.prior.fill(0);
    ns_.reset(1);
  }
  void push(float value) noexcept {
    ring_[tick_ % ring_.size()] = value;
    ++tick_;
    if (tick_ % 16)
      return;
    if (automatic_ != (settings.scale == 1)) {
      automatic_ = !automatic_;
      ns_.configure(21, 108, automatic_);
      if (automatic_)
        ns_.restartChordKey();
    }
    ns_.process(ring_.data() + (tick_ - 16) % ring_.size(), 1, 16, {(tick_ - 16) / double(rate_)});
    auto bytes = ns_.takeRetuneRecord();
    if (!bytes.empty())
      record(bytes.data());
    if (tick_ % kMeasure == 0)
      update();
  }
  bool render(Voices &voices, std::int64_t position) noexcept {
    int age =
        static_cast<int>((tick_ - tick_ % kMeasure - 4096 - position + kMeasure / 2) / kMeasure);
    const float tau = rate_ * settings.speed / (1000 * kStep);
    float alpha = tau > 0 ? std::exp(-1 / tau) : 0;
    float slope = tau * (1 - alpha);
    bool active = false;
    for (std::size_t i = 0; i < tracks_.size(); i++) {
      auto &v = voices[i];
      trajectory(v, tracks_[i], age, alpha, slope);
      // Zero instantaneous shift still carries the phase accumulated so far.
      active |= v.id != 0;
    }
    return active && settings.amount > 0;
  }
};
} // namespace effetune::plugins::modulation::pitch_correction
