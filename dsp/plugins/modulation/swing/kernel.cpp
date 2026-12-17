#include "effetune/kernel.h"
#include "SwingPluginParams.h"
#include "audio.h"
#include "tracker.h"

#include <algorithm>
#include <cmath>
#include <cstdint>

namespace effetune::plugins::modulation {

class SwingKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::SwingPluginParams)

public:
  void prepare(const PrepareInfo &info) override {
    ready_ = false;
    limits_ = info;
    channels_ = 0;
    ready_ = renderer_.prepare(info) && tracker_.prepare(info.sampleRate);
  }

  [[nodiscard]] bool preparedSuccessfully() const noexcept override { return ready_; }
  [[nodiscard]] std::uint32_t latencySamples() const noexcept override {
    return ready_ ? renderer_.latencySamples() : 0;
  }

  void setInstanceSalt(std::uint32_t salt) noexcept override {
    renderer_.setInstanceSalt(salt);
    tracker_.setInstanceSalt(salt);
  }

  et_status setMidiTransportMap(const et_midi_transport_point *points,
                                std::uint32_t count) noexcept override {
    return tracker_.setMidiTransportMap(points, count);
  }

  et_status setMidiTransport(std::uint64_t frame, double seconds, double speed, double duration,
                             std::uint32_t flags) noexcept override {
    return tracker_.setMidiTransport({frame, seconds, speed, duration, flags});
  }

  void reset() noexcept override {
    channels_ = 0;
    renderer_.reset();
    tracker_.reset();
  }

  void process(float *audio, std::uint32_t channels, std::uint32_t frames,
               const ProcessInfo &info) noexcept override {
    if (!ready_ || !audio || !channels || channels > limits_.maxChannels || !frames ||
        frames > limits_.maxFrames)
      return;
    if (channels_ && channels_ != channels)
      reset();
    channels_ = channels;
    swing::Amounts amounts{params_.quarterNote, params_.eighthNote, params_.sixteenthNote};
    for (float &value : amounts)
      value = std::isfinite(value) ? std::clamp(value, -12.5f, 12.5f) : 0.f;
    tracker_.beginBlock(info.rhythmAnalysis, info.timeSeconds, frames, channels);
    renderer_.process(audio, channels, frames, amounts, tracker_);
    tracker_.endBlock();
  }

private:
  swing::Renderer renderer_;
  swing::Tracker tracker_;
  PrepareInfo limits_{};
  std::uint32_t channels_ = 0;
  bool ready_ = false;
};

static_assert(sizeof(SwingKernel) <= 16384u);

} // namespace effetune::plugins::modulation

EFFETUNE_REGISTER_KERNEL(SwingPlugin, effetune::plugins::modulation::SwingKernel)
