#ifndef EFFETUNE_SWING_AUDIO_H
#define EFFETUNE_SWING_AUDIO_H

#include "effetune/dsp/pffft_incremental.h"
#include "effetune/dsp/portable_math.h"
#include "effetune/dsp/stage_scheduler.h"
#include "effetune/kernel.h"
#include "onsets.h"
#include "tracker.h"

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstdint>
#include <memory>
#include <vector>

namespace effetune::plugins::modulation::swing {

struct Timing {
  explicit Timing(double rate) noexcept {
    for (std::uint32_t factor : {1u, 2u, 4u}) {
      if (rate == 44100 * factor)
        size = 2880 * factor;
      if (rate == 48000 * factor)
        size = 3072 * factor;
    }
    if (size) {
      hop = size / 6;
      latency = static_cast<std::uint32_t>(std::ceil(rate * 280 / 1000));
      block = static_cast<std::uint32_t>(std::round(rate / 1000));
      displacement = static_cast<std::uint32_t>(std::ceil(.1875 * rate));
    }
  }

  // Start after the last possible onset decision. Finish a whole synthesis
  // half-window ahead of playback. The salt never moves an analysis center.
  [[nodiscard]] std::uint32_t lead(std::uint32_t salt) const noexcept {
    const auto first = displacement + size / 2 + 15 * block + 1;
    const auto last = latency - size / 2 - hop;
    return first + ((salt * 2654435769u) >> 16) * (last - first) / 65535;
  }

  std::uint32_t size = 0, hop = 0, latency = 0, block = 0, displacement = 0;
};

class Renderer {
  using Sample = std::int64_t;
  static constexpr std::uint32_t kMaxChannels = 16;
  static constexpr std::uint32_t kSlotSamples = 16;
  // Three nested warps have a maximum slope of 1.432^3 < 3. Keep 2N
  // samples of centers, plus one center on each side for rounding.
  static constexpr std::uint32_t kHistory = 38;
  static constexpr double kTau = 2. * dsp::kPi;
  using Schedule = dsp::StageSchedule<6144, 2048 / kSlotSamples>;
  enum Stage : std::uint8_t { Window, Forward, Power, Peaks, Lock, Rotate, Inverse, Add };
  struct Rotation {
    float real, imag;
  };

public:
  bool prepare(const PrepareInfo &info) {
    timing_ = Timing(info.sampleRate);
    const auto n = timing_.size;
    if (!n || !info.maxChannels || info.maxChannels > kMaxChannels || !info.maxFrames)
      return false;
    transform_.reset();
    setup_.reset(pffft_new_setup(static_cast<int>(n), PFFFT_REAL));
    if (!setup_)
      return false;
    transform_ = std::make_unique<dsp::PffftOrderedRealForward>(setup_.get());
    if (!transform_->valid())
      return false;
    // Two contiguous banks of channel spectra, plus shared aligned scratch.
    const auto bank = info.maxChannels * (n + 4);
    storage_.reset(
        static_cast<float *>(pffft_aligned_malloc(sizeof(float) * (2 * bank + 3 * n + 4))));
    if (!storage_)
      return false;
    spectra_ = storage_.get();
    previous_ = spectra_ + bank;
    work_ = previous_ + bank;
    time_ = work_ + n;
    rotated_ = time_ + n;
    if (!transform_->begin(time_, spectra_, work_))
      return false;
    forwardSteps_ = transform_->stepCount();
    if (!transform_->beginUnorderedBackward(spectra_, time_, work_))
      return false;
    inverseSteps_ = transform_->stepCount();
    schedule_ = std::make_unique<Schedule>();
    if (!schedule(info.maxChannels))
      return false;

    inputSize_ = std::bit_ceil(timing_.latency + timing_.displacement + info.maxFrames + 4);
    outputSize_ = std::bit_ceil(n + 2 * timing_.hop);
    input_.resize(static_cast<std::size_t>(inputSize_) * info.maxChannels);
    output_.resize(static_cast<std::size_t>(outputSize_) * info.maxChannels);
    onsets_.prepare(info.sampleRate, timing_.block);
    bins_ = n / 2 + 1;
    highBand_ = static_cast<std::uint32_t>(std::round(1200. * n / info.sampleRate));
    // A bin-centered tone has coherent Hann gain N/4. Release below
    // -144 dBFS independently of FFT length, or 120 dB below the loudest peak.
    const auto noise = (n / 4.f) * 0x1p-24f;
    noisePower_ = noise * noise;
    window_.resize(n);
    for (std::uint32_t i = 0; i < n; ++i)
      window_[i] = static_cast<float>(.5 - .5 * dsp::portableCos(kTau * i / n));
    history_.resize(kHistory * bins_);
    owner_.resize(bins_);
    phase_.resize(bins_);
    peakPhase_.resize(bins_);
    peaks_.resize(bins_);
    rotations_.resize(bins_);
    reset();
    return true;
  }

  [[nodiscard]] std::uint32_t latencySamples() const noexcept { return timing_.latency; }
  [[nodiscard]] Sample outputPosition() const noexcept { return count_ - timing_.latency - 1; }
  void setInstanceSalt(std::uint32_t salt) noexcept { salt_ = salt; }

  void reset() noexcept {
    std::fill(output_.begin(), output_.end(), 0.f);
    std::fill(phase_.begin(), phase_.end(), 0.);
    onsets_.reset();
    count_ = 0;
    synthesis_ = -static_cast<Sample>(timing_.size / 2);
    historyCount_ = historyIndex_ = 0;
    residual_ = false;
    slot_ = timing_.hop / kSlotSamples;
  }

  template <typename Tracker>
  void process(float *audio, std::uint32_t channels, std::uint32_t frames, const Amounts &amounts,
               Tracker &tracker) noexcept {
    if (count_ == 0) {
      if (channels != channels_ && !schedule(channels))
        return;
      nextFrame_ = synthesis_ + timing_.lead(salt_);
    }
    for (std::uint32_t i = 0; i < frames; ++i) {
      const auto write = static_cast<std::uint32_t>(count_) & (inputSize_ - 1);
      const auto read = static_cast<std::uint32_t>(count_ - timing_.latency);
      double mono = 0., power = 0.;
      for (std::uint32_t ch = 0; ch < channels; ++ch) {
        auto &io = audio[ch * frames + i];
        const float value = std::isfinite(io) ? io : 0.f;
        if (ch < 2)
          mono += value;
        auto *ring = input_.data() + ch * inputSize_;
        ring[write] = value;
        const double delta = count_ ? static_cast<double>(value) - last_[ch] : 0.;
        power += onsets_.power(value, delta, count_ ? delta_[ch] : 0.);
        last_[ch] = value;
        delta_[ch] = delta;
        auto &wet = output_[ch * outputSize_ + (read & (outputSize_ - 1))];
        const float dry = count_ < timing_.latency ? 0.f : ring[read & (inputSize_ - 1)];
        io = dry + wet;
        if (!std::isfinite(io))
          io = dry;
        wet = 0.f;
      }
      tracker.push(static_cast<float>(channels == 1 ? mono : .5 * mono), amounts);
      onsets_.push(power, count_);
      if (++count_ == nextFrame_) {
        beginFrame(tracker);
        nextFrame_ += timing_.hop;
      }
      if (slot_ < schedule_->slotCount() && count_ == nextSlot_) {
        for (auto j = schedule_->slotBegin(slot_); j < schedule_->slotEnd(slot_); ++j)
          run(schedule_->stage(j));
        ++slot_;
        nextSlot_ += kSlotSamples;
      }
    }
  }

private:
  bool schedule(std::uint32_t channels) noexcept {
    const auto n = timing_.size;
    const auto bins = n / 2 + 1;
    schedule_->clear();
    auto chunks = [&](Stage kind, std::uint32_t ch, std::uint32_t length, std::uint32_t chunk,
                      std::uint32_t weight) {
      for (std::uint32_t i = 0; i < length; i += chunk)
        schedule_->addStage(kind, ch, i, std::min(i + chunk, length), weight);
    };
    for (std::uint32_t ch = 0; ch < channels; ++ch) {
      chunks(Window, ch, n, 512, 2);
      chunks(Forward, ch, forwardSteps_, 1, 6);
      chunks(Power, ch, bins, 256, 2);
    }
    chunks(Peaks, 0, bins, 128, 8);
    chunks(Lock, 0, bins, 128, 6);
    for (std::uint32_t ch = 0; ch < channels; ++ch) {
      chunks(Rotate, ch, bins, 256, 2);
      chunks(Inverse, ch, inverseSteps_, 1, 6);
      chunks(Add, ch, n, 512, 3);
    }
    channels_ = channels;
    return schedule_->partition(timing_.hop / kSlotSamples);
  }

  template <typename Tracker> void beginFrame(Tracker &tracker) noexcept {
    const auto n = timing_.size;
    const auto s = synthesis_;
    synthesis_ += timing_.hop;
    warped_ = tracker.warped(s);
    const Sample a = warped_ ? tracker.inverse(s) : s;
    step_ = historyCount_ ? static_cast<double>(a - centers_[historyIndex_]) : timing_.hop;
    // The first dry center can still end a stretched hop. Advance its phase
    // before starting the residual return or skipping dry frames.
    warped_ |= step_ != timing_.hop;
    // Two windows of advance notice fit within the committed grid. Warm up
    // the spectrum and onset floor before the first displaced analysis.
    if (!warped_ && !residual_ && !tracker.warped(s + 2 * n)) {
      historyCount_ = 0;
      return;
    }
    inputStart_ = a - n / 2;
    outputStart_ = s - n / 2;
    const auto event = onsets_.nearest(a, n / 2);
    base_ = nullptr;
    if (event >= 0) {
      const auto shift = tracker.forward(event) - event;
      offset_ = static_cast<double>(s - a - shift) / n;
      warped_ |= shift != 0;
      for (std::uint32_t i = 0; i < historyCount_; ++i) {
        const auto j = (historyIndex_ + kHistory - i) % kHistory;
        if (centers_[j] < a - 2 * n)
          break;
        base_ = history_.data() + j * bins_;
        if (centers_[j] <= event - n / 2)
          break;
      }
    }
    historyIndex_ = (historyIndex_ + 1) % kHistory;
    centers_[historyIndex_] = a;
    historyCount_ = std::min(historyCount_ + 1, kHistory);
    power_ = history_.data() + historyIndex_ * bins_;
    if (event >= 0 && !base_)
      base_ = power_;
    std::swap(spectra_, previous_);
    slot_ = 0;
    nextSlot_ = count_;
    left_ = right_ = bins_;
    maximumPower_ = 0.f;
    synthesize_ = warped_ || residual_;
    residual_ = false;
  }

  void run(const dsp::SchedulerStage &stage) noexcept {
    const auto n = timing_.size;
    const auto ch = stage.channel;
    const auto first = stage.begin, end = stage.end;
    auto *spec = spectra_ + ch * (n + 4);
    const auto *ring = input_.data() + ch * inputSize_;
    if (!synthesize_ && stage.kind >= Peaks)
      return;
    switch (stage.kind) {
    case Window:
      for (auto i = first; i < end; ++i) {
        const auto sample = inputStart_ + i;
        time_[i] = sample < 0 ? 0.f : ring[sample & (inputSize_ - 1)] * window_[i];
      }
      break;
    case Forward:
      if (first == 0)
        (void)transform_->begin(time_, spec, work_);
      (void)transform_->step();
      break;
    case Power:
      if (first == 0) {
        // PFFFT packs Nyquist into the imaginary component of DC.
        spec[n] = spec[1];
        spec[1] = spec[n + 1] = 0.f;
      }
      for (auto k = first; k < end; ++k) {
        const auto re = spec[2 * k], im = spec[2 * k + 1];
        const auto sum = ch ? power_[k] : 0.f;
        const auto p = sum + (re * re + im * im);
        // FFT overflow can leave no comparable maximum. Keep both peak
        // selection and the following frame's cross-spectrum finite.
        if (!std::isfinite(p)) {
          spec[2 * k] = spec[2 * k + 1] = 0.f;
          power_[k] = sum;
        } else {
          power_[k] = p;
        }
      }
      break;
    case Peaks:
      for (auto k = first; k < end; ++k) {
        maximumPower_ = std::max(maximumPower_, power_[k]);
        if ((!k || power_[k] >= power_[k - 1]) && (k + 1 == bins_ || power_[k] >= power_[k + 1])) {
          left_ = k;
          peakPhase_[k] = peakPhase(k);
          peaks_[k] = rotation(peakPhase_[k]);
        }
        owner_[k] = left_;
      }
      break;
    case Lock:
      for (auto i = first; i < end; ++i)
        lock(bins_ - 1 - i);
      break;
    case Rotate:
      for (auto k = first; k < end; ++k) {
        const auto re = spec[2 * k], im = spec[2 * k + 1];
        const auto r = rotations_[k];
        rotated_[2 * k] = re * r.real - im * r.imag;
        rotated_[2 * k + 1] = re * r.imag + im * r.real;
      }
      break;
    case Inverse:
      if (first == 0) {
        rotated_[1] = rotated_[n];
        pffft_zreorder(setup_.get(), rotated_, specScratch(), PFFFT_BACKWARD);
        (void)transform_->beginUnorderedBackward(specScratch(), time_, work_);
      }
      (void)transform_->step();
      break;
    case Add: {
      auto *output = output_.data() + ch * outputSize_;
      const float scale = 1.f / n;
      // The six squared Hann windows sum to 9/4. Accumulate only the
      // difference so a frame with no phase change needs no inverse FFT.
      for (auto i = first; i < end; ++i) {
        const auto sample = outputStart_ + i;
        if (sample >= 0) {
          const auto dry = ring[sample & (inputSize_ - 1)] * window_[i];
          output[sample & (outputSize_ - 1)] += (time_[i] * scale - dry) * window_[i] * (4.f / 9.f);
        }
      }
      break;
    }
    }
  }

  // Once all peak frequencies have been estimated the previous spectra
  // are free for the unordered inverse transform.
  float *specScratch() noexcept { return previous_; }

  static double wrap(double turns) noexcept { return turns - std::floor(turns + .5); }
  static Rotation rotation(double turns) noexcept {
    return {static_cast<float>(std::cos(kTau * turns)), static_cast<float>(std::sin(kTau * turns))};
  }

  [[nodiscard]] double peakPhase(std::uint32_t k) const noexcept {
    if (warped_ && step_ == timing_.hop)
      return phase_[k];
    if (!warped_ && (k == 0 || phase_[k] == 0.))
      return 0.;
    double real = 0., imag = 0.;
    for (std::uint32_t ch = 0; ch < channels_; ++ch) {
      const auto index = ch * (timing_.size + 4) + 2 * k;
      const double x = spectra_[index], y = spectra_[index + 1];
      const double u = previous_[index], v = previous_[index + 1];
      real += x * u + y * v;
      imag += y * u - x * v;
    }
    const double q = static_cast<double>(k) / timing_.size;
    const double relative = wrap(std::atan2(imag, real) / kTau - q * step_);
    const double frequency = q + relative / step_;
    if (warped_)
      return wrap(phase_[k] + frequency * (timing_.hop - step_));

    // Bound the shorter arc by two cents at the measured peak frequency.
    constexpr double limit = 1. - .9988454217380301; // 1 - 2^(-2/1200)
    const double movement = limit * std::max(0., frequency) * timing_.hop;
    return phase_[k] - std::clamp(phase_[k], -movement, movement);
  }

  [[nodiscard]] bool transient(std::uint32_t k) const noexcept {
    const float p = std::max({base_[k ? k - 1 : k], base_[k], base_[k + 1 < bins_ ? k + 1 : k]});
    const double floor = p * (2.3 * 2.3) + 1.e-12;
    if (k < highBand_)
      return power_[k] > 4 * floor;
    if (power_[k] > floor)
      return true;
    if (power_[k] <= .015 * floor)
      return false;
    double sum = 0.;
    float maximum = 0.f;
    for (int delta = -5; delta <= 5; ++delta) {
      const int index = static_cast<int>(k) + delta;
      const int count = static_cast<int>(bins_);
      const auto pBin = power_[index < 0       ? -1 - index
                               : index < count ? index
                                               : 2 * count - 1 - index];
      maximum = std::max(maximum, pBin);
      sum += pBin;
    }
    return 11. * maximum <= 4.5 * sum;
  }

  void lock(std::uint32_t k) noexcept {
    // Left-to-right found the preceding peak. Walk back to compare the
    // following one, breaking equidistant ties in favor of the stronger.
    auto peak = owner_[k];
    if (peak == k)
      right_ = k;
    else if (peak == bins_ ||
             (right_ < bins_ &&
              (right_ - k < k - peak || (right_ - k == k - peak && power_[right_] > power_[peak]))))
      peak = right_;
    if (warped_ && base_ && transient(k)) {
      phase_[k] = wrap(k * offset_);
      rotations_[k] = rotation(phase_[k]);
    } else if (!warped_ && power_[peak] <= std::max(noisePower_, maximumPower_ * 1.e-12f)) {
      phase_[k] = 0.;
      rotations_[k] = {1.f, 0.f};
    } else {
      phase_[k] = peakPhase_[peak];
      rotations_[k] = peaks_[peak];
    }
    residual_ |= phase_[k] != 0.;
    if (k == 0 && !residual_ && !warped_)
      synthesize_ = false;
  }

  Timing timing_{0};
  Onsets onsets_;
  std::array<double, kMaxChannels> last_{}, delta_{};
  std::vector<float> input_, output_, window_, history_;
  std::uint32_t inputSize_ = 0, outputSize_ = 0, channels_ = 0, salt_ = 0;
  std::unique_ptr<PFFFT_Setup, decltype(&pffft_destroy_setup)> setup_{nullptr, pffft_destroy_setup};
  std::unique_ptr<dsp::PffftOrderedRealForward> transform_;
  std::unique_ptr<float, decltype(&pffft_aligned_free)> storage_{nullptr, pffft_aligned_free};
  float *work_ = nullptr, *time_ = nullptr, *rotated_ = nullptr;
  float *spectra_ = nullptr, *previous_ = nullptr;
  std::unique_ptr<Schedule> schedule_;
  std::uint32_t forwardSteps_ = 0, inverseSteps_ = 0, slot_ = 0;
  Sample count_ = 0, nextFrame_ = 0, nextSlot_ = 0, synthesis_ = 0, inputStart_ = 0,
         outputStart_ = 0;
  std::array<Sample, kHistory> centers_{};
  std::uint32_t historyIndex_ = 0, historyCount_ = 0, bins_ = 0, highBand_ = 0;
  float *power_ = nullptr, *base_ = nullptr;
  bool warped_ = false, residual_ = false, synthesize_ = false;
  double offset_ = 0., step_ = 0.;
  std::vector<double> phase_, peakPhase_;
  std::vector<Rotation> rotations_, peaks_;
  std::vector<std::uint32_t> owner_;
  std::uint32_t left_ = 0, right_ = 0;
  float maximumPower_ = 0.f, noisePower_ = 0.f;
};

} // namespace effetune::plugins::modulation::swing
#endif
