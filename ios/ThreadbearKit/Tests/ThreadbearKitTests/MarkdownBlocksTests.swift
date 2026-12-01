import Foundation
import Testing
@testable import ThreadbearKit

@Suite struct MarkdownBlocksTests {
    @Test func richViewsHaveOneBudgetAcrossQuotesAndLargePlans() {
        for bytes in [10_000, 80_000] {
            let fence = "```html\n<b>x</b>\n```\n\n"
            let text = String(repeating: fence, count: bytes / fence.utf8.count)
            let blocks = MarkdownBlock.parse(text)
            #expect(blocks.filter { if case .rich = $0 { true } else { false } }.count == MarkdownBlock.maxRichBlocks)
            #expect(blocks.filter { if case .code = $0 { true } else { false } }.count > 100)
            let quoted = MarkdownBlock.parse(text.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n"))
            guard case let .quote(inner) = quoted.first else { Issue.record("Missing quote"); continue }
            #expect(inner.filter { if case .rich = $0 { true } else { false } }.count == MarkdownBlock.maxRichBlocks)
        }
    }

    @Test func aPictureOnItsOwnLineOrAmongWords() {
        #expect(MarkdownBlock.parse("![Back screws](/Users/m/guide/back.png)") == [.image(alt: "Back screws", src: "/Users/m/guide/back.png")])
        #expect(MarkdownBlock.parse("Before ![a](<~/a b.png> \"title\") after") == [
            .paragraph("Before"), .image(alt: "a", src: "~/a b.png"), .paragraph("after"),
        ])
    }

    @Test func aPictureInAListGoesUnderItsItem() {
        #expect(MarkdownBlock.parse("""
        - First ![a](/a.png)
        - ![b](/b.png)
        - Third

          ![c](/c.png)
        """) == [
            .listItem(text: "First", marker: "•", depth: 0, task: nil),
            .image(alt: "a", src: "/a.png"),
            .image(alt: "b", src: "/b.png"),
            .listItem(text: "Third", marker: "•", depth: 0, task: nil),
            .image(alt: "c", src: "/c.png"),
        ])
    }

    @Test func aPictureBeingTalkedAboutStaysWords() {
        let inSpan = "Write `![alt](/a.png)` like that"
        #expect(MarkdownBlock.parse(inSpan) == [.paragraph(inSpan)])
        #expect(MarkdownBlock.parse("```\n![alt](/a.png)\n```") == [.code("![alt](/a.png)")])
        #expect(MarkdownBlock.parse("A [link](/a.png) isn't one") == [.paragraph("A [link](/a.png) isn't one")])
    }

    @Test func mermaidAndHTMLFencesAreRichBlocks() {
        #expect(MarkdownBlock.parse("```mermaid\nflowchart TD\n  A --> B\n```") == [.rich(kind: .mermaid, source: "flowchart TD\n  A --> B")])
        #expect(MarkdownBlock.parse("~~~ HTML title=x\n<b>hi</b>\n~~~") == [.rich(kind: .html, source: "<b>hi</b>")])
        #expect(MarkdownBlock.parse("```Mermaid\npie\n```") == [.rich(kind: .mermaid, source: "pie")])
        // Anything else, or a word that only starts the same, stays code.
        #expect(MarkdownBlock.parse("```swift\nlet a = 1\n```") == [.code("let a = 1", language: "swift")])
        #expect(MarkdownBlock.parse("```htmlx\n<b>\n```") == [.code("<b>", language: "htmlx")])
        #expect(MarkdownBlock.parse("```\nmermaid\n```") == [.code("mermaid")])
    }

    @Test func slackEmailAndDraftFencesAreDrafts() {
        // Every line kept, blank ones too: none of it is joined up.
        #expect(MarkdownBlock.parse("Here it is:\n\n```slack\n*Update*\n• one\n• two\n\nThanks\n```\nSend it?") == [
            .paragraph("Here it is:"),
            .draft(DraftBlock(kind: .slack, source: "*Update*\n• one\n• two\n\nThanks")),
            .paragraph("Send it?"),
        ])
        #expect(MarkdownBlock.parse("~~~Email to=x\nHi,\nBye\n~~~") == [.draft(DraftBlock(kind: .email, source: "Hi,\nBye"))])
        #expect(MarkdownBlock.parse("```draft\nhi\n```") == [.draft(DraftBlock(kind: .draft, source: "hi"))])
        // Still streaming in, empty, or only starting the same: code.
        #expect(MarkdownBlock.parse("```slack\n*Update*\n• one") == [.code("*Update*\n• one", language: "slack")])
        #expect(MarkdownBlock.parse("```slack\n\n```") == [.code("", language: "slack")])
        #expect(MarkdownBlock.parse("```slackbot\nhi\n```") == [.code("hi", language: "slackbot")])
    }

    @Test func aDraftNeedsItsOwnClosingFence() {
        // Only a fence on its own closes it, at any indent.
        #expect(MarkdownBlock.parse("```slack\nhello\n> ```") == [.code("hello\n> ```", language: "slack")])
        #expect(MarkdownBlock.parse("```slack\nhello\n   ```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("```slack\nhello\n    ```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("```slack\nhello\n``` x") == [.code("hello\n``` x", language: "slack")])
        // A fence opening on a list item's own line: the block, in the item.
        #expect(MarkdownBlock.parse("- ```slack\n  hello\n  ```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("- Run:\n1. ```sh\n   tb land\n   ```") == [
            .listItem(text: "Run:", marker: "•", depth: 0, task: nil), .code("tb land", language: "sh"),
        ])
        // A different fence character, or a shorter run, doesn't close it.
        #expect(MarkdownBlock.parse("```slack\nhello\n~~~") == [.code("hello\n~~~", language: "slack")])
        #expect(MarkdownBlock.parse("````slack\nhello\n```") == [.code("hello\n```", language: "slack")])
        #expect(MarkdownBlock.parse("````slack\nhello\n````") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("```slack\r\nhi\r\nthere\r\n```\r\n") == [.draft(DraftBlock(kind: .slack, source: "hi\nthere"))])
        #expect(MarkdownBlock.parse("> ```slack\n> hello\n> ```") == [.quote([.draft(DraftBlock(kind: .slack, source: "hello"))])])
        // Too big to be a message: code.
        let big = String(repeating: "a", count: DraftBlock.maxSource + 1)
        #expect(MarkdownBlock.parse("```slack\n\(big)\n```") == [.code(big, language: "slack")])
    }

    // Cross-lab review, round three (6 Nov).
    @Test func backticksAfterABacktickFenceMakeItWords() {
        #expect(MarkdownBlock.parse("- ```literal```\n- next") == [
            .listItem(text: "```literal```", marker: "•", depth: 0, task: nil),
            .listItem(text: "next", marker: "•", depth: 0, task: nil),
        ])
        #expect(MarkdownBlock.parse("```a``` b\nnext") == [.paragraph("```a``` b next")])
        // A tilde fence's info string may have backticks.
        #expect(MarkdownBlock.parse("~~~slack `x`\nhi\n~~~") == [.draft(DraftBlock(kind: .slack, source: "hi"))])
    }

    @Test func aClosingFenceClosesAtAnyIndent() {
        #expect(MarkdownBlock.parse("   ```slack\n   hello\n    ```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("  ```slack\n  hello\n```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("- ```slack\n  hello\n```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("- ```slack\n  hello\n     ```") == [.draft(DraftBlock(kind: .slack, source: "hello"))])
        #expect(MarkdownBlock.parse("- Steps:\n\n  ```slack\n  hello\n  ```") == [
            .listItem(text: "Steps:", marker: "•", depth: 0, task: nil),
            .draft(DraftBlock(kind: .slack, source: "hello")),
        ])
        #expect(MarkdownBlock.parse("- a\n  - b\n\n    ```\n    code\n    ```") == [
            .listItem(text: "a", marker: "•", depth: 0, task: nil),
            .listItem(text: "b", marker: "•", depth: 1, task: nil),
            .code("code"),
        ])
        // Round four: a reply's words after the block stay words, under a
        // nested list or after a heading that ended one.
        #expect(MarkdownBlock.parse("- root\n  - middle\n    - child\n\n    ```swift\n    let x = 1\n    ```\n\nAfter.") == [
            .listItem(text: "root", marker: "•", depth: 0, task: nil),
            .listItem(text: "middle", marker: "•", depth: 1, task: nil),
            .listItem(text: "child", marker: "•", depth: 2, task: nil),
            .code("let x = 1", language: "swift"),
            .paragraph("After."),
        ])
        #expect(MarkdownBlock.parse("- item\n\n# Heading\n\n  ```swift\n  let x = 1\n```\n\nAfter.") == [
            .listItem(text: "item", marker: "•", depth: 0, task: nil),
            .heading(level: 1, text: "Heading"),
            .code("let x = 1", language: "swift"),
            .paragraph("After."),
        ])
    }

    @Test func aFencedItemKeepsTheListsDepths() {
        #expect(MarkdownBlock.parse("- ```sh\n  echo hi\n  ```\n  - child\n- sibling") == [
            .code("echo hi", language: "sh"),
            .listItem(text: "child", marker: "•", depth: 1, task: nil),
            .listItem(text: "sibling", marker: "•", depth: 0, task: nil),
        ])
    }

    @Test func ordinaryListsAndCodeAreAsBefore() {
        #expect(MarkdownBlock.parse("- one\n  - two\n- three") == [
            .listItem(text: "one", marker: "•", depth: 0, task: nil),
            .listItem(text: "two", marker: "•", depth: 1, task: nil),
            .listItem(text: "three", marker: "•", depth: 0, task: nil),
        ])
        #expect(MarkdownBlock.parse("```swift\nlet a = 1\n```\nafter") == [.code("let a = 1", language: "swift"), .paragraph("after")])
        #expect(MarkdownBlock.parse("````\n```\ninner\n```\n````") == [.code("```\ninner\n```")])
        #expect(MarkdownBlock.parse("Use `a` and ``b``") == [.paragraph("Use `a` and ``b``")])
    }

    @Test func aFenceStillStreamingInOrTooBigStaysCode() {
        // The reply so far, its fence not closed yet: drawn once it is.
        #expect(MarkdownBlock.parse("```mermaid\nflowchart TD\n  A -->") == [.code("flowchart TD\n  A -->", language: "mermaid")])
        let big = String(repeating: "a", count: MarkdownBlock.maxRichSource + 1)
        #expect(MarkdownBlock.parse("```html\n\(big)\n```") == [.code(big, language: "html")])
        #expect(MarkdownBlock.parse("```mermaid\n\n```") == [.code("", language: "mermaid")])
    }

    @Test func aRichBlockInAListKeepsItsSource() {
        #expect(MarkdownBlock.parse("- Steps:\n\n  ```mermaid\n  flowchart LR\n    A --> B\n  ```") == [
            .listItem(text: "Steps:", marker: "•", depth: 0, task: nil),
            .rich(kind: .mermaid, source: "flowchart LR\n  A --> B"),
        ])
    }

    @Test func aPictureInAQuoteStaysInTheQuote() {
        #expect(MarkdownBlock.parse("> ![a](/a.png)") == [.quote([.image(alt: "a", src: "/a.png")])])
    }

    @Test func tablesBecomeRowsAndCells() {
        let blocks = MarkdownBlock.parse("""
        Here's the spread:

        | Option | Cost | Notes |
        |:--|:-:|--:|
        | **A** | $5 | fast \\| cheap |
        | B | $9 |
        """)
        #expect(blocks == [
            .paragraph("Here's the spread:"),
            .table(header: ["Option", "Cost", "Notes"], alignments: [.leading, .center, .trailing], rows: [
                ["**A**", "$5", "fast | cheap"],
                ["B", "$9", ""],
            ]),
        ])
    }

    @Test func aPipeInProseIsNotATable() {
        #expect(MarkdownBlock.parse("Use a | b here\nand carry on") == [.paragraph("Use a | b here and carry on")])
    }

    @Test func nestedListsKeepTheirDepth() {
        let blocks = MarkdownBlock.parse("""
        - one
          - one a
            - one a i
        - two
        1. first
        2) second
        + plus
        """)
        #expect(blocks == [
            .listItem(text: "one", marker: "•", depth: 0, task: nil),
            .listItem(text: "one a", marker: "•", depth: 1, task: nil),
            .listItem(text: "one a i", marker: "•", depth: 2, task: nil),
            .listItem(text: "two", marker: "•", depth: 0, task: nil),
            .listItem(text: "first", marker: "1.", depth: 0, task: nil),
            .listItem(text: "second", marker: "2.", depth: 0, task: nil),
            .listItem(text: "plus", marker: "•", depth: 0, task: nil),
        ])
    }

    @Test func aWrappedListItemStaysOneItem() {
        let blocks = MarkdownBlock.parse("""
        - **Tables** show up as raw
          pipes on the phone.
        - Quotes too.

          A second paragraph in it.

        After the list.
        """)
        #expect(blocks == [
            .listItem(text: "**Tables** show up as raw pipes on the phone.", marker: "•", depth: 0, task: nil),
            .listItem(text: "Quotes too.\n\nA second paragraph in it.", marker: "•", depth: 0, task: nil),
            .paragraph("After the list."),
        ])
    }

    @Test func taskListsHaveTheirBoxes() {
        #expect(MarkdownBlock.parse("- [ ] todo\n- [x] done") == [
            .listItem(text: "todo", marker: "•", depth: 0, task: false),
            .listItem(text: "done", marker: "•", depth: 0, task: true),
        ])
    }

    @Test func quotesRulesAndHeadings() {
        let blocks = MarkdownBlock.parse("""
        ## What I found ##
        > It's **broken**
        > - on the phone
        ---
        * * *
        Done
        """)
        #expect(blocks == [
            .heading(level: 2, text: "What I found"),
            .quote([.paragraph("It's **broken**"), .listItem(text: "on the phone", marker: "•", depth: 0, task: nil)]),
            .rule,
            .rule,
            .paragraph("Done"),
        ])
    }

    @Test func codeFencesKeepTheirInsides() {
        let blocks = MarkdownBlock.parse("""
        1. Run it:
           ```sh
           tb land
             --dry-run
           ```
        ~~~
        | not a table |
        |---|
        ~~~
        """)
        #expect(blocks == [
            .listItem(text: "Run it:", marker: "1.", depth: 0, task: nil),
            .code("tb land\n  --dry-run", language: "sh"),
            .code("| not a table |\n|---|"),
        ])
    }

    @Test func paragraphsJoinSoftBreaksAndKeepHardOnes() {
        #expect(MarkdownBlock.parse("one\ntwo  \nthree\\\nfour\n\nnext") == [
            .paragraph("one two\nthree\nfour"),
            .paragraph("next"),
        ])
    }

    @Test func aCodeBlockKeepsItsLanguage() {
        #expect(MarkdownBlock.parse("```sql\nselect 1\n```") == [.code("select 1", language: "sql")])
        // Only the first word of the info string, as written.
        #expect(MarkdownBlock.parse("```TS title=\"a.ts\" {1,3}\nlet a = 1\n```") == [.code("let a = 1", language: "TS")])
        #expect(MarkdownBlock.parse("~~~\tpython\nx = 1\n~~~") == [.code("x = 1", language: "python")])
        #expect(MarkdownBlock.parse("```{.rust}\nfn main() {}\n```") == [.code("fn main() {}", language: "rust")])
        // None, or only spaces: no language.
        #expect(MarkdownBlock.parse("```\nplain\n```") == [.code("plain", language: nil)])
        #expect(MarkdownBlock.parse("```   \nplain\n```") == [.code("plain")])
        // Still streaming in: the language is known from the first line.
        #expect(MarkdownBlock.parse("```go\nfunc") == [.code("func", language: "go")])
    }

    @Test func languageNamesAreTheUsualOnes() {
        let names: [String: String] = [
            "ts": "TypeScript", "typescript": "TypeScript", "tsx": "TSX", "js": "JavaScript",
            "javascript": "JavaScript", "jsx": "JSX", "sql": "SQL", "bash": "Bash", "sh": "Shell",
            "shell": "Shell", "zsh": "Zsh", "json": "JSON", "yaml": "YAML", "yml": "YAML",
            "toml": "TOML", "rust": "Rust", "rs": "Rust", "swift": "Swift", "kotlin": "Kotlin",
            "kt": "Kotlin", "python": "Python", "py": "Python", "go": "Go", "html": "HTML",
            "css": "CSS", "md": "Markdown", "markdown": "Markdown", "diff": "Diff",
        ]
        for (word, name) in names {
            #expect(MarkdownBlock.languageName(word) == name)
        }
        // In any case; anything else as written.
        #expect(MarkdownBlock.languageName("SQL") == "SQL")
        #expect(MarkdownBlock.languageName("Ts") == "TypeScript")
        #expect(MarkdownBlock.languageName("elixir") == "elixir")
        #expect(MarkdownBlock.languageName("GraphQL") == "GraphQL")
    }

    @Test func anUnclosedFenceWhileStreamingIsStillCode() {
        #expect(MarkdownBlock.parse("Look:\n```\nlet a = 1") == [.paragraph("Look:"), .code("let a = 1")])
    }
}

@Suite struct ThreadPicturesTests {
    private let at = Date(timeIntervalSince1970: 0)
    private func reply(_ seq: Int) -> ThreadItem { .message(PhoneMessage(seq: seq, role: .assistant, text: "", at: at)) }

    @Test func aMessagesOwnPictureComesFirst() {
        let old = MessageImage(seq: 5, src: "/a.png", url: "https://x/old")
        let new = MessageImage(seq: 9, src: "/a.png", url: "https://x/new")
        let pictures = ThreadPictures([old, new, MessageImage(seq: 9, src: "/b.png", url: "https://x/b")])
        #expect(pictures.image(src: "/a.png", seq: 5) == old)
        #expect(pictures.image(src: "/a.png", seq: 9) == new)
        #expect(pictures.image(src: "/a.png", seq: 7) == old)
        #expect(pictures.image(src: "/a.png", seq: 1) == new)
        #expect(pictures.image(src: "/a.png", seq: nil) == new)
        #expect(pictures.image(src: "/missing.png", seq: 9) == nil)
    }

    // Daybreak findings 129 and 133: a web address written as a picture is a
    // link to open, never a picture the app fetches. Only the thread's own
    // stored pictures (image(src:seq:)) are drawn.
    @Test func aWebPictureIsOnlyALink() {
        #expect(ThreadPictures.webLink("https://x.io/a.png")?.host() == "x.io")
        #expect(ThreadPictures.webLink("http://192.168.1.1/admin?x=1")?.host() == "192.168.1.1")
        #expect(ThreadPictures.webLink("/Users/m/a.png") == nil)
        #expect(ThreadPictures.webLink("file:///etc/passwd") == nil)
        #expect(ThreadPictures.webLink("https://") == nil)
        let pictures = ThreadPictures([MessageImage(seq: 3, src: "/a.png", url: "https://store/a")])
        #expect(pictures.image(src: "https://127.0.0.1/a.png", seq: 3) == nil)
        #expect(pictures.image(src: "https://attacker.example/a.png", seq: 3) == nil)
    }

    // Daybreak finding 130: one reply can't ask for hundreds of downloads.
    @Test func aMessageDrawsTenPicturesAtMost() {
        let text = (1...300).map { "![p\($0)](https://x\($0).example/a.png)" }.joined(separator: "\n\n")
        let blocks = MarkdownBlock.parse(text)
        let images = blocks.filter { if case .image = $0 { true } else { false } }
        #expect(images.count == MarkdownBlock.maxPictures)
        #expect(blocks[MarkdownBlock.maxPictures] == .paragraph("[p11]"))
        #expect(blocks.count == 300)
    }

    @Test func picturesInQuotesCountTowardTheSameTen() {
        let text = (1...8).map { "![a\($0)](/a\($0).png)" }.joined(separator: "\n\n") + "\n\n> ![q1](/q1.png)\n>\n> ![q2](/q2.png)\n>\n> ![q3](/q3.png)\n\n![](/last.png)"
        let blocks = MarkdownBlock.parse(text)
        #expect(blocks[8] == .quote([.image(alt: "q1", src: "/q1.png"), .image(alt: "q2", src: "/q2.png"), .paragraph("[q3]")]))
        #expect(blocks[9] == .paragraph("[picture]"))
    }

    @Test func aPinGoesUnderTheNextReplyOnShow() {
        let first = MessageImage(seq: 3, pinned: true, url: "https://x/first")
        let second = MessageImage(seq: 8, pinned: true, url: "https://x/second")
        let notYet = MessageImage(seq: 20, pinned: true, url: "https://x/late")
        // A shared thread's tool picture is neither, and doesn't show.
        let tool = MessageImage(seq: 4, url: "https://x/tool")
        let items: [ThreadItem] = [
            .message(PhoneMessage(seq: 1, role: .user, text: "", at: at)),
            .tools([PhoneMessage(seq: 3, role: .tool, text: "", at: at)]),
            reply(5),
            .tools([PhoneMessage(seq: 8, role: .tool, text: "", at: at)]),
            reply(10),
        ]
        let placed = ThreadPictures([first, tool, second, notYet]).pinned(in: items)
        #expect(placed.under == [5: [first], 10: [second]])
        #expect(placed.trailing == [notYet])
    }

    // Daybreak finding 130, by pins and pasted photos rather than Markdown: a
    // runner key can attach hundreds of stored pictures to one message.
    @Test func oneMessageShowsTenPinnedOrPastedPicturesAtMost() {
        let pins = (0..<300).map { MessageImage(seq: 1, pinned: true, url: "https://store/pin-\($0)") }
        let late = (0..<300).map { MessageImage(seq: 9, pinned: true, url: "https://store/late-\($0)") }
        let pasted = (1...300).map { MessageImage(seq: 2, src: "picture:\($0)", url: "https://store/p-\($0)") }
        let pictures = ThreadPictures(pins + late + pasted)
        let placed = pictures.pinned(in: [reply(1)])
        #expect(placed.under[1]?.count == MarkdownBlock.maxPictures)
        #expect(placed.under[1]?.first?.url == "https://store/pin-0")
        #expect(placed.trailing.count == MarkdownBlock.maxPictures)
        #expect(pictures.pasted(seq: 2).map(\.url) == (1...MarkdownBlock.maxPictures).map { "https://store/p-\($0)" })
    }

    @Test func aPageFromAnOlderBackendHasNoPictures() throws {
        let json = #"{"messages":[],"hasMore":false}"#
        #expect(try JSONDecoder().decode(MessagePage.self, from: Data(json.utf8)).images == [])
        let with = #"{"messages":[],"hasMore":false,"images":[{"seq":4,"src":"/a.png","url":"https://x/a","width":400,"height":300,"somethingNew":1}]}"#
        let image = try JSONDecoder().decode(MessagePage.self, from: Data(with.utf8)).images.first
        #expect(image == MessageImage(seq: 4, src: "/a.png", url: "https://x/a", width: 400, height: 300))
    }
}
