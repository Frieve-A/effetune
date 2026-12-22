#include "SpeakerVirtualizerPluginParams.h"
#include "test_support.h"

#include "../../../core/binary_io.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

extern "C" const effetune::KernelDescriptor *
et_kernel_descriptor_SpeakerVirtualizerPlugin() noexcept;

using Params = effetune::generated::SpeakerVirtualizerPluginParams;

static constexpr unsigned block = 128, delay = 16;
static constexpr effetune::PrepareInfo context{48000.0F, 16, block};

static void stageParams(effetune::PluginKernel &kernel, const Params &params) {
  ET_CHECK(kernel.stageParameters(reinterpret_cast<const float *>(&params), Params::kFloatCount,
                                  Params::kHash) == ET_OK);
  kernel.applyPendingParameters();
}

static void loadMatrix(effetune::PluginKernel &kernel, std::uint32_t width, bool withTail) {
  using effetune::binary_io::writeF32;
  using effetune::binary_io::writeU32;
  constexpr unsigned taps = 256;
  const auto speakers = width - 1, paths = speakers * 2;
  const unsigned bytes = 64 + paths * (12 + taps * 4) + (withTail ? 32 + 4 * taps * 4 : 0);
  const effetune::AssetBeginInfo info{1,     (bytes - 32) / 4,    0,    128, 1, 0, 0,
                                      width, 16u * 1024u * 1024u, bytes};
  std::vector<std::uint8_t> packet(bytes);
  auto writeHeader = [](std::uint8_t *out, unsigned channels, unsigned frames, unsigned topology,
                        unsigned count) {
    const std::uint32_t header[]{0x31415445u, channels, frames, 48000, topology, count, 0, 0};
    std::memcpy(out, header, sizeof(header));
  };
  writeHeader(packet.data(), 1, info.frames, 0, 0);
  writeHeader(packet.data() + 32, paths, taps, 4, paths);
  auto *ir = packet.data() + 64 + paths * 12;
  for (unsigned i = 0; i < speakers; ++i) {
    for (unsigned ear = 0; ear < 2; ++ear) {
      auto *record = packet.data() + 64 + (2 * i + ear) * 12;
      const auto channel = i + (i >= 3);
      const auto index = ear * speakers + i;
      writeU32(record, channel);
      writeU32(record + 4, ear);
      writeU32(record + 8, index);
      writeF32(ir + 4 * (index * taps + delay), static_cast<float>(channel + 1 + ear * 16) / 32);
    }
  }
  if (withTail) {
    auto *tail = ir + 4 * taps * paths;
    writeHeader(tail, 4, taps, 3, 0);
    for (unsigned i = 0; i < 4; ++i)
      writeF32(tail + 32 + 4 * (i * taps + delay + 1), static_cast<float>(i + 1) / 8);
  }
  if (withTail) {
    std::unique_ptr<effetune::PreparedAsset> prepared;
    ET_CHECK(kernel.assetPreparer(0)(context, info, packet.data(), ET_ASSET_F32_MULTICH,
                                     prepared) == ET_OK);
    ET_CHECK(kernel.exchangePreparedAsset(0, prepared) == ET_OK);
  } else {
    auto *payload = kernel.beginAsset(0, info);
    if (!payload) {
      ET_CHECK(payload);
      return;
    }
    std::memcpy(payload, packet.data(), bytes);
    ET_CHECK(kernel.commitAsset(0, bytes, ET_ASSET_F32_MULTICH) == ET_OK);
  }
}

static void testMatrix(effetune::PluginKernel &kernel, std::uint32_t width, bool withTail) {
  kernel.prepare(context);
  Params params{128, delay, 100, 0, static_cast<float>(width), 3, 0x5551, 4, 0.5F, 0};
  stageParams(kernel, params);
  loadMatrix(kernel, width, withTail);
  std::array<float, 16 * block> audio{};
  auto process = [&] { kernel.process(audio.data(), 16, block, {0.0}); };
  for (int i = 0; i < 64 && kernel.assetState(0) == ET_ASSET_STATE_PREPARING; ++i)
    process();
  ET_CHECK(kernel.assetState(0) == ET_ASSET_STATE_ACTIVE);
  ET_CHECK(kernel.latencySamples() == block + delay);
  for (const float strength : {0.0F, 50.0F, 100.0F}) {
    params.strength = strength;
    stageParams(kernel, params);
    for (unsigned channel = 0; channel < width; ++channel) {
      kernel.reset();
      audio.fill(0);
      audio[channel * block] = 1;
      process();
      audio.fill(0);
      if (width < 16)
        audio[width * block] = 0.25F;
      process();
      for (unsigned ear = 0; ear < 2; ++ear) {
        const bool sameSide = channel % 2 == ear;
        const float dry = channel < 2                ? static_cast<float>(sameSide)
                          : channel == 2 || sameSide ? 0.70710678F
                                                     : 0;
        const float wet = static_cast<float>(channel + 1 + ear * 16) / 32;
        const float expected = channel == 3 ? 0.5F : dry + strength * 0.01F * (wet - dry);
        ET_CHECK(std::abs(audio[ear * block + delay] - expected) < 1e-5F);
        const float tail =
            channel == 2 ? (4 + ear * 2) * 0.70710678F : 1.0F + ear + 2 * (channel % 2);
        const float response = withTail && channel != 3 ? strength * 0.01F * tail / 8 : 0;
        ET_CHECK(std::abs(audio[ear * block + delay + 1] - response) < 1e-5F);
      }
      for (unsigned i = 2 * block; i < width * block; ++i)
        ET_CHECK(audio[i] == 0);
      if (width < 16)
        ET_CHECK(audio[width * block] == 0.25F);
    }
  }

  // An angle change replaces the IR while the raw LFE delay and gain ramp continue.
  kernel.reset();
  auto lfeBlock = [&] {
    audio.fill(0);
    std::fill_n(audio.data() + 3 * block, block, 1.0F);
    process();
  };
  for (unsigned i = 0; i < 4; ++i)
    lfeBlock();
  params.lfeScale = 1;
  stageParams(kernel, params);
  lfeBlock();
  const auto before = audio[block - 1];
  loadMatrix(kernel, width, withTail);
  lfeBlock();
  ET_CHECK(before > 0.5F && before < 1);
  ET_CHECK(std::abs(audio[0] - before - 0.5F / 240) < 1e-5F);
  ET_CHECK(std::abs(audio[block - 1] - 1) < 1e-5F);
  ET_CHECK(std::equal(audio.begin(), audio.begin() + block, audio.begin() + block));
}

static void testLayoutChange(effetune::PluginKernel &kernel) {
  // Start from a resident stereo bank. The host changes routing before the worker returns.
  Params params{128, 160, 0, -24, 2, -1, 1, 0, 0.5F, 0};
  stageParams(kernel, params);
  kernel.reset();
  std::array<float, 8 * block> audio{};
  const float gain = std::pow(10.0F, -24.0F / 20);
  const auto process = [&](unsigned channels, unsigned source) {
    audio.fill(0);
    std::fill_n(audio.data() + source * block, block, 1.0F);
    kernel.process(audio.data(), channels, block, {0.0});
  };
  for (int i = 0; i < 4; ++i)
    process(2, 0);
  for (unsigned width : {6u, 8u, 2u}) {
    params.layoutChannels = static_cast<float>(width);
    params.lfeIndex = width == 2 ? -1.0F : 3.0F;
    params.leftMask = 0x55;
    params.centerMask = 4;
    stageParams(kernel, params);
    const unsigned channels = width == 2 ? 2 : 8;
    process(channels, 0);
    ET_CHECK(std::abs(audio[0] - gain) < 1e-5F);
    const unsigned source = width == 2 ? 0 : width - 2;
    for (int i = 0; i < 60; ++i)
      process(channels, source);
    const float level = width == 2 ? gain : gain * 0.70710678F;
    ET_CHECK(std::abs(audio[0] - level) < 1e-5F);
    ET_CHECK(std::all_of(audio.begin() + block, audio.end(), [](float x) { return x == 0; }));
    // The first surround bank takes over from the stereo dry delay without losing LFE.
    if (width == 6) {
      for (int i = 0; i < 4; ++i)
        process(channels, 3);
      ET_CHECK(std::abs(audio[0] - gain * 0.5F) < 1e-5F);
    }
    params.latencyMode = -1;
    stageParams(kernel, params);
    process(channels, width == 6 ? 3 : 0);
    ET_CHECK((kernel.assetState(0) & (1u << 16)) != 0);
    if (width == 2)
      break;
    loadMatrix(kernel, width, true);
    params.latencyMode = 128;
    stageParams(kernel, params);
    if (width == 6) {
      for (int i = 0; i < 4; ++i) {
        process(channels, 3);
        ET_CHECK(std::all_of(audio.begin(), audio.begin() + 2 * block,
                             [gain](float x) { return std::abs(x - gain * 0.5F) < 1e-5F; }));
      }
    } else {
      process(channels, 0);
      ET_CHECK(std::abs(audio[0] - level) < 1e-5F);
    }
    for (int i = 0; i < 32; ++i)
      process(channels, 0);
    ET_CHECK(kernel.assetState(0) == ET_ASSET_STATE_ACTIVE);
  }
}

int main() {
  alignas(std::max_align_t) std::array<std::byte, 8192> storage{};
  const auto *descriptor = et_kernel_descriptor_SpeakerVirtualizerPlugin();
  if (!descriptor || descriptor->objectSize > storage.size())
    return 1;
  ET_CHECK(descriptor->paramsHash == Params::kHash);
  ET_CHECK(descriptor->paramsFloatCount == Params::kFloatCount);
  auto *kernel = descriptor->construct(storage.data());
  kernel->prepare(context);
  ET_CHECK(kernel->preparedSuccessfully());

  const auto stage = [&](float mode) {
    const Params params{mode, 160.0F, 100.0F, 0.0F, 2, 3, 1, 0, 1, 0};
    ET_CHECK(kernel->stageParameters(reinterpret_cast<const float *>(&params), Params::kFloatCount,
                                     Params::kHash) == ET_OK);
    kernel->applyPendingParameters();
  };
  const auto commit = [&](std::uint32_t rate) -> et_status {
    constexpr std::uint32_t frames = 256u;
    constexpr std::uint32_t bytes = 32u + 4u * frames * sizeof(float);
    const effetune::AssetBeginInfo info{4u,   frames, 3u, 128u, 1u, 0u, 0u, 2u, 16u * 1024u * 1024u,
                                        bytes};
    auto *payload = kernel->beginAsset(0u, info);
    if (!payload)
      return ET_ERR_STATE;
    const std::uint32_t header[]{0x31415445u, 4u, frames, rate, 3u, 0u, 0u, 0u};
    std::memcpy(payload, header, sizeof(header));
    std::memset(payload + sizeof(header), 0, bytes - sizeof(header));
    return kernel->commitAsset(0u, bytes, ET_ASSET_F32_MULTICH);
  };
  stage(128.0F);
  ET_CHECK(commit(44100u) == ET_ERR_ARGS);
  ET_CHECK((kernel->assetState(0u) & 0xffu) == ET_ASSET_STATE_ERROR);
  ET_CHECK(commit(48000u) == ET_OK);
  ET_CHECK(kernel->latencySamples() == 288u);

  std::array<float, 256> audio{};
  for (int i = 0; i < 64 && kernel->assetState(0u) == ET_ASSET_STATE_PREPARING; ++i)
    kernel->process(audio.data(), 2u, 128u, {0.0});
  ET_CHECK(kernel->assetState(0u) == ET_ASSET_STATE_ACTIVE);
  // A silent wet filter makes the return to delayed dry audible in the output.
  for (int i = 0; i < 4; ++i) {
    audio.fill(1.0F);
    kernel->process(audio.data(), 2u, 128u, {0.0});
  }
  ET_CHECK(audio.back() == 0.0F);
  stage(-1.0F);
  constexpr std::uint32_t ready = 1u << 16u;
  audio.fill(1.0F);
  kernel->process(audio.data(), 2u, 127u, {0.0});
  ET_CHECK((kernel->assetState(0u) & ready) == 0u);
  kernel->process(audio.data(), 2u, 1u, {0.0});
  ET_CHECK((kernel->assetState(0u) & ready) != 0u);
  ET_CHECK(audio[0] == 1.0F && audio[1] == 1.0F);
  testLayoutChange(*kernel);
  testMatrix(*kernel, 6, false);
  testMatrix(*kernel, 16, true);
  descriptor->destroy(kernel);
  return effetune::test::failures == 0 ? 0 : 1;
}
