#include "plugin_control.h"
#include <iostream>
#include <stdexcept>

namespace effetune::audio {
namespace {
using Object = JsonValue::Object;

PluginHostKernels &kernels(DeviceHost &device, unsigned branch) {
  return branch ? device.pluginHostParallel : device.pluginHost;
}

std::uint32_t field(const JsonValue &message, const char *name) {
  return message.GetUInt32(name).value_or(0);
}

std::map<std::string, PluginClass> modules(const JsonValue &message) {
  const auto *list = message.Find("modules");
  if (!list || !list->IsArray())
    throw std::runtime_error("invalid plug-in module list");
  std::map<std::string, PluginClass> result;
  for (const auto &entry : list->AsArray()) {
    const auto cid = entry.GetString("cid");
    const auto path = entry.GetString("path");
    const auto format = entry.GetString("format");
    if (!cid || !format || (*format != "au" && (*format != "vst3" || !path)))
      throw std::runtime_error("invalid plug-in module");
    result.emplace(std::string(*cid),
                   PluginClass{std::string(*format), std::string(path.value_or(""))});
  }
  return result;
}
} // namespace

bool isPluginHostControl(std::string_view type) noexcept {
  return type == "pluginHostModules" || type == "pluginHostSetState" ||
         type == "pluginHostFetchState" || type == "pluginHostReset" ||
         type == "pluginHostSetParam" || type == "pluginHostGetParams" ||
         type == "pluginHostEditor" || type == "pluginHostRetry" ||
         type == "pluginHostPresetImport" || type == "pluginHostPresetExport";
}

void handlePluginHostControl(DeviceHost &device, const Frame &frame) {
  const auto &message = frame.message;
  const auto type = *message.GetString("type");
  if (type == "pluginHostModules") {
    // The catalog is per engine, so both branches start hosts from the same modules.
    auto list = modules(message);
    device.pluginHost.setModules(list);
    device.pluginHostParallel.setModules(std::move(list));
    return;
  }
  auto &target = kernels(device, field(message, "branch"));
  const auto id = field(message, "id");
  if (type == "pluginHostSetState") {
    target.setState(id, field(message, "rev"), frame.attachment);
  } else if (type == "pluginHostFetchState") {
    target.fetchState(id, field(message, "requestId"));
  } else if (type == "pluginHostReset") {
    target.reset(id, field(message, "rev"));
  } else if (type == "pluginHostSetParam") {
    target.forward(id, {{"type", "setParam"},
                        {"pid", double(field(message, "pid"))},
                        {"value", message.GetNumber("value").value_or(0)},
                        {"end", message.GetBool("end").value_or(false)}});
  } else if (type == "pluginHostGetParams") {
    target.forward(id, {{"type", "getParams"}});
  } else if (type == "pluginHostEditor") {
    target.editor(id, message.GetBool("open").value_or(false),
                  message.GetBool("dark").value_or(true),
                  message.GetUInt32("background").value_or(0x171717),
                  message.GetString("owner").value_or(""));
  } else if (type == "pluginHostPresetImport" || type == "pluginHostPresetExport") {
    // Main-only requests (PROTOCOL 2.2); main waits for an answer even without a host.
    const bool import = type == "pluginHostPresetImport";
    const double requestId = message.GetNumber("requestId").value_or(0);
    if (!target.forward(
            id, {{"type", import ? "presetImport" : "presetExport"}, {"requestId", requestId}},
            import ? frame.attachment : std::vector<std::uint8_t>())) {
      Object reply{{"type", import ? "pluginHostPresetResult" : "pluginHostPresetData"},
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

void notifyPluginHost(DeviceHost &device, unsigned branch) {
  kernels(device, branch).service([](Object message, std::vector<std::uint8_t> body) {
    writeFrame(std::cout, {FrameKind::Control, JsonValue(std::move(message)), std::move(body)});
  });
}
} // namespace effetune::audio
