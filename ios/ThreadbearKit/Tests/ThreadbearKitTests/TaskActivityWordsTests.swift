import Foundation
import Testing
@testable import ThreadbearKit

/// The task activity timeline's words, against the cases the Mac and the
/// website run too.
struct TaskActivityWordsTests {
    private static func shared(_ path: String) throws -> [[String: Any]] {
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let file = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: repo.appendingPathComponent(path))) as? [String: Any])
        let cases = try #require(file["cases"] as? [[String: Any]])
        return cases.filter { ($0["differs"] as? [String: Any])?["ios"] == nil }
    }

    private static func item(_ kind: String, _ by: String, _ at: String, _ thread: String?, id: Int) throws -> PhoneTaskActivity {
        var json: [String: Any] = ["id": "e\(id)", "taskId": "t", "kind": kind, "by": by, "createdAt": at, "body": "x"]
        json["threadId"] = thread
        return try JSONDecoder().decode(PhoneTaskActivity.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @Test func changesReadAsTheSharedPhrases() throws {
        let cases = try Self.shared("shared/cases/task-activity-phrases.json")
        #expect(cases.count > 10)
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let body = try #require(c["input"] as? String)
            let want = try #require(c["expect"] as? [[String: String]])
            let got = TaskActivityWords.phrases(body).map { p in
                var out = ["verb": p.verb]
                out["value"] = p.value
                out["tone"] = p.tone?.key
                out["rest"] = p.rest
                return out
            }
            #expect(got == want, "\(name)")
        }
    }

    @Test func entriesNameTheSharedActor() throws {
        let cases = try Self.shared("shared/cases/task-activity-actor.json")
        #expect(cases.count > 5)
        for c in cases {
            let input = try #require(c["input"] as? [String: String])
            let got = TaskActivityWords.actor(by: input["by"] ?? "", provider: input["provider"], model: input["model"])
            #expect(got == c["expect"] as? String, "\(c["name"] ?? "?")")
        }
    }

    @Test func entriesGroupIntoTheSharedTurns() throws {
        let cases = try Self.shared("shared/cases/task-activity-turns.json")
        for c in cases {
            let rows = try #require(c["input"] as? [[Any]])
            let items = try rows.enumerated().map { i, r in
                try Self.item(r[0] as? String ?? "", r[1] as? String ?? "", r[2] as? String ?? "", r[3] as? String, id: i)
            }
            let want = try #require(c["expect"] as? [[Bool]])
            let got = TaskActivityWords.turns(items).map { [$0.change != nil, $0.comment != nil] }
            #expect(got == want, "\(c["name"] ?? "?")")
        }
    }

    @Test func activityReadsTheModelAndThread() throws {
        let page = try JSONDecoder().decode(PhoneActivityPage.self, from: Data(#"{"items":[{"id":"e","taskId":"t","kind":"updated","by":"agent","createdAt":"2026-12-10T00:00:00Z","body":"To do → Done","threadId":"th","provider":"claude","model":"claude-opus-5-5"}]}"#.utf8))
        let e = try #require(page.items.first)
        #expect(e.threadId == "th" && e.provider == "claude" && e.model == "claude-opus-5-5")
    }

    @Test func aChangesMarkIsWhatItTouchedFirst() {
        #expect(TaskActivityWords.changeSymbol(kind: "created", body: "Created X") == "plus")
        #expect(TaskActivityWords.changeSymbol(kind: "updated", body: "To do → Waiting · Linked thread") == nil)
        #expect(TaskActivityWords.changeSymbol(kind: "updated", body: "priority low → high") == "flag")
        #expect(TaskActivityWords.changeSymbol(kind: "updated", body: "due none → 2026-01-05") == "calendar")
        #expect(TaskActivityWords.changeSymbol(kind: "updated", body: "Unlinked thread") == "link")
        #expect(TaskActivityWords.changeSymbol(kind: "updated", body: "Changed tags") == "tag")
        #expect(TaskActivityWords.changeSymbol(kind: "updated", body: "Owner Done → Waiting") == "pencil")
    }
}
