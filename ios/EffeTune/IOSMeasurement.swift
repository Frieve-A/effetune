import AVFAudio
import Foundation

@MainActor
final class IOSMeasurementHost {
    private let session = AVAudioSession.sharedInstance()
    private let worker = DispatchQueue(label: "com.frieve.effetune.measurement", qos: .userInitiated)
    private let emit: (String, [String: Any]) -> Void
    private var observers: [NSObjectProtocol] = []
    private var io: MeasurementIO?
    private var route: Route?
    private var generation = 0
    private var openRequest: UUID?
    private var previousCategory: (AVAudioSession.Category, AVAudioSession.Mode, AVAudioSession.CategoryOptions)?

    private struct Route: Equatable {
        let inputs: [String], outputs: [String], rate: Double
        let inputChannels: Int, outputChannels: Int
        init(_ session: AVAudioSession) {
            inputs = session.currentRoute.inputs.map(\.uid)
            outputs = session.currentRoute.outputs.map(\.uid)
            rate = session.sampleRate
            inputChannels = session.inputNumberOfChannels
            outputChannels = session.outputNumberOfChannels
        }
    }

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
        let center = NotificationCenter.default
        for name in [AVAudioSession.routeChangeNotification, AVAudioSession.interruptionNotification,
                     AVAudioSession.mediaServicesWereResetNotification] {
            observers.append(center.addObserver(forName: name, object: session, queue: .main) { [weak self] note in
                if name == AVAudioSession.interruptionNotification,
                   note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt != AVAudioSession.InterruptionType.began.rawValue { return }
                Task { @MainActor in
                    guard let self else { return }
                    if name == AVAudioSession.routeChangeNotification {
                        guard let route = self.route, Route(self.session) != route else { return }
                    } else if self.route == nil && self.previousCategory == nil { return }
                    self.reset()
                    self.emit("measurement-invalidated", ["reason": "devices-unavailable"])
                }
            })
        }
    }
    deinit { for observer in observers { NotificationCenter.default.removeObserver(observer) } }

    private func close() {
        generation += 1
        openRequest = nil
        route = nil
        if let old = io {
            io = nil
            worker.sync { old.stop() }
        }
    }
    func reset() {
        close()
        restoreSession()
    }

    private func restoreSession() {
        guard let (category, mode, options) = previousCategory else { return }
        previousCategory = nil
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        do { try session.setCategory(category, mode: mode, options: options) }
        catch { NSLog("Could not restore audio session after measurement: %@", String(describing: error)) }
    }

    private func prepare(_ rate: Double? = nil) throws {
        if previousCategory == nil { previousCategory = (session.category, session.mode, session.categoryOptions) }
        try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetooth])
        if let rate {
            // The shared resampler handles a fixed-rate device.
            do { try session.setPreferredSampleRate(rate) }
            catch { NSLog("Measurement sample-rate preference was unavailable: %@", String(describing: error)) }
        }
        try session.setActive(true)
    }

    private func devices() throws -> [String: Any] {
        let listingOnly = previousCategory == nil
        defer { if listingOnly { restoreSession() } }
        if listingOnly { try prepare() }
        let active = session.currentRoute.inputs.first?.uid
        let inputs: [[String: Any]] = (session.availableInputs ?? []).map { port in
            let current = port.uid == active
            return ["id": port.uid, "label": port.portName, "isDefault": current,
                    "channels": max(1, port.channels?.count ?? 0, current ? session.maximumInputNumberOfChannels : 0)]
        }
        let outputs: [[String: Any]] = [["id": "default", "label": session.currentRoute.outputs.map(\.portName).joined(separator: ", "),
                                          "channels": min(16, session.maximumOutputNumberOfChannels), "isDefault": true]]
        return ["inputs": inputs, "outputs": outputs]
    }

    private func waitForRoute(owner: Int, until deadline: ContinuousClock.Instant,
                              matching accepts: (Route) -> Bool) async throws -> Route {
        while true {
            guard generation == owner, !Task.isCancelled else { throw IOSServiceError("cancelled") }
            let snapshot = Route(session)
            if accepts(snapshot) { return snapshot }
            guard ContinuousClock.now < deadline else { throw HostError.unavailable }
            try await Task.sleep(for: .milliseconds(40))
        }
    }

    func handle(_ command: String, _ p: [String: Any]) async throws -> Any {
        switch command {
        case "devices": return try devices()
        case "abortOpen":
            guard let id = p["requestId"] as? String, let request = UUID(uuidString: id) else { throw HostError.invalid }
            if openRequest == request { reset() }
            return [:] as [String: Any]
        case "openMeasurement":
            guard let id = p["requestId"] as? String, let request = UUID(uuidString: id),
                  let rate = p["sampleRate"] as? UInt32, (8000...384000).contains(rate),
                  let outputs = p["outputChannels"] as? Int, (1...16).contains(outputs),
                  let input = p["inputDeviceId"] as? String, p["outputDeviceId"] as? String == "default",
                  let selected = p["inputChannelIndices"] as? [Int], (1...2).contains(selected.count),
                  selected.allSatisfy({ (0..<64).contains($0) }) else { throw HostError.invalid }
            close()
            openRequest = request
            let owner = generation
            var ready = false
            defer { if !ready, generation == owner { reset() } }
            let permitted = await withCheckedContinuation { continuation in
                AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
            }
            guard owner == generation else { throw IOSServiceError("cancelled") }
            guard permitted else { throw IOSServiceError("microphone-denied") }
            try prepare(Double(rate))
            let port = session.availableInputs?.first(where: { $0.uid == input })
            guard input == "default" || port != nil else { throw HostError.unavailable }
            try session.setPreferredInput(input == "default" ? nil : port)
            let deadline = ContinuousClock.now.advanced(by: .seconds(3))
            let matchesInput: (Route) -> Bool = { snapshot in
                !snapshot.inputs.isEmpty && (input == "default" || snapshot.inputs.contains(input))
            }
            // A successful preference request may precede the actual route switch.
            _ = try await waitForRoute(owner: owner, until: deadline, matching: matchesInput)
            guard generation == owner else { throw IOSServiceError("cancelled") }
            let width = (selected.max() ?? 0) + 1
            guard session.maximumInputNumberOfChannels >= width, session.maximumOutputNumberOfChannels >= outputs
            else { throw HostError.unavailable }
            if session.inputNumberOfChannels < width { try session.setPreferredInputNumberOfChannels(width) }
            if session.outputNumberOfChannels < outputs { try session.setPreferredOutputNumberOfChannels(outputs) }
            let snapshot = try await waitForRoute(owner: owner, until: deadline) { current in
                matchesInput(current) && (width...64).contains(current.inputChannels) &&
                    (outputs...64).contains(current.outputChannels) && (8000...384000).contains(current.rate)
            }
            guard generation == owner else { throw IOSServiceError("cancelled") }
            let next = MeasurementIO()
            io = next
            route = snapshot
            let opened = await withCheckedContinuation { continuation in
                worker.async {
                    continuation.resume(returning: next.open(rate: rate, deviceRate: UInt32(snapshot.rate.rounded()),
                        inputs: UInt32(snapshot.inputChannels), selected: selected.map { NSNumber(value: $0) },
                        outputs: UInt32(outputs), deviceOutputs: UInt32(snapshot.outputChannels)))
                }
            }
            guard owner == generation else { throw IOSServiceError("cancelled") }
            guard opened else { throw HostError.unavailable }
            ready = true
            return ["state": "open", "sampleRate": rate, "inputDeviceRate": snapshot.rate, "outputDeviceRate": snapshot.rate,
                    "inputChannels": selected.count, "outputChannels": outputs, "synchronousInput": true] as [String: Any]
        case "closeMeasurement": reset(); return ["state": "closed"]
        default: break
        }
        guard let io else {
            if command == "measurementStatus" { return ["status": "failed", "reason": "deviceLost", "inputPeak": 0] as [String: Any] }
            throw HostError.unavailable
        }
        switch command {
        case "measurementBegin":
            guard let excitation = p["excitationFrames"] as? UInt32, excitation > 0,
                  p["captureFrames"] is UInt32, p["loop"] is Bool,
                  p["overloadTailFrames"] == nil || p["overloadTailFrames"] is UInt32,
                  p["overloadPeak"] == nil || p["overloadPeak"] is Double else { throw HostError.invalid }
        case "measurementChunk":
            guard let data = p["pcm"] as? String, data.utf8.count <= 350_000, p["offset"] is UInt32 else { throw HostError.invalid }
        case "measurementRead":
            guard let frames = p["frames"] as? UInt32, (1...65536).contains(frames), p["offset"] is UInt32 else { throw HostError.invalid }
        case "measurementStart", "measurementStatus", "measurementCancel": break
        default: throw HostError.invalid
        }
        let reply: [AnyHashable: Any]? = await withCheckedContinuation { continuation in
            worker.async { continuation.resume(returning: io.perform(command, payload: p)) }
        }
        guard let reply, self.io === io else { throw HostError.unavailable }
        return reply
    }
}
