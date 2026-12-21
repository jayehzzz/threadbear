import Foundation
import Testing
@testable import ThreadbearKit

/// A running council's stage bar, read from the thread row (Mike, 20 Dec 2026).
@Suite struct CouncilBarTests {
    let json = #"{"stage":"measuring","startedAt":"2026-12-20T10:00:00.000Z","canFinish":true,"models":[{"name":"Grok","status":"Grok running Evidence 1","active":true},{"name":"Codex","status":"Codex dropped out","out":true},{"name":7}],"later":1}"#

    @Test func readsLenientlyAndLightsTheStage() throws {
        let bar = try JSONDecoder().decode(PhoneCouncil.self, from: Data(json.utf8))
        #expect(bar.marks == [.done, .now, .ahead, .ahead])
        #expect(bar.canFinish && !bar.finishing)
        #expect(bar.models.map(\.status) == ["Grok running Evidence 1", "Codex dropped out", ""])
        #expect(bar.models[0].active && bar.models[1].out)
        #expect(PhoneCouncil(stage: "answer", startedAt: "").marks == [.ahead, .ahead, .ahead, .ahead])
        #expect(PhoneCouncil(stage: "attacks", startedAt: "", round: 3).label(2) == "Attacks (round 3)")
    }

    @Test func minutesSoFarAndPresses() throws {
        let bar = try JSONDecoder().decode(PhoneCouncil.self, from: Data(json.utf8))
        let start = try #require(ISODate.parse(bar.startedAt))
        #expect(bar.soFar(now: start.addingTimeInterval(5)) == "1 min so far")
        #expect(bar.soFar(now: start.addingTimeInterval(16 * 60)) == "16 min so far")
        #expect(bar.soFar(now: start.addingTimeInterval(75 * 60)) == "1 h 15 min so far")
        #expect(bar.pendingWords(.stop) == "Stopping…")
        #expect(bar.pendingWords(nil) == nil)
        #expect(!PhoneCouncil.taken(.finish, by: bar))
        var finishing = bar
        finishing.finishing = true
        #expect(PhoneCouncil.taken(.finish, by: finishing))
        #expect(PhoneCouncil.taken(.stop, by: nil))
        #expect(PhoneCouncil.Press.finish.command == "/council finish")
    }
}
