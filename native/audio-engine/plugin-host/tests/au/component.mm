// Four in-process test Audio Units share the component ABI and property plumbing.
#import <AudioToolbox/AudioToolbox.h>
#import <Foundation/Foundation.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <thread>
#include <unistd.h>
#include <vector>

namespace {
enum Subtype : UInt32 {
  gain = 0x4574476e,
  latency = 0x45744c74,
  instrument = 0x4574496e,
  fault = 0x45744674
};
struct Listener {
  AudioUnitPropertyID id;
  AudioUnitPropertyListenerProc fn;
  void *context;
};
struct Unit {
  AudioComponentPlugInInterface api;
  AudioComponentDescription desc;
  AudioUnit handle = nullptr;
  AudioStreamBasicDescription input{}, output{};
  AURenderCallbackStruct pull{};
  UInt32 maximum = 512;
  std::atomic<float> value{0.5f}, tail{0};
  std::atomic<unsigned> faultMode{0};
  bool failProcess = false;
  std::vector<Listener> listeners;
  struct Note {
    UInt32 offset;
    float level;
  };
  std::array<Note, 1024> notes{};
  unsigned count = 0;
  float level = 0;

  Unit(AudioComponentPlugInInterface methods, AudioComponentDescription description)
      : api(methods), desc(description) {}
  bool is(Subtype type) const { return desc.componentSubType == type; }
  void changed(AudioUnitPropertyID id) {
    for (auto &entry : listeners)
      if (entry.id == id)
        entry.fn(entry.context, handle, id, kAudioUnitScope_Global, 0);
  }
};
OSStatus open(void *self, AudioComponentInstance instance) {
  auto &u = *static_cast<Unit *>(self);
  u.handle = instance;
  u.output = {48000,
              kAudioFormatLinearPCM,
              static_cast<AudioFormatFlags>(kAudioFormatFlagsNativeFloatPacked) |
                  kAudioFormatFlagIsNonInterleaved,
              4,
              1,
              4,
              2,
              32,
              0};
  u.input = u.output;
  if (u.is(latency))
    u.value = 64;
  if (u.is(fault)) {
    u.value = 1;
    const char *mode = std::getenv("EFFETUNE_TEST_FAULT_PROCESS");
    u.failProcess = mode && !std::strcmp(mode, "1");
    if (const char *dir = std::getenv("EFFETUNE_TEST_FAULT_PIDS")) {
      char file[2048];
      std::snprintf(file, sizeof(file), "%s/%ld", dir, long(getpid()));
      if (auto *pid = std::fopen(file, "w"))
        std::fclose(pid);
    }
  }
  return noErr;
}
OSStatus close(void *s) {
  delete static_cast<Unit *>(s);
  return noErr;
}
OSStatus initialize(void *) { return noErr; }
OSStatus reset(void *s, AudioUnitScope, AudioUnitElement) {
  auto &u = *static_cast<Unit *>(s);
  u.count = 0;
  u.level = 0;
  return noErr;
}
OSStatus info(void *self, AudioUnitPropertyID id, AudioUnitScope, AudioUnitElement, UInt32 *bytes,
              Boolean *writable) {
  const auto &u = *static_cast<Unit *>(self);
  UInt32 size = 0;
  bool write = false;
  switch (id) {
  case kAudioUnitProperty_StreamFormat:
    size = sizeof(AudioStreamBasicDescription);
    write = true;
    break;
  case kAudioUnitProperty_SetRenderCallback:
    size = sizeof(AURenderCallbackStruct);
    write = true;
    break;
  case kAudioUnitProperty_MaximumFramesPerSlice:
    size = sizeof(UInt32);
    write = true;
    break;
  case kAudioUnitProperty_SampleRate:
    size = sizeof(Float64);
    write = true;
    break;
  case kAudioUnitProperty_ElementCount:
    size = sizeof(UInt32);
    break;
  case kAudioUnitProperty_ClassInfo:
    size = sizeof(CFPropertyListRef);
    write = true;
    break;
  case kAudioUnitProperty_ParameterList:
    size = sizeof(AudioUnitParameterID) * (u.is(fault) ? 3 : u.is(latency) ? 2 : 1);
    break;
  case kAudioUnitProperty_ParameterInfo:
    size = sizeof(AudioUnitParameterInfo);
    break;
  case kAudioUnitProperty_Latency:
  case kAudioUnitProperty_TailTime:
    size = sizeof(Float64);
    break;
  default:
    return kAudioUnitErr_InvalidProperty;
  }
  if (bytes)
    *bytes = size;
  if (writable)
    *writable = write;
  return noErr;
}
template <class T> void put(void *out, const T &source) { std::memcpy(out, &source, sizeof(T)); }
OSStatus get(void *self, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement element,
             void *out, UInt32 *bytes) {
  auto &u = *static_cast<Unit *>(self);
  UInt32 size = 0;
  if (auto status = info(self, id, scope, element, &size, nullptr))
    return status;
  if (!bytes || *bytes < size || !out)
    return kAudio_ParamError;
  *bytes = size;
  auto &fmt = scope == kAudioUnitScope_Input ? u.input : u.output;
  switch (id) {
  case kAudioUnitProperty_StreamFormat:
    put(out, fmt);
    break;
  case kAudioUnitProperty_SampleRate:
    put(out, fmt.mSampleRate);
    break;
  case kAudioUnitProperty_MaximumFramesPerSlice:
    put(out, u.maximum);
    break;
  case kAudioUnitProperty_ElementCount:
    put(out, UInt32(scope == kAudioUnitScope_Input && u.is(instrument) ? 0 : 1));
    break;
  case kAudioUnitProperty_ParameterList: {
    UInt32 ids[] = {0, 1, 3};
    std::memcpy(out, ids, size);
    break;
  }
  case kAudioUnitProperty_ParameterInfo: {
    AudioUnitParameterInfo param{};
    param.flags = kAudioUnitParameterFlag_IsWritable | kAudioUnitParameterFlag_IsReadable;
    param.unit = kAudioUnitParameterUnit_Generic;
    param.maxValue = u.is(latency) && element == 0 ? 48000 : 1;
    param.defaultValue = element == 0 ? (u.is(latency) ? 64.f : u.is(fault) ? 1.f : .5f) : 0.f;
    std::snprintf(param.name, sizeof(param.name), "%s",
                  element         ? "Mode"
                  : u.is(latency) ? "Latency"
                                  : "Gain");
    put(out, param);
    break;
  }
  case kAudioUnitProperty_Latency:
    put(out, u.is(latency) ? double(u.value.load()) / u.output.mSampleRate : 0.0);
    break;
  case kAudioUnitProperty_TailTime:
    put(out, u.is(latency) ? (u.tail.load() >= .5 ? std::numeric_limits<double>::infinity() : .25)
                           : 0.0);
    break;
  case kAudioUnitProperty_ClassInfo: {
    NSDictionary *dict = @{
      @"type" : @(u.desc.componentType),
      @"subtype" : @(u.desc.componentSubType),
      @"manufacturer" : @(u.desc.componentManufacturer),
      @"version" : @0,
      @"name" : @"Test",
      @"value" : @(u.value.load()),
      @"tail" : @(u.tail.load())
    };
    put(out, CFBridgingRetain(dict));
    break;
  }
  default:
    return kAudioUnitErr_InvalidProperty;
  }
  return noErr;
}
OSStatus set(void *self, AudioUnitPropertyID id, AudioUnitScope scope, AudioUnitElement,
             const void *data, UInt32 size) {
  auto &u = *static_cast<Unit *>(self);
  auto &fmt = scope == kAudioUnitScope_Input ? u.input : u.output;
  switch (id) {
  case kAudioUnitProperty_StreamFormat: {
    if (size != sizeof(fmt))
      return kAudio_ParamError;
    auto requested = *static_cast<const AudioStreamBasicDescription *>(data);
    if (!requested.mChannelsPerFrame || requested.mChannelsPerFrame > 16 ||
        (u.is(fault) && requested.mChannelsPerFrame != 2))
      return kAudioUnitErr_FormatNotSupported;
    fmt = requested;
    break;
  }
  case kAudioUnitProperty_SampleRate:
    fmt.mSampleRate = *static_cast<const Float64 *>(data);
    break;
  case kAudioUnitProperty_MaximumFramesPerSlice:
    u.maximum = *static_cast<const UInt32 *>(data);
    break;
  case kAudioUnitProperty_SetRenderCallback:
    u.pull = *static_cast<const AURenderCallbackStruct *>(data);
    break;
  case kAudioUnitProperty_ClassInfo: {
    NSDictionary *dict = (__bridge NSDictionary *)*static_cast<const CFPropertyListRef *>(data);
    u.value = [dict[@"value"] floatValue];
    u.tail = [dict[@"tail"] floatValue];
    u.changed(kAudioUnitProperty_Latency);
    u.changed(kAudioUnitProperty_TailTime);
    break;
  }
  default:
    return kAudioUnitErr_InvalidProperty;
  }
  return noErr;
}
OSStatus getParameter(void *s, AudioUnitParameterID id, AudioUnitScope, AudioUnitElement,
                      Float32 *v) {
  auto &u = *static_cast<Unit *>(s);
  *v = id == 0 ? u.value.load() : u.is(latency) ? u.tail.load() : 0;
  return noErr;
}
OSStatus setParameter(void *s, AudioUnitParameterID id, AudioUnitScope, AudioUnitElement,
                      Float32 value, UInt32) {
  auto &u = *static_cast<Unit *>(s);
  if (id == 0) {
    u.value = value;
    if (u.is(latency))
      u.changed(kAudioUnitProperty_Latency);
  } else if (u.is(latency)) {
    u.tail = value;
    u.changed(kAudioUnitProperty_TailTime);
  } else if (u.is(fault) && value > 0)
    u.faultMode = id;
  return noErr;
}
OSStatus addListener(void *s, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn, void *ctx) {
  static_cast<Unit *>(s)->listeners.push_back({id, fn, ctx});
  return noErr;
}
OSStatus removeListener(void *s, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn,
                        void *ctx, bool match) {
  auto &ls = static_cast<Unit *>(s)->listeners;
  std::erase_if(ls,
                [&](auto &e) { return e.id == id && e.fn == fn && (!match || e.context == ctx); });
  return noErr;
}
OSStatus remove(void *s, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn) {
  return removeListener(s, id, fn, nullptr, false);
}
OSStatus removeUser(void *s, AudioUnitPropertyID id, AudioUnitPropertyListenerProc fn, void *ctx) {
  return removeListener(s, id, fn, ctx, true);
}
OSStatus midi(void *self, UInt32 status, UInt32, UInt32 velocity, UInt32 offset) {
  auto &u = *static_cast<Unit *>(self);
  if (u.count < u.notes.size() && ((status & 0xf0) == 0x90 || (status & 0xf0) == 0x80))
    u.notes[u.count++] = {offset, (status & 0xf0) == 0x90 ? float(velocity) / 127 : 0};
  return noErr;
}
OSStatus sysex(void *self, const UInt8 *data, UInt32 length) {
  static constexpr UInt8 gm[] = {0xf0, 0x7e, 0x7f, 9, 1, 0xf7};
  if (length == sizeof(gm) && std::memcmp(data, gm, length) == 0)
    static_cast<Unit *>(self)->level = 0;
  return noErr;
}
OSStatus render(void *self, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *ts, UInt32,
                UInt32 frames, AudioBufferList *data) {
  auto &u = *static_cast<Unit *>(self);
  const auto mode = u.faultMode.exchange(0);
  if (mode == 1)
    std::_Exit(9);
  if (mode == 3)
    std::this_thread::sleep_for(std::chrono::seconds(5));
  if (u.is(instrument)) {
    unsigned event = 0;
    for (unsigned i = 0; i < frames; ++i) {
      while (event < u.count && u.notes[event].offset <= i)
        u.level = u.notes[event++].level;
      for (unsigned c = 0; c < data->mNumberBuffers; ++c)
        static_cast<float *>(data->mBuffers[c].mData)[i] = u.level;
    }
    u.count = 0;
    return noErr;
  }
  if (!u.pull.inputProc)
    return kAudioUnitErr_NoConnection;
  if (auto status = u.pull.inputProc(u.pull.inputProcRefCon, flags, ts, 0, frames, data))
    return status;
  if (u.failProcess && frames && static_cast<float *>(data->mBuffers[0].mData)[0] != 0)
    return kAudioUnitErr_CannotDoInCurrentContext;
  const float scale = u.is(latency) ? 1 : u.value.load();
  for (unsigned c = 0; c < data->mNumberBuffers; ++c) {
    auto *plane = static_cast<float *>(data->mBuffers[c].mData);
    for (unsigned i = 0; i < frames; ++i)
      plane[i] *= scale;
  }
  return noErr;
}
AudioComponentMethod lookup(SInt16 selector) {
#define SELECT(sel, fn)                                                                            \
  case sel:                                                                                        \
    return reinterpret_cast<AudioComponentMethod>(fn)
  switch (selector) {
    SELECT(kAudioUnitInitializeSelect, initialize);
    SELECT(kAudioUnitUninitializeSelect, initialize);
    SELECT(kAudioUnitResetSelect, reset);
    SELECT(kAudioUnitGetPropertyInfoSelect, info);
    SELECT(kAudioUnitGetPropertySelect, get);
    SELECT(kAudioUnitSetPropertySelect, set);
    SELECT(kAudioUnitGetParameterSelect, getParameter);
    SELECT(kAudioUnitSetParameterSelect, setParameter);
    SELECT(kAudioUnitAddPropertyListenerSelect, addListener);
    SELECT(kAudioUnitRemovePropertyListenerSelect, remove);
    SELECT(kAudioUnitRemovePropertyListenerWithUserDataSelect, removeUser);
    SELECT(kAudioUnitRenderSelect, render);
    SELECT(kMusicDeviceMIDIEventSelect, midi);
    SELECT(kMusicDeviceSysExSelect, sysex);
  default:
    return nullptr;
  }
#undef SELECT
}
} // namespace

extern "C" __attribute__((visibility("default"))) void *
EffeTuneTestAUFactory(const AudioComponentDescription *desc) {
  return new Unit({open, close, lookup, nullptr}, *desc);
}
