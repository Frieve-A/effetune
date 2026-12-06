#pragma once
#include "host/pipeline.h"
#include "plugin_process.h"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace effetune::audio {
using PluginHostClock = std::chrono::steady_clock;
using openhome::JsonValue;

// State one VST 3 node shares between its proxy kernel and the control thread.
struct PluginHostNode {
  std::uint32_t id = 0;
  std::string cid;
  bool instrument = false;
  // The routed width the host starts with; 0 = the session width.
  std::uint32_t channelCount = 0;
  // Written by the proxy's prepare, which the engine runs on the control thread.
  PluginHostLaunch launch;
  std::unique_ptr<PluginHostProcess> process;

  // The audio thread exchanges blocks with the host only while ready is set. The
  // control thread clears it, aborts the wait and spins on inUse before it touches
  // the process.
  std::atomic<bool> ready{false};
  std::atomic<bool> inUse{false};
  // The plug-in's latency the pipeline compensates; the fallback is the dry signal
  // delayed by it.
  std::atomic<std::uint32_t> latency{0};
  std::atomic<std::uint32_t> channels{0};
  // A channel count the audio thread saw that differs from the configured one.
  std::atomic<std::uint32_t> observed{0};
  // Set after an automatic restart so that the next exchanged block fades in.
  std::atomic<bool> fadeIn{false};
  // MIDI events an instrument dropped because one block held more than the host takes.
  std::atomic<std::uint32_t> droppedEvents{0};
  // Set by the audio thread when its wait for an answer outlasted the stall limit.
  std::atomic<bool> stalled{false};

  // Control thread only.
  enum class Phase { Idle, Hello, Restoring, Ready, Failed, Stopped };
  Phase phase = Phase::Idle;
  std::string state;
  // Why the node last failed: the host's reason, or "missing" (no module for the class) and
  // "start" (the host process did not start) from the engine. A failed report carries it.
  std::string failure;
  std::uint32_t reportedLatency = 0;
  std::uint32_t reportedTail = 0;
  std::uint32_t hostLatency = 0;
  // getTailSamples of the plug-in, which the offline MIDI render uses for its tail.
  std::uint32_t hostTail = 0;
  bool recovering = false;
  bool reconfiguring = false;
  std::deque<PluginHostClock::time_point> crashes;
  std::uint64_t heartbeat = 0;
  PluginHostClock::time_point heartbeatSince{};
  std::deque<pluginframe::Message> inbox;
};

// True in the offline engine (H-22), which main starts with EFFETUNE_AUDIO_ENGINE_OFFLINE=1.
bool pluginHostOfflineEngine() noexcept;

struct PluginClass {
  std::string format;
  std::string path;
};

// Supplies the proxy kernel to one pipeline branch and supervises its plug-in hosts.
class PluginHostKernels final : public ExternalKernels {
public:
  using Emit = std::function<void(JsonValue::Object, std::vector<std::uint8_t>)>;

  // An offline engine starts its hosts in kOffline and never restarts them (H-22, H-23).
  explicit PluginHostKernels(unsigned branch, std::string host = defaultPluginHostPath(),
                             bool offline = pluginHostOfflineEngine())
      : branch_(branch), host_(std::move(host)), offline_(offline) {}
  const KernelDescriptor *find(const std::string &type) const noexcept override;
  // Starts a host for each new node whose class has a module (pluginHostModules).
  std::uint32_t create(Engine &engine, const PluginSettings &settings) override;
  // An instrument node's audio gate, which the node's kernel keeps alive.
  const std::atomic<bool> *instrumentReady(std::uint32_t id) const noexcept override;
  void setModules(std::map<std::string, PluginClass> modules);
  // Releases cached state only after a new topology has committed.
  void retainCopies(const JsonValue::Array &plugins);

  // Renderer requests (PROTOCOL 2.3).
  void setState(std::uint32_t id, std::uint32_t rev, std::vector<std::uint8_t> body);
  void fetchState(std::uint32_t id, std::uint32_t requestId);
  void reset(std::uint32_t id, std::uint32_t rev);
  // Forwards a control frame without engine-side state, such as setParam or getParams.
  // Returns false when the node has no ready host.
  bool forward(std::uint32_t id, JsonValue::Object message,
               const std::vector<std::uint8_t> &bytes = {});
  // Opens or closes the node's editor; opening lets the host take the foreground. The window
  // takes the theme's scheme and background (0xRRGGBB) and stays above the owner window that
  // main names in decimal, if any.
  void editor(std::uint32_t id, bool open, bool dark, std::uint32_t background,
              std::string_view owner);
  void retry(std::uint32_t id);

  // Starts, restores, restarts and stops the hosts, and reports to the renderer.
  void service(const Emit &emit);

private:
  struct Copy {
    std::uint32_t sentRev = 0;
    std::uint32_t appliedRev = 0;
    std::vector<std::uint8_t> body;
  };

  std::shared_ptr<PluginHostNode> node(std::uint32_t id) const;
  bool launch(PluginHostNode &node);
  void closeGate(PluginHostNode &node, bool keepProcess) noexcept;
  void becomeReady(PluginHostNode &node, std::uint32_t latency, const Emit &emit);
  void halt(PluginHostNode &node, PluginHostNode::Phase phase, const char *state, bool keepLatency,
            const Emit &emit);
  void crash(PluginHostNode &node, const Emit &emit);
  void receive(PluginHostNode &node, pluginframe::Message &message, const Emit &emit);
  void report(PluginHostNode &node, const char *state, const Emit &emit);
  void sendBody(PluginHostNode &node, const JsonValue *requestId, const std::string &reason,
                const Emit &emit);

  const unsigned branch_;
  std::string host_;
  const bool offline_;
  bool modulesKnown_ = false;
  std::map<std::string, PluginClass> modules_;
  std::map<std::uint32_t, std::weak_ptr<PluginHostNode>> nodes_;
  // The renderer owns node state (H-4); these copies restore a restarted host.
  std::map<std::uint32_t, Copy> copies_;
};
} // namespace effetune::audio
