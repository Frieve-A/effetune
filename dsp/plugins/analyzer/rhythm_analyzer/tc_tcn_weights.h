#pragma once
#include "beat_calibration.generated.h"
#include "tc_tcn_weights.generated.h"

namespace effetune::plugins::analyzer::rhythm_a3::tc {
using beat_calibration::kConfidence;
using beat_calibration::kJoint;
using beat_calibration::kTemporal;
using tc_tcn_weights::kTcnConvB;
using tc_tcn_weights::kTcnConvW;
using tc_tcn_weights::kTcnInpB;
using tc_tcn_weights::kTcnInpW;
using tc_tcn_weights::kTcnMu;
using tc_tcn_weights::kTcnOutB;
using tc_tcn_weights::kTcnOutW;
using tc_tcn_weights::kTcnSd;
} // namespace effetune::plugins::analyzer::rhythm_a3::tc
