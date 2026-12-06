// --scan <module>: lists the module's audio classes as one JSON object on stdout. A module with
// a moduleinfo.json is described without running its code; otherwise it is loaded and its
// factory is enumerated. Timeouts and abnormal exits are judged by the caller.
#include "entry.h"

#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/moduleinfo/moduleinfoparser.h"

#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#ifdef _WIN32
#include <io.h>
#include <windows.h>
#else
#include <unistd.h>
#endif

namespace {

struct ScanClass {
  std::string cid, name, vendor, version;
  std::vector<std::string> subCategories;
};

// The main type comes first: "Instrument|Fx" is an instrument, "Fx|Instrument" an effect.
bool isInstrument(const std::vector<std::string> &subCategories) {
  for (const auto &category : subCategories) {
    if (category == "Instrument")
      return true;
    if (category == "Fx")
      return false;
  }
  return false;
}

// Class IDs are compared as 32 upper-case hexadecimal digits.
bool normalizeCid(std::string &cid) {
  if (cid.size() != 32)
    return false;
  for (char &c : cid) {
    if (!std::isxdigit(static_cast<unsigned char>(c)))
      return false;
    c = static_cast<char>(std::toupper(static_cast<unsigned char>(c)));
  }
  return true;
}

void appendJsonString(std::string &out, const std::string &text) {
  out += '"';
  for (const char c : text) {
    const auto byte = static_cast<unsigned char>(c);
    if (c == '"' || c == '\\') {
      out += '\\';
      out += c;
    } else if (byte < 0x20) {
      char escaped[8];
      std::snprintf(escaped, sizeof escaped, "\\u%04x", byte);
      out += escaped;
    } else {
      out += c;
    }
  }
  out += '"';
}

std::string resultJson(const char *source, const std::vector<ScanClass> &classes) {
  std::string out = "{\"ok\":true,\"source\":\"";
  out += source;
  out += "\",\"classes\":[";
  for (size_t i = 0; i < classes.size(); ++i) {
    const auto &item = classes[i];
    out += i ? ",{\"cid\":" : "{\"cid\":";
    appendJsonString(out, item.cid);
    out += ",\"name\":";
    appendJsonString(out, item.name);
    out += ",\"vendor\":";
    appendJsonString(out, item.vendor);
    out += ",\"version\":";
    appendJsonString(out, item.version);
    out += isInstrument(item.subCategories) ? ",\"kind\":\"inst\"" : ",\"kind\":\"fx\"";
    // The renderer files the class under a list category from these.
    out += ",\"subCategories\":[";
    for (size_t j = 0; j < item.subCategories.size(); ++j) {
      if (j)
        out += ',';
      appendJsonString(out, item.subCategories[j]);
    }
    out += "]}";
  }
  out += "]}\n";
  return out;
}

std::string failureJson(const char *reason) {
  return std::string("{\"ok\":false,\"reason\":\"") + reason + "\"}\n";
}

bool readModuleInfo(const std::string &modulePath, std::vector<ScanClass> &classes) {
  const auto infoPath = VST3::Hosting::Module::getModuleInfoPath(modulePath);
  if (!infoPath)
    return false;
  std::ifstream file(std::filesystem::path(*infoPath), std::ios::binary);
  const std::string text{std::istreambuf_iterator<char>(file), std::istreambuf_iterator<char>()};
  const auto info = Steinberg::ModuleInfoLib::parseJson(text, nullptr);
  if (!file || !info)
    return false;
  for (const auto &entry : info->classes) {
    ScanClass item{entry.cid, entry.name, entry.vendor, entry.version, entry.subCategories};
    if (entry.category == kVstAudioEffectClass && normalizeCid(item.cid))
      classes.push_back(std::move(item));
  }
  return true;
}

// Plug-ins may print while they load. Their stdout goes to stderr so only the result reaches
// the caller's stdout.
int reserveStdout() {
#ifdef _WIN32
  const int out = _dup(1);
  _dup2(2, 1);
  SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE));
#else
  const int out = dup(1);
  dup2(2, 1);
#endif
  return out;
}

[[noreturn]] void finish(int out, const std::string &json) {
  std::fflush(stdout);
  size_t written = 0;
  while (written < json.size()) {
#ifdef _WIN32
    const int count =
        _write(out, json.data() + written, static_cast<unsigned>(json.size() - written));
#else
    const auto count = write(out, json.data() + written, json.size() - written);
#endif
    if (count <= 0)
      std::_Exit(1);
    written += static_cast<size_t>(count);
  }
  // Skip unloading the module: a fault while a plug-in shuts down says nothing about its classes.
  // On Windows _Exit still runs ExitProcess, whose DLL detach notifications can block in a
  // plug-in; TerminateProcess skips them.
#ifdef _WIN32
  TerminateProcess(GetCurrentProcess(), 0);
#endif
  std::_Exit(0);
}

} // namespace

int runScan(int argc, char **argv) {
  if (argc != 3) {
    std::fputs("usage: effetune-plugin-host --scan <module>\n", stderr);
    return 2;
  }
  const std::string modulePath = argv[2];
  const int out = reserveStdout();
  if (out < 0)
    return 1;

  std::vector<ScanClass> classes;
  if (readModuleInfo(modulePath, classes))
    finish(out, classes.empty() ? failureJson("noClass") : resultJson("moduleinfo", classes));

  std::string error;
  const auto module = VST3::Hosting::Module::create(modulePath, error);
  if (!module) {
    std::fprintf(stderr, "effetune-plugin-host: %s\n", error.c_str());
    finish(out, failureJson("load"));
  }
  for (const auto &info : module->getFactory().classInfos()) {
    ScanClass item{info.ID().toString(), info.name(), info.vendor(), info.version(),
                   info.subCategories()};
    if (info.category() == kVstAudioEffectClass && normalizeCid(item.cid))
      classes.push_back(std::move(item));
  }
  finish(out, classes.empty() ? failureJson("noClass") : resultJson("factory", classes));
}
