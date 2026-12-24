//! A PR's Activity as the PR panel draws it (pr_view.rs): people's comments
//! in full, bots' folded to a line each, and a bot's run of the same kind of
//! entry folded to one row. Mike picked "People first, bots folded" from three
//! mockups (21 Dec 2026): on real PRs most entries are bots' (AI reviewers,
//! deploy and CI bots) and the one comment from a person got lost among them.
//!
//! Also how a PR's words are split for drawing: `<details>` folds shut, a
//! paragraph of `<sub>` small print draws small, and a GitHub alert
//! (`> [!NOTE]`) draws with its coloured bar, as github.com shows them.
//!
//! Nothing here knows any bot by name or reads what a bot says beyond its
//! first line of words: who is a bot is GitHub's (`bot`, from the runner).

use crate::inbox::{ago, parse_ms};
use crate::pr_code::{starts_folded, ActivityFilter};
use crate::pull_requests::PrActivity;
use markdown::mdast::Node;
use std::ops::Range;

/// The longest one-line summary, in characters; the row truncates it too.
const SUMMARY_MAX: usize = 160;

// ---------------------------------------------------------------- rows

/// One row of Activity: an entry drawn in full (a person's), or an entry or
/// run of entries folded to a line (a bot's, and a comment on a line of code
/// once it's resolved). Each holds indexes into the PR's `activity`, oldest
/// first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActivityRow {
    Full(usize),
    /// One entry, or a run of the same bot's entries of the same kind and
    /// verdict, oldest first.
    Folded(Vec<usize>),
}

impl ActivityRow {
    /// What its open or shut state is kept under: the first entry's key,
    /// which stays the same as a run grows with newer entries.
    pub fn key(&self, activity: &[PrActivity]) -> String {
        match self {
            ActivityRow::Full(i) => activity.get(*i).map(activity_key).unwrap_or_default(),
            ActivityRow::Folded(run) => {
                let first = run
                    .first()
                    .and_then(|i| activity.get(*i))
                    .map(activity_key)
                    .unwrap_or_default();
                if run.len() > 1 {
                    format!("run|{first}")
                } else {
                    first
                }
            }
        }
    }
}

/// An entry's key for what's kept about it (open or shut, its markdown
/// views): its kind, author and time, so a new comment arriving doesn't
/// shift another's state as an index would. Comments on lines of code sent
/// with one review share all three, so those have GitHub's id too.
pub fn activity_key(a: &PrActivity) -> String {
    match a.id.as_ref().filter(|_| a.kind == "line") {
        Some(id) => format!("line|{}|{}|{id}", a.author, a.at),
        None => format!("{}|{}|{}", a.kind, a.author, a.at),
    }
}

/// Whether two folded entries fold into one run: the same bot, the same kind
/// and the same verdict, so an approval never hides among comments. On lines
/// of code only resolved ones do: each still open is a row of its own.
fn is_same_run(a: &PrActivity, b: &PrActivity) -> bool {
    let folds = |a: &PrActivity| a.bot && a.code.as_ref().is_none_or(|c| c.resolved);
    folds(a) && folds(b) && a.author == b.author && a.kind == b.kind && a.review == b.review
}

/// The rows Activity draws of what `filter` takes, in time order. An entry
/// without `bot` (an older runner's) is a person's.
pub fn list_activity_rows(
    activity: &[PrActivity],
    filter: ActivityFilter,
    seen: Option<i64>,
) -> Vec<ActivityRow> {
    let mut rows: Vec<ActivityRow> = Vec::new();
    for (i, a) in activity.iter().enumerate() {
        if !filter.takes(a, seen) {
            continue;
        }
        if !starts_folded(a) {
            rows.push(ActivityRow::Full(i));
            continue;
        }
        if let Some(ActivityRow::Folded(run)) = rows.last_mut() {
            if run
                .last()
                .and_then(|j| activity.get(*j))
                .is_some_and(|b| is_same_run(b, a))
            {
                run.push(i);
                continue;
            }
        }
        rows.push(ActivityRow::Folded(vec![i]));
    }
    rows
}

/// What the entry did, after its author's name: "commented", "reviewed",
/// "approved", "asked for changes", or "commented on a line" with "replied"
/// for those under it.
pub fn verdict_words(a: &PrActivity) -> &'static str {
    match a.review.as_deref() {
        Some("approved") => "approved",
        Some("changes") => "asked for changes",
        _ if a.kind == "review" => "reviewed",
        _ if a.kind == "line" => match &a.code {
            Some(code) if code.line.is_none() => "commented on a file",
            Some(code) if code.start_line.is_some() => "commented on some lines",
            Some(_) => "commented on a line",
            None => "replied",
        },
        _ => "commented",
    }
}

/// What an entry is called: "review", "comment", or "comment on code".
pub fn entry_noun(a: &PrActivity, n: usize) -> &'static str {
    match (a.kind.as_str(), n) {
        ("review", 1) => "review",
        ("review", _) => "reviews",
        ("line", 1) => "comment on code",
        ("line", _) => "comments on code",
        (_, 1) => "comment",
        _ => "comments",
    }
}

/// A run's size in words: "4 reviews", "2 comments", "3 comments on code".
pub fn describe_run(a: &PrActivity, n: usize) -> String {
    format!("{n} {}", entry_noun(a, n))
}

/// How old a run is, "4d – 3d" from its first entry to its last, or one age
/// when they read the same.
pub fn describe_age_range(first_at: &str, last_at: &str, now: i64) -> String {
    let age = |at: &str| parse_ms(at).map(|ms| ago(ms, now));
    match (age(first_at), age(last_at)) {
        (Some(a), Some(b)) if a != b => format!("{a} – {b}"),
        (Some(a), _) | (None, Some(a)) => a,
        (None, None) => String::new(),
    }
}

// ---------------------------------------------------------------- summary

/// A bot's entry in one line: the first heading, alert or paragraph with
/// words in it, as plain text, with `<details>` and `<sub>` small print left
/// out. With no words at all, what it did ("Approved", "Commented").
pub fn summarise_activity_body(a: &PrActivity) -> String {
    let text = drop_details(&a.body);
    let found = markdown::to_mdast(&text, &markdown::ParseOptions::gfm())
        .ok()
        .and_then(|root| find_first_words(root.children().map_or(&[][..], |c| c), &text));
    match found {
        Some(words) => cap(&words),
        None => {
            let w = verdict_words(a);
            let mut c = w.chars();
            c.next()
                .map(|f| f.to_uppercase().chain(c).collect())
                .unwrap_or_default()
        }
    }
}

fn find_first_words(nodes: &[Node], src: &str) -> Option<String> {
    for node in nodes {
        let found = match node {
            Node::Heading(h) => words(&inline_text(&h.children)),
            Node::Paragraph(p) => {
                if slice_of(src, node).is_some_and(|s| small_print_of(s).is_some()) {
                    None
                } else {
                    words(&inline_text(&p.children))
                }
            }
            Node::Blockquote(q) => match alert_in(&q.children) {
                Some((kind, rest)) => {
                    let rest = words(&rest).or_else(|| find_first_words(&q.children[1..], src));
                    Some(match rest {
                        Some(r) => format!("{}: {r}", kind.title()),
                        None => kind.title().to_owned(),
                    })
                }
                None => find_first_words(&q.children, src),
            },
            Node::List(l) => find_first_words(&l.children, src),
            Node::ListItem(li) => find_first_words(&li.children, src),
            Node::Html(h) if !h.value.trim_start().starts_with("<!--") => {
                words(&strip_tags(&h.value))
            }
            Node::Table(t) => {
                let row = t.children.get(1).or_else(|| t.children.first());
                row.and_then(|r| r.children())
                    .map(|cells| {
                        cells
                            .iter()
                            .filter_map(|c| {
                                words(&inline_text(c.children().map_or(&[][..], |c| c)))
                            })
                            .collect::<Vec<_>>()
                            .join(" · ")
                    })
                    .and_then(|w| words(&w))
            }
            _ => None,
        };
        if found.is_some() {
            return found;
        }
    }
    None
}

/// The alert a quote's first paragraph opens with (`[!NOTE]`), and the
/// words after its marker.
fn alert_in(children: &[Node]) -> Option<(AlertKind, String)> {
    let Some(Node::Paragraph(p)) = children.first() else {
        return None;
    };
    let text = inline_text(&p.children);
    let (kind, rest) = alert_marker(&text)?;
    Some((kind, rest.to_owned()))
}

/// `[!KIND]` at the start of `text`, and what follows it.
fn alert_marker(text: &str) -> Option<(AlertKind, &str)> {
    let t = text.trim_start();
    let inner = t.strip_prefix("[!")?;
    let end = inner.find(']')?;
    let kind = AlertKind::parse(&inner[..end])?;
    Some((kind, &inner[end + 1..]))
}

/// The words of inline markdown: code as its text, links as their label,
/// pictures and footnote marks left out.
fn inline_text(nodes: &[Node]) -> String {
    let mut out = String::new();
    for n in nodes {
        match n {
            Node::Text(t) => out.push_str(&t.value),
            Node::InlineCode(c) => out.push_str(&c.value),
            Node::InlineMath(m) => out.push_str(&m.value),
            Node::Break(_) => out.push(' '),
            Node::Image(_) | Node::ImageReference(_) | Node::FootnoteReference(_) => {}
            Node::Html(h) => {
                if is_br(&h.value) {
                    out.push(' ');
                }
            }
            other => {
                if let Some(c) = other.children() {
                    out.push_str(&inline_text(c));
                }
            }
        }
    }
    out
}

fn is_br(tag: &str) -> bool {
    let t: String = tag
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    t == "<br>" || t == "<br/>"
}

/// The text of a block of HTML, tags gone and the common entities read.
fn strip_tags(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// `text` with its whitespace collapsed, if it has any letters or digits.
fn words(text: &str) -> Option<String> {
    let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
    joined.chars().any(char::is_alphanumeric).then_some(joined)
}

fn cap(text: &str) -> String {
    if text.chars().count() <= SUMMARY_MAX {
        return text.to_owned();
    }
    let cut: String = text.chars().take(SUMMARY_MAX).collect();
    format!("{}…", cut.trim_end())
}

fn slice_of<'a>(src: &'a str, node: &Node) -> Option<&'a str> {
    let p = node.position()?;
    src.get(p.start.offset..p.end.offset)
}

// ---------------------------------------------------------------- blocks

/// A GitHub alert's kind (`> [!NOTE]` and the rest).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AlertKind {
    Note,
    Tip,
    Important,
    Warning,
    Caution,
}

impl AlertKind {
    fn parse(s: &str) -> Option<AlertKind> {
        match s.trim().to_ascii_uppercase().as_str() {
            "NOTE" => Some(AlertKind::Note),
            "TIP" => Some(AlertKind::Tip),
            "IMPORTANT" => Some(AlertKind::Important),
            "WARNING" => Some(AlertKind::Warning),
            "CAUTION" => Some(AlertKind::Caution),
            _ => None,
        }
    }

    /// Its label, as github.com writes it above the alert.
    pub fn title(self) -> &'static str {
        match self {
            AlertKind::Note => "Note",
            AlertKind::Tip => "Tip",
            AlertKind::Important => "Important",
            AlertKind::Warning => "Warning",
            AlertKind::Caution => "Caution",
        }
    }
}

/// A piece of a PR's words, each drawn its own way. Every piece's markdown
/// carries the link and footnote definitions it uses, so a reference link
/// still goes where it should once the words are split up.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BodyBlock {
    Markdown(String),
    /// `<details>`: its summary as plain text, and the markdown inside,
    /// itself split again when it's drawn.
    Details {
        summary: String,
        body: String,
    },
    /// A paragraph that is all one `<sub>…</sub>`, as markdown, its `<br>`s
    /// as line breaks.
    SmallPrint(String),
    Alert {
        kind: AlertKind,
        body: String,
    },
}

/// A body split into what's drawn plainly and what's drawn its own way.
/// Tags in code (fenced or inline) and in HTML comments are left as they are.
pub fn split_body_blocks(text: &str) -> Vec<BodyBlock> {
    let refs = list_references(text);
    // The definitions blanked where they are (same length, so every offset
    // still holds), then added back to each piece that uses them.
    let mut work = text.as_bytes().to_vec();
    for d in &refs.definitions {
        blank(&mut work, d.range.clone());
    }
    let work = String::from_utf8(work).unwrap_or_else(|_| text.to_owned());
    let masked = mask(&work);
    let mut blocks = Vec::new();
    let mut cursor = 0;
    while let Some(d) = find_details(&masked, cursor) {
        split_plain(&work, cursor..d.start, &refs, text, &mut blocks);
        let body = with_definitions(
            tidy(&work[d.body.clone()]).to_owned(),
            d.body.clone(),
            &refs,
            text,
        );
        let summary = d
            .summary
            .and_then(|s| words(&plain_text(&work[s])))
            .unwrap_or_else(|| "Details".to_owned());
        blocks.push(BodyBlock::Details { summary, body });
        cursor = d.end;
    }
    split_plain(&work, cursor..work.len(), &refs, text, &mut blocks);
    blocks
}

/// `text` with every `<details>` block taken out.
pub(crate) fn drop_details(text: &str) -> String {
    let masked = mask(text);
    let mut out = String::new();
    let mut cursor = 0;
    while let Some(d) = find_details(&masked, cursor) {
        out.push_str(&text[cursor..d.start]);
        out.push('\n');
        cursor = d.end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Plain words of a bit of markdown (a details block's summary).
fn plain_text(src: &str) -> String {
    let Ok(root) = markdown::to_mdast(src, &markdown::ParseOptions::gfm()) else {
        return strip_tags(src);
    };
    let mut parts = Vec::new();
    for n in root.children().map_or(&[][..], |c| c) {
        match n {
            Node::Html(h) => parts.push(strip_tags(&h.value)),
            other => parts.push(inline_text(other.children().map_or(&[][..], |c| c))),
        }
    }
    parts.join(" ")
}

/// The part of `work` in `range` with no `<details>` in it, as markdown,
/// small print and alerts.
fn split_plain(
    work: &str,
    range: Range<usize>,
    refs: &References,
    text: &str,
    out: &mut Vec<BodyBlock>,
) {
    let seg = &work[range.clone()];
    if seg.trim().is_empty() {
        return;
    }
    let base = range.start;
    let Ok(root) = markdown::to_mdast(seg, &markdown::ParseOptions::gfm()) else {
        out.push(BodyBlock::Markdown(with_definitions(
            tidy(seg).to_owned(),
            range,
            refs,
            text,
        )));
        return;
    };
    let mut cursor = 0;
    let flush = |from: usize, to: usize, out: &mut Vec<BodyBlock>| {
        let piece = tidy(&seg[from..to]);
        if !piece.trim().is_empty() {
            out.push(BodyBlock::Markdown(with_definitions(
                piece.to_owned(),
                base + from..base + to,
                refs,
                text,
            )));
        }
    };
    for node in root.children().map_or(&[][..], |c| c) {
        let Some(p) = node.position() else { continue };
        let (start, end) = (p.start.offset, p.end.offset);
        let Some(src) = seg.get(start..end) else {
            continue;
        };
        let at = base + start..base + end;
        let special = match node {
            Node::Paragraph(_) => small_print_of(src).map(|small| {
                BodyBlock::SmallPrint(with_definitions(small, at.clone(), refs, text))
            }),
            Node::Blockquote(q) => alert_in(&q.children).map(|(kind, _)| {
                let body = unquote(src);
                // The marker's line goes; the rest is the alert's words.
                let body = alert_marker(&body)
                    .map(|(_, rest)| rest.trim_start_matches([' ', '\t']).to_owned())
                    .unwrap_or(body);
                BodyBlock::Alert {
                    kind,
                    body: with_definitions(tidy(&body).to_owned(), at.clone(), refs, text),
                }
            }),
            _ => None,
        };
        if let Some(block) = special {
            flush(cursor, start, out);
            out.push(block);
            cursor = end;
        }
    }
    flush(cursor, seg.len(), out);
}

/// A paragraph's markdown when it's wholly one `<sub>…</sub>`.
fn small_print_of(src: &str) -> Option<String> {
    let t = src.trim();
    let lower = t.to_ascii_lowercase();
    if !lower.starts_with("<sub>") || !lower.ends_with("</sub>") {
        return None;
    }
    let inner = &t[5..t.len() - 6];
    let inner_lower = &lower[5..lower.len() - 6];
    if inner_lower.contains("<sub") || inner_lower.contains("</sub") {
        return None;
    }
    // `<br>` (and `<br/>`, `<br />`) as a line break, markdown's `\` at a
    // line's end.
    let mut out = String::new();
    let mut rest = inner;
    while let Some(at) = rest.to_ascii_lowercase().find("<br") {
        let after = &rest[at..];
        let Some(close) = after.find('>') else { break };
        if !is_br(&after[..=close]) {
            out.push_str(&rest[..at + close + 1]);
            rest = &rest[at + close + 1..];
            continue;
        }
        out.push_str(rest[..at].trim_end());
        out.push_str("\\\n");
        rest = after[close + 1..].trim_start();
    }
    out.push_str(rest);
    Some(out.trim().to_owned())
}

/// A quote's source with its `>` markers taken off each line.
fn unquote(src: &str) -> String {
    src.lines()
        .map(|line| {
            let t = line.trim_start_matches(' ');
            match t.strip_prefix('>') {
                Some(rest) => rest.strip_prefix(' ').unwrap_or(rest),
                None => line,
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `s` without blank lines at the start or whitespace at the end; the first
/// line's indent stays, as it can mean code.
fn tidy(s: &str) -> &str {
    let s = s.trim_end();
    let mut start = 0;
    for line in s.split_inclusive('\n') {
        if !line.trim().is_empty() {
            break;
        }
        start += line.len();
    }
    &s[start.min(s.len())..]
}

// ---------------------------------------------------------------- references

/// A link or footnote definition, by where it is in the text.
struct Definition {
    id: String,
    range: Range<usize>,
}

/// The text's link and footnote definitions, and where each is used.
struct References {
    definitions: Vec<Definition>,
    uses: Vec<(String, usize)>,
}

fn list_references(text: &str) -> References {
    let mut refs = References {
        definitions: Vec::new(),
        uses: Vec::new(),
    };
    if !text.contains("]:") {
        return refs;
    }
    let Ok(root) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else {
        return refs;
    };
    collect_references(&root, &mut refs);
    // A use inside a definition (a footnote naming a link) goes with it.
    let inside = |at: usize, defs: &[Definition]| defs.iter().any(|d| d.range.contains(&at));
    let defs = std::mem::take(&mut refs.definitions);
    refs.uses.retain(|(_, at)| !inside(*at, &defs));
    refs.definitions = defs;
    refs
}

fn collect_references(node: &Node, refs: &mut References) {
    let at = node.position().map(|p| p.start.offset..p.end.offset);
    match (node, at) {
        (Node::Definition(d), Some(range)) => refs.definitions.push(Definition {
            id: d.identifier.to_lowercase(),
            range,
        }),
        (Node::FootnoteDefinition(d), Some(range)) => refs.definitions.push(Definition {
            id: format!("^{}", d.identifier.to_lowercase()),
            range,
        }),
        (Node::LinkReference(r), Some(range)) => {
            refs.uses.push((r.identifier.to_lowercase(), range.start))
        }
        (Node::ImageReference(r), Some(range)) => {
            refs.uses.push((r.identifier.to_lowercase(), range.start))
        }
        (Node::FootnoteReference(r), Some(range)) => refs
            .uses
            .push((format!("^{}", r.identifier.to_lowercase()), range.start)),
        _ => {}
    }
    for child in node.children().map_or(&[][..], |c| c) {
        collect_references(child, refs);
    }
}

/// `body` with the definitions used in `range` of the whole text added at
/// its end, once each.
fn with_definitions(
    mut body: String,
    range: Range<usize>,
    refs: &References,
    text: &str,
) -> String {
    let mut added: Vec<&str> = Vec::new();
    for (id, _) in refs.uses.iter().filter(|(_, at)| range.contains(at)) {
        if added.contains(&id.as_str()) {
            continue;
        }
        if let Some(d) = refs.definitions.iter().find(|d| &d.id == id) {
            if let Some(def) = text.get(d.range.clone()) {
                body.push_str("\n\n");
                body.push_str(def.trim_end());
                added.push(id);
            }
        }
    }
    body
}

// ---------------------------------------------------------------- scanning

/// A `<details>` block's place in the text: all of it, where its summary's
/// words are, and its inside after the summary.
struct DetailsAt {
    start: usize,
    end: usize,
    summary: Option<Range<usize>>,
    body: Range<usize>,
}

/// Spaces over each byte in `range` but its line ends, so offsets and line
/// numbers hold.
fn blank(bytes: &mut [u8], range: Range<usize>) {
    let end = range.end.min(bytes.len());
    for b in &mut bytes[range.start.min(end)..end] {
        if *b != b'\n' {
            *b = b' ';
        }
    }
}

/// `text` lowercased for finding tags, with code (fenced and inline) and HTML
/// comments blanked, so a tag in them isn't found.
fn mask(text: &str) -> Vec<u8> {
    let mut out = text.as_bytes().to_ascii_lowercase();
    // Fenced code, a line at a time.
    let mut fence: Option<(u8, usize)> = None;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let range = at..at + line.len();
        at += line.len();
        let trimmed = line.trim_start_matches(' ');
        let indent = line.len() - trimmed.len();
        let run = |c: u8| trimmed.bytes().take_while(|b| *b == c).count();
        match fence {
            Some((c, n)) => {
                blank(&mut out, range);
                if indent <= 3 && run(c) >= n && trimmed[run(c)..].trim().is_empty() {
                    fence = None;
                }
            }
            None if indent <= 3 => {
                for c in *b"`~" {
                    if run(c) >= 3 {
                        fence = Some((c, run(c)));
                        blank(&mut out, range.clone());
                        break;
                    }
                }
            }
            None => {}
        }
    }
    // Inline code and comments.
    let mut i = 0;
    while i < out.len() {
        if out[i..].starts_with(b"<!--") {
            let end = find(&out, b"-->", i + 4).map_or(out.len(), |e| e + 3);
            blank(&mut out, i..end);
            i = end;
        } else if out[i] == b'`' {
            let n = out[i..].iter().take_while(|b| **b == b'`').count();
            let close = (i + n..out.len()).find(|&j| {
                out[j] == b'`'
                    && (j == 0 || out[j - 1] != b'`')
                    && out[j..].iter().take_while(|b| **b == b'`').count() == n
            });
            // Not past a paragraph's end.
            match close.filter(|&j| find(&out[..j], b"\n\n", i).is_none()) {
                Some(j) => {
                    blank(&mut out, i..j + n);
                    i = j + n;
                }
                None => i += n,
            }
        } else {
            i += 1;
        }
    }
    out
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from > hay.len() {
        return None;
    }
    hay[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

/// A tag named `name` (lowercase, with its `<` or `</`) at `at`, ending in
/// `>`, a space or `/`.
fn is_tag(masked: &[u8], at: usize, name: &[u8]) -> bool {
    masked[at..].starts_with(name)
        && masked
            .get(at + name.len())
            .is_some_and(|b| matches!(b, b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/'))
}

/// The next tag `name` at or after `from`, and the end of it (past its `>`).
fn find_tag(masked: &[u8], name: &[u8], from: usize) -> Option<(usize, usize)> {
    let mut at = from;
    while let Some(p) = find(masked, name, at) {
        if is_tag(masked, p, name) {
            let end = find(masked, b">", p).map_or(masked.len(), |e| e + 1);
            return Some((p, end));
        }
        at = p + 1;
    }
    None
}

/// The next `<details>` starting a line (after spaces) at or after `from`,
/// up to its matching `</details>` (or the end, if it's never closed).
fn find_details(masked: &[u8], from: usize) -> Option<DetailsAt> {
    let mut at = from;
    let (start, open_end) = loop {
        let (p, e) = find_tag(masked, b"<details", at)?;
        let line_start = masked[..p]
            .iter()
            .rposition(|b| *b == b'\n')
            .map_or(0, |n| n + 1);
        if masked[line_start..p]
            .iter()
            .all(|b| *b == b' ' || *b == b'\t')
        {
            break (line_start, e);
        }
        at = p + 1;
    };
    // Its matching close, past any inside it.
    let mut depth = 1;
    let mut i = open_end;
    let (close_start, end) = loop {
        let open = find_tag(masked, b"<details", i);
        let close = find_tag(masked, b"</details", i);
        match (open, close) {
            (Some((o, oe)), Some((c, _))) if o < c => {
                depth += 1;
                i = oe;
            }
            (_, Some((c, ce))) => {
                depth -= 1;
                if depth == 0 {
                    break (c, ce);
                }
                i = ce;
            }
            (_, None) => break (masked.len(), masked.len()),
        }
    };
    // Its summary, if one comes before anything nested.
    let nested = find_tag(masked, b"<details", open_end).map_or(close_start, |(o, _)| o);
    let summary = find_tag(masked, b"<summary", open_end)
        .filter(|(s, _)| *s < nested.min(close_start))
        .map(|(_, words_start)| {
            let close =
                find_tag(masked, b"</summary", words_start).filter(|(c, _)| *c <= close_start);
            match close {
                Some((c, ce)) => (words_start..c, ce),
                None => (words_start..words_start, words_start),
            }
        });
    let body_start = summary.as_ref().map_or(open_end, |(_, after)| *after);
    Some(DetailsAt {
        start,
        end,
        summary: summary.map(|(r, _)| r),
        body: body_start.min(close_start)..close_start,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(author: &str, kind: &str, review: Option<&str>, bot: bool, at: &str) -> PrActivity {
        PrActivity {
            kind: kind.into(),
            author: author.into(),
            body: String::new(),
            at: at.into(),
            review: review.map(str::to_owned),
            bot,
            ..Default::default()
        }
    }

    fn said(body: &str) -> String {
        let mut a = entry("review-bot", "comment", None, true, "");
        a.body = body.into();
        summarise_activity_body(&a)
    }

    #[test]
    fn bots_runs_fold_and_people_stand_alone() {
        let at = |m: u32| format!("2026-12-20T10:{m:02}:00Z");
        let mut list = vec![entry("deploy-bot", "comment", None, true, &at(0))];
        for m in 1..=4 {
            list.push(entry(
                "review-bot",
                "review",
                Some("commented"),
                true,
                &at(m),
            ));
        }
        list.push(entry("ci-bot", "comment", None, true, &at(5)));
        list.push(entry(
            "review-bot",
            "review",
            Some("commented"),
            true,
            &at(6),
        ));
        list.push(entry("sam", "comment", None, false, &at(7)));
        let rows = list_activity_rows(&list, ActivityFilter::Everything, None);
        assert_eq!(
            rows,
            vec![
                ActivityRow::Folded(vec![0]),
                ActivityRow::Folded(vec![1, 2, 3, 4]),
                ActivityRow::Folded(vec![5]),
                ActivityRow::Folded(vec![6]),
                ActivityRow::Full(7),
            ]
        );
        assert_eq!(describe_run(&list[1], 4), "4 reviews");
        assert_eq!(describe_run(&list[0], 1), "1 comment");
        // A run's key is its first entry's, so it holds as the run grows.
        let key = rows[1].key(&list);
        list.insert(
            5,
            entry("review-bot", "review", Some("commented"), true, &at(4)),
        );
        assert_eq!(
            list_activity_rows(&list, ActivityFilter::Everything, None)[1].key(&list),
            key
        );
        assert_ne!(rows[0].key(&list), key);
    }

    #[test]
    fn an_approval_never_folds_into_comments() {
        let list = vec![
            entry("review-bot", "review", Some("commented"), true, "1"),
            entry("review-bot", "review", Some("approved"), true, "2"),
            entry("review-bot", "review", Some("commented"), true, "3"),
            entry("review-bot", "review", Some("commented"), true, "4"),
            // A comment isn't a review, even from the same bot.
            entry("review-bot", "comment", None, true, "5"),
        ];
        assert_eq!(
            list_activity_rows(&list, ActivityFilter::Everything, None),
            vec![
                ActivityRow::Folded(vec![0]),
                ActivityRow::Folded(vec![1]),
                ActivityRow::Folded(vec![2, 3]),
                ActivityRow::Folded(vec![4]),
            ]
        );
    }

    /// A comment on a line of code, one of a review's: all the same time.
    fn on_line(author: &str, bot: bool, id: &str, resolved: bool) -> PrActivity {
        let mut a = entry(author, "line", None, bot, "1");
        a.id = Some(id.into());
        let code =
            serde_json::json!({ "thread": id, "path": "a.ts", "line": 4, "resolved": resolved });
        a.code = Some(serde_json::from_value(code).unwrap());
        a
    }

    #[test]
    fn open_comments_on_code_have_a_row_each_and_resolved_ones_fold_together() {
        let list = vec![
            on_line("review-bot", true, "PRRC_1", true),
            on_line("review-bot", true, "PRRC_2", true),
            on_line("review-bot", true, "PRRC_3", false),
            on_line("review-bot", true, "PRRC_4", false),
            on_line("ann", false, "PRRC_5", false),
            on_line("ann", false, "PRRC_6", true),
        ];
        assert_eq!(
            list_activity_rows(&list, ActivityFilter::Everything, None),
            vec![
                ActivityRow::Folded(vec![0, 1]),
                ActivityRow::Folded(vec![2]),
                ActivityRow::Folded(vec![3]),
                ActivityRow::Full(4),
                ActivityRow::Folded(vec![5]),
            ]
        );
        assert_ne!(activity_key(&list[2]), activity_key(&list[3]));
        assert_eq!(describe_run(&list[0], 2), "2 comments on code");
        assert_eq!(verdict_words(&list[4]), "commented on a line");
        // A run under a filter is of what's left.
        assert_eq!(
            list_activity_rows(&list, ActivityFilter::Unresolved, None),
            vec![
                ActivityRow::Folded(vec![2]),
                ActivityRow::Folded(vec![3]),
                ActivityRow::Full(4),
            ]
        );
    }

    #[test]
    fn with_no_bot_field_every_entry_is_a_persons() {
        let json = r#"[{"kind":"comment","author":"deploy-bot","body":"x","at":"1"},
                       {"kind":"comment","author":"deploy-bot","body":"y","at":"2"}]"#;
        let list: Vec<PrActivity> = serde_json::from_str(json).unwrap();
        assert_eq!(
            list_activity_rows(&list, ActivityFilter::Everything, None),
            vec![ActivityRow::Full(0), ActivityRow::Full(1)]
        );
        // And a newer runner's fields, with ones this app doesn't know yet.
        let json = r#"{"kind":"review","author":"r","body":"","at":"1","review":"approved","bot":true,"avatar":"https://avatars.githubusercontent.com/u/1","later":1}"#;
        let a: PrActivity = serde_json::from_str(json).unwrap();
        assert!(a.bot);
        assert_eq!(
            a.avatar.as_deref(),
            Some("https://avatars.githubusercontent.com/u/1")
        );
    }

    #[test]
    fn verdicts_and_ages() {
        let a = entry("r", "review", Some("changes"), true, "");
        assert_eq!(verdict_words(&a), "asked for changes");
        assert_eq!(summarise_activity_body(&a), "Asked for changes");
        assert_eq!(
            summarise_activity_body(&entry("r", "review", Some("approved"), true, "")),
            "Approved"
        );
        assert_eq!(
            summarise_activity_body(&entry("r", "review", None, true, "")),
            "Reviewed"
        );
        assert_eq!(
            summarise_activity_body(&entry("r", "comment", None, true, "")),
            "Commented"
        );
        let now = parse_ms("2026-12-21T12:00:00Z").unwrap();
        assert_eq!(
            describe_age_range("2026-12-17T12:00:00Z", "2026-12-18T12:00:00Z", now),
            "4d – 3d"
        );
        assert_eq!(
            describe_age_range("2026-12-18T11:00:00Z", "2026-12-18T12:00:00Z", now),
            "3d"
        );
    }

    #[test]
    fn a_summary_is_the_first_words() {
        assert_eq!(said("## Preview **ready**\n\nMore below."), "Preview ready");
        assert_eq!(
            said("<!-- review-bot:summary -->\n[![badge](https://x/b.svg)](https://x)\n\nFound `2` issues in [the diff](https://x/d)."),
            "Found 2 issues in the diff."
        );
        assert_eq!(
            said("<details><summary>Hidden</summary>\n\nnot this\n</details>\n\nThis instead."),
            "This instead."
        );
        assert_eq!(said("<sub>small print</sub>\n\nThe point."), "The point.");
        assert_eq!(
            said("> [!IMPORTANT]\n> This PR   changes\n> a shared file."),
            "Important: This PR changes a shared file."
        );
        assert_eq!(
            said("> [!tip]\n>\n> Try the other one."),
            "Tip: Try the other one."
        );
        assert_eq!(said("> [!WARNING]"), "Warning");
        assert_eq!(
            said("[docs]: https://x\n\nSee [the guide][docs]."),
            "See the guide."
        );
        assert_eq!(said("- first point\n- second"), "first point");
        assert_eq!(
            said("| Name | State |\n|---|---|\n| web | Ready |"),
            "web · Ready"
        );
        assert_eq!(said("<h3>Deploy finished</h3>"), "Deploy finished");
        assert_eq!(said("![only a picture](https://x/p.png)"), "Commented");
        assert_eq!(said("---\n\n```\ncode only\n```"), "Commented");
        let long = "word ".repeat(100);
        let s = said(&long);
        assert!(
            s.ends_with('…') && s.chars().count() <= SUMMARY_MAX + 1,
            "{s}"
        );
    }

    #[test]
    fn details_fold_and_the_rest_stays_markdown() {
        let body = "Before.\n\n<details>\n<summary>Prompt for <b>agents</b></summary>\n\nInside **here**.\n\n</details>\n\nAfter.";
        assert_eq!(
            split_body_blocks(body),
            vec![
                BodyBlock::Markdown("Before.".into()),
                BodyBlock::Details {
                    summary: "Prompt for agents".into(),
                    body: "Inside **here**.".into()
                },
                BodyBlock::Markdown("After.".into()),
            ]
        );
        // On one line, with no summary, and one never closed.
        assert_eq!(
            split_body_blocks("<details><summary>A</summary>x</details>"),
            vec![BodyBlock::Details {
                summary: "A".into(),
                body: "x".into()
            }]
        );
        assert_eq!(
            split_body_blocks("<details>\n\nno summary\n</details>"),
            vec![BodyBlock::Details {
                summary: "Details".into(),
                body: "no summary".into()
            }]
        );
        assert_eq!(
            split_body_blocks("Top\n\n<details><summary>Open</summary>\n\nto the end"),
            vec![
                BodyBlock::Markdown("Top".into()),
                BodyBlock::Details {
                    summary: "Open".into(),
                    body: "to the end".into()
                }
            ]
        );
    }

    #[test]
    fn nested_details_stay_inside_the_outer_one() {
        let body = "<details><summary>Outer</summary>\n\n<details><summary>Inner</summary>\n\ndeep\n</details>\n\nrest\n</details>\n\nend";
        let blocks = split_body_blocks(body);
        assert_eq!(blocks.len(), 2);
        let BodyBlock::Details {
            summary,
            body: inner,
        } = &blocks[0]
        else {
            panic!("{blocks:?}")
        };
        assert_eq!(summary, "Outer");
        assert_eq!(
            split_body_blocks(inner),
            vec![
                BodyBlock::Details {
                    summary: "Inner".into(),
                    body: "deep".into()
                },
                BodyBlock::Markdown("rest".into()),
            ]
        );
        assert_eq!(blocks[1], BodyBlock::Markdown("end".into()));
    }

    #[test]
    fn tags_in_code_are_words() {
        let fenced =
            "```html\n<details><summary>No</summary>\n</details>\n```\n\nand `<details>` inline.";
        assert_eq!(
            split_body_blocks(fenced),
            vec![BodyBlock::Markdown(fenced.into())]
        );
        let tilde = "~~~\n<sub>code</sub>\n~~~";
        assert_eq!(
            split_body_blocks(tilde),
            vec![BodyBlock::Markdown(tilde.into())]
        );
        let comment = "<!--\n<details>\n-->\nText";
        assert_eq!(
            split_body_blocks(comment),
            vec![BodyBlock::Markdown(comment.into())]
        );
        // Mid-line, it's left to the markdown.
        let inline = "Click <details><summary>x</summary>y</details>";
        assert_eq!(
            split_body_blocks(inline),
            vec![BodyBlock::Markdown(inline.into())]
        );
    }

    #[test]
    fn small_print_and_alerts() {
        let body = "Main words.\n\n<sub>Reply to ask a question.<br>Or [re-run it](https://x/r).</sub>\n\n> [!NOTE]\n> Mind the **gap**.\n> Two lines.\n\n> A plain quote.";
        assert_eq!(
            split_body_blocks(body),
            vec![
                BodyBlock::Markdown("Main words.".into()),
                BodyBlock::SmallPrint(
                    "Reply to ask a question.\\\nOr [re-run it](https://x/r).".into()
                ),
                BodyBlock::Alert {
                    kind: AlertKind::Note,
                    body: "Mind the **gap**.\nTwo lines.".into()
                },
                BodyBlock::Markdown("> A plain quote.".into()),
            ]
        );
        // Small print only when the whole paragraph is one.
        let mixed = "Words <sub>and small</sub> words.";
        assert_eq!(
            split_body_blocks(mixed),
            vec![BodyBlock::Markdown(mixed.into())]
        );
        assert_eq!(
            split_body_blocks("<SUB>Loud</SUB>"),
            vec![BodyBlock::SmallPrint("Loud".into())]
        );
        assert_eq!(
            split_body_blocks("> [!CAUTION] Same line.\n> More."),
            vec![BodyBlock::Alert {
                kind: AlertKind::Caution,
                body: "Same line.\nMore.".into()
            }]
        );
    }

    #[test]
    fn reference_links_and_footnotes_follow_their_uses() {
        let body = "See [the guide][g] first.[^1]\n\n<details><summary>More</summary>\n\nAlso [the guide][g] and [elsewhere].\n\n</details>\n\n> [!TIP]\n> Read [it][G].\n\n[g]: https://example.com/guide\n[elsewhere]: https://example.com/else \"Else\"\n[^1]: A note with words.";
        let blocks = split_body_blocks(body);
        assert_eq!(
            blocks,
            vec![
                BodyBlock::Markdown(
                    "See [the guide][g] first.[^1]\n\n[g]: https://example.com/guide\n\n[^1]: A note with words.".into()
                ),
                BodyBlock::Details {
                    summary: "More".into(),
                    body: "Also [the guide][g] and [elsewhere].\n\n[g]: https://example.com/guide\n\n[elsewhere]: https://example.com/else \"Else\"".into()
                },
                BodyBlock::Alert {
                    kind: AlertKind::Tip,
                    body: "Read [it][G].\n\n[g]: https://example.com/guide".into()
                },
            ]
        );
        // The details' body carries its own, so splitting it again keeps them.
        let BodyBlock::Details { body: inner, .. } = &blocks[1] else {
            unreachable!()
        };
        let again = split_body_blocks(inner);
        assert_eq!(again, vec![BodyBlock::Markdown(inner.clone())]);
        // The definitions themselves leave no empty piece behind.
        assert!(blocks
            .iter()
            .all(|b| !matches!(b, BodyBlock::Markdown(m) if m.trim().is_empty())));
    }

    #[test]
    fn plain_words_are_one_block() {
        assert_eq!(
            split_body_blocks("Thanks, looking now."),
            vec![BodyBlock::Markdown("Thanks, looking now.".into())]
        );
        assert_eq!(split_body_blocks("  \n\n"), vec![]);
    }
}
