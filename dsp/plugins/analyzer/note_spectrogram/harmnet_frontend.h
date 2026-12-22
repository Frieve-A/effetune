#ifndef EFFETUNE_NOTE_SPECTROGRAM_HARMNET_FRONTEND_H
#define EFFETUNE_NOTE_SPECTROGRAM_HARMNET_FRONTEND_H

#include "effetune/dsp/pffft_incremental.h"
#include "effetune/dsp/stage_scheduler.h"
#include "harmnet_weights.h"
#include "pffft.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <vector>

namespace effetune::plugins::analyzer {
enum class NoteSpectrogramStage : std::uint8_t {
  Pack,
  Transform,
  Spectrum,
  Features,
  Prefix,
  Convolution,
  Gather,
  PitchConvolution,
  Recurrent,
  Fine,
  Publish,
  Commit,
  Event,
  Rule,
  ChordFold,
  ChordRecurrent,
  ChordDecode
};

template <bool RetuneOnly> class BasicHarmNetFrontend final {
  struct SetupDeleter {
    void operator()(PFFFT_Setup *p) const noexcept {
      if (p)
        pffft_destroy_setup(p);
    }
  };
  struct BufferDeleter {
    void operator()(float *p) const noexcept {
      if (p)
        pffft_aligned_free(p);
    }
  };
  using Buffer = std::unique_ptr<float, BufferDeleter>;
  using Transform = ::effetune::dsp::PffftOrderedRealForward;
  using Stage = NoteSpectrogramStage;
  struct Row {
    std::uint32_t first = 0u, offset = 0u, length = 0u;
  };
  static constexpr double kPi = 3.14159265358979323846;
  static constexpr double kFloorPower = 2.511886431509582e-10;

public:
  static constexpr std::uint32_t kBins = 300u;
  static std::uint32_t referenceDelaySamples(float rate, bool long_window) noexcept {
    return static_cast<std::uint32_t>(std::round(rate * (long_window ? .02 : .01)));
  }
  bool prepare(float rate, bool long_window) {
    rate_ = rate;
    window_length_ =
        static_cast<std::uint32_t>(std::round(rate * (long_window ? 16384.0 : 4096.0) / 48000.0));
    fft_size_ = 32u;
    while (fft_size_ < window_length_)
      fft_size_ *= 2u;
    ring_size_ = fft_size_ * 2u;
    setup_.reset(pffft_new_setup(static_cast<int>(fft_size_), PFFFT_REAL));
    if (!setup_)
      return false;
    ring_ = allocate(ring_size_);
    input_ = allocate(fft_size_);
    output_ = allocate(fft_size_);
    work_ = allocate(fft_size_);
    transform_ = std::make_unique<Transform>(setup_.get(), 64);
    if (!ring_ || !input_ || !output_ || !work_ || !transform_->valid())
      return false;
    const auto fall = referenceDelaySamples(rate, long_window);
    const auto rise = window_length_ - fall;
    std::vector<double> raw(window_length_);
    double sum = 0.0;
    for (auto i = 0u; i < window_length_; ++i) {
      raw[i] = i < rise ? .5 * (1.0 - std::cos(kPi * (i + .5) / rise))
                        : .5 * (1.0 + std::cos(kPi * (i - rise + .5) / fall));
    }
    // Shape each analysis window once during preparation using 13 learned control points.
    const auto top = *std::max_element(raw.begin(), raw.end());
    const float *table = harmnet_weights::kWeights.data() + harmnet_weights::kWindowCoefficients +
                         (long_window ? 13u : 0u);
    for (auto i = 0u; i < window_length_; ++i) {
      const double index = 12.0 * i / (window_length_ - 1u);
      const auto low = std::min(11u, static_cast<unsigned>(index));
      const double value = table[low] + (index - low) * (table[low + 1u] - table[low]);
      raw[i] = std::pow(raw[i] / top, std::exp(value));
      sum += raw[i];
    }
    window_.resize(window_length_);
    window_energy_ = 0.0;
    for (auto i = 0u; i < window_length_; ++i) {
      window_[i] = static_cast<float>(raw[i] / sum);
      window_energy_ += static_cast<double>(window_[i]) * window_[i];
    }
    const auto bins = fft_size_ / 2u + 1u;
    magnitude_.resize(bins);
    prefix_.resize(bins + 1u);
    weights_.clear();
    std::vector<double> column(bins);
    const auto df = binHz();
    for (auto k = 0u; k < kBins; ++k) {
      const double midi = 21.0 + (static_cast<double>(k) - 1.0) / 3.0;
      const auto center = midiHz(midi), low = midiHz(midi - 1.0 / 3.0),
                 high = midiHz(midi + 1.0 / 3.0);
      auto &row = rows_[k];
      row = {0u, static_cast<std::uint32_t>(weights_.size()), 0u};
      // Out-of-band rows are zero, including the interpolation fallback at low sample rates.
      if (center > rate_ * .5)
        continue;
      double total = 0.0;
      for (auto j = 0u; j < bins; ++j) {
        const auto hz = j * df;
        const auto a = (hz - low) / (center - low), b = (high - hz) / (high - center);
        const auto value = a < b ? a : b;
        column[j] = value > 0.0 ? value : 0.0;
        total += column[j];
      }
      if ((high - low) / 2.0 > df && total > 0.0) {
        for (auto &value : column)
          value /= total;
      } else {
        std::fill(column.begin(), column.end(), 0.0);
        const auto position = center / df;
        const auto first = static_cast<std::uint32_t>(std::floor(position));
        if (first < bins)
          column[first] = 1.0 - (position - first);
        if (first + 1u < bins)
          column[first + 1u] = position - first;
      }
      auto first = 0u, last = bins;
      while (first < bins && column[first] == 0.0)
        ++first;
      while (last > first && column[last - 1u] == 0.0)
        --last;
      row.first = first;
      row.length = last - first;
      for (auto j = first; j < last; ++j)
        weights_.push_back(static_cast<float>(column[j]));
    }
    if constexpr (RetuneOnly) {
      spectrum_limit_ = 0u;
      for (const auto &row : rows_)
        if (row.length != 0u)
          spectrum_limit_ = std::max(spectrum_limit_, row.first + row.length);
      if (long_window) {
        const auto fundamental = midiHz(108.0);
        for (auto harmonic = 1u; harmonic <= 4u; ++harmonic) {
          const auto center = fundamental * harmonic;
          if (center >= rate_ * .45)
            break;
          const auto width = std::max(center * (std::exp2(60.0 / 1200.0) - 1.0), df);
          const auto upper =
              static_cast<std::uint32_t>(std::floor((center + width) / df + .5)) + 2u;
          spectrum_limit_ = std::max(spectrum_limit_, upper);
        }
      }
      spectrum_limit_ = std::min(spectrum_limit_, bins);
    }
    reset();
    return true;
  }
  void reset() noexcept {
    write_position_ = 0u;
    sum_ = squares_ = sum_correction_ = square_correction_ = 0.0;
    if (ring_)
      std::fill_n(ring_.get(), ring_size_, 0.0F);
    below_floor_ = true;
  }
  void push(float mono) noexcept {
    const auto leaving = (write_position_ + ring_size_ - window_length_) & (ring_size_ - 1u);
    const auto old = ring_.get()[leaving];
    accumulate(static_cast<double>(mono) - old, sum_, sum_correction_);
    accumulate(static_cast<double>(mono) * mono - static_cast<double>(old) * old, squares_,
               square_correction_);
    ring_.get()[write_position_] = mono;
    write_position_ = (write_position_ + 1u) & (ring_size_ - 1u);
  }
  void pushRing(float mono) noexcept {
    ring_.get()[write_position_] = mono;
    write_position_ = (write_position_ + 1u) & (ring_size_ - 1u);
  }
  double currentRms() const noexcept {
    const double mean = sum_ / window_length_;
    return std::sqrt(std::max(0.0, squares_ / window_length_ - mean * mean));
  }
  void setAnalysisGain(float gain) noexcept { input_scale_ = gain; }
  bool begin() noexcept {
    origin_ = (write_position_ + ring_size_ - window_length_) & (ring_size_ - 1u);
    const double mean = sum_ / window_length_;
    below_floor_ = !(squares_ / window_length_ - mean * mean >= kFloorPower);
    return transform_->begin(input_.get(), output_.get(), work_.get());
  }
  template <class Schedule>
  void appendStages(Schedule &schedule, std::uint32_t lane, std::uint32_t slots) const {
    const auto weight = [](double value) {
      return static_cast<std::uint32_t>(std::max(1.0, std::round(value)));
    };
    const auto add = [&](Stage kind, auto count, auto chunks, double alpha, double beta = 0.0) {
      for (auto i = 0u; i < chunks; ++i) {
        const auto begin =
            static_cast<std::uint32_t>(static_cast<std::uint64_t>(count) * i / chunks);
        const auto end =
            static_cast<std::uint32_t>(static_cast<std::uint64_t>(count) * (i + 1u) / chunks);
        schedule.addStage(static_cast<std::uint8_t>(kind), lane, begin, end,
                          weight(alpha * (end - begin) + beta));
      }
    };
    add(Stage::Pack, window_length_, std::min(slots, 64u), lane ? .373676 : .494268);
    for (auto i = 0; i < transform_->stepCount(); ++i)
      schedule.addStage(static_cast<std::uint8_t>(Stage::Transform), lane, 0u, 0u,
                        weight(lane ? 372.621 : 325.508));
    const auto bins = static_cast<std::uint32_t>(magnitude_.size());
    add(Stage::Spectrum, bins, std::min(slots, 128u), lane ? .677753 : 1.36961);
    add(Stage::Features, kBins, std::min(slots, kBins), lane ? 15.965 : 10.025,
        lane ? 9.25264 : 9.51375);
    if (lane == 0u)
      schedule.addStage(static_cast<std::uint8_t>(Stage::Prefix), lane, 0u, bins,
                        weight(bins * .382854));
  }

  bool run(Stage kind, std::uint32_t begin, std::uint32_t end, float *features,
           bool fullSpectrum = false) noexcept {
    switch (kind) {
    case Stage::Pack:
      if (begin == 0u)
        std::fill_n(input_.get() + window_length_, fft_size_ - window_length_, 0.0F);
      for (auto i = begin; i < end; ++i)
        input_.get()[i] = ring_.get()[(origin_ + i) & (ring_size_ - 1u)] * window_[i];
      break;
    case Stage::Transform:
      return transform_->step() >= 0;
    case Stage::Spectrum:
      if constexpr (RetuneOnly)
        if (!fullSpectrum)
          end = std::min(end, spectrum_limit_);
      for (auto i = begin; i < end; ++i) {
        const auto re = output_.get()[i == fft_size_ / 2u ? 1u : 2u * i];
        const auto im = i > 0u && i < fft_size_ / 2u ? output_.get()[2u * i + 1u] : 0.0F;
        magnitude_[i] = std::sqrt(re * re + im * im);
      }
      break;
    case Stage::Features:
      for (auto i = begin; i < end; ++i) {
        const auto &row = rows_[i];
        float value = 0.0F;
        for (auto j = 0u; j < row.length; ++j)
          value += weights_[row.offset + j] * magnitude_[row.first + j];
        features[i] = std::log1p((1.0e4F * input_scale_) * value);
      }
      break;
    case Stage::Prefix:
      prefix_[0] = 0.0;
      for (auto i = begin; i < end; ++i)
        prefix_[i + 1u] = prefix_[i] + static_cast<double>(magnitude_[i]) * magnitude_[i];
      break;
    default:
      return false;
    }
    return true;
  }
  // Return the estimated cents and shape; the network supplies its probability.
  float fineShape(std::uint32_t pitch, float *shape, float peak_scale = 1.0F,
                  int *detection = nullptr) const noexcept {
    const auto fundamental = midiHz(21.0 + pitch), df = binHz();
    double weighted = 0.0, weight = 0.0, chord_weighted = 0.0, chord_weight = 0.0;
    for (auto h = 1u; h <= 4u; ++h) {
      const auto center = fundamental * h;
      if (center >= rate_ * .45)
        break;
      const auto cents_width = center * (std::exp2(60.0 / 1200.0) - 1.0);
      const auto width = cents_width > df ? cents_width : df;
      const auto lower = std::floor((center - width) / df + .5);
      const auto upper = std::floor((center + width) / df + .5);
      const auto first = static_cast<std::uint32_t>(lower > 1.0 ? lower : 1.0);
      const auto last = static_cast<std::uint32_t>(
          upper < magnitude_.size() - 2.0 ? upper : magnitude_.size() - 2u);
      if (first > last)
        continue;
      auto best = first;
      for (auto k = first + 1u; k <= last; ++k)
        if (magnitude_[k] > magnitude_[best])
          best = k;
      const auto magnitude = magnitude_[best];
      if (magnitude < magnitude_[best - 1u] || magnitude < magnitude_[best + 1u])
        continue;
      const auto log_power = [](float m) { return std::log(static_cast<double>(m) * m + 1.0e-30); };
      const auto a = log_power(magnitude_[best - 1u]), b = log_power(magnitude),
                 c = log_power(magnitude_[best + 1u]);
      const auto curvature = a - 2.0 * b + c;
      auto delta = curvature < 0.0 ? .5 * (a - c) / curvature : 0.0;
      const auto peak_magnitude = std::exp(.5 * (b - .25 * (a - c) * delta));
      if (peak_magnitude < 1.12e-5 && (!detection || peak_magnitude * peak_scale < 1.12e-5))
        continue;
      const auto cents = 1200.0 * std::log2((best + delta) * df / center);
      if (detection && peak_magnitude * peak_scale >= 1.12e-5) {
        chord_weighted += cents * peak_magnitude;
        chord_weight += peak_magnitude;
      }
      if (peak_magnitude < 1.12e-5)
        continue;
      weighted += cents * peak_magnitude;
      weight += peak_magnitude;
    }
    if (detection) {
      const auto cents = chord_weight > 0.0 ? chord_weighted / chord_weight : 0.0;
      *detection = std::clamp(static_cast<int>(std::floor((cents + 50.0) / 20.0)), 0, 4);
    }
    if (!(weight > 0.0)) {
      for (auto i = 0u; i < 5u; ++i)
        shape[i] = i == 2u ? 1.0F : 0.0F;
      return 0.0F;
    }
    const auto cents = weighted / weight;
    const auto nearest = std::clamp(static_cast<int>(std::floor((cents + 50.0) / 20.0)), 0, 4);
    const auto peak_delta = (nearest - 2.0) * 20.0 - cents;
    // Normalize in the exponent so an outlying interpolated peak cannot underflow all cells.
    for (auto i = 0u; i < 5u; ++i) {
      const auto delta = (static_cast<double>(i) - 2.0) * 20.0 - cents;
      shape[i] =
          static_cast<float>(std::exp(-.5 * (delta * delta - peak_delta * peak_delta) / 400.0));
    }
    return static_cast<float>(cents);
  }
  struct Range {
    double center;
    std::uint32_t first, last;
  };
  void prepareShort() {
    bounds_ = std::make_unique<Range[]>(88u * 4u);
    for (unsigned pitch = 0; pitch < 88u; ++pitch) {
      const auto fundamental = midiHz(21.0 + pitch), df = binHz();

      for (auto h = 1u; h <= 4u; ++h) {
        const auto center = fundamental * h;
        if (center >= rate_ * .45)
          break;
        const auto cents_width = center * (std::exp2(60.0 / 1200.0) - 1.0);
        const auto width = cents_width > df ? cents_width : df;
        const auto lower = std::floor((center - width) / df + .5);
        const auto upper = std::floor((center + width) / df + .5);
        const auto first = static_cast<std::uint32_t>(lower > 1.0 ? lower : 1.0);
        const auto last = static_cast<std::uint32_t>(
            upper < magnitude_.size() - 2.0 ? upper : magnitude_.size() - 2u);
        bounds_[pitch * 4u + h - 1u] = {center, first, last};
      }
    }
  }
  float shortCents(unsigned pitch) const noexcept {
    double weighted = 0, weight = 0;
    const double df = binHz();
    for (unsigned k = 0; k < 4; ++k) {
      const auto [center, first, last] = bounds_[4 * pitch + k];
      if (center == 0.)
        break;
      if (first > last)
        continue;
      auto best = first;
      for (auto bin = first + 1u; bin <= last; ++bin)
        if (magnitude_[bin] > magnitude_[best])
          best = bin;
      const auto magnitude = magnitude_[best];
      if (magnitude < magnitude_[best - 1u] || magnitude < magnitude_[best + 1u])
        continue;
      const auto log_power = [](float m) { return std::log(static_cast<double>(m) * m + 1.0e-30); };
      const auto a = log_power(magnitude_[best - 1u]), b = log_power(magnitude),
                 c = log_power(magnitude_[best + 1u]);
      const auto curvature = a - 2.0 * b + c;
      auto delta = curvature < 0.0 ? .5 * (a - c) / curvature : 0.0;
      const auto peak_magnitude = std::exp(.5 * (b - .25 * (a - c) * delta));
      if (peak_magnitude < 1.12e-5)
        continue;
      const auto cents = 1200.0 * std::log2((best + delta) * df / center);
      weighted += cents * peak_magnitude;
      weight += peak_magnitude;
    }
    return weight > 0. ? static_cast<float>(weighted / weight) : 0.F;
  }
  void readWindow(float *dest, const float *w, unsigned n, unsigned extra) const noexcept {

    if (rate_ == 48000.F) {
      const auto start = origin_ + window_length_ + ring_size_;
      for (unsigned i = 0; i < n; ++i) {
        const auto rel = (float(i + extra) - float(n)) * (160.F / 147.F);
        const auto lo = static_cast<int>(std::floor(rel));
        const auto a = ring_.get()[(start + lo) & (ring_size_ - 1u)];
        const auto b = ring_.get()[(start + lo + 1u) & (ring_size_ - 1u)];
        dest[i] = (a + (rel - static_cast<float>(lo)) * (b - a)) * w[i];
      }
      return;
    }
    const auto base = origin_ + window_length_ + ring_size_ + extra - n;
    for (unsigned i = 0; i < n; ++i)
      dest[i] = ring_.get()[(base + i) & (ring_size_ - 1u)] * w[i];
  }
  bool belowFloor() const noexcept { return below_floor_; }
  double binHz() const noexcept { return rate_ / fft_size_; }
  double amplitudePowerScale() const noexcept { return 4.0 / (fft_size_ * window_energy_); }
  const auto &powerPrefix() const noexcept { return prefix_; }

private:
  std::unique_ptr<Range[]> bounds_;
  static double midiHz(double midi) { return 440.0 * std::exp2((midi - 69.0) / 12.0); }
  static Buffer allocate(std::uint32_t n) {
    return Buffer(static_cast<float *>(pffft_aligned_malloc(sizeof(float) * n)));
  }
  static void accumulate(double delta, double &sum, double &correction) noexcept {
    const auto adjusted = delta - correction, next = sum + adjusted;
    correction = (next - sum) - adjusted;
    sum = next;
  }
  std::uint32_t spectrum_limit_ = 0u;
  std::unique_ptr<PFFFT_Setup, SetupDeleter> setup_;
  Buffer ring_, input_, output_, work_;
  std::unique_ptr<Transform> transform_;
  std::vector<float> window_, magnitude_, weights_;
  std::vector<double> prefix_;
  std::array<Row, kBins> rows_{};
  float rate_ = 48000.0F;
  std::uint32_t window_length_ = 0u, fft_size_ = 0u, ring_size_ = 0u, write_position_ = 0u,
                origin_ = 0u;
  double window_energy_ = 0.0, sum_ = 0.0, squares_ = 0.0, sum_correction_ = 0.0,
         square_correction_ = 0.0;
  float input_scale_ = 1.0F;
  bool below_floor_ = true;
};
using HarmNetFrontend = BasicHarmNetFrontend<false>;
} // namespace effetune::plugins::analyzer
#endif
