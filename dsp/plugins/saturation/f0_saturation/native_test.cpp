#include "F0SaturationPluginParams.h"
#include "allocation_guard.h"
#include "effetune/abi.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <complex>
#include <cstdio>
#include <numbers>
#include <vector>

namespace {
int failures = 0;
void check(bool ok, const char *message) {
  if (!ok) {
    std::fprintf(stderr, "F0 Saturation: %s\n", message);
    ++failures;
  }
}

using Audio = std::vector<float>;
using Params = effetune::generated::F0SaturationPluginParams;

struct Fixture {
  unsigned rate, latency;
  float drive = 4, bias = 0;
  et_engine engine = et_engine_create();
  et_instance instance;

  Fixture(unsigned hz, unsigned factor)
      : rate(hz), latency((hz / factor == 48000 ? 10526 : 9925) * factor + 126 * (factor - 1)) {
    check(et_engine_prepare(engine, static_cast<float>(rate), 2, 128, 4096) == ET_OK, "prepare");
    instance = et_instance_create(engine, "F0SaturationPlugin");
    check(instance && et_instance_latency(engine, instance) == latency, "declared latency");
  }
  ~Fixture() { et_engine_destroy(engine); }

  Audio render(const Audio &input, float mix, unsigned block = 128, unsigned channels = 1,
               unsigned change = 0, unsigned boundary = 0) const {
    check(et_instance_reset(engine, instance) == ET_OK, "reset");
    const auto frames = static_cast<unsigned>(input.size()) / channels;
    Audio output(input.size());
    std::array<float, 256> buffer{};
    for (unsigned i = 0; i < frames;) {
      if (!i || i == change) {
        float params[]{drive, bias, i ? 0.f : mix};
        check(et_instance_set_params(engine, instance, params, Params::kFloatCount, Params::kHash,
                                     0) == ET_OK,
              "set parameters");
      }
      if (boundary && i == boundary)
        check(et_instance_stream_boundary(engine, instance) == ET_OK, "track boundary");
      unsigned count = std::min(block ? block : 1 + i % 128, frames - i);
      for (auto at : {change, boundary})
        if (at > i)
          count = std::min(count, at - i);
      for (unsigned c = 0; c < channels; ++c)
        std::copy_n(&input[c * frames + i], count, &buffer[c * count]);
      {
        effetune::allocation_guard::Scope guard;
        check(et_instance_process(engine, instance, buffer.data(), channels, count,
                                  static_cast<double>(i) / rate) == ET_OK,
              "process");
      }
      for (unsigned c = 0; c < channels; ++c)
        std::copy_n(&buffer[c * count], count, &output[c * frames + i]);
      i += count;
    }
    for (unsigned c = 0; c < channels; ++c) {
      const auto start = output.begin() + c * frames;
      check(std::all_of(start, start + latency, [](float x) { return x == 0; }), "initial silence");
    }
    return output;
  }
};

constexpr double tau = 2 * std::numbers::pi;

double power(const Audio &data, unsigned start, unsigned count, unsigned rate, unsigned hz) {
  std::complex<double> z{};
  for (unsigned i = 0; i < count; ++i)
    z += static_cast<double>(data[start + i]) * std::polar(1., -tau * i * hz / rate);
  return std::norm(z / static_cast<double>(count));
}
void tones(unsigned a, unsigned b) {
  constexpr unsigned rate = 48000;
  Fixture fx(rate, 1);
  Audio input(2 * rate), reference(input.size()), combined(input.size());
  for (unsigned i = 0; i < input.size(); ++i) {
    const double x = .37 * std::sin(tau * i * a / rate), y = .31 * std::sin(tau * i * b / rate);
    input[i] = static_cast<float>(x + y);
    reference[i] = static_cast<float>((std::tanh(4 * x) + std::tanh(4 * y)) / 4);
    combined[i] = static_cast<float>(std::tanh(4 * (x + y)) / 4);
  }
  const auto output = fx.render(input, 100);
  auto ratio = [&](const Audio &ref, std::initializer_list<unsigned> bins) {
    double actual = 0, expected = 0;
    for (auto hz : bins) {
      actual += power(output, rate / 2 + fx.latency, rate, rate, hz);
      expected += power(ref, rate / 2, rate, rate, hz);
    }
    return 10 * std::log10(actual / expected);
  };
  const double imd = ratio(combined, {2 * a - b, 2 * b - a, 2 * a + b, 2 * b + a});
  const double thirdA = ratio(reference, {3 * a}), thirdB = ratio(reference, {3 * b});
  std::printf("%u/%u Hz IMD %.2f dB, third errors %.2f / %.2f dB\n", a, b, imd, thirdA, thirdB);
  check(imd <= -20 && std::abs(thirdA) <= 1 && std::abs(thirdB) <= 1, "isolated distortion");
}
void highDrive() {
  constexpr unsigned rate = 48000, start = rate / 4, count = rate / 2;
  Fixture fx(rate, 1);
  fx.drive = 64;
  Audio input(rate);
  for (unsigned i = 0; i < rate; ++i)
    input[i] = static_cast<float>(.05 * std::sin(tau * 250 * i / rate) +
                                  .15 * std::sin(tau * 380 * i / rate));
  for (float mix : {50.f, 100.f}) {
    const auto output = fx.render(input, mix);
    for (unsigned hz : {250u, 380u}) {
      const double dry = power(input, start, count, rate, hz);
      const double fundamental = power(output, start + fx.latency, count, rate, hz);
      const double third = power(output, start + fx.latency, count, rate, 3 * hz);
      check(fundamental > .6 * dry && fundamental < 1.2 * dry, "per-note level compensation");
      check(third > (mix == 50.f ? .01 : .04) * fundamental, "strong third harmonic");
    }
  }
}
void biasCheck() {
  constexpr unsigned rate = 48000, hz = 300, start = rate / 4, count = rate / 2;
  Fixture fx(rate, 1);
  Audio input(rate);
  for (unsigned i = 0; i < rate; ++i)
    input[i] = static_cast<float>(.3 * std::sin(tau * hz * i / rate));
  fx.bias = .1f;
  const auto positive = fx.render(input, 100);
  fx.bias = -.1f;
  const auto negative = fx.render(input, 100);
  const auto offset = start + fx.latency;
  check(power(positive, offset, count, rate, 2 * hz) > 1e-4, "bias generates a second harmonic");
  for (unsigned i = start; i < start + count; ++i) {
    const auto expected = [&](float bias) {
      return (std::tanh(4 * (input[i] + bias)) - std::tanh(4 * bias)) / 4;
    };
    if (std::abs(positive[i + fx.latency] - expected(.1f)) > .001f ||
        std::abs(negative[i + fx.latency] - expected(-.1f)) > .001f) {
      check(false, "biased transfer curve");
      break;
    }
  }
}
void rateCheck(unsigned rate, unsigned factor) {
  Fixture fx(rate, factor);
  Audio input(rate / 3 + fx.latency);
  for (unsigned i = 0; i < rate / 3; ++i)
    input[i] = static_cast<float>(.4 * std::sin(tau * 300 * i / rate));
  input[0] = 1;
  fx.bias = .3f;
  auto dry = fx.render(input, 0, 37);
  check(std::equal(input.begin(), input.begin() + rate / 3, dry.begin() + fx.latency),
        "delayed original");
  fx.bias = 0;
  auto wet = fx.render(input, 100);
  check(power(wet, fx.latency + rate / 10, rate / 10, rate, 900) > 1e-4, "active third harmonic");
}
void continuity() {
  Fixture fx(48000, 1);
  fx.drive = 64;
  constexpr unsigned n = 48000, cut = 20 * 960 - 3072;
  Audio stereo(2 * n);
  for (unsigned i = 0; i < cut; ++i) {
    if (i > 6000 && i < 6600)
      continue;
    for (unsigned f : {73, 101, 137, 179, 229, 283, 349, 419, 487, 557})
      stereo[i] += static_cast<float>(.06 * std::sin(tau * i * f / 48000));
  }
  fx.bias = .3f;
  auto output = fx.render(stereo, 100, 37, 2, 0, cut);
  check(std::all_of(output.begin() + n, output.end(), [](float x) { return x == 0; }),
        "silent channel");
  check(std::all_of(output.begin(), output.begin() + n,
                    [](float x) { return std::isfinite(x) && std::abs(x) < 1; }),
        "bounded output");
  check(std::all_of(output.begin() + cut + fx.latency + 256, output.begin() + n,
                    [](float x) { return x == 0; }),
        "boundary tail");
  for (unsigned i = 0; i < n; ++i)
    stereo[i + n] = -stereo[i];
  fx.bias = 0;
  const auto changed = fx.render(stereo, 100, 1, 2, 11003);
  for (unsigned block : {0u, 37u, 128u})
    check(fx.render(stereo, 100, block, 2, 11003) == changed, "partition invariance");
  const auto dry = fx.render(stereo, 0, 128, 2);
  check(changed != dry, "opposite polarity detection");
  check(std::equal(changed.begin() + 12000 + fx.latency, changed.begin() + n,
                   dry.begin() + 12000 + fx.latency),
        "mix ramp");
  for (unsigned i = 0; i < n; ++i)
    if (changed[i] != -changed[n + i]) {
      check(false, "stereo phase");
      break;
    }
}
} // namespace
int main() {
  tones(247, 379);
  tones(187, 213);
  highDrive();
  biasCheck();
  for (unsigned factor : {1u, 2u, 4u, 8u})
    for (unsigned base : {44100u, 48000u})
      rateCheck(base * factor, factor);
  continuity();
  return failures ? 1 : 0;
}
