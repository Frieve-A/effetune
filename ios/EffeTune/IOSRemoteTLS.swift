import Foundation
import Network
import Security

struct IOSRemoteTLS: Codable {
    struct File: Codable {
        let uri: String
        let name: String
    }
    var endpoint = ""
    var certificate: File?
    var key: File?
    var secure: Bool { certificate != nil || key != nil || !endpoint.isEmpty }
    var port: UInt16 { endpoint.isEmpty ? 47300 : UInt16(URLComponents(string: endpoint)?.port ?? 443) }
    var status: [String: Any] {
        ["endpoint": endpoint, "secure": secure, "fromEnvironment": false,
         "certificateConfigured": certificate != nil, "keyConfigured": key != nil,
         "certificateName": certificate?.name ?? "", "keyName": key?.name ?? ""]
    }
    static func normalize(_ text: String) throws -> String {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return "" }
        guard value.utf8.count <= 2048, var url = URLComponents(string: value),
              url.scheme?.lowercased() == "https", let host = url.host?.lowercased(), !host.isEmpty,
              host.utf8.count <= 253, host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({
                  (1...63).contains($0.utf8.count) && $0.first != "-" && $0.last != "-" &&
                  $0.utf8.allSatisfy { (97...122).contains($0) || (48...57).contains($0) || $0 == 45 }
              }),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              url.path.isEmpty || url.path == "/", url.port.map({ (1...65535).contains($0) }) ?? true else { throw IOSServiceError("invalid-endpoint") }
        url.scheme = "https"; url.host = host; url.path = ""
        if url.port == 443 { url.port = nil }
        guard let normalized = url.string else { throw IOSServiceError("invalid-endpoint") }
        return normalized
    }

    private static func pem(_ file: File) throws -> [(String, Data)] {
        try IOSDocuments.shared.withFile(file.uri) { url in
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            guard let data = try handle.read(upToCount: 512 * 1024 + 1), data.count <= 512 * 1024,
                  let text = String(data: data, encoding: .utf8) else { throw IOSServiceError("invalid-certificate") }
            var sections: [(String, Data)] = [], name: String?, encoded = ""
            for line in text.split(whereSeparator: \.isNewline) {
                let value = line.trimmingCharacters(in: .whitespaces)
                if value.hasPrefix("-----BEGIN "), value.hasSuffix("-----"), value.count > 16 {
                    guard name == nil else { throw IOSServiceError("invalid-certificate") }
                    name = String(value.dropFirst(11).dropLast(5)); encoded = ""
                } else if let label = name, value == "-----END " + label + "-----" {
                    guard let bytes = Data(base64Encoded: encoded), !bytes.isEmpty, sections.count < 32 else { throw IOSServiceError("invalid-certificate") }
                    sections.append((label, bytes)); name = nil
                } else if name != nil { encoded += value }
            }
            guard name == nil, !sections.isEmpty else { throw IOSServiceError("invalid-certificate") }
            return sections
        }
    }

    // Unwrap the PKCS#8 envelope and SEC1 scalar. Security imports the PKCS#1
    // RSA bytes or the X9.63 public-point + scalar representation for EC keys.
    private struct DER {
        let data: [UInt8]
        var at = 0
        init(_ bytes: Data) { data = Array(bytes) }
        mutating func read(_ tag: UInt8) throws -> Data {
            guard at + 2 <= data.count, data[at] == tag else { throw IOSServiceError("invalid-certificate") }
            at += 1
            let initial = Int(data[at]); at += 1
            var length = initial
            if initial >= 128 {
                let count = initial - 128
                guard (1...4).contains(count), count <= data.count - at else { throw IOSServiceError("invalid-certificate") }
                length = 0
                for _ in 0..<count { length = (length << 8) | Int(data[at]); at += 1 }
            }
            guard length <= data.count - at else { throw IOSServiceError("invalid-certificate") }
            defer { at += length }
            return Data(data[at..<(at + length)])
        }
    }

    func options() throws -> IOSRemoteIdentity? {
        guard secure else { return nil }
        guard let certificate, let key else { throw IOSServiceError("missing-certificate") }
        let chain = try Self.pem(certificate).map { label, bytes -> SecCertificate in
            guard label == "CERTIFICATE", let cert = SecCertificateCreateWithData(nil, bytes as CFData) else { throw IOSServiceError("invalid-certificate") }
            return cert
        }
        guard let leaf = chain.first, let pub = SecCertificateCopyKey(leaf),
              let attributes = SecKeyCopyAttributes(pub) as? [String: Any],
              let type = attributes[kSecAttrKeyType as String] as? String else { throw IOSServiceError("invalid-certificate") }
        let sections = try Self.pem(key)
        guard sections.count == 1, let (label, bytes) = sections.first else { throw IOSServiceError("invalid-certificate") }
        var raw = bytes
        if label == "PRIVATE KEY" {
            var container = DER(bytes)
            var sequence = try DER(container.read(0x30))
            _ = try sequence.read(0x02); _ = try sequence.read(0x30)
            raw = try sequence.read(0x04)
        } else if label != "RSA PRIVATE KEY" && label != "EC PRIVATE KEY" { throw IOSServiceError("invalid-certificate") }
        if type == (kSecAttrKeyTypeECSECPrimeRandom as String) {
            var container = DER(raw)
            var sequence = try DER(container.read(0x30))
            _ = try sequence.read(0x02)
            let scalar = try sequence.read(0x04)
            guard let point = SecKeyCopyExternalRepresentation(pub, nil) as Data? else { throw IOSServiceError("invalid-certificate") }
            raw = point + scalar
        } else if type != (kSecAttrKeyTypeRSA as String) { throw IOSServiceError("invalid-certificate") }
        let query: [String: Any] = [kSecAttrKeyType as String: type, kSecAttrKeyClass as String: kSecAttrKeyClassPrivate]
        let challenge = Data("EffeTune TLS key pair".utf8) as CFData
        let algorithm: SecKeyAlgorithm = type == (kSecAttrKeyTypeRSA as String) ? .rsaSignatureMessagePKCS1v15SHA256 : .ecdsaSignatureMessageX962SHA256
        guard let privateKey = SecKeyCreateWithData(raw as CFData, query as CFDictionary, nil),
              let signature = SecKeyCreateSignature(privateKey, algorithm, challenge, nil),
              SecKeyVerifySignature(pub, algorithm, challenge, signature, nil) else { throw IOSServiceError("invalid-certificate") }
        let policy = SecPolicyCreateSSL(true, (URLComponents(string: endpoint)?.host as CFString?))
        var trust: SecTrust?
        guard SecTrustCreateWithCertificates(chain as CFArray, policy, &trust) == errSecSuccess, let trust,
              SecTrustSetAnchorCertificates(trust, [chain.last!] as CFArray) == errSecSuccess,
              SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess,
              SecTrustSetNetworkFetchAllowed(trust, false) == errSecSuccess else { throw IOSServiceError("invalid-certificate") }
        var error: CFError?
        guard SecTrustEvaluateWithError(trust, &error) else {
            let code = error.map { CFErrorGetCode($0) }
            if code == Int(errSecCertificateExpired) || code == Int(errSecCertificateNotValidYet) { throw IOSServiceError("certificate-expired") }
            if code == Int(errSecHostNameMismatch) { throw IOSServiceError("certificate-hostname") }
            throw IOSServiceError("invalid-certificate")
        }
        return try IOSRemoteIdentity(chain: chain, privateKey: privateKey, publicKey: pub)
    }
}
