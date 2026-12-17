#ifndef EFFETUNE_JUST_INTONATION_GROUP_H
#define EFFETUNE_JUST_INTONATION_GROUP_H

#include "just_intonation_core.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <new>
#include <span>
#include <tuple>

namespace effetune::plugins::modulation::just_intonation {

struct GroupLane {
  PartialId id{};
  double gate = 0.0;
  double ownRate = 0.0;
  double phaseBeforeCurrent = 0.0;
  double sortStart = 0.0;
  std::uint8_t midi = 0u;
  CoreTick publication = 0u;
  double commonInputRate = 0.0;
  double previousPower = 0.0;
};

struct GroupEdge {
  std::uint16_t first = 0u;
  std::uint16_t second = 0u;
  double coherence = 0.0;
};

struct GroupResult {
  double rate = 0.0;
  // Increment to the already committed phase offset.
  double joinOffset = 0.0;
};

class GroupPhase final {
public:
  [[nodiscard]] bool prepare() noexcept {
    if (!pairs_) {
      pairs_.reset(new (std::nothrow) Pair[kPairCapacity]);
    }
    if (!usedBuckets_) {
      usedBuckets_.reset(new (std::nothrow) std::uint16_t[kPairCapacity]);
    }
    reset();
    return pairs_ != nullptr && usedBuckets_ != nullptr;
  }

  void reset() noexcept {
    if (pairs_) {
      std::fill_n(pairs_.get(), kPairCapacity, Pair{});
    }
    previousCount_ = 0u;
    usedCount_ = 0u;
  }

  void retire(NoteId note) noexcept {
    std::size_t i = 0u;
    while (i < usedCount_) {
      auto &pair = pairs_[usedBuckets_[i]];
      if (pair.first >> 16u == note || pair.second >> 16u == note) {
        pair = {};
        pair.first = kRemoved;
        usedBuckets_[i] = usedBuckets_[--usedCount_];
      } else {
        ++i;
      }
    }
  }

  [[nodiscard]] bool apply(std::span<const GroupLane> lanes, std::span<const GroupEdge> edges,
                           std::span<GroupResult> output) noexcept {
    if (output.size() != lanes.size()) {
      return false;
    }
    for (std::size_t i = 0u; i < lanes.size(); ++i) {
      output[i] = {lanes[i].ownRate, 0.0};
    }
    if (!pairs_ || !usedBuckets_ || lanes.size() > kLaneCapacity) {
      previousCount_ = 0u;
      return false;
    }
    if (edges.empty()) {
      previousCount_ = 0u;
      return true;
    }

    for (std::uint16_t i = 0u; i < lanes.size(); ++i) {
      parent_[i] = i;
      order_[i] = i;
      sum_[i] = {};
    }
    bool coherent = false;
    for (const auto &edge : edges) {
      if (edge.first >= lanes.size() || edge.second >= lanes.size() || edge.first == edge.second ||
          !std::isfinite(edge.coherence)) {
        continue;
      }
      const auto a = key(lanes[edge.first].id);
      const auto b = key(lanes[edge.second].id);
      auto *pair = findPair(std::min(a, b), std::max(a, b));
      if (pair == nullptr) {
        previousCount_ = 0u;
        return false;
      }
      if (pair->observe(edge.coherence)) {
        parent_[find(edge.first)] = find(edge.second);
        coherent = true;
      }
    }
    if (!coherent) {
      previousCount_ = 0u;
      return true;
    }

    std::sort(order_.begin(), order_.begin() + lanes.size(),
              [&](auto a, auto b) { return sortKey(lanes[a]) < sortKey(lanes[b]); });
    for (const auto index : std::span{order_.data(), lanes.size()}) {
      const auto &lane = lanes[index];
      auto &sum = sum_[find(index)];
      sum.rate += lane.gate * lane.commonInputRate;
      sum.gate += lane.gate;
      // Keep the phase of the strongest ongoing partial when groups merge.
      if (sum.members == 0u || lane.previousPower > lanes[sum.ref].previousPower) {
        sum.ref = index;
      }
      ++sum.members;
    }

    std::size_t count = 0u;
    for (std::uint16_t i = 0u; i < lanes.size(); ++i) {
      const auto group = find(i);
      const auto &sum = sum_[group];
      if (sum.members < 2u) {
        continue;
      }
      output[i].rate = sum.gate > 1e-6 ? sum.rate / sum.gate : 0.0;
      const auto memberKey = key(lanes[i].id);
      const auto referenceKey = key(lanes[sum.ref].id);
      if (i != sum.ref && !previouslyTogether(memberKey, referenceKey)) {
        output[i].joinOffset = lanes[sum.ref].phaseBeforeCurrent - lanes[i].phaseBeforeCurrent;
      }
      next_[count++] = {memberKey, group};
    }
    std::sort(next_.begin(), next_.begin() + count,
              [](const auto &a, const auto &b) { return a.key < b.key; });
    std::copy_n(next_.begin(), count, previous_.begin());
    previousCount_ = count;
    return true;
  }

private:
  static constexpr std::size_t kLaneCapacity = 192u;
  static constexpr std::size_t kPairCapacity = 65536u;
  static constexpr std::uint64_t kRemoved = 1u;
  // Lock rotations when roughly half the windowed power is shared. Independent
  // rotations of unresolved partials can cancel a sustained note.
  static constexpr double kCoherent = 0.7;

  struct Pair {
    std::uint64_t first = 0u, second = 0u;
    std::uint64_t lowCount = 0u, highCount = 0u;
    double largestLow = -std::numeric_limits<double>::infinity();
    double smallestHigh = std::numeric_limits<double>::infinity();

    [[nodiscard]] bool observe(double coherence) noexcept {
      if (coherence > kCoherent) {
        ++highCount;
        smallestHigh = std::min(smallestHigh, coherence);
      } else {
        ++lowCount;
        largestLow = std::max(largestLow, coherence);
      }
      // Only the two middle values are needed on an even split.
      return highCount == lowCount ? (largestLow + smallestHigh) / 2.0 > kCoherent
                                   : highCount > lowCount;
    }
  };

  struct Previous {
    std::uint64_t key = 0u;
    std::uint16_t group = 0u;
  };

  struct Sum {
    double rate = 0.0;
    double gate = 0.0;
    std::uint16_t ref = 0u;
    std::uint16_t members = 0u;
  };

  [[nodiscard]] static std::tuple<double, std::uint8_t, CoreTick, NoteId, std::uint16_t>
  sortKey(const GroupLane &lane) noexcept {
    return std::tuple{lane.sortStart, lane.midi, lane.publication, lane.id.noteId,
                      lane.id.harmonic};
  }

  [[nodiscard]] static std::uint64_t key(PartialId id) noexcept {
    return static_cast<std::uint64_t>(id.noteId) << 16u | id.harmonic;
  }

  [[nodiscard]] static std::size_t bucket(std::uint64_t first, std::uint64_t second) noexcept {
    auto hash = (first * 0x9e3779b97f4a7c15ULL) ^ (second * 0xd6e8feb86659fd93ULL);
    hash ^= hash >> 31u;
    hash *= 0x94d049bb133111ebULL;
    hash ^= hash >> 31u;
    return static_cast<std::size_t>(hash) & (kPairCapacity - 1u);
  }

  [[nodiscard]] Pair *findPair(std::uint64_t first, std::uint64_t second) noexcept {
    if (first <= kRemoved) {
      return nullptr;
    }
    auto index = bucket(first, second);
    Pair *removed = nullptr;
    for (std::size_t inspected = 0u; inspected < kPairCapacity; ++inspected) {
      auto &pair = pairs_[index];
      if (pair.first == first && pair.second == second) {
        return &pair;
      }
      if (pair.first == kRemoved && removed == nullptr) {
        removed = &pair;
      }
      if (pair.first == 0u) {
        if (removed == nullptr) {
          removed = &pair;
        }
        break;
      }
      index = (index + 1u) & (kPairCapacity - 1u);
    }
    if (removed != nullptr) {
      *removed = Pair{first, second};
      usedBuckets_[usedCount_++] = static_cast<std::uint16_t>(removed - pairs_.get());
    }
    return removed;
  }

  [[nodiscard]] std::uint16_t find(std::uint16_t index) noexcept {
    while (parent_[index] != index) {
      parent_[index] = parent_[parent_[index]];
      index = parent_[index];
    }
    return index;
  }

  [[nodiscard]] const Previous *previous(std::uint64_t member) const noexcept {
    const auto end = previous_.begin() + previousCount_;
    const auto found = std::lower_bound(previous_.begin(), end, member,
                                        [](const auto &a, auto b) { return a.key < b; });
    return found != end && found->key == member ? &*found : nullptr;
  }

  [[nodiscard]] bool previouslyTogether(std::uint64_t first, std::uint64_t second) const noexcept {
    const auto *a = previous(first);
    const auto *b = previous(second);
    return a != nullptr && b != nullptr && a->group == b->group;
  }

  std::unique_ptr<Pair[]> pairs_;
  std::unique_ptr<std::uint16_t[]> usedBuckets_;
  std::array<std::uint16_t, kLaneCapacity> order_{}, parent_{};
  std::array<Sum, kLaneCapacity> sum_{};
  std::array<Previous, kLaneCapacity> previous_{}, next_{};
  std::size_t previousCount_ = 0u;
  std::size_t usedCount_ = 0u;
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
