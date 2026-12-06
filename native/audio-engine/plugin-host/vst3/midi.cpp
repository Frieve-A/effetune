#include "midi.h"

#include "effetune/kernel.h"
#include "pluginterfaces/base/funknown.h"
#include "pluginterfaces/vst/ivstevents.h"

namespace effetune::pluginhost {
namespace {
using namespace Steinberg;
using namespace Steinberg::Vst;

// IMidiMapping controller numbers above the 128 CCs (ivstmidicontrollers.h).
constexpr CtrlNumber kAfterTouch = 128, kPitchBend = 129, kCtrlProgramChange = 130;
constexpr std::uint32_t kPressureSlot = 128, kBendSlot = 129, kProgramSlot = 130;
using Transport = effetune::HostTransport;

} // namespace

void MidiInput::map(IEditController *controller) {
  for (auto &channel : params_)
    for (auto &pid : channel)
      pid = kNoParamId;
  for (auto &steps : programSteps_)
    steps = 0;
  if (!controller)
    return;
  // A plug-in without a program change assignment may still mark its program
  // parameter.
  ParamID programPid = kNoParamId;
  std::int32_t programSteps = 0;
  const int32 count = controller->getParameterCount();
  for (int32 i = 0; i < count; ++i) {
    ParameterInfo info{};
    if (controller->getParameterInfo(i, info) == kResultOk &&
        (info.flags & ParameterInfo::kIsProgramChange)) {
      programPid = info.id;
      programSteps = info.stepCount;
      break;
    }
  }
  FUnknownPtr<IMidiMapping> mapping(controller);
  for (int16 channel = 0; channel < 16; ++channel) {
    for (std::uint32_t slot = 0; slot < kSlots; ++slot) {
      ParamID pid = kNoParamId;
      if (mapping &&
          mapping->getMidiControllerAssignment(0, channel, CtrlNumber(slot), pid) == kResultOk)
        params_[channel][slot] = pid;
    }
    auto &program = params_[channel][kProgramSlot];
    if (program == kNoParamId)
      program = programPid;
    if (program == programPid) {
      programSteps_[channel] = programSteps;
    } else if (program != kNoParamId) {
      for (int32 i = 0; i < count; ++i) {
        ParameterInfo info{};
        if (controller->getParameterInfo(i, info) == kResultOk && info.id == program) {
          programSteps_[channel] = info.stepCount;
          break;
        }
      }
    }
  }
  static_assert(kAfterTouch == kPressureSlot && kPitchBend == kBendSlot &&
                kCtrlProgramChange == kProgramSlot);
}

IEventList *MidiInput::prepare(const effetune::pluginshm::View &shm, std::uint32_t frames,
                               ParameterChanges &changes, ProcessContext &context) {
  events_.clear();
  changes_.clear();
  const auto &header = shm.header();
  const std::uint32_t count = header.eventCount < effetune::pluginshm::kMaxEvents
                                  ? header.eventCount
                                  : effetune::pluginshm::kMaxEvents;
  const auto *list = shm.eventList();
  for (std::uint32_t i = 0; i < count; ++i) {
    const auto message = list[i].message;
    const auto channel = message & 15u, kind = message & 0xf0u;
    const auto data1 = (message >> 8) & 127u, data2 = (message >> 16) & 127u;
    const std::uint32_t offset = list[i].offsetFrames < frames ? list[i].offsetFrames
                                 : frames                      ? frames - 1
                                                               : 0;
    Event event{};
    event.busIndex = 0;
    event.sampleOffset = int32(offset);
    if (kind == 0x90u && data2) {
      event.type = Event::kNoteOnEvent;
      event.noteOn = {int16(channel), int16(data1), 0.f, float(data2) / 127.f, 0, -1};
      events_.addEvent(event);
    } else if (kind == 0x80u || kind == 0x90u) {
      event.type = Event::kNoteOffEvent;
      event.noteOff = {int16(channel), int16(data1), float(data2) / 127.f, -1, 0.f};
      events_.addEvent(event);
    } else if (kind == 0xa0u) {
      event.type = Event::kPolyPressureEvent;
      event.polyPressure = {int16(channel), int16(data1), float(data2) / 127.f, -1};
      events_.addEvent(event);
    } else {
      // Unmapped channel messages are dropped.
      const std::uint32_t slot = kind == 0xb0u   ? data1
                                 : kind == 0xd0u ? kPressureSlot
                                 : kind == 0xe0u ? kBendSlot
                                 : kind == 0xc0u ? kProgramSlot
                                                 : kSlots;
      if (slot == kSlots || params_[channel][slot] == kNoParamId)
        continue;
      const std::int32_t steps = programSteps_[channel];
      const ParamValue value = kind == 0xb0u   ? ParamValue(data2) / 127.0
                               : kind == 0xd0u ? ParamValue(data1) / 127.0
                               : kind == 0xe0u ? ParamValue(data1 | data2 << 7) / 16383.0
                               : steps > 0
                                   ? (std::int32_t(data1) < steps ? ParamValue(data1) / steps : 1.0)
                                   : ParamValue(data1) / 127.0;
      const ParamID pid = params_[channel][slot];
      int32 index = 0;
      if (auto *queue = changes.addParameterData(pid, index))
        queue->addPoint(int32(offset), value, index);
      changes_.emplace_back(pid, value);
    }
  }

  // The engine sends a transport only for an instrument that has a tempo map.
  const auto &transport = shm.transport();
  const auto flags = transport.flags;
  context.state =
      (flags & Transport::kPlaying ? uint32(ProcessContext::kPlaying) : 0u) |
      (flags & Transport::kLooping ? uint32(ProcessContext::kCycleActive) : 0u) |
      (flags & Transport::kTempoValid ? uint32(ProcessContext::kTempoValid) : 0u) |
      (flags & Transport::kPositionValid ? uint32(ProcessContext::kProjectTimeMusicValid) : 0u) |
      (flags & Transport::kBarStartValid ? uint32(ProcessContext::kBarPositionValid) : 0u) |
      (flags & Transport::kTimeSignatureValid ? uint32(ProcessContext::kTimeSigValid) : 0u);
  if (flags) {
    context.tempo = transport.tempoBpm;
    context.projectTimeMusic = transport.ppqPosition;
    context.barPositionMusic = transport.barStartPpq;
    context.timeSigNumerator = int32(transport.timeSignatureNumerator);
    context.timeSigDenominator = int32(transport.timeSignatureDenominator);
    context.projectTimeSamples = transport.projectTimeSamples;
  }
  return &events_;
}
} // namespace effetune::pluginhost
