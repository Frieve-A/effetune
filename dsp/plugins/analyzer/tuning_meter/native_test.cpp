#include "allocation_guard.h"
#include "effetune/kernel.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <vector>

extern "C" const effetune::KernelDescriptor *et_kernel_descriptor_TuningMeterPlugin() noexcept;
namespace {
constexpr double kPi = 3.14159265358979323846;
constexpr std::uint32_t kPayload = 436u, kFrame = 452u;
int failures = 0;
void check(bool ok, const char *text, int line) {
  if (!ok) {
    std::fprintf(stderr, "tuning_meter:%d %s\n", line, text);
    ++failures;
  }
}
#define CHECK(x) check(static_cast<bool>(x), #x, __LINE__)
std::uint32_t u32(const std::uint8_t *p) {
  return p[0] | (std::uint32_t(p[1]) << 8u) | (std::uint32_t(p[2]) << 16u) |
         (std::uint32_t(p[3]) << 24u);
}
float f32(const std::uint8_t *p) {
  auto bits = u32(p);
  float value;
  std::memcpy(&value, &bits, 4);
  return value;
}
struct Frame {
  float time, a4, cents, confidence;
  std::uint32_t index, generation;
  bool valid;
  std::array<float, 100> density;
  bool operator==(const Frame &) const = default;
};
enum Signal { Chords, Noise, Silence, Cancel };
struct Harness {
  alignas(std::max_align_t) std::array<std::byte, 8192> storage{};
  const effetune::KernelDescriptor *descriptor = et_kernel_descriptor_TuningMeterPlugin();
  effetune::PluginKernel *kernel;
  std::vector<std::uint8_t> ring_bytes = std::vector<std::uint8_t>(65536),
                            bytes = std::vector<std::uint8_t>(65536);
  effetune::TelemetryRing ring;
  std::uint32_t sequence = 0;
  std::uint64_t position = 0;
  std::uint32_t random = 12345u;
  float rate;
  explicit Harness(float sample_rate, float reference = 440, float averaging = 10)
      : rate(sample_rate) {
    CHECK(descriptor->objectSize <= storage.size());
    CHECK(descriptor->paramsFloatCount == 2u);
    kernel = descriptor->construct(storage.data());
    kernel->prepare({rate, 4u, 1024u});
    CHECK(kernel->preparedSuccessfully());
    parameters(reference, averaging);
    ring.adopt(ring_bytes.data(), static_cast<std::uint32_t>(ring_bytes.size()));
  }
  ~Harness() { descriptor->destroy(kernel); }
  void parameters(float reference, float averaging) {
    const std::array params = {reference, averaging};
    CHECK(kernel->stageParameters(params.data(), 2u, descriptor->paramsHash) == ET_OK);
    kernel->applyPendingParameters();
  }
  void take(std::vector<Frame> &frames) {
    effetune::TelemetryWriter writer(ring, 207u, sequence);
    {
      const effetune::allocation_guard::Scope guard;
      kernel->writeTelemetry(writer);
    }
    std::uint32_t dropped = 0;
    const auto size = ring.read(bytes.data(), static_cast<std::uint32_t>(bytes.size()), &dropped);
    CHECK(dropped == 0u && size % kFrame == 0u);
    for (auto offset = 0u; offset < size; offset += kFrame) {
      const auto *h = bytes.data() + offset;
      const auto *p = h + 16;
      CHECK(h[0] == 39u && h[2] == 1u && (h[12] | (h[13] << 8)) == kPayload && p[34] == 100u);
      Frame frame{f32(p + 4),  f32(p + 20), f32(p + 24),        f32(p + 28),
                  u32(p + 12), u32(p + 16), (p[32] & 1u) != 0u, {}};
      for (auto bin = 0u; bin < 100u; ++bin)
        frame.density[bin] = f32(p + 36 + 4 * bin);
      frames.push_back(frame);
    }
  }
  std::vector<Frame> run(Signal signal, double a4, double seconds,
                         const std::vector<std::uint32_t> &blocks = {97u, 113u, 89u},
                         std::uint32_t channels = 2u) {
    static constexpr int chords[4][3] = {{57, 60, 64}, {53, 57, 60}, {55, 59, 62}, {48, 52, 55}};
    std::vector<Frame> frames;
    std::uint32_t done = 0u, block = 0u;
    const auto count = static_cast<std::uint32_t>(rate * seconds);
    while (done < count) {
      const auto size = std::min(blocks[block++ % blocks.size()], count - done);
      std::vector<float> audio(static_cast<std::size_t>(channels) * size);
      for (auto i = 0u; i < size; ++i) {
        const double time = static_cast<double>(position + i) / rate;
        random ^= random << 13u;
        random ^= random >> 17u;
        random ^= random << 5u;
        double value = (static_cast<double>(random) / 2147483648.0 - 1.0) * .1;
        if (signal == Chords || signal == Cancel) {
          value *= .1;
          for (const int note : chords[static_cast<int>(time * 2.0) % 4])
            for (int harmonic = 1; harmonic <= 5; ++harmonic)
              value += .05 / harmonic *
                       std::sin(2.0 * kPi * a4 * std::exp2((note - 69) / 12.0) * harmonic * time);
        }
        if (signal == Silence)
          value = 0.0;
        for (auto channel = 0u; channel < channels; ++channel)
          audio[channel * size + i] =
              static_cast<float>(signal == Cancel && channel == 1u ? -value : value);
      }
      const auto original = audio;
      {
        const effetune::allocation_guard::Scope guard;
        kernel->process(audio.data(), channels, size, {static_cast<double>(position) / rate});
      }
      CHECK(std::memcmp(audio.data(), original.data(), audio.size() * sizeof(float)) == 0);
      position += size;
      done += size;
      take(frames);
    }
    return frames;
  }
};
void accuracy() {
  for (const float rate : {8000.0F, 44100.0F, 48000.0F, 96000.0F, 192000.0F, 384000.0F, 768000.0F})
    for (const double a4 : {432.0, 440.0, 442.0, 446.0}) {
      if (rate > 96000.0F && a4 != 442.0)
        continue;
      Harness h(rate);
      const auto frames = h.run(Chords, a4, 3.0);
      const auto &last = frames.back();
      CHECK(last.valid && last.confidence > .5F);
      const double error = 1200.0 * std::log2(last.a4 / a4);
      if (std::abs(error) > 1.5)
        std::fprintf(stderr, "rate %.0f A4 %.1f error %.2f cents\n", rate, a4, error);
      CHECK(std::abs(error) <= 1.5);
      CHECK(std::abs(last.cents - 1200.0 * std::log2(last.a4 / 440.0)) < .01);
      CHECK(*std::max_element(last.density.begin(), last.density.end()) == 1.0F);
    }
}
void folding() {
  Harness h(48000, 415);
  const auto frames = h.run(Chords, 415.0, 3.0);
  CHECK(std::abs(frames.back().cents) < 1.5F && std::abs(frames.back().a4 - 415.0F) < .4F);
  h.parameters(440, 10);
  // The reference only moves the reported range; the accumulated distribution stays.
  const auto moved = h.run(Silence, 0, .2);
  CHECK(std::abs(moved.back().a4 - 439.67F) < .4F);
  CHECK(moved.back().generation == frames.back().generation);
}
void uncertain() {
  Harness noise(48000);
  for (const auto &frame : noise.run(Noise, 0, 12.0))
    CHECK(frame.confidence < .15F);
  Harness silence(48000);
  for (const auto &frame : silence.run(Silence, 0, 1.0))
    CHECK(!frame.valid && frame.a4 == 0.0F && frame.density[0] == 0.0F);
  Harness cancel(48000);
  CHECK(!cancel.run(Cancel, 442, 1.0).back().valid);
}
void holdAndFollow() {
  Harness h(48000, 440, 2);
  const auto before = h.run(Chords, 442, 3.0).back();
  // One window of the tail is still measured before the reading is held.
  const auto held = h.run(Silence, 0, 5.0);
  CHECK(held.back().valid && std::abs(held.back().a4 - before.a4) < .3F);
  CHECK(held.back().density == held[held.size() - 20u].density);
  CHECK(std::abs(h.run(Chords, 435, 8.0).back().a4 - 435.0F) < .5F);
}
void blocksAndLifetime() {
  Harness a(48000), b(48000);
  const auto first = a.run(Chords, 442, 1.5);
  const auto second = b.run(Chords, 442, 1.5, {1u, 16u, 1024u});
  CHECK(first.size() == second.size());
  for (std::size_t i = 0; i < std::min(first.size(), second.size()); ++i) {
    auto expected = first[i];
    // Block start times are rounded separately.
    CHECK(std::abs(expected.time - second[i].time) < 1e-5F);
    expected.time = second[i].time;
    CHECK(expected == second[i]);
  }
  const auto generation = first.back().generation;
  a.kernel->reset();
  const auto reset = a.run(Silence, 0, .5);
  CHECK(reset.back().generation == generation + 1u && !reset.back().valid);
  CHECK(a.run(Chords, 442, .5, {128u}, 1u).back().generation == generation + 2u);
  a.kernel->prepare({96000.0F, 4u, 1024u});
  CHECK(a.kernel->preparedSuccessfully());
  std::vector<float> bad(256, NAN);
  a.kernel->process(bad.data(), 2u, 128u, {0});
  a.rate = 96000.0F;
  CHECK(std::abs(a.run(Chords, 442, 2.0, {128u}, 4u).back().a4 - 442.0F) < .4F);
}
} // namespace
int main() {
  accuracy();
  folding();
  uncertain();
  holdAndFollow();
  blocksAndLifetime();
  if (failures)
    std::fprintf(stderr, "%d tuning meter checks failed\n", failures);
  return failures ? 1 : 0;
}
