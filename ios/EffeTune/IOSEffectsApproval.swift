import Foundation

// Keychain stores this record under a digest of account(player:origin:).
struct IOSEffectsApproval: Codable {
    let token: String
    let descriptor: String
    let publicKey: String?
    var address: String?

    static func account(player: String, origin: String) -> String {
        player + "\n" + origin
    }

    func acceptsAdvertisement(secure: Bool, descriptor: String) -> Bool {
        // On a plaintext connection the protocol provides no key proof across advertisements.
        secure ? publicKey != nil : self.descriptor == descriptor
    }

    static func acceptsVerifiedKey(_ verifiedKey: String, expectedKey: String?) -> Bool {
        expectedKey == nil || expectedKey == verifiedKey
    }
}
