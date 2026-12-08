#import "OpenHomeRuntime.h"
#include "runtime.h"
#include <condition_variable>
#include <deque>
#include <istream>
#include <memory>
#include <mutex>
#include <ostream>
#include <streambuf>

namespace {
// Run the existing sidecar protocol in-process. Its device providers already
// serialize writes. Input never blocks UIKit, and stop wakes the parser on EOF.
class Input final : public std::streambuf {
public:
    bool push(std::string line) {
        std::lock_guard<std::mutex> lock(mutex_);
        if (stopped_ || lines_.size() >= 64 || line.size() > effetune::openhome::kMaxProtocolLineBytes)
            return false;
        line.push_back('\n');
        lines_.push_back(std::move(line));
        changed_.notify_one();
        return true;
    }
    void stop() {
        std::lock_guard<std::mutex> lock(mutex_);
        stopped_ = true;
        lines_.clear();
        changed_.notify_one();
    }
protected:
    int_type underflow() override {
        std::unique_lock<std::mutex> lock(mutex_);
        changed_.wait(lock, [this] { return stopped_ || !lines_.empty(); });
        if (stopped_) return traits_type::eof();
        current_ = std::move(lines_.front());
        lines_.pop_front();
        setg(current_.data(), current_.data(), current_.data() + current_.size());
        return traits_type::to_int_type(*gptr());
    }
private:
    std::mutex mutex_;
    std::condition_variable changed_;
    std::deque<std::string> lines_;
    std::string current_;
    bool stopped_ = false;
};

class Output final : public std::streambuf {
public:
    explicit Output(void (^callback)(NSString *)) : callback_([callback copy]) {}
protected:
    int_type overflow(int_type value) override {
        if (traits_type::eq_int_type(value, traits_type::eof())) return traits_type::not_eof(value);
        const char c = traits_type::to_char_type(value);
        if (c == '\n') {
            @autoreleasepool {
                NSString *line = [[NSString alloc] initWithBytes:line_.data() length:line_.size() encoding:NSUTF8StringEncoding];
                if (line) callback_(line);
            }
            line_.clear();
        } else if (line_.size() < effetune::openhome::kMaxProtocolLineBytes) line_.push_back(c);
        else return traits_type::eof();
        return value;
    }
private:
    void (^callback_)(NSString *);
    std::string line_;
};
}

@implementation OpenHomeRuntime {
    std::shared_ptr<Input> _input;
}
- (instancetype)initWithOutput:(void (^)(NSString *))output ended:(void (^)(void))ended {
    self = [super init];
    if (!self) return nil;
    static dispatch_queue_t runtimeQueue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ runtimeQueue = dispatch_queue_create("com.frieve.effetune.openhome", DISPATCH_QUEUE_SERIAL); });
    _input = std::make_shared<Input>();
    auto buffer = _input;
    dispatch_async(runtimeQueue, ^{
        @autoreleasepool {
            try {
                Output sink(output);
                std::istream source(buffer.get());
                std::ostream destination(&sink);
                effetune::openhome::ProtocolBridge bridge(destination);
                (void)effetune::openhome::RunSidecar(bridge, source, false);
            } catch (const std::exception &error) {
                NSLog(@"OpenHome service stopped: %s", error.what());
            } catch (...) { NSLog(@"OpenHome service stopped."); }
            buffer->stop();
            ended();
        }
    });
    return self;
}
- (BOOL)writeLine:(NSString *)line {
    auto text = line.UTF8String;
    return text && _input->push(text);
}
- (void)stop { _input->stop(); }
- (void)dealloc { if (_input) _input->stop(); }
@end
