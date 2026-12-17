#include "SpeakerVirtualizerPluginParams.h"
#include "test_support.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>

extern "C" const effetune::KernelDescriptor *
et_kernel_descriptor_SpeakerVirtualizerPlugin() noexcept;

int main() {
  using Params = effetune::generated::SpeakerVirtualizerPluginParams;
  alignas(std::max_align_t) std::array<std::byte, 8192> storage{};
  const auto *descriptor = et_kernel_descriptor_SpeakerVirtualizerPlugin();
  if (!descriptor || descriptor->objectSize > storage.size())
    return 1;
  ET_CHECK(descriptor->paramsHash == Params::kHash);
  ET_CHECK(descriptor->paramsFloatCount == Params::kFloatCount);
  auto *kernel = descriptor->construct(storage.data());
  kernel->prepare({48000.0F, 2u, 128u});
  ET_CHECK(kernel->preparedSuccessfully());

  const auto stage = [&](float mode) {
    const Params params{mode, 160.0F, 100.0F, 0.0F};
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
  descriptor->destroy(kernel);
  return effetune::test::failures == 0 ? 0 : 1;
}
