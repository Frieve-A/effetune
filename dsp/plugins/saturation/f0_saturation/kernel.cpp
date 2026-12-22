#include "effetune/kernel.h"
#include "F0SaturationPluginParams.h"
#include "effetune/dsp/halfband.h"
#include "effetune/dsp/pffft_incremental.h"
#include "separation.h"
#include <memory>
#include <numbers>
#include <vector>

namespace effetune::plugins::saturation::f0_saturation {

using Settings = generated::F0SaturationPluginParams;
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

struct Interpolator {
  dsp::Halfband2x first, second;
  float power = 0;
  void add(float x, float drive, float bias, float smoothing, std::array<float, 4> &sum) noexcept {
    float a, b;
    first.interpolate(x, a, b);
    std::array<float, 4> up;
    second.interpolate(a, up[0], up[1]);
    second.interpolate(b, up[2], up[3]);
    // Phase 1 is the delayed original sample. Track its power even at low drive
    // so automation into the extended range starts with the current note level.
    power += smoothing * (up[1] * up[1] - power);
    float divisor = drive;
    if (drive > 4.f) {
      // Ease loud notes toward an RMS of 5 at the shaper input to limit aliasing.
      drive /= std::sqrt(1.f + (drive * drive - 16.f) * std::min(power / 25.f, 1.f / 16.f));
      // As tanh approaches a square wave, let its amplitude approach the note's
      // RMS, capped at the original 4x ceiling. The gain is unity at 4x.
      divisor = drive / std::sqrt(1.f + (drive * drive - 16.f) * std::min(power, 1.f / 16.f));
    }
    // Anchor silence at zero using the same effective drive as this note.
    const float offset = bias == 0.f ? 0.f : std::tanh(drive * bias);
    for (int i = 0; i < 4; ++i)
      sum[i] += (std::tanh(drive * (up[i] + bias)) - offset) / divisor - up[i];
  }
};
struct Decimator {
  dsp::Halfband2x high, low;
  float previous = 0;
  float process(const std::array<float, 4> &sum) noexcept {
    // One extra high-rate sample aligns the 378-tap delay with the final decimation phase.
    float half = 0, result = 0;
    for (float x : sum) {
      if (high.decimate(previous, half))
        low.decimate(half, result);
      previous = x;
    }
    return result;
  }
};

class Processor {
  Detector detector_;
  Separator separator_;
  const int wait_, delay_;
  const unsigned factor_, ramp_;
  const float powerSmoothing_;
  std::vector<RateStage> stages_;
  std::vector<Sample> dry_;
  Input input_;
  Voices voices_;
  std::array<std::array<Interpolator, 2>, kVoices> up_;
  std::array<Decimator, 2> down_;
  std::array<Settings, kRing> history_;
  Settings target_{}, current_{};
  unsigned driveLeft_, biasLeft_, mixLeft_, channels_, dryIndex_;
  Time clock_, clean_;
  bool cleanWindow_;

  void advance(Sample &sample, Time t) noexcept {
    for (unsigned c = 0; c < channels_; ++c)
      input_[c][t % kRing] = sample[c];
    detector_.step(t, input_, static_cast<int>(channels_), clean_);
    if (t >= wait_) {
      const int elapsed = static_cast<int>((t - wait_) % separator_.hop);
      const Time center = t - wait_ - elapsed;
      if (!elapsed)
        cleanWindow_ = center - kNyquist >= clean_;
      separator_.step(elapsed, center, input_, static_cast<int>(channels_), detector_, voices_,
                      cleanWindow_);
    }
    const Time source = t - delay_;
    const auto &shape = history_[(source - 47) & (kRing - 1)];
    const float mix = history_[(source - 94) & (kRing - 1)].mix * .01f;
    std::array<std::array<float, 4>, 2> sum{};
    for (int j = 0; j < kVoices; ++j) {
      auto &v = voices_[j];
      if (!v.id)
        continue;
      for (unsigned c = 0; c < channels_; ++c) {
        auto &value = v.overlap[c][source & 8191];
        up_[j][c].add(value, shape.drive, shape.bias, powerSmoothing_, sum[c]);
        value = 0;
      }
      if (source >= v.until) {
        v.id = 0;
        for (auto &channel : up_[j])
          channel.power = 0;
      }
    }
    for (unsigned c = 0; c < channels_; ++c)
      sample[c] = mix * down_[c].process(sum[c]);
  }

public:
  Processor(int rate, unsigned stages, unsigned salt)
      : detector_(rate, salt), separator_(rate, salt),
        wait_(
            std::max(kNyquist, detector_.half + 6 * detector_.period + (detector_.period + 1) / 2)),
        delay_(kNyquist + wait_ + separator_.hop), factor_(1u << stages),
        ramp_(rate * factor_ / 100), powerSmoothing_(1.f / (.020f * rate)), stages_(stages),
        dry_(factor_ * (delay_ + 94) + 126 * (factor_ - 1)) {
    reset();
  }
  bool ready() const noexcept { return detector_.fft.valid() && separator_.fft.valid(); }
  unsigned latency() const noexcept { return static_cast<unsigned>(dry_.size()); }
  void reset() noexcept {
    for (auto &stage : stages_)
      stage = {};
    std::fill(dry_.begin(), dry_.end(), Sample{});
    for (auto &row : input_)
      row.fill(0);
    for (auto &v : voices_) {
      v.id = 0;
      for (auto &row : v.overlap)
        row.fill(0);
    }
    for (auto &row : up_)
      row = {};
    down_ = {};
    detector_.reset();
    clock_ = channels_ = dryIndex_ = driveLeft_ = biasLeft_ = mixLeft_ = 0;
    clean_ = -kRing;
  }
  void streamBoundary() noexcept { clean_ = (clock_ + 126 * (factor_ - 1)) / factor_; }
  void process(float *audio, unsigned channels, unsigned frames,
               const Settings &settings) noexcept {
    if (channels_ && channels_ != channels)
      reset();
    channels_ = channels;
    const float drive = std::isfinite(settings.drive) ? std::clamp(settings.drive, 1.f, 64.f) : 2.f;
    const float bias = std::isfinite(settings.bias) ? std::clamp(settings.bias, -.3f, .3f) : 0.f;
    const float mix = std::isfinite(settings.mix) ? std::clamp(settings.mix, 0.f, 100.f) : 50.f;
    if (!clock_) {
      target_ = current_ = {drive, bias, mix};
      history_.fill(current_);
    }
    if (drive != target_.drive) {
      target_.drive = drive;
      driveLeft_ = ramp_;
    }
    if (bias != target_.bias) {
      target_.bias = bias;
      biasLeft_ = ramp_;
    }
    if (mix != target_.mix) {
      target_.mix = mix;
      mixLeft_ = ramp_;
    }
    const unsigned offset = 62 * (factor_ - 1);
    for (unsigned i = 0; i < frames; ++i) {
      if (driveLeft_)
        current_.drive += (drive - current_.drive) / driveLeft_--;
      if (biasLeft_)
        current_.bias += (bias - current_.bias) / biasLeft_--;
      if (mixLeft_)
        current_.mix += (mix - current_.mix) / mixLeft_--;
      if ((clock_ + offset) % factor_ == 0)
        history_[((clock_ + offset) / factor_) % kRing] = current_;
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
        advance(difference, (clock_ >> level) - 1);
      else
        difference = stages_[level].second;
      while (level)
        stages_[--level].interpolate(difference, channels);
      for (unsigned c = 0; c < channels; ++c)
        audio[c * frames + i] = clock_ > latency() ? dry[c] + difference[c] : 0;
    }
  }
};
class F0SaturationKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::F0SaturationPluginParams)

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
      processor_ = std::make_unique<Processor>(static_cast<int>(rate), stages, salt_);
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
} // namespace effetune::plugins::saturation::f0_saturation

EFFETUNE_REGISTER_KERNEL(F0SaturationPlugin,
                         effetune::plugins::saturation::f0_saturation::F0SaturationKernel)
