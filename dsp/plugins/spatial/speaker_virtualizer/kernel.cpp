#include "../true_stereo_convolution.h"
#include "SpeakerVirtualizerPluginParams.h"

namespace effetune::plugins::spatial {

using VirtualizerParams = generated::SpeakerVirtualizerPluginParams;

class SpeakerMatrix {
  static constexpr float kMinus3Db = 0.7071067811865475F;
  dsp::PartitionedConvolver right_, tail_;
  NothrowStorage<float> inputs_, room_;
  std::uint32_t width_ = 0, lfe_ = 0;

  static void add(float *destination, const float *source, std::uint32_t frames,
                  float scale) noexcept {
    std::uint32_t i = 0;
#if defined(ET_SIMD) && defined(__wasm_simd128__)
    const auto factor = wasm_f32x4_splat(scale);
    for (; i + 4 <= frames; i += 4) {
      auto scaled = wasm_f32x4_mul(wasm_v128_load(source + i), factor);
      wasm_v128_store(destination + i, wasm_f32x4_add(wasm_v128_load(destination + i), scaled));
    }
#endif
    for (; i < frames; ++i)
      destination[i] += source[i] * scale;
  }

public:
  NothrowStorage<float> lfeDelay;

  // The matrix stores one contiguous bank per ear. Both borrow the staged
  // samples and share an atomic replacement with the optional room response.
  template <class Kernel>
  std::uint32_t build(dsp::ConvolverAssetStorage &storage, const AssetBeginInfo &info,
                      const PrepareInfo &context) noexcept {
    width_ = info.processingChannels;
    const auto speakers = width_ - 1;
    const auto paths = 2 * speakers;
    const auto *data = reinterpret_cast<const std::uint8_t *>(storage.payload.data()) + 32;
    auto bytes = info.byteSize - 32;
    const auto pathBytes = paths * 12;
    if (bytes < 32 + pathBytes)
      return 1;
    const auto frames = Kernel::readU32(data + 8);
    if (!frames || frames > 8192 ||
        !Kernel::validateHeader(data, paths, frames, context.sampleRate, 4, paths))
      return 1;
    const auto size = 32 + pathBytes + frames * paths * 4;
    if (bytes < size)
      return 1;
    dsp::ConvolverConfig config;
    config.inputs = width_;
    config.outputs = 1;
    config.pathCount = config.irChannels = speakers;
    config.irFrames = frames;
    config.latencySamples = info.headBlock;
    // The one input absent from the matrix is the LFE.
    lfe_ = speakers;
    for (std::uint32_t i = 0; i < speakers; ++i) {
      const auto *entry = data + 32 + 24 * i;
      const auto input = Kernel::readU32(entry);
      if (input != i && lfe_ == speakers)
        lfe_ = i;
      if (input != i + (i >= lfe_) || Kernel::readU32(entry + 4) != 0 ||
          Kernel::readU32(entry + 8) != i || Kernel::readU32(entry + 12) != input ||
          Kernel::readU32(entry + 16) != 1 || Kernel::readU32(entry + 20) != speakers + i)
        return 1;
      config.paths[i] = {input, 0, i};
    }
    if (lfe_ < 2)
      return 1;
    const auto *samples = reinterpret_cast<const float *>(data + 32 + pathBytes);
    std::size_t available = info.footprintBytes - info.byteSize;
    const auto load = [&](dsp::PartitionedConvolver &conv, const float *ir) {
      if (!conv.reserve(config, available) || !conv.commit(ir, config.irChannels, config.irFrames))
        return false;
      available -= conv.memoryBytes();
      return true;
    };
    // Bit 0 selects the opposite scheduling phase, bit 7 a quarter cycle.
    config.sliceOffset = context.sliceOffset;
    if (!load(storage.convolver, samples))
      return 2;
    config.sliceOffset ^= 1u;
    if (!load(right_, samples + frames * speakers))
      return 2;
    bytes -= size;
    if (bytes) {
      const auto *tail = data + size;
      if (bytes < 32)
        return 1;
      const auto taps = Kernel::readU32(tail + 8);
      if (!taps || taps > Kernel::kMaximumIrFrames || bytes != 32 + taps * 16 ||
          !Kernel::validateHeader(tail, 4, taps, context.sampleRate, 3, 0))
        return 1;
      config = Kernel::makeConfig(info, context.sliceOffset ^ 128u);
      config.irFrames = taps;
      if (!load(tail_, reinterpret_cast<const float *>(tail + 32)) ||
          !room_.allocate(2u * context.maxFrames))
        return 2;
    }
    if (!inputs_.allocate(static_cast<std::size_t>(width_) * context.maxFrames))
      return 2;
    return 0;
  }

  struct Route {
    std::uint32_t width = 2, lfe = 0, history = 0;
    float gain = 0, target = 0, step = 0;
    std::uint32_t remaining = 0;
    bool initialized = false;
  };

  bool matches(const Route &route) const noexcept {
    return route.width == width_ && route.lfe == lfe_;
  }

  void reset() noexcept {
    right_.reset();
    tail_.reset();
  }

  bool active() const noexcept {
    return right_.state() == dsp::ConvolverPreparationState::active &&
           (!room_.data() || tail_.state() == dsp::ConvolverPreparationState::active);
  }

  template <class Kernel>
  static bool route(Kernel &kernel, const VirtualizerParams &params, std::uint32_t channels,
                    const float *audio, std::uint32_t frames) noexcept {
    auto &route = kernel.route_;
    if (channels < 2 || channels > kernel.max_channels_)
      return false;
    auto *room = kernel.matrix_ ? kernel.matrix_->room_.data() : nullptr;
    if (params.layoutChannels <= 2) {
      if (route.width != 2)
        route = {};
      if (room)
        std::memcpy(room, audio, 2 * frames * sizeof(float));
      return true;
    }
    if (!(params.layoutChannels >= 6 && params.layoutChannels <= channels && params.lfeIndex >= 2 &&
          params.lfeIndex < params.layoutChannels && params.leftMask >= 0 &&
          params.leftMask <= 65535 && params.centerMask >= 0 && params.centerMask <= 65535))
      return false;
    route.width = static_cast<std::uint32_t>(params.layoutChannels);
    if (route.lfe != params.lfeIndex) {
      route.history = 0;
      route.lfe = static_cast<std::uint32_t>(params.lfeIndex);
    }
    auto *dry = kernel.dry_audio_.data();
    const auto left = static_cast<std::uint32_t>(params.leftMask);
    const auto center = static_cast<std::uint32_t>(params.centerMask);
    std::memcpy(dry, audio, 2 * frames * sizeof(float));
    if (room)
      std::memcpy(room, audio, 2 * frames * sizeof(float));
    for (std::uint32_t ch = 2; ch < route.width; ++ch) {
      if (ch == route.lfe)
        continue;
      const auto *source = audio + ch * frames;
      const bool both = (center & (1u << ch)) != 0;
      const auto side = (left & (1u << ch)) ? 0u : 1u;
      for (std::uint32_t ear = 0; ear < 2; ++ear) {
        if (!both && side != ear)
          continue;
        add(dry + ear * frames, source, frames, kMinus3Db);
        if (room)
          add(room + ear * frames, source, frames, both ? kMinus3Db : 1.0F);
      }
    }
    kernel.retargetRamp(params.lfeScale * Kernel::decibelsToGain(params.lfeGain), route.gain,
                        route.target, route.step, route.remaining, route.initialized);
    return true;
  }

  template <class Kernel>
  void render(Kernel &kernel, const float *audio, std::uint32_t frames) noexcept {
    auto *wet = kernel.wet_audio_.data();
    auto *room = room_.data();
    // A shrinking layout can still be fading out a wider bank.
    const auto count = width_ < kernel.route_.width ? width_ : kernel.route_.width;
    for (std::uint32_t ear = 0; ear < 2; ++ear) {
      auto &convolver = ear ? right_ : kernel.storage_.convolver;
      std::memcpy(inputs_.data(), audio, count * frames * sizeof(float));
      if (count < width_)
        std::memset(inputs_.data() + count * frames, 0, (width_ - count) * frames * sizeof(float));
      convolver.process(inputs_.data(), width_, frames);
      std::memcpy(wet + ear * frames, inputs_.data(), frames * sizeof(float));
    }
    if (room) {
      tail_.process(room, 2, frames);
      add(wet, room, 2 * frames, 1.0F);
    }
  }

  template <class Kernel>
  static float delayedLfe(Kernel &kernel, const float *audio, std::uint32_t frames, std::uint32_t i,
                          std::uint32_t delay) noexcept {
    auto &route = kernel.route_;
    const auto gain = Kernel::advanceRamp(route.gain, route.target, route.step, route.remaining);
    const auto input = audio[route.lfe * frames + i];
    if (!kernel.matrix_) {
      // Before the first matrix arrives, the dry downmix supplies the delay.
      for (unsigned ear = 0; ear < 2; ++ear)
        kernel.dry_audio_.data()[ear * frames + i] += input * gain;
      return 0.0F;
    }
    auto *ring = kernel.matrix_->lfeDelay.data();
    ring[kernel.delay_position_] = input;
    if (route.history < kernel.delay_capacity_)
      ++route.history;
    return route.history > delay ? kernel.readDelay(ring, delay) * gain : 0.0F;
  }
};

using SpeakerVirtualizerKernel = TrueStereoConvolutionKernel<VirtualizerParams, SpeakerMatrix>;
static_assert(sizeof(SpeakerVirtualizerKernel) <= 8192u);

} // namespace effetune::plugins::spatial

EFFETUNE_REGISTER_KERNEL(SpeakerVirtualizerPlugin,
                         effetune::plugins::spatial::SpeakerVirtualizerKernel)
