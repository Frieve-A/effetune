import AudioToolbox
import AVFAudio
import CoreAudioKit
import UIKit

// Each instance has one serial render queue. A renderer batch never runs on UIKit's thread.
private final class AudioUnitNode {
    let unit: AUAudioUnit
    let queue = DispatchQueue(label: "EffeTune.AudioUnit", qos: .userInitiated)
    private let channels: Int
    private let input: AVAudioPCMBuffer
    private let output: AVAudioPCMBuffer
    private let renderBlock: AURenderBlock
    private let scheduleParameter: AUScheduleParameterBlock
    private let midiSchedule: AUScheduleMIDIEventBlock?
    private let instrument: Bool
    private let defaultState: [String: Any]?
    private var lastSequence = -1
    private var sampleTime = 0.0
    var factoryPresets: [AUAudioUnitPreset] { Array((unit.factoryPresets ?? []).prefix(2048)) }
    var currentProgram: Int? {
        guard let current = unit.currentPreset else { return nil }
        return factoryPresets.firstIndex { $0.number == current.number }
    }

    init(unit: AUAudioUnit, rate: Double, channels: Int, capacity: Int, state: String?, instrument: Bool) throws {
        self.unit = unit
        self.channels = channels
        self.instrument = instrument
        guard (instrument || unit.inputBusses.count > 0), unit.outputBusses.count > 0,
              let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: AVAudioChannelCount(channels)),
              let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AUAudioFrameCount(capacity)),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AUAudioFrameCount(capacity))
        else { throw IOSServiceError("channels") }
        self.input = input
        self.output = output
        defaultState = unit.fullState
        if let state, !state.isEmpty { unit.fullState = try Self.decode(state, component: unit.componentDescription) }
        try unit.outputBusses[0].setFormat(format)
        if !instrument {
            try unit.inputBusses[0].setFormat(format)
            unit.inputBusses[0].isEnabled = true
        }
        unit.maximumFramesToRender = AUAudioFrameCount(capacity)
        try unit.allocateRenderResources()
        renderBlock = unit.renderBlock
        scheduleParameter = unit.scheduleParameterBlock
        midiSchedule = unit.scheduleMIDIEventBlock
    }
    deinit { unit.deallocateRenderResources() }

    private static func decode(_ state: String, component: AudioComponentDescription) throws -> [String: Any] {
        guard state.utf8.count <= 900_000, let bytes = Data(base64Encoded: state),
              let body = try PropertyListSerialization.propertyList(from: bytes, format: nil) as? [String: Any] else {
            throw IOSServiceError("invalid-state")
        }
        for (key, id) in [("type", component.componentType), ("subtype", component.componentSubType),
                          ("manufacturer", component.componentManufacturer)] {
            if let value = body[key] as? NSNumber, value.uint32Value != id { throw IOSServiceError("invalid-state") }
        }
        return body
    }

    func perform(_ command: String, _ payload: [String: Any]) throws -> Any {
        switch command {
        case "au.render": return try render(payload)
        case "au.state":
            let program: Any = currentProgram.map { $0 as Any } ?? NSNull()
            guard let state = unit.fullStateForDocument ?? unit.fullState else { return ["state": "", "program": program] }
            let bytes = try PropertyListSerialization.data(fromPropertyList: state, format: .binary, options: 0)
            guard bytes.count <= 675_000 else { throw IOSServiceError("state-too-large") }
            return ["state": bytes.base64EncodedString(), "program": program]
        case "au.setProgram":
            let presets = factoryPresets
            guard let program = payload["program"] as? Int, presets.indices.contains(program) else { throw HostError.invalid }
            unit.currentPreset = presets[program]
        case "au.setState":
            guard let state = payload["state"] as? String else { throw HostError.invalid }
            unit.fullState = state.isEmpty ? defaultState : try Self.decode(state, component: unit.componentDescription)
        case "au.parameters":
            let parameters = (unit.parameterTree?.allParameters ?? []).filter {
                $0.flags.contains(.flag_IsWritable) && $0.minValue.isFinite && $0.maxValue.isFinite && $0.value.isFinite
            }.map {
                ["id": String($0.address), "name": $0.displayName, "min": $0.minValue, "max": $0.maxValue,
                 "value": $0.value, "unitName": $0.unitName ?? ""] as [String: Any]
            }
            return ["parameters": parameters]
        case "au.setParameter":
            guard let id = payload["id"] as? String, let address = AUParameterAddress(id),
                  let parameter = unit.parameterTree?.parameter(withAddress: address), parameter.flags.contains(.flag_IsWritable),
                  let value = payload["value"] as? Float, value.isFinite, value >= parameter.minValue, value <= parameter.maxValue
            else { throw HostError.invalid }
            parameter.value = value
            scheduleParameter(AUEventSampleTimeImmediate, 0, address, value)
        default: throw IOSServiceError("unsupported-command")
        }
        return [:] as [String: Any]
    }

    private func render(_ payload: [String: Any]) throws -> [String: Any] {
        guard let sequence = payload["sequence"] as? Int, sequence >= 0, sequence > lastSequence,
              let frames = payload["frames"] as? Int, frames > 0, frames <= Int(input.frameCapacity),
              let encoded = payload["data"] as? String, let bytes = Data(base64Encoded: encoded),
              bytes.count == channels * frames * MemoryLayout<Float>.size,
              let source = input.floatChannelData, let destination = output.floatChannelData else { throw HostError.invalid }
        if lastSequence >= 0 && sequence - lastSequence != 1 { unit.reset() }
        if payload["reset"] as? Bool == true { unit.reset() }
        lastSequence = sequence
        let count = AUAudioFrameCount(frames), planeBytes = frames * MemoryLayout<Float>.size
        input.frameLength = count
        output.frameLength = count
        bytes.withUnsafeBytes { raw in
            for channel in 0..<channels { memcpy(source[channel], raw.baseAddress!.advanced(by: channel * planeBytes), planeBytes) }
        }
        var stamp = AudioTimeStamp()
        stamp.mFlags = .sampleTimeValid
        stamp.mSampleTime = sampleTime
        let blockStart = sampleTime
        sampleTime += Double(frames)
        if let messages = payload["midi"] as? [[Int]], !messages.isEmpty {
            guard instrument, messages.count <= 4096, let schedule = midiSchedule else { throw HostError.invalid }
            for message in messages {
                guard message.count == 4, (0..<frames).contains(message[0]),
                      (0..<128).contains(message[2]), (0..<128).contains(message[3]) else { throw HostError.invalid }
                let data: [UInt8]
                if message[1] == 0, message[3] == 0, let reset = IOSMIDIMessages.systemReset(message[2]) {
                    data = reset
                } else if message[1] == 1, let drum = IOSMIDIMessages.drumMode(channel: message[2], mode: message[3]) {
                    data = drum
                } else {
                    guard (128..<240).contains(message[1]) else { throw HostError.invalid }
                    let status = UInt8(message[1])
                    data = status & 0xe0 == 0xc0
                        ? [status, UInt8(message[2])] : [status, UInt8(message[2]), UInt8(message[3])]
                }
                data.withUnsafeBufferPointer { bytes in
                    schedule(AUEventSampleTime(blockStart) + AUEventSampleTime(message[0]), 0, data.count, bytes.baseAddress!)
                }
            }
        }
        for channel in 0..<channels { memset(destination[channel], 0, planeBytes) }
        var flags = AudioUnitRenderActionFlags()
        let status = renderBlock(&flags, &stamp, count, 0, output.mutableAudioBufferList) { _, time, length, bus, data in
            let delta = time.pointee.mSampleTime - blockStart
            guard bus == 0, delta.isFinite, delta >= 0, delta + Double(length) <= Double(frames)
            else { return kAudioUnitErr_CannotDoInCurrentContext }
            let buffers = UnsafeMutableAudioBufferListPointer(data)
            let bytes = Int(length) * MemoryLayout<Float>.size
            guard buffers.count == self.channels else { return kAudioUnitErr_FormatNotSupported }
            for channel in buffers.indices {
                let samples = source[channel].advanced(by: Int(delta))
                if let buffer = buffers[channel].mData {
                    guard buffers[channel].mDataByteSize >= UInt32(bytes) else { return kAudio_ParamError }
                    memcpy(buffer, samples, bytes)
                } else { buffers[channel].mData = UnsafeMutableRawPointer(samples) }
                buffers[channel].mDataByteSize = UInt32(bytes)
            }
            return noErr
        }
        guard status == noErr else { throw IOSServiceError("render-failed") }
        var data = Data(capacity: planeBytes * channels)
        for channel in 0..<channels { data.append(Data(bytes: destination[channel], count: planeBytes)) }
        return ["sequence": sequence, "data": data.base64EncodedString()]
    }
}

@MainActor
final class AudioUnits: NSObject, UIAdaptivePresentationControllerDelegate {
    private weak var presenter: UIViewController?
    private let emit: (String, [String: Any]) -> Void
    private var components: [String: AVAudioUnitComponent] = [:]
    private var catalogObservers: [NSObjectProtocol] = []
    private var catalogSignature: Data?
    private var nodes: [String: AudioUnitNode] = [:]
    private var opening: [String: UUID] = [:]
    private weak var editor: UINavigationController?
    private var editorInstance: String?

    init(presenter: UIViewController, emit: @escaping (String, [String: Any]) -> Void) {
        self.presenter = presenter
        self.emit = emit
        super.init()
        let center = NotificationCenter.default
        for name in [AVAudioUnitComponentManager.registrationsChangedNotification, UIApplication.didBecomeActiveNotification] {
            catalogObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.refreshCatalog() }
            })
        }
    }

    deinit { catalogObservers.forEach { NotificationCenter.default.removeObserver($0) } }

    func catalog() -> [String: Any] {
        var classes = [[String: Any]]()
        components.removeAll()
        let manager = AVAudioUnitComponentManager.shared()
        for type in [kAudioUnitType_Effect, kAudioUnitType_MusicEffect, kAudioUnitType_MusicDevice] {
            var query = AudioComponentDescription()
            query.componentType = type
            for component in manager.components(matching: query) {
                let desc = component.audioComponentDescription
                let cid = String(format: "%08X%08X%08X", desc.componentType, desc.componentSubType, desc.componentManufacturer)
                components[cid] = component
                classes.append(["cid": cid, "format": "au", "kind": type == kAudioUnitType_MusicDevice ? "inst" : "fx", "name": component.name,
                                "vendor": component.manufacturerName, "version": component.versionString])
            }
        }
        classes.sort { ($0["cid"] as? String ?? "") < ($1["cid"] as? String ?? "") }
        catalogSignature = try? JSONSerialization.data(withJSONObject: classes, options: [.sortedKeys])
        return ["classes": classes, "scanning": false, "failures": []]
    }

    private func refreshCatalog() {
        guard let previous = catalogSignature else { return }
        let current = catalog()
        if catalogSignature != previous { emit("au.catalogChanged", current) }
    }

    func reset() {
        closeEditor()
        opening.removeAll()
        nodes.removeAll()
    }

    func handle(_ command: String, _ payload: [String: Any]) async throws -> Any {
        if command == "au.catalog" { return catalog() }
        guard let key = payload["instance"] as? String, !key.isEmpty, key.utf8.count <= 128 else { throw HostError.invalid }
        if command == "au.close" {
            opening.removeValue(forKey: key)
            nodes.removeValue(forKey: key)
            if editorInstance == key { closeEditor() }
            return [:] as [String: Any]
        }
        if command == "au.open" {
            if components.isEmpty { _ = catalog() }
            let frames = payload["frames"] as? Int ?? 2048
            guard opening[key] == nil, nodes[key] == nil, nodes.count + opening.count < 32,
                  let cid = payload["cid"] as? String, let component = components[cid],
                  let rate = payload["sampleRate"] as? Double, (8000...384000).contains(rate),
                  let channels = payload["channels"] as? Int, (1...2).contains(channels), (1...4096).contains(frames)
            else { throw HostError.invalid }
            let token = UUID()
            opening[key] = token
            defer { if opening[key] == token { opening.removeValue(forKey: key) } }
            let unit = try await AUAudioUnit.instantiate(with: component.audioComponentDescription, options: [])
            guard opening[key] == token else { throw IOSServiceError("cancelled") }
            let instrument = component.audioComponentDescription.componentType == kAudioUnitType_MusicDevice
            let node = try AudioUnitNode(unit: unit, rate: rate, channels: channels, capacity: frames,
                                         state: payload["state"] as? String, instrument: instrument)
            nodes[key] = node
            let latency = (unit.latency * rate).rounded()
            let tail = unit.tailTime
            return ["latency": latency.isFinite ? max(0, latency) : 0,
                    "tail": tail.isFinite && tail >= 0 ? tail as Any : NSNull(),
                    "editor": unit.providesUserInterface,
                    "programs": node.factoryPresets.map { String($0.name.prefix(256)) },
                    "program": node.currentProgram.map { $0 as Any } ?? NSNull()]
        }
        guard let node = nodes[key] else { throw IOSServiceError("instance-unavailable") }
        if command == "au.editor" {
            if payload["open"] as? Bool == false {
                if editorInstance == key { closeEditor() }
                return [:] as [String: Any]
            }
            guard let presenter, presenter.presentedViewController == nil else { throw IOSServiceError("busy") }
            let controller: UIViewController? = await withCheckedContinuation { continuation in
                node.unit.requestViewController { continuation.resume(returning: $0) }
            }
            guard let controller, nodes[key] === node, presenter.presentedViewController == nil else { throw HostError.unavailable }
            let sheet = UINavigationController(rootViewController: controller)
            controller.navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(closeEditor))
            editor = sheet
            editorInstance = key
            presenter.present(sheet, animated: true)
            sheet.presentationController?.delegate = self
            return [:] as [String: Any]
        }
        return try await withCheckedThrowingContinuation { continuation in
            node.queue.async {
                do { continuation.resume(returning: try node.perform(command, payload)) }
                catch { continuation.resume(throwing: error) }
            }
        }
    }
    @objc private func closeEditor() {
        editor?.dismiss(animated: true)
        editorClosed()
    }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { editorClosed() }
    private func editorClosed() {
        if let editorInstance { emit("au.editorClosed", ["instance": editorInstance]) }
        editorInstance = nil
        editor = nil
    }
}
