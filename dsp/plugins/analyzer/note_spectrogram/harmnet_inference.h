#ifndef EFFETUNE_NOTE_SPECTROGRAM_HARMNET_INFERENCE_H
#define EFFETUNE_NOTE_SPECTROGRAM_HARMNET_INFERENCE_H
#include "event_kernel.h"
#include "harmnet_weights.h"
#include "pitch_display_weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#elif defined(_M_X64) || defined(__SSE2__)
#include <emmintrin.h>
#endif
namespace effetune::plugins::analyzer {
namespace harmnet_detail::stem {
inline constexpr std::uint32_t kPitches = 88u, kBins = 300u, kChannels = 24u, kHidden = 64u,
                               kRank = 16u;
inline constexpr std::uint32_t kHeads = 4u, kLayers = 8u, kGates = 3u * kHidden, kFluxBands = 8u;
// Ring of the input of stem layer `layer`: 3 frames of inputs x (300 + 2 x padding) floats.
constexpr std::uint32_t ringInputs(std::uint32_t layer) noexcept {
  return layer == 0u ? 2u : kChannels;
}
constexpr std::uint32_t ringDilation(std::uint32_t layer) noexcept {
  return static_cast<std::uint32_t>(harmnet_weights::kStemDilations[layer]);
}
constexpr std::uint32_t ringPadding(std::uint32_t layer) noexcept {
  return 3u * ringDilation(layer);
}
constexpr std::uint32_t ringStride(std::uint32_t layer) noexcept {
  return kBins + 2u * ringPadding(layer);
}
constexpr std::size_t ringOffset(std::uint32_t layer) noexcept {
  std::size_t offset = 0u;
  for (auto l = 0u; l < layer; ++l)
    offset += 3u * ringInputs(l) * ringStride(l);
  return offset;
}
inline constexpr std::size_t kHistoryFloats = ringOffset(kLayers);
static_assert(kHistoryFloats == 207900u);

} // namespace harmnet_detail::stem
// Fixed causal stem, interval mixer and recurrent heads; no processing-time allocation.
template <bool RetuneOnly> class BasicHarmNetInference final {
public:
  static constexpr std::uint32_t kPitches = 88u, kBins = 300u, kChannels = 24u, kHidden = 64u;
  static constexpr std::uint32_t kRank = 16u, kHeads = 4u, kLayers = 8u, kGates = 192u;

private:
  struct Separable {
    std::size_t depthwise_weight, depthwise_bias, pointwise_weight, pointwise_bias;
  };
  static constexpr std::array<Separable, kLayers> kSeparable = {{
      {0u, 0u, 0u, 0u},
      {harmnet_weights::kDepthwise1Weight, harmnet_weights::kDepthwise1Bias,
       harmnet_weights::kPointwise1Weight, harmnet_weights::kPointwise1Bias},
      {harmnet_weights::kDepthwise2Weight, harmnet_weights::kDepthwise2Bias,
       harmnet_weights::kPointwise2Weight, harmnet_weights::kPointwise2Bias},
      {harmnet_weights::kDepthwise3Weight, harmnet_weights::kDepthwise3Bias,
       harmnet_weights::kPointwise3Weight, harmnet_weights::kPointwise3Bias},
      {harmnet_weights::kDepthwise4Weight, harmnet_weights::kDepthwise4Bias,
       harmnet_weights::kPointwise4Weight, harmnet_weights::kPointwise4Bias},
      {harmnet_weights::kDepthwise5Weight, harmnet_weights::kDepthwise5Bias,
       harmnet_weights::kPointwise5Weight, harmnet_weights::kPointwise5Bias},
      {harmnet_weights::kDepthwise6Weight, harmnet_weights::kDepthwise6Bias,
       harmnet_weights::kPointwise6Weight, harmnet_weights::kPointwise6Bias},
      {harmnet_weights::kDepthwise7Weight, harmnet_weights::kDepthwise7Bias,
       harmnet_weights::kPointwise7Weight, harmnet_weights::kPointwise7Bias},
  }};
  static const float *weight(std::size_t offset) noexcept {
    return harmnet_weights::kWeights.data() + offset;
  }

  void inferArticulation(std::uint32_t pitch, const float *hp,
                         const std::array<float, kHeads> &prob) noexcept {
    using namespace harmnet_weights;
    if (!hasClassicRelease(pitch)) {
      const auto *row =
          weight(pitch < kClassicBegin ? kOnsetWeight + pitch * kDenseStride
                                       : kUpperWeight + (pitch - kClassicEnd) * kDenseStride);
      auto onset = row[kHidden];
      for (auto j = 0u; j < kHidden; ++j)
        onset += row[j] * hp[j];
      onset_logits_[pitch] = onset;
      return;
    }
    // The order matches the trained projections. The previous probabilities cover one hop.
    static constexpr std::array<unsigned, 37> attack = {
        0,  2,  3,  4,  6,  7,  8,  9,  10, 12, 13, 14, 15, 19, 20, 22, 23, 25, 29,
        30, 31, 32, 37, 40, 42, 43, 45, 46, 48, 49, 50, 52, 53, 54, 55, 56, 58};
    static constexpr std::array<unsigned, 9> held = {4, 6, 9, 17, 29, 41, 43, 54, 61};
    const auto *row = weight(kClassicWeight + (pitch - kClassicBegin) * kClassicStride);
    auto onset = row[44], keep = row[57];
    for (auto i = 0u; i < attack.size(); ++i)
      onset += row[i] * hp[attack[i]];
    for (auto i = 0u; i < kHeads; ++i)
      onset += row[37u + i] * prob[i];
    for (auto i = 0u; i < lag_[pitch].size(); ++i)
      onset += row[41u + i] * lag_[pitch][i];
    for (auto i = 0u; i < held.size(); ++i)
      keep += row[45u + i] * hp[held[i]];
    for (auto i = 0u; i < lag_[pitch].size(); ++i) {
      keep += row[54u + i] * prob[i];
      lag_[pitch][i] = prob[i];
    }
    onset_logits_[pitch] = onset;
    continuation_[pitch] = keep;
  }

public:
  void reset() noexcept {
    position_ = 0u;
    history_ready_ = use_history_ = false;
    history_.fill(0.0F);
    depthwise_.fill(0.0F);
    pointwise_.fill(0.0F);
    stem_.fill(0.0F);
    gathered_.fill(0.0F);
    normalized_.fill(0.0F);
    hidden_.fill(0.0F);
    logits_.fill(0.0F);
    onset_logits_.fill(0.0F);
    continuation_.fill(0.0F);
    lag_ = {};
    probabilities_ = {};
    resetEvent();
  }
  void begin() noexcept {
    position_ = (position_ + 1u) % 3u;
    use_history_ = history_ready_;
    history_ready_ = false;
  }
  // After the recurrent stage, the two historical taps of the next convolution
  // and the hidden-state projection are independent of the next input.
  void prepareHistory(std::uint32_t part, std::uint32_t parts, std::uint32_t first,
                      std::uint32_t last) noexcept
    requires(!RetuneOnly)
  {
    // Relative scheduling units: two input channels, one depthwise row, three GRU gates.
    constexpr auto dense = 2u * kChannels;
    constexpr auto stem = dense + (kLayers - 2u) * kChannels;
    const auto work = stem + 3u * (last - first);
    const auto end = (part + 1u) * work / parts;
    for (auto i = part * work / parts; i < end; ++i) {
      if (i < dense) {
        if (i % 2u == 0u)
          prepareConvolution(0u, i / 2u);
      } else if (i < stem) {
        prepareConvolution(1u + (i - dense) / kChannels, (i - dense) % kChannels);
      } else if ((i - stem) % 3u == 0u) {
        const auto pitch = first + (i - stem) / 3u;
        projectHidden(history_gates_.data() + pitch * kGates, hidden_.data() + pitch * kHidden);
      }
    }
    if (part + 1u == parts) {
      history_ready_ = true;
      history_first_ = first;
      history_last_ = last;
    }
  }
  void setInput(std::uint32_t channel, const float *features, std::uint32_t begin,
                std::uint32_t end) noexcept {
    auto *dest = slot(0u, 0u) + channel * harmnet_detail::stem::ringStride(0u) +
                 harmnet_detail::stem::ringPadding(0u);
    const auto *scale = weight(harmnet_weights::kInputScale) + channel * kBins;
    const auto *shift = weight(harmnet_weights::kInputShift) + channel * kBins;
    for (auto i = begin; i < end; ++i)
      dest[i] = features[i] * scale[i] + shift[i];
  }
  void convolution(std::uint32_t layer, std::uint32_t begin, std::uint32_t end) noexcept {
    if (layer == 0u)
      denseConvolution(begin, end);
    else
      separableConvolution(layer, begin, end);
  }
  void gather(std::uint32_t begin, std::uint32_t end) noexcept {
    for (auto p = begin; p < end; ++p) {
      auto *a = gathered_.data() + p * kHidden;
      std::copy_n(weight(harmnet_weights::kGatherBias) + p * kHidden, kHidden, a);
      for (auto k = 0u; k < harmnet_weights::kGatherStarts.size(); ++k) {
        const auto bin = static_cast<int>(3u * p) + harmnet_weights::kGatherStarts[k];
        if (bin < 0 || bin >= static_cast<int>(kBins))
          continue;
        harmnet_detail::accumulateRows<kChannels, kHidden>(
            a, weight(harmnet_weights::kGatherWeight) + k * kChannels * kHidden,
            stem_.data() + bin * kChannels);
      }
      for (auto j = 0u; j < kHidden; ++j)
        if (a[j] < 0.0F)
          a[j] = 0.0F;
    }
  }
  void pitchConvolution(std::uint32_t begin, std::uint32_t end) noexcept {
    for (auto p = begin; p < end; ++p) {
      std::array<float, kRank> m{};
      std::copy_n(weight(harmnet_weights::kIntervalBias), kRank, m.data());
      for (auto q = 0u; q < harmnet_weights::kIntervalOffsets.size(); ++q) {
        const auto pp = static_cast<int>(p) + harmnet_weights::kIntervalOffsets[q];
        if (pp < 0 || pp >= static_cast<int>(kPitches))
          continue;
        harmnet_detail::accumulateRows<kHidden, kRank>(
            m.data(), weight(harmnet_weights::kIntervalWeight) + q * kHidden * kRank,
            gathered_.data() + pp * kHidden);
      }
      for (auto &value : m)
        value = value > 0.0F ? value : 0.0F;
      auto *y = normalized_.data() + p * kHidden;
      std::copy_n(weight(harmnet_weights::kMixBias), kHidden, y);
      harmnet_detail::accumulateRows<kRank, kHidden>(y, weight(harmnet_weights::kMixWeight),
                                                     m.data());

      const auto *residual = gathered_.data() + p * kHidden;
      float mean = 0.0F;
      for (auto j = 0u; j < kHidden; ++j) {
        y[j] += residual[j];
        mean += y[j];
      }
      mean /= static_cast<float>(kHidden);
      float variance = 0.0F;
      for (auto j = 0u; j < kHidden; ++j) {
        const auto d = y[j] - mean;
        variance += d * d;
      }
      variance /= static_cast<float>(kHidden);
      const auto inverse = 1.0F / std::sqrt(variance + 1e-5F);
      const auto *gamma = weight(harmnet_weights::kNormWeight),
                 *beta = weight(harmnet_weights::kNormBias);
      for (auto j = 0u; j < kHidden; ++j)
        y[j] = (y[j] - mean) * inverse * gamma[j] + beta[j];
    }
  }
  void setEventEnabled(bool enabled) noexcept { event_enabled_ = enabled; }
  void resetEvent() noexcept {
    event_.reset();
    event_onsets_.fill(0.0F);
  }
  void updateEventFlux(const float *spectrum) noexcept {
    if (event_enabled_)
      event_.updateFlux(spectrum);
  }
  void inferEvents(std::uint32_t begin, std::uint32_t end) noexcept {
    if (event_enabled_)
      for (auto p = std::max(begin, harmnet_weights::kEventMinimumMidi - 21u);
           p < end && p + 21u <= harmnet_weights::kOnsetMaximumMidi; ++p) {
        const std::array<float, 5> evidence{probability(p, 0), probability(p, 1), probability(p, 2),
                                            probability(p, 3),
                                            (static_cast<float>(p) - 36.F) / 30.F};
        event_onsets_[p] = sigmoid(event_.infer(p, hidden_.data() + p * kHidden, evidence.data()));
      }
  }
  void recurrent(std::uint32_t begin, std::uint32_t end,
                 bool includeOnsets = !RetuneOnly) noexcept {
    std::array<float, kGates> gi{}, gh{};
    for (auto p = begin; p < end; ++p) {
      const auto *x = normalized_.data() + p * kHidden;
      auto *hp = hidden_.data() + p * kHidden;
      std::copy_n(weight(harmnet_weights::kGruInputBias), kGates, gi.data());
      harmnet_detail::accumulateRows<kHidden, kGates>(gi.data(),
                                                      weight(harmnet_weights::kGruInputWeight), x);
      if constexpr (RetuneOnly) {
        projectHidden(gh.data(), hp);
      } else if (use_history_ && p >= history_first_ && p < history_last_) {
        std::copy_n(history_gates_.data() + p * kGates, kGates, gh.data());
      } else {
        projectHidden(gh.data(), hp);
      }

      for (auto j = 0u; j < kHidden; ++j) {
        const auto r = sigmoid(gi[j] + gh[j]), z = sigmoid(gi[kHidden + j] + gh[kHidden + j]);
        const auto n = std::tanh(gi[2u * kHidden + j] + r * gh[2u * kHidden + j]);
        hp[j] = (1.0F - z) * n + z * hp[j];
      }
      auto *logit = logits_.data() + p * kHeads;
      std::copy_n(weight(harmnet_weights::kPresenceBias) + p * kHeads, kHeads, logit);
      harmnet_detail::accumulateRows<kHidden, kHeads>(logit,
                                                      weight(harmnet_weights::kPresenceWeight), hp);

      auto &prob = probabilities_[p];
      for (auto i = 0u; i < kHeads; ++i)
        prob[i] = sigmoid(logit[i]);
      if (includeOnsets)
        inferArticulation(p, hp, prob);
    }
  }
  float continuation(std::uint32_t pitch) const noexcept { return continuation_[pitch]; }
  void copyTimbreFeatures(std::uint32_t pitch, float *a, float *z) const noexcept {
    for (auto h = 0u; h < harmnet_weights::kTimbreStarts.size(); ++h) {
      const auto bin = static_cast<int>(3u * pitch) + harmnet_weights::kTimbreStarts[h];
      if (bin < 0 || bin >= static_cast<int>(kBins))
        std::fill_n(a + h * kChannels, kChannels, 0.0F);
      else
        std::copy_n(stem_.data() + bin * kChannels, kChannels, a + h * kChannels);
    }
    std::copy_n(hidden_.data() + pitch * kHidden, kHidden, z);
  }
  template <class Extra> float displayPitch(unsigned p, const Extra &extra) const noexcept {
    using namespace pitch_display_weights;
    const auto &prob = probabilities_[p];
    if (prob[0] <= .004F || prob[0] >= .985F)
      return prob[0];
    std::array<float, 32u> x{};
    std::copy_n(bias, 32u, x.data());
    harmnet_detail::accumulateRows<64u, 32u>(x.data(), projection, hidden_.data() + p * kHidden);
    std::array<float, 72> features;
    extra.features(features.data(), p);
    harmnet_detail::accumulateRows<72u, 32u>(x.data(), projection + 64 * 32, features.data());
    float y = individual[p];
    for (unsigned j = 0; j < 32u; ++j)
      y += output[j] * (x[j] > 0.0F ? x[j] : 0.0F);
    return sigmoid(logits_[p * kHeads] + std::clamp(y, -4.F, 4.F));
  }

  float probability(std::uint32_t pitch, std::uint32_t head) const noexcept {
    return probabilities_[pitch][head];
  }
  float classicOnset(std::uint32_t pitch) const noexcept { return sigmoid(onset_logits_[pitch]); }
  // Harmony uses its own calibration of the raw attack logit.
  float onset(std::uint32_t pitch) const noexcept {
    using namespace harmnet_weights;
    if (!hasClassicRelease(pitch))
      return classicOnset(pitch);
    const auto *row = weight(kHarmonyWeight + (pitch - kClassicBegin) * kHarmonyStride);
    const auto *hp = hidden_.data() + pitch * kHidden;
    auto v = row[6];
    v += row[0] * hp[1];
    v += row[1] * hp[13];
    v += row[2] * hp[33];
    v += row[3] * hp[34];
    v += row[4] * hp[62];
    v += row[5] * onset_logits_[pitch];
    return sigmoid(v);
  }
  float ending(unsigned p) const noexcept { return event_.ending(p); }
  float sustain(unsigned p) const noexcept { return event_.sustain(p); }
  float eventOnset(std::uint32_t pitch) const noexcept { return event_onsets_[pitch]; }

  const auto &hidden() const noexcept { return hidden_; }
  const auto &logits() const noexcept { return logits_; }

private:
  static void projectHidden(float *gates, const float *hidden) noexcept {
    // Reset and update biases are already included in the input projection.
    std::fill_n(gates, 2u * kHidden, 0.0F);
    std::copy_n(weight(harmnet_weights::kGruHiddenBias + 2u * kHidden), kHidden,
                gates + 2u * kHidden);
    harmnet_detail::accumulateRows<kHidden, kGates>(
        gates, weight(harmnet_weights::kGruHiddenWeight), hidden);
  }
  void prepareConvolution(std::uint32_t layer, std::uint32_t channel) noexcept {
    using namespace harmnet_detail::stem;
    // The expired age-two slice becomes next hop's destination. The final layer
    // writes to the gathered stem instead and has no spare ring slice.
    auto *dest = slot(layer + 1u, 2u) + channel * ringStride(layer + 1u) + ringPadding(layer + 1u);
    if (layer == 0u) {
      std::fill_n(dest, kBins, weight(harmnet_weights::kConv0Bias)[channel]);
      const auto *w = weight(harmnet_weights::kConv0Weight);
      for (auto tap = 0u; tap < 2u; ++tap) {
        const auto *source = slot(0u, 1u - tap) + ringPadding(0u);
        for (auto ci = 0u; ci < 2u; ++ci)
          convolveRow<7u>(dest, source + ci * ringStride(0u),
                          w + ((channel * 2u + ci) * 3u + tap) * 7u, 1u, 0u, kBins);
      }
    } else {
      const auto &block = kSeparable[layer];
      std::fill_n(dest, kBins, weight(block.depthwise_bias)[channel]);
      const auto *w = weight(block.depthwise_weight) + channel * 21u;
      for (auto tap = 0u; tap < 2u; ++tap) {
        const auto *source =
            slot(layer, 1u - tap) + channel * ringStride(layer) + ringPadding(layer);
        convolveRow<7u>(dest, source, w + tap * 7u, ringDilation(layer), 0u, kBins);
      }
    }
  }
  float *slot(std::uint32_t layer, std::uint32_t age) noexcept {
    return history_.data() + harmnet_detail::stem::ringOffset(layer) +
           ((position_ + 3u - age) % 3u) * harmnet_detail::stem::ringInputs(layer) *
               harmnet_detail::stem::ringStride(layer);
  }
  // Layer 0: dense 3 x 7 convolution of the 2 input windows, then relu (harmnet_inference.h
  // convolution).
  void denseConvolution(std::uint32_t begin, std::uint32_t end) noexcept {
    const auto *w = weight(harmnet_weights::kConv0Weight),
               *bias = weight(harmnet_weights::kConv0Bias);
    auto *output = slot(1u, 0u) + harmnet_detail::stem::ringPadding(1u);
    for (auto co = 0u; co < kChannels; ++co) {
      auto *dest = output + co * harmnet_detail::stem::ringStride(1u);
      if (!use_history_)
        std::fill(dest + begin, dest + end, bias[co]);
      for (auto tap = use_history_ ? 2u : 0u; tap < 3u; ++tap) {
        const auto *source = slot(0u, 2u - tap) + harmnet_detail::stem::ringPadding(0u);
        for (auto ci = 0u; ci < 2u; ++ci)
          convolveRow<7u>(dest, source + ci * harmnet_detail::stem::ringStride(0u),
                          w + ((co * 2u + ci) * 3u + tap) * 7u, 1u, begin, end);
      }
      for (auto f = begin; f < end; ++f)
        if (dest[f] < 0.0F)
          dest[f] = 0.0F;
    }
  }
  // Layers 1..7: depthwise 3 x 7 at the layer's dilation, pointwise 24 x 24, and the residual input
  // + relu(y). The output is the next layer's ring, or after layer 7 the stem output transposed to
  // [300][24].
  void separableConvolution(std::uint32_t layer, std::uint32_t begin, std::uint32_t end) noexcept {
    const auto &blocks = kSeparable[layer];
    const auto *dw = weight(blocks.depthwise_weight), *dw_bias = weight(blocks.depthwise_bias);
    const auto *pw = weight(blocks.pointwise_weight), *pw_bias = weight(blocks.pointwise_bias);
    const auto in_stride = harmnet_detail::stem::ringStride(layer),
               in_padding = harmnet_detail::stem::ringPadding(layer),
               dil = harmnet_detail::stem::ringDilation(layer);
    // All 3 taps are summed in one pass, in the same bias, tap, kernel order as separate rows.
    const auto step = static_cast<int>(dil);
    for (auto c = 0u; c < kChannels; ++c) {
      auto *dest = depthwise_.data() + c * kBins;
      const auto *w = dw + c * 21u;
      if (use_history_ && layer + 1u < kLayers) {
        const auto *saved = slot(layer + 1u, 0u) +
                            c * harmnet_detail::stem::ringStride(layer + 1u) +
                            harmnet_detail::stem::ringPadding(layer + 1u);
        std::copy(saved + begin, saved + end, dest + begin);
        convolveRow<7u>(dest, slot(layer, 0u) + c * in_stride + in_padding, w + 14u, dil, begin,
                        end);
        continue;
      }
      const auto bias = dw_bias[c];
      const float *rows[3];
      for (auto tap = 0u; tap < 3u; ++tap)
        rows[tap] = slot(layer, 2u - tap) + c * in_stride + in_padding;
      auto f = begin;
#if defined(__wasm_simd128__)
      if constexpr (RetuneOnly) {
        v128_t weights[21];
        for (auto i = 0u; i < 21u; ++i)
          weights[i] = wasm_f32x4_splat(w[i]);
        for (; f + 4u <= end; f += 4u) {
          auto value = wasm_f32x4_splat(bias);
          for (auto tap = 0u; tap < 3u; ++tap) {
            const auto *source = rows[tap] + static_cast<int>(f);
            for (auto k = 0u; k < 7u; ++k) {
              const auto samples = wasm_v128_load(source + step * (static_cast<int>(k) - 3));
              value = wasm_f32x4_add(value, wasm_f32x4_mul(weights[tap * 7u + k], samples));
            }
          }
          wasm_v128_store(dest + f, value);
        }
      }
#elif defined(_M_X64) || defined(__SSE2__)
      {
        __m128 weights[21];
        for (auto i = 0u; i < 21u; ++i)
          weights[i] = _mm_set1_ps(w[i]);
        for (; f + 4u <= end; f += 4u) {
          auto value = _mm_set1_ps(bias);
          for (auto tap = 0u; tap < 3u; ++tap) {
            const auto *source = rows[tap] + static_cast<int>(f);
            for (auto k = 0u; k < 7u; ++k) {
              const auto samples = _mm_loadu_ps(source + step * (static_cast<int>(k) - 3));
              value = _mm_add_ps(value, _mm_mul_ps(weights[tap * 7u + k], samples));
            }
          }
          _mm_storeu_ps(dest + f, value);
        }
      }
#endif
      for (; f < end; ++f) {
        auto value = bias;
        for (auto tap = 0u; tap < 3u; ++tap) {
          const auto *source = rows[tap] + static_cast<int>(f);
          for (auto k = 0u; k < 7u; ++k)
            value += w[tap * 7u + k] * source[step * (static_cast<int>(k) - 3)];
        }
        dest[f] = value;
      }
    }

    // Output channels are accumulated kPointwiseBlock at a time so each depthwise row is loaded
    // once per block; every output keeps the bias-then-ci summation order.
    const auto *input = slot(layer, 0u) + in_padding;
    for (auto first = 0u; first < kChannels; first += kPointwiseBlock) {
      for (auto b = 0u; b < kPointwiseBlock; ++b) {
        auto *acc = pointwise_.data() + b * kBins;
        for (auto f = begin; f < end; ++f)
          acc[f] = pw_bias[first + b];
      }
      for (auto ci = 0u; ci < kChannels; ++ci) {
        const auto *x = depthwise_.data() + ci * kBins;
        const auto *w = pw + first * kChannels + ci;
        const auto w0 = w[0], w1 = w[kChannels], w2 = w[2u * kChannels], w3 = w[3u * kChannels];
        auto *acc0 = pointwise_.data(), *acc1 = acc0 + kBins, *acc2 = acc1 + kBins,
             *acc3 = acc2 + kBins;
        auto f = begin;
#if defined(_M_X64) || defined(__SSE2__)
        const auto a = _mm_set1_ps(w0), b0 = _mm_set1_ps(w1);
        const auto c0 = _mm_set1_ps(w2), d0 = _mm_set1_ps(w3);
        for (; f + 4u <= end; f += 4u) {
          const auto v = _mm_loadu_ps(x + f);
          _mm_storeu_ps(acc0 + f, _mm_add_ps(_mm_loadu_ps(acc0 + f), _mm_mul_ps(a, v)));
          _mm_storeu_ps(acc1 + f, _mm_add_ps(_mm_loadu_ps(acc1 + f), _mm_mul_ps(b0, v)));
          _mm_storeu_ps(acc2 + f, _mm_add_ps(_mm_loadu_ps(acc2 + f), _mm_mul_ps(c0, v)));
          _mm_storeu_ps(acc3 + f, _mm_add_ps(_mm_loadu_ps(acc3 + f), _mm_mul_ps(d0, v)));
        }
#endif
        for (; f < end; ++f) {
          const auto v = x[f];
          acc0[f] += w0 * v;
          acc1[f] += w1 * v;
          acc2[f] += w2 * v;
          acc3[f] += w3 * v;
        }
      }
      for (auto b = 0u; b < kPointwiseBlock; ++b) {
        const auto co = first + b;
        const auto *acc = pointwise_.data() + b * kBins;
        const auto *residual = input + co * in_stride;
        if (layer + 1u < kLayers) {
          auto *dest = slot(layer + 1u, 0u) + co * harmnet_detail::stem::ringStride(layer + 1u) +
                       harmnet_detail::stem::ringPadding(layer + 1u);
          for (auto f = begin; f < end; ++f)
            dest[f] = residual[f] + (acc[f] > 0.0F ? acc[f] : 0.0F);
        } else {
          for (auto f = begin; f < end; ++f)
            stem_[f * kChannels + co] = residual[f] + (acc[f] > 0.0F ? acc[f] : 0.0F);
        }
      }
    }
  }
  static constexpr std::uint32_t kPointwiseBlock = 4u;
  static_assert(kChannels % kPointwiseBlock == 0u);
  static float sigmoid(float x) noexcept { return 1.0F / (1.0F + std::exp(-x)); }
  template <std::uint32_t Kernel>
  static void convolveRow(float *dest, const float *source, const float *w, std::uint32_t dilation,
                          std::uint32_t begin, std::uint32_t end) noexcept {
    auto f = begin;
#if defined(__wasm_simd128__)
    if constexpr (RetuneOnly) {
      v128_t weights[Kernel];
      for (auto k = 0u; k < Kernel; ++k)
        weights[k] = wasm_f32x4_splat(w[k]);
      for (; f + 4u <= end; f += 4u) {
        auto value = wasm_v128_load(dest + f);
        for (auto k = 0u; k < Kernel; ++k) {
          const auto offset =
              static_cast<int>(dilation) * (static_cast<int>(k) - static_cast<int>(Kernel / 2u));
          const auto samples = wasm_v128_load(source + static_cast<int>(f) + offset);
          value = wasm_f32x4_add(value, wasm_f32x4_mul(weights[k], samples));
        }
        wasm_v128_store(dest + f, value);
      }
    }
#elif defined(_M_X64) || defined(__SSE2__)
    {
      __m128 weights[Kernel];
      for (auto k = 0u; k < Kernel; ++k)
        weights[k] = _mm_set1_ps(w[k]);
      for (; f + 4u <= end; f += 4u) {
        auto value = _mm_loadu_ps(dest + f);
        for (auto k = 0u; k < Kernel; ++k) {
          const auto offset =
              static_cast<int>(dilation) * (static_cast<int>(k) - static_cast<int>(Kernel / 2u));
          const auto samples = _mm_loadu_ps(source + static_cast<int>(f) + offset);
          value = _mm_add_ps(value, _mm_mul_ps(weights[k], samples));
        }
        _mm_storeu_ps(dest + f, value);
      }
    }
#endif
    for (; f < end; ++f) {
      auto value = dest[f];
      const auto *center = source + static_cast<int>(f);
      for (auto k = 0u; k < Kernel; ++k)
        value += w[k] * center[static_cast<int>(dilation) *
                               (static_cast<int>(k) - static_cast<int>(Kernel / 2u))];
      dest[f] = value;
    }
  }

  bool use_history_ = false, history_ready_ = false;
  std::uint32_t history_first_ = 0u, history_last_ = 0u;
  std::array<float, RetuneOnly ? 0u : kPitches * kGates> history_gates_{};
  std::uint32_t position_ = 0u;
  std::array<float, harmnet_detail::stem::kHistoryFloats> history_{};
  std::array<float, kChannels * kBins> depthwise_{};
  std::array<float, kPointwiseBlock * kBins> pointwise_{};
  std::array<float, kBins * kChannels> stem_{};
  std::array<float, kPitches * kHidden> gathered_{}, normalized_{}, hidden_{};
  std::array<float, kPitches * kHeads> logits_{};
  std::array<float, kPitches> onset_logits_{}, continuation_{};
  std::array<std::array<float, kHeads>, kPitches> probabilities_{};
  std::array<std::array<float, 3>, kPitches> lag_{};
  harmnet_detail::EventKernel event_;
  std::array<float, kPitches> event_onsets_{};
  bool event_enabled_ = false;
};
using HarmNetInference = BasicHarmNetInference<false>;
} // namespace effetune::plugins::analyzer
#endif
