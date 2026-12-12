#include "host/resampler.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <numbers>
#include <stdexcept>
#include <type_traits>

#if defined(__AVX2__) && defined(__FMA__)
#include <immintrin.h>
#endif

namespace effetune::audio {
namespace {
constexpr double pi = std::numbers::pi;

struct FilterDesign {
  unsigned halfLength;
  int phases;
  double beta;
  double cutoff;
};

FilterDesign filterDesign(ResamplerQuality quality, bool adaptive, bool downsampling) {
  const double cutoff = adaptive ? .974 : .975;
  switch (quality) {
  case ResamplerQuality::High:
    return {174, 64, 12.8, cutoff};
  case ResamplerQuality::VeryHigh:
    return {218, 128, 16.1, cutoff};
  case ResamplerQuality::Maximum:
    // Negative clock correction extends the passband in a downsampler. Keep
    // the transition steep enough to reject aliases at positive correction.
    if (adaptive && downsampling)
      return {244, 160, 20., .9719};
    return {234, 160, 19.6, adaptive ? .9707 : .9717};
  default:
    throw std::invalid_argument("Unsupported resampling quality");
  }
}

double besselI0(double x) {
  // At beta <= 20, the omitted series terms contribute less than double precision.
  constexpr auto coefficients = [] {
    std::array<double, 36> values{};
    values[0] = 1;
    for (std::size_t i = 1; i < values.size(); ++i)
      values[i] = values[i - 1] / (static_cast<double>(i) * i);
    return values;
  }();
  const double square = x * x * 0.25;
  double sum = 0;
  for (auto coefficient = coefficients.rbegin(); coefficient != coefficients.rend(); ++coefficient)
    sum = *coefficient + square * sum;
  return sum;
}

template <bool Standard, typename Sample>
void buildFilter(std::vector<Sample> &coefficients, unsigned taps, int phases, double cutoff,
                 double beta = 0) {
  constexpr int extension = Standard ? 0 : 1;
  // Kaiser phases past one half reuse the stored phases with reversed history.
  // Keep the extra rows needed for interpolation at the midpoint.
  const int lastPhase = Standard ? phases : phases / 2 + 2;
  coefficients.resize(std::size_t(lastPhase + 1 + extension) * taps);
  const double windowNorm = Standard ? 1. : 1. / besselI0(beta);
  std::vector<double> preciseRow(Standard ? 0 : taps);
  for (int phase = -extension; phase <= lastPhase; ++phase) {
    const double center = taps * 0.5 - 1 + static_cast<double>(phase) / phases;
    Sample *row = coefficients.data() + (phase + extension) * taps;
    double sum = 0;
    for (unsigned tap = 0; tap < taps; ++tap) {
      const double x = tap - center;
      double window;
      if constexpr (Standard) {
        const double angle = 2 * pi * x / taps;
        window = 0.42 + 0.5 * std::cos(angle) + 0.08 * std::cos(2 * angle);
      } else {
        const double u = 2 * x / taps;
        window = std::abs(u) <= 1 ? besselI0(beta * std::sqrt(1 - u * u)) * windowNorm : 0;
      }
      const double value = (x == 0 ? cutoff : std::sin(pi * x * cutoff) / (pi * x)) * window;
      if constexpr (Standard)
        row[tap] = static_cast<Sample>(value);
      else
        preciseRow[tap] = value;
      sum += value;
    }
    if constexpr (Standard) {
      for (unsigned tap = 0; tap < taps; ++tap)
        row[tap] = static_cast<Sample>(row[tap] / sum);
    } else {
      for (unsigned tap = 0; tap < taps; ++tap)
        row[tap] = static_cast<Sample>(preciseRow[tap] / sum);
    }
  }
}

template <bool Reverse, typename Sample>
Sample dotProduct(const Sample *weights, const Sample *samples, unsigned taps) noexcept {
  Sample sum = 0;
  for (unsigned tap = 0; tap < taps; ++tap)
    sum += weights[tap] * samples[Reverse ? taps - 1 - tap : tap];
  return sum;
}

#if defined(__AVX2__) && defined(__FMA__)
// Blend and consume the coefficient packets together so the stereo path
// avoids writing and rereading a full interpolated row every frame.
template <bool Reverse, unsigned FixedChannels>
void convolveAvx2(const double *left, const double *history, unsigned taps, unsigned channels,
                  double a, double b, double c, double d, float *output,
                  std::size_t stride) noexcept {
  constexpr unsigned width = 4;
  if constexpr (FixedChannels)
    channels = FixedChannels;
  __m256d sum1[FixedChannels ? FixedChannels : 16]{};
  __m256d sum2[FixedChannels ? FixedChannels : 16]{};
  const auto *center = left + taps;
  const auto *right = center + taps;
  const auto *far = right + taps;
  const auto wa = _mm256_set1_pd(a), wb = _mm256_set1_pd(b), wc = _mm256_set1_pd(c),
             wd = _mm256_set1_pd(d);
  const auto coefficients = [&](unsigned tap) {
    return _mm256_fmadd_pd(
        wa, _mm256_loadu_pd(left + tap),
        _mm256_fmadd_pd(wb, _mm256_loadu_pd(center + tap),
                        _mm256_fmadd_pd(wc, _mm256_loadu_pd(right + tap),
                                        _mm256_mul_pd(wd, _mm256_loadu_pd(far + tap)))));
  };
  const auto samples = [&](unsigned ch, unsigned tap) {
    const double *ring = history + ch * 2 * taps;
    if constexpr (Reverse)
      return _mm256_permute4x64_pd(_mm256_loadu_pd(ring + taps - tap - width),
                                   _MM_SHUFFLE(0, 1, 2, 3));
    return _mm256_loadu_pd(ring + tap);
  };
  unsigned tap = 0;
  for (; tap + 2 * width <= taps; tap += 2 * width) {
    const auto first = coefficients(tap), second = coefficients(tap + width);
    for (unsigned ch = 0; ch < channels; ++ch) {
      sum1[ch] = _mm256_fmadd_pd(first, samples(ch, tap), sum1[ch]);
      sum2[ch] = _mm256_fmadd_pd(second, samples(ch, tap + width), sum2[ch]);
    }
  }
  for (unsigned ch = 0; ch < channels; ++ch) {
    const auto sum = _mm256_add_pd(sum1[ch], sum2[ch]);
    const auto pair = _mm_add_pd(_mm256_castpd256_pd128(sum), _mm256_extractf128_pd(sum, 1));
    double value = _mm_cvtsd_f64(_mm_add_sd(pair, _mm_unpackhi_pd(pair, pair)));
    const auto *ring = history + ch * 2 * taps;
    for (unsigned i = tap; i < taps; ++i) {
      const double coefficient =
          std::fma(a, left[i], std::fma(b, center[i], std::fma(c, right[i], d * far[i])));
      value = std::fma(coefficient, ring[Reverse ? taps - 1 - i : i], value);
    }
    output[ch * stride] = static_cast<float>(value);
  }
}
#endif
} // namespace

Resampler::Resampler(unsigned channels, unsigned inputRate, unsigned outputRate, bool adaptive,
                     ResamplerQuality quality)
    : channels_(channels), adaptive_(adaptive), nominal_(0), step_(0), quality_(quality) {
  if (!channels || channels > 16 || inputRate < 8000 || inputRate > 384000 || outputRate < 8000 ||
      outputRate > 384000)
    throw std::invalid_argument("Unsupported resampler configuration");
  nominal_ = step_ = static_cast<double>(inputRate) / outputRate;
  if (inputRate == outputRate && !adaptive)
    return;
  // Hold the transition band constant in Hz on the lower-rate side.
  const double scale = std::max(1.0, nominal_);
  if (quality == ResamplerQuality::Standard) {
    taps_ = 2 * static_cast<unsigned>(std::ceil(72 * scale));
    buildFilter<true>(coefficients_, taps_, standardPhases, 0.953 / scale);
    history_.resize(std::size_t(channels) * taps_ * 2);
    return;
  }
  const auto design = filterDesign(quality, adaptive, nominal_ > 1);
  taps_ = 2 * static_cast<unsigned>(std::ceil(design.halfLength * scale));
  phases_ = static_cast<int>(std::ceil(design.phases / scale));
  const double cutoff = design.cutoff / scale;
  if (quality == ResamplerQuality::High) {
    buildFilter<false>(coefficients_, taps_, phases_, cutoff, design.beta);
    history_.resize(std::size_t(channels) * taps_ * 2);
    row_.resize(taps_);
  } else {
    buildFilter<false>(doubleCoefficients_, taps_, phases_, cutoff, design.beta);
    doubleHistory_.resize(std::size_t(channels) * taps_ * 2);
    doubleRow_.resize(taps_);
  }
}

void Resampler::reset() noexcept {
  std::fill(history_.begin(), history_.end(), 0);
  std::fill(doubleHistory_.begin(), doubleHistory_.end(), 0.);
  write_ = 0;
  position_ = 1;
  step_ = nominal_;
}

void Resampler::setCorrection(double fraction) noexcept {
  if (adaptive_)
    step_ = nominal_ * (1 + std::clamp(fraction, -0.002, 0.002));
}

std::size_t Resampler::inputNeeded(std::size_t outputs) const noexcept {
  if (!outputs || !taps_)
    return outputs;
  return static_cast<std::size_t>(position_ + (outputs - 1) * step_);
}

template <typename Sample, typename Render>
ResampledFrames Resampler::advance(const float *input, std::size_t inputStride,
                                   std::size_t inputFrames, std::size_t outputFrames,
                                   Sample *history, Render render) noexcept {
  ResampledFrames frames;
  while (frames.produced < outputFrames) {
    while (position_ >= 1) {
      if (frames.consumed == inputFrames)
        return frames;
      for (unsigned ch = 0; ch < channels_; ++ch) {
        Sample *ring = history + ch * 2 * taps_;
        ring[write_] = ring[write_ + taps_] = input[ch * inputStride + frames.consumed];
      }
      if (++write_ == taps_)
        write_ = 0;
      ++frames.consumed;
      position_ -= 1;
    }
    render(frames.produced);
    ++frames.produced;
    position_ += step_;
  }
  return frames;
}

template <typename Sample>
void Resampler::interpolate(const Sample *__restrict coefficients, const Sample *history,
                            Sample *__restrict row, float *output,
                            std::size_t stride) const noexcept {
  const bool reverse = position_ > .5;
  const double phase = (reverse ? 1 - position_ : position_) * phases_;
  const auto index = static_cast<unsigned>(phase);
  const Sample mix = static_cast<Sample>(phase - index);
  const Sample *left = coefficients + index * taps_;
  const Sample *weights = left + taps_;
  if (mix != 0) {
    const Sample one = 1 - mix, two = 2 - mix, next = 1 + mix;
    const Sample a = mix * one * (mix - 2) / 6;
    const Sample b = next * one * two / 2;
    const Sample c = next * mix * two / 2;
    const Sample d = -next * mix * one / 6;
#if defined(__AVX2__) && defined(__FMA__)
    if constexpr (std::is_same_v<Sample, double>) {
      if (channels_ == 2) {
        if (reverse)
          convolveAvx2<true, 2>(left, history + write_, taps_, channels_, a, b, c, d, output,
                                stride);
        else
          convolveAvx2<false, 2>(left, history + write_, taps_, channels_, a, b, c, d, output,
                                 stride);
      } else if (reverse) {
        convolveAvx2<true, 0>(left, history + write_, taps_, channels_, a, b, c, d, output, stride);
      } else {
        convolveAvx2<false, 0>(left, history + write_, taps_, channels_, a, b, c, d, output,
                               stride);
      }
      return;
    }
#endif
    const auto *right = weights + taps_;
    const auto *far = right + taps_;
    for (unsigned tap = 0; tap < taps_; ++tap)
      row[tap] = a * left[tap] + b * weights[tap] + c * right[tap] + d * far[tap];
    weights = row;
  }
  for (unsigned ch = 0; ch < channels_; ++ch) {
    const auto *samples = history + ch * 2 * taps_ + write_;
    const Sample sum = reverse ? dotProduct<true>(weights, samples, taps_)
                               : dotProduct<false>(weights, samples, taps_);
    output[ch * stride] = static_cast<float>(sum);
  }
}

ResampledFrames Resampler::process(const float *input, std::size_t inputStride,
                                   std::size_t inputFrames, float *output, std::size_t outputStride,
                                   std::size_t outputFrames) noexcept {
  if (!taps_) {
    const std::size_t count = std::min(inputFrames, outputFrames);
    if (count && input != output) {
      for (unsigned ch = 0; ch < channels_; ++ch)
        std::copy_n(input + ch * inputStride, count, output + ch * outputStride);
    }
    return {count, count};
  }
  if (quality_ == ResamplerQuality::High) {
    return advance(input, inputStride, inputFrames, outputFrames, history_.data(),
                   [&](std::size_t frame) {
                     interpolate(coefficients_.data(), history_.data(), row_.data(), output + frame,
                                 outputStride);
                   });
  }
  if (!doubleHistory_.empty()) {
    return advance(input, inputStride, inputFrames, outputFrames, doubleHistory_.data(),
                   [&](std::size_t frame) {
                     interpolate(doubleCoefficients_.data(), doubleHistory_.data(),
                                 doubleRow_.data(), output + frame, outputStride);
                   });
  }
  return advance(input, inputStride, inputFrames, outputFrames, history_.data(),
                 [&](std::size_t frame) {
                   const double phase = position_ * standardPhases;
                   const auto index = static_cast<unsigned>(phase);
                   const float mix = static_cast<float>(phase - index);
                   const float *left = coefficients_.data() + index * taps_;
                   const float *right = left + taps_;
                   for (unsigned ch = 0; ch < channels_; ++ch) {
                     const float *samples = history_.data() + ch * 2 * taps_ + write_;
                     float a = 0, b = 0;
                     for (unsigned tap = 0; tap < taps_; ++tap) {
                       a += left[tap] * samples[tap];
                       b += right[tap] * samples[tap];
                     }
                     output[ch * outputStride + frame] = a + mix * (b - a);
                   }
                 });
}

ResampledFrames Resampler::skipOutput(const float *input, std::size_t inputStride,
                                      std::size_t inputFrames, std::size_t outputFrames) noexcept {
  if (!taps_) {
    const auto count = std::min(inputFrames, outputFrames);
    return {count, count};
  }
  const auto discard = [](std::size_t) {};
  if (!doubleHistory_.empty())
    return advance(input, inputStride, inputFrames, outputFrames, doubleHistory_.data(), discard);
  return advance(input, inputStride, inputFrames, outputFrames, history_.data(), discard);
}

} // namespace effetune::audio
