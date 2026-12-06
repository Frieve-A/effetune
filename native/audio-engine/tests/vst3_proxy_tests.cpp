#include "app/frame.h"
#include "app/plugin_proxy.h"
#include "engine.h"
#include "host/pipeline.h"
#include "host/session.h"

#include <algorithm>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using namespace effetune::audio;

namespace {
void require(bool ok, const char *message) {
  if (!ok)
    throw std::runtime_error(message);
}

// channelSpec: -2 all channels, -1 the default pair, 0..15 one channel.
std::vector<std::uint8_t> descriptor(std::uint32_t id, std::int8_t channelSpec = -2) {
  std::vector<std::uint8_t> bytes(20);
  bytes[0] = 1;
  bytes[4] = 1;
  std::memcpy(bytes.data() + 8, &id, sizeof(id));
  bytes[12] = bytes[16] = 1;
  bytes[15] = std::uint8_t(channelSpec);
  return bytes;
}

PluginSettings node(const char *cid, bool instrument) {
  PluginSettings settings;
  settings.id = 1;
  settings.type = "Vst3Plugin";
  settings.layoutHash = 0x56535433;
  settings.cid = cid;
  settings.instrument = instrument;
  return settings;
}

bool renders(Session &session, float input, float expected) {
  std::vector<float> signal(256, input);
  return session.render(signal, 128) &&
         std::all_of(signal.begin(), signal.end(), [&](float v) { return v == expected; });
}

// Until a host answers, the proxy passes an effect's input and keeps an instrument
// silent; the class ID is part of the node identity.
void checkLoadingProxy() {
  Session session;
  PluginHostKernels kernels(0);
  session.setExternalKernels(&kernels);
  require(session.open({48000, 0, 2, 128}), "open session");
  auto &pipeline = *session.pipeline();
  auto effect = node("0123456789ABCDEF0123456789ABCDEF", false);
  require(pipeline.configure({effect}, descriptor(1)), "configure effect proxy");
  require(renders(session, .25f, .25f), "loading effect passes the input");
  const auto first = pipeline.instance(1);
  require(pipeline.configure({effect}, descriptor(1)) && pipeline.instance(1) == first,
          "same class keeps the kernel");
  effect.cid = "FEDCBA9876543210FEDCBA9876543210";
  require(pipeline.configure({effect}, descriptor(1)) && pipeline.instance(1) != first,
          "another class replaces the kernel");
  require(pipeline.configure({node("00000000000000000000000000000001", true)}, descriptor(1)),
          "configure instrument proxy");
  require(renders(session, .25f, .25f), "loading instrument passes the input");
  auto wrong = effect;
  wrong.layoutHash = 0;
  require(!pipeline.configure({wrong}, descriptor(1)), "proxy layout hash is checked");
  wrong = effect;
  wrong.params = {0.f};
  require(!pipeline.configure({wrong}, descriptor(1)), "proxy takes no parameters");
}

// Without installed kernels the type is unknown, as on Android.
void checkWithoutExternalKernels() {
  Session session;
  require(session.open({48000, 0, 2, 128}), "open session");
  require(!session.pipeline()->configure({node("0123456789ABCDEF0123456789ABCDEF", false)},
                                         descriptor(1)),
          "proxy needs installed kernels");
}

// State bodies and preset files larger than one wire frame cross the engine's pipe in
// attachmentPart frames and arrive whole (PROTOCOL 4.3).
void checkLargeStateFrames() {
  for (const char *type : {"pluginHostSetState", "pluginHostStateBody", "pluginHostPresetImport",
                           "pluginHostPresetData"}) {
    Frame frame{FrameKind::Control, JsonValue::Object{{"type", type}, {"id", 1.}}, {}};
    frame.attachment.resize(9u * 1024u * 1024u + 1);
    for (std::size_t i = 0; i < frame.attachment.size(); ++i)
      frame.attachment[i] = std::uint8_t(i * 31);
    std::stringstream wire;
    writeFrame(wire, frame);
    require(wire.str().find("attachmentPart") != std::string::npos, "large body is split");
    Frame read;
    require(readFrame(wire, read) && read.message.GetString("type") == type &&
                read.attachment == frame.attachment,
            "split body is reassembled");
  }
}
constexpr const char *kGain = "EFFE7E01000000000000000000000001";
constexpr const char *kFault = "EFFE7E04000000000000000000000001";

// Passes the proxy kernels through and keeps the engine they create instances on, so that a
// test addresses an instrument as the MIDI scheduler does.
struct EngineCapture final : ExternalKernels {
  explicit EngineCapture(PluginHostKernels &kernels) : kernels(kernels) {}
  const effetune::KernelDescriptor *find(const std::string &type) const noexcept override {
    return kernels.find(type);
  }
  std::uint32_t create(effetune::Engine &created, const PluginSettings &settings) override {
    engine = &created;
    return kernels.create(created, settings);
  }
  const std::atomic<bool> *instrumentReady(std::uint32_t id) const noexcept override {
    return kernels.instrumentReady(id);
  }
  PluginHostKernels &kernels;
  effetune::Engine *engine = nullptr;
};

// A 4 ch session with one proxy node; the node's states in the order reported.
struct HostedNode {
  Session session;
  PluginHostKernels kernels;
  EngineCapture capture{kernels};
  std::vector<std::string> states;
  std::vector<JsonValue> messages;

  HostedNode(const std::string &host, const std::filesystem::path &plugins, const char *name,
             const char *cid, std::int8_t channelSpec, std::uint32_t channelCount,
             bool instrument = false)
      : kernels(0, host) {
    session.setExternalKernels(&capture);
    require(session.open({48000, 0, 4, 128}), "open 4 ch session");
    const auto module = (plugins / name).u8string();
    kernels.setModules({{cid, {"vst3", std::string(module.begin(), module.end())}}});
    auto settings = node(cid, instrument);
    settings.channelCount = channelCount;
    require(session.pipeline()->configure({settings}, descriptor(1, channelSpec)),
            "configure hosted proxy");
  }

  // Services the host for the time given while rendering, as the engine does.
  void run(std::chrono::milliseconds time) {
    const auto until = std::chrono::steady_clock::now() + time;
    std::vector<float> block(4 * 128);
    while (std::chrono::steady_clock::now() < until) {
      kernels.service([&](JsonValue::Object message, std::vector<std::uint8_t>) {
        JsonValue json(std::move(message));
        const auto state = json.GetString("state");
        if (state && (states.empty() || states.back() != *state))
          states.emplace_back(*state);
        messages.emplace_back(std::move(json));
      });
      session.render(block, 128);
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
  }
  bool saw(const char *state) const {
    return std::find(states.begin(), states.end(), state) != states.end();
  }
};

// H-24: the host starts with the width the node's channel selection routes to it, so
// a plug-in that takes only stereo starts in a 4 ch session without a passing
// "channels" state. Only All gives the whole session width, which it then rejects for
// as long as the session lasts. A single channel processes that channel alone.
void checkChannelSelection(const std::string &host, const std::filesystem::path &plugins) {
  {
    HostedNode stereo(host, plugins, "effetune-test-fault.vst3", kFault, -1, 2);
    stereo.run(std::chrono::milliseconds(3000));
    require(stereo.saw("ready") && !stereo.saw("channels"),
            "the default pair starts the host with 2 channels");
  }
  {
    HostedNode all(host, plugins, "effetune-test-fault.vst3", kFault, -2, 4);
    all.run(std::chrono::milliseconds(3000));
    require(all.states.back() == "channels" && !all.saw("ready"),
            "a rejected session width stays reported");
  }
  HostedNode left(host, plugins, "effetune-test-gain.vst3", kGain, 0, 1);
  left.run(std::chrono::milliseconds(3000));
  require(left.saw("ready") && !left.saw("channels"), "one channel starts the host with 1");
  std::vector<float> block(4 * 128, .5f);
  require(left.session.render(block, 128), "render the hosted channel");
  for (std::uint32_t channel = 0; channel < 4; ++channel)
    require(std::all_of(block.begin() + channel * 128, block.begin() + (channel + 1) * 128,
                        [&](float v) { return v == (channel == 0 ? .25f : .5f); }),
            "only the selected channel is processed");
}

constexpr const char *kInstrument = "EFFE7E03000000000000000000000001";

// The test instrument's right-channel observation (plugin-host/tests/instrument.cpp).
enum Observation { kTempo, kPpq, kPlaying, kVolume, kProgram, kVoices, kBend };

et_midi_event midi(std::uint32_t offset, std::uint32_t status, std::uint32_t data1,
                   std::uint32_t data2 = 0) {
  return {offset, status | data1 << 8 | data2 << 16, 0, 0, 0, 0};
}

bool near(float value, double expected) {
  const double error = value - expected;
  return (error < 0 ? -error : error) < 1e-6;
}

// An instrument node on the default pair of a 4 ch session, addressed through the engine's
// MIDI entry points as the scheduler addresses it.
struct HostedInstrument : HostedNode {
  std::uint32_t instance = 0;
  std::vector<float> out = std::vector<float>(4 * 128);

  HostedInstrument(const std::string &host, const std::filesystem::path &plugins)
      : HostedNode(host, plugins, "effetune-test-instrument.vst3", kInstrument, -1, 2, true) {
    run(std::chrono::milliseconds(3000));
    require(saw("ready") && capture.engine, "the instrument host is ready");
    instance = session.pipeline()->instance(1);
  }
  effetune::Engine &engine() { return *capture.engine; }
  bool send(std::vector<et_midi_event> events, std::uint32_t generation, std::uint32_t flags) {
    return engine().setInstanceMidiEvents(instance, events.data(), std::uint32_t(events.size()),
                                          generation, flags) == ET_OK;
  }
  // One silent input block; the output stays in out.
  void block() {
    std::fill(out.begin(), out.end(), 0.f);
    require(session.render(out, 128), "render the instrument");
  }
  float left(std::uint32_t frame) const { return out[frame]; }
  float right(std::uint32_t frame) const { return out[128 + frame]; }
  bool voices() { return engine().instanceMidiState(instance) & ET_MIDI_STATE_VOICES; }
  bool silent() const {
    return std::all_of(out.begin(), out.end(), [](float v) { return v == 0.f; });
  }
  // Renders until the voices end. While the output is audible the instrument reports voices.
  void drain() {
    for (int i = 0; i < 20 && (voices() || !silent()); ++i) {
      block();
      float peak = 0.f;
      for (const float v : out)
        peak = v > peak ? v : -v > peak ? -v : peak;
      require(peak <= 1e-5f || voices(), "VOICES lasts while the output is audible");
    }
    require(!voices() && silent(), "VOICES drops once the output is silent");
  }
  // The decaying release of a note at the level given that started before this block.
  bool releasing(float level) const {
    return left(0) == level && left(127) > 0.f && left(127) < level * .1f;
  }
};

// Plan 2.2 and 2.3 on the null engine: event frames, transport, the MIDI flags, the channel
// mix, the gain and the voice state reach a hosted instrument and its output (ruling 17).
void checkInstrumentMidi(const std::string &host, const std::filesystem::path &plugins) {
  HostedInstrument node(host, plugins);
  const float loud = 100.f / 127.f, soft = 50.f / 127.f;
  require(node.send({}, 1, ET_MIDI_RESET), "start generation 1");
  node.block();
  require(node.silent() && !node.voices(), "the instrument starts silent");

  require(node.send({midi(37, 0x90, 60, 100)}, 1, 0), "send a note");
  node.block();
  require(node.left(36) == 0.f && node.left(37) == loud && node.left(127) == loud,
          "the note starts at its frame");
  require(node.right(kTempo) == -1.f && node.right(kPlaying) == 0.f,
          "without a tempo map there is no tempo");
  require(node.voices(), "a held note is a voice");

  require(node.engine().setInstanceMidiGain(node.instance, .5f) == ET_OK, "set the gain");
  node.block();
  require(node.left(0) == loud * .5f, "the gain scales the instrument");
  require(node.engine().setInstanceMidiGain(node.instance, 1.f) == ET_OK, "restore the gain");

  require(node.send({midi(0, 0xb0, 7, 64), midi(0, 0xe0, 0, 64)}, 1, 0), "send CC 7 and bend");
  node.block();
  require(near(node.right(kVolume), 64. / 127.) && near(node.right(kBend), 8192. / 16383.),
          "mapped controllers become parameter changes");

  const et_midi_transport_point point{0, 0, 0, 120, 4, 4};
  require(node.engine().setInstanceMidiTransportMap(node.instance, &point, 1) == ET_OK &&
              node.engine().setInstanceMidiTransport(node.instance, 0, 0, 1, 60,
                                                     ET_MIDI_TRANSPORT_ENABLED |
                                                         ET_MIDI_TRANSPORT_PLAYING) == ET_OK &&
              node.engine().setInstanceMidiClock(node.instance, 48000, 1, ET_MIDI_CLOCK_RUNNING) ==
                  ET_OK,
          "set the transport");
  node.block();
  require(near(node.right(kTempo), .12) && near(node.right(kPpq), 2.) &&
              node.right(kPlaying) == 1.f,
          "the clock gives tempo and PPQ");
  node.block();
  require(near(node.right(kPpq), 2. * 48128. / 48000.), "PPQ advances with the clock");

  // Muting releases the channel's notes; notes pressed while muted stay silent, and both
  // sound again when the channel is unmuted.
  require(node.engine().setInstanceMidiChannelMix(node.instance, 0, ET_MIDI_CHANNEL_MUTE) == ET_OK,
          "mute channel 1");
  node.block();
  require(node.releasing(loud), "muting releases the notes");
  node.drain();
  require(node.send({midi(0, 0x90, 62, 50)}, 1, 0), "press a muted note");
  node.block();
  require(node.silent(), "a muted channel stays silent");
  require(node.engine().setInstanceMidiChannelMix(node.instance, 0, ET_MIDI_CHANNEL_UNMUTE) ==
              ET_OK,
          "unmute channel 1");
  node.block();
  require(node.left(0) == loud + soft, "unmuting sounds the pressed notes again");
  require(node.engine().setInstanceMidiChannelMix(node.instance, 1, ET_MIDI_CHANNEL_SOLO) == ET_OK,
          "solo channel 2");
  node.block();
  require(node.left(0) == loud + soft && node.left(127) < loud * .1f,
          "a solo releases the other channels");
  node.drain();
  require(node.engine().setInstanceMidiChannelMix(node.instance, 1, ET_MIDI_CHANNEL_UNSOLO) ==
                  ET_OK &&
              node.send({midi(0, 0x80, 60), midi(0, 0x80, 62)}, 1, 0),
          "unsolo and release");
  node.block();
  node.drain();

  // STATE_ONLY sounds nothing but applies the controllers and the program.
  require(node.send({midi(0, 0xb0, 7, 20), midi(0, 0xc0, 1), midi(0, 0x90, 64, 90)}, 1,
                    ET_MIDI_STATE_ONLY),
          "send state only");
  node.block();
  require(node.silent() && !node.voices(), "state only sounds no note");
  require(node.send({midi(0, 0x90, 60, 100)}, 1, 0), "send a note after the state");
  node.block();
  require(near(node.right(kVolume), 20. / 127.) && near(node.right(kProgram), .1),
          "state only applies CC and program");

  // PAUSE and RESET|PRESERVE_RELEASE release the notes and keep their tails.
  require(node.send({}, 1, ET_MIDI_PAUSE), "pause");
  node.block();
  require(node.releasing(loud), "pause sends note-offs");
  node.drain();
  require(node.send({midi(0, 0x90, 60, 100)}, 1, 0), "send a note before a reset");
  node.block();
  require(node.send({}, 2, ET_MIDI_RESET | ET_MIDI_PRESERVE_RELEASE), "reset keeping releases");
  node.block();
  require(node.releasing(loud), "a preserving reset keeps the tail");
  node.drain();

  // A seek is a RESET and the controllers of the new position: the sound stops at once.
  require(node.send({midi(0, 0x90, 60, 100)}, 2, 0), "send a note before a seek");
  node.block();
  require(node.send({}, 3, ET_MIDI_RESET) &&
              node.send({midi(0, 0xb0, 7, 40)}, 3, ET_MIDI_HYDRATE_CHANNEL_STATE),
          "seek");
  node.block();
  require(node.silent() && !node.voices(), "a reset stops the sound");
  require(node.send({midi(0, 0x90, 60, 100)}, 3, 0), "send a note after the seek");
  node.block();
  require(near(node.right(kVolume), 40. / 127.) && node.left(0) == loud,
          "the controllers follow the new position");

  // Ruling 17: the controller follows MIDI-mapped changes, which the host's main loop applies
  // on its next turn.
  node.run(std::chrono::milliseconds(500));
  node.messages.clear();
  require(node.kernels.forward(1, {{"type", "getParams"}}), "ask for the parameters");
  node.run(std::chrono::milliseconds(1000));
  bool followed = false;
  for (const auto &message : node.messages)
    if (const JsonValue *params = message.Find("params");
        params && message.GetString("type") == std::string("pluginHostParams"))
      for (const auto &param : params->AsArray())
        if (param.GetNumber("pid") == 10.)
          followed = near(float(param.GetNumber("value").value_or(0)), 40. / 127.);
  require(followed, "the controller follows mapped changes");

  // A GM system reset releases the notes, keeping their tails, and restores the defaults.
  const et_midi_event reset{0, 0, ET_MIDI_SYSTEM_GM, ET_MIDI_SYSTEM_RESET, 0, 0};
  require(node.send({reset}, 3, 0), "send a system reset");
  node.block();
  require(node.releasing(loud), "a system reset sends note-offs");
  node.drain();
  require(node.send({midi(0, 0x90, 60, 100)}, 3, 0), "send a note after the system reset");
  node.block();
  require(near(node.right(kVolume), 100. / 127.), "a system reset restores the controllers");
}
} // namespace

// Arguments, when the host is built: the host executable and the test plug-in folder.
int main(int argc, char **argv) {
  try {
    checkLoadingProxy();
    checkWithoutExternalKernels();
    checkLargeStateFrames();
    if (argc >= 3) {
      const std::string plugins = argv[2];
      const std::filesystem::path folder(std::u8string(plugins.begin(), plugins.end()));
      checkChannelSelection(argv[1], folder);
      checkInstrumentMidi(argv[1], folder);
    }
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
