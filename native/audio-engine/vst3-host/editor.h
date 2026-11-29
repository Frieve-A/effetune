// The host's main-thread event loop and the plug-in editor window (plan 4). editor.cpp holds the
// part every system shares; editor_win.cpp, editor_linux.cpp and editor_mac.mm hold the event
// loop and the window of one system.
#pragma once

#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <memory>
#include <string>

namespace effetune::vst3host {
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
extern const Steinberg::FIDString kPlatformType;
std::unique_ptr<Window> createWindow(const std::string &title, bool resizable,
                                     const Appearance &appearance, std::uint64_t owner,
                                     WindowEvents &events);
// False when this system cannot show editors, such as Linux without X11.
bool windowsSupported();
#if SMTG_OS_LINUX
// The main loop's Linux::IRunLoop that X11 editors take from their frame.
Steinberg::Linux::IRunLoop *runLoop();
#endif

// The controller's editor in its own top-level window, titled with the plug-in name.
class Editor final : public Steinberg::IPlugFrame, WindowEvents {
public:
  Editor() = default;
  Editor(const Editor &) = delete;
  Editor &operator=(const Editor &) = delete;
  ~Editor() { close(); }

  // Opens the editor, or brings the open one to the front. False when the plug-in has no
  // editor for this system.
  bool open(Steinberg::Vst::IEditController &controller, const std::string &title,
            const Appearance &appearance, std::uint64_t owner);
  // Detaches the view and destroys the window.
  void close();
  bool isOpen() const { return view_ != nullptr; }
  // True once after the user closed the window; the editor is closed by then.
  bool takeClosed();

  Steinberg::tresult PLUGIN_API resizeView(Steinberg::IPlugView *view,
                                           Steinberg::ViewRect *newSize) override;
  Steinberg::tresult PLUGIN_API queryInterface(const Steinberg::TUID iid, void **obj) override;
  Steinberg::uint32 PLUGIN_API addRef() override { return 1; }
  Steinberg::uint32 PLUGIN_API release() override { return 1; }

private:
  void userClosed() override { closeRequested_ = true; }
  void constrain(int &width, int &height) override;
  void sized(int width, int height) override;
  void scaled(double scale, int &width, int &height) override;
  // Sizes the window to the view's own size.
  void fitWindow();

  Steinberg::IPtr<Steinberg::IPlugView> view_;
  std::unique_ptr<Window> window_;
  bool closeRequested_ = false;
  // Set while the host itself sizes the window, whose size events then are not the user's.
  bool sizing_ = false;
};
} // namespace effetune::vst3host
