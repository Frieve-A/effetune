import Foundation
import Network

// Read under the Files grant for the whole transfer, with one network write in flight.
enum IOSSharedMedia {
    static func relay(_ link: URLComponents, range: String?, head: Bool, artwork: Bool, origin: String?, socket: NWConnection, complete: @escaping () -> Void) {
        DispatchQueue.global(qos: .utility).async {
            defer { DispatchQueue.main.async(execute: complete) }
            var first = true
            let write: (Data) -> Bool = { bytes in
                var data = bytes
                if first {
                    first = false
                    guard let text = String(data: bytes, encoding: .ascii), text.hasSuffix("\r\n\r\n") else { return false }
                    var lines = text.components(separatedBy: "\r\n").filter { !$0.isEmpty && !$0.lowercased().hasPrefix("cross-origin-resource-policy:") }
                    lines.append("Vary: Origin")
                    if let origin { lines.append("Access-Control-Allow-Origin: " + origin) }
                    data = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
                }
                let done = DispatchSemaphore(value: 0)
                var success = false
                socket.send(content: data, completion: .contentProcessed { error in success = error == nil; done.signal() })
                return done.wait(timeout: .now() + 20) == .success && success
            }
            if link.path == "/upnp-media" { IOSUPnP.shared.serve(link, head: head, range: range, artwork: artwork, write: write) }
            else { IOSSubsonic.shared.serve(link, head: head, range: range, write: write) }
        }
    }
    static func stream(_ uri: String, mime: String, range: String?, head: Bool, origin: String?, socket: NWConnection,
                       complete: @escaping () -> Void) {
        DispatchQueue.global(qos: .utility).async {
            defer { DispatchQueue.main.async(execute: complete) }
            func write(_ data: Data) throws {
                let result = DispatchSemaphore(value: 0)
                var failed = false
                socket.send(content: data, completion: .contentProcessed { error in failed = error != nil; result.signal() })
                guard result.wait(timeout: .now() + 20) == .success, !failed else { throw IOSServiceError("unavailable") }
            }
            var started = false
            do {
                try IOSDocuments.shared.withFile(uri) { url in
                    let file = try FileHandle(forReadingFrom: url)
                    defer { try? file.close() }
                    let size = try file.seekToEnd()
                    let bounds: Range<UInt64>
                    if let range {
                        guard let parsed = BundleServer.byteRange(range, size: size) else {
                            started = true
                            try write(Data("HTTP/1.1 416 Range Not Satisfiable\r\nConnection: close\r\nContent-Range: bytes */\(size)\r\nContent-Length: 0\r\n\r\n".utf8))
                            return
                        }
                        bounds = parsed
                    } else { bounds = 0..<size }
                    var remaining = bounds.upperBound - bounds.lowerBound
                    var lines = ["HTTP/1.1 " + (range == nil ? "200 OK" : "206 Partial Content"), "Connection: close",
                        "Content-Type: " + mime, "Content-Length: \(remaining)", "Cache-Control: no-store", "Accept-Ranges: bytes",
                        "Content-Security-Policy: sandbox; default-src 'none'", "X-Content-Type-Options: nosniff", "Vary: Origin"]
                    if let origin { lines.append("Access-Control-Allow-Origin: " + origin) }
                    if range != nil { lines.append("Content-Range: bytes \(bounds.lowerBound)-\(bounds.upperBound - 1)/\(size)") }
                    try file.seek(toOffset: bounds.lowerBound)
                    started = true
                    try write(Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8))
                    while !head && remaining > 0 {
                        guard let part = try file.read(upToCount: Int(min(65536, remaining))), !part.isEmpty else { break }
                        try write(part)
                        remaining -= UInt64(part.count)
                    }
                }
            } catch {
                if !started { try? write(Data("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8)) }
            }
        }
    }
}
