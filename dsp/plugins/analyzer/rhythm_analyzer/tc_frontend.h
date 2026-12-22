// Causal 24 kHz multi-resolution front end. Lane analysis remains independent.
#pragma once
#include "rhythm_d.h"
#include "tc_constants.h"
#include "tc_tcn.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

namespace effetune::plugins::analyzer::rhythm_a3 {
class BeatDecimator {
public:
  void prepare(std::uint32_t rate) noexcept {
    factor_ = rate / 24000u;
    taps_ = 32u * factor_ + 1u;
    coefficients_ = factor_ == 2u ? tc::kFir48 : factor_ == 4u ? tc::kFir96 : tc::kFir192;
    reset();
  }
  void reset() noexcept {
    samples_.fill(0.0f);
    inputs_ = 0u;
    next_ = (taps_ - 1u) / 2u;
  }
  template <class Emit> void push(float value, Emit &&emit) noexcept {
    samples_[inputs_ & 511u] = value;
    if (inputs_ == next_) {
      double sum = 0.0;
      const auto count = inputs_ + 1u < taps_ ? static_cast<std::uint32_t>(inputs_ + 1u) : taps_;
      for (std::uint32_t k = 0u; k < count; ++k)
        sum += coefficients_[k] * static_cast<double>(samples_[(inputs_ - k) & 511u]);
      emit(static_cast<float>(sum));
      next_ += factor_;
    }
    ++inputs_;
  }
  double delay() const noexcept {
    return static_cast<double>(taps_ - 1u) / (2.0 * factor_ * 24000.0);
  }

private:
  std::array<float, 512> samples_{};
  const double *coefficients_ = nullptr;
  std::uint64_t inputs_ = 0u, next_ = 0u;
  std::uint32_t taps_ = 65u, factor_ = 2u;
};

class TcFrontEnd {
public:
  void prepare() noexcept {
    static_cast<void>(rhythm_d::fftTables());
    reset();
  }
  void reset() noexcept {
    samples_.fill(0.0f);
    previous_.fill(0.0f);
    features_.fill(0.0f);
    position_ = 0u;
    prepared_ = false;
  }
  void push(float value) noexcept { samples_[position_++ & 2047u] = value; }
  // Five spectral-flux bands, ordered as in the onset and period estimators.
  // Reduce in eight lanes to preserve the calibration's float32 summation order.
  static std::array<float, 5> bandFlux(const float *features) noexcept {
    const auto mean = [](const float *x, int n) {
      float lane[8]{};
      int j = 0;
      for (; j + 8 <= n; j += 8)
        for (int k = 0; k < 8; ++k)
          lane[k] += x[j + k];
      float sum =
          ((lane[0] + lane[1]) + (lane[2] + lane[3])) + ((lane[4] + lane[5]) + (lane[6] + lane[7]));
      for (; j < n; ++j)
        sum += x[j];
      return sum / n;
    };
    const auto *x = features + 250;
    return {mean(x, 34), mean(x + 106, 24), mean(x + 34, 34), mean(x + 130, 60), mean(x + 190, 60)};
  }
  // In the 24 kHz stream the final 32 samples are 16 complex input pairs.
  static constexpr std::uint32_t kTail = 32u;
  void preparePrefix() noexcept {
    for (std::uint32_t group = 0u; group < 3u; ++group)
      transform(group, position_ + kTail, true);
    prepared_ = true;
  }
  const float *features() noexcept {
    for (std::uint32_t group = 0u; group < 3u; ++group) {
      const std::uint32_t half = 256u << group;
      // A cold wakeup or standalone evaluation may have no prepared prefix.
      if (!prepared_)
        transform(group, position_, true);
      transform(group, position_, false);
      const auto *re = real_.data() + (half - 256u);
      const auto *im = imaginary_.data() + (half - 256u);
      magnitude_[0] = static_cast<float>(std::fabs(rhythm_d::realBinZero(re, im)));
      magnitude_[half] = static_cast<float>(std::fabs(rhythm_d::realBinNyquist(re, im)));
      for (std::uint32_t bin = 1u; bin < half; ++bin) {
        const auto value = rhythm_d::realBin(re, im, half, bin);
        magnitude_[bin] = static_cast<float>(std::sqrt(value.re * value.re + value.im * value.im));
      }
      for (std::uint32_t b = tc::kGroupOffsets[group]; b < tc::kGroupOffsets[group + 1u]; ++b) {
        const auto &filter = tc::kFilterBands[b];
        float sum = 0.0f;
        for (std::uint32_t i = 0u; i < filter.count; ++i)
          sum += magnitude_[filter.first + i] * tc::kFilterWeights[filter.offset + i];
        const float log = static_cast<float>(dsp::portableLog(static_cast<double>(1.0f + sum)) /
                                             2.30258509299404568402);
        const float difference = log - previous_[b];
        features_[b] = log;
        features_[250u + b] = difference > 0.0f ? difference : 0.0f;
        previous_[b] = log;
      }
    }
    prepared_ = false;
    return features_.data();
  }

private:
  void transform(std::uint32_t group, std::uint32_t end, bool prefix) noexcept {
    constexpr static auto reversed = [] {
      std::array<std::uint16_t, 1024> index{};
      for (unsigned i = 1; i < index.size(); ++i)
        index[i] = static_cast<std::uint16_t>((index[i / 2] >> 1) | ((i & 1u) << 9));
      return index;
    }();
    const float *windows[] = {tc::kHann512, tc::kHann1024, tc::kHann2048};
    const auto *window = windows[group];
    const auto half = 256u << group;
    const auto first = end - 2u * half;
    const auto split = half - kTail / 2u;
    auto *re = real_.data() + (half - 256u);
    auto *im = imaginary_.data() + (half - 256u);
    for (auto n = prefix ? 0u : split; n < (prefix ? split : half); ++n) {
      const auto k = reversed[n] >> (2u - group);
      re[k] = samples_[(first + 2u * n) & 2047u] * window[2u * n];
      im[k] = samples_[(first + 2u * n + 1u) & 2047u] * window[2u * n + 1u];
    }

    // In bit-reversed order each stride ends in exactly one pending pair.
    // Only the last butterfly group of each stride depends on it until
    // the stage length reaches the stride and all groups depend on it.
    const auto stride = half / (kTail / 2u);
    const auto &tables = rhythm_d::fftTables();
    for (auto len = 2u; len < stride; len *= 2u) {
      for (auto base = 0u; base < half; base += stride) {
        const auto last = base + stride - len;
        if (prefix) {
          for (auto i = base; i < last; i += len)
            rhythm_d::fftButterflies(re, im, len, i, tables);
        } else {
          rhythm_d::fftButterflies(re, im, len, last, tables);
        }
      }
    }
    if (!prefix)
      for (auto len = stride; len <= half; len *= 2u)
        for (auto i = 0u; i < half; i += len)
          rhythm_d::fftButterflies(re, im, len, i, tables);
  }

  std::array<float, 2048> samples_{};
  std::array<float, 1025> magnitude_{};
  std::array<float, 250> previous_{};
  std::array<float, 500> features_{};
  std::array<double, 256 + 512 + 1024> real_{}, imaginary_{};
  bool prepared_ = false;
  std::uint32_t position_ = 0u;
};
} // namespace effetune::plugins::analyzer::rhythm_a3
