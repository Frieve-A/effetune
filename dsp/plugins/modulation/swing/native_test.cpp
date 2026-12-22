#include "../../analyzer/rhythm_analyzer/evaluation.h"
#include "allocation_guard.h"
#include "audio.h"
#include "tracker.h"
#include <complex>
#include <cstdio>
#include <cstdlib>
#include <limits>

extern "C" const effetune::KernelDescriptor *et_kernel_descriptor_SwingPlugin() noexcept;
extern "C" const effetune::KernelDescriptor *et_kernel_descriptor_RhythmAnalyzerPlugin() noexcept;

namespace {
using namespace effetune::plugins::modulation::swing;
using Signal = std::vector<float>;
using Complex = std::complex<double>;
constexpr unsigned rate = 48000, delay = 13440;
constexpr double tau = 6.283185307179586;
#define CHECK(x)                                                                                   \
  do {                                                                                             \
    if (!(x)) {                                                                                    \
      std::fprintf(stderr, "Swing:%d %s\n", __LINE__, #x);                                         \
      std::exit(1);                                                                                \
    }                                                                                              \
  } while (false)

BeatEvent beat(double t, double period = .5) { return {t, t + .03, period, 1, 0, 0, 1.f, true}; }

struct Injected : Grid {
  unsigned inputs = 0, period = 24000, last = ~0u;
  Injected(unsigned interval, unsigned limit) : period(interval), last(limit) { reset(rate); }
  void push(float, const Amounts &amounts) noexcept {
    ++inputs;
    if (inputs % period == 1440 && inputs <= last)
      feed(beat((inputs - 1440) / double(rate), period / double(rate)));
    advance(inputs, amounts);
  }
};

// Planar input, delay-compensated output. Supply at least D+187.5 ms+N of silence.
Signal render(const Signal &in, double amount, int cycles = 1, unsigned channels = 1,
              unsigned period = 24000, unsigned stop = ~0u, unsigned lose = ~0u) {
  Renderer renderer;
  CHECK(renderer.prepare({48000.f, channels, 128}));
  CHECK(renderer.latencySamples() == delay);
  Injected grid(period, lose);
  Amounts amounts{};
  (cycles == 1   ? amounts.quarter
   : cycles == 2 ? amounts.eighth
                 : amounts.sixteenth) = static_cast<float>(amount);
  const auto n = static_cast<unsigned>(in.size() / channels);
  Signal out(in.size());
  Signal block(128 * channels);
  for (unsigned i = 0; i < n + delay + 9000 + 3072; i += 128) {
    for (unsigned ch = 0; ch < channels; ++ch)
      for (unsigned j = 0; j < 128; ++j)
        block[ch * 128 + j] = i + j < n ? in[ch * n + i + j] : 0.f;
    {
      effetune::allocation_guard::Scope guard;
      renderer.process(block.data(), channels, 128, i < stop ? amounts : Amounts{}, grid);
    }
    for (unsigned ch = 0; ch < channels; ++ch)
      for (unsigned j = 0; j < 128; ++j) {
        auto k = i + j - delay;
        if (k < n)
          out[ch * n + k] = block[ch * 128 + j];
        if (i + j < delay)
          CHECK(block[ch * 128 + j] == 0.f);
      }
  }
  return out;
}

double p95(std::vector<double> &errors) {
  std::sort(errors.begin(), errors.end());
  return errors[static_cast<std::size_t>(std::ceil(.95 * errors.size())) - 1];
}

void attacks(int amount, bool bass, int cycles = 1) {
  Signal input(rate * 6);
  Signal tap(bass ? 6240 : 192);
  unsigned seed = 31;
  for (unsigned i = 0; i < tap.size(); ++i) {
    const double t = i / double(rate);
    seed = seed * 1664525u + 1013904223u;
    tap[i] = static_cast<float>(
        bass ? .8 * std::sin(tau * (51 * t + 1.6 * (1 - std::exp(-100 * t)))) * std::exp(-28 * t)
             : (seed / 2147483648. - 1.) * std::exp(-t / .002));
  }
  const int cycle = 24000 / cycles;
  for (int p = 60000; p <= 252000; p += cycle / 2)
    std::copy(tap.begin(), tap.end(), input.begin() + p);
  auto y = render(input, amount, cycles);
  std::vector<double> errors;
  for (int p = 60000; p <= 252000; p += cycle / 2) {
    const int target = p + (p % cycle ? amount * cycle / 100 : 0);
    const int width = bass ? 1920 : 192;
    auto correlation = [&](int i) {
      double sum = 0.;
      for (int j = 0; j < width; ++j)
        sum += y[i + j] * tap[j];
      return sum;
    };
    double best = 0., second = 0., power = 0.;
    for (int j = 0; j < width; ++j)
      power += tap[j] * tap[j];
    int at = 0;
    // Include the original offbeat to catch residual or duplicated attacks.
    for (int i = target - 3600 / cycles; i <= target + 3600 / cycles; i += bass ? 8 : 1) {
      const auto r = correlation(i);
      if (r > best) {
        best = r;
        at = i;
      }
      if (std::abs(i - target) > 192)
        second = std::max(second, r);
    }
    CHECK(best > .5 * power);
    CHECK(bass || second <= .30 * power);
    errors.push_back(std::abs(at - target) / 48.);
  }
  std::printf("attack %d bass %d cycles %d p95 %.5f ms\n", amount, bass, cycles, p95(errors));
  CHECK(p95(errors) <= 1.);
}

Complex projection(const float *x, unsigned size, double hz, bool window = false) {
  Complex sum = 0.;
  for (unsigned i = 0; i < size; ++i) {
    double w = window ? .5 - .5 * std::cos(tau * i / (size - 1)) : 1.;
    sum += std::polar(w, tau * hz * i / rate) * double(x[i]);
  }
  return sum / double(size);
}

void chords(int amount) {
  Signal x(rate * 6);
  for (unsigned i = 0; i < 9; ++i) {
    double f = 100 + 100 * (i % 2);
    for (unsigned j = 0; j < 24000; ++j) {
      const double a = tau * j / rate;
      x[60000 + i * 24000 + j] =
          static_cast<float>(.4 * (std::sin(f * a) + std::sin((f + 10) * a + .5)));
    }
  }
  auto y = render(x, amount);
  double residual = 0.;
  std::vector<double> shifts;
  for (int i = 0; i < 9; ++i) {
    double f = 100 + 100 * (i % 2);
    const auto *at = y.data() + 60000 + i * 24000 + amount * 240;
    auto power = [](const float *z, double hz, unsigned size) {
      return 2. * (std::norm(projection(z, size, hz, size == 1920)) +
                   std::norm(projection(z, size, hz + 10, size == 1920)));
    };
    // The 200 ms window gives orthogonal bases at these four frequencies.
    double total = 0.;
    for (int j = 7200; j < 16800; ++j)
      total += at[j] * at[j];
    residual += 1. - power(at + 7200, f, 9600) * 9600 / total;
    if (!i)
      continue;
    int ms = -90;
    for (; ms <= 90; ++ms) {
      auto *z = at + 48 * ms - 960;
      if (power(z, f, 1920) > power(z, 300 - f, 1920))
        break;
    }
    shifts.push_back(std::abs(ms));
  }
  std::printf("chord %d residual %.5f switch p95 %.3f ms\n", amount, residual / 9, p95(shifts));
  CHECK(residual / 9 < .12 && p95(shifts) <= 5.);
}

void glide(int amount) {
  constexpr unsigned n = 5 * rate, width = 2160, hop = width / 4;
  Signal x(2 * n);
  std::vector<Complex> reference(n);
  Injected grid(24000, ~0u);
  double a = 0., b = 0.;
  auto hz = [](double t) { return 320. * (1. + .08 * std::sin(6 * t) + .025 * std::sin(30 * t)); };
  for (unsigned i = 0; i < n; ++i) {
    while (grid.inputs < i + 4800)
      grid.push(0.f, {static_cast<float>(amount), 0, 0});
    a += tau * hz(i / double(rate)) / rate;
    b += tau * hz(grid.inverse(i) / double(rate)) / rate;
    reference[i] = std::polar(1., -b);
    x[i] = static_cast<float>(std::sin(a));
    x[n + i] = static_cast<float>(std::sin(a + 1.1));
  }
  auto y = render(x, amount, 1, 2);
  std::vector<double> pitch, stereo;
  Complex previous{};
  for (unsigned i = 4800; i + width < n - 4800; i += hop) {
    Complex left{}, right{};
    for (unsigned j = 0; j < width; ++j) {
      auto w = reference[i + j] * (.5 - .5 * std::cos(tau * j / (width - 1)));
      left += w * double(y[i + j]);
      right += w * double(y[n + i + j]);
    }
    stereo.push_back(std::abs(std::arg(right * std::conj(left)) - 1.1) * 360 / tau);
    if (i > 4800)
      pitch.push_back(std::abs(
          1200 * std::log2(1 + std::arg(left * std::conj(previous)) * rate / (tau * hop * 320.))));
    previous = left;
  }
  std::printf("glide %d P95 %.5f cent %.6f deg\n", amount, p95(pitch), p95(stereo));
  CHECK(p95(pitch) <= 2. && p95(stereo) <= .01);
}

void rejoin(bool loss, bool decay) {
  constexpr unsigned period = 53760;
  const unsigned unity = period * (loss ? 7 : 3);
  Signal x(unity + 6 * rate);
  // 10.5 cycles of displacement at the starting offbeat: the worst residual phase.
  for (unsigned i = period * 5 / 2; i < x.size(); ++i) {
    const double gain = decay && i >= unity ? std::exp(-(i - unity + 0.) / .05 / rate) : 1.;
    x[i] = static_cast<float>(gain * std::sin(tau * 93.75 * i / rate));
  }
  auto y =
      render(x, 10, 1, 1, period, loss ? ~0u : 3 * period - 128, loss ? 3 * period - 128 : ~0u);
  if (!decay) {
    double pitch = 0., level = 0.;
    Complex previous{};
    for (unsigned i = unity + 4800; i + 4096 < x.size(); i += 512) {
      auto z = projection(y.data() + i, 4096, 93.75);
      if (previous != Complex{})
        pitch = std::max(pitch,
                         std::abs(1200 * std::log2(1. + std::arg(z * std::conj(previous)) / tau)));
      level = std::max(level, std::abs(2 * std::abs(z) - 1.));
      previous = z;
    }
    std::printf("return loss %d peak %.6f cent level %.6f\n", loss, pitch, level);
    CHECK(pitch <= 2.1 && level <= .01);
  }
  const auto at = unity + (decay ? 1 : 5) * rate;
  CHECK(std::equal(y.begin() + at, y.end(), x.begin() + at));
}

void shortBeatRejoin() {
  // At +12.5% the final analysis hop spans 516 samples instead of 512.
  // Missing the four-sample phase correction cancels a 6 kHz sustain.
  constexpr unsigned period = 12000, unity = 16 * period;
  constexpr double hz = 6000.;
  Signal x(unity + 6144);
  for (unsigned i = 0; i < x.size(); ++i)
    x[i] = static_cast<float>(std::sin(tau * hz * i / rate));
  for (double amount : {-12.5, 12.5}) {
    const auto y = render(x, amount, 1, 1, period, unity);
    for (unsigned i = unity - 1536; i <= unity + 1536; i += 64)
      CHECK(std::abs(2 * std::abs(projection(y.data() + i, 256, hz)) - 1.) <= .01);
  }
}

void offCenterRejoin() {
  // A 40 Hz tone peaks at the 46.875 Hz bin. The 112 ms delay leaves
  // almost half a cycle of phase to unwind after the third beat.
  constexpr unsigned period = 53760, unity = 3 * period;
  constexpr double hz = 40.;
  Signal x(unity + 12 * rate);
  for (unsigned i = period * 5 / 2; i < x.size(); ++i)
    x[i] = static_cast<float>(std::sin(tau * hz * i / rate));
  const auto y = render(x, 10, 1, 1, period, unity - 128);
  const auto *start = y.data() + unity + rate / 4;
  const auto a = projection(start, rate, hz, true);
  const auto b = projection(start + rate, rate, hz, true);
  const double drift = std::arg(b * std::conj(a)) / tau;
  const double cents = std::abs(1200 * std::log2(1. - drift / hz));
  CHECK(cents > 1.9 && cents <= 2.1);
  CHECK(std::equal(y.end() - rate, y.end(), x.end() - rate));
}

void gridContract() {
  for (unsigned period : {12000u, 48000u}) {
    Grid grid;
    grid.reset(rate);
    std::int64_t previous = -1;
    for (unsigned i = 1; i <= rate * 13; ++i) {
      if (i < 2 * rate && i % 24000 == 1440)
        grid.feed(beat((i - 1440) / double(rate)));
      if (i >= 2 * rate && i < 2 * rate + 5 * period && (i - 2 * rate) % period == 1440)
        grid.feed(beat((i - 1440) / double(rate), period / double(rate)));
      if (i == rate + 2881) {
        auto outlier = beat(1.19, .33);
        outlier.emitted = i / double(rate);
        grid.feed(outlier);
      }
      grid.advance(i, {i <= rate + 2880 ? 10.f : -10.f, 0, 0});
      if (i < 9600 || i % 12)
        continue;
      const auto x = i - 9600;
      auto y = grid.forward(x);
      CHECK(y > previous && std::abs(grid.inverse(y) - x) <= 1);
      previous = y;
      if (x == 60000)
        CHECK(y == 62400);
      if (x == 84000)
        CHECK(y == 81600);
      if (x == 108000)
        CHECK(y == 105600);
      // The confirmed faster pulse already puts this sample on a beat.
      if (period == 12000 && x == 132000)
        CHECK(y == x);
      if (period == 12000 && x == 150000)
        CHECK(y == 148800);
      // After slowing to 60 BPM both offbeats get the full requested -10%.
      if (period == 48000 && (x == 264000 || x == 312000))
        CHECK(y == x - period / 10);
      if (x == 12 * rate)
        CHECK(!grid.warped(x));
    }
  }
}

void unitChanges() {
  Injected grid(24000, ~0u);
  // Change both controls one sample after the third beat was committed.
  while (grid.inputs < rate + 2880)
    grid.push(0.f, {0, 12.5f, 0});
  while (grid.inputs < rate + 24000 + 2880)
    grid.push(0.f, {0, 0, -12.5f});
  for (int i = rate; i < 2 * int(rate); i += 12) {
    const int cycle = i < 72000 ? 12000 : 6000;
    const auto y = grid.forward(i);
    if (i % cycle == 0)
      CHECK(y == i);
    if (i % cycle == cycle / 2)
      CHECK(y == i + (i < 72000 ? 1500 : -750));
    CHECK(std::abs(grid.inverse(y) - i) <= 1);
  }
}

void shiftedGrid() {
  constexpr int period = 24000;
  for (float phase : {-50.f, -12.5f, 12.5f, 50.f}) {
    for (unsigned cycles : {1u, 2u, 4u}) {
      Grid grid;
      grid.reset(rate);
      Amounts amounts{cycles == 1 ? 10.f : 0.f, cycles == 2 ? 10.f : 0.f, cycles == 4 ? 10.f : 0.f,
                      phase};
      for (unsigned j = 0; j < 6; ++j) {
        grid.feed(beat(j * .5, .5));
        grid.advance(j * period + 2880, amounts);
      }
      const int start = 3 * period + static_cast<int>(phase * 240);
      const int middle = start + period / (2 * cycles);
      CHECK(grid.forward(start) == start);
      CHECK(grid.forward(middle) == middle + period / (10 * cycles));
      CHECK(grid.inverse(grid.forward(middle)) == middle);
    }
  }
}

void compoundGrid() {
  // Exercise every extreme sign combination, including displacement limiting
  // at 40 BPM. Only the quarter layer can move a quarter's midpoint.
  for (unsigned period : {24000u, 72000u}) {
    for (unsigned signs = 0; signs < 8; ++signs) {
      const Amounts amounts{signs & 1 ? 12.5f : -12.5f, signs & 2 ? 12.5f : -12.5f,
                            signs & 4 ? 12.5f : -12.5f};
      Grid grid;
      grid.reset(rate);
      for (unsigned j = 0; j < 4; ++j) {
        grid.feed(beat(j * period / double(rate), period / double(rate)));
        grid.advance(j * period + 2880, amounts);
      }
      const int start = 3 * static_cast<int>(period), length = static_cast<int>(period);
      CHECK(grid.forward(start) == start);
      CHECK(grid.correctionPercent(start) == 0.f);
      CHECK(grid.correctionPercent(grid.forward(start + length / 2)) ==
            (signs & 1 ? 12.5f : -12.5f));
      CHECK(grid.forward(start + length / 2) ==
            start + length / 2 + (signs & 1 ? length : -length) / 8);
      auto previous = grid.forward(start);
      for (int x = start + 12; x <= start + length; x += 12) {
        const auto y = grid.forward(x);
        CHECK(y > previous && y - previous <= 36);
        CHECK(std::abs(y - x) <= 9000 && std::abs(grid.inverse(y) - x) <= 3);
        previous = y;
      }
    }
  }
}

void fractionalMidi() {
  // Re-anchoring the map each block can round 5512.5 down, skipping a cycle.
  for (double phase : {0., -.125, .125})
    for (int cycles : {1, 4}) {
      const double bpm = cycles == 1 ? 96. : 120.;
      const et_midi_transport_point point{0, 0, 0, bpm, 4, 4};
      Amounts amounts = cycles == 1 ? Amounts{10, 0, 0} : Amounts{0, 0, 10};
      amounts.phase = static_cast<float>(phase * 100);
      const double shift = phase * cycles - std::floor(phase * cycles);
      const double length = 44100. * 60. / bpm / cycles;
      Tracker tracker;
      CHECK(tracker.prepare(44100));
      CHECK(tracker.setMidiTransportMap(&point, 1) == ET_OK);
      unsigned inputs = 0;
      for (int i = 0; i < 6; ++i) {
        const auto start = std::llround((i + shift) * length);
        while (inputs <= start) {
          CHECK(tracker.setMidiTransport({0, inputs / 44100., 1., 10., 3}) == ET_OK);
          for (int j = 0; j < 128; ++j)
            tracker.push(0.f, amounts);
          inputs += 128;
        }
        const auto mid = std::llround((i + shift + .5) * length);
        CHECK(tracker.forward(start) == start);
        CHECK(std::abs(tracker.forward(mid) - mid - std::llround(.1 * length)) <= 1);
      }
    }
}

void slowMidiSeek() {
  const et_midi_transport_point point{0, 0, 0, 60, 4, 4};
  Tracker tracker;
  CHECK(tracker.prepare(rate));
  CHECK(tracker.setMidiTransportMap(&point, 1) == ET_OK);
  CHECK(tracker.setMidiTransport({0, 0, .25, 10., 3}) == ET_OK);
  for (unsigned i = 0; i <= 2 * rate; ++i) {
    if (i == rate - 128)
      CHECK(tracker.setMidiTransport({128, 2., 1., 10., 3}) == ET_OK);
    tracker.push(0.f, {12.5f, 0, 0});
  }
  CHECK(tracker.forward(rate) == rate + 4500);
  CHECK(tracker.forward(3 * rate / 2) == 3 * rate / 2);
  CHECK(tracker.forward(5 * rate / 2) == 5 * rate / 2 + 6000);
  for (int x = rate - 128; x < 2 * int(rate); x += 12) {
    const auto y = tracker.forward(x);
    CHECK(y > tracker.forward(x - 12) && std::abs(tracker.inverse(y) - x) <= 1);
  }
}

struct Harness {
  const effetune::KernelDescriptor *descriptor;
  alignas(std::max_align_t) std::array<std::byte, 16384> bytes{};
  effetune::PluginKernel *kernel;
  Harness(const effetune::KernelDescriptor *d, float fs, unsigned channels, unsigned salt = 0)
      : descriptor(d) {
    CHECK(descriptor->objectSize <= bytes.size());
    kernel = descriptor->construct(bytes.data());
    CHECK(kernel);
    if (descriptor == et_kernel_descriptor_RhythmAnalyzerPlugin()) {
      const float params[] = {40.f, 240.f, 0.f, 0.f};
      CHECK(kernel->stageParameters(params, 4, descriptor->paramsHash) == ET_OK);
      kernel->applyPendingParameters();
    }
    kernel->setInstanceSalt(salt);
    kernel->prepare({fs, channels, 16384});
    CHECK(kernel->preparedSuccessfully());
    kernel->reset();
  }
  ~Harness() { descriptor->destroy(kernel); }
  void setSwing(const Amounts &amounts) {
    const float values[]{amounts.quarter, amounts.eighth, amounts.sixteenth, amounts.phase};
    CHECK(kernel->stageParameters(values, 4, descriptor->paramsHash) == ET_OK);
    kernel->applyPendingParameters();
  }
  void process(float *data, unsigned channels, unsigned frames,
               const effetune::ProcessInfo &info = {0.}) {
    effetune::allocation_guard::Scope guard;
    kernel->process(data, channels, frames, info);
  }
};

void midiTiming() {
  // A tempo change halfway through the first quarter note shortens its
  // first half. The second quarter is steady. No preceding acoustic pulse.
  const et_midi_transport_point points[] = {{0, 0, 0, 120, 4, 4}, {.25, .5, 0, 60, 4, 4}};
  constexpr unsigned start = 333;
  const auto run = [&](unsigned block, bool withMap) {
    Harness h(et_kernel_descriptor_SwingPlugin(), 48000.f, 1);
    h.setSwing({12.5f, 0, 0});
    CHECK(h.kernel->setMidiTransportMap(points, 2) == ET_OK);
    if (!withMap)
      CHECK(h.kernel->setMidiTransportMap(nullptr, 0) == ET_OK);
    Signal signal(start + 42000 + delay);
    for (auto offset : {6000, 18000, 30000})
      signal[start + offset] = 1.f;
    for (unsigned i = 0; i < signal.size();) {
      const auto count = std::min(block, static_cast<unsigned>(signal.size()) - i);
      const double seconds = i < start ? 0. : (i - start) * 2. / rate;
      const unsigned flags = seconds < 1.75 ? 3 : 0;
      effetune::allocation_guard::Scope guard;
      CHECK(h.kernel->setMidiTransport(i < start ? start - i : 0, seconds, 2., 1.75, flags) ==
            ET_OK);
      h.process(signal.data() + i, 1, count);
      i += count;
    }
    return signal;
  };
  const auto y = run(127, true);
  CHECK(y == run(16384, true));
  for (unsigned offset : {7500u, 18000u, 33000u})
    CHECK(y[start + delay + offset] > .5f);
  const auto dry = run(128, false);
  CHECK(dry[start + delay + 6000] == 1.f);

  // Seeking into a beat must preserve song phase. At half speed on the
  // 60 BPM section a quarter lasts two seconds, limiting the shift to 9000.
  Tracker tracker;
  CHECK(tracker.prepare(rate));
  CHECK(tracker.setMidiTransportMap(points, 2) == ET_OK);
  CHECK(tracker.setMidiTransport({0, .5, .5, 6., 3}) == ET_OK);
  for (unsigned i = 0; i <= 24000; ++i)
    tracker.push(0.f, {-12.5f, 0, 0});
  CHECK(tracker.forward(12000) == 12000);
  CHECK(tracker.forward(72000) == 63000);
  CHECK(tracker.inverse(63000) == 72000);

  // Seek and change speed halfway through an eighth. Its old midpoint
  // remains fixed. The next full cycle starts at PPQ 1.5 at the new speed.
  tracker.reset();
  CHECK(tracker.setMidiTransport({0, 0., 1., 6., 3}) == ET_OK);
  for (unsigned i = 0; i < 6000; ++i)
    tracker.push(0.f, {0, 12.5f, 0});
  CHECK(tracker.setMidiTransport({0, .9375, 2.5, 6., 3}) == ET_OK);
  for (unsigned i = 6000; i <= 12000; ++i)
    tracker.push(0.f, {0, 12.5f, 0});
  CHECK(tracker.forward(6000) == 7500);
  CHECK(tracker.forward(12000) == 12000);
  CHECK(tracker.forward(16800) == 18000);
  CHECK(tracker.setMidiTransport({0, 1.25, 2.5, 6., 0}) == ET_OK);
  for (unsigned i = 12001; i <= 21600; ++i)
    tracker.push(0.f, {0, 12.5f, 0});
  CHECK(tracker.forward(6000) == 7500);
  CHECK(tracker.forward(16800) == 16800);
  CHECK(!tracker.warped(21600));
}

void deadlines() {
  for (unsigned fs : {44100u, 48000u, 88200u, 96000u, 176400u, 192000u}) {
    Timing t(fs);
    CHECK(t.size == (fs % 44100 == 0 ? 2880 * (fs / 44100) : 3072 * (fs / 48000)));
    const unsigned half = t.size / 2;
    const auto read = std::ceil(.1875 * fs) + half + 15 * std::round(fs / 1000.) + 1.;
    const auto mapping = 3. * half + (.060 + 256. / 24000) * fs + 2.;
    for (unsigned salt = 0; salt < 256; ++salt) {
      CHECK(t.lead(salt) >= read && t.lead(salt) >= mapping);
      CHECK(t.lead(salt) + half + t.hop <= t.latency);
    }
    Harness h(et_kernel_descriptor_SwingPlugin(), static_cast<float>(fs), 16);
    CHECK(h.kernel->latencySamples() == fs * 28 / 100);
    h.setSwing({});
    Signal block(16384 * 16);
    for (unsigned i = 0; i < 16; ++i)
      block[i] = .25f;
    block[0] = std::numeric_limits<float>::quiet_NaN();
    block[1] = std::numeric_limits<float>::infinity();
    h.process(block.data(), 16, 1);
    for (unsigned j = 1; j <= t.latency; j += 16384) {
      std::fill(block.begin(), block.end(), 0.f);
      const unsigned count = std::min(16384u, t.latency + 1 - j);
      h.process(block.data(), 16, count);
      for (unsigned ch = 0; ch < 16; ++ch)
        for (unsigned k = 0; k < count; ++k)
          CHECK(block[ch * count + k] == (j + k == t.latency && ch >= 2 ? .25f : 0.f));
    }
    // A pending impulse must not leak through a channel change.
    block.front() = .5f;
    h.process(block.data(), 16, 1);
    std::fill(block.begin(), block.end(), 0.f);
    for (unsigned j = 0; j < 4; ++j) {
      h.process(block.data(), 2, 16384);
      CHECK(std::all_of(block.begin(), block.end(), [](float v) { return v == 0.f; }));
    }
    h.kernel->reset();
    block.front() = 1.f;
    h.process(block.data(), 1, 1);
    CHECK(block.front() == 0.f);
  }
}

// The parity fixture adds a quiet sawtooth under the drums to keep RD6
// tracking across otherwise silent gaps.
Signal swingBeat() {
  constexpr unsigned length = 3 * rate;
  std::vector<float> signal(length, 0.0f);
  std::uint32_t seed = 0x1234567u;
  auto noise = [&]() {
    seed = seed * 1664525u + 1013904223u;
    return seed / 2147483648.0 - 1.0;
  };
  auto add = [&](double start, double seconds, const auto &voice) {
    const auto first = static_cast<std::uint32_t>(std::llround(start * rate));
    const auto count = static_cast<std::uint32_t>(std::llround(seconds * rate));
    for (std::uint32_t i = 0u; i < count && first + i < length; ++i)
      signal[first + i] = static_cast<float>(signal[first + i] + voice(i / double(rate)));
  };
  for (std::uint32_t eighth = 0u; eighth * (rate / 4) < length; ++eighth) {
    const double start = eighth * .25;
    add(start, .04, [&](double t) { return .12 * noise() * std::exp(-t / .012); });
    if (eighth % 2u != 0u)
      continue;
    add(start, .3, [](double t) {
      return .7 * std::sin(6.283185307179586 * (50.0 * t + 1.8 * (1.0 - std::exp(-t / .03)))) *
             std::exp(-t / .12);
    });
    if ((eighth / 2u) % 2u != 0u)
      add(start, .2, [&](double t) { return .35 * noise() * std::exp(-t / .05); });
  }

  for (unsigned i = 0; i < length; ++i)
    signal[i] += static_cast<float>(.01 * ((i % 240) / 120. - 1.));
  signal.resize(length + delay + 9000 + 3072);
  return signal;
}

void compareForward(const Signal &input) {
  using Log = std::vector<BeatEvent>;
  Log analyzer, tracker;
  analyzer.reserve(64);
  tracker.reserve(64);
  auto record = [](void *context, const BeatEvent &e) {
    static_cast<Log *>(context)->push_back(e);
  };
  Harness h(et_kernel_descriptor_RhythmAnalyzerPlugin(), 48000.f, 1);
  effetune::plugins::analyzer::observeRhythm(*h.kernel, {&analyzer, record});
  Tracker t;
  CHECK(t.prepare(rate, {&tracker, record}));
  t.reset();
  Signal copy = input;
  for (unsigned i = 0; i < copy.size(); i += 128)
    h.process(copy.data() + i, 1, std::min(128u, static_cast<unsigned>(copy.size()) - i));
  for (float x : input)
    t.push(x, {10, 0, 0});
  CHECK(tracker.size() >= 5 && tracker.size() == analyzer.size());
  for (unsigned i = 0; i < tracker.size(); ++i) {
    const auto &a = analyzer[i], &b = tracker[i];
    CHECK(a.time == b.time && a.period == b.period && a.epoch == b.epoch && a.tick == b.tick &&
          a.index == b.index && a.shown == b.shown && a.confidence == b.confidence);
    CHECK(b.emitted <= a.emitted && a.emitted - b.emitted < 128. / rate);
    CHECK(std::abs(b.emitted * rate - std::round(b.emitted * rate)) < 1.e-9);
  }
}

void sharedTracking(const Signal &input, const Signal &expected) {
  Harness analyzer(et_kernel_descriptor_RhythmAnalyzerPlugin(), 48000.f, 1);
  Harness swing(et_kernel_descriptor_SwingPlugin(), 48000.f, 1);
  const Amounts amounts{12.5f, -12.5f, 12.5f};
  swing.setSwing(amounts);
  unsigned ticks = 0;
  Rd6Engine::Sink sink{&ticks, [](void *, const BeatEvent &) {}};
  sink.tick = [](void *context, std::uint64_t, const float *, const float *, const auto &) {
    ++*static_cast<unsigned *>(context);
  };
  Tracker probe;
  CHECK(probe.prepare(rate, sink));
  Signal signal = input;
  const auto n = static_cast<unsigned>(signal.size());
  for (unsigned i = 0; i < n;) {
    const auto count = std::min(n - i, 8192u);
    // Different producer and consumer splits must preserve exact event times.
    for (unsigned j = 0; j < count; j += 257)
      analyzer.process(signal.data() + i + j, 1, std::min(257u, count - j),
                       {(i + j) / double(rate)});
    const auto *view = analyzer.kernel->rhythmAnalysisView();
    CHECK(view);
    for (unsigned j = 0; j < count; j += 3000) {
      const auto frames = std::min(3000u, count - j);
      const double time = (i + j) / double(rate);
      swing.process(signal.data() + i + j, 1, frames, {time, nullptr, nullptr, view});
      probe.beginBlock(view, time, frames, 1);
      for (unsigned k = 0; k < frames; ++k)
        probe.push(input[i + j + k], amounts);
      probe.endBlock();
    }
    i += count;
  }
  CHECK(signal == expected && ticks == 0);
  // A stale block forces a clean local restart. MIDI bypasses local inference.
  probe.beginBlock(analyzer.kernel->rhythmAnalysisView(), n / double(rate), 4096, 1);
  for (int i = 0; i < 4096; ++i)
    probe.push(.1f, amounts);
  probe.endBlock();
  CHECK(ticks > 0);
  const unsigned before = ticks;
  const et_midi_transport_point point{0, 0, 0, 120, 4, 4};
  CHECK(probe.setMidiTransportMap(&point, 1) == ET_OK);
  CHECK(probe.setMidiTransport({0, 0., 1., 6., 3}) == ET_OK);
  // Supply an eligible view at the same time. MIDI must set the first
  // midpoint even though the acoustic tracker has not locked on this block.
  analyzer.process(signal.data(), 1, 4096, {(n + 4096) / double(rate)});
  probe.beginBlock(analyzer.kernel->rhythmAnalysisView(), (n + 4096) / double(rate), 4096, 1);
  for (int i = 0; i < 4096; ++i)
    probe.push(.1f, amounts);
  probe.endBlock();
  CHECK(probe.forward(n + 4096 + 12000) == n + 4096 + 15000);
  for (int i = 0; i < 4096; ++i)
    probe.push(.1f, amounts);
  CHECK(ticks == before);
  std::printf("local RD6 ticks: shared 0, fallback %u, MIDI 0\n", ticks);
  analyzer.kernel->reset();
  CHECK(!analyzer.kernel->rhythmAnalysisView());
  for (float click : {0.f, 1.f}) {
    const float params[]{click ? 40.f : 60.f, 240.f, click, 0.f};
    CHECK(analyzer.kernel->stageParameters(params, 4, analyzer.descriptor->paramsHash) == ET_OK);
    analyzer.kernel->applyPendingParameters();
    analyzer.process(signal.data(), 1, 128);
    CHECK(!analyzer.kernel->rhythmAnalysisView());
  }
}

void tracking() {
  const auto input = swingBeat();
  compareForward(input);
  auto run = [&](unsigned chunk, unsigned salt, const Amounts &amounts) {
    Harness h(et_kernel_descriptor_SwingPlugin(), 48000.f, 1, salt);
    h.setSwing(amounts);
    Signal signal = input;
    const auto n = static_cast<unsigned>(signal.size());
    for (unsigned i = 0; i < n;) {
      auto count = std::min(n - i, chunk ? chunk : (i * 173u) % 16384 + 1);
      h.process(signal.data() + i, 1, count);
      i += count;
    }
    return signal;
  };
  const auto dry = run(128, 0, {});
  CHECK(std::equal(dry.begin() + delay, dry.end(), input.begin()));
  const auto eighth = run(128, 0, {0, 12.5f, 0});
  const auto sixteenth = run(128, 0, {0, 0, 12.5f});
  CHECK(eighth != dry && sixteenth != dry && eighth != sixteenth);
  const auto compound = run(128, 0, {12.5f, -12.5f, 12.5f});
  CHECK(run(0, 2, {12.5f, -12.5f, 12.5f}) == compound);
  sharedTracking(input, compound);
  for (float amount : {-10.f, 10.f}) {
    const auto y = run(128, 0, {amount, 0, 0});
    CHECK(run(16384, 1, {amount, 0, 0}) == y);
    CHECK(run(0, 2, {amount, 0, 0}) == y);
    // Match the high-frequency attack at the last offbeat across the
    // entire displacement range, excluding the low-frequency kick tail.
    constexpr int p = 132000;
    double best = 0.;
    int offset = 0;
    for (int d = -3200; d <= 3200; ++d) {
      double corr = 0.;
      for (int j = 1; j < 192; ++j) {
        const int k = p + static_cast<int>(delay) + d + j;
        corr += (y[k] - y[k - 1]) * (input[p + j] - input[p + j - 1]);
      }
      if (corr > best) {
        best = corr;
        offset = d;
      }
    }
    std::printf("RD6 %.1f offbeat %.4f ms\n", amount, offset / 48.);
    CHECK(std::abs(offset - 240. * amount) <= 48.);
  }
}
} // namespace
int main() {
  gridContract();
  unitChanges();
  shiftedGrid();
  compoundGrid();
  fractionalMidi();
  slowMidiSeek();
  midiTiming();
  deadlines();
  tracking();
  for (int amount : {-10, 10}) {
    for (int cycles : {1, 2, 4})
      attacks(amount, false, cycles);
    attacks(amount, true);
    glide(amount);
    chords(amount);
  }
  for (bool loss : {false, true})
    for (bool decay : {false, true})
      rejoin(loss, decay);
  shortBeatRejoin();
  offCenterRejoin();
}
