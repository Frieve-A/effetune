// Latency test effect. It delays every channel by the latency L it reports. L is the component
// state; the controller asks the host to restart with kLatencyChanged when the state changes it.
#include "test_plugin.h"

#include <vector>

namespace {
using namespace effetune::vst3test;

const FUID kProcessor(0xEFFE7E02, 0x00000000, 0x00000000, 0x00000001);
const FUID kController(0xEFFE7E02, 0x00000000, 0x00000000, 0x00000002);
constexpr int32 kDefaultLatency = 64;
constexpr int32 kMaxLatency = 48000;

int32 readLatency(IBStream *state) {
  int32 latency = -1, read = 0;
  if (!state || state->read(&latency, sizeof(latency), &read) != kResultOk ||
      read != sizeof(latency) || latency < 0 || latency > kMaxLatency)
    return -1;
  return latency;
}

class LatencyEffect : public TestEffect {
public:
  LatencyEffect() : TestEffect(kController, 1.0f) {}

  // A new latency takes effect when the host reactivates the plug-in.
  tresult PLUGIN_API setState(IBStream *state) override {
    const int32 latency = readLatency(state);
    if (latency < 0)
      return kResultFalse;
    pending_ = latency;
    return kResultOk;
  }

  tresult PLUGIN_API getState(IBStream *state) override {
    return state ? state->write(&pending_, sizeof(pending_), nullptr) : kResultFalse;
  }

  uint32 PLUGIN_API getLatencySamples() override { return uint32(latency_); }

  tresult PLUGIN_API setActive(TBool state) override {
    if (state) {
      latency_ = pending_;
      lines_.assign(kMaxTestChannels, std::vector<Sample32>(std::size_t(latency_), 0.f));
      position_ = 0;
    }
    return TestEffect::setActive(state);
  }

  tresult PLUGIN_API process(ProcessData &data) override {
    if (data.numInputs < 1 || data.numOutputs < 1 || !latency_)
      return TestEffect::process(data);
    const AudioBusBuffers &in = data.inputs[0];
    AudioBusBuffers &out = data.outputs[0];
    const int32 channels = in.numChannels < out.numChannels ? in.numChannels : out.numChannels;
    int32 position = position_;
    for (int32 channel = 0; channel < channels; ++channel) {
      std::vector<Sample32> &line = lines_[std::size_t(channel)];
      const Sample32 *source = in.channelBuffers32[channel];
      Sample32 *target = out.channelBuffers32[channel];
      position = position_;
      for (int32 frame = 0; frame < data.numSamples; ++frame) {
        const Sample32 sample = source[frame];
        target[frame] = line[std::size_t(position)];
        line[std::size_t(position)] = sample;
        if (++position == latency_)
          position = 0;
      }
    }
    position_ = position;
    out.silenceFlags = 0;
    return kResultOk;
  }

private:
  int32 pending_ = kDefaultLatency;
  int32 latency_ = 0;
  int32 position_ = 0;
  std::vector<std::vector<Sample32>> lines_;
};

class LatencyController : public EditController {
public:
  tresult PLUGIN_API setComponentState(IBStream *state) override {
    const int32 latency = readLatency(state);
    if (latency < 0)
      return kResultFalse;
    if (latency != latency_) {
      latency_ = latency;
      if (componentHandler)
        componentHandler->restartComponent(kLatencyChanged);
    }
    return kResultOk;
  }

private:
  int32 latency_ = kDefaultLatency;
};

FUnknown *createProcessor(void *) { return static_cast<IAudioProcessor *>(new LatencyEffect); }

FUnknown *createLatencyController(void *) {
  return static_cast<IEditController *>(new LatencyController);
}
} // namespace

BEGIN_FACTORY("EffeTune Test", "", "", PFactoryInfo::kUnicode)
DEF_VST3_CLASS("EffeTune Test Latency", "Fx", Vst::kDistributable, "1.0.0",
               INLINE_UID_FROM_FUID(kProcessor), createProcessor, INLINE_UID_FROM_FUID(kController),
               createLatencyController)
END_FACTORY
