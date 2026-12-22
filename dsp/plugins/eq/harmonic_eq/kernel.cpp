#include "effetune/kernel.h"
#include "HarmonicEQPluginParams.h"
#include "effetune/dsp/halfband.h"
#include "effetune/dsp/pffft_incremental.h"
#include "harmonic_mask.h"
#include <memory>
#include <numbers>
#include <vector>

namespace effetune::plugins::eq::harmonic_eq {

using Settings = generated::HarmonicEQPluginParams;
using Sample = std::array<float, 2>;
constexpr int kRing = 8192, kSlot = 4, kSlots = 160;
constexpr int kSlack = 64, kLatency = kWindow + kSlots * kSlot + kSlack;
static_assert(kLatency < kRing && kLatency - kWindow < kHop);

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

class Processor {
public:
  Processor(float rate, unsigned stages, unsigned salt)
      : mask_(rate), stages_(stages), factor_(1u << stages),
        stagger_((salt * 7u) % (kSlack / kSlot + 1u)) {
    dry_.resize(factor_ * kLatency + 2 * (factor_ - 1) * dsp::Halfband2x::kLatency);
    for (int i = 0; i < kWindow; ++i)
      window_[i] = static_cast<float>(.5 - .5 * std::cos(2 * std::numbers::pi * i / kWindow));
    reset();
  }

  bool ready() const noexcept { return fft_.valid(); }
  unsigned latency() const noexcept { return static_cast<unsigned>(dry_.size()); }

  void reset() noexcept {
    for (auto &stage : stages_)
      stage = {};
    std::fill(dry_.begin(), dry_.end(), Sample{});
    for (auto &row : input_)
      row.fill(0);
    for (auto &row : correction_)
      row.fill(0);
    channels_ = dryIndex_ = 0;
    clock_ = firstCleanEnd_ = 0;
    active_ = false;
  }

  void streamBoundary() noexcept {
    // Keep already scheduled corrections and the full-rate delay. Omit windows
    // spanning the boundary, including the cascaded decimators' entire FIR tail.
    const auto tail = (dsp::Halfband2x::kTapCount - 1) * (factor_ - 1);
    firstCleanEnd_ = (clock_ + tail) / factor_ + kWindow;
  }

  void process(float *audio, unsigned channels, unsigned frames,
               const Settings &settings) noexcept {
    if (channels_ && channels_ != channels)
      reset();
    channels_ = channels;
    if (!clock_)
      centers_.fill(settings);
    // The decimator emits on the last sample of each group. Account for its
    // group delay when latching the settings at the input-side window center.
    const auto offset = (dsp::Halfband2x::kLatency - 1) * (factor_ - 1);
    const unsigned period = kHop * factor_;
    for (unsigned i = 0; i < frames; ++i) {
      if (((clock_ + offset) & (period - 1)) == 0)
        centers_[((clock_ + offset) / period) % centers_.size()] = settings;
      ++clock_;
      auto &delayed = dry_[dryIndex_];
      const auto dry = delayed;
      for (unsigned c = 0; c < channels; ++c) {
        const float sample = audio[c * frames + i];
        delayed[c] = std::isfinite(sample) ? sample : 0;
      }
      if (++dryIndex_ == dry_.size())
        dryIndex_ = 0;

      auto difference = delayed;
      unsigned level = 0;
      while (level < stages_.size() && stages_[level].decimate(difference, channels))
        ++level;
      if (level == stages_.size())
        advance(difference, clock_ >> level);
      else
        difference = stages_[level].second;
      while (level)
        stages_[--level].interpolate(difference, channels);
      for (unsigned c = 0; c < channels; ++c)
        audio[c * frames + i] = clock_ > dry_.size() ? dry[c] + difference[c] : 0;
    }
  }

private:
  void advance(Sample &sample, std::uint64_t tick) noexcept {
    const auto index = (tick - 1) % kRing;
    for (unsigned c = 0; c < channels_; ++c) {
      input_[c][index] = sample[c];
      sample[c] = correction_[c][index];
      correction_[c][index] = 0;
    }
    if (tick % kSlot)
      return;
    const int elapsed = static_cast<int>(tick % kHop);
    if (!elapsed) {
      // Window n ends two hops after its center. Negative centers and
      // negative input positions use the initial settings and zero padding.
      const auto &settings = centers_[(tick / kHop + 1) % centers_.size()];
      active_ = false;
      if (tick >= firstCleanEnd_) {
        for (std::size_t h = 0; h < gains_.size(); ++h) {
          const float db = settings.harmonicGain[h];
          gains_[h] = std::isfinite(db) ? std::pow(10., .05 * std::clamp(db, -18.F, 18.F)) - 1 : 0;
          active_ |= gains_[h] != 0;
        }
      }
    }
    const int slot = elapsed / kSlot - stagger_;
    if (!active_ || slot < 0 || slot >= kSlots)
      return;
    const auto start = tick - elapsed - kWindow;
    if (slot < 32)
      transform(slot / 16, slot % 16, start, false);
    else if (slot < 64)
      mask_.analyze(slot - 32, spectrum_, channels_);
    else if (slot < 128)
      mask_.infer(slot - 64, gains_);
    else
      transform((slot - 128) / 16, slot % 16, start + kLatency, true);
  }

  void transform(unsigned channel, int slice, std::uint64_t start, bool inverse) noexcept {
    if (channel >= channels_)
      return;
    auto &spectrum = spectrum_[channel];
    if (!slice) {
      if (inverse) {
        mask_.apply(spectrum);
        pffft_zreorder(setup_.get(), spectrum.data(), buffer_.data(), PFFFT_BACKWARD);
        (void)fft_.beginUnorderedBackward(buffer_.data(), spectrum.data(), work_.data());
      } else {
        for (int i = 0; i < kWindow; ++i)
          buffer_[i] = input_[channel][(start + i) % kRing] * window_[i];
        (void)fft_.begin(buffer_.data(), spectrum.data(), work_.data());
      }
      steps_ = fft_.stepCount();
      completed_ = 0;
    }
    while (completed_ < (slice + 1) * steps_ / 16) {
      (void)fft_.step();
      ++completed_;
    }
    if (inverse && slice == 15) {
      // PFFFT is unnormalized and the four squared Hann windows sum to 1.5.
      for (int i = 0; i < kWindow; ++i)
        correction_[channel][(start + i) % kRing] +=
            spectrum[i] * window_[i] * (1.F / (1.5F * kWindow));
    }
  }

  alignas(16) Spectrum buffer_, work_;
  alignas(16) std::array<Spectrum, 2> spectrum_;
  std::unique_ptr<PFFFT_Setup, decltype(&pffft_destroy_setup)> setup_{
      pffft_new_setup(kWindow, PFFFT_REAL), pffft_destroy_setup};
  dsp::PffftOrderedRealForward fft_{setup_.get()};
  Spectrum window_;
  HarmonicMask mask_;
  std::array<std::array<float, kRing>, 2> input_, correction_;
  std::vector<RateStage> stages_;
  std::vector<Sample> dry_;
  std::array<Settings, 3> centers_;
  Gains gains_;
  const unsigned factor_;
  const int stagger_;
  unsigned channels_, dryIndex_;
  std::uint64_t clock_, firstCleanEnd_;
  bool active_;
  int steps_ = 0, completed_ = 0;
};

class HarmonicEQKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::HarmonicEQPluginParams)

public:
  void setInstanceSalt(std::uint32_t salt) noexcept override { salt_ = salt; }
  void prepare(const PrepareInfo &info) override {
    processor_.reset();
    unsigned stages = 0;
    float rate = info.sampleRate;
    while (rate > 48000 && stages < 3) {
      rate *= .5F;
      ++stages;
    }
    if (rate == 44100 || rate == 48000)
      processor_ = std::make_unique<Processor>(rate, stages, salt_);
  }
  bool preparedSuccessfully() const noexcept override { return processor_ && processor_->ready(); }
  std::uint32_t latencySamples() const noexcept override {
    return processor_ ? processor_->latency() : 0;
  }
  void reset() noexcept override {
    if (processor_)
      processor_->reset();
  }
  void streamBoundary() noexcept override {
    if (processor_)
      processor_->streamBoundary();
  }
  void process(float *audio, unsigned channels, unsigned frames,
               const ProcessInfo &) noexcept override {
    if (processor_ && channels && channels <= 2)
      processor_->process(audio, channels, frames, params_);
  }

private:
  unsigned salt_ = 0;
  std::unique_ptr<Processor> processor_;
};
} // namespace effetune::plugins::eq::harmonic_eq

EFFETUNE_REGISTER_KERNEL(HarmonicEQPlugin, effetune::plugins::eq::harmonic_eq::HarmonicEQKernel)
