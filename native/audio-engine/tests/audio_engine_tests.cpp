#include "device/null/null_device.h"
#include "frame.h"
#include "host/file_fifo.h"
#include "host/io_pipeline.h"
#include "host/pipeline.h"
#include "pffft.h"
#include "registry.h"
#include <algorithm>
#include <array>
#include <barrier>
#include <cmath>
#include <cstring>
#include <iostream>
#include <limits>
#if defined(__x86_64__) || defined(_M_X64)
#include <xmmintrin.h>
#endif
#include <sstream>
#include <thread>

namespace {
using namespace effetune::audio;

bool fileFifoConcatenates() {
  FileFifo fifo;
  fifo.configure(48000, 128);
  const FileFifo::TrackInfo first{1, 1, 0, 48000, 1, 1}, second{1, 2, 0, 48000, 1, .5f};
  const std::array<float, 4> a{1, 2, 3, 4}, b{1, 3, 5, 7};
  std::array<float, 18> output{};
  if (!fifo.start(first, false) || !fifo.write(first, a.data(), a.size()))
    return false;
  fifo.mix(output.data(), 2, 1, 0, nullptr, nullptr);
  if (fifo.snapshot().readFrame || fifo.snapshot().running)
    return false;
  if (!fifo.start(second, true) || !fifo.write(second, b.data(), b.size()) ||
      !fifo.end(1, 1, a.size()) || !fifo.end(1, 2, b.size()) || !fifo.gain(1, 1, .25f))
    return false;
  struct Boundaries {
    std::array<std::uint64_t, 2> frames{};
    std::size_t size = 0;
  } boundaries;
  fifo.mix(output.data(), 2, 9, 1, &boundaries, [](void *context, std::uint64_t frame) noexcept {
    auto &bounds = *static_cast<Boundaries *>(context);
    if (bounds.size < bounds.frames.size())
      bounds.frames[bounds.size++] = frame;
  });
  const std::array<float, 9> expected{.25f, .5f, .75f, 1, .5f, 1.5f, 2.5f, 3.5f, 0};
  const auto clock = fifo.snapshot();
  return std::equal(expected.begin(), expected.end(), output.begin()) &&
         std::equal(expected.begin(), expected.end(), output.begin() + 9) &&
         boundaries.frames == std::array<std::uint64_t, 2>{5, 9} && clock.track == 2 &&
         clock.readFrame == 4 && clock.writtenFrames == 8 && !clock.queuedFrames &&
         !clock.underruns;
}

bool fileSeekCommitsOnFirstMixedFrame() {
  FileFifo fifo;
  fifo.configure(48000, 128);
  const FileFifo::TrackInfo first{1, 1, 100, 48000, 1, 1, false, true},
      replacement{2, 1, 300, 48000, 1, 1, false, true};
  std::array<float, 256> pcm{}, output{};
  pcm.fill(.5f);
  struct Events {
    std::uint64_t eof = 0, seek = 0;
    unsigned count = 0;
  } events;
  const auto mix = [&](std::uint64_t position) {
    fifo.mix(
        output.data(), 2, 128, position, &events,
        [](void *ctx, std::uint64_t frame) noexcept { static_cast<Events *>(ctx)->eof = frame; },
        [](void *ctx, std::uint64_t frame) noexcept {
          auto &record = *static_cast<Events *>(ctx);
          record.seek = frame;
          ++record.count;
        });
  };
  if (!fifo.start(first, false) || !fifo.write(first, pcm.data(), pcm.size()))
    return false;
  mix(128);
  if (!fifo.flush(1) || !fifo.start(replacement, false) ||
      !fifo.write(replacement, pcm.data(), pcm.size()))
    return false;
  mix(256);
  if (events.eof || events.count || output[0] || !fifo.end(2, 1, 300 + pcm.size()))
    return false;
  mix(384);
  if (events.eof || events.seek != 384 || output[0] != .5f)
    return false;
  mix(512);
  return events.count == 1 && events.eof == 640;
}

bool fileFifoConvertsGaplessly() {
  constexpr unsigned trackFrames = 441, outputFrames = 480;
  std::array<float, trackFrames * 2> input{};
  for (unsigned i = 0; i < input.size(); ++i)
    input[i] = .6f + .1f * std::sin(i * .1f);
  const auto render = [&](bool split, bool rateChange, unsigned secondFrames) {
    FileFifo fifo;
    fifo.configure(48000, 128);
    const FileFifo::TrackInfo first{1, 1, 0, 44100, 1, 1};
    const FileFifo::TrackInfo second{1, 2, 0, rateChange ? 48000u : 44100u, 1, 1};
    bool ok = fifo.start(first, false) &&
              fifo.write(first, input.data(), split ? trackFrames : trackFrames + secondFrames) &&
              (!split || (fifo.start(second, true) &&
                          fifo.write(second, input.data() + trackFrames, secondFrames) &&
                          fifo.end(1, 2, secondFrames))) &&
              fifo.end(1, 1, split ? trackFrames : trackFrames + secondFrames);
    const auto frames =
        outputFrames + (rateChange
                            ? secondFrames
                            : static_cast<unsigned>(std::lround(secondFrames * 48000. / 44100.)));
    std::vector<float> result(frames + 2);
    fifo.mix(result.data(), 1, static_cast<unsigned>(result.size()), 0, nullptr, nullptr);
    FileFifo::Event event{};
    if (split)
      ok &= fifo.popEvent(event) && event.type == FileFifo::Event::Type::NextAccepted &&
            event.track == 2;
    ok &= fifo.popEvent(event) && event.type == FileFifo::Event::Type::Ended && event.track == 1 &&
          event.pipelineFrame == (split ? outputFrames : frames);
    if (split) {
      ok &= fifo.popEvent(event) && event.type == FileFifo::Event::Type::Ended &&
            event.track == 2 && event.pipelineFrame == frames;
    }
    if (!ok || fifo.snapshot().underruns)
      result.clear();
    return result;
  };
  for (unsigned length : {trackFrames, 16u}) {
    const auto whole = render(false, false, length);
    if (whole.empty() || whole != render(true, false, length))
      return false;
  }
  const auto switched = render(true, true, trackFrames);
  return !switched.empty() && switched[outputFrames - 1] > .2f &&
         switched[outputFrames] == input[trackFrames] &&
         switched[outputFrames + trackFrames - 1] == input.back() &&
         switched[outputFrames + trackFrames] == 0;
}

bool fileFifoKeepsChannels() {
  constexpr unsigned channels = 6, frames = 4410, width = 8, block = 1024;
  std::vector<float> planar(channels * frames);
  for (unsigned c = 0; c < channels; ++c)
    std::fill_n(planar.begin() + c * frames, frames, .1f * (c + 1));
  for (const unsigned rate : {48000u, 44100u}) {
    FileFifo fifo;
    fifo.configure(48000, 128);
    const FileFifo::TrackInfo track{1, 1, 0, rate, channels, 1};
    if (!fifo.start(track, false) || !fifo.write(track, planar.data(), frames) ||
        !fifo.end(1, 1, frames))
      return false;
    std::vector<float> bus(width * block);
    fifo.mix(bus.data(), width, block, 0, nullptr, nullptr);
    for (unsigned c = 0; c < width; ++c) {
      const float expected = c < channels ? .1f * (c + 1) : 0.f;
      if (std::abs(bus[c * block + block / 2] - expected) > 1e-3f)
        return false;
    }
  }
  return true;
}

bool fileFifoFlushesAndCancels() {
  FileFifo fifo;
  fifo.configure(48000, 128);
  std::array<float, 4096> data;
  data.fill(.5f);
  const FileFifo::TrackInfo first{1, 1, 0, 48000, 1, 1}, cancelled{1, 2, 0, 48000, 1, 1};
  if (!fifo.start(first, false) || !fifo.write(first, data.data(), data.size()) ||
      !fifo.end(1, 1, data.size()) || !fifo.start(cancelled, true) ||
      !fifo.write(cancelled, data.data(), data.size()) || !fifo.cancelNext(1, 2))
    return false;
  std::array<float, 1024> block{};
  fifo.mix(block.data(), 1, 128, 0, nullptr, nullptr);
  FileFifo::Event event{};
  if (!fifo.popEvent(event) || event.type != FileFifo::Event::Type::NextAccepted ||
      !fifo.popEvent(event) || event.type != FileFifo::Event::Type::Cancelled ||
      fifo.snapshot().track != 1 || fifo.snapshot().queuedFrames != data.size() - 128 ||
      !fifo.flush(1) || fifo.write(first, data.data(), 4))
    return false;
  block.fill(0);
  fifo.mix(block.data(), 1, static_cast<unsigned>(block.size()), 128, nullptr, nullptr);
  if (block[0] != .5f || block[500] >= block[100] || block[960] != 0 || fifo.snapshot().running)
    return false;
  const FileFifo::TrackInfo replacement{2, 1, 0, 48000, 1, 1}, next{2, 2, 0, 48000, 1, 1};
  if (!fifo.start(replacement, false) || !fifo.start(next, true) ||
      !fifo.write(replacement, data.data(), 10) || !fifo.end(2, 1, 10) ||
      !fifo.write(next, data.data(), data.size()))
    return false;
  fifo.mix(block.data(), 1, 11, 0, nullptr, nullptr);
  if (!fifo.cancelNext(2, 2))
    return false;
  fifo.mix(block.data(), 1, 1, 11, nullptr, nullptr);
  return fifo.popEvent(event) && event.type == FileFifo::Event::Type::NextAccepted &&
         fifo.popEvent(event) && event.type == FileFifo::Event::Type::Ended &&
         fifo.popEvent(event) && event.type == FileFifo::Event::Type::AlreadyPlaying &&
         fifo.snapshot().track == 2 && fifo.snapshot().readFrame == 2;
}

bool fileFifoDeclinesNextAfterEnd() {
  using Type = FileFifo::Event::Type;
  FileFifo fifo;
  fifo.configure(48000, 128);
  const FileFifo::TrackInfo first{1, 1, 0, 48000, 1, 1}, late{1, 2, 0, 48000, 1, 1},
      restarted{2, 1, 0, 48000, 1, 1};
  const std::array<float, 3> samples{.1f, .2f, .3f};
  std::array<float, 4> block{};
  if (!fifo.start(first, false) || !fifo.write(first, samples.data(), samples.size()) ||
      !fifo.end(1, 1, samples.size()))
    return false;
  fifo.mix(block.data(), 1, block.size(), 0, nullptr, nullptr);
  FileFifo::Event event{};
  if (!fifo.popEvent(event) || event.type != Type::Ended || event.pipelineFrame != samples.size() ||
      !fifo.start(late, true))
    return false;
  block.fill(0);
  fifo.mix(block.data(), 1, block.size(), 4, nullptr, nullptr);
  if (!fifo.popEvent(event) || event.type != Type::NextRejected || event.generation != 1 ||
      event.track != 2 || fifo.snapshot().running || fifo.snapshot().track != 1 ||
      !fifo.start(restarted, false) || !fifo.write(restarted, samples.data(), samples.size()) ||
      !fifo.end(2, 1, samples.size()))
    return false;
  fifo.mix(block.data(), 1, block.size(), 8, nullptr, nullptr);
  return block == std::array<float, 4>{.1f, .2f, .3f, 0.f} && fifo.snapshot().generation == 2;
}

std::vector<std::uint8_t> descriptor(std::span<const std::uint32_t> ids) {
  std::vector<std::uint8_t> bytes(8 + ids.size() * 12);
  bytes[0] = 1;
  bytes[4] = static_cast<std::uint8_t>(ids.size());
  std::size_t pos = 8;
  for (auto id : ids) {
    std::memcpy(bytes.data() + pos, &id, sizeof(id));
    bytes[pos + 4] = bytes[pos + 8] = 1;
    bytes[pos + 7] = 254;
    pos += 12;
  }
  return bytes;
}

std::vector<std::uint8_t> descriptor(std::initializer_list<std::uint32_t> ids) {
  return descriptor(std::span(ids));
}

bool reclaimsDisplayPassthrough(bool continuous) {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  auto &pipeline = *session.pipeline();
  const auto *rhythmType = effetune::registry::find("RhythmAnalyzerPlugin");
  const auto *volumeType = effetune::registry::find("VolumePlugin");
  PluginSettings rhythm{
      1, "RhythmAnalyzerPlugin", rhythmType->paramsHash, {40.f, 240.f, 0.f, 0.f}, {}, false, true};
  std::vector<PluginSettings> plugins;
  std::vector<std::uint32_t> ids;
  for (std::uint32_t id = 2; id < effetune::Engine::kMaxInstances; ++id) {
    plugins.push_back({id, "VolumePlugin", volumeType->paramsHash, {0.f}, {}, false});
    ids.push_back(id);
  }
  plugins.push_back(rhythm);
  ids.push_back(rhythm.id);
  if (!pipeline.configure(plugins, descriptor(ids)))
    return false;
  const auto kernel = pipeline.instance(rhythm.id);
  plugins.back().displayOnly = false;
  plugins.back().params[2] = 1.f;
  if (continuous) {
    auto change = pipeline.prepareChange(plugins, descriptor(ids));
    if (!change || !change->capture() || !change->prepare() || !change->publish())
      return false;
  }
  const auto extraId = effetune::Engine::kMaxInstances;
  plugins.insert(plugins.end() - 1,
                 {extraId, "VolumePlugin", volumeType->paramsHash, {0.f}, {}, false});
  ids.insert(ids.end() - 1, extraId);
  if (continuous) {
    auto change = pipeline.prepareChange(plugins, descriptor(ids));
    if (!change || !change->capture() || !change->prepare() || !change->publish())
      return false;
  } else if (!pipeline.configure(plugins, descriptor(ids))) {
    return false;
  }
  return pipeline.instance(extraId) && pipeline.instance(rhythm.id) == kernel;
}

bool replacesSkippedKernel(bool continuous) {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  auto &pipeline = *session.pipeline();
  const auto hash = effetune::registry::find("VolumePlugin")->paramsHash;
  constexpr auto capacity = effetune::Engine::kMaxInstances;
  std::vector<PluginSettings> plugins;
  std::vector<std::uint32_t> ids;
  for (std::uint32_t id = 1; id <= capacity; ++id) {
    plugins.push_back({id, "VolumePlugin", hash, {id == 1 ? -6.f : 0.f}, {}, false});
    ids.push_back(id);
  }
  const auto initialCount = capacity - (continuous ? 1 : 0);
  if (!pipeline.configure({plugins.begin(), plugins.begin() + initialCount},
                          descriptor(std::span(ids).first(initialCount))))
    return false;
  const auto kernel = pipeline.instance(1);
  plugins.front().skip = true;
  if (continuous) {
    auto change = pipeline.prepareChange({plugins.begin(), plugins.end() - 1},
                                         descriptor(std::span(ids).first(initialCount)));
    if (!change || !change->capture() || !change->prepare() || !change->publish())
      return false;
    change.reset();
  }
  if (!pipeline.configure(plugins, descriptor(ids)) || pipeline.instance(1))
    return false;
  std::array<float, 256> block;
  block.fill(1.f);
  if (!session.render(block, 128) || block.back() != 1.f)
    return false;
  plugins.front().skip = false;
  return pipeline.configure(plugins, descriptor(ids)) && pipeline.instance(1) &&
         pipeline.instance(1) != kernel;
}

bool preservesRamp() {
  Session reference, updated;
  PluginSettings volume{1, "VolumePlugin", 0x66796aa7u, {0.0f}, {}, false};
  PluginSettings unity = volume;
  unity.id = 2;
  for (auto *session : {&reference, &updated}) {
    if (!session->open({48000, 0, 2, 128}) ||
        !session->pipeline()->configure({volume}, descriptor({1})))
      return false;
  }
  std::array<float, 256> a, b;
  for (unsigned block = 0; block < 6; ++block) {
    if (block == 1) {
      volume.params[0] = -12.0f;
      if (!reference.pipeline()->update(volume) || !updated.pipeline()->update(volume))
        return false;
    }
    if (block == 2 && !updated.pipeline()->configure({volume, unity}, descriptor({2, 1})))
      return false;
    a.fill(1.0f);
    b.fill(1.0f);
    if (!reference.render(a, 128) || !updated.render(b, 128) || a != b)
      return false;
  }
  return std::abs(a[0] - 0.2511886f) < 1e-5f;
}

AssetData unitImpulse() {
  AssetData impulse;
  const std::array<std::uint32_t, 9> words{0x31415445, 1, 1, 48000, 1, 0, 0, 0, 0x3f800000};
  impulse.payload.resize(sizeof(words));
  std::memcpy(impulse.payload.data(), words.data(), sizeof(words));
  impulse.footprintBytes = 1024 * 1024;
  impulse.processingChannels = 2;
  impulse.headBlock = 128;
  impulse.formatTag = 1;
  return impulse;
}
bool loadsIrAsset(bool removeNode, bool skipNode = false) {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  auto *pipeline = session.pipeline();
  const auto exchange = [&](std::optional<AssetData> asset) {
    auto change = pipeline->assetChange(1, 0, std::move(asset));
    if (!change->capture() || !change->prepare() || !change->captureRoute() ||
        !change->prepareRoute() || !change->apply())
      return false;
    change->finish();
    return true;
  };
  if (!exchange(unitImpulse()) || pipeline->assetState(1, 0) != 1)
    return false;
  PluginSettings ir{1, "IRReverbPlugin", 0x96be6b1au, {0, 1, 1, 0, 0, 0, 0}, {}, false};
  if (!pipeline->configure({ir}, descriptor({1})))
    return false;
  std::array<float, 256> signal{};
  for (unsigned i = 0; i < 64; ++i)
    if (!session.render(signal, 128))
      return false;
  if (removeNode) {
    if ((pipeline->assetState(1, 0) & 255u) != 3)
      return false;
    auto bypassed = descriptor({1});
    bypassed[12] = 0;
    if (!pipeline->configure({ir}, std::move(bypassed)))
      return false;
    auto remove = pipeline->prepareChange({}, descriptor({}));
    return remove && remove->capture() && remove->prepare() && remove->publish() &&
           pipeline->assetState(1, 0) == 0 && session.render(signal, 128);
  }
  if (skipNode) {
    const auto kernel = pipeline->instance(1);
    ir.skip = true;
    if (!pipeline->configure({ir}, descriptor({1})) || pipeline->instance(1) ||
        (pipeline->assetState(1, 0) & 255u) != ET_ASSET_STATE_STAGED || pipeline->assetPending())
      return false;
    ir.skip = false;
    if (!pipeline->configure({ir}, descriptor({1})) || !pipeline->instance(1) ||
        pipeline->instance(1) == kernel)
      return false;
    for (unsigned i = 0; i < 64; ++i)
      if (!session.render(signal, 128))
        return false;
    return (pipeline->assetState(1, 0) & 255u) == ET_ASSET_STATE_ACTIVE;
  }
  return (pipeline->assetState(1, 0) & 0xffu) == 3 && exchange(std::nullopt) &&
         pipeline->assetState(1, 0) == 0;
}
bool exchangesRoomEqDuringPlayback(bool repeatConfiguration) {
  Session session;
  PluginSettings room{
      1,  "RoomEqPlugin", effetune::registry::find("RoomEqPlugin")->paramsHash, {1, 512, 0, 0},
      {}, false};
  if (!session.open({48000, 0, 2, 128}) || !session.pipeline()->configure({room}, descriptor({1})))
    return false;
  auto &pipeline = *session.pipeline();
  const auto change = [&](std::optional<AssetData> asset) {
    auto bank = pipeline.assetChange(1, 0, std::move(asset));
    if (!bank->capture() || !bank->prepare() || !bank->captureRoute() || !bank->prepareRoute() ||
        !bank->apply())
      return decltype(bank){};
    if (!bank->deferred())
      bank->finish();
    return bank;
  };
  const auto render = [&] {
    std::array<float, 256> block{};
    for (unsigned i = 0; i < 96; ++i) {
      block.fill(0.25f);
      if (!session.render(block, 128) ||
          (session.needsLatencyReservation() && !session.reserveLatency()))
        return false;
    }
    return true;
  };
  if (!render() || !change(unitImpulse()))
    return false;
  if (repeatConfiguration &&
      (!pipeline.configure({room}, descriptor({1})) || session.latency() != 640))
    return false;
  if (!render() || session.latency() != 640 ||
      (pipeline.assetState(1, 0) & 255u) != ET_ASSET_STATE_ACTIVE)
    return false;
  auto replaced = change(unitImpulse());
  auto replacement = change(unitImpulse());
  if (!replaced || !replacement || !replaced->deferred() || !replacement->deferred() || !render())
    return false;
  bool cancelled = false, applied = false;
  Pipeline::AssetNotice notice;
  while (pipeline.takeNotice(notice)) {
    if (!notice.completed)
      continue;
    auto bank = pipeline.releaseBank(notice.completed);
    if (!bank)
      return false;
    if (bank == replaced)
      cancelled = notice.rejected && !bank->stale();
    if (bank == replacement)
      applied = !notice.rejected;
    bank->finish();
  }
  auto pending = change(unitImpulse());
  if (!cancelled || !applied || !pending || !pending->deferred() || !change(std::nullopt))
    return false;
  while (pipeline.takeNotice(notice)) {
    if (notice.completed != pending.get())
      continue;
    auto bank = pipeline.releaseBank(notice.completed);
    return bank == pending && notice.rejected && !bank->stale() && render() &&
           pipeline.assetState(1, 0) == 0;
  }
  return false;
}
bool exchangesDisabledRoomEqWithoutDry() {
  Session session;
  PluginSettings room{
      1,  "RoomEqPlugin", effetune::registry::find("RoomEqPlugin")->paramsHash, {1, 512, 0, 0},
      {}, false};
  if (!session.open({48000, 0, 2, 128}) || !session.pipeline()->configure({room}, descriptor({1})))
    return false;
  auto &pipeline = *session.pipeline();
  const auto change = [&] {
    auto bank = pipeline.assetChange(1, 0, unitImpulse());
    if (!bank->capture() || !bank->prepare() || !bank->captureRoute() || !bank->prepareRoute() ||
        !bank->apply())
      return false;
    const bool deferred = bank->deferred();
    if (!deferred)
      bank->finish();
    return !deferred;
  };
  if (!change())
    return false;
  std::array<float, 256> block{};
  for (unsigned i = 0; i < 96; ++i) {
    block.fill(0.25f);
    if (!session.render(block, 128) ||
        (session.needsLatencyReservation() && !session.reserveLatency()))
      return false;
  }
  if ((pipeline.assetState(1, 0) & 255u) != ET_ASSET_STATE_ACTIVE)
    return false;
  // An enabled slot defers the same replacement until its dry transition is rendered.
  // A disabled one is never processed, so waiting would refuse every topology change.
  room.skip = true;
  return pipeline.configure({room}, descriptor({1})) && change() &&
         pipeline.prepareChange({room}, descriptor({1})) != nullptr;
}
bool gatesLatencyChanges() {
  Session session;
  PluginSettings limiter{1,    "BrickwallLimiterPlugin", 0xb531a24au, {0, 100, 0, 1, 0, -1}, {},
                         false};
  if (!session.open({48000, 0, 2, 128}) ||
      !session.pipeline()->configure({limiter}, descriptor({1})))
    return false;
  std::array<float, 256> signal;
  signal.fill(.5f);
  if (!session.render(signal, 128) || session.latency() != 1)
    return false;
  limiter.params[2] = 5;
  if (!session.updateParameter(limiter) || session.output().topologyReady() ||
      session.latency() != 1)
    return false;
  bool silent = false;
  for (unsigned i = 0; i < 64; ++i) {
    signal.fill(.5f);
    if (!session.render(signal, 128))
      return false;
    silent |= std::all_of(signal.begin(), signal.end(), [](float v) { return v == 0; });
  }
  return silent && session.output().topologyReady() && session.latency() == 240 && signal[0] > .1f;
}

bool swingFollowsMidiAtItsInput(bool retime) {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  auto &pipeline = *session.pipeline();
  // The first Swing is dry but delays the second one's input by 280 ms.
  const auto hash = effetune::registry::find("SwingPlugin")->paramsHash;
  const PluginSettings dry{1, "SwingPlugin", hash, {0, 0, 0, 0}, {}};
  const PluginSettings swing{2, "SwingPlugin", hash, {0, 12.5f, 0, 0}, {}};
  if (!pipeline.configure({dry, swing}, descriptor({1, 2})))
    return false;
  MidiScheduler::Transport song;
  song.generation = 1;
  song.hasTimeline = song.playing = true;
  song.points = {{0, 0, 0, 60, 4, 4}};
  song.position = .375;
  song.speed = 2;
  song.duration = retime ? 8 : 1.625;
  constexpr int anchor = 1069;
  song.anchor = anchor;
  // The player sends the same timeline again on natural end.
  auto drain = song;
  if (!pipeline.midi.configure(song) || !pipeline.prepareMidi())
    return false;

  // Retime before the delayed eighth starts, or begin draining mid-cycle.
  const int frames = anchor + (retime ? 27000 : 30000);
  constexpr int hit = anchor + 18000;
  std::vector<float> input(frames * 2);
  input[hit] = .5f;
  if (!session.render(input, frames))
    return false;
  if (retime) {
    pipeline.midi.speed(1, session.position(), 48000);
  } else {
    drain.generation = 2;
    drain.playing = false;
    drain.draining = true;
    drain.position = 0;
    if (pipeline.midi.takeEnded() != 1 || !pipeline.midi.configure(drain) ||
        !pipeline.prepareMidi())
      return false;
  }

  // The hit at 1.125 is 1/4 of a 12000-frame eighth, giving half the 12.5% shift.
  // The next hit at 1.625 is delayed twice as much after slowing down.
  constexpr int block = 48000;
  std::vector<float> output(block * 2);
  output[6000] = .5f;
  if (!session.render(output, block))
    return false;
  const auto latency = static_cast<int>(session.latency());
  const auto shifted = [&](int at, int shift) {
    if (at < 2000 || at + 2000 > block)
      return false;
    auto first = output.begin() + at - 2000;
    auto peak = std::max_element(first, first + 4000);
    return *peak > .2f && std::abs(peak - first - 2000 - shift) <= 48;
  };
  if (!shifted(hit - frames + latency, 750) || !shifted(6000 + latency, retime ? 1500 : 0))
    return false;
  // Live MIDI has no song clock. The sparse input cannot establish an acoustic beat.
  std::fill(output.begin(), output.end(), 0.f);
  output[6000] = .5f;
  return pipeline.midi.configureInput(3, true, session.position()) &&
         session.render(output, block) && shifted(6000 + latency, 0);
}

bool midiHarmonySeekUsesReachedAnchor() {
  constexpr unsigned rate = 48000, quantum = 128;
  Session session;
  const auto *kernel = effetune::registry::find("ModeSwapPlugin");
  if (!kernel || !session.open({rate, 0, 2, quantum}) || !session.startParallel(false))
    return false;
  auto *branch = session.branch(1);
  const PluginSettings swap{
      1, "ModeSwapPlugin", kernel->paramsHash, {0.f, 0.f, 0.f, 0.f, 0.f, 14.f}, {}, false};
  if (!branch || !session.setTelemetryRate(240) || !branch->setTelemetryRate(240) ||
      !session.pipeline()->configure({swap}, descriptor({1})) ||
      !branch->pipeline()->configure({swap}, descriptor({1})))
    return false;
  std::array<float, quantum * 2> block;
  unsigned key = 255, branchKey = 255;
  const auto readKey = [](Session &source, unsigned &value) {
    while (const auto *packet = source.telemetry()->front()) {
      if (packet->bytes < effetune::kTelemetryHeaderBytes + 12 || packet->data[0] != 36)
        return false;
      std::memcpy(&value, packet->data.data() + effetune::kTelemetryHeaderBytes + 8, sizeof(value));
      source.telemetry()->pop();
    }
    return true;
  };
  const auto render = [&] {
    for (unsigned i = 0; i < quantum; ++i) {
      const double time = (session.position() + i) / static_cast<double>(rate);
      double signal = 0;
      for (auto note : {48, 55, 60, 64, 67}) {
        const auto phase = 6.283185307179586 * time * 440.0 * std::exp2((note - 69) / 12.0);
        signal += .08 * (std::sin(phase) + .2 * std::sin(2 * phase));
      }
      block[i] = block[quantum + i] = static_cast<float>(signal);
    }
    return session.render(block, quantum) && readKey(session, key) && readKey(*branch, branchKey);
  };
  for (unsigned i = 0; i < 512; ++i)
    if (!render())
      return false;
  if (key != 0 || branchKey != 0)
    return false;

  session.reserveMidiHarmonySeek(session.position() + 3 * quantum);
  if (!render() || key != 0)
    return false;
  session.cancelMidiHarmonySeekAt(session.position() + quantum);
  for (unsigned i = 0; i < 8; ++i)
    if (!render() || key != 0)
      return false;

  session.reserveMidiHarmonySeek(session.position() + 16 * quantum);
  if (!render() || key != 0)
    return false;
  // A speed command retimes the accepted seek before its original anchor.
  session.retimeMidiHarmonySeek(session.position() + 2 * quantum);
  // Branch B accepts its own later anchor. It must not receive A's seek.
  branch->reserveMidiHarmonySeek(session.position() + 12 * quantum);
  // A scheduled pause after the retimed start allows the seek to be rendered.
  session.cancelMidiHarmonySeekAt(session.position() + 3 * quantum);
  for (unsigned i = 0; i < 12; ++i)
    if (!render() || (i < 2 && key != 0) || branchKey != 0)
      return false;
  if (key != 255)
    return false;
  for (unsigned i = 0; i < 8; ++i)
    if (!render())
      return false;
  if (branchKey != 255)
    return false;
  for (unsigned i = 0; i < 512; ++i)
    if (!render())
      return false;
  if (key != 0 || branchKey != 0)
    return false;
  // A stopped seek accepted only on A must leave B's key untouched.
  session.noteMidiSeek(session.position());
  for (unsigned i = 0; i < 8; ++i)
    if (!render() || branchKey != 0)
      return false;
  return key == 255;
}

bool rendersLargeDevicePeriod() {
  Session session;
  SessionFormat format{384000, 0, 1, 4096, 48000};
  if (!session.open(format) || session.maxBlock() != 32768)
    return false;
  // At 44.1 kHz the same device period needs more than one prepared block.
  format.deviceRate = 44100;
  std::array<float, 4096> output{};
  return session.reconfigureDevice(format) && session.renderDevice(output, format.periodFrames) &&
         session.position() > session.maxBlock();
}

bool rendersPrefixOfWidePipeline() {
  constexpr unsigned frames = 4096, block = 128;
  for (const unsigned width : {2u, 6u, 8u, 10u, 12u, 14u, 16u}) {
    Session session;
    SessionFormat format{48000, 0, 2, block};
    format.pipelineChannels = width;
    if (!session.open(format) || session.format().width() != width)
      return false;
    std::vector<float> input(std::size_t(width) * frames);
    for (unsigned channel = 0; channel < width; ++channel)
      std::fill_n(input.data() + channel * frames, frames, .05f * (channel + 1));
    if (!session.feed().write(input.data(), width, frames, 1, 0))
      return false;
    std::array<float, 2 * block> output{};
    for (unsigned i = 0; i < frames / block / 2; ++i)
      if (!session.renderDevice(output, block))
        return false;
    for (unsigned i = 0; i < block; ++i)
      if (std::abs(output[i] - .05f) > 1e-4f || std::abs(output[block + i] - .1f) > 1e-4f)
        return false;
  }
  return true;
}

bool routesResamplingQuality() {
  FileFifo file;
  Session session;
  session.setFileInput(&file);
  constexpr auto quality = ResamplerQuality::High;
  SessionFormat format{48000, 1, 1, 128, 96000, 44100, quality};
  if (!session.open(format))
    return false;
  const auto checkDelays = [&](unsigned generation) {
    Resampler output(1, format.sampleRate, format.deviceRate, false, quality);
    Resampler feed(1, format.sampleRate, format.sampleRate, true, quality);
    Resampler capture(1, format.captureRate, format.sampleRate, true, quality);
    const FileFifo::TrackInfo track{generation, 1, 0, format.captureRate, 1, 1};
    if (!file.start(track, false))
      return false;
    float sample = 0;
    file.mix(&sample, 1, 1, 0, nullptr, nullptr);
    Resampler trackConverter(1, track.rate, format.sampleRate, false, quality);
    return session.io()->outputDelayFrames() == output.delayInputFrames() &&
           session.feed().delayInputFrames() == feed.delayInputFrames() &&
           session.capture().delayInputFrames() == capture.delayInputFrames() &&
           file.snapshot().converterDelay ==
               trackConverter.delayInputFrames() / trackConverter.inputPerOutput();
  };
  if (!checkDelays(1) || !session.startParallel(false))
    return false;
  auto &branch = *session.branch(1);
  Resampler standard(1, format.sampleRate, format.deviceRate);
  if (branch.format().resamplerQuality != ResamplerQuality::Standard ||
      branch.io()->outputDelayFrames() != standard.delayInputFrames())
    return false;
  format.deviceRate = 44100;
  format.captureRate = 96000;
  return session.reconfigureDevice(format) && checkDelays(2);
}

bool observesPhysicalRender() {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  auto &power = session.power();
  PowerConfig settings;
  settings.enabled = settings.fast = settings.skip = true;
  settings.graph = 2;
  settings.topology = 7;
  settings.seconds = 0;
  power.configure(settings, *session.pipeline(), Directive::full, -1, -1);
  if (!power.command(Directive::full, 3, -1, -1, false))
    return false;
  power.request(13);
  std::array<float, 256> samples{};
  if (!session.render(samples, 128))
    return false;
  bool first = false, observation = false;
  PowerEvent message;
  while (power.take(message)) {
    first |= message.type == PowerEvent::Type::first && message.state.command == 3;
    observation |= message.type == PowerEvent::Type::observation &&
                   message.state.observation == 13 && !message.state.outputActive;
  }
  if (!first || !observation || !power.command(Directive::automatic, 4, 1, 1, false) ||
      !session.render(samples, 128) || !power.state().monitoring ||
      power.state().arm != PowerState::Arm::consumed)
    return false;
  samples[0] = 1;
  if (!session.render(samples, 128) || power.state().monitoring ||
      power.state().directive != Directive::full || samples[0] != 1)
    return false;
  if (!power.command(Directive::zero, 5, 2, -1, false))
    return false;
  samples.fill(1);
  if (!session.render(samples, 128) ||
      std::any_of(samples.begin(), samples.end(), [](auto v) { return v != 0; }))
    return false;
  if (!power.resume(*session.pipeline(), 5, 2, 6) || power.state().directive != Directive::full)
    return false;
  session.output().delay(3, false);
  samples.fill(0);
  samples[0] = .75f;
  samples[128] = -.5f;
  if (!session.render(samples, 128) || samples[0] != 0 || samples[3] != .75f ||
      samples[131] != -.5f)
    return false;
  session.output().fade(0, 4);
  samples.fill(.5f);
  if (!session.render(samples, 128) || session.output().completedGain() != 0 || samples[127] != 0)
    return false;
  return true;
}
bool checksRuntimeFloatingPoint() {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  PluginSettings volume{1, "VolumePlugin", 0x66796aa7u, {0.f}, {}, false};
  auto &p = *session.pipeline();
  if (!p.configure({volume}, descriptor({1})))
    return false;
  for (const auto bad :
       {std::numeric_limits<float>::quiet_NaN(), std::numeric_limits<float>::infinity(),
        -std::numeric_limits<float>::infinity()}) {
    volume.params[0] = bad;
    if (p.update(volume) || p.configure({volume}, descriptor({1})))
      return false;
  }
  std::array<float, 256> signal{};
  if (!session.render(signal, 128))
    return false;
#if defined(__x86_64__) || defined(_M_X64)
  return (_mm_getcsr() & 0x8040u) == 0x8040u;
#elif defined(__aarch64__)
  std::uint64_t fpcr;
  __asm__ volatile("mrs %0, fpcr" : "=r"(fpcr));
  return (fpcr & (std::uint64_t{1} << 24)) != 0;
#else
  return true;
#endif
}
bool mapsStreamBoundaries() {
  auto engine = std::make_unique<effetune::Engine>();
  if (engine->prepare(48000, 2, 128, 65536) != ET_OK)
    return false;
  const auto rhythm = engine->createInstance("RhythmAnalyzerPlugin");
  if (!rhythm)
    return false;
  auto telemetry = std::make_unique<Telemetry>();
  StreamBoundaries boundaries;
  StreamBoundaries::List incoming{{1003, 1}, {1016, 2}}, reclaimed;
  boundaries.reserve(3, incoming, reclaimed);
  // A cancelled start leaves the end reservation intact.
  boundaries.reserve(1, incoming, reclaimed);
  std::optional<std::uint64_t> applied;
  const auto slice = [&](std::uint64_t pipeline, FeedTime source) {
    return boundaries.slice(pipeline, 128, source, *telemetry, 0, VisualizerStage::pipeline,
                            [&](BoundarySlice &window) {
                              window.visit(*engine, rhythm, "RhythmAnalyzerPlugin", 12, applied);
                            });
  };
  if (slice(500, {1000, 0}) != 128 || applied)
    return false;
  if (slice(628, {1000, 1}) != 28 || applied)
    return false;
  if (slice(656, {1028, 1}) != 128 || applied != 644)
    return false;

  const auto note = engine->createInstance("NoteSpectrogramPlugin");
  if (!note)
    return false;
  incoming.push_back({1000, 4u, 1000});
  boundaries.reserve(4u, incoming, reclaimed);
  std::optional<std::uint64_t> noteApplied;
  const auto seekSlice = [&](StreamBoundaries &source, std::uint64_t pipeline,
                             unsigned delay = 300) {
    return source.slice(pipeline, 128, {0, 0}, *telemetry, 0, VisualizerStage::pipeline,
                        [&](BoundarySlice &window) {
                          window.visit(*engine, rhythm, "RhythmAnalyzerPlugin", 0, applied);
                          window.visit(*engine, note, "NoteSpectrogramPlugin", delay, noteApplied);
                        });
  };
  // A native-file seek is on the device pipeline clock, independent of feed.
  if (seekSlice(boundaries, 1024) != 128 || noteApplied || applied != 644)
    return false;
  if (seekSlice(boundaries, 1280) != 128 || noteApplied != 1000 || applied != 644)
    return false;
  // A committed FIFO seek must retain its scope and input-delay compensation on both paths.
  StreamBoundaries parallel;
  boundaries.addFileBoundary(2000, true);
  boundaries.shareFileBoundaries(&parallel);
  for (auto *path : {&boundaries, &parallel}) {
    noteApplied.reset();
    if (seekSlice(*path, 2048) != 128 || noteApplied || applied != 644 ||
        seekSlice(*path, 2304) != 128 || noteApplied != 2000 || applied != 644)
      return false;
  }
  // An eight-second visualizer delay can retain multiple seeks. Even at
  // capacity, the latest one and a following exact Rhythm EOF must both survive.
  constexpr unsigned delay = 48000 * 8;
  const auto delayed = [&](std::uint64_t pipeline) {
    return seekSlice(boundaries, pipeline, delay);
  };
  constexpr unsigned latest = 128 * 128;
  for (unsigned at = 4096; at <= latest; at += 128) {
    boundaries.addFileBoundary(at, true);
    if (delayed(at) != 128 || applied != 644 || noteApplied != 2000)
      return false;
  }
  constexpr unsigned eof = latest + 128 + 31;
  boundaries.addFileBoundary(eof);
  return delayed(latest + 128) == 31 && delayed(eof) == 128 && applied == eof &&
         delayed(latest + delay) == 128 && noteApplied == latest;
}

bool splitsF0AtEachInputBoundary() {
  Session session;
  const auto *kernel = effetune::registry::find("F0SaturationPlugin");
  if (!kernel || !session.open({48000, 0, 2, 128}))
    return false;
  PluginSettings first{1, "F0SaturationPlugin", kernel->paramsHash, {4.f, 0.f, 0.f}, {}, false};
  PluginSettings second{2, "F0SaturationPlugin", kernel->paramsHash, {4.f, .1f, 100.f}, {}, false};
  if (!session.pipeline()->configure({first, second}, descriptor({1, 2})))
    return false;
  StreamBoundaries boundaries;
  constexpr unsigned boundary = 19, delayed = boundary + 10526;
  boundaries.addFileBoundary(boundary);
  const auto slice = [&](unsigned position) {
    return boundaries.slice(
        position, 128, {double(position), 1}, *session.telemetry(), 0, VisualizerStage::pipeline,
        [&](BoundarySlice &window) { session.pipeline()->streamBoundary(window); });
  };
  return slice(0) == boundary && slice(boundary) == 128 &&
         slice(delayed - delayed % 128) == delayed % 128 && slice(delayed) == 128;
}

bool appliesFileBoundaryToBothBranches() {
  Session session;
  if (!session.open({48000, 0, 2, 128}) || !session.startParallel(false))
    return false;
  auto *branch = session.branch(1);
  const auto *kernel = effetune::registry::find("RhythmAnalyzerPlugin");
  if (!branch || !kernel || !session.setTelemetryRate(240) || !branch->setTelemetryRate(240))
    return false;
  const PluginSettings rhythm{
      1, "RhythmAnalyzerPlugin", kernel->paramsHash, {40.f, 240.f, 0.f, 0.f}, {}, false};
  if (!session.pipeline()->configure({rhythm}, descriptor({1})) ||
      !branch->pipeline()->configure({rhythm}, descriptor({1})))
    return false;
  std::array<float, 256> block;
  block.fill(.25f);
  if (!session.render(block, 128) || !session.render(block, 128))
    return false;
  constexpr auto generationOffset = effetune::kTelemetryHeaderBytes + 4;
  const auto drain = [&](Session &source, std::uint32_t &generation, std::uint64_t boundary) {
    bool found = false;
    while (const auto *packet = source.telemetry()->front()) {
      if (packet->bytes >= generationOffset + 4) {
        std::memcpy(&generation, packet->data.data() + generationOffset, sizeof(generation));
        found |= packet->endFrame == boundary;
      }
      source.telemetry()->pop();
    }
    return found;
  };
  std::uint32_t initialA = 0, initialB = 0;
  drain(session, initialA, 0);
  drain(*branch, initialB, 0);
  constexpr auto boundary = 256 + 19;
  session.noteFileBoundary(boundary);
  if (!session.render(block, 128) || !session.render(block, 128))
    return false;
  auto afterA = initialA, afterB = initialB;
  return drain(session, afterA, boundary) && drain(*branch, afterB, boundary) && initialA &&
         initialB && afterA == initialA + 1 && afterB == initialB + 1;
}

bool restartsAutoKeyAtFileBoundary(const char *type, const std::vector<float> &params,
                                   unsigned rate, unsigned expectedLatency, double detuning = 0) {
  constexpr unsigned quantum = 128;
  const unsigned boundary = quantum * 512 * (rate / 48000);
  Session session;
  const auto *kernel = effetune::registry::find(type);
  if (!kernel || !session.open({rate, 0, 2, quantum}))
    return false;
  const PluginSettings settings{1, type, kernel->paramsHash, params, {}, false};
  if (!session.pipeline()->configure({settings}, descriptor({1})))
    return false;
  const unsigned latency = session.latency();
  if (latency != expectedLatency)
    return false;
  const auto source = [=](unsigned frame) {
    constexpr std::array major{48, 55, 60, 64, 67};
    constexpr std::array minor{43, 50, 55, 58, 62};
    const auto &notes = frame < boundary ? major : minor;
    const double time = static_cast<double>(frame < boundary ? frame : frame - boundary) / rate;
    double sample = 0;
    for (const auto note : notes) {
      const auto phase =
          6.283185307179586 * time * 440.0 * std::exp2((note - 69) / 12.0 + detuning / 1200.0);
      sample += .08 * (std::sin(phase) + .2 * std::sin(2 * phase));
    }
    return static_cast<float>(sample);
  };
  std::array<float, quantum * 2> block;
  float previousTail = 0;
  bool reportedMajor = false, restarted = false;
  bool converted = false;
  for (unsigned frame = 0; frame < boundary + latency + quantum * 4; frame += quantum) {
    if (frame == boundary)
      session.noteFileBoundary(boundary);
    for (unsigned i = 0; i < quantum; ++i)
      block[i] = block[quantum + i] = source(frame + i);
    if (!session.render(block, quantum))
      return false;
    while (const auto *packet = session.telemetry()->front()) {
      std::array<std::uint32_t, 3> status{};
      if (packet->bytes < effetune::kTelemetryHeaderBytes + sizeof(status) || packet->data[0] != 36)
        return false;
      std::memcpy(status.data(), packet->data.data() + effetune::kTelemetryHeaderBytes,
                  sizeof(status));
      if (status[0] != rate || status[1] != expectedLatency)
        return false;
      if (frame < boundary)
        reportedMajor = status[2] == 0;
      else
        restarted |= status[2] == 255;
      session.telemetry()->pop();
    }
    for (unsigned i = 0; i < quantum; ++i) {
      const unsigned at = frame + i;
      if (at >= rate + latency && at < rate + latency + 8 * quantum)
        converted |= std::abs(block[i] - source(at - latency)) > .005f;
      if (at >= boundary + latency - quantum && at < boundary + latency)
        previousTail += std::abs(block[i]);
      if (at >= boundary + latency && at < boundary + latency + 3 * quantum &&
          std::abs(block[i] - source(at - latency)) > 2e-6f)
        return false;
    }
  }
  return reportedMajor && restarted && converted && previousTail > .02f;
}

bool comparesSpectrum(bool hq) {
  Session session;
  if (!session.open({48000, 0, 2, 128}))
    return false;
  PluginSettings v{1, "VolumePlugin", 0x66796aa7u, {0.f}, {}, false};
  if (!session.pipeline()->configure({v}, descriptor({1})))
    return false;
  auto setup = session.spectrum().prepare(1, true, true, hq);
  session.spectrum().apply(setup);
  unsigned messages = 0;
  bool valid = true;
  std::array<float, 256> signal;
  for (unsigned b = 0; b < (hq ? 200u : 64u); ++b) {
    for (unsigned i = 0; i < 128; ++i)
      signal[i] = signal[128 + i] = std::sin(float(b * 128 + i) * .1f);
    if (!session.render(signal, 128))
      return false;
    session.spectrum().drain([&](const SpectrumFrame &f) {
      valid &= f.hq == hq && f.compare && f.id == 1 && f.index == messages &&
               f.samples.size() == 8192 &&
               std::equal(f.samples.begin(), f.samples.begin() + 4096, f.samples.begin() + 4096) &&
               f.captured <= f.end;
      if (!hq)
        valid &= f.captured == 4096 + messages * 2048;
      ++messages;
    });
  }
  return valid && messages > 0;
}
bool keepsWetHistoryWhileBypassed() {
  Session s;
  if (!s.open({48000, 0, 2, 128}))
    return false;
  PluginSettings volume{1, "VolumePlugin", 0x66796aa7u, {-6.f}, {}, false};
  if (!s.pipeline()->configure({volume}, descriptor({1})))
    return false;
  PowerConfig power;
  power.enabled = power.skip = true;
  power.count = power.pluginCount = 1;
  power.ids[0] = 1;
  s.power().configure(power, *s.pipeline(), Directive::full, -1, -1);
  s.output().delay(128, false);
  s.setMasterBypass(true);
  std::array<float, 256> block{};
  for (unsigned i = 0; i < 8; ++i) {
    block.fill(.75f);
    if (!s.render(block, 128) || block.back() != .75f)
      return false;
  }
  s.setMasterBypass(false);
  block.fill(0);
  if (!s.render(block, 128) || std::abs(block.back() - .75f * std::pow(10.f, -.3f)) > .0001f)
    return false;
  auto visualizer = std::make_unique<Visualizer>(48000, 128);
  if (!visualizer->configure({{0xf0000001u, 0x811c9dc5u, 0, 1, 1, "LevelMeterPlugin", {}}}))
    return false;
  s.exchangeVisualizer(visualizer);
  if (!s.power().command(Directive::zero, 1, 1, -1, false))
    return false;
  for (unsigned i = 0; i < 100; ++i)
    if (!s.render(block, 128))
      return false;
  return s.telemetry()->front() == nullptr;
}
bool visualizerRunsWithEffectsHidden() {
  Session session;
  constexpr unsigned tap = 0xf0000001u;
  if (!session.open({48000, 0, 2, 128}) || !session.setTelemetryRate(120))
    return false;
  auto visualizer = std::make_unique<Visualizer>(48000, 128);
  if (!visualizer->configure({{tap, 0x811c9dc5u, 0, 1, 1, "LevelMeterPlugin", {}}}))
    return false;
  session.exchangeVisualizer(visualizer);
  std::array<float, 256> block{};
  for (unsigned phase = 0; phase < 3; ++phase) {
    session.telemetry()->enabled = phase == 0;
    session.power().setDisplayBypass(phase == 2);
    unsigned packets = 0;
    for (unsigned i = 0; i < 96; ++i) {
      block.fill(.25f);
      if (!session.render(block, 128) || block.back() != .25f)
        return false;
      while (auto *packet = session.telemetry()->front()) {
        unsigned id = 0;
        std::memcpy(&id, packet->data.data() + 4, sizeof(id));
        if (id == tap)
          ++packets;
        session.telemetry()->pop();
      }
    }
    if (packets < 2) {
      std::cerr << "Visualizer phase " << phase << " delivered " << packets << " packets\n";
      return false;
    }
  }
  return true;
}
bool discardsQueuedSpectrumBeforeReset() {
  Session s;
  const PluginSettings volume{1, "VolumePlugin", 0x66796aa7u, {0}, {}, false};
  if (!s.open({48000, 0, 2, 128}) || !s.pipeline()->configure({volume}, descriptor({1})))
    return false;
  auto track = s.spectrum().prepare(1, true, false, false);
  s.spectrum().apply(track);
  std::array<float, 256> samples{};
  for (int i = 0; i < 8; ++i) {
    samples.fill(-1);
    if (!s.render(samples, 128))
      return false;
  }
  s.spectrum().reset();
  unsigned records = 0;
  bool clean = true;
  for (int i = 0; i < 32; ++i) {
    samples.fill(1);
    if (!s.render(samples, 128))
      return false;
    s.spectrum().drain([&](const SpectrumFrame &f) {
      ++records;
      clean &= f.index == 0 && f.captured == 40 * 128 &&
               std::all_of(f.samples.begin(), f.samples.end(), [](float v) { return v == 1; });
    });
  }
  return clean && records == 1;
}
bool restartsSpectrumGenerationAfterOverflow() {
  Session s;
  const PluginSettings volume{1, "VolumePlugin", 0x66796aa7u, {0}, {}, false};
  if (!s.open({48000, 0, 2, 128}) || !s.pipeline()->configure({volume}, descriptor({1})))
    return false;
  s.spectrum().apply(s.spectrum().prepare(1, true, false, false));
  std::array<float, 256> samples{};
  std::vector<std::pair<unsigned, unsigned>> frames;
  // Blocks 64-102 are not drained, so the 32-block ring overflows and the capture restarts.
  for (unsigned b = 0; b < 168; ++b) {
    if (!s.render(samples, 128))
      return false;
    if (b < 64 || b >= 103)
      s.spectrum().drain(
          [&](const SpectrumFrame &f) { frames.emplace_back(f.generation, f.index); });
  }
  // The renderer drops a frame unless (generation, index) increases, so every frame must.
  return frames.size() > 4 && frames.front().first != frames.back().first &&
         std::adjacent_find(frames.begin(), frames.end(),
                            [](const auto &a, const auto &b) { return b <= a; }) == frames.end();
}
} // namespace

int main() {
  using namespace effetune::audio;
  if (!fileFifoConcatenates() || !fileFifoConvertsGaplessly() || !fileFifoKeepsChannels() ||
      !fileFifoFlushesAndCancels() || !fileFifoDeclinesNextAfterEnd() ||
      !fileSeekCommitsOnFirstMixedFrame()) {
    std::cerr << "File PCM continuity, conversion, or lifecycle failed\n";
    return 1;
  }
  if (!visualizerRunsWithEffectsHidden())
    return 1;
  if (!discardsQueuedSpectrumBeforeReset()) {
    std::cerr << "Spectrum retained pre-reset samples\n";
    return 1;
  }
  if (!restartsSpectrumGenerationAfterOverflow()) {
    std::cerr << "Spectrum restart reused a stale generation\n";
    return 1;
  }
  if (!loadsIrAsset(true)) {
    std::cerr << "Retired IR was not detached at publish\n";
    return 1;
  }
  if (!splitsF0AtEachInputBoundary()) {
    std::cerr << "F0 Saturation missed a sample-accurate input boundary\n";
    return 1;
  }
  if (!appliesFileBoundaryToBothBranches()) {
    std::cerr << "File PCM boundary did not reset both analyzers\n";
    return 1;
  }
  const std::vector<float> modeSwap{0.f, 0.f, 0.f, 0.f, 0.f, 14.f};
  const std::vector<float> pitchCorrection{100.f, 0.f, 1.f, 0.f, 440.f, 8.f, 2.f};
  if (!restartsAutoKeyAtFileBoundary("ModeSwapPlugin", modeSwap, 48000, 11264) ||
      !restartsAutoKeyAtFileBoundary("ModeSwapPlugin", modeSwap, 96000, 22654) ||
      !restartsAutoKeyAtFileBoundary("PitchCorrectionPlugin", pitchCorrection, 48000, 11264, 30) ||
      !restartsAutoKeyAtFileBoundary("PitchCorrectionPlugin", pitchCorrection, 96000, 22654, 30) ||
      !restartsAutoKeyAtFileBoundary("JustIntonationPlugin", {7.f, 2.f}, 48000, 5963) ||
      !restartsAutoKeyAtFileBoundary("JustIntonationPlugin", {7.f, 2.f}, 96000, 11956)) {
    std::cerr << "Failed to preserve the delayed tail or reset automatic key detection at a file "
                 "boundary\n";
    return 1;
  }
  if (!exchangesRoomEqDuringPlayback(false) || !exchangesRoomEqDuringPlayback(true)) {
    std::cerr << "Room EQ asset replacement, cancellation or latency recovery "
                 "failed\n";
    return 1;
  }
  if (!exchangesDisabledRoomEqWithoutDry()) {
    std::cerr << "Disabled Room EQ waited for a dry transition\n";
    return 1;
  }
  if (!reclaimsDisplayPassthrough(true) || !reclaimsDisplayPassthrough(false)) {
    std::cerr << "A processing effect blocked reuse of its obsolete display passthrough\n";
    return 1;
  }
  if (!replacesSkippedKernel(true) || !replacesSkippedKernel(false)) {
    std::cerr << "A skipped effect retained its kernel or could not be restored at capacity\n";
    return 1;
  }
  if (!loadsIrAsset(false, true)) {
    std::cerr << "A skipped effect could not rebuild its cached impulse response\n";
    return 1;
  }
  if (!routesResamplingQuality()) {
    std::cerr << "Session resampling quality did not reach the expected converters\n";
    return 1;
  }
  if (!swingFollowsMidiAtItsInput(false) || !swingFollowsMidiAtItsInput(true)) {
    std::cerr << "Swing lost MIDI alignment or retained a song clock during live input\n";
    return 1;
  }
  if (!midiHarmonySeekUsesReachedAnchor()) {
    std::cerr << "MIDI seek lost its accepted anchor or reset after cancellation\n";
    return 1;
  }
  if (!keepsWetHistoryWhileBypassed() || !preservesRamp() || !loadsIrAsset(false) ||
      !gatesLatencyChanges() || !rendersLargeDevicePeriod() || !rendersPrefixOfWidePipeline() ||
      !observesPhysicalRender() || !checksRuntimeFloatingPoint() || !mapsStreamBoundaries() ||
      !comparesSpectrum(false) || !comparesSpectrum(true)) {
    std::cerr << "Pipeline state or impulse response test failed\n";
    return 1;
  }
  if (pffft_simd_size() != 4)
    return 1;
  Frame before{FrameKind::Feed, JsonValue::Object{{"type", "test"}}, {0, 127, 255}};
  std::stringstream wire;
  writeFrame(wire, before);
  Frame after;
  if (!readFrame(wire, after) || after.message.Serialize() != before.message.Serialize() ||
      after.kind != before.kind || after.attachment != before.attachment || readFrame(wire, after))
    return 1;
  Frame checkpoints{FrameKind::Control, JsonValue::Object{{"type", "midiCheckpoints"}},
                    std::vector<std::uint8_t>(4u * 1024u * 1024u + 3, 73)};
  checkpoints.attachment.back() = 159;
  std::stringstream checkpointWire;
  std::barrier startWriting(2);
  constexpr unsigned rejections = 32;
  std::thread fileReader([&] {
    startWriting.arrive_and_wait();
    for (unsigned i = 0; i < rejections; ++i) {
      writeFrame(checkpointWire,
                 {FrameKind::Control,
                  JsonValue::Object{
                      {"type", "fileNextResult"}, {"track", double(i + 1)}, {"accepted", false}},
                  {}});
    }
  });
  startWriting.arrive_and_wait();
  writeFrame(checkpointWire, checkpoints);
  fileReader.join();
  unsigned acknowledged = 0, transfers = 0;
  while (readFrame(checkpointWire, after)) {
    if (after.message.GetString("type") == "fileNextResult") {
      if (after.message.GetUInt32("track") != ++acknowledged ||
          after.message.GetBool("accepted") != false || !after.attachment.empty())
        return 1;
    } else if (after.message.GetString("type") == "midiCheckpoints" &&
               after.attachment == checkpoints.attachment) {
      ++transfers;
    } else {
      return 1;
    }
  }
  if (acknowledged != rejections || transfers != 1)
    return 1;
  std::stringstream multiplexed;
  writeFrame(multiplexed,
             {FrameKind::Control,
              JsonValue::Object{{"type", "attachmentPart"},
                                {"message", JsonValue::Object{{"type", "midiTransport"}}},
                                {"offset", 0.},
                                {"byteLength", 3.}},
              {7, 8}});
  writeFrame(multiplexed, before);
  writeFrame(multiplexed, {FrameKind::Control, JsonValue::Object{{"type", "feedSilence"}}, {}});
  writeFrame(
      multiplexed,
      {FrameKind::Control, JsonValue::Object{{"type", "attachmentPart"}, {"offset", 2.}}, {9}});
  std::vector<FrameKind> received;
  if (!readFrame(multiplexed, after, [&](const Frame &f) { received.push_back(f.kind); }) ||
      received != std::vector{FrameKind::Feed, FrameKind::Control} ||
      after.message.GetString("type") != "midiTransport" ||
      after.attachment != std::vector<std::uint8_t>{7, 8, 9})
    return 1;
  for (const auto frames : {13u, 127u, 480u, 2049u}) {
    NullDevice device;
    if (!device.session.open({44100, 6, 2, 127}))
      return 1;
    std::vector<float> signal(std::size_t(frames) * 6);
    for (std::size_t i = 0; i != signal.size(); ++i)
      signal[i] = static_cast<float>(i) / signal.size();
    std::vector<std::uint8_t> bytes(signal.size() * sizeof(float));
    std::memcpy(bytes.data(), signal.data(), bytes.size());
    if (bytes != device.render(bytes, frames) || device.session.position() != frames)
      return 1;
  }
  return 0;
}
