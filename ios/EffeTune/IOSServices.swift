import UIKit
import UniformTypeIdentifiers
import SafariServices

@MainActor
final class IOSServices: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    private weak var presenter: UIViewController?
    private let emit: (String, [String: Any]) -> Void
    private let documents = IOSDocuments.shared
    private let fileQueue = DispatchQueue(label: "com.frieve.effetune.document-io", qos: .userInitiated)
    private lazy var remote = IOSRemotePlayer(emit: emit)
    private lazy var remotePeer = IOSRemotePeer(emit: emit)
    private lazy var contentDirectory = IOSContentDirectory(emit: emit, unavailable: { [weak self] in
        guard let self, let status = try? self.remote.command("share.status", [:]), status["enabled"] as? Bool == true else { return }
        if var stopped = try? self.remote.command("share.stop", ["folderIds": status["folderIds"] as? [String] ?? []]) {
            stopped["baseUrl"] = ""
            self.emit("ios-share-unavailable", stopped)
        }
    })
    private var shareRevision = UUID()
    private var playerFiles: [String: IOSContentDirectory] = [:]
    private var selection: CheckedContinuation<[URL], Error>?
    private var incoming: [(files: [[String: Any]], failed: Int)] = []
    var hasIncoming: Bool { !incoming.isEmpty }
    func pairingPlayerChanged(_ id: String?, enabled: Bool) { remote.pairingPlayerChanged(id, enabled: enabled) }

    init(presenter: UIViewController, emit: @escaping (String, [String: Any]) -> Void) {
        self.presenter = presenter
        self.emit = emit
    }

    private func fileIO<T>(_ operation: @escaping (IOSDocuments) throws -> T) async throws -> T {
        let store = documents
        return try await withCheckedThrowingContinuation { continuation in
            fileQueue.async {
                do { continuation.resume(returning: try operation(store)) }
                catch let error as IOSServiceError { continuation.resume(throwing: error) }
                catch {
                    let failure = error as NSError
                    NSLog("EffeTune document operation failed (%@, %ld)", failure.domain, failure.code)
                    let missing = failure.domain == NSCocoaErrorDomain &&
                        [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(failure.code)
                    continuation.resume(throwing: IOSServiceError(missing ? "document-not-found" : "document-unavailable"))
                }
            }
        }
    }

    func openFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        // UIKit supplies an unordered set. Keep each selection together through slow document providers.
        let ordered = urls.sorted { $0.absoluteString < $1.absoluteString }
        let store = documents
        fileQueue.async { [weak self] in
            var records: [[String: Any]] = []
            for url in ordered where url.isFileURL {
                do {
                    records.append(try store.register(url))
                }
                catch {
                    let cause = error as NSError
                    NSLog("EffeTune shared document failed (%@, %ld)", cause.domain, cause.code)
                }
            }
            let batch = records
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.incoming.append((files: batch, failed: ordered.count - batch.count))
                self.emit("shared-document", [:])
            }
        }
    }

    func rendererLeft() {
        fileQueue.async { IOSDocuments.shared.clearListings() }
        shareRevision = UUID()
        remotePeer.reset()
        remote.rendererLeft(); contentDirectory.stop()
        playerFiles.values.forEach { $0.stop() }; playerFiles.removeAll()
    }

    private func select(_ picker: UIDocumentPickerViewController) async throws -> [URL] {
        guard let presenter, presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil, selection == nil else {
            throw IOSServiceError("busy")
        }
        picker.delegate = self
        return try await withCheckedThrowingContinuation { continuation in
            selection = continuation
            presenter.present(picker, animated: true)
            picker.presentationController?.delegate = self
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let pending = selection
        selection = nil
        if urls.isEmpty { pending?.resume(throwing: IOSServiceError("cancelled")) }
        else { pending?.resume(returning: urls) }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { cancelSelection() }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { cancelSelection() }

    private func cancelSelection() {
        let pending = selection
        selection = nil
        pending?.resume(throwing: IOSServiceError("cancelled"))
    }

    private func share(_ payload: [String: Any]) async throws {
        guard let presenter, presenter.viewIfLoaded?.window != nil, presenter.presentedViewController == nil else {
            throw IOSServiceError("busy")
        }
        var item: Any
        var export: String?
        if let text = payload["text"] as? String {
            item = text
        } else if let uri = payload["uri"] as? String {
            item = try await fileIO { try $0.exportURL(uri) }
            export = uri
        } else { throw IOSServiceError("document-unavailable") }
        guard presenter.presentedViewController == nil else { throw IOSServiceError("busy") }
        let sheet = UIActivityViewController(activityItems: [item], applicationActivities: nil)
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = presenter.view
            popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        if let export {
            let queue = fileQueue
            sheet.completionWithItemsHandler = { _, _, _, _ in queue.async { IOSDocuments.shared.discardExport(export) } }
        }
        presenter.present(sheet, animated: true)
    }

    func handle(_ command: String, payload: [String: Any]) async throws -> Any {
        if command.hasPrefix("remoteClient.") { return try await remotePeer.handle(command, args: payload) }
        if command == "remote.gatewayStatus" {
            var status = try remote.command(command, payload)
            status["libraryId"] = contentDirectory.udn
            return status
        }
        if command == "remote.selectConnectionFile" {
            guard let kind = payload["kind"] as? String, ["certificate", "key"].contains(kind) else { throw IOSServiceError("invalid-request") }
            let urls = try await select(UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: false))
            let file = try await fileIO { try $0.register(urls[0]) }
            guard let uri = file["uri"] as? String, let name = file["name"] as? String else { throw IOSServiceError("invalid-certificate") }
            return remote.selectTLS(kind, uri: uri, name: name)
        }
        if command.hasPrefix("subsonic.") {
            let result = try await IOSSubsonic.shared.command(command, payload)
            if command == "subsonic.remove", let source = payload["id"] as? String {
                for (id, server) in Array(playerFiles) where !server.revoke(source: source) { server.stop(); playerFiles.removeValue(forKey: id) }
            }
            return result
        }
        if command == "share.route", let host = payload["host"] as? String {
            return ["baseUrl": "http://" + (try IOSContentDirectory.route(to: host))]
        }
        if command == "share.publish" || command == "share.revoke" {
            guard let id = payload["playerId"] as? String, !id.isEmpty, id.count <= 512 else { throw IOSServiceError("invalid-request") }
            if command == "share.revoke" {
                guard let keep = payload["keep"] as? [String], keep.count <= 4096 else { throw IOSServiceError("invalid-request") }
                if let server = playerFiles[id], !server.revoke(keep: Set(keep)) { server.stop(); playerFiles.removeValue(forKey: id) }
                return ["hasFiles": !playerFiles.isEmpty]
            }
            guard let peer = payload["target"] as? String, IOSUPnP.privateAddress(peer) else { throw IOSServiceError("invalid-request") }
            if playerFiles[id]?.peer != peer { playerFiles.removeValue(forKey: id)?.stop() }
            guard playerFiles[id] != nil || playerFiles.count < 64 else { throw IOSServiceError("busy") }
            let server = playerFiles[id] ?? IOSContentDirectory(peer: peer, emit: emit)
            playerFiles[id] = server
            do { return try await server.publish(payload) }
            catch { if playerFiles[id] === server, server.stopped { server.stop(); playerFiles.removeValue(forKey: id) }; throw error }
        }
        if command.hasPrefix("remoteSocket.") { return try await remote.socketCommand(command, payload) }
        if command == "remote.join" {
            guard let presenter, presenter.presentedViewController == nil, let raw = payload["link"] as? String, raw.utf8.count <= 1024,
                  var parts = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)), let scheme = parts.scheme?.lowercased(),
                  ["ws", "wss", "http", "https"].contains(scheme), let host = parts.host, !host.isEmpty,
                  parts.user == nil, parts.password == nil, parts.fragment == nil, ["", "/", "/remote.html"].contains(parts.path),
                  parts.queryItems?.count == 1, let query = parts.queryItems?.first, query.name == "t",
                  query.value?.range(of: "^[A-Za-z0-9_-]{4,64}$", options: .regularExpression) != nil else { throw IOSServiceError("invalid-endpoint") }
            let secure = scheme == "wss" || scheme == "https"
            guard secure || (parts.port != nil && (IOSUPnP.privateAddress(host) || host.lowercased().hasSuffix(".local"))),
                  parts.port.map({ (1...65535).contains($0) }) ?? true else { throw IOSServiceError("invalid-endpoint") }
            parts.scheme = secure ? "https" : "http"; parts.path = "/remote.html"
            guard let url = parts.url else { throw IOSServiceError("invalid-endpoint") }
            presenter.present(SFSafariViewController(url: url), animated: true)
            return ["ok": true]
        }
        if command == "share.respond" || command == "share.respondPart" { return try await contentDirectory.respond(command, payload) }
        if command.hasPrefix("remote.") || command.hasPrefix("share.") {
            if ["share.start", "share.stop", "remote.rendererUnavailable"].contains(command) { shareRevision = UUID() }
            let revision = shareRevision
            if command == "share.start" {
                guard let folders = payload["folderIds"] as? [String], folders.count <= 1024 else { throw IOSServiceError("invalidSharing") }
                let current = try remote.command("share.status", [:])
                do { try await contentDirectory.startAndWait(update: current["updateId"] as? Int ?? 1) }
                catch {
                    if revision == shareRevision, current["enabled"] as? Bool == true {
                        _ = try remote.command("share.stop", ["folderIds": current["folderIds"] as? [String] ?? []])
                    }
                    throw error
                }
                guard revision == shareRevision else { throw IOSServiceError("cancelled") }
            }
            var result: [String: Any]
            if ["remote.setConnection", "remote.testConnection", "remote.rendererReady"].contains(command) ||
                (command == "remote.configure" && payload["enabled"] as? Bool == true) {
                result = try await remote.loadConnection(command, payload)
            } else { result = try remote.command(command, payload) }
            if command == "remote.rendererUnavailable" || command == "share.stop" {
                contentDirectory.stop()
            } else if command == "share.start" || command == "share.notify" {
                contentDirectory.changed(result["updateId"] as? Int ?? 1)
            } else if command == "remote.rendererReady" || command == "share.status" {
                let sharing = try remote.command("share.status", [:])
                if sharing["enabled"] as? Bool == true {
                    let update = sharing["updateId"] as? Int ?? 1
                    do { try await contentDirectory.startAndWait(update: update) }
                    catch {
                        if revision == shareRevision {
                            _ = try remote.command("share.stop", ["folderIds": sharing["folderIds"] as? [String] ?? []])
                            NSLog("EffeTune library server is unavailable")
                        }
                    }
                    if command == "share.status" { result = try remote.command("share.status", [:]) }
                }
            }
            if ["share.start", "share.stop", "share.notify", "share.status"].contains(command) { result["baseUrl"] = contentDirectory.baseURL }
            return result
        }
        switch command {
        case "documents.pick":
            let kind = payload["kind"] as? String ?? "file"
            if kind == "save" || kind == "export" {
                var record = try await fileIO { try $0.makeTemporary(payload["name"] as? String ?? "EffeTune") }
                record["share"] = kind == "export"
                return record
            }
            guard ["tree", "file"].contains(kind) else { throw IOSServiceError("unsupported-command") }
            let mime = payload["mimeType"] as? String ?? ""
            let type: UTType
            switch mime {
            case "", "*/*": type = .data
            case "audio/*": type = .audio
            case "video/*": type = .movie
            default: type = UTType(mimeType: mime) ?? .data
            }
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: kind == "tree" ? [.folder] : [type], asCopy: false)
            let multiple = payload["multiple"] as? Bool == true
            picker.allowsMultipleSelection = multiple
            let urls = try await select(picker)
            let records = try await fileIO { store in try urls.map(store.register) }
            if multiple { return ["files": records] }
            return records[0]
        case "documents.finishExport":
            guard let uri = payload["uri"] as? String else { throw IOSServiceError("document-unavailable") }
            let url = try await fileIO { try $0.exportURL(uri) }
            defer { fileQueue.async { IOSDocuments.shared.discardExport(uri) } }
            _ = try await select(UIDocumentPickerViewController(forExporting: [url], asCopy: true))
            return ["saved": true]
        case "documents.share":
            try await share(payload)
            return [:] as [String: Any]
        case "documents.takeShared":
            guard hasIncoming else { return ["files": [], "failed": 0, "hasMore": false] as [String: Any] }
            let batch = incoming.removeFirst()
            return ["files": batch.files, "failed": batch.failed, "hasMore": hasIncoming] as [String: Any]
        case "documents.browserDownloadCandidates":
            let after = payload["after"] as? String ?? ""
            guard after.isEmpty || UUID(uuidString: after) != nil else { throw HostError.invalid }
            let candidates = try await fileIO { try $0.browserDownloadCandidates(after: after) }
            return ["candidates": candidates]
        case "documents.finishBrowserDownloadImports":
            guard let tokens = payload["tokens"] as? [String], tokens.count <= 128 else { throw HostError.invalid }
            try await fileIO { $0.finishBrowserDownloadImports(tokens) }
            return [:] as [String: Any]
        case "documents.discardBrowserDownloads":
            guard let candidates = payload["candidates"] as? [[String: String]], candidates.count <= 64 else { throw HostError.invalid }
            try await fileIO { $0.discardBrowserDownloads(candidates) }
            return [:] as [String: Any]
        case "documents.playbackUrl":
            guard let uri = payload["uri"] as? String else { throw IOSServiceError("document-unavailable") }
            try await fileIO { store in try store.withFile(uri) { _ in } }
            var parts = URLComponents()
            parts.path = "/media"
            parts.queryItems = [URLQueryItem(name: "uri", value: uri)]
            guard let url = parts.string else { throw IOSServiceError("document-unavailable") }
            return ["url": url]
        case "clipboard.readText": return ["text": UIPasteboard.general.string ?? ""]
        case "clipboard.writeText":
            guard let text = payload["text"] as? String else { throw IOSServiceError("invalid-text") }
            UIPasteboard.general.string = text
            return ["copied": true]
        default: return try await fileIO { try $0.command(command, payload) }
        }
    }
}
