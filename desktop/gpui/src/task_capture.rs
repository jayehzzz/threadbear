//! The New task box (⌘N's task, a reply's Save as task) and the one-line
//! capture at the top of the Tasks page. The box is laid out as Linear's new
//! issue box: the title, a description, then a row of chips (list, priority,
//! project, tags, due, kind), each opening a small searchable menu. A project
//! is suggested before anything is picked: the thread's, the Tasks filter's,
//! or one whose name and tasks share a word with the title
//! (`threadbear_core::task_capture`). Every chip Mike leaves alone is on
//! automatic, drawn in blue with "auto": the runner's small model fills it
//! from what he wrote after the save (tasks.create's `autoFields`,
//! runner/src/task-autofill.ts). Picking anything in a chip's menu, even
//! "No priority", makes it his; its menu's Automatic hands it back.

use crate::app::Threadbear;
use crate::highlights::{tipped, tipped_as};
use crate::project_tasks::{priority_color, status_icon};
use crate::style::{self, px};
use crate::task_workspace::{parse_tags, Filter};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::calendar::{CalendarState, Date};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::mac_look;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};
use threadbear_core::project_tasks::{Priority, ProjectTask, Status, WorkKind};
use threadbear_core::task_capture::{
    captured_task_with_details, due_label, guess_project, priority_for_key, rank_choices,
    suggested_projects, today, DuePreset, NaiveDate, ProjectWords, PRIORITY_ROWS,
};

// The row supplies the space above Save and the dialog supplies it below.
const SAVE_PADDING: f32 = 8.;

/// One of the chips' menus.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Picker {
    List,
    Priority,
    Project,
    Tags,
    Due,
    Kind,
}

impl Picker {
    /// The letter that opens it with ⌘⇧ while the box has the keyboard.
    fn key(self) -> &'static str {
        match self {
            Self::List => "b",
            Self::Priority => "p",
            Self::Project => "o",
            Self::Tags => "l",
            Self::Due => "d",
            Self::Kind => "k",
        }
    }

    fn shortcut(self) -> &'static str {
        match self {
            Self::List => "⌘⇧B",
            Self::Priority => "⌘⇧P",
            Self::Project => "⌘⇧O",
            Self::Tags => "⌘⇧L",
            Self::Due => "⌘⇧D",
            Self::Kind => "⌘⇧K",
        }
    }

    fn placeholder(self) -> &'static str {
        match self {
            Self::List => "Move to list…",
            Self::Priority => "Set priority…",
            Self::Project => "Search projects…",
            Self::Tags => "Search or add tags…",
            Self::Due => "Set due date…",
            Self::Kind => "Set kind…",
        }
    }

    const ALL: [Self; 6] = [
        Self::List,
        Self::Priority,
        Self::Project,
        Self::Tags,
        Self::Due,
        Self::Kind,
    ];

    /// The field's name in tasks.create's `autoFields`.
    fn auto_field(self) -> &'static str {
        match self {
            Self::List => "list",
            Self::Priority => "priority",
            Self::Project => "projects",
            Self::Tags => "tags",
            Self::Due => "due",
            Self::Kind => "kind",
        }
    }

    /// Its name on its chip while it's on automatic.
    fn name(self) -> &'static str {
        match self {
            Self::List => "List",
            Self::Priority => "Priority",
            Self::Project => "Project",
            Self::Tags => "Tags",
            Self::Due => "Due",
            Self::Kind => "Kind",
        }
    }
}

/// What a menu line does when picked.
#[derive(Clone, Debug, PartialEq)]
enum Pick {
    /// Hands the field back to the small model.
    Auto(Picker),
    List(String),
    Priority(Option<Priority>),
    Project(Option<String>),
    Tag(String),
    NewTag(String),
    Due(Option<DuePreset>),
    Kind(Option<WorkKind>),
}

/// A line in the open menu.
struct Row {
    pick: Pick,
    label: String,
    bold: Option<(usize, usize)>,
    hint: Option<String>,
    checked: bool,
}

/// Why the box chose the project it shows.
#[derive(Clone, Debug, PartialEq)]
enum Suggestion {
    /// The thread it was opened from (or the one open).
    Thread,
    /// The project the Tasks page is filtered to.
    Filter,
    /// A word the title shares with the project and its tasks.
    Words,
}

/// Both entry points create a task only. A failed write leaves the text and
/// selections intact so they can be corrected or retried.
pub(crate) struct TaskCapture {
    app: WeakEntity<Threadbear>,
    modal: bool,
    dialog_focus: Option<FocusHandle>,
    dialog_priority: Option<usize>,
    /// The Tasks page's one-line box.
    pub(crate) input: Entity<InputState>,
    /// The dialog's one box, for a title or a whole dictated paragraph
    /// (`captured_task` splits it on save).
    body: Entity<TextareaState>,
    search: Entity<InputState>,
    projects: Vec<String>,
    /// Set while `projects` is the box's own guess, not Mike's pick.
    suggestion: Option<Suggestion>,
    /// Mike changed the project himself: the box stops guessing.
    projects_touched: bool,
    /// The fields Mike set himself, empty ones included; the rest are on
    /// automatic. The project's is `projects_touched`.
    touched: HashSet<Picker>,
    list: Option<String>,
    tags: Vec<String>,
    priority: Option<Priority>,
    due: Option<NaiveDate>,
    kind: Option<WorkKind>,
    picker: Option<Picker>,
    /// The month beside the Due menu's rows (`due_calendar`).
    due_month: Entity<CalendarState>,
    highlight: usize,
    /// A menu closed by a click outside it, and when: the click on its own
    /// chip that closed it shouldn't open it again.
    closed_outside: Option<(Picker, Instant)>,
    /// Where each chip was last drawn, for its menu to open under it.
    chip_bounds: Rc<RefCell<HashMap<Picker, Bounds<Pixels>>>>,
    _subs: Vec<Subscription>,
    _keys: Option<Subscription>,
    saving: bool,
    error: Option<String>,
    /// The thread it was opened for (a row's Track as Task…): the new task
    /// is linked to it.
    thread_id: Option<String>,
    /// Details that came with the box, not typed in it: a done card
    /// follow-up's reason. Saved as the task's details, shown under the box.
    details: Option<String>,
    /// The ⌘-held keys were on show when it last drew.
    hints_shown: bool,
}

impl TaskCapture {
    pub(crate) fn new(
        app: WeakEntity<Threadbear>,
        modal: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let placeholder = if modal {
            "What do you want to come back to?"
        } else {
            "Add a task for later…"
        };
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let body = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .submit_on_enter(true)
                .placeholder(placeholder)
        });
        let search = cx.new(|cx| InputState::new(window, cx));
        let due_month = crate::due_calendar::new_state(None, window, cx);
        let mut subs = vec![
            cx.subscribe_in(&due_month, window, |this, _, event, window, cx| {
                if let Some(day) = crate::due_calendar::picked_day(event) {
                    if this.saving {
                        return;
                    }
                    this.due = Some(day);
                    this.touched.insert(Picker::Due);
                    this.close_picker(window, cx);
                }
            }),
            cx.subscribe_in(&input, window, |this, _, event, window, cx| match event {
                InputEvent::PressEnter { .. } => this.save(window, cx),
                InputEvent::Change => this.title_changed(cx),
                _ => {}
            }),
            // Shift-Return adds a line, and says so with a PressEnter too.
            cx.subscribe_in(&body, window, |this, _, event, window, cx| match event {
                InputEvent::PressEnter { shift: false, .. } => this.save(window, cx),
                InputEvent::Change => this.title_changed(cx),
                _ => {}
            }),
            cx.subscribe_in(&search, window, |this, _, event, _, cx| {
                if let InputEvent::Change = event {
                    this.highlight = 0;
                    cx.notify();
                }
            }),
        ];
        let keys = modal.then(|| {
            let me = cx.entity().downgrade();
            cx.intercept_keystrokes(move |event, window, cx| {
                let Some(me) = me.upgrade() else { return };
                let key = event.keystroke.clone();
                if me.update(cx, |this, cx| this.key_down(&key, window, cx)) {
                    cx.stop_propagation();
                }
            })
        });
        // The ⌘-held keys are the app's to show; the dialog is a view of
        // its own, so it redraws when they come or go.
        if let Some(owner) = app.upgrade().filter(|_| modal) {
            subs.push(cx.observe(&owner, |this, _, cx| {
                if this.hints_shown != crate::key_hints::showing() {
                    this.hints_shown = !this.hints_shown;
                    cx.notify();
                }
            }));
        }
        subs.shrink_to_fit();
        Self {
            app,
            modal,
            dialog_focus: None,
            dialog_priority: None,
            input,
            body,
            search,
            projects: Vec::new(),
            suggestion: None,
            projects_touched: false,
            touched: HashSet::new(),
            list: None,
            tags: Vec::new(),
            priority: None,
            due: None,
            kind: None,
            picker: None,
            due_month,
            highlight: 0,
            closed_outside: None,
            chip_bounds: Rc::default(),
            _subs: subs,
            _keys: keys,
            saving: false,
            error: None,
            thread_id: None,
            details: None,
            hints_shown: false,
        }
    }

    /// The box has the keyboard: its dialog holds the focus (a dialog
    /// opened over it doesn't), or its open menu's search field does.
    fn has_keyboard(&self, window: &Window, cx: &App) -> bool {
        self.dialog_focus
            .as_ref()
            .is_some_and(|f| f.contains_focused(window, cx))
            || (self.picker.is_some() && self.search.read(cx).focus_handle(cx).is_focused(window))
            || (self.picker == Some(Picker::Due)
                && self
                    .due_month
                    .read(cx)
                    .focus_handle
                    .contains_focused(window, cx))
    }

    /// A key pressed anywhere while the box is open, before the text fields
    /// and the dialog hear it. True means it was the box's.
    fn key_down(&mut self, key: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !self.modal || self.saving || !self.has_keyboard(window, cx) {
            return false;
        }
        let m = &key.modifiers;
        let plain = !m.platform && !m.control && !m.alt && !m.shift && !m.function;
        if let Some(picker) = self.picker {
            match key.key.as_str() {
                "escape" if plain => {
                    self.close_picker(window, cx);
                    return true;
                }
                "up" | "down" if plain => {
                    let rows = self.rows(cx).len();
                    if rows > 0 {
                        self.highlight = if key.key == "up" {
                            (self.highlight + rows - 1) % rows
                        } else {
                            (self.highlight + 1) % rows
                        };
                        cx.notify();
                    }
                    return true;
                }
                "enter" if plain => {
                    if let Some(row) = self.rows(cx).into_iter().nth(self.highlight) {
                        self.choose(row.pick, window, cx);
                    } else if picker == Picker::Tags {
                        self.close_picker(window, cx);
                    }
                    return true;
                }
                k if plain && picker == Picker::Priority => {
                    if let Some(priority) = priority_for_key(k) {
                        self.choose(Pick::Priority(priority), window, cx);
                        return true;
                    }
                }
                _ => {}
            }
        }
        let command =
            m.platform && !m.control || (!cfg!(target_os = "macos") && m.control && !m.platform);
        if command && m.shift && !m.alt {
            if let Some(picker) = Picker::ALL.into_iter().find(|p| p.key() == key.key) {
                self.open_picker(picker, window, cx);
                return true;
            }
        }
        if command && !m.shift && !m.alt && key.key == "enter" {
            self.save(window, cx);
            return true;
        }
        false
    }

    fn open_picker(&mut self, picker: Picker, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        self.picker = Some(picker);
        self.highlight = 0;
        self.closed_outside = None;
        if picker == Picker::Due {
            let due = self.due;
            self.due_month
                .update(cx, |m, cx| m.set_date(Date::Single(due), window, cx));
        }
        self.search.update(cx, |s, cx| {
            s.set_value("", window, cx);
            s.set_placeholder(picker.placeholder(), window, cx);
            s.focus(window, cx);
        });
        crate::web_panels::keyboard_to_app(window);
        cx.notify();
    }

    fn close_picker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.picker = None;
        if self.modal {
            self.body.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        } else {
            self.input.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        }
        cx.notify();
    }

    fn toggle_picker(&mut self, picker: Picker, window: &mut Window, cx: &mut Context<Self>) {
        let just_closed = self
            .closed_outside
            .take()
            .is_some_and(|(p, at)| p == picker && at.elapsed() < Duration::from_millis(400));
        if self.picker == Some(picker) {
            self.close_picker(window, cx);
        } else if !just_closed {
            self.open_picker(picker, window, cx);
        }
    }

    /// The open menu's lines for what's typed in its search field.
    fn rows(&self, cx: &App) -> Vec<Row> {
        let Some(picker) = self.picker else {
            return Vec::new();
        };
        let query = self.search.read(cx).value().trim().to_owned();
        let mut rows = Vec::new();
        // First, the way back to automatic (ticked while it's on it).
        if query.is_empty() || !rank_choices(&query, &["Automatic"]).is_empty() {
            rows.push(Row {
                pick: Pick::Auto(picker),
                label: "Automatic".to_owned(),
                bold: None,
                hint: Some("✦ From your words".to_owned()),
                checked: self.is_auto(picker),
            });
        }
        rows.extend(self.field_rows(picker, &query, cx));
        rows
    }

    /// Whether the small model fills this field (Mike hasn't set it).
    fn is_auto(&self, picker: Picker) -> bool {
        if picker == Picker::Project {
            !self.projects_touched
        } else {
            !self.touched.contains(&picker)
        }
    }

    /// The open menu's lines for the field itself.
    fn field_rows(&self, picker: Picker, query: &str, cx: &App) -> Vec<Row> {
        let query = query.to_owned();
        let ranked = |labels: &[String]| {
            let titles: Vec<&str> = labels.iter().map(String::as_str).collect();
            rank_choices(&query, &titles)
        };
        let mine = !self.is_auto(picker);
        match picker {
            Picker::List => {
                let mut labels: Vec<String> = vec!["Backlog".to_owned()];
                if self
                    .app
                    .upgrade()
                    .is_some_and(|a| a.read(cx).task_workspace_on())
                {
                    labels.push("Up next".to_owned());
                }
                labels.extend(
                    crate::task_row_menu::LIST_PRESETS
                        .iter()
                        .filter(|l| **l != "Backlog")
                        .map(|l| (*l).to_owned()),
                );
                ranked(&labels)
                    .into_iter()
                    .map(|(i, bold)| Row {
                        pick: Pick::List(labels[i].clone()),
                        label: labels[i].clone(),
                        bold,
                        hint: None,
                        checked: mine && self.list.as_deref() == Some(labels[i].as_str()),
                    })
                    .collect()
            }
            Picker::Priority => {
                let labels: Vec<String> = PRIORITY_ROWS
                    .iter()
                    .map(|(p, _)| p.map_or("No priority", |p| p.label()).to_owned())
                    .collect();
                ranked(&labels)
                    .into_iter()
                    .map(|(i, bold)| Row {
                        pick: Pick::Priority(PRIORITY_ROWS[i].0),
                        label: labels[i].clone(),
                        bold,
                        hint: Some(PRIORITY_ROWS[i].1.to_owned()),
                        checked: mine && self.priority == PRIORITY_ROWS[i].0,
                    })
                    .collect()
            }
            Picker::Project => {
                let Some(app) = self.app.upgrade() else {
                    return Vec::new();
                };
                let app = app.read(cx);
                // The picked (or suggested) ones first, then the rest in the
                // sidebar's order.
                let mut ids: Vec<String> = self.projects.clone();
                ids.extend(
                    app.projects
                        .list
                        .iter()
                        .filter(|p| !p.archived && !self.projects.contains(&p.id))
                        .map(|p| p.id.clone()),
                );
                let labels: Vec<String> = ids
                    .iter()
                    .map(|id| {
                        app.project(id)
                            .map_or_else(|| id.clone(), |p| p.title.clone())
                    })
                    .collect();
                let mut rows: Vec<Row> = Vec::new();
                if query.is_empty() {
                    rows.push(Row {
                        pick: Pick::Project(None),
                        label: "No project".to_owned(),
                        bold: None,
                        hint: None,
                        checked: mine && self.projects.is_empty(),
                    });
                }
                rows.extend(ranked(&labels).into_iter().map(|(i, bold)| {
                    Row {
                        pick: Pick::Project(Some(ids[i].clone())),
                        label: labels[i].clone(),
                        bold,
                        hint: (self.suggestion.is_some() && self.projects.contains(&ids[i]))
                            .then(|| "✦ Guessed".to_owned()),
                        checked: self.suggestion.is_none() && self.projects.contains(&ids[i]),
                    }
                }));
                rows
            }
            Picker::Tags => {
                let known = self.known_tags(cx);
                let mut rows = Vec::new();
                if !query.is_empty() && !known.iter().any(|t| t.eq_ignore_ascii_case(&query)) {
                    rows.push(Row {
                        pick: Pick::NewTag(query.clone()),
                        label: format!("Add tag “{query}”"),
                        bold: None,
                        hint: None,
                        checked: false,
                    });
                }
                rows.extend(ranked(&known).into_iter().map(|(i, bold)| Row {
                    pick: Pick::Tag(known[i].clone()),
                    label: known[i].clone(),
                    bold,
                    hint: None,
                    checked: self.tags.contains(&known[i]),
                }));
                rows
            }
            Picker::Due => {
                let now = today();
                let mut picks: Vec<Option<DuePreset>> = vec![None];
                picks.extend(DuePreset::ALL.map(Some));
                let labels: Vec<String> = picks
                    .iter()
                    .map(|p| p.map_or("No due date", DuePreset::label).to_owned())
                    .collect();
                ranked(&labels)
                    .into_iter()
                    .map(|(i, bold)| Row {
                        pick: Pick::Due(picks[i]),
                        label: labels[i].clone(),
                        bold,
                        hint: picks[i].map(|p| p.date(now).format("%a %-d %b").to_string()),
                        checked: mine
                            && match picks[i] {
                                Some(p) => self.due == Some(p.date(now)),
                                None => self.due.is_none(),
                            },
                    })
                    .collect()
            }
            Picker::Kind => {
                let mut picks: Vec<Option<WorkKind>> = vec![None];
                picks.extend(WorkKind::ALL.map(Some));
                let labels: Vec<String> = picks
                    .iter()
                    .map(|k| k.map_or("No kind", WorkKind::label).to_owned())
                    .collect();
                ranked(&labels)
                    .into_iter()
                    .map(|(i, bold)| Row {
                        pick: Pick::Kind(picks[i]),
                        label: labels[i].clone(),
                        bold,
                        hint: None,
                        checked: mine && self.kind == picks[i],
                    })
                    .collect()
            }
        }
    }

    /// Every tag on a task, the box's own picks first, each once.
    fn known_tags(&self, cx: &App) -> Vec<String> {
        let mut tags = self.tags.clone();
        if let Some(app) = self.app.upgrade() {
            for task in app.read(cx).tasks.by_project.values().flatten() {
                for tag in &task.tags {
                    if !tags.iter().any(|t| t.eq_ignore_ascii_case(tag)) {
                        tags.push(tag.clone());
                    }
                }
            }
        }
        tags
    }

    fn choose(&mut self, pick: Pick, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving {
            return;
        }
        match pick {
            Pick::Auto(picker) => {
                match picker {
                    Picker::List => self.list = None,
                    Picker::Priority => self.priority = None,
                    Picker::Project => {
                        self.projects.clear();
                        self.suggestion = None;
                        self.projects_touched = false;
                    }
                    Picker::Tags => self.tags.clear(),
                    Picker::Due => self.due = None,
                    Picker::Kind => self.kind = None,
                }
                self.touched.remove(&picker);
                self.close_picker(window, cx);
                // The word guess comes back for the project.
                self.title_changed(cx);
                return;
            }
            Pick::List(list) => {
                self.list = Some(list);
                self.touched.insert(Picker::List);
            }
            Pick::Priority(p) => {
                self.priority = p;
                self.touched.insert(Picker::Priority);
            }
            Pick::Project(None) => {
                self.projects.clear();
                self.suggestion = None;
                self.projects_touched = true;
            }
            Pick::Project(Some(id)) => {
                // A pick replaces a suggestion; after that, picks add up.
                if self.suggestion.take().is_some() {
                    self.projects = vec![id];
                } else if self.projects.contains(&id) {
                    self.projects.retain(|p| p != &id);
                } else {
                    self.projects.push(id);
                }
                self.projects_touched = true;
            }
            Pick::Tag(tag) | Pick::NewTag(tag) => {
                if self.tags.contains(&tag) {
                    self.tags.retain(|t| t != &tag);
                } else {
                    self.tags.push(tag);
                }
                self.touched.insert(Picker::Tags);
                // Tags stay open for the next one.
                self.highlight = 0;
                self.search.update(cx, |s, cx| s.set_value("", window, cx));
                cx.notify();
                return;
            }
            Pick::Due(preset) => {
                self.due = preset.map(|p| p.date(today()));
                self.touched.insert(Picker::Due);
            }
            Pick::Kind(kind) => {
                self.kind = kind;
                self.touched.insert(Picker::Kind);
            }
        }
        self.close_picker(window, cx);
    }

    fn clear_suggestion(&mut self, cx: &mut Context<Self>) {
        self.projects.clear();
        self.suggestion = None;
        self.projects_touched = true;
        cx.notify();
    }

    /// What's typed in the box this form shows.
    fn typed(&self, cx: &App) -> String {
        if self.modal {
            self.body.read(cx).value().to_string()
        } else {
            self.input.read(cx).value().to_string()
        }
    }

    /// Sets what the dialog starts with: the text, all of it, and the
    /// projects it suggests.
    pub(crate) fn prefill(
        &mut self,
        text: &str,
        projects: Vec<String>,
        suggestion: Option<&'static str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !projects.is_empty() {
            self.projects = projects;
            self.suggestion = Some(match suggestion {
                Some("filter") => Suggestion::Filter,
                _ => Suggestion::Thread,
            });
        }
        if !text.is_empty() {
            self.body
                .update(cx, |b, cx| b.set_value(text.to_owned(), window, cx));
        }
        // The app is mid-update while it opens the box, so the guess, which
        // reads its projects and tasks, waits until that's done.
        cx.spawn(async move |this, cx| {
            this.update(cx, |this, cx| this.title_changed(cx)).ok();
        })
        .detach();
    }

    /// Guesses a project from the typed words while Mike hasn't picked one
    /// and the box had none from where it was opened.
    fn title_changed(&mut self, cx: &mut Context<Self>) {
        if !self.modal {
            // The page's box swaps its end between the shortcut and Save.
            cx.notify();
            return;
        }
        if self.projects_touched
            || matches!(
                self.suggestion,
                Some(Suggestion::Thread | Suggestion::Filter)
            )
        {
            return;
        }
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let title = self.typed(cx);
        let guess = {
            let app = app.read(cx);
            let live: Vec<_> = app.projects.list.iter().filter(|p| !p.archived).collect();
            let words: Vec<ProjectWords<'_>> = live
                .iter()
                .map(|p| ProjectWords {
                    id: &p.id,
                    title: &p.title,
                    tasks: app
                        .tasks_for(&p.id)
                        .iter()
                        .rev()
                        .take(80)
                        .flat_map(|t| {
                            std::iter::once(t.title.as_str())
                                .chain(t.tags.iter().map(String::as_str))
                        })
                        .collect(),
                })
                .collect();
            guess_project(&title, &words)
        };
        match guess {
            Some((id, _)) => {
                self.projects = vec![id];
                self.suggestion = Some(Suggestion::Words);
            }
            None if self.suggestion.is_some() => {
                self.projects.clear();
                self.suggestion = None;
            }
            None => return,
        }
        cx.notify();
    }

    pub(crate) fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let typed = self.typed(cx);
        if self.saving || typed.trim().is_empty() {
            return;
        }
        let Some(app) = self.app.upgrade() else {
            return;
        };
        if !app.read(cx).task_workspace_on() {
            return;
        }
        let mut projects = self.projects.clone();
        let mut tags = self.tags.clone();
        // What the small model fills in: every field Mike hasn't set.
        let mut auto: Vec<Picker> = Picker::ALL
            .into_iter()
            .filter(|p| self.is_auto(*p))
            .collect();
        if !self.modal {
            match app.read(cx).task_lens() {
                crate::task_views::Lens::Project(id) => {
                    projects.push(id);
                    auto.retain(|p| *p != Picker::Project);
                }
                // A tag's view gives the task its tag, as the Tags rows did.
                crate::task_views::Lens::View(view) => {
                    let field = threadbear_core::task_views::Field::Tag;
                    if let Some(tag) = view.filter.find_only_value(field) {
                        tags.push(tag.to_owned());
                        auto.retain(|p| *p != Picker::Tags);
                    }
                }
                _ => {}
            }
        }
        let tags = parse_tags(&tags.join(","));
        // Long text saves straight away with a rough title; the runner
        // writes a better one in the background.
        let task = captured_task_with_details(&typed, self.details.as_deref());
        let list = self.list.clone().unwrap_or_else(|| "Backlog".to_owned());
        let saved_to = if self.is_auto(Picker::List) {
            "Saved".to_owned()
        } else {
            format!("Saved to {list}")
        };
        let mut params = json!({"title":task.title,"list":list,"projectIds":projects,"tags":tags});
        if let Some(details) = task.details {
            params["details"] = json!(details);
        }
        // An older runner, which ignores autoFields, still gives long text a title.
        if task.auto_title {
            params["autoTitle"] = json!(true);
        }
        let mut fields: Vec<&str> = auto.iter().map(|p| p.auto_field()).collect();
        if task.auto_title {
            fields.insert(0, "title");
        }
        if !fields.is_empty() {
            params["autoFields"] = json!(fields);
        }
        if let Some(p) = self.priority {
            params["priority"] = json!(p.wire());
        }
        if let Some(k) = self.kind {
            params["kind"] = json!(k.wire());
        }
        if let Some(due) = self.due {
            params["due"] = json!(due.format("%Y-%m-%d").to_string());
        }
        if let Some(thread) = &self.thread_id {
            params["threadId"] = json!(thread);
        }
        let going = crate::call_action(app.read(cx).client.clone(), "tasks.create", params);
        self.saving = true;
        self.picker = None;
        self.error = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = going.await;
            this.update_in(cx, |this, window, cx| {
                this.saving = false;
                match result {
                    Ok(value) => {
                        this.input.update(cx, |s, cx| s.set_value("", window, cx));
                        this.body.update(cx, |s, cx| s.set_value("", window, cx));
                        app.update(cx, |app, cx| {
                            if let Ok(task) =
                                serde_json::from_value::<ProjectTask>(value["task"].clone())
                            {
                                app.replace_task_if_newer(task.clone());
                                if !this.modal {
                                    app.tasks.page.collapsed.remove("status:Backlog");
                                    if !app.task_lens_matches(&task) {
                                        app.tasks.page.filter = Filter::All;
                                        // Another list showing is a step:
                                        // Back goes to the one it was on.
                                        app.note_navigation();
                                    }
                                    app.open_workspace_task(&task.id, window, cx);
                                }
                            }
                            app.flash_done(&saved_to, cx);
                            cx.notify();
                        });
                        // A second dialog can open above this one during the save.
                        if this
                            .dialog_focus
                            .as_ref()
                            .is_some_and(|focus| focus.contains_focused(window, cx))
                        {
                            window.close_dialog(cx);
                        } else if this.modal {
                            // The covered form stays open as a fresh capture.
                            this.projects.clear();
                            this.suggestion = None;
                            this.projects_touched = false;
                            this.touched.clear();
                            this.list = None;
                            this.tags.clear();
                            this.priority = None;
                            this.due = None;
                            this.kind = None;
                            this.thread_id = None;
                            this.details = None;
                        }
                    }
                    Err(error) => this.error = Some(error.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

/// What a menu line does, as its tooltip.
fn row_tip(row: &Row) -> String {
    match &row.pick {
        Pick::Auto(_) => "Fill this in from what you wrote, after saving".to_owned(),
        Pick::List(list) => format!("Move to {list}"),
        Pick::Priority(Some(p)) => format!("Set priority to {}", p.label()),
        Pick::Priority(None) => "Remove the priority".to_owned(),
        Pick::Project(Some(_)) => format!("Toggle {}", row.label),
        Pick::Project(None) => "Remove all projects".to_owned(),
        Pick::Tag(tag) => format!("Toggle the {tag} tag"),
        Pick::NewTag(tag) => format!("Add the {tag} tag"),
        Pick::Due(Some(p)) => format!("Due {}", p.label().to_lowercase()),
        Pick::Due(None) => "Remove the due date".to_owned(),
        Pick::Kind(Some(k)) => format!("Mark as {}", k.label().to_lowercase()),
        Pick::Kind(None) => "Remove the kind".to_owned(),
    }
}

/// How a chip is drawn: with something Mike picked, with nothing he chose
/// to leave empty (dashed and quiet), on automatic with nothing yet (dashed
/// blue), or on automatic with the box's own guess (blue).
#[derive(Clone, Copy, PartialEq, Eq)]
enum ChipLook {
    Plain,
    Empty,
    Auto,
    Guessed,
}

impl ChipLook {
    fn empty_if(empty: bool) -> Self {
        if empty {
            Self::Empty
        } else {
            Self::Plain
        }
    }
}

/// Blue for what's on automatic.
fn auto_tint(alpha: f32) -> Hsla {
    hsla(213. / 360., 0.85, 0.68, alpha)
}

impl TaskCapture {
    /// A chip in the row: its icon, its words, and the box it sits in, drawn
    /// quiet (dashed) when it has nothing picked and violet when suggested.
    fn chip(
        &self,
        picker: Option<Picker>,
        id: &'static str,
        icon: AnyElement,
        label: String,
        look: ChipLook,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let open = picker.is_some() && self.picker == picker;
        let hover = style::hover_fill(cx);
        let mut el = h_flex()
            .id(id)
            .relative()
            .flex_none()
            .gap(px(6.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(6.))
            .border_1()
            .text_size(px(style::size::DETAIL))
            .child(icon)
            .child(div().max_w(px(200.)).truncate().child(label));
        el = if look == ChipLook::Guessed {
            el.bg(auto_tint(0.12))
                .border_color(auto_tint(0.5))
                .text_color(auto_tint(1.))
        } else if look == ChipLook::Auto {
            el.border_dashed()
                .bg(auto_tint(0.06))
                .border_color(auto_tint(0.45))
                .text_color(auto_tint(0.95))
        } else if look == ChipLook::Empty {
            el.border_dashed()
                .border_color(style::hairline(cx))
                .text_color(style::faint_text(cx))
        } else {
            el.bg(style::chip_fill(cx))
                .border_color(style::hairline(cx))
        };
        if open {
            el = el.border_color(style::control_accent(cx));
        }
        if let Some(picker) = picker {
            let bounds = self.chip_bounds.clone();
            el = el
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(
                    canvas(
                        move |b, _, _| {
                            bounds.borrow_mut().insert(picker, b);
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .top_0()
                    .left_0()
                    .size_full(),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.toggle_picker(picker, window, cx)
                }))
                // Its key under it while ⌘ is held (key_hints.rs).
                .when_some(
                    self.dialog_priority.filter(|_| self.picker.is_none()),
                    |el, priority| {
                        el.children(crate::key_hints::hint(
                            Some(picker.shortcut().to_owned()),
                            crate::key_hints::Placement::BelowInDialog(priority),
                        ))
                    },
                );
        }
        el
    }

    fn render_chips(&self, cx: &mut Context<Self>) -> Div {
        let faint = style::faint_text(cx);
        let app = self.app.upgrade();
        // A 16-point badge clears the next row's text (4 points of inset)
        // when a long project or tag wraps the chips. Holding ⌘ moves nothing.
        let mut row = h_flex().w_full().flex_wrap().gap_x(px(6.)).gap_y(px(12.));
        // A chip on automatic with nothing in it yet: its name and "auto".
        let auto_label = |p: Picker| format!("{} · auto", p.name());
        let look = |p: Picker, empty: bool| {
            if self.is_auto(p) {
                ChipLook::Auto
            } else {
                ChipLook::empty_if(empty)
            }
        };

        let label = if self.is_auto(Picker::List) {
            auto_label(Picker::List)
        } else {
            self.list.clone().unwrap_or_else(|| "Backlog".to_owned())
        };
        row = row.child(tipped(
            self.chip(
                Some(Picker::List),
                "task-capture-list",
                status_icon(Status::Todo, cx),
                label,
                look(Picker::List, false),
                cx,
            ),
            "Choose a list",
        ));
        let (icon, label) = match self.priority {
            Some(p) => (
                crate::icons::symbol(p.symbol())
                    .with_size(px(12.))
                    .text_color(priority_color(p, cx)),
                p.label().to_owned(),
            ),
            None => (
                crate::icons::symbol("ellipsis")
                    .with_size(px(12.))
                    .text_color(faint),
                if self.is_auto(Picker::Priority) {
                    auto_label(Picker::Priority)
                } else {
                    "No priority".to_owned()
                },
            ),
        };
        row = row.child(tipped(
            self.chip(
                Some(Picker::Priority),
                "task-capture-priority",
                icon.into_any_element(),
                label,
                look(Picker::Priority, self.priority.is_none()),
                cx,
            ),
            "Set priority",
        ));
        let first = self.projects.first().cloned();
        let guessed = self.suggestion.is_some() && first.is_some();
        let (icon, label) = match (&first, app.as_ref()) {
            (Some(id), Some(app)) => {
                let app = app.read(cx);
                let project = app.project(id);
                let title = project.map_or_else(|| id.clone(), |p| p.title.clone());
                let more = self.projects.len().saturating_sub(1);
                let title = if more > 0 {
                    format!("{title} +{more}")
                } else {
                    title
                };
                (
                    crate::projects::project_icon(project, &title, 14., cx),
                    if guessed {
                        format!("{title} · auto")
                    } else {
                        title
                    },
                )
            }
            _ => (
                crate::icons::symbol("folder")
                    .with_size(px(12.))
                    .text_color(faint)
                    .into_any_element(),
                if self.is_auto(Picker::Project) {
                    auto_label(Picker::Project)
                } else {
                    "No project".to_owned()
                },
            ),
        };
        let mut project = self.chip(
            Some(Picker::Project),
            "task-capture-project",
            icon,
            label,
            if guessed {
                ChipLook::Guessed
            } else {
                look(Picker::Project, first.is_none())
            },
            cx,
        );
        if guessed {
            project = project.child(
                tipped(
                    div()
                        .id("task-capture-clear-project")
                        .flex_none()
                        .rounded(px(4.))
                        .px(px(2.))
                        .cursor_pointer()
                        .child(crate::icons::symbol("xmark").with_size(px(10.))),
                    "Clear the suggested project",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    cx.stop_propagation();
                    this.clear_suggestion(cx);
                })),
            );
        }
        row = row.child(tipped(project, "Choose projects for this task"));
        let tags = if !self.tags.is_empty() {
            self.tags.join(", ")
        } else if self.is_auto(Picker::Tags) {
            auto_label(Picker::Tags)
        } else {
            "No tags".to_owned()
        };
        row = row.child(tipped(
            self.chip(
                Some(Picker::Tags),
                "task-capture-tags",
                crate::icons::symbol("number")
                    .with_size(px(12.))
                    .text_color(faint)
                    .into_any_element(),
                tags,
                look(Picker::Tags, self.tags.is_empty()),
                cx,
            ),
            "Add tags",
        ));
        let due = match self.due {
            Some(d) => due_label(d, today()),
            None if self.is_auto(Picker::Due) => auto_label(Picker::Due),
            None => "No due date".to_owned(),
        };
        row = row.child(tipped(
            self.chip(
                Some(Picker::Due),
                "task-capture-due",
                crate::icons::symbol("calendar")
                    .with_size(px(12.))
                    .text_color(faint)
                    .into_any_element(),
                due,
                look(Picker::Due, self.due.is_none()),
                cx,
            ),
            "Set a due date",
        ));
        let (icon, label) = match self.kind {
            Some(k) => (crate::icons::symbol(k.symbol()), k.label().to_owned()),
            None if self.is_auto(Picker::Kind) => {
                (crate::icons::symbol("tag"), auto_label(Picker::Kind))
            }
            None => (crate::icons::symbol("tag"), "No kind".to_owned()),
        };
        row.child(tipped(
            self.chip(
                Some(Picker::Kind),
                "task-capture-kind",
                icon.with_size(px(12.)).text_color(faint).into_any_element(),
                label,
                look(Picker::Kind, self.kind.is_none()),
                cx,
            ),
            "Mark as a feature, bug or chore",
        ))
    }

    fn render_picker(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picker = self.picker?;
        let at = *self.chip_bounds.borrow().get(&picker)?;
        let look = mac_look::colors(cx);
        let rows = self.rows(cx);
        let highlight = self.highlight.min(rows.len().saturating_sub(1));
        let mut list = v_flex()
            .id("task-capture-menu-rows")
            .max_h(px(260.))
            .overflow_y_scroll();
        if rows.is_empty() {
            list = list.child(
                div()
                    .px(px(12.))
                    .py(px(6.))
                    .text_size(mac_look::TEXT_SIZE)
                    .text_color(look.icon)
                    .child(if picker == Picker::Tags {
                        "Type a tag and press Return"
                    } else {
                        "Nothing matches"
                    }),
            );
        }
        for (i, row) in rows.into_iter().enumerate() {
            let icon: Option<AnyElement> = match &row.pick {
                Pick::Priority(Some(p)) => Some(
                    crate::icons::symbol(p.symbol())
                        .with_size(px(12.))
                        .text_color(priority_color(*p, cx))
                        .into_any_element(),
                ),
                Pick::Project(Some(id)) => self.app.upgrade().map(|app| {
                    let app = app.read(cx);
                    crate::projects::project_icon(app.project(id), &row.label, 14., cx)
                }),
                Pick::Kind(Some(k)) => Some(
                    crate::icons::symbol(k.symbol())
                        .with_size(px(12.))
                        .into_any_element(),
                ),
                Pick::Tag(_) | Pick::NewTag(_) => Some(
                    crate::icons::symbol("number")
                        .with_size(px(12.))
                        .into_any_element(),
                ),
                Pick::Due(Some(_)) => Some(
                    crate::icons::symbol("calendar")
                        .with_size(px(12.))
                        .into_any_element(),
                ),
                _ => None,
            };
            let label: AnyElement = match row.bold {
                Some((from, to)) => StyledText::new(row.label.clone())
                    .with_highlights([(
                        from..to,
                        HighlightStyle {
                            font_weight: Some(FontWeight::BOLD),
                            ..Default::default()
                        },
                    )])
                    .into_any_element(),
                None => row.label.clone().into_any_element(),
            };
            let pick = row.pick.clone();
            let tip = row_tip(&row);
            list = list.child(tipped_as(
                h_flex()
                    .id(SharedString::from(format!("task-capture-pick-{i}")))
                    .role(Role::MenuItem)
                    .min_h(mac_look::ROW_HEIGHT)
                    .px(px(10.))
                    .gap(px(8.))
                    .rounded(mac_look::ROW_RADIUS)
                    .text_size(mac_look::TEXT_SIZE)
                    .cursor_pointer()
                    .when(i == highlight, |s| {
                        s.bg(look.highlight).text_color(look.highlight_label)
                    })
                    .on_mouse_move(cx.listener(move |this, _: &MouseMoveEvent, _, cx| {
                        if this.highlight != i {
                            this.highlight = i;
                            cx.notify();
                        }
                    }))
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.choose(pick.clone(), window, cx)
                    }))
                    .child(
                        div()
                            .flex_none()
                            .w(px(16.))
                            .flex()
                            .justify_center()
                            .children(icon),
                    )
                    .child(div().flex_1().min_w_0().truncate().child(label))
                    .children(row.hint.map(|hint| {
                        div()
                            .flex_none()
                            .text_size(px(11.))
                            .text_color(if hint.starts_with('✦') {
                                auto_tint(1.)
                            } else {
                                look.icon
                            })
                            .child(hint)
                    }))
                    .when(row.checked, |s| s.child(style::menu::tick(cx))),
                tip,
                Role::MenuItem,
            ));
        }
        let width = match picker {
            Picker::Project => 300.,
            Picker::Due => 510.,
            _ => 250.,
        };
        let panel = v_flex()
            .id("task-capture-menu")
            .occlude()
            .w(px(width))
            .p(mac_look::PADDING)
            .rounded(mac_look::RADIUS)
            .bg(look.background)
            .text_color(look.label)
            .border_1()
            .border_color(look.edge)
            .shadow(mac_look::shadow(cx))
            .on_mouse_down_out(cx.listener(move |this, _: &MouseDownEvent, window, cx| {
                if this.picker == Some(picker) && this.has_keyboard(window, cx) {
                    this.close_picker(window, cx);
                    this.closed_outside = Some((picker, Instant::now()));
                }
            }))
            .child(
                div()
                    .pb(px(4.))
                    .mb(px(4.))
                    .border_b_1()
                    .border_color(look.separator)
                    .child(Input::new(&self.search).small().appearance(false)),
            )
            .child(if picker == Picker::Due {
                h_flex()
                    .items_start()
                    .gap(px(8.))
                    .child(list.flex_1().min_w_0())
                    .child(
                        div()
                            .flex_none()
                            .w(px(240.))
                            .pl(px(8.))
                            .border_l_1()
                            .border_color(look.separator)
                            .child(crate::due_calendar::month(&self.due_month)),
                    )
                    .into_any_element()
            } else {
                list.into_any_element()
            });
        let _ = window;
        Some(
            deferred(
                anchored()
                    .position(point(at.origin.x, at.origin.y + at.size.height + px(4.)))
                    .snap_to_window_with_margin(px(8.))
                    .child(panel),
            )
            // Nested draws at the same priority paint after their dialog.
            .with_priority(self.dialog_priority.unwrap_or(100))
            .into_any_element(),
        )
    }
}

impl Render for TaskCapture {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let hover = style::hover_fill(cx);
        let title = |end: AnyElement| {
            tipped_as(
                div().id("task-capture-title").min_w_0().flex_1(),
                "Type a task and press Return to save to Backlog",
                Role::GenericContainer,
            )
            .child(Input::new(&self.input).disabled(self.saving).suffix(end))
        };
        // `inline`: inside the page's one-line box, so it fits the box's height.
        // The usual blue button, so it never reads as switched off.
        let (primary, primary_hover, primary_text) = (
            cx.theme().primary,
            cx.theme().primary_hover,
            cx.theme().primary_foreground,
        );
        let save = |label: &'static str, inline: bool, cx: &mut Context<Self>| {
            tipped(
                div()
                    .id("task-capture-save")
                    .flex_none()
                    .rounded(px(if inline { 5. } else { 6. }))
                    .px(px(if inline { 8. } else { 12. }))
                    .py(px(if inline { 1. } else { 6. }))
                    .cursor_pointer()
                    .bg(primary)
                    .text_color(primary_text)
                    .hover(move |s| s.bg(primary_hover))
                    .text_size(px(style::size::LABEL))
                    .child(label),
                "Save without starting a thread",
            )
            .on_click(cx.listener(|this, _: &ClickEvent, window, cx| this.save(window, cx)))
        };
        if !self.modal {
            // The page's box saves on Return, so until something is typed its
            // end offers the full form.
            let typed = !self.input.read(cx).value().trim().is_empty();
            let end = if !typed && !self.saving {
                let key = self.app.upgrade().and_then(|app| {
                    app.read(cx)
                        .shortcut_display(threadbear_core::shortcuts::ShortcutCommand::NewTask)
                });
                tipped(
                    div()
                        .id("new-workspace-task")
                        .flex_none()
                        .rounded(px(5.))
                        .px(px(6.))
                        .py(px(1.))
                        .bg(style::chip_fill(cx))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::DETAIL))
                        .text_color(style::secondary_text(cx))
                        .child(key.unwrap_or_else(|| "+".to_owned())),
                    "New task from anywhere",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                    if let Some(app) = this.app.upgrade() {
                        app.update(cx, |app, cx| app.open_task_capture(window, cx));
                    }
                }))
                .into_any_element()
            } else {
                save(if self.saving { "Saving…" } else { "Save ↵" }, true, cx).into_any_element()
            };
            // Both sit inside the box, at its end.
            return v_flex()
                .w_full()
                .gap(px(10.))
                .child(h_flex().w_full().child(title(end)))
                .when_some(self.error.clone(), |el, error| {
                    el.child(div().text_color(cx.theme().danger).child(error))
                })
                .into_any_element();
        }
        v_flex()
            .w_full()
            .gap(px(10.))
            .capture_any_mouse_down(cx.listener(|this, ev: &MouseDownEvent, _, cx| {
                let _ = this.app.update(cx, |app, cx| app.hints_used(&ev.modifiers, cx));
            }))
            .on_scroll(cx.listener(|this, ev: &ScrollEvent, _, cx| {
                let _ = this.app.update(cx, |app, cx| app.hints_used(&ev.modifiers, cx));
            }))
            .child(
                div()
                    .text_size(px(style::size::DETAIL))
                    .text_color(style::secondary_text(cx))
                    .child("New task"),
            )
            .child(
                tipped_as(
                    div().id("task-capture-title").w_full(),
                    "Type or say the task. Return saves, Shift-Return adds a line. A long one gets a short title for you",
                    Role::GenericContainer,
                )
                .child(Textarea::new(&self.body).disabled(self.saving)),
            )
            .when_some(self.details.clone(), |el, details| {
                el.child(
                    tipped_as(
                        div()
                            .id("task-capture-details")
                            .w_full()
                            .text_size(px(style::size::SMALL))
                            .line_height(px(15.))
                            .text_color(style::secondary_label(cx))
                            .child(details),
                        "Saved as the task's details",
                        Role::GenericContainer,
                    ),
                )
            })
            .when_some(self.error.clone(), |el, error| {
                el.child(div().text_color(cx.theme().danger).child(error))
            })
            .child(self.render_chips(cx))
            .child(
                h_flex()
                    .id("task-save-row")
                    .test_support()
                    .w_full()
                    .gap(px(8.))
                    .pt(px(SAVE_PADDING))
                    .border_t_1()
                    .border_color(style::hairline(cx))
                    .text_size(px(style::size::DETAIL))
                    .text_color(style::faint_text(cx))
                    .child(div().flex_1())
                    .child(save(
                        if self.saving {
                            "Saving…"
                        } else {
                            "Save task ↵"
                        },
                        false,
                        cx,
                    )),
            )
            .children(self.render_picker(window, cx))
            .into_any_element()
    }
}

impl Threadbear {
    /// Save as task on a done card follow-up: its words in the box, the
    /// agent's reason for it (`why`) as the task's details.
    pub(crate) fn capture_follow_up(
        &mut self,
        thread_id: &str,
        text: &str,
        why: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.threads.get(thread_id).filter(|t| !t.is_remote()) else {
            return;
        };
        let projects: Vec<String> = thread
            .projects
            .iter()
            .flatten()
            .map(|p| p.id.clone())
            .collect();
        let projects = suggested_projects(&projects, None, |id| self.live_project(id), 12);
        // Its words as the card shows them, links as their words.
        let details = why
            .map(threadbear_core::chips::link_words)
            .map(|w| w.trim().to_owned())
            .filter(|w| !w.is_empty());
        if let Some(form) = self.show_task_capture_linked(text, projects, None, None, window, cx) {
            form.update(cx, |form, cx| {
                form.details = details;
                cx.notify();
            });
        }
    }

    /// The user's tasks an agent finished in this thread, lowest number
    /// first: the done card's Close rows, unticked while open and ticked
    /// once that tick has closed one.
    pub(crate) fn tasks_closing_with(&self, thread_id: &str) -> Vec<&ProjectTask> {
        let mut tasks: Vec<_> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .filter(|t| {
                t.closing
                    .as_ref()
                    .is_some_and(|c| c.thread_id == thread_id && !c.shelved)
            })
            .collect();
        tasks.sort_by_key(|t| t.number);
        tasks
    }

    /// The tick on a done card's Close row: on closes the task there and
    /// then, off opens it again. Shown at once, and put back if the runner
    /// refuses.
    pub(crate) fn set_task_closing(&mut self, task_id: &str, on: bool, cx: &mut Context<Self>) {
        // One tick at a time: a second click while the first is on its way
        // would be put back the wrong way round if both were refused.
        if self.tasks.closing_going.contains(task_id) {
            return;
        }
        let was = self
            .tasks
            .by_project
            .values_mut()
            .flatten()
            .find(|t| t.id == task_id)
            .and_then(|t| t.closing.as_mut())
            .map(|c| std::mem::replace(&mut c.on, on));
        if was != Some(!on) {
            return;
        }
        self.tasks.closing_going.insert(task_id.to_owned());
        let going = crate::call_action(
            self.client.clone(),
            "tasks.update",
            json!({"taskId": task_id, "closing": on}),
        );
        let id = task_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.closing_going.remove(&id);
                match result {
                    Ok(value) => {
                        if let Ok(task) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(task);
                        }
                    }
                    Err(error) => {
                        if let Some(c) = this
                            .tasks
                            .by_project
                            .values_mut()
                            .flatten()
                            .find(|t| t.id == id)
                            .and_then(|t| t.closing.as_mut())
                        {
                            c.on = !on;
                        }
                        this.show_error(error.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// ⌘N's task: the open thread's projects, else the Tasks filter's.
    pub(crate) fn open_task_capture(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let thread_projects: Vec<String> = self
            .command_thread(window, cx)
            .and_then(|id| self.threads.get(&id))
            .map(|t| t.projects.iter().flatten().map(|p| p.id.clone()).collect())
            .unwrap_or_default();
        let filtered = match &self.tasks.page.filter {
            Filter::Project(id) => Some(id.clone()),
            _ => None,
        };
        let projects = suggested_projects(
            &thread_projects,
            filtered.as_deref(),
            |id| self.live_project(id),
            12,
        );
        let why = (thread_projects.is_empty() && !projects.is_empty()).then_some("filter");
        self.show_task_capture("", projects, why, window, cx);
    }

    fn live_project(&self, id: &str) -> bool {
        self.project(id).is_some_and(|p| !p.archived)
    }

    fn show_task_capture(
        &mut self,
        text: &str,
        projects: Vec<String>,
        why: Option<&'static str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.show_task_capture_linked(text, projects, why, None, window, cx);
    }

    /// New task for a thread (its row's Track as Task…), linked to it on save.
    pub(crate) fn show_task_capture_for_thread(
        &mut self,
        text: &str,
        projects: Vec<String>,
        thread_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let projects = suggested_projects(&projects, None, |id| self.live_project(id), 12);
        self.show_task_capture_linked(text, projects, None, Some(thread_id), window, cx);
    }

    /// Opens the box; the form it opened, or None when it didn't.
    fn show_task_capture_linked(
        &mut self,
        text: &str,
        projects: Vec<String>,
        why: Option<&'static str>,
        thread_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Entity<TaskCapture>> {
        if !self.task_workspace_on() || window.has_active_dialog(cx) {
            return None;
        }
        let app = cx.weak_entity();
        let view = cx.new(|cx| {
            let mut form = TaskCapture::new(app, true, window, cx);
            form.prefill(text, projects, why, window, cx);
            form.thread_id = thread_id;
            form
        });
        let body = view.read(cx).body.clone();
        let opened = view.clone();
        window.open_dialog(cx, move |dialog, _, cx| {
            let submit = view.clone();
            let owner = view.read(cx).app.clone();
            dialog
                .w(px(600.))
                .pb(px(SAVE_PADDING))
                // Dialogs are siblings of the shell, outside its keyboard path.
                .on_modifiers_changed(move |event, window, cx| {
                    let _ = owner.update(cx, |app, cx| {
                        app.hints_modifiers_changed(&event.modifiers, window, cx);
                    });
                })
                .child(view.clone())
                // Inputs submit through PressEnter. Auto-closing on Confirm would
                // drop the form before it receives that event with Reduce Motion.
                .on_ok(move |_, window, cx| {
                    let form = submit.read(cx);
                    let body = form.body.read(cx).focus_handle(cx);
                    let search = form.search.read(cx).focus_handle(cx);
                    // Return over the box, its padding or the dialog itself
                    // saves once (save guards against a second PressEnter).
                    // In a menu it picks (the box's key handler takes it
                    // first). The separate Close button keeps its default
                    // action.
                    if body.within_focused(window, cx) {
                        submit.update(cx, |form, cx| form.save(window, cx));
                        return false;
                    }
                    !search.within_focused(window, cx)
                })
        });
        // open_dialog focuses the host synchronously, before we focus the input.
        opened.update(cx, |form, cx| {
            form.dialog_focus = window.focused(cx);
            form.dialog_priority = gpui_kit::component::dialog::Dialog::active_priority(window, cx);
        });
        window.defer(cx, move |window, cx| {
            body.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        });
        Some(opened)
    }
}
