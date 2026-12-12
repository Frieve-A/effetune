#include "device/device.h"
#import <AVFAudio/AVFAudio.h>
#import <AudioToolbox/AudioToolbox.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <numeric>

namespace effetune::audio {
namespace {
class RemoteIO final : public AudioDevice {
  DeviceCallbacks callbacks_;
  AudioUnit unit_{};
  AVAudioSession *session_ = AVAudioSession.sharedInstance;
  unsigned rate_{}, outputs_{}, inputs_{}, capacity_{};
  std::vector<unsigned> inputMap_, outputMap_;
  std::vector<float> captured_, inputPlanar_, outputPlanar_;
  bool running_{}, initialized_{};
  uint64_t position_{};
  std::string route_, inputRoute_;
  std::chrono::steady_clock::time_point pollAt_{};
  static std::string routeID(AVAudioSessionPortDescription *port) {
    return port.UID.UTF8String ?: "";
  }
  bool format(AudioUnitScope scope, unsigned element, unsigned channels) {
    const UInt32 width = channels * sizeof(float);
    AudioStreamBasicDescription desc{double(rate_),
                                     kAudioFormatLinearPCM,
                                     kAudioFormatFlagsNativeFloatPacked,
                                     width,
                                     1,
                                     width,
                                     channels,
                                     32,
                                     0};
    return !AudioUnitSetProperty(unit_, kAudioUnitProperty_StreamFormat, scope, element, &desc,
                                 sizeof(desc));
  }
  unsigned period() const {
    return std::max(1u, unsigned(std::lround(session_.IOBufferDuration * rate_)));
  }
  static OSStatus render(void *ref, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *stamp,
                         UInt32, UInt32 frames, AudioBufferList *out) noexcept {
    auto &self = *static_cast<RemoteIO *>(ref);
    if (!frames || frames > self.capacity_ || !out || out->mNumberBuffers != 1 ||
        !out->mBuffers[0].mData ||
        out->mBuffers[0].mDataByteSize < size_t(frames) * self.outputs_ * sizeof(float))
      return kAudio_ParamError;
    auto *dest = static_cast<float *>(out->mBuffers[0].mData);
    const size_t samples = size_t(frames) * self.outputs_;
    const auto now = std::chrono::steady_clock::now().time_since_epoch();
    DeviceClock clock{
        self.position_,
        static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(now).count())};
    self.position_ += frames;
    if (self.inputs_) {
      AudioBufferList input{
          1,
          {{self.inputs_, UInt32(frames * self.inputs_ * sizeof(float)), self.captured_.data()}}};
      if (AudioUnitRender(self.unit_, flags, stamp, 1, frames, &input) == noErr &&
          input.mBuffers[0].mDataByteSize >= frames * self.inputs_ * sizeof(float)) {
        for (size_t ch = 0; ch < self.inputMap_.size(); ++ch)
          for (unsigned i = 0; i < frames; ++i)
            self.inputPlanar_[ch * frames + i] =
                self.captured_[size_t(i) * self.inputs_ + self.inputMap_[ch]];
        self.callbacks_.capture(self.callbacks_.context,
                                {self.inputPlanar_.data(), self.inputMap_.size() * frames}, frames,
                                clock);
      }
    }
    self.callbacks_.render(self.callbacks_.context,
                           {self.outputPlanar_.data(), self.outputMap_.size() * frames}, {}, frames,
                           clock);
    std::fill_n(dest, samples, 0.f);
    for (size_t ch = 0; ch < self.outputMap_.size(); ++ch)
      for (unsigned i = 0; i < frames; ++i)
        dest[size_t(i) * self.outputs_ + self.outputMap_[ch]] = self.outputPlanar_[ch * frames + i];
    return noErr;
  }
  bool configureUnit() {
    AudioComponentDescription desc{kAudioUnitType_Output, kAudioUnitSubType_RemoteIO,
                                   kAudioUnitManufacturer_Apple};
    auto component = AudioComponentFindNext(nullptr, &desc);
    if (!component || AudioComponentInstanceNew(component, &unit_))
      return false;
    UInt32 input = inputs_ ? 1 : 0;
    AURenderCallbackStruct cb{render, this};
    if (AudioUnitSetProperty(unit_, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1,
                             &input, sizeof(input)) ||
        !format(kAudioUnitScope_Input, 0, outputs_) ||
        (input && !format(kAudioUnitScope_Output, 1, inputs_)) ||
        AudioUnitSetProperty(unit_, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0,
                             &cb, sizeof(cb)) ||
        AudioUnitInitialize(unit_))
      return false;
    initialized_ = true;
    UInt32 size = sizeof(capacity_);
    if (AudioUnitGetProperty(unit_, kAudioUnitProperty_MaximumFramesPerSlice,
                             kAudioUnitScope_Global, 0, &capacity_, &size) ||
        !capacity_ || capacity_ > 65536)
      return false;
    captured_.resize(size_t(capacity_) * inputs_);
    inputPlanar_.resize(size_t(capacity_) * inputMap_.size());
    outputPlanar_.resize(size_t(capacity_) * outputMap_.size());
    return true;
  }
  void dispose() {
    stop();
    if (initialized_)
      AudioUnitUninitialize(unit_);
    if (unit_)
      AudioComponentInstanceDispose(unit_);
    initialized_ = false;
    unit_ = nullptr;
  }

public:
  explicit RemoteIO(DeviceCallbacks callbacks) : callbacks_(callbacks) {}
  ~RemoteIO() override { close(); }
  DeviceError list(DeviceList &result) override {
    @autoreleasepool {
      result.backend = "coreaudio";
      auto *port = session_.currentRoute.outputs.firstObject;
      if (!port)
        return DeviceError::Unavailable;
      unsigned channels = unsigned(
          std::max(session_.outputNumberOfChannels, session_.maximumOutputNumberOfChannels));
      result.outputs.push_back(
          {routeID(port), port.portName.UTF8String ?: "Output", channels, true});
      for (AVAudioSessionPortDescription *input in session_.availableInputs)
        result.inputs.push_back({routeID(input), input.portName.UTF8String ?: "Input",
                                 unsigned(input.channels.count),
                                 [input.UID isEqual:session_.currentRoute.inputs.firstObject.UID]});
      return DeviceError::None;
    }
  }
  DeviceError openOutput(const DeviceRequest &request, DeviceStreamFormat &result) override {
    @autoreleasepool {
      dispose();
      unsigned width = unsigned(request.selection.channels.size());
      if (width && width <= session_.maximumOutputNumberOfChannels &&
          width != session_.outputNumberOfChannels)
        [session_ setPreferredOutputNumberOfChannels:width error:nil];
      outputs_ = unsigned(session_.outputNumberOfChannels);
      rate_ = unsigned(std::lround(session_.sampleRate));
      if (!outputs_ || outputs_ > 64 || rate_ < 8000)
        return DeviceError::Unavailable;
      outputMap_ = request.selection.channels;
      std::erase_if(outputMap_, [&](unsigned ch) { return ch >= outputs_; });
      if (outputMap_.empty() || outputMap_.size() > 16)
        return DeviceError::UnsupportedFormat;
      inputs_ = 0;
      inputMap_.clear();
      route_ = routeID(session_.currentRoute.outputs.firstObject);
      result = {rate_,
                outputs_,
                unsigned(outputMap_.size()),
                period(),
                unsigned(std::lround(session_.outputLatency * rate_)),
                false,
                period()};
      return DeviceError::None;
    }
  }
  DeviceError replaceInput(const DeviceRequest *request, DeviceStreamFormat &result) override {
    @autoreleasepool {
      if (request && request->selection.id == systemAudioId)
        return DeviceError::Unavailable;
      const bool resume = running_;
      dispose();
      inputs_ = 0;
      inputMap_.clear();
      result = {};
      DeviceError status = DeviceError::None;
      if (request) {
        if (AVAudioApplication.sharedInstance.recordPermission !=
            AVAudioApplicationRecordPermissionGranted)
          status = DeviceError::Permission;
        else {
          NSError *error = nil;
          if (![session_.category isEqual:AVAudioSessionCategoryPlayAndRecord])
            [session_ setCategory:AVAudioSessionCategoryPlayAndRecord
                             mode:AVAudioSessionModeMeasurement
                          options:AVAudioSessionCategoryOptionDefaultToSpeaker |
                                  AVAudioSessionCategoryOptionAllowBluetooth |
                                  AVAudioSessionCategoryOptionAllowBluetoothA2DP |
                                  AVAudioSessionCategoryOptionAllowAirPlay
                            error:&error];
          AVAudioSessionPortDescription *preferred = nil;
          if (request->selection.id != "default") {
            for (AVAudioSessionPortDescription *port in session_.availableInputs)
              if (routeID(port) == request->selection.id) {
                preferred = port;
                break;
              }
            if (!preferred)
              status = DeviceError::Unavailable;
          }
          if (!error && status == DeviceError::None &&
              [session_ setPreferredInput:preferred error:&error] &&
              [session_ setActive:YES error:&error]) {
            inputs_ = unsigned(session_.inputNumberOfChannels);
            inputMap_ = request->selection.channels;
            if (inputMap_.empty()) {
              inputMap_.resize(std::min(inputs_, 16u));
              std::iota(inputMap_.begin(), inputMap_.end(), 0u);
            }
            if (!inputs_ || inputs_ > 64 ||
                std::any_of(inputMap_.begin(), inputMap_.end(),
                            [&](unsigned n) { return n >= inputs_; }))
              status = DeviceError::Unavailable;
          } else
            status = DeviceError::Unavailable;
        }
      } else if ([session_.category isEqual:AVAudioSessionCategoryPlayAndRecord]) {
        [session_ setCategory:AVAudioSessionCategoryPlayback
                         mode:AVAudioSessionModeDefault
                      options:0
                        error:nil];
      }
      if (status != DeviceError::None) {
        inputs_ = 0;
        inputMap_.clear();
      }
      if (resume && start() != DeviceError::None)
        return DeviceError::Unavailable;
      inputRoute_ = routeID(session_.currentRoute.inputs.firstObject);
      if (inputs_)
        result = {rate_,
                  inputs_,
                  unsigned(inputMap_.size()),
                  period(),
                  unsigned(std::lround(session_.inputLatency * rate_)),
                  false,
                  period()};
      return status;
    }
  }
  // iOS can stop RemoteIO without a matching stop request from the engine.
  bool outputStopped() const noexcept override {
    if (!unit_)
      return true;
    UInt32 active = 0, size = sizeof(active);
    return AudioUnitGetProperty(unit_, kAudioOutputUnitProperty_IsRunning, kAudioUnitScope_Global, 0,
                                &active, &size) == noErr && !active;
  }
  DeviceError start() override {
    if (running_)
      return DeviceError::None;
    if (!unit_ && !configureUnit()) {
      dispose();
      return DeviceError::Unavailable;
    }
    if (AudioOutputUnitStart(unit_)) {
      dispose();
      return DeviceError::Unavailable;
    }
    running_ = true;
    return DeviceError::None;
  }
  void stop() noexcept override {
    if (running_)
      AudioOutputUnitStop(unit_);
    running_ = false;
  }
  void close() noexcept override {
    dispose();
    outputs_ = inputs_ = 0;
  }
  void poll() noexcept override {
    const auto now = std::chrono::steady_clock::now();
    if (!running_ || now < pollAt_)
      return;
    pollAt_ = now + std::chrono::milliseconds(250);
    @autoreleasepool {
      if (rate_ != std::lround(session_.sampleRate) ||
          outputs_ != session_.outputNumberOfChannels ||
          route_ != routeID(session_.currentRoute.outputs.firstObject) ||
          (inputs_ && inputs_ != session_.inputNumberOfChannels))
        callbacks_.reset(callbacks_.context, DeviceDirection::Output,
                         DeviceResetReason::FormatChanged);
      else if (inputs_ && inputRoute_ != routeID(session_.currentRoute.inputs.firstObject))
        callbacks_.reset(callbacks_.context, DeviceDirection::Input, DeviceResetReason::Rerouted);
    }
  }
};
} // namespace
std::unique_ptr<AudioDevice> makeIOSAudioDevice(DeviceCallbacks callbacks) {
  return std::make_unique<RemoteIO>(callbacks);
}
} // namespace effetune::audio
