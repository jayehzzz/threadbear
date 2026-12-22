import Foundation
import Testing
@testable import ThreadbearKit

/// A done card follow-up's menu (backend API 166): Start it in a new thread
/// (`phone:carryOn`) and Ask what this means, which joins the message the
/// card sends as the Mac's does.
struct CarryOnTests {
    @Test func carryOnSendsTheRowItStarts() async throws {
        let transport = RecordingTransport()
        let backend = ConvexBackend(transport: transport, token: "t")
        let id = try await backend.carryOn(threadId: "th1", index: 2, text: "Ship it to the beta testers")
        #expect(id == "cmd_1")
        let calls = transport.calls.withLock { $0 }
        #expect(calls.count == 1)
        let (name, args) = try #require(calls.first)
        #expect(name == "phone:carryOn")
        #expect(args == [
            "token": .string("t"), "threadId": .string("th1"), "index": .number(2),
            "text": .string("Ship it to the beta testers"),
        ])
    }

    @Test func theGateIs166() {
        #expect(BackendCompatibility.carryOnAPIVersion == 166)
        let mac = PhoneRunner(runnerId: "mac", name: "Mac", lastSeenAt: .now)
        #expect(BackendCompatibility.offersCarryOn(apiVersion: 166, runner: mac))
        #expect(!BackendCompatibility.offersCarryOn(apiVersion: 165, runner: mac))
        #expect(!BackendCompatibility.offersCarryOn(apiVersion: nil, runner: mac))
        #expect(BackendCompatibility.offersCarryOn(apiVersion: nil, fake: true, runner: mac))
        #expect(!BackendCompatibility.offersCarryOn(apiVersion: 166, runner: nil), "runners not loaded yet: it may be a box")
    }

    @Test func notOnAVirtualRunnersBox() throws {
        let json = #"[{"runnerId":"box1","name":"Box","lastSeenAt":"2026-12-21T00:00:00Z","draining":false,"box":true},{"runnerId":"mac","name":"Mac","lastSeenAt":"2026-12-21T00:00:00Z","draining":false}]"#
        let runners = try JSONDecoder().decode([PhoneRunner].self, from: Data(json.utf8))
        #expect(runners[0].box == true)
        #expect(runners[1].box == nil, "an older backend says nothing")
        #expect(!BackendCompatibility.offersCarryOn(apiVersion: 166, runner: runners[0]))
        #expect(BackendCompatibility.offersCarryOn(apiVersion: 166, runner: runners[1]))
    }

    @Test func aRowComesOffTheNextMessageAsItsStartIsSent() {
        var picked: Set<Int> = [0, 2], explained: Set<Int> = [1, 2]
        let taken = CarryOnTaken.take(2, picked: &picked, explained: &explained)
        #expect(picked == [0] && explained == [1], "the other rows stay")
        #expect(taken == CarryOnTaken(index: 2, ticked: true, explained: true))

        var untouchedPicked: Set<Int> = [0], untouchedExplained: Set<Int> = [1]
        let none = CarryOnTaken.take(2, picked: &untouchedPicked, explained: &untouchedExplained)
        #expect(untouchedPicked == [0] && untouchedExplained == [1])
        none.restore(picked: &untouchedPicked, explained: &untouchedExplained, pickOne: false)
        #expect(untouchedPicked == [0] && untouchedExplained == [1], "a row that had nothing gets nothing back")
    }

    @Test func aRefusedStartPutsTheRowBack() {
        var picked: Set<Int> = [0, 2], explained: Set<Int> = [2]
        let taken = CarryOnTaken.take(2, picked: &picked, explained: &explained)
        picked.insert(1)  // ticked meanwhile
        taken.restore(picked: &picked, explained: &explained, pickOne: false)
        #expect(picked == [0, 1, 2] && explained == [2])

        // Pick-one: a row picked meanwhile keeps it.
        var one: Set<Int> = [2], why: Set<Int> = []
        let pickOne = CarryOnTaken.take(2, picked: &one, explained: &why)
        one = [0]
        pickOne.restore(picked: &one, explained: &why, pickOne: true)
        #expect(one == [0])
        var empty: Set<Int> = []
        pickOne.restore(picked: &empty, explained: &why, pickOne: true)
        #expect(empty == [2])
    }

    @Test func aLateStartForAnOldCardNeverWipesANewerOnes() {
        #expect(CarryOnTaken.isLate(7, after: [9]), "card 7's start lands after card 9's")
        #expect(!CarryOnTaken.isLate(9, after: [7]), "the newer card's own")
        #expect(!CarryOnTaken.isLate(9, after: [9, 7]))
        #expect(!CarryOnTaken.isLate(9, after: []))
        #expect(CarryOnTaken.isLate(nil, after: [3]))
    }

    @Test func aNewCardsRowIsntAnOldOnesEvenWithTheSameWords() {
        let old = CommandKey.carryOn(threadId: "t", card: 7, index: 0, text: "Ship it")
        #expect(old != CommandKey.carryOn(threadId: "t", card: 9, index: 0, text: "Ship it"))
        #expect(old != CommandKey.carryOn(threadId: "t", card: 7, index: 0, text: "Ship it now"))
        #expect(old == CommandKey.carryOn(threadId: "t", card: 7, index: 0, text: "Ship it"))
    }

    @Test func theFakeStartsANewThreadPointingBack() async throws {
        let backend = FakeBackend()
        backend.startDelay = .zero
        let commandId = try await backend.carryOn(threadId: "a4", index: 1, text: "Remove the flag helpers too")
        var made: String?
        for try await status in backend.command(commandId) where status?.state == .done {
            made = status?.threadId
            break
        }
        let newId = try #require(made)
        #expect(newId != "a4")
        var first: String?
        for try await page in backend.messages(newId, limit: 10, notes: false) {
            first = page.messages.first { $0.role == .user }?.text
            break
        }
        let text = try #require(first)
        #expect(text.hasPrefix("Remove the flag helpers too\n\n(Carried on from \"Tidy up old feature flags\", thread a4."))
        #expect(text.contains("Why: Nothing calls them now, but they're still exported."))
        // The source keeps its card, with a note under it.
        var source: [PhoneMessage] = []
        for try await page in backend.messages("a4", limit: 50, notes: true) {
            source = page.messages
            break
        }
        #expect(source.last?.role == .note)
        #expect(source.last?.text.hasPrefix("Started a new thread from a follow-up") == true)
    }

    @Test func aNoteUnderTheCardKeepsItsTicks() {
        let at = Date(timeIntervalSince1970: 0)
        let reply = PhoneMessage(seq: 7, role: .assistant, text: "Done.", at: at)
        let note = PhoneMessage(seq: 8, role: .note, text: "Started a new thread from a follow-up: \"Ship it\".", at: at)
        #expect(Turns.doneCardSeq([reply]) == 7)
        #expect(Turns.doneCardSeq([reply, note]) == 7)
        #expect(Turns.doneCardSeq([reply, note, PhoneMessage(seq: 9, role: .user, text: "Go", at: at)]) == 9)
        #expect(Turns.doneCardSeq([]) == nil)
    }

    @Test func theFakeRefusesARowThatIsNoLongerOnTheCard() async throws {
        let backend = FakeBackend()
        await #expect(throws: TransportError.self) {
            _ = try await backend.carryOn(threadId: "a4", index: 1, text: "Something else")
        }
        await #expect(throws: TransportError.self) {
            _ = try await backend.carryOn(threadId: "a4", index: 9, text: "Remove the flag helpers too")
        }
    }

    @Test func askWhatThisMeansJoinsTheMessageAsTheMacSendsIt() {
        // desktop/core/src/composer.rs follow_up_messages.
        #expect(AskAnswer.followUpMessage(["A", "B"], explain: ["C"], extra: "and hurry")
                == "- A\n- B\n\nWhat do you mean by \"C\"? Please explain.\n\nand hurry")
        #expect(AskAnswer.followUpMessage([], explain: ["C"]) == "What do you mean by \"C\"? Please explain.")
        #expect(AskAnswer.followUpMessage([], explain: ["C", "D"])
                == "What do you mean by these? Please explain.\n- C\n- D")
        #expect(AskAnswer.followUpMessage(["A"], explain: []) == "A")
    }
}
