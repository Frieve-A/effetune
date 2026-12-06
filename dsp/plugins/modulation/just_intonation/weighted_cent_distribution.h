#ifndef EFFETUNE_JUST_INTONATION_WEIGHTED_CENT_DISTRIBUTION_H
#define EFFETUNE_JUST_INTONATION_WEIGHTED_CENT_DISTRIBUTION_H

#include <cstdint>
#include <limits>
#include <memory>
#include <new>

namespace effetune::plugins::modulation::just_intonation {

// An order-statistic AVL tree retains the exact float32 tuning observations.
// Accepted probabilities lie in [0.5, 1], so their weights are exact Q24 values.
class WeightedCentDistribution final {
public:
  [[nodiscard]] bool prepare() noexcept {
    if (!nodes_) {
      nodes_.reset(new (std::nothrow) Node[kCapacity]);
    }
    reset();
    return nodes_ != nullptr;
  }

  void reset() noexcept {
    root_ = kMissing;
    used_ = 0u;
    observations_ = 0u;
    saturated_ = false;
  }

  [[nodiscard]] bool add(float cents, float probability) noexcept {
    const auto weight = static_cast<std::uint64_t>(static_cast<double>(probability) * 16777216.0);
    if (saturated_ || weight > std::numeric_limits<std::uint64_t>::max() - weightOf(root_)) {
      saturated_ = true;
      return false;
    }
    bool inserted = false;
    root_ = insert(root_, cents, weight, inserted);
    if (inserted) {
      ++observations_;
    } else {
      // Preserve the last exact distribution once an observation cannot fit.
      saturated_ = true;
    }
    return inserted;
  }

  [[nodiscard]] std::uint64_t observations() const noexcept { return observations_; }
  [[nodiscard]] bool saturated() const noexcept { return saturated_; }

  [[nodiscard]] float median() const noexcept {
    const auto total = weightOf(root_);
    auto target = (total >> 1u) + (total & 1u);
    auto index = root_;
    while (index != kMissing) {
      const auto &node = nodes_[index];
      const auto below = weightOf(node.left);
      if (target <= below) {
        index = node.left;
      } else if (target - below <= node.weight) {
        return node.cents;
      } else {
        target -= below + node.weight;
        index = node.right;
      }
    }
    return 0.0f;
  }

private:
  static constexpr std::uint32_t kMissing = std::numeric_limits<std::uint32_t>::max();
  static constexpr std::uint32_t kCapacity = 262144u;

  struct Node {
    std::uint64_t weight;
    std::uint64_t subtree;
    float cents;
    std::uint32_t left;
    std::uint32_t right;
    int height;
  };

  [[nodiscard]] int heightOf(std::uint32_t index) const noexcept {
    return index == kMissing ? 0 : nodes_[index].height;
  }

  [[nodiscard]] std::uint64_t weightOf(std::uint32_t index) const noexcept {
    return index == kMissing ? 0u : nodes_[index].subtree;
  }

  void update(std::uint32_t index) noexcept {
    auto &node = nodes_[index];
    const int left = heightOf(node.left);
    const int right = heightOf(node.right);
    node.height = 1 + (left > right ? left : right);
    node.subtree = node.weight + weightOf(node.left) + weightOf(node.right);
  }

  [[nodiscard]] std::uint32_t rotateLeft(std::uint32_t index) noexcept {
    auto &node = nodes_[index];
    const auto upper = node.right;
    node.right = nodes_[upper].left;
    nodes_[upper].left = index;
    update(index);
    update(upper);
    return upper;
  }

  [[nodiscard]] std::uint32_t rotateRight(std::uint32_t index) noexcept {
    auto &node = nodes_[index];
    const auto upper = node.left;
    node.left = nodes_[upper].right;
    nodes_[upper].right = index;
    update(index);
    update(upper);
    return upper;
  }

  [[nodiscard]] std::uint32_t insert(std::uint32_t index, float cents, std::uint64_t weight,
                                     bool &inserted) noexcept {
    if (index == kMissing) {
      if (used_ == kCapacity) {
        return index;
      }
      nodes_[used_] = Node{weight, weight, cents, kMissing, kMissing, 1};
      inserted = true;
      return used_++;
    }

    auto &node = nodes_[index];
    if (cents < node.cents) {
      node.left = insert(node.left, cents, weight, inserted);
    } else if (cents > node.cents) {
      node.right = insert(node.right, cents, weight, inserted);
    } else {
      node.weight += weight;
      inserted = true;
    }
    if (!inserted) {
      return index;
    }

    update(index);
    const auto balance = heightOf(node.left) - heightOf(node.right);
    if (balance > 1) {
      const auto &child = nodes_[node.left];
      if (heightOf(child.right) > heightOf(child.left)) {
        node.left = rotateLeft(node.left);
      }
      return rotateRight(index);
    }
    if (balance < -1) {
      const auto &child = nodes_[node.right];
      if (heightOf(child.left) > heightOf(child.right)) {
        node.right = rotateRight(node.right);
      }
      return rotateLeft(index);
    }
    return index;
  }

  std::unique_ptr<Node[]> nodes_;
  std::uint32_t root_ = kMissing;
  std::uint32_t used_ = 0u;
  std::uint64_t observations_ = 0u;
  bool saturated_ = false;
};

} // namespace effetune::plugins::modulation::just_intonation

#endif
