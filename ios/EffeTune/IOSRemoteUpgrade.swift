import Foundation
import Network

// Select HTTP or WebSocket before the connection becomes ready. Network.framework
// performs the WebSocket handshake, masking, continuation frames and ping/pong.
final class IOSRemoteUpgrade: NWProtocolFramerImplementation {
    static let label = "EffeTune remote HTTP upgrade"
    static let definition = NWProtocolFramer.Definition(implementation: IOSRemoteUpgrade.self)
    static let authority = Authority()
    private var selected = false

    final class Authority: @unchecked Sendable {
        enum Admission { case full, effects, paired, unauthorized }
        private let lock = NSLock()
        private var host = ""
        private var origin = ""
        private var token = ""
        private var grants: [String: String] = [:]
        private var peers: [NWEndpoint: Admission] = [:]

        func configure(host: String = "", token: String = "", origin: String = "", grants: [String: String] = [:]) {
            lock.lock(); defer { lock.unlock() }
            self.host = host
            self.origin = origin
            self.token = token
            self.grants = grants
            peers.removeAll()
        }

        func take(_ endpoint: NWEndpoint) -> Admission? {
            lock.lock(); defer { lock.unlock() }
            return peers.removeValue(forKey: endpoint)
        }
        func setGrants(_ value: [String: String]) {
            lock.lock(); defer { lock.unlock() }
            if grants.contains(where: { value[$0.key] != $0.value }) {
                peers = peers.mapValues { $0 == .paired ? .unauthorized : $0 }
            }
            grants = value
        }

        func admit(_ endpoint: NWEndpoint, target: URLComponents, fields: [String: String]) -> Bool {
            lock.lock(); defer { lock.unlock() }
            guard !token.isEmpty, fields["host"] == host, target.host == nil, target.fragment == nil,
                  peers.count < 16 else { return false }
            let origin = fields["origin"]
            let limited = target.path == "/pwa/v1/effects"
            guard limited ? origin.map(IOSRemotePlayer.allowedOrigin) == true :
                    (target.path == "/" || target.path == "/remote.html") && (origin == nil || origin == self.origin) else { return false }
            let supplied = target.queryItems?.first?.value ?? ""
            let scoped = target.queryItems == [.init(name: "t", value: supplied)] && origin == nil && target.path == "/" &&
                { if case .hostPort(let peer, _) = endpoint { return grants[IOSPairing.digest(supplied)] == "\(peer)" }; return false }()
            peers[endpoint] = target.queryItems == [URLQueryItem(name: "t", value: token)] ? (limited ? .effects : .full) : scoped ? .paired : .unauthorized
            return true
        }
    }

    required init(framer: NWProtocolFramer.Instance) {}
    func start(framer: NWProtocolFramer.Instance) -> NWProtocolFramer.StartResult { .willMarkReady }

    func handleInput(framer: NWProtocolFramer.Instance) -> Int {
        if selected { return 0 }
        var header: String?
        var count = 0
        var invalid = false
        _ = framer.parseInput(minimumIncompleteLength: 1, maximumLength: 8192) { pointer, complete in
            if let pointer {
                count = pointer.count
                let data = Data(pointer)
                if let end = data.range(of: Data("\r\n\r\n".utf8)) {
                    header = String(data: data[..<end.lowerBound], encoding: .ascii)
                    invalid = header == nil
                } else { invalid = count >= 8192 || complete }
            } else { invalid = complete }
            return 0
        }
        if invalid { framer.markFailed(error: .posix(.EINVAL)); return 0 }
        guard let header else { return count + 1 }
        let lines = header.components(separatedBy: "\r\n")
        var fields: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { framer.markFailed(error: .posix(.EINVAL)); return 0 }
            let name = line[..<colon].lowercased()
            guard fields[name] == nil else { framer.markFailed(error: .posix(.EINVAL)); return 0 }
            fields[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        if fields["upgrade"]?.lowercased() == "websocket" {
            let request = lines[0].components(separatedBy: " ")
            guard request.count == 3, request[0] == "GET", request[2] == "HTTP/1.1", let endpoint = framer.remote,
                  let target = URLComponents(string: request[1]), Self.authority.admit(endpoint, target: target, fields: fields) else {
                framer.markFailed(error: .posix(.EACCES)); return 0
            }
            let options = NWProtocolWebSocket.Options()
            options.autoReplyPing = true
            options.maximumMessageSize = 4 * 1024 * 1024
            options.setClientRequestHandler(.global()) { _, _ in
                NWProtocolWebSocket.Response(status: .accept, subprotocol: nil, additionalHeaders: nil)
            }
            do { try framer.prependApplicationProtocol(options: options) }
            catch { _ = Self.authority.take(endpoint); framer.markFailed(error: .posix(.EPROTO)); return 0 }
        }
        selected = true
        framer.markReady()
        // parseInput only inspected these bytes. Deliver the entire prefix, including any body,
        // before switching subsequent input to passthrough.
        guard framer.deliverInputNoCopy(length: count, message: NWProtocolFramer.Message(instance: framer), isComplete: true) else {
            if let endpoint = framer.remote { _ = Self.authority.take(endpoint) }
            framer.markFailed(error: .posix(.EIO)); return 0
        }
        framer.passThroughInput()
        framer.passThroughOutput()
        return 0
    }

    func handleOutput(framer: NWProtocolFramer.Instance, message: NWProtocolFramer.Message, messageLength: Int, isComplete: Bool) {
        do { try framer.writeOutputNoCopy(length: messageLength) }
        catch { framer.markFailed(error: .posix(.EIO)) }
    }
    func wakeup(framer: NWProtocolFramer.Instance) {}
    func stop(framer: NWProtocolFramer.Instance) -> Bool { true }
    func cleanup(framer: NWProtocolFramer.Instance) {}
}
