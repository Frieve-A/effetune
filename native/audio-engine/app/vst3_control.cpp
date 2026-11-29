#include "vst3_control.h"
#include <iostream>
#include <stdexcept>

namespace effetune::audio {
namespace {
using Object = JsonValue::Object;

Vst3Kernels &kernels(DeviceHost &device, unsigned branch) {
  return branch ? device.vst3Parallel : device.vst3;
}

std::uint32_t field(const JsonValue &message, const char *name) {
  return message.GetUInt32(name).value_or(0);
}

std::map<std::string, std::string> modules(const JsonValue &message) {
  const auto *list = message.Find("modules");
  if (!list || !list->IsArray())
    throw std::runtime_error("invalid VST 3 module list");
  std::map<std::string, std::string> result;
  for (const auto &entry : list->AsArray()) {
    const auto cid = entry.GetString("cid");
    const auto path = entry.GetString("path");
    if (!cid || !path)
      throw std::runtime_error("invalid VST 3 module");
    result.emplace(std::string(*cid), std::string(*path));
  }
  return result;
}
} // namespace

bool isVst3Control(std::string_view type) noexcept {
  return type == "vst3Modules" || type == "vst3SetState" || type == "vst3FetchState" ||
         type == "vst3Reset" || type == "vst3SetParam" || type == "vst3GetParams" ||
         type == "vst3Editor" || type == "vst3Retry" || type == "vst3PresetImport" ||
         type == "vst3PresetExport";
}

void handleVst3Control(DeviceHost &device, const Frame &frame) {
  const auto &message = frame.message;
  const auto type = *message.GetString("type");
  if (type == "vst3Modules") {
    // The catalog is per engine, so both branches start hosts from the same modules.
    auto list = modules(message);
    device.vst3.setModules(list);
    device.vst3Parallel.setModules(std::move(list));
    return;
  }
  auto &target = kernels(device, field(message, "branch"));
  const auto id = field(message, "id");
  if (type == "vst3SetState") {
    target.setState(id, field(message, "rev"), frame.attachment);
  } else if (type == "vst3FetchState") {
    target.fetchState(id, field(message, "requestId"));
  } else if (type == "vst3Reset") {
    target.reset(id, field(message, "rev"));
  } else if (type == "vst3SetParam") {
    target.forward(id, {{"type", "setParam"},
                        {"pid", double(field(message, "pid"))},
                        {"value", message.GetNumber("value").value_or(0)},
                        {"end", message.GetBool("end").value_or(false)}});
  } else if (type == "vst3GetParams") {
    target.forward(id, {{"type", "getParams"}});
  } else if (type == "vst3Editor") {
    target.editor(id, message.GetBool("open").value_or(false),
                  message.GetBool("dark").value_or(true),
                  message.GetUInt32("background").value_or(0x171717),
                  message.GetString("owner").value_or(""));
  } else if (type == "vst3PresetImport" || type == "vst3PresetExport") {
    // Main-only requests (PROTOCOL 2.2); main waits for an answer even without a host.
    const bool import = type == "vst3PresetImport";
    const double requestId = message.GetNumber("requestId").value_or(0);
    if (!target.forward(
            id, {{"type", import ? "presetImport" : "presetExport"}, {"requestId", requestId}},
            import ? frame.attachment : std::vector<std::uint8_t>())) {
      Object reply{{"type", import ? "vst3PresetResult" : "vst3PresetData"},
                   {"id", double(id)},
                   {"requestId", requestId},
                   {"ok", false}};
      if (import)
        reply.emplace("reason", "notReady");
      writeFrame(std::cout, {FrameKind::Control, JsonValue(std::move(reply)), {}});
    }
  } else {
    target.retry(id);
  }
}

void notifyVst3(DeviceHost &device, unsigned branch) {
  kernels(device, branch).service([](Object message, std::vector<std::uint8_t> body) {
    writeFrame(std::cout, {FrameKind::Control, JsonValue(std::move(message)), std::move(body)});
  });
}
} // namespace effetune::audio
