import CryptoKit
import Foundation
import UniformTypeIdentifiers

struct IOSServiceError: LocalizedError {
    let code: String
    init(_ code: String) { self.code = code }
    var errorDescription: String? { code }
}

// A URI identifies a picker grant plus a relative path, never an arbitrary filesystem path.
final class IOSDocuments: @unchecked Sendable {
    static let shared = IOSDocuments()
    private static let prefix = "content://effetune-ios/tree/"
    private static let chunkBytes = 256 * 1024
    private static let rangeBytes = 4 * 1024 * 1024
    private let defaults: UserDefaults
    private let fm = FileManager.default
    private let temporary: URL
    private let grants = NSLock()
    private var temporaryGrants: [UUID: URL] = [:]
    private let bookmarkPrefix = "effetune.ios.files.grant."
    // Accessed on IOSServices' serial file queue. Each iterator owns its snapshot.
    private var listings: [String: (uri: String, names: [String], offset: Int)] = [:]
    func clearListings() { listings.removeAll() }

    private let browserDownloads = IOSBrowserDownloads()

    init(defaults: UserDefaults = .standard, temporary: URL = FileManager.default.temporaryDirectory.appendingPathComponent("EffeTune-exports")) {
        self.defaults = defaults
        self.temporary = temporary
    }

    private struct Reference {
        let id: UUID
        let parts: [String]
        var uri: String {
            let encoded = parts.map { Data($0.utf8).base64EncodedString()
                .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "+", with: "-") }
            return IOSDocuments.prefix + id.uuidString + (encoded.isEmpty ? "" : "/document/" + encoded.joined(separator: "/"))
        }
        func child(_ name: String) throws -> Reference {
            guard IOSDocuments.validName(name) else { throw IOSServiceError("invalid-name") }
            return Reference(id: id, parts: parts + [name])
        }
    }

    private static func validName(_ name: String) -> Bool {
        !name.isEmpty && name != "." && name != ".." &&
            !name.contains("/") && !name.contains("\\") && !name.utf8.contains(0)
    }

    private func reference(_ uri: String) throws -> Reference {
        guard uri.hasPrefix(Self.prefix), uri.utf8.count <= 8192 else { throw IOSServiceError("document-unavailable") }
        let segments = uri.dropFirst(Self.prefix.count).components(separatedBy: "/")
        guard let id = UUID(uuidString: segments[0]), segments.count == 1 || (segments.count >= 3 && segments[1] == "document")
        else { throw IOSServiceError("document-unavailable") }
        var ref = Reference(id: id, parts: [])
        for part in segments.dropFirst(2) {
            guard let data = Data(base64Encoded: part.replacingOccurrences(of: "_", with: "/").replacingOccurrences(of: "-", with: "+")),
                  let name = String(data: data, encoding: .utf8) else { throw IOSServiceError("invalid-name") }
            ref = try ref.child(name)
        }
        return ref
    }

    private func root(_ id: UUID) throws -> URL {
        grants.lock()
        defer { grants.unlock() }
        if let file = temporaryGrants[id] { return file }
        let key = bookmarkPrefix + id.uuidString
        guard let bookmark = defaults.data(forKey: key) else { throw IOSServiceError("document-unavailable") }
        var stale = false
        let url = try URL(resolvingBookmarkData: bookmark, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
        if stale {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            defaults.set(try url.bookmarkData(options: [.minimalBookmark], includingResourceValuesForKeys: nil, relativeTo: nil), forKey: key)
        }
        return url
    }

    private func scoped<T>(_ ref: Reference, _ operation: (URL) throws -> T) throws -> T {
        let base = try root(ref.id)
        let scoped = base.startAccessingSecurityScopedResource()
        defer { if scoped { base.stopAccessingSecurityScopedResource() } }
        var target = base
        for part in ref.parts { target.appendPathComponent(part) }
        if !ref.parts.isEmpty {
            let expected = ref.parts.reduce(base.resolvingSymlinksInPath().standardizedFileURL) { $0.appendingPathComponent($1) }
            guard target.resolvingSymlinksInPath().standardizedFileURL.path == expected.path else {
                throw IOSServiceError("document-unavailable")
            }
        }
        return try operation(target)
    }

    private func coordinate<T>(_ url: URL, writing: NSFileCoordinator.WritingOptions? = nil, _ operation: (URL) throws -> T) throws -> T {
        let coordinator = NSFileCoordinator()
        var error: NSError?
        var result: Result<T, Error>?
        if let writing {
            coordinator.coordinate(writingItemAt: url, options: writing, error: &error) { item in result = Result { try operation(item) } }
        } else {
            coordinator.coordinate(readingItemAt: url, options: [], error: &error) { item in result = Result { try operation(item) } }
        }
        if let error { throw error }
        guard let result else { throw IOSServiceError("document-unavailable") }
        return try result.get()
    }

    func withFile<T>(_ uri: String, _ operation: (URL) throws -> T) throws -> T {
        try scoped(reference(uri)) { url in
            try coordinate(url) { item in
                guard try item.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                    throw IOSServiceError("document-unavailable")
                }
                return try operation(item)
            }
        }
    }

    private func record(_ ref: Reference, at url: URL) throws -> [String: Any] {
        let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey,
            .contentModificationDateKey, .isWritableKey, .contentTypeKey])
        guard values.isSymbolicLink != true, values.isDirectory == true || values.isRegularFile == true else {
            throw IOSServiceError("document-unavailable")
        }
        let directory = values.isDirectory == true
        let writable = values.isWritable == true
        let uri = ref.uri
        guard uri.utf8.count <= 8192 else { throw IOSServiceError("invalid-name") }
        return ["uri": uri, "documentId": uri, "name": url.lastPathComponent, "size": values.fileSize ?? 0,
                "lastModified": Int64((values.contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000),
                "isDirectory": directory, "mimeType": values.contentType?.preferredMIMEType ?? "application/octet-stream",
                "writable": writable, "canRename": !directory && writable, "canDelete": !directory && writable]
    }

    // Include the volume and file identity so replacing a file at the same path
    // cannot retarget a saved grant. Some providers expose no stable identity.
    private func grantIndexKey(_ url: URL) -> String? {
        guard let volume = try? url.resourceValues(forKeys: [.volumeUUIDStringKey]).volumeUUIDString,
              let attributes = try? fm.attributesOfItem(atPath: url.path),
              let inode = attributes[.systemFileNumber] as? NSNumber,
              let created = attributes[.creationDate] as? Date else { return nil }
        let identity = "\(volume):\(inode):\(created.timeIntervalSince1970):\(url.standardizedFileURL.path)"
        return "effetune.ios.files.identity." + Data(SHA256.hash(data: Data(identity.utf8))).base64EncodedString()
    }

    func register(_ url: URL) throws -> [String: Any] {
        guard url.isFileURL else { throw IOSServiceError("document-unavailable") }
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let managed = browserDownloads.fileID(url)
        let key = managed == nil ? grantIndexKey(url) : nil
        let existing = key.flatMap { defaults.data(forKey: $0) }.flatMap { String(data: $0, encoding: .utf8) }.flatMap(UUID.init(uuidString:))
        let ref = Reference(id: managed ?? existing ?? UUID(), parts: [])
        do {
            var info = try coordinate(url) { try record(ref, at: $0) }
            let data = try url.bookmarkData(options: [.minimalBookmark], includingResourceValuesForKeys: nil, relativeTo: nil)
            defaults.set(data, forKey: bookmarkPrefix + ref.id.uuidString)
            if let key, existing == nil { defaults.set(Data(ref.id.uuidString.utf8), forKey: key) }
            if let managed { info["browserImportToken"] = browserDownloads.completeStage(managed, registered: true) }
            return info
        } catch {
            if let managed { _ = browserDownloads.completeStage(managed, registered: false) }
            throw error
        }
    }

    func adoptBrowserDownload(_ file: URL) throws -> URL { try browserDownloads.adopt(file) }

    func abandonBrowserDownload(_ file: URL) {
        if let id = browserDownloads.fileID(file) { _ = browserDownloads.completeStage(id, registered: false) }
    }

    func browserDownloadCandidates(after: String) throws -> [[String: Any]] {
        try browserDownloads.candidates(after: after, defaults: defaults, bookmarkPrefix: bookmarkPrefix, uriPrefix: Self.prefix)
    }

    func finishBrowserDownloadImports(_ tokens: [String]) { browserDownloads.finishImports(tokens) }

    func discardBrowserDownloads(_ candidates: [[String: String]]) {
        browserDownloads.discard(candidates, defaults: defaults, bookmarkPrefix: bookmarkPrefix)
    }

    func makeTemporary(_ name: String) throws -> [String: Any] {
        guard name.utf8.count <= 255, Self.validName(name) else { throw IOSServiceError("invalid-name") }
        let dir = temporary.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent(name)
        do {
            try Data().write(to: file, options: .withoutOverwriting)
            let ref = Reference(id: UUID(), parts: [])
            let info = try record(ref, at: file)
            grants.lock()
            temporaryGrants[ref.id] = file
            grants.unlock()
            return info
        } catch {
            try? fm.removeItem(at: dir)
            throw error
        }
    }

    func exportURL(_ uri: String) throws -> URL {
        try withFile(uri) { item in
            guard item.deletingLastPathComponent().deletingLastPathComponent().resolvingSymlinksInPath().path ==
                  temporary.resolvingSymlinksInPath().path else { throw IOSServiceError("document-unavailable") }
            return item
        }
    }

    func discardExport(_ uri: String) {
        guard let ref = try? reference(uri), ref.parts.isEmpty else { return }
        grants.lock()
        let file = temporaryGrants.removeValue(forKey: ref.id)
        grants.unlock()
        if let file { try? fm.removeItem(at: file.deletingLastPathComponent()) }
    }

    private func integer(_ args: [String: Any], _ name: String, fallback: Int? = nil, max: Int = Int.max) throws -> Int {
        if args[name] == nil, let fallback { return fallback }
        guard let n = args[name] as? NSNumber, n.doubleValue.isFinite, n.int64Value >= 0, n.int64Value <= Int64(max),
              Double(n.int64Value) == n.doubleValue else { throw IOSServiceError("invalid-range") }
        return n.intValue
    }

    private func bytes(_ uri: String, offset: Int, length: Int) throws -> Data {
        try withFile(uri) { url in
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(offset))
            return try handle.read(upToCount: length) ?? Data()
        }
    }

    private func write(_ data: Data, to uri: String, append: Bool) throws {
        try scoped(reference(uri)) { url in
            try coordinate(url, writing: []) { item in
                let handle = try FileHandle(forWritingTo: item)
                defer { try? handle.close() }
                if append { try handle.seekToEnd() } else { try handle.truncate(atOffset: 0) }
                try handle.write(contentsOf: data)
            }
        }
    }

    func command(_ name: String, _ args: [String: Any]) throws -> [String: Any] {
        func string(_ key: String) throws -> String {
            guard let s = args[key] as? String else { throw IOSServiceError("document-unavailable") }
            return s
        }
        switch name {
        case "documents.discardExport":
            discardExport(try string("uri"))
            return [:]
        case "documents.createTemporary": return try makeTemporary(string("name"))
        case "documents.read":
            let offset = try integer(args, "offset", fallback: 0)
            let length = try integer(args, "length", fallback: Self.chunkBytes, max: Self.chunkBytes)
            guard length > 0 else { throw IOSServiceError("invalid-range") }
            let data = try bytes(string("uri"), offset: offset, length: length + 1)
            let chunk = data.prefix(length)
            return ["data": chunk.base64EncodedString(), "offset": offset, "length": chunk.count, "eof": data.count <= length]
        case "documents.write":
            let encoded = try string("data")
            guard encoded.utf8.count <= (Self.chunkBytes + 2) / 3 * 4, let data = Data(base64Encoded: encoded),
                  data.count <= Self.chunkBytes else { throw IOSServiceError("invalid-range") }
            try write(data, to: string("uri"), append: args["append"] as? Bool == true)
            return ["bytesWritten": data.count]
        case "documents.copyRange":
            let length = try integer(args, "length", max: Self.rangeBytes)
            let data = try bytes(string("source"), offset: integer(args, "offset"), length: length)
            guard data.count == length else { throw IOSServiceError("document-unavailable") }
            try write(data, to: string("target"), append: true)
            return ["copied": length]
        case "documents.compareRange":
            let length = try integer(args, "length", max: Self.rangeBytes)
            let left = try bytes(string("left"), offset: integer(args, "leftOffset"), length: length)
            let right = try bytes(string("right"), offset: integer(args, "rightOffset"), length: length)
            return ["equal": left.count == length && left == right]
        case "documents.compareRoots":
            return try scoped(reference(string("left"))) { a in try scoped(reference(string("right"))) { b in
                let x = a.resolvingSymlinksInPath().standardizedFileURL.pathComponents
                let y = b.resolvingSymlinksInPath().standardizedFileURL.pathComponents
                return ["relation": x == y ? "same" : y.starts(with: x) ? "ancestor" : x.starts(with: y) ? "descendant" : "unrelated"]
            } }
        case "documents.resolve":
            var ref = try reference(string("treeUri"))
            let relative = try string("relativePath")
            if !relative.isEmpty { for part in relative.components(separatedBy: "/") { ref = try ref.child(part) } }
            return try scoped(ref) { url in try coordinate(url) { try record(ref, at: $0) } }
        case "documents.stat":
            let ref = try reference(string("uri"))
            return try scoped(ref) { url in try coordinate(url) { try record(ref, at: $0) } }
        case "documents.permission":
            let granted = try? scoped(reference(string("uri"))) { url in
                fm.isReadableFile(atPath: url.path) && (args["write"] as? Bool != true || fm.isWritableFile(atPath: url.path))
            }
            return ["granted": granted == true]
        case "documents.list":
            let uri = try string("uri")
            let ref = try reference(uri)
            let offset = try integer(args, "offset", fallback: 0)
            let token = args["listing"] as? String ?? UUID().uuidString
            let listing = listings.removeValue(forKey: token)
            guard offset == 0 || (listing?.uri == uri && listing?.offset == offset) else {
                throw IOSServiceError("invalid-range")
            }
            if args["cancel"] as? Bool == true { return [:] }
            let limit = try integer(args, "limit", fallback: 128, max: 256)
            guard limit > 0 else { throw IOSServiceError("invalid-range") }
            return try scoped(ref) { url in try coordinate(url) { folder in
                let names = try listing?.names ?? fm.contentsOfDirectory(atPath: folder.path).sorted()
                var index = min(offset, names.count)
                var entries = [[String: Any]]()
                while index < names.count && entries.count < limit {
                    let name = names[index]
                    index += 1
                    guard Self.validName(name) else { continue }
                    let child = folder.appendingPathComponent(name)
                    do {
                        guard try child.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink != true else { continue }
                        entries.append(try record(ref.child(name), at: child))
                    } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
                        continue
                    }
                }
                if index == names.count { return ["entries": entries, "nextOffset": NSNull()] }
                listings[token] = (uri, names, index)
                return ["entries": entries, "nextOffset": index, "listing": token]
            } }
        case "documents.create":
            let parent = try reference(string("uri"))
            let name = try string("name")
            guard name.utf8.count <= 255 else { throw IOSServiceError("invalid-name") }
            let ref = try parent.child(name)
            guard ref.uri.utf8.count <= 8192 else { throw IOSServiceError("invalid-name") }
            return try scoped(parent) { url in try coordinate(url, writing: .forMerging) { folder in
                guard try folder.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true else {
                    throw IOSServiceError("document-unavailable")
                }
                let item = folder.appendingPathComponent(name, isDirectory: false)
                try Data().write(to: item, options: .withoutOverwriting)
                return try record(ref, at: item)
            } }
        case "documents.delete":
            let ref = try reference(string("uri"))
            try scoped(ref) { url in try coordinate(url, writing: .forDeleting) { item in
                guard try item.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                    throw IOSServiceError("document-unavailable")
                }
                try fm.removeItem(at: item)
            } }
            return ["deleted": true]
        case "documents.replace":
            let original = try reference(string("uri")), staged = try reference(string("temporary"))
            guard original.id == staged.id, original.parts != staged.parts,
                  original.parts.dropLast() == staged.parts.dropLast(), let stagedName = staged.parts.last,
                  stagedName.hasPrefix(".effetune-"), stagedName.hasSuffix(".tmp") else { throw IOSServiceError("document-unavailable") }
            return try scoped(original) { url in try scoped(staged) { temporaryURL in
                // Coordinate the enclosing folder so checking both signatures and installing the new file are one operation.
                try coordinate(url.deletingLastPathComponent(), writing: .forMerging) { folder in
                    let target = folder.appendingPathComponent(url.lastPathComponent)
                    let source = folder.appendingPathComponent(temporaryURL.lastPathComponent)
                    defer { if fm.fileExists(atPath: source.path) { try? fm.removeItem(at: source) } }
                    let current = try record(original, at: target), temp = try record(staged, at: source)
                    guard current["size"] as? Int == (try integer(args, "expectSize")),
                          current["lastModified"] as? Int64 == Int64(try integer(args, "expectLastModified")),
                          temp["size"] as? Int == (try integer(args, "temporarySize")),
                          temp["lastModified"] as? Int64 == Int64(try integer(args, "temporaryLastModified")) else { return ["status": "changed"] }
                    _ = try fm.replaceItemAt(target, withItemAt: source, options: [.usingNewMetadataOnly])
                    var written = try record(original, at: target)
                    written["status"] = "written"
                    return written
                }
            } }
        default: throw IOSServiceError("unsupported-command")
        }
    }
}
