//! The New task box's pickers: which choices a search keeps and in what
//! order, the number keys for priority, the due-date presets, and the
//! project the box suggests before anything is picked. The GPUI form
//! (`task_workspace.rs`, `TaskCapture`) draws them.

use crate::inbox::fold;
use crate::open_anything::match_quality;
use crate::project_tasks::Priority;
pub use chrono::NaiveDate;
use chrono::{Datelike as _, Duration, Weekday};

/// The Mac's local date, for the due-date presets.
pub fn today() -> NaiveDate {
    chrono::Local::now().date_naive()
}

/// The choices whose title matches `query`, best first, as indexes into
/// `titles`, each with the byte range of the title to show in bold.
///
/// Scored as ⌘K scores names (`open_anything::match_quality`): the title's
/// start, then a word's start, then anywhere, then all the query's words,
/// then its letters in order. Ties keep the list's own order. An empty query
/// keeps everything, unbolded.
pub fn rank_choices(query: &str, titles: &[&str]) -> Vec<(usize, Option<(usize, usize)>)> {
    let query = fold(query.trim());
    if query.is_empty() {
        return (0..titles.len()).map(|i| (i, None)).collect();
    }
    let mut hits: Vec<(i32, usize, Option<(usize, usize)>)> = titles
        .iter()
        .enumerate()
        .filter_map(|(i, title)| {
            let quality = match_quality(&query, &fold(title))?;
            // Bold only when lowercasing kept the title's byte offsets, so
            // the range is safe to slice the title with.
            let lower = title.to_lowercase();
            let bold = (lower.len() == title.len())
                .then(|| lower.find(&query).map(|at| (at, at + query.len())))
                .flatten();
            Some((quality, i, bold))
        })
        .collect();
    hits.sort_by_key(|(quality, i, _)| (std::cmp::Reverse(*quality), *i));
    hits.into_iter().map(|(_, i, bold)| (i, bold)).collect()
}

/// What the box knows about one project when guessing from a title: its id,
/// title, and the titles and tags of its recent tasks.
pub struct ProjectWords<'a> {
    pub id: &'a str,
    pub title: &'a str,
    pub tasks: Vec<&'a str>,
}

/// Words too common in task titles to say which project one is about.
const COMMON: &[&str] = &[
    "about", "after", "again", "also", "before", "build", "check", "could", "does", "done", "from",
    "have", "into", "just", "like", "make", "more", "need", "next", "only", "over", "should",
    "some", "than", "that", "their", "them", "then", "there", "they", "this", "what", "when",
    "where", "which", "will", "with", "would", "your", "fix", "add", "the", "and", "for", "task",
    "tasks", "update", "work",
];

fn title_words(text: &str) -> Vec<String> {
    let mut words: Vec<String> = fold(text)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 4 && !COMMON.contains(w))
        // "videos" and "video" are the same word here.
        .map(|w| match w.strip_suffix('s') {
            Some(stem) if stem.chars().count() >= 4 && !stem.ends_with('s') => stem.to_owned(),
            _ => w.to_owned(),
        })
        .collect();
    words.sort();
    words.dedup();
    words
}

/// The project a title most likely belongs to, and the word that gave it
/// away, from the words it shares with each project's title (worth most) and
/// its recent tasks. Only a clear winner: nothing when no project scores
/// enough or two come close.
pub fn guess_project(title: &str, projects: &[ProjectWords<'_>]) -> Option<(String, String)> {
    let words = title_words(title);
    if words.is_empty() {
        return None;
    }
    let mut scored: Vec<(u32, &str, String)> = projects
        .iter()
        .map(|p| {
            let own = title_words(p.title);
            let tasks: Vec<Vec<String>> = p.tasks.iter().map(|t| title_words(t)).collect();
            let mut score = 0;
            let mut best = (0, String::new());
            for word in &words {
                let mut points = 0;
                if own.contains(word) {
                    points += 6;
                }
                points += tasks.iter().filter(|t| t.contains(word)).count().min(4) as u32;
                if points > best.0 {
                    best = (points, word.clone());
                }
                score += points;
            }
            (score, p.id, best.1)
        })
        .filter(|(score, _, _)| *score > 0)
        .collect();
    scored.sort_by_key(|(score, _, _)| std::cmp::Reverse(*score));
    let (top, id, word) = scored.first()?;
    let runner_up = scored.get(1).map_or(0, |(score, _, _)| *score);
    (*top >= 3 && *top >= runner_up * 2).then(|| ((*id).to_owned(), word.clone()))
}

/// The priority menu's rows in order, each with its number key, as Linear
/// has them: 0 no priority, then urgent to low.
pub const PRIORITY_ROWS: [(Option<Priority>, &str); 5] = [
    (None, "0"),
    (Some(Priority::Urgent), "1"),
    (Some(Priority::High), "2"),
    (Some(Priority::Medium), "3"),
    (Some(Priority::Low), "4"),
];

/// The priority a number key picks in the priority menu, `Some(None)` for 0
/// (no priority), `None` for any other key.
pub fn priority_for_key(key: &str) -> Option<Option<Priority>> {
    PRIORITY_ROWS
        .iter()
        .find(|(_, k)| *k == key)
        .map(|(p, _)| *p)
}

/// A due-date preset in the New task box's Due menu.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DuePreset {
    Today,
    Tomorrow,
    /// The coming Saturday (the next one when today is Saturday or Sunday).
    Weekend,
    /// Next Monday.
    NextWeek,
    /// Two weeks from today.
    TwoWeeks,
    /// The last day of this month (today when today is that day).
    EndOfMonth,
}

impl DuePreset {
    pub const ALL: [Self; 6] = [
        Self::Today,
        Self::Tomorrow,
        Self::Weekend,
        Self::NextWeek,
        Self::TwoWeeks,
        Self::EndOfMonth,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Today => "Today",
            Self::Tomorrow => "Tomorrow",
            Self::Weekend => "This weekend",
            Self::NextWeek => "Next week",
            Self::TwoWeeks => "In 2 weeks",
            Self::EndOfMonth => "End of month",
        }
    }

    /// The date it stands for, from `today` (the Mac's local date).
    pub fn date(self, today: NaiveDate) -> NaiveDate {
        let days_to = |target: Weekday| {
            let now = i64::from(today.weekday().num_days_from_monday());
            let want = i64::from(target.num_days_from_monday());
            let ahead = (want - now).rem_euclid(7);
            if ahead == 0 {
                7
            } else {
                ahead
            }
        };
        match self {
            Self::Today => today,
            Self::Tomorrow => today + Duration::days(1),
            Self::Weekend => today + Duration::days(days_to(Weekday::Sat)),
            Self::NextWeek => today + Duration::days(days_to(Weekday::Mon)),
            Self::TwoWeeks => today + Duration::days(14),
            Self::EndOfMonth => {
                let (y, m) = if today.month() == 12 {
                    (today.year() + 1, 1)
                } else {
                    (today.year(), today.month() + 1)
                };
                NaiveDate::from_ymd_opt(y, m, 1).map_or(today, |first| first - Duration::days(1))
            }
        }
    }
}

/// A due date as the chip shows it: Today, Tomorrow, or a short weekday and
/// date ("Mon 21 Dec").
pub fn due_label(due: NaiveDate, today: NaiveDate) -> String {
    match (due - today).num_days() {
        0 => "Today".to_owned(),
        1 => "Tomorrow".to_owned(),
        _ => due.format("%a %-d %b").to_string(),
    }
}

/// The projects the box suggests before anything is picked: the thread's
/// (the one it was opened from, or the one open), else the project the Tasks
/// page is filtered to. Archived and unknown projects are left out, and at
/// most `max` are kept.
pub fn suggested_projects(
    thread_projects: &[String],
    filtered_project: Option<&str>,
    live: impl Fn(&str) -> bool,
    max: usize,
) -> Vec<String> {
    let from_thread: Vec<String> = thread_projects
        .iter()
        .filter(|id| live(id))
        .take(max)
        .cloned()
        .collect();
    if !from_thread.is_empty() {
        return from_thread;
    }
    filtered_project
        .filter(|id| live(id))
        .map(|id| vec![id.to_owned()])
        .unwrap_or_default()
}

/// Typed text this short (in UTF-16 units, as the runner counts a title) and
/// on one line is the task's title as it stands.
pub const KEEP_AS_TITLE: usize = 60;

/// What the New task box saves for what was typed into it.
#[derive(Debug, PartialEq, Eq)]
pub struct CapturedTask {
    pub title: String,
    /// All of the typed text, when the title isn't all of it.
    pub details: Option<String>,
    /// The runner gives it a better title in the background
    /// (`tasks.create`'s `autoTitle`, docs/protocol/projects.md).
    pub auto_title: bool,
}

/// Short text is the title. Anything longer (a dictated paragraph) saves at
/// once with a rough title from its first words and all of it as details,
/// so nobody waits on a model and nothing is turned down for its length.
pub fn captured_task(text: &str) -> CapturedTask {
    let text = text.trim();
    if !text.contains('\n') && utf16_len(text) <= KEEP_AS_TITLE {
        return CapturedTask {
            title: text.to_owned(),
            details: None,
            auto_title: false,
        };
    }
    CapturedTask {
        title: rough_title(text),
        details: Some(text.to_owned()),
        auto_title: true,
    }
}

/// As `captured_task`, with a reason that came with the box rather than in
/// it (a done card follow-up's why). With one, nothing is left for the
/// runner to title: its title model reads the details, and would fold the
/// reason in. Short text is the title as it stands and the reason the
/// details; text that had to be cut keeps the rough title, with all of the
/// text, a blank line and the reason as details. With none, as
/// `captured_task`.
pub fn captured_task_with_details(text: &str, why: Option<&str>) -> CapturedTask {
    let Some(why) = why.map(str::trim).filter(|w| !w.is_empty()) else {
        return captured_task(text);
    };
    let text = text.trim();
    let title = if !text.contains('\n') && utf16_len(text) <= KEEP_AS_TITLE {
        text.to_owned()
    } else {
        rough_title(text)
    };
    let details = if title == text {
        why.to_owned()
    } else {
        format!("{text}\n\n{why}")
    };
    CapturedTask {
        title,
        details: Some(details),
        auto_title: false,
    }
}

/// How dictated tasks start, which a title can do without.
const OPENINGS: &[&str] = &[
    "i need to ",
    "i want to ",
    "i have to ",
    "i've got to ",
    "i gotta ",
    "i should ",
    "we need to ",
    "we want to ",
    "we have to ",
    "we should ",
    "need to ",
    "remember to ",
    "don't forget to ",
    "can you ",
    "could you ",
    "please ",
];

/// Where the reason starts, after what's to be done.
const REASONS: &[&str] = &[
    " so that ",
    " so we ",
    " so i ",
    " so it ",
    " so they ",
    " because ",
    ", so ",
];

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// The first sentence of the first line, without its opening or its reason,
/// cut at a word to fit `KEEP_AS_TITLE`.
fn rough_title(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or_default();
    let end = [". ", "! ", "? "]
        .iter()
        .filter_map(|p| {
            line.find(p)
                .map(|at| if p.starts_with('?') { at + 1 } else { at })
        })
        .min()
        .unwrap_or(line.len());
    let mut title = &line[..end];
    while let Some(opening) = OPENINGS.iter().find(|p| {
        title
            .get(..p.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(p))
    }) {
        title = &title[opening.len()..];
    }
    // ASCII lowercasing keeps every byte where it was.
    let lower = title.to_ascii_lowercase();
    if let Some(at) = REASONS
        .iter()
        .filter_map(|p| lower.find(p))
        .filter(|&at| at >= 12)
        .min()
    {
        title = &title[..at];
    }
    let mut title = clip_at_word(title, KEEP_AS_TITLE);
    if title.is_empty() {
        title = clip_at_word(line, KEEP_AS_TITLE);
    }
    let mut chars = title.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

/// At most `max` UTF-16 units, cut back to the last space when one is past
/// halfway, without trailing punctuation.
fn clip_at_word(text: &str, max: usize) -> String {
    let tidy = |s: &str| {
        s.trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '.' | ',' | ';' | ':' | '-'))
            .to_owned()
    };
    if utf16_len(text) <= max {
        return tidy(text);
    }
    let mut units = 0;
    let cut = text
        .char_indices()
        .find(|(_, c)| {
            units += c.len_utf16();
            units > max
        })
        .map_or(text.len(), |(at, _)| at);
    let head = &text[..cut];
    match head.rfind(char::is_whitespace) {
        Some(space) if space > cut / 2 => tidy(&head[..space]),
        _ => tidy(head),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_text_is_the_title_and_long_text_saves_with_a_rough_one() {
        let short = captured_task("  Fix the login bug ");
        assert_eq!(short.title, "Fix the login bug");
        assert_eq!(short.details, None);
        assert!(!short.auto_title);

        let said = "I need to register for the Acme drone photo offer so we can make some money from my pics.";
        let long = captured_task(said);
        assert_eq!(long.title, "Register for the Acme drone photo offer");
        assert_eq!(long.details.as_deref(), Some(said));
        assert!(long.auto_title);
    }

    #[test]
    fn a_follow_ups_reason_is_the_details_and_leaves_the_title_alone() {
        let why = "Only main.ts was checked by hand; a lint rule keeps the other five sorted.";
        let task =
            captured_task_with_details("Turn on the lint rule that sorts imports", Some(why));
        assert_eq!(task.title, "Turn on the lint rule that sorts imports");
        assert_eq!(task.details.as_deref(), Some(why));
        assert!(!task.auto_title);

        // No reason, or an empty one: as the plain box saves it.
        assert_eq!(
            captured_task_with_details("Fix the login bug", Some("  ")),
            captured_task("Fix the login bug")
        );
        assert_eq!(
            captured_task_with_details("Fix the login bug", None),
            captured_task("Fix the login bug")
        );

        // Long text: a rough title of its own, nothing left for the runner
        // to title (it would read the reason), all of the text then the
        // reason as details.
        let said = "I need to register for the Acme drone photo offer so we can make some money from my pics.";
        let long = captured_task_with_details(said, Some(why));
        assert_eq!(long.title, "Register for the Acme drone photo offer");
        assert_eq!(long.details, Some(format!("{said}\n\n{why}")));
        assert!(!long.auto_title);
    }

    #[test]
    fn a_second_line_means_the_runner_titles_it() {
        let task = captured_task("Pick a venue\nSomewhere near the station");
        assert_eq!(task.title, "Pick a venue");
        assert!(task.auto_title);
    }

    #[test]
    fn rough_titles_keep_questions_and_fit_the_runner_limit() {
        assert_eq!(
            rough_title("Should we move the backups to Postgres? It keeps falling over at night"),
            "Should we move the backups to Postgres?"
        );
        let rambling = "look into why the phone app shows the Mac as offline after three minutes even when it is fine";
        let title = rough_title(rambling);
        assert_eq!(
            title,
            "Look into why the phone app shows the Mac as offline after"
        );
        assert!(utf16_len(&title) <= KEEP_AS_TITLE);
        let emoji = rough_title(&"🌱".repeat(70));
        assert!(utf16_len(&emoji) <= KEEP_AS_TITLE);
        assert!(!emoji.is_empty());
    }

    fn order(query: &str, titles: &[&str]) -> Vec<usize> {
        rank_choices(query, titles)
            .into_iter()
            .map(|(i, _)| i)
            .collect()
    }

    #[test]
    fn starts_beat_word_starts_beat_middles_beat_letters() {
        let titles = [
            "Fluent Convex",
            "Threadbear connectors",
            "Convex port scorecard",
            "Unconvexed",
            "Cool new videos",
        ];
        assert_eq!(order("conv", &titles), [2, 0, 3, 4]);
        assert_eq!(order("cnv", &titles), [0, 2, 3, 4]);
        assert_eq!(order("zz", &titles), Vec::<usize>::new());
        assert_eq!(order("co", &titles), [2, 4, 0, 1, 3]);
    }

    #[test]
    fn empty_query_keeps_the_list_order_unbolded() {
        assert_eq!(rank_choices("  ", &["b", "a"]), [(0, None), (1, None)]);
    }

    #[test]
    fn bold_range_covers_the_match_in_the_title() {
        let titles = ["Fluent Convex"];
        let (_, bold) = rank_choices("CONV", &titles)[0];
        let (from, to) = bold.unwrap();
        assert_eq!(&titles[0][from..to], "Conv");
    }

    #[test]
    fn number_keys_pick_priorities_like_linear() {
        assert_eq!(priority_for_key("0"), Some(None));
        assert_eq!(priority_for_key("1"), Some(Some(Priority::Urgent)));
        assert_eq!(priority_for_key("4"), Some(Some(Priority::Low)));
        assert_eq!(priority_for_key("5"), None);
        assert_eq!(priority_for_key("h"), None);
    }

    #[test]
    fn due_presets_land_on_the_right_days() {
        // Wednesday 16 December 2026.
        let wed = NaiveDate::from_ymd_opt(2026, 12, 16).unwrap();
        let d = |m, day| NaiveDate::from_ymd_opt(2026, m, day).unwrap();
        assert_eq!(DuePreset::Today.date(wed), wed);
        assert_eq!(DuePreset::Tomorrow.date(wed), d(12, 17));
        assert_eq!(DuePreset::Weekend.date(wed), d(12, 19));
        assert_eq!(DuePreset::NextWeek.date(wed), d(12, 21));
        // On a Saturday the weekend preset is next Saturday, not today.
        assert_eq!(DuePreset::Weekend.date(d(12, 19)), d(12, 26));
        // On a Monday next week is the following Monday.
        assert_eq!(DuePreset::NextWeek.date(d(12, 21)), d(12, 28));
        assert_eq!(DuePreset::TwoWeeks.date(wed), d(12, 30));
        assert_eq!(DuePreset::EndOfMonth.date(wed), d(12, 31));
        // On the last day of a month, end of month is today.
        assert_eq!(DuePreset::EndOfMonth.date(d(12, 31)), d(12, 31));
        let feb = NaiveDate::from_ymd_opt(2028, 2, 3).unwrap();
        assert_eq!(
            DuePreset::EndOfMonth.date(feb),
            NaiveDate::from_ymd_opt(2028, 2, 29).unwrap()
        );
        assert_eq!(due_label(d(12, 21), wed), "Mon 21 Dec");
        assert_eq!(due_label(d(12, 17), wed), "Tomorrow");
    }

    #[test]
    fn guesses_a_project_from_shared_words_only_when_clear() {
        let projects = [
            ProjectWords {
                id: "scorecard",
                title: "Convex port scorecard",
                tasks: vec![
                    "Check Seth's Cascade Delete PR",
                    "Merge Cascade Delete tests",
                ],
            },
            ProjectWords {
                id: "videos",
                title: "Convex videos",
                tasks: vec!["Record the thumbnails video"],
            },
            ProjectWords {
                id: "threadbear",
                title: "Threadbear",
                tasks: vec!["Task pills in replies"],
            },
        ];
        let guess = guess_project("Ask Seth for the Cascade Delete report", &projects);
        assert_eq!(guess, Some(("scorecard".to_owned(), "cascade".to_owned())));
        assert_eq!(
            guess_project("New thumbnails for the video", &projects).map(|g| g.0),
            Some("videos".to_owned())
        );
        // "Convex" alone fits two projects equally: no guess.
        assert_eq!(guess_project("Convex", &projects), None);
        // Only common words: no guess.
        assert_eq!(guess_project("Check this again", &projects), None);
    }

    #[test]
    fn thread_projects_win_then_the_tasks_filter() {
        let live = |id: &str| id != "archived";
        let thread = vec!["archived".to_owned(), "a".to_owned(), "b".to_owned()];
        assert_eq!(suggested_projects(&thread, Some("f"), live, 1), ["a"]);
        assert_eq!(suggested_projects(&[], Some("f"), live, 3), ["f"]);
        assert_eq!(
            suggested_projects(&["archived".to_owned()], Some("archived"), live, 3),
            Vec::<String>::new()
        );
    }
}
