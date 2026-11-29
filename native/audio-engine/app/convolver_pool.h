#pragma once

#include "effetune/dsp/partitioned_convolver.h"
#include <array>
#include <atomic>
#include <cstddef>
#include <semaphore>
#include <thread>
#include <vector>

namespace effetune::audio {
// Engine-wide worker threads for the detached tails of long convolutions. While
// it exists the pool is the installed dsp executor, so it must outlive every
// object owning a convolver. Accepted tasks always run, also while stopping.
class ConvolverPool final : public dsp::ConvolverExecutor {
public:
  // Two cores stay free for the audio and control threads; no workers below three cores.
  static unsigned defaultThreadCount() noexcept;

  explicit ConvolverPool(unsigned threads = defaultThreadCount());
  ~ConvolverPool();
  ConvolverPool(const ConvolverPool &) = delete;
  ConvolverPool &operator=(const ConvolverPool &) = delete;

  // Lock-free; declines only when the queue is full.
  bool post(dsp::ConvolverTask &task) noexcept override;

private:
  static constexpr std::size_t kCapacity = 1024;
  // Bounded MPMC ring (Vyukov): a slot's sequence tells producers and consumers
  // whose turn it is, so neither side ever waits for the other.
  struct Slot {
    std::atomic<std::size_t> sequence;
    dsp::ConvolverTask *task;
  };

  dsp::ConvolverTask *pop() noexcept;
  void work() noexcept;

  std::array<Slot, kCapacity> slots_;
  alignas(64) std::atomic<std::size_t> tail_{0};
  alignas(64) std::atomic<std::size_t> head_{0};
  // One release per accepted post plus one per worker at shutdown.
  std::counting_semaphore<> available_{0};
  std::atomic<bool> stopping_{false};
  std::vector<std::thread> threads_;
};
} // namespace effetune::audio
