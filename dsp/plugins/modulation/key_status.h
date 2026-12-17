#ifndef EFFETUNE_MODULATION_KEY_STATUS_H
#define EFFETUNE_MODULATION_KEY_STATUS_H

#include "binary_io.h"
#include "effetune/telemetry.h"

namespace effetune::plugins::modulation {

inline void writeKeyStatus(TelemetryWriter &writer, std::uint32_t rate, std::uint32_t latency,
                           std::uint32_t key) noexcept {
  // 0-11 major, 12-23 minor, 24 no key, 255 pending or manual.
  std::uint8_t payload[12];
  binary_io::writeU32(payload, rate);
  binary_io::writeU32(payload + 4, latency);
  binary_io::writeU32(payload + 8, key);
  (void)writer.write(36u, 1u, payload, sizeof(payload));
}

} // namespace effetune::plugins::modulation

#endif
