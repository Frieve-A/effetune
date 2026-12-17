#pragma once
#include "pipeline.h"

#include <string>
#include <string_view>

namespace effetune::audio {
// H-17: the two instrument roles the engine distinguishes by node type.

inline bool hostedPlugin(std::string_view type) noexcept {
  return type == "Vst3Plugin" || type == "AuPlugin";
}

// (a) An instrument the MIDI scheduler delivers live input and file playback to.
inline bool midiTarget(const PluginSettings &settings) noexcept {
  return settings.type == "SoundFontPlayerPlugin" ||
         (hostedPlugin(settings.type) && settings.instrument);
}

// (b) A sampler whose instrument is an asset and whose MIDI state is checkpointed,
// frozen and kept across temporal resets. VST 3 instruments are not samplers.
inline bool assetSampler(const std::string &type) noexcept {
  return type == "SoundFontPlayerPlugin" || type == "SFZNotePlayerPlugin";
}

// Swing follows file playback without receiving notes or owning instrument state.
inline bool midiTransportEffect(const PluginSettings &settings) noexcept {
  return settings.type == "SwingPlugin";
}

inline bool midiMapTarget(const PluginSettings &settings) noexcept {
  return midiTarget(settings) || midiTransportEffect(settings);
}

} // namespace effetune::audio
