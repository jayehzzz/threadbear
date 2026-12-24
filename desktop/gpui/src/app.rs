// The app's state: the connection, the thread list, what's open, and the
// window's shell around it (shell.rs, rails.rs, header.rs). The sidebar
// (sidebar.rs) and the thread pane (thread.rs) draw from it.
use crate::composer::Composer;
use crate::highlights::SidePane;
use crate::settings::Settings;
use crate::shell::{self, ArchivedNote, InboxEndNote, NavPlace, SidebarMode};
use crate::thread::ThreadPane;
use crate::{call, now_ms, ChannelSink, Seen, RT};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::Theme;
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use threadbear_client::config::RunnerConfig;
use threadbear_client::runner::{Client, Status};
use threadbear_core::inbox::{self, iso_time, ThreadSummary};
use threadbear_core::logins::RunnerLogins;
use threadbear_core::navigation::NavigationHistory;
use threadbear_core::shortcuts::ShortcutBindings;
use threadbear_dock::{DockLayout, DockModel, DockView};
use tokio::sync::mpsc;

pub struct Threadbear {
    pub(crate) milestone: crate::milestones::Milestones,
    pub(crate) client: Arc<Client>,
    /// The connection to the runner, one phase with its moves in
    /// threadbear_core::connection, advanced only by `advance_connection`.
    pub(crate) connection: threadbear_core::connection::ConnectionPhase,
    /// Delivers the phase's next deadline (the drop's grace, a restart
    /// run too long) as `Event::Clock`.
    pub(crate) connection_clock: Option<Task<()>>,
    pub(crate) threads: crate::thread_map::ThreadMap,
    /// Why the thread list couldn't load, under the search box until a
    /// load works. Only that: it has no Dismiss, so a failed action (a
    /// rename, archive, move, Continue now on) goes to the error bar
    /// (`show_error`) instead. One here stuck until the next reconnect
    /// (Mike, 13 Nov: a Pixel thread's refused login change).
    pub(crate) list_error: Option<String>,
    pub(crate) selected: Option<String>,
    pub(crate) pane: Option<Entity<ThreadPane>>,
    /// The open pane's requests to the app (a thread: link was clicked).
    pub(crate) pane_events: Option<Subscription>,
    /// The threads opened lately, kept loaded so switching back is at once
    /// (pane_cache.rs).
    pub(crate) kept: crate::pane_cache::PaneCache,
    pub(crate) search: Entity<InputState>,
    /// Last placeholder pushed into `search`, so changing shortcuts.json updates it.
    pub(crate) shown_search_placeholder: SharedString,
    /// The sections folded away under their headings, by key.
    pub(crate) folded: HashSet<&'static str>,
    /// The runner's accounts, pools and defaults, from its `hello`, for the
    /// composer's chips.
    pub(crate) logins: RunnerLogins,
    /// Each thread's message box, kept so what's typed (with its undo and
    /// pictures) stays with the thread while others are open.
    pub(crate) composers: HashMap<String, Entity<Composer>>,
    /// What every box has, kept across a quit (drafts.rs).
    pub(crate) drafts: crate::drafts::Drafts,
    pub(crate) sidebar: crate::sidebar::SidebarState,
    /// Agent Archive in the sidebar's search, and a session open in the
    /// thread's place (archive_search.rs).
    pub(crate) archive: crate::archive_search::ArchiveSearch,
    /// Browser sign-in approval modal opened by `threadbear://sign-in` (sign_in_modal.rs).
    pub(crate) sign_in_modal: Option<crate::sign_in_modal::SignInModalState>,
    /// Each project's tasks and open questions (project_tasks.rs).
    pub(crate) tasks: crate::project_tasks::TasksState,

    // The window shell (shell.rs, rails.rs, header.rs).
    /// Holds the keyboard when nothing in the window has it (no thread open,
    /// say), so the app's keys and menus still reach the shell's actions.
    pub(crate) root_focus: FocusHandle,
    pub(crate) settings: Settings,
    pub(crate) settings_dirty: bool,
    pub(crate) settings_last_save_ms: i64,
    pub(crate) settings_save_task: Option<Task<()>>,
    pub(crate) dock: Entity<DockModel>,
    pub(crate) dock_view: Entity<DockView>,
    /// View > Show Frame Rate's readout, while it's showing.
    #[cfg(feature = "frame-stats")]
    pub(crate) frame_rate: Option<Entity<crate::frame_stats::FrameRate>>,
    /// The pane sections Hide Panels closed, for Show Panels (`hiddenPanes`).
    pub(crate) hidden_panes: Vec<String>,
    /// The activity bar's panels Hide Sidebar Panels closed, for bringing back.
    pub(crate) hidden_sidebar_panels: Vec<String>,
    pub(crate) mode: SidebarMode,
    /// When the activity bar last switched the sidebar's view, for the new
    /// one to settle in (shell.rs `render_threads_panel`).
    pub(crate) view_switched: Option<std::time::Instant>,
    pub(crate) history: NavigationHistory<NavPlace>,
    /// shortcuts.json's keys, and the chords bound to them so far.
    pub(crate) shortcuts: ShortcutBindings,
    pub(crate) bound_keys: HashMap<String, shell::Command>,
    /// shortcuts.json's watch (`watch_shortcuts`): its folder's, or a poll
    /// where that can't be watched.
    pub(crate) shortcuts_files: Option<crate::file_watch::FolderWatch>,
    pub(crate) shortcuts_watch: Option<Task<()>>,
    pub(crate) shortcuts_path: Option<PathBuf>,
    /// shortcuts.json as last read, so a write to its folder that left it
    /// as it was changes nothing.
    pub(crate) shortcuts_text: Option<String>,
    /// What the menu bar says, so it's rebuilt only when that changes.
    pub(crate) menu_signature: String,
    /// Something changed since the menu bar was last worked out. It's
    /// rebuilt only then, not every frame: scrolling redraws the window as
    /// fast as the screen refreshes, and this was a noticeable part of each
    /// frame (set by an observer of the app itself, in `new`).
    pub(crate) menus_stale: bool,
    /// The login each thread was on when it went into error
    /// (`failedOnAccount`), so the limit line blames that login only while
    /// the thread's still on it, not the one it's just been switched to.
    pub(crate) failed_on_account: HashMap<String, String>,
    /// Each Claude login's cloud token card (token_card.rs).
    pub(crate) token_cards: crate::token_card::TokenCards,
    /// The owner's cloud runner, and how setting it up is going (cloud_card.rs).
    pub(crate) cloud: crate::cloud_card::Cloud,
    /// Logins a Use a reset is on its way for (`use_reset`).
    pub(crate) resetting: std::collections::HashSet<String>,
    /// The Threads button's badge, kept until the app next changes (the same
    /// observer clears it), as working it out sorts every thread.
    pub(crate) inbox_count_cache: std::cell::Cell<Option<usize>>,
    /// The sections as last worked out, and what they were worked out from
    /// (`shown_sections`).
    sections_cache: std::cell::RefCell<Option<SectionsCache>>,
    pub(crate) last_window_title: String,
    pub(crate) archived_note: Option<ArchivedNote>,
    /// The last few threads archived or hibernated here, newest last, for ⌘Z
    /// (`shell::ARCHIVE_UNDO_DEPTH`). Kept after the note goes.
    pub(crate) archive_history: Vec<ArchivedNote>,
    /// How far a swipe has carried the archived note so far, while a
    /// trackpad gesture is on it.
    pub(crate) toast_swipe: gpui_kit::Point<gpui_kit::Pixels>,
    pub(crate) inbox_end_note: Option<InboxEndNote>,
    /// What came across from the Swift app, while its note's up (swift_import.rs).
    pub(crate) import_note: Option<String>,
    /// Following main: what's running, staged, building (app_update.rs).
    pub(crate) updater: crate::app_update::AppUpdater,
    pub(crate) note_counter: u64,
    pub(crate) note_task: Option<Task<()>>,
    pub(crate) archived_task: Option<Task<()>>,
    /// The pointer's on a note, which keeps it up.
    pub(crate) toast_hovered: bool,
    /// The error bar's text (`errorMessage`).
    pub(crate) error_message: Option<String>,
    /// When and where `error_message` appeared, for Investigate.
    pub(crate) error_context: Option<threadbear_core::investigate::ErrorContext>,
    /// Pending visitor access requests on private hosted HTML pages (API 129).
    pub(crate) artifact_access_requests: Vec<ArtifactAccessRequest>,
    /// Request ids currently being answered (`"makePublic"` or `"ignore"`).
    pub(crate) resolving_access_requests: HashMap<String, &'static str>,
    /// The error bar's text when it's about not being connected, so it goes
    /// once the app is again (`connectionErrorMessage`).
    pub(crate) connection_error: Option<String>,
    /// What clicks from a menu are doing, by their key, newest last, and
    /// what's just been done, for the banner (`busyNotes`, `doneNote`).
    pub(crate) busy_notes: Vec<(String, String)>,
    pub(crate) done_note: Option<String>,
    pub(crate) done_task: Option<Task<()>>,
    /// Asks `runner.status` which threads a pending restart waits for, as
    /// they finish, once for a burst of updates (`refreshRunnerStatus`).
    pub(crate) restart_status_task: Option<Task<()>>,
    pub(crate) creating_investigation: bool,
    /// The title being renamed in the header, and its field.
    pub(crate) renaming: Option<String>,
    pub(crate) rename_field: Option<(Entity<InputState>, Subscription)>,
    pub(crate) share_popover: Option<String>,
    /// The share popover's keyboard focus, and what had it before it opened.
    pub(crate) share_focus: FocusHandle,
    pub(crate) share_before: Option<FocusHandle>,
    /// This press began on the share button with its popover up: the
    /// popover leaves the closing to the button's click (header.rs).
    pub(crate) share_press_on_button: bool,
    /// ⌘K's box while it's up (open_anything.rs), what it calls Recent,
    /// and the patch panels showing last time the layout changed.
    pub(crate) anything: Option<crate::open_anything::OpenAnything>,
    pub(crate) anything_recent: Vec<String>,
    pub(crate) anything_panels_shown: std::collections::HashSet<String>,
    /// The runner said it can't be asked for a thread (`ask.threads`' `off`,
    /// or it doesn't know the method): the box shows nothing of the
    /// librarian's until the next hello.
    pub(crate) anything_ask_off: bool,
    pub(crate) share_busy: HashSet<String>,
    /// Threads whose login, pool ("moving/<id>") or folder
    /// ("movingFolder/<id>") change hasn't landed: those can't be guessed,
    /// so the composer's chips that show them spin until the runner answers
    /// (`BusyKey.moving`, `BusyKey.movingFolder`).
    pub(crate) chip_busy: std::collections::HashSet<String>,
    /// Moves picked from the menu that the runner hasn't shown yet: their
    /// "Moving to …" is put back on every summary that comes in meanwhile
    /// (threadbear_core::starting_moves).
    pub(crate) starting_moves: threadbear_core::starting_moves::StartingMoves,
    /// Optimistic thread updates (`threads.update`, `threads.hibernateWhen`)
    /// tracked as an explicit per-field state machine so stale snapshots
    /// cannot flicker an archived/snoozed/starred thread back into the inbox
    /// (threadbear_core::pending_updates).
    pub(crate) pending_updates: threadbear_core::pending_updates::PendingUpdates,
    /// Threads whose Continue with Codex Sol is on its way: each its own,
    /// as a box in a panel of its own shows the offer too.
    pub(crate) continuing_refusal: HashSet<String>,
    /// The runner's website, from `runner.status` (`websiteURL`).
    pub(crate) website_url: Option<String>,
    pub(crate) schedules_supported: bool,
    pub(crate) supports_persistent_once: bool,
    /// The Scheduled view: the list, its folded headings, what's on the way
    /// (scheduled.rs).
    pub(crate) scheduled: crate::scheduled::ScheduledState,
    /// The schedule editor, while it's up (schedule_editor.rs).
    pub(crate) schedule_editor: Option<Entity<crate::schedule_editor::ScheduleEditor>>,
    /// The activity bar's page for the sidebar's view is in the main panel
    /// (`showsScheduledHome` and friends), not the selected thread. Picking a
    /// thread puts the thread back.
    pub(crate) shows_home: bool,
    /// Back or Forward is putting a place back (`navigationPending`): the
    /// steps on the way aren't recorded.
    pub(crate) restoring_place: bool,
    /// The Librarian view (librarian.rs).
    pub(crate) librarian: crate::librarian::LibrarianState,
    /// The Recipes view (recipes.rs).
    pub(crate) recipes: crate::recipes::RecipesState,
    /// The Live pages list and its views (live_pages_list.rs).
    pub(crate) live_pages: crate::live_pages_list::LivePagesState,
    /// The quilt of earned squares (quilt.rs).
    pub(crate) quilt: crate::quilt::QuiltState,
    /// The Plugins page (plugins_page.rs).
    pub(crate) plugins_page: crate::plugins_page::PluginsState,
    /// The Memory Vault browser view (memory_vault.rs).
    pub(crate) memory_vault: crate::memory_vault::MemoryVaultState,
    /// Bumped on every `plugins.updated` notification so Settings › Plugins refreshes.
    pub(crate) agent_plugins_rev: u64,
    /// What the Librarian page's picture says when it's poked.
    pub(crate) librarian_pokes: crate::home_page::Pokes,
    /// What the Tasks page's picture says when it's poked.
    pub(crate) tasks_pokes: crate::home_page::Pokes,
    /// The Usage panel's numbers and the honey pot (usage.rs).
    pub(crate) usage: crate::usage::UsageState,
    /// The runner's settings (`settings.get`, `settings.update`, and
    /// `settings.updated`), with optimistic local edits serialized behind one
    /// in-flight update at a time.
    pub(crate) runner_settings_state: threadbear_core::runner_settings::RunnerSettingsState,
    /// Synced model-picker favourites (`starredModels.get`, `starredModels.set`,
    /// `starredModels.updated`, backend API 116).
    pub(crate) starred_sync: threadbear_core::starred_models::StarredSync,
    /// Synced cross-device user preferences (`userPrefs.get`, `userPrefs.set`,
    /// `userPrefs.updated`, backend API 118).
    pub(crate) user_prefs_sync: threadbear_core::user_prefs::UserPrefsSync,
    /// The providers whose logins can run small jobs (titles, the
    /// librarian), from hello's `providers` (`ProviderInfo.smallJobs`).
    pub(crate) small_jobs: Vec<String>,
    /// The Settings window while it's open (settings_window.rs).
    pub(crate) settings_window: Option<(
        AnyWindowHandle,
        Entity<crate::settings_window::SettingsWindow>,
    )>,
    /// The main window, for opening a thread from outside it (a
    /// notification's click).
    pub(crate) main_window: AnyWindowHandle,
    /// A thread a notification's click asked for before the list had
    /// loaded: opened once it has (`linkedThread`).
    pub(crate) pending_open: Option<String>,
    /// The thread that was open when the app restarted itself onto an
    /// update, opened once the list has loaded, in the list that was showing
    /// and without bringing the window in front (app_update.rs).
    pub(crate) pending_restore: Option<String>,
    /// A link's thread not in the lists yet (deep_links.rs): its id, when
    /// it came, and where the window was then, once the sidebar had loaded.
    pub(crate) waiting_link: Option<(String, std::time::Instant, Option<crate::shell::NavPlace>)>,
    /// What the Dock badge says now (notify.rs), so it's only set when that changes.
    pub(crate) dock_badge: Option<String>,
    /// The sub-agent whose transcript is in the main panel, by its thread and
    /// id, and its pane (`subagentSelection`).
    pub(crate) subagent: Option<(String, String)>,
    pub(crate) subagent_pane: Option<Entity<ThreadPane>>,
    subagent_events: Option<Subscription>,
    /// An agent's show_panel requests shown so far (`panelRequestGate`).
    pub(crate) panel_gate: threadbear_core::panel_requests::Gate,
    /// The open thread's pages handed to Mike, last looked at: the Browser
    /// pane opens by itself when it changes (agent_browser.rs).
    pub(crate) browser_handoff_seen: Option<String>,
    browser_generation: u64,
    /// The highlights fetch each pin request needs an answer from, so an
    /// older answer or a failed fetch cannot consume the request.
    pub(crate) pins_fetched: HashMap<String, u64>,
    /// The checkout the runner follows main in (`runner.status`'s
    /// `update.checkout`), where Investigate starts its thread.
    pub(crate) runner_checkout: Option<String>,
    /// The release's checkout on a fork (`updates.upstream.checkout`).
    pub(crate) upstream_checkout: Option<String>,

    /// Standing instructions (`instructions.get`), None from a runner without them.
    pub(crate) standing_instructions:
        Option<threadbear_core::runner_settings::StandingInstructions>,
    /// The runner's version, from hello (`runnerVersion`).
    pub(crate) runner_version: String,
    /// This copy checks for Mike's releases (hello's `updates.upstream`, on
    /// a fork), so Settings offers how often to bring them in.
    pub(crate) upstream_on: bool,
    pub(crate) projects_supported: bool,
    /// Every project's id, title and whether it's archived, for the
    /// header's chips (`projects.list`).
    pub(crate) all_projects: Vec<(String, String, bool)>,
    /// The projects themselves, the page that's open and the views' own
    /// state (projects.rs).
    pub(crate) projects: crate::projects::ProjectsState,

    /// The new-thread page's box and what it's set to (new_thread.rs).
    pub(crate) new_thread: crate::new_thread::NewThreadState,
    /// Other runners' threads and logins (remote.rs).
    pub(crate) remote: crate::remote::RemoteState,
    /// The activity bar's Updates panel, and what Settings' Runners and
    /// Connectors draw (runners_panel.rs, updates_panel.rs,
    /// connectors_panel.rs: the two were panels until 11 Dec 2026).
    pub(crate) runners_panel: crate::runners_panel::RunnersPanelState,
    pub(crate) updates_panel: crate::updates_panel::UpdatesPanelState,
    /// The left bar's Edit left bar popover, while it's open (left_bar.rs).
    pub(crate) left_bar: crate::left_bar::LeftBarState,
    pub(crate) connectors_panel: crate::connectors_panel::ConnectorsPanelState,
    /// Each thread's slash commands, for the composer's palette.
    pub(crate) slash: crate::slash_palette::SlashState,
    /// The Move sheet, while it's up (move_sheet.rs).
    pub(crate) move_sheet: Option<Entity<crate::move_sheet::MoveSheet>>,
    /// The pane beside the thread: Highlights, previews, Patches, Files (highlights.rs).
    pub(crate) side: Entity<SidePane>,
    /// A view per pane section the dock has shown, each drawing its own
    /// section from `side` (side_sections.rs).
    pub(crate) side_views: HashMap<String, Entity<crate::side_sections::SectionView>>,
    /// The Threads panel's view, made the first time the dock asks for it
    /// (sidebar.rs, `SidebarView`).
    pub(crate) sidebar_view: Option<Entity<crate::sidebar::SidebarView>>,
    /// The main panel's view, cached as the Threads panel's is (shell.rs).
    pub(crate) main_view: Option<Entity<crate::shell::MainPanelView>>,
    /// Threads open in panels of their own, and the tabs opened beside the
    /// main panel for what it shows (thread_panels.rs).
    pub(crate) thread_panels: crate::thread_panels::ThreadPanels,
    /// Two fingers across the window going back or forward (swipe_nav.rs).
    pub(crate) swipe_nav: crate::swipe_nav::SwipeNav,
    /// Pages on their way to the Archived and Hibernating headings (archive_flight.rs).
    pub(crate) flight: crate::archive_flight::Flights,
    /// Confetti for the rare wins (confetti.rs).
    pub(crate) confetti: crate::confetti::Confetti,
    /// How the next thread opens, and the new-thread page coming up (open_motion.rs).
    pub(crate) opening: crate::open_motion::Openings,
    /// The layer the sidebar's turning arcs are drawn in (spinner.rs).
    pub(crate) arc_layer: Option<Entity<crate::spinner::ArcLayer>>,
    /// The first-run tour and the pages' intros (tour.rs).
    pub(crate) tour: crate::tour::TourState,
    /// Finish setting up's devices (setup_panel.rs).
    pub(crate) setup: crate::setup_panel::SetupState,
    /// The first launch's setup cards (hello.rs).
    pub(crate) hello: crate::hello::HelloState,
    _events: Task<()>,
    _subs: Vec<Subscription>,
}

impl Threadbear {
    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 342 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    pub(crate) fn new(settings: Settings, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut settings = settings;
        if settings.saved.thread_milestone_shown.is_none()
            && crate::installed::launch().installed
            && crate::installed::on_real_data()
        {
            settings.saved.thread_milestone_shown = crate::swift_import::milestone_shown();
        }
        let anything_recent = settings
            .saved
            .open_anything_recent
            .clone()
            .unwrap_or_default();
        let live_pages_hide_one_offs = settings.saved.live_pages_hide_one_offs == Some(true);
        // gpui-kit starts in its light theme whatever the system says; follow
        // the system's light or dark, and keep following it when it changes,
        // in the system's own window colours (style.rs). Scroll bars show only
        // while scrolling, whatever the system's set to, as the Swift app's
        // transcript and composer have them (`scrollerStyle = .overlay`).
        crate::style::install_window_colours(cx);
        Theme::set_scrollbar_mode(gpui_kit::component::scroll::ScrollbarMode::Scrolling, cx);
        // Light or dark as Settings › General says, else the Mac's, followed
        // as it changes.
        crate::style::set_appearance(
            crate::style::Appearance::from_name(
                settings.saved.appearance.as_deref().unwrap_or("system"),
            ),
            window,
            cx,
        );
        // The rest of Appearance: backgrounds, accent, spacing and font.
        // Restore custom colours before applying the active accent/theme.
        let custom_accent = settings
            .saved
            .accent_custom
            .as_deref()
            .and_then(threadbear_core::accent::parse_hex);
        crate::style::remember_custom_accent(custom_accent);
        let dark_bg_custom = settings
            .saved
            .background_dark_custom
            .as_deref()
            .and_then(threadbear_core::accent::parse_hex);
        let light_bg_custom = settings
            .saved
            .background_light_custom
            .as_deref()
            .and_then(threadbear_core::accent::parse_hex);
        crate::style::remember_custom_background(true, dark_bg_custom);
        crate::style::remember_custom_background(false, light_bg_custom);
        let dark_bg = settings
            .saved
            .background_dark
            .as_deref()
            .and_then(threadbear_core::accent::parse_hex);
        let light_bg = settings
            .saved
            .background_light
            .as_deref()
            .and_then(threadbear_core::accent::parse_hex);
        let _ = crate::style::set_background_override(true, dark_bg, cx);
        let _ = crate::style::set_background_override(false, light_bg, cx);
        let accent =
            crate::style::Accent::from_name(settings.saved.accent.as_deref().unwrap_or("system"));
        crate::style::set_accent_choice(
            if accent == crate::style::Accent::Custom && custom_accent.is_none() {
                crate::style::Accent::System
            } else {
                accent
            },
            cx,
        );
        crate::style::set_compact(settings.saved.compact.unwrap_or(false));
        crate::style::set_font_choice(
            settings
                .saved
                .font
                .as_deref()
                .map_or(crate::style::Font::DEFAULT, crate::style::Font::from_name),
            cx,
        );
        let appearance = window.observe_window_appearance(|window, cx| {
            crate::style::refresh_system_accent(cx);
            crate::style::refresh_system_contrast(cx);
            if crate::style::appearance() == crate::style::Appearance::System {
                Theme::sync_system_appearance(Some(window), cx);
            }
        });
        crate::style::set_zoom_percent(settings.zoom_percent());
        shell::apply_zoom_to_theme(settings.zoom_percent(), cx);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client = Client::new(RunnerConfig::from_env(), ChannelSink(tx));
        RT.spawn(client.clone().run());
        let events = cx.spawn(async move |this, cx| {
            while let Some(seen) = rx.recv().await {
                if this.update(cx, |this, cx| this.on_seen(seen, cx)).is_err() {
                    break;
                }
            }
        });
        let weak_app = cx.entity().downgrade();
        let side_client = client.clone();
        // BrowserBear's pages, before the pane that lists them.
        let browser = crate::agent_browser::install(cx);
        let watched = cx.entity().downgrade();
        browser.update(cx, |b, _| {
            b.watch_pane(move |cx| {
                let app = watched.upgrade()?;
                let app = app.read(cx);
                (app.projects.open.is_none()
                    && app.dock.read(cx).is_showing(crate::agent_browser::BROWSER))
                .then(|| app.pane_thread().map(|t| t.id))?
            })
        });
        let browser_watch = cx.observe(&browser, |this, browser, cx| {
            // Only the pages and whether BrowserBear is here are drawn by the
            // window (the rail); the pane watches the rest itself.
            let generation = browser.read(cx).generation;
            if generation != this.browser_generation {
                this.browser_generation = generation;
                this.browser_changed(cx);
                cx.notify();
            }
        });
        let side = cx.new(|cx| SidePane::new(weak_app, side_client, window, cx));
        crate::viewer::viewer_handle_global(side.downgrade(), cx);
        crate::open_gate::install(cx.entity().downgrade(), cx);
        crate::terminal::install(&cx.entity(), cx);
        // A key with ⌘ held puts the keys shown beside the buttons away.
        crate::key_hints::install(cx.entity().downgrade(), cx);
        let initial_search_placeholder: SharedString = "Search threads (⌘P)".into();
        let search = cx
            .new(|cx| InputState::new(window, cx).placeholder(initial_search_placeholder.clone()));
        // The filter is worked out at render, so a change only needs a redraw.
        let searching = cx.subscribe(&search, |_, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                cx.notify();
            }
        });
        // The archive's asked once typing pauses (archive_search.rs): on any
        // change to the box, as one set from code (Clear, a script) sends no
        // Change event, only a redraw.
        let archive_watch = cx.observe(&search, |this, _, cx| this.archive_search_changed(cx));
        #[cfg(feature = "automation")]
        crate::automation::serve(cx.entity().downgrade(), window.window_handle(), cx);
        crate::notify::install(cx.entity().downgrade(), window.window_handle(), cx);

        // The dock: the saved layout or the default, and a save whenever it
        // changes (a moment after the last change, as a divider drag is many).
        let layout = shell::make_layout(settings.saved.dock_layout.as_ref());
        let app = cx.entity().downgrade();
        // A reply button's pill presses through here (reply_buttons.rs): the
        // kit draws it inside the reply's text, where there's no app to hand.
        let press_app = app.clone();
        cx.set_global(crate::reply_buttons::PressHook(Rc::new(
            move |thread: String, id: String, window: &mut Window, cx: &mut App| {
                press_app
                    .update(cx, |this, cx| {
                        this.press_reply_button(thread, id, window, cx)
                    })
                    .ok();
            },
        )));
        let dock = cx.new(|_| {
            let mut model = DockModel::new(layout);
            let app = app.clone();
            model.on_change(move |layout: &DockLayout, cx: &mut App| {
                let layout = layout.clone();
                let app = app.clone();
                // Deferred: this runs inside whatever changed the layout,
                // which is often the app itself (a rail button, Reset).
                cx.defer(move |cx| {
                    let _ = app.update(cx, |this, cx| this.dock_layout_changed(layout, cx));
                });
            });
            model
        });
        let content = Rc::new(shell::Panels { app: app.clone() });
        let options = shell::dock_options(app.clone(), &settings, cx);
        let dock_view = {
            let model = dock.clone();
            cx.new(|cx| DockView::new(model, content, options, cx))
        };
        let frame = cx.observe_window_bounds(window, |this, window, cx| {
            this.window_frame_changed(window, cx)
        });
        // What's typed and not sent is written as the app quits (drafts.rs).
        let quitting = cx.on_app_quit(|this, cx| {
            // Handed over to the new build (handover.rs): the drafts and the
            // settings are its to write now, and it's already in place.
            let handed_over = crate::handover::handed_over();
            // Messages still held for a restarting runner stay held, so the
            // drafts written next can keep them without one also going.
            if !handed_over {
                this.client.stop_holding();
                this.save_drafts(cx);
                // A setting changed in the last moment waits for the throttled
                // save (`save_settings_soon`), which a quit would otherwise lose.
                if std::mem::take(&mut this.settings_dirty) {
                    this.settings.save();
                }
            }
            // The activity log's last line (activity.rs).
            crate::activity::quit();
            // A staged build into the installed one's place (app_update.rs).
            this.apply_update_at_quit();
            async {}
        });
        // A thread is read once Mike's looking at it (AppModel.isLooking,
        // which is the app being active, whichever of its windows is in
        // front): coming back reads the open one (appBecameActive). The
        // Settings window says so too (`SettingsWindow::new`).
        crate::thread::set_looking(crate::thread::window_key(window), window.is_window_active());
        let looking = cx.observe_window_activation(window, |this, window, cx| {
            this.milestone.active = window.is_window_active();
            cx.notify();
            this.looking_changed(
                crate::thread::window_key(window),
                window.is_window_active(),
                cx,
            );
        });
        // The element with the keyboard went from the window while its focus
        // handle lived on (Back from a thread to the new-thread page leaves
        // its message box focused in the kept pane, pane_cache.rs): GPUI then
        // sends every key to the window's root, past the shell's actions, so
        // ⌘], ⌥⌘↓ and ⌘K did nothing until a click (night of 5 Dec). The
        // nearest focusable place still drawn has it instead, else the shell.
        let focus_lost = cx.on_focus_lost(window, |this, window, cx| {
            let to = window
                .focus_lost_restore_target(cx)
                .unwrap_or_else(|| this.root_focus.clone());
            // Leaves AppKit's keyboard where it is: a drawing's fallback, not a request.
            window.focus(&to, cx);
            // GPUI draws no frame for a focus moved from this listener, so
            // the frame on screen would still have none and a second loss
            // (⌘L into a box behind a page, Codex's and Gemini's reviews)
            // would go unnoticed: one more frame records it.
            window.defer(cx, |window, _| window.refresh());
        });
        // A pin an agent asked to show may only be in Highlights once they've
        // been fetched: their coming is a moment to try it again.
        let side_changed = cx.observe(&side, |this: &mut Threadbear, _, cx| {
            this.serve_panel_request(cx);
            // Another thread on show may have a page handed to Mike.
            this.browser_changed(cx);
        });
        // Everything the menus say is the app's state, which notifies when it
        // changes (the dock's layout too: `dock_layout_changed`).
        // Its 20-second tick notifies too (SidebarState), so the badge's
        // count follows a snooze running out as the list does.
        let menus = cx.observe(&cx.entity(), |this: &mut Threadbear, _, _| {
            this.menus_stale = true;
            this.inbox_count_cache.set(None);
            this.projects.pane_cache.take();
        });
        // Tabs opened beside the main panel for what it showed go when it
        // moves on (thread_panels.rs, `mainContextChanged`).
        let main_context = cx.observe(&cx.entity(), |this: &mut Threadbear, _, cx| {
            this.main_context_maybe_changed(cx)
        });

        let mut sidebar = crate::sidebar::SidebarState::new(cx);
        sidebar.order = settings.inbox_order();
        sidebar.group = settings.inbox_group();
        sidebar.open_groups = settings
            .saved
            .expanded_inbox_groups
            .iter()
            .flatten()
            .cloned()
            .collect();
        sidebar.section_order = settings.section_order();
        sidebar.choices = settings.saved.sections_shown.clone().unwrap_or_default();
        let scheduled = crate::scheduled::ScheduledState::new(
            settings.saved.collapsed_schedule_sections.as_deref(),
        );
        let usage = crate::usage::UsageState::new(
            settings.saved.usage_chart_range.as_deref(),
            settings.saved.usage_show_model_weeks,
        );
        let folded: HashSet<&'static str> = match &settings.saved.collapsed_sections {
            // The section keys are the Swift enum's raw values.
            Some(saved) => threadbear_core::section_drag::DEFAULT_SECTION_ORDER
                .into_iter()
                .filter(|k| saved.iter().any(|s| s == k))
                .collect(),
            None => HashSet::from(["hibernating", "archived"]),
        };
        let new_thread_stats = settings.saved.new_thread_stats.clone();
        let mut this = Threadbear {
            milestone: crate::milestones::Milestones::new(window.is_window_active()),
            client,
            connection: threadbear_core::connection::ConnectionPhase::opening(
                std::time::Instant::now(),
            ),
            connection_clock: None,
            threads: Default::default(),
            list_error: None,
            selected: None,
            pane: None,
            pane_events: None,
            kept: Default::default(),
            search,
            shown_search_placeholder: initial_search_placeholder,
            archive: Default::default(),
            sign_in_modal: None,
            tasks: Default::default(),
            folded,
            composers: HashMap::new(),
            drafts: crate::drafts::Drafts::load(
                &threadbear_client::config::RunnerConfig::from_env().home,
            ),
            logins: RunnerLogins::default(),
            sidebar,
            root_focus: cx.focus_handle(),
            settings,
            settings_dirty: false,
            settings_last_save_ms: 0,
            settings_save_task: None,
            dock,
            dock_view,
            #[cfg(feature = "frame-stats")]
            frame_rate: None,
            hidden_panes: Vec::new(),
            hidden_sidebar_panels: Vec::new(),
            mode: SidebarMode::Inbox,
            view_switched: None,
            history: NavigationHistory::default(),
            shortcuts: ShortcutBindings::default(),
            bound_keys: HashMap::new(),
            shortcuts_files: None,
            shortcuts_watch: None,
            shortcuts_path: None,
            shortcuts_text: None,
            menu_signature: String::new(),
            menus_stale: true,
            failed_on_account: HashMap::new(),
            token_cards: Default::default(),
            cloud: Default::default(),
            resetting: Default::default(),
            inbox_count_cache: Default::default(),
            sections_cache: Default::default(),
            last_window_title: String::new(),
            archived_note: None,
            archive_history: Vec::new(),
            toast_swipe: gpui_kit::Point::default(),
            inbox_end_note: None,
            import_note: None,
            updater: Default::default(),
            note_counter: 0,
            note_task: None,
            archived_task: None,
            toast_hovered: false,
            error_message: None,
            error_context: None,
            artifact_access_requests: Vec::new(),
            resolving_access_requests: HashMap::new(),
            connection_error: None,
            busy_notes: Vec::new(),
            done_note: None,
            done_task: None,
            restart_status_task: None,
            creating_investigation: false,
            renaming: None,
            rename_field: None,
            share_popover: None,
            share_focus: cx.focus_handle(),
            share_before: None,
            share_press_on_button: false,
            anything: None,
            anything_recent,
            anything_panels_shown: Default::default(),
            anything_ask_off: false,
            share_busy: HashSet::new(),
            chip_busy: Default::default(),
            starting_moves: Default::default(),
            pending_updates: Default::default(),
            continuing_refusal: HashSet::new(),
            website_url: None,
            schedules_supported: false,
            supports_persistent_once: false,
            scheduled,
            schedule_editor: None,
            shows_home: false,
            restoring_place: false,
            librarian: crate::librarian::LibrarianState::new(),
            recipes: crate::recipes::RecipesState::new(),
            live_pages: crate::live_pages_list::LivePagesState::new(live_pages_hide_one_offs),
            quilt: Default::default(),
            plugins_page: Default::default(),
            memory_vault: crate::memory_vault::MemoryVaultState::new(),
            agent_plugins_rev: 0,
            librarian_pokes: crate::home_page::Pokes::new(crate::home_page::Art::Librarian),
            tasks_pokes: crate::home_page::Pokes::new(crate::home_page::Art::Tasks),
            usage,
            runner_settings_state: Default::default(),
            starred_sync: Default::default(),
            user_prefs_sync: Default::default(),
            small_jobs: vec!["claude".into()],
            settings_window: None,
            main_window: window.window_handle(),
            pending_open: None,
            pending_restore: None,
            waiting_link: None,
            dock_badge: None,
            panel_gate: Default::default(),
            browser_handoff_seen: None,
            browser_generation: 0,
            subagent: None,
            subagent_pane: None,
            subagent_events: None,
            pins_fetched: HashMap::new(),
            runner_checkout: None,
            upstream_checkout: None,

            standing_instructions: None,
            runner_version: String::new(),
            upstream_on: false,
            projects_supported: false,
            all_projects: Vec::new(),
            projects: crate::projects::ProjectsState::default(),
            new_thread: crate::new_thread::NewThreadState::new(new_thread_stats),
            remote: Default::default(),
            runners_panel: Default::default(),
            updates_panel: Default::default(),
            left_bar: Default::default(),
            connectors_panel: Default::default(),
            slash: Default::default(),
            move_sheet: None,
            side,
            side_views: HashMap::new(),
            sidebar_view: None,
            main_view: None,
            thread_panels: Default::default(),
            swipe_nav: Default::default(),
            flight: Default::default(),
            confetti: Default::default(),
            opening: Default::default(),
            arc_layer: None,
            tour: crate::tour::TourState::new(),
            setup: Default::default(),
            hello: Default::default(),
            _events: events,
            _subs: vec![
                appearance,
                searching,
                archive_watch,
                frame,
                menus,
                looking,
                quitting,
                side_changed,
                main_context,
                browser_watch,
                focus_lost,
            ],
        };
        // Records nothing unless it's switched on in Settings (activity.rs).
        let showing = crate::activity::showing(this.dock.read(cx).layout());
        crate::activity::install(
            cx.entity().downgrade(),
            window.window_handle(),
            &RunnerConfig::from_env().home,
            this.settings.saved.activity_log == Some(true),
            showing,
            cx,
        );
        // Following main, and back to where it was after a restart the app
        // made itself for an update (app_update.rs).
        this.start_updater(cx);
        this.restore_after_update(cx);
        // The incoming side of a handover: shows itself under the old window
        // once it's loaded, then takes over (handover.rs).
        this.start_incoming(cx);
        // The window starts on the Inbox with nothing open (`noteNavigation`
        // on launch), so Back from the first thread comes back here.
        this.note_navigation();
        this.watch_shortcuts(cx);
        this
    }

    /// A reply button's pill was clicked (AppModel.pressReplyButton). Not
    /// pressed yet: presses it, "…" until the runner answers, and a second
    /// click meanwhile does nothing. Pressed: opens the thread it started or
    /// messaged rather than pressing again.
    pub(crate) fn press_reply_button(
        &mut self,
        from: String,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // `from` is the thread whose transcript the pill was drawn in, not a
        // guess from the id: a button presses only from its own thread's
        // transcript, so `[Go](button:<id>)` copied into another thread's
        // reply presses nothing, even while the thread that made it is open
        // beside it in a panel (Daybreak 107, 12 Nov 2026). `known` looks the
        // id up among `from`'s own buttons only.
        let Some(button) = crate::reply_buttons::known(&from, &id) else {
            self.show_error(
                "That button belongs to another thread, so it can't be pressed from here.".into(),
                cx,
            );
            return;
        };
        // And that transcript is one on show: the main panel's thread, or one
        // in a panel of its own (thread_panels.rs).
        if self.selected.as_deref() != Some(from.as_str())
            && self.thread_panel_pane(&from).is_none()
        {
            self.show_error(
                "That button's thread isn't open, so it can't be pressed from here.".into(),
                cx,
            );
            return;
        }
        let thread_id = from;
        // A panel button opens its panel on every press (the runner puts it
        // beside the thread and asks for it to be shown), so it's never spent.
        if let Some(pressed) = button.pressed.as_ref().filter(|_| button.panel.is_none()) {
            if self.threads.contains_key(&pressed.thread_id) {
                self.open(pressed.thread_id.clone(), window, cx);
            } else {
                let what = if button.send.is_some() {
                    "messaged"
                } else {
                    "started"
                };
                self.show_error(format!("The thread that button {what} isn't in your sidebar, so it can't open here. It was deleted, or it's archived on another machine."), cx);
            }
            return;
        }
        if !crate::reply_buttons::set_pressing(&thread_id, &id, true) {
            return;
        }
        self.redraw_pane(cx);
        let going = crate::call_action(
            self.client.clone(),
            "buttons.press",
            json!({ "threadId": thread_id, "buttonId": id }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                match res {
                    Ok(v) => {
                        if let Some(button) =
                            threadbear_core::reply_buttons::ReplyButton::decode(&v["button"])
                        {
                            crate::reply_buttons::receive([button], &thread_id);
                        }
                    }
                    Err(e) => this.show_error(e.message, cx),
                }
                crate::reply_buttons::set_pressing(&thread_id, &id, false);
                this.redraw_pane(cx);
            })
            .ok();
        })
        .detach();
    }

    /// The open thread draws again: its pills read the buttons as they draw.
    fn redraw_pane(&self, cx: &mut Context<Self>) {
        for pane in self.pane.iter().chain(self.thread_panels.panes()) {
            pane.update(cx, |_, cx| cx.notify());
        }
        cx.notify();
    }

    /// One of the app's windows came to the front or went (`active`, as the
    /// window itself has it, set before its observers run): with any in
    /// front, the open thread is read.
    pub(crate) fn looking_changed(&mut self, window: u64, active: bool, cx: &mut Context<Self>) {
        crate::thread::set_looking(window, active);
        if active {
            crate::style::refresh_system_accent(cx);
            crate::style::refresh_system_contrast(cx);
            crate::style::refresh_system_clock();
            // A script's explicit motion choice is independent of the test
            // host's setting, including when both happened to start equal.
            if !cfg!(feature = "automation")
                || !matches!(
                    std::env::var("THREADBEAR_REDUCE_MOTION").as_deref(),
                    Ok("on" | "off")
                )
            {
                gpui_kit::base::apply_system_reduce_motion(cx);
            }
        }
        // ⌘-Tab away lets ⌘ go in the other app, so this one never hears it.
        if !active {
            self.hints_reset(cx);
            // A swipe's lift goes to the app in front now (swipe_nav.rs, row_swipe.rs, section_drag.rs).
            self.cancel_page_swipe(cx);
            self.cancel_row_swipe(cx);
            self.cancel_section_drag(cx);
        }
        crate::activity::window_active(window, active, cx);
        if let (true, Some(pane)) = (crate::thread::is_looking(), self.pane.clone()) {
            pane.read(cx).mark_seen();
        }
        // And the threads in panels of their own that are in front.
        self.mark_thread_panels_seen(cx);
        self.serve_panel_request(cx);
    }

    /// An agent's `show_panel` on the open thread, once Mike's looking at it
    /// (`servePanelRequest`): the panel brought up where it asked, or to the
    /// front where it is, a pin opened in the pane, and the runner told.
    pub(crate) fn serve_panel_request(&mut self, cx: &mut Context<Self>) {
        use threadbear_core::panel_requests::{self as requests, RequestedPanel, RequestedPlace};
        if self.shows_home {
            return;
        }
        let Some(thread) = self.open_thread().cloned() else {
            return;
        };
        let Some(request) = self
            .panel_gate
            .take(Some(&thread), crate::thread::is_looking())
        else {
            return;
        };
        if let Some(pin) = request.highlight.clone() {
            let item = self
                .side
                .read(cx)
                .highlights
                .get(&thread.id)
                .and_then(|h| h.highlights.iter().find(|x| x.id == pin).cloned());
            if item.is_none() {
                let target = match self.pins_fetched.get(&request.id).copied() {
                    Some(target) => target,
                    None => {
                        let id = thread.id.clone();
                        let target = self.side.update(cx, |side, cx| {
                            side.refresh_highlights(id.clone(), std::time::Duration::ZERO, cx);
                            side.highlights_wanted(&id)
                        });
                        self.pins_fetched.insert(request.id.clone(), target);
                        target
                    }
                };
                if !self.side.read(cx).highlights_answered(&thread.id, target) {
                    // A busy turn may keep fetching newer snapshots, but the
                    // first successful answer for this request is enough.
                    self.panel_gate.release(&request.id);
                    // Returning after an error stopped retries while away
                    // needs a new fetch even when the thread stayed quiet.
                    if !self.side.read(cx).highlights_fetching(&thread.id) {
                        let id = thread.id.clone();
                        self.side.update(cx, |side, cx| {
                            side.refresh_highlights(id, std::time::Duration::ZERO, cx)
                        });
                    }
                    return;
                }
            }
            self.show_requested(
                &RequestedPanel::Section(requests::HIGHLIGHTS.to_owned()),
                &RequestedPlace::Usual,
                &thread,
                cx,
            );
            // Only the pane: an agent showing a file never starts its app.
            // One unpinned since still opens Highlights.
            if let Some((path, title)) =
                item.and_then(|i| i.path.clone().map(|p| (p, i.title.clone())))
            {
                // The agent's showing, not Mike's opening: not counted on the
                // Live pages list (the runner lists what agents show itself).
                self.show_preview_panel(&path, Some(title), None, false, None, &thread, cx);
            }
            self.tell_panel_shown(&request, &thread);
            return;
        }
        // One the thread hasn't got yet is handed back, to show once a
        // summary brings it. Never coming, the runner clears it with Mike's
        // next message.
        let Some(panel) = self.panel_gate.panel_or_release(&request, &thread) else {
            return;
        };
        if request.reload == Some(true) {
            crate::web_panels::reload_requested(&thread, &request.panel, cx);
            // A file opened over the panel from its page would still cover
            // what the agent changed.
            let (thread_id, from) = (thread.id.clone(), request.panel.clone());
            self.side.update(cx, |side, cx| {
                if side
                    .previews
                    .get(&thread_id)
                    .is_some_and(|pv| pv.from == from)
                {
                    side.close_preview(&thread_id, cx);
                }
            });
        }
        self.show_requested(&panel, &requests::place(&request), &thread, cx);
        self.tell_panel_shown(&request, &thread);
    }

    /// Opens the panel at `place`, or brings it to the front where it is. A
    /// pane section becomes the thread's chosen one, as a click on its rail
    /// button makes it (`showRequested`).
    pub(crate) fn show_requested(
        &mut self,
        panel: &threadbear_core::panel_requests::RequestedPanel,
        place: &threadbear_core::panel_requests::RequestedPlace,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) {
        use threadbear_core::panel_requests::{RequestedPanel, RequestedPlace};
        use threadbear_dock::{DockDrop, DockEdge};
        let id = match panel {
            RequestedPanel::Section(section) => {
                let (thread_id, section) = (thread.id.clone(), section.clone());
                self.side
                    .update(cx, |side, cx| side.choose_section(&thread_id, &section, cx));
                section
            }
            RequestedPanel::Usage => shell::USAGE.to_owned(),
            RequestedPanel::Updates => shell::UPDATES.to_owned(),
            // A section of Settings since 11 Dec 2026, not a panel.
            RequestedPanel::Connectors => {
                return self.open_settings(Some(crate::settings_window::Tab::Connectors), cx)
            }
        };
        if self.dock.read(cx).layout().contains(&id) {
            self.dock.update(cx, |m, cx| {
                m.show(&id, &[], DockDrop::window(DockEdge::Right), cx)
            });
            return;
        }
        match place {
            RequestedPlace::Usual => match panel {
                RequestedPanel::Section(_) => self.show_pane(&id, cx),
                _ => self.toggle_under_threads(&id, cx),
            },
            // Beside the main panel, for what it shows: it goes when the main
            // panel moves on, unless it's dragged away (thread_panels.rs).
            RequestedPlace::Tab => self.open_main_tab(&id, cx),
            RequestedPlace::Side(side) => {
                let edge = match side.as_str() {
                    "left" => DockEdge::Left,
                    "top" => DockEdge::Top,
                    "bottom" => DockEdge::Bottom,
                    _ => DockEdge::Right,
                };
                self.dock
                    .update(cx, |m, cx| m.open(&id, DockDrop::window(edge), cx));
            }
            RequestedPlace::Window => self.dock.update(cx, |m, cx| {
                m.open_in_new_window(&id, threadbear_dock::Size::new(520.0, 640.0), cx)
            }),
        }
    }

    /// `threads.panelShown`, which clears the request on the runner.
    fn tell_panel_shown(
        &self,
        request: &threadbear_core::panel_requests::PanelRequest,
        thread: &ThreadSummary,
    ) {
        let client = self.client.clone();
        let params = json!({ "threadId": thread.id, "requestId": request.id });
        RT.spawn(async move { client.call("threads.panelShown", params).await });
    }

    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 241 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    fn on_seen(&mut self, seen: Seen, cx: &mut Context<Self>) {
        match seen {
            Seen::Status(status) => {
                let connected = matches!(status, Status::Connected { .. });
                if let Status::Connected { hello, .. } = &status {
                    self.logins = RunnerLogins::from_hello(hello);
                    self.supports_persistent_once = hello["supportsPersistentOnce"] == true;
                    self.remote.experiments = hello["experiments"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|e| e.as_str().map(str::to_owned))
                        .collect();
                    self.archive_hello();
                    // The runner may have a model to ask now.
                    self.anything_ask_off = false;
                    self.runner_version = hello["runnerVersion"].as_str().unwrap_or("").to_owned();
                    (self.upstream_on, self.upstream_checkout) =
                        threadbear_core::updates::upstream_following(&hello["updates"]);
                    // A runner from before `providers` has Claude's built in.
                    if let Some(providers) = hello["providers"].as_array() {
                        self.small_jobs = providers
                            .iter()
                            .filter(|p| p["smallJobs"].as_bool() == Some(true))
                            .filter_map(|p| p["id"].as_str().map(str::to_owned))
                            .collect();
                    }
                    // The runner's own update and the CLIs, for the Updates panel.
                    self.updates_from_hello(hello);
                }
                if connected {
                    self.clear_connection_error();
                }
                let event = self.connection_event(&status);
                self.advance_connection(event, cx);
                // Each time it's connected, the whole list again, and the
                // open thread read again: thread.updated only says what changed.
                if !connected
                    && self
                        .runner_settings_state
                        .on_disconnected("The runner disconnected before your change was saved.")
                {
                    self.sync_default_folder(cx);
                }
                if !connected {
                    if let Some(rollback) = self.starred_sync.on_disconnected() {
                        self.new_thread.prefs.starred_models = rollback;
                        self.new_thread.save();
                        self.show_error(
                            "The runner disconnected before your starred models were saved.".into(),
                            cx,
                        );
                    }
                    let rollback = self.user_prefs_sync.on_disconnected();
                    if !rollback.is_empty() {
                        self.apply_user_prefs_patch(rollback, cx);
                        self.show_error(
                            "The runner disconnected before your preferences were saved.".into(),
                            cx,
                        );
                    }
                }
                if connected {
                    self.starred_sync.on_connected();
                    self.user_prefs_sync.on_connected();
                    self.load_list(cx);
                    self.refresh_restart(cx);
                    self.load_projects(cx);
                    self.runner_settings_state
                        .on_connected("The runner disconnected before your change was saved.");
                    self.load_project_tasks(cx);
                    self.load_runner_settings(cx);
                    self.load_starred_models(cx);
                    self.load_user_prefs(cx);
                    self.load_schedules(cx);
                    self.load_remote(cx);
                    self.load_cloud(cx);
                    self.load_clis(cx);
                    self.load_connectors(cx);
                    self.load_recipes(cx);
                    self.load_live_pages(false, cx);
                    self.quilt_connected(cx);
                    self.load_plugins_page(cx);
                    self.load_memory_vault(cx);
                    self.load_artifact_access_requests(cx);
                    self.load_setup_devices(cx);
                    self.on_usage_connected(cx);
                    self.side.update(cx, |side, cx| side.connected(cx));
                    for pane in self.pane.iter().chain(self.thread_panels.panes()) {
                        pane.update(cx, |p, cx| p.load(cx));
                    }
                    // Kept ones catch up from their last seq when next shown.
                    for pane in self.kept.panes() {
                        pane.update(cx, |p, cx| p.connection_back(cx));
                    }
                }
            }
            Seen::Note(method, params) => match method.as_str() {
                "thread.updated" => {
                    if let Some(mut t) =
                        threadbear_core::wire::read::<ThreadSummary>(params["thread"].clone())
                    {
                        // Another runner's thread from this Mac's runner (the
                        // relay) stays marked as that runner's.
                        // Relay summaries carry runnerId. A local update for
                        // a row still labelled remote — or an open/kept pane
                        // still labelled remote after the remote index dropped
                        // the row mid-move — may be a move arriving; verify
                        // the local list before flipping pane ownership.
                        let pane_runner = self.pane_runner_id(&t.id, cx);
                        let existing = self.threads.get(&t.id).map(|old| &**old);
                        let is_made = self.remote.made.contains(&t.id);
                        let arriving = threadbear_core::remote::preserve_owner_on_update(
                            &mut t,
                            existing,
                            pane_runner.as_deref(),
                            is_made,
                        );
                        // An older runner's relay leaves another runner's
                        // mode out, which the composer would read as Full
                        // access (Codex's review, 18 Nov 2026).
                        if t.is_remote() && t.permission_mode.is_empty() {
                            t.permission_mode = "unknown".to_owned();
                        }
                        if arriving {
                            // Relay and local updates share a notification. Verify
                            // ownership with the local list before replacing it.
                            if t.moving.is_none() {
                                t.moving =
                                    self.threads.get(&t.id).and_then(|old| old.moving.clone());
                            }
                            self.load_list(cx);
                        }
                        // The other runners' list keeps the runner's own
                        // word; everything shown gets a move just picked and
                        // any in-flight/settling optimistic updates.
                        let from_runner = t.clone();
                        let now = crate::now_ms();
                        self.starting_moves.dress(&mut t, now);
                        self.pending_updates.dress(&mut t, now);
                        if let Some(b) = self.remote.box_of(t.runner_id.as_deref()) {
                            threadbear_core::sidebar::dress_box(&mut t, b);
                        }
                        let update_pane = |p: &mut ThreadPane, cx: &mut Context<ThreadPane>| {
                            let owner_changed =
                                threadbear_core::remote::pane_owner_changed(&p.summary, &t);
                            p.summary_changed(&t, cx);
                            if owner_changed {
                                p.unsubscribe();
                                p.load(cx);
                            }
                        };
                        if let Some(pane) = &self.pane {
                            pane.update(cx, update_pane);
                        }
                        if let Some(pane) = &self.subagent_pane {
                            pane.update(cx, update_pane);
                        }
                        if let Some(pane) = self.thread_panel_pane(&t.id) {
                            pane.update(cx, update_pane);
                        }
                        if let Some(pane) = self.kept.get(&t.id, cx) {
                            pane.update(cx, update_pane);
                        }
                        // Into the other runners' list as well, which is
                        // put back over these whenever this Mac's own list
                        // comes in (RemoteThreads::take_update).
                        if t.is_remote() {
                            self.remote.index.take_update(&from_runner);
                            self.remote.recent.note(&from_runner);
                        }
                        // The runner's word on it: a message it just took no
                        // longer holds it under Running (`Outbox::sending`).
                        crate::thread::summary_arrived(&t.id, cx);
                        let before = self.threads.insert(t.id.clone(), Arc::new(t.clone()));
                        // A link to it that came first (`wait_for_link`).
                        if self
                            .waiting_link
                            .as_ref()
                            .is_some_and(|(id, _, _)| *id == t.id)
                        {
                            self.try_waiting_link(cx);
                        }
                        self.note_failed_account(before.as_deref(), &t);
                        self.note_failed_move(before.as_deref(), &t, cx);
                        self.thread_changed_outside(before.as_deref(), &t, cx);
                        if t.panel_request.is_some()
                            && self.selected.as_deref() == Some(t.id.as_str())
                        {
                            self.serve_panel_request(cx);
                        }
                        crate::terminal::thread_updated(&t, cx);
                        // A thread a pending restart waits for may have just
                        // finished: the banner's count and list follow.
                        if self.client.restart().is_pending() {
                            self.refresh_restart_soon(cx);
                        }
                    }
                }
                "cloudRunner.changed" => self.cloud_changed(&params, cx),
                "thread.deleted" => {
                    let id = params["threadId"].as_str().unwrap_or("");
                    crate::terminal::thread_deleted(id, cx);
                    // It goes on as another, on Cloud (cloud_card.rs).
                    let moved_to = params["movedTo"].as_str().filter(|to| !to.is_empty());
                    if let Some(to) = moved_to {
                        self.follow_moved(id.to_owned(), to.to_owned(), cx);
                    } else if !self.moved_away(id, cx) {
                        self.forget_thread(id, cx);
                    } else {
                        self.apply_remote_index(false, cx);
                    }
                }
                "runner.notice" => {
                    // A restart notice moves the quiet banner along (the
                    // connection has already noted it, restart.rs), and asks
                    // which threads it waits for; other warnings and errors
                    // go in the error bar (`notice`).
                    let message = params["message"].as_str().unwrap_or("");
                    if threadbear_client::restart::RunnerRestart::parse(message).is_some() {
                        self.restart_news(cx);
                        self.refresh_restart(cx);
                    } else if params["level"].as_str().is_some_and(|l| l != "info")
                        && !message.is_empty()
                    {
                        self.show_error(message.to_owned(), cx);
                    }
                }
                "librarian.updated" => {
                    self.librarian.status = Some(threadbear_core::librarian::Status::decode(
                        &params["librarian"],
                    ))
                }
                "recipes.updated" => self.load_recipes(cx),
                "quilt.updated" => self.quilt_updated(&params, cx),
                "artifacts.updated" => self.live_pages_updated(&params["pages"], cx),
                "artifacts.dataChanged" => {
                    if let Some(path) = params["path"].as_str() {
                        let path = path.to_owned();
                        self.side
                            .update(cx, |side, cx| side.page_data_changed(&path, cx));
                    }
                }
                "artifacts.accessRequests" => {
                    self.apply_artifact_access_requests(&params["requests"]);
                }
                "artifacts.visibilityChanged" => {
                    if let (Some(slug), Some(vis)) =
                        (params["slug"].as_str(), params["visibility"].as_str())
                    {
                        let slug = slug.to_owned();
                        let public = vis == "public";
                        self.side.update(cx, |side, cx| {
                            side.page_visibility_changed(&slug, public, cx);
                        });
                    }
                }
                "memoryVault.updated" => self.load_memory_vault(cx),
                "plugins.updated" => {
                    self.agent_plugins_rev = self.agent_plugins_rev.wrapping_add(1);
                    self.load_plugins_page(cx);
                }
                "settings.updated" => {
                    self.runner_settings_state
                        .on_updated(params["settings"].clone());
                    self.sync_default_folder(cx);
                    self.load_memory_vault(cx);
                    self.load_project_tasks(cx);
                    // The Live pages list's experiment may have been switched,
                    // or the Plugins page's.
                    self.load_live_pages(false, cx);
                    self.load_plugins_page(cx);
                    // Or Cloud's.
                    self.load_cloud(cx);
                    // Small jobs may have a pool now: ⌘K asks again.
                    self.anything_ask_off = false;
                }
                "starredModels.updated" => {
                    self.apply_starred_snapshot(&params, cx);
                }
                "userPrefs.updated" => {
                    self.apply_user_prefs_snapshot(&params, cx);
                }
                // A login appearing or going, its models once asked, its
                // usage; and the pools after a save: both replace `hello`'s.
                "accounts.updated" => {
                    // A login or pool that can run small jobs: ⌘K asks again.
                    self.anything_ask_off = false;
                    let before = std::mem::take(&mut self.logins.accounts);
                    self.logins.set_accounts(&params["accounts"]);
                    // Year-long token… done: confetti from the login's Usage
                    // row, if it's in sight (confetti.rs).
                    let tokens = self.logins.new_year_tokens(&before);
                    for id in &tokens {
                        self.throw_confetti(
                            format!("token:{id}"),
                            threadbear_core::confetti::TOKEN_BURST,
                            cx,
                        );
                    }
                    // Signed back in: from its Usage row, or the open
                    // thread's sign-in line, whichever is in sight. A token
                    // that signed it in has had its burst.
                    for id in self
                        .logins
                        .signed_back_in(&before)
                        .into_iter()
                        .filter(|id| !tokens.contains(id))
                    {
                        self.throw_confetti_from(
                            vec![format!("signed-in:{id}"), format!("sign-in-line:{id}")],
                            threadbear_core::confetti::SIGNED_IN_BURST,
                            cx,
                        );
                    }
                }
                "pools.updated" => self.logins.set_pools(&params["pools"]),
                "instructions.updated" => {
                    self.standing_instructions = Some(
                        threadbear_core::runner_settings::StandingInstructions::decode(
                            &params["instructions"],
                        ),
                    )
                }
                "tasks.updated" => self.receive_project_tasks(&params, cx),
                "projects.updated" => {
                    self.librarian.projects_made =
                        crate::librarian::projects_made(&params["projects"]);
                    self.sidebar.project_icons = crate::sidebar::project_icons(&params["projects"]);
                    self.sidebar.projects = crate::sidebar::project_briefs(&params["projects"]);
                    self.all_projects = project_list(&params["projects"]);
                    self.receive_projects(&params["projects"]);
                    self.side.update(cx, |side, cx| {
                        side.projects_updated(&params["projects"], cx)
                    });
                }
                "schedules.updated" => {
                    // The whole list, in order.
                    self.schedules_supported = true;
                    self.set_schedules(&params["schedules"], cx);
                    self.side.update(cx, |side, cx| {
                        side.schedules_updated(&params["schedules"], cx)
                    });
                }
                "remoteThreads.updated" => self.receive_remote(&params, cx),
                "clis.updated" => self.clis_updated(&params),
                "runner.updates" => self.runner_updates_changed(&params),
                "connectors.updated" => self.connectors_updated(&params),
                "thread.event" => {
                    // A review tab beside its thread hears its review change
                    // whichever thread is open here (review_window/pane.rs).
                    crate::review_window::review_pane_event(&params, cx);
                    // Each pane takes its own thread's events only: the open
                    // ones, and those kept loaded, which stay subscribed.
                    let id = params["threadId"].as_str().unwrap_or("");
                    for pane in self.pane.iter().chain(self.thread_panels.panes()) {
                        pane.update(cx, |p, cx| p.event(&params, cx));
                    }
                    if let Some(pane) = self.kept.get(id, cx) {
                        pane.update(cx, |p, cx| p.event(&params, cx));
                    }
                    // Each pane draws its own events again, a few at a time
                    // (its 33 ms flush), so the app isn't told: telling it
                    // drew the sidebar, the main panel and the side pane
                    // again for every word of a reply coming in, for any
                    // thread kept loaded too. What else an event changes
                    // (a title, its status) comes as `thread.updated`.
                    return;
                }
                _ => {}
            },
        }
        // News may have started something ticking in the sidebar.
        self.sidebar.wake_tick();
        self.consider_milestone(cx);
        cx.notify();
    }

    /// What a summary changing says outside the thread itself (`apply`): a
    /// notification if it's just come to need Mike and he isn't looking at
    /// it, the ding if it's just finished, and the Dock badge's count. Not
    /// another runner's thread, nor a scripted app's (notify.rs).
    fn thread_changed_outside(
        &mut self,
        before: Option<&ThreadSummary>,
        t: &ThreadSummary,
        cx: &mut Context<Self>,
    ) {
        let looking =
            crate::thread::is_looking() && self.selected.as_deref() == Some(t.id.as_str());
        if threadbear_core::inbox::should_notify(before, t, looking) {
            crate::notify::post(t, cx);
        }
        if t.runner_id.is_none() && crate::notify::enabled() {
            crate::ding::thread_changed(
                before.map(|b| b.status.as_str()),
                &t.status,
                &self.settings,
            );
        }
        self.refresh_dock_badge();
    }

    /// A deleted thread, out of everything kept by its id.
    pub(crate) fn forget_thread(&mut self, id: &str, cx: &mut Context<Self>) {
        crate::open_motion::forget_titles(|t| t != id);
        self.kept.forget(id, cx);
        // Its panel of its own goes with it (`forget`).
        self.close_thread_panel(id, cx);
        self.close_review_pane(id, cx);
        self.threads.remove(id);
        self.failed_on_account.remove(id);
        self.remote.recent.forget(id);
        self.pending_updates.forget(id);
        self.refresh_dock_badge();
    }

    /// The Dock badge: the threads waiting on Mike (`refreshDockBadge`).
    pub(crate) fn refresh_dock_badge(&mut self) {
        let label = threadbear_core::inbox::dock_badge(threadbear_core::inbox::needs_you_count(
            self.threads.values().map(|t| &**t),
            now_ms(),
        ));
        if label != self.dock_badge {
            crate::notify::set_badge(label.as_deref());
            self.dock_badge = label;
        }
    }

    /// A thread asked for from outside the window (a notification's click):
    /// the Inbox, with it open, or once the list has loaded.
    pub(crate) fn open_from_outside(
        &mut self,
        id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.activate_window();
        if !self.sidebar.loaded {
            self.pending_open = Some(id);
            return;
        }
        self.set_mode(SidebarMode::Inbox, cx);
        self.open(id, window, cx);
    }

    pub(crate) fn open_pending(&mut self, cx: &mut Context<Self>) {
        if let Some(id) = self.pending_restore.take() {
            // Back where it was after an update's restart: not
            // `open_from_outside`, which brings the window in front (taking
            // it from the app Mike's in) and goes to the Inbox, losing the
            // list that was showing (Codex's review, 12 Nov).
            let (me, window) = (cx.entity().downgrade(), self.main_window);
            cx.defer(move |cx| {
                window
                    .update(cx, |_, window, cx| {
                        me.update(cx, |this, cx| this.open(id, window, cx)).ok();
                    })
                    .ok();
            });
        }
        let Some(id) = self.pending_open.take() else {
            return;
        };
        let (me, window) = (cx.entity().downgrade(), self.main_window);
        // Not from inside this update: opening needs the window, and the
        // window's update would come back to this entity.
        cx.defer(move |cx| {
            window
                .update(cx, |_, window, cx| {
                    me.update(cx, |this, cx| this.open_from_outside(id, window, cx))
                        .ok();
                })
                .ok();
        });
    }

    pub(crate) fn load_list(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(
                client,
                "threads.list",
                json!({ "include": ["inbox", "snoozed", "archived"] }),
            )
            .await;
            this.update(cx, |this, cx| {
                match res {
                    Ok(v) => {
                        let list = match threadbear_core::inbox::ThreadList::decode(&v) {
                            Ok(list) => list,
                            Err(message) => {
                                this.list_error = Some(message.into());
                                cx.notify();
                                return;
                            }
                        };
                        let confirmed: std::collections::HashSet<_> =
                            list.rows.iter().map(|t| t.id.clone()).collect();
                        // An explicit, readable archive is still authoritative
                        // even when another row could not be read.
                        for thread in &list.rows {
                            crate::terminal::thread_updated(thread, cx);
                            // Only a row that changed is news: a list asked
                            // for before a send may answer after it lands.
                            if this
                                .threads
                                .get(&thread.id)
                                .is_none_or(|old| **old != *thread)
                            {
                                crate::thread::summary_arrived(&thread.id, cx);
                            }
                        }
                        let before = (*this.threads).clone();
                        let cleanup = list.apply(&mut *this.threads);
                        // A move just picked and any optimistic updates stay shown over the new list.
                        let now = crate::now_ms();
                        for id in this.starting_moves.threads() {
                            if let Some(t) = this.threads.get_mut(&id).map(Arc::make_mut) {
                                this.starting_moves.dress(t, now);
                            }
                        }
                        // Only dress rows that actually came from this local
                        // list (`confirmed`): when `list.complete` is false,
                        // remote/unlisted rows stay in `this.threads` with
                        // Desktop's own optimistic state, and dressing them
                        // here would feed our own guess back into `Observe`.
                        for id in this.pending_updates.threads() {
                            if !confirmed.contains(&id) {
                                continue;
                            }
                            if let Some(t) = this.threads.get_mut(&id).map(Arc::make_mut) {
                                this.pending_updates.dress(t, now);
                            }
                        }
                        let reload: std::collections::HashSet<_> = confirmed
                            .iter()
                            .filter(|id| {
                                this.remote.made.contains(id)
                                    || before.get(*id).is_some_and(|t| t.is_remote())
                            })
                            .cloned()
                            .collect();
                        this.remote.made.retain_unconfirmed(&confirmed);
                        let expired_made = this.remote.made.expire(now);
                        for id in &expired_made {
                            this.threads.remove(id);
                            this.failed_on_account.remove(id);
                            this.pending_updates.forget(id);
                        }
                        // A destination's first index row can lag behind a
                        // reconnect. Keep known remote rows until the remote
                        // index reconciles them, including moves in flight,
                        // except placeholders whose TTL just expired.
                        for old in before.values().filter(|t| {
                            !expired_made.contains(&t.id)
                                && (t.is_remote() || this.remote.made.contains(&t.id))
                        }) {
                            this.threads
                                .entry(old.id.clone())
                                .or_insert_with(|| old.clone());
                        }
                        // Open panes take the summaries as they are now: on
                        // a reconnect this list is the only word of what
                        // changed while it was away (a loose-ends check that
                        // finished then isn't sent again), and each pane's
                        // reload reads its own summary (Codex's review, 12 Nov).
                        this.sync_thread_panes(&reload, cx);
                        if cleanup {
                            crate::terminal::list_loaded(&this.threads, cx);
                        }
                        this.note_failed_accounts(&before);
                        // A move that failed while the app only heard of it
                        // through a new list (another runner's thread, or
                        // while it was reconnecting) says why as well.
                        let failed_move = this
                            .threads
                            .values()
                            .find_map(|t| before.get(&t.id).and_then(|b| t.move_failure(b)));
                        if let Some(message) = failed_move {
                            this.show_error(message, cx);
                        }
                        // Other runners' rows stay listed beside these (and
                        // kept threads no longer listed go, remote.rs).
                        this.apply_remote_index(false, cx);
                        this.list_error = None;
                        this.sidebar.loaded = true;
                        this.consider_milestone(cx);
                        this.refresh_dock_badge();
                        this.open_pending(cx);
                        this.try_waiting_link(cx);
                    }
                    // A load the connection cut off says nothing here: the
                    // connection banner speaks for that (quietly through a
                    // restart), and the list loads again once it's back. A
                    // restart's drop put "The connection to the runner
                    // closed" under the search box (Codex's review, 13 Nov).
                    // Not a timeout: the socket's still up then, and nothing
                    // would load the list again (Codex's second look).
                    Err(e)
                        if matches!(
                            e.code,
                            threadbear_client::runner::NOT_CONNECTED
                                | threadbear_client::runner::CLOSED
                        ) => {}
                    Err(e) => this.list_error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Whether the runner has schedules at all, and how many are active
    /// (`schedulesSupported`, `activeScheduleCount`), for the activity bar.
    pub(crate) fn load_schedules(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "schedules.list", json!({})).await;
            this.update(cx, |this, cx| {
                if let Ok(v) = res {
                    this.schedules_supported = true;
                    this.set_schedules(&v["schedules"], cx);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn runner_settings(&self) -> Option<&Value> {
        self.runner_settings_state.displayed()
    }

    pub(crate) fn settings_error(&self) -> Option<&str> {
        self.runner_settings_state.error()
    }

    pub(crate) fn settings_unsupported(&self) -> bool {
        self.runner_settings_state.unsupported()
    }

    /// The runner's settings (`settings.get`), for the pages that show some
    /// of them (the Librarian's Runs on), and Settings once it's here.
    pub(crate) fn load_runner_settings(&mut self, cx: &mut Context<Self>) {
        let token = self.runner_settings_state.begin_get();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "settings.get", json!({})).await;
            this.update(cx, |this, cx| {
                let applied = match res {
                    Ok(v) => this
                        .runner_settings_state
                        .on_get_ok(token, v["settings"].clone()),
                    // A runner from before settings.
                    Err(e) if e.code == -32601 => {
                        this.runner_settings_state.on_get_unsupported(token)
                    }
                    Err(_) => false,
                };
                if applied {
                    this.sync_default_folder(cx);
                    this.load_project_tasks(cx);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// Reads the synced model-picker favourites from the runner (`starredModels.get`).
    pub(crate) fn load_starred_models(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "starredModels.get", json!({})).await;
            this.update(cx, |this, cx| {
                if let Ok(v) = res {
                    this.apply_starred_snapshot(&v, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn apply_starred_snapshot(&mut self, value: &Value, cx: &mut Context<Self>) {
        use threadbear_core::starred_models::{SnapshotEffect, StarredSnapshot};
        let snapshot = StarredSnapshot::decode(value);
        let effect = self
            .starred_sync
            .on_server_snapshot(snapshot, &self.new_thread.prefs.starred_models);
        match effect {
            SnapshotEffect::None => {}
            SnapshotEffect::Apply(models) => {
                if self.new_thread.prefs.starred_models != models {
                    self.new_thread.prefs.starred_models = models;
                    self.new_thread.save();
                    cx.notify();
                }
            }
            SnapshotEffect::Send(save) => self.send_starred_save(save, cx),
        }
    }

    pub(crate) fn save_starred_models(&mut self, before: Vec<String>, cx: &mut Context<Self>) {
        let models = self.new_thread.prefs.starred_models.clone();
        if let Some(save) = self.starred_sync.queue_save(models, false, before) {
            self.send_starred_save(save, cx);
        }
    }

    fn send_starred_save(
        &mut self,
        save: threadbear_core::starred_models::StarredSave,
        cx: &mut Context<Self>,
    ) {
        use threadbear_core::starred_models::SaveOutcome;
        let client = self.client.clone();
        let seq = save.seq;
        let mut params = json!({ "models": save.models });
        if save.only_if_unset {
            params["onlyIfUnset"] = json!(true);
        }
        cx.spawn(async move |this, cx| {
            let res = call(client, "starredModels.set", params).await;
            this.update(cx, |this, cx| {
                let outcome = match res {
                    Ok(v) => {
                        let synced = v["synced"].as_bool().unwrap_or(false);
                        let rev = v["rev"].as_u64().unwrap_or(1);
                        let saved = v["models"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|x| x.as_str().map(str::to_owned))
                                    .collect()
                            })
                            .unwrap_or_else(|| save.models.clone());
                        this.starred_sync.on_save_ok(seq, synced, saved, rev)
                    }
                    Err(e) => {
                        let unsupported = e.code == -32601;
                        let outcome = this.starred_sync.on_save_err(seq, unsupported);
                        if matches!(outcome, SaveOutcome::Rollback(_)) {
                            this.show_error(
                                format!("Couldn't save starred models: {}", e.message),
                                cx,
                            );
                        }
                        outcome
                    }
                };
                match outcome {
                    SaveOutcome::Done => {}
                    SaveOutcome::Apply(models) | SaveOutcome::Rollback(models) => {
                        if this.new_thread.prefs.starred_models != models {
                            this.new_thread.prefs.starred_models = models;
                            this.new_thread.save();
                            cx.notify();
                        }
                    }
                    SaveOutcome::SendNext(next) => this.send_starred_save(next, cx),
                }
            })
            .ok();
        })
        .detach();
    }

    /// Reads synced cross-device preferences from the runner (`userPrefs.get`).
    pub(crate) fn load_user_prefs(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        let connection = self.user_prefs_sync.connection();
        cx.spawn(async move |this, cx| {
            let res = call(client, "userPrefs.get", json!({})).await;
            this.update(cx, |this, cx| match res {
                Ok(v) => this.apply_user_prefs_snapshot(&v, cx),
                Err(_) => this.stop_asking_for_task_views(connection, cx),
            })
            .ok();
        })
        .detach();
        // A runner whose backend never answers doesn't hold the starter
        // views back for good: they're made here, and a synced list that
        // comes later still replaces them.
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(std::time::Duration::from_secs(30))
                .await;
            this.update(cx, |this, cx| {
                this.stop_asking_for_task_views(connection, cx)
            })
            .ok();
        })
        .detach();
    }

    /// The saved views stay on this Mac for this connection, if it's still
    /// the one asked on and nothing's been heard.
    fn stop_asking_for_task_views(&mut self, connection: u64, cx: &mut Context<Self>) {
        use threadbear_core::user_prefs::TaskViewsSync;
        if self.user_prefs_sync.connection() != connection
            || self.user_prefs_sync.task_views_sync() != TaskViewsSync::Asking
        {
            return;
        }
        self.user_prefs_sync
            .set_task_views_sync(TaskViewsSync::Local);
        if self.tasks.workspace {
            self.make_starter_views_once(cx);
        }
    }

    fn local_user_prefs_patch(&self) -> threadbear_core::user_prefs::UserPrefsPatch {
        use threadbear_core::user_prefs::{LastPickerPrefs, UserPrefsPatch};
        let last_picker =
            LastPickerPrefs::from_remembered_for_pools(&self.new_thread.prefs.remembered, |id| {
                self.logins.pool(id).is_some_and(|p| !p.folders.is_empty())
            });
        let synced_accent = match self.settings.saved.accent.as_deref() {
            Some("custom") => None,
            Some(other) => Some(other.to_owned()),
            None => Some("system".to_owned()),
        };
        UserPrefsPatch {
            recent_slash: Some(self.new_thread.prefs.recent_slash.clone()),
            last_picker: (!last_picker.is_empty()).then_some(last_picker),
            accent: synced_accent,
            dictation_words: None,
            // Not before the starters are made: this seeds an unset
            // field, and the starters never replace a list that's there.
            task_views: self
                .settings
                .saved
                .task_views
                .clone()
                .filter(|_| self.settings.saved.task_view_starters == Some(true)),
        }
    }

    pub(crate) fn apply_user_prefs_snapshot(&mut self, value: &Value, cx: &mut Context<Self>) {
        use threadbear_core::user_prefs::{TaskViewsSync, UserPrefsSnapshot};
        let (synced, snapshot) = UserPrefsSnapshot::decode_envelope(value);
        self.user_prefs_sync
            .set_task_views_sync(TaskViewsSync::from_envelope(value));
        let local = self.local_user_prefs_patch();
        let effect = self
            .user_prefs_sync
            .on_server_snapshot(synced, snapshot, &local);
        if !effect.apply.is_empty() {
            self.apply_user_prefs_patch(effect.apply, cx);
        }
        if let Some(save) = effect.send {
            self.send_user_prefs_save(save, cx);
        }
        // Now it's known whether there's a synced list: one was adopted
        // just above, else the starters can be made (and go up).
        if self.tasks.workspace {
            self.make_starter_views_once(cx);
        }
        // After the starters, so changes made before them go up with them.
        self.send_unsynced_task_views(cx);
    }

    fn apply_user_prefs_patch(
        &mut self,
        patch: threadbear_core::user_prefs::UserPrefsPatch,
        cx: &mut Context<Self>,
    ) {
        if let Some(list) = patch.task_views {
            self.take_server_task_views(list, cx);
        }
        let mut prefs_changed = false;
        if let Some(recent) = patch.recent_slash {
            if self.new_thread.prefs.recent_slash != recent {
                self.new_thread.prefs.recent_slash = recent;
                prefs_changed = true;
            }
        }
        if let Some(lp) = patch.last_picker {
            if lp.apply_to_remembered(&mut self.new_thread.prefs.remembered) {
                prefs_changed = true;
            }
        }
        if prefs_changed {
            self.new_thread.save();
            cx.notify();
        }
        if let Some(accent_name) = patch
            .accent
            .filter(|_| crate::style::accent_choice() != crate::style::Accent::Custom)
        {
            let accent = crate::style::Accent::from_name(&accent_name);
            let saved_val =
                (accent != crate::style::Accent::System).then(|| accent.name().to_owned());
            if self.settings.saved.accent != saved_val || crate::style::accent_choice() != accent {
                crate::style::set_accent_choice(accent, cx);
                self.settings.saved.accent = saved_val;
                self.settings.save();
                cx.refresh_windows();
                cx.notify();
            }
        }
    }

    pub(crate) fn save_user_prefs(
        &mut self,
        patch: threadbear_core::user_prefs::UserPrefsPatch,
        baseline: threadbear_core::user_prefs::UserPrefsPatch,
        cx: &mut Context<Self>,
    ) {
        if let Some(save) = self.user_prefs_sync.queue_save(patch, false, baseline) {
            self.send_user_prefs_save(save, cx);
        }
    }

    pub(crate) fn send_user_prefs_save(
        &mut self,
        save: threadbear_core::user_prefs::PrefsSave,
        cx: &mut Context<Self>,
    ) {
        use threadbear_core::user_prefs::UserPrefsSnapshot;
        let client = self.client.clone();
        let seq = save.seq;
        let mut params = json!({ "patch": save.patch.to_json() });
        if save.only_if_unset {
            params["onlyIfUnset"] = json!(true);
        }
        cx.spawn(async move |this, cx| {
            let res = call(client, "userPrefs.set", params).await;
            this.update(cx, |this, cx| {
                let answered = matches!(&res, Ok(v) if UserPrefsSnapshot::decode_envelope(v).0);
                let effect = match res {
                    Ok(v) => {
                        let (synced, snapshot) = UserPrefsSnapshot::decode_envelope(&v);
                        this.user_prefs_sync.on_save_ok(seq, synced, snapshot)
                    }
                    Err(e) => {
                        let unsupported = e.code == -32601;
                        let effect = this.user_prefs_sync.on_save_err(seq, unsupported);
                        if effect.failed_user_save {
                            this.show_error(
                                format!("Couldn't save preferences: {}", e.message),
                                cx,
                            );
                        }
                        effect
                    }
                };
                if !effect.apply.is_empty() {
                    this.apply_user_prefs_patch(effect.apply, cx);
                }
                if let Some(next) = effect.send {
                    this.send_user_prefs_save(next, cx);
                }
                // Unsynced view changes still owed: one queued behind
                // another save can be dropped. Only after a synced answer:
                // a failure isn't tried again at once (the next snapshot
                // does that).
                if answered {
                    this.send_unsynced_task_views(cx);
                }
            })
            .ok();
        })
        .detach();
    }

    /// Keeps `self.logins.defaults.cwd` aligned with `runner_settings_state` so
    /// changing the default folder (from Settings or `tb rpc settings.update`)
    /// takes effect for new threads right away without restarting the app (#78).
    fn sync_default_folder(&mut self, cx: &mut Context<Self>) {
        let Some(settings) = self.runner_settings_state.displayed() else {
            return;
        };
        if !self.logins.apply_settings(settings) {
            return;
        }
        if self.new_thread.picks.cwd.is_none()
            && self.new_thread.picks.runner.is_none()
            && self.new_thread.picks.service.is_none()
        {
            let had_warm = self.new_thread.warm_asked.take().is_some();
            self.new_thread.warm = None;
            if had_warm {
                self.warm_new_thread(cx);
            }
        }
    }

    /// `updateSettings`: shown at once; queued behind any in-flight update so
    /// the runner applies edits in order and an earlier reply cannot overwrite
    /// a newer local change. `change` is what `settings.update` takes.
    pub(crate) fn update_runner_settings(&mut self, change: Value, cx: &mut Context<Self>) {
        let next = self.runner_settings_state.queue_update(change);
        self.sync_default_folder(cx);
        cx.notify();
        if let Some((seq, change)) = next {
            self.send_runner_settings_update(seq, change, cx);
        }
    }

    fn send_runner_settings_update(&mut self, seq: u64, change: Value, cx: &mut Context<Self>) {
        use threadbear_core::runner_settings::{UpdateErrorKind, UpdateOutcome};

        let going = crate::call_action(self.client.clone(), "settings.update", change);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                let outcome = match res {
                    Ok(v) => this
                        .runner_settings_state
                        .on_update_ok(seq, v["settings"].clone()),
                    Err(e) => {
                        let kind = if !this.connected()
                            || matches!(
                                e.code,
                                threadbear_client::runner::NOT_CONNECTED
                                    | threadbear_client::runner::CLOSED
                            ) {
                            UpdateErrorKind::Disconnected
                        } else if e.code == threadbear_client::runner::TIMED_OUT {
                            UpdateErrorKind::TimedOut
                        } else {
                            UpdateErrorKind::Rejected
                        };
                        this.runner_settings_state
                            .on_update_err(seq, e.message, kind)
                    }
                };
                if let UpdateOutcome::Applied {
                    next,
                    should_reload,
                } = outcome
                {
                    if let Some((next_seq, next_change)) = next {
                        this.send_runner_settings_update(next_seq, next_change, cx);
                    }
                    if should_reload {
                        this.load_runner_settings(cx);
                    }
                    this.sync_default_folder(cx);
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }

    /// Settings › General › Appearance: this app's own, kept in its settings
    /// file (`AppAppearance`).
    pub(crate) fn set_appearance(
        &mut self,
        appearance: crate::style::Appearance,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        crate::style::set_appearance(appearance, window, cx);
        self.settings.saved.appearance =
            (appearance != crate::style::Appearance::System).then(|| appearance.name().to_owned());
        self.save_settings_soon(cx);
        cx.notify();
    }

    /// A Settings section's bear button: a new thread in the main window,
    /// in front, its box started with what it's about for the person to
    /// finish and send. Words already in the new-thread box stay, with
    /// these after them.
    pub(crate) fn start_thread_about(
        &mut self,
        words: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.activate_window();
        self.set_mode(crate::shell::SidebarMode::Inbox, cx);
        self.new_thread(cx);
        let composer = self.ensure_new_composer(window, cx);
        let input = composer.read(cx).input.clone();
        input.update(cx, |state, cx| {
            let had = state.value().to_string();
            let text = if had.trim().is_empty() {
                words
            } else {
                format!("{}\n\n{words}", had.trim_end())
            };
            state.set_value(text, window, cx);
        });
        let handle = input.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
        crate::web_panels::keyboard_to_app(window);
        cx.notify();
    }

    /// Appearance's accent (`style::Accent`), kept in this app's settings file.
    pub(crate) fn set_accent(
        &mut self,
        accent: crate::style::Accent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use threadbear_core::user_prefs::UserPrefsPatch;
        let before = match self.settings.saved.accent.as_deref() {
            Some("custom") | None => "system".to_owned(),
            Some(other) => other.to_owned(),
        };
        crate::style::set_accent_choice(accent, cx);
        self.settings.saved.accent =
            (accent != crate::style::Accent::System).then(|| accent.name().to_owned());
        self.look_changed(window, cx);
        if accent != crate::style::Accent::Custom {
            self.save_user_prefs(
                UserPrefsPatch {
                    accent: Some(accent.name().to_owned()),
                    ..Default::default()
                },
                UserPrefsPatch {
                    accent: Some(before),
                    ..Default::default()
                },
                cx,
            );
        }
    }

    /// Appearance's Custom accent hex (`0xrrggbb`), per-device.
    pub(crate) fn set_custom_accent(
        &mut self,
        colour: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        crate::style::set_custom_accent(colour, cx);
        self.settings.saved.accent = Some(crate::style::Accent::Custom.name().to_owned());
        self.settings.saved.accent_custom = Some(threadbear_core::accent::format_hex(colour));
        self.look_changed(window, cx);
    }

    /// Appearance's Background colour for the Dark (`dark = true`) or Light
    /// (`dark = false`) look. `None` restores the system window background.
    /// Returns `false` if `Some(colour)` fails the 4.5:1 text-readability guard.
    pub(crate) fn set_background(
        &mut self,
        dark: bool,
        colour: Option<u32>,
        remember_as_custom: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !crate::style::set_background_override(dark, colour, cx) {
            return false;
        }
        let hex = colour.map(threadbear_core::accent::format_hex);
        if dark {
            self.settings.saved.background_dark = hex.clone();
            if remember_as_custom {
                crate::style::remember_custom_background(true, colour);
                self.settings.saved.background_dark_custom = hex;
            }
        } else {
            self.settings.saved.background_light = hex.clone();
            if remember_as_custom {
                crate::style::remember_custom_background(false, colour);
                self.settings.saved.background_light_custom = hex;
            }
        }
        self.look_changed(window, cx);
        true
    }

    /// Appearance's Spacing: Compact or Roomy.
    pub(crate) fn set_compact(&mut self, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        crate::style::set_compact(on);
        self.settings.saved.compact = on.then_some(true);
        self.look_changed(window, cx);
    }

    /// Appearance's Font (`style::Font`).
    pub(crate) fn set_font(
        &mut self,
        font: crate::style::Font,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        crate::style::set_font_choice(font, cx);
        // Only a choice other than the default is saved, so a change of default
        // reaches everyone who never picked one.
        self.settings.saved.font =
            (font != crate::style::Font::DEFAULT).then(|| font.name().to_owned());
        self.look_changed(window, cx);
    }

    /// After an accent, spacing or font change: saved, and the open thread's
    /// rows measured again, as a zoom does (`set_zoom`).
    fn look_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(pane) = &self.pane {
            pane.update(cx, |p, cx| p.remeasure_rows(cx));
        }
        self.save_settings_soon(cx);
        window.refresh();
        cx.refresh_windows();
        cx.notify();
    }

    /// The providers whose logins can run small jobs (`smallJobs`).
    pub(crate) fn small_job_providers(&self) -> Vec<String> {
        self.small_jobs.clone()
    }

    pub(crate) fn open(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        self.open_with(id, None, window, cx);
    }

    /// `open`, with the pane of a thread brought back from a panel of its own
    /// (thread_panels.rs), which goes on reading it rather than reading it again.
    pub(crate) fn open_with(
        &mut self,
        id: String,
        moved: Option<Entity<ThreadPane>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // How it comes in (open_motion.rs): taken now, so an open that goes
        // nowhere doesn't leave it for the next one. One brought back from a
        // panel of its own was on screen a moment ago.
        let opening = if moved.is_some() {
            crate::open_motion::Opening::Still
        } else {
            self.opening.take()
        };
        // A thread (its own row, say) in place of one of its sub-agents.
        self.close_subagent(cx);
        // A thread in place of an archived session (archive_search.rs).
        self.archive.open = None;
        // A thread open in a panel of its own is shown there.
        if moved.is_none() && self.open_in_its_panel(&id, cx) {
            return;
        }
        if self.selected.as_deref() == Some(id.as_str()) {
            // Open already, behind a page (a schedule's target was clicked,
            // or a project's page): the page goes.
            if self.shows_home || self.projects.open.is_some() {
                self.shows_home = false;
                self.projects.open = None;
                self.note_navigation();
                cx.notify();
            }
            return;
        }
        let Some(summary) = self.threads.get(&id).cloned() else {
            return;
        };
        // A menu still up (the ... menu, a row's) closes, as a click outside
        // it would: the new thread's message box takes the keyboard below, so
        // Escape could no longer reach it (Next Inbox Thread, bug hunt 11 Dec).
        self.sidebar.menu = None;
        // Another runner's thread: its logins fill the pickers once they've
        // come (`openClient`'s `loadRelayLogins`).
        if let Some(runner) = summary.runner_id.clone() {
            self.load_remote_logins(runner, cx);
        }
        // Kept loaded since it was last open: shown as it was at once, and
        // caught up if it needs to be (pane_cache.rs). Taken out before the
        // open one goes in, which could otherwise push it out. A pane brought
        // from a panel is the thread's one, and a kept one can't be too.
        // For the switch's line in the log (ThreadPane::log_read), before
        // taking from and adding to the kept ones changes them.
        let why = (
            if self.kept.was_evicted(&id) {
                "evicted"
            } else {
                "new"
            },
            self.kept.len(),
        );
        let kept = self.kept.take(&id, cx).filter(|_| moved.is_none());
        // The thread that was open stays loaded, for switching back.
        self.leave_pane(cx);
        let client = self.client.clone();
        let composer = self.composer_for(&id, window, cx);
        self.selected = Some(id);
        self.shows_home = false;
        self.projects.open = None;
        let pane = match (moved, kept) {
            (Some(pane), _) => pane,
            (None, Some(pane)) => {
                threadbear_client::log::write(
                    "switch",
                    &format!(
                        "id={} from=kept up_s={}",
                        crate::thread::short_id(&summary.id),
                        crate::app_log::uptime_s()
                    ),
                );
                pane.update(cx, |p, cx| {
                    p.summary_changed(&summary, cx);
                    p.shown_again(cx);
                });
                pane
            }
            (None, None) => cx.new(|cx| {
                let mut pane =
                    ThreadPane::new(client, ThreadSummary::clone(&summary), composer.clone(), cx);
                pane.timing.why = Some(why);
                pane
            }),
        };
        let reduce = cx.reduce_motion();
        pane.update(cx, |p, _| {
            p.entering = crate::open_motion::Entering::new(opening, reduce)
        });
        self.opening.last = self.selected.clone().map(|id| (id, opening));
        composer.update(cx, |c, cx| {
            c.attach(pane.downgrade());
            c.focus(window, cx);
            crate::web_panels::keyboard_to_app(window);
            cx.notify();
        });
        // A thread: link in the transcript opens that thread.
        self.pane_events = Some(cx.subscribe_in(
            &pane,
            window,
            |this, _, event: &crate::rows::OpenThreadRequest, window, cx| {
                this.open_thread_link(&event.0, window, cx)
            },
        ));
        self.pane = Some(pane);
        self.note_navigation();
        cx.notify();
    }

    /// A `thread:` link (its id or a unique start of one) opens that thread.
    /// One that matches none, or several, beeps and says why: a beep alone
    /// left Mike clicking a link to a thread archived on bruce (another
    /// machine's archived threads aren't listed here) and wondering why
    /// nothing opened (6 Nov; `openThreadLink`).
    pub(crate) fn open_thread_link(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let matches: Vec<String> = self
            .threads
            .keys()
            .filter(|k| *k == id || k.starts_with(id))
            .cloned()
            .collect();
        if let [only] = matches.as_slice() {
            // In the Inbox view, its section unfolded and its row in view,
            // as Swift's `openThread` has it.
            self.reveal_thread(only, cx);
            return self.open(only.clone(), window, cx);
        }
        crate::composer_answers::beep();
        self.show_error(
            threadbear_core::thread_link::unopened_link_message(matches.len()),
            cx,
        );
    }

    /// The pane holding a thread now, if one does: the main panel's, the
    /// thread's own panel, or one kept loaded. Not a sub-agent's, which shows
    /// another transcript.
    pub(crate) fn pane_for(&self, id: &str, cx: &App) -> Option<Entity<ThreadPane>> {
        let main = self.pane.clone().filter(|p| {
            let p = p.read(cx);
            p.summary.id == id && p.subagent_id.is_none()
        });
        // A thread kept loaded (pane_cache.rs) hears too, so it's right
        // when it's shown again.
        main.or_else(|| self.thread_panel_pane(id))
            .or_else(|| self.kept.get(id, cx))
    }

    /// Stores a thread summary a call's reply carried (a share's, a project
    /// change's, a new thread's), keeping what only this app knows about
    /// the row it replaces: which runner it's on, and another runner's
    /// share (`keep_local_marks`). Every reply's summary goes in this way.
    pub(crate) fn store_reply_summary(&mut self, mut t: ThreadSummary) {
        let old = self.threads.get(&t.id).cloned();
        threadbear_core::inbox::keep_local_marks(&mut t, old.as_deref());
        let now = crate::now_ms();
        self.starting_moves.dress(&mut t, now);
        self.pending_updates.dress(&mut t, now);
        if let Some(b) = self.remote.box_of(t.runner_id.as_deref()) {
            threadbear_core::sidebar::dress_box(&mut t, b);
        }
        self.threads.insert(t.id.clone(), Arc::new(t));
    }

    /// Pushes the current `self.threads[id]` summary to every open or kept pane
    /// showing `id`.
    pub(crate) fn notify_panes_summary(&self, id: &str, cx: &mut Context<Self>) {
        let Some(t) = self.threads.get(id).cloned() else {
            return;
        };
        if let Some(pane) = &self.pane {
            if pane.read(cx).summary.id == id {
                pane.update(cx, |p, cx| p.summary_changed(&t, cx));
            }
        }
        if let Some(pane) = &self.subagent_pane {
            if pane.read(cx).summary.id == id {
                pane.update(cx, |p, cx| p.summary_changed(&t, cx));
            }
        }
        if let Some(pane) = self.thread_panel_pane(id) {
            pane.update(cx, |p, cx| p.summary_changed(&t, cx));
        }
        if let Some(pane) = self.kept.get(id, cx) {
            pane.update(cx, |p, cx| p.summary_changed(&t, cx));
        }
    }

    /// A thread's message box, kept while others are open so what's typed
    /// stays with it, and made (with its words from before a quit) the first
    /// time it's wanted.
    pub(crate) fn composer_for(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<Composer> {
        if let Some(composer) = self.composers.get(id) {
            return composer.clone();
        }
        let (client, app) = (self.client.clone(), cx.entity().downgrade());
        let composer = cx.new(|cx| Composer::new(Some(id.to_owned()), client, app, window, cx));
        self.composers.insert(id.to_owned(), composer.clone());
        self.restore_saved_draft(id, &composer, cx);
        composer
    }

    /// Nothing open: the new-thread screen's place in the history. For going
    /// Back to it (`show(place)` with no thread).
    /// A sub-agent's transcript in the main panel, with its thread selected
    /// under it (`selectSubagent`): Back, or opening a thread, puts the
    /// thread back.
    pub(crate) fn open_subagent(
        &mut self,
        thread_id: String,
        subagent_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.selected.as_deref() != Some(thread_id.as_str()) || self.shows_home {
            self.open(thread_id.clone(), window, cx);
        }
        self.close_subagent(cx);
        let (Some(summary), Some(composer)) = (
            self.threads.get(&thread_id).cloned(),
            self.composers.get(&thread_id).cloned(),
        ) else {
            return;
        };
        let client = self.client.clone();
        let pane = cx.new(|cx| {
            ThreadPane::new_subagent(
                client,
                ThreadSummary::clone(&summary),
                subagent_id.clone(),
                composer,
                cx,
            )
        });
        // A thread: link in its transcript opens that thread, as in a thread's.
        self.subagent_events = Some(cx.subscribe_in(
            &pane,
            window,
            |this, _, event: &crate::rows::OpenThreadRequest, window, cx| {
                this.open_thread_link(&event.0, window, cx)
            },
        ));
        self.subagent = Some((thread_id, subagent_id));
        self.subagent_pane = Some(pane);
        cx.notify();
    }

    /// Back to the thread from one of its sub-agents.
    pub(crate) fn close_subagent(&mut self, cx: &mut Context<Self>) {
        if self.subagent.take().is_some() {
            self.subagent_pane = None;
            self.subagent_events = None;
            cx.notify();
        }
    }

    pub(crate) fn select_none(&mut self, cx: &mut Context<Self>) {
        self.close_subagent(cx);
        self.leave_pane(cx);
        self.selected = None;
        self.shows_home = false;
        self.projects.open = None;
        self.note_navigation();
        cx.notify();
    }

    /// The main panel's thread stops being shown there: it's kept loaded
    /// (pane_cache.rs), still subscribed, for switching back to it.
    pub(crate) fn leave_pane(&mut self, cx: &mut Context<Self>) {
        self.pane_events = None;
        if let Some(old) = self.pane.take() {
            self.kept.keep(old, cx);
        }
    }

    #[cfg(feature = "automation")]
    pub(crate) fn snooze_open(
        &mut self,
        seconds: i64,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let id = self.selected.clone().ok_or("no thread open")?;
        let until = iso_time(now_ms() + seconds * 1000);
        let local = until.clone();
        self.update_thread(
            &id,
            move |t| t.snoozed_until = Some(local),
            json!({ "snoozedUntil": until }),
            cx,
        );
        Ok(())
    }

    /// A script's command's box: with `thread` (its id, or its start), that
    /// thread's own (in a panel of its own, say); otherwise the main panel's.
    #[cfg(feature = "automation")]
    pub(crate) fn composer_for_command(
        &self,
        cmd: &Value,
        cx: &App,
    ) -> Result<Entity<Composer>, String> {
        let Some(start) = cmd["thread"].as_str() else {
            return self.composer(cx).ok_or_else(|| "no thread open".into());
        };
        let id = self.thread_id_from(start)?;
        self.composers
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("{id} has no message box yet"))
    }

    /// The open thread's message box, or the new-thread page's: ⇧⌘A's, and
    /// the test driver's.
    pub(crate) fn composer(&self, cx: &App) -> Option<Entity<Composer>> {
        self.pane
            .as_ref()
            .map(|p| p.read(cx).composer.clone())
            .or_else(|| self.new_thread.composer.clone())
    }

    #[cfg(feature = "automation")]
    pub(crate) fn set_row_open(
        &mut self,
        row: &str,
        open: bool,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let Some(pane) = &self.pane else {
            return Err("no thread open".into());
        };
        pane.update(cx, |p, cx| p.set_row_open(row, open, cx))
    }

    #[cfg(feature = "automation")]
    pub(crate) fn load_all_events(&mut self, cx: &mut Context<Self>) {
        if let Some(pane) = &self.pane {
            pane.update(cx, |p, cx| p.load_all_events(cx));
        }
    }

    /// Runs `f` on the open pane, for the automation commands.
    #[cfg(feature = "automation")]
    pub(crate) fn update_pane<R>(
        &mut self,
        cx: &mut Context<Self>,
        f: impl FnOnce(&mut ThreadPane, &mut Context<ThreadPane>) -> R,
    ) -> Result<R, String> {
        let Some(pane) = &self.pane else {
            return Err("no thread open".into());
        };
        Ok(pane.update(cx, f))
    }

    /// A thread named by the start of its id, as the Swift app's automation has it.
    #[cfg(feature = "automation")]
    pub(crate) fn thread_id_from(&self, start: &str) -> Result<String, String> {
        // A whole id is that thread, though another's id starts with it.
        if self.threads.contains_key(start) {
            return Ok(start.to_owned());
        }
        let mut found = self.threads.keys().filter(|id| id.starts_with(start));
        match (found.next(), found.next()) {
            (Some(id), None) => Ok(id.clone()),
            (None, _) => Err(format!("no thread starting {start:?}")),
            _ => Err(format!("more than one thread starts {start:?}")),
        }
    }

    /// The window as data, in the Swift app's shape (app/Sources/Threadbear/AppDump.swift).
    #[cfg(feature = "automation")]
    pub(crate) fn dump(&self, cx: &App) -> Value {
        // The Swift dump's names (`connectionName`).
        let connection = self.connection.name();
        let pane = self.pane.as_ref().map(|p| p.read(cx));
        let dock = self
            .dock
            .read(cx)
            .layout()
            .summary()
            .replace("threadbear.", "");
        let mut sidebar = self.sidebar_dump(cx);
        sidebar["mode"] = json!(self.mode.name());
        // The Scheduled view in the thread shape, as the Swift app's dump has it.
        if self.mode == SidebarMode::Scheduled {
            sidebar["sections"] = self.scheduled_dump()["sections"].clone();
        }
        let (librarian_sections, librarian_state) = self.librarian_dump();
        if self.mode == SidebarMode::Librarian {
            sidebar["sections"] = librarian_sections;
        }
        if self.mode == SidebarMode::Projects {
            sidebar["sections"] = self.projects_sidebar_dump();
        }
        sidebar["recipes"] = self.recipes_dump();
        sidebar["livePages"] = self.live_pages_dump(cx);
        sidebar["plugins"] = self.plugins_dump();
        if self.archive_on() {
            sidebar["archive"] = self.archive_search_dump(cx);
        }
        let mut dump = json!({
            "connection": connection,
            "selection": self.selection_dump(),
            "sidebar": sidebar,
            "composer": self.dump_composer(cx),
            "newThread": crate::new_thread::page_dump(self, cx),
            "palette": self.composer(cx).map_or(Value::Null, |c| c.read(cx).palette_dump(cx)),
            "moveSheet": self.move_sheet.as_ref().map_or(Value::Null, |s| s.read(cx).dump(cx)),
            "scheduleEditor": self.schedule_editor.as_ref().map_or(Value::Null, |e| e.read(cx).dump(cx)),
            // The Settings window while it's open, and what it shows.
            "settingsWindow": self.settings_window.as_ref().map_or(Value::Null, |(_, view)| view.read(cx).dump(cx)),
            // The page in the main panel in place of a thread (`showsHomePage`).
            "homePage": match self.home_page() {
                Some(SidebarMode::Scheduled) => self.scheduled_home_dump(),
                Some(SidebarMode::Projects) => json!({ "title": "Projects" }),
                Some(SidebarMode::Tasks) => json!({"title":"Tasks"}),
                Some(SidebarMode::LivePages) => json!({ "title": threadbear_core::live_pages::TITLE }),
                Some(SidebarMode::Plugins) => json!({ "title": threadbear_core::plugins_page::TITLE }),
                Some(_) => self.librarian_home_dump(),
                None => Value::Null,
            },
            // The librarian's state in words, once the runner has said.
            "librarian": librarian_state,
            // The transcript on show: a sub-agent's in place of its thread's.
            "transcript": self.subagent_pane.as_ref().map(|p| p.read(cx)).or(pane).map(|p| p.dump(cx)).unwrap_or_else(|| json!({ "rows": [] })),
            "subagent": self.subagent.as_ref().map(|(_, id)| id.clone()),
            "decisions": pane.and_then(|p| p.composer.read(cx).decision_lines(cx)),
            // A project's page in place of the thread, and the Projects page's
            // cards while it's showing (projects.rs, projects_page.rs).
            "project": self.project_page_dump(cx),
            "projectCards": self.project_cards_dump(),
            "watchTower": self.watch_tower_dump(),
            "banner": self.banner_dump(),
            "limit": self.limit_dump(cx),
            "error": self.error_message.clone(),
            "dock": dock,
            // Folded away with ⌘/ or closed, it isn't on screen (thread_panels.rs).
            "threadsShowing": self.threads_showing(cx),
            // Threads in panels of their own, and the one the main panel says
            // is open in its own panel (`OpenElsewhereNote`).
            "threadPanels": self.thread_panels_dump(cx),
            "openElsewhere": self.open_elsewhere(cx),
            // The keys shown beside the buttons while ⌘ is held (key_hints.rs).
            "keyHints": self.key_hints_dump(cx),
            "zoom": crate::style::zoom_percent(),
            "archivedNote": self.archived_note.as_ref().map(|n| n.thread.clone()),
            "inboxEndNote": self.inbox_end_note.as_ref().map(|n| n.why.name()),
            "rails": self.rails_dump(cx),
            // What Settings' Runners and Connectors and the Updates panel say.
            "runners": self.runners_dump(cx),
            "updates": self.updates_dump(cx),
            "connectors": self.connectors_dump(cx),
            "usage": self.usage_dump(cx),
            "header": self.header_dump(),
            "panels": self.side.read(cx).dump(cx),
            // Where the web runtime has got to (web_runtime.rs).
            "webRuntime": crate::web_runtime::dump(cx),
            // Diagrams and pages open full size, by block id (rich_window.rs).
            "richWindows": crate::rich_boxes::windows_dump(cx),
            // The web panels' pages, and the links that left them (web_panels.rs).
            "webPanels": crate::web_panels::dump(cx),
            "actions": self.side.read(cx).thread(cx).map(|t| crate::patches::actions_dump(self.side.read(cx), &t)).unwrap_or_else(|| json!([])),
            "terminal": crate::terminal::dump(self, cx),
        });
        // Whether the archived note is a hibernate's, outside the macro too.
        dump["archivedNoteHibernated"] = json!(self.archived_note.as_ref().map(|n| n.hibernated));
        // An archived session in the thread's place (archive_search.rs),
        // outside the macro, which is at its recursion limit.
        dump["archivePage"] = self.archive_page_dump(cx);
        // Any other note the window shows outside the banner and the error
        // bar: the sidebar's, when the list couldn't be read. Never the
        // connection's (Mike, 12 Nov: the raw error mid-restart).
        dump["notes"] = json!(self.list_error.iter().collect::<Vec<_>>());
        // What came across from the Swift app, while its note's up. Set
        // after, as the literal above is as long as serde_json's macro goes.
        dump["importNote"] = json!(self.import_note);
        // A virtual runner's thread waiting on a cloud token (token_card.rs).
        dump["tokenCard"] = self.token_card_dump();
        // A thread waiting to start on Cloud (cloud_card.rs).
        dump["cloudCard"] = self.cloud_card_dump();
        // Panels pinned to their threads (pinned_panels.rs).
        dump["pinnedPanels"] = self.pinned_panels_dump(cx);
        // GitHub PR panels open in the dock (pr_view.rs).
        dump["prPanels"] = self.pr_panels_dump(cx);
        // File and folder panels open in the dock (files.rs, folders.rs).
        dump["filePanels"] = self.file_panels_dump(cx);
        dump["artifactAccessRequests"] = json!(self
            .artifact_access_requests
            .iter()
            .map(|r| json!({
                "id": r.id,
                "slug": r.slug,
                "title": r.title,
                "requesterName": r.requester_name,
                "requestedAt": r.requested_at,
                "resolving": self.resolving_access_requests.get(&r.id),
            }))
            .collect::<Vec<_>>());
        // The open thread's review beside it (review_window/pane.rs).
        dump["reviewPane"] = self.review_pane_dump(cx);
        // The # thread picker over the box, while it's open (thread_palette.rs).
        dump["threadPicker"] = self
            .composer(cx)
            .map_or(Value::Null, |c| c.read(cx).thread_picker_dump(cx));
        // The : emoji list there (emoji_palette.rs).
        dump["emojiPicker"] = self
            .composer(cx)
            .map_or(Value::Null, |c| c.read(cx).emoji_picker_dump(cx));
        // The tour or a page's intro on show, and Finish setting up (tour.rs, setup_panel.rs).
        dump["tour"] = self.tour_dump(cx);
        dump["setup"] = self.setup_dump(cx);
        dump["hello"] = self.hello_dump();
        // Videos and PDFs up in the system's views, in any window (media_view.rs).
        dump["media"] = crate::media_view::dump();
        // The card a page swipe shows while it's under way (swipe_nav.rs).
        dump["pageSwipe"] = self.page_swipe_dump();
        // The last archive or hibernate flight: where it started and aimed,
        // and once it's landed, where the heading's box was (archive_flight.rs).
        dump["flight"] = self.flight.dump();
        // Whether motion is reduced (automation.rs): no flights or glides then.
        dump["reduceMotion"] = json!(cx.reduce_motion());
        dump["increaseContrast"] = json!(crate::style::increase_contrast(cx));
        dump["sidebarSelectionAlpha"] =
            json!(crate::style::sidebar_selection(cx, self.milestone.active).a);
        // How the last thread opened, and from the new-thread page, how far
        // its box dropped (open_motion.rs).
        dump["opening"] = self.opening.last.as_ref().map_or(Value::Null, |(id, how)| {
            let dropped = self
                .pane
                .as_ref()
                .filter(|_| self.selected.as_deref() == Some(id.as_str()))
                .and_then(|p| p.read(cx).entering.box_drop());
            json!({ "thread": id, "how": how.name(), "boxDrop": dropped })
        });
        dump["quilt"] = self.quilt_dump(cx);
        dump["milestoneNote"] = json!(self.milestone.note.map(threadbear_core::milestones::title));
        dump["systemAccent"] = json!(Rgba::from(crate::style::control_accent(cx)));
        // The small motions, as last seen (juice.feature): the row a click
        // last slid off (row_swipe.rs), and the card that last arrived in
        // the box while it was on screen (composer_card.rs).
        dump["juice"] = json!({
            "slidOff": self.sidebar.gestures.last_slid(),
            "cardArrived": self.composer(cx).and_then(|c| c.read(cx).card_arrival.last),
            "confetti": self.confetti.dump(cx),
            // The answer whose button last filled, as "ask:option", and how
            // many pictures have dropped into the box (composer_card.rs,
            // composer.rs); how long a reply's new words take to fade in.
            "answerFilled": self.composer(cx).and_then(|c| c.read(cx).card.last_fill).map(|(ask, option)| format!("{ask}:{option}")),
            "picturesDropped": self.composer(cx).map(|c| c.read(cx).pictures_dropped),
            "replyFadeMs": if cx.reduce_motion() { 0 } else { threadbear_core::juice::REPLY_FADE.as_millis() as u64 },
        });
        // ⌘K's box, while it's up (open_anything.rs).
        dump["anything"] = self.open_anything_dump(cx);
        // The last time the panels moved (a panel opened or closed): where
        // each panel was and went, and whether they're still on their way.
        dump["panelMotion"] = self.dock_view.read(cx).last_motion().map_or(Value::Null, |(from, to, moving)| {
            let rects = |frames: &std::collections::HashMap<String, threadbear_dock::Rect>| -> Value {
                frames.iter().map(|(panel, r)| (panel.replace("threadbear.", ""), json!({ "x": r.x.round(), "y": r.y.round(), "width": r.width.round(), "height": r.height.round() }))).collect::<serde_json::Map<_, _>>().into()
            };
            json!({ "from": rects(from), "to": rects(to), "moving": moving })
        });
        dump
    }

    /// Whether the panels are gliding or an archive flight is under way
    /// (automation's `motion`).
    #[cfg(feature = "automation")]
    pub(crate) fn moving(&self, cx: &App) -> bool {
        self.dock_view
            .read(cx)
            .last_motion()
            .is_some_and(|(_, _, moving)| moving)
            || self.flight.in_flight()
            || crate::open_motion::moving()
    }

    /// The composer's part of the dump (AppDump.composer).
    #[cfg(feature = "automation")]
    fn dump_composer(&self, cx: &App) -> Value {
        let composer = self.composer(cx);
        let composer = composer.as_ref().map(|c| c.read(cx));
        let mut out = json!({
            "draft": self.selected.clone().unwrap_or_else(|| "new".into()),
            "text": composer.map(|c| c.draft_text(cx)).unwrap_or_default(),
            "images": composer.map_or(0, |c| c.draft_images(cx)),
            "creating": self.selected.is_none() && self.new_thread.creating,
        });
        if let Some(composer) = composer {
            let data = composer.chip_data(cx);
            if let Some(t) = &data.summary {
                out["cwd"] = json!(t.cwd);
                out["account"] = json!(t.account_id);
                out["mode"] = json!(if t.permission_mode.is_empty() {
                    "full"
                } else {
                    t.permission_mode.as_str()
                });
                out["outside"] = json!(t.outside.as_ref().map(|o| o.source.as_str()));
            }
            if let Some(away) = &data.away {
                out["runner"] = json!(away.name);
            }
            out["chip"] = json!(crate::composer_chips::model_chip_text(&data));
            // The seq of the message being edited, as the Swift dump has it.
            out["editing"] = json!(composer.editing.as_ref().map(|e| e.seq));
            out["chipBadge"] = json!(crate::composer_chips::model_chip_badge_text(&data));
            // The box and its card locked while the thread moves, with what
            // the box says in place of its words.
            out["moving"] = json!(composer.moving_line(cx));
            // A running council's stage bar over the box (council_bar.rs).
            out["councilBar"] = composer.council_bar_dump(cx);
            // The refusal offer the box has over it (RefusalOffer), as its
            // button reads.
            let refused = composer.thread_id.is_some()
                && self
                    .open_thread()
                    .and_then(|t| self.refusal_target(t, cx))
                    .is_some();
            out["offerAbove"] = json!(refused.then_some(
                if self
                    .selected
                    .as_ref()
                    .is_some_and(|id| self.continuing_refusal.contains(id))
                {
                    "Continuing…"
                } else {
                    "Continue with Codex Sol"
                }
            ));
            // Whether the chips and the send button fit inside the box.
            let (row, send) = composer.controls_fit.get();
            out["chipsFit"] = json!(send <= row + 0.5);
            // The chips spinning while a login, pool or folder change lands.
            out["busy"] = json!(composer.busy_chips(cx));
            // Whether the box's caret is scrolled into its view: after a long
            // paste the end of it should show, not the start.
            out["caretInView"] =
                json!(composer.input.read(cx).cursor_layout().map(|(caret, _)| {
                    let input = composer.input.read(cx);
                    let view = input.input_bounds();
                    let top = caret.top() + input.scroll_offset().y;
                    let visible = if composer.thread_id.is_none() {
                        view.intersect(&self.new_thread.page_scroll.bounds())
                    } else {
                        view
                    };
                    top >= visible.top() - gpui::px(0.5)
                        && top + caret.size.height <= visible.bottom() + gpui::px(0.5)
                }));
            if let Some(card) = composer.card_lines(cx) {
                out["card"] = json!(card);
            }
            if let Some(sticky) = composer.sticky_bar_line(cx) {
                out["stickyCard"] = json!(sticky);
            }
            // The picks shown as chips while the open card is scrolled out of
            // view (composer_answers.rs).
            if let Some(answers) = composer.answer_chip_lines(cx) {
                out["answers"] = json!(answers);
            }
            // Changed drafts going with the message (composer_drafts.rs).
            let drafts = composer.draft_chip_lines(cx);
            if !drafts.is_empty() {
                out["drafts"] = json!(drafts);
            }
            // The Storybook story going with it (story_chip.rs).
            if let Some(story) = composer.story_chip(cx) {
                out["story"] = json!(story.name);
            }
            // The review beside the thread: its ticks, and which option's on
            // show (review_window/pane.rs).
            let (picks, at) = composer.review_pane_lines(cx);
            if !picks.is_empty() {
                out["reviewPicks"] = json!(picks);
            }
            if let Some(at) = at {
                out["reviewAt"] = json!(at);
            }
        }
        out
    }

    /// The sections with the search applied, as they're drawn.
    /// The sidebar's sections as they stand. Worked out again only when the
    /// threads, the search, the order or the schedules changed, or a snooze
    /// ran out since: the list, its badge and the arrow keys each ask for it,
    /// every frame, and sorting all of Mike's threads each time was half a
    /// frame's work (thread_map.rs).
    pub(crate) fn shown_sections(
        &self,
        cx: &App,
        now: i64,
    ) -> Rc<Vec<inbox::Section<Arc<ThreadSummary>>>> {
        let query = self.search.read(cx).value().trim().to_lowercase();
        let wakes = inbox::wakes(&self.scheduled.list);
        let changes = self.threads.changes();
        // A thread with a message on its way sorts under Running
        // (`inbox::as_sending`), so the outbox changing counts too.
        let outbox = crate::thread::outbox_changes(cx);
        // Nested threads (nested.rs) only with the experiment on, and not
        // while searching: a search lists what it found, each on its own row.
        let nested = query.is_empty() && self.nested_threads_on();
        // Priority first sorts by each thread's task (inbox_priority.rs):
        // worked out again when a task or the day changes.
        let priority = (self.sidebar.order == inbox::InboxOrder::Priority)
            .then(|| self.thread_task_index())
            .flatten();
        let tasks_key = priority.as_ref().map(|i| i.key);
        if let Some(c) = self.sections_cache.borrow().as_ref() {
            if c.changes == changes
                && c.tasks_key == tasks_key
                && c.outbox == outbox
                && c.query == query
                && c.order == self.sidebar.order
                && c.group == self.sidebar.group
                && c.section_order == self.sidebar.section_order
                && c.wakes == wakes
                && c.nested == nested
                && c.from <= now
                && now < c.until
            {
                return c.sections.clone();
            }
        }
        // A thread Mike has just sent a message to sorts as starting its turn
        // while the message is on its way, so a slow runner doesn't leave it
        // in the Inbox with a spinner on its bubble. Only these few are
        // copied; the rest are shared rows, so working them out again copies
        // pointers (thread_map.rs).
        let sending: Vec<Arc<ThreadSummary>> = crate::thread::sending(cx)
            .iter()
            .filter_map(|id| self.threads.get(id))
            .map(|t| Arc::new(inbox::as_sending(t)))
            .collect();
        let all = || {
            self.threads
                .values()
                .filter(|t| !sending.iter().any(|s| s.id == t.id))
                .chain(sending.iter())
        };
        // Groups sort by their members as the sections do, guesses included.
        let nesting =
            nested.then(|| Rc::new(threadbear_core::nested::Nesting::build(all(), now, &wakes)));
        let shown = all().filter(|t| query.is_empty() || inbox::matches(t, &query));
        let no_tiers = HashMap::new();
        let tiers = priority.as_ref().map(|i| &*i.tiers).unwrap_or(&no_tiers);
        let sections = inbox::sections_prioritized(
            shown,
            now,
            self.sidebar.order,
            &wakes,
            nesting.as_deref(),
            tiers,
        );
        let mut sections =
            threadbear_core::section_drag::reorder_sections(sections, &self.sidebar.section_order);
        // The Inbox's rows gathered into groups (not while searching: a search
        // lists what it found), so the arrow keys walk them as drawn.
        let mut groups = Vec::new();
        if query.is_empty() && self.sidebar.group != inbox::InboxGroup::None {
            if let Some(section) = sections.iter_mut().find(|s| s.key == "inbox") {
                let urgent =
                    |t: &Arc<ThreadSummary>| match nesting.as_ref().and_then(|n| n.group(&t.id)) {
                        Some(g) => g.needs_you > 0 || g.card,
                        None => t.wants_you(),
                    };
                let (rows, spans) = match self.sidebar.group {
                    inbox::InboxGroup::Project => inbox::group_rows(
                        std::mem::take(&mut section.rows),
                        inbox::project_group,
                        urgent,
                    ),
                    inbox::InboxGroup::Folder => inbox::group_rows(
                        std::mem::take(&mut section.rows),
                        inbox::folder_group,
                        urgent,
                    ),
                    _ => inbox::group_rows(
                        std::mem::take(&mut section.rows),
                        |t| self.machine_group(t),
                        urgent,
                    ),
                };
                section.rows = rows;
                groups = spans;
            }
        }
        let sections = Rc::new(sections);
        // Until the next snooze runs out, when a thread moves out of
        // Hibernating; nothing else in the sorting goes by the clock.
        let until = self
            .threads
            .values()
            .map(|t| &**t)
            .filter_map(|t| t.snoozed_until_ms())
            .filter(|at| *at > now)
            .min()
            .unwrap_or(i64::MAX);
        // And at midnight, when a task due tomorrow is due today.
        let until = if priority.is_some() {
            until.min(crate::inbox_priority::next_midnight_ms())
        } else {
            until
        };
        *self.sections_cache.borrow_mut() = Some(SectionsCache {
            changes,
            tasks_key,
            outbox,
            query,
            order: self.sidebar.order,
            group: self.sidebar.group,
            groups: Rc::new(groups),
            section_order: self.sidebar.section_order.clone(),
            wakes,
            nested,
            from: now,
            until,
            sections: sections.clone(),
            nesting,
        });
        sections
    }

    /// The Inbox's groups, as the sections were last worked out: none while
    /// it isn't grouped or a search is showing.
    pub(crate) fn shown_inbox_groups(&self, cx: &App, now: i64) -> Rc<Vec<inbox::GroupSpan>> {
        self.shown_sections(cx, now);
        self.sections_cache
            .borrow()
            .as_ref()
            .map(|c| c.groups.clone())
            .unwrap_or_default()
    }

    /// A thread's machine group: the runner it's on, this Mac's by name.
    fn machine_group(&self, t: &ThreadSummary) -> (String, String) {
        let title = self
            .runner_label(t)
            .unwrap_or_else(|| "This Mac".to_owned());
        (
            t.runner_id.clone().unwrap_or_else(|| "self".to_owned()),
            title,
        )
    }

    /// Which threads nest under which, as the sections were last worked out:
    /// None with the experiment off or while searching.
    pub(crate) fn shown_nesting(
        &self,
        cx: &App,
        now: i64,
    ) -> Option<Rc<threadbear_core::nested::Nesting>> {
        self.shown_sections(cx, now);
        self.sections_cache
            .borrow()
            .as_ref()
            .and_then(|c| c.nesting.clone())
    }

    /// Connected and signed in, as far as the app has heard.
    pub(crate) fn connected(&self) -> bool {
        self.connection.is_connected()
    }

    /// Connected, or waiting on a planned runner restart that will accept
    /// queued clicks as soon as the new runner is listening. Controls wired
    /// through `call_action` stay interactive while this holds.
    pub(crate) fn can_act(&self) -> bool {
        self.connected() || self.client.restart_under_way()
    }

    /// What a status from the client means for the phase, with the
    /// client's restart as it is now: plain data, as core can't see the
    /// client. The drop's reason in plain words (the raw one is in the log).
    fn connection_event(&self, status: &Status) -> threadbear_core::connection::Event {
        use threadbear_client::runner::Disconnect;
        use threadbear_core::connection::{Cause, Event, Gone};
        let restart_ends = self.restart_ends();
        match status {
            Status::Connected { .. } => Event::Connected { restart_ends },
            Status::Connecting { .. } => Event::Connecting { restart_ends },
            Status::Disconnected { kind, reason, .. } => Event::Disconnected {
                gone: Gone {
                    cause: match kind {
                        Disconnect::Lost => Cause::Lost,
                        Disconnect::Down => Cause::Down,
                        Disconnect::Refused => Cause::Refused,
                    },
                    // A refusal is the runner's own words, as they are.
                    reason: match kind {
                        Disconnect::Refused => reason.clone(),
                        Disconnect::Lost | Disconnect::Down => {
                            threadbear_client::runner::plain_reason(reason)
                        }
                    },
                },
                restart_ends,
            },
        }
    }

    /// When the restart the client knows of stops being one: from when it
    /// began, its patience on.
    fn restart_ends(&self) -> Option<std::time::Instant> {
        self.client
            .restart()
            .restarting_since()
            .map(|since| since + threadbear_client::restart::PATIENCE)
    }

    /// The client's restart has news (a notice, `runner.status`'s answer).
    pub(crate) fn restart_news(&mut self, cx: &mut Context<Self>) {
        let ends = self.restart_ends();
        self.advance_connection(threadbear_core::connection::Event::Restart { ends }, cx);
    }

    /// The one place the connection's phase moves: then a Clock at its
    /// next deadline, and a redraw.
    pub(crate) fn advance_connection(
        &mut self,
        event: threadbear_core::connection::Event,
        cx: &mut Context<Self>,
    ) {
        use threadbear_core::connection::{ConnectionPhase, Event};
        let now = std::time::Instant::now();
        let phase = std::mem::replace(&mut self.connection, ConnectionPhase::Connecting);
        self.connection = phase.next(event, now);
        self.connection_clock = self.connection.deadline().map(|at| {
            // A moment after, so the Clock finds the deadline passed.
            let wait = at.saturating_duration_since(now) + std::time::Duration::from_millis(50);
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(wait).await;
                this.update(cx, |this, cx| this.advance_connection(Event::Clock, cx))
                    .ok();
            })
        });
        cx.notify();
    }

    /// "Start runner" kickstarts the installed runner's LaunchAgent, which
    /// only helps an app pointed at that runner's data folder: an app on the
    /// mock or a dev runner must never start the live one (`canStartRunner`).
    pub(crate) fn can_start_runner(&self) -> bool {
        cfg!(target_os = "macos") && {
            let home = threadbear_client::config::RunnerConfig::from_env().home;
            let default = threadbear_client::config::default_home();
            home == default
                || home
                    .canonicalize()
                    .ok()
                    .zip(default.canonicalize().ok())
                    .is_some_and(|(a, b)| a == b)
        }
    }

    /// Start runner: launchctl, then a fresh try a moment later, as the
    /// service takes a little while to listen (`startRunner`).
    pub(crate) fn start_runner(&mut self, cx: &mut Context<Self>) {
        // Only from the banner's Start runner, and once: it spins until
        // launchctl has answered and the app has tried again. The banner
        // may be drawn past a deadline whose Clock hasn't come: catch up.
        self.advance_connection(threadbear_core::connection::Event::Clock, cx);
        if !matches!(
            self.connection,
            threadbear_core::connection::ConnectionPhase::Unreachable { .. }
        ) || !self.can_start_runner()
        {
            return;
        }
        self.advance_connection(threadbear_core::connection::Event::StartRunner, cx);
        cx.spawn(async move |this, cx| {
            let failure = cx
                .background_executor()
                .spawn(async { crate::runner_launcher::start() })
                .await;
            cx.background_executor()
                .timer(std::time::Duration::from_millis(600))
                .await;
            this.update(cx, |this, cx| {
                if let Some(failure) = failure {
                    this.show_error(failure, cx);
                }
                this.advance_connection(threadbear_core::connection::Event::RunnerStarted, cx);
                this.client.retry_now();
            })
            .ok();
        })
        .detach();
    }
}

pub(crate) fn project_list(projects: &Value) -> Vec<(String, String, bool)> {
    projects.as_array().map_or_else(Vec::new, |list| {
        list.iter()
            .filter_map(|p| {
                Some((
                    p["id"].as_str()?.to_string(),
                    p["title"].as_str()?.to_string(),
                    p["archived"].as_bool().unwrap_or(false),
                ))
            })
            .collect()
    })
}

impl Render for Threadbear {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if std::mem::take(&mut self.menus_stale) {
            self.sync_menus(cx);
        }
        self.take_draft_refocus(window, cx);
        let search_placeholder: SharedString = self.search_placeholder().into();
        if self.shown_search_placeholder != search_placeholder {
            self.shown_search_placeholder = search_placeholder.clone();
            self.search.update(cx, |s, cx| {
                s.set_placeholder(search_placeholder, window, cx)
            });
        }
        let open_menu = self
            .render_open_menu()
            .or_else(|| self.render_icon_picker(cx));
        #[cfg(feature = "frame-stats")]
        let open_menu = open_menu
            .into_iter()
            .map(IntoElement::into_any_element)
            .chain(self.frame_rate.clone().map(|f| f.into_any_element()));
        // The web panels' pages are native views: shown and placed once the
        // window's laid out, where their panels were drawn (web_panels.rs).
        // ⌘K's box covers them as the share popover does (open_anything.rs).
        // The picture viewer and the pane's own menu as well, as videos are
        // below (a live page in the transcript drew over the viewer: Gemini's
        // review, 19 Nov).
        let tour = self.updates_panel.tour.is_open();
        let intro = self.tour.tour.is_on() || self.hello.at.is_some() || self.quilt.is_open();
        let pages = {
            let side = self.side.read(cx);
            crate::web_panels::sweeper(
                self.open_menu_at()
                    .or(side.menu.as_ref().map(|m| m.position)),
                self.share_popover.is_some()
                    || self.anything.is_some()
                    || side.viewer.is_open()
                    || tour
                    || intro,
            )
        };
        // Videos and PDFs in the system's views the same way (media_view.rs),
        // hidden under the picture viewer and the pane's own menus too.
        let media = {
            let side = self.side.read(cx);
            let everything = self.share_popover.is_some()
                || self.anything.is_some()
                || side.viewer.is_open()
                || intro;
            let menus = self
                .open_menu_at()
                .into_iter()
                .chain(side.menu.as_ref().map(|m| m.position))
                .collect();
            crate::media_view::sweeper(
                window,
                crate::media_view::Cover {
                    everything,
                    menus,
                    tour,
                },
            )
        };
        // The picture viewer is the side pane's, but drawn here over the
        // whole window: drawn by a section of the pane, it came up only with
        // a thread open and the pane showing, so a thumbnail clicked in a new
        // thread's box opened nothing you could see (Mike, 11 Dec).
        let viewer = self
            .side
            .update(cx, |side, cx| side.viewer_overlay(window, cx));
        // Last: every press in the window, for the activity log (tips.rs).
        let release_tour = self.render_release_tour(window, cx);
        let anything = self.render_open_anything();
        self.render_shell(window, cx)
            .children(release_tour)
            .children(open_menu)
            .children(viewer)
            .children(anything)
            .child(pages)
            .child(media)
            .child(crate::tips::window_presses())
    }
}

/// One pending visitor access request group on a private hosted HTML page (API 129).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ArtifactAccessRequest {
    pub(crate) id: String,
    pub(crate) slug: String,
    pub(crate) title: String,
    pub(crate) count: u64,
    pub(crate) requester_name: Option<String>,
    pub(crate) requested_at: u64,
    pub(crate) artifact_updated_at: Option<u64>,
}

impl ArtifactAccessRequest {
    fn decode_list(value: &Value) -> Vec<Self> {
        let Some(items) = value.as_array() else {
            return Vec::new();
        };
        items
            .iter()
            .filter_map(|item| {
                let id = item["id"].as_str()?.to_owned();
                let slug = item["slug"].as_str()?.to_owned();
                let title = item["title"].as_str()?.to_owned();
                let count = item["count"].as_u64().unwrap_or(1).max(1);
                let requested_at = item["requestedAt"].as_u64().unwrap_or(0);
                let artifact_updated_at = item["artifactUpdatedAt"].as_u64();
                let requester_name = item["requesterName"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                Some(Self {
                    id,
                    slug,
                    title,
                    count,
                    requester_name,
                    requested_at,
                    artifact_updated_at,
                })
            })
            .collect()
    }

    pub(crate) fn headline(&self) -> String {
        let more = self.count.saturating_sub(1);
        match (self.requester_name.as_deref(), more) {
            (Some(who), 0) => format!(
                "\u{201c}{who}\u{201d} asked to view \u{201c}{}\u{201d}",
                self.title
            ),
            (Some(who), 1) => format!(
                "\u{201c}{who}\u{201d} and 1 other asked to view \u{201c}{}\u{201d}",
                self.title
            ),
            (Some(who), n) => format!(
                "\u{201c}{who}\u{201d} and {n} others asked to view \u{201c}{}\u{201d}",
                self.title
            ),
            (None, 0) => format!("Someone asked to view \u{201c}{}\u{201d}", self.title),
            (None, _) => format!(
                "{} people asked to view \u{201c}{}\u{201d}",
                self.count, self.title
            ),
        }
    }
}

impl Threadbear {
    pub(crate) fn load_artifact_access_requests(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            if let Ok(v) = crate::call(client, "artifacts.accessRequests", json!({})).await {
                this.update(cx, |this, cx| {
                    this.apply_artifact_access_requests(&v["requests"]);
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    pub(crate) fn apply_artifact_access_requests(&mut self, value: &Value) {
        self.artifact_access_requests = ArtifactAccessRequest::decode_list(value);
        let live: HashSet<&str> = self
            .artifact_access_requests
            .iter()
            .map(|r| r.id.as_str())
            .collect();
        self.resolving_access_requests
            .retain(|id, _| live.contains(id.as_str()));
    }

    pub(crate) fn resolve_artifact_access_request(
        &mut self,
        id: String,
        action: &'static str,
        cx: &mut Context<Self>,
    ) {
        if self.resolving_access_requests.contains_key(&id) {
            return;
        }
        let expected_updated_at = self
            .artifact_access_requests
            .iter()
            .find(|r| r.id == id)
            .and_then(|r| r.artifact_updated_at);
        self.resolving_access_requests.insert(id.clone(), action);
        cx.notify();
        let client = self.client.clone();
        let req_id = id.clone();
        cx.spawn(async move |this, cx| {
            let mut params = json!({ "id": req_id, "action": action });
            if action == "makePublic" {
                if let Some(ts) = expected_updated_at {
                    params["expectedUpdatedAt"] = json!(ts);
                }
            }
            let res = crate::call_action(client, "artifacts.resolveAccessRequest", params).await;
            this.update(cx, |this, cx| {
                this.resolving_access_requests.remove(&id);
                match res {
                    Ok(v) if v["ok"] == true => {
                        let slug = v["slug"].as_str().map(str::to_owned);
                        let now_public = v["visibility"].as_str() == Some("public");
                        if now_public {
                            if let Some(slug) = slug {
                                this.artifact_access_requests.retain(|r| r.slug != slug);
                                this.side.update(cx, |side, cx| {
                                    side.page_visibility_changed(&slug, true, cx);
                                });
                            } else {
                                this.artifact_access_requests.retain(|r| r.id != id);
                            }
                        } else {
                            this.artifact_access_requests.retain(|r| r.id != id);
                        }
                    }
                    Ok(v) => {
                        let msg = v["error"]
                            .as_str()
                            .unwrap_or("Could not update page access.")
                            .to_owned();
                        this.show_error(msg, cx);
                    }
                    Err(e) => {
                        this.show_error(e.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

/// What `shown_sections` last worked out, and from what.
struct SectionsCache {
    changes: u64,
    /// The task index it sorted by, under Priority first.
    tasks_key: Option<crate::inbox_priority::IndexKey>,
    /// `thread::outbox_changes` when they were worked out.
    outbox: u64,
    query: String,
    order: inbox::InboxOrder,
    group: inbox::InboxGroup,
    /// The Inbox's groups over its rows, in `sections`.
    groups: Rc<Vec<inbox::GroupSpan>>,
    section_order: Vec<&'static str>,
    wakes: HashMap<String, inbox::Wake>,
    /// The clock it was worked out at, and when it next needs to be again.
    from: i64,
    until: i64,
    sections: Rc<Vec<inbox::Section<Arc<ThreadSummary>>>>,
    /// Worked out with nested threads, and which nest under which.
    nested: bool,
    nesting: Option<Rc<threadbear_core::nested::Nesting>>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use threadbear_core::runner_settings::merge_json;

    #[test]
    fn an_experiment_switch_keeps_the_list() {
        let mut settings = json!({ "experiments": [{ "id": "pages", "on": false, "name": "Prints" }, { "id": "voiceMode", "on": true }], "labReview": false });
        merge_json(&mut settings, &json!({ "experiments": { "pages": true } }));
        assert_eq!(
            settings["experiments"],
            json!([{ "id": "pages", "on": true, "name": "Prints" }, { "id": "voiceMode", "on": true }])
        );
        merge_json(
            &mut settings,
            &json!({ "labReview": true, "models": { "pool": "p1" } }),
        );
        assert_eq!(settings["labReview"], json!(true));
        assert_eq!(settings["models"]["pool"], json!("p1"));
    }
}
