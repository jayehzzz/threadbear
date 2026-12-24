// The window's shell: BearDock's panels with the activity bar down the left and
// the rail of the thread's panels down the right (RootView in WindowDock.swift),
// the title bar handed over to the panels' bars, and the app's commands, their
// keys, the menu bar and back and forward (ThreadbearApp.swift, AppShortcuts,
// Navigation.swift).
use crate::app::Threadbear;
use crate::icons;
use crate::settings::WindowFrame;
use crate::style::{self, px};
use gpui_kit::component::{v_flex, ActiveTheme as _, Sizable as _, Theme, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;
use threadbear_core::inbox::{self, ThreadSummary};
use threadbear_core::shortcuts::{ShortcutBindings, ShortcutCommand};
use threadbear_core::zoom;
use threadbear_dock::{
    DockContent, DockDrop, DockEdge, DockGroup, DockLayout, DockNode, DockOptions, DockSplit,
    SplitAxis,
};

// The panels' ids, the same as the Swift app's so a saved layout carries over
// (WindowDock, PaneSection, BuiltinPanels, AgentBrowser.panelId).
pub(crate) const THREADS: &str = "threadbear.threads";
pub(crate) const MAIN: &str = "threadbear.thread";
pub(crate) const HIGHLIGHTS: &str = "threadbear.highlights";
pub(crate) const FILES: &str = "threadbear.files";
pub(crate) const PATCHES: &str = "threadbear.patches";
pub(crate) const BROWSER: &str = crate::agent_browser::BROWSER;
pub(crate) const USAGE: &str = "threadbear.usage";
pub(crate) const TERMINAL: &str = "threadbear.terminal";
/// A project's Live pages, beside its threads (live_pages_list.rs).
pub(crate) const LIVE_PAGES: &str = "threadbear.livepages";
/// Selected project task inspector opened in the right-hand dock beside Highlights.
pub(crate) const TASK_DETAIL: &str = "threadbear.task";
/// The activity bar's other panels (activity_panels.rs), open until Mike
/// closes them.
pub(crate) const UPDATES: &str = "threadbear.updates";
/// Connectors and Runners were panels here until 11 Dec 2026 and are sections
/// of Settings now: a layout saved with one open comes back without it
/// (`make_layout`).
const RETIRED: [&str; 2] = ["threadbear.connectors", "threadbear.runners"];
/// Finish setting up (setup_panel.rs), open until Mike closes it.
pub(crate) const SETUP: &str = "threadbear.setup";
/// The activity bar's panels, which open under the threads list.
const UNDER_THREADS: [&str; 3] = [USAGE, UPDATES, SETUP];

/// How often the settings file is written during a burst of changes.
const SAVE_THROTTLE_MS: i64 = 300;

/// `SidebarMode`: which view the sidebar shows, from the activity bar.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) enum SidebarMode {
    #[default]
    Inbox,
    Tasks,
    Scheduled,
    Projects,
    Librarian,
    /// The Recipes view (recipes.rs).
    Recipes,
    /// The Live pages page (live_pages_list.rs), while the runner keeps the
    /// list.
    LivePages,
    /// The Plugins page (plugins_page.rs), while the runner has it.
    Plugins,
}

impl SidebarMode {
    pub(crate) fn name(self) -> &'static str {
        match self {
            SidebarMode::Inbox => "inbox",
            SidebarMode::Tasks => "tasks",
            SidebarMode::Scheduled => "scheduled",
            SidebarMode::Projects => "projects",
            SidebarMode::Librarian => "librarian",
            SidebarMode::Recipes => "recipes",
            SidebarMode::LivePages => "livepages",
            SidebarMode::Plugins => "plugins",
        }
    }

    /// The view a saved place, a script or a restart names (`name`); the
    /// Inbox for one this build doesn't know.
    pub(crate) fn from_name(name: &str) -> SidebarMode {
        match name {
            "tasks" => SidebarMode::Tasks,
            "scheduled" => SidebarMode::Scheduled,
            "projects" => SidebarMode::Projects,
            "librarian" => SidebarMode::Librarian,
            "recipes" => SidebarMode::Recipes,
            "livepages" => SidebarMode::LivePages,
            "plugins" => SidebarMode::Plugins,
            _ => SidebarMode::Inbox,
        }
    }
}

/// `NavigationPlace`: where the window is, for back and forward. The sub-agent
/// view comes with that feature.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct NavPlace {
    pub(crate) mode: SidebarMode,
    pub(crate) thread: Option<String>,
    /// The mode's page was in the main panel (`scheduledHome` etc.).
    pub(crate) home: bool,
    /// A project's page was (`projectId`).
    pub(crate) project: Option<String>,
    /// Which view inside the project was open (Home, Threads, PullRequests, Tasks, Brief).
    pub(crate) project_subview: crate::projects::ProjectSubView,
    /// Watch Tower vs Cards when `home` is Projects.
    pub(crate) projects_home_mode: crate::projects::ProjectsHomeMode,
    /// The list the Tasks page showed (All tasks, Pressing, a project, a
    /// tag), when it was the page: each list picked is a step of its own.
    pub(crate) task_filter: Option<crate::task_workspace::Filter>,
}

/// How many archives and hibernates ⌘Z can take back, newest first: a run
/// of putting threads away down the Inbox, with room to change your mind
/// about the last few.
pub(crate) const ARCHIVE_UNDO_DEPTH: usize = 7;

/// "Archived" (or "Hibernated") and the thread's name, floating over the
/// main panel with Undo (`ArchivedNote`).
#[derive(Clone, Debug)]
pub(crate) struct ArchivedNote {
    pub(crate) id: u64,
    pub(crate) thread: String,
    pub(crate) title: String,
    pub(crate) was_open: bool,
    /// Put to sleep rather than archived: Undo wakes it.
    pub(crate) hibernated: bool,
}

/// Next Inbox Thread, or Next Thread That Needs You, with nowhere to go
/// (`InboxEndNote`).
#[derive(Clone, Copy, Debug)]
pub(crate) struct InboxEndNote {
    pub(crate) id: u64,
    pub(crate) why: InboxEnd,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InboxEnd {
    /// Past the Inbox's last thread.
    End,
    /// Nothing in the Inbox.
    Empty,
    /// No thread waits on an answer.
    NoneWaiting,
    /// Only the open one does.
    OnlyThisWaits,
    /// None of the threads the search lists does.
    NoneInSearch,
}

impl InboxEnd {
    pub(crate) fn words(self) -> (&'static str, &'static str) {
        match self {
            Self::End => ("That's the end of the inbox", "You're all caught up"),
            Self::Empty => ("Inbox clear", "Nothing's waiting on you"),
            Self::NoneWaiting => ("You're all caught up", "Nothing's waiting on you"),
            Self::OnlyThisWaits => ("This is the last one", "Nothing else is waiting on you"),
            Self::NoneInSearch => ("Nothing more in this search", "Clear it to look everywhere"),
        }
    }

    /// Its name in the dump.
    #[cfg(feature = "automation")]
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::End => "end",
            Self::Empty => "empty",
            Self::NoneWaiting => "none-waiting",
            Self::OnlyThisWaits => "only-this-waits",
            Self::NoneInSearch => "none-in-search",
        }
    }
}

/// Swift's `WindowDock.defaultLayout`: the sidebar without a title, the
/// thread, and Highlights, side by side.
pub(crate) fn default_layout() -> DockLayout {
    let group =
        |id: &str, panel: &str| DockNode::Group(DockGroup::new(id, vec![panel.to_string()], None));
    let root = DockNode::Split(DockSplit::new(
        "window",
        SplitAxis::Horizontal,
        vec![
            group("sidebar", THREADS),
            group("main", MAIN),
            group("pane", HIGHLIGHTS),
        ],
        Some(vec![0.29, 0.47, 0.24]),
    ));
    DockLayout::new(root, [THREADS.to_string()], vec![])
}

/// The saved layout, or the default; without the main panel there's nowhere
/// to type, so one saved that way gets it back (`makeController`).
pub(crate) fn make_layout(saved: Option<&Value>) -> DockLayout {
    let mut layout = saved
        .and_then(|v| serde_json::from_value::<DockLayout>(v.clone()).ok())
        .unwrap_or_else(default_layout);
    for panel in RETIRED {
        if layout.contains(panel) {
            layout.close(panel);
        }
    }
    if !layout.contains(MAIN) {
        layout.add(MAIN, DockDrop::window(DockEdge::Right));
    }
    layout
}

/// The `DockOptions` for this window, as `RootView.options` makes them: the
/// bars are the window's title bar, with room for the traffic lights in the
/// top-left panel's bar (the activity bar has the first of them, its width).
/// `settings` is the app's, for the switches in Settings that change the dock.
pub(crate) fn dock_options(
    app: WeakEntity<Threadbear>,
    settings: &crate::settings::Settings,
    cx: &App,
) -> DockOptions {
    let traffic_lights = if cfg!(target_os = "macos") {
        (78. - f32::from(px(crate::rails::BAR_WIDTH))).max(0.)
    } else {
        0.
    };
    DockOptions {
        header_height: f32::from(px(crate::header::HEADER_HEIGHT)),
        title_size: f32::from(px(style::size::LABEL)),
        traffic_lights,
        corner_moves_window: true,
        bars_move_window: true,
        background_moves_panel: settings.panel_background_drag(),
        accent: Some(style::control_accent(cx)),
        window_content: None,
        prepare_window: None,
        // A panel's window of its own in front counts as Mike looking, as
        // the main window does (`Threadbear::looking_changed`). Going, it's
        // only noted: that can come in the middle of the app's own update.
        window_activation: Some(std::rc::Rc::new(
            move |active: bool, window: &mut Window, cx: &mut App| {
                // A script's click in that window isn't Mike looking.
                if active && crate::thread::input_is_scripted() {
                    return;
                }
                let key = crate::thread::window_key(window);
                match app.upgrade() {
                    Some(app) if active => {
                        app.update(cx, |app, cx| app.looking_changed(key, true, cx))
                    }
                    _ => crate::thread::set_looking(key, active),
                }
            },
        )),
    }
}

/// What each panel shows and is called: the seam BearDock draws through
/// (Swift's `DockContent` in `WindowDock`).
pub(crate) struct Panels {
    pub(crate) app: WeakEntity<Threadbear>,
}

impl DockContent for Panels {
    fn title(&self, panel: &str, cx: &App) -> SharedString {
        self.app
            .upgrade()
            .map(|a| SharedString::from(a.read(cx).panel_title(panel, cx)))
            .unwrap_or_default()
    }

    fn icon(&self, panel: &str, _window: &mut Window, cx: &mut App) -> Option<AnyElement> {
        let color = cx.theme().muted_foreground;
        if let Some(app) = self.app.upgrade() {
            let t = app.read(cx);
            if let Some(pr_icon) = t.pr_panel_icon(panel, cx) {
                return Some(pr_icon);
            }
            if let Some(file_icon) = t.file_panel_icon(panel, cx) {
                return Some(file_icon);
            }
            if let Some(folder_icon) = t.folder_panel_icon(panel, cx) {
                return Some(folder_icon);
            }
            if let Some(review_icon) = t.review_panel_icon(panel, cx) {
                return Some(review_icon);
            }
        }
        if let Some(symbol) = panel_symbol(panel) {
            return Some(
                icons::symbol(symbol)
                    .with_size(px(13.))
                    .text_color(color)
                    .into_any_element(),
            );
        }
        // A patch's panel: its own picture or symbol, as on the rail.
        let (found, thread) = self.patch_panel(panel, cx)?;
        let symbol = threadbear_core::highlights::panel_symbol(&found).to_owned();
        let icon = crate::patch_icons::patch_icon(
            found.icon_file.as_deref(),
            &symbol,
            13.,
            Some(color),
            thread.is_remote(),
        );
        // A pinned one has a pin before it (pinned_panels.rs).
        Some(if crate::pinned_panels::pinned(panel).is_some() {
            crate::pinned_panels::tab_icon(icon, cx)
        } else {
            icon
        })
    }

    fn badge(&self, panel: &str, _window: &mut Window, cx: &mut App) -> Option<AnyElement> {
        // Where a patch's panel came from, over its icon's corner, smaller
        // than the rail's (`PanelOriginBadge(side: 11)` on a tab).
        let (found, thread) = self.patch_panel(panel, cx)?;
        let origin = threadbear_core::highlights::PanelOrigin::of_panel(&found, &thread.patches());
        let icons = self.app.upgrade()?.read(cx).sidebar.project_icons.clone();
        crate::patch_icons::origin_badge(
            &origin,
            crate::patch_icons::project_mark(&origin, &thread, &icons),
            10.,
            cx,
        )
    }

    fn view(&self, panel: &str, ghost: bool, window: &mut Window, cx: &mut App) -> AnyElement {
        match self.app.upgrade() {
            Some(app) => app.update(cx, |t, cx| t.panel_view(panel, ghost, window, cx)),
            None => div().into_any_element(),
        }
    }

    fn header(&self, panel: &str, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
        let app = self.app.upgrade()?;
        // A thread in a panel of its own has its title line too (thread_panels.rs).
        if crate::thread_panels::pinned_thread(panel).is_some() {
            return app.update(cx, |t, cx| t.thread_panel_header(panel, cx));
        }
        if panel != MAIN {
            return None;
        }
        Some(app.update(cx, |t, cx| t.render_header_title(window, cx)))
    }

    fn header_fills(&self, panel: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        app.read(cx).header_is_renaming(panel)
    }

    fn accessory(&self, panel: &str, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
        let app = self.app.upgrade()?;
        // A thread in a panel of its own: its Share and ... menu (thread_panels.rs).
        if crate::thread_panels::pinned_thread(panel).is_some() {
            return app.update(cx, |t, cx| t.thread_panel_buttons(panel, cx));
        }
        // A GitHub PR panel: Refresh and Open on GitHub (pr_view.rs).
        if let Some(url) = threadbear_core::pull_requests::panel_url(panel) {
            return app.update(cx, |t, cx| t.pr_panel_buttons(url, cx));
        }
        // A file panel: Markdown view or Edit/Done, Reveal, Open (files.rs).
        if threadbear_core::highlights::file_panel_path(panel).is_some() {
            return app.update(cx, |t, cx| t.file_panel_buttons(panel, cx));
        }
        // A folder panel: Back (when drilled in), List/Icons, Open in Finder (folders.rs).
        if threadbear_core::highlights::folder_panel_path(panel).is_some() {
            return app.update(cx, |t, cx| t.folder_panel_buttons(panel, cx));
        }
        // A review beside its thread: the agent's marks, and its window
        // (review_window/pane.rs).
        if crate::review_window::review_panel_thread(panel).is_some() {
            return app.update(cx, |t, cx| t.review_panel_buttons(panel, cx));
        }
        // The Usage panel: its settings in a menu (usage.rs).
        if panel == USAGE {
            return app.update(cx, |t, cx| t.usage_panel_buttons(cx));
        }
        if panel != MAIN {
            // A web panel's Back, Reload and Open in browser (web_panels.rs).
            return app.update(cx, |t, cx| crate::web_panels::bar_buttons(t, panel, cx));
        }
        Some(app.update(cx, |t, cx| t.render_header_buttons(window, cx)))
    }

    fn closable(&self, panel: &str, _cx: &App) -> bool {
        panel != MAIN
    }

    fn is_pinned(&self, panel: &str) -> bool {
        crate::pinned_panels::pinned(panel).is_some()
    }

    fn available(&self, panel: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return true;
        };
        app.read(cx).panel_available(panel, cx)
    }

    /// Pin on a thread's patch panel, Unpin on a pinned one (pinned_panels.rs).
    fn menu_items(&self, panel: &str, cx: &App) -> Vec<threadbear_dock::DockMenuItem> {
        let Some(app) = self.app.upgrade() else {
            return vec![];
        };
        let Some(label) = app.read(cx).pin_menu_label(panel) else {
            return vec![];
        };
        let icon = if label == "Unpin" {
            gpui_kit::assets::IconName::PinOff
        } else {
            gpui_kit::assets::IconName::Pin
        };
        let (weak, panel) = (self.app.clone(), panel.to_owned());
        vec![threadbear_dock::DockMenuItem {
            label: label.into(),
            icon: Some(icon),
            on_click: std::rc::Rc::new(move |_, cx| {
                weak.update(cx, |t, cx| t.choose_pin_menu(&panel, cx)).ok();
            }),
        }]
    }

    /// A pinned panel's tab says whose it is; a PR, file or folder panel's
    /// names what it points at.
    fn tip(&self, panel: &str, cx: &App) -> Option<SharedString> {
        let app = self.app.upgrade()?;
        let t = app.read(cx);
        t.pinned_tip(panel)
            .or_else(|| t.pr_panel_tip(panel, cx))
            .or_else(|| t.file_panel_tip(panel, cx))
            .or_else(|| t.folder_panel_tip(panel, cx))
            .map(SharedString::from)
    }
}

/// `WindowDock.symbol(of:)`: the icon on a panel's tab.
impl Panels {
    /// The open thread's patch panel with this id, and the thread.
    fn patch_panel(
        &self,
        panel: &str,
        cx: &App,
    ) -> Option<(threadbear_core::highlights::Panel, ThreadSummary)> {
        let app = self.app.upgrade()?;
        // A pinned panel's is its own thread's (pinned_panels.rs).
        if crate::pinned_panels::pinned(panel).is_some() {
            let (thread, found) = app.read(cx).pinned_owner(panel)?;
            return Some((found, thread));
        }
        let thread = app.read(cx).pane_thread()?;
        let found = thread.panels().into_iter().find(|p| p.id == panel)?;
        Some((found, thread))
    }
}

fn panel_symbol(panel: &str) -> Option<&'static str> {
    Some(match panel {
        THREADS => "bubble.left.and.bubble.right",
        MAIN => "text.alignleft",
        USAGE => "gauge.with.dots.needle.33percent",
        UPDATES => "arrow.down.circle",
        SETUP => "checklist",
        TERMINAL => "terminal",
        TASK_DETAIL => "checklist",
        HIGHLIGHTS => "pin",
        FILES => "folder",
        BROWSER => "globe",
        LIVE_PAGES => "macwindow",
        PATCHES => "square.dashed",
        // A thread in a panel of its own, as the main panel's.
        _ if crate::thread_panels::pinned_thread(panel).is_some() => "text.alignleft",
        _ => return None,
    })
}

// The commands: one per menu item or key, each with the action GPUI dispatches.
// The macro keeps the action, the Swift ShortcutCommand and the handler in one
// line per command.
actions!(
    threadbear,
    [
        NewThread,
        NewTask,
        NewTab,
        ArchiveThread,
        PickHibernateTime,
        WakeWhenPrompt,
        StopTurn,
        CopyTranscript,
        GoBack,
        GoForward,
        NextInboxThread,
        NextNeedingYou,
        OpenAnything,
        OpenAnythingAlso,
        OpenAnythingPalette,
        FocusMessageBox,
        ShowInbox,
        ShowScheduled,
        ShowProjects,
        ShowLibrarian,
        ShowRecipes,
        ShowLivePages,
        ShowPlugins,
        ShowHibernating,
        ShowArchived,
        OpenSettings,
        ZoomIn,
        ZoomOut,
        ActualSize,
        ToggleThreads,
        ToggleThreadsAlso,
        TogglePanels,
        ToggleTerminal,
        ToggleTerminalAlso,
        ResetPanelLayout,
        CollapseThreads,
        ToggleSidebarPanels,
        AttachFiles,
        FindInThread,
        ToggleFrameRate,
        AboutApp,
        RestartToUpdate,
        RestartApp,
        TakeTheTour,
        SetUpThreadbear,
        FinishSettingUp,
        HibernateHour,
        HibernateEvening,
        HibernateTomorrow,
        HibernateMonday,
        HibernateCustom,
        HibernateRestart,
        QuitApp,
        HideApp,
        HideOtherApps,
        ShowAllApps,
        MinimizeWindow,
        ZoomWindow,
        BringAllToFront,
        CloseWindow,
    ]
);

macro_rules! commands {
    ($(($variant:ident, $action:ident, $shortcut:expr)),* $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub(crate) enum Command { $($variant),* }

        impl Command {
            pub(crate) const ALL: &'static [Command] = &[$(Command::$variant),*];

            /// The action GPUI dispatches for this command, for the menu bar.
            fn action(self) -> Box<dyn Action> {
                match self { $(Command::$variant => Box::new($action)),* }
            }

            fn binding(self, chord: &str) -> KeyBinding {
                let chord = leak(chord);
                // No context: a binding with no context wins at any depth, so
                // these keys always do their menu command (as a Mac app's
                // menu key equivalents do), even in the composer, where a
                // text field's own binding for ⌘[ or ⌥⌘↓ would otherwise take
                // the key first.
                match self { $(Command::$variant => KeyBinding::new(chord, $action, None)),* }
            }

            /// The shortcut this command's key comes from, if it has one.
            pub(crate) fn shortcut(self) -> Option<ShortcutCommand> {
                match self { $(Command::$variant => $shortcut),* }
            }
        }

        fn register_commands(root: Stateful<Div>, cx: &mut Context<Threadbear>) -> Stateful<Div> {
            // From the menu bar or a key: noted in the activity log as the
            // menu item it is (activity.rs), then run.
            root $(.on_action(cx.listener(|this, _: &$action, window, cx| this.command_chosen(Command::$variant, window, cx))))*
        }
    };
}

commands!(
    (NewThread, NewThread, Some(ShortcutCommand::NewThread)),
    (NewTask, NewTask, Some(ShortcutCommand::NewTask)),
    (NewTab, NewTab, Some(ShortcutCommand::NewTab)),
    (Archive, ArchiveThread, Some(ShortcutCommand::Archive)),
    (
        Hibernate,
        PickHibernateTime,
        Some(ShortcutCommand::Hibernate)
    ),
    (WakeWhen, WakeWhenPrompt, None),
    (Stop, StopTurn, Some(ShortcutCommand::Stop)),
    (
        CopyTranscript,
        CopyTranscript,
        Some(ShortcutCommand::CopyTranscript)
    ),
    (Back, GoBack, Some(ShortcutCommand::Back)),
    (Forward, GoForward, Some(ShortcutCommand::Forward)),
    (
        NextInboxThread,
        NextInboxThread,
        Some(ShortcutCommand::NextInboxThread)
    ),
    (
        NextNeedingYou,
        NextNeedingYou,
        Some(ShortcutCommand::NextNeedingYou)
    ),
    (
        OpenAnything,
        OpenAnything,
        Some(ShortcutCommand::OpenAnything)
    ),
    // ⌘P: the same box from a second key, with no menu item of its own.
    (
        OpenAnythingAlso,
        OpenAnythingAlso,
        Some(ShortcutCommand::OpenAnythingAlso)
    ),
    // ⇧⌘P: the same box again, as VS Code's Command Palette, no menu item.
    (
        OpenAnythingPalette,
        OpenAnythingPalette,
        Some(ShortcutCommand::OpenAnythingPalette)
    ),
    (
        FocusMessageBox,
        FocusMessageBox,
        Some(ShortcutCommand::FocusMessageBox)
    ),
    (ShowInbox, ShowInbox, Some(ShortcutCommand::ShowInbox)),
    (
        ShowScheduled,
        ShowScheduled,
        Some(ShortcutCommand::ShowScheduled)
    ),
    (
        ShowProjects,
        ShowProjects,
        Some(ShortcutCommand::ShowProjects)
    ),
    (
        ShowLibrarian,
        ShowLibrarian,
        Some(ShortcutCommand::ShowLibrarian)
    ),
    (ShowRecipes, ShowRecipes, Some(ShortcutCommand::ShowRecipes)),
    (
        ShowLivePages,
        ShowLivePages,
        Some(ShortcutCommand::ShowLivePages)
    ),
    (ShowPlugins, ShowPlugins, Some(ShortcutCommand::ShowPlugins)),
    (
        ShowHibernating,
        ShowHibernating,
        Some(ShortcutCommand::ShowHibernating)
    ),
    (
        ShowArchived,
        ShowArchived,
        Some(ShortcutCommand::ShowArchived)
    ),
    (Settings, OpenSettings, Some(ShortcutCommand::Settings)),
    (ZoomIn, ZoomIn, Some(ShortcutCommand::ZoomIn)),
    (ZoomOut, ZoomOut, Some(ShortcutCommand::ZoomOut)),
    (ActualSize, ActualSize, Some(ShortcutCommand::ActualSize)),
    (
        ToggleThreads,
        ToggleThreads,
        Some(ShortcutCommand::ToggleThreads)
    ),
    // ⌘B: the Threads list from a second key, VS Code's, no menu item.
    (
        ToggleThreadsAlso,
        ToggleThreadsAlso,
        Some(ShortcutCommand::ToggleThreadsAlso)
    ),
    (
        TogglePanels,
        TogglePanels,
        Some(ShortcutCommand::TogglePanels)
    ),
    (
        ToggleTerminal,
        ToggleTerminal,
        Some(ShortcutCommand::ToggleTerminal)
    ),
    // ⌘`: the Terminal from a second key, with no menu item of its own.
    (
        ToggleTerminalAlso,
        ToggleTerminalAlso,
        Some(ShortcutCommand::ToggleTerminalAlso)
    ),
    (
        ResetPanelLayout,
        ResetPanelLayout,
        Some(ShortcutCommand::ResetPanelLayout)
    ),
    (
        CollapseThreads,
        CollapseThreads,
        Some(ShortcutCommand::CollapseThreads)
    ),
    (
        ToggleSidebarPanels,
        ToggleSidebarPanels,
        Some(ShortcutCommand::ToggleSidebarPanels)
    ),
    (AttachFiles, AttachFiles, Some(ShortcutCommand::AttachFiles)),
    (
        FindInThread,
        FindInThread,
        Some(ShortcutCommand::FindInThread)
    ),
    (ToggleFrameRate, ToggleFrameRate, None),
    (About, AboutApp, None),
    (RestartToUpdate, RestartToUpdate, None),
    // No menu item: a web panel's Try again after Chromium failed to start.
    (RestartApp, RestartApp, None),
    (TakeTheTour, TakeTheTour, None),
    (SetUpThreadbear, SetUpThreadbear, None),
    (FinishSettingUp, FinishSettingUp, None),
    (HibernateHour, HibernateHour, None),
    (HibernateEvening, HibernateEvening, None),
    (HibernateTomorrow, HibernateTomorrow, None),
    (HibernateMonday, HibernateMonday, None),
    (HibernateCustom, HibernateCustom, None),
    (HibernateRestart, HibernateRestart, None),
    (Quit, QuitApp, None),
    (Hide, HideApp, None),
    (HideOthers, HideOtherApps, None),
    (ShowAll, ShowAllApps, None),
    (Minimize, MinimizeWindow, None),
    (Zoom, ZoomWindow, None),
    (BringAllToFront, BringAllToFront, None),
    (Close, CloseWindow, None),
);

/// Every Mac app's own keys (the standard app, File and Window menus),
/// whatever shortcuts.json says: ⌘Q quits, ⌘H hides, ⌥⌘H hides the rest,
/// ⌘W closes the window in front, ⌘M minimizes. Elsewhere Control-Q quits,
/// as apps there do.
/// How the menu shows a standard key (`standard_keys`).
fn standard_key_display(command: Command) -> Option<&'static str> {
    let mac = cfg!(target_os = "macos");
    match command {
        Command::Quit => Some(if mac { "⌘Q" } else { "Ctrl+Q" }),
        Command::Hide if mac => Some("⌘H"),
        Command::HideOthers if mac => Some("⌥⌘H"),
        Command::Close if mac => Some("⌘W"),
        Command::Minimize if mac => Some("⌘M"),
        _ => None,
    }
}

fn standard_keys() -> Vec<(&'static str, Command)> {
    if cfg!(target_os = "macos") {
        vec![
            ("cmd-q", Command::Quit),
            ("cmd-h", Command::Hide),
            ("alt-cmd-h", Command::HideOthers),
            ("cmd-w", Command::Close),
            ("cmd-m", Command::Minimize),
        ]
    } else {
        vec![("ctrl-q", Command::Quit)]
    }
}

impl Threadbear {
    pub(crate) fn panel_title(&self, panel: &str, cx: &App) -> String {
        if let Some(title) = self
            .thread_panel_title(panel)
            .or_else(|| self.pinned_title(panel))
            .or_else(|| self.pr_panel_title(panel))
            .or_else(|| self.file_panel_title(panel, cx))
            .or_else(|| self.folder_panel_title(panel, cx))
            .or_else(|| self.review_panel_title(panel, cx))
        {
            return title;
        }
        match panel {
            THREADS => "Threads".into(),
            MAIN => self.main_panel_title(),
            USAGE => "Usage".into(),
            UPDATES => "Updates".into(),
            SETUP => "Finish setting up".into(),
            TERMINAL => "Terminal".into(),
            TASK_DETAIL => self
                .active_task_detail()
                .map(|t| format!("Task #{}", t.number))
                .unwrap_or_else(|| "Task".into()),
            HIGHLIGHTS => "Highlights".into(),
            FILES => "Files".into(),
            BROWSER => "Browser".into(),
            LIVE_PAGES => threadbear_core::live_pages::TITLE.into(),
            PATCHES => "Patches".into(),
            _ => {
                let titled = |t: &ThreadSummary| {
                    t.panels
                        .iter()
                        .flatten()
                        .find(|p| p["id"].as_str() == Some(panel))
                        .and_then(|p| p["title"].as_str())
                        .map(String::from)
                };
                // With no thread open it's still called what it was in
                // whichever has it, never by its id.
                self.pane_thread()
                    .as_ref()
                    .and_then(titled)
                    .or_else(|| self.threads.values().find_map(|t| titled(t)))
                    .unwrap_or_else(|| "Panel".to_string())
            }
        }
    }

    /// `WindowDock.title(of: .main)` and the window's own title.
    pub(crate) fn main_panel_title(&self) -> String {
        if let Some(project) = self.open_project() {
            return project.title.clone();
        }
        match self.home_page().unwrap_or(SidebarMode::Inbox) {
            SidebarMode::Projects => "Projects".into(),
            SidebarMode::Librarian => "Librarian".into(),
            SidebarMode::Recipes => "Recipes".into(),
            SidebarMode::Tasks => "Tasks".into(),
            SidebarMode::LivePages => threadbear_core::live_pages::TITLE.into(),
            SidebarMode::Plugins => threadbear_core::plugins_page::TITLE.into(),
            SidebarMode::Scheduled => "Scheduled".into(),
            SidebarMode::Inbox => match self.open_thread() {
                Some(t) if t.title.is_empty() => "Untitled".into(),
                Some(t) => t.title.clone(),
                None => "New thread".into(),
            },
        }
    }

    pub(crate) fn open_thread(&self) -> Option<&ThreadSummary> {
        self.selected
            .as_ref()
            .and_then(|id| self.threads.get(id))
            .map(|t| &**t)
    }

    /// `WindowDock.section(_:)` != nil: a pane section's panel, not the
    /// sidebar, the main panel, one of the activity bar's panels, a thread
    /// in a panel of its own or a PR panel.
    pub(crate) fn is_pane_section(panel: &str) -> bool {
        !matches!(
            panel,
            THREADS | MAIN | USAGE | UPDATES | SETUP | TERMINAL | TASK_DETAIL
        ) && crate::thread_panels::pinned_thread(panel).is_none()
            && crate::pinned_panels::pinned(panel).is_none()
            && threadbear_core::pull_requests::panel_url(panel).is_none()
            && !threadbear_core::highlights::is_preview_panel(panel)
            && crate::review_window::review_panel_thread(panel).is_none()
    }

    /// `available` in `RootView.content`: Highlights, Files and a thread's own
    /// panels for a thread that has them; the rest always.
    pub(crate) fn panel_available(&self, panel: &str, cx: &App) -> bool {
        // Folded away with ⌘/: the main panel takes its room, and it comes
        // back at the same width (thread_panels.rs).
        if panel == THREADS {
            return !self.threads_collapsed();
        }
        // A thread's own panel while there's such a thread: one deleted on
        // another machine leaves it nothing to show.
        if let Some(id) = crate::thread_panels::pinned_thread(panel) {
            return self.threads.contains_key(id);
        }
        // A pinned panel while its thread has the panel, whichever is picked
        // (pinned_panels.rs).
        if crate::pinned_panels::pinned(panel).is_some() {
            return self.pinned_owner(panel).is_some();
        }
        // A review's panel while its thread has one open beside it: one left
        // in a saved layout by a quit has nothing to show.
        if let Some(thread) = crate::review_window::review_panel_thread(panel) {
            return crate::review_window::review_pane_is_open(thread, cx);
        }
        if panel == TASK_DETAIL {
            return self.active_task_detail().is_some();
        }
        // GitHub PR, file and folder panels are always available while open in the dock.
        if threadbear_core::pull_requests::panel_url(panel).is_some()
            || threadbear_core::highlights::is_preview_panel(panel)
        {
            return true;
        }
        if !Self::is_pane_section(panel) {
            return true;
        }
        // A project page has only its folders' panels.
        let project_page = self.projects.open.is_some();
        let Some(thread) = self.pane_thread() else {
            return !project_page;
        };
        match panel {
            HIGHLIGHTS | FILES => !project_page,
            // While BrowserBear is on this Mac, as the rail's button.
            BROWSER => !project_page && self.browser_rail(&thread.id, cx).is_some(),
            // While the thread's in a project with a page, as the rail's button.
            LIVE_PAGES => self.live_pages_panel_count() > 0,
            PATCHES => thread.patches.as_ref().is_some_and(|p| !p.is_empty()),
            other => thread
                .panels
                .iter()
                .flatten()
                .any(|p| p["id"].as_str() == Some(other)),
        }
    }

    fn is_panel_showing(&self, panel: &str, cx: &App) -> bool {
        self.dock.read(cx).is_showing(panel)
    }

    /// The pane sections open in the dock, in layout order (`openPanes`),
    /// along with pinned panels and per-thread PR/file/folder panels that sit
    /// among them.
    pub(crate) fn open_panes(&self, cx: &App) -> Vec<String> {
        self.dock
            .read(cx)
            .layout()
            .panels()
            .into_iter()
            .filter(|p| {
                Self::is_pane_section(p)
                    || crate::pinned_panels::pinned(p).is_some()
                    || self.thread_panels.thread_tabs.contains_key(p)
            })
            .collect()
    }

    /// Shows a section's panel, beside another pane section if one's open,
    /// else down the right of the window (`showPane`).
    pub(crate) fn show_pane(&mut self, panel: &str, cx: &mut Context<Self>) {
        let near = self.open_panes(cx);
        let near_refs: Vec<&str> = near.iter().map(String::as_str).collect();
        self.dock.update(cx, |m, cx| {
            m.show(panel, &near_refs, DockDrop::window(DockEdge::Right), cx)
        });
    }

    /// A rail button, VS Code's way: closes the section's panel if it's
    /// showing, else brings it up (`clickRail`).
    pub(crate) fn click_rail(&mut self, panel: &str, cx: &mut Context<Self>) {
        // The thread's own panel is pinned: that's it, brought to the front
        // rather than a second copy opened. Unpin is how it goes.
        if let Some(pin) = self
            .own_pin(panel, cx)
            .filter(|_| !self.is_panel_showing(panel, cx))
        {
            self.dock.update(cx, |m, cx| m.select(&pin, cx));
            return;
        }
        if self.is_panel_showing(panel, cx) {
            self.dock.update(cx, |m, cx| m.close(panel, cx));
        } else {
            self.show_pane(panel, cx);
        }
    }

    /// One of the activity bar's panels (Usage, Updates, Finish setting up):
    /// as a tab beside another of them if one's open, else under the threads
    /// list (`setShownUnderThreads`).
    pub(crate) fn toggle_under_threads(&mut self, panel: &str, cx: &mut Context<Self>) {
        if self.is_panel_showing(panel, cx) {
            self.dock.update(cx, |m, cx| m.close(panel, cx));
            return;
        }
        self.show_under_threads(panel, cx);
    }

    fn show_under_threads(&mut self, panel: &str, cx: &mut Context<Self>) {
        let under = self
            .dock
            .read(cx)
            .layout()
            .group_containing(THREADS)
            .map(|g| DockDrop::edge(g.id, DockEdge::Bottom))
            .unwrap_or(DockDrop::window(DockEdge::Left));
        let near: Vec<&str> = UNDER_THREADS.into_iter().filter(|p| *p != panel).collect();
        self.dock
            .update(cx, |m, cx| m.show(panel, &near, under, cx));
    }

    /// The activity bar's panels that are open, wherever they are.
    fn open_sidebar_panels(&self, cx: &App) -> Vec<String> {
        let layout = self.dock.read(cx).layout();
        UNDER_THREADS
            .into_iter()
            .filter(|p| layout.contains(p))
            .map(String::from)
            .collect()
    }

    /// View > Hide or Show Sidebar Panels, greyed out with none open or to
    /// bring back.
    fn sidebar_panels_item(&self, cx: &App) -> MenuEntry {
        let shown = !self.open_sidebar_panels(cx).is_empty();
        let title = if shown {
            "Hide Sidebar Panels"
        } else {
            "Show Sidebar Panels"
        };
        MenuEntry::item(title, Command::ToggleSidebarPanels)
            .enabled(shown || !self.hidden_sidebar_panels.is_empty())
    }

    /// ⇧⌘B (Wayne, 22 Nov): closes the activity bar's panels that are open,
    /// remembered, and brings the same ones back under the threads list, as
    /// Hide Panels does for the ones beside the thread. The list stays.
    fn toggle_sidebar_panels(&mut self, cx: &mut Context<Self>) {
        let open = self.open_sidebar_panels(cx);
        if open.is_empty() {
            for panel in std::mem::take(&mut self.hidden_sidebar_panels) {
                self.show_under_threads(&panel, cx);
            }
            return;
        }
        // Those in front of their tab group come back last, so each is in
        // front again: two that share a group, brought back in the list's
        // order, left the wrong one on top.
        let (front, behind): (Vec<String>, Vec<String>) = open
            .into_iter()
            .partition(|p| self.activity_panel_showing(p, cx));
        self.dock.update(cx, |m, cx| {
            for panel in behind.iter().chain(&front) {
                m.close(panel, cx);
            }
        });
        self.hidden_sidebar_panels = behind.into_iter().chain(front).collect();
    }

    /// Hide or Show Threads (`toggleThreadsPanel`): closed, or opened down
    /// the left of the window; folded away with ⌘/ counts as hidden.
    fn toggle_threads_panel(&mut self, cx: &mut Context<Self>) {
        let contains = self.dock.read(cx).layout().contains(THREADS);
        if contains && !self.threads_collapsed() {
            self.dock.update(cx, |m, cx| m.close(THREADS, cx));
            return;
        }
        self.set_threads_collapsed(false, cx);
        if !contains {
            self.dock.update(cx, |m, cx| {
                m.open(THREADS, DockDrop::window(DockEdge::Left), cx)
            });
        }
    }

    /// `panelsShown.toggle()`: the pane sections go away, remembered, and
    /// come back as they were (Highlights if none were open).
    fn toggle_panels(&mut self, cx: &mut Context<Self>) {
        let open = self.open_panes(cx);
        if open.is_empty() {
            let panes = if self.hidden_panes.is_empty() {
                vec![HIGHLIGHTS.to_string()]
            } else {
                std::mem::take(&mut self.hidden_panes)
            };
            let hidden_tabs = std::mem::take(&mut self.thread_panels.hidden_thread_tabs);
            for panel in &panes {
                if hidden_tabs.contains(panel) {
                    if let Some(url) = threadbear_core::pull_requests::panel_url(panel) {
                        self.open_pr_panel(url, None, cx);
                        continue;
                    }
                    if threadbear_core::highlights::file_panel_path(panel).is_some() {
                        self.reopen_file_panel(panel, cx);
                        continue;
                    }
                    if threadbear_core::highlights::folder_panel_path(panel).is_some() {
                        self.reopen_folder_panel(panel, cx);
                        continue;
                    }
                    if crate::review_window::review_panel_thread(panel).is_some() {
                        self.reopen_review_panel(panel, cx);
                        continue;
                    }
                }
                self.show_pane(panel, cx);
            }
        } else {
            self.thread_panels.hidden_thread_tabs = open
                .iter()
                .filter(|p| self.thread_panels.thread_tabs.contains_key(*p))
                .cloned()
                .collect();
            self.thread_panels.switching_context = true;
            self.dock.update(cx, |m, cx| {
                for panel in &open {
                    m.close(panel, cx);
                }
            });
            self.thread_panels.switching_context = false;
            self.hidden_panes = open;
        }
    }

    pub(crate) fn reset_panel_layout(&mut self, cx: &mut Context<Self>) {
        self.dock
            .update(cx, |m, cx| m.set_layout(default_layout(), cx));
    }

    /// The layout as persisted to disk: transient per-thread panels (PRs,
    /// files, folders, reviews) are omitted so they don't pile up across
    /// launches, and any temporary review widening is undone in the saved
    /// copy, while panels Mike dragged out stay saved where he put them.
    pub(crate) fn layout_for_save(&self, layout: &DockLayout, cx: &App) -> DockLayout {
        let mut saved = layout.clone();
        for panel in self.thread_panels.thread_tabs.keys() {
            saved.close(panel);
        }
        saved.close(TASK_DETAIL);
        self.restore_review_widths(&mut saved, cx);
        saved
    }

    /// Saves the panel layout (`dock.onChange`), a moment after it last moved:
    /// a divider drag changes it every frame.
    pub(crate) fn dock_layout_changed(&mut self, layout: DockLayout, cx: &mut Context<Self>) {
        crate::activity::panels(crate::activity::showing(&layout));
        // Threads' own panels, per-thread PR/file/folder panels and the main
        // panel's tabs update before saving so dragged-out panels are kept.
        self.thread_panels_layout_changed(&layout, cx);
        self.thread_tabs_layout_changed(&layout, cx);
        self.review_panels_layout_changed(&layout, cx);
        if !self.thread_panels.switching_context
            && self.tasks.active_drawer.is_some()
            && !layout.contains(TASK_DETAIL)
        {
            if let Some((pid, _)) = self.tasks.active_drawer.take() {
                self.tasks.selected.remove(&pid);
            }
        }
        self.settings.saved.dock_layout =
            serde_json::to_value(self.layout_for_save(&layout, cx)).ok();
        self.save_settings_soon(cx);
        // A patch panel come into sight goes in ⌘K's Recent.
        self.note_panels_shown(&layout, cx);
        self.pinned_panels_layout_changed(&layout);
        cx.notify();
    }

    /// Writes the settings file now, or just after a burst of changes (a
    /// divider drag changes the layout every frame): a change on its own is
    /// on disk straight away, so nothing's lost if the app is killed next.
    pub(crate) fn save_settings_soon(&mut self, cx: &mut Context<Self>) {
        let now = crate::now_ms();
        if self.settings_save_task.is_none() && now - self.settings_last_save_ms >= SAVE_THROTTLE_MS
        {
            self.settings_last_save_ms = now;
            self.settings_dirty = false;
            self.settings.save();
            return;
        }
        self.settings_dirty = true;
        if self.settings_save_task.is_some() {
            return;
        }
        self.settings_save_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(SAVE_THROTTLE_MS as u64))
                .await;
            this.update(cx, |this, _| {
                this.settings_save_task = None;
                this.settings_last_save_ms = crate::now_ms();
                if std::mem::take(&mut this.settings_dirty) {
                    this.settings.save();
                }
            })
            .ok();
        }));
    }

    /// The window's frame, whenever it moves or resizes, unless this is a
    /// scripted run: those frames aren't Mike's (`MainWindowFrame.scripted`).
    pub(crate) fn window_frame_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if std::env::var_os("THREADBEAR_AUTOMATION").is_some() {
            return;
        }
        let WindowBounds::Windowed(b) = window.window_bounds() else {
            return;
        };
        self.settings.saved.window_frame = Some(WindowFrame {
            x: f64::from(b.origin.x),
            y: f64::from(b.origin.y),
            width: f64::from(b.size.width),
            height: f64::from(b.size.height),
        });
        self.save_settings_soon(cx);
    }

    /// Folds, section order and the Inbox's sort, saved as they change.
    pub(crate) fn sidebar_settings_changed(&mut self, cx: &mut Context<Self>) {
        self.settings.saved.collapsed_sections =
            Some(self.folded.iter().map(|k| k.to_string()).collect());
        self.settings.set_section_order(&self.sidebar.section_order);
        self.settings.saved.sections_shown =
            (!self.sidebar.choices.is_default()).then(|| self.sidebar.choices.clone());
        self.settings.set_inbox_order(self.sidebar.order);
        self.settings.set_inbox_group(self.sidebar.group);
        let mut open: Vec<String> = self.sidebar.open_groups.iter().cloned().collect();
        open.sort();
        self.settings.saved.expanded_inbox_groups = (!open.is_empty()).then_some(open);
        self.save_settings_soon(cx);
    }

    /// Gives the dock its options again, after the zoom or a setting it
    /// reads changed.
    fn refresh_dock_options(&mut self, cx: &mut Context<Self>) {
        let options = dock_options(cx.entity().downgrade(), &self.settings, cx);
        self.dock_view
            .update(cx, |d, cx| d.set_options(options, cx));
    }

    /// Settings > General's Move panels by their background.
    pub(crate) fn set_panel_background_drag(&mut self, on: bool, cx: &mut Context<Self>) {
        self.settings.saved.panel_background_drag = Some(on);
        self.save_settings_soon(cx);
        self.refresh_dock_options(cx);
    }

    /// Zoom In, Zoom Out, Actual Size (TextZoom): the zoom goes in `style`, so
    /// every `px` in the window scales; the panels' bars and the transcript's
    /// measured rows follow, and it's saved (and `textZoomPercent` is the
    /// setting's name so a Swift import carries it).
    pub(crate) fn set_zoom(&mut self, percent: u32, window: &mut Window, cx: &mut Context<Self>) {
        let percent = zoom::sanitize(Some(percent));
        if percent == style::zoom_percent() {
            return;
        }
        style::set_zoom_percent(percent);
        apply_zoom_to_theme(percent, cx);
        self.refresh_dock_options(cx);
        if let Some(pane) = &self.pane {
            pane.update(cx, |p, cx| p.remeasure_rows(cx));
        }
        self.settings.set_zoom_percent(percent);
        self.save_settings_soon(cx);
        window.refresh();
        cx.notify();
    }

    fn zoom_in(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.set_zoom(zoom::zoom_in(style::zoom_percent()), window, cx);
    }

    fn zoom_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.set_zoom(zoom::zoom_out(style::zoom_percent()), window, cx);
    }

    // Commands.

    pub(crate) fn run_command(
        &mut self,
        command: Command,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match command {
            Command::NewThread => self.new_thread(cx),
            Command::NewTask => self.open_task_capture(window, cx),
            Command::NewTab => self.new_tab(cx),
            // These act on the thread being typed in: one in a panel of its
            // own while its box has the focus, else the main panel's (23 Nov
            // review: ⌘E in a panel's box archived the main panel's thread).
            Command::Archive => {
                if let Some(id) = self.command_thread(window, cx) {
                    self.toggle_archive_of(id, window, cx);
                }
            }
            Command::Hibernate => {
                if let Some(id) = self.command_thread(window, cx) {
                    self.open_pick_time(id, window, cx);
                }
            }
            Command::WakeWhen => {
                if let Some(id) = self.command_thread(window, cx) {
                    self.open_wake_when(id, window, cx);
                }
            }
            // Through the box's own Stop, so the key shows "Stopping…" as a
            // click does (it showed nothing until the turn ended).
            Command::Stop => {
                let pane = self.focused_panel_pane(window, cx).or(self.pane.clone());
                if let Some(composer) = pane
                    .filter(|p| p.read(cx).summary.busy())
                    .map(|p| p.read(cx).composer.clone())
                {
                    composer.update(cx, |c, cx| c.stop(cx));
                }
            }
            Command::CopyTranscript => {
                if let Some(pane) = self.focused_panel_pane(window, cx).or(self.pane.clone()) {
                    pane.update(cx, |p, cx| p.copy_transcript(cx));
                }
            }
            // Only from outside a thread (a thread's pane and a file in the
            // pane take ⌘F themselves): the main panel's thread.
            Command::FindInThread => {
                if let Some(pane) = self.focused_panel_pane(window, cx).or(self.pane.clone()) {
                    pane.update(cx, |p, cx| p.open_find(window, cx));
                }
            }
            Command::Back => self.go_back(window, cx),
            Command::Forward => self.go_forward(window, cx),
            Command::NextInboxThread => self.next_inbox_thread(window, cx),
            Command::NextNeedingYou => self.next_needing_you(window, cx),
            Command::FocusMessageBox => {
                if self.pane.is_none() {
                    self.new_thread.reveal_caret = true;
                    cx.notify();
                }
                if let Some(composer) = self.composer(cx) {
                    composer.update(cx, |c, cx| c.focus(window, cx));
                    crate::web_panels::keyboard_to_app(window);
                }
            }
            Command::OpenAnything | Command::OpenAnythingAlso | Command::OpenAnythingPalette => {
                self.toggle_open_anything(window, cx)
            }
            // Each brings the Threads panel back if ⌘/ folded it away.
            Command::ShowInbox
            | Command::ShowScheduled
            | Command::ShowProjects
            | Command::ShowLibrarian
            | Command::ShowRecipes
            | Command::ShowLivePages
            | Command::ShowPlugins
            | Command::ShowHibernating
            | Command::ShowArchived => {
                // Its key and menu item do nothing when the runner keeps no
                // list (for example a box runner or an older runner).
                if matches!(command, Command::ShowLivePages) && !self.live_pages.on {
                    return;
                }
                // Nor Plugins' while the runner hasn't got the page.
                if matches!(command, Command::ShowPlugins) && !self.plugins_page.on {
                    return;
                }
                self.unfold_threads(cx);
                match command {
                    Command::ShowScheduled => self.set_mode(SidebarMode::Scheduled, cx),
                    Command::ShowProjects => self.set_mode(SidebarMode::Projects, cx),
                    Command::ShowLibrarian => self.set_mode(SidebarMode::Librarian, cx),
                    Command::ShowRecipes => {
                        let page = self.recipes.open.clone();
                        self.show_recipes(page, cx);
                    }
                    Command::ShowLivePages => self.show_live_pages(None, cx),
                    Command::ShowPlugins => self.show_plugins_page(cx),
                    Command::ShowHibernating => {
                        self.peek_section("hibernating");
                        self.show_folded_section("hibernating", cx);
                    }
                    Command::ShowArchived => {
                        self.peek_section("archived");
                        self.show_folded_section("archived", cx);
                    }
                    _ => self.set_mode(SidebarMode::Inbox, cx),
                }
            }
            Command::Settings => self.open_settings(None, cx),
            Command::ZoomIn => self.zoom_in(window, cx),
            Command::ZoomOut => self.zoom_out(window, cx),
            Command::ActualSize => self.set_zoom(zoom::DEFAULT_PERCENT, window, cx),
            Command::ToggleThreads | Command::ToggleThreadsAlso => self.toggle_threads_panel(cx),
            Command::TogglePanels => self.toggle_panels(cx),
            Command::ToggleTerminal | Command::ToggleTerminalAlso => {
                crate::terminal::toggle(self, window, cx)
            }
            Command::ResetPanelLayout => self.reset_panel_layout(cx),
            Command::CollapseThreads => self.toggle_threads_collapsed(cx),
            Command::ToggleSidebarPanels => self.toggle_sidebar_panels(cx),
            // The box of the thread panel being typed in, as the other thread
            // commands go (it went to the main panel's), else the open
            // thread's or the new-thread page's, as "+" does.
            Command::AttachFiles => {
                let composer = self
                    .focused_panel_pane(window, cx)
                    .map(|pane| pane.read(cx).composer.clone())
                    .or_else(|| self.composer(cx));
                if let Some(composer) = composer {
                    // The picker reads this app's SVG preference. Let the
                    // command release its mutable borrow of Threadbear first.
                    window.defer(cx, move |window, cx| {
                        composer.update(cx, |c, cx| c.attach_images(window, cx));
                    });
                }
            }
            Command::ToggleFrameRate => self.toggle_frame_rate(window, cx),
            Command::About => self.show_about(window, cx),
            Command::RestartToUpdate => self.restart_to_update(window, cx),
            Command::RestartApp => self.restart_app(window, cx),
            // Help's replay of the tour can be skipped (tour.rs).
            Command::TakeTheTour => self.tour_start(true, window, cx),
            Command::SetUpThreadbear => self.hello_start(window, cx),
            Command::FinishSettingUp => self.show_setup(cx),
            Command::HibernateHour => self.hibernate_open("hour", window, cx),
            Command::HibernateEvening => self.hibernate_open("evening", window, cx),
            Command::HibernateTomorrow => self.hibernate_open("tomorrow", window, cx),
            Command::HibernateMonday => self.hibernate_open("monday", window, cx),
            Command::HibernateCustom => self.hibernate_open("custom", window, cx),
            Command::HibernateRestart => {
                if let Some(id) = self.command_thread(window, cx) {
                    self.snooze_until_restart(id, window, cx);
                }
            }
            // What's typed goes to disk on the way out (drafts.rs's
            // on_app_quit), once it's been asked (quit_prompt.rs).
            Command::Quit => crate::quit_prompt::quit(
                self.settings.asks_before_quitting(),
                cx.entity().downgrade(),
                cx,
            ),
            Command::Hide => cx.hide(),
            Command::HideOthers => cx.hide_other_apps(),
            Command::ShowAll => cx.unhide_other_apps(),
            Command::Minimize => window.minimize_window(),
            Command::Zoom => threadbear_dock::platform::toggle_zoom(window, cx),
            Command::BringAllToFront => crate::window_menu::bring_all_to_front(cx),
            Command::Close => crate::window_menu::close_window(window, cx),
        }
        self.sync_menus(cx);
    }

    /// ⌘E (`toggleArchive`) and the done card's Archive: archives the
    /// thread, or takes it out of Archived if it's there.
    pub(crate) fn toggle_archive_of(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let archived = self.threads.get(&id).is_some_and(|t| t.is_archived());
        if archived {
            self.unarchive_row(&id, cx);
        } else {
            self.archive_row_sliding(id, window, cx);
        }
    }

    fn hibernate_open(
        &mut self,
        preset: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(id) = self.command_thread(window, cx) else {
            return;
        };
        self.hibernate_preset(id, preset, false, window, cx);
    }

    /// A thread named from outside the list: the Inbox view, with its section
    /// unfolded if it's put away, as a chip in a reply does (`openThread`).
    /// An archived thread past the current page (`archive_limit`) opens without
    /// unfolding Archived or dumping hundreds of rows above it.
    pub(crate) fn reveal_thread(&mut self, id: &str, cx: &mut Context<Self>) {
        let mut reveal = true;
        if let Some(t) = self.threads.get(id) {
            let section = if t.is_archived() {
                Some("archived")
            } else if t.is_starred() {
                None
            } else if t.snoozed(crate::now_ms()) && t.waiting_on_work() {
                Some("running")
            } else if t.snoozed(crate::now_ms()) {
                Some("hibernating")
            } else {
                None
            };
            if section == Some("archived") {
                let searching = !self.search.read(cx).value().trim().is_empty();
                let limit = if self.folded.contains("archived") {
                    threadbear_core::sidebar::ARCHIVE_FIRST
                } else {
                    self.sidebar.archive_limit
                };
                let in_page = self
                    .shown_sections(cx, crate::now_ms())
                    .iter()
                    .find(|s| s.key == "archived")
                    .and_then(|s| s.rows.iter().position(|row| row.id == id))
                    .is_some_and(|idx| searching || idx < limit);
                if in_page {
                    if !searching {
                        self.set_section_folded("archived", false, false, cx);
                    }
                } else {
                    reveal = false;
                }
            } else if let Some(section) = section {
                self.set_section_folded(section, false, false, cx);
            }
        }
        // A nested thread's group opens so its row is there to see.
        self.open_group_of(id, cx);
        self.mode = SidebarMode::Inbox;
        // Its row in view, wherever the list was scrolled to.
        if reveal {
            self.reveal_row(id, cx);
        }
        cx.notify();
    }

    /// Show Hibernating / Show Archived: the inbox view with that section open.
    fn show_folded_section(&mut self, section: &'static str, cx: &mut Context<Self>) {
        self.mode = SidebarMode::Inbox;
        self.set_section_folded(section, false, false, cx);
        self.note_navigation();
        cx.notify();
    }

    /// `app.sidebarMode = ...` and the pages' `showProjects()` etc.: the view
    /// on show, recorded for back and forward.
    /// The Scheduled, Projects and Librarian buttons open their page in the
    /// main panel too (`showSchedules`); picking a thread puts the thread back.
    pub(crate) fn set_mode(&mut self, mode: SidebarMode, cx: &mut Context<Self>) {
        if mode == SidebarMode::Scheduled {
            self.scheduled.detail = None;
        }
        let home = mode != SidebarMode::Inbox;
        // A page of the activity bar's takes a project's page's place
        // (`showProjects`); the Inbox leaves it where it is.
        let closes_project = home && self.projects.open.is_some();
        if self.mode != mode || self.shows_home != home || closes_project {
            if self.mode != mode {
                self.view_switched = Some(std::time::Instant::now());
            }
            self.mode = mode;
            self.shows_home = home;
            if closes_project {
                self.projects.open = None;
            }
            self.note_navigation();
        } else if self.history.current().is_some_and(|now| {
            now.home
                && now.mode == SidebarMode::Tasks
                && now.task_filter != self.place().task_filter
        }) {
            // Still on the Tasks page, but another of its lists.
            self.note_navigation();
        }
        cx.notify();
    }

    /// The page in the main panel in place of the thread, if one is.
    pub(crate) fn home_page(&self) -> Option<SidebarMode> {
        (self.shows_home && self.mode != SidebarMode::Inbox).then_some(self.mode)
    }

    // Back and forward (Navigation.swift).

    pub(crate) fn place(&self) -> NavPlace {
        NavPlace {
            mode: self.mode,
            thread: self.selected.clone(),
            home: self.home_page().is_some(),
            project: self.projects.open.clone(),
            project_subview: if self.projects.open.is_some() {
                self.projects.subview.clone()
            } else {
                crate::projects::ProjectSubView::Home
            },
            projects_home_mode: self.projects.home_mode,
            task_filter: (self.home_page() == Some(SidebarMode::Tasks))
                .then(|| self.tasks.page.filter.clone()),
        }
    }

    /// `noteNavigation`: one step per place the window has been. Not while
    /// Back or Forward is putting a place back: the steps on the way (the
    /// thread opened before its page goes back over it) aren't places, and
    /// recording one cut off the history ahead.
    pub(crate) fn note_navigation(&mut self) {
        self.drop_day_picker_off_page();
        self.drop_stray_icon_picker();
        if self.restoring_place {
            return;
        }
        let place = self.place();
        // The page in place of a thread, as the activity log names it.
        let page = (place.home && place.mode != SidebarMode::Inbox).then(|| place.mode.name());
        crate::activity::view(
            place.mode.name(),
            place.thread.as_deref(),
            self.subagent.as_ref().map(|(_, id)| id.as_str()),
            place.project.as_deref(),
            page,
        );
        // ⌘K's Recent: the thread or project page now in the main panel.
        let recent = match (&place.project, &place.thread) {
            (Some(project), _) => Some(threadbear_core::open_anything::project_key(project)),
            (None, Some(thread)) if !place.home => {
                Some(threadbear_core::open_anything::thread_key(thread))
            }
            _ => None,
        };
        if let Some(key) = recent.filter(|k| self.anything_recent.first() != Some(k)) {
            self.anything_recent =
                threadbear_core::open_anything::used(&key, &self.anything_recent);
            self.settings.saved.open_anything_recent = Some(self.anything_recent.clone());
        }
        self.history.record(place);
    }

    /// A place can be gone back to while what it showed is still there: its
    /// thread, unless a page was over it (the thread behind a page can go).
    pub(crate) fn can_show(&self, place: &NavPlace) -> bool {
        // A merged or deleted project's page is skipped rather than shown empty.
        if let Some(id) = &place.project {
            return self.project(id).is_some();
        }
        place.home
            || place
                .thread
                .as_ref()
                .is_none_or(|id| self.threads.contains_key(id))
    }

    pub(crate) fn can_go_back(&self) -> bool {
        self.history.can_go_back()
    }

    pub(crate) fn can_go_forward(&self) -> bool {
        self.history.can_go_forward()
    }

    pub(crate) fn go_back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let threads = self
            .threads
            .keys()
            .cloned()
            .collect::<std::collections::HashSet<_>>();
        let projects = self
            .projects
            .list
            .iter()
            .map(|p| p.id.clone())
            .collect::<std::collections::HashSet<_>>();
        let can_show = |p: &NavPlace| match &p.project {
            Some(id) => projects.contains(id),
            None => p.home || p.thread.as_ref().is_none_or(|id| threads.contains(id)),
        };
        if let Some(place) = self.history.back(can_show) {
            self.show_place(place, window, cx);
        }
    }

    pub(crate) fn go_forward(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let threads = self
            .threads
            .keys()
            .cloned()
            .collect::<std::collections::HashSet<_>>();
        let projects = self
            .projects
            .list
            .iter()
            .map(|p| p.id.clone())
            .collect::<std::collections::HashSet<_>>();
        let can_show = |p: &NavPlace| match &p.project {
            Some(id) => projects.contains(id),
            None => p.home || p.thread.as_ref().is_none_or(|id| threads.contains(id)),
        };
        if let Some(place) = self.history.forward(can_show) {
            self.show_place(place, window, cx);
        }
    }

    /// Puts the window back at `place`; the history already moved, so the step
    /// this records is where it is now and adds nothing.
    fn show_place(&mut self, place: NavPlace, window: &mut Window, cx: &mut Context<Self>) {
        self.restoring_place = true;
        self.mode = place.mode;
        // A page's thread behind it may have gone since.
        match place.thread.filter(|id| self.threads.contains_key(id)) {
            Some(id) => self.open(id, window, cx),
            None => {
                self.select_none(cx);
            }
        }
        // After the thread: opening one takes a page away.
        self.shows_home = place.home;
        self.projects.home_mode = place.projects_home_mode;
        if let Some(filter) = place.task_filter {
            if self.tasks.page.filter != filter {
                self.drop_pending();
            }
            // A project's list whose project has gone since shows them all.
            self.tasks.page.filter = match filter {
                crate::task_workspace::Filter::Project(id) if self.project(&id).is_none() => {
                    crate::task_workspace::Filter::All
                }
                filter => filter,
            };
        }
        let prev_open = self.projects.open.clone();
        self.projects.open = place.project.filter(|id| self.project(id).is_some());
        self.projects.subview = if let Some(ref pid) = self.projects.open {
            if self.project_tasks_on() {
                if let Some(old_id) = prev_open.filter(|old| old != pid) {
                    self.projects.expanded.remove(&old_id);
                }
                self.projects.expanded.insert(pid.clone());
            }
            match &place.project_subview {
                crate::projects::ProjectSubView::Tasks(Some(list)) => {
                    self.tasks.list_filter.insert(pid.clone(), list.clone());
                }
                crate::projects::ProjectSubView::Tasks(None) => {
                    self.tasks.list_filter.remove(pid);
                }
                crate::projects::ProjectSubView::Threads
                | crate::projects::ProjectSubView::Home
                | crate::projects::ProjectSubView::PullRequests => {}
            }
            place.project_subview
        } else {
            crate::projects::ProjectSubView::Home
        };
        self.restoring_place = false;
        // What's showing is that entry now, even if it couldn't be shown just
        // as it was (the thread behind a page has gone): put in its place,
        // keeping Forward, rather than recorded as somewhere new.
        let now = self.place();
        self.history.settle_current(now);
        self.drop_day_picker_off_page();
        self.drop_stray_icon_picker();
        cx.notify();
    }

    /// Where Back or Forward would go, named for its tooltip (`destination`).
    pub(crate) fn destination(&self, back: bool) -> Option<String> {
        let place = self.history.peek(back, |p| self.can_show(p))?;
        if let Some(project) = place.project.as_deref().and_then(|id| self.project(id)) {
            return Some(match &place.project_subview {
                crate::projects::ProjectSubView::Home => project.title.clone(),
                crate::projects::ProjectSubView::Threads => format!("{} · Threads", project.title),
                crate::projects::ProjectSubView::PullRequests => {
                    format!("{} · Pull Requests", project.title)
                }
                crate::projects::ProjectSubView::Tasks(Some(list)) => {
                    format!("{} · {list}", project.title)
                }
                crate::projects::ProjectSubView::Tasks(None) => {
                    format!("{} · Tasks", project.title)
                }
            });
        }
        // A page is named for itself; otherwise the thread, or the new-thread page.
        let page = place
            .home
            .then_some(place.mode)
            .filter(|m| *m != SidebarMode::Inbox);
        Some(
            match (
                page,
                place.thread.and_then(|id| self.threads.get(&id).cloned()),
            ) {
                (Some(SidebarMode::Scheduled), _) => "Scheduled".to_string(),
                (Some(SidebarMode::Projects), _) => {
                    if self.project_tasks_on()
                        && place.projects_home_mode == crate::projects::ProjectsHomeMode::WatchTower
                    {
                        "Watch Tower".to_string()
                    } else {
                        "Projects".to_string()
                    }
                }
                (Some(SidebarMode::Tasks), _) => match place.task_filter {
                    Some(filter) if filter != crate::task_workspace::Filter::All => {
                        format!("Tasks · {}", filter.label(self))
                    }
                    _ => "Tasks".to_string(),
                },
                (Some(SidebarMode::Recipes), _) => "Recipes".to_string(),
                (Some(SidebarMode::LivePages), _) => "Live pages".to_string(),
                (Some(SidebarMode::Plugins), _) => "Plugins".to_string(),
                (Some(_), _) => "Librarian".to_string(),
                (None, Some(t)) if t.title.is_empty() => "Untitled".to_string(),
                (None, Some(t)) => t.title.clone(),
                (None, None) => "New thread".to_string(),
            },
        )
    }

    /// Next Inbox Thread (⌥⌘↓, `nextInboxThread`): the thread below the open
    /// one in the Inbox, or the Inbox's first; past the last one, a note.
    pub(crate) fn next_inbox_thread(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let now = crate::now_ms();
        let inbox: Vec<String> = self
            .shown_sections(cx, now)
            .iter()
            .find(|s| s.key == "inbox")
            .map(|s| s.rows.iter().map(|t| t.id.clone()).collect())
            .unwrap_or_default();
        let next = match self
            .selected
            .as_ref()
            .and_then(|s| inbox.iter().position(|id| id == s))
        {
            Some(i) => inbox.get(i + 1).cloned(),
            None => inbox.first().cloned(),
        };
        let Some(next) = next else {
            self.archived_note = None;
            let why = if inbox.is_empty() {
                InboxEnd::Empty
            } else {
                InboxEnd::End
            };
            self.show_inbox_end(why, cx);
            return;
        };
        self.inbox_end_note = None;
        self.mode = SidebarMode::Inbox;
        // A folded Inbox has no row to show it by.
        if self.folded.remove("inbox") {
            self.sidebar_settings_changed(cx);
        }
        // Brought into view, as the arrow keys do (`revealSelectionRequests`).
        self.reveal_row(&next, cx);
        // Down the Inbox: in from below, as the down arrow (open_motion.rs).
        self.opening.next = Some(crate::open_motion::Opening::Step(1));
        self.open(next, window, cx);
    }

    /// Next Thread That Needs You (⌥⇧⌘↓, `nextNeedingYou`): the next one down
    /// Starred and the Inbox waiting on an answer, round to the top after the
    /// last, or a note when no other is.
    pub(crate) fn next_needing_you(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let now = crate::now_ms();
        let sections = self.shown_sections(cx, now);
        let nesting = self.shown_nesting(cx, now);
        let mut rows: Vec<&ThreadSummary> = Vec::new();
        for section in sections
            .iter()
            .filter(|s| matches!(s.key, "starred" | "inbox"))
        {
            for row in &section.rows {
                rows.push(row);
                // Threads nested under it have no row in the section.
                if let Some(group) = nesting.as_ref().and_then(|n| n.group(&row.id)) {
                    rows.extend(
                        group
                            .children
                            .iter()
                            .filter_map(|id| self.threads.get(id))
                            .map(|t| &**t),
                    );
                }
            }
        }
        // A page over the main panel: the thread behind it isn't the open one.
        let current = self
            .selected
            .clone()
            .filter(|_| self.home_page().is_none() && self.projects.open.is_none());
        let next = inbox::next_needing_you(&rows, current.as_deref(), now).map(str::to_owned);
        let Some(next) = next else {
            let why = if !self.search.read(cx).value().trim().is_empty() {
                InboxEnd::NoneInSearch
            } else if rows
                .iter()
                .any(|t| Some(&t.id) == current.as_ref() && t.awaits_answer(now))
            {
                InboxEnd::OnlyThisWaits
            } else {
                InboxEnd::NoneWaiting
            };
            self.archived_note = None;
            self.show_inbox_end(why, cx);
            return;
        };
        self.inbox_end_note = None;
        self.mode = SidebarMode::Inbox;
        // Its row shows: its heading, and its group's, unfolded.
        let top = nesting
            .as_ref()
            .and_then(|n| n.top_of(&next))
            .unwrap_or(&next)
            .to_owned();
        let place = sections.iter().find_map(|s| {
            let at = s.rows.iter().position(|t| t.id == top)?;
            Some((s.key, at))
        });
        if let Some((key, at)) = place {
            let mut unfolded = self.folded.remove(key);
            if key == "inbox" {
                let groups = self.shown_inbox_groups(cx, now);
                if let Some(span) = groups
                    .iter()
                    .find(|g| (g.start..g.start + g.len).contains(&at))
                {
                    let fold_key = self.group_fold_key(span);
                    unfolded |= self.sidebar.open_groups.insert(fold_key);
                }
            }
            if unfolded {
                self.sidebar_settings_changed(cx);
            }
        }
        self.reveal_row(&next, cx);
        self.opening.next = Some(crate::open_motion::Opening::Step(1));
        self.open(next, window, cx);
    }

    pub(crate) fn show_inbox_end(&mut self, why: InboxEnd, cx: &mut Context<Self>) {
        self.note_counter += 1;
        let id = self.note_counter;
        self.inbox_end_note = Some(InboxEndNote { id, why });
        // Three seconds, then it goes (`InboxEndToast.shownFor`), unless the
        // pointer's on it.
        let task = cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(Duration::from_secs(3)).await;
            let keep = this.update(cx, |this, cx| {
                if this.inbox_end_note.is_some_and(|n| n.id == id) {
                    if this.toast_hovered {
                        return true;
                    }
                    this.inbox_end_note = None;
                    cx.notify();
                }
                false
            });
            if !matches!(keep, Ok(true)) {
                break;
            }
        });
        self.note_task = Some(task);
        cx.notify();
    }

    pub(crate) fn dismiss_inbox_end(&mut self, cx: &mut Context<Self>) {
        self.inbox_end_note = None;
        cx.notify();
    }

    /// The archived note: six seconds, unless the pointer's on it
    /// (`ArchivedToast.shownFor`).
    pub(crate) fn show_archived_note(
        &mut self,
        thread: String,
        title: String,
        was_open: bool,
        cx: &mut Context<Self>,
    ) {
        self.show_put_away_note(thread, title, was_open, false, cx);
    }

    /// The same note for a thread just hibernated here, from an awake one:
    /// Undo wakes it. One already asleep is only having its time changed,
    /// and waking it would be no undo, so it gets none.
    pub(crate) fn show_hibernated_note(&mut self, thread: &str, cx: &mut Context<Self>) {
        let Some(t) = self.threads.get(thread) else {
            return;
        };
        if t.snoozed(crate::now_ms()) {
            return;
        }
        let (title, was_open) = (t.title.clone(), self.selected.as_deref() == Some(thread));
        self.show_put_away_note(thread.to_owned(), title, was_open, true, cx);
    }

    fn show_put_away_note(
        &mut self,
        thread: String,
        title: String,
        was_open: bool,
        hibernated: bool,
        cx: &mut Context<Self>,
    ) {
        self.note_counter += 1;
        let id = self.note_counter;
        let note = ArchivedNote {
            id,
            thread,
            title,
            was_open,
            hibernated,
        };
        // Newest last, one entry a thread, the oldest dropped past the depth.
        self.archive_history.retain(|n| n.thread != note.thread);
        self.archive_history.push(note.clone());
        let over = self
            .archive_history
            .len()
            .saturating_sub(ARCHIVE_UNDO_DEPTH);
        self.archive_history.drain(..over);
        self.archived_note = Some(note);
        self.toast_swipe = Point::default();
        self.inbox_end_note = None;
        let task = cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(Duration::from_secs(6)).await;
            let keep = this.update(cx, |this, cx| {
                if this.archived_note.as_ref().is_some_and(|n| n.id == id) {
                    if this.toast_hovered {
                        return true;
                    }
                    this.archived_note = None;
                    cx.notify();
                }
                false
            });
            if !matches!(keep, Ok(true)) {
                break;
            }
        });
        self.archived_task = Some(task);
        cx.notify();
    }

    /// The archived note's Undo: back in the inbox, and open again if it was
    /// the one open when it went (`undoArchive`).
    pub(crate) fn undo_archive(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(note) = self.archived_note.take() else {
            return;
        };
        self.archive_history.retain(|n| n.thread != note.thread);
        self.bring_back(note, window, cx);
    }

    /// ⌘Z: the last thread archived or hibernated here that's still away
    /// comes back, as the note's Undo would, then the one before, up to
    /// `ARCHIVE_UNDO_DEPTH`. False with none left, so the key goes on.
    pub(crate) fn undo_last_archive(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        // Ones brought back or deleted some other way since are passed over.
        let now = crate::now_ms();
        while let Some(note) = self.archive_history.pop() {
            let away = self.threads.get(&note.thread).is_some_and(|t| {
                if note.hibernated {
                    t.archived_at.is_none() && t.snoozed(now)
                } else {
                    t.archived_at.is_some()
                }
            });
            if away {
                if self
                    .archived_note
                    .as_ref()
                    .is_some_and(|n| n.thread == note.thread)
                {
                    self.archived_note = None;
                }
                self.bring_back(note, window, cx);
                return true;
            }
        }
        false
    }

    /// Whether ⌘Z is for an archive rather than text: nothing to undo in a
    /// text box, so outside one, or in an empty message box
    /// (where the key lands after an archive opens the next thread). Words
    /// in a box keep the key for themselves.
    ///
    /// Empty isn't enough: a draft cleared by mistake (select all and
    /// delete, or cut) leaves the box empty with the clearing still to undo,
    /// and ⌘Z there has to bring the words back, not a thread. So the box
    /// also has to have no edits to take back (`can_undo`). Sending a message
    /// or opening a thread empties it with `set_value`, which clears that
    /// history, so ⌘Z after either still reaches the archives.
    fn undo_key_is_archive(&self, window: &Window, cx: &App) -> bool {
        if self.archive_history.is_empty() {
            return false;
        }
        let stack = window.context_stack();
        // A terminal panel with the keyboard: its keys are the shell's, and
        // an archive coming back from under it would be a surprise.
        if stack
            .iter()
            .any(|c| c.contains(crate::terminal::KEY_CONTEXT))
        {
            return false;
        }
        let in_text = stack.iter().any(|c| c.contains("Input"));
        if !in_text {
            return true;
        }
        // Whichever message box has the key: the open thread's, a pinned
        // one beside it, or the new thread page's.
        let focused = self
            .composers
            .values()
            .chain(self.new_thread.composer.iter())
            .find(|c| {
                c.read(cx)
                    .input
                    .read(cx)
                    .focus_handle(cx)
                    .is_focused(window)
            });
        focused.is_some_and(|c| {
            let c = c.read(cx);
            !c.holds_anything(cx) && !c.input.read(cx).can_undo()
        })
    }

    fn bring_back(&mut self, note: ArchivedNote, window: &mut Window, cx: &mut Context<Self>) {
        if note.hibernated {
            self.wake_row(&note.thread, cx);
        } else {
            self.unarchive_row(&note.thread, cx);
        }
        if note.was_open {
            self.mode = SidebarMode::Inbox;
            self.open(note.thread, window, cx);
        }
        cx.notify();
    }

    /// The note's x, or a swipe off: gone, but ⌘Z can still bring it back.
    pub(crate) fn dismiss_archived_note(&mut self, cx: &mut Context<Self>) {
        self.archived_note = None;
        self.toast_hovered = false;
        self.toast_swipe = Point::default();
        cx.notify();
    }

    /// A click on the archived note: opens the thread where it now is
    /// (`openArchivedNote`).
    pub(crate) fn open_archived_note(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(note) = self.archived_note.take() else {
            return;
        };
        let section = if note.hibernated {
            "hibernating"
        } else {
            "archived"
        };
        self.show_folded_section(section, cx);
        self.open(note.thread, window, cx);
        cx.notify();
    }

    // Keys and menus.

    /// Applies the shortcuts in force: bindings added for what's new, and a
    /// `NoAction` on what's gone, since GPUI's bindings are additive and
    /// clearing the keymap would lose gpui-kit's own.
    pub(crate) fn apply_shortcuts(&mut self, cx: &mut App) {
        let macos = cfg!(target_os = "macos");
        let mut desired: HashMap<String, Command> = HashMap::new();
        for (chord, command) in standard_keys() {
            desired.insert(chord.to_owned(), command);
        }
        for command in Command::ALL {
            if *command == Command::NewTask && !self.task_workspace_on() {
                continue;
            }
            if let Some(key) = command.shortcut().and_then(|c| self.shortcuts.key(c)) {
                desired.insert(key.chord(macos), *command);
            }
        }
        let mut added = Vec::new();
        for (chord, command) in &desired {
            if self.bound_keys.get(chord) != Some(command) {
                added.push(command.binding(chord));
            }
        }
        for chord in self.bound_keys.keys() {
            if !desired.contains_key(chord) {
                added.push(KeyBinding::new(leak(chord), NoAction, None));
            }
        }
        if !added.is_empty() {
            cx.bind_keys(added);
            // After them, so the terminal's own keys still win there
            // (terminal::own_keys says why).
            cx.bind_keys(crate::terminal::own_keys());
            // And the PR reply box's Bold and Link, which are Toggle Threads
            // and Open Anything everywhere else.
            cx.bind_keys(crate::pr_view::own_keys());
        }
        self.bound_keys = desired;
    }

    /// shortcuts.json changed (or the app just started): the keys in use, the
    /// keymap and the menus' keys follow it. One that won't parse leaves the
    /// keys in use alone: an agent may be halfway through editing it (`load`).
    fn reload_shortcuts(&mut self, text: Option<String>, cx: &mut Context<Self>) {
        self.shortcuts_text = text.clone();
        match text {
            None => self.shortcuts = ShortcutBindings::default(),
            Some(text) => {
                if let Ok(read) = ShortcutBindings::parse(&text) {
                    self.shortcuts = read;
                }
            }
        }
        self.apply_shortcuts(cx);
        self.menu_signature.clear();
        self.sync_menus(cx);
        cx.notify();
    }

    /// Watches shortcuts.json: a change to the file shows straight away, as
    /// the Swift app's DispatchSource watch does. Heard through its folder
    /// (file_watch.rs), which also hears a new file renamed over it; a poll
    /// only where the folder can't be watched, as a 600 ms poll woke an idle
    /// app for nothing.
    pub(crate) fn watch_shortcuts(&mut self, cx: &mut Context<Self>) {
        let path = self
            .settings
            .path()
            .parent()
            .map(|d| d.join("shortcuts.json"))
            .unwrap_or_else(|| "shortcuts.json".into());
        self.reload_shortcuts(std::fs::read_to_string(&path).ok(), cx);
        self.shortcuts_path = Some(path.clone());
        let name = path.file_name().map(std::ffi::OsStr::to_os_string);
        // A link (to a dotfiles folder, say) is changed where it points, which
        // its folder here never hears: that one is still polled.
        let linked = std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink());
        let mut watch = if linked {
            None
        } else {
            crate::file_watch::FolderWatch::new(cx, move |this: &mut Threadbear, _, paths, cx| {
                // No paths: its watch has just started (file_watch.rs).
                if !paths.is_empty() && !paths.iter().any(|p| p.file_name() == name.as_deref()) {
                    return;
                }
                let Some(path) = this.shortcuts_path.clone() else {
                    return;
                };
                let now = std::fs::read_to_string(&path).ok();
                if now != this.shortcuts_text {
                    this.reload_shortcuts(now, cx);
                }
            })
        };
        if let (Some(w), Some(folder)) = (watch.as_mut(), path.parent()) {
            w.set(&std::iter::once(folder.to_string_lossy().into_owned()).collect());
        }
        // Whether the folder could be watched is known once its watch has
        // started, off the main thread (file_watch.rs): then one more look, for
        // a change made while it started; if not, a look every 600 ms.
        let watched = watch.as_ref().map(|w| w.watched());
        self.shortcuts_files = watch;
        self.shortcuts_watch = Some(cx.spawn(async move |this, cx| {
            let heard = match watched {
                Some(watched) => !watched.await.is_empty(),
                None => false,
            };
            if !heard
                && this
                    .update(cx, |this, _| this.shortcuts_files = None)
                    .is_err()
            {
                return;
            }
            loop {
                if !heard {
                    cx.background_executor()
                        .timer(Duration::from_millis(600))
                        .await;
                }
                let now = std::fs::read_to_string(&path).ok();
                let Ok(changed) = this.update(cx, |this, _| now != this.shortcuts_text) else {
                    break;
                };
                if changed
                    && this
                        .update(cx, |this, cx| this.reload_shortcuts(now, cx))
                        .is_err()
                {
                    break;
                }
                if heard {
                    break;
                }
            }
        }));
    }

    /// The menu bar, rebuilt only when what it says changes (a title like
    /// Archive/Unarchive, a greyed-out item, a key).
    pub(crate) fn sync_menus(&mut self, cx: &mut Context<Self>) {
        let menus = self.menu_model(cx);
        let signature =
            serde_json::to_string(&menus_json(&menus, &self.shortcuts)).unwrap_or_default();
        if signature != self.menu_signature {
            self.menu_signature = signature;
            cx.set_menus(gpui_menus(&menus));
            #[cfg(target_os = "macos")]
            // SAFETY: tb_menu_icons (native/menu_icons.m) takes nothing and only
            // sets images on NSApp.mainMenu's items; we're on the main thread
            // in a GPUI update, just after set_menus built that menu.
            unsafe {
                extern "C" {
                    fn tb_menu_icons();
                }
                tb_menu_icons();
            }
        }
    }

    /// The window's title (Window menu, Mission Control), as `windowTitle`.
    pub(crate) fn sync_window_title(&mut self, window: &mut Window) {
        let mut title = self.main_panel_title();
        // A scripted copy anyone can see says so wherever macOS names the
        // window (Mission Control, the Window menu, Activity Monitor's
        // windows): someone running a fork found one with the mock's demo
        // threads and took it for a leak of someone's real setup (15 Nov).
        if crate::scripted::labelled() {
            title.push_str(crate::scripted::TITLE_LABEL);
        }
        if title != self.last_window_title {
            window.set_window_title(&title);
            self.last_window_title = title;
        }
    }

    fn menu_model(&self, cx: &App) -> Vec<TopMenu> {
        let t = self.open_thread();
        let has_thread = t.is_some();
        let zoom_now = style::zoom_percent();
        let panels_shown = !self.open_panes(cx).is_empty();
        let threads_showing = self.threads_showing(cx);
        let terminal_shown = self.is_panel_showing(TERMINAL, cx);
        let archived = t.is_some_and(|t| t.is_archived());
        let busy = t.is_some_and(|t| t.busy());
        let (live_pages_on, plugins_on) = (self.live_pages.on, self.plugins_page.on);
        use MenuEntry::*;
        let item = |title: &str, command: Command| MenuEntry::item(title, command);
        // Restart to Update is there only while a newer build is staged
        // (app_update.rs), under About, as the Swift app has it.
        let restart = self.updater.staged.as_ref().map(|s| {
            item(
                &format!("Restart to Update to {}", s.short),
                Command::RestartToUpdate,
            )
        });
        vec![
            TopMenu::new(
                "Threadbear",
                [item("About Threadbear", Command::About)]
                    .into_iter()
                    .chain(restart)
                    .chain([Separator, item("Settings…", Command::Settings), Separator])
                    // The system's Services, for the words selected in a
                    // text box (a Mac's own; the Swift app has it).
                    .chain(
                        cfg!(target_os = "macos")
                            .then_some([Services, Separator])
                            .into_iter()
                            .flatten(),
                    )
                    .chain([
                        item("Hide Threadbear", Command::Hide),
                        item("Hide Others", Command::HideOthers),
                        item("Show All", Command::ShowAll),
                        Separator,
                        item("Quit Threadbear", Command::Quit),
                    ])
                    .collect(),
            ),
            TopMenu::new(
                "File",
                std::iter::once(item("New Thread", Command::NewThread))
                    .chain(
                        self.task_workspace_on()
                            .then(|| item("New Task", Command::NewTask)),
                    )
                    .chain([
                        item("New Tab", Command::NewTab),
                        Separator,
                        item("Close", Command::Close),
                    ])
                    .collect(),
            ),
            // The text commands, as AppKit's standard Edit menu has them;
            // AppKit adds AutoFill, Start Dictation and Emoji & Symbols
            // under them on a Mac (window_menu.rs).
            TopMenu::new("Edit", {
                use crate::window_menu::EditItem as E;
                let edit = |e: E| MenuEntry::Edit(e);
                vec![
                    edit(E::Undo),
                    edit(E::Redo),
                    Separator,
                    edit(E::Cut),
                    edit(E::Copy),
                    edit(E::Paste),
                    edit(E::PasteAndMatchStyle),
                    edit(E::Delete),
                    edit(E::SelectAll),
                    Separator,
                    item("Find in Thread…", Command::FindInThread).enabled(has_thread),
                ]
            }),
            TopMenu::new(
                "View",
                vec![
                    item("Zoom In", Command::ZoomIn).enabled(zoom::can_zoom_in(zoom_now)),
                    item("Zoom Out", Command::ZoomOut).enabled(zoom::can_zoom_out(zoom_now)),
                    item("Actual Size", Command::ActualSize)
                        .enabled(zoom_now != zoom::DEFAULT_PERCENT),
                    Separator,
                    item(
                        if threads_showing {
                            "Hide Threads"
                        } else {
                            "Show Threads"
                        },
                        Command::ToggleThreads,
                    ),
                    // Folds the panel away and back as it was; the activity bar stays.
                    item(
                        if threads_showing {
                            "Collapse Threads"
                        } else {
                            "Expand Threads"
                        },
                        Command::CollapseThreads,
                    ),
                    item(
                        if panels_shown {
                            "Hide Panels"
                        } else {
                            "Show Panels"
                        },
                        Command::TogglePanels,
                    ),
                    self.sidebar_panels_item(cx),
                    item(
                        if terminal_shown {
                            "Hide Terminal"
                        } else {
                            "Show Terminal"
                        },
                        Command::ToggleTerminal,
                    ),
                    item("Reset Panel Layout", Command::ResetPanelLayout),
                ]
                .into_iter()
                .chain(self.frame_rate_items())
                .collect(),
            ),
            TopMenu::new(
                "Go",
                vec![
                    item("Back", Command::Back).enabled(self.can_go_back()),
                    item("Forward", Command::Forward).enabled(self.can_go_forward()),
                    Separator,
                    item("Next Inbox Thread", Command::NextInboxThread),
                    item("Next Thread That Needs You", Command::NextNeedingYou),
                    Separator,
                    item("Open Anything…", Command::OpenAnything),
                    item("Go to Message Box", Command::FocusMessageBox),
                ],
            ),
            TopMenu::new(
                "Thread",
                vec![
                    item(
                        if archived { "Unarchive" } else { "Archive" },
                        Command::Archive,
                    )
                    .enabled(has_thread),
                    Submenu {
                        title: "Hibernate".into(),
                        items: self.hibernate_menu_items(),
                    },
                    item("Stop", Command::Stop).enabled(busy),
                    item("Attach Images or Markdown…", Command::AttachFiles)
                        .enabled(self.composer(cx).is_some()),
                    Separator,
                    item("Copy Transcript as Markdown", Command::CopyTranscript)
                        .enabled(has_thread),
                    Separator,
                    item("Show Inbox", Command::ShowInbox),
                    item("Show Scheduled", Command::ShowScheduled)
                        .enabled(self.schedules_supported),
                    item("Show Projects", Command::ShowProjects).enabled(self.projects_supported),
                    item("Show Librarian", Command::ShowLibrarian).enabled(self.projects_supported),
                    item("Show Recipes", Command::ShowRecipes),
                    item("Show Live Pages", Command::ShowLivePages),
                    item("Show Plugins", Command::ShowPlugins),
                    Separator,
                    item("Show Hibernating", Command::ShowHibernating),
                    item("Show Archived", Command::ShowArchived),
                ]
                .into_iter()
                // Only while the runner keeps the list (live_pages_list.rs)
                // or has the page (plugins_page.rs).
                .filter(|entry| match entry {
                    MenuEntry::Item {
                        command: Command::ShowLivePages,
                        ..
                    } => live_pages_on,
                    MenuEntry::Item {
                        command: Command::ShowPlugins,
                        ..
                    } => plugins_on,
                    _ => true,
                })
                .collect(),
            ),
            // AppKit adds Fill, Center, Move & Resize and the list of open
            // windows (the main one and any panel in a window of its own).
            TopMenu::new(
                "Window",
                vec![
                    item("Minimize", Command::Minimize),
                    item("Zoom", Command::Zoom),
                    Separator,
                    item("Bring All to Front", Command::BringAllToFront),
                ],
            ),
            TopMenu::new(
                "Help",
                vec![
                    item("Set Up Threadbear", Command::SetUpThreadbear),
                    item("Take the Tour", Command::TakeTheTour),
                    item("Finish Setting Up", Command::FinishSettingUp),
                ],
            ),
        ]
    }

    /// Show Frame Rate, in a build that can measure it (`frame-stats`).
    fn frame_rate_items(&self) -> Vec<MenuEntry> {
        #[cfg(feature = "frame-stats")]
        {
            let title = if self.frame_rate.is_some() {
                "Hide Frame Rate"
            } else {
                "Show Frame Rate"
            };
            vec![
                MenuEntry::Separator,
                MenuEntry::item(title, Command::ToggleFrameRate),
            ]
        }
        #[cfg(not(feature = "frame-stats"))]
        Vec::new()
    }

    fn toggle_frame_rate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(feature = "frame-stats")]
        {
            self.frame_rate = match self.frame_rate.take() {
                Some(_) => None,
                None => Some(cx.new(|cx| crate::frame_stats::FrameRate::new(window, cx))),
            };
            cx.notify();
        }
        let _ = (window, cx);
    }

    fn hibernate_menu_items(&self) -> Vec<MenuEntry> {
        let presets = threadbear_core::sidebar::snooze_presets(
            &threadbear_core::sidebar::local_now(),
            self.settings.saved.last_hibernate_at_ms,
        );
        let mut items: Vec<MenuEntry> = presets
            .iter()
            .filter_map(|p| {
                let command = match p.id {
                    "hour" => Command::HibernateHour,
                    "evening" => Command::HibernateEvening,
                    "tomorrow" => Command::HibernateTomorrow,
                    "monday" => Command::HibernateMonday,
                    "custom" => Command::HibernateCustom,
                    _ => return None,
                };
                Some(MenuEntry::item(&p.title, command))
            })
            .collect();
        // Only while a runner restart is waiting, as the Swift menu has it.
        if self.client.restart().is_pending() {
            items.push(MenuEntry::item(
                threadbear_core::sidebar::SNOOZE_UNTIL_RESTART,
                Command::HibernateRestart,
            ));
        }
        items.push(MenuEntry::Separator);
        items.push(MenuEntry::item("Pick a time…", Command::Hibernate));
        items.push(MenuEntry::item(
            threadbear_core::sidebar::WAKE_MENU_TITLE,
            Command::WakeWhen,
        ));
        items
    }

    /// Every menu as data, for the specs and `app-menu` (Automation's `menus`).
    #[cfg(feature = "automation")]
    pub(crate) fn menus_for_dump(&self, cx: &App) -> Value {
        let mut out = menus_json(&self.menu_model(cx), &self.shortcuts);
        // And what AppKit put in each menu by itself (Emoji & Symbols, Enter
        // Full Screen, the open windows), as the Swift app's `menus` reads
        // the real menu bar, which has them.
        for top in out.as_array_mut().into_iter().flatten() {
            let title = top["title"].as_str().unwrap_or_default().to_owned();
            let ours: Vec<String> = top["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|i| i["title"].as_str().map(str::to_owned))
                .collect();
            let extra = crate::window_menu::system_items(&title, &ours);
            if let Some(items) = top["items"].as_array_mut() {
                items.extend(
                    extra.into_iter().map(
                        |t| serde_json::json!({ "title": t, "enabled": true, "system": true }),
                    ),
                );
            }
        }
        out
    }

    #[cfg(feature = "automation")]
    pub(crate) fn run_menu_item(
        &mut self,
        title: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let menus = self.menu_model(cx);
        enum Found {
            Command(Command),
            Edit(crate::window_menu::EditItem),
        }
        fn find(entries: &[MenuEntry], title: &str) -> Option<Found> {
            entries.iter().find_map(|e| match e {
                MenuEntry::Item {
                    title: t, command, ..
                } if t == title => Some(Found::Command(*command)),
                MenuEntry::Edit(item) if item.title() == title => Some(Found::Edit(*item)),
                MenuEntry::Submenu { items, .. } => find(items, title),
                _ => None,
            })
        }
        match menus
            .iter()
            .find_map(|m| find(&m.items, title))
            .ok_or_else(|| format!("no menu item {title:?}"))?
        {
            Found::Command(command) => self.command_chosen(command, window, cx),
            // To wherever the keyboard is, as the menu bar sends it.
            Found::Edit(item) => {
                let action = item.action();
                cx.defer_in(window, move |_, window, cx| {
                    window.dispatch_action(action, cx)
                });
            }
        }
        Ok(())
    }

    /// "Thread › Archive": the menu and the item a command is, for the
    /// activity log, or none for a command no menu has.
    pub(crate) fn menu_path(&self, command: Command, cx: &App) -> Option<String> {
        fn find(parent: &str, entries: &[MenuEntry], command: Command) -> Option<String> {
            entries.iter().find_map(|e| match e {
                MenuEntry::Item {
                    title, command: c, ..
                } if *c == command => Some(format!("{parent} › {title}")),
                MenuEntry::Submenu { title, items } => find(title, items, command),
                _ => None,
            })
        }
        self.menu_model(cx)
            .iter()
            .find_map(|m| find(&m.title, &m.items, command))
    }

    // The shell's drawing.

    pub(crate) fn render_shell(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.sync_window_title(window);
        // The Updates icon's ring turns in that layer too (rails.rs).
        crate::spinner::view_drawing(window);
        // The layer the sidebar's arcs turn in (spinner.rs), which looks at
        // the dock to see when the Threads panel isn't in front.
        let (dock, dock_view) = (self.dock.clone(), self.dock_view.clone());
        let arc_layer = self
            .arc_layer
            .get_or_insert_with(|| {
                cx.new(|_| crate::spinner::ArcLayer::new(dock, dock_view, THREADS))
            })
            .clone();
        // With nothing focused GPUI's key dispatch doesn't reach this element's
        // key context or actions, so the shell keeps the keyboard when nothing
        // else has it (no thread open, a closed dialog).
        // Leaves AppKit's keyboard where it is: a drawing's, not a request.
        if window.focused(cx).is_none() {
            window.focus(&self.root_focus, cx);
        }
        // On a project's page, the panels it borrows from one of its threads.
        // What the tour and the intros watch for (tour.rs).
        self.tour_watch(window, cx);
        let has_rail = self.pane_thread().is_some();
        let rail = has_rail.then(|| self.render_right_rail(cx));
        let root = div()
            .id("threadbear-shell")
            .track_focus(&self.root_focus)
            .flex()
            .flex_row()
            .key_context("Threadbear")
            .size_full()
            .items_start()
            // Two fingers across the window go back and forward, with a card
            // in the middle saying where (swipe_nav.rs); a press on a sidebar
            // row is watched to see if it's a swipe or the thread dragged out
            // (row_swipe.rs). First, as the capture phase goes in the order
            // things are painted: they hear the events before anything else
            // does, as the Swift app's monitors do, and a scroll view's own
            // (the kit's bounce, which keeps a short scroll's momentum from
            // the list) can't take the start of a swipe from them.
            .child(self.page_swipe_watch(cx))
            .child(self.row_press_watch(cx))
            .child(self.section_drag_watch(cx))
            .child(self.render_activity_bar(window, cx))
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .child(self.dock_view.clone())
                    .child(crate::tour::dock_origin_mark()),
            )
            .when_some(rail, |s, r| s.child(r))
            // An archived or hibernated thread's page on its way to its
            // heading, over the sidebar and the panel alike (archive_flight.rs).
            // The sidebar's turning arcs, drawn here so a turn doesn't
            // redraw the sidebar (spinner.rs).
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full()
                    .child(arc_layer),
            )
            .child(self.flight.overlay(cx))
            .children(self.render_section_drag_overlay(cx))
            // Confetti for the rare wins (confetti.rs).
            .child(self.confetti.overlay(cx))
            .children(
                self.render_swipe_card(cx)
                    .map(|card| deferred(card).with_priority(1)),
            )
            // The quilt, and a square being sewn on (quilt.rs).
            .children(self.render_quilt(window, cx))
            // The tour and the pages' intros, over everything (tour.rs).
            .children(self.render_tour(window, cx))
            // The first launch's setup cards, over all of it (hello.rs).
            .children(self.render_hello(window, cx))
            // A click or a key in the window means he's at it, for a window
            // the system never tells it's in front of (an X server with no
            // window manager): reading needs one (`looking_changed`).
            .capture_any_mouse_down(cx.listener(|this, _: &MouseDownEvent, window, cx| {
                if !crate::thread::is_looking() && !crate::thread::input_is_scripted() {
                    this.looking_changed(crate::thread::window_key(window), true, cx);
                }
            }))
            .capture_key_down(cx.listener(|this, _: &KeyDownEvent, window, cx| {
                if !crate::thread::is_looking() && !crate::thread::input_is_scripted() {
                    this.looking_changed(crate::thread::window_key(window), true, cx);
                }
            }))
            // The mouse's side buttons (`MouseNavigation`). In the bubble
            // phase and only with the shell under the pointer, so a press over
            // ⌘K, the picture viewer or a popover (they block what's behind
            // them) doesn't go back behind it, and the thread gone back to
            // keeps the keyboard rather than what was under the press.
            .on_mouse_down(
                MouseButton::Navigate(NavigationDirection::Back),
                cx.listener(|this, _: &MouseDownEvent, window, cx| this.go_back(window, cx)),
            )
            .on_mouse_down(
                MouseButton::Navigate(NavigationDirection::Forward),
                cx.listener(|this, _: &MouseDownEvent, window, cx| this.go_forward(window, cx)),
            )
            // Holding ⌘ shows the buttons' keys; a key, a click or a scroll
            // with it held puts them away (key_hints.rs).
            .on_modifiers_changed(cx.listener(|this, ev: &ModifiersChangedEvent, window, cx| {
                this.hints_modifiers_changed(&ev.modifiers, window, cx)
            }))
            .capture_any_mouse_down(
                cx.listener(|this, ev: &MouseDownEvent, _, cx| this.hints_used(&ev.modifiers, cx)),
            )
            .on_scroll(
                cx.listener(|this, ev: &ScrollEvent, _, cx| this.hints_used(&ev.modifiers, cx)),
            )
            // ⌘Z, before a text box takes it: an archive back, when that's
            // what it's for (`undo_key_is_archive`).
            .capture_action(cx.listener(
                |this, _: &gpui_kit::component::input::Undo, window, cx| {
                    if this.undo_key_is_archive(window, cx) && this.undo_last_archive(window, cx) {
                        cx.stop_propagation();
                    }
                },
            ));
        register_commands(root, cx)
    }

    /// What a panel shows (`RootView.content`'s `view`).
    pub(crate) fn panel_view(
        &mut self,
        panel: &str,
        ghost: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match panel {
            // A drag's ghost of it is drawn in place, not from the cached view,
            // which is already drawn where the panel sits.
            THREADS if ghost => self.render_threads_panel(window, cx),
            THREADS => {
                let app = cx.entity();
                let view = self
                    .sidebar_view
                    .get_or_insert_with(|| cx.new(|cx| crate::sidebar::SidebarView::new(&app, cx)))
                    .clone();
                AnyView::from(view)
                    .cached(StyleRefinement::default().size_full())
                    .into_any_element()
            }
            MAIN if ghost => self.render_main_panel(window, cx).into_any_element(),
            // The Live pages page shows a web page, which is placed afresh
            // every frame (web_panels.rs): from a cached view it would be
            // hidden on each frame the cache was reused.
            MAIN if self.live_pages_page_showing() => {
                self.render_main_panel(window, cx).into_any_element()
            }
            MAIN => {
                let app = cx.entity();
                let view = self
                    .main_view
                    .get_or_insert_with(|| cx.new(|cx| MainPanelView::new(&app, cx)))
                    .clone();
                crate::spinner::view_shown(view.entity_id(), window);
                AnyView::from(view)
                    .cached(StyleRefinement::default().size_full())
                    .into_any_element()
            }
            UPDATES => self.activity_panel_view(UPDATES, ghost, window, cx),
            SETUP => self.activity_panel_view(SETUP, ghost, window, cx),
            USAGE => self.usage_panel(ghost, window, cx),
            // The Terminal (terminal.rs): the open thread's shell. A drag's
            // ghost is the empty panel: the shell's view is drawn in one place.
            TERMINAL if ghost => div().size_full().into_any_element(),
            TERMINAL => crate::terminal::panel_view(cx),
            // A project's Live pages beside its thread (live_pages_list.rs).
            LIVE_PAGES if ghost => div().size_full().into_any_element(),
            LIVE_PAGES => self.render_live_pages_panel(cx),
            TASK_DETAIL if ghost => div().size_full().into_any_element(),
            TASK_DETAIL => {
                // Drawn in the dock's own view, every frame the dock is.
                crate::spinner::hosting(false, window);
                crate::spinner::view_shown(window.current_view(), window);
                self.render_task_detail_panel(window, cx)
            }
            // A thread in a panel of its own (thread_panels.rs).
            _ if crate::thread_panels::pinned_thread(panel).is_some() => {
                self.thread_panel_view(panel, ghost, window, cx)
            }
            // A panel pinned to its thread (pinned_panels.rs).
            _ if crate::pinned_panels::pinned(panel).is_some() => {
                self.pinned_panel_view(panel, ghost, window, cx)
            }
            // A GitHub PR open in its own panel (pr_view.rs).
            _ if threadbear_core::pull_requests::panel_url(panel).is_some() => {
                self.pr_panel_view(panel, ghost, window, cx)
            }
            // A file open in its own panel (files.rs).
            _ if threadbear_core::highlights::file_panel_path(panel).is_some() => {
                self.file_panel_view(panel, ghost, window, cx)
            }
            // A folder open in its own panel (folders.rs).
            _ if threadbear_core::highlights::folder_panel_path(panel).is_some() => {
                self.folder_panel_view(panel, ghost, window, cx)
            }
            // A design review beside its thread (review_window/pane.rs).
            _ if crate::review_window::review_panel_thread(panel).is_some() => {
                self.review_panel_view(panel, ghost, cx)
            }
            // Highlights, Files, Patches and a patch's own panels are sections of
            // the one pane beside the thread (highlights.rs), each its own panel
            // in the dock, as in the Swift app.
            _ if !ghost && self.is_side_section(panel) => {
                self.render_side_section(panel, window, cx)
            }
            _ => self.render_pane_placeholder(panel, cx).into_any_element(),
        }
    }

    /// What the Threads panel shows: the thread list, or the page of the
    /// rail's other modes (drawn by `SidebarView`).
    pub(crate) fn render_threads_panel(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let view = match self.mode {
            SidebarMode::Inbox => self.render_sidebar(cx).into_any_element(),
            SidebarMode::Scheduled => self.render_scheduled_list(cx),
            SidebarMode::Librarian => self.render_librarian_list(cx),
            SidebarMode::Recipes => self.render_recipes_list(cx),
            SidebarMode::Tasks => self.render_task_filters(cx),
            SidebarMode::LivePages => self.render_live_pages_list(window, cx),
            SidebarMode::Plugins => self.render_plugins_list(cx),
            SidebarMode::Projects => self.render_projects_list(cx),
        };
        // A view the activity bar's just switched to fades up into place
        // (SidebarView's transition; Mike picked it, 13 Nov). Under a wrapper
        // keyed by the switch, so each one starts over, and kept once it's
        // done, so the view's own state isn't remade.
        let reduce = cx.reduce_motion();
        let Some(at) = self.view_switched else {
            return view;
        };
        let length = threadbear_core::juice::VIEW_SETTLE;
        div()
            .relative()
            .size_full()
            .child(view)
            .with_animation(
                SharedString::from(format!("view-settle-{at:?}")),
                Animation::new(length),
                move |el, t| {
                    let (fade, below) =
                        threadbear_core::juice::view_settle(t * length.as_secs_f32(), reduce);
                    el.opacity(fade).top(px(below))
                },
            )
            .into_any_element()
    }

    /// The main panel: banners over the thread, the notes floating over it.
    pub(crate) fn render_main_panel(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let page = self.home_page();
        let banners = self.render_banners(window, cx);
        // The new-thread page comes up afresh each time it's shown
        // (open_motion.rs): anything else in its place resets its clock.
        if self.pane.is_some()
            || page.is_some()
            || self.open_project().is_some()
            || self.open_elsewhere(cx).is_some()
            || self.archive_page_showing()
        {
            self.opening.page_shown = None;
        }
        let main: AnyElement = match (&self.pane, page) {
            // A project's page takes the thread's place until a thread is
            // picked again (project_page.rs).
            _ if self.open_project().is_some() => self.render_project_page(window, cx),
            (Some(pane), None) => match self.subagent_pane.clone() {
                // One of its sub-agents, under a bar back to the thread (`SubagentHeader`).
                Some(sub) => v_flex()
                    .size_full()
                    .child(self.render_subagent_header(cx))
                    .child(div().flex_1().min_h_0().child(sub))
                    .into_any_element(),
                None => div().size_full().child(pane.clone()).into_any_element(),
            },
            (_, Some(SidebarMode::Scheduled)) => self.render_scheduled_home(cx),
            (_, Some(SidebarMode::Librarian)) => self.render_librarian_home(cx),
            (_, Some(SidebarMode::Recipes)) => self.render_recipes_home(cx),
            (_, Some(SidebarMode::Tasks)) => self.render_all_tasks(window, cx),
            (_, Some(SidebarMode::LivePages)) => self.render_live_pages_home(window, cx),
            (_, Some(SidebarMode::Plugins)) => self.render_plugins_home(cx),
            (_, Some(_)) => self.render_projects_home(window, cx),
            // An archived session read-only in the thread's place (archive_search.rs).
            (None, None) if self.archive_page_showing() => self.render_archive_page(cx),
            // Its thread is open in a panel of its own (thread_panels.rs).
            (None, None) if self.open_elsewhere(cx).is_some() => {
                let id = self.open_elsewhere(cx).unwrap_or_default();
                self.render_open_elsewhere(id, cx)
            }
            // No thread open is the new-thread page, as in the Swift app.
            (None, None) => self.render_new_page(window, cx),
        };
        let toasts = self.render_toasts(window, cx);
        let hud = self.render_key_hints_hud(cx);
        div()
            .relative()
            .size_full()
            .child(
                v_flex()
                    .size_full()
                    .child(banners)
                    .child(div().flex_1().min_h_0().child(main)),
            )
            .child(toasts)
            .children(hud)
    }

    fn render_pane_placeholder(&mut self, panel: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let muted = cx.theme().muted_foreground;
        let name = self.panel_title(panel, cx);
        let text = if self.open_thread().is_some() {
            format!("{name} isn't in this app yet.")
        } else {
            format!("Pick a thread to see its {name}.")
        };
        div()
            .size_full()
            .flex()
            .items_start()
            .justify_center()
            .pt(px(40.))
            .text_size(px(style::size::LABEL))
            .text_color(muted)
            .child(text)
    }

    /// Whether a panel is one of the side pane's sections: Highlights, Files,
    /// Patches or one of the thread's patch panels (highlights.rs).
    fn is_side_section(&self, panel: &str) -> bool {
        matches!(panel, HIGHLIGHTS | FILES | PATCHES | BROWSER)
            || self.pane_thread().is_some_and(|t| {
                t.panels
                    .iter()
                    .flatten()
                    .any(|p| p["id"].as_str() == Some(panel))
            })
    }

    /// One section of the side pane, drawn by a view of its own so two side
    /// by side each show theirs (side_sections.rs).
    fn render_side_section(
        &mut self,
        section: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let side = self.side.clone();
        let view = self
            .side_views
            .entry(section.to_owned())
            .or_insert_with(|| {
                cx.new(|cx| crate::side_sections::SectionView::new(side, section.to_owned(), cx))
            })
            .clone();
        if let Some(thread) = self.pane_thread() {
            // A page panel draws its page itself, every frame, so the page
            // follows its slot (web_panels.rs); a preview over it is the pane's.
            let previewing = self
                .side
                .read(cx)
                .previews
                .get(&thread.id)
                .is_some_and(|pv| pv.from == section);
            if !previewing {
                if let Some(page) =
                    crate::web_panels::section(self, &thread, section, false, window, cx)
                {
                    return page;
                }
            }
        }
        // Cached, like the Threads panel, so scrolling the transcript doesn't
        // redraw it every frame: it draws again when the app changes
        // (SidePane::app_changed) or the pane's own state does.
        AnyView::from(view)
            .cached(StyleRefinement::default().size_full())
            .into_any_element()
    }
}

/// `KeyBinding::new` wants `&'static str` keystrokes; a chord only changes
/// when shortcuts.json does, so the few bytes each change leaks don't matter.
fn leak(chord: &str) -> &'static str {
    Box::leak(chord.to_string().into_boxed_str())
}

/// The app's theme fonts for this zoom: gpui-kit's rem sizes and everything
/// built on them (menus, inputs, tooltips) follow.
pub(crate) fn apply_zoom_to_theme(percent: u32, cx: &mut App) {
    let theme = Theme::global_mut(cx);
    theme.font_size = gpui_kit::px(zoom::scaled(16., percent));
    theme.mono_font_size = gpui_kit::px(zoom::scaled(13., percent));
}

/// One top-level menu: a model so the menu bar, `menus` and `menu-item` all
/// read the same thing.
pub(crate) struct TopMenu {
    title: String,
    items: Vec<MenuEntry>,
}

impl TopMenu {
    fn new(title: &str, items: Vec<MenuEntry>) -> Self {
        Self {
            title: title.to_string(),
            items,
        }
    }
}

pub(crate) enum MenuEntry {
    Item {
        title: String,
        command: Command,
        enabled: bool,
    },
    Submenu {
        title: String,
        items: Vec<MenuEntry>,
    },
    /// An Edit menu item: the text box's own action (window_menu.rs).
    Edit(crate::window_menu::EditItem),
    /// The system's Services submenu, filled by macOS.
    Services,
    Separator,
}

impl MenuEntry {
    fn item(title: &str, command: Command) -> Self {
        MenuEntry::Item {
            title: title.to_string(),
            command,
            enabled: true,
        }
    }

    fn enabled(mut self, on: bool) -> Self {
        if let MenuEntry::Item { enabled, .. } = &mut self {
            *enabled = on;
        }
        self
    }
}

fn menus_json(menus: &[TopMenu], shortcuts: &ShortcutBindings) -> Value {
    fn entries(items: &[MenuEntry], shortcuts: &ShortcutBindings) -> Vec<Value> {
        items
            .iter()
            .filter_map(|e| match e {
                MenuEntry::Item {
                    title,
                    command,
                    enabled,
                } => {
                    let key = command
                        .shortcut()
                        .and_then(|c| shortcuts.key(c))
                        .map(|k| k.display())
                        .or_else(|| standard_key_display(*command).map(str::to_owned));
                    let mut out = serde_json::json!({ "title": title, "enabled": enabled });
                    if let Some(key) = key {
                        out["key"] = Value::String(key);
                    }
                    Some(out)
                }
                MenuEntry::Submenu { title, items } => {
                    Some(serde_json::json!({ "title": title, "items": entries(items, shortcuts) }))
                }
                MenuEntry::Edit(item) => {
                    let mut out = serde_json::json!({ "title": item.title(), "enabled": true });
                    if let Some(key) = item.key() {
                        out["key"] = Value::String(key.to_owned());
                    }
                    Some(out)
                }
                MenuEntry::Services => {
                    Some(serde_json::json!({ "title": "Services", "enabled": true, "items": [] }))
                }
                MenuEntry::Separator => None,
            })
            .collect()
    }
    Value::Array(
        menus
            .iter()
            .map(|m| serde_json::json!({ "title": m.title, "items": entries(&m.items, shortcuts) }))
            .collect(),
    )
}

fn gpui_menus(menus: &[TopMenu]) -> Vec<Menu> {
    fn entries(items: &[MenuEntry]) -> Vec<MenuItem> {
        items
            .iter()
            .map(|e| match e {
                MenuEntry::Item {
                    title,
                    command,
                    enabled,
                } => MenuItem::Action {
                    name: title.clone().into(),
                    action: command.action(),
                    os_action: None,
                    checked: false,
                    disabled: !enabled,
                },
                MenuEntry::Submenu { title, items } => {
                    MenuItem::submenu(Menu::new(title.clone()).items(entries(items)))
                }
                MenuEntry::Edit(item) => MenuItem::Action {
                    name: item.title().into(),
                    action: item.action(),
                    os_action: item.os_action(),
                    checked: false,
                    disabled: false,
                },
                MenuEntry::Services => MenuItem::os_submenu("Services", SystemMenuType::Services),
                MenuEntry::Separator => MenuItem::Separator,
            })
            .collect()
    }
    menus
        .iter()
        .map(|m| Menu::new(m.title.clone()).items(entries(&m.items)))
        .collect()
}

/// The main panel as a view of its own, as the Threads panel is
/// (sidebar.rs's `SidebarView`), so the dock reuses its last frame when only
/// something beside it changed. A turning spinner in the sidebar asks for a
/// frame many times a second, and each one laid the open thread out again,
/// its whole transcript, with the rest of the window. Everything it draws is
/// the app's state, so it draws again whenever the app notifies, or something
/// in it does (the thread, its box).
pub(crate) struct MainPanelView {
    app: WeakEntity<Threadbear>,
    _app_changed: Subscription,
}

impl MainPanelView {
    fn new(app: &Entity<Threadbear>, cx: &mut Context<Self>) -> Self {
        let app_changed = cx.observe(app, |_, _, cx| cx.notify());
        Self {
            app: app.downgrade(),
            _app_changed: app_changed,
        }
    }
}

impl Render for MainPanelView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        match self.app.upgrade() {
            Some(app) => app.update(cx, |t, cx| {
                // The tasks' turning rings, under a toast or the shortcuts.
                crate::spinner::hosting(t.has_main_overlay(), window);
                t.render_main_panel(window, cx).into_any_element()
            }),
            None => div().into_any_element(),
        }
    }
}
