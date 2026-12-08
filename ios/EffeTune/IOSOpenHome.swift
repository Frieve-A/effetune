import Foundation
import UIKit

@MainActor final class IOSOpenHome {
    private let emit: (String, [String: Any]) -> Void
    private var runtime: OpenHomeRuntime?
    private var generation = UUID()
    private var ready = false
    private var snapshot: [String: Any]?
    private var state = "stopped"
    private var pending: [String: [String: Any]] = [:]
    private var liveSources: [String: URL] = [:]
    private var currentLive: String?
    private var resetID: String?
    private let settings = UserDefaults.standard
    private var enabled: Bool { settings.bool(forKey: "openhome.enabled") }
    private var avEnabled: Bool { settings.bool(forKey: "openhome.av") }
    private var name: String { settings.string(forKey: "openhome.name") ?? UIDevice.current.model + " EffeTune" }
    init(emit: @escaping (String, [String: Any]) -> Void) { self.emit = emit }
    var pairingPlayerID: String? { ready && enabled && state == "ready" ? "uuid:" + deviceID("openhome.udn") : nil }

    private func status() -> [String: Any] {
        ["apiVersion": 1, "enabled": enabled, "upnpAvEnabled": avEnabled, "friendlyName": name, "available": true,
         "rendererReady": ready, "localControlEnabled": false, "state": state]
    }
    private func write(_ message: [String: Any]) -> Bool {
        guard let bytes = try? JSONSerialization.data(withJSONObject: message), bytes.count <= 256 * 1024,
              let line = String(data: bytes, encoding: .utf8) else { return false }
        return runtime?.writeLine(line) == true
    }
    private func deviceID(_ key: String) -> String {
        if let id = settings.string(forKey: key) { return id }
        let id = "effetune-" + UUID().uuidString.lowercased()
        settings.set(id, forKey: key)
        return id
    }
    func owns(_ usn: String) -> Bool {
        let id = usn.components(separatedBy: "::")[0].lowercased()
        if ["effetune.ios.contentDirectory.id", "effetune.ios.remote.discovery"].contains(where: {
            settings.string(forKey: $0)?.lowercased() == id
        }) { return true }
        return ["openhome.udn", "openhome.avUdn"].contains { key in
            settings.string(forKey: key).map { id == "uuid:" + $0.lowercased() } == true
        }
    }
    private func restart() {
        generation = UUID()
        let version = generation
        for id in pending.keys { emit("openhome-cancel", ["requestId": id]) }
        pending.removeAll(); liveSources.removeAll(); currentLive = nil
        runtime?.stop(); runtime = nil
        state = "stopped"
        if ready && (enabled || avEnabled) {
            state = "starting"
            runtime = OpenHomeRuntime(output: { [weak self] line in
                DispatchQueue.main.async { if self?.generation == version { self?.receive(line) } }
            }, ended: { [weak self] in
                DispatchQueue.main.async {
                    guard let self, self.generation == version else { return }
                    self.runtime = nil; self.state = "failed"
                    self.emit("openhome-status", self.status())
                }
            })
            _ = write(["type": "configure", "protocolVersion": 1, "device": [
                "friendlyName": name, "udn": deviceID("openhome.udn"), "openHomeEnabled": enabled,
                "upnpAvEnabled": avEnabled, "upnpAvUdn": deviceID("openhome.avUdn")] as [String: Any]])
        }
        emit("openhome-status", status())
    }
    func rendererLeft() {
        guard ready || runtime != nil else { return }
        ready = false
        resetID = nil
        snapshot = nil
        restart()
    }
    @discardableResult private func fail(_ id: String, _ code: String) -> Bool {
        write(["type": "response", "requestId": id, "ok": false, "error": ["code": code]])
    }
    private func receive(_ line: String) {
        guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { return }
        if message["type"] as? String == "ready" {
            state = "ready"
            if let snapshot { _ = write(["type": "state", "snapshot": snapshot]) }
            emit("openhome-status", status())
            return
        }
        guard message["type"] as? String == "action", let id = message["requestId"] as? String else { return }
        guard ready, resetID == nil, state == "ready", pending.count < 16,
              let service = message["service"] as? String, let action = message["action"] as? String else { fail(id, "busy"); return }
        var args = message["args"] as? [String: Any] ?? [:]
        args.removeValue(forKey: "liveSessionId"); args.removeValue(forKey: "artworkUrl"); args.removeValue(forKey: "playbackUrl")
        let media = (service == "Playlist" && action == "Insert") || (service == "AVTransport" && action == "SetAVTransportURI")
        if media, let uri = args["uri"] as? String, !uri.isEmpty {
            do { args["playbackUrl"] = try IOSUPnP.shared.register(["url": uri])["playbackUrl"] }
            catch { fail(id, "invalid-uri"); return }
        }
        let pageID = UUID().uuidString.lowercased()
        pending[pageID] = ["id": id, "service": service, "action": action, "args": args]
        emit("openhome-action", ["requestId": pageID, "service": service, "action": action, "args": args,
            "localControl": false, "deadlineEpochMs": Date().addingTimeInterval(10).timeIntervalSince1970 * 1000])
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self, let old = self.pending.removeValue(forKey: pageID) else { return }
            if let token = old["live"] as? String { self.liveSources.removeValue(forKey: token) }
            self.emit("openhome-cancel", ["requestId": pageID])
            self.fail(id, "action-timeout")
        }
    }
    func handle(_ command: String, _ args: [String: Any]) async throws -> Any {
        switch command {
        case "openhome.getStatus": break
        case "openhome.rendererReady": if !ready { ready = true; restart() }
        case "openhome.rendererUnavailable": rendererLeft()
        case "openhome.setEnabled", "openhome.setUpnpAvEnabled":
            guard let value = args["enabled"] as? Bool else { throw HostError.invalid }
            let key = command == "openhome.setEnabled" ? "openhome.enabled" : "openhome.av"
            if settings.bool(forKey: key) != value {
                settings.set(value, forKey: key)
                restart()
                if ready && !enabled && !avEnabled {
                    let id = UUID().uuidString
                    resetID = id
                    emit("openhome-reset", ["resetId": id])
                }
            }
        case "openhome.setFriendlyName":
            guard let raw = args["friendlyName"] as? String, raw.count <= 128,
                  !raw.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw HostError.invalid }
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if value.isEmpty { settings.removeObject(forKey: "openhome.name") } else { settings.set(value, forKey: "openhome.name") }
            restart()
        case "openhome.resetAck":
            guard let id = args["resetId"] as? String, id == resetID else { return false }
            resetID = nil
            return true
        case "openhome.publishState":
            guard ready && (enabled || avEnabled) else { return false }
            snapshot = args
            return state == "ready" && write(["type": "state", "snapshot": args])
        case "openhome.prepareArtwork":
            guard let id = args["requestId"] as? String, let job = pending[id], let fields = job["args"] as? [String: Any],
                  fields["playbackUrl"] != nil, let artwork = args["url"] as? String else { throw HostError.invalid }
            return try IOSUPnP.shared.register(["url": artwork], artwork: true)
        case "openhome.prepareLive":
            guard let id = args["requestId"] as? String, var job = pending[id], job["service"] as? String == "AVTransport",
                  job["action"] as? String == "SetAVTransportURI", let fields = job["args"] as? [String: Any],
                  let source = fields["uri"] as? String, let url = URL(string: source),
                  url.scheme == "http", url.query == nil, url.path.range(of: "^/live/[a-f0-9]{32}$", options: .regularExpression) != nil
            else { throw HostError.invalid }
            let token = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            let grant = try IOSUPnP.shared.register(["url": source], live: true)
            job["live"] = token
            pending[id] = job
            liveSources[token] = url
            return ["liveSessionId": token, "playbackUrl": grant["playbackUrl"]!]
        case "openhome.liveFeedback":
            guard let id = args["sessionId"] as? String, let target = liveSources[id] else { return NSNull() }
            return try await IOSUPnP.shared.feedback(args, to: target)
        case "openhome.respond":
            guard let pageID = args["requestId"] as? String, let job = pending.removeValue(forKey: pageID),
                  let id = job["id"] as? String else { return false }
            let token = job["live"] as? String
            if args["ok"] as? Bool == true {
                let accepted = write(["type": "response", "requestId": id, "ok": true,
                    "result": args["result"] ?? [:] as [String: Any]])
                if accepted && job["service"] as? String == "AVTransport" && job["action"] as? String == "SetAVTransportURI" {
                    if let previous = currentLive { liveSources.removeValue(forKey: previous) }
                    currentLive = token
                } else if let token { liveSources.removeValue(forKey: token) }
                return accepted
            }
            if let token { liveSources.removeValue(forKey: token) }
            return fail(id, (args["error"] as? [String: String])?["code"] ?? "action-failed")
        default: throw HostError.invalid
        }
        return status()
    }
}
