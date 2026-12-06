#ifndef EFFETUNE_JUST_INTONATION_CORE_H
#define EFFETUNE_JUST_INTONATION_CORE_H

#include <array>
#include <cstdint>
#include <memory>
#include <span>

namespace effetune::plugins::modulation::just_intonation {

using CoreTick = std::uint64_t;
using NoteId = std::uint32_t;
inline constexpr std::uint32_t kCoreRate = 48000u;
inline constexpr std::uint32_t kCoreHop = 96u;
inline constexpr std::uint32_t kModelDelay = 5120u;
inline constexpr std::uint32_t kPresentationSlack = 75u;
inline constexpr std::uint32_t kHistorySlack = 8u * kCoreHop;
inline constexpr std::uint32_t kOutputDelay = kModelDelay + kPresentationSlack + kHistorySlack;

struct CoreInput {
  float left = 0.0F;
  float right = 0.0F;
};

enum class NoteKind : std::uint8_t { On, Off, EditOff, Split };

struct NoteDecision {
  NoteKind kind = NoteKind::On;
  NoteId noteId = 0u;
  NoteId parentId = 0u;
  std::uint8_t midi = 0u;
  double referenceCents = 0.0;
  // Model coordinates are fractional 48 kHz samples on the stream clock.
  double start = 0.0;
  double end = 0.0;
  double parentEnd = 0.0;
  // Exclusive input boundary. The last consumed sample is publishTick - 1.
  CoreTick publishTick = 0u;
  bool splitBoundary = false;
  bool overrideTheta = false;
  double thetaCents = 0.0;
};

enum class Budget : std::uint8_t { Normal, Unlimited, Zero };
enum class TraceKind : std::uint8_t {
  Applied,
  DeadlineMiss,
  ScoutMiss,
  PoolExhausted,
  ClusterAdded,
  ClusterRemoved,
  PartialDropped,
};

struct PartialId {
  NoteId noteId = 0u;
  std::uint16_t harmonic = 0u;
};

struct TraceRecord {
  TraceKind kind = TraceKind::Applied;
  CoreTick inputTick = 0u;
  CoreTick firstOutputTick = 0u;
  NoteId noteId = 0u;
  NoteId parentId = 0u;
  std::uint8_t memberCount = 0u;
  std::array<PartialId, 9> members{};
};

struct BudgetStatistics {
  std::uint64_t frames = 0u;
  std::uint64_t minimumFrames = 0u;
  std::uint64_t droppedLanes = 0u;
  std::uint64_t missedScouts = 0u;
};

class Core final {
public:
  Core();
  ~Core();
  Core(const Core &) = delete;
  Core &operator=(const Core &) = delete;

  void prepare(std::uint32_t channels, std::uint32_t salt, std::uint32_t latency = kOutputDelay,
               bool prewarm = true);
  void reset() noexcept;
  void setBudget(Budget budget) noexcept;
  void setTraceEnabled(bool enabled) noexcept;
  [[nodiscard]] bool setTheta(const std::array<double, 12> &cents, CoreTick publishTick) noexcept;
  [[nodiscard]] bool publish(const NoteDecision &decision) noexcept;
  void pushInput(CoreInput input) noexcept;
  void advance(CoreTick inputEnd) noexcept;
  [[nodiscard]] CoreInput correction(std::int64_t alignedTick) const noexcept;
  [[nodiscard]] std::uint32_t readTrace(std::span<TraceRecord> destination) noexcept;
  [[nodiscard]] BudgetStatistics budgetStatistics() const noexcept;

private:
  struct State;
  std::unique_ptr<State> state_;
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
