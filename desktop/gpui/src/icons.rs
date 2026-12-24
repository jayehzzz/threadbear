// The icons the app draws in place of SF Symbols, which can't ship outside
// Apple's systems. Lucide comes with gpui-kit's assets; main.rs registers
// `AllAssets`, so any Lucide icon can be named here. This is the one place
// that maps Swift's symbol names to a bundled icon: add a line when a view
// needs a new one. A symbol with no match draws a question mark, which is
// easy to spot in a screenshot; a project's own icon falls back to its letter
// instead (see `try_symbol`).
use gpui_kit::assets::IconName;
use gpui_kit::component::Icon;
use std::collections::BTreeMap;
use std::sync::LazyLock;

/// `star.fill` has no Lucide twin (Lucide's stars are outlines), so it's drawn
/// here: the star's shape, filled with the current text colour.
const STAR_FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2.5l2.9 6.4 7 .7-5.2 4.7 1.5 6.9L12 17.7l-6.2 3.5 1.5-6.9-5.2-4.7 7-.7z" fill="black"/></svg>"#;

/// A bear's head with a plus: start a thread about this (Settings' sections,
/// Mike, 17 Nov). Drawn in Lucide's line style to sit with the other icons.
const BEAR_PLUS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.2 7.6A2.6 2.6 0 1 1 8.4 4.6"/><path d="M11.6 4.6A2.6 2.6 0 1 1 14.8 7.6"/><circle cx="10" cy="12" r="6.6"/><circle cx="7.6" cy="10.6" r=".5" fill="black"/><circle cx="12.4" cy="10.6" r=".5" fill="black"/><ellipse cx="10" cy="14.4" rx="1.9" ry="1.4"/><path d="M19.5 15.5v7M16 19h7"/></svg>"#;

/// A filled message bubble distinguishes a board card worked on by this
/// thread from the outline button that opens another thread.
const BUBBLE_FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 3h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H7l-5 3V5a2 2 0 0 1 2-2z" fill="black"/></svg>"#;

/// `hand.raised.fill`, the asks card's mark: Lucide's hand is an outline, and
/// the Swift card's is the filled one, four fingers and the thumb out to the
/// right. Drawn to SF's proportions (about 11 by 15 at the card's 14 pt
/// title), so at 16.5 px it covers what the Swift one does.
const HAND_RAISED_FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g fill="black"><rect x="4" y="5.2" width="3" height="10.4" rx="1.5"/><rect x="7.4" y="2.2" width="3" height="12" rx="1.5"/><rect x="10.8" y="1" width="3" height="13" rx="1.5"/><rect x="14.2" y="2.6" width="3" height="11.6" rx="1.5"/><path d="M4 12h13.2v1.4l1.2-2.6c.5-1 1.5-1.3 2.2-.8.6.4.7 1.2.4 1.9l-2.6 6.6c-.9 2.4-3 4.1-5.8 4.1h-2.2C6.8 22.6 4 19.9 4 16.4z"/></g></svg>"#;

/// `lock.open`, Full access's mark: SF's has the shackle swung up and out to
/// the right of the body, where Lucide's stands over it, so it read as a
/// closed lock beside the Swift one. An outline in the text colour, about as
/// wide as SF's at 12 pt when drawn at 13.
const LOCK_OPEN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="11" width="13" height="11" rx="2.5"/><path d="M12.5 11V7.5a4.5 4.5 0 0 1 9 0V9.5"/></svg>"#;

/// `envelope`, shown on the permission chip while an email holds the thread
/// back on Auto (docs/protocol/outside.md).
const ENVELOPE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>"#;

/// SF's `checkmark` as the done card draws it at its title's size: a short
/// stroke and a long one rising well above it. Lucide's check is wide and
/// low, and beside the Swift card's it read as a different mark.
const CHECKMARK_TALL: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13.5l5 5.5L20 3.5"/></svg>"#;

/// The list panels' status shapes (issue #67): filled, with the mark cut out,
/// so the shape reads at 13 px whatever its colour. A circle for needs you, a
/// diamond for failed and a triangle for a warning, so a red-green
/// colour-blind eye tells them apart by shape, not by orange against red.
const CIRCLE_ALERT_FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><mask id="m"><rect width="24" height="24" fill="white"/><path d="M12 6.8v6.4" stroke="black" stroke-width="2.6" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1.55" fill="black"/></mask><circle cx="12" cy="12" r="10.5" fill="black" mask="url(#m)"/></svg>"#;
const DIAMOND_X_FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><mask id="m"><rect width="24" height="24" fill="white"/><path d="M8.9 8.9l6.2 6.2M15.1 8.9l-6.2 6.2" stroke="black" stroke-width="2.5" stroke-linecap="round"/></mask><path d="M12 .8L23.2 12 12 23.2.8 12z" fill="black" stroke="black" stroke-width="1.2" stroke-linejoin="round" mask="url(#m)"/></svg>"#;
const TRIANGLE_ALERT_FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><mask id="m"><rect width="24" height="24" fill="white"/><path d="M12 9.2v5.2" stroke="black" stroke-width="2.5" stroke-linecap="round"/><circle cx="12" cy="18" r="1.45" fill="black"/></mask><path d="M12 2.2L23 21.4H1z" fill="black" stroke="black" stroke-width="1.6" stroke-linejoin="round" mask="url(#m)"/></svg>"#;

/// A task's status marks: three quarters of a ring in progress (still, as in
/// a menu; the lists' turns, spinner.rs), a ring with two bars waiting, a dot
/// in its ring up next, a dotted ring in the backlog, and a filled disc with
/// its mark cut out closed.
const TASK_PROGRESS: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" fill="none" stroke="black" stroke-width="1.9" stroke-linecap="round"><path d="M7 1.4A5.6 5.6 0 1 1 1.4 7"/></svg>"#;
const TASK_WAITING: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" fill="none" stroke="black"><circle cx="7" cy="7" r="5.6" stroke-width="1.7"/><path d="M5.6 5v4M8.4 5v4" stroke-width="1.4" stroke-linecap="round"/></svg>"#;
const TASK_TODO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" fill="none" stroke="black"><circle cx="7" cy="7" r="5.6" stroke-width="1.7"/></svg>"#;
const TASK_UP_NEXT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.6" fill="none" stroke="black" stroke-width="1.7"/><circle cx="7" cy="7" r="2.1" fill="black"/></svg>"#;
/// Needs you's hand, in lines: filled, its fingers run together this small.
const TASK_NEEDS_YOU: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 12V6a1.6 1.6 0 013.2 0v5M10.2 10V4.4a1.6 1.6 0 013.2 0V10M13.4 10.5V5.6a1.6 1.6 0 013.2 0V12M16.6 11V8.5a1.6 1.6 0 013.2 0V14c0 4.5-2.8 7.5-7 7.5-3.5 0-5-1.5-6.5-4L4 13.5c-.8-1.5 1.3-2.7 2.3-1.4L7 13"/></svg>"#;
const TASK_BACKLOG: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" fill="none" stroke="black"><circle cx="7" cy="7" r="5.6" stroke-width="1.7" stroke-dasharray="1.6 1.92"/></svg>"#;
const TASK_DONE: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><mask id="m"><rect width="14" height="14" fill="white"/><path d="M4.3 7.2l1.9 1.9 3.6-4" fill="none" stroke="black" stroke-width="1.5"/></mask><circle cx="7" cy="7" r="6.4" fill="black" mask="url(#m)"/></svg>"#;
const TASK_DROPPED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><mask id="m"><rect width="14" height="14" fill="white"/><path d="M4.5 7h5" stroke="black" stroke-width="1.5"/></mask><circle cx="7" cy="7" r="6.4" fill="black" mask="url(#m)"/></svg>"#;

/// The done card's tick (`checkmark` at 14 pt): about 12 by 12 at 16.
pub fn tall_checkmark() -> Icon {
    Icon::default().data(CHECKMARK_TALL)
}

/// The providers' marks (`ProviderLogo`), as single-colour SVGs that take the
/// text colour, as the Swift app's template images do. Claude's is Anthropic's
/// "A\" rather than Claude's starburst: Mike asked for the Anthropic logo, and
/// it stays legible at 12 pt.
const CLAUDE_LOGO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><path fill="black" d="M13.827 3.52h3.603L24 20h-3.603l-6.57-16.48zm-7.258 0h3.767L16.906 20h-3.674l-1.343-3.461H5.017l-1.344 3.46H0L6.57 3.522zm4.132 9.959L8.453 7.687 6.205 13.48H10.7z"/></svg>"#;
const CODEX_LOGO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><path fill="black" d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"/></svg>"#;

/// Grok's, OpenCode's and Cursor's marks, from the same set as the two above
/// (LobeHub's icons), so the Usage panel's cards each carry their provider's logo.
const GROK_LOGO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><path fill="black" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>"#;
const OPENCODE_LOGO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><path fill="black" d="M16 6H8v12h8V6zm4 16H4V2h16v20z"/></svg>"#;
const CURSOR_LOGO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><path fill="black" d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"/></svg>"#;
/// Gemini's four-pointed star, from the same set, for the Antigravity provider
/// (Gemini on a Google plan), which shows as Gemini.
const GEMINI_LOGO: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill-rule="evenodd"><path fill="black" d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"/></svg>"#;

/// A provider's logo ("claude", "codex", "grok", "opencode", "cursor", "antigravity"), or its symbol where there's no logo
/// (`ProviderMark`, with `ModelPicker.providerSymbol`'s fallbacks).
pub fn provider_mark(provider: &str) -> Icon {
    match if provider.is_empty() {
        "claude"
    } else {
        provider
    } {
        "claude" => Icon::default().data(CLAUDE_LOGO),
        "codex" => Icon::default().data(CODEX_LOGO),
        "grok" => Icon::default().data(GROK_LOGO),
        "opencode" => Icon::default().data(OPENCODE_LOGO),
        "cursor" => Icon::default().data(CURSOR_LOGO),
        "antigravity" => Icon::default().data(GEMINI_LOGO),
        _ => symbol("cpu"),
    }
}

/// `RunnerIcon.symbol`: a runner's own icon name as a symbol this app has a
/// drawing of, or the plain desktop.
pub fn runner_symbol(icon: Option<&str>) -> &'static str {
    match icon {
        Some("macmini") => "macmini",
        Some("laptopcomputer") => "laptopcomputer",
        Some("cloud") => "cloud",
        Some("server.rack") => "server.rack",
        Some("smartphone") | Some("iphone") => "smartphone",
        _ => "desktopcomputer",
    }
}

/// A virtual runner's symbol: its Runs on entry and its threads' tiles.
pub const VIRTUAL_RUNNER: &str = "cloud.bolt";

/// The bundled icon for one of the app's SF Symbol names.
pub fn symbol(name: &str) -> Icon {
    try_symbol(name).unwrap_or_else(|| Icon::new(IconName::CircleQuestionMark))
}

/// A task's status as its mark (`Status::symbol`), and Needs you's.
fn task_mark(name: &str) -> Option<Icon> {
    let svg = match name {
        "task.progress" => TASK_PROGRESS,
        "task.waiting" => TASK_WAITING,
        "task.todo" => TASK_TODO,
        "task.upnext" => TASK_UP_NEXT,
        "task.backlog" => TASK_BACKLOG,
        "task.done" => TASK_DONE,
        "task.dropped" => TASK_DROPPED,
        "task.needsyou" => TASK_NEEDS_YOU,
        _ => return None,
    };
    Some(Icon::default().data(svg))
}

/// What a bundled icon's own name is written after, where a symbol's name
/// goes: "lucide:coffee".
const BUNDLED_PREFIX: &str = "lucide:";

/// The kit's own marks among the bundled icons: its window buttons and the
/// like, which aren't Lucide's or aren't drawn as its icons are.
const NOT_LUCIDE: [&str; 7] = [
    "dash",
    "github",
    "resize-corner",
    "window-close",
    "window-maximize",
    "window-minimize",
    "window-restore",
];

/// Every Lucide icon in the app, by its name as a symbol ("lucide:coffee").
static BUNDLED: LazyLock<BTreeMap<String, IconName>> = LazyLock::new(|| {
    IconName::ALL
        .iter()
        .filter_map(|icon| {
            let path = icon.path();
            let name = path.strip_prefix("icons/")?.strip_suffix(".svg")?;
            (!NOT_LUCIDE.contains(&name)).then(|| (format!("{BUNDLED_PREFIX}{name}"), *icon))
        })
        .collect()
});

/// Every Lucide icon's name, for a picker to list or search.
pub fn list_bundled() -> impl Iterator<Item = &'static str> {
    BUNDLED
        .keys()
        .filter_map(|symbol| symbol.strip_prefix(BUNDLED_PREFIX))
}

/// The symbol (as `symbol` and a menu's rows take it) for a Lucide icon's
/// name, if the app has it.
pub fn find_bundled(name: &str) -> Option<&'static str> {
    BUNDLED
        .get_key_value(&format!("{BUNDLED_PREFIX}{name}"))
        .map(|(symbol, _)| symbol.as_str())
}

fn draw_bundled(symbol: &str) -> Option<Icon> {
    BUNDLED.get(symbol).map(|icon| Icon::new(*icon))
}

/// The bundled icon for an SF Symbol name, if there is one yet, or for a
/// Lucide one after "lucide:".
pub fn try_symbol(name: &str) -> Option<Icon> {
    let lucide = match name {
        "star" => IconName::Star,
        "star.fill" => return Some(Icon::default().data(STAR_FILLED)),
        // A Tasks badge's colour in its menus, tinted by the menu.
        "circle.fill" => return Some(Icon::default().data(br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="6" fill="black"/></svg>"#)),
        "bear.plus" => return Some(Icon::default().data(BEAR_PLUS)),
        "bubble.left.fill" => return Some(Icon::default().data(BUBBLE_FILLED)),
        "star.slash" => IconName::StarOff,
        "tray" => IconName::Inbox,
        "tray.and.arrow.up" => IconName::ArchiveRestore,
        "infinity" => return Some(Icon::default().data(br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2"><path d="M12 12C9 8 8 7 6 7a5 5 0 0 0 0 10c4 0 8-10 12-10a5 5 0 1 1 0 10c-2 0-3-1-6-5Z"/></svg>"#)),
        "bolt" => IconName::Zap,
        "moon" | "moon.zzz" => IconName::Moon,
        "archivebox" => IconName::Archive,
        "arrow.uturn.backward" => IconName::Undo2,
        "trash" => IconName::Trash,
        "sun.max" => IconName::Sun,
        "folder" => IconName::Folder,
        "square.and.pencil" => IconName::SquarePen,
        "magnifyingglass" => IconName::Search,
        "xmark.circle.fill" | "xmark.circle" => IconName::CircleX,
        "hand.raised" => IconName::Hand,
        "hand.raised.fill" => return Some(Icon::default().data(HAND_RAISED_FILLED)),
        "arrow.down" => IconName::ArrowDown,
        "arrow.up" => IconName::ArrowUp,
        "arrow.up.arrow.down" => IconName::ArrowUpDown,
        "ellipsis" => IconName::Ellipsis,
        "chevron.down" => IconName::ChevronDown,
        "chevron.right" => IconName::ChevronRight,
        "checkmark" => IconName::Check,
        "xmark" => IconName::X,
        "minus" => IconName::Minus,
        "clock" => IconName::Clock,
        "sunset" => IconName::Sunset,
        "sunrise" => IconName::Sunrise,
        "briefcase" => IconName::Briefcase,
        "calendar" => IconName::Calendar,
        "text.bubble" => IconName::MessageSquareText,
        "arrow.clockwise" => IconName::RotateCw,
        "pawprint" => IconName::PawPrint,
        "books.vertical" => IconName::Library,
        "bell" => IconName::Bell,
        "wrench.and.screwdriver" | "wrench.and.screwdriver.fill" => IconName::Wrench,
        "hammer" => IconName::Hammer,
        "number" => IconName::Hash,
        "pencil" => IconName::Pencil,
        "rectangle.split.2x1" => IconName::Columns2,
        "square.stack" | "square.stack.3d.up" => IconName::Layers,
        "rectangle.3.group" => IconName::Group,
        // The project menu's Merge into, and a task
        // card's thread chip (projects.rs, project_page.rs).
        "square.on.square" => IconName::Copy,
        "arrow.triangle.merge" => IconName::Merge,
        "bubble.left" => IconName::MessageSquare,
        // A Notion card's chip in Mike's message (CardChip).
        "square.text.square" => IconName::SquareMenu,
        // A message from another thread's agent (agentMessageText).
        "arrow.turn.down.right" => IconName::CornerDownRight,
        "plus" => IconName::Plus,
        "desktopcomputer" => IconName::Monitor,
        "macmini" => IconName::Server,
        // The symbols a runner can name for itself (`RunnerInfo.icon`).
        "laptopcomputer" => IconName::Laptop,
        "cloud" => IconName::Cloud,
        // A virtual runner (Runs on, a box thread's row): a machine made on
        // demand, so not the plain cloud a Hetzner runner names for itself.
        "cloud.bolt" => IconName::CloudLightning,
        "server.rack" => IconName::Server,
        "smartphone" => IconName::Smartphone,
        "arrow.right.square" => IconName::SquareArrowRight,
        "ladybug" | "ant" => IconName::Bug,
        "externaldrive" => IconName::HardDrive,
        // The symbols Settings › Pools and the librarian offer for a project
        // (`Pools.iconChoices`).
        "photo" => IconName::Image,
        "sparkle" => IconName::Sparkle,
        "chevron.left.forwardslash.chevron.right" => IconName::CodeXml,
        "house" | "house.fill" => IconName::House,
        "paintbrush" => IconName::Paintbrush,
        "film" => IconName::Film,
        "book" => IconName::Book,
        "graduationcap" => IconName::GraduationCap,
        "leaf" => IconName::Leaf,
        "flame" => IconName::Flame,
        "heart" => IconName::Heart,
        "flag" => IconName::Flag,
        "bookmark" => IconName::Bookmark,
        "tag" => IconName::Tag,
        "globe" => IconName::Globe,
        "building.2" => IconName::Building2,
        "cart" => IconName::ShoppingCart,
        "gamecontroller" => IconName::Gamepad2,
        "music.note" => IconName::Music,
        "camera" => IconName::Camera,
        "airplane" => IconName::Plane,
        "cup.and.saucer" => IconName::Coffee,
        // The window shell's (WindowDock, ActivityBar, DetailView).
        "bubble.left.and.bubble.right" => IconName::MessagesSquare,
        "gearshape" => IconName::Settings,
        "gauge.with.dots.needle.33percent" | "gauge.with.dots.needle.100percent" => IconName::Gauge,
        "arrow.down.circle" => IconName::CircleArrowDown,
        "checklist" => IconName::ListChecks,
        "powerplug" => IconName::Plug,
        // The Updates panel's, and Settings' Runners and Connectors.
        "line.3.horizontal" => IconName::Menu,
        "arrow.up.forward.square" => IconName::SquareArrowOutUpRight,
        "arrow.up.forward" => IconName::ArrowUpRight,
        "nosign" => IconName::Ban,
        "terminal" => IconName::Terminal,
        "pin" => IconName::Pin,
        "square.dashed" => IconName::SquareDashed,
        "text.alignleft" => IconName::TextAlignStart,
        "sidebar.left" => IconName::PanelLeft,
        "sidebar.right" => IconName::PanelRight,
        "chevron.left" => IconName::ChevronLeft,
        "square.and.arrow.up" => IconName::Share,
        "doc.plaintext" => IconName::FileText,
        "safari" => IconName::Compass,
        "exclamationmark.triangle" => IconName::TriangleAlert,
        "exclamationmark.triangle.fill" => {
            return Some(Icon::default().data(TRIANGLE_ALERT_FILLED))
        }
        "exclamationmark.circle.fill" => return Some(Icon::default().data(CIRCLE_ALERT_FILLED)),
        "xmark.diamond.fill" => return Some(Icon::default().data(DIAMOND_X_FILLED)),
        "bolt.horizontal" | "bolt.horizontal.circle" => IconName::Zap,
        "lock" => IconName::Lock,
        "lock.open" => return Some(Icon::default().data(LOCK_OPEN)),
        "envelope" => return Some(Icon::default().data(ENVELOPE)),
        "cpu" => IconName::Cpu,
        "checkmark.shield" => IconName::ShieldCheck,
        "exclamationmark.shield" => IconName::ShieldAlert,
        "wifi.slash" => IconName::WifiOff,
        "arrow.down.right.and.arrow.up.left" => IconName::FoldVertical,
        "eraser" => IconName::Eraser,
        "plus.bubble" => IconName::MessageSquarePlus,
        "stop.circle" => IconName::CircleStop,
        "doc.badge.pencil" => IconName::FilePen,
        // The trust chip over the composer, and the origin badges' marks.
        "lock.shield" | "lock.shield.fill" => IconName::ShieldLock,
        "shippingbox" | "shippingbox.fill" => IconName::Box,
        "folder.fill" => IconName::Folder,
        "person.crop.circle.badge.exclamationmark" => IconName::UserRoundX,
        "checkmark.circle.fill" => IconName::CircleCheck,
        // Finish setting up's item still to do.
        "circle" => IconName::Circle,
        "arrow.up.right" => IconName::ArrowUpRight,
        "arrow.left.and.right" => IconName::ArrowLeftRight,
        "arrow.up.left.and.arrow.down.right" => IconName::Maximize2,
        "key" => IconName::Key,
        "arrow.triangle.2.circlepath" => IconName::RefreshCw,
        "arrow.right.circle" => IconName::CircleArrowRight,
        "minus.circle" => IconName::CircleMinus,
        "plus.square.on.square" => IconName::CopyPlus,
        // The pane beside the thread: Highlights, previews, Patches, folders.
        "doc.text" => IconName::FileText,
        "doc.richtext" => IconName::FileText,
        "doc" => IconName::File,
        "waveform" => IconName::AudioLines,
        "tablecells" => IconName::Table,
        "curlybraces.square" => IconName::FileBraces,
        "arrow.triangle.pull" => IconName::GitPullRequest,
        "smallcircle.filled.circle" => IconName::GitCommitHorizontal,
        "link" => IconName::Link,
        // The PR panel's reply box and its comments (pr_view/).
        "bold" => IconName::Bold,
        "italic" => IconName::Italic,
        "face.smiling" => IconName::FaceSlightlySmilingPlus,
        "circle.dashed" => IconName::CircleDashed,
        "pause.circle" => IconName::CirclePause,
        "person.2" => IconName::Users,
        "person.crop.circle" => IconName::CircleUser,
        "pin.slash" => IconName::PinOff,
        "arrow.triangle.branch" => IconName::GitBranch,
        "cylinder.split.1x2" => IconName::Database,
        "iphone" => IconName::Smartphone,
        "bell.slash" => IconName::BellOff,
        "questionmark.circle" => IconName::CircleQuestionMark,
        "list.bullet" => IconName::List,
        "doc.on.doc" => IconName::Copy,
        "arrow.up.forward.app" => IconName::SquareArrowOutUpRight,
        "cursorarrow.click" => IconName::MousePointerClick,
        "chevron.up" => IconName::ChevronUp,
        "info.circle" => IconName::Info,
        "eye" => IconName::Eye,
        "eye.slash" => IconName::EyeOff,
        "textformat" => IconName::Type,
        "scalemass" => IconName::Scale,
        "square.grid.2x2" => IconName::LayoutGrid,
        "checkmark.square.fill" => IconName::SquareCheck,
        "square" => IconName::Square,
        "exclamationmark.circle" => IconName::CircleAlert,
        "paperplane" => IconName::Send,
        // The Scheduled list's row buttons and menu, and the editor's Repeat menu.
        "pause" => IconName::Pause,
        "play" | "playpause" => IconName::Play,
        "calendar.badge.clock" => IconName::CalendarClock,
        "slider.horizontal.3" => IconName::SlidersHorizontal,
        "folder.badge.plus" => IconName::FolderPlus,
        // Settings' sidebar.
        "sparkles" => IconName::Sparkles,
        "keyboard" => IconName::Keyboard,
        // The Librarian view's headings.
        "hourglass" => IconName::Hourglass,
        "clock.arrow.circlepath" => IconName::RotateCcwClock,
        // A reply's links' menus (reply_links.rs), the selection bar and the
        // Explain pane (selection_bar.rs, explain_pane.rs).
        "wand.and.stars" => IconName::WandSparkles,
        "questionmark.folder" => IconName::FileQuestionMark,
        // Lucide has no magnifier with a sparkle in it: the plain one is nearest.
        "sparkle.magnifyingglass" => IconName::Search,
        "text.quote" => IconName::TextQuote,
        "arrow.up.circle.fill" => IconName::CircleArrowUp,
        // A list panel row's switch when its patch names no icon.
        "power" => IconName::Power,
        _ if name.starts_with("task.") => return task_mark(name),
        _ if name.starts_with(BUNDLED_PREFIX) => return draw_bundled(name),
        "arrow.left" => IconName::ArrowLeft,
        // The Live pages page, its panel and its list's filter (live_pages_list.rs).
        "macwindow" => IconName::AppWindow,
        "line.3.horizontal.decrease" => IconName::ListFilter,
        "scope" => IconName::Target,
        _ => return plugin_symbol(name).map(Icon::new),
    };
    Some(Icon::new(lucide))
}

/// What only plugins and patches name, for their tiles, panels and rows.
fn plugin_symbol(name: &str) -> Option<IconName> {
    Some(match name {
        "app.badge" => IconName::SquareDot,
        "banknote" => IconName::Banknote,
        "chart.bar" => IconName::ChartColumn,
        "chart.line.uptrend.xyaxis" => IconName::TrendingUp,
        "chart.xyaxis.line" => IconName::ChartLine,
        "chart.pie" => IconName::ChartPie,
        "checkmark.circle" => IconName::CircleCheck,
        "checkmark.seal" => IconName::BadgeCheck,
        "cube" => IconName::Box,
        "dog" => IconName::Dog,
        "figure.walk" => IconName::Footprints,
        "headphones" => IconName::Headphones,
        "house.lodge" => IconName::Warehouse,
        "internaldrive" => IconName::HardDrive,
        "iphone.gen3" => IconName::Smartphone,
        "list.number" => IconName::ListOrdered,
        "map" => IconName::Map,
        "memorychip" => IconName::MemoryStick,
        "person.3" => IconName::UsersRound,
        "person.badge.key" => IconName::UserKey,
        "play.rectangle" => IconName::SquarePlay,
        "plus.circle" => IconName::CirclePlus,
        "puzzlepiece.extension" => IconName::Puzzle,
        "rectangle.on.rectangle" => IconName::Copy,
        "sofa" => IconName::Sofa,
        "text.book.closed" => IconName::BookText,
        "tray.and.arrow.down" => IconName::Import,
        "video" => IconName::Video,
        "water.waves" => IconName::WavesHorizontal,
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_a_view_is_offered_has_a_drawing() {
        let missing: Vec<&str> = threadbear_core::view_icons::list_named_icons()
            .filter(|name| find_bundled(name).is_none())
            .collect();
        assert!(missing.is_empty(), "not in the bundle: {missing:?}");
        assert!(list_bundled().all(|name| find_bundled(name).and_then(try_symbol).is_some()));
    }

    #[test]
    fn an_unknown_or_kit_name_is_no_icon() {
        assert_eq!(find_bundled("coffee"), Some("lucide:coffee"));
        assert_eq!(find_bundled("window-close"), None);
        assert_eq!(find_bundled("from-a-newer-app"), None);
    }
}
