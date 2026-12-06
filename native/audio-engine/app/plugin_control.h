#pragma once
#include "device_host.h"
#include "frame.h"
namespace effetune::audio {
bool isPluginHostControl(std::string_view type) noexcept;
void handlePluginHostControl(DeviceHost &device, const Frame &frame);
// Supervises the branch's VST 3 hosts and sends their reports to the renderer.
void notifyPluginHost(DeviceHost &device, unsigned branch);
} // namespace effetune::audio
