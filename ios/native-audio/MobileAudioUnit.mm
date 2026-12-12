#include "app/plugin_process.h"
#include "effetune/kernel.h"
#import <AVFAudio/AVFAudio.h>
#import <CoreAudioKit/CoreAudioKit.h>
#import <UIKit/UIKit.h>
#include <algorithm>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstring>
#include <new>

@interface ETUnitSheet : UINavigationController
@property(nonatomic, copy) void (^didClose)(void);
@end
@implementation ETUnitSheet
- (void)viewDidDisappear:(BOOL)animated {
  [super viewDidDisappear:animated];
  if (self.didClose)
    self.didClose();
}
@end

namespace effetune::audio {
using Object = pluginframe::JsonValue::Object;
using Json = pluginframe::JsonValue;
namespace {
std::vector<uint8_t> stateData(AUAudioUnit *unit, bool preset) {
  NSDictionary *state = unit.fullStateForDocument ?: unit.fullState;
  if (!state)
    return {};
  NSData *data = [NSPropertyListSerialization
      dataWithPropertyList:state
                    format:preset ? NSPropertyListXMLFormat_v1_0 : NSPropertyListBinaryFormat_v1_0
                   options:0
                     error:nil];
  if (!data.length || data.length > 675000)
    return {};
  const auto *bytes = static_cast<const uint8_t *>(data.bytes);
  return {bytes, bytes + data.length};
}
bool applyState(AUAudioUnit *unit, const std::vector<uint8_t> &bytes) {
  if (bytes.empty() || bytes.size() > 675004)
    return false;
  const size_t skip = bytes.size() >= 4 && !std::memcmp(bytes.data(), "ETAU", 4) ? 4 : 0;
  NSData *data = [NSData dataWithBytes:bytes.data() + skip length:bytes.size() - skip];
  NSDictionary *state = [NSPropertyListSerialization propertyListWithData:data
                                                                  options:0
                                                                   format:nil
                                                                    error:nil];
  if (![state isKindOfClass:NSDictionary.class])
    return false;
  const auto desc = unit.componentDescription;
  for (NSString *key in @[ @"type", @"subtype", @"manufacturer" ]) {
    NSNumber *number = state[key];
    const auto expected = [key isEqual:@"type"]      ? desc.componentType
                          : [key isEqual:@"subtype"] ? desc.componentSubType
                                                     : desc.componentManufacturer;
    if (number && (![number isKindOfClass:NSNumber.class] || number.unsignedIntValue != expected))
      return false;
  }
  unit.fullState = state;
  return true;
}
struct EditorState {
  ETUnitSheet *sheet{};
  bool wanted{}; // Main queue only.
  std::atomic<bool> closed{}, unavailable{};
};
unsigned sampleCount(double seconds, double rate) {
  return std::isfinite(seconds) && seconds > 0
             ? unsigned(std::min(seconds * rate, double(UINT32_MAX)))
             : 0;
}
} // namespace

struct PluginHostProcess::MobileUnit {
  AUAudioUnit *unit{};
  AURenderBlock render{};
  AURenderPullInputBlock pull{};
  AUScheduleMIDIEventBlock midi{};
  AUScheduleParameterBlock scheduleParameter{};
  NSDictionary *defaults{};
  std::shared_ptr<EditorState> editor = std::make_shared<EditorState>();
  NSArray<AUParameter *> *parameters{};
  PluginHostLaunch launch;
  pluginshm::View view;
  double sampleTime{}, blockStart{};
  unsigned rev{}, reportedLatency{}, reportedTail{};
  std::chrono::steady_clock::time_point timingCheck{};
  bool instrument{};
  struct {
    UInt32 count;
    AudioBuffer buffers[pluginshm::kMaxChannels];
  } list{};

  bool customEditor() const { return unit.providesUserInterface && !editor->unavailable.load(); }
  bool hasEditor() const { return customEditor() || parameters.count > 0; }
  bool load() {
    if (launch.format != "au" || launch.cid.size() != 24 || launch.channels < 1 ||
        launch.channels > pluginshm::kMaxChannels || !launch.maxFrames)
      return false;
    AudioComponentDescription desc{};
    UInt32 *fields[] = {&desc.componentType, &desc.componentSubType, &desc.componentManufacturer};
    for (unsigned i = 0; i < 3; ++i) {
      auto *first = launch.cid.data() + 8 * i;
      const auto result = std::from_chars(first, first + 8, *fields[i], 16);
      if (result.ec != std::errc{} || result.ptr != first + 8)
        return false;
    }
    instrument = desc.componentType == kAudioUnitType_MusicDevice;
    if (!instrument && desc.componentType != kAudioUnitType_Effect &&
        desc.componentType != kAudioUnitType_MusicEffect)
      return false;
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block AUAudioUnit *created = nil;
    [AUAudioUnit instantiateWithComponentDescription:desc
                                             options:0
                                   completionHandler:^(AUAudioUnit *instance, NSError *) {
                                     created = instance;
                                     dispatch_semaphore_signal(ready);
                                   }];
    if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 15 * NSEC_PER_SEC)) ||
        !created)
      return false;
    unit = created;
    auto *host = this;
    unit.musicalContextBlock = ^BOOL(double *tempo, double *numerator, NSInteger *denominator,
                                     double *beat, NSInteger *nextBeat, double *bar) {
      const auto &t = host->view.transport();
      if ((tempo && !(t.flags & HostTransport::kTempoValid)) ||
          ((numerator || denominator) && !(t.flags & HostTransport::kTimeSignatureValid)) ||
          ((beat || nextBeat) && !(t.flags & HostTransport::kPositionValid)) ||
          (nextBeat && (!(t.flags & HostTransport::kTempoValid) || t.tempoBpm <= 0)) ||
          (bar && !(t.flags & HostTransport::kBarStartValid)))
        return NO;
      if (tempo)
        *tempo = t.tempoBpm;
      if (numerator)
        *numerator = t.timeSignatureNumerator;
      if (denominator)
        *denominator = t.timeSignatureDenominator;
      if (beat)
        *beat = t.ppqPosition;
      if (nextBeat)
        *nextBeat = NSInteger((std::ceil(t.ppqPosition) - t.ppqPosition) * 60 * host->launch.rate /
                              t.tempoBpm);
      if (bar)
        *bar = t.barStartPpq;
      return YES;
    };
    unit.transportStateBlock = ^BOOL(AUHostTransportStateFlags *flags, double *sample,
                                     double *loopStart, double *loopEnd) {
      const auto &t = host->view.transport();
      if (flags) {
        NSUInteger state =
            (host->view.header().flags & (pluginshm::kStreamBoundary | pluginshm::kReset))
                ? AUHostTransportStateChanged
                : 0;
        if (t.flags & HostTransport::kPlaying)
          state |= AUHostTransportStateMoving;
        if (t.flags & HostTransport::kLooping)
          state |= AUHostTransportStateCycling;
        *flags = AUHostTransportStateFlags(state);
      }
      if (sample)
        *sample = t.flags ? double(t.projectTimeSamples) : host->blockStart;
      if (loopStart)
        *loopStart = t.loopStartPpq;
      if (loopEnd)
        *loopEnd = t.loopEndPpq;
      return YES;
    };
    defaults = unit.fullState;
    parameters = [unit.parameterTree.allParameters
        filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(AUParameter *p,
                                                                          NSDictionary *) {
          return (p.flags & kAudioUnitParameterFlag_IsWritable) && std::isfinite(p.minValue) &&
                 std::isfinite(p.maxValue) && p.maxValue > p.minValue;
        }]];
    return configure(launch.channels);
  }
  bool configure(unsigned channels) {
    if (!channels || channels > pluginshm::kMaxChannels || !unit.outputBusses.count ||
        (!instrument && !unit.inputBusses.count))
      return false;
    [unit deallocateRenderResources];
    AVAudioFormat *format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:launch.rate
                                                                           channels:channels];
    NSError *error = nil;
    if (!format || ![unit.outputBusses[0] setFormat:format error:&error] ||
        (!instrument && ![unit.inputBusses[0] setFormat:format error:&error]))
      return false;
    if (!instrument)
      unit.inputBusses[0].enabled = YES;
    unit.maximumFramesToRender = launch.maxFrames;
    if (![unit allocateRenderResourcesAndReturnError:&error])
      return false;
    launch.channels = channels;
    render = unit.renderBlock;
    midi = unit.scheduleMIDIEventBlock;
    scheduleParameter = unit.scheduleParameterBlock;
    auto *self = this;
    pull = ^AUAudioUnitStatus(AudioUnitRenderActionFlags *, const AudioTimeStamp *stamp,
                              AUAudioFrameCount frames, NSInteger bus, AudioBufferList *abl) {
      const auto offset = (stamp->mFlags & kAudioTimeStampSampleTimeValid)
                              ? stamp->mSampleTime - self->blockStart
                              : 0.;
      if (bus || !abl || offset < 0 || offset + frames > self->view.header().frames ||
          abl->mNumberBuffers != self->launch.channels)
        return OSStatus(kAudio_ParamError);
      for (unsigned ch = 0; ch < abl->mNumberBuffers; ++ch) {
        auto &buffer = abl->mBuffers[ch];
        auto *source = self->view.input(ch) + unsigned(offset);
        if (buffer.mData) {
          if (buffer.mDataByteSize < frames * sizeof(float))
            return OSStatus(kAudio_ParamError);
          std::memcpy(buffer.mData, source, frames * sizeof(float));
        } else
          buffer.mData = source;
        buffer.mDataByteSize = frames * sizeof(float);
      }
      return noErr;
    };
    return true;
  }
  bool block() noexcept {
    const auto &header = view.header();
    if (!render || header.frames > launch.maxFrames || header.channels != launch.channels)
      return false;
    if (header.flags & (pluginshm::kReset | pluginshm::kStreamBoundary))
      [unit reset];
    if (midi)
      for (unsigned i = 0; i < std::min(header.eventCount, pluginshm::kMaxEvents); ++i) {
        const auto &event = view.eventList()[i];
        const uint8_t bytes[] = {uint8_t(event.message), uint8_t(event.message >> 8),
                                 uint8_t(event.message >> 16)};
        const auto when = AUEventSampleTime(sampleTime + event.offsetFrames);
        if (event.flags == ET_MIDI_SYSTEM_RESET) {
          static constexpr uint8_t gm[] = {0xf0, 0x7e, 0x7f, 9, 1, 0xf7},
                                   gs[] = {0xf0, 0x41, 0x10, 0x42, 0x12, 0x40,
                                           0,    0x7f, 0,    0x41, 0xf7},
                                   xg[] = {0xf0, 0x43, 0x10, 0x4c, 0, 0, 0x7e, 0, 0xf7};
          if (event.noteId == ET_MIDI_SYSTEM_GM)
            midi(when, 0, sizeof(gm), gm);
          else if (event.noteId == ET_MIDI_SYSTEM_GS)
            midi(when, 0, sizeof(gs), gs);
          else if (event.noteId == ET_MIDI_SYSTEM_XG)
            midi(when, 0, sizeof(xg), xg);
        } else if (bytes[0] >= 0x80 && bytes[0] < 0xf0) {
          midi(when, 0, (bytes[0] & 0xe0) == 0xc0 ? 2 : 3, bytes);
        }
      }
    list.count = launch.channels;
    for (unsigned ch = 0; ch < list.count; ++ch)
      list.buffers[ch] = {1, UInt32(header.frames * sizeof(float)), view.output(ch)};
    AudioTimeStamp stamp{};
    stamp.mFlags = kAudioTimeStampSampleTimeValid;
    stamp.mSampleTime = blockStart = sampleTime;
    sampleTime += header.frames;
    AudioUnitRenderActionFlags flags = 0;
    if (render(&flags, &stamp, header.frames, 0, reinterpret_cast<AudioBufferList *>(&list),
               instrument ? (AURenderPullInputBlock)nil : pull))
      return false;
    for (unsigned ch = 0; ch < list.count; ++ch) {
      const auto &buffer = list.buffers[ch];
      if (!buffer.mData || buffer.mDataByteSize < header.frames * sizeof(float))
        return false;
      if (buffer.mData != view.output(ch))
        std::memcpy(view.output(ch), buffer.mData, header.frames * sizeof(float));
    }
    return true;
  }
  void showEditor(bool open) {
    auto state = editor;
    auto instance = unit;
    dispatch_async(dispatch_get_main_queue(), ^{
      state->wanted = open;
      if (!open) {
        [state->sheet dismissViewControllerAnimated:YES completion:nil];
        return;
      }
      [instance requestViewControllerWithCompletionHandler:^(AUViewControllerBase *controller) {
        dispatch_async(dispatch_get_main_queue(), ^{
          if (!state->wanted)
            return;
          UIViewController *presenter = nil;
          for (UIScene *scene in UIApplication.sharedApplication.connectedScenes)
            if (scene.activationState == UISceneActivationStateForegroundActive &&
                [scene isKindOfClass:UIWindowScene.class]) {
              for (UIWindow *window in ((UIWindowScene *)scene).windows)
                if (window.isKeyWindow)
                  presenter = window.rootViewController;
            }
          if (!controller)
            state->unavailable.store(true);
          if (!controller || !presenter || presenter.presentedViewController) {
            state->closed.store(true);
            return;
          }
          ETUnitSheet *sheet = [[ETUnitSheet alloc] initWithRootViewController:controller];
          controller.navigationItem.rightBarButtonItem = [[UIBarButtonItem alloc]
              initWithBarButtonSystemItem:UIBarButtonSystemItemDone
                            primaryAction:[UIAction actionWithHandler:^(__kindof UIAction *) {
                              [state->sheet dismissViewControllerAnimated:YES completion:nil];
                            }]];
          sheet.didClose = ^{
            state->sheet.didClose = nil;
            state->sheet = nil;
            state->closed.store(true);
          };
          state->sheet = sheet;
          [presenter presentViewController:sheet animated:YES completion:nil];
        });
      }];
    });
  }
};

std::string defaultPluginHostPath() { return {}; }
bool PluginHostProcess::start(const PluginHostLaunch &launch) {
  stop();
  pluginshm::Layout layout(launch.maxFrames);
  if (posix_memalign(&shm_.base, 64, layout.size))
    return false;
  shm_ = pluginshm::View(shm_.base, layout);
  new (shm_.base) pluginshm::Header{};
  new (&shm_.transport()) pluginshm::Transport{};
  mobile_ = new MobileUnit;
  mobile_->launch = launch;
  mobile_->view = shm_;
  bool ok;
  @autoreleasepool {
    ok = mobile_->load();
  }
  if (!ok) {
    stop();
    return false;
  }
  shm_.header().status.store(pluginshm::kReady);
  ended_.store(false);
  aborted_.store(false);
  return true;
}
void PluginHostProcess::stop() noexcept {
  if (mobile_) {
    if (mobile_->editor)
      mobile_->showEditor(false);
    [mobile_->unit deallocateRenderResources];
    mobile_->unit.musicalContextBlock = nil;
    mobile_->unit.transportStateBlock = nil;
    delete mobile_;
    mobile_ = nullptr;
  }
  free(shm_.base);
  shm_ = {};
  inbox_.clear();
  ended_.store(true);
}
bool PluginHostProcess::exited() noexcept { return ended_.load(); }
void PluginHostProcess::abort() noexcept { aborted_.store(true); }
bool PluginHostProcess::idle() const noexcept { return true; }
bool PluginHostProcess::submit() noexcept {
  if (aborted_.load() || !mobile_)
    return false;
  const bool ok = mobile_->block();
  if (!ok) {
    ended_.store(true);
    shm_.header().status.store(pluginshm::kFailed);
  }
  return ok;
}
bool PluginHostProcess::await(std::int64_t) noexcept { return !ended_.load() && !aborted_.load(); }
void PluginHostProcess::allowForeground() noexcept {}
void PluginHostProcess::poll(std::deque<pluginframe::Message> &out) {
  if (mobile_) {
    shm_.header().heartbeat.fetch_add(1);
    const auto now = std::chrono::steady_clock::now();
    if (now >= mobile_->timingCheck) {
      mobile_->timingCheck = now + std::chrono::milliseconds(250);
      const auto latency = sampleCount(mobile_->unit.latency, mobile_->launch.rate);
      const auto tail = sampleCount(mobile_->unit.tailTime, mobile_->launch.rate);
      if (latency != mobile_->reportedLatency || tail != mobile_->reportedTail) {
        mobile_->reportedLatency = latency;
        mobile_->reportedTail = tail;
        inbox_.push_back({Object{{"type", "timingChanged"},
                                 {"latency", double(latency)},
                                 {"tail", double(tail)}},
                          {}});
      }
    }
    if (mobile_->editor->closed.exchange(false)) {
      inbox_.push_back({Object{{"type", "editorClosed"},
                               {"useGenericEditor", mobile_->editor->unavailable.load() &&
                                                        mobile_->parameters.count > 0}},
                        {}});
      inbox_.push_back(
          {Object{{"type", "state"}, {"reason", "edit"}, {"rev", double(mobile_->rev)}},
           stateData(mobile_->unit, false)});
    }
  }
  while (!inbox_.empty()) {
    out.push_back(std::move(inbox_.front()));
    inbox_.pop_front();
  }
}
bool PluginHostProcess::send(const Json &json, const std::vector<uint8_t> &bytes) {
  if (!mobile_)
    return false;
  @autoreleasepool {
    auto &m = *mobile_;
    const auto type = json.GetString("type");
    auto response = [&](Object reply, std::vector<uint8_t> data = {}) {
      if (const auto *id = json.Find("requestId"))
        reply.emplace("requestId", *id);
      inbox_.push_back({std::move(reply), std::move(data)});
    };
    if (type == "hello" || type == "configure") {
      if (type == "configure" && !m.configure(json.GetUInt32("channels").value_or(0))) {
        response({{"type", "failed"}, {"reason", "channels"}});
        return true;
      }
      m.rev = json.GetUInt32("rev").value_or(m.rev);
      response({{"type", "ready"},
                {"latency", double(sampleCount(m.unit.latency, m.launch.rate))},
                {"tail", double(sampleCount(m.unit.tailTime, m.launch.rate))},
                {"kind", m.instrument ? "inst" : "fx"},
                {"editor", m.hasEditor()}});
    } else if (type == "editor")
      m.showEditor(json.GetBool("open").value_or(false));
    else if (type == "getState" || type == "reset") {
      if (type == "reset") {
        m.unit.fullState = m.defaults;
        m.rev = json.GetUInt32("rev").value_or(m.rev);
      }
      response({{"type", "state"},
                {"rev", double(m.rev)},
                {"reason", type == "reset" ? "reset" : "fetch"}},
               stateData(m.unit, false));
    } else if (type == "setState" || type == "presetImport") {
      const bool ok = applyState(m.unit, bytes);
      if (type == "setState") {
        if (ok)
          m.rev = json.GetUInt32("rev").value_or(m.rev);
        response(
            {{"type", "stateApplied"}, {"rev", json.GetNumber("rev").value_or(0)}, {"ok", ok}});
      } else {
        if (ok)
          response({{"type", "state"}, {"rev", double(m.rev)}, {"reason", "preset"}},
                   stateData(m.unit, false));
        response({{"type", "presetResult"}, {"ok", ok}});
      }
    } else if (type == "presetExport") {
      auto data = stateData(m.unit, true);
      const bool ok = !data.empty();
      response({{"type", "presetData"}, {"ok", ok}}, std::move(data));
    } else if (type == "getParams") {
      Json::Array values, names;
      Json programs = nullptr;
      const auto presets = m.unit.factoryPresets;
      const auto current = m.unit.currentPreset;
      Json programValue = nullptr;
      for (AUAudioUnitPreset *preset in presets) {
        if (current && current.number == preset.number)
          programValue = presets.count > 1 ? double(names.size()) / (presets.count - 1) : 0.;
        names.emplace_back(std::string(preset.name.UTF8String ?: ""));
      }
      if (!names.empty()) {
        programs = Object{{"pid", double(UINT32_MAX)}, {"names", std::move(names)}};
        values.emplace_back(
            Object{{"pid", double(UINT32_MAX)}, {"value", std::move(programValue)}});
      }
      for (NSUInteger i = 0; i < m.parameters.count; ++i) {
        AUParameter *p = m.parameters[i];
        values.emplace_back(Object{
            {"pid", double(i)},
            {"name", std::string(p.displayName.UTF8String ?: "")},
            {"min", double(p.minValue)},
            {"max", double(p.maxValue)},
            {"unitName", std::string(p.unitName.UTF8String ?: "")},
            {"value",
             double(std::clamp((p.value - p.minValue) / (p.maxValue - p.minValue), 0.f, 1.f))}});
      }
      response({{"type", "params"},
                {"customEditor", m.customEditor()},
                {"editor", m.hasEditor()},
                {"params", std::move(values)},
                {"programs", std::move(programs)}});
    } else if (type == "setParam") {
      auto pid = json.GetUInt32("pid").value_or(UINT32_MAX);
      auto value = std::clamp(json.GetNumber("value").value_or(0), 0., 1.);
      if (pid == UINT32_MAX && m.unit.factoryPresets.count) {
        auto presets = m.unit.factoryPresets;
        m.unit.currentPreset = presets[NSUInteger(std::lround(value * (presets.count - 1)))];
      } else if (pid < m.parameters.count) {
        auto p = m.parameters[pid];
        const AUValue target = p.minValue + value * (p.maxValue - p.minValue);
        p.value = target;
        m.scheduleParameter(AUEventSampleTimeImmediate, 0, p.address, target);
      }
      if (json.GetBool("end").value_or(false))
        response({{"type", "state"},
                  {"rev", double(m.rev)},
                  {"reason", pid == UINT32_MAX ? "program" : "edit"}},
                 stateData(m.unit, false));
    }
    return true;
  }
}
} // namespace effetune::audio
