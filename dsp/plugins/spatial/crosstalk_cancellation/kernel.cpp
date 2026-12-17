#include "../true_stereo_convolution.h"
#include "CrosstalkCancellationPluginParams.h"

namespace effetune::plugins::spatial {

using CrosstalkCancellationKernel =
    TrueStereoConvolutionKernel<generated::CrosstalkCancellationPluginParams>;
static_assert(sizeof(CrosstalkCancellationKernel) <= 8192u);

} // namespace effetune::plugins::spatial

EFFETUNE_REGISTER_KERNEL(CrosstalkCancellationPlugin,
                         effetune::plugins::spatial::CrosstalkCancellationKernel)
