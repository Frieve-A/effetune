#include "device/asio/asio_registry.h"
#include "device/windows_support.h"

#include <objbase.h>

#include <memory>

namespace effetune::audio {
namespace {
struct RegistryKey {
  void operator()(HKEY key) const noexcept { RegCloseKey(key); }
};
using Key = std::unique_ptr<std::remove_pointer_t<HKEY>, RegistryKey>;

Key openKey(HKEY parent, const std::wstring &path) {
  HKEY key = nullptr;
  const auto status = RegOpenKeyExW(parent, path.c_str(), 0, KEY_READ | KEY_WOW64_64KEY, &key);
  return Key(status == ERROR_SUCCESS ? key : nullptr);
}

std::wstring textValue(HKEY key, const wchar_t *name) {
  wchar_t text[1024];
  DWORD bytes = sizeof(text);
  return key && RegGetValueW(key, nullptr, name, RRF_RT_REG_SZ, nullptr, text, &bytes) ==
                     ERROR_SUCCESS
             ? std::wstring(text)
             : std::wstring();
}
} // namespace

std::vector<AsioRegistration> readAsioRegistrations() {
  std::vector<AsioRegistration> result;
  const auto root = openKey(HKEY_LOCAL_MACHINE, L"SOFTWARE\\ASIO");
  wchar_t keyName[256];
  for (DWORD index = 0; root; ++index) {
    DWORD length = ARRAYSIZE(keyName);
    if (RegEnumKeyExW(root.get(), index, keyName, &length, nullptr, nullptr, nullptr, nullptr) !=
        ERROR_SUCCESS)
      break;
    const auto entry = openKey(root.get(), keyName);
    auto clsid = textValue(entry.get(), L"CLSID");
    const auto server = openKey(HKEY_CLASSES_ROOT, L"CLSID\\" + clsid + L"\\InprocServer32");
    auto name = textValue(entry.get(), L"Description");
    result.push_back({name.empty() ? keyName : std::move(name), std::move(clsid),
                      textValue(server.get(), nullptr)});
  }
  return result;
}

std::vector<AsioDriver> usableAsioDrivers(std::span<const AsioRegistration> registrations) {
  std::vector<AsioDriver> result;
  for (const auto &entry : registrations) {
    CLSID clsid;
    wchar_t text[39];
    auto library = entry.library;
    std::erase(library, L'"');
    // COM also finds a library registered by its bare name in the system directory.
    if (library.empty() || !SearchPathW(nullptr, library.c_str(), nullptr, 0, nullptr, nullptr) ||
        FAILED(CLSIDFromString(entry.clsid.c_str(), &clsid)) ||
        !StringFromGUID2(clsid, text, ARRAYSIZE(text)))
      continue;
    result.push_back({"asio:" + utf8(text), utf8(entry.name.c_str()), text});
  }
  return result;
}

bool asioDriversRegistered() { return !usableAsioDrivers(readAsioRegistrations()).empty(); }

} // namespace effetune::audio
