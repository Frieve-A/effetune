import CoreImage
import Darwin
import Network
import UIKit

// The private bundle server is never exposed to the LAN. This listener only serves the
// paired music and remote-v1 protocols and their read-only browser client.
@MainActor
final class IOSRemotePlayer {
    private final class Client {
        let id = UUID().uuidString
        let socket: NWConnection
        let relayOnly: Bool
        var buffer = Data()
        var origin: String?
        var route: String?
        var serviceID = ""
        var gateway = false
        var responseSize = 0
        var websocket: IOSRemoteSocket?
        var pairedEffects = false
        var clientInfo: [String: String] = [:]
        var waiting = false
        var finished = false
        var deadline: DispatchWorkItem?
        init(_ socket: NWConnection, relayOnly: Bool = false) { self.socket = socket; self.relayOnly = relayOnly }
    }

    private let emit: (String, [String: Any]) -> Void
    private let defaults = UserDefaults.standard
    private let playerID: String
    private var token: String
    private var listener: NWListener?
    private var playerRelay: NWListener?
    private var relayPort: UInt16 = 0
    private var address = ""
    private var port: UInt16 = 0
    private var enabled = false
    private var failed = false
    private var ready = false
    private var clients: [String: Client] = [:]
    private lazy var pairing = IOSPairing(emit: emit)
    private var receiverID: String?
    func pairingPlayerChanged(_ id: String?, enabled: Bool) {
        if !enabled { pairing.revoke() }
        if receiverID != id {
            for client in Array(clients.values) where client.pairedEffects { close(client, unauthorized: true) }
        }
        receiverID = id
        pairing.update(player: id, address: address, origin: port == 0 ? "" : baseOrigin)
        IOSRemoteUpgrade.authority.setGrants(pairing.grants)
    }
    private struct MediaGrant {
        let uri: String
        let artwork: String?
        let gateway: Bool
        let peer: String?
        let mime: String
        let origin: String
        let target: [String: String]?
        let expires: Date
    }
    private var media = [String: MediaGrant]()
    private var updateID = 1
    private var browseViews = [[String: String]]()
    private var sortCaps = [String]()
    private var sharedFolders: [String] { defaults.stringArray(forKey: "effetune.ios.share.folders") ?? [] }
    private var sharing: Bool { defaults.bool(forKey: "effetune.ios.share.enabled") }
    private var allowLibraries: Bool { defaults.bool(forKey: "effetune.ios.gateway.libraries") }
    private var allowPlayers: Bool { defaults.bool(forKey: "effetune.ios.gateway.players") }
    private(set) var connection = IOSRemoteTLS()
    private var tls: IOSRemoteIdentity?
    private var selected: [String: (String, IOSRemoteTLS.File)] = [:]
    private var connectionRevision = UUID()
    private var damagedConnection = false

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
        if let saved = UserDefaults.standard.data(forKey: "effetune.ios.remote.tls") {
            if let stored = try? JSONDecoder().decode(IOSRemoteTLS.self, from: saved),
               (try? IOSRemoteTLS.normalize(stored.endpoint)) == stored.endpoint { connection = stored }
            else { damagedConnection = true }
        }
        let id = UserDefaults.standard.string(forKey: "effetune.ios.remote.id") ?? UUID().uuidString
        playerID = "uuid:" + id
        UserDefaults.standard.set(id, forKey: "effetune.ios.remote.id")
        token = UserDefaults.standard.string(forKey: "effetune.ios.remote.token") ?? UUID().uuidString.replacingOccurrences(of: "-", with: "")
        UserDefaults.standard.set(token, forKey: "effetune.ios.remote.token")
    }

    private var link: String { baseOrigin + "/?t=" + token }
    private var authority: String { String(baseOrigin.split(separator: "/").last ?? "") }

    private func status() -> [String: Any] {
        ["enabled": enabled, "running": port != 0, "port": Int(port), "error": failed, "clients": clients.values.filter { $0.websocket != nil }.count,
         "connection": connection.status, "devices": clients.values.compactMap { client -> [String: String]? in
             guard client.websocket != nil, case .hostPort(let host, _) = client.socket.endpoint else { return nil }
             return client.clientInfo.merging(["address": "\(host)"]) { _, peer in peer }
         }, "addresses": port == 0 ? [] : [["address": address, "name": "EffeTune", "webUrl": link]]]
    }

    func rendererLeft() {
        connectionRevision = UUID()
        ready = false
        stop()
        tls = nil
    }

    private func stop() {
        pairing.update(player: receiverID, address: "", origin: "")
        emit("ios-gateway-revoked", [:])
        IOSRemoteUpgrade.authority.configure()
        listener?.cancel()
        listener = nil
        playerRelay?.cancel()
        playerRelay = nil
        relayPort = 0
        port = 0
        media.removeAll()
        for client in Array(clients.values) { close(client) }
    }

    private func close(_ client: Client, unauthorized: Bool = false) {
        guard clients.removeValue(forKey: client.id) != nil else { return }
        pairing.cancel(client.id)
        client.deadline?.cancel()
        _ = IOSRemoteUpgrade.authority.take(client.socket.endpoint)
        if unauthorized { IOSRemoteSocket.reject(client.socket) } else { client.socket.cancel() }
        if let ws = client.websocket { ws.stop(); emit("remote-status", status()) }
        if client.waiting { emit("ios-player-cancel", ["requestId": client.id]) }
    }

    private static func privateIP(_ value: String) -> Bool {
        var raw = in_addr()
        guard inet_pton(AF_INET, value, &raw) == 1 else { return false }
        let ip = UInt32(bigEndian: raw.s_addr)
        return ip >> 24 == 10 || ip >> 20 == 0xac1 || ip >> 16 == 0xc0a8 || ip >> 16 == 0xa9fe
    }

    static func lanAddress() throws -> String {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { throw IOSServiceError("unavailable") }
        defer { freeifaddrs(first) }
        var current: UnsafeMutablePointer<ifaddrs>? = first
        while let ptr = current {
            let entry = ptr.pointee
            current = entry.ifa_next
            guard let addr = entry.ifa_addr, addr.pointee.sa_family == AF_INET, String(cString: entry.ifa_name).hasPrefix("en"),
                  entry.ifa_flags & UInt32(IFF_UP) != 0, entry.ifa_flags & UInt32(IFF_LOOPBACK) == 0 else { continue }
            var text = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(addr, socklen_t(addr.pointee.sa_len), &text, socklen_t(text.count), nil, 0, NI_NUMERICHOST) == 0 {
                let address = String(cString: text)
                if Self.privateIP(address) { return address }
            }
        }
        throw IOSServiceError("unavailable")
    }

    private func start() throws {
        guard ready, enabled, listener == nil else { return }
        guard !damagedConnection else { throw IOSServiceError("invalid-certificate") }
        address = try Self.lanAddress()
        guard !connection.secure || tls != nil else { throw IOSServiceError("invalid-certificate") }
        let parameters = NWParameters(tls: tls?.options, tcp: NWProtocolTCP.Options())
        parameters.defaultProtocolStack.applicationProtocols.insert(NWProtocolFramer.Options(definition: IOSRemoteUpgrade.definition), at: 0)
        guard let bindPort = NWEndpoint.Port(rawValue: connection.port) else { throw IOSServiceError("invalid-port") }
        parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(address), port: bindPort)
        let host = try NWListener(using: parameters)
        listener = host
        failed = false
        host.stateUpdateHandler = { [weak self, weak host] state in
            Task { @MainActor in
                guard let self, let host, self.listener === host else { return }
                switch state {
                case .ready:
                    self.port = host.port?.rawValue ?? 0
                    self.pairing.update(player: self.receiverID, address: self.address, origin: self.baseOrigin)
                    IOSRemoteUpgrade.authority.configure(host: self.authority, token: self.token, origin: self.baseOrigin, grants: self.pairing.grants)
                    if self.connection.secure { do { try self.startPlayerRelay() } catch { NSLog("EffeTune media relay is unavailable") } }
                case .failed: self.stop(); self.failed = true; self.enabled = false
                default: return
                }
                self.emit("remote-status", self.status())
            }
        }
        host.newConnectionHandler = { [weak self, weak host] socket in
            Task { @MainActor in
                guard let self, self.listener === host, self.enabled, self.clients.count < 12,
                      case .hostPort(let peer, _) = socket.endpoint, Self.privateIP("\(peer)") else { socket.cancel(); return }
                let client = Client(socket)
                self.clients[client.id] = client
                socket.stateUpdateHandler = { [weak self, weak client] state in
                    switch state {
                    case .ready:
                        Task { @MainActor in
                            guard let self, let client, self.clients[client.id] === client else { return }
                            if let admission = IOSRemoteUpgrade.authority.take(client.socket.endpoint) {
                                if admission == .unauthorized { self.close(client, unauthorized: true); return }
                                client.deadline?.cancel()
                                client.pairedEffects = admission == .paired
                                let ws = IOSRemoteSocket(id: client.id, limited: admission != .full, socket: client.socket, emit: self.emit) { [weak self, weak client] in
                                    if let client { self?.close(client) }
                                }
                                client.websocket = ws
                                ws.start()
                                self.emit("remote-status", self.status())
                            } else { self.receive(client) }
                        }
                    case .failed, .cancelled:
                        Task { @MainActor in if let client { self?.close(client) } }
                    default: break
                    }
                }
                socket.start(queue: .main)
                self.arm(client, seconds: 8)
            }
        }
        host.start(queue: .main)
    }

    // Network players may only support HTTP. Their separate ephemeral listener
    // accepts target-bound media capabilities, never the pairing token or control API.
    private func startPlayerRelay() throws {
        guard playerRelay == nil else { return }
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(address), port: .any)
        let relay = try NWListener(using: parameters)
        playerRelay = relay
        relay.stateUpdateHandler = { [weak self, weak relay] state in
            Task { @MainActor in
                guard let self, let relay, self.playerRelay === relay else { return }
                switch state {
                case .ready: self.relayPort = relay.port?.rawValue ?? 0
                case .failed: relay.cancel(); self.relayPort = 0; self.playerRelay = nil
                default: break
                }
            }
        }
        relay.newConnectionHandler = { [weak self, weak relay] socket in
            Task { @MainActor in
                guard let self, let relay, self.playerRelay === relay, self.enabled, self.clients.count < 12,
                      case .hostPort(let peer, _) = socket.endpoint, Self.privateIP("\(peer)") else { socket.cancel(); return }
                let client = Client(socket, relayOnly: true)
                self.clients[client.id] = client
                socket.start(queue: .main)
                self.arm(client, seconds: 8)
                self.receive(client)
            }
        }
        relay.start(queue: .main)
    }

    private func arm(_ client: Client, seconds: Double) {
        client.deadline?.cancel()
        let timer = DispatchWorkItem { [weak self, weak client] in if let client { self?.close(client) } }
        client.deadline = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: timer)
    }

    private func receive(_ client: Client) {
        client.socket.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self, weak client] bytes, _, ended, error in
            Task { @MainActor in
                guard let self, let client, self.clients[client.id] === client else { return }
                if let bytes { client.buffer.append(bytes) }
                do {
                    guard error == nil, client.buffer.count <= 2 * 1024 * 1024 + 8192 else { throw IOSServiceError("invalidRequest") }
                    if try self.process(client) { return }
                    if ended { self.close(client) } else { self.receive(client) }
                } catch { self.reply(client, status: 400, object: ["error": ["code": "invalidRequest"]]) }
            }
        }
    }

    private func process(_ client: Client) throws -> Bool {
        guard let end = client.buffer.range(of: Data("\r\n\r\n".utf8)) else {
            if client.buffer.count > 8192 { throw IOSServiceError("invalidRequest") }
            return false
        }
        guard end.upperBound <= 8192, let header = String(data: client.buffer[..<end.lowerBound], encoding: .ascii) else {
            throw IOSServiceError("invalidRequest")
        }
        let lines = header.components(separatedBy: "\r\n")
        let first = lines[0].components(separatedBy: " ")
        guard first.count == 3, first[2] == "HTTP/1.1", first[1].hasPrefix("/"),
              let target = URLComponents(string: first[1]), target.host == nil, target.fragment == nil else {
            reply(client, status: 404, object: ["error": ["code": "unavailable"]]); return true
        }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":"), colon != line.startIndex else { throw IOSServiceError("invalidRequest") }
            let name = line[..<colon].lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            guard headers[name] == nil, name.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }),
                  value.utf8.allSatisfy({ $0 >= 32 && $0 <= 126 }) else { throw IOSServiceError("invalidRequest") }
            headers[name] = value
        }
        guard headers["host"]?.lowercased() == (client.relayOnly ? "\(address):\(relayPort)" : authority) else {
            reply(client, status: 403, object: ["error": ["code": "forbidden"]]); return true
        }
        if client.relayOnly {
            guard headers["origin"] == nil, ["GET", "HEAD"].contains(first[0]),
                  ["/pwa/v1/media/", "/pwa/v1/grant/", "/pwa/v1/artwork/"].contains(where: { target.path.hasPrefix($0) })
            else { reply(client, status: 403, object: nil); return true }
        }
        if !target.path.hasPrefix("/pwa/v1/") {
            if target.path == IOSPairing.description, first[0] == "GET", let xml = pairing.xml {
                send(client, status: 200, body: Data(xml.utf8), mime: "text/xml; charset=utf-8"); return true
            }
            if target.path == IOSPairing.path {
                guard first[0] == "POST", target.query == nil, headers["origin"] == nil, !headers.keys.contains(where: { $0.hasPrefix("sec-fetch-") }),
                      headers["x-effetune-pairing"] == "1", headers["content-type"] == "application/json", headers["transfer-encoding"] == nil,
                      let size = Int(headers["content-length"] ?? ""), (1...2048).contains(size),
                      case .hostPort(let peer, _) = client.socket.endpoint else { reply(client, status: 403, object: nil); return true }
                if client.buffer.count < end.upperBound + size { return false }
                guard client.buffer.count == end.upperBound + size, let body = try JSONSerialization.jsonObject(with: client.buffer.suffix(size)) as? [String: Any] else { throw IOSServiceError("invalidRequest") }
                arm(client, seconds: 65)
                pairing.request(id: client.id, peer: "\(peer)", body: body) { [weak self, weak client] result in
                    guard let self, let client else { return }
                    self.reply(client, status: 200, object: result)
                }
                client.socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { [weak self, weak client] _, _, _, _ in
                    Task { @MainActor in if let client, !client.finished { self?.close(client) } }
                }
                return true
            }
            guard ["GET", "HEAD"].contains(first[0]), let file = IOSRemoteAssets.file(target.path) else {
                reply(client, status: 404, object: nil); return true
            }
            client.finished = true
            IOSRemoteAssets.send(file, head: first[0] == "HEAD", authority: authority, secure: connection.secure, socket: client.socket) { [weak self, weak client] in
                Task { @MainActor in if let client { self?.close(client) } }
            }
            return true
        }
        if let origin = headers["origin"] {
            guard Self.allowedOrigin(origin) else { reply(client, status: 403, object: nil); return true }
            client.origin = origin
        }
        guard headers["transfer-encoding"] == nil, let length = Int(headers["content-length"] ?? "0"),
              (0...2 * 1024 * 1024).contains(length) else { throw IOSServiceError("invalidRequest") }
        if first[0] == "OPTIONS" {
            let names = (headers["access-control-request-headers"] ?? "").lowercased().split(separator: ",")
                .map { $0.trimmingCharacters(in: .whitespaces) }
            guard client.origin != nil, ["GET", "HEAD", "POST"].contains(headers["access-control-request-method"] ?? ""),
                  names.allSatisfy({ ["authorization", "content-type", "range"].contains($0) }) else {
                reply(client, status: 403, object: ["error": ["code": "forbidden"]]); return true
            }
            reply(client, status: 204, object: nil)
            return true
        }
        let route = String(target.path.dropFirst("/pwa/v1/".count))
        if route.hasPrefix("media/") || route.hasPrefix("artwork/") || route.hasPrefix("grant/") {
            let key = String(route.split(separator: "/").last ?? "")
            guard ["GET", "HEAD"].contains(first[0]), length == 0, target.query == nil,
                  let grant = media[key], grant.expires > Date(), grant.gateway ? allowLibraries : sharing,
                  !grant.uri.isEmpty || route.hasPrefix("artwork/"),
                  client.origin == grant.origin || (client.origin == nil && grant.target != nil) else {
                reply(client, status: 404, object: nil); return true
            }
            if route.hasPrefix("media/") || route.hasPrefix("artwork/"), let expected = grant.peer {
                guard case .hostPort(let host, _) = client.socket.endpoint, "\(host)" == expected else {
                    reply(client, status: 403, object: nil); return true
                }
            }
            if route.hasPrefix("grant/") {
                guard let target = grant.target else { reply(client, status: 404, object: nil); return true }
                reply(client, status: 200, object: ["audience": "player", "target": target])
            } else {
                client.finished = true
                client.gateway = grant.gateway
                client.deadline?.cancel()
                let finish = { [weak self, weak client] in
                    Task { @MainActor in if let client { self?.close(client) } }
                }
                let resource = route.hasPrefix("artwork/") ? grant.artwork : grant.uri
                if let resource, resource.hasPrefix("content://") {
                    IOSSharedMedia.stream(resource, mime: grant.mime, range: headers["range"], head: first[0] == "HEAD", origin: client.origin, socket: client.socket) { _ = finish() }
                } else if let resource, let link = URLComponents(string: resource) {
                    IOSSharedMedia.relay(link, range: headers["range"], head: first[0] == "HEAD", artwork: route.hasPrefix("artwork/"), origin: client.origin, socket: client.socket) { _ = finish() }
                } else { close(client) }
            }
            return true
        }
        guard ["info", "player", "browse", "resolve"].contains(route), client.origin != nil else {
            reply(client, status: 404, object: nil); return true
        }
        guard headers["authorization"] == "Bearer " + token else {
            reply(client, status: 401, object: ["error": ["code": "unauthorized"]]); return true
        }
        guard first[0] == "GET" && ["info", "player"].contains(route) && length == 0 || first[0] == "POST" && route != "info" &&
              headers["content-type"]?.lowercased().components(separatedBy: ";").first == "application/json" else {
            throw IOSServiceError("invalidRequest")
        }
        let received = client.buffer.count - end.upperBound
        if received < length { return false }
        guard received == length else { throw IOSServiceError("invalidRequest") }
        if route == "info" && !allowLibraries && !allowPlayers {
            reply(client, status: 200, object: ["hostId": playerID, "playerId": playerID, "libraryId": playerID,
                "name": "EffeTune (iOS)", "queueTracksMax": 4096, "players": [], "libraries": [],
                "capabilities": ["playback": true, "catalogPlayback": sharing, "effects": true, "sharing": sharing,
                    "searchSupported": sharing, "catalogSearch": sharing, "browseViews": sharing ? browseViews : [], "sortCaps": sharing ? sortCaps : []] as [String: Any]])
        } else {
            var input: [String: Any] = [:]
            if first[0] == "POST" {
                guard let json = try JSONSerialization.jsonObject(with: client.buffer.suffix(length)) as? [String: Any] else {
                    throw IOSServiceError("invalidRequest")
                }
                input = json
            } else if let selected = target.queryItems?.first(where: { $0.name == "playerId" })?.value { input["playerId"] = selected }
            let serviceField = route == "player" ? "playerId" : "serverId"
            let requested = (input[serviceField] as? String) ?? playerID
            if route != "info" { input[serviceField] = requested }
            guard route == "info" || (requested == playerID ? (route == "player" || sharing) : (route == "player" ? allowPlayers : allowLibraries)) else {
                reply(client, status: 403, object: ["error": ["code": "forbidden"]]); return true
            }
            client.waiting = true
            client.route = route
            client.serviceID = requested
            client.gateway = route == "info" || requested != playerID
            client.buffer.removeAll()
            arm(client, seconds: 15)
            emit("ios-player-request", ["requestId": client.id, "playerId": playerID, "route": route,
                "baseOrigin": baseOrigin, "method": first[0], "body": input])
            // A peer may close its socket while the renderer is preparing a command.
            client.socket.receive(minimumIncompleteLength: 1, maximumLength: 1) { [weak self, weak client] _, _, _, _ in
                Task { @MainActor in if let client, !client.finished { self?.close(client) } }
            }
        }
        return true
    }

    nonisolated static func allowedOrigin(_ origin: String) -> Bool {
        if origin == "https://effetune.frieve.com" { return true }
        guard let u = URLComponents(string: origin), u.scheme == "http", let host = u.host,
              ["127.0.0.1", "localhost"].contains(host) else { return false }
        if let port = u.port { return (1...65535).contains(port) && origin == "http://\(host):\(port)" }
        return origin == "http://\(host)"
    }

    private func reply(_ client: Client, status: Int, object: [String: Any]?) {
        let body = object.flatMap { try? JSONSerialization.data(withJSONObject: $0) } ?? Data()
        send(client, status: status, body: body)
    }

    private func send(_ client: Client, status: Int, body: Data, mime: String = "application/json") {
        guard !client.finished, clients[client.id] === client else { return }
        client.finished = true
        client.waiting = false
        let reason = [200: "OK", 204: "No Content", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict"][status] ?? "Error"
        var lines = ["HTTP/1.1 \(status) \(reason)", "Connection: close", "Cache-Control: no-store", "Vary: Origin",
            "Content-Type: " + mime, "X-Content-Type-Options: nosniff", "Content-Length: \(body.count)"]
        if let origin = client.origin { lines.append("Access-Control-Allow-Origin: " + origin) }
        if status == 204 {
            lines += ["Access-Control-Allow-Methods: GET, HEAD, POST", "Access-Control-Allow-Headers: Authorization, Content-Type, Range",
                      "Access-Control-Allow-Private-Network: true", "Access-Control-Max-Age: 600"]
        }
        var data = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        data.append(body)
        client.socket.send(content: data, completion: .contentProcessed { [weak self, weak client] _ in
            Task { @MainActor in if let client { self?.close(client) } }
        })
    }

    func command(_ name: String, _ args: [String: Any]) throws -> [String: Any] {
        switch name {
        case "remote.rendererReady":
            ready = true
            browseViews = args["browseViews"] as? [[String: String]] ?? []
            sortCaps = args["sortCaps"] as? [String] ?? []
            enabled = defaults.bool(forKey: "effetune.ios.remote.enabled")
            if enabled { do { try start() } catch { failed = true; enabled = false } }
        case "remote.rendererUnavailable": rendererLeft()
        case "remote.getStatus": break
        case "remote.configure":
            guard let allow = args["enabled"] as? Bool else { throw IOSServiceError("invalid-request") }
            stop()
            enabled = allow
            if !allow { tls = nil; pairing.revoke() }
            failed = false
            do { if allow { try start() } } catch { enabled = false; failed = true; emit("remote-status", status()); throw error }
            defaults.set(allow, forKey: "effetune.ios.remote.enabled")
        case "remote.rotateToken":
            pairing.revoke()
            emit("ios-gateway-revoked", [:])
            token = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            defaults.set(token, forKey: "effetune.ios.remote.token")
            media.removeAll()
            IOSRemoteUpgrade.authority.configure(host: authority, token: token, origin: baseOrigin)
            for client in Array(clients.values) { close(client, unauthorized: client.websocket != nil) }
        case "remote.pairDecision":
            let accepted = pairing.decide(args)
            IOSRemoteUpgrade.authority.setGrants(pairing.grants)
            return ["accepted": accepted]
        case "remote.copyLink":
            guard port != 0 else { throw IOSServiceError("unavailable") }
            UIPasteboard.general.string = link
            return ["copied": true]
        case "remote.linkQr":
            guard port != 0, let filter = CIFilter(name: "CIQRCodeGenerator") else { throw IOSServiceError("unavailable") }
            filter.setValue(Data(link.utf8), forKey: "inputMessage")
            guard let image = filter.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)),
                  let cg = CIContext().createCGImage(image, from: image.extent), let png = UIImage(cgImage: cg).pngData()
            else { throw IOSServiceError("unavailable") }
            return ["url": "data:image/png;base64," + png.base64EncodedString()]
        case "remote.authorize", "remote.respond", "remote.respondPart":
            guard enabled, ready, let id = args["requestId"] as? String, let client = clients[id], client.waiting else {
                throw IOSServiceError("unauthorized")
            }
            if name == "remote.authorize" { return ["current": true] }
            if name == "remote.respondPart" {
                guard args["status"] as? Int == 200, let total = args["total"] as? Int, (1...16 * 1024 * 1024).contains(total),
                      let offset = args["offset"] as? Int, offset == client.buffer.count,
                      offset == 0 || total == client.responseSize, let encoded = args["data"] as? String,
                      let chunk = Data(base64Encoded: encoded), !chunk.isEmpty, chunk.count <= 256 * 1024,
                      chunk.count <= total - offset,
                      clients.values.reduce(0, { $0 + $1.buffer.count }) + chunk.count <= 16 * 1024 * 1024
                else { throw IOSServiceError("invalid-request") }
                client.responseSize = total
                client.buffer.append(chunk)
                if client.buffer.count == total {
                    let body = client.buffer
                    client.buffer = Data()
                    send(client, status: 200, body: body)
                }
                return ["accepted": true]
            }
            guard let status = args["status"] as? Int, [200, 400, 403, 409].contains(status), let body = args["body"] as? [String: Any]
            else { throw IOSServiceError("invalid-request") }
            reply(client, status: status, object: body)
            return ["accepted": true]
        case "share.start", "share.stop", "share.notify", "share.status":
            if name != "share.status" {
                if name != "share.notify" {
                    guard let ids = args["folderIds"] as? [String], ids.count <= 1024 else { throw IOSServiceError("invalidSharing") }
                    defaults.set(ids, forKey: "effetune.ios.share.folders")
                    defaults.set(name == "share.start", forKey: "effetune.ios.share.enabled")
                }
                media = media.filter { $0.value.gateway }
                for client in Array(clients.values) where !client.gateway && client.websocket == nil { close(client) }
                updateID += 1
            }
            return ["enabled": sharing, "folderIds": sharedFolders, "id": playerID, "updateId": updateID,
                    "baseUrl": port == 0 ? "" : "http://\(address):\(port)"]
        case "remote.gatewayStatus", "remote.setGateway", "remote.invalidateGateway":
            var discoveryAdded = false
            if name != "remote.gatewayStatus" {
                emit("ios-gateway-revoked", [:])
                if name == "remote.setGateway" {
                    guard let libraries = args["libraries"] as? Bool, let players = args["players"] as? Bool else { throw IOSServiceError("invalid-request") }
                    discoveryAdded = (libraries && !allowLibraries) || (players && !allowPlayers)
                    defaults.set(libraries, forKey: "effetune.ios.gateway.libraries")
                    defaults.set(players, forKey: "effetune.ios.gateway.players")
                }
                media = media.filter { !$0.value.gateway }
                for client in Array(clients.values) where client.gateway { close(client) }
            }
            var status = ["libraries": allowLibraries, "players": allowPlayers]
            if name == "remote.setGateway" { status["discoveryAdded"] = discoveryAdded }
            return status
        case "share.issueGrant", "share.issueArtwork":
            let artOnly = name == "share.issueArtwork"
            guard enabled, ready, let id = args["requestId"] as? String, let client = clients[id], client.waiting,
                  client.route == (artOnly ? "browse" : "resolve"), let origin = client.origin
            else { throw IOSServiceError("forbidden") }
            let gateway = client.serviceID != playerID
            if gateway {
                guard allowLibraries, args["serverId"] as? String == client.serviceID else { throw IOSServiceError("forbidden") }
            } else {
                guard sharing, args["updateId"] as? Int == updateID, artOnly || sharedFolders.contains(args["folderId"] as? String ?? "") else {
                    throw IOSServiceError("forbidden")
                }
            }
            let artwork = try (args["artwork"] as? String).map { try mediaEndpoint($0, gateway: gateway, artwork: true, serverID: client.serviceID) }
            let mime = args["mime"] as? String ?? ""
            let source: String
            if artOnly {
                guard artwork != nil, args["audience"] as? String == "browser" else { throw IOSServiceError("forbidden") }
                source = ""
            } else {
                guard let supplied = args["uri"] as? String, mime.count <= 100,
                      (mime.hasPrefix("audio/") || mime.hasPrefix("video/") || mime == "application/octet-stream"),
                      mime.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || [47, 45, 43, 46].contains($0) })
                else { throw IOSServiceError("forbidden") }
                source = try mediaEndpoint(supplied, gateway: gateway, artwork: false, serverID: client.serviceID)
            }
            var destination: [String: String]?
            if args["audience"] as? String == "player" {
                guard let target = args["target"] as? [String: Any], let host = target["hostId"] as? String,
                      let player = target["playerId"] as? String, !host.isEmpty, !player.isEmpty, host.count <= 512, player.count <= 512
                else { throw IOSServiceError("forbidden") }
                destination = ["hostId": host, "playerId": player]
            } else if args["audience"] as? String != "browser" { throw IOSServiceError("forbidden") }
            let peer = args["peer"] as? String
            if let peer { guard gateway, destination != nil, allowPlayers, Self.privateIP(peer) else { throw IOSServiceError("forbidden") } }
            let now = Date()
            media = media.filter { $0.value.expires > now }
            let existing = media.first { _, grant in
                grant.uri == source && grant.origin == origin && grant.target == destination && grant.artwork == artwork &&
                    grant.gateway == gateway && grant.peer == peer && grant.mime == mime
            }?.key
            if existing == nil, media.count >= (artOnly ? 2048 : 4096) {
                guard let oldest = media.filter({ $0.value.uri.isEmpty }).min(by: { $0.value.expires < $1.value.expires }) else {
                    throw IOSServiceError("unavailable")
                }
                media.removeValue(forKey: oldest.key)
            }
            let key = existing ?? UUID().uuidString.replacingOccurrences(of: "-", with: "")
            media[key] = MediaGrant(uri: source, artwork: artwork, gateway: gateway, peer: peer, mime: mime, origin: origin, target: destination, expires: now.addingTimeInterval(86400))
            let base: String
            if destination != nil && connection.secure {
                guard relayPort != 0 else { media.removeValue(forKey: key); throw IOSServiceError("unavailable") }
                base = "http://\(address):\(relayPort)"
            } else { base = baseOrigin }
            var result = artOnly ? [:] : ["uri": base + "/pwa/v1/media/" + key]
            if artwork != nil { result["artwork"] = base + "/pwa/v1/artwork/" + key }
            return result
        default: throw IOSServiceError("unsupported-command")
        }
        if name != "remote.getStatus" { emit("remote-status", status()) }
        return status()
    }

    private var baseOrigin: String { connection.endpoint.isEmpty ? "\(connection.secure ? "https" : "http")://\(address):\(port)" : connection.endpoint }

    func selectTLS(_ kind: String, uri: String, name: String) -> [String: String] {
        let id = UUID().uuidString
        selected[kind] = (id, IOSRemoteTLS.File(uri: uri, name: name))
        return ["selectionId": id, "fileName": name]
    }
    func loadConnection(_ command: String, _ args: [String: Any]) async throws -> [String: Any] {
        let revision = UUID()
        connectionRevision = revision
        var candidate = connection
        if command == "remote.setConnection" {
            candidate.endpoint = try IOSRemoteTLS.normalize(args["endpoint"] as? String ?? "")
            if args["clearTls"] as? Bool == true { candidate.certificate = nil; candidate.key = nil }
            for kind in ["certificate", "key"] {
                if let id = args[kind + "Selection"] as? String {
                    guard let (known, file) = selected[kind], known == id else { throw IOSServiceError("invalid-certificate") }
                    if kind == "certificate" { candidate.certificate = file } else { candidate.key = file }
                }
            }
        }
        let config = candidate
        let options: IOSRemoteIdentity?
        do { options = try await Task.detached(priority: .userInitiated) { try config.options() }.value }
        catch {
            guard connectionRevision == revision else { throw IOSServiceError("busy") }
            if command == "remote.testConnection" { return ["ok": false, "code": (error as? IOSServiceError)?.code ?? "invalid-certificate"] }
            if command == "remote.rendererReady" { tls = nil; return try self.command(command, args) }
            throw error
        }
        guard connectionRevision == revision else { throw IOSServiceError("busy") }
        if command == "remote.testConnection" {
            if damagedConnection { return ["ok": false, "code": "invalid-certificate"] }
            guard port != 0, config.secure, let url = URL(string: baseOrigin + "/remote.html") else { return ["ok": true] }
            let valid = await Task.detached {
                var request = URLRequest(url: url)
                request.httpMethod = "HEAD"; request.allowsCellularAccess = false; request.timeoutInterval = 5
                return IOSSubsonic.Transfer(limit: 4096, onResponse: { $0.statusCode == 200 }, onData: { _ in true }).run(request)
            }.value
            return valid ? ["ok": true] : ["ok": false, "code": "unreachable"]
        }
        if command == "remote.setConnection" {
            let encoded = try JSONEncoder().encode(config)
            let previous = connection, previousTLS = tls, previouslyDamaged = damagedConnection
            stop(); connection = config; tls = enabled ? options : nil; damagedConnection = false
            do { if enabled { try start() } }
            catch { connection = previous; tls = previousTLS; damagedConnection = previouslyDamaged; if enabled { try? start() }; throw error }
            defaults.set(encoded, forKey: "effetune.ios.remote.tls")
            selected.removeAll()
            emit("remote-status", status())
            return status()
        }
        tls = command == "remote.rendererReady" && !defaults.bool(forKey: "effetune.ios.remote.enabled") ? nil : options
        return try self.command(command, args)
    }
    private func mediaEndpoint(_ input: String, gateway: Bool, artwork: Bool, serverID: String) throws -> String {
        if !gateway && !artwork && input.hasPrefix("content://effetune-ios/tree/") { return input }
        guard let url = URLComponents(string: input), url.user == nil, url.password == nil, url.fragment == nil else { throw IOSServiceError("forbidden") }
        if !gateway {
            let prefix = artwork ? "/artwork/" : "/media/"
            guard url.scheme == "http", url.host == address, url.port == 47301, url.query == nil, url.path.hasPrefix(prefix),
                  String(url.path.dropFirst(prefix.count)).range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil else { throw IOSServiceError("forbidden") }
            guard let signed = try IOSUPnP.shared.register(["url": input])["playbackUrl"] else { throw IOSServiceError("forbidden") }
            return signed
        }
        guard url.scheme == "http", url.host == "127.0.0.1", url.port == 18765,
              (url.path == "/upnp-media" && IOSUPnP.shared.isLibraryMedia(url, serverID: serverID, artwork: artwork)) ||
              (url.path == (artwork ? "/subsonic/artwork" : "/subsonic/stream") &&
               url.queryItems?.first(where: { $0.name == "source" })?.value == serverID) else { throw IOSServiceError("forbidden") }
        return input
    }

    func socketCommand(_ name: String, _ args: [String: Any]) async throws -> [String: Any] {
        guard ready, enabled, let id = args["clientId"] as? String, let socket = clients[id]?.websocket else {
            throw IOSServiceError("unauthorized")
        }
        if name == "remoteSocket.hello" {
            _ = try await socket.command("remoteSocket.authorize", args)
            var info: [String: String] = [:]
            for field in ["app", "version", "build"] {
                if let value = args[field] as? String {
                    let clean = value.components(separatedBy: .controlCharacters).joined().trimmingCharacters(in: .whitespacesAndNewlines)
                    if !clean.isEmpty { info[field] = String(clean.prefix(80)) }
                }
            }
            clients[id]?.clientInfo = info
            emit("remote-status", status())
            return ["accepted": true]
        }
        return try await socket.command(name, args)
    }
}
