import CoreMIDI
import Darwin
import Foundation

// Core MIDI's MIDI 1.0 byte-stream ports also translate devices that use a MIDI 2.0 protocol.
@MainActor
final class MidiHost {
    private let emit: (String, [String: Any]) -> Void
    private var client: MIDIClientRef = 0
    private var input: MIDIPortRef = 0
    private var output: MIDIPortRef = 0
    private var listing: [String: MIDIEndpointRef] = [:]
    private var streams: [MIDIEndpointRef: MidiBytes] = [:]
    private var clock = mach_timebase_info_data_t()

    init(emit: @escaping (String, [String: Any]) -> Void) {
        self.emit = emit
        mach_timebase_info(&clock)
    }

    deinit { if client != 0 { MIDIClientDispose(client) } }

    private func start() throws {
        if client != 0 { return }
        guard MIDIClientCreateWithBlock("EffeTune" as CFString, &client, { [weak self] _ in
            DispatchQueue.main.async { _ = self?.inventory(notify: true) }
        }) == noErr else { throw IOSServiceError("midi-unavailable") }
        let status = MIDIInputPortCreateWithBlock(client, "EffeTune input" as CFString, &input) { [weak self] list, context in
            guard let context else { return }
            let endpoint = MIDIEndpointRef(UInt(bitPattern: context))
            let received = mach_absolute_time()
            var packet = UnsafeRawPointer(list).advanced(by: MemoryLayout<MIDIPacketList>.offset(of: \.packet)!)
                .assumingMemoryBound(to: MIDIPacket.self)
            for _ in 0..<list.pointee.numPackets {
                let timestamp = packet.pointee.timeStamp
                let data = Data(bytes: UnsafeRawPointer(packet).advanced(by: MemoryLayout<MIDIPacket>.offset(of: \.data)!),
                                count: Int(packet.pointee.length))
                DispatchQueue.main.async { self?.receive(data, endpoint: endpoint, timestamp: timestamp, received: received) }
                packet = UnsafePointer(MIDIPacketNext(packet))
            }
        }
        guard status == noErr, MIDIOutputPortCreate(client, "EffeTune output" as CFString, &output) == noErr else {
            MIDIClientDispose(client)
            client = 0
            throw IOSServiceError("midi-unavailable")
        }
    }

    private func inventory(notify: Bool) -> [String: Any] {
        var next: [String: MIDIEndpointRef] = [:]
        func describe(_ endpoint: MIDIEndpointRef, type: String) -> [String: String]? {
            guard endpoint != 0 else { return nil }
            var uid: Int32 = 0
            guard MIDIObjectGetIntegerProperty(endpoint, kMIDIPropertyUniqueID, &uid) == noErr else { return nil }
            let id = "\(type):\(uid)"
            func string(_ property: CFString) -> String? {
                var value: Unmanaged<CFString>?
                guard MIDIObjectGetStringProperty(endpoint, property, &value) == noErr else { return nil }
                return value?.takeRetainedValue() as String?
            }
            next[id] = endpoint
            let record = ["id": id, "key": id, "type": type, "name": string(kMIDIPropertyDisplayName) ?? "MIDI",
                          "manufacturer": string(kMIDIPropertyManufacturer) ?? ""]
            return record
        }
        let inputs = (0..<MIDIGetNumberOfSources()).compactMap { describe(MIDIGetSource($0), type: "input") }
        let outputs = (0..<MIDIGetNumberOfDestinations()).compactMap { describe(MIDIGetDestination($0), type: "output") }
        for (id, endpoint) in listing where next[id] != endpoint {
            if streams.removeValue(forKey: endpoint) != nil { MIDIPortDisconnectSource(input, endpoint) }
            if notify { emit("midi-disconnected", ["id": id]) }
        }
        if notify {
            for record in inputs + outputs {
                if let id = record["id"], listing[id] != next[id] { emit("midi-connected", record) }
            }
        }
        listing = next
        return ["inputs": inputs, "outputs": outputs]
    }

    func handle(_ command: String, _ payload: [String: Any]) throws -> Any {
        try start()
        if command == "midi.list" { return inventory(notify: false) }
        guard let id = payload["id"] as? String, let endpoint = listing[id] else { throw IOSServiceError("midi-unavailable") }
        switch command {
        case "midi.open":
            if id.hasPrefix("input:"), streams[endpoint] == nil {
                guard MIDIPortConnectSource(input, endpoint, UnsafeMutableRawPointer(bitPattern: Int(endpoint))) == noErr
                else { throw IOSServiceError("midi-unavailable") }
                streams[endpoint] = MidiBytes()
            }
        case "midi.close":
            if streams.removeValue(forKey: endpoint) != nil { MIDIPortDisconnectSource(input, endpoint) }
            if id.hasPrefix("output:") { MIDIFlushOutput(endpoint) }
        case "midi.send":
            guard id.hasPrefix("output:"), let encoded = payload["data"] as? String, let data = Data(base64Encoded: encoded),
                  !data.isEmpty, data.count <= 65500 else { throw HostError.invalid }
            let delay = payload["delayMs"] as? Double ?? 0
            guard (0...60000).contains(delay) else { throw HostError.invalid }
            let stamp = delay == 0 ? 0 : mach_absolute_time() + UInt64(delay * 1e6 * Double(clock.denom) / Double(clock.numer))
            let capacity = max(MemoryLayout<MIDIPacketList>.size, data.count + 32)
            let storage = UnsafeMutableRawPointer.allocate(byteCount: capacity, alignment: MemoryLayout<MIDIPacketList>.alignment)
            defer { storage.deallocate() }
            let list = storage.bindMemory(to: MIDIPacketList.self, capacity: 1)
            let packet = MIDIPacketListInit(list)
            let added = data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
                MIDIPacketListAdd(list, capacity, packet, stamp, bytes.count, bytes.bindMemory(to: UInt8.self).baseAddress!)
            }
            guard added != nil, MIDISend(output, endpoint, list) == noErr else { throw IOSServiceError("midi-unavailable") }
        default: throw IOSServiceError("unsupported-command")
        }
        return [:] as [String: Any]
    }

    private func receive(_ data: Data, endpoint: MIDIEndpointRef, timestamp: UInt64, received: UInt64) {
        guard let stream = streams[endpoint], let id = listing.first(where: { $0.value == endpoint })?.key else { return }
        let milliseconds = Double(clock.numer) / Double(clock.denom) / 1e6
        stream.consume(data) { bytes in
            emit("midi", ["id": id, "data": bytes.map(Int.init),
                          "timestamp": Double(timestamp) * milliseconds, "receivedAt": Double(received) * milliseconds])
        }
    }
}

private final class MidiBytes {
    private var message: [UInt8] = []
    private var running: UInt8 = 0
    private var expected = 0
    private var sysex = false
    func consume(_ data: Data, emit: ([UInt8]) -> Void) {
        for byte in data {
            if byte >= 0xf8 { emit([byte]); continue }
            if byte == 0xf7 && sysex {
                if !message.isEmpty { message.append(byte); emit(message) }
                sysex = false
                message.removeAll(keepingCapacity: true)
                continue
            }
            if byte >= 0x80 {
                running = byte < 0xf0 ? byte : 0
                sysex = byte == 0xf0
                message = [byte]
                switch byte {
                case 0x80...0xbf, 0xe0...0xef, 0xf2: expected = 3
                case 0xc0...0xdf, 0xf1, 0xf3: expected = 2
                case 0xf0: expected = 0
                default: expected = 1
                }
            } else if sysex {
                if !message.isEmpty {
                    if message.count < 65535 { message.append(byte) } else { message.removeAll() }
                }
            } else {
                if message.isEmpty {
                    guard running != 0 else { continue }
                    message.append(running)
                }
                message.append(byte)
            }
            if !sysex && message.count == expected { emit(message); message.removeAll(keepingCapacity: true) }
        }
    }
}
