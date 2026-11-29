#pragma once
#include "pipeline.h"

#include <string>

namespace effetune::audio {
// H-17: the two instrument roles the engine distinguishes by node type.

// (a) An instrument the MIDI scheduler delivers live input and file playback to.
inline bool midiTarget(const PluginSettings &settings) noexcept {
  return settings.type == "SoundFontPlayerPlugin" ||
         (settings.type == "Vst3Plugin" && settings.instrument);
}

// (b) A sampler whose instrument is an asset and whose MIDI state is checkpointed,
// frozen and kept across temporal resets. VST 3 instruments are not samplers.
inline bool assetSampler(const std::string &type) noexcept {
  return type == "SoundFontPlayerPlugin" || type == "SFZNotePlayerPlugin";
}
} // namespace effetune::audio
