// The left side of the window, a port of the Swift app's SidebarView and its
// friends (InboxList, ThreadSection, SectionHeading, ThreadRowView, RowActions,
// ThreadMenu, SnoozeMenu, SubagentList, ArchiveRows, SearchField). What a row
// says comes from threadbear_core::sidebar and its sizes and colours from
// style.rs; this file draws them and answers clicks. Every click shows at once
// (`update_thread` changes the summary before the runner hears), and the one
// slow thing with no optimistic state, deleting a chat, shows a spinner in its
// place and stops taking clicks until it lands.
use crate::app::Threadbear;
use crate::section_drag::{DragSurface, HeadingDrag};
use crate::shell::SidebarMode;
use crate::spinner::Spinner;
use crate::{call, icons, now_ms, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Icon, Sizable as _, StyledExt as _, WindowExt as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

use crate::tips::Tip as _;
use threadbear_core::inbox::{iso_time, GroupSpan, InboxGroup, InboxOrder, ThreadSummary};
use threadbear_core::juice;
use threadbear_core::nested;
use threadbear_core::sidebar::{self as rows, RowAction, RowLook, RowMode, Tile, TrailingKind};

type Clock = threadbear_core::chrono::DateTime<threadbear_core::chrono::Local>;

/// The Threads panel as a view of its own, so the dock can reuse its last
/// frame (`cached` in shell.rs). Scrolling the transcript redraws the window
/// every frame, and before this every frame rebuilt every row of the thread
/// list as well: with 60 threads, about half the frames on a 120 Hz screen
/// were late. Everything it draws is the app's state, so it draws again
/// whenever the app notifies, which the scroll doesn't.
pub(crate) struct SidebarView {
    app: WeakEntity<Threadbear>,
    _app_changed: Subscription,
}

impl SidebarView {
    pub(crate) fn new(app: &Entity<Threadbear>, cx: &mut Context<Self>) -> Self {
        let app_changed = cx.observe(app, |_, _, cx| cx.notify());
        Self {
            app: app.downgrade(),
            _app_changed: app_changed,
        }
    }
}

impl Render for SidebarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Its rows place their turning arcs afresh as they paint (spinner.rs).
        crate::spinner::view_drawing(window);
        let Some(app) = self.app.upgrade() else {
            return div().into_any_element();
        };
        // Whatever it's drawn for (a list read, a remote runner's threads, a
        // reply settling a change) may have started a row ticking.
        app.read(cx).sidebar.wake_tick();
        let clear_hitboxes = app.read(cx).sidebar.gestures.clear_hitboxes_marker();
        let focus = app.read(cx).sidebar.focus.clone();
        let content = app.update(cx, |t, cx| t.render_threads_panel(window, cx));
        // A click anywhere in the panel that isn't a field gives it the
        // keyboard (GPUI focuses the innermost focusable thing pressed), as
        // clicking a row does the Swift list's.
        let (up, down, escape) = (self.app.clone(), self.app.clone(), self.app.clone());
        div()
            .relative()
            .size_full()
            .track_focus(&focus)
            .key_context(LIST_CONTEXT)
            .on_action(move |_: &SelectPreviousThread, window, cx| {
                up.update(cx, |t, cx| t.step_thread(-1, window, cx)).ok();
            })
            .on_action(move |_: &SelectNextThread, window, cx| {
                down.update(cx, |t, cx| t.step_thread(1, window, cx)).ok();
            })
            .on_action(move |_: &BackToInbox, window, cx| {
                escape.update(cx, |t, cx| t.list_escape(window, cx)).ok();
            })
            .child(clear_hitboxes)
            .child(content)
            .into_any_element()
    }
}

// The Threads panel's keys (`onMoveCommand`, `onExitCommand`).
actions!(
    thread_list,
    [SelectPreviousThread, SelectNextThread, BackToInbox]
);

/// The Threads panel's key context: its keys work while it has the keyboard,
/// and a field in it (the search) keeps its own arrows and Esc.
const LIST_CONTEXT: &str = "ThreadList";

pub(crate) fn bind_keys(cx: &mut App) {
    static BOUND: std::sync::Once = std::sync::Once::new();
    BOUND.call_once(|| {
        cx.bind_keys([
            KeyBinding::new("up", SelectPreviousThread, Some(LIST_CONTEXT)),
            KeyBinding::new("down", SelectNextThread, Some(LIST_CONTEXT)),
            KeyBinding::new("escape", BackToInbox, Some(LIST_CONTEXT)),
        ]);
    });
}

impl Threadbear {
    /// For a change only the Threads panel draws, like a row's hover: has
    /// that panel drawn again, and nothing else. Notifying the app redraws
    /// every view that watches it (the transcript, the side pane, the menus'
    /// model), which made each row the pointer crossed a whole window's work
    /// (Mike, 13 Nov: "a noticeable delay on the highlighting").
    pub(crate) fn notify_threads_panel(&self, cx: &mut Context<Self>) {
        match &self.sidebar_view {
            Some(view) => view.update(cx, |_, cx| cx.notify()),
            // Not drawn through its own view yet: the app draws it.
            None => cx.notify(),
        }
    }

    /// The threads the arrow keys walk, top to bottom, as drawn: a folded
    /// section's rows aren't, unless a search draws them, and Archived only
    /// its few (`order` in SidebarView).
    pub(crate) fn arrow_order(&self, cx: &App) -> Vec<String> {
        let now = now_ms();
        let searching = !self.search.read(cx).value().trim().is_empty();
        let mut out = Vec::new();
        for section in self.shown_sections(cx, now).iter() {
            if !searching && (self.folded.contains(section.key) || !self.section_shows(section.key))
            {
                continue;
            }
            let total = section.rows.len();
            let shown = if section.key == "archived" {
                rows::archive_rows(total, self.sidebar.archive_limit, searching).0
            } else {
                total
            };
            let nesting = self.shown_nesting(cx, now);
            let groups = (section.key == "inbox").then(|| self.shown_inbox_groups(cx, now));
            for (i, t) in section.rows.iter().take(shown).enumerate() {
                if groups.as_ref().is_some_and(|g| self.in_folded_group(g, i)) {
                    continue;
                }
                self.with_group(&t.id, nesting.as_deref(), &mut out);
            }
        }
        // Then the archive's sessions, as drawn under them (archive_search.rs).
        if searching {
            let sections = self.shown_sections(cx, now);
            let own: HashSet<&str> = sections
                .iter()
                .flat_map(|s| s.rows.iter().map(|t| t.id.as_str()))
                .collect();
            out.extend(self.archive_arrow_keys(&own, cx));
        }
        out
    }

    /// Up or down a thread from the open one (from nothing open, the first
    /// or the last), kept in view, with the keyboard staying in the list.
    pub(crate) fn step_thread(&mut self, step: i32, window: &mut Window, cx: &mut Context<Self>) {
        if self.mode != SidebarMode::Inbox {
            return;
        }
        let order = self.arrow_order(cx);
        // An archived session open in the thread's place counts as where the
        // list is (archive_search.rs).
        let current = self.selected.clone().or_else(|| self.archive_open_key());
        let next = match current
            .as_ref()
            .and_then(|s| order.iter().position(|id| id == s))
        {
            None if step >= 0 => order.first(),
            None => order.last(),
            Some(i) => order.get((i as i32 + step).clamp(0, order.len() as i32 - 1) as usize),
        };
        let Some(next) = next.cloned().filter(|n| current.as_ref() != Some(n)) else {
            return;
        };
        if next.starts_with("archive:") {
            self.step_to_archive(&next, window, cx);
            window.focus(&self.sidebar.focus, cx);
            crate::web_panels::keyboard_to_app(window);
            self.reveal_row(&next, cx);
            return;
        }
        // It comes in from the way the list was walked (open_motion.rs).
        self.opening.next = Some(crate::open_motion::Opening::Step(step.signum()));
        self.open(next.clone(), window, cx);
        // Opening puts the cursor in the thread's box; the arrows keep it here.
        window.focus(&self.sidebar.focus, cx);
        crate::web_panels::keyboard_to_app(window);
        self.reveal_row(&next, cx);
    }

    /// Esc in the Threads panel: the Scheduled, Projects or Librarian view
    /// goes back to the Inbox.
    fn list_escape(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if self.mode != SidebarMode::Inbox {
            self.set_mode(SidebarMode::Inbox, cx);
        }
    }

    /// Scrolls the thread's row into view once it's drawn.
    pub(crate) fn reveal_row(&mut self, id: &str, cx: &mut Context<Self>) {
        *self.sidebar.reveal.borrow_mut() = Some((id.to_owned(), 0));
        cx.notify();
    }
}

/// A project's icon (protocol `ProjectIcon`): a picture, else a symbol.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ProjectIcon {
    pub(crate) image_path: Option<String>,
    pub(crate) symbol: Option<String>,
}

/// What the new-thread page needs to know of a project (`Project`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ProjectBrief {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) folders: Vec<String>,
}

/// Each project's id, title and folders from a `projects.list` answer.
pub(crate) fn project_briefs(projects: &Value) -> Vec<ProjectBrief> {
    projects
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            Some(ProjectBrief {
                id: p["id"].as_str()?.to_string(),
                title: p["title"].as_str().unwrap_or("").to_string(),
                folders: p["folders"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|f| f.as_str().map(str::to_owned))
                    .collect(),
            })
        })
        .collect()
}

/// Each project's icon from a `projects.list` (or `projects.updated`) answer.
pub(crate) fn project_icons(projects: &Value) -> HashMap<String, ProjectIcon> {
    projects
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let id = p["id"].as_str()?.to_string();
            let icon = p.get("icon")?;
            let image_path = icon
                .get("image")
                .and_then(|i| i.get("path"))
                .and_then(Value::as_str)
                .map(String::from);
            let symbol = icon.get("symbol").and_then(Value::as_str).map(String::from);
            Some((id, ProjectIcon { image_path, symbol }))
        })
        .collect()
}

/// A menu open over a row or a heading: its rows (for scripts) and the view.
pub(crate) struct OpenMenu {
    /// The thread whose row it belongs to, which keeps its buttons showing.
    pub(crate) thread: Option<String>,
    position: Point<Pixels>,
    view: Entity<PopupMenu>,
    /// What's on it, for scripts (`menu-popover`, `realMenu`).
    #[cfg_attr(
        not(feature = "automation"),
        allow(dead_code, reason = "read only by the scripted control")
    )]
    pub(crate) rows: Vec<MenuRow>,
    /// Hibernate choices ask first if the thread's busy: the moon's menu does,
    /// the row's right-click one doesn't (`SnoozeNSMenu`, `SnoozeMenuItems`).
    confirm_busy: bool,
    _dismissed: Subscription,
}

/// One line in a menu (Swift builds these as Buttons in `ThreadMenu`).
#[derive(Clone)]
pub(crate) struct MenuRow {
    pub(crate) title: String,
    symbol: Option<&'static str>,
    action: Option<MenuAction>,
    checked: bool,
    enabled: bool,
    children: Vec<MenuRow>,
    separator: bool,
    /// A small button at the line's right end while it's highlighted, doing
    /// something else than the line: its symbol, tip and action (the
    /// Hibernate presets' "Or if inbox empties").
    trailing: Option<(&'static str, &'static str, MenuAction)>,
    /// Shortcut display string ("⌘E", "⇧⌘C") shown right-aligned on the line.
    shortcut: Option<String>,
    /// Those words in a colour of their own (Cloud's "Set up…").
    shortcut_color: Option<Hsla>,
    /// Status text read with the title and kept visible on the right.
    detail: Option<SharedString>,
    /// Its icon's own colour (a Tasks badge's dot).
    tint: Option<Hsla>,
    /// A line that ticks all of the ones under it: whether only some are.
    heads: Option<bool>,
}

impl MenuRow {
    pub(crate) fn item(title: impl Into<String>, symbol: &'static str, action: MenuAction) -> Self {
        Self {
            title: title.into(),
            symbol: Some(symbol),
            action: Some(action),
            checked: false,
            enabled: true,
            children: vec![],
            separator: false,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
    /// A line with no icon, only its words and tick (a chip's op menu).
    pub(crate) fn plain(title: impl Into<String>, action: MenuAction) -> Self {
        Self {
            symbol: None,
            ..Self::item(title, "", action)
        }
    }
    pub(crate) fn checked(mut self, checked: bool) -> Self {
        self.checked = checked;
        self
    }
    /// A line of small grey words over the lines under it ("Sort by"),
    /// which does nothing.
    pub(crate) fn heading(title: impl Into<String>) -> Self {
        Self {
            title: title.into(),
            symbol: None,
            action: None,
            checked: false,
            enabled: false,
            children: vec![],
            separator: false,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
    fn is_heading(&self) -> bool {
        !self.separator
            && self.action.is_none()
            && self.symbol.is_none()
            && self.children.is_empty()
    }
    pub(crate) fn separator() -> Self {
        Self {
            title: String::new(),
            symbol: None,
            action: None,
            checked: false,
            enabled: false,
            children: vec![],
            separator: true,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
    /// A line for the ones under it, with a dash when only some are ticked.
    pub(crate) fn heads(mut self, partly: bool) -> Self {
        self.heads = Some(partly);
        self
    }
    pub(crate) fn with_shortcut(mut self, shortcut: Option<String>) -> Self {
        self.shortcut = shortcut;
        self
    }
    pub(crate) fn with_shortcut_color(mut self, color: Hsla) -> Self {
        self.shortcut_color = Some(color);
        self
    }
    pub(crate) fn with_detail(mut self, detail: impl Into<SharedString>) -> Self {
        self.detail = Some(detail.into());
        self
    }
    pub(crate) fn with_trailing(
        mut self,
        symbol: &'static str,
        tip: &'static str,
        action: MenuAction,
    ) -> Self {
        self.trailing = Some((symbol, tip, action));
        self
    }
    pub(crate) fn disabled(mut self) -> Self {
        self.enabled = false;
        self
    }
    pub(crate) fn with_tint(mut self, tint: Hsla) -> Self {
        self.tint = Some(tint);
        self
    }
    pub(crate) fn submenu(
        title: impl Into<String>,
        symbol: &'static str,
        children: Vec<MenuRow>,
    ) -> Self {
        Self {
            title: title.into(),
            symbol: Some(symbol),
            action: None,
            checked: false,
            enabled: true,
            children,
            separator: false,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
    /// A line of the new-thread box's Runs on menu: `star` marks the default
    /// (`markDefault`'s ★, drawn on the title; this menu has no badge yet).
    /// A ticked line keeps its symbol: the menu draws the tick in a column of
    /// its own beside the icon, as macOS's do (desktop/vendor's mac_look.rs).
    pub(crate) fn runner(
        title: impl Into<String>,
        symbol: &'static str,
        checked: bool,
        star: bool,
        action: MenuAction,
    ) -> Self {
        let mut title: String = title.into();
        if star {
            title.push_str("  ★");
        }
        Self {
            title,
            symbol: Some(symbol),
            action: Some(action),
            checked,
            enabled: true,
            children: vec![],
            separator: false,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
    /// A folder on the runner a new thread will start on (Runs on's Folder).
    pub(crate) fn runner_folder(folder: String, checked: bool) -> Self {
        Self {
            title: folder.clone(),
            symbol: Some("folder"),
            action: Some(MenuAction::DraftFolder(folder)),
            checked,
            enabled: true,
            children: vec![],
            separator: false,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
    /// Other… under it, to type a path on that Mac.
    pub(crate) fn type_runner_folder() -> Self {
        Self {
            title: "Other…".to_owned(),
            symbol: Some("pencil"),
            action: Some(MenuAction::TypeDraftFolder),
            checked: false,
            enabled: true,
            children: vec![],
            separator: false,
            trailing: None,
            shortcut: None,
            shortcut_color: None,
            detail: None,
            tint: None,
            heads: None,
        }
    }
}

/// What choosing a menu line does.
#[derive(Clone, Debug)]
pub(crate) enum MenuAction {
    Star(bool),
    /// New task linked to the thread (inbox_priority.rs).
    TrackAsTask,
    Archive,
    Unarchive,
    /// Back to the inbox, labelled a wrong hide (quiet_inbox.rs).
    ShouldHaveShown,
    Wake,
    Hibernate(&'static str),
    /// A preset, or the Inbox emptying if that comes first (the preset's
    /// trailing button; docs/protocol/hibernation.md, "Or if inbox empties").
    HibernateOrEmptyInbox(&'static str),
    HibernateUntilRestart,
    PickTime,
    WakeWhen,
    Delete,
    Rename,
    CopyId,
    Sort(InboxOrder),
    Group(InboxGroup),
    /// A thread in a panel of its own, beside the main panel or as a tab in
    /// its group, and back (thread_panels.rs).
    OpenInPanel,
    OpenInNewTab,
    MoveToMainPanel,
    /// The header's ... menu (header.rs).
    CopyTranscript,
    OpenOnWeb,
    ThreadProject {
        thread: String,
        add: Option<String>,
        remove: Option<String>,
    },
    /// Move Out From Under its starter (`true`) or Put Back Under it
    /// (`false`): `threads.update`'s `detached` (nested threads).
    Detach(bool),
    /// A project's menu, or one of a thread's that acts on projects (projects.rs).
    Project(crate::projects::ProjectAction),
    /// A project task inspector menu action (project_tasks.rs).
    ProjectTask(crate::project_tasks::TaskMenuAction),
    /// Runs on: where the new thread starts, its default, and a folder on
    /// the chosen runner (new_thread.rs).
    Runner(Option<String>),
    DefaultRunner(Option<String>),
    /// A virtual runner, by its id (`RemoteThreads.services`), and the
    /// same as the default.
    Service(String),
    DefaultService(String),
    DraftFolder(String),
    /// Other… under that Folder: a path on that Mac, typed (`typeRemoteFolder`).
    TypeDraftFolder,
    /// Move to ▸ a runner, and Cancel Move once it's going (move_sheet.rs).
    MoveTo(String, String),
    CancelMove,
    /// A schedule's row menu, by its id (scheduled.rs).
    EditSchedule(String),
    RunSchedule(String),
    PauseSchedule(String, bool),
    DeleteSchedule(String),
    /// A page's row menu on the Live pages list (live_pages_list.rs).
    LivePage(crate::live_pages_list::PageAction),
    /// The Plugins page's Add a project (plugins_page.rs).
    Plugin(crate::plugins_page::PluginAction),
    /// A left-bar button's rule, and Edit Left Bar… (left_bar.rs).
    LeftBar(
        threadbear_core::left_bar::Button,
        threadbear_core::left_bar::Show,
    ),
    EditLeftBar,
    /// The Threads list's sections, hidden and shown (section_menu.rs).
    Section(crate::section_menu::SectionAction),
}

/// The sidebar's own state; the app holds one of these (`Threadbear::sidebar`).
pub(crate) struct SidebarState {
    pub(crate) order: InboxOrder,
    /// What the Inbox's rows are grouped by, and the groups opened up
    /// (`InboxGroup`, keyed as `group_fold_key` makes them): a group starts
    /// folded, as Mike asked on 8 Dec.
    pub(crate) group: InboxGroup,
    pub(crate) open_groups: HashSet<String>,
    /// Section headings' order in the Threads sidebar, persisted in settings.
    pub(crate) section_order: Vec<&'static str>,
    /// Which sections are in the list, persisted in settings, and hidden
    /// ones brought back until they're folded (section_menu.rs).
    pub(crate) choices: threadbear_core::section_choices::SectionChoices,
    pub(crate) peeked: HashSet<&'static str>,
    /// The row under the pointer.
    pub(crate) hovered: Option<String>,
    /// As `hover` in the Swift app's automation: a row shown as if the
    /// pointer were over it, so scripts don't move a real pointer.
    pub(crate) hover_override: Option<String>,
    pub(crate) archive_limit: usize,
    /// Every task in the Inbox, past the first few (inbox_tasks.rs).
    pub(crate) all_inbox_tasks: bool,
    pub(crate) menu: Option<OpenMenu>,
    /// Groups of nested threads Mike opened or folded himself, by starter,
    /// kept while the app runs (nested.rs `group_open`).
    pub(crate) nest_choices: HashMap<String, nested::FoldChoice>,
    /// Work on the way that has no optimistic state ("delete:<id>"): its
    /// control shows a spinner and stops taking clicks (`AppModel+Busy`).
    pub(crate) busy: HashSet<String>,
    /// The runner's first list has come; until then, loading rows.
    pub(crate) loaded: bool,
    /// Each project's icon by id, for the tiles (`projects.list`).
    pub(crate) project_icons: HashMap<String, ProjectIcon>,
    /// The projects themselves, for the new-thread page's chip.
    pub(crate) projects: Vec<ProjectBrief>,
    /// Headings folding or unfolding, by key (Swift's
    /// `withAnimation(.snappy(duration: 0.2))`): the rows ease shut or open
    /// while what's below slides with them.
    pub(crate) folding: HashMap<&'static str, Fold>,
    /// Each section's rows' height when last drawn, for a fold to run to or from.
    heights: HashMap<&'static str, std::rc::Rc<std::cell::Cell<f32>>>,
    fold_serial: u64,
    /// A fold was under way when the list was last drawn, and the sections
    /// folded then (row_motion.rs).
    was_folding: bool,
    was_folded: HashSet<&'static str>,
    /// The selection's highlight is sliding to the open row this frame, so
    /// the row leaves its own off (row_motion.rs `selection`).
    selection_sliding: bool,
    pub(crate) scroll: ScrollHandle,
    /// The Threads panel's keyboard: a click in it takes it, and then the
    /// arrows move through the threads and Esc goes back to the Inbox
    /// (`ThreadList`'s focus).
    pub(crate) focus: FocusHandle,
    /// A row to bring into view once it's laid out: the arrows', Next Inbox
    /// Thread's or a thread chip's (`revealSelectionRequests`).
    pub(crate) reveal: crate::row_motion::Reveal,
    /// Where the rows were and where they're going (row_motion.rs).
    pub(crate) motion: std::rc::Rc<crate::row_motion::RowMotion>,
    /// Rows far out of view, drawn as gaps while the list scrolls (far_rows.rs).
    pub(crate) far: std::rc::Rc<crate::far_rows::FarRows>,
    /// A row swiped or dragged with the mouse (row_swipe.rs).
    pub(crate) gestures: crate::row_swipe::RowGestures,
    /// A section heading dragged to reorder sections (section_drag.rs).
    pub(crate) section_drag: crate::section_drag::SectionDragState,
    /// Where the Inbox's sort button was last drawn, for its menu to hang
    /// from the button, as a macOS pull-down does, wherever the click was.
    sort_button: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>,
    /// The same for the group button beside it.
    group_button: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>,
    /// Wakes the once-a-second tick from its sleep (`wake_tick`).
    tick_wake: futures::channel::mpsc::UnboundedSender<()>,
    /// The tick is asleep: nothing ticks and nothing waits to settle.
    tick_quiet: Rc<std::cell::Cell<bool>>,
    _tick: Task<()>,
}

/// A heading's fold under way: opening or closing, and which toggle it is,
/// so a click mid-fold starts a new one rather than finishing the old.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Fold {
    pub(crate) opening: bool,
    serial: u64,
}

/// How long a fold takes, as Swift's `.snappy(duration: 0.2)`.
const FOLD_TIME: std::time::Duration = std::time::Duration::from_millis(200);
/// How often the sidebar draws again with nothing ticking, so "5m" moves on.
const QUIET_REDRAW: Duration = Duration::from_secs(20);

impl SidebarState {
    /// Something may have started ticking (news from the runner, a change
    /// made here): the tick looks again now, if it was asleep.
    pub(crate) fn wake_tick(&self) {
        if self.tick_quiet.replace(false) {
            let _ = self.tick_wake.unbounded_send(());
        }
    }

    pub(crate) fn new(cx: &mut Context<Threadbear>) -> Self {
        // Redraws once a second while something ticks (a working row's timer,
        // a sub-agent's duration) or an optimistic change waits to settle,
        // otherwise every 20 s so "5m" moves on. In between it sleeps rather
        // than looking each second, so an idle app isn't woken for nothing;
        // news from the runner or a change made here wakes it (`wake_tick`).
        bind_keys(cx);
        let (wake, mut woken) = futures::channel::mpsc::unbounded::<()>();
        let quiet = Rc::new(std::cell::Cell::new(false));
        let asleep = quiet.clone();
        let tick = cx.spawn(async move |this, cx| {
            let mut redrawn = std::time::Instant::now();
            loop {
                if asleep.get() {
                    let left = QUIET_REDRAW.saturating_sub(redrawn.elapsed());
                    let timer = cx.background_executor().timer(left);
                    let next = futures::StreamExt::next(&mut woken);
                    if let futures::future::Either::Right((None, _)) =
                        futures::future::select(timer, next).await
                    {
                        break;
                    }
                } else {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                }
                while woken.try_recv().is_ok() {}
                let twentieth = redrawn.elapsed() >= QUIET_REDRAW;
                if twentieth {
                    redrawn = std::time::Instant::now();
                }
                let alive = this.update(cx, |t, cx| {
                    let ticking = t.threads.values().map(|t| &**t).any(|t| {
                        t.busy()
                            || t.subagents
                                .iter()
                                .flatten()
                                .any(|s| s.get("status").and_then(Value::as_str) == Some("running"))
                    });
                    let mut expired_restored = false;
                    if t.pending_updates.has_settling() {
                        let restored = t.pending_updates.expire(crate::now_ms());
                        for (id, values) in restored {
                            if let Some(row) = t.threads.get_mut(&id).map(std::sync::Arc::make_mut)
                            {
                                threadbear_core::pending_updates::apply_fields(row, &values);
                                expired_restored = true;
                            }
                            t.notify_panes_summary(&id, cx);
                        }
                    }
                    if twentieth || ticking || expired_restored {
                        cx.notify();
                    }
                    // A hibernating thread waking changes the badge's count.
                    if twentieth || expired_restored {
                        t.refresh_dock_badge();
                    }
                    !ticking && t.pending_updates.is_empty()
                });
                match alive {
                    Ok(quiet) => asleep.set(quiet),
                    Err(_) => break,
                }
            }
        });
        SidebarState {
            order: InboxOrder::default(),
            group: InboxGroup::default(),
            open_groups: HashSet::new(),
            section_order: threadbear_core::section_drag::DEFAULT_SECTION_ORDER.to_vec(),
            choices: Default::default(),
            peeked: HashSet::new(),
            hovered: None,
            hover_override: None,
            archive_limit: rows::ARCHIVE_FIRST,
            all_inbox_tasks: false,
            menu: None,
            nest_choices: HashMap::new(),
            busy: HashSet::new(),
            loaded: false,
            project_icons: HashMap::new(),
            projects: Vec::new(),
            folding: HashMap::new(),
            heights: HashMap::new(),
            fold_serial: 0,
            was_folding: false,
            was_folded: HashSet::new(),
            selection_sliding: false,
            scroll: ScrollHandle::new(),
            focus: cx.focus_handle(),
            reveal: Default::default(),
            motion: Default::default(),
            far: Default::default(),
            gestures: Default::default(),
            section_drag: Default::default(),
            sort_button: Default::default(),
            group_button: Default::default(),
            tick_wake: wake,
            tick_quiet: quiet,
            _tick: tick,
        }
    }
}

/// The colours a frame of the sidebar uses, picked once (`cx.theme()` borrows
/// the whole app, which the row listeners also need).
#[derive(Clone, Copy)]
pub(crate) struct Palette {
    pub(crate) fg: Hsla,
    pub(crate) secondary: Hsla,
    pub(crate) faint: Hsla,
    pub(crate) accent: Hsla,
    /// The status marks' failed rose and working-and-done blue
    /// (`style::status_failed`), safe for a red-green colour-blind eye.
    pub(crate) failed: Hsla,
    pub(crate) progress: Hsla,
    pub(crate) hover: Hsla,
    pub(crate) selected: Hsla,
    pub(crate) tile: Hsla,
    pub(crate) tile_empty: Hsla,
    pub(crate) tile_ring: Hsla,
    pub(crate) hairline: Hsla,
    pub(crate) field_fill: Hsla,
    pub(crate) separator: Hsla,
    pub(crate) icon_hover: Hsla,
    pub(crate) icon_pressed: Hsla,
    pub(crate) guide: Hsla,
    pub(crate) skeleton: Hsla,
    pub(crate) side: Hsla,
}

pub(crate) fn palette(cx: &App) -> Palette {
    let theme = cx.theme();
    Palette {
        fg: theme.sidebar_foreground,
        secondary: style::secondary_text(cx),
        faint: style::faint_text(cx),
        accent: style::accent(cx),
        failed: style::status_failed(cx),
        progress: style::status_progress(cx),
        hover: style::sidebar_hover(cx),
        selected: style::sidebar_selected(cx),
        tile: style::primary_opacity(cx, 0.08),
        tile_empty: style::primary_opacity(cx, 0.04),
        tile_ring: theme.sidebar,
        hairline: style::primary_opacity(cx, 0.08),
        field_fill: style::primary_opacity(cx, 0.035),
        separator: theme.sidebar_border,
        icon_hover: style::primary_opacity(cx, 0.08),
        icon_pressed: style::primary_opacity(cx, 0.14),
        guide: style::primary_opacity(cx, 0.16),
        skeleton: style::primary_opacity(cx, 0.07),
        side: theme.sidebar,
    }
}

/// `SectionMetrics` etc: the sidebar's measurements at 100%.
pub(crate) mod metrics {
    /// From the sidebar's edges to a row's highlight.
    pub const OUTER_INSET: f32 = 8.;
    /// Over the search row: 4 beside a Mac's traffic lights, more where
    /// there are none and it would sit against the window's top edge.
    pub const SEARCH_TOP: f32 = if cfg!(target_os = "macos") { 4. } else { 10. };
    /// Inside a row's highlight, left of its text: wider than the right side
    /// to leave a gutter for the unread dot, so titles line up with or without.
    pub const LEADING: f32 = 18.;
    pub const TRAILING: f32 = 10.;
    pub const CORNER: f32 = 8.;
    pub const TILE: f32 = 30.;
    /// `SubagentRowView.trunk`: the tree line runs down the middle of the tile.
    pub const TRUNK: f32 = LEADING + 15.;
    pub const INDENT: f32 = 18.;
    /// A nested thread's row (nested threads), in from its starter's, and
    /// the line down its left from the starter's tile, as mockup sub-A.
    pub const NEST_INDENT: f32 = 22.;
    pub const NEST_GUIDE: f32 = LEADING + 4.;
    pub const NEST_TILE: f32 = 24.;
    /// Height of the pinned sticky section header shown once an open section's
    /// heading scrolls out of view.
    pub const STICKY_BAR_HEIGHT: f32 = 32.;

    /// Over and under a thread row's words: 8, or 4 with Appearance's
    /// Compact spacing.
    pub fn row_pad() -> f32 {
        if crate::style::compact() {
            4.
        } else {
            8.
        }
    }
}
pub(crate) use metrics::*;

/// Under where a button was clicked, where a dropdown opens (`MenuAnchor`'s
/// `below`), so the first item isn't under the pointer as the mouse lifts.
pub(crate) fn below(position: Point<Pixels>) -> Point<Pixels> {
    point(position.x, position.y + px(12.))
}

/// An SF Symbol's icon, at a point size and in a colour.
pub(crate) fn icon(name: &str, size: f32, color: Hsla) -> Icon {
    icons::symbol(name).with_size(px(size)).text_color(color)
}

/// A button-like control: its tooltip, and the label scripts find it by, as
/// the Swift app's `.tip` is both. The macro keeps the two in one place.
/// A button to VoiceOver, or what the fourth argument says (`Role::ListItem`,
/// `Role::GenericContainer` for words that only explain).
macro_rules! tipped {
    ($el:expr, $id:expr, $tip:expr) => {
        tipped!($el, $id, $tip, gpui_kit::Role::Button)
    };
    ($el:expr, $id:expr, $tip:expr, $role:expr) => {{
        let tip_text: SharedString = $tip.into();
        let shown = tip_text.clone();
        crate::tips::Tip::tip(
            crate::a11y::A11yRole::a11y_role($el.id($id).test_support(), $role)
                .aria_label(tip_text),
            shown,
        )
    }};
}
pub(crate) use tipped;

/// `RowIconButtonStyle`: a 22 pt borderless icon button with its own faint
/// hover square.
pub(crate) fn icon_button(
    id: impl Into<ElementId>,
    symbol: Icon,
    tip: impl Into<SharedString>,
    p: &Palette,
    on_press: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    let (hover, pressed, secondary, fg) = (p.icon_hover, p.icon_pressed, p.secondary, p.fg);
    tipped!(
        div()
            .flex_none()
            .size(px(22.))
            .rounded(px(5.))
            .flex()
            .items_center()
            .justify_center()
            .hover(move |s| s.bg(hover).text_color(fg))
            .text_color(secondary),
        id,
        tip
    )
    .active(move |s| s.bg(pressed))
    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
    .on_click(move |ev, window, cx| on_press(ev, window, cx))
    .child(symbol)
}

impl Threadbear {
    /// `threads.update` for any thread, changing the summary here first:
    /// anything clicked shows at once, and the runner's answer (or its
    /// thread.updated) puts it right or rolls it back.
    pub(crate) fn update_thread(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ThreadSummary),
        params: Value,
        cx: &mut Context<Self>,
    ) {
        self.update_thread_with(id, change, params, None, cx);
    }

    /// The same for a box's chips: the box's own thread, never the main
    /// panel's (a box in a thread's own panel changed whichever thread the
    /// main panel had open, 23 Nov review). A folder, login or pool change
    /// isn't guessed, so its chip spins until the runner answers
    /// (composer_chips.rs `chips_busy`).
    pub(crate) fn update_thread_from_box(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ThreadSummary),
        params: Value,
        cx: &mut Context<Self>,
    ) {
        let busy = if params.get("cwd").is_some() {
            Some(format!("movingFolder/{id}"))
        } else if params.get("accountId").is_some() || params.get("poolId").is_some() {
            Some(format!("moving/{id}"))
        } else {
            None
        };
        self.update_thread_with(id, change, params, busy, cx);
    }

    pub(crate) fn finish_pending_update(
        &mut self,
        id: &str,
        token: Option<u64>,
        res: Result<Value, threadbear_client::runner::RpcError>,
        cx: &mut Context<Self>,
    ) {
        match res {
            Ok(value) => {
                let reply = value
                    .get("thread")
                    .and_then(|v| serde_json::from_value::<ThreadSummary>(v.clone()).ok());
                match token {
                    Some(tok) => {
                        let current = self.threads.get(id).cloned();
                        let outcome = self.pending_updates.confirm(
                            id,
                            tok,
                            current.as_deref(),
                            reply.as_ref(),
                            crate::now_ms(),
                        );
                        if outcome.was_current && !outcome.applied.is_empty() {
                            if let Some(t) = self.threads.get_mut(id).map(std::sync::Arc::make_mut)
                            {
                                threadbear_core::pending_updates::apply_fields(t, &outcome.applied);
                            }
                            self.notify_panes_summary(id, cx);
                        }
                    }
                    None => {
                        if let Some(reply) = reply {
                            if let Some(current) = self.threads.get(id).cloned() {
                                let applied = self.pending_updates.confirm_untracked_settings(
                                    &current,
                                    &reply,
                                    crate::now_ms(),
                                );
                                if !applied.is_empty() {
                                    if let Some(t) =
                                        self.threads.get_mut(id).map(std::sync::Arc::make_mut)
                                    {
                                        threadbear_core::pending_updates::apply_fields(t, &applied);
                                    }
                                    self.notify_panes_summary(id, cx);
                                }
                            }
                        }
                    }
                }
                // A confirmed change settles on the sidebar's tick.
                self.sidebar.wake_tick();
                self.refresh_dock_badge();
            }
            Err(e) => {
                if e.code == threadbear_client::runner::THREAD_NOT_FOUND {
                    // Recover from a stale row without dropping a thread that moved.
                    self.load_list(cx);
                    self.load_remote(cx);
                }
                self.show_error(e.message, cx);
                if let Some(tok) = token {
                    let rollback = self.pending_updates.fail(id, tok, crate::now_ms());
                    if !rollback.is_empty() {
                        if let Some(t) = self.threads.get_mut(id).map(std::sync::Arc::make_mut) {
                            threadbear_core::pending_updates::apply_fields(t, &rollback);
                        }
                        self.notify_panes_summary(id, cx);
                        self.refresh_dock_badge();
                    }
                }
            }
        }
    }

    fn update_thread_with(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut ThreadSummary),
        params: Value,
        busy: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let before = self.threads.get(id).cloned();
        if let Some(t) = self.threads.get_mut(id).map(std::sync::Arc::make_mut) {
            change(t);
        }
        let token = match (&before, self.threads.get(id)) {
            (Some(b), Some(a)) => self.pending_updates.begin(b, a, false),
            _ => None,
        };
        // Its settling is timed by the sidebar's tick.
        self.sidebar.wake_tick();
        if self.pending_updates.clears_wait_state(id) {
            if let Some(t) = self.threads.get_mut(id).map(std::sync::Arc::make_mut) {
                // The runner's state is from before the change: the app's own
                // rule draws the guess until the runner's next summary.
                t.wait_state = None;
            }
            self.refresh_dock_badge();
        }
        if token.is_some() {
            self.notify_panes_summary(id, cx);
        }
        if let Some(key) = &busy {
            self.chip_busy.insert(key.clone());
        }
        let mut params = params;
        params["threadId"] = json!(id);
        let id = id.to_owned();
        let client = self.client.clone();
        let remote = before.as_ref().is_some_and(|t| t.runner_id.is_some());
        let going = crate::call_for_thread(client, remote, "threads.update", params);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                if let Some(key) = &busy {
                    this.chip_busy.remove(key);
                }
                this.finish_pending_update(&id, token, res, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// The Starred, Inbox and Running rows in order (`sections.all`), for
    /// picking what to open when the thread `leaving` goes away: not one in
    /// a hidden section, unless that's where it was.
    fn live_row_ids(&self, leaving: &str, cx: &App, now: i64) -> Vec<String> {
        let nesting = self.shown_nesting(cx, now);
        let mut out = Vec::new();
        for section in self
            .shown_sections(cx, now)
            .iter()
            .filter(|s| matches!(s.key, "starred" | "inbox" | "running"))
        {
            let mut ids = Vec::new();
            for t in &section.rows {
                self.with_group(&t.id, nesting.as_deref(), &mut ids);
            }
            if self.section_shows(section.key) || ids.iter().any(|id| id == leaving) {
                out.append(&mut ids);
            }
        }
        out
    }

    /// The row after this one, or before it when it's the last
    /// (`AppModel.neighbour`).
    fn neighbour_of(&self, id: &str, cx: &App, now: i64) -> Option<String> {
        let ordered = self.live_row_ids(id, cx, now);
        let index = ordered.iter().position(|x| x == id)?;
        ordered
            .get(index + 1)
            .or_else(|| index.checked_sub(1).and_then(|i| ordered.get(i)))
            .cloned()
    }

    /// Moves off a thread that's leaving the list, if it's the open one.
    fn leave_selection(
        &mut self,
        id: &str,
        next: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.selected.as_deref() != Some(id) {
            return;
        }
        match next {
            Some(next) => {
                // The page flying to its heading fades this one in under it
                // (archive_flight.rs): no motion of its own on top.
                self.opening.next = Some(crate::open_motion::Opening::Still);
                self.open(next, window, cx)
            }
            None => {
                self.selected = None;
                self.leave_pane(cx);
                cx.notify();
            }
        }
    }

    /// The nestedThreads experiment is on for this Mac's runner: Settings'
    /// switch first, as it changes without a new hello, else the hello's
    /// list.
    pub(crate) fn nested_threads_on(&self) -> bool {
        self.experiment_on(nested::EXPERIMENT)
    }

    /// Whether an experiment is on for this Mac's runner: Settings' switch
    /// first, as it changes without a new hello, else the hello's list.
    /// Agent Archive's search asks it too (archive_search.rs).
    pub(crate) fn experiment_on(&self, id: &str) -> bool {
        self.runner_settings_state
            .experiment_on(id)
            .unwrap_or_else(|| self.remote.experiments.iter().any(|e| e == id))
    }

    /// The line above a thread's transcript saying which thread started it,
    /// with the experiment on (thread.rs).
    pub(crate) fn started_line(&self, t: &ThreadSummary) -> Option<nested::StartedLine> {
        if !self.nested_threads_on() {
            return None;
        }
        let starter = t
            .started_by
            .as_ref()
            .and_then(|b| b.get("threadId"))
            .and_then(Value::as_str)
            .and_then(|id| self.threads.get(id));
        nested::started_line(t, starter.map(|s| &**s))
    }

    /// Moves a nested thread out from under the thread that started it, or
    /// back under it: the row moves at once, and back again if the runner
    /// refuses (`update_thread`).
    pub(crate) fn set_detached(&mut self, id: &str, detached: bool, cx: &mut Context<Self>) {
        self.update_thread(
            id,
            move |t| t.detached = detached.then_some(true),
            json!({ "detached": detached }),
            cx,
        );
    }

    /// Whether a group shows its threads: Mike's own choice while it stands,
    /// else open while one of them waits on him (nested.rs `group_open`).
    pub(crate) fn group_open(&mut self, starter: &str, group: &nested::Group) -> bool {
        let choice = self.sidebar.nest_choices.get(starter).copied();
        let (open, keep) = nested::group_open(choice, group);
        if !keep {
            self.sidebar.nest_choices.remove(starter);
        }
        open
    }

    /// `group_open` for reading only (the arrow keys, `dump`).
    pub(crate) fn group_shown(&self, starter: &str, group: &nested::Group) -> bool {
        nested::group_open(self.sidebar.nest_choices.get(starter).copied(), group).0
    }

    /// The count on a starter's row: opens or folds its group, at once.
    /// `open` is whether it's open now; `opens_itself`, whether one of its
    /// threads waits on Mike (nested.rs `toggled`).
    pub(crate) fn toggle_group(
        &mut self,
        starter: &str,
        open: bool,
        opens_itself: bool,
        cx: &mut Context<Self>,
    ) {
        let choice = nested::FoldChoice {
            open: !open,
            opened_itself: opens_itself,
        };
        self.sidebar.nest_choices.insert(starter.to_owned(), choice);
        self.notify_threads_panel(cx);
        cx.notify();
    }

    /// Opens the group a nested thread is in, so its row can be seen (a
    /// thread opened from outside the list).
    pub(crate) fn open_group_of(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(nesting) = self.shown_nesting(cx, now_ms()) else {
            return;
        };
        let Some(top) = nesting.top_of(id) else {
            return;
        };
        let Some(group) = nesting.group(top) else {
            return;
        };
        if !self.group_shown(top, group) {
            self.sidebar.nest_choices.insert(
                top.to_owned(),
                nested::FoldChoice {
                    open: true,
                    opened_itself: group.opens_itself(),
                },
            );
        }
    }

    /// The "N finished" line: the starter, with Highlights open on what it
    /// started (its "Threads it started" lists the finished ones too).
    pub(crate) fn show_finished(
        &mut self,
        starter: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open(starter, window, cx);
        self.show_pane(crate::shell::HIGHLIGHTS, cx);
        cx.notify();
    }

    /// The ids of a row and the rows of its group that are showing, top to
    /// bottom, for the arrow keys.
    fn with_group(&self, id: &str, nesting: Option<&nested::Nesting>, out: &mut Vec<String>) {
        out.push(id.to_owned());
        if let Some(group) = nesting.and_then(|n| n.group(id)) {
            if self.group_shown(id, group) {
                out.extend(group.children.iter().cloned());
            }
        }
    }

    pub(crate) fn star_row(&mut self, id: &str, on: bool, cx: &mut Context<Self>) {
        let at = on.then(|| iso_time(now_ms()));
        self.update_thread(id, move |t| t.starred_at = at, json!({ "starred": on }), cx);
    }

    pub(crate) fn archive_row(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let next = self.neighbour_of(&id, cx, now_ms());
        let from_inbox = self.in_inbox(&id, cx);
        // The open thread's page drops into the Archived heading, before the
        // thread moves and the next one opens (archive_flight.rs).
        self.launch_flight(&id, crate::archive_flight::Destination::Archive, cx);
        let at = iso_time(now_ms());
        // "Archived" and Undo, at the top of the panel (`ArchivedToast`).
        if let Some(title) = self.threads.get(&id).map(|t| t.title.clone()) {
            let was_open = self.selected.as_deref() == Some(id.as_str());
            self.show_archived_note(id.clone(), title, was_open, cx);
        }
        let params = json!({ "archived": true, "archivedBy": "mike" });
        self.update_thread(&id, move |t| t.archived_at = Some(at), params, cx);
        self.cheer_if_inbox_cleared(from_inbox, cx);
        self.leave_selection(&id, next, window, cx);
    }

    pub(crate) fn unarchive_row(&mut self, id: &str, cx: &mut Context<Self>) {
        self.update_thread(
            id,
            |t| t.archived_at = None,
            json!({ "archived": false }),
            cx,
        );
    }

    pub(crate) fn wake_row(&mut self, id: &str, cx: &mut Context<Self>) {
        self.update_thread(
            id,
            |t| {
                t.snoozed_until = None;
                t.snoozed_until_restart = None;
                t.wake_when = None;
            },
            json!({ "snoozedUntil": Value::Null }),
            cx,
        );
    }

    pub(crate) fn hibernate_preset(
        &mut self,
        id: String,
        preset: &str,
        or_empty_inbox: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let now = rows::local_now();
        let until = if preset == "custom" {
            // A menu or a busy-thread confirmation can outlast the shortcut.
            // Never give an expired calendar time the one-hour fallback.
            let Some(ms) = self
                .settings
                .saved
                .last_hibernate_at_ms
                .filter(|&ms| ms > now.timestamp_millis())
            else {
                self.open_pick_time(id, window, cx);
                return;
            };
            ms
        } else {
            rows::snooze_date(preset, &now)
        };
        self.snooze_row(id, until, or_empty_inbox, window, cx);
    }

    /// Snooze until a moment, moving off it if it's open (`AppModel.snooze`).
    pub(crate) fn snooze_row(
        &mut self,
        id: String,
        until_ms: i64,
        or_empty_inbox: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let next = self.neighbour_of(&id, cx, now_ms());
        let from_inbox = self.in_inbox(&id, cx);
        // The open thread's page sinks into the moon (archive_flight.rs).
        self.launch_flight(&id, crate::archive_flight::Destination::Hibernate, cx);
        // "Hibernated" and Undo, at the top of the panel, as archiving has.
        self.show_hibernated_note(&id, cx);
        let until = iso_time(until_ms);
        let local = until.clone();
        self.update_thread(
            &id,
            move |t| {
                t.snoozed_until = Some(local);
                t.wake_when = None;
                // Mike's own snooze replaces a wait on its work, as the runner's does.
                t.waiting_on = None;
                t.awaiting_app_restart = None;
                t.awaiting_runs = None;
            },
            if or_empty_inbox {
                json!({ "snoozedUntil": until, "wakeOnEmptyInbox": true })
            } else {
                json!({ "snoozedUntil": until })
            },
            cx,
        );
        self.cheer_if_inbox_cleared(from_inbox, cx);
        self.leave_selection(&id, next, window, cx);
    }

    /// Asks whether a runner restart is waiting. The runner says so to every
    /// client while one is (`runner.notice`), and on connect there may be one.
    pub(crate) fn refresh_restart(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "runner.status", json!({})).await;
            this.update(cx, |this, cx| {
                let status = res.ok();
                // Which threads a restart waits for (restart.rs). A runner
                // older than runner.status: its notices are all there is.
                if let Some(status) = &status {
                    this.client.restart_status(&status["pendingRestart"]);
                    this.restart_news(cx);
                }
                this.website_url = status.as_ref().and_then(crate::header::website_url);
                // Where Investigate's thread works (`ownCheckout`); kept from
                // the last answer if this one has none.
                if let Some(checkout) = status
                    .as_ref()
                    .and_then(|s| s["update"]["checkout"].as_str())
                    .filter(|c| !c.is_empty())
                {
                    this.runner_checkout = Some(checkout.to_owned());
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// `refresh_restart` in a moment, once for a burst of thread updates
    /// (`refreshRunnerStatus`'s 300 ms).
    pub(crate) fn refresh_restart_soon(&mut self, cx: &mut Context<Self>) {
        self.restart_status_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_millis(300))
                .await;
            this.update(cx, |this, cx| this.refresh_restart(cx)).ok();
        }));
    }

    /// Hibernate until the runner next starts (`snoozedUntil: "restart"`).
    pub(crate) fn snooze_until_restart(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let next = self.neighbour_of(&id, cx, now_ms());
        self.launch_flight(&id, crate::archive_flight::Destination::Hibernate, cx);
        self.show_hibernated_note(&id, cx);
        self.update_thread(
            &id,
            |t| {
                t.snoozed_until = Some("9999-12-31T00:00:00.000Z".into());
                t.snoozed_until_restart = Some(true);
                t.waiting_on = None;
                t.awaiting_app_restart = None;
                t.awaiting_runs = None;
                t.wake_when = None;
            },
            json!({ "snoozedUntil": "restart" }),
            cx,
        );
        self.leave_selection(&id, next, window, cx);
    }

    /// Hibernate until when Mike said, in his words (`AppModel.hibernateWhen`):
    /// away at once, saying Thinking… until the runner works out when; back
    /// with the runner's reason if it can't.
    pub(crate) fn hibernate_when(
        &mut self,
        id: String,
        said: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let next = self.neighbour_of(&id, cx, now_ms());
        // Already away (Edit on the waiting card): only when changes, so it
        // stays open where he's looking.
        let already = self.threads.get(&id).is_some_and(|t| t.snoozed(now_ms()));
        if !already {
            self.launch_flight(&id, crate::archive_flight::Destination::Hibernate, cx);
            self.show_hibernated_note(&id, cx);
        }
        let before = self.threads.get(&id).cloned();
        if let Some(t) = self.threads.get_mut(&id).map(std::sync::Arc::make_mut) {
            t.snoozed_until = Some(threadbear_core::pending_updates::UNTIL_RESTART.into());
            t.snoozed_until_restart = None;
            t.wake_when = Some(json!({ "said": said, "pending": true }));
            t.waiting_on = None;
            t.awaiting_app_restart = None;
            t.awaiting_runs = None;
            // As `update_thread`: the app's own rule draws the guess.
            t.wait_state = None;
        }
        let token = match (&before, self.threads.get(&id)) {
            (Some(b), Some(a)) => self.pending_updates.begin(b, a, true),
            _ => None,
        };
        // Its settling is timed by the sidebar's tick.
        self.sidebar.wake_tick();
        if token.is_some() {
            self.notify_panes_summary(&id, cx);
            self.refresh_dock_badge();
        }
        if !already {
            self.leave_selection(&id, next, window, cx);
        }
        let params = json!({ "threadId": id, "said": said });
        let going = crate::call_action(self.client.clone(), "threads.hibernateWhen", params);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.finish_pending_update(&id, token, res, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// A row button's tip, as drawn and as `dump` lists it. A greyed-out
    /// Delete on another runner's thread names the Mac to delete it on.
    pub(crate) fn row_action_tip(&self, action: RowAction, t: &ThreadSummary) -> String {
        let on_box = self.on_box(t);
        match t.runner_id.as_deref() {
            Some(runner) if !action.enabled_on(t, on_box) => {
                format!("Delete it on {}", self.runner_name_of(runner))
            }
            _ => action.tip_on(t, on_box).to_owned(),
        }
    }

    /// Whether the thread is on a virtual runner (`RemoteRunner.box`).
    fn on_box(&self, t: &ThreadSummary) -> bool {
        self.remote.box_of(t.runner_id.as_deref()).is_some()
    }

    /// Delete from the sidebar, only for an archived chat, after asking
    /// (`AppModel.deleteThread`). Its trash button shows a spinner until the
    /// runner answers, so it can't be pressed twice.
    fn delete_row(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let busy_key = format!("delete:{id}");
        if self.sidebar.busy.contains(&busy_key) {
            return;
        }
        let Some(thread) = self.threads.get(&id) else {
            return;
        };
        let on_box = self.on_box(thread);
        if !thread.is_archived() || !RowAction::Delete.enabled_on(thread, on_box) {
            return;
        }
        let title = format!("Delete \u{201C}{}\u{201D}?", thread.title);
        let entity = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (entity, id, busy_key) = (entity.clone(), id.clone(), busy_key.clone());
            alert
                .title(title.clone())
                .description(RowAction::delete_warning(on_box))
                .show_cancel(true)
                .button_props(
                    DialogButtonProps::default()
                        .ok_text("Delete")
                        .show_cancel(true),
                )
                .on_ok(move |_, _, cx| {
                    let (id, busy_key) = (id.clone(), busy_key.clone());
                    entity
                        .update(cx, move |this, cx| {
                            // The row spins, and the banner says what's going
                            // on, as the click came from a menu (`whileBusy(note:)`).
                            if !this.begin_note(&busy_key, "Deleting chat…", cx) {
                                return;
                            }
                            this.sidebar.busy.insert(busy_key.clone());
                            cx.notify();
                            let params = json!({ "threadId": id });
                            let going =
                                crate::call_action(this.client.clone(), "threads.delete", params);
                            cx.spawn(async move |this, cx| {
                                let res = going.await;
                                this.update(cx, |this, cx| {
                                    this.sidebar.busy.remove(&busy_key);
                                    this.end_note(&busy_key, cx);
                                    match res {
                                        Ok(_) => {
                                            this.threads.remove(&id);
                                        }
                                        Err(e) => this.show_error(e.message, cx),
                                    }
                                    cx.notify();
                                })
                                .ok();
                            })
                            .detach();
                        })
                        .ok();
                    true
                })
        });
    }

    /// A hover button's archive or hibernate on a thread with work going
    /// asks first (`BusyConfirm`); the menus and ⌘E are deliberate and don't.
    fn confirm_if_busy(
        &mut self,
        id: &str,
        archive: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
        go: impl Fn(&mut Threadbear, &mut Window, &mut Context<Threadbear>) + 'static,
    ) {
        let Some(thread) = self.threads.get(id).cloned() else {
            return;
        };
        if !rows::needs_busy_confirm(&thread) {
            go(self, window, cx);
            return;
        }
        let (title, detail) = rows::busy_prompt(&thread, archive);
        let verb = if archive { "Archive" } else { "Hibernate" };
        let entity = cx.entity().downgrade();
        let go = std::rc::Rc::new(go);
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (entity, go) = (entity.clone(), go.clone());
            alert
                .title(title.clone())
                .description(detail.clone())
                .button_props(DialogButtonProps::default().ok_text(verb).show_cancel(true))
                .on_ok(move |_, window, cx| {
                    let go = go.clone();
                    entity.update(cx, move |this, cx| go(this, window, cx)).ok();
                    true
                })
        });
    }

    /// Runs a menu line for a row (or the Inbox's sort).
    /// Runs a menu line for a row (or the Inbox's sort), after asking if the
    /// moon's menu is about to stop a running turn (`BusyConfirm`).
    pub(crate) fn run_menu_action(
        &mut self,
        thread: Option<String>,
        action: MenuAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let confirm_busy = self.sidebar.menu.take().is_some_and(|m| m.confirm_busy);
        match action {
            MenuAction::Sort(order) => {
                self.sidebar.order = order;
                self.sidebar_settings_changed(cx);
                cx.notify();
                return;
            }
            MenuAction::Group(group) => {
                self.sidebar.group = group;
                self.sidebar_settings_changed(cx);
                cx.notify();
                return;
            }
            MenuAction::Runner(runner) => return self.choose_new_thread_runner(runner, true, cx),
            MenuAction::DefaultRunner(runner) => return self.set_default_runner(runner, cx),
            MenuAction::Service(id) => return self.choose_new_thread_service(id, true, cx),
            MenuAction::DefaultService(id) => return self.set_default_service(id, cx),
            MenuAction::DraftFolder(folder) => {
                return self.change_new_draft(&json!({ "cwd": folder }), cx)
            }
            MenuAction::TypeDraftFolder => {
                self.type_remote_folder(window, cx);
                return;
            }
            MenuAction::EditSchedule(id) => return self.edit_schedule(&id, window, cx),
            MenuAction::RunSchedule(id) => return self.run_schedule(id, cx),
            MenuAction::PauseSchedule(id, paused) => {
                return self.set_schedule_paused(id, paused, cx)
            }
            MenuAction::DeleteSchedule(id) => return self.delete_schedule(id, window, cx),
            MenuAction::LivePage(action) => return self.run_live_page_action(action, window, cx),
            MenuAction::Plugin(action) => return self.run_plugin_action(action, window, cx),
            MenuAction::LeftBar(..) | MenuAction::EditLeftBar => {
                return self.run_left_bar_menu(action, window, cx)
            }
            MenuAction::Section(action) => return self.run_section_action(action, cx),
            MenuAction::Project(action) => return self.run_project_action(action, window, cx),
            MenuAction::ProjectTask(action) => {
                return self.run_project_task_menu(action, window, cx)
            }
            _ => {}
        }
        let Some(id) = thread else { return };
        if confirm_busy
            && matches!(
                action,
                MenuAction::Hibernate(_)
                    | MenuAction::HibernateOrEmptyInbox(_)
                    | MenuAction::HibernateUntilRestart
                    | MenuAction::PickTime
                    | MenuAction::WakeWhen
            )
        {
            let (inner_id, inner_action) = (id.clone(), action.clone());
            self.confirm_if_busy(&id, false, window, cx, move |this, window, cx| {
                this.run_row_action(inner_id.clone(), inner_action.clone(), window, cx)
            });
            return;
        }
        self.run_row_action(id, action, window, cx);
    }

    fn run_row_action(
        &mut self,
        id: String,
        action: MenuAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            MenuAction::Star(on) => self.star_row(&id, on, cx),
            MenuAction::Archive => self.archive_row_sliding(id, window, cx),
            MenuAction::Unarchive => self.unarchive_row(&id, cx),
            MenuAction::ShouldHaveShown => self.should_have_shown(&id, cx),
            MenuAction::Wake => self.wake_row(&id, cx),
            MenuAction::Hibernate(preset) => {
                self.hibernate_preset(id, preset, false, window, cx);
            }
            MenuAction::HibernateOrEmptyInbox(preset) => {
                self.hibernate_preset(id, preset, true, window, cx);
            }
            MenuAction::HibernateUntilRestart => self.snooze_until_restart(id, window, cx),
            MenuAction::PickTime => self.open_pick_time(id, window, cx),
            MenuAction::WakeWhen => self.open_wake_when(id, window, cx),
            MenuAction::Delete => self.delete_row(id, window, cx),
            // A box over the window, so the thread isn't opened to rename it
            // (header.rs). Clicking the bar's title still edits it in place.
            MenuAction::Rename => self.rename_in_box(id, window, cx),
            MenuAction::TrackAsTask => self.track_thread_as_task(&id, window, cx),
            MenuAction::CopyId => cx.write_to_clipboard(ClipboardItem::new_string(id)),
            // BearDock isn't in this app yet, so a thread opens in the main pane.
            MenuAction::OpenInPanel => self.open_thread_in_panel(id, cx),
            MenuAction::OpenInNewTab => self.open_thread_in_tab(id, cx),
            MenuAction::MoveToMainPanel => self.move_to_main_panel(id, window, cx),
            MenuAction::CopyTranscript => {
                // The menu's thread: in the main panel, or a panel of its own.
                let main = self.pane.clone().filter(|p| p.read(cx).summary.id == id);
                if let Some(pane) = main.or_else(|| self.thread_panel_pane(&id)) {
                    pane.update(cx, |p, cx| p.copy_transcript(cx));
                }
            }
            MenuAction::OpenOnWeb => {
                if let Some(link) = self.thread_web_link(&id) {
                    crate::open_gate::open_web(&link, cx);
                }
            }
            MenuAction::ThreadProject {
                thread,
                add,
                remove,
            } => self.set_thread_projects(thread, add, remove, cx),
            MenuAction::Detach(detached) => self.set_detached(&id, detached, cx),
            MenuAction::MoveTo(runner_id, runner_name) => self.open_move(
                crate::move_sheet::MoveRequest {
                    thread_id: id,
                    runner_id,
                    runner_name,
                },
                window,
                cx,
            ),
            MenuAction::CancelMove => self.cancel_move(id, cx),
            MenuAction::Sort(_)
            | MenuAction::Group(_)
            | MenuAction::Runner(_)
            | MenuAction::DefaultRunner(_)
            | MenuAction::Service(_)
            | MenuAction::DefaultService(_)
            | MenuAction::DraftFolder(_)
            | MenuAction::TypeDraftFolder
            | MenuAction::EditSchedule(_)
            | MenuAction::RunSchedule(_)
            | MenuAction::PauseSchedule(..)
            | MenuAction::DeleteSchedule(_)
            | MenuAction::LivePage(_)
            | MenuAction::Plugin(_)
            | MenuAction::LeftBar(..)
            | MenuAction::EditLeftBar
            | MenuAction::Section(_)
            | MenuAction::Project(_)
            | MenuAction::ProjectTask(_) => {}
        }
        cx.notify();
    }

    /// `ThreadMenu`: the row's right-click menu.
    pub(crate) fn thread_menu_rows(&self, t: &ThreadSummary, cx: &App) -> Vec<MenuRow> {
        // So several threads can be open at once (thread_panels.rs): beside
        // the main panel, or as a tab in its group.
        let mut rows = if self.has_thread_panel(&t.id, cx) {
            vec![MenuRow::item(
                "Move to Main Panel",
                "rectangle.portrait.and.arrow.forward",
                MenuAction::MoveToMainPanel,
            )]
        } else {
            vec![
                MenuRow::item(
                    "Open in New Panel",
                    "rectangle.split.2x1",
                    MenuAction::OpenInPanel,
                ),
                MenuRow::item(
                    "Open in New Tab",
                    "plus.square.on.square",
                    MenuAction::OpenInNewTab,
                ),
            ]
        };
        rows.extend([
            MenuRow::separator(),
            MenuRow::item("Rename", "pencil", MenuAction::Rename),
            if t.is_starred() {
                MenuRow::item("Remove Star", "star.slash", MenuAction::Star(false))
            } else {
                MenuRow::item("Star", "star", MenuAction::Star(true))
            },
        ]);
        rows.extend(self.thread_task_menu_row(t));
        rows.push(MenuRow::submenu(
            "Hibernate",
            "moon.zzz",
            self.snooze_menu_rows(!t.is_remote()),
        ));
        if t.snoozed_until.is_some() {
            rows.push(MenuRow::item("Wake", "sun.max", MenuAction::Wake));
        }
        if t.is_archived() {
            // One the quiet inbox hid (quiet_inbox.rs) can say so as it comes back.
            if t.quietly_archived.is_some() {
                rows.push(MenuRow::item(
                    "Should Have Shown Me",
                    "eye",
                    MenuAction::ShouldHaveShown,
                ));
            }
            rows.push(
                MenuRow::item("Unarchive", "tray.and.arrow.up", MenuAction::Unarchive)
                    .with_shortcut(
                        self.shortcut_display(threadbear_core::shortcuts::ShortcutCommand::Archive),
                    ),
            );
            // Another runner's thread can't be deleted through Convex
            // (runner/src/parity.ts): greyed out, naming where it can be.
            // A virtual runner's thread has no such Mac: the backend deletes it.
            match t.runner_id.as_deref().filter(|_| !self.on_box(t)) {
                Some(runner) => rows.push(
                    MenuRow::item(
                        format!("Delete on {}", self.runner_name_of(runner)),
                        "trash",
                        MenuAction::Delete,
                    )
                    .disabled(),
                ),
                None => rows.push(MenuRow::item("Delete…", "trash", MenuAction::Delete)),
            }
        } else {
            rows.push(
                MenuRow::item("Archive", "archivebox", MenuAction::Archive).with_shortcut(
                    self.shortcut_display(threadbear_core::shortcuts::ShortcutCommand::Archive),
                ),
            );
        }
        // Move Out From Under, or Put Back Under, the thread that started it
        // (nested threads). Dragging it in or out is planned, once Mike has
        // seen a clip of the drag (AGENTS.md).
        if self.nested_threads_on() {
            let find = |id: &str| self.threads.get(id).map(|t| &**t);
            if let Some((title, detach)) = nested::menu_line(t, &find) {
                let symbol = if detach {
                    "arrow.up.forward"
                } else {
                    "arrow.turn.down.right"
                };
                rows.push(MenuRow::item(title, symbol, MenuAction::Detach(detach)));
            }
        }
        // Projects ▸ (`ThreadProjectsMenu`): projects are this Mac's runner's,
        // and another runner's threads aren't in them.
        if self.projects_supported && !t.is_remote() {
            rows.push(self.thread_projects_menu(t));
        }
        // Move to ▸ another runner (`ThreadMoveMenu`);
        // while a move's going, Cancel Move instead.
        let moving = t
            .moving
            .as_ref()
            .filter(|m| !matches!(m["state"].as_str(), Some("cancelled") | Some("failed")));
        if moving.is_some() {
            rows.push(MenuRow::item(
                "Cancel Move",
                "xmark.circle",
                MenuAction::CancelMove,
            ));
        } else if t.cloud_start.is_some() {
            // The runner refuses it: it has to run here first.
            rows.push(
                MenuRow::item("Move to", "arrow.right.square", MenuAction::CopyId)
                    .with_detail("Waiting for Cloud")
                    .disabled(),
            );
        } else {
            let targets = self.move_targets(t.runner_id.as_deref());
            if !targets.is_empty() {
                let children = targets
                    .into_iter()
                    .map(|r| {
                        let title = if r.online {
                            r.name.clone()
                        } else {
                            format!("{}, offline", r.name)
                        };
                        let mut row = MenuRow::item(
                            title,
                            crate::icons::runner_symbol(r.icon.as_deref()),
                            MenuAction::MoveTo(r.id, r.name),
                        );
                        row.enabled = r.online;
                        row
                    })
                    .collect();
                rows.push(MenuRow::submenu("Move to", "arrow.right.square", children));
            }
        }
        // "Copy thread id" comes after a divider, as `.iconContextMenu` adds it.
        rows.push(MenuRow::separator());
        rows.push(MenuRow::item(
            "Copy thread id",
            "number",
            MenuAction::CopyId,
        ));
        rows
    }

    /// `SnoozeMenuItems`/`SnoozeNSMenu`: the presets, then Pick a time and Wake when.
    /// `local`: a thread on this Mac's runner, which can also wake when the
    /// Inbox empties (another runner's can't yet: hibernation.md, "Or if inbox empties").
    fn snooze_menu_rows(&self, local: bool) -> Vec<MenuRow> {
        let now = rows::local_now();
        let mut items: Vec<MenuRow> =
            rows::snooze_presets(&now, self.settings.saved.last_hibernate_at_ms)
                .into_iter()
                .map(|p| {
                    let row =
                        MenuRow::item(p.title.as_ref(), p.symbol(), MenuAction::Hibernate(p.id));
                    if local {
                        row.with_trailing(
                            "tray",
                            rows::OR_EMPTY_INBOX_TIP,
                            MenuAction::HibernateOrEmptyInbox(p.id),
                        )
                    } else {
                        row
                    }
                })
                .collect();
        // Only while a restart is waiting, so a thread holding it up can go
        // away now and come back after (`app.restartPending`).
        if self.client.restart().is_pending() {
            items.push(MenuRow::item(
                rows::SNOOZE_UNTIL_RESTART,
                "arrow.clockwise",
                MenuAction::HibernateUntilRestart,
            ));
        }
        items.push(MenuRow::separator());
        items.push(MenuRow::item(
            rows::SNOOZE_PICK_TITLE,
            "calendar",
            MenuAction::PickTime,
        ));
        items.push(MenuRow::item(
            rows::WAKE_MENU_TITLE,
            "text.bubble",
            MenuAction::WakeWhen,
        ));
        items
    }

    fn sort_menu_rows(&self) -> Vec<MenuRow> {
        // Priority first goes by tasks, so only with the Tasks page on.
        let tasks = self.task_workspace_on();
        std::iter::once(MenuRow::heading("Sort by"))
            .chain(
                InboxOrder::ALL
                    .into_iter()
                    .filter(move |o| *o != InboxOrder::Priority || tasks)
                    .map(|order| {
                        let mut row =
                            MenuRow::item(order.title(), order.symbol(), MenuAction::Sort(order));
                        row.checked = order == self.sidebar.order;
                        row
                    }),
            )
            .collect()
    }

    /// The group button's menu. Machine only once there's more than this
    /// Mac to tell apart.
    fn group_menu_rows(&self) -> Vec<MenuRow> {
        let machines = !self.remote.runners.is_empty();
        std::iter::once(MenuRow::heading("Group by"))
            .chain(
                InboxGroup::ALL
                    .into_iter()
                    .filter(|g| *g != InboxGroup::Machine || machines || self.sidebar.group == *g)
                    .map(|group| {
                        let mut row =
                            MenuRow::item(group.title(), group.symbol(), MenuAction::Group(group));
                        row.checked = group == self.sidebar.group;
                        row
                    }),
            )
            .collect()
    }

    /// The machine chip under a thread's box: the machine it's on, ticked,
    /// then the others to move it to (offline ones greyed), or Cancel Move
    /// while one's going. The same moves as the row's Move to, where Mike's
    /// already looking: he asked for it on 17 Nov after Capy's "Cloud ▸ Move
    /// to a device" under its box, as the ⋯ menu was the only way.
    pub(crate) fn machine_menu_rows(&self, t: &ThreadSummary) -> Vec<MenuRow> {
        let name = self
            .runner_label(t)
            .unwrap_or_else(|| "This Mac".to_owned());
        let symbol = match t.runner_id.as_deref() {
            Some(id) => self.runner_icon_symbol(Some(id)),
            None => self.self_runner_symbol(),
        };
        let mut rows = vec![
            MenuRow::runner(name, symbol, true, false, MenuAction::CopyId).disabled(),
            MenuRow::separator(),
        ];
        if t.moving
            .as_ref()
            .is_some_and(|m| !matches!(m["state"].as_str(), Some("cancelled") | Some("failed")))
        {
            rows.push(MenuRow::item(
                "Cancel Move",
                "xmark.circle",
                MenuAction::CancelMove,
            ));
            return rows;
        }
        for r in self.move_targets(t.runner_id.as_deref()) {
            let title = if r.online {
                format!("Move to {}", r.name)
            } else {
                format!("Move to {}, offline", r.name)
            };
            let mut row = MenuRow::item(
                title,
                crate::icons::runner_symbol(r.icon.as_deref()),
                MenuAction::MoveTo(r.id, r.name),
            );
            row.enabled = r.online;
            rows.push(row);
        }
        rows
    }

    /// Opens the machine chip's menu (`machine_menu_rows`) at `position`.
    pub(crate) fn open_machine_menu(
        &mut self,
        id: String,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(t) = self.threads.get(&id).cloned() else {
            return;
        };
        let menu_rows = self.machine_menu_rows(&t);
        self.open_menu(Some(id), menu_rows, position, false, window, cx);
    }

    /// The machine menu as lines, for scripts: "✓ m5", then each move, "(off)"
    /// after one that can't be picked.
    pub(crate) fn machine_menu_lines(&self, id: &str) -> Vec<String> {
        let Some(t) = self.threads.get(id) else {
            return vec![];
        };
        self.machine_menu_rows(t)
            .into_iter()
            .filter(|r| !r.separator)
            .map(|r| match (r.checked, r.enabled) {
                (true, _) => format!("✓ {}", r.title),
                (false, false) => format!("{} (off)", r.title),
                _ => r.title,
            })
            .collect()
    }

    /// A pick from the machine menu, by its title, as a click on it does.
    pub(crate) fn machine_menu_click(
        &mut self,
        id: &str,
        title: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let Some(t) = self.threads.get(id).cloned() else {
            return Err("no such thread".into());
        };
        let row = self
            .machine_menu_rows(&t)
            .into_iter()
            .find(|r| r.title == title && !r.separator)
            .ok_or_else(|| format!("no item {title}"))?;
        if !row.enabled {
            return Err(format!("{title} can't be picked"));
        }
        match row.action {
            Some(MenuAction::MoveTo(runner_id, runner_name)) => self.open_move(
                crate::move_sheet::MoveRequest {
                    thread_id: id.to_owned(),
                    runner_id,
                    runner_name,
                },
                window,
                cx,
            ),
            Some(MenuAction::CancelMove) => self.cancel_move(id.to_owned(), cx),
            _ => return Err(format!("{title} does nothing")),
        }
        Ok(())
    }
}

/// Gives a menu opened by hand (`PopupMenu::build`, not the kit's
/// `context_menu`) the keyboard, as the kit's own context menus do, so its
/// Escape binding (the kit's `Cancel`) closes it. Without this Escape went
/// nowhere and a row's menu stayed up (the fuzzing run, 18 Nov). Returns the
/// menu's focus and what had the keyboard before (not a menu this one
/// replaces), for `give_back_focus` when it closes.
pub(crate) fn focus_menu(
    view: &Entity<PopupMenu>,
    replacing: Option<&Entity<PopupMenu>>,
    window: &mut Window,
    cx: &mut App,
) -> (FocusHandle, Option<FocusHandle>) {
    let replaced = replacing.map(|m| m.focus_handle(cx));
    let before = window.focused(cx).filter(|f| replaced.as_ref() != Some(f));
    let menu_focus = view.focus_handle(cx);
    window.focus(&menu_focus, cx);
    crate::web_panels::keyboard_to_app(window);
    (menu_focus, before)
}

/// When a menu closes with the keyboard still on it, hands the keyboard back
/// to what had it before; a choice that moved it on (a rename field) keeps it.
pub(crate) fn give_back_focus(
    menu_focus: &FocusHandle,
    before: Option<&FocusHandle>,
    window: &mut Window,
    cx: &mut App,
) {
    if menu_focus.is_focused(window) || menu_focus.contains_focused(window, cx) {
        if let Some(before) = before {
            window.focus(before, cx);
            crate::web_panels::keyboard_to_app(window);
        }
    }
}

impl Threadbear {
    /// Opens `rows` as a popup menu at `position`, for a row or a heading.
    pub(crate) fn open_menu(
        &mut self,
        thread: Option<String>,
        menu_rows: Vec<MenuRow>,
        position: Point<Pixels>,
        confirm_busy: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Any menu opened by hand owns the press that opened it: without this,
        // a right-click bubbles on to the dock panel's own `.context_menu`
        // (Hide Title, Open in New Window, Close), stacking two menus.
        cx.stop_propagation();
        let entity = cx.entity().downgrade();
        let (build_rows, build_thread) = (menu_rows.clone(), thread.clone());
        let view = PopupMenu::build(window, cx, move |menu, window, cx| {
            fill_menu(
                menu,
                &build_rows,
                entity.clone(),
                build_thread.clone(),
                window,
                cx,
            )
        });
        let (menu_focus, before) = focus_menu(
            &view,
            self.sidebar.menu.as_ref().map(|m| &m.view),
            window,
            cx,
        );
        // The menu closes itself on Escape, a click outside or a choice.
        let dismissed = cx.subscribe_in(
            &view,
            window,
            move |this, _, _: &DismissEvent, window, cx| {
                this.sidebar.menu = None;
                give_back_focus(&menu_focus, before.as_ref(), window, cx);
                cx.notify();
            },
        );
        self.sidebar.menu = Some(OpenMenu {
            thread,
            position,
            view,
            rows: menu_rows,
            confirm_busy,
            _dismissed: dismissed,
        });
        cx.notify();
    }

    /// The popup menu open now, for a caller that wants to hear it close
    /// (a Tasks view's unfinished chip goes with its menu).
    pub(crate) fn find_open_menu_view(&self) -> Option<Entity<PopupMenu>> {
        self.sidebar.menu.as_ref().map(|m| m.view.clone())
    }

    pub(crate) fn open_row_menu(
        &mut self,
        id: String,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(t) = self.threads.get(&id).cloned() else {
            return;
        };
        let menu_rows = self.thread_menu_rows(&t, cx);
        self.open_menu(Some(id), menu_rows, position, false, window, cx);
    }

    pub(crate) fn open_hibernate_menu(
        &mut self,
        id: String,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let local = self.threads.get(&id).is_some_and(|t| !t.is_remote());
        let menu_rows = self.snooze_menu_rows(local);
        self.open_menu(Some(id), menu_rows, position, true, window, cx);
    }

    /// "Wake when…": a text box for when, in Mike's own words (`WakeWhenPrompt`).
    pub(crate) fn open_wake_when(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let entity = cx.entity().downgrade();
        // Changing a wait starts from its own words.
        let said = self
            .threads
            .get(&id)
            .and_then(|t| t.person_wait(now_ms()))
            .map(|wait| wait.words_to_edit())
            .unwrap_or_default();
        let field = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder(rows::WAKE_PLACEHOLDER)
                .default_value(said)
        });
        let field_focus = field.clone();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let (entity, field_read, id) = (entity.clone(), field.clone(), id.clone());
            dialog
                .title("Hibernate until")
                .width(px(460.))
                .child(Input::new(&field))
                .button_props(
                    DialogButtonProps::default()
                        .ok_text("Hibernate")
                        .show_cancel(true),
                )
                .on_ok(move |_, window, cx| {
                    let said = field_read.read(cx).value().trim().to_string();
                    let id = id.clone();
                    if !said.is_empty() {
                        entity
                            .update(cx, |this, cx| this.hibernate_when(id, said, window, cx))
                            .ok();
                    }
                    true
                })
        });
        let handle = field_focus.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
        crate::web_panels::keyboard_to_app(window);
    }

    /// "Pick a time…": a calendar and a time, and a word if it's already
    /// gone (`SnoozePicker`).
    pub(crate) fn open_pick_time(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        style::refresh_system_clock();
        use gpui_kit::component::calendar::{Calendar, CalendarState, Matcher};
        use gpui_kit::component::time_field::{
            HourCycle, TimeField, TimeFieldState, TimePrecision,
        };
        use threadbear_core::chrono::{
            Duration as ChronoDuration, Local, NaiveDateTime, TimeZone as _,
        };
        let entity = cx.entity().downgrade();
        let start: NaiveDateTime = (Local::now() + ChronoDuration::hours(3)).naive_local();
        let calendar = cx.new(|cx| {
            let mut state = CalendarState::new(window, cx)
                .disabled_matcher(Matcher::interval(Some(Local::now().date_naive()), None));
            state.set_date(start.date(), window, cx);
            state
        });
        let time = cx.new(|cx| {
            let cycle = if style::uses_24_hour_clock() {
                HourCycle::H23
            } else {
                HourCycle::H12
            };
            let mut state = TimeFieldState::new(window, cx)
                .precision(TimePrecision::Minute)
                .hour_cycle(cycle);
            state.set_time(start.time(), window, cx);
            state
        });
        let already_gone = Rc::new(std::cell::Cell::new(false));
        window.open_alert_dialog(cx, move |dialog, _, cx| {
            let (entity, calendar_read, time_read, id, already_gone_read) = (
                entity.clone(),
                calendar.clone(),
                time.clone(),
                id.clone(),
                already_gone.clone(),
            );
            dialog
                .title("Hibernate until")
                .width(px(360.))
                .child(
                    v_flex()
                        .items_center()
                        .gap(px(10.))
                        .child(
                            div()
                                .id("snooze-day")
                                .tip("Day to wake it")
                                .child(Calendar::new(&calendar)),
                        )
                        .child(
                            div()
                                .id("snooze-time")
                                .w(px(125.))
                                .tip("Time to wake it")
                                .child(TimeField::new(&time)),
                        ),
                )
                .when(already_gone.get(), |dialog| {
                    dialog.description(
                        div()
                            .text_color(style::failed_text(cx))
                            .child("That time has already gone. Pick a later one."),
                    )
                })
                .button_props(
                    DialogButtonProps::default()
                        .ok_text("Hibernate")
                        .show_cancel(true),
                )
                .on_ok(move |_, window, cx| {
                    let when = calendar_read
                        .read(cx)
                        .date()
                        .start()
                        .map(|day| day.and_time(time_read.read(cx).time()));
                    let ms = when
                        .and_then(|w| Local.from_local_datetime(&w).earliest())
                        .map(|d| d.timestamp_millis());
                    let Some(ms) = ms.filter(|ms| *ms > now_ms()) else {
                        // Keep the chosen day and time in place so they can be
                        // corrected, including a time skipped by the local clock.
                        already_gone_read.set(true);
                        window.refresh();
                        return false;
                    };
                    let id = id.clone();
                    entity
                        .update(cx, |this, cx| {
                            this.settings.saved.last_hibernate_at_ms = Some(ms);
                            this.settings.save();
                            this.snooze_row(id, ms, false, window, cx);
                        })
                        .ok();
                    true
                })
        });
    }

    /// The projects' icons, for the tiles: on connect and whenever a
    /// project changes (`projects.updated`).
    pub(crate) fn load_projects(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            if let Ok(v) = call(client, "projects.list", json!({ "archived": true })).await {
                this.update(cx, |this, cx| {
                    this.sidebar.project_icons = project_icons(&v["projects"]);
                    this.projects_supported = true;
                    this.librarian.projects_made = crate::librarian::projects_made(&v["projects"]);
                    // The librarian is part of projects, so it's asked after them.
                    this.load_librarian(cx);
                    this.all_projects = crate::app::project_list(&v["projects"]);
                    this.sidebar.projects = project_briefs(&v["projects"]);
                    this.receive_projects(&v["projects"]);
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    /// The whole list: search and new-thread line, then the sections.
    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 263 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    pub(crate) fn render_sidebar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let mut p = palette(cx);
        p.selected = style::sidebar_selection(cx, self.milestone.active);
        let now = now_ms();
        let clock: Clock = rows::local_now();
        let query = self.search.read(cx).value().trim().to_lowercase();
        let searching = !query.is_empty();
        let mut sections = self.shown_sections(cx, now);
        let drag_active = self.sidebar.section_drag.active_on(DragSurface::Threads);
        let dragged_key = self.sidebar.section_drag.dragged_key(DragSurface::Threads);
        if let Some(preview) = self
            .sidebar
            .section_drag
            .preview_order(DragSurface::Threads)
        {
            let ordered = threadbear_core::section_drag::reorder_sections(
                std::mem::take(Rc::make_mut(&mut sections)),
                &preview,
            );
            *Rc::make_mut(&mut sections) = ordered;
        }
        let nesting = self.shown_nesting(cx, now);
        let tasks: Vec<_> = self.inbox_tasks(cx).into_iter().cloned().collect();
        // A thread whose page is on its way to Archived or Hibernating isn't
        // listed or counted there until it lands (archive_flight.rs). Only
        // then a copy, as most frames have nothing in flight.
        if !self.flight.flying.is_empty() {
            for section in Rc::make_mut(&mut sections) {
                section
                    .rows
                    .retain(|t| !self.flight.holds(section.key, &t.id));
            }
        }
        // Where flights can aim, noted afresh as the list draws.
        crate::archive_flight::sidebar_drawing();
        // When a schedule next messages each thread, for those under
        // Hibernating for it (`app.wakes`).
        let wakes = threadbear_core::inbox::wakes(&self.scheduled.list);
        // Rows glide to their new place as the list changes (row_motion.rs):
        // what's drawn, top to bottom, and what a fold is moving already.
        let motion = self.sidebar.motion.clone();
        let far = self.sidebar.far.clone();
        far.begin(
            self.sidebar_view.as_ref().map(|v| v.entity_id()),
            &self.sidebar.scroll,
        );
        let (mut drawn, mut quiet) = (Vec::<String>::new(), HashSet::<String>::new());
        let mut heading_order: Vec<(&'static str, &'static str, bool)> = Vec::new();
        // The selected row's highlight slides to it from the last one.
        let open_row = self
            .selected
            .as_deref()
            .filter(|_| self.home_page().is_none() && self.projects.open.is_none());
        self.sidebar.selection_sliding = motion.selection(open_row, cx.reduce_motion());
        let mut list = v_flex()
            .px(px(OUTER_INSET))
            .pb(px(32.))
            .child(motion.list_marker())
            .child(motion.selection_marker(p.selected, CORNER))
            .child(far.marker());
        let loaded = self.sidebar.loaded;
        if !loaded {
            list = list.child(render_loading_rows(&p));
        } else if searching && sections.iter().all(|s| s.rows.is_empty()) {
            list = list.child(
                div()
                    .pl(px(LEADING))
                    .pt(px(10.))
                    .text_size(px(style::size::SIDEBAR_PREVIEW))
                    .text_color(p.secondary)
                    .child("No threads match."),
            );
        } else {
            let visible_count = sections
                .iter()
                .filter(|s| !(s.rows.is_empty() && (s.key != "inbox" || searching)))
                .filter(|s| searching || self.section_shows(s.key))
                .count();
            let draggable = !searching && visible_count > 1;
            for section in sections.iter() {
                // Empty sections other than Inbox are left out, and Inbox too
                // while searching (`ThreadSection`).
                if section.rows.is_empty() && (section.key != "inbox" || searching) {
                    continue;
                }
                if !searching && !self.section_shows(section.key) {
                    continue;
                }
                let folded = !searching && (self.folded.contains(section.key) || drag_active);
                heading_order.push((section.key, section.title, folded));
                let total = section.rows.len();
                let tasks = if section.key == "inbox" {
                    tasks.as_slice()
                } else {
                    &[]
                };
                // The Archived section shows the most recent few (`ArchiveRows`).
                let shown = if section.key == "archived" {
                    rows::archive_rows(total, self.sidebar.archive_limit, searching)
                } else {
                    (total, 0)
                };
                let heading_key = format!("heading:{}", section.key);
                let heading = if dragged_key == Some(section.key) {
                    self.render_section_drag_slot(&p)
                } else {
                    self.render_heading(
                        section.key,
                        section.title,
                        total + tasks.len(),
                        folded,
                        searching,
                        draggable,
                        drag_active,
                        &p,
                        cx,
                    )
                    .into_any_element()
                };
                list = list.child(motion.row(&heading_key, heading));
                drawn.push(heading_key);
                // A fold under way draws the rows while they ease shut, and
                // from the moment they start to open.
                let fold = (!searching)
                    .then(|| self.sidebar.folding.get(section.key).copied())
                    .flatten();
                if folded && fold.is_none() {
                    continue;
                }
                let mut body = v_flex().relative().w_full();
                let mut place = |key: String, element: AnyElement, body: Div| {
                    // A section folding or unfolding moves its rows itself.
                    if fold.is_some() {
                        quiet.insert(key.clone());
                    }
                    let glided = motion.row(&key, element);
                    drawn.push(key);
                    body.child(glided)
                };
                for (key, row) in self.render_inbox_tasks(tasks, &p, cx) {
                    body = place(key, row, body);
                }
                let groups = (section.key == "inbox").then(|| self.shown_inbox_groups(cx, now));
                for (i, t) in section.rows.iter().take(shown.0).enumerate() {
                    if let Some(span) = groups
                        .as_ref()
                        .and_then(|g| g.iter().find(|s| s.start == i))
                    {
                        let key = format!("group:{}", self.group_fold_key(span));
                        let heading = self.render_inbox_group_heading(span, &section.rows, &p, cx);
                        body = place(key, heading, body);
                    }
                    if groups.as_ref().is_some_and(|g| self.in_folded_group(g, i)) {
                        continue;
                    }
                    // Under its project's heading, a row leaves that project
                    // out, as the Projects view's rows do.
                    let stripped = groups
                        .as_ref()
                        .filter(|_| self.sidebar.group == InboxGroup::Project)
                        .and_then(|g| g.iter().find(|s| s.contains(i)))
                        .filter(|s| !s.key.is_empty())
                        .map(|s| crate::projects_list::under(t, &s.key));
                    let t = stripped.as_ref().unwrap_or(&**t);
                    let wake = (section.key == "hibernating")
                        .then(|| wakes.get(&t.id))
                        .flatten();
                    let selected = self.selected.as_ref() == Some(&t.id);
                    // Far out of view it's a gap its height (far_rows.rs),
                    // unless it's the open row, which a flight starts from,
                    // or one the pointer or a menu is on.
                    let keep = selected
                        || self.sidebar.hovered.as_deref() == Some(t.id.as_str())
                        || self
                            .sidebar
                            .menu
                            .as_ref()
                            .is_some_and(|m| m.thread.as_deref() == Some(t.id.as_str()));
                    let gap = if keep { None } else { far.far(&t.id) };
                    let row = gap.is_none().then(|| {
                        let nest = match nesting.as_ref().and_then(|n| n.group(&t.id)).cloned() {
                            Some(group) => {
                                let open = self.group_open(&t.id, &group);
                                Nest::Starter {
                                    words: nested::group_words(&group),
                                    tip: nested::toggle_tip(open, &group),
                                    open,
                                    needs_you: group.needs_you > 0,
                                }
                            }
                            None => Nest::None,
                        };
                        let row =
                            self.render_row_with(t, section.key, wake, now, &clock, &p, nest, cx);
                        // The open row closes up as its page flies, lifting the
                        // heading below it, which the flight allows for.
                        if selected {
                            div()
                                .relative()
                                .child(row)
                                .child(crate::archive_flight::mark(
                                    crate::archive_flight::Mark::OpenRow,
                                ))
                                .into_any_element()
                        } else {
                            row
                        }
                    });
                    body = place(t.id.clone(), far.row(&t.id, row, gap.unwrap_or(0.)), body);
                    // Its sub-agents' rows (a few, and rare) are always built.
                    if !matches!(section.key, "hibernating" | "archived") {
                        for (i, sub) in self
                            .render_subagents(t, section.key, now, &p, cx)
                            .into_iter()
                            .enumerate()
                        {
                            body = place(format!("sub:{}:{i}", t.id), sub, body);
                        }
                    }
                    // The threads it started, indented under it while its
                    // group's open (nested threads), as sub-agents are.
                    if let Some(group) = nesting.as_ref().and_then(|n| n.group(&t.id)).cloned() {
                        for (key, el) in self.render_group(t, &group, now, &clock, &p, cx) {
                            body = place(key, el, body);
                        }
                    }
                }
                if section.key == "archived" && shown.1 > 0 {
                    let more = self.render_show_more(shown.1, &p, cx).into_any_element();
                    body = place("more:archived".into(), more, body);
                }
                // Under the empty Inbox heading.
                if section.key == "inbox"
                    && section.rows.is_empty()
                    && tasks.is_empty()
                    && !searching
                {
                    // Confetti pops from here when the last thread leaves (confetti.rs).
                    let note = div()
                        .relative()
                        .child("Nothing in the inbox.")
                        .child(crate::confetti::anchor("inbox-empty"));
                    let empty = div()
                        .pl(px(LEADING))
                        .pt(px(14.))
                        .text_size(px(style::size::SIDEBAR_PREVIEW))
                        .text_color(p.secondary)
                        .child(note)
                        .into_any_element();
                    body = place("note:inbox-empty".into(), empty, body);
                }
                // Its height as drawn, for a fold to run to or from.
                let height = self.sidebar.heights.entry(section.key).or_default().clone();
                let measured = height.clone();
                body = body.child(
                    canvas(
                        move |bounds, _, _| measured.set(f32::from(bounds.size.height)),
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full(),
                );
                list = list.child(match fold {
                    None => body.into_any_element(),
                    Some(fold) => div()
                        .w_full()
                        .overflow_hidden()
                        .child(body)
                        .with_animation(
                            ("section-fold", fold.serial as usize),
                            Animation::new(FOLD_TIME).with_easing(ease_out_quint()),
                            move |el, t| {
                                let open = if fold.opening { t } else { 1. - t };
                                el.h(gpui_kit::px(height.get() * open)).opacity(open)
                            },
                        )
                        .into_any_element(),
                });
            }
        }
        if loaded && !searching && heading_order.is_empty() {
            list = list.child(self.render_no_sections_note(p.secondary));
        }
        // Agent Archive's sessions with the words, after the app's own
        // (archive_search.rs).
        if loaded && searching {
            let own: HashSet<&str> = sections
                .iter()
                .flat_map(|s| s.rows.iter().map(|t| t.id.as_str()))
                .collect();
            for (key, row) in self.render_archive_rows(&own, &p, cx) {
                if key == "heading:archive" {
                    heading_order.push(("archive", "Agent Archive", false));
                }
                list = list.child(motion.row(&key, row));
                drawn.push(key);
            }
        }
        // A fold moves the rows below it as its height eases, so nothing
        // glides while one's under way, nor as it ends and its rows go: the
        // rest are where they'll stay by then. One with no easing (a script's,
        // or the folds coming from elsewhere) puts them there at once, as the
        // Swift app's does. Left to glide, the rows under a folded Inbox slid
        // up from where they'd last been drawn for half a second, and a
        // scripted click on one of them missed it.
        let folding = !self.sidebar.folding.is_empty();
        let was_folding = std::mem::replace(&mut self.sidebar.was_folding, folding);
        let refolded = self.sidebar.was_folded != self.folded;
        if refolded {
            self.sidebar.was_folded = self.folded.clone();
        }
        if folding || was_folding || refolded {
            quiet.extend(drawn.iter().cloned());
        }
        if loaded {
            if self
                .sidebar
                .hovered
                .as_deref()
                .is_some_and(|id| !drawn.iter().any(|k| k == id))
            {
                self.sidebar.hovered = None;
            }
            motion.rows_drawn(drawn, &quiet, cx.reduce_motion());
        }
        let bar_h = f32::from(px(STICKY_BAR_HEIGHT));
        let sticky = if loaded && !drag_active {
            self.sticky_section_for(&heading_order, bar_h)
        } else {
            None
        };
        // Last in the list, so it's laid out after every row (row_motion.rs).
        if self.sidebar.reveal.borrow().is_some() {
            let reveal_motion = motion.clone();
            let reveal_headings = heading_order.clone();
            let active = loaded && !drag_active;
            list = list.child(motion.reveal_marker(
                self.sidebar.reveal.clone(),
                self.sidebar.scroll.clone(),
                move |y| {
                    if !active {
                        return 0.;
                    }
                    sticky_from_motion(&reveal_motion, &reveal_headings, y, bar_h)
                        .map_or(0., |s| (bar_h + s.push_up).max(0.))
                },
                self.sidebar_view.as_ref().map(|v| v.entity_id()),
            ));
        }
        if loaded && !drag_active && !heading_order.is_empty() {
            list = list.child(sticky_sync_marker(
                motion,
                self.sidebar.scroll.clone(),
                heading_order,
                bar_h,
                sticky,
                self.sidebar_view.as_ref().map(|v| v.entity_id()),
            ));
        }
        let new_thread_active = self.selected.is_none();
        let list_error = self.list_error.clone();
        let red = p.failed;
        let sticky_bar = sticky.map(|s| self.render_sticky_header(s, !searching, &p, cx));
        v_flex()
            .relative()
            .size_full()
            .bg(p.side)
            // One line: search and New thread (Mike asked 30 Oct).
            // On a Mac the row sits level with the traffic lights in the
            // window's top strip; with no lights beside it (Windows, Linux)
            // it sat against the window's top edge, so it gets more room
            // there (Mike, on his Windows laptop, 17 Nov).
            .child(
                h_flex()
                    .gap(px(6.))
                    .px(px(OUTER_INSET))
                    .pt(px(SEARCH_TOP))
                    .items_stretch()
                    .child(self.render_search(&p, cx))
                    .child(self.render_new_thread(new_thread_active, &p, cx)),
            )
            // Nothing about the connection here: the banner over the thread
            // says it, as the Swift app's does, and only once it's worth
            // saying (`connection_banner`). The raw error showed here in the
            // middle of a restart (Mike, 12 Nov).
            .when_some(list_error, |s, e| {
                s.child(
                    div()
                        .mx(px(OUTER_INSET))
                        .mt_2()
                        .text_sm()
                        .text_color(red)
                        .child(e),
                )
            })
            .child(
                // The scrolling list with a fading overlay scrollbar, a foot
                // fade, and a pinned section header once an open section's own
                // heading scrolls out of view.
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .overflow_hidden()
                    // A flight with its heading out of sight falls off the list's bottom.
                    .child(crate::archive_flight::mark(
                        crate::archive_flight::Mark::List,
                    ))
                    .child(self.sidebar.section_drag.viewport_marker())
                    .child(
                        div()
                            .id("sidebar-list")
                            .size_full()
                            .overflow_y_scroll()
                            .track_scroll(&self.sidebar.scroll)
                            // A row and a heading take their own.
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                                    this.open_section_menu(None, ev.position, window, cx);
                                }),
                            )
                            .child(list),
                    )
                    .child(
                        div()
                            .absolute()
                            .left_0()
                            .right_0()
                            .bottom_0()
                            .h(px(34.))
                            .bg(linear_gradient(
                                180.,
                                linear_color_stop(p.side.opacity(0.), 0.),
                                linear_color_stop(p.side, 0.88),
                            )),
                    )
                    .children(sticky_bar)
                    .child(
                        div()
                            .id("sidebar-scrollbar")
                            .absolute()
                            .inset_0()
                            .child(div().size_full().vertical_scrollbar(&self.sidebar.scroll)),
                    ),
            )
    }

    /// The open row or heading menu, drawn over the whole window rather than
    /// inside the sidebar panel (the dock clips what a panel draws).
    /// Where the open menu (or a view's calendar, or its icons) is, so a web panel's page (a native view, which
    /// it can't draw over) gets out of its way (web_panels.rs).
    pub(crate) fn open_menu_at(&self) -> Option<Point<Pixels>> {
        self.sidebar
            .menu
            .as_ref()
            .map(|m| m.position)
            .or_else(|| self.day_picker_at())
            .or_else(|| self.icon_picker_at())
    }

    pub(crate) fn render_open_menu(&self) -> Option<AnyElement> {
        crate::tips::menu_up(1, self.sidebar.menu.is_some());
        self.sidebar.menu.as_ref().map(|m| {
            deferred(
                anchored()
                    .position(self.dashed_menu_at().unwrap_or(m.position))
                    .snap_to_window_with_margin(px(8.))
                    .child(div().occlude().child(m.view.clone())),
            )
            .with_priority(1)
            .into_any_element()
        })
    }

    /// Placeholder for the sidebar search box, following `shortcuts.json`.
    pub(crate) fn search_placeholder(&self) -> String {
        use threadbear_core::shortcuts::ShortcutCommand as C;
        match self
            .shortcut_display(C::OpenAnythingAlso)
            .or_else(|| self.shortcut_display(C::OpenAnything))
        {
            Some(key) => format!("Search threads ({key})"),
            None => "Search threads".to_owned(),
        }
    }

    fn render_search(&mut self, p: &Palette, _cx: &mut Context<Self>) -> impl IntoElement {
        use threadbear_core::shortcuts::ShortcutCommand as C;
        // A field, not a row: a lighter fill and a hairline (`SearchField`).
        // The glass and the prompt sit on the same columns as a button row's
        // icon and title, so the Input's own padding is dropped.
        let open_key = self
            .shortcut_display(C::OpenAnything)
            .or_else(|| self.shortcut_display(C::OpenAnythingAlso));
        let tip = match &open_key {
            Some(key) => format!("Search threads ({key})"),
            None => "Search threads".to_owned(),
        };
        h_flex()
            .id("search-field")
            .relative()
            .tip(tip)
            .flex_1()
            .min_w_0()
            // 29 tall as the Swift field is (6 over and under a 14 pt line):
            // the kit's small input, a little shorter, sits in the middle.
            .h(px(29.))
            .pl(px(LEADING - 2.))
            .pr(px(9.))
            .gap(px(8.))
            .items_center()
            .rounded(px(CORNER))
            .bg(p.field_fill)
            .border(px(0.5))
            .border_color(p.separator)
            .child(
                div()
                    .flex_none()
                    .w(px(16.))
                    .flex()
                    .justify_center()
                    .child(icon("magnifyingglass", 12.5, p.faint)),
            )
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(&self.search)
                        .appearance(false)
                        .small()
                        .cleanable(true)
                        .pl(px(0.)),
                ),
            )
            .children(crate::key_hints::hint(
                open_key,
                crate::key_hints::Placement::Below,
            ))
    }

    /// `NewThreadButton`: the compose icon, lit while the new thread's
    /// composer is showing.
    fn render_new_thread(
        &mut self,
        active: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let (hover, selected, fg, secondary) = (p.hover, p.selected, p.fg, p.secondary);
        let color = if active { fg } else { secondary };
        let tip = self.shortcut_tip(
            "Start a new thread",
            threadbear_core::shortcuts::ShortcutCommand::NewThread,
        );
        tipped!(
            div()
                .w(px(32.))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(CORNER))
                .when(active, |s| s.bg(selected))
                .when(!active, |s| s.hover(move |h| h.bg(hover).text_color(fg))),
            "new-thread",
            tip
        )
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(|this, _, _, cx| this.new_thread(cx)),
        )
        .child(icon(
            "square.and.pencil",
            style::size::SIDEBAR_BUTTON,
            color,
        ))
        // Its key over the end of the search while ⌘ is held, as the
        // sidebar's edge is just right of it (key_hints.rs).
        .relative()
        .children(crate::key_hints::hint(
            self.shortcut_display(threadbear_core::shortcuts::ShortcutCommand::NewThread),
            crate::key_hints::Placement::Before,
        ))
    }

    /// `app.newThread()`: leaves the open thread for a fresh start, the
    /// cursor in the new box.
    pub(crate) fn new_thread(&mut self, cx: &mut Context<Self>) {
        crate::popup_host::close(cx);
        self.leave_pane(cx);
        self.archive.open = None;
        self.selected = None;
        self.shows_home = false;
        self.projects.open = None;
        self.note_navigation();
        self.new_thread.picks.project = None;
        self.new_thread.focus_pending = true;
        // How Cloud is, for Runs on.
        self.load_cloud(cx);
        // Its CLI starts now, while the message is written (warm start).
        self.warm_new_thread(cx);
        cx.notify();
    }

    /// Folds or unfolds a sidebar section. Folding Archived also resets its
    /// page limit back to `ARCHIVE_FIRST` once closed so reopening it starts
    /// compact again without popping rows out mid-animation.
    pub(crate) fn set_section_folded(
        &mut self,
        key: &'static str,
        folded: bool,
        animate: bool,
        cx: &mut Context<Self>,
    ) {
        // One that's hidden and only back for now goes again.
        if folded && self.sidebar.peeked.remove(key) {
            self.folded.insert(key);
            self.sidebar.archive_limit = rows::ARCHIVE_FIRST;
            self.sidebar_settings_changed(cx);
            cx.notify();
            return;
        }
        let ease = animate && !cx.reduce_motion();
        if folded {
            self.folded.insert(key);
            if key == "archived" && !ease {
                self.sidebar.archive_limit = rows::ARCHIVE_FIRST;
            }
        } else {
            let was_folded = self.folded.remove(key);
            if key == "archived" && was_folded {
                self.sidebar.archive_limit = rows::ARCHIVE_FIRST;
            }
        }
        if ease {
            self.start_fold(key, !folded, cx);
        } else {
            self.sidebar.folding.remove(key);
        }
        self.sidebar_settings_changed(cx);
    }

    /// Jumps the Threads sidebar list back to the top.
    pub(crate) fn scroll_sidebar_to_top(&mut self, cx: &mut Context<Self>) {
        let offset = self.sidebar.scroll.offset();
        self.sidebar
            .scroll
            .set_offset(point(offset.x, gpui_kit::px(0.)));
        self.notify_threads_panel(cx);
    }

    /// Which open section header should pin to the top of the sidebar right now.
    fn sticky_section_for(
        &self,
        headings: &[(&'static str, &'static str, bool)],
        bar_height: f32,
    ) -> Option<rows::StickySection> {
        let scroll_y = (-f32::from(self.sidebar.scroll.offset().y)).max(0.);
        sticky_from_motion(&self.sidebar.motion, headings, scroll_y, bar_height)
    }

    /// Pinned header bar for the scrolled-past open section: clicking its title
    /// folds the section and returns to the top; `↑` jumps straight to the top.
    fn render_sticky_header(
        &mut self,
        sticky: rows::StickySection,
        foldable: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let symbol = section_symbol(sticky.key);
        let title = SharedString::from(sticky.title);
        let key = sticky.key;
        let (fg, secondary, faint) = (p.fg, p.secondary, p.faint);
        let inbox_count = (key == "inbox")
            .then(|| render_inbox_count(self.inbox_count(cx), p, cx.reduce_motion()));
        let leading = if foldable {
            let group = SharedString::from("sidebar-sticky-fold-group");
            tipped!(
                h_flex()
                    .group(group.clone())
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .items_center()
                    .gap(px(6.))
                    .pl(px(OUTER_INSET + LEADING))
                    .pr(px(4.))
                    .cursor_pointer(),
                "sidebar-sticky-fold",
                format!("Fold {} and return to top", sticky.title)
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.set_section_folded(key, true, true, cx);
                this.scroll_sidebar_to_top(cx);
                cx.notify();
            }))
            .child(icon(symbol, 11., secondary).flex_none())
            .child(
                style::group_hover_text(
                    div()
                        .id("sidebar-sticky-title")
                        .flex_none()
                        .text_size(px(style::size::SIDEBAR_HEADING))
                        .line_height(px(16.))
                        .font_semibold()
                        .text_color(fg),
                    group,
                    fg,
                )
                .child(title),
            )
            .children(inbox_count)
            .child(icon("chevron.down", 9., faint).flex_none())
            .into_any_element()
        } else {
            h_flex()
                .flex_1()
                .min_w_0()
                .h_full()
                .items_center()
                .gap(px(6.))
                .pl(px(OUTER_INSET + LEADING))
                .pr(px(4.))
                .child(icon(symbol, 11., secondary).flex_none())
                .child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::SIDEBAR_HEADING))
                        .line_height(px(16.))
                        .font_semibold()
                        .text_color(fg)
                        .child(title),
                )
                .children(inbox_count)
                .into_any_element()
        };
        let top_btn = icon_button(
            "sidebar-sticky-top",
            icon("arrow.up", 11., secondary),
            "Scroll to top",
            p,
            cx.listener(|this, _: &ClickEvent, _, cx| {
                this.scroll_sidebar_to_top(cx);
            }),
        );
        let pr = f32::from(px(OUTER_INSET + TRAILING)).max(18.);
        h_flex()
            .id("sidebar-sticky-header")
            .occlude()
            .absolute()
            .left_0()
            .right_0()
            .top(gpui_kit::px(sticky.push_up))
            .h(px(STICKY_BAR_HEIGHT))
            .pr(gpui_kit::px(pr))
            .items_center()
            .bg(p.side)
            .border_b_1()
            .border_color(p.hairline)
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_section_menu(Some(key), ev.position, window, cx);
                }),
            )
            .on_scroll(cx.listener(|this, ev: &ScrollEvent, window, cx| {
                // Keep vertical wheel/trackpad scrolling working over the bar
                // while occluding clicks, hovers and horizontal row swipes.
                let delta = ev.delta.pixel_delta(window.line_height());
                let (dx, dy) = (f32::from(delta.x), f32::from(delta.y));
                if dy != 0. && dy.abs() >= dx.abs() {
                    let offset = this.sidebar.scroll.offset();
                    let max_y = f32::from(this.sidebar.scroll.max_offset().y).max(0.);
                    let next_y = (f32::from(offset.y) + dy).clamp(-max_y, 0.);
                    if (next_y - f32::from(offset.y)).abs() > 0.01 {
                        this.sidebar
                            .scroll
                            .set_offset(point(offset.x, gpui_kit::px(next_y)));
                        this.notify_threads_panel(cx);
                    }
                }
                cx.stop_propagation();
            }))
            .child(leading)
            .child(top_btn)
            .into_any_element()
    }

    /// An inbox heading: its symbol, folding the section, dragging to reorder,
    /// and the Inbox's sort button at its end.
    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    fn render_heading(
        &mut self,
        key: &'static str,
        title: &'static str,
        count: usize,
        folded: bool,
        searching: bool,
        draggable: bool,
        drag_active: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let symbol = section_symbol(key);
        let trailing = (key == "inbox" && !drag_active).then(|| {
            h_flex()
                .flex_none()
                .items_start()
                .gap(px(6.))
                .child(self.render_group_button(p, cx))
                .child(self.render_sort_button(p, cx))
                .into_any_element()
        });
        let drag = draggable.then_some(HeadingDrag {
            surface: DragSurface::Threads,
            key,
            title,
            symbol,
            count,
        });
        let heading = self.section_heading_inner(
            key,
            title,
            symbol,
            count,
            folded,
            !searching,
            trailing,
            drag,
            p,
            move |this, cx| {
                let will_fold = !this.folded.contains(key);
                this.set_section_folded(key, will_fold, true, cx);
            },
            cx,
        );
        div()
            .w_full()
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_section_menu(Some(key), ev.position, window, cx);
                }),
            )
            .child(heading)
    }

    /// Starts a heading's fold, and ends it once it's run, so a closed
    /// section stops drawing its rows (a click mid-fold starts another).
    pub(crate) fn start_fold(&mut self, key: &'static str, opening: bool, cx: &mut Context<Self>) {
        self.sidebar.fold_serial += 1;
        let serial = self.sidebar.fold_serial;
        self.sidebar.folding.insert(key, Fold { opening, serial });
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(FOLD_TIME + std::time::Duration::from_millis(30))
                .await;
            this.update(cx, |this, cx| {
                if this
                    .sidebar
                    .folding
                    .get(key)
                    .is_some_and(|f| f.serial == serial)
                {
                    this.sidebar.folding.remove(key);
                    if key == "archived" && !opening && this.folded.contains("archived") {
                        this.sidebar.archive_limit = rows::ARCHIVE_FIRST;
                    }
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// `SectionHeading`: a quiet divider with room above each group, folding
    /// its rows away when clicked (unless `foldable` is false, as while
    /// searching). Folded, it says how many. The Scheduled list's headings
    /// are these too (scheduled.rs).
    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    pub(crate) fn section_heading(
        &mut self,
        key: &str,
        title: &str,
        symbol: &'static str,
        count: usize,
        folded: bool,
        foldable: bool,
        trailing: Option<AnyElement>,
        p: &Palette,
        on_toggle: impl Fn(&mut Threadbear, &mut Context<Threadbear>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.section_heading_inner(
            key, title, symbol, count, folded, foldable, trailing, None, p, on_toggle, cx,
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "matches section_heading plus optional drag info for a sidebar whose sections reorder"
    )]
    pub(crate) fn section_heading_inner(
        &mut self,
        key: &str,
        title: &str,
        symbol: &'static str,
        count: usize,
        folded: bool,
        foldable: bool,
        trailing: Option<AnyElement>,
        drag: Option<HeadingDrag>,
        p: &Palette,
        on_toggle: impl Fn(&mut Threadbear, &mut Context<Threadbear>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let group = SharedString::from(format!("heading-{key}"));
        let (fg, secondary, faint, hairline) = (p.fg, p.secondary, p.faint, p.hairline);
        let chevron_group = group.clone();
        let hover_group = group.clone();
        let title = SharedString::from(title.to_owned());
        // Inbox keeps its count beside the title. Other sections show it
        // at the far end of the divider only while folded.
        let count_line = style::natural_line(style::size::SIDEBAR_META);
        let count_el = (key != "inbox" && folded && count > 0).then(|| {
            crate::row_motion::rolling(
                &format!("heading-{key}"),
                count,
                count_line,
                cx.reduce_motion(),
                |n| div().child(n.to_string()).into_any_element(),
            )
        });
        let label = h_flex()
            .group(group)
            .flex_1()
            .min_w_0()
            .gap(px(6.))
            .pl(px(LEADING))
            .pt(px(18.))
            .pb(px(6.))
            .items_center()
            .child(match key {
                // Where an archived or hibernated thread's page lands, bouncing
                // as it does (archive_flight.rs).
                "archived" | "hibernating" => {
                    let kind = if key == "archived" {
                        crate::archive_flight::Mark::ArchiveBox
                    } else {
                        crate::archive_flight::Mark::HibernateBox
                    };
                    div()
                        .relative()
                        .flex_none()
                        .child(self.flight.landing_icon(
                            key,
                            icon(symbol, 11., secondary),
                            secondary,
                            fg,
                            cx.reduce_motion(),
                        ))
                        .child(crate::archive_flight::mark(kind))
                        .into_any_element()
                }
                _ => icon(symbol, 11., secondary).flex_none().into_any_element(),
            })
            // Brighter under the pointer, as `SectionHeading`'s title is.
            .child(
                style::group_hover_text(
                    div()
                        .id(SharedString::from(format!("heading-title-{key}")))
                        .flex_none()
                        .text_size(px(style::size::SIDEBAR_HEADING))
                        .line_height(px(16.))
                        .font_semibold()
                        .text_color(secondary),
                    hover_group,
                    fg,
                )
                .child(title.clone()),
            )
            .when(key == "inbox", |s| {
                s.child(render_inbox_count(count, p, cx.reduce_motion()))
            })
            .child(div().flex_1().min_w_0().h(px(1.)).mx(px(4.)).bg(hairline))
            .when_some(count_el, |s, n| {
                s.child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::SIDEBAR_META))
                        .text_color(faint)
                        .child(n),
                )
            })
            .when(foldable, |s| {
                s.child(
                    div()
                        .flex_none()
                        .when(!folded, |d| d.invisible())
                        .group_hover(chevron_group, |d| d.visible())
                        .child(icon(
                            if folded {
                                "chevron.right"
                            } else {
                                "chevron.down"
                            },
                            9.,
                            faint,
                        )),
                )
            });
        let drag_marker = drag.map(|d| {
            self.sidebar
                .section_drag
                .heading_marker(d.key)
                .into_any_element()
        });
        h_flex()
            .relative()
            .pr(px(TRAILING))
            .items_center()
            .children(drag_marker)
            .child(if !foldable {
                label.into_any_element()
            } else {
                // The padding is inside the fold button, so the whole band
                // above the rows folds.
                let section_key = match key {
                    "hibernating" => self.shortcut_display(
                        threadbear_core::shortcuts::ShortcutCommand::ShowHibernating,
                    ),
                    "archived" => self.shortcut_display(
                        threadbear_core::shortcuts::ShortcutCommand::ShowArchived,
                    ),
                    _ => None,
                };
                let base_tip = if folded {
                    format!("Show {title}")
                } else {
                    format!("Hide {title}")
                };
                let tip = match &section_key {
                    Some(k) => format!("{base_tip} ({k})"),
                    None => base_tip,
                };
                tipped!(
                    div().relative().flex_1().min_w_0(),
                    SharedString::from(format!("fold-{key}")),
                    tip
                )
                .when_some(drag, |btn, drag| {
                    btn.cursor_grab().on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, e: &MouseDownEvent, _, cx| {
                            this.section_heading_pressed(drag, e.position, cx);
                        }),
                    )
                })
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if this.sidebar.section_drag.take_suppressed_click() {
                        return;
                    }
                    on_toggle(this, cx);
                    cx.notify();
                }))
                .child(label)
                .children(crate::key_hints::hint(
                    section_key,
                    crate::key_hints::Placement::InsideRight,
                ))
                .into_any_element()
            })
            .children(trailing)
            .into_any_element()
    }

    /// `InboxOrderMenu`: the sort button at the end of the Inbox heading.
    fn render_sort_button(&mut self, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        // Priority first with the Tasks page off sorts as Needs you first.
        let order = match self.sidebar.order {
            InboxOrder::Priority if !self.task_workspace_on() => InboxOrder::NeedsYou,
            order => order,
        };
        self.render_inbox_menu_button(
            "sort-inbox",
            "arrow.up.arrow.down",
            format!("Sort: {}", order.title()),
            order != InboxOrder::NeedsYou,
            self.sidebar.sort_button.clone(),
            |this| this.sort_menu_rows(),
            p,
            cx,
        )
    }

    /// The group button, left of the sort button: what the Inbox's rows are
    /// gathered under.
    fn render_group_button(&mut self, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        let group = self.sidebar.group;
        let tip = match group {
            InboxGroup::None => "Group".to_owned(),
            g => format!("Group by {}", g.title().to_lowercase()),
        };
        self.render_inbox_menu_button(
            "group-inbox",
            "rectangle.3.group",
            tip,
            group != InboxGroup::None,
            self.sidebar.group_button.clone(),
            |this| this.group_menu_rows(),
            p,
            cx,
        )
    }

    /// A small icon at the end of the Inbox heading that opens a menu hung
    /// from it, faint at its default and brighter when it's changed.
    #[expect(
        clippy::too_many_arguments,
        reason = "the sort and group buttons differ in every one of these"
    )]
    pub(crate) fn render_inbox_menu_button(
        &self,
        id: &'static str,
        symbol: &'static str,
        tip: String,
        changed: bool,
        placed: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>,
        rows: fn(&Self) -> Vec<MenuRow>,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let color = if changed { p.secondary } else { p.faint };
        let fg = p.fg;
        let anchor = placed.clone();
        // A hover brightens the icon and draws no square behind it, as
        // `InboxOrderMenu`'s `hovering` does.
        tipped!(
            div()
                .flex_none()
                .mt(px(12.))
                .size(px(16.))
                .flex()
                .items_center()
                .justify_center()
                .text_color(color)
                .hover(move |s| s.text_color(fg)),
            id,
            tip
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            let menu_rows = rows(this);
            // As the Swift app's pull-down (a SwiftUI Menu) hung: its
            // edge a point left of the button's and 9 below it, measured
            // off macOS 26's screen (menu-shot.ts, gone with the Swift app).
            let button = anchor.get();
            let at = point(button.left() - px(1.), button.bottom() + px(9.));
            this.open_menu(None, menu_rows, at, false, window, cx);
        }))
        .child(
            canvas(move |bounds, _, _| placed.set(bounds), |_, _, _, _| {})
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
        )
        // In the button's colour, so the hover above brightens it.
        .child(icons::symbol(symbol).with_size(px(10.)))
        .into_any_element()
    }

    /// What a group's fold is saved under: the grouping and its key.
    pub(crate) fn group_fold_key(&self, span: &GroupSpan) -> String {
        format!("{}:{}", self.sidebar.group.name(), span.key)
    }

    /// Opens or folds an Inbox group, or with `all` every group the way
    /// this one goes.
    fn toggle_inbox_group(&mut self, fold_key: &str, all: bool, cx: &mut Context<Self>) {
        let open = !self.sidebar.open_groups.contains(fold_key);
        let keys: Vec<String> = if all {
            self.shown_inbox_groups(cx, now_ms())
                .iter()
                .map(|s| self.group_fold_key(s))
                .collect()
        } else {
            vec![fold_key.to_owned()]
        };
        for key in keys {
            if open {
                self.sidebar.open_groups.insert(key);
            } else {
                self.sidebar.open_groups.remove(&key);
            }
        }
        self.sidebar_settings_changed(cx);
        cx.notify();
    }

    /// Whether the Inbox row at `index` is in a group folded away.
    fn in_folded_group(&self, groups: &[GroupSpan], index: usize) -> bool {
        groups
            .iter()
            .find(|s| s.contains(index))
            .is_some_and(|s| !self.sidebar.open_groups.contains(&self.group_fold_key(s)))
    }

    /// A group's heading inside the Inbox: a chevron, its project's icon (or
    /// a folder or the machine's), its name, and folded, how many threads
    /// it holds and a blue dot if any of them needs Mike.
    fn render_inbox_group_heading(
        &mut self,
        span: &GroupSpan,
        rows: &[std::sync::Arc<ThreadSummary>],
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fold_key = self.group_fold_key(span);
        let folded = !self.sidebar.open_groups.contains(&fold_key);
        let size = 16.;
        let icon_el = match self.sidebar.group {
            InboxGroup::Project if !span.key.is_empty() => {
                crate::projects::project_icon(self.project(&span.key), &span.title, size, cx)
            }
            InboxGroup::Machine => icon(
                if span.key == "self" {
                    self.self_runner_symbol()
                } else {
                    self.runner_icon_symbol(Some(&span.key))
                },
                12.,
                p.secondary,
            )
            .into_any_element(),
            _ => icon("folder", 12., p.secondary).into_any_element(),
        };
        let needs_you = folded
            && rows
                .iter()
                .skip(span.start)
                .take(span.len)
                .any(|t| t.wants_you());
        let name = match self.sidebar.group {
            InboxGroup::Folder if !span.key.is_empty() => span.key.clone(),
            _ => span.title.clone(),
        };
        let tip = format!(
            "{} {name}. Shift-click for every group",
            if folded { "Show" } else { "Fold" }
        );
        let (fg, secondary, faint) = (p.fg, p.secondary, p.faint);
        let dot = style::needs_you(cx);
        tipped!(
            h_flex()
                .gap(px(7.))
                .pl(px(LEADING - 14.))
                .pr(px(TRAILING))
                .pt(px(8.))
                .pb(px(4.))
                .items_center()
                .text_color(secondary)
                .hover(move |s| s.text_color(fg)),
            ElementId::Name(format!("inbox-group-{fold_key}").into()),
            tip
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, _, cx| {
            // Shift, ⌘ or ⌥ opens or folds every group the same way.
            let mods = ev.modifiers();
            let all = mods.shift || mods.alt || mods.secondary(cx);
            this.toggle_inbox_group(&fold_key, all, cx);
        }))
        .child(
            div()
                .w(px(14.))
                .flex_none()
                .flex()
                .justify_center()
                .child(icon(
                    if folded {
                        "chevron.right"
                    } else {
                        "chevron.down"
                    },
                    12.,
                    faint,
                )),
        )
        .child(
            div()
                .relative()
                .flex_none()
                .size(px(size))
                .flex()
                .items_center()
                .justify_center()
                .child(icon_el)
                .when(needs_you, |s| {
                    s.child(
                        div()
                            .absolute()
                            .top(px(-2.))
                            .right(px(-2.))
                            .size(px(6.))
                            .rounded_full()
                            .bg(dot),
                    )
                }),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .truncate()
                .text_size(px(style::size::SIDEBAR_META + 1.))
                .font_semibold()
                .child(span.title.clone()),
        )
        .child(
            div()
                .flex_none()
                .text_size(px(style::size::SIDEBAR_META))
                .text_color(faint)
                .child(span.len.to_string()),
        )
        .into_any_element()
    }

    fn render_show_more(
        &mut self,
        more: usize,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let step = more.min(rows::ARCHIVE_STEP);
        let tip = format!(
            "{more} older archived {} not shown",
            if more == 1 { "thread" } else { "threads" }
        );
        let (hover, secondary, fg) = (p.hover, p.secondary, p.fg);
        tipped!(
            h_flex()
                .gap(px(8.))
                .pl(px(LEADING - 2.))
                .pr(px(TRAILING))
                .py(px(7.))
                .rounded(px(CORNER))
                .hover(move |s| s.bg(hover)),
            "archive-show-more",
            tip
        )
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
            this.sidebar.archive_limit += rows::ARCHIVE_STEP;
            cx.notify();
        }))
        .child(
            div()
                .w(px(16.))
                .child(icon("ellipsis", style::size::SIDEBAR_BUTTON, secondary)),
        )
        .child(
            div()
                .text_size(px(style::size::SIDEBAR_BUTTON))
                .text_color(fg)
                .child(format!("Show {step} more")),
        )
    }

    /// `ThreadRowView`: tile, title, place line, status or hover buttons.
    /// `nest`: as the head of a group of nested threads, or one of them.
    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 349 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    pub(crate) fn render_row_with(
        &mut self,
        t: &ThreadSummary,
        section: &'static str,
        wake: Option<&threadbear_core::inbox::Wake>,
        now: i64,
        clock: &Clock,
        p: &Palette,
        nest: Nest,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mode = RowMode::of(section, t, now);
        // The Hibernating and Archived rows read plainly; only live ones say
        // what they're doing (`ThreadRowView.body`).
        let mut look = if mode == RowMode::Inbox {
            RowLook::of(t, Some(section))
        } else {
            RowLook::PLAIN
        };
        // A folded group's head carries its threads' needs-you dot; open,
        // each thread carries its own (one mark, one meaning).
        if let Nest::Starter {
            open: false,
            needs_you: true,
            ..
        } = &nest
        {
            look.unread = true;
            look.done = false;
        }
        let nested_row = matches!(nest, Nest::Child { .. });
        let trailing = self.row_trailing(t, &look, mode, clock, wake);
        let job = rows::job_mark(t, &look);
        let id = t.id.clone();
        // Not while a page is in the thread's place: it isn't what's showing.
        let selected = self.selected.as_deref() == Some(id.as_str())
            && self.home_page().is_none()
            && self.projects.open.is_none();
        // A script's hover wins over the real pointer, which on a shared
        // desktop can be resting on another row (`ThreadRowView.pointerOver`).
        let hovered_row = self
            .sidebar
            .hover_override
            .as_deref()
            .or(self.sidebar.hovered.as_deref());
        // Not while the row's being swiped: they'd ride along with it.
        let show_buttons = (hovered_row == Some(id.as_str())
            || self
                .sidebar
                .menu
                .as_ref()
                .is_some_and(|m| m.thread.as_deref() == Some(id.as_str())))
            && !self.sidebar.gestures.is_moving(&id);
        // What a swipe left does to it, if anything (row_swipe.rs).
        let swipe_action = crate::row_swipe::SwipeAction::of(mode);
        let title = if t.title.is_empty() {
            "Untitled".to_string()
        } else {
            t.title.clone()
        };
        let place = t
            .runner_id
            .as_deref()
            .map(|id| format!("{}, in ", self.runner_place_of(id)))
            .unwrap_or_default();
        let tip = format!("{title}\n{place}{}", abbreviate_home(&t.cwd));
        let (bg_hover, bg_sel, fg, secondary) = (p.hover, p.selected, p.fg, p.secondary);

        let hover_id = id.clone();
        let menu_id = id.clone();
        let select_id = id.clone();

        // The tile with the unread dot or tick in the gutter to its left.
        let behind = if selected {
            p.tile_ring.blend(p.selected)
        } else if show_buttons {
            p.tile_ring.blend(p.hover)
        } else {
            p.tile_ring
        };
        let project_icon = t
            .projects
            .as_ref()
            .and_then(|ps| ps.first())
            .and_then(|first| self.sidebar.project_icons.get(&first.id));
        // Another runner's thread with no project shows its machine's icon
        // where the folder would be (`ProjectTiles.runnerIcon`) and its name
        // in the tile's tooltip, faded when that machine's offline
        // (`ThreadRowView.body`).
        let runner_tile = t
            .runner_id
            .as_deref()
            .filter(|_| t.projects.as_ref().is_none_or(|ps| ps.is_empty()))
            .map(|id| (self.runner_icon_symbol(Some(id)), self.runner_place_of(id)));
        let tile = render_tile(
            t,
            &look,
            behind,
            project_icon,
            runner_tile,
            if nested_row { NEST_TILE } else { TILE },
            p,
        );
        let offline = t
            .runner_id
            .as_deref()
            .is_some_and(|id| self.remote.runners.iter().any(|r| r.id == id && !r.online));

        // A nested thread's row says where it's up to, not who started it:
        // the row it hangs from says that.
        let child = match &nest {
            Nest::Child { line, question } => Some((line.clone(), *question)),
            _ => None,
        };
        let byline = if child.is_some() {
            None
        } else {
            rows::byline(t)
        };
        // Whom a hibernating thread waits for, or whose message just woke it,
        // where its place would be (person_wait.rs).
        let about = (child.is_none() && !t.is_archived())
            .then(|| t.person_line(&rows::local_now()))
            .flatten();
        let byline = byline.filter(|_| about.is_none());
        let place = about
            .as_ref()
            .map_or_else(|| t.place(), |(line, _)| line.clone());
        let runner_label = self.runner_label(t);
        let place_tip_text = if let Some((_, tip)) = &about {
            format!("{tip}\n{}", rows::place_tip(t))
        } else if let Some(byline) = &byline {
            byline.tip.clone()
        } else {
            rows::place_tip(t)
        };
        let place_id: ElementId = ElementId::Name(format!("place-{id}").into());
        // The hover buttons' room: 24 a button, as the Swift row keeps
        // beside its title, which takes in the 2 between them and leaves a
        // little gap before the first.
        let actions_room = mode.actions().len() as f32 * 24.;

        let title_el = div()
            .flex_1()
            .min_w_0()
            .truncate()
            .text_size(px(style::size::SIDEBAR_TITLE))
            .line_height(px(17.))
            .text_color(fg)
            .when(look.emphasised, |s| s.font_semibold())
            // Fades over to a new name, as the agent names a new thread (open_motion.rs).
            .child(crate::open_motion::title(
                &t.id,
                &format!("row-{section}"),
                title.into(),
                cx.reduce_motion(),
            ));

        let question_colour = style::needs_you_text(cx);
        // The head of a group: its count after the place, which opens or
        // folds the group ("Threadbear GPUI port · 1 needs you").
        let group_toggle = match &nest {
            Nest::Starter {
                words,
                tip,
                open,
                needs_you,
            } => {
                // The words in full in the tooltip too, as a narrow list cuts them short.
                let (starter, tip, open, needs_you) =
                    (id.clone(), format!("{tip} ({words})"), *open, *needs_you);
                let hover_fg = p.fg;
                Some(
                    // Never cut short: the count is the point of the line and
                    // the group's toggle, so the place gives way first, down
                    // to nothing.
                    tipped!(
                        h_flex()
                            .flex_none()
                            .items_baseline()
                            .gap(px(3.))
                            .ml(px(-2.))
                            .text_color(secondary)
                            .hover(move |s| s.text_color(hover_fg)),
                        ElementId::Name(format!("group-{id}").into()),
                        tip
                    )
                    .child(
                        div()
                            .flex_none()
                            .whitespace_nowrap()
                            .text_size(px(style::size::SIDEBAR_META + 1.))
                            .line_height(px(15.))
                            .child(format!("\u{b7} {words}")),
                    )
                    .child(div().flex_none().child(icon(
                        if open {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        },
                        8.,
                        secondary,
                    )))
                    // Not the row's own press, which opens the thread.
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.toggle_group(&starter, open, needs_you, cx)
                        },
                    )),
                )
            }
            _ => None,
        };
        // The thread's most pressing open task, as a pill before the place
        // (inbox_priority.rs): not on a nested thread's line or an
        // archived row.
        let task_pill = (child.is_none() && !t.is_archived())
            .then(|| self.render_row_task_pill(&t.id, cx))
            .flatten();
        let second_line = h_flex()
            .items_baseline()
            .gap(px(6.))
            .children(task_pill)
            .child(match child {
                // A nested thread: its question in orange while it waits on
                // Mike, else where it's up to.
                Some((line, question)) => div()
                    .id(place_id)
                    .min_w_0()
                    .truncate()
                    .text_size(px(style::size::SIDEBAR_META + 1.))
                    .line_height(px(15.))
                    .text_color(if question { question_colour } else { secondary })
                    .tip(line.clone())
                    .child(line)
                    .into_any_element(),
                None => h_flex()
                    .id(place_id)
                    .min_w_0()
                    .items_baseline()
                    .gap(px(4.))
                    .text_color(secondary)
                    .tip(place_tip_text)
                    .when_some(byline.as_ref(), |s, b| {
                        s.child(
                            icons::try_symbol(&b.symbol)
                                .unwrap_or_else(|| icons::symbol("wrench.and.screwdriver"))
                                .with_size(px(style::size::SIDEBAR_META))
                                .text_color(secondary)
                                .flex_none(),
                        )
                    })
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::SIDEBAR_META + 1.))
                            .line_height(px(15.))
                            .child(place),
                    )
                    .into_any_element(),
            })
            .children(group_toggle)
            // Its own text after the place, kept whole while a long project
            // name is cut short, and capped, as a runner's name can be any
            // length (`CappedWidth(limit: 100)` in ThreadRowView).
            .when_some(runner_label, |s, runner| {
                let tip = format!("On {runner}");
                s.child(
                    div()
                        .id(ElementId::Name(format!("runner-{id}").into()))
                        .flex_none()
                        .max_w(px(100.))
                        .truncate()
                        .ml(px(-2.))
                        .text_size(px(style::size::SIDEBAR_META + 1.))
                        .line_height(px(15.))
                        .text_color(secondary)
                        .tip(tip)
                        // A middle dot, as the app's other separators: Allo's bullet is
                        // much bigger than the system font's (18 Nov).
                        .child(format!("\u{b7} {runner}")),
                )
            })
            // With the hover buttons up, room for them here as on the title's
            // line: they're centred on the row, over both lines, so a long
            // project line ran on under them (Mike, 12 Nov). It's cut short
            // before them instead.
            .child(
                div()
                    .flex_1()
                    .min_w(px(if show_buttons { actions_room } else { 6. })),
            )
            // While a job it left runs on (rows::job_mark), the grey arc a
            // Running row turns beside "1 job", smaller and in the time's grey;
            // its tip says which job. Not the transcript's paw: on this line
            // a paw already means another thread started it.
            .when_some(job.filter(|_| !show_buttons), |s, tip| {
                s.child(
                    div()
                        .id(ElementId::Name(format!("job-{id}").into()))
                        .flex_none()
                        .mr(px(-2.))
                        .tip(tip)
                        .child(crate::spinner::TurningArc::new(10., p.faint).layered()),
                )
            })
            .when(!show_buttons, |s| {
                s.child(render_trailing(
                    &trailing,
                    id.clone(),
                    p,
                    cx.reduce_motion(),
                ))
            });

        let actions = mode.actions();
        let is_sample = t.sample == Some(true);
        let buttons = if show_buttons {
            // A sample's, measured for the tour's "Star or put away".
            let b = self.render_row_actions(t, actions, cx);
            Some(if is_sample {
                div()
                    .relative()
                    .child(b)
                    .children(crate::tour::mark(threadbear_core::tour::Target::RowButtons))
                    .into_any_element()
            } else {
                b
            })
        } else {
            None
        };

        let row = h_flex()
            .id(ElementId::Name(format!("row-{id}").into()))
            .test_support()
            .role(Role::ListItem)
            .aria_selected(selected)
            .aria_label(tip.clone())
            .tip(tip)
            .when(offline, |s| s.opacity(0.5))
            .relative()
            .items_center()
            .gap(px(10.))
            .pt(px(row_pad()))
            .pb(px(row_pad()))
            .pl(px(LEADING + if nested_row { NEST_INDENT } else { 0. }))
            .pr(px(TRAILING))
            .rounded(px(CORNER))
            // A nested thread's line down from the tile of the row it hangs from.
            .when(nested_row, |s| {
                s.child(
                    div()
                        .absolute()
                        .left(px(NEST_GUIDE))
                        .top_0()
                        .bottom_0()
                        .w(px(1.))
                        .bg(p.guide),
                )
            })
            // Not while it slides here: `selection_marker` draws it then.
            .when(selected && !self.sidebar.selection_sliding, |s| {
                s.bg(bg_sel)
            })
            .when(!selected && show_buttons, |s| s.bg(bg_hover))
            .on_hover(cx.listener(move |this, hovered: &bool, window, cx| {
                if *hovered {
                    crate::input_probe::input("hover", window);
                    this.sidebar.hovered = Some(hover_id.clone());
                } else if this.sidebar.hovered.as_deref() == Some(hover_id.as_str()) {
                    this.sidebar.hovered = None;
                }
                this.notify_threads_panel(cx);
            }))
            // Selects on mouse down, as Mail does (`ThreadRowView`); a click
            // waits for the mouse to come back up. The press is watched to see
            // whether it's a drag left (the swipe) or the thread dragged out.
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    let before = this.place();
                    this.row_pressed(&select_id, swipe_action, ev.position, before);
                    this.open(select_id.clone(), window, cx);
                }),
            )
            // Dragged any way but left, it's the thread, to drop into a
            // thread's message as its chip (`drag.threadout`).
            .on_drag(self.dragged_thread(&id), |drag, grabbed, _, cx| {
                crate::row_swipe::RowDragChip::new(drag, grabbed, cx)
            })
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    // The row's menu alone: the press went on to the sidebar
                    // panel's own menu (Hide Title, Open in New Window), which
                    // came up over it from a real right-click (12 Nov).
                    cx.stop_propagation();
                    this.open_row_menu(menu_id.clone(), ev.position, window, cx)
                }),
            )
            .child(tile)
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(if style::compact() { 1. } else { 3. }))
                    .child(h_flex().child(title_el).when(show_buttons, |s| {
                        s.child(div().flex_none().w(px(actions_room)).h(px(1.)))
                    }))
                    .child(second_line),
            )
            .when_some(buttons, |s, b| {
                s.child(
                    h_flex()
                        .absolute()
                        .right(px(TRAILING - 5.))
                        .top_0()
                        .bottom_0()
                        .items_center()
                        .gap(px(2.))
                        .child(b),
                )
            })
            // A tour sample's row, for the tour to light it (tour.rs).
            .when(is_sample, |s| {
                s.children(crate::tour::mark(threadbear_core::tour::Target::SampleRow(
                    t.title.clone(),
                )))
            })
            .into_any_element();
        self.swipe_slot(&id, swipe_action, row, cx)
    }

    /// The rows under a starter whose group is open: its threads, then
    /// "N finished" for its archived ones (nested threads). Keyed for the
    /// row motion, so a thread moving in or out of a group glides there.
    fn render_group(
        &mut self,
        starter: &ThreadSummary,
        group: &nested::Group,
        now: i64,
        clock: &Clock,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<(String, AnyElement)> {
        if !self.group_open(&starter.id, group) {
            return vec![];
        }
        let mut out = vec![];
        let children: Vec<std::sync::Arc<ThreadSummary>> = group
            .children
            .iter()
            .filter_map(|id| self.threads.get(id).cloned())
            .collect();
        for c in &children {
            let (line, question) = nested::child_line(c, now);
            // Running's look (a working one shows just its clock, as in the
            // mockup), or Hibernating's for one that's asleep.
            let section = if c.snoozed(now) {
                "hibernating"
            } else {
                "running"
            };
            let row = self.render_row_with(
                c,
                section,
                None,
                now,
                clock,
                p,
                Nest::Child { line, question },
                cx,
            );
            out.push((c.id.clone(), row));
        }
        if !group.finished.is_empty() {
            let id = starter.id.clone();
            let words = nested::finished_words(group.finished.len());
            let title = if starter.title.is_empty() {
                "Untitled".to_string()
            } else {
                starter.title.clone()
            };
            let (secondary, fg, guide) = (p.secondary, p.fg, p.guide);
            let line = h_flex()
                .relative()
                .pl(px(LEADING + NEST_INDENT))
                .pt(px(4.))
                .pb(px(8.))
                .child(
                    div()
                        .absolute()
                        .left(px(NEST_GUIDE))
                        .top_0()
                        .bottom_0()
                        .w(px(1.))
                        .bg(guide),
                )
                .child(
                    tipped!(
                        h_flex()
                            .items_center()
                            .gap(px(3.))
                            .text_color(secondary)
                            .hover(move |s| s.text_color(fg)),
                        ElementId::Name(format!("finished-{id}").into()),
                        format!("Open {title} and the threads it started")
                    )
                    .child(
                        div()
                            .text_size(px(style::size::SIDEBAR_META + 1.))
                            .line_height(px(15.))
                            .child(words),
                    )
                    .child(icon("chevron.right", 8., secondary))
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, window, cx| {
                            this.show_finished(id.clone(), window, cx)
                        },
                    )),
                )
                .into_any_element();
            out.push((format!("finished:{}", starter.id), line));
        }
        out
    }

    /// `RowActions`: the small buttons a row shows on hover in place of its
    /// time. Star, the moon's menu, archive; or unarchive and delete.
    fn render_row_actions(
        &mut self,
        t: &ThreadSummary,
        actions: &[RowAction],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let id = t.id.clone();
        let mut row = h_flex().gap(px(2.));
        let on_box = self.on_box(t);
        for action in actions {
            let tip = action.tip_on(t, on_box);
            let symbol = action.symbol(t);
            let key = ElementId::Name(format!("{tip}:{id}").into());
            let button: AnyElement = match action {
                RowAction::Star => {
                    let (on, id) = (!t.is_starred(), id.clone());
                    let listener =
                        cx.listener(move |this, _: &ClickEvent, _, cx| this.star_row(&id, on, cx));
                    icon_button(key, icon(symbol, 13., p.secondary), tip, &p, listener)
                        .into_any_element()
                }
                RowAction::Snooze => {
                    let id = id.clone();
                    let anchor = std::rc::Rc::new(std::cell::Cell::new(None::<Bounds<Pixels>>));
                    let measured = anchor.clone();
                    let listener = cx.listener(move |this, ev: &ClickEvent, window, cx| {
                        let at = anchor
                            .get()
                            .map(|b| point(b.left(), b.bottom() + px(4.)))
                            .unwrap_or_else(|| below(ev.position()));
                        this.open_hibernate_menu(id.clone(), at, window, cx);
                    });
                    div()
                        .relative()
                        .flex_none()
                        .size(px(22.))
                        .child(
                            canvas(
                                move |bounds, _, _| measured.set(Some(bounds)),
                                |_, _, _, _| {},
                            )
                            .absolute()
                            .size_full(),
                        )
                        .child(icon_button(
                            key,
                            icon(symbol, 13., p.secondary),
                            tip,
                            &p,
                            listener,
                        ))
                        .into_any_element()
                }
                RowAction::Archive => {
                    let id = id.clone();
                    let archive_key =
                        self.shortcut_display(threadbear_core::shortcuts::ShortcutCommand::Archive);
                    let archive_tip = match &archive_key {
                        Some(k) => format!("{tip} ({k})"),
                        None => tip.to_owned(),
                    };
                    let listener = cx.listener(move |this, _: &ClickEvent, window, cx| {
                        let confirmed_id = id.clone();
                        this.confirm_if_busy(&id, true, window, cx, move |this, window, cx| {
                            this.archive_row_sliding(confirmed_id.clone(), window, cx)
                        });
                    });
                    div()
                        .relative()
                        .flex_none()
                        .child(icon_button(
                            key,
                            icon(symbol, 13., p.secondary),
                            archive_tip,
                            &p,
                            listener,
                        ))
                        .children(crate::key_hints::hint(
                            archive_key,
                            crate::key_hints::Placement::Above,
                        ))
                        .into_any_element()
                }
                RowAction::Unsnooze => {
                    let id = id.clone();
                    icon_button(
                        key,
                        icon(symbol, 13., p.secondary),
                        tip,
                        &p,
                        cx.listener(move |this, _: &ClickEvent, _, cx| this.wake_row(&id, cx)),
                    )
                    .into_any_element()
                }
                RowAction::Unarchive => {
                    let id = id.clone();
                    let archive_key =
                        self.shortcut_display(threadbear_core::shortcuts::ShortcutCommand::Archive);
                    let unarchive_tip = match &archive_key {
                        Some(k) => format!("{tip} ({k})"),
                        None => tip.to_owned(),
                    };
                    div()
                        .relative()
                        .flex_none()
                        .child(icon_button(
                            key,
                            icon(symbol, 13., p.secondary),
                            unarchive_tip,
                            &p,
                            cx.listener(move |this, _: &ClickEvent, _, cx| {
                                this.unarchive_row(&id, cx)
                            }),
                        ))
                        .children(crate::key_hints::hint(
                            archive_key,
                            crate::key_hints::Placement::Above,
                        ))
                        .into_any_element()
                }
                RowAction::Delete => {
                    let busy_key = format!("delete:{id}");
                    if !action.enabled_on(t, on_box) {
                        // Greyed out, no click: the tip says where it can be deleted.
                        tipped!(
                            div()
                                .flex_none()
                                .size(px(22.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .opacity(0.35),
                            key,
                            self.row_action_tip(*action, t)
                        )
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(icon(symbol, 13., p.secondary))
                        .into_any_element()
                    } else if self.sidebar.busy.contains(&busy_key) {
                        // On the way: a spinner, and no more clicks.
                        div()
                            .flex_none()
                            .size(px(22.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(
                                Spinner::new()
                                    .icon(gpui_kit::assets::IconName::LoaderCircle)
                                    .color(p.secondary)
                                    .with_size(px(13.)),
                            )
                            .into_any_element()
                    } else {
                        let id = id.clone();
                        icon_button(
                            key,
                            icon(symbol, 13., p.secondary),
                            tip,
                            &p,
                            cx.listener(move |this, _: &ClickEvent, window, cx| {
                                this.delete_row(id.clone(), window, cx)
                            }),
                        )
                        .into_any_element()
                    }
                }
            };
            row = row.child(button);
        }
        row.into_any_element()
    }

    /// `SubagentList`: indented rows under the thread with a drawn trunk.
    fn render_subagents(
        &mut self,
        t: &ThreadSummary,
        section: &'static str,
        now: i64,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        // The one whose transcript is open is marked, as a selected row is.
        let selected_sub = self
            .subagent
            .as_ref()
            .filter(|(thread, _)| *thread == t.id)
            .map(|(_, id)| id.clone());
        let all = rows::subagents(t);
        if all.is_empty() {
            return vec![];
        }
        let selected = self.selected.as_deref() == Some(t.id.as_str());
        // Under Inbox and Starred only a running one shows.
        let finished_shown = section != "inbox" && section != "starred";
        let shown =
            rows::subagent_rows(&all, selected, selected_sub.as_deref(), now, finished_shown);
        let last = shown.len().saturating_sub(1);
        shown
            .iter()
            .enumerate()
            .map(|(i, row)| {
                render_subagent_row(
                    t,
                    row,
                    i == 0,
                    i == last,
                    selected_sub.as_deref() == Some(row.subagent.id.as_str()),
                    now,
                    p,
                    cx,
                )
                .into_any_element()
            })
            .collect()
    }

    /// What a row says at its right (`rows::trailing`), and for a thread on
    /// a virtual runner what its box is doing, quietly (`box_trailing`):
    /// starting, asleep, waking, needing a token. Not once it's archived,
    /// nor while it's moving.
    pub(crate) fn row_trailing(
        &self,
        t: &ThreadSummary,
        look: &RowLook,
        mode: RowMode,
        clock: &Clock,
        wake: Option<&threadbear_core::inbox::Wake>,
    ) -> rows::Trailing {
        if mode != RowMode::Archive && t.moving.is_none() {
            if let Some(line) = self
                .remote
                .box_of(t.runner_id.as_deref())
                .and_then(rows::box_trailing)
            {
                return line;
            }
        }
        rows::trailing(t, look, mode, clock, wake)
    }

    /// The sidebar as `dump` reports it, in the Swift app's shape.
    #[cfg(feature = "automation")]
    pub(crate) fn sidebar_dump(&self, cx: &App) -> Value {
        let now = now_ms();
        let clock: Clock = rows::local_now();
        let selected_thread = self.selected.clone();
        let selected_sub = self.subagent.as_ref();
        let wakes = threadbear_core::inbox::wakes(&self.scheduled.list);
        let mut shown = self.shown_sections(cx, now);
        let drag_active = self.sidebar.section_drag.active_on(DragSurface::Threads);
        if let Some(preview) = self
            .sidebar
            .section_drag
            .preview_order(DragSurface::Threads)
        {
            let ordered = threadbear_core::section_drag::reorder_sections(
                std::mem::take(Rc::make_mut(&mut shown)),
                &preview,
            );
            *Rc::make_mut(&mut shown) = ordered;
        }
        let searching = !self.search.read(cx).value().trim().is_empty();
        let mut heading_order: Vec<(&'static str, &'static str, bool)> = shown
            .iter()
            .filter(|s| !(s.rows.is_empty() && (s.key != "inbox" || searching)))
            .filter(|s| searching || self.section_shows(s.key))
            .map(|s| {
                let rendered_folded = !searching && (self.folded.contains(s.key) || drag_active);
                (s.key, s.title, rendered_folded)
            })
            .collect();
        if searching
            && self.archive_on()
            && threadbear_core::archive_search::searchable(self.search.read(cx).value().trim())
        {
            heading_order.push(("archive", "Agent Archive", false));
        }
        let bar_h = f32::from(px(STICKY_BAR_HEIGHT));
        let sticky = if self.sidebar.loaded && !drag_active {
            self.sticky_section_for(&heading_order, bar_h)
        } else {
            None
        };
        let sticky_inset = sticky.map_or(0., |s| (bar_h + s.push_up).max(0.));
        let row = |t: &ThreadSummary, section: Option<&str>| -> Value {
            let key = section.unwrap_or("inbox");
            let mode = RowMode::of(key, t, now);
            let look = RowLook::of(t, section);
            let plain = if mode == RowMode::Inbox {
                look
            } else {
                RowLook::PLAIN
            };
            let tail = self.row_trailing(
                t,
                &plain,
                mode,
                &clock,
                (key == "hibernating").then(|| wakes.get(&t.id)).flatten(),
            );
            let hovered = self.sidebar.hover_override.as_deref() == Some(t.id.as_str());
            let tile = match rows::tile(t).0 {
                Tile::Letter(l) => l,
                Tile::Folder if t.runner_id.is_some() => "runner".to_string(),
                Tile::Folder => "folder".to_string(),
            };
            let mark = if plain.status == rows::RowStatus::Failed {
                Some("failed")
            } else if plain.done {
                Some("tick")
            } else if plain.unread {
                Some("dot")
            } else {
                None
            };
            let finished_shown = key != "inbox" && key != "starred";
            let subagents: Vec<Value> = if matches!(key, "hibernating" | "archived") {
                vec![]
            } else {
                let is_selected = selected_thread.as_deref() == Some(t.id.as_str());
                let opened = selected_sub
                    .filter(|(thread, _)| thread == &t.id)
                    .map(|(_, sub)| sub.as_str());
                rows::subagent_rows(&rows::subagents(t), is_selected, opened, now, finished_shown)
                    .iter()
                    .map(|s| json!({ "id": s.subagent.id, "depth": s.depth, "status": s.subagent.status, "title": rows::subagent_title(&s.subagent), "detail": rows::subagent_detail(&s.subagent), "selected": opened == Some(s.subagent.id.as_str()) }))
                    .collect()
            };
            json!({
                "id": t.id, "title": t.title, "status": t.status, "needsYou": t.needs_you, "unread": look.unread, "hovered": hovered,
                "background": (look.status == rows::RowStatus::Background).then(|| rows::background_short(&t.background_tasks())),
                "job": rows::job_mark(t, &plain),
                "waiting": t.waiting_for_room_until_ms().map(|u| rows::waiting_line(u, &clock)).or_else(|| t.waiting_for_network.as_ref().map(|_| "Waiting for connection".to_string())),
                "subagents": subagents,
                "origin": rows::byline(t).map(|b| b.symbol),
                "place": t.person_line(&rows::local_now()).map_or_else(|| t.place(), |(line, _)| line),
                "bold": plain.emphasised,
                "mark": mark,
                "trailing": tail.text,
                "tile": tile,
                "hoverButtons": hovered.then(|| mode.actions().iter().map(|a| self.row_action_tip(*a, t)).collect::<Vec<_>>()),
                "runner": t.runner_id.as_deref().map(|id| self.runner_place_of(id)),
                // Laid out within the part of the list that's showing (null
                // for a row that isn't drawn, as in a folded section).
                "inView": self.sidebar.motion.in_view(&t.id, &self.sidebar.scroll, sticky_inset),
            })
        };
        // A group of nested threads: what its head's count says, whether
        // it's open, its threads as drawn (each with its second line), and
        // how many are finished.
        let nesting = self.shown_nesting(cx, now);
        let group = |t: &ThreadSummary| -> Value {
            let Some(g) = nesting.as_ref().and_then(|n| n.group(&t.id)) else {
                return Value::Null;
            };
            let open = self.group_shown(&t.id, g);
            let threads: Vec<Value> = g
                .children
                .iter()
                .filter_map(|id| self.threads.get(id))
                .map(|c| {
                    let section = if c.snoozed(now) {
                        "hibernating"
                    } else {
                        "running"
                    };
                    let (line, question) = nested::child_line(c, now);
                    let mut v = row(c, Some(section));
                    v["line"] = json!(line);
                    v["question"] = json!(question);
                    v
                })
                .collect();
            json!({
                "words": nested::group_words(g), "open": open, "needsYou": g.needs_you, "working": g.working,
                "finished": g.finished.len(), "threads": if open { threads } else { vec![] },
                // The head's needs-you dot is the group's only while folded.
                "dot": !open && g.needs_you > 0,
            })
        };
        let tasks: Vec<Value> = self
            .inbox_tasks(cx)
            .iter()
            .map(|t| json!({ "id": t.id, "number": t.number, "title": t.title }))
            .collect();
        let sections: Vec<Value> = shown
            .iter()
            .filter(|s| searching || self.section_shows(s.key))
            .map(|s| {
                let tasks: &[Value] = if s.key == "inbox" { &tasks } else { &[] };
                let folded = self.folded.contains(s.key) || (!searching && drag_active);
                let count = (s.key == "inbox" || (!searching && folded && !s.rows.is_empty())).then_some(s.rows.len() + tasks.len());
                let drawn = (s.key == "archived")
                    .then(|| rows::archive_rows(s.rows.len(), self.sidebar.archive_limit, searching).0);
                let threads: Vec<Value> = s
                    .rows
                    .iter()
                    .map(|t| {
                        let mut v = row(t, Some(s.key));
                        let g = group(t);
                        if !g.is_null() {
                            if g["dot"] == json!(true) {
                                v["mark"] = json!("dot");
                            }
                            v["group"] = g;
                        }
                        v
                    })
                    .collect();
                json!({ "name": s.title, "collapsed": folded, "count": count, "shown": drawn, "threads": threads, "tasks": tasks })
            })
            .collect();
        let sticky_section = sticky.map(|s| s.title);
        let scroll_top = (-f32::from(self.sidebar.scroll.offset().y)).max(0.).round();
        let snoozed = shown
            .iter()
            .find(|s| s.key == "hibernating")
            .map_or(0, |s| s.rows.len());
        let archived = shown
            .iter()
            .find(|s| s.key == "archived")
            .map_or(0, |s| s.rows.len());
        let groups: Vec<Value> = self
            .shown_inbox_groups(cx, now)
            .iter()
            .map(|g| json!({ "title": g.title, "count": g.len, "folded": !self.sidebar.open_groups.contains(&self.group_fold_key(g)) }))
            .collect();
        json!({ "mode": "inbox", "sections": sections, "snoozed": snoozed, "archived": archived, "sort": self.sidebar.order.name(), "group": self.sidebar.group.name(), "groups": groups, "loading": !self.sidebar.loaded, "nested": nesting.is_some(), "dragging": self.sidebar.section_drag.dragged_key(DragSurface::Threads), "stickySection": sticky_section, "scrollTop": scroll_top })
    }

    /// `row` as `dump` shows the open thread (`selection`).
    #[cfg(feature = "automation")]
    pub(crate) fn selection_dump(&self) -> Value {
        let Some(t) = self.selected.as_ref().and_then(|id| self.threads.get(id)) else {
            return Value::Null;
        };
        // The line above its transcript naming the thread that started it.
        let started = self
            .started_line(t)
            .map(|l| json!({ "text": l.text(), "threadId": l.thread_id }));
        json!({ "id": t.id, "title": t.title, "status": t.status, "needsYou": t.needs_you, "unread": RowLook::of(t, None).unread, "runner": t.runner_id.as_deref().map(|id| self.runner_place_of(id)), "startedBy": started })
    }
}

/// What else a row is in a group of nested threads (nested.rs).
#[derive(Clone, Debug, Default)]
pub(crate) enum Nest {
    #[default]
    None,
    /// The thread the group hangs from: its count's words and tooltip,
    /// whether it's open, and whether one of its threads waits on Mike.
    Starter {
        words: String,
        tip: String,
        open: bool,
        needs_you: bool,
    },
    /// One of its threads, indented: its question or where it's up to.
    Child { line: String, question: bool },
}

/// `abbreviatingHome`: "/Users/mike/dev/x" becomes "~/dev/x", for the row's tooltip.
fn abbreviate_home(path: &str) -> String {
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() && path == home => "~".into(),
        Ok(home) if !home.is_empty() && path.starts_with(&format!("{home}/")) => {
            format!("~{}", &path[home.len()..])
        }
        _ => path.to_string(),
    }
}

impl Threadbear {
    /// A small copy of a thread's tile, `side` across, for the mark before a
    /// link to it in a reply (thread_link_marks.rs): its project's picture,
    /// symbol or letter, its machine's icon for another runner's thread with
    /// no project, else the folder. No dot or tick: the mark draws its own.
    pub(crate) fn mini_tile(&self, t: &ThreadSummary, side: f32, cx: &App) -> AnyElement {
        let p = palette(cx);
        let radius = px(side * 0.3);
        let glyph = side * 0.62;
        let project_icon = t
            .projects
            .as_ref()
            .and_then(|ps| ps.first())
            .and_then(|first| self.sidebar.project_icons.get(&first.id));
        let tinted = |content: AnyElement, fill: Hsla| {
            div()
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .size(px(side))
                .rounded(radius)
                .bg(fill)
                .child(content)
                .into_any_element()
        };
        match (rows::tile(t).0, project_icon) {
            (
                Tile::Letter(letter),
                Some(ProjectIcon {
                    image_path: Some(path),
                    ..
                }),
            ) => {
                let (secondary, fill) = (p.secondary, p.tile);
                img(crate::fit_picture::icon_source(path, Some(side)))
                    .flex_none()
                    .size(px(side))
                    .rounded(radius)
                    .object_fit(ObjectFit::Contain)
                    .with_fallback(move || {
                        div()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(side))
                            .rounded(radius)
                            .bg(fill)
                            .text_size(px(glyph))
                            .font_semibold()
                            .text_color(secondary)
                            .child(letter.clone())
                            .into_any_element()
                    })
                    .into_any_element()
            }
            (
                Tile::Letter(_),
                Some(ProjectIcon {
                    symbol: Some(symbol),
                    ..
                }),
            ) if icons::try_symbol(symbol).is_some() => tinted(
                icons::symbol(symbol)
                    .with_size(px(glyph))
                    .text_color(p.secondary)
                    .into_any_element(),
                p.tile,
            ),
            (Tile::Letter(letter), _) => tinted(
                div()
                    .text_size(px(glyph))
                    .line_height(px(side))
                    .font_semibold()
                    .text_color(p.secondary)
                    .child(letter)
                    .into_any_element(),
                p.tile,
            ),
            (Tile::Folder, _) => {
                let glyph_icon = match t.runner_id.as_deref() {
                    Some(id) => icon(self.runner_icon_symbol(Some(id)), glyph, p.secondary),
                    None => icon("folder", glyph * 0.9, p.faint),
                };
                tinted(glyph_icon.into_any_element(), p.tile_empty)
            }
        }
    }
}

/// `ProjectTiles`: the row's tile, with the dot or tick in the gutter.
/// `behind` is the colour drawn just under the tile (the row's highlight over
/// the sidebar), which the ring round the front tile takes so a stacked pair
/// reads as Swift's cut-out does. `runner_tile`: another runner's thread with
/// no project draws its machine's icon (a little larger, as a Mac mini is a
/// flat box) in place of the folder, and names it in the tooltip.
fn render_tile(
    t: &ThreadSummary,
    look: &RowLook,
    behind: Hsla,
    project_icon: Option<&ProjectIcon>,
    runner_tile: Option<(&'static str, String)>,
    tile_size: f32,
    p: &Palette,
) -> impl IntoElement {
    // A nested thread's tile is smaller than its starter's (mockup sub-A).
    let scaled = move |n: f32| n * tile_size / TILE;
    let (tile, stacked) = rows::tile(t);
    let help = match &runner_tile {
        Some((_, place)) => format!("{place}, in {}", abbreviate_home(&t.cwd)),
        None => rows::tile_help(t),
    };
    let size = px(tile_size);
    let tinted = |content: AnyElement| {
        div()
            .flex()
            .items_center()
            .justify_center()
            .size(size)
            .rounded(px(7.))
            .bg(p.tile)
            .child(content)
            .into_any_element()
    };
    let face = match (&tile, project_icon) {
        (Tile::Folder, _) => {
            let glyph = match &runner_tile {
                Some((symbol, _)) => icon(symbol, scaled(16.), p.secondary),
                None => icon("folder", scaled(12.), p.faint),
            };
            div()
                .flex()
                .items_center()
                .justify_center()
                .size(size)
                .rounded(px(7.))
                .bg(p.tile_empty)
                .child(glyph)
                .into_any_element()
        }
        // The project's picture fills the tile; the letter stands in if the
        // file can't be read (a project on another runner's disk).
        (
            Tile::Letter(letter),
            Some(ProjectIcon {
                image_path: Some(path),
                ..
            }),
        ) => {
            let (letter, secondary, fill) = (letter.clone(), p.secondary, p.tile);
            img(crate::fit_picture::icon_source(path, Some(tile_size)))
                .size(size)
                .rounded(px(7.))
                .object_fit(ObjectFit::Contain)
                .with_fallback(move || {
                    div()
                        .flex()
                        .items_center()
                        .justify_center()
                        .size(px(tile_size))
                        .rounded(px(7.))
                        .bg(fill)
                        .text_size(px(scaled(14.)))
                        .font_semibold()
                        .text_color(secondary)
                        .child(letter.clone())
                        .into_any_element()
                })
                .into_any_element()
        }
        // Its symbol, when the bundled set has one for it.
        (
            Tile::Letter(_),
            Some(ProjectIcon {
                symbol: Some(symbol),
                ..
            }),
        ) if icons::try_symbol(symbol).is_some() => tinted(
            icons::symbol(symbol)
                .with_size(px(scaled(14.)))
                .text_color(p.secondary)
                .into_any_element(),
        ),
        (Tile::Letter(letter), _) => tinted(
            div()
                .text_size(px(scaled(14.)))
                .font_semibold()
                .text_color(p.secondary)
                .child(letter.clone())
                .into_any_element(),
        ),
    };
    let mark: Option<AnyElement> = if look.status == rows::RowStatus::Failed {
        // Its last turn failed: a diamond where the dot would be, so it reads
        // apart from needs you by shape, not just by its colour (issue #67).
        Some(
            div()
                .id(SharedString::from(format!("failed-{}", t.id)))
                .tip("The last turn failed")
                .absolute()
                .left(px(-(LEADING + 10.) / 2. - 1.))
                .top_0()
                .bottom_0()
                .flex()
                .items_center()
                .child(icon("xmark.diamond.fill", 10., p.failed))
                .into_any_element(),
        )
    } else if look.done {
        // Finished with nothing needed: a tick where the dot would be.
        Some(
            div()
                .absolute()
                .left(px(-(LEADING + 10.) / 2. - 1.))
                .top_0()
                .bottom_0()
                .flex()
                .items_center()
                .child(icon("checkmark", 10., p.progress))
                .into_any_element(),
        )
    } else if look.unread {
        Some(
            div()
                .id(SharedString::from(format!("needs-you-{}", t.id)))
                .tip("Needs you")
                .absolute()
                .left(px(-(LEADING + 7.) / 2. - 1.))
                .top_0()
                .bottom_0()
                .flex()
                .items_center()
                .child(div().size(px(7.)).rounded_full().bg(p.accent))
                .into_any_element(),
        )
    } else {
        None
    };
    div()
        .relative()
        .flex_none()
        .size(px(tile_size + 4.))
        .id(ElementId::Name(format!("tile-{}", t.id).into()))
        .tip(help)
        .when(stacked, |s| {
            // A second project's edge showing behind, up and to the right.
            s.child(
                div()
                    .absolute()
                    .left(px(4.))
                    .top_0()
                    .size(size)
                    .rounded(px(7.))
                    .bg(p.tile),
            )
            .child(
                div()
                    .absolute()
                    .left_0()
                    .bottom_0()
                    .size(px(tile_size + 2.))
                    .rounded(px(8.))
                    .bg(behind),
            )
        })
        .child(div().absolute().left_0().bottom_0().child(face))
        .when_some(mark, |s, m| s.child(m))
}

thread_local! {
    /// What each row's status said when last drawn, and the one before while
    /// it's still fading out, by thread.
    static STATUSES: std::cell::RefCell<HashMap<String, (rows::Trailing, Option<(rows::Trailing, std::time::Instant)>)>> = std::cell::RefCell::new(HashMap::new());
}

/// A row's status words, changing with a short fade when the status does
/// ("Working 41s" to "now"): the old words fade out as the new ones fade up
/// from 3 pt above (juice::status_swap). The Swift app blurs them, which GPUI
/// can't; Mike left the lighter take to us (14 Nov). The words changing
/// within a status (the clock going on) don't fade, nor under Reduce Motion.
fn render_trailing(trailing: &rows::Trailing, id: String, p: &Palette, reduce: bool) -> AnyElement {
    let swapping = STATUSES.with(|m| {
        let mut m = m.borrow_mut();
        let entry = m
            .entry(id.clone())
            .or_insert_with(|| (trailing.clone(), None));
        if entry.0.kind != trailing.kind && !reduce {
            entry.1 = Some((entry.0.clone(), std::time::Instant::now()));
        }
        entry.0 = trailing.clone();
        entry
            .1
            .clone()
            .filter(|(_, at)| at.elapsed() < juice::STATUS_IN)
    });
    let words = trailing_words(trailing, id.clone(), p);
    let Some((before, at)) = swapping else {
        return words;
    };
    let old = trailing_words(&before, format!("{id}-before"), p);
    // Laid out as the words alone are: a working clock keeps its width, other
    // words give way to the folder beside them.
    let mut frame = div().relative();
    if matches!(
        trailing.kind,
        TrailingKind::Working | TrailingKind::Background
    ) {
        frame = frame.flex_none();
    } else {
        frame = frame.min_w_0();
        frame.style().flex_shrink = Some(20.);
    }
    let key = format!("{id}-{at:?}");
    frame
        .child(div().relative().child(words).with_animation(
            SharedString::from(format!("status-in-{key}")),
            Animation::new(juice::STATUS_IN),
            |el, t| {
                let (shown, above, _) = juice::status_swap(juice::STATUS_IN.mul_f32(t));
                el.opacity(shown).top(px(-above))
            },
        ))
        .child(
            div()
                .absolute()
                .top_0()
                .right_0()
                .child(old)
                .with_animation(
                    SharedString::from(format!("status-out-{key}")),
                    Animation::new(juice::STATUS_IN),
                    |el, t| el.opacity(juice::status_swap(juice::STATUS_IN.mul_f32(t)).2),
                ),
        )
        .into_any_element()
}

/// What the right of the second line says: a word or the time, with its look
/// (`ThreadRowView.trailing`).
fn trailing_words(trailing: &rows::Trailing, id: String, p: &Palette) -> AnyElement {
    let text = trailing.text.clone();
    let meta = px(style::size::SIDEBAR_META);
    let tip = trailing.tip.clone();
    // A long status ("Waiting for room · 2:51 pm") gives way before the
    // folder and the machine do, as SwiftUI lays out ThreadRowView's line:
    // the shorter text keeps its width and the longer one is cut short.
    // Shrinking twenty times as readily does the same in a flex row.
    let gives_way = |d: Div| {
        let mut d = d.min_w_0().truncate();
        d.style().flex_shrink = Some(20.);
        d
    };
    let el = match trailing.kind {
        TrailingKind::Quiet => gives_way(div())
            .text_size(meta)
            .line_height(px(15.))
            .text_color(p.faint)
            .child(text)
            .into_any_element(),
        TrailingKind::Working => h_flex()
            .flex_none()
            .items_baseline()
            .gap(px(5.))
            .text_size(meta)
            .line_height(px(15.))
            .font_medium()
            .text_color(p.progress)
            .child(crate::spinner::TurningArc::new(12., p.progress).layered())
            .child(text)
            .into_any_element(),
        TrailingKind::Background => h_flex()
            .flex_none()
            .items_baseline()
            .gap(px(5.))
            .text_size(meta)
            .line_height(px(15.))
            .font_medium()
            .text_color(p.secondary)
            .child(crate::spinner::TurningArc::new(12., p.secondary).layered())
            .child(text)
            .into_any_element(),
        TrailingKind::Failed => gives_way(div())
            .text_size(meta)
            .line_height(px(15.))
            .font_medium()
            .text_color(p.failed)
            .child(text)
            .into_any_element(),
        TrailingKind::Stopped => gives_way(div())
            .text_size(meta)
            .line_height(px(15.))
            .text_color(p.secondary)
            .child(text)
            .into_any_element(),
        TrailingKind::Woke => gives_way(div())
            .text_size(meta)
            .line_height(px(15.))
            .font_medium()
            .text_color(p.accent)
            .child(text)
            .into_any_element(),
    };
    // A working row's clock and a background one's jobs are short, and keep
    // their width whatever the folder beside them (SwiftUI gives the shorter
    // text its size first): giving way, the clock lost its "s" ("18" for
    // "18s") on a row whose folder filled the line.
    let keeps_width = matches!(
        trailing.kind,
        TrailingKind::Working | TrailingKind::Background
    );
    match tip {
        Some(tip) if keeps_width => div()
            .flex_none()
            .id(ElementId::Name(format!("trailing-{id}").into()))
            .tip(tip)
            .child(el)
            .into_any_element(),
        Some(tip) => gives_way(div())
            .id(ElementId::Name(format!("trailing-{id}").into()))
            .tip(tip)
            .child(el)
            .into_any_element(),
        None => el,
    }
}

/// `LoadingRows`: grey rows the size of thread rows, gently pulsing, until
/// the runner's first list has come.
fn render_loading_rows(p: &Palette) -> impl IntoElement {
    const WIDTHS: [(f32, f32); 6] = [
        (170., 90.),
        (130., 70.),
        (190., 110.),
        (150., 80.),
        (120., 95.),
        (175., 75.),
    ];
    let color = p.skeleton;
    v_flex()
        .pt(px(10.))
        .with_animation(
            "sidebar-skeleton",
            Animation::new(Duration::from_millis(1800))
                .repeat()
                .with_easing(bounce(ease_in_out)),
            |el, delta| el.opacity(1. - delta * 0.5),
        )
        .children(WIDTHS.into_iter().map(move |(title, place)| {
            h_flex()
                .gap(px(10.))
                .pt(px(8.))
                .pb(px(8.))
                .pl(px(LEADING))
                .pr(px(TRAILING))
                .child(div().flex_none().size(px(TILE)).rounded(px(7.)).bg(color))
                .child(
                    v_flex()
                        .gap(px(7.))
                        .child(div().w(px(title)).h(px(9.)).rounded_full().bg(color))
                        .child(div().w(px(place)).h(px(7.)).rounded_full().bg(color)),
                )
        }))
}

/// `SubagentRowView`: one indented row, hanging off the thread's tile.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn render_subagent_row(
    t: &ThreadSummary,
    row: &rows::SubagentRow,
    first: bool,
    last: bool,
    selected: bool,
    now: i64,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> impl IntoElement {
    let sub = &row.subagent;
    let elbow_end = TRUNK + 6. + INDENT * row.depth as f32;
    let leading = TRUNK + 9. + INDENT * row.depth as f32;
    let (guide, secondary, faint, fg, failed) = (p.guide, p.secondary, p.faint, p.fg, p.failed);
    let running = sub.running();
    let glyph: AnyElement = match sub.status.as_str() {
        "running" => crate::spinner::TurningArc::new(11., secondary)
            .layered()
            .into_any_element(),
        "completed" => icon("checkmark", 9., faint).into_any_element(),
        "failed" => icon("xmark", 9., failed).into_any_element(),
        _ => icon("minus", 9., faint).into_any_element(),
    };
    let tip = {
        let mut parts = vec![rows::subagent_status_text(sub).to_string()];
        if let Some(model) = rows::subagent_model_text(sub) {
            parts.insert(0, model);
        }
        if let Some(kind) = sub.agent_type.as_deref().filter(|k| !k.is_empty()) {
            parts.insert(0, kind.to_string());
        }
        if let Some(n) = sub.tool_uses.filter(|n| *n > 0) {
            parts.push(if n == 1 {
                "1 tool call".to_string()
            } else {
                format!("{n} tool calls")
            });
        }
        parts.join(" · ")
    };
    let (thread_id, sub_id) = (t.id.clone(), sub.id.clone());
    let shown_tip: SharedString = format!("{tip}. Click to read its transcript.").into();
    let tooltip_text = shown_tip;
    let hover = p.hover;
    div()
        .id(ElementId::Name(format!("sub-{}-{}", t.id, sub.id).into()))
        .tip(tooltip_text)
        .relative()
        .pt(px(5.))
        .pb(px(6.))
        .pl(px(leading))
        .pr(px(TRAILING))
        .rounded(px(CORNER))
        .when(selected, |s| s.bg(p.selected))
        .hover(move |s| s.bg(hover))
        .on_mouse_down(
            MouseButton::Left,
            cx.listener(move |this, _: &MouseDownEvent, window, cx| {
                this.open_subagent(thread_id.clone(), sub_id.clone(), window, cx)
            }),
        )
        // A faint line down from the thread's tile with an elbow into the
        // glyph, like a file tree (`SubagentGuide`).
        .child(render_guide(first, last, elbow_end, guide))
        .child(
            h_flex()
                .gap(px(7.))
                .items_start()
                .child(
                    div()
                        .flex_none()
                        .mt(px(2.))
                        .size(px(11.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(glyph),
                )
                .child(
                    v_flex()
                        .flex_1()
                        .min_w_0()
                        .gap(px(2.))
                        .child(
                            h_flex()
                                .items_baseline()
                                .gap(px(6.))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(style::size::SIDEBAR_PREVIEW))
                                        .line_height(px(16.))
                                        .text_color(if running { fg } else { secondary })
                                        .child(rows::subagent_title(sub)),
                                )
                                .child(
                                    div()
                                        .flex_none()
                                        .text_size(px(style::size::SIDEBAR_META))
                                        .line_height(px(16.))
                                        .text_color(faint)
                                        .child(rows::subagent_duration(sub, now)),
                                ),
                        )
                        .child(
                            div()
                                .truncate()
                                .text_size(px(style::size::SIDEBAR_META + 1.))
                                .line_height(px(15.))
                                .text_color(if sub.status == "failed" {
                                    failed
                                } else {
                                    faint
                                })
                                .child(rows::subagent_detail(sub)),
                        ),
                ),
        )
}

/// The piece of tree line a sub-agent row draws: down the trunk and across
/// to the glyph (`SubagentGuide`). Drawn as a few plain lines, one pixel wide.
fn render_guide(first: bool, last: bool, elbow_end: f32, color: Hsla) -> impl IntoElement {
    let overhang = if first { 6. } else { 0. };
    let elbow_y = 13.;
    // The last row's trunk stops at its elbow; the others run on down the row.
    let trunk = div()
        .absolute()
        .left(px(TRUNK))
        .top(px(-overhang))
        .w(px(1.))
        .bg(color);
    let trunk = if last {
        trunk.h(px(elbow_y + overhang + 1.))
    } else {
        trunk.bottom_0()
    };
    div()
        .absolute()
        .top_0()
        .left_0()
        .right_0()
        .bottom_0()
        .child(trunk)
        .child(
            div()
                .absolute()
                .left(px(TRUNK))
                .top(px(elbow_y))
                .w(px(elbow_end - TRUNK))
                .h(px(1.))
                .bg(color),
        )
}

/// Adds `rows` to a gpui-kit menu, with submenus, wiring each line to the
/// action it runs on the app.
pub(crate) fn fill_menu(
    mut menu: PopupMenu,
    rows_list: &[MenuRow],
    entity: WeakEntity<Threadbear>,
    thread: Option<String>,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    for row in rows_list {
        if row.separator {
            menu = menu.separator();
            continue;
        }
        if row.is_heading() {
            menu = menu.label(row.title.clone());
            continue;
        }
        let symbol = row.symbol.map(icons::symbol);
        if !row.children.is_empty() {
            let (children, entity2, thread2) =
                (row.children.clone(), entity.clone(), thread.clone());
            menu = menu.submenu_with_icon(
                symbol,
                row.title.clone(),
                window,
                cx,
                move |sub, window, cx| {
                    fill_menu(sub, &children, entity2.clone(), thread2.clone(), window, cx)
                },
            );
            if let Some(tint) = row.tint {
                menu = menu.last_icon_color(tint);
            }
            continue;
        }
        let action = row.action.clone();
        let (entity2, thread2) = (entity.clone(), thread.clone());
        let mut item = PopupMenuItem::new(row.title.clone())
            .checked(row.checked)
            .disabled(!row.enabled)
            .on_click(move |_, window, cx| {
                if let Some(action) = action.clone() {
                    let thread = thread2.clone();
                    entity2
                        .update(cx, |this, cx| {
                            this.run_menu_action(thread, action, window, cx)
                        })
                        .ok();
                }
            });
        if let Some(symbol) = symbol {
            item = item.icon(symbol);
        }
        if let Some(tint) = row.tint {
            item = item.icon_color(tint);
        }
        if let Some(detail) = row.detail.clone() {
            item = item.detail(detail);
        }
        if let Some(partly) = row.heads {
            item = item.heads(partly);
        }
        if let Some(shortcut) = &row.shortcut {
            item = item.shortcut(shortcut.clone());
        }
        if let Some(color) = row.shortcut_color {
            item = item.detail_color(color);
        }
        if let Some((symbol, tip, action)) = row.trailing.clone() {
            let (entity2, thread2) = (entity.clone(), thread.clone());
            item = item.trailing(icons::symbol(symbol), tip, move |_, window, cx| {
                let (thread, action) = (thread2.clone(), action.clone());
                entity2
                    .update(cx, |this, cx| {
                        this.run_menu_action(thread, action, window, cx)
                    })
                    .ok();
            });
        }
        menu = menu.item(item);
    }
    menu
}

fn render_inbox_count(count: usize, p: &Palette, reduce_motion: bool) -> impl IntoElement {
    div()
        .flex_none()
        .text_size(px(style::size::SIDEBAR_META))
        .font_medium()
        .text_color(p.secondary)
        .child(crate::row_motion::rolling(
            "heading-inbox",
            count,
            style::natural_line(style::size::SIDEBAR_META),
            reduce_motion,
            |n| div().child(format!("({n})")).into_any_element(),
        ))
}

pub(crate) fn section_symbol(key: &str) -> &'static str {
    match key {
        "starred" => "star",
        "inbox" => "tray",
        "running" => "bolt",
        "hibernating" => "moon.zzz",
        _ => "archivebox",
    }
}

fn sticky_from_motion(
    motion: &crate::row_motion::RowMotion,
    headings: &[(&'static str, &'static str, bool)],
    scroll_y: f32,
    bar_height: f32,
) -> Option<rows::StickySection> {
    let measured: Vec<rows::StickyHeading> = headings
        .iter()
        .filter_map(|&(key, title, folded)| {
            let (top, height) = motion.placed(&format!("heading:{key}"))?;
            Some(rows::StickyHeading {
                key,
                title,
                folded,
                top,
                height,
            })
        })
        .collect();
    rows::sticky_section(&measured, scroll_y, bar_height)
}

/// Runs at the end of the sidebar list's layout once every heading's position
/// has been recorded for this frame: if a layout change moved a heading across
/// the sticky threshold since `render_sidebar` ran, requests one redraw.
fn sticky_sync_marker(
    motion: Rc<crate::row_motion::RowMotion>,
    scroll: ScrollHandle,
    headings: Vec<(&'static str, &'static str, bool)>,
    bar_height: f32,
    rendered: Option<rows::StickySection>,
    view: Option<EntityId>,
) -> impl IntoElement {
    canvas(
        move |_, window, cx| {
            let scroll_y = (-f32::from(scroll.offset().y)).max(0.);
            let actual = sticky_from_motion(&motion, &headings, scroll_y, bar_height);
            let changed = match (rendered, actual) {
                (None, None) => false,
                (Some(a), Some(b)) => a.key != b.key || (a.push_up - b.push_up).abs() > 0.5,
                _ => true,
            };
            if changed {
                window.request_animation_frame();
                if let Some(view) = view {
                    cx.notify(view);
                } else {
                    window.refresh();
                }
            }
        },
        |_, _, _, _| {},
    )
    .absolute()
    .top_0()
    .left_0()
    .size_0()
}

/// Scripted commands for the sidebar, the same names and shapes as the Swift
/// app's (app/README.md): hover, sort, folding a heading, starring and
/// unarchiving, snoozing a row, opening and reading its menus.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
    let name = cmd["cmd"].as_str().unwrap_or("");
    // Its full id from the start of it, as the Swift app's `target` does.
    let target = |cx: &App| -> Result<String, String> {
        match cmd["id"].as_str() {
            Some(id) => app.read(cx).thread_id_from(id),
            None => app
                .read(cx)
                .selected
                .clone()
                .ok_or_else(|| "no thread open".to_string()),
        }
    };
    match name {
        "hover" => {
            // A schedule's row in the Scheduled view, by its id; else a thread.
            let id = match cmd["id"].as_str() {
                Some(id) if app.read(cx).schedule(id).is_some() => Some(id.to_owned()),
                Some(id) => Some(app.read(cx).thread_id_from(id)?),
                None => None,
            };
            app.update(cx, |t, cx| {
                t.sidebar.hover_override = id.clone();
                cx.notify();
            });
            Ok(json!(id.map_or("ok".to_string(), |id| format!("ok {id}"))))
        }
        // An archived row's "Should Have Shown Me", as its menu does
        // (quiet_inbox.rs).
        "should-have-shown" => {
            let id = target(cx)?;
            app.update(cx, |t, cx| t.should_have_shown(&id, cx));
            Ok(json!(format!("ok {id}")))
        }
        // The Archived section's Show more row.
        "archive-more" => {
            app.update(cx, |t, cx| {
                t.sidebar.archive_limit += rows::ARCHIVE_STEP;
                cx.notify();
            });
            Ok(json!("ok"))
        }
        // `toggle`: a group's title, clicked open or shut; `all` as a
        // shift-click, for every group.
        "inbox-group" if cmd["toggle"].is_string() => {
            let title = cmd["toggle"].as_str().unwrap_or_default();
            let all = cmd["all"].as_bool() == Some(true);
            app.update(cx, |t, cx| {
                let key = t
                    .shown_inbox_groups(cx, now_ms())
                    .iter()
                    .find(|s| s.title == title)
                    .map(|s| t.group_fold_key(s))
                    .ok_or_else(|| format!("no Inbox group called {title:?}"))?;
                t.toggle_inbox_group(&key, all, cx);
                Ok::<_, String>(())
            })?;
            Ok(json!("ok"))
        }
        "inbox-group" => {
            let Some(group) = cmd["group"].as_str().and_then(InboxGroup::from_name) else {
                return Err(format!(
                    "group must be one of {:?}",
                    InboxGroup::ALL.map(InboxGroup::name)
                ));
            };
            app.update(cx, |t, cx| {
                t.sidebar.group = group;
                t.sidebar_settings_changed(cx);
                cx.notify();
            });
            Ok(json!("ok"))
        }
        "sort" => {
            let Some(order) = cmd["order"].as_str().and_then(InboxOrder::from_name) else {
                return Err(format!(
                    "order must be one of {:?}",
                    InboxOrder::ALL.map(InboxOrder::name)
                ));
            };
            app.update(cx, |t, cx| {
                t.sidebar.order = order;
                t.sidebar_settings_changed(cx);
                cx.notify();
            });
            Ok(json!("ok"))
        }
        "sidebar-scroll" => {
            app.update(cx, |t, cx| {
                let offset = t.sidebar.scroll.offset();
                let max_y = f32::from(t.sidebar.scroll.max_offset().y).max(0.);
                let target_y = match cmd["to"].as_str() {
                    Some("top") => 0.,
                    Some("bottom") => max_y,
                    _ => (cmd["y"].as_f64().unwrap_or(0.) as f32).clamp(0., max_y),
                };
                t.sidebar
                    .scroll
                    .set_offset(point(offset.x, gpui_kit::px(-target_y)));
                t.notify_threads_panel(cx);
                cx.notify();
            });
            Ok(json!("ok"))
        }
        // Where the list has nothing in it, over the foot's fade, for a
        // right-click on the background once it's short enough to have some.
        "sidebar-background-point" => {
            let b = app.read(cx).sidebar.scroll.bounds();
            Ok(json!(format!(
                "ok {} {}",
                f32::from(b.center().x),
                f32::from(b.bottom()) - 45.
            )))
        }
        "expand" | "collapse" => {
            // An inbox heading, as clicking it does. The Rust app's section keys
            // are the Swift enum's raw values.
            let section = cmd["section"].as_str().unwrap_or("");
            let key: &'static str = ["starred", "inbox", "running", "hibernating", "archived"].into_iter().find(|k| *k == section).ok_or_else(|| format!("section must be one of starred, inbox, running, hibernating, archived, not {section:?}"))?;
            app.update(cx, |t, cx| {
                t.set_section_folded(key, name == "collapse", false, cx);
                cx.notify();
            });
            Ok(json!("ok"))
        }
        "star" | "unstar" => {
            let id = target(cx)?;
            app.update(cx, |t, cx| t.star_row(&id, name == "star", cx));
            Ok(json!(format!("ok {id}")))
        }
        "unarchive" => {
            let id = target(cx)?;
            app.update(cx, |t, cx| t.unarchive_row(&id, cx));
            Ok(json!(format!("ok {id}")))
        }
        "archive" => {
            let id = target(cx)?;
            // `slide`: as its button does it, sliding off first. Otherwise at
            // once, for the specs that read the list straight after. Either
            // way without the confirm the button asks first for a busy
            // (running or waiting) thread; a `click-at` on the button gets
            // that, and its reply names the dialog.
            if cmd["slide"].as_bool() == Some(true) {
                app.update(cx, |t, cx| t.archive_row_sliding(id.clone(), window, cx));
            } else {
                app.update(cx, |t, cx| t.archive_row(id.clone(), window, cx));
            }
            Ok(json!(format!("ok {id}")))
        }
        "snooze" => {
            let id = target(cx)?;
            if let Some(said) = cmd["said"].as_str() {
                let said = said.to_string();
                app.update(cx, |t, cx| t.hibernate_when(id.clone(), said, window, cx));
            } else {
                let seconds = cmd["seconds"].as_f64().unwrap_or(3600.);
                let or_empty = cmd["orEmptyInbox"].as_bool().unwrap_or(false);
                let until = now_ms() + (seconds * 1000.) as i64;
                app.update(cx, |t, cx| {
                    t.snooze_row(id.clone(), until, or_empty, window, cx)
                });
            }
            Ok(json!(format!("ok {id}")))
        }
        "new" => {
            app.update(cx, |t, cx| t.new_thread(cx));
            Ok(json!("ok"))
        }
        // A group of nested threads opened or folded, as its count does:
        // `id` is the thread it hangs from, `open` true or false (else it
        // toggles).
        "group" => {
            let id = target(cx)?;
            let found = {
                let t = app.read(cx);
                let nesting = t.shown_nesting(cx, now_ms());
                nesting
                    .as_ref()
                    .and_then(|n| n.group(&id))
                    .map(|g| (t.group_shown(&id, g), g.opens_itself()))
            };
            let Some((shown, itself)) = found else {
                return Err(format!("{id} heads no group of nested threads"));
            };
            if cmd["open"].as_bool().is_none_or(|want| want != shown) {
                app.update(cx, |t, cx| t.toggle_group(&id, shown, itself, cx));
            }
            Ok(json!(format!("ok {id}")))
        }
        // A control by its tooltip, through a real click, as the Swift app's
        // `click` with `tip` (or `tipPrefix`, for a tip that ends with a shortcut).
        "click" => {
            let (tip, prefix) = match (cmd["tip"].as_str(), cmd["tipPrefix"].as_str()) {
                (Some(tip), _) => (tip, false),
                (_, Some(tip)) => (tip, true),
                _ => return Err("click needs title, tip or tipPrefix".into()),
            };
            window.render_frame(cx);
            let matches = |label: &str| {
                if prefix {
                    label.starts_with(tip)
                } else {
                    label == tip
                }
            };
            let shown = |window: &Window| {
                window
                    .elements()
                    .into_iter()
                    .filter(|e| e.visible() && e.label().is_some_and(matches))
                    .collect::<Vec<_>>()
            };
            let mut found = shown(window);
            // One drawn wholly or partly out of sight in Settings' pane is
            // scrolled to first, as a person would, so the click's middle
            // lands on it (settings_window::scroll_into_view). Partly counts
            // as shown above, with its middle maybe past the pane's edge.
            // The same elsewhere, for one wholly out of sight: the PR tab's
            // Close without merging and Settings > Runners' Paste code sit
            // below their pane's bottom on GitHub's 1024 by 768 Macs. Each
            // scroll whose column it's in is tried till it shows.
            let pick_target = |elements: &[gpui_kit::base::test_support::ElementSnapshot]| {
                // If there's an exact match, or a tip with a shortcut suffix ("Archive (⌘E)"),
                // prefer it over looser prefix matches (e.g. "Archive this thread" when looking for "Archive").
                elements
                    .iter()
                    .rev()
                    .find(|e| e.label().is_some_and(|l| l == tip))
                    .cloned()
                    .or_else(|| {
                        elements
                            .iter()
                            .rev()
                            .find(|e| {
                                e.label().is_some_and(|l| {
                                    l.starts_with(tip) && l[tip.len()..].starts_with(" (")
                                })
                            })
                            .cloned()
                    })
                    .or_else(|| elements.last().cloned())
            };
            let settings = cmd["settings"].as_bool() == Some(true);
            if settings || found.is_empty() {
                let target = pick_target(&found).or_else(|| {
                    let all = window
                        .elements()
                        .into_iter()
                        .filter(|e| e.label().is_some_and(matches))
                        .collect::<Vec<_>>();
                    pick_target(&all)
                });
                if let Some(bounds) = target.map(|t| t.bounds()) {
                    if settings {
                        if crate::settings_window::scroll_into_view(app, bounds, cx) {
                            window.refresh();
                            window.render_frame(cx);
                            found = shown(window);
                        }
                    } else {
                        let recipes = Some(app.read(cx).recipes.home_scroll.clone());
                        // The threads list's own, for a control at the foot of
                        // a long Inbox (the quiet inbox's line), below the
                        // fold on those Macs (23 Nov).
                        let threads = Some(app.read(cx).sidebar.scroll.clone());
                        let usage = Some(app.read(cx).usage.scroll.clone());
                        let scrolls = app
                            .read(cx)
                            .side
                            .read(cx)
                            .prs
                            .shown_scroll()
                            .into_iter()
                            .chain(crate::activity_panels::panel_scrolls())
                            .chain(recipes)
                            .chain(usage)
                            .chain(threads);
                        for scroll in scrolls {
                            let pane = scroll.bounds();
                            if bounds.center().x < pane.left()
                                || bounds.center().x > pane.right()
                                || !crate::settings_window::scroll_to(&scroll, bounds)
                            {
                                continue;
                            }
                            window.refresh();
                            window.render_frame(cx);
                            found = shown(window);
                            if !found.is_empty() {
                                break;
                            }
                        }
                        // Sideways: a tick past the right of the review
                        // strip beside the thread.
                        if found.is_empty() {
                            if let Some(strip) = app.read(cx).review_pane_strip(cx) {
                                let pane = strip.bounds();
                                if bounds.center().y >= pane.top()
                                    && bounds.center().y <= pane.bottom()
                                    && crate::settings_window::scroll_to_x(&strip, bounds)
                                {
                                    window.refresh();
                                    window.render_frame(cx);
                                    found = shown(window);
                                }
                            }
                        }
                    }
                }
            }
            let Some(target) = pick_target(&found) else {
                return Err(format!("no control with the tip {tip:?}"));
            };
            let at = target.visible_bounds().center();
            // `"enabled": true`: refused while what's under the point is
            // disabled, so a spec can wait for it. A control kept disabled
            // until its last press lands (the librarian's Pause, a
            // schedule's) took a second press 110 ms after the first under
            // a slow runner, and it did nothing (21 Nov). Its label may sit
            // on a wrapper, so anything under the point counts.
            if cmd["enabled"].as_bool() == Some(true)
                && window.elements().into_iter().any(|e| {
                    e.visible() && e.disabled() == Some(true) && e.visible_bounds().contains(&at)
                })
            {
                return Err(format!("the control with the tip {tip:?} is disabled"));
            }
            window.pointer_move(at, None, cx);
            window.pointer_down(at, MouseButton::Left, cx);
            window.pointer_up(at, MouseButton::Left, cx);
            Ok(json!("ok"))
        }
        // A row's right-click menu or a button's menu, opened the way a click
        // does and read back; `tipPrefix` names the control by the start of
        // its tip. As the Swift app's: `right` right-clicks (a left click otherwise,
        // the sort button's) and `ticks` puts "[x] " before a ticked line.
        "realMenu" => {
            let prefix = cmd["tipPrefix"]
                .as_str()
                .ok_or("realMenu here takes tipPrefix")?;
            let button = if cmd["right"].as_bool() == Some(true) {
                MouseButton::Right
            } else {
                MouseButton::Left
            };
            // A click through real events and hit testing, as a person's
            // goes, on the control whose tooltip starts with this.
            window.render_frame(cx);
            let Some(row) = window
                .elements()
                .into_iter()
                .filter(|e| e.visible() && e.label().is_some_and(|l| l.starts_with(prefix)))
                .next_back()
            else {
                return Err(format!("no row with the tip {prefix:?} on screen"));
            };
            let at = row.visible_bounds().center();
            window.pointer_move(at, None, cx);
            window.pointer_down(at, button, cx);
            window.pointer_up(at, button, cx);
            let ticks = cmd["ticks"].as_bool() == Some(true);
            let titles: Vec<String> = app
                .read(cx)
                .sidebar
                .menu
                .iter()
                .flat_map(|m| m.rows.iter())
                .filter(|r| !r.separator)
                .map(|r| {
                    format!(
                        "{}{}{}",
                        if ticks && r.checked { "[x] " } else { "" },
                        r.title,
                        if r.children.is_empty() { "" } else { " >" }
                    )
                })
                .collect();
            if titles.is_empty() {
                return Err("no menu opened".into());
            }
            // `keep`: left open, for a picture of it.
            if cmd["keep"].as_bool() != Some(true) {
                app.update(cx, |t, cx| {
                    t.sidebar.menu = None;
                    cx.notify();
                });
            }
            Ok(json!(format!(
                "ok {}",
                serde_json::to_string(&titles).unwrap_or_default()
            )))
        }
        // The menus that stand in for a real menu in the Swift app: `show`
        // opens the Hibernate menu for a thread, `click` picks a line by
        // its title, and with neither it lists what's on show.
        "menu-popover" => {
            if let Some(title) = cmd["click"].as_str() {
                let (thread, action) = {
                    let t = app.read(cx);
                    let m = t
                        .sidebar
                        .menu
                        .as_ref()
                        .ok_or_else(|| format!("no menu showing to pick {title:?}"))?;
                    // "Priority > High": a line in a submenu, by its path.
                    let mut rows = &m.rows;
                    let mut found = None;
                    for part in title.split(" > ") {
                        let row = rows
                            .iter()
                            .find(|r| r.title == part)
                            .ok_or_else(|| format!("no row {part}"))?;
                        rows = &row.children;
                        found = Some(row);
                    }
                    let row = found.ok_or_else(|| format!("no row {title}"))?;
                    // `trailing`: the line's button at its right end instead
                    // (the Hibernate presets' "Or if inbox empties").
                    let action = if cmd["trailing"].as_bool() == Some(true) {
                        row.trailing.as_ref().map(|(_, _, a)| a.clone())
                    } else {
                        row.action.clone()
                    };
                    (
                        m.thread.clone(),
                        action.ok_or_else(|| format!("{title} has no action"))?,
                    )
                };
                app.update(cx, |t, cx| t.run_menu_action(thread, action, window, cx));
                return Ok(json!("ok"));
            }
            if let Some(which) = cmd["show"].as_str() {
                if which != "hibernate" {
                    return Err(format!("menu-popover show {which:?} isn't drawn here yet"));
                }
                let id = target(cx)?;
                app.update(cx, |t, cx| {
                    t.open_hibernate_menu(id, point(px(320.), px(160.)), window, cx)
                });
                return Ok(json!("ok"));
            }
            let t = app.read(cx);
            let lines: Vec<String> = t
                .sidebar
                .menu
                .iter()
                .flat_map(|m| m.rows.iter())
                .map(|r| {
                    if r.separator {
                        "---".to_string()
                    } else {
                        format!("{}{}", if r.checked { "[x] " } else { "" }, r.title)
                    }
                })
                .collect();
            let shown = t.sidebar.menu.is_some();
            Ok(json!(format!(
                "ok shown {shown} {}",
                serde_json::to_string(&lines).unwrap_or_default()
            )))
        }
        _ => Err(format!("unknown sidebar command {name}")),
    }
}
