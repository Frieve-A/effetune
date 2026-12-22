#pragma once
#include "chord_confirmation.h"
#include "chord_refinement.h"
#include "global_key.h"
#include "local_key.h"
#include "matrix_rows.h"
namespace effetune::plugins::analyzer {
class ChordKeyHead final {
  // D5 tracks physical AC level. Rapid gain changes rebase all running references.
  struct Dynamics {
    double previous{}, fast{}, body{}, slow{}, peak{}, local = 1.2, decay{};
    int age = 0;
    static double limit(double x, double n) noexcept { return std::clamp(x, -n, n); }
    std::array<float, 8> push(double rms) noexcept {
      const double db = 20. * std::log10(std::max(1e-8, rms));
      if (!age) {
        if (rms <= 1e-7)
          return {};
        previous = fast = body = slow = peak = db;
      }
      const double drift = db - previous;
      const double rebase = std::copysign(std::max(0., std::abs(drift) - 6.), drift);
      fast += rebase;
      body += rebase;
      slow += rebase;
      peak += rebase;
      previous = db;
      if (age < 5000)
        ++age;
      fast += .16 * (db - fast);
      body += (1. / std::min(86, age + 4)) * (db - body);
      slow += (1. / std::min(770, age + 7)) * limit(db - slow, 14.);
      slow = body - limit(body - slow, 12.);
      peak = std::min(std::max(db, peak - .140099), body + 14.);
      const double attack = limit(db - fast, 9.);
      const double level = limit(fast - body, 14.);
      const double gap = limit(body - slow, 15.);
      local += .035 * (std::abs(attack) - local);
      decay += .06 * (std::max(-attack, 0.) - decay);
      return {float(limit(drift, 6.) / 3.),
              float(attack / 4.),
              float((local - 1.2) / 2.),
              float((decay - .6) / 1.5),
              float(level / 6.),
              float(gap / 6.),
              float((limit(db - peak, 15.) + 3.) / 5.),
              float(std::max(-gap - level, 0.) / 10.)};
    }
  };

public:
  using Planes = std::array<std::uint8_t, 88u * 4u>;
  using ChordScores = std::array<float, 457>;
  using KeyScores = std::array<float, 25>;
  using Result = std::array<std::uint8_t, 8>;
  void reset() noexcept {
    echo_ = {};
    local_ = {};
    evidence_ = {};
    movement_ = 0.F;
    dynamics_ = {};
    memory_ = {};
    sequence_ = {};
    density_ = 0.3F;
    upper_.fill(0.0F);
    style_ = 0.0F;
    hidden_.fill(0.0F);
    keys_ = {};
    global_ = {};
    refinement_ = {};
    rows_ = 0u;
    result_.fill(255u);
    confirmed_probability_ = 0.0F;
  }
  template <class Network>
  void fold(const Network &network, const std::array<float, 88> &levels) noexcept {
    Planes planes;
    for (auto p = 0u; p < 88u; ++p) {
      planes[p * 4u] = quantize(network.probability(p, 1u) * 255.0F, 0, 255);
      planes[p * 4u + 1u] = quantize(network.probability(p, 3u) * 255.0F, 0, 255);
      planes[p * 4u + 2u] = quantize(network.onset(p) * 255.0F, 0, 255);
      planes[p * 4u + 3u] = quantize(levels[p], -128, 127);
    }
    foldPlanes(planes);
  }

private:
  static float noteProbability(const Planes &planes, int pitch, int slot) noexcept {
    const auto *a = planes.data() + 4 * pitch;
    const auto value = [&](int index) {
      return index >= 0 && index < 88 ? planes[4 * index + slot] / 255.F : 0.F;
    };
    const int group = pitch < 27 ? 0 : (pitch < 51 ? 1 : 2);
    const auto *w = chord_key_weights::adjust.data() + 8 * (2 * group + slot);
    const float p = a[slot] / 255.F;
    const float delta = w[0] + (2.F * p - 1.F) * w[1] + value(pitch + 12) * w[2] +
                        value(pitch - 12) * w[3] + value(pitch + 19) * w[4] +
                        value(pitch - 19) * w[5] +
                        std::max(value(pitch + 1), value(pitch - 1)) * w[6] + a[2] / 255.F * w[7];
    return p + p * (1.F - p) * std::clamp(delta, -.95F, .95F);
  }

public:
  void foldPlanes(const Planes &planes) noexcept {
    planes_ = planes;
    folded_.fill(0.0F);
    observed_.fill(0.F);
    constexpr std::array<unsigned, 4> bands = {0u, 3u, 5u, 9u};
    for (auto pc = 0u; pc < 12u; ++pc)
      for (auto band = 0u; band < 3u; ++band) {
        auto *out = folded_.data() + pc * 18u + band * 6u;
        for (auto slot = bands[band]; slot < bands[band + 1u]; ++slot) {
          const auto pitch = static_cast<int>(12u + slot * 12u + pc) - 21;
          if (pitch < 0 || pitch >= 88)
            continue;
          const auto *in = planes.data() + static_cast<unsigned>(pitch) * 4u;
          const auto p2 = noteProbability(planes, pitch, 0), p8 = noteProbability(planes, pitch, 1),
                     onset = in[2] / 255.0F;
          const auto db = in[3] < 128u ? static_cast<int>(in[3]) : static_cast<int>(in[3]) - 256;
          const auto raw = (static_cast<float>(db) + 100.0F) / 100.0F;
          const auto level = raw < 0.0F ? 0.0F : raw > 1.2F ? 1.2F : raw;
          auto *base = observed_.data() + pc * 6 + band * 2;
          base[0] = std::max(base[0], in[0] / 255.F);
          base[1] = std::max(base[1], in[1] / 255.F);
          out[0] = out[0] > p2 ? out[0] : p2;
          out[1] += p2;
          out[2] = out[2] > p8 ? out[2] : p8;
          out[3] += p8;
          out[4] = out[4] > onset ? out[4] : onset;
          out[5] = out[5] > level ? out[5] : level;
        }
      }

    // Calibrated registers feed Atlas. Keep the original peaks for Orbit.
    compressed_.fill(0.F);
    for (unsigned pc = 0; pc < 12; ++pc)
      harmnet_detail::accumulateRows<18, 12>(compressed_.data() + pc * 12,
                                             chord_key_weights::encoder.data(),
                                             folded_.data() + pc * 18);
    std::copy_n(compressed_.data(), 144, compressed_.data() + 144);
  }
  void recurrent(unsigned begin, unsigned end) noexcept {
    using namespace chord_key_weights;
    // The previous hidden state remains immutable until the complete row is committed.
    for (auto pc = begin; pc < end; ++pc) {
      auto &gh = hidden_gates_[pc];
      gh = kGruBiasHhL0;
      harmnet_detail::accumulateRows<64, 192>(gh.data(), kGruWeightHhL0.data(),
                                              hidden_.data() + pc * 64u);
    }
  }
  void decode(double rms) noexcept {
    const auto dynamics = dynamics_.push(rms);
    std::array<float, 76> offset{};
    harmnet_detail::accumulateRows<8, 76>(offset.data(), chord_key_weights::projection.data(),
                                          dynamics.data());
    for (unsigned pc = 0; pc < 12; ++pc) {
      const auto &gh = hidden_gates_[pc];
      auto x = chord_key_weights::kConvBias;
      for (int i = 0; i < 64; i++)
        x[i] += offset[i];
      harmnet_detail::accumulateRows<144, 64>(x.data(), chord_key_weights::kConvWeight.data(),
                                              compressed_.data() + pc * 12);
      for (auto &v : x)
        v = v > 0.0F ? v : 0.0F;
      auto gi = chord_key_weights::kGruBiasIhL0;
      auto *h = hidden_.data() + pc * 64u;
      harmnet_detail::accumulateRows<64, 192>(gi.data(), chord_key_weights::kGruWeightIhL0.data(),
                                              x.data());
      for (auto i = 0u; i < 64u; ++i) {
        const auto r = sigmoid(gi[i] + gh[i]);
        const auto z = sigmoid(gi[64u + i] + gh[64u + i]);
        const auto n = std::tanh(gi[128u + i] + r * gh[128u + i]);
        h[i] = (1.0F - z) * n + z * h[i];
      }
      auto out = chord_key_weights::kHeadBias;
      for (int i = 0; i < 12; i++)
        out[i] += offset[64 + i];
      harmnet_detail::accumulateRows<64, 12>(out.data(), chord_key_weights::kHeadWeight.data(), h);
      std::copy_n(out.data(), 11u, chord_.data() + pc * 11u);
      bass_[pc] = out[11];
      auto mod = chord_key_weights::kJazzBias;
      harmnet_detail::accumulateRows<64, 12>(mod.data(), chord_key_weights::kJazzWeight.data(), h);
      std::copy_n(mod.data(), 11u, correction_.data() + pc * 11u);
      for (auto mode = 0u; mode < 2u; ++mode)
        key_[mode * 12u + pc] = dot(h, chord_key_weights::kKheadWeight.data() + mode * 64u,
                                    chord_key_weights::kKheadBias[mode]);
    }
    relate();
    score();
    confirm();
  }

private:
  void relate() noexcept {
    constexpr unsigned width = 8u, inputs = 96u;
    std::array<float, width * 24> compressed{};
    for (unsigned pc = 0; pc < 12; ++pc) {
      auto *p = compressed.data() + width * pc;
      harmnet_detail::accumulateRows<64, width>(p, chord_key_weights::latent.data(),
                                                hidden_.data() + 64 * pc);
      for (unsigned j = 0; j < width; ++j)
        p[j] = std::clamp(p[j], -1.F, 1.F);
    }
    std::copy_n(compressed.data(), width * 12, compressed.data() + width * 12);
    for (unsigned r = 0; r < 12; ++r) {
      const float *a = compressed.data() + r * width;
      std::array<float, 16> y{};
      harmnet_detail::accumulateRows<inputs, 16>(y.data(), chord_key_weights::readout.data(), a);
      for (unsigned q = 0; q < 11; ++q)
        chord_[r * 11 + q] = chord_[r * 11 + q] + y[q] + y[14] + ((q >= 4 && q <= 8) ? y[15] : 0.F);
      bass_[r] += y[11];
      key_[r] += y[12];
      key_[12 + r] += y[13];
    }
  }

  void score() noexcept {
    using namespace chord_key_weights;
    std::array<float, 64> mean{};
    for (auto pc = 0u; pc < 12u; ++pc)
      for (auto i = 0u; i < 64u; ++i)
        mean[i] += hidden_[pc * 64u + i];
    for (auto &v : mean)
      v /= 12.0F;
    chord_[132] =
        dot(mean.data(), chord_key_weights::kNheadWeight.data(), chord_key_weights::kNheadBias[0]);
    bass_[12] = dot(mean.data(), chord_key_weights::kNheadWeight.data() + 64u,
                    chord_key_weights::kNheadBias[1]);
    key_[24] = dot(mean.data(), chord_key_weights::kNheadWeight.data() + 128u,
                   chord_key_weights::kNheadBias[2]);
    const auto top = argmax(chord_.data(), 133);
    const auto quality = top % 11u;
    const auto seventh = top < 132u && quality >= 4u && quality <= 8u;
    const auto mass = [&](bool vote, float best) {
      // Follow the original winning chord when the runner-ups are far behind.
      constexpr float width = 3.F;
      float total = 0, rich = 0;
      for (unsigned j = 0; j < 133; ++j) {
        const float q = 1 + (chord_[j] - best) / width;
        if (q <= 0.F)
          continue;
        const unsigned k = j % 11;
        const float weight = q * q;
        const float prior = vote ? (k == 6                         ? 2.F
                                    : (k == 2 || k == 7 || k == 8) ? 10.F
                                                                   : 0.F)
                                 : float(k >= 4 && k <= 8);
        total += weight;
        rich += weight * prior;
      }
      return rich / total;
    };
    const float seventhMass = mass(false, chord_[top]);
    constexpr float ratio = .5F;
    density_ += ((ratio * seventhMass + (1.F - ratio) * float(seventh)) - density_) / 1600.F;

    const auto delta = std::clamp(6.0F * (density_ - 0.3F), -0.7F, 0.7F);
    for (auto r = 0u; r < 12u; ++r)
      for (auto q = 4u; q <= 8u; ++q)
        chord_[r * 11u + q] += delta;
    // Recent dominant and diminished evidence controls the specialist.
    const auto id = argmax(chord_.data(), 133);
    const auto kind = id % 11;
    const auto vote = kind == 6 ? 2.0F : (kind == 2 || kind == 7 || kind == 8) ? 10.0F : 0.0F;
    style_ += ((ratio * mass(true, chord_[id]) + (1.F - ratio) * vote) - style_) /
              std::min(float(rows_) + 40.F, 500.0F);
    const auto mix = std::clamp((style_ - 0.2F) * 2.0F, 0.0F, 1.0F) * 0.6F;
    updateEvidence(upper_);
    constexpr unsigned third[11] = {4, 3, 3, 4, 4, 3, 4, 3, 3, 2, 5};
    constexpr unsigned fifth[11] = {7, 7, 6, 8, 7, 7, 7, 6, 6, 7, 7};
    constexpr unsigned seven[5] = {11, 10, 10, 9, 10};
    for (auto r = 0u; r < 12u; ++r)
      for (auto q = 0u; q < 11u; ++q) {
        const auto j = r * 11 + q;
        const auto upper_support = .35F * (upper_[r] + upper_[(r + fifth[q]) % 12] - 1.0F) +
                                   .45F * (upper_[(r + third[q]) % 12] - .5F);
        chord_[j] += mix * correction_[j] + upper_support;
        if (q >= 4 && q <= 8)
          chord_[j] += 1.45F * upper_[(r + seven[q - 4]) % 12] - .95F;
      }
    for (auto &b : bass_)
      b *= .75F;
    logSoftmax(chord_);
    logSoftmax(bass_);
    logSoftmax(key_);
    reassess();
    echo_.push(planes_.data(), chord_.data());
    for (auto root = 0u; root < 12u; ++root)
      for (auto v = 0u; v < 38u; ++v)
        joint_[root * 38u + v] =
            chord_[root * 11u + kVocabulary[v][0]] + bass_[(root + kVocabulary[v][1]) % 12u];
    joint_[456] = chord_[132] + bass_[12];
  }
  float updateEvidence(std::array<float, 12> &history) noexcept {
    float change = 0.F;
    for (unsigned r = 0; r < 12; ++r) {
      const float x = std::max(folded_[18 * r + 6], folded_[18 * r + 12]);
      auto &last = history[r];
      if (x > last) {
        change += x - last;
        last = x;
      } else
        last += (x - last) * .1F;
    }
    return change;
  }
  void confirm() noexcept {
    using namespace chord_key_weights;
    for (unsigned r = 0; r < 12; ++r)
      for (unsigned band = 0; band < 3; ++band) {
        folded_[r * 18 + 6 * band] = observed_[r * 6 + 2 * band];
        folded_[r * 18 + 6 * band + 2] = observed_[r * 6 + 2 * band + 1];
      }
    movement_ = .88F * movement_ + updateEvidence(evidence_);
    float strength = 0.F;
    for (float v : evidence_)
      strength += v;
    const bool stable = movement_ < .6F && strength > 1.2F;
    const auto raw = sequence_.decode(chord_.data(), bass_.data(), stable, movement_,
                                      evidence_.data(), folded_.data());
    const auto confirmed = sequence_.present(raw, chord_.data(), bass_.data(), stable, movement_);
    encode(raw, result_.data());
    encode(confirmed, result_.data() + 3);
    // Track keys from the original chord stream, independently of the display refinement.
    keys_.push(key_, rows_);
    result_[6] = keys_.current;
    result_[7] = global_.push(key_, bass_.data(), planes_.data(), rows_);
    result_[6] =
        static_cast<std::uint8_t>(local_.push(planes_.data(), key_.data(), result_.data()));
    refinement_.apply(result_.data(), chord_.data(), bass_.data(), planes_.data());

    // Store the two factors instead of all 457 pairs. Report the selected inversion's probability.
    history_[rows_ % kProbabilityHistory] = {chord_, bass_};
    const auto steps = rows_ < kProbabilityHistory - 1u ? rows_ : kProbabilityHistory - 1u;
    const auto &past = history_[(rows_ - steps) % kProbabilityHistory];
    const auto chord = result_[3] < 12 ? 11u * result_[3] + result_[4] : 132u;
    const auto bass = result_[3] < 12 ? result_[5] : 12u;
    confirmed_probability_ = std::exp(past.chord[chord] + past.bass[bass]);
    ++rows_;
  }

public:
  std::uint8_t baseKey() const noexcept { return keys_.current; }
  const Planes &planes() const noexcept { return planes_; }
  const ChordScores &jointScores() const noexcept { return joint_; }
  const KeyScores &keyScores() const noexcept { return key_; }
  const Result &result() const noexcept { return result_; }
  float confirmedProbability() const noexcept { return confirmed_probability_; }

private:
  std::array<std::array<float, 4>, 12> memory_{};
  harmony::Orbit sequence_{};
  harmony::Echo echo_{};
  harmony::LocalKey local_{};
  std::array<std::array<float, 192>, 12> hidden_gates_{};
  std::array<float, 288> compressed_{};
  Dynamics dynamics_{};
  std::array<float, 72> observed_{};
  std::array<float, 12> evidence_{};
  float movement_ = 0.F;
  void reassess() noexcept {
    std::array<float, 288> features;
    for (unsigned r = 0; r < 12; ++r) {
      const float *a = chord_.data() + 11 * r;
      const auto clamp = [](float x) { return std::clamp(x, 0.F, 1.F); };
      const float maj = clamp(1.F + .1F * std::max({a[0], a[3], a[4], a[6]}));
      const float min = clamp(1.F + .1F * std::max({a[1], a[2], a[5], a[7], a[8]}));
      const float bass = clamp(1.F + .16F * bass_[r]);
      const float root = clamp(1.F + .13F * (*std::max_element(a, a + 11)));
      auto &m = memory_[r];
      m[0] = .08F * root + .92F * m[0];
      m[1] = .08F * bass + .92F * m[1];
      m[2] = .015F * upper_[r] + .985F * m[2];
      m[3] = .009F * root + .991F * m[3];
      const std::array<float, 12> row = {upper_[r],
                                         folded_[18 * r],
                                         folded_[18 * r + 6],
                                         maj,
                                         min,
                                         bass,
                                         root,
                                         m[0],
                                         m[1],
                                         m[2],
                                         m[3],
                                         std::min(.8F, style_)};
      std::copy(row.begin(), row.end(), features.data() + 12 * r);
    }
    std::copy_n(features.data(), 144, features.data() + 144);
    for (unsigned r = 0; r < 12; ++r) {
      auto h = chord_key_weights::kContextB1;
      harmnet_detail::accumulateRows<144, 8>(h.data(), chord_key_weights::kContextW1.data(),
                                             features.data() + 12 * r);
      for (auto &x : h)
        if (x < 0)
          x = 0;
      auto z = chord_key_weights::kContextB2;
      harmnet_detail::accumulateRows<8, 12>(z.data(), chord_key_weights::kContextW2.data(),
                                            h.data());
      constexpr float sign[11] = {1, -1, -1, 1, 1, -1, 1, -1, -1, 0, 0};
      const float guide = .8F * (upper_[(r + 4) % 12] - upper_[(r + 3) % 12]);
      for (unsigned q = 0; q < 11; ++q)
        chord_[11 * r + q] += std::clamp(z[q + 1] + .6F * z[0], -3.F, 3.F) + sign[q] * guide;
      {
        const float seventh = .25F * (upper_[(r + 11) % 12] - upper_[(r + 10) % 12]);
        chord_[11 * r + 4] += seventh;
        chord_[11 * r + 6] -= seventh;
      }
    }
    chord_[132] -= 1.F;
    logSoftmax(chord_);
  }

  static std::uint8_t quantize(float value, int low, int high) noexcept {
    const auto rounded = std::nearbyint(value);
    const auto bounded = rounded < low ? low : rounded > high ? high : static_cast<int>(rounded);
    return static_cast<std::uint8_t>(bounded);
  }
  static float sigmoid(float x) noexcept { return 1.0F / (1.0F + std::exp(-x)); }
  static float dot(const float *x, const float *w, float bias) noexcept {
    for (auto i = 0u; i < 64u; ++i)
      bias += x[i] * w[i];
    return bias;
  }
  template <class T> static unsigned argmax(const T *values, unsigned count) noexcept {
    auto best = 0u;
    for (auto j = 1u; j < count; ++j)
      if (values[j] > values[best])
        best = j;
    return best;
  }
  template <std::size_t N> static void logSoftmax(std::array<float, N> &values) noexcept {
    const auto maximum = values[argmax(values.data(), static_cast<unsigned>(N))];
    auto sum = 0.0F;
    for (auto v : values)
      sum += std::exp(v - maximum);
    const auto logsum = std::log(sum);
    for (auto &v : values)
      v = v - maximum - logsum;
  }
  static void encode(unsigned index, std::uint8_t *out) noexcept {
    if (index == 456u) {
      std::fill_n(out, 3u, std::uint8_t{255u});
      return;
    }
    const auto root = index / 38u;
    const auto &entry = chord_key_weights::kVocabulary[index % 38u];
    out[0] = static_cast<std::uint8_t>(root);
    out[1] = entry[0];
    out[2] = static_cast<std::uint8_t>((root + entry[1]) % 12u);
  }
  float density_ = 0.3F;
  std::array<float, 12> upper_{};
  std::array<float, 132> correction_{};
  float style_ = 0.0F;
  Planes planes_{};
  std::array<float, 216> folded_{};
  std::array<float, 768> hidden_{};
  std::array<float, 133> chord_{};
  std::array<float, 13> bass_{};
  KeyScores key_{};
  ChordScores joint_{};
  struct Posterior {
    std::array<float, 133> chord;
    std::array<float, 13> bass;
  };
  std::array<Posterior, chord_key_weights::kProbabilityHistory> history_{};
  harmony::ChordRefinement refinement_{};
  harmony::GlobalKey global_{};
  harmony::KeyTracker keys_{};
  std::uint64_t rows_ = 0u;
  Result result_{};
  float confirmed_probability_ = 0.0F;
};
} // namespace effetune::plugins::analyzer
