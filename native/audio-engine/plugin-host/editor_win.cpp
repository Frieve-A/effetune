// Windows: the main loop waits on the frame event and the thread's messages, and the editor is a
// top-level window. The manifest declares Per-Monitor V2 DPI awareness, so view sizes are
// physical pixels and the scale follows the monitor the window is on.
#include "vst3/editor.h"

#include <windows.h>

#include <dwmapi.h>
#include <ole2.h>

namespace effetune::pluginhost {
const Steinberg::FIDString kPlatformType = Steinberg::kPlatformTypeHWND;

namespace {
constexpr wchar_t kWindowClass[] = L"EffeTunePluginHostEditor";
// The EffeTune icon that host.rc embeds.
constexpr WORD kIconResource = 1;
constexpr UINT kHeartbeatMs = 15;
HANDLE wakeEvent = nullptr;
std::atomic<std::uint64_t> *heartbeat = nullptr;

// A thread timer: modal loops dispatch it as well as the main loop does.
void CALLBACK beat(HWND, UINT, UINT_PTR, DWORD) {
  heartbeat->fetch_add(1, std::memory_order_relaxed);
}

std::wstring wide(const std::string &text) {
  const int size = MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, nullptr, 0);
  std::wstring result(size > 1 ? std::size_t(size - 1) : 0, L'\0');
  if (size > 1)
    MultiByteToWideChar(CP_UTF8, 0, text.c_str(), -1, result.data(), size);
  return result;
}

bool leftEdge(WPARAM edge) {
  return edge == WMSZ_LEFT || edge == WMSZ_TOPLEFT || edge == WMSZ_BOTTOMLEFT;
}

bool topEdge(WPARAM edge) {
  return edge == WMSZ_TOP || edge == WMSZ_TOPLEFT || edge == WMSZ_TOPRIGHT;
}

class Win32Window final : public Window {
public:
  Win32Window(DWORD style, const Appearance &appearance, WindowEvents &events)
      : style_(style), dark_(appearance.dark),
        background_(
            CreateSolidBrush(RGB(appearance.background >> 16 & 0xFF,
                                 appearance.background >> 8 & 0xFF, appearance.background & 0xFF))),
        events_(events) {}
  ~Win32Window() override {
    if (hwnd_) {
      SetWindowLongPtrW(hwnd_, GWLP_USERDATA, 0);
      DestroyWindow(hwnd_);
    }
    DeleteObject(background_);
  }

  bool create(const std::string &title, HWND owner) {
    if (!IsWindow(owner))
      owner = nullptr;
    // An owned window stays above its owner, hides while the owner is minimized and has no
    // taskbar button of its own.
    CreateWindowExW(0, kWindowClass, wide(title).c_str(), style_, CW_USEDEFAULT, CW_USEDEFAULT,
                    CW_USEDEFAULT, CW_USEDEFAULT, owner, nullptr, GetModuleHandleW(nullptr), this);
    if (!hwnd_)
      return false;
    // An owner on another thread attaches the input queues of the two threads, so a hung
    // plug-in would stop input to EffeTune's main window as well. The window keeps the order
    // and the minimizing of an owned window without them.
    if (owner)
      AttachThreadInput(GetCurrentThreadId(), GetWindowThreadProcessId(owner, nullptr), FALSE);
    // The title bar follows the theme's scheme as EffeTune's own windows do (Electron sets the
    // same attribute from nativeTheme). Systems before Windows 10 20H1 keep their frame.
    const BOOL dark = dark_;
    DwmSetWindowAttribute(hwnd_, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    return true;
  }

  void *handle() override { return hwnd_; }

  void setClientSize(int width, int height) override {
    const SIZE border = frame();
    SetWindowPos(hwnd_, nullptr, 0, 0, width + border.cx, height + border.cy,
                 SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
  }

  // Windows lets a background process take the foreground only when the engine allowed it;
  // otherwise a window without an owner is at least raised above the other ordinary windows.
  // An owned one is above its owner already, and making it non-topmost again would also make
  // its owner so, such as the mini player pinned on top.
  void front() override {
    if (!IsWindowVisible(hwnd_))
      ShowWindow(hwnd_, SW_SHOWNORMAL);
    else if (IsIconic(hwnd_))
      ShowWindow(hwnd_, SW_RESTORE);
    if (!SetForegroundWindow(hwnd_) && !GetWindow(hwnd_, GW_OWNER)) {
      constexpr UINT flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
      SetWindowPos(hwnd_, HWND_TOPMOST, 0, 0, 0, 0, flags);
      SetWindowPos(hwnd_, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
    }
  }

  double scale() override { return GetDpiForWindow(hwnd_) / double(USER_DEFAULT_SCREEN_DPI); }

  static LRESULT CALLBACK procedure(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) {
    if (message == WM_NCCREATE) {
      auto *self =
          static_cast<Win32Window *>(reinterpret_cast<CREATESTRUCTW *>(lParam)->lpCreateParams);
      self->hwnd_ = hwnd;
      SetWindowLongPtrW(hwnd, GWLP_USERDATA, LONG_PTR(self));
    }
    auto *self = reinterpret_cast<Win32Window *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    return self ? self->handleMessage(message, wParam, lParam)
                : DefWindowProcW(hwnd, message, wParam, lParam);
  }

private:
  // The width and height the frame adds to the client area.
  SIZE frame() const {
    RECT rect{0, 0, 0, 0};
    AdjustWindowRectExForDpi(&rect, style_, FALSE, 0, GetDpiForWindow(hwnd_));
    return {rect.right - rect.left, rect.bottom - rect.top};
  }

  LRESULT handleMessage(UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case WM_CLOSE:
      events_.userClosed();
      return 0;
    case WM_ERASEBKGND: {
      RECT client;
      GetClientRect(hwnd_, &client);
      FillRect(reinterpret_cast<HDC>(wParam), &client, background_);
      return 1;
    }
    case WM_SIZING: {
      auto *rect = reinterpret_cast<RECT *>(lParam);
      const SIZE border = frame();
      int width = rect->right - rect->left - border.cx;
      int height = rect->bottom - rect->top - border.cy;
      events_.constrain(width, height);
      if (leftEdge(wParam))
        rect->left = rect->right - width - border.cx;
      else
        rect->right = rect->left + width + border.cx;
      if (topEdge(wParam))
        rect->top = rect->bottom - height - border.cy;
      else
        rect->bottom = rect->top + height + border.cy;
      return TRUE;
    }
    case WM_SIZE:
      if (wParam != SIZE_MINIMIZED)
        events_.sized(LOWORD(lParam), HIWORD(lParam));
      return 0;
    case WM_GETDPISCALEDSIZE: {
      // The size for the new scale is the view's own one in the frame of the new DPI. The
      // system otherwise scales the whole window, and a drag between screens keeps that size
      // whatever WM_DPICHANGED does, which leaves margins around a view that does not scale.
      const UINT dpi = UINT(wParam);
      int width = 0, height = 0;
      events_.scaled(dpi / double(USER_DEFAULT_SCREEN_DPI), width, height);
      if (width <= 0 || height <= 0)
        return FALSE;
      RECT rect{0, 0, width, height};
      AdjustWindowRectExForDpi(&rect, style_, FALSE, 0, dpi);
      *reinterpret_cast<SIZE *>(lParam) = {rect.right - rect.left, rect.bottom - rect.top};
      return TRUE;
    }
    case WM_DPICHANGED: {
      const auto *suggested = reinterpret_cast<const RECT *>(lParam);
      SetWindowPos(hwnd_, nullptr, suggested->left, suggested->top,
                   suggested->right - suggested->left, suggested->bottom - suggested->top,
                   SWP_NOZORDER | SWP_NOACTIVATE);
      return 0;
    }
    default:
      return DefWindowProcW(hwnd_, message, wParam, lParam);
    }
  }

  HWND hwnd_ = nullptr;
  const DWORD style_;
  const bool dark_;
  // The theme's background, shown wherever the view does not cover the client area.
  const HBRUSH background_;
  WindowEvents &events_;
};
} // namespace

void startEvents(std::atomic<std::uint64_t> &beats) {
  // Editors use OLE for drag and drop and the clipboard on the thread that shows them.
  OleInitialize(nullptr);
  wakeEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  heartbeat = &beats;
  SetTimer(nullptr, 0, kHeartbeatMs, beat);
  WNDCLASSEXW windowClass{};
  windowClass.cbSize = sizeof(windowClass);
  windowClass.lpfnWndProc = Win32Window::procedure;
  windowClass.hInstance = GetModuleHandleW(nullptr);
  windowClass.hIcon = LoadIconW(windowClass.hInstance, MAKEINTRESOURCEW(kIconResource));
  windowClass.hIconSm = static_cast<HICON>(
      LoadImageW(windowClass.hInstance, MAKEINTRESOURCEW(kIconResource), IMAGE_ICON,
                 GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), 0));
  windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  windowClass.lpszClassName = kWindowClass;
  RegisterClassExW(&windowClass);
}

void waitEvents(std::chrono::milliseconds timeout) {
  MsgWaitForMultipleObjectsEx(1, &wakeEvent, DWORD(timeout.count()), QS_ALLINPUT,
                              MWMO_INPUTAVAILABLE);
  MSG message;
  while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
}

void wakeEvents() { SetEvent(wakeEvent); }

bool windowsSupported() { return true; }

std::unique_ptr<Window> createWindow(const std::string &title, bool resizable,
                                     const Appearance &appearance, std::uint64_t owner,
                                     WindowEvents &events) {
  DWORD style = WS_OVERLAPPEDWINDOW;
  if (!resizable)
    style &= ~DWORD(WS_THICKFRAME | WS_MAXIMIZEBOX);
  auto window = std::make_unique<Win32Window>(style, appearance, events);
  if (!window->create(title, reinterpret_cast<HWND>(std::uintptr_t(owner))))
    return nullptr;
  return window;
}
} // namespace effetune::pluginhost
