// Open Anything, ⌘K: a box centred over the window, the rest dimmed, that
// opens a thread, a panel, a project or one of the app's pages by name. What
// it lists is threadbear_core::open_anything; this draws it and does the
// opening. Mike picked the design ("A, the palette") in thread 5d33618f; it's
// the GPUI app's own, so the Swift app hasn't got it.
//
// Like the slash palette (slash_palette.rs) the cursor stays in the box and
// the arrows, Return and Esc reach the list from the box's own key handling,
// and the list scrolls to keep the pick in sight. It's a deferred layer on the
// main window rather than a window of its own, over the web panels' pages,
// which go out of sight while it's up (`web_panels::sweeper`).
//
// The box is a view of its own (`AnythingBox`) so a letter typed redraws
// only the box: when it was part of the app's own view, every letter told
// the whole app it had changed, and the threads list, the transcript and the
// side pane (which follow the app) drew again before the letter showed.
// The list it searches (`Catalog`) is made once as the box opens and again
// at most every 400 ms while the app changes under it, and each search runs
// on a background thread; the letter shows straight away and the matches a
// moment after (Mike, 13 Nov: "if I type lots of letters in rapid
// succession, there's a noticeable lag").
//
// A thread can also be described in a sentence, and the runner's small
// model says which it is (`ask.threads`; the rules are
// threadbear_core::ask_box). The librarian's group is always the box's last,
// so none of the box's own rows move when it comes or changes. All that's
// here is the pause before a sentence is asked, the request, and the rows.
use crate::app::Threadbear;
use crate::call;
use crate::icons;
use crate::shell::{self, Command};
use crate::spinner::Spinner;
use crate::style::{self, size};
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::input::{
    Enter, Escape, IndentInline, Input, InputEvent, InputState, MoveDown, MoveUp,
};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// Shadows gpui's px, so sizes here follow the app's zoom (style.rs).
use crate::style::px;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use threadbear_client::runner::{Client, RpcError};
use threadbear_core::ask_box::{self as ask, Arrived, Asking, Start};
use threadbear_core::open_anything::{
    self as rules, Catalog, Group, Item, Kind, Page, PageEntry, Target,
};
use threadbear_core::shortcuts::ShortcutCommand;
use threadbear_dock::{DockDrop, DockEdge};

mod review;

/// The box's width at 100%, and its top's distance from the window's top
/// as a share of the window's height (the mockup's 110 of 633).
const WIDTH: f32 = 580.;
const TOP_SHARE: f32 = 0.17;
const ROW_HEIGHT: f32 = 28.;
const CORNER: f32 = 12.;

/// The box while it's up, as the app keeps it.
pub(crate) struct OpenAnything {
    pub(crate) view: Entity<AnythingBox>,
    /// What had the keyboard before, given back when it closes with nothing
    /// opened (Esc, a click outside).
    before: Option<FocusHandle>,
}

/// How long the app has to have changed before the box's list is made again
/// from it: often enough that a thread started meanwhile shows, rarely
/// enough that a streaming reply doesn't keep it busy.
const REBUILD_EVERY: Duration = Duration::from_millis(400);

/// The box itself: what's typed, the list it searches and what matched.
pub(crate) struct AnythingBox {
    app: WeakEntity<Threadbear>,
    pub(crate) input: Entity<InputState>,
    /// The pick's key; none is the first entry.
    selected: Option<String>,
    scroll: ScrollHandle,
    review: review::Consent,
    effort: review::Effort,
    catalog: Arc<Catalog>,
    /// The snapshot behind the displayed results, even during a refresh.
    matched_catalog: Arc<Catalog>,
    /// Recent as it was when the box opened: opening anything closes it.
    recent: Arc<Vec<String>>,
    /// Everything listed: the box's own matches, then the librarian's group
    /// when it has one (`ask::listed`).
    groups: Arc<Vec<Group>>,
    /// The box's own matches, without the librarian's.
    own: Arc<Vec<Group>>,
    /// The words `groups` are for; the box may hold newer ones for a moment.
    matched: String,
    /// The search under way; a newer one drops it.
    searching: Option<Task<()>>,
    rebuilding: Option<Task<()>>,
    /// Where the librarian is up to with what's typed (ask_box).
    asking: Asking,
    /// The pause before a sentence is asked, then the question itself.
    /// Replacing it drops the one before, and the box going drops it too.
    asking_task: Option<Task<()>>,
    client: Arc<Client>,
    /// The window the box is in, for opening an answer when it comes.
    window: AnyWindowHandle,
    _typing: Subscription,
    _app_changed: Subscription,
}

impl AnythingBox {
    fn new(
        app: &Entity<Threadbear>,
        catalog: Catalog,
        recent: Vec<String>,
        client: Arc<Client>,
        ask_on: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(rules::PROMPT));
        let typing = cx.subscribe(&input, |this, _, ev: &InputEvent, cx| {
            if matches!(ev, InputEvent::Change) {
                this.typed(cx);
            }
        });
        let app_changed = cx.observe(app, |this, _, cx| this.app_changed(cx));
        let groups = Arc::new(catalog.groups("", &recent));
        let catalog = Arc::new(catalog);
        let this = Self {
            app: app.downgrade(),
            input,
            selected: None,
            scroll: ScrollHandle::new(),
            review: review::load_consent(cx),
            effort: review::Effort::default(),
            matched_catalog: catalog.clone(),
            catalog,
            recent: Arc::new(recent),
            groups: groups.clone(),
            own: groups,
            matched: String::new(),
            searching: None,
            rebuilding: None,
            asking: Asking::new(ask_on),
            asking_task: None,
            client,
            window: window.window_handle(),
            _typing: typing,
            _app_changed: app_changed,
        };
        // The box is up: the runner starts the model's process now, so a
        // question skips its start-up.
        this.warm(cx);
        this
    }

    fn query(&self, cx: &App) -> String {
        self.input.read(cx).value().to_string()
    }

    /// The words changed: the pick goes back to the first match (any edit
    /// does, so typing a letter and taking it out again before its search is
    /// back can't leave an older pick on), and the new words are searched.
    fn typed(&mut self, cx: &mut Context<Self>) {
        self.selected = None;
        self.effort = review::Effort::default();
        self.scroll.set_offset(Default::default());
        self.scroll.scroll_to_item(0);
        // A question for the words before is dropped. The librarian's rows
        // stay as they read until the matches for these say what they need
        // (`show`), as the box's own do: gone meanwhile, they blinked on
        // every letter.
        self.asking_task = None;
        self.asking.typed();
        self.search(cx);
        cx.notify();
    }

    /// The words changed: match them on a background thread, and show what
    /// matched when it's back, unless newer words have taken its place.
    fn search(&mut self, cx: &mut Context<Self>) {
        let query = self.query(cx);
        let (catalog, recent, words) = (self.catalog.clone(), self.recent.clone(), query.clone());
        let working = cx
            .background_executor()
            .spawn(async move { catalog.groups(&words, &recent) });
        // Replacing the task drops the one before, and its search with it.
        self.searching = Some(cx.spawn(async move |this, cx| {
            let groups = working.await;
            let _ = this.update(cx, |this, cx| {
                this.searching = None;
                this.show(query, groups, cx);
                // The pick can be a page named for the words further down
                // than the first group (`rules::picked`): keep it in sight.
                if this.selected.is_none() {
                    let first_group = this.groups.first().map_or(0, |g| g.items.len());
                    if let Some(at) = row_index(&this.groups, None).filter(|i| *i > first_group) {
                        this.scroll.scroll_to_item(at);
                    }
                }
                cx.notify();
            });
        }));
    }

    /// What matched, kept. The pick stays as it is: `typed` reset it when
    /// the words changed, and a list made again for the same words keeps it.
    /// Whether these words need the librarian is worked out from them.
    fn show(&mut self, query: String, groups: Vec<Group>, cx: &mut Context<Self>) {
        self.matched_catalog = self.catalog.clone();
        self.own = Arc::new(groups);
        let start = self.asking.matched(&query, &self.own);
        self.matched = query;
        self.list();
        self.start(start, cx);
    }

    /// The list as it reads now: the box's own matches, then the librarian's.
    fn list(&mut self) {
        self.groups = Arc::new(ask::listed(&self.own, self.asking.group(&self.catalog)));
    }

    /// The matches for what's in the box now, worked out here if the
    /// background search hasn't caught up (Return straight after a letter).
    fn groups_now(&mut self, cx: &mut Context<Self>) -> Arc<Vec<Group>> {
        let query = self.query(cx);
        // Held: a letter typed and taken out again leaves the same words,
        // with the librarian's rows not yet theirs.
        if query != self.matched || self.asking.held() {
            self.searching = None;
            let groups = self.catalog.groups(&query, &self.recent);
            self.show(query, groups, cx);
        }
        self.groups.clone()
    }

    /// The app changed (a thread came or went, a badge moved): the list is
    /// made again from it shortly, and what's typed matched against that.
    fn app_changed(&mut self, cx: &mut Context<Self>) {
        if self.rebuilding.is_some() {
            return;
        }
        self.rebuilding = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(REBUILD_EVERY).await;
            let _ = this.update(cx, |this, cx| {
                this.rebuilding = None;
                let Some(app) = this.app.upgrade() else {
                    return;
                };
                this.catalog = Arc::new(app.read(cx).anything_catalog());
                this.search(cx);
            });
        }));
    }

    /// ↑ and ↓ move the pick, stopping at the ends, and the list follows it.
    fn step(&mut self, down: bool, cx: &mut Context<Self>) {
        self.effort.arrows += 1;
        let groups = self.groups_now(cx);
        self.selected = rules::step(&groups, self.selected.as_deref(), down);
        if let Some(index) = row_index(&groups, self.selected.as_deref()) {
            self.scroll.scroll_to_item(index);
        }
        cx.notify();
    }

    /// The pick as things stand, for Return.
    fn picked(&mut self, cx: &mut Context<Self>) -> Option<Item> {
        let groups = self.groups_now(cx);
        rules::picked(&groups, self.selected.as_deref()).cloned()
    }

    /// Return (⌘Return for beside) on the pick. On the librarian's row it
    /// asks, or while it's looking says to open what it finds if it's sure.
    fn enter(&mut self, beside: bool, window: &mut Window, cx: &mut Context<Self>) {
        let pick = self.picked(cx);
        if let Some(start) = self.asking.enter(pick.as_ref()) {
            self.asked(start, cx);
        } else if let Some(item) = pick {
            self.open(item, beside, window, cx);
        }
    }

    /// Tab: asks the librarian now. False when it has no row, and Tab is the
    /// field's own as before.
    fn tab(&mut self, cx: &mut Context<Self>) -> bool {
        // The rows for what's in the box now, if the search hasn't caught up.
        self.groups_now(cx);
        let Some(start) = self.asking.tab() else {
            return false;
        };
        self.asked(start, cx);
        true
    }

    /// The librarian's row was used (Tab, Return or a click): the pick goes
    /// to it, where the answer will come.
    fn asked(&mut self, start: Start, cx: &mut Context<Self>) {
        self.selected = Some(ask::ASK_KEY.to_owned());
        self.list();
        if let Some(index) = row_index(&self.groups, self.selected.as_deref()) {
            self.scroll.scroll_to_item(index);
        }
        self.start(start, cx);
        cx.notify();
    }

    /// Starts what the librarian's rules ask for: the pause before a
    /// sentence is asked, or the question now.
    fn start(&mut self, start: Start, cx: &mut Context<Self>) {
        let pause = match start {
            Start::Nothing => return,
            Start::Pause => true,
            Start::Ask => false,
        };
        let text = self.asking.text().to_owned();
        let (client, window) = (self.client.clone(), self.window);
        self.asking_task = Some(cx.spawn(async move |this, cx| {
            if pause {
                cx.background_executor()
                    .timer(Duration::from_millis(ask::PAUSE_MS))
                    .await;
                let go = this.update(cx, |this, cx| {
                    let go = this.asking.paused(&text);
                    this.list();
                    cx.notify();
                    go
                });
                if !go.unwrap_or(false) {
                    return;
                }
            }
            let answer = call(
                client,
                "ask.threads",
                json!({ "text": ask::question(&text) }),
            )
            .await;
            // In the window, as an answer can open a thread.
            window
                .update(cx, |_, window, cx| {
                    this.update(cx, |this, cx| this.answered(&text, answer, window, cx))
                        .ok();
                })
                .ok();
        }));
    }

    /// The runner's answer for `text`: its threads take the Looking row's
    /// place, or it opens the first if Return was pressed meanwhile and the
    /// librarian is sure of it. One for words since changed is dropped.
    fn answered(
        &mut self,
        text: &str,
        answer: Result<Value, RpcError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let answer = read_answer(answer);
        let before = self.groups.clone();
        let open = match self.asking.answered(text, answer, &self.catalog) {
            Arrived::Stale => return,
            Arrived::Off => {
                self.librarian_off(cx);
                return;
            }
            Arrived::Shown { open } => open,
        };
        self.list();
        self.selected = ask::pick_after(&before, self.selected.as_deref(), &self.groups);
        if let Some(index) = row_index(&self.groups, self.selected.as_deref()) {
            self.scroll.scroll_to_item(index);
        }
        cx.notify();
        match open {
            Some(item) => self.open(item, false, window, cx),
            // Still up: the next question finds the model started too.
            None => self.warm(cx),
        }
    }

    /// `ask.warm`: the runner starts the model's process, so the question
    /// that follows skips its start-up. Nothing waits for it and an error
    /// means nothing, but a runner that says it's off is believed.
    fn warm(&self, cx: &mut Context<Self>) {
        if !self.asking.on() {
            return;
        }
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let answer = call(client, "ask.warm", json!({})).await;
            if read_answer(answer) == Ok(ask::Answer::Off) {
                this.update(cx, |this, cx| this.librarian_off(cx)).ok();
            }
        })
        .detach();
    }

    /// The runner can't be asked (it has no model, or it's from before
    /// this, or from when this was an experiment that was off there): the
    /// librarian's rows go and the box is as it always was, until the next
    /// hello.
    fn librarian_off(&mut self, cx: &mut Context<Self>) {
        self.asking.turn_off();
        self.list();
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |t, _| t.anything_ask_off = true);
        }
        cx.notify();
    }

    /// A click or Return on an entry. The librarian's own row asks rather
    /// than opening anything.
    fn open(&mut self, item: Item, beside: bool, window: &mut Window, cx: &mut Context<Self>) {
        if item.target == Target::Ask {
            self.tab(cx);
            return;
        }
        if let Some(app) = self.app.upgrade() {
            self.review_search(Some(&item), cx);
            app.update(cx, |t, cx| t.open_anything_item(item, beside, window, cx));
        }
    }

    fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(app) = self.app.upgrade() {
            self.review_search(None, cx);
            app.update(cx, |t, cx| t.close_open_anything(true, window, cx));
        }
    }
}

impl Threadbear {
    /// ⌘K: up, or down again if it's up.
    pub(crate) fn toggle_open_anything(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(open) = &self.anything {
            open.view.read(cx).review_search(None, cx);
            self.close_open_anything(true, window, cx);
            return;
        }
        let app = cx.entity();
        let (catalog, recent) = (self.anything_catalog(), self.anything_recent.clone());
        // Describing a thread to the librarian, once there's a runner to ask
        // and unless it has said it can't be asked.
        let client = self.client.clone();
        let ask_on = self.connected() && !self.anything_ask_off;
        let view = cx.new(|cx| AnythingBox::new(&app, catalog, recent, client, ask_on, window, cx));
        let before = window.focused(cx);
        let input = view.read(cx).input.clone();
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.anything = Some(OpenAnything { view, before });
        cx.notify();
    }

    /// Down, and the keyboard back where it was if nothing was opened.
    /// Hands back what had it, for an open that ends up taking nothing.
    pub(crate) fn close_open_anything(
        &mut self,
        give_back: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<FocusHandle> {
        let open = self.anything.take()?;
        if give_back {
            if let Some(before) = &open.before {
                window.focus(before, cx);
                crate::web_panels::keyboard_to_app(window);
            }
        }
        cx.notify();
        open.before
    }

    /// The app's pages as it has them now, each with its key.
    fn anything_pages(&self) -> Vec<PageEntry> {
        let entry = |page: Page, title: &str, key: Option<ShortcutCommand>| PageEntry {
            page,
            title: title.to_owned(),
            shortcut: key.and_then(|k| self.shortcut_display(k)),
        };
        let mut pages = vec![entry(
            Page::Inbox,
            "Inbox",
            Some(ShortcutCommand::ShowInbox),
        )];
        // Tasks has no key of its own, so this is the way to it from the
        // keyboard, with its button hidden too (left_bar.rs).
        if self.task_workspace_on() {
            pages.push(entry(Page::Tasks, "Tasks", None));
        }
        if self.schedules_supported {
            pages.push(entry(
                Page::Scheduled,
                "Scheduled",
                Some(ShortcutCommand::ShowScheduled),
            ));
        }
        if self.projects_supported {
            pages.push(entry(
                Page::Projects,
                "Projects",
                Some(ShortcutCommand::ShowProjects),
            ));
            pages.push(entry(
                Page::Librarian,
                "Librarian",
                Some(ShortcutCommand::ShowLibrarian),
            ));
        }
        pages.push(entry(
            Page::Recipes,
            "Recipes",
            Some(ShortcutCommand::ShowRecipes),
        ));
        // While the runner keeps the list (live_pages_list.rs).
        if self.live_pages.on {
            pages.push(entry(
                Page::LivePages,
                threadbear_core::live_pages::TITLE,
                Some(ShortcutCommand::ShowLivePages),
            ));
        }
        // The quilt's button is only in the left bar for a new square, so
        // this is the way to it the rest of the time (quilt.rs).
        if self.quilt_on() {
            pages.push(entry(Page::Quilt, "Quilt and achievements", None));
        }
        if self.plugins_page.on {
            pages.push(entry(
                Page::Plugins,
                threadbear_core::plugins_page::TITLE,
                Some(ShortcutCommand::ShowPlugins),
            ));
        }
        pages.push(entry(
            Page::Settings(None),
            "Settings",
            Some(ShortcutCommand::Settings),
        ));
        pages.push(entry(Page::Usage, "Usage", None));
        pages.push(entry(Page::Updates, "Updates", None));
        pages
    }

    fn anything_catalog(&self) -> Catalog {
        let tabs: Vec<(String, String)> = crate::settings_window::Tab::ALL
            .iter()
            .map(|t| (t.name().to_owned(), t.title().to_owned()))
            .collect();
        Catalog::new(
            self.threads.values().map(|t| &**t),
            &self.projects.list,
            self.anything_pages(),
            &tabs,
            &threadbear_core::sidebar::local_now(),
        )
        .with_live_pages(&self.live_pages.pages)
    }

    /// Something picked: the box goes and the thing opens, straight away.
    /// Beside is a thread in a panel of its own, or a panel next to the main
    /// one; for anything else it's the same as Return.
    pub(crate) fn open_anything_item(
        &mut self,
        item: Item,
        beside: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The box's field, while it has the keyboard (Return was pressed in
        // it). The box is still about while this runs, so its field still
        // counts as focused after the box is down.
        let field = window.focused(cx);
        let before = self.close_open_anything(false, window, cx);
        let key = item.kept_key().to_owned();
        // A live page is only ever found by its title, never under Recent.
        if item.kind != Kind::LivePage {
            self.note_recent(key.clone(), cx);
        }
        // In the activity log as the menu-like pick it is: which kind, and
        // whether beside, so `tb activity` shows how the box gets used.
        let kind = match item.kind {
            Kind::Thread if item.found() => "a thread the librarian found",
            Kind::Thread => "a thread",
            Kind::Panel => "a panel",
            Kind::Project => "a project",
            Kind::LivePage => "a live page",
            Kind::App => "a page",
            Kind::Ask => "the librarian",
        };
        crate::activity::menu_chosen(
            Some(format!(
                "Open Anything > {kind}{}",
                if beside { " beside" } else { "" }
            )),
            self.selected.clone(),
        );
        match item.target {
            Target::Thread(id) if beside => self.open_thread_in_panel(id, cx),
            Target::Thread(id) => {
                self.reveal_thread(&id, cx);
                let shown = self.selected.as_deref() == Some(id.as_str());
                self.open(id, window, cx);
                // The thread on screen already: `open` has nothing to do, so
                // its composer takes the keyboard as opening another's would.
                if shown {
                    if let Some(pane) = self.pane.clone() {
                        pane.update(cx, |p, cx| p.focus_composer(window, cx));
                    }
                }
            }
            Target::Project(id) => self.open_project_page(&id, cx),
            Target::LivePage(id) => self.open_anything_live_page(&id, beside, window, cx),
            Target::Page(page) => self.open_anything_page(page, window, cx),
            Target::Panel {
                id,
                thread,
                project,
            } => self.open_anything_panel(&key, &id, thread, project, beside, window, cx),
            // The librarian's own row asks from the box, and never gets here.
            Target::Ask => {}
        }
        // Whatever was opened that took nothing (a page, a project), the
        // keyboard goes back where it was: left on the box's field, it goes
        // with the box, and ⌘K and every other key find no one to hear them.
        let now = window.focused(cx);
        if now.is_none() || now == field {
            if let Some(before) = before {
                window.focus(&before, cx);
                crate::web_panels::keyboard_to_app(window);
            }
        }
        cx.notify();
    }

    fn open_anything_page(&mut self, page: Page, window: &mut Window, cx: &mut Context<Self>) {
        let command = match page {
            Page::Inbox => Command::ShowInbox,
            Page::Tasks => {
                self.reveal_ready_tasks();
                return self.show_activity_page(shell::SidebarMode::Tasks, window, cx);
            }
            Page::Scheduled => Command::ShowScheduled,
            Page::Projects => Command::ShowProjects,
            Page::Librarian => Command::ShowLibrarian,
            Page::Recipes => Command::ShowRecipes,
            Page::LivePages => Command::ShowLivePages,
            Page::Plugins => Command::ShowPlugins,
            Page::Settings(tab) => {
                self.open_settings(
                    tab.as_deref()
                        .and_then(crate::settings_window::Tab::from_name),
                    cx,
                );
                return;
            }
            Page::Quilt => return self.show_quilt(cx),
            Page::Usage => return self.show_activity_panel(shell::USAGE, cx),
            Page::Updates => return self.show_activity_panel(shell::UPDATES, cx),
        };
        self.run_command(command, window, cx);
    }

    /// Opens the Usage panel where it sits, or under the threads if closed.
    pub(crate) fn show_usage_panel(&mut self, cx: &mut Context<Self>) {
        self.show_activity_panel(shell::USAGE, cx);
    }

    /// One of the activity bar's panels, brought forward where it is, else
    /// under the threads as its button opens it (never closed, as a second
    /// click on the button would).
    fn show_activity_panel(&mut self, panel: &str, cx: &mut Context<Self>) {
        if self.dock.read(cx).layout().contains(panel) {
            self.dock.update(cx, |m, cx| {
                m.show(panel, &[], DockDrop::window(DockEdge::Left), cx)
            });
        } else {
            self.toggle_under_threads(panel, cx);
        }
    }

    /// A patch panel. Shown where it is when the open thread (or project
    /// page) has it from that place; otherwise on the project's page if its
    /// folder is in a project, which has its folders' panels on the rail,
    /// else on the newest thread that has it.
    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    fn open_anything_panel(
        &mut self,
        key: &str,
        id: &str,
        thread: String,
        project: Option<String>,
        beside: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let here = |this: &Self| {
            this.pane_thread().is_some_and(|t| {
                t.panels()
                    .iter()
                    .any(|p| p.id == id && rules::panel_key(p, &t) == key)
            })
        };
        if !here(self) {
            if let Some(project) = project.filter(|p| self.project(p).is_some()) {
                self.open_project_page(&project, cx);
            }
            if !here(self) {
                self.reveal_thread(&thread, cx);
                self.open(thread, window, cx);
            }
        }
        let shown = self.dock.read(cx).layout().contains(id);
        if beside && !shown {
            // Next to the main panel, as a thread's own panel goes.
            let drop = match self.dock.read(cx).layout().group_containing(shell::MAIN) {
                Some(main) => DockDrop::edge(main.id, DockEdge::Right),
                None => DockDrop::window(DockEdge::Right),
            };
            self.dock.update(cx, |m, cx| m.open(id, drop, cx));
        } else if shown {
            self.dock.update(cx, |m, cx| {
                m.show(id, &[], DockDrop::window(DockEdge::Right), cx)
            });
        } else {
            // Where its rail button puts it. A page still loading shows its
            // own spinner there.
            self.show_pane(id, cx);
        }
    }

    /// Recent: something opened, through the box or otherwise.
    pub(crate) fn note_recent(&mut self, key: String, cx: &mut Context<Self>) {
        if self.anything_recent.first() == Some(&key) {
            return;
        }
        self.anything_recent = rules::used(&key, &self.anything_recent);
        self.settings.saved.open_anything_recent = Some(self.anything_recent.clone());
        self.save_settings_soon(cx);
    }

    /// A patch panel that's come into sight (its rail button, an agent's
    /// show_panel, the box) goes in Recent too.
    pub(crate) fn note_panels_shown(
        &mut self,
        layout: &threadbear_dock::DockLayout,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.pane_thread() else {
            self.anything_panels_shown.clear();
            return;
        };
        let showing: std::collections::HashSet<String> = layout
            .panels()
            .into_iter()
            .filter(|p| Self::is_pane_section(p))
            .collect();
        for panel in thread.panels() {
            if showing.contains(&panel.id) && !self.anything_panels_shown.contains(&panel.id) {
                self.note_recent(rules::panel_key(&panel, &thread), cx);
            }
        }
        self.anything_panels_shown = showing;
    }

    /// The box over the window, or None while it's down: the box's own view,
    /// which draws itself.
    pub(crate) fn render_open_anything(&mut self) -> Option<AnyElement> {
        self.anything
            .as_ref()
            .map(|open| open.view.clone().into_any_element())
    }
}

impl Render for AnythingBox {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (input, scroll, catalog, groups) = (
            self.input.clone(),
            self.scroll.clone(),
            self.catalog.clone(),
            self.groups.clone(),
        );
        let picked = rules::picked(&groups, self.selected.as_deref()).map(|i| i.key.clone());
        let viewport = window.viewport_size();
        let zoom = style::zoomed(1.);
        let (window_w, window_h) = (
            f32::from(viewport.width) / zoom,
            f32::from(viewport.height) / zoom,
        );
        let width = WIDTH.min(window_w - 48.).max(280.);
        let top = (window_h * TOP_SHARE).clamp(24., 140.);
        // The list scrolls past what fits above the window's bottom edge.
        let list_max = (window_h - top - 48. - 56. - 40.).max(ROW_HEIGHT * 3.);
        let hairline = style::hairline(cx);
        // Spelled out, as the picture viewer's backdrop is: `black().opacity()`
        // came out clear here.
        let dim = gpui_kit::hsla(0., 0., 0., if cx.theme().is_dark() { 0.45 } else { 0.18 });
        let fill = if cx.theme().is_dark() {
            style::over_background(style::primary_opacity(cx, 0.06), cx)
        } else {
            cx.theme().background
        };

        let query_row = div()
            .id("anything-query")
            .flex_none()
            .px(px(16.))
            .py(px(12.))
            .border_b_1()
            .border_color(hairline)
            .text_size(px(size::BODY + 1.))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| {
                this.step(false, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| {
                this.step(true, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, action: &Enter, window, cx| {
                this.enter(action.secondary, window, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(|this, _: &Escape, window, cx| {
                this.close(window, cx);
                cx.stop_propagation();
            }))
            // Tab asks the librarian while its row is there; otherwise it's
            // the field's own.
            .capture_action(cx.listener(|this, _: &IndentInline, _, cx| {
                if this.tab(cx) {
                    cx.stop_propagation();
                }
            }))
            .child(
                Input::new(&input)
                    .appearance(false)
                    .pl(px(0.))
                    .text_size(px(size::BODY + 1.)),
            );

        let list = self.render_list(&catalog, &groups, picked.as_deref(), &scroll, list_max, cx);
        let footer = h_flex()
            .flex_none()
            .gap(px(18.))
            .px(px(16.))
            .py(px(8.))
            .border_t_1()
            .border_color(hairline)
            .text_size(px(size::DETAIL))
            .text_color(style::secondary_text(cx))
            .child(key_note("↵", "open", cx))
            .child(key_note("⌘↵", "open beside", cx))
            .child(key_note("esc", "close", cx));
        let panel = v_flex()
            .id("open-anything")
            .w(px(width))
            .rounded(px(CORNER))
            .overflow_hidden()
            .bg(fill)
            .border_1()
            .border_color(hairline)
            .shadow_lg()
            .occlude()
            // A press inside isn't one outside.
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(query_row)
            .child(list)
            .child(footer);
        // Anchored at the window's corner, as the picture viewer's
        // backdrop is: a bare absolute layer in a deferred element has
        // nothing to sit in, and its dim never showed.
        deferred(
            anchored()
                .position(point(gpui_kit::px(0.), gpui_kit::px(0.)))
                .child(
                    div()
                        .id("open-anything-dim")
                        .relative()
                        .w(viewport.width)
                        .h(viewport.height)
                        .bg(dim)
                        .occlude()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, window, cx| this.close(window, cx)),
                        )
                        .child(
                            div()
                                .absolute()
                                .top(px(top))
                                .left_0()
                                .right_0()
                                .flex()
                                .justify_center()
                                .child(panel),
                        ),
                ),
        )
        .with_priority(3)
    }
}

impl AnythingBox {
    fn render_list(
        &mut self,
        catalog: &Catalog,
        groups: &[Group],
        picked: Option<&str>,
        scroll: &ScrollHandle,
        max: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if groups.is_empty() {
            return div()
                .px(px(16.))
                .py(px(14.))
                .text_size(px(size::LABEL))
                .text_color(style::secondary_text(cx))
                .child("Nothing by that name. Try fewer letters.")
                .into_any_element();
        }
        // Headings and rows are the list's children in turn, so a row's place
        // among them is what the scroll handle goes to (`row_index`).
        let mut children: Vec<AnyElement> = Vec::new();
        for group in groups {
            children.push(
                div()
                    .px(px(16.))
                    .pt(px(10.))
                    .pb(px(4.))
                    .text_size(px(size::DETAIL))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(style::secondary_text(cx))
                    .child(group.title)
                    .into_any_element(),
            );
            for item in &group.items {
                let on = picked == Some(item.key.as_str());
                children.push(if item.kind == Kind::Ask {
                    self.render_ask_row(item, on, cx)
                } else {
                    self.render_row(catalog, item, on, cx)
                });
            }
            // What the librarian says when there's nothing to pick: no
            // thread like that, or why it couldn't answer.
            if let Some(note) = &group.note {
                children.push(
                    div()
                        .id("anything-note")
                        .test_support()
                        .role(Role::Note)
                        .aria_label(SharedString::from(note.clone()))
                        .min_h(px(ROW_HEIGHT + 4.))
                        .px(px(16.))
                        .py(px(7.))
                        .text_size(px(size::LABEL + 1.))
                        .text_color(style::secondary_text(cx))
                        .child(note.clone())
                        .into_any_element(),
                );
            }
        }
        div()
            .id("anything-list")
            .flex_none()
            .max_h(px(max))
            .pb(px(6.))
            .overflow_y_scroll()
            .track_scroll(scroll)
            .on_scroll(cx.listener(|this, _: &ScrollEvent, _, _| {
                this.effort.note_scroll(&this.scroll);
            }))
            .children(children)
            .into_any_element()
    }

    fn render_row(
        &mut self,
        catalog: &Catalog,
        item: &Item,
        on: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // Grey, not the accent: Mike asked for a quiet pick.
        let (selected_fill, hover) = (
            style::primary_opacity(cx, 0.09),
            style::primary_opacity(cx, 0.05),
        );
        let secondary = style::secondary_text(cx);
        let icon = match (&item.target, catalog.panel_thread(item.kept_key())) {
            (Target::Panel { id, .. }, Some(thread)) => {
                match thread.panels().into_iter().find(|p| &p.id == id) {
                    Some(panel) => match self.app.upgrade() {
                        Some(app) => crate::patch_icons::panel_face(
                            &panel,
                            thread,
                            &app.read(cx).sidebar.project_icons,
                            12.,
                            9.,
                            cx,
                        ),
                        None => crate::patch_icons::glyph(item.symbol, 12., Some(secondary)),
                    },
                    None => crate::patch_icons::glyph(item.symbol, 12., Some(secondary)),
                }
            }
            // A thread Mike didn't start: who did, as its sidebar row has
            // it, and brighter than the plain icon so the eye finds them
            // down the column.
            _ => match &item.byline {
                Some(by) => byline_glyph(&by.symbol, style::primary_opacity(cx, 0.85)),
                None => crate::patch_icons::glyph(item.symbol, 12., Some(secondary)),
            },
        };
        let tip: SharedString = row_tip(item).into();
        let picked = item.clone();
        let detail = item.detail.clone();
        // A thread the librarian found has its line on where the thread is
        // up to under the title, and one it wouldn't bet on is dimmer.
        let brief = item.brief.clone();
        let title_colour = if item.maybe {
            secondary
        } else {
            cx.theme().foreground
        };
        h_flex()
            .id(SharedString::from(format!("anything-row-{}", item.key)))
            .test_support()
            .role(Role::ListItem)
            .aria_selected(on)
            .aria_label(tip.clone())
            .h(px(if brief.is_some() {
                ROW_HEIGHT + 22.
            } else {
                ROW_HEIGHT + 4.
            }))
            .px(px(16.))
            .gap(px(10.))
            .cursor_pointer()
            .when(on, |s| s.bg(selected_fill))
            .when(!on, |s| s.hover(move |s| s.bg(hover)))
            .tip(tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open(picked.clone(), false, window, cx)
            }))
            .child(
                div()
                    .flex_none()
                    .size(px(20.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .bg(style::primary_opacity(cx, 0.07))
                    .child(icon),
            )
            .child(
                v_flex()
                    .min_w_0()
                    .gap(px(2.))
                    .child(
                        div()
                            .truncate()
                            .text_size(px(size::LABEL + 1.))
                            .text_color(title_colour)
                            .child(item.title.clone()),
                    )
                    .children(brief.map(|brief| {
                        div()
                            .truncate()
                            .text_size(px(size::DETAIL))
                            .text_color(secondary)
                            .child(brief)
                    })),
            )
            .children(item.badge.map(|n| {
                div()
                    .flex_none()
                    .px(px(6.))
                    .h(px(17.))
                    .flex()
                    .items_center()
                    .rounded_full()
                    .bg(style::primary_opacity(cx, 0.08))
                    .text_size(px(size::SMALL))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(secondary)
                    .child(if n > 99 {
                        "99+".to_owned()
                    } else {
                        n.to_string()
                    })
            }))
            .child(div().flex_1().min_w(px(8.)))
            .when(!detail.is_empty(), |s| {
                s.child(
                    div()
                        .flex_none()
                        .max_w(px(260.))
                        .truncate()
                        .text_size(px(size::DETAIL))
                        .text_color(secondary)
                        .child(detail),
                )
            })
            .into_any_element()
    }

    /// The librarian's own row: "Ask the librarian" with the Tab key on the
    /// right, or "Looking…" with a spinner once it's been asked. Quieter
    /// than the entries above it, which open things.
    fn render_ask_row(&mut self, item: &Item, on: bool, cx: &mut Context<Self>) -> AnyElement {
        let (selected_fill, hover) = (
            style::primary_opacity(cx, 0.09),
            style::primary_opacity(cx, 0.05),
        );
        let secondary = style::secondary_text(cx);
        let looking = self.asking.looking();
        let tip: SharedString = if looking {
            "The librarian is finding the thread this describes. Return opens it if it's sure"
        } else {
            "Ask the librarian which thread this describes (Tab)"
        }
        .into();
        let picked = item.clone();
        h_flex()
            .id("anything-row-ask")
            .test_support()
            .role(if looking {
                Role::ProgressIndicator
            } else {
                Role::ListItem
            })
            .aria_selected(on)
            .aria_label(SharedString::from(item.title.clone()))
            .h(px(ROW_HEIGHT + 4.))
            .px(px(16.))
            .gap(px(10.))
            .when(!looking, |s| s.cursor_pointer())
            .when(on, |s| s.bg(selected_fill))
            .when(!on && !looking, |s| s.hover(move |s| s.bg(hover)))
            .tip(tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open(picked.clone(), false, window, cx)
            }))
            .child(
                div()
                    .flex_none()
                    .size(px(20.))
                    .rounded(px(5.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .bg(style::primary_opacity(cx, 0.07))
                    .child(crate::patch_icons::glyph(item.symbol, 12., Some(secondary))),
            )
            .when(looking, |s| {
                s.child(Spinner::new().color(secondary).with_size(px(11.)))
            })
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(px(size::LABEL + 1.))
                    .text_color(secondary)
                    .child(item.title.clone()),
            )
            .child(div().flex_1().min_w(px(8.)))
            .when(!item.detail.is_empty(), |s| {
                s.child(
                    div()
                        .flex_none()
                        .text_color(secondary)
                        .child(key_cap(item.detail.clone(), cx)),
                )
            })
            .into_any_element()
    }
}

/// The runner's reply as the librarian's rules take it: a runner from
/// before the method is one with it off, and any other error is its words.
fn read_answer(answer: Result<Value, RpcError>) -> Result<ask::Answer, String> {
    match answer {
        Ok(v) => Ok(ask::decode(&v)),
        Err(e) if e.code == -32601 => Ok(ask::Answer::Off),
        Err(e) => Err(e.message),
    }
}

impl Threadbear {
    /// `dump`'s box, while it's up: what's typed, the groups and their
    /// entries as each line reads, and the pick.
    #[cfg(feature = "automation")]
    pub(crate) fn open_anything_dump(&self, cx: &App) -> Value {
        let Some(open) = &self.anything else {
            return Value::Null;
        };
        // What the box is showing, so a spec waits for the search to come
        // back rather than reading matches worked out here.
        let b = open.view.read(cx);
        let picked = rules::picked(&b.groups, b.selected.as_deref());
        json!({
            "query": b.query(cx),
            "matched": b.matched,
            "groups": b.groups.iter().map(|g| json!({ "title": g.title, "items": g.items.iter().map(line).collect::<Vec<_>>(), "note": g.note })).collect::<Vec<_>>(),
            // The threads Mike didn't start, with the symbol in each one's
            // icon and what hovering it says.
            "startedBy": b.groups.iter().flat_map(|g| g.items.iter().filter_map(|i| i.byline.as_ref().map(|by| json!({ "group": g.title, "title": i.title, "symbol": by.symbol, "tip": row_tip(i) })))).collect::<Vec<_>>(),
            "picked": picked.map(|i| i.title.clone()),
            "pickedFound": picked.is_some_and(|i| i.found()),
            "recent": self.anything_recent,
            // The librarian's side: whether it can be
            // asked, where it's up to, and the threads it found.
            "librarian": {
                "on": b.asking.on(),
                "state": match b.asking.state() {
                    ask::State::Quiet => "quiet",
                    ask::State::Offer => "offer",
                    ask::State::Pausing | ask::State::Looking { .. } => "looking",
                    ask::State::Found(_) => "found",
                    ask::State::Failed(_) => "failed",
                },
                "found": rules::flat(&b.groups).into_iter().filter(|i| i.found()).map(|i| json!({ "title": i.title, "detail": i.detail, "brief": i.brief, "sure": !i.maybe })).collect::<Vec<_>>(),
            },
        })
    }
}

/// One entry as the dump and the specs read it: "YouTube comments 4 | yt-channel-manager".
#[cfg(feature = "automation")]
fn line(item: &Item) -> String {
    let mut text = item.title.clone();
    if let Some(n) = item.badge {
        text.push_str(&format!(" {n}"));
    }
    if !item.detail.is_empty() {
        text.push_str(&format!(" | {}", item.detail));
    }
    text
}

/// The symbol for who started a thread, where its icon goes. One the
/// bundled set hasn't got (a tool names its own) is the sidebar's wrench,
/// not the dashed square, which is a panel's here.
fn byline_glyph(symbol: &str, colour: Hsla) -> AnyElement {
    icons::try_symbol(symbol)
        .or_else(|| icons::try_symbol(symbol.trim_end_matches(".fill")))
        .unwrap_or_else(|| icons::symbol("wrench.and.screwdriver"))
        .with_size(px(12.))
        .text_color(colour)
        .into_any_element()
}

/// What hovering an entry says it does, and for a thread Mike didn't start
/// who did ("Started by Schedule (no new footage)").
fn row_tip(item: &Item) -> String {
    match (&item.kind, &item.byline) {
        (Kind::Thread, Some(by)) => format!(
            "Open {} (⌘Return: in a panel of its own). {}",
            item.title, by.tip
        ),
        _ => plain_tip(item),
    }
}

fn plain_tip(item: &Item) -> String {
    match item.kind {
        Kind::Thread => format!("Open {} (⌘Return: in a panel of its own)", item.title),
        Kind::Panel => format!(
            "Show the {} panel (⌘Return: beside this thread)",
            item.title
        ),
        Kind::Project => format!("Open the {} project's page", item.title),
        Kind::LivePage => format!(
            "Show {} on the Live pages page (⌘Return: beside this thread)",
            item.title
        ),
        Kind::App => format!("Go to {}", item.title),
        // Drawn by `render_ask_row`, with its own.
        Kind::Ask => item.title.clone(),
    }
}

/// The child index of the picked row among the list's headings and rows.
fn row_index(groups: &[Group], selected: Option<&str>) -> Option<usize> {
    let key = rules::picked(groups, selected)?.key.clone();
    let mut index = 0;
    for group in groups {
        index += 1;
        for item in &group.items {
            if item.key == key {
                return Some(index);
            }
            index += 1;
        }
    }
    None
}

/// A key cap and what it does, along the foot.
fn key_note(key: &'static str, words: &'static str, cx: &App) -> impl IntoElement {
    h_flex().gap(px(6.)).child(key_cap(key, cx)).child(words)
}

/// A key as the foot and the librarian's row show one.
fn key_cap(key: impl Into<SharedString>, cx: &App) -> impl IntoElement {
    let key: SharedString = key.into();
    div()
        .px(px(5.))
        .py(px(1.))
        .rounded(px(4.))
        .border_1()
        .border_color(style::hairline(cx))
        .bg(style::primary_opacity(cx, 0.05))
        .text_size(px(size::SMALL))
        .child(key)
}

/// The script's `anything`: `{"open": true}` puts the box up (and false
/// down), `"text"` types in it as a person would, replacing what's there,
/// and `"pick": "<title>"` clicks that entry (`"beside": true` for ⌘Return).
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    if let Some(open) = cmd["open"].as_bool() {
        if open != app.read(cx).anything.is_some() {
            app.update(cx, |t, cx| t.toggle_open_anything(window, cx));
        }
    }
    if let Some(text) = cmd["text"].as_str() {
        let view = app
            .read(cx)
            .anything
            .as_ref()
            .map(|o| o.view.clone())
            .ok_or("the box isn't up")?;
        let input = view.read(cx).input.clone();
        input.update(cx, |s, cx| s.set_value(text.to_owned(), window, cx));
        // set_value doesn't say Change, as a person's typing does.
        view.update(cx, |b, cx| b.typed(cx));
    }
    if let Some(title) = cmd["pick"].as_str() {
        let view = app
            .read(cx)
            .anything
            .as_ref()
            .map(|o| o.view.clone())
            .ok_or("the box isn't up")?;
        let item = view.update(cx, |b, cx| {
            let groups = b.groups_now(cx);
            rules::flat(&groups)
                .into_iter()
                .find(|i| i.title == title)
                .cloned()
        });
        let item = item.ok_or_else(|| format!("nothing called {title:?} in the box"))?;
        let beside = cmd["beside"].as_bool().unwrap_or(false);
        // Through the box, as a click is: the librarian's row asks there.
        view.update(cx, |b, cx| b.open(item, beside, window, cx));
    }
    Ok(json!("ok"))
}
