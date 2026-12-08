#pragma once
#include "app/frame.h"
namespace effetune::audio {
// An in-process host supplies frames directly. Each engine owns its input queue and output sink.
class EmbeddedEnginePort {
public:
  virtual ~EmbeddedEnginePort() = default;
  virtual bool read(Frame &) = 0;
  virtual void write(const Frame &) = 0;
  virtual void close() noexcept = 0;
};
extern thread_local EmbeddedEnginePort *embeddedEnginePort;
int runEmbeddedEngine(EmbeddedEnginePort &, bool physical);
} // namespace effetune::audio
