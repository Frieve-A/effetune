#include "effetune/kernel.h"
#include "IRReverbPluginParams.h"
#include "RoomTuningReverbPluginParams.h"
#include "convolver_asset.h"
#include "effetune/dsp/halfband.h"
#include "nothrow_storage.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <limits>
#include <new>

namespace effetune::plugins::reverb {
namespace {

constexpr std::uint32_t kAssetSlot = 0u;
constexpr std::uint32_t kAssetCapacity = 32u * 1024u * 1024u;
constexpr std::uint32_t kAssetHeaderBytes = 32u;
constexpr std::uint32_t kAssetMagic = 0x31415445u;
constexpr std::uint32_t kAssetFormat = ET_ASSET_F32_MULTICH;
constexpr std::uint32_t kTopologyMono = 1u;
constexpr std::uint32_t kTopologyIndependent = 2u;
constexpr std::uint32_t kTopologyTrueStereo = 3u;
constexpr std::uint32_t kTopologyMatrix = 4u;
constexpr std::uint32_t kPathRecordBytes = 12u;
constexpr std::uint32_t kMaximumPaths = 16u;
constexpr std::uint32_t kFadeFrames = 128u;
constexpr std::uint32_t kMaximumChannels = 16u;
constexpr std::uint32_t kMaximumHeadBlock = 1024u;
constexpr std::uint32_t kMaximumRateDivider = 4u;
// Largest latency the kernel can report, and therefore the deepest dry alignment delay.
constexpr std::uint32_t kMaximumDryDelay =
    kMaximumHeadBlock * kMaximumRateDivider +
    2u * static_cast<std::uint32_t>(dsp::Halfband2x::kLatency) * (kMaximumRateDivider - 1u);
constexpr std::uint64_t kConvolverImplBytesUpperBound = 16u * 1024u;
constexpr std::uint64_t kConvolverStageBytesUpperBound = 512u;
constexpr std::uint64_t kPffftSetupFixedBytesUpperBound = 136u;

std::uint32_t readU32(const std::uint8_t *bytes) noexcept {
  return static_cast<std::uint32_t>(bytes[0]) | (static_cast<std::uint32_t>(bytes[1]) << 8u) |
         (static_cast<std::uint32_t>(bytes[2]) << 16u) |
         (static_cast<std::uint32_t>(bytes[3]) << 24u);
}

float decibelsToGain(float decibels) noexcept { return std::pow(10.0F, decibels * 0.05F); }

std::uint64_t nextPowerOfTwo(std::uint64_t value) noexcept {
  std::uint64_t result = 1u;
  while (result < value)
    result *= 2u;
  return result;
}

void addConvolverStageEstimate(const dsp::ConvolverConfig &config, std::uint32_t block,
                               std::uint32_t offset, std::uint32_t end, std::uint64_t &requiredRing,
                               std::uint64_t &bytes) noexcept {
  if (offset >= config.irFrames || end <= offset)
    return;
  const std::uint32_t clippedEnd = end < config.irFrames ? end : config.irFrames;
  const std::uint64_t segmentFrames = clippedEnd - offset;
  const std::uint64_t fft = 2u * static_cast<std::uint64_t>(block);
  const std::uint64_t partitions = (segmentFrames + block - 1u) / block;
  const std::uint64_t floatCount =
      3u * static_cast<std::uint64_t>(config.inputs) * block + 2u * fft +
      (config.inputs + config.irChannels) * partitions * fft + 2u * config.outputs * fft;
  bytes += kConvolverStageBytesUpperBound + floatCount * sizeof(float) +
           nextPowerOfTwo(config.pathCount) * kPathRecordBytes + kPffftSetupFixedBytesUpperBound +
           fft * sizeof(float);
  const std::uint64_t required = config.latencySamples + offset + block + 4096u;
  if (required > requiredRing)
    requiredRing = required;
}

std::uint64_t estimateConvolverMemoryUpperBound(const dsp::ConvolverConfig &config) noexcept {
  const std::uint32_t headBlock = config.latencySamples == 0u ? 128u : config.latencySamples;
  std::uint64_t requiredRing = config.latencySamples + 4096u;
  std::uint64_t bytes = kConvolverImplBytesUpperBound;
  addConvolverStageEstimate(config, headBlock, config.latencySamples == 0u ? 128u : 0u,
                            4u * headBlock, requiredRing, bytes);
  for (std::uint32_t block = 2u * headBlock; block < 4096u; block *= 2u) {
    addConvolverStageEstimate(config, block, 2u * block, 4u * block, requiredRing, bytes);
  }
  addConvolverStageEstimate(config, 4096u, 8192u, config.irFrames, requiredRing, bytes);
  bytes +=
      static_cast<std::uint64_t>(config.outputs) * nextPowerOfTwo(requiredRing) * sizeof(float);
  if (config.latencySamples == 0u) {
    bytes += static_cast<std::uint64_t>(config.irChannels + config.inputs) * 128u * sizeof(float);
  }
  bytes += static_cast<std::uint64_t>(config.inputs) * sizeof(float);
  return bytes;
}

template <typename T> class IRStorage : public NothrowStorage<T> {
public:
  [[nodiscard]] T *begin() noexcept { return this->data(); }
  [[nodiscard]] T *end() noexcept { return this->data() + this->size(); }
  [[nodiscard]] const T *begin() const noexcept { return this->data(); }
  [[nodiscard]] const T *end() const noexcept { return this->data() + this->size(); }
  [[nodiscard]] T &operator[](std::size_t index) noexcept { return this->data()[index]; }
  [[nodiscard]] const T &operator[](std::size_t index) const noexcept {
    return this->data()[index];
  }
};

} // namespace

class IRReverbKernel final : public PluginKernel {
  EFFETUNE_PARAMS(generated::IRReverbPluginParams)

public:
  static std::uint32_t assetCapacityForSlot(std::uint32_t slot) noexcept {
    return slot == kAssetSlot ? kAssetCapacity : 0u;
  }

  void prepare(const PrepareInfo &info) noexcept override {
    prepared_ = false;
    releaseFixedStorage();
    sample_rate_ = info.sampleRate;
    max_channels_ = info.maxChannels;
    max_frames_ = info.maxFrames;
    const double maximum_delay = std::ceil(static_cast<double>(sample_rate_) * 0.5);
    pre_delay_length_ = maximum_delay < 1.0 ? 1u : static_cast<std::uint32_t>(maximum_delay) + 1u;
    wet_fifo_capacity_ = max_frames_ * 4u + 8u;
    dry_delay_length_ = kMaximumDryDelay + 1u;
    if (!full_rate_audio_.allocate(static_cast<std::size_t>(max_channels_) * max_frames_) ||
        !decimators_.allocate(static_cast<std::size_t>(max_channels_) * 2u) ||
        !interpolators_.allocate(static_cast<std::size_t>(max_channels_) * 2u) ||
        !pre_delay_.allocate(static_cast<std::size_t>(max_channels_) * pre_delay_length_) ||
        !pre_delay_positions_.allocate(max_channels_) ||
        !wet_fifo_.allocate(static_cast<std::size_t>(max_channels_) * wet_fifo_capacity_) ||
        !dry_delay_.allocate(static_cast<std::size_t>(max_channels_) * dry_delay_length_)) {
      releaseFixedStorage();
      max_channels_ = 0u;
      max_frames_ = 0u;
      return;
    }
    prepared_ = true;
    clearAsset(kAssetSlot);
    resetRuntimeState();
    clearDryDelay();
  }

  [[nodiscard]] bool preparedSuccessfully() const noexcept override { return prepared_; }

#if defined(ET_ENABLE_TEST_KERNEL)
  void readAutomationTrace(double &current, double &target, double &step,
                           std::uint32_t &remaining) const noexcept {
    current = pre_delay_ramp_.current;
    target = pre_delay_ramp_.target;
    step = pre_delay_ramp_.step;
    remaining = pre_delay_ramp_.remaining;
  }

  void readSchedulerTrace(dsp::ConvolverScheduleTrace &trace,
                          std::uint32_t &sliceOffset) const noexcept {
    trace = storage_.convolver.scheduleTraceForTesting();
    sliceOffset = slice_offset_;
  }
#endif

  void reset() noexcept override {
    storage_.convolver.reset();
    resetRuntimeState();
    clearDryDelay();
    wet_fade_out_remaining_ = 0u;
    wet_fade_in_remaining_ = 0u;
    last_wet_.fill(0.0F);
  }

  void setInstanceSalt(std::uint32_t salt) noexcept override {
    has_instance_salt_ = true;
    instance_salt_ = salt;
    updateSliceOffset();
  }

  void setRandomSeed(std::uint32_t seedLow, std::uint32_t seedHigh) noexcept override {
    seed_low_ = seedLow;
    seed_high_ = seedHigh;
    updateSliceOffset();
  }

  void process(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
               const ProcessInfo &) noexcept override {
    if (!prepared_ || audio == nullptr || channel_count == 0u || channel_count > max_channels_ ||
        frame_count == 0u || frame_count > max_frames_) {
      return;
    }

    const MixParameters mix = currentMixParameters();
    updateDryDelayTarget();
    if (asset_state_ == ET_ASSET_STATE_PREPARING) {
      if (rate_divider_ == 1u) {
        processFullRate(audio, channel_count, frame_count, mix,
                        channel_count == processing_channels_);
      } else {
        processReducedRate(audio, channel_count, frame_count, mix,
                           channel_count == processing_channels_);
      }
      return;
    }
    if (asset_state_ != ET_ASSET_STATE_ACTIVE) {
      applyDryWithWetFadeOut(audio, channel_count, frame_count, mix);
      return;
    }
    if (channel_count != processing_channels_) {
      applyDryOnly(audio, channel_count, frame_count, mix);
      return;
    }
    if (rate_divider_ == 1u) {
      processFullRate(audio, channel_count, frame_count, mix, true);
    } else {
      processReducedRate(audio, channel_count, frame_count, mix, true);
    }
  }

  [[nodiscard]] std::uint32_t latencySamples() const noexcept override {
    if (asset_state_ == ET_ASSET_STATE_NONE || asset_state_ == ET_ASSET_STATE_ERROR)
      return 0u;
    const std::uint32_t convolution = storage_.convolver.latencySamples() * rate_divider_;
    const std::uint32_t resampler =
        rate_divider_ == 1u
            ? 0u
            : 2u * static_cast<std::uint32_t>(dsp::Halfband2x::kLatency) * (rate_divider_ - 1u);
    return convolution + resampler;
  }

  [[nodiscard]] std::uint32_t assetCapacity(std::uint32_t slot) const noexcept override {
    return assetCapacityForSlot(slot);
  }

  std::uint8_t *beginAsset(std::uint32_t slot, const AssetBeginInfo &info) noexcept override {
    if (slot != kAssetSlot || !prepared_ || !validateShape(info, max_channels_))
      return nullptr;

    const auto config = makeConfig(info, slice_offset_);
    if (!fitsFootprint(info, config))
      return nullptr;
    if (!dsp::ConvolverAssetStorage::admitted(info.footprintBytes))
      return nullptr;

    beginWetMute();
    storage_.convolver.clear();
    storage_.payload.release();
    if (!storage_.reserve(config, info)) {
      storage_.convolver.clear();
      storage_.payload.release();
      setAssetError(2u);
      return nullptr;
    }

    stagePrepared(info);
    asset_state_ = ET_ASSET_STATE_STAGED;
    asset_reason_ = 0u;
    return reinterpret_cast<std::uint8_t *>(storage_.payload.data());
  }

  et_status commitAsset(std::uint32_t slot, std::uint32_t bytes,
                        std::uint32_t formatTag) noexcept override {
    const auto error =
        slot == kAssetSlot && asset_state_ == ET_ASSET_STATE_STAGED && bytes == begin_info_.byteSize
            ? commitCoefficients(storage_, begin_info_, sample_rate_, formatTag)
            : 1u;
    if (error) {
      setAssetError(error);
      return error == 3u ? ET_ERR_STATE : ET_ERR_ARGS;
    }
    activatePrepared();
    return ET_OK;
  }

  std::uint32_t assetSliceOffset() const noexcept override { return slice_offset_; }

  AssetPreparer assetPreparer(std::uint32_t slot) const noexcept override {
    return slot == kAssetSlot ? &prepareAsset : nullptr;
  }

  static et_status prepareAsset(const PrepareInfo &context, const AssetBeginInfo &info,
                                const std::uint8_t *payload, std::uint32_t format,
                                std::unique_ptr<PreparedAsset> &out) noexcept {
    return dsp::PreparedConvolverAsset::prepare(
        context, info, payload, out, [&](dsp::PreparedConvolverAsset &next) -> et_status {
          if (!validateShape(info, context.maxChannels))
            return ET_ERR_ARGS;
          const auto config = makeConfig(info, context.sliceOffset);
          if (!fitsFootprint(info, config))
            return ET_ERR_ARGS;
          if (!dsp::ConvolverAssetStorage::admitted(info.footprintBytes))
            return ET_ERR_OOM;
          next.build(config, payload, context.sampleRate, format, commitCoefficients, true);
          return ET_OK;
        });
  }

  et_status exchangePreparedAsset(std::uint32_t,
                                  std::unique_ptr<PreparedAsset> &asset) noexcept override {
    auto &next = static_cast<dsp::PreparedConvolverAsset &>(*asset);
    if (next.sliceOffset != slice_offset_)
      return ET_ERR_STATE;
    storage_.swap(next.storage);
    if (!next.info.byteSize) {
      clearAsset(kAssetSlot);
      return ET_OK;
    }
    beginWetMute();
    if (next.error != 2u)
      stagePrepared(next.info);
    if (next.error) {
      asset_state_ = ET_ASSET_STATE_ERROR;
      asset_reason_ = next.error;
      resetRuntimeState();
      return ET_ERR_ARGS;
    }
    activatePrepared();
    return ET_OK;
  }

  void clearAsset(std::uint32_t slot) noexcept override {
    if (slot != kAssetSlot)
      return;
    if (asset_state_ != ET_ASSET_STATE_NONE)
      beginWetMute();
    storage_.convolver.clear();
    storage_.payload.release();
    asset_state_ = ET_ASSET_STATE_NONE;
    asset_reason_ = 0u;
    rate_divider_ = 1u;
    resetRuntimeState();
  }

  [[nodiscard]] std::uint32_t assetState(std::uint32_t slot) const noexcept override {
    return slot == kAssetSlot ? asset_state_ | (asset_reason_ << 8u)
                              : static_cast<std::uint32_t>(ET_ASSET_STATE_NONE);
  }

private:
  struct MixParameters {
    float dryGain;
    float wetGain;
  };

  void releaseFixedStorage() noexcept {
    full_rate_audio_.release();
    decimators_.release();
    interpolators_.release();
    pre_delay_.release();
    pre_delay_positions_.release();
    wet_fifo_.release();
    dry_delay_.release();
  }

  void clearDryDelay() noexcept {
    std::fill(dry_delay_.begin(), dry_delay_.end(), 0.0F);
    dry_delay_position_ = 0u;
    dry_delay_samples_ = 0u;
    dry_delay_previous_ = 0u;
    dry_delay_fade_remaining_ = 0u;
    dry_delay_initialized_ = false;
  }

  // The wet path leaves the convolver delayed by the reported latency, so the dry path is held
  // back by the same amount to keep the original signal aligned with it.
  void updateDryDelayTarget() noexcept {
    const std::uint32_t latency = latencySamples();
    const std::uint32_t target = latency > kMaximumDryDelay ? kMaximumDryDelay : latency;
    if (!dry_delay_initialized_) {
      dry_delay_initialized_ = true;
      dry_delay_samples_ = target;
      dry_delay_previous_ = target;
      dry_delay_fade_remaining_ = 0u;
      return;
    }
    if (target == dry_delay_samples_)
      return;
    dry_delay_previous_ = dry_delay_samples_;
    dry_delay_samples_ = target;
    dry_delay_fade_remaining_ = kFadeFrames;
  }

  [[nodiscard]] float dryTap(std::uint32_t channel, std::uint32_t delay) const noexcept {
    const std::uint32_t read = dry_delay_position_ >= delay
                                   ? dry_delay_position_ - delay
                                   : dry_delay_position_ + dry_delay_length_ - delay;
    return dry_delay_[static_cast<std::size_t>(channel) * dry_delay_length_ + read];
  }

  // Stores one input frame and publishes the aligned dry frame, crossfading whenever the
  // reported latency changed so that loading or clearing an impulse response stays click-free.
  void advanceDryFrame(const float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                       std::uint32_t frame) noexcept {
    for (std::uint32_t channel = 0u; channel < max_channels_; ++channel) {
      dry_delay_[static_cast<std::size_t>(channel) * dry_delay_length_ + dry_delay_position_] =
          channel < channel_count ? audio[static_cast<std::size_t>(channel) * frame_count + frame]
                                  : 0.0F;
    }
    if (dry_delay_fade_remaining_ == 0u) {
      for (std::uint32_t channel = 0u; channel < channel_count; ++channel)
        dry_frame_[channel] = dryTap(channel, dry_delay_samples_);
    } else {
      const float fade = 1.0F - static_cast<float>(dry_delay_fade_remaining_) / kFadeFrames;
      for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
        const float previous = dryTap(channel, dry_delay_previous_);
        dry_frame_[channel] = previous + (dryTap(channel, dry_delay_samples_) - previous) * fade;
      }
      --dry_delay_fade_remaining_;
    }
    ++dry_delay_position_;
    if (dry_delay_position_ == dry_delay_length_)
      dry_delay_position_ = 0u;
  }

  [[nodiscard]] MixParameters currentMixParameters() noexcept {
    const double requested = static_cast<double>(params_.preDelay) * sample_rate_ * 0.001;
    double delay = requested > 0.0 ? requested : 0.0;
    if (delay >= static_cast<double>(pre_delay_length_))
      delay = static_cast<double>(pre_delay_length_ - 1u);
    if (!pre_delay_initialized_) {
      pre_delay_ramp_.snap(delay);
      pre_delay_initialized_ = true;
    } else {
      const auto frames = static_cast<std::uint32_t>(
          std::max(1.0, std::ceil(static_cast<double>(sample_rate_) * 0.005)));
      pre_delay_ramp_.retarget(delay, frames);
    }
    return {params_.dryEnabled == 0.0F || params_.dryLevel <= -96.0F
                ? 0.0F
                : decibelsToGain(params_.dryLevel),
            decibelsToGain(params_.wetLevel)};
  }

  static dsp::ConvolverConfig makeConfig(const AssetBeginInfo &info,
                                         std::uint32_t sliceOffset) noexcept {
    dsp::ConvolverConfig config;
    config.latencySamples = info.headBlock;
    config.sliceOffset = sliceOffset;
    config.inputs =
        info.topology == kTopologyTrueStereo
            ? 2u
            : (info.topology == kTopologyMatrix ? info.inputCount : info.processingChannels);
    config.outputs = info.processingChannels;
    config.irChannels = info.channels;
    config.irFrames = info.frames;
    if (info.topology == kTopologyMono) {
      config.pathCount = info.processingChannels;
      for (std::uint32_t channel = 0u; channel < config.pathCount; ++channel)
        config.paths[channel] = {channel, channel, 0u};
    } else if (info.topology == kTopologyIndependent) {
      config.pathCount = info.channels;
      for (std::uint32_t channel = 0u; channel < info.channels; ++channel)
        config.paths[channel] = {channel, channel, channel};
    } else if (info.topology == kTopologyTrueStereo) {
      config.pathCount = 4u;
      config.paths[0u] = {0u, 0u, 0u};
      config.paths[1u] = {0u, 1u, 1u};
      config.paths[2u] = {1u, 0u, 2u};
      config.paths[3u] = {1u, 1u, 3u};
    } else {
      config.pathCount = info.pathCount;
      for (std::uint32_t path = 0u; path < info.pathCount; ++path) {
        config.paths[path] = {path % info.inputCount, path % info.processingChannels,
                              path % info.channels};
      }
    }
    return config;
  }

  static bool fitsFootprint(const AssetBeginInfo &info,
                            const dsp::ConvolverConfig &config) noexcept {
    const std::uint64_t requiredFootprint =
        static_cast<std::uint64_t>(info.byteSize) + estimateConvolverMemoryUpperBound(config);
    return requiredFootprint <= info.footprintBytes && requiredFootprint <= kAssetCapacity;
  }

  void stagePrepared(const AssetBeginInfo &info) noexcept {
    begin_info_ = info;
    processing_channels_ = info.processingChannels;
    rate_divider_ = info.rateDivider;
    resetRuntimeState();
  }

  void activatePrepared() noexcept {
    asset_state_ = ET_ASSET_STATE_PREPARING;
    asset_reason_ = 0u;
  }

  static std::uint32_t commitCoefficients(dsp::ConvolverAssetStorage &storage,
                                          const AssetBeginInfo &info, float sampleRate,
                                          std::uint32_t formatTag) noexcept {
    const auto *data = reinterpret_cast<const std::uint8_t *>(storage.payload.data());
    if (formatTag != kAssetFormat || !validatePayload(data, info, sampleRate))
      return 1u;
    std::array<dsp::ConvolutionPath, dsp::ConvolverConfig::kMaximumPaths> paths{};
    if (info.pathCount &&
        (!decodeMatrixPaths(data, info, paths) ||
         !storage.convolver.updatePathsWithoutAllocation(paths.data(), info.pathCount)))
      return 1u;
    const float *samples =
        storage.payload.data() + (kAssetHeaderBytes + info.pathCount * 12u) / sizeof(float);
    return storage.convolver.commit(samples, info.channels, info.frames) ? 0u : 3u;
  }

  static bool validateShape(const AssetBeginInfo &info, std::uint32_t maxChannels) noexcept {
    if (maxChannels == 0u || info.channels == 0u || info.channels > kMaximumChannels ||
        info.frames == 0u ||
        (info.topology != kTopologyMono && info.topology != kTopologyIndependent &&
         info.topology != kTopologyTrueStereo && info.topology != kTopologyMatrix) ||
        (info.topology == kTopologyMono && info.channels != 1u) || info.processingChannels == 0u ||
        info.processingChannels > maxChannels || info.footprintBytes < info.byteSize ||
        info.footprintBytes > kAssetCapacity ||
        (info.topology == kTopologyIndependent && info.channels != info.processingChannels) ||
        (info.topology == kTopologyTrueStereo &&
         (info.channels != 4u || info.processingChannels != 2u)) ||
        (info.headBlock != 0u && info.headBlock != 128u && info.headBlock != 256u &&
         info.headBlock != 512u && info.headBlock != 1024u) ||
        (info.rateDivider != 1u && info.rateDivider != 2u && info.rateDivider != 4u) ||
        (info.headBlock == 0u && info.rateDivider != 1u)) {
      return false;
    }
    if (info.topology == kTopologyMatrix) {
      if (info.pathCount == 0u || info.pathCount > kMaximumPaths || info.inputCount == 0u ||
          info.inputCount > info.pathCount || info.inputCount > info.processingChannels)
        return false;
    } else if (info.pathCount != 0u || info.inputCount != 0u) {
      return false;
    }
    const std::uint64_t pathTableBytes =
        info.topology == kTopologyMatrix
            ? static_cast<std::uint64_t>(info.pathCount) * kPathRecordBytes
            : 0u;
    const std::uint64_t expected =
        kAssetHeaderBytes + pathTableBytes +
        static_cast<std::uint64_t>(info.channels) * info.frames * sizeof(float);
    return expected == info.byteSize && expected <= kAssetCapacity &&
           (info.byteSize % sizeof(float)) == 0u;
  }

  static bool validatePayload(const std::uint8_t *bytes, const AssetBeginInfo &info,
                              float sampleRate) noexcept {
    const std::uint32_t expected_rate =
        static_cast<std::uint32_t>(std::lround(sampleRate / info.rateDivider));
    return readU32(bytes) == kAssetMagic && readU32(bytes + 4u) == info.channels &&
           readU32(bytes + 8u) == info.frames && readU32(bytes + 12u) == expected_rate &&
           readU32(bytes + 16u) == info.topology &&
           readU32(bytes + 20u) == (info.topology == kTopologyMatrix ? info.pathCount : 0u) &&
           readU32(bytes + 24u) == 0u && readU32(bytes + 28u) == 0u;
  }

  static bool decodeMatrixPaths(const std::uint8_t *payload, const AssetBeginInfo &info,
                                std::array<dsp::ConvolutionPath, kMaximumPaths> &paths) noexcept {
    const auto *bytes = payload + kAssetHeaderBytes;
    std::array<bool, kMaximumChannels> inputs{};
    std::uint32_t distinctInputs = 0u;
    for (std::uint32_t index = 0u; index < info.pathCount; ++index) {
      const std::uint8_t *record = bytes + index * kPathRecordBytes;
      const dsp::ConvolutionPath path{readU32(record), readU32(record + 4u), readU32(record + 8u)};
      if (path.input >= info.inputCount || path.output >= info.processingChannels ||
          path.irChannel >= info.channels)
        return false;
      paths[index] = path;
      if (!inputs[path.input]) {
        inputs[path.input] = true;
        ++distinctInputs;
      }
    }
    return distinctInputs == info.inputCount;
  }

  void setAssetError(std::uint32_t reason) noexcept {
    storage_.payload.clear();
    asset_state_ = ET_ASSET_STATE_ERROR;
    asset_reason_ = reason;
    resetRuntimeState();
  }

  void beginWetMute() noexcept {
    wet_fade_out_remaining_ = kFadeFrames;
    wet_fade_in_remaining_ = 0u;
  }

  void updatePreparationState() noexcept {
    if (asset_state_ == ET_ASSET_STATE_PREPARING &&
        storage_.convolver.state() == dsp::ConvolverPreparationState::active &&
        wet_fade_out_remaining_ == 0u) {
      asset_state_ = ET_ASSET_STATE_ACTIVE;
      wet_fade_in_remaining_ = kFadeFrames;
    }
  }

  void resetRuntimeState() noexcept {
    for (dsp::Halfband2x &filter : decimators_)
      filter.reset();
    for (dsp::Halfband2x &filter : interpolators_)
      filter.reset();
    std::fill(pre_delay_.begin(), pre_delay_.end(), 0.0F);
    std::fill(pre_delay_positions_.begin(), pre_delay_positions_.end(), 0u);
    pre_delay_initialized_ = false;
    std::fill(wet_fifo_.begin(), wet_fifo_.end(), 0.0F);
    wet_fifo_read_ = 0u;
    wet_fifo_write_ = 0u;
    wet_fifo_size_ = 0u;
  }

  void processFullRate(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                       const MixParameters &mix, bool wet_allowed) noexcept {
    for (std::uint32_t channel = 0u; channel < processing_channels_; ++channel) {
      float *target = full_rate_audio_.data() + static_cast<std::size_t>(channel) * frame_count;
      if (channel < channel_count) {
        std::memcpy(target, audio + static_cast<std::size_t>(channel) * frame_count,
                    frame_count * sizeof(float));
      } else {
        std::memset(target, 0, frame_count * sizeof(float));
      }
    }
    if (asset_state_ == ET_ASSET_STATE_PREPARING) {
      for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
        for (std::uint32_t channel = 0u; channel < processing_channels_; ++channel) {
          conv_frame_[channel] =
              full_rate_audio_[static_cast<std::size_t>(channel) * frame_count + frame];
        }
        storage_.convolver.process(conv_frame_.data(), processing_channels_, 1u);
        updatePreparationState();
        if (wet_allowed && asset_state_ == ET_ASSET_STATE_ACTIVE) {
          for (std::uint32_t channel = 0u; channel < channel_count; ++channel)
            wet_frame_[channel] = conv_frame_[channel];
          mixFrame(audio, channel_count, frame_count, frame, mix);
        } else {
          mixDryWithWetFadeOutFrame(audio, channel_count, frame_count, frame, mix);
        }
      }
      return;
    }
    storage_.convolver.process(full_rate_audio_.data(), processing_channels_, frame_count);
    for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
      for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
        wet_frame_[channel] =
            full_rate_audio_[static_cast<std::size_t>(channel) * frame_count + frame];
      }
      mixFrame(audio, channel_count, frame_count, frame, mix);
    }
  }

  void processReducedRate(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                          const MixParameters &mix, bool wet_allowed) noexcept {
    for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
      bool low_ready = false;
      for (std::uint32_t channel = 0u; channel < processing_channels_; ++channel) {
        const float input = channel < channel_count
                                ? audio[static_cast<std::size_t>(channel) * frame_count + frame]
                                : 0.0F;
        float first_stage = 0.0F;
        bool produced = decimator(channel, 0u).decimate(input, first_stage);
        if (rate_divider_ == 4u && produced)
          produced = decimator(channel, 1u).decimate(first_stage, conv_frame_[channel]);
        else if (produced)
          conv_frame_[channel] = first_stage;
        if (channel == 0u)
          low_ready = produced;
      }
      if (low_ready) {
        storage_.convolver.process(conv_frame_.data(), processing_channels_, 1u);
        updatePreparationState();
        if (wet_allowed && asset_state_ == ET_ASSET_STATE_ACTIVE)
          interpolateAndQueue();
      }
      if (wet_allowed && asset_state_ == ET_ASSET_STATE_ACTIVE) {
        popWetFrame();
        mixFrame(audio, channel_count, frame_count, frame, mix);
      } else {
        mixDryWithWetFadeOutFrame(audio, channel_count, frame_count, frame, mix);
      }
    }
  }

  dsp::Halfband2x &decimator(std::uint32_t channel, std::uint32_t stage) noexcept {
    return decimators_[static_cast<std::size_t>(channel) * 2u + stage];
  }

  dsp::Halfband2x &interpolator(std::uint32_t channel, std::uint32_t stage) noexcept {
    return interpolators_[static_cast<std::size_t>(channel) * 2u + stage];
  }

  void interpolateAndQueue() noexcept {
    std::array<std::array<float, kMaximumChannels>, 4> generated{};
    const float rate_gain = rate_divider_ == 4u ? 2.0F : 1.41421356237F;
    if (rate_divider_ == 2u) {
      for (std::uint32_t channel = 0u; channel < processing_channels_; ++channel) {
        interpolator(channel, 0u)
            .interpolate(conv_frame_[channel] * rate_gain, generated[0u][channel],
                         generated[1u][channel]);
      }
      pushWetFrame(generated[0u]);
      pushWetFrame(generated[1u]);
      return;
    }

    for (std::uint32_t channel = 0u; channel < processing_channels_; ++channel) {
      float first = 0.0F;
      float second = 0.0F;
      interpolator(channel, 1u).interpolate(conv_frame_[channel] * rate_gain, first, second);
      interpolator(channel, 0u).interpolate(first, generated[0u][channel], generated[1u][channel]);
      interpolator(channel, 0u).interpolate(second, generated[2u][channel], generated[3u][channel]);
    }
    for (const auto &frame : generated)
      pushWetFrame(frame);
  }

  void pushWetFrame(const std::array<float, kMaximumChannels> &frame) noexcept {
    if (wet_fifo_size_ == wet_fifo_capacity_)
      return;
    for (std::uint32_t channel = 0u; channel < max_channels_; ++channel) {
      wet_fifo_[static_cast<std::size_t>(channel) * wet_fifo_capacity_ + wet_fifo_write_] =
          frame[channel];
    }
    ++wet_fifo_write_;
    if (wet_fifo_write_ == wet_fifo_capacity_)
      wet_fifo_write_ = 0u;
    ++wet_fifo_size_;
  }

  void popWetFrame() noexcept {
    if (wet_fifo_size_ == 0u) {
      wet_frame_.fill(0.0F);
      return;
    }
    for (std::uint32_t channel = 0u; channel < max_channels_; ++channel) {
      wet_frame_[channel] =
          wet_fifo_[static_cast<std::size_t>(channel) * wet_fifo_capacity_ + wet_fifo_read_];
    }
    ++wet_fifo_read_;
    if (wet_fifo_read_ == wet_fifo_capacity_)
      wet_fifo_read_ = 0u;
    --wet_fifo_size_;
  }

  float applyPreDelay(std::uint32_t channel, float wet, double delay) noexcept {
    float *buffer = pre_delay_.data() + static_cast<std::size_t>(channel) * pre_delay_length_;
    std::uint32_t &position = pre_delay_positions_[channel];
    float output = wet;
    if (delay > 0.0) {
      const auto newer_delay = static_cast<std::uint32_t>(delay);
      const double fraction = delay - static_cast<double>(newer_delay);
      const auto sample = [&](std::uint32_t tap) noexcept {
        if (tap == 0u)
          return wet;
        const std::uint32_t read =
            position >= tap ? position - tap : position + pre_delay_length_ - tap;
        return buffer[read];
      };
      const float newer = sample(newer_delay);
      output =
          static_cast<float>(static_cast<double>(newer) +
                             (static_cast<double>(sample(newer_delay + 1u)) - newer) * fraction);
    }
    buffer[position] = wet;
    ++position;
    if (position == pre_delay_length_)
      position = 0u;
    return output;
  }

  void applyDryOnly(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                    const MixParameters &mix) noexcept {
    for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
      advanceDryFrame(audio, channel_count, frame_count, frame);
      for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
        audio[static_cast<std::size_t>(channel) * frame_count + frame] =
            dry_frame_[channel] * mix.dryGain;
      }
    }
  }

  void applyDryWithWetFadeOut(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                              const MixParameters &mix) noexcept {
    if (wet_fade_out_remaining_ == 0u) {
      applyDryOnly(audio, channel_count, frame_count, mix);
      return;
    }
    for (std::uint32_t frame = 0u; frame < frame_count; ++frame) {
      mixDryWithWetFadeOutFrame(audio, channel_count, frame_count, frame, mix);
    }
  }

  void mixDryWithWetFadeOutFrame(float *audio, std::uint32_t channel_count,
                                 std::uint32_t frame_count, std::uint32_t frame,
                                 const MixParameters &mix) noexcept {
    const float fade = wet_fade_out_remaining_ == 0u
                           ? 0.0F
                           : static_cast<float>(wet_fade_out_remaining_) / kFadeFrames;
    advanceDryFrame(audio, channel_count, frame_count, frame);
    for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
      const std::size_t index = static_cast<std::size_t>(channel) * frame_count + frame;
      const float dry = dry_frame_[channel] * mix.dryGain;
      audio[index] = dry + last_wet_[channel] * fade * mix.wetGain;
    }
    if (wet_fade_out_remaining_ != 0u) {
      --wet_fade_out_remaining_;
      if (wet_fade_out_remaining_ == 0u)
        last_wet_.fill(0.0F);
    }
  }

  void mixFrame(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
                std::uint32_t frame, const MixParameters &mix) noexcept {
    const float fade_in = wet_fade_in_remaining_ == 0u
                              ? 1.0F
                              : 1.0F - static_cast<float>(wet_fade_in_remaining_) / kFadeFrames;
    const double pre_delay = pre_delay_ramp_.value(0u);
    advanceDryFrame(audio, channel_count, frame_count, frame);
    for (std::uint32_t channel = 0u; channel < channel_count; ++channel) {
      const std::size_t index = static_cast<std::size_t>(channel) * frame_count + frame;
      float wet = wet_frame_[channel];
      if (wet_fade_in_remaining_ != 0u)
        wet *= fade_in;
      wet = applyPreDelay(channel, wet, pre_delay);
      audio[index] = dry_frame_[channel] * mix.dryGain + wet * mix.wetGain;
      last_wet_[channel] = wet;
    }
    if (wet_fade_in_remaining_ != 0u)
      --wet_fade_in_remaining_;
    pre_delay_ramp_.advance(1u);
  }

  struct DelayRamp {
    double current = 0.0;
    double target = 0.0;
    double step = 0.0;
    std::uint32_t remaining = 0u;
    void snap(double value) noexcept {
      current = target = value;
      step = 0.0;
      remaining = 0u;
    }
    void retarget(double value, std::uint32_t frames) noexcept {
      if (value == target)
        return;
      target = value;
      remaining = frames;
      step = (target - current) / static_cast<double>(frames);
    }
    [[nodiscard]] double value(std::uint32_t frame) const noexcept {
      const std::uint32_t elapsed = frame + 1u;
      return elapsed >= remaining ? target : current + step * static_cast<double>(elapsed);
    }
    void advance(std::uint32_t frames) noexcept {
      if (frames >= remaining) {
        current = target;
        step = 0.0;
        remaining = 0u;
      } else {
        current += step * static_cast<double>(frames);
        remaining -= frames;
      }
    }
  };

  void updateSliceOffset() noexcept {
    slice_offset_ =
        has_instance_salt_ ? instance_salt_ : seed_low_ ^ (seed_high_ << 16u | seed_high_ >> 16u);
  }

  float sample_rate_ = 0.0F;
  std::uint32_t max_channels_ = 0u;
  std::uint32_t max_frames_ = 0u;
  std::uint32_t pre_delay_length_ = 1u;
  DelayRamp pre_delay_ramp_;
  bool pre_delay_initialized_ = false;
  std::uint32_t dry_delay_length_ = 1u;
  std::uint32_t dry_delay_position_ = 0u;
  std::uint32_t dry_delay_samples_ = 0u;
  std::uint32_t dry_delay_previous_ = 0u;
  std::uint32_t dry_delay_fade_remaining_ = 0u;
  bool dry_delay_initialized_ = false;
  std::uint32_t wet_fifo_capacity_ = 1u;
  std::uint32_t wet_fifo_read_ = 0u;
  std::uint32_t wet_fifo_write_ = 0u;
  std::uint32_t wet_fifo_size_ = 0u;
  std::uint32_t rate_divider_ = 1u;
  std::uint32_t processing_channels_ = 1u;
  bool has_instance_salt_ = false;
  std::uint32_t instance_salt_ = 0u;
  std::uint32_t seed_low_ = 0u;
  std::uint32_t seed_high_ = 0u;
  std::uint32_t slice_offset_ = 0u;
  std::uint32_t asset_state_ = ET_ASSET_STATE_NONE;
  std::uint32_t asset_reason_ = 0u;
  std::uint32_t wet_fade_out_remaining_ = 0u;
  std::uint32_t wet_fade_in_remaining_ = 0u;
  bool prepared_ = false;
  AssetBeginInfo begin_info_{};
  dsp::ConvolverAssetStorage storage_;
  IRStorage<float> full_rate_audio_;
  IRStorage<dsp::Halfband2x> decimators_;
  IRStorage<dsp::Halfband2x> interpolators_;
  IRStorage<float> pre_delay_;
  IRStorage<std::uint32_t> pre_delay_positions_;
  IRStorage<float> wet_fifo_;
  IRStorage<float> dry_delay_;
  std::array<float, kMaximumChannels> dry_frame_{};
  std::array<float, kMaximumChannels> conv_frame_{};
  std::array<float, kMaximumChannels> wet_frame_{};
  std::array<float, kMaximumChannels> last_wet_{};
};

static_assert(sizeof(IRReverbKernel) <= 8192u);
static_assert(generated::RoomTuningReverbPluginParams::kHash ==
              generated::IRReverbPluginParams::kHash);

} // namespace effetune::plugins::reverb

#if defined(ET_ENABLE_TEST_KERNEL)
extern "C" bool et_ir_reverb_read_automation_trace(effetune::PluginKernel *kernel, double *current,
                                                   double *target, double *step,
                                                   std::uint32_t *remaining) noexcept {
  if (kernel == nullptr || current == nullptr || target == nullptr || step == nullptr ||
      remaining == nullptr) {
    return false;
  }
  static_cast<effetune::plugins::reverb::IRReverbKernel *>(kernel)->readAutomationTrace(
      *current, *target, *step, *remaining);
  return true;
}

extern "C" bool
et_ir_reverb_read_scheduler_trace(effetune::PluginKernel *kernel, std::uint64_t *callback_weights,
                                  std::uint32_t callback_capacity, std::uint32_t *callback_count,
                                  std::uint32_t *slice_offset, std::uint32_t *violation_count,
                                  std::uint64_t *deadline_recovery_count) noexcept {
  if (kernel == nullptr || callback_weights == nullptr || callback_count == nullptr ||
      slice_offset == nullptr || violation_count == nullptr || deadline_recovery_count == nullptr)
    return false;
  effetune::dsp::ConvolverScheduleTrace trace;
  static_cast<effetune::plugins::reverb::IRReverbKernel *>(kernel)->readSchedulerTrace(
      trace, *slice_offset);
  if (callback_capacity < trace.callbackCount)
    return false;
  std::copy_n(trace.callbackWeights.begin(), trace.callbackCount, callback_weights);
  *callback_count = trace.callbackCount;
  *violation_count = trace.immediateSlotViolationCount + trace.jobOrderViolationCount +
                     trace.deadlineViolationCount;
  *deadline_recovery_count = trace.deadlineRecoveryCount;
  return true;
}
#endif

EFFETUNE_REGISTER_KERNEL(IRReverbPlugin, effetune::plugins::reverb::IRReverbKernel)
EFFETUNE_REGISTER_KERNEL(RoomTuningReverbPlugin, effetune::plugins::reverb::IRReverbKernel)
