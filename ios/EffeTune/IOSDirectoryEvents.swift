import Foundation

// GENA callbacks are limited to the subscribing device, with no redirects or credentials.
@MainActor
final class IOSDirectoryEvents {
    private struct Subscription {
        let endpoint: URL
        let peer: String
        let service: String
        var expires: Date
        var sequence: UInt32 = 0
        var sending = false
        var pending: String?
    }
    private var subscriptions: [String: Subscription] = [:]
    private let queue: OperationQueue = {
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 4
        return queue
    }()

    func stop() { subscriptions.removeAll(); queue.cancelAllOperations() }

    func request(method: String, service: String, headers: [String: String], peer: String, update: Int, protocols: String) -> (Int, [String: String]) {
        subscriptions = subscriptions.filter { $0.value.expires > Date() }
        if let id = headers["sid"] {
            guard headers["callback"] == nil, headers["nt"] == nil, subscriptions[id]?.peer == peer,
                  subscriptions[id]?.service == service else { return (412, [:]) }
            if method == "UNSUBSCRIBE" { subscriptions.removeValue(forKey: id); return (200, [:]) }
            subscriptions[id]?.expires = Date().addingTimeInterval(1800)
            return (200, ["SID": id, "TIMEOUT": "Second-1800"])
        }
        guard method == "SUBSCRIBE", headers["nt"]?.lowercased() == "upnp:event", subscriptions.count < 32,
              let raw = headers["callback"], raw.count <= 2048, raw.hasPrefix("<"), raw.hasSuffix(">"),
              let callback = URL(string: String(raw.dropFirst().dropLast())), callback.scheme == "http", callback.host == peer,
              callback.port.map({ (1...65535).contains($0) }) ?? true, callback.user == nil, callback.password == nil, callback.fragment == nil
        else { return (412, [:]) }
        let id = "uuid:" + UUID().uuidString
        subscriptions[id] = Subscription(endpoint: callback, peer: peer, service: service, expires: Date().addingTimeInterval(1800))
        let content = service == "ContentDirectory" ? "<e:property><SystemUpdateID>\(update)</SystemUpdateID></e:property>"
            : "<e:property><SourceProtocolInfo>\(protocols)</SourceProtocolInfo></e:property><e:property><SinkProtocolInfo/></e:property><e:property><CurrentConnectionIDs/></e:property>"
        // Send the initial event once the subscribe response can reach the peer.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.notify(id, content) }
        return (200, ["SID": id, "TIMEOUT": "Second-1800"])
    }

    func publish(update: Int) {
        subscriptions = subscriptions.filter { $0.value.expires > Date() }
        for (id, sub) in subscriptions where sub.service == "ContentDirectory" {
            notify(id, "<e:property><SystemUpdateID>\(update)</SystemUpdateID></e:property>")
        }
    }
    private func notify(_ id: String, _ fields: String) {
        guard var sub = subscriptions[id] else { return }
        if sub.sending { sub.pending = fields; subscriptions[id] = sub; return }
        var request = URLRequest(url: sub.endpoint)
        request.timeoutInterval = 6
        request.allowsCellularAccess = false
        request.httpMethod = "NOTIFY"
        request.httpBody = Data(("<e:propertyset xmlns:e=\"urn:schemas-upnp-org:event-1-0\">" + fields + "</e:propertyset>").utf8)
        for (key, value) in ["NT": "upnp:event", "NTS": "upnp:propchange", "SID": id, "SEQ": String(sub.sequence), "Content-Type": "text/xml; charset=utf-8"] {
            request.setValue(value, forHTTPHeaderField: key)
        }
        sub.sequence = sub.sequence == .max ? 1 : sub.sequence + 1
        sub.sending = true
        subscriptions[id] = sub
        let operation = request
        queue.addOperation { [weak self] in
            let transfer = IOSSubsonic.Transfer(limit: 4096, onResponse: { (200..<300).contains($0.statusCode) }, onData: { _ in true })
            let delivered = transfer.run(operation)
            Task { @MainActor in
                guard let self, var current = self.subscriptions[id] else { return }
                guard delivered else { self.subscriptions.removeValue(forKey: id); return }
                let next = current.pending
                current.sending = false
                current.pending = nil
                self.subscriptions[id] = current
                if let next { self.notify(id, next) }
            }
        }
    }
}
