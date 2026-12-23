#pragma once

#include "device/asio/asio_registry.h"
#include "device/device.h"

struct IASIO;

namespace effetune::audio {

std::unique_ptr<AudioDevice> makeAsioDevice(DeviceCallbacks callbacks);

// Everything the device takes from the system, so tests can replace it.
struct AsioEnvironment {
  std::function<std::vector<AsioRegistration>()> registrations;
  // Returns an owned driver reference, or null. Runs on the driver's STA thread.
  std::function<IASIO *(const std::wstring &clsid)> createDriver;
  std::uint64_t (*monotonicNs)() noexcept;
  // Serves every input that does not belong to the opened ASIO driver.
  std::unique_ptr<AudioDevice> otherInputs;
};

std::unique_ptr<AudioDevice> makeAsioDevice(DeviceCallbacks callbacks, AsioEnvironment environment);

} // namespace effetune::audio
