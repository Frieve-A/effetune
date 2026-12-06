#ifndef EFFETUNE_JUST_INTONATION_MODEL_H
#define EFFETUNE_JUST_INTONATION_MODEL_H

#include "effetune/dsp/portable_math.h"
#include "just_intonation_core.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <complex>
#include <cstdint>
#include <limits>

namespace effetune::plugins::modulation::just_intonation {

inline constexpr std::uint32_t kNotePartials = 64u;
inline constexpr std::uint32_t kClusterMembers = 9u;
inline constexpr double kFrequencyLimit = 8000.0;
inline constexpr double kMinMode = 0.1;
inline constexpr double kLn2 = 0.69314718055994530942;
using Complex = std::complex<double>;

[[nodiscard]] inline double centsRatio(double cents) noexcept {
  return dsp::portableExp(cents * (kLn2 / 1200.0));
}

[[nodiscard]] inline Complex oscillator(double angle) noexcept {
  return {dsp::portableCos(angle), dsp::portableSin(angle)};
}

[[nodiscard]] inline double phaseDifference(Complex position) noexcept {
  const auto x = std::abs(position.real());
  const auto y = std::abs(position.imag());
  if (x == 0.0 && y == 0.0)
    return 0.0;
  auto ratio = std::min(x, y) / std::max(x, y);
  double base = 0.0;
  if (ratio > 0.4142135623730950488) {
    ratio = (ratio - 1.0) / (ratio + 1.0);
    base = 0.25 * dsp::kPi;
  }
  const auto square = ratio * ratio;
  auto series = 1.0 / 23.0;
  for (std::int32_t order = 10; order >= 0; --order)
    series = 1.0 / (2 * order + 1) - square * series;
  auto angle = base + ratio * series;
  if (y > x)
    angle = 0.5 * dsp::kPi - angle;
  if (position.real() < 0.0)
    angle = dsp::kPi - angle;
  return position.imag() < 0.0 ? -angle : angle;
}

using ClusterVector = std::array<Complex, kClusterMembers>;
using ClusterMatrix = std::array<ClusterVector, kClusterMembers>;

struct Moments {
  Complex constant{};
  Complex linear{};
  Complex quadratic{};

  void add(std::uint32_t offset, Complex sample) noexcept {
    const auto localTime = static_cast<double>(offset) - (kCoreHop - 1u) * 0.5;
    constant += sample;
    linear += localTime * sample;
    quadratic += (localTime * localTime) * sample;
  }
};

template <std::uint32_t Hops> class MomentWindow final {
public:
  static_assert(Hops % 2 == 0);

  explicit MomentWindow(bool blackmanHarris) noexcept {
    const auto value = [blackmanHarris](double time) {
      const auto angle = time * (2.0 * dsp::kPi / (Hops * kCoreHop));
      if (blackmanHarris) {
        return 0.35875 - 0.48829 * dsp::portableCos(angle) +
               0.14128 * dsp::portableCos(2.0 * angle) - 0.01168 * dsp::portableCos(3.0 * angle);
      }
      return 0.5 - 0.5 * dsp::portableCos(angle);
    };
    double sum = 0.0;
    for (std::uint32_t hop = 0; hop < Hops; ++hop) {
      const auto centre = static_cast<double>(hop * kCoreHop) + (kCoreHop - 1u) * 0.5;
      const auto current = value(centre);
      const auto previous = value(centre - 0.5);
      const auto next = value(centre + 0.5);
      weights_[hop] = {current, next - previous, 2.0 * (next - 2.0 * current + previous)};
      sum += current;
    }
    for (auto &row : weights_) {
      for (auto &weight : row)
        weight /= sum * kCoreHop;
    }
  }

  template <typename Read>
  [[nodiscard]] Complex measure(std::int64_t centre, Read read) const noexcept {
    Complex result{};
    for (std::uint32_t hop = 0; hop < Hops; ++hop)
      accumulate(result, weights_[hop], read(centre - Hops / 2u + hop));
    return result;
  }

  template <typename Read>
  [[nodiscard]] std::array<Complex, 2> measureStereo(std::int64_t centre,
                                                     Read read) const noexcept {
    std::array<Complex, 2> result{};
    for (std::uint32_t hop = 0; hop < Hops; ++hop) {
      const auto &moment = read(centre - Hops / 2u + hop);
      accumulate(result[0], weights_[hop], moment[0]);
      accumulate(result[1], weights_[hop], moment[1]);
    }
    return result;
  }

private:
  static void accumulate(Complex &result, const std::array<double, 3> &weights,
                         const Moments &moment) noexcept {
    result += weights[0] * moment.constant;
    result += weights[1] * moment.linear;
    result += weights[2] * moment.quadratic;
  }

  std::array<std::array<double, 3>, Hops> weights_{};
};

struct FitLane {
  double maximum = 0.0;
  double total = 0.0;
  double weighted = 0.0;

  [[nodiscard]] double observe(double amplitude, double deviation, bool eligible) noexcept {
    if (!eligible)
      return 0.0;
    maximum = amplitude > maximum ? amplitude : maximum;
    if (amplitude <= 0.05 * maximum || std::abs(deviation) >= 60.0)
      return 0.0;
    const auto weight = amplitude * amplitude;
    total += weight;
    weighted += weight * deviation;
    return weight;
  }
};

struct FrequencyFit {
  std::array<double, kNotePartials> offsets{};
  double common = 0.0;
};

inline void refineTrial(std::array<double, kNotePartials> &cents,
                        const std::array<double, kNotePartials> &energy,
                        const std::array<double, kNotePartials> &moment, std::uint32_t count,
                        bool adopted) noexcept {
  const auto maximum = *std::max_element(energy.begin(), energy.begin() + count);
  const auto minimum = 1.0e-4 * maximum;
  std::array<double, kNotePartials> measured{};
  std::array<bool, kNotePartials> used{};
  std::uint32_t usable = 0u;
  for (std::uint32_t i = 0; i < count; ++i) {
    measured[i] = moment[i] / std::max(energy[i], 1.0e-300);
    const auto delta = std::abs(measured[i] - cents[i]);
    used[i] = energy[i] > minimum && delta < (adopted ? 15.0 : 40.0);
    usable += used[i] ? 1u : 0u;
    if (adopted && used[i] && delta > 5.0)
      cents[i] = measured[i];
  }
  if (adopted || usable < 4u)
    return;
  double intercept = 0.0;
  double slope = 0.0;
  for (unsigned iteration = 0; iteration < 3u; ++iteration) {
    double sumK2 = 0.0, sumK4 = 0.0, sumCents = 0.0, sumWeighted = 0.0;
    for (std::uint32_t i = 0; i < count; ++i) {
      if (!used[i])
        continue;
      const auto k = static_cast<double>(i + 1u);
      const auto k2 = k * k;
      sumK2 += k2;
      sumK4 += k2 * k2;
      sumCents += measured[i];
      sumWeighted += k2 * measured[i];
    }
    const auto determinant = usable * sumK4 - sumK2 * sumK2;
    intercept = (sumK4 * sumCents - sumK2 * sumWeighted) / determinant;
    slope = (usable * sumWeighted - sumK2 * sumCents) / determinant;
    std::array<double, kNotePartials> residual{}, ordered{};
    std::uint32_t orderedCount = 0u;
    for (std::uint32_t i = 0; i < count; ++i) {
      const auto k = static_cast<double>(i + 1u);
      residual[i] = std::abs(measured[i] - (intercept + slope * k * k));
      if (used[i])
        ordered[orderedCount++] = residual[i];
    }
    std::sort(ordered.begin(), ordered.begin() + orderedCount);
    const auto median = 0.5 * (ordered[(orderedCount - 1u) / 2u] + ordered[orderedCount / 2u]);
    const auto threshold = std::max(3.0, 2.5 * median);
    std::array<bool, kNotePartials> replacement{};
    std::uint32_t replacementCount = 0u;
    for (std::uint32_t i = 0; i < count; ++i) {
      replacement[i] = energy[i] > minimum && residual[i] < threshold;
      replacementCount += replacement[i] ? 1u : 0u;
    }
    if (replacementCount < 4u || replacement == used)
      break;
    used = replacement;
    usable = replacementCount;
  }
  for (std::uint32_t i = 0; i < count; ++i) {
    const auto k = static_cast<double>(i + 1u);
    const auto replacement = intercept + slope * k * k;
    if (std::abs(replacement - cents[i]) > 5.0)
      cents[i] = replacement;
  }
}

[[nodiscard]] inline FrequencyFit
fitFrequencies(const std::array<FitLane, kNotePartials> &lanes,
               const std::array<double, kNotePartials> &deviations,
               const std::array<double, kNotePartials> &weights,
               const std::array<double, kNotePartials> &prior, std::uint32_t count,
               double previousCommon) noexcept {
  constexpr double tiny = 1.0e-300;
  std::array<double, kNotePartials> used{};
  std::array<double, kNotePartials> harmonicSquared{};
  FrequencyFit out;
  double maxWeight = tiny;
  for (std::uint32_t j = 0; j < count; ++j)
    maxWeight = std::max(maxWeight, lanes[j].total);
  double total = 0.0, weighted = 0.0, sumK2 = 0.0, sumK4 = 0.0, weightedK2 = 0.0;
  std::uint32_t usable = 0u;
  for (std::uint32_t j = 0; j < count; ++j) {
    const auto k = static_cast<double>(j + 1u);
    const auto k2 = k * k;
    harmonicSquared[j] = k2;
    if (lanes[j].total > 1.0e-9 * maxWeight) {
      const auto weight = std::sqrt(lanes[j].total);
      const auto offset = lanes[j].weighted / std::max(lanes[j].total, tiny);
      used[j] = weight;
      out.offsets[j] = offset;
      total += weight;
      weighted += weight * offset;
      sumK2 += weight * k2;
      sumK4 += weight * k2 * k2;
      weightedK2 += weight * offset * k2;
      ++usable;
    }
  }
  const auto constant = total > 0.0 ? weighted / total : 0.0;
  double slope = 0.0;
  double origin = constant;
  const auto determinant = total * sumK4 - sumK2 * sumK2;
  if (usable >= 4u && determinant > 1.0e-6 * (total * sumK4 + tiny)) {
    const auto intercept = (sumK4 * weighted - sumK2 * weightedK2) / determinant;
    const auto gradient = (total * weightedK2 - sumK2 * weighted) / determinant;
    double constantError = 0.0, curvatureError = 0.0;
    for (std::uint32_t j = 0; j < count; ++j) {
      const auto k2 = harmonicSquared[j];
      const auto value = out.offsets[j];
      const auto weight = used[j];
      const auto leaveOneOut = (weighted - weight * value) / std::max(total - weight, tiny);
      const auto e1 = value - leaveOneOut;
      const auto leverage = weight * (sumK4 - 2.0 * k2 * sumK2 + k2 * k2 * total) / determinant;
      const auto e2 = (value - (intercept + gradient * k2)) / std::max(1.0 - leverage, 1.0e-3);
      constantError += weight * e1 * e1;
      curvatureError += weight * e2 * e2;
    }
    if (curvatureError < 0.5 * constantError) {
      origin = intercept;
      slope = gradient;
    }
  }
  double commonWeight = 0.0, commonOffset = 0.0;
  for (std::uint32_t j = 0; j < count; ++j) {
    const auto weight = weights[j] * harmonicSquared[j];
    commonWeight += weight;
    commonOffset += weight * (deviations[j] - out.offsets[j]);
    if (used[j] == 0.0)
      out.offsets[j] = usable > 0u ? origin + slope * harmonicSquared[j] : prior[j];
  }
  out.common = commonWeight > 0.0 ? commonOffset / commonWeight : previousCommon;
  return out;
}

inline void rotateGram(ClusterMatrix &matrix, ClusterMatrix &basis, std::uint32_t size,
                       std::uint32_t p, std::uint32_t q) noexcept {
  const auto off = matrix[p][q];
  const auto magnitude = std::sqrt(std::norm(off));
  if (magnitude < 1.0e-12)
    return;
  const auto phase = off / magnitude;
  const auto conjugate = std::conj(phase);
  const auto angle = (matrix[q][q].real() - matrix[p][p].real()) / (2.0 * magnitude);
  const auto tangent =
      (angle >= 0.0 ? 1.0 : -1.0) / (std::abs(angle) + std::sqrt(1.0 + angle * angle));
  const auto cosine = 1.0 / std::sqrt(1.0 + tangent * tangent);
  const auto sine = tangent * cosine;
  for (std::uint32_t k = 0; k < size; ++k) {
    const auto left = matrix[k][p];
    const auto right = matrix[k][q];
    matrix[k][p] = cosine * left - sine * conjugate * right;
    matrix[k][q] = sine * phase * left + cosine * right;
  }
  for (std::uint32_t k = 0; k < size; ++k) {
    const auto left = matrix[p][k];
    const auto right = matrix[q][k];
    matrix[p][k] = cosine * left - sine * phase * right;
    matrix[q][k] = sine * conjugate * left + cosine * right;
  }
  for (std::uint32_t k = 0; k < size; ++k) {
    const auto left = basis[k][p];
    const auto right = basis[k][q];
    basis[k][p] = cosine * left - sine * conjugate * right;
    basis[k][q] = sine * phase * left + cosine * right;
  }
}

inline void sweepGram(ClusterMatrix &matrix, ClusterMatrix &basis, std::uint32_t size) noexcept {
  for (std::uint32_t p = 0; p + 1 < size; ++p) {
    for (std::uint32_t q = p + 1; q < size; ++q)
      rotateGram(matrix, basis, size, p, q);
  }
}

struct GramModes {
  ClusterMatrix basis{};
  std::array<double, kClusterMembers> values{};
};

[[nodiscard]] inline GramModes diagonalizeGram(const ClusterMatrix &gram,
                                               std::uint32_t size) noexcept {
  auto work = gram;
  ClusterMatrix basis{};
  for (std::uint32_t i = 0; i < size; ++i)
    basis[i][i] = 1.0;
  for (std::uint32_t sweep = 0; sweep < 16; ++sweep) {
    double residual = 0.0;
    for (std::uint32_t i = 0; i < size; ++i) {
      for (std::uint32_t j = i + 1; j < size; ++j)
        residual += std::norm(work[i][j]);
    }
    if (residual < 1.0e-24)
      break;
    sweepGram(work, basis, size);
  }
  std::array<std::uint32_t, kClusterMembers> order{};
  for (std::uint32_t i = 0; i < size; ++i) {
    auto index = i;
    while (index > 0u && work[order[index - 1u]][order[index - 1u]].real() > work[i][i].real()) {
      order[index] = order[index - 1u];
      --index;
    }
    order[index] = i;
  }
  GramModes out;
  for (std::uint32_t i = 0; i < size; ++i) {
    out.values[i] = work[order[i]][order[i]].real();
    for (std::uint32_t j = 0; j < size; ++j)
      out.basis[j][i] = basis[j][order[i]];
  }
  return out;
}

class GramSolve final {
public:
  void prepare(ClusterMatrix gram, std::uint32_t size, bool restart) noexcept {
    size_ = size;
    bool checkModes = restart;
    for (std::uint32_t i = 0; i < size && !checkModes; ++i) {
      double offDiagonal = 0.0;
      for (std::uint32_t j = 0; j < size; ++j) {
        if (i != j)
          offDiagonal += std::sqrt(std::norm(gram[i][j]));
      }
      checkModes = offDiagonal > 1.0;
    }
    if (checkModes) {
      const auto modes = diagonalizeGram(gram, size);
      if (restart)
        basis_ = modes.basis;
      for (std::uint32_t column = 0; column < size; ++column) {
        const auto eigenvalue = modes.values[column];
        if (eigenvalue >= 0.0)
          continue;
        // An invalid mode represents no coupled information. Unit gain
        // restores the uncoupled response without suppressing valid modes.
        for (std::uint32_t row = 0; row < size; ++row) {
          for (std::uint32_t col = 0; col < size; ++col)
            gram[row][col] +=
                (1.0 - eigenvalue) * modes.basis[row][column] * std::conj(modes.basis[col][column]);
        }
      }
    }
    ClusterMatrix product{};
    ClusterMatrix rotated{};
    for (std::uint32_t i = 0; i < size; ++i) {
      for (std::uint32_t j = 0; j < size; ++j) {
        for (std::uint32_t k = 0; k < size; ++k)
          product[i][j] += gram[i][k] * basis_[k][j];
      }
    }
    for (std::uint32_t i = 0; i < size; ++i) {
      for (std::uint32_t j = 0; j < size; ++j) {
        for (std::uint32_t k = 0; k < size; ++k)
          rotated[i][j] += std::conj(basis_[k][i]) * product[k][j];
      }
    }
    sweepGram(rotated, basis_, size);
    for (std::uint32_t i = 0; i < size; ++i)
      diagonal_[i] = std::max(rotated[i][i].real(), kMinMode);
  }

  [[nodiscard]] ClusterVector solve(const ClusterVector &rhs) const noexcept {
    ClusterVector intermediate{};
    for (std::uint32_t i = 0; i < size_; ++i) {
      for (std::uint32_t j = 0; j < size_; ++j)
        intermediate[i] += std::conj(basis_[j][i]) * rhs[j];
      intermediate[i] /= diagonal_[i];
    }
    ClusterVector result{};
    for (std::uint32_t j = 0; j < size_; ++j) {
      for (std::uint32_t i = 0; i < size_; ++i)
        result[j] += basis_[j][i] * intermediate[i];
    }
    return result;
  }

private:
  ClusterMatrix basis_{};
  std::array<double, kClusterMembers> diagonal_{};
  std::uint32_t size_ = 0u;
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
