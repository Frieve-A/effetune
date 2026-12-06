#pragma once
// Shared memory between the audio engine and one VST 3 host node. Both processes
// include this header, so it depends on nothing but the C++ library.
#include <atomic>
#include <cstddef>
#include <cstdint>

namespace effetune::pluginshm {
constexpr std::uint32_t kMagic = 0x4D485345; // 'ESHM'
constexpr std::uint32_t kVersion = 1;
constexpr std::uint32_t kMaxChannels = 16;
constexpr std::uint32_t kMaxEvents = 1024;

enum Flag : std::uint32_t {
  kReset = 1,
  kStreamBoundary = 2,
  kBypass = 4,
  kAllNotesOff = 8,
  kMidiReset = 16,
  kPreserveRelease = 32,
};

enum Status : std::uint32_t {
  kStarting = 0,
  kReady = 1,
  kFailed = 2,
};

static_assert(std::atomic<std::uint32_t>::is_always_lock_free);
static_assert(std::atomic<std::uint64_t>::is_always_lock_free);

// The engine writes flags, frames, channels and eventCount before releasing
// reqSeq; the host writes latency before releasing resSeq.
struct alignas(64) Header {
  std::uint32_t magic;
  std::uint32_t version;
  std::atomic<std::uint32_t> reqSeq;
  std::atomic<std::uint32_t> resSeq;
  std::uint32_t flags;
  std::uint32_t frames;
  std::uint32_t channels;
  std::uint32_t latency;
  std::atomic<std::uint32_t> status;
  std::uint32_t eventCount;
  std::atomic<std::uint64_t> heartbeat;
};

// effetune::HostTransport plus the loop range and the sample position.
struct alignas(64) Transport {
  std::uint32_t flags;
  std::uint32_t timeSignatureNumerator;
  std::uint32_t timeSignatureDenominator;
  std::uint32_t reserved;
  double tempoBpm;
  double ppqPosition;
  double barStartPpq;
  double loopStartPpq;
  double loopEndPpq;
  std::int64_t projectTimeSamples;
};

// Same layout as et_midi_event.
struct Event {
  std::uint32_t offsetFrames;
  std::uint32_t message;
  std::uint32_t noteId;
  std::uint32_t flags;
  std::uint32_t renderFrameLow;
  std::uint32_t renderFrameHigh;
};

constexpr std::size_t align64(std::size_t bytes) noexcept {
  return (bytes + 63) & ~std::size_t(63);
}

// Byte offsets of the regions for a node prepared with maxFrames.
struct Layout {
  std::size_t plane;
  std::size_t audio;
  std::size_t events;
  std::size_t size;

  explicit constexpr Layout(std::uint32_t maxFrames) noexcept
      : plane(align64(std::size_t(maxFrames) * sizeof(float))),
        audio(align64(sizeof(Header)) + align64(sizeof(Transport))),
        events(audio + plane * kMaxChannels * 2),
        size(events + align64(sizeof(Event) * kMaxEvents)) {}
};

// Typed views of one mapped region.
struct View {
  void *base = nullptr;
  std::size_t plane = 0;
  std::size_t audio = 0;
  std::size_t events = 0;

  View() noexcept = default;
  View(void *mapped, const Layout &layout) noexcept
      : base(mapped), plane(layout.plane), audio(layout.audio), events(layout.events) {}

  Header &header() const noexcept { return *static_cast<Header *>(base); }
  Transport &transport() const noexcept {
    return *reinterpret_cast<Transport *>(static_cast<char *>(base) + align64(sizeof(Header)));
  }
  float *input(std::uint32_t channel) const noexcept {
    return reinterpret_cast<float *>(static_cast<char *>(base) + audio + plane * channel);
  }
  float *output(std::uint32_t channel) const noexcept { return input(kMaxChannels + channel); }
  Event *eventList() const noexcept {
    return reinterpret_cast<Event *>(static_cast<char *>(base) + events);
  }
};
} // namespace effetune::pluginshm
