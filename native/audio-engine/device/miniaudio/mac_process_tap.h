#pragma once

#include "device/device.h"

namespace effetune::audio {
std::unique_ptr<ProcessTap> makeMacProcessTap(DeviceCallbacks callbacks);
}
