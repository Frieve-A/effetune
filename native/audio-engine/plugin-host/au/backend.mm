#include "backend.h"
#include "effetune/abi.h"
#include "effetune/kernel.h"

#import <AudioToolbox/AudioToolbox.h>
#import <AudioUnit/AUCocoaUIView.h>
#import <Cocoa/Cocoa.h>
#import <CoreAudioKit/CoreAudioKit.h>

#include <algorithm>
#include <atomic>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <limits>
#include <utility>

namespace effetune::pluginhost {
namespace {
using namespace pluginshm;

std::string componentId(const AudioComponentDescription &desc) {
  char id[25];
  std::snprintf(id, sizeof(id), "%08X%08X%08X", unsigned(desc.componentType),
                unsigned(desc.componentSubType), unsigned(desc.componentManufacturer));
  return id;
}

NSString *componentName(AudioComponent component) {
  CFStringRef name = nullptr;
  AudioComponentCopyName(component, &name);
  return CFBridgingRelease(name);
}

bool validInstance(OSStatus status) {
  if (status == kAudioComponentErr_InstanceInvalidated)
    std::_Exit(1); // The engine restarts the node using its saved state.
  return status == noErr;
}

class AuBackend final : public Backend, private WindowEvents {
public:
  AuBackend(View shm, unsigned frames, double rate, bool offline)
      : Backend(shm, frames, rate, offline) {}

  const char *load(const std::string &, const std::string &cid) override {
    if (cid.size() != 24)
      return "class";
    UInt32 *fields[] = {&desc_.componentType, &desc_.componentSubType,
                        &desc_.componentManufacturer};
    for (unsigned i = 0; i < 3; ++i) {
      const char *first = cid.data() + i * 8;
      const auto parsed = std::from_chars(first, first + 8, *fields[i], 16);
      if (parsed.ec != std::errc{} || parsed.ptr != first + 8)
        return "class";
    }
    component_ = AudioComponentFindNext(nullptr, &desc_);
    if (!component_ || AudioComponentGetDescription(component_, &desc_) != noErr)
      return "class";
    found = true;
    instrument = desc_.componentType == kAudioUnitType_MusicDevice;
    return nullptr;
  }

  const char *instantiate(unsigned channels) override {
    channels_ = channels;
    std::atomic<bool> done{false};
    auto *completed = &done;
    AudioComponentInstantiate(component_,
                              isV3() ? kAudioComponentInstantiation_LoadOutOfProcess
                                     : kAudioComponentInstantiation_LoadInProcess,
                              ^(AudioComponentInstance instance, OSStatus status) {
                                unit_ = validInstance(status) ? instance : nullptr;
                                completed->store(true);
                                wakeEvents();
                              });
    while (!done.load())
      waitEvents(std::chrono::milliseconds(15));
    if (!unit_)
      return "load";
    auto instance = unit_;
    invalidationObserver_ = [[NSNotificationCenter defaultCenter]
        addObserverForName:(__bridge NSString *)kAudioComponentInstanceInvalidationNotification
                    object:nil
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  if ([note.userInfo[@"audioUnit"] pointerValue] == instance)
                    std::_Exit(1);
                }];
    AudioStreamBasicDescription format{
        rate_,
        kAudioFormatLinearPCM,
        static_cast<AudioFormatFlags>(kAudioFormatFlagsNativeFloatPacked) |
            kAudioFormatFlagIsNonInterleaved,
        sizeof(float),
        1,
        sizeof(float),
        channels,
        32,
        0};
    auto status = set(kAudioUnitProperty_StreamFormat, format, kAudioUnitScope_Output);
    if (!status && !instrument)
      status = set(kAudioUnitProperty_StreamFormat, format, kAudioUnitScope_Input);
    if (!status)
      status = set(kAudioUnitProperty_MaximumFramesPerSlice, maxFrames_);
    if (!status && !instrument) {
      AURenderCallbackStruct callback{inputCallback, this};
      status = set(kAudioUnitProperty_SetRenderCallback, callback, kAudioUnitScope_Input);
    }
    HostCallbackInfo callbacks{};
    callbacks.hostUserData = this;
    callbacks.beatAndTempoProc = beatAndTempo;
    callbacks.musicalTimeLocationProc = musicalTime;
    callbacks.transportStateProc = transportState;
    set(kAudioUnitProperty_HostCallbacks, callbacks);
    if (offline_)
      set(kAudioUnitProperty_OfflineRender, UInt32(1));
    if (!status)
      status = AudioUnitInitialize(unit_);
    if (!validInstance(status))
      return status == kAudioUnitErr_FormatNotSupported ? "channels" : "setup";
    initialized_ = true;
    updateLatency();
    listen();
    return nullptr;
  }

  void unload() override {
    if (!unit_)
      return;
    if (listener_) {
      AUListenerDispose(listener_);
      listener_ = nullptr;
    }
    [[NSNotificationCenter defaultCenter] removeObserver:invalidationObserver_];
    invalidationObserver_ = nil;
    if (initialized_)
      AudioUnitUninitialize(unit_);
    AudioComponentInstanceDispose(unit_);
    unit_ = nullptr;
    initialized_ = false;
    changes_ = 0;
    edited_ = false;
    params_.clear();
  }

  bool render(unsigned frames) override {
    const auto &header = shm_.header();
    if ((header.flags & (kReset | kStreamBoundary)) &&
        !validInstance(AudioUnitReset(unit_, kAudioUnitScope_Global, 0)))
      return false;
    if (instrument || desc_.componentType == kAudioUnitType_MusicEffect) {
      for (unsigned i = 0; i < std::min(header.eventCount, kMaxEvents); ++i) {
        const auto &event = shm_.eventList()[i];
        if (event.flags == ET_MIDI_SYSTEM_RESET) {
          // The scheduler retains the GM/GS/XG profile, not the source device's address.
          static constexpr UInt8 gm[] = {0xf0, 0x7e, 0x7f, 9, 1, 0xf7};
          static constexpr UInt8 gs[] = {0xf0, 0x41, 0x10, 0x42, 0x12, 0x40,
                                         0,    0x7f, 0,    0x41, 0xf7};
          static constexpr UInt8 xg[] = {0xf0, 0x43, 0x10, 0x4c, 0, 0, 0x7e, 0, 0xf7};
          const UInt8 *packet = event.noteId == ET_MIDI_SYSTEM_GM   ? gm
                                : event.noteId == ET_MIDI_SYSTEM_GS ? gs
                                                                    : xg;
          const UInt32 size = event.noteId == ET_MIDI_SYSTEM_GM   ? sizeof(gm)
                              : event.noteId == ET_MIDI_SYSTEM_GS ? sizeof(gs)
                                                                  : sizeof(xg);
          // Instruments may ignore system messages. Only a lost AU instance ends the host here.
          validInstance(MusicDeviceSysEx(unit_, packet, size));
          continue;
        }
        const auto message = event.message;
        const auto status = message & 255;
        if (status < 0x80 || status >= 0xf0)
          continue; // The engine carries short channel messages.
        if (!validInstance(
                MusicDeviceMIDIEvent(unit_, status, (message >> 8) & 127, (message >> 16) & 127,
                                     std::min(event.offsetFrames, frames ? frames - 1 : 0))))
          return false;
      }
    }
    buffers_.count = channels_;
    for (unsigned i = 0; i < channels_; ++i)
      buffers_.buffers[i] = {1, UInt32(frames * sizeof(float)), shm_.output(i)};
    AudioTimeStamp time{};
    time.mFlags = kAudioTimeStampSampleTimeValid;
    time.mSampleTime = sampleTime_;
    blockTime_ = sampleTime_;
    sampleTime_ += frames;
    AudioUnitRenderActionFlags flags = 0;
    if (!validInstance(AudioUnitRender(unit_, &flags, &time, 0, frames,
                                       reinterpret_cast<AudioBufferList *>(&buffers_))))
      return false;
    for (unsigned i = 0; i < channels_; ++i) {
      const auto &buffer = buffers_.buffers[i];
      if (!buffer.mData || buffer.mDataByteSize < frames * sizeof(float))
        return false;
      if (buffer.mData != shm_.output(i))
        std::memcpy(shm_.output(i), buffer.mData, frames * sizeof(float));
    }
    return true;
  }

  unsigned tail() const override { return samples(kAudioUnitProperty_TailTime); }
  void updateLatency() override { latency = samples(kAudioUnitProperty_Latency); }

  Bytes captureState() override {
    auto bytes = savePlist(NSPropertyListBinaryFormat_v1_0);
    if (!bytes.empty())
      bytes.insert(bytes.begin(), {'E', 'T', 'A', 'U'});
    return bytes;
  }
  bool applyState(const Bytes &bytes) override {
    return bytes.size() > 4 && std::memcmp(bytes.data(), "ETAU", 4) == 0 &&
           !restorePlist(bytes.data() + 4, bytes.size() - 4);
  }
  Bytes exportPreset() override { return savePlist(NSPropertyListXMLFormat_v1_0); }
  const char *importPreset(const Bytes &bytes) override {
    return restorePlist(bytes.data(), bytes.size());
  }

  Json::Array describeParams(Json &programs) override {
    Json::Array result, names;
    auto presets = factoryPresets();
    AUPreset current{};
    get(kAudioUnitProperty_PresentPreset, current);
    NSInteger index = -1;
    for (CFIndex i = 0; presets && i < CFArrayGetCount(presets) && i < 1024; ++i) {
      auto preset = static_cast<const AUPreset *>(CFArrayGetValueAtIndex(presets, i));
      const char *name = [(__bridge NSString *)preset->presetName UTF8String];
      names.emplace_back(std::string(name ? name : ""));
      if (preset->presetNumber == current.presetNumber)
        index = i;
    }
    if (current.presetName)
      CFRelease(current.presetName);
    if (presets)
      CFRelease(presets);
    if (!names.empty()) {
      const double last = double(names.size() - 1);
      programs = Json::Object{{"pid", double(programPid_)}, {"names", std::move(names)}};
      result.emplace_back(Json::Object{{"pid", double(programPid_)},
                                       {"value", last > 0 && index >= 0 ? index / last : 0.0}});
    }
    return result;
  }

  void setParam(std::uint32_t pid, double normalized) override {
    if (pid == programPid_) {
      auto presets = factoryPresets();
      if (!presets)
        return;
      const auto count = std::min<CFIndex>(CFArrayGetCount(presets), 1024);
      if (count) {
        const auto i = std::lround(std::clamp(normalized, 0.0, 1.0) * (count - 1));
        auto preset = static_cast<const AUPreset *>(CFArrayGetValueAtIndex(presets, i));
        set(kAudioUnitProperty_PresentPreset, *preset);
      }
      CFRelease(presets);
    } else {
      AudioUnitParameterInfo info{};
      if (parameterInfo(pid, info)) {
        AudioUnitParameter param{unit_, pid, kAudioUnitScope_Global, 0};
        AUParameterSet(
            listener_, nullptr, &param,
            AudioUnitParameterValue(info.minValue + normalized * (info.maxValue - info.minValue)),
            0);
      }
    }
  }

  bool editorAvailable() const override { return true; }
  bool openEditor(const Appearance &appearance, std::uint64_t owner) override {
    @autoreleasepool {
      if (window_) {
        window_->front();
        return true;
      }
      NSView *view = customView();
      if (!view)
        view = [[AUGenericView alloc] initWithAudioUnit:unit_];
      if (!view)
        return false;
      const char *title = componentName(component_).UTF8String;
      const bool resizable =
          (view.autoresizingMask & (NSViewWidthSizable | NSViewHeightSizable)) != 0;
      window_ = createWindow(title ? title : "Audio Unit", resizable, appearance, owner, *this);
      if (!window_)
        return false;
      view_ = view;
      const auto size = view.frame.size;
      window_->setClientSize(std::max(1, int(std::ceil(size.width))),
                             std::max(1, int(std::ceil(size.height))));
      NSView *parent = (__bridge NSView *)window_->handle();
      [view setFrameOrigin:NSZeroPoint];
      [parent addSubview:view];
      view.postsFrameChangedNotifications = YES;
      frameObserver_ = [[NSNotificationCenter defaultCenter]
          addObserverForName:NSViewFrameDidChangeNotification
                      object:view
                       queue:nil
                  usingBlock:^(NSNotification *) {
                    if (window_) {
                      const auto s = NSMakeSize(std::ceil(view_.frame.size.width),
                                                std::ceil(view_.frame.size.height));
                      NSView *content = (__bridge NSView *)window_->handle();
                      if (!NSEqualSizes(s, content.bounds.size) && s.width > 0 && s.height > 0) {
                        // The view already resized itself. Don't apply this delta to it a second
                        // time.
                        const BOOL autoresizes = content.autoresizesSubviews;
                        content.autoresizesSubviews = NO;
                        window_->setClientSize(int(s.width), int(s.height));
                        content.autoresizesSubviews = autoresizes;
                      }
                    }
                  }];
      window_->front();
      return true;
    }
  }

  bool closeEditor() override {
    if (!window_)
      return false;
    [[NSNotificationCenter defaultCenter] removeObserver:frameObserver_];
    frameObserver_ = nil;
    [view_ removeFromSuperview];
    view_ = nil;
    controller_ = nil;
    window_.reset();
    closed_ = false;
    return true;
  }
  bool takeClosed() override { return closed_ && closeEditor(); }
  unsigned changes() override {
    if (listChanged_) {
      listChanged_ = false;
      listen();
    }
    return std::exchange(changes_, 0u);
  }
  bool takeEdited() override { return std::exchange(edited_, false); }
  void discardEdits() override { edited_ = false; }

private:
  void userClosed() override { closed_ = true; }
  void constrain(int &width, int &height) override {
    if (!view_)
      return;
    if (!(view_.autoresizingMask & NSViewWidthSizable))
      width = int(std::ceil(view_.frame.size.width));
    if (!(view_.autoresizingMask & NSViewHeightSizable))
      height = int(std::ceil(view_.frame.size.height));
  }
  void sized(int, int) override {}
  void scaled(double, int &, int &) override {}

  bool isV3() const { return (desc_.componentFlags & kAudioComponentFlag_IsV3AudioUnit) != 0; }
  template <class T>
  OSStatus set(AudioUnitPropertyID id, const T &value,
               AudioUnitScope scope = kAudioUnitScope_Global) {
    auto status = AudioUnitSetProperty(unit_, id, scope, 0, &value, sizeof(value));
    validInstance(status);
    return status;
  }
  template <class T>
  bool get(AudioUnitPropertyID id, T &value, AudioUnitElement element = 0) const {
    UInt32 size = sizeof(value);
    return validInstance(
        AudioUnitGetProperty(unit_, id, kAudioUnitScope_Global, element, &value, &size));
  }
  unsigned samples(AudioUnitPropertyID id) const {
    Float64 seconds = 0;
    if (!get(id, seconds) || !(seconds > 0))
      return 0;
    return unsigned(std::min(std::round(seconds * rate_), double(UINT32_MAX)));
  }
  CFArrayRef factoryPresets() const {
    CFArrayRef presets = nullptr;
    get(kAudioUnitProperty_FactoryPresets, presets);
    return presets;
  }

  Bytes savePlist(NSPropertyListFormat format) const {
    @autoreleasepool {
      CFPropertyListRef plist = nullptr;
      if (!get(kAudioUnitProperty_ClassInfo, plist) || !plist)
        return {};
      NSData *data = [NSPropertyListSerialization dataWithPropertyList:CFBridgingRelease(plist)
                                                                format:format
                                                               options:0
                                                                 error:nullptr];
      if (!data.length)
        return {};
      const auto *bytes = static_cast<const std::uint8_t *>(data.bytes);
      return {bytes, bytes + data.length};
    }
  }
  const char *restorePlist(const void *bytes, std::size_t size) {
    @autoreleasepool {
      NSData *data = [NSData dataWithBytes:bytes length:size];
      id plist = [NSPropertyListSerialization propertyListWithData:data
                                                           options:NSPropertyListImmutable
                                                            format:nullptr
                                                             error:nullptr];
      if (![plist isKindOfClass:NSDictionary.class])
        return "rejected";
      for (NSString *key in @[ @"type", @"subtype", @"manufacturer" ]) {
        id value = plist[key];
        if (!value || CFGetTypeID((__bridge CFTypeRef)value) != CFNumberGetTypeID() ||
            CFNumberIsFloatType((__bridge CFNumberRef)value))
          return "rejected";
      }
      if ([plist[@"type"] unsignedIntValue] != desc_.componentType ||
          [plist[@"subtype"] unsignedIntValue] != desc_.componentSubType ||
          [plist[@"manufacturer"] unsignedIntValue] != desc_.componentManufacturer)
        return "classMismatch";
      auto dict = (__bridge CFPropertyListRef)plist;
      if (set(kAudioUnitProperty_ClassInfo, dict))
        return "rejected";
      AudioUnitParameter all{unit_, kAUParameterListener_AnyParameter, kAudioUnitScope_Global, 0};
      AUParameterListenerNotify(listener_, nullptr, &all);
      return nullptr;
    }
  }

  bool parameterInfo(AudioUnitParameterID id, AudioUnitParameterInfo &info) const {
    if (!get(kAudioUnitProperty_ParameterInfo, info, id))
      return false;
    if ((info.flags & kAudioUnitParameterFlag_CFNameRelease) && info.cfNameString)
      CFRelease(info.cfNameString);
    return (info.flags & kAudioUnitParameterFlag_IsWritable) != 0;
  }

  void listen() {
    if (listener_)
      AUListenerDispose(listener_);
    listener_ = nullptr;
    if (AUEventListenerCreate(
            [](void *ref, void *, const AudioUnitEvent *event, UInt64, Float32) {
              auto &self = *static_cast<AuBackend *>(ref);
              if (event->mEventType != kAudioUnitEvent_PropertyChange)
                self.edited_ = true;
              else
                switch (event->mArgument.mProperty.mPropertyID) {
                case kAudioUnitProperty_Latency:
                  self.changes_ |= latencyChanged;
                  break;
                case kAudioUnitProperty_TailTime:
                  self.changes_ |= tailChanged;
                  break;
                case kAudioUnitProperty_ParameterList:
                  self.listChanged_ = true;
                  break;
                case kAudioUnitProperty_PresentPreset:
                  self.edited_ = true;
                  break;
                }
            },
            this, CFRunLoopGetMain(), kCFRunLoopDefaultMode, 0.03, 0.03, &listener_))
      return;
    for (auto id : {kAudioUnitProperty_Latency, kAudioUnitProperty_TailTime,
                    kAudioUnitProperty_ParameterList, kAudioUnitProperty_PresentPreset}) {
      AudioUnitEvent event{};
      event.mEventType = kAudioUnitEvent_PropertyChange;
      event.mArgument.mProperty = {unit_, id, kAudioUnitScope_Global, 0};
      AUEventListenerAddEventType(listener_, this, &event);
    }
    UInt32 bytes = 0;
    AudioUnitGetPropertyInfo(unit_, kAudioUnitProperty_ParameterList, kAudioUnitScope_Global, 0,
                             &bytes, nullptr);
    params_.resize(bytes / sizeof(AudioUnitParameterID));
    if (bytes &&
        !validInstance(AudioUnitGetProperty(unit_, kAudioUnitProperty_ParameterList,
                                            kAudioUnitScope_Global, 0, params_.data(), &bytes)))
      params_.clear();
    programPid_ = UINT32_MAX;
    while (std::find(params_.begin(), params_.end(), programPid_) != params_.end())
      --programPid_;
    for (auto id : params_) {
      AudioUnitParameterInfo info{};
      if (!parameterInfo(id, info))
        continue;
      for (auto type :
           {kAudioUnitEvent_ParameterValueChange, kAudioUnitEvent_BeginParameterChangeGesture,
            kAudioUnitEvent_EndParameterChangeGesture}) {
        AudioUnitEvent event{};
        event.mEventType = type;
        event.mArgument.mParameter = {unit_, id, kAudioUnitScope_Global, 0};
        AUEventListenerAddEventType(listener_, this, &event);
      }
    }
  }

  NSView *customView() {
    if (isV3()) {
      std::atomic<bool> done{false};
      auto *completed = &done;
      auto callback = ^(NSViewController *vc) {
        controller_ = vc;
        completed->store(true);
        wakeEvents();
      };
      if (set(kAudioUnitProperty_RequestViewController, callback))
        return nil;
      while (!done.load())
        waitEvents(std::chrono::milliseconds(15));
      return controller_.view;
    }
    UInt32 bytes = 0;
    if (AudioUnitGetPropertyInfo(unit_, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0,
                                 &bytes, nullptr) ||
        bytes < sizeof(AudioUnitCocoaViewInfo))
      return nil;
    std::vector<std::uint8_t> storage(bytes);
    auto *info = reinterpret_cast<AudioUnitCocoaViewInfo *>(storage.data());
    if (!validInstance(AudioUnitGetProperty(unit_, kAudioUnitProperty_CocoaUI,
                                            kAudioUnitScope_Global, 0, info, &bytes)))
      return nil;
    NSBundle *bundle = [NSBundle bundleWithURL:CFBridgingRelease(info->mCocoaAUViewBundleLocation)];
    NSView *view = nil;
    const auto count =
        (bytes - offsetof(AudioUnitCocoaViewInfo, mCocoaAUViewClass)) / sizeof(CFStringRef);
    for (unsigned i = 0; i < count; ++i) {
      NSString *name = CFBridgingRelease(info->mCocoaAUViewClass[i]);
      Class cls = [bundle classNamed:name];
      if (!view && [cls instancesRespondToSelector:@selector(uiViewForAudioUnit:withSize:)])
        view = [(id<AUCocoaUIBase>)[[cls alloc] init] uiViewForAudioUnit:unit_ withSize:NSZeroSize];
    }
    return view;
  }

  static OSStatus inputCallback(void *ref, AudioUnitRenderActionFlags *, const AudioTimeStamp *ts,
                                UInt32, UInt32 frames, AudioBufferList *data) {
    auto &self = *static_cast<AuBackend *>(ref);
    auto offset =
        ts->mFlags & kAudioTimeStampSampleTimeValid ? ts->mSampleTime - self.blockTime_ : 0;
    if (!(offset >= 0 && offset + frames <= self.shm_.header().frames) ||
        data->mNumberBuffers != self.channels_)
      return kAudioUnitErr_InvalidParameter;
    for (unsigned c = 0; c < data->mNumberBuffers; ++c) {
      auto &buffer = data->mBuffers[c];
      auto *source = self.shm_.input(c) + unsigned(offset);
      if (buffer.mData)
        std::memcpy(buffer.mData, source, sizeof(float) * frames);
      else
        buffer.mData = source;
      buffer.mDataByteSize = sizeof(float) * frames;
    }
    return noErr;
  }
  static OSStatus beatAndTempo(void *ref, Float64 *beat, Float64 *tempo) {
    const auto &t = static_cast<AuBackend *>(ref)->shm_.transport();
    if (beat)
      *beat = t.ppqPosition;
    if (tempo)
      *tempo = t.tempoBpm;
    return (t.flags & HostTransport::kTempoValid)
               ? OSStatus(noErr)
               : OSStatus(kAudioUnitErr_CannotDoInCurrentContext);
  }
  static OSStatus musicalTime(void *ref, UInt32 *delta, Float32 *numerator, UInt32 *denominator,
                              Float64 *bar) {
    auto &self = *static_cast<AuBackend *>(ref);
    const auto &t = self.shm_.transport();
    if (!(t.flags & HostTransport::kTimeSignatureValid))
      return kAudioUnitErr_CannotDoInCurrentContext;
    if (delta)
      *delta =
          t.tempoBpm > 0
              ? UInt32((std::ceil(t.ppqPosition) - t.ppqPosition) * 60 * self.rate_ / t.tempoBpm)
              : 0;
    if (numerator)
      *numerator = Float32(t.timeSignatureNumerator);
    if (denominator)
      *denominator = t.timeSignatureDenominator;
    if (bar)
      *bar = t.barStartPpq;
    return noErr;
  }
  static OSStatus transportState(void *ref, Boolean *playing, Boolean *changed, Float64 *sample,
                                 Boolean *cycling, Float64 *start, Float64 *end) {
    auto &self = *static_cast<AuBackend *>(ref);
    const auto &t = self.shm_.transport();
    if (playing)
      *playing = (t.flags & HostTransport::kPlaying) != 0;
    if (changed)
      *changed = (self.shm_.header().flags & kStreamBoundary) != 0;
    if (sample)
      *sample = t.flags ? t.projectTimeSamples : self.blockTime_;
    if (cycling)
      *cycling = (t.flags & HostTransport::kLooping) != 0;
    if (start)
      *start = t.loopStartPpq;
    if (end)
      *end = t.loopEndPpq;
    return noErr;
  }

  AudioComponentDescription desc_{};
  AudioComponent component_ = nullptr;
  AudioUnit unit_ = nullptr;
  AUEventListenerRef listener_ = nullptr;
  std::vector<AudioUnitParameterID> params_;
  unsigned changes_ = 0, programPid_ = UINT32_MAX;
  bool initialized_ = false, edited_ = false, listChanged_ = false, closed_ = false;
  double sampleTime_ = 0, blockTime_ = 0;
  struct {
    UInt32 count;
    AudioBuffer buffers[kMaxChannels];
  } buffers_{};
  std::unique_ptr<Window> window_;
  NSView *view_ = nil;
  NSViewController *controller_ = nil;
  id frameObserver_ = nil, invalidationObserver_ = nil;
};
} // namespace

int scanAudioUnits() {
  @autoreleasepool {
    Json::Array classes;
    for (auto type :
         {kAudioUnitType_Effect, kAudioUnitType_MusicDevice, kAudioUnitType_MusicEffect}) {
      AudioComponentDescription query{};
      query.componentType = type;
      AudioComponent component = nullptr;
      while ((component = AudioComponentFindNext(component, &query))) {
        AudioComponentDescription desc{};
        UInt32 version = 0;
        if (AudioComponentGetDescription(component, &desc) ||
            AudioComponentGetVersion(component, &version))
          continue;
        NSString *label = componentName(component);
        if (!label.length)
          continue;
        auto separator = [label rangeOfString:@": "];
        NSString *vendor = @"";
        NSString *name = label;
        if (separator.location != NSNotFound) {
          vendor = [label substringToIndex:separator.location];
          name = [label substringFromIndex:NSMaxRange(separator)];
        }
        classes.emplace_back(Json::Object{
            {"cid", componentId(desc)},
            {"name", std::string(name.UTF8String)},
            {"vendor", std::string(vendor.UTF8String)},
            {"version", std::to_string(version >> 16) + "." + std::to_string((version >> 8) & 255) +
                            "." + std::to_string(version & 255)},
            {"kind", type == kAudioUnitType_MusicDevice ? "inst" : "fx"},
            {"subCategories", Json::Array{}}});
      }
    }
    auto result =
        Json(Json::Object{{"ok", true}, {"source", "registry"}, {"classes", std::move(classes)}})
            .Serialize();
    std::puts(result.c_str());
    return 0;
  }
}

std::unique_ptr<Backend> makeAuBackend(View shm, unsigned frames, double rate, bool offline) {
  return std::make_unique<AuBackend>(shm, frames, rate, offline);
}
} // namespace effetune::pluginhost
