// The slash command palette's rules: a port of ThreadbearCore/Threads/SlashCommands.swift
// (`SlashPalette`) and the key handling of SlashPaletteView.swift
// (`SlashPaletteView.handle`). The view that draws them is desktop/gpui/src/slash_palette.rs.
use serde::Deserialize;

/// A command the palette offers, as `threads.commands` lists it
/// (docs/protocol/threads.md, "Slash commands").
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SlashCommand {
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub name: String,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub argument_hint: Option<String>,
    /// "threadbear", "cli" or "skill"; anything newer counts as the CLI's.
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub source: String,
    /// Other names that run it (/usage is /cost and /stats too).
    #[serde(default, deserialize_with = "crate::wire::optional_list")]
    pub aliases: Option<Vec<String>>,
    /// Where it was defined: "user", "project", "plugin" (with `plugin`),
    /// "claude.ai", "system", or one this app doesn't know.
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub scope: Option<String>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub plugin: Option<String>,
    /// Its file on the runner's machine, when the runner found it.
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub path: Option<String>,
    /// A skill that only runs as the start of a message, so the agent can't
    /// run it when one names it partway through.
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub user_only: Option<bool>,
}

impl SlashCommand {
    /// What to type, with its arguments: "/code-review [low|medium|high] [target]".
    pub fn usage(&self) -> String {
        match self
            .argument_hint
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
        {
            Some(hint) => format!("/{} {hint}", self.name),
            None => format!("/{}", self.name),
        }
    }

    pub fn is_skill(&self) -> bool {
        self.source == "skill"
    }

    pub fn is_threadbear(&self) -> bool {
        self.source == "threadbear"
    }
}

/// `threads.commands`' answer, read leniently: a malformed entry is left out.
pub fn decode_commands(value: &serde_json::Value) -> Vec<SlashCommand> {
    value
        .get("commands")
        .and_then(|c| c.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|c| crate::wire::read::<SlashCommand>(c.clone()))
                .filter(|c| !c.name.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// The palette's categories (`SlashPalette.Category`), in its order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Category {
    #[default]
    All,
    Threadbear,
    Cli,
    Skills,
    Recent,
}

impl Category {
    pub const ALL: [Category; 5] = [
        Category::All,
        Category::Threadbear,
        Category::Cli,
        Category::Skills,
        Category::Recent,
    ];

    /// The CLI's own are named after it ("Claude Code", "Codex").
    pub fn title(self, provider: &str) -> String {
        match self {
            Category::All => "All".into(),
            Category::Threadbear => "Threadbear".into(),
            Category::Cli => cli_name(provider),
            Category::Skills => "Skills".into(),
            Category::Recent => "Recent".into(),
        }
    }

    /// The category's tooltip (`SlashPaletteView.categoryTip`).
    pub fn tip(self, provider: &str) -> String {
        match self {
            Category::All => "Every command this thread can run".into(),
            Category::Threadbear => "Threadbear's own, which change this thread's settings".into(),
            Category::Cli => format!("{}'s own commands", cli_name(provider)),
            Category::Skills => "Your skills and this folder's".into(),
            Category::Recent => "The ones you picked lately".into(),
        }
    }
}

/// `Providers.info(provider).cliName`.
pub fn cli_name(provider: &str) -> String {
    match provider {
        "claude" | "" => "Claude Code".to_owned(),
        "codex" => "Codex".to_owned(),
        other => {
            let mut chars = other.chars();
            chars
                .next()
                .map(|c| c.to_uppercase().collect::<String>() + chars.as_str())
                .unwrap_or_default()
        }
    }
}

/// The command being typed, without its slash, while the message is only
/// that: "/", "/co". None once there's a space (its arguments), a second
/// line, or a second slash (a path, "/Users/").
pub fn query(text: &str) -> Option<&str> {
    let rest = text.strip_prefix('/')?;
    (!rest.chars().any(|c| c.is_whitespace() || c == '/')).then_some(rest)
}

/// A command being typed as the message's last word: at its start ("/co"),
/// or partway through it ("then use /td"). `start` is where its slash is, a
/// byte offset into the text (`SlashPalette.Typed`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Typed {
    pub query: String,
    pub start: usize,
}

impl Typed {
    pub fn mid_message(&self) -> bool {
        self.start > 0
    }
}

/// The word at the end of the text, when it's a command being typed: a slash
/// at the start or after a space or line break, and no second slash (a path,
/// "/Users/"). None once a space follows it (`SlashPalette.typed`).
pub fn typed(text: &str) -> Option<Typed> {
    let word = text.rsplit(char::is_whitespace).next().unwrap_or(text);
    let rest = word.strip_prefix('/')?;
    (!rest.contains('/')).then(|| Typed {
        query: rest.to_owned(),
        start: text.len() - word.len(),
    })
}

/// What the palette offers partway through a message: skills the agent can
/// run when it reads one named there. A CLI's own commands, and skills that
/// only run as the start of a message, do nothing there (claude -p, 9 Nov
/// 2026; `SlashPalette.midMessage`). And `/council`, the one command of
/// Threadbear's that does something there: the agent reads it and asks the
/// council itself (ask_council), so someone dictating needn't lead with it.
pub fn mid_message(commands: &[SlashCommand]) -> Vec<SlashCommand> {
    commands
        .iter()
        .filter(|c| {
            (c.is_skill() && c.user_only != Some(true))
                || (c.is_threadbear() && c.name == "council")
        })
        .cloned()
        .collect()
}

/// Where a command came from, for the detail pane.
pub fn origin(command: &SlashCommand, provider: &str) -> String {
    origin_named(command, &cli_name(provider))
}

pub fn origin_named(command: &SlashCommand, name: &str) -> String {
    if command.is_threadbear() {
        return "Threadbear's own: it changes this thread's settings".to_owned();
    }
    let kind = match command.path.as_deref() {
        Some(path) => {
            if path.ends_with("/SKILL.md") {
                "skill"
            } else {
                "command"
            }
        }
        None => {
            if command.is_skill() {
                "skill"
            } else {
                "command"
            }
        }
    };
    match command.scope.as_deref() {
        Some("user") => format!("Your {kind}"),
        Some("project") | Some("repo") => format!("This folder's {kind}"),
        Some("plugin") => match command.plugin.as_deref() {
            Some(plugin) => format!("From the {plugin} plugin"),
            None => "From a plugin".to_owned(),
        },
        Some("claude.ai") => "Synced from claude.ai".to_owned(),
        Some("admin") => "Set up by your organisation".to_owned(),
        Some("system") => format!("{}'s own", name),
        _ => {
            if command.is_skill() {
                "A skill".to_owned()
            } else {
                format!("{}'s own", name)
            }
        }
    }
}

/// A command's description as it should read, on the one paragraph it came
/// as: skills write theirs with inline markdown (`SlashPalette.description`),
/// so its marks come off. Links keep their words and stop being links, as a
/// description comes from whoever wrote the skill (a `file:` link in a
/// palette once ran a script); anything that isn't markdown stays as written.
pub fn plain_description(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        match c {
            '`' | '*' => {}
            // Emphasis, but not the middle of a word (snake_case).
            '_' if text[..i]
                .chars()
                .next_back()
                .is_none_or(|p| !p.is_alphanumeric())
                || text[i + 1..]
                    .chars()
                    .next()
                    .is_none_or(|n| !n.is_alphanumeric()) => {}
            '[' => {
                // [words](url): keep the words if the brackets close and a
                // link follows.
                let rest = &text[i + 1..];
                if let Some(close) = rest.find(']') {
                    if rest[close + 1..].starts_with('(') && rest[close + 1..].contains(')') {
                        out.push_str(&rest[..close]);
                        let after = close + 1 + rest[close + 1..].find(')').unwrap_or(0);
                        for _ in 0..rest[..=after].chars().count() {
                            chars.next();
                        }
                        continue;
                    }
                }
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

/// A path to show: the home folder as ~.
pub fn short_path(path: &str, home: &str) -> String {
    crate::new_thread::abbreviate_home(path, home)
}

pub fn in_category(command: &SlashCommand, category: Category, recent: &[String]) -> bool {
    match category {
        Category::All => true,
        Category::Threadbear => command.is_threadbear(),
        Category::Cli => !command.is_threadbear() && !command.is_skill(),
        Category::Skills => command.is_skill(),
        Category::Recent => recent.iter().any(|r| r == &command.name),
    }
}

/// The matches for what's typed: names that start with it first, then names
/// that contain it, then ones whose description does, each in the runner's
/// order. Recent is in the order they were used.
pub fn matches(
    commands: &[SlashCommand],
    query: &str,
    category: Category,
    recent: &[String],
) -> Vec<SlashCommand> {
    let q = query.to_lowercase();
    let rank = |c: &SlashCommand| -> Option<u8> {
        let name = c.name.to_lowercase();
        if q.is_empty() || name.starts_with(&q) {
            Some(0)
        } else if name.contains(&q) {
            Some(1)
        } else if c
            .description
            .as_deref()
            .is_some_and(|d| d.to_lowercase().contains(&q))
        {
            Some(2)
        } else {
            None
        }
    };
    let mut ranked: Vec<(u8, usize, &SlashCommand)> = commands
        .iter()
        .filter(|c| in_category(c, category, recent))
        .enumerate()
        .filter_map(|(i, c)| rank(c).map(|r| (r, i, c)))
        .map(|(r, i, c)| {
            if category == Category::Recent {
                (r, recent.iter().position(|n| n == &c.name).unwrap_or(i), c)
            } else {
                (r, i, c)
            }
        })
        .collect();
    ranked.sort_by_key(|(r, i, _)| (*r, *i));
    ranked.into_iter().map(|(_, _, c)| c.clone()).collect()
}

/// How many each category has for what's typed. Recent is left out when
/// nothing's been used yet: a thread with none has no Recent to click.
pub fn counts(commands: &[SlashCommand], query: &str, recent: &[String]) -> Vec<(Category, usize)> {
    Category::ALL
        .iter()
        .filter(|cat| !(**cat == Category::Recent && recent.is_empty()))
        .map(|cat| (*cat, matches(commands, query, *cat, recent).len()))
        .collect()
}

/// The text a pick leaves in the box: the command, and a space when its
/// arguments are to be typed next.
pub fn fill(command: &SlashCommand, for_arguments: bool) -> String {
    if for_arguments {
        format!("/{} ", command.name)
    } else {
        format!("/{}", command.name)
    }
}

/// The recently used list after using `name`: newest first, eight kept.
pub fn used(name: &str, recent: &[String]) -> Vec<String> {
    let mut list = vec![name.to_owned()];
    list.extend(recent.iter().filter(|r| r.as_str() != name).cloned());
    list.truncate(8);
    list
}

/// The categories' and the list's widths for a palette `total` wide
/// (`SlashPalette.columnWidths`), from what each needs to show its longest
/// entry whole. The detail gets the rest, never less than `detail_min`.
/// `chosen`: Mike dragged the list to that width, so it isn't held to half of
/// what's left (only to leaving the detail its least).
pub fn column_widths(
    total: f64,
    categories: f64,
    list: f64,
    chosen: bool,
    detail_min: f64,
    list_min: f64,
    categories_min: f64,
) -> (f64, f64) {
    let mut cats = categories;
    let mut lst = if chosen {
        list.max(list_min)
    } else {
        list.min(list_min.max((total - cats) / 2.))
    };
    let over = cats + lst + detail_min - total;
    if over > 0. {
        lst = list_min.max(lst - over);
    }
    let still = cats + lst + detail_min - total;
    if still > 0. {
        cats = categories_min.max(cats - still);
    }
    (cats, lst)
}

/// The palette's height for a window `window` tall: about half of it, at
/// least `least` and at most `most`.
pub fn palette_height(window: f64, least: f64, most: f64) -> f64 {
    most.min(least.max(window * 0.5))
}

/// The sizes Mike dragged the palette and its columns to, kept for next time
/// (SlashPalette.Layout, AppModel.slashPaletteLayout). None: worked out as
/// before.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct PaletteLayout {
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub height: Option<f64>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub width: Option<f64>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub categories: Option<f64>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub list: Option<f64>,
}

impl PaletteLayout {
    /// A dragged height, kept to what the window has room for: never under
    /// 220, never more than 85% of it.
    pub fn height_in(h: f64, window: f64) -> f64 {
        h.max(220.).min((window * 0.85).max(220.))
    }

    /// A dragged width: never under 480 (three columns and their words),
    /// never wider than the window less a margin each side. In a window
    /// too narrow for 480 and those margins, 8 in from each side, as
    /// auto_width has it, rather than 480 and off the window.
    pub fn width_in(w: f64, window: f64) -> f64 {
        let most = (window - 80.).max(480.).min(window - 16.);
        w.max(480.).min(most)
    }

    /// The width with none dragged: the box's, but never under the 480 a
    /// dragged one keeps, so a narrow box (a narrow window, or panels open
    /// beside the thread) doesn't leave the details a few letters wide. That
    /// least gives way to the window less 8 a side, and never goes under the
    /// box.
    pub fn auto_width(box_width: f64, window: f64) -> f64 {
        box_width.max(480_f64.min(window - 16.))
    }

    /// A dragged column: at least its least, and leaving the others theirs
    /// in a palette `total` wide.
    pub fn column(w: f64, least: f64, others: f64, total: f64) -> f64 {
        w.max(least).min(least.max(total - others))
    }
}

/// Which of the palette's edges is being dragged (PaletteFrame.Edge).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaletteEdge {
    Top,
    Leading,
    Trailing,
    TopLeading,
    TopTrailing,
}

impl PaletteEdge {
    /// The size a drag that started at `start` (width, height) makes, the
    /// pointer having moved `dx` right and `dy` down. It stays on the box and
    /// centred over it, so a side grows both sides at once
    /// (SlashPaletteCoordinator.resizeToPointer).
    pub fn resized(self, start: (f64, f64), dx: f64, dy: f64) -> (f64, f64) {
        let (mut width, mut height) = start;
        match self {
            PaletteEdge::Top => height -= dy,
            PaletteEdge::Leading => width -= 2. * dx,
            PaletteEdge::Trailing => width += 2. * dx,
            PaletteEdge::TopLeading => {
                height -= dy;
                width -= 2. * dx;
            }
            PaletteEdge::TopTrailing => {
                height -= dy;
                width += 2. * dx;
            }
        }
        (width, height)
    }

    /// What's kept once it's let go (SlashPaletteCoordinator.endResize): the
    /// width after a side, the height after the top, both after a corner.
    pub fn kept(self, layout: PaletteLayout, size: (f64, f64)) -> PaletteLayout {
        let mut out = layout;
        if self != PaletteEdge::Top {
            out.width = Some(size.0);
        }
        if !matches!(self, PaletteEdge::Leading | PaletteEdge::Trailing) {
            out.height = Some(size.1);
        }
        out
    }
}

/// The keys the palette takes from the composer while it's open
/// (`PaletteKey`); the cursor stays in the box, so typing keeps narrowing it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaletteKey {
    Up,
    Down,
    Tab,
    Enter,
    Escape,
}

/// What the composer keeps for its palette (`PaletteState`): which category
/// and command are picked, and the text it was closed at with Esc (it stays
/// closed until the text changes).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PaletteState {
    pub category: Category,
    pub selected: Option<String>,
    pub closed_at: Option<String>,
}

/// What a palette key does (`SlashPaletteView.handle`): moves the pick, or
/// gives the command to fill in (Tab) or run (Return). `None`: nothing more
/// to do, the state changed or the key wasn't one that picks.
pub fn handle_key(
    key: PaletteKey,
    matches: &[SlashCommand],
    state: &mut PaletteState,
    text: &str,
) -> Option<(SlashCommand, bool)> {
    let index = matches
        .iter()
        .position(|c| Some(c.name.as_str()) == state.selected.as_deref())
        .unwrap_or(0);
    match key {
        PaletteKey::Up => {
            if !matches.is_empty() {
                state.selected = Some(matches[index.saturating_sub(1)].name.clone());
            }
            None
        }
        PaletteKey::Down => {
            if !matches.is_empty() {
                state.selected = Some(matches[(index + 1).min(matches.len() - 1)].name.clone());
            }
            None
        }
        PaletteKey::Escape => {
            state.closed_at = Some(text.to_owned());
            None
        }
        PaletteKey::Tab | PaletteKey::Enter => matches
            .get(index)
            .map(|c| (c.clone(), key == PaletteKey::Enter)),
    }
}

/// The picked command: the one selected if it's still listed, else the first.
pub fn picked<'a>(matches: &'a [SlashCommand], state: &PaletteState) -> Option<&'a SlashCommand> {
    matches
        .iter()
        .find(|c| Some(c.name.as_str()) == state.selected.as_deref())
        .or_else(|| matches.first())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn commands() -> Vec<SlashCommand> {
        decode_commands(&json!({ "commands": [
            { "name": "model", "description": "Switch this thread's model", "argumentHint": "[model]", "source": "threadbear" },
            { "name": "clear", "description": "Clear conversation history", "source": "cli" },
            { "name": "compact", "description": "Clear but keep a summary", "argumentHint": "<optional instructions>", "source": "cli" },
            { "name": "context", "description": "Show current context usage", "source": "cli" },
            { "name": "cost", "description": "Show the total cost", "source": "cli", "scope": "system", "aliases": ["usage", "stats"] },
            { "name": "code-review", "description": "Review the current diff", "argumentHint": "[low|medium|high] [target]", "source": "skill", "scope": "user", "path": "/home/alex/.claude/skills/code-review/SKILL.md" },
            { "name": "deslop", "description": "A second-pass cleanup", "source": "skill", "scope": "project", "path": "/x/.claude/skills/deslop/SKILL.md" },
            { "name": "ship", "description": "Drive a branch to merge-ready", "source": "skill" },
            { "bad": true }
        ]}))
    }

    #[test]
    fn a_command_can_be_typed_partway_through_a_message() {
        assert_eq!(
            typed("/co"),
            Some(Typed {
                query: "co".into(),
                start: 0
            })
        );
        let mid = typed("then use /de").unwrap();
        assert_eq!(
            (mid.query.as_str(), mid.start, mid.mid_message()),
            ("de", 9, true)
        );
        assert_eq!(
            typed("first line\n/sh").map(|t| t.start),
            Some(11),
            "after a line break"
        );
        assert_eq!(typed("the /tmp/ folder"), None, "a space after it ends it");
        assert_eq!(typed("look in /Users/alex"), None, "a path isn't a command");
        assert_eq!(typed("a/b"), None, "a slash inside a word");
        assert_eq!(typed("just words"), None);
        assert_eq!(
            typed("é then /x").map(|t| t.start),
            Some(8),
            "bytes, as the box counts"
        );
        // Only skills the agent can run there.
        let mut list = commands();
        list.push(SlashCommand {
            name: "start-only".into(),
            source: "skill".into(),
            user_only: Some(true),
            ..Default::default()
        });
        let names: Vec<String> = mid_message(&list).into_iter().map(|c| c.name).collect();
        assert_eq!(names, ["code-review", "deslop", "ship"]);
        let user_only = decode_commands(
            &json!({ "commands": [{ "name": "x", "source": "skill", "userOnly": true }] }),
        );
        assert_eq!(user_only[0].user_only, Some(true));
    }

    #[test]
    fn decoding_is_lenient_about_bad_entries() {
        let list = commands();
        assert_eq!(list.len(), 8, "the entry with no name is left out");
        assert_eq!(list[0].usage(), "/model [model]");
        assert_eq!(list[1].usage(), "/clear");
    }

    #[test]
    fn the_query_is_only_while_the_message_is_just_the_command() {
        assert_eq!(query("/"), Some(""));
        assert_eq!(query("/co"), Some("co"));
        assert_eq!(query("/code-review big"), None);
        assert_eq!(query("hello"), None);
        assert_eq!(query("/Users/alex"), None);
        assert_eq!(query("/a\nb"), None);
    }

    #[test]
    fn names_that_start_with_it_come_first() {
        let rows = matches(&commands(), "co", Category::All, &[]);
        let names: Vec<&str> = rows.iter().map(|c| c.name.as_str()).collect();
        // Clear's and deslop's descriptions have "co" in them, so they follow.
        assert_eq!(
            names,
            vec![
                "compact",
                "context",
                "cost",
                "code-review",
                "clear",
                "deslop"
            ]
        );
    }

    #[test]
    fn then_names_that_contain_it_then_descriptions() {
        let rows = matches(&commands(), "de", Category::All, &[]);
        let names: Vec<&str> = rows.iter().map(|c| c.name.as_str()).collect();
        // deslop starts with it; model and code-review have it inside their
        // names, in the runner's order.
        assert_eq!(names, vec!["deslop", "model", "code-review"]);
    }

    #[test]
    fn categories_filter_and_count() {
        let all = commands();
        let recent = vec!["ship".to_owned()];
        let counts = counts(&all, "", &recent);
        let by_title: Vec<(String, usize)> = counts
            .iter()
            .map(|(c, n)| (c.title("claude"), *n))
            .collect();
        assert_eq!(
            by_title,
            vec![
                ("All".into(), 8),
                ("Threadbear".into(), 1),
                ("Claude Code".into(), 4),
                ("Skills".into(), 3),
                ("Recent".into(), 1)
            ]
        );
    }

    #[test]
    fn recent_only_appears_once_something_was_used() {
        let counts_none = counts(&commands(), "", &[]);
        assert!(counts_none.iter().all(|(c, _)| *c != Category::Recent));
    }

    #[test]
    fn recent_is_in_the_order_they_were_used() {
        let recent = vec!["ship".to_owned(), "model".to_owned()];
        let rows = matches(&commands(), "", Category::Recent, &recent);
        let names: Vec<&str> = rows.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["ship", "model"]);
    }

    #[test]
    fn a_pick_fills_with_a_space_for_arguments() {
        let c = &commands()[1];
        assert_eq!(fill(c, true), "/clear ");
        assert_eq!(fill(c, false), "/clear");
    }

    #[test]
    fn used_puts_the_newest_first_and_keeps_eight() {
        let recent: Vec<String> = (0..9).map(|i| format!("c{i}")).collect();
        let list = used("c3", &recent);
        assert_eq!(list[0], "c3");
        assert_eq!(list.len(), 8);
        assert_eq!(list.iter().filter(|c| c.as_str() == "c3").count(), 1);
    }

    #[test]
    fn origins_say_where_a_command_is_from() {
        let all = commands();
        assert_eq!(
            origin(&all[0], "claude"),
            "Threadbear's own: it changes this thread's settings"
        );
        assert_eq!(origin(&all[1], "claude"), "Claude Code's own");
        assert_eq!(origin(&all[1], "codex"), "Codex's own");
        assert_eq!(origin(&all[5], "claude"), "Your skill");
        assert_eq!(origin(&all[6], "claude"), "This folder's skill");
        assert_eq!(origin(&all[7], "claude"), "A skill");
    }

    #[test]
    fn descriptions_lose_their_marks_and_links() {
        assert_eq!(
            plain_description("Drive Mac apps with the `computercub` command."),
            "Drive Mac apps with the computercub command."
        );
        assert_eq!(
            plain_description("**Bold** and *italic* and _emphasis_."),
            "Bold and italic and emphasis."
        );
        assert_eq!(
            plain_description("See [the docs](https://example.com/x) for more."),
            "See the docs for more."
        );
        assert_eq!(
            plain_description("A [link](file:///bin/sh) and snake_case stays"),
            "A link and snake_case stays"
        );
        // Not links, as written.
        assert_eq!(
            plain_description("[not a link] and a stray ] bracket"),
            "[not a link] and a stray ] bracket"
        );
    }

    #[test]
    fn short_paths_use_a_tilde() {
        assert_eq!(
            short_path("/home/alex/.claude/x", "/home/alex"),
            "~/.claude/x"
        );
        assert_eq!(short_path("/opt/x", "/home/alex"), "/opt/x");
    }

    #[test]
    fn the_columns_keep_the_detail_readable() {
        // Wide: each column as it wants.
        let (cats, list) = column_widths(780., 160., 220., false, 200., 120., 110.);
        assert_eq!((cats, list), (160., 220.));
        // Narrow: the list gives way first, then the categories.
        let (cats, list) = column_widths(420., 160., 300., false, 200., 120., 110.);
        assert_eq!(list, 120.);
        assert_eq!(cats, 110.);
    }

    #[test]
    fn the_palette_is_as_wide_as_the_box_but_480_at_least() {
        assert_eq!(PaletteLayout::auto_width(700., 1200.), 700.);
        assert_eq!(PaletteLayout::auto_width(165., 560.), 480.);
        // A window too narrow for 480 still leaves 8 a side...
        assert_eq!(PaletteLayout::auto_width(300., 420.), 404.);
        // ...but never makes it narrower than the box.
        assert_eq!(PaletteLayout::auto_width(300., 250.), 300.);
    }

    #[test]
    fn the_palette_is_about_half_the_window() {
        assert_eq!(palette_height(800., 300., 560.), 400.);
        assert_eq!(palette_height(300., 300., 560.), 300.);
        assert_eq!(palette_height(2000., 300., 560.), 560.);
    }

    #[test]
    fn keys_move_the_pick_and_stop_at_the_ends() {
        let all = commands();
        let list = matches(&all, "", Category::All, &[]);
        let mut state = PaletteState::default();
        assert_eq!(handle_key(PaletteKey::Down, &list, &mut state, "/"), None);
        assert_eq!(state.selected.as_deref(), Some("clear"));
        assert_eq!(handle_key(PaletteKey::Up, &list, &mut state, "/"), None);
        assert_eq!(state.selected.as_deref(), Some("model"));
        // Already at the top.
        assert_eq!(handle_key(PaletteKey::Up, &list, &mut state, "/"), None);
        assert_eq!(state.selected.as_deref(), Some("model"));
    }

    #[test]
    fn tab_fills_and_return_runs() {
        let all = commands();
        let list = matches(&all, "cl", Category::All, &[]);
        let mut state = PaletteState::default();
        let (cmd, run) = handle_key(PaletteKey::Tab, &list, &mut state, "/cl").unwrap();
        assert_eq!((cmd.name.as_str(), run), ("clear", false));
        let (cmd, run) = handle_key(PaletteKey::Enter, &list, &mut state, "/cl").unwrap();
        assert_eq!((cmd.name.as_str(), run), ("clear", true));
    }

    #[test]
    fn escape_closes_it_at_this_text() {
        let list = matches(&commands(), "", Category::All, &[]);
        let mut state = PaletteState::default();
        assert_eq!(
            handle_key(PaletteKey::Escape, &list, &mut state, "/mo"),
            None
        );
        assert_eq!(state.closed_at.as_deref(), Some("/mo"));
    }

    #[test]
    fn the_pick_falls_back_to_the_first_row() {
        let list = matches(&commands(), "", Category::All, &[]);
        let mut state = PaletteState {
            selected: Some("nope".to_owned()),
            ..Default::default()
        };
        assert_eq!(picked(&list, &state).unwrap().name, "model");
        state.selected = Some("ship".to_owned());
        assert_eq!(picked(&list, &state).unwrap().name, "ship");
    }

    #[test]
    fn a_dragged_palette_keeps_to_the_window() {
        assert_eq!(
            PaletteLayout::height_in(100., 900.),
            220.,
            "never under 220"
        );
        assert_eq!(
            PaletteLayout::height_in(2000., 900.),
            765.,
            "never over 85% of the window"
        );
        assert_eq!(
            PaletteLayout::height_in(400., 200.),
            220.,
            "220 even in a short window"
        );
        assert_eq!(PaletteLayout::width_in(300., 1200.), 480.);
        assert_eq!(PaletteLayout::width_in(2000., 1200.), 1120.);
        // A window narrower than 480 and its margins: 8 in from each side, as
        // one with none dragged (auto_width), not 480 and off the window.
        assert_eq!(PaletteLayout::width_in(600., 380.), 364.);
        assert_eq!(PaletteLayout::width_in(300., 420.), 404.);
        assert_eq!(PaletteLayout::width_in(500., 520.), 480.);
        assert_eq!(PaletteLayout::column(50., 110., 400., 900.), 110.);
        assert_eq!(
            PaletteLayout::column(700., 110., 400., 900.),
            500.,
            "leaving the others theirs"
        );
    }

    #[test]
    fn an_edge_resizes_from_the_middle_and_keeps_what_it_moved() {
        let start = (600., 300.);
        // Up 40 (y goes down the screen) and right 25.
        assert_eq!(PaletteEdge::Top.resized(start, 25., -40.), (600., 340.));
        assert_eq!(
            PaletteEdge::Trailing.resized(start, 25., -40.),
            (650., 300.),
            "a side grows both sides at once"
        );
        assert_eq!(PaletteEdge::Leading.resized(start, 25., -40.), (550., 300.));
        assert_eq!(
            PaletteEdge::TopLeading.resized(start, -10., -40.),
            (620., 340.)
        );
        let kept = PaletteEdge::Top.kept(
            PaletteLayout {
                width: Some(500.),
                ..PaletteLayout::default()
            },
            (600., 340.),
        );
        assert_eq!(
            (kept.width, kept.height),
            (Some(500.), Some(340.)),
            "the top keeps the height alone"
        );
        let kept = PaletteEdge::Trailing.kept(PaletteLayout::default(), (650., 300.));
        assert_eq!((kept.width, kept.height), (Some(650.), None));
        let kept = PaletteEdge::TopTrailing.kept(PaletteLayout::default(), (650., 340.));
        assert_eq!((kept.width, kept.height), (Some(650.), Some(340.)));
    }

    fn shared_cases(path: &str) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    /// The palette's rules against the cases the iPhone and Android run too
    /// (`shared/cases/slash-commands.json`).
    #[test]
    fn the_shared_cases() {
        let file = shared_cases(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/slash-commands.json"
        ));
        let read = |v: &serde_json::Value| decode_commands(&json!({ "commands": v }));
        let names = |l: Vec<SlashCommand>| json!(l.into_iter().map(|c| c.name).collect::<Vec<_>>());
        let id = |c: Category| match c {
            Category::All => "all",
            Category::Threadbear => "threadbear",
            Category::Cli => "cli",
            Category::Skills => "skills",
            Category::Recent => "recent",
        };
        let cases = file["cases"].as_array().unwrap();
        assert!(cases.len() > 50);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            if case["differs"].get("desktop").is_some() {
                continue;
            }
            let i = &case["input"];
            let text = i["text"].as_str().unwrap_or_default();
            let q = i["query"].as_str().unwrap_or_default();
            let provider = i["provider"].as_str().unwrap_or_default();
            let list = i["list"]
                .as_str()
                .map(|l| read(&file["lists"][l]))
                .unwrap_or_default();
            let recent: Vec<String> = i["recent"]
                .as_array()
                .map(|r| {
                    r.iter()
                        .filter_map(|n| n.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let command = read(&json!([i["command"]])).pop();
            let category = Category::ALL
                .into_iter()
                .find(|c| Some(id(*c)) == i["category"].as_str())
                .unwrap_or_default();
            let actual =
                match i["op"].as_str().unwrap() {
                    "query" => json!(query(text)),
                    "typed" => json!(typed(text)
                        .map(|t| json!({ "query": t.query, "before": &text[..t.start] }))),
                    "midMessage" => names(mid_message(&list)),
                    "matches" => names(matches(&list, q, category, &recent)),
                    "counts" => json!(counts(&list, q, &recent)
                        .into_iter()
                        .map(|(c, n)| json!([id(c), n]))
                        .collect::<Vec<_>>()),
                    "usage" => json!(command.as_ref().unwrap().usage()),
                    "fill" => json!(fill(
                        command.as_ref().unwrap(),
                        i["forArguments"].as_bool() == Some(true)
                    )),
                    "origin" => json!(origin(command.as_ref().unwrap(), provider)),
                    "cliTitle" => json!(Category::Cli.title(provider)),
                    "shortPath" => json!(short_path(
                        i["path"].as_str().unwrap(),
                        i["home"].as_str().unwrap()
                    )),
                    "used" => json!(used(i["name"].as_str().unwrap(), &recent)),
                    "description" => json!(plain_description(text)),
                    op => panic!("unknown op {op} in {name}"),
                };
            assert_eq!(actual, case["expect"], "{name}");
        }
    }

    /// The palette's columns and sizes (`shared/cases/slash-palette-layout.json`),
    /// which the iPhone kit's copy of the Swift rules runs too.
    #[test]
    fn the_shared_layout_cases() {
        let file = shared_cases(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/slash-palette-layout.json"
        ));
        let cases = file["cases"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            if case["differs"].get("desktop").is_some() {
                continue;
            }
            let i = &case["input"];
            let n = |k: &str| i[k].as_f64().unwrap();
            let e = &case["expect"];
            let actual = match i["op"].as_str().unwrap() {
                "columnWidths" => {
                    let (cats, list) = column_widths(
                        n("total"),
                        n("categories"),
                        n("list"),
                        i["chosen"].as_bool() == Some(true),
                        200.,
                        120.,
                        110.,
                    );
                    assert_eq!(
                        (cats, list),
                        (
                            e["categories"].as_f64().unwrap(),
                            e["list"].as_f64().unwrap()
                        ),
                        "{name}"
                    );
                    continue;
                }
                "height" => palette_height(n("window"), 300., 560.),
                "layoutHeight" => PaletteLayout::height_in(n("value"), n("window")),
                "layoutWidth" => PaletteLayout::width_in(n("value"), n("window")),
                "column" => PaletteLayout::column(n("value"), n("least"), n("others"), n("total")),
                op => panic!("unknown op {op} in {name}"),
            };
            assert_eq!(actual, e.as_f64().unwrap(), "{name}");
        }
    }
}
