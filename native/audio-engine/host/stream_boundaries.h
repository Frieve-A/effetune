#pragma once
#include "engine.h"
#include "telemetry.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <list>
#include <optional>
#include <string_view>

namespace effetune::audio {
struct FeedTime {
  double first;
  double step;
};

struct StreamBoundary {
  std::uint64_t source;
  unsigned kinds;
  std::optional<std::uint64_t> pipeline{};
};

// Each configured instance owns its last completed boundary. Rhythm EOF and
// F0 analysis windows need an exact sample split. Others follow the worklet midpoint.
struct BoundarySlice {
  std::uint64_t at, position;
  unsigned quantum, frames;
  Telemetry &telemetry;
  std::uint64_t revision;
  VisualizerStage stage;
  bool pending = false;
  bool harmonyOnly = false;

  static bool accepts(std::string_view type) noexcept {
    return type == "RhythmAnalyzerPlugin" || type == "F0SaturationPlugin" ||
           type == "NoteSpectrogramPlugin" || type == "HarmonicEQPlugin" ||
           type == "JustIntonationPlugin" || type == "ModeSwapPlugin" ||
           type == "PitchCorrectionPlugin";
  }

  void visit(Engine &engine, unsigned instance, std::string_view type, unsigned inputDelay,
             std::optional<std::uint64_t> &last) noexcept {
    if ((last && *last >= at) || !accepts(type) ||
        (harmonyOnly && type != "NoteSpectrogramPlugin" && type != "JustIntonationPlugin" &&
         type != "ModeSwapPlugin" && type != "PitchCorrectionPlugin"))
      return;
    const auto due = at + inputDelay;
    const bool rhythm = type == "RhythmAnalyzerPlugin";
    const bool exact = rhythm || type == "F0SaturationPlugin";
    if (due > position + (exact ? 0 : quantum / 2)) {
      pending = true;
      if (exact && due < position + frames)
        frames = static_cast<unsigned>(due - position);
      return;
    }
    if (engine.streamBoundaryInstance(instance) != ET_OK) {
      telemetry.read(engine, position, revision, stage, true);
      if (engine.streamBoundaryInstance(instance) != ET_OK) {
        pending = true;
        return;
      }
    }
    last = at;
    if (rhythm)
      telemetry.read(engine, position, revision, stage, true);
  }
};

class StreamBoundaries {
public:
  using List = std::list<StreamBoundary>;
  void addFileBoundary(std::uint64_t frame, bool harmonyOnly = false) noexcept {
    if (harmonyOnly)
      seeks_.add(frame, true);
    else
      ends_.add(frame, true);
  }

  // Each branch independently accepts or rejects its MIDI generation and anchor.
  void addMidiSeek(std::uint64_t frame) noexcept { seeks_.add(frame, false); }

  void shareFileBoundaries(StreamBoundaries *parallel) noexcept {
    const auto share = [&](auto &pending, bool harmonyOnly) {
      for (std::size_t i = 0; i < pending.size; ++i) {
        auto &item = pending.items[i];
        if (!item.share)
          continue;
        if (parallel)
          parallel->addFileBoundary(item.frame, harmonyOnly);
        item.share = false;
      }
    };
    share(ends_, false);
    share(seeks_, true);
  }
  // Incoming and reclaimed nodes belong to the control command. Splicing keeps
  // all allocation and destruction outside the device callback.
  void reserve(unsigned replace, List &incoming, List &reclaimed) noexcept {
    reclaimed.splice(reclaimed.end(), finished_);
    for (auto it = active_.begin(); it != active_.end();) {
      auto node = it++;
      if (!node->pipeline && (node->kinds &= ~replace) == 0)
        reclaimed.splice(reclaimed.end(), active_, node);
    }
    while (!incoming.empty()) {
      auto node = incoming.begin();
      auto it = std::find_if(active_.begin(), active_.end(),
                             [&](const auto &b) { return b.source >= node->source; });
      if (it != active_.end() && it->source == node->source && it->pipeline == node->pipeline) {
        it->kinds |= node->kinds;
        reclaimed.splice(reclaimed.end(), incoming, node);
      } else
        active_.splice(it, incoming, node);
    }
  }

  template <class Visit>
  unsigned slice(std::uint64_t position, unsigned quantum, FeedTime clock, Telemetry &telemetry,
                 std::uint64_t revision, VisualizerStage stage, Visit visit) noexcept {
    unsigned frames = quantum;
    for (auto it = active_.begin(); it != active_.end();) {
      auto node = it++;
      if (!node->pipeline) {
        if (double(node->source) > clock.first + clock.step * quantum)
          continue;
        const auto delta = clock.step > 0 ? (double(node->source) - clock.first) / clock.step : 0.;
        node->pipeline =
            static_cast<std::uint64_t>(std::max(0., std::round(double(position) + delta)));
      }
      BoundarySlice slice{*node->pipeline, position, quantum, frames, telemetry, revision, stage};
      slice.harmonyOnly = (node->kinds & 3u) == 0;
      visit(slice);
      frames = slice.frames;
      if (!slice.pending)
        finished_.splice(finished_.end(), active_, node);
    }
    const auto apply = [&](auto &pending, bool harmonyOnly) {
      std::size_t kept = 0;
      for (std::size_t i = 0; i < pending.size; ++i) {
        const auto item = pending.items[i];
        if (item.frame <= position + quantum) {
          BoundarySlice slice{item.frame, position, quantum, frames, telemetry, revision, stage};
          slice.harmonyOnly = harmonyOnly;
          visit(slice);
          frames = slice.frames;
          if (!slice.pending)
            continue;
        }
        if (kept != i)
          pending.items[kept] = item;
        ++kept;
      }
      pending.size = kept;
    };
    apply(ends_, false);
    apply(seeks_, true);
    return frames;
  }

private:
  struct DirectBoundary {
    std::uint64_t frame;
    bool share;
  };
  // Fixed audio-thread storage. A delayed visualizer can retain many seeks.
  // Keep recent destinations on overflow without consuming any EOF slots.
  template <std::size_t Capacity> struct Pending {
    std::array<DirectBoundary, Capacity> items{};
    std::size_t size = 0;
    void add(std::uint64_t frame, bool share) noexcept {
      if (size && items[size - 1].frame == frame) {
        items[size - 1].share |= share;
        return;
      }
      if (size == Capacity) {
        std::move(items.begin() + 1, items.end(), items.begin());
        --size;
      }
      items[size++] = {frame, share};
    }
  };
  List active_, finished_;
  Pending<8> ends_;
  Pending<32> seeks_;
};
} // namespace effetune::audio
