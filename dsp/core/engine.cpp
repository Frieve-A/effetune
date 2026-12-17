#include "engine.h"

#include "IRReverbPluginParams.h"
#include "VolumePluginParams.h"
#include "allocation_guard.h"
#include "registry.h"

#if defined(__EMSCRIPTEN__)
#include "effetune/dsp/denormal_noise.h"
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif
#endif

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <limits>
#include <utility>

#if !defined(__EMSCRIPTEN__) &&                                                                    \
    (defined(_M_IX86) || defined(_M_X64) || defined(__i386__) || defined(__x86_64__))
#include <xmmintrin.h>
#define ET_HAS_X86_MXCSR 1
#endif

namespace effetune {
namespace {

constexpr std::uint32_t kDescriptorHeaderBytes = 8;
constexpr std::uint32_t kDescriptorNodeBytes = 12;
constexpr std::uint32_t kIrDryEnabledIndex = 4u;
constexpr std::uint32_t kIrDryLevelIndex = 5u;
constexpr float kIrDrySilenceDb = -96.0F;
std::atomic<std::uint64_t> next_engine_identity{1u};

class ScopedDenormalFlush {
public:
  ScopedDenormalFlush() noexcept {
#if defined(ET_HAS_X86_MXCSR)
    previous_ = _mm_getcsr();
    constexpr unsigned int kFlushToZero = 1u << 15u;
    constexpr unsigned int kDenormalsAreZero = 1u << 6u;
    _mm_setcsr(previous_ | kFlushToZero | kDenormalsAreZero);
#endif
  }
  ~ScopedDenormalFlush() noexcept {
#if defined(ET_HAS_X86_MXCSR)
    _mm_setcsr(previous_);
#endif
  }
  ScopedDenormalFlush(const ScopedDenormalFlush &) = delete;
  ScopedDenormalFlush &operator=(const ScopedDenormalFlush &) = delete;

private:
#if defined(ET_HAS_X86_MXCSR)
  unsigned int previous_ = 0;
#endif
};

#if defined(__EMSCRIPTEN__)
template <bool Canonicalize>
void addDenormalNoise(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                      double time_seconds, float sample_rate) noexcept {
  const auto frame_origin =
      static_cast<std::uint64_t>(std::llround(time_seconds * static_cast<double>(sample_rate)));
  const float first =
      static_cast<float>(((frame_origin & 1u) == 0u) ? dsp::NyquistDenormalNoise::kAmplitude
                                                     : -dsp::NyquistDenormalNoise::kAmplitude);
  constexpr float limit =
      static_cast<float>(dsp::NyquistDenormalNoise::kMaximumOutputNoiseAmplitude);
#if defined(__wasm_simd128__)
  const auto alternating = wasm_f32x4_make(first, -first, first, -first);
#endif
  for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
    float *samples = audio + channel * frame_count;
    std::uint32_t frame = 0u;
#if defined(__wasm_simd128__)
#pragma clang loop unroll_count(4)
    for (; frame + 4u <= frame_count; frame += 4u) {
      auto input = wasm_v128_load(samples + frame);
      if constexpr (Canonicalize) {
        const auto quiet = wasm_f32x4_le(wasm_f32x4_abs(input), wasm_f32x4_splat(limit));
        input = wasm_v128_andnot(input, quiet);
      }
      wasm_v128_store(samples + frame, wasm_f32x4_add(input, alternating));
    }
#endif
    float noise = first;
    for (; frame < frame_count; ++frame) {
      float input = samples[frame];
      if constexpr (Canonicalize) {
        input = (input >= -limit && input <= limit) ? 0.0F : input;
      }
      samples[frame] = input + noise;
      noise = -noise;
    }
  }
}

void prepareDenormalProtectedInput(float *audio, std::uint32_t channel_count,
                                   std::uint32_t frame_count, double time_seconds,
                                   float sample_rate, bool add_noise) noexcept {
  if (add_noise) {
    addDenormalNoise<true>(audio, channel_count, frame_count, time_seconds, sample_rate);
    return;
  }
  constexpr float limit =
      static_cast<float>(dsp::NyquistDenormalNoise::kMaximumOutputNoiseAmplitude);
  for (std::uint32_t sample = 0u; sample < channel_count * frame_count; ++sample) {
    const float input = audio[sample];
    audio[sample] = (input >= -limit && input <= limit) ? 0.0F : input;
  }
}

bool requiresPostKernelDenormalNoise(const KernelDescriptor &descriptor) noexcept {
  // Its explicit cone integrator has an intentionally exact-silent equilibrium, while a
  // Nyquist input can excite the worst-case mechanical settings. Injecting at the output
  // preserves that equilibrium and still protects every downstream kernel.
  return std::strcmp(descriptor.typeName, "DynamicSaturationPlugin") == 0;
}
#endif

bool isGraphMutableType(const KernelDescriptor &descriptor) noexcept {
  return std::strcmp(descriptor.typeName, "VolumePlugin") == 0 ||
         std::strcmp(descriptor.typeName, "IRReverbPlugin") == 0;
}

bool isIrReverb(const KernelDescriptor &descriptor) noexcept {
  return std::strcmp(descriptor.typeName, "IRReverbPlugin") == 0;
}

bool isIrDrySilent(const std::array<float, 7> &parameters) noexcept {
  return parameters[kIrDryEnabledIndex] == 0.0F || parameters[kIrDryLevelIndex] <= kIrDrySilenceDb;
}

std::uint32_t readU32(const std::uint8_t *input) noexcept {
  return static_cast<std::uint32_t>(input[0]) | (static_cast<std::uint32_t>(input[1]) << 8u) |
         (static_cast<std::uint32_t>(input[2]) << 16u) |
         (static_cast<std::uint32_t>(input[3]) << 24u);
}

bool validChannelSpec(std::int8_t spec) noexcept {
  return spec == -2 || spec == -1 || (spec >= 0 && spec <= 15) || (spec >= 16 && spec <= 23);
}

bool validAssetInfo(const AssetBeginInfo &info, std::uint32_t capacity,
                    std::uint32_t max_channels) noexcept {
  return info.channels != 0u && info.channels <= 16u && info.frames != 0u && info.byteSize != 0u &&
         info.byteSize <= capacity && info.topology <= 4u && info.processingChannels != 0u &&
         info.processingChannels <= max_channels && info.footprintBytes >= info.byteSize &&
         info.footprintBytes <= capacity &&
         (info.headBlock == 0u || info.headBlock == 128u || info.headBlock == 256u ||
          info.headBlock == 512u || info.headBlock == 1024u) &&
         (info.rateDivider == 1u || info.rateDivider == 2u || info.rateDivider == 4u) &&
         (info.topology == 4u ? info.pathCount != 0u && info.pathCount <= 16u &&
                                    info.inputCount != 0u && info.inputCount <= 16u
                              : info.pathCount == 0u && info.inputCount == 0u);
}

} // namespace

Engine::Engine() noexcept
    : identity_(next_engine_identity.fetch_add(1u, std::memory_order_relaxed)) {}

Engine::~Engine() { destroyAllInstances(); }

void Engine::invalidatePipeline() noexcept {
  ++pipeline_revision_;
  pipeline_ = {};
  pipeline_compensation_ = {};
  pipeline_output_delays_ = {};
  pipeline_kernel_latencies_ = {};
  pipeline_output_delay_line_ = {};
  pipeline_count_ = 0u;
  pipeline_latency_samples_ = 0u;
  pipeline_configured_ = false;
  pipeline_latency_reserved_ = false;
  pipeline_delay_history_dirty_ = false;
}

void Engine::invalidateGraph() noexcept {
  invalidateOfflineGraph();
  releaseGraphOwnership();
  graph_ = GraphPlan{};
  graph_diagnostic_ = {ET_OK, ET_GRAPH_DIAGNOSTIC_GRAPH, 0u, ET_GRAPH_PATH_NONE, 0u, 0u};
}

void Engine::invalidateOfflineGraph() noexcept {
  ++graph_offline_generation_;
  graph_offline_prepared_ = 0u;
}

void Engine::releaseGraphOwnership() noexcept {
  for (InstanceSlot &slot : instances_) {
    slot.graphOwned = false;
    slot.graphInitialParametersValid = false;
  }
}

void Engine::installGraphOwnership() noexcept {
  for (std::uint32_t index = 0u; index < instances_.size(); ++index) {
    InstanceSlot &slot = instances_[index];
    if (slot.kernel == nullptr) {
      continue;
    }
    const et_instance handle = makeHandle(index, slot.generation);
    slot.graphOwned = graph_.references(handle);
    if (slot.graphOwned && slot.graphParametersValid) {
      slot.graphInitialParameters = slot.graphParameters;
      slot.graphInitialParametersValid = true;
    }
  }
}

bool Engine::graphUniformOutputLatency(const InstanceSlot &slot) const noexcept {
  if (!isIrReverb(*slot.descriptor)) {
    return true;
  }
  return slot.graphParametersValid &&
         slot.graphParameterCount == generated::IRReverbPluginParams::kFloatCount &&
         isIrDrySilent(slot.graphParameters);
}

bool Engine::graphRequiresActiveAsset(const InstanceSlot &slot) const noexcept {
  if (slot.kernel->assetCapacity(0u) == 0u) {
    return false;
  }
  constexpr std::array<const char *, 7> required_types{
      "FIRCrossoverPlugin", "FiveBandFIRPEQPlugin", "GroupDelayEqPlugin", "GroupDelayPEQPlugin",
      "HeadphoneEQPlugin",  "IRReverbPlugin",       "RoomEqPlugin"};
  for (const char *type_name : required_types) {
    if (std::strcmp(slot.descriptor->typeName, type_name) == 0) {
      return true;
    }
  }
  return false;
}

void Engine::resetGraphOwnedInstances() noexcept {
  for (InstanceSlot &slot : instances_) {
    if (!slot.graphOwned) {
      continue;
    }
    if (slot.graphInitialParametersValid) {
      static_cast<void>(slot.kernel->stageParameters(slot.graphInitialParameters.data(),
                                                     slot.graphParameterCount,
                                                     slot.descriptor->paramsHash));
      slot.kernel->applyPendingParameters();
      slot.graphParameters = slot.graphInitialParameters;
      slot.graphParametersValid = true;
    }
    slot.kernel->reset();
    slot.telemetrySequence = 0u;
    slot.telemetryFrames = 0.0;
  }
}

void Engine::resetPipelineDelayHistory() noexcept {
  for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
    pipeline_compensation_[index].inputDelayLine.reset();
    pipeline_compensation_[index].delayLine.reset();
  }
  pipeline_output_delay_line_.reset();
  pipeline_delay_history_dirty_ = false;
}

void Engine::applyDelay(dsp::DelayLine &delay_line, std::uint32_t channel,
                        std::uint32_t delay_samples, float *audio,
                        std::uint32_t frame_count) noexcept {
  for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
    delay_line.push(channel, audio[frame]);
    audio[frame] = delay_line.read(channel, delay_samples);
  }
}

et_status Engine::prepare(float sample_rate, std::uint32_t max_channels, std::uint32_t max_frames,
                          std::uint32_t telemetry_ring_bytes) noexcept {
  destroyAllInstances();
  prepared_ = false;
  invalidatePipeline();
  invalidateGraph();
  const et_status status =
      arena_.prepare(sample_rate, max_channels, max_frames, telemetry_ring_bytes);
  if (status != ET_OK) {
    return status;
  }
  sample_rate_ = sample_rate;
  max_channels_ = max_channels;
  max_frames_ = max_frames;
  telemetry_rate_hz_ = 60.0F;
  setHostTransport(nullptr);
  telemetry_.adopt(arena_.telemetryStorage(), arena_.telemetryCapacity());
  prepared_ = true;
  return ET_OK;
}

et_status Engine::reset() noexcept {
  if (!prepared_) {
    return ET_ERR_STATE;
  }
  arena_.clear();
  telemetry_.adopt(arena_.telemetryStorage(), arena_.telemetryCapacity());
  for (InstanceSlot &slot : instances_) {
    slot.assetRevision = ++asset_revision_;
    if (slot.kernel != nullptr && !slot.graphOwned) {
      slot.kernel->reset();
      slot.telemetrySequence = 0;
      slot.telemetryFrames = 0.0;
    }
  }
  resetGraphOwnedInstances();
  resetPipelineDelayHistory();
  invalidateOfflineGraph();
  graph_.reset();
  return ET_OK;
}

et_status Engine::resetGraph() noexcept {
  if (!prepared_ || !graph_.configured()) {
    return ET_ERR_STATE;
  }
  resetGraphOwnedInstances();
  invalidateOfflineGraph();
  graph_.reset();
  return ET_OK;
}

et_status Engine::setTelemetryRate(float rate_hz) noexcept {
  if (!prepared_) {
    return ET_ERR_STATE;
  }
  if (!std::isfinite(rate_hz) || rate_hz < 0.0F || rate_hz > 240.0F) {
    return ET_ERR_ARGS;
  }
  telemetry_rate_hz_ = rate_hz;
  for (InstanceSlot &slot : instances_) {
    slot.telemetryFrames = 0.0;
  }
  return ET_OK;
}

et_instance Engine::makeHandle(std::uint32_t slot, std::uint16_t generation) noexcept {
  return (static_cast<std::uint32_t>(generation) << 16u) | (slot + 1u);
}

Engine::InstanceSlot *Engine::findInstance(et_instance instance) noexcept {
  if (instance == 0u) {
    return nullptr;
  }
  const std::uint32_t encoded_slot = instance & 0xffffu;
  if (encoded_slot == 0u || encoded_slot > kMaxInstances) {
    return nullptr;
  }
  InstanceSlot &slot = instances_[encoded_slot - 1u];
  const std::uint16_t generation = static_cast<std::uint16_t>(instance >> 16u);
  return slot.kernel != nullptr && slot.generation == generation ? &slot : nullptr;
}

const Engine::InstanceSlot *Engine::findInstance(et_instance instance) const noexcept {
  return const_cast<Engine *>(this)->findInstance(instance);
}

#if defined(ET_ENABLE_TEST_KERNEL)
PluginKernel *Engine::instanceKernelForTesting(et_instance instance) noexcept {
  InstanceSlot *slot = findInstance(instance);
  return slot == nullptr ? nullptr : slot->kernel;
}

extern "C" PluginKernel *et_engine_instance_kernel_for_testing(Engine *engine,
                                                               et_instance instance) noexcept {
  return engine == nullptr ? nullptr : engine->instanceKernelForTesting(instance);
}
#endif

et_instance Engine::createInstance(const char *type_name) noexcept {
  const KernelDescriptor *descriptor = registry::find(type_name);
  return descriptor == nullptr ? 0 : createInstance(*descriptor);
}

et_instance Engine::createInstance(const KernelDescriptor &type) noexcept {
  const KernelDescriptor *descriptor = &type;
  if (!prepared_ || descriptor->objectSize > kKernelStorageBytes ||
      descriptor->objectAlignment > alignof(std::max_align_t)) {
    return 0;
  }

  for (std::uint32_t index = 0; index < kMaxInstances; ++index) {
    InstanceSlot &slot = instances_[index];
    if (slot.kernel != nullptr) {
      continue;
    }
    slot.descriptor = descriptor;
    const auto initialize_slot = [&]() -> et_instance {
      slot.kernel = descriptor->construct(slot.storage.data());
      if (slot.kernel == nullptr) {
        slot.descriptor = nullptr;
        return 0;
      }
      slot.tapId = 0;
      slot.telemetrySequence = 0;
      slot.telemetryFrames = 0.0;
      const et_instance handle = makeHandle(index, slot.generation);
      slot.kernel->setInstanceSalt(index);
      slot.kernel->setRandomSeed(0xeffe7a5eU ^ handle, 0U);
      slot.kernel->prepare({sample_rate_, max_channels_, max_frames_});
      if (!slot.kernel->preparedSuccessfully()) {
        destroySlot(slot);
        return 0;
      }
      slot.kernel->reset();
      return handle;
    };
#if defined(ET_ENABLE_LIFECYCLE_EXCEPTION_BOUNDARY)
    try {
      return initialize_slot();
    } catch (...) {
      if (slot.kernel != nullptr) {
        destroySlot(slot);
      } else {
        slot.descriptor = nullptr;
      }
      return 0;
    }
#else
    return initialize_slot();
#endif
  }
  return 0;
}

void Engine::destroySlot(InstanceSlot &slot) noexcept {
  if (slot.kernel != nullptr) {
    slot.assetRevision = ++asset_revision_;
    slot.descriptor->destroy(slot.kernel);
    slot.kernel = nullptr;
    slot.descriptor = nullptr;
    slot.tapId = 0;
    slot.analysisSource = 0;
    slot.telemetrySequence = 0;
    slot.telemetryFrames = 0.0;
    slot.graphParameters = {};
    slot.graphInitialParameters = {};
    slot.graphParameterCount = 0u;
    slot.graphParametersValid = false;
    slot.graphInitialParametersValid = false;
    slot.graphOwned = false;
    ++slot.generation;
    if (slot.generation == 0u) {
      slot.generation = 1u;
    }
  }
}

void Engine::destroyAllInstances() noexcept {
  for (InstanceSlot &slot : instances_) {
    destroySlot(slot);
  }
}

void Engine::destroyInstance(et_instance instance) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot != nullptr && !slot->graphOwned) {
    destroySlot(*slot);
    for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
      if (pipeline_[index].instance == instance) {
        invalidatePipeline();
        break;
      }
    }
  }
}

et_status Engine::setInstanceMidiEvents(et_instance instance, const et_midi_event *events,
                                        std::uint32_t count, std::uint32_t generation,
                                        std::uint32_t flags) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->setMidiEvents(events, count, generation, flags) : ET_ERR_ARGS;
}
et_status Engine::setInstanceMidiGain(et_instance instance, float gain) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->setMidiGain(gain) : ET_ERR_ARGS;
}
et_status Engine::setInstanceMidiMetering(et_instance instance, std::uint32_t enabled) noexcept {
  if (enabled > 1u)
    return ET_ERR_ARGS;
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->setMidiMetering(enabled != 0u) : ET_ERR_ARGS;
}
et_status Engine::setInstanceMidiChannelMix(et_instance instance, std::uint32_t channel,
                                            std::uint32_t action) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->setMidiChannelMix(channel, action) : ET_ERR_ARGS;
}
et_status Engine::setInstanceMidiTransportMap(et_instance instance,
                                              const et_midi_transport_point *points,
                                              std::uint32_t count) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  if (!slot)
    return ET_ERR_ARGS;
  const auto previous = slot->kernel->minimumMidiPreparationBpm();
  const auto status = slot->kernel->setMidiTransportMap(points, count);
  if (status == ET_OK && previous != slot->kernel->minimumMidiPreparationBpm())
    slot->assetRevision = ++asset_revision_;
  return status;
}
et_status Engine::setInstanceMidiTransport(et_instance instance, std::uint64_t frame,
                                           double seconds, double speed, double duration,
                                           std::uint32_t flags) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->setMidiTransport(frame, seconds, speed, duration, flags)
              : ET_ERR_ARGS;
}
et_status Engine::setInstanceMidiClock(et_instance instance, std::uint64_t frame,
                                       std::uint32_t generation, std::uint32_t flags) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->setMidiClock(frame, generation, flags) : ET_ERR_ARGS;
}
std::uint32_t Engine::instanceMidiState(et_instance instance) const noexcept {
  const auto *slot = findInstance(instance);
  return slot ? slot->kernel->midiState() : 0u;
}
std::uint64_t Engine::instanceMidiClock(et_instance instance) const noexcept {
  const auto *slot = findInstance(instance);
  return slot ? slot->kernel->midiClock() : 0u;
}
std::uint32_t Engine::instanceMidiGeneration(et_instance instance) const noexcept {
  const auto *slot = findInstance(instance);
  return slot ? slot->kernel->midiGeneration() : 0u;
}
std::uint32_t Engine::instanceMidiCheckpointSize(et_instance instance) const noexcept {
  const auto *slot = findInstance(instance);
  return slot ? slot->kernel->midiCheckpointSize() : 0u;
}
et_status Engine::writeInstanceMidiCheckpoint(et_instance instance, std::uint8_t *destination,
                                              std::uint32_t bytes) const noexcept {
  const auto *slot = findInstance(instance);
  return slot ? slot->kernel->writeMidiCheckpoint(destination, bytes) : ET_ERR_ARGS;
}
et_status Engine::readInstanceMidiCheckpoint(et_instance instance, const std::uint8_t *source,
                                             std::uint32_t bytes) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->readMidiCheckpoint(source, bytes) : ET_ERR_ARGS;
}
et_status Engine::resetInstance(et_instance instance) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  slot->assetRevision = ++asset_revision_;
  slot->kernel->reset();
  slot->telemetrySequence = 0;
  slot->telemetryFrames = 0.0;
  return ET_OK;
}

et_status Engine::streamBoundaryInstance(et_instance instance) noexcept {
  auto *slot = findInstance(instance);
  if (slot == nullptr)
    return ET_ERR_ARGS;
  if (slot->graphOwned)
    return ET_ERR_STATE;
  slot->kernel->streamBoundary();
  if (slot->kernel->streamBoundaryPending()) {
    if (telemetry_rate_hz_ <= 0.0F || telemetry_.capacity() == 0u) {
      slot->kernel->reset();
    } else {
      TelemetryWriter writer(telemetry_, slot->tapId, slot->telemetrySequence);
      slot->kernel->writeTelemetry(writer);
    }
  }
  return slot->kernel->streamBoundaryPending() ? ET_ERR_STATE : ET_OK;
}

std::uint32_t Engine::instanceLatency(et_instance instance) const noexcept {
  const InstanceSlot *slot = findInstance(instance);
  return slot == nullptr ? 0u : slot->kernel->latencySamples();
}

et_status Engine::setInstanceAnalysisSource(et_instance consumer, et_instance producer) noexcept {
  auto *target = findInstance(consumer);
  const auto *source = producer ? findInstance(producer) : nullptr;
  if (!target || (producer && !source))
    return ET_ERR_ARGS;
  const char *expected = nullptr;
  if (std::strcmp(target->descriptor->typeName, "SFZNotePlayerPlugin") == 0)
    expected = "NoteSpectrogramPlugin";
  else if (std::strcmp(target->descriptor->typeName, "SwingPlugin") == 0)
    expected = "RhythmAnalyzerPlugin";
  if (!expected || (source && std::strcmp(source->descriptor->typeName, expected) != 0))
    return ET_ERR_ARGS;
  if (target->graphOwned || (source && source->graphOwned))
    return ET_ERR_STATE;
  target->analysisSource = producer;
  return ET_OK;
}

et_status Engine::setInstanceTap(et_instance instance, std::uint32_t tap_id) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  slot->tapId = tap_id;
  slot->telemetrySequence = 0;
  return ET_OK;
}

et_status Engine::setInstanceSeed(et_instance instance, std::uint32_t seed_low,
                                  std::uint32_t seed_high) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  slot->kernel->setRandomSeed(seed_low, seed_high);
  return ET_OK;
}

et_status Engine::setInstanceParams(et_instance instance, const float *packed,
                                    std::uint32_t float_count, std::uint32_t params_hash,
                                    std::uint32_t offset_frames) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  if (offset_frames != 0u) {
    return ET_ERR_ARGS;
  }
  const et_status status = slot->kernel->stageParameters(packed, float_count, params_hash);
  if (status == ET_OK && isGraphMutableType(*slot->descriptor)) {
    std::memcpy(slot->graphParameters.data(), packed,
                static_cast<std::size_t>(float_count) * sizeof(float));
    slot->graphParameterCount = float_count;
    slot->graphParametersValid = true;
  }
  return status;
}

et_status Engine::setInstanceParamBytes(et_instance instance, const std::uint8_t *packed,
                                        std::uint32_t byte_count, std::uint32_t params_hash,
                                        std::uint32_t offset_frames) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  if (offset_frames != 0u || slot->descriptor->paramsByteCapacity == 0u ||
      byte_count > slot->descriptor->paramsByteCapacity ||
      (byte_count != 0u && packed == nullptr)) {
    return ET_ERR_ARGS;
  }
  if (params_hash != slot->descriptor->paramsHash) {
    return ET_ERR_HASH;
  }
  return slot->kernel->stageParameterBytes(packed, byte_count, params_hash);
}

std::uint8_t *Engine::beginInstanceAsset(et_instance instance, std::uint32_t asset_slot,
                                         const AssetBeginInfo &info,
                                         std::optional<double> minimumPhysicalBpm) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr || slot->graphOwned ||
      !validAssetInfo(info, slot->kernel->assetCapacity(asset_slot), max_channels_)) {
    return nullptr;
  }
  const auto minimum = minimumPhysicalBpm.value_or(slot->kernel->minimumMidiPreparationBpm());
  if (!std::isfinite(minimum) || minimum < 0)
    return nullptr;
  slot->assetRevision = ++asset_revision_;
  return slot->kernel->beginAssetWithContext(asset_slot, info,
                                             {sample_rate_, max_channels_, max_frames_, minimum});
}

et_status Engine::commitInstanceAsset(et_instance instance, std::uint32_t asset_slot,
                                      std::uint32_t byte_size, std::uint32_t format_tag) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr || byte_size == 0u) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  slot->assetRevision = ++asset_revision_;
  return slot->kernel->commitAsset(asset_slot, byte_size, format_tag);
}

void Engine::abortInstanceAsset(et_instance instance, std::uint32_t asset_slot) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot != nullptr && !slot->graphOwned) {
    slot->assetRevision = ++asset_revision_;
    slot->kernel->clearAsset(asset_slot);
  }
}

std::uint32_t Engine::instanceAssetState(et_instance instance,
                                         std::uint32_t asset_slot) const noexcept {
  const InstanceSlot *slot = findInstance(instance);
  return slot == nullptr ? static_cast<std::uint32_t>(ET_ASSET_STATE_NONE)
                         : slot->kernel->assetState(asset_slot);
}

et_status Engine::configureInstanceSampleStream(et_instance instance,
                                                std::uint64_t generation) noexcept {
  auto *slot = findInstance(instance);
  if (slot && slot->graphOwned && graph_.offlinePending())
    return ET_ERR_STATE;
  return slot ? slot->kernel->configureSampleStream(generation) : ET_ERR_ARGS;
}
et_status Engine::takeInstanceSampleRequests(et_instance instance, et_sfz_sample_request *requests,
                                             std::uint32_t capacity,
                                             std::uint32_t &count) noexcept {
  count = 0;
  auto *slot = findInstance(instance);
  return slot ? slot->kernel->takeSampleRequests(requests, capacity, count) : ET_ERR_ARGS;
}
et_status Engine::publishInstanceSamplePage(et_instance instance, std::uint64_t generation,
                                            std::uint32_t sample, std::uint64_t page,
                                            const float *pcm, std::uint32_t frames,
                                            std::uint32_t channels, std::uint32_t flags) noexcept {
  auto *slot = findInstance(instance);
  return slot ? slot->kernel->publishSamplePage(generation, sample, page, pcm, frames, channels,
                                                flags)
              : ET_ERR_ARGS;
}

PreparedAsset *Engine::validatedInstanceAssetUpdate(InstanceAssetUpdate &update) noexcept {
  const auto &snapshot = update.snapshot_;
  auto *slot = findInstance(snapshot.instance_);
  return update.ready_ && snapshot.owner_ == this && snapshot.identity_ == identity_ && slot &&
                 !slot->graphOwned && snapshot.revision_ == slot->assetRevision &&
                 snapshot.preparer_ == slot->kernel->assetPreparer(snapshot.slot_)
             ? update.asset_.get()
             : nullptr;
}
et_status Engine::configureInstanceAssetStream(InstanceAssetUpdate &update,
                                               std::uint64_t generation) noexcept {
  auto *asset = validatedInstanceAssetUpdate(update);
  return asset ? asset->configureSampleStream(generation) : ET_ERR_STATE;
}
et_status Engine::publishInstanceAssetSamplePage(InstanceAssetUpdate &update,
                                                 std::uint64_t generation, std::uint32_t sample,
                                                 std::uint64_t page, const float *pcm,
                                                 std::uint32_t frames, std::uint32_t channels,
                                                 std::uint32_t flags) noexcept {
  auto *asset = validatedInstanceAssetUpdate(update);
  return asset ? asset->publishSamplePage(generation, sample, page, pcm, frames, channels, flags)
               : ET_ERR_STATE;
}

et_status Engine::prefetchInstanceSamples(et_instance instance, const et_midi_event *events,
                                          std::uint32_t count, std::uint32_t generation,
                                          std::uint32_t window_frames,
                                          std::uint32_t flags) noexcept {
  auto *slot = findInstance(instance);
  return slot ? slot->kernel->prefetchSampleEvents(events, count, generation, window_frames, flags)
              : ET_ERR_ARGS;
}
et_status Engine::instanceStreamReadiness(et_instance instance, et_stream_readiness &out) noexcept {
  out = {};
  auto *slot = findInstance(instance);
  return slot ? slot->kernel->sampleStreamReadiness(out) : ET_ERR_ARGS;
}
et_status Engine::captureInstanceAssetSnapshot(et_instance instance, std::uint32_t asset_slot,
                                               InstanceAssetSnapshot &snapshot,
                                               std::optional<double> minimumPhysicalBpm) noexcept {
  snapshot = {};
  auto *slot = findInstance(instance);
  if (!slot)
    return ET_ERR_ARGS;
  if (slot->graphOwned)
    return ET_ERR_STATE;
  const auto preparer = slot->kernel->assetPreparer(asset_slot);
  if (!preparer)
    return ET_ERR_UNSUPPORTED;
  const auto minimum = minimumPhysicalBpm.value_or(slot->kernel->minimumMidiPreparationBpm());
  if (!std::isfinite(minimum) || minimum < 0)
    return ET_ERR_ARGS;
  slot->assetRevision = ++asset_revision_;
  snapshot.owner_ = this;
  snapshot.instance_ = instance;
  snapshot.identity_ = identity_;
  snapshot.revision_ = slot->assetRevision;
  snapshot.slot_ = asset_slot;
  snapshot.capacity_ = slot->kernel->assetCapacity(asset_slot);
  snapshot.max_channels_ = max_channels_;
  snapshot.preparer_ = preparer;
  snapshot.prepare_info_ = {sample_rate_, max_channels_, max_frames_, minimum,
                            slot->kernel->assetSliceOffset()};
  return ET_OK;
}

et_status Engine::prepareInstanceAssetUpdate(const InstanceAssetSnapshot &snapshot,
                                             const AssetBeginInfo &info,
                                             const std::uint8_t *payload, std::uint32_t byte_size,
                                             std::uint32_t format_tag,
                                             InstanceAssetUpdate &update) noexcept {
  update.reclaim();
  if (!snapshot.owner_ || !snapshot.preparer_)
    return ET_ERR_STATE;
  if (!payload || byte_size != info.byteSize ||
      !validAssetInfo(info, snapshot.capacity_, snapshot.max_channels_))
    return ET_ERR_ARGS;
  const auto status =
      snapshot.preparer_(snapshot.prepare_info_, info, payload, format_tag, update.asset_);
  if (status == ET_OK) {
    update.snapshot_ = snapshot;
    update.ready_ = true;
  }
  return status;
}

et_status Engine::prepareInstanceAssetClear(const InstanceAssetSnapshot &snapshot,
                                            InstanceAssetUpdate &update) noexcept {
  update.reclaim();
  if (!snapshot.owner_ || !snapshot.preparer_)
    return ET_ERR_STATE;
  const auto status = snapshot.preparer_(snapshot.prepare_info_, {}, nullptr, 0, update.asset_);
  if (status != ET_OK)
    return status;
  update.snapshot_ = snapshot;
  update.ready_ = true;
  return ET_OK;
}

et_status Engine::applyInstanceAssetUpdate(InstanceAssetUpdate &update,
                                           bool preserveResidentOnError) noexcept {
  allocation_guard::Scope allocation_scope;
  const auto &snapshot = update.snapshot_;
  auto *slot = findInstance(snapshot.instance_);
  if (!update.ready_ || snapshot.owner_ != this || snapshot.identity_ != identity_ || !slot ||
      slot->graphOwned || snapshot.revision_ != slot->assetRevision ||
      snapshot.preparer_ != slot->kernel->assetPreparer(snapshot.slot_))
    return ET_ERR_STATE;
  if (update.asset_) {
    if (preserveResidentOnError && update.asset_->hasPreparationError())
      return ET_ERR_ARGS;
    update.asset_->preserveResidentOnError = preserveResidentOnError;
  }
  const auto status = slot->kernel->exchangePreparedAsset(snapshot.slot_, update.asset_);
  if (status == ET_OK) {
    slot->assetRevision = ++asset_revision_;
    update.ready_ = false;
  }
  return status;
}

et_status Engine::validateProcessArgs(const float *audio, std::uint32_t channel_count,
                                      std::uint32_t frame_count,
                                      double time_seconds) const noexcept {
  if (!prepared_) {
    return ET_ERR_STATE;
  }
  if (audio == nullptr || channel_count == 0u || channel_count > max_channels_ ||
      frame_count == 0u || frame_count > max_frames_ || !std::isfinite(time_seconds)) {
    return ET_ERR_ARGS;
  }
  return ET_OK;
}

void Engine::maybeWriteTelemetry(InstanceSlot &slot, std::uint32_t frame_count,
                                 bool force) noexcept {
  if (telemetry_rate_hz_ <= 0.0F || telemetry_.capacity() == 0u) {
    return;
  }
  slot.telemetryFrames += frame_count;
  const double interval = static_cast<double>(sample_rate_) / telemetry_rate_hz_;
  if (!force && slot.telemetryFrames < interval) {
    return;
  }
  slot.telemetryFrames = std::fmod(slot.telemetryFrames, interval);
  TelemetryWriter writer(telemetry_, slot.tapId, slot.telemetrySequence);
  slot.kernel->writeTelemetry(writer);
}

void Engine::setHostTransport(const HostTransport *transport) noexcept {
  host_transport_set_ = transport != nullptr;
  if (transport == nullptr) {
    return;
  }
  HostTransport value = *transport;
  if (!std::isfinite(value.tempoBpm) || !(value.tempoBpm > 0.0)) {
    value.flags &= ~HostTransport::kTempoValid;
  }
  if (!std::isfinite(value.ppqPosition)) {
    value.flags &= ~HostTransport::kPositionValid;
  }
  if (!std::isfinite(value.barStartPpq)) {
    value.flags &= ~HostTransport::kBarStartValid;
  }
  if (value.timeSignatureNumerator == 0u || value.timeSignatureDenominator == 0u) {
    value.flags &= ~HostTransport::kTimeSignatureValid;
  }
  host_transport_ = value;
}

ProcessInfo Engine::nodeProcessInfo(double time_seconds, std::uint32_t input_latency) noexcept {
  return nodeProcessInfo(time_seconds, input_latency,
                         host_transport_set_ ? &host_transport_ : nullptr);
}
ProcessInfo Engine::nodeProcessInfo(double time_seconds, std::uint32_t input_latency,
                                    const HostTransport *captured) noexcept {
  if (!captured) {
    return {time_seconds};
  }
  node_transport_ = *captured;
  constexpr std::uint32_t kAdvancing =
      HostTransport::kPlaying | HostTransport::kTempoValid | HostTransport::kPositionValid;
  if ((node_transport_.flags & kAdvancing) == kAdvancing) {
    node_transport_.ppqPosition -= static_cast<double>(input_latency) * node_transport_.tempoBpm /
                                   (60.0 * static_cast<double>(sample_rate_));
  }
  return {time_seconds, &node_transport_};
}

et_status Engine::processOfflineSlot(InstanceSlot &slot, float *audio, std::uint32_t channel_count,
                                     std::uint32_t frame_count, const ProcessInfo &info,
                                     bool retry) noexcept {
  if (!retry)
    slot.kernel->applyPendingParameters();
#if defined(__EMSCRIPTEN__)
  const bool add_noise_after = requiresPostKernelDenormalNoise(*slot.descriptor);
  prepareDenormalProtectedInput(audio, channel_count, frame_count, info.timeSeconds, sample_rate_,
                                !add_noise_after);
#endif
  auto kernel_info = info;
  if (!slot.graphOwned && slot.analysisSource != 0u) {
    const auto *source = findInstance(slot.analysisSource);
    if (source && !source->graphOwned) {
      kernel_info.noteAnalysis = source->kernel->noteAnalysisView();
      kernel_info.rhythmAnalysis = source->kernel->rhythmAnalysisView();
    }
  }
  const auto status = slot.kernel->processOffline(audio, channel_count, frame_count, kernel_info);
  if (status != ET_OK) {
    // Terminal diagnostics are observable even though the failed audio block is not committed.
    // A sample-page retry must retain its transaction without duplicate telemetry.
    if (status < 0)
      maybeWriteTelemetry(slot, frame_count, true);
    return status;
  }
#if defined(__EMSCRIPTEN__)
  if (add_noise_after)
    addDenormalNoise<false>(audio, channel_count, frame_count, info.timeSeconds, sample_rate_);
#endif
  maybeWriteTelemetry(slot, frame_count);
  return ET_OK;
}

void Engine::processSlot(InstanceSlot &slot, float *audio, std::uint32_t channel_count,
                         std::uint32_t frame_count, const ProcessInfo &info,
                         et_instance pipeline_instance) noexcept {
  slot.kernel->applyPendingParameters();
  const bool observed = pipeline_instance != 0u && pipeline_observer_ != nullptr;
  const auto latency = observed ? slot.kernel->latencySamples() : 0u;
  if (observed) {
    pipeline_observer_(pipeline_observer_context_, pipeline_instance, audio, channel_count,
                       frame_count, latency, true);
  }
#if defined(__EMSCRIPTEN__)
  const bool add_noise_after = requiresPostKernelDenormalNoise(*slot.descriptor);
  prepareDenormalProtectedInput(audio, channel_count, frame_count, info.timeSeconds, sample_rate_,
                                !add_noise_after);
#endif
  auto kernel_info = info;
  if (!slot.graphOwned && slot.analysisSource != 0u) {
    const auto *source = findInstance(slot.analysisSource);
    if (source && !source->graphOwned) {
      kernel_info.noteAnalysis = source->kernel->noteAnalysisView();
      kernel_info.rhythmAnalysis = source->kernel->rhythmAnalysisView();
    }
  }
  slot.kernel->process(audio, channel_count, frame_count, kernel_info);
#if defined(__EMSCRIPTEN__)
  if (add_noise_after) {
    addDenormalNoise<false>(audio, channel_count, frame_count, info.timeSeconds, sample_rate_);
  }
#endif
  maybeWriteTelemetry(slot, frame_count);
  if (observed) {
    pipeline_observer_(pipeline_observer_context_, pipeline_instance, audio, channel_count,
                       frame_count, latency, false);
  }
}

et_status Engine::processInstance(et_instance instance, float *audio, std::uint32_t channel_count,
                                  std::uint32_t frame_count, double time_seconds) noexcept {
  ScopedDenormalFlush denormalScope;
  const et_status validation = validateProcessArgs(audio, channel_count, frame_count, time_seconds);
  if (validation != ET_OK) {
    return validation;
  }
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  if (slot->graphOwned) {
    return ET_ERR_STATE;
  }
  allocation_guard::Scope allocation_scope;
  processSlot(*slot, audio, channel_count, frame_count, nodeProcessInfo(time_seconds, 0u));
  return ET_OK;
}

et_status Engine::readInstanceRuntimeEvent(et_instance instance,
                                           RuntimeEventState &state) const noexcept {
  const InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  slot->kernel->readRuntimeEvent(state);
  return ET_OK;
}

#if defined(ET_DEBUG_STATE)
et_status Engine::readInstanceDebugState(et_instance instance,
                                         DebugStateSnapshot &state) const noexcept {
  const InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  return slot->kernel->readDebugState(state) ? ET_OK : ET_ERR_UNSUPPORTED;
}

et_status Engine::readInstanceDebugStateV2(et_instance instance,
                                           DebugStateSnapshotV2 &state) const noexcept {
  const InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  return slot->kernel->readDebugStateV2(state) ? ET_OK : ET_ERR_UNSUPPORTED;
}

et_status Engine::beginInstanceDebugObservation(et_instance instance,
                                                std::uint64_t &origin) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  return slot->kernel->beginDebugObservation(origin) ? ET_OK : ET_ERR_UNSUPPORTED;
}

et_status Engine::clearInstanceDebugDetectorObservation(et_instance instance) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (slot == nullptr) {
    return ET_ERR_ARGS;
  }
  return slot->kernel->clearDebugDetectorObservation() ? ET_OK : ET_ERR_UNSUPPORTED;
}
#endif

et_status Engine::parsePipeline(const std::uint8_t *descriptor, std::uint32_t descriptor_bytes,
                                PipelineLatencySnapshot &snapshot) const noexcept {
  if (!prepared_) {
    return ET_ERR_STATE;
  }
  if (descriptor == nullptr || descriptor_bytes < kDescriptorHeaderBytes) {
    return ET_ERR_DESC;
  }
  const std::uint32_t version = readU32(descriptor);
  const std::uint32_t node_count = readU32(descriptor + 4u);
  if (version != kPipelineDescriptorVersion || node_count > kMaxPipelineNodes ||
      descriptor_bytes != kDescriptorHeaderBytes + node_count * kDescriptorNodeBytes) {
    return ET_ERR_DESC;
  }

  std::array<PipelineNode, kMaxPipelineNodes> parsed{};
  for (std::uint32_t index = 0; index < node_count; ++index) {
    const std::uint8_t *record = descriptor + kDescriptorHeaderBytes + index * kDescriptorNodeBytes;
    PipelineNode node{};
    node.instance = readU32(record);
    node.enabled = record[4];
    node.inputBus = record[5];
    node.outputBus = record[6];
    node.channelSpec = static_cast<std::int8_t>(record[7]);
    node.sectionGate = record[8];
    const InstanceSlot *slot = findInstance(node.instance);
    if (node.enabled > 1u || node.sectionGate > 1u || node.inputBus >= Arena::kBusCount ||
        node.outputBus >= Arena::kBusCount || !validChannelSpec(node.channelSpec) ||
        record[9] != 0u || record[10] != 0u || record[11] != 0u || slot == nullptr ||
        slot->graphOwned) {
      return ET_ERR_DESC;
    }
    for (std::uint32_t prior = 0; prior < index; ++prior) {
      if (parsed[prior].instance == node.instance) {
        return ET_ERR_DESC;
      }
    }
    parsed[index] = node;
  }

  snapshot.owner_ = this;
  snapshot.revision_ = pipeline_revision_;
  snapshot.nodes_ = parsed;
  snapshot.node_count_ = node_count;
  snapshot.channel_count_ = max_channels_;
  for (std::uint32_t index = 0u; index < node_count; ++index) {
    snapshot.latencies_[index] = instanceLatency(parsed[index].instance);
  }
  return ET_OK;
}

et_status Engine::configurePipeline(const std::uint8_t *descriptor,
                                    std::uint32_t descriptor_bytes) noexcept {
  PipelineLatencySnapshot snapshot;
  const et_status parsed = parsePipeline(descriptor, descriptor_bytes, snapshot);
  if (parsed != ET_OK)
    return parsed;
  PipelineLatencyUpdate update;
  const et_status status = preparePipelineLatencyUpdate(snapshot, update);
  if (status != ET_OK) {
    return status;
  }
  pipeline_ = snapshot.nodes_;
  pipeline_compensation_ = std::move(update.compensation_);
  pipeline_tap_latency_ = update.tap_latency_;
  pipeline_input_latency_ = update.input_latency_;
  pipeline_kernel_latencies_ = snapshot.latencies_;
  pipeline_output_delays_ = update.output_delays_;
  pipeline_output_delay_line_ = std::move(update.output_delay_line_);
  pipeline_count_ = snapshot.node_count_;
  pipeline_latency_samples_ = update.latency_;
  ++pipeline_revision_;
  pipeline_configured_ = true;
  pipeline_latency_reserved_ = false;
  pipeline_delay_history_dirty_ = false;
  return ET_OK;
}

et_status Engine::capturePipelineLatencySnapshot(PipelineLatencySnapshot &snapshot) const noexcept {
  snapshot = {};
  if (!pipeline_configured_) {
    return ET_ERR_STATE;
  }
  snapshot.owner_ = this;
  snapshot.revision_ = pipeline_revision_;
  snapshot.nodes_ = pipeline_;
  snapshot.node_count_ = pipeline_count_;
  snapshot.channel_count_ = max_channels_;
  for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
    snapshot.latencies_[index] = instanceLatency(pipeline_[index].instance);
  }
  return ET_OK;
}

et_status Engine::planPipelineLatency(const PipelineLatencySnapshot &snapshot,
                                      PipelineLatencyUpdate &update) noexcept {
  update.ready_ = false;
  update.latency_ = 0u;
  for (auto &compensation : update.compensation_) {
    compensation.inputDelays = {};
    compensation.targets = {};
    compensation.delays = {};
  }
  update.tap_latency_ = {};
  update.input_latency_ = {};
  update.output_delays_ = {};
  if (snapshot.owner_ == nullptr) {
    return ET_ERR_STATE;
  }
  std::array<std::array<std::uint32_t, 16>, Arena::kBusCount> latency{};
  std::array<std::array<bool, 16>, Arena::kBusCount> has_content{};
  auto &compensation = update.compensation_;
  auto &output_delays = update.output_delays_;

  for (std::uint32_t channel = 0u; channel < snapshot.channel_count_; ++channel) {
    has_content[0][channel] = true;
  }

  for (std::uint32_t index = 0u; index < snapshot.node_count_; ++index) {
    const PipelineNode &node = snapshot.nodes_[index];
    if (node.enabled == 0u || node.sectionGate == 0u) {
      continue;
    }

    std::uint32_t first_channel = 0u;
    std::uint32_t routed_channels = snapshot.channel_count_;
    if (node.channelSpec != -2) {
      routed_channels = node.channelSpec == -1 || node.channelSpec >= 16 ? 2u : 1u;
      if (node.channelSpec >= 16) {
        first_channel = static_cast<std::uint32_t>(node.channelSpec - 16) * 2u;
      } else if (node.channelSpec >= 0) {
        first_channel = static_cast<std::uint32_t>(node.channelSpec);
      }
    }
    if (first_channel + routed_channels > snapshot.channel_count_) {
      continue;
    }

    const std::uint32_t plugin_latency = snapshot.latencies_[index];
    std::uint32_t input_latency = 0u;
    for (std::uint32_t offset = 0u; offset < routed_channels; ++offset) {
      const std::uint32_t channel = first_channel + offset;
      if (has_content[node.inputBus][channel] && latency[node.inputBus][channel] > input_latency) {
        input_latency = latency[node.inputBus][channel];
      }
    }
    if (plugin_latency > std::numeric_limits<std::uint32_t>::max() - input_latency) {
      return ET_ERR_DESC;
    }
    const std::uint32_t incoming_latency = input_latency + plugin_latency;
    update.tap_latency_[index] = {input_latency, incoming_latency};
    update.input_latency_[index] = input_latency;
    for (std::uint32_t offset = 0u; offset < routed_channels; ++offset) {
      const std::uint32_t channel = first_channel + offset;
      const std::uint32_t channel_latency =
          has_content[node.inputBus][channel] ? latency[node.inputBus][channel] : 0u;
      const std::uint32_t input_delay = input_latency - channel_latency;
      compensation[index].inputDelays[channel] = input_delay;

      if (node.inputBus == node.outputBus) {
        latency[node.outputBus][channel] = incoming_latency;
        has_content[node.outputBus][channel] = true;
        continue;
      }

      if (!has_content[node.outputBus][channel]) {
        latency[node.outputBus][channel] = incoming_latency;
        has_content[node.outputBus][channel] = true;
        continue;
      }

      const std::uint32_t destination_latency = latency[node.outputBus][channel];
      if (destination_latency < incoming_latency) {
        const std::uint32_t delay = incoming_latency - destination_latency;
        compensation[index].targets[channel] = DelayTarget::Destination;
        compensation[index].delays[channel] = delay;
        latency[node.outputBus][channel] = incoming_latency;
      } else if (incoming_latency < destination_latency) {
        const std::uint32_t delay = destination_latency - incoming_latency;
        compensation[index].targets[channel] = DelayTarget::Incoming;
        compensation[index].delays[channel] = delay;
      }
    }
  }

  std::uint32_t total_latency = 0u;
  for (std::uint32_t channel = 0u; channel < snapshot.channel_count_; ++channel) {
    if (has_content[0][channel] && latency[0][channel] > total_latency) {
      total_latency = latency[0][channel];
    }
  }
  for (std::uint32_t channel = 0u; channel < snapshot.channel_count_; ++channel) {
    const std::uint32_t channel_latency = has_content[0][channel] ? latency[0][channel] : 0u;
    output_delays[channel] = total_latency - channel_latency;
  }

  update.latency_ = total_latency;
  for (auto &tap : update.tap_latency_) {
    tap.input = total_latency > tap.input ? total_latency - tap.input : 0;
    tap.output = total_latency > tap.output ? total_latency - tap.output : 0;
  }
  update.snapshot_ = snapshot;
  update.ready_ = true;
  return ET_OK;
}

et_status Engine::preparePipelineLatencyUpdate(const PipelineLatencySnapshot &snapshot,
                                               PipelineLatencyUpdate &update) noexcept {
  // Reuse and destruction are non-real-time operations, even after a failed prepare.
  update.compensation_ = {};
  update.output_delay_line_ = {};
  const et_status status = planPipelineLatency(snapshot, update);
  if (status != ET_OK)
    return status;
  update.ready_ = false;
  const auto prepare = [&](dsp::DelayLine &line, const auto &delays) noexcept {
    const auto maximum = *std::max_element(delays.begin(), delays.end());
    return maximum == 0u || line.prepareNothrow(snapshot.channel_count_, maximum);
  };
  for (std::uint32_t index = 0u; index < snapshot.node_count_; ++index) {
    auto &compensation = update.compensation_[index];
    if (!prepare(compensation.inputDelayLine, compensation.inputDelays) ||
        !prepare(compensation.delayLine, compensation.delays))
      return ET_ERR_OOM;
  }
  if (!prepare(update.output_delay_line_, update.output_delays_))
    return ET_ERR_OOM;
  update.ready_ = true;
  return ET_OK;
}

et_status Engine::applyPipelineLatencyUpdate(PipelineLatencyUpdate &update) noexcept {
  allocation_guard::Scope allocation_scope;
  const PipelineLatencySnapshot &snapshot = update.snapshot_;
  if (!pipeline_configured_ || !update.ready_ || snapshot.owner_ != this ||
      snapshot.revision_ != pipeline_revision_) {
    return ET_ERR_STATE;
  }
  for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
    if (snapshot.latencies_[index] != instanceLatency(pipeline_[index].instance)) {
      return ET_ERR_STATE;
    }
  }

  const auto adopt_storage = [](dsp::DelayLine &active, dsp::DelayLine &prepared) noexcept {
    if (prepared.channelCount() != 0u &&
        (active.channelCount() == 0u || prepared.maxDelaySamples() > active.maxDelaySamples())) {
      prepared.copyHistoryFrom(active);
      active.swap(prepared);
    }
  };
  for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
    auto &active = pipeline_compensation_[index];
    auto &next = update.compensation_[index];
    adopt_storage(active.inputDelayLine, next.inputDelayLine);
    active.inputDelays = next.inputDelays;
    adopt_storage(active.delayLine, next.delayLine);
    for (std::uint32_t channel = 0u; channel < max_channels_; ++channel) {
      if (active.targets[channel] != next.targets[channel]) {
        // A changed merge target represents a different signal, not reusable history.
        active.delayLine.clearChannel(channel);
      }
    }
    active.targets = next.targets;
    active.delays = next.delays;
  }
  adopt_storage(pipeline_output_delay_line_, update.output_delay_line_);
  pipeline_output_delays_ = update.output_delays_;
  pipeline_latency_samples_ = update.latency_;
  pipeline_tap_latency_ = update.tap_latency_;
  pipeline_input_latency_ = update.input_latency_;
  pipeline_kernel_latencies_ = snapshot.latencies_;
  ++pipeline_revision_;
  update.ready_ = false;
  return ET_OK;
}

et_status Engine::refreshPipelineLatency() noexcept {
  PipelineLatencySnapshot snapshot;
  const et_status captured = capturePipelineLatencySnapshot(snapshot);
  if (captured != ET_OK || snapshot.latencies_ == pipeline_kernel_latencies_) {
    return captured;
  }
  PipelineLatencyUpdate update;
  const et_status prepared = preparePipelineLatencyUpdate(snapshot, update);
  return prepared == ET_OK ? applyPipelineLatencyUpdate(update) : prepared;
}

et_status Engine::reservePipelineLatency() noexcept {
  PipelineLatencySnapshot snapshot;
  et_status status = capturePipelineLatencySnapshot(snapshot);
  if (status != ET_OK)
    return status;
  PipelineLatencyUpdate update;
  status = planPipelineLatency(snapshot, update);
  if (status != ET_OK)
    return status;

  std::array<LatencyRange, kMaxPipelineNodes> ranges{};
  for (std::uint32_t index = 0; index < pipeline_count_; ++index) {
    const auto &node = pipeline_[index];
    if (node.enabled && node.sectionGate)
      ranges[index] = findInstance(node.instance)->kernel->latencyRange();
  }
  status = reserveLatencyStorage(snapshot, ranges, update);
  if (status == ET_OK)
    status = applyPipelineLatencyUpdate(update);
  if (status == ET_OK) {
    pipeline_latency_ranges_ = ranges;
    pipeline_latency_reserved_ = true;
  }
  return status;
}

et_status Engine::reserveLatencyStorage(const PipelineLatencySnapshot &snapshot,
                                        const std::array<LatencyRange, kMaxPipelineNodes> &ranges,
                                        PipelineLatencyUpdate &update) noexcept {
  std::uint32_t variation = 0u;
  bool uniform_chain = true;
  for (std::uint32_t index = 0; index < snapshot.node_count_; ++index) {
    const auto &node = snapshot.nodes_[index];
    if (!node.enabled || !node.sectionGate)
      continue;
    const auto range = ranges[index];
    const auto current = snapshot.latencies_[index];
    if (range.minimum > current || range.maximum < current ||
        range.maximum - range.minimum > std::numeric_limits<std::uint32_t>::max() - variation) {
      return ET_ERR_DESC;
    }
    variation += range.maximum - range.minimum;
    uniform_chain = uniform_chain && node.channelSpec == -2 && node.inputBus == node.outputBus;
  }
  // A path difference can change by at most the sum of kernel latency ranges.
  const auto reserve = [&](dsp::DelayLine &line, const auto &delays, bool can_vary) noexcept {
    const auto current = *std::max_element(delays.begin(), delays.end());
    const auto extra = can_vary ? variation : 0u;
    if (extra >= std::numeric_limits<std::uint32_t>::max() - current)
      return ET_ERR_DESC;
    const auto capacity = current + extra;
    return capacity == 0u || line.prepareNothrow(snapshot.channel_count_, capacity) ? ET_OK
                                                                                    : ET_ERR_OOM;
  };
  update.ready_ = false;
  for (std::uint32_t index = 0u; index < snapshot.node_count_; ++index) {
    const auto &node = snapshot.nodes_[index];
    if (!node.enabled || !node.sectionGate)
      continue;
    auto &compensation = update.compensation_[index];
    const bool multiple_channels = node.channelSpec == -2
                                       ? snapshot.channel_count_ > 1u
                                       : node.channelSpec == -1 || node.channelSpec >= 16;
    auto status = reserve(compensation.inputDelayLine, compensation.inputDelays,
                          multiple_channels && !uniform_chain);
    if (status != ET_OK)
      return status;
    status = reserve(compensation.delayLine, compensation.delays, node.inputBus != node.outputBus);
    if (status != ET_OK)
      return status;
  }
  const auto status = reserve(update.output_delay_line_, update.output_delays_, !uniform_chain);
  if (status != ET_OK)
    return status;
  update.ready_ = true;
  return ET_OK;
}

et_status Engine::capturePipelineTopology(const std::uint8_t *descriptor, std::uint32_t bytes,
                                          PipelineTopologySnapshot &snapshot) const noexcept {
  snapshot = {};
  const auto parsed = parsePipeline(descriptor, bytes, snapshot.routing_);
  if (parsed != ET_OK)
    return parsed;
  snapshot.previous_.fill(kMaxPipelineNodes);
  for (std::uint32_t i = 0; i < snapshot.routing_.node_count_; ++i) {
    const auto &next = snapshot.routing_.nodes_[i];
    const auto *nextInstance = findInstance(next.instance);
    snapshot.ranges_[i] = nextInstance->kernel->latencyRange();
    for (std::uint32_t j = 0; j < pipeline_count_; ++j) {
      const auto &old = pipeline_[j];
      const auto *oldInstance = findInstance(old.instance);
      const bool sameNode =
          old.instance == next.instance ||
          (oldInstance && nextInstance->tapId != 0 && oldInstance->tapId == nextInstance->tapId);
      if (sameNode && old.inputBus == next.inputBus && old.outputBus == next.outputBus &&
          old.channelSpec == next.channelSpec && old.enabled && old.sectionGate && next.enabled &&
          next.sectionGate) {
        snapshot.previous_[i] = j;
        break;
      }
    }
  }
  return ET_OK;
}

et_status Engine::preparePipelineTopology(const PipelineTopologySnapshot &snapshot,
                                          PipelineLatencyUpdate &update) noexcept {
  update.compensation_ = {};
  update.output_delay_line_ = {};
  const auto status = planPipelineLatency(snapshot.routing_, update);
  return status == ET_OK ? reserveLatencyStorage(snapshot.routing_, snapshot.ranges_, update)
                         : status;
}

et_status Engine::publishPipelineTopology(const PipelineTopologySnapshot &snapshot,
                                          PipelineLatencyUpdate &update) noexcept {
  allocation_guard::Scope guard;
  const auto &routing = snapshot.routing_;
  if (!update.ready_ || routing.owner_ != this || update.snapshot_.owner_ != this ||
      routing.revision_ != pipeline_revision_ || update.snapshot_.revision_ != pipeline_revision_ ||
      update.snapshot_.node_count_ != routing.node_count_)
    return ET_ERR_STATE;
  for (std::uint32_t i = 0; i < routing.node_count_; ++i) {
    const auto &node = routing.nodes_[i];
    const auto &planned = update.snapshot_.nodes_[i];
    if (planned.instance != node.instance || planned.inputBus != node.inputBus ||
        planned.outputBus != node.outputBus || planned.enabled != node.enabled ||
        planned.sectionGate != node.sectionGate || planned.channelSpec != node.channelSpec ||
        update.snapshot_.latencies_[i] != routing.latencies_[i] || !findInstance(node.instance) ||
        instanceLatency(node.instance) != routing.latencies_[i])
      return ET_ERR_STATE;
  }
  const auto preserve = [](dsp::DelayLine &next, dsp::DelayLine &previous) noexcept {
    if (!next.channelCount() || !previous.channelCount())
      return;
    if (next.maxDelaySamples() <= previous.maxDelaySamples())
      next.swap(previous);
    else
      next.copyHistoryFrom(previous);
  };
  for (std::uint32_t i = 0; i < routing.node_count_; ++i) {
    const auto j = snapshot.previous_[i];
    if (j == kMaxPipelineNodes)
      continue;
    auto &next = update.compensation_[i];
    auto &previous = pipeline_compensation_[j];
    preserve(next.inputDelayLine, previous.inputDelayLine);
    preserve(next.delayLine, previous.delayLine);
    for (std::uint32_t ch = 0; ch < max_channels_; ++ch)
      if (next.targets[ch] != previous.targets[ch])
        next.delayLine.clearChannel(ch);
  }
  preserve(update.output_delay_line_, pipeline_output_delay_line_);
  pipeline_compensation_.swap(update.compensation_);
  pipeline_output_delay_line_.swap(update.output_delay_line_);
  pipeline_ = routing.nodes_;
  pipeline_count_ = routing.node_count_;
  pipeline_tap_latency_ = update.tap_latency_;
  pipeline_input_latency_ = update.input_latency_;
  pipeline_kernel_latencies_ = routing.latencies_;
  pipeline_latency_ranges_ = snapshot.ranges_;
  pipeline_output_delays_ = update.output_delays_;
  pipeline_latency_samples_ = update.latency_;
  pipeline_latency_reserved_ = true;
  pipeline_configured_ = true;
  ++pipeline_revision_;
  update.ready_ = false;
  return ET_OK;
}

bool Engine::topologyNeedsGate(const PipelineTopologySnapshot &snapshot,
                               const PipelineLatencyUpdate &update) const noexcept {
  if (update.latency_ != pipeline_latency_samples_ ||
      update.output_delays_ != pipeline_output_delays_)
    return true;
  std::array<bool, kMaxPipelineNodes> retained{};
  const auto hasDelay = [](const auto &delays) {
    return std::any_of(delays.begin(), delays.end(), [](auto delay) { return delay != 0; });
  };
  for (std::uint32_t i = 0; i < snapshot.routing_.node_count_; ++i) {
    const auto j = snapshot.previous_[i];
    const auto &next = update.compensation_[i];
    if (j == kMaxPipelineNodes) {
      if (snapshot.routing_.nodes_[i].enabled && snapshot.routing_.nodes_[i].sectionGate &&
          snapshot.routing_.latencies_[i] != 0)
        return true;
      if (hasDelay(next.inputDelays) || std::find(next.targets.begin(), next.targets.end(),
                                                  DelayTarget::Destination) != next.targets.end())
        return true;
    } else {
      retained[j] = true;
      const auto &prev = pipeline_compensation_[j];
      if (prev.inputDelays != next.inputDelays || prev.targets != next.targets ||
          prev.delays != next.delays)
        return true;
    }
  }
  for (std::uint32_t i = 0; i < pipeline_count_; ++i) {
    if (!retained[i] && (hasDelay(pipeline_compensation_[i].inputDelays) ||
                         hasDelay(pipeline_compensation_[i].delays)))
      return true;
  }
  return false;
}

Engine::LatencyChange Engine::pipelineLatencyChange() const noexcept {
  for (std::uint32_t i = 0; i < pipeline_count_; ++i) {
    if (pipeline_kernel_latencies_[i] == instanceLatency(pipeline_[i].instance))
      continue;
    PipelineLatencySnapshot snapshot;
    PipelineLatencyUpdate candidate;
    if (capturePipelineLatencySnapshot(snapshot) != ET_OK ||
        planPipelineLatency(snapshot, candidate) != ET_OK)
      return LatencyChange::Gate;
    if (candidate.latency_ != pipeline_latency_samples_ ||
        candidate.output_delays_ != pipeline_output_delays_)
      return LatencyChange::Gate;
    for (std::uint32_t j = 0; j < pipeline_count_; ++j) {
      const auto &before = pipeline_compensation_[j], &after = candidate.compensation_[j];
      if (before.inputDelays != after.inputDelays || before.targets != after.targets ||
          before.delays != after.delays)
        return LatencyChange::Gate;
    }
    return LatencyChange::Refresh;
  }
  return LatencyChange::None;
}

et_status Engine::refreshPipelineLatencyRealtime() noexcept {
  allocation_guard::Scope allocation_scope;
  if (!pipeline_latency_reserved_)
    return ET_ERR_STATE;
  PipelineLatencySnapshot snapshot;
  const et_status captured = capturePipelineLatencySnapshot(snapshot);
  if (captured != ET_OK || snapshot.latencies_ == pipeline_kernel_latencies_)
    return captured;
  for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
    const auto &node = pipeline_[index];
    if (!node.enabled || !node.sectionGate)
      continue;
    const auto range = pipeline_latency_ranges_[index];
    if (snapshot.latencies_[index] < range.minimum || snapshot.latencies_[index] > range.maximum)
      return ET_ERR_STATE;
  }
  // This temporary owns no storage, including when it leaves scope after apply.
  PipelineLatencyUpdate update;
  const et_status planned = planPipelineLatency(snapshot, update);
  if (planned != ET_OK)
    return planned;
  const auto fits = [&](const dsp::DelayLine &line, const auto &delays) noexcept {
    const auto maximum = *std::max_element(delays.begin(), delays.end());
    return maximum == 0u ||
           (line.channelCount() == max_channels_ && line.maxDelaySamples() >= maximum);
  };
  for (std::uint32_t index = 0u; index < pipeline_count_; ++index) {
    const auto &active = pipeline_compensation_[index];
    const auto &next = update.compensation_[index];
    if (!fits(active.inputDelayLine, next.inputDelays) || !fits(active.delayLine, next.delays))
      return ET_ERR_STATE;
  }
  if (!fits(pipeline_output_delay_line_, update.output_delays_))
    return ET_ERR_STATE;
  return applyPipelineLatencyUpdate(update);
}

bool Engine::pipelineTapLatency(et_instance instance, PipelineTapLatency &latency) const noexcept {
  if (!pipeline_configured_)
    return false;
  for (std::uint32_t i = 0; i < pipeline_count_; ++i) {
    if (pipeline_[i].instance == instance && pipeline_[i].enabled && pipeline_[i].sectionGate) {
      latency = pipeline_tap_latency_[i];
      return true;
    }
  }
  return false;
}

void Engine::tracePipelineOutputs(et_instance send, RoutedTaps &taps) const noexcept {
  taps = {};
  if (!pipeline_configured_)
    return;
  // Walk the actual compensated graph backwards. Each channel carries the
  // longest remaining path to the local output and to the stereo send tap.
  std::array<std::array<RoutedDelay, 16>, Arena::kBusCount> paths{};
  for (unsigned ch = 0; ch < max_channels_; ++ch)
    paths[0][ch].local = pipeline_output_delays_[ch];
  const auto merge = [](RoutedDelay &to, const RoutedDelay &from, unsigned delay = 0) {
    if (from.local >= 0)
      to.local = std::max(to.local, from.local + delay);
    if (from.network >= 0)
      to.network = std::max(to.network, from.network + delay);
  };
  for (unsigned i = pipeline_count_; i-- > 0;) {
    const auto &node = pipeline_[i];
    if (!node.enabled || !node.sectionGate)
      continue;
    const int spec = node.channelSpec;
    const unsigned first = spec >= 16  ? static_cast<unsigned>(spec - 16) * 2
                           : spec >= 0 ? static_cast<unsigned>(spec)
                                       : 0;
    const unsigned count = spec == -2 ? max_channels_ : spec == -1 || spec >= 16 ? 2 : 1;
    if (first + count > max_channels_)
      continue;
    auto &tap = taps[i];
    tap.instance = node.instance;
    const auto &action = pipeline_compensation_[i];
    for (unsigned ch = first; ch < first + count; ++ch) {
      auto &destination = paths[node.outputBus][ch];
      const auto previous = destination;
      // The kernel output is observed before its incoming merge delay.
      merge(tap.output, previous,
            action.targets[ch] == DelayTarget::Incoming ? action.delays[ch] : 0);
      destination = {};
      if (node.inputBus != node.outputBus)
        merge(destination, previous,
              action.targets[ch] == DelayTarget::Destination ? action.delays[ch] : 0);
    }
    // The input observation follows alignment. Only the upstream traversal crosses the delay.
    merge(tap.input, tap.output, pipeline_kernel_latencies_[i]);
    for (unsigned ch = first; ch < first + count; ++ch) {
      auto &source = paths[node.inputBus][ch];
      merge(source, tap.input, action.inputDelays[ch]);
      if (node.instance == send && ch - first < 2u)
        source.network = action.inputDelays[ch];
    }
    if (node.instance == send)
      tap.input.network = 0;
  }
}

et_status Engine::processPipeline(std::uint32_t channel_count, std::uint32_t frame_count,
                                  double time_seconds, std::uint32_t master_bypass) noexcept {
  ScopedDenormalFlush denormalScope;
  float *main_bus = arena_.combined();
  const et_status validation =
      validateProcessArgs(main_bus, channel_count, frame_count, time_seconds);
  if (validation != ET_OK) {
    return validation;
  }
  if (!pipeline_configured_) {
    return ET_ERR_STATE;
  }
  if (master_bypass != 0u) {
    if (pipeline_delay_history_dirty_) {
      resetPipelineDelayHistory();
    }
    return ET_OK;
  }

  pipeline_delay_history_dirty_ = true;
  allocation_guard::Scope allocation_scope;

  const std::uint32_t total_floats = channel_count * frame_count;
  for (std::uint32_t bus_index = 1; bus_index < Arena::kBusCount; ++bus_index) {
    std::memset(arena_.bus(bus_index), 0, total_floats * sizeof(float));
  }

  for (std::uint32_t index = 0; index < pipeline_count_; ++index) {
    const PipelineNode &node = pipeline_[index];
    if (node.enabled == 0u || node.sectionGate == 0u) {
      continue;
    }
    InstanceSlot *slot = findInstance(node.instance);
    if (slot == nullptr) {
      return ET_ERR_DESC;
    }
    float *input = arena_.bus(node.inputBus);
    float *output = arena_.bus(node.outputBus);
    PipelineCompensation &compensation = pipeline_compensation_[index];
    const ProcessInfo info = nodeProcessInfo(time_seconds, pipeline_input_latency_[index]);
    // Align only this processor's input. A send must leave its source bus intact.
    const auto align_input = [&](float *audio, std::uint32_t first_channel,
                                 std::uint32_t routed_channels) noexcept {
      if (compensation.inputDelayLine.channelCount() == 0u) {
        return;
      }
      for (std::uint32_t offset = 0u; offset < routed_channels; ++offset) {
        const std::uint32_t channel = first_channel + offset;
        applyDelay(compensation.inputDelayLine, channel, compensation.inputDelays[channel],
                   audio + offset * frame_count, frame_count);
      }
    };

    if (node.channelSpec == -2) {
      if (node.inputBus == node.outputBus) {
        align_input(input, 0u, channel_count);
        processSlot(*slot, input, channel_count, frame_count, info, node.instance);
      } else {
        float *routed = arena_.scratch(0);
        std::memcpy(routed, input, total_floats * sizeof(float));
        align_input(routed, 0u, channel_count);
        processSlot(*slot, routed, channel_count, frame_count, info, node.instance);
        for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
          float *target = output + channel * frame_count;
          float *source = routed + channel * frame_count;
          if (compensation.targets[channel] == DelayTarget::Destination) {
            applyDelay(compensation.delayLine, channel, compensation.delays[channel], target,
                       frame_count);
          } else if (compensation.targets[channel] == DelayTarget::Incoming) {
            applyDelay(compensation.delayLine, channel, compensation.delays[channel], source,
                       frame_count);
          }
          for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
            target[frame] += source[frame];
          }
        }
      }
      continue;
    }

    std::uint32_t first_channel = 0;
    std::uint32_t routed_channels = 1;
    if (node.channelSpec == -1) {
      routed_channels = 2;
    } else if (node.channelSpec >= 16) {
      first_channel = static_cast<std::uint32_t>(node.channelSpec - 16) * 2u;
      routed_channels = 2;
    } else {
      first_channel = static_cast<std::uint32_t>(node.channelSpec);
    }
    if (first_channel + routed_channels > channel_count) {
      continue;
    }

    float *routed = arena_.scratch(routed_channels == 2u ? 2u : 3u);
    for (std::uint32_t channel = 0; channel < routed_channels; ++channel) {
      std::memcpy(routed + channel * frame_count, input + (first_channel + channel) * frame_count,
                  frame_count * sizeof(float));
    }
    align_input(routed, first_channel, routed_channels);
    processSlot(*slot, routed, routed_channels, frame_count, info, node.instance);
    for (std::uint32_t channel = 0; channel < routed_channels; ++channel) {
      float *target = output + (first_channel + channel) * frame_count;
      float *source = routed + channel * frame_count;
      if (node.inputBus == node.outputBus) {
        std::memcpy(target, source, frame_count * sizeof(float));
      } else {
        if (compensation.targets[first_channel + channel] == DelayTarget::Destination) {
          applyDelay(compensation.delayLine, first_channel + channel,
                     compensation.delays[first_channel + channel], target, frame_count);
        } else if (compensation.targets[first_channel + channel] == DelayTarget::Incoming) {
          applyDelay(compensation.delayLine, first_channel + channel,
                     compensation.delays[first_channel + channel], source, frame_count);
        }
        for (std::uint32_t frame = 0; frame < frame_count; ++frame) {
          target[frame] += source[frame];
        }
      }
    }
  }
  for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
    const std::uint32_t delay = pipeline_output_delays_[channel];
    if (pipeline_output_delay_line_.channelCount() != 0u) {
      applyDelay(pipeline_output_delay_line_, channel, delay, main_bus + channel * frame_count,
                 frame_count);
    }
  }
  return ET_OK;
}

et_status Engine::configureGraph(const std::uint8_t *descriptor, std::uint32_t descriptor_bytes,
                                 bool offline_pipeline) noexcept {
  if (!prepared_) {
    graph_diagnostic_ = {
        ET_ERR_STATE, ET_GRAPH_DIAGNOSTIC_GRAPH, 0u, ET_GRAPH_PATH_DOCUMENT, 0u, 0u};
    return ET_ERR_STATE;
  }

  GraphPlan candidate;
#if defined(ET_ENABLE_LIFECYCLE_EXCEPTION_BOUNDARY)
  et_status status = ET_ERR_OOM;
  try {
    status = candidate.configure(*this, descriptor, descriptor_bytes, offline_pipeline);
  } catch (...) {
    status = ET_ERR_OOM;
  }
#else
  const et_status status =
      candidate.configure(*this, descriptor, descriptor_bytes, offline_pipeline);
#endif
  if (status != ET_OK) {
    graph_diagnostic_ = candidate.diagnostic();
    if (graph_diagnostic_.status == ET_OK) {
      graph_diagnostic_ = {status, ET_GRAPH_DIAGNOSTIC_GRAPH,    0u, ET_GRAPH_PATH_GRAPH_MEMORY,
                           0u,     GraphPlan::kMaxWorkspaceBytes};
    }
    return status;
  }
  invalidatePipeline();
  invalidateOfflineGraph();
  releaseGraphOwnership();
  graph_ = std::move(candidate);
  installGraphOwnership();
  resetGraphOwnedInstances();
  graph_.reset();
  graph_diagnostic_ = graph_.diagnostic();
  return ET_OK;
}

et_status Engine::setGraphInstanceParams(et_instance instance, const float *packed,
                                         std::uint32_t float_count, std::uint32_t params_hash,
                                         std::uint32_t changed_index) noexcept {
  InstanceSlot *slot = findInstance(instance);
  if (!graph_.configured() || slot == nullptr || !slot->graphOwned || graph_.offlinePending()) {
    return ET_ERR_STATE;
  }
  const std::uint32_t node_index = graph_.originalIndex(instance);
  const auto reject = [&](std::uint32_t path) {
    graph_diagnostic_ = {
        ET_ERR_GRAPH_UNSUPPORTED_CAPABILITY, ET_GRAPH_DIAGNOSTIC_NODE, node_index, path, 0u, 0u};
    return ET_ERR_GRAPH_UNSUPPORTED_CAPABILITY;
  };
  if (packed == nullptr || params_hash != slot->descriptor->paramsHash ||
      float_count != slot->descriptor->paramsFloatCount || changed_index >= float_count ||
      !slot->graphParametersValid || slot->graphParameterCount != float_count) {
    return reject(ET_GRAPH_PATH_NODE_INSTANCE);
  }

  const bool volume = std::strcmp(slot->descriptor->typeName, "VolumePlugin") == 0;
  const bool ir_reverb = isIrReverb(*slot->descriptor);
  if ((!volume || changed_index != 0u || params_hash != generated::VolumePluginParams::kHash ||
       float_count != generated::VolumePluginParams::kFloatCount) &&
      (!ir_reverb || (changed_index != kIrDryEnabledIndex && changed_index != kIrDryLevelIndex) ||
       params_hash != generated::IRReverbPluginParams::kHash ||
       float_count != generated::IRReverbPluginParams::kFloatCount)) {
    return reject(ET_GRAPH_PATH_NODE_INSTANCE);
  }
  for (std::uint32_t index = 0u; index < float_count; ++index) {
    if (index != changed_index && packed[index] != slot->graphParameters[index]) {
      return reject(ET_GRAPH_PATH_NODE_INSTANCE);
    }
  }
  if (ir_reverb && slot->kernel->latencySamples() != 0u) {
    std::array<float, 7> next_parameters{};
    std::memcpy(next_parameters.data(), packed,
                static_cast<std::size_t>(float_count) * sizeof(float));
    const bool was_silent = isIrDrySilent(slot->graphParameters);
    const bool is_silent = isIrDrySilent(next_parameters);
    if (was_silent != is_silent) {
      return reject(ET_GRAPH_PATH_NODE_LATENCY);
    }
  }

  const et_status status = slot->kernel->stageParameters(packed, float_count, params_hash);
  if (status != ET_OK) {
    return status;
  }
  std::memcpy(slot->graphParameters.data(), packed,
              static_cast<std::size_t>(float_count) * sizeof(float));
  graph_diagnostic_ = {ET_OK, ET_GRAPH_DIAGNOSTIC_GRAPH, 0u, ET_GRAPH_PATH_NONE, 0u, 0u};
  return ET_OK;
}

et_status Engine::processGraph(std::uint32_t channel_count, std::uint32_t frame_count,
                               double time_seconds) noexcept {
  ScopedDenormalFlush denormalScope;
  float *main_bus = arena_.combined();
  const et_status validation =
      validateProcessArgs(main_bus, channel_count, frame_count, time_seconds);
  if (validation != ET_OK) {
    return validation;
  }
  return graph_.process(*this, channel_count, frame_count, time_seconds);
}

et_status Engine::prepareOfflineGraph(std::uint64_t &generation) noexcept {
  generation = 0u;
  if (!graph_.configured() || graph_.offlinePending())
    return ET_ERR_STATE;
  graph_offline_prepared_ = 0;
  for (std::uint32_t index = 0; index < instances_.size(); ++index) {
    auto &slot = instances_[index];
    if (slot.kernel && graph_.references(makeHandle(index, slot.generation))) {
      const auto prepared = slot.kernel->prepareOfflineProcessing();
      if (prepared != ET_OK)
        return prepared;
    }
  }
#if defined(ET_ENABLE_LIFECYCLE_EXCEPTION_BOUNDARY)
  et_status status = ET_ERR_OOM;
  try {
    status = graph_.prepareOffline();
  } catch (...) {
    return ET_ERR_OOM;
  }
#else
  const auto status = graph_.prepareOffline();
#endif
  if (status == ET_OK) {
    graph_offline_prepared_ = ++graph_offline_generation_;
    generation = graph_offline_prepared_;
  }
  return status;
}

et_status Engine::processOfflineGraph(std::uint32_t channel_count, std::uint32_t frame_count,
                                      double time_seconds, std::uint64_t generation) noexcept {
  if (generation == 0u || generation != graph_offline_prepared_)
    return ET_ERR_STATE;
  ScopedDenormalFlush denormalScope;
  const auto validation =
      validateProcessArgs(arena_.combined(), channel_count, frame_count, time_seconds);
  if (validation != ET_OK)
    return validation;
  return graph_.processOffline(*this, channel_count, frame_count, time_seconds);
}

et_status Engine::copyGraphSnapshot(std::uint8_t *output,
                                    std::uint32_t output_bytes) const noexcept {
  const std::vector<std::uint8_t> &snapshot = graph_.snapshot();
  if (!graph_.configured()) {
    return ET_ERR_STATE;
  }
  if (output == nullptr || output_bytes < snapshot.size()) {
    return ET_ERR_ARGS;
  }
  std::memcpy(output, snapshot.data(), snapshot.size());
  return ET_OK;
}

} // namespace effetune
