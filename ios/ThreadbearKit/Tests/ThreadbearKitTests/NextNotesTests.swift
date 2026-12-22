import Foundation
import Testing
@testable import ThreadbearKit

/// Why the agent suggests each done card follow-up (backend API 163,
/// `nextNotes`), drawn muted under the row, as the option notes on an ask.
struct NextNotesTests {
    private func row(_ fields: String) throws -> PhoneThread {
        let json = """
        {"threadId":"t1","runnerId":"laptop","title":"A","cwd":"/x","accountId":"claude-3","provider":"claude",
         "status":"idle","needsYou":false,"unread":false,"preview":"","lastActivityAt":0,"needs":"nothing",\(fields)}
        """
        return try JSONDecoder().decode(PhoneThread.self, from: Data(json.utf8))
    }

    @Test func notesDecodeAndLineUpWithTheRows() throws {
        let thread = try row(#""next":["Check contrast","Ship it","Tidy up"],"nextNotes":["Picked by eye"," ",""]"#)
        #expect(thread.nextNote(0) == "Picked by eye")
        #expect(thread.nextNote(1) == nil, "blank is none")
        #expect(thread.nextNote(2) == nil, "empty is none")
        #expect(thread.nextNote(3) == nil)
        #expect(thread.nextNote(-1) == nil)
    }

    @Test func anOlderBackendSendsNone() throws {
        let thread = try row(#""next":["Check contrast","Ship it"]"#)
        #expect(thread.nextNotes == nil)
        #expect(thread.nextNote(0) == nil)
    }

    @Test func aShortListLeavesTheRestWithoutAndExtrasAreIgnored() throws {
        let short = try row(#""next":["A","B","C"],"nextNotes":["Why A"]"#)
        #expect(short.nextNote(0) == "Why A")
        #expect(short.nextNote(1) == nil)
        #expect(short.nextNote(2) == nil)

        let long = try row(#""next":["A"],"nextNotes":["Why A","Why B","Why C"]"#)
        #expect(long.nextNote(0) == "Why A")
        #expect(long.nextNote(1) == nil, "no row for it")

        let noRows = try row(#""nextNotes":["Why A"]"#)
        #expect(noRows.nextNote(0) == nil)
    }

    @Test func saveAsTaskDetailsCarryTheWhy() {
        // The title holds the whole row: the details are the why alone.
        #expect(FollowUpTask.details("Ship it.", why: "Nobody has opened it on a real phone yet")
                == "Nobody has opened it on a real phone yet")
        // No why: the row, as before.
        #expect(FollowUpTask.details("Ship it", why: nil) == "Ship it")
        #expect(FollowUpTask.details("Ship it", why: "  ") == "Ship it")
        // The title had to be cut: the whole row, a blank line, the why.
        let row = "Write the popup pages for the release and check every one on a narrow phone, then the wide one and the tablet"
        #expect(FollowUpTask.details(row, why: "Only the wide one was checked") == row + "\n\nOnly the wide one was checked")
        let long = FollowUpTask.details(String(repeating: "a ", count: 995), why: "A reason past the limit")
        #expect(long.utf16.count <= FollowUpTask.detailsMax)
    }
}
