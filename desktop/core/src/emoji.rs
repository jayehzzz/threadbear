// Emoji by name in the message box: typing : and the start of a name
// (":hea") lists the emoji it could be, and closing a name with a second
// colon (":tada:") swaps the emoji in. The rules are Message Bear's
// (`emojiShortcodes.ts`, `emojiSuggestMachine.ts` there), so both apps answer
// the same names, but for two: a name only matches from the start of one of
// its words, and nothing opens in code. Return sends here, and people write
// ":active" and `:id` to agents. The list is drawn by
// desktop/gpui/src/emoji_palette.rs.
use crate::thread_mentions::{PickerItem, Typed};
use std::collections::{BTreeMap, HashMap};
use std::ops::Range;
use std::sync::LazyLock;

/// The most emoji the list shows.
pub const MAX_ROWS: usize = 8;

/// A row's height.
pub const ROW_HEIGHT: f64 = 30.;

/// How many times each emoji was picked by name, by the emoji itself: the
/// list leads with the ones used most.
pub type Picks = BTreeMap<String, u32>;

/// An emoji and the name what's typed matched, without its colons.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Emoji {
    pub emoji: &'static str,
    pub name: &'static str,
}

impl PickerItem for Emoji {
    fn picker_id(&self) -> &str {
        self.emoji
    }
}

/// Text to put in place of `range` (bytes).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Swap {
    pub range: Range<usize>,
    pub with: String,
}

/// An emoji a line, in the emoji keyboard's order, with its names: Slack's,
/// then GitHub's other ones, then emojibase's for what neither names. Made
/// from emojibase-data 18.0.0 (MIT, Miles Johnson) by Message Bear's
/// `generate-emoji-shortcodes.mjs`. A name is only ever one emoji's.
const NAMES: &str = include_str!("emoji_names.txt");

/// Settles equally good matches, most used first, so ":th" leads with 👍
/// rather than whatever Unicode has first.
const POPULAR: &[&str] = &[
    "thumbsup",
    "heart",
    "joy",
    "pray",
    "fire",
    "tada",
    "smile",
    "slightly_smiling_face",
    "grinning",
    "wink",
    "thinking_face",
    "eyes",
    "white_check_mark",
    "100",
    "clap",
    "raised_hands",
    "wave",
    "muscle",
    "ok_hand",
    "rocket",
    "sparkles",
    "heart_eyes",
    "sweat_smile",
    "rolling_on_the_floor_laughing",
    "sob",
    "cry",
    "sunglasses",
    "partying_face",
    "shrug",
    "face_palm",
    "see_no_evil",
    "skull",
    "pleading_face",
    "thumbsdown",
    "x",
    "star",
    "bulb",
    "warning",
    "coffee",
    "beer",
    "beers",
    "birthday",
    "bear",
    "dog",
    "sunny",
    "point_up",
    "point_right",
    "crossed_fingers",
    "handshake",
    "hugging_face",
];

struct Entry {
    emoji: &'static str,
    names: Vec<&'static str>,
    /// Its place in `POPULAR`, or past the end of it.
    popularity: usize,
}

static ENTRIES: LazyLock<Vec<Entry>> = LazyLock::new(|| {
    NAMES
        .lines()
        .filter_map(|line| {
            let mut words = line.split(' ');
            let emoji = words.next()?;
            let names: Vec<_> = words.collect();
            let popularity = names
                .iter()
                .filter_map(|name| POPULAR.iter().position(|p| p == name))
                .min()
                .unwrap_or(POPULAR.len());
            Some(Entry {
                emoji,
                names,
                popularity,
            })
        })
        .collect()
});

static BY_NAME: LazyLock<HashMap<&'static str, &'static str>> = LazyLock::new(|| {
    ENTRIES
        .iter()
        .flat_map(|entry| entry.names.iter().map(|name| (*name, entry.emoji)))
        .collect()
});

fn in_a_name(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '-')
}

/// Whether what comes after `before` is code: in a ``` block, or after a
/// backtick still open on its line.
fn in_code(before: &str) -> bool {
    let line = before.rsplit('\n').next().unwrap_or(before);
    let fences = before
        .lines()
        .filter(|l| l.trim_start().starts_with("```"))
        .count();
    fences % 2 == 1 || line.matches('`').count() % 2 == 1
}

/// The word that ends at `cursor` (a byte offset) and where it starts, unless
/// it's in code.
fn word_before(text: &str, cursor: usize) -> Option<(usize, &str)> {
    let before = text.get(..cursor)?;
    let word = before.rsplit(char::is_whitespace).next()?;
    let start = cursor - word.len();
    (word.starts_with(':') && !in_code(&before[..start])).then_some((start, word))
}

/// The ":name" being typed just before `cursor`: a colon at the start or
/// after a space or line break, then at least two characters of a name. None
/// for "10:30", "note: ok", ":h" and a link's "https://".
pub fn typed(text: &str, cursor: usize) -> Option<Typed> {
    let (start, word) = word_before(text, cursor)?;
    let query = &word[1..];
    (query.len() >= 2 && query.chars().all(in_a_name)).then(|| Typed {
        start,
        query: query.to_ascii_lowercase(),
    })
}

/// How well `name` answers `query`, lower the better: the whole name, its
/// start, or the start of a later word in it.
fn rank(name: &str, query: &str) -> Option<u8> {
    if name == query {
        return Some(0);
    }
    if name.starts_with(query) {
        return Some(1);
    }
    name.match_indices(['_', '-'])
        .any(|(at, _)| name[at + 1..].starts_with(query))
        .then_some(2)
}

/// The emoji `query` could name, each once under the name that matched best.
/// A whole name leads, so typing one and pressing Return always gives it;
/// then the ones picked before, most first; then the best matches.
pub fn matches(query: &str, picks: &Picks) -> Vec<Emoji> {
    if query.is_empty() {
        return Vec::new();
    }
    let mut found: Vec<_> = ENTRIES
        .iter()
        .filter_map(|entry| {
            let (rank, name) = entry
                .names
                .iter()
                .filter_map(|name| Some((rank(name, query)?, *name)))
                .min_by_key(|(rank, _)| *rank)?;
            let picked = picks.get(entry.emoji).copied().unwrap_or(0);
            let order = (rank != 0, std::cmp::Reverse(picked), rank, entry.popularity);
            let emoji = entry.emoji;
            Some((order, Emoji { emoji, name }))
        })
        .collect();
    // Stable, so what's still level stays in the keyboard's order.
    found.sort_by_key(|(order, _)| *order);
    found.truncate(MAX_ROWS);
    found.into_iter().map(|(_, emoji)| emoji).collect()
}

/// What picking `emoji` does: it takes the typed name's place, with a space
/// after it to carry on typing unless there's one already.
pub fn pick(emoji: &str, typed: &Typed, text: &str) -> Swap {
    let end = typed.start + 1 + typed.query.len();
    let spaced = text[end..].starts_with(char::is_whitespace);
    Swap {
        range: typed.start..end,
        with: format!("{emoji}{}", if spaced { "" } else { " " }),
    }
}

/// The swap for a name just closed: `text` is `old` with a colon typed at
/// `cursor`, and that ends a whole ":name:". Only a colon typed, so undoing
/// the swap, or pasting ":tada:", leaves the words.
pub fn closed(old: &str, text: &str, cursor: usize) -> Option<Swap> {
    let before = text.get(..cursor)?.strip_suffix(':')?;
    if old.strip_prefix(before)? != &text[cursor..] {
        return None;
    }
    let (start, word) = word_before(text, cursor)?;
    let name = word.get(1..word.len() - 1)?.to_ascii_lowercase();
    Some(Swap {
        range: start..cursor,
        with: (*BY_NAME.get(name.as_str())?).to_owned(),
    })
}

/// The list's height for `rows` emoji.
pub fn height(rows: usize) -> f64 {
    rows as f64 * ROW_HEIGHT + 12.
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn names(query: &str) -> Vec<&'static str> {
        matches(query, &Picks::new())
            .iter()
            .map(|e| e.name)
            .collect()
    }

    fn at(start: usize, query: &str) -> Option<Typed> {
        Some(Typed {
            start,
            query: query.into(),
        })
    }

    fn after(old: &str, text: &str, cursor: usize) -> Option<String> {
        let swap = closed(old, text, cursor)?;
        let mut text = text.to_owned();
        text.replace_range(swap.range, &swap.with);
        Some(text)
    }

    #[test]
    fn every_emoji_has_names_the_box_can_type_and_no_two_share_one() {
        assert!(ENTRIES.len() > 1500);
        let mut seen = HashSet::new();
        for entry in ENTRIES.iter() {
            assert!(!entry.names.is_empty(), "{} has no name", entry.emoji);
            for name in &entry.names {
                assert!(!name.is_empty() && name.chars().all(in_a_name), "{name}");
                assert!(seen.insert(*name), "{name} twice");
            }
        }
        for name in POPULAR {
            assert!(seen.contains(name), "{name} names nothing");
        }
    }

    #[test]
    fn a_colon_and_two_letters_at_the_start_of_a_word_open_it() {
        assert_eq!(typed(":hea", 4), at(0, "hea"));
        assert_eq!(typed("thanks :Heart", 13), at(7, "heart"));
        assert_eq!(typed("one\n:+1", 7), at(4, "+1"));
        assert_eq!(typed("é :ta", 6), at(3, "ta"), "bytes, as the box counts");
        assert_eq!(typed("go :heart now", 6), at(3, "he"), "up to the cursor");
        assert_eq!(typed("go :heart now", 13), None);
        assert_eq!(typed(":h", 2), None);
        assert_eq!(typed("at 10:30", 8), None);
        assert_eq!(typed("note: ok", 8), None);
        assert_eq!(typed("https://example.com", 19), None);
        assert_eq!(typed("std::env", 8), None);
        assert_eq!(typed(":heart:", 7), None);
        assert_eq!(typed(":é", 2), None, "not on a character's edge");
        assert_eq!(typed(":ab", 9), None, "past the end");
        assert_eq!(typed("", 0), None);
    }

    #[test]
    fn never_in_code() {
        assert_eq!(typed("use ` :id", 9), None);
        assert_eq!(typed("```\n :id", 8), None);
        assert_eq!(after("` :id", "` :id:", 6), None);
        assert_eq!(typed("`x` :id", 7), at(4, "id"), "after it");
        assert_eq!(typed("```\nx\n```\n:id", 13), at(10, "id"));
        assert_eq!(typed("an odd ` mark\n:id", 17), at(14, "id"));
    }

    #[test]
    fn a_whole_name_then_its_start_then_a_later_word() {
        assert_eq!(names("heart")[..2], ["heart", "heart_eyes"]);
        assert_eq!(names("th")[..2], ["thumbsup", "thinking_face"]);
        assert_eq!(names("ta")[0], "tada");
        let check = names("check");
        let place = |name| check.iter().position(|n| *n == name);
        assert!(place("checkered_flag") < place("white_check_mark"));
        assert!(place("white_check_mark").is_some());
        assert_eq!(matches("he", &Picks::new()).len(), MAX_ROWS);
        assert_eq!(matches("+1", &Picks::new())[0].emoji, "👍");
        assert!(names("zzzz").is_empty());
        // CSS and Ruby an agent gets told about, which Return should send.
        for word in ["active", "hover", "focus"] {
            assert!(names(word).is_empty(), ":{word} lists {:?}", names(word));
        }
    }

    #[test]
    fn each_emoji_once_under_its_best_name() {
        let thumbs = matches("thumbs", &Picks::new());
        assert_eq!(thumbs.iter().filter(|e| e.emoji == "👍").count(), 1);
        assert_eq!(thumbs[0].name, "thumbsup");
    }

    #[test]
    fn the_ones_picked_most_lead_but_a_whole_name_still_wins() {
        let picks = Picks::from([("😍".into(), 5), ("🙉".into(), 2)]);
        let emoji = |query| {
            matches(query, &picks)
                .iter()
                .map(|e| e.emoji)
                .collect::<Vec<_>>()
        };
        assert_eq!(emoji("he")[..3], ["😍", "🙉", "❤️"]);
        assert_eq!(emoji("heart")[..2], ["❤️", "😍"]);
    }

    #[test]
    fn a_pick_takes_the_names_place() {
        let swap = |text: &str, cursor| pick("❤️", &typed(text, cursor).unwrap(), text);
        assert_eq!(swap("hi :hea", 7).range, 3..7);
        assert_eq!(swap("hi :hea", 7).with, "❤️ ");
        assert_eq!(swap("hi :hea you", 7).with, "❤️", "one space, not two");
        assert_eq!(swap("hi :heayou", 7).with, "❤️ ");
    }

    #[test]
    fn a_closing_colon_swaps_a_known_name() {
        assert_eq!(after(":tada", ":tada:", 6).as_deref(), Some("🎉"));
        assert_eq!(after("a :+1 b", "a :+1: b", 6).as_deref(), Some("a 👍 b"));
        assert_eq!(after("ok :X", "ok :X:", 6).as_deref(), Some("ok ❌"));
        assert_eq!(after(":notaname", ":notaname:", 10), None);
        assert_eq!(after("at 10:30", "at 10:30:", 9), None);
        assert_eq!(after("re:heart", "re:heart:", 9), None);
        assert_eq!(after(":", "::", 2), None);
        assert_eq!(after("", ":", 1), None);
    }

    #[test]
    fn only_a_colon_typed_swaps() {
        assert_eq!(after("🎉", ":tada:", 6), None, "undone");
        assert_eq!(after("", ":tada:", 6), None, "pasted");
        assert_eq!(after(":tada:x", ":tada:", 6), None, "deleted back to");
        assert_eq!(after(":tada:", ":tada:", 6), None, "nothing typed");
    }
}
