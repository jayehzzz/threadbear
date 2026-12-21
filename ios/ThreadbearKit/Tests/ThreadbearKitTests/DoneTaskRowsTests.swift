// The done card's Tasks strip on the iPhone, in the Mac's words
// (docs/protocol/task-workspace.md, "On the phone and the website").
import Foundation
import Testing
@testable import ThreadbearKit

private let strip = PhoneDoneTasks(closes: [.init(taskId: "t1", number: 5, title: "Relay keys", on: true)])

@Test func closesReadAsOnTheMac() {
    let rows = DoneTaskRows(strip: strip)
    #expect(rows.closes.map(\.words) == ["Close #5 Relay keys"])
    #expect(rows.closes.map(\.state) == ["When you archive"])
    #expect(DoneTaskRows(strip: nil).isEmpty)
}

@Test func aTickOnItsWayShowsAtOnce() {
    let unticking = DoneTaskRows(strip: strip, pending: DoneTaskTick(.close(taskId: "t1"), on: false))
    #expect(unticking.closes.first?.on == false)
    #expect(unticking.closes.first?.state == "Stays open")
    // Its value round-trips, so the command store can carry it.
    let tick = DoneTaskTick(.close(taskId: "t_1"), on: false)
    #expect(DoneTaskTick(value: tick.value) == tick)
    // An older build's offer tick ("1o<row>") isn't one any more.
    #expect(DoneTaskTick(value: "1oTrack: X") == nil)
}

@Test func aStripDecodesLenientlyAndReadsPastAnOlderRunnersOffers() throws {
    let json = #"{"closes":[{"taskId":"t1","number":5,"title":"Relay keys","on":false},{"bad":1}],"offers":[{"text":"Track: X","number":3},{"text":"Track: Y"}]}"#
    let decoded = try JSONDecoder().decode(PhoneDoneTasks.self, from: Data(json.utf8))
    #expect(decoded.closes == [.init(taskId: "t1", number: 5, title: "Relay keys", on: false)])
}
