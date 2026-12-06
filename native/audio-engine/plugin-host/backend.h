#pragma once
#include "protocol/plugin_frame.h"
#include "protocol/plugin_shm.h"
#include "window.h"

#include <memory>

namespace effetune::pluginhost {
using Bytes = std::vector<std::uint8_t>;
using Json = pluginframe::JsonValue;

// The backend owns one instance. Only render() runs on the audio thread.
class Backend {
public:
  virtual ~Backend() = default;
  virtual const char *load(const std::string &module, const std::string &cid) = 0;
  virtual const char *instantiate(unsigned channels) = 0;
  virtual void unload() = 0;
  virtual bool render(unsigned frames) = 0;
  virtual unsigned tail() const = 0;
  virtual Bytes captureState() = 0;
  virtual bool applyState(const Bytes &) = 0;
  virtual Bytes exportPreset() = 0;
  virtual const char *importPreset(const Bytes &) = 0;
  virtual void setParam(std::uint32_t pid, double value) = 0;
  virtual Json::Array describeParams(Json &programs) = 0;
  virtual bool editorAvailable() const = 0;
  virtual bool openEditor(const Appearance &, std::uint64_t owner) = 0;
  virtual bool closeEditor() = 0;
  virtual bool takeClosed() = 0;

  // Control-thread service of notifications from the plug-in.
  enum Change : unsigned { reload = 1, latencyChanged = 2, midiChanged = 4, tailChanged = 8 };
  virtual unsigned changes() = 0;
  virtual void updateLatency() = 0;
  virtual void updateMidi() {}
  virtual bool takeEdited() = 0;
  virtual void discardEdits() = 0;
  // VST controllers queue edits for the processor. AU applies them synchronously.
  virtual std::uint64_t pending() { return 0; }
  virtual std::uint64_t applied() const { return 0; }
  virtual std::uint64_t midiChanges() const { return 0; }
  virtual void flushEdits() {}

  bool found = false;
  bool instrument = false;
  unsigned latency = 0;

protected:
  Backend(pluginshm::View shm, unsigned maxFrames, double rate, bool offline)
      : shm_(shm), maxFrames_(maxFrames), rate_(rate), offline_(offline) {}
  pluginshm::View shm_;
  unsigned maxFrames_, channels_ = 0;
  double rate_;
  bool offline_;
};
std::unique_ptr<Backend> makeVstBackend(pluginshm::View, unsigned, double, bool);
#ifdef __APPLE__
std::unique_ptr<Backend> makeAuBackend(pluginshm::View, unsigned, double, bool);
int scanAudioUnits();
#endif
} // namespace effetune::pluginhost
