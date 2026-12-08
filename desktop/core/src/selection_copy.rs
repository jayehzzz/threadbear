// What selected words in a reply become when they leave it: the HTML a copy
// puts beside the plain text (the Swift app's SelectionHTML), and the quote
// the selection bar's Quote puts in the composer (`quoteInComposer`).
//
// Why HTML: the plain text loses a reply's links, and Slack, Chrome and most
// web apps only read links and formatting from HTML, so a pasted reply's
// "Fireside Chat shorts" arrived as bare words. Only links that mean
// something off this computer are kept (a file path or one of Threadbear's
// own links pasted into Slack would be dead), and no colours or fonts, so
// the dark theme's white text never pastes into a white document.
//
// The GPUI app hands this the selection as the kit gives it in Markdown (its
// `SelectionFormat::Source`), which keeps the links, bold, italic and code
// the plain text loses.
use markdown::mdast::Node;

/// The tags a piece of the selection is wrapped in, outermost first, as
/// SelectionHTML has them: a link, then code, or bold and italic.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Tags {
    link: Option<String>,
    code: bool,
    bold: bool,
    italic: bool,
}

impl Tags {
    fn open_close(&self) -> (String, String) {
        let mut open = String::new();
        let mut close: Vec<&str> = Vec::new();
        if let Some(url) = &self.link {
            open.push_str(&format!("<a href=\"{}\">", escape(url)));
            close.push("</a>");
        }
        if self.code {
            open.push_str("<code>");
            close.push("</code>");
        } else {
            if self.bold {
                open.push_str("<b>");
                close.push("</b>");
            }
            if self.italic {
                open.push_str("<i>");
                close.push("</i>");
            }
        }
        close.reverse();
        (open, close.concat())
    }
}

/// The selection as an HTML fragment for the clipboard, from its Markdown.
pub fn selection_html(markdown_source: &str) -> String {
    let mut parts: Vec<HtmlPart> = Vec::new();
    if let Ok(tree) = markdown::to_mdast(markdown_source, &markdown::ParseOptions::gfm()) {
        collect_blocks(&tree, &mut parts);
    }
    let body = join_html_parts(&parts);
    format!("<meta charset=\"utf-8\">{body}")
}

/// The selection as plain text for the clipboard, keeping bullet/number markers
/// and blank lines between blocks that the rendered text drops.
pub fn selection_plain(markdown_source: &str) -> String {
    let mut blocks: Vec<String> = Vec::new();
    if let Ok(tree) = markdown::to_mdast(markdown_source, &markdown::ParseOptions::gfm()) {
        collect_plain_blocks(&tree, 0, &mut blocks);
    }
    blocks.join("\n\n")
}

enum HtmlPart {
    /// Inline prose (paragraph, heading, code block, table): separated from a
    /// neighbouring inline block by a blank line (`<br><br>`).
    Inline(String),
    /// A block element (`<ul>`, `<ol>`), which brings its own line breaks.
    Block(String),
}

fn join_html_parts(parts: &[HtmlPart]) -> String {
    let mut out = String::new();
    for (index, part) in parts.iter().enumerate() {
        let text = match part {
            HtmlPart::Inline(s) | HtmlPart::Block(s) => s,
        };
        out.push_str(text);
        if index + 1 < parts.len()
            && matches!(part, HtmlPart::Inline(_))
            && matches!(parts[index + 1], HtmlPart::Inline(_))
        {
            out.push_str("<br><br>");
        }
    }
    out
}

fn render_spans(spans: &[(Tags, String)]) -> String {
    spans
        .iter()
        .map(|(tags, text)| {
            let (open, close) = tags.open_close();
            // Each line wraps on its own, so a tag never spans a <br>.
            text.split('\n')
                .map(|line| {
                    if line.is_empty() {
                        String::new()
                    } else {
                        format!("{open}{}{close}", escape(line))
                    }
                })
                .collect::<Vec<_>>()
                .join("<br>")
        })
        .collect()
}

fn inline_html(node: &Node, tags: &Tags) -> String {
    let mut spans = Vec::new();
    let mut out = Spans { spans: &mut spans };
    walk_inline(node, tags, &mut out);
    render_spans(&spans)
}

fn collect_blocks(node: &Node, out: &mut Vec<HtmlPart>) {
    match node {
        Node::Root(_) | Node::Blockquote(_) => {
            for child in node.children().into_iter().flatten() {
                collect_blocks(child, out);
            }
        }
        Node::Heading(_) => {
            let html = inline_html(
                node,
                &Tags {
                    bold: true,
                    ..Tags::default()
                },
            );
            if !html.is_empty() {
                out.push(HtmlPart::Inline(html));
            }
        }
        Node::Paragraph(_) => {
            let html = inline_html(node, &Tags::default());
            if !html.is_empty() {
                out.push(HtmlPart::Inline(html));
            }
        }
        Node::Code(code) => {
            let mut spans = Vec::new();
            let mut s = Spans { spans: &mut spans };
            s.push(
                &Tags {
                    code: true,
                    ..Tags::default()
                },
                &code.value,
            );
            let html = render_spans(&spans);
            if !html.is_empty() {
                out.push(HtmlPart::Inline(html));
            }
        }
        Node::Math(math) => {
            if !math.value.is_empty() {
                out.push(HtmlPart::Inline(escape(&math.value).replace('\n', "<br>")));
            }
        }
        Node::Html(html) => {
            if !html.value.is_empty() {
                out.push(HtmlPart::Inline(escape(&html.value).replace('\n', "<br>")));
            }
        }
        Node::List(list) => {
            let mut items = String::new();
            for item in &list.children {
                let checked = match item {
                    Node::ListItem(li) => li.checked,
                    _ => None,
                };
                let mut item_parts: Vec<HtmlPart> = Vec::new();
                for child in item.children().into_iter().flatten() {
                    collect_blocks(child, &mut item_parts);
                }
                let mut inner = join_html_parts(&item_parts);
                match checked {
                    Some(true) => inner.insert_str(0, "[x] "),
                    Some(false) => inner.insert_str(0, "[ ] "),
                    None => {}
                }
                items.push_str(&format!("<li>{inner}</li>"));
            }
            if !items.is_empty() {
                let tag = if list.ordered {
                    match list.start {
                        Some(n) if n != 1 => format!("<ol start=\"{n}\">{items}</ol>"),
                        _ => format!("<ol>{items}</ol>"),
                    }
                } else {
                    format!("<ul>{items}</ul>")
                };
                out.push(HtmlPart::Block(tag));
            }
        }
        Node::Table(table) => {
            let mut rows = Vec::new();
            for row in &table.children {
                let mut spans = Vec::new();
                let mut s = Spans { spans: &mut spans };
                for (i, cell) in row.children().into_iter().flatten().enumerate() {
                    if i > 0 {
                        s.push(&Tags::default(), "\t");
                    }
                    walk_inline(cell, &Tags::default(), &mut s);
                }
                let rendered = render_spans(&spans);
                if !rendered.is_empty() {
                    rows.push(rendered);
                }
            }
            if !rows.is_empty() {
                out.push(HtmlPart::Inline(rows.join("<br>")));
            }
        }
        Node::Image(_)
        | Node::ImageReference(_)
        | Node::Definition(_)
        | Node::FootnoteDefinition(_)
        | Node::FootnoteReference(_)
        | Node::ThematicBreak(_) => {}
        _ => {
            let html = inline_html(node, &Tags::default());
            if !html.is_empty() {
                out.push(HtmlPart::Inline(html));
            }
        }
    }
}

struct Spans<'a> {
    spans: &'a mut Vec<(Tags, String)>,
}

impl Spans<'_> {
    /// Neighbours with the same tags join up, or an inline code split by
    /// the parser copies as two codes.
    fn push(&mut self, tags: &Tags, text: &str) {
        if text.is_empty() {
            return;
        }
        match self.spans.last_mut() {
            Some((last, words)) if last == tags => words.push_str(text),
            _ => self.spans.push((tags.clone(), text.to_owned())),
        }
    }
}

fn walk_inline(node: &Node, tags: &Tags, out: &mut Spans) {
    match node {
        Node::Text(text) => out.push(tags, &text.value),
        Node::InlineCode(code) => out.push(
            &Tags {
                code: true,
                ..tags.clone()
            },
            &code.value,
        ),
        Node::InlineMath(math) => out.push(tags, &math.value),
        Node::Break(_) => out.push(&Tags::default(), "\n"),
        Node::Strong(_) => inline_children(
            node,
            &Tags {
                bold: true,
                ..tags.clone()
            },
            out,
        ),
        Node::Emphasis(_) => inline_children(
            node,
            &Tags {
                italic: true,
                ..tags.clone()
            },
            out,
        ),
        Node::Link(link) => {
            let tags = if web_link(&link.url) {
                Tags {
                    link: Some(link.url.clone()),
                    ..tags.clone()
                }
            } else {
                tags.clone()
            };
            inline_children(node, &tags, out);
        }
        Node::Image(_)
        | Node::ImageReference(_)
        | Node::Definition(_)
        | Node::FootnoteDefinition(_)
        | Node::FootnoteReference(_)
        | Node::ThematicBreak(_) => {}
        Node::Html(html) => out.push(tags, &html.value),
        _ => inline_children(node, tags, out),
    }
}

fn inline_children(node: &Node, tags: &Tags, out: &mut Spans) {
    for child in node.children().into_iter().flatten() {
        walk_inline(child, tags, out);
    }
}

fn plain_inline(node: &Node) -> String {
    let mut out = String::new();
    collect_plain_inline(node, &mut out);
    out
}

fn collect_plain_inline(node: &Node, out: &mut String) {
    match node {
        Node::Text(text) => out.push_str(&text.value),
        Node::InlineCode(code) => out.push_str(&code.value),
        Node::InlineMath(math) => out.push_str(&math.value),
        Node::Break(_) => out.push('\n'),
        Node::Html(html) => out.push_str(&html.value),
        Node::Image(_)
        | Node::ImageReference(_)
        | Node::Definition(_)
        | Node::FootnoteDefinition(_)
        | Node::FootnoteReference(_)
        | Node::ThematicBreak(_) => {}
        _ => {
            for child in node.children().into_iter().flatten() {
                collect_plain_inline(child, out);
            }
        }
    }
}

fn collect_plain_blocks(node: &Node, depth: usize, out: &mut Vec<String>) {
    match node {
        Node::Root(_) | Node::Blockquote(_) => {
            for child in node.children().into_iter().flatten() {
                collect_plain_blocks(child, depth, out);
            }
        }
        Node::Heading(_) | Node::Paragraph(_) => {
            let text = plain_inline(node);
            if !text.is_empty() {
                out.push(text);
            }
        }
        Node::Code(code) => {
            if !code.value.is_empty() {
                out.push(code.value.clone());
            }
        }
        Node::Math(math) => {
            if !math.value.is_empty() {
                out.push(math.value.clone());
            }
        }
        Node::Html(html) => {
            if !html.value.is_empty() {
                out.push(html.value.clone());
            }
        }
        Node::List(list) => {
            let indent = "  ".repeat(depth);
            let mut lines = Vec::new();
            for (number, item) in (list.start.unwrap_or(1)..).zip(&list.children) {
                let checked = match item {
                    Node::ListItem(li) => li.checked,
                    _ => None,
                };
                let prefix = if list.ordered {
                    format!("{indent}{number}. ")
                } else {
                    format!("{indent}• ")
                };
                let check = match checked {
                    Some(true) => "[x] ",
                    Some(false) => "[ ] ",
                    None => "",
                };
                let mut first = true;
                for child in item.children().into_iter().flatten() {
                    if let Node::List(_) = child {
                        if first {
                            lines.push(format!("{prefix}{check}").trim_end().to_owned());
                            first = false;
                        }
                        let mut nested = Vec::new();
                        collect_plain_blocks(child, depth + 1, &mut nested);
                        lines.extend(nested);
                    } else {
                        let mut child_blocks = Vec::new();
                        collect_plain_blocks(child, depth, &mut child_blocks);
                        for block in child_blocks {
                            if first {
                                lines.push(format!("{prefix}{check}{block}"));
                                first = false;
                            } else {
                                lines.push(format!("{indent}  {block}"));
                            }
                        }
                    }
                }
            }
            if !lines.is_empty() {
                out.push(lines.join("\n"));
            }
        }
        Node::Table(table) => {
            let mut rows = Vec::new();
            for row in &table.children {
                let cells: Vec<String> = row
                    .children()
                    .into_iter()
                    .flatten()
                    .map(plain_inline)
                    .collect();
                let line = cells.join("\t");
                if !line.is_empty() {
                    rows.push(line);
                }
            }
            if !rows.is_empty() {
                out.push(rows.join("\n"));
            }
        }
        Node::Image(_)
        | Node::ImageReference(_)
        | Node::Definition(_)
        | Node::FootnoteDefinition(_)
        | Node::FootnoteReference(_)
        | Node::ThematicBreak(_) => {}
        _ => {
            let text = plain_inline(node);
            if !text.is_empty() {
                out.push(text);
            }
        }
    }
}

/// Only links that mean something off this computer.
fn web_link(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// ---------------------------------------------------------------- quoting

/// The words as a Markdown quote: each line after "> ", blank ones too.
pub fn quote(selection: &str) -> String {
    let words = selection.trim();
    if words.is_empty() {
        return String::new();
    }
    words
        .split('\n')
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The thread's draft with the quote at its end, ready for Mike to say what
/// about it: under what's there after a blank line, then a blank line for
/// his words. None when there's nothing to quote.
pub fn quoted_draft(draft: &str, selection: &str) -> Option<String> {
    let (keep, add) = quote_into(draft, selection)?;
    Some(format!("{}{add}", &draft[..keep]))
}

/// The same as an edit: how much of the draft stays (its trailing newlines
/// go, or all of it when it's blank) and what goes after it. What stays
/// keeps its place, so chips in it stay where they are.
pub fn quote_into(draft: &str, selection: &str) -> Option<(usize, String)> {
    let quote = quote(selection);
    if quote.is_empty() {
        return None;
    }
    if draft.trim().is_empty() {
        return Some((0, format!("{quote}\n\n")));
    }
    Some((
        draft.trim_end_matches('\n').len(),
        format!("\n\n{quote}\n\n"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_bold_and_code_are_kept_and_nothing_else() {
        assert_eq!(
            selection_html("See [the PR](https://github.com/a/b/pull/1) and **ship** it."),
            r#"<meta charset="utf-8">See <a href="https://github.com/a/b/pull/1">the PR</a> and <b>ship</b> it."#
        );
        assert_eq!(
            selection_html("Run `tb land` *now*"),
            r#"<meta charset="utf-8">Run <code>tb land</code> <i>now</i>"#
        );
        // A bold link: the link outside, bold within.
        assert_eq!(
            selection_html("[**big**](https://x.dev)"),
            r#"<meta charset="utf-8"><a href="https://x.dev"><b>big</b></a>"#
        );
        // Code is code, whatever it's in.
        assert_eq!(
            selection_html("**`a`**"),
            r#"<meta charset="utf-8"><code>a</code>"#
        );
    }

    #[test]
    fn links_that_mean_nothing_off_this_computer_are_their_words() {
        assert_eq!(selection_html("[`src/a.rs`](tbpath:?p=src/a.rs) and [tests ↑](work:npm%20test) and [f](file:///tmp/a.md)"), r#"<meta charset="utf-8"><code>src/a.rs</code> and tests ↑ and f"#);
        assert_eq!(
            selection_html("[mail me](mailto:a@b.c)"),
            r#"<meta charset="utf-8"><a href="mailto:a@b.c">mail me</a>"#
        );
    }

    #[test]
    fn blocks_keep_blank_lines_and_real_html_lists() {
        assert_eq!(
            selection_html("One\n\nTwo"),
            r#"<meta charset="utf-8">One<br><br>Two"#
        );
        assert_eq!(selection_plain("One\n\nTwo"), "One\n\nTwo");
        assert_eq!(
            selection_html("# Title\n\n- a\n- **b**\n\n1. c"),
            r#"<meta charset="utf-8"><b>Title</b><ul><li>a</li><li><b>b</b></li></ul><ol><li>c</li></ol>"#
        );
        assert_eq!(
            selection_plain("# Title\n\n- a\n- **b**\n\n1. c"),
            "Title\n\n• a\n• b\n\n1. c"
        );
        assert_eq!(
            selection_html(
                "> Intro with [PR](https://x.dev)\n>\n> - first\n> - **second**\n>\n> Outro"
            ),
            r#"<meta charset="utf-8">Intro with <a href="https://x.dev">PR</a><ul><li>first</li><li><b>second</b></li></ul>Outro"#
        );
        assert_eq!(
            selection_plain(
                "> Intro with [PR](https://x.dev)\n>\n> - first\n> - **second**\n>\n> Outro"
            ),
            "Intro with PR\n\n• first\n• second\n\nOutro"
        );
        assert_eq!(
            selection_html("- parent\n  - child\n\n3. third\n4. fourth"),
            r#"<meta charset="utf-8"><ul><li>parent<ul><li>child</li></ul></li></ul><ol start="3"><li>third</li><li>fourth</li></ol>"#
        );
        assert_eq!(
            selection_plain("- parent\n  - child\n\n3. third\n4. fourth"),
            "• parent\n  • child\n\n3. third\n4. fourth"
        );
        assert_eq!(
            selection_html("```\nlet a = 1;\nlet b = 2;\n```"),
            r#"<meta charset="utf-8"><code>let a = 1;</code><br><code>let b = 2;</code>"#
        );
        assert_eq!(selection_html("a  \nb"), r#"<meta charset="utf-8">a<br>b"#);
    }

    #[test]
    fn what_it_says_is_escaped() {
        assert_eq!(
            selection_html(r#"5 < 6 & "x""#),
            r#"<meta charset="utf-8">5 &lt; 6 &amp; &quot;x&quot;"#
        );
        assert_eq!(
            selection_html("[a](https://x.dev/?a=1&b=\"2\")"),
            r#"<meta charset="utf-8"><a href="https://x.dev/?a=1&amp;b=&quot;2&quot;">a</a>"#
        );
        assert_eq!(selection_html(""), r#"<meta charset="utf-8">"#);
    }

    #[test]
    fn a_quote_goes_under_the_draft_with_room_after_it() {
        assert_eq!(quote("  one\n\ntwo \n"), "> one\n> \n> two");
        assert_eq!(
            quoted_draft("", "the words").as_deref(),
            Some("> the words\n\n")
        );
        assert_eq!(
            quoted_draft("  \n", "the words").as_deref(),
            Some("> the words\n\n")
        );
        assert_eq!(
            quoted_draft("About this:\n\n\n", "a\nb").as_deref(),
            Some("About this:\n\n> a\n> b\n\n")
        );
        assert_eq!(quoted_draft("Hi", "   "), None);
        // As an edit: what's kept stays put, so a chip in it does too.
        assert_eq!(
            quote_into("Look \u{FFFC} here\n", "x"),
            Some(("Look \u{FFFC} here".len(), "\n\n> x\n\n".to_owned()))
        );
        assert_eq!(quote_into(" \n", "x"), Some((0, "> x\n\n".to_owned())));
    }
}
