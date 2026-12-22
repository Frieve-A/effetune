#include "HarmonicEQPluginParams.h"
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
    std::fprintf(stderr, "Harmonic EQ: %s\n", message);
    ++failures;
  }
}

using Audio = std::vector<float>;
using Params = effetune::generated::HarmonicEQPluginParams;

struct Fixture {
  unsigned rate, latency;
  float gainDb = 6;
  et_engine engine = et_engine_create();
  et_instance instance;

  Fixture(unsigned hz, unsigned factor) : rate(hz), latency(4800 * factor + 126 * (factor - 1)) {
    check(et_engine_prepare(engine, static_cast<float>(rate), 2, 128, 4096) == ET_OK, "prepare");
    instance = et_instance_create(engine, "HarmonicEQPlugin");
    check(instance && et_instance_latency(engine, instance) == latency, "declared latency");
  }
  ~Fixture() { et_engine_destroy(engine); }

  Audio render(const Audio &input, unsigned h, unsigned block = 128, unsigned channels = 1,
               unsigned change = 0, unsigned boundary = 0) const {
    check(et_instance_reset(engine, instance) == ET_OK, "reset");
    const auto frames = static_cast<unsigned>(input.size()) / channels;
    Audio output(input.size());
    std::array<float, 256> buffer{};
    for (unsigned i = 0; i < frames;) {
      if (!i || i == change) {
        Params params{};
        if (!i && h)
          params.harmonicGain[h - 1] = gainDb;
        check(et_instance_set_params(engine, instance, params.harmonicGain, Params::kFloatCount,
                                     Params::kHash, 0) == ET_OK,
              "set gains");
      }
      if (boundary && i == boundary)
        check(et_instance_stream_boundary(engine, instance) == ET_OK, "track boundary");
      unsigned count = std::min(block, frames - i);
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
double harmonic(unsigned i, unsigned bin, unsigned h, unsigned factor = 1) {
  return .18 * std::sin(tau * i * bin * h / (4096 * factor)) / h;
}

std::complex<double> component(const Audio &data, unsigned offset, unsigned bin,
                               unsigned factor = 1) {
  std::complex<double> result{};
  for (unsigned i = 0; i < 4096 * factor; ++i)
    result +=
        static_cast<double>(data[offset + i]) * std::polar(1., -tau * i * bin / (4096 * factor));
  return result;
}

void rates(unsigned base, unsigned factor) {
  Fixture fx(base * factor, factor);
  Audio input(13312 * factor + fx.latency);
  input[0] = 1;
  const auto dry = fx.render(input, 0, 37);
  check(dry[fx.latency] == 1 && std::count(dry.begin(), dry.end(), 1.F) == 1, "impulse latency");
  const unsigned pilot = 2048 * factor - 48;
  for (unsigned i = 0; i < 13312 * factor; ++i) {
    double sample = harmonic(i, pilot, 1, factor);
    for (unsigned h = 1; h <= 16; ++h)
      sample += harmonic(i, 24, h, factor);
    input[i] = static_cast<float>(sample);
  }
  const auto edited = fx.render(input, 2, 32);
  const unsigned start = 5120 * factor;
  auto gain = [&](unsigned bin) {
    return component(edited, start + fx.latency, bin, factor) /
           component(input, start, bin, factor);
  };
  check(std::abs(gain(48) - std::pow(10., .3)) < .01, "H2 amplitude and phase at declared latency");
  check(std::abs(gain(pilot) - 1.) < .0001, "near-Nyquist pilot preserved");
  if (base == 48000 && (factor == 1 || factor == 8)) {
    constexpr unsigned boundary = 6133;
    const auto track = fx.render(input, 2, 37, 1, 0, boundary);
    std::fill_n(input.begin(), boundary, 0.F);
    const auto quiet = fx.render(input, 2, 128, 1, 0, boundary);
    const auto split = boundary + fx.latency;
    check(track[split - 1] != quiet[split - 1], "delayed previous track retained");
    check(std::equal(track.begin() + split, track.end(), quiet.begin() + split),
          "new track independent of pre-boundary audio");
  }
}

void harmonics() {
  Fixture fx(48000, 1);
  constexpr unsigned frames = 24576;
  Audio mono(frames), split(2 * frames), chord(frames);
  for (unsigned i = 0; i < frames; ++i)
    for (unsigned h = 1; h <= 16; ++h) {
      const float sample = static_cast<float>(harmonic(i, 24, h));
      mono[i] += sample;
      // A 281.25 Hz series with H2 isolated on the left.
      split[h == 2 ? i : i + frames] += sample;
      chord[i] += sample + static_cast<float>(harmonic(i, 53, h));
    }
  constexpr unsigned start = 8192;
  auto gain = [&](const Audio &input, const Audio &output, unsigned bin, unsigned offset = 0) {
    return std::abs(component(output, offset + start + fx.latency, bin) /
                    component(input, offset + start, bin));
  };
  const auto dry = fx.render(mono, 0);
  check(std::equal(dry.begin() + fx.latency, dry.end(), mono.begin()), "unity delayed exactly");
  for (unsigned edit : {1u, 2u, 16u}) {
    const auto result = fx.render(mono, edit, 37);
    for (unsigned h = 1; h <= 16; ++h)
      check(std::abs(gain(mono, result, 24 * h) - (h == edit ? std::pow(10., .3) : 1.)) < .01,
            "selected order only");
  }
  const auto shared = fx.render(split, 2, 32, 2);
  check(gain(split, shared, 48) > 1.98, "shared stereo inference");
  for (unsigned h = 1; h <= 16; ++h)
    if (h != 2)
      check(std::abs(gain(split, shared, 24 * h, frames) - 1) < .01, "other orders preserved");
  const auto poly = fx.render(chord, 2);
  check(gain(chord, poly, 48) > 1.8 && gain(chord, poly, 106) > 1.8, "two-note chord");
  std::copy(mono.begin(), mono.end(), split.begin());
  for (float right : {-1.F, 0.F}) {
    for (unsigned i = 0; i < frames; ++i)
      split[frames + i] = right * mono[i];
    const auto result = fx.render(split, 2, 37, 2);
    check(gain(split, result, 48) > 1.98, "opposite polarity and single channel");
    check(std::equal(result.begin(), result.begin() + frames, result.begin() + frames,
                     [right](float l, float r) { return right * l == r; }),
          "stereo balance");
  }

  const auto changed = fx.render(mono, 2, 32, 1, 5121);
  check(changed == fx.render(mono, 2, 37, 1, 5121) && changed == fx.render(mono, 2, 128, 1, 6144),
        "block independence and center latch");
  check(changed != fx.render(mono, 2, 37, 1, 5120), "center timestamp inclusive");
  check(std::equal(changed.begin() + 13000, changed.end(), dry.begin() + 13000),
        "return to unity after overlap");
  check(fx.render(mono, 0) == dry, "reset clears pending work");

  for (float db : {-18.F, 18.F}) {
    fx.gainDb = db;
    const auto result = fx.render(mono, 2);
    check(std::abs(20 * std::log10(gain(mono, result, 48)) - db) < .05, "H2 gain endpoints");
  }
}
} // namespace

int main() {
  harmonics();
  for (unsigned factor : {1u, 2u, 4u, 8u})
    for (unsigned base : {44100u, 48000u})
      rates(base, factor);
  return failures ? 1 : 0;
}
