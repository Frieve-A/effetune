import Darwin
import Foundation
import Network

// Resolve once per transfer. Player descriptions, control and effects must reach their
// advertised LAN peer. Received media may also reach public unicast addresses.
struct IOSNetworkRoute {
    enum Policy { case media, control(String?) }
    let host: String, address: String, port: UInt16
    let named: Bool

    static func endpoint(_ value: Any?) throws -> URL {
        guard let text = value as? String, text.utf8.count <= 4000, let parts = URLComponents(string: text),
              let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              parts.user == nil, parts.password == nil, parts.fragment == nil,
              let rawHost = parts.host, !rawHost.isEmpty, rawHost.utf8.count <= 255,
              parts.port.map({ (1...65535).contains($0) }) ?? true, let url = parts.url else { throw HostError.invalid }
        let host = unbracket(rawHost)
        guard host.utf8.allSatisfy({ (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || [45, 46, 58].contains($0) }),
              host.lowercased() != "localhost", !host.lowercased().hasSuffix(".localhost") else { throw HostError.invalid }
        return url
    }
    static func unbracket(_ host: String) -> String { host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host }
    static func allowedMediaAddress(_ address: String) -> Bool {
        if let ip = IPv4Address(address) {
            let b = Array(ip.rawValue)
            return b[0] != 0 && b[0] != 127 && !(b[0] == 169 && b[1] == 254) && b[0] < 224
        }
        guard let ip = IPv6Address(address) else { return false }
        let b = Array(ip.rawValue)
        if b.prefix(10).allSatisfy({ $0 == 0 }) && b[10] == 255 && b[11] == 255 {
            return allowedMediaAddress(b.suffix(4).map(String.init).joined(separator: "."))
        }
        return !b.prefix(12).allSatisfy({ $0 == 0 }) && b[0] != 255 && !(b[0] == 254 && b[1] >= 128)
    }
    init(_ url: URL, policy: Policy) throws {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false), let value = parts.host,
              let port = UInt16(exactly: parts.port ?? (parts.scheme == "https" ? 443 : 80)), port > 0 else { throw HostError.invalid }
        host = Self.unbracket(value).lowercased()
        self.port = port
        named = IPv4Address(host) == nil && IPv6Address(host) == nil
        let allowed: (String) -> Bool = { ip in
            switch policy {
            case .media: return Self.allowedMediaAddress(ip)
            case .control(let advertised): return IOSUPnP.privateAddress(ip) && (advertised == nil || advertised == ip)
            }
        }
        if !named { guard allowed(host) else { throw HostError.invalid }; address = host; return }
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC; hints.ai_socktype = SOCK_STREAM; hints.ai_protocol = IPPROTO_TCP
        var records: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, nil, &hints, &records) == 0, let first = records else { throw IOSServiceError("unreachable") }
        defer { freeaddrinfo(first) }
        var cursor: UnsafeMutablePointer<addrinfo>? = first
        while let row = cursor?.pointee {
            var numeric = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(row.ai_addr, row.ai_addrlen, &numeric, socklen_t(numeric.count), nil, 0, NI_NUMERICHOST) == 0 {
                let ip = String(cString: numeric)
                if allowed(ip) { address = ip; return }
            }
            cursor = row.ai_next
        }
        throw HostError.invalid
    }
}

// URLSession keeps the original URL for HTTP Host, TLS/SNI and WebSocket. Its
// authenticated, single-use SOCKS connection can only open this preselected IP and port.
final class IOSPinnedConnection: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.frieve.effetune.pinned-connection")
    private let route: IOSNetworkRoute
    private let listener: NWListener
    private var client: NWConnection?, upstream: NWConnection?
    private let password = UUID().uuidString
    private var established = false, closed = false
    private var completed = 0
    private init(route: IOSNetworkRoute) throws {
        self.route = route
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }
    static func open(_ route: IOSNetworkRoute) throws -> IOSPinnedConnection? {
        guard route.named else { return nil }
        let tunnel = try IOSPinnedConnection(route: route)
        try tunnel.start()
        return tunnel
    }
    // Called on a transfer worker before a URLSession is created.
    private func start() throws {
        let started = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            switch state { case .ready, .failed, .cancelled: started.signal(); default: break }
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self, !self.closed, self.client == nil, case .hostPort(.ipv4(let ip), _) = connection.endpoint,
                  ip.rawValue == Data([127, 0, 0, 1]) else { connection.cancel(); return }
            self.client = connection; self.listener.cancel()
            connection.start(queue: self.queue)
            self.queue.asyncAfter(deadline: .now() + 10) { [weak self] in if self?.established == false { self?.finish() } }
            self.read(2) { header in
                guard header[0] == 5, header[1] > 0 else { self.finish(); return }
                self.read(Int(header[1])) { methods in
                    guard methods.contains(2) else { self.finish(); return }
                    self.reply([5, 2]) { self.authenticate() }
                }
            }
        }
        listener.start(queue: queue)
        guard started.wait(timeout: .now() + 5) == .success, listener.port != nil else { close(); throw IOSServiceError("unreachable") }
    }
    func configure(_ config: URLSessionConfiguration) throws {
        guard let port = listener.port else { throw IOSServiceError("unreachable") }
        var proxy = ProxyConfiguration(socksv5Proxy: .hostPort(host: "127.0.0.1", port: port))
        proxy.allowFailover = false
        proxy.matchDomains = [route.host]
        proxy.applyCredential(username: "effetune", password: password)
        config.proxyConfigurations = [proxy]
    }
    func close() { queue.sync { finish() } }
    var forwarded: Bool { queue.sync { established } }
    private func finish() {
        guard !closed else { return }
        closed = true; listener.cancel(); client?.cancel(); upstream?.cancel()
        client = nil; upstream = nil
    }
    private func read(_ count: Int, _ then: @escaping ([UInt8]) -> Void) {
        guard count > 0 else { finish(); return }
        client?.receive(minimumIncompleteLength: count, maximumLength: count) { data, _, _, error in
            guard error == nil, let data, data.count == count, !self.closed else { self.finish(); return }
            then(Array(data))
        }
    }
    private func reply(_ data: [UInt8], _ then: @escaping () -> Void) {
        client?.send(content: Data(data), completion: .contentProcessed { error in
            if error == nil && !self.closed { then() } else { self.finish() }
        })
    }
    private func authenticate() {
        read(2) { h in
            guard h == [1, 8] else { self.finish(); return }
            self.read(9) { user in
                guard user.prefix(8).elementsEqual("effetune".utf8), Int(user[8]) == self.password.utf8.count else { self.finish(); return }
                self.read(Int(user[8])) { pass in
                    guard pass.elementsEqual(self.password.utf8) else { self.finish(); return }
                    self.reply([1, 0]) { self.destination() }
                }
            }
        }
    }
    private func destination() {
        read(4) { header in
            guard header.prefix(3).elementsEqual([5, 1, 0]) else { self.finish(); return }
            switch header[3] {
            case 3:
                self.read(1) { length in self.read(Int(length[0])) { name in
                    guard String(bytes: name, encoding: .ascii)?.lowercased() == self.route.host else { self.finish(); return }
                    self.connect()
                } }
            case 1, 4:
                self.read(header[3] == 1 ? 4 : 16) { raw in
                    let expected = IPv4Address(self.route.address)?.rawValue ?? IPv6Address(self.route.address)?.rawValue
                    guard expected == Data(raw) else { self.finish(); return }
                    self.connect()
                }
            default: self.finish()
            }
        }
    }
    private func connect() {
        read(2) { bytes in
            guard UInt16(bytes[0]) << 8 | UInt16(bytes[1]) == self.route.port, let client = self.client,
                  let port = NWEndpoint.Port(rawValue: self.route.port) else { self.finish(); return }
            let parameters = NWParameters.tcp
            parameters.prohibitedInterfaceTypes = [.cellular]; parameters.preferNoProxies = true
            let upstream = NWConnection(host: NWEndpoint.Host(self.route.address), port: port, using: parameters)
            self.upstream = upstream
            upstream.stateUpdateHandler = { [weak self = self, weak upstream] state in
                guard let self, let upstream else { return }
                switch state {
                case .ready:
                    self.established = true
                    self.reply([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]) {
                        self.pump(client, to: upstream); self.pump(upstream, to: client)
                    }
                case .failed, .cancelled: self.finish()
                default: break
                }
            }
            upstream.start(queue: self.queue)
        }
    }
    private func pump(_ from: NWConnection, to: NWConnection) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, eof, error in
            guard !self.closed, error == nil else { self.finish(); return }
            to.send(content: data, contentContext: eof ? .finalMessage : .defaultMessage, isComplete: true,
                    completion: .contentProcessed { error in
                guard !self.closed, error == nil else { self.finish(); return }
                if eof { self.completed += 1; if self.completed == 2 { self.finish() } }
                else { self.pump(from, to: to) }
            })
        }
    }
}
