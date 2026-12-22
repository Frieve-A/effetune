#pragma once
#include "pitch.h"

namespace effetune::plugins::saturation::f0_saturation {
constexpr int kWindow = 6144, kNyquist = kWindow / 2, kVoices = 8;
struct Voice {
  Time id = 0, until = 0;
  std::array<std::array<float, 8192>, 2> overlap;
  float fundamental;
  bool selected;
};
using Voices = std::array<Voice, kVoices>;

class Separator : public Transform<kWindow> {
  struct Line {
    float bin, energy;
    int center, owner;
    bool collision, first;
    std::array<float, 9> profile;
    float norm;
  };
  using Bins = std::array<float, kNyquist + 1>;
  std::array<Bins, kVoices> masks_;
  Bins model_, peaks_;
  std::array<Line, 480 * kVoices> lines_;
  std::array<int, kVoices + 1> begin_;
  std::array<int, 480 * kVoices> order_;
  std::array<int, kVoices> cursor_;
  int peakCount_, ordered_, count_;
  const int rate_, stagger_;
  Buffer synthesis_;
  Time start_;

  void select(Frame &frame, Voices &voices) noexcept {
    for (auto &v : voices)
      v.selected = false;
    std::sort(frame.notes.begin(), frame.notes.begin() + frame.size,
              [](const auto &a, const auto &b) { return a.amplitude > b.amplitude; });
    for (int i = 0; i < frame.size; ++i) {
      const auto &note = frame.notes[i];
      if (!note.confirmed)
        continue;
      auto v = std::find_if(voices.begin(), voices.end(),
                            [&](auto &slot) { return slot.id == note.id; });
      if (v == voices.end())
        v = std::find_if(voices.begin(), voices.end(), [](auto &slot) { return !slot.id; });
      if (v == voices.end())
        continue;
      v->id = note.id;
      v->fundamental = note.hz * kWindow / rate_;
      v->selected = true;
      v->until = start_ + kWindow + 95;
    }
  }
  float snap(float bin, float fundamental, const Voices &voices) const noexcept {
    if (!peakCount_)
      return bin;
    auto right = std::lower_bound(peaks_.begin(), peaks_.begin() + peakCount_, bin);
    if (right != peaks_.begin() &&
        (right == peaks_.begin() + peakCount_ || *right - bin >= bin - right[-1]))
      --right;
    const float distance = std::abs(*right - bin);
    if (distance > std::min(.34f * fundamental, .8f + .04f * bin))
      return bin;
    if (distance > .8f)
      for (const auto &v : voices)
        if (v.selected) {
          const int h = static_cast<int>(*right / v.fundamental + .5f);
          if (h && std::abs(*right - h * v.fundamental) + .25f < distance)
            return bin;
        }
    return *right;
  }
  void enumerate(int slice, const Voices &voices) noexcept {
    const int owner = slice / 8;
    const auto &v = voices[owner];
    if (!slice)
      count_ = 0;
    if (slice % 8 == 0)
      begin_[owner] = cursor_[owner] = count_;
    if (v.selected && highest > 1e-20f)
      for (int h = 1 + (slice % 8) * 60;
           h <= 60 + (slice % 8) * 60 && h * v.fundamental <= kNyquist; ++h) {
        auto &line = lines_[count_++];
        line.bin = snap(h * v.fundamental, v.fundamental, voices);
        line.center = static_cast<int>(line.bin + .5f);
        line.owner = owner;
        line.first = h == 1;
        line.collision = false;
        line.energy = std::max(power[line.center], highest * 1e-10f);
      }
    begin_[owner + 1] = count_;
  }
  // Snapping never moves a line by half its fundamental. Merge the eight ordered lists.
  void merge(int slice) noexcept {
    if (!slice)
      ordered_ = 0;
    while (ordered_ < (slice + 1) * count_ / 32) {
      int owner = 0;
      float lowest = kNyquist + 1;
      for (int j = 0; j < kVoices; ++j)
        if (cursor_[j] < begin_[j + 1] && lines_[cursor_[j]].bin < lowest) {
          owner = j;
          lowest = lines_[cursor_[j]].bin;
        }
      const int index = cursor_[owner]++;
      if (ordered_ && lowest - lines_[order_[ordered_ - 1]].bin < 1) {
        lines_[index].collision = true;
        lines_[order_[ordered_ - 1]].collision = true;
      }
      order_[ordered_++] = index;
    }
  }
  void interpolate(int owner) noexcept {
    const int start = begin_[owner], end = begin_[owner + 1];
    int left = start - 1;
    for (int right = start; right <= end; ++right) {
      if (right < end && lines_[right].collision)
        continue;
      for (int j = left + 1; j < right; ++j) {
        if (left < start && right == end)
          lines_[j].energy /= static_cast<float>((j - left) * (j - left));
        else if (left < start)
          lines_[j].energy = lines_[right].energy;
        else if (right == end)
          lines_[j].energy = lines_[left].energy;
        else
          lines_[j].energy =
              lines_[left].energy * std::pow(lines_[right].energy / lines_[left].energy,
                                             static_cast<float>(j - left) / (right - left));
      }
      left = right;
    }
  }
  void excess(int owner) noexcept {
    if (begin_[owner] == begin_[owner + 1])
      return;
    auto &base = lines_[begin_[owner]];
    if (!base.collision || power[base.center] <= highest * 1e-9f)
      return;
    // Only a group containing a fundamental can receive surplus power.
    int first = 0;
    while (order_[first] != begin_[owner])
      ++first;
    while (first && lines_[order_[first]].bin - lines_[order_[first - 1]].bin < 1)
      --first;
    float peak = 0, overtones = 0;
    int roots = 0;
    for (int j = first; j < count_; ++j) {
      const auto &line = lines_[order_[j]];
      if (j > first && line.bin - lines_[order_[j - 1]].bin >= 1)
        break;
      if (power[line.center] <= highest * 1e-9f)
        continue;
      peak = std::max(peak, power[line.center]);
      if (line.first)
        ++roots;
      else
        overtones += line.energy;
    }
    if (overtones > 0)
      base.energy = std::max(.03f * peak, peak - overtones) / roots;
  }
  void fit(int stage, int slice) noexcept {
    // Each line touches nine bins. Two alternating prediction and update passes
    // precede a final per-voice prediction with the measured residual floor.
    if (!slice && !(stage % 2))
      model_.fill(0);
    for (int j = count_ * slice / 24; j < count_ * (slice + 1) / 24; ++j) {
      auto &l = lines_[j];
      if (power[l.center] <= highest * 1e-9f)
        continue;
      const int lo = std::max(0, l.center - 4), hi = std::min(kNyquist, l.center + 4);
      if (stage == 0) {
        l.norm = 0;
        l.energy = std::max(l.energy, highest * 1e-12f);
        for (int i = lo; i <= hi; ++i) {
          const float d = i - l.bin;
          const float x = d * std::numbers::pi_v<float>;
          const float value = std::abs(std::abs(d) - 1) < 1e-5f
                                  ? .5f
                                  : (d == 0 ? 1.f : std::sin(x) / (x * (1 - d * d)));
          l.profile[i - l.center + 4] = value * value;
          l.norm += value * value;
        }
      }
      if (stage % 2) {
        float total = 0;
        for (int i = lo; i <= hi; ++i)
          total += l.profile[i - l.center + 4] * power[i] / (model_[i] + highest * 1e-12f);
        l.energy *= total / l.norm;
      } else {
        for (int i = lo; i <= hi; ++i) {
          const float p = l.profile[i - l.center + 4] * l.energy;
          model_[i] += p;
          if (stage == 4)
            masks_[l.owner][i] += p;
        }
      }
    }
  }

  void synthesize(int slice, Voice &voice, int owner, int channel) noexcept {
    if (!voice.selected || !count_)
      return;
    if (slice < 4) {
      const auto &s = spectrum[channel];
      const auto &m = masks_[owner];
      for (int i = slice * kNyquist / 4; i < (slice + 1) * kNyquist / 4; ++i) {
        result[2 * i] = s[2 * i] * m[i];
        result[2 * i + 1] = s[2 * i + 1] * m[i ? i : kNyquist];
      }
    } else if (slice < 24) {
      if (slice == 4) {
        pffft_zreorder(setup.get(), result.data(), buffer.data(), PFFFT_BACKWARD);
        (void)fft.beginUnorderedBackward(buffer.data(), result.data(), work.data());
      }
      run(slice - 4, 20);
    } else {
      auto &out = voice.overlap[channel];
      for (int i = (slice - 24) * kWindow / 8; i < (slice - 23) * kWindow / 8; ++i)
        out[(start_ + i) & 8191] += result[i] * synthesis_[i];
    }
  }

public:
  const int hop;
  Separator(int rate, unsigned salt) : rate_(rate), stagger_((salt * 13u) % 14), hop(rate / 50) {
    std::array<float, 960> norm{};
    for (int i = 0; i < kWindow; ++i) {
      const float w = static_cast<float>(.5 - .5 * std::cos(2 * std::numbers::pi * i / kWindow));
      window[i] = w;
      norm[i % hop] += w * w * w;
    }
    for (int i = 0; i < kWindow; ++i)
      synthesis_[i] = window[i] * window[i] / (kWindow * norm[i % hop]);
  }
  void step(int elapsed, Time center, const Input &input, int channels, Detector &detector,
            Voices &voices, bool clean) noexcept {
    const int s = elapsed - stagger_;
    if (s < 0 || s >= 868)
      return;
    if (!s) {
      start_ = center - kNyquist;
      if (clean)
        select(detector.nearest(center), voices);
      else
        for (auto &v : voices)
          v.selected = false;
      active_ = std::any_of(voices.begin(), voices.end(), [](auto &v) { return v.selected; });
    }
    if (!active_)
      return;
    if (s < 80) {
      if (s / 40 < channels)
        forward(s % 40, 40, s / 40, input, start_, kWindow);
    } else if (s < 96)
      measure(s - 80, 16, channels);
    else if (s < 112) {
      if (s == 96)
        peakCount_ = 0;
      for (int i = 1 + (s - 96) * (kNyquist - 1) / 16; i <= (s - 95) * (kNyquist - 1) / 16; ++i)
        if (power[i] > power[i - 1] && power[i] >= power[i + 1])
          peaks_[peakCount_++] = i + peakOffset(power[i - 1], power[i], power[i + 1],
                                                std::max(highest * 1e-12f, 1e-30f));
    } else if (s < 176)
      enumerate(s - 112, voices);
    else if (s < 208)
      merge(s - 176);
    else if (s < 216)
      interpolate(s - 208);
    else if (s < 224) {
      excess(s - 216);
      masks_[s - 216].fill(0);
    } else if (s < 344)
      fit((s - 224) / 24, (s - 224) % 24);
    else if (s < 352) {
      auto &m = masks_[s - 344];
      if (voices[s - 344].selected && count_)
        for (int i = 0; i <= kNyquist; ++i)
          m[i] /= model_[i] + .0001f * power[i] + highest * 1e-12f;
    } else if (s < 864) {
      const int owner = (s - 352) / 64, channel = ((s - 352) / 32) % 2;
      if (channel < channels)
        synthesize(s % 32, voices[owner], owner, channel);
    }
  }

private:
  bool active_ = false;
};
} // namespace effetune::plugins::saturation::f0_saturation
