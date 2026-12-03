#include "mac_process_tap.h"
#include "mac_tap_io.h"

#import <AppKit/AppKit.h>
#import <CommonCrypto/CommonDigest.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CATapDescription.h>
#import <Security/Security.h>
#include <libproc.h>
#include <unistd.h>
#include <cmath>
#include <map>
#include <optional>
#include <set>
#include <thread>

namespace effetune::audio {
namespace {
using namespace mactap;
constexpr auto global = kAudioObjectPropertyScopeGlobal;
constexpr auto output = kAudioObjectPropertyScopeOutput;
constexpr auto input = kAudioObjectPropertyScopeInput;
constexpr AudioObjectPropertyAddress aliveProperty{kAudioDevicePropertyDeviceIsAlive, global,
                                                    kAudioObjectPropertyElementMain};

AudioObjectPropertyAddress property(AudioObjectPropertySelector key, AudioObjectPropertyScope scope) {
  return {key, scope, kAudioObjectPropertyElementMain};
}

template<class T>
bool get(AudioObjectID id, AudioObjectPropertySelector key, T &value,
         AudioObjectPropertyScope scope = global) {
  const auto address = property(key, scope);
  UInt32 bytes = sizeof(T);
  return AudioObjectGetPropertyData(id, &address, 0, nullptr, &bytes, &value) == noErr &&
         bytes == sizeof(T);
}

std::vector<AudioObjectID> objects(AudioObjectID id, AudioObjectPropertySelector key,
                                   AudioObjectPropertyScope scope = global) {
  const auto address = property(key, scope);
  UInt32 bytes{};
  if (AudioObjectGetPropertyDataSize(id, &address, 0, nullptr, &bytes) || bytes == 0 ||
      bytes % sizeof(AudioObjectID))
    return {};
  std::vector<AudioObjectID> result(bytes / sizeof(AudioObjectID));
  const auto capacity = bytes;
  if (AudioObjectGetPropertyData(id, &address, 0, nullptr, &bytes, result.data()) ||
      bytes > capacity || bytes % sizeof(AudioObjectID))
    return {};
  result.resize(bytes / sizeof(AudioObjectID));
  return result;
}

NSString *stringProperty(AudioObjectID id, AudioObjectPropertySelector key) {
  CFStringRef value{};
  return get(id, key, value) ? CFBridgingRelease(value) : nil;
}

std::string utf8(NSString *value) {
  const auto *text = value.UTF8String;
  return text ? text : "";
}

struct Instance {
  pid_t pid{};
  std::uint64_t sec{}, usec{};
  bool operator==(const Instance &) const = default;
};

bool processInfo(pid_t pid, proc_bsdinfo &info) {
  return pid > 0 && proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == sizeof(info) &&
         info.pbi_uid == getuid();
}

Instance instance(pid_t pid) {
  proc_bsdinfo info{};
  return processInfo(pid, info) ? Instance{pid, info.pbi_start_tvsec, info.pbi_start_tvusec}
                                : Instance{};
}

constexpr unsigned maxParentHops = 64;

pid_t parentOf(pid_t pid) {
  proc_bsdinfo info{};
  if (!processInfo(pid, info) || info.pbi_ppid >= INT_MAX || info.pbi_ppid == unsigned(pid))
    return 0;
  return static_cast<pid_t>(info.pbi_ppid);
}

bool belongsTo(pid_t pid, pid_t ancestor) {
  for (unsigned hop = 0; pid > 1 && hop < maxParentHops; ++hop, pid = parentOf(pid))
    if (pid == ancestor)
      return true;
  return false;
}

NSString *executable(pid_t pid) {
  char path[PROC_PIDPATHINFO_MAXSIZE]{};
  if (proc_pidpath(pid, path, sizeof(path)) <= 0)
    return nil;
  return [[NSFileManager.defaultManager stringWithFileSystemRepresentation:path length:strlen(path)]
              stringByResolvingSymlinksInPath];
}

struct Signature {
  NSString *identifier;
  NSString *team;
  NSData *hash;
};

std::optional<Signature> signature(pid_t pid) {
  NSDictionary *attributes = @{(__bridge NSString *)kSecGuestAttributePid : @(pid)};
  SecCodeRef code{};
  if (SecCodeCopyGuestWithAttributes(nullptr, (__bridge CFDictionaryRef)attributes,
                                     kSecCSDefaultFlags, &code))
    return {};
  CFDictionaryRef raw{};
  const auto valid = SecCodeCheckValidity(code, kSecCSDefaultFlags, nullptr) == errSecSuccess &&
                     SecCodeCopySigningInformation(code, kSecCSSigningInformation, &raw) == errSecSuccess;
  CFRelease(code);
  NSDictionary *info = CFBridgingRelease(raw);
  if (!valid || !info)
    return {};
  Signature sig{info[(__bridge NSString *)kSecCodeInfoIdentifier],
                info[(__bridge NSString *)kSecCodeInfoTeamIdentifier],
                info[(__bridge NSString *)kSecCodeInfoUnique]};
  return sig.identifier.length && sig.hash.length ? std::optional{sig} : std::nullopt;
}

bool sealedHelper(NSRunningApplication *app) {
  // Locally ad-hoc-signed app bundles have no team ID. Their outer seal must cover
  // nested code as well, in addition to the live process, launch and path checks.
  SecStaticCodeRef bundle{};
  if (SecStaticCodeCreateWithPath((__bridge CFURLRef)app.bundleURL, kSecCSDefaultFlags, &bundle))
    return false;
  const auto status = SecStaticCodeCheckValidity(bundle, kSecCSCheckNestedCode, nullptr);
  CFRelease(bundle);
  return status == errSecSuccess;
}

struct Member {
  AudioObjectID object;
  Instance birth;
  std::string path, hash;
  bool operator==(const Member &) const = default;
};

struct Route {
  AudioObjectID device{}, stream{};
  std::string uid, name;
  AudioStreamBasicDescription format{};
};

bool sameFormat(const AudioStreamBasicDescription &a, const AudioStreamBasicDescription &b) {
  return a.mSampleRate == b.mSampleRate && a.mFormatID == b.mFormatID &&
         a.mFormatFlags == b.mFormatFlags && a.mBytesPerPacket == b.mBytesPerPacket &&
         a.mFramesPerPacket == b.mFramesPerPacket && a.mBytesPerFrame == b.mBytesPerFrame &&
         a.mChannelsPerFrame == b.mChannelsPerFrame && a.mBitsPerChannel == b.mBitsPerChannel;
}

std::optional<Route> routeFor(AudioObjectID process) {
  const auto devices = objects(process, kAudioProcessPropertyDevices, output);
  if (devices.size() != 1)
    return {};
  Route route;
  route.device = devices.front();
  UInt32 transport{}, alive{};
  if (!get(route.device, kAudioDevicePropertyTransportType, transport) ||
      transport == kAudioDeviceTransportTypeAggregate ||
      !get(route.device, kAudioDevicePropertyDeviceIsAlive, alive) || !alive)
    return {};
  const auto streams = objects(route.device, kAudioDevicePropertyStreams, output);
  if (streams.size() != 1)
    return {};
  route.stream = streams.front();
  if (!get(route.stream, kAudioStreamPropertyVirtualFormat, route.format) ||
      route.format.mFormatID != kAudioFormatLinearPCM || route.format.mChannelsPerFrame != 2)
    return {};
  route.uid = utf8(stringProperty(route.device, kAudioDevicePropertyDeviceUID));
  route.name = utf8(stringProperty(route.device, kAudioObjectPropertyName));
  if (route.uid.empty() || route.name.empty())
    return {};
  return route;
}

struct Candidate {
  Instance owner;
  std::string name, bundlePath, identity;
  Route route;
  std::vector<Member> members;
};

pid_t activeOutputPid(AudioObjectID object) {
  UInt32 active{};
  pid_t pid{};
  return get(object, kAudioProcessPropertyIsRunningOutput, active) && active &&
         get(object, kAudioProcessPropertyPID, pid) ? pid : 0;
}

std::optional<Candidate> inspect(NSRunningApplication *app, const std::vector<AudioObjectID> &processes,
                                 std::string *failureReason = nullptr) {
  const auto pid = app.processIdentifier;
  NSString *root = app.bundleURL.URLByResolvingSymlinksInPath.path;
  NSString *main = app.executableURL.URLByResolvingSymlinksInPath.path;
  const auto birth = instance(pid);
  if (!birth.pid || app.terminated || app.activationPolicy != NSApplicationActivationPolicyRegular ||
      !root.length || !main.length || !app.bundleIdentifier.length ||
      [app.bundleIdentifier isEqualToString:@"com.frieve.effetune"] ||
      belongsTo(getpid(), pid) || belongsTo(pid, getpid()) || ![main isEqualToString:executable(pid)])
    return {};
  NSString *inside = [root stringByAppendingString:@"/Contents/"];
  if (![main hasPrefix:inside] || [executable(getpid()) hasPrefix:inside])
    return {};

  Candidate candidate{birth, utf8(app.localizedName), utf8(root), {}, {}, {}};
  std::optional<Signature> ownerSignature;
  for (const auto object : processes) {
    const auto audioPid = activeOutputPid(object);
    if (audioPid <= 0)
      continue;
    NSString *path = executable(audioPid);
    const bool descendant = belongsTo(audioPid, pid);
    if (!descendant && ![path hasPrefix:inside])
      continue;
    // A detached helper inside this bundle cannot be attributed to this launch instance.
    if (!descendant || ![path hasPrefix:inside])
      return {};
    if (!ownerSignature)
      ownerSignature = signature(pid);
    if (!ownerSignature || ![ownerSignature->identifier isEqualToString:app.bundleIdentifier])
      return {};
    auto sig = audioPid == pid ? ownerSignature : signature(audioPid);
    NSString *halBundle = stringProperty(object, kAudioProcessPropertyBundleID);
    if (!sig || ![sig->identifier isEqualToString:halBundle])
      return {};
    if (audioPid != pid) {
      const bool sameSigner = ownerSignature->team.length
                                  ? [ownerSignature->team isEqualToString:sig->team]
                                  : !sig->team.length && sealedHelper(app);
      if (!sameSigner || (![path hasPrefix:[inside stringByAppendingString:@"Frameworks/"]] &&
                          ![path hasPrefix:[inside stringByAppendingString:@"Helpers/"]] &&
                          ![path hasPrefix:[inside stringByAppendingString:@"XPCServices/"]]))
        return {};
    }
    const auto route = routeFor(object);
    if (!route || (!candidate.members.empty() && route->device != candidate.route.device)) {
      if (failureReason)
        *failureReason = "outputChanged";
      return {};
    }
    candidate.route = *route;
    const auto identity = instance(audioPid);
    if (!identity.pid)
      return {};
    candidate.members.push_back({object, identity, utf8(path), utf8([sig->hash base64EncodedStringWithOptions:0])});
  }
  if (candidate.name.empty() || candidate.members.empty() || birth != instance(pid))
    return {};
  std::sort(candidate.members.begin(), candidate.members.end(),
            [](const Member &a, const Member &b) { return a.object < b.object; });
  // The signer and installed bundle identify the selected app across launches. An
  // ad hoc signature has no publisher, so only the very same signed code qualifies.
  NSString *publisher = ownerSignature->team.length ? ownerSignature->team :
      [ownerSignature->hash base64EncodedStringWithOptions:0];
  NSData *key = [NSJSONSerialization dataWithJSONObject:@[app.bundleIdentifier, root,
      ownerSignature->team.length ? @"team" : @"adhoc", publisher] options:0 error:nil];
  if (!key)
    return {};
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(key.bytes, static_cast<CC_LONG>(key.length), digest);
  candidate.identity = utf8([[NSData dataWithBytes:digest length:sizeof(digest)] base64EncodedStringWithOptions:0]);
  return candidate;
}

bool stereoFloat(const AudioStreamBasicDescription &f) {
  const bool planar = f.mFormatFlags & kAudioFormatFlagIsNonInterleaved;
  return f.mFormatID == kAudioFormatLinearPCM && f.mChannelsPerFrame == 2 &&
         (f.mFormatFlags & (kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked)) ==
             (kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked) &&
         !(f.mFormatFlags & kAudioFormatFlagIsBigEndian) && f.mBitsPerChannel == 32 &&
         f.mFramesPerPacket == 1 && f.mBytesPerFrame == (planar ? 4u : 8u) &&
         f.mBytesPerPacket == f.mBytesPerFrame && f.mSampleRate >= 8000 && f.mSampleRate <= 768000 &&
         std::trunc(f.mSampleRate) == f.mSampleRate;
}

std::string failure(OSStatus status) {
  return status == kAudioDevicePermissionsError || status == errAuthorizationDenied ||
         status == kAudioUnitErr_Unauthorized ? "permissionDenied" : "permissionUnknown";
}

OSStatus receive(AudioDeviceID, const AudioTimeStamp *, const AudioBufferList *in,
                 const AudioTimeStamp *, AudioBufferList *, const AudioTimeStamp *, void *context) {
  static_cast<TapInput *>(context)->receive(in);
  return noErr;
}

class API_AVAILABLE(macos(15.0)) MacProcessTap final : public ProcessTap {
public:
  explicit MacProcessTap(DeviceCallbacks callbacks) : callbacks_(callbacks) {}
  ~MacProcessTap() override { watch(false); stop(); }

  void watch(bool enabled) override {
    if (enabled == bool(watchListener_))
      return;
    if (enabled) {
      watchDirty_ = std::make_shared<std::atomic<bool>>(true);
      auto flag = watchDirty_;
      watchListener_ = ^(UInt32, const AudioObjectPropertyAddress *) { flag->store(true); };
      const auto address = property(kAudioHardwarePropertyProcessObjectList, global);
      AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &address, queue_, watchListener_);
    } else {
      const auto address = property(kAudioHardwarePropertyProcessObjectList, global);
      AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &address, queue_, watchListener_);
      for (auto object : watchedProcesses_)
        watchProcess(object, false);
      watchedProcesses_.clear();
      watchListener_ = nil;
      watchDirty_.reset();
    }
  }

  bool watchChanged() override {
    if (!watchDirty_ || !watchDirty_->exchange(false))
      return false;
    const auto all = objects(kAudioObjectSystemObject, kAudioHardwarePropertyProcessObjectList);
    const std::set<AudioObjectID> live(all.begin(), all.end());
    for (auto object : watchedProcesses_)
      if (!live.contains(object))
        watchProcess(object, false);
    for (auto object : live)
      if (!watchedProcesses_.contains(object))
        watchProcess(object, true);
    watchedProcesses_ = live;
    return true;
  }

  std::vector<TapApp> watchList(const std::string &outputUid) override {
    // An open selection dialog can hold a token while automatic discovery runs.
    choices_.swap(watchChoices_);
    auto found = list(outputUid);
    choices_.swap(watchChoices_);
    return found;
  }

  std::vector<TapApp> list(const std::string &outputUid) override {
    @autoreleasepool {
      choices_.clear();
      std::vector<TapApp> apps;
      const auto all = objects(kAudioObjectSystemObject, kAudioHardwarePropertyProcessObjectList);
      // This sidecar does not run AppKit's event loop. Query live HAL writers and their
      // parents by PID so a relaunched app or an app playing only through a helper is visible.
      std::set<pid_t> owners;
      for (const auto object : all) {
        auto pid = activeOutputPid(object);
        for (unsigned hop = 0; pid > 1 && hop < maxParentHops; ++hop) {
          const auto parent = parentOf(pid);
          if (!parent)
            break;
          owners.insert(pid);
          pid = parent;
        }
      }
      for (const auto pid : owners) {
        auto *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (!app)
          continue;
        if (auto item = inspect(app, all)) {
          auto token = utf8(NSUUID.UUID.UUIDString);
          std::string incarnation = std::to_string(item->owner.pid) + "/" +
              std::to_string(item->owner.sec) + "/" + std::to_string(item->owner.usec);
          for (const auto &member : item->members)
            incarnation += "/" + std::to_string(member.object);
          apps.push_back({token, item->name, item->route.name, item->route.uid == outputUid,
                          item->identity, std::move(incarnation)});
          choices_.emplace(std::move(token), std::move(*item));
        }
      }
      return apps;
    }
  }

  bool select(const std::string &token) override {
    const auto &snapshot = watchChoices_.contains(token) ? watchChoices_ : choices_;
    const auto found = snapshot.find(token);
    if (found == snapshot.end())
      return false;
    selected_ = found->second;
    return true;
  }

  std::string prepare(const std::string &outputUid, DeviceStreamFormat &format) override {
    @autoreleasepool {
      if (!clean_ || resources_.tap)
        return "stopUnconfirmed";
      if (auto reason = validate(outputUid); !reason.empty())
        return reason;
      auto reason = registerInput(format);
      if (reason.empty())
        reason = validate(outputUid);
      if (!reason.empty() && !stop())
        return "stopUnconfirmed";
      return reason;
    }
  }

  std::string start(const std::string &outputUid, const std::function<bool()> &current) override {
    @autoreleasepool {
      if (!resources_.io || resources_.started || !current())
        return "cancelled";
      auto reason = validate(outputUid);
      if (reason.empty() && !current())
        reason = "cancelled";
      if (reason.empty()) {
        trace("start begin", noErr);
        const auto status = trace("start end", AudioDeviceStart(resources_.aggregate, resources_.io));
        if (status)
          reason = failure(status);
        else {
          resources_.started = true;
          if (!current())
            reason = "cancelled";
          else if ((reason = probePermission()).empty())
            reason = validate(outputUid);
        }
      }
      if (reason.empty() && current()) {
        lastValidation_ = Clock::now();
        io_->enabled.store(true);
        return {};
      }
      return stop() ? (reason.empty() ? "cancelled" : reason) : "stopUnconfirmed";
    }
  }

  std::string health(const std::string &outputUid) override {
    @autoreleasepool {
      if (!resources_.io || !io_ || !alive_->load())
        return "inputLost";
      if (selected_->route.uid != outputUid)
        return "outputChanged";
      const auto now = Clock::now();
      if (now - lastValidation_ < std::chrono::milliseconds(350))
        return {};
      lastValidation_ = now;
      if (!matchesInputFormat())
        return "inputLost";
      return validate(outputUid);
    }
  }

  std::uint64_t frames() const noexcept override { return frames_.load(std::memory_order_relaxed); }

  bool stop() noexcept override {
    @autoreleasepool {
      if (io_) {
        io_->enabled.store(false);
        if (resources_.started)
          std::fprintf(stderr, "process tap capture: %llu frames; last callback at %llu ns\n",
                       static_cast<unsigned long long>(frames()),
                       static_cast<unsigned long long>(io_->lastFrameNs.load(std::memory_order_acquire)));
      }
      clean_ &= resources_.release(*this);
      if (aggregateUid_) {
        // HAL destroys aggregates asynchronously. An unknown translated ID confirms removal.
        const auto address = property(kAudioHardwarePropertyTranslateUIDToDevice, global);
        CFStringRef uid = (__bridge CFStringRef)aggregateUid_;
        bool gone = false;
        for (int i = 0; i != 80 && !gone; ++i) {
          AudioDeviceID id{};
          UInt32 size = sizeof(id);
          const auto status = AudioObjectGetPropertyData(kAudioObjectSystemObject, &address,
                                                         sizeof(uid), &uid, &size, &id);
          gone = status == noErr && size == sizeof(id) && id == kAudioObjectUnknown;
          if (!gone)
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
        clean_ &= gone;
        aggregateUid_ = nil;
      }
      if (io_) {
        while (io_->inCallback.load() != 0)
          std::this_thread::yield();
        if (clean_)
          io_.reset();
        else
          // HAL may still hold the callback pointer. The owner must exit; disabled state
          // contains no reachable path to the engine even for a late callback.
          (void)io_.release();
      }
      listener_ = nil;
      alive_.reset();
      selected_.reset();
      return clean_;
    }
  }

  OSStatus stop(AudioDeviceID device, AudioDeviceIOProcID io) { return AudioDeviceStop(device, io); }
  OSStatus unregister(AudioDeviceID device, AudioDeviceIOProcID io) { return AudioDeviceDestroyIOProcID(device, io); }
  OSStatus removeListener(AudioDeviceID device) {
    return AudioObjectRemovePropertyListenerBlock(device, &aliveProperty, queue_, listener_);
  }
  OSStatus destroyAggregate(AudioDeviceID device) { return AudioHardwareDestroyAggregateDevice(device); }
  OSStatus destroyTap(AudioObjectID tap) { return AudioHardwareDestroyProcessTap(tap); }

private:
  void watchProcess(AudioObjectID object, bool add) {
    for (const auto &address : {property(kAudioProcessPropertyIsRunningOutput, global),
                                property(kAudioProcessPropertyDevices, output)}) {
      if (add)
        AudioObjectAddPropertyListenerBlock(object, &address, queue_, watchListener_);
      else
        AudioObjectRemovePropertyListenerBlock(object, &address, queue_, watchListener_);
    }
  }

  std::string validate(const std::string &uid) {
    if (!selected_ || selected_->route.uid != uid)
      return "outputChanged";
    const auto &target = *selected_;
    auto app = [NSRunningApplication runningApplicationWithProcessIdentifier:target.owner.pid];
    if (!app || instance(target.owner.pid) != target.owner)
      return "targetEnded";
    const auto all = objects(kAudioObjectSystemObject, kAudioHardwarePropertyProcessObjectList);
    // An app can close its stream and later reopen it using the very same HAL
    // process object. This is distinct from a running capture that stopped delivering.
    if (std::none_of(target.members.begin(), target.members.end(),
                     [](const Member &m) { return activeOutputPid(m.object) == m.birth.pid; }))
      return "targetEnded";
    std::string reason = "inputLost";
    const auto found = inspect(app, all, &reason);
    if (!found)
      return reason;
    if (found->owner != target.owner || found->bundlePath != target.bundlePath ||
        found->members != target.members)
      return "targetEnded";
    if (found->route.uid != uid || found->route.device != target.route.device ||
        found->route.stream != target.route.stream || !sameFormat(found->route.format, target.route.format))
      return "outputChanged";
    return {};
  }

  std::string probePermission() {
    // Write the same private, positively scoped description after registration. HAL can
    // register IO successfully even when the capture permission is unavailable.
    const auto key = property(kAudioTapPropertyDescription, global);
    CFTypeRef owned{};
    UInt32 size = sizeof(owned);
    auto status = AudioObjectGetPropertyData(resources_.tap, &key, 0, nullptr, &size, &owned);
    if (status)
      return failure(trace("consent read", status));
    if (size != sizeof(owned) || !owned)
      return "permissionUnknown";
    status = AudioObjectSetPropertyData(resources_.tap, &key, 0, nullptr, size, &owned);
    CFRelease(owned);
    return status ? failure(trace("consent write", status)) : "";
  }

  bool matchesInputFormat() {
    const auto streams = objects(resources_.aggregate, kAudioDevicePropertyStreams, input);
    AudioStreamBasicDescription stream{}, tap{};
    return streams.size() == 1 && get(streams[0], kAudioStreamPropertyVirtualFormat, stream) &&
           get(resources_.tap, kAudioTapPropertyFormat, tap) &&
           sameFormat(tap, tapFormat_) && sameFormat(stream, tapFormat_);
  }

  bool matchesInputLayout() const {
    // The IOProc's channel layout comes from the aggregate, independently of its stream ASBD.
    const auto key = property(kAudioDevicePropertyStreamConfiguration, input);
    struct Layout { UInt32 count; AudioBuffer buffers[2]; } layout{};
    UInt32 bytes = sizeof(layout);
    if (AudioObjectGetPropertyData(resources_.aggregate, &key, 0, nullptr, &bytes, &layout))
      return false;
    const bool separated = tapFormat_.mFormatFlags & kAudioFormatFlagIsNonInterleaved;
    const auto count = separated ? 2u : 1u;
    return bytes >= offsetof(Layout, buffers) + count * sizeof(AudioBuffer) &&
           layout.count == count && layout.buffers[0].mNumberChannels == (separated ? 1u : 2u) &&
           (!separated || layout.buffers[1].mNumberChannels == 1);
  }

  std::string registerInput(DeviceStreamFormat &format) {
    NSMutableArray<NSNumber *> *members = [NSMutableArray array];
    for (const auto &member : selected_->members)
      [members addObject:@(member.object)];
    NSString *uid = [NSString stringWithUTF8String:selected_->route.uid.c_str()];
    CATapDescription *description = [[CATapDescription alloc] initWithProcesses:members andDeviceUID:uid withStream:0];
    if (!description)
      return "inputLost";
    description.name = @"EffeTune App Audio";
    description.exclusive = NO;
    description.privateTap = YES;
    description.muteBehavior = CATapMutedWhenTapped;
    AudioObjectID tap{};
    auto status = trace("create tap", AudioHardwareCreateProcessTap(description, &tap));
    if (status || !tap)
      return failure(status);
    resources_.tap = tap;
    NSString *tapUid = stringProperty(tap, kAudioTapPropertyUID);
    if (!tapUid.length || !get(tap, kAudioTapPropertyFormat, tapFormat_) || !stereoFloat(tapFormat_))
      return "inputLost";
    NSString *aggregateUid = NSUUID.UUID.UUIDString;
    NSDictionary *properties = @{
      @kAudioAggregateDeviceNameKey : @"EffeTune App Audio",
      @kAudioAggregateDeviceUIDKey : aggregateUid,
      @kAudioAggregateDeviceIsPrivateKey : @YES,
      @kAudioAggregateDeviceTapAutoStartKey : @NO,
      @kAudioAggregateDeviceTapListKey : @[@{@kAudioSubTapUIDKey : tapUid}]
    };
    AudioDeviceID aggregate{};
    status = trace("create aggregate", AudioHardwareCreateAggregateDevice(
                     (__bridge CFDictionaryRef)properties, &aggregate));
    if (status || !aggregate)
      return failure(status);
    resources_.aggregate = aggregate;
    aggregateUid_ = aggregateUid;
    // Configure only our private aggregate. Never change the physical device's clock.
    const auto rate = property(kAudioDevicePropertyNominalSampleRate, global);
    const auto hz = tapFormat_.mSampleRate;
    Float64 aggregateRate{};
    if (!get(aggregate, kAudioDevicePropertyNominalSampleRate, aggregateRate) ||
        (aggregateRate != hz && AudioObjectSetPropertyData(aggregate, &rate, 0, nullptr, sizeof(hz), &hz)))
      return "inputLost";
    UInt32 period{}, alive{};
    if (!matchesInputFormat() || !matchesInputLayout() ||
        !get(aggregate, kAudioDevicePropertyBufferFrameSize, period) ||
        period == 0 || period > 65536 || !get(aggregate, kAudioDevicePropertyDeviceIsAlive, alive) || !alive)
      return "inputLost";
    io_ = std::make_unique<TapInput>();
    io_->total = &frames_;
    io_->callbacks = callbacks_;
    io_->rate = static_cast<unsigned>(hz);
    io_->separated = tapFormat_.mFormatFlags & kAudioFormatFlagIsNonInterleaved;
    io_->planar.resize(2u * period);
    frames_.store(0);
    alive_ = std::make_shared<std::atomic<bool>>(true);
    const auto aliveFlag = alive_;
    listener_ = ^(UInt32, const AudioObjectPropertyAddress *) {
      UInt32 value{};
      if (!get(aggregate, kAudioDevicePropertyDeviceIsAlive, value) || !value)
        aliveFlag->store(false);
    };
    status = trace("add listener", AudioObjectAddPropertyListenerBlock(aggregate, &aliveProperty, queue_, listener_));
    if (status)
      return "inputLost";
    resources_.listening = true;
    AudioDeviceIOProcID io{};
    trace("register begin", noErr);
    status = trace("register end", AudioDeviceCreateIOProcID(aggregate, receive, io_.get(), &io));
    if (status || !io)
      return failure(status);
    resources_.io = io;
    format = {io_->rate, 2, 2, period, period};
    return probePermission();
  }

  DeviceCallbacks callbacks_;
  std::map<std::string, Candidate> choices_, watchChoices_;
  AudioObjectPropertyListenerBlock watchListener_{};
  std::shared_ptr<std::atomic<bool>> watchDirty_;
  std::set<AudioObjectID> watchedProcesses_;
  std::optional<Candidate> selected_;
  TapResources resources_;
  std::atomic<std::uint64_t> frames_{};
  Clock::time_point lastValidation_{};
  std::unique_ptr<TapInput> io_;
  std::shared_ptr<std::atomic<bool>> alive_;
  dispatch_queue_t queue_{dispatch_queue_create("com.frieve.effetune.tap-events", DISPATCH_QUEUE_SERIAL)};
  AudioObjectPropertyListenerBlock listener_{};
  NSString *aggregateUid_{};
  AudioStreamBasicDescription tapFormat_{};
  bool clean_{true};
};
} // namespace

std::unique_ptr<ProcessTap> makeMacProcessTap(DeviceCallbacks callbacks) {
  if (@available(macOS 15.0, *)) {
    if (callbacks.capture)
      return std::make_unique<MacProcessTap>(callbacks);
  }
  return {};
}
} // namespace effetune::audio
