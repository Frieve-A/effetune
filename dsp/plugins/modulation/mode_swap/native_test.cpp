#include "ModeSwapPluginParams.h"
#include "allocation_guard.h"
#include "effetune/abi.h"
#include "transport.h"
#include <complex>
#include <cstdio>
#include <vector>

namespace {
using namespace effetune::plugins::modulation::mode_swap;
int failures = 0;
void check(bool value, const char *message) {
  if (!value) {
    std::fprintf(stderr, "Mode Swap: %s\n", message);
    ++failures;
  }
}

void exercise(unsigned rate, unsigned latency) {
  const auto engine = et_engine_create();
  check(et_engine_prepare(engine, static_cast<float>(rate), 2, 128, 4096) == ET_OK, "prepare");
  const auto instance = et_instance_create(engine, "ModeSwapPlugin");
  check(instance && et_instance_latency(engine, instance) == latency, "declared delay");
  auto render = [&](unsigned block, float mode, double hz, float scale = kNatural) {
    check(et_instance_reset(engine, instance) == ET_OK, "reset");
    const float params[] = {mode, 0, scale};
    check(et_instance_set_params(engine, instance, params, 3,
                                 effetune::generated::ModeSwapPluginParams::kHash, 0) == ET_OK,
          "input mode");
    std::vector<float> data(rate / 2 + latency);
    for (unsigned i = 0; i < rate / 2; ++i)
      data[i] = hz == 0 ? static_cast<float>(i == 0)
                        : static_cast<float>(.25 * std::sin(2 * std::numbers::pi * i * hz / rate));
    for (unsigned i = 0; i < data.size(); i += block) {
      const auto count = std::min(block, static_cast<unsigned>(data.size()) - i);
      effetune::allocation_guard::Scope guard;
      check(et_instance_process(engine, instance, data.data() + i, 1, count,
                                static_cast<double>(i) / rate) == ET_OK,
            "render");
    }
    check(std::all_of(data.begin(), data.begin() + latency, [](float x) { return x == 0; }),
          "no stale audio");
    check(std::all_of(data.begin(), data.end(), [](float x) { return std::isfinite(x); }),
          "finite output");
    return data;
  };
  const auto impulse = render(128, 0, 0);
  check(impulse[latency] == 1, "unconfirmed Auto delay");
  const auto e = render(128, 1, 329.62756);
  check(e == render(37, 1, 329.62756), "block-independent conversion");
  const auto eb = render(64, 2, 311.12698);
  check(eb == render(37, 2, 311.12698, kMelodic), "minor input ignores target scale");
  check(impulse == render(37, 0, 0, kHarmonic), "unconfirmed Auto ignores target scale");
  check(render(128, 1, 440, kMelodic) == render(37, 1, 440, kMelodic),
        "block-independent melodic conversion");
  const auto magnitude = [&](const std::vector<float> &data, double hz) {
    std::complex<double> sum{};
    for (unsigned i = rate / 10; i < rate * 2 / 5; ++i)
      sum += static_cast<double>(data[latency + i]) *
             std::polar(1.0, 2 * std::numbers::pi * i * hz / rate);
    return std::abs(sum);
  };
  check(magnitude(e, 311.12698) > 4 * magnitude(e, 329.62756), "major third down");
  check(magnitude(eb, 329.62756) > 4 * magnitude(eb, 311.12698), "minor third up");
  if (latency > kLatency) {
    // Without the anti-alias filter this folds onto E4 and generates an E-flat.
    const double high = rate / 2.0 - 329.62756;
    const auto pilot = render(37, 1, high);
    double error = 0;
    for (unsigned i = rate / 10; i < rate * 2 / 5; ++i)
      error = std::max(error, std::abs(pilot[latency + i] -
                                       .25 * std::sin(2 * std::numbers::pi * i * high / rate)));
    check(error < 1e-5, "ultrasonic pilot stays on delayed dry path without folding");
  }
  et_engine_destroy(engine);
}

void scaleDegrees() {
  for (int key = 0; key < 12; ++key) {
    Directions directions{};
    for (int scale : {kNatural, kHarmonic, kMelodic}) {
      for (int degree = 0; degree < 12; ++degree) {
        const int note = 60 + key + degree;
        for (float logit : {-1.0F, 0.0F, 1.0F}) {
          directions[note - kFirstNote] = logit;
          const bool descending = scale != kMelodic || logit <= 0;
          const bool moves = degree == 4 || (degree == 9 && descending) ||
                             (degree == 11 && descending && scale != kHarmonic);
          const bool shared = degree == 0 || degree == 2 || degree == 5 || degree == 7 ||
                              ((degree == 9 || degree == 11) && !moves);
          check(classify(note, key, scale, directions) == (moves    ? Degree::Move
                                                           : shared ? Degree::Shared
                                                                    : Degree::Other),
                "major input degree");
          check((classify(note, key + 12, scale, directions) == Degree::Move) ==
                    (degree == 3 || degree == 8 || degree == 10),
                "minor input degree");
        }
      }
    }
  }
}

double frequency(int note) { return 440 * std::exp2((note - 69) / 12.0); }

void melody() {
  // Repeated A after an ascent, then a long rest, then a new attack on A.
  constexpr int notes[] = {67, 69, 71, 69, 67, 69, 69, 69, 0, 0, 0, 69, 71, 72, 71, 69, 67, 64};
  constexpr int melodic[] = {67, 69, 71, 68, 67, 69, 69, 69, 0, 0, 0, 68, 71, 72, 70, 68, 67, 63};
  constexpr int length = 12000;
  std::vector<float> input(length * std::size(notes) + kLatency);
  for (unsigned i = 0; i < std::size(notes); ++i) {
    if (!notes[i])
      continue;
    for (int j = 0; j < length; ++j) {
      const double angle = 2 * std::numbers::pi * frequency(notes[i]) * j / 48000;
      const double envelope = .2 * std::min({1., j / 240., (length - j) / 240.});
      input[i * length + j] = static_cast<float>(
          envelope * (std::sin(angle) + .23 * std::sin(2 * angle) + .12 * std::sin(3 * angle)));
    }
  }
  for (int scale : {kHarmonic, kMelodic}) {
    auto transport = std::make_unique<Transport>(48000.F, 0u, 0u);
    auto data = input;
    transport->push(data.data(), 1, static_cast<unsigned>(data.size()), scale,
                    [](const auto &, unsigned) { return 0; });
    for (unsigned i = 0; i < std::size(notes); ++i) {
      if (!notes[i])
        continue;
      const auto magnitude = [&](int note) {
        std::complex<double> sum{};
        const double step = 2 * std::numbers::pi * frequency(note) / 48000;
        for (int j = length / 5; j < length * 4 / 5; ++j)
          sum += static_cast<double>(data[kLatency + i * length + j]) * std::polar(1., step * j);
        return std::abs(sum);
      };
      const int note = notes[i];
      const bool lower = scale == kHarmonic ? (note == 64 || note == 69) : note != melodic[i];
      const auto original = magnitude(note), shifted = magnitude(note - 1);
      check(lower ? shifted > original : original > shifted, "dominant tone after conversion");
    }
  }
}

std::vector<float> transitions(unsigned block, bool changeWhileMinor) {
  auto transport = std::make_unique<Transport>(48000.F, 0u, 1u);
  constexpr unsigned boundary = 30107;
  constexpr unsigned end = 72000 + kLatency;
  std::vector<float> output(2 * end);
  std::array<float, 256> buffer{};
  // Opposing voices in different octaves, followed by a bass fifth
  // harmonic next to the major third. Change settings partway through hops.
  unsigned start = 0;
  for (unsigned stop : {20701u, boundary, 48001u, 57103u, end}) {
    if (start == boundary)
      transport->streamBoundary();
    const int scale = start == 20701 || (changeWhileMinor && start == 48001) ? kHarmonic : kMelodic;
    while (start < stop) {
      const auto count = std::min(block, stop - start);
      for (unsigned i = 0; i < count; ++i) {
        const auto t = start + i;
        const auto tone = [t](double hz) {
          return t < 72000
                     ? static_cast<float>(.2 * std::sin(2 * std::numbers::pi * t * hz / 48000))
                     : 0.F;
        };
        buffer[i] = t < boundary ? tone(frequency(t < 12000 ? 67 : 69))
                                 : tone(frequency(36)) + .5F * tone(5 * frequency(36));
        buffer[count + i] = tone(frequency(t < 12000 ? 84 : t < boundary ? 83 : 64));
      }
      // Supply the same unknown, major and minor key decisions at exact sample times.
      transport->push(buffer.data(), 2, count, scale, [start](const auto &, unsigned offset) {
        const auto t = start + offset;
        return t < 6000 ? kUnknown : t >= 42000 && t < 60000 ? 12 : 0;
      });
      for (unsigned c = 0; c < 2; ++c)
        std::copy_n(buffer.data() + c * count, count, output.data() + c * end + start);
      start += count;
    }
  }
  return output;
}
} // namespace

int main() {
  scaleDegrees();
  melody();
  check(transitions(37, true) == transitions(128, false),
        "stereo boundaries and block splits, including ineffective scale changes");
  // A 23.4375 Hz peak at 48 kHz sends the lower interpolation tap below DC.
  Spectrum delta{};
  shift(delta, 1, -.0561256873F * 3, 1, 0, 1, 0);
  check(delta[0] != 0 && delta[1] == 0 && delta.back() == 0, "signed interpolation at DC");
  for (unsigned base : {44100u, 48000u}) {
    exercise(base, 11264);
    exercise(base * 2, 22654);
    exercise(base * 4, 45434);
    exercise(base * 8, 90994);
  }
  return failures ? 1 : 0;
}
