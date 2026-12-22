#pragma once
#include "chord_key_weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
namespace effetune::plugins::analyzer::harmony {
struct Echo {
  // Each cell stores pitch-class presence in two registers and a raw chord ID.
  static constexpr unsigned Capacity = 512, Period = 15, MinLag = 16;
  static constexpr float Keep = .91f, Floor = .64f;
  std::array<uint32_t, Capacity> memory{};
  std::array<float, Capacity> run{};
  std::array<float, 24> chroma{};
  std::array<float, 133> support{};
  unsigned clock = 0, head = 0, size = 0, lag = 0;
  float fit = 0;
  static unsigned count(uint32_t m) {
    m -= (m >> 1) & 0x55555555;
    m = (m & 0x33333333) + ((m >> 2) & 0x33333333);
    return (((m + (m >> 4)) & 0x0f0f0f0f) * 0x01010101) >> 24;
  }
  void observe(unsigned top) {
    uint32_t mask = 0;
    for (unsigned i = 0; i < 24; i++) {
      mask |= uint32_t(chroma[i] > .37f * 255 * Period) << i;
      chroma[i] = 0;
    }
    memory[head] = (top << 24) | mask;
    const unsigned n = count(mask);
    float bestFit = 0;
    unsigned best = 0;
    for (unsigned j = MinLag; j <= size; j++) {
      const uint32_t other = memory[(head + Capacity - j) % Capacity] & 0xffffff;
      const unsigned m = count(other);
      const float sim = n + m < 3 ? 0.f : 2.f * count(other & mask) / (n + m);
      run[j] = Keep * run[j] + (1 - Keep) * sim;
      const float value = run[j] + (j == lag ? .025f : 0.f);
      if (value > bestFit) {
        bestFit = value;
        best = j;
      }
    }
    lag = best;
    fit = run[lag];
    head = (head + 1) % Capacity;
    if (size < Capacity - 1)
      size++;
    clock = 0;
  }
  void push(const uint8_t *p, float *chord) {
    for (int i = 0; i < 88; i++)
      chroma[(i + 21) % 12 + (i < 27 ? 12 : 0)] += p[4 * i + 1];
    // A retrospective vote over the last 13 rows avoids using a transient winner.
    if (clock >= Period - 13)
      for (unsigned k = 0; k < 133; k++) {
        const float confidence = 1.f + .33f * chord[k];
        if (confidence > 0.f)
          support[k] += confidence * confidence;
      }
    if (++clock == Period) {
      observe(unsigned(std::max_element(support.begin(), support.end()) - support.begin()));
      support.fill(0.f);
    }
    if (fit <= Floor)
      return;
    const float w = 4.f * (fit - Floor) / (1.f - Floor);
    const float up = .5f + float(clock) / Period;
    // Blend the next three stored rows. Even the latest is at least 3.9 s old.
    auto update = [&](unsigned step, float weight) {
      const unsigned c = memory[(head + Capacity - lag - 1 + step) % Capacity] >> 24;
      if (c >= 132)
        return;
      const float v = .5f * weight * w;
      for (unsigned i = 0; i < 11; i++)
        chord[c / 11 * 11 + i] += v;
      chord[c] += v;
    };
    update(1, .6f * std::max(0.f, 1 - up));
    update(3, .6f * up);
    update(2, 1 - .6f * std::max(1.f, up));
    const float maximum = *std::max_element(chord, chord + 133);
    float sum = 0;
    for (int k = 0; k < 133; k++)
      sum += std::exp(chord[k] - maximum);
    const float ls = std::log(sum);
    for (int k = 0; k < 133; k++)
      chord[k] = chord[k] - maximum - ls;
  }
};

struct OrbitTuning {
  static constexpr float intervalStep = 4.0F;
  static constexpr float quant = 255.0F;
  static constexpr float marginGuard = 0.0F;
  static constexpr float low = 0.5F;
  static constexpr float minimumSim = 0.75F;
  static constexpr float minimum = 0.8F;
  static constexpr float rootScore = 0.5F;
  static constexpr float chordScore = 1.6F;
  static constexpr float speed = 0.14F;
  static constexpr float timing = 0.65F;
  static constexpr float shape = 0.0F;
  static constexpr float early = 0.35F;
  static constexpr float boost = 1.0F;
  static constexpr float weak = 0.75F;
  static constexpr float stale = 0.4F;
  static constexpr float initial = 1.0F;
  static constexpr float novel = 0.3F;
  static constexpr float window = 0.25F;
  static constexpr float cap = 0.0F;
  static constexpr float motion = 0.3F;
  static constexpr float phrase = 0.45F;
  static constexpr float quality = 0.6F;
  static constexpr float linked = 0.5F;
  static constexpr float center = 0.7F;
  static constexpr float margin = 1.0F;
  static constexpr float lure = 1.5F;
  static constexpr float streak = 9.0F;
  static constexpr float agree = 0.5F;
  static constexpr float atten = 0.35F;
  static constexpr float resolve = 10.0F;
  static constexpr float chain = 0.35F;
  static constexpr float protect = 0.8F;
  static constexpr float gate = 0.0F;
  static constexpr float soft = 1.0F;
  static constexpr float style = 0.7F;
  static constexpr float dist = 0.0F;
  static constexpr float drift = 0.99F;
};
struct Orbit {
  struct Event {
    std::uint8_t root, quality, age;
  };
  Event saved[128]{};
  unsigned size = 0;
  std::array<float, 12> bias{};
  std::array<float, 132> extra{};
  unsigned cur = 457, prev = 456, len = 0;
  float count = 0;
  float votes[11] = {};
  float expected[12] = {}, tolerance[12] = {}, interval[12] = {};
  float certainty = 0, peak = 0, activation = 0;
  float rich = .3F;
  unsigned rapid = 0;
  // Keep the transition learner on the normal confirmation path. Use an audible label
  // only when a transient winner has independently demonstrated sustained support.
  unsigned posted = 457, lead = 457, age = 0, duration = 0;
  float strength = 0, quiet = 0;
  unsigned present(unsigned raw, const float *chord, const float *bass, bool stable,
                   float novelty) {
    using namespace chord_key_weights;
    auto id = [](unsigned a) { return a < 456 ? 11 * (a / 38) + kVocabulary[a % 38][0] : 132; };
    auto low = [](unsigned a) { return a < 456 ? (a / 38 + kVocabulary[a % 38][1]) % 12 : 12; };
    if (cur >= 456 || raw >= 456 || posted >= 456) {
      age = duration = 0;
      strength = quiet = 0;
      lead = raw;
      posted = cur;
      return cur;
    }
    auto a = id(raw), b = id(posted), base = id(cur);
    bool same = lead < 456 && id(lead) == a;
    age = same ? age + 1 : 1;
    lead = raw;
    duration++;
    if (a == b) {
      strength = quiet = 0;
      if (a == base)
        posted = cur;
      return posted;
    }
    if (!same)
      strength = 0;
    quiet = (a == base) ? quiet + 1 : 0;
    bool rootChange = a / 11 != b / 11;
    const auto next = chord[a] - chord[b];
    auto l = bass[low(raw)] - bass[low(posted)];
    float item = std::clamp(next + .35f * l, -1.f, 3.f);
    strength = .9f * strength + item;
    bool lure = rootChange && stable && a / 11 == low(raw);
    bool confirm = a == base;
    bool urgent = next > 2.f && chord[a] > -1.4f && (novelty > 1.f || !rootChange);
    if (a == base)
      confirm = duration >= 12 || urgent || quiet >= 4;
    else if (base == b && duration >= 12) {
      bool ground = low(raw) == a / 11;
      confirm = age >= 3 && strength > 5 && !lure && doubt < .24f &&
                gainNow > (ground ? .40f : .18f) && (duration >= 30 || !ground || !rootChange);
    }
    if (confirm) {
      posted = raw;
      age = duration = 0;
      strength = quiet = 0;
    }
    return posted;
  }
  float gainNow = -1, doubt = 1, support = 0;
  unsigned run = 0;
  struct Finger {
    std::uint8_t x[24]{}, r = 12, q = 0;
    float credit = 0;
  };
  struct Stored {
    std::uint8_t x[24]{}, r = 12, q = 0;
  };
  Stored library[64]{};
  Finger candidate{};
  unsigned writes = 0, step = 0, owner = 12;
  float mean[24]{}, review[132]{};
  void listen(const float *up, const float *folded, const float *chord) {
    if (owner != cur / 38) {
      if (candidate.r < 12 && candidate.credit >= OrbitTuning::minimum) {
        auto &dst = library[(writes++) % 64];
        std::copy_n(candidate.x, 24, dst.x);
        dst.r = candidate.r;
        dst.q = candidate.q;
      }
      owner = cur / 38;
      candidate = Finger{};
    }
    float norm = 0;
    for (int j = 0; j < 24; ++j) {
      const float x = j < 12 ? up[j] : folded[(j - 12) * 18] * OrbitTuning::low;
      mean[j] += (x - mean[j]) * OrbitTuning::speed;
      norm += mean[j] * mean[j];
    }
    if (++step % unsigned(OrbitTuning::intervalStep))
      return;
    std::fill_n(review, 132, 0.F);
    if (norm < .45F)
      return;
    const float scale = 1.F / std::sqrt(norm);
    float strengths[132] = {};
    const unsigned n = std::min(writes, 64U);
    for (unsigned k = 0; k < n; ++k) {
      const auto &ref = library[k];
      float dot = 0;
      for (unsigned j = 0; j < 24; ++j)
        dot += mean[j] * float(ref.x[j]);
      const auto fit = (dot * scale / OrbitTuning::quant - OrbitTuning::minimumSim) /
                       (1.F - OrbitTuning::minimumSim);
      if (fit > 0) {
        const int j = ref.r * 11 + ref.q;
        strengths[j] = std::max(strengths[j], fit);
      }
    }
    for (unsigned r = 0; r < 12; ++r) {
      const float mx = *std::max_element(strengths + 11 * r, strengths + 11 * r + 11);
      for (unsigned j = 11 * r; j < 11 * r + 11; ++j)
        review[j] = OrbitTuning::rootScore * mx + OrbitTuning::chordScore * strengths[j];
    }
    if (cur >= 456 || len < 4)
      return;
    const auto q = chord_key_weights::kVocabulary[cur % 38][0];
    const auto weight = std::clamp(1.F + chord[owner * 11 + q] * .25F, 0.F, 1.F);
    if (weight > candidate.credit) {
      candidate.r = std::uint8_t(owner);
      candidate.q = q;
      candidate.credit = weight;
      for (unsigned j = 0; j < 24; ++j)
        candidate.x[j] = std::uint8_t(mean[j] * scale * OrbitTuning::quant + .5F);
    }
  }

  void collect(const float *chord) {
    if (cur >= 456)
      return;
    const unsigned r = cur / 38;
    auto a = chord + 11 * r;
    float best = *std::max_element(a, a + 11);
    float weight = std::clamp(1.F + best * .3F, 0.F, 1.F);
    for (unsigned j = 0; j < 11; ++j)
      votes[j] += weight * std::max(0.F, 1.F + (a[j] - best) * .6F);
  }
  void accept(unsigned raw) {
    const unsigned from = cur / 38, target = raw / 38;
    count = 0;
    if (from == target) {
      cur = raw;
      return;
    }
    if (from < 12) {
      const auto q = chord_key_weights::kVocabulary[cur % 38][0];
      auto top = static_cast<unsigned>(std::max_element(votes, votes + 11) - votes);
      if (votes[top] <= votes[q] + len * (1 - OrbitTuning::soft))
        top = q;
      saved[size++ % 128] = {std::uint8_t(from), std::uint8_t(top),
                             std::uint8_t(len > 255 ? 255 : len)};
      std::fill_n(votes, 11, 0.F);
      rich += .04F * (float(top >= 4 && top <= 8) - rich);
    }
    cur = raw;
    len = 0;
    bias.fill(0);
    extra.fill(0);
    certainty = 0;
    peak = 0;
    activation = 0;
    std::fill_n(expected, 12, 0.F);
    std::fill_n(tolerance, 12, 1.F);
    std::fill_n(interval, 12, 0.F);
    if (target >= 12 || size < 2)
      return;
    float edges[12] = {}, pairs[12] = {}, match[12] = {};
    float freq[132] = {}, linked[132] = {};
    const unsigned limit = size < 128 ? size : 128;
    auto get = [&](unsigned i) { return saved[(size - i) & 127]; };
    float decay = 1, ages[12] = {}, counted[12] = {};
    for (unsigned t = 1; t <= limit; ++t) {
      const auto next = get(t);
      const unsigned i = next.root;
      const float u = std::min(1.F, float(next.age) / 25) * decay;
      decay *= OrbitTuning::drift;
      freq[11 * i + next.quality] += u;
      if (t == limit || get(t + 1).root != target)
        continue;
      edges[i] += u;
      const float lag = std::min(200.F, float(get(t + 1).age));
      const bool paired = t + 2 <= limit && get(t + 2).root == get(1).root;
      float weight = paired ? 1.F : .1F;
      if (paired && t + 3 <= limit && get(t + 3).root == get(2).root)
        weight = 3.F;
      const float voteForTime = weight * u;
      ages[i] += lag * voteForTime;
      counted[i] += voteForTime;
      linked[11 * i + next.quality] += u;
      if (t + 2 > limit || get(t + 2).root != get(1).root)
        continue;
      pairs[i] += u;
      for (unsigned j = 3; j <= 6 && j + t <= limit; ++j) {
        if (get(t + j).root != get(j - 1).root)
          break;
        match[i] += u;
      }
    }
    float total = 0, maximum = 0;
    float qs = 1 + OrbitTuning::style * (std::clamp((rich - .35F) * 3.F, 0.F, 1.F) - 1);
    for (unsigned i = 0; i < 12; ++i) {
      float v = OrbitTuning::motion * std::log(1.F + edges[i]) +
                OrbitTuning::phrase * std::log(1.F + pairs[i]) +
                OrbitTuning::chain * std::log(1.F + match[i]);
      if (counted[i] > 0) {
        expected[i] = ages[i] / counted[i] - 4.F;
        tolerance[i] = 1.F / (OrbitTuning::window * expected[i] + 6.F);
        interval[i] = std::min(1.F, counted[i]);
      }
      certainty = std::max(certainty, pairs[i] + .6F * match[i]);
      bias[i] = v;
      total += v;
      maximum = std::max(maximum, v);
      float highest = 0;
      for (unsigned k = 11 * i; k < 11 * i + 11; ++k) {
        extra[k] = qs * OrbitTuning::quality * std::log(1.F + freq[k]) +
                   OrbitTuning::linked * std::log(1.F + linked[k]);
        highest = std::max(highest, extra[k]);
      }
      for (unsigned k = 11 * i; k < 11 * i + 11; ++k)
        extra[k] -= highest * OrbitTuning::protect;
    }
    peak = maximum;
    activation = 1 - OrbitTuning::weak * std::clamp(1.F - certainty, 0.F, 1.F);
    activation *= 1 - OrbitTuning::initial * std::clamp(1.F - size / 12.F, 0.F, 1.F);
    certainty = std::min(1.F, certainty);
    bias[target] = (1 - OrbitTuning::center) * total / 12 + OrbitTuning::center * maximum;
  }

  unsigned decode(const float *chord, const float *bass, bool stable, float novelty,
                  const float *up, const float *folded) {
    using namespace chord_key_weights;
    ++len;
    listen(up, folded, chord);
    collect(chord);
    float best = -1e9F, value = 0, base = -1e9F, rawvalue = 0, current = 0;
    unsigned raw = 456;
    for (unsigned r = 0; r < 12; ++r) {
      float top = -1e9F, plain = -1e9F, prior = 0;
      unsigned index = 0;
      for (unsigned v = 0; v < 38; ++v) {
        const auto q = kVocabulary[v][0], b = kVocabulary[v][1];
        const auto j = r * 11 + q;
        const float score = chord[j] + bass[(r + b) % 12] + (stable && b ? .75F : 0.F);
        const float x =
            score + review[j] * std::clamp(1.F + OrbitTuning::marginGuard * chord[j], 0.F, 1.F) +
            extra[j] * (1 - OrbitTuning::boost * (1 - activation));
        if (x > top) {
          top = x;
          index = r * 38 + v;
          prior = score;
        }
        if (score > plain)
          plain = score;
        if (r * 38 + v == cur) {
          value = x + bias[r] * activation *
                          (1 - OrbitTuning::cap * std::clamp((peak - 1.F) * .5F, 0.F, 1.F));
          current = score;
        }
      }
      const float ageMatch =
          std::clamp(1.F - std::abs(float(len) - expected[r]) * tolerance[r], 0.F, 1.F);
      const float penalty = std::clamp((expected[r] - float(len)) * tolerance[r], 0.F, 1.F);
      const float dim =
          1.F - OrbitTuning::stale *
                    std::clamp((float(len) - expected[r]) * tolerance[r] - 1.F, 0.F, 1.F);
      const float timeBias =
          interval[r] * (OrbitTuning::timing * ageMatch - OrbitTuning::early * penalty);
      const float local = OrbitTuning::novel * std::clamp(novelty - .75F, -.75F, .75F);
      const bool stay = r == cur / 38;
      const float correction =
          stay ? bias[r] : dim * (bias[r] * (1 + local - OrbitTuning::shape) + timeBias);
      const float active =
          activation * (1 - OrbitTuning::cap * std::clamp((peak - 1.F) * .5F, 0.F, 1.F));
      top += std::clamp(correction, 0.F, 4.F) * active;
      if (top > best) {
        best = top;
        raw = index;
        rawvalue = prior;
      }
      if (plain > base)
        base = plain;
    }
    const float nc = chord[132] + bass[12];
    if (nc > best) {
      best = nc;
      raw = 456;
      rawvalue = nc;
    }
    if (nc > base)
      base = nc;
    if (cur == 456)
      value = current = nc;
    const bool lure = stable && raw < 456 && cur < 456 && raw / 38 != cur / 38 &&
                      raw / 38 == std::max_element(bass, bass + 13) - bass;
    const float gap =
        (best - value) * (1 - OrbitTuning::atten) + (base - current) * OrbitTuning::atten;
    const float ok = std::clamp((base - current - OrbitTuning::gate) * OrbitTuning::dist, 0.F, 1.F);
    const unsigned nr = raw / 38, cr = cur / 38;
    bool strong = false;
    if (raw < 456 && cur < 456 && nr != cr && len >= 9 && rawvalue >= base - .5F &&
        gap > (lure ? OrbitTuning::lure : OrbitTuning::margin)) {
      constexpr unsigned third[11] = {4, 3, 3, 4, 4, 3, 4, 3, 3, 2, 5};
      constexpr unsigned fifth[11] = {7, 7, 6, 8, 7, 7, 7, 6, 6, 7, 7};
      const unsigned a = kVocabulary[raw % 38][0], b = kVocabulary[cur % 38][0];
      const float old = *std::max_element(chord + 11 * cr, chord + 11 * cr + 11);
      const float next = chord[nr * 11 + a];
      if (next > -1.5F && old < -2.5F && next - old > 1.7F) {
        unsigned countUpper = 0;
        bool changed = false;
        for (unsigned k : {0u, third[a], fifth[a]}) {
          const unsigned pc = (nr + k) % 12;
          if (std::max(folded[pc * 18 + 6], folded[pc * 18 + 12]) > .48F) {
            ++countUpper;
            if (pc != cr && pc != (cr + third[b]) % 12 && pc != (cr + fifth[b]) % 12)
              changed = true;
          }
        }
        strong = changed && countUpper >= 2;
      }
    }
    rapid = strong ? (nr == prev / 38 ? rapid + 1u : 1u) : 0u;

    gainNow = -1;
    doubt = 1;
    if (raw < 456 && cur < 456 && raw != cur) {
      run = prev == raw ? run + 1 : 1;
      constexpr unsigned thirds[11] = {4, 3, 3, 4, 4, 3, 4, 3, 3, 2, 5};
      constexpr unsigned fifths[11] = {7, 7, 6, 8, 7, 7, 7, 6, 6, 7, 7};
      auto a = kVocabulary[raw % 38][0], b = kVocabulary[cur % 38][0];
      unsigned rb = (nr + kVocabulary[raw % 38][1]) % 12, cb = (cr + kVocabulary[cur % 38][1]) % 12;
      auto c1 = chord[nr * 11 + a], c0 = chord[cr * 11 + b];
      support = (prev / 38 == nr ? .8f * support : 0.f) + std::clamp(c1 - c0, -1.f, 3.f);
      auto score = [&](unsigned r) {
        return *std::max_element(chord + r * 11, chord + r * 11 + 11);
      };
      auto clip = [](float v) { return std::clamp(v, -1.f, 1.f); };
      auto mass = [&](unsigned root, unsigned q) {
        float val = 0;
        for (auto j : {0u, thirds[q], fifths[q]})
          val += up[(root + j) % 12];
        return val;
      };
      float fresh = 0, late = 0, lost = 0, earlyNew = 0, total = 0;
      for (unsigned j = 0; j < 12; j++) {
        float x = std::max(folded[j * 18 + 6], folded[j * 18 + 12]);
        float y = std::max(folded[j * 18 + 8], folded[j * 18 + 14]);
        total += x;
        bool now = j == nr || j == (nr + thirds[a]) % 12 || j == (nr + fifths[a]) % 12;
        bool old = j == cr || j == (cr + thirds[b]) % 12 || j == (cr + fifths[b]) % 12;
        if (now && !old) {
          fresh += x;
          earlyNew += x - y;
        }
        if (old && !now) {
          late += x;
          lost += y - x;
        }
      }
      float m1 = score(nr), m0 = score(cr);
      float features[40] = {clip(.2F * gap),
                            clip(.20f * (base - current)),
                            clip(rawvalue - base),
                            clip(.2f * c1),
                            clip(.2f * c0),
                            clip(.3f * (c1 - c0)),
                            clip(.3f * (m1 - m0)),
                            clip(.2f * m0),
                            clip(.3f * (bass[rb] - bass[cb])),
                            clip(.25f * bass[cb]),
                            clip(.25f * bass[rb]),
                            float(lure),
                            float(stable),
                            float(nr == cr),
                            float(rb == cb),
                            float(nr == rb),
                            float(cr == cb),
                            float(a == b),
                            float(a >= 4 && a <= 8),
                            float(b >= 4 && b <= 8),
                            clip(novelty * .5F),
                            clip(len * .04F),
                            clip(count * .15F),
                            clip(run * .2F),
                            clip(support * .13F),
                            up[nr],
                            up[cr],
                            mass(nr, a) * .3333f,
                            mass(cr, b) * .3333f,
                            clip(total * .25f),
                            clip(fresh),
                            clip(late),
                            clip(earlyNew),
                            clip(lost),
                            clip(.5f * (fresh - late)),
                            float(rapid >= 2),
                            clip(activation),
                            clip(.5f * (bias[nr] - bias[cr])),
                            clip(rich),
                            float(nr == cb)};
      float z[4] = {};
      for (int j = 0; j < 7; j++) {
        float h = rule[280 + j];
        for (int i = 0; i < 40; i++)
          h += features[i] * rule[i * 7 + j];
        h = std::max(0.f, h);
        for (int i = 0; i < 4; i++)
          z[i] += h * rule[287 + j * 4 + i];
      }
      for (int i = 0; i < 4; i++)
        z[i] += rule[315 + i];
      float reward = z[0], risk = z[1], abandon = z[2], hold = z[3];
      gainNow = reward - .48f * risk - .34f * abandon - .22f * hold;
      doubt = abandon;
    } else {
      support = 0;
      run = 0;
    }
    if (cur == 457)
      accept(raw);
    else if (raw != cur && gap > (lure ? OrbitTuning::lure : OrbitTuning::margin)) {
      if (raw / 38 != prev / 38)
        count *= 1 - OrbitTuning::agree;
      count += 1 + ok;
      if ((count >= OrbitTuning::streak || rapid >= 3) && rawvalue >= base - OrbitTuning::resolve)
        accept(raw);
    } else
      count = 0;
    prev = raw;
    return raw;
  }
};

} // namespace effetune::plugins::analyzer::harmony
