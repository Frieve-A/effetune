#include "PitchCorrectionPluginParams.h"
#include "allocation_guard.h"
#include "effetune/abi.h"
#include "separation.h"
#include "settings.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <complex>
#include <cstdio>
#include <memory>
#include <numbers>
#include <vector>

namespace {
constexpr unsigned kRate = 48000;
constexpr unsigned kBlock = 128;
constexpr double kTau = 2 * std::numbers::pi;
int failures = 0;

void check(bool value, const char *message) {
  if (!value) {
    std::fprintf(stderr, "Pitch Correction: %s\n", message);
    ++failures;
  }
}

std::vector<float> render(const std::vector<float> &input, const std::array<float, 7> &params,
                          unsigned rate = kRate, unsigned boundary = 0) {
  auto engine = et_engine_create();
  check(et_engine_prepare(engine, static_cast<float>(rate), 2, kBlock, 4096) == ET_OK, "prepare");
  auto instance = et_instance_create(engine, "PitchCorrectionPlugin");
  const unsigned latency = et_instance_latency(engine, instance);
  check(instance && latency > 0, "declared delay");
  check(et_instance_set_params(engine, instance, params.data(),
                               static_cast<unsigned>(params.size()),
                               effetune::generated::PitchCorrectionPluginParams::kHash, 0) == ET_OK,
        "set parameters");
  std::vector<float> output(input.size() + latency);
  std::copy(input.begin(), input.end(), output.begin());
  std::array<float, 2 * kBlock> stereo{};
  for (unsigned i = 0; i < output.size(); i += kBlock) {
    if (boundary && i == boundary)
      check(et_instance_stream_boundary(engine, instance) == ET_OK, "stream boundary");
    const auto count = std::min(kBlock, static_cast<unsigned>(output.size()) - i);
    effetune::allocation_guard::Scope guard;
    auto *samples = output.data() + i;
    if (boundary) {
      std::copy_n(samples, count, stereo.data());
      std::copy_n(samples, count, stereo.data() + count);
    }
    check(et_instance_process(engine, instance, boundary ? stereo.data() : samples,
                              boundary ? 2 : 1, count, static_cast<double>(i) / rate) == ET_OK,
          "render");
    if (boundary) {
      check(std::equal(stereo.data(), stereo.data() + count, stereo.data() + count),
            "identical stereo across boundary");
      std::copy_n(stereo.data(), count, samples);
    }
  }
  check(std::all_of(output.begin(), output.begin() + latency, [](float x) { return x == 0; }),
        "no stale audio");
  check(std::all_of(output.begin(), output.end(), [](float x) { return std::isfinite(x); }),
        "finite output");
  et_engine_destroy(engine);
  output.erase(output.begin(), output.begin() + latency);
  return output;
}

template <typename Frequency> void addVoice(std::vector<float> &samples, Frequency frequency) {
  double phase = 0;
  for (unsigned i = 0; i < samples.size(); ++i) {
    phase += kTau * frequency(static_cast<double>(i) / kRate) / kRate;
    samples[i] += static_cast<float>(.16 * std::sin(phase) + .08 * std::sin(2 * phase) +
                                     .04 * std::sin(3 * phase));
  }
}

double magnitude(const std::vector<float> &data, double frequency, unsigned first, unsigned end) {
  std::complex<double> sum{};
  for (unsigned i = first; i < end; ++i)
    sum += static_cast<double>(data[i]) * std::polar(1., -kTau * i * frequency / kRate);
  return std::abs(sum);
}

void referenceGrid() {
  effetune::plugins::modulation::pitch_correction::Settings settings;
  for (int key = 0; key < 24; ++key)
    check(settings.autoKey(key) == key, "A440 preserves detected keys");
  settings.reference = 415;
  check(settings.autoKey(8) == 9 && settings.autoKey(20) == 21 && settings.autoKey(23) == 12,
        "Auto recognizes A415 major and minor without crossing modes");
  check(settings.autoKey(24) == 24 && settings.autoKey(255) == 255, "unknown keys stay unknown");
  for (int hz = 400; hz <= 480; ++hz) {
    settings.reference = static_cast<float>(hz);
    const int offset = settings.analyzerOffset();
    const double error = 12 * std::log2(hz / 440.) - offset;
    check(std::abs(error) <= .5 && settings.autoKey((9 + offset) % 12) == 9,
          "note evidence and Auto key agree across Reference changes");
  }
}

void identityAndBoundary() {
  const std::array<float, 7> noCorrection{0, 0, 1, 0, 440, 8, 2};
  const std::array<float, 7> enabled{100, 0, 1, 0, 440, 8, 2};
  for (unsigned rate : {44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000}) {
    std::vector<float> impulse(rate / 6);
    impulse[0] = 1;
    check(render(impulse, enabled, rate) == impulse, "unpitched impulse passes through unchanged");
  }
  constexpr unsigned boundary = 48384;
  std::vector<float> tone(boundary);
  addVoice(tone, [](double) { return 225.; });
  check(render(tone, noCorrection, kRate, 12800) == tone,
        "zero Amount preserves delayed signal across track boundary");
  // At slot 32 the left channel has been added but the right is pending.
  tone.resize(boundary + kRate / 4);
  const auto wet = render(tone, {100, 0, 0, 0, 440, 8, 2}, kRate, boundary);
  check(!std::equal(wet.begin() + kRate / 2, wet.begin() + boundary, tone.begin() + kRate / 2),
        "boundary exercised active correction");
  check(std::all_of(wet.begin() + boundary, wet.end(), [](float x) { return x == 0; }),
        "no correction leaks into the next track");
}

void vibratoAndGlide() {
  const std::array<float, 7> immediate{100, 0, 0, 0, 440, 8, 2};
  std::vector<float> vibrato(2 * kRate);
  addVoice(vibrato,
           [](double t) { return 220. * std::exp2((30. + 35. * std::sin(kTau * 6 * t)) / 1200.); });
  const auto corrected = render(vibrato, immediate);
  check(magnitude(corrected, 220., kRate / 2, kRate * 3 / 2) >
            magnitude(vibrato, 220., kRate / 2, kRate * 3 / 2),
        "immediate correction centers a wavering tone on A3");

  check(render(vibrato, {100, 0, 0, 0, 440, 8, 0}) != corrected,
        "disabling warps changes vibrato correction");

  std::vector<float> ramp(3 * kRate);
  addVoice(ramp, [](double t) { return 220. * std::exp2((20. + 30. * t) / 1200.); });
  const auto stepped = render(ramp, immediate);
  const unsigned halfSecond = kRate / 2;
  check(magnitude(stepped, 220., halfSecond, kRate) > magnitude(ramp, 220., halfSecond, kRate) &&
            magnitude(stepped, 220. * std::exp2(1. / 12.), 2 * kRate, 2 * kRate + halfSecond) >
                magnitude(ramp, 220. * std::exp2(1. / 12.), 2 * kRate, 2 * kRate + halfSecond),
        "a slow glide moves toward successive semitones");
}

void broadbandAttack() {
  using namespace effetune::plugins::modulation::pitch_correction;
  auto mask = std::make_unique<Separation>();
  mask->partials = std::make_unique<Partial[]>(1);
  mask->measured.fill(1);
  mask->measured[8] = 1000;
  mask->measureFloor(17);
  // A single partial covers a tonal peak and a weak skirt over a flat attack.
  auto &p = mask->partials[0];
  p.lo = 8;
  p.power = 1000;
  p.shape[0] = 1;
  p.shape[1] = .0001f;
  mask->total[8] = 1000;
  mask->total[9] = .1f;
  check(mask->gain(p, 8, 1) > .99f && mask->gain(p, 9, 1) < .1f,
        "move the tonal peak while preserving the broadband attack");
}

void independentVoices() {
  std::vector<float> input(2 * kRate);
  const auto a = 220. * std::exp2(35. / 1200.);
  const auto e = 330. * std::exp2(-35. / 1200.);
  addVoice(input, [a](double) { return a; });
  addVoice(input, [e](double) { return e; });
  const auto corrected = render(input, {100, 0, 0, 0, 440, 8, 2});
  check(render(input, {100, 0, 0, 0, 440, 1, 2}) != corrected,
        "limiting tracking to one voice changes the chord");
  const auto first = kRate / 2;
  const auto last = 3 * kRate / 2;
  check(magnitude(corrected, 220., first, last) > magnitude(input, 220., first, last) &&
            magnitude(corrected, 220. * std::exp2(7. / 12.), first, last) >
                magnitude(input, 220. * std::exp2(7. / 12.), first, last),
        "two pitches correct in different directions");
}
} // namespace

int main() {
  referenceGrid();
  identityAndBoundary();
  vibratoAndGlide();
  broadbandAttack();
  independentVoices();
  return failures != 0;
}
