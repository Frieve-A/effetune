#include "editor.h"

#include "pluginterfaces/gui/iplugviewcontentscalesupport.h"

#include <cstdio>

namespace effetune::pluginhost {
using namespace Steinberg;

bool Editor::open(Vst::IEditController &controller, const std::string &title,
                  const Appearance &appearance, std::uint64_t owner) {
  if (view_) {
    window_->front();
    return true;
  }
  if (!windowsSupported())
    return false;
  IPtr<IPlugView> view = owned(controller.createView(Vst::ViewType::kEditor));
  if (!view || view->isPlatformTypeSupported(kPlatformType) != kResultTrue)
    return false;
  window_ = createWindow(title, view->canResize() == kResultTrue, appearance, owner, *this);
  if (!window_)
    return false;
  view_ = view;
  view_->setFrame(this);
  if (FUnknownPtr<IPlugViewContentScaleSupport> scale{view_})
    scale->setContentScaleFactor(IPlugViewContentScaleSupport::ScaleFactor(window_->scale()));
  fitWindow();
  if (view_->attached(window_->handle(), kPlatformType) != kResultOk) {
    std::fputs("effetune-plugin-host: the editor did not attach\n", stderr);
    view_->setFrame(nullptr);
    view_ = nullptr;
    window_.reset();
    return false;
  }
  // The view may settle its size only once it is attached.
  fitWindow();
  window_->front();
  return true;
}

void Editor::close() {
  closeRequested_ = false;
  if (!view_)
    return;
  view_->removed();
  view_->setFrame(nullptr);
  view_ = nullptr;
  window_.reset();
}

bool Editor::takeClosed() {
  if (!closeRequested_)
    return false;
  close();
  return true;
}

tresult PLUGIN_API Editor::resizeView(IPlugView *view, ViewRect *newSize) {
  if (!view_ || view != view_.get() || !newSize)
    return kInvalidArgument;
  sizing_ = true;
  window_->setClientSize(newSize->getWidth(), newSize->getHeight());
  sizing_ = false;
  view_->onSize(newSize);
  return kResultTrue;
}

tresult PLUGIN_API Editor::queryInterface(const TUID iid, void **obj) {
  QUERY_INTERFACE(iid, obj, FUnknown::iid, IPlugFrame)
  QUERY_INTERFACE(iid, obj, IPlugFrame::iid, IPlugFrame)
#if SMTG_OS_LINUX
  if (FUnknownPrivate::iidEqual(iid, Linux::IRunLoop::iid)) {
    *obj = runLoop();
    return kResultOk;
  }
#endif
  *obj = nullptr;
  return kNoInterface;
}

void Editor::constrain(int &width, int &height) {
  if (!view_)
    return;
  ViewRect rect(0, 0, width, height);
  if (view_->canResize() != kResultTrue)
    view_->getSize(&rect);
  else
    view_->checkSizeConstraint(&rect);
  width = rect.getWidth();
  height = rect.getHeight();
}

void Editor::sized(int width, int height) {
  ViewRect current;
  if (sizing_ || !view_ || view_->getSize(&current) != kResultOk)
    return;
  // A maximized or restored window takes a size that no drag constrained.
  ViewRect rect(0, 0, width, height);
  constrain(width, height);
  // A fixed-size view's window gives back any other size the system gave it.
  if (view_->canResize() != kResultTrue && (rect.getWidth() != width || rect.getHeight() != height))
    fitWindow();
  if (current.getWidth() == width && current.getHeight() == height)
    return;
  rect = ViewRect(0, 0, width, height);
  view_->onSize(&rect);
}

void Editor::scaled(double scale, int &width, int &height) {
  if (!view_)
    return;
  if (FUnknownPtr<IPlugViewContentScaleSupport> support{view_})
    support->setContentScaleFactor(IPlugViewContentScaleSupport::ScaleFactor(scale));
  // A view that does not scale keeps its pixel size. One that does may take the size of the new
  // scale without asking through resizeView, and its own child window follows only onSize.
  ViewRect rect;
  if (view_->getSize(&rect) != kResultOk)
    return;
  view_->onSize(&rect);
  width = rect.getWidth();
  height = rect.getHeight();
}

void Editor::fitWindow() {
  ViewRect rect;
  if (view_->getSize(&rect) != kResultOk)
    return;
  sizing_ = true;
  window_->setClientSize(rect.getWidth(), rect.getHeight());
  sizing_ = false;
}
} // namespace effetune::pluginhost
