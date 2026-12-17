#include "effetune/kernel.h"
#include "../../analyzer/note_spectrogram/spectral_analysis.h"
#include "../key_status.h"
#include "ModeSwapPluginParams.h"
#include "transport.h"

namespace effetune::plugins::modulation::mode_swap {

class ModeSwapKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::ModeSwapPluginParams)

public:
  void setInstanceSalt(std::uint32_t salt) noexcept override { salt_ = salt; }
  void prepare(const PrepareInfo &info) override {
    transport_.reset();
    analysis_.reset();
    unsigned stages = 0;
    float coreRate = info.sampleRate;
    while (coreRate > 48000 && stages < 3) {
      coreRate *= .5F;
      ++stages;
    }
    if (coreRate != 44100 && coreRate != 48000)
      return;
    rate_ = info.sampleRate;
    transport_ = std::make_unique<Transport>(coreRate, stages, salt_);
    analysis_ = std::make_unique<analyzer::SpectralAnalysis>();
    analysis_->configure(28, 91, true);
    analysis_->prepare({coreRate, 1u, 1u});
    reset();
  }
  bool preparedSuccessfully() const noexcept override {
    return transport_ && transport_->ready() && analysis_->ready();
  }
  std::uint32_t latencySamples() const noexcept override {
    return transport_ ? transport_->latencySamples() : 0;
  }
  void writeTelemetry(TelemetryWriter &writer) noexcept override {
    writeKeyStatus(writer, static_cast<std::uint32_t>(rate_), latencySamples(),
                   automatic_ ? key_ : kUnknown);
  }
  void reset() noexcept override {
    if (transport_)
      transport_->reset();
    if (analysis_)
      analysis_->reset(1);
    channels_ = 0;
    automatic_ = true;
    restart_ = false;
    key_ = kUnknown;
  }
  void streamBoundary() noexcept override {
    if (transport_)
      transport_->streamBoundary();
    if (analysis_ && automatic_) {
      analysis_->restartChordKey();
      // ChordFold may already have run for the next pending commit.
      restart_ = true;
      key_ = kUnknown;
    }
  }

  void process(float *audio, unsigned channels, unsigned frames,
               const ProcessInfo &info) noexcept override {
    if (!transport_ || channels == 0 || channels > 2)
      return;
    if (channels_ && channels != channels_)
      reset();
    channels_ = channels;
    const int mode = bounded(params_.inputMode, 2);
    if (!mode && !automatic_) {
      analysis_->reset(1);
      key_ = kUnknown;
      restart_ = false;
    }
    automatic_ = mode == 0;
    if (!automatic_)
      key_ = bounded(params_.key, 11) + (mode - 1) * 12;
    // The analyzer consumes the same unmodified, band-limited samples as the
    // transform. Each commit is available on its exact tick, before mask inference.
    transport_->push(audio, channels, frames, bounded(params_.minorScale, kMelodic),
                     [&](const auto &sample, unsigned offset) {
                       if (automatic_) {
                         float mono = channels == 2 ? .5F * sample[0] + .5F * sample[1] : sample[0];
                         analysis_->process(
                             &mono, 1, 1, {info.timeSeconds + offset / static_cast<double>(rate_)});
                         if (analysis_->view().count) {
                           const auto value = analysis_->chordKeyHead().result()[6];
                           if (value == kUnknown)
                             restart_ = false;
                           if (!restart_)
                             key_ = value;
                         }
                       }
                       return key_;
                     });
  }

private:
  static int bounded(float value, int maximum) noexcept {
    return std::isfinite(value)
               ? static_cast<int>(std::clamp(value, 0.0F, static_cast<float>(maximum)) + .5F)
               : 0;
  }
  std::unique_ptr<Transport> transport_;
  std::unique_ptr<analyzer::SpectralAnalysis> analysis_;
  float rate_ = 0;
  unsigned channels_ = 0, salt_ = 0;
  int key_ = kUnknown;
  bool automatic_ = true, restart_ = false;
};

} // namespace effetune::plugins::modulation::mode_swap

EFFETUNE_REGISTER_KERNEL(ModeSwapPlugin, effetune::plugins::modulation::mode_swap::ModeSwapKernel)
