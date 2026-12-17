#ifndef EFFETUNE_SWING_ONSETS_H
#define EFFETUNE_SWING_ONSETS_H

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <vector>

namespace effetune::plugins::modulation::swing {

// One score per millisecond, with the timestamp refined to an input sample.
class Onsets {
public:
  void prepare(double rate, std::uint32_t block) {
    scale_ = rate / 24000.;
    block_ = block;
    power_.resize(3 * block);
  }

  void reset() noexcept {
    energies_.fill(0.);
    scores_.fill({});
    std::fill(power_.begin(), power_.end(), 0.);
    current_ = peak_ = 0.;
    cursor_ = offset_ = energyCursor_ = scoreCursor_ = 0;
    eventCount_ = 0;
  }

  // Differentiate before summing powers so a stereo attack survives cancellation.
  double power(double sample, double delta, double previousDelta) const noexcept {
    const double second = (delta - previousDelta) * scale_;
    return second * second + .0025 * (delta * delta + .0004 * sample * sample);
  }

  void push(double value, std::int64_t time) noexcept {
    power_[cursor_] = value;
    if (++cursor_ == power_.size())
      cursor_ = 0;
    current_ += value;
    peak_ = std::max(peak_, value);
    if (++offset_ != block_)
      return;

    // The peak excludes this block. The moving mean includes it.
    const double peak = *std::max_element(energies_.begin(), energies_.end());
    energies_[energyCursor_] = current_;
    if (++energyCursor_ == energies_.size())
      energyCursor_ = 0;
    double sum = 0.;
    for (double energy : energies_)
      sum += energy;
    const double rise = current_ / (.45 * peak + .55 * sum / 12 + 1.e-12);
    auto &score = scores_[scoreCursor_];
    score.value = std::pow(current_, .35) * std::pow(std::min(rise, 100.), .65);
    score.candidate = rise > 3.2;
    if (score.candidate) {
      for (std::uint32_t i = 0, index = cursor_; i < power_.size(); ++i) {
        if (power_[index] > .1 * peak_) {
          score.time = time + 1 - 3 * block_ + i;
          break;
        }
        if (++index == power_.size())
          index = 0;
      }
    }
    current_ = peak_ = 0.;
    offset_ = 0;
    if (++scoreCursor_ == scores_.size())
      scoreCursor_ = 0;
    const auto &center = scores_[(scoreCursor_ + 12) % scores_.size()];
    if (center.candidate) {
      for (const auto &other : scores_)
        if (other.value > center.value)
          return;
      events_[eventCount_++ % events_.size()] = center.time;
    }
  }

  [[nodiscard]] std::int64_t nearest(std::int64_t analysis, std::uint32_t half) const noexcept {
    std::int64_t nearest = -1, distance = half;
    const auto count = std::min<std::uint64_t>(eventCount_, events_.size());
    for (std::uint64_t i = 0; i < count; ++i) {
      const auto time = events_[(eventCount_ - 1 - i) % events_.size()];
      // Refinement can move a candidate up to two blocks earlier.
      if (analysis - time >= half + 3 * block_)
        break;
      const auto delta = std::abs(analysis - time);
      if (delta < distance || (delta == distance && time > nearest)) {
        nearest = time;
        distance = delta;
      }
    }
    return nearest >= 0 && distance < half && analysis - nearest < .6 * half ? nearest : -1;
  }

private:
  struct Score {
    double value;
    std::int64_t time;
    bool candidate;
  };
  double scale_ = 0., current_ = 0., peak_ = 0.;
  std::uint32_t block_ = 0, cursor_ = 0, offset_ = 0, energyCursor_ = 0, scoreCursor_ = 0;
  std::vector<double> power_;
  std::array<double, 12> energies_{};
  std::array<Score, 25> scores_{};
  // Even tied maxima, at most one per block, fit for the whole input lookback.
  std::array<std::int64_t, 512> events_{};
  std::uint64_t eventCount_ = 0;
};

} // namespace effetune::plugins::modulation::swing
#endif
