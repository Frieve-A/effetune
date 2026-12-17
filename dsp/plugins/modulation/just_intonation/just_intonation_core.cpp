#include "just_intonation_core.h"
#include "effetune/dsp/stage_scheduler.h"
#include "just_intonation_group.h"
#include "just_intonation_held_s3.h"
#include "just_intonation_model.h"
#include "just_intonation_s3.h"
#include "just_intonation_scout.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <tuple>
#include <utility>

namespace effetune::plugins::modulation::just_intonation {
namespace {

constexpr std::uint32_t kMaximumNotes = 128u;
constexpr std::uint32_t kMaximumEdits = 512u;
constexpr std::uint32_t kMaximumTargets = 32768u;
constexpr std::uint32_t kTraceCapacity = 4096u;
constexpr std::uint32_t kAudioHistory = 32768u;
constexpr std::uint32_t kMaximumLanes = 192u;
constexpr std::uint32_t kMaximumBlocks = 128u;
constexpr std::uint32_t kMaximumPairs = kMaximumLanes * (kMaximumLanes - 1u) / 2u;
constexpr std::uint32_t kPairsPerCap = kMaximumLanes * (kClusterMembers - 1u) / 2u;
constexpr std::uint32_t kLogicalPreviewPhase = 12u;
constexpr std::uint32_t kExecutionPhases = 5u;
// Two 96-sample model rows cover three 64-sample periods. Place three stages
// before offset 32 and another three on each side of offset 64.
constexpr std::array<std::uint32_t, 9> kRenderOffsets{0u, 11u, 22u, 33u, 44u, 55u, 64u, 68u, 72u};
constexpr auto kRenderSlots = static_cast<std::uint32_t>(kRenderOffsets.size());
constexpr auto kLastRenderSlot = kRenderOffsets.back();
constexpr std::uint32_t kPreviewSlots = 2u;
constexpr std::uint32_t kPreviewSlotSamples = 9u;
static_assert(kLastRenderSlot + kExecutionPhases - 2u == kPresentationSlack);
static_assert(kLastRenderSlot + kExecutionPhases - 1u + kPreviewSlots * kPreviewSlotSamples <
              kCoreHop);
constexpr auto kRowPublication = kModelDelay - kCoreHop;
constexpr std::uint32_t kLaneChunk = 8u;
constexpr std::uint32_t kInitLaneChunk = 4u;
constexpr std::uint32_t kMeasureLaneChunk = 4u;
constexpr std::uint32_t kScoutRowsPerStage = 5u;
constexpr std::uint32_t kScoutRowStages =
    (Scout::kDeltaCount + kScoutRowsPerStage - 1u) / kScoutRowsPerStage;
constexpr std::uint32_t kFitRowsPerStage = 2u;
constexpr std::uint32_t kFitStagesPerNote = 8u;
constexpr std::uint32_t kPairChunk = 24u;
constexpr std::uint32_t kBurstBudgetUs = 100u;
constexpr std::uint32_t kScoutLead = 4u;
constexpr std::uint32_t kTrackingInitLead = 2u;
constexpr std::uint32_t kClusterWorkCap = 4000u;
constexpr std::uint32_t kMinimumLanes = 8u;
constexpr std::uint32_t kRecoveryHops = 250u;
// A 48 ms Hann window limits leakage across note changes while keeping
// its first zero inside the isolation radius. Match the Gram window below.
constexpr std::uint32_t kClusterHops = 24u;
constexpr std::int64_t kClusterHalf = kClusterHops / 2;
constexpr std::uint32_t kMomentHistory = 64u;
constexpr std::uint32_t kModelHistory = 68u;
constexpr std::uint32_t kRestatementHistory = 64u;
constexpr std::int64_t kTrackingRadius = 20u * kCoreHop;
constexpr std::int64_t kTrackingPeriod = 2 * kTrackingRadius;
constexpr std::int64_t kFitLookahead = kTrackingRadius + 32;
// Keep the pitch tracker on its existing timeline independently of the measurement windows.
constexpr std::int64_t kCarrierLookahead = 30;
constexpr std::array<double, 4> kTrackingEpochs{0.15, 0.30, 0.60, 1.20};
constexpr double kAttackHalf = 0.005;
constexpr double kGateLead = 0.007;
constexpr double kMinimumShortNote = 0.002;
constexpr double kShortNote = 0.005;
constexpr double kHold = 0.080;
constexpr double kRelease = 0.060;
constexpr double kReleaseDeadline = 0.180;
constexpr double kNoteHistory = 0.300;
constexpr double kIsolationTail = 0.040;
constexpr double kFrameRate = static_cast<double>(kCoreRate) / kCoreHop;
constexpr double kIsolationRadius = 52.0;
constexpr double kPairRadius = 2.0 * kFrameRate / kClusterHops + 2.0;
// About 12 ms at the 2 ms model hop. Keep a single noisy fit from moving a
// partial across the pair boundary while its analysis window still overlaps.
constexpr double kFrequencyBlend = 0.15;
constexpr double kPhaseScale = 2.0 * dsp::kPi / kCoreRate;

template <typename T, std::size_t Capacity> class Queue {
public:
  void clear() noexcept { read_ = write_ = size_ = 0u; }
  [[nodiscard]] bool empty() const noexcept { return size_ == 0u; }
  [[nodiscard]] const T &front() const noexcept { return entries_[read_]; }
  [[nodiscard]] const T &back() const noexcept {
    return entries_[(write_ + Capacity - 1u) % Capacity];
  }
  [[nodiscard]] bool push(const T &value) noexcept {
    if (size_ == Capacity)
      return false;
    entries_[write_] = value;
    write_ = (write_ + 1u) % Capacity;
    ++size_;
    return true;
  }
  T pop() noexcept {
    const auto value = entries_[read_];
    read_ = (read_ + 1u) % Capacity;
    --size_;
    return value;
  }

private:
  std::array<T, Capacity> entries_{};
  std::size_t read_ = 0u;
  std::size_t write_ = 0u;
  std::size_t size_ = 0u;
};

struct Tuning {
  CoreTick tick = 0u;
  std::array<double, 12> cents{};
};

struct NoteAlias {
  NoteId original = 0u;
  NoteId replacement = 0u;
};

class TuningHistory {
public:
  void clear() noexcept { count_ = 0; }

  bool add(const Tuning &value) noexcept {
    if (count_ != 0) {
      auto &latest = rows_[(count_ - 1) % rows_.size()];
      if (value.tick < latest.tick)
        return false;
      if (value.tick == latest.tick) {
        latest = value;
        return true;
      }
      if (value.cents == latest.cents)
        return true;
    }
    rows_[count_++ % rows_.size()] = value;
    return true;
  }

  [[nodiscard]] double at(double tick, std::uint8_t pitchClass) const noexcept {
    const auto oldest = count_ > rows_.size() ? count_ - rows_.size() : 0;
    auto first = oldest;
    auto last = count_;
    while (first < last) {
      const auto middle = first + (last - first) / 2;
      if (static_cast<double>(rows_[middle % rows_.size()].tick) <= tick + 1.0e-6)
        first = middle + 1;
      else
        last = middle;
    }
    if (first == oldest)
      return oldest == 0 ? 0.0 : rows_[oldest % rows_.size()].cents[pitchClass];
    return rows_[(first - 1) % rows_.size()].cents[pitchClass];
  }

private:
  std::array<Tuning, kMaximumTargets> rows_{};
  std::uint64_t count_ = 0;
};

struct Note {
  NoteId id = 0u;
  double fundamental = 0.0;
  double startSeconds = 0.0;
  double endSeconds = 0.0;
  double estimateStart = 0.0;
  double estimateEnd = 0.0;
  CoreTick publication = 0u;
  CoreTick releasePublication = 0u;
  std::int64_t firstFrame = 0;
  std::int64_t firstContribution = 0;
  std::int64_t isolationFirst = 0;
  std::int64_t isolationLast = 0;
  std::uint32_t partials = 0u;
  std::uint8_t midi = 0u;
  bool released = false;
  bool overrideTheta = false;
  double thetaCents = 0.0;

  [[nodiscard]] double gate(double tick, CoreTick known) const noexcept {
    const auto time = tick / kCoreRate;
    const auto rise = (time - (startSeconds - kAttackHalf)) / (2.0 * kAttackHalf);
    if (rise <= 0.0)
      return 0.0;
    const auto attack = rise >= 1.0 ? 1.0 : dsp::portableSin((dsp::kPi * 0.5) * rise);
    if (!released || releasePublication > known || time <= endSeconds + kHold)
      return attack;
    if (time >= endSeconds + kHold + kRelease)
      return 0.0;
    return attack * dsp::portableCos((dsp::kPi * 0.5) * ((time - (endSeconds + kHold)) / kRelease));
  }
};

struct ModelPoint {
  double frequency = 0.0;
  double phase = 0.0;
};

struct ModelRow {
  std::int64_t frame = -1;
  std::array<ModelPoint, kNotePartials> lane{};
};

struct TrackingLane {
  std::array<Complex, 7> band{};
  Complex previous{};
};

struct RotationState {
  double angle = 0.0;
  double rate = 0.0;
  bool initialized = false;
};

struct TrialEpoch {
  std::int64_t frame = 0;
  std::array<double, kNotePartials> cents{};
  std::array<double, kNotePartials> frequency{};
  std::array<double, kNotePartials> phaseBefore{};
  bool ordered = true;
};

struct TrialObservation {
  std::int64_t frame = -1;
  std::array<double, kNotePartials> energy{};
  std::array<double, kNotePartials> deviation{};
};

struct FitObservation {
  std::int64_t frame = -1;
  double common = 0.0;
  std::array<double, kNotePartials> amplitude{};
  std::array<double, kNotePartials> deviation{};
  std::array<std::uint8_t, kNotePartials> maskers{};
};

struct IsolationRow {
  std::int64_t frame = -1;
  std::array<std::uint8_t, kNotePartials> state{};
};

struct RotationCap {
  static constexpr double kHertz = 4000.0;

  std::int64_t balance = 0;
  double greatestLow = 0.0;
  double leastHigh = std::numeric_limits<double>::infinity();
  bool previous = true;

  void add(double frequency, std::int64_t count = 1) noexcept {
    if (frequency <= kHertz) {
      balance += count;
      greatestLow = std::max(greatestLow, frequency);
    } else {
      balance -= count;
      leastHigh = std::min(leastHigh, frequency);
    }
  }

  [[nodiscard]] bool eligible() const noexcept {
    return balance > 0 || (balance == 0 && (greatestLow + leastHigh) * 0.5 <= kHertz);
  }
};

struct NoteTrack {
  std::array<ModelRow, kModelHistory> rows{};
  std::array<TrackingLane, kNotePartials> tracking{};
  std::array<FitLane, kNotePartials> fit{};
  std::array<FitLane, kNotePartials> baseFit{};
  std::array<RotationState, kNotePartials> rotation{};
  std::array<RotationCap, kNotePartials> rotationCap{};
  std::array<double, kNotePartials> seed{};
  std::array<TrialEpoch, kTrackingEpochs.size() + 1u> epochs{};
  std::array<TrialObservation, 2> observations{};
  std::array<FitObservation, kRestatementHistory> fitObservations{};
  std::array<IsolationRow, 5> isolation{};
  std::array<double, kNotePartials> energy{};
  std::array<double, kNotePartials> weightedDeviation{};
  std::array<double, kNotePartials> previousFrequency{};
  double common = 0.0;
  double baseCommon = 0.0;
  std::int64_t firstGate = 0;
  std::int64_t nextFrame = 0;
  std::int64_t capFrame = -1;
  std::uint32_t epochCount = 0u;
  std::uint32_t nextEpoch = 0u;
  std::uint32_t observationsUsed = 0u;
  std::uint32_t initialLanesReady = 0u;
  bool initialized = false;
  bool adopted = false;
  bool scouted = false;
  bool seedReady = false;
};

struct FrameMember {
  std::uint32_t note = 0u;
  std::uint16_t harmonic = 0u;
  NoteId id = 0u;
  double start = 0.0;
  CoreTick publication = 0u;
  std::uint8_t midi = 0u;
  double frequency = 0.0;
  double gate = 0.0;
};

struct MeasuredMoment {
  std::int64_t frame = -1;
  std::array<Moments, 2> channels{};
};

struct Lane {
  PartialId id{};
  std::int64_t frame = -2;
  std::array<MeasuredMoment, kMomentHistory> moments{};
  std::array<Complex, 2> previous{}, coefficient{};
  std::array<Complex, 2> cluster{};
  double rotation = 0.0;
  double previousRotation = 0.0;
  double rotationRate = 0.0;
  double previousRotationRate = 0.0;
  double joinOffset = 0.0;
  double isolation = 1.0;
  bool kept = false;
};

struct ActiveBlock {
  std::array<PartialId, kClusterMembers> ids{};
  GramSolve solver{};
  std::uint32_t count = 0u;
  std::int64_t frame = -2;
};

struct GramHistory {
  Complex plain{}, cosine{}, sine{};
  PartialId left{}, right{};
  std::int64_t frame = -2;
};

struct FrameBlock {
  std::array<std::uint32_t, kClusterMembers> member{};
  std::uint32_t count = 0u;
};

enum class ModelStage : std::uint8_t {
  ScoutBegin,
  ScoutRows,
  ScoutFinish,
  Initialize,
  InitializeLanes,
  FitRows,
  CollectPartials,
  Select,
  Measure,
  Topology,
  Gram,
  Solve,
  Rotate,
  Synthesize,
  Commit,
};

constexpr std::uint32_t kMaximumNoteStages =
    4u + kScoutRowStages + (kNotePartials + kInitLaneChunk - 1u) / kInitLaneChunk +
    kFitStagesPerNote;
constexpr std::uint32_t kMaximumRenderStages =
    kMaximumNotes * kMaximumNoteStages + kScoutRowStages + 1u + 2u * (kMaximumLanes / kLaneChunk) +
    kMaximumLanes / kMeasureLaneChunk + (kPairsPerCap + kPairChunk - 1u) / kPairChunk + 4u;

struct RenderJob {
  dsp::StageSchedule<kMaximumRenderStages, kRenderSlots> schedule;
  std::array<FrameBlock, kMaximumLanes> components{};
  std::array<double, kCoreHop> left{}, right{};
  HeldS3Accumulator held;
  std::uint32_t slot = 0u;
  std::uint32_t count = 0u;
  std::uint32_t selected = 0u;
  std::uint32_t pairs = 0u;
  std::uint32_t clusterWork = 0u;
  std::array<CoreTick, kRenderSlots> slotTicks{};
  CoreTick known = 0u;
  std::int64_t frame = 0;
  bool active = false;
};

struct FitPreview {
  dsp::StageSchedule<kMaximumNotes, kPreviewSlots> schedule;
  std::int64_t frame = -1;
  std::uint32_t slot = 0u;
  bool active = false;
};

struct ScoutReservation {
  NoteId note = 0u;
  std::uint32_t index = 0u;
  std::uint32_t rows = 0u;
};

[[nodiscard]] bool sameId(PartialId first, PartialId second) noexcept {
  return first.noteId == second.noteId && first.harmonic == second.harmonic;
}

[[nodiscard]] bool memberRank(const FrameMember &a, const FrameMember &b) noexcept {
  if ((a.gate > 0.0) != (b.gate > 0.0))
    return a.gate > 0.0;
  if (a.harmonic != b.harmonic)
    return a.harmonic < b.harmonic;
  if (a.frequency != b.frequency)
    return a.frequency < b.frequency;
  return std::tie(a.start, a.midi, a.publication, a.id) <
         std::tie(b.start, b.midi, b.publication, b.id);
}

[[nodiscard]] bool memberOrder(const FrameMember &a, const FrameMember &b) noexcept {
  return std::tie(a.start, a.midi, a.publication, a.id, a.harmonic) <
         std::tie(b.start, b.midi, b.publication, b.id, b.harmonic);
}

[[nodiscard]] bool validDecision(const NoteDecision &decision) noexcept {
  return decision.noteId != 0u && decision.midi <= 127u && std::isfinite(decision.referenceCents) &&
         std::isfinite(decision.start) && std::isfinite(decision.end) &&
         std::isfinite(decision.parentEnd) &&
         (!decision.overrideTheta || std::isfinite(decision.thetaCents)) &&
         decision.start >= -static_cast<double>(kCoreRate) &&
         decision.start < static_cast<double>(std::numeric_limits<std::int64_t>::max() / 2) &&
         (decision.kind != NoteKind::Split || decision.parentId != 0u);
}

} // namespace

struct Core::State {
  std::array<Note, kMaximumNotes> notes{};
  std::array<NoteAlias, kMaximumNotes> aliases{};
  std::array<NoteTrack, kMaximumNotes> tracking{};
  std::array<std::uint32_t, kMaximumNotes> present{};
  std::uint32_t presentCount = 0u;
  std::array<CoreInput, kAudioHistory> audio{};
  std::array<CoreInput, kAudioHistory / 2u> modelAudio{};
  HeldS3Rows<4u + kHistorySlack / kCoreHop> synthesisRows;
  std::array<Lane, kMaximumLanes> lanes{};
  std::array<ActiveBlock, kMaximumBlocks> blocks{};
  std::array<FrameMember, kMaximumNotes * kNotePartials> candidate{};
  std::array<std::uint32_t, kMaximumLanes> selected{};
  std::array<std::uint32_t, kMaximumLanes> parents{};
  std::array<std::uint32_t, kMaximumLanes> countInRoot{};
  std::array<bool, kMaximumLanes> dropped{};
  std::array<GroupLane, kMaximumLanes> groupLanes{};
  std::array<GroupResult, kMaximumLanes> groupOutput{};
  std::array<GroupEdge, kMaximumPairs> groupEdges{};
  std::array<std::array<Complex, kMaximumLanes>, kMaximumLanes> pairValue{};
  std::array<GramHistory, kMaximumPairs> gramHistory{};
  GroupPhase groupPhase;
  std::array<Complex, kClusterHops> gramPhase{};
  std::array<std::array<double, 7>, kTrackingPeriod> trackingWindow{};
  std::array<float, Scout::kWindow> scoutInput{};
  Scout scout;
  ScoutReservation pendingScout;
  double trackingWeight = 0.0;
  MomentWindow<40> isolatedWindow{true};
  MomentWindow<kClusterHops> clusterWindow{false};
  Queue<NoteDecision, kMaximumEdits> edits;
  TuningHistory tuning;
  ModelRateFilter rateFilter;
  Queue<TraceRecord, kTraceCapacity> trace;
  std::array<NoteDecision, kMaximumEdits> sameTick{};
  RenderJob job;
  FitPreview preview;
  Budget budget = Budget::Normal;
  BudgetStatistics budgetStats{};
  CoreTick inputEnd = 0u;
  CoreTick modelEnd = 0u;
  CoreTick advanced = 0u;
  std::uint32_t renderDelay = 0u;
  std::uint32_t channels = 1u;
  std::uint32_t salt = 0u;
  std::uint32_t outputLatency = kOutputDelay;
  std::uint32_t laneLimit = kNotePartials;
  std::uint32_t calmFrames = 0u;
  std::int64_t nextFrame = 0;
  bool traceEnabled = false;
  bool scoutReady = false;

  void reset() noexcept {
    notes.fill({});
    aliases.fill({});
    presentCount = 0u;
    audio.fill({});
    modelAudio.fill({});
    synthesisRows.reset();
    lanes.fill({});
    blocks.fill({});
    gramHistory.fill({});
    edits.clear();
    tuning.clear();
    groupPhase.reset();
    scout.reset();
    pendingScout = {};
    trace.clear();
    inputEnd = modelEnd = advanced = 0u;
    renderDelay = 0u;
    nextFrame = 0;
    job.active = false;
    preview.frame = -1;
    preview.active = false;
    budgetStats = {};
    laneLimit = kNotePartials;
    calmFrames = 0u;
  }

  [[nodiscard]] Note *find(NoteId id) noexcept {
    for (auto &note : notes) {
      if (note.id == id)
        return &note;
    }
    return nullptr;
  }

  [[nodiscard]] Note *findReleaseTarget(NoteId id) noexcept {
    if (auto *found = find(id))
      return found;
    for (const auto &alias : aliases) {
      if (alias.original == id)
        return find(alias.replacement);
    }
    return nullptr;
  }

  void rejectSplit(const NoteDecision &decision, const NoteDecision *sameTickEnd) noexcept {
    if (decision.kind != NoteKind::Split)
      return;
    auto *parent = findReleaseTarget(decision.parentId);
    if (!parent)
      return;
    // Ends are processed before starts. If the child already ended in this
    // batch, no future event will release the parent through an alias.
    if (sameTickEnd) {
      release(*parent, decision.parentEnd, decision.publishTick);
      return;
    }
    // Only the latest refused split can receive a later release from the detector.
    for (auto &alias : aliases) {
      if (alias.original == decision.parentId || alias.replacement == parent->id) {
        alias = {decision.noteId, parent->id};
        return;
      }
    }
    for (auto &alias : aliases) {
      if (alias.original == 0u) {
        alias = {decision.noteId, parent->id};
        return;
      }
    }
  }

  void log(TraceKind kind, const NoteDecision &event, CoreTick due) noexcept {
    if (traceEnabled)
      static_cast<void>(trace.push(
          TraceRecord{kind, event.publishTick, due, event.noteId, event.parentId, 0u, {}}));
  }

  void release(Note &note, double end, CoreTick publication) noexcept {
    note.estimateEnd = end;
    note.endSeconds =
        std::max(end / kCoreRate, static_cast<double>(publication) / kCoreRate - kReleaseDeadline);
    if (note.endSeconds - note.startSeconds <= kShortNote)
      note.endSeconds = std::max(note.endSeconds, note.startSeconds + kMinimumShortNote);
    note.isolationLast = static_cast<std::int64_t>(
        std::floor((note.endSeconds + kHold + kRelease + kIsolationTail) * kFrameRate));
    note.releasePublication = publication;
    note.released = true;
  }

  void admit(const NoteDecision &decision, const NoteDecision *sameTickEnd,
             CoreTick dispatch) noexcept {
    const auto publication = static_cast<double>(decision.publishTick) / kCoreRate;
    const auto start =
        std::max(decision.start / kCoreRate,
                 publication - (static_cast<double>(kModelDelay) / kCoreRate - kGateLead));
    if (sameTickEnd != nullptr) {
      const auto estimateEnd =
          sameTickEnd->kind == NoteKind::EditOff ? decision.start : sameTickEnd->end;
      const auto end = std::max(estimateEnd / kCoreRate, publication - kReleaseDeadline);
      if (end - start <= kShortNote) {
        rejectSplit(decision, sameTickEnd);
        return;
      }
    }
    const auto modelStart = std::max(0.0, start - kNoteHistory);
    const auto first = static_cast<std::int64_t>(modelStart * kCoreRate) / kCoreHop;
    auto firstGate =
        std::max(first, static_cast<std::int64_t>(std::floor((start - kAttackHalf) * kFrameRate)));
    while (static_cast<double>(firstGate * kCoreHop) / kCoreRate <= start - kAttackHalf)
      ++firstGate;
    // Linear interpolation sees the first nonzero gate one frame before its centre.
    const auto contribution = std::max<std::int64_t>(0, (firstGate - 1) * kCoreHop + 1);
    const auto due = static_cast<CoreTick>(contribution) + outputLatency;
    if (budget == Budget::Zero || dispatch > static_cast<CoreTick>(contribution) + kModelDelay) {
      log(TraceKind::DeadlineMiss, decision, due);
      rejectSplit(decision, sameTickEnd);
      return;
    }
    auto *note = find(0u);
    if (!note) {
      log(TraceKind::PoolExhausted, decision, due);
      rejectSplit(decision, sameTickEnd);
      return;
    }
    const auto reference =
        100.0 * (static_cast<double>(decision.midi) - 69.0) + decision.referenceCents;
    const auto fundamental = 440.0 * centsRatio(reference);
    const auto count =
        std::clamp(kFrequencyLimit / fundamental, 1.0, static_cast<double>(kNotePartials));
    *note = {};
    note->id = decision.noteId;
    note->fundamental = fundamental;
    note->startSeconds = start;
    note->estimateStart = decision.start;
    note->publication = decision.publishTick;
    note->firstFrame = first;
    note->firstContribution = contribution;
    note->isolationFirst = static_cast<std::int64_t>(std::ceil(start * kFrameRate - 1.0e-9)) - 20;
    note->partials = static_cast<std::uint32_t>(count);
    if (budget == Budget::Normal && note->partials > laneLimit) {
      budgetStats.droppedLanes += note->partials - laneLimit;
      note->partials = laneLimit;
    }
    note->midi = decision.midi;
    note->overrideTheta = decision.overrideTheta;
    note->thetaCents = decision.thetaCents;
    auto &track = tracking[static_cast<std::size_t>(note - notes.data())];
    // The histories live in the prepared pool, including during slot reuse.
    std::destroy_at(&track);
    std::construct_at(&track);
    track.firstGate = firstGate;
    if (sameTickEnd)
      release(*note, sameTickEnd->kind == NoteKind::EditOff ? decision.start : sameTickEnd->end,
              decision.publishTick);
    if (decision.kind == NoteKind::Split) {
      if (auto *parent = findReleaseTarget(decision.parentId))
        release(*parent, decision.parentEnd, decision.publishTick);
    }
    log(TraceKind::Applied, decision, due);
  }

  void applyEdits(CoreTick through) noexcept {
    while (!edits.empty() && edits.front().publishTick <= through) {
      const auto timestamp = edits.front().publishTick;
      auto firstStart = sameTick.end();
      auto endOff = sameTick.begin();
      while (!edits.empty() && edits.front().publishTick == timestamp) {
        const auto event = edits.pop();
        if (event.kind == NoteKind::Off || event.kind == NoteKind::EditOff)
          *endOff++ = event;
        else
          *--firstStart = event;
      }
      for (auto it = sameTick.begin(); it != endOff; ++it) {
        if (auto *note = findReleaseTarget(it->noteId))
          release(*note, it->kind == NoteKind::EditOff ? note->estimateStart : it->end, timestamp);
      }
      std::sort(firstStart, sameTick.end(), [](const NoteDecision &a, const NoteDecision &b) {
        if (a.start != b.start)
          return a.start < b.start;
        if (a.midi != b.midi)
          return a.midi < b.midi;
        return a.noteId < b.noteId;
      });
      for (auto it = firstStart; it != sameTick.end(); ++it) {
        const auto prior = std::find_if(sameTick.begin(), endOff, [&](const NoteDecision &event) {
          return event.noteId == it->noteId;
        });
        admit(*it, prior == endOff ? nullptr : &*prior, through);
      }
    }
  }

  [[nodiscard]] CoreInput inputAt(std::int64_t tick) const noexcept {
    if (tick < 0 || static_cast<CoreTick>(tick) >= inputEnd ||
        inputEnd - static_cast<CoreTick>(tick) > kAudioHistory)
      return {};
    return audio[static_cast<CoreTick>(tick) % kAudioHistory];
  }

  void updateModelAudio() noexcept {
    if (modelEnd + ModelRateFilter::kRadius >= inputEnd)
      return;
    const auto tick = static_cast<std::int64_t>(modelEnd);
    const auto left =
        rateFilter.apply(tick, [&](std::int64_t index) { return inputAt(index).left; });
    const auto right = channels == 1u ? left : rateFilter.apply(tick, [&](std::int64_t index) {
      return inputAt(index).right;
    });
    modelAudio[(modelEnd / 2u) % modelAudio.size()] = {left, right};
    modelEnd += 2u;
  }

  [[nodiscard]] CoreInput modelAt(std::int64_t tick) const noexcept {
    if (tick < 0 || static_cast<CoreTick>(tick) >= modelEnd ||
        modelEnd - static_cast<CoreTick>(tick) > kAudioHistory)
      return {};
    return modelAudio[(static_cast<CoreTick>(tick) / 2u) % modelAudio.size()];
  }

  [[nodiscard]] float midAt(std::int64_t tick) const noexcept {
    const auto value = inputAt(tick);
    return 0.5F * value.left + 0.5F * value.right;
  }

  [[nodiscard]] const std::array<double, 7> &trackingBasis(std::int64_t tick) const noexcept {
    return trackingWindow[static_cast<std::size_t>((tick % kTrackingPeriod + kTrackingPeriod) %
                                                   kTrackingPeriod)];
  }

  [[nodiscard]] Complex trackingCarrier(const TrialEpoch &epoch, std::uint32_t harmonic,
                                        std::int64_t tick) const noexcept {
    const auto offset = static_cast<double>(tick - epoch.frame * kCoreHop + 1);
    return oscillator(-epoch.phaseBefore[harmonic] -
                      kPhaseScale * epoch.frequency[harmonic] * offset);
  }

  void accumulateInitialTracking(TrackingLane &lane, const TrialEpoch &epoch,
                                 std::uint32_t harmonic, std::int64_t begin,
                                 std::int64_t end) const noexcept {
    const auto first = std::max(begin, epoch.frame * kCoreHop);
    if (first >= end)
      return;
    const auto stride = oscillator(-kPhaseScale * epoch.frequency[harmonic]);
    auto carrier = trackingCarrier(epoch, harmonic, first);
    for (auto tick = first; tick < end; ++tick) {
      const auto signal = static_cast<double>(midAt(tick)) * carrier;
      const auto &basis = trackingBasis(tick);
      for (std::size_t i = 0; i < basis.size(); ++i)
        lane.band[i] += basis[i] * signal;
      carrier *= stride;
    }
  }

  void moveTracking(TrackingLane &lane, const NoteTrack &track, const Note &note,
                    std::uint32_t harmonic, std::int64_t center) const noexcept {
    const auto begin = center + kTrackingRadius - kCoreHop;
    const auto oldBegin = begin - kTrackingPeriod;
    const auto &next = track.epochs[trialEpoch(track, begin / kCoreHop)];
    const auto &former = track.epochs[trialEpoch(track, oldBegin / kCoreHop)];
    auto current = trackingCarrier(next, harmonic, begin);
    auto previous = trackingCarrier(former, harmonic, oldBegin);
    const auto stride = oscillator(-kPhaseScale * next.frequency[harmonic]);
    const auto oldStride = oscillator(-kPhaseScale * former.frequency[harmonic]);
    const auto origin = note.firstFrame * kCoreHop;
    for (std::int64_t j = 0; j < kCoreHop; ++j) {
      const auto now = begin + j;
      const auto old = oldBegin + j;
      const auto signal = static_cast<double>(midAt(now)) * current -
                          (old < origin ? 0.0 : static_cast<double>(midAt(old))) * previous;
      const auto &basis = trackingBasis(now);
      for (std::size_t i = 0; i < basis.size(); ++i)
        lane.band[i] += basis[i] * signal;
      current *= stride;
      previous *= oldStride;
    }
  }

  [[nodiscard]] Complex trackValue(const TrackingLane &lane, const TrialEpoch &epoch,
                                   std::uint32_t harmonic, std::int64_t center) const noexcept {
    constexpr std::array<double, 4> amplitude{0.35875, 0.48829, 0.14128, 0.01168};
    const auto &basis = trackingBasis(center);
    auto sum = amplitude[0] * lane.band[0];
    for (std::uint32_t i = 1; i < amplitude.size(); ++i) {
      const auto real = 2 * i - 1;
      const auto imaginary = real + 1;
      sum +=
          amplitude[i] * (basis[real] * lane.band[real] + basis[imaginary] * lane.band[imaginary]);
    }
    const auto endpoint = center + kTrackingRadius;
    return (sum + (0.00006 * midAt(endpoint)) * trackingCarrier(epoch, harmonic, endpoint)) *
           trackingWeight;
  }

  [[nodiscard]] double trialFrequency(std::size_t index, std::uint32_t harmonic, std::int64_t frame,
                                      bool other) const noexcept {
    const auto &note = notes[index];
    const auto &track = tracking[index];
    if (track.epochCount == 0u || (other && track.adopted && frame < track.firstGate + 32))
      return note.fundamental * harmonic;
    return track.epochs[trialEpoch(track, frame)].frequency[harmonic - 1u];
  }

  [[nodiscard]] std::uint32_t trialEpoch(const NoteTrack &track,
                                         std::int64_t frame) const noexcept {
    auto index = track.epochCount - 1u;
    while (index > 0u && track.epochs[index].frame > frame)
      --index;
    return index;
  }

  [[nodiscard]] bool matchesMasker(std::size_t index, double frequency, std::int64_t frame,
                                   CoreTick known, bool retrospectivelyScouted) const noexcept {
    const auto &other = notes[index];
    const auto &track = tracking[index];
    if (other.id == 0u || other.publication > known || frame < other.firstFrame ||
        frame < other.isolationFirst ||
        (other.released && other.releasePublication <= known && frame > other.isolationLast))
      return false;
    if (track.epochCount == 0u ||
        (track.adopted && frame < track.firstGate + 32 && !retrospectivelyScouted)) {
      const auto nearest = std::clamp(std::round(frequency / other.fundamental), 1.0,
                                      static_cast<double>(other.partials));
      return std::abs(nearest * other.fundamental - frequency) < kIsolationRadius;
    }
    const auto &epoch = track.epochs[trialEpoch(track, frame)];
    const auto first = epoch.frequency.begin();
    const auto last = first + other.partials;
    if (!epoch.ordered)
      return std::any_of(first, last,
                         [&](double f) { return std::abs(f - frequency) < kIsolationRadius; });
    const auto lower = std::upper_bound(first, last, frequency - kIsolationRadius);
    return lower != last && *lower < frequency + kIsolationRadius;
  }

  [[nodiscard]] std::uint8_t countMaskers(std::size_t index, double frequency, std::int64_t frame,
                                          CoreTick known, bool stopAtFirst = false) const noexcept {
    std::uint8_t count = 0u;
    for (const auto i : std::span(present.data(), presentCount)) {
      if (i == index || !matchesMasker(i, frequency, frame, known, false))
        continue;
      ++count;
      if (stopAtFirst)
        break;
    }
    return count;
  }

  [[nodiscard]] ModelPoint modelPoint(std::size_t index, std::uint32_t harmonic,
                                      std::int64_t frame) const noexcept {
    const auto &track = tracking[index];
    if (frame >= 0) {
      const auto &row = track.rows[static_cast<CoreTick>(frame) % kModelHistory];
      if (row.frame == frame)
        return row.lane[harmonic - 1u];
    }
    const auto &note = notes[index];
    const auto frequency = trialFrequency(index, harmonic, frame, false);
    if (frame > 0 && frame == track.nextFrame) {
      const auto &previous = track.rows[static_cast<CoreTick>(frame - 1) % kModelHistory];
      if (previous.frame == frame - 1) {
        // The phase at the first unfit row is already determined by the
        // preceding two frequencies, even though its own frequency is not.
        const auto &earlier = track.rows[static_cast<CoreTick>(frame - 2) % kModelHistory];
        const auto center = note.fundamental * harmonic * centsRatio(track.seed[harmonic - 1u]);
        const auto older =
            earlier.frame == frame - 2 ? earlier.lane[harmonic - 1u].frequency : center;
        const auto &prior = previous.lane[harmonic - 1u];
        return {frequency, prior.phase + kPhaseScale * ((kCoreHop - 1u) * older + prior.frequency)};
      }
    }
    const auto phase =
        static_cast<double>((frame - note.firstFrame) * kCoreHop + 1) * kPhaseScale * frequency;
    return {frequency, phase};
  }

  [[nodiscard]] bool canScout(std::uint32_t index, CoreTick known) const noexcept {
    const auto &note = notes[index];
    const auto &track = tracking[index];
    const auto scoutEnd = (track.firstGate + 48) * kCoreHop;
    return !track.initialized && !track.scouted && scoutReady && note.partials >= 8u &&
           scoutEnd + 1 >= Scout::kWindow && static_cast<CoreTick>(scoutEnd) < known;
  }

  void beginScout(std::uint32_t index) noexcept {
    auto &track = tracking[index];
    const auto &note = notes[index];
    const auto scoutEnd = (track.firstGate + 48) * kCoreHop;
    for (std::size_t i = 0; i < scoutInput.size(); ++i)
      scoutInput[i] = midAt(scoutEnd - Scout::kWindow + 1 + static_cast<std::int64_t>(i));
    static_cast<void>(scout.begin(note.fundamental, note.partials,
                                  std::span<const float, Scout::kWindow>(scoutInput)));
    track.scouted = true;
  }

  void finishScout(std::uint32_t index) noexcept {
    auto &track = tracking[index];
    const auto result = scout.result();
    track.seed = result.offsets;
    track.adopted = result.adopted;
    track.seedReady = true;
  }

  [[nodiscard]] static std::int64_t firstTrackingFrame(const Note &note) noexcept {
    auto first =
        std::max(note.firstFrame,
                 static_cast<std::int64_t>(std::floor((note.startSeconds + 0.030) * kFrameRate)));
    if (static_cast<double>(first * kCoreHop) / kCoreRate < note.startSeconds + 0.030)
      ++first;
    return first;
  }

  void initializeTracking(std::uint32_t index, CoreTick known) noexcept {
    auto &track = tracking[index];
    const auto &note = notes[index];
    if (canScout(index, known)) {
      ++budgetStats.missedScouts;
      if (traceEnabled) {
        const auto due = static_cast<CoreTick>(note.firstContribution) + outputLatency;
        static_cast<void>(trace.push({TraceKind::ScoutMiss, note.publication, due, note.id}));
      }
    }
    track.epochCount = 1u;
    track.nextFrame = firstTrackingFrame(note);
    track.initialized = true;
  }

  void initializeTrackingLanes(std::uint32_t index, std::uint32_t begin,
                               std::uint32_t end) noexcept {
    auto &track = tracking[index];
    const auto &note = notes[index];
    auto &epoch = track.epochs[0];
    if (begin == 0u) {
      epoch.frame = note.firstFrame;
      epoch.cents = track.seed;
      for (std::uint32_t j = 0; j < note.partials; ++j)
        epoch.frequency[j] = note.fundamental * (j + 1u) * centsRatio(epoch.cents[j]);
    }
    const auto start = (firstTrackingFrame(note) - 1) * kCoreHop;
    for (auto j = begin; j < end; ++j) {
      accumulateInitialTracking(track.tracking[j], epoch, j, start - kTrackingRadius,
                                start + kTrackingRadius);
      track.tracking[j].previous = trackValue(track.tracking[j], epoch, j, start);
      track.previousFrequency[j] = epoch.frequency[j];
    }
    track.initialLanesReady = end;
  }

  void updateTrialEpoch(std::size_t index, std::int64_t frame) noexcept {
    auto &track = tracking[index];
    const auto &note = notes[index];
    auto &old = track.observations[static_cast<CoreTick>(frame) % track.observations.size()];
    if (old.frame == frame - static_cast<std::int64_t>(track.observations.size()) &&
        static_cast<double>(old.frame * kCoreHop) / kCoreRate >= note.startSeconds + 0.050) {
      ++track.observationsUsed;
      for (std::uint32_t j = 0; j < note.partials; ++j) {
        track.energy[j] += old.energy[j];
        track.weightedDeviation[j] += old.energy[j] * old.deviation[j];
      }
    }
    if (track.nextEpoch >= kTrackingEpochs.size())
      return;
    const auto epochAt = note.startSeconds + kTrackingEpochs[track.nextEpoch];
    const auto next = static_cast<std::int64_t>(std::ceil(epochAt * kFrameRate - 1.0e-9));
    if (frame + kTrackingRadius / kCoreHop < next)
      return;
    ++track.nextEpoch;
    if (note.released && note.releasePublication <= static_cast<CoreTick>(next * kCoreHop + 32) &&
        epochAt > note.endSeconds) {
      track.nextEpoch = static_cast<std::uint32_t>(kTrackingEpochs.size());
      return;
    }
    if (track.observationsUsed < 5u)
      return;
    const auto &former = track.epochs[track.epochCount - 1u];
    auto cents = former.cents;
    refineTrial(cents, track.energy, track.weightedDeviation, note.partials, track.adopted);
    if (cents == former.cents)
      return;
    auto &epoch = track.epochs[track.epochCount++];
    epoch.frame = next;
    epoch.cents = cents;
    for (std::uint32_t j = 0; j < note.partials; ++j) {
      epoch.frequency[j] = note.fundamental * (j + 1u) * centsRatio(cents[j]);
      epoch.phaseBefore[j] =
          former.phaseBefore[j] +
          kPhaseScale * former.frequency[j] * static_cast<double>((next - former.frame) * kCoreHop);
    }
    epoch.ordered =
        std::is_sorted(epoch.frequency.begin(), epoch.frequency.begin() + note.partials);
  }

  [[nodiscard]] FrequencyFit fitObservation(std::size_t index, FitObservation &observation,
                                            std::array<FitLane, kNotePartials> &accumulator,
                                            double &common) const noexcept {
    const auto &track = tracking[index];
    const auto &note = notes[index];
    const auto &epoch = track.epochs[trialEpoch(track, observation.frame)];
    std::array<double, kNotePartials> weight{}, prior{};
    for (std::uint32_t j = 0; j < note.partials; ++j) {
      weight[j] = accumulator[j].observe(observation.amplitude[j], observation.deviation[j],
                                         observation.maskers[j] == 0u);
      prior[j] = epoch.cents[j] - track.seed[j];
    }
    const auto fitted =
        fitFrequencies(accumulator, observation.deviation, weight, prior, note.partials, common);
    common = fitted.common;
    observation.common = common;
    return fitted;
  }

  void restateFit(std::size_t index, std::int64_t frame, CoreTick known) noexcept {
    auto &track = tracking[index];
    const auto &note = notes[index];
    const auto first = std::max(note.firstFrame, frame - kRestatementHistory + 1);
    bool changed = false;
    for (const auto i : std::span(present.data(), presentCount)) {
      const auto &other = notes[i];
      if (i == index || other.id == 0u || other.publication > known)
        continue;
      const auto isolationBegin = other.isolationFirst;
      const auto available = std::max(
          isolationBegin,
          static_cast<std::int64_t>(std::ceil(
              (static_cast<double>(other.publication) - kFitLookahead) / kCoreHop - 1.0e-9)));
      const auto &otherTrack = tracking[i];
      const auto scoutAvailable =
          otherTrack.adopted ? std::max(available, otherTrack.firstGate + 32) : available;
      if (frame != available && frame != scoutAvailable)
        continue;
      const bool useScout = otherTrack.adopted && frame == scoutAvailable;
      const bool reviseNominal = useScout && scoutAvailable > available;
      for (auto row = std::max(first, isolationBegin); row < frame; ++row) {
        auto &observation = track.fitObservations[static_cast<CoreTick>(row) % kRestatementHistory];
        if (observation.frame != row)
          continue;
        for (std::uint32_t j = 0; j < note.partials; ++j) {
          const auto frequency = trialFrequency(index, j + 1u, row, false);
          const auto remove = reviseNominal && matchesMasker(i, frequency, row, known, false);
          const auto add = matchesMasker(i, frequency, row, known, useScout);
          if (remove != add) {
            const auto count = static_cast<int>(observation.maskers[j]);
            observation.maskers[j] =
                static_cast<std::uint8_t>(count + static_cast<int>(add) - static_cast<int>(remove));
            changed = true;
          }
        }
      }
    }
    if (!changed)
      return;
    track.fit = track.baseFit;
    track.common = track.baseCommon;
    for (auto row = first; row < frame; ++row) {
      auto &observation = track.fitObservations[static_cast<CoreTick>(row) % kRestatementHistory];
      if (observation.frame == row)
        static_cast<void>(fitObservation(index, observation, track.fit, track.common));
    }
  }

  void advanceTracking(std::size_t index, std::int64_t through) noexcept {
    auto &track = tracking[index];
    const auto &note = notes[index];
    for (auto frame = track.nextFrame; frame <= through; ++frame) {
      updateTrialEpoch(index, frame);
      const auto tick = frame * kCoreHop;
      const auto known = static_cast<CoreTick>(tick + kFitLookahead);
      const bool fitActive = !note.released || note.releasePublication > known ||
                             static_cast<double>(tick) / kCoreRate <= note.endSeconds + 0.25;
      auto &observation =
          track.observations[static_cast<CoreTick>(frame) % track.observations.size()];
      auto &fit = track.fitObservations[static_cast<CoreTick>(frame) % kRestatementHistory];
      if (fit.frame >= 0) {
        for (std::uint32_t j = 0; j < note.partials; ++j) {
          static_cast<void>(
              track.baseFit[j].observe(fit.amplitude[j], fit.deviation[j], fit.maskers[j] == 0u));
        }
        track.baseCommon = fit.common;
      }
      restateFit(index, frame, known);
      observation.frame = frame;
      fit.frame = frame;
      const auto &epoch = track.epochs[trialEpoch(track, frame)];
      const auto &endEpoch = track.epochs[trialEpoch(track, (tick + kTrackingRadius) / kCoreHop)];
      for (std::uint32_t j = 0; j < note.partials; ++j) {
        const auto fundamental = note.fundamental * (j + 1u);
        const auto frequency = epoch.frequency[j];
        auto &lane = track.tracking[j];
        if (fitActive) {
          moveTracking(lane, track, note, j, tick);
          const auto current = trackValue(lane, endEpoch, j, tick);
          const auto frequencyDelta =
              phaseDifference(current * std::conj(lane.previous)) / (kPhaseScale * kCoreHop);
          lane.previous = current;
          const auto base = ((kCoreHop - 1u) * track.previousFrequency[j] + frequency) / kCoreHop;
          const auto measured = std::max(base + frequencyDelta, 0.5 * base);
          const auto measuredCents = 1200.0 * dsp::portableLog2(measured / fundamental);
          observation.energy[j] = std::norm(current);
          observation.deviation[j] = measuredCents;
          fit.amplitude[j] = std::sqrt(observation.energy[j]);
          fit.deviation[j] = measuredCents - track.seed[j];
          fit.maskers[j] = countMaskers(index, frequency, frame, known);
        } else {
          observation.energy[j] = observation.deviation[j] = 0.0;
          fit.amplitude[j] = fit.deviation[j] = 0.0;
          fit.maskers[j] = 0u;
        }
        track.previousFrequency[j] = frequency;
      }
      const auto fitted = fitObservation(index, fit, track.fit, track.common);
      auto &row = track.rows[static_cast<CoreTick>(frame) % kModelHistory];
      const auto &previous = track.rows[static_cast<CoreTick>(frame - 1) % kModelHistory];
      const auto &earlier = track.rows[static_cast<CoreTick>(frame - 2) % kModelHistory];
      row.frame = frame;
      for (std::uint32_t j = 0; j < note.partials; ++j) {
        const auto nominal = note.fundamental * (j + 1u);
        const auto center = nominal * centsRatio(track.seed[j]);
        const auto previousPhase =
            previous.frame == frame - 1
                ? previous.lane[j].phase
                : (static_cast<double>((frame - 1 - note.firstFrame) * kCoreHop + 1) * kPhaseScale *
                   center);
        const auto previousFrequency =
            previous.frame == frame - 1 ? previous.lane[j].frequency : center;
        const auto olderFrequency = earlier.frame == frame - 2 ? earlier.lane[j].frequency : center;
        const auto target = nominal * centsRatio(track.seed[j] + fitted.offsets[j] + fitted.common);
        row.lane[j] = {previousFrequency + kFrequencyBlend * (target - previousFrequency),
                       previousPhase +
                           kPhaseScale * ((kCoreHop - 1u) * olderFrequency + previousFrequency)};
      }
    }
    track.nextFrame = std::max(track.nextFrame, through + 1);
  }

  [[nodiscard]] double rotationShift(const Note &note, double tick, CoreTick known,
                                     bool original) const noexcept {
    if (note.overrideTheta)
      return centsRatio(note.thetaCents) - 1.0;
    if (!original) {
      tick = std::max(tick, note.estimateStart);
      if (note.released && note.releasePublication <= known &&
          tick >= std::max(note.estimateEnd,
                           static_cast<double>(note.releasePublication) - kRowPublication))
        tick = note.estimateEnd;
    }
    tick = std::min(tick, static_cast<double>(known));
    return centsRatio(tuning.at(std::max(0.0, tick), static_cast<std::uint8_t>(note.midi % 12u))) -
           1.0;
  }

  [[nodiscard]] double accumulatedRotation(const Note &note, std::int64_t through, CoreTick known,
                                           bool original) const noexcept {
    double sum = 0.0;
    for (auto sample = note.firstFrame * kCoreHop; sample <= through; sample += kCoreHop) {
      const auto length = std::min(static_cast<std::int64_t>(kCoreHop), through - sample + 1);
      sum += static_cast<double>(length) *
             rotationShift(note, static_cast<double>(sample), known, original);
    }
    return sum;
  }

  [[nodiscard]] MeasuredMoment &measureHop(Lane &lane, const FrameMember &member,
                                           std::int64_t hop) noexcept {
    auto &memo = lane.moments[static_cast<CoreTick>(hop) % kMomentHistory];
    if (memo.frame == hop)
      return memo;
    memo = {};
    memo.frame = hop;
    const auto first = hop * kCoreHop;
    const auto noteOrigin = notes[member.note].firstFrame * kCoreHop;
    const auto frequency = modelPoint(member.note, member.harmonic, hop - 1).frequency;
    const auto step = -kPhaseScale * frequency;
    const auto stride = oscillator(2.0 * step);
    auto phasor = oscillator(-modelPoint(member.note, member.harmonic, hop).phase);
    for (std::uint32_t i = 0; i < kCoreHop; i += 2u) {
      const auto tick = first + i;
      if (tick >= noteOrigin) {
        const auto sample = modelAt(tick);
        memo.channels[0].add(i, (2.0 * sample.left) * phasor);
        if (channels == 2u)
          memo.channels[1].add(i, (2.0 * sample.right) * phasor);
      }
      phasor *= stride;
    }
    return memo;
  }

  [[nodiscard]] double isolationAt(const FrameMember &member, std::int64_t frame) noexcept {
    double isolation = 0.0;
    for (std::int64_t age = 0; age < 5; ++age) {
      const auto row = std::max(frame - age, notes[member.note].firstFrame);
      auto &view = tracking[member.note].isolation[static_cast<CoreTick>(row) % 5u];
      if (view.frame != row) {
        view.frame = row;
        view.state.fill(0u);
      }
      auto &state = view.state[member.harmonic - 1u];
      if (state == 0u) {
        const auto frequency = trialFrequency(member.note, member.harmonic, row, false);
        const auto known = static_cast<CoreTick>(row * kCoreHop) + kModelDelay - kCoreHop;
        state = countMaskers(member.note, frequency, row, known, true) != 0u ? 1u : 2u;
      }
      isolation += state == 2u ? 0.2 : 0.0;
    }
    return isolation;
  }

  [[nodiscard]] std::uint32_t root(std::uint32_t index) noexcept {
    while (parents[index] != index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  [[nodiscard]] Complex gramEntry(std::uint32_t firstSlot, std::uint32_t secondSlot,
                                  std::int64_t frame) noexcept {
    const bool flip = selected[firstSlot] > selected[secondSlot];
    const auto &left = candidate[flip ? secondSlot : firstSlot];
    const auto &right = candidate[flip ? firstSlot : secondSlot];
    const auto &a = notes[left.note];
    const auto &b = notes[right.note];
    const auto first = std::max(a.firstFrame, b.firstFrame);
    const auto ia = selected[flip ? secondSlot : firstSlot];
    const auto ib = selected[flip ? firstSlot : secondSlot];
    auto &history = gramHistory[ib * (ib - 1u) / 2u + ia];
    const auto leftId = lanes[ia].id;
    const auto rightId = lanes[ib].id;
    const auto sample = [&](std::int64_t evaluation) {
      if (evaluation < first)
        return Complex{};
      const auto angle = modelPoint(right.note, right.harmonic, evaluation).phase -
                         modelPoint(left.note, left.harmonic, evaluation).phase;
      return oscillator(angle);
    };
    const auto add = [&](std::int64_t at, Complex value) {
      const auto rotation = gramPhase[static_cast<CoreTick>(at) % gramPhase.size()];
      history.plain += value;
      history.cosine += rotation.real() * value;
      history.sine += rotation.imag() * value;
    };
    if (history.frame == frame - 1 && sameId(history.left, leftId) &&
        sameId(history.right, rightId) && frame % 256 != 0) {
      // Entering and departing samples have the same absolute Hann oscillator.
      const auto entering = frame + kClusterHalf - 1;
      add(entering, sample(entering) - sample(entering - kClusterHops));
    } else {
      history = {};
      history.left = leftId;
      history.right = rightId;
      for (auto row = frame - kClusterHalf; row < frame + kClusterHalf; ++row)
        add(row, sample(row));
    }
    history.frame = frame;
    const auto rotation = gramPhase[static_cast<CoreTick>(frame) % gramPhase.size()];
    const auto result =
        (history.plain + rotation.real() * history.cosine + rotation.imag() * history.sine) *
        (1.0 / kClusterHops);
    return flip ? std::conj(result) : result;
  }

  void logBlock(TraceKind kind, const ActiveBlock &block, std::int64_t frame) noexcept {
    if (!traceEnabled)
      return;
    const auto sample = static_cast<CoreTick>(frame) * kCoreHop;
    static_cast<void>(trace.push({kind, sample, sample + outputLatency, 0u, 0u,
                                  static_cast<std::uint8_t>(block.count), block.ids}));
  }

  void solveBlock(const std::array<std::uint32_t, kClusterMembers> &members, std::uint32_t size,
                  std::int64_t frame) noexcept {
    if (size < 2u)
      return;
    std::array<PartialId, kClusterMembers> key{};
    ClusterMatrix gram{};
    std::array<ClusterVector, 2> source{};
    std::array<double, kClusterMembers> gain{};
    double frequencySum = 0.0;
    for (std::uint32_t i = 0; i < size; ++i) {
      const auto slot = members[i];
      frequencySum += candidate[slot].frequency;
      const auto &lane = lanes[selected[slot]];
      key[i] = lane.id;
      gain[i] = candidate[slot].gate * std::sqrt(std::max(0.0, 1.0 - lane.isolation));
      gram[i][i] = 1.0;
      for (std::uint32_t channel = 0; channel < channels; ++channel)
        source[channel][i] = gain[i] * lane.cluster[channel];
      for (std::uint32_t j = 0; j < i; ++j) {
        const auto &a = candidate[members[j]];
        const auto &b = candidate[slot];
        if (a.note != b.note && std::abs(a.frequency - b.frequency) < kPairRadius) {
          gram[j][i] = pairValue[members[j]][slot] * gain[i] * gain[j];
          gram[i][j] = std::conj(gram[j][i]);
        }
      }
    }
    ActiveBlock *block = nullptr;
    for (auto &entry : blocks) {
      if (entry.count == size && entry.frame == frame - 1 &&
          std::equal(key.begin(), key.begin() + size, entry.ids.begin(), sameId)) {
        block = &entry;
        break;
      }
    }
    const bool restart = block == nullptr;
    if (restart) {
      for (auto &entry : blocks) {
        if (entry.frame < frame - 1) {
          block = &entry;
          break;
        }
      }
    }
    if (!block)
      return;
    block->count = size;
    block->ids = key;
    block->frame = frame;
    if (restart)
      logBlock(TraceKind::ClusterAdded, *block, frame);
    block->solver.prepare(gram, size, restart, frequencySum / size);
    for (std::uint32_t channel = 0; channel < channels; ++channel) {
      const auto result = block->solver.solve(source[channel]);
      for (std::uint32_t i = 0; i < size; ++i) {
        auto &lane = lanes[selected[members[i]]];
        lane.coefficient[channel] += gain[i] * (result[i] - source[channel][i]);
      }
    }
  }

  void synthesizeLane(std::uint32_t noteIndex, const Lane &lane, std::int64_t frame,
                      bool departing = false) noexcept {
    constexpr std::array<Complex, 2> zero{};
    const auto &initial = departing ? lane.coefficient : lane.previous;
    const auto &final = departing ? zero : lane.coefficient;
    const auto angle = departing ? lane.rotation : lane.previousRotation;
    const auto drift = departing ? lane.rotationRate : lane.previousRotationRate;
    const bool joining = !departing && lane.joinOffset != 0.0;
    const auto harmonic = lane.id.harmonic;
    const auto &track = tracking[noteIndex];
    const auto &cap = track.rotationCap[harmonic - 1u];
    const auto leftAllowed = track.capFrame == frame ? cap.previous : cap.eligible();
    if (!leftAllowed || frame == 0 || (!joining && angle == 0.0 && drift == 0.0) ||
        (initial == zero && final == zero))
      return;
    const auto start = (frame - 1) * kCoreHop;
    const auto &note = notes[noteIndex];
    const auto phaseStep = modelPoint(noteIndex, harmonic, frame - 2).frequency * kPhaseScale;
    const auto phase0 = modelPoint(noteIndex, harmonic, frame - 1).phase;
    // Crossfade the two rotations instead of sweeping through the phase difference
    // in one hop. Both branches advance at the original pitch until the boundary.
    const auto joinDelta = joining ? oscillator(lane.joinOffset) - 1.0 : Complex{};
    const auto stride = oscillator(2.0 * phaseStep);
    const auto rotationStride = oscillator(2.0 * drift);
    auto phase = oscillator(phase0);
    auto rotation = oscillator(angle);
    for (std::uint32_t j = 0; j < kCoreHop; j += 2u) {
      if (start + j >= note.firstContribution) {
        // Match the zero envelope slope of the held continuation at both ends.
        const auto t = static_cast<double>(j) / kCoreHop;
        const auto mix = t * t * (3.0 - 2.0 * t);
        const auto blended = joining ? rotation + mix * (rotation * joinDelta) : rotation;
        const auto factor = 2.0 * phase * (blended - 1.0);
        const auto l = initial[0] + mix * (final[0] - initial[0]);
        job.left[j] += (l * factor).real();
        if (channels == 2u) {
          const auto r = initial[1] + mix * (final[1] - initial[1]);
          job.right[j] += (r * factor).real();
        }
      }
      phase *= stride;
      rotation *= rotationStride;
    }
  }

  void synthesize(std::uint32_t begin, std::uint32_t end, std::int64_t frame) noexcept {
    for (auto i = begin; i < end; ++i) {
      const auto &member = candidate[i];
      const auto &lane = lanes[selected[i]];
      synthesizeLane(member.note, lane, frame);
      job.held.addLane(frame,
                       {lane.coefficient, modelPoint(member.note, member.harmonic, frame).phase,
                        kPhaseScale * modelPoint(member.note, member.harmonic, frame - 1).frequency,
                        lane.rotation, lane.rotationRate, notes[member.note].firstContribution,
                        tracking[member.note].rotationCap[member.harmonic - 1u].eligible()},
                       channels);
    }
  }

  void commit(std::int64_t frame) noexcept {
    OrdinaryS3Row ordinary{};
    for (std::uint32_t i = 0; i < kCoreHop; i += 2u) {
      const auto l =
          std::isfinite(job.left[i]) && std::abs(job.left[i]) <= std::numeric_limits<float>::max()
              ? static_cast<float>(job.left[i])
              : 0.0F;
      const auto r = channels == 1u ? l
                     : std::isfinite(job.right[i]) &&
                             std::abs(job.right[i]) <= std::numeric_limits<float>::max()
                         ? static_cast<float>(job.right[i])
                         : 0.0F;
      ordinary[i / 2u] = {l, r};
    }
    synthesisRows.publish(frame, advanced, ordinary, job.held.render(channels));
  }

  void updateRotations(std::uint32_t count, std::uint32_t selectedCount, std::uint32_t edgeCount,
                       std::int64_t frame, CoreTick known) noexcept {
    const auto tick = static_cast<double>(frame * kCoreHop);
    for (std::uint32_t i = 0; i < count; ++i) {
      const auto &member = candidate[i];
      const auto &note = notes[member.note];
      auto &rotation = tracking[member.note].rotation[member.harmonic - 1u];
      const auto shift = rotationShift(note, tick, known, false);
      const auto frequency = modelPoint(member.note, member.harmonic, frame - 1).frequency;
      const auto rate = kPhaseScale * frequency * shift;
      if (!rotation.initialized) {
        const auto firstKnown =
            static_cast<CoreTick>(note.firstContribution / kCoreHop) * kCoreHop + kModelDelay;
        const auto original = !note.released || note.releasePublication > firstKnown;
        const auto originTick =
            static_cast<std::int64_t>(std::max(std::round(note.startSeconds * kCoreRate),
                                               static_cast<double>(note.firstFrame * kCoreHop)));
        const auto origin = accumulatedRotation(note, originTick, firstKnown, original);
        rotation.angle = kPhaseScale * frequency *
                         (accumulatedRotation(note, (frame - 1) * kCoreHop, known, false) - origin);
        rotation.rate =
            kPhaseScale * frequency * rotationShift(note, tick - kCoreHop, known, false);
        rotation.initialized = true;
      }
      const auto phaseBefore = rotation.angle + (kCoreHop - 1u) * rotation.rate;
      if (i >= selectedCount) {
        rotation.angle = phaseBefore + rate;
        rotation.rate = rate;
        continue;
      }
      auto &lane = lanes[selected[i]];
      lane.previousRotation = rotation.angle;
      lane.previousRotationRate = rotation.rate;
      groupLanes[i] = {lane.id,
                       member.gate,
                       rate,
                       phaseBefore,
                       member.start,
                       member.midi,
                       member.publication,
                       kPhaseScale * member.frequency * shift,
                       std::norm(lane.previous[0]) + std::norm(lane.previous[1])};
    }
    static_cast<void>(groupPhase.apply(std::span(groupLanes.data(), selectedCount),
                                       std::span(groupEdges.data(), edgeCount),
                                       std::span(groupOutput.data(), selectedCount)));
    for (std::uint32_t i = 0; i < selectedCount; ++i) {
      const auto &member = candidate[i];
      auto &rotation = tracking[member.note].rotation[member.harmonic - 1u];
      auto &lane = lanes[selected[i]];
      const auto &result = groupOutput[i];
      lane.joinOffset = std::remainder(result.joinOffset, 2.0 * dsp::kPi);
      lane.rotationRate = result.rate;
      lane.rotation = groupLanes[i].phaseBeforeCurrent + result.rate + result.joinOffset;
      rotation.angle = lane.rotation;
      rotation.rate = lane.rotationRate;
    }
  }

  void beginFrame(std::int64_t frame, CoreTick start) noexcept {
    const auto known = static_cast<CoreTick>(frame) * kCoreHop + kRowPublication;
    const auto tick = static_cast<double>(frame * kCoreHop);
    applyEdits(known);
    job.frame = frame;
    job.known = known;
    job.slot = job.count = job.selected = job.pairs = 0u;
    job.clusterWork = 0u;
    job.left.fill(0.0);
    job.right.fill(0.0);
    job.held.reset();
    presentCount = 0u;
    std::uint32_t potential = 0u;
    for (std::uint32_t i = 0; i < notes.size(); ++i) {
      auto &note = notes[i];
      if (note.id == 0u || note.publication > known)
        continue;
      if (note.released && note.releasePublication <= known && frame > note.isolationLast + 4) {
        groupPhase.retire(note.id);
        for (auto &alias : aliases) {
          if (alias.replacement == note.id)
            alias = {};
        }
        note = {};
      }
      if (note.id != 0u) {
        present[presentCount++] = i;
        if (note.gate(tick, known) > 0.0 || note.gate(tick - kCoreHop, known) > 0.0)
          potential += note.partials;
      }
    }
    job.schedule.clear();
    const auto stage = [&](ModelStage kind, std::uint32_t first, std::uint32_t end,
                           std::uint32_t weight, std::uint32_t note = 0u) {
      job.schedule.addStage(static_cast<std::uint8_t>(kind), note, first, end, weight);
    };
    std::array<std::uint32_t, kMaximumNotes> scouts{};
    std::uint32_t scoutCount = 0u;
    for (const auto i : std::span(present.data(), presentCount)) {
      if (tracking[i].firstGate <= frame + kScoutLead && canScout(i, known))
        scouts[scoutCount++] = i;
    }
    std::sort(scouts.begin(), scouts.begin() + scoutCount, [&](std::uint32_t a, std::uint32_t b) {
      return std::tie(notes[a].firstContribution, notes[a].publication, notes[a].id) <
             std::tie(notes[b].firstContribution, notes[b].publication, notes[b].id);
    });
    std::uint32_t scoutCost = 0u, acceptedScouts = 0u;
    for (const auto i : std::span(scouts.data(), scoutCount)) {
      const auto estimated = 35u + 7u * notes[i].partials;
      if (budget == Budget::Normal && scoutCost != 0u && scoutCost + estimated > kBurstBudgetUs)
        break;
      scoutCost += estimated;
      ++acceptedScouts;
    }
    std::array<bool, kMaximumNotes> finishingScouts{};
    const auto scheduleScout = [&](ScoutReservation reservation, bool releaseScratch) {
      const auto index = reservation.index;
      const auto frames = static_cast<std::uint32_t>(
          std::max<std::int64_t>(1, tracking[index].firstGate - frame + 1 - kTrackingInitLead));
      const auto work =
          releaseScratch ? reservation.rows : (reservation.rows + frames - 1u) / frames;
      for (auto row = 0u; row < work; row += kScoutRowsPerStage) {
        const auto size = std::min(kScoutRowsPerStage, work - row);
        stage(ModelStage::ScoutRows, 0u, size,
              (175u * notes[index].partials * size) / Scout::kDeltaCount);
      }
      reservation.rows -= work;
      if (reservation.rows == 0u) {
        finishingScouts[index] = true;
        stage(ModelStage::ScoutFinish, index, index + 1u, 10u);
      }
      return reservation.rows != 0u ? reservation : ScoutReservation{};
    };
    if (pendingScout.rows != 0u) {
      if (notes[pendingScout.index].id == pendingScout.note) {
        pendingScout = scheduleScout(pendingScout, acceptedScouts != 0u);
      } else {
        scout.reset();
        pendingScout = {};
      }
    }
    for (std::uint32_t j = 0; j < acceptedScouts; ++j) {
      const auto i = scouts[j];
      stage(ModelStage::ScoutBegin, i, i + 1u, 1500u);
      // Before its first gate, this track can mask only at nominal frequencies.
      // Finish by initialization or before the next search reuses the FFT scratch.
      pendingScout = scheduleScout({notes[i].id, i, Scout::kDeltaCount}, j + 1u < acceptedScouts);
    }
    std::uint32_t newPartials = 0u;
    for (const auto i : std::span(present.data(), presentCount)) {
      const auto &note = notes[i];
      const auto &track = tracking[i];
      if (track.initialized)
        continue;
      const auto active = note.gate(tick, known) > 0.0 || note.gate(tick - kCoreHop, known) > 0.0;
      const auto lead = track.firstGate - frame;
      if (!active) {
        const auto endpoint = (firstTrackingFrame(note) - 1) * kCoreHop + kTrackingRadius;
        if (!(track.seedReady || finishingScouts[i]) || lead <= 0 || lead > kTrackingInitLead ||
            endpoint >= static_cast<std::int64_t>(known) ||
            note.gate(static_cast<double>(track.firstGate * kCoreHop), known) == 0.0)
          continue;
      }
      const auto first = std::min(note.partials, track.initialLanesReady);
      const auto remaining = note.partials - first;
      const auto frames = static_cast<std::uint32_t>(active ? 1 : lead + 1);
      const auto until = first + (remaining + frames - 1u) / frames;
      for (auto harmonic = first; harmonic < until; harmonic += kInitLaneChunk) {
        const auto end = std::min(until, harmonic + kInitLaneChunk);
        stage(ModelStage::InitializeLanes, harmonic, end, 250u * (end - harmonic), i);
      }
      // Prepared lanes are private while epochCount remains zero. Later edits
      // may change the gate or lane cap before the original activation row.
      if (active) {
        newPartials += note.partials;
        stage(ModelStage::Initialize, i, i + 1u, 120u);
      }
    }
    // A new partial needs both tracking and measurement history. Spread the
    // first row across the extra lookahead, keeping its sealed model clock.
    // Recover two ticks per slot on subsequent rows so they never run in a burst.
    const auto historyDelay = kHistorySlack * std::min(newPartials, kNotePartials) / kNotePartials;
    constexpr auto recovery = 2u * (kRenderSlots - 1u);
    const auto nextDelay = newPartials != 0u ? std::min(kHistorySlack, renderDelay + historyDelay)
                                             : renderDelay - std::min(renderDelay, recovery);
    for (std::uint32_t slot = 0u; slot < kRenderSlots; ++slot) {
      const auto delay =
          ((kRenderSlots - 1u - slot) * renderDelay + slot * nextDelay) / (kRenderSlots - 1u);
      job.slotTicks[slot] = start + salt % kExecutionPhases + kRenderOffsets[slot] + delay;
    }
    renderDelay = nextDelay;
    if (potential == 0u && job.schedule.stageCount() == 0u) {
      updateRotations(0u, 0u, 0u, frame, known);
      retireBlocks(frame);
      commit(frame);
      updateBudget();
      job.active = false;
      return;
    }
    for (const auto i : std::span(present.data(), presentCount)) {
      const auto &note = notes[i];
      if (note.gate(tick, known) > 0.0 || note.gate(tick - kCoreHop, known) > 0.0) {
        const auto &track = tracking[i];
        const auto first = track.initialized ? track.nextFrame : firstTrackingFrame(note);
        const auto rows = std::max<std::int64_t>(0, frame + kCarrierLookahead - first + 1);
        const auto slice = std::max<std::int64_t>(
            kFitRowsPerStage, (rows + kFitStagesPerNote - 1u) / kFitStagesPerNote);
        for (std::int64_t row = 0; row < rows; row += slice) {
          const auto size = static_cast<std::uint32_t>(std::min(slice, rows - row));
          stage(ModelStage::FitRows, 0u, size, 40u * size * note.partials, i);
        }
        stage(ModelStage::CollectPartials, i, i + 1u, 4u * note.partials);
      }
    }
    const auto selectedCount = std::min(potential, kMaximumLanes);
    stage(ModelStage::Select, 0u, selectedCount, 2u * selectedCount);
    for (auto i = 0u; i < selectedCount; i += kMeasureLaneChunk) {
      const auto end = std::min(i + kMeasureLaneChunk, selectedCount);
      stage(ModelStage::Measure, i, end, 180u * (end - i));
    }
    stage(ModelStage::Topology, 0u, selectedCount, 4u * selectedCount);
    for (auto i = 0u; i < std::min(kPairsPerCap, 4u * selectedCount); i += kPairChunk)
      stage(ModelStage::Gram, i, i + kPairChunk, 8u * kPairChunk);
    for (auto i = 0u; i < selectedCount; i += kLaneChunk)
      stage(ModelStage::Solve, i, std::min(i + kLaneChunk, selectedCount), 80u * kLaneChunk);
    stage(ModelStage::Rotate, 0u, selectedCount, 3u * selectedCount);
    for (auto i = 0u; i < selectedCount; i += kLaneChunk)
      stage(ModelStage::Synthesize, i, std::min(i + kLaneChunk, selectedCount), 18u * kLaneChunk);
    stage(ModelStage::Commit, 0u, 0u, 40u);
    job.active = job.schedule.partition(kRenderSlots);
  }

  void collectPartials(std::uint32_t i) noexcept {
    const auto &note = notes[i];
    const auto tick = static_cast<double>(job.frame * kCoreHop);
    const auto gate = note.gate(tick, job.known);
    auto &track = tracking[i];
    for (std::uint32_t harmonic = 1u; harmonic <= note.partials; ++harmonic) {
      auto &cap = track.rotationCap[harmonic - 1u];
      if (track.capFrame == -1 && note.firstFrame < job.frame) {
        // Before the first gate, the frequency model is the scout seed.
        cap.add(modelPoint(i, harmonic, note.firstFrame).frequency, job.frame - note.firstFrame);
      }
      cap.previous = cap.eligible();
      const auto frequency = modelPoint(i, harmonic, job.frame).frequency;
      cap.add(frequency);
      candidate[job.count++] = {i,
                                static_cast<std::uint16_t>(harmonic),
                                note.id,
                                note.estimateStart,
                                note.publication,
                                note.midi,
                                frequency,
                                gate};
    }
    track.capFrame = job.frame;
  }

  void assignLanes() noexcept {
    job.selected = std::min(job.count, kMaximumLanes);
    std::partial_sort(candidate.begin(), candidate.begin() + job.selected,
                      candidate.begin() + job.count, memberRank);
    for (auto &lane : lanes)
      lane.kept = false;
    const auto unknown = std::numeric_limits<std::uint32_t>::max();
    for (std::uint32_t i = 0; i < job.selected; ++i) {
      selected[i] = unknown;
      const auto &member = candidate[i];
      const auto id = PartialId{notes[member.note].id, member.harmonic};
      for (std::uint32_t j = 0; j < lanes.size(); ++j) {
        if (sameId(lanes[j].id, id)) {
          selected[i] = j;
          lanes[j].kept = true;
          break;
        }
      }
    }
    // A lane dropped by K192 still owns the left coefficient of this hop.
    for (const auto &lane : lanes) {
      if (!lane.kept && lane.frame == job.frame - 1) {
        if (const auto *note = find(lane.id.noteId))
          synthesizeLane(static_cast<std::uint32_t>(note - notes.data()), lane, job.frame, true);
      }
    }
    std::uint32_t available = 0u;
    for (std::uint32_t i = 0; i < job.selected; ++i) {
      const auto &member = candidate[i];
      if (selected[i] == unknown) {
        while (lanes[available].kept)
          ++available;
        selected[i] = available;
        lanes[available] = {};
        lanes[available].id = {member.id, member.harmonic};
        lanes[available++].kept = true;
      }
      lanes[selected[i]].frame = job.frame;
    }
  }

  void measureLanes(std::uint32_t begin, std::uint32_t end) noexcept {
    const auto frame = job.frame;
    for (auto i = begin; i < end; ++i) {
      const auto &member = candidate[i];
      auto &lane = lanes[selected[i]];
      lane.previous = lane.coefficient;
      lane.isolation = isolationAt(member, frame);
      std::array<Complex, 2> isolated{};
      lane.cluster = {};
      if (channels == 2u) {
        const auto read = [&](std::int64_t hop) -> const auto & {
          return measureHop(lane, member, hop).channels;
        };
        if (lane.isolation > 0.0)
          isolated = isolatedWindow.measureStereo(frame, read);
        if (lane.isolation < 1.0)
          lane.cluster = clusterWindow.measureStereo(frame, read);
      } else {
        const auto read = [&](std::int64_t hop) -> const Moments & {
          return measureHop(lane, member, hop).channels[0];
        };
        if (lane.isolation > 0.0)
          isolated[0] = isolatedWindow.measure(frame, read);
        if (lane.isolation < 1.0)
          lane.cluster[0] = clusterWindow.measure(frame, read);
      }
      const auto gate2 = member.gate * member.gate;
      for (std::uint32_t channel = 0; channel < channels; ++channel) {
        lane.coefficient[channel] = gate2 * (lane.isolation * isolated[channel] +
                                             (1.0 - lane.isolation) * lane.cluster[channel]);
      }
    }
  }

  void buildTopology() noexcept {
    const auto selectedCount = job.selected;
    const auto frame = job.frame;
    for (std::uint32_t i = 0; i < selectedCount; ++i)
      parents[i] = i;
    std::uint32_t edgeCount = 0u;
    for (std::uint32_t i = 0; i < selectedCount; ++i) {
      const auto &left = candidate[i];
      if (left.gate == 0.0 || lanes[selected[i]].isolation == 1.0)
        continue;
      for (std::uint32_t j = i + 1u; j < selectedCount; ++j) {
        const auto &right = candidate[j];
        if (right.gate > 0.0 && lanes[selected[j]].isolation < 1.0 && left.note != right.note &&
            std::abs(left.frequency - right.frequency) < kPairRadius) {
          parents[root(j)] = root(i);
          groupEdges[edgeCount++] = {static_cast<std::uint16_t>(i), static_cast<std::uint16_t>(j),
                                     0.0};
        }
      }
    }
    countInRoot.fill(0);
    for (std::uint32_t i = 0; i < selectedCount; ++i) {
      dropped[i] = countInRoot[root(i)]++ >= kClusterMembers;
      if (dropped[i]) {
        lanes[selected[i]].coefficient = {};
        if (traceEnabled) {
          TraceRecord record{TraceKind::PartialDropped, static_cast<CoreTick>(frame) * kCoreHop,
                             static_cast<CoreTick>(frame) * kCoreHop + outputLatency};
          record.memberCount = 1u;
          record.members[0] = lanes[selected[i]].id;
          static_cast<void>(trace.push(record));
        }
      }
    }
    for (std::uint32_t i = 0; i < selectedCount; ++i)
      parents[i] = i;
    for (std::uint32_t i = 0; i < edgeCount; ++i) {
      const auto edge = groupEdges[i];
      if (dropped[edge.first] || dropped[edge.second])
        continue;
      parents[root(edge.second)] = root(edge.first);
      groupEdges[job.pairs++] = edge;
    }
    for (auto &component : std::span(job.components.data(), selectedCount))
      component.count = 0u;
    for (std::uint32_t i = 0; i < selectedCount; ++i) {
      if (dropped[i])
        continue;
      auto &component = job.components[root(i)];
      component.member[component.count++] = i;
    }
  }

  void measureGram(std::uint32_t begin, std::uint32_t end) noexcept {
    for (auto i = begin; i < end; ++i) {
      auto &edge = groupEdges[i];
      const auto value = gramEntry(edge.first, edge.second, job.frame);
      pairValue[edge.first][edge.second] = value;
      pairValue[edge.second][edge.first] = std::conj(value);
      edge.coherence = std::sqrt(std::norm(value));
    }
  }

  void solveComponents(std::uint32_t begin, std::uint32_t end) noexcept {
    for (auto i = begin; i < end; ++i) {
      auto &group = job.components[i];
      if (group.count > 1u)
        job.clusterWork += group.count * group.count * group.count;
      std::sort(group.member.begin(), group.member.begin() + group.count,
                [&](std::uint32_t a, std::uint32_t b) {
                  return memberOrder(candidate[a], candidate[b]);
                });
      solveBlock(group.member, group.count, job.frame);
    }
  }

  void retireBlocks(std::int64_t frame) noexcept {
    for (const auto &block : blocks) {
      if (block.frame == frame - 1 && block.count > 1u)
        logBlock(TraceKind::ClusterRemoved, block, frame);
    }
  }

  void runStage(const dsp::SchedulerStage &stage) noexcept {
    switch (static_cast<ModelStage>(stage.kind)) {
    case ModelStage::ScoutBegin:
      beginScout(stage.begin);
      break;
    case ModelStage::ScoutRows:
      static_cast<void>(scout.advance(stage.end));
      break;
    case ModelStage::ScoutFinish:
      finishScout(stage.begin);
      break;
    case ModelStage::Initialize:
      initializeTracking(stage.begin, job.known);
      break;
    case ModelStage::InitializeLanes:
      initializeTrackingLanes(stage.channel, stage.begin, stage.end);
      break;
    case ModelStage::FitRows:
      advanceTracking(stage.channel, tracking[stage.channel].nextFrame + stage.end - 1u);
      break;
    case ModelStage::CollectPartials:
      collectPartials(stage.begin);
      break;
    case ModelStage::Select:
      assignLanes();
      break;
    case ModelStage::Measure:
      measureLanes(stage.begin, std::min(stage.end, job.selected));
      break;
    case ModelStage::Topology:
      buildTopology();
      break;
    case ModelStage::Gram:
      measureGram(stage.begin, std::min(stage.end, job.pairs));
      break;
    case ModelStage::Solve:
      solveComponents(stage.begin, std::min(stage.end, job.selected));
      break;
    case ModelStage::Rotate:
      retireBlocks(job.frame);
      updateRotations(job.count, job.selected, job.pairs, job.frame, job.known);
      break;
    case ModelStage::Synthesize:
      synthesize(stage.begin, std::min(stage.end, job.selected), job.frame);
      break;
    case ModelStage::Commit:
      commit(job.frame);
      updateBudget();
      break;
    }
  }

  void beginFitPreview(std::int64_t frame, CoreTick start) noexcept {
    preview.frame = frame;
    preview.slot = 0u;
    preview.schedule.clear();
    presentCount = 0u;
    applyEdits(start);
    const auto tick = static_cast<double>(frame * kCoreHop);
    for (std::uint32_t i = 0; i < notes.size(); ++i) {
      const auto &note = notes[i];
      if (note.id == 0u || note.publication > start)
        continue;
      present[presentCount++] = i;
      if (!tracking[i].initialized || (note.released && frame > note.isolationLast + 4) ||
          (note.gate(tick, start) == 0.0 && note.gate(tick - kCoreHop, start) == 0.0))
        continue;
      preview.schedule.addStage(0u, 0u, i, i + 1u, note.partials);
    }
    preview.active = preview.schedule.partition(kPreviewSlots);
  }

  void advanceFrames(CoreTick through) noexcept {
    const auto phase = salt % kExecutionPhases;
    for (;;) {
      if (job.active) {
        // Keep the sealed row's note and model state until its last stage commits.
        while (job.slot < kRenderSlots) {
          if (through < job.slotTicks[job.slot])
            return;
          const auto end = job.schedule.slotEnd(job.slot);
          for (auto i = job.schedule.slotBegin(job.slot); i < end; ++i)
            runStage(job.schedule.stage(i));
          ++job.slot;
        }
        job.active = false;
      }
      const auto publication = static_cast<CoreTick>(nextFrame) * kCoreHop + kRowPublication;
      const auto preceding = publication - kCoreHop;
      const auto start = preceding + salt % kLogicalPreviewPhase;
      const auto slotStart = preceding + phase + kLastRenderSlot + renderDelay;
      if (slotStart + kPreviewSlotSamples > through)
        return;
      if (preview.frame != nextFrame)
        beginFitPreview(nextFrame, start);
      if (preview.active) {
        dsp::advanceStagedJob(preview.active, preview.slot, kPreviewSlots,
                              std::min(through, publication + renderDelay), slotStart,
                              kPreviewSlotSamples, preview.schedule, [&](const auto &stage) {
                                advanceTracking(stage.begin, nextFrame + kCarrierLookahead);
                              });
      }
      if (publication + renderDelay > through)
        return;
      beginFrame(nextFrame++, publication);
    }
  }

  void updateBudget() noexcept {
    if (budget != Budget::Normal)
      return;
    ++budgetStats.frames;
    budgetStats.minimumFrames += laneLimit == kMinimumLanes ? 1u : 0u;
    if (job.clusterWork > kClusterWorkCap && laneLimit > kMinimumLanes) {
      laneLimit = std::max(kMinimumLanes, laneLimit - 4u);
      calmFrames = 0u;
      for (const auto i : std::span(present.data(), presentCount)) {
        auto &note = notes[i];
        if (note.partials > laneLimit) {
          budgetStats.droppedLanes += note.partials - laneLimit;
          note.partials = laneLimit;
        }
      }
    } else if (job.clusterWork < kClusterWorkCap / 2u) {
      if (++calmFrames >= kRecoveryHops) {
        laneLimit = std::min(kNotePartials, laneLimit + 4u);
        calmFrames = 0u;
      }
    } else {
      calmFrames = 0u;
    }
  }
};

Core::Core() = default;
Core::~Core() = default;

void Core::prepare(std::uint32_t channels, std::uint32_t salt, std::uint32_t latency,
                   bool prewarm) {
  if (!state_)
    state_ = std::make_unique<State>();
  state_->channels = channels == 2u ? 2u : 1u;
  state_->salt = salt;
  state_->outputLatency = latency;
  state_->scoutReady = state_->scout.prepare();
  static_cast<void>(state_->groupPhase.prepare());
  for (std::uint32_t i = 0; i < state_->trackingWindow.size(); ++i) {
    auto &basis = state_->trackingWindow[i];
    basis[0] = 1.0;
    for (std::uint32_t k = 1; k <= 3u; ++k) {
      const auto angle = 2.0 * dsp::kPi * i * k / kTrackingPeriod;
      basis[2 * k - 1] = dsp::portableCos(angle);
      basis[2 * k] = dsp::portableSin(angle);
    }
  }
  state_->trackingWeight = 1.0 / (0.35875 * kTrackingPeriod + 0.00006);
  for (std::uint32_t i = 0; i < state_->gramPhase.size(); ++i)
    state_->gramPhase[i] = oscillator(i * (2.0 * dsp::kPi / kClusterHops));
  state_->reset();
  if (!prewarm)
    return;
  // Use the production admission and model jobs before the first real stream.
  const auto budget = state_->budget;
  state_->budget = Budget::Unlimited;
  std::array<double, 12> cents{};
  cents[9] = -12.0;
  cents[4] = 2.0;
  static_cast<void>(setTheta(cents, 0u));
  static_cast<void>(publish({NoteKind::On, 1u, 0u, 57u, 0.0, 720.0, 0.0, 0.0, 3500u}));
  static_cast<void>(publish({NoteKind::On, 2u, 0u, 64u, 0.0, 720.0, 0.0, 0.0, 3500u}));
  static_cast<void>(publish({NoteKind::Split, 3u, 1u, 57u, 6.0, 3000.0, 0.0, 3000.0, 7000u}));
  static_cast<void>(publish({NoteKind::Off, 2u, 0u, 64u, 0.0, 0.0, 5200.0, 0.0, 8500u}));
  static_cast<void>(publish({NoteKind::Off, 3u, 0u, 57u, 6.0, 0.0, 5200.0, 0.0, 8500u}));
  const auto rateA = oscillator(kPhaseScale * 220.0);
  const auto rateB = oscillator(kPhaseScale * 329.6275569128699);
  Complex a{1.0, 0.0}, b{1.0, 0.0};
  for (CoreTick tick = 0u; tick < 13500u; ++tick) {
    const auto left = static_cast<float>(0.15 * a.real() + 0.12 * (a * a * a).real() +
                                         0.11 * b.real() + 0.08 * (b * b).real());
    const auto right = static_cast<float>(0.08 * a.real() + 0.06 * (a * a * a).real() +
                                          0.12 * b.real() + 0.10 * (b * b).real());
    a *= rateA;
    b *= rateB;
    pushInput({left, right});
    advance(tick + 1u);
    static_cast<void>(correction(static_cast<std::int64_t>(tick) - latency));
  }
  state_->reset();
  state_->budget = budget;
}

void Core::reset() noexcept {
  if (state_)
    state_->reset();
}

void Core::setBudget(Budget budget) noexcept {
  if (state_)
    state_->budget = budget;
}

void Core::setTraceEnabled(bool enabled) noexcept {
  if (state_)
    state_->traceEnabled = enabled;
}

bool Core::setTheta(const std::array<double, 12> &cents, CoreTick publishTick) noexcept {
  if (!state_ || publishTick < state_->advanced ||
      std::any_of(cents.begin(), cents.end(), [](double value) { return !std::isfinite(value); }))
    return false;
  return state_->tuning.add(Tuning{publishTick, cents});
}

bool Core::publish(const NoteDecision &decision) noexcept {
  if (!state_ || !validDecision(decision) || decision.publishTick < state_->advanced ||
      (!state_->edits.empty() && decision.publishTick < state_->edits.back().publishTick))
    return false;
  return state_->edits.push(decision);
}

void Core::pushInput(CoreInput input) noexcept {
  if (!state_)
    return;
  if (!std::isfinite(input.left))
    input.left = 0.0F;
  if (state_->channels == 1u)
    input.right = input.left;
  else if (!std::isfinite(input.right))
    input.right = 0.0F;
  state_->audio[state_->inputEnd % kAudioHistory] = input;
  ++state_->inputEnd;
  state_->updateModelAudio();
}

void Core::advance(CoreTick inputEnd) noexcept {
  if (!state_ || inputEnd < state_->advanced || inputEnd > state_->inputEnd)
    return;
  state_->advanced = inputEnd;
  state_->advanceFrames(inputEnd);
}

CoreInput Core::correction(std::int64_t alignedTick) const noexcept {
  if (!state_ || alignedTick < 0 || state_->budget == Budget::Zero)
    return {};
  return state_->synthesisRows.correction(alignedTick, state_->advanced, state_->channels);
}

std::uint32_t Core::readTrace(std::span<TraceRecord> destination) noexcept {
  if (!state_)
    return 0u;
  std::uint32_t count = 0u;
  while (count < destination.size() && !state_->trace.empty())
    destination[count++] = state_->trace.pop();
  return count;
}

BudgetStatistics Core::budgetStatistics() const noexcept {
  return state_ ? state_->budgetStats : BudgetStatistics{};
}

} // namespace effetune::plugins::modulation::just_intonation
