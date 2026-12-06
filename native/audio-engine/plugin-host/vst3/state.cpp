#include "state.h"

#include "pluginterfaces/vst/ivstunits.h"
#include "public.sdk/source/common/memorystream.h"
#include "public.sdk/source/vst/utility/stringconvert.h"
#include "public.sdk/source/vst/vstpresetfile.h"

#include <cstdio>

namespace effetune::vst3state {
namespace {
using namespace Steinberg;
using namespace Steinberg::Vst;
using Object = JsonValue::Object;

// A list parameter with more steps than this is shown as a slider instead of a menu, and a
// program list keeps only this many names.
constexpr int32 kMaxListSteps = 1024;
// vst3Params must parse as one control message (openhome protocol.h limits). The reserve covers
// the message's other fields; parameters past the limits stay reachable through the editor.
constexpr std::size_t kReservedNodes = 64;
constexpr std::size_t kReservedBytes = 4096;

std::size_t countNodes(const JsonValue &value) {
  std::size_t nodes = 1;
  if (value.IsArray())
    for (const auto &item : value.AsArray())
      nodes += countNodes(item);
  else if (value.IsObject())
    for (const auto &[key, item] : value.AsObject())
      nodes += countNodes(item);
  return nodes;
}

FUID classId(const VST3::UID &cid) { return FUID::fromTUID(cid.data()); }
} // namespace

std::string paramText(IEditController &controller, ParamID pid, ParamValue value) {
  String128 text{};
  if (controller.getParamStringByValue(pid, value, text) != kResultOk)
    return {};
  return StringConvert::convert(text);
}

JsonValue::Array describeParams(IEditController &controller, const JsonValue &programs) {
  JsonValue::Array params;
  std::size_t nodes = kReservedNodes + countNodes(programs);
  std::size_t bytes = kReservedBytes + programs.Serialize().size();
  const int32 count = controller.getParameterCount();
  for (int32 i = 0; i < count; ++i) {
    ParameterInfo info{};
    // Only what the generic UI can show (plan 5, H-27). Plug-ins may expose thousands of
    // other parameters, such as MIDI controller proxies, that would not fit in one message.
    if (controller.getParameterInfo(i, info) != kResultOk ||
        !(info.flags & ParameterInfo::kIsProgramChange ||
          (info.flags & ParameterInfo::kCanAutomate && !(info.flags & ParameterInfo::kIsHidden))))
      continue;
    const ParamValue value = controller.getParamNormalized(info.id);
    Object param{{"pid", double(info.id)},
                 {"name", StringConvert::convert(info.title)},
                 {"units", StringConvert::convert(info.units)},
                 {"steps", double(info.stepCount)},
                 {"flags", double(info.flags)},
                 {"def", info.defaultNormalizedValue},
                 {"value", value},
                 {"text", paramText(controller, info.id, value)}};
    if ((info.flags & ParameterInfo::kIsList) && info.stepCount > 0 &&
        info.stepCount <= kMaxListSteps) {
      JsonValue::Array list;
      for (int32 step = 0; step <= info.stepCount; ++step)
        list.emplace_back(paramText(controller, info.id, double(step) / info.stepCount));
      param.emplace("list", std::move(list));
    }
    JsonValue entry(std::move(param));
    nodes += countNodes(entry);
    bytes += entry.Serialize().size() + 1;
    if (params.size() >= openhome::kMaxJsonContainerItems || nodes > openhome::kMaxJsonNodes ||
        bytes > openhome::kMaxProtocolLineBytes) {
      std::fprintf(stderr, "VST 3 parameter list cut at %zu of %d parameters\n", params.size(),
                   int(count));
      break;
    }
    params.emplace_back(std::move(entry));
  }
  return params;
}

JsonValue describePrograms(IEditController &controller) {
  FUnknownPtr<IUnitInfo> units(&controller);
  if (!units)
    return nullptr;
  ProgramListID listId = kNoProgramListId;
  for (int32 i = 0, count = units->getUnitCount(); i < count; ++i) {
    UnitInfo unit{};
    if (units->getUnitInfo(i, unit) == kResultOk && unit.id == kRootUnitId)
      listId = unit.programListId;
  }
  int32 programs = 0;
  for (int32 i = 0, count = units->getProgramListCount(); i < count; ++i) {
    ProgramListInfo list{};
    if (units->getProgramListInfo(i, list) == kResultOk && list.id == listId)
      programs = list.programCount;
  }
  const int32 paramCount = controller.getParameterCount();
  for (int32 i = 0; listId != kNoProgramListId && programs > 0 && i < paramCount; ++i) {
    ParameterInfo info{};
    if (controller.getParameterInfo(i, info) != kResultOk ||
        !(info.flags & ParameterInfo::kIsProgramChange) || info.unitId != kRootUnitId)
      continue;
    JsonValue::Array names;
    for (int32 program = 0; program < programs && program < kMaxListSteps; ++program) {
      String128 name{};
      units->getProgramName(listId, program, name);
      names.emplace_back(StringConvert::convert(name));
    }
    return Object{{"pid", double(info.id)}, {"names", std::move(names)}};
  }
  return nullptr;
}

std::vector<std::uint8_t> exportPreset(const VST3::UID &cid, IComponent &component,
                                       IEditController *controller) {
  MemoryStream stream;
  if (!PresetFile::savePreset(&stream, classId(cid), &component, controller))
    return {};
  const auto *data = reinterpret_cast<const std::uint8_t *>(stream.getData());
  return std::vector<std::uint8_t>(data, data + stream.getSize());
}

const char *importPreset(const std::vector<std::uint8_t> &bytes, const VST3::UID &cid,
                         IComponent &component, IEditController *controller) {
  std::vector<std::uint8_t> copy(bytes);
  MemoryStream stream(copy.data(), TSize(copy.size()));
  PresetFile file(&stream);
  if (!file.readChunkList())
    return "rejected";
  if (file.getClassID() != classId(cid))
    return "classMismatch";
  if (!file.restoreComponentState(&component))
    return "rejected";
  if (controller && (!file.restoreComponentState(controller) ||
                     (file.contains(kControllerState) && !file.restoreControllerState(controller))))
    return "rejected";
  return nullptr;
}
} // namespace effetune::vst3state
