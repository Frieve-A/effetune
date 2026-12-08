#import "IOSNativeEngine.h"
#include "EmbeddedEngine.h"
#include <condition_variable>
#include <deque>
#include <mutex>
#include <thread>

using namespace effetune::audio;
namespace {
using Output = void (^)(NSString *, NSDictionary *, NSString *);
struct Port final : EmbeddedEnginePort {
  std::mutex lock;
  std::condition_variable wake;
  std::deque<Frame> queue;
  size_t queuedBytes{};
  bool stopped{};
  Output output;

  explicit Port(Output sink) : output([sink copy]) {}
  bool put(Frame item) {
    std::lock_guard guard(lock);
    // A single large asset may be queued by itself; small PCM producers must
    // respect backpressure while that asset is being applied.
    if (stopped || queue.size() >= 512 ||
        (queuedBytes && queuedBytes + item.attachment.size() > 64 * 1024 * 1024))
      return false;
    queuedBytes += item.attachment.size();
    queue.push_back(std::move(item));
    wake.notify_one();
    return true;
  }
  bool read(Frame &frame) override {
    std::unique_lock guard(lock);
    wake.wait(guard, [&] { return stopped || !queue.empty(); });
    if (stopped)
      return false;
    queuedBytes -= queue.front().attachment.size();
    frame = std::move(queue.front());
    queue.pop_front();
    return true;
  }
  void write(const Frame &frame) override {
    @autoreleasepool {
      const auto text = frame.message.Serialize();
      NSData *data = [NSData dataWithBytes:text.data() length:text.size()];
      NSDictionary *message = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
      if (![message isKindOfClass:NSDictionary.class])
        return;
      // The in-process pair implements the protocol handshake here, before
      // the renderer submits its first session command.
      if ([message[@"type"] isEqual:@"hello"])
        return;
      NSString *base64 = frame.attachment.empty() ? nil
                                                  : [[NSData dataWithBytes:frame.attachment.data()
                                                                    length:frame.attachment.size()]
                                                        base64EncodedStringWithOptions:0];
      output(frame.kind == FrameKind::Telemetry ? @"telemetry"
             : frame.kind == FrameKind::Network ? @"network"
                                                : @"control",
             message, base64);
    }
  }
  void close() noexcept override {
    std::lock_guard guard(lock);
    stopped = true;
    queue.clear();
    queuedBytes = 0;
    wake.notify_all();
  }
};
} // namespace

@implementation IOSNativeEngine {
  std::shared_ptr<Port> _port;
  std::thread _worker;
}
- (instancetype)initPhysical:(BOOL)physical output:(Output)output ended:(void (^)(BOOL))ended {
  self = [super init];
  if (self) {
    _port = std::make_shared<Port>(output);
    _port->put({FrameKind::Control, JsonValue::Object{{"type", "hello"}, {"version", 1.0}}, {}});
    void (^completion)(BOOL) = [ended copy];
    _worker = std::thread([port = _port, physical, completion] {
      @autoreleasepool {
        auto failed = runEmbeddedEngine(*port, physical) != 0;
        port->close();
        completion(failed);
      }
    });
  }
  return self;
}
- (BOOL)sendKind:(NSString *)kind message:(NSDictionary *)message attachment:(NSData *)attachment {
  if (!_port)
    return NO;
  @autoreleasepool {
    NSData *json = [NSJSONSerialization dataWithJSONObject:message options:0 error:nil];
    if (!json || !json.length)
      return NO;
    try {
      auto fields = JsonValue::Parse({static_cast<const char *>(json.bytes), json.length});
      const bool feed =
          ([kind isEqual:@"feed"] || [kind isEqual:@"file"]) && [message[@"type"] isEqual:@"feed"];
      Frame frame{feed ? FrameKind::Feed : FrameKind::Control, std::move(fields), {}};
      if (attachment.length) {
        auto bytes = static_cast<const uint8_t *>(attachment.bytes);
        frame.attachment.assign(bytes, bytes + attachment.length);
      }
      return _port->put(std::move(frame));
    } catch (const std::exception &e) {
      NSLog(@"EffeTune native engine message rejected: %s", e.what());
      return NO;
    }
  }
}
- (void)stop {
  if (_port)
    _port->close();
}
- (void)waitUntilStopped {
  if (_worker.joinable())
    _worker.join();
}
- (void)dealloc {
  [self stop];
  if (_worker.joinable())
    _worker.join();
}
@end
