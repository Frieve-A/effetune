import CryptoKit
import Foundation

// Browser imports live in one private root. A generation couples a cleanup
// candidate to the ownership state that the catalog inspected.
final class IOSBrowserDownloads: @unchecked Sendable {
    private let root: URL
    private let fm = FileManager.default
    private let lock = NSLock()
    private var staging: [UUID: Int] = [:]
    private var imports: [UUID: UUID] = [:]
    private var versions: [UUID: UUID] = [:]
    private let unchanged = "0"
    private var legacyGrants: [UUID: Set<UUID>]?

    init() {
        root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Browser Downloads", isDirectory: true)
    }

    func fileID(_ file: URL) -> UUID? {
        let directory = file.deletingLastPathComponent()
        guard file.isFileURL, let id = UUID(uuidString: directory.lastPathComponent),
              directory.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path ==
                root.resolvingSymlinksInPath().standardizedFileURL.path,
              let values = try? file.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey]),
              values.isRegularFile == true, values.isSymbolicLink != true,
              let parent = try? directory.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey]),
              parent.isDirectory == true, parent.isSymbolicLink != true else { return nil }
        return id
    }

    func adopt(_ file: URL) throws -> URL {
        var digest = SHA256()
        digest.update(data: Data(file.lastPathComponent.utf8))
        digest.update(data: Data([0]))
        let input = try FileHandle(forReadingFrom: file)
        defer { try? input.close() }
        var size = 0
        while let data = try input.read(upToCount: 1024 * 1024), !data.isEmpty {
            size += data.count
            guard size <= 2_147_483_648 else { throw IOSServiceError("document-too-large") }
            digest.update(data: data)
        }
        let hex = digest.finalize().prefix(16).map { String(format: "%02x", $0) }.joined()
        let cuts = [8, 12, 16, 20, 32].map { hex.index(hex.startIndex, offsetBy: $0) }
        let groups = zip([hex.startIndex] + Array(cuts.dropLast()), cuts).map { pair in String(hex[pair.0..<pair.1]) }
        guard let id = UUID(uuidString: groups.joined(separator: "-")) else { throw IOSServiceError("document-unavailable") }
        lock.lock()
        defer { lock.unlock() }
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        let destination = root.appendingPathComponent(id.uuidString, isDirectory: true)
        let target = destination.appendingPathComponent(file.lastPathComponent)
        if fileID(target) == id {
            try fm.removeItem(at: file.deletingLastPathComponent())
        } else {
            try fm.moveItem(at: file.deletingLastPathComponent(), to: destination)
        }
        staging[id, default: 0] += 1
        versions[id] = UUID()
        return target
    }

    func completeStage(_ id: UUID, registered: Bool) -> String? {
        lock.lock()
        defer { lock.unlock() }
        if let count = staging[id] { staging[id] = count > 1 ? count - 1 : nil }
        versions[id] = UUID()
        guard registered else { return nil }
        let token = UUID()
        imports[token] = id
        return token.uuidString
    }

    func finishImports(_ tokens: [String]) {
        lock.lock()
        defer { lock.unlock() }
        for token in tokens {
            if let token = UUID(uuidString: token), let id = imports.removeValue(forKey: token) { versions[id] = UUID() }
        }
    }

    private func aliases(_ defaults: UserDefaults, _ prefix: String) -> [UUID: Set<UUID>] {
        if let saved = legacyGrants { return saved }
        var aliases: [UUID: Set<UUID>] = [:]
        for (key, bookmark) in defaults.dictionaryRepresentation() where key.hasPrefix(prefix) {
            guard let grant = UUID(uuidString: String(key.dropFirst(prefix.count))), let bookmark = bookmark as? Data else { continue }
            var stale = false
            guard let file = try? URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale),
                  let id = fileID(file), id != grant else { continue }
            aliases[id, default: []].insert(grant)
        }
        legacyGrants = aliases
        return aliases
    }

    private func directoryID(_ directory: URL) -> UUID? {
        guard let id = UUID(uuidString: directory.lastPathComponent), directory.lastPathComponent == id.uuidString,
              let value = try? directory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
              value.isDirectory == true, value.isSymbolicLink != true else { return nil }
        return id
    }

    func candidates(after: String, defaults: UserDefaults, bookmarkPrefix: String, uriPrefix: String) throws -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        guard fm.fileExists(atPath: root.path) else { return [] }
        let pinned = Set(staging.keys).union(imports.values)
        let folders = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        let ids = folders.compactMap(directoryID).filter { $0.uuidString > after && !pinned.contains($0) }
            .sorted { $0.uuidString < $1.uuidString }
        if ids.isEmpty { return [] }
        let legacy = aliases(defaults, bookmarkPrefix)
        return ids.prefix(64).map { id in
            let uris = (legacy[id] ?? []).union([id]).map { uriPrefix + $0.uuidString }
            return ["id": id.uuidString, "version": versions[id]?.uuidString ?? unchanged, "uris": uris]
        }
    }

    func discard(_ candidates: [[String: String]], defaults: UserDefaults, bookmarkPrefix: String) {
        lock.lock()
        defer { lock.unlock() }
        let pinned = Set(staging.keys).union(imports.values)
        for candidate in candidates {
            guard let value = candidate["id"], let id = UUID(uuidString: value), !pinned.contains(id),
                  candidate["version"] == (versions[id]?.uuidString ?? unchanged) else { continue }
            let directory = root.appendingPathComponent(id.uuidString, isDirectory: true)
            guard directoryID(directory) == id else { continue }
            do {
                try fm.removeItem(at: directory)
                let grants = (legacyGrants?.removeValue(forKey: id) ?? []).union([id])
                for grant in grants { defaults.removeObject(forKey: bookmarkPrefix + grant.uuidString) }
                versions.removeValue(forKey: id)
            } catch { NSLog("Could not recycle a browser download: %@", (error as NSError).domain) }
        }
    }
}
