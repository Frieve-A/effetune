// The host's main-thread event loop and the plug-in editor window (plan 4). editor.cpp holds the
// part every system shares; editor_win.cpp, editor_linux.cpp and editor_mac.mm hold the event
// loop and the window of one system.
#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>
#include <memory>
#include <string>

namespace effetune::pluginhost {
// Prepares the main thread's event loop. The heartbeat also advances while a plug-in runs a
// modal loop on the main thread, such as a file dialog of its editor, so the engine does not
// take the host for hung.
void startEvents(std::atomic<std::uint64_t> &heartbeat);
// Dispatches the window events on the main thread until wakeEvents() or the timeout.
void waitEvents(std::chrono::milliseconds timeout);
// Ends the current or the next waitEvents() early. Any thread may call it.
void wakeEvents();

// What a system window reports to the editor that owns it.
class WindowEvents {
public:
  virtual void userClosed() = 0;
  // Adjusts a client size the user is dragging to one the view accepts.
  virtual void constrain(int &width, int &height) = 0;
  virtual void sized(int width, int height) = 0;
  // The window is about to move to a screen of another scale. The view takes the scale, and
  // width and height return the client size the view then needs.
  virtual void scaled(double scale, int &width, int &height) = 0;

protected:
  ~WindowEvents() = default;
};

// The look of EffeTune's color theme that the editor window takes: a dark or light frame, and
// the background shown around the view (0xRRGGBB).
struct Appearance {
  bool dark = true;
  std::uint32_t background = 0x171717;
};

// One top-level window of the system. It is created hidden.
class Window {
public:
  virtual ~Window() = default;
  // The parent handle IPlugView::attached takes.
  virtual void *handle() = 0;
  virtual void setClientSize(int width, int height) = 0;
  // Shows the window and brings it to the front where the system lets the host do so.
  virtual void front() = 0;
  // The content scale factor of the screen the window is on.
  virtual double scale() = 0;
};

// The view's platform type, and the window, or null when this system cannot show one now. The
// window stays above the owner, EffeTune's main window (an HWND or an X11 window ID), when the
// owner is not 0. macOS has no such relation between the windows of two processes.

std::unique_ptr<Window> createWindow(const std::string &title, bool resizable,
                                     const Appearance &appearance, std::uint64_t owner,
                                     WindowEvents &events);
// False when this system cannot show editors, such as Linux without X11.
bool windowsSupported();
} // namespace effetune::pluginhost
