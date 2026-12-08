import Darwin
import Foundation

// Without the optional multicast entitlement the description remains available by URL.
@MainActor
final class IOSMediaAdvertisement {
    private var reader: DispatchSourceRead?
    private var timer: DispatchSourceTimer?
    private var fd: Int32 = -1
    private var id = "", location = ""
    private var nextResponses = Date()
    private var targets: [String] = []

    private func endpoint(_ ip: String, _ port: UInt16) -> sockaddr_in {
        var value = sockaddr_in()
        value.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        value.sin_family = sa_family_t(AF_INET)
        value.sin_port = port.bigEndian
        value.sin_addr.s_addr = inet_addr(ip)
        return value
    }
    func start(address: String, location: String, id: String, services: [String] = ["urn:schemas-upnp-org:device:MediaServer:1",
        "urn:schemas-upnp-org:service:ContentDirectory:1", "urn:schemas-upnp-org:service:ConnectionManager:1"]) {
        stop()
        self.id = id
        targets = [id, "upnp:rootdevice"] + services
        self.location = location
        let socket = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard socket >= 0 else { return }
        var flag: Int32 = 1
        setsockopt(socket, SOL_SOCKET, SO_REUSEADDR, &flag, socklen_t(MemoryLayout.size(ofValue: flag)))
        setsockopt(socket, SOL_SOCKET, SO_REUSEPORT, &flag, socklen_t(MemoryLayout.size(ofValue: flag)))
        var any = endpoint("0.0.0.0", 1900)
        let result = withUnsafePointer(to: &any) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(socket, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
        var membership = ip_mreq()
        membership.imr_multiaddr.s_addr = inet_addr("239.255.255.250")
        membership.imr_interface.s_addr = inet_addr(address)
        var ttl: UInt8 = 2
        guard result == 0, fcntl(socket, F_SETFL, O_NONBLOCK) >= 0,
              setsockopt(socket, IPPROTO_IP, IP_ADD_MEMBERSHIP, &membership, socklen_t(MemoryLayout<ip_mreq>.size)) == 0,
              setsockopt(socket, IPPROTO_IP, IP_MULTICAST_IF, &membership.imr_interface, socklen_t(MemoryLayout<in_addr>.size)) == 0,
              setsockopt(socket, IPPROTO_IP, IP_MULTICAST_TTL, &ttl, 1) == 0 else { close(socket); return }
        fd = socket
        let source = DispatchSource.makeReadSource(fileDescriptor: socket, queue: .main)
        source.setEventHandler { [weak self] in self?.receive() }
        source.setCancelHandler { close(socket) }
        reader = source
        source.resume()
        let refresh = DispatchSource.makeTimerSource(queue: .main)
        refresh.schedule(deadline: .now(), repeating: 90)
        refresh.setEventHandler { [weak self] in self?.advertise(alive: true) }
        timer = refresh
        refresh.resume()
    }
    func stop() {
        if fd >= 0 { advertise(alive: false) }
        timer?.cancel(); timer = nil
        reader?.cancel(); reader = nil
        fd = -1
    }
    private func send(_ lines: [String], to peer: sockaddr_in) {
        var to = peer
        let data = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        _ = data.withUnsafeBytes { bytes in withUnsafePointer(to: &to) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            sendto(fd, bytes.baseAddress, bytes.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        } } }
    }
    private func usn(_ target: String) -> String { target == id ? id : id + "::" + target }
    private func advertise(alive: Bool) {
        let dest = endpoint("239.255.255.250", 1900)
        for target in targets {
            var lines = ["NOTIFY * HTTP/1.1", "HOST: 239.255.255.250:1900", "NT: " + target, "USN: " + usn(target),
                         "NTS: ssdp:" + (alive ? "alive" : "byebye")]
            if alive { lines += ["CACHE-CONTROL: max-age=180", "LOCATION: " + location, "SERVER: iOS UPnP/1.0 EffeTune/1.0"] }
            send(lines, to: dest)
        }
    }
    private func receive() {
        for _ in 0..<16 {
            var peer = sockaddr_in(), bytes = [UInt8](repeating: 0, count: 2048)
            var length = socklen_t(MemoryLayout<sockaddr_in>.size)
            let count = withUnsafeMutablePointer(to: &peer) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(fd, &bytes, 2048, 0, $0, &length) } }
            guard count > 0 else { return }
            var address = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            guard inet_ntop(AF_INET, &peer.sin_addr, &address, socklen_t(address.count)) != nil, IOSUPnP.privateAddress(String(cString: address)),
                  UInt16(bigEndian: peer.sin_port) >= 1024, Date() >= nextResponses,
                  let text = String(bytes: bytes.prefix(count), encoding: .ascii) else { continue }
            let lines = text.components(separatedBy: "\r\n")
            guard lines.first == "M-SEARCH * HTTP/1.1" else { continue }
            let fields = lines.dropFirst().compactMap { line -> (String, String)? in
                guard let split = line.firstIndex(of: ":") else { return nil }
                return (line[..<split].lowercased(), line[line.index(after: split)...].trimmingCharacters(in: .whitespaces))
            }
            guard fields.contains(where: { $0.0 == "man" && $0.1.lowercased() == "\"ssdp:discover\"" }),
                  let st = fields.first(where: { $0.0 == "st" })?.1 else { continue }
            let matching = targets.filter { $0 == st || st == "ssdp:all" }
            guard !matching.isEmpty else { continue }
            nextResponses = Date().addingTimeInterval(0.025)
            for target in matching {
                send(["HTTP/1.1 200 OK", "EXT:", "CACHE-CONTROL: max-age=180", "LOCATION: " + location,
                      "SERVER: iOS UPnP/1.0 EffeTune/1.0", "ST: " + target, "USN: " + usn(target)], to: peer)
            }
        }
    }
}
