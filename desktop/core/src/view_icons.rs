//! The icons Change icon offers for a saved Tasks view: the common ones it
//! opens on, and what a typed word finds among every icon the app has. Names
//! are Lucide's ("shopping-cart"), which is what a view keeps
//! (`TaskView::icon`); the app has the drawings.

/// The most a search shows: past this a longer word is quicker than looking.
pub const FOUND_MAX: usize = 160;

/// What it opens on, in rows of eight.
pub const SUGGESTED: [&str; 48] = [
    "star",
    "heart",
    "flag",
    "bookmark",
    "flame",
    "zap",
    "target",
    "trophy",
    "briefcase",
    "calendar",
    "clock",
    "hourglass",
    "sun",
    "moon",
    "coffee",
    "house",
    "shopping-cart",
    "plane",
    "car",
    "map-pin",
    "users",
    "baby",
    "paw-print",
    "dumbbell",
    "code-xml",
    "bug",
    "wrench",
    "hammer",
    "terminal",
    "rocket",
    "lightbulb",
    "brain",
    "video",
    "camera",
    "mic",
    "music",
    "gamepad-2",
    "palette",
    "pencil",
    "book",
    "mail",
    "message-square",
    "phone",
    "gift",
    "leaf",
    "inbox",
    "tag",
    "circle",
];

/// Words people name a view by that no icon's own name has, or has only for
/// something else.
const SYNONYMS: &[(&str, &[&str])] = &[
    ("animals", &["paw-print"]),
    ("bear", &["paw-print"]),
    ("chores", &["washing-machine", "house"]),
    ("dogs", &["paw-print", "dog"]),
    ("email", &["mail"]),
    ("errands", &["shopping-cart", "car"]),
    ("exercise", &["dumbbell"]),
    ("family", &["users", "house"]),
    ("fitness", &["dumbbell"]),
    ("fun", &["party-popper", "gamepad-2"]),
    ("games", &["gamepad-2"]),
    ("garden", &["leaf", "flower"]),
    ("gym", &["dumbbell"]),
    ("holiday", &["plane", "sun"]),
    ("home", &["house"]),
    ("ideas", &["lightbulb"]),
    ("job", &["briefcase"]),
    ("kids", &["baby", "users"]),
    ("money", &["dollar-sign", "wallet"]),
    ("office", &["briefcase", "building-2"]),
    ("people", &["users"]),
    ("shopping", &["shopping-cart"]),
    ("travel", &["plane", "map-pin"]),
    ("trip", &["plane", "map-pin"]),
    ("urgent", &["flame", "zap"]),
    ("weekend", &["coffee", "sun"]),
    ("work", &["briefcase"]),
    ("writing", &["pencil"]),
    ("youtube", &["video"]),
];

/// The icons `query` finds in `names` (every one there is), best first:
/// what it's an everyday word for, the icon of that very name, then names
/// starting with it, with a word starting with it, and with it anywhere.
/// Nothing typed is `SUGGESTED`.
pub fn find_icons<'a>(query: &str, names: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let query = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-")
        .to_lowercase();
    let mut found: Vec<(usize, &str)> = names
        .into_iter()
        .filter_map(|name| Some((rank(name, &query)?, name)))
        .collect();
    // Stable, so the same rank stays in the order given.
    found.sort_by_key(|(rank, _)| *rank);
    found.truncate(FOUND_MAX);
    found.into_iter().map(|(_, name)| name).collect()
}

fn rank(name: &str, query: &str) -> Option<usize> {
    if query.is_empty() {
        return SUGGESTED.iter().position(|s| *s == name);
    }
    let meant = SYNONYMS
        .iter()
        .filter(|(word, _)| word.starts_with(query))
        .flat_map(|(_, icons)| *icons)
        .position(|icon| *icon == name);
    let by_name = || {
        if name == query {
            Some(0)
        } else if name.starts_with(query) {
            Some(1)
        } else if name.contains(&format!("-{query}")) {
            Some(2)
        } else if name.contains(query) {
            Some(3)
        } else {
            None
        }
    };
    // The icon called exactly that leads, even over what it's a word for.
    match (by_name(), meant) {
        (Some(0), _) => Some(0),
        (_, Some(at)) => Some(1 + at),
        (Some(by), None) => Some(1000 + by),
        (None, None) => None,
    }
}

/// Every icon named here, for the app to check it has a drawing of each.
pub fn list_named_icons() -> impl Iterator<Item = &'static str> {
    let meant = SYNONYMS.iter().flat_map(|(_, icons)| icons.iter().copied());
    SUGGESTED.into_iter().chain(meant)
}

/// An icon's name as its tooltip says it.
pub fn describe_icon(name: &str) -> String {
    let words = name.replace('-', " ");
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => words,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAMES: [&str; 9] = [
        "briefcase",
        "calendar",
        "calendar-clock",
        "clock",
        "alarm-clock",
        "network",
        "star",
        "plane",
        "workflow",
    ];

    #[test]
    fn nothing_typed_is_the_common_ones_in_their_order() {
        assert_eq!(
            find_icons("  ", NAMES),
            ["star", "briefcase", "calendar", "clock", "plane"]
        );
    }

    #[test]
    fn an_everyday_word_finds_its_icon_before_names_with_it_in() {
        assert_eq!(
            find_icons("Work", NAMES),
            ["briefcase", "workflow", "network"]
        );
        assert_eq!(find_icons("tri", NAMES), ["plane"]);
    }

    #[test]
    fn its_own_name_leads_then_starts_then_words() {
        assert_eq!(
            find_icons("clock", NAMES),
            ["clock", "calendar-clock", "alarm-clock"]
        );
        assert_eq!(find_icons("calendar cl", NAMES), ["calendar-clock"]);
        assert!(find_icons("zzz", NAMES).is_empty());
    }

    #[test]
    fn a_search_stops_at_the_most_it_shows() {
        let many: Vec<String> = (0..400).map(|n| format!("arrow-{n}")).collect();
        let found = find_icons("arrow", many.iter().map(String::as_str));
        assert_eq!(found.len(), FOUND_MAX);
    }

    #[test]
    fn a_tooltip_reads_as_words() {
        assert_eq!(describe_icon("shopping-cart"), "Shopping cart");
        assert_eq!(describe_icon(""), "");
    }
}
