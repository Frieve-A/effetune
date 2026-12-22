#pragma once
#include "drum_weights.generated.h"

namespace effetune::plugins::analyzer::drum {
using drum_weights::kDrumWeights;
inline constexpr unsigned kDrumOffsets[] = {0u,      144u,    160u,    4768u,   4800u,   18624u,
                                            18672u,  143088u, 283056u, 283704u, 284352u, 424320u,
                                            564288u, 564936u, 565584u, 565800u, 565801u, 566017u,
                                            566018u, 566234u, 566235u, 566451u, 566452u, 566668u};
} // namespace effetune::plugins::analyzer::drum
