#pragma once

#include "rd6_engine.h"
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

namespace effetune {

// Borrowed only during process(). Retain a full host quantum even when the
// producer and consumer split that quantum into different calls.
struct RhythmAnalysisView {
  struct Observation {
    plugins::analyzer::rhythm_a3::BeatEvent beat;
    std::uint64_t input;
  };
  std::vector<Observation> events;
  std::size_t next = 0, count = 0;
  double sampleRate = 0., endTime = 0.;
  std::uint64_t endInput = 0;
  std::uint32_t channels = 0, generation = 0, maxFrames = 0, available = 0;

  void prepare(double rate, std::uint32_t frames) {
    sampleRate = rate;
    maxFrames = frames;
    // RD6 can emit at most one forward event per analysis tick.
    events.resize(
        2 + static_cast<std::size_t>(frames / (rate * plugins::analyzer::rhythm_a3::kBeatDt)));
  }
  void clear() noexcept {
    available = 0;
    next = count = 0;
  }
  void begin(double time, std::uint64_t input, std::uint32_t frames, std::uint32_t channelCount,
             std::uint32_t revision) noexcept {
    if (std::abs(time - endTime) * sampleRate >= .5)
      clear();
    generation = revision;
    channels = channelCount;
    endInput = input + frames;
    endTime = time + frames / sampleRate;
    available = std::min(maxFrames, available + frames);
  }
  void push(const plugins::analyzer::rhythm_a3::BeatEvent &beat, std::uint64_t input) noexcept {
    if (!available)
      return;
    events[next] = {beat, input};
    next = (next + 1) % events.size();
    count = std::min(count + 1, events.size());
  }
  const Observation &at(std::size_t i) const noexcept {
    return events[(next + events.size() - count + i) % events.size()];
  }
};

} // namespace effetune
