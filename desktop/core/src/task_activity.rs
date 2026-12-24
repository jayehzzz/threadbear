//! A task's activity read as sentences on a timeline: who did it (the model,
//! for an agent), what they did with a verb, and a change and the comment
//! the same turn left joined into one entry.
//!
//! The runner writes each change as short parts joined by " · "
//! (runner/src/task-activity.ts, `listTaskChanges`); this reads those parts
//! back, so entries written before the model was recorded read the same way.
use crate::composer::model_title;
use crate::project_tasks::{Priority, Status};

/// What a part's highlighted value is, for its colour.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tone {
    Status(Status),
    Priority(Priority),
    Date,
    Plain,
}

/// One change in words: "moved this to" [Waiting] "from To do".
#[derive(Clone, Debug, PartialEq)]
pub struct Phrase {
    pub verb: String,
    pub value: Option<(String, Tone)>,
    pub rest: Option<String>,
}

impl Phrase {
    fn said(verb: impl Into<String>) -> Self {
        Self {
            verb: verb.into(),
            value: None,
            rest: None,
        }
    }

    fn with(verb: impl Into<String>, value: impl Into<String>, tone: Tone) -> Self {
        Self {
            verb: verb.into(),
            value: Some((value.into(), tone)),
            rest: None,
        }
    }

    fn from(mut self, was: &str) -> Self {
        self.rest = Some(format!("from {was}"));
        self
    }

    /// The whole phrase as plain text, for screen readers and tests.
    pub fn text(&self) -> String {
        let mut out = self.verb.clone();
        for part in [
            self.value.as_ref().map(|v| v.0.as_str()),
            self.rest.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            out.push(' ');
            out.push_str(part);
        }
        out
    }
}

const STATES: [Status; 5] = [
    Status::Todo,
    Status::Doing,
    Status::Waiting,
    Status::Done,
    Status::Dropped,
];

fn state_named(name: &str) -> Option<Status> {
    STATES.into_iter().find(|s| s.heading() == name)
}

fn priority_rank(name: &str) -> Option<(u8, Priority)> {
    Some(match name {
        "low" => (0, Priority::Low),
        "medium" => (1, Priority::Medium),
        "high" => (2, Priority::High),
        "urgent" => (3, Priority::Urgent),
        _ => return None,
    })
}

fn capital(word: &str) -> String {
    let mut chars = word.chars();
    chars
        .next()
        .map(|c| c.to_uppercase().collect::<String>() + chars.as_str())
        .unwrap_or_default()
}

/// "2026-12-21" as "21 Dec"; anything else as it is.
pub fn short_date(date: &str) -> String {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let mut parts = date.splitn(3, '-');
    let (Some(_), Some(m), Some(d)) = (parts.next(), parts.next(), parts.next()) else {
        return date.to_owned();
    };
    match (m.parse::<usize>(), d.get(..2).unwrap_or(d).parse::<u32>()) {
        (Ok(m @ 1..=12), Ok(d)) => format!("{d} {}", MONTHS[m - 1]),
        _ => date.to_owned(),
    }
}

/// A field change, "priority medium → high", in words.
fn field_change(field: &str, was: &str, now: &str) -> Phrase {
    let none = |v: &str| v == "none";
    match field {
        "priority" => match (priority_rank(was), priority_rank(now)) {
            (_, None) => Phrase::said("cleared the priority"),
            (None, Some((_, p))) => {
                Phrase::with("set priority to", capital(now), Tone::Priority(p))
            }
            (Some((a, _)), Some((b, p))) => {
                let verb = if b > a {
                    "raised priority to"
                } else {
                    "lowered priority to"
                };
                Phrase::with(verb, capital(now), Tone::Priority(p)).from(&capital(was))
            }
        },
        "due" if none(now) => Phrase::said("cleared the due date"),
        "due" if none(was) => Phrase::with("set the due date to", short_date(now), Tone::Date),
        "due" => Phrase::with("moved the due date to", short_date(now), Tone::Date)
            .from(&short_date(was)),
        "list" if none(now) => Phrase::said(format!("took this off {was}")),
        "list" if none(was) => Phrase::with("put this in", now, Tone::Plain),
        "list" => Phrase::with("moved this to", now, Tone::Plain).from(was),
        _ if none(now) => Phrase::said(format!("cleared the {field}")),
        _ if none(was) => Phrase::with(format!("set the {field} to"), now, Tone::Plain),
        _ => Phrase::with(format!("changed the {field} to"), now, Tone::Plain).from(was),
    }
}

/// One part of a change's body in words. Anything it doesn't know keeps
/// the runner's own wording.
fn phrase(part: &str) -> Phrase {
    if part.starts_with("Created ") {
        return Phrase::said("created this");
    }
    if let Some(name) = part
        .strip_prefix("Renamed “")
        .and_then(|rest| rest.split_once("” to “"))
        .map(|(_, to)| to.trim_end_matches('”'))
    {
        return Phrase::said(format!("renamed this to “{name}”"));
    }
    match part {
        "Linked thread" => return Phrase::said("linked a thread"),
        "Unlinked thread" => return Phrase::said("unlinked a thread"),
        "Changed description" => return Phrase::said("edited the description"),
        "Changed order" => return Phrase::said("reordered this"),
        "Changed parent" => return Phrase::said("moved this under another task"),
        // The librarian's, when told to in its box on the task.
        "Asked by you" => return Phrase::said("as you asked"),
        _ => {}
    }
    if let Some(what) = part.strip_prefix("Changed ") {
        return Phrase::said(format!("changed the {what}"));
    }
    if let Some((was, now)) = part
        .strip_prefix("Owner ")
        .and_then(|r| r.split_once(" → "))
    {
        return match now {
            "unassigned" => Phrase::said("unassigned this"),
            "you" => Phrase::with("gave this to", "you", Tone::Plain).from(was),
            "agent" => Phrase::with("gave this to", "an agent", Tone::Plain).from(was),
            name => Phrase::with("gave this to", name, Tone::Plain).from(was),
        };
    }
    if let Some((was, now)) = part.split_once(" → ") {
        if let (Some(_), Some(to)) = (state_named(was), state_named(now)) {
            return Phrase::with("moved this to", now, Tone::Status(to)).from(was);
        }
        if let Some((field, was)) = was.split_once(' ') {
            if ["priority", "list", "due", "kind", "type"].contains(&field) {
                return field_change(field, was, now);
            }
        }
    }
    let mut chars = part.chars();
    Phrase::said(
        chars
            .next()
            .map(|c| c.to_lowercase().collect::<String>() + chars.as_str())
            .unwrap_or_default(),
    )
}

/// A change's body as phrases, in the order the runner wrote them.
pub fn phrases(body: &str) -> Vec<Phrase> {
    body.split(" · ")
        .filter(|p| !p.trim().is_empty())
        .map(|p| phrase(p.trim()))
        .collect()
}

/// An entry's phrases as its author's row says them. The librarian filling in
/// a new task sets several fields at once, each already on show as a chip
/// above, so that's one phrase naming them.
pub fn said_by(by: &str, body: &str) -> Vec<Phrase> {
    let all = phrases(body);
    if by != "librarian" {
        return all;
    }
    let parts: Vec<&str> = body
        .split(" · ")
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    let named: Option<Vec<&str>> = parts.iter().map(|p| filled_field(p)).collect();
    match named.as_deref() {
        Some([first @ .., last]) if !first.is_empty() => {
            vec![Phrase::said(format!(
                "filled in the {} and {last}",
                first.join(", ")
            ))]
        }
        _ => all,
    }
}

/// The field a part set, None for anything but setting one for the first
/// time (a renamed task counts: long text starts with a rough title).
fn filled_field(part: &str) -> Option<&'static str> {
    if part.starts_with("Renamed “") {
        return Some("title");
    }
    match part {
        "Changed tags" => return Some("tags"),
        "Changed projects" => return Some("projects"),
        _ => {}
    }
    let (field, now) = part.split_once(" none → ")?;
    if now == "none" {
        return None;
    }
    Some(match field {
        "priority" => "priority",
        "due" => "due date",
        "list" => "list",
        "kind" => "type",
        _ => return None,
    })
}

/// Who made an entry: "You", "Librarian", the model for an agent that
/// recorded one ("Opus 5.5"), its provider's name, or "Agent" for entries
/// from before the model was recorded.
pub fn actor(by: &str, provider: Option<&str>, model: Option<&str>) -> String {
    match by {
        "you" => return "You".into(),
        "librarian" => return "Librarian".into(),
        _ => {}
    }
    if let Some(model) = model.filter(|m| !m.is_empty()) {
        return model_title(Some(model));
    }
    match provider.unwrap_or_default() {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Gemini",
        "grok" => "Grok",
        "opencode" => "OpenCode",
        "cursor" => "Cursor",
        _ => "Agent",
    }
    .into()
}

/// The fields an entry is grouped on.
pub trait Entry {
    fn kind(&self) -> &str;
    fn by(&self) -> &str;
    fn created_at(&self) -> &str;
    fn thread_id(&self) -> Option<&str>;
}

/// One row on the timeline: a change, a comment, or a change and the
/// comment written with it (one `tasks.update`, so the same time, author
/// and thread), oldest first like the items.
#[derive(Debug, PartialEq)]
pub struct Turn<'a, T> {
    pub change: Option<&'a T>,
    pub comment: Option<&'a T>,
}

pub fn turns<T: Entry>(items: &[T]) -> Vec<Turn<'_, T>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < items.len() {
        let item = &items[i];
        if item.kind() == "comment" {
            out.push(Turn {
                change: None,
                comment: Some(item),
            });
            i += 1;
            continue;
        }
        let next = items.get(i + 1).filter(|n| {
            n.kind() == "comment"
                && n.by() == item.by()
                && n.created_at() == item.created_at()
                && n.thread_id() == item.thread_id()
        });
        out.push(Turn {
            change: Some(item),
            comment: next,
        });
        i += if next.is_some() { 2 } else { 1 };
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(body: &str) -> Vec<String> {
        phrases(body).iter().map(Phrase::text).collect()
    }

    #[test]
    fn a_change_the_librarian_was_told_to_make_says_so() {
        let said: Vec<String> = said_by(
            "librarian",
            "due none → 2027-01-09 · list Up next → Backlog · Asked by you",
        )
        .iter()
        .map(Phrase::text)
        .collect();
        assert_eq!(
            said,
            [
                "set the due date to 9 Jan",
                "moved this to Backlog from Up next",
                "as you asked"
            ]
        );
    }

    #[test]
    fn the_librarian_filling_in_a_task_is_one_phrase() {
        let texts = |by, body| {
            said_by(by, body)
                .iter()
                .map(Phrase::text)
                .collect::<Vec<_>>()
        };
        let body =
            "Renamed “Rough” to “Neat” · due none → 2026-12-22 · kind none → feature · Changed tags";
        assert_eq!(
            texts("librarian", body),
            ["filled in the title, due date, type and tags"]
        );
        // The user's own changes, a single one and a real change of mind keep
        // their words.
        assert_eq!(texts("you", body).len(), 4);
        assert_eq!(
            texts("librarian", "due none → 2026-12-22"),
            ["set the due date to 22 Dec"]
        );
        assert_eq!(
            texts("librarian", "Changed tags · priority low → high"),
            ["changed the tags", "raised priority to High from Low"]
        );
    }

    #[test]
    fn changes_read_as_sentences() {
        assert_eq!(
            texts("To do → Waiting · Linked thread"),
            ["moved this to Waiting from To do", "linked a thread"]
        );
        assert_eq!(
            texts("Linked thread · priority medium → high"),
            ["linked a thread", "raised priority to High from Medium"]
        );
        assert_eq!(
            texts("priority high → low"),
            ["lowered priority to Low from High"]
        );
        assert_eq!(texts("priority none → urgent"), ["set priority to Urgent"]);
        assert_eq!(texts("priority high → none"), ["cleared the priority"]);
        assert_eq!(
            texts("due 2026-12-14 → 2026-12-21"),
            ["moved the due date to 21 Dec from 14 Dec"]
        );
        assert_eq!(
            texts("due none → 2026-01-05"),
            ["set the due date to 5 Jan"]
        );
        assert_eq!(texts("due 2026-01-05 → none"), ["cleared the due date"]);
        assert_eq!(
            texts("list Backlog → Up next"),
            ["moved this to Up next from Backlog"]
        );
        assert_eq!(texts("kind none → bug"), ["set the kind to bug"]);
        assert_eq!(
            texts("Changed tags · Changed description · Changed order"),
            [
                "changed the tags",
                "edited the description",
                "reordered this"
            ]
        );
        assert_eq!(texts("Created Record a clip"), ["created this"]);
        assert_eq!(
            texts("Renamed “Old” to “New name”"),
            ["renamed this to “New name”"]
        );
        assert_eq!(
            texts("Owner unassigned → Pat"),
            ["gave this to Pat from unassigned"]
        );
        assert_eq!(texts("Owner Pat → you"), ["gave this to you from Pat"]);
        assert_eq!(texts("Something new"), ["something new"]);
    }

    #[test]
    fn a_status_change_is_coloured_by_where_it_went() {
        let p = &phrases("Waiting → Done")[0];
        assert_eq!(p.value, Some(("Done".into(), Tone::Status(Status::Done))));
        assert_eq!(
            phrases("priority low → high")[0].value,
            Some(("High".into(), Tone::Priority(Priority::High)))
        );
    }

    #[test]
    fn the_actor_is_the_model_when_one_was_recorded() {
        assert_eq!(
            actor("agent", Some("claude"), Some("claude-opus-5-5")),
            "Opus 5.5"
        );
        assert_eq!(
            actor("agent", Some("codex"), Some("gpt-6.2-sol")),
            "GPT-6.2-Sol"
        );
        assert_eq!(actor("agent", Some("antigravity"), None), "Gemini");
        assert_eq!(actor("agent", None, None), "Agent");
        assert_eq!(actor("you", Some("claude"), Some("opus")), "You");
        assert_eq!(actor("librarian", None, None), "Librarian");
    }

    struct Item(
        &'static str,
        &'static str,
        &'static str,
        Option<&'static str>,
    );
    impl Entry for Item {
        fn kind(&self) -> &str {
            self.0
        }
        fn by(&self) -> &str {
            self.1
        }
        fn created_at(&self) -> &str {
            self.2
        }
        fn thread_id(&self) -> Option<&str> {
            self.3
        }
    }

    #[test]
    fn a_change_and_the_comment_written_with_it_are_one_turn() {
        let items = [
            Item("updated", "agent", "t1", Some("a")),
            Item("comment", "agent", "t1", Some("a")),
            Item("updated", "agent", "t2", Some("a")),
            Item("comment", "agent", "t3", Some("a")),
            Item("updated", "you", "t4", None),
            Item("comment", "agent", "t4", None),
            Item("comment", "you", "t5", None),
        ];
        let shape: Vec<(bool, bool)> = turns(&items)
            .iter()
            .map(|t| (t.change.is_some(), t.comment.is_some()))
            .collect();
        assert_eq!(
            shape,
            [
                (true, true),
                (true, false),
                (false, true),
                (true, false),
                (false, true),
                (false, true)
            ]
        );
    }
}
