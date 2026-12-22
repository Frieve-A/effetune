#pragma once
#include "effetune/dsp/pffft_incremental.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <memory>
#include <numbers>

namespace effetune::plugins::saturation::f0_saturation {
using Time = std::int64_t;
constexpr int kRing = 16384;
using Input = std::array<std::array<float, kRing>, 2>;

inline float peakOffset(float left, float middle, float right, float floor) noexcept {
  left = std::log(std::max(left, floor));
  middle = std::log(std::max(middle, floor));
  right = std::log(std::max(right, floor));
  return std::clamp(.5f * (left - right) / std::min(left - 2 * middle + right, -1e-10f), -.5f, .5f);
}

template <int N> struct Transform {
  using Buffer = std::array<float, N>;
  alignas(16) Buffer buffer, work, result;
  alignas(16) std::array<Buffer, 2> spectrum;
  std::unique_ptr<PFFFT_Setup, decltype(&pffft_destroy_setup)> setup{pffft_new_setup(N, PFFFT_REAL),
                                                                     pffft_destroy_setup};
  dsp::PffftOrderedRealForward fft{setup.get()};
  std::array<float, N / 2 + 1> power;
  Buffer window;
  float highest;
  int steps, done;

  void run(int slice, int count) noexcept {
    if (!slice) {
      done = 0;
      steps = fft.stepCount();
    }
    while (done < (slice + 1) * steps / count) {
      (void)fft.step();
      ++done;
    }
  }
  // The transform can span many calls. Keep its input window immutable while reading it.
  void forward(int slice, int count, int channel, const Input &input, Time start,
               int length) noexcept {
    constexpr int fill = 8;
    if (slice < fill) {
      for (int i = slice * N / fill; i < (slice + 1) * N / fill; ++i)
        buffer[i] = i < length ? input[channel][(start + i) & (kRing - 1)] * window[i] : 0;
      return;
    }
    if (slice == fill)
      (void)fft.begin(buffer.data(), spectrum[channel].data(), work.data());
    run(slice - fill, count - fill);
  }
  void measure(int slice, int count, int channels) noexcept {
    if (!slice)
      highest = 0;
    for (int i = slice * (N / 2 + 1) / count; i < (slice + 1) * (N / 2 + 1) / count; ++i) {
      float sum = 0;
      for (int c = 0; c < channels; ++c) {
        const auto &s = spectrum[c];
        const float re = i == N / 2 ? s[1] : s[2 * i], im = i == 0 || i == N / 2 ? 0 : s[2 * i + 1];
        sum += re * re + im * im;
      }
      power[i] = sum / channels;
      highest = std::max(highest, power[i]);
    }
  }
};

struct Note {
  float hz, amplitude;
  Time id;
  bool confirmed;
};
struct Frame {
  // Up to 16 new peaks plus two sets of interpolated gaps.
  std::array<Note, 48> notes;
  int size;
};

class Detector : public Transform<16384> {
  struct Track {
    Note note;
    Time first, last;
  };
  static constexpr int n = 16384;
  std::array<Frame, 16> history_;
  std::array<Track, 48> tracks_;
  std::array<Note, 320> peaks_;
  int trackCount_ = 0, peakCount_ = 0;
  Time next_ = 1;
  const int rate_, stagger_;
  std::array<float, 1900> noise_;
  std::array<float, 11> rolloff_{};
  float threshold_;
  bool cleanWindow_;

  void findPeaks(int slice) noexcept {
    if (!slice) {
      peakCount_ = 0;
      const int size = (5000 * n + rate_ / 2) / rate_;
      std::copy_n(power.begin(), size, noise_.begin());
      auto mid = noise_.begin() + size / 2;
      std::nth_element(noise_.begin(), mid, noise_.begin() + size);
      const float median = size % 2 ? *mid : .5f * (*mid + *std::max_element(noise_.begin(), mid));
      const float absolute = .006f * (half - .5f);
      threshold_ = std::max({absolute * absolute, .065f * .065f * highest, 25 * median});
    }
    const int low = (50 * n + rate_ - 1) / rate_, width = 1600 * n / rate_ - low + 1;
    for (int i = low + width * slice / 16; i < low + width * (slice + 1) / 16; ++i) {
      if (power[i] < threshold_ || power[i] <= power[i - 1] || power[i] < power[i + 1])
        continue;
      const float delta = peakOffset(power[i - 1], power[i], power[i + 1], 1e-30f);
      const float hz = (i + delta) * rate_ / n;
      if (hz < 50 || hz > 1600)
        continue;
      const float amp = std::sqrt(power[i] * std::exp(-.25f * delta *
                                                      (std::log(std::max(power[i - 1], 1e-30f)) -
                                                       std::log(std::max(power[i + 1], 1e-30f)))));
      bool harmonic = false;
      for (int j = 0; j < peakCount_; ++j) {
        const auto &parent = peaks_[j];
        const int h = static_cast<int>(hz / parent.hz + .5f);
        if (h >= 2 && h <= 10 && std::abs(hz - h * parent.hz) <= std::max(9.f, .022f * hz) &&
            amp <= parent.amplitude * rolloff_[h]) {
          harmonic = true;
          break;
        }
      }
      if (!harmonic)
        peaks_[peakCount_++] = {hz, amp, 0, false};
    }
  }

  void update(Time frame) noexcept {
    if (peakCount_ > 16) {
      std::partial_sort(peaks_.begin(), peaks_.begin() + 16, peaks_.begin() + peakCount_,
                        [](auto a, auto b) { return a.amplitude > b.amplitude; });
      peakCount_ = 16;
      std::sort(peaks_.begin(), peaks_.begin() + peakCount_,
                [](auto a, auto b) { return a.hz < b.hz; });
    }
    std::sort(tracks_.begin(), tracks_.begin() + trackCount_,
              [](auto a, auto b) { return a.note.hz < b.note.hz; });
    // Order-preserving matching. One additional match outweighs 16 pitch errors.
    float score[49][17]{};
    char move[49][17];
    for (int a = 1; a <= trackCount_; ++a)
      for (int b = 1; b <= peakCount_; ++b) {
        const float ratio = tracks_[a - 1].note.hz / peaks_[b - 1].hz;
        const float cents = 1200 * std::abs(std::log2(ratio));
        float best = score[a - 1][b];
        char dir = 'a';
        if (score[a][b - 1] > best) {
          best = score[a][b - 1];
          dir = 'b';
        }
        if (cents <= 100 && score[a - 1][b - 1] + 2000 - cents > best) {
          best = score[a - 1][b - 1] + 2000 - cents;
          dir = 'm';
        }
        score[a][b] = best;
        move[a][b] = dir;
      }
    history_[frame % 16].size = 0;
    for (int a = trackCount_, b = peakCount_; a && b;) {
      const auto dir = move[a][b];
      if (dir == 'a')
        --a;
      else if (dir == 'b')
        --b;
      else {
        auto &t = tracks_[--a];
        auto &note = peaks_[--b];
        note.id = t.note.id;
        note.confirmed = frame - t.first >= 3;
        if (note.confirmed && !t.note.confirmed)
          for (auto j = t.first; j <= t.last; ++j) {
            auto &f = history_[j % 16];
            for (int i = 0; i < f.size; ++i)
              if (f.notes[i].id == note.id)
                f.notes[i].confirmed = true;
          }
        for (auto j = t.last + 1; j < frame; ++j) {
          auto &f = history_[j % 16];
          auto &v = f.notes[f.size++];
          v = note;
          v.hz = t.note.hz + (note.hz - t.note.hz) * static_cast<float>(j - t.last) /
                                 static_cast<float>(frame - t.last);
        }
        t.last = frame;
        t.note = note;
      }
    }
    int kept = 0;
    for (int i = 0; i < trackCount_; ++i)
      if (frame - tracks_[i].last < 3)
        tracks_[kept++] = tracks_[i];
    trackCount_ = kept;
    auto &f = history_[frame % 16];
    for (int i = 0; i < peakCount_; ++i) {
      auto &note = peaks_[i];
      if (!note.id) {
        note.id = next_++;
        tracks_[trackCount_++] = {note, frame, frame};
      }
      f.notes[f.size++] = note;
    }
  }

public:
  const int half, period;
  Detector(int rate, unsigned salt)
      : rate_(rate), stagger_(salt % 47), half((rate * 64 + 500) / 1000),
        period((rate * 512 + 24000) / 48000) {
    for (int i = 0; i < 2 * half; ++i)
      window[i] = static_cast<float>(.5 - .5 * std::cos(2 * std::numbers::pi * i / (2 * half - 1)));
    for (int h = 2; h <= 10; ++h)
      rolloff_[h] = static_cast<float>(1.2 / std::pow(h, .8));
  }
  void reset() noexcept {
    trackCount_ = 0;
    next_ = 1;
    for (auto &f : history_)
      f.size = 0;
  }
  Frame &nearest(Time center) noexcept { return history_[((center + period / 2) / period) % 16]; }
  void step(Time t, const Input &input, int channels, Time clean) noexcept {
    if (t < half)
      return;
    const Time frame = (t - half) / period;
    const int slice = static_cast<int>((t - half) % period) - stagger_;
    const Time start = frame * period - half;
    if ((t - half) % period == 0)
      cleanWindow_ = start >= clean;
    if (slice < 0 || slice > 416)
      return;
    if (!cleanWindow_) {
      if (!slice) {
        trackCount_ = 0;
        history_[frame % 16].size = 0;
      }
      return;
    }
    if (slice < 368) {
      if (slice / 184 < channels)
        forward(slice % 184, 184, slice / 184, input, start, 2 * half);
    } else if (slice < 400)
      measure(slice - 368, 32, channels);
    else if (slice < 416)
      findPeaks(slice - 400);
    else if (slice == 416)
      update(frame);
  }
};
} // namespace effetune::plugins::saturation::f0_saturation
