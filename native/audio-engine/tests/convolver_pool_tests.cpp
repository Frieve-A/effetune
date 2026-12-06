#include "app/convolver_pool.h"
#include <atomic>
#include <cstdint>
#include <iostream>
#include <random>
#include <stdexcept>
#include <vector>

using namespace effetune::audio;
using effetune::dsp::ConvolverConfig;
using effetune::dsp::ConvolverExecutor;
using effetune::dsp::ConvolverPreparationState;
using effetune::dsp::ConvolverTask;
using effetune::dsp::PartitionedConvolver;

namespace {
constexpr std::uint32_t kIrFrames = 70000;
constexpr std::uint32_t kBlock = 128;

void require(bool ok, const char *message) {
  if (!ok)
    throw std::runtime_error(message);
}

class InlineExecutor final : public ConvolverExecutor {
public:
  bool post(ConvolverTask &) noexcept override { return false; }
};

// Dense noise without decay keeps every value normal, so worker and audio-thread
// floating-point modes cannot matter here.
std::vector<float> noise(std::size_t count, unsigned seed) {
  std::mt19937 generator(seed);
  std::uniform_real_distribution<float> distribution(-0.5F, 0.5F);
  std::vector<float> values(count);
  for (auto &value : values)
    value = distribution(generator);
  return values;
}

void activate(PartitionedConvolver &convolver, const std::vector<float> &ir) {
  ConvolverConfig config;
  config.irFrames = kIrFrames;
  config.pathCount = 2;
  config.paths[0] = {0, 0, 0};
  config.paths[1] = {1, 1, 1};
  require(convolver.reserve(config), "reserve failed");
  require(convolver.commit(ir.data(), 2, kIrFrames), "commit failed");
  while (convolver.state() == ConvolverPreparationState::preparing)
    convolver.prepareSlice(8);
  std::vector<float> silence(2 * kBlock);
  while (convolver.state() == ConvolverPreparationState::warming)
    convolver.process(silence.data(), 2, kBlock);
  require(convolver.state() == ConvolverPreparationState::active, "convolver did not activate");
  convolver.reset();
}

// Runs as fast as the CPU allows, so the audio thread usually reaches each tail
// deadline before the worker has finished.
std::vector<float> render(PartitionedConvolver &convolver, const std::vector<float> &input) {
  std::vector<float> output;
  std::vector<float> block(2 * kBlock);
  const std::size_t frames = input.size() / 2;
  for (std::size_t start = 0; start + kBlock <= frames; start += kBlock) {
    for (std::uint32_t channel = 0; channel < 2; ++channel)
      for (std::uint32_t i = 0; i < kBlock; ++i)
        block[channel * kBlock + i] = input[channel * frames + start + i];
    convolver.process(block.data(), 2, kBlock);
    output.insert(output.end(), block.begin(), block.end());
  }
  return output;
}

void testPoolMatchesInlineTail() {
  const auto ir = noise(2 * kIrFrames, 1);
  const auto input = noise(2 * 4 * kIrFrames, 2);
  InlineExecutor inlineExecutor;
  PartitionedConvolver::setExecutor(&inlineExecutor);
  std::vector<float> expected;
  {
    PartitionedConvolver convolver;
    activate(convolver, ir);
    expected = render(convolver, input);
  }
  ConvolverPool pool(2);
  for (int pass = 0; pass < 3; ++pass) {
    PartitionedConvolver convolver;
    activate(convolver, ir);
    require(render(convolver, input) == expected, "pooled tail differs from inline tail");
    // Reset, clear and destruction with a tail job in flight must neither hang nor
    // free buffers a worker still uses.
    render(convolver, std::vector<float>(input.begin(), input.begin() + 2 * 3 * kBlock * 64));
    convolver.reset();
    require(render(convolver, input) == expected, "pooled tail differs after reset");
    convolver.clear();
  }
  PartitionedConvolver inFlight;
  activate(inFlight, ir);
  render(inFlight, std::vector<float>(input.begin(), input.begin() + 2 * kBlock * 100));
}

class CountingTask final : public ConvolverTask {
public:
  void run() noexcept override { runs.fetch_add(1u, std::memory_order_release); }
  std::atomic<unsigned> runs{0u};
};

// Each post lands while a worker returns from the previous task, which a queue
// lock shared with the workers turned into declined posts.
void testPostAcceptsWhileWorkersRun() {
  constexpr unsigned kPaced = 20000, kBurst = 512;
  CountingTask task;
  {
    ConvolverPool pool(2);
    for (unsigned i = 0; i < kPaced; ++i) {
      require(pool.post(task), "post declined with free slots");
      while (task.runs.load(std::memory_order_acquire) != i + 1u) {
      }
    }
    for (unsigned i = 0; i < kBurst; ++i)
      require(pool.post(task), "burst post declined with free slots");
  }
  require(task.runs.load() == kPaced + kBurst, "accepted task skipped at shutdown");
}

void testDefaultThreadCountLeavesTwoCores() {
  const unsigned cores = std::thread::hardware_concurrency();
  const unsigned threads = ConvolverPool::defaultThreadCount();
  require(threads <= 4 && (cores <= 2 ? threads == 0 : threads + 2 <= cores),
          "default worker count does not leave two cores");
}
} // namespace

int main() {
  try {
    testPoolMatchesInlineTail();
    testPostAcceptsWhileWorkersRun();
    testDefaultThreadCountLeavesTwoCores();
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
  return 0;
}
