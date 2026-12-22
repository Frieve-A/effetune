#ifndef EFFETUNE_JUST_INTONATION_DETECTOR_H
#define EFFETUNE_JUST_INTONATION_DETECTOR_H

#include "detector_spectrum.h"
#include "just_intonation_core.h"
#include "weighted_cent_distribution.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <new>
#include <span>
#include <tuple>

namespace effetune::plugins::modulation::just_intonation {

struct NoteFrame {
  std::uint32_t frameIndex = 0u;
  CoreTick arrival = 0u;
  float observationSeconds = 0.0f;
  std::array<float, 88> activity{};
  std::array<float, 88> cents{};
};

class Detector final {
public:
  [[nodiscard]] bool prepare() noexcept {
    if (!state_) {
      state_.reset(new (std::nothrow) State);
    }
    if (!state_ || !state_->spectrum.prepare() || !state_->distribution.prepare()) {
      state_.reset();
      return false;
    }
    return reset();
  }

  bool reset() noexcept {
    if (!state_) {
      return false;
    }
    state_->distribution.reset();
    state_->spectrum.reset();
    state_->spans.fill({});
    state_->pitch.fill({});
    state_->previous.fill(0.0f);
    state_->older.fill(0.0f);
    state_->rawReference.fill(0.0);
    state_->nextFrame = 0u;
    state_->matureCount = 0u;
    state_->nextSpan = 1u;
    state_->nextNote = 1u;
    state_->publishedCount = 0u;
    state_->seenCount = 0u;
    state_->firstReference = kMissing;
    state_->stableTime = std::numeric_limits<double>::infinity();
    state_->stableReference = 0.0;
    state_->reference = 0.0;
    state_->healthy = true;
    state_->arrivalPending = false;
    return true;
  }

  void pushSample(float mid) noexcept {
    if (state_ && state_->healthy) {
      state_->spectrum.pushSample(mid);
    }
  }

  void pushFrame(const NoteFrame &frame) noexcept {
    if (!state_ || !state_->healthy) {
      return;
    }
    auto &s = *state_;
    const auto raw = s.nextFrame++;
    if (frame.frameIndex != raw || (raw != 0u && frame.arrival <= history(raw - 1u).arrival)) {
      s.healthy = false;
      return;
    }
    auto &entry = history(raw);
    entry.time = frame.observationSeconds - 0.020f;
    entry.arrival = frame.arrival;
    entry.cents = frame.cents;
    s.arrivalPending = true;
    if (raw < 2u) {
      return;
    }

    const auto mature = raw - 2u;
    s.matureCount = mature + 1u;
    updateReference(mature, frame.activity);
    for (std::size_t index = 0u; index < s.pitch.size(); ++index) {
      updatePitch(index, mature, frame.activity[index]);
    }
    s.older = s.previous;
    s.previous = frame.activity;
  }

  template <typename Sink> void publishAt(CoreTick tick, Sink &&sink) noexcept {
    if (!state_) {
      return;
    }
    auto &s = *state_;
    const auto previous = s.spectrum.count();
    if (s.healthy && !s.spectrum.advance(tick)) {
      s.healthy = false;
    }
    if (s.healthy && (s.arrivalPending || previous != s.spectrum.count()) && s.matureCount != 0u) {
      buildCandidates(tick);
      if (s.healthy) {
        publishChanges(tick, sink);
      }
    }
    s.arrivalPending = false;
    if (!s.healthy && s.publishedCount != 0u) {
      for (std::size_t i = 0; i < s.publishedCount; ++i) {
        const auto &note = s.published[i];
        if (note.open) {
          auto decision = makeDecision(NoteKind::EditOff, note, tick);
          decision.end = decision.start;
          sink(decision);
        }
      }
      s.publishedCount = 0u;
    }
  }

  [[nodiscard]] bool healthy() const noexcept { return state_ && state_->healthy; }

private:
  static constexpr CoreTick kMissing = std::numeric_limits<CoreTick>::max();
  static constexpr std::size_t kNoSpan = std::numeric_limits<std::size_t>::max();
  static constexpr std::size_t kSpanCapacity = 512u;
  static constexpr std::size_t kCandidateCapacity = 1024u;
  static constexpr std::size_t kObservationHistory = 256u;
  static constexpr double kMinimumHold = 0.080;
  static constexpr double kDuration = 0.050;
  static constexpr double kDecisionDelay = 0.100;
  static constexpr double kModelDelaySeconds = static_cast<double>(kModelDelay) / kCoreRate;
  static constexpr double kOctaveSlack = 0.008;
  static constexpr double kRecentSeconds = 0.350;
  static constexpr CoreTick kReattackLookAhead = 20u;

  struct History {
    std::array<float, 88> cents{};
    CoreTick arrival = 0u;
    CoreTick referenceArrival = 0u;
    float time = 0.0f;
    double reference = 0.0;
  };

  struct Pitch {
    std::size_t span = kNoSpan;
    std::uint32_t run = 0u;
    std::uint32_t below = 0u;
    bool armed = false;
    bool blocked = false;
    bool untracked = false;
  };

  struct SplitFragment {
    double start = 0.0;
    double end = 0.0;
    std::uint32_t ordinal = 0u;
  };

  struct RawSpan {
    std::array<SplitFragment, 128> fragments{};
    DetectorSpectrum::Bands bands{};
    CoreTick source = 0u;
    CoreTick nextAnalysis = 0u;
    CoreTick closedAt = kMissing;
    double start = 0.0;
    double tdec = 0.0;
    double ref = 0.0;
    double rawEnd = 0.0;
    double end = 0.0;
    double tailStart = 0.0;
    std::uint32_t tailOrdinal = 0u;
    std::uint32_t fragmentCount = 0u;
    std::uint8_t midi = 0u;
    bool splitSaturated = false;
    bool used = false;
  };

  struct Candidate {
    double start = 0.0;
    double end = 0.0;
    double reference = 0.0;
    double tdec = 0.0;
    CoreTick source = 0u;
    NoteId id = 0u;
    std::uint32_t ordinal = 0u;
    std::uint8_t midi = 0u;
    bool open = true;
    bool splitEnd = false;
  };

  struct State {
    DetectorSpectrum spectrum;
    WeightedCentDistribution distribution;
    std::array<History, kObservationHistory> history{};
    std::array<Pitch, 88> pitch{};
    std::array<RawSpan, kSpanCapacity> spans{};
    std::array<float, 88> previous{}, older{};
    std::array<double, 6> rawReference{};
    std::array<Candidate, kCandidateCapacity> base{}, seen{}, published{};
    std::array<bool, kCandidateCapacity> splitParent{};
    CoreTick nextFrame = 0u;
    CoreTick matureCount = 0u;
    CoreTick nextSpan = 1u;
    CoreTick firstReference = kMissing;
    NoteId nextNote = 1u;
    std::size_t publishedCount = 0u;
    std::size_t seenCount = 0u;
    double stableTime = std::numeric_limits<double>::infinity();
    double stableReference = 0.0;
    double reference = 0.0;
    bool healthy = false;
    bool arrivalPending = false;
  };

  [[nodiscard]] History &history(CoreTick frame) noexcept {
    return state_->history[frame % kObservationHistory];
  }

  [[nodiscard]] const History &history(CoreTick frame) const noexcept {
    return state_->history[frame % kObservationHistory];
  }

  [[nodiscard]] static constexpr double seconds(CoreTick tick) noexcept {
    return static_cast<double>(tick) / kCoreRate;
  }

  [[nodiscard]] CoreTick oldestHistory() const noexcept {
    return state_->nextFrame > kObservationHistory ? state_->nextFrame - kObservationHistory : 0u;
  }

  void updateReference(CoreTick frame, const std::array<float, 88> &activity) noexcept {
    auto &s = *state_;
    auto &entry = history(frame);
    if (frame >= 2u && !s.distribution.saturated()) {
      for (std::size_t pitch = 0u; pitch < activity.size(); ++pitch) {
        const auto cents = entry.cents[pitch];
        if (s.older[pitch] >= 0.5f && s.previous[pitch] >= 0.5f && activity[pitch] >= 0.5f &&
            activity[pitch] <= 1.0f && cents != 0.0f && std::abs(cents) < 55.0f &&
            !s.distribution.add(cents, activity[pitch])) {
          break;
        }
      }
    }
    // Track median stability while collecting the first five observations.
    // Starting the window only after the fifth can lose short opening notes.
    constexpr auto minimumObservations = 5u;
    const auto observations = s.distribution.observations();
    if (observations != 0u && s.firstReference == kMissing) {
      s.firstReference = frame;
    }
    const auto raw = observations == 0u ? 0.0 : s.distribution.median();
    s.rawReference[frame % s.rawReference.size()] = raw;
    const auto adjusted = observations >= minimumObservations && std::abs(raw) >= 3.0 ? raw : 0.0;
    if (std::abs(adjusted - s.reference) >= 1.5) {
      s.reference = adjusted;
    }
    entry.reference = s.reference;
    entry.referenceArrival = history(frame + 2u).arrival;
    if (!std::isfinite(s.stableTime) && observations >= minimumObservations &&
        frame - s.firstReference >= s.rawReference.size() - 1u) {
      const auto [low, high] = std::minmax_element(s.rawReference.begin(), s.rawReference.end());
      if (*high - *low < 2.0) {
        s.stableTime = seconds(entry.referenceArrival);
        s.stableReference = entry.reference;
      }
    }
  }

  [[nodiscard]] double referenceAt(CoreTick arrival) const noexcept {
    const auto earliest = oldestHistory();
    for (auto frame = state_->matureCount; frame > earliest; --frame) {
      const auto &entry = history(frame - 1u);
      if (entry.referenceArrival <= arrival) {
        return entry.reference;
      }
    }
    return 0.0;
  }

  [[nodiscard]] CoreTick decisionOf(double time) const noexcept {
    const auto target = static_cast<float>(time);
    auto low = oldestHistory();
    auto high = state_->matureCount;
    const auto earliest = low;
    while (low < high) {
      const auto mid = low + (high - low) / 2u;
      if (history(mid).time < target) {
        low = mid + 1u;
      } else {
        high = mid;
      }
    }
    const auto right = std::min(low, state_->matureCount - 1u);
    const auto left = right == earliest ? earliest : right - 1u;
    const auto near =
        std::abs(history(left).time - target) <= std::abs(history(right).time - target) ? left
                                                                                        : right;
    return history(std::min(near + 3u, state_->matureCount + 1u)).arrival;
  }

  void updatePitch(std::size_t pitch, CoreTick frame, float value) noexcept {
    auto &s = *state_;
    auto &track = s.pitch[pitch];
    if (track.span == kNoSpan && !track.untracked) {
      if (value < 0.15f || value >= 0.8f) {
        track.blocked = false;
      }
      track.run = value >= 0.3f && !track.blocked ? track.run + 1u : 0u;
      if (track.run < 2u) {
        return;
      }
      const auto slot =
          std::find_if(s.spans.begin(), s.spans.end(), [](const auto &span) { return !span.used; });
      track.armed = false;
      track.below = 0u;
      if (slot == s.spans.end()) {
        // Bypass this whole onset. A slot freed during its sustain cannot
        // turn an already untracked note into a late onset.
        track.untracked = true;
        return;
      }
      track.span = static_cast<std::size_t>(slot - s.spans.begin());
      auto &span = *slot;
      span.used = true;
      span.source = s.nextSpan++;
      span.midi = static_cast<std::uint8_t>(21u + pitch);
      const auto start = std::max(0.0, static_cast<double>(history(frame - 1u).time));
      const auto decision = decisionOf(start);
      span.tdec = seconds(decision);
      span.start = std::max(start, span.tdec - kModelDelaySeconds);
      span.tailStart = span.start;
      span.ref = referenceAt(decision);
      span.bands = DetectorSpectrum::bands(span.midi, span.ref);
      span.nextAnalysis = std::max(CoreTick{18}, DetectorSpectrum::atOrAfter(span.start + 0.20));
      span.end = span.start + kMinimumHold;
      return;
    }

    const bool earlyEnd = track.armed && value < 0.7f;
    if (value < 0.15f) {
      ++track.below;
    } else {
      track.below = 0u;
      if (value >= 0.8f) {
        track.armed = true;
      }
    }
    if (!earlyEnd && track.below < 2u) {
      return;
    }
    if (!track.untracked) {
      auto &span = s.spans[track.span];
      span.rawEnd = history(frame - 1u).time;
      span.closedAt = frame;
    }
    track.span = kNoSpan;
    track.run = 0u;
    track.blocked = earlyEnd;
    track.untracked = false;
  }

  [[nodiscard]] static bool related(std::uint8_t high, std::uint8_t low) noexcept {
    const int difference = static_cast<int>(high) - low;
    return difference == 12 || difference == 24 || difference == 36;
  }

  enum class OctaveEdit { None, Suppress, PushStart, TrimEnd };

  [[nodiscard]] static OctaveEdit octaveEdit(const Candidate &high, const Candidate &low) noexcept {
    if (!related(high.midi, low.midi)) {
      return OctaveEdit::None;
    }
    const auto start = high.start;
    if (low.start <= start + 1e-9 && low.end > start) {
      return low.end > start + 0.05 ? OctaveEdit::Suppress : OctaveEdit::PushStart;
    }
    if (low.start > start + 1e-9 && low.start <= start + 0.04 && low.end > start + 0.05) {
      return OctaveEdit::TrimEnd;
    }
    return OctaveEdit::None;
  }

  [[nodiscard]] static std::uint32_t usableCuts(const RawSpan &span) noexcept {
    std::uint32_t count = 0u;
    while (count < span.fragmentCount && span.fragments[count].end <= span.end - 0.05) {
      ++count;
    }
    return count;
  }

  [[nodiscard]] static Candidate fragmentCandidate(const RawSpan &span, double start, double end,
                                                   std::uint32_t ordinal, bool splitEnd) noexcept {
    return {start,
            std::max(end, start + kMinimumHold),
            span.ref,
            span.tdec,
            span.source,
            0u,
            ordinal,
            span.midi,
            !splitEnd && span.closedAt == kMissing,
            splitEnd};
  }

  template <typename Visit>
  static bool visitFragments(const RawSpan &span, std::uint32_t cuts, Visit &&visit) noexcept {
    for (std::uint32_t i = 0u; i < cuts; ++i) {
      const auto &fragment = span.fragments[i];
      if (!visit(fragmentCandidate(span, fragment.start, fragment.end, fragment.ordinal, true))) {
        return false;
      }
    }
    // A cut whose end is provisional still owns the tail that preceded it.
    if (cuts < span.fragmentCount) {
      const auto &pending = span.fragments[cuts];
      return visit(fragmentCandidate(span, pending.start, span.end, pending.ordinal, false));
    }
    return visit(fragmentCandidate(span, span.tailStart, span.end, span.tailOrdinal, false));
  }

  [[nodiscard]] static double reattackPublicationFloor(CoreTick analysisFrame) noexcept {
    const auto last = DetectorSpectrum::centerSeconds(analysisFrame + kReattackLookAhead) +
                      static_cast<double>(DetectorSpectrum::kWindow) / (2.0 * kCoreRate);
    return last - kDecisionDelay;
  }

  [[nodiscard]] static bool neededByUpper(const Candidate &low, const RawSpan &upper,
                                          double time) noexcept {
    if (!upper.used || !related(upper.midi, low.midi) ||
        (upper.closedAt != kMissing && upper.end + kRecentSeconds < time)) {
      return false;
    }
    const auto upperCuts = usableCuts(upper);
    auto earliestFuture =
        std::max(upper.start + 0.20, reattackPublicationFloor(upper.nextAnalysis));
    if (upper.splitSaturated || (upper.closedAt != kMissing && earliestFuture > upper.end - 0.05)) {
      earliestFuture = std::numeric_limits<double>::infinity();
    }
    if (upperCuts < upper.fragmentCount) {
      earliestFuture = std::min(earliestFuture, upper.fragments[upperCuts].end);
    }
    // A pending reattack may introduce a new upper onset while an older
    // lower fragment can still affect its octave decision.
    if (earliestFuture < low.end) {
      return true;
    }
    return !visitFragments(upper, upperCuts, [&](const Candidate &high) {
      return (!high.open && high.end + kRecentSeconds < time) ||
             octaveEdit(high, low) == OctaveEdit::None;
    });
  }

  [[nodiscard]] bool supportsUpper(const Candidate &fragment, double time) const noexcept {
    const auto &spans = state_->spans;
    return std::any_of(spans.begin(), spans.end(),
                       [&](const RawSpan &upper) { return neededByUpper(fragment, upper, time); });
  }

  void pruneFragments(RawSpan &span, double time) noexcept {
    const auto cuts = usableCuts(span);
    std::uint32_t used = 0u;
    for (std::uint32_t i = 0u; i < span.fragmentCount; ++i) {
      const auto fragment = span.fragments[i];
      if (i < cuts) {
        const auto note =
            fragmentCandidate(span, fragment.start, fragment.end, fragment.ordinal, true);
        if (note.end + kRecentSeconds < time && !supportsUpper(note, time)) {
          continue;
        }
      }
      span.fragments[used++] = fragment;
    }
    span.fragmentCount = used;
  }

  void prune(double time) noexcept {
    auto &spans = state_->spans;
    for (auto &span : spans) {
      if (!span.used) {
        continue;
      }
      pruneFragments(span, time);
      if (span.closedAt != kMissing && span.end + kRecentSeconds < time &&
          visitFragments(
              span, usableCuts(span),
              [&](const Candidate &note) { return !supportsUpper(note, time); })) {
        span = {};
      }
    }
  }

  [[nodiscard]] static double rise(double after, double before) noexcept {
    return 10.0 / dsp::kLn10 * dsp::portableLog(after / before + 1e-20);
  }

  void analyzeCuts(RawSpan &span, double time) noexcept {
    constexpr CoreTick post = 10u;
    constexpr CoreTick lookAhead = kReattackLookAhead;
    constexpr std::size_t partials = DetectorSpectrum::kPartials;
    const auto &spectrum = state_->spectrum;
    if (span.splitSaturated || spectrum.count() <= lookAhead || span.bands.count == 0u) {
      return;
    }
    const auto limit =
        std::min(DetectorSpectrum::atOrAfter(span.end - 0.05), spectrum.count() - lookAhead - 1u);
    while (span.nextAnalysis < limit) {
      const auto frame = span.nextAnalysis;
      std::array<double, partials> pre{}, peaks{}, energy{};
      std::array<double, lookAhead + 1u> sums{};
      for (auto at = frame - 18u; at <= frame - 6u; ++at) {
        if (!spectrum.read(at, span.bands, energy)) {
          state_->healthy = false;
          return;
        }
        for (std::size_t k = 0u; k < span.bands.count; ++k) {
          pre[k] += energy[k];
        }
      }
      double before = 1e-20;
      for (std::size_t k = 0; k < span.bands.count; ++k) {
        pre[k] /= 13.0;
        before += pre[k];
      }
      for (CoreTick offset = 0u; offset <= lookAhead; ++offset) {
        if (!spectrum.read(frame + offset, span.bands, energy)) {
          state_->healthy = false;
          return;
        }
        for (std::size_t k = 0u; k < span.bands.count; ++k) {
          sums[offset] += energy[k];
          if (offset <= post && energy[k] > peaks[k]) {
            peaks[k] = energy[k];
          }
        }
      }
      double after = 0.0;
      for (std::size_t k = 0u; k < span.bands.count; ++k) {
        after += peaks[k];
      }
      if (rise(after, before) < 12.0 || rise(peaks[0], pre[0] + 1e-20) < 6.0) {
        ++span.nextAnalysis;
        continue;
      }
      unsigned valid = 0u, strong = 0u;
      for (std::size_t k = 0u; k < span.bands.count; ++k) {
        if (peaks[k] >= 0.001 * after) {
          ++valid;
          if (rise(peaks[k], pre[k] + 1e-20) >= 12.0) {
            ++strong;
          }
        }
      }
      if (valid == 0u || strong * 2u < valid) {
        ++span.nextAnalysis;
        continue;
      }
      const auto threshold = before + 0.25 * (*std::max_element(sums.begin(), sums.end()) - before);
      auto crossing =
          std::find_if(sums.begin(), sums.end(), [&](double value) { return value >= threshold; });
      const auto offset =
          crossing == sums.end() ? 0u : static_cast<CoreTick>(crossing - sums.begin());
      double cut = DetectorSpectrum::centerSeconds(frame + offset);
      if (offset != 0u) {
        const auto previous = DetectorSpectrum::centerSeconds(frame + offset - 1u);
        const auto hop = DetectorSpectrum::centerSeconds(1u) - DetectorSpectrum::centerSeconds(0u);
        cut = previous +
              (threshold - sums[offset - 1u]) / (sums[offset] - sums[offset - 1u] + 1e-30) * hop;
      }
      cut = std::max(cut, reattackPublicationFloor(frame));
      if (cut > span.end - 0.05) {
        break;
      }
      if (cut >= span.start + 0.20) {
        if (span.fragmentCount == span.fragments.size()) {
          pruneFragments(span, time);
        }
        if (span.fragmentCount == span.fragments.size()) {
          // Existing fragments still own published history or octave support.
          // Keep this note's tail continuous and leave other pitches active.
          span.splitSaturated = true;
          return;
        }
        span.fragments[span.fragmentCount++] = {span.tailStart, cut, span.tailOrdinal++};
        span.tailStart = cut;
      }
      span.nextAnalysis = std::max(frame + lookAhead, DetectorSpectrum::atOrAfter(cut + 0.15));
    }
  }

  [[nodiscard]] static auto key(const Candidate &note) noexcept {
    return std::tuple{note.midi, note.start, note.reference};
  }

  [[nodiscard]] static const Candidate *lookup(std::span<const Candidate> candidates,
                                               const Candidate &query) noexcept {
    auto found = std::lower_bound(candidates.begin(), candidates.end(), query,
                                  [](const auto &a, const auto &b) { return key(a) < key(b); });
    if (found == candidates.end() || key(*found) != key(query)) {
      return nullptr;
    }
    return &*found;
  }

  void buildCandidates(CoreTick tick) noexcept {
    auto &s = *state_;
    const auto time = seconds(tick);
    for (auto &span : s.spans) {
      if (!span.used) {
        continue;
      }
      if (span.closedAt == kMissing || s.matureCount - span.closedAt <= 3u) {
        const auto present = static_cast<double>(history(s.matureCount - 1u).time);
        const auto provisional = span.closedAt == kMissing ? present : span.rawEnd;
        const auto end = std::max(provisional, span.start + kMinimumHold);
        span.end = std::max(end, seconds(decisionOf(end)) - kModelDelaySeconds);
      }
    }
    for (auto &span : s.spans) {
      if (span.used && (span.closedAt == kMissing || span.end + kRecentSeconds >= time)) {
        analyzeCuts(span, time);
        if (!s.healthy) {
          return;
        }
      }
    }
    prune(time);
    std::size_t count = 0u;
    for (const auto &span : s.spans) {
      if (!span.used) {
        continue;
      }
      if (!visitFragments(span, usableCuts(span), [&](const Candidate &note) {
            if (count == s.base.size()) {
              return false;
            }
            s.base[count++] = note;
            return true;
          })) {
        s.healthy = false;
        return;
      }
    }

    auto base = std::span{s.base.data(), count};
    std::sort(base.begin(), base.end(), [](const auto &a, const auto &b) {
      return std::tuple{a.start, a.midi, a.source, a.ordinal} <
             std::tuple{b.start, b.midi, b.source, b.ordinal};
    });
    s.seenCount = 0u;
    for (const auto &original : base) {
      Candidate note = original;
      bool suppressed = false;
      for (const auto &low : base) {
        const auto edit = octaveEdit(original, low);
        if (edit == OctaveEdit::Suppress) {
          suppressed = true;
          break;
        }
        if (edit == OctaveEdit::PushStart) {
          note.start = std::max(note.start, low.end + kOctaveSlack);
        } else if (edit == OctaveEdit::TrimEnd) {
          note.end = std::min(note.end, low.start + kOctaveSlack);
        }
      }
      if (suppressed || note.end - note.start <= 0.005) {
        continue;
      }
      if (note.end != original.end) {
        note.open = false;
      }
      if (std::max(note.start + kDecisionDelay, note.tdec) < s.stableTime) {
        const double start = s.stableTime - kDecisionDelay;
        if (note.end - start < kDuration) {
          continue;
        }
        note.start = start;
        note.reference = s.stableReference;
      }
      // A closed fragment retained only for octave suppression must not be
      // republished when an older supporting span is removed.
      if (!note.open && note.end + kRecentSeconds < time) {
        continue;
      }
      s.seen[s.seenCount++] = note;
    }
    auto seen = std::span{s.seen.data(), s.seenCount};
    std::sort(seen.begin(), seen.end(), [](const auto &a, const auto &b) {
      return std::tuple{key(a), a.source, a.ordinal} < std::tuple{key(b), b.source, b.ordinal};
    });
    std::size_t unique = 0u;
    for (std::size_t i = 0; i < seen.size(); ++i) {
      if (i + 1u == seen.size() || key(seen[i]) != key(seen[i + 1u])) {
        seen[unique++] = seen[i];
      }
    }
    s.seenCount = unique;
  }

  [[nodiscard]] static NoteDecision makeDecision(NoteKind kind, const Candidate &n,
                                                 CoreTick tick) noexcept {
    const bool split =
        (kind == NoteKind::On && n.ordinal != 0u) || (kind == NoteKind::Off && n.splitEnd);
    return {kind, n.id, 0u,   n.midi, n.reference, n.start * kCoreRate, n.end * kCoreRate,
            0.0,  tick, split};
  }

  template <typename Sink> void publishChanges(CoreTick tick, Sink &sink) noexcept {
    auto &s = *state_;
    auto old = std::span{s.published.data(), s.publishedCount};
    auto seen = std::span{s.seen.data(), s.seenCount};
    std::fill_n(s.splitParent.begin(), seen.size(), false);
    for (const auto &prior : old) {
      if (prior.open && lookup(seen, prior) == nullptr) {
        auto decision = makeDecision(NoteKind::EditOff, prior, tick);
        decision.end = decision.start;
        sink(decision);
      }
    }
    for (auto &candidate : seen) {
      const auto prior = lookup(old, candidate);
      if (prior != nullptr) {
        candidate.id = prior->id;
        continue;
      }
      if (s.nextNote == 0u) {
        s.healthy = false;
        return;
      }
      candidate.id = s.nextNote++;
      auto created = makeDecision(NoteKind::On, candidate, tick);
      if (candidate.ordinal != 0u) {
        for (std::size_t i = 0; i < seen.size(); ++i) {
          const auto &parent = seen[i];
          if (parent.source != candidate.source || parent.ordinal + 1u != candidate.ordinal ||
              !parent.splitEnd) {
            continue;
          }
          const auto preceding = lookup(old, parent);
          if (preceding != nullptr && preceding->open) {
            created.kind = NoteKind::Split;
            created.parentId = preceding->id;
            created.parentEnd = parent.end * kCoreRate;
            s.splitParent[i] = true;
          }
          break;
        }
      }
      sink(created);
    }
    for (std::size_t i = 0; i < seen.size(); ++i) {
      const auto &note = seen[i];
      const auto prior = lookup(old, note);
      if (!note.open && !s.splitParent[i] && (prior == nullptr || prior->open)) {
        sink(makeDecision(NoteKind::Off, note, tick));
      }
    }
    // The detector keeps published keys until they disappear from the seen set.
    // A previously terminal key does not become active again while still seen.
    for (auto &candidate : seen) {
      const auto prior = lookup(old, candidate);
      if (prior != nullptr && !prior->open) {
        candidate.open = false;
      }
    }
    std::copy(seen.begin(), seen.end(), s.published.begin());
    s.publishedCount = seen.size();
  }

  std::unique_ptr<State> state_;
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
