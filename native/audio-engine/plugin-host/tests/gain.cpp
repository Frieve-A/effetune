// Gain test effect: multiplies every channel by its gain, 0.5 by default. The gain is the
// component state and parameter 0, whose normalized value is the gain itself.
#include "test_plugin.h"

#include <cstdio>

namespace {
using namespace effetune::vst3test;

const FUID kProcessor(0xEFFE7E01, 0x00000000, 0x00000000, 0x00000001);
const FUID kController(0xEFFE7E01, 0x00000000, 0x00000000, 0x00000002);
constexpr Sample32 kGain = 0.5f;
constexpr ParamID kGainParam = 0;

class GainEffect : public TestEffect {
public:
  GainEffect() : TestEffect(kController, kGain) {}

  // An inactive sidechain, as many products declare.
  tresult PLUGIN_API initialize(FUnknown *context) override {
    const tresult result = TestEffect::initialize(context);
    if (result == kResultOk)
      addAudioInput(STR16("Sidechain"), SpeakerArr::kStereo, kAux, 0);
    return result;
  }

  tresult PLUGIN_API process(ProcessData &data) override {
    ParamValue value = 0;
    if (lastChange(data, kGainParam, value))
      setGain(Sample32(value));
    // Products read the sidechain buffers even while the bus is inactive, so the host must
    // pass every bus; without them the output stays unwritten.
    if (data.numInputs != 2 || data.inputs[1].numChannels != 2 || !data.inputs[1].channelBuffers32)
      return kResultOk;
    return TestEffect::process(data);
  }
};

class GainController : public EditController {
public:
  tresult PLUGIN_API initialize(FUnknown *context) override {
    const tresult result = EditController::initialize(context);
    if (result == kResultOk) {
      parameters.addParameter(STR16("Gain"), STR16("x"), 0, kGain, ParameterInfo::kCanAutomate,
                              kGainParam);
      // Plug-ins print to stdout; the host keeps that text out of its frames.
      std::fputs("EffeTune Test Gain: controller ready\n", stdout);
      std::fflush(stdout);
      // Parameters the generic UI cannot show stay out of the list.
      parameters.addParameter(STR16("Proxy"), nullptr, 0, 0, 0, kGainParam + 1);
      parameters.addParameter(STR16("Hidden"), nullptr, 0, 0,
                              ParameterInfo::kCanAutomate | ParameterInfo::kIsHidden,
                              kGainParam + 2);
    }
    return result;
  }

  tresult PLUGIN_API setComponentState(IBStream *state) override {
    float gain = 0;
    int32 read = 0;
    if (!state || state->read(&gain, sizeof(gain), &read) != kResultOk || read != sizeof(gain))
      return kResultFalse;
    return setParamNormalized(kGainParam, gain);
  }
};

FUnknown *createProcessor(void *) { return static_cast<IAudioProcessor *>(new GainEffect); }

FUnknown *createGainController(void *) {
  return static_cast<IEditController *>(new GainController);
}
} // namespace

BEGIN_FACTORY("EffeTune Test", "", "", PFactoryInfo::kUnicode)
DEF_VST3_CLASS("EffeTune Test Gain", "Fx", Vst::kDistributable, "1.0.0",
               INLINE_UID_FROM_FUID(kProcessor), createProcessor, INLINE_UID_FROM_FUID(kController),
               createGainController)
END_FACTORY
