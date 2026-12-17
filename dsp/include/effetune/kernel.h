#ifndef EFFETUNE_KERNEL_H
#define EFFETUNE_KERNEL_H

#include "effetune/abi.h"
#include "effetune/telemetry.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <new>

namespace effetune {

struct PrepareInfo {
  float sampleRate;
  std::uint32_t maxChannels;
  std::uint32_t maxFrames;
  // Optional CONTROL preparation envelope, already in physical beats/minute.
  double minimumPhysicalBpm = 0.0;
  std::uint32_t sliceOffset = 0;
};

// Musical transport reported by the application embedding the engine, such as a
// plug-in host or the MIDI player. A field is meaningful only
// when its flag is set.
struct HostTransport {
  enum : std::uint32_t {
    kPlaying = 1u << 0u,
    kTempoValid = 1u << 1u,
    kPositionValid = 1u << 2u,
    kBarStartValid = 1u << 3u,
    kTimeSignatureValid = 1u << 4u,
    kLooping = 1u << 5u,
  };
  std::uint32_t flags = 0u;
  double tempoBpm = 0.0;    // Quarter notes per minute.
  double ppqPosition = 0.0; // Quarter notes from the song start.
  // Quarter-note position of a bar start, usually the last one at or before
  // ppqPosition. Bars repeat every timeSignatureNumerator * 4 /
  // timeSignatureDenominator quarter notes in both directions.
  double barStartPpq = 0.0;
  std::uint32_t timeSignatureNumerator = 0u;
  std::uint32_t timeSignatureDenominator = 0u;
};

struct NoteAnalysisView;
struct RhythmAnalysisView;

struct ProcessInfo {
  double timeSeconds;
  // Host transport at the first frame of the processed block, already shifted
  // back by the latency ahead of this kernel, or nullptr when none is reported.
  // While playing, the position advances tempoBpm / 60 / sampleRate quarter
  // notes per frame within the block. The pointer is valid only during the call.
  const HostTransport *transport = nullptr;
  // Borrowed upstream analysis, valid only during this process call.
  const NoteAnalysisView *noteAnalysis = nullptr;
  const RhythmAnalysisView *rhythmAnalysis = nullptr;
};

struct RuntimeEventState {
  std::uint32_t generation;
  std::uint32_t latched;
  std::uint32_t cause;
};

#if defined(ET_DEBUG_STATE)
struct DebugStateSnapshot {
  std::uint64_t digest = 0u;
  std::array<std::uint64_t, 12> transition{};
  std::array<double, 10> appliedParameters{};
  std::array<double, 9> feedbackCalibration{};
  RuntimeEventState runtimeEvent{0u, 0u, 0u};
  std::array<std::uint64_t, 40> auxiliaryWords{};
  std::array<double, 26> auxiliaryValues{};
};

struct DebugStateSnapshotV2 {
  DebugStateSnapshot legacy{};
  std::array<double, 17> appliedParameters{};
  std::array<double, 17> transitionBoundaryAppliedParameters{};
};
#endif

struct AssetBeginInfo {
  std::uint32_t channels;
  std::uint32_t frames;
  std::uint32_t topology;
  std::uint32_t headBlock;
  std::uint32_t rateDivider;
  std::uint32_t pathCount;
  std::uint32_t inputCount;
  std::uint32_t processingChannels;
  std::uint32_t footprintBytes;
  std::uint32_t byteSize;
};

// Opaque, exclusively owned storage. Prepare and destroy off the audio thread.
class PreparedAsset {
public:
  virtual ~PreparedAsset() = default;
  // Native hosts keep the last committed bank when a replacement fails live validation.
  bool preserveResidentOnError = false;
  [[nodiscard]] virtual bool hasPreparationError() const noexcept { return false; }
  [[nodiscard]] virtual bool sampleStreamReady() const noexcept { return true; }
  virtual et_status configureSampleStream(std::uint64_t) noexcept { return ET_ERR_UNSUPPORTED; }
  virtual et_status publishSamplePage(std::uint64_t, std::uint32_t, std::uint64_t, const float *,
                                      std::uint32_t, std::uint32_t, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
};

// Copies and fully prepares the payload without accessing a live kernel.
// A null payload requests an empty replacement that can receive retired storage.
using AssetPreparer = et_status (*)(const PrepareInfo &prepare, const AssetBeginInfo &info,
                                    const std::uint8_t *payload, std::uint32_t format_tag,
                                    std::unique_ptr<PreparedAsset> &asset) noexcept;

struct LatencyRange {
  std::uint32_t minimum;
  std::uint32_t maximum;
};

class PluginKernel {
public:
  virtual ~PluginKernel() = default;
  virtual void prepare(const PrepareInfo &info) = 0;
  [[nodiscard]] virtual bool preparedSuccessfully() const noexcept { return true; }
  virtual void reset() noexcept = 0;
  virtual void streamBoundary() noexcept {}
  virtual et_status configureSampleStream(std::uint64_t) noexcept { return ET_ERR_UNSUPPORTED; }
  virtual et_status takeSampleRequests(et_sfz_sample_request *, std::uint32_t,
                                       std::uint32_t &) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status publishSamplePage(std::uint64_t, std::uint32_t, std::uint64_t, const float *,
                                      std::uint32_t, std::uint32_t, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status setMidiEvents(const et_midi_event *, std::uint32_t, std::uint32_t,
                                  std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status setMidiGain(float) noexcept { return ET_ERR_UNSUPPORTED; }
  virtual et_status setMidiMetering(bool) noexcept { return ET_ERR_UNSUPPORTED; }
  virtual et_status setMidiChannelMix(std::uint32_t, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status setMidiTransportMap(const et_midi_transport_point *, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  [[nodiscard]] virtual double minimumMidiPreparationBpm() const noexcept { return 0.0; }
  virtual et_status setMidiTransport(std::uint64_t, double, double, double,
                                     std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status setMidiClock(std::uint64_t, std::uint32_t, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  [[nodiscard]] virtual std::uint32_t midiState() const noexcept { return 0u; }
  [[nodiscard]] virtual std::uint64_t midiClock() const noexcept { return 0u; }
  [[nodiscard]] virtual std::uint32_t midiGeneration() const noexcept { return 0u; }
  [[nodiscard]] virtual std::uint32_t midiCheckpointSize() const noexcept { return 0u; }
  virtual et_status writeMidiCheckpoint(std::uint8_t *, std::uint32_t) const noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status readMidiCheckpoint(const std::uint8_t *, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  [[nodiscard]] virtual bool streamBoundaryPending() const noexcept { return false; }
  virtual et_status prefetchSampleEvents(const et_midi_event *, std::uint32_t, std::uint32_t,
                                         std::uint32_t, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual et_status sampleStreamReadiness(et_stream_readiness &) const noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual void setInstanceSalt(std::uint32_t) noexcept {}
  virtual void setRandomSeed(std::uint32_t, std::uint32_t) noexcept {}
  virtual void process(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                       const ProcessInfo &info) noexcept = 0;
  // Offline graph retries preserve the node input. A kernel returning NEED_SAMPLE
  // must retain or restore its state so the same quantum can be attempted again.
  virtual et_status prepareOfflineProcessing() noexcept { return ET_OK; }
  virtual et_status processOffline(float *audio, std::uint32_t channel_count,
                                   std::uint32_t frame_count, const ProcessInfo &info) noexcept {
    process(audio, channel_count, frame_count, info);
    return ET_OK;
  }
  [[nodiscard]] virtual std::uint32_t latencySamples() const noexcept { return 0; }
  // Bounds for parameter-only changes after preparation; topology/assets stay fixed.
  [[nodiscard]] virtual LatencyRange latencyRange() const noexcept {
    const auto latency = latencySamples();
    return {latency, latency};
  }
  virtual void writeTelemetry(TelemetryWriter &) noexcept {}
  [[nodiscard]] virtual const NoteAnalysisView *noteAnalysisView() const noexcept {
    return nullptr;
  }
  [[nodiscard]] virtual const RhythmAnalysisView *rhythmAnalysisView() const noexcept {
    return nullptr;
  }
  virtual void readRuntimeEvent(RuntimeEventState &state) const noexcept { state = {0u, 0u, 0u}; }
#if defined(ET_DEBUG_STATE)
  [[nodiscard]] virtual bool readDebugState(DebugStateSnapshot &) const noexcept { return false; }
  [[nodiscard]] virtual bool readDebugStateV2(DebugStateSnapshotV2 &) const noexcept {
    return false;
  }
  [[nodiscard]] virtual bool beginDebugObservation(std::uint64_t &) noexcept { return false; }
  [[nodiscard]] virtual bool clearDebugDetectorObservation() noexcept { return false; }
#endif

  [[nodiscard]] virtual std::uint32_t parameterHash() const noexcept = 0;
  [[nodiscard]] virtual std::uint32_t parameterFloatCount() const noexcept = 0;
  virtual et_status stageParameters(const float *packed, std::uint32_t float_count,
                                    std::uint32_t params_hash) noexcept = 0;
  [[nodiscard]] virtual std::uint32_t parameterByteCapacity() const noexcept { return 0u; }
  virtual et_status stageParameterBytes(const std::uint8_t *, std::uint32_t,
                                        std::uint32_t) noexcept {
    return ET_ERR_ARGS;
  }
  [[nodiscard]] virtual std::uint32_t assetCapacity(std::uint32_t) const noexcept { return 0u; }
  virtual std::uint8_t *beginAsset(std::uint32_t, const AssetBeginInfo &) noexcept {
    return nullptr;
  }
  virtual std::uint8_t *beginAssetWithContext(std::uint32_t slot, const AssetBeginInfo &info,
                                              const PrepareInfo &) noexcept {
    return beginAsset(slot, info);
  }
  virtual et_status commitAsset(std::uint32_t, std::uint32_t, std::uint32_t) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual void clearAsset(std::uint32_t) noexcept {}
  [[nodiscard]] virtual std::uint32_t assetState(std::uint32_t) const noexcept {
    return ET_ASSET_STATE_NONE;
  }
  [[nodiscard]] virtual AssetPreparer assetPreparer(std::uint32_t) const noexcept {
    return nullptr;
  }
  [[nodiscard]] virtual std::uint32_t assetSliceOffset() const noexcept { return 0; }
  // Engine supplies only storage from this slot's preparer.
  // Swap ownership into asset; never allocate, free, or traverse the bank here.
  virtual et_status exchangePreparedAsset(std::uint32_t,
                                          std::unique_ptr<PreparedAsset> &) noexcept {
    return ET_ERR_UNSUPPORTED;
  }
  virtual void applyPendingParameters() noexcept = 0;
};

struct KernelDescriptor {
  const char *typeName;
  std::uint32_t paramsHash;
  std::uint32_t paramsFloatCount;
  std::uint32_t paramsByteCapacity;
  std::uint32_t (*assetCapacity)(std::uint32_t slot) noexcept;
  std::uint32_t objectSize;
  std::uint32_t objectAlignment;
  PluginKernel *(*construct)(void *storage) noexcept;
  void (*destroy)(PluginKernel *kernel) noexcept;
};

template <typename KernelType> PluginKernel *constructKernel(void *storage) noexcept {
  return new (storage) KernelType();
}

template <typename KernelType> void destroyKernel(PluginKernel *kernel) noexcept {
  static_cast<KernelType *>(kernel)->~KernelType();
}

template <typename ParamsType> consteval std::uint32_t paramByteCapacity() noexcept {
  if constexpr (requires { ParamsType::kParamBytesCapacity; }) {
    return ParamsType::kParamBytesCapacity;
  }
  return 0u;
}

template <typename KernelType> std::uint32_t kernelAssetCapacity(std::uint32_t slot) noexcept {
  if constexpr (requires { KernelType::assetCapacityForSlot(slot); }) {
    return KernelType::assetCapacityForSlot(slot);
  } else {
    return 0u;
  }
}

#define EFFETUNE_PARAMS(ParamsType)                                                                \
private:                                                                                           \
  ParamsType params_{};                                                                            \
  ParamsType staged_params_{};                                                                     \
  bool params_pending_ = false;                                                                    \
  bool params_dirty_ = false;                                                                      \
                                                                                                   \
public:                                                                                            \
  using Params = ParamsType;                                                                       \
  [[nodiscard]] std::uint32_t parameterHash() const noexcept final { return ParamsType::kHash; }   \
  [[nodiscard]] std::uint32_t parameterFloatCount() const noexcept final {                         \
    return ParamsType::kFloatCount;                                                                \
  }                                                                                                \
  [[nodiscard]] std::uint32_t parameterByteCapacity() const noexcept final {                       \
    return ::effetune::paramByteCapacity<ParamsType>();                                            \
  }                                                                                                \
  et_status stageParameters(const float *packed, std::uint32_t float_count,                        \
                            std::uint32_t params_hash) noexcept final {                            \
    if (params_hash != ParamsType::kHash) {                                                        \
      return ET_ERR_HASH;                                                                          \
    }                                                                                              \
    if (float_count != ParamsType::kFloatCount || (float_count != 0u && packed == nullptr) ||      \
        (float_count != 0u && sizeof(ParamsType) != sizeof(float) * ParamsType::kFloatCount)) {    \
      return ET_ERR_ARGS;                                                                          \
    }                                                                                              \
    if (float_count != 0u) {                                                                       \
      std::memcpy(&staged_params_, packed, sizeof(ParamsType));                                    \
    }                                                                                              \
    params_pending_ = true;                                                                        \
    return ET_OK;                                                                                  \
  }                                                                                                \
  void applyPendingParameters() noexcept final {                                                   \
    params_dirty_ = params_pending_;                                                               \
    if (params_pending_) {                                                                         \
      params_ = staged_params_;                                                                    \
      params_pending_ = false;                                                                     \
    }                                                                                              \
  }                                                                                                \
                                                                                                   \
protected:                                                                                         \
  [[nodiscard]] bool paramsDirty() const noexcept { return params_dirty_; }

#define EFFETUNE_REGISTER_KERNEL(Name, KernelType)                                                 \
  extern "C" const ::effetune::KernelDescriptor *et_kernel_descriptor_##Name() noexcept {          \
    static constexpr ::effetune::KernelDescriptor descriptor = {                                   \
        #Name,                                                                                     \
        KernelType::Params::kHash,                                                                 \
        KernelType::Params::kFloatCount,                                                           \
        ::effetune::paramByteCapacity<typename KernelType::Params>(),                              \
        &::effetune::kernelAssetCapacity<KernelType>,                                              \
        static_cast<std::uint32_t>(sizeof(KernelType)),                                            \
        static_cast<std::uint32_t>(alignof(KernelType)),                                           \
        &::effetune::constructKernel<KernelType>,                                                  \
        &::effetune::destroyKernel<KernelType>};                                                   \
    return &descriptor;                                                                            \
  }

} // namespace effetune

#endif
