#pragma once

#include "device/device.h"
#include <CoreAudio/AudioHardware.h>
#include <CoreAudio/AudioHardwareTapping.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <utility>

namespace effetune::audio::mactap {

using Clock = std::chrono::steady_clock;
inline std::uint64_t nowNs() noexcept {
  return std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch())
      .count();
}

inline OSStatus trace(const char *operation, OSStatus status) noexcept {
  std::fprintf(stderr, "process tap %s: %d at %llu ns\n", operation, static_cast<int>(status),
               static_cast<unsigned long long>(nowNs()));
  return status;
}

// HAL may deliver the first callback before Start returns. Each registration has separate state.
struct TapInput {
  DeviceCallbacks callbacks{};
  std::atomic<std::uint64_t> *total{};
  std::atomic<std::uint64_t> lastFrameNs{};
  std::atomic<unsigned> inCallback{};
  std::atomic<bool> enabled{};
  std::vector<float> planar;
  bool separated{};
  unsigned rate{};

  void receive(const AudioBufferList *input) noexcept {
    inCallback.fetch_add(1);
    if (enabled.load() && input && input->mNumberBuffers == (separated ? 2u : 1u))
      receiveBuffers(input->mBuffers);
    inCallback.fetch_sub(1);
  }

private:
  void receiveBuffers(const AudioBuffer *buffers) noexcept {
    const auto channels = separated ? 1u : 2u;
    const auto bytes = buffers[0].mDataByteSize;
    if (!buffers[0].mData || !bytes || buffers[0].mNumberChannels != channels ||
        bytes % (sizeof(float) * channels) != 0)
      return;
    if (separated &&
        (!buffers[1].mData || buffers[1].mNumberChannels != 1 || buffers[1].mDataByteSize != bytes))
      return;
    const auto frames = static_cast<unsigned>(bytes / (sizeof(float) * channels));
    const auto *first = static_cast<const float *>(buffers[0].mData);
    const auto *second = separated ? static_cast<const float *>(buffers[1].mData) : first + 1;
    const auto capacity = static_cast<unsigned>(planar.size() / 2);
    const auto position = total->load(std::memory_order_relaxed);
    const auto time = nowNs();
    for (unsigned offset = 0; offset < frames;) {
      const auto count = std::min(frames - offset, capacity);
      for (unsigned i = 0; i < count; ++i) {
        const auto at = std::size_t(offset + i) * channels;
        planar[i] = first[at];
        planar[count + i] = second[at];
      }
      callbacks.capture(callbacks.context, {planar.data(), 2u * count}, count,
                        {position + offset, time + std::uint64_t(offset) * 1000000000u / rate});
      offset += count;
    }
    total->fetch_add(frames, std::memory_order_relaxed);
    lastFrameNs.store(time, std::memory_order_release);
  }
};

struct TapResources {
  AudioObjectID tap{};
  AudioDeviceID aggregate{};
  AudioDeviceIOProcID io{};
  bool listening{};
  bool started{};

  // Only completed acquisitions are owned. Continue unwinding on errors.
  template <class Hal> bool release(Hal &hal) noexcept {
    bool ok = true;
    if (std::exchange(started, false))
      ok &= trace("stop", hal.stop(aggregate, io)) == noErr;
    if (io)
      ok &= trace("unregister", hal.unregister(aggregate, std::exchange(io, nullptr))) == noErr;
    if (std::exchange(listening, false))
      ok &= trace("remove listener", hal.removeListener(aggregate)) == noErr;
    if (aggregate)
      ok &= trace("destroy aggregate", hal.destroyAggregate(std::exchange(aggregate, 0))) == noErr;
    if (tap)
      ok &= trace("destroy tap", hal.destroyTap(std::exchange(tap, 0))) == noErr;
    return ok;
  }
};

} // namespace effetune::audio::mactap
