import Foundation
import Network

// Each selected player gets a different token and a listener bound to Wi-Fi.
// Only that player's address may fetch its live stream.
@MainActor final class IOSNetworkOutput {
    private final class Stream {
        let id: String
        let peer: String
        let path = "/live/" + UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let listener: NWListener
        var clients: [ObjectIdentifier: NWConnection] = [:]
        var pendingBytes: [ObjectIdentifier: Int] = [:]
        var waiting: CheckedContinuation<String, Error>?
        let generation: String
        let mime: String
        let rate: Int
        let bits: Int
        var flacClients: [String: ObjectIdentifier] = [:]
        var waveFrames: [ObjectIdentifier: Int64] = [:]
        var lastCastPoll = 0.0
        var rawFrames = 0
        struct Segment {
            let start: Int
            let tapTime: Double
            let revision: Int
        }
        var timeline: [Segment] = []
        var rawConnection: String?
        var rawSocket: ObjectIdentifier?
        var probe: (id: String, started: Double)?
        init(id: String, peer: String, listener: NWListener, generation: String, mime: String, rate: Int, bits: Int) {
            self.rate = rate
            self.bits = bits
            self.id = id
            self.peer = peer
            self.listener = listener
            self.generation = generation
            self.mime = mime
        }
    }
    private var streams: [String: Stream] = [:]
    private let cast = CastOutput()
    let emit: (String, [String: Any]) -> Void
    init(emit: @escaping (String, [String: Any]) -> Void) { self.emit = emit }

    func open(_ args: [String: Any]) async throws -> String {
        guard let id = args["id"] as? String, id.count <= 512, let peer = args["peer"] as? String,
              IOSUPnP.privateAddress(peer), let mime = args["mime"] as? String, ["audio/flac", "audio/x-flac", "audio/wav"].contains(mime),
              let generation = args["generation"] as? String, UUID(uuidString: generation) != nil,
              streams[id] != nil || streams.count < 16 else { throw HostError.invalid }
        close(id)
        let address = try IOSRemotePlayer.lanAddress()
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: NWEndpoint.Host(address), port: .any)
        let listener = try NWListener(using: parameters)
        let isCast = id.hasPrefix("cast:")
        if isCast && !cast.devices().contains(where: { $0["id"] == id && $0["address"] == peer }) {
            throw HostError.invalid
        }
        let rate = args["sampleRate"] as? Int ?? 44100
        let bits = args["bitDepth"] as? Int ?? 16
        guard [44100, 48000, 88200, 96000, 176400, 192000].contains(rate), [16, 24].contains(bits),
              (!isCast && mime != "audio/wav") || (rate == 44100 && bits == 16) else { throw HostError.invalid }
        let stream = Stream(id: id, peer: peer, listener: listener, generation: generation, mime: isCast ? "audio/wav" : mime, rate: rate, bits: bits)
        streams[id] = stream
        listener.newConnectionHandler = { [weak self, weak stream] socket in
            Task { @MainActor in
                guard let self, let stream, self.streams[id] === stream, stream.clients.count < (isCast ? 32 : 4),
                      case .hostPort(let remote, _) = socket.endpoint,
                      "\(remote)" == peer || (isCast && self.cast.allowsPeer("\(remote)", forGroup: id)) else { socket.cancel(); return }
                self.accept(socket, stream)
            }
        }
        let link: String = try await withCheckedThrowingContinuation { continuation in
            stream.waiting = continuation
            listener.stateUpdateHandler = { [weak self, weak stream] state in
                Task { @MainActor in
                    guard let self, let stream, self.streams[id] === stream else { return }
                    switch state {
                    case .ready:
                        guard let port = stream.listener.port else { self.close(id); return }
                        stream.waiting?.resume(returning: "http://\(address):\(port.rawValue)" + stream.path)
                        stream.waiting = nil
                    case .failed, .cancelled:
                        if stream.waiting == nil {
                            self.emit("ios-stream-state", ["id": id, "generation": stream.generation, "state": "unreachable"])
                        }
                        self.close(id)
                    default: break
                    }
                }
            }
            listener.start(queue: .main)
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self, weak stream] in
                guard let self, let stream, self.streams[id] === stream, stream.waiting != nil else { return }
                self.close(id)
            }
        }
        if isCast, let url = URL(string: link) {
            let loaded = await withCheckedContinuation { continuation in
                cast.play(id, url: url) { continuation.resume(returning: $0) }
            }
            guard loaded, streams[id] === stream else {
                if streams[id] === stream { close(id) }
                throw HostError.unavailable
            }
        }
        return link
    }

    private func accept(_ socket: NWConnection, _ stream: Stream) {
        let key = ObjectIdentifier(socket)
        stream.clients[key] = socket
        func read(_ prior: Data) {
            socket.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self, weak stream] data, _, done, error in
                Task { @MainActor in
                    guard let self, let stream, stream.clients[key] === socket else { return }
                    let bytes = prior + (data ?? Data())
                    guard error == nil, bytes.count <= 16384 else { socket.cancel(); return }
                    guard let header = bytes.range(of: Data("\r\n\r\n".utf8)) else {
                        if done { socket.cancel() } else { read(bytes) }
                        return
                    }
                    let lines = String(decoding: bytes, as: UTF8.self).components(separatedBy: "\r\n")
                    let request = (lines.first ?? "").split(separator: " ")
                    if request.count == 3 && request[0] == "POST" && request[1] == stream.path + "/feedback" {
                        guard let field = lines.dropFirst().first(where: { $0.lowercased().hasPrefix("content-length:") }),
                              let count = Int(field.dropFirst(15).trimmingCharacters(in: .whitespaces)), (1...1024).contains(count) else {
                            socket.cancel(); return
                        }
                        if bytes.count - header.upperBound < count {
                            if done { socket.cancel() } else { read(bytes) }
                            return
                        }
                        self.feedback(Data(bytes[header.upperBound...].prefix(count)), socket: socket, stream: stream)
                        return
                    }
                    guard request.count == 3, ["GET", "HEAD"].contains(String(request[0])), request[1] == stream.path else {
                        socket.cancel(); return
                    }
                    let raw = lines.contains(where: { $0.lowercased() == "accept: application/vnd.effetune.live-pcm-v1" })
                    let connection = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
                    let custom = raw && (stream.rate != 44100 || stream.bits != 16)
                    if custom && !lines.contains(where: { $0.lowercased() == "x-effetune-live-format: variable" }) {
                        socket.cancel()
                        return
                    }
                    let format = custom ? "\r\nX-EffeTune-Live-Format: \(stream.rate)/\(stream.bits)" : ""
                    let type = raw ? "application/vnd.effetune.live-pcm-v1\r\nX-EffeTune-Live-Connection: " + connection + format : stream.mime
                    var reply = Data(("HTTP/1.1 200 OK\r\nContent-Type: " + type + "\r\nConnection: close\r\nCache-Control: no-store\r\n" +
                        "Accept-Ranges: none\r\ntransferMode.dlna.org: Streaming\r\n\r\n").utf8)
                    if request[0] == "HEAD" {
                        socket.send(content: reply, completion: .contentProcessed { _ in socket.cancel() })
                        return
                    }
                    if raw {
                        if let old = stream.rawSocket { stream.clients[old]?.cancel() }
                        stream.rawConnection = connection
                        stream.rawSocket = key
                        stream.rawFrames = 0
                        stream.timeline.removeAll(keepingCapacity: true)
                        stream.probe = nil
                    } else if stream.mime == "audio/wav" {
                        reply.append(contentsOf: [82,73,70,70,255,255,255,255,87,65,86,69,102,109,116,32,
                            16,0,0,0,1,0,2,0,68,172,0,0,16,177,2,0,4,0,16,0,100,97,116,97,255,255,255,255])
                        let preroll = stream.id.hasPrefix("cast:") ? 88200 : 0
                        stream.waveFrames[key] = Int64(preroll)
                        reply.append(Data(count: preroll * 4))
                    } else {
                        stream.flacClients[connection] = key
                    }
                    stream.pendingBytes[key] = 0
                    self.send(reply, to: socket, stream: stream)
                    self.reportClients(stream)
                    if stream.flacClients[connection] != nil {
                        self.emit("ios-stream-flac", ["id": stream.id, "generation": stream.generation, "connection": connection, "open": true])
                    }
                }
            }
        }
        socket.stateUpdateHandler = { [weak self, weak stream] state in
            Task { @MainActor in
                guard let self, let stream, stream.clients[key] === socket else { return }
                switch state {
                case .ready: read(Data())
                case .failed, .cancelled:
                    stream.clients.removeValue(forKey: key)
                    if stream.rawSocket == key { stream.rawSocket = nil; stream.rawConnection = nil; stream.probe = nil }
                    stream.waveFrames.removeValue(forKey: key)
                    if let token = stream.flacClients.first(where: { $0.value == key })?.key {
                        stream.flacClients.removeValue(forKey: token)
                        self.emit("ios-stream-flac", ["id": stream.id, "generation": stream.generation, "connection": token, "open": false])
                    }
                    if stream.pendingBytes.removeValue(forKey: key) != nil { self.reportClients(stream) }
                default: break
                }
            }
        }
        socket.start(queue: .main)
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak stream, weak socket] in
            if stream?.pendingBytes[key] == nil { socket?.cancel() }
        }
    }

    private func reportClients(_ stream: Stream) {
        emit("ios-stream-state", ["id": stream.id, "generation": stream.generation,
            "state": stream.pendingBytes.isEmpty ? "unreachable" : "playing",
            "pcm": stream.rawSocket != nil || !stream.waveFrames.isEmpty])
    }

    private func feedback(_ bytes: Data, socket: NWConnection, stream: Stream) {
        guard let body = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any], let connection = stream.rawConnection,
              body["connectionId"] as? String == connection, let receiver = body["sessionId"] as? String,
              receiver.range(of: "^[A-Za-z0-9_-]{32}$", options: .regularExpression) != nil else { socket.cancel(); return }
        let now = ProcessInfo.processInfo.systemUptime
        var reply: String
        if let probe = body["probeId"] as? String {
            guard let issued = stream.probe, issued.id == probe, now - issued.started < 0.3,
                  let frames = (body["positionFrames"] as? NSNumber)?.doubleValue, frames.isFinite, frames > 0
            else { socket.cancel(); return }
            stream.probe = nil
            let suffix = ["dspMs", "softwareOutputMs", "physicalOutputMs"].compactMap { (body[$0] as? NSNumber)?.doubleValue }
            if suffix.count == 3 && suffix.allSatisfy({ $0.isFinite && (0...10000).contains($0) }),
               let segment = stream.timeline.last(where: { Double($0.start) < frames && frames <= Double($0.start + 2048) }) {
                let tap = segment.tapTime + (frames - Double(segment.start)) / Double(stream.rate)
                let latency = ((issued.started + now) * 0.5 - tap) * 1000 + suffix.reduce(0, +)
                publishLatency(latency, stream: stream, revision: segment.revision)
            }
            reply = "HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        } else {
            let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            stream.probe = (id, now)
            let json = "{\"probeId\":\"" + id + "\"}"
            reply = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: \(json.utf8.count)\r\n\r\n" + json
        }
        socket.send(content: Data(reply.utf8), completion: .contentProcessed { _ in socket.cancel() })
    }

    private func send(_ bytes: Data, to socket: NWConnection, stream: Stream) {
        let key = ObjectIdentifier(socket)
        guard let pending = stream.pendingBytes[key], pending < 512 * 1024 else { socket.cancel(); return }
        stream.pendingBytes[key] = pending + bytes.count
        socket.send(content: bytes, completion: .contentProcessed { [weak stream] error in
            Task { @MainActor in
                guard let stream, let value = stream.pendingBytes[key] else { return }
                stream.pendingBytes[key] = value - bytes.count
                if error != nil { socket.cancel() }
            }
        })
    }

    private func publishLatency(_ value: Double, stream: Stream, revision: Int) {
        if revision >= 0 && value.isFinite && (0...10000).contains(value) {
            emit("ios-stream-latency", ["id": stream.id, "generation": stream.generation, "revision": revision, "latencyMs": value])
        }
    }

    func packet(_ arguments: [String: Any]) throws {
        guard let packets = arguments["packets"] as? [[String: Any]], packets.count <= 16,
              let revision = arguments["revision"] as? Int, let age = arguments["ageMs"] as? Double,
              age.isFinite, (-175...3000).contains(age) else { throw HostError.invalid }
        let now = ProcessInfo.processInfo.systemUptime
        for item in packets {
            guard let id = item["id"] as? String, let stream = streams[id], item["generation"] as? String == stream.generation else { continue }
            let size = stream.bits == 24 ? 16384 : 8192
            guard let base64 = item["pcm"] as? String, base64.count <= (size + 2) / 3 * 4,
                  let bytes = Data(base64Encoded: base64), !bytes.isEmpty, bytes.count <= size,
                  bytes.count == size || (id.hasPrefix("cast:") && bytes.count % 4 == 0) else { throw HostError.invalid }
            if let key = stream.rawSocket, let socket = stream.clients[key] {
                if revision >= 0 {
                    stream.timeline.append(.init(start: stream.rawFrames, tapTime: now - age / 1000, revision: revision))
                    if stream.timeline.count > 256 { stream.timeline.removeFirst() }
                }
                stream.rawFrames += 2048
                send(bytes, to: socket, stream: stream)
            }
            for key in Array(stream.waveFrames.keys) {
                guard let socket = stream.clients[key] else { continue }
                send(bytes, to: socket, stream: stream)
                stream.waveFrames[key, default: 0] += Int64(bytes.count / 4)
            }
            if id.hasPrefix("cast:"), now - stream.lastCastPoll >= 0.25,
               let key = stream.waveFrames.max(by: { $0.value < $1.value })?.key {
                stream.lastCastPoll = now
                cast.pollPosition(id) { [weak self, weak stream] seconds in
                    guard let self, let stream, self.streams[id] === stream, let frames = stream.waveFrames[key],
                          seconds.isFinite, seconds >= 0 else { return }
                    let ms = (Double(frames) / 44100 - seconds) * 1000
                    if ms.isFinite && ms >= 0 {
                        self.emit("ios-stream-latency", ["id": id, "generation": stream.generation, "revision": revision, "latencyMs": ms])
                    }
                }
            }
        }
    }

    func flac(_ arguments: [String: Any]) throws {
        guard let id = arguments["id"] as? String, let stream = streams[id],
              arguments["generation"] as? String == stream.generation, let token = arguments["connection"] as? String,
              let key = stream.flacClients[token], let socket = stream.clients[key] else { return }
        guard let encoded = arguments["data"] as? String else { socket.cancel(); return }
        guard encoded.count <= 262144, let bytes = Data(base64Encoded: encoded) else { throw HostError.invalid }
        send(bytes, to: socket, stream: stream)
    }

    func close(_ id: String, generation: String? = nil) {
        if let generation, streams[id]?.generation != generation { return }
        guard let stream = streams.removeValue(forKey: id) else { return }
        if id.hasPrefix("cast:") { cast.stop(id) }
        stream.waiting?.resume(throwing: HostError.unavailable)
        stream.waiting = nil
        stream.listener.cancel()
        for socket in stream.clients.values { socket.cancel() }
        stream.clients.removeAll()
        stream.pendingBytes.removeAll()
    }

    func castDevices(search: Bool) -> [[String: String]] {
        cast.discover(search)
        return cast.devices().filter { IOSUPnP.privateAddress($0["address"] ?? "") }
    }

    func reset() {
        for id in Array(streams.keys) { close(id) }
        cast.discover(false)
    }
}
