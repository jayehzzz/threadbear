//! Comments left on a PR's lines of code (GitHub's review threads), as
//! Activity shows them: a thread is one entry of kind `line`, with where on the
//! code it is (`PrCode`) and the replies under it. Mike asked for them on 23
//! Dec 2026, among the other comments in time order. Also which entries the
//! Filter button leaves in, and finding a comment wherever it is.

use crate::inbox::parse_ms;
use crate::pull_requests::{PrActivity, PrCode};

/// Every comment on the PR, the replies on lines of code too: each thread's
/// after its first, in the order the threads come.
pub fn list_said(activity: &[PrActivity]) -> impl DoubleEndedIterator<Item = &PrActivity> {
    activity
        .iter()
        .flat_map(|a| std::iter::once(a).chain(a.replies.iter()))
}

/// The comment `is` picks, and the thread on a line of code it's in.
pub fn find_said(
    activity: &[PrActivity],
    is: impl Fn(&PrActivity) -> bool,
) -> Option<(&PrActivity, Option<&PrCode>)> {
    activity.iter().find_map(|a| {
        std::iter::once(a)
            .chain(a.replies.iter())
            .find(|c| is(c))
            .map(|c| (c, a.code.as_ref()))
    })
}

pub fn find_said_mut(
    activity: &mut [PrActivity],
    is: impl Fn(&PrActivity) -> bool,
) -> Option<&mut PrActivity> {
    activity
        .iter_mut()
        .flat_map(|a| {
            let PrActivity { replies, .. } = a;
            // Split here, as the entry and its replies can't both be borrowed.
            let hit = replies.iter().position(&is);
            match hit {
                Some(i) => a.replies.get_mut(i),
                None => is(a).then_some(a),
            }
        })
        .next()
}

/// The thread on a line of code with GitHub's id `thread`.
pub fn find_thread<'a>(activity: &'a [PrActivity], thread: &str) -> Option<&'a PrActivity> {
    activity
        .iter()
        .find(|a| a.code.as_ref().is_some_and(|c| c.thread == thread))
}

/// Whether an entry is drawn as one line until it's clicked: a bot's, and on
/// a line of code one that's resolved or that no person has a word in.
pub fn starts_folded(a: &PrActivity) -> bool {
    match &a.code {
        Some(code) => code.resolved || (a.bot && a.replies.iter().all(|r| r.bot)),
        None => a.bot,
    }
}

/// The file's name and the folder it's in.
pub fn split_path(path: &str) -> (&str, &str) {
    match path.rsplit_once('/') {
        Some((folder, name)) => (name, folder),
        None => (path, ""),
    }
}

/// "line 42", "lines 40 to 42", or "the whole file".
pub fn describe_lines(code: &PrCode) -> String {
    match (code.start_line, code.line) {
        (Some(a), Some(b)) => format!("lines {a} to {b}"),
        (None, Some(n)) => format!("line {n}"),
        _ => "the whole file".into(),
    }
}

/// "upload.ts:42", for a folded row and over the reply box.
pub fn short_place(code: &PrCode) -> String {
    let (name, _) = split_path(&code.path);
    match code.line {
        Some(n) => format!("{name}:{n}"),
        None => name.to_owned(),
    }
}

/// How many of a thread's replies came since the last look, not counting
/// yours. The thread itself stays where it is in time.
pub fn count_new_replies(a: &PrActivity, seen: Option<i64>) -> usize {
    a.replies.iter().filter(|r| is_new(r, seen)).count()
}

/// Whether a comment came since the last look. Yours never did.
pub fn is_new(a: &PrActivity, seen: Option<i64>) -> bool {
    seen.is_some_and(|seen| !a.mine && parse_ms(&a.at).is_some_and(|at| at > seen))
}

// ---------------------------------------------------------------- filter

/// Which entries Activity shows, one choice from its Filter button. Kept only
/// while the PR's on show, so it never hides feedback on a later look.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ActivityFilter {
    #[default]
    Everything,
    People,
    /// Since the last look, a reply on an older line too: the thread itself
    /// stays where it is in time, which can be a long way up.
    New,
    /// Still open on a line of code.
    Unresolved,
}

impl ActivityFilter {
    pub const ALL: [ActivityFilter; 4] = [
        ActivityFilter::Everything,
        ActivityFilter::People,
        ActivityFilter::New,
        ActivityFilter::Unresolved,
    ];

    pub fn title(self) -> &'static str {
        match self {
            ActivityFilter::Everything => "Everything",
            ActivityFilter::People => "People",
            ActivityFilter::New => "New since you last looked",
            ActivityFilter::Unresolved => "Unresolved on code",
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            ActivityFilter::Everything => "everything",
            ActivityFilter::People => "people",
            ActivityFilter::New => "new",
            ActivityFilter::Unresolved => "unresolved",
        }
    }

    pub fn parse(id: &str) -> Option<ActivityFilter> {
        ActivityFilter::ALL.into_iter().find(|f| f.id() == id)
    }

    /// People is anything a person has a word in, a bot's thread they
    /// answered too.
    pub fn takes(self, a: &PrActivity, seen: Option<i64>) -> bool {
        match self {
            ActivityFilter::Everything => true,
            ActivityFilter::People => !a.bot || a.replies.iter().any(|r| !r.bot),
            ActivityFilter::New => is_new(a, seen) || count_new_replies(a, seen) > 0,
            ActivityFilter::Unresolved => a.code.as_ref().is_some_and(|c| !c.resolved),
        }
    }

    pub fn count(self, activity: &[PrActivity], seen: Option<i64>) -> usize {
        activity.iter().filter(|a| self.takes(a, seen)).count()
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "a test: a panic is its failure, with the line"
)]
mod tests {
    use super::*;
    use serde_json::json;

    fn comment(author: &str, bot: bool, at: &str) -> serde_json::Value {
        json!({ "kind": "line", "author": author, "bot": bot, "at": at, "id": format!("PRRC_{author}{at}") })
    }

    fn thread(
        author: &str,
        bot: bool,
        resolved: bool,
        replies: Vec<serde_json::Value>,
    ) -> PrActivity {
        let mut a = comment(author, bot, "2026-12-01T00:00:00Z");
        a["code"] = json!({ "thread": format!("PRRT_{author}"), "path": "src/deep/upload.ts", "line": 42, "resolved": resolved });
        a["replies"] = json!(replies);
        serde_json::from_value(a).unwrap()
    }

    #[test]
    fn a_thread_folds_once_resolved_or_with_only_bots_in_it() {
        assert!(!starts_folded(&thread("ann", false, false, vec![])));
        assert!(starts_folded(&thread("ann", false, true, vec![])));
        assert!(starts_folded(&thread("bot", true, false, vec![])));
        let answered = vec![comment("ann", false, "2026-12-02T00:00:00Z")];
        assert!(!starts_folded(&thread("bot", true, false, answered)));
    }

    #[test]
    fn a_reply_is_found_with_the_line_it_is_on() {
        let reply = comment("ann", false, "2026-12-02T00:00:00Z");
        let mut activity = vec![
            thread("bob", false, false, vec![]),
            thread("bot", true, false, vec![reply]),
        ];
        let (a, code) = find_said(&activity, |a| a.author == "ann").unwrap();
        assert_eq!(a.author, "ann");
        assert_eq!(code.unwrap().thread, "PRRT_bot");
        find_said_mut(&mut activity, |a| a.author == "ann")
            .unwrap()
            .body = "changed".into();
        assert_eq!(activity[1].replies[0].body, "changed");
        find_said_mut(&mut activity, |a| a.author == "bot")
            .unwrap()
            .body = "root".into();
        assert_eq!(activity[1].body, "root");
        assert!(find_said_mut(&mut activity, |a| a.author == "zed").is_none());
        assert_eq!(list_said(&activity).count(), 3);
    }

    #[test]
    fn places_in_words() {
        let mut code = thread("bob", false, false, vec![]).code.unwrap();
        assert_eq!(short_place(&code), "upload.ts:42");
        assert_eq!(describe_lines(&code), "line 42");
        code.start_line = Some(40);
        assert_eq!(describe_lines(&code), "lines 40 to 42");
        (code.line, code.start_line) = (None, None);
        assert_eq!(describe_lines(&code), "the whole file");
        assert_eq!(short_place(&code), "upload.ts");
        assert_eq!(split_path("a/b/c.rs"), ("c.rs", "a/b"));
    }

    #[test]
    fn the_filter_keeps_a_bot_thread_a_person_answered_under_people() {
        let answered = vec![comment("ann", false, "2026-12-02T00:00:00Z")];
        let activity = vec![
            thread("bot", true, false, answered),
            thread("bot", true, true, vec![]),
            thread("ann", false, true, vec![]),
        ];
        let seen = parse_ms("2026-12-01T12:00:00Z");
        assert_eq!(
            ActivityFilter::ALL.map(|f| f.count(&activity, seen)),
            [3, 2, 1, 1],
            "everything, people, new, unresolved"
        );
        assert_eq!(ActivityFilter::New.count(&activity, None), 0);
        assert_eq!(ActivityFilter::parse("new"), Some(ActivityFilter::New));
    }

    #[test]
    fn a_reply_since_the_last_look_is_new_unless_it_is_yours() {
        let mut a = thread(
            "bob",
            false,
            false,
            vec![
                comment("ann", false, "2026-12-02T00:00:00Z"),
                comment("me", false, "2026-12-03T00:00:00Z"),
            ],
        );
        a.replies[1].mine = true;
        let seen = parse_ms("2026-12-01T12:00:00Z");
        assert_eq!(count_new_replies(&a, seen), 1);
        assert_eq!(count_new_replies(&a, None), 0);
    }
}
