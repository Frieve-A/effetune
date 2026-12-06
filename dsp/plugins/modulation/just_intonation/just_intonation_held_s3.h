#ifndef EFFETUNE_JUST_INTONATION_HELD_S3_H
#define EFFETUNE_JUST_INTONATION_HELD_S3_H

#include "just_intonation_core.h"
#include "just_intonation_model.h"
#include "just_intonation_s3.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <limits>

namespace effetune::plugins::modulation::just_intonation {

inline constexpr auto kS3PublicationLookahead = kModelDelay - kCoreHop;
inline constexpr auto kOrdinaryEvenCount = kCoreHop / 2u;
inline constexpr auto kHeldEvenCount = (ModelRateFilter::kRadius + 1u) / 2u;
using OrdinaryS3Row = std::array<CoreInput, kOrdinaryEvenCount>;
using HeldS3Row = std::array<CoreInput, kHeldEvenCount>;

struct HeldS3Lane {
  std::array<Complex, 2> coefficient{};
  double carrierPhase = 0.0;
  double carrierStep = 0.0;
  double rotation = 0.0;
  double rotationStep = 0.0;
  std::int64_t firstContribution = 0;
  bool eligible = true;
};

class HeldS3Accumulator final {
public:
  void reset() noexcept { data_ = {}; }

  void addLane(std::int64_t row, const HeldS3Lane &lane, std::uint32_t channels) noexcept {
    constexpr std::array<Complex, 2> zero{};
    const auto start = row * kCoreHop;
    if (!lane.eligible || lane.coefficient == zero ||
        (lane.rotation == 0.0 && lane.rotationStep == 0.0) ||
        lane.firstContribution >= start + ModelRateFilter::kRadius)
      return;
    auto phase = oscillator(lane.carrierPhase);
    auto rotation = oscillator(lane.rotation);
    const auto phaseStride = oscillator(lane.carrierStep);
    const auto rotationStride = oscillator(lane.rotationStep);
    for (std::size_t j = 0u; j < data_.size(); ++j) {
      if (start + static_cast<std::int64_t>(2u * j) >= lane.firstContribution) {
        const auto factor = 2.0 * phase * (rotation - 1.0);
        data_[j][0] += (lane.coefficient[0] * factor).real();
        if (channels == 2u)
          data_[j][1] += (lane.coefficient[1] * factor).real();
      }
      phase *= phaseStride;
      phase *= phaseStride;
      rotation *= rotationStride;
      rotation *= rotationStride;
    }
  }

  [[nodiscard]] HeldS3Row render(std::uint32_t channels) const noexcept {
    HeldS3Row result{};
    for (std::size_t i = 0u; i < data_.size(); ++i) {
      const auto left = checked(data_[i][0]);
      result[i] = {left, channels == 1u ? left : checked(data_[i][1])};
    }
    return result;
  }

private:
  static float checked(double value) noexcept {
    return std::isfinite(value) && std::abs(value) <= std::numeric_limits<float>::max()
               ? static_cast<float>(value)
               : 0.0F;
  }

  std::array<std::array<double, 2>, kHeldEvenCount> data_{};
};

template <std::size_t HistoryHops> class HeldS3Rows final {
  static_assert(HistoryHops >= 3u && kCoreHop > 2 * ModelRateFilter::kRadius);

  template <typename Samples> struct Row {
    Samples samples{};
    std::int64_t index = -1;
    CoreTick usableAt = 0u;
    bool nonzero = false;
  };

public:
  void reset() noexcept {
    for (auto &row : ordinary_)
      row.index = -1;
    for (auto &row : held_)
      row.index = -1;
  }

  // A coefficient row publishes the previous interpolation interval and its
  // own continuation together. The caller owns the monotonic commit sequence.
  void publish(std::int64_t coefficientRow, CoreTick actualExclusiveTick,
               const OrdinaryS3Row &ordinary, const HeldS3Row &held) noexcept {
    if (coefficientRow < 0)
      return;
    const auto logicalTick =
        static_cast<CoreTick>(coefficientRow) * kCoreHop + kS3PublicationLookahead;
    const auto usableAt = std::max(logicalTick, actualExclusiveTick);
    if (coefficientRow != 0)
      store(ordinary_, coefficientRow - 1, usableAt, ordinary);
    store(held_, coefficientRow, usableAt, held);
  }

  [[nodiscard]] CoreInput correction(std::int64_t alignedTick, CoreTick inputExclusiveTick,
                                     std::uint32_t channels) const noexcept {
    if (alignedTick < 0)
      return {};
    const auto row = alignedTick / kCoreHop;
    const auto first = row * kCoreHop;
    const auto next = first + kCoreHop;
    const auto *center = find(ordinary_, row, inputExclusiveTick);
    const auto *prev = alignedTick - first < ModelRateFilter::kRadius
                           ? find(ordinary_, row - 1, inputExclusiveTick)
                           : nullptr;
    const auto *right = next - alignedTick <= ModelRateFilter::kRadius
                            ? find(held_, row + 1, inputExclusiveTick)
                            : nullptr;
    if (!center && !prev && !right)
      return {};
    const auto sample = [&](std::int64_t tick) noexcept -> CoreInput {
      if (tick < 0 || tick % 2 != 0)
        return {};
      if (tick < first)
        return prev ? (*prev)[static_cast<std::size_t>(tick - first + kCoreHop) / 2u] : CoreInput{};
      if (tick >= next)
        return right ? (*right)[static_cast<std::size_t>(tick - next) / 2u] : CoreInput{};
      return center ? (*center)[static_cast<std::size_t>(tick - first) / 2u] : CoreInput{};
    };
    const auto left =
        filter_.apply(alignedTick, [&](std::int64_t tick) { return 2.0 * sample(tick).left; });
    const auto rightSample =
        channels == 1u ? left : filter_.apply(alignedTick, [&](std::int64_t tick) {
          return 2.0 * sample(tick).right;
        });
    return {left, rightSample};
  }

private:
  template <typename Samples>
  static void store(std::array<Row<Samples>, HistoryHops> &storage, std::int64_t index,
                    CoreTick usableAt, const Samples &samples) noexcept {
    auto &row = storage[static_cast<std::size_t>(index) % HistoryHops];
    row.samples = samples;
    row.index = index;
    row.usableAt = usableAt;
    row.nonzero = std::any_of(samples.begin(), samples.end(), [](const CoreInput &input) {
      return input.left != 0.0F || input.right != 0.0F;
    });
  }

  template <typename Samples>
  static const Samples *find(const std::array<Row<Samples>, HistoryHops> &storage,
                             std::int64_t index, CoreTick through) noexcept {
    if (index < 0)
      return nullptr;
    const auto &row = storage[static_cast<std::size_t>(index) % HistoryHops];
    return row.index == index && row.usableAt <= through && row.nonzero ? &row.samples : nullptr;
  }

  ModelRateFilter filter_;
  std::array<Row<OrdinaryS3Row>, HistoryHops> ordinary_{};
  std::array<Row<HeldS3Row>, HistoryHops> held_{};
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
