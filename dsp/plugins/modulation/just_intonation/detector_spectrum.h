#ifndef EFFETUNE_JUST_INTONATION_DETECTOR_SPECTRUM_H
#define EFFETUNE_JUST_INTONATION_DETECTOR_SPECTRUM_H

#include "effetune/dsp/portable_math.h"
#include "just_intonation_core.h"

#include <pffft.h>

#include <array>
#include <cmath>
#include <cstdint>

namespace effetune::plugins::modulation::just_intonation {

class DetectorSpectrum final {
public:
  static constexpr std::uint32_t kWindow = 2048u;
  static constexpr std::uint32_t kHop = 240u;
  static constexpr std::uint32_t kClockBlock = 64u;
  static constexpr std::uint32_t kHistory = 128u;
  static constexpr std::uint32_t kPartials = 8u;

  struct Bands {
    std::array<std::uint16_t, kPartials> first{};
    std::array<std::uint16_t, kPartials> last{};
    std::uint32_t count = 0;
  };

  DetectorSpectrum() = default;
  DetectorSpectrum(const DetectorSpectrum &) = delete;
  DetectorSpectrum &operator=(const DetectorSpectrum &) = delete;
  ~DetectorSpectrum() {
    if (setup_ != nullptr) {
      pffft_destroy_setup(setup_);
    }
    if (buffers_ != nullptr) {
      pffft_aligned_free(buffers_);
    }
  }

  [[nodiscard]] bool prepare() noexcept {
    if (setup_ == nullptr) {
      setup_ = pffft_new_setup(static_cast<int>(kWindow), PFFFT_REAL);
    }
    if (buffers_ == nullptr) {
      buffers_ = static_cast<float *>(pffft_aligned_malloc(3u * kWindow * sizeof(float)));
    }
    for (std::uint32_t i = 0; i < kWindow; ++i) {
      const double phase = 2.0 * dsp::kPi * static_cast<double>(i) / (kWindow - 1u);
      window_[i] = static_cast<float>(0.5 - 0.5 * dsp::portableCos(phase));
    }
    reset();
    return setup_ != nullptr && buffers_ != nullptr;
  }

  void reset() noexcept {
    inputEnd_ = 0u;
    ready_ = 0u;
  }

  void pushSample(float sample) noexcept {
    input_[inputEnd_ % kInputHistory] = sample;
    ++inputEnd_;
  }

  [[nodiscard]] bool advance(CoreTick tick) noexcept {
    while (readyTick(ready_) <= tick) {
      const auto start = ready_ * kHop;
      if (start + kWindow > inputEnd_) {
        break;
      }
      if (inputEnd_ - start > kInputHistory) {
        return false;
      }
      float *const windowed = buffers_;
      float *const fft = buffers_ + kWindow;
      float *const work = buffers_ + 2u * kWindow;
      for (std::uint32_t i = 0; i < kWindow; ++i) {
        windowed[i] = input_[(start + i) % kInputHistory] * window_[i];
      }
      pffft_transform_ordered(setup_, windowed, fft, work, PFFFT_FORWARD);
      auto &prefix = energy_[ready_ % kHistory];
      prefix[0] = 0.0;
      for (std::uint32_t bin = 0; bin <= kWindow / 2u; ++bin) {
        const auto real = bin == kWindow / 2u ? fft[1] : fft[2u * bin];
        const auto imaginary = bin == 0u || bin == kWindow / 2u ? 0.0f : fft[2u * bin + 1u];
        const auto magnitude = static_cast<float>(std::sqrt(
            static_cast<double>(real) * real + static_cast<double>(imaginary) * imaginary));
        const float power = magnitude * magnitude;
        if (!std::isfinite(power)) {
          return false;
        }
        prefix[bin + 1u] = prefix[bin] + power;
      }
      ++ready_;
    }
    return true;
  }

  [[nodiscard]] CoreTick count() const noexcept { return ready_; }

  [[nodiscard]] static constexpr CoreTick readyTick(CoreTick frame) noexcept {
    return (frame * kHop + kWindow + kClockBlock - 1u) / kClockBlock * kClockBlock;
  }

  [[nodiscard]] static constexpr double centerSeconds(CoreTick frame) noexcept {
    return static_cast<double>(frame * kHop + kWindow / 2u) / kCoreRate;
  }

  [[nodiscard]] static CoreTick atOrAfter(double seconds) noexcept {
    if (seconds <= centerSeconds(0u)) {
      return 0u;
    }
    auto frame = static_cast<CoreTick>((seconds * kCoreRate - kWindow / 2u) / kHop);
    if (centerSeconds(frame) < seconds) {
      ++frame;
    }
    return frame;
  }

  [[nodiscard]] static Bands bands(std::uint8_t midi, double referenceCents) noexcept {
    Bands bands;
    const double note = static_cast<double>(midi) + referenceCents / 100.0;
    const double base = 440.0 * dsp::portableExp((note - 69.0) * 0.0577622650466621058);
    for (std::uint32_t k = 0; k < kPartials; ++k) {
      const double frequency = base * static_cast<double>(k + 1u);
      if (frequency >= 0.45 * kCoreRate) {
        break;
      }
      const double unrounded = frequency * kWindow / kCoreRate;
      auto bin = static_cast<std::uint32_t>(unrounded);
      const double fraction = unrounded - bin;
      if (fraction > 0.5 || (fraction == 0.5 && (bin & 1u) != 0u)) {
        ++bin;
      }
      const auto width = static_cast<std::uint32_t>(std::ceil(0.015 * unrounded));
      const auto radius = width > 0u ? width : 1u;
      bands.first[k] = static_cast<std::uint16_t>(bin > radius ? bin - radius : 0u);
      bands.last[k] = static_cast<std::uint16_t>(bin + radius + 1u);
      ++bands.count;
    }
    return bands;
  }

  [[nodiscard]] bool read(CoreTick frame, const Bands &bands,
                          std::array<double, kPartials> &result) const noexcept {
    if (frame >= ready_ || ready_ - frame > kHistory) {
      return false;
    }
    const auto &prefix = energy_[frame % kHistory];
    for (std::uint32_t k = 0; k < bands.count; ++k) {
      result[k] = prefix[bands.last[k]] - prefix[bands.first[k]];
    }
    return true;
  }

private:
  static constexpr std::uint32_t kInputHistory = 4096u;
  PFFFT_Setup *setup_ = nullptr;
  float *buffers_ = nullptr;
  CoreTick inputEnd_ = 0u;
  CoreTick ready_ = 0u;
  std::array<float, kInputHistory> input_{};
  std::array<float, kWindow> window_{};
  std::array<std::array<double, kWindow / 2u + 2u>, kHistory> energy_{};
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
