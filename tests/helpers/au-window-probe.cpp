#include <AudioToolbox/AudioToolbox.h>
#include <CoreGraphics/CoreGraphics.h>
#include <cstdio>
#include <cstdlib>
#include <libproc.h>
#include <string_view>

namespace {
bool isDescendant(int pid, int ancestor) {
  while (pid > 1 && pid != ancestor) {
    proc_bsdinfo info{};
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) !=
            sizeof(info) ||
        info.pbi_ppid == static_cast<unsigned>(pid))
      return false;
    pid = static_cast<int>(info.pbi_ppid);
  }
  return pid == ancestor;
}

int integer(CFDictionaryRef window, CFStringRef key) {
  int value = 0;
  if (auto number = static_cast<CFNumberRef>(CFDictionaryGetValue(window, key)))
    CFNumberGetValue(number, kCFNumberIntType, &value);
  return value;
}

void listWindows(int application) {
  auto windows = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (!windows)
    return;
  for (CFIndex i = 0; i < CFArrayGetCount(windows); ++i) {
    auto window =
        static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(windows, i));
    auto owner = static_cast<CFStringRef>(
        CFDictionaryGetValue(window, kCGWindowOwnerName));
    if (!owner ||
        CFStringCompare(owner, CFSTR("effetune-plugin-host"), 0) !=
            kCFCompareEqualTo ||
        integer(window, kCGWindowLayer) != 0)
      continue;
    const int pid = integer(window, kCGWindowOwnerPID);
    if (!isDescendant(pid, application))
      continue;
    auto bounds = static_cast<CFDictionaryRef>(
        CFDictionaryGetValue(window, kCGWindowBounds));
    CGRect rect{};
    if (bounds && CGRectMakeWithDictionaryRepresentation(bounds, &rect))
      std::printf("%d %.0f %.0f\n", pid, rect.size.width, rect.size.height);
  }
  CFRelease(windows);
}

void listAppleEditors() {
  const AudioComponentDescription query{kAudioUnitType_Effect, 0,
                                        kAudioUnitManufacturer_Apple, 0, 0};
  for (AudioComponent component = nullptr;
       (component = AudioComponentFindNext(component, &query));) {
    AudioComponentDescription description{};
    AudioComponentInstance unit = nullptr;
    if (AudioComponentGetDescription(component, &description) != noErr ||
        (description.componentFlags & kAudioComponentFlag_IsV3AudioUnit) ||
        AudioComponentInstanceNew(component, &unit) != noErr)
      continue;
    UInt32 size = 0;
    const auto status =
        AudioUnitGetPropertyInfo(unit, kAudioUnitProperty_CocoaUI,
                                 kAudioUnitScope_Global, 0, &size, nullptr);
    AudioComponentInstanceDispose(unit);
    if (status == noErr && size >= sizeof(AudioUnitCocoaViewInfo))
      std::printf("%08X%08X%08X\n", description.componentType,
                  description.componentSubType,
                  description.componentManufacturer);
  }
}
} // namespace

int main(int argc, char **argv) {
  if (argc != 2)
    return 1;
  if (std::string_view(argv[1]) == "--apple-cocoa")
    listAppleEditors();
  else
    listWindows(std::atoi(argv[1]));
}
