import Foundation
import CryptoKit
import Security
import UIKit

// The renderer identifies a discovered speaker. Its approved token never crosses the WebKit bridge.
@MainActor final class IOSRemotePeer: NSObject, URLSessionWebSocketDelegate {
    private struct Peer: Equatable {
        let player: String, origin: String, descriptor: String, address: String, host: String
        init?(_ fields: [String: Any]) {
            guard let player = fields["playerId"] as? String, (1...512).contains(player.utf8.count),
                  let descriptor = fields["descriptorId"] as? String, (1...512).contains(descriptor.utf8.count),
                  player.rangeOfCharacter(from: .controlCharacters) == nil, descriptor.rangeOfCharacter(from: .controlCharacters) == nil,
                  let address = fields["address"] as? String, IOSUPnP.privateAddress(address),
                  let origin = fields["origin"] as? String, let url = URLComponents(string: origin), let scheme = url.scheme,
                  ["https", "http"].contains(scheme), let host = url.host, (try? IOSNetworkRoute.endpoint(origin)) != nil, url.path.isEmpty,
                  url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
                  url.port.map({ (1...65535).contains($0) }) ?? true else { return nil }
            self.player = player; self.origin = origin; self.descriptor = descriptor; self.address = address; self.host = host
        }
        var secure: Bool { origin.hasPrefix("https://") }
        var key: String { "v2-" + IOSPairing.digest(IOSEffectsApproval.account(player: player, origin: origin)) }
        var legacyKey: String { IOSPairing.digest(player + "\n" + origin + "\n" + descriptor) }
    }
    private final class Connection {
        let session: URLSession, host: String, expectedKey: String?
        let port: Int
        let tunnel: IOSPinnedConnection?
        var verifiedKey: String?
        init(_ session: URLSession, peer: Peer, expectedKey: String?, tunnel: IOSPinnedConnection?) {
            self.session = session; host = peer.host; self.expectedKey = expectedKey; self.tunnel = tunnel
            port = URLComponents(string: peer.origin)?.port ?? (peer.secure ? 443 : 80)
        }
    }
    private let emit: (String, [String: Any]) -> Void
    private var connections: [ObjectIdentifier: Connection] = [:]
    private var connectionRequest = UUID()
    private func openConnection(_ peer: Peer, expectedKey: String? = nil) async throws -> Connection {
        // A fresh TLS session must authenticate its peer before sending the HTTP request.
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false; config.httpCookieStorage = nil; config.urlCredentialStorage = nil
        config.urlCache = nil; config.allowsCellularAccess = false
        let url = try IOSNetworkRoute.endpoint(peer.origin)
        let tunnel = try await Task.detached { try IOSPinnedConnection.open(IOSNetworkRoute(url, policy: .control(peer.address))) }.value
        do {
            guard !Task.isCancelled, approvedTargets[peer.player] == peer else { throw HostError.unavailable }
            try tunnel?.configure(config)
        } catch { tunnel?.close(); throw error }
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let value = Connection(session, peer: peer, expectedKey: expectedKey, tunnel: tunnel)
        connections[ObjectIdentifier(session)] = value
        return value
    }
    private func end(_ connection: Connection) {
        connections.removeValue(forKey: ObjectIdentifier(connection.session))
        connection.session.invalidateAndCancel()
        connection.tunnel?.close()
    }
    private var approvedTargets: [String: Peer] = [:]
    private var pending: (id: String, peer: Peer, task: Task<Void, Never>)?
    private var active: (id: String, peer: Peer, task: URLSessionWebSocketTask, connection: Connection, token: String)?
    private var sendParts: (id: String, text: String)?
    private var receipt: (id: String, end: Int, resume: CheckedContinuation<Bool, Never>, timeout: DispatchWorkItem)?
    init(emit: @escaping (String, [String: Any]) -> Void) { self.emit = emit }
    private func keyQuery(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.frieve.effetune.remote.effects",
         kSecAttrAccount as String: account]
    }
    private func read(_ account: String) -> Data? {
        var query = keyQuery(account); query[kSecReturnData as String] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return data
    }
    private func grant(_ peer: Peer) -> IOSEffectsApproval? {
        if let data = read(peer.key) {
            guard let value = try? JSONDecoder().decode(IOSEffectsApproval.self, from: data),
                  value.acceptsAdvertisement(secure: peer.secure, descriptor: peer.descriptor),
                  peer.secure || (value.address ?? peer.host) == peer.address else { return nil }
            return value
        }
        // Existing installations only approved this particular advertisement.
        guard peer.host == peer.address, let data = read(peer.legacyKey), let token = String(data: data, encoding: .utf8),
              Self.validToken(token) else { return nil }
        return IOSEffectsApproval(token: token, descriptor: peer.descriptor, publicKey: nil)
    }
    private func save(_ token: String, peer: Peer, publicKey: String?) -> Bool {
        guard !peer.secure || publicKey != nil,
              let data = try? JSONEncoder().encode(IOSEffectsApproval(token: token, descriptor: peer.descriptor, publicKey: publicKey, address: peer.address)) else { return false }
        let query = keyQuery(peer.key)
        let fields: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
        let saved = status == errSecSuccess || (status == errSecItemNotFound && SecItemAdd(query.merging(fields) { _, new in new } as CFDictionary, nil) == errSecSuccess)
        if saved { SecItemDelete(keyQuery(peer.legacyKey) as CFDictionary) }
        return saved
    }
    private static func validToken(_ token: String) -> Bool {
        token.range(of: "^[A-Za-z0-9_-]{4,64}$", options: .regularExpression) != nil
    }
    private func event(_ id: String, _ type: String, _ fields: [String: Any] = [:]) {
        emit("remote-client-event", fields.merging(["connectionId": id, "type": type]) { _, fixed in fixed })
    }
    private func finish(_ id: String, status: String) {
        guard pending?.id == id else { return }
        pending = nil
        emit("remote-client-event", ["type": "pairResult", "requestId": id, "ok": status == "approved", "status": status])
    }
    private func cancelPending() {
        if let job = pending { job.task.cancel(); finish(job.id, status: "cancelled") }
    }
    private func close(_ code: Int, revoked: Bool = true) {
        guard let socket = active else { return }
        active = nil; sendParts = nil
        completeReceipt(false)
        if code == 4401, revoked, grant(socket.peer)?.token == socket.token {
            SecItemDelete(keyQuery(socket.peer.key) as CFDictionary)
            SecItemDelete(keyQuery(socket.peer.legacyKey) as CFDictionary)
        }
        socket.task.cancel(with: .goingAway, reason: nil)
        end(socket.connection)
        event(socket.id, "close", ["code": code])
    }
    private func completeReceipt(_ accepted: Bool) {
        guard let part = receipt else { return }
        receipt = nil; part.timeout.cancel(); part.resume.resume(returning: accepted)
    }
    // Wait for the renderer before consuming more socket data, including large effect/IR snapshots.
    private func deliver(_ text: String, connection: String) async -> Bool {
        let source = text as NSString, total = source.length
        guard total > 0, text.utf8.count <= 4 * 1024 * 1024 else { return false }
        let id = UUID().uuidString
        var offset = 0
        while offset < total {
            guard active?.id == connection else { return false }
            var end = min(total, offset + 65536)
            if end < total, (0xD800...0xDBFF).contains(source.character(at: end - 1)) { end -= 1 }
            let data = source.substring(with: NSRange(location: offset, length: end - offset))
            let received: Bool = await withCheckedContinuation { resume in
                let timeout = DispatchWorkItem { [weak self] in self?.completeReceipt(false) }
                receipt = (id, end, resume, timeout)
                DispatchQueue.main.asyncAfter(deadline: .now() + 15, execute: timeout)
                event(connection, "message", ["messageId": id, "total": total, "offset": offset, "data": data, "done": end == total])
            }
            guard received else { return false }
            offset = end
        }
        return true
    }
    func reset() {
        connectionRequest = UUID()
        cancelPending(); close(1001); approvedTargets.removeAll()
        for connection in Array(connections.values) { end(connection) }
    }
    private func pair(_ peer: Peer, id: String) async {
        do {
            guard let url = URL(string: peer.origin + IOSPairing.path) else { throw HostError.invalid }
            var request = URLRequest(url: url); request.httpMethod = "POST"; request.timeoutInterval = 65
            request.setValue("1", forHTTPHeaderField: "X-EffeTune-Pairing"); request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: ["playerId": peer.player, "clientName": UIDevice.current.model + " EffeTune"])
            let connection = try await openConnection(peer)
            defer { end(connection) }
            let (stream, response) = try await connection.session.bytes(for: request)
            guard connection.tunnel?.forwarded != false, let http = response as? HTTPURLResponse,
                  [200, 409].contains(http.statusCode), response.expectedContentLength <= 4096 else { throw HostError.invalid }
            var data = Data()
            for try await byte in stream { guard data.count < 4096 else { throw HostError.invalid }; data.append(byte) }
            guard pending?.id == id, approvedTargets[peer.player] == peer,
                  let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { throw HostError.invalid }
            if http.statusCode == 200, result["status"] as? String == "approved", result["playerId"] as? String == peer.player,
               let pass = result["token"] as? String, Self.validToken(pass),
               save(pass, peer: peer, publicKey: connection.verifiedKey) {
                finish(id, status: "approved")
            } else {
                let status = result["status"] as? String ?? ""
                finish(id, status: ["denied", "expired", "busy", "cancelled"].contains(status) ? status : "unavailable")
            }
        } catch { finish(id, status: "unavailable") }
    }
    func handle(_ name: String, args: [String: Any]) async throws -> [String: Any] {
        if name == "remoteClient.targets" {
            var next: [String: Peer] = [:]
            for row in (args["targets"] as? [[String: Any]] ?? []).prefix(256) { if let peer = Peer(row) { next[peer.player] = peer } }
            approvedTargets = next
            if let job = pending, next[job.peer.player] != job.peer { cancelPending() }
            if let socket = active, next[socket.peer.player] != socket.peer { close(1001) }
            return [:]
        }
        let peer = Peer(args).flatMap { approvedTargets[$0.player] == $0 ? $0 : nil }
        switch name {
        case "remoteClient.getConnection": return ["registered": peer.flatMap(grant) != nil, "requestAvailable": peer != nil]
        case "remoteClient.requestConnection":
            guard let peer, let id = args["requestId"] as? String, !id.isEmpty, id.count <= 128 else { return ["started": false, "status": "unavailable"] }
            guard pending == nil else { return ["started": false, "status": "busy"] }
            pending = (id, peer, Task { await self.pair(peer, id: id) }); return ["started": true]
        case "remoteClient.cancel":
            guard let id = args["requestId"] as? String, pending?.id == id else { return ["cancelled": false] }
            cancelPending(); return ["cancelled": true]
        case "remoteClient.connect":
            guard let peer, let saved = grant(peer), var url = URLComponents(string: peer.origin) else { return ["ok": false, "status": "unavailable"] }
            close(1001)
            let attempt = UUID()
            connectionRequest = attempt
            url.scheme = peer.secure ? "wss" : "ws"; url.path = "/"; url.queryItems = [.init(name: "t", value: saved.token)]
            guard let link = url.url else { throw HostError.invalid }
            var request = URLRequest(url: link); request.timeoutInterval = 10
            let connection = try await openConnection(peer, expectedKey: saved.publicKey)
            guard connectionRequest == attempt, grant(peer)?.token == saved.token else { end(connection); throw HostError.unavailable }
            let socket = connection.session.webSocketTask(with: request); socket.maximumMessageSize = 4 * 1024 * 1024
            let id = "ios-effects-" + UUID().uuidString
            active = (id, peer, socket, connection, saved.token); socket.resume()
            return ["ok": true, "connectionId": id]
        case "remoteClient.disconnect":
            if let id = args["connectionId"] as? String, active?.id == id { close(1000) }
            return ["ok": true]
        case "remoteClient.send":
            guard let socket = active, socket.id == args["connectionId"] as? String else { return ["sent": false] }
            if let received = args["received"] as? Int {
                guard let part = receipt, part.end == received, part.id == args["messageId"] as? String else { return ["sent": false] }
                completeReceipt(true); return ["sent": true]
            }
            guard let part = args["data"] as? String else { return ["sent": false] }
            var text = part
            if let id = args["messageId"] as? String {
                guard let offset = args["offset"] as? Int, let total = args["total"] as? Int, (1...4 * 1024 * 1024).contains(total),
                      offset == (sendParts?.text.utf16.count ?? 0), offset == 0 || sendParts?.id == id,
                      part.utf16.count <= total - offset else { throw HostError.invalid }
                text = (sendParts?.text ?? "") + part
                if text.utf16.count < total { sendParts = (id, text); return ["sent": true] }
                sendParts = nil
            }
            let ops = ["hello", "get", "chain", "params", "bypass", "listPresets", "getPreset", "savePreset", "listIRs", "getIR", "putIR", "selectIR",
                       "edit", "history", "slot", "copySlot", "presets", "loadPreset", "deletePreset", "describeEffects"]
            guard text.utf8.count <= 4 * 1024 * 1024, let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  let op = object["op"] as? String, ops.contains(op) else { throw HostError.invalid }
            try await socket.task.send(.string(text)); return ["sent": active?.id == socket.id]
        default: throw HostError.invalid
        }
    }
    nonisolated func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                                completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust, let trust = space.serverTrust,
              SecTrustEvaluateWithError(trust, nil), let key = SecTrustCopyKey(trust),
              let bytes = SecKeyCopyExternalRepresentation(key, nil) as Data? else {
            completionHandler(.cancelAuthenticationChallenge, nil); return
        }
        let fingerprint = Data(SHA256.hash(data: bytes)).base64EncodedString()
        Task { @MainActor in
            guard let connection = connections[ObjectIdentifier(session)], connection.host.caseInsensitiveCompare(space.host) == .orderedSame,
                  connection.port == space.port, connection.tunnel?.forwarded != false else {
                completionHandler(.cancelAuthenticationChallenge, nil); return
            }
            if !IOSEffectsApproval.acceptsVerifiedKey(fingerprint, expectedKey: connection.expectedKey) {
                completionHandler(.cancelAuthenticationChallenge, nil)
                if active?.connection === connection { close(4401, revoked: false) }
                return
            }
            connection.verifiedKey = fingerprint
            completionHandler(.useCredential, URLCredential(trust: trust))
        }
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                                newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    nonisolated func urlSession(_ session: URLSession, webSocketTask socket: URLSessionWebSocketTask, didOpenWithProtocol protocolName: String?) {
        Task { @MainActor in
            guard let current = active, current.task === socket else { return }
            guard current.connection.tunnel?.forwarded != false else { close(1006); return }
            event(current.id, "open")
            do {
                while active?.id == current.id {
                    guard case .string(let text) = try await socket.receive(), active?.id == current.id else { break }
                    if !(await deliver(text, connection: current.id)) { break }
                }
            } catch { /* A close frame or transport failure completes the session. */ }
            if active?.id == current.id { close(socket.closeCode == .invalid ? 1006 : socket.closeCode.rawValue) }
        }
    }
    nonisolated func urlSession(_ session: URLSession, webSocketTask socket: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        Task { @MainActor in if active?.task === socket { close(closeCode.rawValue) } }
    }
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if error != nil { Task { @MainActor in if let socket = active?.task, socket === task { close(socket.closeCode == .invalid ? 1006 : socket.closeCode.rawValue) } } }
    }
}
