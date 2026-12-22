#ifndef EFFETUNE_CHORD_KEY_WEIGHTS_H
#define EFFETUNE_CHORD_KEY_WEIGHTS_H
#include "chord_key_weights.generated.h"
#include <array>
#include <cstdint>

namespace effetune::plugins::analyzer::chord_key_weights {
inline constexpr unsigned kKeyLag = 15u, kKeyStreak = 5u;
inline constexpr float kKeyMargin = .25F;
inline constexpr unsigned kProbabilityHistory = 10u;
inline constexpr std::array<std::array<std::uint8_t, 2>, 38> kVocabulary = {
    {{0u, 0u}, {0u, 4u}, {0u, 7u}, {1u, 0u},  {1u, 3u},  {1u, 7u}, {2u, 0u}, {2u, 3u},
     {2u, 6u}, {3u, 0u}, {3u, 4u}, {3u, 8u},  {4u, 0u},  {4u, 4u}, {4u, 7u}, {4u, 11u},
     {5u, 0u}, {5u, 3u}, {5u, 7u}, {5u, 10u}, {6u, 0u},  {6u, 4u}, {6u, 7u}, {6u, 10u},
     {7u, 0u}, {7u, 3u}, {7u, 6u}, {7u, 9u},  {8u, 0u},  {8u, 3u}, {8u, 6u}, {8u, 10u},
     {9u, 0u}, {9u, 2u}, {9u, 7u}, {10u, 0u}, {10u, 5u}, {10u, 7u}}};

} // namespace effetune::plugins::analyzer::chord_key_weights
#endif
