#ifndef EFFETUNE_CORE_ENGINE_H
#define EFFETUNE_CORE_ENGINE_H

#include "arena.h"
#include "effetune/dsp/delay_line.h"
#include "effetune/kernel.h"
#include "effetune/telemetry.h"
#include "graph-v1-capacity.h"
#include "graph.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>

namespace effetune {

class Engine {
public:
  static constexpr std::uint32_t kMaxInstances =
      static_cast<std::uint32_t>(graph_contract::kMaxEffectiveInstances);
  static constexpr std::uint32_t kMaxPipelineNodes = 128;
  static constexpr std::uint32_t kKernelStorageBytes = 16384;
  static constexpr std::uint32_t kPipelineDescriptorVersion = 1;

  Engine() noexcept;
  ~Engine();
  Engine(const Engine &) = delete;
  Engine &operator=(const Engine &) = delete;

  // Optional, synchronous observation of the actual routed pipeline PCM, before
  // and after a kernel, before destination-bus mixing. Audio is borrowed planar
  // storage with frame_count stride. Register only while the engine is idle;
  // the callback must not allocate, block, mutate audio or reenter the engine.
  using PipelineObserver = void (*)(void *context, et_instance instance, const float *audio,
                                    std::uint32_t channel_count, std::uint32_t frame_count,
                                    std::uint32_t latency_samples, bool before) noexcept;
  void setPipelineObserver(PipelineObserver observer, void *context) noexcept {
    pipeline_observer_ = observer;
    pipeline_observer_context_ = context;
  }

  // Host transport at the first engine-input frame of subsequent process calls;
  // nullptr clears it, and prepare() starts without one. The engine copies but
  // never advances it, so the caller updates it before each process call on the
  // engine owner thread. Each kernel receives it shifted back by the latency
  // ahead of that kernel. Non-finite values, a non-positive tempo and zero
  // time-signature fields clear the corresponding flags.
  void setHostTransport(const HostTransport *transport) noexcept;

  et_status prepare(float sample_rate, std::uint32_t max_channels, std::uint32_t max_frames,
                    std::uint32_t telemetry_ring_bytes) noexcept;
  et_status reset() noexcept;
  et_status setTelemetryRate(float rate_hz) noexcept;

  et_instance createInstance(const char *type_name) noexcept;
  // Host-only: creates a kernel type that is not in the registry. The descriptor
  // must outlive every instance created from it.
  et_instance createInstance(const KernelDescriptor &type) noexcept;
  void destroyInstance(et_instance instance) noexcept;
  et_status resetInstance(et_instance instance) noexcept;
  et_status setInstanceMidiEvents(et_instance instance, const et_midi_event *events,
                                  std::uint32_t count, std::uint32_t generation,
                                  std::uint32_t flags) noexcept;
  et_status setInstanceMidiGain(et_instance instance, float gain) noexcept;
  et_status setInstanceMidiMetering(et_instance instance, std::uint32_t enabled) noexcept;
  et_status setInstanceMidiChannelMix(et_instance instance, std::uint32_t channel,
                                      std::uint32_t action) noexcept;
  et_status setInstanceMidiTransportMap(et_instance instance, const et_midi_transport_point *points,
                                        std::uint32_t count) noexcept;
  et_status setInstanceMidiTransport(et_instance instance, std::uint64_t frame, double seconds,
                                     double speed, double duration, std::uint32_t flags) noexcept;
  et_status setInstanceMidiClock(et_instance instance, std::uint64_t frame,
                                 std::uint32_t generation, std::uint32_t flags) noexcept;
  [[nodiscard]] std::uint32_t instanceMidiState(et_instance instance) const noexcept;
  [[nodiscard]] std::uint64_t instanceMidiClock(et_instance instance) const noexcept;
  [[nodiscard]] std::uint32_t instanceMidiGeneration(et_instance instance) const noexcept;
  [[nodiscard]] std::uint32_t instanceMidiCheckpointSize(et_instance instance) const noexcept;
  et_status writeInstanceMidiCheckpoint(et_instance instance, std::uint8_t *destination,
                                        std::uint32_t bytes) const noexcept;
  et_status readInstanceMidiCheckpoint(et_instance instance, const std::uint8_t *source,
                                       std::uint32_t bytes) noexcept;
  et_status streamBoundaryInstance(et_instance instance) noexcept;
  [[nodiscard]] std::uint32_t instanceLatency(et_instance instance) const noexcept;
  et_status setInstanceAnalysisSource(et_instance consumer, et_instance producer) noexcept;
  et_status setInstanceTap(et_instance instance, std::uint32_t tap_id) noexcept;
  et_status setInstanceSeed(et_instance instance, std::uint32_t seed_low,
                            std::uint32_t seed_high) noexcept;
  et_status setInstanceParams(et_instance instance, const float *packed, std::uint32_t float_count,
                              std::uint32_t params_hash, std::uint32_t offset_frames) noexcept;
  et_status setInstanceParamBytes(et_instance instance, const std::uint8_t *packed,
                                  std::uint32_t byte_count, std::uint32_t params_hash,
                                  std::uint32_t offset_frames) noexcept;
  std::uint8_t *
  beginInstanceAsset(et_instance instance, std::uint32_t slot, const AssetBeginInfo &info,
                     std::optional<double> minimumPhysicalBpm = std::nullopt) noexcept;
  et_status commitInstanceAsset(et_instance instance, std::uint32_t slot, std::uint32_t byte_size,
                                std::uint32_t format_tag) noexcept;
  void abortInstanceAsset(et_instance instance, std::uint32_t slot) noexcept;
  [[nodiscard]] std::uint32_t instanceAssetState(et_instance instance,
                                                 std::uint32_t slot) const noexcept;
  et_status configureInstanceSampleStream(et_instance instance, std::uint64_t generation) noexcept;
  et_status takeInstanceSampleRequests(et_instance instance, et_sfz_sample_request *requests,
                                       std::uint32_t capacity, std::uint32_t &count) noexcept;
  et_status publishInstanceSamplePage(et_instance instance, std::uint64_t generation,
                                      std::uint32_t sample, std::uint64_t page, const float *pcm,
                                      std::uint32_t frames, std::uint32_t channels,
                                      std::uint32_t flags) noexcept;
  class InstanceAssetSnapshot;
  et_status prefetchInstanceSamples(et_instance instance, const et_midi_event *events,
                                    std::uint32_t count, std::uint32_t generation,
                                    std::uint32_t window_frames, std::uint32_t flags) noexcept;
  et_status instanceStreamReadiness(et_instance instance, et_stream_readiness &out) noexcept;
  class InstanceAssetUpdate;
  // Capture supersedes older requests on the owner thread between blocks.
  // Static preparation touches only the snapshot and caller-owned payload.
  et_status
  captureInstanceAssetSnapshot(et_instance instance, std::uint32_t slot,
                               InstanceAssetSnapshot &snapshot,
                               std::optional<double> minimumPhysicalBpm = std::nullopt) noexcept;
  static et_status prepareInstanceAssetUpdate(const InstanceAssetSnapshot &snapshot,
                                              const AssetBeginInfo &info,
                                              const std::uint8_t *payload, std::uint32_t byte_size,
                                              std::uint32_t format_tag,
                                              InstanceAssetUpdate &update) noexcept;
  static et_status prepareInstanceAssetClear(const InstanceAssetSnapshot &snapshot,
                                             InstanceAssetUpdate &update) noexcept;
  // Apply on the owner between blocks, including while audio is stopped.
  // Leaves retired storage in update for reclamation off the audio thread.
  et_status applyInstanceAssetUpdate(InstanceAssetUpdate &update,
                                     bool preserveResidentOnError = false) noexcept;
  et_status configureInstanceAssetStream(InstanceAssetUpdate &update,
                                         std::uint64_t generation) noexcept;
  et_status publishInstanceAssetSamplePage(InstanceAssetUpdate &update, std::uint64_t generation,
                                           std::uint32_t sample, std::uint64_t page,
                                           const float *pcm, std::uint32_t frames,
                                           std::uint32_t channels, std::uint32_t flags) noexcept;
  et_status processInstance(et_instance instance, float *audio, std::uint32_t channel_count,
                            std::uint32_t frame_count, double time_seconds) noexcept;
  et_status readInstanceRuntimeEvent(et_instance instance, RuntimeEventState &state) const noexcept;
#if defined(ET_DEBUG_STATE)
  et_status readInstanceDebugState(et_instance instance, DebugStateSnapshot &state) const noexcept;
  et_status readInstanceDebugStateV2(et_instance instance,
                                     DebugStateSnapshotV2 &state) const noexcept;
  et_status beginInstanceDebugObservation(et_instance instance, std::uint64_t &origin) noexcept;
  et_status clearInstanceDebugDetectorObservation(et_instance instance) noexcept;
#endif

  et_status configurePipeline(const std::uint8_t *descriptor,
                              std::uint32_t descriptor_bytes) noexcept;
  class PipelineLatencySnapshot;
  class PipelineLatencyUpdate;
  class PipelineTopologySnapshot;
  // Capture and publish on the owning thread between render blocks. Preparation
  // reads only the captured values and may run while the current routing plays.
  et_status capturePipelineTopology(const std::uint8_t *descriptor, std::uint32_t bytes,
                                    PipelineTopologySnapshot &snapshot) const noexcept;
  static et_status preparePipelineTopology(const PipelineTopologySnapshot &snapshot,
                                           PipelineLatencyUpdate &update) noexcept;
  et_status publishPipelineTopology(const PipelineTopologySnapshot &snapshot,
                                    PipelineLatencyUpdate &update) noexcept;
  [[nodiscard]] bool topologyNeedsGate(const PipelineTopologySnapshot &snapshot,
                                       const PipelineLatencyUpdate &update) const noexcept;
  // Capture/apply run on the engine's owning thread between process calls. Preparation
  // uses only the copied snapshot and may run concurrently on a non-audio thread.
  et_status capturePipelineLatencySnapshot(PipelineLatencySnapshot &snapshot) const noexcept;
  static et_status preparePipelineLatencyUpdate(const PipelineLatencySnapshot &snapshot,
                                                PipelineLatencyUpdate &update) noexcept;
  et_status applyPipelineLatencyUpdate(PipelineLatencyUpdate &update) noexcept;
  // Synchronous control-side update; call between processing blocks. Preparation
  // allocates only when a kernel's reported latency changed.
  et_status refreshPipelineLatency() noexcept;
  // Control-side reservation for subsequent parameter-only real-time refreshes.
  et_status reservePipelineLatency() noexcept;
  // Never allocates or frees. Requires reservation after every configuration.
  et_status refreshPipelineLatencyRealtime() noexcept;
  enum class LatencyChange { None, Refresh, Gate };
  [[nodiscard]] LatencyChange pipelineLatencyChange() const noexcept;
  et_status processPipeline(std::uint32_t channel_count, std::uint32_t frame_count,
                            double time_seconds, std::uint32_t master_bypass) noexcept;
  [[nodiscard]] std::uint32_t pipelineLatency() const noexcept {
    return pipeline_configured_ ? pipeline_latency_samples_ : 0u;
  }
  // Remaining delay from the observed routed input/output to final output.
  // Read on the engine owner between calls or inside its PipelineObserver.
  struct PipelineTapLatency {
    std::uint32_t input = 0, output = 0;
  };
  [[nodiscard]] bool pipelineTapLatency(et_instance instance,
                                        PipelineTapLatency &latency) const noexcept;
  struct RoutedDelay {
    std::int64_t local = -1, network = -1;
  };
  struct RoutedTap {
    et_instance instance = 0;
    RoutedDelay input, output;
  };
  using RoutedTaps = std::array<RoutedTap, kMaxPipelineNodes>;
  void tracePipelineOutputs(et_instance send, RoutedTaps &taps) const noexcept;

  et_status configureGraph(const std::uint8_t *descriptor, std::uint32_t descriptor_bytes,
                           bool offline_pipeline = false) noexcept;
  et_status resetGraph() noexcept;
  et_status setGraphInstanceParams(et_instance instance, const float *packed,
                                   std::uint32_t float_count, std::uint32_t params_hash,
                                   std::uint32_t changed_index) noexcept;
  et_status processGraph(std::uint32_t channel_count, std::uint32_t frame_count,
                         double time_seconds) noexcept;
  // Control-thread reservation. Reset or graph replacement invalidates the returned token.
  et_status prepareOfflineGraph(std::uint64_t &generation) noexcept;
  // NEED_SAMPLE retains the block; retry with identical dimensions/time and the same token.
  et_status processOfflineGraph(std::uint32_t channel_count, std::uint32_t frame_count,
                                double time_seconds, std::uint64_t generation) noexcept;
  [[nodiscard]] std::uint32_t graphLatency() const noexcept { return graph_.latency(); }
  [[nodiscard]] std::uint32_t graphSnapshotSize() const noexcept {
    return static_cast<std::uint32_t>(graph_.snapshot().size());
  }
  et_status copyGraphSnapshot(std::uint8_t *output, std::uint32_t output_bytes) const noexcept;
  [[nodiscard]] const et_graph_diagnostic &graphDiagnostic() const noexcept {
    return graph_diagnostic_;
  }

  [[nodiscard]] bool prepared() const noexcept { return prepared_; }
#if defined(ET_ENABLE_TEST_KERNEL)
  [[nodiscard]] PluginKernel *instanceKernelForTesting(et_instance instance) noexcept;
#endif
  [[nodiscard]] float *combined() noexcept { return arena_.combined(); }
  [[nodiscard]] float *bus(std::uint32_t index) noexcept { return arena_.bus(index); }
  [[nodiscard]] float *scratch(std::uint32_t index) noexcept { return arena_.scratch(index); }
  [[nodiscard]] char *byteScratch() noexcept { return arena_.byteScratch(); }
  [[nodiscard]] std::uint8_t *telemetryStaging() noexcept { return arena_.telemetryStaging(); }
  [[nodiscard]] std::uint32_t telemetryCapacity() const noexcept {
    return arena_.telemetryCapacity();
  }
  std::uint32_t readTelemetry(std::uint8_t *output, std::uint32_t max_bytes,
                              std::uint32_t *dropped_frames) noexcept {
    return telemetry_.read(output, max_bytes, dropped_frames);
  }

private:
  friend class GraphPlan;

  struct InstanceSlot {
    alignas(std::max_align_t) std::array<std::byte, kKernelStorageBytes> storage{};
    const KernelDescriptor *descriptor = nullptr;
    PluginKernel *kernel = nullptr;
    std::uint16_t generation = 1;
    std::uint64_t assetRevision = 0u;
    std::uint32_t tapId = 0;
    et_instance analysisSource = 0;
    std::uint32_t telemetrySequence = 0;
    double telemetryFrames = 0.0;
    std::array<float, 7> graphParameters{};
    std::array<float, 7> graphInitialParameters{};
    std::uint32_t graphParameterCount = 0u;
    bool graphParametersValid = false;
    bool graphInitialParametersValid = false;
    bool graphOwned = false;
  };

  struct PipelineNode {
    et_instance instance = 0;
    std::uint8_t enabled = 0;
    std::uint8_t inputBus = 0;
    std::uint8_t outputBus = 0;
    std::int8_t channelSpec = -2;
    std::uint8_t sectionGate = 1;
  };

  enum class DelayTarget : std::uint8_t { None = 0, Destination = 1, Incoming = 2 };

  struct PipelineCompensation {
    std::array<std::uint32_t, 16> inputDelays{};
    dsp::DelayLine inputDelayLine;
    std::array<DelayTarget, 16> targets{};
    std::array<std::uint32_t, 16> delays{};
    dsp::DelayLine delayLine;
  };

  [[nodiscard]] static et_instance makeHandle(std::uint32_t slot,
                                              std::uint16_t generation) noexcept;
  [[nodiscard]] InstanceSlot *findInstance(et_instance instance) noexcept;
  PreparedAsset *validatedInstanceAssetUpdate(InstanceAssetUpdate &update) noexcept;
  [[nodiscard]] const InstanceSlot *findInstance(et_instance instance) const noexcept;
  void destroySlot(InstanceSlot &slot) noexcept;
  void destroyAllInstances() noexcept;
  et_status validateProcessArgs(const float *audio, std::uint32_t channel_count,
                                std::uint32_t frame_count, double time_seconds) const noexcept;
  // Process info for a kernel whose input lags the engine input by input_latency frames.
  [[nodiscard]] ProcessInfo nodeProcessInfo(double time_seconds,
                                            std::uint32_t input_latency) noexcept;
  [[nodiscard]] ProcessInfo nodeProcessInfo(double time_seconds, std::uint32_t input_latency,
                                            const HostTransport *captured) noexcept;
  void processSlot(InstanceSlot &slot, float *audio, std::uint32_t channel_count,
                   std::uint32_t frame_count, const ProcessInfo &info,
                   et_instance pipeline_instance = 0) noexcept;
  et_status processOfflineSlot(InstanceSlot &slot, float *audio, std::uint32_t channel_count,
                               std::uint32_t frame_count, const ProcessInfo &info,
                               bool retry) noexcept;
  void maybeWriteTelemetry(InstanceSlot &slot, std::uint32_t frame_count,
                           bool force = false) noexcept;
  void invalidatePipeline() noexcept;
  void invalidateGraph() noexcept;
  void invalidateOfflineGraph() noexcept;
  void releaseGraphOwnership() noexcept;
  void installGraphOwnership() noexcept;
  [[nodiscard]] bool graphUniformOutputLatency(const InstanceSlot &slot) const noexcept;
  [[nodiscard]] bool graphRequiresActiveAsset(const InstanceSlot &slot) const noexcept;
  void resetGraphOwnedInstances() noexcept;
  void resetPipelineDelayHistory() noexcept;
  static et_status planPipelineLatency(const PipelineLatencySnapshot &snapshot,
                                       PipelineLatencyUpdate &update) noexcept;
  et_status parsePipeline(const std::uint8_t *descriptor, std::uint32_t bytes,
                          PipelineLatencySnapshot &snapshot) const noexcept;
  static et_status reserveLatencyStorage(const PipelineLatencySnapshot &snapshot,
                                         const std::array<LatencyRange, kMaxPipelineNodes> &ranges,
                                         PipelineLatencyUpdate &update) noexcept;
  static void applyDelay(dsp::DelayLine &delay_line, std::uint32_t channel,
                         std::uint32_t delay_samples, float *audio,
                         std::uint32_t frame_count) noexcept;

  const std::uint64_t identity_;
  Arena arena_;
  PipelineObserver pipeline_observer_ = nullptr;
  void *pipeline_observer_context_ = nullptr;
  HostTransport host_transport_{};
  HostTransport node_transport_{};
  bool host_transport_set_ = false;
  TelemetryRing telemetry_;
  std::array<InstanceSlot, kMaxInstances> instances_{};
  std::array<PipelineNode, kMaxPipelineNodes> pipeline_{};
  std::array<PipelineCompensation, kMaxPipelineNodes> pipeline_compensation_{};
  std::array<PipelineTapLatency, kMaxPipelineNodes> pipeline_tap_latency_{};
  std::array<std::uint32_t, kMaxPipelineNodes> pipeline_input_latency_{};
  std::array<std::uint32_t, kMaxPipelineNodes> pipeline_kernel_latencies_{};
  std::array<LatencyRange, kMaxPipelineNodes> pipeline_latency_ranges_{};
  std::array<std::uint32_t, 16> pipeline_output_delays_{};
  dsp::DelayLine pipeline_output_delay_line_;
  std::uint32_t pipeline_count_ = 0;
  std::uint32_t pipeline_latency_samples_ = 0;
  std::uint64_t pipeline_revision_ = 0;
  std::uint64_t asset_revision_ = 0;
  float sample_rate_ = 0.0F;
  float telemetry_rate_hz_ = 60.0F;
  std::uint32_t max_channels_ = 0;
  std::uint32_t max_frames_ = 0;
  GraphPlan graph_;
  std::uint64_t graph_offline_generation_ = 1u, graph_offline_prepared_ = 0u;
  et_graph_diagnostic graph_diagnostic_{
      ET_OK, ET_GRAPH_DIAGNOSTIC_GRAPH, 0u, ET_GRAPH_PATH_NONE, 0u, 0u};
  bool prepared_ = false;
  bool pipeline_configured_ = false;
  bool pipeline_latency_reserved_ = false;
  bool pipeline_delay_history_dirty_ = false;
};

// Fixed-size value for a synchronized handoff; contains no live kernel pointer.
class Engine::InstanceAssetSnapshot {
private:
  friend class Engine;
  const Engine *owner_ = nullptr;
  std::uint64_t identity_ = 0u;
  AssetPreparer preparer_ = nullptr;
  PrepareInfo prepare_info_{};
  et_instance instance_ = 0u;
  std::uint64_t revision_ = 0u;
  std::uint32_t slot_ = 0u, capacity_ = 0u, max_channels_ = 0u;
};

// Exclusive access must be handed back to control after apply (including failure).
// Destruction, reclaim and reuse may free large banks and belong off audio.
class Engine::InstanceAssetUpdate {
public:
  InstanceAssetUpdate() = default;
  InstanceAssetUpdate(const InstanceAssetUpdate &) = delete;
  InstanceAssetUpdate &operator=(const InstanceAssetUpdate &) = delete;
  void reclaim() noexcept {
    asset_.reset();
    snapshot_ = {};
    ready_ = false;
  }
  [[nodiscard]] bool hasRetiredAsset() const noexcept { return !ready_ && asset_ != nullptr; }
  [[nodiscard]] bool hasPreparationError() const noexcept {
    return ready_ && asset_ && asset_->hasPreparationError();
  }

private:
  friend class Engine;
  InstanceAssetSnapshot snapshot_;
  std::unique_ptr<PreparedAsset> asset_;
  bool ready_ = false;
};

// Fixed-size value for caller-owned, synchronized transfer to the preparation thread.
class Engine::PipelineLatencySnapshot {
  friend class Engine;
  const Engine *owner_ = nullptr;
  std::uint64_t revision_ = 0;
  std::array<PipelineNode, kMaxPipelineNodes> nodes_{};
  std::array<std::uint32_t, kMaxPipelineNodes> latencies_{};
  std::uint32_t node_count_ = 0;
  std::uint32_t channel_count_ = 0;
};

// Construct, prepare, reuse and destroy off the audio thread. A successful apply leaves
// retired storage here; the caller must transfer ownership back before reclaiming it.
class Engine::PipelineLatencyUpdate {
public:
  PipelineLatencyUpdate() = default;
  PipelineLatencyUpdate(const PipelineLatencyUpdate &) = delete;
  PipelineLatencyUpdate &operator=(const PipelineLatencyUpdate &) = delete;
  [[nodiscard]] std::uint32_t plannedLatency() const noexcept { return latency_; }

private:
  friend class Engine;
  PipelineLatencySnapshot snapshot_;
  std::array<PipelineCompensation, kMaxPipelineNodes> compensation_{};
  std::array<PipelineTapLatency, kMaxPipelineNodes> tap_latency_{};
  std::array<std::uint32_t, kMaxPipelineNodes> input_latency_{};
  std::array<std::uint32_t, 16> output_delays_{};
  dsp::DelayLine output_delay_line_;
  std::uint32_t latency_ = 0;
  bool ready_ = false;
};

class Engine::PipelineTopologySnapshot {
  friend class Engine;
  PipelineLatencySnapshot routing_;
  std::array<LatencyRange, kMaxPipelineNodes> ranges_{};
  std::array<std::uint32_t, kMaxPipelineNodes> previous_{};
};

} // namespace effetune

#endif
