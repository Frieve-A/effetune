#pragma once
#include "pluginterfaces/gui/iplugview.h"
#include "pluginterfaces/vst/ivsteditcontroller.h"
#include "window.h"

namespace effetune::pluginhost {
extern const Steinberg::FIDString kPlatformType;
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
} // namespace effetune::pluginhost
