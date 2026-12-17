#include "../true_stereo_convolution.h"
#include "SpeakerVirtualizerPluginParams.h"

namespace effetune::plugins::spatial {

using SpeakerVirtualizerKernel =
    TrueStereoConvolutionKernel<generated::SpeakerVirtualizerPluginParams>;
static_assert(sizeof(SpeakerVirtualizerKernel) <= 8192u);

} // namespace effetune::plugins::spatial

EFFETUNE_REGISTER_KERNEL(SpeakerVirtualizerPlugin,
                         effetune::plugins::spatial::SpeakerVirtualizerKernel)
