import Foundation
import Network
import UniformTypeIdentifiers

enum IOSRemoteAssets {
    static func file(_ path: String) -> URL? {
        let relative = path == "/" || path == "/remote.html" ? "remote.html" : String(path.dropFirst())
        let parts = relative.components(separatedBy: "/")
        guard !parts.contains(where: { $0.isEmpty || $0.hasPrefix(".") || $0.contains("\\") || $0.utf8.contains(0) }),
              ["remote.html", "package.json"].contains(relative) || ["js", "css", "plugins", "images", "assets", "presets"].contains(parts.first ?? ""),
              let root = Bundle.main.url(forResource: "web", withExtension: nil) else { return nil }
        let file = root.appendingPathComponent(relative).standardizedFileURL
        return file.path.hasPrefix(root.path + "/") ? file : nil
    }

    static func send(_ file: URL, head: Bool, authority: String, secure: Bool, socket: NWConnection, complete: @escaping () -> Void) {
        DispatchQueue.global(qos: .utility).async {
            let data: Data
            do {
                guard try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw IOSServiceError("unavailable") }
                let content = try Data(contentsOf: file, options: .mappedIfSafe)
                let types = ["html": "text/html; charset=utf-8", "js": "text/javascript", "mjs": "text/javascript",
                    "json5": "text/plain", "css": "text/css", "wasm": "application/wasm"]
                let mime = types[file.pathExtension] ?? UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                let policy = file.lastPathComponent == "remote.html" ? "Content-Security-Policy: connect-src 'self' \(secure ? "wss" : "ws")://\(authority)\r\n" : ""
                let header = "HTTP/1.1 200 OK\r\nContent-Length: \(content.count)\r\nContent-Type: \(mime)\r\nConnection: close\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\(policy)\r\n"
                data = Data(header.utf8) + (head ? Data() : content)
            } catch { data = Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8) }
            socket.send(content: data, completion: .contentProcessed { _ in complete() })
        }
    }
}
