import AVFAudio
import Foundation

protocol IOSPCMAudioFile {
    var processingFormat: AVAudioFormat { get }
    var length: AVAudioFramePosition { get }
    func seek(to position: AVAudioFramePosition) throws
    func read(into buffer: AVAudioPCMBuffer, frameCount: AVAudioFrameCount) throws
}

extension AVAudioFile: IOSPCMAudioFile {
    func seek(to position: AVAudioFramePosition) throws { framePosition = position }
}

// A seekable WAVE view of a document or an authorized media stream. Only the requested frames
// are decoded. The existing player handles CUE offsets, resampling and FileFifo.
final class IOSPCMFile {
    private let file: IOSPCMAudioFile
    private let header: Data
    private let frameBytes: UInt64
    let size: UInt64

    convenience init(url: URL) throws {
        try self.init(file: AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: true))
    }

    init(file: IOSPCMAudioFile) throws {
        self.file = file
        let format = file.processingFormat
        let channels = format.channelCount
        let rate = format.sampleRate
        guard channels >= 1, channels <= 32, rate >= 1, rate <= 768_000, rate.rounded() == rate,
              file.length > 0, format.isInterleaved else { throw POSIXError(.EINVAL) }
        frameBytes = UInt64(channels) * 4
        let (audioBytes, overflow) = UInt64(file.length).multipliedReportingOverflow(by: frameBytes)
        guard !overflow, audioBytes <= UInt64(Int64.max) - 80 else { throw POSIXError(.EFBIG) }
        let large = audioBytes + 36 > UInt64(UInt32.max)
        var data = Data()
        func tag(_ value: String) { data.append(contentsOf: value.utf8) }
        func number<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        tag(large ? "RF64" : "RIFF")
        number(large ? UInt32.max : UInt32(audioBytes + 36))
        tag("WAVE")
        if large {
            tag("ds64")
            number(UInt32(28))
            number(audioBytes + 72)
            number(audioBytes)
            number(UInt64(file.length))
            number(UInt32(0))
        }
        tag("fmt ")
        number(UInt32(16))
        number(UInt16(3))
        number(UInt16(channels))
        number(UInt32(rate))
        number(UInt32(rate) * UInt32(frameBytes))
        number(UInt16(frameBytes))
        number(UInt16(32))
        tag("data")
        number(large ? UInt32.max : UInt32(audioBytes))
        header = data
        size = UInt64(data.count) + audioBytes
    }

    func stream(_ range: Range<UInt64>, write: (Data) -> Bool) throws {
        let headerEnd = UInt64(header.count)
        if range.lowerBound < headerEnd {
            let end = min(range.upperBound, headerEnd)
            guard write(header.subdata(in: Int(range.lowerBound)..<Int(end))) else { return }
        }
        guard range.upperBound > headerEnd else { return }
        let start = max(range.lowerBound, headerEnd) - headerEnd
        var skip = Int(start % frameBytes)
        var remaining = range.upperBound - max(range.lowerBound, headerEnd)
        try file.seek(to: AVAudioFramePosition(start / frameBytes))
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096) else {
            throw POSIXError(.ENOMEM)
        }
        while remaining > 0 {
            let needed = (remaining + UInt64(skip) + frameBytes - 1) / frameBytes
            try file.read(into: buffer, frameCount: AVAudioFrameCount(min(4096, needed)))
            guard let bytes = buffer.audioBufferList.pointee.mBuffers.mData,
                  Int(buffer.frameLength) * Int(frameBytes) > skip else { throw POSIXError(.EIO) }
            let count = Int(min(remaining, UInt64(Int(buffer.frameLength) * Int(frameBytes) - skip)))
            guard write(Data(bytes: bytes.advanced(by: skip), count: count)) else { return }
            remaining -= UInt64(count)
            skip = 0
        }
    }
}
