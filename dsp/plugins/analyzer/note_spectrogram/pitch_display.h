#pragma once

#include "pffft.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>

namespace effetune::plugins::analyzer {

// Fixed, causal auxiliary windows for the early display at 44.1 and 48 kHz.
template <unsigned size> struct BufferedWindow final {
  static constexpr unsigned limit = size / 2, offset = 617;
  struct Release {
    void operator()(PFFFT_Setup *p) const noexcept {
      if (p)
        pffft_destroy_setup(p);
    }
  };
  struct BufferRelease {
    void operator()(float *p) const noexcept {
      if (p)
        pffft_aligned_free(p);
    }
  };
  std::unique_ptr<PFFFT_Setup, Release> fft{pffft_new_setup(size, PFFFT_REAL)};
  std::unique_ptr<float, BufferRelease> storage{
      static_cast<float *>(pffft_aligned_malloc(4u * size * sizeof(float)))};
  float *window = nullptr, *input = nullptr, *output = nullptr, *work = nullptr;
  std::array<std::array<float, limit + 1>, 2> logmag{};
  unsigned int bins[88][12]{};
  std::array<float, 2> absolutePeak{};
  unsigned current = 0;
  bool ready = false;
  BufferedWindow() {
    if (!storage)
      return;
    window = storage.get();
    input = window + size;
    output = input + size;
    work = output + size;
    constexpr auto rise = size - 142;
    double sum = 0;
    for (unsigned i = 0; i < size; ++i) {
      const auto t = std::min((i + .5) / rise, (size - .5 - i) / 142.);
      const auto v = std::sin(t * 1.5707963267948966);
      window[i] = static_cast<float>(v * v);
      sum += window[i];
    }
    for (auto i = 0u; i < size; ++i)
      window[i] /= static_cast<float>(sum);
    for (unsigned p = 0; p < 88; ++p)
      for (unsigned h = 0; h < 12; ++h) {
        const auto f = 440. * std::exp2((int(p) - 48.) / 12.) * (h + 1) * size / 44100.;
        bins[p][h] = static_cast<unsigned>(std::clamp(std::round(f), 2., limit - 2.));
      }
  }
  bool valid() const noexcept { return fft && storage; }
  void clear() {
    current = 0;
    logmag[0].fill(-9.210340372F);
    absolutePeak.fill(-16.11809565F);
    ready = false;
  }
  template <class Frontend> void analyze(Frontend &frontend) {
    frontend.readWindow(input, window, size, offset);
    pffft_transform_ordered(fft.get(), input, output, work, PFFFT_FORWARD);
    current = 1 - current;
    auto &mag = logmag[current];
    mag[0] = std::abs(output[0]);
    mag[limit] = std::abs(output[1]);
    float peak = std::max(1.e-7F, std::max(mag[0], mag[limit]));
    for (unsigned i = 1; i < limit; ++i) {
      const float a = output[2 * i], b = output[2 * i + 1];
      mag[i] = std::sqrt(a * a + b * b);
      peak = std::max(peak, mag[i]);
    }
    absolutePeak[current] = std::log(peak);
    const float gain = 1.F / peak;
    for (float &v : mag)
      v = std::log(v * gain + .0001F);
    ready = true;
  }
  void features(float *x, unsigned pitch) const noexcept {
    auto &old = logmag[1 - current];
    auto &now = logmag[current];
    for (unsigned j = 0; j < 12; ++j) {
      auto b = bins[pitch][j];
      float a = now[b];
      x[j] = (a + 4.F) * .4F;
      x[j + 12] = (a - old[b]) * .6F;
      x[j + 24] = (a - now[b - 2]) * .6F;
      x[j + 36] = (a - now[b + 2]) * .6F;
    }
  }
};

struct BufferedHarmonics final {
  static constexpr unsigned offset = 617;
  BufferedWindow<2048> main;

  BufferedWindow<1024> fast;

  std::array<std::uint8_t, 88> heard{};
  bool ready = false;
  bool valid() const noexcept { return main.valid() && fast.valid(); }
  void clear() {
    main.clear();
    fast.clear();
    heard.fill(0u);
    ready = false;
  }
  template <class Frontend> void analyze(Frontend &frontend) {
    main.analyze(frontend);
    fast.analyze(frontend);
    ready = true;
  }
  void features(float *x, unsigned pitch) const {
    main.features(x, pitch);
    float value[48];
    fast.features(value, pitch);
    for (unsigned j = 0; j < 12; ++j) {
      x[j + 48] = (value[j] - x[j]) * 1.25F;
      x[j + 60] = (value[j + 24] + value[j + 36]) * .5F;
    }
  }
};

// Continuous pitch motion is used only for High display resolution.
struct Motion {
  float previousLong = 0, previousShort = 0, previousChange = 0, power = 0, cross = 0;
  unsigned frame = 0;
  float update(unsigned now, float cents, float immediate) noexcept {
    const auto fast = immediate != 0.F && std::abs(immediate - cents) < 40.F ? immediate : cents;
    const auto change = fast - previousShort, diff = cents - previousLong;
    previousLong = cents;
    previousShort = fast;
    const bool stale =
        !frame || frame + 1 != now || (std::abs(diff) > 20.F && std::abs(change) > 20.F);
    frame = now;
    if (stale) {
      power = cross = previousChange = 0;
      return cents;
    }
    const float stable = std::abs(diff) > .5F && std::abs(diff) < 8.F
                             ? cents - .4F * std::clamp(diff, -3.F, 3.F)
                             : cents;
    power += .15F * (.5F * (change * change + previousChange * previousChange) - power);
    cross += .15F * (change * previousChange - cross);
    previousChange = change;
    if (power <= 2.F || cross <= .5F * power)
      return stable;
    const auto strength =
        .75F * std::min(1.F, (power - 2.F) * .1F) * std::min(1.F, 4.F * (cross / power - .5F));
    const auto result = stable + strength * (fast + .3F * std::clamp(change, -15.F, 15.F) - stable);
    return std::abs(result) < 60.F ? result : stable;
  }
};

} // namespace effetune::plugins::analyzer
