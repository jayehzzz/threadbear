//! The rules of the PR panel's reply box (gpui's pr_view/reply.rs), with no
//! drawing in them: gaps a draft left, quoting, the formatting buttons, how a
//! drafted reply goes in without losing what's typed, which way Activity runs
//! and where "New since you last looked" goes, and reactions. Mike picked a
//! box pinned to the bottom of the panel from three mockups (22 Dec 2026).
//!
//! Every range here is in bytes, on character boundaries.

use crate::inbox::parse_ms;
use crate::pr_activity::{activity_key, ActivityRow};
use crate::pr_code::{describe_lines, find_said, find_thread, is_new, list_said, short_place};
use crate::pull_requests::{work_prompt, PrActivity, PrReaction, PrView};
use crate::selection_copy;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

// ---------------------------------------------------------------- gaps

/// The `[...]`s in a comment still to be filled in: words in square brackets
/// that aren't a link, a picture, a task's box, a footnote or an alert, nor
/// in code or in a line quoted from someone else.
pub fn find_gaps(text: &str) -> Vec<Range<usize>> {
    let mut gaps = Vec::new();
    let mut fence: Option<&str> = None;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let body = line.trim_start();
        let mark = ["```", "~~~"].into_iter().find(|m| body.starts_with(m));
        match (fence, mark) {
            (Some(open), Some(m)) if open == m => fence = None,
            (None, Some(m)) => fence = Some(m),
            _ => {}
        }
        if fence.is_some() || mark.is_some() || body.starts_with('>') {
            continue;
        }
        for gap in line_gaps(line) {
            let words = &line[gap.start + 1..gap.end - 1];
            // `[words]: https://…` further down makes `[words]` a link.
            if text.contains(&format!("[{words}]:")) {
                continue;
            }
            gaps.push(start + gap.start..start + gap.end);
        }
    }
    gaps
}

fn line_gaps(line: &str) -> Vec<Range<usize>> {
    let bytes = line.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'`' => {
                let ticks = bytes[i..].iter().take_while(|b| **b == b'`').count();
                let close = line[i + ticks..].find(&"`".repeat(ticks));
                i += ticks + close.map_or(0, |c| c + ticks);
            }
            b'[' => {
                let Some(end) = closing_bracket(line, i) else {
                    break;
                };
                let words = &line[i + 1..end];
                let after = bytes.get(end + 1).copied();
                let before = line[..i].chars().next_back();
                let link = matches!(after, Some(b'(' | b'[' | b':'));
                let image = before == Some('!');
                // `list[index]`, as code goes when it isn't in backticks,
                // and the second half of `[words][name]`.
                let index = before.is_some_and(|c| c.is_alphanumeric() || c == ']' || c == '_');
                let mark = words.starts_with(['^', '!']) || matches!(words.trim(), "" | "x" | "X");
                if !link && !image && !index && !mark && words.chars().any(char::is_alphabetic) {
                    out.push(i..end + 1);
                }
                i = end + 1;
            }
            _ => i += 1,
        }
    }
    out
}

/// The `]` that shuts the `[` at `open`, over any pairs inside it.
fn closing_bracket(line: &str, open: usize) -> Option<usize> {
    let mut depth = 0;
    for (i, c) in line[open..].char_indices() {
        match c {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(open + i);
                }
            }
            _ => {}
        }
    }
    None
}

/// "1 gap to fill in", or none with no gaps.
pub fn describe_gaps(n: usize) -> Option<String> {
    match n {
        0 => None,
        1 => Some("1 gap to fill in".into()),
        n => Some(format!("{n} gaps to fill in")),
    }
}

// ---------------------------------------------------------------- quoting

/// The box with `words` quoted after what's there, ready for an answer under
/// it. None when there's nothing to quote.
pub fn add_quote(text: &str, words: &str) -> Option<String> {
    selection_copy::quoted_draft(text, words)
}

/// What Quote takes of a whole comment: its words, without the hidden
/// comments and folded blocks bots pad theirs with. All of it if nothing
/// else is left.
pub fn quotable(body: &str) -> String {
    let words = crate::pr_activity::drop_details(&drop_html_comments(body));
    let mut out: Vec<&str> = Vec::new();
    for line in words.lines() {
        let blank = line.trim().is_empty();
        if blank && out.last().is_none_or(|l| l.trim().is_empty()) {
            continue;
        }
        out.push(line.trim_end());
    }
    let words = out.join("\n").trim().to_owned();
    if words.is_empty() {
        body.trim().to_owned()
    } else {
        words
    }
}

fn drop_html_comments(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("<!--") {
        let Some(end) = rest[start..].find("-->") else {
            break;
        };
        out.push_str(&rest[..start]);
        rest = &rest[start + end + 3..];
    }
    out.push_str(rest);
    out
}

/// The quote at the top of the box: every line up to the first that isn't
/// quoted, without the blank ones after it.
pub fn leading_quote(text: &str) -> &str {
    let mut end = 0;
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        at += line.len();
        if line.trim_start().starts_with('>') {
            end = at;
        } else if !line.trim().is_empty() {
            break;
        }
    }
    text[..end].trim_end()
}

/// A comment's first words, for the shut box's one line: the first line
/// that's an answer, else the first that's a quote.
pub fn first_words(text: &str) -> String {
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    let own = lines.clone().find(|l| !l.starts_with('>'));
    own.or_else(|| lines.next())
        .map(|l| l.trim_start_matches(['>', ' ']).to_owned())
        .unwrap_or_default()
}

// ---------------------------------------------------------------- drafts

/// The box once a draft has come: his quote kept at the top, and the draft's
/// words under it, which already took in any rough answer he had typed.
pub fn with_draft(asked: &str, drafted: &str) -> String {
    let quote = leading_quote(asked);
    let drafted = drafted.trim();
    if quote.is_empty() {
        drafted.to_owned()
    } else {
        format!("{quote}\n\n{drafted}")
    }
}

/// Where a draft goes when it comes back.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DraftLanding {
    /// Nothing's changed since it was asked for: straight into the box.
    Box(String),
    /// He's typed since: his words stay, and the draft waits to be used.
    Waits(String),
}

/// `asked` is what the draft was asked to answer, `was` the box at the time
/// (an earlier draft of it, for a redraft) and `now` as it is.
pub fn land_draft(asked: &str, was: &str, now: &str, drafted: &str) -> DraftLanding {
    let text = with_draft(asked, drafted);
    if now == was {
        DraftLanding::Box(text)
    } else {
        DraftLanding::Waits(text)
    }
}

/// A comment that comes back to the box (undone, or GitHub said no), before
/// anything typed since.
pub fn put_back(comment: &str, now: &str) -> String {
    match (comment.trim().is_empty(), now.trim().is_empty()) {
        (_, true) => comment.to_owned(),
        (true, false) => now.to_owned(),
        (false, false) => format!("{}\n\n{now}", comment.trim_end()),
    }
}

/// A comment's words for a new thread to work on: the PR, whose comment it
/// is, and what it says.
pub fn thread_prompt(pr: &PrView, a: &PrActivity) -> String {
    let link = a
        .url
        .as_ref()
        .map(|u| format!(" ({u})"))
        .unwrap_or_default();
    let quote = selection_copy::quote(&quotable(&a.body));
    let on = find_said(&pr.activity, |b| activity_key(b) == activity_key(a))
        .and_then(|(_, code)| code)
        .map(|c| format!(" on {} of `{}`", describe_lines(c), c.path))
        .unwrap_or_default();
    format!(
        "{}\n\n{} said{on}{link}:\n\n{quote}\n\n",
        work_prompt(pr).trim_end(),
        a.author
    )
}

// ---------------------------------------------------------------- formatting

/// The box's formatting buttons.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    Bold,
    Italic,
    Code,
    Link,
    Quote,
    List,
}

/// A change to the box: `text` in place of `range`, then `select` (in the
/// changed text) selected.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MarkEdit {
    pub range: Range<usize>,
    pub text: String,
    pub select: Range<usize>,
}

impl MarkEdit {
    pub fn apply(&self, text: &str) -> String {
        format!(
            "{}{}{}",
            &text[..self.range.start],
            self.text,
            &text[self.range.end..]
        )
    }
}

/// What a formatting button does to the selection. Bold, Italic, Code, Quote
/// and List take themselves off again.
pub fn apply_mark(text: &str, selection: Range<usize>, mark: Mark) -> MarkEdit {
    let selection = clip(text, selection);
    match mark {
        Mark::Bold => wrap(text, selection, "**"),
        Mark::Italic => wrap(text, selection, "_"),
        Mark::Code if text[selection.clone()].contains('\n') => fence(text, selection),
        Mark::Code => wrap(text, selection, "`"),
        Mark::Link => link(text, selection),
        Mark::Quote => prefix_lines(text, selection, "> "),
        Mark::List => prefix_lines(text, selection, "- "),
    }
}

fn clip(text: &str, range: Range<usize>) -> Range<usize> {
    let floor = |mut at: usize| {
        at = at.min(text.len());
        while !text.is_char_boundary(at) {
            at -= 1;
        }
        at
    };
    let (a, b) = (floor(range.start), floor(range.end));
    a.min(b)..a.max(b)
}

/// The selection without the spaces at its ends: `** word **` isn't bold.
fn trimmed(text: &str, range: Range<usize>) -> Range<usize> {
    let words = &text[range.clone()];
    let start = range.start + (words.len() - words.trim_start().len());
    let end = start + words.trim().len();
    start..end
}

fn wrap(text: &str, selection: Range<usize>, mark: &str) -> MarkEdit {
    let range = trimmed(text, selection);
    let words = &text[range.clone()];
    let n = mark.len();
    // Already marked, with the marks selected or just outside.
    if words.len() >= 2 * n && words.starts_with(mark) && words.ends_with(mark) {
        let inner = words[n..words.len() - n].to_owned();
        let select = range.start..range.start + inner.len();
        return MarkEdit {
            range,
            text: inner,
            select,
        };
    }
    if text[..range.start].ends_with(mark) && text[range.end..].starts_with(mark) {
        let start = range.start - n;
        return MarkEdit {
            select: start..start + words.len(),
            text: words.to_owned(),
            range: start..range.end + n,
        };
    }
    let start = range.start + n;
    MarkEdit {
        select: start..start + words.len(),
        text: format!("{mark}{words}{mark}"),
        range,
    }
}

fn fence(text: &str, selection: Range<usize>) -> MarkEdit {
    let range = whole_lines(text, selection);
    let words = &text[range.clone()];
    let start = range.start + 4;
    MarkEdit {
        select: start..start + words.len(),
        text: format!("```\n{words}\n```"),
        range,
    }
}

fn link(text: &str, selection: Range<usize>) -> MarkEdit {
    let range = trimmed(text, selection);
    let words = &text[range.clone()];
    // An address selected goes in the brackets, with the words to type.
    if words.starts_with("https://") || words.starts_with("http://") {
        let at = range.start + 1;
        return MarkEdit {
            text: format!("[]({words})"),
            select: at..at,
            range,
        };
    }
    if words.is_empty() {
        let at = range.start + 1;
        return MarkEdit {
            text: "[](url)".into(),
            select: at..at,
            range,
        };
    }
    let at = range.start + words.len() + 3;
    MarkEdit {
        text: format!("[{words}](url)"),
        select: at..at + 3,
        range,
    }
}

fn whole_lines(text: &str, range: Range<usize>) -> Range<usize> {
    let start = text[..range.start].rfind('\n').map_or(0, |i| i + 1);
    // A selection that ends at the start of a line doesn't take that line.
    let end = if range.end > range.start && text[..range.end].ends_with('\n') {
        range.end - 1
    } else {
        range.end
    };
    let end = end.max(start);
    let end = text[end..].find('\n').map_or(text.len(), |i| end + i);
    start..end
}

fn prefix_lines(text: &str, selection: Range<usize>, prefix: &str) -> MarkEdit {
    let caret = selection.is_empty();
    let range = whole_lines(text, selection.clone());
    let lines: Vec<&str> = text[range.clone()].split('\n').collect();
    let marked = lines
        .iter()
        .filter(|l| !l.is_empty())
        .all(|l| l.starts_with(prefix))
        && lines.iter().any(|l| !l.is_empty());
    let changed: Vec<String> = lines
        .iter()
        .map(|l| {
            if marked {
                l.strip_prefix(prefix).unwrap_or(l).to_owned()
            } else if l.is_empty() && lines.len() > 1 {
                // A quote runs on over a blank line; a list has no empty item.
                if prefix == "> " {
                    ">".to_owned()
                } else {
                    String::new()
                }
            } else {
                format!("{prefix}{l}")
            }
        })
        .collect();
    let out = changed.join("\n");
    let select = if caret {
        let at = if marked {
            selection
                .start
                .saturating_sub(prefix.len())
                .max(range.start)
        } else {
            selection.start + prefix.len()
        };
        at..at
    } else {
        range.start..range.start + out.len()
    };
    MarkEdit {
        range,
        text: out,
        select,
    }
}

// ---------------------------------------------------------------- @names

/// The `@name` being typed at `caret`: where it is, and what's typed of it.
pub fn mention_at(text: &str, caret: usize) -> Option<(Range<usize>, String)> {
    let before = text.get(..caret)?;
    let start = before.rfind('@')?;
    let typed = &before[start + 1..];
    let name = typed.len() <= 39
        && typed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    let opens = before[..start]
        .chars()
        .next_back()
        .is_none_or(|c| c.is_whitespace() || matches!(c, '(' | '[' | '>' | '*' | '_'));
    (name && opens).then(|| (start..caret, typed.to_owned()))
}

/// The people on a PR to offer after an `@`: who wrote it and who's said
/// something, the latest first, never a bot or you.
pub fn list_people(pr: &PrView) -> Vec<String> {
    let me = list_said(&pr.activity).find(|a| a.mine).map(|a| &a.author);
    let mut out: Vec<String> = Vec::new();
    let mut said: Vec<&PrActivity> = list_said(&pr.activity).filter(|a| !a.bot).collect();
    said.sort_by_key(|a| parse_ms(&a.at));
    let names = said
        .into_iter()
        .rev()
        .map(|a| &a.author)
        .chain([&pr.author]);
    for name in names {
        if !name.is_empty() && Some(name) != me && !out.contains(name) {
            out.push(name.clone());
        }
    }
    out
}

/// The people whose names go with what's typed, ones it starts first. None
/// once it's a whole name and nobody else's.
pub fn suggest_people(people: &[String], typed: &str) -> Vec<String> {
    let typed = typed.to_lowercase();
    let (mut starts, mut has) = (Vec::new(), Vec::new());
    for name in people {
        let low = name.to_lowercase();
        if low.starts_with(&typed) {
            starts.push(name.clone());
        } else if low.contains(&typed) {
            has.push(name.clone());
        }
    }
    starts.extend(has);
    starts.truncate(6);
    if starts.len() == 1 && starts[0].to_lowercase() == typed {
        starts.clear();
    }
    starts
}

// ---------------------------------------------------------------- order

/// Which way Activity runs, one setting for every PR.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivitySort {
    #[default]
    Oldest,
    Newest,
}

impl ActivitySort {
    pub fn title(self) -> &'static str {
        match self {
            ActivitySort::Oldest => "Oldest first",
            ActivitySort::Newest => "Newest first",
        }
    }

    pub fn other(self) -> ActivitySort {
        match self {
            ActivitySort::Oldest => ActivitySort::Newest,
            ActivitySort::Newest => ActivitySort::Oldest,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            ActivitySort::Oldest => "oldest",
            ActivitySort::Newest => "newest",
        }
    }
}

/// The rows in the order they're drawn. They're grouped in time order first
/// and turned round after, so a bot's run is the same run, under the same
/// key, either way.
pub fn order_rows(mut rows: Vec<ActivityRow>, sort: ActivitySort) -> Vec<ActivityRow> {
    if sort == ActivitySort::Newest {
        rows.reverse();
    }
    rows
}

/// The latest of a row's entries.
fn latest<'a>(row: &ActivityRow, activity: &'a [PrActivity]) -> Option<&'a PrActivity> {
    match row {
        ActivityRow::Full(i) => activity.get(*i),
        ActivityRow::Folded(run) => run.last().and_then(|i| activity.get(*i)),
    }
}

/// Which row, as drawn, the "New since you last looked" line goes above:
/// the first new one with the oldest first, or the first already seen with
/// the newest first. None on a first look, with nothing new, or with nothing
/// seen to part it from. What you wrote yourself isn't new.
pub fn place_new_line(
    rows: &[ActivityRow],
    activity: &[PrActivity],
    seen: Option<i64>,
    sort: ActivitySort,
) -> Option<usize> {
    seen?;
    let is_new = |row: &ActivityRow| latest(row, activity).is_some_and(|a| is_new(a, seen));
    match sort {
        ActivitySort::Oldest => rows.iter().position(is_new),
        ActivitySort::Newest => rows
            .iter()
            .rposition(is_new)
            .map(|i| i + 1)
            .filter(|i| *i < rows.len()),
    }
}

/// The line's words, which say what's on the far side of it.
pub fn new_line_words(sort: ActivitySort) -> &'static str {
    match sort {
        ActivitySort::Oldest => "New since you last looked",
        ActivitySort::Newest => "Older than this, you have seen",
    }
}

/// How far a look at a PR has got: its latest entry's time (or when it was
/// opened, with none), rather than the clock's, so a comment made while it
/// was open and not read yet still counts as new next time. None when the
/// comments on code couldn't be read: he hasn't seen those.
pub fn seen_up_to(pr: &PrView) -> Option<i64> {
    if pr.lines_error.is_some() {
        return None;
    }
    list_said(&pr.activity)
        .filter_map(|a| parse_ms(&a.at))
        .max()
        .or_else(|| parse_ms(&pr.created_at))
}

// ---------------------------------------------------------------- reactions

/// GitHub's reactions, in its order: what the API calls each, how it's drawn
/// and what it's called.
pub const REACTIONS: [(&str, &str, &str); 8] = [
    ("THUMBS_UP", "👍", "Thumbs up"),
    ("THUMBS_DOWN", "👎", "Thumbs down"),
    ("LAUGH", "😄", "Laugh"),
    ("HOORAY", "🎉", "Hooray"),
    ("CONFUSED", "😕", "Confused"),
    ("HEART", "❤️", "Heart"),
    ("ROCKET", "🚀", "Rocket"),
    ("EYES", "👀", "Eyes"),
];

/// (how it's drawn, what it's called), for one this app knows.
pub fn reaction_look(content: &str) -> Option<(&'static str, &'static str)> {
    REACTIONS
        .iter()
        .find(|(id, _, _)| *id == content)
        .map(|(_, emoji, name)| (*emoji, *name))
}

/// A comment's reactions with yours on or off, in GitHub's order, without
/// any nobody's left on it.
pub fn with_reaction(reactions: &[PrReaction], content: &str, on: bool) -> Vec<PrReaction> {
    let mut out = reactions.to_vec();
    match out.iter_mut().find(|r| r.content == content) {
        Some(r) if r.mine != on => {
            r.mine = on;
            r.count = if on {
                r.count + 1
            } else {
                r.count.saturating_sub(1)
            };
        }
        Some(_) => {}
        None if on => out.push(PrReaction {
            content: content.to_owned(),
            count: 1,
            mine: true,
        }),
        None => {}
    }
    out.retain(|r| r.count > 0);
    out.sort_by_key(|r| {
        REACTIONS
            .iter()
            .position(|(id, _, _)| *id == r.content)
            .unwrap_or(REACTIONS.len())
    });
    out
}

// ---------------------------------------------------------------- kept

/// What a draft reads: the PR and the thread it's open beside, or the PR
/// alone. The thread is private and the comment isn't, hence the switch.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DraftReads {
    #[default]
    Thread,
    Pr,
}

/// Whose comment is being answered.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyTo {
    /// `pr_activity::activity_key`, for the card's outline.
    #[serde(default)]
    pub key: String,
    /// GitHub's id, for the draft to read it by.
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub author: String,
    /// The thread on a line of code it goes under, by GitHub's id. None is an
    /// ordinary comment on the PR, whoever it answers.
    #[serde(default)]
    pub thread: Option<String>,
    /// Where that is, "upload.ts:42", for over the box.
    #[serde(default)]
    pub place: Option<String>,
}

impl ReplyTo {
    /// To the comment under `key`. One on a line of code goes under it there.
    pub fn comment(activity: &[PrActivity], key: &str) -> Option<ReplyTo> {
        let (a, code) = find_said(activity, |a| activity_key(a) == key)?;
        let code = code.filter(|c| c.can_reply);
        Some(ReplyTo {
            key: key.to_owned(),
            id: a.id.clone(),
            author: a.author.clone(),
            thread: code.map(|c| c.thread.clone()),
            place: code.map(short_place),
        })
    }

    /// Reply on a thread: to the last one there who isn't you.
    pub fn thread(activity: &[PrActivity], thread: &str) -> Option<ReplyTo> {
        let a = find_thread(activity, thread)?;
        let last = a.replies.iter().rev().find(|r| !r.mine).unwrap_or(a);
        ReplyTo::comment(activity, &activity_key(last))
    }
}

/// Who the box answers once a comment's quoted in it. With words in it
/// already it goes where it was going: a second quote never moves them from a
/// line of code to the PR, or to another line, without being told to.
pub fn retarget(was: Option<ReplyTo>, quoted: Option<ReplyTo>, empty: bool) -> Option<ReplyTo> {
    let place = |to: &Option<ReplyTo>| to.as_ref().and_then(|t| t.thread.clone());
    if quoted.is_none() || (!empty && place(&was) != place(&quoted)) {
        was
    } else {
        quoted
    }
}

/// One of your own comments being changed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditingComment {
    pub id: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub text: String,
}

/// A comment GitHub was asked to take, with no answer yet that settles it: it
/// may be up already, so it's never offered again without saying so.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Going {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub images: Vec<String>,
    /// When it was asked, in ms.
    #[serde(default)]
    pub at: i64,
    /// The thread on a line of code it was for.
    #[serde(default)]
    pub thread: Option<String>,
}

/// How far this computer's clock and GitHub's may be apart. Short, so the
/// same words said a minute before aren't taken for this comment.
const CLOCKS_APART_MS: i64 = 5_000;

impl Going {
    /// It's among the comments read from GitHub since: yours, no older than
    /// the asking, and starting with its words (pictures go after them).
    pub fn went_through(&self, activity: &[PrActivity]) -> bool {
        let same = |s: &str| s.replace("\r\n", "\n").trim().to_owned();
        let words = same(&self.text);
        let there: Vec<&PrActivity> = match &self.thread {
            Some(thread) => find_thread(activity, thread)
                .map(|a| a.replies.iter().collect())
                .unwrap_or_default(),
            None => activity.iter().filter(|a| a.kind == "comment").collect(),
        };
        there.into_iter().any(|a| {
            a.mine
                && parse_ms(&a.at).is_some_and(|at| at >= self.at - CLOCKS_APART_MS)
                && same(&a.body).starts_with(&words)
        })
    }

    /// What's in the box besides it, or None if it isn't there any more.
    pub fn taken_out_of(&self, text: &str) -> Option<String> {
        text.trim_start()
            .strip_prefix(self.text.trim())
            .map(|rest| rest.trim_start().to_owned())
    }
}

/// A comment not sent yet.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeptReply {
    #[serde(default)]
    pub text: String,
    /// The runner's own copies, as `media.import` answered them.
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub to: Option<ReplyTo>,
    #[serde(default)]
    pub edit: Option<EditingComment>,
    /// Your words from before the draft in the box, the draft as it landed,
    /// and one kept to one side.
    #[serde(default)]
    pub before_draft: Option<String>,
    #[serde(default)]
    pub drafted: Option<String>,
    #[serde(default)]
    pub spare_draft: Option<String>,
    /// It may have gone already.
    #[serde(default)]
    pub going: Option<Going>,
    /// Comments for somewhere else than what's in the box, put to one side
    /// (`join`), each with where it goes.
    #[serde(default)]
    pub aside: Vec<KeptReply>,
}

impl KeptReply {
    pub fn is_empty(&self) -> bool {
        !self.has_words()
            && self.edit.is_none()
            && self.before_draft.is_none()
            && self.spare_draft.is_none()
            && self.aside.is_empty()
    }

    pub fn has_words(&self) -> bool {
        !self.text.trim().is_empty() || !self.images.is_empty()
    }

    /// It has words to go back to: its own, those from before a draft, or a
    /// draft not used yet.
    pub fn is_worth_keeping(&self) -> bool {
        let drafts = [&self.before_draft, &self.spare_draft];
        self.has_words() || drafts.into_iter().flatten().any(|d| !d.trim().is_empty())
    }

    fn thread(&self) -> Option<&str> {
        self.to.as_ref().and_then(|to| to.thread.as_deref())
    }

    /// Takes in a comment that's come back (undone, or GitHub said no),
    /// before anything typed since. One that was going somewhere else than
    /// what's here is given back instead: two comments for two places are
    /// never made into one, as half of it would be posted in the wrong place.
    /// Nor is one joined to words that may be on GitHub already, which are
    /// looked for at the start of the box (`Going::taken_out_of`).
    pub fn join(&mut self, back: KeptReply) -> Option<KeptReply> {
        let same = self.thread() == back.thread();
        if self.has_words() {
            if !same || self.going.is_some() {
                return Some(back);
            }
            self.to = back.to.or(self.to.take());
        } else if self.to.is_none() || same {
            self.to = back.to;
        } else {
            // Reply was pressed on another line, with nothing typed yet.
            return Some(back);
        }
        self.text = put_back(&back.text, &self.text);
        self.images.splice(0..0, back.images);
        self.going = back.going.or(self.going.take());
        None
    }

    /// Where it goes, for the line that says it's been put to one side.
    pub fn describe_aside(&self) -> String {
        let place = self.to.as_ref().and_then(|to| to.place.as_ref());
        let what = match (place, self.has_words()) {
            (Some(place), true) => format!("Your reply on {place} is kept here"),
            (Some(place), false) => format!("A draft for {place} is kept here"),
            (None, true) => "Your comment on the PR is kept here".to_owned(),
            (None, false) => "A draft for the PR is kept here".to_owned(),
        };
        if self.going.is_some() {
            format!("{what}. It may already be on GitHub")
        } else {
            what
        }
    }
}

/// Takes out of the comments put to one side any that GitHub has after all.
/// Whether it did.
pub fn settle_aside(aside: &mut Vec<KeptReply>, activity: &[PrActivity]) -> bool {
    let mut settled = false;
    for kept in aside.iter_mut() {
        let Some(going) = kept.going.take_if(|g| g.went_through(activity)) else {
            continue;
        };
        settled = true;
        if let Some(rest) = going.taken_out_of(&kept.text) {
            kept.text = rest;
            kept.images.retain(|i| !going.images.contains(i));
        }
    }
    aside.retain(KeptReply::is_worth_keeping);
    settled
}

/// How many PRs' last looks are kept: the oldest go past this.
const SEEN_KEPT: usize = 1000;

/// The reply box's file (`desktop-pr-replies.json`): the settings, when each
/// PR was last looked at, and the comments not sent. A field that doesn't
/// read is left at its default, never losing the rest.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct KeptReplies {
    pub sort: ActivitySort,
    pub reads: DraftReads,
    pub seen: BTreeMap<String, i64>,
    pub drafts: BTreeMap<String, KeptReply>,
}

impl KeptReplies {
    pub fn parse(data: &[u8]) -> KeptReplies {
        let value: serde_json::Value = serde_json::from_slice(data).unwrap_or_default();
        fn field<T: Default + serde::de::DeserializeOwned>(v: &serde_json::Value, key: &str) -> T {
            v.get(key)
                .and_then(|v| T::deserialize(v).ok())
                .unwrap_or_default()
        }
        KeptReplies {
            sort: field(&value, "sort"),
            reads: field(&value, "reads"),
            seen: field(&value, "seen"),
            drafts: field(&value, "drafts"),
        }
    }

    pub fn set_draft(&mut self, url: &str, draft: KeptReply) {
        if draft.is_empty() {
            self.drafts.remove(url);
        } else {
            self.drafts.insert(url.to_owned(), draft);
        }
    }

    /// Moves a PR's last look on, never back.
    pub fn mark_seen(&mut self, url: &str, up_to: i64) {
        let at = self.seen.entry(url.to_owned()).or_insert(up_to);
        *at = (*at).max(up_to);
        while self.seen.len() > SEEN_KEPT {
            let oldest = self
                .seen
                .iter()
                .filter(|(k, _)| *k != url)
                .min_by_key(|(_, at)| **at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => self.seen.remove(&k),
                None => break,
            };
        }
    }
}

/// Reactions pressed and not answered yet, by comment and reaction: which way
/// each was turned.
pub type PendingReactions = HashMap<(String, String), bool>;

/// An entry's reactions as drawn: GitHub's, with what's been pressed since.
pub fn shown_reactions(a: &PrActivity, pending: &PendingReactions) -> Vec<PrReaction> {
    let Some(id) = &a.id else {
        return a.reactions.clone();
    };
    REACTIONS
        .iter()
        .filter_map(|(content, _, _)| {
            let on = pending.get(&(id.clone(), (*content).to_owned()))?;
            Some((*content, *on))
        })
        .fold(a.reactions.clone(), |now, (content, on)| {
            with_reaction(&now, content, on)
        })
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "a test: a panic is its failure, with the line"
)]
mod tests {
    use super::*;
    use crate::pr_activity::list_activity_rows;
    use crate::pr_code::ActivityFilter;

    fn gaps(text: &str) -> Vec<&str> {
        find_gaps(text).into_iter().map(|r| &text[r]).collect()
    }

    #[test]
    fn a_gap_is_words_in_square_brackets() {
        assert_eq!(
            gaps("Happy to. [only a test, or one of the 12?] Cheers [who?]"),
            ["[only a test, or one of the 12?]", "[who?]"]
        );
        assert_eq!(gaps("[é ü]"), ["[é ü]"]);
        assert_eq!(gaps("[a [b] c]"), ["[a [b] c]"]);
    }

    #[test]
    fn links_boxes_code_and_quotes_are_not_gaps() {
        for text in [
            "[docs](https://x.dev)",
            "[docs][ref]\n\n[ref]: https://x.dev",
            "See [docs].\n\n[docs]: https://x.dev",
            "![a shot](https://x.dev/a.png)",
            "- [ ] one\n- [x] two\n- [X] three",
            "A note[^one] and [1]",
            "> [!NOTE]\n> [what he wrote]",
            "[!NOTE]",
            "`[code]` and ``[a ` b]``",
            "```\n[code]\n```",
            "~~~\n[code]\n```\n[still]\n~~~",
            "list[index] and \\[not this\\]",
            "[never shut",
        ] {
            assert_eq!(gaps(text), Vec::<&str>::new(), "{text:?}");
        }
        assert_eq!(gaps("```\n[code]\n```\n[gap here]"), ["[gap here]"]);
    }

    #[test]
    fn gaps_in_words() {
        assert_eq!(describe_gaps(0), None);
        assert_eq!(describe_gaps(1).unwrap(), "1 gap to fill in");
        assert_eq!(describe_gaps(3).unwrap(), "3 gaps to fill in");
    }

    #[test]
    fn a_quote_goes_after_what_is_there() {
        assert_eq!(add_quote("", "Hi\nthere").unwrap(), "> Hi\n> there\n\n");
        assert_eq!(add_quote("Yes.\n", "Hi").unwrap(), "Yes.\n\n> Hi\n\n");
        assert_eq!(add_quote("Yes.", "  "), None);
    }

    #[test]
    fn a_whole_comment_quotes_without_its_padding() {
        assert_eq!(
            quotable("<!-- bot -->\nOne issue.\n\n\n<details><summary>More</summary>\n\nLots\n</details>\n\nBye"),
            "One issue.\n\nBye"
        );
        assert_eq!(quotable("<!-- never shut"), "<!-- never shut");
        let only = "<details><summary>All</summary>\n\nx\n</details>";
        assert_eq!(quotable(only), only);
    }

    #[test]
    fn a_draft_goes_under_the_quote() {
        let asked = "> One?\n> Two?\n\nyep both";
        assert_eq!(leading_quote(asked), "> One?\n> Two?");
        assert_eq!(leading_quote("Hi\n> One?"), "");
        assert_eq!(leading_quote("> One\n\n> Two\n\nyes"), "> One\n\n> Two");
        assert_eq!(
            with_draft(asked, "Yes, both.\n"),
            "> One?\n> Two?\n\nYes, both."
        );
        assert_eq!(with_draft("yep", "Yes."), "Yes.");
    }

    #[test]
    fn a_draft_never_lands_on_words_typed_since() {
        assert_eq!(
            land_draft("yep", "Yep!", "Yep!", "Yes."),
            DraftLanding::Box("Yes.".into())
        );
        assert_eq!(
            land_draft("yep", "yep", "yep, and", "Yes."),
            DraftLanding::Waits("Yes.".into())
        );
    }

    #[test]
    fn a_comment_comes_back_before_what_was_typed_since() {
        assert_eq!(put_back("One", ""), "One");
        assert_eq!(put_back("One\n", "Two"), "One\n\nTwo");
        assert_eq!(put_back("", "Two"), "Two");
    }

    #[test]
    fn the_shut_box_says_the_answer_not_the_quote() {
        assert_eq!(first_words("> He said\n\nI say\nmore"), "I say");
        assert_eq!(first_words("> He said\n\n"), "He said");
        assert_eq!(first_words(" \n"), "");
    }

    /// The box after a button, with the selection between `|`s, as given.
    fn mark(marked: &str, mark: Mark) -> String {
        let a = marked.find('|').unwrap();
        let b = marked.rfind('|').unwrap();
        let text = marked.replace('|', "");
        let end = if a == b { a } else { b - 1 };
        let edit = apply_mark(&text, a..end, mark);
        let mut out = edit.apply(&text);
        if edit.select.is_empty() {
            out.insert(edit.select.start, '|');
        } else {
            out.insert(edit.select.end, '|');
            out.insert(edit.select.start, '|');
        }
        out
    }

    #[test]
    fn marks_wrap_the_selection_and_come_off_again() {
        assert_eq!(mark("a |b| c", Mark::Bold), "a **|b|** c");
        assert_eq!(mark("a **|b|** c", Mark::Bold), "a |b| c");
        assert_eq!(mark("a |**b**| c", Mark::Bold), "a |b| c");
        assert_eq!(mark("a |b |c", Mark::Italic), "a _|b|_ c");
        assert_eq!(mark("a |", Mark::Code), "a `|`");
        assert_eq!(mark("|é|", Mark::Code), "`|é|`");
        assert_eq!(mark("|a\nb|", Mark::Code), "```\n|a\nb|\n```");
    }

    #[test]
    fn a_link_selects_what_is_still_to_type() {
        assert_eq!(mark("see |this|", Mark::Link), "see [this](|url|)");
        assert_eq!(mark("|https://x.dev|", Mark::Link), "[|](https://x.dev)");
        assert_eq!(mark("|", Mark::Link), "[|](url)");
    }

    #[test]
    fn quote_and_list_take_whole_lines() {
        assert_eq!(mark("a\nb|c\nd|e", Mark::List), "a\n|- bc\n- de|");
        assert_eq!(mark("|- a\n- b|", Mark::List), "|a\nb|");
        assert_eq!(mark("|a\n\nb|", Mark::Quote), "|> a\n>\n> b|");
        assert_eq!(mark("|a\n|b", Mark::List), "|- a|\nb");
        assert_eq!(mark("ab|", Mark::Quote), "> ab|");
        assert_eq!(mark("> ab|", Mark::Quote), "ab|");
        assert_eq!(mark("|", Mark::List), "- |");
    }

    #[test]
    fn a_name_is_offered_while_it_is_typed() {
        assert_eq!(mention_at("hi @se", 6), Some((3..6, "se".into())));
        assert_eq!(mention_at("@", 1), Some((0..1, String::new())));
        assert_eq!(mention_at("me@x", 4), None);
        assert_eq!(mention_at("@se th", 6), None);
        let people = ["sethconvex".to_owned(), "josette".to_owned()];
        assert_eq!(suggest_people(&people, "SE"), ["sethconvex", "josette"]);
        assert!(suggest_people(&people, "josette").is_empty());
        assert!(suggest_people(&people, "zz").is_empty());
    }

    fn entry(author: &str, bot: bool, mine: bool, at: &str) -> PrActivity {
        serde_json::from_value(serde_json::json!({
            "kind": "comment", "author": author, "body": "x", "at": at,
            "bot": bot, "mine": mine, "id": format!("id-{at}"),
        }))
        .unwrap()
    }

    fn pr(activity: Vec<PrActivity>) -> PrView {
        let mut pr: PrView = serde_json::from_value(serde_json::json!({
            "url": "https://github.com/a/b/pull/1", "number": 1, "title": "T",
            "author": "ann", "createdAt": "2026-12-01T00:00:00Z",
        }))
        .unwrap();
        pr.activity = activity;
        pr
    }

    const SEEN: &str = "2026-12-02T00:00:00Z";

    #[test]
    fn newest_first_keeps_runs_and_their_keys() {
        let activity = vec![
            entry("ann", false, false, "2026-12-01T00:00:00Z"),
            entry("bot", true, false, "2026-12-02T00:00:00Z"),
            entry("bot", true, false, "2026-12-03T00:00:00Z"),
        ];
        let rows = list_activity_rows(&activity, ActivityFilter::Everything, None);
        let turned = order_rows(rows.clone(), ActivitySort::Newest);
        assert_eq!(turned[0], ActivityRow::Folded(vec![1, 2]));
        assert_eq!(turned[0].key(&activity), rows[1].key(&activity));
        assert_eq!(order_rows(rows.clone(), ActivitySort::Oldest), rows);
        assert_eq!(ActivitySort::Oldest.other().other(), ActivitySort::Oldest);
    }

    #[test]
    fn the_new_line_parts_new_from_seen_either_way() {
        let activity = vec![
            entry("ann", false, false, "2026-12-01T00:00:00Z"),
            entry("me", false, true, "2026-12-03T00:00:00Z"),
            entry("bob", false, false, "2026-12-04T00:00:00Z"),
        ];
        let seen = parse_ms(SEEN);
        let rows = list_activity_rows(&activity, ActivityFilter::Everything, None);
        let line = |sort, seen| {
            let rows = order_rows(rows.clone(), sort);
            place_new_line(&rows, &activity, seen, sort)
        };
        assert_eq!(line(ActivitySort::Oldest, seen), Some(2));
        assert_eq!(line(ActivitySort::Newest, seen), Some(1));
        // A first look, and nothing new.
        assert_eq!(line(ActivitySort::Oldest, None), None);
        let late = parse_ms("2026-12-05T00:00:00Z");
        assert_eq!(line(ActivitySort::Oldest, late), None);
        assert_eq!(line(ActivitySort::Newest, late), None);
        // All of it new: no seen ones to put the line above.
        let early = parse_ms("2026-11-01T00:00:00Z");
        assert_eq!(line(ActivitySort::Oldest, early), Some(0));
        assert_eq!(line(ActivitySort::Newest, early), None);
    }

    #[test]
    fn only_your_own_comment_since_is_not_new() {
        let activity = vec![
            entry("ann", false, false, "2026-12-01T00:00:00Z"),
            entry("me", false, true, "2026-12-03T00:00:00Z"),
        ];
        let rows = list_activity_rows(&activity, ActivityFilter::Everything, None);
        assert_eq!(
            place_new_line(&rows, &activity, parse_ms(SEEN), ActivitySort::Oldest),
            None
        );
    }

    #[test]
    fn a_look_gets_as_far_as_the_latest_entry() {
        assert_eq!(seen_up_to(&pr(vec![])), parse_ms("2026-12-01T00:00:00Z"));
        let one = pr(vec![entry("bob", false, false, "2026-12-04T00:00:00Z")]);
        assert_eq!(seen_up_to(&one), parse_ms("2026-12-04T00:00:00Z"));
        let mut kept = KeptReplies::default();
        kept.mark_seen("u", 5);
        kept.mark_seen("u", 3);
        assert_eq!(kept.seen["u"], 5);
    }

    #[test]
    fn people_are_the_others_on_the_pr() {
        let view = pr(vec![
            entry("bob", false, false, "2026-12-01T00:00:00Z"),
            entry("me", false, true, "2026-12-02T00:00:00Z"),
            entry("bot", true, false, "2026-12-03T00:00:00Z"),
            entry("cat", false, false, "2026-12-04T00:00:00Z"),
        ]);
        assert_eq!(list_people(&view), ["cat", "bob", "ann"]);
    }

    fn reaction(content: &str, count: u64, mine: bool) -> PrReaction {
        PrReaction {
            content: content.into(),
            count,
            mine,
        }
    }

    #[test]
    fn reactions_go_on_and_off() {
        let on = with_reaction(&[reaction("HEART", 2, false)], "THUMBS_UP", true);
        assert_eq!(
            on,
            [reaction("THUMBS_UP", 1, true), reaction("HEART", 2, false)]
        );
        assert_eq!(
            with_reaction(&on, "THUMBS_UP", false),
            [reaction("HEART", 2, false)]
        );
        // On when it's on already changes nothing.
        assert_eq!(with_reaction(&on, "THUMBS_UP", true), on);
        let mut a = entry("bob", false, false, SEEN);
        let pending: PendingReactions = [((a.id.clone().unwrap(), "EYES".to_owned()), true)].into();
        assert_eq!(shown_reactions(&a, &pending), [reaction("EYES", 1, true)]);
        a.id = None;
        assert!(shown_reactions(&a, &pending).is_empty());
    }

    #[test]
    fn the_file_reads_back_and_forgives() {
        let mut kept = KeptReplies {
            sort: ActivitySort::Newest,
            reads: DraftReads::Pr,
            ..Default::default()
        };
        kept.mark_seen("u", 5);
        kept.set_draft(
            "u",
            KeptReply {
                text: "Hi".into(),
                ..Default::default()
            },
        );
        let data = serde_json::to_vec(&kept).unwrap();
        assert_eq!(KeptReplies::parse(&data), kept);
        kept.set_draft("u", KeptReply::default());
        assert!(kept.drafts.is_empty());
        let odd = KeptReplies::parse(br#"{"sort":"sideways","seen":{"u":7}}"#);
        assert_eq!((odd.sort, odd.seen["u"]), (ActivitySort::Oldest, 7));
        assert_eq!(KeptReplies::parse(b"not json"), KeptReplies::default());
    }

    #[test]
    fn a_comment_that_may_have_gone_is_looked_for() {
        let going = Going {
            text: "Works for me.".into(),
            at: parse_ms("2026-12-03T00:00:00Z").unwrap(),
            ..Default::default()
        };
        let mut mine = entry("me", false, true, "2026-12-03T00:00:02Z");
        mine.body = "Works for me.\r\n\r\n![Picture 1](https://x.dev/1)".into();
        assert!(going.went_through(std::slice::from_ref(&mine)));
        // The same words from before, someone else's, or other words.
        let mut early = mine.clone();
        early.at = "2026-12-02T23:59:00Z".into();
        let mut theirs = mine.clone();
        theirs.mine = false;
        let mut other = mine;
        other.body = "Not yet.".into();
        assert!(!going.went_through(&[early, theirs, other]));
        assert_eq!(going.taken_out_of("Works for me.").unwrap(), "");
        assert_eq!(
            going.taken_out_of("Works for me.\n\nAnd this").unwrap(),
            "And this"
        );
        assert_eq!(going.taken_out_of("Changed"), None);
    }

    /// Bob's comment on a line of code, with my reply to it.
    fn on_line(reply: PrActivity) -> PrActivity {
        let mut a = entry("bob", false, false, "2026-12-01T00:00:00Z");
        a.kind = "line".into();
        let code = serde_json::json!({ "thread": "PRRT_1", "path": "src/a.ts", "line": 4, "canReply": true });
        a.code = Some(serde_json::from_value(code).unwrap());
        a.replies = vec![PrActivity {
            kind: "line".into(),
            ..reply
        }];
        a
    }

    #[test]
    fn a_reply_on_a_line_goes_under_it_and_answers_whoever_spoke_last() {
        let mine = entry("me", false, true, "2026-12-03T00:00:00Z");
        let activity = [on_line(mine)];
        let to = ReplyTo::thread(&activity, "PRRT_1").unwrap();
        assert_eq!(
            (to.author.as_str(), to.place.as_deref()),
            ("bob", Some("a.ts:4"))
        );
        assert_eq!(to.thread.as_deref(), Some("PRRT_1"));
        // Locked: nothing can go there, so it's an ordinary comment.
        let mut locked = activity;
        locked[0].code.as_mut().unwrap().can_reply = false;
        assert_eq!(ReplyTo::thread(&locked, "PRRT_1").unwrap().thread, None);
    }

    #[test]
    fn a_second_quote_never_moves_what_is_typed_somewhere_else() {
        let to = |thread: Option<&str>, author: &str| {
            Some(ReplyTo {
                author: author.into(),
                thread: thread.map(str::to_owned),
                ..Default::default()
            })
        };
        let (line, other, pr) = (to(Some("1"), "bob"), to(Some("2"), "cat"), to(None, "ann"));
        assert_eq!(retarget(line.clone(), other.clone(), false), line);
        assert_eq!(retarget(line.clone(), pr.clone(), false), line);
        assert_eq!(retarget(pr.clone(), line.clone(), false), pr);
        assert_eq!(retarget(None, line.clone(), false), None);
        assert_eq!(
            retarget(pr.clone(), to(None, "dan"), false),
            to(None, "dan")
        );
        // Nothing typed yet: it answers whoever's quoted.
        assert_eq!(retarget(pr, other.clone(), true), other);
        assert_eq!(retarget(line.clone(), None, true), line);
    }

    fn unsent(text: &str, thread: Option<&str>) -> KeptReply {
        KeptReply {
            text: text.into(),
            to: thread.map(|t| ReplyTo {
                thread: Some(t.into()),
                place: Some(format!("{t}.ts:4")),
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[test]
    fn a_comment_that_comes_back_never_joins_one_for_somewhere_else() {
        // The same place: before what's been typed since.
        let mut now = unsent("Two", Some("a"));
        assert_eq!(now.join(unsent("One", Some("a"))), None);
        assert_eq!(now, unsent("One\n\nTwo", Some("a")));
        // Another line, or the PR: each keeps its own.
        for (here, back) in [(Some("a"), Some("b")), (Some("a"), None), (None, Some("b"))] {
            let mut now = unsent("Two", here);
            assert_eq!(now.join(unsent("One", back)), Some(unsent("One", back)));
            assert_eq!(now, unsent("Two", here));
        }
        // An empty box takes where it was going with it, the PR too.
        let mut now = unsent("", None);
        assert_eq!(now.join(unsent("One", Some("a"))), None);
        assert_eq!(now, unsent("One", Some("a")));
        // Reply pressed on a line and nothing typed: what he types is for there.
        let mut now = unsent("", Some("a"));
        assert_eq!(now.join(unsent("One", None)), Some(unsent("One", None)));
        assert_eq!(now, unsent("", Some("a")));
    }

    #[test]
    fn a_comment_never_goes_before_one_that_may_be_on_github_already() {
        let mut now = unsent("A", None);
        now.going = Some(Going {
            text: "A".into(),
            ..Default::default()
        });
        let was = now.clone();
        assert_eq!(now.join(unsent("B", None)), Some(unsent("B", None)));
        assert_eq!(now, was);
    }

    #[test]
    fn a_draft_with_no_words_in_the_box_is_still_worth_keeping() {
        let mut kept = unsent("", Some("a"));
        kept.before_draft = Some(" ".into());
        assert!(!kept.is_worth_keeping());
        kept.spare_draft = Some("Fixed in the last push.".into());
        assert!(kept.is_worth_keeping());
        assert_eq!(kept.describe_aside(), "A draft for a.ts:4 is kept here");
    }

    #[test]
    fn a_comment_put_to_one_side_is_kept_and_goes_once_github_has_it() {
        let mut mine = entry("me", false, true, "2026-12-03T00:00:02Z");
        mine.body = "Fixed.".into();
        let mut kept = unsent("Fixed.", Some("PRRT_1"));
        assert_eq!(
            kept.describe_aside(),
            "Your reply on PRRT_1.ts:4 is kept here"
        );
        kept.going = Some(Going {
            text: "Fixed.".into(),
            at: parse_ms("2026-12-03T00:00:00Z").unwrap(),
            thread: Some("PRRT_1".into()),
            ..Default::default()
        });
        assert!(kept
            .describe_aside()
            .ends_with("It may already be on GitHub"));
        let mut file = KeptReplies::default();
        file.set_draft(
            "u",
            KeptReply {
                aside: vec![kept.clone()],
                ..Default::default()
            },
        );
        let read = KeptReplies::parse(&serde_json::to_vec(&file).unwrap());
        assert_eq!(read.drafts["u"].aside, [kept.clone()]);

        let mut aside = vec![kept, unsent("Other", None)];
        assert!(!settle_aside(&mut aside, &[]));
        assert!(settle_aside(&mut aside, &[on_line(mine)]));
        assert_eq!(aside, [unsent("Other", None)]);
    }

    #[test]
    fn a_reply_that_may_have_gone_is_looked_for_on_its_line() {
        let mut mine = entry("me", false, true, "2026-12-03T00:00:02Z");
        mine.body = "Fixed.".into();
        let mut going = Going {
            text: "Fixed.".into(),
            at: parse_ms("2026-12-03T00:00:00Z").unwrap(),
            thread: Some("PRRT_1".into()),
            ..Default::default()
        };
        assert!(going.went_through(&[on_line(mine.clone())]));
        // The same words on the PR itself aren't this reply, nor the other way.
        assert!(!going.went_through(std::slice::from_ref(&mine)));
        going.thread = None;
        assert!(!going.went_through(&[on_line(mine)]));
    }

    #[test]
    fn a_reply_counts_as_read_and_its_writer_can_be_named() {
        let activity = vec![
            on_line(entry("cat", false, false, "2026-12-06T00:00:00Z")),
            entry("dan", false, false, "2026-12-04T00:00:00Z"),
        ];
        let view = pr(activity);
        assert_eq!(seen_up_to(&view), parse_ms("2026-12-06T00:00:00Z"));
        assert_eq!(list_people(&view), ["cat", "dan", "bob", "ann"]);
        let said = thread_prompt(&view, &view.activity[0].replies[0]);
        assert!(said.contains("cat said on line 4 of `src/a.ts`:"), "{said}");
    }

    #[test]
    fn a_thread_about_a_comment_says_whose() {
        let mut a = entry("bob", false, false, SEEN);
        a.body = "Fix this".into();
        a.url = Some("https://github.com/a/b/pull/1#issuecomment-2".into());
        assert_eq!(
            thread_prompt(&pr(vec![]), &a),
            "Pull request https://github.com/a/b/pull/1 (\"T\" by ann).\n\nbob said (https://github.com/a/b/pull/1#issuecomment-2):\n\n> Fix this\n\n"
        );
    }
}
