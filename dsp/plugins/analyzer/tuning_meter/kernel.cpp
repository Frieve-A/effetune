#include "effetune/kernel.h"
#include "TuningMeterPluginParams.h"
#include "binary_io.h"
#include "effetune/dsp/pffft_incremental.h"
#include "effetune/dsp/stage_scheduler.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <vector>

namespace effetune::plugins::analyzer {
namespace {
using dsp::PffftOrderedRealForward;
constexpr std::uint32_t kMaxSlots = 2048u, kBins = 100u, kTaps = 25u;
using Schedule = dsp::StageSchedule<16384u, kMaxSlots>;
enum Stage : std::uint8_t {
  Capture,
  ForwardBegin,
  Forward,
  Fold,
  Power,
  Accumulate,
  Smooth,
  Publish
};
struct AlignedDeleter {
  void operator()(float *p) const noexcept { pffft_aligned_free(p); }
};
struct SetupDeleter {
  void operator()(PFFFT_Setup *p) const noexcept { pffft_destroy_setup(p); }
};
using Buffer = std::unique_ptr<float, AlignedDeleter>;
constexpr double kPi = 3.14159265358979323846;
// PFFFT finishes a transform with two steps over all bins, which bounds the load per slot.
constexpr std::uint32_t kMinimumTransform = 2048u;
constexpr double kWindowSeconds = .34, kHopSeconds = .085;
constexpr double kLowHz = 100.0, kHighHz = 2000.0;
// Peaks more than 60 dB below the strongest one in the band are ignored.
constexpr double kPeakPowerRatio = 1e-6;
constexpr double kSmoothingCents = 6.0;
// Peak excess that unrelated frequencies reach by chance, in units of 1 / sqrt(peak count).
constexpr double kChanceExcess = 6.0;
// Excess over the mean density at which the confidence reaches 50 %.
constexpr double kHalfConfidenceExcess = .2;
constexpr std::uint32_t kHeaderBytes = 36u, kPayloadBytes = kHeaderBytes + 4u * kBins;
constexpr std::uint32_t kPending = 4u;
struct Complex {
  float re = 0.0F, im = 0.0F;
};
double bounded(float value, double lo, double hi, double fallback) noexcept {
  if (!std::isfinite(value))
    return fallback;
  return value < lo ? lo : (value > hi ? hi : value);
}
} // namespace

// Folds the spectral peaks of a mix onto one semitone and tracks where they concentrate.
class TuningMeterKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::TuningMeterPluginParams)
public:
  void prepare(const PrepareInfo &info) override {
    ready_ = false;
    rate_ = std::isfinite(info.sampleRate) && info.sampleRate > 0 ? info.sampleRate : 48000.0;
    slot_samples_ = 16u;
    while (rate_ * kHopSeconds > .99 * slot_samples_ * kMaxSlots)
      slot_samples_ *= 2u;
    const auto slots =
        static_cast<std::uint32_t>(std::ceil(rate_ * kHopSeconds / slot_samples_ - .5));
    hop_ = (slots ? slots : 1u) * slot_samples_;
    window_ = static_cast<std::uint32_t>(std::ceil(rate_ * kWindowSeconds));
    size_ = 128u;
    while (size_ < window_)
      size_ *= 2u;
    bin_hz_ = rate_ / size_;
    first_bin_ = std::max(2u, static_cast<std::uint32_t>(kLowHz / bin_hz_));
    last_bin_ = std::min(size_ / 2u - 1u, static_cast<std::uint32_t>(kHighHz / bin_hz_));
    if (last_bin_ < first_bin_)
      last_bin_ = first_bin_;
    transform_ = size_;
    while (transform_ > kMinimumTransform && transform_ / 4u > last_bin_ + 1u)
      transform_ /= 2u;
    stride_ = size_ / transform_;
    forward_.reset();
    setup_.reset(pffft_new_setup(static_cast<int>(transform_), PFFFT_REAL));
    if (!setup_)
      return;
    forward_ = std::make_unique<PffftOrderedRealForward>(setup_.get());
    if (!forward_->valid())
      return;
    for (auto &buffer : buffers_) {
      buffer.reset(static_cast<float *>(
          pffft_aligned_malloc(static_cast<std::size_t>(transform_) * sizeof(float))));
      if (!buffer)
        return;
    }
    ring_.resize(window_ + hop_ + slot_samples_);
    hann_.resize(window_);
    for (auto i = 0u; i < window_; ++i)
      hann_[i] = static_cast<float>(.5 - .5 * std::cos(2.0 * kPi * i / window_));
    power_.assign(last_bin_ + 2u, 0.0F);
    folded_.assign(power_.size(), {});
    twiddle_.resize(power_.size());
    for (auto bin = 0u; bin < twiddle_.size(); ++bin) {
      const double angle = 2.0 * kPi * bin / size_;
      twiddle_[bin] = {static_cast<float>(std::cos(angle)), static_cast<float>(-std::sin(angle))};
    }
    double sum = 0.0;
    for (auto i = 0u; i < kTaps; ++i) {
      taps_[i] = std::exp(-.5 * (i / kSmoothingCents) * (i / kSmoothingCents));
      sum += i == 0u ? taps_[i] : 2.0 * taps_[i];
    }
    for (auto &tap : taps_)
      tap /= sum;

    schedule_ = std::make_unique<Schedule>();
    schedule_->clear();
    const auto range = [&](Stage stage, std::uint32_t first, std::uint32_t last, std::uint32_t step,
                           std::uint32_t weight, std::uint32_t phase = 0u) {
      for (auto begin = first; begin < last; begin += step) {
        const auto end = std::min(begin + step, last);
        schedule_->addStage(stage, phase, begin, end, (end - begin) * weight);
      }
    };
    // Decimation in time: one short transform per phase, folded into the measured band only.
    for (auto phase = stride_; phase-- > 0u;) {
      range(Capture, 0u, transform_, 128u, 2u, phase);
      schedule_->addStage(ForwardBegin, 0u, 0u, 0u, 1u);
      for (int i = 0; i < forward_->stepCount(); ++i)
        schedule_->addStage(Forward, 0u, 0u, 0u, 256u);
      range(Fold, first_bin_ - 1u, last_bin_ + 2u, 64u, 3u);
    }
    range(Power, first_bin_ - 1u, last_bin_ + 2u, 64u, 3u);
    range(Accumulate, first_bin_, last_bin_ + 1u, 32u, 16u);
    range(Smooth, 0u, kBins, 5u, 64u);
    schedule_->addStage(Publish, 0u, 0u, 0u, 512u);
    ready_ = schedule_->partition(hop_ / slot_samples_);
    sync_ = true;
    reset();
  }
  bool preparedSuccessfully() const noexcept override { return ready_; }
  void reset() noexcept override {
    if (++generation_ == 0u)
      ++generation_;
    std::fill(ring_.begin(), ring_.end(), 0.0F);
    histogram_.fill(0.0);
    density_.fill(0.0);
    weight_ = weight_square_ = 0.0;
    position_ = filled_ = frame_index_ = pending_read_ = pending_count_ = 0u;
    until_hop_ = hop_;
    until_slot_ = slot_samples_;
    slot_ = 0u;
    active_ = false;
    channels_ = 0u;
  }
  void process(float *audio, std::uint32_t channels, std::uint32_t frames,
               const ProcessInfo &info) noexcept override {
    if (!ready_ || !audio || channels == 0u)
      return;
    synchronize();
    if (channels_ != 0u && channels_ != channels)
      reset();
    channels_ = channels;
    const auto capacity = static_cast<std::uint32_t>(ring_.size());
    for (std::uint32_t i = 0u; i < frames; ++i) {
      const float left = std::isfinite(audio[i]) ? audio[i] : 0.0F;
      const float right =
          channels > 1u ? (std::isfinite(audio[frames + i]) ? audio[frames + i] : 0.0F) : left;
      ring_[position_] = left * .5F + right * .5F;
      if (++position_ == capacity)
        position_ = 0u;
      if (filled_ < window_)
        ++filled_;
      if (active_ && --until_slot_ == 0u) {
        for (auto index = schedule_->slotBegin(slot_); index < schedule_->slotEnd(slot_); ++index)
          runStage(schedule_->stage(index));
        active_ = ++slot_ < hop_ / slot_samples_;
        until_slot_ = slot_samples_;
      }
      if (--until_hop_ == 0u) {
        origin_ = position_ >= window_ ? position_ - window_ : position_ + capacity - window_;
        time_ = info.timeSeconds + static_cast<double>(i + 1u) / rate_;
        ++frame_index_;
        energy_ = 0.0;
        std::fill(folded_.begin(), folded_.end(), Complex{});
        silent_ = filled_ < window_;
        active_ = true;
        slot_ = 0u;
        until_slot_ = slot_samples_;
        until_hop_ = hop_;
      }
    }
  }
  void writeTelemetry(TelemetryWriter &writer) noexcept override {
    while (pending_count_) {
      if (!writer.write(39u, 1u, pending_[pending_read_].data(), kPayloadBytes))
        return;
      pending_read_ = (pending_read_ + 1u) % kPending;
      --pending_count_;
    }
  }

private:
  void synchronize() noexcept {
    if (!sync_ && !paramsDirty())
      return;
    sync_ = false;
    reference_ = bounded(params_.referenceA4, 400, 480, 440);
    decay_ = std::exp(-(hop_ / rate_) / bounded(params_.averagingSeconds, 2, 60, 10));
  }
  void runStage(const dsp::SchedulerStage &stage) noexcept {
    auto *samples = buffers_[0].get();
    auto *spectrum = buffers_[1].get();
    if (silent_ && stage.kind != Publish)
      return; // The last reading is held while there is nothing to measure.
    switch (stage.kind) {
    case Capture: {
      const auto capacity = static_cast<std::uint32_t>(ring_.size());
      float energy = 0.0F;
      for (auto i = stage.begin; i < stage.end; ++i) {
        const auto offset = i * stride_ + stage.channel;
        if (offset >= window_) {
          samples[i] = 0.0F;
          continue;
        }
        const auto at = origin_ + offset;
        const float value = ring_[at < capacity ? at : at - capacity];
        energy += value * value;
        samples[i] = value * hann_[offset];
      }
      energy_ += energy;
      break;
    }
    case ForwardBegin:
      static_cast<void>(forward_->begin(samples, spectrum, buffers_[2].get()));
      break;
    case Forward:
      static_cast<void>(forward_->step());
      break;
    case Fold:
      for (auto bin = stage.begin; bin < stage.end; ++bin) {
        const auto [re, im] = folded_[bin];
        const auto [cosine, sine] = twiddle_[bin];
        folded_[bin] = {re * cosine - im * sine + spectrum[2u * bin],
                        re * sine + im * cosine + spectrum[2u * bin + 1u]};
      }
      break;
    case Power:
      if (stage.begin == first_bin_ - 1u) {
        silent_ = !(energy_ / window_ >= 2.511886431509582e-10) || !std::isfinite(energy_);
        band_power_ = 0.0F;
        if (silent_)
          return;
      }
      for (auto bin = stage.begin; bin < stage.end; ++bin) {
        const auto [re, im] = folded_[bin];
        const float power = re * re + im * im;
        power_[bin] = power;
        band_power_ = power > band_power_ ? power : band_power_;
      }
      break;
    case Accumulate:
      if (stage.begin == first_bin_) {
        for (auto &value : histogram_)
          value *= decay_;
        weight_ *= decay_;
        weight_square_ *= decay_;
      }
      accumulate(stage.begin, stage.end);
      break;
    case Smooth:
      for (auto bin = stage.begin; bin < stage.end; ++bin) {
        double sum = taps_[0] * histogram_[bin];
        for (auto tap = 1u; tap < kTaps; ++tap)
          sum += taps_[tap] *
                 (histogram_[(bin + tap) % kBins] + histogram_[(bin + kBins - tap) % kBins]);
        density_[bin] = sum;
      }
      break;
    case Publish:
      publish();
      break;
    }
  }
  void accumulate(std::uint32_t begin, std::uint32_t end) noexcept {
    const auto threshold = static_cast<float>(band_power_ * kPeakPowerRatio);
    for (auto bin = begin; bin < end; ++bin) {
      const float center = power_[bin];
      if (!(center > threshold && center > power_[bin - 1u] && center >= power_[bin + 1u]))
        continue;
      const double a = std::log(power_[bin - 1u] + 1e-30), b = std::log(center + 1e-30),
                   c = std::log(power_[bin + 1u] + 1e-30);
      const double curvature = a - 2.0 * b + c;
      const double frequency = (bin + (curvature < 0.0 ? .5 * (a - c) / curvature : 0.0)) * bin_hz_;
      const double semitones = 12.0 * std::log2(frequency / 440.0);
      const double place = (semitones - std::floor(semitones)) * kBins;
      const auto index = static_cast<std::uint32_t>(place);
      const double fraction = place - index;
      // The square root of the amplitude keeps quiet partials useful beside loud ones.
      const double amplitude = std::sqrt(center), weight = std::sqrt(amplitude);
      histogram_[index % kBins] += weight * (1.0 - fraction);
      histogram_[(index + 1u) % kBins] += weight * fraction;
      weight_ += weight;
      weight_square_ += amplitude;
    }
  }
  void publish() noexcept {
    std::uint32_t best = 0u;
    for (auto bin = 1u; bin < kBins; ++bin)
      best = density_[bin] > density_[best] ? bin : best;
    const double peak = density_[best];
    double cents = 0.0, confidence = 0.0;
    if (peak > 0.0 && weight_ > 0.0) {
      const double a = density_[(best + kBins - 1u) % kBins], c = density_[(best + 1u) % kBins];
      const double curvature = a - 2.0 * peak + c;
      const double offset = curvature < 0.0 ? .5 * (a - c) / curvature : 0.0;
      cents = best + offset - 1200.0 * std::log2(reference_ / 440.0);
      cents -= 100.0 * std::floor(cents / 100.0 + .5);
      const double excess =
          peak * kBins / weight_ - 1.0 - kChanceExcess * std::sqrt(weight_square_) / weight_;
      confidence = excess > 0.0 ? excess / (excess + kHalfConfidenceExcess) : 0.0;
    }
    const bool valid = confidence > 0.0;
    if (pending_count_ == kPending) {
      pending_read_ = (pending_read_ + 1u) % kPending;
      --pending_count_;
    }
    auto *payload = pending_[(pending_read_ + pending_count_) % kPending].data();
    binary_io::writeF32(payload, static_cast<float>(rate_));
    binary_io::writeF32(payload + 4u, static_cast<float>(time_));
    binary_io::writeF32(payload + 8u, static_cast<float>(hop_ / rate_));
    binary_io::writeU32(payload + 12u, frame_index_);
    binary_io::writeU32(payload + 16u, generation_);
    binary_io::writeF32(payload + 20u,
                        valid ? static_cast<float>(reference_ * std::exp2(cents / 1200.0)) : 0.0F);
    binary_io::writeF32(payload + 24u, valid ? static_cast<float>(cents) : 0.0F);
    binary_io::writeF32(payload + 28u, static_cast<float>(confidence));
    binary_io::writeU16(payload + 32u, valid ? 1u : 0u);
    binary_io::writeU16(payload + 34u, static_cast<std::uint16_t>(kBins));
    for (auto bin = 0u; bin < kBins; ++bin)
      binary_io::writeF32(payload + kHeaderBytes + 4u * bin,
                          peak > 0.0 ? static_cast<float>(density_[bin] / peak) : 0.0F);
    ++pending_count_;
  }
  std::unique_ptr<PFFFT_Setup, SetupDeleter> setup_;
  std::unique_ptr<PffftOrderedRealForward> forward_;
  std::array<Buffer, 3> buffers_;
  std::unique_ptr<Schedule> schedule_;
  std::vector<float> ring_, hann_, power_;
  std::vector<Complex> folded_, twiddle_;
  std::array<double, kTaps> taps_{};
  // Histogram bins are cents above the semitone grid of A4 = 440 Hz.
  std::array<double, kBins> histogram_{}, density_{};
  std::array<std::array<std::uint8_t, kPayloadBytes>, kPending> pending_{};
  double rate_ = 48000, bin_hz_ = 0, reference_ = 440, decay_ = 0, energy_ = 0, time_ = 0;
  double weight_ = 0, weight_square_ = 0;
  float band_power_ = 0;
  std::uint32_t window_ = 0, size_ = 0, transform_ = 0, stride_ = 1;
  std::uint32_t hop_ = 16, slot_samples_ = 16, first_bin_ = 0, last_bin_ = 0;
  std::uint32_t position_ = 0, origin_ = 0, filled_ = 0, until_hop_ = 16, until_slot_ = 16,
                slot_ = 0;
  std::uint32_t frame_index_ = 0, generation_ = 0, channels_ = 0, pending_read_ = 0,
                pending_count_ = 0;
  bool ready_ = false, sync_ = true, active_ = false, silent_ = true;
};
static_assert(sizeof(TuningMeterKernel) <= 8192u);
} // namespace effetune::plugins::analyzer
EFFETUNE_REGISTER_KERNEL(TuningMeterPlugin, effetune::plugins::analyzer::TuningMeterKernel)
