// Shared pieces of the VST 3 test plug-ins. They are built only with the native tests and
// are never shipped.
#pragma once

#include "pluginterfaces/base/ibstream.h"
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstparameterchanges.h"
#include "pluginterfaces/vst/vstspeaker.h"
#include "public.sdk/source/main/pluginfactory.h"
#include "public.sdk/source/vst/vstaudioeffect.h"
#include "public.sdk/source/vst/vsteditcontroller.h"

#include <atomic>

namespace effetune::vst3test {

using namespace Steinberg;
using namespace Steinberg::Vst;

constexpr int32 kMaxTestChannels = 16;

// The last value of one parameter in a block's input changes, if the block has one.
inline bool lastChange(ProcessData &data, ParamID id, ParamValue &value) {
  const int32 count =
      data.inputParameterChanges ? data.inputParameterChanges->getParameterCount() : 0;
  bool found = false;
  for (int32 i = 0; i < count; ++i) {
    IParamValueQueue *queue = data.inputParameterChanges->getParameterData(i);
    int32 offset = 0;
    if (queue && queue->getParameterId() == id &&
        queue->getPoint(queue->getPointCount() - 1, offset, value) == kResultOk)
      found = true;
  }
  return found;
}

// An effect with one main input and one main output bus that accepts any matching layout of
// 1 to 16 channels and multiplies the input by a gain. The gain is the component state.
class TestEffect : public AudioEffect {
public:
  TestEffect(const FUID &controller, Sample32 gain) : gain_(gain) {
    setControllerClass(controller);
  }

  tresult PLUGIN_API initialize(FUnknown *context) override {
    const tresult result = AudioEffect::initialize(context);
    if (result != kResultOk)
      return result;
    addAudioInput(STR16("Input"), SpeakerArr::kStereo);
    addAudioOutput(STR16("Output"), SpeakerArr::kStereo);
    return kResultOk;
  }

  tresult PLUGIN_API setBusArrangements(SpeakerArrangement *inputs, int32 numIns,
                                        SpeakerArrangement *outputs, int32 numOuts) override {
    // Bus 0 is the main input; later input buses are auxiliary and keep their layout.
    if (numIns < 1 || numOuts != 1)
      return kResultFalse;
    const int32 channels = SpeakerArr::getChannelCount(inputs[0]);
    if (!accepts(channels) || channels != SpeakerArr::getChannelCount(outputs[0]))
      return kResultFalse;
    return AudioEffect::setBusArrangements(inputs, numIns, outputs, numOuts);
  }

  tresult PLUGIN_API canProcessSampleSize(int32 size) override {
    return size == kSample32 ? kResultTrue : kResultFalse;
  }

  tresult PLUGIN_API setState(IBStream *state) override {
    float gain = 0;
    int32 read = 0;
    if (!state || state->read(&gain, sizeof(gain), &read) != kResultOk || read != sizeof(gain))
      return kResultFalse;
    gain_.store(gain, std::memory_order_relaxed);
    return kResultOk;
  }

  tresult PLUGIN_API getState(IBStream *state) override {
    const float gain = gain_.load(std::memory_order_relaxed);
    return state ? state->write(const_cast<float *>(&gain), sizeof(gain), nullptr) : kResultFalse;
  }

  tresult PLUGIN_API process(ProcessData &data) override {
    if (data.numInputs < 1 || data.numOutputs < 1)
      return kResultOk;
    const Sample32 gain = gain_.load(std::memory_order_relaxed);
    const AudioBusBuffers &in = data.inputs[0];
    AudioBusBuffers &out = data.outputs[0];
    const int32 channels = in.numChannels < out.numChannels ? in.numChannels : out.numChannels;
    for (int32 channel = 0; channel < channels; ++channel) {
      const Sample32 *source = in.channelBuffers32[channel];
      Sample32 *target = out.channelBuffers32[channel];
      for (int32 frame = 0; frame < data.numSamples; ++frame)
        target[frame] = source[frame] * gain;
    }
    out.silenceFlags = 0;
    return kResultOk;
  }

protected:
  void setGain(Sample32 gain) { gain_.store(gain, std::memory_order_relaxed); }

  virtual bool accepts(int32 channels) const {
    return channels >= 1 && channels <= kMaxTestChannels;
  }

private:
  std::atomic<Sample32> gain_;
};

} // namespace effetune::vst3test
