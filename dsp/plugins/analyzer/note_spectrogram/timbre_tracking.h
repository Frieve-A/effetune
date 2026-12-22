#pragma once
#include <cstdint>

namespace effetune::plugins::analyzer {
// Keep classification intervals separate from the player's hold and retrigger decisions.
class TimbreTracking final {
public:
  struct Decision {
    bool start = false, end = false, weakRepeat = false, colorStart = false, colorEnd = false;
    float startOffset = 0.F;
    std::uint8_t releaseLead = 0u;
  };
  void reset() noexcept { *this = {}; }
  bool active() const noexcept { return active_; }
  Decision step(float probability, float onset, bool prime, bool range, float sustain, float ending,
                float immediateLogit) noexcept {
    const auto support = range ? .15F * probability + .85F * sustain : probability;
    const bool peak = previous_ >= before_previous_ && previous_ > onset;
    const bool attack = peak && previous_ >= (active_ ? .55F : .60F) &&
                        previous_ - valley_ >= .35F && support >= .33F;
    const bool present =
        !active_ && !blocked_ && (range ? support >= .975F && onset < .35F : probability >= .5F);
    Decision result;
    if (age_ < 9u)
      ++age_;
    if (prime) {
      blocked_ = probability >= .5F;
    } else if ((!range || age_ >= 5u) && (attack || present)) {
      result.weakRepeat = active_ && age_ > 8u && previous_ < .75F;
      if (attack) {
        // The previous score is a confirmed local maximum. Interpolate within
        // the existing half-hop reservation and damp the triangular estimate.
        const float shoulder = onset < before_previous_ ? onset : before_previous_;
        result.startOffset = .4375F * (onset - before_previous_) / (previous_ - shoulder);
      }
      result.start = active_ = true;
      blocked_ = false;
      age_ = 0u;
    } else if (support < (range ? .35F : .4F)) {
      result.end = active_;
      active_ = blocked_ = false;
    }
    // Confirm a predicted release only if support has fallen during the existing hold.
    if (!result.start && (result.end || active_)) {
      if (early_ && support < .65F)
        result.releaseLead = 2u;
      else if (recent_ && result.end)
        result.releaseLead = 1u;
    }
    // The display must cover a confirmed F0 even while playback waits for a peak.
    if (colorAge_ < 5u)
      ++colorAge_;
    const float colorSupport = range ? .55F * probability + .45F * sustain : probability;
    const bool colorPeak = peak && previous_ >= .63F && previous_ - valley_ >= .40F &&
                           colorSupport >= .30F && colorAge_ >= 4u;
    const bool colorPresent =
        !colorActive_ && !blocked_ &&
        (probability >= .5F || (range && colorSupport >= .55F && onset < .60F));
    if (!prime && (colorPeak || colorPresent)) {
      result.colorStart = colorActive_ = true;
      colorAge_ = 0u;
    } else if (probability < .5F && colorSupport < (range ? .35F : .40F)) {
      result.colorEnd = colorActive_;
      colorActive_ = false;
    }
    // End a fading interval only when the newest pitch probability is also below .45.
    if (colorActive_ && range && probability < .5F && colorAge_ >= 5u && colorSupport < .65F &&
        ending > .375F && immediateLogit < -.2006707F) {
      result.colorEnd = true;
      colorActive_ = false;
    }
    early_ = active_ && !result.start && recent_;
    recent_ = active_ && range && !result.start && support < .80F && ending > .30F;
    if (peak || onset < valley_)
      valley_ = onset;
    before_previous_ = previous_;
    previous_ = onset;
    return result;
  }

private:
  float before_previous_ = 0.0F, previous_ = 0.0F, valley_ = 1.0F;
  std::uint8_t age_ = 9u;
  bool colorActive_ = false;
  std::uint8_t colorAge_ = 5u;
  bool active_ = false, blocked_ = false, recent_ = false, early_ = false;
};
} // namespace effetune::plugins::analyzer
