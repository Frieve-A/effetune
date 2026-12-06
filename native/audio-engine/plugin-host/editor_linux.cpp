// Linux: the main loop polls a wake pipe, the X connection and the descriptors that editors
// register through Linux::IRunLoop, and runs their timers. The editor is a top-level X11
// window. libX11, which brings libxcb, is loaded at run time (S-35.2), so a system without it
// or without a display shows no editors.
#include "vst3/editor.h"

#include <dlfcn.h>
#include <fcntl.h>
#include <poll.h>
#include <unistd.h>

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <type_traits>
#include <utility>
#include <vector>

namespace effetune::pluginhost {
using namespace Steinberg;
const FIDString kPlatformType = kPlatformTypeX11EmbedWindowID;

namespace {
// The part of the stable Xlib ABI the host uses, declared here so that the build needs no X11
// development files.
namespace x11 {
struct Display;
using XID = unsigned long;
using Window = XID;
using Atom = unsigned long;
using Bool = int;
struct AnyEvent {
  int type;
  unsigned long serial;
  Bool sendEvent;
  Display *display;
  Window window;
};
struct ConfigureEvent {
  int type;
  unsigned long serial;
  Bool sendEvent;
  Display *display;
  Window event, window;
  int x, y, width, height, borderWidth;
  Window above;
  Bool overrideRedirect;
};
struct ClientMessageEvent {
  int type;
  unsigned long serial;
  Bool sendEvent;
  Display *display;
  Window window;
  Atom messageType;
  int format;
  union {
    char b[20];
    short s[10];
    long l[5];
  } data;
};
union Event {
  int type;
  AnyEvent any;
  ConfigureEvent configure;
  ClientMessageEvent client;
  long pad[24];
};
struct SizeHints {
  long flags;
  int x, y, width, height, minWidth, minHeight, maxWidth, maxHeight, widthInc, heightInc;
  struct {
    int x, y;
  } minAspect, maxAspect;
  int baseWidth, baseHeight, winGravity;
};
constexpr int kConfigureNotify = 22, kClientMessage = 33, kPropModeReplace = 0;
// Predefined atoms.
constexpr Atom kWindowAtom = 33, kTransientForAtom = 68;
constexpr long kStructureNotifyMask = 1L << 17, kSubstructureNotifyMask = 1L << 19,
               kSubstructureRedirectMask = 1L << 20;
constexpr long kMinSize = 1L << 4, kMaxSize = 1L << 5;
} // namespace x11

// libX11, loaded on the first question whether editors can be shown.
struct Xlib {
  x11::Display *(*openDisplay)(const char *);
  int (*connectionNumber)(x11::Display *);
  x11::Window (*defaultRootWindow)(x11::Display *);
  x11::Window (*createSimpleWindow)(x11::Display *, x11::Window, int, int, unsigned, unsigned,
                                    unsigned, unsigned long, unsigned long);
  int (*destroyWindow)(x11::Display *, x11::Window);
  int (*storeName)(x11::Display *, x11::Window, const char *);
  x11::Atom (*internAtom)(x11::Display *, const char *, x11::Bool);
  int (*changeProperty)(x11::Display *, x11::Window, x11::Atom, x11::Atom, int, int,
                        const unsigned char *, int);
  int (*setWMProtocols)(x11::Display *, x11::Window, x11::Atom *, int);
  int (*selectInput)(x11::Display *, x11::Window, long);
  void (*setWMNormalHints)(x11::Display *, x11::Window, x11::SizeHints *);
  int (*resizeWindow)(x11::Display *, x11::Window, unsigned, unsigned);
  int (*mapRaised)(x11::Display *, x11::Window);
  int (*sendEvent)(x11::Display *, x11::Window, x11::Bool, long, x11::Event *);
  int (*pending)(x11::Display *);
  int (*nextEvent)(x11::Display *, x11::Event *);
  int (*flush)(x11::Display *);
  char *(*resourceManagerString)(x11::Display *);

  x11::Display *display = nullptr;
  x11::Atom deleteWindow = 0, protocols = 0, name = 0, utf8 = 0, activeWindow = 0, themeVariant = 0;

  // Opens the default display, or returns false and leaves the host without editors.
  bool load() {
    void *library = dlopen("libX11.so.6", RTLD_NOW | RTLD_LOCAL);
    if (!library) {
      std::fputs("effetune-plugin-host: libX11 is not available, so editors are disabled\n",
                 stderr);
      return false;
    }
    const auto symbol = [&](auto &function, const char *name) {
      function =
          reinterpret_cast<std::remove_reference_t<decltype(function)>>(dlsym(library, name));
      return function != nullptr;
    };
    if (!(symbol(openDisplay, "XOpenDisplay") && symbol(connectionNumber, "XConnectionNumber") &&
          symbol(defaultRootWindow, "XDefaultRootWindow") &&
          symbol(createSimpleWindow, "XCreateSimpleWindow") &&
          symbol(destroyWindow, "XDestroyWindow") && symbol(storeName, "XStoreName") &&
          symbol(internAtom, "XInternAtom") && symbol(changeProperty, "XChangeProperty") &&
          symbol(setWMProtocols, "XSetWMProtocols") && symbol(selectInput, "XSelectInput") &&
          symbol(setWMNormalHints, "XSetWMNormalHints") && symbol(resizeWindow, "XResizeWindow") &&
          symbol(mapRaised, "XMapRaised") && symbol(sendEvent, "XSendEvent") &&
          symbol(pending, "XPending") && symbol(nextEvent, "XNextEvent") &&
          symbol(flush, "XFlush") && symbol(resourceManagerString, "XResourceManagerString"))) {
      std::fputs("effetune-plugin-host: libX11 is incomplete, so editors are disabled\n", stderr);
      return false;
    }
    display = openDisplay(nullptr);
    if (!display) {
      std::fputs("effetune-plugin-host: no X display, so editors are disabled\n", stderr);
      return false;
    }
    deleteWindow = internAtom(display, "WM_DELETE_WINDOW", 0);
    protocols = internAtom(display, "WM_PROTOCOLS", 0);
    name = internAtom(display, "_NET_WM_NAME", 0);
    utf8 = internAtom(display, "UTF8_STRING", 0);
    activeWindow = internAtom(display, "_NET_ACTIVE_WINDOW", 0);
    themeVariant = internAtom(display, "_GTK_THEME_VARIANT", 0);
    return true;
  }
};
Xlib xlib;

using Clock = std::chrono::steady_clock;

// The run loop editors register their descriptors and timers with. One host serves one node,
// so it serves at most one editor, and closing that editor drops whatever it left registered.
class RunLoop final : public Linux::IRunLoop {
public:
  struct Handler {
    IPtr<Linux::IEventHandler> handler;
    Linux::FileDescriptor fd;
  };
  struct Timer {
    IPtr<Linux::ITimerHandler> handler;
    Clock::duration interval;
    Clock::time_point due;
  };

  tresult PLUGIN_API registerEventHandler(Linux::IEventHandler *handler,
                                          Linux::FileDescriptor fd) override {
    if (!handler || fd < 0)
      return kInvalidArgument;
    handlers_.push_back({IPtr<Linux::IEventHandler>(handler), fd});
    return kResultTrue;
  }
  tresult PLUGIN_API unregisterEventHandler(Linux::IEventHandler *handler) override {
    return std::erase_if(handlers_, [&](const Handler &h) { return h.handler == handler; })
               ? kResultTrue
               : kInvalidArgument;
  }
  tresult PLUGIN_API registerTimer(Linux::ITimerHandler *handler,
                                   Linux::TimerInterval milliseconds) override {
    if (!handler || milliseconds == 0)
      return kInvalidArgument;
    const auto interval = std::chrono::milliseconds(milliseconds);
    timers_.push_back({IPtr<Linux::ITimerHandler>(handler), interval, Clock::now() + interval});
    return kResultTrue;
  }
  tresult PLUGIN_API unregisterTimer(Linux::ITimerHandler *handler) override {
    return std::erase_if(timers_, [&](const Timer &t) { return t.handler == handler; })
               ? kResultTrue
               : kInvalidArgument;
  }
  tresult PLUGIN_API queryInterface(const TUID iid, void **obj) override {
    QUERY_INTERFACE(iid, obj, FUnknown::iid, Linux::IRunLoop)
    QUERY_INTERFACE(iid, obj, Linux::IRunLoop::iid, Linux::IRunLoop)
    *obj = nullptr;
    return kNoInterface;
  }
  uint32 PLUGIN_API addRef() override { return 1; }
  uint32 PLUGIN_API release() override { return 1; }

  const std::vector<Handler> &handlers() const { return handlers_; }

  std::chrono::milliseconds untilNextTimer(std::chrono::milliseconds limit) const {
    const auto now = Clock::now();
    for (const auto &timer : timers_)
      limit = std::min(limit, std::chrono::ceil<std::chrono::milliseconds>(
                                  std::max(timer.due - now, Clock::duration::zero())));
    return limit;
  }

  // Calls the handlers whose descriptors are ready and the timers that are due. A handler that
  // an earlier callback unregistered is skipped.
  void dispatch(const std::vector<Handler> &polled, const pollfd *results) {
    for (std::size_t i = 0; i < polled.size(); ++i)
      if (results[i].revents && registered(polled[i]))
        polled[i].handler->onFDIsSet(polled[i].fd);
    const auto now = Clock::now();
    std::vector<IPtr<Linux::ITimerHandler>> due;
    for (auto &timer : timers_)
      if (timer.due <= now) {
        timer.due = now + timer.interval;
        due.push_back(timer.handler);
      }
    for (const auto &handler : due)
      if (std::any_of(timers_.begin(), timers_.end(),
                      [&](const Timer &t) { return t.handler == handler; }))
        handler->onTimer();
  }

  void clear() {
    handlers_.clear();
    timers_.clear();
  }

private:
  bool registered(const Handler &handler) const {
    return std::any_of(handlers_.begin(), handlers_.end(), [&](const Handler &h) {
      return h.handler == handler.handler && h.fd == handler.fd;
    });
  }

  std::vector<Handler> handlers_;
  std::vector<Timer> timers_;
};
RunLoop loop;

int wakePipe[2] = {-1, -1};

class X11Window;
std::map<x11::Window, X11Window *> windows;

class X11Window final : public Window {
public:
  X11Window(bool resizable, WindowEvents &events) : resizable_(resizable), events_(events) {}
  ~X11Window() override {
    if (!id_)
      return;
    windows.erase(id_);
    xlib.destroyWindow(xlib.display, id_);
    xlib.flush(xlib.display);
    loop.clear();
  }

  // The background pixel is the theme's 0xRRGGBB, which the 24-bit TrueColor visual of
  // current desktops shows as is; window managers that read _GTK_THEME_VARIANT draw a frame
  // of the theme's scheme.
  bool create(const std::string &title, const Appearance &appearance, std::uint64_t owner) {
    auto *display = xlib.display;
    id_ = xlib.createSimpleWindow(display, xlib.defaultRootWindow(display), 0, 0, 1, 1, 0, 0,
                                  appearance.background);
    if (!id_)
      return false;
    windows[id_] = this;
    xlib.storeName(display, id_, title.c_str());
    xlib.changeProperty(display, id_, xlib.name, xlib.utf8, 8, x11::kPropModeReplace,
                        reinterpret_cast<const unsigned char *>(title.data()), int(title.size()));
    const std::string variant = appearance.dark ? "dark" : "light";
    xlib.changeProperty(display, id_, xlib.themeVariant, xlib.utf8, 8, x11::kPropModeReplace,
                        reinterpret_cast<const unsigned char *>(variant.data()),
                        int(variant.size()));
    // The window manager keeps a transient window above the window it is for.
    if (owner) {
      const long transientFor = long(owner);
      xlib.changeProperty(display, id_, x11::kTransientForAtom, x11::kWindowAtom, 32,
                          x11::kPropModeReplace,
                          reinterpret_cast<const unsigned char *>(&transientFor), 1);
    }
    xlib.setWMProtocols(display, id_, &xlib.deleteWindow, 1);
    xlib.selectInput(display, id_, x11::kStructureNotifyMask);
    return true;
  }

  void *handle() override { return reinterpret_cast<void *>(id_); }

  void setClientSize(int width, int height) override {
    if (!resizable_) {
      x11::SizeHints hints{};
      hints.flags = x11::kMinSize | x11::kMaxSize;
      hints.minWidth = hints.maxWidth = width;
      hints.minHeight = hints.maxHeight = height;
      xlib.setWMNormalHints(xlib.display, id_, &hints);
    }
    resize(width, height);
  }

  // Window managers decide whether an application may take the focus; the request asks.
  void front() override {
    auto *display = xlib.display;
    xlib.mapRaised(display, id_);
    x11::Event event{};
    event.client.type = x11::kClientMessage;
    event.client.window = id_;
    event.client.messageType = xlib.activeWindow;
    event.client.format = 32;
    event.client.data.l[0] = 1; // a request from an application
    xlib.sendEvent(display, xlib.defaultRootWindow(display), 0,
                   x11::kSubstructureRedirectMask | x11::kSubstructureNotifyMask, &event);
    xlib.flush(display);
  }

  // The desktop's Xft.dpi setting, the scale X11 toolkits follow.
  double scale() override {
    const char *resources = xlib.resourceManagerString(xlib.display);
    const char *found = resources ? std::strstr(resources, "Xft.dpi:") : nullptr;
    const double dpi = found ? std::strtod(found + std::strlen("Xft.dpi:"), nullptr) : 0;
    return dpi > 0 ? dpi / 96 : 1;
  }

  void handleEvent(const x11::Event &event) {
    if (event.type == x11::kClientMessage && event.client.messageType == xlib.protocols &&
        x11::Atom(event.client.data.l[0]) == xlib.deleteWindow) {
      events_.userClosed();
    } else if (event.type == x11::kConfigureNotify) {
      configured({event.configure.width, event.configure.height});
    }
  }

private:
  const bool resizable_;
  WindowEvents &events_;
  x11::Window id_ = 0;
  using Size = std::pair<int, int>;
  Size current_{0, 0};
  // Sizes the host asked for whose configure events have not arrived yet; they are not the
  // user's.
  std::vector<Size> requested_;

  void resize(int width, int height) {
    // X11 reports no configure event for a size the window already has or will have.
    const Size size{width, height};
    if (size != (requested_.empty() ? current_ : requested_.back()))
      requested_.push_back(size);
    xlib.resizeWindow(xlib.display, id_, unsigned(width), unsigned(height));
    xlib.flush(xlib.display);
  }

  void configured(Size size) {
    if (size == current_)
      return;
    current_ = size;
    if (const auto own = std::find(requested_.begin(), requested_.end(), size);
        own != requested_.end()) {
      requested_.erase(requested_.begin(), own + 1);
      return;
    }
    requested_.clear();
    // X11 cannot limit a size while the user drags, so the view's limit is applied after.
    auto [width, height] = size;
    events_.constrain(width, height);
    if (Size{width, height} != size)
      resize(width, height);
    events_.sized(width, height);
  }
};

void dispatchX11() {
  while (xlib.pending(xlib.display) > 0) {
    x11::Event event{};
    xlib.nextEvent(xlib.display, &event);
    if (const auto found = windows.find(event.any.window); found != windows.end())
      found->second->handleEvent(event);
  }
}
} // namespace

void startEvents(std::atomic<std::uint64_t> &) {
  if (pipe(wakePipe) != 0)
    return;
  for (const int fd : wakePipe)
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
}

void waitEvents(std::chrono::milliseconds timeout) {
  // Callbacks may register or unregister handlers, so the polled set is a copy.
  const std::vector<RunLoop::Handler> handlers = loop.handlers();
  std::vector<pollfd> fds{{wakePipe[0], POLLIN, 0}};
  if (xlib.display) {
    xlib.flush(xlib.display);
    fds.push_back({xlib.connectionNumber(xlib.display), POLLIN, 0});
    // Events Xlib has already read wake no poll.
    if (xlib.pending(xlib.display) > 0)
      timeout = std::chrono::milliseconds(0);
  }
  const std::size_t first = fds.size();
  for (const auto &handler : handlers)
    fds.push_back({handler.fd, POLLIN, 0});
  if (poll(fds.data(), nfds_t(fds.size()), int(loop.untilNextTimer(timeout).count())) < 0)
    return;
  if (fds[0].revents) {
    char drain[64];
    while (read(wakePipe[0], drain, sizeof(drain)) > 0) {
    }
  }
  if (xlib.display)
    dispatchX11();
  loop.dispatch(handlers, fds.data() + first);
}

void wakeEvents() {
  const char byte = 0;
  // A full pipe already wakes the loop, so a failed write needs nothing more.
  [[maybe_unused]] const auto written = write(wakePipe[1], &byte, 1);
}

bool windowsSupported() {
  static const bool supported = xlib.load();
  return supported;
}

Linux::IRunLoop *runLoop() { return &loop; }

std::unique_ptr<Window> createWindow(const std::string &title, bool resizable,
                                     const Appearance &appearance, std::uint64_t owner,
                                     WindowEvents &events) {
  if (!windowsSupported())
    return nullptr;
  auto window = std::make_unique<X11Window>(resizable, events);
  if (!window->create(title, appearance, owner))
    return nullptr;
  return window;
}
} // namespace effetune::pluginhost
