// Instrument test plug-in with an event input and a stereo output. The root unit has a program
// list whose program-change parameter selects the program, and the program index is the
// component state.
// Each note is a DC voice on the left channel at its velocity that starts exactly at the event's
// sample offset, decays by kDecay per sample after its note-off and ends below kEnd. Stopping
// processing ends every voice. While a voice exists the right channel reports what the block
// saw, one value per frame (Observation), so that the output is silent once the voices end.
// The controller maps CC 7 to kVolume and pitch bend to kBend on MIDI channel 1; program
// changes reach the program list through its kIsProgramChange flag.
#include "test_plugin.h"

#include "pluginterfaces/vst/ivstevents.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/ivstunits.h"

namespace {
using namespace effetune::vst3test;

const FUID kProcessor(0xEFFE7E03, 0x00000000, 0x00000000, 0x00000001);
const FUID kController(0xEFFE7E03, 0x00000000, 0x00000000, 0x00000002);
constexpr ProgramListID kProgramList = 100;
constexpr int32 kPrograms = 3;
constexpr ParamID kVolume = 10;
constexpr ParamID kBend = 11;
constexpr ParamID kFirstMacro = 1000;
constexpr ParamID kMacros = 5000;
constexpr int32 kMaxVoices = 64;
constexpr Sample32 kDecay = 0.97f;
constexpr Sample32 kEnd = 1e-7f;
// ControllerNumbers of ivstmidicontrollers.h, which the vendored SDK does not carry.
constexpr CtrlNumber kCtrlVolume = 7;
constexpr CtrlNumber kPitchBend = 129;

// Right-channel frames of the observation; vst3_proxy_tests.cpp reads the same layout.
enum Observation : int32 {
  kTempo,   // tempo / 1000, or -1 without a valid tempo
  kPpq,     // musical position in quarter notes, or -1
  kPlaying, // 1 while the transport plays
  kVolumeValue,
  kProgram, // program / 10
  kVoices,  // voices / 100 at the start of the block
  kBendValue,
  kObservations
};

int32 programOf(ParamValue value) { return int32(value * (kPrograms - 1) + 0.5); }

bool readProgram(IBStream *state, int32 &program) {
  int32 read = 0;
  return state && state->read(&program, sizeof(program), &read) == kResultOk &&
         read == sizeof(program) && program >= 0 && program < kPrograms;
}

class TestInstrument : public AudioEffect {
public:
  TestInstrument() { setControllerClass(kController); }

  tresult PLUGIN_API initialize(FUnknown *context) override {
    const tresult result = AudioEffect::initialize(context);
    if (result != kResultOk)
      return result;
    // Not active by default, so the instrument hears notes only once the host activates it.
    addEventInput(STR16("Events"), 16, kMain, 0);
    // An input bus without channels, as some instruments declare; the host must still treat
    // the plug-in as an instrument.
    addAudioInput(STR16("Unused"), SpeakerArr::kEmpty);
    addAudioOutput(STR16("Output"), SpeakerArr::kStereo);
    return kResultOk;
  }

  tresult PLUGIN_API canProcessSampleSize(int32 size) override {
    return size == kSample32 ? kResultTrue : kResultFalse;
  }

  tresult PLUGIN_API setProcessing(TBool state) override {
    if (!state)
      voiceCount_ = 0;
    return AudioEffect::setProcessing(state);
  }

  tresult PLUGIN_API setState(IBStream *state) override {
    int32 program = 0;
    if (!readProgram(state, program))
      return kResultFalse;
    program_.store(program, std::memory_order_relaxed);
    return kResultOk;
  }

  tresult PLUGIN_API getState(IBStream *state) override {
    int32 program = program_.load(std::memory_order_relaxed);
    return state ? state->write(&program, sizeof(program), nullptr) : kResultFalse;
  }

  tresult PLUGIN_API process(ProcessData &data) override {
    ParamValue value = 0;
    if (lastChange(data, kProgramList, value))
      program_.store(programOf(value), std::memory_order_relaxed);
    if (lastChange(data, kVolume, value))
      volume_ = value;
    if (lastChange(data, kBend, value))
      bend_ = value;
    if (data.numOutputs < 1 || data.outputs[0].numChannels < 2)
      return kResultOk;
    AudioBusBuffers &out = data.outputs[0];
    Sample32 *left = out.channelBuffers32[0];
    Sample32 *right = out.channelBuffers32[1];
    const int32 startVoices = voiceCount_;
    IEventList *events = eventInputs.at(0)->isActive() ? data.inputEvents : nullptr;
    const int32 eventCount = events ? events->getEventCount() : 0;
    int32 next = 0;
    Event event{};
    for (int32 frame = 0; frame < data.numSamples; ++frame) {
      while (next < eventCount && events->getEvent(next, event) == kResultOk &&
             event.sampleOffset <= frame) {
        apply(event);
        ++next;
      }
      Sample32 sum = 0.f;
      for (int32 i = 0; i < voiceCount_;) {
        Voice &voice = voices_[i];
        sum += voice.level;
        if (!voice.held)
          voice.level *= kDecay;
        if (!voice.held && voice.level < kEnd)
          voices_[i] = voices_[--voiceCount_];
        else
          ++i;
      }
      left[frame] = sum;
      right[frame] = 0.f;
    }
    if (startVoices || voiceCount_)
      observe(data, right, startVoices);
    out.silenceFlags = 0;
    return kResultOk;
  }

private:
  struct Voice {
    int16 channel, pitch;
    Sample32 level;
    bool held;
  };

  void apply(const Event &event) {
    if (event.type == Event::kNoteOnEvent) {
      if (voiceCount_ < kMaxVoices)
        voices_[voiceCount_++] = {event.noteOn.channel, event.noteOn.pitch, event.noteOn.velocity,
                                  true};
    } else if (event.type == Event::kNoteOffEvent) {
      for (int32 i = 0; i < voiceCount_; ++i)
        if (voices_[i].held && voices_[i].channel == event.noteOff.channel &&
            voices_[i].pitch == event.noteOff.pitch)
          voices_[i].held = false;
    }
  }

  void observe(const ProcessData &data, Sample32 *right, int32 voices) const {
    if (data.numSamples < kObservations)
      return;
    const ProcessContext *context = data.processContext;
    const uint32 state = context ? context->state : 0u;
    right[kTempo] = state & ProcessContext::kTempoValid ? Sample32(context->tempo / 1000) : -1.f;
    right[kPpq] =
        state & ProcessContext::kProjectTimeMusicValid ? Sample32(context->projectTimeMusic) : -1.f;
    right[kPlaying] = state & ProcessContext::kPlaying ? 1.f : 0.f;
    right[kVolumeValue] = Sample32(volume_);
    right[kProgram] = Sample32(program_.load(std::memory_order_relaxed)) / 10.f;
    right[kVoices] = Sample32(voices) / 100.f;
    right[kBendValue] = Sample32(bend_);
  }

  std::atomic<int32> program_{0};
  ParamValue volume_ = 1.0, bend_ = 0.5;
  Voice voices_[kMaxVoices] = {};
  int32 voiceCount_ = 0;
};

class InstrumentController : public EditControllerEx1, public IMidiMapping {
public:
  tresult PLUGIN_API initialize(FUnknown *context) override {
    const tresult result = EditControllerEx1::initialize(context);
    if (result != kResultOk)
      return result;
    addUnit(new Unit(STR16("Root"), kRootUnitId, kNoParentUnitId, kProgramList));
    auto *list = new ProgramList(STR16("Program"), kProgramList, kRootUnitId);
    for (const char16 *name : {STR16("Init"), STR16("Bright"), STR16("Dark")})
      list->addProgram(name);
    addProgramList(list);
    parameters.addParameter(list->getParameter());
    parameters.addParameter(STR16("Volume"), nullptr, 0, 1, ParameterInfo::kCanAutomate, kVolume);
    parameters.addParameter(STR16("Bend"), nullptr, 0, .5, ParameterInfo::kCanAutomate, kBend);
    // More automatable parameters than one message can describe, as large samplers have.
    for (ParamID pid = kFirstMacro; pid < kFirstMacro + kMacros; ++pid)
      parameters.addParameter(STR16("Macro"), nullptr, 0, 0, ParameterInfo::kCanAutomate, pid);
    return kResultOk;
  }

  tresult PLUGIN_API getMidiControllerAssignment(int32 busIndex, int16 channel,
                                                 CtrlNumber controller, ParamID &id) override {
    if (busIndex != 0 || channel != 0)
      return kResultFalse;
    if (controller == kCtrlVolume)
      id = kVolume;
    else if (controller == kPitchBend)
      id = kBend;
    else
      return kResultFalse;
    return kResultTrue;
  }

  // Selecting a program reports a parameter it sets, as products do while loading one.
  tresult PLUGIN_API setParamNormalized(ParamID tag, ParamValue value) override {
    const tresult result = EditControllerEx1::setParamNormalized(tag, value);
    if (tag == kProgramList && result == kResultOk && componentHandler) {
      beginEdit(kFirstMacro);
      performEdit(kFirstMacro, value);
      endEdit(kFirstMacro);
    }
    return result;
  }

  tresult PLUGIN_API setComponentState(IBStream *state) override {
    int32 program = 0;
    if (!readProgram(state, program))
      return kResultFalse;
    return EditControllerEx1::setParamNormalized(kProgramList, double(program) / (kPrograms - 1));
  }

  OBJ_METHODS(InstrumentController, EditControllerEx1)
  DEFINE_INTERFACES
  DEF_INTERFACE(IMidiMapping)
  END_DEFINE_INTERFACES(EditControllerEx1)
  REFCOUNT_METHODS(EditControllerEx1)
};

FUnknown *createProcessor(void *) { return static_cast<IAudioProcessor *>(new TestInstrument); }

FUnknown *createInstrumentController(void *) {
  return static_cast<IEditController *>(new InstrumentController);
}
} // namespace

BEGIN_FACTORY("EffeTune Test", "", "", PFactoryInfo::kUnicode)
DEF_VST3_CLASS("EffeTune Test Instrument", "Instrument|Synth", Vst::kDistributable, "1.0.0",
               INLINE_UID_FROM_FUID(kProcessor), createProcessor, INLINE_UID_FROM_FUID(kController),
               createInstrumentController)
END_FACTORY
