import Foundation
import Testing
@testable import ThreadbearKit

struct SavedTaskViewsTests {
    struct Shows: Decodable, Equatable {
        var showsClosed: Bool
        var showsAgentAdded: Bool
    }

    struct Case: Decodable {
        var name: String
        var view: SavedTaskView
        var task: PhoneTask?
        var status: String?
        var now: String?
        var expect: JSONValue
    }

    struct Cases: Decodable {
        var cases: [Case]
    }

    static func status(_ word: String) -> TaskStatus? {
        TaskStatus.allCases.first { ViewClause.word($0) == word }
    }

    /// "2026-12-16T12:00:00+08:00" as the moment and the offset it was in.
    static func clock(_ now: String) -> (Date, TimeZone)? {
        guard let date = ISODate.parse(now) else { return nil }
        let tail = Array(now.utf8.suffix(6))
        guard tail.count == 6, tail[0] == UInt8(ascii: "+") || tail[0] == UInt8(ascii: "-"),
              let h = Int(String(decoding: tail[1..<3], as: UTF8.self)), let m = Int(String(decoding: tail[4..<6], as: UTF8.self)) else {
            return (date, TimeZone(secondsFromGMT: 0)!)
        }
        let seconds = (tail[0] == UInt8(ascii: "-") ? -1 : 1) * (h * 3600 + m * 60)
        return (date, TimeZone(secondsFromGMT: seconds)!)
    }

    /// The cases the Mac's task_views.rs is held to, and the website's copy runs.
    @Test func theSharedCases() throws {
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let url = repo.appendingPathComponent("shared/cases/task-views.json")
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url)).cases
        #expect(cases.count >= 200)
        for c in cases {
            if let task = c.task {
                let status = try #require(c.status.flatMap(Self.status), "\(c.name): status")
                let (now, zone) = try #require(c.now.flatMap(Self.clock), "\(c.name): now")
                #expect(c.view.matches(task, status: status, now: now, timeZone: zone) == c.expect.bool, "\(c.name)")
            } else {
                let want = Shows(showsClosed: c.expect["showsClosed"]?.bool ?? false, showsAgentAdded: c.expect["showsAgentAdded"]?.bool ?? false)
                #expect(Shows(showsClosed: c.view.showsClosed, showsAgentAdded: c.view.showsAgentAdded) == want, "\(c.name)")
            }
        }
    }

    @Test func aListDropsOnlyTheViewsItCannotReadAndKeepsWhatItDoesNotKnow() throws {
        let text = """
        [
          { "id": "v_aaaaaa", "name": "A", "filter": { "all": [] } },
          { "name": 4 },
          { "id": "v_bbbbbb", "name": "B", "prompt": 7 },
          { "id": "v_cccccc", "name": "C", "filter": { "all": "x" } },
          { "id": "v_dddddd", "name": "D", "prompt": null, "color": "red", "layout": "board", "sort": "random", "group": "status",
            "filter": { "all": [
              { "field": "estimate", "op": "is", "values": ["small"] },
              { "any": [{ "field": "priority", "op": "is", "values": ["high"], "weight": 2 }] }
            ], "mode": "x" } },
          { "id": "v_eeeeee", "name": "E" }
        ]
        """
        let views = SavedTaskView.listViews(try JSONValue.decode(Data(text.utf8)))
        #expect(views.map(\.id) == ["v_aaaaaa", "v_dddddd", "v_eeeeee"])
        let d = views[1]
        #expect(d.group == .status)
        #expect(d.sort == nil, "an unknown sort is left out, as on the Mac")
        #expect(d.extra["layout"] == "board")

        // Saved and read back, nothing it doesn't know is lost.
        let written = try JSONValue.decode(JSONEncoder().encode(d))
        let want: JSONValue = [
            "id": "v_dddddd", "name": "D", "color": "red", "layout": "board", "group": "status",
            "filter": [
                "all": [
                    ["field": "estimate", "op": "is", "values": ["small"]],
                    ["any": [["field": "priority", "op": "is", "values": ["high"], "weight": 2]]],
                ],
                "mode": "x",
            ],
        ]
        #expect(written == want)
        #expect(try JSONDecoder().decode(SavedTaskView.self, from: JSONEncoder().encode(d)) == d)
        #expect(views[2].filter.isEmpty)
    }

    @Test func anOrFilterIsKeptAsItCameWithNoAllAddedAndAnOlderWritersAllBesideIt() throws {
        let text = """
        [
          { "id": "v_aaaaaa", "name": "A", "filter": { "any": [
            { "field": "tag", "op": "is", "values": ["weekday"] },
            { "all": [{ "field": "priority", "op": "is", "values": ["urgent"] }, { "field": "list", "op": "is", "values": ["Up next"] }] }
          ] } },
          { "id": "v_bbbbbb", "name": "B", "filter": { "all": [], "any": [{ "field": "tag", "op": "is", "values": ["weekday"] }] } },
          { "id": "v_cccccc", "name": "C", "filter": { "all": "x", "any": [{ "field": "status", "op": "is", "values": ["done"] }] } },
          { "id": "v_dddddd", "name": "D", "filter": { "all": "x", "any": [] } }
        ]
        """
        let raw = try JSONValue.decode(Data(text.utf8))
        let views = SavedTaskView.listViews(raw)
        #expect(views.map(\.id) == ["v_aaaaaa", "v_bbbbbb", "v_cccccc"], "a non-empty any is the filter whatever all holds")
        guard case let .array(items) = raw else { Issue.record("not a list"); return }
        for (view, json) in zip(views, items) {
            #expect(try JSONValue.decode(JSONEncoder().encode(view)) == json, "\(view.id) reads back as it came")
        }
        #expect(views[2].showsClosed, "the or filter, not the all beside it, is what it asks for")
    }

    @Test func aTaskReadsItsKind() throws {
        let row = #"{"id":"t","number":1,"projectId":"p","type":"task","title":"T","state":"todo","threadIds":[],"order":1,"rev":1,"kind":"bug"}"#
        #expect(try JSONDecoder().decode(PhoneTask.self, from: Data(row.utf8)).kind == "bug")
    }
}
