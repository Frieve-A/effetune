#include "editor.h"
#include "midi.h"
#include "state.h"

#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "pluginterfaces/vst/ivstprocesscontext.h"
#include "pluginterfaces/vst/vstspeaker.h"
#include "public.sdk/source/common/memorystream.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/parameterchanges.h"
#include "public.sdk/source/vst/hosting/plugprovider.h"

#include "backend.h"
#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <iterator>
#include <map>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace effetune::pluginhost {
namespace {
using namespace pluginshm;
using namespace Steinberg;
using namespace Steinberg::Vst;
// H-24: the speaker arrangement for n engine channels.
SpeakerArrangement arrangement(std::uint32_t channels) {
  switch (channels) {
  case 1:
    return SpeakerArr::kMono;
  case 2:
    return SpeakerArr::kStereo;
  case 6:
    return SpeakerArr::k51;
  case 8:
    return SpeakerArr::k71Music;
  case 12:
    return SpeakerArr::k71_4;
  default:
    return (SpeakerArrangement(1) << channels) - 1;
  }
}

std::vector<std::uint8_t> streamBytes(MemoryStream &stream) {
  const auto *data = reinterpret_cast<const std::uint8_t *>(stream.getData());
  return std::vector<std::uint8_t>(data, data + stream.getSize());
}

// Edits and restart requests from the plug-in. Plug-ins may call these from any thread.
class Handler final : public IComponentHandler, public IComponentHandler2 {
public:
  tresult PLUGIN_API beginEdit(ParamID) override { return kResultOk; }
  tresult PLUGIN_API performEdit(ParamID id, ParamValue value) override {
    std::lock_guard lock(mutex);
    edits.emplace_back(id, value);
    ++queued;
    return kResultOk;
  }
  tresult PLUGIN_API endEdit(ParamID) override {
    edited.store(true);
    return kResultOk;
  }
  tresult PLUGIN_API restartComponent(int32 flags) override {
    restart.fetch_or(flags);
    return kResultOk;
  }
  tresult PLUGIN_API setDirty(TBool state) override {
    if (state)
      edited.store(true);
    return kResultOk;
  }
  tresult PLUGIN_API requestOpenEditor(FIDString) override { return kResultFalse; }
  tresult PLUGIN_API startGroupEdit() override { return kResultOk; }
  tresult PLUGIN_API finishGroupEdit() override { return kResultOk; }
  tresult PLUGIN_API queryInterface(const TUID iid, void **obj) override {
    QUERY_INTERFACE(iid, obj, FUnknown::iid, IComponentHandler)
    QUERY_INTERFACE(iid, obj, IComponentHandler::iid, IComponentHandler)
    QUERY_INTERFACE(iid, obj, IComponentHandler2::iid, IComponentHandler2)
    *obj = nullptr;
    return kNoInterface;
  }
  uint32 PLUGIN_API addRef() override { return 1; }
  uint32 PLUGIN_API release() override { return 1; }

  // An edit the host made: it goes to the processor but is not reported back as a
  // plug-in edit.
  void queue(ParamID id, ParamValue value) {
    std::lock_guard lock(mutex);
    edits.emplace_back(id, value);
    ++queued;
  }
  // Drops the edits a newly applied state supersedes.
  void discard() {
    std::lock_guard lock(mutex);
    edits.clear();
    markApplied(queued);
  }
  std::uint64_t pending() {
    std::lock_guard lock(mutex);
    return queued;
  }
  void markApplied(std::uint64_t count) {
    auto current = applied.load();
    while (current < count && !applied.compare_exchange_weak(current, count)) {
    }
  }

  std::mutex mutex;
  // Parameter changes for the next block: host edits and the controller's performEdit.
  std::vector<std::pair<ParamID, ParamValue>> edits;
  // Edits queued so far, and how many of them the processor has received.
  std::uint64_t queued = 0;
  std::atomic<std::uint64_t> applied{0};
  std::atomic<bool> edited{false};
  std::atomic<int32> restart{0};
};
class VstBackend final : public Backend {
public:
  VstBackend(View shm, unsigned frames, double rate, bool offline)
      : Backend(shm, frames, rate, offline) {}

  unsigned tail() const override { return processor_->getTailSamples(); }
  bool editorAvailable() const override { return controller_ && windowsSupported(); }
  bool openEditor(const Appearance &appearance, std::uint64_t owner) override {
    return controller_ && editor_.open(*controller_, classInfo_.name(), appearance, owner);
  }
  bool closeEditor() override {
    if (!editor_.isOpen())
      return false;
    editor_.close();
    return true;
  }
  bool takeClosed() override { return editor_.takeClosed(); }
  Bytes exportPreset() override {
    return vst3state::exportPreset(classInfo_.ID(), *component_, controller_.get());
  }
  const char *importPreset(const Bytes &bytes) override {
    return vst3state::importPreset(bytes, classInfo_.ID(), *component_, controller_.get());
  }
  Json::Array describeParams(Json &programs) override {
    if (!controller_)
      return {};
    programs = vst3state::describePrograms(*controller_);
    return vst3state::describeParams(*controller_, programs);
  }
  void setParam(std::uint32_t pid, double value) override {
    if (controller_)
      controller_->setParamNormalized(pid, value);
    handler_.queue(pid, value);
  }
  std::uint64_t pending() override { return handler_.pending(); }
  std::uint64_t applied() const override { return handler_.applied.load(); }
  std::uint64_t midiChanges() const override {
    return midiChanges_.load(std::memory_order_relaxed);
  }
  void discardEdits() override {
    handler_.discard();
    handler_.edited.store(false);
    handler_.restart.fetch_and(~int32(kParamValuesChanged));
  }
  unsigned changes() override {
    const int32 flags = handler_.restart.exchange(0);
    if (flags & kParamValuesChanged)
      handler_.edited.store(true);
    return ((flags & (kReloadComponent | kIoChanged)) ? reload : 0u) |
           ((flags & kLatencyChanged) ? latencyChanged : 0u) |
           ((flags & kMidiCCAssignmentChanged) ? midiChanged : 0u);
  }
  void updateLatency() override {
    processor_->setProcessing(false);
    component_->setActive(false);
    component_->setActive(true);
    latency = processor_->getLatencySamples();
    processor_->setProcessing(true);
  }
  void updateMidi() override { midi_.map(controller_); }
  bool takeEdited() override {
    {
      std::lock_guard lock(outputMutex_);
      reported_.swap(outputs_);
    }
    if (controller_) {
      // Preserve the order of the latest updates, including controls changed after a program.
      std::sort(reported_.begin(), reported_.end(),
                [](const Report &a, const Report &b) { return a.order < b.order; });
      for (const auto &report : reported_)
        controller_->setParamNormalized(report.pid, report.value);
    }
    // Keeps the capacity, which the audio thread gets back at the next swap.
    reported_.clear();
    return handler_.edited.exchange(false);
  }

  // Hands the queued edits to the processor with an empty block (the SDK's parameter flush).
  void flushEdits() override {
    flushChanges_.clearQueue();
    std::uint64_t count = 0;
    {
      std::lock_guard lock(handler_.mutex);
      for (const auto &[pid, value] : handler_.edits) {
        int32 index = 0;
        if (auto *queue = flushChanges_.addParameterData(pid, index))
          queue->addPoint(0, value, index);
      }
      handler_.edits.clear();
      count = handler_.queued;
    }
    outputChanges_.clearQueue();
    ProcessData data;
    data.processMode = offline_ ? kOffline : kRealtime;
    data.symbolicSampleSize = kSample32;
    data.numSamples = 0;
    bindBuses(data, 0);
    data.inputParameterChanges = &flushChanges_;
    data.outputParameterChanges = &outputChanges_;
    data.processContext = &context_;
    processor_->process(data);
    handler_.markApplied(count);
  }

  // Every bus the plug-in declares gets buffers, as the SDK's host does; plug-ins may read the
  // buffers of a bus the host left inactive. The main buses carry the engine's channels, the
  // other buses a silent input and a discarded output.
  void prepareBuses(int32 inputs, int32 outputs) {
    const auto channelsOf = [this](BusDirection dir, int32 bus) {
      SpeakerArrangement arrangement = 0;
      processor_->getBusArrangement(dir, bus, arrangement);
      return SpeakerArr::getChannelCount(arrangement);
    };
    const auto isMain = [this](BusDirection dir, int32 bus) {
      return bus == 0 && (dir == kOutput || !instrument);
    };
    std::size_t aux = 0;
    for (const auto dir : {kInput, kOutput})
      for (int32 bus = 0, count = dir == kInput ? inputs : outputs; bus < count; ++bus)
        if (!isMain(dir, bus))
          aux += std::size_t(channelsOf(dir, bus));
    auxPointers_.assign(aux, nullptr);
    silence_.assign(maxFrames_, 0.0f);
    discard_.assign(maxFrames_, 0.0f);
    for (std::uint32_t channel = 0; channel < channels_; ++channel) {
      mainIn_[channel] = shm_.input(channel);
      mainOut_[channel] = shm_.output(channel);
    }
    std::size_t next = 0;
    for (const auto dir : {kInput, kOutput}) {
      auto &buses = dir == kInput ? inBuses_ : outBuses_;
      buses.assign(std::size_t(dir == kInput ? inputs : outputs), AudioBusBuffers{});
      for (int32 bus = 0; bus < int32(buses.size()); ++bus) {
        AudioBusBuffers &buffers = buses[std::size_t(bus)];
        if (isMain(dir, bus)) {
          buffers.numChannels = int32(channels_);
          buffers.channelBuffers32 = dir == kInput ? mainIn_ : mainOut_;
          continue;
        }
        buffers.numChannels = channelsOf(dir, bus);
        buffers.channelBuffers32 = buffers.numChannels ? &auxPointers_[next] : nullptr;
        for (int32 channel = 0; channel < buffers.numChannels; ++channel)
          auxPointers_[next++] = dir == kInput ? silence_.data() : discard_.data();
      }
    }
  }

  // Fills the bus fields of one process call.
  void bindBuses(ProcessData &data, std::uint32_t frames) {
    std::memset(silence_.data(), 0, sizeof(float) * frames);
    for (auto *buses : {&inBuses_, &outBuses_})
      for (auto &buffers : *buses)
        buffers.silenceFlags = 0;
    data.numInputs = int32(inBuses_.size());
    data.inputs = inBuses_.empty() ? nullptr : inBuses_.data();
    data.numOutputs = int32(outBuses_.size());
    data.outputs = outBuses_.data();
  }

  // Returns the failure reason, or nullptr once the plug-in is processing.
  const char *load(const std::string &module, const std::string &classId) override {
    std::string error;
    module_ = VST3::Hosting::Module::create(module, error);
    if (!module_) {
      std::fprintf(stderr, "effetune-plugin-host: %s\n", error.c_str());
      return "load";
    }
    std::string cid = classId;
    for (char &c : cid)
      c = char(std::toupper(static_cast<unsigned char>(c)));
    for (const auto &info : module_->getFactory().classInfos()) {
      std::string id = info.ID().toString();
      for (char &c : id)
        c = char(std::toupper(static_cast<unsigned char>(c)));
      if (info.category() == kVstAudioEffectClass && id == cid) {
        classInfo_ = info;
        found = true;
      }
    }
    if (!found)
      return "class";
    return nullptr;
  }
  const char *instantiate(unsigned channels) override {
    channels_ = channels;
    static HostApplication *const context = new HostApplication;
    PluginContextFactory::instance().setPluginContext(context);
    provider_ = owned(new PlugProvider(module_->getFactory(), classInfo_, true));
    if (!provider_->initialize())
      return "load";
    component_ = provider_->getComponentPtr();
    controller_ = provider_->getControllerPtr();
    processor_ = U::cast<IAudioProcessor>(component_);
    if (!component_ || !processor_)
      return "load";
    if (controller_)
      controller_->setComponentHandler(&handler_);
    const int32 inputs = component_->getBusCount(kAudio, kInput);
    const int32 outputs = component_->getBusCount(kAudio, kOutput);
    // Without a main audio input with channels the plug-in is an instrument; some instruments
    // declare an input bus that has no channels.
    BusInfo inputBus{};
    instrument = inputs == 0 || component_->getBusInfo(kAudio, kInput, 0, inputBus) != kResultOk ||
                 inputBus.busType != kMain || inputBus.channelCount == 0;
    if (outputs < 1)
      return "channels";
    std::vector<SpeakerArrangement> in(static_cast<std::size_t>(inputs)),
        out(static_cast<std::size_t>(outputs));
    for (int32 i = 0; i < inputs; ++i)
      processor_->getBusArrangement(kInput, i, in[std::size_t(i)]);
    for (int32 i = 0; i < outputs; ++i)
      processor_->getBusArrangement(kOutput, i, out[std::size_t(i)]);
    if (!instrument)
      in[0] = arrangement(channels_);
    out[0] = arrangement(channels_);
    processor_->setBusArrangements(in.data(), inputs, out.data(), outputs);
    SpeakerArrangement actual = 0;
    if (processor_->getBusArrangement(kOutput, 0, actual) != kResultOk || actual != out[0] ||
        (!instrument &&
         (processor_->getBusArrangement(kInput, 0, actual) != kResultOk || actual != in[0])))
      return "channels";
    if (!instrument)
      component_->activateBus(kAudio, kInput, 0, true);
    component_->activateBus(kAudio, kOutput, 0, true);
    // A plug-in need not activate its event input itself; many instruments then ignore notes.
    if (component_->getBusCount(kEvent, kInput) > 0)
      component_->activateBus(kEvent, kInput, 0, true);
    prepareBuses(inputs, outputs);
    ProcessSetup setup{offline_ ? kOffline : kRealtime, kSample32, int32(maxFrames_), rate_};
    if (processor_->canProcessSampleSize(kSample32) != kResultTrue ||
        processor_->setupProcessing(setup) != kResultOk)
      return "setup";
    if (component_->setActive(true) != kResultOk)
      return "setup";
    latency = processor_->getLatencySamples();
    if (latency > std::uint32_t(rate_)) {
      component_->setActive(false);
      return "latency";
    }
    shm_.header().latency = latency;
    syncController();
    midi_.map(controller_);
    // The audio thread reports parameter changes into this storage without allocating.
    const std::size_t reports =
        std::size_t(controller_ ? controller_->getParameterCount() : 0) + pluginshm::kMaxEvents;
    outputs_.reserve(reports);
    reported_.reserve(reports);
    processor_->setProcessing(true);
    loaded_ = true;
    return nullptr;
  }

  // Hands the component's state to the controller, as hosts do after every component change.
  void syncController() {
    if (!controller_)
      return;
    MemoryStream stream;
    if (component_->getState(&stream) == kResultOk) {
      stream.seek(0, IBStream::kIBSeekSet, nullptr);
      controller_->setComponentState(&stream);
    }
  }

  // Also releases what a failed instantiate() left behind.
  void unload() override {
    if (loaded_) {
      loaded_ = false;
      processor_->setProcessing(false);
      component_->setActive(false);
    }
    if (controller_)
      controller_->setComponentHandler(nullptr);
    processor_ = nullptr;
    controller_ = nullptr;
    component_ = nullptr;
    provider_ = nullptr;
  }

  bool applyState(const std::vector<std::uint8_t> &body) override {
    std::vector<std::uint8_t> component, controller;
    if (!effetune::pluginframe::unpackBody(body, component, controller))
      return false;
    MemoryStream componentStream(component.data(), TSize(component.size()));
    if (component_->setState(&componentStream) != kResultOk)
      return false;
    if (controller_) {
      componentStream.seek(0, IBStream::kIBSeekSet, nullptr);
      controller_->setComponentState(&componentStream);
      if (!controller.empty()) {
        MemoryStream controllerStream(controller.data(), TSize(controller.size()));
        controller_->setState(&controllerStream);
      }
    }
    return true;
  }

  std::vector<std::uint8_t> captureState() override {
    MemoryStream component, controller;
    component_->getState(&component);
    if (controller_)
      controller_->getState(&controller);
    return effetune::pluginframe::packBody(streamBytes(component), streamBytes(controller));
  }
  struct Report {
    ParamID pid;
    ParamValue value;
    std::uint64_t order;
  };

  // Keep one notification per parameter across all blocks before the controller's next turn.
  void reportParam(ParamID pid, ParamValue value) {
    const auto pos =
        std::lower_bound(outputs_.begin(), outputs_.end(), pid,
                         [](const Report &report, ParamID id) { return report.pid < id; });
    const Report report{pid, value, ++reportOrder_};
    if (pos != outputs_.end() && pos->pid == pid)
      *pos = report;
    else if (outputs_.size() < outputs_.capacity())
      outputs_.insert(pos, report);
  }

  bool render(unsigned frames) override {
    auto &header = shm_.header();
    if (header.flags & (kReset | kStreamBoundary)) {
      processor_->setProcessing(false);
      processor_->setProcessing(true);
    }
    inputChanges_.clearQueue();
    outputChanges_.clearQueue();
    std::uint64_t drained = 0;
    if (handler_.mutex.try_lock()) {
      for (const auto &[pid, value] : handler_.edits) {
        int32 index = 0;
        if (auto *queue = inputChanges_.addParameterData(pid, index))
          queue->addPoint(0, value, index);
      }
      handler_.edits.clear();
      drained = handler_.queued;
      handler_.mutex.unlock();
    }
    context_.sampleRate = rate_;
    IEventList *events = midi_.prepare(shm_, frames, inputChanges_, context_);
    ProcessData data;
    data.processMode = offline_ ? kOffline : kRealtime;
    data.symbolicSampleSize = kSample32;
    data.numSamples = int32(frames);
    bindBuses(data, frames);
    data.inputParameterChanges = &inputChanges_;
    data.outputParameterChanges = &outputChanges_;
    data.inputEvents = events;
    data.processContext = &context_;
    if (processor_->process(data) != kResultOk)
      return false;
    handler_.markApplied(drained);
    context_.projectTimeSamples += frames;
    // Ruling 17: MIDI-mapped changes are edits for kEditSettle, and the controller follows them.
    const auto &mapped = midi_.changes();
    if (!mapped.empty())
      midiChanges_.fetch_add(1, std::memory_order_relaxed);
    const int32 count = outputChanges_.getParameterCount();
    if ((count || !mapped.empty()) && outputMutex_.try_lock()) {
      for (const auto &[pid, value] : mapped)
        reportParam(pid, value);
      for (int32 i = 0; i < count; ++i) {
        auto *queue = outputChanges_.getParameterData(i);
        int32 offset = 0;
        ParamValue value = 0;
        if (queue && queue->getPointCount() > 0 &&
            queue->getPoint(queue->getPointCount() - 1, offset, value) == kResultOk)
          reportParam(queue->getParameterId(), value);
      }
      outputMutex_.unlock();
    }
    header.latency = latency;
    return true;
  }
  VST3::Hosting::Module::Ptr module_;
  VST3::Hosting::ClassInfo classInfo_;
  IPtr<PlugProvider> provider_;
  IPtr<IComponent> component_;
  IPtr<IAudioProcessor> processor_;
  IPtr<IEditController> controller_;
  Handler handler_;
  effetune::pluginhost::Editor editor_;
  bool loaded_ = false;
  // The process buffers of every bus (prepareBuses).
  std::vector<AudioBusBuffers> inBuses_, outBuses_;
  Sample32 *mainIn_[kMaxChannels] = {}, *mainOut_[kMaxChannels] = {};
  std::vector<Sample32 *> auxPointers_;
  std::vector<float> silence_, discard_;
  std::atomic<std::uint64_t> midiChanges_{0};
  ParameterChanges flushChanges_{64};
  ParameterChanges inputChanges_{64}, outputChanges_{64};
  effetune::pluginhost::MidiInput midi_;
  ProcessContext context_{};
  std::mutex outputMutex_;
  // The audio thread fills outputs_; takeEdited swaps it with reported_, so both keep capacity.
  std::vector<Report> outputs_, reported_;
  std::uint64_t reportOrder_ = 0;
};
} // namespace

std::unique_ptr<Backend> makeVstBackend(View shm, unsigned frames, double rate, bool offline) {
  return std::make_unique<VstBackend>(shm, frames, rate, offline);
}
} // namespace effetune::pluginhost
