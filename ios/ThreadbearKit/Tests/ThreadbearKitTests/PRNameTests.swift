import Foundation
import Testing
@testable import ThreadbearKit

/// Pull requests' pills in a reply.
struct PRNameTests {
    /// The cases the desktop app and the website run too.
    @Test func linksMatchTheSharedCases() throws {
        // ios/ThreadbearKit/Tests/ThreadbearKitTests/ -> the repo.
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: repo.appendingPathComponent("shared/cases/pr-names.json"))
        let file = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let cases = try #require(file["cases"] as? [[String: Any]]).filter { ($0["differs"] as? [String: Any])?["ios"] == nil }
        #expect(cases.count > 20)
        for c in cases {
            let input = try #require(c["input"] as? [String: String])
            let name = PRRef(input["url"] ?? "").flatMap { PRName(words: input["words"] ?? "", pr: $0, title: input["title"]) }
            let got = name.map { n in ["label": n.label].merging(n.words.map { ["words": $0] } ?? [:]) { a, _ in a } }
            #expect(got == c["expect"] as? [String: String], "\(c["name"] as? String ?? "?")")
        }
    }

    @Test func aLineSplitsIntoItsWordsAndItsPills() throws {
        let pull = "https://github.com/acme/app/pull"
        let text = try AttributedString(markdown: "**Clashes with [#72](\(pull)/72/files)**, was [fixed in this one](\(pull)/74).")
        let pieces = PRPiece.pieces(text)
        #expect(pieces.count == 3)
        #expect(pieces[1] == .pill(try #require(PRRef("\(pull)/72")), link: try #require(URL(string: "\(pull)/72/files")), written: "#72"))
        guard case let .words(rest) = pieces[2] else { Issue.record("not words"); return }
        #expect(String(rest.characters) == ", was fixed in this one.")
        #expect(rest.runs[\.link].contains { $0.0 != nil }, "a link in a sentence is still one")
    }

    @Test func aCommandsResultDecodesAsPRs() throws {
        let json = #"{"state":"done","result":[{"url":"https://github.com/acme/app/pull/72","state":"open","title":"Faster search"},{"url":"https://github.com/acme/app/pull/73","state":"draft"}]}"#
        let status = try JSONDecoder().decode(CommandStatus.self, from: Data(json.utf8))
        #expect(status.prs?.map(\.state) == [.open, .draft])
        #expect(status.prs?.first?.title == "Faster search")
        #expect(status.commands == nil)
        let slash = try JSONDecoder().decode(CommandStatus.self, from: Data(#"{"state":"done","result":[{"name":"compact","source":"cli"}]}"#.utf8))
        #expect(slash.prs == nil)
    }
}
