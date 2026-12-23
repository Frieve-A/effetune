#include "device/asio/asio_thread.h"

#include <objbase.h>

namespace effetune::audio {

AsioThread::AsioThread()
    : wake_(CreateEventW(nullptr, FALSE, FALSE, nullptr)), thread_([this] { loop(); }) {}

AsioThread::~AsioThread() {
  post([this] { ending_ = true; });
  thread_.join();
  CloseHandle(wake_);
}

void AsioThread::post(std::function<void()> command) {
  {
    std::lock_guard lock(mutex_);
    commands_.push_back(std::move(command));
  }
  SetEvent(wake_);
}

void AsioThread::loop() noexcept {
  const auto com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  window_ = CreateWindowExW(0, L"STATIC", L"EffeTune", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr,
                            GetModuleHandleW(nullptr), nullptr);
  while (!ending_) {
    MSG message;
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    std::function<void()> command;
    {
      std::lock_guard lock(mutex_);
      if (!commands_.empty()) {
        command = std::move(commands_.front());
        commands_.pop_front();
      }
    }
    if (command)
      command();
    else
      MsgWaitForMultipleObjectsEx(1, &wake_, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
  }
  if (window_)
    DestroyWindow(window_);
  if (SUCCEEDED(com))
    CoUninitialize();
}

} // namespace effetune::audio
