// Pitch model with four presence heads, Classic articulation and joint note boundaries.
#ifndef EFFETUNE_NOTE_SPECTROGRAM_HARMNET_WEIGHTS_H
#define EFFETUNE_NOTE_SPECTROGRAM_HARMNET_WEIGHTS_H

#include <array>
#include <cstddef>

#include "harmnet_weights.generated.h"

namespace effetune::plugins::analyzer::harmnet_weights {
inline constexpr std::size_t kInputScale = 0u;
inline constexpr std::size_t kInputShift = 600u;
inline constexpr std::size_t kConv0Weight = 1200u;
inline constexpr std::size_t kConv0Bias = 2208u;
inline constexpr std::size_t kDepthwise1Weight = 2232u;
inline constexpr std::size_t kDepthwise1Bias = 2736u;
inline constexpr std::size_t kPointwise1Weight = 2760u;
inline constexpr std::size_t kPointwise1Bias = 3336u;
inline constexpr std::size_t kDepthwise2Weight = 3360u;
inline constexpr std::size_t kDepthwise2Bias = 3864u;
inline constexpr std::size_t kPointwise2Weight = 3888u;
inline constexpr std::size_t kPointwise2Bias = 4464u;
inline constexpr std::size_t kDepthwise3Weight = 4488u;
inline constexpr std::size_t kDepthwise3Bias = 4992u;
inline constexpr std::size_t kPointwise3Weight = 5016u;
inline constexpr std::size_t kPointwise3Bias = 5592u;
inline constexpr std::size_t kDepthwise4Weight = 5616u;
inline constexpr std::size_t kDepthwise4Bias = 6120u;
inline constexpr std::size_t kPointwise4Weight = 6144u;
inline constexpr std::size_t kPointwise4Bias = 6720u;
inline constexpr std::size_t kDepthwise5Weight = 6744u;
inline constexpr std::size_t kDepthwise5Bias = 7248u;
inline constexpr std::size_t kPointwise5Weight = 7272u;
inline constexpr std::size_t kPointwise5Bias = 7848u;
inline constexpr std::size_t kDepthwise6Weight = 7872u;
inline constexpr std::size_t kDepthwise6Bias = 8376u;
inline constexpr std::size_t kPointwise6Weight = 8400u;
inline constexpr std::size_t kPointwise6Bias = 8976u;
inline constexpr std::size_t kDepthwise7Weight = 9000u;
inline constexpr std::size_t kDepthwise7Bias = 9504u;
inline constexpr std::size_t kPointwise7Weight = 9528u;
inline constexpr std::size_t kPointwise7Bias = 10104u;
inline constexpr std::size_t kGatherWeight = 10128u;
inline constexpr std::size_t kGatherBias = 37776u;
inline constexpr std::size_t kIntervalWeight = 43408u;
inline constexpr std::size_t kIntervalBias = 58768u;
inline constexpr std::size_t kMixWeight = 58784u;
inline constexpr std::size_t kMixBias = 59808u;
inline constexpr std::size_t kNormWeight = 59872u;
inline constexpr std::size_t kNormBias = 59936u;
inline constexpr std::size_t kGruInputWeight = 60000u;
inline constexpr std::size_t kGruHiddenWeight = 72288u;
inline constexpr std::size_t kGruInputBias = 84576u;
inline constexpr std::size_t kGruHiddenBias = 84768u;
// The first 128 hidden biases are folded into the corresponding input biases.
inline constexpr std::size_t kWindowCoefficients = kGruHiddenBias;
inline constexpr std::size_t kPresenceWeight = 84960u;
inline constexpr std::size_t kPresenceBias = 85216u;
inline constexpr std::size_t kEventContextWeight = 85568u;
inline constexpr std::size_t kEventEvidenceWeight = 86464u;
inline constexpr std::size_t kEventFluxWeight = 86544u;
inline constexpr std::size_t kEventInputBias = 86672u;
inline constexpr std::size_t kEventGruInputWeight = 86688u;
inline constexpr std::size_t kEventGruHiddenWeight = 87456u;
inline constexpr std::size_t kEventGruInputBias = 88224u;
inline constexpr std::size_t kEventGruHiddenBias = 88272u;
inline constexpr std::size_t kEventOutputWeight = 88320u;
inline constexpr std::size_t kEventOutputBias = 88368u;
inline constexpr std::size_t kOnsetWeight = 88371u;

inline constexpr std::array<int, 18> kGatherStarts = {-35, 1,   22,  37,  58,  73,  85,  94,  102,
                                                      109, 115, 121, 126, 130, 134, 138, 142, 145};
inline constexpr std::array<int, 15> kIntervalOffsets = {0,  1,  -1,  2,  -2,  5,  -5, 7,
                                                         -7, 12, -12, 19, -19, 24, -24};
inline constexpr std::array<int, 9> kTimbreStarts = {-35, 1, 37, 58, 73, 85, 94, 102, 109};
inline constexpr std::array<int, 8> kStemDilations = {1, 1, 2, 4, 8, 16, 32, 64};

inline constexpr int kOnsetMaximumMidi = 83;
// MIDI 28-83 uses compact onset and continuation heads. Other pitches use a dense onset.
inline constexpr unsigned kClassicBegin = 28u - 21u, kClassicEnd = kOnsetMaximumMidi - 21u + 1u;
inline constexpr unsigned kDenseStride = 65u, kClassicStride = 58u, kHarmonyStride = 7u;
inline constexpr unsigned kClassicCount = kClassicEnd - kClassicBegin;
inline constexpr auto kClassicWeight = kOnsetWeight + kClassicBegin * kDenseStride;
inline constexpr auto kUpperWeight = kClassicWeight + kClassicCount * kClassicStride;
inline constexpr auto kHarmonyWeight = kUpperWeight + (88u - kClassicEnd) * kDenseStride;
static_assert(kHarmonyWeight + kClassicCount * kHarmonyStride == kWeights.size());
constexpr bool hasClassicRelease(unsigned pitch) noexcept {
  return pitch >= kClassicBegin && pitch < kClassicEnd;
}
// Below D1 there are too few labeled attacks for reliable joint boundaries.
inline constexpr unsigned kEventMinimumMidi = 26u;
} // namespace effetune::plugins::analyzer::harmnet_weights

#endif
