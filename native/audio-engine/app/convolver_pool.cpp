#include "convolver_pool.h"
#include "host/flush_to_zero.h"
#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#else
#include <pthread.h>
#if !defined(__APPLE__)
#include <sched.h>
#include <sys/resource.h>
#include <unistd.h>
#endif
#endif

namespace effetune::audio {
namespace {
void prepareWorkerThread() noexcept {
  // Matches Session::render, so a tail computed here is bit-identical to one the
  // audio thread computes itself at the deadline.
  enableFlushToZero();
  // Above ordinary threads, below the device's real-time audio thread. Failure
  // only costs deadline waits on the audio thread.
#if defined(_WIN32)
  SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
#elif defined(__APPLE__)
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#else
  // miniaudio asks SCHED_FIFO at the maximum priority for the audio thread and
  // falls back to normal priority when refused; a FIFO worker would then preempt it.
  rlimit limit{};
  if (geteuid() != 0 && (getrlimit(RLIMIT_RTPRIO, &limit) != 0 ||
                         limit.rlim_cur < rlim_t(sched_get_priority_max(SCHED_FIFO))))
    return;
  sched_param parameter{};
  parameter.sched_priority = sched_get_priority_min(SCHED_FIFO);
  pthread_setschedparam(pthread_self(), SCHED_FIFO, &parameter);
#endif
}
} // namespace

unsigned ConvolverPool::defaultThreadCount() noexcept {
  const unsigned cores = std::thread::hardware_concurrency();
  return cores <= 2 ? 0 : cores - 2 < 4 ? cores - 2 : 4;
}

ConvolverPool::ConvolverPool(unsigned threads) {
  for (std::size_t i = 0; i < kCapacity; ++i)
    slots_[i].sequence.store(i, std::memory_order_relaxed);
  threads_.reserve(threads);
  for (unsigned i = 0; i < threads; ++i)
    threads_.emplace_back([this] { work(); });
  if (!threads_.empty())
    dsp::PartitionedConvolver::setExecutor(this);
}

ConvolverPool::~ConvolverPool() {
  if (threads_.empty())
    return;
  dsp::PartitionedConvolver::setExecutor(nullptr);
  stopping_.store(true, std::memory_order_release);
  available_.release(std::ptrdiff_t(threads_.size()));
  for (auto &thread : threads_)
    thread.join();
}

bool ConvolverPool::post(dsp::ConvolverTask &task) noexcept {
  std::size_t position = tail_.load(std::memory_order_relaxed);
  for (;;) {
    Slot &slot = slots_[position % kCapacity];
    const auto lead = std::ptrdiff_t(slot.sequence.load(std::memory_order_acquire) - position);
    if (lead < 0)
      return false;
    if (lead > 0) {
      position = tail_.load(std::memory_order_relaxed);
    } else if (tail_.compare_exchange_weak(position, position + 1, std::memory_order_relaxed)) {
      slot.task = &task;
      slot.sequence.store(position + 1, std::memory_order_release);
      available_.release();
      return true;
    }
  }
}

dsp::ConvolverTask *ConvolverPool::pop() noexcept {
  std::size_t position = head_.load(std::memory_order_relaxed);
  for (;;) {
    Slot &slot = slots_[position % kCapacity];
    const auto lead =
        std::ptrdiff_t(slot.sequence.load(std::memory_order_acquire) - (position + 1));
    if (lead < 0)
      return nullptr;
    if (lead > 0) {
      position = head_.load(std::memory_order_relaxed);
    } else if (head_.compare_exchange_weak(position, position + 1, std::memory_order_relaxed)) {
      auto *task = slot.task;
      slot.sequence.store(position + kCapacity, std::memory_order_release);
      return task;
    }
  }
}

void ConvolverPool::work() noexcept {
  prepareWorkerThread();
  for (;;) {
    available_.acquire();
    // Read before draining: a task posted before stopping_ was set is then seen
    // by the drain, so none is left behind at shutdown. Draining past this wake's
    // own task also keeps a task whose slot was published out of order from
    // waiting for the next post.
    const bool stop = stopping_.load(std::memory_order_acquire);
    while (auto *task = pop())
      task->run();
    if (stop)
      return;
  }
}
} // namespace effetune::audio
