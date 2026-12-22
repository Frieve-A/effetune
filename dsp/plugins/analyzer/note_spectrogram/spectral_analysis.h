#ifndef EFFETUNE_SPECTRAL_ANALYSIS_H
#define EFFETUNE_SPECTRAL_ANALYSIS_H

#include "binary_io.h"
#include "chord_key_head.h"
#include "effetune/dsp/math.h"
#include "effetune/kernel.h"
#include "harmnet_frontend.h"
#include "harmnet_inference.h"
#include "harmony_input.h"
#include "pedal_trajectory.h"
#include "pitch_display.h"
#include "timbre_analysis.h"
#include "timbre_tracking.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <span>
#include <vector>

namespace effetune {
struct NoteAnalysisFrame {
  std::uint32_t sampleOffset = 0u;
  std::array<float, 88> probabilities{};
  std::array<float, 88> levels{}, attackLevels{};
  std::array<float, 88> onsets{};
  std::array<bool, 88> fading{};
  std::array<float, 88> continuation{};
  // Event onset offsets and per-plane release timing.
  std::array<float, 88> startOffset{};
  std::array<std::uint8_t, 88> releaseLead{};
  std::array<bool, 88> weakRepeats{};
  std::array<bool, 88> starts{}, ends{};
};
// Borrowed immutable frames committed during one process call.
struct NoteAnalysisView {
  const NoteAnalysisFrame *frames = nullptr;
  std::uint32_t count = 0u, minimumMidi = 28u, maximumMidi = 91u, blockFrames = 0u;
  double timeSeconds = -1.0;
  std::uint32_t channels = 0u, latencySamples = 0u;
  // Events and Classic frames can be ready in different process calls.
  const NoteAnalysisFrame *eventFrames = nullptr;
  std::uint32_t eventLatencySamples = 0u;
  std::uint32_t eventCount = 0u;
  // Boundary continuity is independent of the borrowed view's storage and process-call time.
  const void *eventSource = nullptr;
  std::uint64_t eventGeneration = 0u;
};
} // namespace effetune
namespace effetune::plugins::analyzer {
namespace {
constexpr std::uint32_t kPitches = 88u, kFineDivisions = 5u, kFinePitches = 440u;
constexpr std::uint32_t kRevisionFrames = 8u, kPendingFrames = 32u;
constexpr std::uint32_t kTimbreDelay = TimbreAnalysis::kDelayFrames;
constexpr std::uint32_t kHistoryFrames = kRevisionFrames + 1u + kTimbreDelay;
constexpr std::uint32_t kRevisionAgeOffset = 28u, kConfidenceOffset = 32u;
constexpr std::uint32_t kLevelOffset = kConfidenceOffset + 4u * kFinePitches;
constexpr std::uint32_t kRevisedOffset = kLevelOffset + 4u * kFinePitches;
constexpr std::uint32_t kIntermediateOffset = kRevisedOffset + 4u * kFinePitches;
constexpr std::uint32_t kRevisionBytes = 4u + 4u * kFinePitches;
constexpr std::array<std::uint32_t, 2> kIntermediateAges = {2u, 4u};
constexpr std::uint32_t kSynthesisRevisionAge = kIntermediateAges[0];
constexpr std::uint32_t kPitchCentsOffset = kIntermediateOffset + 2u * kRevisionBytes;
constexpr std::uint32_t kPayloadBytes = kPitchCentsOffset + 4u * kPitches;
constexpr std::uint16_t kOneHopFrameType = 38u;
constexpr std::uint32_t kOneHopBytes = 12u + 2u * kPitches;
using binary_io::writeF32;
using binary_io::writeU16;
using binary_io::writeU32;
using Stage = NoteSpectrogramStage;
} // namespace

template <bool RetuneOnly> class BasicSpectralAnalysis final {
  using Frontend = BasicHarmNetFrontend<RetuneOnly>;
  using Network = BasicHarmNetInference<RetuneOnly>;

public:
  bool ready() const noexcept { return ready_; }
  const NoteAnalysisView &view() const noexcept { return view_; }
  std::uint32_t hopSamples() const noexcept { return hop_; }
  void setEventEnabled(bool enabled) noexcept { event_requested_ = enabled; }
  void setDisplayOptions(bool pitchDisplay, bool highPrecision) noexcept {
    if constexpr (!RetuneOnly) {
      display_requested_ = pitchDisplay;
      high_requested_ = pitchDisplay && highPrecision;
    }
  }
  std::uint32_t eventLatencySamples() const noexcept {
    if (supportsEarlyEvents())
      return Frontend::referenceDelaySamples(rate_, true) + kRevisionFrames * hop_ + hop_ / 2u;
    return latencySamples() + (kRevisionFrames + kTimbreDelay - kSynthesisRevisionAge) * hop_;
  }
  void setTimbreEnabled(bool enabled) noexcept {
    if (timbre_requested_ == enabled)
      return;
    timbre_requested_ = enabled;
    resetTimbre();
  }

  const TimbreAnalysis *timbreAnalysis() const noexcept { return timbre_.get(); }
  std::uint32_t latencySamples() const noexcept {
    // Match the long-window peak, distributed computation, and shortest revised head.
    return Frontend::referenceDelaySamples(rate_, true) + slots_ * 16u +
           kSynthesisRevisionAge * hop_;
  }
  void restartChordKey() noexcept {
    chord_restart_ = true;
    chord_pending_valid_.fill(false);
  }
  const ChordKeyHead &chordKeyHead() const noexcept { return chord_; }
  std::uint8_t currentKey() const noexcept {
    // A frame already past ChordFold can still complete after a track change.
    return chord_restart_ || !chord_enabled_ ? 255u : chord_.result()[6];
  }
  double currentCommitRms() const noexcept { return commit_rms_; }
  double scheduleWeight() const noexcept {
    auto total = 0.0;
    for (auto weight : slot_weights_)
      total += weight;
    return total;
  }
  bool configure(std::uint32_t minimum_midi, std::uint32_t maximum_midi,
                 bool chord_key_enabled) noexcept {
    const auto minimum = minimum_midi - 21u, maximum = maximum_midi - 21u;
    if (minimum == minimum_pitch_ && maximum == maximum_pitch_ &&
        chord_key_enabled == chord_requested_)
      return false;
    chord_requested_ = chord_key_enabled;
    clearDisplayState();
    minimum_pitch_ = minimum;
    maximum_pitch_ = maximum;
    schedule_dirty_ = true;
    return true;
  }
  void prepare(const PrepareInfo &info, bool displaySupport = false) {
    ready_ = false;
    rate_ = info.sampleRate > 0.0F ? info.sampleRate : 48000.0F;
    hop_ = std::clamp(static_cast<std::uint32_t>(std::round(rate_ * .02)), 16u, 8192u);
    slots_ = hop_ / 16u;
    for (auto resolution = 0u; resolution < 2u; ++resolution) {
      frontends_[resolution] = std::make_unique<Frontend>();
      if (!frontends_[resolution]->prepare(rate_, resolution == 1u))
        return;
    }
    if constexpr (!RetuneOnly) {
      live_.reset();
      trajectory_.reset();
      one_hop_pending_.reset();
      motion_.reset();
      if ((displaySupport || display_requested_) && (rate_ == 44100.0F || rate_ == 48000.0F)) {
        frontends_[0]->prepareShort();
        motion_ = std::make_unique<std::array<Motion, kPitches>>();
        live_ = std::make_unique<BufferedHarmonics>();
        if (live_->valid()) {
          trajectory_ = std::make_unique<PedalTrajectory>();
          one_hop_pending_ = std::make_unique<OneHopQueue>();
        } else {
          live_.reset();
        }
      }
    }
    timbre_enabled_ = timbre_requested_;
    event_enabled_ = timbre_requested_ || event_requested_;
    network_ = std::make_unique<Network>();
    network_->setEventEnabled(event_enabled_);
    timbre_ = std::make_unique<TimbreAnalysis>();
    schedule_ = std::make_unique<Schedule>();
    published_.resize(kPendingFrames);
    for (auto &frame : published_)
      frame.resize(kPayloadBytes);
    staging_.resize(kPayloadBytes);
    analysis_frames_.resize(info.maxFrames / hop_ + 2u);
    event_frames_.resize(analysis_frames_.size());
    ready_ = buildSchedule();
    reset(1u);
  }
  void reset(std::uint32_t generation) noexcept {
    generation_ = generation;
    chord_.reset();
    harmony_input_.reset();
    last_onset_.fill(0.0F);
    commit_rms_ = 0.0;
    chord_restart_ = false;
    pending_note_written_ = false;
    pending_one_hop_written_ = false;
    staging_note_written_ = false;
    staging_one_hop_written_ = false;
    staging_one_hop_valid_ = false;
    early_published_ = display_active_ = high_active_ = display_model_ready_ = false;
    one_hop_pending_valid_.fill(false);
    clearDisplayState();
    chord_level_.fill(-240.0F);
    chord_pending_valid_.fill(false);
    for (auto &frame : chord_pending_)
      frame.fill(0u);
    view_ = {};
    until_frame_ = hop_;
    frame_index_ = 0u;
    pending_read_ = pending_write_ = pending_count_ = 0u;
    history_head_ = history_frames_ = 0u;
    job_active_ = false;
    if (network_)
      network_->reset();
    for (auto &frontend : frontends_)
      if (frontend)
        frontend->reset();
    for (auto &frame : fine_history_)
      frame.fill(0.0F);
    for (auto &frame : level_history_)
      frame.fill(-240.0F);
    below_floor_.fill(true);
    resetTimbre();
  }
  void process(float *audio, std::uint32_t channels, std::uint32_t frames,
               const ProcessInfo &info) noexcept {
    view_ = {analysis_frames_.data(), 0u,       minimum_pitch_ + 21u, maximum_pitch_ + 21u, frames,
             info.timeSeconds,        channels, latencySamples()};
    view_.eventSource = this;
    view_.eventGeneration = event_generation_;
    if (timbre_requested_ || event_requested_) {
      view_.eventFrames = event_frames_.data();
      view_.eventLatencySamples = eventLatencySamples();
    }
    if (!ready_ || !audio || channels == 0u)
      return;
    auto frame = 0u;
    while (frame < frames) {
      auto run = std::min(frames - frame, until_frame_);
      if (job_active_)
        run = std::min(run, until_slot_);
      const auto end = frame + run;
      for (; frame < end; ++frame) {
        const auto left = std::isfinite(audio[frame]) ? audio[frame] : 0.0F;
        const auto value = channels > 1u ? audio[frames + frame] : left;
        const auto right = std::isfinite(value) ? value : 0.0F;
        const auto mono = .5F * left + .5F * right;
        frontends_[0]->push(mono);
        if constexpr (RetuneOnly)
          frontends_[1]->pushRing(mono);
        else
          frontends_[1]->push(mono);
      }
      until_frame_ -= run;
      if (job_active_) {
        until_slot_ -= run;
        if (until_slot_ == 0u) {
          commit_offset_ = frame;
          if (display_active_ && !live_->ready &&
              hop_ - until_frame_ >= (rate_ == 48000.0F ? 672u : BufferedHarmonics::offset))
            live_->analyze(*frontends_[0]);
          if (job_slot_ == slots_) {
            // Preserve the synthesis/analysis commit at its original sample boundary.
            runStage(schedule_->stage(schedule_->slotEnd(slots_ - 1u) - 1u));
            job_active_ = false;
          } else {
            const auto split = display_active_ && job_slot_ + 1u == slots_;
            const auto early = earlyEvents();
            const auto start = early ? (job_slot_ ? event_slot_end_[job_slot_ - 1u] : 0u)
                                     : schedule_->slotBegin(job_slot_);
            const auto stop = (early ? event_slot_end_[job_slot_] : schedule_->slotEnd(job_slot_)) -
                              (split ? 1u : 0u);
            for (auto stage = start; stage < stop; ++stage)
              runStage(schedule_->stage(stage));
            if (early)
              runEventSlot();
            else
              runTimbreChunks();
            job_active_ = ++job_slot_ < slots_ || split;
            until_slot_ = split ? slots_ + advanceSlots() : nextSlot();
          }
        }
      }
      if (until_frame_ == 0u) {
        startJob(info.timeSeconds + static_cast<double>(frame) / rate_);
        until_frame_ = hop_;
      }
    }
  }
  // The borrowed bytes are consumed before the next process call.
  std::span<const std::uint8_t> takeRetuneRecord() noexcept
    requires RetuneOnly
  {
    if (pending_count_ == 0u)
      return {};
    const auto &record = published_[pending_read_];
    pending_read_ = (pending_read_ + 1u) % kPendingFrames;
    --pending_count_;
    return record;
  }
  void writeTelemetry(TelemetryWriter &writer) noexcept {
    while (ready_ && pending_count_ != 0u) {
      if (!pending_note_written_) {
        if (!writer.write(24u, 6u, published_[pending_read_].data(), kPayloadBytes))
          return;
        pending_note_written_ = true;
      }
      if (one_hop_pending_valid_[pending_read_] && !pending_one_hop_written_) {
        if (!writer.write(kOneHopFrameType, 1u, (*one_hop_pending_)[pending_read_].data(),
                          kOneHopBytes))
          return;
        pending_one_hop_written_ = true;
      }
      if (chord_pending_valid_[pending_read_] &&
          !writer.write(32u, 1u, chord_pending_[pending_read_].data(), 32u))
        return;
      pending_note_written_ = false;
      pending_one_hop_written_ = false;
      pending_read_ = (pending_read_ + 1u) % kPendingFrames;
      --pending_count_;
    }
    if (ready_ && early_published_) {
      if (!staging_note_written_) {
        if (!writer.write(24u, 6u, staging_.data(), kPayloadBytes))
          return;
        staging_note_written_ = true;
      }
      if (staging_one_hop_valid_ && !staging_one_hop_written_) {
        if (!writer.write(kOneHopFrameType, 1u, one_hop_staging_.data(), kOneHopBytes))
          return;
        staging_one_hop_written_ = true;
      }
    }
    while (ready_ && timbre_pending_count_) {
      if (!writer.write(31u, 1u, timbre_pending_[timbre_pending_read_].data(), 80u))
        return;
      timbre_pending_read_ = (timbre_pending_read_ + 1u) % kTimbrePending;
      --timbre_pending_count_;
    }
  }

private:
  bool supportsEarlyEvents() const noexcept {
    return !RetuneOnly && (rate_ == 44100.0F || rate_ == 48000.0F);
  }
  bool earlyEvents() const noexcept { return event_enabled_ && supportsEarlyEvents(); }
  std::uint32_t eventDelayFrames() const noexcept { return earlyEvents() ? 0u : kTimbreDelay; }
  void clearDisplayState() noexcept {
    if constexpr (!RetuneOnly) {
      display_continuity_ = false;
      if (live_)
        live_->clear();
      if (trajectory_)
        trajectory_->clear();
      if (motion_)
        motion_->fill({});
    }
  }
  std::uint32_t advanceSlots() const noexcept {
    return display_active_ && rate_ == 44100.0F ? 24u : 0u;
  }
  std::uint32_t nextSlot() const noexcept {
    // Reach the event boundary halfway through the hop, then rejoin the
    // original display grid before computing the frequency revisions.
    if (earlyEvents() && job_slot_ <= event_slots_) {
      const auto tick = [this](std::uint32_t slot) {
        if (slot <= event_slots_)
          return slot * (hop_ / 2u) / event_slots_;
        if (!display_active_)
          return slot * 16u;
        return slot * 15u - std::min((slot + 1u) / 2u, advanceSlots());
      };
      return tick(job_slot_ + 1u) - tick(job_slot_);
    }
    if (!display_active_)
      return 16u;
    return 15u - ((job_slot_ & 1u) == 0u && job_slot_ < 2u * advanceSlots() ? 1u : 0u);
  }
  void resetTimbre() noexcept {
    view_.eventGeneration = ++event_generation_;
    advance_active_ = false;
    if (network_)
      network_->resetEvent();
    if (timbre_)
      timbre_->reset();
    for (auto &rule : timbre_rules_)
      rule.reset();
    timbre_enabled_frame_ = frame_index_;
    timbre_pending_read_ = timbre_pending_write_ = timbre_pending_count_ = 0u;
  }
  void publishTimbre(const TimbreAnalysis::Result &result) noexcept {
    if (timbre_pending_count_ == kTimbrePending) {
      timbre_pending_read_ = (timbre_pending_read_ + 1u) % kTimbrePending;
      --timbre_pending_count_;
    }
    auto &payload = timbre_pending_[timbre_pending_write_];
    writeF32(payload.data(), rate_);
    writeF32(payload.data() + 4u, timbre_time_);
    writeF32(payload.data() + 8u, static_cast<float>(hop_) / rate_);
    writeU32(payload.data() + 12u, generation_);
    writeU32(payload.data() + 16u, frame_index_ - 1u - eventDelayFrames());
    writeU32(payload.data() + 20u, result.noteId);
    writeU32(payload.data() + 24u, result.midi);
    writeU32(payload.data() + 28u, result.event);
    writeU32(payload.data() + 32u, result.start);
    writeU32(payload.data() + 36u, result.end);
    for (auto i = 0u; i < 9u; ++i)
      writeF32(payload.data() + 40u + i * 4u, result.probabilities[i]);
    writeU32(payload.data() + 76u, 0u);
    timbre_pending_write_ = (timbre_pending_write_ + 1u) % kTimbrePending;
    ++timbre_pending_count_;
  }
  void processEvent(std::uint32_t pitch) noexcept {
    const auto delay = eventDelayFrames();
    if (frame_index_ <= delay)
      return;
    const auto index = frame_index_ - 1u - delay;
    const auto onset_age = kRevisionFrames - 1u + delay;
    const auto onset_frame = (history_head_ + kHistoryFrames - onset_age) % kHistoryFrames;
    const bool trained = pitch + 21u >= harmnet_weights::kEventMinimumMidi &&
                         pitch + 21u <= harmnet_weights::kOnsetMaximumMidi;
    const auto onset = below_floor_[onset_frame] || !trained ? 0.0F : network_->eventOnset(pitch);
    if (index < kRevisionFrames)
      return;
    const auto confirmed = index - kRevisionFrames;
    const auto pitch_frame =
        (history_head_ + kHistoryFrames - kRevisionFrames - delay) % kHistoryFrames;
    float shape = 0.0F;
    for (auto fine = 0u; fine < kFineDivisions; ++fine)
      if (fine_history_[pitch_frame][pitch * kFineDivisions + fine] > shape)
        shape = fine_history_[pitch_frame][pitch * kFineDivisions + fine];
    const auto probability = below_floor_[pitch_frame]
                                 ? 0.0F
                                 : shape * network_->probability(pitch, Network::kHeads - 1u);
    event_frame_.probabilities[pitch] = probability;
    event_frame_.levels[pitch] = level_history_[pitch_frame][pitch];
    // Center the stronger attack measurement two hops into the note in both modes.
    event_frame_.attackLevels[pitch] =
        level_history_[(pitch_frame + 2u) % kHistoryFrames][pitch] - 5.F;
    event_frame_.onsets[pitch] = onset;
    // Raw age7 plus previous-peak confirmation aligns with the age8 presence decision.
    const auto prime = confirmed <= timbre_enabled_frame_;
    const auto decision = timbre_rules_[pitch].step(
        probability, onset, prime, trained,
        below_floor_[pitch_frame] ? 0.F : network_->sustain(pitch), network_->ending(pitch),
        network_->logits()[pitch * Network::kHeads]);
    event_frame_.startOffset[pitch] = decision.startOffset;
    event_frame_.releaseLead[pitch] = decision.releaseLead;
    event_frame_.weakRepeats[pitch] = decision.weakRepeat;
    event_frame_.starts[pitch] = !prime && decision.start;
    event_frame_.ends[pitch] = !prime && decision.end;
    if (!timbre_enabled_ || !timbre_requested_)
      return;
    const auto emit = [this](const auto &result) { publishTimbre(result); };
    if (prime)
      return;
    if (decision.colorEnd)
      timbre_->stop(pitch, confirmed, emit);
    if (decision.colorStart)
      timbre_->start(pitch, confirmed, emit);
  }
  bool buildSchedule() {
    // A mode change must not alter the inputs of a partially processed frame.
    chord_enabled_ = chord_requested_;
    schedule_->clear();
    const auto weight = [](double value) {
      return static_cast<std::uint32_t>(std::max(1.0, std::round(value)));
    };
    const auto addPitch = [&](Stage kind, std::uint32_t pitch, double cost) {
#if defined(__wasm__) && !defined(__wasm_simd128__)
      // The original costs use vectorized matrix rows. Scalar WASM spends
      // substantially more time per tap in the three pitch-network projections.
      if (kind == Stage::Gather)
        cost *= 6.8;
      else if (kind == Stage::PitchConvolution || kind == Stage::Recurrent)
        cost *= 3.0;
#endif
      schedule_->addStage(static_cast<std::uint8_t>(kind), 0u, pitch, pitch + 1u, weight(cost));
    };
    if (event_enabled_) {
      for (auto p = minimum_pitch_; p <= maximum_pitch_; ++p)
        addPitch(Stage::Event, p, 451.207);
      for (auto p = minimum_pitch_; p <= maximum_pitch_; ++p)
        addPitch(Stage::Rule, p, 26.8278);
    }
    for (auto resolution = 0u; resolution < 2u; ++resolution)
      frontends_[resolution]->appendStages(*schedule_, resolution, slots_);
    constexpr std::array<double, 8> convolution = {135.041, 229.243, 236.24,  234.124,
                                                   236.24,  247.303, 255.763, 272.196};
    for (auto layer = 0u; layer < Network::kLayers; ++layer) {
      auto cost = 10.0 * convolution[layer];
#if defined(__wasm__) && !defined(__wasm_simd128__)
      // The full scalar network spends more time in the eight convolution layers.
      // Timbre notifications can be emitted within a slot, so keep their schedule.
      if constexpr (!RetuneOnly)
        if (!timbre_enabled_)
          cost *= 1.35;
#endif
      for (auto begin = 0u; begin < 300u; begin += 10u)
        schedule_->addStage(static_cast<std::uint8_t>(Stage::Convolution), layer, begin,
                            begin + 10u, weight(cost));
    }
    const auto compute_min = chord_enabled_ ? 0u : minimum_pitch_;
    const auto compute_max = chord_enabled_ ? kPitches - 1u : maximum_pitch_;
    const auto gather_min = compute_min >= 24u ? compute_min - 24u : 0u;
    const auto gather_max = std::min(kPitches, compute_max + 25u);
    for (auto p = 0u; p < kPitches; ++p) {
      auto taps = 0u;
      if (p >= gather_min && p < gather_max)
        for (const auto start : harmnet_weights::kGatherStarts) {
          const auto bin = static_cast<int>(3u * p) + start;
          taps += bin >= 0 && bin < 300 ? 1u : 0u;
        }
      addPitch(Stage::Gather, p, 57.8351 * taps + 169.498);
    }
    for (auto p = 0u; p < kPitches; ++p) {
      auto offsets = 0u;
      if (p >= compute_min && p <= compute_max)
        for (const auto offset : harmnet_weights::kIntervalOffsets) {
          const auto pitch = static_cast<int>(p) + offset;
          offsets += pitch >= 0 && pitch < static_cast<int>(kPitches) ? 1u : 0u;
        }
      addPitch(Stage::PitchConvolution, p, 35.4587 * offsets + 206.37);
    }
    for (auto p = 0u; p < kPitches; ++p)
      addPitch(Stage::Recurrent, p, p >= compute_min && p <= compute_max ? 2233.01 : 0.0);
    for (auto p = 0u; p < kPitches; ++p)
      addPitch(Stage::Fine, p, p >= compute_min && p <= compute_max ? 888.961 : 0.0);
    if (chord_enabled_) {
      schedule_->addStage(static_cast<std::uint8_t>(Stage::ChordFold), 0u, 0u, 0u, 1u);
      for (auto pc = 0u; pc < 12u; ++pc)
        schedule_->addStage(static_cast<std::uint8_t>(Stage::ChordRecurrent), 0u, pc, pc + 1u,
                            weight(5307.351));
      schedule_->addStage(static_cast<std::uint8_t>(Stage::ChordDecode), 0u, 0u, 0u,
                          weight(94.813));
    }
    schedule_->addStage(static_cast<std::uint8_t>(Stage::Publish), 0u, 0u, 0u, weight(1480.59));
    schedule_->addStage(static_cast<std::uint8_t>(Stage::Commit), 0u, 0u, 0u, weight(566.454));
    if (!schedule_->partition(slots_))
      return false;
    rule_slot_ = 0u;
    slot_weights_.fill(0.0);
    for (auto slot = 0u; slot < slots_; ++slot)
      for (auto i = schedule_->slotBegin(slot); i < schedule_->slotEnd(slot); ++i) {
        const auto &stage = schedule_->stage(i);
        slot_weights_[slot] += stage.weight;
        if (static_cast<Stage>(stage.kind) == Stage::Rule)
          rule_slot_ = slot;
      }
    std::copy(slot_weights_.begin() + rule_slot_, slot_weights_.begin() + slots_,
              sorted_slot_weights_.begin());
    std::sort(sorted_slot_weights_.begin(), sorted_slot_weights_.begin() + slots_ - rule_slot_);
    if (earlyEvents() && !buildEventSchedule())
      return false;
    schedule_dirty_ = false;
    return true;
  }
  bool buildEventSchedule() noexcept {
    // Keep the normal partition for the later stages. Redistribute only the
    // front end through the last pitch's GRU, including the fused event head.
    const auto total = schedule_->slotEnd(slots_ - 1u);
    std::uint32_t boundary = 0u;
    for (auto i = 0u; i < total; ++i)
      if (static_cast<Stage>(schedule_->stage(i).kind) == Stage::Recurrent)
        boundary = i + 1u;
    recurrent_slot_ = 0u;
    while (recurrent_slot_ < slots_ && schedule_->slotEnd(recurrent_slot_) < boundary)
      ++recurrent_slot_;
    event_slots_ = (hop_ / 2u + 13u) / 14u;
    if (event_slots_ >= recurrent_slot_ || recurrent_slot_ >= slots_ ||
        slots_ > event_slot_end_.size())
      return false;
    // Relative costs after grouping convolution rows and preparing history
    // during the preceding hop. Event and Rule now run inside Recurrent.
    const auto cost = [this](std::uint32_t i) -> double {
      const auto &stage = schedule_->stage(i);
      switch (static_cast<Stage>(stage.kind)) {
      case Stage::Event:
      case Stage::Rule:
        return 0.0;
      case Stage::Recurrent:
        return stage.weight * 1.20;
      case Stage::PitchConvolution:
      case Stage::Gather:
        return stage.weight * 1.22;
      case Stage::Convolution:
        return stage.weight * .47;
      default:
        return stage.weight;
      }
    };
    double work = 0.0, consumed = 0.0;
    for (auto i = 0u; i < boundary; ++i)
      work += cost(i);
    auto cursor = 0u;
    for (auto slot = 0u; slot < slots_; ++slot) {
      if (slot < event_slots_) {
        const auto budget = work * (slot + 1u) / event_slots_;
        while (cursor < boundary &&
               (slot + 1u == event_slots_ || consumed + .5 * cost(cursor) <= budget))
          consumed += cost(cursor++);
      } else {
        cursor = std::max(boundary, static_cast<std::uint32_t>(schedule_->slotEnd(slot)));
      }
      event_slot_end_[slot] = static_cast<std::uint16_t>(cursor);
    }
    return true;
  }
  void commitEvents() noexcept {
    if (view_.eventFrames && view_.eventCount < event_frames_.size()) {
      event_frame_.sampleOffset = commit_offset_;
      event_frames_[view_.eventCount++] = event_frame_;
    }
  }
  void runEventSlot() noexcept {
    if (job_slot_ + 1u == event_slots_) {
      commitEvents();
      if (timbre_enabled_ && timbre_requested_ && frame_index_ > kRevisionFrames) {
        timbre_->beginAdvance(frame_index_ - 1u - kRevisionFrames);
        advance_done_ = 0.0;
        advance_quota_ = timbre_->advanceCost();
        advance_active_ = true;
      }
      return;
    }
    if (job_slot_ < event_slots_ || job_slot_ > recurrent_slot_)
      return;
    const auto part = job_slot_ - event_slots_;
    const auto span = recurrent_slot_ + 1u - event_slots_;
    if constexpr (!RetuneOnly)
      network_->prepareHistory(part, span, chord_enabled_ ? 0u : minimum_pitch_,
                               chord_enabled_ ? kPitches : maximum_pitch_ + 1u);
    if (advance_active_) {
      // A small classifier batch uses half the gap, leaving more room for
      // the pitch revisions. Large batches use the entire available gap.
      const auto active = advance_quota_ > 95000.0 ? span : std::max(1u, span / 2u);
      advanceTimbre(advance_quota_ * (part + 1u) / active, job_slot_ == recurrent_slot_);
    }
  }
  void beginTimbreAdvance() noexcept {
    if (frame_index_ <= kRevisionFrames + kTimbreDelay)
      return;
    timbre_->beginAdvance(frame_index_ - 1u - kRevisionFrames - kTimbreDelay);
    advance_active_ = true;
    advance_done_ = advance_quota_ = 0.0;
    const auto count = slots_ - rule_slot_;
    auto sum = timbre_->advanceCost();
    for (auto i = 0u; i < count; ++i) {
      sum += sorted_slot_weights_[i];
      advance_level_ = sum / (i + 1u);
      if (i + 1u == count || advance_level_ <= sorted_slot_weights_[i + 1u])
        break;
    }
  }
  void runTimbreChunks() noexcept {
    if (!advance_active_ || job_slot_ < rule_slot_)
      return;
    const auto room = advance_level_ - slot_weights_[job_slot_];
    advance_quota_ += room > 0.0 ? room : 0.0;
    advanceTimbre(advance_quota_, job_slot_ + 1u == slots_);
  }
  void advanceTimbre(double budget, bool finish) noexcept {
    while (timbre_->advancePending()) {
      const auto cost = timbre_->nextAdvanceCost();
      if (!finish && advance_done_ + cost * .5 > budget)
        break;
      timbre_->advanceChunk([this](const auto &result) { publishTimbre(result); });
      advance_done_ += cost;
    }
    advance_active_ = timbre_->advancePending();
  }
  void startJob(double time) noexcept {
    if constexpr (!RetuneOnly) {
      const auto display = display_requested_ && live_ != nullptr;
      staging_one_hop_valid_ = display_continuity_ && display;
      display_continuity_ = display;
      if (display_active_ != display) {
        if (live_)
          live_->clear();
        if (trajectory_)
          trajectory_->clear();
        display_active_ = display;
      }
      const auto high = high_requested_ && motion_ != nullptr;
      if (high_active_ != high) {
        motion_->fill({});
        high_active_ = high;
      }
      if (display_active_) {
        live_->ready = false;
        trajectory_->begin();
      }
      display_model_ready_ = false;
    }
    if (timbre_enabled_ != timbre_requested_) {
      timbre_enabled_ = timbre_requested_;
      resetTimbre();
      schedule_dirty_ = true;
    }
    const auto event_enabled = timbre_requested_ || event_requested_;
    if (event_enabled_ != event_enabled) {
      event_enabled_ = event_enabled;
      network_->setEventEnabled(event_enabled_);
      network_->resetEvent();
      schedule_dirty_ = true;
    }
    event_frame_ = {};
    if (schedule_dirty_ && !buildSchedule()) {
      ready_ = false;
      return;
    }
    job_active_ = true;
    for (auto &frontend : frontends_)
      job_active_ = frontend->begin() && job_active_;
    if (!job_active_) {
      ready_ = false;
      return;
    }
    harmony_input_.begin(frontends_[0]->currentRms());
    for (auto &frontend : frontends_)
      frontend->setAnalysisGain(harmony_input_.gain());
    network_->begin();
    job_slot_ = 0u;
    until_slot_ = nextSlot();
    writeF32(staging_.data(), rate_);
    writeF32(staging_.data() + 4u, static_cast<float>(time));
    writeU16(staging_.data() + 8u, kFinePitches);
    writeU16(staging_.data() + 10u, 21u);
    writeF32(staging_.data() + 12u, static_cast<float>(hop_) / rate_);
    writeU32(staging_.data() + 16u, frame_index_++);
    writeU32(staging_.data() + 20u, kFineDivisions);
    writeU32(staging_.data() + 24u, generation_);
    if (timbre_enabled_) {
      timbre_->beginFrame(frame_index_ - 1u);
      timbre_time_ =
          static_cast<float>(time - static_cast<double>(eventDelayFrames() * hop_) / rate_);
    }
    fine_history_[history_head_].fill(0.0F);
    below_floor_[history_head_] = frontends_[0]->belowFloor();
    if (chord_enabled_)
      chord_level_.fill(-240.0F);
    if constexpr (!RetuneOnly) {
      level_history_[history_head_].fill(-240.0F);
      for (auto cell = 0u; cell < kFinePitches; ++cell)
        writeF32(staging_.data() + kLevelOffset + cell * 4u, -240.0F);
    }
    std::fill_n(staging_.begin() + kPitchCentsOffset, 4u * kPitches, std::uint8_t{0});
  }
  void runStage(const ::effetune::dsp::SchedulerStage &stage) noexcept {
    const auto kind = static_cast<Stage>(stage.kind);
    // Keep the stage schedule so the age-two records keep their original timing.
    if constexpr (RetuneOnly)
      if (!chord_enabled_ && kind == Stage::Prefix)
        return;
    if (kind <= Stage::Prefix) {
      if (!frontends_[stage.channel]->run(kind, stage.begin, stage.end,
                                          features_[stage.channel].data(),
                                          chord_enabled_ && stage.channel == 0u))
        ready_ = false;
      if (kind == Stage::Features)
        network_->setInput(stage.channel, features_[stage.channel].data(), stage.begin, stage.end);
      return;
    }
    auto begin = stage.begin, end = stage.end;
    if (!chord_enabled_ && kind >= Stage::Gather && kind <= Stage::Fine) {
      const auto low = kind == Stage::Gather && minimum_pitch_ >= 24u ? minimum_pitch_ - 24u
                       : kind == Stage::Gather                        ? 0u
                                                                      : minimum_pitch_;
      const auto high =
          kind == Stage::Gather ? std::min(kPitches, maximum_pitch_ + 25u) : maximum_pitch_ + 1u;
      begin = std::max(begin, low);
      end = std::min(end, high);
    }
    switch (kind) {
    case Stage::Event:
      if (!event_enabled_ || earlyEvents())
        break;
      if (frame_index_ > kTimbreDelay)
        network_->inferEvents(begin, end);
      break;
    case Stage::Rule:
      if (!event_enabled_ || earlyEvents())
        break;
      if (frame_index_ > kTimbreDelay)
        for (auto pitch = begin; pitch < end; ++pitch)
          processEvent(pitch);
      if (timbre_enabled_ && timbre_requested_ && end == maximum_pitch_ + 1u)
        beginTimbreAdvance();
      break;
    case Stage::Convolution:
      if (earlyEvents()) {
        // Six adjacent ten-bin stages share a single pass at their midpoint.
        constexpr auto group = 60u;
        static_assert(Network::kBins % group == 0u);
        if (begin % group == group / 2u)
          network_->convolution(stage.channel, begin - group / 2u, begin + group / 2u);
      } else {
        network_->convolution(stage.channel, begin, end);
      }
      break;
    case Stage::Gather:
      network_->gather(begin, end);
      break;
    case Stage::PitchConvolution:
      network_->pitchConvolution(begin, end);
      break;
    case Stage::Recurrent:
      if (event_enabled_ && stage.begin == 0u)
        network_->updateEventFlux(features_[0].data());
      if (timbre_enabled_ && timbre_requested_ && stage.begin == 0u) {
        TimbreAnalysis::setInput(timbre_->frame(frame_index_ - 1u), features_[0].data(),
                                 features_[1].data());
      }
      network_->recurrent(begin, end, !RetuneOnly || chord_enabled_);
      // Each pitch needs only its updated hidden state and this hop's flux.
      if (earlyEvents()) {
        const auto first = std::max(minimum_pitch_, begin);
        const auto last = std::min(maximum_pitch_ + 1u, end);
        if (first < last) {
          network_->inferEvents(first, last);
          for (auto pitch = first; pitch < last; ++pitch)
            processEvent(pitch);
        }
      }
      if (timbre_enabled_ && timbre_requested_)
        for (auto pitch = begin; pitch < end; ++pitch) {
          if (pitch < minimum_pitch_ || pitch > maximum_pitch_)
            continue;
          auto &frame = timbre_->frame(frame_index_ - 1u);
          network_->copyTimbreFeatures(pitch, frame.a.data() + pitch * 216u,
                                       frame.c.data() + pitch * 64u);
        }
      break;
    case Stage::Fine:
      if (display_active_) {
        if (!trajectory_->densityReady) {
          display_model_ready_ = live_->ready;
          if (display_model_ready_) {
            float density = 0.0F;
            for (auto pitch = minimum_pitch_; pitch <= maximum_pitch_; ++pitch)
              density += network_->probability(pitch, 0u);
            trajectory_->density =
                density / static_cast<float>(maximum_pitch_ - minimum_pitch_ + 1u);
            trajectory_->prepareShared(*network_, *live_, minimum_pitch_, maximum_pitch_,
                                       below_floor_[history_head_]);
          } else {
            // Never use an auxiliary window before its last sample has arrived.
            trajectory_->clear();
            live_->heard.fill(0u);
          }
          trajectory_->densityReady = true;
        }
        if (display_model_ready_ && !below_floor_[history_head_])
          for (auto pitch = std::max(begin, minimum_pitch_);
               pitch < std::min(end, maximum_pitch_ + 1u); ++pitch)
            displayPitch_[pitch] = network_->displayPitch(pitch, *live_);
      }
      for (auto pitch = begin; pitch < end; ++pitch) {
        const auto visible = pitch >= minimum_pitch_ && pitch <= maximum_pitch_;
        std::array<float, kFineDivisions> private_shape{};
        auto *shape = visible ? fine_history_[history_head_].data() + pitch * kFineDivisions
                              : private_shape.data();
        int detection = -1;
        const auto cents = frontends_[1]->fineShape(pitch, shape, harmony_input_.peakScale(),
                                                    chord_enabled_ ? &detection : nullptr);
        if (visible && display_model_ready_) {
          const auto floor = below_floor_[history_head_];
          const auto feature = PedalFeatures::extract(
              *network_, *live_, pitch, floor ? 0.0F : displayPitch_[pitch],
              *std::max_element(shape, shape + kFineDivisions), floor, trajectory_->density);
          trajectory_->update(pitch, feature);
        }
        if (below_floor_[history_head_]) {
          if (chord_enabled_)
            chord_level_[pitch] = level(pitch, static_cast<std::uint32_t>(detection));
          continue;
        }
        if (visible) {
          auto shown = cents;
          if (high_active_)
            shown = (*motion_)[pitch].update(frame_index_, cents, frontends_[0]->shortCents(pitch));
          writeF32(staging_.data() + kPitchCentsOffset + pitch * 4u, shown);
        }
        if constexpr (RetuneOnly) {
          if (chord_enabled_)
            chord_level_[pitch] = level(pitch, static_cast<std::uint32_t>(detection));
        } else {
          auto strongest = 0u;
          for (auto division = 0u; division < kFineDivisions; ++division) {
            const auto value = level(pitch, division);
            if (chord_enabled_ && detection == static_cast<int>(division))
              chord_level_[pitch] = value;
            if (visible)
              writeF32(staging_.data() + kLevelOffset + (pitch * kFineDivisions + division) * 4u,
                       value);
            if (division == 0u || shape[division] > shape[strongest]) {
              strongest = division;
              if (visible)
                level_history_[history_head_][pitch] = value;
            }
          }
        }
      }
      break;
    case Stage::ChordFold:
      if (display_active_) {
        auto early = stage;
        early.kind = static_cast<std::uint8_t>(Stage::Publish);
        runStage(early);
      }
      if (chord_restart_) {
        chord_.reset();
        chord_restart_ = false;
      }
      harmony_input_.fold(*network_, chord_level_, chord_);
      break;
    case Stage::ChordRecurrent:
      chord_.recurrent(begin, end);
      break;
    case Stage::ChordDecode:
      break;
    case Stage::Publish: {
      if (early_published_)
        break;
      early_published_ = display_active_;
      const auto revised = history_frames_ >= kRevisionFrames;
      if constexpr (!RetuneOnly) {
        const auto oldest = (history_head_ + kHistoryFrames - kRevisionFrames) % kHistoryFrames;
        writeU32(staging_.data() + kRevisionAgeOffset, revised ? kRevisionFrames : 0u);
        if (staging_one_hop_valid_) {
          writeU32(one_hop_staging_.data(), generation_);
          writeU32(one_hop_staging_.data() + 4u, frame_index_ - 1u);
          writeU32(one_hop_staging_.data() + 8u, frame_index_ - 2u);
        }
        publishConfidences(kConfidenceOffset, history_head_, 0u);
        if (revised)
          publishConfidences(kRevisedOffset, oldest, Network::kHeads - 1u);
        else
          std::fill_n(staging_.begin() + kRevisedOffset, 4u * kFinePitches, std::uint8_t{0});
      }
      constexpr auto count = RetuneOnly ? 1u : kIntermediateAges.size();
      for (auto i = 0u; i < count; ++i) {
        const auto age = kIntermediateAges[i], offset = kIntermediateOffset + i * kRevisionBytes;
        const auto available = history_frames_ >= age;
        writeU32(staging_.data() + offset, available ? age : 0u);
        if (available)
          publishConfidences(offset + 4u, (history_head_ + kHistoryFrames - age) % kHistoryFrames,
                             i + 1u);
        else
          std::fill_n(staging_.begin() + offset + 4u, 4u * kFinePitches, std::uint8_t{0});
      }
      history_head_ = (history_head_ + 1u) % kHistoryFrames;
      history_frames_ += revised ? 0u : 1u;
      break;
    }
    case Stage::Commit:
      commit_rms_ = frontends_[0]->currentRms();
      if (chord_enabled_ && !chord_restart_) {
        chord_.decode(commit_rms_);
        writeF32(chord_staging_.data(), rate_);
        std::copy_n(staging_.data() + 4u, 4u, chord_staging_.data() + 4u);
        writeF32(chord_staging_.data() + 8u, static_cast<float>(hop_) / rate_);
        writeU32(chord_staging_.data() + 12u, generation_);
        writeU32(chord_staging_.data() + 16u, frame_index_ - 1u);
        std::copy(chord_.result().begin(), chord_.result().end(), chord_staging_.begin() + 20u);
        writeF32(chord_staging_.data() + 28u, chord_.confirmedProbability());
      }
      if constexpr (!RetuneOnly) {
        if (view_.count < analysis_frames_.size()) {
          if (!earlyEvents())
            commitEvents();
          auto &frame = analysis_frames_[view_.count++];
          frame.sampleOffset = commit_offset_;
          const auto level_frame =
              (history_head_ + kHistoryFrames - 1u - kSynthesisRevisionAge) % kHistoryFrames;
          const auto onset_frame = (history_head_ + kHistoryFrames - 2u) % kHistoryFrames;
          for (auto pitch = 0u; pitch < kPitches; ++pitch) {
            float probability = 0.0F;
            for (auto fine = 0u; fine < kFineDivisions; ++fine) {
              const auto cell = pitch * kFineDivisions + fine;
              float value;
              std::memcpy(&value, staging_.data() + kIntermediateOffset + 4u + cell * 4u, 4u);
              if (value > probability)
                probability = value;
            }
            frame.probabilities[pitch] = probability;
            frame.levels[pitch] = level_history_[level_frame][pitch];
            // Advance rising Classic attacks without altering the raw onset used for harmony.
            const auto onset =
                below_floor_[onset_frame] || pitch < minimum_pitch_ || pitch > maximum_pitch_
                    ? 0.0F
                    : network_->classicOnset(pitch);
            const auto edge = onset + 1.8430659F * (onset - last_onset_[pitch]) - 0.2968701F;
            frame.fading[pitch] = immediate_[pitch] <= 0.8405258F;
            frame.continuation[pitch] = network_->continuation(pitch);
            const auto attackLevel = level_history_[(level_frame + 2u) % kHistoryFrames][pitch];
            const auto rise = attackLevel - frame.levels[pitch];
            frame.releaseLead[pitch] =
                ((immediate_[pitch] < 1.F && probability < 0.8F) || rise < -11.3422985F) &&
                        harmnet_weights::hasClassicRelease(pitch)
                    ? 2u
                    : 0u;
            frame.onsets[pitch] = pitch + 21u <= harmnet_weights::kOnsetMaximumMidi
                                      ? std::clamp(edge, 0.F, immediate_[pitch])
                                      : onset;
            frame.attackLevels[pitch] = attackLevel - 5.F;
            last_onset_[pitch] = onset;
          }
        }
      }
      if (pending_count_ == kPendingFrames) {
        pending_note_written_ = false;
        pending_one_hop_written_ = false;
        pending_read_ = (pending_read_ + 1u) % kPendingFrames;
        --pending_count_;
      }
      if (pending_count_ == 0u) {
        pending_note_written_ = staging_note_written_;
        pending_one_hop_written_ = staging_one_hop_written_;
      }
      one_hop_pending_valid_[pending_write_] = staging_one_hop_valid_;
      if (staging_one_hop_valid_)
        (*one_hop_pending_)[pending_write_] = one_hop_staging_;
      early_published_ = false;
      staging_note_written_ = staging_one_hop_written_ = staging_one_hop_valid_ = false;
      published_[pending_write_].swap(staging_);
      chord_pending_valid_[pending_write_] = chord_enabled_ && !chord_restart_;
      if (chord_pending_valid_[pending_write_])
        chord_pending_[pending_write_] = chord_staging_;
      pending_write_ = (pending_write_ + 1u) % kPendingFrames;
      ++pending_count_;
      break;
    default:
      ready_ = false;
      break;
    }
  }
  void publishConfidences(std::uint32_t offset, std::uint32_t frame, std::uint32_t head) noexcept {
    for (auto pitch = 0u; pitch < kPitches; ++pitch) {
      const auto probability =
          below_floor_[frame] || pitch < minimum_pitch_ || pitch > maximum_pitch_
              ? 0.0F
              : network_->probability(pitch, head);
      if (head == 0u) {
        immediate_[pitch] = probability;
        if (staging_one_hop_valid_) {
          const auto *shape = fine_history_[frame].data() + pitch * kFineDivisions;
          const auto best = std::max_element(shape, shape + kFineDivisions);
          const auto score = std::clamp(*best * probability, 0.0F, 1.0F);
          auto *aux = one_hop_staging_.data() + 12u + pitch * 2u;
          aux[0] = static_cast<std::uint8_t>(best - shape);
          aux[1] = static_cast<std::uint8_t>(std::min(255u, static_cast<unsigned>(score * 256.0F)));
        }
      }
      auto displayed = probability;
      // P0 display correction must not feed the synthesis or harmony paths.
      if (head == 0u && display_model_ready_ && pitch >= minimum_pitch_ &&
          pitch <= maximum_pitch_) {
        const auto *shape = fine_history_[frame].data() + pitch * kFineDivisions;
        const auto fine = *std::max_element(shape, shape + kFineDivisions);
        const auto floor = below_floor_[frame];
        if (!floor)
          displayed = trajectory_->apply(displayPitch_[pitch], pitch);
        const auto raw = probability * fine >= .5F;
        auto &past = live_->heard[pitch];
        const auto old2 = (past & 3u) != 0u, old8 = past != 0u;
        const auto change = PedalFeatures::absoluteChangeLow(live_->main, pitch);
        const auto odd = PedalFeatures::windowFeatures(live_->main, pitch)[5];
        const auto strong8 = network_->probability(pitch, 1u) > .8F &&
                             network_->probability(pitch, 2u) > .7F && probability > .2F &&
                             change > -.4F && odd > 0.F;
        const auto support = (old2 && raw) || (old8 && strong8);
        const auto original = !floor && std::max(displayPitch_[pitch], probability) * fine >= .5F;
        past = static_cast<std::uint8_t>((past << 1u) | (original ? 1u : 0u));
        if (support && !floor && fine > .5F && displayed * fine < .5F)
          displayed = std::max(displayed, raw ? probability : std::min(1.F, .500001F / fine));
      }
      for (auto division = 0u; division < kFineDivisions; ++division) {
        const auto cell = pitch * kFineDivisions + division;
        writeF32(staging_.data() + offset + cell * 4u, fine_history_[frame][cell] * displayed);
      }
    }
  }
  float level(std::uint32_t pitch, std::uint32_t division) const noexcept {
    constexpr double cents_ratio = 1.029302236643492;
    const auto midi = 21.0 + pitch + (static_cast<double>(division) - 2.0) / kFineDivisions;
    const auto fundamental = 440.0 * std::exp2((midi - 69.0) / 12.0),
               bin_hz = frontends_[0]->binHz();
    const auto &prefix = frontends_[0]->powerPrefix();
    const auto last_bin = static_cast<std::uint32_t>(prefix.size() - 2u);
    double power = 0.0;
    for (auto harmonic = 1u; harmonic <= 16u; ++harmonic) {
      const auto frequency = harmonic * fundamental;
      if (frequency >= rate_ * .5)
        break;
      const auto center = frequency / bin_hz, a = frequency / cents_ratio / bin_hz,
                 b = frequency * cents_ratio / bin_hz;
      const auto lower = a < center - 2.0 ? a : center - 2.0,
                 upper = b > center + 2.0 ? b : center + 2.0;
      const auto begin = static_cast<std::uint32_t>(lower > 0.0 ? std::floor(lower) : 0.0);
      const auto end = std::min(last_bin, static_cast<std::uint32_t>(std::ceil(upper)));
      if (begin <= end)
        power += prefix[end + 1u] - prefix[begin];
    }
    const auto raw =
        ::effetune::dsp::lin_to_db(std::sqrt(power * frontends_[0]->amplitudePowerScale()));
    const auto corrected =
        raw > -240.0 ? raw + 3.0 * std::log2((fundamental > 100.0 ? fundamental : 100.0) / 100.0)
                     : raw;
    return static_cast<float>(corrected > -240.0 ? corrected : -240.0);
  }
  using Schedule = ::effetune::dsp::StageSchedule<32768u, 512u>;
  std::array<std::unique_ptr<Frontend>, 2> frontends_;
  std::unique_ptr<Network> network_;
  ChordKeyHead chord_;
  std::array<float, kPitches> last_onset_{}, immediate_{};
  HarmonyInput harmony_input_;
  double commit_rms_ = 0.0;
  bool chord_requested_ = false, chord_enabled_ = false, chord_restart_ = false;
  bool pending_note_written_ = false;
  bool pending_one_hop_written_ = false;
  bool staging_note_written_ = false, staging_one_hop_written_ = false;
  bool staging_one_hop_valid_ = false, early_published_ = false;
  using OneHopQueue = std::array<std::array<std::uint8_t, kOneHopBytes>, kPendingFrames>;
  std::unique_ptr<OneHopQueue> one_hop_pending_;
  std::array<std::uint8_t, kOneHopBytes> one_hop_staging_{};
  std::array<bool, kPendingFrames> one_hop_pending_valid_{};
  bool display_requested_ = false, high_requested_ = false;
  bool display_active_ = false, high_active_ = false, display_model_ready_ = false;
  bool display_continuity_ = false;
  std::unique_ptr<BufferedHarmonics> live_;
  std::unique_ptr<PedalTrajectory> trajectory_;
  std::unique_ptr<std::array<Motion, kPitches>> motion_;
  std::array<float, kPitches> displayPitch_{};
  std::array<float, 88> chord_level_{};
  std::array<std::uint8_t, 32> chord_staging_{};
  std::array<std::array<std::uint8_t, 32>, kPendingFrames> chord_pending_{};
  std::array<bool, kPendingFrames> chord_pending_valid_{};
  std::unique_ptr<TimbreAnalysis> timbre_;
  std::array<TimbreTracking, kPitches> timbre_rules_{};
  static constexpr std::uint32_t kTimbrePending = 2048u;
  std::array<std::array<std::uint8_t, 80>, kTimbrePending> timbre_pending_{};
  std::uint32_t timbre_pending_read_ = 0u, timbre_pending_write_ = 0u, timbre_pending_count_ = 0u;
  std::uint32_t timbre_enabled_frame_ = 0u;
  float timbre_time_ = 0.0F;
  bool timbre_enabled_ = false, timbre_requested_ = false, schedule_dirty_ = true;
  bool event_enabled_ = false, event_requested_ = false;
  bool advance_active_ = false;
  std::uint32_t rule_slot_ = 0u;
  std::uint32_t event_slots_ = 0u, recurrent_slot_ = 0u;
  std::array<std::uint16_t, 60> event_slot_end_{};
  std::array<double, 512> slot_weights_{}, sorted_slot_weights_{};
  double advance_done_ = 0.0, advance_quota_ = 0.0, advance_level_ = 0.0;
  std::unique_ptr<Schedule> schedule_;
  std::array<std::array<float, 300>, 2> features_{};
  std::array<std::array<float, kFinePitches>, kHistoryFrames> fine_history_{};
  std::array<std::array<float, kPitches>, kHistoryFrames> level_history_{};
  std::array<bool, kHistoryFrames> below_floor_{};
  std::vector<std::vector<std::uint8_t>> published_;
  std::vector<std::uint8_t> staging_;
  float rate_ = 48000.0F;
  std::uint32_t hop_ = 960u, slots_ = 60u, generation_ = 1u, frame_index_ = 0u;
  std::uint32_t until_frame_ = 960u, until_slot_ = 16u, job_slot_ = 0u;
  std::uint32_t pending_read_ = 0u, pending_write_ = 0u, pending_count_ = 0u;
  std::uint32_t history_head_ = 0u, history_frames_ = 0u, minimum_pitch_ = 7u, maximum_pitch_ = 70u;
  bool ready_ = false, job_active_ = false;
  std::vector<NoteAnalysisFrame> analysis_frames_;
  std::vector<NoteAnalysisFrame> event_frames_;
  NoteAnalysisFrame event_frame_{};
  std::uint64_t event_generation_ = 0u;
  NoteAnalysisView view_{};
  std::uint32_t commit_offset_ = 0u;
};

using SpectralAnalysis = BasicSpectralAnalysis<false>;
using RetuneSpectralAnalysis = BasicSpectralAnalysis<true>;

} // namespace effetune::plugins::analyzer
#endif
