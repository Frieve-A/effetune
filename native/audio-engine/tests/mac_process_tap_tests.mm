#include "device/miniaudio/mac_tap_io.h"
#include <array>
#include <cstdlib>

namespace {
using namespace effetune::audio;
using namespace effetune::audio::mactap;

void check(bool ok, const char *message) {
  if (!ok) {
    std::fprintf(stderr, "%s\n", message);
    std::abort();
  }
}

OSStatus dummyIO(AudioDeviceID, const AudioTimeStamp *, const AudioBufferList *,
                 const AudioTimeStamp *, AudioBufferList *, const AudioTimeStamp *, void *) {
  return noErr;
}
constexpr AudioDeviceIOProcID testIO = dummyIO;

struct FakeHal {
  std::string calls;
  char fail{};
  OSStatus call(char label) {
    calls += label;
    return fail == label ? static_cast<OSStatus>(kAudioHardwareUnspecifiedError) : 0;
  }
  OSStatus stop(AudioDeviceID id, AudioDeviceIOProcID io) {
    check(id == 22 && io == testIO, "stopping an unowned IOProc");
    return call('s');
  }
  OSStatus unregister(AudioDeviceID id, AudioDeviceIOProcID io) {
    check(id == 22 && io == testIO, "destroying an unowned IOProc");
    return call('i');
  }
  OSStatus removeListener(AudioDeviceID id) { check(id == 22, "wrong listener"); return call('l'); }
  OSStatus destroyAggregate(AudioDeviceID id) { check(id == 22, "wrong aggregate"); return call('a'); }
  OSStatus destroyTap(AudioObjectID id) { check(id == 11, "wrong tap"); return call('t'); }
};

void partialOwnership() {
  const std::array<const char *, 6> expected{"", "t", "at", "lat", "ilat", "silat"};
  for (int depth = 0; depth <= 5; ++depth) {
    for (auto failed : std::string("silat-")) {
      TapResources owned;
      if (depth >= 1) owned.tap = 11;
      if (depth >= 2) owned.aggregate = 22;
      if (depth >= 3) owned.listening = true;
      if (depth >= 4) owned.io = testIO;
      if (depth >= 5) owned.started = true;
      FakeHal hal{{}, failed};
      bool released = owned.release(hal);
      check(hal.calls == expected[depth], "a partial failure released the wrong resources");
      check(released == (hal.calls.find(failed) == std::string::npos), "release error was lost");
      check(owned.release(hal) && hal.calls == expected[depth], "double release");
    }
  }
}

struct Capture {
  std::vector<float> left, right;
  static void receive(void *context, std::span<const float> samples, unsigned frames,
                      DeviceClock clock) noexcept {
    auto &state = *static_cast<Capture *>(context);
    check(clock.position == state.left.size() && clock.timeNs, "incorrect frame clock");
    state.left.insert(state.left.end(), samples.begin(), samples.begin() + frames);
    state.right.insert(state.right.end(), samples.begin() + frames, samples.end());
  }
};

void callbackFrames(bool separated) {
  std::atomic<std::uint64_t> total{};
  Capture capture;
  TapInput input;
  input.callbacks.context = &capture;
  input.callbacks.capture = Capture::receive;
  input.total = &total;
  input.rate = 48000;
  input.separated = separated;
  input.planar.resize(4); // Exercise variable callback sizes larger than a FIFO chunk.
  std::array<float, 6> interleaved{};
  std::array<float, 3> left{}, right{};
  struct Buffers { UInt32 count; AudioBuffer buf[2]; } list{};
  list.count = separated ? 2 : 1;
  list.buf[0] = {separated ? 1u : 2u, separated ? 12u : 24u,
                 separated ? left.data() : interleaved.data()};
  list.buf[1] = {1, 12, right.data()};
  auto *abl = reinterpret_cast<const AudioBufferList *>(&list);
  input.receive(abl);
  check(total == 0, "callback escaped the acceptance gate");
  input.enabled = true;
  input.receive(abl);
  check(total == 3 && input.lastFrameNs && capture.left == std::vector<float>(3, 0.f),
        "valid silent frames must advance the capture clock");
  interleaved = {1,4,2,5,3,6};
  left = {1,2,3};
  right = {4,5,6};
  input.receive(abl);
  check(capture.left == std::vector<float>({0,0,0,1,2,3}) &&
        capture.right == std::vector<float>({0,0,0,4,5,6}), "stereo layout or resumption failed");
  input.receive(nullptr);
  --list.buf[0].mDataByteSize;
  input.receive(abl);
  ++list.buf[0].mDataByteSize;
  if (separated) {
    list.buf[1].mData = nullptr;
    input.receive(abl);
    list.buf[1].mData = right.data();
    list.buf[1].mDataByteSize = 8;
    input.receive(abl);
  }
  list.buf[0].mData = nullptr;
  input.receive(abl);
  input.enabled = false;
  list.buf[0].mData = interleaved.data();
  input.receive(abl);
  check(total == 6, "invalid or retired callback advanced capture");
}
} // namespace

int main() {
  partialOwnership();
  callbackFrames(false);
  callbackFrames(true);
}
