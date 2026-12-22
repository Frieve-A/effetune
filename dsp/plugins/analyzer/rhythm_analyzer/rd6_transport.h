#pragma once
#include "binary_io.h"
#include "rd6_engine.h"
#include <algorithm>
#include <array>
#include <bit>
#include <cstdint>
#include <cstring>

namespace effetune::plugins::analyzer::rhythm_a3 {
// The mutable tail replaces the previous one. Repeat recent commits so a
// skipped telemetry frame does not turn a final beat into a withdrawal.
class TimelineTransport {
public:
  void clear() noexcept { total_ = retained_ = 0; }

  void commit(const Rd6Engine::TimelineBeat &beat, double received) noexcept {
    // Encode each commit once. The common write path just copies a suffix.
    if (retained_ == BeatTimeline::kCapacity) {
      --retained_;
      std::memmove(history_.data(), history_.data() + kSlot, retained_ * kSlot);
    }
    auto *row = history_.data() + retained_++ * kSlot;
    writeBeat(row, beat);
    binary_io::writeU32(row + 16, beat.epoch);
    writeSeconds(row + 24, received);
    ++total_;
  }

  // Use the end of the less occupied v5 event array. Counts, active slots,
  // reserved fields and the packet size stay unchanged for existing readers.
  // When both arrays are busy, retry on the next frame. Never split a tail.
  bool write(std::uint8_t *payload, std::uint32_t events, std::uint32_t drums,
             const Rd6Engine::Timeline &timeline, bool end) const noexcept {
    const auto available = (16u - std::min(events, drums)) * kSlot;
    const auto pending = timeline.count * 16u;
    if (available < kSlot + pending)
      return false;
    const auto count = std::min(retained_, (available - kSlot - pending) / kSlot);
    // A final flush has no pending beats. Deliver all retained commits before reset.
    if (end && count != retained_)
      return false;
    auto *header = payload + (events < drums ? 1344u : 2024u) - kSlot;
    binary_io::writeU32(header, 0x31334c54u);
    binary_io::writeU32(header + 4, timeline.epoch);
    writeSeconds(header + 8, timeline.received);
    binary_io::writeU32(header + 16, total_);
    binary_io::writeU32(header + 20, timeline.count);
    binary_io::writeU32(header + 24, count);
    binary_io::writeU32(header + 28, end ? 1u : 0u);
    auto *tail = header - pending;
    for (std::uint32_t i = 0; i < timeline.count; ++i)
      writeBeat(tail + i * 16u, timeline.beats[i]);
    if (count)
      std::memcpy(tail - count * kSlot, history_.data() + (retained_ - count) * kSlot,
                  count * kSlot);
    return true;
  }

private:
  static void writeSeconds(std::uint8_t *p, double value) noexcept {
    const auto bits = std::bit_cast<std::uint64_t>(value);
    binary_io::writeU32(p, static_cast<std::uint32_t>(bits));
    binary_io::writeU32(p + 4, static_cast<std::uint32_t>(bits >> 32));
  }
  static void writeBeat(std::uint8_t *p, const Rd6Engine::TimelineBeat &beat) noexcept {
    writeSeconds(p, beat.time);
    binary_io::writeF32(p + 8, static_cast<float>(beat.period));
    binary_io::writeU32(p + 12, beat.id);
  }
  static constexpr std::uint32_t kSlot = 32;
  std::array<std::uint8_t, BeatTimeline::kCapacity * kSlot> history_{};
  std::uint32_t total_ = 0, retained_ = 0;
};
} // namespace effetune::plugins::analyzer::rhythm_a3
