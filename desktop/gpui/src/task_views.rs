//! The Tasks page's saved views
//! (docs/protocol/task-workspace.md, "Saved views (desktop)"): their rows in
//! the left bar, making one by saying what to show (`tasks.parseView`), the
//! draft's chips, and where the list is kept: in the settings file, and
//! through the runner in the user's synced preferences (`userPrefs.taskViews`)
//! when it carries them. The views and their matching are
//! `threadbear_core::task_views`. The dialog a sentence is said into is
//! task_view_dialog.rs.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::project_tasks::TaskMenuAction;
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use crate::task_workspace::Filter;
use gpui_kit::component::input::{Input, InputEvent, InputState, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::project_tasks::{ProjectTask, Status};
use threadbear_core::task_badge::Rules;
use threadbear_core::task_view::Show;
use threadbear_core::task_views::{
    self as views, At, Clause, Clock, Condition, Field, Op, ParsedView, TaskView, ViewFilter,
};
use threadbear_core::user_prefs::{TaskViewsSync, UserPrefsPatch};

/// What the page is filtered by, resolved: a view (or the draft being
/// made), What's pressing with its view deleted, a project, or nothing.
#[derive(Clone, Debug)]
pub(crate) enum Lens {
    All,
    View(Box<TaskView>),
    Pressing,
    Project(String),
}

impl Lens {
    pub(crate) fn matches(
        &self,
        task: &ProjectTask,
        status: Status,
        clock: &Clock,
        pressing: &Rules,
    ) -> bool {
        match self {
            Self::All => true,
            Self::View(view) => view.matches(task, status, clock, pressing),
            Self::Pressing => pressing.matches(task, status, clock.today()),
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

/// The sentence a view is made from, said in the New view dialog
/// (task_view_dialog.rs): for a new view (`target` None), or for the view
/// whose filter is being changed. Kept while the draft is up, so saying it
/// again opens the dialog with it.
pub(crate) struct SentenceBox {
    pub(crate) target: Option<String>,
    pub(crate) input: Entity<TextareaState>,
    /// Why the last sentence made no view, under the box in the dialog.
    pub(crate) note: Option<String>,
    /// The dialog's layer while it's up, so only it is closed.
    pub(crate) dialog: Option<usize>,
    _sub: Subscription,
}

/// A view being made or changed, shown in the main pane until it's saved.
pub(crate) struct Draft {
    view: TaskView,
    name: Entity<InputState>,
    _name_sub: Subscription,
    /// The one amber line: what couldn't be used, or why nothing could.
    note: Option<String>,
}

/// Making, changing or renaming a view. Every move between these is one of
/// `Threadbear`'s methods below (`start_new_view`, `say_view_again`,
/// `send_view_sentence`, `land_parsed_view`, `close_view_dialog`,
/// `save_view_draft`, `cancel_view_edit`, `start_renaming_view`,
/// `commit_view_rename`), nowhere else. The dialog is up in `Typing` and
/// `Parsing` and in no other.
#[derive(Default)]
pub(crate) enum ViewEdit {
    #[default]
    Idle,
    /// The New view dialog is up with its box focused. A draft already
    /// open (said again) stays behind it.
    Typing {
        sentence: SentenceBox,
        draft: Option<Draft>,
    },
    /// Sent to the runner: the dialog's box is disabled with a spinner.
    Parsing {
        sentence: SentenceBox,
        request: u64,
        draft: Option<Draft>,
    },
    /// The dialog is down; the draft's chips, name, Save and Cancel are in
    /// the main pane.
    Drafting { sentence: SentenceBox, draft: Draft },
    /// A view's name, edited in its row.
    Renaming {
        id: String,
        input: Entity<InputState>,
        _sub: Subscription,
    },
}

impl ViewEdit {
    pub(crate) fn find_draft(&self) -> Option<&TaskView> {
        self.find_draft_of().map(|draft| &draft.view)
    }

    fn find_draft_of(&self) -> Option<&Draft> {
        match self {
            Self::Drafting { draft, .. }
            | Self::Typing {
                draft: Some(draft), ..
            }
            | Self::Parsing {
                draft: Some(draft), ..
            } => Some(draft),
            _ => None,
        }
    }

    fn find_draft_mut(&mut self) -> Option<&mut Draft> {
        match self {
            Self::Drafting { draft, .. }
            | Self::Typing {
                draft: Some(draft), ..
            }
            | Self::Parsing {
                draft: Some(draft), ..
            } => Some(draft),
            _ => None,
        }
    }

    fn find_sentence(&self) -> Option<&SentenceBox> {
        match self {
            Self::Typing { sentence, .. }
            | Self::Parsing { sentence, .. }
            | Self::Drafting { sentence, .. } => Some(sentence),
            _ => None,
        }
    }

    /// The sentence the dialog shows, while it's up.
    pub(crate) fn find_dialog_sentence(&self) -> Option<&SentenceBox> {
        match self {
            Self::Typing { sentence, .. } | Self::Parsing { sentence, .. } => Some(sentence),
            _ => None,
        }
    }

    pub(crate) fn find_dialog_sentence_mut(&mut self) -> Option<&mut SentenceBox> {
        match self {
            Self::Typing { sentence, .. } | Self::Parsing { sentence, .. } => Some(sentence),
            _ => None,
        }
    }

    /// A new view's draft is up (the dialog may be over it).
    pub(crate) fn is_drafting_new_view(&self) -> bool {
        self.find_draft().is_some() && self.find_sentence().is_some_and(|s| s.target.is_none())
    }

    pub(crate) fn is_parsing(&self) -> bool {
        matches!(self, Self::Parsing { .. })
    }
}

/// What a view's menu or a draft's chip does.
#[derive(Clone, Debug)]
pub(crate) enum ViewAction {
    Rename(String),
    Change(String),
    Duplicate(String),
    Delete(String),
    FlipOp(At),
    /// A value ticked on a chip's menu, and where that menu was, to open it
    /// again there.
    ToggleValue(At, String, Point<Pixels>),
    RemoveClause(At),
    AddClause(Field, String),
    /// A chip's Or…: another condition either of which will do.
    AddChoice(At, Field, String),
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

    pub(crate) fn write_task_views(
        &mut self,
        change: impl FnOnce(&mut Vec<TaskView>),
        cx: &mut Context<Self>,
    ) {
        let before = self.list_task_views().to_vec();
        let mut list = before.clone();
        change(&mut list);
        list.truncate(views::VIEWS_MAX);
        self.settings.saved.task_views = Some(list);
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
            self.adopt_task_views(list, cx);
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
        if self.settings.saved.task_view_starters == Some(true)
            || self.user_prefs_sync.task_views_sync() == TaskViewsSync::Asking
        {
            return;
        }
        self.settings.saved.task_view_starters = Some(true);
        if self.settings.saved.task_views.is_some()
            && views::has_had_starters(self.list_task_views())
        {
            self.save_settings_soon(cx);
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

    /// What the list is filtered by now: the draft while one is open, else
    /// the left bar's pick (a view since deleted is All tasks).
    pub(crate) fn task_lens(&self) -> Lens {
        if let Some(view) = self.tasks.page.edit.find_draft() {
            return Lens::View(Box::new(view.clone()));
        }
        match &self.tasks.page.filter {
            Filter::All => Lens::All,
            Filter::View(id) => self
                .find_task_view(id)
                .map_or(Lens::All, |v| Lens::View(Box::new(v.clone()))),
            Filter::Pressing => Lens::Pressing,
            Filter::Project(id) => Lens::Project(id.clone()),
        }
    }

    /// Whether a task shows under the left bar's pick, before the switches.
    pub(crate) fn task_lens_matches(&self, task: &ProjectTask) -> bool {
        self.task_lens().matches(
            task,
            self.task_status(task),
            &Clock::local(crate::now_ms()),
            &self.task_badge_rules(),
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
    }

    /// The badge popover's Show these tasks: the Pressing view, or the same
    /// tasks unlisted once it's been deleted.
    pub(crate) fn pressing_filter(&self) -> Filter {
        self.list_task_views()
            .iter()
            .find(|v| v.is_pressing())
            .map_or(Filter::Pressing, |v| Filter::View(v.id.clone()))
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
        said: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> SentenceBox {
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 6)
                .submit_on_enter(true)
                .placeholder("e.g. overdue or due this week, not in the backlog")
                .default_value(said.to_owned())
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

    fn draft_of(
        &mut self,
        view: TaskView,
        note: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Draft {
        let name = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Name")
                .default_value(view.name.clone())
        });
        let sub = cx.subscribe_in(&name, window, |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.save_view_draft(cx);
            }
        });
        Draft {
            view,
            name,
            _name_sub: sub,
            note,
        }
    }

    /// "＋ New view": the dialog comes up, its box focused.
    pub(crate) fn start_new_view(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if window.has_active_dialog(cx) {
            return;
        }
        // Its draft's up already: say it again rather than start over.
        if let ViewEdit::Drafting { sentence, .. } = &self.tasks.page.edit {
            if sentence.target.is_none() {
                self.say_view_again(window, cx);
                return;
            }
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
        let sentence = self.sentence_box(None, "", window, cx);
        self.tasks.page.edit = ViewEdit::Typing {
            sentence,
            draft: None,
        };
        self.set_mode(crate::shell::SidebarMode::Tasks, cx);
        self.open_view_dialog(window, cx);
        cx.notify();
    }

    /// "Say it differently" over a draft: the dialog again, with what was
    /// said, the draft staying behind it.
    pub(crate) fn say_view_again(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if window.has_active_dialog(cx) {
            return;
        }
        let ViewEdit::Drafting { sentence, draft } = std::mem::take(&mut self.tasks.page.edit)
        else {
            return;
        };
        self.tasks.page.edit = ViewEdit::Typing {
            sentence,
            draft: Some(draft),
        };
        self.open_view_dialog(window, cx);
        cx.notify();
    }

    /// The dialog went down (Cancel, Escape, a press outside, or a view
    /// made): back to the draft behind it, or to nothing. Once a view's
    /// read the state's already Drafting, and this leaves it.
    pub(crate) fn close_view_dialog(&mut self, cx: &mut Context<Self>) {
        let (mut sentence, draft) = match std::mem::take(&mut self.tasks.page.edit) {
            ViewEdit::Typing { sentence, draft }
            | ViewEdit::Parsing {
                sentence, draft, ..
            } => (sentence, draft),
            other => {
                self.tasks.page.edit = other;
                return;
            }
        };
        sentence.dialog = None;
        sentence.note = None;
        self.tasks.page.edit = match draft {
            Some(draft) => ViewEdit::Drafting { sentence, draft },
            None => ViewEdit::Idle,
        };
        cx.notify();
    }

    /// "Pick filters by hand", when nothing could be read: an empty draft
    /// to add conditions to, the dialog down.
    pub(crate) fn draft_view_by_hand(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (mut sentence, draft) = match std::mem::take(&mut self.tasks.page.edit) {
            ViewEdit::Typing { sentence, draft } => (sentence, draft),
            other => {
                self.tasks.page.edit = other;
                return;
            }
        };
        let dialog = sentence.dialog.take();
        sentence.note = None;
        let draft = match draft {
            Some(draft) => draft,
            None => {
                let view = self.make_empty_view(sentence.target.as_deref());
                self.draft_of(view, None, window, cx)
            }
        };
        self.tasks.page.edit = ViewEdit::Drafting { sentence, draft };
        self.close_view_dialog_layer(dialog, window, cx);
        cx.notify();
    }

    /// The view a sentence fills in: the one being changed, or a new one.
    fn make_empty_view(&mut self, target: Option<&str>) -> TaskView {
        if let Some(view) = target.and_then(|id| self.find_task_view(id)) {
            return view.clone();
        }
        let seed = self.new_view_seed();
        TaskView {
            id: views::new_view_id(seed, self.list_task_views()),
            name: String::new(),
            prompt: None,
            builtin: None,
            filter: ViewFilter::default(),
            sort: None,
            group: None,
            extra: Default::default(),
        }
    }

    /// "Change what it shows…": the same draft, for that view, with the
    /// sentence it was made from ready to say again.
    fn change_view(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.find_task_view(id).cloned() else {
            return;
        };
        let said = view.prompt.clone().unwrap_or_default();
        let sentence = self.sentence_box(Some(view.id.clone()), &said, window, cx);
        let draft = self.draft_of(view, None, window, cx);
        self.tasks.page.filter = Filter::View(id.to_owned());
        self.tasks.page.edit = ViewEdit::Drafting { sentence, draft };
        self.set_mode(crate::shell::SidebarMode::Tasks, cx);
        cx.notify();
    }

    /// Return in the dialog's box, Make view, or an example: asks the
    /// runner to read it.
    pub(crate) fn send_view_sentence(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (mut sentence, draft) = match std::mem::take(&mut self.tasks.page.edit) {
            ViewEdit::Typing { sentence, draft } => (sentence, draft),
            other => {
                self.tasks.page.edit = other;
                return;
            }
        };
        let said: String = sentence_text(&sentence.input, cx)
            .chars()
            .take(views::PROMPT_CHARS_MAX)
            .collect();
        if said.is_empty() {
            self.tasks.page.edit = ViewEdit::Typing { sentence, draft };
            return;
        }
        sentence.note = None;
        self.tasks.page.next_parse += 1;
        let request = self.tasks.page.next_parse;
        self.tasks.page.edit = ViewEdit::Parsing {
            sentence,
            request,
            draft,
        };
        cx.notify();
        let going = crate::call_action(
            self.client.clone(),
            "tasks.parseView",
            json!({ "text": said }),
        );
        cx.spawn_in(window, async move |this, cx| {
            let result = going.await;
            this.update_in(cx, |this, window, cx| {
                let parsed = match result {
                    Ok(value) => serde_json::from_value::<ParsedView>(value).unwrap_or_default(),
                    Err(error) => ParsedView {
                        reason: Some(format!("Couldn't read that: {}.", error.message)),
                        ..ParsedView::default()
                    },
                };
                this.land_parsed_view(request, &said, parsed, window, cx);
            })
            .ok();
        })
        .detach();
    }

    /// The runner's answer: the draft, with its chips, and the dialog down;
    /// or nothing read, and the dialog stays up saying why.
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
        let ViewEdit::Parsing {
            mut sentence,
            draft,
            ..
        } = std::mem::take(&mut self.tasks.page.edit)
        else {
            return;
        };
        let note = parsed.note();
        let Some(read) = parsed.view else {
            sentence.note = note;
            sentence.input.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
            self.tasks.page.edit = ViewEdit::Typing { sentence, draft };
            cx.notify();
            return;
        };
        let mut view = match draft {
            Some(draft) => draft.view,
            None => self.make_empty_view(sentence.target.as_deref()),
        };
        view.filter = read.filter;
        view.builtin = None;
        view.sort = read.sort.or(view.sort);
        view.group = read.group.or(view.group);
        if let Some(name) = views::tidy_name(&read.name) {
            view.name = name;
        }
        view.prompt = Some(said.to_owned());
        let dialog = sentence.dialog.take();
        let draft = self.draft_of(view, note, window, cx);
        self.tasks.page.edit = ViewEdit::Drafting { sentence, draft };
        self.close_view_dialog_layer(dialog, window, cx);
        if let Some(draft) = self.tasks.page.edit.find_draft_of() {
            let name = draft.name.clone();
            window.defer(cx, move |window, cx| {
                name.update(cx, |s, cx| s.focus(window, cx));
                crate::web_panels::keyboard_to_app(window);
            });
        }
        cx.notify();
    }

    /// Whether the draft can be saved: it has to show something narrower
    /// than All tasks, or in an order of its own.
    fn can_save_draft(view: &TaskView) -> bool {
        view.is_pressing() || !view.filter.is_empty() || view.sort.is_some() || view.group.is_some()
    }

    /// Save, or Return in the name box: added at the end (or put back in
    /// its place when changed) and selected.
    fn save_view_draft(&mut self, cx: &mut Context<Self>) {
        let Some(draft) = self.tasks.page.edit.find_draft_mut() else {
            return;
        };
        if !Self::can_save_draft(&draft.view) {
            return;
        }
        let typed = input_text(&draft.name, cx);
        let mut view = draft.view.clone();
        let Some(name) = views::tidy_name(&typed)
            .or_else(|| views::tidy_name(&view.name))
            .or_else(|| self.describe_first_condition(&view))
        else {
            return;
        };
        view.name = name;
        let full = self.list_task_views().len() >= views::VIEWS_MAX
            && self.find_task_view(&view.id).is_none();
        if full {
            self.show_error(format!("There's room for {} views.", views::VIEWS_MAX), cx);
            return;
        }
        let id = view.id.clone();
        self.write_task_views(
            |list| match list.iter_mut().find(|v| v.id == view.id) {
                Some(slot) => *slot = view,
                None => list.push(view),
            },
            cx,
        );
        self.tasks.page.edit = ViewEdit::Idle;
        self.tasks.page.filter = Filter::View(id);
        cx.notify();
    }

    fn describe_first_condition(&self, view: &TaskView) -> Option<String> {
        let (_, c) = view.filter.conditions().next()?;
        views::tidy_name(&format!("{} {}", c.field.label(), self.describe_values(c)))
    }

    /// Escape or Cancel: nothing changes.
    pub(crate) fn cancel_view_edit(&mut self, cx: &mut Context<Self>) {
        if !matches!(self.tasks.page.edit, ViewEdit::Idle) {
            self.tasks.page.edit = ViewEdit::Idle;
            cx.notify();
        }
    }

    fn start_renaming_view(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.find_task_view(id) else {
            return;
        };
        let name = view.name.clone();
        let input = cx.new(|cx| InputState::new(window, cx).default_value(name));
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.commit_view_rename(cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.page.edit = ViewEdit::Renaming {
            id: id.to_owned(),
            input,
            _sub: sub,
        };
        cx.notify();
    }

    fn commit_view_rename(&mut self, cx: &mut Context<Self>) {
        let ViewEdit::Renaming { id, input, .. } = std::mem::take(&mut self.tasks.page.edit) else {
            return;
        };
        if let Some(name) = views::tidy_name(&input_text(&input, cx)) {
            self.write_task_views(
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

    fn delete_view(&mut self, id: &str, cx: &mut Context<Self>) {
        let editing = match &self.tasks.page.edit {
            ViewEdit::Renaming { id: r, .. } => r == id,
            edit => edit
                .find_sentence()
                .is_some_and(|s| s.target.as_deref() == Some(id)),
        };
        if editing {
            self.tasks.page.edit = ViewEdit::Idle;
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

    fn change_draft(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut ViewFilter)) {
        if let Some(draft) = self.tasks.page.edit.find_draft_mut() {
            change(&mut draft.view.filter);
            draft.view.builtin = None;
            cx.notify();
        }
    }

    /// A menu closes on every choice, so after a tick the chip's values
    /// open again where they were, for ticking several in one go. Not when
    /// the last value went and took its condition with it.
    fn reopen_value_menu(
        &mut self,
        at: At,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(draft) = self.tasks.page.edit.find_draft() else {
            return;
        };
        let Some(menu) = draft
            .filter
            .conditions()
            .find(|(i, _)| *i == at)
            .map(|(_, c)| self.value_menu(at, c, position))
        else {
            return;
        };
        // After this menu has finished closing, or its close takes the new one.
        cx.defer_in(window, move |this, window, cx| {
            this.open_menu(None, menu, position, false, window, cx);
        });
    }

    pub(crate) fn run_view_action(
        &mut self,
        action: ViewAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            ViewAction::Rename(id) => self.start_renaming_view(&id, window, cx),
            ViewAction::Change(id) => self.change_view(&id, window, cx),
            ViewAction::Duplicate(id) => self.duplicate_view(&id, cx),
            ViewAction::Delete(id) => self.delete_view(&id, cx),
            ViewAction::FlipOp(at) => self.change_draft(cx, |f| f.flip_op(at)),
            ViewAction::ToggleValue(at, value, position) => {
                let count = |this: &Self| {
                    this.tasks
                        .page
                        .edit
                        .find_draft()
                        .map(|d| d.filter.conditions().count())
                };
                let before = count(self);
                self.change_draft(cx, |f| f.toggle_value(at, &value));
                // A condition gone moves the others along: no menu then.
                if count(self) == before {
                    self.reopen_value_menu(at, position, window, cx);
                }
            }
            ViewAction::RemoveClause(at) => self.change_draft(cx, |f| f.remove(at)),
            ViewAction::AddClause(field, value) => {
                self.change_draft(cx, |f| {
                    f.add(field, &value);
                });
            }
            ViewAction::AddChoice(at, field, value) => {
                self.change_draft(cx, |f| {
                    f.add_choice(at, field, &value);
                });
            }
        }
    }

    /// Sorting from the list's menu while a view (or the draft) is open
    /// saves it on that view; elsewhere it's the app's own.
    pub(crate) fn choose_task_order(
        &mut self,
        sort: Option<threadbear_core::task_view::TaskSort>,
        group: Option<threadbear_core::task_view::TaskGroup>,
        cx: &mut Context<Self>,
    ) {
        if let Some(draft) = self.tasks.page.edit.find_draft_mut() {
            draft.view.sort = sort.or(draft.view.sort);
            draft.view.group = group.or(draft.view.group);
            cx.notify();
            return;
        }
        if let Filter::View(id) = self.tasks.page.filter.clone() {
            if self.find_task_view(&id).is_some() {
                self.write_task_views(
                    |list| {
                        if let Some(v) = list.iter_mut().find(|v| v.id == id) {
                            v.sort = sort.or(v.sort);
                            v.group = group.or(v.group);
                        }
                    },
                    cx,
                );
                return;
            }
        }
        let saved = &mut self.settings.saved;
        saved.task_sort = sort.or(saved.task_sort);
        saved.task_group = group.or(saved.task_group);
        self.save_settings_soon(cx);
        cx.notify();
    }
}

// The left bar.
impl Threadbear {
    fn view_menu(&self, view: &TaskView) -> Vec<MenuRow> {
        let act = |a: ViewAction| MenuAction::ProjectTask(TaskMenuAction::View(a));
        let id = view.id.clone();
        let mut rows = vec![MenuRow::item(
            "Rename",
            "pencil",
            act(ViewAction::Rename(id.clone())),
        )];
        // The badge's view shows what the badge counts: its rules are
        // changed from the badge.
        if !view.is_pressing() {
            rows.push(MenuRow::item(
                "Change what it shows…",
                "slider.horizontal.3",
                act(ViewAction::Change(id.clone())),
            ));
        }
        rows.push(MenuRow::item(
            "Duplicate",
            "doc.on.doc",
            act(ViewAction::Duplicate(id.clone())),
        ));
        rows.push(MenuRow::separator());
        rows.push(MenuRow::item(
            "Delete",
            "trash",
            act(ViewAction::Delete(id)),
        ));
        rows
    }

    /// The views' rows, in their order, each with its count, then New view.
    pub(crate) fn render_task_view_rows(
        &self,
        count: &dyn Fn(&TaskView) -> usize,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let edit = &self.tasks.page.edit;
        let mut rows = Vec::new();
        for view in self.list_task_views() {
            if let ViewEdit::Renaming { id, input, .. } = edit {
                if id == &view.id {
                    rows.push(
                        tipped(
                            div()
                                .id("task-view-rename")
                                .w_full()
                                .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                                    if ev.keystroke.key == "escape" {
                                        this.cancel_view_edit(cx);
                                        cx.stop_propagation();
                                    }
                                })),
                            "Type a name and press Return",
                        )
                        .child(Input::new(input).small())
                        .into_any_element(),
                    );
                    continue;
                }
            }
            rows.push(self.render_view_row(view, count(view), cx));
        }
        // A new view's draft is what the page shows, so its row is the one
        // picked (its count is the draft's title's).
        rows.push(self.render_new_view_row(edit.is_drafting_new_view(), cx));
        rows
    }

    fn render_view_row(&self, view: &TaskView, count: usize, cx: &mut Context<Self>) -> AnyElement {
        let filter = Filter::View(view.id.clone());
        let active =
            !self.tasks.page.edit.is_drafting_new_view() && self.tasks.page.filter == filter;
        let symbol = view.symbol();
        let icon = crate::icons::symbol(symbol)
            .with_size(px(14.))
            .text_color(if active {
                style::link_text(cx)
            } else {
                style::secondary_text(cx)
            })
            .into_any_element();
        let menu = self.view_menu(view);
        let (id, onto) = (view.id.clone(), view.id.clone());
        let drag = DraggedView {
            id: view.id.clone(),
            name: view.name.clone().into(),
            symbol,
        };
        let slot = style::faint_text(cx);
        let row = crate::task_workspace::render_filter_row(
            &format!("task-view-{}", view.id),
            icon,
            &view.name,
            count,
            active,
            cx,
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
        tipped(row, format!("Show {} in Tasks", view.name))
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.tasks.page.filter = Filter::View(id.clone());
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

    /// "＋ New view", picked while a new view's draft is up.
    fn render_new_view_row(&self, drafting: bool, cx: &mut Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        let selected = style::sidebar_selected(cx);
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
                .when(drafting, |el| el.bg(selected))
                .when(!drafting, |el| {
                    el.text_color(style::secondary_text(cx))
                        .hover(move |s| s.bg(hover))
                })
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

// The draft, in the main pane.
impl Threadbear {
    /// The values a chip's menu offers: the field's own, or those in use.
    fn list_field_values(&self, field: Field) -> Vec<String> {
        if let Some(fixed) = field.fixed_values() {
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
        out.push("none".to_owned());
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
        c.values
            .iter()
            .map(|v| self.describe_value(c.field, v))
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn value_menu(&self, at: At, c: &Condition, position: Point<Pixels>) -> Vec<MenuRow> {
        let mut values = self.list_field_values(c.field);
        for v in &c.values {
            if !values.contains(v) {
                values.push(v.clone());
            }
        }
        values
            .into_iter()
            .map(|v| {
                let ticked = c.values.contains(&v);
                MenuRow::item(
                    self.describe_value(c.field, &v),
                    c.field.symbol(),
                    MenuAction::ProjectTask(TaskMenuAction::View(ViewAction::ToggleValue(
                        at, v, position,
                    ))),
                )
                .checked(ticked)
            })
            .chain(
                self.has_room_for_choice(at)
                    .then(|| {
                        vec![
                            MenuRow::separator(),
                            MenuRow::submenu(
                                "Or…",
                                "plus",
                                self.add_condition_menu(|field, v| {
                                    ViewAction::AddChoice(at, field, v)
                                }),
                            ),
                        ]
                    })
                    .into_iter()
                    .flatten(),
            )
            .collect()
    }

    /// Whether the draft's group at `at` (or its plain chip) can take
    /// another choice.
    fn has_room_for_choice(&self, at: At) -> bool {
        match self
            .tasks
            .page
            .edit
            .find_draft()
            .and_then(|d| d.filter.all.get(at.entry))
        {
            Some(Clause::Group(g)) => g.any.len() < views::GROUP_MAX,
            Some(Clause::Known(_)) => true,
            _ => false,
        }
    }

    /// The fields, each with its values: ＋'s menu, and a chip's Or….
    fn add_condition_menu(&self, act: impl Fn(Field, String) -> ViewAction) -> Vec<MenuRow> {
        Field::PICKABLE
            .into_iter()
            .map(|field| {
                let values = self
                    .list_field_values(field)
                    .into_iter()
                    .map(|v| {
                        MenuRow::item(
                            self.describe_value(field, &v),
                            field.symbol(),
                            MenuAction::ProjectTask(TaskMenuAction::View(act(field, v))),
                        )
                    })
                    .collect();
                MenuRow::submenu(field.label(), field.symbol(), values)
            })
            .collect()
    }

    /// One part of a chip, a hairline before it unless it's the first.
    fn chip_part(&self, id: String, text: String, first: bool, cx: &App) -> Stateful<Div> {
        div()
            .id(SharedString::from(id))
            .px(px(7.))
            .py(px(3.))
            .max_w(px(220.))
            .truncate()
            .when(!first, |el| {
                el.border_l_1().border_color(style::hairline(cx))
            })
            .child(text)
    }

    fn render_condition_chip(&self, at: At, c: &Condition, cx: &mut Context<Self>) -> AnyElement {
        let at_id = match at.choice {
            Some(choice) => format!("{}-{choice}", at.entry),
            None => at.entry.to_string(),
        };
        let values = self.describe_values(c);
        let (op_word, other) = match (c.field, c.op) {
            (Field::Title, Op::Is) => ("contains", "doesn't contain"),
            (Field::Title, Op::IsNot) => ("doesn't contain", "contains"),
            (_, Op::Is) => ("is", "is not"),
            (_, Op::IsNot) => ("is not", "is"),
        };
        let hover = style::hover_fill(cx);
        let secondary = style::secondary_text(cx);
        let label = c.field.label();
        let field = self
            .chip_part(
                format!("view-chip-{at_id}-field"),
                label.to_owned(),
                true,
                cx,
            )
            .text_color(secondary);
        let op = tipped(
            self.chip_part(
                format!("view-chip-{at_id}-op"),
                op_word.to_owned(),
                false,
                cx,
            )
            .text_color(secondary)
            .cursor_pointer()
            .hover(move |s| s.bg(hover)),
            format!("{label} {op_word}: make it {other}"),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.run_view_action(ViewAction::FlipOp(at), window, cx);
        }));
        let value_part = self.chip_part(
            format!("view-chip-{at_id}-values"),
            values.clone(),
            false,
            cx,
        );
        // Title text comes from the sentence only.
        let value = if c.field == Field::Title {
            value_part.into_any_element()
        } else {
            let condition = c.clone();
            tipped(
                value_part.cursor_pointer().hover(move |s| s.bg(hover)),
                format!("Choose which {} it shows", label.to_lowercase()),
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let menu = this.value_menu(at, &condition, ev.position());
                this.open_menu(None, menu, ev.position(), false, window, cx);
            }))
            .into_any_element()
        };
        let remove = tipped(
            self.chip_part(
                format!("view-chip-{at_id}-remove"),
                "×".to_owned(),
                false,
                cx,
            )
            .text_color(secondary)
            .cursor_pointer()
            .hover(move |s| s.bg(hover)),
            format!("Remove {label} {op_word} {values}"),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.run_view_action(ViewAction::RemoveClause(at), window, cx);
        }));
        h_flex()
            .flex_none()
            .rounded(px(6.))
            .border_1()
            .border_color(style::hairline(cx))
            .bg(style::chip_fill(cx))
            .text_size(px(style::size::DETAIL))
            .overflow_hidden()
            .child(field)
            .child(op)
            .child(value)
            .child(remove)
            .into_any_element()
    }

    /// An "or" group: its chips in one outline, a dim "or" between them.
    fn render_or_group(
        &self,
        entry: usize,
        filter: &ViewFilter,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut group = h_flex()
            .flex_none()
            .flex_wrap()
            .items_center()
            .gap(px(4.))
            .p(px(3.))
            .rounded(px(8.))
            .border_1()
            .border_color(style::hairline(cx));
        let chips = filter.conditions().filter(|(at, _)| at.entry == entry);
        for (n, (at, c)) in chips.enumerate() {
            if n > 0 {
                group = group.child(
                    crate::highlights::tipped_as(
                        div()
                            .id(SharedString::from(format!("view-chip-{entry}-or-{n}")))
                            .px(px(2.))
                            .text_size(px(style::size::DETAIL))
                            .text_color(style::secondary_text(cx)),
                        "A task shows when any of these holds",
                        Role::GenericContainer,
                    )
                    .child("or"),
                );
            }
            group = group.child(self.render_condition_chip(at, c, cx));
        }
        group.into_any_element()
    }

    /// What was said, and the dialog again to say it differently.
    fn render_said_row(&self, sentence: &SentenceBox, cx: &mut Context<Self>) -> Div {
        let hover = style::hover_fill(cx);
        let said = sentence_text(&sentence.input, cx);
        let say_again = tipped(
            div()
                .id("task-view-say-again")
                .flex_none()
                .rounded(px(6.))
                .px(px(8.))
                .py(px(3.))
                .text_size(px(style::size::DETAIL))
                .text_color(style::link_text(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(if said.is_empty() {
                    "Say what it shows"
                } else {
                    "Say it differently"
                }),
            "Change what you said this view shows",
        )
        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
            this.say_view_again(window, cx);
        }));
        h_flex()
            .items_center()
            .gap(px(6.))
            .px(px(12.))
            .when(!said.is_empty(), |el| {
                el.child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::DETAIL))
                        .text_color(style::secondary_text(cx))
                        .child(format!("\u{201c}{said}\u{201d}")),
                )
            })
            .child(say_again)
    }

    /// The draft at the top of the main pane: its title and count, its
    /// chips, a name, Save and Cancel, and what couldn't be used.
    pub(crate) fn render_view_draft(
        &self,
        matching: usize,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let edit = &self.tasks.page.edit;
        let (draft, sentence) = match edit {
            ViewEdit::Drafting { sentence, draft }
            | ViewEdit::Typing {
                sentence,
                draft: Some(draft),
            }
            | ViewEdit::Parsing {
                sentence,
                draft: Some(draft),
                ..
            } => (draft, sentence),
            _ => return None,
        };
        let target = sentence.target.as_deref();
        let title = target
            .and_then(|id| self.find_task_view(id))
            .map_or_else(|| "New view".to_owned(), |v| v.name.clone());
        let mut chips = h_flex().w_full().flex_wrap().gap(px(6.));
        for (entry, clause) in draft.view.filter.all.iter().enumerate() {
            match clause {
                Clause::Known(c) => {
                    chips = chips.child(self.render_condition_chip(At::plain(entry), c, cx));
                }
                Clause::Group(_) => {
                    chips = chips.child(self.render_or_group(entry, &draft.view.filter, cx));
                }
                Clause::Unknown(_) => {}
            }
        }
        let menu = self.add_condition_menu(ViewAction::AddClause);
        let hover = style::hover_fill(cx);
        let can_add = draft.view.filter.all.len() < views::CLAUSES_MAX;
        let add_chip = tipped(
            div()
                .id("view-chip-add")
                .flex_none()
                .px(px(8.))
                .py(px(3.))
                .rounded(px(6.))
                .border_1()
                .border_dashed()
                .border_color(style::hairline(cx))
                .text_size(px(style::size::DETAIL))
                .text_color(style::secondary_text(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child("＋"),
            if can_add {
                "Add a condition"
            } else {
                "There's room for no more conditions"
            },
        );
        let add = if can_add {
            add_chip
                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    this.open_menu(None, menu.clone(), ev.position(), false, window, cx);
                }))
                .into_any_element()
        } else {
            add_chip.into_any_element()
        };
        chips = chips.child(add);
        let can_save = Self::can_save_draft(&draft.view);
        let (primary, primary_hover, primary_text) = (
            cx.theme().primary,
            cx.theme().primary_hover,
            cx.theme().primary_foreground,
        );
        let save_button = tipped(
            div()
                .id("task-view-save")
                .flex_none()
                .rounded(px(6.))
                .px(px(12.))
                .py(px(4.))
                .bg(primary)
                .text_color(primary_text)
                .text_size(px(style::size::LABEL))
                .when(can_save, |el| {
                    el.cursor_pointer().hover(move |s| s.bg(primary_hover))
                })
                .when(!can_save, |el| el.opacity(0.45))
                .child("Save"),
            if can_save {
                "Save this view"
            } else {
                "Add a condition to save it"
            },
        );
        let save = if can_save {
            save_button
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.save_view_draft(cx)))
                .into_any_element()
        } else {
            save_button.into_any_element()
        };
        let cancel = tipped(
            div()
                .id("task-view-cancel")
                .flex_none()
                .rounded(px(6.))
                .px(px(8.))
                .py(px(4.))
                .text_size(px(style::size::LABEL))
                .text_color(style::secondary_text(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child("Cancel"),
            "Don't save this view",
        )
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.cancel_view_edit(cx)));
        let name = tipped(
            div()
                .id("task-view-name")
                .flex_none()
                .w(px(220.))
                .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                    if ev.keystroke.key == "escape" {
                        this.cancel_view_edit(cx);
                        cx.stop_propagation();
                    }
                })),
            "The view's name in the left bar. Return saves",
        )
        .child(Input::new(&draft.name).small());
        let tasks_word = if matching == 1 { "task" } else { "tasks" };
        let said_row = self.render_said_row(sentence, cx);
        Some(
            v_flex()
                .flex_none()
                .w_full()
                .gap(px(10.))
                .px(px(16.))
                .pt(px(18.))
                .pb(px(10.))
                .child(
                    h_flex()
                        .items_baseline()
                        .gap(px(10.))
                        .px(px(12.))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(24.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(title),
                        )
                        .child(
                            div()
                                .text_color(style::secondary_text(cx))
                                .child(format!("{matching} {tasks_word}")),
                        ),
                )
                .child(said_row)
                .child(chips)
                .when_some(draft.note.clone(), |el, note| {
                    el.child(
                        crate::highlights::tipped_as(
                            div()
                                .id("task-view-note")
                                .px(px(12.))
                                .text_size(px(style::size::DETAIL))
                                .text_color(style::needs_you_text(cx)),
                            note.clone(),
                            Role::GenericContainer,
                        )
                        .child(note),
                    )
                })
                .child(
                    h_flex()
                        .items_center()
                        .gap(px(8.))
                        .child(name)
                        .child(save)
                        .child(cancel),
                )
                .into_any_element(),
        )
    }
}
