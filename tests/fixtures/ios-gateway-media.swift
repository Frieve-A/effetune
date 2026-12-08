import Foundation

enum HostError: Error { case invalid, unavailable }
struct IOSServiceError: Error { init(_ code: String) {} }
enum BundleServer { static let origin = "http://127.0.0.1:18765" }

// Replace only the HTTP transfer. Registration, signatures, route selection and
// redirect handling run in the product code without opening a network socket.
enum IOSSubsonic {
    final class Transfer {
        static var requests = [URL]()
        static var redirect = "/final"
        let onResponse: (HTTPURLResponse) -> Bool
        let onData: (Data) -> Bool
        init(limit: Int, onResponse: @escaping (HTTPURLResponse) -> Bool, onData: @escaping (Data) -> Bool) {
            self.onResponse = onResponse; self.onData = onData
        }
        func run(_ request: URLRequest, onTask: ((URLSessionTask) -> Void)? = nil,
                 configure: ((URLSessionConfiguration) throws -> Void)? = nil) -> Bool {
            let url = request.url!
            Self.requests.append(url)
            let redirecting = url.path != "/final"
            let headers = redirecting ? ["Location": Self.redirect] : ["Content-Type": "image/png"]
            let response = HTTPURLResponse(url: url, statusCode: redirecting ? 302 : 200, httpVersion: "HTTP/1.1", headerFields: headers)!
            return onResponse(response) && onData(Data([1, 2, 3]))
        }
    }
}

@main struct GatewayMediaTest {
    static func main() async throws {
        let native = IOSUPnP.shared, address = "192.168.1.24", server = "uuid:nas"
        let url = "http://" + address + "/start"
        func register(_ source: String, artwork: Bool) async throws -> URLComponents {
            let result = try await native.registerLibraryMedia(["url": source, "serverId": server, "address": address, "artwork": artwork])
            return URLComponents(string: result["playbackUrl"]!)!
        }
        func serve(_ link: URLComponents, status: Int, paths: [String]) {
            IOSSubsonic.Transfer.requests.removeAll()
            var output = [Data]()
            native.serve(link, head: false, range: nil) { output.append($0); return true }
            precondition(String(decoding: output[0], as: UTF8.self).hasPrefix("HTTP/1.1 \(status) "))
            if status == 200 { precondition(output.last == Data([1, 2, 3])) }
            precondition(IOSSubsonic.Transfer.requests.map(\.path) == paths)
        }
        let media = try await register(url, artwork: false)
        let artwork = try await register(url, artwork: true)
        precondition(native.isLibraryMedia(media, serverID: server, artwork: false))
        precondition(native.isLibraryMedia(artwork, serverID: server, artwork: true))
        precondition(!native.isLibraryMedia(artwork, serverID: server, artwork: false))
        precondition(!native.isLibraryMedia(media, serverID: "uuid:other", artwork: false))
        let ordinary = try native.register(["url": url])
        precondition(!native.isLibraryMedia(URLComponents(string: ordinary["playbackUrl"]!)!, serverID: server, artwork: false))
        serve(media, status: 200, paths: ["/start", "/final"])
        serve(artwork, status: 200, paths: ["/start", "/final"])
        IOSSubsonic.Transfer.redirect = "http://192.168.1.25/final"
        serve(media, status: 502, paths: ["/start"])
        serve(artwork, status: 502, paths: ["/start"])
        let other = try? await register(IOSSubsonic.Transfer.redirect, artwork: false)
        precondition(other == nil)
    }
}
