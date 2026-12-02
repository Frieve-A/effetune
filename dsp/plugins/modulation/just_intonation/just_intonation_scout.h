#ifndef EFFETUNE_JUST_INTONATION_SCOUT_H
#define EFFETUNE_JUST_INTONATION_SCOUT_H

#include "effetune/dsp/portable_math.h"
#include "just_intonation_core.h"

#include <pffft.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <new>
#include <span>

namespace effetune::plugins::modulation::just_intonation {

struct ScoutResult {
  bool adopted = false;
  std::array<double, 64> offsets{};
};

class Scout final {
public:
  static constexpr std::uint32_t kWindow = 4096u;
  static constexpr std::uint32_t kDeltaCount = 31u;

  Scout() = default;
  Scout(const Scout &) = delete;
  Scout &operator=(const Scout &) = delete;
  ~Scout() {
    if (setup_ != nullptr) {
      pffft_destroy_setup(setup_);
    }
    if (buffers_ != nullptr) {
      pffft_aligned_free(buffers_);
    }
  }

  [[nodiscard]] bool prepare() noexcept {
    if (setup_ == nullptr) {
      setup_ = pffft_new_setup(static_cast<int>(kFftSize), PFFFT_REAL);
    }
    if (buffers_ == nullptr) {
      buffers_ = static_cast<float *>(pffft_aligned_malloc(3u * kFftSize * sizeof(float)));
    }
    if (!scratch_) {
      scratch_.reset(new (std::nothrow) Scratch);
    }
    if (setup_ == nullptr || buffers_ == nullptr || !scratch_) {
      return false;
    }
    for (std::uint32_t i = 0u; i < kWindow; ++i) {
      const auto phase = 2.0 * dsp::kPi * static_cast<double>(i) / (kWindow - 1u);
      window_[i] = 0.5 - 0.5 * dsp::portableCos(phase);
    }
    for (std::uint32_t delta = 0u; delta < kDeltaCount; ++delta) {
      ratios_[delta] = dsp::portableExp(deltaCents(delta) * kLn2 / 1200.0);
    }
    for (std::uint32_t stretch = 0u; stretch < kStretchCount; ++stretch) {
      stretches_[stretch] = dsp::portableExp(stretchCents(stretch) * kLn2 / 600.0) - 1.0;
    }
    cachedCount_ = 0u;
    reset();
    return true;
  }

  void reset() noexcept {
    job_ = {};
    result_ = {};
  }

  [[nodiscard]] bool pending() const noexcept { return job_.nextDelta < kDeltaCount; }

  // A search owns the scratch spectrum until completion or reset. The input is consumed here.
  [[nodiscard]] bool begin(double fundamental, std::uint32_t partialCount,
                           std::span<const float, kWindow> mid) noexcept {
    if (pending())
      return false;
    result_ = {};
    if (!scratch_ || setup_ == nullptr || buffers_ == nullptr || partialCount < 8u ||
        partialCount > result_.offsets.size() || !(fundamental > 0.0) ||
        !std::isfinite(fundamental) || !spectrum(mid))
      return false;
    if (cachedCount_ != partialCount)
      prepareStretches(partialCount);
    job_ = {};
    job_.partialCount = partialCount;
    job_.nextDelta = 0u;
    for (std::uint32_t k = 0u; k < partialCount; ++k)
      job_.frequencies[k] = static_cast<double>(k + 1u) * fundamental;
    return true;
  }

  // A pending search exposes a neutral result until the last row has been evaluated.
  [[nodiscard]] ScoutResult result() const noexcept { return result_; }

  [[nodiscard]] ScoutResult scan(double fundamental, std::uint32_t partialCount,
                                 std::span<const float, kWindow> mid) noexcept {
    if (!begin(fundamental, partialCount, mid))
      return {};
    static_cast<void>(advance(kDeltaCount));
    return result();
  }

  [[nodiscard]] bool advance(std::uint32_t maxDeltaRows) noexcept {
    if (!pending())
      return true;
    const auto count = job_.partialCount;
    const auto stop = job_.nextDelta + std::min(maxDeltaRows, kDeltaCount - job_.nextDelta);
    std::array<double, 64> shiftedBins{};
    for (auto delta = job_.nextDelta; delta < stop; ++delta) {
      for (std::uint32_t k = 0u; k < count; ++k) {
        shiftedBins[k] = job_.frequencies[k] * ratios_[delta] / kBinWidth;
      }
      for (std::uint32_t stretch = 0u; stretch < kStretchCount; ++stretch) {
        const auto &shape = scratch_->grid[stretch];
        double salience = 0.0;
        for (std::uint32_t k = 0u; k < count; ++k) {
          const double bin = shiftedBins[k] * shape[k];
          const double within = bin < kMaxBin ? bin : kMaxBin;
          const auto index = static_cast<std::uint32_t>(within);
          const double fraction = within - index;
          const auto &m = scratch_->magnitudes;
          salience += m[index] * (1.0 - fraction) + m[index + 1u] * fraction;
        }
        if (stretch == 0u && salience > job_.harmonic) {
          job_.harmonic = salience;
        }
        // NumPy argmax keeps the first maximum in delta-major order.
        if (salience > job_.best) {
          job_.best = salience;
          job_.bestDelta = delta;
          job_.bestStretch = stretch;
        }
      }
    }
    job_.nextDelta = stop;
    if (stop != kDeltaCount)
      return false;
    if (stretchCents(job_.bestStretch) < 15.0 || job_.best < 1.2 * job_.harmonic)
      return true;
    result_.adopted = true;
    const auto curvature = stretches_[job_.bestStretch] / (static_cast<double>(count) * count);
    for (std::uint32_t k = 0u; k < count; ++k) {
      const auto harmonicIndex = static_cast<double>(k + 1u);
      result_.offsets[k] =
          deltaCents(job_.bestDelta) +
          600.0 / kLn2 * dsp::portableLog(1.0 + curvature * (harmonicIndex * harmonicIndex));
    }
    return true;
  }

private:
  static constexpr std::uint32_t kFftSize = 32768u;
  static constexpr std::uint32_t kStretchCount = 351u;
  static constexpr double kBinWidth = static_cast<double>(kCoreRate) / kFftSize;
  static constexpr double kMaxBin = kFftSize / 2u - 1u;
  static constexpr double kLn2 = 0.69314718055994530942;

  struct Scratch {
    std::array<double, kFftSize / 2u + 1u> magnitudes;
    std::array<std::array<double, 64>, kStretchCount> grid;
  };

  struct Job {
    std::array<double, 64> frequencies{};
    double best = 0.0, harmonic = 0.0;
    std::uint32_t partialCount = 0u;
    std::uint32_t nextDelta = kDeltaCount;
    std::uint32_t bestDelta = 0u, bestStretch = 0u;
  };

  [[nodiscard]] static constexpr double deltaCents(std::uint32_t index) noexcept {
    return -30.0 + 2.0 * index;
  }

  [[nodiscard]] static constexpr double stretchCents(std::uint32_t index) noexcept {
    return 2.0 * index;
  }

  [[nodiscard]] bool spectrum(std::span<const float, kWindow> mid) noexcept {
    float *const input = buffers_;
    float *const fft = buffers_ + kFftSize;
    float *const work = buffers_ + 2u * kFftSize;
    for (std::uint32_t i = 0u; i < kWindow; ++i) {
      input[i] = static_cast<float>(static_cast<double>(mid[i]) * window_[i]);
      if (!std::isfinite(input[i])) {
        return false;
      }
    }
    std::fill(input + kWindow, input + kFftSize, 0.0f);
    pffft_transform_ordered(setup_, input, fft, work, PFFFT_FORWARD);
    for (std::uint32_t bin = 0u; bin <= kFftSize / 2u; ++bin) {
      const double real = bin == kFftSize / 2u ? fft[1] : fft[2u * bin];
      const double imaginary = bin == 0u || bin == kFftSize / 2u ? 0.0 : fft[2u * bin + 1u];
      const double power = real * real + imaginary * imaginary;
      if (!std::isfinite(power)) {
        return false;
      }
      scratch_->magnitudes[bin] = std::sqrt(std::sqrt(power));
    }
    return true;
  }

  void prepareStretches(std::uint32_t partialCount) noexcept {
    const auto denominator = static_cast<double>(partialCount) * partialCount;
    for (std::uint32_t stretch = 0u; stretch < kStretchCount; ++stretch) {
      const auto curvature = stretches_[stretch] / denominator;
      for (std::uint32_t k = 0u; k < partialCount; ++k) {
        const auto harmonic = static_cast<double>(k + 1u);
        scratch_->grid[stretch][k] = std::sqrt(1.0 + curvature * (harmonic * harmonic));
      }
    }
    cachedCount_ = partialCount;
  }

  PFFFT_Setup *setup_ = nullptr;
  float *buffers_ = nullptr;
  std::unique_ptr<Scratch> scratch_;
  std::array<double, kWindow> window_{};
  std::array<double, kDeltaCount> ratios_{};
  std::array<double, kStretchCount> stretches_{};
  Job job_{};
  ScoutResult result_{};
  std::uint32_t cachedCount_ = 0u;
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
