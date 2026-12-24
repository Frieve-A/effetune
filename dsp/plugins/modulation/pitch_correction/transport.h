#pragma once

#include "effetune/dsp/halfband.h"
#include "effetune/dsp/pffft_incremental.h"
#include "separation.h"
#include "tracking.h"
#include <memory>
#include <numbers>
#include <vector>

namespace effetune::plugins::modulation::pitch_correction {

constexpr int kRenderAge = 7;
constexpr int kLatency = kWindow + (kRenderAge + 1) * kHop;
constexpr int kSlot = 16, kSlots = kHop / kSlot;

inline void shift(Spectrum &output, int bin, float offset, float re, float im, float cosine,
                  float sine) noexcept {
  // PFFFT packs Nyquist into the imaginary part of DC. Centering the analysis
  // and synthesis windows applies a sign change on every odd bin.
  output[2 * bin] -= re;
  if (bin != 0)
    output[2 * bin + 1] -= im;
  const float movedRe = re * cosine - im * sine, movedIm = re * sine + im * cosine;
  const auto base = static_cast<int>(std::floor(offset));
  const float d = offset - base;
  const float weights[4] = {-d * (1 - d) * (2 - d) / 6, (d + 1) * (1 - d) * (2 - d) / 2,
                            (d + 1) * d * (2 - d) / 2, -(d + 1) * d * (1 - d) / 6};
  for (int i = 0; i < 4; ++i) {
    const int target = bin + base + i - 1;
    if (target < 0 || target > kWindow / 2)
      continue;
    const float weight = ((target ^ bin) & 1) ? -weights[i] : weights[i];
    if (target == kWindow / 2) {
      output[1] += weight * movedRe;
    } else {
      output[target * 2] += weight * movedRe;
      if (target != 0)
        output[target * 2 + 1] += weight * movedIm;
    }
  }
}

class Transport final {
  static constexpr int kRing = 16384;
  using AudioRing = std::array<float, kRing>;
  using Sample = std::array<float, 2>;

  struct RateStage {
    std::array<dsp::Halfband2x, 2> down, up;
    Sample second{};

    bool decimate(Sample &sample, unsigned channels) noexcept {
      const bool ready = down[0].decimate(sample[0], sample[0]);
      if (channels == 2)
        down[1].decimate(sample[1], sample[1]);
      return ready;
    }

    void interpolate(Sample &sample, unsigned channels) noexcept {
      for (unsigned c = 0; c < channels; ++c)
        up[c].interpolate(sample[c], sample[c], second[c]);
    }
  };

  struct Transform {
    dsp::PffftOrderedRealForward fft;
    int count = 0, completed = 0;
    alignas(16) Spectrum input, work, output;
    explicit Transform(PFFFT_Setup *setup) : fft(setup) {}

    void advance(int step, int steps) noexcept {
      if (step == 0) {
        count = fft.stepCount();
        completed = 0;
      }
      while (completed < (step + 1) * count / steps) {
        (void)fft.step();
        ++completed;
      }
    }
  };

public:
  Transport(float rate, unsigned stages, std::uint32_t salt, Tracker &tracker)
      : stages_(stages), rate_(rate), bins_(static_cast<int>(12800 * kWindow / rate)),
        stagger_(int((salt * 7u) % kSlots) * kSlot), tracker_(tracker) {
    // Each successive pair of halfband filters runs at half the host rate.
    const unsigned factor = 1u << stages;
    dry_.resize(factor * kLatency + (factor - 1u) * 2u * dsp::Halfband2x::kLatency);
    std::array<float, kHop> sum{};
    for (int i = 0; i < kWindow; ++i) {
      const auto w = static_cast<float>(.5 - .5 * std::cos(2 * std::numbers::pi * i / kWindow));
      window_[i] = w;
      synthesis_[i] = w * w * w * w / kWindow;
      sum[i % kHop] += w * w * w * w * w;
    }
    for (int i = 0; i < kWindow; ++i)
      synthesis_[i] /= sum[i % kHop];
    reset();
  }
  // Resize only at parameter staging, never from the sample processing loop.
  bool configure(int voices, int warps) noexcept {
    warps = std::min(voices, warps);
    if (voices == voiceLimit_ && warps == warpLimit_)
      return true;
    std::unique_ptr<StereoSpectrum[]> difference;
    std::unique_ptr<Warp[]> warp;
    if (!difference_ || warps != warpLimit_) {
      difference.reset(new (std::nothrow) StereoSpectrum[warps + 1]);
      warp.reset(new (std::nothrow) Warp[warps + 1]);
      if (!difference || !warp)
        return false;
    }
    if (voices != voiceLimit_) {
      std::unique_ptr<Partial[]> partials(new (std::nothrow) Partial[voices * kHarmonics]);
      std::unique_ptr<Separation::HarmonicHistory[]> history(
          new (std::nothrow) Separation::HarmonicHistory[voices]{});
      std::unique_ptr<Track[]> tracks(new (std::nothrow) Track[voices]);
      Voices next(new (std::nothrow) Voice[voices]);
      std::unique_ptr<Phase[]> phase(new (std::nothrow) Phase[voices]{});
      if (!partials || !history || !tracks || !next || !phase)
        return false;
      const int keep = std::min(voices, voiceLimit_);
      if (keep) {
        std::copy_n(tracks_.get(), keep, tracks.get());
        std::copy_n(phase_.get(), keep, phase.get());
        std::copy_n(separation_.history.get(), keep, history.get());
      }
      separation_.partials = std::move(partials);
      separation_.history = std::move(history);
      tracks_ = std::move(tracks);
      tracker_.setTracks({tracks_.get(), static_cast<std::size_t>(voices)});
      voices_ = std::move(next);
      phase_ = std::move(phase);
      voiceLimit_ = voices;
    }
    if (difference) {
      difference_ = std::move(difference);
      warp_ = std::move(warp);
      warpLimit_ = warps;
    }
    // Discard only the unfinished frame. Preserve the dry delay and completed overlap.
    active_ = false;
    path_.fill(0);
    return true;
  }
  bool ready() const noexcept {
    return voiceLimit_ && forward_.fft.valid() && inverse_.fft.valid();
  }
  unsigned latencySamples() const noexcept { return static_cast<unsigned>(dry_.size()); }
  void reset() noexcept {
    for (auto &stage : stages_)
      stage = {};
    std::fill(dry_.begin(), dry_.end(), Sample{});
    dryIndex_ = 0;
    primed_ = false;
    for (auto &row : input_)
      row.fill(0);
    for (auto &row : correction_)
      row.fill(0);
    tick_ = 0;
    firstClean_ = kWindow / 2 + kRenderAge * kHop + stagger_;
    std::fill_n(phase_.get(), voiceLimit_, Phase{});
    active_ = false;
  }

  void streamBoundary() noexcept {
    // A completed window may still contain samples from the previous track,
    // including the history of the cascaded decimators. Keep the dry delay.
    const auto factor = 1u << stages_.size();
    const auto tail = (dsp::Halfband2x::kTapCount - 1) * (factor - 1);
    firstClean_ = tick_ + (tail + factor - 1) / factor + kWindow + kRenderAge * kHop;
    // Finish the current hop. Its source window ended before the boundary,
    // and some channels or paths may already have been overlap-added.
    // The next track gets fresh voice IDs, so Phase::advance starts at zero.
  }

  void push(float *audio, unsigned channels, unsigned frames) noexcept {
    channels_ = static_cast<int>(channels);
    for (unsigned i = 0; i < frames; ++i) {
      auto &delayed = dry_[dryIndex_];
      const auto dry = delayed;
      for (unsigned c = 0; c < channels; ++c) {
        const auto sample = audio[c * frames + i];
        delayed[c] = std::isfinite(sample) ? sample : 0;
      }
      // Preserve the full-rate dry path. Only the spectral difference is
      // interpolated, using each stage's saved second sample on alternate
      // ticks.
      auto difference = delayed;
      unsigned level = 0;
      while (level < stages_.size() && stages_[level].decimate(difference, channels))
        ++level;
      if (level == stages_.size())
        advance(difference, channels);
      else
        difference = stages_[level].second;
      while (level)
        stages_[--level].interpolate(difference, channels);
      for (unsigned c = 0; c < channels; ++c)
        audio[c * frames + i] = !primed_ ? 0
                                         : (difference[c] == 0 || tracker_.settings.amount == 0
                                                ? dry[c]
                                                : dry[c] + difference[c]);
      if (++dryIndex_ == dry_.size()) {
        dryIndex_ = 0;
        primed_ = true;
      }
    }
  }

private:
  void advance(Sample &sample, unsigned channels) noexcept {
    tracker_.push(channels == 1 ? sample[0] : .5f * (sample[0] + sample[1]));
    for (unsigned c = 0; c < channels; ++c) {
      input_[c][tick_ % kRing] = sample[c];
      auto &difference = correction_[c][tick_ % kRing];
      sample[c] = difference;
      difference = 0;
    }
    ++tick_;
    if (tick_ >= unsigned(kWindow / 2 + stagger_) && tick_ % kSlot == 0)
      runSlot(static_cast<int>((tick_ - kWindow / 2 - stagger_) % kHop) / kSlot);
  }
  void runSlot(int slot) noexcept {
    auto start = tick_ - slot * kSlot;
    const auto origin = start - kWindow - kRenderAge * kHop;
    if (slot == 0) {
      active_ = start >= firstClean_ &&
                tracker_.render(voices_, static_cast<std::int64_t>(origin + kWindow / 2));
      if (!active_)
        return;
      separation_.start();
      for (int c = 0; c < channels_; c++)
        difference_[0][c].fill(0);
    }
    if (!active_)
      return;
    if (slot < 10) {
      int c = slot / 5, step = slot % 5;
      if (c < channels_) {
        auto &t = forward_;
        if (!step) {
          for (int i = 0; i < kWindow; i++)
            t.input[i] = input_[c][(origin + i) % kRing] * window_[i];
          (void)t.fft.begin(t.input.data(), spectrum_[c].data(), t.work.data());
        }
        t.advance(step, 5);
      }
    } else if (slot == 10) {
      for (int b = 1; b < bins_; ++b) {
        float power = 0;
        for (int c = 0; c < channels_; c++) {
          auto &s = spectrum_[c];
          power += s[2 * b] * s[2 * b] + s[2 * b + 1] * s[2 * b + 1];
        }
        separation_.measured[b] = power;
      }
      separation_.measureFloor(bins_);
    } else if (slot < 15) {
      for (int v = (slot - 11) * voiceLimit_ / 4; v < (slot - 10) * voiceLimit_ / 4; v++) {
        if (phase_[v].id != voices_[v].id) {
          separation_.resetVoice(v);
          path_[v] = 0;
        }
        phase_[v].advance(voices_[v], rate_);
        separation_.add(voices_, v, rate_ / kWindow, bins_);
      }
    } else if (slot < 18) {
      separation_.fit((slot - 15) * separation_.count / 3, (slot - 14) * separation_.count / 3);
    } else if (slot == 18) {
      separation_.finish(0, separation_.count);
      choose();
    } else if (slot < 24) {
      for (int i = (slot - 19) * separation_.count / 5; i < (slot - 18) * separation_.count / 5;
           i++)
        move(i);
    } else {
      const int jobs = (warps_ + 1) * channels_;
      static_assert((kMaxWarps + 1) * 2 <= kSlots - 24);
      const int n = (kSlots - 24) / jobs;
      int job = (slot - 24) / n;
      if (job < jobs)
        synthesize(job / channels_, job % channels_, (slot - 24) % n, n, start + kHop);
    }
  }

  void choose() noexcept {
    warps_ = 0;
    std::array<float, kMaxVoices> score{};
    for (int v = 0; v < voiceLimit_; v++) {
      // Prefer a continuing warp to avoid switching paths on small fluctuations.
      const bool continuing = path_[v] != 0;
      path_[v] = 0;
      if (!voices_[v].id)
        continue;
      auto spread = voices_[v].spread();
      if (spread > (continuing ? .26f : .35f))
        score[v] = (continuing ? 1.35f : 1.f) * spread * separation_.energy[v];
    }
    while (warps_ < warpLimit_) {
      int v = int(std::max_element(score.begin(), score.end()) - score.begin());
      if (!score[v])
        break;
      score[v] = 0;
      path_[v] = ++warps_;
      warp_[warps_].prepare(voices_[v], phase_[v].center, rate_);
      for (int c = 0; c < channels_; c++)
        difference_[warps_][c].fill(0);
    }
  }

  void move(int index) noexcept {
    auto &p = separation_.partials[index];
    auto &root = separation_.partials[p.group];
    auto &owner = separation_.partials[root.winner];
    int v = owner.v, path = path_[v];
    auto &state = phase_[v];
    float cycles = state.partial[owner.h - 1];
    phase_[p.v].partial[p.h - 1] = cycles;
    float phase = kTau * (cycles - (path ? owner.ratio * state.center : 0));
    float cosine = std::cos(phase), sine = std::sin(phase);
    float offset = voices_[v].delta[kHalf] * owner.ratio * kWindow / rate_;
    for (int b = p.lo; b <= p.hi; b++) {
      const float gain = separation_.gain(p, b, owner.confidence);
      if (gain == 0)
        continue;
      for (int c = 0; c < channels_; c++) {
        float re = spectrum_[c][2 * b] * gain, im = spectrum_[c][2 * b + 1] * gain;
        auto &dry = difference_[0][c];
        if (path) {
          dry[2 * b] -= re;
          dry[2 * b + 1] -= im;
          auto &wet = difference_[path][c];
          wet[2 * b] += cosine * re - sine * im;
          wet[2 * b + 1] += sine * re + cosine * im;
        } else
          shift(dry, b, offset, re, im, cosine, sine);
      }
    }
  }

  void synthesize(int path, int c, int step, int n, std::uint64_t start) noexcept {
    auto &t = inverse_;
    if (!step) {
      pffft_zreorder(setup_.get(), difference_[path][c].data(), t.input.data(), PFFFT_BACKWARD);
      (void)t.fft.beginUnorderedBackward(t.input.data(), t.output.data(), t.work.data());
    }
    t.advance(step, n);
    if (step == n - 1) {
      for (int i = 0; i < kWindow; i++) {
        float value = path ? warp_[path].read(t.output, i) : t.output[i];
        correction_[c][(start + i) % kRing] += value * synthesis_[i];
      }
    }
  }

  std::unique_ptr<PFFFT_Setup, decltype(&pffft_destroy_setup)> setup_{
      pffft_new_setup(kWindow, PFFFT_REAL), pffft_destroy_setup};
  Transform forward_{setup_.get()}, inverse_{setup_.get()};
  std::array<AudioRing, 2> input_, correction_;
  std::array<Spectrum, 2> spectrum_;
  using StereoSpectrum = std::array<Spectrum, 2>;
  std::unique_ptr<StereoSpectrum[]> difference_;
  Spectrum window_, synthesis_;
  std::vector<RateStage> stages_;
  std::vector<Sample> dry_;
  unsigned dryIndex_ = 0;
  bool primed_ = false;
  float rate_;
  int voiceLimit_ = 0, warpLimit_ = 0;
  int bins_, stagger_, channels_ = 0, warps_ = 0;
  Tracker &tracker_;
  Voices voices_{};
  std::unique_ptr<Track[]> tracks_;
  std::unique_ptr<Phase[]> phase_;
  std::unique_ptr<Warp[]> warp_;
  std::array<int, kMaxVoices> path_{};
  Separation separation_;
  bool active_ = false;
  std::uint64_t tick_ = 0, firstClean_ = 0;
};
} // namespace effetune::plugins::modulation::pitch_correction
