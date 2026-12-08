import AVFAudio
import Foundation

@MainActor
final class IOSAudioEngineHost {
    private struct Upload {
        let length: Int
        var data = Data()
    }
    private var engine: IOSNativeEngine?
    private var physical = false
    private var wantsStream = false
    private var interruptedStream = false
    private var id: String?
    private var openingID: String?
    private var uploads: [String: Upload] = [:]
    private var retiring: Task<Void, Never>?
    private let catalog: () -> [String: Any]
    private let audio: AudioSession
    private let emit: (String, [String: Any]) -> Void

    init(audio: AudioSession, catalog: @escaping () -> [String: Any], emit: @escaping (String, [String: Any]) -> Void) {
        self.catalog = catalog
        self.audio = audio
        self.emit = emit
    }

    func updateCatalog(_ snapshot: [String: Any]) {
        guard let engine, let classes = snapshot["classes"] as? [[String: Any]] else { return }
        let modules = classes.compactMap { record -> [String: String]? in
            guard let cid = record["cid"] as? String else { return nil }
            return ["cid": cid, "format": "au"]
        }
        _ = engine.sendKind("control", message: ["type": "pluginHostModules", "modules": modules], attachment: Data())
    }

    func interrupt() {
        guard physical, wantsStream, let engine else { return }
        interruptedStream = engine.sendKind("control", message: ["type": "stopStream"], attachment: Data())
    }

    func resumeInterruptedStream() {
        guard interruptedStream, wantsStream, let engine else { return }
        interruptedStream = false
        _ = engine.sendKind("control", message: ["type": "startStream"], attachment: Data())
    }

    func reset() {
        wantsStream = false
        interruptedStream = false
        openingID = nil
        guard let current = engine else { return }
        id = nil
        engine = nil
        uploads.removeAll()
        current.stop()
        // AudioOutputUnitStop and the last DSP block can run to completion off UIKit's thread.
        retiring = Task.detached { current.waitUntilStopped() }
    }

    func handle(_ command: String, _ payload: [String: Any], benchmark: Bool) async throws -> Any {
        if command == "engine.microphonePermission" {
            guard !benchmark else { throw HostError.invalid }
            return ["granted": await AVAudioApplication.requestRecordPermission()]
        }
        guard let key = payload["id"] as? String, UUID(uuidString: key) != nil else { throw HostError.invalid }
        if command == "engine.start" {
            guard let backend = payload["backend"] as? String, backend == "null" || (backend == "coreaudio" && !benchmark),
                  engine == nil, openingID == nil else { throw IOSServiceError("busy") }
            openingID = key
            await retiring?.value
            guard openingID == key else { throw IOSServiceError("stale") }
            openingID = nil
            physical = backend == "coreaudio"
            id = key
            engine = IOSNativeEngine(physical: physical, output: { [weak self] kind, message, attachment in
                let event: [String: Any] = ["id": key, "kind": kind, "message": message]
                DispatchQueue.main.async {
                    guard let self, self.id == key else { return }
                    var packet = event
                    if let attachment { packet["attachment"] = attachment }
                    self.emit("engine.frame", packet)
                }
            }, ended: { [weak self] failed in
                DispatchQueue.main.async {
                    guard let self, self.id == key else { return }
                    if failed {
                        self.emit("engine.frame", ["id": key, "kind": "control",
                                                    "message": ["type": "engineFailure", "reason": "connection"]])
                    }
                    self.reset()
                }
            })
            updateCatalog(catalog())
            return ["id": key]
        }
        if command == "engine.stop" {
            if key == id || key == openingID { reset(); await retiring?.value }
            return [:] as [String: Any]
        }
        guard let engine, id == key else { throw IOSServiceError("stale") }
        if command == "engine.upload" {
            guard let token = payload["transfer"] as? String, UUID(uuidString: token) != nil,
                  let offset = payload["offset"] as? Int, let length = payload["byteLength"] as? Int,
                  length > 0, length <= 1024 * 1024 * 1024,
                  let encoded = payload["data"] as? String, let bytes = Data(base64Encoded: encoded),
                  !bytes.isEmpty, bytes.count <= 256 * 1024 else { throw HostError.invalid }
            if offset == 0 {
                guard uploads[token] == nil, uploads.count < 3,
                      uploads.values.reduce(0, { $0 + $1.length }) <= 1024 * 1024 * 1024 - length else { throw HostError.invalid }
                uploads[token] = Upload(length: length)
            }
            guard uploads[token]?.length == length, uploads[token]?.data.count == offset,
                  offset <= length - bytes.count else { throw HostError.invalid }
            uploads[token]!.data.append(bytes)
            return [:] as [String: Any]
        }
        guard command == "engine.send", let kind = payload["kind"] as? String, ["control", "file", "feed"].contains(kind),
              let message = payload["message"] as? [String: Any] else { throw HostError.invalid }
        let bytes: Data
        if let token = payload["transfer"] as? String {
            guard let upload = uploads.removeValue(forKey: token), upload.length == upload.data.count else { throw HostError.invalid }
            bytes = upload.data
        } else if let encoded = payload["attachment"] as? String {
            guard let data = Data(base64Encoded: encoded) else { throw HostError.invalid }
            bytes = data
        } else { bytes = Data() }
        if physical && message["type"] as? String == "openSession" {
            _ = try audio.prepareOutput(["channels": message["outputChannels"] as? Int ?? 2,
                                         "sampleRate": message["sampleRate"] as? Double ?? 48000])
        }
        guard engine.sendKind(kind, message: message, attachment: bytes) else { throw IOSServiceError("engine-busy") }
        switch message["type"] as? String {
        case "startStream": wantsStream = true; interruptedStream = false
        case "stopStream", "closeSession": wantsStream = false; interruptedStream = false
        default: break
        }
        return [:] as [String: Any]
    }
}
