#pragma once

#include "../../analyzer/rhythm_analyzer/rhythm_analysis_view.h"
#include "../../others/sfz/midi_transport_map.h"
#include "effetune/dsp/denormal_noise.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <vector>

namespace effetune::plugins::modulation::swing {

using analyzer::rhythm_a3::BeatEvent;
using analyzer::rhythm_a3::Rd6Engine;
using others::sfz::MidiTransportMap;
using others::sfz::MidiTransportMapping;
struct Amounts {
  float quarter, eighth, sixteenth, phase = 0.f;

  float operator[](unsigned layer) const noexcept {
    return layer == 0 ? quarter : layer == 1 ? eighth : sixteenth;
  }

  // Express the shared beat offset in cycles, starting at the first editable boundary.
  double offset(unsigned cycles) const noexcept {
    const double position = phase * cycles / 100.;
    return position - std::floor(position);
  }
};

class Grid {
public:
  void reset(double sampleRate) noexcept {
    *this = Grid{};
    rate_ = sampleRate;
  }

  // Notifications arrive before advance() for their exact input sample. The
  // first accepted notification starts the next still-editable interval.
  void feed(const BeatEvent &event) noexcept {
    // Exactly .25 marks a disputed first proposal.
    if (!event.shown || event.period <= 0. ||
        (!count_ ? event.confidence <= .25f : event.confidence < .27f))
      return;
    const double p = event.period;
    double correction = 0.;
    if (!count_) {
      // An early prediction can carry more timestamp bias than a late observation.
      const double lead = std::clamp((event.time - event.emitted) / .025, -1., 1.);
      const double duration = std::clamp((p - .5) / .20, -1., 1.);
      const double support = std::clamp((event.confidence - .7) / .3, -1., 1.);
      const double scale = std::clamp(1. - .5 * duration + .5 * support, 0., 2.);
      correction = std::clamp(.025 * scale + .020 * lead, 0., .050);
    }
    const double t = std::max(0., event.time - correction);
    if (epoch_ != event.epoch) {
      trial_ = {};
      epoch_ = event.epoch;
      received_ = -1.;
      align_ = false;
    }
    const bool observed = received_ >= 0. && std::abs((t - received_) / p - 1.) < .14;
    // A second announcement can corroborate the proposed duration.
    const double spacing = t - received_;
    matched_ = count_ && received_ >= 0. && std::abs(spacing / p - 1.) < .20;
    received_ = t;
    prompt_ = event.confidence >= .45f;
    firm_ = event.confidence >= .70;
    if (!count_) {
      align_ = false;
      phase_ = last_ = t;
      // Limit the influence of an unsupported duration until a spacing arrives.
      const double adjustment =
          event.confidence < .30 ? std::clamp(.60 - p, -.26 * p, .26 * p) : 0.;
      estimate_ = period_ = std::clamp(p + adjustment, .25, 1.5);
      count_ = 1;
      start_ = std::max({start_, t, event.emitted - look});
      schedule();
      return;
    }

    const double error = std::remainder(t - phase_, estimate_), ratio = p / estimate_;
    // The last two accepted announcements directly corroborate a new period.
    // The preceding curve is immutable. Only the end of the next interval can move.
    const bool octave = std::abs(2 * ratio - 1) < .15 || std::abs(.5 * ratio - 1) < .15;
    const bool disputed = count_ >= 4 && octave && !firm_;
    if (!disputed && observed && std::abs(ratio - 1.) > .20) {
      phase_ = last_ = t;
      estimate_ = p;
      ++count_;
      trial_ = {};
      align_ = true;
      return;
    }
    if (std::abs(error) < .50 * estimate_ && ratio > .80 && ratio < 1.25) {
      trial_ = {};
      phase_ = t - .60 * error;
      // Use consistent spacing. Discount residual phase error on uncertain arrivals.
      const double measured = matched_ ? p + .875 * (spacing - p) : p;
      const double residual = std::clamp(error / estimate_, -.14, .14);
      const double confidence = std::clamp((event.confidence - .35) / .35, 0., 1.);
      const double compensation = (-.125 + .125 * confidence) * residual * estimate_;
      estimate_ = std::clamp(estimate_ + .50 * (measured - estimate_) + compensation, .25, 1.5);
      last_ = t;
      ++count_;
      return;
    }

    if (octave && std::abs(error) < .12 * estimate_) {
      phase_ = t - .60 * error;
      last_ = t;
    }
    const bool coherent = trial_.count && std::abs((t - trial_.time) / trial_.period - 1) < .2 &&
                          p / trial_.period > .83 && p / trial_.period < 1.2;
    trial_ = {t, p, coherent ? trial_.count + 1 : 1};
    if (!octave || trial_.count >= 3) {
      align_ = true;
      phase_ = last_ = t;
      estimate_ = p;
      count_ = 2;
      trial_ = {};
    }
  }

  // Acquired on the input clock. Only finalized network outputs reach this function.
  void observe(std::uint64_t input, float strength, const float *tempo) noexcept {
    const unsigned i = receivedFrames_++;
    auto &slot = priors_[i % 6];
    if (tempo)
      std::copy_n(tempo, 48, slot);
    else
      std::fill_n(slot, 48, 0.f);
    pulse_[i % 12] = {(double(input) - rate_ * analyzer::rhythm_a3::kBeatLatency) / rate_,
                      strength};
  }

  void advance(std::uint64_t inputs, const Amounts &amounts) noexcept {
    if (!count_ || inputs < deadline_)
      return;
    if (!gain_)
      refineInitialPeriod();
    else
      followPulse();
    const double offset = std::remainder(phase_ - start_, estimate_);
    if (gain_ <= .55 && std::abs(period_ / estimate_ - 1) > .25)
      period_ = estimate_;
    period_ += std::clamp(estimate_ - period_, -.15 * period_, .15 * period_);
    // A large phase realignment is less intrusive while the effect is weak.
    const double cap = align_ && gain_ < .55 ? .25 : .10;
    if (align_)
      period_ = estimate_;
    align_ = false;
    const double step =
        std::clamp(period_ + std::clamp(offset, -cap * period_, cap * period_), .25, 1.5);

    double age = (start_ - last_) / estimate_;
    if (trial_.count == 1 && start_ - trial_.time < 1.3 * estimate_)
      age -= 1.;
    const double coast = std::min(4., 2.5 / estimate_);
    double trust = std::min(std::clamp((coast + 1.4 - age) / 1.4, 0., 1.), .5 * count_);
    if (trial_.count >= 2 && std::abs(trial_.period / estimate_ - 1) > .30)
      trust = std::min(.5, trust);
    if (std::abs(offset) > .18 * estimate_ || std::abs(period_ / estimate_ - 1) > .20)
      trust = std::min(.3, trust);
    const bool attack = prompt_ && age < 1.3;
    if (!trial_.count) {
      if (count_ == 1) {
        if (attack)
          trust = firm_ ? 1. : .70;
      } else {
        const double elapsed = (start_ - received_) / estimate_;
        const bool recent = elapsed < .50;
        const bool corroborated = firm_ && (recent || (matched_ && elapsed < 1.30));
        if ((recent && std::abs(offset) < .24 * estimate_) ||
            (corroborated && std::abs(offset) < .35 * estimate_))
          trust = 1.;
      }
    }
    // Avoid an exaggerated absolute shift when phase correction lengthens
    // a weakly supported cycle. Preserve the requested amount on firm beats.
    if (!firm_)
      trust *= 1. - std::clamp(.50 * (step / estimate_ - 1.), 0., .45);
    gain_ += std::clamp(trust - gain_, -.45, attack ? 1. : .45);
    const double end = start_ + step;
    // Freeze all three layers at the same acoustic beat decision.
    for (unsigned layer = 0; layer < layers_.size(); ++layer) {
      if (gain_ == 0. || amounts[layer] == 0.f)
        continue;
      const unsigned cycles = 1u << layer;
      auto &curve = layers_[layer];
      const double shift = amounts.offset(cycles);
      for (unsigned i = 0; i < cycles; ++i) {
        double from = (start_ + step * (i + shift) / cycles) * rate_;
        const double to = (start_ + step * (i + 1 + shift) / cycles) * rate_;
        // Join the previous shifted cycle across tempo changes. After a phase
        // edit, finish the old cycle before starting on the new grid.
        if (!i && shift && curve.shift == shift && curve.due > start_ * rate_)
          from = curve.due;
        if (from < curve.due || to <= from)
          continue;
        curve.append(from, to, shift ? (to - from) / rate_ : step / cycles,
                     amounts[layer] * .01 * gain_, .5, count_ == 1 ? .02f : .08f);
        curve.due = to;
      }
      curve.shift = shift;
    }
    start_ = end;
    if (gain_ == 0.) {
      count_ = 0;
      trial_ = {};
    } else {
      schedule();
    }
  }

  // Preserve the delayed part of every curve and release only its remaining
  // displacement. A seek must not wait for the old (possibly very slow) pulse.
  void restartGrid(std::uint64_t input) noexcept {
    receivedFrames_ = 0;
    count_ = 0;
    received_ = -1.;
    align_ = prompt_ = firm_ = matched_ = false;
    gain_ = 0.;
    trial_ = {};
    start_ = 0.;
    for (auto &layer : layers_) {
      layer.interrupt(static_cast<double>(input));
      start_ = std::max(start_, layer.due / rate_);
    }
  }

  void midiCycles(const MidiTransportMap &map, const MidiTransportMapping &mapping,
                  std::uint64_t input, const Amounts &amounts) noexcept {
    const double now = static_cast<double>(input);
    const auto sampleAt = [&](double ppq) {
      return static_cast<double>(mapping.frame) +
             std::floor((map.secondsAtPpq(ppq) - mapping.seconds) * rate_ / mapping.speed + .5);
    };
    for (unsigned i = 0; i < layers_.size(); ++i) {
      auto &layer = layers_[i];
      const unsigned cycles = 1u << i;
      const double shift = amounts.offset(cycles);
      if (amounts[i] == 0.f || now < layer.due || (shift == layer.shift && now < layer.wake))
        continue;
      layer.shift = shift;
      const auto position = map.at(mapping, input, rate_);
      double ppq = (std::round(position.ppqPosition * cycles - shift) + shift) / cycles;
      if (sampleAt(ppq) < now)
        ppq += 1. / cycles;
      const double from = sampleAt(ppq);
      if (from > now) {
        layer.wake = from;
        continue;
      }
      const double middle = sampleAt(ppq + .5 / cycles);
      const double to = sampleAt(ppq + 1. / cycles);
      const double length = to - from;
      // Keep each warp's slope bounded across a tempo change inside a cycle.
      const double scale =
          std::min({length, 1.5 * rate_, 2. * (middle - from), 2. * (to - middle)});
      if (from == now && std::isfinite(length) && length >= .008 * rate_ && scale > 0.) {
        layer.append(from, to, length / rate_, amounts[i] * .01 * scale / length,
                     (middle - from) / length);
        layer.due = to;
      } else {
        layer.due = now + .008 * rate_;
      }
    }
  }

  bool warped(std::int64_t sample) const noexcept {
    for (const auto &layer : layers_)
      if (layer.find(static_cast<double>(sample), true))
        return true;
    return false;
  }

  std::int64_t forward(std::int64_t sample) const noexcept { return transform(sample, false); }
  std::int64_t inverse(std::int64_t sample) const noexcept { return transform(sample, true); }

  float correctionPercent(std::int64_t output) const noexcept {
    if (output < 0)
      return 0.f;
    double beat = 0.;
    const auto input = transform(output, true, &beat);
    return beat > 0. ? static_cast<float>(100. * (output - input) / beat) : 0.f;
  }

private:
  // Keep the original period unless a nearby class has distinctly more
  // support over the six completed frames that end at the first deadline.
  void refineInitialPeriod() noexcept {
    const unsigned n = std::min(6u, receivedFrames_);
    if (!n)
      return;
    auto votes = [&](int k) {
      double sum = 0.;
      for (unsigned j = 0; j < n; ++j)
        sum += priors_[j][k - 7];
      return sum / n;
    };
    const int original =
        std::clamp(int(std::nearbyint(60. * dsp::portableLog(2. / estimate_) / dsp::kLn10)), 7, 54);
    double winning = votes(original) + .03;
    double choice = estimate_;
    for (int k = std::max(7, original - 6); k <= std::min(54, original + 8); ++k) {
      const double score = votes(k);
      if (score <= winning)
        continue;
      const double period = 2. * dsp::portableDecadePower(-k / 60.);
      if (std::abs(period / estimate_ - 1.) <= .23) {
        winning = score;
        choice = period;
      }
    }
    estimate_ += .50 * (choice - estimate_);
    period_ = estimate_;
  }

  // Do not move an already committed boundary. Reconcile a small phase
  // disagreement only when a localized, measured pulse supports this cycle.
  void followPulse() noexcept {
    const double drift = std::remainder(phase_ - start_, estimate_);
    const double relative = std::abs(drift) / estimate_;
    if (relative < .015 || relative > .08)
      return;
    double contrast = .20;
    double target = drift;
    for (unsigned j = 0; j < std::min(12u, receivedFrames_); ++j) {
      const auto &pulse = pulse_[(receivedFrames_ - 1 - j) % 12];
      if (pulse.value > contrast && std::abs(pulse.time - start_) <= .055) {
        contrast = pulse.value;
        target = pulse.time - start_;
      }
    }
    phase_ += .75 * (target - drift);
  }

  struct Pulse {
    double time;
    float value;
  };
  Pulse pulse_[12]{};
  float priors_[6][48]{};
  unsigned receivedFrames_ = 0;

  // Each cycle maps onto itself. Evaluate just the bracketing knots so a
  // slow tempo never requires building a large table on the audio thread.
  struct Segment {
    double start, end, amount, midpoint;
    int knots;
    float margin;
    double map(int i) const noexcept {
      const double u = static_cast<double>(i) / knots;
      const double phase = u <= midpoint ? u / midpoint : (1. - u) / (1. - midpoint);
      // Hold peak displacement and the steepest slope constant. MIDI keeps the original curve.
      const double plateau = margin > 0.f ? margin : .06;
      const double span = margin > 0.f ? 1. - 2. * plateau : .88;
      const double ramp = margin > 0.f ? span - .58 : .30;
      const double z = std::clamp(phase - plateau, 0., span);
      const double w = std::min(z, span - z);
      const double integral = (w < ramp ? w * w / (2. * ramp) : w - .5 * ramp) / .58;
      return u + amount * (z <= .5 * span ? integral : 1. - integral);
    }
    double apply(double at, bool inverse) const noexcept {
      if (!knots) {
        // A linear return starts displaced and ends at zero displacement.
        const double a = inverse ? start + amount : start;
        const double b = inverse ? start : start + amount;
        return std::lerp(b, end, (at - a) / (end - a));
      }
      const double u = (at - start) / (end - start);
      if (!inverse) {
        const int i = static_cast<int>(u * knots);
        return start + (end - start) * std::lerp(map(i), map(i + 1), u * knots - i);
      }
      int left = 0, right = knots;
      double a = 0., b = 1.;
      while (right - left > 1) {
        const int mid = (left + right) / 2;
        const double w = map(mid);
        if (w < u) {
          left = mid;
          a = w;
        } else {
          right = mid;
          b = w;
        }
      }
      return start + (end - start) * ((left + (u - a) / (b - a)) / knots);
    }
  };

  struct Layer {
    // 64 cycles cover at least 512 ms of regular MIDI history.
    std::array<Segment, 64> segments{};
    std::size_t next = 0;
    double due = 0., wake = 0., shift = 0.;
    void append(double from, double to, double duration, double amount, double midpoint,
                float margin = 0.f) noexcept {
      const int knots = 2 * static_cast<int>(std::ceil(std::min(duration, 30.) / .010));
      segments[next] = {from, to, amount, midpoint, knots, margin};
      next = (next + 1) % segments.size();
    }
    const Segment *find(double at, bool inverse) const noexcept {
      for (std::size_t i = 0; i < segments.size(); ++i) {
        const auto &segment = segments[(next + segments.size() - 1 - i) % segments.size()];
        if (segment.end <= at)
          break;
        const double offset = inverse && !segment.knots ? segment.amount : 0.;
        if (segment.start + offset <= at)
          return &segment;
      }
      return nullptr;
    }
    void interrupt(double at) noexcept {
      // Acoustic tracking commits a whole beat, including future cycles.
      for (;;) {
        auto &last = segments[(next + segments.size() - 1) % segments.size()];
        if (last.start < at || !last.end)
          break;
        last = {};
        next = (next + segments.size() - 1) % segments.size();
      }
      wake = 0.;
      due = at;
      if (const auto *segment = find(at, false)) {
        const double delta = segment->apply(at, false) - at;
        due += std::ceil(std::abs(delta) / .43);
        append(at, due, 0., delta, 0.);
      }
    }
  };

  // Apply fine subdivisions first. Reversing the order gives the inverse.
  // Limiting absolute displacement is equivalent to bounding both directions
  // between the same pair of parallel lines. Round only the final sample.
  std::int64_t transform(std::int64_t sample, bool inverse, double *beat = nullptr) const noexcept {
    const double original = static_cast<double>(sample);
    double at = original;
    for (unsigned i = 0; i < layers_.size(); ++i) {
      const auto &layer = layers_[inverse ? i : layers_.size() - 1 - i];
      if (const auto *segment = layer.find(at, inverse)) {
        // Infer one beat from the coarsest active cycle, even with 1/4 disabled.
        if (beat && !*beat && segment->knots)
          *beat = (segment->end - segment->start) * (1u << i);
        at = segment->apply(at, inverse);
      }
    }
    const double limit = .1875 * rate_;
    return static_cast<std::int64_t>(
        std::nearbyint(std::clamp(at, original - limit, original + limit)));
  }

  void schedule() noexcept {
    // Include exactly coincident arrivals, never those in the scheduling slack.
    deadline_ = static_cast<std::uint64_t>((start_ + look + 1.e-10) * rate_);
  }
  static constexpr double look = .060;
  double rate_ = 0., phase_ = 0., estimate_ = 0., last_ = 0.;
  double start_ = 0., period_ = 0., gain_ = 0.;
  std::uint64_t deadline_ = 0;
  std::uint32_t epoch_ = 0, count_ = 0;
  struct Trial {
    double time, period;
    int count;
  } trial_{};
  double received_ = -1.;
  bool align_ = false, prompt_ = false, firm_ = false, matched_ = false;
  std::array<Layer, 3> layers_{};
};

class Tracker : public Grid {
public:
  bool prepare(double sampleRate, Rd6Engine::Sink sink = {}) {
    const auto analysisRate = analyzer::rhythm_d::RateRule::analysisRate(sampleRate);
    if (!analysisRate)
      return false;
    rate_ = sampleRate;
    converter_.prepare(rate_);
    if (!engine_)
      engine_ = std::make_unique<Rd6Engine>();
    if (!sink.forward)
      sink = {this, [](void *context, const BeatEvent &event) {
                auto &tracker = *static_cast<Tracker *>(context);
                auto adjusted = event;
                adjusted.time += static_cast<double>(tracker.localStart_) / tracker.rate_;
                tracker.feed(adjusted);
              }};
    engine_->sink = sink;
    engine_->prepare(analysisRate, rate_);
    pending_.resize(static_cast<std::size_t>(rate_ * analyzer::rhythm_a3::kBeatDt));
    reset();
    return true;
  }

  void setInstanceSalt(std::uint32_t salt) noexcept { salt_ = salt; }

  et_status setMidiTransportMap(const et_midi_transport_point *points,
                                std::uint32_t count) noexcept {
    const auto result = map_.assign(points, count);
    if (result == ET_OK) {
      transport_ = {};
      transportPending_ = false;
    }
    return result;
  }

  // The anchor is relative to this block, aligned by the host to Swing's
  // input. A positive frame denotes a pending start inside or after the block.
  et_status setMidiTransport(const MidiTransportMapping &mapping) noexcept {
    if (!mapping.valid())
      return ET_ERR_ARGS;
    // Hold one absolute anchor across contiguous blocks. Re-rounding relative
    // to each block can move an exact half-sample boundary one sample earlier.
    const auto anchor = inputs_ + mapping.frame;
    const double expected = static_cast<double>(transport_.frame) +
                            (mapping.seconds - transport_.seconds) * rate_ / transport_.speed;
    transportPending_ = false;
    if (mapping.flags == transport_.flags && mapping.speed == transport_.speed &&
        mapping.duration == transport_.duration &&
        std::abs(expected - static_cast<double>(anchor)) < .5)
      return ET_OK;
    nextTransport_ = mapping;
    nextTransport_.frame = anchor;
    transportPending_ = true;
    return ET_OK;
  }

  void reset() noexcept {
    Grid::reset(rate_);
    inputs_ = 0;
    source_ = Source::Local;
    shared_ = nullptr;
    restartLocal();
    transport_ = {};
    transportPending_ = false;
    // Leave 32 analysis samples between feature extraction and inference,
    // keeping both within one tick even at the largest instance offset.
    const auto hash = 0x80000000u + salt_ * 0x9e3779b9u;
    gap_ = static_cast<std::uint32_t>(rate_ * 32 / 24000);
    lag_ = static_cast<std::uint32_t>((hash * std::uint64_t(pending_.size() - gap_)) >> 32);
  }

  void beginBlock(const RhythmAnalysisView *view, double time, std::uint32_t frames,
                  std::uint32_t channels) noexcept {
    shared_ = nullptr;
    if (!view || view->sampleRate != rate_ || view->channels != channels)
      return;
    const double back = std::round((view->endTime - time) * rate_);
    if (!(back >= frames && back <= view->available))
      return;
    const auto start = view->endInput - static_cast<std::uint64_t>(back);
    if (source_ == Source::Shared &&
        (view->generation != sharedGeneration_ || start != sharedInput_))
      restartGrid(inputs_);
    shared_ = view;
    sharedGeneration_ = view->generation;
    sharedInput_ = start;
    sharedOrigin_ = (static_cast<double>(inputs_) - static_cast<double>(start)) / rate_;
    outputIndex_ = shared_->outputCount;
    while (outputIndex_ && shared_->outputAt(outputIndex_ - 1).input > start)
      --outputIndex_;
    sharedIndex_ = shared_->count;
    while (sharedIndex_ && shared_->at(sharedIndex_ - 1).input > start)
      --sharedIndex_;
  }

  void endBlock() noexcept { shared_ = nullptr; }

  void push(float mono, const Amounts &amounts) noexcept {
    constexpr auto playing = ET_MIDI_TRANSPORT_ENABLED | ET_MIDI_TRANSPORT_PLAYING;
    // Keep the old clock up to an in-block speed change or seek.
    const bool changed = transportPending_ && inputs_ == nextTransport_.frame;
    if (changed) {
      transport_ = nextTransport_;
      transportPending_ = false;
      endFrame_ =
          static_cast<double>(inputs_) +
          std::floor((transport_.duration - transport_.seconds) * rate_ / transport_.speed + .5);
    }
    const bool active = (transport_.flags & playing) == playing && map_.available() &&
                        inputs_ >= transport_.frame && static_cast<double>(inputs_) < endFrame_;
    const auto source = active ? Source::Midi : shared_ ? Source::Shared : Source::Local;
    if (source != source_ || (active && changed)) {
      restartGrid(inputs_);
      if (source == Source::Local)
        restartLocal();
      source_ = source;
    }
    if (shared_) {
      ++sharedInput_;
      if (outputIndex_ < shared_->outputCount &&
          shared_->outputAt(outputIndex_).input == sharedInput_) {
        const auto &output = shared_->outputAt(outputIndex_++);
        if (!active)
          observe(inputs_ + 1, output.strength, output.tempo);
      }
      if (sharedIndex_ < shared_->count && shared_->at(sharedIndex_).input == sharedInput_) {
        auto event = shared_->at(sharedIndex_++).beat;
        if (!active) {
          event.time += sharedOrigin_;
          event.emitted = static_cast<double>(inputs_ + 1) / rate_;
          feed(event);
        }
      }
    }
    if (active) {
      midiCycles(map_, transport_, inputs_, amounts);
      ++inputs_;
      return;
    }
    if (shared_) {
      advance(++inputs_, amounts);
      return;
    }
    // Read audio one stage ahead of the grid, whose controls must correspond
    // to the original input sample even when a tick lands on its deadline.
    const auto controlLag = lag_ + gap_;
    const auto pending = pending_[write_];
    pending_[write_] = {mono, amounts};
    const auto read = write_ < lag_ ? write_ + gap_ : write_ - lag_;
    if (++write_ == controlLag)
      write_ = 0;
    if (++inputs_ - localStart_ <= lag_)
      return;
    converter_.push(pending_[read].sample, [this](float sample) {
      constexpr double silence = dsp::NyquistDenormalNoise::kMaximumOutputNoiseAmplitude;
      if (const auto *features =
              engine_->sampleFeatures(sample >= -silence && sample <= silence ? 0.f : sample,
                                      static_cast<double>(inputs_ - lag_) / rate_)) {
        features_ = features;
        finishAt_ = inputs_ + gap_;
      }
    });
    if (inputs_ == finishAt_) {
      engine_->finishTick(features_);
      const auto *y = engine_->completedOutput();
      observe(inputs_ - controlLag, y ? y[0] : 0.f, y ? y + 9 : nullptr);
    }
    if (inputs_ - localStart_ > controlLag)
      advance(inputs_ - controlLag, pending.amounts);
  }

private:
  void restartLocal() noexcept {
    converter_.reset();
    if (engine_)
      engine_->reset();
    localStart_ = inputs_;
    finishAt_ = 0;
    write_ = 0;
    features_ = nullptr;
  }
  enum class Source { Local, Shared, Midi };
  Source source_ = Source::Local;
  const RhythmAnalysisView *shared_ = nullptr;
  std::uint64_t sharedInput_ = 0, localStart_ = 0;
  std::uint32_t sharedGeneration_ = 0;
  std::size_t sharedIndex_ = 0, outputIndex_ = 0;
  double sharedOrigin_ = 0.;
  struct Input {
    float sample;
    Amounts amounts;
  };
  double rate_ = 0.;
  MidiTransportMap map_;
  MidiTransportMapping transport_, nextTransport_;
  bool transportPending_ = false;
  double endFrame_ = 0.;
  const float *features_ = nullptr;
  std::uint64_t inputs_ = 0, finishAt_ = 0;
  std::uint32_t salt_ = 0, lag_ = 0, write_ = 0, gap_ = 0;
  std::vector<Input> pending_;
  analyzer::rhythm_d::RateRule converter_;
  std::unique_ptr<Rd6Engine> engine_;
};
} // namespace effetune::plugins::modulation::swing
