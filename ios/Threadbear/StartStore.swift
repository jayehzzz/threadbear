import CryptoKit
import Foundation
import ThreadbearKit

/// A single pairing's pending text and the minimum needed for its runner picker.
/// Never put a token or a copy of the inbox in this file.
struct StartStore: Codable {
    let owner: Data
    var targets: [PhoneRunner] = []
    var supported = false
    var pending: [TextStart] = []

    private static var file: URL {
        URL.applicationSupportDirectory.appending(path: "PendingStarts.json")
    }

    static func load(_ pairing: Pairing) throws -> StartStore {
        let owner = Data(SHA256.hash(data: Data("\(pairing.deploymentURL)\n\(pairing.token)".utf8)))
        if FileManager.default.fileExists(atPath: file.path) {
            let stored = try JSONDecoder().decode(Self.self, from: Data(contentsOf: file))
            if stored.owner == owner { return stored }
            try clear()
        }
        return StartStore(owner: owner)
    }

    static func clear() throws {
        if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
    }

    mutating func remember(_ runners: [PhoneRunner], supported: Bool) throws {
        let names = runners.map {
            PhoneRunner(runnerId: $0.runnerId, name: $0.name, lastSeenAt: Date(timeIntervalSince1970: 0), main: $0.main)
        }
        guard names != targets || self.supported != supported else { return }
        targets = names
        self.supported = supported
        try save()
    }

    func save() throws {
        var file = Self.file
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(self).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try? file.setResourceValues(flags)
    }
}
