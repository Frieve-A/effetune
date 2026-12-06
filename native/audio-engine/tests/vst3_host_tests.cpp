// Loads the VST 3 test plug-ins through the SDK module loader and checks the gain plug-in's
// output. The bundle directory is passed as the only argument.
#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "pluginterfaces/vst/ivstcomponent.h"
#include "public.sdk/source/vst/hosting/hostclasses.h"
#include "public.sdk/source/vst/hosting/module.h"
#include "public.sdk/source/vst/hosting/processdata.h"
#include <iostream>
#include <stdexcept>
#include <string>

using namespace Steinberg;
using namespace Steinberg::Vst;

namespace {
constexpr int32 kFrames = 128;
constexpr int32 kChannels = 2;

void require(bool ok, const char *message) {
  if (!ok)
    throw std::runtime_error(message);
}

VST3::Hosting::Module::Ptr load(const std::string &root, const char *name) {
  std::string error;
  auto module = VST3::Hosting::Module::create(root + "/effetune-test-" + name + ".vst3", error);
  if (!module)
    throw std::runtime_error(std::string("module load failed: ") + name + ": " + error);
  return module;
}

const VST3::Hosting::ClassInfo *
findAudioClass(const VST3::Hosting::PluginFactory::ClassInfos &classes) {
  for (const auto &info : classes)
    if (info.category() == kVstAudioEffectClass)
      return &info;
  return nullptr;
}

void testFactoriesListAudioClasses(const std::string &root) {
  for (const char *name : {"gain", "latency", "instrument", "fault"}) {
    auto module = load(root, name);
    const auto classes = module->getFactory().classInfos();
    require(findAudioClass(classes) != nullptr, "test plug-in factory has no audio class");
  }
}

void testGainScalesInput(const std::string &root) {
  auto module = load(root, "gain");
  const auto classes = module->getFactory().classInfos();
  const auto *info = findAudioClass(classes);
  require(info != nullptr, "gain factory has no audio class");
  auto component = module->getFactory().createInstance<IComponent>(info->ID());
  require(component != nullptr, "gain component was not created");
  auto host = owned(new HostApplication);
  require(component->initialize(host) == kResultOk, "gain component did not initialize");
  FUnknownPtr<IAudioProcessor> processor(component);
  require(processor != nullptr, "gain component has no audio processor");

  SpeakerArrangement stereo = SpeakerArr::kStereo;
  require(processor->setBusArrangements(&stereo, 1, &stereo, 1) == kResultOk,
          "gain rejected the stereo layout");
  ProcessSetup setup{kRealtime, kSample32, kFrames, 96000.0};
  require(processor->setupProcessing(setup) == kResultOk, "gain rejected the process setup");
  require(component->setActive(true) == kResultOk, "gain did not activate");
  processor->setProcessing(true);

  HostProcessData data;
  require(data.prepare(*component, kFrames, kSample32), "process data was not prepared");
  data.numSamples = kFrames;
  for (int32 channel = 0; channel < kChannels; ++channel)
    for (int32 frame = 0; frame < kFrames; ++frame)
      data.inputs[0].channelBuffers32[channel][frame] =
          static_cast<Sample32>(frame - kFrames / 2) / kFrames + static_cast<Sample32>(channel);
  require(processor->process(data) == kResultOk, "gain process failed");
  for (int32 channel = 0; channel < kChannels; ++channel)
    for (int32 frame = 0; frame < kFrames; ++frame)
      require(data.outputs[0].channelBuffers32[channel][frame] ==
                  data.inputs[0].channelBuffers32[channel][frame] * 0.5f,
              "gain output does not match half the input");

  processor->setProcessing(false);
  component->setActive(false);
  component->terminate();
}
} // namespace

int main(int argc, char **argv) {
  if (argc != 2) {
    std::cerr << "usage: pluginHost-host-tests <test plug-in directory>\n";
    return 2;
  }
  try {
    testFactoriesListAudioClasses(argv[1]);
    testGainScalesInput(argv[1]);
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
  return 0;
}
