import Darwin
import Foundation
import UniformTypeIdentifiers

// WKWebView needs a secure, persistent origin for AudioWorklet, WASM and the library database.
// Bind before loading any page. Never navigate to another process if our port is occupied.
final class BundleServer {
    static let port: UInt16 = 18765
    static let origin = "http://127.0.0.1:\(port)"
    let token = UUID().uuidString
    private let root: URL
    private let clients = DispatchSemaphore(value: 16)
    private var listener: DispatchSourceRead?

    init(root: URL) { self.root = root.standardizedFileURL }

    func start() throws {
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = Self.port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(.EIO) }
        var flag: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &flag, socklen_t(MemoryLayout.size(ofValue: flag)))
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0, listen(fd, 16) == 0, fcntl(fd, F_SETFL, O_NONBLOCK) >= 0 else {
            close(fd)
            throw POSIXError(.EADDRINUSE)
        }
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: DispatchQueue(label: "EffeTune.bundle.listener"))
        source.setCancelHandler { close(fd) }
        source.setEventHandler { [weak self] in
            guard let self else { return }
            while true {
                let client = accept(fd, nil, nil)
                guard client >= 0 else { break }
                guard self.clients.wait(timeout: .now()) == .success else { close(client); continue }
                DispatchQueue.global(qos: .userInitiated).async {
                    defer { close(client); self.clients.signal() }
                    self.serve(client)
                }
            }
        }
        listener = source
        source.resume()
    }

    deinit { listener?.cancel() }

    private func serve(_ fd: Int32) {
        var flag: Int32 = 1
        var timeout = timeval(tv_sec: 10, tv_usec: 0)
        let timeoutSize = socklen_t(MemoryLayout.size(ofValue: timeout))
        _ = fcntl(fd, F_SETFL, 0)
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &flag, socklen_t(MemoryLayout.size(ofValue: flag)))
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, timeoutSize)
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, timeoutSize)

        var request = Data()
        var buffer = [UInt8](repeating: 0, count: 2048)
        let end = Data("\r\n\r\n".utf8)
        while request.range(of: end) == nil {
            let count = recv(fd, &buffer, buffer.count, 0)
            guard count > 0, request.count + count <= 16384 else { return }
            request.append(contentsOf: buffer.prefix(count))
        }
        let lines = String(decoding: request, as: UTF8.self).components(separatedBy: "\r\n")
        let parts = lines[0].components(separatedBy: " ")
        guard parts.count == 3, ["GET", "HEAD"].contains(parts[0]), parts[1].hasPrefix("/"),
              let url = URLComponents(string: parts[1]), url.host == nil else { return }
        var headers = [String: String]()
        for line in lines.dropFirst() {
            if line.isEmpty { break }
            guard let colon = line.firstIndex(of: ":") else { return }
            let name = line[..<colon].lowercased()
            guard headers[name] == nil else { return }
            headers[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let cookies = (headers["cookie"] ?? "").components(separatedBy: ";").map { $0.trimmingCharacters(in: .whitespaces) }
        guard headers["host"] == "127.0.0.1:\(Self.port)", cookies.contains("EffeTuneSession=\(token)"),
              headers["sec-fetch-site"] != "cross-site",
              headers["origin"].map({ $0 == Self.origin }) ?? true else {
            respond(fd, "403 Forbidden")
            return
        }
        let path = url.path
        let pcm = url.queryItems?.contains(URLQueryItem(name: "pcm", value: "1")) == true
        if (path == "/upnp-media" || path == "/subsonic/stream"),
           let raw = url.queryItems?.first(where: { $0.name == "stage" })?.value {
            guard let id = UUID(uuidString: raw) else { respond(fd, "400 Bad Request"); return }
            var original = url
            original.queryItems = url.queryItems?.filter { !["stage", "release", "pcm"].contains($0.name) }
            guard let source = original.string else { respond(fd, "400 Bad Request"); return }
            if url.queryItems?.contains(URLQueryItem(name: "release", value: "1")) == true {
                IOSPlaybackStages.shared.release(id, source: source)
                respond(fd, "204 No Content")
                return
            }
            let live = original.queryItems?.contains(URLQueryItem(name: "live", value: "1")) == true
            if !pcm && !live && parts[0] == "GET" && headers["range"] != nil {
                staged(fd, url: original, id: id, source: source, range: headers["range"])
                return
            }
        }
        if pcm && (path == "/upnp-media" || path == "/subsonic/stream") {
            do {
                let source = try IOSRemoteAudioFile { range, write in
                    if path == "/upnp-media" { IOSUPnP.shared.serve(url, head: false, range: range, write: write) }
                    else { IOSSubsonic.shared.serve(url, head: false, range: range, write: write) }
                }
                try file(fd, url: nil, head: parts[0] == "HEAD", range: headers["range"], media: true,
                         decoded: IOSPCMFile(file: source))
            } catch { respond(fd, "502 Bad Gateway") }
            return
        }
        if path == "/upnp-media" {
            IOSUPnP.shared.serve(url, head: parts[0] == "HEAD", range: headers["range"], write: { self.sendAll(fd, $0) })
            return
        }
        if path.hasPrefix("/subsonic/") {
            IOSSubsonic.shared.serve(url, head: parts[0] == "HEAD", range: headers["range"], write: { self.sendAll(fd, $0) })
            return
        }
        if path == "/media" {
            guard let uri = url.queryItems?.first(where: { $0.name == "uri" })?.value else { respond(fd, "400 Bad Request"); return }
            do {
                try IOSDocuments.shared.withFile(uri) {
                    try file(fd, url: $0, head: parts[0] == "HEAD", range: headers["range"], media: true,
                             decoded: pcm ? IOSPCMFile(url: $0) : nil)
                }
            } catch { respond(fd, "404 Not Found") }
            return
        }
        let pieces = path.split(separator: "/")
        guard !pieces.isEmpty, !pieces.contains(where: { $0.hasPrefix(".") || $0.contains("\\") }),
              !path.utf8.contains(0) else { respond(fd, "404 Not Found"); return }
        let target = root.appendingPathComponent(pieces.joined(separator: "/")).standardizedFileURL
        guard target.path.hasPrefix(root.path + "/") else { respond(fd, "404 Not Found"); return }
        do { try file(fd, url: target, head: parts[0] == "HEAD", range: headers["range"], media: false) }
        catch { respond(fd, "404 Not Found") }
    }

    private func staged(_ fd: Int32, url: URLComponents, id: UUID, source: String, range: String?) {
        let stages = IOSPlaybackStages.shared
        var sent = false, keep = false
        var acquired: IOSPlaybackStages.Lease?
        var output: FileHandle?
        defer {
            try? output?.close()
            if let acquired, !keep { stages.discard(acquired) }
        }
        do {
            let (lease, cached) = try stages.acquire(id, source: source)
            acquired = lease
            let local: URL
            if let cached { local = cached }
            else {
                var first = true
                let write: (Data) -> Bool = { part in
                    if first {
                        first = false
                        if let header = String(data: part, encoding: .utf8), header.hasPrefix("HTTP/1.1 200 ") {
                            do { output = try stages.newFile(lease, header: header); return true }
                            catch { return false }
                        }
                        // Make the next ordinary range available before this response reaches the player.
                        stages.discard(lease, cancel: false)
                        acquired = nil
                    }
                    if let output {
                        do { try stages.append(part, to: lease, file: output); return true }
                        catch { return false }
                    }
                    sent = true
                    return self.sendAll(fd, part)
                }
                let onTask: (URLSessionTask) -> Void = { stages.attach($0, to: lease) }
                let completed = url.path == "/upnp-media"
                    ? IOSUPnP.shared.serve(url, head: false, range: range, onTask: onTask, write: write)
                    : IOSSubsonic.shared.serve(url, head: false, range: range, onTask: onTask, write: write)
                if sent { return }
                guard completed, let file = output else { throw POSIXError(.EIO) }
                try file.close()
                output = nil
                local = try stages.finish(lease)
            }
            let permitted = url.path == "/upnp-media"
                ? IOSUPnP.shared.permitsStagedMedia(url)
                : IOSSubsonic.shared.permitsStagedMedia(url)
            guard permitted else { respond(fd, "403 Forbidden"); return }
            try file(fd, url: local, head: false, range: range, media: true, decoded: IOSPCMFile(url: local))
            keep = true
        } catch { if !sent { respond(fd, "502 Bad Gateway") } }
    }

    private func file(_ fd: Int32, url: URL?, head: Bool, range: String?, media: Bool, decoded: IOSPCMFile? = nil) throws {
        let handle: FileHandle?
        let size: UInt64
        if let decoded { handle = nil; size = decoded.size }
        else {
            guard let url, try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw POSIXError(.ENOENT) }
            let source = try FileHandle(forReadingFrom: url)
            handle = source
            size = try source.seekToEnd()
        }
        defer { try? handle?.close() }
        let bounds: Range<UInt64>
        if let range {
            guard let requested = Self.byteRange(range, size: size) else {
                respond(fd, "416 Range Not Satisfiable", fields: ["Content-Range: bytes */\(size)"])
                return
            }
            bounds = requested
        } else { bounds = 0..<size }
        let ext = url?.pathExtension.lowercased() ?? ""
        let known = ["js": "text/javascript", "mjs": "text/javascript", "wasm": "application/wasm", "json5": "text/plain",
                     "html": "text/html; charset=utf-8", "css": "text/css", "svg": "image/svg+xml"]
        var mime = decoded != nil ? "audio/wav" : known[ext] ?? UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        if media && !mime.hasPrefix("audio/") && !mime.hasPrefix("video/") { mime = "application/octet-stream" }
        let editor = !media && url == root.appendingPathComponent("remote.html").standardizedFileURL
        var fields = ["Content-Type: \(mime)", "Accept-Ranges: bytes", "Cache-Control: no-store",
                      "Referrer-Policy: no-referrer", "X-Content-Type-Options: nosniff",
                      "Cross-Origin-Resource-Policy: same-origin", editor ? "X-Frame-Options: SAMEORIGIN" : "X-Frame-Options: DENY"]
        if media {
            fields.append("Content-Security-Policy: sandbox; default-src 'none'")
        } else {
            // The bundled UI loads local plugin code and WASM. Never execute an internet script with bridge privileges.
            let ancestors = editor ? "'self'" : "'none'"
            fields.append("Content-Security-Policy: script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; object-src 'none'; base-uri 'none'; frame-ancestors \(ancestors)")
        }
        if range != nil { fields.append("Content-Range: bytes \(bounds.lowerBound)-\(bounds.upperBound - 1)/\(size)") }
        if !head { try handle?.seek(toOffset: bounds.lowerBound) }
        let length = bounds.upperBound - bounds.lowerBound
        guard respond(fd, range == nil ? "200 OK" : "206 Partial Content", fields: fields, length: length), !head else { return }
        if let decoded {
            // The headers are already on the wire. A failed decode ends this response early.
            try? decoded.stream(bounds) { sendAll(fd, $0) }
            return
        }
        guard let handle else { return }
        var remaining = length
        while remaining > 0 {
            guard let chunk = try? handle.read(upToCount: Int(min(65536, remaining))), !chunk.isEmpty,
                  sendAll(fd, chunk) else { return }
            remaining -= UInt64(chunk.count)
        }
    }

    static func byteRange(_ field: String, size: UInt64) -> Range<UInt64>? {
        guard field.hasPrefix("bytes="), size > 0 else { return nil }
        let parts = field.dropFirst(6).split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        if parts[0].isEmpty {
            guard let suffix = UInt64(parts[1]), suffix > 0 else { return nil }
            return (size - min(size, suffix))..<size
        }
        guard let first = UInt64(parts[0]), first < size else { return nil }
        if parts[1].isEmpty { return first..<size }
        guard let last = UInt64(parts[1]), last >= first else { return nil }
        return first..<(min(last, size - 1) + 1)
    }

    @discardableResult
    private func respond(_ fd: Int32, _ status: String, fields: [String] = [], length: UInt64 = 0) -> Bool {
        let lines = ["HTTP/1.1 \(status)", "Connection: close", "Content-Length: \(length)"] + fields + ["", ""]
        return sendAll(fd, Data(lines.joined(separator: "\r\n").utf8))
    }

    private func sendAll(_ fd: Int32, _ data: Data) -> Bool {
        data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return true }
            var offset = 0
            while offset < bytes.count {
                let count = send(fd, base.advanced(by: offset), bytes.count - offset, 0)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { return false }
                offset += count
            }
            return true
        }
    }
}
