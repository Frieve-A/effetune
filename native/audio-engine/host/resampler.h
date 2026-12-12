#pragma once

#include <cstddef>
#include <vector>

namespace effetune::audio {

enum class ResamplerQuality { Standard, High, VeryHigh, Maximum };

struct ResampledFrames {
  std::size_t consumed = 0;
  std::size_t produced = 0;
};

// Planar input and output may have different strides. A call consumes only the
// source frames needed for the requested output and may stop at either limit.
class Resampler {
public:
  Resampler(unsigned channels, unsigned inputRate, unsigned outputRate, bool adaptive = false,
            ResamplerQuality quality = ResamplerQuality::Standard);
  ResampledFrames process(const float *input, std::size_t inputStride, std::size_t inputFrames,
                          float *output, std::size_t outputStride,
                          std::size_t outputFrames) noexcept;
  // Advance exactly as process() would, without evaluating discarded samples.
  ResampledFrames skipOutput(const float *input, std::size_t inputStride, std::size_t inputFrames,
                             std::size_t outputFrames) noexcept;
  void reset() noexcept;
  void setCorrection(double fraction) noexcept;
  double inputPerOutput() const noexcept { return step_; }
  double nextInputOffset() const noexcept { return position_ - 1.; }
  double delayInputFrames() const noexcept { return taps_ * 0.5; }
  std::size_t inputNeeded(std::size_t outputs) const noexcept;

private:
  static constexpr int standardPhases = 128;
  template <typename Sample, typename Render>
  ResampledFrames advance(const float *input, std::size_t inputStride, std::size_t inputFrames,
                          std::size_t outputFrames, Sample *history, Render render) noexcept;
  template <typename Sample>
  void interpolate(const Sample *coefficients, const Sample *history, Sample *row, float *output,
                   std::size_t outputStride) const noexcept;

  unsigned channels_;
  bool adaptive_;
  double nominal_, step_, position_ = 1;
  unsigned taps_ = 0, write_ = 0;
  int phases_ = standardPhases;
  ResamplerQuality quality_;
  std::vector<float> coefficients_, history_, row_;
  std::vector<double> doubleCoefficients_, doubleHistory_, doubleRow_;
};

} // namespace effetune::audio
