#include "host/clocked_fifo.h"
#include "host/file_fifo.h"
#include "host/resampler.h"
#include <algorithm>
#include <array>
#include <bit>
#include <chrono>
#include <cmath>
#include <complex>
#include <cstdint>
#include <iostream>
#include <numbers>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

using namespace effetune::audio;

namespace {
void require(bool ok, const char *message) {
  if (!ok)
    throw std::runtime_error(message);
}

struct RatePair {
  unsigned input, output;
  double correction = 0;
};

constexpr std::array ratePairs{
    RatePair{44100, 48000},         RatePair{48000, 44100},        RatePair{44100, 96000},
    RatePair{96000, 44100},         RatePair{48000, 96000},        RatePair{96000, 48000},
    RatePair{88200, 48000},         RatePair{44100, 384000},       RatePair{384000, 44100},
    RatePair{8000, 48000},          RatePair{48000, 8000},         RatePair{48000, 48000, .002},
    RatePair{48000, 48000, -.002},  RatePair{44100, 48000, .002},  RatePair{44100, 48000, -.002},
    RatePair{96000, 44100, .002},   RatePair{96000, 44100, -.002}, RatePair{352800, 96000, .002},
    RatePair{352800, 96000, -.002},
};

struct QualityTarget {
  ResamplerQuality quality;
  const char *name;
  double stop, spurs, thd;
};

constexpr std::array targets{
    QualityTarget{ResamplerQuality::High, "High", -120., -120., -120.},
    QualityTarget{ResamplerQuality::VeryHigh, "Very High", -150., -150., -144.},
    QualityTarget{ResamplerQuality::Maximum, "Maximum", -180., -175., -144.},
};

// The original Standard filter and processing loop, kept independent of Resampler.
class StandardReference {
public:
  explicit StandardReference(RatePair rate)
      : step_(double(rate.input) / rate.output * (1 + rate.correction)),
        taps_(2 * static_cast<unsigned>(
                      std::ceil(72 * std::max(1., double(rate.input) / rate.output)))),
        coefficients_(129 * taps_), history_(2 * taps_) {
    constexpr auto pi = std::numbers::pi;
    const double cutoff = .953 / std::max(1., double(rate.input) / rate.output);
    for (unsigned phase = 0; phase <= 128; ++phase) {
      const double center = taps_ * .5 - 1 + double(phase) / 128;
      float *row = coefficients_.data() + phase * taps_;
      double sum = 0;
      for (unsigned tap = 0; tap < taps_; ++tap) {
        const double x = tap - center;
        const double angle = 2 * pi * x / taps_;
        const double window = .42 + .5 * std::cos(angle) + .08 * std::cos(2 * angle);
        const double value = (x == 0 ? cutoff : std::sin(pi * x * cutoff) / (pi * x)) * window;
        row[tap] = static_cast<float>(value);
        sum += value;
      }
      for (unsigned tap = 0; tap < taps_; ++tap)
        row[tap] = static_cast<float>(row[tap] / sum);
    }
  }

  double delay() const { return taps_ * .5; }
  std::size_t needed(std::size_t count) const {
    return count ? static_cast<std::size_t>(position_ + (count - 1) * step_) : 0;
  }
  ResampledFrames process(const float *input, std::size_t count, float *output,
                          std::size_t capacity) {
    ResampledFrames frames;
    while (frames.produced < capacity) {
      while (position_ >= 1) {
        if (frames.consumed == count)
          return frames;
        history_[write_] = history_[write_ + taps_] = input[frames.consumed++];
        if (++write_ == taps_)
          write_ = 0;
        position_ -= 1;
      }
      const double phase = position_ * 128;
      const auto index = static_cast<unsigned>(phase);
      const float mix = static_cast<float>(phase - index);
      const auto *left = coefficients_.data() + index * taps_;
      const auto *right = left + taps_;
      float a = 0, b = 0;
      for (unsigned tap = 0; tap < taps_; ++tap) {
        a += left[tap] * history_[write_ + tap];
        b += right[tap] * history_[write_ + tap];
      }
      output[frames.produced++] = a + mix * (b - a);
      position_ += step_;
    }
    return frames;
  }

private:
  double step_, position_ = 1;
  unsigned taps_, write_ = 0;
  std::vector<float> coefficients_, history_;
};

void checkStandardReference() {
  double peak = 0;
  for (const auto rate : ratePairs) {
    Resampler converter(1, rate.input, rate.output, rate.correction != 0);
    converter.setCorrection(rate.correction);
    StandardReference reference(rate);
    require(converter.delayInputFrames() == reference.delay(), "Standard delay changed");
    std::array<float, 73> input{}, actual{}, expected{};
    for (std::size_t block = 0; block < 37; ++block) {
      for (std::size_t i = 0; i < input.size(); ++i)
        input[i] = static_cast<float>(std::sin((block * input.size() + i) * .654234));
      const std::size_t count = 16 + block % 7;
      require(converter.inputNeeded(count) == reference.needed(count), "Standard demand changed");
      const auto result = converter.process(input.data(), input.size(), block + 3, actual.data(),
                                            actual.size(), count);
      const auto old = reference.process(input.data(), block + 3, expected.data(), count);
      require(result.produced == old.produced && result.consumed == old.consumed,
              "Standard frame counts changed");
      for (std::size_t i = 0; i < result.produced; ++i)
        peak = std::max(peak, std::abs(double(actual[i]) - expected[i]));
    }
  }
  std::cout << "Standard reference peak difference " << peak << '\n';
  require(peak <= std::pow(10., -110. / 20), "Standard exceeds the reference rounding tolerance");
}

void checkSkip(ResamplerQuality quality, RatePair rate) {
  Resampler converter(2, rate.input, rate.output, rate.correction != 0, quality);
  converter.setCorrection(rate.correction);
  Resampler reference = converter;
  std::array<float, 26> input{}, actual{}, expected{};
  for (unsigned block = 0; block < 30; ++block) {
    for (std::size_t i = 0; i < input.size(); ++i)
      input[i] = static_cast<float>(std::cos((block * input.size() + i) * .37546));
    const bool skip = block < 12;
    const auto count = block % 13;
    const auto result = skip ? converter.skipOutput(input.data(), 13, count, 13)
                             : converter.process(input.data(), 13, count, actual.data(), 13, 13);
    const auto old = reference.process(input.data(), 13, count, expected.data(), 13, 13);
    require(result.produced == old.produced && result.consumed == old.consumed &&
                converter.nextInputOffset() == reference.nextInputOffset(),
            "Skipping changed the converter position");
    if (!skip)
      require(actual == expected, "Skipping changed later samples");
  }
}

class Spectrum {
public:
  explicit Spectrum(std::size_t size) : window_(size), roots_(size / 2), bins_(size) {
    constexpr double beta = 26;
    const auto bessel = [](double x) {
      double term = 1, sum = 1;
      for (unsigned k = 1; k <= 45; ++k) {
        term *= x * x / (4. * k * k);
        sum += term;
      }
      return sum;
    };
    for (std::size_t i = 0; i < size; ++i) {
      const double u = 2. * i / (size - 1) - 1;
      window_[i] = bessel(beta * std::sqrt(1 - u * u));
      windowSum_ += window_[i];
    }
    for (std::size_t i = 0; i < roots_.size(); ++i)
      roots_[i] = std::polar(1., -2 * std::numbers::pi * i / size);
  }

  void analyze(const float *samples) {
    const auto size = bins_.size();
    for (std::size_t index = 0, reversed = 0; index < size; ++index) {
      bins_[reversed] = double(samples[index]) * window_[index];
      auto bit = size >> 1;
      for (; bit && (reversed & bit); bit >>= 1)
        reversed ^= bit;
      reversed ^= bit;
    }
    for (std::size_t half = 1; half < size; half *= 2) {
      const auto span = half * 2;
      for (std::size_t first = 0; first < size; first += span) {
        for (std::size_t i = 0; i < half; ++i) {
          const auto left = bins_[first + i];
          const auto right = bins_[first + i + half] * roots_[i * (size / span)];
          bins_[first + i] = left + right;
          bins_[first + i + half] = left - right;
        }
      }
    }
  }

  double peak(std::size_t first, std::size_t end) const {
    double maxPower = 0;
    end = std::min(end, roots_.size() + 1);
    for (std::size_t i = first; i < end; ++i)
      maxPower = std::max(maxPower, std::norm(bins_[i]));
    return 2 * std::sqrt(maxPower) / windowSum_;
  }

private:
  std::vector<double> window_;
  std::vector<std::complex<double>> roots_, bins_;
  double windowSum_ = 0;
};

template <typename Signal>
std::vector<float> resampledSignal(Resampler &converter, double correction, std::size_t frames,
                                   Signal signal) {
  converter.reset();
  converter.setCorrection(correction);
  std::vector<float> input(converter.inputNeeded(frames) + 1), output(frames);
  for (std::size_t i = 0; i < input.size(); ++i)
    input[i] = static_cast<float>(signal(i));
  const auto result =
      converter.process(input.data(), input.size(), input.size(), output.data(), frames, frames);
  require(result.produced == frames, "Test tone ended early");
  return output;
}

double db(double amplitude) { return 20 * std::log10(amplitude); }

void checkChannelsAndDelay(const QualityTarget &target, RatePair rate, Resampler &converter) {
  const auto step = converter.inputPerOutput();
  const auto delay = converter.delayInputFrames();
  const auto frames = static_cast<std::size_t>(std::ceil(2 * delay / step)) + 8;
  const auto impulse = resampledSignal(converter, rate.correction, frames,
                                       [](std::size_t i) { return i == 0 ? 1. : 0.; });
  double weight = 0, moment = 0;
  for (std::size_t i = 0; i < frames; ++i) {
    weight += impulse[i];
    moment += impulse[i] * double(i);
  }
  require(std::abs(moment / weight * step - delay) < .01, "Group delay disagrees with impulse");

  const auto identical = [](float a, float b) {
    return std::bit_cast<std::uint32_t>(a) == std::bit_cast<std::uint32_t>(b);
  };
  for (unsigned channels : {2, 3}) {
    Resampler multichannel(channels, rate.input, rate.output, rate.correction != 0, target.quality);
    multichannel.setCorrection(rate.correction);
    const auto inputFrames = multichannel.inputNeeded(frames) + 1;
    std::vector<float> planar(inputFrames * channels), actual(frames * channels);
    for (std::size_t i = 0; i < planar.size(); ++i)
      planar[i] = static_cast<float>(std::cos(i * .79843));
    multichannel.process(planar.data(), inputFrames, inputFrames, actual.data(), frames, frames);
    for (unsigned ch = 0; ch < channels; ++ch) {
      converter.reset();
      converter.setCorrection(rate.correction);
      std::vector<float> expected(frames);
      converter.process(planar.data() + ch * inputFrames, inputFrames, inputFrames, expected.data(),
                        frames, frames);
      require(std::equal(expected.begin(), expected.end(), actual.data() + ch * frames, identical),
              "Multichannel result disagrees with mono");
    }
  }
}

void checkPrecision(const QualityTarget &target, RatePair rate, Spectrum &spectrum,
                    std::size_t spectrumFrames) {
  std::cout << target.name << ' ' << rate.input << " -> " << rate.output << " (" << rate.correction
            << ") " << std::flush;
  Resampler converter(1, rate.input, rate.output, rate.correction != 0, target.quality);
  converter.setCorrection(rate.correction);
  checkChannelsAndDelay(target, rate, converter);
  const auto step = converter.inputPerOutput();
  const double outputRate = rate.input / step;
  const double nyquist = std::min(double(rate.input), outputRate) * .5;
  const double binHz = outputRate / spectrumFrames;
  const auto warmup =
      static_cast<std::size_t>(std::ceil(2 * converter.delayInputFrames() / step)) + 8;
  double worstRipple = 0, worstSpurs = -1000, worstThd = -1000;
  for (double frequency : {997.01231, .310172 * nyquist, .9001232 * nyquist, .95 * nyquist}) {
    const bool spectral = frequency == 997.01231 || frequency == .9001232 * nyquist;
    const std::size_t count = spectral ? spectrumFrames : 2048;
    const auto angular = 2 * std::numbers::pi * frequency / rate.input;
    const auto tone = resampledSignal(converter, rate.correction, count + warmup,
                                      [&](std::size_t i) { return std::sin(angular * i); });
    double ss = 0, cc = 0, sc = 0, ys = 0, yc = 0;
    for (std::size_t i = 0; i < count; ++i) {
      const double phase = (i + warmup) * step * angular;
      const double s = std::sin(phase), c = std::cos(phase), y = tone[i + warmup];
      ss += s * s;
      cc += c * c;
      sc += s * c;
      ys += y * s;
      yc += y * c;
    }
    const double det = ss * cc - sc * sc;
    const double a = (ys * cc - yc * sc) / det, b = (yc * ss - ys * sc) / det;
    worstRipple = std::max(worstRipple, std::abs(db(std::hypot(a, b))));
    if (spectral) {
      double residual = 0, energy = 0;
      for (std::size_t i = 0; i < count; ++i) {
        const double phase = (i + warmup) * step * angular;
        const double fitted = a * std::sin(phase) + b * std::cos(phase);
        const double error = tone[i + warmup] - fitted;
        residual += error * error;
        energy += fitted * fitted;
      }
      worstThd = std::max(worstThd, db(std::sqrt(residual / energy)));
      spectrum.analyze(tone.data() + warmup);
      const auto fundamental = static_cast<std::size_t>(std::lround(frequency / binHz));
      const double spur = std::max(spectrum.peak(0, fundamental - 10),
                                   spectrum.peak(fundamental + 11, count / 2 + 1));
      worstSpurs = std::max(worstSpurs, db(spur / std::hypot(a, b)));
    }
  }
  const double band = std::abs(rate.input * .5 - outputRate * .5);
  const bool downsample = step > 1;
  // Keep the test tones off both sample grids so the float input's rounding
  // error does not form lines at alias or image frequencies.
  const double probe1 =
      downsample ? nyquist + std::min(.000247 * nyquist, band * .21) : nyquist * .98992173;
  const double probe2 =
      downsample ? nyquist + std::min(.031217 * nyquist, band * .71) : nyquist * .71483523;
  const auto stopTone =
      resampledSignal(converter, rate.correction, spectrumFrames + warmup, [&](std::size_t i) {
        const double phase = 2 * std::numbers::pi * i / rate.input;
        return .5 * (std::sin(phase * probe1) + std::sin(phase * probe2));
      });
  spectrum.analyze(stopTone.data() + warmup);
  // For an almost unity upsampling ratio, the first image may fold back near
  // Nyquist. Measure its alias on the bins around its expected location.
  auto imageBin = [&](double frequency) {
    const double image =
        std::abs(std::remainder(downsample ? frequency : rate.input - frequency, outputRate));
    return static_cast<std::size_t>(std::lround(image / binHz));
  };
  const auto firstImage = imageBin(probe1), secondImage = imageBin(probe2);
  const double stop = std::max(spectrum.peak(firstImage - 3, firstImage + 4),
                               spectrum.peak(secondImage - 3, secondImage + 4));
  const double stopDb = db(2 * stop);
  std::cout << "ripple " << worstRipple << ", stop " << stopDb << ", spurs " << worstSpurs
            << ", THD+N " << worstThd << '\n';
  require(worstRipple <= .001, "Passband ripple exceeds target");
  require(stopDb <= target.stop, "Stopband exceeds target");
  require(worstSpurs <= target.spurs, "Spurious components exceed target");
  require(worstThd <= target.thd, "THD+N exceeds target");
}

using BenchClock = std::chrono::steady_clock;
double elapsed(BenchClock::time_point start) {
  return std::chrono::duration<double>(BenchClock::now() - start).count();
}

struct BenchConverter {
  Resampler converter;
  std::size_t inputFrames, outputFrames;
  std::vector<float> input, output;

  BenchConverter(unsigned channels, RatePair rate, ResamplerQuality quality, unsigned frames)
      : converter(channels, rate.input, rate.output, rate.correction != 0, quality),
        inputFrames(static_cast<std::size_t>(std::ceil(frames * converter.inputPerOutput())) + 2),
        outputFrames(frames), input(inputFrames * channels, .13f), output(outputFrames * channels) {
    converter.setCorrection(rate.correction);
  }

  void render(bool singleFrame = false) {
    if (!singleFrame) {
      converter.process(input.data(), inputFrames, inputFrames, output.data(), outputFrames,
                        outputFrames);
      return;
    }
    std::size_t consumed = 0, produced = 0;
    while (produced < outputFrames) {
      const auto count = converter.inputNeeded(1) ? 1 : 0;
      const auto result = converter.process(input.data() + consumed, inputFrames, count,
                                            output.data() + produced, outputFrames, 1);
      consumed += result.consumed;
      produced += result.produced;
    }
  }
};

void benchmarkFileBoundaries(ResamplerQuality quality) {
  constexpr unsigned rate = 96000, period = 35, trackRate = 352800, nextRate = 384000;
  constexpr unsigned length = 2048;
  FileFifo file;
  file.configure(rate, period, quality);
  const FileFifo::TrackInfo first{1, 1, 0, trackRate, 2, 1.f};
  const FileFifo::TrackInfo next{1, 2, 0, nextRate, 2, 1.f};
  std::vector<float> input(2 * length, .13f), output(2 * period);
  require(file.start(first, false) && file.start(next, true), "Benchmark tracks did not start");
  for (const auto &track : {first, next}) {
    require(file.write(track, input.data(), length) && file.end(1, track.track, length),
            "Benchmark track did not queue");
  }
  const auto mix = [&](std::size_t position) {
    std::fill(output.begin(), output.end(), 0.f);
    const auto begin = BenchClock::now();
    file.mix(output.data(), 2, period, position, nullptr, nullptr);
    return elapsed(begin) * 1e6;
  };
  const auto start = mix(0);
  std::vector<double> steady;
  double boundary = 0;
  for (std::size_t position = period; position < 1000; position += period) {
    const auto time = mix(position);
    if (file.snapshot().track == next.track) {
      boundary = time;
      break;
    }
    steady.push_back(time);
  }
  require(boundary > 0 && !steady.empty(), "Benchmark gapless boundary was not reached");
  std::sort(steady.begin(), steady.end());
  std::cout << "file callbacks (us) start=" << start << " boundary=" << boundary
            << " median steady=" << steady[steady.size() / 2] << '\n';
}

void benchmark(ResamplerQuality quality, const char *name) {
  constexpr std::size_t repeats = 256;
  constexpr unsigned frames = 128;
  for (auto rate :
       {RatePair{96000, 352800}, RatePair{352800, 96000}, RatePair{96000, 96000, .0013},
        RatePair{384000, 384000, .0013}, RatePair{44100, 384000}, RatePair{384000, 44100}}) {
    for (unsigned channels : {2, 16}) {
      const auto started = BenchClock::now();
      BenchConverter conversion(channels, rate, quality, frames);
      const double opened = elapsed(started);
      conversion.render();
      const auto begin = BenchClock::now();
      for (std::size_t i = 0; i < repeats; ++i)
        conversion.render();
      const auto realTime = std::chrono::duration<double>(double(repeats * frames) / rate.output);
      std::cout << name << ' ' << rate.input << " -> " << rate.output << " ch=" << channels
                << " correction=" << rate.correction << " table/open=" << opened * 1e3
                << " ms runtime/audio=" << elapsed(begin) / realTime.count() << '\n';
    }
  }
  constexpr unsigned sessionRate = 96000, deviceRate = 352800;
  // Match the amount of session work to each 128-frame device callback.
  BenchConverter feed(2, {sessionRate, sessionRate, .0013}, quality, 35);
  BenchConverter file(2, {deviceRate, sessionRate}, quality, 35);
  BenchConverter capture(2, {deviceRate, sessionRate, .0013}, quality, 35);
  BenchConverter output(2, {sessionRate, deviceRate}, quality, frames);
  const auto renderCallback = [&] {
    feed.render();
    file.render(true);
    capture.render();
    output.render();
  };
  for (unsigned i = 0; i < 32; ++i)
    renderCallback();
  // Measure enough periods to reduce the influence of scheduler interrupts.
  constexpr std::size_t combinedRepeats = 4096;
  const auto begin = BenchClock::now();
  for (std::size_t i = 0; i < combinedRepeats; ++i)
    renderCallback();
  std::cout << name << " combined 2-channel runtime/audio="
            << elapsed(begin) * deviceRate / (combinedRepeats * frames) << '\n';
  benchmarkFileBoundaries(quality);
}

void checkQuality(unsigned inputRate, unsigned outputRate) {
  Resampler converter(1, inputRate, outputRate);
  const double step = converter.inputPerOutput();
  converter.setCorrection(0.002);
  require(converter.inputPerOutput() == step, "Fixed-rate ratio was corrected");
  std::vector<float> input(inputRate / 12), output(outputRate / 12);
  const double delay = converter.delayInputFrames() / inputRate;
  input[0] = 1;
  converter.process(input.data(), input.size(), input.size(), output.data(), output.size(),
                    output.size());
  auto peak = std::max_element(output.begin(), output.end()) - output.begin();
  require(std::abs(peak - outputRate * delay) <= 1, "Reported group delay disagrees with impulse");
  double worstRipple = 0, worstError = 0;
  for (double frequency : {997., 10000., 20000.}) {
    converter.reset();
    const double omega = 2 * std::numbers::pi * frequency;
    for (std::size_t i = 0; i < input.size(); ++i)
      input[i] = static_cast<float>(std::sin(omega * i / inputRate));
    const auto n = converter
                       .process(input.data(), input.size(), input.size(), output.data(),
                                output.size(), output.size())
                       .produced;
    double signal = 0, reference = 0, error = 0;
    for (std::size_t i = outputRate / 100; i < n; ++i) {
      const double expected = std::sin(omega * (static_cast<double>(i) / outputRate - delay));
      signal += double(output[i]) * output[i];
      reference += expected * expected;
      error += (output[i] - expected) * (output[i] - expected);
    }
    worstRipple = std::max(worstRipple, std::abs(10 * std::log10(signal / reference)));
    worstError = std::max(worstError, std::sqrt(error / reference));
  }
  double alias = 0;
  if (inputRate > outputRate) {
    converter.reset();
    // A sweep wholly above the output Nyquist must not fold down into the passband.
    double phase = 0;
    for (std::size_t i = 0; i < input.size(); ++i) {
      const double hz =
          outputRate * .501 + (inputRate * .49 - outputRate * .501) * i / input.size();
      phase += 2 * std::numbers::pi * hz / inputRate;
      input[i] = static_cast<float>(std::sin(phase));
    }
    const auto n = converter
                       .process(input.data(), input.size(), input.size(), output.data(),
                                output.size(), output.size())
                       .produced;
    for (std::size_t i = outputRate / 100; i < n; ++i)
      alias = std::max(alias, std::abs(static_cast<double>(output[i])));
  }
  std::cout << inputRate << " -> " << outputRate << ": ripple " << worstRipple << " dB, RMS error "
            << worstError << ", stopband peak " << alias << '\n';
  require(worstRipple < 0.02 && worstError < .002 && alias < .001, "Resampler quality");
}

void checkFifoDrift(unsigned inputRate, unsigned outputRate) {
  ClockedFifo fifo(1, 4096);
  constexpr std::size_t target = 768, period = 128;
  fifo.open(1, inputRate, outputRate, target);
  const double ratio = double(inputRate) / outputRate;
  std::vector<float> input(target, .5f), output(period);
  require(fifo.write(input.data(), 1, target, 0, 0), "FIFO initial fill");
  std::uint64_t position = target;
  double remainder = 0, maxError = 0;
  const std::size_t periods = outputRate * 30 / period;
  for (std::size_t block = 0; block < periods; ++block) {
    fifo.read(output.data(), period, period);
    require(fifo.state() == FifoState::running, "Drifting clock stopped");
    const double time = double(block * period) / outputRate;
    if (time > 1)
      for (float sample : output)
        maxError = std::max(maxError, std::abs(sample - .5));
    // The producer first drifts slowly in both directions, then settles 500 ppm fast.
    const double drift = time < 12 ? .0008 * std::sin(time * .45) : .0005;
    remainder += period * ratio * (1 + drift);
    const auto count = static_cast<std::size_t>(remainder);
    remainder -= count;
    require(fifo.write(input.data(), 1, count, 0, position), "Drifting input overflowed");
    position += count;
    require(fifo.queued() > target / 2 && fifo.queued() < target * 2, "Unbounded clock drift");
  }
  require(std::abs(fifo.inputPerOutput() / ratio - 1.0005) < .00005, "Clock failed to converge");
  require(!fifo.underruns() && !fifo.overflows() && !fifo.gaps(), "Drift caused a discontinuity");
  require(maxError < .00001, "Drift modulated DC level");
}

void checkLiveInput() {
  // Device input runs 20 ppm fast and starts with a burst of three packets.
  // Its packets begin just before each read and drift across the read instant,
  // so the order of arrival and read flips mid-run, and later the reader stalls.
  // None of this may be taken for clock drift beyond the real 20 ppm.
  ClockedFifo fifo(1, 4096);
  constexpr std::size_t period = 480, target = 2 * period;
  constexpr double drift = 20e-6, readNs = 1e7, packetNs = readNs / (1 + drift);
  fifo.open(1, 48000, 48000, target, true);
  std::vector<float> input(period, .5f), output(period);
  std::uint64_t packet = 0;
  auto arrival = [&](std::uint64_t n) {
    // Small scheduling jitter on top of the clock; the first three arrive together.
    const double jitter = ((n * 7919) % 11 - 5.) * 2e4;
    return readNs - 2e5 + (n < 3 ? 0 : (n - 2) * packetNs) + jitter;
  };
  double worst = 0;
  for (std::uint64_t block = 1; block <= 6000; ++block) {
    const double now = block * readNs;
    while (arrival(packet) <= now) {
      require(fifo.write(input.data(), 1, period, 0, packet * period,
                         static_cast<std::uint64_t>(arrival(packet))),
              "Capture packet");
      ++packet;
    }
    // A 50 ms reader stall leaves a backlog that must not stay as latency.
    if (block > 3000 && block <= 3005)
      continue;
    fifo.read(output.data(), period, period, static_cast<std::uint64_t>(now));
    if (block == 3006)
      require(fifo.queued() < 2 * target, "Stall backlog was kept");
    worst = std::max(worst, std::abs(fifo.inputPerOutput() - 1 - drift));
  }
  std::cout << "live input: worst ratio error " << worst * 1e6 << " ppm, queued " << fifo.queued()
            << '\n';
  require(worst < 40e-6 && !fifo.underruns(), "Packet timing was taken for clock drift");
}

void checkLivePacketAcrossSilence() {
  ClockedFifo fifo(1, 64);
  constexpr std::size_t target = 8;
  constexpr std::uint64_t now = 1000000;
  fifo.open(1, 48000, 48000, target, true);
  std::vector<float> input(24, .5f);
  require(fifo.write(input.data(), 1, input.size(), 0, 0, 1), "Write first live segment");
  fifo.silence(0);
  require(fifo.write(input.data(), 1, 12, 0, 48, now), "Write the next live packet");
  float output = 0.f;
  fifo.read(&output, 1, 1, now);
  require(fifo.queued() <= target + 1 + 12,
          "A new packet changed the backlog of an already ended segment");
}

void checkFifoTransitions() {
  ClockedFifo fifo(2, 512);
  fifo.open(2, 48000, 48000, 128);
  std::vector<float> input(256, .5f), output(64);
  auto render = [&] { fifo.read(output.data(), 32, 32); };
  require(fifo.write(input.data(), 1, 32, 1, 0), "Write while idle");
  render();
  require(fifo.state() == FifoState::priming && output[0] == 0, "Priming leaked input");
  require(fifo.write(input.data(), 1, 224, 1, 32), "Prime to target");
  for (int i = 0; i < 6; ++i)
    render();
  require(std::abs(output[0] - .5f) < .00001f && output[32] == 0, "Mono routing");
  fifo.silence(1);
  for (int i = 0; i < 10; ++i)
    render();
  require(fifo.state() == FifoState::idle && fifo.underruns() == 0, "Intentional silence underrun");
  require(fifo.write(input.data(), 1, 200, 1, 2200), "Resume after announced silence");
  require(!fifo.gaps(), "Announced silence reported as a gap");
  render();
  require(fifo.write(input.data(), 1, 160, 1, 2450), "Accept new timeline after missing PCM");
  require(fifo.gaps() == 1, "Missing frames were not counted");
  render();
  fifo.flush(2);
  require(!fifo.write(input.data(), 1, 160, 1, 2600), "Stale generation after flush");
  for (int i = 0; i < 4; ++i)
    render();
  require(fifo.state() == FifoState::idle &&
              std::all_of(output.begin(), output.end(), [](float s) { return s == 0; }),
          "Old audio survived flush");
  require(fifo.write(input.data(), 1, 200, 2, 5), "Accept current generation");
  for (int i = 0; i < 12; ++i)
    render();
  require(fifo.underruns() == 1 && fifo.state() == FifoState::priming, "Unannounced starvation");
  fifo.open(2, 48000, 48000, 128);
  require(fifo.write(input.data(), 1, 200, 2, 205), "Reopen changed feed generation");
  require(!fifo.write(input.data(), 1, 512, 2, 405) && fifo.overflows() == 1, "Overflow counter");
}
} // namespace

int main(int argc, char **argv) {
  try {
    if (argc == 2 && std::string_view(argv[1]) == "--benchmark") {
      benchmark(ResamplerQuality::Standard, "Standard");
      for (const auto &target : targets)
        benchmark(target.quality, target.name);
      return 0;
    }
    require(argc == 1, "Usage: rate_conversion_tests [--benchmark]");
    for (auto rate : {44100u, 48000u, 96000u, 192000u, 384000u}) {
      checkQuality(rate, 44100);
      checkQuality(44100, rate);
    }
    checkFifoTransitions();
    checkLiveInput();
    checkLivePacketAcrossSilence();
    checkFifoDrift(48000, 48000);
    checkFifoDrift(44100, 48000);
    checkStandardReference();
    for (const auto rate : ratePairs) {
      const auto effectiveRate = rate.output / (1 + rate.correction);
      const auto bins = std::bit_ceil(
          static_cast<std::size_t>(std::ceil(65536 * std::max(1., effectiveRate / rate.input))));
      Spectrum spectrum(bins);
      checkSkip(ResamplerQuality::Standard, rate);
      for (const auto &target : targets) {
        checkSkip(target.quality, rate);
        checkPrecision(target, rate, spectrum, bins);
      }
    }
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
