#pragma once

#include "device/wasapi/sample_format.h"

// Sets the platform switches that asio.h depends on.
#include <asiosys.h>

#include <asio.h>

#include <optional>
#include <span>

namespace effetune::audio {

// One channel of a driver buffer. Only little-endian PCM is supported.
struct AsioSampleFormat {
  WasapiSampleFormat pcm;
  // Unused high bits of a right-justified 32-bit container.
  std::uint32_t padding{};
  bool float64{};

  static std::optional<AsioSampleFormat> from(ASIOSampleType type) noexcept {
    switch (type) {
    case ASIOSTInt16LSB:
      return AsioSampleFormat{{2, 16, false}};
    case ASIOSTInt24LSB:
      return AsioSampleFormat{{3, 24, false}};
    case ASIOSTInt32LSB:
      return AsioSampleFormat{{4, 32, false}};
    case ASIOSTInt32LSB16:
      return AsioSampleFormat{{4, 16, false}, 16};
    case ASIOSTInt32LSB18:
      return AsioSampleFormat{{4, 18, false}, 14};
    case ASIOSTInt32LSB20:
      return AsioSampleFormat{{4, 20, false}, 12};
    case ASIOSTInt32LSB24:
      return AsioSampleFormat{{4, 24, false}, 8};
    case ASIOSTFloat32LSB:
      return AsioSampleFormat{{4, 32, true}};
    case ASIOSTFloat64LSB:
      return AsioSampleFormat{{8, 64, true}, 0, true};
    default:
      return std::nullopt;
    }
  }

  void decode(const void *input, std::span<float> output) const noexcept {
    auto *bytes = static_cast<const std::uint8_t *>(input);
    for (float &sample : output) {
      if (float64) {
        double wide;
        std::memcpy(&wide, bytes, sizeof(wide));
        sample = static_cast<float>(wide);
      } else if (padding) {
        std::uint32_t bits;
        std::memcpy(&bits, bytes, sizeof(bits));
        bits <<= padding;
        sample = pcm.decode(reinterpret_cast<const std::uint8_t *>(&bits));
      } else {
        sample = pcm.decode(bytes);
      }
      bytes += pcm.bytes;
    }
  }

  void encode(std::span<const float> input, void *output) const noexcept {
    auto *bytes = static_cast<std::uint8_t *>(output);
    for (const float sample : input) {
      if (float64) {
        const double wide = sample;
        std::memcpy(bytes, &wide, sizeof(wide));
      } else {
        pcm.encode(sample, bytes);
        if (padding) {
          std::int32_t bits;
          std::memcpy(&bits, bytes, sizeof(bits));
          bits >>= padding;
          std::memcpy(bytes, &bits, sizeof(bits));
        }
      }
      bytes += pcm.bytes;
    }
  }

  void silence(void *output, std::size_t frames) const noexcept {
    std::memset(output, 0, frames * pcm.bytes);
  }
};

} // namespace effetune::audio
