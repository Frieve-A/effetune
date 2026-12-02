// Fault-injection test effect. It passes the input through, scaled by its state like the gain
// effect, and accepts only stereo layouts. EFFETUNE_TEST_FAULT_LOAD=crash|hang fails while the
// module is being initialized. Host edits of parameter 1 crash and of 3 delay the current block
// by value seconds, inside process; an edit of 2 hangs the host's main thread in the controller.
// An edit of 4 pads the component state to value * 8 MiB. Parameter 6 is a parameter the plug-in
// changes itself: a host edit of 5 makes the controller perform that edit, and one of 7 sets it
// and asks the host to reread every value with kParamValuesChanged. Parameter 8 sets the gain,
// so its edits change the component state. EFFETUNE_TEST_FAULT_PROCESS=1 makes a block with
// nonzero input return a process error.
// The editor accepts every platform type and is resizable down to 200 x 100. Once attached it
// asks the host to grow it to 400 x 300 and performs an edit of 8 to 0.5, as a user's edit in
// the editor would. It appends "attached W H", "size W H" and "removed" lines to the file
// EFFETUNE_TEST_FAULT_EDITOR names.
// With EFFETUNE_TEST_FAULT_SETTLE=1 a getState within 300 ms (the host's kEditSettle) of a block
// that carried parameter changes crashes, as some plug-ins (Waves) do.
// Each loaded module creates a file named after its process id in the directory
// EFFETUNE_TEST_FAULT_PIDS names (one file per process: appends to one shared file can be lost
// on some file systems).
#include "test_plugin.h"

#include "public.sdk/source/common/pluginview.h"
#include "public.sdk/source/main/moduleinit.h"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#else
#include <csignal>
#include <unistd.h>
#endif

namespace {
using namespace effetune::vst3test;

const FUID kProcessor(0xEFFE7E04, 0x00000000, 0x00000000, 0x00000001);
const FUID kController(0xEFFE7E04, 0x00000000, 0x00000000, 0x00000002);
constexpr ParamValue kMaxPadding = 8.0 * 1024 * 1024;
constexpr ParamID kMirror = 6;
constexpr ParamID kLevel = 8;

// The byte of the state padding at index i.
std::uint8_t paddingByte(std::size_t i) { return std::uint8_t(i * 31 + 7); }

// Ends the process the way a crashing plug-in would, without a crash dialog or a core file.
[[noreturn]] void crash() {
#ifdef _WIN32
  TerminateProcess(GetCurrentProcess(), 0xC0000005u);
#else
  std::raise(SIGKILL);
#endif
  std::abort();
}

[[noreturn]] void hang() {
  for (;;)
    std::this_thread::sleep_for(std::chrono::hours(1));
}

void readEnvironment(const char *name, char *value, std::size_t size) {
  value[0] = 0;
#ifdef _WIN32
  if (GetEnvironmentVariableA(name, value, DWORD(size)) >= size)
    value[0] = 0;
#else
  if (const char *found = std::getenv(name))
    std::snprintf(value, size, "%s", found);
#endif
}

const ModuleInitializer kLoadFault([] {
  char directory[1024];
  readEnvironment("EFFETUNE_TEST_FAULT_PIDS", directory, sizeof(directory));
  if (directory[0]) {
#ifdef _WIN32
    const unsigned long pid = GetCurrentProcessId();
#else
    const unsigned long pid = static_cast<unsigned long>(getpid());
#endif
    char path[1100];
    std::snprintf(path, sizeof(path), "%s/%lu", directory, pid);
    std::FILE *file = nullptr;
#ifdef _WIN32
    fopen_s(&file, path, "w");
#else
    file = std::fopen(path, "w");
#endif
    if (file)
      std::fclose(file);
  }
  char fault[8];
  readEnvironment("EFFETUNE_TEST_FAULT_LOAD", fault, sizeof(fault));
  if (std::strcmp(fault, "crash") == 0)
    crash();
  if (std::strcmp(fault, "hang") == 0)
    hang();
});

void logEditor(const char *event, const ViewRect *rect = nullptr) {
  char path[1024];
  readEnvironment("EFFETUNE_TEST_FAULT_EDITOR", path, sizeof(path));
  if (!path[0])
    return;
  std::FILE *file = nullptr;
#ifdef _WIN32
  fopen_s(&file, path, "a");
#else
  file = std::fopen(path, "a");
#endif
  if (!file)
    return;
  if (rect)
    std::fprintf(file, "%s %d %d\n", event, int(rect->getWidth()), int(rect->getHeight()));
  else
    std::fprintf(file, "%s\n", event);
  std::fclose(file);
}

class FaultEffect : public TestEffect {
public:
  FaultEffect() : TestEffect(kController, 1.0f) {
    char settle[4];
    readEnvironment("EFFETUNE_TEST_FAULT_SETTLE", settle, sizeof(settle));
    settle_ = std::strcmp(settle, "1") == 0;
    char process[4];
    readEnvironment("EFFETUNE_TEST_FAULT_PROCESS", process, sizeof(process));
    failProcess_ = std::strcmp(process, "1") == 0;
  }

  tresult PLUGIN_API process(ProcessData &data) override {
    if (failProcess_ && data.numSamples > 0 && data.numInputs && data.inputs[0].numChannels &&
        data.inputs[0].channelBuffers32[0][0] != 0.f)
      return kResultFalse;
    const int32 count =
        data.inputParameterChanges ? data.inputParameterChanges->getParameterCount() : 0;
    if (count)
      changedAt_.store(Clock::now().time_since_epoch().count(), std::memory_order_relaxed);
    for (int32 i = 0; i < count; ++i) {
      IParamValueQueue *queue = data.inputParameterChanges->getParameterData(i);
      int32 offset = 0;
      ParamValue value = 0;
      if (!queue || queue->getPoint(queue->getPointCount() - 1, offset, value) != kResultOk)
        continue;
      switch (queue->getParameterId()) {
      case 1:
        crash();
      case 3:
        std::this_thread::sleep_for(std::chrono::duration<double>(value));
        break;
      case 4:
        padding_.store(std::size_t(value * kMaxPadding), std::memory_order_relaxed);
        break;
      case kLevel:
        setGain(Sample32(value));
        break;
      default:
        break;
      }
    }
    return TestEffect::process(data);
  }

  tresult PLUGIN_API setState(IBStream *state) override {
    if (TestEffect::setState(state) != kResultOk)
      return kResultFalse;
    std::size_t padding = 0;
    std::vector<std::uint8_t> chunk(64 * 1024);
    for (int32 read = 1; read > 0; padding += std::size_t(read)) {
      read = 0;
      if (state->read(chunk.data(), int32(chunk.size()), &read) != kResultOk)
        break;
      for (int32 i = 0; i < read; ++i)
        if (chunk[std::size_t(i)] != paddingByte(padding + std::size_t(i)))
          return kResultFalse;
    }
    padding_.store(padding, std::memory_order_relaxed);
    return kResultOk;
  }

  tresult PLUGIN_API getState(IBStream *state) override {
    if (settle_ && Clock::now() - Clock::time_point(
                                      Clock::duration(changedAt_.load(std::memory_order_relaxed))) <
                       kSettle)
      crash();
    if (TestEffect::getState(state) != kResultOk)
      return kResultFalse;
    std::vector<std::uint8_t> padding(padding_.load(std::memory_order_relaxed));
    for (std::size_t i = 0; i < padding.size(); ++i)
      padding[i] = paddingByte(i);
    return padding.empty() ? kResultOk
                           : state->write(padding.data(), int32(padding.size()), nullptr);
  }

protected:
  bool accepts(int32 channels) const override { return channels == 2; }

private:
  using Clock = std::chrono::steady_clock;
  static constexpr auto kSettle = std::chrono::milliseconds(300);
  std::atomic<std::size_t> padding_{0};
  bool settle_ = false, failProcess_ = false;
  // The time of the last block with parameter changes, in Clock ticks.
  std::atomic<Clock::rep> changedAt_{0};
};

class FaultView : public CPluginView {
public:
  explicit FaultView(EditController &controller) : controller_(controller) {
    rect = ViewRect(0, 0, 320, 200);
  }

  tresult PLUGIN_API isPlatformTypeSupported(FIDString type) override {
    const bool supported = std::strcmp(type, kPlatformTypeHWND) == 0 ||
                           std::strcmp(type, kPlatformTypeX11EmbedWindowID) == 0 ||
                           std::strcmp(type, kPlatformTypeNSView) == 0;
    return supported ? kResultTrue : kResultFalse;
  }

  tresult PLUGIN_API canResize() override { return kResultTrue; }

  tresult PLUGIN_API checkSizeConstraint(ViewRect *size) override {
    if (size->getWidth() < kMinimumWidth)
      size->right = size->left + kMinimumWidth;
    if (size->getHeight() < kMinimumHeight)
      size->bottom = size->top + kMinimumHeight;
    return kResultTrue;
  }

  tresult PLUGIN_API onSize(ViewRect *size) override {
    logEditor("size", size);
    return CPluginView::onSize(size);
  }

  void attachedToParent() override {
    logEditor("attached", &rect);
    ViewRect grown(0, 0, 400, 300);
    if (plugFrame)
      plugFrame->resizeView(this, &grown);
    controller_.setParamNormalized(kLevel, 0.5);
    controller_.beginEdit(kLevel);
    controller_.performEdit(kLevel, 0.5);
    controller_.endEdit(kLevel);
  }

  void removedFromParent() override { logEditor("removed"); }

private:
  static constexpr int32 kMinimumWidth = 200, kMinimumHeight = 100;
  EditController &controller_;
};

class FaultController : public EditController {
public:
  tresult PLUGIN_API initialize(FUnknown *context) override {
    const tresult result = EditController::initialize(context);
    if (result == kResultOk) {
      parameters.addParameter(STR16("Mirror"), nullptr, 0, 0, ParameterInfo::kCanAutomate, kMirror);
      parameters.addParameter(STR16("Level"), nullptr, 0, 1, ParameterInfo::kCanAutomate, kLevel);
    }
    return result;
  }

  IPlugView *PLUGIN_API createView(FIDString name) override {
    return std::strcmp(name, ViewType::kEditor) == 0 ? new FaultView(*this) : nullptr;
  }

  tresult PLUGIN_API setParamNormalized(ParamID id, ParamValue value) override {
    switch (id) {
    case 2:
      hang();
    case 5:
      EditController::setParamNormalized(kMirror, value);
      beginEdit(kMirror);
      performEdit(kMirror, value);
      endEdit(kMirror);
      return kResultOk;
    case 7:
      EditController::setParamNormalized(kMirror, value);
      if (componentHandler)
        componentHandler->restartComponent(kParamValuesChanged);
      return kResultOk;
    default:
      return EditController::setParamNormalized(id, value);
    }
  }
};

FUnknown *createProcessor(void *) { return static_cast<IAudioProcessor *>(new FaultEffect); }

FUnknown *createFaultController(void *) {
  return static_cast<IEditController *>(new FaultController);
}
} // namespace

BEGIN_FACTORY("EffeTune Test", "", "", PFactoryInfo::kUnicode)
DEF_VST3_CLASS("EffeTune Test Fault", "Fx", Vst::kDistributable, "1.0.0",
               INLINE_UID_FROM_FUID(kProcessor), createProcessor, INLINE_UID_FROM_FUID(kController),
               createFaultController)
END_FACTORY
