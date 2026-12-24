// What a system note shows as its pill on the divider and in the box it opens
// into: a kind (its icon and colour), a short headline, a few words after it,
// the whole sentence and the facts behind it. Mike picked the look on 18 Dec
// 2026 (Threadbear reviews 04fa7492, f54be989, 8285e6b6, 4e13e23a, 4f138a94:
// the centred pill on a hairline, opening into a box the line wraps round,
// facts side by side and the buttons bottom right).
//
// The runner sends a note as one sentence (`system.note`'s `text`), so this
// reads it back from the words the runner uses (runner/src/place-notes.ts,
// wake-when.ts, runner/hibernation.ts, pools.ts, worktrees.ts, patches.ts and
// the rest). Old transcripts and notes relayed from other runners only ever
// have the sentence, so this stays the fallback even once notes carry more.
// A sentence it doesn't know still gets a pill: its first clause, or its
// first words, and the whole sentence in the box.

/// What kind of thing a note says happened, which picks its icon and colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoteKind {
    Hibernate,
    Wake,
    /// The wait line between turns ("6 min later"): time passing, so a
    /// clock, not the wake's sun (Mike, 19 Dec 2026).
    Later,
    Archive,
    Inbox,
    Schedule,
    Login,
    Folder,
    Worktree,
    Patch,
    Review,
    Model,
    /// The runner restarted, or any other session note without its own icon.
    Session,
    /// "Compacted the conversation" (or couldn't).
    Compact,
    /// "Resumed session".
    Resume,
    /// "Cleared", or the thread's earlier messages are gone.
    Clear,
    /// A new session, picked or because the old one couldn't resume.
    NewSession,
    /// "Stopped background work".
    Stopped,
    /// The agent was told about a change to your standing instructions.
    Instructions,
    Network,
    /// Held read-only (or asking first) after an email or outside content.
    Outside,
    /// That hold was lifted.
    Lifted,
    Saved,
    /// A schedule's message to the thread, not a change to the thread.
    Message,
    Other,
}

/// A warning gets the amber pill; everything else stays quiet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoteTone {
    Info,
    Warning,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NoteFact {
    pub label: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NoteView {
    pub kind: NoteKind,
    pub tone: NoteTone,
    /// The bold words on the pill: "Hibernating", "Switched login".
    pub headline: String,
    /// The quieter words after it: "until 11:37 am", "now claude-3".
    pub detail: Option<String>,
    /// The explanation for the box. For a switch, the facts already say who changed what.
    pub full: String,
    /// What the sentence names, label over value in the box.
    pub facts: Vec<NoteFact>,
    /// A folder the note names (a worktree, a moved-to folder), for Open folder.
    pub folder: Option<String>,
}

/// The longest detail a pill shows before cutting it with "…".
const DETAIL_CHARS: usize = 56;
/// A first clause longer than this isn't a headline.
const HEADLINE_CHARS: usize = 36;

impl NoteView {
    /// Whether opening the note shows anything the pill doesn't.
    pub fn opens(&self) -> bool {
        !self.facts.is_empty() || self.folder.is_some() || self.full != self.pill_text()
    }

    /// The pill's words as one line, for find, export and tests.
    pub fn pill_text(&self) -> String {
        match &self.detail {
            Some(d) => format!("{} {}", self.headline, d),
            None => self.headline.clone(),
        }
    }
}

fn fact(label: &str, value: &str) -> NoteFact {
    NoteFact {
        label: label.to_owned(),
        value: value.trim().trim_end_matches('.').trim().to_owned(),
    }
}

fn clip(text: &str, chars: usize) -> String {
    let text = text.trim().trim_end_matches('.').trim();
    if text.chars().count() <= chars {
        return text.to_owned();
    }
    let cut: String = text.chars().take(chars).collect();
    // Back to the last whole word, if there's one not too far back.
    let cut = match cut.rfind(' ') {
        Some(at) if at > chars / 2 => cut[..at].to_owned(),
        _ => cut,
    };
    format!("{}…", cut.trim_end_matches([',', ';', ':', ' ']))
}

fn first_line(text: &str) -> &str {
    text.split('\n')
        .find(|l| !l.trim().is_empty())
        .unwrap_or(text)
        .trim()
}

/// `who` from place-notes.ts `byWho`: "by you", "by an agent", "by Threadbear",
/// "by Quiet inbox".
fn who_of(by: &str) -> String {
    by.trim().trim_start_matches("by ").to_owned()
}

/// Splits "A, or B at the latest" into (A, Some(B)).
fn split_latest(rest: &str) -> (String, Option<String>) {
    if let Some(at) = rest.find(", or ") {
        let (head, tail) = rest.split_at(at);
        let tail = &tail[", or ".len()..];
        if let Some(when) = tail.strip_suffix(" at the latest") {
            return (head.to_owned(), Some(when.to_owned()));
        }
        if let Some(end) = tail.find(" at the latest") {
            return (head.to_owned(), Some(tail[..end].to_owned()));
        }
    }
    (rest.to_owned(), None)
}

/// Text between the first pair of straight or curly quotes after `after`.
fn quoted_after<'a>(text: &'a str, after: &str) -> Option<&'a str> {
    let start = text.find(after)? + after.len();
    let rest = &text[start..];
    let open = rest.find(['"', '“'])?;
    let quote_len = rest[open..].chars().next()?.len_utf8();
    let body = &rest[open + quote_len..];
    let close = body.rfind(['"', '”'])?;
    Some(&body[..close])
}

fn view(
    kind: NoteKind,
    tone: NoteTone,
    headline: &str,
    detail: Option<String>,
    full: &str,
) -> NoteView {
    NoteView {
        kind,
        tone,
        headline: headline.to_owned(),
        detail: detail
            .filter(|d| !d.trim().is_empty())
            .map(|d| clip(&d, DETAIL_CHARS)),
        full: full.to_owned(),
        facts: vec![],
        folder: None,
    }
}

fn with_facts(mut v: NoteView, facts: Vec<NoteFact>) -> NoteView {
    v.facts = facts.into_iter().filter(|f| !f.value.is_empty()).collect();
    v
}

/// The line between replies when the agent picked up again by itself ("8
/// min later · Mine the repo finished"), as a pill like a note's: a clock,
/// how long it waited, then what woke it. It opens only when there's
/// more than the pill shows: several things finished, or what finished
/// didn't fit (Mike, 18 Dec 2026: "should be labelled like this as well").
pub fn gap_view(gap: &super::TurnGap) -> NoteView {
    use super::event::BackgroundKind;
    let later = super::TurnGap::later(gap.milliseconds());
    let label = gap.label();
    let cause = label
        .split_once(" · ")
        .map(|(_, cause)| first_line(cause).trim().to_owned());
    let mut v = view(NoteKind::Later, NoteTone::Info, &later, cause.clone(), "");
    let finished: Vec<NoteFact> = gap
        .woke_by
        .iter()
        .filter(|t| !t.description.trim().is_empty())
        .take(4)
        .map(|t| {
            fact(
                if t.kind == BackgroundKind::Agent {
                    "Sub-agent"
                } else {
                    "Background job"
                },
                &clip(first_line(&t.description), 120),
            )
        })
        .collect();
    let cut = v.detail.as_deref() != cause.as_deref().map(|c| c.trim_end_matches('.'))
        || label.contains('\n');
    if gap.runner_wake.is_none() && (finished.len() > 1 || cut) {
        v.full = label;
        v = with_facts(v, finished);
    } else {
        v.full = v.pill_text();
    }
    v
}

/// A schedule's message to the thread, as a pill like a note's but blue
/// with an envelope, saying what it is: "Scheduled message", then the
/// schedule's name, or what its check found when it found something. It
/// opens into the same box as a note, the message in it (Mike, 19 Dec 2026,
/// option A of review 8e97aa7f: opened, it had been the old message card,
/// and closed it read like a change to the thread, even as the Librarian
/// talking).
pub fn schedule_view(title: &str, when: &str, found: Option<&str>) -> NoteView {
    let title = if title.trim().is_empty() {
        "Untitled"
    } else {
        title.trim()
    };
    let detail = found.filter(|f| !f.trim().is_empty()).unwrap_or(title);
    let mut v = view(
        NoteKind::Message,
        NoteTone::Info,
        "Scheduled message",
        Some(detail.to_owned()),
        "",
    );
    v.facts.push(NoteFact {
        label: "Schedule".into(),
        value: title.to_owned(),
    });
    if !when.trim().is_empty() {
        v.facts.push(NoteFact {
            label: "Runs".into(),
            value: when.trim().to_owned(),
        });
    }
    v
}

/// Reads a note's sentence into what its pill and box show.
pub fn note_view(text: &str) -> NoteView {
    let full = text.trim().to_owned();
    let t = full.as_str();
    hibernate(t)
        .or_else(|| wake(t))
        .or_else(|| archive(t))
        .or_else(|| inbox(t))
        .or_else(|| login(t))
        .or_else(|| folder(t))
        .or_else(|| worktree(t))
        .or_else(|| patch(t))
        .or_else(|| review(t))
        .or_else(|| model(t))
        .or_else(|| session(t))
        .or_else(|| network(t))
        .or_else(|| outside(t))
        .or_else(|| saved(t))
        .or_else(|| started(t))
        .unwrap_or_else(|| other(t))
}

fn hibernate(t: &str) -> Option<NoteView> {
    use NoteKind::{Hibernate, Schedule};
    use NoteTone::*;
    // "Moved to Hibernating on <when>: nothing needs you, and a schedule brings
    // it back[ on <next>][ for "<title>"]." (place-notes.ts `scheduledNote`).
    if let Some(rest) = t.strip_prefix("Moved to Hibernating") {
        let title = quoted_after(rest, " for ").map(str::to_owned);
        let next = rest
            .find("brings it back on ")
            .map(|at| &rest[at + "brings it back on ".len()..])
            .map(|s| {
                s.split(" for \"")
                    .next()
                    .unwrap_or(s)
                    .trim_end_matches('.')
                    .to_owned()
            });
        let detail = match &title {
            Some(title) => format!("until \u{201c}{title}\u{201d} runs"),
            None => "until a schedule brings it back".to_owned(),
        };
        let v = view(Schedule, Info, "Hibernating", Some(detail), t);
        let mut facts = vec![];
        if let Some(title) = &title {
            facts.push(fact("Schedule", title));
        }
        if let Some(next) = &next {
            facts.push(fact("Next run", next));
        }
        return Some(with_facts(v, facts));
    }
    if let Some(rest) = t.strip_prefix("Not hibernated") {
        let why = rest
            .split_once(": ")
            .map(|(_, w)| w)
            .unwrap_or(rest.trim_start_matches(','));
        return Some(view(
            Hibernate,
            Warning,
            "Not hibernated",
            Some(why.to_owned()),
            t,
        ));
    }
    // "Hibernated by <who> on <when>, until <until>[ or your Inbox empties]."
    if let Some(rest) = t.strip_prefix("Hibernated ") {
        let (by, rest) = rest.split_once(" on ").unwrap_or((rest, ""));
        // At ", until ": the time before it has a comma of its own
        // ("Tue 24 Nov, 3:32 pm"), found by the runner's copy (note-card.ts).
        let until = rest
            .split_once(", until ")
            .map(|(_, u)| format!("until {u}"))
            .unwrap_or_default();
        let until = until.as_str();
        let until = until.trim_end_matches('.');
        let v = view(Hibernate, Info, "Hibernated", Some(until.to_owned()), t);
        return Some(with_facts(
            v,
            vec![
                fact("By", &who_of(by)),
                fact("Until", until.trim_start_matches("until ")),
            ],
        ));
    }
    let rest = t.strip_prefix("Hibernating until ")?;
    // The sentence, then maybe ` The agent said "…".` or ` You said "…".`
    let (head, said, said_by) = if let Some(at) = rest.find(". The agent said ") {
        (
            &rest[..at],
            quoted_after(&rest[at..], "said "),
            "The agent said",
        )
    } else if let Some(at) = rest.find(". You said ") {
        (&rest[..at], quoted_after(&rest[at..], "said "), "You said")
    } else {
        (rest.trim_end_matches('.'), None, "")
    };
    let (head, asked) = match head.strip_suffix(", as the agent was asked to") {
        Some(h) => (h, true),
        None => (head, false),
    };
    let (until, latest) = split_latest(head);
    let until = until.trim_end_matches('.');
    let mut facts = vec![fact("Until", until)];
    if let Some(latest) = &latest {
        facts.push(fact("At the latest", latest));
    }
    if asked || said_by == "The agent said" {
        facts.push(fact("Asked by", "the agent"));
    } else if said_by == "You said" {
        facts.push(fact("Asked by", "you"));
    }
    if let Some(said) = said {
        facts.push(fact(said_by, said));
    }
    let v = view(
        Hibernate,
        Info,
        "Hibernating",
        Some(format!("until {until}")),
        t,
    );
    Some(with_facts(v, facts))
}

fn wake(t: &str) -> Option<NoteView> {
    use NoteKind::Wake;
    use NoteTone::Info;
    if let Some(rest) = t.strip_prefix("Woken ") {
        let (by, when) = rest.split_once(" on ").unwrap_or((rest, ""));
        let v = view(
            Wake,
            Info,
            "Woken",
            Some(by.trim_end_matches('.').to_owned()),
            t,
        );
        return Some(with_facts(v, vec![fact("When", when)]));
    }
    let rest = t.strip_prefix("Woke up")?;
    let rest = rest.trim_end_matches('.');
    let (away, why) = match rest.split_once(": ") {
        Some((away, why)) => (away, Some(why)),
        None => (rest, None),
    };
    let away = away.trim().trim_start_matches(',').trim();
    let (away, restart) = match away.strip_suffix("as the runner restarted") {
        Some(a) => (a.trim_end_matches([',', ' ']), true),
        None => (away, false),
    };
    let away = away
        .trim_start_matches("after hibernating for ")
        .trim_start_matches("after ")
        .trim_start_matches("from hibernating")
        .trim();
    let detail = match (why, restart) {
        (Some(why), _) => Some(why.to_owned()),
        (None, true) => Some("the runner restarted".to_owned()),
        (None, false) if !away.is_empty() => Some(format!("after {away}")),
        _ => None,
    };
    let mut facts = vec![];
    if !away.is_empty() {
        facts.push(fact("Away for", away));
    }
    if let Some(why) = why {
        facts.push(fact("Why", why));
    }
    Some(with_facts(view(Wake, Info, "Woke up", detail, t), facts))
}

fn archive(t: &str) -> Option<NoteView> {
    use NoteKind::Archive;
    use NoteTone::Info;
    if let Some(rest) = t.strip_prefix("Archived by Quiet inbox") {
        let judged = if rest.contains("Codex judged") {
            "Codex"
        } else {
            "Opus"
        };
        let why = rest
            .split_once("see it.")
            .map(|(_, w)| w.trim())
            .unwrap_or("");
        let when = rest
            .trim_start_matches(" on ")
            .split(": ")
            .next()
            .unwrap_or("");
        let v = view(
            Archive,
            Info,
            "Archived by Quiet inbox",
            Some("nothing for you".to_owned()),
            t,
        );
        return Some(with_facts(
            v,
            vec![
                fact("When", when.trim()),
                fact("Judged by", judged),
                fact("Why", why),
            ],
        ));
    }
    if t.starts_with("Archived quietly:") {
        return Some(view(
            Archive,
            Info,
            "Archived by Quiet inbox",
            Some("nothing for you".to_owned()),
            t,
        ));
    }
    if let Some(rest) = t.strip_prefix("Archived, ") {
        let detail = rest.trim_end_matches('.').replace(
            "as the agent was asked to once it had finished",
            "as the agent was asked",
        );
        return Some(view(Archive, Info, "Archived", Some(detail), t));
    }
    if let Some(rest) = t.strip_prefix("Archived: ") {
        return Some(view(Archive, Info, "Archived", Some(rest.to_owned()), t));
    }
    if let Some(rest) = t.strip_prefix("Archived ") {
        let (by, rest) = rest.split_once(" on ").unwrap_or((rest, ""));
        let (when, why) = rest.split_once(": ").unwrap_or((rest, ""));
        let v = view(
            Archive,
            Info,
            "Archived",
            Some(by.trim_end_matches('.').to_owned()),
            t,
        );
        return Some(with_facts(v, vec![fact("When", when), fact("Why", why)]));
    }
    if let Some(rest) = t.strip_prefix("Back in the archive: ") {
        return Some(view(
            Archive,
            Info,
            "Back in the archive",
            Some(rest.to_owned()),
            t,
        ));
    }
    None
}

fn inbox(t: &str) -> Option<NoteView> {
    use NoteKind::Inbox;
    use NoteTone::Info;
    if let Some(rest) = t
        .strip_prefix("Brought back from the archive ")
        .or_else(|| t.strip_prefix("Brought back "))
    {
        let (by, rest) = rest.split_once(" on ").unwrap_or((rest, ""));
        let (when, why) = rest.split_once(": ").unwrap_or((rest, ""));
        let v = view(
            Inbox,
            Info,
            "Brought back",
            Some(by.trim_end_matches([':', '.']).to_owned()),
            t,
        );
        return Some(with_facts(v, vec![fact("When", when), fact("Why", why)]));
    }
    if let Some(rest) = t.strip_prefix("Back in the inbox") {
        let (when, why) = rest
            .trim_start_matches(" on ")
            .split_once(": ")
            .unwrap_or((rest, ""));
        let v = view(Inbox, Info, "Back in the inbox", Some(why.to_owned()), t);
        return Some(with_facts(v, vec![fact("When", when)]));
    }
    if let Some(rest) = t.strip_prefix("Kept in the inbox, not archived: ") {
        return Some(view(
            Inbox,
            Info,
            "Kept in the inbox",
            Some(rest.to_owned()),
            t,
        ));
    }
    None
}

// Read only the first line. The next can explain a handoff or a fallback.
fn switch_note(t: &str) -> Option<NoteView> {
    let (head, rest) = first_line(t).split_once(" by ")?;
    let kind = match head {
        "Login changed" => NoteKind::Login,
        "Model changed" => NoteKind::Model,
        _ => return None,
    };
    let (source, rest) = rest.split_once(" on ")?;
    let (when, change) = rest.split_once(": ")?;
    let (from, to) = change.split_once(" → ")?;
    let who = match source {
        "the pool" => "Pool".to_owned(),
        "this thread’s agent" => "This thread’s agent".to_owned(),
        "an agent" => "Agent".to_owned(),
        _ => format!(
            "Agent in thread {}",
            source.strip_prefix("an agent in thread ")?
        ),
    };
    let detail = if source == "the pool" {
        "by the pool"
    } else {
        "by an agent"
    };
    let explanation = t.split_once('\n').map_or("", |(_, extra)| extra.trim());
    Some(with_facts(
        view(
            kind,
            NoteTone::Info,
            head,
            Some(detail.to_owned()),
            explanation,
        ),
        vec![
            fact("From", from),
            fact("To", to),
            fact("Who", &who),
            fact("When", when),
        ],
    ))
}

/// A usage limit's switch (runner place-notes.ts `outOfNote`), the one amber
/// pill Mike picked on 21 Dec 2026 (notes-mockups/quota-switch/A-one-pill):
/// "Out of Claude: now on Gemini Neon.", the sentence for the box, "Model: A
/// → B." (or "Login: …") and "Claude back: <when>.", a line each. A model
/// change keeps the cpu, a login's the key, both amber. A pinned thread
/// that stopped (`stoppedOutOfNote`) says "Out of Claude: back Thu 2:36
/// pm." and names only where it is ("Model: Claude Opus 5.5.").
fn out_of(t: &str) -> Option<NoteView> {
    let mut lines = t.split('\n').map(str::trim).filter(|l| !l.is_empty());
    let head = lines.next()?;
    let (what, detail) = head.trim_end_matches('.').split_once(": ")?;
    let mut login = false;
    let mut changed = false;
    let mut facts = vec![];
    let mut said: Vec<&str> = vec![];
    for line in lines {
        let change = line
            .strip_prefix("Model: ")
            .map(|rest| (false, "Model", rest))
            .or_else(|| {
                line.strip_prefix("Login: ")
                    .map(|rest| (true, "Login", rest))
            });
        if let Some((is_login, label, rest)) = change {
            changed = true;
            login = is_login;
            // A switch's "A → B"; a pinned thread's stop names only where it is.
            if let Some((from, to)) = rest.split_once(" → ") {
                facts.push(fact("From", from));
                facts.push(fact("To", to));
            } else {
                facts.push(fact(label, rest));
            }
        } else if let Some((label, when)) = line
            .split_once(" back: ")
            .filter(|(label, _)| label.chars().count() <= HEADLINE_CHARS)
        {
            facts.push(fact(&format!("{label} back"), when));
        } else {
            said.push(line);
        }
    }
    // Only the runner's: it always names the model or login ("Out of disk
    // space: ..." from anything else isn't a usage limit).
    if !changed {
        return None;
    }
    let kind = if login {
        NoteKind::Login
    } else {
        NoteKind::Model
    };
    Some(with_facts(
        view(
            kind,
            NoteTone::Warning,
            what,
            Some(detail.to_owned()),
            &said.join("\n"),
        ),
        facts,
    ))
}

/// The amber pill a usage limit's switch leaves (`out_of`), whose box offers
/// the model picker to move the thread again.
pub fn is_out_of_note(view: &NoteView) -> bool {
    view.tone == NoteTone::Warning
        && matches!(view.kind, NoteKind::Model | NoteKind::Login)
        && view.headline.starts_with("Out of ")
}

fn login(t: &str) -> Option<NoteView> {
    use NoteKind::Login;
    use NoteTone::*;
    if t.starts_with("Out of ") {
        return out_of(t);
    }
    if t.starts_with("Login changed by ") || t.starts_with("Model changed by ") {
        return switch_note(t);
    }
    // "Moved to <login>: <old> hit its 5-hour limit, back at 6:10 pm."
    // (pools.ts `moveLogin`). Not a folder move ("Moved to <path>. The
    // session carries on there.") or the default folder's.
    if let Some(rest) = t.strip_prefix("Moved to ") {
        if rest.starts_with("Hibernating") || rest.starts_with("the default folder") {
            return None;
        }
        let (to, why) = rest.split_once(": ")?;
        if to.contains('/') || t.contains("The session carries on there") {
            return None;
        }
        let (why, switched) = why
            .split_once(" Switched by the pool on ")
            .map_or((why, None), |(reason, when)| (reason, Some(when)));
        let (from, reason) = match why.find(" hit ") {
            Some(at) => (&why[..at], &why[at + 1..]),
            None => ("", why),
        };
        let (reason, back) = match reason.split_once(", back at ") {
            Some((r, b)) => (r, Some(b)),
            None => (reason, None),
        };
        let v = view(Login, Info, "Switched login", Some(format!("now {to}")), t);
        let mut facts = vec![];
        if !from.is_empty() {
            facts.push(fact("From", from));
        }
        facts.push(fact("To", to));
        facts.push(fact("Why", reason));
        if let Some(back) = back {
            facts.push(fact(
                &format!("{} back", if from.is_empty() { "Old login" } else { from }),
                back,
            ));
        }
        if let Some(when) = switched {
            facts.push(fact("Who", "Pool"));
            facts.push(fact("When", when));
        }
        return Some(with_facts(v, facts));
    }
    if let Some(at) = t.find(" Carrying on at ") {
        let when = t[at + " Carrying on at ".len()..].trim_end_matches('.');
        let (when, who) = match when.split_once(" when ") {
            Some((w, who)) => (w, who.trim_end_matches(" is back")),
            None => (when, ""),
        };
        let v = view(
            Login,
            Warning,
            "Waiting for room",
            Some(format!("until {when}")),
            t,
        );
        return Some(with_facts(
            v,
            vec![fact("Carries on at", when), fact("Waiting for", who)],
        ));
    }
    if t.starts_with("Won't carry on by itself") {
        return Some(view(
            Login,
            Info,
            "Not carrying on",
            Some("send a message when you want it to".to_owned()),
            t,
        ));
    }
    if t.starts_with("Claude refused this box's token") {
        return Some(view(
            Login,
            Warning,
            "Token refused",
            Some("carries on once a new one is set".to_owned()),
            t,
        ));
    }
    None
}

fn folder(t: &str) -> Option<NoteView> {
    use NoteKind::Folder;
    use NoteTone::*;
    if let Some(rest) = t.strip_prefix("Moved to the default folder, ") {
        let (to, why) = rest.split_once(": ").unwrap_or((rest, ""));
        let mut v = view(Folder, Warning, "Moved folder", Some(why.to_owned()), t);
        v.folder = Some(to.to_owned());
        return Some(with_facts(v, vec![fact("Now in", to)]));
    }
    if let Some(rest) = t.strip_prefix("Moved to ") {
        let path = rest.strip_suffix(". The session carries on there.")?;
        let name = path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or(path);
        let mut v = view(Folder, Info, "Moved folder", Some(format!("to {name}")), t);
        v.folder = Some(path.to_owned());
        return Some(with_facts(v, vec![fact("Folder", path)]));
    }
    None
}

fn worktree(t: &str) -> Option<NoteView> {
    use NoteKind::Worktree;
    use NoteTone::*;
    if let Some(rest) = t.strip_prefix("Working in a worktree of its own at ") {
        let (path, rest) = rest.split_once(", on the branch ")?;
        let branch = rest
            .split_once(". ")
            .map(|(b, _)| b)
            .unwrap_or(rest)
            .trim_end_matches('.');
        let mut v = view(Worktree, Info, "Own worktree", Some(branch.to_owned()), t);
        v.folder = Some(path.to_owned());
        return Some(with_facts(
            v,
            vec![fact("Folder", path), fact("Branch", branch)],
        ));
    }
    if let Some(rest) = t.strip_prefix("Didn't run the worktree's setup (") {
        let (cmd, why) = rest
            .split_once("): ")
            .unwrap_or((rest.trim_end_matches(')'), ""));
        let v = view(Worktree, Warning, "Setup not run", Some(cmd.to_owned()), t);
        return Some(with_facts(v, vec![fact("Command", cmd), fact("Why", why)]));
    }
    if t.starts_with("The worktree's setup") || t.starts_with("Couldn't find the worktree's patch")
    {
        return Some(view(
            Worktree,
            Warning,
            "Setup didn't run",
            Some("run it yourself if the thread needs it".to_owned()),
            t,
        ));
    }
    if let Some(rest) = t
        .strip_prefix("Couldn't make a worktree for this thread: ")
        .or_else(|| t.strip_prefix("Couldn't make a fresh worktree for this thread: "))
    {
        return Some(view(
            Worktree,
            Warning,
            "No worktree",
            Some(rest.to_owned()),
            t,
        ));
    }
    if let Some(rest) = t.strip_prefix("This thread's worktree at ") {
        if let Some((path, rest)) = rest.split_once(" and its branch ") {
            let branch = rest.split_once(" stay").map(|(b, _)| b).unwrap_or(rest);
            let mut v = view(Worktree, Info, "Worktree kept", Some(branch.to_owned()), t);
            v.folder = Some(path.to_owned());
            return Some(with_facts(
                v,
                vec![fact("Folder", path), fact("Branch", branch)],
            ));
        }
        return Some(view(Worktree, Info, "Worktree torn down", None, t));
    }
    None
}

fn patch(t: &str) -> Option<NoteView> {
    use NoteKind::Patch;
    use NoteTone::*;
    if let Some(rest) = t.strip_prefix("Patch ") {
        let (id, rest) = rest.split_once(' ')?;
        if let Some(gives) = rest
            .strip_prefix("added: ")
            .or_else(|| rest.strip_prefix("loads again: "))
        {
            let head = if rest.starts_with("added") {
                "Patch added"
            } else {
                "Patch loads again"
            };
            let v = view(Patch, Info, head, Some(id.to_owned()), t);
            return Some(with_facts(v, vec![fact("Patch", id), fact("Gives", gives)]));
        }
        if let Some(why) = rest.strip_prefix("couldn't load: ") {
            let v = view(Patch, Warning, "Patch didn't load", Some(id.to_owned()), t);
            return Some(with_facts(v, vec![fact("Patch", id), fact("Error", why)]));
        }
        if let Some(why) = rest.strip_prefix("isn't loaded: ") {
            let v = view(Patch, Warning, "Patch not loaded", Some(id.to_owned()), t);
            return Some(with_facts(v, vec![fact("Patch", id), fact("Why", why)]));
        }
    }
    if let Some(rest) = t.strip_prefix("Didn't run the hook \"") {
        let (name, _) = rest.split_once('"').unwrap_or((rest, ""));
        return Some(view(
            Patch,
            Warning,
            "Hook not run",
            Some(name.to_owned()),
            t,
        ));
    }
    if t.starts_with("Skipped this folder's Claude Code hooks")
        || t.starts_with("This folder's Claude Code hooks")
    {
        return Some(view(
            Patch,
            Warning,
            "Folder settings skipped",
            Some("hooks, commands and environment".to_owned()),
            t,
        ));
    }
    None
}

fn review(t: &str) -> Option<NoteView> {
    use NoteKind::Review;
    use NoteTone::*;
    if let Some(rest) = t.strip_prefix("Not reviewed: ") {
        return Some(view(
            Review,
            Warning,
            "Not reviewed",
            Some(rest.to_owned()),
            t,
        ));
    }
    if let Some(rest) = t.strip_prefix("Allowed by the reviewer: ") {
        return Some(view(
            Review,
            Info,
            "Allowed by the reviewer",
            Some(rest.to_owned()),
            t,
        ));
    }
    if let Some(rest) = t.strip_prefix("The reviewer left this one for you: ") {
        return Some(view(
            Review,
            Warning,
            "Left for you",
            Some(rest.to_owned()),
            t,
        ));
    }
    None
}

fn model(t: &str) -> Option<NoteView> {
    use NoteKind::Model;
    use NoteTone::*;
    if t.starts_with("Fast is unavailable")
        || t.starts_with("Claude reported that Fast was unavailable")
    {
        return Some(view(
            Model,
            Info,
            "Fast unavailable",
            Some("usual speed".to_owned()),
            t,
        ));
    }
    if t.starts_with("Persistent mode is unavailable") {
        return Some(view(
            Model,
            Info,
            "Persistent unavailable",
            Some("usual effort".to_owned()),
            t,
        ));
    }
    if let Some(at) = t.find(" takes over from your next message") {
        return Some(view(
            Model,
            Info,
            "Switching model",
            Some(t[..at].to_owned()),
            t,
        ));
    }
    if let Some(rest) = t.strip_prefix("Stopped here so ") {
        let who = rest.split(" can take over").next().unwrap_or(rest);
        return Some(view(
            Model,
            Info,
            "Switching model",
            Some(who.to_owned()),
            t,
        ));
    }
    if let Some(at) = t.find(" couldn't be picked, so this turn uses ") {
        let uses = t[at + " couldn't be picked, so this turn uses ".len()..].trim_end_matches('.');
        return Some(view(
            Model,
            Warning,
            "Model not picked",
            Some(format!("using {uses}")),
            t,
        ));
    }
    if let Some(at) = t.find(" effort couldn't be set, so this turn uses ") {
        let uses =
            t[at + " effort couldn't be set, so this turn uses ".len()..].trim_end_matches('.');
        return Some(view(
            Model,
            Warning,
            "Effort not set",
            Some(format!("using {uses}")),
            t,
        ));
    }
    if let Some(at) = t.find(" from this turn on (was ") {
        return Some(view(
            Model,
            Info,
            "CLI updated",
            Some(t[..at].to_owned()),
            t,
        ));
    }
    None
}

fn session(t: &str) -> Option<NoteView> {
    use NoteKind::Session;
    use NoteKind::{Clear, Compact, Instructions, NewSession, Resume, Stopped};
    use NoteTone::*;
    // Each gets its own icon, not one shared arrow (Mike picked this on
    // 19 Dec 2026).
    let simple: &[(&str, &str, NoteKind, NoteTone)] = &[
        (
            "Compacted the conversation",
            "Compacted the conversation",
            Compact,
            Info,
        ),
        ("Resumed session", "Resumed session", Resume, Info),
        ("Cleared the conversation", "Cleared", Clear, Info),
        (
            "Couldn't resume the earlier session",
            "New session",
            NewSession,
            Warning,
        ),
        (
            "Couldn't compact the conversation",
            "Not compacted",
            Compact,
            Warning,
        ),
        ("Runner restarted", "Runner restarted", Session, Info),
        (
            "Stopped background work",
            "Stopped background work",
            Stopped,
            Info,
        ),
        (
            "This thread's earlier messages are gone",
            "Earlier messages gone",
            Clear,
            Warning,
        ),
        (
            "Told this thread's agent about a change to your standing instructions",
            "Instructions changed",
            Instructions,
            Info,
        ),
    ];
    for (start, head, kind, tone) in simple {
        if let Some(rest) = t.strip_prefix(start) {
            let rest = rest.trim_start_matches([':', '.', ',']).trim();
            let detail = (!rest.is_empty() && rest.len() < 80).then(|| rest.to_owned());
            return Some(view(*kind, *tone, head, detail, t));
        }
    }
    if let Some(rest) = t.strip_prefix("Started a new session in ") {
        let (path, account) = rest.split_once(" on ").unwrap_or((rest, ""));
        let v = view(
            NewSession,
            Info,
            "New session",
            Some(account.trim_end_matches('.').to_owned()),
            t,
        );
        return Some(with_facts(
            v,
            vec![fact("Folder", path), fact("Login", account)],
        ));
    }
    None
}

fn network(t: &str) -> Option<NoteView> {
    use NoteKind::Network;
    use NoteTone::*;
    if t.starts_with("Lost the connection to the API") {
        return Some(view(
            Network,
            Warning,
            "Lost the connection",
            Some("carries on once it's back".to_owned()),
            t,
        ));
    }
    if t.starts_with("Still can't reach the API") {
        return Some(view(
            Network,
            Warning,
            "Can't reach the API",
            Some("send a message to carry on".to_owned()),
            t,
        ));
    }
    None
}

fn outside(t: &str) -> Option<NoteView> {
    use NoteKind::Outside;
    use NoteTone::Info;
    if t.starts_with("An email started this, so")
        || t.starts_with("Something from outside started this, so")
    {
        let what = if t.starts_with("An email") {
            "Held after an email"
        } else {
            "Held after outside content"
        };
        let detail = if t.contains("read-only") {
            "read-only until you write"
        } else {
            "asks before sending"
        };
        return Some(view(Outside, Info, what, Some(detail.to_owned()), t));
    }
    if t.starts_with("You've written here, so its agent is back")
        || t.starts_with("You switched to Full access, so ")
        || t.starts_with("You turned off holding threads after an email")
    {
        return Some(view(NoteKind::Lifted, Info, "Hold lifted", None, t));
    }
    None
}

fn saved(t: &str) -> Option<NoteView> {
    t.starts_with("Your stopped message").then(|| {
        view(
            NoteKind::Saved,
            NoteTone::Info,
            "Message saved",
            Some("for your next send".to_owned()),
            t,
        )
    })
}

/// "Started a new thread from a follow-up: "<row>"." (`threads.carryOn`): which
/// follow-up leads the quieter words, so two of them can be told apart.
fn started(t: &str) -> Option<NoteView> {
    let lead = "Started a new thread from a follow-up: ";
    t.starts_with(lead).then(|| {
        view(
            NoteKind::Other,
            NoteTone::Info,
            "Started a new thread",
            quoted_after(t, lead).map(str::to_owned),
            t,
        )
    })
}

/// A sentence nothing above knows: its first clause as the headline when
/// that's short ("Closed with this thread: …"), or else its first words.
fn other(t: &str) -> NoteView {
    let line = first_line(t);
    let tone = if [
        "Couldn't",
        "Didn't",
        "Not ",
        "Can't",
        "Won't",
        "Stopped this turn",
        "This thread's machine can't",
    ]
    .iter()
    .any(|s| line.starts_with(s))
    {
        NoteTone::Warning
    } else {
        NoteTone::Info
    };
    let kind = NoteKind::Other;
    if let Some((head, rest)) = line.split_once(": ") {
        if head.chars().count() <= HEADLINE_CHARS && !head.contains('"') {
            return view(kind, tone, head, Some(rest.to_owned()), t);
        }
    }
    let plain = line.trim_end_matches('.');
    if plain.chars().count() <= HEADLINE_CHARS {
        return view(kind, tone, plain, None, t);
    }
    NoteView {
        kind,
        tone,
        headline: clip(plain, DETAIL_CHARS),
        detail: None,
        full: t.to_owned(),
        facts: vec![],
        folder: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(v: &NoteView) -> Vec<(&str, &str)> {
        v.facts
            .iter()
            .map(|f| (f.label.as_str(), f.value.as_str()))
            .collect()
    }

    #[test]
    fn hibernating_as_the_agent_asked() {
        let v =
            note_view("Hibernating until Friday 18 December, 11:37 am, as the agent was asked to.");
        assert_eq!(v.kind, NoteKind::Hibernate);
        assert_eq!(v.headline, "Hibernating");
        assert_eq!(
            v.detail.as_deref(),
            Some("until Friday 18 December, 11:37 am")
        );
        assert_eq!(
            facts(&v),
            vec![
                ("Until", "Friday 18 December, 11:37 am"),
                ("Asked by", "the agent")
            ]
        );
    }

    #[test]
    fn hibernating_on_a_topic_with_a_latest() {
        let v = note_view("Hibernating until the Stanley recording check fires, or Fri 18 Dec, 11:37 am at the latest. The agent said \"wait for the recording\".");
        assert_eq!(
            v.detail.as_deref(),
            Some("until the Stanley recording check fires")
        );
        assert_eq!(
            facts(&v),
            vec![
                ("Until", "the Stanley recording check fires"),
                ("At the latest", "Fri 18 Dec, 11:37 am"),
                ("Asked by", "the agent"),
                ("The agent said", "wait for the recording"),
            ]
        );
    }

    #[test]
    fn a_schedules_message_says_what_it_is() {
        let v = schedule_view(
            "Check librarian icon sweep",
            "Once, Fri 18 Dec at 18:47",
            None,
        );
        assert_eq!(v.kind, NoteKind::Message);
        assert_eq!(v.headline, "Scheduled message");
        assert_eq!(v.detail.as_deref(), Some("Check librarian icon sweep"));
        assert!(v.opens());
        assert_eq!(
            facts(&v),
            vec![
                ("Schedule", "Check librarian icon sweep"),
                ("Runs", "Once, Fri 18 Dec at 18:47")
            ]
        );
        // What its check found says more than the name, run to run.
        let v = schedule_view("Email doorbell", "", Some("2 new replies from Seth"));
        assert_eq!(v.detail.as_deref(), Some("2 new replies from Seth"));
        assert_eq!(facts(&v), vec![("Schedule", "Email doorbell")]);
        assert_eq!(
            schedule_view(" ", "", None).detail.as_deref(),
            Some("Untitled")
        );
    }

    #[test]
    fn moved_to_hibernating_for_a_schedule() {
        let v = note_view("Moved to Hibernating on Fri 18 Dec, 9:40 am: nothing needs you, and a schedule brings it back on Fri 18 Dec, 9:40 am for \"Stanley interview recording ready\".");
        assert_eq!(v.kind, NoteKind::Schedule);
        assert_eq!(
            v.detail.as_deref(),
            Some("until \u{201c}Stanley interview recording ready\u{201d} runs")
        );
        assert_eq!(
            facts(&v),
            vec![
                ("Schedule", "Stanley interview recording ready"),
                ("Next run", "Fri 18 Dec, 9:40 am")
            ]
        );
    }

    #[test]
    fn woke_up() {
        let v = note_view("Woke up after hibernating for 38 minutes.");
        assert_eq!(
            (v.headline.as_str(), v.detail.as_deref()),
            ("Woke up", Some("after 38 minutes"))
        );
        let v = note_view("Woke up after 2 days: you haven't written here.");
        assert_eq!(v.detail.as_deref(), Some("you haven't written here"));
        assert_eq!(
            facts(&v),
            vec![("Away for", "2 days"), ("Why", "you haven't written here")]
        );
        let v = note_view("Woke up, as the runner restarted.");
        assert_eq!(v.detail.as_deref(), Some("the runner restarted"));
    }

    #[test]
    fn quiet_inbox_archive() {
        let v = note_view("Archived by Quiet inbox on Thu 17 Dec, 6:12 pm: it finished with nothing for you, and Codex judged you didn't need to see it. Only a status update.");
        assert_eq!(v.kind, NoteKind::Archive);
        assert_eq!(v.headline, "Archived by Quiet inbox");
        assert_eq!(
            facts(&v),
            vec![
                ("When", "Thu 17 Dec, 6:12 pm"),
                ("Judged by", "Codex"),
                ("Why", "Only a status update")
            ]
        );
    }

    #[test]
    fn login_switch_and_folder_move_stay_apart() {
        let v = note_view("Moved to claude-3: claude-1 hit its 5-hour limit, back at 6:10 pm.");
        assert_eq!(v.kind, NoteKind::Login);
        assert_eq!(v.detail.as_deref(), Some("now claude-3"));
        assert_eq!(
            facts(&v),
            vec![
                ("From", "claude-1"),
                ("To", "claude-3"),
                ("Why", "hit its 5-hour limit"),
                ("claude-1 back", "6:10 pm")
            ]
        );
        let v = note_view("Moved to /Users/me/dev/app. The session carries on there.");
        assert_eq!(
            (v.kind, v.detail.as_deref()),
            (NoteKind::Folder, Some("to app"))
        );
        assert_eq!(v.folder.as_deref(), Some("/Users/me/dev/app"));
    }

    #[test]
    fn worktree_and_its_setup() {
        let v = note_view("Working in a worktree of its own at ~/dev/me/threadbear-threads/a3e6, on the branch tb/notes-look. tb land puts it on main.");
        assert_eq!(
            (v.headline.as_str(), v.detail.as_deref()),
            ("Own worktree", Some("tb/notes-look"))
        );
        assert_eq!(
            v.folder.as_deref(),
            Some("~/dev/me/threadbear-threads/a3e6")
        );
        let v = note_view("Didn't run the worktree's setup (npm ci): its patch or a script it runs changed since it was checked.");
        assert_eq!(
            (v.tone, v.headline.as_str(), v.detail.as_deref()),
            (NoteTone::Warning, "Setup not run", Some("npm ci"))
        );
    }

    #[test]
    fn unknown_sentences_still_get_a_pill() {
        let v = note_view("Closed with this thread: #12 notes look.");
        assert_eq!(
            (v.headline.as_str(), v.detail.as_deref()),
            ("Closed with this thread", Some("#12 notes look"))
        );
        let v = note_view("Compacted the conversation");
        assert_eq!(
            (v.headline.as_str(), v.detail.as_deref()),
            ("Compacted the conversation", None)
        );
        assert!(!v.opens());
        let long = "Threadbear updated while this waited 12 minutes for an answer, so the request lapsed and the agent was told.";
        let v = note_view(long);
        assert!(v.headline.ends_with('…'));
        assert!(v.opens());
        let v = note_view(
            "Couldn't do the thing because of a long reason that goes on for a while longer.",
        );
        assert_eq!(v.tone, NoteTone::Warning);
    }

    #[test]
    fn a_wait_line_is_a_wake_pill() {
        use crate::reducer::event::{BackgroundKind, BackgroundTask};
        use crate::reducer::TurnGap;
        let restart = TurnGap {
            from: 0.,
            to: 480.,
            woke_by: vec![],
            runner_wake: Some("The Threadbear app restarted onto f49286a47".into()),
        };
        let v = gap_view(&restart);
        assert_eq!(v.kind, NoteKind::Later);
        assert_eq!(v.headline, "8 min later");
        assert_eq!(
            v.detail.as_deref(),
            Some("The Threadbear app restarted onto f49286a47")
        );
        assert!(!v.opens());
        let two = TurnGap {
            from: 0.,
            to: 44.,
            woke_by: vec![
                BackgroundTask::new(BackgroundKind::Agent, "Mine the repo", true),
                BackgroundTask::new(BackgroundKind::Agent, "Check the docs", true),
            ],
            runner_wake: None,
        };
        let v = gap_view(&two);
        assert_eq!(v.headline, "44s later");
        assert!(v.opens());
        assert_eq!(v.facts.len(), 2);
        assert_eq!(v.facts[0].label, "Sub-agent");
        assert_eq!(v.facts[0].value, "Mine the repo");
    }

    // Option A of the icon set (Mike, 19 Dec 2026): each session note is its
    // own kind, so its own icon, and a lifted hold isn't drawn as a hold.
    #[test]
    fn session_notes_and_a_lifted_hold_get_kinds_of_their_own() {
        let kinds = [
            ("Compacted the conversation.", NoteKind::Compact),
            (
                "Couldn't compact the conversation: too short.",
                NoteKind::Compact,
            ),
            ("Resumed session.", NoteKind::Resume),
            ("Cleared the conversation.", NoteKind::Clear),
            (
                "Couldn't resume the earlier session, so this is a new one.",
                NoteKind::NewSession,
            ),
            (
                "Started a new session in /Users/me/dev/app on Claude 2.",
                NoteKind::NewSession,
            ),
            ("Runner restarted.", NoteKind::Session),
            ("Stopped background work.", NoteKind::Stopped),
            (
                "You've written here, so its agent is back to full access.",
                NoteKind::Lifted,
            ),
            (
                "An email started this, so it is read-only until you write.",
                NoteKind::Outside,
            ),
        ];
        for (text, kind) in kinds {
            assert_eq!(note_view(text).kind, kind, "{text}");
        }
    }
}
