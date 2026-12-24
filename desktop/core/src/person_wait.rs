//! A thread hibernating until a person writes, answers, sends or approves
//! something, and the message that woke one (docs/protocol/hibernation.md,
//! "Waiting on a person"). Mike picked the look on 22 Dec 2026 (Threadbear
//! review 1b8fec17): a card in the thread saying who it waits for, which
//! gives way to their message when it lands, and the same words on its
//! sidebar row. A face and an app's mark only ever go on a message that
//! has come: before that nothing is watching one chat, so a face there
//! would say something that isn't so (Gemini's point).
use crate::inbox::ThreadSummary;
use crate::sidebar::until_words;
use chrono::{DateTime, Datelike as _, TimeZone};
use serde::Deserialize;

/// Longer than this and the words are cut (the runner caps them too).
const WHAT_CHARS: usize = 160;
/// The runner sends about 2,000 of a message; more isn't drawn.
const TEXT_CHARS: usize = 4_000;

/// Whom a hibernating thread waits for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersonWait {
    /// After "Waiting for": "Priya to send the test files".
    pub what: String,
    /// The words it was hibernated with, to change them.
    pub said: String,
    /// Its own agent put it away, not Mike.
    pub agent: bool,
    /// The email watcher can wake it on their email or direct message.
    pub watched: bool,
    /// The latest it waits.
    pub until_ms: Option<i64>,
    /// Its agent only starts on their message once Mike writes (Codex).
    pub starts_with_mike: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
struct Wire {
    #[serde(deserialize_with = "crate::wire::field")]
    said: String,
    #[serde(deserialize_with = "crate::wire::field")]
    person: Option<String>,
    #[serde(deserialize_with = "crate::wire::field")]
    watched: bool,
    #[serde(deserialize_with = "crate::wire::field")]
    pending: bool,
    #[serde(deserialize_with = "crate::wire::field")]
    agent: bool,
}

/// Without what hides or reorders the words around it. The joiners stay:
/// some emoji and scripts need them.
fn shown(text: &str) -> String {
    text.chars()
        .filter(|&c| {
            matches!(c, '\n' | '\t' | '\u{200c}' | '\u{200d}') || !crate::open_policy::hides(c)
        })
        .collect()
}

/// One line, trimmed and capped.
fn one_line(text: &str, max: usize) -> String {
    let words = shown(&text.split_whitespace().collect::<Vec<_>>().join(" "));
    let words = words.trim();
    if words.chars().count() <= max {
        return words.to_owned();
    }
    let cut: String = words.chars().take(max).collect();
    format!("{}…", cut.trim_end())
}

impl ThreadSummary {
    /// Whom it's waiting for, while it's hibernating for that.
    pub fn person_wait(&self, now_ms: i64) -> Option<PersonWait> {
        if self.is_archived() || !self.snoozed(now_ms) {
            return None;
        }
        let wire: Wire = crate::wire::read(self.wake_when.clone()?)?;
        let what = one_line(&wire.person.unwrap_or_default(), WHAT_CHARS);
        if wire.pending || what.is_empty() {
            return None;
        }
        Some(PersonWait {
            what,
            said: wire.said,
            agent: wire.agent,
            watched: wire.watched,
            until_ms: self.wake_time(),
            starts_with_mike: self.provider == "codex",
        })
    }

    /// What its sidebar row says where its place would be, and the tooltip:
    /// whom it waits for, or whose message just woke it.
    pub fn person_line<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> Option<(String, String)> {
        match self.person_wait(now.timestamp_millis()) {
            Some(wait) => Some((wait.title(), wait.tip(now))),
            None => self.woke_for().map(|w| (w.line(), w.tip())),
        }
    }

    /// Whose message just woke it, while "Not it, keep waiting" can still
    /// put it back.
    pub fn woke_for(&self) -> Option<WokeFor> {
        if self.is_archived() {
            return None;
        }
        let woke: WokeFor = crate::wire::read(self.keep_waiting.clone()?)?;
        let from = one_line(&woke.from, 60);
        let app = woke.app.map(|a| one_line(&a, 24)).filter(|a| !a.is_empty());
        (!from.is_empty() && !woke.id.is_empty()).then_some(WokeFor {
            id: woke.id,
            from,
            app,
        })
    }
}

/// `ThreadSummary.keepWaiting`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct WokeFor {
    /// Which message (`WokenBy::id`): sending that one back is all "Not it,
    /// keep waiting" does, never one that came since.
    #[serde(deserialize_with = "crate::wire::field")]
    pub id: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub from: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub app: Option<String>,
}

impl WokeFor {
    /// The sidebar row's words: "Priya replied".
    pub fn line(&self) -> String {
        format!("{} replied", self.from)
    }

    /// The row's tooltip.
    pub fn tip(&self) -> String {
        match &self.app {
            Some(app) => format!("Woke up for {}'s {app} message", self.from),
            None => format!("Woke up for {}'s email", self.from),
        }
    }
}

impl PersonWait {
    /// The card's title and the sidebar row's words.
    pub fn title(&self) -> String {
        format!("Waiting for {}", self.what)
    }

    /// What wakes it, under the title.
    pub fn wakes<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> String {
        // No break inside the time ("Fri / 9:00 am") in a narrow window.
        let latest = self
            .until_ms
            .map(|at| latest_words(at, now).replace(' ', "\u{a0}"));
        let line = match (self.watched, latest) {
            (true, Some(when)) => format!("Wakes on an email or direct message, or {when}"),
            (true, None) => "Wakes on an email or direct message".to_owned(),
            (false, Some(when)) => {
                format!("Wakes {when}. Threadbear isn't watching for the reply here.")
            }
            (false, None) => "Threadbear isn't watching for the reply here.".to_owned(),
        };
        if self.watched && self.starts_with_mike {
            format!("{line}. Its agent reads it when you write.")
        } else {
            line
        }
    }

    /// The row's time: "by Fri".
    pub fn by<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> String {
        let Some(at) = self.until_ms else {
            return String::new();
        };
        let Some(date) = now.timezone().timestamp_millis_opt(at).single() else {
            return String::new();
        };
        let days = (date.date_naive() - now.date_naive()).num_days();
        if days <= 0 {
            format!("by {}", until_words(at, now))
        } else if days < 7 {
            format!("by {}", weekday(date.weekday()))
        } else {
            format!("by {} {}", date.day(), month(date.month()))
        }
    }

    /// The row's tooltip: all of it, and whose words they were.
    pub fn tip<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> String {
        let who = if self.agent { "The agent" } else { "You" };
        let wakes = self.wakes(now);
        let wakes = wakes.trim_end_matches('.');
        if self.said.trim().is_empty() {
            return format!("{}. {wakes}.", self.title());
        }
        format!(
            "{}. {wakes}. {who} said \"{}\".",
            self.title(),
            self.said.trim()
        )
    }

    /// Its words for the "Hibernate until" box, without the "until".
    pub fn words_to_edit(&self) -> String {
        let said = self.said.trim();
        match said.get(..6) {
            Some(start) if start.eq_ignore_ascii_case("until ") => said[6..].trim_start(),
            _ => said,
        }
        .to_owned()
    }

    /// Whether a transcript's note is the one saying it hibernated for this,
    /// which the card stands in for.
    pub fn covers_note(&self, note: &str) -> bool {
        note.starts_with("Hibernating until ") || note.starts_with("Back to waiting for ")
    }
}

/// "Fri 9:00 am" this week, "4 Jan, 9:00 am" after that, when a weekday
/// alone would be the wrong one.
fn latest_words<Tz: TimeZone>(at: i64, now: &DateTime<Tz>) -> String {
    let words = until_words(at, now);
    let Some(date) = now.timezone().timestamp_millis_opt(at).single() else {
        return words;
    };
    if (date.date_naive() - now.date_naive()).num_days() < 7 {
        return words;
    }
    let clock = words.split_once(' ').map_or(words.as_str(), |(_, c)| c);
    format!("{} {}, {clock}", date.day(), month(date.month()))
}

fn weekday(day: chrono::Weekday) -> &'static str {
    use chrono::Weekday::{Fri, Mon, Sat, Sun, Thu, Tue, Wed};
    match day {
        Mon => "Mon",
        Tue => "Tue",
        Wed => "Wed",
        Thu => "Thu",
        Fri => "Fri",
        Sat => "Sat",
        Sun => "Sun",
    }
}

fn month(month: u32) -> &'static str {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    MONTHS[(month as usize).saturating_sub(1).min(11)]
}

/// The message that woke a thread (`reply` on a runner's `user.message` or a
/// `system.note`). Written by whoever sent it: its words are only ever drawn
/// as plain text.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct WokenBy {
    #[serde(deserialize_with = "crate::wire::field")]
    pub id: String,
    #[serde(deserialize_with = "crate::wire::field")]
    pub from: String,
    /// "Slack"; none for an email.
    #[serde(deserialize_with = "crate::wire::field")]
    pub app: Option<String>,
    #[serde(deserialize_with = "crate::wire::field")]
    pub subject: Option<String>,
    #[serde(deserialize_with = "crate::wire::field")]
    pub text: Option<String>,
    #[serde(deserialize_with = "crate::wire::field")]
    pub at: Option<String>,
    #[serde(deserialize_with = "crate::wire::field")]
    pub url: Option<String>,
    /// Kept for its agent until Mike writes (`system.note`'s, on Codex).
    #[serde(skip)]
    pub held: bool,
}

impl WokenBy {
    /// None without a sender. One with no words (a picture, a file) is still
    /// theirs, and may still be the wrong one.
    pub fn read(value: serde_json::Value) -> Option<WokenBy> {
        let mut by: WokenBy = crate::wire::read(value)?;
        by.from = one_line(&by.from, 60);
        by.app = by.app.map(|a| one_line(&a, 24)).filter(|a| !a.is_empty());
        by.subject = by
            .subject
            .map(|s| one_line(&s, 200))
            .filter(|s| !s.is_empty());
        by.text = by
            .text
            .map(|t| {
                let kept: String = shown(&t).chars().take(TEXT_CHARS).collect();
                kept.trim().to_owned()
            })
            .filter(|t| !t.is_empty());
        by.url = by.url.filter(|u| link_host(u).is_some());
        (!by.from.is_empty()).then_some(by)
    }

    /// Up to two letters for the face: "Priya Shah" is PS.
    pub fn initials(&self) -> String {
        let letters: Vec<char> = self
            .from
            .split_whitespace()
            .filter_map(|w| w.chars().find(|c| c.is_alphanumeric()))
            .collect();
        match letters.as_slice() {
            [] => "?".to_owned(),
            [one] => one.to_uppercase().collect(),
            [first, .., last] => first.to_uppercase().chain(last.to_uppercase()).collect(),
        }
    }

    /// The face's colour in degrees: the same person keeps the same one.
    pub fn hue(&self) -> u32 {
        self.from
            .bytes()
            .fold(7u32, |h, b| h.wrapping_mul(31).wrapping_add(b.into()))
            % 360
    }

    pub fn is_slack(&self) -> bool {
        self.app
            .as_deref()
            .is_some_and(|a| a.eq_ignore_ascii_case("slack"))
    }

    /// The link's words: "Open in Slack", "Open the email", or the site's
    /// name when it isn't that app's own ("Open on example.com"), so the
    /// words never say one place and open another.
    pub fn open_label(&self) -> String {
        let host = self.url.as_deref().and_then(link_host).unwrap_or_default();
        let app = self.app.as_deref().unwrap_or_default().to_lowercase();
        let own: &[&str] = match app.as_str() {
            "" => &[
                "mail.google.com",
                "outlook.live.com",
                "outlook.cloud.microsoft",
                "outlook.office.com",
                "outlook.office365.com",
                "mail.yahoo.com",
                "app.fastmail.com",
                "www.icloud.com",
            ],
            "slack" => &["slack.com"],
            "messenger" => &["messenger.com", "facebook.com"],
            "whatsapp" => &["whatsapp.com", "wa.me"],
            "instagram" => &["instagram.com"],
            "telegram" => &["telegram.org", "t.me"],
            "discord" => &["discord.com"],
            _ => &[],
        };
        let is_own = own
            .iter()
            .any(|o| host == *o || host.strip_suffix(o).is_some_and(|h| h.ends_with('.')));
        match &self.app {
            _ if host == SLACK_APP => "Open in Slack".to_owned(),
            _ if !is_own => format!("Open on {host}"),
            Some(app) => format!("Open in {app}"),
            None => "Open the email".to_owned(),
        }
    }

    /// For copying as Markdown: who, then their words in a fence nothing in
    /// them can close, so a picture or a heading in them stays words.
    pub fn markdown(&self) -> (String, String) {
        let from = self
            .from
            .chars()
            .filter(|c| !"`*_[]<>!#\\|~".contains(*c))
            .collect::<String>();
        let words = self.words();
        let longest = words
            .split(|c| c != '`')
            .map(str::len)
            .max()
            .unwrap_or_default();
        let fence = "`".repeat(longest.max(2) + 1);
        (from, format!("{fence}text\n{words}\n{fence}"))
    }

    /// What they wrote, the subject first, or that there's nothing to read.
    pub fn words(&self) -> String {
        match (&self.subject, &self.text) {
            (Some(subject), Some(text)) => format!("{subject}\n\n{text}"),
            (Some(one), None) | (None, Some(one)) => one.clone(),
            (None, None) => NO_WORDS.to_owned(),
        }
    }

    pub fn has_words(&self) -> bool {
        self.subject.is_some() || self.text.is_some()
    }
}

/// For a message that's only a picture, a file or a link.
pub const NO_WORDS: &str = "No words in this one, only a file, picture or link.";

/// `link_host` of a `slack://` link, which opens the app itself.
const SLACK_APP: &str = "slack:";

/// Where a link in a message goes: only an `https://` one to a plain host
/// (no name or password before it, which can pass for one) or a `slack://`
/// one. None for anything else, which isn't offered.
fn link_host(url: &str) -> Option<String> {
    if url.len() > 2_048 || !url.bytes().all(|b| b.is_ascii_graphic() && b != b'\\') {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    if scheme.eq_ignore_ascii_case("slack") {
        // One that asks first is opened only up to its own cap.
        return (url.len() <= crate::open_policy::MAX_ASK_LINK).then(|| SLACK_APP.to_owned());
    }
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let host = match authority.split_once(':') {
        Some((host, port))
            if port.bytes().all(|b| b.is_ascii_digit())
                && port.len() <= 5
                && port.parse::<u16>().is_ok_and(|p| p > 0) =>
        {
            host
        }
        Some(_) => return None,
        None => authority,
    };
    // A dot with nothing before it (".slack.com") isn't that site.
    let plain = |label: &str| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    host.split('.')
        .all(plain)
        .then(|| host.to_ascii_lowercase())
}

/// A thread's note as it's copied with the thread: one can name an email's
/// subject, so a link or a tag in it stays words. The backslash first, or one
/// already there would undo the next.
pub fn copied_note(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace('<', "\\<")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn now() -> DateTime<chrono::FixedOffset> {
        DateTime::parse_from_rfc3339("2026-12-22T10:00:00+08:00").unwrap()
    }

    fn waiting(extra: serde_json::Value) -> ThreadSummary {
        let mut t = json!({
            "id": "t1", "title": "Cascade delete docs", "provider": "claude",
            "snoozedUntil": "2026-12-25T01:00:00.000Z",
            "wakeWhen": {
                "said": "until Priya sends the test files, or Friday",
                "topic": "Priya has sent the test files",
                "person": "Priya to send the test files",
                "agent": true, "watched": true,
            },
        });
        for (k, v) in extra.as_object().unwrap() {
            t[k] = v.clone();
        }
        serde_json::from_value(t).unwrap()
    }

    #[test]
    fn says_who_it_waits_for_and_what_wakes_it() {
        let now = now();
        let w = waiting(json!({}))
            .person_wait(now.timestamp_millis())
            .unwrap();
        assert_eq!(w.title(), "Waiting for Priya to send the test files");
        let when = until_words(w.until_ms.unwrap(), &now).replace(' ', "\u{a0}");
        assert_eq!(
            w.wakes(&now),
            format!("Wakes on an email or direct message, or {when}")
        );
        assert_eq!(w.by(&now), "by Fri");
        assert!(w
            .tip(&now)
            .ends_with("The agent said \"until Priya sends the test files, or Friday\"."));
        assert!(w.covers_note("Hibernating until Priya has sent the test files."));
        assert!(!w.covers_note("Moved to another login"));
        assert_eq!(w.words_to_edit(), "Priya sends the test files, or Friday");
    }

    #[test]
    fn a_wait_nobody_watches_or_codex_says_so() {
        let now = now();
        let ms = now.timestamp_millis();
        let when = json!({ "said": "until Priya replies", "person": "Priya to reply" });
        let blind = waiting(json!({ "wakeWhen": when }))
            .person_wait(ms)
            .unwrap();
        assert!(blind
            .wakes(&now)
            .ends_with("Threadbear isn't watching for the reply here."));
        assert!(blind
            .tip(&now)
            .ends_with("You said \"until Priya replies\"."));
        let codex = waiting(json!({ "provider": "codex" }))
            .person_wait(ms)
            .unwrap();
        assert!(codex
            .wakes(&now)
            .ends_with("Its agent reads it when you write."));
    }

    #[test]
    fn far_off_and_same_day_limits_are_worded_for_their_distance() {
        let now = now();
        let ms = now.timestamp_millis();
        let far = waiting(json!({ "snoozedUntil": "2027-01-04T01:00:00.000Z" }))
            .person_wait(ms)
            .unwrap();
        assert_eq!(far.by(&now), "by 4 Jan");
        assert!(far.wakes(&now).contains("or 4\u{a0}Jan,\u{a0}9:00"));
        let today = waiting(json!({ "snoozedUntil": "2026-12-22T09:00:00.000Z" }))
            .person_wait(ms)
            .unwrap();
        assert_eq!(
            today.by(&now),
            format!("by {}", until_words(today.until_ms.unwrap(), &now))
        );
        // No real time at all: nothing to say.
        let open = waiting(json!({ "snoozedUntil": "9999-12-31T00:00:00.000Z" }))
            .person_wait(ms)
            .unwrap();
        assert_eq!(open.by(&now), "");
        assert_eq!(open.wakes(&now), "Wakes on an email or direct message");
    }

    #[test]
    fn no_wait_without_a_person_or_once_its_over() {
        let ms = now().timestamp_millis();
        for extra in [
            json!({ "wakeWhen": { "said": "until the build ships", "topic": "the build has shipped", "agent": true } }),
            json!({ "wakeWhen": { "said": "x", "person": true } }),
            json!({ "wakeWhen": { "said": "x", "person": "  " } }),
            json!({ "wakeWhen": { "said": "x", "person": "Priya to reply", "pending": true } }),
            json!({ "snoozedUntil": "2026-12-21T00:00:00.000Z" }),
            json!({ "archivedAt": "2026-12-21T00:00:00.000Z" }),
        ] {
            assert_eq!(waiting(extra.clone()).person_wait(ms), None, "{extra}");
        }
    }

    #[test]
    fn reads_the_message_that_woke_it_and_nothing_unsafe() {
        let by = WokenBy::read(json!({
            "from": "Priya  Shah", "app": "Slack", "text": " Here are the files. ",
            "url": "https://example.slack.com/archives/D1/p1",
        }))
        .unwrap();
        assert_eq!(
            (by.from.as_str(), by.initials().as_str()),
            ("Priya Shah", "PS")
        );
        assert_eq!(by.text.as_deref(), Some("Here are the files."));
        assert!(by.is_slack());
        assert_eq!(by.open_label(), "Open in Slack");
        for url in [
            "file:///etc/hosts",
            "http://example.com",
            "javascript:x",
            "https:example.com",
            "https://",
            "https://slack.com@example.com/x",
            "https://slack.com:x@example.com/x",
            "https://example.com\\@slack.com/x",
            "https://example.com/\u{202e}moc",
            "https://example.com/a b",
            "https://sl\u{430}ck.com/x",
        ] {
            let by = WokenBy::read(json!({ "from": "A", "text": "b", "url": url })).unwrap();
            assert_eq!(by.url, None, "{url}");
        }
        assert_eq!(WokenBy::read(json!({ "from": "", "text": "b" })), None);
        assert_eq!(WokenBy::read(json!({ "text": "b" })), None);
        let bare = WokenBy::read(json!({ "from": "A", "text": " " })).unwrap();
        assert_eq!((bare.has_words(), bare.words().as_str()), (false, NO_WORDS));
        assert_eq!(WokenBy::read(json!("A")), None);
    }

    #[test]
    fn a_link_says_where_it_goes() {
        for (app, url, words) in [
            (
                Some("Slack"),
                "https://app.slack.com/client/T1/D1",
                "Open in Slack",
            ),
            (Some("Slack"), "slack://channel?id=D1", "Open in Slack"),
            (Some("Slack"), "HTTPS://Slack.com/x", "Open in Slack"),
            (
                Some("Slack"),
                "https://notslack.com/x",
                "Open on notslack.com",
            ),
            (
                Some("Slack"),
                "https://slack.com.example.com:443/x",
                "Open on slack.com.example.com",
            ),
            (
                Some("Carrier"),
                "https://example.com/x",
                "Open on example.com",
            ),
            (
                None,
                "https://mail.google.com/mail/u/0/#all/1",
                "Open the email",
            ),
            (
                None,
                "https://outlook.cloud.microsoft/mail/id/A",
                "Open the email",
            ),
            (None, "slack://channel?id=D1", "Open in Slack"),
            (None, "https://example.com/x", "Open on example.com"),
        ] {
            let by = WokenBy::read(json!({ "from": "A", "app": app, "text": "b", "url": url }));
            assert_eq!(by.unwrap().open_label(), words, "{url}");
        }
    }

    #[test]
    fn nothing_in_a_message_hides_reorders_or_floods() {
        let by = WokenBy::read(json!({
            "from": "Pri\u{202e}ya\u{0}", "app": " \u{200b} ", "subject": "a\u{2066}b",
            "text": format!("one\n\u{1b}[31mtwo \u{1f469}\u{200d}\u{1f4bb}{}", "x".repeat(9_000)),
        }))
        .unwrap();
        assert_eq!((by.from.as_str(), by.app.as_deref()), ("Priya", None));
        assert_eq!(by.subject.as_deref(), Some("ab"));
        let text = by.text.unwrap();
        assert!(text.starts_with("one\n[31mtwo \u{1f469}\u{200d}\u{1f4bb}x"));
        assert_eq!(text.chars().count(), TEXT_CHARS);
    }

    #[test]
    fn a_copied_note_keeps_a_link_in_a_subject_as_words() {
        assert_eq!(
            copied_note(r"Kept [this](https://a.example) <b>"),
            r"Kept \[this](https://a.example) \<b>"
        );
        // A backslash of the sender's own would otherwise eat ours.
        assert_eq!(
            copied_note(r"Kept \[this](https://a.example)"),
            r"Kept \\\[this](https://a.example)"
        );
    }

    #[test]
    fn copied_as_markdown_their_words_stay_words() {
        let by = WokenBy::read(json!({
            "from": "![P](x)", "subject": "# Hi", "text": "```\n![x](https://example.com/p.png)",
        }))
        .unwrap();
        let (from, words) = by.markdown();
        assert_eq!(from, "P(x)");
        assert_eq!(
            words,
            "````text\n# Hi\n\n```\n![x](https://example.com/p.png)\n````"
        );
    }

    #[test]
    fn a_woken_row_says_who_replied() {
        let t = waiting(json!({ "keepWaiting": { "id": "m1", "from": "Priya", "app": "Slack" } }));
        let woke = t.woke_for().unwrap();
        assert_eq!(woke.line(), "Priya replied");
        assert_eq!(woke.tip(), "Woke up for Priya's Slack message");
        let row = |t: &ThreadSummary| t.person_line(&now()).map(|(line, _)| line);
        assert_eq!(
            row(&t).as_deref(),
            Some("Waiting for Priya to send the test files")
        );
        let awake = waiting(
            json!({ "snoozedUntil": null, "wakeWhen": null, "keepWaiting": { "id": "m1", "from": "Priya" } }),
        );
        assert_eq!(row(&awake).as_deref(), Some("Priya replied"));
        for none in [
            json!({}),
            json!({ "from": "Priya" }),
            json!({ "id": "m1", "from": " " }),
        ] {
            assert_eq!(waiting(json!({ "keepWaiting": none })).woke_for(), None);
        }
        assert_eq!(waiting(json!({})).woke_for(), None);
    }
}
