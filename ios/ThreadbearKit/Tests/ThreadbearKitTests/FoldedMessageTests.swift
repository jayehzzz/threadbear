import Foundation
import Testing
@testable import ThreadbearKit

/// A schedule's or another thread's message folds to its gist, the same
/// cases as the Mac's testSchedulesAndOtherThreadsFoldToTheirGist
/// (desktop/core/tests/row_text_tests.rs).
@Suite struct FoldedMessageTests {
    private func scheduled(_ text: String) -> PhoneMessage {
        PhoneMessage(seq: 2, role: .user, text: text, origin: "schedule", at: .now)
    }

    private func mac(_ text: String, origin: String? = nil) -> PhoneMessage {
        PhoneMessage(seq: 2, role: .user, text: text, origin: origin, at: .now)
    }

    @Test func schedulesAndOtherThreadsFoldToTheirGist() {
        let check = scheduled("[Scheduled: \"Email doorbell\", Every 5 minutes]\nThe live runner now runs it. Delete this schedule first.\n\nIts check found this:\n\n```\n\nThe live runner (5ce84b969) now has the doorbell.\nMore output\n```")
        #expect(check.folds)
        #expect(check.gist == "The live runner (5ce84b969) now has the doorbell.")
        // A check's words on its own line.
        #expect(scheduled("[Scheduled: \"T\", Every hour]\nBrief.\n\nIts check found this: the news").gist == "the news")
        #expect(scheduled("[Scheduled: \"T\", Every hour]\n**Check** the `doorbell` is live. Then report.").gist == "Check the doorbell is live.")

        let agent = mac("[Sent by the agent in the thread \"Email inbox\" (a5be0d95)]\n\nFrom thread a5be0d95, replying to your note. Thanks!\n\n1. One\n2. Two")
        #expect(agent.folds)
        #expect(agent.gist == "From thread a5be0d95, replying to your note.")
        #expect(mac("[Sent by the agent in the thread \"T\" (12345678)]\n\nNo full stop here").gist == "No full stop here")
        // send_message's subject leads, bold on its own line.
        #expect(mac("[Sent by the agent in the thread \"T\" (12345678)]\n\n**Doorbell is live**\n\nIt runs every 5 minutes. More soon.").gist == "Doorbell is live")
        let long = mac("[Sent by the agent in the thread \"T\" (12345678)]\n\n" + String(repeating: "word ", count: 100))
        // Cut at 300 with an ellipsis.
        #expect(long.gist.count == 301)
        #expect(long.gist.hasSuffix("…"))

        // A move's note stays a card.
        #expect(!mac("[Sent by the agent before moving to /tmp]\n\nGo.").folds)
        #expect(!mac("Woke for mail", origin: "runner").folds)
        #expect(!mac("Mike's own words").folds)
        // Mike typing the header from his phone is still Mike.
        #expect(!mac("[Sent by the agent in the thread \"T\" (12345678)]\n\nHi.", origin: "phone").folds)
    }

    @Test func theOpeningMessageIsKnownOnceTheStartIsLoaded() {
        let messages = [
            PhoneMessage(seq: 1, role: .assistant, text: "a", at: .now),
            PhoneMessage(seq: 2, role: .user, text: "b", origin: "schedule", at: .now),
            PhoneMessage(seq: 3, role: .user, text: "c", at: .now),
        ]
        #expect(FoldedMessage.openingSeq(messages, atStart: false) == nil)
        #expect(FoldedMessage.openingSeq(messages, atStart: true) == 2)
    }

    /// The cases every app runs (shared/cases/folded-gist.json): the desktop
    /// app and here. A case whose `differs` names ios is a known
    /// difference, skipped. A case with no origin is from the Mac.
    @Test func theSharedCases() throws {
        struct Input: Decodable { var origin: String?; var text: String }
        struct Case: Decodable { var name: String; var input: Input; var expect: String; var differs: [String: String]? }
        struct File: Decodable { var cases: [Case] }
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = repo.appendingPathComponent("shared/cases/folded-gist.json")
        let cases = try JSONDecoder().decode(File.self, from: Data(contentsOf: url)).cases
        #expect(cases.count >= 5)
        for c in cases where c.differs?["ios"] == nil {
            let message = PhoneMessage(seq: 2, role: .user, text: c.input.text, origin: c.input.origin, at: .now)
            #expect(message.gist == c.expect, "\(c.name)")
        }
    }
}
