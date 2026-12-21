import Foundation
import Testing
@testable import ThreadbearKit

/// Another lab's review on the phone, worded as the Mac's row and the
/// website say it, and never in the way of the thread loading.
struct LabReviewTests {
    let ledger = PhoneLabReview(reviewer: "Codex (codex-1)", findings: [
        PhoneReviewFinding(id: 1, severity: "high", claim: "Drops the session on refresh.", where: "src/app.ts:3", outcome: "fixed"),
        PhoneReviewFinding(id: 2, severity: "low", claim: "Logs the token.", outcome: "disputed", note: "It logs a hash."),
    ])

    @Test func headingSaysWhoAndHowItCameOut() {
        #expect(LabReviewText.heading(ledger) == "Reviewed by Codex: all answered")
        #expect(LabReviewText.heading(PhoneLabReview(reviewer: "Codex", unstructured: true, findings: [])) == "Not reviewed · No verdict received")
        var open = ledger
        open.rounds = 2
        open.findings[0].outcome = nil
        #expect(LabReviewText.heading(open) == "Reviewed by Codex, 2 rounds: 1 open")
        #expect(LabReviewText.heading(PhoneLabReview(reviewer: "Codex", passed: true, findings: [])) == "Reviewed by Codex: nothing found")
    }

    @Test func findingLineSaysWhatWasDone() {
        #expect(LabReviewText.detail(ledger.findings[0]) == "Fixed · serious · src/app.ts:3")
        #expect(LabReviewText.detail(ledger.findings[1]) == "Disputed: It logs a hash.")
    }

    @Test func decodesFromTheRowAndShrugsOffOddShapes() throws {
        let json = #"""
        {"reviewer":"Codex (codex-1)","independent":true,"rounds":1,"threadId":"r1","passed":false,
         "findings":[{"id":1,"round":1,"severity":"high","claim":"Drops the session.","outcome":"fixed"},{"id":"bad"},{"id":2,"round":1,"severity":"low","claim":"Logs the token.","later":true}],
         "somethingNew":42}
        """#
        let r = try JSONDecoder().decode(PhoneLabReview.self, from: Data(json.utf8))
        #expect(r.findings.map(\.claim) == ["Drops the session.", "Logs the token."])
        let odd = try JSONDecoder().decode(PhoneLabReview.self, from: Data(#"{"rounds":"two"}"#.utf8))
        #expect(odd.findings.isEmpty)
    }
}

extension LabReviewTests {
    /// Another runner writes these rows, and `Int(1e20)` stops the app past
    /// any `try?` (Daybreak 109). Through a lossy list, as the
    /// inbox decodes them, so a trap anywhere on the way fails the run.
    @Test func numbersOutOfRangeNeverStopTheApp() throws {
        for bad in ["1e20", "-1e20", "1.5", "-3", "9223372036854775808", "1.7976931348623157e308"] {
            let json = "[{\"reviewer\":\"Codex\",\"rounds\":\(bad),\"findings\":[{\"id\":\(bad),\"claim\":\"Odd.\"},{\"id\":2,\"claim\":\"Fine.\"}]}]"
            let rows = try JSONDecoder().decode(LossyList<PhoneLabReview>.self, from: Data(json.utf8)).elements
            #expect(rows.count == 1, "\(bad)")
            #expect(rows.first?.rounds == 1, "\(bad)")
            #expect(rows.first?.findings.map(\.id) == [2], "\(bad)")
        }
        // The largest whole number a double holds exactly still counts.
        let edge = try JSONDecoder().decode(PhoneLabReview.self, from: Data(#"{"rounds":9007199254740991,"findings":[]}"#.utf8))
        #expect(edge.rounds == 9_007_199_254_740_991)
    }

    @Test func goesOverItsOwnTurnsReplyOnly() {
        let at = Date(timeIntervalSince1970: 0)
        let messages = [
            PhoneMessage(seq: 1, role: .user, text: "Fix it", turn: "aaaa1111", at: at),
            PhoneMessage(seq: 3, role: .assistant, text: "On it.", turn: "aaaa1111", at: at),
            PhoneMessage(seq: 5, role: .assistant, text: "Fixed it.", turn: "aaaa1111", at: at),
            PhoneMessage(seq: 7, role: .user, text: "Again", turn: "bbbb2222", at: at),
        ]
        #expect(LabReviewText.replySeq(in: messages, cardTurn: "aaaa1111") == 5)
        #expect(LabReviewText.replySeq(in: messages, cardTurn: "bbbb2222") == nil)
        #expect(LabReviewText.replySeq(in: messages, cardTurn: nil) == nil)
    }

    @Test func foldedReviewRoundSitsOverInitialReply() {
        let t0 = Date(timeIntervalSince1970: 0)
        let messages = [
            PhoneMessage(seq: 1, role: .user, text: "Fix it", turn: "t1", at: t0),
            PhoneMessage(seq: 2, role: .tool, text: "Edit a.ts", turn: "t1", at: t0.addingTimeInterval(5)),
            PhoneMessage(seq: 3, role: .assistant, text: "Fixed and landed.", turn: "t1", at: t0.addingTimeInterval(60)),
            PhoneMessage(seq: 4, role: .note, text: "Hibernating until \"Review: Fix it\" finishes, or tomorrow at the latest.", at: t0.addingTimeInterval(61)),
            PhoneMessage(seq: 5, role: .user, text: "Codex reviewed the change you just made (thread 8fe27872). Its findings, numbered:\n\n#1 [high] a.ts:1: Bug.", origin: "runner", turn: "t2", at: t0.addingTimeInterval(420)),
            PhoneMessage(seq: 6, role: .tool, text: "Edit a.ts", turn: "t2", at: t0.addingTimeInterval(450)),
            PhoneMessage(seq: 7, role: .assistant, text: "Fixed #1.", turn: "t2", at: t0.addingTimeInterval(600)),
        ]
        let folded = Turns.fold(messages, busy: false)
        #expect(LabReviewText.replySeq(in: messages, cardTurn: "t2", items: folded) == 3)
        let kept = Turns.fold(messages, busy: false, keepTurn: "t2")
        #expect(LabReviewText.replySeq(in: messages, cardTurn: "t2", items: kept) == 7)

        let multi = [
            PhoneMessage(seq: 1, role: .user, text: "Ship it", turn: "t1", at: t0),
            PhoneMessage(seq: 2, role: .assistant, text: "Landed.", turn: "t1", at: t0.addingTimeInterval(30)),
            PhoneMessage(seq: 3, role: .user, text: "The app restarted.", origin: "runner", turn: "t2", at: t0.addingTimeInterval(100)),
            PhoneMessage(seq: 4, role: .assistant, text: "Verified live.", turn: "t2", at: t0.addingTimeInterval(120)),
            PhoneMessage(seq: 5, role: .user, text: "Codex reviewed the change you just made (thread 8fe27872). Its findings, numbered:\n\n#1 [high] a.ts:1: Bug.", origin: "runner", turn: "t3", at: t0.addingTimeInterval(200)),
            PhoneMessage(seq: 6, role: .assistant, text: "Fixed #1.", turn: "t3", at: t0.addingTimeInterval(250)),
        ]
        #expect(LabReviewText.replySeq(in: multi, cardTurn: "t3", items: Turns.fold(multi, busy: false)) == 4)

        let answered = messages + [
            PhoneMessage(seq: 8, role: .user, text: "Approve?\nYes", turn: "t3", answers: [AskAnswer(action: "Approve?", answer: "Yes")], at: t0.addingTimeInterval(700)),
            PhoneMessage(seq: 9, role: .assistant, text: "Done.", turn: "t3", at: t0.addingTimeInterval(710)),
        ]
        let answeredItems = Turns.fold(answered, busy: false)
        #expect(answeredItems.contains { if case let .message(m) = $0 { m.seq == 7 } else { false } })
    }
}
