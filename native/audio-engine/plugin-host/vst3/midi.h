#pragma once
// The MIDI of one shared-memory block in the form a VST 3 instrument takes
// (plan 2.2): notes and polyphonic pressure become events, controllers, channel
// pressure, pitch bend and program become parameter changes through
// IMidiMapping, and the transport becomes the process context.
#include "protocol/plugin_shm.h"

#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "public.sdk/source/vst/hosting/eventlist.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"

#include <cstdint>
#include <utility>
#include <vector>

namespace effetune::pluginhost {
class MidiInput {
public:
  MidiInput() { changes_.reserve(effetune::pluginshm::kMaxEvents); }

  // Reads the plug-in's controller assignments; the main thread calls it while
  // the audio thread stays out of process.
  void map(Steinberg::Vst::IEditController *controller);

  // Converts the block's events into the list it returns and into changes, and
  // fills the context from the block's transport when the engine sent one.
  Steinberg::Vst::IEventList *prepare(const effetune::pluginshm::View &shm, std::uint32_t frames,
                                      Steinberg::Vst::ParameterChanges &changes,
                                      Steinberg::Vst::ProcessContext &context);
  // The parameter changes the last prepare made, in event order.
  const std::vector<std::pair<Steinberg::Vst::ParamID, Steinberg::Vst::ParamValue>> &
  changes() const noexcept {
    return changes_;
  }

private:
  // CC 0-127, channel pressure, pitch bend and program, per MIDI channel.
  static constexpr std::uint32_t kSlots = 131;
  Steinberg::Vst::ParamID params_[16][kSlots];
  // The step count of each channel's program parameter.
  std::int32_t programSteps_[16] = {};
  std::vector<std::pair<Steinberg::Vst::ParamID, Steinberg::Vst::ParamValue>> changes_;
  Steinberg::Vst::EventList events_{static_cast<Steinberg::int32>(effetune::pluginshm::kMaxEvents)};
};
} // namespace effetune::pluginhost
