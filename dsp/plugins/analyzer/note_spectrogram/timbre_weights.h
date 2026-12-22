#pragma once
#include "timbre_weights.generated.h"
#include <array>

namespace effetune::plugins::analyzer::timbre_weights {
inline constexpr unsigned kMu = 0u;
inline constexpr unsigned kSd = 536u;
inline constexpr unsigned kFrame = 1072u;
inline constexpr unsigned kFrameB = 26800u;
inline constexpr unsigned kFrameN = 26848u;
inline constexpr unsigned kPre = 26944u;
inline constexpr unsigned kPreB = 34528u;
inline constexpr unsigned kAcoustic = 34576u;
inline constexpr unsigned kFinalN = 60136u;
inline constexpr unsigned kFinal = 60232u;
inline constexpr unsigned kFinalB = 60664u;
inline constexpr unsigned kDirectN = 60673u;
inline constexpr unsigned kDirect = 60769u;
inline constexpr unsigned kDirectB = 61201u;
inline constexpr unsigned kGate = 61210u;
inline constexpr unsigned kGateB = 61642u;
inline constexpr unsigned kInterval = 61651u;
inline constexpr unsigned kDelay = 62139u;
struct Block {
  unsigned norm, keys, keysB, position, post, postB, nn, fc, fcB, out, outB;
};
inline constexpr Block blocks[] = {
    {34672, 34768, 37840, 37904, 37916, 39452, 39500, 39596, 43436, 43516, 47356},
    {47404, 47500, 50572, 50636, 50648, 52184, 52232, 52328, 56168, 56248, 60088}};

} // namespace effetune::plugins::analyzer::timbre_weights