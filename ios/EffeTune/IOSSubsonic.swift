import CryptoKit
import Foundation
import Security

// Credentials stay in the Keychain. WebKit only receives same-origin media and catalog URLs.
final class IOSSubsonic: @unchecked Sendable {
    static let shared = IOSSubsonic()
    private let queue = DispatchQueue(label: "com.frieve.effetune.subsonic.settings", qos: .userInitiated)
    private let keychainService = "com.frieve.effetune.subsonic"
    private static let limit = 4 * 1024 * 1024

    private struct Source: Codable {
        let id: String
        let name: String
        let url: URL
        let user: String
        let password: String

        var descriptor: [String: String] {
            ["id": id, "name": name, "url": url.absoluteString, "user": user]
        }

        func endpoint(_ method: String, _ parameters: [URLQueryItem]) throws -> URL {
            let salt = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            let token = Insecure.MD5.hash(data: Data((password + salt).utf8)).map { String(format: "%02x", $0) }.joined()
            var parts = URLComponents(url: url.appendingPathComponent("rest").appendingPathComponent(method + ".view"), resolvingAgainstBaseURL: false)
            parts?.queryItems = [URLQueryItem(name: "u", value: user), URLQueryItem(name: "t", value: token),
                URLQueryItem(name: "s", value: salt), URLQueryItem(name: "v", value: "1.16.1"),
                URLQueryItem(name: "c", value: "EffeTune"), URLQueryItem(name: "f", value: "json")] + parameters
            // A literal plus must survive form-style query decoding on Subsonic implementations.
            if let query = parts?.percentEncodedQuery { parts?.percentEncodedQuery = query.replacingOccurrences(of: "+", with: "%2B") }
            guard let target = parts?.url, target.scheme == "https" else { throw IOSServiceError("subsonicHttpsRequired") }
            return target
        }
    }

    private func baseQuery(_ id: String? = nil) -> [CFString: Any] {
        var query: [CFString: Any] = [kSecClass: kSecClassGenericPassword, kSecAttrService: keychainService]
        if let id { query[kSecAttrAccount] = id }
        return query
    }

    private func read(_ id: String) throws -> Source {
        var query = baseQuery(id)
        query[kSecReturnData] = true
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
            throw IOSServiceError("unavailable")
        }
        return try JSONDecoder().decode(Source.self, from: data)
    }

    private func list() throws -> [Source] {
        var query = baseQuery()
        query[kSecReturnAttributes] = true
        query[kSecMatchLimit] = kSecMatchLimitAll
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return [] }
        guard status == errSecSuccess, let items = result as? [[String: Any]] else { throw IOSServiceError("unavailable") }
        return try items.compactMap { item in
            guard let id = item[kSecAttrAccount as String] as? String else { return nil }
            return try read(id)
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func command(_ command: String, _ payload: [String: Any]) async throws -> Any {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                do { continuation.resume(returning: try self.settings(command, payload)) }
                catch let error as IOSServiceError { continuation.resume(throwing: error) }
                catch { continuation.resume(throwing: IOSServiceError("unavailable")) }
            }
        }
    }

    private func settings(_ command: String, _ payload: [String: Any]) throws -> Any {
        switch command {
        case "subsonic.list": return ["sources": try list().map(\.descriptor)]
        case "subsonic.add":
            guard let raw = payload["url"] as? String, var parts = URLComponents(string: raw), parts.scheme?.lowercased() == "https" else {
                throw IOSServiceError("subsonicHttpsRequired")
            }
            guard let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
                  parts.query == nil, parts.fragment == nil, let user = payload["user"] as? String, !user.isEmpty,
                  let password = payload["password"] as? String, !password.isEmpty, password.utf8.count <= 4096 else {
                throw IOSServiceError("unreachable")
            }
            parts.scheme = "https"
            var path = parts.percentEncodedPath
            while path.hasSuffix("/") { path.removeLast() }
            if path.hasSuffix("/rest") { path.removeLast(5) }
            parts.percentEncodedPath = path + "/"
            guard let url = parts.url else { throw IOSServiceError("unreachable") }
            let name = (payload["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let source = Source(id: "subsonic:" + UUID().uuidString, name: String((name.isEmpty ? host : name).prefix(128)),
                                url: url, user: user, password: password)
            try ping(source)
            var record = baseQuery(source.id)
            record[kSecValueData] = try JSONEncoder().encode(source)
            record[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            guard SecItemAdd(record as CFDictionary, nil) == errSecSuccess else { throw IOSServiceError("unavailable") }
            return source.descriptor
        case "subsonic.remove", "subsonic.test":
            guard let id = payload["id"] as? String, id.hasPrefix("subsonic:") else { throw IOSServiceError("unavailable") }
            if command == "subsonic.test" { try ping(read(id)) }
            else {
                let result = SecItemDelete(baseQuery(id) as CFDictionary)
                guard result == errSecSuccess || result == errSecItemNotFound else { throw IOSServiceError("unavailable") }
            }
            return [:] as [String: Any]
        default: throw IOSServiceError("unsupported-command")
        }
    }

    private func ping(_ source: Source) throws {
        let request = URLRequest(url: try source.endpoint("ping", []))
        var data = Data()
        let transfer = Transfer(limit: Self.limit, onResponse: { $0.statusCode == 200 }, onData: { data.append($0); return true })
        guard transfer.run(request), let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let response = result["subsonic-response"] as? [String: Any] else { throw IOSServiceError("unreachable") }
        guard response["status"] as? String == "ok" else {
            let code = (response["error"] as? [String: Any])?["code"] as? Int
            throw IOSServiceError(code == 40 || code == 41 ? "subsonicAuthentication" : "unreachable")
        }
    }

    func permitsStagedMedia(_ link: URLComponents) -> Bool {
        guard link.path == "/subsonic/stream",
              let id = link.queryItems?.first(where: { $0.name == "source" })?.value else { return false }
        return (try? read(id)) != nil
    }

    @discardableResult
    func serve(_ components: URLComponents, head: Bool, range: String?, onTask: ((URLSessionTask) -> Void)? = nil, write: @escaping (Data) -> Bool) -> Bool {
        var started = false, completed = false
        do {
            let method = String(components.path.dropFirst("/subsonic/".count))
            let fields: [String: [String]] = ["getSong": ["id"], "getAlbum": ["id"], "getPlaylist": ["id"],
                "getPlaylists": [], "getAlbumList2": ["size", "offset"], "search3": ["query", "songCount", "songOffset"],
                "artwork": ["id"], "stream": ["id"], "ping": []]
            guard let allowed = fields[method] else { throw IOSServiceError("unavailable") }
            let query = components.queryItems ?? []
            guard let id = query.first(where: { $0.name == "source" })?.value else { throw IOSServiceError("unavailable") }
            let source = try read(id)
            var parameters = [URLQueryItem]()
            for field in allowed {
                guard let value = query.first(where: { $0.name == field })?.value, value.utf8.count <= 8192 else {
                    throw IOSServiceError("unavailable")
                }
                parameters.append(URLQueryItem(name: field, value: value))
            }
            switch method {
            case "stream":
                let format = query.first(where: { $0.name == "format" })?.value ?? "raw"
                guard format.range(of: "^[a-zA-Z0-9]{1,12}$", options: .regularExpression) != nil else { throw IOSServiceError("unavailable") }
                parameters.append(URLQueryItem(name: "format", value: format))
            case "artwork": parameters.append(URLQueryItem(name: "size", value: "512"))
            case "getAlbumList2": parameters.append(URLQueryItem(name: "type", value: "alphabeticalByName"))
            case "search3": parameters += [URLQueryItem(name: "artistCount", value: "0"), URLQueryItem(name: "albumCount", value: "0")]
            default: break
            }
            var request = URLRequest(url: try source.endpoint(method == "artwork" ? "getCoverArt" : method, parameters))
            request.httpMethod = head ? "HEAD" : "GET"
            request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
            if let range, method == "stream" {
                guard range.count <= 100, range.hasPrefix("bytes="),
                      range.dropFirst(6).allSatisfy({ "0123456789-".contains($0) }) else { throw IOSServiceError("invalid-range") }
                request.setValue(range, forHTTPHeaderField: "Range")
            }
            let transfer = Transfer(limit: method == "stream" ? Int.max : Self.limit, onResponse: { response in
                guard response.statusCode == 200 || (method == "stream" && response.statusCode == 206) else { return false }
                let mime: String
                if method == "stream" {
                    let supplied = response.mimeType ?? ""
                    let allowedType = supplied.hasPrefix("audio/") || supplied.hasPrefix("video/")
                    mime = allowedType && supplied.utf8.count < 128 && supplied.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "/.-+".contains($0)) })
                        ? supplied : "application/octet-stream"
                } else if method == "artwork" {
                    guard let image = response.mimeType, ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"].contains(image) else { return false }
                    mime = image
                } else { mime = "application/json" }
                var lines = ["HTTP/1.1 " + (response.statusCode == 206 ? "206 Partial Content" : "200 OK"),
                    "Connection: close", "Content-Type: " + mime, "Cache-Control: no-store", "X-Content-Type-Options: nosniff",
                    "Cross-Origin-Resource-Policy: same-origin", "Content-Security-Policy: sandbox; default-src 'none'"]
                if response.statusCode == 206 {
                    guard let bounds = response.value(forHTTPHeaderField: "Content-Range"), bounds.count <= 128,
                          bounds.hasPrefix("bytes "), bounds.dropFirst(6).allSatisfy({ "0123456789-/*".contains($0) }) else { return false }
                    lines.append("Content-Range: " + bounds)
                }
                if response.expectedContentLength >= 0 && response.value(forHTTPHeaderField: "Content-Encoding") == nil {
                    lines.append("Content-Length: \(response.expectedContentLength)")
                }
                if method == "stream" { lines.append("Accept-Ranges: bytes") }
                started = true
                return write(Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8))
            }, onData: { head || write($0) })
            completed = transfer.run(request, onTask: onTask)
        } catch { /* Authenticated URLs and credentials must stay out of logs. */ }
        if !started { _ = write(Data("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".utf8)) }
        return started && completed
    }

    // Wait only on a dedicated socket/settings worker. Delegate callbacks apply backpressure
    // from the local socket and cancel the upstream request when the player disconnects.
    final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        let limit: Int
        let onResponse: (HTTPURLResponse) -> Bool
        let onData: (Data) -> Bool
        let done = DispatchSemaphore(value: 0)
        var received = 0
        var ok = false

        init(limit: Int, onResponse: @escaping (HTTPURLResponse) -> Bool, onData: @escaping (Data) -> Bool) {
            self.limit = limit
            self.onResponse = onResponse
            self.onData = onData
        }

        func run(_ request: URLRequest, onTask: ((URLSessionTask) -> Void)? = nil, configure: ((URLSessionConfiguration) throws -> Void)? = nil) -> Bool {
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.urlCredentialStorage = nil
            config.httpCookieStorage = nil
            config.httpShouldSetCookies = false
            config.timeoutIntervalForRequest = 20
            config.timeoutIntervalForResource = onTask != nil ? 600 : (limit == Int.max ? 12 * 3600 : 25)
            do { try configure?(config) } catch { return false }
            let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
            let task = session.dataTask(with: request)
            onTask?(task)
            task.resume()
            done.wait()
            session.finishTasksAndInvalidate()
            return ok
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            let fits = dataTask.originalRequest?.httpMethod == "HEAD" || response.expectedContentLength <= Int64(limit)
            ok = fits && (response as? HTTPURLResponse).map(onResponse) == true
            completionHandler(ok ? .allow : .cancel)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            guard ok, data.count <= limit - received, onData(data) else { ok = false; dataTask.cancel(); return }
            received += data.count
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            if error != nil { ok = false }
            done.signal()
        }
    }
}
