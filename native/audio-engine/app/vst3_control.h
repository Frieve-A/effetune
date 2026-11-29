#pragma once
#include "device_host.h"
#include "frame.h"
namespace effetune::audio {
bool isVst3Control(std::string_view type) noexcept;
void handleVst3Control(DeviceHost &device, const Frame &frame);
// Supervises the branch's VST 3 hosts and sends their reports to the renderer.
void notifyVst3(DeviceHost &device, unsigned branch);
} // namespace effetune::audio
