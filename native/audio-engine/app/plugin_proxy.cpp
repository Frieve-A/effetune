#include "plugin_proxy.h"
#include "effetune/kernel.h"
#include "engine.h"
#include "host/deadline_clock.h"
#include "host/plugin_roles.h"
// The tempo map SoundFont Player evaluates, so a VST 3 instrument sees the same transport.
#include "others/sfz/midi_transport_map.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <set>
#include <string_view>
#include <thread>
#include <utility>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace effetune::audio {
namespace {
using Object = JsonValue::Object;
using Phase = PluginHostNode::Phase;
namespace sfz = effetune::plugins::others::sfz;
constexpr std::uint32_t kParamsHash = 0x56535433; // 'VST3'
// H-11 limits. A restart that crashes this often within the window stops the node.
constexpr std::size_t kCrashLimit = 3;
constexpr auto kCrashWindow = std::chrono::seconds(60);
// An audio request must be answered within kStallLimit. The host's main thread stops beating
// whenever it waits on the plug-in (loading, a state, an editor), so it gets kLoadStallLimit.
constexpr auto kStallLimit = std::chrono::seconds(3);
constexpr auto kLoadStallLimit = std::chrono::seconds(20);
// How often the wait for an answer, which has no deadline, checks the stall limit.
constexpr std::int64_t kStallCheckNs = 100'000'000;
// The channel state an instrument proxy keeps per MIDI channel: CC 0-127, then channel
// pressure, pitch bend and program. -1 is a value the proxy has not seen.
constexpr std::uint32_t kPressureSlot = 128, kBendSlot = 129, kProgramSlot = 130;
constexpr std::uint32_t kStateSlots = 131;
// Below this output peak a released instrument counts as silent (VOICES).
constexpr float kSilence = 1e-5f;

constexpr std::uint32_t midiMessage(std::uint32_t status, std::uint32_t data1,
                                    std::uint32_t data2 = 0) noexcept {
  return status | data1 << 8 | data2 << 16;
}

bool systemResetEvent(const et_midi_event &event) noexcept {
  return event.message == 0u && event.flags == ET_MIDI_SYSTEM_RESET &&
         event.note_id >= ET_MIDI_SYSTEM_GM && event.note_id <= ET_MIDI_SYSTEM_XG &&
         event.render_frame_low == 0u && event.render_frame_high == 0u;
}

bool drumModeEvent(const et_midi_event &event) noexcept {
  return event.flags == ET_MIDI_DRUM_MODE && (event.message & ~0x00030f00u) == 0u &&
         event.note_id == 0u && event.render_frame_low == 0u && event.render_frame_high == 0u;
}

// Host reports passed on unchanged apart from their renderer-side type.
const char *relayType(const std::string &type) noexcept {
  return type == "params"         ? "pluginHostParams"
         : type == "editorClosed" ? "pluginHostEditorClosed"
         : type == "presetResult" ? "pluginHostPresetResult"
         : type == "presetData"   ? "pluginHostPresetData"
                                  : nullptr;
}

// Engine::createInstance constructs kernels without arguments, so create() hands
// the node to the constructor through this control-thread slot.
std::shared_ptr<PluginHostNode> *constructing = nullptr;

class PluginHostProxy final : public PluginKernel {
public:
  PluginHostProxy() noexcept {
    if (constructing)
      node_ = std::move(*constructing);
  }
  PluginHostProxy(const PluginHostProxy &) = delete;
  PluginHostProxy &operator=(const PluginHostProxy &) = delete;

  void prepare(const PrepareInfo &info) override {
    if (!node_)
      return;
    rate_ = unsigned(info.sampleRate);
    maxFrames_ = info.maxFrames;
    maxChannels_ = info.maxChannels;
    node_->launch.rate = rate_;
    node_->launch.maxFrames = maxFrames_;
    // The engine passes only the channels the node selects (H-24), so the host starts
    // with that width rather than the session's.
    const auto width = node_->channelCount && node_->channelCount <= maxChannels_
                           ? node_->channelCount
                           : maxChannels_;
    node_->launch.channels = width;
    node_->channels.store(width, std::memory_order_relaxed);
    // The dry history covers the largest accepted latency (H-18: L <= rate).
    capacity_ = rate_ + maxFrames_;
    ring_.assign(std::size_t(capacity_) * maxChannels_, 0.f);
    scratch_.assign(std::size_t(maxFrames_) * maxChannels_, 0.f);
    fadeFrames_ = rate_ / 50;
    pending_.clear();
    pending_.reserve(pluginshm::kMaxEvents);
    held_.assign(16 * 128, 0);
    pressed_.assign(16 * 128, 0);
    heldCount_ = 0;
    tail_ = false;
    state_.assign(16 * kStateSlots, -1);
    dirty_.assign(16 * kStateSlots, 0);
    dirtyAny_ = false;
  }
  bool preparedSuccessfully() const noexcept override { return node_ && capacity_; }
  void reset() noexcept override {
    std::memset(ring_.data(), 0, sizeof(float) * ring_.size());
    fadeRemaining_ = 0;
    // H-22, plan 2.6: every kernel reset here is an explicit temporal reset (an offline job's
    // start, reset-on-resume, a node leaving the skipped prefix), so the next block resets the
    // host too. The engine never owns this kernel through a graph, whose reconfiguration would
    // also reset it; the reset after creation reaches a freshly loaded plug-in.
    if (node_)
      resetHost_ = true;
  }
  std::uint32_t latencySamples() const noexcept override {
    return node_->latency.load(std::memory_order_relaxed);
  }
  // An instrument is a MIDI target with the scheduler's flags (H-17, plan 2.3). The
  // scheduler calls these on the audio thread before each block; the validation mirrors
  // SoundFont Player's.
  et_status setMidiEvents(const et_midi_event *events, std::uint32_t count,
                          std::uint32_t generation, std::uint32_t flags) noexcept override {
    if (!instrument())
      return ET_ERR_UNSUPPORTED;
    const bool hydrate = (flags & ET_MIDI_HYDRATE_CHANNEL_STATE) != 0u;
    const bool control = (flags & ET_MIDI_CONTROL_ONLY) != 0u;
    if (count > 4096u || (count && !events) ||
        (flags & ~(255u | ET_MIDI_HYDRATE_CHANNEL_STATE | ET_MIDI_CONTROL_ONLY)) ||
        (!generation && !control) || (hydrate && flags != ET_MIDI_HYDRATE_CHANNEL_STATE) ||
        (control && flags != ET_MIDI_CONTROL_ONLY))
      return ET_ERR_ARGS;
    if (generation_ && generation != generation_ &&
        static_cast<std::int32_t>(generation - generation_) < 0)
      return ET_ERR_STATE;
    const auto transition = flags & (ET_MIDI_RESET | ET_MIDI_PAUSE | ET_MIDI_RESUME |
                                     ET_MIDI_RETIME | ET_MIDI_NATURAL_END);
    if (generation != generation_ && !transition)
      return ET_ERR_STATE;
    for (std::uint32_t i = 0; i < count; ++i) {
      const auto &e = events[i];
      const auto status = e.message & 255u;
      if (e.offset_frames >= maxFrames_ || (i && e.offset_frames < events[i - 1].offset_frames) ||
          (!marker(e) && (status < 0x80u || status >= 0xf0u)) || (e.message & 0xff808000u))
        return ET_ERR_ARGS;
    }
    if (generation != generation_)
      mute_ = solo_ = 0;
    generation_ = generation;
    if (flags & ET_MIDI_RESET) {
      pending_.clear();
      releaseAll(0);
      clock_ = 0;
      running_ = false;
      // PRESERVE_RELEASE lets the released notes ring; a full reset also stops the tails.
      if (!(flags & ET_MIDI_PRESERVE_RELEASE))
        resetHost_ = true;
    }
    if (flags & ET_MIDI_PAUSE)
      releaseAll(0);
    if (flags & ET_MIDI_NATURAL_END)
      finishMidi(0);
    const bool stateOnly = hydrate || control || (flags & ET_MIDI_STATE_ONLY);
    for (std::uint32_t i = 0; i < count; ++i) {
      const auto &e = events[i];
      if (systemResetEvent(e)) {
        releaseAll(stateOnly ? 0 : e.offset_frames);
        systemDefaults();
        // Keep the recognized system profile for backends that receive native SysEx.
        queue(stateOnly ? 0 : e.offset_frames, 0, e.note_id, e.flags);
      } else if (marker(e)) {
        if (e.flags == ET_MIDI_PAUSE) {
          releaseAll(stateOnly ? 0 : e.offset_frames);
        } else if (e.flags == ET_MIDI_REATTACK || e.flags == ET_MIDI_RESUME ||
                   e.flags == ET_MIDI_NATURAL_END) {
          // The marker starts the clock at its frame, as it does for SoundFont Player. The
          // block reports the marker's position, and the clock counts from the marker.
          clock_ = std::uint64_t(e.render_frame_high) << 32 | e.render_frame_low;
          running_ = true;
          startOffset_ = e.offset_frames;
          if (e.flags == ET_MIDI_NATURAL_END)
            finishMidi(stateOnly ? 0 : e.offset_frames);
        }
      } else if (stateOnly || (e.flags & ET_MIDI_STATE_ONLY)) {
        track(e.message, true);
      } else {
        live(e);
      }
    }
    return ET_OK;
  }
  et_status setMidiGain(float gain) noexcept override {
    if (!instrument())
      return ET_ERR_UNSUPPORTED;
    if (!(gain >= 0.f && gain <= 16.f))
      return ET_ERR_ARGS;
    gain_ = gain;
    return ET_OK;
  }
  // A channel that stops being audible releases its notes; one that becomes audible sounds
  // the notes still pressed on it again, as the SoundFont player does (ruling 17).
  et_status setMidiChannelMix(std::uint32_t channel, std::uint32_t action) noexcept override {
    if (!instrument())
      return ET_ERR_UNSUPPORTED;
    if (channel >= 16u || action > ET_MIDI_CHANNEL_SOLO)
      return ET_ERR_ARGS;
    std::uint16_t before = 0;
    for (std::uint32_t each = 0; each < 16u; ++each)
      before |= audible(each) ? std::uint16_t(1u << each) : std::uint16_t(0);
    const auto bit = std::uint16_t(1u << channel);
    if (action == ET_MIDI_CHANNEL_MUTE)
      mute_ |= bit;
    else if (action == ET_MIDI_CHANNEL_UNMUTE)
      mute_ &= std::uint16_t(~bit);
    else if (action == ET_MIDI_CHANNEL_SOLO)
      solo_ |= bit;
    else
      solo_ &= std::uint16_t(~bit);
    for (std::uint32_t each = 0; each < 16u; ++each)
      if (!audible(each))
        release(0, each);
      else if (!(before & (1u << each)))
        retrigger(each);
    return ET_OK;
  }
  et_status setMidiTransportMap(const et_midi_transport_point *points,
                                std::uint32_t count) noexcept override {
    return node_ && node_->instrument ? transportMap_.assign(points, count) : ET_ERR_UNSUPPORTED;
  }
  et_status setMidiTransport(std::uint64_t frame, double seconds, double speed, double duration,
                             std::uint32_t flags) noexcept override {
    if (!instrument())
      return ET_ERR_UNSUPPORTED;
    const sfz::MidiTransportMapping mapping{frame, seconds, speed, duration, flags};
    if (!mapping.valid())
      return ET_ERR_ARGS;
    transportMapping_ = mapping;
    return ET_OK;
  }
  // The proxy keeps no history to replay, so a HISTORY clock completes at once.
  et_status setMidiClock(std::uint64_t frame, std::uint32_t generation,
                         std::uint32_t flags) noexcept override {
    if (!instrument())
      return ET_ERR_UNSUPPORTED;
    if ((flags & ~3u) || flags == 3u)
      return ET_ERR_ARGS;
    if (generation != generation_ || frame < clock_)
      return ET_ERR_STATE;
    clock_ = frame;
    running_ = flags == ET_MIDI_CLOCK_RUNNING;
    return ET_OK;
  }
  std::uint32_t midiState() const noexcept override {
    return heldCount_ || tail_ ? std::uint32_t(ET_MIDI_STATE_VOICES) : 0u;
  }
  std::uint64_t midiClock() const noexcept override { return clock_; }
  std::uint32_t midiGeneration() const noexcept override { return generation_; }

  // Like a built-in effect, a ready host's block is waited for however long it takes; only
  // without a ready host (starting, restarting, reconfiguring, crashed or hung) does the node
  // output the dry signal delayed by the plug-in's latency (H-11). An instrument adds its
  // output to that signal.
  void process(float *audio, std::uint32_t channel_count, std::uint32_t frame_count,
               const ProcessInfo &) noexcept override {
    if (channel_count > maxChannels_ || frame_count > maxFrames_)
      return;
    const std::uint32_t start = ringPos_;
    remember(audio, channel_count, frame_count);
    auto &node = *node_;
    Block block = Block::Dropped;
    // The session width the host starts with can differ from the node's channels.
    if (channel_count != node.channels.load(std::memory_order_relaxed))
      node.observed.store(channel_count, std::memory_order_relaxed);
    else if (node.ready.load(std::memory_order_acquire))
      block = exchange(audio, channel_count, frame_count, start);
    if (node.instrument)
      settle(block, frame_count);
    if (block != Block::Done) {
      fallback(audio, channel_count, frame_count, start);
      fadeRemaining_ = 0;
      return;
    }
    if (node.fadeIn.exchange(false, std::memory_order_acq_rel))
      fadeRemaining_ = fadeFrames_;
    if (fadeRemaining_)
      fadeFromFallback(audio, channel_count, frame_count, start);
  }

  std::uint32_t parameterHash() const noexcept override { return kParamsHash; }
  std::uint32_t parameterFloatCount() const noexcept override { return 0; }
  et_status stageParameters(const float *, std::uint32_t float_count,
                            std::uint32_t params_hash) noexcept override {
    return float_count == 0 && params_hash == kParamsHash ? ET_OK : ET_ERR_ARGS;
  }
  void applyPendingParameters() noexcept override {}

private:
  // What became of a block's MIDI: never reached a host, waits for a busy or pausing one,
  // went to a host that stalled or was stopped before it answered, or came back processed.
  enum class Block { Dropped, Held, Sent, Done };

  bool instrument() const noexcept { return node_ && node_->instrument && capacity_; }

  // One block through the host, waited for until it answers, ends, stalls or the control
  // thread aborts the wait; at most one request is ever outstanding.
  Block exchange(float *audio, std::uint32_t channels, std::uint32_t frames,
                 std::uint32_t start) noexcept {
    auto &node = *node_;
    Block block = Block::Dropped;
    node.inUse.store(true, std::memory_order_seq_cst);
    if (node.ready.load(std::memory_order_seq_cst)) {
      auto &process = *node.process;
      const auto &shm = process.shm();
      auto &header = shm.header();
      if (!process.idle()) {
        block = Block::Held;
      } else {
        for (std::uint32_t channel = 0; channel < channels; ++channel)
          std::memcpy(shm.input(channel), audio + std::size_t(channel) * frames,
                      sizeof(float) * frames);
        header.flags = resetHost_ ? pluginshm::kReset : 0u;
        header.frames = frames;
        header.channels = channels;
        header.eventCount = node.instrument ? writeMidi(shm) : 0u;
        if (!process.submit()) {
          block = Block::Held;
        } else if (!awaitAnswer(node)) {
          resetHost_ = false;
          block = process.ended() ? Block::Dropped : Block::Sent;
        } else if (header.status.load(std::memory_order_acquire) != pluginshm::kReady) {
          // A pausing host copied the block through without the events.
          block = Block::Held;
        } else {
          resetHost_ = false;
          if (node.instrument)
            mixInstrument(audio, shm, channels, frames, start);
          else
            for (std::uint32_t channel = 0; channel < channels; ++channel)
              std::memcpy(audio + std::size_t(channel) * frames, shm.output(channel),
                          sizeof(float) * frames);
          block = Block::Done;
        }
        // The channel state writeMidi took did not reach the plug-in.
        if (block == Block::Held && node.instrument)
          markKnownDirty();
      }
    }
    node.inUse.store(false, std::memory_order_release);
    return block;
  }

  // User ruling 2026-11-29: an exchange has no deadline, live or offline (H-22), only the
  // H-11 stall limit, measured from the request and judged here alone. Offline, a host that
  // reconfigures the plug-in holds the block until it is done, and its main thread may then
  // be loading the module. Live, such a host passes the input through at once, so a late
  // answer there means process() itself hangs.
  static bool awaitAnswer(PluginHostNode &node) noexcept {
    auto &process = *node.process;
    const auto &header = process.shm().header();
    const auto start = PluginHostClock::now();
    for (;;) {
      if (process.await(DeadlineClock::now() + kStallCheckNs))
        return true;
      if (process.ended() || process.aborted())
        return false;
      const auto limit = node.launch.offline && header.status.load(std::memory_order_acquire) ==
                                                    pluginshm::kStarting
                             ? kLoadStallLimit
                             : kStallLimit;
      if (PluginHostClock::now() - start > limit) {
        node.stalled.store(true, std::memory_order_relaxed);
        return false;
      }
    }
  }

  // Writes the channel state the host has not seen, then the block's events, and the
  // transport at the start of the block.
  std::uint32_t writeMidi(const pluginshm::View &shm) noexcept {
    auto *list = shm.eventList();
    const std::uint32_t room = pluginshm::kMaxEvents - std::uint32_t(pending_.size());
    std::uint32_t count = 0;
    if (dirtyAny_) {
      dirtyAny_ = false;
      for (std::uint32_t channel = 0; channel < 16u && !dirtyAny_; ++channel)
        // Program first, then the controllers, pressure and bend.
        for (std::uint32_t step = 0; step < kStateSlots; ++step) {
          const std::uint32_t slot = step ? step - 1 : kProgramSlot;
          const std::size_t index = channel * kStateSlots + slot;
          if (!dirty_[index])
            continue;
          if (count == room) {
            dirtyAny_ = true;
            break;
          }
          dirty_[index] = 0;
          list[count++] = {0, stateMessage(channel, slot, state_[index]), 0, 0, 0, 0};
        }
    }
    for (const auto &event : pending_)
      list[count++] = event;

    const auto transport = transportMap_.at(transportMapping_, clock_, double(rate_));
    auto &out = shm.transport();
    out.flags = running_ ? transport.flags : transport.flags & ~HostTransport::kPlaying;
    out.timeSignatureNumerator = transport.timeSignatureNumerator;
    out.timeSignatureDenominator = transport.timeSignatureDenominator;
    out.tempoBpm = transport.tempoBpm;
    out.ppqPosition = transport.ppqPosition;
    out.barStartPpq = transport.barStartPpq;
    out.loopStartPpq = out.loopEndPpq = 0;
    out.projectTimeSamples = std::int64_t(clock_);
    return count;
  }

  // An instrument's output is added to the delayed upstream signal at the MIDI gain, the
  // way SoundFont Player mixes.
  void mixInstrument(float *audio, const pluginshm::View &shm, std::uint32_t channels,
                     std::uint32_t frames, std::uint32_t start) noexcept {
    float *dry = scratch_.data();
    delayed(dry, channels, frames, start);
    float peak = 0.f;
    for (std::uint32_t channel = 0; channel < channels; ++channel) {
      const float *wet = shm.output(channel);
      const float *source = dry + std::size_t(channel) * frames;
      float *target = audio + std::size_t(channel) * frames;
      for (std::uint32_t frame = 0; frame < frames; ++frame) {
        const float value = wet[frame];
        const float magnitude = value < 0.f ? -value : value;
        if (magnitude > peak)
          peak = magnitude;
        target[frame] = source[frame] + value * gain_;
      }
    }
    tail_ = heldCount_ != 0 || (tail_ && peak > kSilence);
  }

  // Events the host received are done; a busy host gets them at the start of the next
  // block; a host that never saw them starts over from the channel state.
  void settle(Block block, std::uint32_t frames) noexcept {
    if (block == Block::Held) {
      for (auto &event : pending_)
        event.offsetFrames = 0;
    } else if (block == Block::Dropped) {
      pending_.clear();
      std::fill(held_.begin(), held_.end(), std::uint8_t(0));
      heldCount_ = 0;
      tail_ = false;
      markKnownDirty();
    } else {
      pending_.clear();
    }
    if (running_)
      clock_ += frames - startOffset_;
    startOffset_ = 0;
  }

  bool marker(const et_midi_event &e) const noexcept {
    return systemResetEvent(e) || drumModeEvent(e) ||
           (e.message == 0u && e.note_id == 0u &&
            (e.flags == ET_MIDI_REATTACK || e.flags == ET_MIDI_PAUSE || e.flags == ET_MIDI_RESUME ||
             e.flags == ET_MIDI_NATURAL_END));
  }

  bool audible(std::uint32_t channel) const noexcept {
    const auto bit = std::uint16_t(1u << channel);
    return !(mute_ & bit) && (!solo_ || (solo_ & bit));
  }

  // Queues one event in offset order; events past what the host takes are counted.
  void queue(std::uint32_t offset, std::uint32_t message, std::uint32_t noteId = 0,
             std::uint32_t flags = 0) noexcept {
    if (pending_.size() >= pluginshm::kMaxEvents) {
      node_->droppedEvents.fetch_add(1, std::memory_order_relaxed);
      return;
    }
    auto at = pending_.end();
    while (at != pending_.begin() && (at - 1)->offsetFrames > offset)
      --at;
    pending_.insert(at, pluginshm::Event{offset, message, noteId, flags, 0, 0});
  }

  void release(std::uint32_t offset, std::uint32_t channel) noexcept {
    for (std::uint32_t key = 0; key < 128u; ++key) {
      auto &held = held_[channel * 128u + key];
      if (held) {
        held = 0;
        --heldCount_;
        queue(offset, midiMessage(0x80u | channel, key));
      }
    }
  }

  // Stops every note; unlike a mask change, the keys count as released too.
  void releaseAll(std::uint32_t offset) noexcept {
    for (std::uint32_t channel = 0; channel < 16u; ++channel)
      release(offset, channel);
    std::fill(pressed_.begin(), pressed_.end(), std::uint8_t(0));
  }

  // Release the source's notes and pedals at the end marker, without resetting the plug-in.
  void finishMidi(std::uint32_t offset) noexcept {
    releaseAll(offset);
    for (std::uint32_t channel = 0; channel < 16u; ++channel) {
      for (const std::uint32_t pedal : {64u, 66u}) {
        auto &value = state_[channel * kStateSlots + pedal];
        if (value > 0) {
          value = 0;
          queue(offset, midiMessage(0xb0u | channel, pedal));
        }
      }
    }
  }

  void retrigger(std::uint32_t channel) noexcept {
    for (std::uint32_t key = 0; key < 128u; ++key) {
      const auto index = channel * 128u + key;
      if (pressed_[index] && !held_[index]) {
        held_[index] = 1;
        ++heldCount_;
        tail_ = true;
        queue(0, midiMessage(0x90u | channel, key, pressed_[index]));
      }
    }
  }

  // A sounding event: notes go to the host while their channel is audible, a note-off
  // or pressure only for a held note, and the channel messages always.
  void live(const et_midi_event &e) noexcept {
    const auto message = e.message, channel = message & 15u, kind = message & 0xf0u;
    const auto key = (message >> 8) & 127u, value = (message >> 16) & 127u;
    auto &held = held_[channel * 128u + key];
    auto &pressed = pressed_[channel * 128u + key];
    if (kind == 0x90u && value) {
      pressed = std::uint8_t(value);
      if (!audible(channel))
        return;
      if (!held) {
        held = 1;
        ++heldCount_;
      }
      tail_ = true;
      queue(e.offset_frames, message);
    } else if (kind == 0x80u || kind == 0x90u) {
      pressed = 0;
      if (!held)
        return;
      held = 0;
      --heldCount_;
      queue(e.offset_frames, midiMessage(0x80u | channel, key, kind == 0x80u ? value : 0u));
    } else if (kind == 0xa0u) {
      if (held)
        queue(e.offset_frames, message);
    } else {
      track(message, false);
      queue(e.offset_frames, message);
    }
  }

  // Records a channel message; dirty state goes to the host at the start of the next block.
  void track(std::uint32_t message, bool dirty) noexcept {
    const auto channel = message & 15u, kind = message & 0xf0u;
    const auto data1 = (message >> 8) & 127u, data2 = (message >> 16) & 127u;
    const std::uint32_t slot = kind == 0xb0u   ? data1
                               : kind == 0xd0u ? kPressureSlot
                               : kind == 0xe0u ? kBendSlot
                               : kind == 0xc0u ? kProgramSlot
                                               : kStateSlots;
    if (slot == kStateSlots)
      return;
    const std::size_t index = channel * kStateSlots + slot;
    state_[index] = std::int16_t(kind == 0xe0u   ? data1 | data2 << 7
                                 : kind == 0xb0u ? data2
                                                 : data1);
    if (dirty) {
      dirty_[index] = 1;
      dirtyAny_ = true;
    }
  }

  static std::uint32_t stateMessage(std::uint32_t channel, std::uint32_t slot,
                                    std::int16_t value) noexcept {
    const auto v = std::uint32_t(value);
    return slot < 128u             ? midiMessage(0xb0u | channel, slot, v)
           : slot == kPressureSlot ? midiMessage(0xd0u | channel, v)
           : slot == kBendSlot     ? midiMessage(0xe0u | channel, v & 127u, v >> 7)
                                   : midiMessage(0xc0u | channel, v);
  }

  // The values a GM, GS or XG system reset leaves on every channel.
  void systemDefaults() noexcept {
    constexpr std::pair<std::uint32_t, std::int16_t> defaults[] = {
        {kProgramSlot, 0}, {1, 0},  {7, 100},           {10, 64},
        {11, 127},         {64, 0}, {kPressureSlot, 0}, {kBendSlot, 8192}};
    for (std::uint32_t channel = 0; channel < 16u; ++channel)
      for (const auto &[slot, value] : defaults) {
        const std::size_t index = channel * kStateSlots + slot;
        state_[index] = value;
        dirty_[index] = 1;
      }
    dirtyAny_ = true;
  }

  // A new or restarted host gets every value the proxy knows.
  void markKnownDirty() noexcept {
    for (std::size_t index = 0; index < state_.size(); ++index)
      if (state_[index] >= 0) {
        dirty_[index] = 1;
        dirtyAny_ = true;
      }
  }

  void remember(const float *audio, std::uint32_t channels, std::uint32_t frames) noexcept {
    const std::uint32_t first = frames < capacity_ - ringPos_ ? frames : capacity_ - ringPos_;
    for (std::uint32_t channel = 0; channel < channels; ++channel) {
      const float *in = audio + std::size_t(channel) * frames;
      float *line = ring_.data() + std::size_t(channel) * capacity_;
      std::memcpy(line + ringPos_, in, sizeof(float) * first);
      std::memcpy(line, in + first, sizeof(float) * (frames - first));
    }
    ringPos_ += frames;
    if (ringPos_ >= capacity_)
      ringPos_ -= capacity_;
  }

  // Writes the block that started at ring position start, delayed by the latency.
  void delayed(float *out, std::uint32_t channels, std::uint32_t frames,
               std::uint32_t start) const noexcept {
    std::uint32_t read = start + capacity_ - node_->latency.load(std::memory_order_relaxed);
    if (read >= capacity_)
      read -= capacity_;
    const std::uint32_t first = frames < capacity_ - read ? frames : capacity_ - read;
    for (std::uint32_t channel = 0; channel < channels; ++channel) {
      const float *line = ring_.data() + std::size_t(channel) * capacity_;
      float *target = out + std::size_t(channel) * frames;
      std::memcpy(target, line + read, sizeof(float) * first);
      std::memcpy(target + first, line, sizeof(float) * (frames - first));
    }
  }

  void fallback(float *audio, std::uint32_t channels, std::uint32_t frames,
                std::uint32_t start) const noexcept {
    if (node_->latency.load(std::memory_order_relaxed))
      delayed(audio, channels, frames, start);
  }

  // The 20 ms crossfade from the fallback to a restarted host (H-11).
  void fadeFromFallback(float *audio, std::uint32_t channels, std::uint32_t frames,
                        std::uint32_t start) noexcept {
    float *dry = scratch_.data();
    delayed(dry, channels, frames, start);
    const std::uint32_t done = fadeFrames_ - fadeRemaining_;
    const std::uint32_t count = frames < fadeRemaining_ ? frames : fadeRemaining_;
    const float step = 1.f / float(fadeFrames_);
    for (std::uint32_t channel = 0; channel < channels; ++channel) {
      float *wet = audio + std::size_t(channel) * frames;
      const float *source = dry + std::size_t(channel) * frames;
      for (std::uint32_t frame = 0; frame < count; ++frame) {
        const float gain = float(done + frame + 1) * step;
        wet[frame] = source[frame] + (wet[frame] - source[frame]) * gain;
      }
    }
    fadeRemaining_ -= count;
  }

  std::shared_ptr<PluginHostNode> node_;
  unsigned rate_ = 0;
  std::uint32_t maxFrames_ = 0;
  std::uint32_t maxChannels_ = 0;
  std::uint32_t capacity_ = 0;
  std::uint32_t ringPos_ = 0;
  std::uint32_t fadeFrames_ = 0;
  std::uint32_t fadeRemaining_ = 0;
  std::vector<float> ring_;
  std::vector<float> scratch_;

  // MIDI of an instrument (audio thread).
  sfz::MidiTransportMap transportMap_;
  sfz::MidiTransportMapping transportMapping_;
  std::vector<pluginshm::Event> pending_;
  std::uint32_t generation_ = 0;
  std::uint64_t clock_ = 0;
  bool running_ = false;
  std::uint32_t startOffset_ = 0;
  float gain_ = 1.f;
  std::uint16_t mute_ = 0, solo_ = 0;
  // Notes the host is sounding, by channel * 128 + key.
  std::vector<std::uint8_t> held_;
  // The velocity of each pressed key, sounding or masked; 0 = not pressed.
  std::vector<std::uint8_t> pressed_;
  std::uint32_t heldCount_ = 0;
  // Released notes may still sound until the output falls silent.
  bool tail_ = false;
  // The last value of each channel slot (kStateSlots), and those the host has not seen.
  std::vector<std::int16_t> state_;
  std::vector<std::uint8_t> dirty_;
  bool dirtyAny_ = false;
  // The next block resets the plug-in's processing (RESET without PRESERVE_RELEASE).
  bool resetHost_ = false;
};

const KernelDescriptor kDescriptor{
    "ExternalPlugin",
    kParamsHash,
    0,
    0,
    kernelAssetCapacity<PluginHostProxy>,
    sizeof(PluginHostProxy),
    alignof(PluginHostProxy),
    constructKernel<PluginHostProxy>,
    destroyKernel<PluginHostProxy>,
};

bool active(Phase phase) noexcept {
  return phase == Phase::Hello || phase == Phase::Restoring || phase == Phase::Ready;
}

std::uint32_t number(const JsonValue &json, const char *key) {
  return json.GetUInt32(key).value_or(0);
}
} // namespace

bool pluginHostOfflineEngine() noexcept {
#if defined(_MSC_VER)
  char flag[2]{};
  std::size_t length = 0;
  return getenv_s(&length, flag, sizeof(flag), "EFFETUNE_AUDIO_ENGINE_OFFLINE") == 0 &&
         length == 2 && flag[0] == '1';
#else
  const char *flag = std::getenv("EFFETUNE_AUDIO_ENGINE_OFFLINE");
  return flag && std::string_view(flag) == "1";
#endif
}

const KernelDescriptor *PluginHostKernels::find(const std::string &type) const noexcept {
  return hostedPlugin(type) ? &kDescriptor : nullptr;
}

std::uint32_t PluginHostKernels::create(Engine &engine, const PluginSettings &settings) {
  auto node = std::make_shared<PluginHostNode>();
  node->id = settings.id;
  node->cid = settings.cid;
  node->instrument = settings.instrument;
  node->channelCount = settings.channelCount;
  node->launch.offline = offline_;
  node->process = std::make_unique<PluginHostProcess>();
  const auto kept = node;
  constructing = &node;
  const auto handle = engine.createInstance(kDescriptor);
  constructing = nullptr;
  if (handle) {
    nodes_[settings.id] = kept;
    launch(*kept);
  }
  return handle;
}

const std::atomic<bool> *PluginHostKernels::instrumentReady(std::uint32_t id) const noexcept {
  const auto found = nodes_.find(id);
  const auto node = found == nodes_.end() ? nullptr : found->second.lock();
  return node && node->instrument ? &node->ready : nullptr;
}

void PluginHostKernels::setModules(std::map<std::string, PluginClass> modules) {
  modules_ = std::move(modules);
  modulesKnown_ = true;
  for (const auto &[id, weak] : nodes_) {
    const auto node = weak.lock();
    if (node && (node->phase == Phase::Idle ||
                 (node->phase == Phase::Failed && node->failure == "missing" &&
                  modules_.contains(node->cid)))) {
      node->state.clear();
      launch(*node);
    }
  }
}

void PluginHostKernels::retainCopies(const JsonValue::Array &plugins) {
  if (copies_.empty())
    return;
  std::set<std::uint32_t> retained;
  for (const auto &plugin : plugins)
    if (hostedPlugin(plugin.GetString("type").value_or("")))
      if (const auto id = plugin.GetUInt32("id"))
        retained.insert(*id);
  std::erase_if(copies_, [&](const auto &copy) { return !retained.contains(copy.first); });
}

std::shared_ptr<PluginHostNode> PluginHostKernels::node(std::uint32_t id) const {
  const auto found = nodes_.find(id);
  return found == nodes_.end() ? nullptr : found->second.lock();
}

bool PluginHostKernels::launch(PluginHostNode &node) {
  const auto module = modules_.find(node.cid);
  if (module == modules_.end()) {
    node.failure = "missing";
    node.phase = modulesKnown_ ? Phase::Failed : Phase::Idle;
    return false;
  }
  node.launch.host = host_;
  node.launch.module = module->second.path;
  node.launch.format = module->second.format;
  node.launch.cid = node.cid;
  node.launch.channels = node.channels.load(std::memory_order_relaxed);
  // A started plug-in holds its defaults at the revision the hello carries, which is the latest
  // one when the renderer's state is empty (a reset or no state yet).
  auto &copy = copies_[node.id];
  if (copy.body.empty())
    copy.appliedRev = copy.sentRev;
  if (!node.process->start(node.launch) ||
      !node.process->send(
          JsonValue(Object{{"type", "hello"}, {"version", 1.0}, {"rev", double(copy.sentRev)}}))) {
    std::cerr << "Plug-in host for " << node.cid << " could not start\n";
    node.process->stop();
    node.failure = "start";
    node.phase = Phase::Failed;
    return false;
  }
  node.phase = Phase::Hello;
  node.failure.clear();
  node.reconfiguring = false;
  node.heartbeat = 0;
  node.heartbeatSince = PluginHostClock::now();
  return true;
}

void PluginHostKernels::closeGate(PluginHostNode &node, bool keepProcess) noexcept {
  node.ready.store(false, std::memory_order_seq_cst);
  node.process->abort();
  while (node.inUse.load(std::memory_order_seq_cst))
    std::this_thread::yield();
  if (keepProcess)
    node.process->resume();
  else
    node.process->stop();
}

void PluginHostKernels::report(PluginHostNode &node, const char *state, const Emit &emit) {
  const auto latency = node.latency.load(std::memory_order_relaxed);
  if (node.state == state && node.reportedLatency == latency &&
      node.reportedTail == node.hostTail && node.state != "recovered")
    return;
  node.state = state;
  node.reportedLatency = latency;
  node.reportedTail = node.hostTail;
  Object message{{"type", "pluginHostState"},  {"id", double(node.id)},
                 {"branch", double(branch_)},  {"state", node.state},
                 {"latency", double(latency)}, {"tail", double(node.hostTail)}};
  if (node.state == "failed") {
    message["reason"] = node.failure;
    if (node.failure == "load" || node.failure == "class") {
      message["cid"] = node.cid;
      if (node.launch.format == "vst3")
        message["modulePath"] = node.launch.module;
    }
  }
  emit(std::move(message), {});
}

void PluginHostKernels::becomeReady(PluginHostNode &node, std::uint32_t latency, const Emit &emit) {
  node.latency.store(latency, std::memory_order_relaxed);
  node.observed.store(0, std::memory_order_relaxed);
  node.heartbeatSince = PluginHostClock::now();
  node.phase = Phase::Ready;
  if (node.recovering)
    node.fadeIn.store(true, std::memory_order_relaxed);
  node.ready.store(true, std::memory_order_seq_cst);
  // A reconfiguration keeps the reported state (H-21).
  const std::string next = node.recovering                   ? "recovered"
                           : node.reconfiguring && !offline_ ? node.state
                                                             : "ready";
  node.recovering = false;
  node.reconfiguring = false;
  report(node, next.c_str(), emit);
}

void PluginHostKernels::halt(PluginHostNode &node, Phase phase, const char *state, bool keepLatency,
                             const Emit &emit) {
  closeGate(node, false);
  if (!keepLatency)
    node.latency.store(0, std::memory_order_relaxed);
  node.phase = phase;
  node.recovering = false;
  node.reconfiguring = false;
  node.inbox.clear();
  report(node, state, emit);
}

void PluginHostKernels::crash(PluginHostNode &node, const Emit &emit) {
  closeGate(node, false);
  node.inbox.clear();
  const auto now = PluginHostClock::now();
  node.crashes.push_back(now);
  while (now - node.crashes.front() > kCrashWindow)
    node.crashes.pop_front();
  std::cerr << "Plug-in host for " << node.cid << " ended unexpectedly (" << node.crashes.size()
            << " in the last minute)\n";
  // H-23: the offline engine never restarts a host; the renderer fails the job.
  if (offline_ || node.crashes.size() >= kCrashLimit) {
    halt(node, Phase::Stopped, "crashed", true, emit);
    return;
  }
  node.recovering = true;
  if (!launch(node))
    halt(node, Phase::Failed, "failed", false, emit);
}

void PluginHostKernels::sendBody(PluginHostNode &node, const JsonValue *requestId,
                                 const std::string &reason, const Emit &emit) {
  const auto copy = copies_.find(node.id);
  if (node.phase != Phase::Ready || copy == copies_.end() ||
      copy->second.appliedRev != copy->second.sentRev)
    return;
  Object message{{"type", "pluginHostStateBody"},
                 {"id", double(node.id)},
                 {"branch", double(branch_)},
                 {"applied", double(copy->second.appliedRev)},
                 {"reason", reason}};
  if (requestId)
    message["requestId"] = *requestId;
  emit(std::move(message), copy->second.body);
}

void PluginHostKernels::receive(PluginHostNode &node, pluginframe::Message &message,
                                const Emit &emit) {
  const std::string type(message.json.GetString("type").value_or(""));
  auto &copy = copies_[node.id];
  // Brings the host to the renderer's latest state and revision. An empty body stands for the
  // plug-in's default state, as after a reset the host has not answered yet.
  const auto restore = [&] {
    if (copy.body.empty())
      node.process->send(JsonValue(Object{{"type", "reset"}, {"rev", double(copy.sentRev)}}));
    else
      node.process->send(JsonValue(Object{{"type", "setState"}, {"rev", double(copy.sentRev)}}),
                         copy.body);
    node.phase = Phase::Restoring;
  };
  // A restore answer: the node is ready once the host holds the latest revision.
  const auto restored = [&] {
    if (copy.appliedRev != copy.sentRev)
      restore();
    else
      becomeReady(node, node.hostLatency, emit);
  };
  if (type == "ready" && node.phase == Phase::Hello) {
    node.hostLatency = number(message.json, "latency");
    node.hostTail = number(message.json, "tail");
    // A state, or a reset that came after the hello or a reconfiguration, still has to reach
    // the host.
    if (!copy.body.empty() || copy.appliedRev != copy.sentRev)
      restore();
    else
      becomeReady(node, node.hostLatency, emit);
  } else if (type == "failed") {
    const std::string reason(message.json.GetString("reason").value_or(""));
    std::cerr << "Plug-in host for " << node.cid << " failed: " << reason << "\n";
    node.failure = reason;
    halt(node, Phase::Failed, reason == "channels" ? "channels" : "failed", false, emit);
  } else if (type == "stateApplied") {
    if (message.json.GetBool("ok").value_or(false)) {
      copy.appliedRev = number(message.json, "rev");
      if (node.phase == Phase::Restoring)
        restored();
    } else {
      // Plan 2.9: a rejected state fails the load and keeps the renderer's state. A ready
      // plug-in keeps its previous state, which is no longer the renderer's to take.
      std::cerr << "Plug-in " << node.cid << " rejected a state\n";
      if (node.phase == Phase::Restoring) {
        node.failure = "state";
        halt(node, Phase::Failed, "failed", false, emit);
      }
    }
  } else if (type == "state") {
    const auto rev = number(message.json, "rev");
    const std::string reason(message.json.GetString("reason").value_or("edit"));
    // A host edit made before a newer renderer state has been applied is stale.
    if (rev == copy.sentRev) {
      copy.appliedRev = rev;
      copy.body = std::move(message.bytes);
    }
    if (reason == "reset" && node.phase == Phase::Restoring)
      restored();
    sendBody(node, message.json.Find("requestId"), reason, emit);
  } else if (type == "timingChanged") {
    node.hostTail = number(message.json, "tail");
    node.hostLatency = number(message.json, "latency");
    if (node.phase == Phase::Ready) {
      node.latency.store(node.hostLatency, std::memory_order_relaxed);
      const std::string state = node.state;
      report(node, state.c_str(), emit);
    }
  } else if (const char *relayed = relayType(type)) {
    // Preset replies keep the requestId that main matches them by.
    Object relay = message.json.AsObject();
    relay["type"] = relayed;
    relay["id"] = double(node.id);
    relay["branch"] = double(branch_);
    emit(std::move(relay), std::move(message.bytes));
  }
}

void PluginHostKernels::setState(std::uint32_t id, std::uint32_t rev,
                                 std::vector<std::uint8_t> body) {
  auto &copy = copies_[id];
  copy.sentRev = rev;
  copy.body = std::move(body);
  if (const auto found = node(id); found && found->phase == Phase::Ready)
    found->process->send(JsonValue(Object{{"type", "setState"}, {"rev", double(rev)}}), copy.body);
}

void PluginHostKernels::fetchState(std::uint32_t id, std::uint32_t requestId) {
  if (const auto found = node(id); found && found->phase == Phase::Ready)
    found->process->send(JsonValue(Object{{"type", "getState"}, {"requestId", double(requestId)}}));
}

void PluginHostKernels::reset(std::uint32_t id, std::uint32_t rev) {
  auto &copy = copies_[id];
  copy.sentRev = rev;
  // A host that restarts before it answers starts from the plug-in's default state.
  copy.body.clear();
  if (const auto found = node(id); found && found->phase == Phase::Ready)
    found->process->send(JsonValue(Object{{"type", "reset"}, {"rev", double(rev)}}));
}

bool PluginHostKernels::forward(std::uint32_t id, Object message,
                                const std::vector<std::uint8_t> &bytes) {
  const auto found = node(id);
  if (!found || found->phase != Phase::Ready)
    return false;
  found->process->send(JsonValue(std::move(message)), bytes);
  return true;
}

void PluginHostKernels::editor(std::uint32_t id, bool open, bool dark, std::uint32_t background,
                               std::string_view owner) {
  const auto found = node(id);
  if (!found || found->phase != Phase::Ready)
    return;
  if (open)
    found->process->allowForeground();
  Object message{
      {"type", "editor"}, {"open", open}, {"dark", dark}, {"background", double(background)}};
  if (!owner.empty())
    message.emplace("owner", std::string(owner));
  found->process->send(JsonValue(std::move(message)));
}

void PluginHostKernels::retry(std::uint32_t id) {
  const auto found = node(id);
  if (!found || (found->phase != Phase::Failed && found->phase != Phase::Stopped))
    return;
  found->crashes.clear();
  found->latency.store(0, std::memory_order_relaxed);
  found->state.clear();
  launch(*found);
}

void PluginHostKernels::service(const Emit &emit) {
  for (auto entry = nodes_.begin(); entry != nodes_.end();) {
    const auto shared = entry->second.lock();
    if (!shared) {
      entry = nodes_.erase(entry);
      continue;
    }
    ++entry;
    auto &node = *shared;
    if (node.state.empty())
      report(node, node.phase == Phase::Failed ? "failed" : "loading", emit);
    // A plug-in that rejected the session width gets another start with the channel
    // count its node actually processes.
    if (node.phase == Phase::Failed && node.state == "channels") {
      const auto observed = node.observed.exchange(0, std::memory_order_relaxed);
      if (observed && observed != node.channels.load(std::memory_order_relaxed)) {
        node.channels.store(observed, std::memory_order_relaxed);
        if (launch(node) && offline_)
          report(node, "loading", emit);
      }
    }
    if (!active(node.phase))
      continue;
    node.process->poll(node.inbox);
    while (!node.inbox.empty() && active(node.phase)) {
      auto message = std::move(node.inbox.front());
      node.inbox.pop_front();
      receive(node, message, emit);
    }
    if (!active(node.phase))
      continue;
    if (node.process->ended() || node.process->exited()) {
      crash(node, emit);
      continue;
    }

    // H-11: a host whose main thread stops beating, or that leaves an audio request
    // unanswered, has hung; it is killed and handled as a crash. The audio thread's
    // awaitAnswer alone judges an unanswered request, since it allows an offline host that
    // is reconfiguring the plug-in the longer load limit.
    const auto now = PluginHostClock::now();
    const auto &header = node.process->shm().header();
    if (node.phase == Phase::Ready &&
        header.status.load(std::memory_order_acquire) == pluginshm::kFailed) {
      node.failure = "process";
      std::cerr << "Plug-in " << node.cid << " could not process audio\n";
      halt(node, Phase::Failed, "failed", false, emit);
      continue;
    }
    const auto beat = header.heartbeat.load(std::memory_order_relaxed);
    if (beat != node.heartbeat) {
      node.heartbeat = beat;
      node.heartbeatSince = now;
    }
    if (node.stalled.exchange(false, std::memory_order_relaxed) ||
        now - node.heartbeatSince > kLoadStallLimit) {
      std::cerr << "Plug-in host for " << node.cid << " stopped responding\n";
      crash(node, emit);
      continue;
    }
    if (node.phase != Phase::Ready)
      continue;

    // H-18: the host reloads the plug-in for a new channel count. The blocks in
    // between take the fallback.
    const auto observed = node.observed.exchange(0, std::memory_order_relaxed);
    if (observed && observed != node.channels.load(std::memory_order_relaxed)) {
      closeGate(node, true);
      node.channels.store(observed, std::memory_order_relaxed);
      node.launch.channels = observed;
      node.reconfiguring = true;
      node.phase = Phase::Hello;
      node.heartbeatSince = now;
      if (offline_)
        report(node, "loading", emit);
      node.process->send(JsonValue(Object{{"type", "configure"}, {"channels", double(observed)}}));
      continue;
    }

    if (const auto dropped = node.droppedEvents.exchange(0, std::memory_order_relaxed))
      std::cerr << "Plug-in " << node.cid << " dropped " << dropped << " MIDI events\n";
  }
}
} // namespace effetune::audio
