import Foundation
import Network
import Darwin

// The public library advertises read-only ContentDirectory. A dedicated player
// listener accepts only its peer's registered queue resources and never advertises.
@MainActor
final class IOSContentDirectory {
    private final class Client {
        let id = UUID().uuidString
        let socket: NWConnection
        let peer: String
        var bytes = Data()
        var path = ""
        var range: String?
        var head = false
        var offset = 0
        var end = 0
        var timer: DispatchWorkItem?
        init(_ socket: NWConnection, peer: String) { self.socket = socket; self.peer = peer }
    }

    private let emit: (String, [String: Any]) -> Void
    private let unavailable: (() -> Void)?
    let udn: String
    private let templates: [String: String]
    let peer: String?
    private var ready = false
    private var waiters: [CheckedContinuation<Void, Error>] = []
    private var resources: [String: (uri: String, art: String?, mime: String, source: String?)] = [:]
    private var listener: NWListener?
    private var clients: [String: Client] = [:]
    private let discovery = IOSMediaAdvertisement()
    private let events = IOSDirectoryEvents()
    private var address = ""
    private var updateID = 1
    private var host: String { "\(address):\(peer == nil ? 47301 : listener?.port?.rawValue ?? 0)" }
    var baseURL: String { ready ? "http://" + host : "" }
    var stopped: Bool { listener == nil }

    init(peer: String? = nil, emit: @escaping (String, [String: Any]) -> Void, unavailable: (() -> Void)? = nil) {
        self.peer = peer
        self.emit = emit
        self.unavailable = unavailable
        if peer != nil { udn = ""; templates = [:]; return }
        let defaults = UserDefaults.standard
        udn = defaults.string(forKey: "effetune.ios.contentDirectory.id") ?? "uuid:" + UUID().uuidString
        defaults.set(udn, forKey: "effetune.ios.contentDirectory.id")
        let resource = Bundle.main.url(forResource: "ios-upnp", withExtension: "json", subdirectory: "web")
        templates = resource.flatMap { try? Data(contentsOf: $0) }.flatMap {
            try? JSONDecoder().decode([String: String].self, from: $0)
        } ?? [:]
    }

    static func route(to peer: String) throws -> String {
        guard IOSUPnP.privateAddress(peer) else { throw IOSServiceError("unavailable") }
        var target = sockaddr_in()
        target.sin_len = UInt8(MemoryLayout<sockaddr_in>.size); target.sin_family = sa_family_t(AF_INET); target.sin_port = UInt16(9).bigEndian
        guard inet_pton(AF_INET, peer, &target.sin_addr) == 1 else { throw IOSServiceError("unavailable") }
        let fd = socket(AF_INET, SOCK_DGRAM, 0)
        guard fd >= 0 else { throw IOSServiceError("unavailable") }
        defer { Darwin.close(fd) }
        var size = socklen_t(MemoryLayout<sockaddr_in>.size), local = sockaddr_in()
        let connected = withUnsafePointer(to: &target) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, size) } }
        let result = withUnsafeMutablePointer(to: &local) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &size) } }
        var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        guard connected == 0, result == 0, inet_ntop(AF_INET, &local.sin_addr, &buffer, socklen_t(buffer.count)) != nil else { throw IOSServiceError("unavailable") }
        let address = String(cString: buffer)
        guard IOSUPnP.privateAddress(address) else { throw IOSServiceError("unavailable") }
        return address
    }

    private func start(update: Int) throws {
        updateID = update
        guard listener == nil else { return }
        guard peer != nil || templates["description"] != nil else { throw IOSServiceError("unavailable") }
        address = try peer.map { try Self.route(to: $0) } ?? IOSRemotePlayer.lanAddress()
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(address), port: peer == nil ? 47301 : .any)
        let server = try NWListener(using: parameters)
        listener = server
        server.stateUpdateHandler = { [weak self, weak server] state in
            Task { @MainActor in
                guard let self, let server, self.listener === server else { return }
                switch state {
                case .ready:
                    self.ready = true
                    self.waiters.forEach { $0.resume() }; self.waiters.removeAll()
                    if self.peer == nil { self.discovery.start(address: self.address, location: self.baseURL + "/description.xml", id: self.udn) }
                case .failed, .cancelled:
                    let wasReady = self.ready
                    self.stop()
                    if wasReady { self.unavailable?() }
                default: break
                }
            }
        }
        server.newConnectionHandler = { [weak self, weak server] socket in
            Task { @MainActor in
                guard let self, let server, self.listener === server, self.clients.count < 16,
                      case .hostPort(let ip, _) = socket.endpoint, IOSUPnP.privateAddress("\(ip)"),
                      self.peer == nil || self.peer == "\(ip)" else { socket.cancel(); return }
                let client = Client(socket, peer: "\(ip)")
                self.clients[client.id] = client
                socket.stateUpdateHandler = { [weak self, weak client] state in
                    switch state {
                    case .failed, .cancelled: Task { @MainActor in if let client { self?.close(client) } }
                    default: break
                    }
                }
                socket.start(queue: .main)
                let timer = DispatchWorkItem { [weak self, weak client] in if let client { self?.close(client) } }
                client.timer = timer
                DispatchQueue.main.asyncAfter(deadline: .now() + 20, execute: timer)
                self.read(client)
            }
        }
        server.start(queue: .main)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self, weak server] in
            guard let self, self.listener === server, !self.ready else { return }
            self.stop()
        }
    }
    func startAndWait(update: Int) async throws {
        try start(update: update)
        let server = listener
        if !ready { try await withCheckedThrowingContinuation { waiters.append($0) } }
        guard ready, listener === server else { throw IOSServiceError("unavailable") }
    }

    func changed(_ update: Int) {
        updateID = update
        for client in Array(clients.values) { close(client) }
        events.publish(update: update)
    }
    func stop() {
        ready = false
        waiters.forEach { $0.resume(throwing: IOSServiceError("unavailable")) }; waiters.removeAll()
        resources.removeAll()
        discovery.stop()
        events.stop()
        listener?.cancel()
        listener = nil
        for client in Array(clients.values) { close(client) }
    }
    func publish(_ args: [String: Any]) async throws -> [String: String] {
        guard peer != nil, let token = args["token"] as? String, resources.count < 8192,
              token.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil else { throw IOSServiceError("invalid-request") }
        let uri: String, mime: String
        var art: String?
        let server = args["serverId"] as? String
        if let server, server.hasPrefix("subsonic:"), let track = args["trackId"] as? String, !track.isEmpty {
            var url = URLComponents(string: BundleServer.origin + "/subsonic/stream")!
            url.queryItems = [.init(name: "source", value: server), .init(name: "id", value: track), .init(name: "format", value: args["format"] as? String ?? "raw")]
            guard let stream = url.string else { throw IOSServiceError("invalid-request") }
            uri = stream; mime = ""
            if let cover = args["coverArtId"] as? String, !cover.isEmpty {
                url.path = "/subsonic/artwork"; url.queryItems = [.init(name: "source", value: server), .init(name: "id", value: cover)]; art = url.string
            }
        } else {
            guard server == nil, let document = args["uri"] as? String, document.hasPrefix("content://effetune-ios/tree/"),
                  let type = args["mime"] as? String, type.range(of: "^(audio|video)/[a-z0-9.+-]{1,80}$", options: .regularExpression) != nil else { throw IOSServiceError("invalid-request") }
            uri = document; mime = type
        }
        try await startAndWait(update: 0)
        resources[token] = (uri, art, mime, server)
        var result = ["token": token, "uri": baseURL + "/media/" + token]
        if art != nil { result["artwork"] = baseURL + "/artwork/" + token }
        return result
    }
    func revoke(keep: Set<String>? = nil, source: String? = nil) -> Bool {
        resources = resources.filter { key, value in keep.map { $0.contains(key) } ?? (value.source != source) }
        for client in Array(clients.values) where resources[String(client.path.split(separator: "/").last ?? "")] == nil { close(client) }
        return !resources.isEmpty || !waiters.isEmpty
    }
    private func close(_ client: Client) {
        guard clients.removeValue(forKey: client.id) != nil else { return }
        client.timer?.cancel()
        client.socket.cancel()
    }
    private func read(_ client: Client) {
        client.socket.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self, weak client] data, _, ended, error in
            Task { @MainActor in
                guard let self, let client, self.clients[client.id] === client else { return }
                if let data { client.bytes.append(data) }
                do {
                    guard error == nil, client.bytes.count <= 8192 + 65536 else { throw IOSServiceError("invalid-request") }
                    if try self.request(client) { return }
                    if ended { self.close(client) } else { self.read(client) }
                } catch { self.reply(client, 400) }
            }
        }
    }
    private func request(_ client: Client) throws -> Bool {
        guard let lineEnd = client.bytes.range(of: Data("\r\n\r\n".utf8)) else {
            if client.bytes.count > 8192 { throw IOSServiceError("invalid-request") }
            return false
        }
        guard lineEnd.upperBound <= 8192, let text = String(data: client.bytes[..<lineEnd.lowerBound], encoding: .ascii) else {
            throw IOSServiceError("invalid-request")
        }
        let lines = text.components(separatedBy: "\r\n"), first = lines[0].components(separatedBy: " ")
        guard first.count == 3, first[2] == "HTTP/1.1" else { throw IOSServiceError("invalid-request") }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":"), colon != line.startIndex else { throw IOSServiceError("invalid-request") }
            let key = line[..<colon].lowercased()
            guard headers[key] == nil else { throw IOSServiceError("invalid-request") }
            headers[key] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        guard headers["host"] == host, headers["origin"] == nil, headers["transfer-encoding"] == nil,
              let length = Int(headers["content-length"] ?? "0"), (0...65536).contains(length) else {
            reply(client, 403); return true
        }
        guard client.bytes.count >= lineEnd.upperBound + length else { return false }
        guard client.bytes.count == lineEnd.upperBound + length else { throw IOSServiceError("invalid-request") }
        let method = first[0], path = first[1]
        client.path = path
        client.range = headers["range"]
        client.head = method == "HEAD"
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        let service = parts.last.map(String.init) ?? ""
        if peer != nil {
            guard ["GET", "HEAD"].contains(method), length == 0, parts.count == 3, parts[0].isEmpty,
                  ["media", "artwork"].contains(parts[1]), let entry = resources[service],
                  let uri = parts[1] == "artwork" ? entry.art : Optional(entry.uri) else { reply(client, 404); return true }
            client.timer?.cancel()
            let finish: () -> Void = { [weak self, weak client] in Task { @MainActor in if let client { self?.close(client) } } }
            if uri.hasPrefix("content://") {
                IOSSharedMedia.stream(uri, mime: entry.mime, range: client.range, head: client.head, origin: nil, socket: client.socket, complete: finish)
            } else if let link = URLComponents(string: uri) {
                IOSSharedMedia.relay(link, range: client.range, head: client.head, artwork: parts[1] == "artwork", origin: nil, socket: client.socket, complete: finish)
            }
            return true
        }
        if ["GET", "HEAD"].contains(method), length == 0 {
            let template: String?
            switch path {
            case "/description.xml", "/device.xml": template = templates["description"]?.replacingOccurrences(of: "DEVICE-UDN", with: udn)
            case "/ContentDirectory.xml": template = templates["ContentDirectory"]
            case "/ConnectionManager.xml": template = templates["ConnectionManager"]
            default: template = nil
            }
            if let template { reply(client, 200, body: template); return true }
            if parts.count == 3, parts[0].isEmpty, ["media", "artwork"].contains(parts[1]),
               (1...128).contains(service.count), service.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 }) {
                emit("ios-content-directory", ["requestId": client.id, "service": "Resource", "action": String(parts[1]), "body": service])
                return true
            }
        }
        let services = ["ContentDirectory", "ConnectionManager"]
        if parts.count == 3, parts[0].isEmpty, services.contains(service) {
            if parts[1] == "event", length == 0, ["SUBSCRIBE", "UNSUBSCRIBE"].contains(method) {
                let result = events.request(method: method, service: service, headers: headers, peer: client.peer, update: updateID,
                                            protocols: templates["sourceProtocols"] ?? "")
                reply(client, result.0, extra: result.1)
                return true
            }
            if parts[1] == "control", method == "POST", let body = String(data: client.bytes.suffix(length), encoding: .utf8) {
                if service == "ContentDirectory" {
                    emit("ios-content-directory", ["requestId": client.id, "service": service, "body": body, "baseUrl": baseURL, "updateId": updateID])
                } else {
                    let action = (headers["soapaction"] ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "\""))
                    let name = String(action.split(separator: "#").last ?? "")
                    let fields: String
                    switch name {
                    case "GetProtocolInfo": fields = "<Source>" + (templates["sourceProtocols"] ?? "") + "</Source><Sink/>"
                    case "GetCurrentConnectionIDs": fields = "<ConnectionIDs/>"
                    case "GetCurrentConnectionInfo": fields = "<RcsID>-1</RcsID><AVTransportID>-1</AVTransportID><ProtocolInfo/><PeerConnectionManager/><PeerConnectionID>-1</PeerConnectionID><Direction>Output</Direction><Status>OK</Status>"
                    default: reply(client, 400); return true
                    }
                    reply(client, 200, body: "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><u:\(name)Response xmlns:u=\"urn:schemas-upnp-org:service:ConnectionManager:1\">\(fields)</u:\(name)Response></s:Body></s:Envelope>")
                }
                return true
            }
        }
        reply(client, 404); return true
    }

    private func reply(_ client: Client, _ status: Int, body: String = "", extra: [String: String] = [:]) {
        let data = Data(body.utf8)
        let names = [200: "OK", 206: "Partial Content", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 412: "Precondition Failed", 416: "Range Not Satisfiable", 500: "Internal Server Error"]
        var lines = ["HTTP/1.1 \(status) " + (names[status] ?? "Error"), "Content-Type: text/xml; charset=utf-8",
                     "Content-Length: \(data.count)", "Connection: close"]
        lines += extra.map { "\($0): \($1)" }
        let response = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8) + (client.head ? Data() : data)
        client.socket.send(content: response, completion: .contentProcessed { [weak self, weak client] _ in
            Task { @MainActor in if let client { self?.close(client) } }
        })
    }

    private func send(_ data: Data, to client: Client) async throws {
        try await withCheckedThrowingContinuation { (result: CheckedContinuation<Void, Error>) in
            client.socket.send(content: data, completion: .contentProcessed { error in
                if let error { result.resume(throwing: error) } else { result.resume() }
            })
        }
    }
    func respond(_ command: String, _ args: [String: Any]) async throws -> [String: Any] {
        guard let id = args["requestId"] as? String, let client = clients[id] else { return ["accepted": false, "offset": 0, "end": 0] }
        if command == "share.respondPart" {
            guard let offset = args["offset"] as? Int, offset == client.offset, let b64 = args["data"] as? String,
                  let bytes = Data(base64Encoded: b64), !bytes.isEmpty, bytes.count <= 512 * 1024,
                  bytes.count <= client.end - offset else { close(client); throw IOSServiceError("invalid-request") }
            client.offset += bytes.count
            try await send(bytes, to: client)
            if client.offset == client.end { close(client) }
            return ["accepted": true]
        }
        let failed = args["failed"] as? Bool == true
        if client.path == "/control/ContentDirectory", let body = args["body"] as? String {
            reply(client, failed ? 500 : 200, body: body)
        } else if !failed, let mime = args["mime"] as? String,
                  mime.utf8.count < 100, mime.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || [47, 45, 43, 46].contains($0) }),
                  (client.path.hasPrefix("/media/") && mime.hasPrefix("audio/") || client.path.hasPrefix("/artwork/") && mime.hasPrefix("image/")) {
            if client.path.hasPrefix("/media/"), let uri = args["uri"] as? String {
                client.timer?.cancel()
                IOSSharedMedia.stream(uri, mime: mime, range: client.range, head: client.head, origin: nil, socket: client.socket) { [weak self, weak client] in
                    if let client { self?.close(client) }
                }
            } else if let size = args["size"] as? Int, (0...64 * 1024 * 1024).contains(size) {
                let bounds: Range<UInt64>
                if let range = client.range {
                    guard let parsed = BundleServer.byteRange(range, size: UInt64(size)) else {
                        reply(client, 416, extra: ["Content-Range": "bytes */\(size)"]); return ["offset": 0, "end": 0]
                    }
                    bounds = parsed
                } else { bounds = 0..<UInt64(size) }
                client.offset = Int(bounds.lowerBound)
                client.end = Int(bounds.upperBound)
                var header = "HTTP/1.1 " + (client.range == nil ? "200 OK" : "206 Partial Content") + "\r\nConnection: close\r\nContent-Type: \(mime)\r\nAccept-Ranges: bytes\r\nContent-Length: \(client.end - client.offset)\r\n"
                if client.range != nil { header += "Content-Range: bytes \(client.offset)-\(client.end - 1)/\(size)\r\n" }
                try await send(Data((header + "\r\n").utf8), to: client)
                if client.head || bounds.isEmpty { close(client); return ["offset": 0, "end": 0] }
                return ["offset": client.offset, "end": client.end]
            } else { reply(client, 404) }
        } else { reply(client, 404) }
        return ["accepted": true]
    }
}
