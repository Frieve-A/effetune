import CryptoKit
import Foundation
import Network
import Security

// iOS exposes a SecIdentity through kSecClassIdentity when a certificate and
// its matching private key are both in the app keychain. Release our temporary
// items after the last listener or connection test using them has finished.
final class IOSRemoteIdentity: @unchecked Sendable {
    private struct Item {
        var users: Int
        let ownedRef: Data?
    }
    private static let lock = NSLock()
    private static let label = "com.frieve.effetune.remote.tls.import"
    private static var items: [String: Item] = [:]
    private static var started = false
    private let ids: [String]
    let options: NWProtocolTLS.Options

    private static func retain(_ value: CFTypeRef, kind: CFString, digest: String) throws {
        if items[digest] != nil { items[digest]?.users += 1; return }
        let query: [String: Any] = [kSecClass as String: kind, kSecValueRef as String: value, kSecAttrLabel as String: label,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, kSecReturnPersistentRef as String: true]
        var ref: CFTypeRef?
        let result = SecItemAdd(query as CFDictionary, &ref)
        guard result == errSecSuccess || result == errSecDuplicateItem else { throw IOSServiceError("invalid-certificate") }
        items[digest] = Item(users: 1, ownedRef: result == errSecSuccess ? ref as? Data : nil)
    }
    private static func release(_ ids: [String]) {
        for id in ids {
            guard var item = items[id] else { continue }
            item.users -= 1
            if item.users > 0 { items[id] = item; continue }
            if let ref = item.ownedRef { SecItemDelete([kSecValuePersistentRef as String: ref] as CFDictionary) }
            items.removeValue(forKey: id)
        }
    }
    init(chain: [SecCertificate], privateKey: SecKey, publicKey: SecKey) throws {
        Self.lock.lock(); defer { Self.lock.unlock() }
        if !Self.started {
            // The previous process might have been killed before ARC cleanup.
            for kind in [kSecClassKey, kSecClassCertificate] {
                SecItemDelete([kSecClass as String: kind, kSecAttrLabel as String: Self.label] as CFDictionary)
            }
            Self.started = true
        }
        guard let leaf = chain.first, let keyBytes = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else { throw IOSServiceError("invalid-certificate") }
        let certBytes = SecCertificateCopyData(leaf) as Data
        let keyID = "key:" + Data(SHA256.hash(data: keyBytes)).base64EncodedString()
        let certID = "cert:" + Data(SHA256.hash(data: certBytes)).base64EncodedString()
        var retained: [String] = []
        do {
            try Self.retain(privateKey, kind: kSecClassKey, digest: keyID); retained.append(keyID)
            try Self.retain(leaf, kind: kSecClassCertificate, digest: certID); retained.append(certID)
            let query: [String: Any] = [kSecClass as String: kSecClassIdentity, kSecMatchLimit as String: kSecMatchLimitAll, kSecReturnRef as String: true]
            var results: CFTypeRef?
            guard SecItemCopyMatching(query as CFDictionary, &results) == errSecSuccess,
                  let identities = results as? [SecIdentity], let matched = identities.first(where: { identity in
                      var cert: SecCertificate?
                      guard SecIdentityCopyCertificate(identity, &cert) == errSecSuccess, let cert else { return false }
                      return (SecCertificateCopyData(cert) as Data) == certBytes
                  }) else { throw IOSServiceError("invalid-certificate") }
            let identity = chain.count == 1 ? sec_identity_create(matched) : sec_identity_create_with_certificates(matched, Array(chain.dropFirst()) as CFArray)
            guard let secured = identity else { throw IOSServiceError("invalid-certificate") }
            let tls = NWProtocolTLS.Options()
            sec_protocol_options_set_min_tls_protocol_version(tls.securityProtocolOptions, .TLSv12)
            sec_protocol_options_set_local_identity(tls.securityProtocolOptions, secured)
            options = tls
            ids = retained
        } catch { Self.release(retained); throw error }
    }
    deinit { Self.lock.lock(); Self.release(ids); Self.lock.unlock() }
}
