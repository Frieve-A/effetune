import Foundation
import Network

@MainActor
final class IOSRemoteSocket {
    let id: String
    let limited: Bool
    private let socket: NWConnection
    private let emit: (String, [String: Any]) -> Void
    private let close: () -> Void
    private var activeRequest: String?
    private var deadline: DispatchWorkItem?
    private var sending = false
    private var output = Data()
    private var outputLength = 0
    private var closed = false

    init(id: String, limited: Bool, socket: NWConnection, emit: @escaping (String, [String: Any]) -> Void, close: @escaping () -> Void) {
        self.id = id
        self.limited = limited
        self.socket = socket
        self.emit = emit
        self.close = close
    }

    func start() {
        emit("ios-remote-connected", ["clientId": id, "effectsOnly": limited])
        receive()
    }

    func stop() {
        closed = true
        deadline?.cancel()
        output.removeAll()
        emit("ios-remote-closed", ["clientId": id])
    }

    static func reject(_ socket: NWConnection) {
        let frame = NWProtocolWebSocket.Metadata(opcode: .close)
        frame.closeCode = .privateCode(4401)
        let context = NWConnection.ContentContext(identifier: "pairing-revoked", metadata: [frame])
        socket.send(content: Data(), contentContext: context, isComplete: true, completion: .contentProcessed { _ in socket.cancel() })
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { socket.cancel() }
    }

    private func receive() {
        guard !closed, activeRequest == nil else { return }
        socket.receiveMessage { [weak self] data, context, complete, error in
            Task { @MainActor in
                guard let self, !self.closed else { return }
                guard error == nil, complete, let metadata = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
                else { self.close(); return }
                if metadata.opcode == .pong || metadata.opcode == .ping { self.receive(); return }
                guard metadata.opcode == .text, let data, data.count <= 4 * 1024 * 1024,
                      let text = String(data: data, encoding: .utf8) else { self.close(); return }
                let request = UUID().uuidString
                self.activeRequest = request
                let timer = DispatchWorkItem { [weak self] in self?.close() }
                self.deadline = timer
                DispatchQueue.main.asyncAfter(deadline: .now() + 120, execute: timer)
                self.emit("ios-remote-frame", ["clientId": self.id, "requestId": request, "text": text])
            }
        }
    }

    func command(_ name: String, _ args: [String: Any]) async throws -> [String: Any] {
        guard !closed else { throw IOSServiceError("unauthorized") }
        if name == "remoteSocket.authorize" || name == "remoteSocket.finish" {
            guard let request = args["requestId"] as? String, request == activeRequest else { throw IOSServiceError("unauthorized") }
            if name == "remoteSocket.finish" {
                activeRequest = nil
                deadline?.cancel()
                receive()
            }
            return ["current": true]
        }
        guard !sending else { throw IOSServiceError("busy") }
        let data: Data
        if name == "remoteSocket.send" {
            guard outputLength == 0, let text = args["text"] as? String else { throw IOSServiceError("invalid-request") }
            data = Data(text.utf8)
        } else if name == "remoteSocket.sendPart" {
            guard let total = args["total"] as? Int, (1...4 * 1024 * 1024).contains(total),
                  let offset = args["offset"] as? Int, offset == output.count, offset == 0 || total == outputLength,
                  let string = args["data"] as? String, let chunk = Data(base64Encoded: string),
                  !chunk.isEmpty, chunk.count <= 256 * 1024, chunk.count <= total - offset
            else { throw IOSServiceError("invalid-request") }
            outputLength = total
            output.append(chunk)
            if output.count < total { return ["accepted": true] }
            data = output
            output = Data()
            outputLength = 0
        } else { throw IOSServiceError("unsupported-command") }
        let context = NWConnection.ContentContext(identifier: "remote-v1", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        sending = true
        defer { sending = false }
        try await withCheckedThrowingContinuation { (result: CheckedContinuation<Void, Error>) in
            socket.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { error in
                if let error { result.resume(throwing: error) } else { result.resume() }
            })
        }
        return ["accepted": true]
    }
}
