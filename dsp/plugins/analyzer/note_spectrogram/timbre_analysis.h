#pragma once
#include "timbre_weights.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>

namespace effetune::plugins::analyzer {
// This observer only consumes timestamped model features. Note boundaries belong to its caller.
class TimbreAnalysis final {
public:
  static constexpr std::uint32_t kPitches = 88u, kDelayFrames = 1u, kHistory = 12u + kDelayFrames,
                                 kPoints = 3u, kFeatureSize = 536u, kChannels = 48u, kWidth = 48u,
                                 kHidden = 80u, kLayers = 2u, kInput = kPoints * kFeatureSize;
  static constexpr std::uint32_t kOpenEnd = 0xffffffffu;
  struct Result {
    std::uint32_t noteId = 0u, midi = 0u, start = 0u, end = kOpenEnd, event = 0u;
    std::array<float, 9> probabilities{};
  };
  struct Frame {
    std::uint32_t index = kOpenEnd;
    std::array<float, 88u * 216u> a{};
    std::array<float, 88u * 64u> c{};
    std::array<float, 600> amplitudes{};
    std::array<float, 64> envelope{};
  };
  void reset() noexcept {
    for (auto &frame : history_)
      frame.index = kOpenEnd;
    for (auto &notes : notes_)
      for (auto &note : notes)
        note.result.noteId = 0u;
    active_.fill(kOpenEnd);
    observations_ = decisions_ = 0u;
    chunk_count_ = chunk_cursor_ = batch_count_ = 0u;
    record_count_ = record_head_ = 0u;
    for (auto &record : sounding_)
      record.noteId = 0u;
    stored_ = cursor_ = 0;
  }
  Frame &beginFrame(std::uint32_t index) noexcept {
    auto &frame = history_[index % kHistory];
    frame.index = index;
    return frame;
  }
  Frame &frame(std::uint32_t index) noexcept { return history_[index % kHistory]; }
  const Frame *find(std::uint32_t index) const noexcept {
    const auto &frame = history_[index % kHistory];
    return frame.index == index ? &frame : nullptr;
  }
  static void setInput(Frame &frame, const float *short_window, const float *long_window) noexcept {
    for (auto channel = 0u; channel < 2u; ++channel) {
      const auto *input = channel ? long_window : short_window;
      auto *amplitude = frame.amplitudes.data() + channel * 300u;
      for (auto bin = 0u; bin < 300u; ++bin)
        amplitude[bin] = std::expm1(input[bin]) * 1.0e-4F;
      for (auto band = 0u; band < 32u; ++band) {
        const auto begin = band * 300u / 32u, end = (band + 1u) * 300u / 32u;
        float energy = 0.0F;
        for (auto bin = begin; bin < end; ++bin)
          energy += amplitude[bin] * amplitude[bin];
        frame.envelope[channel * 32u + band] =
            10.0F * std::log10(energy / static_cast<float>(end - begin) + 1.0e-12F);
      }
    }
  }
  template <class Emit> void start(std::uint32_t pitch, std::uint32_t origin, Emit emit) noexcept {
    if (!find(origin))
      return;
    stop(pitch, origin, emit);
    auto &notes = notes_[pitch];
    for (auto slot = 0u; slot < notes.size(); ++slot) {
      auto &note = notes[slot];
      if (note.result.noteId)
        continue;
      note = {};
      if (++next_id_ == 0u)
        ++next_id_;
      note.result = {next_id_, pitch + 21u, origin, kOpenEnd, 1u, {}};
      active_[pitch] = slot;
      emit(note.result);
      return;
    }
  }
  template <class Emit> void stop(std::uint32_t pitch, std::uint32_t end, Emit emit) noexcept {
    if (active_[pitch] == kOpenEnd)
      return;
    auto &note = notes_[pitch][active_[pitch]];
    note.result.end = end;
    auto &sounding = sounding_[pitch];
    if (sounding.noteId == note.result.noteId)
      sounding.end = end;
    note.result.event = 3u;
    emit(note.result);
    active_[pitch] = kOpenEnd;
    if (note.observations == kPoints)
      note.result.noteId = 0u;
  }
  // Build a bounded work list after all note boundaries for this frame are known.
  // The caller spreads these chunks over the remaining analysis slots.
  void beginAdvance(std::uint32_t confirmed) noexcept {
    chunk_count_ = chunk_cursor_ = batch_count_ = 0u;
    for (auto pitch = 0u; pitch < kPitches; ++pitch)
      for (auto &note : notes_[pitch]) {
        if (!note.result.noteId || note.observations == kPoints)
          continue;
        auto observation = note.observations;
        while (observation < kPoints && note.result.start + 2u * observation <= confirmed) {
          addChunk(ChunkKind::Observe, 1128.52, &note, pitch, observation);
          ++observation;
        }
        if (observation == kPoints) {
          const auto index = batch_count_++;
          pending_[index] = &note;
          for (auto part = 0u; part < kPoints; ++part)
            addChunk(ChunkKind::Project, kProjectionCost, &note, index, part);
        }
      }
    if (!batch_count_)
      return;
    addChunk(ChunkKind::Insert, 313.724);
    auto context = batch_count_, candidates = 0u, retained = batch_count_;
    for (auto i = 0u; i < record_count_; ++i) {
      const auto time = records_[(record_head_ + kRecords - 1u - i) % kRecords];
      if (time > confirmed)
        continue;
      const auto age = confirmed - time;
      if (age >= 750u)
        break;
      ++context;
      if (age <= 350u)
        ++retained;
      if (age > 0u && age <= 200u && candidates < kCandidates)
        ++candidates;
    }
    // Keep the previous per-note MAC budget. Reserve context first, then allocate
    // channels in groups of four and use the remainder for older notes.
    constexpr unsigned kAttentionMacs = 56u * kLayers;
    constexpr unsigned kProjectionMacs = kPoints * kFeatureSize;
    const auto budget = 60768u + 1416u * candidates - 33465u - 2752u;
    const auto available = budget - kAttentionMacs * std::min(128u, retained);
    active_columns_ = std::min(kChannels, 4u * (available / (4u * kProjectionMacs)));
    current_limit_ = std::min(kSpan, (budget - active_columns_ * kProjectionMacs) / kAttentionMacs);

    // All notes at this boundary share context. Finish each layer for the entire
    // group before making its keys and values visible to the next layer.
    context = std::min(context, kRecords);
    for (auto i = 0u; i < batch_count_; ++i)
      addChunk(ChunkKind::Encode, 2.46781 * context + 303.46, nullptr, i);
    const double layer_cost = (316.195 * candidates + 10297.0 + 613.724 + 763.724) / kLayers;
    for (auto layer = 0u; layer < kLayers; ++layer)
      for (auto i = 0u; i < batch_count_; ++i)
        addChunk(ChunkKind::Attend, layer_cost, nullptr, i, layer);
    addChunk(ChunkKind::Emit, 13.9416 * batch_count_ + 33.5521);
  }
  bool advancePending() const noexcept { return chunk_cursor_ < chunk_count_; }
  double nextAdvanceCost() const noexcept { return chunks_[chunk_cursor_].cost; }
  double advanceCost() const noexcept {
    double result = 0.0;
    for (auto i = 0u; i < chunk_count_; ++i)
      result += chunks_[i].cost;
    return result;
  }
  template <class Emit> void advanceChunk(Emit emit) noexcept {
    if (!advancePending())
      return;
    const auto &chunk = chunks_[chunk_cursor_++];
    switch (chunk.kind) {
    case ChunkKind::Observe: {
      auto &note = *chunk.note;
      // The onset is already nine hops old at confirmation. These observations
      // use completed frames and do not extend the four-hop decision deadline.
      constexpr unsigned offsets[kPoints] = {1u, 6u, 11u};
      const auto *source = find(note.result.start + offsets[chunk.part]);
      if (source)
        observation(*source, chunk.index, note.input.data() + chunk.part * kFeatureSize);
      ++note.observations;
      ++observations_;
      break;
    }
    case ChunkKind::Project: {
      auto &record = batch_[chunk.index];
      if (!chunk.part) {
        record = {};
        record.boundary = chunk.note->result;
        record.time = record.boundary.start + 4u;
        const auto *last = find(record.boundary.start + 10u);
        double energy = 0;
        if (last)
          for (unsigned i = 0; i < 216; ++i) {
            const double u = roundHalf(last->a[(record.boundary.midi - 21u) * 216u + i]);
            energy += u * u;
          }
        record.level = static_cast<float>(std::sqrt(energy / 216.0));
      }
      extract(chunk.note->input.data() + chunk.part * kFeatureSize,
              record.embedding.data() + chunk.part * kChannels);
      break;
    }
    case ChunkKind::Insert:
      insertBatch(batch_.data(), batch_count_);
      cursor_ = (cursor_ + batch_count_) % kSpan;
      stored_ = std::min(kSpan, stored_ + batch_count_);
      break;
    case ChunkKind::Encode:
      encode(batch_[chunk.index], entry(chunk.index));
      break;
    case ChunkKind::Attend:
      mix(batch_[chunk.index], entry(chunk.index), chunk.part);
      break;
    case ChunkKind::Emit:
      for (auto i = 0u; i < batch_count_; ++i) {
        auto &note = *pending_[i];
        note.result.probabilities = batch_[i].boundary.probabilities;
        ++decisions_;
        note.result.event = 2u;
        emit(note.result);
        if (note.result.end != kOpenEnd)
          note.result.noteId = 0u;
      }
      break;
    }
  }
  // Synchronous entry point for reference tests and offline callers.
  template <class Emit> void advance(std::uint32_t confirmed, Emit emit) noexcept {
    beginAdvance(confirmed);
    while (advancePending())
      advanceChunk(emit);
  }
  static void observation(const Frame &frame, unsigned pitch, float *dest) noexcept {
    using namespace timbre_weights;
    std::array<float, kFeatureSize> data;
    detail(frame, pitch, data.data());
    for (unsigned c = 0; c < kFeatureSize; ++c)
      dest[c] = roundHalf((roundHalf(data[c]) - kWeights[kMu + c]) / kWeights[kSd + c]);
  }
  std::uint64_t observations() const noexcept { return observations_; }
  std::uint64_t decisions() const noexcept { return decisions_; }

private:
  // Retain the scheduler's calibrated frame and projection cost distribution.
  static constexpr double kProjectionCost = (8.0 * 882.965 + 263.724) / kPoints;
  static constexpr unsigned kRecords = 4096u, kCandidates = 192u, kSpan = 224u;
  struct Record {
    Result boundary{};
    std::uint32_t time = 0u;
    std::array<float, kPoints * kChannels + 14> embedding{};
    std::array<float, kWidth> state{};
    std::array<float, 9> direct_logits{};
    float level = 0.0F;
  };
  static void detail(const Frame &source, unsigned pitch, float *dest) noexcept {
    std::copy_n(source.a.data() + pitch * 216u, 216u, dest);
    std::copy_n(source.c.data() + pitch * 64u, 64u, dest + 216u);
    std::copy_n(source.envelope.data(), 64u, dest + 280u);
    for (unsigned channel = 0; channel < 2; ++channel) {
      const auto *p = source.amplitudes.data() + 300u * channel;
      for (unsigned h = 0; h < 16; ++h) {
        const auto center = static_cast<float>(pitch * 3u + 1u) + 36.F * std::log2(1.F + h);
        const auto middle = static_cast<float>(pitch * 3u + 1u) + 36.F * std::log2(1.5F + h);
        for (unsigned j = 0; j < 6; ++j) {
          const auto pos = j == 5 ? middle : center + j - 2.F;
          dest[344u + channel * 96u + h * 6 + j] =
              (pos >= 0.F && pos <= 299.F) ? std::log1p(10000.F * interpolate(p, pos)) : 0.F;
        }
      }
    }
  }

  struct Entry {
    unsigned time{}, midi{};
    std::array<std::array<float, 64>, kLayers> kv{};
  };
  Entry &entry(unsigned index) noexcept {
    return memory_[(cursor_ + kSpan + index - batch_count_) % kSpan];
  }
  std::array<Entry, kSpan> memory_{};
  unsigned cursor_ = 0, stored_ = 0, active_columns_ = 0, current_limit_ = 0;
  static float gelu(float u) noexcept { return .5F * u * (1.F + std::erf(u * .7071067811865475F)); }
  template <unsigned N>
  static void normalize(const float *src, float *out, unsigned at, bool active = false) noexcept {
    float mu = 0.f, var = 0.f;
    for (unsigned j = 0; j < N; ++j)
      mu += src[j];
    mu /= N;
    for (unsigned j = 0; j < N; ++j) {
      const auto v = src[j] - mu;
      var += v * v;
    }
    float inv = 1.F / std::sqrt(var / N + 1.e-5F);
    const auto *w = timbre_weights::kWeights.data() + at;
    for (unsigned j = 0; j < N; ++j) {
      float v = (src[j] - mu) * inv * w[j] + w[N + j];
      out[j] = active ? gelu(v) : v;
    }
  }
  void extract(const float *input, float *out) const noexcept {
    using namespace timbre_weights;
    std::array<float, kChannels> y{};
    std::copy_n(kWeights.data() + kFrameB, active_columns_, y.data());
    for (unsigned i = 0; i < kFeatureSize; ++i) {
      const auto x = input[i];
      const auto *row = kWeights.data() + kFrame + kChannels * i;
      for (unsigned j = 0; j < active_columns_; j += 4u) {
        y[j] += x * row[j];
        y[j + 1] += x * row[j + 1];
        y[j + 2] += x * row[j + 2];
        y[j + 3] += x * row[j + 3];
      }
    }
    normalize<kChannels>(y.data(), out, kFrameN, true);
  }
  void startLayer(Record &r, Entry &slot, unsigned depth) noexcept {
    using namespace timbre_weights;
    const auto &o = blocks[depth];
    std::array<float, kWidth> norm;
    normalize<kWidth>(r.state.data(), norm.data(), o.norm);
    linear<kWidth, 64>(norm.data(), slot.kv[depth].data(), o.keys, o.keysB);
  }
  void mix(Record &r, Entry &slot, unsigned layer) noexcept {
    using namespace timbre_weights;
    const auto &o = blocks[layer];
    const auto &self = slot.kv[layer];
    const auto *bias = kWeights.data() + o.position;
    std::array<const float *, kSpan> source;
    std::array<std::array<float, 4>, kSpan> score;
    std::array<float, 4> maximum{};
    unsigned count = 0;
    auto position = cursor_;
    for (unsigned i = 0; i < std::min(stored_, current_limit_); ++i) {
      position = position ? position - 1 : kSpan - 1;
      const auto &p = memory_[position];
      const auto dt = slot.time - p.time;
      if (dt > 720u)
        break;
      const auto dp =
          static_cast<float>(p.midi > slot.midi ? p.midi - slot.midi : slot.midi - p.midi);
      const auto *key = p.kv[layer].data() + 16;
      const int d = static_cast<int>(slot.midi) - static_cast<int>(p.midi);
      const unsigned offset = static_cast<unsigned>(std::clamp(d + 30, 0, 60));
      const auto *rel = kWeights.data() + kInterval + 4u * (layer * 61u + offset);
      const auto *lag = kWeights.data() + kDelay + 4u * (layer * 25u + std::min(dt / 3u, 24u));
      source[count] = key + 16;
      for (unsigned h = 0; h < 4; ++h) {
        float dot = 0;
        for (unsigned a = 4 * h; a < 4 * h + 4; ++a)
          dot += self[a] * key[a];
        float x = .5F * dot + dt * bias[h] + dp * bias[4 + h] + (dp == 0.F ? bias[h + 8] : 0.F);
        x += rel[h] + lag[h];
        if (!count || x > maximum[h])
          maximum[h] = x;
        score[count][h] = x;
      }
      ++count;
    }
    std::array<float, 32> values{};
    for (unsigned h = 0; h < 4; ++h) {
      float denominator = 0.F;
      for (unsigned a = 0; a < count; ++a) {
        const auto weight = std::exp(score[a][h] - maximum[h]);
        denominator += weight;
        const auto *s = source[a] + 8 * h;
        for (unsigned j = 0; j < 8; ++j)
          values[8 * h + j] += s[j] * weight;
      }
      const float inv = 1.F / denominator;
      for (unsigned j = 0; j < 8; ++j)
        values[8 * h + j] *= inv;
    }
    std::array<float, kWidth> tmp;
    linear<32, kWidth>(values.data(), tmp.data(), o.post, o.postB);
    for (unsigned j = 0; j < kWidth; ++j)
      r.state[j] += tmp[j];
    normalize<kWidth>(r.state.data(), tmp.data(), o.nn);
    std::array<float, kHidden> mix;
    linear<kWidth, kHidden>(tmp.data(), mix.data(), o.fc, o.fcB);
    for (float &x : mix)
      x = gelu(x);
    linear<kHidden, kWidth>(mix.data(), tmp.data(), o.out, o.outB);
    for (unsigned j = 0; j < kWidth; ++j)
      r.state[j] += tmp[j];
    if (layer + 1 < kLayers)
      startLayer(r, slot, layer + 1u);
    else {
      normalize<kWidth>(r.state.data(), tmp.data(), kFinalN);
      std::array<float, 9> logits;
      linear<kWidth, 9>(tmp.data(), logits.data(), kFinal, kFinalB);
      std::array<float, 9> gate;
      linear<kWidth, 9>(tmp.data(), gate.data(), kGate, kGateB);
      for (unsigned j = 0; j < 9; ++j) {
        const float weight = 1.f / (1.f + std::exp(-gate[j]));
        logits[j] += weight * (r.direct_logits[j] - logits[j]);
      }
      softmax(logits.data(), r.boundary.probabilities.data());
    }
  }
  void encode(Record &record, Entry &slot) noexcept {
    using namespace timbre_weights;
    auto *ctx = record.embedding.data() + kPoints * kChannels;
    contextFeatures(record, ctx);
    for (unsigned j = 0; j < 11; ++j)
      ctx[j] = roundHalf(ctx[j]);
    ctx[11] = static_cast<float>(record.boundary.midi - 21u) / 87.F;
    ctx[12] = static_cast<float>(std::min(record.boundary.end - record.boundary.start, 4u));
    ctx[13] = record.level;
    std::array<float, kWidth> h;
    linear<kPoints * kChannels + 14, kWidth>(record.embedding.data(), h.data(), kPre, kPreB);
    normalize<kWidth>(h.data(), record.state.data(), kAcoustic, true);
    normalize<kWidth>(record.state.data(), h.data(), kDirectN);
    linear<kWidth, 9>(h.data(), record.direct_logits.data(), kDirect, kDirectB);
    slot.time = record.time;
    slot.midi = record.boundary.midi;
    startLayer(record, slot, 0u);
  }

  static void softmax(const float *logits, float *probabilities) noexcept {
    auto maximum = logits[0];
    for (auto i = 1u; i < 9u; ++i)
      if (logits[i] > maximum)
        maximum = logits[i];
    float sum = 0.0F;
    for (auto i = 0u; i < 9u; ++i)
      sum += probabilities[i] = std::exp(logits[i] - maximum);
    for (auto i = 0u; i < 9u; ++i)
      probabilities[i] /= sum;
  }
  // Match the model's binary16 storage boundaries, using round-to-nearest-even.
  static float roundHalf(float value) noexcept {
    std::uint32_t bits;
    std::memcpy(&bits, &value, sizeof(bits));
    const auto sign = bits & 0x80000000u;
    const auto magnitude = bits & 0x7fffffffu;
    std::uint32_t rounded;
    if (magnitude >= 0x7f800000u)
      return value;
    if (magnitude >= 0x38800000u) {
      rounded = (magnitude + 0xfffu + ((magnitude >> 13u) & 1u)) & 0xffffe000u;
      if (rounded >= 0x47800000u)
        rounded = 0x7f800000u;
    } else {
      const auto exponent = magnitude >> 23u;
      if (exponent < 102u)
        rounded = 0u;
      else {
        const auto shift = 126u - exponent;
        const auto mantissa = (magnitude & 0x7fffffu) | 0x800000u;
        const auto units =
            (mantissa + ((1u << (shift - 1u)) - 1u) + ((mantissa >> shift) & 1u)) >> shift;
        const auto small = static_cast<float>(units) * 0x1p-24F;
        std::memcpy(&rounded, &small, sizeof(rounded));
      }
    }
    rounded |= sign;
    std::memcpy(&value, &rounded, sizeof(value));
    return value;
  }
  void insertBatch(const Record *batch, std::uint32_t count) noexcept {
    for (unsigned i = 0; i < count; ++i) {
      const auto &record = batch[i];
      records_[record_head_] = record.time;
      record_head_ = (record_head_ + 1u) % kRecords;
      if (record_count_ < kRecords)
        ++record_count_;
      sounding_[record.boundary.midi - 21u] = record.boundary;
    }
  }

  void contextFeatures(const Record &self, float *output) const noexcept {
    const auto midi = static_cast<float>(self.boundary.midi);
    for (auto i = 0u; i < 6u; ++i) {
      const auto distance = (midi - (24.0F + 14.4F * i)) / 7.2F;
      output[i] = std::exp(-.5F * distance * distance);
    }
    auto low = self.boundary.midi, high = low, count = 1u;
    for (const auto &boundary : sounding_) {
      if (!boundary.noteId || boundary.noteId == self.boundary.noteId ||
          boundary.start + 4u > self.time || boundary.end <= self.time)
        continue;
      low = boundary.midi < low ? boundary.midi : low;
      high = boundary.midi > high ? boundary.midi : high;
      ++count;
    }
    output[6] = static_cast<float>(low - 21u) / 87.0F;
    output[7] = static_cast<float>(high - 21u) / 87.0F;
    output[8] = std::log1p(static_cast<float>(count));
    output[9] = (midi - low) / 12.0F;
    output[10] = (high - midi) / 12.0F;
  }
  static float interpolate(const float *amplitude, float position) noexcept {
    const auto bounded = position < 0.0F ? 0.0F : position > 299.0F ? 299.0F : position;
    const auto lower = static_cast<std::uint32_t>(bounded);
    const auto upper = lower < 299u ? lower + 1u : lower;
    const auto alpha = bounded - static_cast<float>(lower);
    return amplitude[lower] * (1.0F - alpha) + amplitude[upper] * alpha;
  }
  template <std::uint32_t Inputs, std::uint32_t Outputs>
  static void linear(const float *input, float *output, std::size_t weight,
                     std::size_t bias) noexcept {
    std::copy_n(timbre_weights::kWeights.data() + bias, Outputs, output);
    for (auto i = 0u; i < Inputs; ++i) {
      const auto *row = timbre_weights::kWeights.data() + weight + i * Outputs;
      for (auto j = 0u; j < Outputs; ++j)
        output[j] += input[i] * row[j];
    }
  }
  struct Note {
    Result result{};
    std::array<float, kInput> input{};
    std::uint32_t observations = 0u;
  };
  enum class ChunkKind : std::uint8_t { Observe, Project, Insert, Encode, Attend, Emit };
  struct Chunk {
    ChunkKind kind = ChunkKind::Observe;
    double cost = 0.0;
    Note *note = nullptr;
    std::uint32_t index = 0u, part = 0u;
  };
  void addChunk(ChunkKind kind, double cost, Note *note = nullptr, std::uint32_t index = 0u,
                std::uint32_t part = 0u) noexcept {
    if (chunk_count_ == 0u)
      cost += 1090.74;
    chunks_[chunk_count_++] = {kind, cost, note, index, part};
  }
  // One observation and one projection per point, plus an encoder, attention
  // layers and two group operations. Up to three pending notes per pitch.
  std::array<Chunk, 2u + kPitches * 3u * (2u * kPoints + 1u + kLayers)> chunks_{};
  std::uint32_t chunk_count_ = 0u, chunk_cursor_ = 0u, batch_count_ = 0u;
  std::array<Frame, kHistory> history_{};
  std::array<std::array<Note, 3>, kPitches> notes_{};
  std::array<std::uint32_t, kPitches> active_{};
  std::array<std::uint32_t, kRecords> records_{};
  std::array<Result, kPitches> sounding_{};
  std::array<Record, kPitches * 3u> batch_{};
  std::array<Note *, kPitches * 3u> pending_{};
  std::uint32_t record_head_ = 0u, record_count_ = 0u;
  std::uint32_t next_id_ = 0u;
  std::uint64_t observations_ = 0u, decisions_ = 0u;
};
} // namespace effetune::plugins::analyzer
