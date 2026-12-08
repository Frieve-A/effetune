import Foundation

@main struct EffectsApprovalContract {
    static func main() throws {
        let player = "test-player", secureOrigin = "https://192.0.2.1:443", plainOrigin = "http://192.0.2.1:443"
        let key = IOSEffectsApproval.account(player: player, origin: secureOrigin)
        precondition(key != IOSEffectsApproval.account(player: "other-player", origin: secureOrigin))
        precondition(key != IOSEffectsApproval.account(player: player, origin: plainOrigin))
        precondition(key != IOSEffectsApproval.account(player: player, origin: "https://192.0.2.2:443"))
        let original = IOSEffectsApproval(token: "test", descriptor: "ad-before-restart", publicKey: "first public key")
        let stored = try JSONEncoder().encode(original)
        let restored = try JSONDecoder().decode(IOSEffectsApproval.self, from: stored)
        precondition(restored.acceptsAdvertisement(secure: true, descriptor: "ad-after-restart"))
        precondition(IOSEffectsApproval.acceptsVerifiedKey("first public key", expectedKey: restored.publicKey))
        precondition(!IOSEffectsApproval.acceptsVerifiedKey("other public key", expectedKey: restored.publicKey))
        let plain = IOSEffectsApproval(token: "test", descriptor: "current ad", publicKey: nil)
        precondition(plain.acceptsAdvertisement(secure: false, descriptor: "current ad"))
        precondition(!plain.acceptsAdvertisement(secure: false, descriptor: "new ad"))
        precondition(!plain.acceptsAdvertisement(secure: true, descriptor: "current ad"))
    }
}
