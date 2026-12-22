#include "JustIntonationPluginParams.h"
#include "allocation_guard.h"
#include "binary_io.h"
#include "detector.h"
#include "effetune/abi.h"
#include "just_intonation_core.h"
#include "just_intonation_group.h"
#include "just_intonation_held_s3.h"
#include "just_intonation_s3.h"
#include "temperament.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <complex>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <limits>
#include <utility>
#include <vector>

namespace {
using namespace effetune::plugins::modulation::just_intonation;
constexpr double kPi = 3.14159265358979323846;
constexpr auto kBlock = 128u;
constexpr auto kValidationFormat = 0x4a495631u;
using Channel = std::vector<float>;
using Audio = std::vector<Channel>;
int failures = 0;

void check(bool condition, const char *message) noexcept {
  if (condition)
    return;
  std::fprintf(stderr, "Just Intonation: %s\n", message);
  ++failures;
}

class Host final {
public:
  explicit Host(std::uint32_t rate) : rate_(rate), engine_(et_engine_create()) {
    check(engine_ != 0u, "create engine");
    check(et_engine_prepare(engine_, static_cast<float>(rate), 4u, kBlock, 32768u) == ET_OK,
          "prepare engine");
    instance_ = et_instance_create(engine_, "JustIntonationPlugin");
    check(instance_ != 0u, "create registered effect");
  }

  ~Host() { et_engine_destroy(engine_); }
  Host(const Host &) = delete;
  Host &operator=(const Host &) = delete;

  std::uint32_t latency() const noexcept { return et_instance_latency(engine_, instance_); }

  void tuning(float key, float mode) const noexcept {
    const float params[] = {key, mode};
    check(et_instance_set_params(engine_, instance_, params, 2u,
                                 effetune::generated::JustIntonationPluginParams::kHash,
                                 0u) == ET_OK,
          "set tuning");
  }

  void controls(Budget budget, bool zeroTuning = false) const noexcept {
    tuning(0, 0); // Fixed C major for the reference tests.
    const auto size = zeroTuning ? 120u : 16u;
    auto *bytes = et_instance_asset_begin_ptr(engine_, instance_, 0u, 1u, 1u, 0u, 0u, 1u, 0u, 0u,
                                              1u, size, size, 0.0);
    check(bytes != nullptr, "validation asset stages");
    if (!bytes)
      return;
    std::memset(bytes, 0, size);
    effetune::binary_io::writeU32(bytes, zeroTuning ? 1u : 0u);
    effetune::binary_io::writeU32(bytes + 8u, static_cast<std::uint32_t>(budget));
    check(et_instance_asset_commit(engine_, instance_, 0u, size, kValidationFormat) == ET_OK,
          "validation controls apply");
  }

  Audio render(const Audio &input, std::uint32_t quantum = kBlock) const {
    const auto size = input.front().size();
    const auto channels = static_cast<std::uint32_t>(input.size());
    Audio output(channels, Channel(size));
    std::array<float, 2u * kBlock> block{};
    for (std::size_t start = 0u; start < size; start += quantum) {
      const auto frames = static_cast<std::uint32_t>(std::min<std::size_t>(quantum, size - start));
      for (auto channel = 0u; channel < channels; ++channel)
        std::copy_n(input[channel].data() + start, frames, block.data() + channel * frames);
      {
        effetune::allocation_guard::Scope noAllocation;
        check(et_instance_process(engine_, instance_, block.data(), channels, frames,
                                  static_cast<double>(start) / rate_) == ET_OK,
              "process through instance ABI");
      }
      for (auto channel = 0u; channel < channels; ++channel)
        std::copy_n(block.data() + channel * frames, frames, output[channel].data() + start);
    }
    return output;
  }

private:
  std::uint32_t rate_;
  et_engine engine_;
  et_instance instance_ = 0u;
};

Channel delayed(const Channel &input, std::uint32_t frames) {
  Channel result(input.size());
  if (input.size() > frames)
    std::copy_n(input.begin(), input.size() - frames, result.begin() + frames);
  return result;
}

bool exact(const Channel &a, const Channel &b) noexcept {
  return a.size() == b.size() && std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

void testTables() {
  constexpr std::array<double, 12> expected = {1.0,       16.0 / 15.0, 9.0 / 8.0,   6.0 / 5.0,
                                               5.0 / 4.0, 4.0 / 3.0,   45.0 / 32.0, 3.0 / 2.0,
                                               8.0 / 5.0, 5.0 / 3.0,   16.0 / 9.0,  15.0 / 8.0};
  const auto rows = temperamentRows();
  for (auto mode = 0u; mode < rows.size(); ++mode)
    for (auto tonic = 0u; tonic < expected.size(); ++tonic) {
      const auto current = rotateTemperament(rows[mode], tonic);
      for (auto interval = 0u; interval < expected.size(); ++interval) {
        const auto ratio = interval == 10u && mode == 1u ? 9.0 / 5.0 : expected[interval];
        const auto cents = 1200.0 * std::log2(ratio) - 100.0 * interval;
        check(std::abs(current[(interval + tonic) % 12u] - cents) < 1e-10,
              "the key/mode table matches the fixed frequency ratios");
      }
    }
}

void testPartialPhaseLock() {
  GroupPhase group;
  check(group.prepare(), "phase groups are ready");
  std::array<GroupLane, 3> lanes{};
  for (unsigned i = 0; i < lanes.size(); ++i) {
    lanes[i].id = {i + 1u, 1u};
    lanes[i].gate = 1.0;
    lanes[i].phaseBeforeCurrent = i;
    lanes[i].commonInputRate = lanes[i].ownRate = 0.01 * (i + 1u);
  }
  lanes[1].previousPower = 0.01;
  const std::array<GroupEdge, 2> edges = {{{0, 1, 0.8}, {1, 2, 0.5}}};
  std::array<GroupResult, 3> output{};
  check(group.apply(lanes, edges, output), "overlapping partials are grouped");
  check(output[0].rate == output[1].rate && output[0].joinOffset == 1.0 &&
            output[1].joinOffset == 0.0,
        "unresolved partials follow the audible phase");
  check(output[2].rate == lanes[2].ownRate && output[2].joinOffset == 0.0,
        "resolved partials keep their own rotation");
}

void testOverlappingModes() {
  ClusterMatrix gram{};
  gram[0][0] = gram[1][1] = 1.0;
  gram[0][1] = gram[1][0] = 0.99;
  GramSolve solver;
  solver.prepare(gram, 2u, true, 1000.0);
  const auto common = solver.solve({1.0, 1.0});
  const auto difference = solver.solve({1.0, -1.0});
  check(std::abs(common[0] + common[1] - 2.0 / 1.99) < 1e-10,
        "overlapping partials preserve the shared component");
  check(std::abs(difference[0]) < 0.1 && std::abs(difference[1]) < 0.1,
        "nearly coincident partials do not amplify small measurement differences");
  gram[0][1] = gram[1][0] = 0.6;
  solver.prepare(gram, 2u, false, 110.0);
  const auto bass = solver.solve({0.4, -0.4});
  check(std::abs(bass[0] - 1.0) < 1e-10 && std::abs(bass[1] + 1.0) < 1e-10,
        "distinct overlapping bass notes retain their difference component");
}

void testMaskedPartialFit() {
  std::array<FitLane, kNotePartials> lanes{};
  for (unsigned h = 1; h <= 4; ++h)
    static_cast<void>(lanes[h - 1u].observe(1.0, 2.0 * h * h, true));
  const auto fit = fitFrequencies(lanes, {}, {}, {}, 15u, 0.0);
  check(std::abs(fit.offsets[14] - 32.0) < 1e-8,
        "masked upper partials retain the fitted offset at the last measured harmonic");
}

void testModelRateFilter() {
  const ModelRateFilter filter;
  for (auto frequency = 0; frequency <= 24000; frequency += 50) {
    const auto omega = 2.0 * kPi * frequency / kCoreRate;
    const auto gain = filter.apply(0, [=](std::int64_t index) noexcept {
      return std::cos(omega * static_cast<double>(index));
    });
    if (frequency <= 4000)
      check(std::abs(gain - 1.0) < 1e-6, "S3 preserves the correction band");
    if (frequency >= 20000)
      check(std::abs(gain) < 1e-6, "S3 suppresses images of the correction band");
  }
}

void testHeldS3Boundary() {
  HeldS3Rows<4u> rows;
  constexpr CoreTick publication = 2u * kCoreHop + kS3PublicationLookahead;
  constexpr auto boundary = 2u * kCoreHop;
  const auto firstSideTap =
      ModelRateFilter{}.apply(0, [](std::int64_t i) { return i == 1 ? 1.0 : 0.0; });
  HeldS3Row held{};
  held[0] = {0.25F, -0.5F};
  rows.publish(2, publication - 1u, {}, held);
  const auto early = rows.correction(boundary - 1u, publication - 1u, 2u);
  const auto ready = rows.correction(boundary - 1u, publication, 2u);
  check(early.left == 0.0F && early.right == 0.0F, "held S3 hides early computations");
  check(ready.left == static_cast<float>(0.5 * firstSideTap) &&
            ready.right == static_cast<float>(-firstSideTap),
        "S3 uses the held continuation for the first tap past the row");
  OrdinaryS3Row ordinary{};
  ordinary[0] = {0.875F, -0.75F};
  rows.publish(3, publication + kCoreHop, ordinary, {});
  const auto later = rows.correction(boundary - 1u, publication + kCoreHop, 2u);
  check(later.left == ready.left && later.right == ready.right,
        "a later ordinary row preserves the earlier held S3 result");
}

void testRotationCap() {
  constexpr std::uint8_t midi = 107u;
  const auto equalFrequency = 440.0 * std::exp2((static_cast<double>(midi) - 69.0) / 12.0);
  const auto render = [&](double frequency) {
    constexpr CoreTick publication = 8000u;
    constexpr NoteId note = 1u;
    Core core;
    core.prepare(1u, 31415u, kOutputDelay, false);
    core.setBudget(Budget::Unlimited);
    const auto reference = 1200.0 * std::log2(frequency / equalFrequency);
    const NoteDecision decision{NoteKind::On, note, 0u,          midi,  reference, 4800.0,
                                0.0,          0.0,  publication, false, true,      14.0};
    float peak = 0.0F;
    const effetune::allocation_guard::Scope noAllocation;
    for (CoreTick tick = 0u; tick < kCoreRate / 2u; ++tick) {
      const auto sample = static_cast<float>(
          .25 * std::cos(2.0 * kPi * frequency * static_cast<double>(tick) / kCoreRate));
      core.pushInput({sample, sample});
      if (tick + 1u == publication)
        check(core.publish(decision), "the rotation cap fixture publishes its note");
      core.advance(tick + 1u);
      const auto correction = core.correction(static_cast<std::int64_t>(tick) - kOutputDelay);
      peak = std::max(peak, std::abs(correction.left));
    }
    return peak;
  };
  check(render(3980.0) > 1e-4F, "tracked partials below 4 kHz can be corrected");
  check(render(4020.0) == 0.0F, "tracked partials above 4 kHz leave the delayed dry signal");
}

template <typename Sink>
void advanceDetectorFrame(Detector &detector, NoteFrame &frame, Sink &sink,
                          float (*sample)(CoreTick) = nullptr) noexcept {
  constexpr CoreTick kFrameSamples = 960u;
  const auto end = frame.arrival + kFrameSamples;
  for (auto tick = frame.arrival + 1u; tick <= end; ++tick) {
    detector.pushSample(sample != nullptr ? sample(tick - 1u) : 0.0f);
    if (tick == end) {
      frame.arrival = tick;
      frame.observationSeconds = static_cast<float>(tick) / kCoreRate;
      detector.pushFrame(frame);
    }
    if (tick % DetectorSpectrum::kClockBlock == 0u)
      detector.publishAt(tick, sink);
  }
  ++frame.frameIndex;
}

void testTuningCapacity() {
  constexpr auto kTuningPitches = 64u;
  constexpr auto kCapacity = 262144u;
  constexpr auto kFillFrames = kCapacity / kTuningPitches + 6u;
  constexpr auto kNewPitch = 67u;
  Detector detector;
  if (!detector.prepare()) {
    check(false, "prepare detector tuning capacity fixture");
    return;
  }
  NoteFrame frame;
  double earlyReference = 0.0, lateReference = 0.0;
  bool publishedNewNote = false;
  bool preservedActiveNotes = true;
  auto sink = [&](const NoteDecision &decision) noexcept {
    preservedActiveNotes &= detector.healthy();
    if (decision.kind != NoteKind::On)
      return;
    if (earlyReference == 0.0 && decision.midi < kNewPitch + 21u)
      earlyReference = decision.referenceCents;
    if (decision.midi == kNewPitch + 21u) {
      publishedNewNote = true;
      lateReference = decision.referenceCents;
    }
  };
  const effetune::allocation_guard::Scope noAllocation;
  for (auto i = 0u; i < kFillFrames + 40u; ++i) {
    frame.activity.fill(0.0f);
    frame.cents.fill(0.0f);
    if (i < kFillFrames) {
      for (auto pitch = 0u; pitch < kTuningPitches; ++pitch) {
        frame.activity[pitch] = 0.85f;
        frame.cents[pitch] = 12.0f + static_cast<float>(i * kTuningPitches + pitch) / 1048576.0f;
      }
    } else if (i >= kFillFrames + 25u) {
      frame.activity[kNewPitch] = 0.85f;
      frame.cents[kNewPitch] = 44.0f;
    }
    advanceDetectorFrame(detector, frame, sink);
  }
  check(detector.healthy() && preservedActiveNotes && publishedNewNote,
        "a saturated tuning estimator keeps detecting and publishing notes");
  check(earlyReference > 12.0 && lateReference == earlyReference,
        "new notes inherit the last valid tuning after observation saturation");
}

void testOctaveSpanRetention() {
  constexpr auto kLowerPitch = 27u;
  constexpr auto kUpperPitch = kLowerPitch + 12u;
  constexpr auto kNewPitch = 46u;
  constexpr auto kFirstPulse = 20u;
  constexpr auto kPulses = 530u;
  constexpr auto kEndPulses = kFirstPulse + 4u * kPulses;
  Detector detector;
  if (!detector.prepare()) {
    check(false, "prepare detector octave retention fixture");
    return;
  }
  NoteFrame frame;
  unsigned lowerOnsets = 0u, upperOnsets = 0u, upperEnds = 0u;
  bool publishedNewNote = false;
  auto sink = [&](const NoteDecision &decision) noexcept {
    if (decision.midi == kLowerPitch + 21u)
      lowerOnsets += decision.kind == NoteKind::On;
    if (decision.midi == kUpperPitch + 21u) {
      upperOnsets += decision.kind == NoteKind::On;
      upperEnds += decision.kind == NoteKind::Off || decision.kind == NoteKind::EditOff;
    }
    publishedNewNote |= decision.midi == kNewPitch + 21u && decision.kind == NoteKind::On;
  };
  const effetune::allocation_guard::Scope noAllocation;
  for (auto i = 0u; i < kEndPulses + 20u; ++i) {
    frame.activity.fill(0.0f);
    frame.cents.fill(12.0f);
    frame.activity[kUpperPitch] = 0.85f;
    if (i >= kFirstPulse && i < kEndPulses && (i - kFirstPulse) % 4u < 2u)
      frame.activity[kLowerPitch] = 0.6f;
    if (i >= kEndPulses + 2u)
      frame.activity[kNewPitch] = 0.85f;
    advanceDetectorFrame(detector, frame, sink);
  }
  check(detector.healthy() && lowerOnsets == kPulses && publishedNewNote,
        "old lower fragments do not exhaust the note pool during an unrelated upper sustain");
  check(upperOnsets == 1u && upperEnds == 0u,
        "pruning unrelated lower fragments preserves the already published upper sustain");
}

constexpr double kHeldNoteSeconds = 37.0;
constexpr double kFollowingNoteStart = kHeldNoteSeconds + 0.4;

float repeatedReattackSample(CoreTick tick) noexcept {
  const auto time = static_cast<double>(tick) / kCoreRate;
  if (time >= kHeldNoteSeconds && time < kFollowingNoteStart)
    return 0.0f;
  const auto rate = time < kHeldNoteSeconds ? 329.6275569128699 : 440.0;
  const auto phase = 2.0 * kPi * time * rate;
  const auto amplitude =
      time < kHeldNoteSeconds ? 0.036 + 0.314 * std::exp(-std::fmod(time, 0.25) / 0.018) : 0.18;
  return static_cast<float>(
      amplitude * (std::sin(phase) + 0.24 * std::sin(2.0 * phase) + 0.08 * std::sin(3.0 * phase)));
}

void testRepeatReattackCapacity() {
  constexpr auto kHeldMidi = 64u;
  constexpr auto kFollowingMidi = 69u;
  Detector detector;
  if (!detector.prepare()) {
    check(false, "prepare detector repeated reattack fixture");
    return;
  }
  NoteFrame frame;
  NoteId lastHeldId = 0u;
  unsigned splits = 0u;
  bool linkedSplits = true;
  bool publishedFollowing = false;
  auto sink = [&](const NoteDecision &event) noexcept {
    if (event.midi == kHeldMidi && event.kind == NoteKind::Split) {
      linkedSplits &= lastHeldId != 0u && event.parentId == lastHeldId;
      lastHeldId = event.noteId;
      ++splits;
    } else if (event.midi == kHeldMidi && event.kind == NoteKind::On) {
      lastHeldId = event.noteId;
    } else if (event.midi == kFollowingMidi && event.kind == NoteKind::On) {
      publishedFollowing = true;
    }
  };
  const effetune::allocation_guard::Scope noAllocation;
  while (frame.arrival < static_cast<CoreTick>((kFollowingNoteStart + 2.0) * kCoreRate)) {
    const auto time = static_cast<double>(frame.arrival) / kCoreRate;
    frame.activity.fill(0.0f);
    frame.cents.fill(12.0f);
    if (time < kHeldNoteSeconds)
      frame.activity[kHeldMidi - 21u] = 0.85f;
    else if (time >= kFollowingNoteStart)
      frame.activity[kFollowingMidi - 21u] = 0.85f;
    advanceDetectorFrame(detector, frame, sink, repeatedReattackSample);
  }
  check(splits > 128u && linkedSplits,
        "reclaimed reattack fragments preserve more than 128 atomic split identities");
  check(detector.healthy() && publishedFollowing,
        "repeated reattacks preserve detection of the following note");
}

constexpr std::array<double, 3> kTriad = {261.6255653005986, 329.6275569128699, 391.9954359817493};

Channel triad(std::uint32_t rate, const std::array<double, 3> &notes = kTriad) {
  Channel result(2u * rate);
  for (auto i = rate / 10u; i < 8u * rate / 5u; ++i) {
    const auto time = static_cast<double>(i) / rate - 0.1;
    const auto gate = std::clamp(time * 40.0, 0.0, 1.0);
    double sample = 0.0;
    for (const auto freq : notes)
      for (auto harmonic = 1u; harmonic <= 6u; ++harmonic)
        sample += 0.11 * gate * std::sin(2.0 * kPi * freq * harmonic * time) / harmonic;
    result[i] = static_cast<float>(sample);
  }
  return result;
}

double measuredPitch(const Channel &audio, std::uint32_t latency, double around) noexcept {
  // Scan the settled region so that onset, release and analysis latency do not bias it.
  const auto begin = latency + 24000u;
  constexpr auto length = 48000u;
  double bestFreq = around, bestPower = -1.0;
  for (auto bin = -200; bin <= 200; ++bin) {
    const auto frequency = around + 0.02 * bin;
    const auto step = std::polar(1.0, -2.0 * kPi * frequency / 48000.0);
    std::complex<double> phase{1.0, 0.0}, correlation{};
    for (auto i = 0u; i < length; ++i) {
      correlation += static_cast<double>(audio[begin + i]) * phase;
      phase *= step;
    }
    const auto power = std::norm(correlation);
    if (power > bestPower) {
      bestPower = power;
      bestFreq = frequency;
    }
  }
  return bestFreq;
}

void testLatencyAndBypass() {
  for (const auto rate : {48000u, 96000u}) {
    Host zeroTuning(rate);
    const auto latency = zeroTuning.latency();
    check(latency == (rate == 48000u ? 5963u : 11956u),
          "reported delay includes note-history preparation, presentation and the rate bridge");
    Channel input(latency + 2048u);
    input[0] = 1.0F;
    input[1] = -0.0F;
    input[2] = std::numeric_limits<float>::max();
    for (auto i = 16u; i < 1024u; ++i)
      input[i] = (i % 32u < 16u) ? .2F : -.2F;
    std::uint32_t random = 0xb5a2351du;
    for (auto i = 1024u; i < 2048u; ++i) {
      random = random * 1664525u + 1013904223u;
      input[i] = (static_cast<float>(random >> 8u) / 16777216.0F - .5F) * .05F;
    }
    zeroTuning.controls(Budget::Normal, true);
    check(exact(zeroTuning.render({input})[0], delayed(input, latency)),
          "zero tuning leaves the impulse, square wave, noise and extremes exactly delayed");
    Host zeroBudget(rate);
    zeroBudget.controls(Budget::Zero);
    const auto chord = triad(rate);
    check(exact(zeroBudget.render({chord})[0], delayed(chord, latency)),
          "budget zero leaves detected notes exactly delayed");
  }
}

void testPartialCancellation() {
  // The sixth harmonic of E4 is far enough from its target to measure both
  // independently in a one-second Hann window.
  for (const auto rate : {48000u, 96000u}) {
    Host host(rate);
    host.tuning(0, 0);
    Channel input(2u * rate);
    for (auto i = rate / 10u; i < input.size(); ++i) {
      const auto phase = 2.0 * kPi * kTriad[1] * (i - rate / 10u) / rate;
      for (int h = 1; h <= 6; ++h)
        input[i] += static_cast<float>(0.3 * std::sin(h * phase) / h);
    }
    const auto output = host.render({input})[0];
    const auto begin = host.latency() + rate / 2u;
    const auto amplitude = [&](double frequency) {
      std::complex<double> sum{};
      for (auto i = 0u; i < rate; ++i) {
        const auto phase = 2.0 * kPi * i / rate;
        const auto sample = output[begin + i];
        sum += sample * (1.0 - std::cos(phase)) * std::polar(1.0, frequency * phase);
      }
      return 2.0 * std::abs(sum) / rate;
    };
    check(amplitude(6.0 * kTriad[1]) < 0.05 * 1e-4, "original sixth harmonic falls below -80 dB");
    check(std::abs(amplitude(6.0 * kTriad[0] * 1.25) - 0.05) < 0.00005,
          "retuned sixth harmonic retains its level");
  }
}

void testShortOpeningNote() {
  // The tuning estimate must be ready while a short opening note is still sounding.
  constexpr auto rate = 96000u;
  for (const auto &[frequency, length] :
       {std::pair{kTriad[1] * 0.5, rate * 3u / 10u}, std::pair{kTriad[1], rate / 4u}}) {
    Host host(rate);
    host.tuning(0, 0);
    const auto delay = host.latency();
    Channel input(length + delay);
    for (auto i = 0u; i < length; ++i) {
      const auto fade = std::min(1.0, (length - i) / (0.005 * rate));
      input[i] = static_cast<float>(0.16 * fade * std::sin(2.0 * kPi * frequency * i / rate));
    }
    const auto output = host.render({input})[0];
    float peak = 0.0f;
    for (auto i = 0u; i < length; ++i)
      peak = std::max(peak, std::abs(output[delay + i] - input[i]));
    check(peak > 0.0002f, "short opening thirds receive a correction before note-off");
  }
}

void testStreamingAndCorrection() {
  const auto input = triad(48000u);
  Host full(48000u);
  full.controls(Budget::Unlimited);
  const auto mono = full.render({input})[0];
  const auto latency = full.latency();
  check(!exact(mono, delayed(input, latency)), "the real recognizer and model correct a triad");
  check(std::all_of(mono.begin(), mono.end(), [](float sample) { return std::isfinite(sample); }),
        "the corrected triad remains finite");

  Host smallBlock(48000u);
  smallBlock.controls(Budget::Unlimited);
  check(exact(smallBlock.render({input}, 37u)[0], mono), "37 and 128 sample blocks agree exactly");
  Host stereo(48000u);
  stereo.controls(Budget::Unlimited);
  const auto duplicate = stereo.render({input, input});
  check(exact(duplicate[0], mono) && exact(duplicate[1], mono), "equal stereo equals mono");
  Host isolated(48000u);
  isolated.controls(Budget::Unlimited);
  const Channel silent(input.size());
  check(exact(isolated.render({input, silent})[1], silent), "no correction leaks across channels");

  for (const std::size_t cut : {11713u, 49013u}) {
    auto replaced = input;
    std::fill(replaced.begin() + cut, replaced.end(), 0.0F);
    Host prefix(48000u);
    prefix.controls(Budget::Unlimited);
    const auto changed = prefix.render({replaced})[0];
    double worst = 0.0;
    for (std::size_t i = 0u; i < cut; ++i)
      worst = std::max(worst, std::abs(static_cast<double>(changed[i]) - mono[i]));
    check(worst <= 1e-7, "editing a suffix does not alter the causal output prefix");
  }

  const auto root = measuredPitch(mono, latency, kTriad[0]);
  const auto third = measuredPitch(mono, latency, kTriad[1]);
  const auto fifth = measuredPitch(mono, latency, kTriad[2]);
  check(std::abs(1200.0 * std::log2((third / root) / 1.25)) <= 1.37,
        "the major third moves at least 90 percent of the way to 5:4");
  check(std::abs(1200.0 * std::log2((fifth / root) / 1.5)) <= .20,
        "the fifth moves at least 90 percent of the way to 3:2");
}

void testAutomaticTuning() {
  constexpr std::array<double, 3> dMajor = {293.664768, 369.994423, 440.0};
  const auto input = triad(48000u, dMajor);
  Host host(48000u);
  const auto output = host.render({input}, 37u)[0];
  const auto latency = host.latency();
  check(std::equal(input.begin(), input.begin() + 12000, output.begin() + latency),
        "Auto preserves the original pitches while waiting for the key");
  const auto third = measuredPitch(output, latency, dMajor[1]);
  check(std::abs(1200.0 * std::log2(third / (dMajor[0] * 1.25))) < 1.37,
        "The default Auto mode tunes the third to the detected D major");
}

void testOverlappingNotesDoNotChirp() {
  // A sustained E overlaps three ascending fifths. Their shared partials join with different
  // accumulated phases, while the highest input partial stays below 3.6 kHz.
  struct Voice {
    int midi;
    double start, end, level, phase;
  };
  const std::array<Voice, 7> voices{{
      {64, .15, 2.65, .16, 0.0},
      {60, .20, 1.12, .13, 45.0},
      {67, .20, 1.12, .13, 50.25},
      {61, .94, 1.88, .13, 45.75},
      {68, .94, 1.88, .13, 51.0},
      {62, 1.71, 2.65, .13, 46.5},
      {69, 1.71, 2.65, .13, 51.75},
  }};
  Channel input(12u * kCoreRate / 5u);
  for (const auto &voice : voices) {
    const auto frequency = 440.0 * std::exp2((voice.midi - 69) / 12.0);
    for (std::size_t i = 0; i < input.size(); ++i) {
      const auto t = static_cast<double>(i) / kCoreRate;
      if (t <= voice.start || t >= voice.end)
        continue;
      const auto ramp = std::min({(t - voice.start) / .025, (voice.end - t) / .025, 1.0});
      const auto gate = std::sin(.5 * kPi * ramp);
      const auto phase = 2.0 * kPi * frequency * t + voice.phase;
      double tone = 0.0;
      for (auto h = 1; h <= 8; ++h)
        tone += std::sin(h * phase) / std::pow(h, 1.4);
      input[i] += static_cast<float>(voice.level * gate * gate * tone);
    }
  }

  Host host(kCoreRate);
  host.tuning(0, 0);
  const auto output = host.render({input})[0];
  const auto latency = host.latency();
  // A multi-turn join produces a short 8.5 kHz tone. Measure each 2 ms interval independently.
  std::array<std::complex<double>, kCoreHop> band{};
  for (std::size_t i = 0; i < band.size(); ++i) {
    const auto window = .5 - .5 * std::cos(2.0 * kPi * i / (kCoreHop - 1u));
    band[i] = std::polar(4.0 * window / kCoreHop, -2.0 * kPi * 8500.0 * i / kCoreRate);
  }
  double peak = 0.0;
  for (std::size_t start = 0; start + latency + kCoreHop <= output.size(); start += kCoreHop) {
    std::complex<double> component{};
    for (std::size_t i = 0; i < band.size(); ++i)
      component += band[i] * static_cast<double>(output[start + latency + i] - input[start + i]);
    peak = std::max(peak, std::abs(component));
  }
  check(peak < .001, "joining overlapping partials does not create a high-frequency burst");
}

void test96kStreaming() {
  const auto input = triad(96000u);
  Host stereo(96000u);
  stereo.controls(Budget::Unlimited);
  const auto result = stereo.render({input, input});
  check(exact(result[0], result[1]), "identical stereo survives the rate bridge exactly");
  check(!exact(result[0], delayed(input, stereo.latency())), "96 kHz output includes correction");
  Host smallBlock(96000u);
  smallBlock.controls(Budget::Unlimited);
  check(exact(smallBlock.render({input}, 37u)[0], result[0]),
        "the 96 kHz bridge is independent of channels and outer block size");
}

void testShortSplitRelease() {
  Core core;
  core.prepare(1u, 31415u, kOutputDelay, false);
  std::array<double, 12> cents{};
  cents[7] = 12.0;
  check(core.setTheta(cents, 0u), "the short split fixture sets its tuning");
  // The split is already over when it arrives, so the child is never admitted.
  constexpr CoreTick publication = 28800u;
  double before = 0.0, after = 0.0;
  for (CoreTick tick = 1u; tick <= kCoreRate; ++tick) {
    core.pushInput(
        {static_cast<float>(0.2 * std::sin(2.0 * kPi * 196.0 * tick / kCoreRate)), 0.0F});
    if (tick == 4800u)
      check(core.publish({NoteKind::On, 1u, 0u, 55u, 0.0, 960.0, 0.0, 0.0, tick}),
            "the original note is queued");
    if (tick == publication) {
      check(core.publish({NoteKind::Split, 2u, 1u, 55u, 0.0, 22000.0, 0.0, 22000.0, tick}),
            "the late split is queued");
      check(core.publish({NoteKind::Off, 2u, 0u, 55u, 0.0, 22000.0, 22560.0, 0.0, tick}),
            "the child ends in the same batch");
    }
    core.advance(tick);
    const auto sample = core.correction(static_cast<std::int64_t>(tick) - kOutputDelay).left;
    if (tick < publication)
      before += sample * sample;
    if (tick > 40000u)
      after += sample * sample;
  }
  check(before > 0.1 && after == 0.0,
        "a rejected and ended split releases the original correction");
}

void testPrewarm() {
  const auto input = triad(kCoreRate);
  const auto render = [&](bool prewarm) {
    Core core;
    core.prepare(2u, 31415u, kOutputDelay, prewarm);
    check(core.setTheta(temperamentRows()[0], 0u), "the prewarm fixture sets its tuning");
    constexpr std::array<NoteDecision, 7> events{{
        {NoteKind::On, 1u, 0u, 60u, 0.0, 4800.0, 0.0, 0.0, 8620u},
        {NoteKind::On, 2u, 0u, 64u, 0.0, 4800.0, 0.0, 0.0, 8620u},
        {NoteKind::On, 3u, 0u, 67u, 0.0, 4800.0, 0.0, 0.0, 8620u},
        {NoteKind::Split, 4u, 2u, 64u, 3.0, 24048.0, 0.0, 24024.0, 27686u},
        {NoteKind::Off, 1u, 0u, 60u, 0.0, 0.0, 76903.0, 0.0, 81011u},
        {NoteKind::Off, 3u, 0u, 67u, 0.0, 0.0, 76903.0, 0.0, 81011u},
        {NoteKind::Off, 4u, 0u, 64u, 3.0, 0.0, 76903.0, 0.0, 81011u},
    }};
    Audio output(2u, Channel(input.size()));
    std::size_t next = 0u;
    const effetune::allocation_guard::Scope noAllocation;
    for (std::size_t i = 0u; i < input.size(); ++i) {
      const auto inputEnd = static_cast<CoreTick>(i) + 1u;
      core.pushInput({input[i], 0.67F * input[i]});
      while (next < events.size() && events[next].publishTick == inputEnd)
        check(core.publish(events[next++]), "the prewarm fixture publishes its decision");
      core.advance(inputEnd);
      const auto correction = core.correction(static_cast<std::int64_t>(i) - kOutputDelay);
      output[0][i] = correction.left;
      output[1][i] = correction.right;
    }
    return output;
  };
  const auto cold = render(false);
  const auto warm = render(true);
  check(std::any_of(warm[0].begin(), warm[0].end(), [](float sample) { return sample != 0.0F; }),
        "the prewarm fixture exercises nonzero correction");
  check(exact(cold[0], warm[0]) && exact(cold[1], warm[1]),
        "prewarm produces exactly the same correction in both channels");
}
} // namespace

int main() {
  testTables();
  testPartialPhaseLock();
  testOverlappingModes();
  testMaskedPartialFit();
  testModelRateFilter();
  testHeldS3Boundary();
  testRotationCap();
  testTuningCapacity();
  testOctaveSpanRetention();
  testRepeatReattackCapacity();
  testLatencyAndBypass();
  testPartialCancellation();
  testShortOpeningNote();
  testStreamingAndCorrection();
  testAutomaticTuning();
  testOverlappingNotesDoNotChirp();
  test96kStreaming();
  testShortSplitRelease();
  testPrewarm();
  return failures == 0 ? 0 : 1;
}
