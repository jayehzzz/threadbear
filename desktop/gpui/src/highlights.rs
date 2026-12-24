// The pane beside the thread: its sections (Highlights, a patch's panels, the
// Patches list and the Files panel) and what's open over them, a port of the
// Swift app's DockPane, HighlightsView, PaneModel and PanelRail's data side. What
// a row says comes from threadbear_core::highlights; the file and folder
// viewers are in files.rs and folders.rs, patches and panels in patches.rs.
//
// One `SidePane` entity for the window, showing the selected thread, so the
// shell can host it as a dock panel. `new` and `render` are all it needs.
use crate::app::Threadbear;
use crate::{call, icons, now_ms, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Icon, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// Shadows gpui's px, so sizes here follow the app's zoom (style.rs).
use crate::style::px;
use crate::tips::Tip as _;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use threadbear_client::runner::Client;
use threadbear_core::highlights::{
    self as core, fold, Highlight, HighlightKind, HighlightSections, Panel, ProjectInfo,
    ProjectRow, Schedule, ThreadHighlights,
};
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::sidebar as side;

pub(crate) const HIGHLIGHTS: &str = "threadbear.highlights";
pub(crate) const PATCHES: &str = "threadbear.patches";
pub(crate) const FILES: &str = "threadbear.files";
/// The Browser pane (agent_browser.rs).
pub(crate) const BROWSER: &str = crate::agent_browser::BROWSER;

/// The pane's width (WindowDock's default for the right side). The shell agent's
/// dock panel will size it itself.
pub(crate) const PANE_WIDTH: f32 = 300.;
/// `SidebarMetrics`.
pub(crate) const OUTER_INSET: f32 = 8.;
pub(crate) const LEADING: f32 = 18.;
pub(crate) const TRAILING: f32 = 10.;
pub(crate) const CORNER: f32 = 8.;
/// `PaneHeader.height`.
const HEADER_HEIGHT: f32 = 38.;

/// `PanePreview.Target`: a file or page open over the section.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Target {
    File(String),
    Folder(String),
    Page(String),
}

/// A folder's selection and open rows, kept so coming Back to it finds it as
/// it was left (`FolderMemory`).
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct FolderMemory {
    pub selected: Vec<String>,
    pub expanded: HashSet<String>,
}

/// A file or page open in the pane in place of its section (`PanePreview`).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PanePreview {
    pub target: Target,
    pub title: String,
    /// The section it was opened from, which Back goes to.
    pub from: String,
    /// Bumped each time it's opened, so opening the same file again reads it
    /// again (an agent rewrites its mockup between turns).
    pub opened: u64,
    /// What Back goes through before the section: the folders and files Mike
    /// came through in the browser, last one nearest.
    pub back: Vec<PanePreview>,
    pub memory: FolderMemory,
    /// A text file with its own text up, raw (the Markdown menu's Markdown).
    pub editing: bool,
    /// The lines a reply's link named (`a.ts:12-18`), first and last,
    /// counted from 1: tinted and scrolled to once its text is up.
    pub lines: Option<(usize, usize)>,
}

impl PanePreview {
    pub(crate) fn new(target: Target, title: String, from: String) -> Self {
        PanePreview {
            target,
            title,
            from,
            opened: 0,
            back: vec![],
            memory: Default::default(),
            editing: false,
            lines: None,
        }
    }

    pub(crate) fn file_path(&self) -> Option<&str> {
        match &self.target {
            Target::File(path) => Some(path),
            _ => None,
        }
    }
}

/// What's kept of a preview across launches, with the folders and files Back
/// goes through. A web page has gone to the browser by now (files.rs
/// `begin_preview`), so it counts as nothing open.
pub(crate) fn remembered_open(p: &PanePreview) -> Option<crate::pane_store::Open> {
    let (path, folder) = match &p.target {
        Target::File(path) => (path.clone(), false),
        Target::Folder(path) => (path.clone(), true),
        Target::Page(_) => return None,
    };
    let back = p.back.iter().filter_map(remembered_open).collect();
    Some(crate::pane_store::Open {
        path,
        folder,
        title: p.title.clone(),
        from: p.from.clone(),
        back,
    })
}

/// A remembered preview opened again over `from`, Back's steps included.
pub(crate) fn restored_preview(open: &crate::pane_store::Open, from: &str) -> PanePreview {
    let target = if open.folder {
        Target::Folder(open.path.clone())
    } else {
        Target::File(open.path.clone())
    };
    let mut preview = PanePreview::new(target, open.title.clone(), from.to_owned());
    preview.back = open
        .back
        .iter()
        .map(|b| restored_preview(b, from))
        .collect();
    preview
}

/// "Show all" on the long groups and the edited files open, for the thread on
/// show (`HighlightsFlags`).
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct RowFlags {
    pub edited_open: bool,
    pub all_pinned: bool,
    pub all_links: bool,
    pub all_runs: bool,
    pub all_commits: bool,
    pub all_subagents: bool,
    pub all_started: bool,
    /// Pull requests shows its merged and closed ones too.
    pub show_landed: bool,
}

impl RowFlags {
    /// The "Show all" flag of a long group, by the name its row goes by.
    pub(crate) fn all(&mut self, which: &str) -> &mut bool {
        match which {
            "pinned" => &mut self.all_pinned,
            "links" => &mut self.all_links,
            "runs" => &mut self.all_runs,
            "commits" => &mut self.all_commits,
            "subagents" => &mut self.all_subagents,
            _ => &mut self.all_started,
        }
    }

    pub(crate) fn is_all(mut self, which: &str) -> bool {
        *self.all(which)
    }
}

/// A row's menu, open at a place in the window. `owner` is `Some(pr_url)` when
/// opened from a PR panel so that panel draws it in its own window instead of
/// Highlights.
pub(crate) struct OpenMenu {
    pub position: Point<Pixels>,
    pub view: Entity<PopupMenu>,
    pub owner: Option<String>,
    _dismissed: Subscription,
}

/// One item of a row's menu.
#[derive(Clone)]
pub(crate) struct MenuItem {
    pub title: String,
    pub symbol: Option<&'static str>,
    pub action: Option<MenuAction>,
    pub checked: bool,
    pub children: Vec<MenuItem>,
    /// Drawn as a Chrome window's row: its profile over its tabs' icons.
    pub chrome_window: Option<ChromeWindowRow>,
}

/// What a Chrome window's row in "Open in Chrome ›" shows
/// (`reply_links::chrome_window_row`).
#[derive(Clone)]
pub(crate) struct ChromeWindowRow {
    pub profile: String,
    pub icons: Vec<(Option<String>, bool)>,
    pub more: usize,
    pub pictures: std::sync::Arc<std::collections::BTreeMap<String, Vec<u8>>>,
}

impl MenuItem {
    pub(crate) fn action(
        title: impl Into<String>,
        symbol: &'static str,
        action: MenuAction,
    ) -> Self {
        Self {
            title: title.into(),
            symbol: Some(symbol),
            action: Some(action),
            checked: false,
            children: vec![],
            chrome_window: None,
        }
    }
    pub(crate) fn separator() -> Self {
        Self {
            title: "---".into(),
            symbol: None,
            action: None,
            checked: false,
            children: vec![],
            chrome_window: None,
        }
    }
    pub(crate) fn submenu(
        title: impl Into<String>,
        symbol: &'static str,
        children: Vec<MenuItem>,
    ) -> Self {
        Self {
            title: title.into(),
            symbol: Some(symbol),
            action: None,
            checked: false,
            children,
            chrome_window: None,
        }
    }
    pub(crate) fn picture_copy() -> Self {
        Self::action("Copy Image", "doc.on.doc", MenuAction::CopyPicture)
    }
}

/// Builds the kit's popup menu from `items`, submenus included.
/// When `owner_window` is `Some`, actions run against that owner window on the
/// next tick (for menus hosted in the floating popup window).
fn fill_menu(
    mut menu: PopupMenu,
    items: &[MenuItem],
    entity: WeakEntity<SidePane>,
    owner_window: Option<AnyWindowHandle>,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    for item in items {
        if item.title == "---" {
            menu = menu.separator();
            continue;
        }
        let symbol = item.symbol.map(icons::symbol);
        if !item.children.is_empty() {
            let (children, entity2) = (item.children.clone(), entity.clone());
            menu = menu.submenu_with_icon(
                symbol,
                item.title.clone(),
                window,
                cx,
                move |sub, window, cx| {
                    fill_menu(sub, &children, entity2.clone(), owner_window, window, cx)
                },
            );
            continue;
        }
        let action = item.action.clone();
        let target = entity.clone();
        let row = match &item.chrome_window {
            Some(w) => crate::reply_links::chrome_window_row(
                &item.title,
                &w.profile,
                &w.icons,
                w.more,
                &w.pictures,
            ),
            None => PopupMenuItem::new(item.title.clone()),
        };
        let mut row = row
            .checked(item.checked)
            .disabled(action.is_none())
            .on_click(move |_, window, cx| {
                let Some(action) = action.clone() else {
                    return;
                };
                if let Some(owner_handle) = owner_window {
                    let target = target.clone();
                    cx.defer(move |cx| {
                        let _ = owner_handle.update(cx, |_, owner_w, cx| {
                            target
                                .update(cx, |this, cx| {
                                    if let Some(thread) = this.thread(cx) {
                                        this.run_menu_action(action, &thread, owner_w, cx);
                                    }
                                })
                                .ok();
                        });
                    });
                } else {
                    target
                        .update(cx, |this, cx| {
                            if let Some(thread) = this.thread(cx) {
                                this.run_menu_action(action, &thread, window, cx);
                            }
                        })
                        .ok();
                }
            });
        if let Some(symbol) = symbol {
            row = row.icon(symbol);
        }
        menu = menu.item(row);
    }
    menu
}

/// What choosing a menu item does.
#[derive(Clone, Debug)]
pub(crate) enum MenuAction {
    PreviewFile {
        path: String,
        title: String,
    },
    PreviewPage {
        url: String,
    },
    OpenFile {
        path: String,
    },
    /// A link row's `file:` URL, decoded: opened as a link's file is
    /// (`open_link_file`, Daybreak 235).
    OpenLinkFile {
        path: String,
    },
    OpenUrl {
        url: String,
    },
    Reveal {
        path: String,
    },
    Copy {
        text: String,
    },
    Remove {
        id: String,
        title: String,
    },
    /// A picture's right-click, the file's own bytes (`copyImage`).
    CopyPicture,
    // The folder browser's (`FolderPaneView.menu`).
    OpenFolderRow {
        key: String,
        entry: threadbear_core::folders::FolderEntry,
    },
    SortFolder {
        key: String,
        sort: threadbear_core::folders::FolderSort,
    },
    FolderHidden {
        hidden: bool,
    },
    FolderMode {
        mode: threadbear_core::folders::FolderMode,
    },
    /// Each of the rows picked, in its app, or shown in its folder.
    OpenEach {
        paths: Vec<String>,
    },
    RevealEach {
        paths: Vec<String>,
    },
    /// A folder from the path bar's "…" menu, picking the one below it.
    FolderCrumb {
        key: String,
        path: String,
        selecting: Option<String>,
    },
    /// A file panel's path bar folder, from its "…" menu.
    FileCrumb {
        panel: String,
        path: String,
        selecting: Option<String>,
    },
    // A Scheduled row's (`scheduleRow`).
    EditSchedule {
        id: String,
    },
    ShowSchedules,
    // A link row's (`LinkMenu`): a page in one of Chrome's profiles, and
    // what a click on a web link does.
    OpenInProfile {
        url: String,
        directory: String,
    },
    OpenInWindow {
        url: String,
        profile: String,
        window: i64,
    },
    SetWebClick {
        action: threadbear_core::reply_links::WebLinkAction,
    },
    // A row of Threads it started (`startedRow`'s menu).
    OpenThread {
        id: String,
    },
    OpenThreadInPanel {
        id: String,
    },
    OpenThreadInTab {
        id: String,
    },
    // A PR tab's Merge and Review menus (pr_view.rs).
    PrMerge {
        url: String,
        method: String,
    },
    PrMergeDefault {
        method: String,
    },
    PrReview {
        url: String,
        action: String,
    },
    // A comment's menus on a PR (pr_view/entry.rs), by its `activity_key`.
    PrEntry {
        url: String,
        key: String,
        act: crate::pr_view::EntryAct,
    },
    // Activity's Sort and Filter menus (pr_view/heading.rs).
    PrList {
        url: String,
        act: crate::pr_view::ListAct,
    },
    // A PR tab's Auto-fix menu: the wand for this PR, and the default for
    // PRs a thread opens (the runner's `prAutoFix`).
    PrAutoFix {
        url: String,
        thread_id: String,
        on: bool,
    },
    PrAutoFixDefault {
        on: bool,
    },
    // Settings > Code review, where the repos it starts in are named.
    PrAutoFixRepos,
}

/// The app's window of files read so far and folders looked at lives in
/// files.rs and folders.rs; these are the pane's own.
pub(crate) struct SidePane {
    pub(crate) app: WeakEntity<Threadbear>,
    pub(crate) client: Arc<Client>,
    focus: FocusHandle,
    /// What the fetcher last acted on: the thread, its last seq, its highlights
    /// stamp (`PanelRail`'s `HighlightsKey`).
    seen: Option<(String, u64, Option<String>)>,
    pub(crate) highlights: HashMap<String, ThreadHighlights>,
    pub(crate) highlights_unsupported: bool,
    wanted: HashMap<String, u64>,
    answered: HashMap<String, u64>,
    fetching: HashSet<String>,
    /// Folded headings, for every thread (`collapsedHighlights`).
    pub(crate) collapsed: HashSet<String>,
    /// The chosen section per thread (`panelChoice`).
    pub(crate) chosen: HashMap<String, String>,
    pub(crate) previews: HashMap<String, PanePreview>,
    /// Each place's Forward steps and grey trail (folders.rs, `Nav`).
    pub(crate) navs: HashMap<String, crate::folders::Nav>,
    /// Each open gets a new number, even after closing the previous file.
    pub(crate) preview_opened: u64,
    /// Each thread's section and open file/folder panels as last left, saved
    /// across launches (pane_store.rs): they come back the first time the
    /// thread shows after a restart.
    pub(crate) places: HashMap<String, crate::pane_store::Place>,
    /// Threads whose remembered file/folder panels have had their one chance to
    /// come back.
    pub(crate) restored: HashSet<String>,
    /// Open file panels by panel id (`threadbear.file:<path>`, files.rs).
    pub(crate) file_panels: HashMap<String, crate::files::FilePanelMeta>,
    /// Open folder panels by panel id (`threadbear.folder:<path>`, folders.rs).
    pub(crate) folder_panels: HashMap<String, crate::folders::FolderPanelMeta>,
    pub(crate) flags: HashMap<String, RowFlags>,
    pub(crate) projects: HashMap<String, ProjectInfo>,
    pub(crate) schedules: Vec<Schedule>,
    /// The project whose ⓘ popover is open, and where (`projectWhyShown`).
    pub(crate) project_why: Option<(String, Point<Pixels>)>,
    /// Per-thread expansion flags for inline project briefs (highlights_project.rs).
    pub(crate) project_briefs: crate::highlights_project::ProjectBriefUi,
    pub(crate) menu: Option<OpenMenu>,
    pub(crate) scroll: ScrollHandle,
    /// What's being fetched or was fetched for the pane: files.rs, folders.rs, patches.rs.
    pub(crate) files: crate::files::FilesState,
    pub(crate) folders: crate::folders::FoldersState,
    pub(crate) panels: crate::patches::PanelsState,
    pub(crate) viewer: crate::viewer::ViewerState,
    /// How wide the section being drawn or worked in is, for the folder
    /// list's columns: set from `widths` as each section draws.
    pub(crate) width: f32,
    /// How wide each section was last drawn: two side by side differ.
    pub(crate) widths: HashMap<String, f32>,
    /// What each section drew last, for the dump (`panels.drawn`).
    pub(crate) drawn: HashMap<String, String>,
    /// Words selected in a thread, explained (explain_pane.rs).
    pub(crate) explain: crate::explain_pane::ExplainState,
    /// The Browser pane's address bar (agent_browser.rs).
    pub(crate) browser: crate::agent_browser::BrowserPaneState,
    /// The PRs open as tabs (pr_view.rs).
    pub(crate) prs: crate::pr_view::PrPanes,
    _subs: Vec<Subscription>,
}

impl SidePane {
    /// `app` is the window's model, `client` its runner connection.
    pub(crate) fn new(
        app: WeakEntity<Threadbear>,
        client: Arc<Client>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut pane = SidePane {
            app,
            client,
            focus: cx.focus_handle(),
            seen: None,
            highlights: HashMap::new(),
            highlights_unsupported: false,
            wanted: HashMap::new(),
            answered: HashMap::new(),
            fetching: HashSet::new(),
            collapsed: crate::highlights_store::load_collapsed(),
            chosen: HashMap::new(),
            previews: HashMap::new(),
            navs: HashMap::new(),
            preview_opened: 0,
            places: crate::pane_store::load(),
            restored: HashSet::new(),
            file_panels: HashMap::new(),
            folder_panels: HashMap::new(),
            flags: HashMap::new(),
            projects: HashMap::new(),
            schedules: Vec::new(),
            project_why: None,
            project_briefs: Default::default(),
            menu: None,
            scroll: ScrollHandle::new(),
            files: Default::default(),
            folders: Default::default(),
            panels: Default::default(),
            viewer: crate::viewer::ViewerState::new(cx),
            width: PANE_WIDTH,
            widths: HashMap::new(),
            drawn: HashMap::new(),
            explain: Default::default(),
            browser: Default::default(),
            prs: Default::default(),
            _subs: vec![],
        };
        pane.chosen = pane
            .places
            .iter()
            .filter_map(|(id, p)| Some((id.clone(), p.section.clone()?)))
            .collect();
        // The pane follows the window's model: what's selected, and each
        // summary's seq and highlight stamp for "fetch again".
        if let Some(app) = pane.app.upgrade() {
            pane._subs
                .push(cx.observe_in(&app, window, |this, app, _window, cx| {
                    this.app_changed(&app, cx)
                }));
        }
        // The Browser pane's pages and stills, as BrowserBear changes them.
        if let Some(browser) = crate::agent_browser::model(cx) {
            pane._subs
                .push(cx.observe(&browser, |_, _, cx| cx.notify()));
        }
        pane.load_projects(cx);
        pane.load_schedules(cx);
        crate::file_find::bind_keys(cx);
        crate::file_edit::bind_keys(cx);
        // Quitting mid-edit: what's typed is written before the app goes.
        pane._subs.push(cx.on_app_quit(|this, cx| {
            this.save_every_edit(cx);
            this.close_replies(cx);
            async {}
        }));
        pane
    }

    /// The thread on show (`app.paneThread`): the window's selected one, or
    /// on a project's page the one it borrows the project's panels from
    /// (projects.rs, `pane_thread`).
    pub(crate) fn thread(&self, cx: &App) -> Option<ThreadSummary> {
        self.app.upgrade()?.read(cx).pane_thread()
    }

    /// The runner's list came (or came back): projects and schedules read again.
    pub(crate) fn connected(&mut self, cx: &mut Context<Self>) {
        self.load_projects(cx);
        self.load_schedules(cx);
        // Later: this runs inside the app's update, and reading the selection
        // from it then would be a double borrow.
        cx.spawn(async move |this, cx| {
            this.update(cx, |this, cx| {
                if let Some(thread) = this.thread(cx) {
                    this.refresh_highlights(thread.id, Duration::ZERO, cx);
                }
                this.page_data_reconnected(cx);
                // Files opened while the runner was away: read now, or when
                // their thread is next shown (reread_file puts that off).
                let waiting: Vec<String> = this
                    .files
                    .open
                    .iter()
                    .filter(|(_, f)| f.waiting_for_runner)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in waiting {
                    if let Some(open) = this.files.open.get_mut(&id) {
                        open.waiting_for_runner = false;
                    }
                    this.reread_file(&id, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn projects_updated(&mut self, projects: &Value, cx: &mut Context<Self>) {
        self.projects = ProjectInfo::list(projects)
            .into_iter()
            .map(|p| (p.id.clone(), p))
            .collect();
        cx.notify();
    }

    pub(crate) fn schedules_updated(&mut self, schedules: &Value, cx: &mut Context<Self>) {
        self.schedules = Schedule::list(schedules);
        cx.notify();
    }

    /// What it's about to show changed: a new selection fetches straight
    /// away, a new event or pin about a second later, as PanelRail does.
    fn app_changed(&mut self, app: &Entity<Threadbear>, cx: &mut Context<Self>) {
        // It draws from the app's state (the open thread, its title, its
        // panels) and the dock reuses its last frame until it's told
        // otherwise (shell.rs, `render_side_section`), so any change to the
        // app draws it again. Fetching again is only for a new thread or new
        // events, below.
        cx.notify();
        let t = app.read(cx);
        let Some(thread) = t.selected.as_ref().and_then(|id| t.threads.get(id)) else {
            return;
        };
        let key = (
            thread.id.clone(),
            thread.last_seq,
            thread.highlights_at.clone(),
        );
        if self.seen.as_ref() == Some(&key) {
            return;
        }
        let new_thread = self.seen.as_ref().map(|k| &k.0) != Some(&key.0);
        let id = key.0.clone();
        self.seen = Some(key);
        if new_thread {
            let fetched = self.highlights.contains_key(&id);
            // Show-all and the edited files don't stick to a thread we leave (HighlightsView's @State per thread).
            self.flags.clear();
            self.project_why = None;
            self.project_briefs.clear();
            self.refresh_highlights(
                id.clone(),
                if fetched {
                    Duration::from_secs(1)
                } else {
                    Duration::ZERO
                },
                cx,
            );
            self.file_shown(&id, cx);
        } else {
            self.refresh_highlights(id, Duration::from_secs(1), cx);
        }
        cx.notify();
    }

    /// The projects' links and order for its heading block.
    fn load_projects(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            if let Ok(v) = call(client, "projects.list", json!({ "archived": true })).await {
                let list = ProjectInfo::list(&v["projects"]);
                this.update(cx, |this, cx| {
                    this.projects = list.into_iter().map(|p| (p.id.clone(), p)).collect();
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    fn load_schedules(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            if let Ok(v) = call(client, "schedules.list", json!({})).await {
                let list = Schedule::list(&v["schedules"]);
                this.update(cx, |this, cx| {
                    this.schedules = list;
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    /// Asks for a thread's highlights after `delay`, once however many times
    /// it's asked meanwhile (`refreshHighlights`): a busy turn moves `lastSeq`
    /// many times a second, and this keeps it to about one fetch a second.
    pub(crate) fn refresh_highlights(
        &mut self,
        id: String,
        delay: Duration,
        cx: &mut Context<Self>,
    ) {
        if self.highlights_unsupported {
            return;
        }
        *self.wanted.entry(id.clone()).or_default() += 1;
        if !self.fetching.insert(id.clone()) {
            return;
        }
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            if delay > Duration::ZERO {
                cx.background_executor().timer(delay).await;
            }
            let mut fetched = 0;
            let mut retry_delay = Duration::from_secs(1);
            loop {
                let Ok(Some(wanted)) = this.update(cx, |t, _| {
                    (!t.highlights_unsupported).then(|| t.wanted.get(&id).copied().unwrap_or(0))
                }) else {
                    break;
                };
                if wanted == fetched {
                    break;
                }
                fetched = wanted;
                let res = call(
                    client.clone(),
                    "threads.highlights",
                    json!({ "threadId": id }),
                )
                .await;
                let id2 = id.clone();
                let retry = this.update(cx, |t, cx| {
                    match res {
                        Ok(v) => {
                            let fresh = ThreadHighlights::decode(&v);
                            if t.highlights.get(&id2) != Some(&fresh) {
                                t.highlights.insert(id2.clone(), fresh);
                            }
                            // Even an unchanged answer can settle a missing
                            // pin. Errors leave its requested fetch waiting.
                            t.answered.insert(id2, fetched);
                            cx.notify();
                            false
                        }
                        // An older runner: says so in the pane rather than asking again.
                        Err(e) if e.code == -32601 => {
                            t.highlights_unsupported = true;
                            cx.notify();
                            false
                        }
                        Err(_) => t.waiting_for_pin(&id2, cx),
                    }
                });
                let Ok(retry) = retry else { break };
                if retry {
                    // A quiet thread has no next event to retry its shown pin.
                    // Back off, and stop when Mike leaves or the request goes.
                    cx.background_executor().timer(retry_delay).await;
                    if !this
                        .update(cx, |t, cx| t.waiting_for_pin(&id, cx))
                        .unwrap_or(false)
                    {
                        // Still honor a newer ordinary refresh queued while
                        // waiting, without retrying this failed snapshot.
                        retry_delay = Duration::from_secs(1);
                        continue;
                    }
                    retry_delay = retry_delay.saturating_mul(2).min(Duration::from_secs(5));
                    fetched = 0;
                } else {
                    retry_delay = Duration::from_secs(1);
                }
            }
            this.update(cx, |t, _| {
                t.fetching.remove(&id);
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn highlights_wanted(&self, id: &str) -> u64 {
        self.wanted.get(id).copied().unwrap_or(0)
    }

    pub(crate) fn highlights_answered(&self, id: &str, target: u64) -> bool {
        self.highlights_unsupported
            || self
                .answered
                .get(id)
                .is_some_and(|answer| *answer >= target)
    }

    pub(crate) fn highlights_fetching(&self, id: &str) -> bool {
        self.fetching.contains(id)
    }

    fn waiting_for_pin(&self, id: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let app = app.read(cx);
        !app.shows_home
            && crate::thread::is_looking()
            && app.open_thread().is_some_and(|thread| {
                thread.id == id
                    && thread
                        .panel_request
                        .as_ref()
                        .is_some_and(|request| request.highlight.is_some())
            })
    }

    // MARK: sections

    /// The thread's section showing: the one last chosen while it's still
    /// there, else Highlights (`paneSection`). Previews open over it.
    pub(crate) fn section_for(&self, thread: &ThreadSummary) -> String {
        let remembered = self
            .chosen
            .get(&thread.id)
            .cloned()
            .unwrap_or_else(|| HIGHLIGHTS.to_owned());
        let exists = remembered == HIGHLIGHTS
            || remembered == FILES
            || remembered == BROWSER
            || (remembered == PATCHES && thread.patches.as_ref().is_some_and(|p| !p.is_empty()))
            || thread.panels().iter().any(|p| p.id == remembered);
        if exists {
            remembered
        } else {
            HIGHLIGHTS.to_owned()
        }
    }

    /// The buttons of the pane: Highlights, each panel, Files, Patches, what's
    /// in the right-hand rail in the Swift app.
    pub(crate) fn section_ids(thread: &ThreadSummary) -> Vec<String> {
        let mut ids = vec![HIGHLIGHTS.to_owned()];
        ids.extend(thread.panels().into_iter().map(|p| p.id));
        ids.push(BROWSER.to_owned());
        ids.push(FILES.to_owned());
        if thread.patches.as_ref().is_some_and(|p| !p.is_empty()) {
            ids.push(PATCHES.to_owned());
        }
        ids
    }

    /// Shows a section (`choosePanel`), closing any folder browse preview over
    /// another one.
    pub(crate) fn choose_section(&mut self, thread_id: &str, id: &str, cx: &mut Context<Self>) {
        if self.previews.get(thread_id).is_some_and(|p| p.from != id) {
            self.previews.remove(thread_id);
        }
        self.chosen.insert(thread_id.to_owned(), id.to_owned());
        self.remember_section(thread_id);
        self.menu = None;
        crate::popup_host::close(cx);
        self.section_shown(id, thread_id, cx);
        cx.notify();
    }

    /// Saves `thread_id`'s chosen section while keeping its saved file/folder
    /// panels intact (pane_store.rs).
    fn remember_section(&mut self, thread_id: &str) {
        let section = self.chosen.get(thread_id).cloned();
        if self
            .places
            .get(thread_id)
            .is_some_and(|p| p.section == section)
        {
            return;
        }
        let entry = self.places.entry(thread_id.to_owned()).or_default();
        entry.section = section;
        entry.at = crate::pane_store::now();
        crate::pane_store::save(&self.places);
    }

    /// Saves `thread_id`'s per-thread file/folder panels (pane_store.rs).
    pub(crate) fn remember_panels(
        &mut self,
        thread_id: &str,
        panels: Vec<crate::pane_store::Open>,
        selected: Option<String>,
    ) {
        let section = self.chosen.get(thread_id).cloned();
        let legacy_open = panels.first().cloned();
        if self.places.get(thread_id).is_some_and(|p| {
            p.section == section
                && p.open == legacy_open
                && p.panels == panels
                && p.selected == selected
        }) {
            return;
        }
        self.places.insert(
            thread_id.to_owned(),
            crate::pane_store::Place {
                section,
                open: legacy_open,
                panels,
                selected,
                at: crate::pane_store::now(),
            },
        );
        crate::pane_store::save(&self.places);
    }

    pub(crate) fn section_shown(&mut self, id: &str, thread_id: &str, cx: &mut Context<Self>) {
        if id == FILES {
            self.load_folder_for_files(thread_id, cx);
        } else if id != HIGHLIGHTS && id != PATCHES && id != BROWSER {
            self.refresh_panel(thread_id, id, cx);
        }
    }

    fn file_shown(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        // The selected thread's current section may want fresh data.
        if let Some(section) = self.chosen.get(thread_id).cloned() {
            self.section_shown(&section, thread_id, cx);
        }
        // Any open file panel belonging to this thread whose file changed
        // while away is read again now.
        let stale: Vec<String> = self
            .files
            .open
            .iter()
            .filter(|(panel, f)| {
                f.changed_away
                    && self
                        .file_panels
                        .get(*panel)
                        .is_some_and(|m| m.thread_id == thread_id)
            })
            .map(|(panel, _)| panel.clone())
            .collect();
        for panel in stale {
            if let Some(open) = self.files.open.get_mut(&panel) {
                open.changed_away = false;
            }
            self.reread_file(&panel, cx);
        }
    }

    // MARK: opening things

    /// A click on a highlight: a file previews in the pane (a project file opens
    /// in its app), a page goes to the browser for now (`AppModel.open`).
    pub(crate) fn open_highlight(
        &mut self,
        item: &Highlight,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) {
        if let Some(path) = &item.path {
            if core::is_app_project(path) && !thread.is_remote() {
                self.open_externally(path, cx);
            } else {
                self.preview_path(path, Some(item.title.clone()), thread, cx);
            }
        } else if let Some(url) = &item.url {
            self.follow_link(url, cx);
        }
    }

    /// A link from a row: a file in the pane, a Threadbear settings link in
    /// Settings, a PR in its own panel, or a web page in the browser/pane.
    /// Anything else (a `slack:` link and the like) isn't opened from here:
    /// an agent's links only start other apps after asking (`LinkPolicy.ask`).
    pub(crate) fn follow_link(&mut self, url: &str, cx: &mut Context<Self>) {
        match classify_follow_link(url, crate::reply_links::prs_in_pane()) {
            FollowTarget::File(path) => {
                if let Some(thread) = self.thread(cx) {
                    let decoded = crate::files::percent_decode(path);
                    self.preview_path(&decoded, None, &thread, cx);
                }
            }
            FollowTarget::Settings(tab) => {
                if let Some(app) = self.app.upgrade() {
                    cx.defer(move |cx| {
                        app.update(cx, |app, cx| app.open_settings(Some(tab), cx));
                    });
                }
            }
            FollowTarget::Pr => {
                let cwd = self.thread(cx).map(|t| t.cwd);
                let url = url.to_owned();
                if let Some(app) = self.app.upgrade() {
                    cx.defer(move |cx| {
                        app.update(cx, |app, cx| app.open_pr_panel(&url, cwd, cx));
                    });
                }
            }
            FollowTarget::Web => {
                // Where Default says, as a web link in a reply goes: the browser
                // unless the pane is set (`openLink`).
                if crate::reply_links::web_click()
                    == threadbear_core::reply_links::WebLinkAction::Panel
                {
                    if let Some(thread) = self.thread(cx) {
                        let from = self.section_for(&thread);
                        self.show_preview(
                            PanePreview::new(
                                Target::Page(url.to_owned()),
                                core::text::address(url),
                                from,
                            ),
                            &thread.id,
                            cx,
                        );
                        return;
                    }
                }
                crate::files::open_web(url, cx);
            }
            FollowTarget::Ignore => {}
        }
    }

    /// Opens a file on this runner in its own app (OpenGate's rule: a
    /// program never opens from a click here). A thread on another Mac has
    /// no copy here, so its rows don't offer this.
    pub(crate) fn open_externally(&mut self, path: &str, cx: &mut Context<Self>) {
        crate::files::open_file_in_app(path, self.origin(cx), cx);
    }

    /// Whose files the pane's thread names: with no thread, nobody's, so
    /// none opens.
    pub(crate) fn origin(&self, cx: &App) -> crate::open_gate::Origin {
        match self.thread(cx) {
            Some(t) if !t.is_remote() => crate::open_gate::Origin::ThisMac,
            _ => crate::open_gate::Origin::OtherMac,
        }
    }

    pub(crate) fn preview_path(
        &mut self,
        path: &str,
        title: Option<String>,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) {
        self.preview_path_at(path, title, None, thread, cx);
    }

    /// `preview_path`, with lines of its text to tint and scroll to: opens as
    /// a normal file or folder panel beside Highlights.
    pub(crate) fn preview_path_at(
        &mut self,
        path: &str,
        title: Option<String>,
        lines: Option<(usize, usize)>,
        thread: &ThreadSummary,
        cx: &mut Context<Self>,
    ) {
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let (path, thread) = (path.to_owned(), thread.clone());
        cx.defer(move |cx| {
            app.update(cx, |app, cx| {
                app.open_preview_panel(&path, title, lines, false, None, &thread, cx)
            });
        });
    }

    /// Shows a subfolder navigation preview inside `Files` (`threadbear.files`)
    /// or a web page note. File and standalone folder previews open as their
    /// own BearDock panels (`Threadbear::open_preview_panel`).
    pub(crate) fn show_preview(
        &mut self,
        mut preview: PanePreview,
        thread_id: &str,
        cx: &mut Context<Self>,
    ) {
        // It takes an explanation's place, as a preview of its own would.
        self.stop_explaining(thread_id);
        self.preview_opened += 1;
        preview.opened = self.preview_opened;
        self.chosen
            .entry(thread_id.to_owned())
            .or_insert_with(|| preview.from.clone());
        self.previews.insert(thread_id.to_owned(), preview);
        self.menu = None;
        crate::popup_host::close(cx);
        if let Some(thread) = self.thread(cx) {
            self.begin_preview(&thread, cx);
        }
        cx.notify();
    }

    /// Back inside `Files`' subfolder browser (`previewBack`).
    pub(crate) fn preview_back(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        let Some(current) = self.previews.get(thread_id).cloned() else {
            return;
        };
        // A folder's step goes to Forward, and its trail follows: Back
        // with no steps left is the section's own folder.
        if matches!(current.target, Target::Folder(_)) {
            let to = match current.back.last() {
                Some(step) => crate::folders::path_of(step).map(str::to_owned),
                None => self.thread(cx).map(|t| t.cwd),
            };
            if let Some(to) = to {
                let key = crate::folders::nav_key(&current.from, thread_id);
                self.note_move(&key, &current, &to, crate::folders::Move::Back);
            }
        }
        match current.back.split_last() {
            None => {
                self.previews.remove(thread_id);
            }
            Some((last, rest)) => {
                let mut previous = last.clone();
                previous.back = rest.to_vec();
                self.preview_opened += 1;
                previous.opened = self.preview_opened;
                self.previews.insert(thread_id.to_owned(), previous);
                if let Some(thread) = self.thread(cx) {
                    self.begin_preview(&thread, cx);
                }
            }
        }
        cx.notify();
    }

    pub(crate) fn close_preview(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        self.previews.remove(thread_id);
        cx.notify();
    }

    pub(crate) fn remove_highlight(
        &mut self,
        id: String,
        title: String,
        thread_id: String,
        cx: &mut Context<Self>,
    ) {
        if let Some(list) = self.highlights.get_mut(&thread_id) {
            list.highlights.retain(|h| h.id != id);
        }
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(
                client,
                "threads.removeHighlight",
                json!({ "threadId": thread_id, "highlightId": id }),
            )
            .await;
            this.update(cx, |t, cx| {
                if let Err(e) = res {
                    t.note_error(format!("Couldn't remove {title}: {}", e.message), cx);
                }
                t.refresh_highlights(thread_id, Duration::ZERO, cx);
            })
            .ok();
        })
        .detach();
    }

    /// Shows a line in the window's error bar.
    pub(crate) fn note_error(&mut self, message: String, cx: &mut Context<Self>) {
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |t, cx| {
                t.show_error(message, cx);
                cx.notify();
            });
        }
    }

    /// A menu item chosen.
    pub(crate) fn run_menu_action(
        &mut self,
        action: MenuAction,
        thread: &ThreadSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            MenuAction::PreviewFile { path, title } => {
                self.preview_path(&path, Some(title), thread, cx)
            }
            MenuAction::PreviewPage { url } => crate::files::open_web(&url, cx),
            MenuAction::OpenFile { path } => self.open_externally(&path, cx),
            MenuAction::OpenLinkFile { path } => {
                crate::open_gate::open_link_file(&path, self.origin(cx), cx)
            }
            MenuAction::OpenUrl { url } => {
                if core::is_web_page(&url) {
                    crate::files::open_web(&url, cx);
                }
            }
            MenuAction::Reveal { path } => crate::files::reveal(
                &path,
                if thread.is_remote() {
                    crate::open_gate::Origin::OtherMac
                } else {
                    crate::open_gate::Origin::ThisMac
                },
                cx,
            ),
            MenuAction::Copy { text } => cx.write_to_clipboard(ClipboardItem::new_string(text)),
            MenuAction::Remove { id, title } => {
                self.remove_highlight(id, title, thread.id.clone(), cx)
            }
            MenuAction::EditSchedule { id } => self.edit_schedule(&id, window, cx),
            MenuAction::ShowSchedules => {
                if let Some(app) = self.app.upgrade() {
                    app.update(cx, |app, cx| {
                        app.set_mode(crate::shell::SidebarMode::Scheduled, cx)
                    });
                }
            }
            MenuAction::CopyPicture => {
                self.copy_open_picture(cx);
            }
            MenuAction::OpenInProfile { url, directory } => {
                crate::open_gate::open_in_chrome_profile(&url, &directory, cx)
            }
            MenuAction::OpenInWindow {
                url,
                profile,
                window,
            } => crate::open_gate::open_in_chrome_window(&url, &profile, window, cx),
            MenuAction::SetWebClick { action } => crate::reply_links::set_web_click(action),
            MenuAction::OpenFolderRow { key, entry } => {
                self.run_folder_row_action(&key, entry, thread, cx)
            }
            MenuAction::SortFolder { key, sort } => self.set_folder_sort(&key, sort, cx),
            MenuAction::FolderHidden { hidden } => self.set_folder_hidden(hidden, cx),
            MenuAction::FolderMode { mode } => self.set_folder_mode(mode, cx),
            MenuAction::OpenEach { paths } => {
                paths.iter().for_each(|path| self.open_externally(path, cx))
            }
            MenuAction::RevealEach { paths } => {
                let origin = if thread.is_remote() {
                    crate::open_gate::Origin::OtherMac
                } else {
                    crate::open_gate::Origin::ThisMac
                };
                paths
                    .iter()
                    .for_each(|path| crate::files::reveal(path, origin, cx));
            }
            MenuAction::FolderCrumb {
                key,
                path,
                selecting,
            } => self.run_folder_crumb_action(&key, path, selecting, thread, cx),
            MenuAction::FileCrumb {
                panel,
                path,
                selecting,
            } => self.pick_crumb(
                &crate::folders::CrumbPick::File { panel },
                path,
                selecting,
                cx,
            ),
            // A row of Threads it started: the thread, in the main panel or a
            // panel of its own (thread_panels.rs).
            MenuAction::OpenThread { id } => {
                if let Some(app) = self.app.upgrade() {
                    app.update(cx, |app, cx| app.open(id, window, cx));
                }
            }
            MenuAction::PrMerge { url, method } => {
                self.pr_menu_action(&url, "merge", Some(&method), window, cx)
            }
            MenuAction::PrMergeDefault { method } => {
                if let Some(m) = threadbear_core::pull_requests::MergeMethod::parse(&method) {
                    crate::reply_links::set_pr_merge_method(m);
                }
            }
            MenuAction::PrReview { url, action } => {
                self.pr_menu_action(&url, &action, None, window, cx)
            }
            MenuAction::PrEntry { url, key, act } => {
                self.run_entry_act(&url, &key, act, window, cx)
            }
            MenuAction::PrList { url, act } => self.run_list_act(&url, act, cx),
            // Off picked while it's off asks nothing. On picked while it's on
            // still does: one the runner turned on by itself becomes one you
            // turned on, kept whatever the default is changed to.
            MenuAction::PrAutoFix { url, thread_id, on } => {
                let changes = self
                    .pr_tab_watch(&url, self.thread(cx))
                    .is_some_and(|(_, now, pending)| !pending && (on || now));
                if changes {
                    self.press_pr_watch(thread_id, url, on, cx);
                }
            }
            MenuAction::PrAutoFixRepos => {
                if let Some(app) = self.app.upgrade() {
                    app.update(cx, |app, cx| {
                        app.open_settings(Some(crate::settings_window::Tab::CodeReview), cx)
                    });
                }
            }
            MenuAction::PrAutoFixDefault { on } => {
                if let Some(app) = self.app.upgrade() {
                    app.update(cx, |app, cx| {
                        app.update_runner_settings(serde_json::json!({ "prAutoFix": on }), cx)
                    });
                }
                cx.notify();
            }
            MenuAction::OpenThreadInPanel { id } => {
                if let Some(app) = self.app.upgrade() {
                    app.update(cx, |app, cx| app.open_thread_in_panel(id, cx));
                }
            }
            MenuAction::OpenThreadInTab { id } => {
                if let Some(app) = self.app.upgrade() {
                    app.update(cx, |app, cx| app.open_thread_in_tab(id, cx));
                }
            }
        }
        self.menu = None;
        cx.notify();
    }

    pub(crate) fn open_menu(
        &mut self,
        items: Vec<MenuItem>,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_menu_for(None, items, position, window, cx);
    }

    pub(crate) fn open_panel_menu(
        &mut self,
        owner: &str,
        items: Vec<MenuItem>,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_menu_for(Some(owner.to_owned()), items, position, window, cx);
    }

    pub(crate) fn open_pr_menu(
        &mut self,
        pr_url: &str,
        items: Vec<MenuItem>,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_panel_menu(pr_url, items, position, window, cx);
    }

    fn open_menu_for(
        &mut self,
        owner: Option<String>,
        items: Vec<MenuItem>,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Any menu opened by hand owns the press that opened it: without this,
        // a right-click bubbles on to the dock panel's own `.context_menu`
        // (Hide Title, Open in New Window, Close), stacking two menus.
        cx.stop_propagation();
        let entity = cx.entity().downgrade();
        let has_submenu = items.iter().any(|item| !item.children.is_empty());
        if crate::popup_host::supported() && !has_submenu {
            self.menu = None;
            let owner_handle = window.window_handle();
            let anchor = Bounds::new(position, size(px(1.), px(1.)));
            crate::popup_host::open_menu(
                "hl-side-menu",
                false,
                anchor,
                px(180.),
                window,
                cx,
                move |menu, popup_window, cx| {
                    fill_menu(menu, &items, entity, Some(owner_handle), popup_window, cx)
                },
            );
            cx.notify();
            return;
        }
        let build = items;
        let view = PopupMenu::build(window, cx, move |menu, window, cx| {
            fill_menu(menu, &build, entity.clone(), None, window, cx)
        });
        let (menu_focus, before) =
            crate::sidebar::focus_menu(&view, self.menu.as_ref().map(|m| &m.view), window, cx);
        // The menu closes itself on Escape, a click outside or a choice.
        let dismissed = cx.subscribe_in(
            &view,
            window,
            move |this, _, _: &DismissEvent, window, cx| {
                this.menu = None;
                crate::sidebar::give_back_focus(&menu_focus, before.as_ref(), window, cx);
                cx.notify();
            },
        );
        self.menu = Some(OpenMenu {
            position,
            view,
            owner,
            _dismissed: dismissed,
        });
        cx.notify();
    }

    // MARK: row menus (`FileMenu`, `LinkMenu`)

    /// A file row's menu (`FileMenu`).
    pub(crate) fn file_menu(path: &str, title: &str, thread: &ThreadSummary) -> Vec<MenuItem> {
        let mut items = vec![MenuItem::action(
            "Preview here",
            "sidebar.right",
            MenuAction::PreviewFile {
                path: path.to_owned(),
                title: title.to_owned(),
            },
        )];
        // Another Mac's file has no copy here to open or reveal (yet).
        if !thread.is_remote() {
            items.push(MenuItem::action(
                "Open",
                "arrow.up.forward.app",
                MenuAction::OpenFile {
                    path: path.to_owned(),
                },
            ));
            items.push(MenuItem::action(
                crate::files::REVEAL_TITLE,
                "folder",
                MenuAction::Reveal {
                    path: path.to_owned(),
                },
            ));
        }
        items.push(MenuItem::action(
            "Copy path",
            "doc.on.doc",
            MenuAction::Copy {
                text: path.to_owned(),
            },
        ));
        items
    }

    /// A link row's menu (`LinkMenu`): a file's Preview here and Open; a
    /// page's browser, or one item per open Chrome profile, and the pane;
    /// Copy link; and for a page Default, the same choice as a web link's
    /// menu in a reply (reply_links.rs).
    pub(crate) fn link_menu(url: &str) -> Vec<MenuItem> {
        use threadbear_core::reply_links::WebLinkAction;
        let mut items = Vec::new();
        let browser = crate::reply_links::browser_name();
        if let Some(path) = url.strip_prefix("file://") {
            let path = crate::files::percent_decode(path);
            items.push(MenuItem::action(
                "Preview here",
                "sidebar.right",
                MenuAction::PreviewFile {
                    path: path.clone(),
                    title: core::last_component(&path).to_owned(),
                },
            ));
            items.push(MenuItem::action(
                "Open",
                "arrow.up.forward.app",
                MenuAction::OpenLinkFile { path },
            ));
        } else {
            use threadbear_core::reply_links::{ChromeOffer, LinkChoice, LinkMenuEntry};
            let chrome = crate::reply_links::offered_chrome();
            if chrome == ChromeOffer::Nothing {
                // The browser by name where the system says ("Open in Safari").
                let title = if browser.is_some() {
                    WebLinkAction::Browser.title(browser.as_deref())
                } else {
                    crate::files::OPEN_IN_BROWSER.to_owned()
                };
                items.push(MenuItem::action(
                    title,
                    WebLinkAction::Browser.symbol(),
                    MenuAction::OpenUrl {
                        url: url.to_owned(),
                    },
                ));
            }
            if let ChromeOffer::Windows(windows) = &chrome {
                let pictures = std::sync::Arc::new(windows.icons.clone());
                let children = threadbear_core::reply_links::chrome_window_entries(windows)
                    .into_iter()
                    .filter_map(|entry| match entry {
                        LinkMenuEntry::Window {
                            title,
                            profile,
                            icons,
                            more,
                            choice: LinkChoice::OpenInWindow(index),
                        } => Some(MenuItem {
                            chrome_window: Some(ChromeWindowRow {
                                profile,
                                icons,
                                more,
                                pictures: pictures.clone(),
                            }),
                            ..MenuItem::action(
                                title,
                                "person.crop.circle",
                                MenuAction::OpenInWindow {
                                    url: url.to_owned(),
                                    profile: windows.windows[index].profile_id.clone(),
                                    window: windows.windows[index].window_id,
                                },
                            )
                        }),
                        _ => None,
                    })
                    .collect();
                items.push(MenuItem::submenu(
                    threadbear_core::reply_links::OPEN_IN_CHROME_TITLE,
                    WebLinkAction::Browser.symbol(),
                    children,
                ));
            }
            if let ChromeOffer::Profiles(profiles) = &chrome {
                for profile in profiles {
                    items.push(MenuItem::action(
                        profile.title(),
                        WebLinkAction::Browser.symbol(),
                        MenuAction::OpenInProfile {
                            url: url.to_owned(),
                            directory: profile.directory.clone(),
                        },
                    ));
                }
            }
            if core::is_web_page(url) {
                items.push(MenuItem::action(
                    "Open in Panel",
                    "sidebar.right",
                    MenuAction::PreviewPage {
                        url: url.to_owned(),
                    },
                ));
            }
        }
        items.push(MenuItem::action(
            "Copy link",
            "link",
            MenuAction::Copy {
                text: url.to_owned(),
            },
        ));
        if core::is_web_page(url) {
            items.push(MenuItem::separator());
            let click = crate::reply_links::web_click();
            let choices = WebLinkAction::ALL
                .into_iter()
                .map(|action| MenuItem {
                    title: action.title(browser.as_deref()),
                    symbol: Some(action.symbol()),
                    action: Some(MenuAction::SetWebClick { action }),
                    checked: action == click,
                    children: vec![],
                    chrome_window: None,
                })
                .collect();
            items.push(MenuItem::submenu(
                threadbear_core::reply_links::DEFAULT_TITLE,
                threadbear_core::reply_links::DEFAULT_SYMBOL,
                choices,
            ));
        }
        items
    }

    /// `row`'s right-click menu, as HighlightsView builds it.
    pub(crate) fn highlight_menu(item: &Highlight, thread: &ThreadSummary) -> Vec<MenuItem> {
        let mut items = if let Some(path) = &item.path {
            Self::file_menu(path, &item.title, thread)
        } else if let Some(url) = &item.url {
            Self::link_menu(url)
        } else if let Some(sha) = &item.sha {
            vec![MenuItem::action(
                "Copy sha",
                "number",
                MenuAction::Copy { text: sha.clone() },
            )]
        } else {
            vec![]
        };
        items.push(MenuItem::separator());
        items.push(MenuItem::action(
            "Remove",
            "pin.slash",
            MenuAction::Remove {
                id: item.id.clone(),
                title: item.title.clone(),
            },
        ));
        items
    }

    fn open_highlight_menu(
        &mut self,
        item: &Highlight,
        thread: &ThreadSummary,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let items = Self::highlight_menu(item, thread);
        self.open_menu(items, position, window, cx);
    }

    fn open_file_row_menu(
        &mut self,
        path: &str,
        title: &str,
        thread: &ThreadSummary,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let items = Self::file_menu(path, title, thread);
        self.open_menu(items, position, window, cx);
    }

    /// A Scheduled row's right-click menu (`scheduleRow`'s `iconContextMenu`).
    pub(crate) fn schedule_menu(id: &str) -> Vec<MenuItem> {
        vec![
            MenuItem::action(
                "Edit",
                "pencil",
                MenuAction::EditSchedule { id: id.to_owned() },
            ),
            MenuItem::action("Show all schedules", "clock", MenuAction::ShowSchedules),
        ]
    }

    /// A Scheduled row's click: the schedule in the app's editor (`editSchedule`).
    pub(crate) fn edit_schedule(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |app, cx| app.edit_schedule(id, window, cx));
        }
    }

    pub(crate) fn open_link_row_menu(
        &mut self,
        url: &str,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let items = Self::link_menu(url);
        self.open_menu(items, position, window, cx);
    }
}

// ---------------------------------------------------------------- rendering

/// The pane's colours, picked once a frame (`cx.theme()` borrows the app).
#[derive(Clone, Copy)]
pub(crate) struct Palette {
    pub fg: Hsla,
    pub secondary: Hsla,
    pub faint: Hsla,
    pub icon: Hsla,
    pub hover: Hsla,
    pub hairline: Hsla,
    pub accent: Hsla,
    pub failed: Hsla,
    pub needs_you: Hsla,
    /// The status marks' colours (`style::status_failed` and on): a row's
    /// failed, warning, working and done, apart from an error's red words.
    pub status_failed: Hsla,
    pub warning: Hsla,
    pub progress: Hsla,
    pub card: Hsla,
    pub card_border: Hsla,
}

pub(crate) fn palette(cx: &App) -> Palette {
    Palette {
        fg: style::label_text(cx),
        secondary: style::secondary_text(cx),
        faint: style::faint_text(cx),
        // A notch brighter than Swift's `faintIcon`: Lucide's thin strokes
        // read fainter than SF Symbols at the same size.
        icon: style::pane_icon(cx),
        hover: style::sidebar_hover(cx),
        hairline: style::hairline(cx),
        accent: style::accent(cx),
        failed: style::failed(cx),
        needs_you: style::needs_you_text(cx),
        status_failed: style::status_failed(cx),
        warning: style::status_warning(cx),
        progress: style::status_progress(cx),
        card: style::primary_opacity(cx, 0.05),
        card_border: style::card_border(cx),
    }
}

/// An SF Symbol's icon, at a point size and colour.
pub(crate) fn icon(name: &str, size: f32, color: Hsla) -> Icon {
    // A patch can name any SF Symbol; one with no bundled twin gets a plain
    // square rather than `icons::symbol`'s question mark.
    icons::try_symbol(name)
        .unwrap_or_else(|| Icon::new(gpui_kit::assets::IconName::SquareDashed))
        .with_size(px(size))
        .text_color(color)
}

/// One of the pane's scrolling lists or pages with the kit's scroll bar over
/// its right edge, shown only while it scrolls, as the transcript's is
/// (rows/list.rs). Mike was reading a long Markdown file in the pane with
/// nothing to say how far down it he was (18 Nov), and its lists were the
/// same. The list fills what comes back, which the caller sizes. `bar` is the
/// bar's own id: two lists side by side share a parent, and so would share a
/// bar's fade if both took their id from this line.
pub(crate) fn with_scroll_bar(
    list: Stateful<Div>,
    scroll: &ScrollHandle,
    bar: impl Into<ElementId>,
) -> Div {
    div()
        .relative()
        .child(list.size_full().track_scroll(scroll))
        .child(
            div()
                .id(bar)
                .absolute()
                .inset_0()
                .child(div().size_full().vertical_scrollbar(scroll)),
        )
}

/// A control's tooltip and the label scripts find it by, as Swift's `.tip`:
/// a button to VoiceOver. Anything else uses `tipped_as` with its own role.
/// A row's hover text cut to a few lines' worth, so a long note or a
/// sub-agent's output doesn't fill the screen.
fn clip_tip(text: &str) -> String {
    const MAX: usize = 280;
    if text.chars().count() <= MAX {
        return text.to_owned();
    }
    let cut: String = text.chars().take(MAX).collect();
    format!("{}…", cut.trim_end())
}

pub(crate) fn tipped(
    el: Stateful<Div>,
    tip: impl Into<SharedString>,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    tipped_as(el, tip, Role::Button)
}

/// `tipped` for what isn't a button: `Role::Image` for an icon that only
/// explains, `Role::GenericContainer` for words or a holder round a kit
/// control (no node of its own, so VoiceOver reads what's inside).
pub(crate) fn tipped_as(
    el: Stateful<Div>,
    tip: impl Into<SharedString>,
    role: Role,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let text: SharedString = tip.into();
    let shown = text.clone();
    crate::a11y::A11yRole::a11y_role(el.test_support(), role)
        .aria_label(text)
        .tip(shown)
}

/// One row in the pane's lists (`PaneRow`): a grey icon, the title with a word
/// at its end, then a note and a grey line under it.
pub(crate) struct PaneRow {
    pub id: ElementId,
    pub icon: Option<String>,
    pub icon_color: Option<Hsla>,
    pub title: String,
    pub lead: Option<String>,
    pub trailing: Option<String>,
    pub trailing_symbol: Option<String>,
    pub note: Option<String>,
    pub detail: Option<String>,
    pub quiet: bool,
    pub indent: bool,
    pub reserves_icon: bool,
    pub detail_lines: usize,
    pub tip: Option<String>,
    pub on_click: Option<Rc<dyn Fn(&mut SidePane, &mut Window, &mut Context<SidePane>)>>,
    pub on_menu:
        Option<Rc<dyn Fn(&mut SidePane, Point<Pixels>, &mut Window, &mut Context<SidePane>)>>,
    /// A file on this Mac it drags out as (file_drag.rs).
    pub drag: Option<String>,
    /// A Files row's preview, drawn in place of its symbol (file_thumbs.rs).
    pub thumb: Option<AnyElement>,
    /// Its symbol turns, as a list row whose tone is `working` (the sidebar's
    /// arc, so working looks the same in both).
    pub turning: bool,
    /// A switch at the end of the title's line (a list panel row's `toggle`).
    pub switch: Option<RowSwitch>,
}

/// `PaneRow.switch`: its icon, lit when on, its tooltip, and what a press
/// does. While `pending` (a press on its way to the runner) it shows the new
/// state and takes no more presses.
pub(crate) struct RowSwitch {
    pub id: SharedString,
    pub symbol: String,
    pub on: bool,
    pub pending: bool,
    pub tip: String,
    pub press: Rc<dyn Fn(&mut SidePane, &mut Context<SidePane>)>,
}

impl PaneRow {
    pub(crate) fn new(id: impl Into<ElementId>, title: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            icon: None,
            icon_color: None,
            title: title.into(),
            lead: None,
            trailing: None,
            trailing_symbol: None,
            note: None,
            detail: None,
            quiet: false,
            indent: false,
            reserves_icon: false,
            detail_lines: 1,
            tip: None,
            on_click: None,
            on_menu: None,
            drag: None,
            thumb: None,
            turning: false,
            switch: None,
        }
    }

    pub(crate) fn icon(mut self, symbol: impl Into<String>) -> Self {
        self.icon = Some(symbol.into());
        self
    }

    pub(crate) fn icon_opt(mut self, symbol: Option<impl Into<String>>) -> Self {
        self.icon = symbol.map(Into::into);
        self
    }

    pub(crate) fn tinted(mut self, color: Option<Hsla>) -> Self {
        self.icon_color = color;
        self
    }

    pub(crate) fn lead(mut self, lead: Option<String>) -> Self {
        self.lead = lead;
        self
    }

    pub(crate) fn trailing(mut self, trailing: Option<String>) -> Self {
        self.trailing = trailing;
        self
    }

    pub(crate) fn trailing_symbol(mut self, symbol: Option<impl Into<String>>) -> Self {
        self.trailing_symbol = symbol.map(Into::into);
        self
    }

    pub(crate) fn note(mut self, note: Option<String>) -> Self {
        self.note = note;
        self
    }

    pub(crate) fn detail(mut self, detail: Option<String>) -> Self {
        self.detail = detail;
        self
    }

    pub(crate) fn quiet(mut self) -> Self {
        self.quiet = true;
        self
    }

    pub(crate) fn indent(mut self) -> Self {
        self.indent = true;
        self
    }

    pub(crate) fn reserves_icon(mut self, reserves: bool) -> Self {
        self.reserves_icon = reserves;
        self
    }

    pub(crate) fn detail_lines(mut self, lines: usize) -> Self {
        self.detail_lines = lines;
        self
    }

    pub(crate) fn tip(mut self, tip: impl Into<String>) -> Self {
        self.tip = Some(tip.into());
        self
    }

    pub(crate) fn on_click(
        mut self,
        f: impl Fn(&mut SidePane, &mut Window, &mut Context<SidePane>) + 'static,
    ) -> Self {
        self.on_click = Some(Rc::new(f));
        self
    }

    pub(crate) fn on_menu(
        mut self,
        f: impl Fn(&mut SidePane, Point<Pixels>, &mut Window, &mut Context<SidePane>) + 'static,
    ) -> Self {
        self.on_menu = Some(Rc::new(f));
        self
    }

    /// Dragged out, it's this file on this Mac (file_drag.rs). None for
    /// another Mac's, whose paths are that Mac's.
    pub(crate) fn drag(mut self, path: Option<String>) -> Self {
        self.drag = path;
        self
    }

    pub(crate) fn turning(mut self, turning: bool) -> Self {
        self.turning = turning;
        self
    }

    pub(crate) fn thumb(mut self, thumb: Option<AnyElement>) -> Self {
        self.thumb = thumb;
        self
    }

    pub(crate) fn switch(mut self, switch: Option<RowSwitch>) -> Self {
        self.switch = switch;
        self
    }

    pub(crate) fn render(self, p: Palette, cx: &mut Context<SidePane>) -> impl IntoElement + use<> {
        let hover = p.hover;
        let label_color = if self.quiet { p.secondary } else { p.fg };
        let title_row = h_flex()
            .items_baseline()
            .gap(px(6.))
            .min_w_0()
            .when_some(self.lead, |s, lead| {
                s.child(
                    div()
                        .flex_none()
                        .font_family(cx.theme().mono_font_family.clone())
                        .text_size(px(style::size::DETAIL))
                        .text_color(p.secondary)
                        .child(lead),
                )
            })
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(style::size::LABEL))
                    .line_height(px(style::natural_line(style::size::LABEL)))
                    .text_color(label_color)
                    .child(self.title.clone()),
            )
            .child(div().flex_1().min_w(px(4.)))
            .when_some(self.trailing, |s, t| {
                s.child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::SMALL))
                        .line_height(px(style::natural_line(style::size::SMALL)))
                        .text_color(p.faint)
                        .child(t),
                )
            })
            .when_some(self.trailing_symbol, |s, symbol| {
                s.child(icon(&symbol, 11., self.icon_color.unwrap_or(p.secondary)))
            })
            .when_some(self.switch, |s, switch| s.child(row_switch(switch, p, cx)));
        let body = v_flex()
            .flex_1()
            .min_w_0()
            .gap(px(2.))
            .child(title_row)
            .when_some(self.note.filter(|n| !n.is_empty()), |s, note| {
                s.child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(style::natural_line(style::size::DETAIL)))
                        .text_color(p.secondary)
                        .line_clamp(4)
                        .overflow_hidden()
                        .text_ellipsis()
                        .child(note),
                )
            })
            .when_some(self.detail.filter(|d| !d.is_empty()), |s, detail| {
                let mut d = div()
                    .text_size(px(style::size::SMALL))
                    .line_height(px(style::natural_line(style::size::SMALL)))
                    .text_color(p.faint);
                d = if self.detail_lines > 1 {
                    d.line_clamp(self.detail_lines)
                        .overflow_hidden()
                        .text_ellipsis()
                } else {
                    d.truncate()
                };
                s.child(d.child(detail))
            });
        let needs_blank_icon = self.reserves_icon && self.icon.is_none() && self.thumb.is_none();
        // A preview takes the symbol's place, with the words centred beside it.
        let has_thumb = self.thumb.is_some();
        let symbol = if has_thumb { None } else { self.icon };
        let row = h_flex()
            .when(!has_thumb, |s| s.items_start())
            .when(has_thumb, |s| s.items_center())
            .gap(px(if has_thumb { 10. } else { 8. }))
            .pl(px(
                LEADING - OUTER_INSET + if self.indent { 24. } else { 0. }
            ))
            .pr(px(TRAILING))
            .py(px(6.))
            .rounded(px(CORNER))
            .when_some(self.thumb, |s, thumb| s.child(thumb))
            .when_some(symbol, |s, symbol| {
                let color = self.icon_color.unwrap_or(p.icon);
                let mark = if self.turning {
                    crate::spinner::TurningArc::new(12., color)
                        .layered()
                        .into_any_element()
                } else {
                    icon(&symbol, 12., color).into_any_element()
                };
                s.child(
                    div()
                        .w(px(16.))
                        .flex_none()
                        .flex()
                        .justify_center()
                        .pt(px(1.))
                        .child(mark),
                )
            })
            .when(needs_blank_icon, |s| s.child(div().w(px(16.)).flex_none()))
            .child(body);
        // Give the row an id so GPUI keeps hover state for it and redraws when
        // the pointer enters or leaves; without one the highlight only appeared
        // when something else happened to redraw the pane.
        let row = row.id("row").when(self.on_click.is_some(), |s| {
            s.hover(move |st| st.bg(hover)).cursor_pointer()
        });
        let mut wrapper = div().id(self.id).px(px(OUTER_INSET)).child(row);
        if let Some(tip) = self.tip {
            wrapper = wrapper.tip(tip);
        }
        let mut wrapper = wrapper
            .test_support()
            .role(Role::ListItem)
            .aria_label(SharedString::from(self.title));
        if let Some(click) = self.on_click {
            wrapper = wrapper.on_click(
                cx.listener(move |this, _: &ClickEvent, window, cx| (click)(this, window, cx)),
            );
        }
        if let Some(menu) = self.on_menu {
            wrapper = wrapper.on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    // A row's own menu takes the press before the dock's panel
                    // menu sees it. This covers links, files, pins and schedules.
                    cx.stop_propagation();
                    (menu)(this, ev.position, window, cx);
                }),
            );
        }
        crate::file_drag::FileDragExt::file_drag(wrapper, self.drag)
    }
}

/// A row's switch: its icon on a soft fill when on, faint when off. Its
/// press is its own, so the row's click (opening the link) doesn't fire.
fn row_switch(
    switch: RowSwitch,
    p: Palette,
    cx: &mut Context<SidePane>,
) -> impl IntoElement + use<> {
    let (fill, color) = if switch.on {
        (style::primary_opacity(cx, 0.14), p.accent)
    } else {
        (gpui_kit::transparent_black(), p.faint)
    };
    let hover = style::primary_opacity(cx, 0.22);
    let (pending, press) = (switch.pending, switch.press.clone());
    tipped(
        div()
            .id(switch.id)
            .flex_none()
            .size(px(20.))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .bg(fill)
            .when(pending, |s| s.opacity(0.6))
            .when(!pending, |s| {
                s.hover(move |st| st.bg(hover)).cursor_pointer()
            })
            .child(icon(&switch.symbol, 12., color)),
        switch.tip,
    )
    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
        cx.stop_propagation();
        if !pending {
            (press)(this, cx);
        }
    }))
}

/// `SectionHeading`: a quiet heading, a hairline to the edge, the count when
/// it's folded and a chevron on hover.
pub(crate) struct Heading {
    pub key: String,
    pub title: String,
    pub icon: Option<AnyElement>,
    pub count: Option<usize>,
    pub folded: bool,
    pub foldable: bool,
    pub accessory: Option<AnyElement>,
}

impl SidePane {
    pub(crate) fn heading(
        &self,
        h: Heading,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let group = SharedString::from(format!("hl-heading-{}", h.key));
        let key = h.key.clone();
        let (fg, secondary, faint, hairline) = (p.fg, p.secondary, p.faint, p.hairline);
        let hover_group = group.clone();
        let chevron_group = group.clone();
        let title_el = style::group_hover_text(
            div()
                .id(SharedString::from(format!("hl-heading-title-{}", h.key)))
                .flex_none()
                .text_size(px(style::size::LABEL))
                .line_height(px(style::natural_line(style::size::LABEL)))
                .font_semibold()
                .text_color(secondary),
            hover_group,
            fg,
        )
        .child(h.title.clone());
        let mut label = h_flex()
            .group(group)
            .flex_1()
            .min_w_0()
            .gap(px(6.))
            .pl(px(LEADING))
            .pt(px(18.))
            .pb(px(6.))
            .items_center();
        if let Some(leading) = h.icon {
            label = label.child(leading);
        }
        let label = label
            .child(title_el)
            .child(div().flex_1().min_w_0().h(px(1.)).mx(px(4.)).bg(hairline))
            .when(h.folded && h.count.unwrap_or(0) > 0, |s| {
                s.child(
                    div()
                        .flex_none()
                        .text_size(px(style::size::SMALL))
                        .text_color(faint)
                        .child(h.count.unwrap_or(0).to_string()),
                )
            })
            .when(h.foldable, |s| {
                s.child(
                    div()
                        .flex_none()
                        .when(!h.folded, |d| d.invisible())
                        .group_hover(chevron_group, |d| d.visible())
                        .child(icon(
                            if h.folded {
                                "chevron.right"
                            } else {
                                "chevron.down"
                            },
                            9.,
                            faint,
                        )),
                )
            });
        let mut row = h_flex().pr(px(TRAILING)).items_center();
        if h.foldable {
            let tip = format!("{} {}", if h.folded { "Show" } else { "Hide" }, h.title);
            row = row.child(
                tipped(
                    div()
                        .id(SharedString::from(format!("hl-fold-{key}")))
                        .flex_1()
                        .min_w_0()
                        .child(label),
                    tip,
                )
                .on_click(
                    cx.listener(move |this, _: &ClickEvent, _, cx| this.toggle_fold(&key, cx)),
                ),
            );
        } else {
            row = row.child(label);
        }
        row.when_some(h.accessory, |s, a| {
            s.child(div().pt(px(18.)).pb(px(6.)).child(a))
        })
    }

    pub(crate) fn toggle_fold(&mut self, key: &str, cx: &mut Context<Self>) {
        if !self.collapsed.remove(key) {
            self.collapsed.insert(key.to_owned());
        }
        crate::highlights_store::save_collapsed(&self.collapsed);
        cx.notify();
    }

    pub(crate) fn is_folded(&self, key: &str) -> bool {
        self.collapsed.contains(key)
    }

    /// `row`, a highlight (`HighlightsView.row`).
    fn highlight_row(
        &mut self,
        item: &Highlight,
        thread: &ThreadSummary,
        index: &str,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.highlight_row_with(item, thread, index, None, p, cx)
    }

    /// A Files row's preview (file_thumbs.rs): only for a file of this Mac's,
    /// as another Mac's paths name nothing here.
    fn file_thumb(
        &self,
        item: &Highlight,
        thread: &ThreadSummary,
        p: Palette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let path = item.path.as_deref().filter(|_| !thread.is_remote())?;
        let thumb = crate::file_thumbs::current(path, item.last_seq, window, cx);
        Some(crate::file_thumbs::element(
            path,
            thumb.as_ref(),
            core::highlight_symbol(item),
            p,
            cx,
        ))
    }

    fn highlight_row_with(
        &mut self,
        item: &Highlight,
        thread: &ThreadSummary,
        index: &str,
        thumb: Option<AnyElement>,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_commit = item.is_commit();
        let detail = if let Some(path) = &item.path {
            Some(core::text::folder(
                path,
                Some(&thread.cwd),
                &crate::files::home_dir(),
            ))
        } else if is_commit {
            Some(core::text::commit_line(item))
        } else {
            // Not when it says the same as the title (a bare localhost link).
            item.url
                .as_deref()
                .map(core::text::address)
                .filter(|a| *a != item.title)
        };
        // A pin says why in its note; the rest say how they turned up.
        let how = if item.is_pinned() || is_commit {
            None
        } else {
            Some(item.how.word())
                .filter(|w| !w.is_empty())
                .map(str::to_owned)
        };
        // A PR's symbol in its state's colour.
        let pr_tint = match (&item.url, item.kind == HighlightKind::Pr) {
            (Some(url), true) => self
                .pr_link_state(url, cx)
                .map(|s| crate::pr_view::state_colour(s, cx)),
            _ => None,
        };
        let mut pr = PaneRow::new(
            SharedString::from(format!("hl-row-{index}-{}", item.id)),
            item.title.clone(),
        )
        .icon(core::highlight_symbol(item))
        .tinted(pr_tint)
        .lead(is_commit.then(|| item.sha.clone()).flatten())
        .trailing(how)
        .thumb(thumb);
        // Pins and files are one line: a pin's note and where it is are on hover.
        if matches!(index, "pinned" | "files") {
            let tip: Vec<String> = [item.note.clone(), detail]
                .into_iter()
                .flatten()
                .filter(|t| !t.is_empty())
                .map(|t| clip_tip(&t))
                .collect();
            if !tip.is_empty() {
                pr = pr.tip(tip.join("\n"));
            }
        } else {
            pr = pr.note(item.note.clone()).detail(detail);
        }
        if !is_commit {
            let (open, thread2) = (item.clone(), thread.clone());
            pr = pr.on_click(move |this, _window, cx| {
                this.open_highlight(&open, &thread2, cx);
            });
        }
        let (menu_item, menu_thread) = (item.clone(), thread.clone());
        pr = pr.on_menu(move |this, pos, window, cx| {
            this.open_highlight_menu(&menu_item, &menu_thread, pos, window, cx)
        });
        // A file of this Mac's drags out as itself (`fileDrag`).
        pr = pr.drag(item.path.clone().filter(|_| !thread.is_remote()));
        pr.render(p, cx).into_any_element()
    }

    /// Pull requests: the thread's PRs, open ones first as they came, each
    /// with what holds it up, and the merged and closed ones behind a row at
    /// the foot.
    fn pr_section(
        &mut self,
        items: &[Highlight],
        thread: &ThreadSummary,
        show_landed: bool,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let urls: Vec<String> = items.iter().filter_map(|h| h.url.clone()).collect();
        let statuses = self.pr_statuses(&urls, cx);
        let status_of = |h: &Highlight| {
            h.url
                .as_deref()
                .and_then(crate::pr_view::pr_url)
                .and_then(|u| statuses.get(&u).cloned())
        };
        let (landed, open): (Vec<&Highlight>, Vec<&Highlight>) = items
            .iter()
            .partition(|h| status_of(h).is_some_and(|s| s.landed()));
        let folded = self.is_folded(fold::PRS);
        let mut list = v_flex();
        list = list.child(self.heading(
            Heading {
                key: fold::PRS.to_owned(),
                title: "Pull requests".into(),
                icon: Some(icon("arrow.triangle.pull", 11., p.secondary).into_any_element()),
                count: Some(open.len()),
                folded,
                foldable: true,
                accessory: None,
            },
            p,
            cx,
        ));
        if folded {
            return list.into_any_element();
        }
        let now = now_ms();
        for item in open.iter().chain(if show_landed {
            landed.iter()
        } else {
            [].iter()
        }) {
            list = list.child(self.pr_status_row(item, status_of(item), thread, now, p, cx));
        }
        if !landed.is_empty() {
            let thread_id = thread.id.clone();
            let title = if show_landed {
                "Hide merged and closed".to_owned()
            } else {
                format!("Show {} merged or closed", landed.len())
            };
            list = list.child(
                PaneRow::new(SharedString::from("hl-prs-landed"), title)
                    .icon(if show_landed {
                        "chevron.up"
                    } else {
                        "ellipsis"
                    })
                    .quiet()
                    .tip(if show_landed {
                        "Hide merged and closed pull requests"
                    } else {
                        "Show merged and closed pull requests"
                    })
                    .on_click(move |this, _window, cx| {
                        let flags = this.flags.entry(thread_id.clone()).or_default();
                        flags.show_landed = !flags.show_landed;
                        cx.notify();
                    })
                    .render(p, cx),
            );
        }
        list.into_any_element()
    }

    /// A PR with its status: its GitHub title (the link's own until the
    /// status comes), "api#12" before it, how long since it changed, and a
    /// line on what holds it up. Opens as a link highlight does.
    fn pr_status_row(
        &mut self,
        item: &Highlight,
        status: Option<threadbear_core::pull_requests::PrStatus>,
        thread: &ThreadSummary,
        now: i64,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        use threadbear_core::pull_requests::{short_ref, PrTone};
        let short = item.url.as_deref().and_then(short_ref);
        let title = status
            .as_ref()
            .map(|s| s.title.clone())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| item.title.clone());
        let tint = status.as_ref().map(|s| match s.tone() {
            PrTone::Failed => Some(p.status_failed),
            PrTone::Blocked => Some(p.warning),
            PrTone::Ready => Some(style::added_text(cx)),
            PrTone::Plain => Some(crate::pr_view::state_colour(s.state, cx)),
        });
        let detail = status.as_ref().map(|s| s.line()).or_else(|| {
            Some(item.how.word())
                .filter(|w| !w.is_empty())
                .map(str::to_owned)
        });
        let (open, thread2) = (item.clone(), thread.clone());
        let (menu_item, menu_thread) = (item.clone(), thread.clone());
        // The auto-fix wand, on an open PR of this Mac's runner.
        let wand = item
            .url
            .clone()
            .filter(|_| !thread.is_remote() && !status.as_ref().is_some_and(|s| s.landed()))
            .map(|url| {
                let (on, pending) = self.pr_watch_shown(&url, item.watched);
                let what = short_ref(&url).unwrap_or_else(|| item.title.clone());
                let tip = if pending {
                    format!("Auto-fix {what}: switching {}…", if on { "on" } else { "off" })
                } else if on {
                    format!("Auto-fix {what} is on: a conflict, failing CI or new review comments are sent to this thread to fix. Click to turn off.")
                } else {
                    format!("Auto-fix {what}: off. Click to have this thread fix its conflicts, failing CI and review comments as they come.")
                };
                let thread_id = thread.id.clone();
                RowSwitch {
                    id: SharedString::from(format!("hl-row-prs-{}-wand", item.id)),
                    symbol: "wand.and.stars".into(),
                    on,
                    pending,
                    tip,
                    press: Rc::new(move |this: &mut SidePane, cx: &mut Context<SidePane>| {
                        this.press_pr_watch(thread_id.clone(), url.clone(), !on, cx)
                    }),
                }
            });
        PaneRow::new(SharedString::from(format!("hl-row-prs-{}", item.id)), title)
            .switch(wand)
            .icon("arrow.triangle.pull")
            .tinted(tint.flatten())
            .lead(short)
            .trailing(status.as_ref().and_then(|s| s.ago(now)))
            .detail(detail)
            .on_click(move |this, _window, cx| this.open_highlight(&open, &thread2, cx))
            .on_menu(move |this, pos, window, cx| {
                this.open_highlight_menu(&menu_item, &menu_thread, pos, window, cx)
            })
            .render(p, cx)
            .into_any_element()
    }

    /// A GitHub Actions run: its status as the icon, green when it passed and
    /// red when it failed, the workflow, then branch, commit and when. Opens
    /// the run on GitHub.
    fn run_row(&mut self, run: &core::CiRun, p: Palette, cx: &mut Context<Self>) -> AnyElement {
        let color = match run.status.as_str() {
            "passed" => Some(style::added_text(cx)),
            "failed" => Some(p.status_failed),
            _ => None,
        };
        let word = run.word();
        let (url, url2) = (run.url.clone(), run.url.clone());
        PaneRow::new(
            SharedString::from(format!("hl-row-runs-{}", run.id)),
            run.workflow.clone(),
        )
        .icon(run.symbol())
        .tinted(color)
        .trailing((!word.is_empty()).then(|| word.to_owned()))
        .detail(Some(run.detail(now_ms())).filter(|d| !d.is_empty()))
        .tip(run.tip())
        .on_click(move |this, _window, cx| this.follow_link(&url, cx))
        .on_menu(move |this, pos, window, cx| this.open_link_row_menu(&url2, pos, window, cx))
        .render(p, cx)
        .into_any_element()
    }

    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 395 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    fn render_highlights(
        &mut self,
        thread: &ThreadSummary,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        if self.highlights_unsupported {
            return crate::files::pane_note("This runner doesn't keep highlights yet.", p)
                .into_any_element();
        }
        // The first fetch is quick; a spinner would only flash.
        let Some(sections) = self
            .highlights
            .get(&thread.id)
            .map(|h| HighlightSections::build(h).split_prs())
        else {
            return div().size_full().into_any_element();
        };
        let projects = core::project_rows(thread, |id| self.projects.get(id).cloned());
        let scheduled = self.schedule_rows(thread, cx);
        let clock = side::local_now();
        let now = now_ms();
        let started = match self.app.upgrade() {
            Some(app) => {
                core::started_rows(thread, app.read(cx).threads.values().map(|t| &**t), now)
            }
            None => vec![],
        };
        let subagents = core::subagents_for_highlights(thread);
        let tools: HashSet<String> = thread
            .patches()
            .into_iter()
            .filter(|p| !p.matched.clone().unwrap_or_default().is_empty())
            .map(|p| p.id)
            .collect();
        let tool_panels: Vec<Panel> = thread
            .panels()
            .into_iter()
            .filter(|panel| tools.contains(&panel.patch))
            .collect();
        if sections.is_empty()
            && projects.is_empty()
            && tool_panels.is_empty()
            && scheduled.is_empty()
            && subagents.is_empty()
            && started.is_empty()
        {
            return crate::files::pane_note("Nothing here yet. Files, links and commits from this thread show up here as it works.", p).into_any_element();
        }
        let flags = self.flags.get(&thread.id).copied().unwrap_or_default();
        let mut list = v_flex().pb(px(16.));

        for panel in tool_panels {
            list = list.child(crate::patches::tool_card(&panel, thread.id.clone(), p, cx));
        }
        if let Some(brief) = &sections.brief {
            let points = HighlightSections::points(brief);
            let many = points.len() > 1;
            let mut block = v_flex().gap(px(4.)).px(px(LEADING)).pt(px(14.)).pb(px(2.));
            for point in points {
                block = block.child(
                    h_flex()
                        .items_start()
                        .gap(px(6.))
                        // An old paragraph brief is one point: no bullet.
                        .when(many, |s| {
                            s.child(
                                div()
                                    .flex_none()
                                    .text_size(px(style::size::LABEL))
                                    .text_color(p.secondary)
                                    .child("•"),
                            )
                        })
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(style::size::LABEL))
                                .line_height(px(17.))
                                .text_color(p.secondary)
                                .child(point),
                        ),
                );
            }
            list = list.child(block);
        }
        // The thread's projects, each under its own icon with why it's there
        // behind an ⓘ, showing an inline project brief (state, open questions
        // and tasks, open threads and compact links).
        for (index, row) in projects.iter().enumerate() {
            list = list.child(self.project_block(row, index == 0, thread, p, window, cx));
        }
        if !scheduled.is_empty() {
            let folded = self.is_folded(fold::SCHEDULED);
            list = list.child(self.heading(
                Heading {
                    key: fold::SCHEDULED.to_owned(),
                    title: "Scheduled".into(),
                    icon: Some(icon("clock", 11., p.secondary).into_any_element()),
                    count: Some(scheduled.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                for row in scheduled {
                    let (edit_id, menu_id) = (row.id.clone(), row.id.clone());
                    let pr = PaneRow::new(
                        SharedString::from(format!("hl-sched-{}", row.id)),
                        row.title,
                    )
                    .icon(if row.paused { "pause.circle" } else { "clock" })
                    .trailing(row.when)
                    .detail(Some(row.detail))
                    .tip("Edit the schedule")
                    .on_click(move |this, window, cx| this.edit_schedule(&edit_id, window, cx))
                    .on_menu(move |this, pos, window, cx| {
                        this.open_menu(Self::schedule_menu(&menu_id), pos, window, cx)
                    });
                    list = list.child(pr.render(p, cx));
                }
            }
        }
        if !subagents.is_empty() {
            let folded = self.is_folded(fold::SUBAGENTS);
            list = list.child(self.heading(
                Heading {
                    key: fold::SUBAGENTS.to_owned(),
                    title: "Sub-agents".into(),
                    icon: Some(icon("person.2", 11., p.secondary).into_any_element()),
                    count: Some(subagents.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                let total = subagents.len();
                let (shown, _) = HighlightSections::capped(
                    &subagents,
                    core::SUBAGENT_LIMIT,
                    flags.all_subagents,
                );
                for s in shown {
                    let (symbol, color) = match s.status.as_str() {
                        "running" => ("circle.dashed", None),
                        "completed" => ("checkmark", None),
                        "failed" => ("xmark", Some(p.status_failed)),
                        _ => ("minus", None),
                    };
                    let id = thread.id.clone();
                    let pr = PaneRow::new(
                        SharedString::from(format!("hl-sub-{}", s.id)),
                        side::subagent_title(s),
                    )
                    .icon(symbol)
                    .tinted(color)
                    .trailing(Some(side::subagent_duration(s, now)))
                    // What it's doing or said is on hover, not under the title.
                    .tip(format!(
                        "{}. Click to read its transcript.\n{}",
                        side::subagent_status_text(s),
                        clip_tip(&side::subagent_detail(s))
                    ))
                    .on_click({
                        let sub_id = s.id.clone();
                        move |this, window, cx| {
                            let (id, sub_id) = (id.clone(), sub_id.clone());
                            if let Some(app) = this.app.upgrade() {
                                app.update(cx, |t, cx| t.open_subagent(id, sub_id, window, cx));
                            }
                        }
                    });
                    list = list.child(pr.render(p, cx));
                }
                if subagents.len() > core::SUBAGENT_LIMIT {
                    list =
                        list.child(self.show_all_row("subagents", total, thread.id.clone(), p, cx));
                }
            }
        }
        // The threads it handed work to, or is waiting on, with where each is up to.
        if !started.is_empty() {
            let folded = self.is_folded(fold::STARTED_THREADS);
            list = list.child(self.heading(
                Heading {
                    key: fold::STARTED_THREADS.to_owned(),
                    title: "Threads it started".into(),
                    icon: Some(icon("pawprint", 11., p.secondary).into_any_element()),
                    count: Some(started.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                let total = started.len();
                let (shown, _) =
                    HighlightSections::capped(&started, core::SUBAGENT_LIMIT, flags.all_started);
                for row in shown {
                    let color = match row.state {
                        core::StartedState::NeedsYou => Some(p.accent),
                        core::StartedState::Failed => Some(p.status_failed),
                        _ => None,
                    };
                    let (id, title) = (row.thread.id.clone(), row.thread.title.clone());
                    let (open_id, menu_id) = (id.clone(), id.clone());
                    let pr = PaneRow::new(SharedString::from(format!("hl-started-{id}")), title)
                        .icon(core::started_icon(row.state))
                        .tinted(color)
                        .detail(Some(core::started_detail(row, &clock)))
                        .tip("Open this thread")
                        .on_click(move |this, window, cx| {
                            let id = open_id.clone();
                            if let Some(app) = this.app.upgrade() {
                                app.update(cx, |t, cx| t.open(id, window, cx));
                            }
                        })
                        // Open, Open in New Panel or Open in New Tab
                        // (`startedRow`'s menu).
                        .on_menu(move |this, pos, window, cx| {
                            let items = vec![
                                MenuItem::action(
                                    "Open",
                                    "arrow.up.forward",
                                    MenuAction::OpenThread {
                                        id: menu_id.clone(),
                                    },
                                ),
                                MenuItem::action(
                                    "Open in New Panel",
                                    "rectangle.split.2x1",
                                    MenuAction::OpenThreadInPanel {
                                        id: menu_id.clone(),
                                    },
                                ),
                                MenuItem::action(
                                    "Open in New Tab",
                                    "plus.square.on.square",
                                    MenuAction::OpenThreadInTab {
                                        id: menu_id.clone(),
                                    },
                                ),
                            ];
                            this.open_menu(items, pos, window, cx);
                        });
                    list = list.child(pr.render(p, cx));
                }
                if started.len() > core::SUBAGENT_LIMIT {
                    list =
                        list.child(self.show_all_row("started", total, thread.id.clone(), p, cx));
                }
            }
        }
        if !sections.pinned.is_empty() {
            let folded = self.is_folded(fold::PINNED);
            list = list.child(self.heading(
                Heading {
                    key: fold::PINNED.to_owned(),
                    title: "Pinned".into(),
                    icon: Some(icon("pin", 11., p.secondary).into_any_element()),
                    count: Some(sections.pinned.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                let (shown, _) =
                    HighlightSections::capped(&sections.pinned, core::PIN_LIMIT, flags.all_pinned);
                for item in shown {
                    // A pinned file gets its preview too; a pinned link has none.
                    let thumb = self.file_thumb(item, thread, p, window, cx);
                    list =
                        list.child(self.highlight_row_with(item, thread, "pinned", thumb, p, cx));
                }
                if sections.pinned.len() > core::PIN_LIMIT {
                    list = list.child(self.show_all_row(
                        "pinned",
                        sections.pinned.len(),
                        thread.id.clone(),
                        p,
                        cx,
                    ));
                }
            }
        }
        if !sections.files.is_empty() {
            let folded = self.is_folded(fold::FILES);
            list = list.child(self.heading(
                Heading {
                    key: fold::FILES.to_owned(),
                    title: "Files".into(),
                    icon: Some(icon("doc", 11., p.secondary).into_any_element()),
                    count: Some(sections.files.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                for item in &sections.files {
                    let thumb = self.file_thumb(item, thread, p, window, cx);
                    list = list.child(self.highlight_row_with(item, thread, "files", thumb, p, cx));
                }
            }
        }
        if !sections.prs.is_empty() {
            list = list.child(self.pr_section(&sections.prs, thread, flags.show_landed, p, cx));
        }
        if !sections.links.is_empty() {
            let folded = self.is_folded(fold::LINKS);
            list = list.child(self.heading(
                Heading {
                    key: fold::LINKS.to_owned(),
                    title: "Links".into(),
                    icon: Some(icon("link", 11., p.secondary).into_any_element()),
                    count: Some(sections.links.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                let (shown, _) =
                    HighlightSections::capped(&sections.links, core::LINK_LIMIT, flags.all_links);
                for item in shown {
                    list = list.child(self.highlight_row(item, thread, "links", p, cx));
                }
                if sections.links.len() > core::LINK_LIMIT {
                    list = list.child(self.show_all_row(
                        "links",
                        sections.links.len(),
                        thread.id.clone(),
                        p,
                        cx,
                    ));
                }
            }
        }
        // GitHub Actions runs its pushes, dispatches and re-runs set off,
        // between Links and Changes.
        if !sections.runs.is_empty() {
            let folded = self.is_folded(fold::RUNS);
            list = list.child(self.heading(
                Heading {
                    key: fold::RUNS.to_owned(),
                    title: "Runs".into(),
                    icon: Some(icon("play.circle", 11., p.secondary).into_any_element()),
                    count: Some(sections.runs.len()),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                let (shown, _) =
                    HighlightSections::capped(&sections.runs, core::RUN_LIMIT, flags.all_runs);
                for run in shown {
                    list = list.child(self.run_row(run, p, cx));
                }
                if sections.runs.len() > core::RUN_LIMIT {
                    list = list.child(self.show_all_row(
                        "runs",
                        sections.runs.len(),
                        thread.id.clone(),
                        p,
                        cx,
                    ));
                }
            }
        }
        if !sections.commits.is_empty() || !sections.edited.is_empty() {
            let folded = self.is_folded(fold::CHANGES);
            let count = sections.commits.len() + sections.edited.len();
            list = list.child(self.heading(
                Heading {
                    key: fold::CHANGES.to_owned(),
                    title: "Changes".into(),
                    icon: Some(icon("arrow.triangle.branch", 11., p.secondary).into_any_element()),
                    count: Some(count),
                    folded,
                    foldable: true,
                    accessory: None,
                },
                p,
                cx,
            ));
            if !folded {
                let (shown, _) = HighlightSections::capped(
                    &sections.commits,
                    core::COMMIT_LIMIT,
                    flags.all_commits,
                );
                for item in shown {
                    list = list.child(self.highlight_row(item, thread, "changes", p, cx));
                }
                if sections.commits.len() > core::COMMIT_LIMIT {
                    list = list.child(self.show_all_row(
                        "commits",
                        sections.commits.len(),
                        thread.id.clone(),
                        p,
                        cx,
                    ));
                }
                if !sections.edited.is_empty() {
                    list = list.child(self.edited_rows(
                        &sections.edited,
                        flags.edited_open,
                        thread,
                        p,
                        cx,
                    ));
                }
            }
        }
        let _ = window;
        let list = div()
            .id("highlights-scroll")
            .overflow_y_scroll()
            .restrict_scroll_to_axis()
            .child(list);
        with_scroll_bar(list, &self.scroll, "highlights-scroll-bar")
            .size_full()
            .into_any_element()
    }

    pub(crate) fn schedule_rows(&self, thread: &ThreadSummary, cx: &App) -> Vec<core::ScheduleRow> {
        // Read in place: a copy of every thread, made each time the pane
        // drew, was most of the pane's time in a frame (Mike has 1,400).
        let app = self.app.upgrade();
        let threads = app.as_ref().map(|a| &a.read(cx).threads);
        core::schedule_rows(thread, &self.schedules, now_ms(), |s| {
            match s.thread_id.as_deref() {
                Some(id) => threads.and_then(|t| t.get(id)).map_or_else(
                    || "A thread that's gone".to_owned(),
                    |t| {
                        if t.title.is_empty() {
                            "Untitled".to_owned()
                        } else {
                            t.title.clone()
                        }
                    },
                ),
                None => format!(
                    "New thread in {}",
                    threadbear_core::inbox::folder_name(s.cwd.as_deref().unwrap_or(""))
                ),
            }
        })
    }

    fn show_all_row(
        &mut self,
        which: &'static str,
        count: usize,
        thread_id: String,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id: SharedString = format!("hl-showall-{which}").into();
        let open = self.flags.get(&thread_id).is_some_and(|f| f.is_all(which));
        PaneRow::new(id, HighlightSections::show_all_label(count, open))
            .icon(if open { "chevron.up" } else { "ellipsis" })
            .quiet()
            .tip(if open {
                "Show only the newest again"
            } else {
                "Show every one"
            })
            .on_click(move |this, _window, cx| {
                let all = this.flags.entry(thread_id.clone()).or_default().all(which);
                *all = !*all;
                cx.notify();
            })
            .render(p, cx)
            .into_any_element()
    }

    fn edited_rows(
        &mut self,
        paths: &[String],
        open: bool,
        thread: &ThreadSummary,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut list = v_flex();
        let thread_id = thread.id.clone();
        list = list.child(
            PaneRow::new("hl-edited", core::text::edited_count(paths.len()))
                .icon(if open {
                    "chevron.down"
                } else {
                    "chevron.right"
                })
                .quiet()
                .on_click(move |this, _window, cx| {
                    let flags = this.flags.entry(thread_id.clone()).or_default();
                    flags.edited_open = !flags.edited_open;
                    cx.notify();
                })
                .render(p, cx),
        );
        if open {
            for path in paths {
                let (open_path, menu_path, title) = (
                    path.clone(),
                    path.clone(),
                    core::last_component(path).to_owned(),
                );
                let (menu_title, thread2, menu_thread) =
                    (title.clone(), thread.clone(), thread.clone());
                list = list.child(
                    PaneRow::new(SharedString::from(format!("hl-edited-{path}")), title)
                        .icon(core::file_symbol(path))
                        .indent()
                        // Its folder is on hover, not under the name.
                        .tip(format!(
                            "{}\nOpen in its app",
                            core::text::folder(path, Some(&thread.cwd), &crate::files::home_dir())
                        ))
                        .drag((!thread.is_remote()).then(|| path.clone()))
                        .on_click(move |this, _window, cx| {
                            // Code to read in an editor, not to review. Another Mac's
                            // copy is fetched and opened by files.rs.
                            if thread2.is_remote() {
                                this.preview_path(&open_path.clone(), None, &thread2, cx);
                            } else {
                                this.open_externally(&open_path.clone(), cx);
                            }
                        })
                        .on_menu(move |this, pos, window, cx| {
                            this.open_file_row_menu(
                                &menu_path.clone(),
                                &menu_title.clone(),
                                &menu_thread,
                                pos,
                                window,
                                cx,
                            )
                        })
                        .render(p, cx),
                );
            }
        }
        list.into_any_element()
    }

    // MARK: the section's top bar

    pub(crate) fn section_title(&self, thread: &ThreadSummary, section: &str) -> String {
        match section {
            HIGHLIGHTS => "Highlights".to_owned(),
            PATCHES => "Patches".to_owned(),
            FILES => "Files".to_owned(),
            BROWSER => "Browser".to_owned(),
            id => thread
                .panels()
                .into_iter()
                .find(|p| p.id == id)
                .map_or_else(|| id.to_owned(), |p| p.title),
        }
    }

    /// The header above the pane's content: a preview's Back and buttons, else
    /// the section's name, with the section icons along the right.
    fn render_header(
        &mut self,
        thread: &ThreadSummary,
        section: &str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let p = palette(cx);
        let preview = self
            .previews
            .get(&thread.id)
            .filter(|pv| pv.from == section)
            .cloned();
        let mut row = h_flex()
            .flex_none()
            .h(px(HEADER_HEIGHT))
            .w_full()
            .pl(px(14.))
            .pr(px(6.))
            .items_center()
            .gap(px(6.))
            .border_b_1()
            .border_color(p.hairline);
        if let Some(preview) = &preview {
            // A folder's Back is on its path bar.
            if !matches!(preview.target, Target::Folder(_)) {
                let thread_id = thread.id.clone();
                let back_to = preview.back.last().map_or_else(
                    || self.section_title(thread, &preview.from),
                    |b| b.title.clone(),
                );
                row = row.child(self.header_button(
                    "hl-back",
                    "chevron.left",
                    format!("Back to {back_to}"),
                    p,
                    cx,
                    move |this, cx| this.preview_back(&thread_id.clone(), cx),
                ));
            }
            row = row.child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(style::size::LABEL))
                    .font_semibold()
                    .child(preview.title.clone()),
            );
            row = row.child(self.preview_buttons(preview, thread, p, cx));
        } else {
            row = row.child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(style::size::LABEL))
                    .font_semibold()
                    .child(self.section_title(thread, section)),
            );
        }
        // Sections are switched from the window's right rail (rails.rs).
        row
    }

    pub(crate) fn header_button(
        &self,
        id: &'static str,
        symbol: &str,
        tip: String,
        p: Palette,
        cx: &mut Context<Self>,
        action: impl Fn(&mut SidePane, &mut Context<SidePane>) + 'static,
    ) -> impl IntoElement {
        let hover = p.hover;
        tipped(
            div()
                .id(id)
                .size(px(26.))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .hover(move |s| s.bg(hover))
                .cursor_pointer()
                .child(icon(symbol, 13., p.secondary)),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| action(this, cx)))
    }
}

impl Render for SidePane {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // Drawn whole only where something hasn't a section of its own; the
        // dock draws each section through its own view (side_sections.rs).
        let section = self
            .thread(cx)
            .map_or_else(|| HIGHLIGHTS.to_owned(), |t| self.section_for(&t));
        self.render_section(&section, window, cx)
    }
}

impl SidePane {
    /// Whether the dock has this panel on show, in the window or one of its own.
    pub(crate) fn dock_showing(&self, panel: &str, cx: &App) -> bool {
        self.app
            .upgrade()
            .is_some_and(|app| app.read(cx).dock.read(cx).is_showing(panel))
    }

    /// The section that draws what's over the whole pane (a menu, the ⓘ
    /// popover, the picture viewer) and holds the keys: the chosen one where
    /// it's on show, else the first of the thread's that is. Two sections side
    /// by side would otherwise each draw the same menu.
    fn overlay_section(&self, thread: &ThreadSummary, cx: &App) -> String {
        let chosen = self.section_for(thread);
        if self.dock_showing(&chosen, cx) {
            return chosen;
        }
        Self::section_ids(thread)
            .into_iter()
            .find(|id| self.dock_showing(id, cx))
            .unwrap_or(chosen)
    }

    /// A press anywhere in a section makes it the chosen one, so what's opened
    /// from it (a file from Files, a link from Highlights) opens over it and
    /// Back comes back to it. Nothing else changes: a preview over the section
    /// beside it stays, as only one opening a new one replaces it.
    pub(crate) fn section_pressed(
        &mut self,
        thread_id: &str,
        section: &str,
        cx: &mut Context<Self>,
    ) {
        if self.chosen.get(thread_id).map(String::as_str) != Some(section) {
            self.chosen.insert(thread_id.to_owned(), section.to_owned());
            self.remember_section(thread_id);
            if let Some(width) = self.widths.get(section) {
                self.width = *width;
            }
            cx.notify();
        }
    }

    /// One section of the pane, as the dock places it: its own content, or
    /// the preview or explanation opened over it (`DockPane`). Each section
    /// draws on its own, so Highlights beside Files shows both.
    pub(crate) fn render_section(
        &mut self,
        section: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let bg = cx.theme().background;
        if let Some(width) = self.widths.get(section) {
            self.width = *width;
        }
        // The folder showing is the one kept up to date (folders.rs).
        self.keep_folder_current(cx);
        let Some(thread) = self.thread(cx) else {
            self.drawn.insert(section.to_owned(), "none".into());
            // Its menu was the thread's, gone with it (⌘N): kept, it would
            // come back over the thread later as if just opened.
            self.menu = None;
            let note = match section {
                HIGHLIGHTS => "Pick a thread to see its Highlights.",
                FILES => "Pick a thread to see its Files.",
                PATCHES => "Pick a thread to see its Patches.",
                BROWSER => "Pick a thread to see its Browser.",
                _ => "Pick a thread to see this panel.",
            };
            return v_flex()
                .size_full()
                .bg(bg)
                .child(crate::files::pane_note(note, p))
                .into_any_element();
        };
        // A section the thread no longer has (a panel its patch took away).
        let section = if Self::section_ids(&thread).iter().any(|id| id == section) {
            section.to_owned()
        } else {
            self.section_for(&thread)
        };
        // Only a preview has a header of its own here, for its Back and its
        // buttons. Otherwise the dock's bar above already names the section,
        // and the Swift pane has nothing between the two (PaneHeader is gone
        // from its panes); a second "Highlights" under the first looked off.
        let preview = self
            .previews
            .get(&thread.id)
            .filter(|pv| pv.from == section)
            .cloned();
        // Words explained show over the section they were explained over,
        // as a preview does (explain_pane.rs).
        let explaining = self.explaining_over(&thread.id) == Some(section.as_str());
        let header = if explaining {
            Some(self.render_explain_header(&thread, &section, cx))
        } else {
            preview
                .as_ref()
                .map(|_| self.render_header(&thread, &section, cx).into_any_element())
        };
        let (body, drew) = if explaining {
            (
                self.render_explain(&thread, window, cx),
                "explanation".to_owned(),
            )
        } else if let Some(preview) = preview {
            let drew = format!("preview {}", preview.title);
            (self.render_preview(&thread, &preview, window, cx), drew)
        } else {
            match section.as_str() {
                HIGHLIGHTS => (
                    self.render_highlights(&thread, window, cx),
                    "highlights".to_owned(),
                ),
                PATCHES => (self.render_patches(&thread, cx), "patches".to_owned()),
                FILES => (
                    self.render_files_panel(&thread, window, cx),
                    "files".to_owned(),
                ),
                BROWSER => (
                    self.render_browser_panel(&thread, window, cx),
                    "browser".to_owned(),
                ),
                id => (
                    self.render_panel(&thread, id, window, cx),
                    format!("panel {id}"),
                ),
            }
        };
        self.drawn.insert(section.clone(), drew);
        // What's over the whole pane is drawn once, by one section.
        let hosts = self.overlay_section(&thread, cx) == section;
        let menu = if hosts {
            self.menu
                .as_ref()
                .filter(|m| m.owner.is_none())
                .map(|m| (m.position, m.view.clone()))
        } else {
            None
        };
        let popover = if hosts {
            self.why_popover(&thread, p, window, cx)
        } else {
            None
        };
        // The section's width as drawn, for the folder list's columns (the
        // column hides under a width, FolderPaneView's layout).
        let measure = {
            let entity = cx.entity().downgrade();
            let key = section.clone();
            canvas(
                move |bounds, _, cx| {
                    let width = f32::from(bounds.size.width);
                    entity
                        .update(cx, |this, cx| {
                            let last = this.widths.insert(key.clone(), width);
                            if last.is_none_or(|w| (w - width).abs() >= 1.) {
                                this.width = width;
                                cx.notify();
                            }
                        })
                        .ok();
                },
                |_, _, _, _| {},
            )
            .absolute()
            .size_full()
        };
        let (thread_id, pressed) = (thread.id.clone(), section.clone());
        v_flex()
            .when(hosts, |s| s.track_focus(&self.focus))
            .relative()
            .size_full()
            .bg(bg)
            .text_color(p.fg)
            .capture_any_mouse_down(cx.listener(move |this, _: &MouseDownEvent, _, cx| {
                this.section_pressed(&thread_id, &pressed, cx)
            }))
            .child(measure)
            .children(header)
            .child(div().flex_1().min_h_0().child(body))
            .when_some(menu, |s, (position, view)| {
                s.child(
                    deferred(
                        anchored()
                            .position(position)
                            .snap_to_window_with_margin(px(8.))
                            .child(div().occlude().child(view)),
                    )
                    .with_priority(1),
                )
            })
            .when_some(popover, |s, card| s.child(card))
            .into_any_element()
    }
}

// ---------------------------------------------------------------- the dump (Swift's `panels.pane`)

impl SidePane {
    /// The showing file or folder panel in the dock, if any.
    pub(crate) fn active_preview_panel(&self, cx: &App) -> Option<String> {
        let app = self.app.upgrade()?;
        let dock = app.read(cx).dock.read(cx);
        dock.layout()
            .panels()
            .into_iter()
            .find(|p| core::is_preview_panel(p) && dock.is_showing(p))
    }

    /// The `panels` part of the dump, in AppDump's shape.
    #[cfg(feature = "automation")]
    pub(crate) fn dump(&self, cx: &App) -> Value {
        let Some(thread) = self.thread(cx) else {
            return Value::Null;
        };
        let section = self.section_for(&thread);
        let mut items = vec![
            json!({ "id": HIGHLIGHTS, "title": "Highlights", "kind": "highlights", "active": section == HIGHLIGHTS }),
        ];
        for panel in thread.panels() {
            items.push(json!({ "id": panel.id, "title": panel.title, "kind": panel.kind, "url": panel.url, "note": panel.note, "active": section == panel.id }));
        }
        if crate::agent_browser::model(cx).is_some_and(|b| b.read(cx).available()) {
            items.push(json!({ "id": BROWSER, "title": "Browser", "kind": "browser", "active": section == BROWSER }));
        }
        items.push(
            json!({ "id": FILES, "title": "Files", "kind": "files", "active": section == FILES }),
        );
        if thread.patches.as_ref().is_some_and(|p| !p.is_empty()) {
            let summary = thread
                .patches()
                .iter()
                .map(|p| {
                    if p.error.is_some() {
                        format!("{} (error)", p.id)
                    } else {
                        p.id.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            items.push(json!({ "id": PATCHES, "title": "Patches", "kind": "patches", "note": summary, "active": section == PATCHES }));
        }
        let active_panel = self.active_preview_panel(cx);
        let preview = self
            .explain_line(&thread.id)
            .or_else(|| {
                active_panel
                    .as_deref()
                    .and_then(|p| self.preview_panel_line(p))
            })
            .or_else(|| {
                self.previews
                    .get(&thread.id)
                    .map(|pv| self.preview_line(pv))
            });
        // Each section on show and what it drew: two side by side each draw
        // their own (GPUI's own; the Swift dump has the one pane).
        let drawn: Vec<Value> = Self::section_ids(&thread)
            .into_iter()
            .filter(|id| self.dock_showing(id, cx))
            .map(
                |id| json!({ "id": id, "draws": self.drawn.get(&id).cloned().unwrap_or_default() }),
            )
            .collect();
        let mut out = json!({ "shown": true, "width": PANE_WIDTH as i64, "items": items, "preview": preview, "highlights": self.highlights_line(&thread.id), "fetchingHighlights": self.fetching.contains(&thread.id), "pane": self.pane_dump(&thread, &section, active_panel.as_deref(), cx), "drawn": drawn });
        // The Browser pane's pages while it's on show, wherever it is, as
        // sections now draw side by side whichever one was last chosen.
        if self.dock_showing(BROWSER, cx) {
            let mut browser = serde_json::Map::new();
            self.fill_browser_dump(&mut browser, &thread, cx);
            out["browser"] = Value::Object(browser);
        }
        out
    }

    /// `highlightsLine`.
    #[cfg(feature = "automation")]
    fn highlights_line(&self, id: &str) -> String {
        if self.highlights_unsupported {
            return "not kept by this runner".into();
        }
        let Some(fetched) = self.highlights.get(id) else {
            return "not fetched".into();
        };
        let s = HighlightSections::build(fetched);
        if s.is_empty() {
            return "empty".into();
        }
        let mut parts: Vec<String> = vec![];
        if s.brief.is_some() {
            parts.push("a brief".into());
        }
        for (name, n) in [
            ("pinned", s.pinned.len()),
            ("files", s.files.len()),
            ("links", s.links.len()),
            ("prs", s.prs.len()),
            ("runs", s.runs.len()),
            ("commits", s.commits.len()),
            ("edited", s.edited.len()),
        ] {
            if n > 0 {
                parts.push(format!("{n} {name}"));
            }
        }
        if !self.collapsed.is_empty() {
            let mut folded: Vec<&String> = self.collapsed.iter().collect();
            folded.sort();
            parts.push(format!(
                "folded: {}",
                folded
                    .iter()
                    .map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            ));
        }
        parts.join(", ")
    }

    #[cfg(feature = "automation")]
    fn pane_dump(
        &self,
        thread: &ThreadSummary,
        section: &str,
        active_panel: Option<&str>,
        cx: &App,
    ) -> Value {
        let mut pane = serde_json::Map::new();
        pane.insert("section".into(), json!(section));
        if let Some(folder) = self.folder_summary(thread, cx) {
            pane.insert("folder".into(), json!(folder));
        }
        // An explanation, as the Swift dump has it.
        if self.explaining(&thread.id) {
            pane.insert("previewKind".into(), json!("note"));
            return Value::Object(pane);
        }
        if let Some(panel) = active_panel {
            self.fill_preview_panel_dump(&mut pane, panel, cx);
            return Value::Object(pane);
        }
        if let Some(preview) = self
            .previews
            .get(&thread.id)
            .filter(|pv| pv.from == section)
        {
            self.fill_preview_dump(&mut pane, preview, cx);
            return Value::Object(pane);
        }
        match section {
            HIGHLIGHTS => self.fill_highlights_dump(&mut pane, thread, cx),
            PATCHES => self.fill_patches_dump(&mut pane, thread),
            FILES => {}
            BROWSER => self.fill_browser_dump(&mut pane, thread, cx),
            id => {
                self.fill_panel_dump(&mut pane, thread, id);
                // A page panel's page, drawn by web_panels.rs.
                crate::web_panels::fill_pane_dump(&mut pane, thread, id, cx);
            }
        }
        Value::Object(pane)
    }

    #[cfg(feature = "automation")]
    fn fill_highlights_dump(
        &self,
        pane: &mut serde_json::Map<String, Value>,
        thread: &ThreadSummary,
        cx: &App,
    ) {
        if self.highlights_unsupported {
            pane.insert(
                "empty".into(),
                json!("This runner doesn't keep highlights yet."),
            );
            return;
        }
        let Some(fetched) = self.highlights.get(&thread.id) else {
            return;
        };
        let sections = HighlightSections::build(fetched).split_prs();
        let projects = core::project_rows(thread, |id| self.projects.get(id).cloned());
        let scheduled = self.schedule_rows(thread, cx);
        let (clock, now) = (side::local_now(), now_ms());
        let app = self.app.upgrade();
        let started = match &app {
            Some(app) => {
                core::started_rows(thread, app.read(cx).threads.values().map(|t| &**t), now)
            }
            None => vec![],
        };
        let subagents = core::subagents_for_highlights(thread);
        let tools: HashSet<String> = thread
            .patches()
            .into_iter()
            .filter(|p| !p.matched.clone().unwrap_or_default().is_empty())
            .map(|p| p.id)
            .collect();
        let tool_panels: Vec<Panel> = thread
            .panels()
            .into_iter()
            .filter(|panel| tools.contains(&panel.patch))
            .collect();
        if sections.is_empty()
            && projects.is_empty()
            && tool_panels.is_empty()
            && scheduled.is_empty()
            && subagents.is_empty()
            && started.is_empty()
        {
            pane.insert("empty".into(), json!("Nothing here yet. Files, links and commits from this thread show up here as it works."));
            return;
        }
        let flags = self.flags.get(&thread.id).copied().unwrap_or_default();
        let mut out: Vec<Value> = vec![];
        let add = |key: &str, title: &str, count: usize, rows: Vec<Value>, out: &mut Vec<Value>| {
            let folded = self.collapsed.contains(key);
            out.push(json!({ "key": key, "title": title, "count": count, "folded": folded, "rows": if folded { vec![] } else { rows } }));
        };
        if !tool_panels.is_empty() {
            pane.insert(
                "cards".into(),
                json!(tool_panels
                    .iter()
                    .map(|p| match p.summary.as_ref().or(p.note.as_ref()) {
                        Some(s) => format!("{}: {s}", p.title),
                        None => p.title.clone(),
                    })
                    .collect::<Vec<_>>()),
            );
        }
        if let Some(brief) = &sections.brief {
            pane.insert("brief".into(), json!(HighlightSections::points(brief)));
        }
        for (index, row) in projects.iter().enumerate() {
            out.push(self.project_brief_dump(row, index == 0, thread, &clock, cx));
        }
        if !scheduled.is_empty() {
            let rows = scheduled.iter().map(|r| json!({ "title": r.title, "trailing": r.when, "detail": r.detail, "symbol": if r.paused { "pause.circle" } else { "clock" } })).collect();
            add(
                fold::SCHEDULED,
                "Scheduled",
                scheduled.len(),
                rows,
                &mut out,
            );
        }
        if !subagents.is_empty() {
            let (shown, _) =
                HighlightSections::capped(&subagents, core::SUBAGENT_LIMIT, flags.all_subagents);
            let mut rows: Vec<Value> = shown
                .iter()
                .map(|s| {
                    let symbol = match s.status.as_str() {
                        "running" => "circle.dashed",
                        "completed" => "checkmark",
                        "failed" => "xmark",
                        _ => "minus",
                    };
                    json!({ "title": side::subagent_title(s), "trailing": side::subagent_duration(s, now), "detail": side::subagent_detail(s), "symbol": symbol })
                })
                .collect();
            if subagents.len() > core::SUBAGENT_LIMIT {
                rows.push(json!({ "title": HighlightSections::show_all_label(subagents.len(), flags.all_subagents), "symbol": "ellipsis" }));
            }
            add(
                fold::SUBAGENTS,
                "Sub-agents",
                subagents.len(),
                rows,
                &mut out,
            );
        }
        if !started.is_empty() {
            let (shown, _) =
                HighlightSections::capped(&started, core::SUBAGENT_LIMIT, flags.all_started);
            let mut rows: Vec<Value> = shown.iter().map(|r| json!({ "title": r.thread.title, "detail": core::started_detail(r, &clock), "symbol": core::started_icon(r.state) })).collect();
            if started.len() > core::SUBAGENT_LIMIT {
                rows.push(
                    json!({ "title": HighlightSections::show_all_label(started.len(), flags.all_started), "symbol": "ellipsis" }),
                );
            }
            add(
                fold::STARTED_THREADS,
                "Threads it started",
                started.len(),
                rows,
                &mut out,
            );
        }
        let item_row = |h: &Highlight| -> Value {
            let is_commit = h.is_commit();
            let detail = if let Some(path) = &h.path {
                Some(core::text::folder(
                    path,
                    Some(&thread.cwd),
                    &crate::files::home_dir(),
                ))
            } else if is_commit {
                Some(core::text::commit_line(h))
            } else {
                h.url
                    .as_deref()
                    .map(core::text::address)
                    .filter(|a| *a != h.title)
            };
            let how = if h.is_pinned() || is_commit {
                None
            } else {
                Some(h.how.word()).filter(|w| !w.is_empty())
            };
            json!({ "title": h.title, "lead": if is_commit { h.sha.clone() } else { None }, "trailing": how, "note": h.note, "detail": detail, "symbol": core::highlight_symbol(h) })
        };
        if !sections.pinned.is_empty() {
            let (shown, _) =
                HighlightSections::capped(&sections.pinned, core::PIN_LIMIT, flags.all_pinned);
            let mut rows: Vec<Value> = shown.iter().map(&item_row).collect();
            if sections.pinned.len() > core::PIN_LIMIT {
                rows.push(json!({ "title": HighlightSections::show_all_label(sections.pinned.len(), flags.all_pinned), "symbol": "ellipsis" }));
            }
            add(
                fold::PINNED,
                "Pinned",
                sections.pinned.len(),
                rows,
                &mut out,
            );
        }
        if !sections.files.is_empty() {
            add(
                fold::FILES,
                "Files",
                sections.files.len(),
                sections.files.iter().map(&item_row).collect(),
                &mut out,
            );
        }
        if !sections.prs.is_empty() {
            // As pr_section draws them, from the statuses heard so far.
            let status_of = |h: &Highlight| h.url.as_deref().and_then(|u| self.pr_status_heard(u));
            let (landed, open): (Vec<&Highlight>, Vec<&Highlight>) = sections
                .prs
                .iter()
                .partition(|h| status_of(h).is_some_and(|s| s.landed()));
            let mut rows: Vec<Value> = open
                .iter()
                .chain(if flags.show_landed {
                    landed.iter()
                } else {
                    [].iter()
                })
                .map(|h| {
                    let st = status_of(h);
                    let title = st
                        .as_ref()
                        .map(|s| s.title.clone())
                        .filter(|t| !t.is_empty())
                        .unwrap_or_else(|| h.title.clone());
                    json!({ "title": title, "lead": h.url.as_deref().and_then(threadbear_core::pull_requests::short_ref), "trailing": st.as_ref().and_then(|s| s.ago(now)), "detail": st.as_ref().map(|s| s.line()), "tone": st.as_ref().map(|s| format!("{:?}", s.tone()).to_lowercase()), "watched": h.watched, "symbol": "arrow.triangle.pull" })
                })
                .collect();
            if !landed.is_empty() {
                rows.push(json!({ "title": if flags.show_landed { "Hide merged and closed".to_owned() } else { format!("Show {} merged or closed", landed.len()) }, "symbol": "ellipsis" }));
            }
            add(fold::PRS, "Pull requests", open.len(), rows, &mut out);
        }
        if !sections.links.is_empty() {
            let (shown, _) =
                HighlightSections::capped(&sections.links, core::LINK_LIMIT, flags.all_links);
            let mut rows: Vec<Value> = shown.iter().map(&item_row).collect();
            if sections.links.len() > core::LINK_LIMIT {
                rows.push(json!({ "title": HighlightSections::show_all_label(sections.links.len(), flags.all_links), "symbol": "ellipsis" }));
            }
            add(fold::LINKS, "Links", sections.links.len(), rows, &mut out);
        }
        if !sections.runs.is_empty() {
            let (shown, _) =
                HighlightSections::capped(&sections.runs, core::RUN_LIMIT, flags.all_runs);
            let now = now_ms();
            let mut rows: Vec<Value> = shown
                .iter()
                .map(|r| json!({ "title": r.workflow, "trailing": Some(r.word()).filter(|w| !w.is_empty()), "detail": Some(r.detail(now)).filter(|d| !d.is_empty()), "symbol": r.symbol() }))
                .collect();
            if sections.runs.len() > core::RUN_LIMIT {
                rows.push(json!({ "title": HighlightSections::show_all_label(sections.runs.len(), flags.all_runs), "symbol": "ellipsis" }));
            }
            add(fold::RUNS, "Runs", sections.runs.len(), rows, &mut out);
        }
        if !sections.commits.is_empty() || !sections.edited.is_empty() {
            let (shown, _) =
                HighlightSections::capped(&sections.commits, core::COMMIT_LIMIT, flags.all_commits);
            let mut rows: Vec<Value> = shown.iter().map(&item_row).collect();
            if sections.commits.len() > core::COMMIT_LIMIT {
                rows.push(json!({ "title": HighlightSections::show_all_label(sections.commits.len(), flags.all_commits), "symbol": "ellipsis" }));
            }
            if !sections.edited.is_empty() {
                rows.push(json!({ "title": core::text::edited_count(sections.edited.len()), "symbol": if flags.edited_open { "chevron.down" } else { "chevron.right" } }));
                if flags.edited_open {
                    for path in &sections.edited {
                        rows.push(json!({ "title": core::last_component(path), "detail": core::text::folder(path, Some(&thread.cwd), &crate::files::home_dir()), "symbol": core::file_symbol(path) }));
                    }
                }
            }
            add(
                fold::CHANGES,
                "Changes",
                sections.commits.len() + sections.edited.len(),
                rows,
                &mut out,
            );
        }
        pane.insert("sections".into(), Value::Array(out));
    }
}

/// Scripted commands for the pane, the same names and shapes as the Swift
/// app's (app/README.md): `panel`, `highlight`, `preview`, `folder`,
/// `trust`, `action`, `project-why`, and `collapse`/`expand` with
/// `highlightSection`. `switch` (`row`, a list row's title) is GPUI's own:
/// it presses that row's switch in the list panel showing.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    let side = app.read(cx).side.clone();
    let text = |key: &str| cmd[key].as_str().map(str::to_owned);
    let thread = side.read(cx).thread(cx).ok_or("no thread selected")?;
    match cmd["cmd"].as_str().unwrap_or("") {
        "expand" | "collapse" => {
            let key = text("highlightSection").ok_or("highlightSection needed")?;
            side.update(cx, |pane, cx| {
                let remove = cmd["cmd"] == "expand";
                if remove {
                    pane.collapsed.remove(&key);
                    if key.starts_with("project:") {
                        pane.project_briefs.expanded_secondary.insert(key.clone());
                    }
                } else {
                    pane.collapsed.insert(key.clone());
                    pane.project_briefs.expanded_secondary.remove(&key);
                }
                crate::highlights_store::save_collapsed(&pane.collapsed);
                cx.notify();
            });
            Ok(json!("ok"))
        }
        "panel" => {
            if let Some(id) = text("id") {
                let ids = SidePane::section_ids(&thread);
                if !ids.contains(&id) {
                    return Err(format!("no panel {id}; this thread has {}", ids.join(", ")));
                }
                side.update(cx, |pane, cx| {
                    pane.choose_section(&thread.id.clone(), &id, cx)
                });
            }
            let section = side.read(cx).section_for(&thread);
            Ok(json!(format!("ok showing {section}")))
        }
        "project-why" => {
            let id = cmd["id"].as_str();
            let answer = crate::highlights_project::project_why_command(&side, &thread, id, cx)?;
            Ok(json!(answer))
        }
        "highlight" => highlight_command(&side, &thread, cmd, window, cx),
        "preview" => crate::files::preview_command(app, &side, &thread, cmd, window, cx),
        "folder" => crate::folders::folder_command(&side, &thread, cmd, window, cx),
        "trust" => crate::patches::trust_command(&side, &thread, cmd, cx),
        "action" => crate::patches::action_command(&side, &thread, cmd, cx),
        "switch" => crate::patches::switch_command(&side, &thread, cmd, cx),
        other => Err(format!("unknown pane command {other:?}")),
    }
}

#[cfg(feature = "automation")]
fn highlight_command(
    side: &Entity<SidePane>,
    thread: &ThreadSummary,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    if let Some(open) = cmd["edited"].as_bool() {
        side.update(cx, |pane, cx| {
            pane.flags.entry(thread.id.clone()).or_default().edited_open = open;
            cx.notify();
        });
        return Ok(json!("ok"));
    }
    if let Some(which) = cmd["showAll"].as_str() {
        side.update(cx, |pane, cx| {
            // `"open": false` folds it back, as "Show fewer" does.
            let open = cmd["open"].as_bool().unwrap_or(true);
            *pane.flags.entry(thread.id.clone()).or_default().all(which) = open;
            cx.notify();
        });
        return Ok(json!("ok"));
    }
    // A Scheduled row, by its title: "schedule" clicks it (the editor opens
    // on it), "scheduleMenu" lists its right-click menu.
    if let Some(title) = cmd["schedule"]
        .as_str()
        .or_else(|| cmd["scheduleMenu"].as_str())
    {
        let row = side
            .read(cx)
            .schedule_rows(thread, cx)
            .into_iter()
            .find(|r| r.title == title)
            .ok_or_else(|| format!("no Scheduled row {title}"))?;
        if cmd["scheduleMenu"].is_string() {
            return Ok(json!(format!(
                "ok {}",
                SidePane::schedule_menu(&row.id)
                    .iter()
                    .map(|i| i.title.clone())
                    .collect::<Vec<_>>()
                    .join(" | ")
            )));
        }
        side.update(cx, |pane, cx| pane.edit_schedule(&row.id, window, cx));
        return Ok(json!("ok"));
    }
    let pane = side.read(cx);
    let fetched = pane
        .highlights
        .get(&thread.id)
        .ok_or("highlights not fetched")?
        .clone();
    let sections = HighlightSections::build(&fetched).split_prs();
    let find = |title: &str| {
        sections
            .pinned
            .iter()
            .chain(&sections.files)
            .chain(&sections.prs)
            .chain(&sections.links)
            .chain(&sections.commits)
            .find(|h| h.title == title)
            .cloned()
    };
    if let Some(title) = cmd["open"].as_str() {
        let item = find(title).ok_or_else(|| format!("no row {title}"))?;
        if item.kind == HighlightKind::Commit {
            return Err("a commit doesn't open".into());
        }
        // As a click: its press lands in Highlights first (`section_pressed`).
        side.update(cx, |pane, cx| {
            pane.section_pressed(&thread.id, HIGHLIGHTS, cx);
            pane.open_highlight(&item, thread, cx);
        });
        let shown = side
            .read(cx)
            .active_preview_panel(cx)
            .map(|p| format!("showing {}", p))
            .or_else(|| {
                side.read(cx)
                    .previews
                    .get(&thread.id)
                    .map(|p| format!("showing {}", p.title))
            })
            .unwrap_or_else(|| "no preview".to_owned());
        return Ok(json!(format!("ok {shown}")));
    }
    if let Some(title) = cmd["menu"].as_str() {
        let item = find(title).ok_or_else(|| format!("no row {title}"))?;
        let items = SidePane::highlight_menu(&item, thread);
        return Ok(json!(format!(
            "ok {}",
            items
                .iter()
                .map(|i| i.title.clone())
                .collect::<Vec<_>>()
                .join(" | ")
        )));
    }
    if let (Some(chosen), Some(title)) = (cmd["choose"].as_str(), cmd["row"].as_str()) {
        let item = find(title).ok_or_else(|| format!("no row {title}"))?;
        let action = SidePane::highlight_menu(&item, thread)
            .into_iter()
            .find(|i| i.title == chosen)
            .and_then(|i| i.action)
            .ok_or_else(|| format!("no menu item {chosen}"))?;
        side.update(cx, |pane, cx| {
            pane.run_menu_action(action, thread, window, cx)
        });
        let copied = cx
            .read_from_clipboard()
            .and_then(|c| c.text())
            .unwrap_or_default();
        return Ok(json!(format!("ok {copied}")));
    }
    Err("highlight needs tick, edited, showAll, open, menu or choose".into())
}

#[derive(Debug, PartialEq, Eq)]
enum FollowTarget<'a> {
    File(&'a str),
    Settings(crate::settings_window::Tab),
    Pr,
    Web,
    Ignore,
}

fn classify_follow_link(url: &str, prs_in_pane: bool) -> FollowTarget<'_> {
    if let Some(path) = url.strip_prefix("file://") {
        return FollowTarget::File(path);
    }
    if let Some(tab) = crate::deep_links::settings_tab(url) {
        return FollowTarget::Settings(tab);
    }
    if prs_in_pane && crate::pr_view::pr_url(url).is_some() {
        return FollowTarget::Pr;
    }
    if core::is_web_page(url) {
        return FollowTarget::Web;
    }
    FollowTarget::Ignore
}

#[cfg(test)]
mod follow_link_tests {
    use super::{classify_follow_link, FollowTarget};
    use crate::settings_window::Tab;

    #[test]
    fn pinned_settings_link_resolves_to_its_tab() {
        assert_eq!(
            classify_follow_link("threadbear://settings/models", true),
            FollowTarget::Settings(Tab::Models)
        );
        assert_eq!(
            classify_follow_link("threadbear://settings", true),
            FollowTarget::Settings(Tab::General)
        );
        assert_eq!(
            classify_follow_link("threadbear://settings/not-a-tab", true),
            FollowTarget::Ignore
        );
        assert_eq!(
            classify_follow_link("threadbear://pair?url=x", true),
            FollowTarget::Ignore
        );
        assert_eq!(
            classify_follow_link("file:///tmp/readme.md", true),
            FollowTarget::File("/tmp/readme.md")
        );
        assert_eq!(
            classify_follow_link("https://example.com", true),
            FollowTarget::Web
        );
    }
}
