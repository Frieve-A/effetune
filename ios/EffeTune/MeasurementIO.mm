#import "MeasurementIO.h"
#import <AudioToolbox/AudioToolbox.h>
#include "app/measurement.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

using namespace effetune::audio;

namespace {
struct Duplex {
    AudioUnit unit{};
    Measurement measurement;
    unsigned inputs{}, outputs{}, deviceOutputs{}, selectedCount{}, capacity{};
    std::array<unsigned, 2> selected{};
    std::vector<float> input, capture, playback;

    void stop() {
        if (!unit) return;
        AudioOutputUnitStop(unit);
        AudioUnitUninitialize(unit);
        AudioComponentInstanceDispose(unit);
        unit = nullptr;
    }
    ~Duplex() { stop(); }

    static OSStatus render(void *ref, AudioUnitRenderActionFlags *flags, const AudioTimeStamp *stamp,
                           UInt32, UInt32 frames, AudioBufferList *out) noexcept {
        auto &io = *static_cast<Duplex *>(ref);
        if (!out || !frames || out->mNumberBuffers != 1 || frames > io.capacity ||
            !out->mBuffers[0].mData || out->mBuffers[0].mDataByteSize < frames * io.deviceOutputs * sizeof(float)) {
            io.measurement.deviceReset();
            return kAudio_ParamError;
        }
        auto *dest = static_cast<float *>(out->mBuffers[0].mData);
        AudioBufferList in{1, {{io.inputs, static_cast<UInt32>(frames * io.inputs * sizeof(float)), io.input.data()}}};
        const auto result = AudioUnitRender(io.unit, flags, stamp, 1, frames, &in);
        if (result || !(stamp->mFlags & kAudioTimeStampSampleTimeValid) ||
            in.mBuffers[0].mDataByteSize < frames * io.inputs * sizeof(float)) {
            io.measurement.interrupt();
            std::fill_n(dest, size_t(frames) * io.deviceOutputs, 0.f);
            return result;
        }
        // RemoteIO may use negative sample positions during preroll.
        DeviceClock clock{static_cast<uint64_t>(static_cast<int64_t>(stamp->mSampleTime)) ^ (uint64_t{1} << 63)};
        const auto outputSize = size_t(frames) * io.outputs;
        io.measurement.render({io.playback.data(), outputSize}, frames, clock);
        for (unsigned i = 0; i < frames; ++i) {
            for (unsigned ch = 0; ch < io.deviceOutputs; ++ch)
                dest[size_t(i) * io.deviceOutputs + ch] = ch < io.outputs ? io.playback[size_t(ch) * frames + i] : 0.f;
            for (unsigned ch = 0; ch < io.selectedCount; ++ch)
                io.capture[size_t(ch) * frames + i] = io.input[size_t(i) * io.inputs + io.selected[ch]];
        }
        io.measurement.capture({io.capture.data(), size_t(frames) * io.selectedCount}, frames, clock);
        return noErr;
    }
    bool setFormat(AudioUnitScope scope, UInt32 bus, unsigned channels, double rate) {
        const UInt32 width = channels * sizeof(float);
        AudioStreamBasicDescription format{rate, kAudioFormatLinearPCM, kAudioFormatFlagsNativeFloatPacked,
                                           width, 1, width, channels, 32, 0};
        return !AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, scope, bus, &format, sizeof(format));
    }

    bool open(unsigned rate, unsigned deviceRate) {
        AudioComponentDescription desc{kAudioUnitType_Output, kAudioUnitSubType_RemoteIO, kAudioUnitManufacturer_Apple};
        const auto component = AudioComponentFindNext(nullptr, &desc);
        if (!component || AudioComponentInstanceNew(component, &unit)) return false;
        UInt32 enable = 1;
        AURenderCallbackStruct callback{render, this};
        if (AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &enable, sizeof(enable)) ||
            !setFormat(kAudioUnitScope_Output, 1, inputs, deviceRate) ||
            !setFormat(kAudioUnitScope_Input, 0, deviceOutputs, deviceRate) ||
            AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &callback, sizeof(callback)) ||
            AudioUnitInitialize(unit)) return false;
        UInt32 length = sizeof(capacity);
        if (AudioUnitGetProperty(unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global,
                                 0, &capacity, &length) || !capacity || capacity > 65536) return false;
        input.resize(size_t(capacity) * inputs);
        capture.resize(size_t(capacity) * selectedCount);
        playback.resize(size_t(capacity) * outputs);
        measurement.configure(rate, {deviceRate, outputs, outputs}, {deviceRate, inputs, selectedCount, 0, 0, true});
        measurement.beginDeviceSession();
        return !AudioOutputUnitStart(unit);
    }
};
}

@implementation MeasurementIO {
    Duplex _io;
}
- (BOOL)openAtRate:(unsigned)rate deviceRate:(unsigned)deviceRate inputChannels:(unsigned)inputs
          selected:(NSArray<NSNumber *> *)indices outputChannels:(unsigned)outputs deviceOutputs:(unsigned)deviceOutputs {
    if (_io.unit || inputs < 1 || inputs > 64 || outputs < 1 || outputs > 16 ||
        deviceOutputs < outputs || deviceOutputs > 64 || indices.count < 1 || indices.count > 2) return NO;
    _io.inputs = inputs;
    _io.outputs = outputs;
    _io.deviceOutputs = deviceOutputs;
    _io.selectedCount = static_cast<unsigned>(indices.count);
    for (unsigned i = 0; i < indices.count; ++i) {
        _io.selected[i] = indices[i].unsignedIntValue;
        if (_io.selected[i] >= inputs) return NO;
    }
    try { if (_io.open(rate, deviceRate)) return YES; }
    catch (const std::exception &e) { NSLog(@"Measurement open failed: %s", e.what()); }
    _io.stop();
    return NO;
}
- (void)stop { _io.stop(); }
- (NSDictionary *)perform:(NSString *)command payload:(NSDictionary *)p {
    if (!_io.unit) return nil;
    auto &m = _io.measurement;
    try {
        if ([command isEqualToString:@"measurementBegin"]) {
            if (!m.begin([p[@"excitationFrames"] unsignedIntValue], [p[@"captureFrames"] unsignedIntValue],
                         [p[@"loop"] boolValue], [p[@"overloadPeak"] floatValue], [p[@"overloadTailFrames"] unsignedIntValue])) return nil;
            return @{@"state": @"ready"};
        }
        if ([command isEqualToString:@"measurementChunk"]) {
            NSData *bytes = [[NSData alloc] initWithBase64EncodedString:p[@"pcm"] options:0];
            if (!bytes || !m.chunk([p[@"offset"] unsignedIntValue], {static_cast<const uint8_t *>(bytes.bytes), bytes.length})) return nil;
            return @{};
        }
        if ([command isEqualToString:@"measurementStart"]) {
            // Start both halves on a common callback boundary, including the capture preroll.
            if (AudioOutputUnitStop(_io.unit) || !m.start() || AudioOutputUnitStart(_io.unit)) return nil;
            return @{@"state": @"running"};
        }
        if ([command isEqualToString:@"measurementStatus"]) {
            const auto state = m.state();
            return @{@"status": state == Measurement::State::Complete ? @"complete" :
                    state == Measurement::State::Failed ? @"failed" : @"running",
                    @"reason": m.deviceLost() ? @"deviceLost" : @"interrupted",
                    @"overloadStopped": @(m.overloadStopped()), @"inputPeak": @(m.takePeak())};
        }
        if ([command isEqualToString:@"measurementRead"]) {
            const unsigned offset = [p[@"offset"] unsignedIntValue], frames = [p[@"frames"] unsignedIntValue];
            if (frames > 65536) return nil;
            const auto recording = m.read(offset, frames);
            if (recording.empty()) return nil;
            NSData *bytes = [NSData dataWithBytes:recording.data() length:recording.size_bytes()];
            return @{@"offset": @(offset), @"frames": @(frames), @"pcm": [bytes base64EncodedStringWithOptions:0],
                     @"captureStartFrame": @0, @"playbackStartFrame": @(m.playbackStartFrame().value())};
        }
        if ([command isEqualToString:@"measurementCancel"]) { m.cancel(); return @{@"state": @"open"}; }
    } catch (const std::exception &e) { NSLog(@"Measurement command failed: %s", e.what()); }
    return nil;
}
@end
