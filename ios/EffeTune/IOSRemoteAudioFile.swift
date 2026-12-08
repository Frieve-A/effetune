import AudioToolbox
import AVFAudio
import Foundation

// Reads only from an existing authorized media proxy. The proxy owns authentication,
// redirects and address checks; Core Audio receives bytes and never an upstream URL.
final class IOSRemoteAudioFile: IOSPCMAudioFile {
    typealias Serve = (_ range: String, _ write: @escaping (Data) -> Bool) -> Void

    private final class Source {
        let serve: Serve
        var size: Int64 = 0
        var start: Int64 = 0
        var buffer = Data()

        init(_ serve: @escaping Serve) throws {
            self.serve = serve
            try fetch(0, 1)
        }

        func fetch(_ offset: Int64, _ count: Int) throws {
            var accepted = false
            var received = Data()
            let last = offset + Int64(count - 1)
            serve("bytes=\(offset)-\(last)") { part in
                if !accepted {
                    // Both media proxies send sanitized HTTP headers in their first write.
                    guard part.count <= 16384, let header = String(data: part, encoding: .utf8),
                          header.hasPrefix("HTTP/1.1 206 "), header.hasSuffix("\r\n\r\n"),
                          let field = header.components(separatedBy: "\r\n").first(where: {
                              $0.lowercased().hasPrefix("content-range: bytes ")
                          }) else { return false }
                    let span = field.dropFirst("Content-Range: bytes ".count).split(separator: "/")
                    guard span.count == 2, span[0] == "\(offset)-\(last)", let size = Int64(span[1]),
                          size > last, self.size == 0 || self.size == size else { return false }
                    self.size = size
                    accepted = true
                    return true
                }
                guard part.count <= count - received.count else { accepted = false; return false }
                received.append(part)
                return true
            }
            guard accepted, received.count == count else { throw POSIXError(.EIO) }
            start = offset
            buffer = received
        }

        func read(_ position: Int64, _ requested: UInt32, into destination: UnsafeMutableRawPointer) throws -> UInt32 {
            guard position >= 0 else { throw POSIXError(.EINVAL) }
            var written = 0
            let count = Int(min(Int64(requested), max(0, size - position)))
            while written < count {
                let offset = position + Int64(written)
                if offset < start || offset - start >= buffer.count {
                    try fetch(offset, Int(min(131072, size - offset)))
                }
                let from = Int(offset - start)
                let length = min(count - written, buffer.count - from)
                buffer.copyBytes(to: destination.advanced(by: written).assumingMemoryBound(to: UInt8.self),
                                 from: from..<(from + length))
                written += length
            }
            return UInt32(written)
        }
    }

    private let source: Source
    private var file: AudioFileID?
    private var decoder: ExtAudioFileRef?
    private(set) var processingFormat: AVAudioFormat
    private(set) var length: AVAudioFramePosition = 0

    init(serve: @escaping Serve) throws {
        source = try Source(serve)
        processingFormat = AVAudioFormat()
        let status = AudioFileOpenWithCallbacks(Unmanaged.passUnretained(source).toOpaque(), { context, offset, count, dest, actual in
            do {
                actual.pointee = try Unmanaged<Source>.fromOpaque(context).takeUnretainedValue().read(offset, count, into: dest)
                return noErr
            } catch { actual.pointee = 0; return kAudioFileUnspecifiedError }
        }, nil, { Unmanaged<Source>.fromOpaque($0).takeUnretainedValue().size }, nil, kAudioFileFLACType, &file)
        guard status == noErr, let file, ExtAudioFileWrapAudioFileID(file, false, &decoder) == noErr,
              let decoder else { throw POSIXError(.EIO) }
        var original = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout.size(ofValue: original))
        guard ExtAudioFileGetProperty(decoder, kExtAudioFileProperty_FileDataFormat, &size, &original) == noErr,
              original.mFormatID == kAudioFormatFLAC,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: original.mSampleRate,
                                         channels: original.mChannelsPerFrame, interleaved: true) else { throw POSIXError(.EINVAL) }
        processingFormat = format
        size = UInt32(MemoryLayout.size(ofValue: length))
        guard ExtAudioFileGetProperty(decoder, kExtAudioFileProperty_FileLengthFrames, &size, &length) == noErr,
              ExtAudioFileSetProperty(decoder, kExtAudioFileProperty_ClientDataFormat,
                                      UInt32(MemoryLayout<AudioStreamBasicDescription>.size), format.streamDescription) == noErr
        else { throw POSIXError(.EIO) }
    }

    func seek(to position: AVAudioFramePosition) throws {
        guard let decoder, ExtAudioFileSeek(decoder, position) == noErr else { throw POSIXError(.EIO) }
    }

    func read(into buffer: AVAudioPCMBuffer, frameCount: AVAudioFrameCount) throws {
        var count = frameCount
        buffer.frameLength = frameCount
        guard let decoder, ExtAudioFileRead(decoder, &count, buffer.mutableAudioBufferList) == noErr else { throw POSIXError(.EIO) }
        buffer.frameLength = count
    }

    deinit {
        if let decoder { ExtAudioFileDispose(decoder) }
        if let file { AudioFileClose(file) }
    }
}
