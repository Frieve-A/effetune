import CryptoKit
import Foundation

@MainActor
final class IOSPairing {
    static let description = "/.well-known/effetune/remote-control.xml"
    static let path = "/.well-known/effetune/pair"
    static let service = "urn:effetune-org:service:RemoteControl:1"
    nonisolated static func digest(_ value: String) -> String { Data(SHA256.hash(data: Data(value.utf8))).base64EncodedString() }
    private let emit: (String, [String: Any]) -> Void
    private let advertisement = IOSMediaAdvertisement()
    private let defaults = UserDefaults.standard
    private let grantKey = "effetune.ios.effects.permissions"
    private var player: String?
    private var location = ""
    private var nextPrompt = Date.distantPast
    private var pending: (id: String, peer: String, reply: ([String: String]) -> Void)?
    init(emit: @escaping (String, [String: Any]) -> Void) { self.emit = emit }
    var grants: [String: String] { player == nil ? [:] : defaults.dictionary(forKey: grantKey) as? [String: String] ?? [:] }
    var xml: String? {
        guard let player, !location.isEmpty else { return nil }
        return "<root xmlns=\"urn:schemas-upnp-org:device-1-0\" xmlns:effetune=\"urn:effetune-org:remote-control\"><device><deviceType>urn:effetune-org:device:RemoteControl:1</deviceType><friendlyName>EffeTune</friendlyName><manufacturer>EffeTune</manufacturer><UDN>\(id)</UDN><effetune:playerId>\(player)</effetune:playerId><serviceList><service><serviceType>\(Self.service)</serviceType><controlURL>\(Self.path)</controlURL></service></serviceList></device></root>"
    }
    private var id: String {
        if let value = defaults.string(forKey: "effetune.ios.remote.discovery") { return value }
        let value = "uuid:" + UUID().uuidString.lowercased()
        defaults.set(value, forKey: "effetune.ios.remote.discovery"); return value
    }
    func update(player: String?, address: String, origin: String) {
        guard self.player != player || location != origin else { return }
        if let previous = defaults.string(forKey: grantKey + ".player"), let player, previous != player { revoke() }
        if let player { defaults.set(player, forKey: grantKey + ".player") }
        self.player = player; location = origin
        advertisement.stop(); cancel()
        if player != nil, !origin.isEmpty { advertisement.start(address: address, location: origin + Self.description, id: id, services: [Self.service]) }
    }
    func request(id: String, peer: String, body: [String: Any], reply: @escaping ([String: String]) -> Void) {
        guard let player, body["playerId"] as? String == player, !location.isEmpty else { reply(["status": "unavailable"]); return }
        guard pending == nil, Date() >= nextPrompt else { reply(["status": "busy"]); return }
        let name = (body["clientName"] as? String ?? "").components(separatedBy: .controlCharacters).joined()
        pending = (id, peer, reply); nextPrompt = Date().addingTimeInterval(5)
        emit("pairing-request", ["requestId": id, "clientName": String(name.prefix(80)), "address": peer])
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self] in self?.cancel(id, status: "expired") }
    }
    func cancel(_ id: String? = nil, status: String = "cancelled") {
        guard let request = pending, id == nil || request.id == id else { return }
        pending = nil; emit("pairing-ended", ["requestId": request.id]); request.reply(["status": status])
    }
    func decide(_ args: [String: Any]) -> Bool {
        guard let request = pending, let allowed = args["allow"] as? Bool, request.id == args["requestId"] as? String, let player else { return false }
        guard allowed else { cancel(request.id, status: "denied"); return true }
        let token = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        var next = grants.filter { $0.value != request.peer }
        guard next.count < 64 else { cancel(request.id, status: "busy"); return true }
        next[Self.digest(token)] = request.peer; defaults.set(next, forKey: grantKey)
        pending = nil; emit("pairing-ended", ["requestId": request.id])
        request.reply(["status": "approved", "token": token, "playerId": player])
        return true
    }
    func revoke() { cancel(); defaults.removeObject(forKey: grantKey) }
}
