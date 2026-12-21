// The Live pages list's views (the rules: core's live_pages.rs; the runner's
// side: docs/protocol/connection.md, `artifacts.list`). Three places show it,
// all from the one list the runner sends whole each time it changes:
//
// - the Live pages page, one of the activity bar's views: the newest pages
//   first where the threads' list is, and the page picked in the
//   main panel, in the side pane's own HTML viewer (files.rs, `HOSTED_PAGE`),
//   bar and all;
// - a project's panel beside its threads (`shell::LIVE_PAGES`), whose rows
//   open as ordinary file tabs;
// - Open Anything's group (open_anything.rs).
//
// All of it is there while the runner keeps the list (`on`, false only on
// box runners or older runners without `artifacts.list`).
//
// Browsing the list never counts as opening a page: only an open from a
// thread or from Open Anything is told to the runner (`record_page_open`), so
// a page opened once stays a one-off however often it's looked at here.
use crate::app::Threadbear;
use crate::files::{FilePanelView, HOSTED_PAGE};
use crate::home_page::{home_title, mode_header, Art, Pokes};
use crate::icons;
use crate::push_button::PushButton;
use crate::shell::SidebarMode;
use crate::sidebar::{icon, palette, tipped, MenuAction, MenuRow, Palette};
use crate::sidebar::{LEADING, OUTER_INSET, TRAILING};
use crate::style::{self, px};
use crate::tips::Tip as _;
use crate::{call, call_action};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use threadbear_core::highlights as core;
use threadbear_core::live_pages::{self as rules, LivePage, View};
use threadbear_core::local_preview::Site;

/// The panel's rail button, and what a script clicks it by: not the page's
/// own name, which is the activity bar's button.
pub(crate) const PANEL_TIP: &str = "This project's live pages";
const SEARCH_TIP: &str = "Search pages by title";
const FORGET_TIP: &str = "Take this page off the list";

/// What a row's menu does, by the page's id.
#[derive(Clone, Debug)]
pub(crate) enum PageAction {
    OpenBeside(String),
    CopyLink(String),
    Manage {
        id: String,
        url: String,
        change: WebChange,
    },
    Reveal(String),
    Forget(String),
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum WebChange {
    Share,
    MakePrivate,
    Remove,
}

fn saved_page_key(id: &str, url: &str) -> String {
    format!("saved:{id}:{url}")
}

struct SavedPage {
    key: String,
    state: SavedPageState,
}

enum SavedPageState {
    Loading { _task: Task<()> },
    Ready { site: Arc<Site>, has_scripts: bool },
    Failed(String),
}

/// Where a row is drawn: it says what a click does.
#[derive(Clone, Copy, PartialEq)]
enum Place {
    /// The Live pages page's list: a click shows it in the main panel.
    List,
    /// A project's panel: a click opens it as a tab beside the thread.
    Panel,
}

/// What the views hold (`Threadbear::live_pages`).
pub(crate) struct LivePagesState {
    /// The runner keeps the list (`artifacts.list`'s `on`). Off until it
    /// says so, and none of this is drawn.
    pub(crate) on: bool,
    /// Once `artifacts.list` has answered.
    loaded: bool,
    /// Newest first, as the runner sends them.
    pub(crate) pages: Vec<LivePage>,
    pub(crate) pokes: Pokes,
    /// The page in the main panel. None shows the overview.
    pub(crate) picked: Option<String>,
    /// The filter: pages opened only once are left out of the list.
    pub(crate) hide_one_offs: bool,
    search: Option<(Entity<InputState>, Subscription)>,
    /// "forget:<id>" and "manage:<id>" while on their way.
    busy: HashSet<String>,
    list_scroll: ScrollHandle,
    panel_scroll: ScrollHandle,
    /// The main panel's viewer, drawing `HOSTED_PAGE` from the side pane's
    /// file state.
    host: Option<Entity<FilePanelView>>,
    saved: Option<SavedPage>,
    /// Counts `artifacts.list` asks, so an older answer never replaces a
    /// newer one.
    asked: u64,
}

impl LivePagesState {
    pub(crate) fn new(hide_one_offs: bool) -> Self {
        LivePagesState {
            on: false,
            loaded: false,
            pages: Vec::new(),
            pokes: Pokes::new(Art::LivePages),
            picked: None,
            hide_one_offs,
            search: None,
            busy: HashSet::new(),
            list_scroll: ScrollHandle::new(),
            panel_scroll: ScrollHandle::new(),
            host: None,
            saved: None,
            asked: 0,
        }
    }

    fn page(&self, id: &str) -> Option<&LivePage> {
        self.pages.iter().find(|p| p.id == id)
    }
}

impl Threadbear {
    // ------------------------------------------------------------ the list

    /// After hello, on opening the page and when the experiments change: the
    /// list, and whether the runner keeps one. `refresh` has it read the web
    /// copies again.
    pub(crate) fn load_live_pages(&mut self, refresh: bool, cx: &mut Context<Self>) {
        let client = self.client.clone();
        self.live_pages.asked += 1;
        let asked = self.live_pages.asked;
        cx.spawn(async move |this, cx| {
            let answer = call(client, "artifacts.list", json!({ "refresh": refresh })).await;
            this.update(cx, |this, cx| {
                if this.live_pages.asked != asked {
                    return;
                }
                match answer {
                    Ok(v) => this.set_live_pages(v["on"] == true, &v["pages"], cx),
                    // A runner from before the list: there's none.
                    Err(e) if e.code == -32601 => this.set_live_pages(false, &Value::Null, cx),
                    // Not connected, say: what's shown stays until it is.
                    Err(_) => {}
                }
            })
            .ok();
        })
        .detach();
    }

    /// `artifacts.updated`: the whole list again.
    pub(crate) fn live_pages_updated(&mut self, pages: &Value, cx: &mut Context<Self>) {
        if self.live_pages.on {
            // An answer still on its way was read before this.
            self.live_pages.asked += 1;
            self.set_live_pages(true, pages, cx);
        } else {
            // Sent only while the list is kept: learn that from the runner.
            self.load_live_pages(false, cx);
        }
    }

    fn set_live_pages(&mut self, on: bool, pages: &Value, cx: &mut Context<Self>) {
        self.live_pages.on = on;
        self.live_pages.loaded = true;
        self.live_pages.pages = if on {
            LivePage::decode_list(pages)
        } else {
            Vec::new()
        };
        // The list switched off with its page up: back to the Inbox.
        if !on && self.mode == SidebarMode::LivePages {
            self.set_mode(SidebarMode::Inbox, cx);
        }
        cx.notify();
    }

    /// The page, with `pick` in the main panel if one's named. Nothing while
    /// the runner keeps no list.
    pub(crate) fn show_live_pages(&mut self, pick: Option<String>, cx: &mut Context<Self>) {
        if !self.live_pages.on {
            return;
        }
        // Reopening the list explicitly should pick up a new version published
        // at the same address. Ordinary list updates leave open forms alone.
        self.close_saved_page(cx);
        if self.side.read(cx).hosted_page_failed(cx) {
            self.side
                .update(cx, |side, cx| side.show_hosted_page(None, cx));
        }
        self.live_pages.picked = pick;
        self.set_mode(SidebarMode::LivePages, cx);
        // set_mode leaves things be when the view's already up with its page.
        self.shows_home = true;
        self.load_live_pages(true, cx);
        cx.notify();
    }

    /// Whether the Live pages page is what the main panel shows.
    pub(crate) fn live_pages_page_showing(&self) -> bool {
        self.home_page() == Some(SidebarMode::LivePages) && self.projects.open.is_none()
    }

    /// The projects whose pages the panel beside the open thread lists: the
    /// thread's own. None on a project's page, with no thread, or for
    /// another Mac's thread, whose files aren't this Mac's.
    fn live_pages_panel_projects(&self) -> Vec<&str> {
        if !self.live_pages.on || self.projects.open.is_some() {
            return Vec::new();
        }
        self.open_thread()
            .filter(|t| !t.is_remote())
            .and_then(|t| t.projects.as_ref())
            .map(|projects| projects.iter().map(|p| p.id.as_str()).collect())
            .unwrap_or_default()
    }

    /// How many pages the panel has: its rail button is there, and the panel
    /// can be shown, only with at least one.
    pub(crate) fn live_pages_panel_count(&self) -> usize {
        let projects = self.live_pages_panel_projects();
        if projects.is_empty() {
            return 0;
        }
        rules::count_for_projects(&self.live_pages.pages, &projects)
    }

    fn live_pages_panel_pages(&self) -> Vec<LivePage> {
        rules::for_projects(&self.live_pages.pages, &self.live_pages_panel_projects())
    }

    /// Tells the runner the user opened an HTML page (`artifacts.recordOpen`),
    /// from `thread_id` if from a thread. Not for a look at one on the Live
    /// pages page or in a project's panel.
    pub(crate) fn record_page_open(&self, path: &str, thread_id: Option<&str>) {
        if !self.live_pages.on || !rules::counts_as_page(path) {
            return;
        }
        let client = self.client.clone();
        let params = json!({ "path": path, "threadId": thread_id });
        // Nothing waits on it: the list comes back as `artifacts.updated`.
        crate::RT.spawn(async move { client.call("artifacts.recordOpen", params).await });
    }

    // ------------------------------------------------------- search, filter

    /// The list's search box, made the first time it's drawn.
    fn live_pages_search(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some((search, _)) = &self.live_pages.search {
            return search.clone();
        }
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search live pages"));
        let events = cx.subscribe(&search, |_, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                cx.notify();
            }
        });
        self.live_pages.search = Some((search.clone(), events));
        search
    }

    /// What's typed in the search.
    fn live_pages_query(&self, cx: &App) -> String {
        self.live_pages
            .search
            .as_ref()
            .map(|(search, _)| search.read(cx).value().trim().to_owned())
            .unwrap_or_default()
    }

    /// The filter's toggle: kept between launches with the other views' ways.
    fn set_live_pages_hide_one_offs(&mut self, hide: bool, cx: &mut Context<Self>) {
        if self.live_pages.hide_one_offs == hide {
            return;
        }
        self.live_pages.hide_one_offs = hide;
        self.settings.saved.live_pages_hide_one_offs = hide.then_some(true);
        self.save_settings_soon(cx);
        cx.notify();
    }

    // ------------------------------------------------------------- actions

    /// Selecting a row never opens a browser.
    fn pick_live_page(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.live_pages.page(id).is_some() {
            self.live_pages.picked = Some(id.to_owned());
            cx.notify();
        }
    }

    /// The page as a file tab beside the open thread, back on its thread if
    /// a page had the main panel. `counted` for one opened from Open
    /// Anything, not for one picked off the list. False with no file to show
    /// or no thread of this Mac's to show it beside.
    pub(crate) fn open_live_page_beside(
        &mut self,
        id: &str,
        counted: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(page) = self.live_pages.page(id).cloned() else {
            return false;
        };
        let Some(path) = page.file().map(str::to_owned) else {
            return false;
        };
        if page.url.is_some() && !std::path::Path::new(&path).is_file() {
            return false;
        }
        let Some(thread) = self.open_thread().filter(|t| !t.is_remote()).cloned() else {
            return false;
        };
        if self.home_page().is_some() || self.projects.open.is_some() {
            self.open(thread.id.clone(), window, cx);
            // Now, not when the app's next looked at: the thread's own tabs
            // come back first, and the page's viewer here lets go of the
            // file, so the new tab is neither closed with the page's nor
            // drawing the same file twice.
            self.main_context_maybe_changed(cx);
        }
        let (title, live) = (Some(page.title.clone()), page.shown_by_agent);
        if counted {
            self.open_preview_panel(&path, title, None, live, None, &thread, cx);
        } else {
            self.show_preview_panel(&path, title, None, live, None, &thread, cx);
        }
        window.refresh();
        true
    }

    /// When there is no file to open beside the thread, use the main viewer.
    fn open_live_page_from_panel(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !self.open_live_page_beside(id, false, window, cx) {
            self.unfold_threads(cx);
            self.show_live_pages(Some(id.to_owned()), cx);
        }
    }

    /// Open Anything's pick: Return shows it on the Live pages page, ⌘Return
    /// beside the thread. Either is the user opening it, so it's counted.
    pub(crate) fn open_anything_live_page(
        &mut self,
        id: &str,
        beside: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if beside && self.open_live_page_beside(id, true, window, cx) {
            return;
        }
        if let Some(path) = self.live_pages.page(id).and_then(|p| p.file()) {
            self.record_page_open(path, None);
        }
        self.unfold_threads(cx);
        self.show_live_pages(Some(id.to_owned()), cx);
    }

    /// Remove from list: gone at once, and back with the runner's reason if
    /// it says no.
    fn forget_live_page(&mut self, id: String, cx: &mut Context<Self>) {
        let key = format!("forget:{id}");
        if !self.live_pages.busy.insert(key.clone()) {
            return;
        }
        let Some(at) = self.live_pages.pages.iter().position(|p| p.id == id) else {
            self.live_pages.busy.remove(&key);
            return;
        };
        let was = self.live_pages.pages.remove(at);
        if self.live_pages.picked.as_deref() == Some(id.as_str()) {
            self.live_pages.picked = None;
        }
        let request = call_action(self.client.clone(), "artifacts.forget", json!({ "id": id }));
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = request.await;
            this.update(cx, |this, cx| {
                this.live_pages.busy.remove(&key);
                match result {
                    Ok(v) if v["forgotten"] == true => {}
                    // Still listed there (a web copy came up meanwhile): as
                    // the runner has it.
                    Ok(_) => this.load_live_pages(false, cx),
                    Err(e) => {
                        if this.live_pages.page(&was.id).is_none() {
                            this.live_pages.pages.push(was);
                            this.live_pages
                                .pages
                                .sort_by_key(|page| std::cmp::Reverse(page.at));
                        }
                        this.show_error(e.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// A menu action always names the URL that was on screen when it opened.
    fn change_saved_page(
        &mut self,
        id: String,
        url: String,
        change: WebChange,
        cx: &mut Context<Self>,
    ) {
        let key = format!("manage:{id}");
        if !self.live_pages.busy.insert(key.clone()) {
            return;
        }
        let mut params = json!({ "source": id, "expected": url, "action": "unpublish" });
        if !matches!(change, WebChange::Remove) {
            params["action"] = json!("setVisibility");
            params["visibility"] = json!(if matches!(change, WebChange::Share) {
                "public"
            } else {
                "private"
            });
        }
        let request = call_action(self.client.clone(), "artifacts.manage", params);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = request.await;
            this.update(cx, |this, cx| {
                this.live_pages.busy.remove(&key);
                match result {
                    Ok(v) if v["changed"] == true => {}
                    Ok(v) if v["available"] == false => this.show_error(
                        "The web copy is unavailable. Check your connection and try again."
                            .to_owned(),
                        cx,
                    ),
                    Ok(_) => this.show_error(
                        "The web copy changed elsewhere. Check it and try again.".to_owned(),
                        cx,
                    ),
                    Err(e) => this.show_error(e.message, cx),
                }
                this.load_live_pages(false, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// A row's right-click menu: only what this page can do.
    fn live_page_menu_rows(&self, page: &LivePage) -> Vec<MenuRow> {
        let id = &page.id;
        let item = |title: &str, symbol: &'static str, action: PageAction| {
            MenuRow::item(title, symbol, MenuAction::LivePage(action))
        };
        let mut rows = Vec::new();
        let beside = self.open_thread().is_some_and(|t| !t.is_remote());
        if page.file().is_some() && beside {
            rows.push(item(
                "Open in Side Pane",
                "sidebar.right",
                PageAction::OpenBeside(id.clone()),
            ));
        }
        if page.url.is_some() {
            rows.push(item("Copy Link", "link", PageAction::CopyLink(id.clone())));
        }
        if page.file().is_some() {
            rows.push(item(
                crate::files::REVEAL_TITLE,
                "folder",
                PageAction::Reveal(id.clone()),
            ));
        }
        if page.can_forget() {
            rows.push(item(
                "Remove from List",
                "trash",
                PageAction::Forget(id.clone()),
            ));
        }
        rows
    }

    fn open_live_page_menu(
        &mut self,
        id: &str,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The row's own press either way: never the dock panel's menu under it.
        cx.stop_propagation();
        let Some(page) = self.live_pages.page(id) else {
            return;
        };
        let rows = self.live_page_menu_rows(page);
        if rows.is_empty() {
            return;
        }
        self.open_menu(None, rows, position, false, window, cx);
    }

    /// A line of a row's menu, chosen (sidebar.rs, `run_menu_action`).
    pub(crate) fn run_live_page_action(
        &mut self,
        action: PageAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            PageAction::OpenBeside(id) => {
                self.open_live_page_from_panel(&id, window, cx);
            }
            PageAction::CopyLink(id) => {
                if let Some(url) = self.live_pages.page(&id).and_then(|p| p.url.clone()) {
                    cx.write_to_clipboard(ClipboardItem::new_string(url));
                    self.flash_done("Link copied", cx);
                }
            }
            PageAction::Reveal(id) => {
                if let Some(path) = self.live_pages.page(&id).and_then(|p| p.file()) {
                    let path = path.to_owned();
                    crate::files::reveal(&path, crate::open_gate::Origin::ThisMac, cx);
                }
            }
            PageAction::Manage { id, url, change } => self.change_saved_page(id, url, change, cx),
            PageAction::Forget(id) => self.forget_live_page(id, cx),
        }
        cx.notify();
    }

    // ----------------------------------------------------- the page's list

    /// The list where the threads' is: its name and count, the search with
    /// the filter beside it, then the newest pages first.
    pub(crate) fn render_live_pages_list(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let search = self.live_pages_search(window, cx);
        let query = self.live_pages_query(cx);
        let hide = self.live_pages.hide_one_offs;
        let visible = rules::shown(&self.live_pages.pages, &query, hide);
        let picked = self.live_page_shown().map(|page| page.id.as_str());
        let note = |text: &'static str| {
            div()
                .pl(px(LEADING))
                .pr(px(TRAILING))
                .pt(px(10.))
                .text_size(px(style::size::SIDEBAR_PREVIEW))
                .line_height(px(17.))
                .text_color(p.secondary)
                .child(text)
        };
        let mut rows = v_flex().px(px(OUTER_INSET)).pt(px(2.)).pb(px(32.));
        if !self.live_pages.loaded {
            rows = rows.child(note("Loading…"));
        } else if visible.is_empty() && !self.live_pages.pages.is_empty() {
            rows = rows.child(note(rules::NO_MATCH));
        }
        for page in visible {
            let lit = picked == Some(page.id.as_str());
            rows = rows.child(self.render_live_page_row(page, Place::List, lit, &p, cx));
        }
        let side = p.side;
        v_flex()
            .relative()
            .size_full()
            .bg(p.side)
            .child(mode_header(
                rules::TITLE,
                Some(self.live_pages.pages.len()),
                &p,
            ))
            .child(
                h_flex()
                    .flex_none()
                    .items_center()
                    .gap(px(6.))
                    .pl(px(OUTER_INSET + 6.))
                    .pr(px(OUTER_INSET + 4.))
                    .pb(px(6.))
                    .child(self.render_live_pages_search(&search, &p, cx))
                    .child(self.render_live_pages_filter(&p, cx)),
            )
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .child(
                        div()
                            .id("live-pages-list")
                            .size_full()
                            .overflow_y_scroll()
                            .track_scroll(&self.live_pages.list_scroll)
                            .child(rows),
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
                                linear_color_stop(side.opacity(0.), 0.),
                                linear_color_stop(side, 0.88),
                            )),
                    ),
            )
            .into_any_element()
    }

    /// The search box: the glass, then the field, on a faint fill.
    fn render_live_pages_search(
        &mut self,
        search: &Entity<InputState>,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let clear = search.clone();
        div()
            .id("live-pages-search")
            .tip(SEARCH_TIP)
            .flex_1()
            .min_w_0()
            .h(px(28.))
            .pl(px(9.))
            .pr(px(6.))
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(7.))
            .bg(p.field_fill)
            .border(gpui_kit::px(0.5))
            .border_color(p.hairline)
            // Escape clears it, as the Projects page's.
            .capture_key_down(cx.listener(move |_, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape" && !clear.read(cx).value().is_empty() {
                    clear.update(cx, |s, cx| s.set_value("", window, cx));
                    cx.stop_propagation();
                    cx.notify();
                }
            }))
            .child(
                icons::symbol("magnifyingglass")
                    .with_size(px(12.))
                    .text_color(p.faint),
            )
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(search)
                        .appearance(false)
                        .small()
                        .cleanable(true)
                        .pl(px(0.)),
                ),
            )
            .into_any_element()
    }

    /// The filter beside the search: an icon, lit while pages opened only
    /// once are hidden.
    fn render_live_pages_filter(&mut self, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        let on = self.live_pages.hide_one_offs;
        let (hover, pressed, selected) = (p.icon_hover, p.icon_pressed, p.selected);
        let color = if on { p.accent } else { p.secondary };
        tipped!(
            div()
                .flex_none()
                .size(px(26.))
                .rounded(px(6.))
                .flex()
                .items_center()
                .justify_center()
                .when(on, move |s| s.bg(selected))
                .hover(move |s| s.bg(hover)),
            "live-pages-filter",
            if on {
                rules::FILTER_ON_TIP
            } else {
                rules::FILTER_OFF_TIP
            }
        )
        .active(move |s| s.bg(pressed))
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.set_live_pages_hide_one_offs(!on, cx)
        }))
        .child(icon("line.3.horizontal.decrease", 14., color))
        .into_any_element()
    }

    /// One page: who can open it, its title on one line, the quiet line
    /// under it and when it was last opened. What doesn't fit is its tooltip.
    fn render_live_page_row(
        &self,
        page: &LivePage,
        place: Place,
        lit: bool,
        p: &Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = page.id.clone();
        let (name, label) = match place {
            Place::List => (
                format!("live-page-row-{id}"),
                format!("Show {}", page.title),
            ),
            Place::Panel => (
                format!("live-page-panel-row-{id}"),
                format!("Open {} beside the thread", page.title),
            ),
        };
        let subtitle = match place {
            Place::List => page.subtitle().map(str::to_owned),
            Place::Panel => Some(page.status_line()),
        };
        let tip = format!(
            "{}\n{}\n{}",
            page.title,
            page.status_line(),
            page.tip(&crate::files::home_dir())
        );
        let (hover, selected) = (p.hover, p.selected);
        let mark = if page.missing {
            p.faint
        } else if page.public {
            style::tick_green(cx)
        } else {
            p.secondary
        };
        let time = threadbear_core::sidebar::relative_short(
            page.at,
            &threadbear_core::sidebar::local_now(),
        );
        let (click_id, menu_id) = (id.clone(), id);
        h_flex()
            .id(ElementId::Name(name.into()))
            .test_support()
            .role(Role::ListItem)
            .aria_label(label)
            .tip(tip)
            .items_start()
            .gap(px(8.))
            .mt(px(1.))
            .pl(px(LEADING))
            .pr(px(TRAILING))
            .py(px(6.))
            .rounded(px(6.))
            .when(lit, move |s| s.bg(selected))
            .when(!lit, move |s| s.hover(move |s| s.bg(hover)))
            .on_click(
                cx.listener(move |this, _: &ClickEvent, window, cx| match place {
                    Place::List => this.pick_live_page(&click_id, cx),
                    Place::Panel => {
                        this.open_live_page_from_panel(&click_id, window, cx);
                    }
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_live_page_menu(&menu_id, ev.position, window, cx)
                }),
            )
            .child(
                div()
                    .flex_none()
                    .pt(px(2.))
                    .child(icon(page.symbol(), 14., mark)),
            )
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(1.))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(style::size::SIDEBAR_TITLE))
                            .line_height(px(18.))
                            .font_medium()
                            .text_color(p.fg)
                            .child(page.title.clone()),
                    )
                    .when_some(subtitle, |row, subtitle| {
                        row.child(
                            div()
                                .truncate()
                                .text_size(px(style::size::DETAIL))
                                .line_height(px(15.))
                                .text_color(p.secondary)
                                .child(subtitle),
                        )
                    }),
            )
            .child(
                div()
                    .flex_none()
                    .pt(px(2.))
                    .text_size(px(style::size::SIDEBAR_META))
                    .line_height(px(15.))
                    .text_color(p.faint)
                    .child(time),
            )
            .into_any_element()
    }

    // ------------------------------------------------------ the main panel

    /// Search narrows the list without changing the page being read.
    fn live_page_shown(&self) -> Option<&LivePage> {
        if !self.live_pages_page_showing() {
            return None;
        }
        self.live_pages.page(self.live_pages.picked.as_deref()?)
    }

    fn render_live_pages_overview(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let about = home_title(
            rules::TITLE,
            "Find interactive pages your agents made and HTML files you’ve opened. Pick a page on the left to use it here, even if only its web copy remains.",
            "Opening a page here doesn’t change who can see it. Anyone with the link can open a shared page.",
            cx,
        );
        self.render_home_page(
            Art::LivePages,
            about.into_any_element(),
            &rules::overview_stats(&self.live_pages.pages),
            None,
            cx,
        )
    }

    /// Whether the picked page's file is in a panel of its own that's in
    /// front: one file is drawn in one place at a time (web_panels.rs,
    /// `earlier_preview`), so the main panel says where it is instead.
    fn live_page_open_elsewhere(&self, path: &str, cx: &App) -> bool {
        self.dock.read(cx).is_showing(&core::file_panel(path))
    }

    /// The viewer's file, kept in step with the page picked: set once this
    /// frame is drawn, as it's the side pane's to change.
    fn host_live_page(&mut self, want: Option<(String, String, bool)>, cx: &mut Context<Self>) {
        let have = self
            .side
            .read(cx)
            .hosted_page()
            .map(|(path, live)| (path.to_owned(), live));
        if have == want.as_ref().map(|(path, _, live)| (path.clone(), *live)) {
            return;
        }
        let side = self.side.clone();
        cx.defer(move |cx| {
            side.update(cx, |side, cx| {
                side.show_hosted_page(
                    want.as_ref()
                        .map(|(path, title, live)| (path.as_str(), title.clone(), *live)),
                    cx,
                );
            });
        });
    }

    /// The main panel moved off the Live pages page: its viewer lets go of
    /// the file (thread_panels.rs, `main_context_maybe_changed`).
    pub(crate) fn live_pages_page_left(&mut self, cx: &mut Context<Self>) {
        if self.live_pages_page_showing() {
            return;
        }
        self.close_saved_page(cx);
        if self.side.read(cx).hosted_page().is_none() {
            return;
        }
        self.side
            .update(cx, |side, cx| side.show_hosted_page(None, cx));
    }

    /// Prefer a readable local file. Keep the failed panel mounted while
    /// showing its saved copy so a redraw doesn't start the failed read again.
    fn viewer_source(&self, page: &LivePage, cx: &App) -> View {
        if let (Some(path), Some(url)) = (page.file(), page.url.as_ref()) {
            let side = self.side.read(cx);
            if side.hosted_page().is_some_and(|(p, _)| p == path) && side.hosted_page_failed(cx) {
                return View::Web {
                    url: url.clone(),
                    missing: true,
                };
            }
        }
        page.view()
    }

    /// The overview until a page is picked, then the viewer or a missing file notice.
    pub(crate) fn render_live_pages_home(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let background = cx.theme().background;
        let shown = self.live_page_shown().cloned();
        let view = shown.as_ref().map(|page| page.view());
        let file = match (&shown, &view) {
            (Some(page), Some(View::Page { path })) if !self.live_page_open_elsewhere(path, cx) => {
                Some((path.clone(), page.title.clone(), page.shown_by_agent))
            }
            _ => None,
        };
        let hosted = file.is_some()
            && self
                .side
                .read(cx)
                .hosted_page()
                .map(|(path, live)| (path.to_owned(), live))
                == file.as_ref().map(|(path, _, live)| (path.clone(), *live));
        self.host_live_page(file, cx);
        let view = shown.as_ref().map(|page| self.viewer_source(page, cx));
        if !matches!(view, Some(View::Web { .. })) {
            self.close_saved_page(cx);
        }
        let body: AnyElement = match (shown, view) {
            (None, _) | (_, None) => self.render_live_pages_overview(cx),
            (Some(_), Some(View::Page { .. })) if hosted => {
                let side = self.side.clone();
                let view = self
                    .live_pages
                    .host
                    .get_or_insert_with(|| {
                        cx.new(|cx| FilePanelView::new(side, HOSTED_PAGE.to_owned(), cx))
                    })
                    .clone();
                AnyView::from(view).into_any_element()
            }
            (Some(page), Some(View::Page { path })) => {
                if self.live_page_open_elsewhere(&path, cx) {
                    home_note_owned(format!("{} is open in a panel of its own.", page.title), cx)
                } else {
                    // The frame before its viewer has it.
                    div().size_full().into_any_element()
                }
            }
            (Some(page), Some(View::Web { url, .. })) => {
                self.render_saved_page(&page, url, window, cx)
            }
            (Some(page), Some(View::Gone)) => self.render_live_page_gone(&page, cx),
        };
        div()
            .id("live-pages-home")
            .size_full()
            .bg(background)
            .child(body)
            .into_any_element()
    }

    fn close_saved_page(&mut self, cx: &mut Context<Self>) {
        if let Some(saved) = self.live_pages.saved.take() {
            crate::web_panels::close_local_pages(&saved.key, cx);
        }
    }

    /// Dropping Loading cancels its task when another page takes the viewer.
    fn load_saved_page(&mut self, key: String, url: String, cx: &mut Context<Self>) {
        self.close_saved_page(cx);
        let client = self.client.clone();
        let expected = key.clone();
        let task = cx.spawn(async move |this, cx| {
            let answer = call(client, "artifacts.preview", json!({ "url": url })).await;
            let result = match answer {
                Ok(mut v) => cx
                    .background_executor()
                    .spawn(async move {
                        match v["html"].take() {
                            Value::String(html) => {
                                let has_scripts =
                                    threadbear_core::local_preview::has_scripts(html.as_bytes());
                                Site::from_html(html).map(|site| (Arc::new(site), has_scripts))
                            }
                            _ => None,
                        }
                    })
                    .await
                    .ok_or_else(|| "This page is empty or too large.".to_owned()),
                Err(e) if e.code == -32601 => {
                    Err("Update the runner to open this page here.".to_owned())
                }
                Err(e) => Err(e.message),
            };
            this.update(cx, |this, cx| {
                if let Some(saved) = this.live_pages.saved.as_mut().filter(|p| p.key == expected) {
                    saved.state = match result {
                        Ok((site, has_scripts)) => SavedPageState::Ready { site, has_scripts },
                        Err(message) => SavedPageState::Failed(message),
                    };
                    cx.notify();
                }
            })
            .ok();
        });
        self.live_pages.saved = Some(SavedPage {
            key,
            state: SavedPageState::Loading { _task: task },
        });
    }

    fn render_saved_page(
        &mut self,
        page: &LivePage,
        url: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // Visibility and open counts can change the timestamp while a form is in use.
        let key = saved_page_key(&page.id, &url);
        if self
            .live_pages
            .saved
            .as_ref()
            .is_none_or(|saved| saved.key != key)
        {
            self.load_saved_page(key.clone(), url.clone(), cx);
        }
        let bar = self.saved_page_header(page, url, cx);
        let state = self.live_pages.saved.as_ref().map(|p| &p.state);
        let scripts_bar = (matches!(
            state,
            Some(SavedPageState::Ready {
                has_scripts: true,
                ..
            })
        ) && !crate::web_runtime::pages_may_run())
        .then(|| {
            self.side
                .read(cx)
                .scripts_bar(crate::highlights::palette(cx))
        });
        let body = match state {
            Some(SavedPageState::Ready { site, .. }) => crate::web_panels::saved_page(
                &key,
                site.clone(),
                self.main_window == window.window_handle(),
                window,
                cx,
            ),
            Some(SavedPageState::Failed(message)) => {
                let retry = PushButton::new("retry-live-page", "Try again", "Load this page again")
                    .render(
                        cx,
                        cx.listener(|this, _, _, cx| {
                            this.close_saved_page(cx);
                            cx.notify();
                        }),
                    );
                v_flex()
                    .size_full()
                    .items_center()
                    .justify_center()
                    .gap(px(12.))
                    .child(div().child(message.clone()))
                    .child(retry)
                    .into_any_element()
            }
            _ => home_note("Loading…", cx),
        };
        v_flex()
            .size_full()
            .children(scripts_bar)
            .child(bar)
            .child(div().flex_1().min_h_0().child(body))
            .into_any_element()
    }

    fn saved_page_header(
        &self,
        page: &LivePage,
        url: String,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = crate::highlights::palette(cx);
        let mut buttons = h_flex()
            .flex_wrap()
            .gap(px(6.))
            .items_center()
            .child(crate::files::open_web_button(url.clone(), p));
        let label = if page.public {
            "Anyone with link"
        } else {
            "Private"
        };
        if page.can_manage_by_id() {
            let id = page.id.clone();
            let public = page.public;
            let menu = PushButton::new(
                "live-page-access",
                format!("{label} ⌄"),
                "Change who can open this link",
            )
            .busy(self.live_pages.busy.contains(&format!("manage:{id}")))
            .render(
                cx,
                cx.listener(move |this, event: &ClickEvent, window, cx| {
                    let action = |change| {
                        MenuAction::LivePage(PageAction::Manage {
                            id: id.clone(),
                            url: url.clone(),
                            change,
                        })
                    };
                    let rows = vec![
                        if public {
                            MenuRow::item("Private", "lock", action(WebChange::MakePrivate))
                        } else {
                            MenuRow::item("Anyone with link", "globe", action(WebChange::Share))
                        },
                        MenuRow::separator(),
                        MenuRow::item("Remove web copy", "trash", action(WebChange::Remove)),
                    ];
                    if crate::popup_host::supported() {
                        let entity = cx.entity().downgrade();
                        let items = rows.clone();
                        if crate::popup_host::open_menu(
                            "live-page-access",
                            true,
                            Bounds::new(event.position(), size(px(1.), px(1.))),
                            px(190.),
                            window,
                            cx,
                            move |menu, window, cx| {
                                crate::sidebar::fill_menu(menu, &items, entity, None, window, cx)
                            },
                        ) {
                            return;
                        }
                    }
                    this.open_menu(None, rows, event.position(), false, window, cx);
                }),
            );
            buttons = buttons.child(menu);
        } else {
            buttons = buttons.child(div().text_size(px(style::size::LABEL)).child(label));
        }
        let id = page.id.clone();
        let copy = PushButton::new("live-page-copy", "Copy link", "Copy the link to this page")
            .render(
                cx,
                cx.listener(move |this, _, window, cx| {
                    this.run_live_page_action(PageAction::CopyLink(id.clone()), window, cx)
                }),
            );
        crate::files::hosted_page_header(
            &page.title,
            Some(buttons.child(copy).into_any_element()),
            None,
            p,
        )
    }

    /// A page whose file has gone, with no web copy: all there is to do is
    /// take it off the list.
    fn render_live_page_gone(&mut self, page: &LivePage, cx: &mut Context<Self>) -> AnyElement {
        let id = page.id.clone();
        let busy = self.live_pages.busy.contains(&format!("forget:{id}"));
        let forget = PushButton::new("live-page-forget", "Remove from list", FORGET_TIP)
            .busy(busy)
            .render(
                cx,
                cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.forget_live_page(id.clone(), cx)
                }),
            );
        home_card(
            page,
            "Its file has been moved or deleted, and it has no web copy.",
            h_flex().child(forget).into_any_element(),
            cx,
        )
    }

    // -------------------------------------------------- a project's panel

    /// The panel beside a project's thread: that project's pages, newest
    /// first, each opening as a file tab.
    pub(crate) fn render_live_pages_panel(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let background = cx.theme().background;
        let pages = self.live_pages_panel_pages();
        let mut rows = v_flex().px(px(OUTER_INSET)).pt(px(8.)).pb(px(24.));
        if pages.is_empty() {
            rows = rows.child(
                div()
                    .pl(px(LEADING))
                    .pr(px(TRAILING))
                    .pt(px(6.))
                    .text_size(px(style::size::LABEL))
                    .line_height(px(17.))
                    .text_color(p.secondary)
                    .child("No pages from this project yet."),
            );
        }
        for page in &pages {
            let lit = page
                .file()
                .is_some_and(|path| self.live_page_open_elsewhere(path, cx));
            rows = rows.child(self.render_live_page_row(page, Place::Panel, lit, &p, cx));
        }
        div()
            .size_full()
            .bg(background)
            .child(
                div()
                    .id("live-pages-panel")
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.live_pages.panel_scroll)
                    .child(rows),
            )
            .into_any_element()
    }

    // ---------------------------------------------------------- the dump

    /// The views in the dump: the list as it's drawn, the page picked and
    /// what the main panel makes of it, and the project's panel.
    #[cfg(feature = "automation")]
    pub(crate) fn live_pages_dump(&self, cx: &App) -> Value {
        let now = threadbear_core::sidebar::local_now();
        let home = crate::files::home_dir();
        let row = |page: &LivePage, status: String| {
            json!({
                "id": page.id,
                "title": page.title,
                "status": status,
                "symbol": page.symbol(),
                "time": threadbear_core::sidebar::relative_short(page.at, &now),
                "tip": page.tip(&home),
                "oneOff": page.one_off,
                "opens": page.opens,
            })
        };
        let query = self.live_pages_query(cx);
        let hide = self.live_pages.hide_one_offs;
        let visible = rules::shown(&self.live_pages.pages, &query, hide);
        let shown = self.live_page_shown();
        let overview = (self.live_pages_page_showing() && shown.is_none()).then(|| {
            rules::overview_stats(&self.live_pages.pages)
                .map(|s| format!("{} {}", s.value, s.label))
        });
        let picked = shown.map(|page| {
            let mut out = serde_json::Map::new();
            out.insert("id".into(), json!(page.id));
            out.insert("title".into(), json!(page.title));
            match self.viewer_source(page, cx) {
                View::Page { path } => {
                    out.insert("kind".into(), json!("page"));
                    let elsewhere = self.live_page_open_elsewhere(&path, cx);
                    out.insert("openElsewhere".into(), json!(elsewhere));
                    let side = self.side.read(cx);
                    let hosted = side.hosted_page().is_some_and(|(p, _)| p == path);
                    out.insert("hosted".into(), json!(hosted));
                    if hosted {
                        side.fill_preview_panel_dump(&mut out, HOSTED_PAGE, cx);
                    }
                    out.insert("path".into(), json!(path));
                }
                View::Web { url, missing } => {
                    out.insert("kind".into(), json!("web"));
                    out.insert("url".into(), json!(url));
                    out.insert("missing".into(), json!(missing));
                    let loaded = self.live_pages.saved.as_ref().is_some_and(|p| {
                        p.key == saved_page_key(&page.id, &url)
                            && matches!(p.state, SavedPageState::Ready { .. })
                    });
                    out.insert("hosted".into(), json!(loaded));
                }
                View::Gone => {
                    out.insert("kind".into(), json!("gone"));
                    out.insert("buttons".into(), json!(["Remove from list"]));
                }
            }
            Value::Object(out)
        });
        let panel_pages = self.live_pages_panel_pages();
        let note = if !self.live_pages.loaded {
            Some("Loading…")
        } else if self.live_pages.pages.is_empty() {
            Some(rules::EMPTY)
        } else if visible.is_empty() {
            Some(rules::NO_MATCH)
        } else {
            None
        };
        let filter_tip = if hide {
            rules::FILTER_ON_TIP
        } else {
            rules::FILTER_OFF_TIP
        };
        json!({
            "on": self.live_pages.on,
            "loaded": self.live_pages.loaded,
            "count": self.live_pages.pages.len(),
            "hideOneOffs": hide,
            "filterTip": filter_tip,
            "query": query,
            "rows": visible.iter().map(|p| row(p, p.subtitle().unwrap_or_default().to_owned())).collect::<Vec<_>>(),
            "note": note,
            "overview": overview,
            "picked": picked,
            "panel": {
                "available": !panel_pages.is_empty(),
                "showing": self.dock.read(cx).is_showing(crate::shell::LIVE_PAGES),
                "rows": panel_pages.iter().map(|p| row(p, p.status_line())).collect::<Vec<_>>(),
            },
            "busy": self.live_pages.busy.iter().collect::<Vec<_>>(),
        })
    }
}

/// A quiet line in the middle of the main panel.
fn home_note(text: &'static str, cx: &App) -> AnyElement {
    home_note_owned(text.to_owned(), cx)
}

fn home_note_owned(text: String, cx: &App) -> AnyElement {
    div()
        .size_full()
        .flex()
        .items_center()
        .justify_center()
        .p(px(32.))
        .text_size(px(style::size::LABEL))
        .line_height(px(18.))
        .text_color(style::secondary_text(cx))
        .child(div().max_w(px(420.)).text_center().child(text))
        .into_any_element()
}

/// The main panel for a page with no file to show: its name, one line on
/// why, and what can be done.
fn home_card(page: &LivePage, line: &'static str, buttons: AnyElement, cx: &App) -> AnyElement {
    let secondary = style::secondary_text(cx);
    v_flex()
        .size_full()
        .items_center()
        .justify_center()
        .gap(px(10.))
        .p(px(32.))
        .child(icon(page.symbol(), 26., style::faint_text(cx)))
        .child(
            div()
                .max_w(px(460.))
                .text_center()
                .text_size(px(17.))
                .line_height(px(22.))
                .font_semibold()
                .text_color(style::label_text(cx))
                .child(page.title.clone()),
        )
        .child(
            div()
                .max_w(px(460.))
                .text_center()
                .text_size(px(style::size::LABEL))
                .line_height(px(18.))
                .text_color(secondary)
                .child(line),
        )
        .child(div().pt(px(6.)).child(buttons))
        .into_any_element()
}

/// The script's `live-pages`: `"search"` types in the list's search box,
/// `"hideOneOffs"` sets the filter, and `"menu": "<title>"` says what that
/// row's right-click menu offers (`"click": "<item>"` chooses one). Rows
/// and buttons are clicked by their labels, as anything is (`click`).
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    if !app.read(cx).live_pages.on {
        return Err("the runner keeps no Live pages list".into());
    }
    if let Some(text) = cmd["search"].as_str() {
        let search = app.update(cx, |t, cx| t.live_pages_search(window, cx));
        search.update(cx, |s, cx| s.set_value(text.to_owned(), window, cx));
        // set_value doesn't say Change, as a person's typing does.
        app.update(cx, |_, cx| cx.notify());
    }
    if let Some(hide) = cmd["hideOneOffs"].as_bool() {
        app.update(cx, |t, cx| t.set_live_pages_hide_one_offs(hide, cx));
    }
    if let Some(title) = cmd["menu"].as_str() {
        let page = app
            .read(cx)
            .live_pages
            .pages
            .iter()
            .find(|p| p.title == title)
            .cloned()
            .ok_or_else(|| format!("no page called {title:?}"))?;
        let rows = app.read(cx).live_page_menu_rows(&page);
        let Some(click) = cmd["click"].as_str() else {
            let titles: Vec<&str> = rows.iter().map(|r| r.title.as_str()).collect();
            return Ok(json!(format!("ok {}", titles.join(" | "))));
        };
        if !rows.iter().any(|r| r.title == click) {
            return Err(format!("its menu has no {click:?}"));
        }
        let id = page.id;
        let action = match click {
            "Open in Side Pane" => PageAction::OpenBeside(id),
            "Copy Link" => PageAction::CopyLink(id),
            "Remove from List" => PageAction::Forget(id),
            _ => PageAction::Reveal(id),
        };
        app.update(cx, |t, cx| t.run_live_page_action(action, window, cx));
    }
    Ok(json!("ok"))
}
