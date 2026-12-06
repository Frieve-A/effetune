// Starts the real host executable in --node mode and exchanges blocks with it.
// Arguments: the host executable, the test plug-in folder and a writable directory.
#include "app/plugin_process.h"
#include "host/deadline_clock.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <deque>
#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

using namespace effetune::audio;
namespace fs = std::filesystem;
using effetune::pluginframe::JsonValue;
using Object = JsonValue::Object;
using Bytes = std::vector<std::uint8_t>;

namespace {
constexpr std::int64_t kSecondNs = 1000000000;

void require(bool ok, const char *message) {
  if (!ok)
    throw std::runtime_error(message);
}

std::string utf8(const fs::path &path) {
  const auto text = path.u8string();
  return std::string(text.begin(), text.end());
}

fs::path pathFromUtf8(const std::string &text) {
  return fs::path(std::u8string(text.begin(), text.end()));
}

template <typename Done> bool within(std::int64_t ns, Done done) {
  const auto until = DeadlineClock::now() + ns;
  while (!done()) {
    if (DeadlineClock::now() > until)
      return false;
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
  return true;
}

constexpr const char *kGain = "EFFE7E01000000000000000000000001";
constexpr const char *kInstrument = "EFFE7E03000000000000000000000001";
constexpr const char *kFault = "EFFE7E04000000000000000000000001";

PluginHostLaunch launch(const std::string &host, const std::string &module,
                        const char *cid = kGain) {
  PluginHostLaunch value;
  value.host = host;
  value.module = module;
  value.cid = cid;
  value.rate = 48000;
  value.maxFrames = 128;
  value.channels = 2;
  return value;
}

// Sends hello and returns the type of the host's answer, or an empty string.
std::string greet(PluginHostProcess &process) {
  require(process.send(JsonValue(JsonValue::Object{{"type", "hello"}, {"version", 1.}})),
          "send hello");
  std::deque<effetune::pluginframe::Message> inbox;
  std::string type;
  within(10 * kSecondNs, [&] {
    process.poll(inbox);
    for (const auto &message : inbox)
      if (const auto value = message.json.GetString("type"); value && type.empty()) {
        type = std::string(*value);
        std::cerr << "host answered: " << message.json.Serialize() << std::endl;
      }
    inbox.clear();
    return !type.empty() || process.ended();
  });
  return type;
}

// A missing module makes the host report the failure; stop() then ends it.
void checkMissingModule(const std::string &host, const fs::path &root) {
  PluginHostProcess process;
  require(process.start(launch(host, utf8(root / "missing.vst3"))), "start host");
  require(greet(process) == "failed", "host reports the missing module");
  process.stop();
  require(process.exited(), "stop ends the failed host");
}

// A module path with non-ASCII characters reaches the host intact, blocks round
// trip through shared memory, the heartbeat advances and stop() ends the host.
void checkRoundTrip(const std::string &host, const fs::path &plugins, const fs::path &root) {
  const auto folder =
      root / pathFromUtf8("pluginHost-process-\xE3\x83\x86\xE3\x82\xB9\xE3\x83\x88");
  const auto module = folder / "effetune-test-gain.vst3";
  fs::remove_all(folder);
  fs::create_directories(folder);
  fs::copy(plugins / "effetune-test-gain.vst3", module, fs::copy_options::recursive);

  PluginHostProcess process;
  require(process.start(launch(host, utf8(module))), "start host");
  require(greet(process) == "ready", "host loads the non-ASCII module path");
  const auto &shm = process.shm();
  auto &header = shm.header();
  require(header.status.load() == effetune::pluginshm::kReady, "host is ready");

  for (int block = 0; block < 3; ++block) {
    header.frames = 64;
    header.channels = 2;
    for (std::uint32_t channel = 0; channel < 2; ++channel)
      for (std::uint32_t frame = 0; frame < 64; ++frame)
        shm.input(channel)[frame] = float(block * 1000 + channel * 100 + frame);
    require(process.submit(), "post a block");
    require(process.await(DeadlineClock::now() + 2 * kSecondNs), "host answers the block");
    for (std::uint32_t channel = 0; channel < 2; ++channel)
      for (std::uint32_t frame = 0; frame < 64; ++frame)
        require(shm.output(channel)[frame] == shm.input(channel)[frame] * .5f,
                "output is the input at half gain");
  }

  const auto beat = header.heartbeat.load();
  require(within(2 * kSecondNs, [&] { return header.heartbeat.load() != beat; }),
          "heartbeat advances");
  require(!process.exited(), "host keeps running");
  process.stop();
  require(process.exited(), "stop ends the host");
  fs::remove_all(folder);
}

// A host node with the control frames it sent and not yet consumed.
struct Node {
  PluginHostProcess process;
  std::deque<effetune::pluginframe::Message> inbox;

  Node(const std::string &host, const fs::path &plugins, const char *name, const char *cid)
      : Node(launch(host, utf8(plugins / name), cid)) {}
  explicit Node(const PluginHostLaunch &args) {
    require(process.start(args), "start host");
    require(greet(process) == "ready", "host loads the plug-in");
  }
  ~Node() { process.stop(); }

  void send(Object json, const Bytes &bytes = {}) {
    require(process.send(JsonValue(std::move(json)), bytes), "send a control frame");
  }

  // Removes and returns the first frame of the type, waiting for it if needed.
  effetune::pluginframe::Message expect(std::string_view type) {
    effetune::pluginframe::Message found;
    bool matched = false;
    within(10 * kSecondNs, [&] {
      process.poll(inbox);
      for (auto it = inbox.begin(); it != inbox.end(); ++it)
        if (it->json.GetString("type") == type) {
          found = std::move(*it);
          inbox.erase(it);
          return matched = true;
        }
      return process.ended();
    });
    require(matched, "host sends the expected frame");
    return found;
  }

  // Runs one 64-frame block of a fixed ramp and returns the output of both channels.
  std::vector<float> block() {
    const auto &shm = process.shm();
    auto &header = shm.header();
    header.frames = 64;
    header.channels = 2;
    for (std::uint32_t channel = 0; channel < 2; ++channel)
      for (std::uint32_t frame = 0; frame < 64; ++frame)
        shm.input(channel)[frame] = ramp(channel * 64 + frame);
    require(process.submit(), "post a block");
    require(process.await(DeadlineClock::now() + 2 * kSecondNs), "host answers the block");
    std::vector<float> output;
    for (std::uint32_t channel = 0; channel < 2; ++channel)
      output.insert(output.end(), shm.output(channel), shm.output(channel) + 64);
    return output;
  }

  // One block's output is the ramp times gain.
  bool scales(float gain) {
    const auto output = block();
    for (std::uint32_t i = 0; i < output.size(); ++i)
      if (output[i] != ramp(i) * gain)
        return false;
    return true;
  }

  static float ramp(std::uint32_t index) { return float(index / 64 * 100 + index % 64 + 1); }
};

Bytes component(const Bytes &body) {
  Bytes part, controller;
  require(effetune::pluginframe::unpackBody(body, part, controller), "state body is well formed");
  return part;
}

template <typename T> T componentValue(const Bytes &body) {
  const auto part = component(body);
  T value{};
  require(part.size() == sizeof(value), "the component state holds one value");
  std::memcpy(&value, part.data(), sizeof(value));
  return value;
}

double number(const JsonValue &json, std::string_view key) {
  return json.GetNumber(key).value_or(-1);
}

std::string text(const JsonValue &json, std::string_view key) {
  return std::string(json.GetString(key).value_or(""));
}

// The parameter list, an edit that reaches the processor and the saved state, a state
// fetched and restored with the same output, and a reset to the default state.
void checkParamsAndState(const std::string &host, const fs::path &plugins) {
  Node node(host, plugins, "effetune-test-gain.vst3", kGain);
  node.send({{"type", "getParams"}});
  auto params = node.expect("params").json;
  const auto *list = params.Find("params");
  require(list && list->IsArray() && list->AsArray().size() == 1,
          "gain lists only its visible parameter");
  const auto &gain = list->AsArray()[0];
  require(number(gain, "pid") == 0 && text(gain, "name") == "Gain" && text(gain, "units") == "x" &&
              number(gain, "value") == .5 && number(gain, "def") == .5 &&
              !text(gain, "text").empty(),
          "the parameter is described");
  require(params.Find("programs") && params.Find("programs")->IsNull(), "gain has no programs");

  node.send({{"type", "setParam"}, {"pid", 0.}, {"value", .25}, {"end", true}});
  const auto edited = node.expect("state");
  require(text(edited.json, "reason") == "edit" && componentValue<float>(edited.bytes) == .25f,
          "the finished edit reports the new state");
  require(node.scales(.25f), "the edit reaches the processor");

  node.send({{"type", "getState"}, {"requestId", 7.}});
  const auto fetched = node.expect("state");
  require(number(fetched.json, "requestId") == 7 && text(fetched.json, "reason") == "fetch" &&
              componentValue<float>(fetched.bytes) == .25f,
          "fetch returns the current state");
  const auto before = node.block();

  node.send({{"type", "setParam"}, {"pid", 0.}, {"value", 1.}, {"end", true}});
  node.expect("state");
  require(node.scales(1.f), "a second edit changes the output");
  node.send({{"type", "setState"}, {"rev", 3.}}, fetched.bytes);
  const auto applied = node.expect("stateApplied").json;
  require(number(applied, "rev") == 3 && applied.GetBool("ok") == true, "the state is applied");
  require(node.block() == before, "the restored state gives the same output");
  node.send({{"type", "getParams"}});
  params = node.expect("params").json;
  require(number(params.Find("params")->AsArray().at(0), "value") == .25,
          "the controller follows the restored state");
  node.send({{"type", "getState"}});
  require(number(node.expect("state").json, "rev") == 3, "fetch reports the applied rev");

  node.send({{"type", "reset"}, {"rev", 5.}});
  const auto reset = node.expect("state");
  require(text(reset.json, "reason") == "reset" && number(reset.json, "rev") == 5 &&
              componentValue<float>(reset.bytes) == .5f,
          "reset reports the default state");
  require(node.scales(.5f), "reset restores the default output");
}

// A .vstpreset file round trips; one of another class or a broken one is refused.
void checkPresets(const std::string &host, const fs::path &plugins) {
  Node gain(host, plugins, "effetune-test-gain.vst3", kGain);
  gain.send({{"type", "setParam"}, {"pid", 0.}, {"value", .25}, {"end", true}});
  gain.expect("state");
  gain.send({{"type", "presetExport"}, {"requestId", 3.}});
  const auto preset = gain.expect("presetData");
  require(number(preset.json, "requestId") == 3 && preset.json.GetBool("ok") == true &&
              preset.bytes.size() > 4 && std::memcmp(preset.bytes.data(), "VST3", 4) == 0,
          "export writes a .vstpreset file");
  gain.send({{"type", "setParam"}, {"pid", 0.}, {"value", .75}, {"end", true}});
  gain.expect("state");
  gain.send({{"type", "presetImport"}, {"requestId", 4.}}, preset.bytes);
  const auto loaded = gain.expect("state");
  require(text(loaded.json, "reason") == "preset" && componentValue<float>(loaded.bytes) == .25f,
          "import reports the preset's state");
  const auto result = gain.expect("presetResult").json;
  require(number(result, "requestId") == 4 && result.GetBool("ok") == true, "import succeeds");
  require(gain.scales(.25f), "the imported preset sets the output");
  gain.send({{"type", "presetImport"}, {"requestId", 5.}}, Bytes{1, 2, 3});
  const auto broken = gain.expect("presetResult").json;
  require(broken.GetBool("ok") == false && text(broken, "reason") == "rejected",
          "a broken file is rejected");
  require(gain.scales(.25f), "a rejected file keeps the state");

  Node fault(host, plugins, "effetune-test-fault.vst3", kFault);
  fault.send({{"type", "presetImport"}, {"requestId", 6.}}, preset.bytes);
  const auto mismatch = fault.expect("presetResult").json;
  require(mismatch.GetBool("ok") == false && text(mismatch, "reason") == "classMismatch",
          "a preset of another class is refused");
  require(fault.scales(1.f), "a refused preset keeps the state");
}

// A state of several MiB is fetched and restored intact.
void checkLargeState(const std::string &host, const fs::path &plugins) {
  Node node(host, plugins, "effetune-test-fault.vst3", kFault);
  node.send({{"type", "setParam"}, {"pid", 4.}, {"value", .75}, {"end", true}});
  const auto edited = node.expect("state");
  require(component(edited.bytes).size() == sizeof(float) + 6u * 1024u * 1024u,
          "the state is 6 MiB");
  node.send({{"type", "reset"}, {"rev", 1.}});
  require(component(node.expect("state").bytes).size() == sizeof(float), "reset drops it");
  node.send({{"type", "setState"}, {"rev", 2.}}, edited.bytes);
  require(node.expect("stateApplied").json.GetBool("ok") == true, "the large state is applied");
  node.send({{"type", "getState"}});
  require(node.expect("state").bytes == edited.bytes, "the large state round trips");
  require(node.scales(1.f), "the plug-in keeps processing");
}

// Values the plug-in changes itself, by performEdit or kParamValuesChanged, are saved as
// an edited state; the host's own unfinished edit alone is not.
void checkPluginEdits(const std::string &host, const fs::path &plugins) {
  Node node(host, plugins, "effetune-test-fault.vst3", kFault);
  node.send({{"type", "setParam"}, {"pid", 5.}, {"value", .25}, {"end", false}});
  require(text(node.expect("state").json, "reason") == "edit", "performEdit is saved");
  node.send({{"type", "setParam"}, {"pid", 7.}, {"value", .5}, {"end", false}});
  require(text(node.expect("state").json, "reason") == "edit", "kParamValuesChanged is saved");
}

// The program list is described and selecting a program changes the state.
void checkPrograms(const std::string &host, const fs::path &plugins) {
  Node node(host, plugins, "effetune-test-instrument.vst3", kInstrument);
  node.send({{"type", "getParams"}});
  const auto params = node.expect("params").json;
  const auto *programs = params.Find("programs");
  require(programs && number(*programs, "pid") == 100, "the program parameter is found");
  const auto &names = programs->Find("names")->AsArray();
  require(names.size() == 3 && names[0].AsString() == "Init" && names[2].AsString() == "Dark",
          "the program names are listed");
  const auto listed = params.Find("params")->AsArray().size();
  require(listed > 1 && listed < 5001, "a parameter list too large for one message is cut");
  node.send({{"type", "getState"}});
  require(componentValue<std::int32_t>(node.expect("state").bytes) == 0, "the first program");
  node.send({{"type", "setParam"}, {"pid", 100.}, {"value", 1.}, {"end", true}});
  const auto selected = node.expect("state");
  require(text(selected.json, "reason") == "program", "the edit is a program change");
  require(componentValue<std::int32_t>(selected.bytes) == 2, "the program changes the state");
}

#ifdef __APPLE__
PluginHostLaunch au(const std::string &host, const char *cid, unsigned channels = 2) {
  auto args = launch(host, "", cid);
  args.format = "au";
  args.channels = channels;
  return args;
}

void checkAudioUnits(const std::string &host) {
  constexpr auto gain = "617566784574476E45745473";
  constexpr auto latency = "6175667845744C7445745473";
  constexpr auto instrument = "61756D754574496E45745473";
  constexpr auto fault = "617566784574467445745473";
  Node node(au(host, gain));
  require(node.scales(.5f), "AU gain processes stereo audio");
  node.send({{"type", "setParam"}, {"pid", 0.}, {"value", .25}, {"end", true}});
  const auto saved = node.expect("state").bytes;
  require(saved.size() > 12 && !std::memcmp(saved.data(), "ETAUbplist00", 12) && node.scales(.25f),
          "AU state captures parameter edits");
  node.send({{"type", "presetExport"}});
  const auto preset = node.expect("presetData").bytes;
  require(preset.size() > 5 && !std::memcmp(preset.data(), "<?xml", 5), "AU exports an XML preset");
  node.send({{"type", "reset"}, {"rev", 1.}});
  node.expect("state");
  require(node.scales(.5f), "AU reset restores defaults");
  node.send({{"type", "presetImport"}}, preset);
  require(node.expect("presetResult").json.GetBool("ok").value_or(false) && node.scales(.25f),
          "AU imports its exported preset");
  const std::string malformed =
      R"(<plist version="1.0"><dict><key>type</key><array/></dict></plist>)";
  node.send({{"type", "presetImport"}}, Bytes(malformed.begin(), malformed.end()));
  require(text(node.expect("presetResult").json, "reason") == "rejected" && node.scales(.25f),
          "a malformed AU preset is refused without losing the active state");
  node.send({{"type", "setState"}, {"rev", 2.}}, saved);
  require(node.expect("stateApplied").json.GetBool("ok").value_or(false) && node.scales(.25f),
          "AU restores the tagged binary state");

  for (auto channels : {1u, 16u}) {
    Node fx(au(host, gain, channels));
    const auto &shm = fx.process.shm();
    shm.header().frames = 32;
    shm.header().channels = channels;
    for (unsigned c = 0; c < channels; ++c)
      std::fill_n(shm.input(c), 32, float(c + 1));
    require(fx.process.submit() && fx.process.await(DeadlineClock::now() + 2 * kSecondNs),
            "AU renders all channels");
    for (unsigned c = 0; c < channels; ++c)
      require(std::all_of(shm.output(c), shm.output(c) + 32,
                          [c](float v) { return v == .5f * float(c + 1); }),
              "AU gain processes each plane");
  }
  PluginHostProcess unsupported;
  require(unsupported.start(au(host, fault, 1)) && greet(unsupported) == "failed",
          "AU rejects unsupported channel count");

  Node delayed(au(host, latency));
  require(delayed.process.shm().header().latency == 64, "AU latency comes from the unit");
  delayed.send({{"type", "setParam"}, {"pid", 0.}, {"value", .01}, {"end", true}});
  require(number(delayed.expect("timingChanged").json, "latency") == 480,
          "AU publishes changed latency");
  delayed.send({{"type", "presetImport"}}, preset);
  require(text(delayed.expect("presetResult").json, "reason") == "classMismatch",
          "AU rejects another class's preset");
  Node synth(au(host, instrument));
  auto &shm = synth.process.shm();
  shm.header().eventCount = 1;
  shm.eventList()[0] = {19, 0x7f3c90, 0, 0, 0, 0};
  auto samples = synth.block();
  for (unsigned c = 0; c < 2; ++c)
    for (unsigned i = 0; i < 64; ++i)
      require(samples[c * 64 + i] == (i < 19 ? 0.f : 1.f), "AU MIDI preserves note sample offset");

  shm.eventList()[0] = {0, 0, 1, 8192, 0, 0}; // The engine's GM system reset marker.
  samples = synth.block();
  require(std::all_of(samples.begin(), samples.end(), [](float v) { return v == 0; }),
          "AU receives the recognized system reset as SysEx");
  Node delay(au(host, "6175667864656C796170706C"));
  auto output = delay.block();
  bool different = false;
  for (unsigned i = 0; i < output.size(); ++i) {
    require(std::isfinite(output[i]), "Apple AUDelay output is finite");
    different |= output[i] != Node::ramp(i);
  }
  require(different, "Apple AUDelay processes the signal");
  Node dls(au(host, "61756D75646C73206170706C"));
  auto &ds = dls.process.shm();
  ds.header().eventCount = 1;
  ds.eventList()[0] = {0, 0x7f4590, 0, 0, 0, 0};
  bool audible = false;
  for (unsigned i = 0; i < 128 && !audible; ++i) {
    const auto block = dls.block();
    audible =
        std::any_of(block.begin(), block.end(), [](float v) { return std::abs(v) > 0.00001f; });
    ds.header().eventCount = 0;
  }
  require(audible, "Apple DLSMusicDevice produces a note");
  Node reverb(au(host, "617566786D7265766170706C"));
  reverb.send({{"type", "getParams"}});
  const auto description = reverb.expect("params").json;
  const auto *programs = description.Find("programs");
  require(programs && programs->IsObject() && programs->Find("names")->AsArray().size() > 1,
          "Apple AU factory programs");
  reverb.send({{"type", "getState"}});
  const auto original = reverb.expect("state").bytes;
  reverb.send(
      {{"type", "setParam"}, {"pid", number(*programs, "pid")}, {"value", 1.}, {"end", true}});
  require(reverb.expect("state").bytes != original, "Apple AU factory program changes state");
}
#endif
} // namespace

int main(int argc, char **argv) {
#ifdef __APPLE__
  if (argc == 3 && std::string_view(argv[2]) == "--au") {
    try {
      checkAudioUnits(argv[1]);
      return 0;
    } catch (const std::exception &error) {
      std::cerr << error.what() << '\n';
      return 1;
    }
  }
#endif
  if (argc < 4) {
    std::cerr << "usage: pluginHost-process-tests <host> <plug-ins> <directory>\n";
    return 2;
  }
  try {
    const std::string host = argv[1];
    const fs::path plugins = pathFromUtf8(argv[2]);
    const fs::path root = pathFromUtf8(argv[3]);
    checkMissingModule(host, root);
    checkRoundTrip(host, plugins, root);
    checkParamsAndState(host, plugins);
    checkPresets(host, plugins);
    checkLargeState(host, plugins);
    checkPluginEdits(host, plugins);
    checkPrograms(host, plugins);
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
  return 0;
}
