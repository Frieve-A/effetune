#include "entry.h"

#include <cstdio>
#include <cstring>

#ifdef _WIN32
#include <string>
#include <vector>
#include <windows.h>

#include <shellapi.h>
#endif

#ifdef __APPLE__
#include "backend.h"
#endif

namespace {
int run(int argc, char **argv) {
#ifdef __APPLE__
  if (argc == 2 && std::strcmp(argv[1], "--scan-au") == 0)
    return effetune::pluginhost::scanAudioUnits();
#endif
  if (argc >= 2 && std::strcmp(argv[1], "--scan") == 0)
    return runScan(argc, argv);
  if (argc >= 2 && std::strcmp(argv[1], "--node") == 0)
    return runNode(argc, argv);
  std::fputs("usage: effetune-plugin-host --scan <module>\n"
             "       effetune-plugin-host --node <options>\n",
             stderr);
  return 2;
}
} // namespace

#ifdef _WIN32
// The modes take UTF-8 arguments. The ANSI argv cannot carry every path, so the arguments are
// read from the UTF-16 command line and converted instead.
int main() {
  // A plug-in that faults must end the host without a system error dialog.
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
  int count = 0;
  wchar_t **wide = CommandLineToArgvW(GetCommandLineW(), &count);
  if (wide == nullptr)
    return 2;
  std::vector<std::string> arguments(static_cast<std::size_t>(count));
  std::vector<char *> argv;
  for (int index = 0; index < count; ++index) {
    std::string &argument = arguments[static_cast<std::size_t>(index)];
    const int size = WideCharToMultiByte(CP_UTF8, 0, wide[index], -1, nullptr, 0, nullptr, nullptr);
    if (size > 1) {
      argument.resize(static_cast<std::size_t>(size - 1));
      WideCharToMultiByte(CP_UTF8, 0, wide[index], -1, argument.data(), size, nullptr, nullptr);
    }
    argv.push_back(argument.data());
  }
  LocalFree(wide);
  argv.push_back(nullptr);
  return run(count, argv.data());
}
#else
int main(int argc, char **argv) { return run(argc, argv); }
#endif
