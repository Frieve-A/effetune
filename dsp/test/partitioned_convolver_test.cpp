#include "allocation_guard.h"
#include "effetune/dsp/partitioned_convolver.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

namespace {

using effetune::dsp::ConvolutionPath;
using effetune::dsp::ConvolverConfig;
using effetune::dsp::ConvolverPreparationState;
using effetune::dsp::ConvolverScheduleTrace;
using effetune::dsp::PartitionedConvolver;

int failures = 0;

void check(bool condition, const char *expression, int line) {
  if (condition)
    return;
  std::fprintf(stderr, "partitioned convolver check failed at line %d: %s\n", line, expression);
  ++failures;
}

#define CONVOLVER_CHECK(expression) check(static_cast<bool>(expression), #expression, __LINE__)

ConvolverConfig makeConfig(std::uint32_t irFrames, std::uint32_t sliceOffset = 0u) {
  ConvolverConfig config;
  config.latencySamples = 128u;
  config.sliceOffset = sliceOffset;
  config.inputs = 2u;
  config.outputs = 2u;
  config.irChannels = 2u;
  config.irFrames = irFrames;
  config.pathCount = 2u;
  config.paths[0u] = {0u, 0u, 0u};
  config.paths[1u] = {1u, 1u, 1u};
  return config;
}

std::vector<float> makeSparseIr(std::uint32_t frames, std::uint32_t channels = 2u) {
  constexpr std::uint32_t taps[] = {0u,    43u,   127u,   128u,   511u,   1023u,  2047u, 4095u,
                                    8191u, 8192u, 16383u, 19999u, 32767u, 65535u, 69999u};
  std::vector<float> ir(static_cast<std::size_t>(channels) * frames, 0.0F);
  for (std::uint32_t channel = 0u; channel < channels; ++channel) {
    for (std::size_t index = 0u; index < std::size(taps); ++index) {
      if (taps[index] >= frames)
        continue;
      const float magnitude = 0.7F / static_cast<float>(index + 1u);
      ir[static_cast<std::size_t>(channel) * frames + taps[index]] =
          ((index + channel) & 1u) == 0u ? magnitude : -magnitude;
    }
  }
  return ir;
}

std::vector<float> makeSparseInput(std::uint32_t frames) {
  constexpr std::uint32_t impulses[] = {0u, 127u, 4097u, 16391u, 25003u};
  std::vector<float> input(2u * frames, 0.0F);
  for (std::uint32_t channel = 0u; channel < 2u; ++channel) {
    for (std::size_t index = 0u; index < std::size(impulses); ++index) {
      const std::uint32_t frame = impulses[index] + channel * 11u;
      if (frame < frames) {
        const float magnitude = 0.6F / static_cast<float>(index + 1u);
        input[static_cast<std::size_t>(channel) * frames + frame] =
            ((index + channel) & 1u) == 0u ? magnitude : -magnitude;
      }
    }
  }
  return input;
}

std::vector<float> directReference(const ConvolverConfig &config, const std::vector<float> &ir,
                                   const std::vector<float> &input, std::uint32_t frames) {
  std::vector<double> reference(static_cast<std::size_t>(config.outputs) * frames, 0.0);
  for (std::uint32_t pathIndex = 0u; pathIndex < config.pathCount; ++pathIndex) {
    const ConvolutionPath &path = config.paths[pathIndex];
    for (std::uint32_t inputFrame = 0u; inputFrame < frames; ++inputFrame) {
      const float sample = input[static_cast<std::size_t>(path.input) * frames + inputFrame];
      if (sample == 0.0F)
        continue;
      for (std::uint32_t tap = 0u; tap < config.irFrames; ++tap) {
        const std::uint64_t outputFrame =
            static_cast<std::uint64_t>(inputFrame) + tap + config.latencySamples;
        if (outputFrame >= frames)
          break;
        reference[static_cast<std::size_t>(path.output) * frames + outputFrame] +=
            static_cast<double>(sample) *
            ir[static_cast<std::size_t>(path.irChannel) * config.irFrames + tap];
      }
    }
  }
  std::vector<float> output(reference.size(), 0.0F);
  for (std::size_t index = 0u; index < output.size(); ++index)
    output[index] = static_cast<float>(reference[index]);
  return output;
}

std::vector<float> renderWithPattern(PartitionedConvolver &convolver,
                                     const std::vector<float> &input, std::uint32_t frames,
                                     const std::uint32_t *blockPattern,
                                     std::size_t blockPatternSize, std::uint32_t inputChannels = 2u,
                                     std::uint32_t processingChannels = 2u) {
  constexpr std::uint32_t maximumBlock = 511u;
  std::vector<float> output(static_cast<std::size_t>(processingChannels) * frames, 0.0F);
  std::vector<float> block(static_cast<std::size_t>(processingChannels) * maximumBlock, 0.0F);
  std::size_t patternIndex = 0u;
  for (std::uint32_t offset = 0u; offset < frames; ++patternIndex) {
    const std::uint32_t requested = blockPattern[patternIndex % blockPatternSize];
    const std::uint32_t count = frames - offset < requested ? frames - offset : requested;
    std::fill(block.begin(), block.end(), 0.0F);
    for (std::uint32_t channel = 0u; channel < inputChannels; ++channel) {
      std::copy_n(input.data() + static_cast<std::size_t>(channel) * frames + offset, count,
                  block.data() + static_cast<std::size_t>(channel) * count);
    }
    {
      effetune::allocation_guard::Scope guard;
      convolver.process(block.data(), processingChannels, count);
    }
    for (std::uint32_t channel = 0u; channel < processingChannels; ++channel) {
      std::copy_n(block.data() + static_cast<std::size_t>(channel) * count, count,
                  output.data() + static_cast<std::size_t>(channel) * frames + offset);
    }
    offset += count;
  }
  return output;
}

std::vector<float> render(PartitionedConvolver &convolver, const std::vector<float> &input,
                          std::uint32_t frames) {
  constexpr std::uint32_t blockPattern[] = {1u, 63u, 128u, 511u, 17u, 255u};
  return renderWithPattern(convolver, input, frames, blockPattern, std::size(blockPattern));
}

void prepareToActive(PartitionedConvolver &convolver, std::uint32_t budget,
                     std::uint32_t channels = 2u) {
  std::uint32_t slices = 0u;
  while (convolver.state() == ConvolverPreparationState::preparing && slices < 100000u) {
    effetune::allocation_guard::Scope guard;
    convolver.prepareSlice(budget);
    ++slices;
  }
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::warming);
  std::vector<float> silence(static_cast<std::size_t>(channels) * 128u, 0.0F);
  std::uint32_t warmingBlocks = 0u;
  while (convolver.state() == ConvolverPreparationState::warming && warmingBlocks < 100u) {
    effetune::allocation_guard::Scope guard;
    convolver.process(silence.data(), channels, 128u);
    ++warmingBlocks;
  }
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(slices < 100000u);
  CONVOLVER_CHECK(warmingBlocks > 0u && warmingBlocks < 100u);
}

void checkScheduleTrace(const ConvolverScheduleTrace &trace) {
  CONVOLVER_CHECK(trace.cycleSlots > 0u);
  CONVOLVER_CHECK(trace.cycleSlots <= ConvolverScheduleTrace::kMaximumSlots);
  CONVOLVER_CHECK(trace.callbackCount ==
                  (trace.cycleSlots + ConvolverScheduleTrace::kSlotsPerCallback - 1u) /
                      ConvolverScheduleTrace::kSlotsPerCallback);
  CONVOLVER_CHECK(trace.immediateSlotViolationCount == 0u);
  CONVOLVER_CHECK(trace.jobOrderViolationCount == 0u);
  CONVOLVER_CHECK(trace.deadlineViolationCount == 0u);
  CONVOLVER_CHECK(trace.deadlineRecoveryCount == 0u);
  for (std::uint32_t slot = 0u; slot < trace.cycleSlots; ++slot)
    CONVOLVER_CHECK(trace.slotWeights[slot] <= trace.slotWeightLimit);
}

bool scheduleTracesDiffer(const ConvolverScheduleTrace &first,
                          const ConvolverScheduleTrace &second) {
  if (first.cycleSlots != second.cycleSlots)
    return true;
  for (std::uint32_t slot = 0u; slot < first.cycleSlots; ++slot) {
    if (first.slotWeights[slot] != second.slotWeights[slot] ||
        first.slotActionCounts[slot] != second.slotActionCounts[slot]) {
      return true;
    }
  }
  return false;
}

std::uint64_t maximumCombinedCallbackWeight(const ConvolverScheduleTrace &first,
                                            const ConvolverScheduleTrace &second) {
  const std::uint32_t callbacks =
      first.callbackCount < second.callbackCount ? first.callbackCount : second.callbackCount;
  std::uint64_t maximum = 0u;
  for (std::uint32_t callback = 0u; callback < callbacks; ++callback) {
    const std::uint64_t combined =
        first.callbackWeights[callback] + second.callbackWeights[callback];
    maximum = combined > maximum ? combined : maximum;
  }
  return maximum;
}

void testScheduleRephasingDistributesTwoInstanceCallbackWork() {
  struct LadderCase {
    std::uint32_t irFrames;
    std::uint32_t cycleSlots;
  };
  constexpr LadderCase ladderCases[] = {{8192u, 32u},   {8193u, 64u},    {65535u, 64u},
                                        {65536u, 128u}, {131071u, 128u}, {131072u, 256u}};
  for (const LadderCase &ladderCase : ladderCases) {
    PartitionedConvolver convolver;
    CONVOLVER_CHECK(convolver.reserve(makeConfig(ladderCase.irFrames)));
    const ConvolverScheduleTrace trace = convolver.scheduleTraceForTesting();
    checkScheduleTrace(trace);
    CONVOLVER_CHECK(trace.cycleSlots == ladderCase.cycleSlots);
  }

  ConvolverConfig multichannelConfig;
  multichannelConfig.latencySamples = 128u;
  multichannelConfig.inputs = 2u;
  multichannelConfig.outputs = 8u;
  multichannelConfig.irChannels = 4u;
  multichannelConfig.irFrames = 131072u;
  multichannelConfig.pathCount = 8u;
  for (std::uint32_t output = 0u; output < multichannelConfig.outputs; ++output)
    multichannelConfig.paths[output] = {output & 1u, output, output >> 1u};
  PartitionedConvolver multichannel;
  CONVOLVER_CHECK(multichannel.reserve(multichannelConfig));
  const ConvolverScheduleTrace multichannelTrace = multichannel.scheduleTraceForTesting();
  checkScheduleTrace(multichannelTrace);
  CONVOLVER_CHECK(multichannelTrace.cycleSlots == 128u);

  ConvolverConfig singleStageConfig;
  singleStageConfig.latencySamples = 1024u;
  singleStageConfig.inputs = 1u;
  singleStageConfig.outputs = 1u;
  singleStageConfig.irChannels = 1u;
  singleStageConfig.irFrames = 5000u;
  singleStageConfig.pathCount = 1u;
  singleStageConfig.paths[0u] = {0u, 0u, 0u};
  ConvolverConfig singleStageStaggeredConfig = singleStageConfig;
  singleStageStaggeredConfig.sliceOffset = 1u;
  PartitionedConvolver singleStageInPhase;
  PartitionedConvolver singleStageStaggered;
  CONVOLVER_CHECK(singleStageInPhase.reserve(singleStageConfig));
  CONVOLVER_CHECK(singleStageStaggered.reserve(singleStageStaggeredConfig));
  const ConvolverScheduleTrace singleStageInPhaseTrace =
      singleStageInPhase.scheduleTraceForTesting();
  const ConvolverScheduleTrace singleStageStaggeredTrace =
      singleStageStaggered.scheduleTraceForTesting();
  checkScheduleTrace(singleStageInPhaseTrace);
  checkScheduleTrace(singleStageStaggeredTrace);
  CONVOLVER_CHECK(scheduleTracesDiffer(singleStageInPhaseTrace, singleStageStaggeredTrace));

  constexpr std::uint32_t irFrames = 262144u;
  ConvolverConfig inPhaseConfig = makeConfig(irFrames, 0u);
  ConvolverConfig staggeredConfig = makeConfig(irFrames, 1u);
  PartitionedConvolver inPhase;
  PartitionedConvolver staggered;
  CONVOLVER_CHECK(inPhase.reserve(inPhaseConfig));
  CONVOLVER_CHECK(staggered.reserve(staggeredConfig));
  const ConvolverScheduleTrace inPhaseTrace = inPhase.scheduleTraceForTesting();
  const ConvolverScheduleTrace staggeredTrace = staggered.scheduleTraceForTesting();
  checkScheduleTrace(inPhaseTrace);
  checkScheduleTrace(staggeredTrace);
  CONVOLVER_CHECK(inPhaseTrace.cycleSlots == 256u);
  CONVOLVER_CHECK(staggeredTrace.cycleSlots == 256u);
  CONVOLVER_CHECK(scheduleTracesDiffer(inPhaseTrace, staggeredTrace));
  const std::uint64_t staggeredMaximum =
      maximumCombinedCallbackWeight(inPhaseTrace, staggeredTrace);
  const std::uint64_t inPhaseMaximum = maximumCombinedCallbackWeight(inPhaseTrace, inPhaseTrace);
  CONVOLVER_CHECK(staggeredMaximum < inPhaseMaximum);
  std::printf("partitioned convolver: callback work rephased %llu < %llu\n",
              static_cast<unsigned long long>(staggeredMaximum),
              static_cast<unsigned long long>(inPhaseMaximum));
}

void testIncrementalPreparationAndAllocationGuard() {
  constexpr std::uint32_t irFrames = 70000u;
  const ConvolverConfig config = makeConfig(irFrames);
  const std::vector<float> ir = makeSparseIr(irFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::reserved);
  CONVOLVER_CHECK(convolver.memoryBytes() > ir.size() * sizeof(float));

  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  {
    effetune::allocation_guard::Scope guard;
    CONVOLVER_CHECK(convolver.commit(ir.data(), 2u, irFrames));
  }
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::preparing);
  CONVOLVER_CHECK(convolver.prepareSlice(0u) == ConvolverPreparationState::preparing);

  std::vector<float> block(2u * 128u, 0.25F);
  {
    effetune::allocation_guard::Scope guard;
    convolver.process(block.data(), 2u, 128u);
  }
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::preparing);
  CONVOLVER_CHECK(
      std::all_of(block.begin(), block.end(), [](float sample) { return sample == 0.0F; }));

  std::uint32_t processCalls = 1u;
  bool sawWarming = false;
  while (convolver.state() != ConvolverPreparationState::active && processCalls < 1000u) {
    std::fill(block.begin(), block.end(), 0.25F);
    const ConvolverPreparationState stateBefore = convolver.state();
    {
      effetune::allocation_guard::Scope guard;
      convolver.process(block.data(), 2u, 128u);
    }
    sawWarming = sawWarming || convolver.state() == ConvolverPreparationState::warming;
    if (stateBefore == ConvolverPreparationState::preparing) {
      CONVOLVER_CHECK(
          std::all_of(block.begin(), block.end(), [](float sample) { return sample == 0.0F; }));
    }
    ++processCalls;
  }
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(sawWarming);
  CONVOLVER_CHECK(processCalls > 1u);
  CONVOLVER_CHECK(processCalls < 1000u);
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);

  convolver.reset();
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::active);
  convolver.clear();
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::empty);
}

void testLargeTrueStereoPreparationDeadline() {
  constexpr std::uint32_t irFrames = 262144u;
  constexpr std::uint32_t hostBlocks = 750u;
  constexpr std::uint32_t reducedFramesPerHostBlock = 32u;
  ConvolverConfig config;
  config.latencySamples = 128u;
  config.inputs = 2u;
  config.outputs = 2u;
  config.irChannels = 4u;
  config.irFrames = irFrames;
  config.pathCount = 4u;
  config.paths[0u] = {0u, 0u, 0u};
  config.paths[1u] = {0u, 1u, 1u};
  config.paths[2u] = {1u, 0u, 2u};
  config.paths[3u] = {1u, 1u, 3u};

  const std::vector<float> ir = makeSparseIr(irFrames, config.irChannels);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));
  CONVOLVER_CHECK(convolver.commit(ir.data(), config.irChannels, irFrames));
  std::array<float, 2u * reducedFramesPerHostBlock> silence{};
  std::uint32_t block = 0u;
  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  while (convolver.state() != ConvolverPreparationState::active && block < hostBlocks) {
    effetune::allocation_guard::Scope guard;
    convolver.process(silence.data(), config.outputs, reducedFramesPerHostBlock);
    ++block;
  }
  CONVOLVER_CHECK(convolver.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(block < hostBlocks);
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);
}

void testReferenceParityAndReset() {
  constexpr std::uint32_t irFrames = 20000u;
  constexpr std::uint32_t renderFrames = 30000u;
  const ConvolverConfig config = makeConfig(irFrames);
  const std::vector<float> ir = makeSparseIr(irFrames);
  const std::vector<float> input = makeSparseInput(renderFrames);
  const std::vector<float> reference = directReference(config, ir, input, renderFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));
  CONVOLVER_CHECK(convolver.commit(ir.data(), 2u, irFrames));
  prepareToActive(convolver, 3u);
  convolver.reset();

  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  const std::vector<float> first = render(convolver, input, renderFrames);
  convolver.reset();
  const std::vector<float> second = render(convolver, input, renderFrames);
  CONVOLVER_CHECK(first == second);
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);

  double maximumError = 0.0;
  for (std::size_t index = 0u; index < reference.size(); ++index) {
    const double error = std::abs(static_cast<double>(reference[index]) - first[index]);
    maximumError = error > maximumError ? error : maximumError;
    CONVOLVER_CHECK(std::isfinite(first[index]));
  }
  CONVOLVER_CHECK(maximumError <= 2.0e-4);
}

void testLongTailReferenceParityAndPathAccumulation() {
  constexpr std::uint32_t irFrames = 140000u;
  constexpr std::uint32_t renderFrames = 150000u;
  constexpr std::uint32_t mixedBlocks[] = {129u, 7u, 32u, 1u, 64u, 16u, 128u};
  ConvolverConfig config = makeConfig(irFrames);
  config.pathCount = 4u;
  config.paths[0u] = {0u, 0u, 0u};
  config.paths[1u] = {0u, 1u, 1u};
  config.paths[2u] = {1u, 0u, 1u};
  config.paths[3u] = {1u, 1u, 0u};

  std::vector<float> ir = makeSparseIr(irFrames);
  ir[irFrames - 1u] = 0.125F;
  ir[2u * irFrames - 1u] = -0.125F;
  const std::vector<float> input = makeSparseInput(renderFrames);
  const std::vector<float> reference = directReference(config, ir, input, renderFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));
  CONVOLVER_CHECK(convolver.commit(ir.data(), config.irChannels, irFrames));
  prepareToActive(convolver, 4u);
  convolver.reset();

  const std::vector<float> output =
      renderWithPattern(convolver, input, renderFrames, mixedBlocks, std::size(mixedBlocks));
  double maximumError = 0.0;
  for (std::size_t index = 0u; index < reference.size(); ++index) {
    const double error = std::abs(static_cast<double>(reference[index]) - output[index]);
    maximumError = error > maximumError ? error : maximumError;
    CONVOLVER_CHECK(std::isfinite(output[index]));
  }
  CONVOLVER_CHECK(maximumError <= 2.0e-4);
  CONVOLVER_CHECK(convolver.deadlineRecoveryCountForTesting() == 0u);
}

void testBlockBoundaryIndependenceAtSliceGranularity() {
  constexpr std::uint32_t irFrames = 10000u;
  constexpr std::uint32_t renderFrames = 12000u;
  constexpr std::uint32_t boundarySizes[] = {1u, 7u, 16u, 32u, 64u, 128u, 129u};
  const std::vector<float> ir = makeSparseIr(irFrames);
  const std::vector<float> input = makeSparseInput(renderFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(makeConfig(irFrames)));
  CONVOLVER_CHECK(convolver.commit(ir.data(), 2u, irFrames));
  prepareToActive(convolver, 3u);
  convolver.reset();

  constexpr std::uint32_t canonicalBlock = 128u;
  const std::vector<float> canonical =
      renderWithPattern(convolver, input, renderFrames, &canonicalBlock, 1u);
  for (const std::uint32_t boundarySize : boundarySizes) {
    convolver.reset();
    CONVOLVER_CHECK(renderWithPattern(convolver, input, renderFrames, &boundarySize, 1u) ==
                    canonical);
  }
}

void testEightOutputLongIrMixedFramesAndReset() {
  constexpr std::uint32_t irFrames = 140000u;
  constexpr std::uint32_t renderFrames = 40000u;
  constexpr std::uint32_t mixedBlocks[] = {1u, 7u, 16u, 32u, 64u, 128u, 129u};
  ConvolverConfig config;
  config.latencySamples = 128u;
  config.inputs = 2u;
  config.outputs = 8u;
  config.irChannels = 4u;
  config.irFrames = irFrames;
  config.pathCount = 8u;
  for (std::uint32_t output = 0u; output < config.outputs; ++output)
    config.paths[output] = {output & 1u, output, output >> 1u};

  const std::vector<float> ir = makeSparseIr(irFrames, config.irChannels);
  const std::vector<float> input = makeSparseInput(renderFrames);
  const std::vector<float> reference = directReference(config, ir, input, renderFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));
  CONVOLVER_CHECK(convolver.commit(ir.data(), config.irChannels, irFrames));
  prepareToActive(convolver, 8u, config.outputs);

  constexpr std::uint32_t canonicalBlock = 16u;
  convolver.reset();
  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  const std::vector<float> canonical = renderWithPattern(
      convolver, input, renderFrames, &canonicalBlock, 1u, config.inputs, config.outputs);
  {
    effetune::allocation_guard::Scope guard;
    convolver.reset();
  }
  const std::vector<float> mixed =
      renderWithPattern(convolver, input, renderFrames, mixedBlocks, std::size(mixedBlocks),
                        config.inputs, config.outputs);
  CONVOLVER_CHECK(canonical == mixed);
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);

  double maximumError = 0.0;
  for (std::size_t index = 0u; index < reference.size(); ++index) {
    const double error = std::abs(static_cast<double>(reference[index]) - canonical[index]);
    maximumError = error > maximumError ? error : maximumError;
    CONVOLVER_CHECK(std::isfinite(canonical[index]));
  }
  CONVOLVER_CHECK(maximumError <= 2.0e-4);
  CONVOLVER_CHECK(convolver.deadlineRecoveryCountForTesting() == 0u);
}

void testMultiplePathsPerOutputPreserveAccumulation() {
  constexpr std::uint32_t irFrames = 10000u;
  constexpr std::uint32_t renderFrames = 14000u;
  constexpr std::uint32_t mixedBlocks[] = {129u, 7u, 32u, 1u, 64u, 16u, 128u};
  ConvolverConfig config = makeConfig(irFrames);
  config.pathCount = 4u;
  config.paths[0u] = {0u, 0u, 0u};
  config.paths[1u] = {0u, 1u, 1u};
  config.paths[2u] = {1u, 0u, 1u};
  config.paths[3u] = {1u, 1u, 0u};

  const std::vector<float> ir = makeSparseIr(irFrames);
  const std::vector<float> input = makeSparseInput(renderFrames);
  const std::vector<float> reference = directReference(config, ir, input, renderFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));
  CONVOLVER_CHECK(convolver.commit(ir.data(), config.irChannels, irFrames));
  prepareToActive(convolver, 4u);
  convolver.reset();

  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  const std::vector<float> output =
      renderWithPattern(convolver, input, renderFrames, mixedBlocks, std::size(mixedBlocks));
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);
  double maximumError = 0.0;
  for (std::size_t index = 0u; index < reference.size(); ++index) {
    const double error = std::abs(static_cast<double>(reference[index]) - output[index]);
    maximumError = error > maximumError ? error : maximumError;
  }
  CONVOLVER_CHECK(maximumError <= 2.0e-4);
}

void testReservedPathUpdateWithoutAllocation() {
  constexpr std::uint32_t irFrames = 20000u;
  constexpr std::uint32_t renderFrames = 24000u;
  ConvolverConfig config = makeConfig(irFrames);
  const std::vector<float> ir = makeSparseIr(irFrames);
  const std::vector<float> input = makeSparseInput(renderFrames);
  PartitionedConvolver convolver;
  CONVOLVER_CHECK(convolver.reserve(config));

  const ConvolutionPath updatedPaths[] = {{0u, 1u, 1u}, {1u, 0u, 0u}};
  const ConvolutionPath invalidPath[] = {{2u, 0u, 0u}, {1u, 1u, 1u}};
  CONVOLVER_CHECK(!convolver.updatePathsWithoutAllocation(updatedPaths, 1u));
  CONVOLVER_CHECK(!convolver.updatePathsWithoutAllocation(invalidPath, 2u));
  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  {
    effetune::allocation_guard::Scope guard;
    CONVOLVER_CHECK(convolver.updatePathsWithoutAllocation(updatedPaths, 2u));
  }
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);

  for (std::uint32_t index = 0u; index < config.pathCount; ++index)
    config.paths[index] = updatedPaths[index];
  const std::vector<float> reference = directReference(config, ir, input, renderFrames);
  CONVOLVER_CHECK(convolver.commit(ir.data(), 2u, irFrames));
  CONVOLVER_CHECK(!convolver.updatePathsWithoutAllocation(updatedPaths, 2u));
  prepareToActive(convolver, 3u);
  const std::vector<float> output = render(convolver, input, renderFrames);
  double maximumError = 0.0;
  for (std::size_t index = 0u; index < reference.size(); ++index) {
    const double error = std::abs(static_cast<double>(reference[index]) - output[index]);
    maximumError = error > maximumError ? error : maximumError;
  }
  CONVOLVER_CHECK(maximumError <= 2.0e-4);
}

void testPreparationPhaseStaggerPreservesActivationTiming() {
  constexpr std::uint32_t irFrames = 16384u;
  ConvolverConfig inPhaseConfig;
  inPhaseConfig.latencySamples = 256u;
  inPhaseConfig.sliceOffset = 0u;
  inPhaseConfig.inputs = 1u;
  inPhaseConfig.outputs = 1u;
  inPhaseConfig.irChannels = 1u;
  inPhaseConfig.irFrames = irFrames;
  inPhaseConfig.pathCount = 1u;
  inPhaseConfig.paths[0u] = {0u, 0u, 0u};
  ConvolverConfig staggeredConfig = inPhaseConfig;
  staggeredConfig.sliceOffset = 1u;

  std::vector<float> ir(irFrames, 0.0F);
  ir[0u] = 1.0F;
  ir[8192u] = 0.25F;
  PartitionedConvolver inPhase;
  PartitionedConvolver staggered;
  CONVOLVER_CHECK(inPhase.reserve(inPhaseConfig));
  CONVOLVER_CHECK(staggered.reserve(staggeredConfig));
  CONVOLVER_CHECK(inPhase.commit(ir.data(), 1u, irFrames));
  CONVOLVER_CHECK(staggered.commit(ir.data(), 1u, irFrames));

  CONVOLVER_CHECK(inPhase.prepareSlice(1u) == ConvolverPreparationState::preparing);
  CONVOLVER_CHECK(staggered.prepareSlice(1u) == ConvolverPreparationState::preparing);
  std::vector<float> inPhaseBlock(128u, 0.0F);
  std::vector<float> staggeredBlock(128u, 0.0F);
  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  std::uint32_t preparationQuanta = 0u;
  while ((inPhase.state() == ConvolverPreparationState::preparing ||
          staggered.state() == ConvolverPreparationState::preparing) &&
         preparationQuanta < 1000u) {
    effetune::allocation_guard::Scope guard;
    inPhase.process(inPhaseBlock.data(), 1u, 128u);
    staggered.process(staggeredBlock.data(), 1u, 128u);
    ++preparationQuanta;
    CONVOLVER_CHECK(inPhase.state() == staggered.state());
  }
  CONVOLVER_CHECK(preparationQuanta > 0u && preparationQuanta < 1000u);
  CONVOLVER_CHECK(inPhase.state() == ConvolverPreparationState::warming);
  CONVOLVER_CHECK(staggered.state() == ConvolverPreparationState::warming);

  std::uint32_t warmingQuanta = 0u;
  while ((inPhase.state() != ConvolverPreparationState::active ||
          staggered.state() != ConvolverPreparationState::active) &&
         warmingQuanta < 1000u) {
    effetune::allocation_guard::Scope guard;
    inPhase.process(inPhaseBlock.data(), 1u, 128u);
    staggered.process(staggeredBlock.data(), 1u, 128u);
    ++warmingQuanta;
    CONVOLVER_CHECK(inPhase.state() == staggered.state());
  }
  CONVOLVER_CHECK(warmingQuanta > 0u && warmingQuanta < 1000u);
  CONVOLVER_CHECK(inPhase.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(staggered.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);
}

void testStaggeredInstances() {
  constexpr std::uint32_t irFrames = 140000u;
  constexpr std::uint32_t renderFrames = 30000u;
  const std::vector<float> ir = makeSparseIr(irFrames);
  PartitionedConvolver first;
  PartitionedConvolver second;
  CONVOLVER_CHECK(first.reserve(makeConfig(irFrames, 0u)));
  CONVOLVER_CHECK(second.reserve(makeConfig(irFrames, 1u)));
  CONVOLVER_CHECK(first.commit(ir.data(), 2u, irFrames));
  CONVOLVER_CHECK(second.commit(ir.data(), 2u, irFrames));

  const auto started = std::chrono::steady_clock::now();
  std::vector<float> silence(2u * 128u, 0.0F);
  std::uint32_t quanta = 0u;
  const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
  while ((first.state() != ConvolverPreparationState::active ||
          second.state() != ConvolverPreparationState::active) &&
         quanta < 1000u) {
    {
      effetune::allocation_guard::Scope guard;
      first.process(silence.data(), 2u, 128u);
      second.process(silence.data(), 2u, 128u);
    }
    ++quanta;
  }
  const double preparationMilliseconds =
      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
  CONVOLVER_CHECK(first.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(second.state() == ConvolverPreparationState::active);
  CONVOLVER_CHECK(quanta > 1u && quanta < 1000u);
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);

  first.reset();
  second.reset();
  const std::vector<float> input = makeSparseInput(renderFrames);
  const std::vector<float> firstOutput = render(first, input, renderFrames);
  const std::vector<float> secondOutput = render(second, input, renderFrames);
  CONVOLVER_CHECK(firstOutput == secondOutput);
  CONVOLVER_CHECK(first.deadlineRecoveryCountForTesting() == 0u);
  CONVOLVER_CHECK(second.deadlineRecoveryCountForTesting() == 0u);
  std::printf("partitioned convolver: two-instance preparation %.3f ms in %u quanta\n",
              preparationMilliseconds, quanta);
}

void testMemoryAccountingScalesWithIrCapacity() {
  PartitionedConvolver small;
  PartitionedConvolver large;
  CONVOLVER_CHECK(small.reserve(makeConfig(1000u)));
  CONVOLVER_CHECK(large.reserve(makeConfig(20000u)));
  CONVOLVER_CHECK(small.memoryBytes() > sizeof(PartitionedConvolver));
  CONVOLVER_CHECK(large.memoryBytes() > small.memoryBytes());
  CONVOLVER_CHECK(large.memoryBytes() + 2u * 20000u * sizeof(float) < 32u * 1024u * 1024u);
}

void testBudgetedControlPreparation() {
  PartitionedConvolver bounded;
  const auto before = effetune::allocation_guard::violationCount();
  {
    effetune::allocation_guard::Scope guard;
    CONVOLVER_CHECK(!bounded.reserve(makeConfig(70000u), 0));
  }
  CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == before);
  CONVOLVER_CHECK(bounded.state() == ConvolverPreparationState::empty);
  auto config = makeConfig(1000u);
  config.latencySamples = 0;
  CONVOLVER_CHECK(bounded.reserve(config, 4u * 1024u * 1024u));
  const auto bytes = bounded.memoryBytes();
  CONVOLVER_CHECK(bytes < 4u * 1024u * 1024u);
  PartitionedConvolver rejected;
  CONVOLVER_CHECK(!rejected.reserve(config, bytes - 1));
  CONVOLVER_CHECK(rejected.state() != ConvolverPreparationState::active);
  CONVOLVER_CHECK(bounded.reserve(config, bytes));
  auto invalid = config;
  invalid.inputs = UINT32_MAX;
  CONVOLVER_CHECK(!rejected.reserve(invalid, 1024 * 1024));
}

void testControlStorageGeometry() {
  for (const auto frames : {128u, 1000u, 8193u, 70000u, 140000u}) {
    for (const auto latency : {0u, 128u}) {
      auto config = makeConfig(frames);
      config.latencySamples = latency;
      effetune::dsp::ConvolverStorage storage;
      CONVOLVER_CHECK(PartitionedConvolver::storageRequirements(config, storage));
      CONVOLVER_CHECK(storage.preparationBytes >= storage.persistentBytes);
      PartitionedConvolver actual;
      CONVOLVER_CHECK(actual.reserve(config, storage.preparationBytes));
      CONVOLVER_CHECK(actual.memoryBytes() == storage.persistentBytes);
      PartitionedConvolver insufficient;
      CONVOLVER_CHECK(!insufficient.reserve(config, storage.preparationBytes - 1));
      CONVOLVER_CHECK(insufficient.state() == ConvolverPreparationState::empty);
    }
  }
}

// Declines every post (tail computed inline at its deadline) or runs posts on
// one worker thread, optionally held back so the audio thread claims them.
class TestExecutor final : public effetune::dsp::ConvolverExecutor {
public:
  explicit TestExecutor(bool threaded) : threaded_(threaded) {
    if (threaded_)
      worker_ = std::thread([this] { work(); });
  }
  ~TestExecutor() {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      stopping_ = true;
      paused_ = false;
    }
    ready_.notify_all();
    if (worker_.joinable())
      worker_.join();
  }
  TestExecutor(const TestExecutor &) = delete;
  TestExecutor &operator=(const TestExecutor &) = delete;

  void setPaused(bool paused) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      paused_ = paused;
    }
    ready_.notify_all();
  }
  std::uint32_t accepted() {
    std::lock_guard<std::mutex> lock(mutex_);
    return accepted_;
  }

  bool post(effetune::dsp::ConvolverTask &task) noexcept override {
    if (!threaded_)
      return false;
    std::lock_guard<std::mutex> lock(mutex_);
    if (count_ == queue_.size())
      return false;
    queue_[(head_ + count_) % queue_.size()] = &task;
    ++count_;
    ++accepted_;
    ready_.notify_one();
    return true;
  }

private:
  void work() {
    std::unique_lock<std::mutex> lock(mutex_);
    for (;;) {
      ready_.wait(lock, [this] { return stopping_ || (!paused_ && count_ != 0u); });
      if (count_ == 0u)
        return;
      effetune::dsp::ConvolverTask *task = queue_[head_];
      head_ = (head_ + 1u) % queue_.size();
      --count_;
      lock.unlock();
      task->run();
      lock.lock();
    }
  }

  bool threaded_;
  std::mutex mutex_;
  std::condition_variable ready_;
  std::array<effetune::dsp::ConvolverTask *, 256> queue_{};
  std::size_t head_ = 0u;
  std::size_t count_ = 0u;
  std::uint32_t accepted_ = 0u;
  bool paused_ = false;
  bool stopping_ = false;
  std::thread worker_;
};

void testExecutorTailIsDeterministicAndLeavesDefaultPathUntouched() {
  constexpr std::uint32_t irFrames = 70000u;
  constexpr std::uint32_t renderFrames = 80000u;
  const ConvolverConfig config = makeConfig(irFrames);
  const std::vector<float> ir = makeSparseIr(irFrames);
  const std::vector<float> input = makeSparseInput(renderFrames);
  const std::vector<float> reference = directReference(config, ir, input, renderFrames);

  PartitionedConvolver plain;
  CONVOLVER_CHECK(plain.reserve(config));
  const std::size_t plainBytes = plain.memoryBytes();
  CONVOLVER_CHECK(plain.commit(ir.data(), 2u, irFrames));
  prepareToActive(plain, 4u);
  plain.reset();
  const std::vector<float> plainOutput = render(plain, input, renderFrames);

  std::vector<float> outputs[3];
  for (int mode = 0; mode < 3; ++mode) {
    TestExecutor executor(mode != 0);
    executor.setPaused(mode == 2);
    PartitionedConvolver::setExecutor(&executor);
    {
      PartitionedConvolver convolver;
      CONVOLVER_CHECK(convolver.reserve(config));
      effetune::dsp::ConvolverStorage storage;
      CONVOLVER_CHECK(PartitionedConvolver::storageRequirements(config, storage));
      CONVOLVER_CHECK(convolver.memoryBytes() == storage.persistentBytes);
      CONVOLVER_CHECK(convolver.memoryBytes() <= plainBytes);
      CONVOLVER_CHECK(convolver.commit(ir.data(), 2u, irFrames));
      prepareToActive(convolver, 4u);
      convolver.reset();
      const std::uint32_t allocationBefore = effetune::allocation_guard::violationCount();
      outputs[mode] = render(convolver, input, renderFrames);
      // Reset and render again with tail jobs still queued or running.
      convolver.reset();
      CONVOLVER_CHECK(render(convolver, input, renderFrames) == outputs[mode]);
      CONVOLVER_CHECK(effetune::allocation_guard::violationCount() == allocationBefore);
      CONVOLVER_CHECK(convolver.deadlineRecoveryCountForTesting() == 0u);
      CONVOLVER_CHECK(mode == 0 || executor.accepted() > 0u);

      // Swapping, clearing and destroying with jobs in flight must not hang.
      PartitionedConvolver other;
      other.swap(convolver);
      executor.setPaused(false);
      render(other, input, 4096u);
      convolver = std::move(other);
      convolver.clear();
      CONVOLVER_CHECK(convolver.reserve(config));
      CONVOLVER_CHECK(convolver.commit(ir.data(), 2u, irFrames));
      prepareToActive(convolver, 4u);
      render(convolver, input, 8192u);
    }
    PartitionedConvolver::setExecutor(nullptr);
  }
  CONVOLVER_CHECK(outputs[1] == outputs[0]);
  CONVOLVER_CHECK(outputs[2] == outputs[0]);

  double executorError = 0.0;
  double plainError = 0.0;
  for (std::size_t index = 0u; index < reference.size(); ++index) {
    const double error = std::abs(static_cast<double>(reference[index]) - outputs[0][index]);
    executorError = error > executorError ? error : executorError;
    const double plainDifference =
        std::abs(static_cast<double>(reference[index]) - plainOutput[index]);
    plainError = plainDifference > plainError ? plainDifference : plainError;
    CONVOLVER_CHECK(std::isfinite(outputs[0][index]));
  }
  CONVOLVER_CHECK(executorError <= 2.0e-4);
  CONVOLVER_CHECK(plainError <= 2.0e-4);
  std::printf("partitioned convolver: executor tail max error %.3g (scheduled %.3g)\n",
              executorError, plainError);
}

} // namespace

int main() {
  testControlStorageGeometry();
  testBudgetedControlPreparation();
  testScheduleRephasingDistributesTwoInstanceCallbackWork();
  testIncrementalPreparationAndAllocationGuard();
  testLargeTrueStereoPreparationDeadline();
  testReferenceParityAndReset();
  testLongTailReferenceParityAndPathAccumulation();
  testBlockBoundaryIndependenceAtSliceGranularity();
  testEightOutputLongIrMixedFramesAndReset();
  testMultiplePathsPerOutputPreserveAccumulation();
  testReservedPathUpdateWithoutAllocation();
  testPreparationPhaseStaggerPreservesActivationTiming();
  testStaggeredInstances();
  testMemoryAccountingScalesWithIrCapacity();
  testExecutorTailIsDeterministicAndLeavesDefaultPathUntouched();
  return failures == 0 ? 0 : 1;
}
