#include "effetune/kernel.h"
#include "../key_status.h"
#include "PitchCorrectionPluginParams.h"
#include "transport.h"

namespace effetune::plugins::modulation::pitch_correction {

class PitchCorrectionKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::PitchCorrectionPluginParams)

public:
  PitchCorrectionKernel() { params_ = {100, 250, 0, 0, 440}; }
  void setInstanceSalt(std::uint32_t salt) noexcept override { salt_ = salt; }
  void prepare(const PrepareInfo &info) override {
    transport_.reset();
    tracker_.reset();
    unsigned stages = 0;
    float coreRate = info.sampleRate;
    while (coreRate > 48000 && stages < 3) {
      coreRate *= .5F;
      ++stages;
    }
    if (coreRate != 44100 && coreRate != 48000)
      return;
    rate_ = info.sampleRate;
    tracker_ = std::make_unique<Tracker>(coreRate);
    transport_ = std::make_unique<Transport>(coreRate, stages, salt_, *tracker_);
    reset();
  }
  bool preparedSuccessfully() const noexcept override {
    return transport_ && transport_->ready() && tracker_->ready();
  }
  std::uint32_t latencySamples() const noexcept override {
    return transport_ ? transport_->latencySamples() : 0;
  }
  void writeTelemetry(TelemetryWriter &writer) noexcept override {
    writeKeyStatus(writer, static_cast<std::uint32_t>(rate_), latencySamples(),
                   tracker_ ? tracker_->key() : 255);
  }
  void reset() noexcept override {
    if (transport_)
      transport_->reset();
    if (tracker_)
      tracker_->reset();
    channels_ = 0;
  }
  void streamBoundary() noexcept override {
    if (transport_)
      transport_->streamBoundary();
    if (tracker_)
      tracker_->reset(true);
  }

  void process(float *audio, unsigned channels, unsigned frames,
               const ProcessInfo &) noexcept override {
    if (!transport_ || channels == 0 || channels > 2)
      return;
    if (channels_ && channels != channels_)
      reset();
    channels_ = channels;
    tracker_->settings = {
        bounded(params_.amount, 100, 100) * .01F, bounded(params_.speed, 500, 250),
        400 + bounded(params_.reference - 400, 80, 40), int(bounded(params_.scale, 10, 0) + .5f),
        int(bounded(params_.key, 11, 0) + .5f)};
    transport_->push(audio, channels, frames);
  }

private:
  static float bounded(float value, float maximum, float fallback) noexcept {
    return std::isfinite(value) ? std::clamp(value, 0.f, maximum) : fallback;
  }
  std::unique_ptr<Tracker> tracker_;
  std::unique_ptr<Transport> transport_;
  float rate_ = 0;
  unsigned channels_ = 0, salt_ = 0;
};

} // namespace effetune::plugins::modulation::pitch_correction

EFFETUNE_REGISTER_KERNEL(PitchCorrectionPlugin,
                         effetune::plugins::modulation::pitch_correction::PitchCorrectionKernel)
