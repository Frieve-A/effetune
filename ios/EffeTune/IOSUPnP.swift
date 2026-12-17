import CryptoKit
import Darwin
import Foundation

final class IOSUPnP {
    static let shared = IOSUPnP()
    private let key = SymmetricKey(size: .bits256)
    private let control = OperationQueue()
    private var search: DispatchSourceRead?
    private var retry: DispatchSourceTimer?
    private var socket: Int32 = -1
    private init() { control.maxConcurrentOperationCount = 4 }

    static func privateAddress(_ value: String) -> Bool {
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        let numbers = parts.compactMap { UInt8($0) }
        guard numbers.count == 4, numbers.map(String.init).joined(separator: ".") == value else { return false }
        return numbers[0] == 10 || (numbers[0] == 192 && numbers[1] == 168)
            || (numbers[0] == 172 && (16...31).contains(numbers[1]))
    }

    func http(_ args: [String: Any]) async throws -> [String: Any] {
        let endpoint = try IOSNetworkRoute.endpoint(args["url"])
        let peer = args["address"] as? String
        var request = URLRequest(url: endpoint)
        request.allowsCellularAccess = false
        if let method = args["method"], method as? String != "GET" {
            guard method as? String == "POST", let headers = args["headers"] as? [String: String],
                  let action = headers["SOAPAction"], action.hasPrefix("\"urn:"), action.hasSuffix("\""),
                  action.utf8.count <= 512, action.utf8.allSatisfy({ (32...126).contains($0) }),
                  let body = args["body"] as? String, body.utf8.count <= 1024 * 1024 else { throw HostError.invalid }
            request.httpMethod = "POST"
            request.setValue("text/xml; charset=utf-8", forHTTPHeaderField: "Content-Type")
            request.setValue(action, forHTTPHeaderField: "SOAPAction")
            request.httpBody = Data(body.utf8)
        }
        let operation = request
        return try await withCheckedThrowingContinuation { continuation in
            control.addOperation {
                let route: IOSNetworkRoute, tunnel: IOSPinnedConnection?
                do {
                    route = try IOSNetworkRoute(endpoint, policy: .control(peer)); tunnel = try IOSPinnedConnection.open(route)
                } catch { continuation.resume(throwing: error); return }
                defer { tunnel?.close() }
                var bytes = Data()
                var status = 0
                let transfer = IOSSubsonic.Transfer(limit: 1024 * 1024,
                    onResponse: { status = $0.statusCode; return tunnel?.forwarded != false },
                    onData: { bytes.append($0); return true })
                guard transfer.run(operation, configure: { try tunnel?.configure($0) }), let text = String(data: bytes, encoding: .utf8) else {
                    continuation.resume(throwing: IOSServiceError("unreachable")); return
                }
                continuation.resume(returning: ["status": status, "text": text, "connectionAddress": route.address])
            }
        }
    }

    private struct MediaResource {
        let url: URL, live: Bool, artwork: Bool
        var serverID: String?, address: String?

        var authenticationData: Data {
            Data([live ? "live" : artwork ? "artwork" : "media", serverID ?? "", address ?? "", url.absoluteString]
                .joined(separator: "\0").utf8)
        }
        var policy: IOSNetworkRoute.Policy { address != nil || live ? .control(address) : .media }
    }

    private func sign(_ resource: MediaResource) -> [String: String] {
        let token = Data(HMAC<SHA256>.authenticationCode(for: resource.authenticationData, using: key)).base64EncodedString()
        var link = URLComponents(string: BundleServer.origin + "/upnp-media")!
        link.queryItems = [.init(name: "url", value: resource.url.absoluteString), .init(name: "signature", value: token)]
        if resource.live { link.queryItems?.append(.init(name: "live", value: "1")) }
        if resource.artwork { link.queryItems?.append(.init(name: "artwork", value: "1")) }
        if let serverID = resource.serverID, let address = resource.address {
            link.queryItems?.append(.init(name: "server", value: serverID))
            link.queryItems?.append(.init(name: "address", value: address))
        }
        return ["playbackUrl": link.url!.absoluteString, "token": token]
    }

    func register(_ args: [String: Any], live: Bool = false, artwork: Bool = false) throws -> [String: String] {
        let endpoint = try IOSNetworkRoute.endpoint(args["url"])
        if live && !Self.privateAddress(endpoint.host ?? "") { throw HostError.invalid }
        return sign(MediaResource(url: endpoint, live: live, artwork: artwork))
    }

    func registerLibraryMedia(_ args: [String: Any]) async throws -> [String: String] {
        let endpoint = try IOSNetworkRoute.endpoint(args["url"])
        guard let serverID = args["serverId"] as? String, !serverID.isEmpty, serverID.utf8.count <= 512,
              !serverID.contains("\0"), let address = args["address"] as? String, Self.privateAddress(address),
              let artwork = args["artwork"] as? Bool else { throw HostError.invalid }
        let resource = MediaResource(url: endpoint, live: false, artwork: artwork, serverID: serverID, address: address)
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            control.addOperation {
                do {
                    _ = try IOSNetworkRoute(endpoint, policy: resource.policy)
                    continuation.resume()
                } catch { continuation.resume(throwing: error) }
            }
        }
        return sign(resource)
    }

    private func verify(_ link: URLComponents) -> MediaResource? {
        func value(_ name: String) -> String? { link.queryItems?.first(where: { $0.name == name })?.value }
        guard let url = try? IOSNetworkRoute.endpoint(value("url")), let signature = value("signature"),
              let code = Data(base64Encoded: signature) else { return nil }
        let resource = MediaResource(url: url, live: value("live") == "1", artwork: value("artwork") == "1",
                                     serverID: value("server"), address: value("address"))
        guard HMAC<SHA256>.isValidAuthenticationCode(code, authenticating: resource.authenticationData, using: key) else { return nil }
        return resource
    }

    func permitsStagedMedia(_ link: URLComponents) -> Bool {
        guard let resource = verify(link), !resource.artwork, !resource.live else { return false }
        return (try? IOSNetworkRoute(resource.url, policy: resource.policy)) != nil
    }

    func isLibraryMedia(_ link: URLComponents, serverID: String, artwork: Bool) -> Bool {
        guard let resource = verify(link) else { return false }
        return resource.serverID == serverID && resource.address != nil && resource.artwork == artwork && !resource.live
    }

    func feedback(_ args: [String: Any], to target: URL) async throws -> Any {
        guard let connection = args["connectionId"] as? String,
              connection.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil else { throw HostError.invalid }
        let allowed = Set(["sessionId", "connectionId", "probeId", "positionFrames", "dspMs", "softwareOutputMs", "physicalOutputMs", "revision"])
        let body = try JSONSerialization.data(withJSONObject: args.filter { allowed.contains($0.key) })
        guard body.count <= 1024 else { throw HostError.invalid }
        var request = URLRequest(url: target.appendingPathComponent("feedback"))
        request.allowsCellularAccess = false
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let operation = request
        return await withCheckedContinuation { continuation in
            control.addOperation {
                var bytes = Data()
                let task = IOSSubsonic.Transfer(limit: 1024, onResponse: { (200...299).contains($0.statusCode) },
                    onData: { bytes.append($0); return true })
                let ok = task.run(operation)
                if args["probeId"] != nil { continuation.resume(returning: ok); return }
                if ok, let reply = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any], let probe = reply["probeId"] as? String,
                   probe.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil { continuation.resume(returning: probe) }
                else { continuation.resume(returning: NSNull()) }
            }
        }
    }

    @discardableResult
    func serve(_ link: URLComponents, head: Bool, range: String?, artwork requestedArtwork: Bool = false, onTask: ((URLSessionTask) -> Void)? = nil, write: @escaping (Data) -> Bool) -> Bool {
        guard let resource = verify(link)
        else { _ = write(Data("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8)); return false }
        return serveMedia(resource.url, policy: resource.policy, live: resource.live, artwork: resource.artwork || requestedArtwork,
                   head: head, range: range, redirects: 4, onTask: onTask, write: write)
    }

    private func serveMedia(_ endpoint: URL, policy: IOSNetworkRoute.Policy, live: Bool, artwork: Bool, head: Bool, range: String?, redirects: Int,
                            onTask: ((URLSessionTask) -> Void)?, write: @escaping (Data) -> Bool) -> Bool {
        let tunnel: IOSPinnedConnection?
        do { tunnel = try IOSPinnedConnection.open(IOSNetworkRoute(endpoint, policy: policy)) }
        catch { _ = write(Data("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)); return false }
        defer { tunnel?.close() }
        var request = URLRequest(url: endpoint)
        request.httpMethod = head ? "HEAD" : "GET"
        request.allowsCellularAccess = false
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let rawPCM = "application/vnd.effetune.live-pcm-v1"
        if live {
            request.setValue(rawPCM, forHTTPHeaderField: "Accept")
            request.setValue("variable", forHTTPHeaderField: "X-EffeTune-Live-Format")
        }
        if let range {
            guard range.count <= 100, range.hasPrefix("bytes="),
                  range.dropFirst(6).allSatisfy({ "0123456789-".contains($0) }) else { return false }
            request.setValue(range, forHTTPHeaderField: "Range")
        }
        var started = false, redirect: URL?
        let transfer = IOSSubsonic.Transfer(limit: artwork ? 16 * 1024 * 1024 : Int.max, onResponse: { response in
            guard tunnel?.forwarded != false else { return false }
            if !live, redirects > 0, [301, 302, 303, 307, 308].contains(response.statusCode),
               let location = response.value(forHTTPHeaderField: "Location"), let next = URL(string: location, relativeTo: endpoint)?.absoluteURL,
               endpoint.scheme != "https" || next.scheme == "https" {
                redirect = try? IOSNetworkRoute.endpoint(next.absoluteString); return false
            }
            guard response.statusCode == 200 || response.statusCode == 206 else { return false }
            let type = response.mimeType?.lowercased() ?? ""
            let image = artwork && ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"].contains(type)
            if artwork && !image { return false }
            let audio = (type.hasPrefix("audio/") || type.hasPrefix("video/")) && type.count <= 128
                && type.utf8.allSatisfy { (48...57).contains($0) || (97...122).contains($0) || [43, 45, 46, 47].contains($0) }
            var fields = [response.statusCode == 206 ? "HTTP/1.1 206 Partial Content" : "HTTP/1.1 200 OK",
                "Connection: close", "Content-Type: " + (live ? rawPCM : (audio || image ? type : "application/octet-stream")),
                "Accept-Ranges: bytes", "Cache-Control: no-store", "X-Content-Type-Options: nosniff",
                "Content-Security-Policy: sandbox; default-src 'none'", "Cross-Origin-Resource-Policy: same-origin"]
            if live {
                guard response.statusCode == 200, type == rawPCM,
                      let connection = response.value(forHTTPHeaderField: "X-EffeTune-Live-Connection"),
                      connection.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil else { return false }
                fields.append("X-EffeTune-Live-Connection: " + connection)
                if let format = response.value(forHTTPHeaderField: "X-EffeTune-Live-Format") {
                    guard format.range(of: "^[0-9]{5,6}/(16|24)$", options: .regularExpression) != nil else { return false }
                    fields.append("X-EffeTune-Live-Format: " + format)
                }
            }
            if response.statusCode == 206 {
                guard let bounds = response.value(forHTTPHeaderField: "Content-Range"), bounds.count <= 100,
                      bounds.hasPrefix("bytes "), bounds.dropFirst(6).allSatisfy({ "0123456789-/*".contains($0) }) else { return false }
                fields.append("Content-Range: " + bounds)
            }
            if response.expectedContentLength >= 0 && response.value(forHTTPHeaderField: "Content-Encoding") == nil {
                fields.append("Content-Length: \(response.expectedContentLength)")
            }
            started = true
            return write(Data((fields.joined(separator: "\r\n") + "\r\n\r\n").utf8))
        }, onData: { head || write($0) })
        let completed = transfer.run(request, onTask: onTask, configure: { try tunnel?.configure($0) })
        if let redirect {
            tunnel?.close()
            return serveMedia(redirect, policy: policy, live: false, artwork: artwork, head: head, range: range, redirects: redirects - 1, onTask: onTask, write: write)
        }
        if !started { _ = write(Data("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8)) }
        return started && completed
    }

    // The main queue owns the discovery socket. Descriptions and HTTP transfers run separately.
    func setSearch(_ enabled: Bool, emit: @escaping ([String: Any]) -> Void) throws {
        guard enabled else { stopSearch(); return }
        if search != nil { try sendSearch(); return }
        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { throw HostError.unavailable }
        socket = fd
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        var ttl: UInt8 = 2
        setsockopt(fd, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, socklen_t(MemoryLayout<UInt8>.size))
        do { try sendSearch() } catch { close(fd); socket = -1; throw error }
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setEventHandler { [weak self] in
            guard self?.socket == fd else { return }
            for _ in 0..<16 {
                var peer = sockaddr_in()
                var size = socklen_t(MemoryLayout<sockaddr_in>.size)
                var bytes = [UInt8](repeating: 0, count: 8192)
                let count = withUnsafeMutablePointer(to: &peer) { pointer in
                    pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        recvfrom(fd, &bytes, bytes.count, 0, $0, &size)
                    }
                }
                guard count > 0 else { break }
                let address = String(cString: inet_ntoa(peer.sin_addr))
                let lines = String(decoding: bytes.prefix(count), as: UTF8.self).components(separatedBy: "\r\n")
                guard Self.privateAddress(address), lines.first?.uppercased().hasPrefix("HTTP/1.1 200 ") == true else { continue }
                var headers = [String: String]()
                for line in lines.dropFirst() {
                    guard let colon = line.firstIndex(of: ":") else { continue }
                    headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                }
                guard let usn = headers["usn"], usn.count <= 512, let location = headers["location"],
                      (try? IOSNetworkRoute.endpoint(location)) != nil else { continue }
                let age = headers["cache-control"]?.lowercased().components(separatedBy: "max-age=").last
                    .flatMap { Int($0.prefix(while: { $0.isNumber })) }
                emit(["usn": usn, "address": address, "location": location, "nt": headers["st"] ?? "", "maxAge": age ?? 180])
            }
        }
        source.setCancelHandler { close(fd) }
        search = source
        source.resume()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 45, repeating: 45)
        timer.setEventHandler { [weak self] in try? self?.sendSearch() }
        retry = timer
        timer.resume()
    }

    private func sendSearch() throws {
        var peer = sockaddr_in()
        peer.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        peer.sin_family = sa_family_t(AF_INET)
        peer.sin_port = UInt16(1900).bigEndian
        peer.sin_addr.s_addr = inet_addr("239.255.255.250")
        for target in ["upnp:rootdevice", "urn:effetune-org:service:RemoteControl:1"] {
            let packet = Data("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: \(target)\r\n\r\n".utf8)
            let sent = packet.withUnsafeBytes { bytes in
                withUnsafePointer(to: &peer) { pointer in
                    pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        sendto(socket, bytes.baseAddress, bytes.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
            if sent != packet.count { throw IOSServiceError("permission-required") }
        }
    }

    func stopSearch() {
        retry?.cancel(); retry = nil
        search?.cancel(); search = nil; socket = -1
    }
}
