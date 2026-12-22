#pragma once

#include <algorithm>
#include <array>
#include <cmath>
#include <numeric>

namespace effetune::plugins::eq::harmonic_eq {

constexpr int kWindow = 4096, kHop = kWindow / 4;
using Spectrum = std::array<float, kWindow>;
using Gains = std::array<double, 16>;

class HarmonicMask {
  static constexpr int kBins = kWindow / 2 + 1, kPeaks = 64, kOrders = 32;
  struct Peak {
    double bin, amplitude, clarity;
    double strength() const noexcept { return amplitude * clarity; }
  };
  struct Order {
    double prior, weight, tilt, normalization;
    std::array<double, kOrders + 1> independence;
  };

public:
  explicit HarmonicMask(double rate)
      : step_(rate / kWindow), lower_(static_cast<int>(std::nearbyint(27 / step_))),
        upper_(static_cast<int>(std::nearbyint(20000 / step_))) {
    for (int h = 1; h <= kOrders; ++h) {
      auto &order = orders_[h];
      order.prior = -.14 * (std::sqrt(h) - 1);
      order.weight = std::pow(h, -.23);
      order.tilt = std::pow(h, .9);
      order.normalization = std::pow(16. / h, .39);
      for (int k = 1; k <= kOrders; ++k)
        order.independence[k] = std::gcd(h, k) == 1 ? 1.15 : 1.;
    }
  }

  // Analyze in 32 slices, then give each retained peak its own inference slice.
  void analyze(int slice, const std::array<Spectrum, 2> &spectrum, int channels) noexcept {
    if (slice == 0) {
      count_ = 0;
      maximum_ = 0;
      mask_.fill(0);
      strength_.fill(0);
    }
    if (slice < 8) {
      // Both supported rates leave at least four bins between 20 kHz and Nyquist.
      for (int j = slice * (upper_ + 4) / 8; j < (slice + 1) * (upper_ + 4) / 8; ++j) {
        double power = 0;
        for (int c = 0; c < channels; ++c) {
          const double re = spectrum[c][2 * j], im = j ? spectrum[c][2 * j + 1] : 0;
          power += re * re + im * im;
        }
        magnitude_[j] = std::sqrt(power);
        if (j < upper_)
          maximum_ = std::max(maximum_, magnitude_[j]);
      }
    } else if (slice < 30) {
      const double floor = .002 * maximum_ + 1e-14;
      for (int j = std::max(lower_, (slice - 8) * upper_ / 22); j < (slice - 7) * upper_ / 22;
           ++j) {
        const double l = magnitude_[j - 1], m = magnitude_[j], r = magnitude_[j + 1];
        if (!(m > floor && m > l && m >= r))
          continue;
        const auto center = magnitude_.begin() + j;
        const double left = *std::min_element(magnitude_.begin() + std::max(0, j - 4), center);
        const double right = *std::min_element(center + 1, center + 5);
        const double d = 2 * (r - l) / (l + 2 * m + r);
        retain({j + d, m * (1 + .684 * d * d), 1 / (1 + 3.2 * 3.2 * left * right / (m * m))});
      }
    } else if (slice == 30) {
      std::sort(peaks_.begin(), peaks_.begin() + count_,
                [](const Peak &a, const Peak &b) { return a.bin < b.bin; });
    } else if (count_) {
      int p = 0;
      for (int j = 0; j <= upper_; ++j) {
        while (p + 1 < count_ && 2 * j > peaks_[p].bin + peaks_[p + 1].bin)
          ++p;
        nearest_[j] = p;
      }
    }
  }

  void infer(int slice, const Gains &gains) noexcept {
    const int p = slice * count_ / kPeaks;
    if (p == (slice + 1) * count_ / kPeaks)
      return;
    const auto &peak = peaks_[p];
    const double delta = peak.clarity < .10 ? 0 : difference(p, gains);
    const double radius = 1.35 * (1.85 + .0015 * peak.bin);
    for (int j = std::max(1, static_cast<int>(peak.bin - radius)); j <= peak.bin + radius; ++j) {
      const double r = std::abs(j - peak.bin);
      const double coverage = peak.clarity * std::clamp(radius + .42 - r, 0., 1.);
      const double strength = coverage * peak.amplitude / (1 + r * r * r * r);
      if (strength > strength_[j]) {
        strength_[j] = strength;
        mask_[j] = static_cast<float>(coverage * delta);
      }
    }
  }

  void apply(Spectrum &spectrum) const noexcept {
    // PFFFT stores Nyquist in the imaginary slot of DC. Neither is edited.
    spectrum[0] = spectrum[1] = 0;
    for (int j = 1; j < kWindow / 2; ++j) {
      spectrum[2 * j] *= mask_[j];
      spectrum[2 * j + 1] *= mask_[j];
    }
  }

private:
  void retain(Peak peak) noexcept {
    const auto stronger = [](const Peak &a, const Peak &b) { return a.strength() > b.strength(); };
    if (count_ == kPeaks) {
      if (!stronger(peak, peaks_.front()))
        return;
      std::pop_heap(peaks_.begin(), peaks_.end(), stronger);
      --count_;
    }
    peaks_[count_++] = peak;
    std::push_heap(peaks_.begin(), peaks_.begin() + count_, stronger);
  }

  double score(int p, int h, double root) const noexcept {
    const auto &order = orders_[h];
    double sum = order.prior, best = -1e5;
    int length = kOrders;
    const double scale = 1 / (peaks_[p].amplitude * order.tilt);
    for (int k = 1; k <= kOrders; ++k) {
      if (k > std::max(4, h) && sum > best) {
        best = sum;
        length = k - 1;
      }
      if (k == h)
        continue;
      const double predicted = root * k;
      if (predicted * step_ > 20000)
        break;
      const int q = nearest_[static_cast<int>(std::nearbyint(predicted))];
      const auto &peer = peaks_[q];
      const double tolerance = .13 * (1 + .21 * k / h) + .0025 * predicted;
      const double distance = std::abs(peer.bin - predicted);
      double support = 0;
      if (q != p && distance < 3 * tolerance) {
        const double u = distance / tolerance;
        const double ratio = peer.amplitude * orders_[k].tilt * scale;
        const double balance = ratio < 1. / 3 ? std::sqrt(3 * ratio)
                               : ratio > 6    ? std::sqrt(6 / ratio)
                                              : 1;
        support = order.independence[k] * balance * std::exp(-.5 * u * u) * peer.clarity;
      }
      sum += orders_[k].weight * (support - .22);
    }
    return best > sum ? best * orders_[length].normalization : sum * orders_[kOrders].normalization;
  }

  double difference(int p, const Gains &gains) const noexcept {
    constexpr double unknown = .45, temperature = .27;
    double best = unknown;
    std::array<double, kOrders> scores;
    for (int h = 1; h <= kOrders; ++h) {
      const double root = peaks_[p].bin / h;
      const double hz = root * step_;
      scores[h - 1] = hz < 32 || hz > 4000 ? -1e5 : score(p, h, root);
      best = std::max(best, scores[h - 1]);
    }
    // Unknown and orders above 16 retain probability, but contribute no difference.
    double total = std::exp((unknown - best) / temperature), delta = 0;
    for (size_t h = 0; h < scores.size(); ++h) {
      const double weight = std::exp((scores[h] - best) / temperature);
      total += weight;
      if (h < gains.size())
        delta += weight * gains[h];
    }
    return delta / total;
  }

  const double step_;
  const int lower_, upper_;
  std::array<Order, kOrders + 1> orders_;
  std::array<double, kBins> magnitude_, strength_;
  std::array<float, kBins> mask_;
  std::array<Peak, kPeaks> peaks_;
  std::array<int, kBins> nearest_;
  int count_ = 0;
  double maximum_ = 0;
};
} // namespace effetune::plugins::eq::harmonic_eq
