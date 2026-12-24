import Foundation
import Testing
@testable import ThreadbearKit

/// The message that woke a thread, as every app draws it
/// (shared/cases/woken-by.json).
@Suite struct WokenByTests {
    struct Expect: Decodable, Equatable {
        var from: String
        var initials: String
        var hue: Int
        var words: [String]
        var open: String?
    }
    struct Case: Decodable {
        var name: String
        var input: MailReply
        var expect: Expect?
    }
    struct Cases: Decodable { var cases: [Case] }

    @Test func itFollowsTheSharedCases() throws {
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: repo.appendingPathComponent("shared/cases/woken-by.json"))).cases
        #expect(cases.count >= 15)
        for c in cases {
            let by = WokenBy(c.input)
            #expect(by.map { Expect(from: $0.from, initials: $0.initials, hue: $0.hue, words: $0.words, open: $0.link?.label) } == c.expect, "\(c.name)")
        }
    }

    @Test func itComesThroughTheWireAndBack() throws {
        let json = #"{"seq": 5, "role": "user", "origin": "runner", "text": "A message came in.", "at": 1800000000000, "reply": {"id": "r1", "from": "Priya", "app": "Slack", "text": "Here.", "at": "2026-11-15T01:30:00.000Z"}}"#
        let message = try JSONDecoder().decode(PhoneMessage.self, from: Data(json.utf8))
        #expect(message.reply?.from == "Priya")
        #expect(WokenBy.time(message.reply?.at) != nil)
        #expect(WokenBy.time("2026-11-15T01:30:00Z") != nil)
        #expect(try JSONDecoder().decode(PhoneMessage.self, from: JSONEncoder().encode(message)) == message)
        // One it can't read costs the reply, never the row.
        let broken = #"{"seq": 5, "role": "note", "text": "Hi.", "at": 1800000000000, "reply": {"from": 3}}"#
        #expect(try JSONDecoder().decode(PhoneMessage.self, from: Data(broken.utf8)).reply == nil)
    }

    @Test func aNoteIsUnreadUntilSomethingIsSent() {
        let reply = MailReply(id: "r1", from: "Priya", text: "Here.")
        let note = PhoneMessage(seq: 4, role: .note, text: "Priya wrote.", reply: reply, at: .now)
        let sent = PhoneMessage(seq: 5, role: .user, text: "Go", at: .now)
        #expect(Turns.replyUnread(note, in: [note]))
        #expect(!Turns.replyUnread(note, in: [note, sent]))
        // Anyone else's message never passes for one.
        #expect(!Turns.bringsReply(PhoneMessage(seq: 6, role: .user, text: "x", origin: "phone", reply: reply, at: .now)))
    }
}
