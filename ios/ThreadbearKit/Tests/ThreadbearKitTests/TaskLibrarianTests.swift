import Foundation
import Testing
@testable import ThreadbearKit

/// The librarian's box on a task: the Mac's rules (desktop/core/src/
/// task_librarian.rs has the same tests), and asking through Convex.
struct TaskLibrarianTests {
    /// #expect can't call what changes a value, so the talk is held in this.
    private final class Talk {
        private(set) var value = LibrarianTalk()
        var turns: [LibrarianTalk.Turn] { value.turns }
        @discardableResult func ask(_ text: String) -> LibrarianTalk.Question? { value.ask(text) }
        @discardableResult func land(_ reply: LibrarianReply) -> Bool { value.land(reply) }
        @discardableResult func leave() -> Bool { value.leave() }
        func press(_ at: Int) -> JSONValue? { value.press(at) }
        func undo() -> JSONValue? { value.undo() }
        func settle(_ result: Result<LibrarianReply, LibrarianProblem>) { value.settle(result) }
    }

    private func asked(_ text: String) -> Talk {
        let talk = Talk()
        #expect(talk.ask(text) != nil)
        return talk
    }

    private func offered() -> Talk {
        let talk = asked("isn't this a duplicate?")
        talk.land(LibrarianReply(say: "Yes.", offers: [LibrarianOffer(label: "Merge #31 into this", done: "Merged.", changes: [1])]))
        return talk
    }

    @Test func aChangeIsSaidAndCanBePutBackOnce() {
        let talk = asked("  move it to Friday ")
        #expect(talk.turns[0].asked == "move it to Friday")
        #expect(talk.value.isBusy)
        #expect(talk.ask("and this") == nil, "one at a time")
        #expect(talk.land(LibrarianReply(say: "Moved.", undo: ["back"])))
        #expect(talk.undo() == ["back"])
        #expect(talk.undo() == nil, "already going")
        talk.settle(.success(LibrarianReply(undo: ["again"])))
        #expect(talk.turns[0].said == "Moved.\nPut back as it was.")
        #expect(talk.turns[0].step == .said)
        #expect(talk.undo() == nil)
    }

    @Test func aButtonDoesItsChangeOrCanBePressedAgain() {
        let talk = offered()
        #expect(talk.press(4) == nil)
        #expect(talk.press(0) == [1])
        #expect(talk.press(0) == nil, "not twice")
        talk.settle(.failure(LibrarianProblem("It changed meanwhile.")))
        #expect(talk.turns[0].problem == "It changed meanwhile.")
        #expect(talk.press(0) == [1])
        talk.settle(.success(LibrarianReply(undo: ["back"])))
        #expect(talk.turns[0].said == "Yes.\nMerged.")
        #expect(talk.turns[0].problem == nil)
        #expect(talk.undo() == ["back"])
        talk.settle(.failure(LibrarianProblem("Not now.")))
        #expect(talk.undo() == ["back"], "an Undo that didn't work can be pressed again")
    }

    @Test func turningTheButtonsDownOrAskingOnLeavesNothingToPress() {
        var talk = offered()
        #expect(talk.leave())
        #expect(!talk.leave())
        #expect(talk.press(0) == nil)
        talk = offered()
        #expect(talk.ask("which came first?")?.turns == [.init(asked: "isn't this a duplicate?", said: "Yes.")])
        #expect(talk.turns[0].step == .said)
    }

    @Test func anUnansweredQuestionSaysWhyAndIsNotSentAgainAsATurn() {
        let talk = asked("hello?")
        talk.land(LibrarianReply(reason: "No room."))
        #expect(talk.turns[0].problem == "No room.")
        #expect(!talk.land(LibrarianReply()), "nothing is out")
        #expect(talk.ask("again")?.turns == [])
        talk.land(LibrarianReply())
        #expect(talk.turns[1].problem != nil, "never a blank answer")
    }

    /// phone:askTask refuses what's over its limits rather than cutting it.
    @Test func whatIsSentStaysWithinTheLimits() throws {
        let talk = Talk()
        #expect(talk.ask("   ") == nil)
        for n in 1...8 {
            #expect(talk.ask("q\(n)") != nil)
            talk.land(LibrarianReply(say: String(repeating: "🐻", count: 1001)))
        }
        let question = try #require(talk.ask(String(repeating: "x", count: 1200)))
        #expect(question.text.utf16.count == 1000)
        #expect(question.turns.map(\.asked) == ["q3", "q4", "q5", "q6", "q7", "q8"])
        #expect(question.turns.allSatisfy { $0.said == String(repeating: "🐻", count: 1000) })
    }

    @Test func itClosesItselfOnlyOnceItIsFinishedWith() {
        let quiet = LibrarianTalk.quiet
        func closes(_ talk: Talk, typed: Bool = false, inFront: Bool = true, _ quiet: TimeInterval) -> Bool {
            talk.value.closesItself(typed: typed, inFront: inFront, quietFor: quiet)
        }
        let empty = Talk()
        #expect(closes(empty, quiet))
        #expect(!closes(empty, quiet / 2))
        #expect(!closes(empty, typed: true, quiet))
        #expect(!closes(empty, inFront: false, quiet))
        #expect(!closes(asked("hm"), quiet))
        let talk = offered()
        #expect(!closes(talk, quiet), "to press")
        talk.leave()
        #expect(closes(talk, quiet))
    }

    @Test func anAnswerNamesTasksAmongItsWords() {
        #expect(LibrarianTalk.pieces(#"Yes, [#31 Fix \[beta\]](task:t_ab12cd34ef) is it."#) == [
            .words("Yes, "), .task(id: "t_ab12cd34ef", title: "#31 Fix [beta]"), .words(" is it."),
        ])
        #expect(LibrarianTalk.pieces("[docs](https://example.com)\nno task") == [.words("[docs](https://example.com)\nno task")])
    }

    @Test func aCommandsResultDecodesAsTheReply() throws {
        func status(_ json: String) throws -> CommandStatus { try JSONDecoder().decode(CommandStatus.self, from: Data(json.utf8)) }
        let asked = try status(#"{"state":"done","result":{"say":"Yes.","offers":[{"label":"Merge","done":"Merged.","changes":[{"taskId":"t_1","set":{"due":null,"tags":["a"]},"was":{"due":"2026-12-30","tags":[]}}]}]}}"#)
        let changes = try #require(asked.librarian?.offers.first?.changes)
        #expect(changes == [["taskId": "t_1", "set": ["due": nil, "tags": ["a"]], "was": ["due": "2026-12-30", "tags": []]]], "sent back as it came")
        #expect(try status(#"{"state":"done","result":{"undo":[{"taskId":"t_1"}]}}"#).librarian == LibrarianReply(undo: [["taskId": "t_1"]]))
        #expect(try status(#"{"state":"done","result":[{"name":"compact","source":"cli"}]}"#).librarian == nil)
    }

    @Test func onlyAMacThatAnswersAndIsOnlineIsAsked() {
        let now = Date.now
        var mac = PhoneRunner(runnerId: "m", name: "Mac", lastSeenAt: now)
        func reach(_ api: Int = 177) -> LibrarianReach { LibrarianReach.check(mac, apiVersion: api, now: now) }
        #expect(reach() == .old("Mac"))
        mac.askTask = true
        #expect(reach() == .yes)
        #expect(reach(176) == .old("Mac"))
        mac.draining = true
        #expect(reach() == .offline("Mac"))
        mac.draining = nil
        mac.lastSeenAt = now.addingTimeInterval(-600)
        #expect(reach() == .offline("Mac"))
        #expect(LibrarianReach.check(nil, apiVersion: 177, now: now) != .yes)
    }

    private static let question = LibrarianTalk.Question(text: "is it a duplicate?", turns: [])

    @Test func aQuestionAndItsButtonComeBackAnswered() async throws {
        let fake = FakeBackend(turnDelay: .zero, tasks: true)
        let asked = try await LibrarianCall(fake).send { try await $0.askTask(runnerId: "m", taskId: "t_work3", question: Self.question) }.get()
        let offer = try #require(asked.offers.first)
        let pressed = try await LibrarianCall(fake).send { try await $0.applyTaskChanges(runnerId: "m", changes: offer.changes, undo: false) }.get()
        #expect(pressed.undo != nil)
    }

    @Test func oneTheMacNeverStartsIsTakenBack() async throws {
        let fake = FakeBackend(turnDelay: .zero, tasks: true)
        fake.holdsCommands = true
        var call = LibrarianCall(fake)
        call.startWait = .milliseconds(30)
        let id = Ids()
        let answer = await call.send { backend in
            let made = try await backend.askTask(runnerId: "m", taskId: "t_work3", question: Self.question)
            await id.keep(made)
            return made
        }
        guard case let .failure(problem) = answer else { Issue.record("answered"); return }
        #expect(problem.why.contains("nothing was changed"))
        let again = try await fake.cancel(#require(await id.made))
        #expect(!again, "it was taken back already")
    }

    /// One already started can't be taken back, so its late answer still lands.
    @Test func oneTheMacHasStartedIsWaitedFor() async throws {
        let fake = FakeBackend(turnDelay: .zero, tasks: true)
        fake.changeDelay = .milliseconds(300)
        var call = LibrarianCall(fake)
        call.startWait = .milliseconds(30)
        let answer = await call.send { backend in
            let made = try await backend.askTask(runnerId: "m", taskId: "t_work3", question: Self.question)
            fake.startAsk(made)
            return made
        }
        #expect(try answer.get().offers.count == 1)
        call.answerWait = .milliseconds(30)
        call.lastLook = .milliseconds(30)
        fake.changeDelay = .seconds(20)
        let late = await call.send { backend in
            let made = try await backend.askTask(runnerId: "m", taskId: "t_work3", question: Self.question)
            fake.startAsk(made)
            return made
        }
        guard case let .failure(problem) = late else { Issue.record("answered"); return }
        #expect(!problem.why.contains("nothing was changed"), "it may have been")
    }

    private actor Ids {
        var made: String?
        func keep(_ id: String) { made = id }
    }
}
