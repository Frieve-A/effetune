#include "effetune/kernel.h"
#include "../../analyzer/note_spectrogram/spectral_analysis.h"
#include "../key_status.h"
#include "JustIntonationPluginParams.h"
#include "binary_io.h"
#include "detector.h"
#include "effetune/dsp/smoothing.h"
#include "just_intonation_core.h"
#include "nothrow_storage.h"
#include "temperament.h"
#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <memory>
#include <utility>
#include <vector>

namespace effetune::plugins::modulation::just_intonation {
namespace {
constexpr auto kAnalyzerFrames = 128u;
constexpr auto kAnalyzerPublicationHz = 60u;
constexpr auto kBridgeTaps = 31u;
constexpr auto kBridgeLatency = kBridgeTaps - 1u;
constexpr auto kBridgeCenter = kBridgeLatency / 2u;
constexpr auto kAnalysisRecordBytes = 2132u;

std::uint32_t readU32(const std::uint8_t *data) noexcept {
  return static_cast<std::uint32_t>(data[0]) | (static_cast<std::uint32_t>(data[1]) << 8u) |
         (static_cast<std::uint32_t>(data[2]) << 16u) |
         (static_cast<std::uint32_t>(data[3]) << 24u);
}

float readF32(const std::uint8_t *data) noexcept { return std::bit_cast<float>(readU32(data)); }

std::uint64_t readU64(const std::uint8_t *data) noexcept {
  return readU32(data) | (static_cast<std::uint64_t>(readU32(data + 4u)) << 32u);
}

void writeU64(std::uint8_t *data, std::uint64_t value) noexcept {
  binary_io::writeU32(data, static_cast<std::uint32_t>(value));
  binary_io::writeU32(data + 4u, static_cast<std::uint32_t>(value >> 32u));
}

CoreInput audioForAnalysis(CoreInput input) noexcept {
  if (!std::isfinite(input.left))
    input.left = 0.0F;
  if (!std::isfinite(input.right))
    input.right = 0.0F;
  return input;
}

class RateBridge final {
public:
  void reset() noexcept {
    input_.fill({});
    output_.fill({});
    position_ = 0u;
  }

  bool down(CoreInput input, CoreTick hostSample, CoreInput &sample) noexcept {
    input_[position_] = input;
    if (hostSample < kBridgeCenter || (hostSample - kBridgeCenter) % 2u != 0u)
      return false;
    sample = convolve(input_, downTaps_, 0u, 1u);
    return true;
  }

  CoreInput up(CoreInput correction, CoreTick hostSample, bool hasSample) noexcept {
    output_[position_] = hasSample ? correction : CoreInput{};
    auto result = convolve(output_, upTaps_,
                           static_cast<std::uint32_t>((hostSample - kBridgeCenter) & 1u), 2u);
    result.left *= 2.0F;
    result.right *= 2.0F;
    position_ = (position_ + 1u) % kBridgeTaps;
    return result;
  }

private:
  CoreInput convolve(const std::array<CoreInput, kBridgeTaps> &ring,
                     const std::array<float, kBridgeTaps> &taps, std::uint32_t first,
                     std::uint32_t step) const noexcept {
    CoreInput result{};
    for (auto tap = first; tap < kBridgeTaps; tap += step) {
      const auto &sample = ring[(position_ + kBridgeTaps - tap) % kBridgeTaps];
      result.left += taps[tap] * sample.left;
      result.right += taps[tap] * sample.right;
    }
    return result;
  }

  // Only the correction traverses both filters. Fit the reciprocal of the downsampler
  // so subtraction cancels the original partials. Symmetric minimax FIR, unit DC,
  // 10 Hz grid: 0-4.3 kHz (1), above 4.3-8 kHz (0.0005), 24-48 kHz stop (0.15).
  static constexpr std::array<float, kBridgeTaps> upTaps_ = {
      4.553169128485e-04F,  1.713738078251e-03F,  2.476251916960e-03F,  -5.016987561248e-04F,
      -8.226693607867e-03F, -1.384526770562e-02F, -5.596127826720e-03F, 1.779774948955e-02F,
      3.492468222976e-02F,  1.609466038644e-02F,  -3.816390782595e-02F, -7.560598850250e-02F,
      -2.710972540081e-02F, 1.210249736905e-01F,  2.912481427193e-01F,  3.666278123856e-01F,
      2.912481427193e-01F,  1.210249736905e-01F,  -2.710972540081e-02F, -7.560598850250e-02F,
      -3.816390782595e-02F, 1.609466038644e-02F,  3.492468222976e-02F,  1.779774948955e-02F,
      -5.596127826720e-03F, -1.384526770562e-02F, -8.226693607867e-03F, -5.016987561248e-04F,
      2.476251916960e-03F,  1.713738078251e-03F,  4.553169128485e-04F};
  // Remez, 96 kHz, 0 to 8 kHz passband and 20 to 48 kHz stopband (weights 1:100),
  // normalized for unity DC gain. The symmetric FIR adds 15 host samples each way.
  static constexpr std::array<float, kBridgeTaps> downTaps_ = {
      -0.00031684980675F, -0.0010996690076F, -0.0018520420688F, -0.0010603853356F,
      0.0027822733693F,   0.0088643251581F,  0.012417435546F,   0.0066155042076F,
      -0.011300898402F,   -0.033458541456F,  -0.040926036154F,  -0.013203682747F,
      0.056446413834F,    0.15071005512F,    0.23273761925F,    0.265288957F,
      0.23273761925F,     0.15071005512F,    0.056446413834F,   -0.013203682747F,
      -0.040926036154F,   -0.033458541456F,  -0.011300898402F,  0.0066155042076F,
      0.012417435546F,    0.0088643251581F,  0.0027822733693F,  -0.0010603853356F,
      -0.0018520420688F,  -0.0010996690076F, -0.00031684980675F};
  std::array<CoreInput, kBridgeTaps> input_{}, output_{};
  std::uint32_t position_ = 0u;
};

struct ThetaRow {
  CoreTick tick = 0u;
  std::array<double, 12> cents{};
};

// A private standalone-instance asset supplies deterministic test inputs using
// the same release WASM as playback. Nothing is staged by the application UI.
constexpr auto kValidationAsset = 0u;
constexpr auto kValidationFormat = 0x4a495631u;
constexpr auto kValidationHeaderBytes = 16u;
constexpr auto kThetaRowBytes = 104u;
constexpr auto kValidationAssetLimit = 16u * 1024u * 1024u;
constexpr auto kNoteRecordTelemetry = 0x4a01u;
constexpr auto kCoreTraceTelemetry = 0x4a02u;
constexpr auto kNoteDecisionTelemetry = 0x4a03u;
constexpr auto kBudgetTelemetry = 0x4a04u;
constexpr auto kDecisionTraceCapacity = 4096u;

struct DecisionTrace {
  NoteDecision decision;
  bool accepted;
};

struct ValidationData {
  NothrowStorage<ThetaRow> theta;
  NothrowStorage<NoteFrame> records;
  NothrowStorage<DecisionTrace> decisions;
  std::uint32_t decisionCount = 0u;
  Budget budget = Budget::Normal;
  bool trace = false;
  bool decisionDropped = false;

  void swap(ValidationData &other) noexcept {
    theta.swap(other.theta);
    records.swap(other.records);
    decisions.swap(other.decisions);
    std::swap(decisionCount, other.decisionCount);
    std::swap(budget, other.budget);
    std::swap(trace, other.trace);
    std::swap(decisionDropped, other.decisionDropped);
  }
};

NoteFrame noteFrame(const std::uint8_t *activity, const std::uint8_t *cents, float time,
                    std::uint32_t index, CoreTick arrival) noexcept {
  NoteFrame result{};
  result.frameIndex = index;
  result.arrival = arrival;
  result.observationSeconds = time;
  for (auto pitch = 0u; pitch < result.activity.size(); ++pitch) {
    float maximum = 0.0F;
    for (auto fine = 0u; fine < 5u; ++fine)
      maximum = std::max(maximum, readF32(activity + (pitch * 5u + fine) * 4u));
    result.activity[pitch] = maximum;
    result.cents[pitch] = readF32(cents + pitch * 4u);
  }
  return result;
}
} // namespace

class JustIntonationKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::JustIntonationPluginParams)

  struct DelayedSample {
    CoreInput input;
    float mix;
  };

  struct State {
    analyzer::RetuneSpectralAnalysis analysis;
    Detector detector;
    Core core;
    RateBridge bridge;
    std::array<CentRow, 2> temperament = temperamentRows();
    std::vector<DelayedSample> dry;
    dsp::LinearSmoother mix;
    NothrowStorage<std::uint8_t> staging;
    ValidationData validation;
    std::array<float, kAnalyzerFrames> mono{};
    std::array<std::uint8_t, kAnalysisRecordBytes> analyzerTrace{};
    NoteFrame pendingNote{};
    bool pending = false;
    bool analysisTraceReady = false;
    bool parameterSync = true;
    bool automatic = false;
    bool validationActive = false;
    CoreTick hostTick = 0u, coreTick = 0u;
    std::uint32_t monoCount = 0u, analysisFrames = 0u, dryIndex = 0u, channels = 0u;
    std::size_t thetaIndex = 0u, recordIndex = 0u;
  };

public:
  JustIntonationKernel() { params_.mode = 2.0F; } // Auto

  void setInstanceSalt(std::uint32_t salt) noexcept override { salt_ = salt; }

  void prepare(const PrepareInfo &info) override {
    state_.reset();
    rate_ = 0u;
    if (info.sampleRate != 48000.0F && info.sampleRate != 96000.0F)
      return;
    rate_ = static_cast<std::uint32_t>(info.sampleRate);
    state_ = std::make_unique<State>();
    auto &s = *state_;
    s.analysis.prepare({info.sampleRate, 1u, kAnalyzerFrames});
    if (!s.analysis.ready() || !s.detector.prepare()) {
      state_.reset();
      return;
    }
    s.core.prepare(std::min(info.maxChannels, 2u), salt_);
    s.dry.resize(latencySamples());
    reset();
  }

  bool preparedSuccessfully() const noexcept override { return state_ != nullptr; }

  std::uint32_t latencySamples() const noexcept override {
    return rate_ == 96000u ? 2u * kOutputDelay + kBridgeLatency : kOutputDelay;
  }

  void reset() noexcept override {
    if (!state_)
      return;
    auto &s = *state_;
    s.analysis.reset(1u);
    s.detector.reset();
    s.core.reset();
    s.core.setBudget(s.validation.budget);
    s.core.setTraceEnabled(s.validation.trace);
    s.bridge.reset();
    std::fill(s.dry.begin(), s.dry.end(), DelayedSample{});
    s.mix.reset(1.0);
    s.hostTick = s.coreTick = 0u;
    s.monoCount = s.analysisFrames = s.dryIndex = s.channels = 0u;
    s.thetaIndex = s.recordIndex = 0u;
    s.pending = s.analysisTraceReady = false;
    s.validation.decisionCount = 0u;
    s.validation.decisionDropped = false;
    s.parameterSync = true;
    s.automatic = false;
  }

  void streamBoundary() noexcept override {
    if (state_ && state_->automatic) {
      state_->analysis.restartChordKey();
      state_->mix.reset();
      state_->parameterSync = true;
    }
  }

  void process(float *audio, std::uint32_t channels, std::uint32_t frames,
               const ProcessInfo &) noexcept override {
    if (!state_ || channels == 0u || channels > 2u)
      return;
    auto &s = *state_;
    if (s.channels != 0u && channels != s.channels)
      reset();
    s.channels = channels;
    if ((paramsDirty() || s.parameterSync) && s.validation.theta.size() == 0u)
      synchronizeTuning();
    for (auto i = 0u; i < frames; ++i) {
      const CoreInput input{audio[i], audio[channels == 2u ? frames + i : i]};
      const auto analysis = audioForAnalysis(input);
      const auto dry = s.dry[s.dryIndex];
      // A zero shift stops further phase rotation but retains the phase of held notes.
      // Delay the mix with the dry samples so a track boundary cuts only the new track's
      // correction.
      s.dry[s.dryIndex] = {input, static_cast<float>(s.mix.next())};
      s.dryIndex = (s.dryIndex + 1u) % static_cast<std::uint32_t>(s.dry.size());
      if (s.validation.records.size() == 0u)
        analyze(analysis);
      CoreInput correction{};
      if (rate_ == 96000u) {
        CoreInput downsampled{};
        const auto ready = s.bridge.down(analysis, s.hostTick, downsampled);
        correction = s.bridge.up(ready ? advance(downsampled) : CoreInput{}, s.hostTick, ready);
      } else {
        correction = advance(analysis);
      }
      audio[i] = withCorrection(dry.input.left, dry.mix * correction.left);
      if (channels == 2u)
        audio[frames + i] = withCorrection(dry.input.right, dry.mix * correction.right);
      ++s.hostTick;
    }
  }

  static std::uint32_t assetCapacityForSlot(std::uint32_t slot) noexcept {
    return slot == kValidationAsset ? kValidationAssetLimit : 0u;
  }

  std::uint32_t assetCapacity(std::uint32_t slot) const noexcept override {
    return assetCapacityForSlot(slot);
  }

  std::uint8_t *beginAsset(std::uint32_t slot, const AssetBeginInfo &info) noexcept override {
    if (!state_ || state_->hostTick != 0u || slot != kValidationAsset ||
        info.byteSize < kValidationHeaderBytes || info.byteSize > kValidationAssetLimit)
      return nullptr;
    auto &s = *state_;
    if (info.byteSize == s.staging.size())
      return s.staging.data();
    NothrowStorage<std::uint8_t> staging;
    if (!staging.allocate(info.byteSize))
      return nullptr;
    const auto copied = std::min(s.staging.size(), staging.size());
    if (copied != 0u)
      std::copy_n(s.staging.data(), copied, staging.data());
    std::fill(staging.data() + copied, staging.data() + staging.size(), std::uint8_t{});
    s.staging.swap(staging);
    return s.staging.data();
  }

  et_status commitAsset(std::uint32_t slot, std::uint32_t bytes,
                        std::uint32_t format) noexcept override {
    if (!state_ || state_->hostTick != 0u || slot != kValidationAsset ||
        format != kValidationFormat || bytes != state_->staging.size() ||
        bytes < kValidationHeaderBytes)
      return ET_ERR_ARGS;
    ValidationData data;
    const auto status = decodeValidation(data);
    if (status != ET_OK)
      return status;
    state_->validation.swap(data);
    state_->staging.release();
    state_->validationActive = true;
    reset();
    return ET_OK;
  }

  void clearAsset(std::uint32_t slot) noexcept override {
    if (!state_ || state_->hostTick != 0u || slot != kValidationAsset)
      return;
    state_->staging.release();
    ValidationData empty;
    state_->validation.swap(empty);
    state_->validationActive = false;
    reset();
  }

  std::uint32_t assetState(std::uint32_t slot) const noexcept override {
    if (!state_ || slot != kValidationAsset)
      return ET_ASSET_STATE_NONE;
    if (state_->staging.size() != 0u)
      return ET_ASSET_STATE_STAGED;
    return state_->validationActive ? ET_ASSET_STATE_ACTIVE : ET_ASSET_STATE_NONE;
  }

  void writeTelemetry(TelemetryWriter &writer) noexcept override {
    if (!state_)
      return;
    auto &s = *state_;
    if (!s.validation.trace) {
      writeKeyStatus(writer, rate_, latencySamples(), s.automatic ? s.analysis.currentKey() : 255u);
      return;
    }
    if (s.analysisTraceReady &&
        writer.write(kNoteRecordTelemetry, 1u, s.analyzerTrace.data(), kAnalysisRecordBytes))
      s.analysisTraceReady = false;
    for (std::uint32_t i = 0u; i < s.validation.decisionCount; ++i) {
      const auto &entry = s.validation.decisions.data()[i];
      const auto &note = entry.decision;
      std::array<std::uint8_t, 56> payload{};
      payload[0] = static_cast<std::uint8_t>(note.kind);
      payload[1] = note.midi;
      payload[2] = static_cast<std::uint8_t>(note.splitBoundary);
      payload[3] = static_cast<std::uint8_t>(entry.accepted);
      binary_io::writeU32(payload.data() + 4u, note.noteId);
      binary_io::writeU32(payload.data() + 8u, note.parentId);
      writeU64(payload.data() + 16u, note.publishTick);
      writeU64(payload.data() + 24u, std::bit_cast<std::uint64_t>(note.start));
      writeU64(payload.data() + 32u, std::bit_cast<std::uint64_t>(note.end));
      writeU64(payload.data() + 40u, std::bit_cast<std::uint64_t>(note.parentEnd));
      writeU64(payload.data() + 48u, std::bit_cast<std::uint64_t>(note.referenceCents));
      if (!writer.write(kNoteDecisionTelemetry, 1u, payload.data(),
                        static_cast<std::uint16_t>(payload.size()),
                        s.validation.decisionDropped ? kTelemetryFlagDropped : 0u))
        break;
      s.validation.decisionDropped = false;
    }
    s.validation.decisionCount = 0u;
    std::array<TraceRecord, 1> record{};
    while (s.core.readTrace(record) != 0u) {
      std::array<std::uint8_t, 100> payload{};
      payload[0] = static_cast<std::uint8_t>(record[0].kind);
      payload[1] = record[0].memberCount;
      writeU64(payload.data() + 4u, record[0].inputTick);
      writeU64(payload.data() + 12u, record[0].firstOutputTick);
      binary_io::writeU32(payload.data() + 20u, record[0].noteId);
      binary_io::writeU32(payload.data() + 24u, record[0].parentId);
      for (auto j = 0u; j < record[0].members.size(); ++j) {
        binary_io::writeU32(payload.data() + 28u + j * 8u, record[0].members[j].noteId);
        binary_io::writeU16(payload.data() + 32u + j * 8u, record[0].members[j].harmonic);
      }
      if (!writer.write(kCoreTraceTelemetry, 1u, payload.data(),
                        static_cast<std::uint16_t>(payload.size())))
        break;
    }
    const auto budget = s.core.budgetStatistics();
    std::array<std::uint8_t, 32> payload{};
    writeU64(payload.data(), budget.frames);
    writeU64(payload.data() + 8u, budget.minimumFrames);
    writeU64(payload.data() + 16u, budget.droppedLanes);
    writeU64(payload.data() + 24u, budget.missedScouts);
    (void)writer.write(kBudgetTelemetry, 1u, payload.data(),
                       static_cast<std::uint16_t>(payload.size()));
  }

private:
  static float withCorrection(float dry, float correction) noexcept {
    if (correction == 0.0F || !std::isfinite(correction))
      return dry;
    const auto sum = dry + correction;
    return std::isfinite(sum) ? sum : dry;
  }

  void synchronizeTuning() noexcept {
    auto &s = *state_;
    const auto bounded = [](float value, float maximum) {
      return std::isfinite(value)
                 ? static_cast<std::uint32_t>(std::clamp(value, 0.0F, maximum) + 0.5F)
                 : 0u;
    };
    const auto mode = bounded(params_.mode, 2.0F);
    const bool automatic = mode == 2u;
    s.analysis.configure(28u, 91u, automatic);
    if (automatic && !s.automatic)
      s.analysis.restartChordKey();
    s.automatic = automatic;
    const auto key = automatic ? s.analysis.currentKey() : mode * 12u + bounded(params_.key, 11.0F);
    applyKey(key, s.hostTick);
  }

  void applyKey(std::uint32_t key, CoreTick arrival) noexcept {
    auto &s = *state_;
    // Keys 0-11 are major and 12-23 minor. No key and pending both mean zero shift.
    const auto cents =
        key < 24u ? rotateTemperament(s.temperament[key / 12u], key % 12u) : CentRow{};
    s.parameterSync = !s.core.setTheta(cents, coreArrival(arrival));
    const auto mix = key < 24u ? 1.0 : 0.0;
    if (mix != s.mix.target())
      s.mix.setTarget(mix, arrival == 0u ? 0u : rate_ / 200u);
  }

  CoreTick coreArrival(CoreTick hostArrival) const noexcept {
    return rate_ == 96000u ? (hostArrival + 1u) / 2u : hostArrival;
  }

  void analyze(CoreInput sample) noexcept {
    auto &s = *state_;
    s.mono[s.monoCount++] = .5F * sample.left + .5F * sample.right;
    if (s.monoCount != kAnalyzerFrames)
      return;
    s.monoCount = 0u;
    const auto arrival = s.hostTick + 1u;
    const auto start = static_cast<double>(arrival - kAnalyzerFrames) / rate_;
    s.analysis.process(s.mono.data(), 1u, kAnalyzerFrames, {start});
    // The frozen detector clock receives records on the analyzer's 60 Hz drain
    // cadence, rounded to canonical host block boundaries independently of callers.
    s.analysisFrames += kAnalyzerFrames;
    const auto interval = rate_ / kAnalyzerPublicationHz;
    if (s.analysisFrames < interval)
      return;
    s.analysisFrames %= interval;
    const auto record = s.analysis.takeRetuneRecord();
    if (record.empty())
      return;
    if (s.automatic)
      applyKey(s.analysis.currentKey(), arrival);
    using namespace analyzer;
    s.pendingNote =
        noteFrame(record.data() + kIntermediateOffset + 4u, record.data() + kPitchCentsOffset,
                  readF32(record.data() + 4u), readU32(record.data() + 16u), coreArrival(arrival));
    s.pending = true;
    if (s.validation.trace) {
      std::copy_n(record.data() + 4u, 4u, s.analyzerTrace.data());
      std::copy_n(record.data() + 16u, 4u, s.analyzerTrace.data() + 4u);
      std::copy_n(record.data() + kIntermediateOffset, kRevisionBytes, s.analyzerTrace.data() + 8u);
      std::copy_n(record.data() + kPitchCentsOffset, kPitches * 4u, s.analyzerTrace.data() + 1772u);
      writeU64(s.analyzerTrace.data() + 2124u, arrival);
      s.analysisTraceReady = true;
    }
  }

  CoreInput advance(CoreInput sample) noexcept {
    auto &s = *state_;
    ++s.coreTick;
    s.core.pushInput(sample);
    s.detector.pushSample(.5F * sample.left + .5F * sample.right);
    while (s.thetaIndex < s.validation.theta.size() &&
           s.validation.theta.data()[s.thetaIndex].tick <= s.coreTick) {
      const auto &row = s.validation.theta.data()[s.thetaIndex++];
      (void)s.core.setTheta(row.cents, row.tick);
    }
    while (s.recordIndex < s.validation.records.size() &&
           s.validation.records.data()[s.recordIndex].arrival <= s.coreTick)
      s.detector.pushFrame(s.validation.records.data()[s.recordIndex++]);
    if (s.pending && s.pendingNote.arrival <= s.coreTick) {
      s.detector.pushFrame(s.pendingNote);
      s.pending = false;
    }
    s.detector.publishAt(s.coreTick, [&](const NoteDecision &decision) noexcept {
      const auto accepted = s.core.publish(decision);
      if (s.validation.trace) {
        if (s.validation.decisionCount < kDecisionTraceCapacity)
          s.validation.decisions.data()[s.validation.decisionCount++] = {decision, accepted};
        else
          s.validation.decisionDropped = true;
      }
    });
    s.core.advance(s.coreTick);
    return s.core.correction(static_cast<std::int64_t>(s.coreTick - 1u) - kOutputDelay);
  }

  et_status decodeValidation(ValidationData &data) const noexcept {
    const auto *position = state_->staging.data();
    const auto thetaSize = readU32(position), frameSize = readU32(position + 4u);
    const auto budget = readU32(position + 8u), trace = readU32(position + 12u);
    const std::uint64_t size = kValidationHeaderBytes +
                               static_cast<std::uint64_t>(thetaSize) * kThetaRowBytes +
                               static_cast<std::uint64_t>(frameSize) * kAnalysisRecordBytes;
    if (size != state_->staging.size() || budget > static_cast<std::uint32_t>(Budget::Zero) ||
        trace > 1u)
      return ET_ERR_ARGS;
    data.budget = static_cast<Budget>(budget);
    data.trace = trace != 0u;
    if ((data.trace && !data.decisions.allocate(kDecisionTraceCapacity)) ||
        !data.theta.allocate(thetaSize) || !data.records.allocate(frameSize))
      return ET_ERR_OOM;
    position += kValidationHeaderBytes;
    for (auto i = 0u; i < thetaSize; ++i, position += kThetaRowBytes) {
      ThetaRow row{readU64(position)};
      if (i != 0u && row.tick <= data.theta.data()[i - 1u].tick)
        return ET_ERR_ARGS;
      for (auto pitch = 0u; pitch < row.cents.size(); ++pitch) {
        const auto value = std::bit_cast<double>(readU64(position + 8u + pitch * 8u));
        if (!std::isfinite(value) || std::abs(value) > 100.0)
          return ET_ERR_ARGS;
        row.cents[pitch] = value;
      }
      data.theta.data()[i] = row;
    }
    for (auto i = 0u; i < frameSize; ++i, position += kAnalysisRecordBytes) {
      const auto arrival = coreArrival(readU64(position + 2124u));
      if (arrival == 0u || (i != 0u && arrival <= data.records.data()[i - 1u].arrival))
        return ET_ERR_ARGS;
      const auto time = readF32(position);
      if (!std::isfinite(time))
        return ET_ERR_ARGS;
      for (auto j = 12u; j < 2124u; j += 4u)
        if (!std::isfinite(readF32(position + j)))
          return ET_ERR_ARGS;
      data.records.data()[i] =
          noteFrame(position + 12u, position + 1772u, time, readU32(position + 4u), arrival);
    }
    return ET_OK;
  }

  std::unique_ptr<State> state_;
  std::uint32_t rate_ = 0u, salt_ = 0u;
};

static_assert(sizeof(JustIntonationKernel) <= 8192u);
} // namespace effetune::plugins::modulation::just_intonation

EFFETUNE_REGISTER_KERNEL(JustIntonationPlugin,
                         effetune::plugins::modulation::just_intonation::JustIntonationKernel)
