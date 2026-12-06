#pragma once
// Parameters, programs and .vstpreset files of one plug-in instance (PROTOCOL 2.4, H-26, H-27).
// The node's main thread calls these with the instance it owns.
#include "protocol/plugin_frame.h"

#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "public.sdk/source/vst/hosting/module.h"

#include <cstdint>
#include <string>
#include <vector>

namespace effetune::vst3state {
using effetune::pluginframe::JsonValue;

// The display string of a normalized value.
std::string paramText(Steinberg::Vst::IEditController &controller, Steinberg::Vst::ParamID pid,
                      Steinberg::Vst::ParamValue value);
// `programs` of vst3Params: the root unit's program list and its program-change parameter, or
// null when the plug-in has no such pair (H-27).
JsonValue describePrograms(Steinberg::Vst::IEditController &controller);
// `params` of vst3Params: [{pid,name,units,steps,flags,def,value,text,list?}], as many as fit in
// one message beside `programs`.
JsonValue::Array describeParams(Steinberg::Vst::IEditController &controller,
                                const JsonValue &programs);

// Writes the instance's state as a .vstpreset file; empty when the plug-in refuses.
std::vector<std::uint8_t> exportPreset(const VST3::UID &cid, Steinberg::Vst::IComponent &component,
                                       Steinberg::Vst::IEditController *controller);
// Loads a .vstpreset file. Returns nullptr, "classMismatch" or "rejected".
const char *importPreset(const std::vector<std::uint8_t> &bytes, const VST3::UID &cid,
                         Steinberg::Vst::IComponent &component,
                         Steinberg::Vst::IEditController *controller);
} // namespace effetune::vst3state
