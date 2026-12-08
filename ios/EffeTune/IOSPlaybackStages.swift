import Foundation
import UniformTypeIdentifiers

// One lease belongs to one player reader. Range-capable servers pass straight through.
// A finite 200 response becomes a seekable file without fetching its body a second time.
final class IOSPlaybackStages {
    static let shared = IOSPlaybackStages()
    private let directory = FileManager.default.temporaryDirectory.appendingPathComponent("EffeTunePlaybackStages", isDirectory: true)
    private let lock = NSLock()
    private let limit = 1024 * 1024 * 1024
    private var used = 0
    private var leases: [UUID: Lease] = [:]

    final class Lease {
        let id: UUID
        let source: String
        var url: URL?
        var ready = false
        var task: URLSessionTask?
        var bytes = 0
        init(_ id: UUID, _ source: String) { self.id = id; self.source = source }
    }

    private init() {
        // The directory contains only this process's disposable playback copies.
        try? FileManager.default.removeItem(at: directory)
    }

    func acquire(_ id: UUID, source: String) throws -> (Lease, URL?) {
        lock.lock(); defer { lock.unlock() }
        if let entry = leases[id] {
            guard entry.source == source, entry.ready, let url = entry.url else { throw POSIXError(.EBUSY) }
            return (entry, url)
        }
        guard leases.count < 32 else { throw POSIXError(.ENFILE) }
        let entry = Lease(id, source)
        leases[id] = entry
        return (entry, nil)
    }

    func attach(_ task: URLSessionTask, to entry: Lease) {
        lock.lock(); defer { lock.unlock() }
        if leases[entry.id] === entry { entry.task = task }
        else { task.cancel() }
    }

    func newFile(_ entry: Lease, header: String) throws -> FileHandle {
        lock.lock(); defer { lock.unlock() }
        guard leases[entry.id] === entry else { throw POSIXError(.ECANCELED) }
        let values = header.components(separatedBy: "\r\n")
        let field = values.first { $0.lowercased().hasPrefix("content-type: ") }
        let type = field.map { String($0.dropFirst("content-type: ".count)) } ?? ""
        guard type.hasPrefix("audio/") || type.hasPrefix("video/") || type == "application/octet-stream"
        else { throw POSIXError(.EINVAL) }
        if let size = values.first(where: { $0.lowercased().hasPrefix("content-length: ") }),
           let count = Int(size.dropFirst("content-length: ".count)), count > limit - used { throw POSIXError(.ENOSPC) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(entry.id.uuidString)
            .appendingPathExtension(UTType(mimeType: type)?.preferredFilenameExtension ?? "audio")
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else { throw POSIXError(.EIO) }
        entry.url = url
        return try FileHandle(forWritingTo: url)
    }

    func append(_ data: Data, to entry: Lease, file: FileHandle) throws {
        lock.lock(); defer { lock.unlock() }
        guard leases[entry.id] === entry else { throw POSIXError(.ECANCELED) }
        guard data.count <= limit - used else { throw POSIXError(.ENOSPC) }
        try file.write(contentsOf: data)
        entry.bytes += data.count
        used += data.count
    }

    func finish(_ entry: Lease) throws -> URL {
        lock.lock(); defer { lock.unlock() }
        guard leases[entry.id] === entry, entry.bytes > 0, let url = entry.url else { throw POSIXError(.ECANCELED) }
        entry.task = nil
        entry.ready = true
        return url
    }

    func release(_ id: UUID, source: String) {
        lock.lock(); defer { lock.unlock() }
        guard let entry = leases[id], entry.source == source else { return }
        remove(entry)
    }

    func discard(_ entry: Lease, cancel: Bool = true) {
        lock.lock(); defer { lock.unlock() }
        if leases[entry.id] === entry {
            if !cancel { entry.task = nil }
            remove(entry)
        }
    }

    private func remove(_ entry: Lease) {
        entry.task?.cancel()
        entry.task = nil
        leases[entry.id] = nil
        used -= entry.bytes
        if let url = entry.url { try? FileManager.default.removeItem(at: url) }
    }

    func reset() {
        lock.lock(); defer { lock.unlock() }
        for entry in Array(leases.values) { remove(entry) }
    }
}
