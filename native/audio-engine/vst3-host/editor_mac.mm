// macOS: the host runs as an accessory application, without a Dock icon or a menu bar. The main
// loop waits in the application's event queue, and the editor is an NSWindow whose content view
// the plug-in attaches to. View sizes are points, so the content scale stays 1.
#include "editor.h"

#import <Cocoa/Cocoa.h>

namespace {
std::atomic<std::uint64_t> *heartbeat = nullptr;
}

@interface EffeTuneEditorDelegate : NSObject <NSWindowDelegate> {
@public
  effetune::vst3host::WindowEvents *events;
}
@end

@implementation EffeTuneEditorDelegate
- (BOOL)windowShouldClose:(NSWindow *)sender {
  (void)sender;
  events->userClosed();
  return NO;
}

- (NSSize)windowWillResize:(NSWindow *)sender toSize:(NSSize)frameSize {
  const NSSize content =
      [sender contentRectForFrameRect:NSMakeRect(0, 0, frameSize.width, frameSize.height)].size;
  int width = int(content.width), height = int(content.height);
  events->constrain(width, height);
  return [sender frameRectForContentRect:NSMakeRect(0, 0, width, height)].size;
}

- (void)windowDidResize:(NSNotification *)notification {
  NSWindow *window = notification.object;
  const NSSize size = [window contentRectForFrameRect:window.frame].size;
  events->sized(int(size.width), int(size.height));
}
@end

namespace effetune::vst3host {
const Steinberg::FIDString kPlatformType = Steinberg::kPlatformTypeNSView;

namespace {
class MacWindow final : public Window {
public:
  MacWindow(NSWindow *window, EffeTuneEditorDelegate *delegate)
      : window_(window), delegate_(delegate) {}
  ~MacWindow() override {
    window_.delegate = nil;
    [window_ close];
    [window_ release];
    [delegate_ release];
  }

  void *handle() override { return (void *)window_.contentView; }

  void setClientSize(int width, int height) override {
    [window_ setContentSize:NSMakeSize(width, height)];
  }

  void front() override {
    if (!window_.visible)
      [window_ center];
    [NSApp activateIgnoringOtherApps:YES];
    [window_ makeKeyAndOrderFront:nil];
  }

  double scale() override { return 1; }

private:
  NSWindow *window_;
  EffeTuneEditorDelegate *delegate_;
};
} // namespace

void startEvents(std::atomic<std::uint64_t> &beats) {
  heartbeat = &beats;
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp finishLaunching];
  }
  // The common modes include those of modal panels and of window dragging, so the heartbeat
  // continues while a plug-in's dialog or a resize runs its own loop.
  CFRunLoopTimerRef timer = CFRunLoopTimerCreateWithHandler(
      nullptr, CFAbsoluteTimeGetCurrent(), 0.015, 0, 0,
      ^(CFRunLoopTimerRef) { heartbeat->fetch_add(1, std::memory_order_relaxed); });
  CFRunLoopAddTimer(CFRunLoopGetMain(), timer, kCFRunLoopCommonModes);
}

void waitEvents(std::chrono::milliseconds timeout) {
  @autoreleasepool {
    NSDate *until = [NSDate dateWithTimeIntervalSinceNow:double(timeout.count()) / 1000];
    for (NSEvent *event; (event = [NSApp nextEventMatchingMask:NSEventMaskAny
                                                     untilDate:until
                                                        inMode:NSDefaultRunLoopMode
                                                       dequeue:YES]);
         until = [NSDate distantPast])
      [NSApp sendEvent:event];
  }
}

void wakeEvents() {
  @autoreleasepool {
    NSEvent *event = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                        location:NSZeroPoint
                                   modifierFlags:0
                                       timestamp:0
                                    windowNumber:0
                                         context:nil
                                         subtype:0
                                           data1:0
                                           data2:0];
    [NSApp postEvent:event atStart:NO];
  }
}

bool windowsSupported() { return true; }

std::unique_ptr<Window> createWindow(const std::string &title, bool resizable,
                                     const Appearance &appearance, std::uint64_t,
                                     WindowEvents &events) {
  @autoreleasepool {
    NSWindowStyleMask style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable;
    if (resizable)
      style |= NSWindowStyleMaskResizable;
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1, 1)
                                                   styleMask:style
                                                     backing:NSBackingStoreBuffered
                                                       defer:NO];
    if (!window)
      return nullptr;
    window.releasedWhenClosed = NO;
    NSString *name = [NSString stringWithUTF8String:title.c_str()];
    window.title = name ? name : @"";
    // The frame and the background around the view follow EffeTune's theme.
    window.appearance =
        [NSAppearance appearanceNamed:appearance.dark ? NSAppearanceNameDarkAqua
                                                      : NSAppearanceNameAqua];
    window.backgroundColor = [NSColor colorWithSRGBRed:(appearance.background >> 16 & 0xFF) / 255.0
                                                 green:(appearance.background >> 8 & 0xFF) / 255.0
                                                  blue:(appearance.background & 0xFF) / 255.0
                                                 alpha:1];
    EffeTuneEditorDelegate *delegate = [[EffeTuneEditorDelegate alloc] init];
    delegate->events = &events;
    window.delegate = delegate;
    return std::make_unique<MacWindow>(window, delegate);
  }
}
} // namespace effetune::vst3host
