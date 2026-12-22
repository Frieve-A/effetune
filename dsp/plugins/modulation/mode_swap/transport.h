#pragma once

#include "direction.h"
#include "effetune/dsp/halfband.h"
#include "effetune/dsp/pffft_incremental.h"
#include <memory>
#include <numbers>
#include <vector>

namespace effetune::plugins::modulation::mode_swap {

// One hop each for forward transforms, inference and inverse transforms, in
// addition to two hops of persistence and three of Gaussian mask smoothing.
constexpr int kMaskAge = 3, kRenderAge = kMaskAge + 4;
constexpr int kLatency = kWindow + (kRenderAge + 1) * kHop;
constexpr int kSlot = 16, kSlots = kHop / kSlot;

struct Conversion {
  int minorScale;
  int from = -1, to = -1;

  bool scales() const noexcept { return from >= 0; }
  bool operator==(const Conversion &) const = default;
};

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
  Transport(float rate, unsigned stages, std::uint32_t salt)
      : stages_(stages), rate_(rate), bins_(static_cast<int>(12800 * kWindow / rate)),
        stagger_(static_cast<int>((salt * 7u) % 10u)), direction_(rate) {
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
  bool ready() const noexcept { return forward_.fft.valid() && inverse_.fft.valid(); }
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
    index_ = 0;
    segment_ = 0;
    previousKey_ = kUnknown;
    conversion_ = {kNatural};
    direction_.reset();
    tracking_ = false;
    firstCleanMask_ = 0;
  }

  void streamBoundary() noexcept {
    // A completed window may still contain samples from the previous track,
    // including the history of the cascaded decimators. Keep the dry delay.
    const auto factor = 1u << stages_.size();
    const auto tail = (dsp::Halfband2x::kTapCount - 1) * (factor - 1);
    firstCleanMask_ = tick_ + (tail + factor - 1) / factor + kWindow + kMaskAge * kHop;
  }

  template <class KeySource>
  void push(float *audio, unsigned channels, unsigned frames, Conversion conversion,
            KeySource keyAt) noexcept {
    channels_ = static_cast<int>(channels);
    for (unsigned i = 0; i < frames; ++i) {
      auto &delayed = dry_[dryIndex_];
      const auto dry = delayed;
      for (unsigned c = 0; c < channels; ++c) {
        const auto sample = audio[c * frames + i];
        delayed[c] = std::isfinite(sample) ? sample : 0;
      }
      // Preserve the full-rate dry path. Only the spectral difference is
      // interpolated, using each stage's saved second sample on alternate ticks.
      auto difference = delayed;
      unsigned level = 0;
      while (level < stages_.size() && stages_[level].decimate(difference, channels))
        ++level;
      if (level == stages_.size())
        advance(difference, channels, keyAt(difference, i), conversion);
      else
        difference = stages_[level].second;
      while (level)
        stages_[--level].interpolate(difference, channels);
      for (unsigned c = 0; c < channels; ++c)
        audio[c * frames + i] = primed_ ? dry[c] + difference[c] : 0;
      if (++dryIndex_ == dry_.size()) {
        dryIndex_ = 0;
        primed_ = true;
      }
    }
  }

private:
  void advance(Sample &sample, unsigned channels, int key, const Conversion &conversion) noexcept {
    for (unsigned c = 0; c < channels; ++c) {
      input_[c][tick_ % kRing] = sample[c];
      auto &difference = correction_[c][tick_ % kRing];
      sample[c] = difference;
      difference = 0;
    }
    ++tick_;
    if (tick_ >= kWindow / 2 && tick_ % kSlot == 0)
      runSlot(static_cast<int>((tick_ - kWindow / 2) % kHop) / kSlot, key, conversion);
  }

  Frame &frame(int age) noexcept {
    return history_[index_ < static_cast<unsigned>(age) ? 0 : (index_ - age) % history_.size()];
  }

  void runSlot(int slot, int key, Conversion conversion) noexcept {
    const auto start = tick_ - slot * kSlot;
    if (slot == 0 && index_ >= kMaskAge) {
      auto &current = frame(kMaskAge);
      // Latch effective settings once per mask. Rendering runs four hops later.
      if (key >= 12 || conversion.scales())
        conversion.minorScale = kNatural;
      if (key != previousKey_ || conversion != conversion_) {
        ++segment_;
        previousKey_ = key;
        conversion_ = conversion;
        if (conversion.scales())
          map_ = makeScaleMap(key, conversion.from, conversion.to);
        direction_.reset();
        tracking_ = false;
      }
      if (conversion.minorScale == kMelodic) {
        // The newest completed spectrum is t+2. On entry, feed t and t+1
        // first. Defer boundary resets to this slot so a hop uses one decision.
        if (tick_ >= firstCleanMask_) {
          for (int age = tracking_ ? 1 : kMaskAge; age > 0; --age)
            direction_.advance(frame(age), channels_ == 2, key);
          tracking_ = true;
        } else if (tracking_) {
          direction_.reset();
          tracking_ = false;
        }
      }
      current.segment = segment_;
      current.key = key;
      current.down = conversion.scales() ? map_.down : key < 12;
      current.up = conversion.scales() ? map_.up : key >= 12 && key < 24;
      if (current.down || current.up) {
        for (int j = 0; j < current.count; ++j) {
          auto &p = current.peaks[j];
          p.past = persistence(p, frame(kMaskAge + 2));
          p.future = persistence(p, frame(kMaskAge - 2));
        }
      }
    }
    if (index_ >= kMaskAge) {
      auto &current = frame(kMaskAge);
      if (current.down || current.up) {
        for (int j = slot * current.count / kSlots; j < (slot + 1) * current.count / kSlots; ++j) {
          auto &p = current.peaks[j];
          if (conversion_.scales())
            p.mask = inferScales(current, p, bins_, rate_, map_);
          else
            p.mask[current.up ? kUp : kDown] =
                infer(current, p, bins_, rate_, conversion_.minorScale, direction_.logits);
        }
      }
    }
    // Offset transform bursts independently of the audio and analysis clocks.
    const int position = slot - stagger_;
    if (position >= 0 && position < channels_ * 12)
      analyze(position / 12, position % 12, start - kWindow);
    if (position == channels_ * 12)
      frame(0).findPeaks(bins_, channels_ == 2);
    if (index_ >= kRenderAge && position >= 0 && position < 30) {
      const auto &render = frame(kRenderAge);
      if (render.down || render.up)
        synthesize(position, start + kHop);
    }
    if (slot == kSlots - 1)
      ++index_;
  }

  void analyze(int c, int step, std::uint64_t start) noexcept {
    auto &t = forward_;
    if (step == 0) {
      for (int i = 0; i < kWindow; ++i)
        t.input[i] = input_[c][(start + i) % kRing] * window_[i];
      (void)t.fft.begin(t.input.data(), frame(0).spectrum[c].data(), t.work.data());
    }
    t.advance(step, 12);
  }

  float smooth(const Frame &current, int bin, unsigned direction) noexcept {
    constexpr float weights[] = {1.0F, .45783336F, .04393693F, .00088383F};
    float numerator = 0, denominator = 0;
    for (int i = -3; i <= 3; ++i) {
      const auto &other = frame(kRenderAge + i);
      if (current.segment != other.segment)
        continue;
      if (const auto *p = other.at(bin)) {
        const auto w = weights[std::abs(i)];
        numerator += w * p->mask[direction];
        denominator += w;
      }
    }
    return numerator / denominator;
  }

  void movePeak(Frame &current, Peak &p, unsigned direction) noexcept {
    const double delta = direction == kDown ? -.05612568731830647 : .05946309435929526;
    const auto &previous = frame(kRenderAge + 1);
    auto &phase = p.phase[direction];
    phase = 0;
    if (index_ > kRenderAge && previous.segment == current.segment) {
      const auto *q = previous.at(p.bin);
      if (q && std::abs(p.x - q->x) <= 1.35F + .003F * p.x)
        phase = q->phase[direction] + (p.x + q->x) * delta * (std::numbers::pi * kHop / kWindow);
    }
    const auto cosine = static_cast<float>(std::cos(phase));
    const auto sine = static_cast<float>(std::sin(phase));
    const auto mask = smooth(current, p.bin, direction);
    for (int b = std::max(0, p.bin - 4); b <= std::min(bins_ - 1, p.bin + 4); ++b) {
      if (current.at(b) != &p)
        continue;
      const float gain = mask * std::clamp((3.5F - std::abs(p.x - b)) * 1.8F, 0.0F, 1.0F);
      for (int c = 0; c < channels_; ++c) {
        const auto &s = current.spectrum[c];
        shift(difference_[c], b, static_cast<float>(delta * p.x), gain * s[2 * b],
              b ? gain * s[2 * b + 1] : 0.0F, cosine, sine);
      }
    }
  }

  void synthesize(int step, std::uint64_t start) noexcept {
    auto &current = frame(kRenderAge);
    if (step == 0) {
      for (int c = 0; c < channels_; ++c)
        difference_[c].fill(0);
      // Fade the correction through dry at the center of the first changed
      // frame. No peak phase or mask is shared across this boundary.
      begin_ = -kHop;
      end_ = kWindow + kHop;
      for (int i = 1; i <= 4; ++i) {
        if (frame(kRenderAge + i).segment != current.segment)
          begin_ = std::max(begin_, kWindow / 2 - (i - 1) * kHop);
        if (frame(kRenderAge - i).segment != current.segment)
          end_ = std::min(end_, kWindow / 2 + i * kHop);
      }
    }
    if (step < 8) {
      for (int i = step * current.count / 8; i < (step + 1) * current.count / 8; ++i) {
        if (current.down)
          movePeak(current, current.peaks[i], kDown);
        if (current.up)
          movePeak(current, current.peaks[i], kUp);
      }
      return;
    }
    const int c = (step - 8) / 11, part = (step - 8) % 11;
    if (c >= channels_)
      return;
    auto &t = inverse_;
    if (part == 0) {
      pffft_zreorder(setup_.get(), difference_[c].data(), t.input.data(), PFFFT_BACKWARD);
      (void)t.fft.beginUnorderedBackward(t.input.data(), t.output.data(), t.work.data());
    }
    if (part < 10) {
      t.advance(part, 10);
    } else {
      for (int i = std::max(0, begin_); i < std::min(kWindow, end_); ++i) {
        const float gain = static_cast<float>(std::min({kHop, i - begin_, end_ - i})) / kHop;
        correction_[c][(start + i) % kRing] += t.output[i] * synthesis_[i] * gain;
      }
    }
  }

  std::unique_ptr<PFFFT_Setup, decltype(&pffft_destroy_setup)> setup_{
      pffft_new_setup(kWindow, PFFFT_REAL), pffft_destroy_setup};
  Transform forward_{setup_.get()}, inverse_{setup_.get()};
  std::array<AudioRing, 2> input_, correction_;
  std::array<Frame, kRenderAge + 5> history_;
  alignas(16) std::array<Spectrum, 2> difference_;
  Spectrum window_, synthesis_;
  std::vector<RateStage> stages_;
  std::vector<Sample> dry_;
  unsigned dryIndex_ = 0;
  bool primed_ = false;
  float rate_;
  int bins_, stagger_, channels_ = 0, begin_ = 0, end_ = 0, previousKey_ = kUnknown;
  DirectionTracker direction_;
  Conversion conversion_{kNatural};
  ScaleMap map_;
  bool tracking_ = false;
  std::uint64_t firstCleanMask_ = 0;
  std::uint64_t tick_ = 0, index_ = 0, segment_ = 0;
};
} // namespace effetune::plugins::modulation::mode_swap
