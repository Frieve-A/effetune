#pragma once
// Control frames between the audio engine and one VST 3 host node (PROTOCOL 3.2). They use
// the wire layout of frame.h: u32 length, u8 kind (always Control), u32 JSON size, the JSON
// object and the attachment bytes. Both processes include this header.
#include "protocol.h"

#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace effetune::pluginframe {
using openhome::JsonValue;
constexpr std::uint8_t kControl = 1;
constexpr std::uint32_t kMaxBytes = 256u * 1024u * 1024u;

struct Message {
  JsonValue json;
  std::vector<std::uint8_t> bytes;
};

inline void putU32(std::vector<std::uint8_t> &out, std::uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8)
    out.push_back(std::uint8_t(value >> shift));
}

inline std::uint32_t getU32(const std::uint8_t *in) {
  return std::uint32_t(in[0]) | std::uint32_t(in[1]) << 8 | std::uint32_t(in[2]) << 16 |
         std::uint32_t(in[3]) << 24;
}

inline std::vector<std::uint8_t> encode(const JsonValue &json,
                                        const std::vector<std::uint8_t> &bytes = {}) {
  const std::string text = json.Serialize();
  std::vector<std::uint8_t> out;
  out.reserve(9 + text.size() + bytes.size());
  putU32(out, std::uint32_t(5 + text.size() + bytes.size()));
  out.push_back(kControl);
  putU32(out, std::uint32_t(text.size()));
  out.insert(out.end(), text.begin(), text.end());
  out.insert(out.end(), bytes.begin(), bytes.end());
  return out;
}

// Reads one frame through read(buffer, size), which returns the bytes it read and 0 at the
// end of the stream. Returns false at the end of the stream or on a malformed frame.
template <typename Read> bool decode(Read &&read, Message &message) {
  const auto exactly = [&](void *buffer, std::size_t size) {
    auto *cursor = static_cast<std::uint8_t *>(buffer);
    while (size) {
      const auto got = read(cursor, size);
      if (got <= 0)
        return false;
      cursor += got;
      size -= std::size_t(got);
    }
    return true;
  };
  std::uint8_t header[9];
  if (!exactly(header, sizeof(header)))
    return false;
  const std::uint32_t length = getU32(header), jsonSize = getU32(header + 5);
  if (length < 5 || length > kMaxBytes || header[4] != kControl || jsonSize > length - 5)
    return false;
  std::string text(jsonSize, '\0');
  message.bytes.resize(length - 5 - jsonSize);
  if (!exactly(text.data(), text.size()) ||
      (!message.bytes.empty() && !exactly(message.bytes.data(), message.bytes.size())))
    return false;
  try {
    message.json = JsonValue::Parse(text);
  } catch (...) {
    return false;
  }
  return message.json.IsObject();
}

// The state body (PROTOCOL 5): 'ETV3', component size, controller size, then both blobs.
constexpr std::uint32_t kBodyMagic = 0x33565445; // 'ETV3'

inline std::vector<std::uint8_t> packBody(const std::vector<std::uint8_t> &component,
                                          const std::vector<std::uint8_t> &controller) {
  std::vector<std::uint8_t> body;
  putU32(body, kBodyMagic);
  putU32(body, std::uint32_t(component.size()));
  putU32(body, std::uint32_t(controller.size()));
  body.insert(body.end(), component.begin(), component.end());
  body.insert(body.end(), controller.begin(), controller.end());
  return body;
}

inline bool unpackBody(const std::vector<std::uint8_t> &body, std::vector<std::uint8_t> &component,
                       std::vector<std::uint8_t> &controller) {
  if (body.size() < 12 || getU32(body.data()) != kBodyMagic)
    return false;
  const std::uint64_t comp = getU32(body.data() + 4), ctrl = getU32(body.data() + 8);
  if (12 + comp + ctrl != body.size())
    return false;
  component.assign(body.begin() + 12, body.begin() + 12 + std::ptrdiff_t(comp));
  controller.assign(body.begin() + 12 + std::ptrdiff_t(comp), body.end());
  return true;
}
} // namespace effetune::pluginframe
