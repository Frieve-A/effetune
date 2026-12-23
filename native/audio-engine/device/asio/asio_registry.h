#pragma once

#include <span>
#include <string>
#include <vector>

namespace effetune::audio {

struct AsioRegistration {
  std::wstring name;
  std::wstring clsid;
  std::wstring library;
};

struct AsioDriver {
  std::string id;
  std::string name;
  std::wstring clsid;
};

// Enumeration only reads the 64-bit registry view and never loads a driver.
std::vector<AsioRegistration> readAsioRegistrations();
// Omits entries whose class identifier or driver library is unusable.
std::vector<AsioDriver> usableAsioDrivers(std::span<const AsioRegistration> registrations);
bool asioDriversRegistered();

} // namespace effetune::audio
