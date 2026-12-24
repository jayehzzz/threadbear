//! The Tasks page's saved views
//! (docs/protocol/task-workspace.md, "Saved views (desktop)"): their rows in
//! the left bar, making one or changing one by saying it (`tasks.parseView`),
//! the open view's chips, which change it at once, one level of Undo, and
//! where the list is kept: in the settings file, and through the runner in
//! the user's synced preferences (`userPrefs.taskViews`) when it carries
//! them. The views and their matching are `threadbear_core::task_views`.
//! The dialog a sentence is said into is task_view_dialog.rs; the top of the
//! page the chips sit in is task_workspace.rs.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::project_tasks::TaskMenuAction;
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use crate::task_workspace::Filter;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::input::{InputEvent, InputState, TextareaState};
use gpui_kit::component::menu::PopupMenu;
use gpui_kit::component::{h_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::project_tasks::{status_of_list, ProjectTask, Standing, StatusGroup};
use threadbear_core::task_calendar::TaskLayout;
use threadbear_core::task_capture::today;
use threadbear_core::task_view::Show;
use threadbear_core::task_views::{
    self as views, At, BadgeColor, ChipOp, Clause, Clock, Condition, Field, Join, Op, ParsedView,
    Refused, TaskView, ViewFilter,
};
use threadbear_core::user_prefs::{TaskViewsSync, UserPrefsPatch};

mod days;
pub(crate) mod icon_picker;

/// What the page is filtered by, resolved: a view, a project, or nothing.
#[derive(Clone, Debug)]
pub(crate) enum Lens {
    All,
    View(Box<TaskView>),
    Project(String),
}

impl Lens {
    pub(crate) fn matches(&self, task: &ProjectTask, standing: Standing, clock: &Clock) -> bool {
        match self {
            Self::All => true,
            Self::View(view) => view.matches(task, standing, clock),
            Self::Project(id) => task.memberships().contains(id),
        }
    }

    /// The filter menu's switches as they apply here.
    pub(crate) fn show(&self, base: Show) -> Show {
        match self {
            Self::View(view) => view.show(base),
            _ => base,
        }
    }

    pub(crate) fn view(&self) -> Option<&TaskView> {
        match self {
            Self::View(view) => Some(view),
            _ => None,
        }
    }
}

/// The sentence said in the dialog (task_view_dialog.rs): for a new view
/// (`target` None), or for the open view to change (Edit).
pub(crate) struct SentenceBox {
    pub(crate) target: Option<String>,
    pub(crate) input: Entity<TextareaState>,
    /// Why the last sentence wasn't used, under the box in the dialog.
    pub(crate) note: Option<String>,
    /// The dialog's layer while it's up, so only it is closed.
    pub(crate) dialog: Option<usize>,
    _sub: Subscription,
}

/// Saying a view or renaming one. Every move between these is one of
/// `Threadbear`'s methods below (`start_new_view`, `start_changing_view`,
/// `send_view_sentence`, `land_parsed_view`, `close_view_dialog`,
/// `make_view_by_hand`, `cancel_view_edit`, `start_renaming_view`,
/// `commit_view_rename`), nowhere else. The dialog is up in `Typing` and
/// `Parsing` and in no other. A change itself is never pending: it's saved
/// as it's made (`edit_views`).
#[derive(Default)]
pub(crate) enum ViewEdit {
    #[default]
    Idle,
    /// The dialog is up with its box focused.
    Typing { sentence: SentenceBox },
    /// Sent to the runner: the dialog's box is disabled with a spinner.
    Parsing { sentence: SentenceBox, request: u64 },
    /// The open view's name, edited in the page's title.
    Renaming {
        id: String,
        input: Entity<InputState>,
        _sub: Subscription,
    },
}

impl ViewEdit {
    /// The sentence the dialog shows, while it's up.
    pub(crate) fn find_dialog_sentence(&self) -> Option<&SentenceBox> {
        match self {
            Self::Typing { sentence } | Self::Parsing { sentence, .. } => Some(sentence),
            _ => None,
        }
    }

    pub(crate) fn find_dialog_sentence_mut(&mut self) -> Option<&mut SentenceBox> {
        match self {
            Self::Typing { sentence } | Self::Parsing { sentence, .. } => Some(sentence),
            _ => None,
        }
    }

    pub(crate) fn is_parsing(&self) -> bool {
        matches!(self, Self::Parsing { .. })
    }

    /// The name box, while that view's name is being edited.
    pub(crate) fn find_rename_input(&self, view_id: &str) -> Option<&Entity<InputState>> {
        match self {
            Self::Renaming { id, input, .. } if id == view_id => Some(input),
            _ => None,
        }
    }
}

/// The views list and the pick before the last change, for Undo: one level.
/// Shown while the page shows `shown_on`, the pick the change left.
pub(crate) struct ViewUndo {
    views: Vec<TaskView>,
    filter: Filter,
    pub(crate) shown_on: Filter,
}

/// What a view's menu or one of the open view's chips does.
#[derive(Clone, Debug)]
pub(crate) enum ViewAction {
    Rename(String),
    Edit(String),
    /// The card of icons under its row (icon_picker.rs).
    ChangeIcon(String),
    Duplicate(String),
    /// Asks first when the view holds a Tasks badge.
    Delete(String),
    /// A view given a Tasks badge's colour (taken off the view that had
    /// it), or (None) its colour taken away.
    Badge(String, Option<BadgeColor>),
    /// Its open tasks put in the Inbox, or taken out (inbox_tasks.rs).
    Inbox(String, bool),
    /// The Tasks button's None: that colour's badge goes.
    TakeBadge(BadgeColor),
    /// An op picked from a chip's op menu, and where that menu was.
    SetOp(ChipRef, ChipOp, Point<Pixels>),
    /// Values ticked on a chip's menu (one, or a status group's together),
    /// and where that menu was, to open it again there.
    Tick(ChipRef, Vec<String>, Point<Pixels>),
    Remove(ChipRef),
    /// A chip's Or… (And… on an "or" line): another condition beside it,
    /// joined the other way to the line.
    AddChoice(At, Condition),
    /// A field picked from a ＋: a dashed chip for it there.
    StartChip(Field, Place, Point<Pixels>),
    /// ＋'s Group: an empty box on the line, its own fields menu open.
    StartGroup(Point<Pixels>),
    /// The first joiner's menu: how the whole line joins.
    SetJoin(Join),
}

/// Which chip on the open view's line: a saved condition, the dashed one
/// being added, or one finished in the new group (not saved till it has two).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChipRef {
    Saved(At),
    Dashed,
    Held(usize),
}

/// Where a dashed chip goes when it's finished: the end of the line, a
/// saved group (its entry), or the new group.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Place {
    Line,
    Group(usize),
    NewGroup,
}

/// A chip being added: its field and op picked, no value yet.
#[derive(Clone, Copy, Debug)]
pub(crate) struct DashedChip {
    field: Field,
    /// None until an op is picked, for `threads`, which has only the empty
    /// ops.
    op: Option<Op>,
    place: Place,
}

/// What's on the open view's line but not saved: on this Mac alone, never
/// in Undo. The dashed chip and a chip's op with nothing ticked or picked go
/// when their menu or calendar closes with nothing done; the new group when
/// it closes empty. All of it goes when another view is picked.
#[derive(Default)]
pub(crate) struct Pending {
    /// The view it's on.
    view: Option<String>,
    chip: Option<DashedChip>,
    /// The new group's finished conditions, till it has two and is saved.
    group: Option<Vec<Condition>>,
    /// A chip whose op was changed to one its values can't fill
    /// (`Refused::NeedsValue`): shown so, with nothing ticked or picked, till
    /// a value or its days are.
    op: Option<(ChipRef, Op)>,
    /// The calendar open on a chip with a date op (days.rs).
    days: Option<days::DayPicker>,
    /// A press on a chip's own values closed its calendar: that click
    /// doesn't open it again.
    closed: crate::due_calendar::ClosedOutside,
    /// The menu (or calendar) whose closing, with nothing done, ends what's pending.
    menu: u64,
    _watch: Vec<Subscription>,
    /// Where each chip's values (or op) part was last drawn, by `chip_key`,
    /// so the dashed one's menu, and any one's calendar, opens under it.
    drawn: std::rc::Rc<std::cell::RefCell<std::collections::HashMap<String, Bounds<Pixels>>>>,
    /// The menu (by `menu`'s count) drawn under the dashed chip rather
    /// than where it was asked for.
    follow: Option<u64>,
    /// The last menu opened from the line (a chip's, the joiner's, a ＋'s):
    /// its rows point at entries by where they were, so it's closed when
    /// another list replaces this one.
    line_menu: Option<WeakEntity<PopupMenu>>,
}

impl Pending {
    fn on(&self, view: &str) -> bool {
        self.view.as_deref() == Some(view)
    }

    /// Its menu closed with nothing picked: the dashed chip and an op with
    /// no value go, and the new group if nothing's in it.
    fn close_unfinished(&mut self) {
        self.chip = None;
        self.op = None;
        if self.group.as_ref().is_some_and(Vec::is_empty) {
            self.group = None;
        }
    }

    fn clear(&mut self) {
        let menu = self.menu;
        let drawn = self.drawn.clone();
        let line_menu = self.line_menu.take();
        *self = Self {
            menu,
            drawn,
            line_menu,
            ..Self::default()
        };
    }

    fn held(&self, i: usize) -> Option<&Condition> {
        self.group.as_ref()?.get(i)
    }
}

/// A chip as its parts' ids have it.
fn chip_key(chip: ChipRef) -> String {
    match chip {
        ChipRef::Saved(At {
            entry,
            choice: Some(choice),
        }) => format!("{entry}-{choice}"),
        ChipRef::Saved(At {
            entry,
            choice: None,
        }) => entry.to_string(),
        ChipRef::Dashed => "new".to_owned(),
        ChipRef::Held(i) => format!("held-{i}"),
    }
}

/// The row that adds a choice beside a chip, by how it joins.
fn choice_word(join: Join) -> &'static str {
    match join {
        Join::Or => "Or…",
        Join::And => "And…",
    }
}

/// A view row picked up to move it.
#[derive(Clone)]
struct DraggedView {
    id: String,
    name: SharedString,
    symbol: &'static str,
}

/// What follows the pointer while a view row is dragged.
struct ViewGhost {
    name: SharedString,
    symbol: &'static str,
}

impl Render for ViewGhost {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        h_flex()
            .w(px(200.))
            .px(px(8.))
            .py(px(6.))
            .gap(px(8.))
            .rounded(px(6.))
            .bg(cx.theme().background)
            .border_1()
            .border_color(style::hairline(cx))
            .shadow_lg()
            .text_size(px(style::size::SIDEBAR_TITLE))
            .child(crate::icons::symbol(self.symbol).with_size(px(14.)))
            .child(div().truncate().child(self.name.clone()))
    }
}

fn input_text(input: &Entity<InputState>, cx: &App) -> String {
    input.read(cx).value().trim().to_owned()
}

fn sentence_text(input: &Entity<TextareaState>, cx: &App) -> String {
    input.read(cx).value().trim().to_owned()
}

// The storage seam: the only places `taskViews` is read or written. The
// settings file keeps a copy, so the page opens at once and works offline;
// when the runner carries the field (`TaskViewsSync::Synced`) every change
// goes up whole through the userPrefs save queue, and a newer list from
// another device replaces this one.
impl Threadbear {
    pub(crate) fn list_task_views(&self) -> &[TaskView] {
        self.settings.saved.task_views.as_deref().unwrap_or(&[])
    }

    /// Every write. One that isn't a change made from the page's top
    /// (deleting a view, say) leaves nothing to undo: `edit_views` sets
    /// that after.
    pub(crate) fn write_task_views(
        &mut self,
        change: impl FnOnce(&mut Vec<TaskView>),
        cx: &mut Context<Self>,
    ) {
        self.tasks.page.undo = None;
        let before = self.list_task_views().to_vec();
        let mut list = before.clone();
        change(&mut list);
        list.truncate(views::VIEWS_MAX);
        self.settings.saved.task_views = Some(list);
        // Unsynced, the list before the first change is the base the
        // backend's is merged against; synced, it all goes up now.
        if self.user_prefs_sync.task_views_sync() == TaskViewsSync::Synced {
            self.settings.saved.task_views_base = None;
        } else if self.settings.saved.task_views_base.is_none() {
            self.settings.saved.task_views_base = Some(before.clone());
        }
        self.save_settings_soon(cx);
        self.save_task_views_up(before, false, cx);
        cx.notify();
    }

    /// The list as it is now, to the user's synced preferences, with what it
    /// was before to go back to if that's refused. `only_if_unset` for the
    /// starters, which never replace a list another device saved.
    fn save_task_views_up(
        &mut self,
        before: Vec<TaskView>,
        only_if_unset: bool,
        cx: &mut Context<Self>,
    ) {
        if self.user_prefs_sync.task_views_sync() != TaskViewsSync::Synced {
            return;
        }
        let patch = UserPrefsPatch {
            task_views: Some(self.list_task_views().to_vec()),
            ..Default::default()
        };
        let baseline = UserPrefsPatch {
            task_views: Some(before),
            ..Default::default()
        };
        if let Some(save) = self
            .user_prefs_sync
            .queue_save(patch, only_if_unset, baseline)
        {
            self.send_user_prefs_save(save, cx);
        }
    }

    /// The backend's list as last heard, again: after an update's takeover
    /// re-reads the settings file the outgoing app left.
    pub(crate) fn adopt_synced_task_views(&mut self, cx: &mut Context<Self>) {
        if self.user_prefs_sync.task_views_sync() != TaskViewsSync::Synced {
            return;
        }
        if let Some(list) = self.user_prefs_sync.find_synced_task_views() {
            let list = list.to_vec();
            self.take_server_task_views(list, cx);
        }
    }

    /// A list from the backend. Changes made on this Mac before it was
    /// synced are merged with it (`views::merge_views`), not replaced, and
    /// the merge goes up once it's synced.
    pub(crate) fn take_server_task_views(&mut self, server: Vec<TaskView>, cx: &mut Context<Self>) {
        let Some(base) = self.settings.saved.task_views_base.clone() else {
            self.adopt_task_views(server, cx);
            return;
        };
        let merged = views::merge_views(&base, self.list_task_views(), &server);
        if merged == server {
            self.settings.saved.task_views_base = None;
            self.adopt_task_views(server, cx);
            self.save_settings_soon(cx);
            return;
        }
        let synced = self.user_prefs_sync.task_views_sync() == TaskViewsSync::Synced;
        // Not synced yet: merged against this list next time.
        self.settings.saved.task_views_base = (!synced).then(|| server.clone());
        self.adopt_task_views(merged, cx);
        self.save_settings_soon(cx);
        if synced {
            self.save_task_views_up(server, false, cx);
        }
    }

    /// Changes made on this Mac before the list was synced, where the
    /// backend has no list: they go up as the first one (`onlyIfUnset`), and
    /// the base stays until the backend's answer is merged.
    pub(crate) fn send_unsynced_task_views(&mut self, cx: &mut Context<Self>) {
        // After the starters (make_starter_views_once calls this too), so
        // they go up with the changes rather than never being made.
        if self.user_prefs_sync.task_views_sync() == TaskViewsSync::Synced
            && self.settings.saved.task_view_starters == Some(true)
            && self.settings.saved.task_views_base.is_some()
            && self.user_prefs_sync.find_synced_task_views().is_none()
        {
            self.save_task_views_up(Vec::new(), true, cx);
        }
    }

    /// A list from the backend (another device's, or this one's put back
    /// after a refused save) replaces this one. It counts as having had the
    /// starters, and a view that was open and has gone leaves All tasks.
    pub(crate) fn adopt_task_views(&mut self, list: Vec<TaskView>, cx: &mut Context<Self>) {
        let saved = &mut self.settings.saved;
        if saved.task_views.as_ref() == Some(&list) && saved.task_view_starters == Some(true) {
            return;
        }
        saved.task_views = Some(list);
        saved.task_view_starters = Some(true);
        // Undo would put back a list that's been replaced, and what's
        // pending points at groups by where they were.
        self.tasks.page.undo = None;
        self.drop_pending();
        self.close_line_menu();
        self.save_settings_soon(cx);
        self.settle_task_filter();
        cx.notify();
    }
}

impl Threadbear {
    pub(crate) fn find_task_view(&self, id: &str) -> Option<&TaskView> {
        self.list_task_views().iter().find(|v| v.id == id)
    }

    /// The starters, once, when the first task list has come (so the tag
    /// views have their tags). After that the list is the user's. A list
    /// from before the mark was kept gets them if it never had them
    /// (`has_had_starters`), ahead of the views he made. Not while the
    /// runner may yet say there's a synced list: that one is adopted
    /// instead (`apply_user_prefs_snapshot`).
    pub(crate) fn make_starter_views_once(&mut self, cx: &mut Context<Self>) {
        if self.user_prefs_sync.task_views_sync() == TaskViewsSync::Asking {
            return;
        }
        if self.settings.saved.task_view_starters == Some(true) {
            self.move_old_pressing_on(cx);
            return;
        }
        self.settings.saved.task_view_starters = Some(true);
        if self.settings.saved.task_views.is_some()
            && views::has_had_starters(self.list_task_views())
        {
            self.save_settings_soon(cx);
            self.move_old_pressing_on(cx);
            return;
        }
        let tasks: Vec<&ProjectTask> = self.tasks.by_project.values().flatten().collect();
        let tags = views::list_open_tags(&tasks);
        let own = self.list_task_views().to_vec();
        self.settings.saved.task_views = Some(views::starters_before(
            own.clone(),
            tags.iter().map(String::as_str),
        ));
        self.save_settings_soon(cx);
        self.save_task_views_up(own, true, cx);
        cx.notify();
    }

    /// A list from before badges came from views has the built-in
    /// Pressing: it becomes an ordinary view showing what this Mac's old
    /// badge rules counted, holding the amber badge, and the list is saved
    /// (and goes up) like any change. Not once any view holds a badge: that
    /// list has moved on already, on another device. Called wherever the
    /// starters might be made, so once it's known whether a synced list is
    /// coming.
    fn move_old_pressing_on(&mut self, cx: &mut Context<Self>) {
        let rules = self.settings.saved.task_badge.clone().unwrap_or_default();
        if let Some(moved) = views::migrate_pressing(self.list_task_views(), &rules) {
            self.write_task_views(|list| *list = moved, cx);
        }
    }

    /// What the list is filtered by now: the left bar's pick (a view since
    /// deleted is All tasks).
    pub(crate) fn task_lens(&self) -> Lens {
        match &self.tasks.page.filter {
            Filter::All => Lens::All,
            Filter::View(id) => self
                .find_task_view(id)
                .map_or(Lens::All, |v| Lens::View(Box::new(v.clone()))),
            Filter::Project(id) => Lens::Project(id.clone()),
        }
    }

    /// Whether a task shows under the left bar's pick, before the switches.
    pub(crate) fn task_lens_matches(&self, task: &ProjectTask) -> bool {
        self.task_lens().matches(
            task,
            self.task_standing(task),
            &Clock::local(crate::now_ms()),
        )
    }

    /// Picking a view that's gone, or one in the back/forward history,
    /// shows All tasks.
    pub(crate) fn settle_task_filter(&mut self) {
        let gone = match &self.tasks.page.filter {
            Filter::View(id) => self.find_task_view(id).is_none(),
            _ => false,
        };
        if gone {
            self.tasks.page.filter = Filter::All;
        }
        self.drop_stray_icon_picker();
    }

    /// The saved view open now, if a saved view is.
    pub(crate) fn find_open_view(&self) -> Option<&TaskView> {
        match &self.tasks.page.filter {
            Filter::View(id) => self.find_task_view(id),
            _ => None,
        }
    }

    fn new_view_seed(&mut self) -> u64 {
        self.tasks.page.next_view_seed += 1;
        u64::try_from(crate::now_ms())
            .unwrap_or_default()
            .wrapping_mul(31)
            .wrapping_add(self.tasks.page.next_view_seed)
    }

    fn sentence_box(
        &mut self,
        target: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> SentenceBox {
        let placeholder = if target.is_some() {
            "also anything urgent"
        } else {
            "e.g. overdue or due this week, not in the backlog"
        };
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 6)
                .submit_on_enter(true)
                .placeholder(placeholder)
        });
        // Shift-Return adds a line, and says so with a PressEnter too.
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { shift: false, .. } = ev {
                this.send_view_sentence(window, cx);
            }
        });
        SentenceBox {
            target,
            input,
            note: None,
            dialog: None,
            _sub: sub,
        }
    }

    /// "＋ New view": the dialog comes up, its box focused.
    pub(crate) fn start_new_view(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if window.has_active_dialog(cx) {
            return;
        }
        if self.list_task_views().len() >= views::VIEWS_MAX {
            self.show_error(
                format!(
                    "There's room for {} views. Delete one to make another.",
                    views::VIEWS_MAX
                ),
                cx,
            );
            return;
        }
        let sentence = self.sentence_box(None, window, cx);
        self.tasks.page.edit = ViewEdit::Typing { sentence };
        self.set_mode(crate::shell::SidebarMode::Tasks, cx);
        self.open_view_dialog(window, cx);
        cx.notify();
    }

    /// Edit, or Edit… on a view's row: that view, and the dialog over it to
    /// say what to change.
    pub(crate) fn start_changing_view(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if window.has_active_dialog(cx) || self.find_task_view(id).is_none() {
            return;
        }
        self.tasks.page.filter = Filter::View(id.to_owned());
        let sentence = self.sentence_box(Some(id.to_owned()), window, cx);
        self.tasks.page.edit = ViewEdit::Typing { sentence };
        self.set_mode(crate::shell::SidebarMode::Tasks, cx);
        self.open_view_dialog(window, cx);
        cx.notify();
    }

    /// The dialog went down (Cancel, Escape, a press outside, or a sentence
    /// used). Once one's used the state's already moved on, and this leaves it.
    pub(crate) fn close_view_dialog(&mut self, cx: &mut Context<Self>) {
        if self.tasks.page.edit.find_dialog_sentence().is_some() {
            self.tasks.page.edit = ViewEdit::Idle;
            cx.notify();
        }
    }

    /// "Pick filters by hand", when nothing could be read for a new view:
    /// an empty one called "New view", picked, its name ready to type.
    pub(crate) fn make_view_by_hand(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ViewEdit::Typing { sentence } = std::mem::take(&mut self.tasks.page.edit) else {
            return;
        };
        let dialog = sentence.dialog;
        self.close_view_dialog_layer(dialog, window, cx);
        let name = views::unique_name("New view", self.list_task_views());
        let view = self.make_empty_view(name);
        let id = view.id.clone();
        if self.add_view(view, cx) {
            // Once the dialog has given the keys back.
            cx.defer_in(window, move |this, window, cx| {
                this.start_renaming_view(&id, window, cx);
            });
        }
    }

    fn make_empty_view(&mut self, name: String) -> TaskView {
        let seed = self.new_view_seed();
        TaskView {
            id: views::new_view_id(seed, self.list_task_views()),
            name,
            prompt: None,
            builtin: None,
            filter: ViewFilter::default(),
            sort: None,
            group: None,
            extra: Default::default(),
        }
    }

    /// A view made: at the end of the list, picked, with Undo to take it
    /// away and go back. False when there's no room.
    fn add_view(&mut self, view: TaskView, cx: &mut Context<Self>) -> bool {
        if self.list_task_views().len() >= views::VIEWS_MAX {
            self.show_error(format!("There's room for {} views.", views::VIEWS_MAX), cx);
            return false;
        }
        let show = Filter::View(view.id.clone());
        self.edit_views(show, |list| list.push(view), cx);
        self.set_mode(crate::shell::SidebarMode::Tasks, cx);
        true
    }

    /// Return in the dialog's box, its button, or an example: asks the
    /// runner to read it, with the view as it is when it's a change.
    pub(crate) fn send_view_sentence(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ViewEdit::Typing { mut sentence } = std::mem::take(&mut self.tasks.page.edit) else {
            return;
        };
        let said: String = sentence_text(&sentence.input, cx)
            .chars()
            .take(views::PROMPT_CHARS_MAX)
            .collect();
        if said.is_empty() {
            self.tasks.page.edit = ViewEdit::Typing { sentence };
            return;
        }
        let mut params = json!({ "text": said });
        let changing = sentence
            .target
            .as_deref()
            .and_then(|id| self.find_task_view(id))
            .map(TaskView::as_current);
        let is_change = changing.is_some();
        if let Some(current) = changing {
            params["current"] = current;
        }
        sentence.note = None;
        self.tasks.page.next_parse += 1;
        let request = self.tasks.page.next_parse;
        self.tasks.page.edit = ViewEdit::Parsing { sentence, request };
        cx.notify();
        let going = crate::call_action(self.client.clone(), "tasks.parseView", params);
        cx.spawn_in(window, async move |this, cx| {
            let result = going.await;
            this.update_in(cx, |this, window, cx| {
                let parsed = match result {
                    Ok(value) => serde_json::from_value::<ParsedView>(value).unwrap_or_default(),
                    Err(error) => ParsedView {
                        reason: Some(views::parse_refusal(error.code, &error.message, is_change)),
                        // Its own reason shows, not the one for an answer
                        // that left this out.
                        changed: Some(true),
                        ..ParsedView::default()
                    },
                };
                this.land_parsed_view(request, &said, parsed, window, cx);
            })
            .ok();
        })
        .detach();
    }

    /// The runner's answer. Read: the view is made or changed and saved,
    /// the dialog goes, and what couldn't be used is the amber line under
    /// the chips. Not read: the dialog stays up saying why.
    fn land_parsed_view(
        &mut self,
        request: u64,
        said: &str,
        parsed: ParsedView,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !matches!(&self.tasks.page.edit, ViewEdit::Parsing { request: r, .. } if *r == request) {
            return;
        }
        let ViewEdit::Parsing { mut sentence, .. } = std::mem::take(&mut self.tasks.page.edit)
        else {
            return;
        };
        let target = sentence.target.clone();
        // A runner from before changes in words read it as a new view.
        let refused = (target.is_some() && parsed.changed != Some(true))
            .then(|| views::OLD_RUNNER.to_owned());
        let note = parsed.note();
        let read = match (refused, parsed.view) {
            (None, Some(read)) => read,
            (refused, _) => {
                sentence.note = refused.or(note);
                sentence.input.update(cx, |s, cx| s.focus(window, cx));
                crate::web_panels::keyboard_to_app(window);
                self.tasks.page.edit = ViewEdit::Typing { sentence };
                cx.notify();
                return;
            }
        };
        self.close_view_dialog_layer(sentence.dialog, window, cx);
        let shown = match target {
            Some(id) => {
                if self.find_task_view(&id).is_none() {
                    cx.notify();
                    return;
                }
                let show = Filter::View(id.clone());
                self.edit_views(
                    show.clone(),
                    |list| {
                        if let Some(v) = list.iter_mut().find(|v| v.id == id) {
                            v.take_change(read);
                        }
                    },
                    cx,
                );
                show
            }
            None => {
                let name = views::tidy_name(&read.name)
                    .unwrap_or_else(|| views::unique_name("New view", self.list_task_views()));
                let mut view = self.make_empty_view(name);
                view.filter = read.filter;
                view.sort = read.sort;
                view.group = read.group;
                view.prompt = Some(said.to_owned());
                let show = Filter::View(view.id.clone());
                if !self.add_view(view, cx) {
                    return;
                }
                show
            }
        };
        self.tasks.page.view_note = note.map(|note| (shown, note));
        cx.notify();
    }

    /// Escape or Cancel: nothing changes.
    pub(crate) fn cancel_view_edit(&mut self, cx: &mut Context<Self>) {
        if !matches!(self.tasks.page.edit, ViewEdit::Idle) {
            self.tasks.page.edit = ViewEdit::Idle;
            cx.notify();
        }
    }

    /// The view picked, its name in the page's title a box to type in.
    pub(crate) fn start_renaming_view(
        &mut self,
        id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(view) = self.find_task_view(id) else {
            return;
        };
        let name = view.name.clone();
        let input = cx.new(|cx| InputState::new(window, cx).default_value(name));
        // Return or a click away saves it; Escape (in the title) doesn't.
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } | InputEvent::Blur = ev {
                this.commit_view_rename(cx);
            }
        });
        // The whole name selected, so typing replaces it.
        input.update(cx, |s, cx| s.select_all(window, cx));
        let handle = input.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
        crate::web_panels::keyboard_to_app(window);
        self.tasks.page.filter = Filter::View(id.to_owned());
        self.tasks.page.edit = ViewEdit::Renaming {
            id: id.to_owned(),
            input,
            _sub: sub,
        };
        self.set_mode(crate::shell::SidebarMode::Tasks, cx);
        cx.notify();
    }

    fn commit_view_rename(&mut self, cx: &mut Context<Self>) {
        let ViewEdit::Renaming { id, input, .. } = std::mem::take(&mut self.tasks.page.edit) else {
            return;
        };
        let name = views::tidy_name(&input_text(&input, cx));
        let same = self.find_task_view(&id).map(|v| v.name.clone()) == name;
        if let (Some(name), false) = (name, same) {
            self.edit_views(
                Filter::View(id.clone()),
                |list| {
                    if let Some(v) = list.iter_mut().find(|v| v.id == id) {
                        v.name = name;
                    }
                },
                cx,
            );
        }
        cx.notify();
    }

    fn duplicate_view(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(mut copy) = self.find_task_view(id).cloned() else {
            return;
        };
        if self.list_task_views().len() >= views::VIEWS_MAX {
            return;
        }
        let seed = self.new_view_seed();
        copy.id = views::new_view_id(seed, self.list_task_views());
        copy.name = views::tidy_name(&format!("{} copy", copy.name)).unwrap_or(copy.name);
        // One view holds each badge: the copy has none, and shows nothing
        // in the Inbox until it's asked to.
        copy.set_badge(None);
        copy.set_in_inbox(false);
        let new_id = copy.id.clone();
        self.write_task_views(
            |list| {
                let at = list
                    .iter()
                    .position(|v| v.id == id)
                    .map_or(list.len(), |i| i + 1);
                list.insert(at, copy);
            },
            cx,
        );
        self.tasks.page.filter = Filter::View(new_id);
    }

    /// Delete on a view's menu. One holding a Tasks badge asks first, as
    /// that badge goes with it.
    fn ask_to_delete_view(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.find_task_view(id) else {
            return;
        };
        let Some(color) = views::find_view_badge(self.list_task_views(), id) else {
            self.delete_view(id, cx);
            return;
        };
        let title = format!("Delete \u{201C}{}\u{201D}?", view.name);
        let description = format!(
            "The {} Tasks badge counts this view. Delete it and that badge goes until you give another view its colour.",
            color.label().to_lowercase()
        );
        let (entity, id) = (cx.entity().downgrade(), id.to_owned());
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (entity, id) = (entity.clone(), id.clone());
            alert
                .title(title.clone())
                .description(description.clone())
                .button_props(
                    gpui_kit::component::dialog::DialogButtonProps::default()
                        .ok_text("Delete")
                        .show_cancel(true),
                )
                .on_ok(move |_, _, cx| {
                    entity.update(cx, |this, cx| this.delete_view(&id, cx)).ok();
                    true
                })
        });
    }

    fn delete_view(&mut self, id: &str, cx: &mut Context<Self>) {
        let editing = match &self.tasks.page.edit {
            ViewEdit::Renaming { id: r, .. } => r == id,
            edit => edit
                .find_dialog_sentence()
                .is_some_and(|s| s.target.as_deref() == Some(id)),
        };
        if editing {
            self.tasks.page.edit = ViewEdit::Idle;
        }
        if self.tasks.page.pending.on(id) {
            self.drop_pending();
        }
        self.write_task_views(|list| list.retain(|v| v.id != id), cx);
        self.settle_task_filter();
    }

    /// A view row dropped on another takes its place.
    fn move_view(&mut self, dragged: &str, onto: &str, cx: &mut Context<Self>) {
        self.write_task_views(
            |list| {
                let (Some(from), Some(to)) = (
                    list.iter().position(|v| v.id == dragged),
                    list.iter().position(|v| v.id == onto),
                ) else {
                    return;
                };
                let view = list.remove(from);
                list.insert(to, view);
            },
            cx,
        );
    }

    /// A change made from the page's top, saved at once: what was there
    /// before kept for Undo, `show` picked, and the amber line from the
    /// last change gone.
    fn edit_views(
        &mut self,
        show: Filter,
        change: impl FnOnce(&mut Vec<TaskView>),
        cx: &mut Context<Self>,
    ) {
        let undo = ViewUndo {
            views: self.list_task_views().to_vec(),
            filter: self.tasks.page.filter.clone(),
            shown_on: show.clone(),
        };
        self.write_task_views(change, cx);
        self.tasks.page.filter = show;
        self.tasks.page.undo = Some(undo);
        self.tasks.page.view_note = None;
    }

    /// A change to the saved view that's open, as `edit_views`.
    fn change_open_view(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut TaskView)) {
        let Some(id) = self.find_open_view().map(|v| v.id.clone()) else {
            return;
        };
        self.edit_views(
            Filter::View(id.clone()),
            |list| {
                if let Some(v) = list.iter_mut().find(|v| v.id == id) {
                    change(v);
                }
            },
            cx,
        );
    }

    /// Undo: the views and the pick as they were before the last change.
    pub(crate) fn undo_view_change(&mut self, cx: &mut Context<Self>) {
        let Some(undo) = self.tasks.page.undo.take() else {
            return;
        };
        self.cancel_view_edit(cx);
        self.drop_pending();
        self.write_task_views(|list| *list = undo.views, cx);
        self.tasks.page.filter = undo.filter;
        self.tasks.page.view_note = None;
        self.settle_task_filter();
        cx.notify();
    }

    /// Entries being made and not saved yet (a new group), which need room
    /// on the line as saved ones do.
    fn count_held_entries(&self) -> usize {
        usize::from(self.find_pending().is_some_and(|p| p.group.is_some()))
    }

    /// The pending things on the open view's line, if any are on it.
    fn find_pending(&self) -> Option<&Pending> {
        let view = self.find_open_view()?;
        let pending = &self.tasks.page.pending;
        pending.on(&view.id).then_some(pending)
    }

    /// The pending things for the open view, started afresh if they were
    /// another view's.
    fn pending_mut(&mut self) -> Option<&mut Pending> {
        let id = self.find_open_view()?.id.clone();
        let pending = &mut self.tasks.page.pending;
        if !pending.on(&id) {
            pending.clear();
            pending.view = Some(id);
        }
        Some(pending)
    }

    /// Something pending was touched (a choice on its menu, a press on it):
    /// the menu closing now doesn't end it.
    pub(crate) fn keep_pending(&mut self) {
        self.tasks.page.pending.menu += 1;
    }

    /// Another view picked, or Undo: what was pending goes.
    pub(crate) fn drop_pending(&mut self) {
        self.tasks.page.pending.clear();
    }

    /// A menu from the view's line, kept track of (`Pending::line_menu`).
    fn open_line_menu(
        &mut self,
        rows: Vec<MenuRow>,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_day_picker(window, cx);
        self.open_menu(None, rows, position, false, window, cx);
        self.tasks.page.pending.line_menu = self.find_open_menu_view().map(|m| m.downgrade());
    }

    /// The line's menu, if it's still the one open, closed.
    fn close_line_menu(&mut self) {
        let line = self.tasks.page.pending.line_menu.take();
        let open = self.find_open_menu_view();
        if let (Some(line), Some(open)) = (line.and_then(|m| m.upgrade()), open) {
            if line == open {
                self.sidebar.menu = None;
            }
        }
    }

    /// A menu for something pending: when it closes with nothing done in
    /// it, that goes (`Pending::close_unfinished`).
    fn open_pending_menu(
        &mut self,
        rows: Vec<MenuRow>,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.keep_pending();
        self.open_line_menu(rows, position, window, cx);
        let token = self.tasks.page.pending.menu;
        let Some(menu) = self.find_open_menu_view() else {
            return;
        };
        // Dismissed (Escape, a press outside), or dropped without that (a
        // choice takes the menu first, another menu replaces it).
        let closed = move |this: &mut Self, cx: &mut Context<Self>| {
            if this.tasks.page.pending.menu == token {
                this.tasks.page.pending.close_unfinished();
                cx.notify();
            }
        };
        self.tasks.page.pending._watch = vec![
            cx.subscribe_in(&menu, window, move |this, _, _: &DismissEvent, _, cx| {
                closed(this, cx);
            }),
            cx.observe_release(&menu, move |this, _, cx| closed(this, cx)),
        ];
    }

    /// A condition on the line, saved or not, as its chip shows it.
    fn find_chip(&self, chip: ChipRef) -> Option<Condition> {
        match chip {
            ChipRef::Saved(at) => self.find_open_view()?.filter.find_condition(at).cloned(),
            ChipRef::Held(i) => self.find_pending()?.held(i).cloned(),
            ChipRef::Dashed => None,
        }
    }

    /// The op a chip shows with nothing ticked or picked yet, after one its
    /// values couldn't fill was chosen.
    fn find_pending_op(&self, chip: ChipRef) -> Option<Op> {
        self.find_pending()?
            .op
            .filter(|(on, _)| *on == chip)
            .map(|(_, op)| op)
    }

    /// The op a chip shows: the one pending on it, or its own. None for a
    /// dashed one with none picked.
    fn find_shown_op(&self, chip: ChipRef) -> Option<ChipOp> {
        if chip == ChipRef::Dashed {
            return self.find_pending()?.chip?.op.map(ChipOp::from);
        }
        match self.find_pending_op(chip) {
            Some(op) => Some(op.into()),
            None => self.find_chip(chip).map(|c| c.chip_op()),
        }
    }

    /// Whether a chip shows something the filter doesn't have saved: its
    /// menu or calendar closing with nothing done ends that.
    fn is_chip_unsaved(&self, chip: ChipRef) -> bool {
        !matches!(chip, ChipRef::Saved(_)) || self.find_pending_op(chip).is_some()
    }

    /// How a choice added beside a saved chip joins it, when there's room
    /// for one.
    fn find_choice_join(&self, at: At) -> Option<Join> {
        let filter = &self.find_open_view()?.filter;
        filter
            .has_room_for_choice(at)
            .then(|| filter.choice_join(at))
    }

    /// The menu a chip's values segment opens, or None when it has none
    /// (an empty op, or nothing there). A date op has a calendar instead
    /// (`open_day_picker`).
    fn chip_values_menu(&self, chip: ChipRef, position: Point<Pixels>) -> Option<Vec<MenuRow>> {
        let (field, ticked, choice) = match (chip, self.find_chip(chip)) {
            (ChipRef::Dashed, _) => {
                let dashed = self.find_pending()?.chip?;
                dashed.op?;
                (dashed.field, Vec::new(), None)
            }
            (_, Some(c)) if self.find_pending_op(chip).is_some() => (c.field, Vec::new(), None),
            (_, Some(c)) if c.chip_op().is_empty_op() => return None,
            (ChipRef::Saved(at), Some(c)) => (c.field, c.values, Some(at)),
            (_, Some(c)) => (c.field, c.values, None),
            (_, None) => return None,
        };
        Some(self.value_menu(chip, field, &ticked, choice, position))
    }

    /// A chip's op menu: its field's ops, the one it shows ticked, with a
    /// line between its parts.
    fn chip_op_menu(&self, chip: ChipRef, position: Point<Pixels>) -> Option<Vec<MenuRow>> {
        let field = match chip {
            ChipRef::Dashed => self.find_pending()?.chip?.field,
            _ => self.find_chip(chip)?.shown(),
        };
        let shown = self.find_shown_op(chip);
        Some(
            field
                .ops()
                .iter()
                .flat_map(|op| {
                    let row = MenuRow::plain(
                        op.label(field),
                        act(ViewAction::SetOp(chip, *op, position)),
                    )
                    .checked(shown == Some(*op));
                    field
                        .op_starts_part(*op)
                        .then(MenuRow::separator)
                        .into_iter()
                        .chain([row])
                })
                .collect(),
        )
    }

    /// Opens a chip's values menu or calendar (or, with no values to pick,
    /// its op menu) once the menu that's closing has gone, or its close takes the
    /// new one. A pending chip's is watched, so closing it ends the chip.
    fn reopen_chip_menu(
        &mut self,
        chip: ChipRef,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.keep_pending();
        cx.defer_in(window, move |this, window, cx| {
            this.open_chip_menu(chip, position, window, cx);
        });
        if chip == ChipRef::Dashed {
            // The menu that opens takes the next count; it's drawn where
            // the ＋ was till the chip has been drawn once.
            let pending = &mut self.tasks.page.pending;
            pending.follow = Some(pending.menu + 1);
        }
    }

    /// Where the open menu goes when it's the dashed chip's: under the
    /// chip's values, as the mockup has it, once the chip's been drawn.
    pub(crate) fn dashed_menu_at(&self) -> Option<Point<Pixels>> {
        let pending = &self.tasks.page.pending;
        self.find_pending()?.chip.as_ref()?;
        if pending.follow != Some(pending.menu) {
            return None;
        }
        self.under_chip(ChipRef::Dashed)
    }

    /// Just under a chip's values, once it's been drawn.
    fn under_chip(&self, chip: ChipRef) -> Option<Point<Pixels>> {
        let drawn = self.tasks.page.pending.drawn.borrow();
        let bounds = drawn.get(&chip_key(chip))?;
        Some(point(bounds.left(), bounds.bottom() + px(4.)))
    }

    fn open_chip_menu(
        &mut self,
        chip: ChipRef,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_other_day_picker(chip, window, cx);
        let op = self.find_shown_op(chip).and_then(ChipOp::wire);
        if let Some(op) = op.filter(|op| op.is_date_op()) {
            self.open_day_picker(chip, op, position, window, cx);
            return;
        }
        let pending = self.is_chip_unsaved(chip);
        let Some(menu) = self
            .chip_values_menu(chip, position)
            .or_else(|| (chip == ChipRef::Dashed).then(|| self.chip_op_menu(chip, position))?)
        else {
            return;
        };
        if pending {
            self.open_pending_menu(menu, position, window, cx);
        } else {
            self.open_line_menu(menu, position, window, cx);
        }
    }

    fn open_chip_op_menu(
        &mut self,
        chip: ChipRef,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_other_day_picker(chip, window, cx);
        let Some(menu) = self.chip_op_menu(chip, position) else {
            return;
        };
        if self.is_chip_unsaved(chip) {
            self.open_pending_menu(menu, position, window, cx);
        } else {
            self.open_line_menu(menu, position, window, cx);
        }
    }

    /// A change to the open view that can be refused: saved (with Undo) when
    /// it's made, the reason shown when it isn't.
    fn try_change_open_view<T>(
        &mut self,
        cx: &mut Context<Self>,
        change: impl FnOnce(&mut ViewFilter) -> Result<T, Refused>,
    ) -> Option<T> {
        let before = &self.find_open_view()?.filter;
        let mut filter = before.clone();
        match change(&mut filter) {
            // Nothing changed (the join it has picked again): not saved,
            // so Undo still has the last real change.
            Ok(done) if filter == *before => Some(done),
            Ok(done) => {
                self.change_open_view(cx, |v| v.filter = filter);
                Some(done)
            }
            Err(Refused::Full) => {
                self.show_error(
                    format!(
                        "There's room for {} conditions on a line and {} in a group.",
                        views::CLAUSES_MAX,
                        views::GROUP_MAX
                    ),
                    cx,
                );
                None
            }
            Err(_) => None,
        }
    }

    /// A dashed chip (or a chip in the new group) finished: saved where it
    /// was going, and its values open again for more ticks (an empty op has
    /// none, and a date op's days are all picked). The new group is saved
    /// once it holds two.
    fn finish_chip(
        &mut self,
        c: Condition,
        place: Place,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let takes_more = !c.chip_op().is_empty_op() && !c.op.is_date_op();
        if let Some(pending) = self.pending_mut() {
            pending.chip = None;
        }
        let held = self.count_held_entries();
        let next = match place {
            Place::Line => self
                .try_change_open_view(cx, |f| {
                    if !f.has_room(held) {
                        return Err(Refused::Full);
                    }
                    f.add_condition(c, None)
                })
                .map(ChipRef::Saved),
            Place::Group(entry) => self
                .try_change_open_view(cx, |f| f.add_condition(c, Some(entry)))
                .map(ChipRef::Saved),
            Place::NewGroup => {
                let Some(pending) = self.pending_mut() else {
                    return;
                };
                let held = pending.group.get_or_insert_with(Vec::new);
                held.push(c);
                if held.len() < 2 {
                    Some(ChipRef::Held(held.len() - 1))
                } else {
                    // Taken only once it's saved: refused, it stays held.
                    let group = held.clone();
                    let saved = self.try_change_open_view(cx, |f| f.add_group(group));
                    match saved {
                        Some(_) => {
                            if let Some(pending) = self.pending_mut() {
                                pending.group = None;
                            }
                        }
                        None => {
                            if let Some(held) = self.pending_mut().and_then(|p| p.group.as_mut()) {
                                held.pop();
                            }
                        }
                    }
                    saved.map(|entry| {
                        ChipRef::Saved(At {
                            entry,
                            choice: Some(1),
                        })
                    })
                }
            }
        };
        if let (Some(next), true) = (next, takes_more) {
            self.reopen_chip_menu(next, position, window, cx);
        }
        cx.notify();
    }

    pub(crate) fn run_view_action(
        &mut self,
        action: ViewAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            // Once the menu has closed and given the keys back.
            ViewAction::Rename(id) => cx.defer_in(window, move |this, window, cx| {
                this.start_renaming_view(&id, window, cx);
            }),
            ViewAction::Edit(id) => self.start_changing_view(&id, window, cx),
            ViewAction::ChangeIcon(id) => cx.defer_in(window, move |this, window, cx| {
                this.open_icon_picker(&id, window, cx);
            }),
            ViewAction::Duplicate(id) => self.duplicate_view(&id, cx),
            ViewAction::Delete(id) => self.ask_to_delete_view(&id, window, cx),
            ViewAction::Badge(id, color) => {
                self.write_task_views(|list| views::give_badge(list, &id, color), cx);
            }
            ViewAction::Inbox(id, on) => self.write_task_views(
                |list| {
                    if let Some(v) = list.iter_mut().find(|v| v.id == id) {
                        v.set_in_inbox(on);
                    }
                },
                cx,
            ),
            ViewAction::TakeBadge(color) => {
                self.write_task_views(|list| views::take_badge(list, color), cx);
            }
            ViewAction::SetOp(chip, op, position) => {
                self.set_chip_op(chip, op, position, window, cx)
            }
            ViewAction::Tick(chip, values, position) => {
                self.tick_chip(chip, &values, position, window, cx);
            }
            ViewAction::Remove(chip) => self.remove_chip(chip, cx),
            ViewAction::AddChoice(at, c) => self.change_open_view(cx, |v| {
                v.filter.add_choice_condition(at, c);
            }),
            ViewAction::StartChip(field, place, position) => {
                let Some(pending) = self.pending_mut() else {
                    return;
                };
                pending.chip = Some(DashedChip {
                    field,
                    op: field.first_op(),
                    place,
                });
                pending.op = None;
                pending
                    .drawn
                    .borrow_mut()
                    .remove(&chip_key(ChipRef::Dashed));
                if place == Place::NewGroup && pending.group.is_none() {
                    pending.group = Some(Vec::new());
                }
                self.reopen_chip_menu(ChipRef::Dashed, position, window, cx);
                cx.notify();
            }
            ViewAction::StartGroup(position) => {
                let Some(pending) = self.pending_mut() else {
                    return;
                };
                pending.group = Some(Vec::new());
                pending.chip = None;
                self.keep_pending();
                let menu = self.field_menu(Place::NewGroup, position);
                cx.defer_in(window, move |this, window, cx| {
                    this.open_pending_menu(menu, position, window, cx);
                });
                cx.notify();
            }
            ViewAction::SetJoin(join) => {
                let held = self.count_held_entries();
                self.try_change_open_view(cx, |f| {
                    if !f.can_join_holding(join, held) {
                        return Err(Refused::Full);
                    }
                    f.set_join(join)
                });
            }
        }
    }

    fn set_chip_op(
        &mut self,
        chip: ChipRef,
        op: ChipOp,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if chip == ChipRef::Dashed {
            let Some(dashed) = self.find_pending().and_then(|p| p.chip) else {
                return;
            };
            match (op.wire(), Condition::empty(dashed.field, op)) {
                (_, Some(c)) => self.finish_chip(c, dashed.place, position, window, cx),
                (Some(wire), None) => {
                    if let Some(chip) = self.pending_mut().and_then(|p| p.chip.as_mut()) {
                        chip.op = Some(wire);
                    }
                    self.reopen_chip_menu(ChipRef::Dashed, position, window, cx);
                }
                (None, None) => {}
            }
            cx.notify();
            return;
        }
        let Some(c) = self.find_chip(chip) else {
            return;
        };
        let mut changed = c.clone();
        match changed.set_op(op) {
            // Shown with nothing ticked or picked, its values or calendar
            // open, saved once one is.
            Err(Refused::NeedsValue) => {
                if let (Some(wire), Some(pending)) = (op.wire(), self.pending_mut()) {
                    pending.op = Some((chip, wire));
                }
                self.reopen_chip_menu(chip, position, window, cx);
            }
            Err(_) => {}
            Ok(()) => {
                if let Some(pending) = self.pending_mut() {
                    pending.op = pending.op.filter(|(on, _)| *on != chip);
                }
                if changed != c {
                    self.put_chip(chip, changed, cx);
                }
            }
        }
        cx.notify();
    }

    /// A chip's condition changed: saved for a saved one, in the new group
    /// for one held there.
    fn put_chip(&mut self, chip: ChipRef, c: Condition, cx: &mut Context<Self>) {
        match chip {
            ChipRef::Saved(at) => {
                self.try_change_open_view(cx, |f| f.set_condition(at, c));
            }
            ChipRef::Held(i) => {
                if let Some(slot) = self
                    .pending_mut()
                    .and_then(|p| p.group.as_mut())
                    .and_then(|g| g.get_mut(i))
                {
                    *slot = c;
                }
            }
            ChipRef::Dashed => {}
        }
    }

    fn tick_chip(
        &mut self,
        chip: ChipRef,
        values: &[String],
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if chip == ChipRef::Dashed {
            let Some(dashed) = self.find_pending().and_then(|p| p.chip) else {
                return;
            };
            let op = dashed.op.unwrap_or(Op::Is);
            let c = Condition::new(dashed.field, op, values.to_vec());
            self.finish_chip(c, dashed.place, position, window, cx);
            return;
        }
        let Some(mut c) = self.find_chip(chip) else {
            return;
        };
        let kept = match self.find_pending_op(chip) {
            Some(op) => {
                c.set_op_values(op, values);
                if let Some(pending) = self.pending_mut() {
                    pending.op = None;
                }
                true
            }
            None => c.toggle_values(values),
        };
        if kept {
            self.put_chip(chip, c, cx);
            self.reopen_chip_menu(chip, position, window, cx);
        } else {
            // The last value unticked takes the condition with it, and moves
            // the others along: no menu then.
            self.remove_chip(chip, cx);
        }
        cx.notify();
    }

    fn remove_chip(&mut self, chip: ChipRef, cx: &mut Context<Self>) {
        match chip {
            ChipRef::Saved(at) => {
                self.drop_pending_on_line();
                self.change_open_view(cx, |v| v.filter.remove(at));
            }
            ChipRef::Dashed => {
                if let Some(pending) = self.pending_mut() {
                    pending.chip = None;
                    if pending.group.as_ref().is_some_and(Vec::is_empty) {
                        pending.group = None;
                    }
                }
            }
            ChipRef::Held(i) => {
                if let Some(pending) = self.pending_mut() {
                    if let Some(group) = pending.group.as_mut() {
                        if i < group.len() {
                            group.remove(i);
                        }
                    }
                    // Its press kept what's pending while the open menu
                    // went: the dashed chip that menu was for goes now, and
                    // the new group with it if that leaves nothing in it.
                    pending.close_unfinished();
                }
            }
        }
        cx.notify();
    }

    /// A saved chip removed moves the others along: what's pending inside
    /// the line (a dashed chip in a group, an op with no value) would point
    /// at the wrong one, so it goes. The new group stays.
    fn drop_pending_on_line(&mut self) {
        let days = self.tasks.page.pending.days.take();
        if let Some(days) = days {
            self.end_days(&days);
        }
        let pending = &mut self.tasks.page.pending;
        pending.op = None;
        if pending
            .chip
            .is_some_and(|c| matches!(c.place, Place::Group(_)))
        {
            pending.chip = None;
        }
    }

    /// Sorting or grouping from the page's top while a saved view is open
    /// saves it on that view; elsewhere it's the app's own.
    pub(crate) fn choose_task_order(
        &mut self,
        sort: Option<threadbear_core::task_view::TaskSort>,
        group: Option<threadbear_core::task_view::TaskGroup>,
        cx: &mut Context<Self>,
    ) {
        if self.find_open_view().is_some() {
            self.change_open_view(cx, |v| {
                v.sort = sort.or(v.sort);
                v.group = group.or(v.group);
            });
            return;
        }
        let saved = &mut self.settings.saved;
        saved.task_sort = sort.or(saved.task_sort);
        saved.task_group = group.or(saved.task_group);
        self.save_settings_soon(cx);
        cx.notify();
    }

    /// The layout switch, as sort and group: the open view's own, else the
    /// app's (All tasks and projects).
    pub(crate) fn choose_task_layout(&mut self, layout: TaskLayout, cx: &mut Context<Self>) {
        if self.find_open_view().is_some() {
            self.change_open_view(cx, |v| v.set_layout(layout));
            return;
        }
        self.settings.saved.task_layout = Some(layout);
        self.save_settings_soon(cx);
        cx.notify();
    }
}

fn act(action: ViewAction) -> MenuAction {
    MenuAction::ProjectTask(TaskMenuAction::View(action))
}

/// Status's values: each group's own line, which ticks or unticks all of it
/// (a dash when some are), with its statuses under it. A ticked value that's
/// none of them (`needsYou` in an old mixed condition) comes after, there to
/// untick.
fn status_value_rows(ticked: &[String], tick: impl Fn(Vec<String>) -> MenuAction) -> Vec<MenuRow> {
    let now = Condition::new(Field::Status, Op::Is, ticked.to_vec());
    let on = now.statuses();
    let mut rows = Vec::new();
    for group in StatusGroup::ALL {
        let statuses = group.statuses();
        let count = statuses.iter().filter(|s| on.contains(s)).count();
        let all = statuses.iter().map(|s| s.wire().to_owned()).collect();
        rows.push(
            MenuRow::plain(group.heading(), tick(all))
                .checked(count == statuses.len())
                .heads(count > 0 && count < statuses.len()),
        );
        rows.extend(statuses.iter().map(|s| {
            MenuRow::item(s.heading(), s.symbol(), tick(vec![s.wire().to_owned()]))
                .checked(on.contains(s))
        }));
    }
    rows.extend(
        ticked
            .iter()
            .filter(|v| {
                Condition::new(Field::Status, Op::Is, vec![(*v).clone()])
                    .statuses()
                    .is_empty()
            })
            .map(|v| {
                MenuRow::plain(Field::Status.value_label(v), tick(vec![v.clone()])).checked(true)
            }),
    );
    rows
}

// The left bar.
impl Threadbear {
    /// The Tasks button's menu's colours: each a submenu of the views, the
    /// one holding it ticked, then None.
    pub(crate) fn tasks_button_badge_rows(&self, cx: &App) -> Vec<MenuRow> {
        let list = self.list_task_views();
        let held = views::badge_views(list);
        let mut rows = vec![MenuRow::heading("Badges")];
        for color in BadgeColor::ALL {
            let holder = held
                .iter()
                .find(|(c, _)| *c == color)
                .map(|(_, v)| v.id.as_str());
            let mut children: Vec<MenuRow> = list
                .iter()
                .map(|v| {
                    MenuRow::item(
                        v.name.clone(),
                        icon_picker::view_symbol(v),
                        act(ViewAction::Badge(v.id.clone(), Some(color))),
                    )
                    .checked(holder == Some(v.id.as_str()))
                })
                .collect();
            if !children.is_empty() {
                children.push(MenuRow::separator());
            }
            children.push(
                MenuRow::item("None", "xmark", act(ViewAction::TakeBadge(color)))
                    .checked(holder.is_none()),
            );
            rows.push(
                MenuRow::submenu(color.label(), "circle.fill", children)
                    .with_tint(style::badge_fill(color, cx)),
            );
        }
        rows
    }

    /// The Threads list's menu's Tasks in the Inbox: every view, ticked if
    /// its tasks show there, with how many it has. None with no views, or
    /// the Tasks page off.
    pub(crate) fn inbox_views_menu(&self) -> Option<MenuRow> {
        let views = self.list_task_views();
        if !self.task_workspace_on() || views.is_empty() {
            return None;
        }
        let rows = views
            .iter()
            .map(|v| {
                MenuRow::item(
                    v.name.clone(),
                    icon_picker::view_symbol(v),
                    act(ViewAction::Inbox(v.id.clone(), !v.in_inbox())),
                )
                .checked(v.in_inbox())
                .with_detail(self.count_open_in_view(v).to_string())
            })
            .collect();
        Some(MenuRow::submenu("Tasks in the Inbox", "checklist", rows))
    }

    /// How many open tasks a view shows.
    fn count_open_in_view(&self, view: &TaskView) -> usize {
        let clock = views::Clock::local(crate::now_ms());
        self.tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| !t.state.closed() && view.matches(t, self.task_standing(t), &clock))
            .count()
    }

    /// A view's right-click menu's Tasks badge: the three colours, its own
    /// ticked, one another view holds with that view's name dimmed beside
    /// it, then None.
    fn view_badge_menu(&self, view: &TaskView, cx: &App) -> MenuRow {
        let list = self.list_task_views();
        let held = views::badge_views(list);
        let mine = views::find_view_badge(list, &view.id);
        let mut rows: Vec<MenuRow> = BadgeColor::ALL
            .into_iter()
            .map(|color| {
                let other = held
                    .iter()
                    .find(|(c, v)| *c == color && v.id != view.id)
                    .map(|(_, v)| v.name.clone());
                MenuRow::item(
                    color.label(),
                    "circle.fill",
                    act(ViewAction::Badge(view.id.clone(), Some(color))),
                )
                .checked(mine == Some(color))
                .with_tint(style::badge_fill(color, cx))
                .with_shortcut(other)
            })
            .collect();
        rows.push(MenuRow::separator());
        rows.push(
            MenuRow::item(
                "None",
                "xmark",
                act(ViewAction::Badge(view.id.clone(), None)),
            )
            .checked(mine.is_none()),
        );
        MenuRow::submenu("Tasks badge", "bell", rows)
    }

    fn view_menu(&self, view: &TaskView, cx: &App) -> Vec<MenuRow> {
        let id = view.id.clone();
        vec![
            MenuRow::item("Rename", "pencil", act(ViewAction::Rename(id.clone()))),
            MenuRow::item("Edit…", "bubble.left", act(ViewAction::Edit(id.clone()))),
            MenuRow::item(
                "Change icon…",
                "lucide:shapes",
                act(ViewAction::ChangeIcon(id.clone())),
            ),
            MenuRow::item(
                "Duplicate",
                "doc.on.doc",
                act(ViewAction::Duplicate(id.clone())),
            ),
            self.view_badge_menu(view, cx),
            MenuRow::item(
                "Show in Inbox",
                "tray",
                act(ViewAction::Inbox(id.clone(), !view.in_inbox())),
            )
            .checked(view.in_inbox()),
            MenuRow::separator(),
            MenuRow::item("Delete", "trash", act(ViewAction::Delete(id))),
        ]
    }

    /// The views' rows, in their order, each with its count, then New view.
    pub(crate) fn render_task_view_rows(
        &self,
        count: &dyn Fn(&TaskView) -> usize,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut rows: Vec<AnyElement> = self
            .list_task_views()
            .iter()
            .map(|view| self.render_view_row(view, count(view), cx))
            .collect();
        rows.push(self.render_new_view_row(cx));
        rows
    }

    fn render_view_row(&self, view: &TaskView, count: usize, cx: &mut Context<Self>) -> AnyElement {
        let filter = Filter::View(view.id.clone());
        let active = self.tasks.page.filter == filter;
        let symbol = icon_picker::view_symbol(view);
        let icon = crate::icons::symbol(symbol)
            .with_size(px(14.))
            .text_color(if active {
                style::link_text(cx)
            } else {
                style::secondary_text(cx)
            })
            .into_any_element();
        let menu = self.view_menu(view, cx);
        let badge = views::find_view_badge(self.list_task_views(), &view.id);
        let (id, onto) = (view.id.clone(), view.id.clone());
        let drag = DraggedView {
            id: view.id.clone(),
            name: view.name.clone().into(),
            symbol,
        };
        let slot = style::faint_text(cx);
        let (drawn, drawn_id) = (self.tasks.page.drawn_rows.clone(), view.id.clone());
        let row = crate::task_workspace::render_filter_row(
            &format!("task-view-{}", view.id),
            icon,
            &view.name,
            count,
            badge,
            active,
            cx,
        )
        .relative()
        // Where it is, for the card of icons that opens under it.
        .child(
            canvas(
                move |bounds, _, _| {
                    drawn.borrow_mut().insert(drawn_id, bounds);
                },
                |_, _, _, _| {},
            )
            .absolute()
            .top_0()
            .left_0()
            .size_full(),
        )
        .on_drag(drag, |drag, _, _, cx| {
            cx.new(|_| ViewGhost {
                name: drag.name.clone(),
                symbol: drag.symbol,
            })
        })
        .drag_over::<DraggedView>(move |s, _, _, _| s.border_1().border_dashed().border_color(slot))
        .on_drop(cx.listener(move |this, drag: &DraggedView, _, cx| {
            this.move_view(&drag.id, &onto, cx);
        }));
        let tip = format!("Show {} in Tasks", view.name);
        // No tooltip over the card of icons open under it.
        let row = if self.has_icon_picker(&view.id) {
            crate::a11y::A11yRole::a11y_role(row.test_support(), Role::Button).aria_label(tip)
        } else {
            tipped(row, tip)
        };
        row.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.tasks.page.filter = Filter::View(id.clone());
            this.drop_pending();
            this.cancel_view_edit(cx);
            this.set_mode(crate::shell::SidebarMode::Tasks, cx);
        }))
        .on_mouse_down(
            MouseButton::Right,
            cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                this.open_menu(None, menu.clone(), ev.position, false, window, cx);
            }),
        )
        .into_any_element()
    }

    /// "＋ New view".
    fn render_new_view_row(&self, cx: &mut Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        tipped(
            h_flex()
                .id("task-view-new")
                .w_full()
                .gap(px(8.))
                .rounded(px(6.))
                .px(px(8.))
                .py(px(6.))
                .text_size(px(style::size::SIDEBAR_TITLE))
                .cursor_pointer()
                .text_color(style::secondary_text(cx))
                .hover(move |s| s.bg(hover))
                .child(crate::icons::symbol("plus").with_size(px(14.)))
                .child("New view"),
            "Make a view by saying what it shows",
        )
        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
            this.start_new_view(window, cx);
        }))
        .into_any_element()
    }
}

// The open view's chips, at the top of the main pane (task_workspace.rs).
impl Threadbear {
    /// The values a chip's menu offers: the field's own, or those in use.
    /// Not the ones only saying it's set or not, where the empty ops say
    /// that (`Field::is_empty_token`).
    fn list_field_values(&self, field: Field) -> Vec<String> {
        if let Some(fixed) = field.menu_values() {
            return fixed.iter().map(|v| (*v).to_owned()).collect();
        }
        let tasks: Vec<&ProjectTask> = self.tasks.by_project.values().flatten().collect();
        let mut out: Vec<String> = Vec::new();
        let mut push = |value: &str| {
            let value = value.trim();
            if !value.is_empty() && !out.iter().any(|v| v.eq_ignore_ascii_case(value)) {
                out.push(value.to_owned());
            }
        };
        match field {
            Field::List => tasks
                .iter()
                .filter_map(|t| t.list.as_deref())
                .filter(|l| status_of_list(l).is_none())
                .for_each(&mut push),
            Field::Tag => tasks
                .iter()
                .flat_map(|t| t.tags.iter())
                .for_each(|t| push(t)),
            Field::Project => self
                .projects
                .list
                .iter()
                .filter(|p| !p.archived)
                .filter(|p| tasks.iter().any(|t| t.memberships().contains(&p.id)))
                .for_each(|p| push(&p.id)),
            _ => {}
        }
        if field != Field::Project {
            out.sort_by_key(|v| v.to_lowercase());
        }
        if !field.has_empty_ops() {
            out.push("none".to_owned());
        }
        out
    }

    fn describe_value(&self, field: Field, value: &str) -> String {
        if field == Field::Project && value != "none" {
            if let Some(p) = self.project(value) {
                return p.title.clone();
            }
        }
        field.value_label(value)
    }

    fn describe_values(&self, c: &Condition) -> String {
        if c.field == Field::Status {
            return c.value_labels().join(", ");
        }
        if let Some(days) = c.days_label(today()) {
            return days;
        }
        c.values
            .iter()
            .map(|v| self.describe_value(c.field, v))
            .collect::<Vec<_>>()
            .join(", ")
    }

    /// A condition in words, as its chip reads: "Priority is High",
    /// "Due date is empty", "Due date is before 25 Dec".
    fn describe_condition(&self, c: &Condition) -> String {
        let (field, op) = (c.shown(), c.chip_op());
        if op.is_empty_op() {
            format!("{} {}", field.label(), op.word(field))
        } else {
            format!(
                "{} {} {}",
                field.label(),
                op.word(field),
                self.describe_values(c)
            )
        }
    }

    /// A chip's values menu: the field's values, those ticked ticked (one
    /// the menu doesn't offer, a `none` mixed with others say, still there
    /// to untick), then for a saved chip Or… (And… on an "or" line).
    fn value_menu(
        &self,
        chip: ChipRef,
        field: Field,
        ticked: &[String],
        choice: Option<At>,
        position: Point<Pixels>,
    ) -> Vec<MenuRow> {
        let tick = |values| act(ViewAction::Tick(chip, values, position));
        let mut rows: Vec<MenuRow> = if field == Field::Status {
            status_value_rows(ticked, tick)
        } else {
            let mut values = self.list_field_values(field);
            for v in ticked {
                if !values.contains(v) {
                    values.push(v.clone());
                }
            }
            values
                .into_iter()
                .map(|v| {
                    let on = ticked.contains(&v);
                    MenuRow::item(
                        self.describe_value(field, &v),
                        field.symbol(),
                        tick(vec![v]),
                    )
                    .checked(on)
                })
                .collect()
        };
        let choice = choice.and_then(|at| Some((at, self.find_choice_join(at)?)));
        if let Some((at, join)) = choice {
            rows.push(MenuRow::separator());
            rows.push(MenuRow::submenu(
                choice_word(join),
                "plus",
                self.add_choice_menu(|c| ViewAction::AddChoice(at, c)),
            ));
        }
        rows
    }

    /// The fields, each with its values: a chip's Or… (And…).
    /// Each field's submenu starts with its empty ops, as the website's.
    fn add_choice_menu(&self, act_on: impl Fn(Condition) -> ViewAction) -> Vec<MenuRow> {
        Field::PICKABLE
            .into_iter()
            .map(|field| {
                let mut rows: Vec<MenuRow> = field
                    .ops()
                    .iter()
                    .filter_map(|&op| {
                        let c = Condition::empty(field, op)?;
                        Some(MenuRow::plain(op.label(field), act(act_on(c))))
                    })
                    .collect();
                let values = self.list_field_values(field);
                if !rows.is_empty() && !values.is_empty() {
                    rows.push(MenuRow::separator());
                }
                let is = |values| act(act_on(Condition::new(field, Op::Is, values)));
                if field == Field::Status {
                    rows.extend(status_value_rows(&[], is));
                } else {
                    rows.extend(values.into_iter().map(|v| {
                        MenuRow::item(self.describe_value(field, &v), field.symbol(), is(vec![v]))
                    }));
                }
                MenuRow::submenu(field.label(), field.symbol(), rows)
            })
            .collect()
    }

    /// ＋'s menu: the fields, each putting a dashed chip at `place`; on the
    /// line, then Group.
    fn field_menu(&self, place: Place, position: Point<Pixels>) -> Vec<MenuRow> {
        let mut rows: Vec<MenuRow> = Field::PICKABLE
            .into_iter()
            .map(|field| {
                MenuRow::item(
                    field.label(),
                    field.symbol(),
                    act(ViewAction::StartChip(field, place, position)),
                )
            })
            .collect();
        let no_group = self.find_pending().is_some_and(|p| p.group.is_some());
        if place == Place::Line && !no_group {
            rows.push(MenuRow::separator());
            rows.push(
                MenuRow::item(
                    "Group",
                    "square.dashed",
                    act(ViewAction::StartGroup(position)),
                )
                .with_detail("conditions joined the other way"),
            );
        }
        rows
    }

    /// One part of a chip, a hairline before it unless it's the first.
    fn chip_part(&self, id: String, first: bool, cx: &App) -> Stateful<Div> {
        div()
            .id(SharedString::from(id))
            .flex_none()
            .px(px(7.))
            .py(px(3.))
            .max_w(px(220.))
            .truncate()
            .when(!first, |el| {
                el.border_l_1().border_color(style::hairline(cx))
            })
    }

    /// "is ▾": an op's words with the small arrow saying it's a menu.
    fn menu_words(text: &str, cx: &App) -> Div {
        h_flex()
            .items_center()
            .gap(px(3.))
            .child(text.to_owned())
            .child(
                div()
                    .text_size(px(style::size::DETAIL - 3.))
                    .text_color(style::faint_text(cx))
                    .child("▾"),
            )
    }

    /// "choose…": a chip's values (or op) before one is picked.
    fn choose_placeholder(cx: &App) -> Div {
        div()
            .italic()
            .text_color(style::link_text(cx))
            .child("choose…")
    }

    /// A chip: `Field | op ▾ | values | ×`, with no values for an empty op,
    /// "choose…" before anything's picked ("25 Dec – choose…" with only the
    /// first of two days), and a dashed outline while it isn't saved.
    fn render_view_chip(&self, chip: ChipRef, cx: &mut Context<Self>) -> Option<AnyElement> {
        let at_id = chip_key(chip);
        // What it shows: its field, its op (None: not picked), and its
        // values (None: no values part; Some(None): nothing ticked yet).
        let saved = self.find_chip(chip);
        let field = match &saved {
            Some(c) => c.shown(),
            None => self.find_pending()?.chip?.field,
        };
        let op = self.find_shown_op(chip);
        let first_day = self
            .find_first_day(chip)
            .map(|day| views::day_label(day, today()));
        let values: Option<Option<String>> = op.filter(|op| !op.is_empty_op()).map(|_| {
            saved
                .as_ref()
                .filter(|_| first_day.is_none() && self.find_pending_op(chip).is_none())
                .map(|c| self.describe_values(c))
        });
        let dashed = chip == ChipRef::Dashed;
        let hover = style::hover_fill(cx);
        let secondary = style::secondary_text(cx);
        let label = field.label();
        let op_word = op.map_or("", |op| op.word(field));
        let field_part = self
            .chip_part(format!("view-chip-{at_id}-field"), true, cx)
            .text_color(secondary)
            .child(label);
        // A press on a pending chip keeps it while its menu goes; one on any
        // other chip lets the open menu close, and what it left unfinished
        // goes with it. A calendar (this chip's or another's) closes after
        // the click instead, so there only the click keeps it (one dragged
        // off is no click).
        let mine = self.is_chip_unsaved(chip);
        let keep_mine = move |this: &mut Self| {
            if mine && this.tasks.page.pending.days.is_none() {
                this.keep_pending();
            }
        };
        let keep = cx.listener(move |this, _: &MouseDownEvent, _, _| keep_mine(this));
        // The part its calendar (or a dashed chip's menu) opens under: its
        // values, or its op while it has none.
        let picking = self.has_day_picker(chip);
        let follows = picking || dashed;
        let drawn = self.tasks.page.pending.drawn.clone();
        let drawn_key = at_id.clone();
        let measure = move |el: Stateful<Div>| {
            el.relative().child(
                canvas(
                    move |bounds, window, _| {
                        let was = drawn.borrow_mut().insert(drawn_key, bounds);
                        // What's under it is placed by this, so draw again
                        // once it moves.
                        if follows && was != Some(bounds) {
                            window.on_next_frame(|window, _| window.refresh());
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
        };
        let (measure_op, measure_values) = match &values {
            None => (Some(measure), None),
            Some(_) => (None, Some(measure)),
        };
        // No tooltip over the calendar the press just opened.
        let named = move |el: Stateful<Div>, tip: String| {
            if picking {
                crate::a11y::A11yRole::a11y_role(el.test_support(), Role::Button).aria_label(tip)
            } else {
                tipped(el, tip)
            }
        };
        let op_part = self
            .chip_part(format!("view-chip-{at_id}-op"), false, cx)
            .text_color(secondary)
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .on_mouse_down(MouseButton::Left, keep)
            .child(match op {
                Some(op) => Self::menu_words(op.word(field), cx),
                None => h_flex().child(Self::choose_placeholder(cx)),
            });
        let op_part = match measure_op {
            Some(measure) => measure(op_part),
            None => op_part,
        };
        let op_part = named(
            op_part,
            if field == Field::NeedsYou {
                "Needs you: choose yes or no".to_owned()
            } else if op.is_some() {
                format!("{label} {op_word}: choose how it compares")
            } else {
                format!("Choose how {} compares", label.to_lowercase())
            },
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            this.open_chip_op_menu(chip, ev.position(), window, cx);
        }));
        let value_part = values.map(|shown| {
            let part = self.chip_part(format!("view-chip-{at_id}-values"), false, cx);
            let part = match shown {
                Some(text) => part.child(text),
                None => part.child(
                    h_flex()
                        .children(first_day.map(|day| format!("{day} –\u{a0}")))
                        .child(Self::choose_placeholder(cx)),
                ),
            };
            let part = match measure_values {
                Some(measure) => measure(part),
                None => part,
            };
            // Title text comes from the sentence only.
            if field == Field::Title {
                return part.into_any_element();
            }
            let keep = cx.listener(move |this, _: &MouseDownEvent, _, _| keep_mine(this));
            let key = at_id.clone();
            named(
                part.cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .on_mouse_down(MouseButton::Left, keep),
                match op.and_then(ChipOp::wire) {
                    Some(Op::Between) => "Pick its first and last day".to_owned(),
                    Some(op) if op.is_date_op() => "Pick the day it compares with".to_owned(),
                    _ => format!("Choose which {} it shows", label.to_lowercase()),
                },
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                if !this.tasks.page.pending.closed.just_closed(&key) {
                    this.open_chip_menu(chip, ev.position(), window, cx);
                }
            }))
            .into_any_element()
        });
        // As it's saved, whatever op it shows with nothing ticked yet.
        let remove_tip = match saved {
            Some(c) => format!("Remove {}", self.describe_condition(&c)),
            None => format!("Drop this {} condition", label.to_lowercase()),
        };
        let keep = cx.listener(move |this, _: &MouseDownEvent, _, _| keep_mine(this));
        let remove = tipped(
            self.chip_part(format!("view-chip-{at_id}-remove"), false, cx)
                .text_color(secondary)
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .on_mouse_down(MouseButton::Left, keep)
                .child("×"),
            remove_tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.run_view_action(ViewAction::Remove(chip), window, cx);
        }));
        Some(
            h_flex()
                .flex_none()
                .rounded(px(6.))
                .border_1()
                .border_color(style::hairline(cx))
                .when(dashed, |el| {
                    el.border_dashed().border_color(style::faint_text(cx))
                })
                .bg(style::chip_fill(cx))
                .text_size(px(style::size::DETAIL))
                .overflow_hidden()
                .child(field_part)
                .child(op_part)
                .children(value_part)
                .child(remove)
                .into_any_element(),
        )
    }

    /// The word between two entries: the line's first a menu ("and ▾") that
    /// switches how the whole line joins, the rest plain and dim.
    /// The line's saved entries that show: not unknown clauses, nor groups
    /// of only those.
    fn count_saved_entries(filter: &ViewFilter) -> usize {
        filter
            .entries
            .iter()
            .filter(|e| match e {
                Clause::Known(_) => true,
                Clause::Group(g) => g.clauses.iter().any(|c| matches!(c, Clause::Known(_))),
                Clause::Unknown(_) => false,
            })
            .count()
    }

    fn render_joiner(&self, filter: &ViewFilter, n: usize, cx: &mut Context<Self>) -> AnyElement {
        let join = filter.join;
        let word = join.word();
        let base = div()
            .id(SharedString::from(format!("view-join-{n}")))
            .flex_none()
            .px(px(4.))
            .py(px(2.))
            .rounded(px(4.))
            .text_size(px(style::size::DETAIL));
        // With one saved entry the line joins nothing yet (a pending chip or
        // group isn't saved), and a lone entry is always "and" once saved.
        if n == 1 && Self::count_saved_entries(filter) < 2 {
            return crate::highlights::tipped_as(
                base.text_color(style::faint_text(cx)),
                "With two conditions saved you can switch this to or",
                Role::GenericContainer,
            )
            .child(word)
            .into_any_element();
        }
        if n > 1 {
            return crate::highlights::tipped_as(
                base.text_color(style::faint_text(cx)),
                format!(
                    "A task shows when {} condition holds",
                    if join == Join::And { "every" } else { "any" }
                ),
                Role::GenericContainer,
            )
            .child(word)
            .into_any_element();
        }
        let hover = style::hover_fill(cx);
        let rows: Vec<MenuRow> = Join::BOTH
            .into_iter()
            .map(|j| {
                let row = MenuRow::plain(j.label(), act(ViewAction::SetJoin(j))).checked(j == join);
                if filter.can_join_holding(j, self.count_held_entries()) {
                    row.with_detail(j.hint())
                } else {
                    row.disabled().with_detail("would make more than 12")
                }
            })
            .collect();
        tipped(
            base.text_color(style::secondary_text(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(Self::menu_words(word, cx)),
            match join {
                Join::And => "Every condition must hold. Click to switch to or",
                Join::Or => "Any one condition is enough. Click to switch to and",
            },
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            this.open_line_menu(rows.clone(), ev.position(), window, cx);
        }))
        .into_any_element()
    }

    /// The dim word between a group's chips: not a menu, as a group joins
    /// the other way to the line.
    fn render_group_joiner(id: String, join: Join, cx: &App) -> AnyElement {
        crate::highlights::tipped_as(
            div()
                .id(SharedString::from(id))
                .flex_none()
                .px(px(2.))
                .text_size(px(style::size::DETAIL))
                .text_color(style::faint_text(cx)),
            format!(
                "A group joins the other way to the line: a task shows when {} of these holds",
                if join == Join::And {
                    "every one"
                } else {
                    "any"
                }
            ),
            Role::GenericContainer,
        )
        .child(join.word())
        .into_any_element()
    }

    /// A ＋: the line's, or a group's smaller one inside its box.
    fn render_add(&self, id: &str, place: Place, room: bool, cx: &mut Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        let small = place != Place::Line;
        let tip = match (place, room) {
            (Place::Line, true) => "Add a condition",
            (Place::Line, false) => "There's room for no more conditions",
            (_, true) => "Add a condition to this group",
            (_, false) => "There's room for no more in this group",
        };
        let pending = place == Place::NewGroup;
        // Only the new group's own ＋ keeps it while its menu goes (a
        // calendar goes after the click, which keeps it then).
        let keep = cx.listener(move |this, _: &MouseDownEvent, _, _| {
            if pending && this.tasks.page.pending.days.is_none() {
                this.keep_pending();
            }
        });
        tipped(
            div()
                .id(SharedString::from(id.to_owned()))
                .flex_none()
                .px(px(if small { 6. } else { 8. }))
                .py(px(if small { 1. } else { 3. }))
                .rounded(px(if small { 5. } else { 6. }))
                .border_1()
                .border_dashed()
                .border_color(style::hairline(cx))
                .text_size(px(style::size::DETAIL))
                .text_color(style::secondary_text(cx))
                .when(room, |el| el.cursor_pointer().hover(move |s| s.bg(hover)))
                .when(!room, |el| el.opacity(0.5))
                .when(pending, |el| el.on_mouse_down(MouseButton::Left, keep))
                .child("＋"),
            tip,
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            if !room {
                return;
            }
            let menu = this.field_menu(place, ev.position());
            if pending {
                this.open_pending_menu(menu, ev.position(), window, cx);
            } else {
                this.open_line_menu(menu, ev.position(), window, cx);
            }
        }))
        .into_any_element()
    }

    /// A group: an outlined box of its chips, the dim word it joins with
    /// between them, and its own ＋. `entry` None is the new one, not saved
    /// till it holds two.
    fn render_view_group(
        &self,
        entry: Option<usize>,
        filter: &ViewFilter,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pending = self.find_pending();
        let dashed_here = pending.and_then(|p| p.chip).is_some_and(|c| match entry {
            Some(e) => c.place == Place::Group(e),
            None => c.place == Place::NewGroup,
        });
        let (join, mut chips): (Join, Vec<ChipRef>) = match entry {
            Some(e) => (
                filter.find_group_join(e).unwrap_or(filter.join.other()),
                filter
                    .conditions()
                    .filter(|(at, _)| at.entry == e)
                    .map(|(at, _)| ChipRef::Saved(at))
                    .collect(),
            ),
            None => (
                filter.join.other(),
                (0..pending.and_then(|p| p.group.as_ref()).map_or(0, Vec::len))
                    .map(ChipRef::Held)
                    .collect(),
            ),
        };
        let clauses = match entry.and_then(|e| filter.entries.get(e)) {
            Some(Clause::Group(g)) => g.clauses.len(),
            _ => chips.len(),
        };
        if dashed_here {
            chips.push(ChipRef::Dashed);
        }
        let key = entry.map_or_else(|| "new".to_owned(), |e| e.to_string());
        let mut group = h_flex()
            .id(SharedString::from(format!("view-group-{key}")))
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .p(px(3.))
            .rounded(px(8.))
            .border_1()
            .border_color(style::hairline(cx))
            .when(entry.is_none(), |el| el.border_dashed());
        for (n, chip) in chips.into_iter().enumerate() {
            if n > 0 {
                group = group.child(Self::render_group_joiner(
                    format!("view-group-{key}-join-{n}"),
                    join,
                    cx,
                ));
            }
            group = group.children(self.render_view_chip(chip, cx));
        }
        let place = entry.map_or(Place::NewGroup, Place::Group);
        let room = clauses + usize::from(dashed_here) < views::GROUP_MAX;
        group
            .child(self.render_add(&format!("view-group-{key}-add"), place, room, cx))
            .into_any_element()
    }

    /// The open view's conditions in plain words, for the dialog that
    /// covers its chips: "Due date is Overdue, Today and Tag contains
    /// weekend", with the line's word between entries and a group's own
    /// inside it (in brackets beside others).
    pub(crate) fn describe_view(&self, view: &TaskView) -> String {
        let filter = &view.filter;
        // Each entry it can read in words, and whether it's a group of more
        // than one, to bracket beside others.
        let entries: Vec<(String, bool)> = filter
            .entries
            .iter()
            .enumerate()
            .filter_map(|(entry, clause)| {
                let choices: Vec<String> = filter
                    .conditions()
                    .filter(|(at, _)| at.entry == entry)
                    .map(|(_, c)| self.describe_condition(c))
                    .collect();
                let word = match clause {
                    Clause::Group(g) => g.join.word(),
                    _ => filter.join.word(),
                };
                (!choices.is_empty())
                    .then(|| (choices.join(&format!(" {word} ")), choices.len() > 1))
            })
            .collect();
        match entries.as_slice() {
            [] => "All tasks".to_owned(),
            [(said, _)] => said.clone(),
            _ => entries
                .iter()
                .map(|(said, group)| {
                    if *group {
                        format!("({said})")
                    } else {
                        said.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join(&format!(" {} ", filter.join.word())),
        }
    }

    /// Line 2 of a saved view's top: its chips with the joiner words
    /// between them, ＋, Edit, and Undo while there's a change to undo. They
    /// wrap; nothing else shares the line.
    pub(crate) fn render_view_conditions(
        &self,
        view: &TaskView,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let filter = &view.filter;
        let pending = self.find_pending();
        let mut items: Vec<AnyElement> = Vec::new();
        for (entry, clause) in filter.entries.iter().enumerate() {
            match clause {
                Clause::Known(_) => {
                    items.extend(self.render_view_chip(ChipRef::Saved(At::plain(entry)), cx));
                }
                // One of only clauses this version can't read is kept, unseen.
                Clause::Group(g) if !g.clauses.iter().any(|c| matches!(c, Clause::Known(_))) => {}
                Clause::Group(_) => items.push(self.render_view_group(Some(entry), filter, cx)),
                Clause::Unknown(_) => {}
            }
        }
        if pending.is_some_and(|p| p.group.is_some()) {
            items.push(self.render_view_group(None, filter, cx));
        }
        if pending
            .and_then(|p| p.chip)
            .is_some_and(|c| c.place == Place::Line)
        {
            items.extend(self.render_view_chip(ChipRef::Dashed, cx));
        }
        let mut line = h_flex().w_full().flex_wrap().items_center().gap(px(6.));
        for (n, item) in items.into_iter().enumerate() {
            if n > 0 {
                line = line.child(self.render_joiner(filter, n, cx));
            }
            line = line.child(item);
        }
        let hover = style::hover_fill(cx);
        let can_add = filter.has_room(self.count_held_entries());
        let add = self.render_add("view-chip-add", Place::Line, can_add, cx);
        let id = view.id.clone();
        let edit = tipped(
            h_flex()
                .id("task-view-edit")
                .flex_none()
                .items_center()
                .gap(px(5.))
                .px(px(8.))
                .py(px(3.))
                .rounded(px(6.))
                .text_size(px(style::size::DETAIL))
                .text_color(style::secondary_text(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(crate::icons::symbol("bubble.left").with_size(px(12.)))
                .child("Edit"),
            "Say what to change",
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.start_changing_view(&id, window, cx);
        }));
        let undo = self
            .tasks
            .page
            .undo
            .as_ref()
            .filter(|u| u.shown_on == self.tasks.page.filter)
            .map(|_| {
                tipped(
                    div()
                        .id("task-view-undo")
                        .flex_none()
                        .px(px(6.))
                        .py(px(3.))
                        .rounded(px(6.))
                        .text_size(px(style::size::DETAIL))
                        .text_color(style::link_text(cx))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .child("Undo"),
                    "Put the views back as they were before that change",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.undo_view_change(cx);
                }))
            });
        let calendar = self.render_day_picker(cx);
        line.child(add)
            .child(edit)
            .children(undo)
            .children(calendar)
            .into_any_element()
    }

    /// The one amber line under the chips: what the last change in words
    /// couldn't use, until the next change or another pick.
    pub(crate) fn render_view_note(&self, cx: &App) -> Option<AnyElement> {
        let (_, note) = self
            .tasks
            .page
            .view_note
            .as_ref()
            .filter(|(on, _)| *on == self.tasks.page.filter)?;
        Some(
            crate::highlights::tipped_as(
                div()
                    .id("task-view-note")
                    .text_size(px(style::size::DETAIL))
                    .text_color(style::needs_you_text(cx)),
                note.clone(),
                Role::GenericContainer,
            )
            .child(note.clone())
            .into_any_element(),
        )
    }
}
