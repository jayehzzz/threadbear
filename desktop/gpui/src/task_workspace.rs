//! The Tasks experiment. All views share the project drawer and its revisioned writes.
mod calendar;
mod list;

use crate::app::Threadbear;
use crate::highlights::{tipped, tipped_as};
use crate::project_tasks::{needs_you_badge, status_or_filling, TaskMenuAction};
use crate::section_drag::HeadingDrag;
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map};
use std::collections::BTreeSet;
use threadbear_core::inbox::parse_ms;
use threadbear_core::project_tasks::{ProjectTask, Standing};
use threadbear_core::task_calendar::TaskLayout;
use threadbear_core::task_view::{self, Counts, Line, Row, Section, Show, TaskGroup, TaskSort};
use threadbear_core::task_views::{BadgeColor, TaskView};

/// A switch in the Tasks page's filter menu.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Shown {
    Closed,
    SubtaskRows,
    AgentAdded,
}

const TASKS_MORE: &str = "Save work for later and see what your threads are doing about it. Saving a task never starts a thread.";

/// What the left bar has picked. Matching goes through `Threadbear::task_lens`
/// (task_views.rs), which knows the views.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum Filter {
    #[default]
    All,
    /// A saved view, by id. One since deleted shows All tasks.
    View(String),
    Project(String),
}

impl Filter {
    pub(crate) fn label(&self, app: &Threadbear) -> String {
        match self {
            Self::All => "All tasks",
            Self::View(id) => app.find_task_view(id).map_or("All tasks", |v| &v.name),
            Self::Project(id) => app.project(id).map_or(id.as_str(), |p| &p.title),
        }
        .to_owned()
    }
}

/// A row of the Tasks page's left bar: its icon, name and count, the count
/// a pill in its colour when the view holds a Tasks badge, as the rail
/// draws it. The caller adds its tip (`Show <name> in Tasks`) and what a
/// click does.
pub(crate) fn render_filter_row(
    id: &str,
    icon: AnyElement,
    label: &str,
    count: usize,
    badge: Option<BadgeColor>,
    active: bool,
    cx: &App,
) -> Stateful<Div> {
    let hover = style::hover_fill(cx);
    let count = match badge {
        Some(color) => div()
            .flex_none()
            .min_w(px(18.))
            .h(px(16.))
            .px(px(5.))
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .bg(style::badge_fill(color, cx))
            .text_size(px(style::size::DETAIL - 1.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(style::badge_ink(color))
            .child(count.to_string()),
        None => div()
            .text_size(px(style::size::DETAIL))
            .text_color(style::secondary_text(cx))
            .child(count.to_string()),
    };
    h_flex()
        .id(SharedString::from(id.to_owned()))
        .w_full()
        .gap(px(8.))
        .rounded(px(6.))
        .px(px(8.))
        .py(px(6.))
        .text_size(px(style::size::SIDEBAR_TITLE))
        .cursor_pointer()
        .when(active, |el| el.bg(style::sidebar_selected(cx)))
        .when(!active, |el| el.hover(move |s| s.bg(hover)))
        .child(icon)
        .child(div().flex_1().min_w_0().truncate().child(label.to_owned()))
        .child(count)
}

#[derive(Default)]
pub(crate) struct Workspace {
    pub(crate) filter: Filter,
    projects_folded: bool,
    /// Saying a view or renaming one (task_views.rs).
    pub(crate) edit: crate::task_views::ViewEdit,
    /// The last change to the views, to undo (task_views.rs).
    pub(crate) undo: Option<crate::task_views::ViewUndo>,
    /// Chips and a group on the open view's line not saved yet (task_views.rs).
    pub(crate) pending: crate::task_views::Pending,
    /// Change icon's card, open under a view's row (task_views/icon_picker.rs).
    pub(crate) icon_picker: Option<crate::task_views::icon_picker::IconPicker>,
    pub(crate) drawn_rows: crate::task_views::icon_picker::DrawnRows,
    /// What the last change in words couldn't use, and the pick it's shown on.
    pub(crate) view_note: Option<(Filter, String)>,
    pub(crate) next_parse: u64,
    pub(crate) next_view_seed: u64,
    /// The month the calendar shows, as its first day. None is this month.
    month: Option<threadbear_core::task_capture::NaiveDate>,
    /// The calendar's tasks with no due date, and those due before the
    /// month, opened over it.
    undated_open: bool,
    earlier_open: bool,
    quick: Option<Entity<crate::task_capture::TaskCapture>>,
    tags: Option<(String, Vec<String>, Entity<InputState>, Subscription)>,
    pub(crate) seen: BTreeSet<String>,
    pub(crate) dismissing: BTreeSet<String>,
    /// The headings folded away, by section key ("status:To do").
    pub(crate) collapsed: BTreeSet<String>,
    /// The tasks whose subtasks are unfolded, by id, and the quiet lines
    /// opened (`task_view::quiet_key`). Folded again when the app restarts.
    unfolded: BTreeSet<String>,
}

/// Where a row sits in the folds: how deep, whether its subtasks are
/// unfolded (`None` with none, or in columns), and whether it is one of the
/// quiet ones.
#[derive(Clone, Copy, Default)]
struct Fold {
    depth: usize,
    open: Option<bool>,
    quiet: bool,
    /// The list, where every row keeps a place for the fold arrow.
    list: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProjectSort {
    #[default]
    ProjectOrder,
    Updated,
    Open,
    Name,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ProjectFilter {
    #[default]
    All,
    HasTasks,
    Open,
    NeedsYou,
}

#[derive(Default)]
struct ProjectStats {
    total: usize,
    open: usize,
    needs_you: usize,
    latest: Option<i64>,
}

impl ProjectStats {
    fn matches(&self, filter: ProjectFilter) -> bool {
        match filter {
            ProjectFilter::All => true,
            ProjectFilter::HasTasks => self.total > 0,
            ProjectFilter::Open => self.open > 0,
            ProjectFilter::NeedsYou => self.needs_you > 0,
        }
    }

    /// The number beside a project row: the tasks the filter is about, as
    /// the list beside it counts them (open ones, until done ones show).
    fn count(&self, filter: ProjectFilter, closed: bool) -> usize {
        match filter {
            ProjectFilter::All | ProjectFilter::HasTasks if closed => self.total,
            ProjectFilter::All | ProjectFilter::HasTasks | ProjectFilter::Open => self.open,
            ProjectFilter::NeedsYou => self.needs_you,
        }
    }
}

/// The right-hand end of a task's row or card: its status when no heading
/// says it, Needs you, its counts and its time.
fn render_task_end(line: &Line, when: String, board: bool, cx: &App) -> Div {
    let (task, Standing { status, needs_you }) = (line.task, line.standing);
    let faint = |symbol: &'static str, text: String| {
        h_flex()
            .flex_none()
            .gap(px(4.))
            .text_color(style::secondary_text(cx))
            .text_size(px(style::size::SMALL))
            .child(crate::icons::symbol(symbol).with_size(px(11.)))
            .child(text)
    };
    let mut end = h_flex()
        .flex_none()
        .gap(px(10.))
        .justify_end()
        .when(!board, |end| {
            let extra = if line.subtasks.is_some() {
                list::SUBTASK_WIDTH
            } else {
                0.
            };
            end.min_w(px(56. + extra))
        });
    // The columns' headings already say the status.
    if let Some(word) = status.row_label().filter(|_| !board) {
        end = end.child(
            div()
                .flex_none()
                .text_size(px(style::size::SMALL))
                .text_color(style::secondary_text(cx))
                .child(word),
        );
    }
    if needs_you {
        end = end.child(needs_you_badge(&task.id, cx));
    }
    // An agent says it finished this task of the user's: the row says so
    // at its right-hand end, until they close it or set a state.
    if task.agent_finished() {
        end = end.child(crate::project_tasks::agent_finished_mark(task, cx));
    }
    if let Some((done, total)) = line.subtasks {
        end = end.child(faint("arrow.turn.down.right", format!("{done} of {total}")));
    }
    if !task.thread_ids.is_empty() {
        end = end.child(faint("bubble.left", task.thread_ids.len().to_string()));
    }
    end.child(
        div()
            .flex_none()
            .text_size(px(style::size::SMALL))
            .text_color(style::secondary_text(cx))
            .child(when),
    )
}

impl Threadbear {
    fn task_project_rows(&self) -> Vec<(String, usize)> {
        // Count every membership once, including secondary projects. Keep
        // the current selection accessible even if its last task was closed.
        let mut stats = std::collections::HashMap::new();
        for task in self.tasks.by_project.values().flatten() {
            let needs_you = self.task_standing(task).needs_you;
            let updated = task.updated_at.as_deref().and_then(parse_ms);
            for id in task.memberships() {
                let s = stats.entry(id).or_insert_with(ProjectStats::default);
                s.total += 1;
                s.open += usize::from(!task.state.closed());
                s.needs_you += usize::from(needs_you);
                s.latest = s.latest.max(updated);
            }
        }
        let filter = self.settings.saved.task_project_filter.unwrap_or_default();
        let sort = self.settings.saved.task_project_sort.unwrap_or_default();
        let closed = self.task_show_switches().closed;
        let empty = ProjectStats::default();
        let mut projects: Vec<_> = self
            .projects
            .list
            .iter()
            .filter(|p| !p.archived)
            .filter_map(|p| {
                let s = stats.get(&p.id).unwrap_or(&empty);
                let selected =
                    matches!(&self.tasks.page.filter, Filter::Project(id) if id == &p.id);
                (selected || s.matches(filter)).then(|| (p.id.clone(), p.title.to_lowercase(), s))
            })
            .collect();
        if sort != ProjectSort::ProjectOrder {
            projects.sort_by(|(_, a, x), (_, b, y)| {
                match sort {
                    ProjectSort::Open => y.open.cmp(&x.open),
                    ProjectSort::Updated => y.latest.cmp(&x.latest),
                    _ => std::cmp::Ordering::Equal,
                }
                .then_with(|| a.cmp(b))
            });
        }
        projects
            .into_iter()
            .map(|(id, _, s)| (id, s.count(filter, closed)))
            .collect()
    }

    fn task_project_sort_menu(&self) -> Vec<MenuRow> {
        let selected = self.settings.saved.task_project_sort.unwrap_or_default();
        let mut rows = vec![MenuRow::heading("Sort projects by")];
        for (sort, label, icon) in [
            (ProjectSort::ProjectOrder, "Project order", "folder"),
            (ProjectSort::Updated, "Recent task activity", "clock"),
            (ProjectSort::Open, "Most open tasks", "checklist"),
            (ProjectSort::Name, "Name", "textformat"),
        ] {
            rows.push(
                MenuRow::item(
                    label,
                    icon,
                    MenuAction::ProjectTask(TaskMenuAction::SortProjects(sort)),
                )
                .checked(sort == selected),
            );
        }
        rows
    }

    fn task_project_filter_menu(&self) -> Vec<MenuRow> {
        let selected = self.settings.saved.task_project_filter.unwrap_or_default();
        let mut rows = vec![MenuRow::heading("Show projects")];
        for (filter, label, icon) in [
            (ProjectFilter::All, "All projects", "folder"),
            (ProjectFilter::HasTasks, "With tasks", "checklist"),
            (ProjectFilter::Open, "With open tasks", "circle"),
            (
                ProjectFilter::NeedsYou,
                "With tasks needing you",
                "questionmark.circle",
            ),
        ] {
            rows.push(
                MenuRow::item(
                    label,
                    icon,
                    MenuAction::ProjectTask(TaskMenuAction::FilterProjects(filter)),
                )
                .checked(filter == selected),
            );
        }
        rows
    }

    /// The Projects heading, with its filter and sort buttons.
    fn task_project_heading(&mut self, count: usize, cx: &mut Context<Self>) -> AnyElement {
        let p = crate::sidebar::palette(cx);
        let actions = Some(self.task_project_actions(&p, cx));
        self.section_heading_inner(
            "task-projects",
            "Projects",
            "folder",
            count,
            self.tasks.page.projects_folded,
            true,
            actions,
            None::<HeadingDrag>,
            &p,
            |this, cx| {
                this.tasks.page.projects_folded = !this.tasks.page.projects_folded;
                cx.notify();
            },
            cx,
        )
    }

    fn task_project_actions(
        &mut self,
        p: &crate::sidebar::Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        h_flex()
            .flex_none()
            .items_start()
            .gap(px(6.))
            .child(self.render_inbox_menu_button(
                "task-project-filter",
                "line.3.horizontal.decrease",
                "Filter projects in Tasks".into(),
                self.settings.saved.task_project_filter.unwrap_or_default() != ProjectFilter::All,
                Default::default(),
                Self::task_project_filter_menu,
                p,
                cx,
            ))
            .child(self.render_inbox_menu_button(
                "task-project-sort",
                "arrow.up.arrow.down",
                "Sort projects in Tasks".into(),
                self.settings.saved.task_project_sort.unwrap_or_default()
                    != ProjectSort::ProjectOrder,
                Default::default(),
                Self::task_project_sort_menu,
                p,
                cx,
            ))
            .into_any_element()
    }
}

impl Threadbear {
    pub(crate) fn task_workspace_on(&self) -> bool {
        self.tasks.workspace
    }

    pub(crate) fn open_workspace_task(
        &mut self,
        id: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.task_workspace_on() {
            return;
        }
        if let Some(task) = self
            .tasks
            .by_project
            .values()
            .flatten()
            .find(|t| t.id == id)
        {
            let pid = task.project_id.clone();
            self.select_project_task(&pid, Some(id.to_owned()), cx);
        }
    }

    pub(crate) fn render_task_filters(&mut self, cx: &mut Context<Self>) -> AnyElement {
        self.settle_task_filter();
        let projects = self.task_project_rows();
        let (all_count, view_counts) = self.count_task_filters();
        let heading = self.task_project_heading(projects.len(), cx);
        let view_rows = self.render_task_view_rows(
            &|view| view_counts.get(&view.id).copied().unwrap_or_default(),
            cx,
        );
        let counted_row = |filter: Filter, icon: &'static str, total: usize| {
            let label = filter.label(self);
            let active = filter == self.tasks.page.filter;
            let icon = if let Filter::Project(id) = &filter {
                crate::projects::project_icon(self.project(id), &label, 14., cx)
            } else {
                crate::icons::symbol(icon)
                    .with_size(px(14.))
                    .text_color(if active {
                        style::link_text(cx)
                    } else {
                        style::secondary_text(cx)
                    })
                    .into_any_element()
            };
            let id = format!("task-filter-{filter:?}");
            tipped(
                render_filter_row(&id, icon, &label, total, None, active, cx),
                format!("Show {label} in Tasks"),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.tasks.page.filter = filter.clone();
                this.drop_pending();
                this.cancel_view_edit(cx);
                this.set_mode(crate::shell::SidebarMode::Tasks, cx);
            }))
            .into_any_element()
        };
        let mut rows = v_flex().w_full().p(px(10.)).gap(px(3.)).child(counted_row(
            Filter::All,
            "checklist",
            all_count,
        ));
        rows = rows.children(view_rows);
        let mut section = v_flex().w_full().gap(px(3.)).child(heading);
        if !self.tasks.page.projects_folded {
            for (id, total) in &projects {
                section = section.child(counted_row(Filter::Project(id.clone()), "folder", *total));
            }
        }
        rows = rows.child(section);
        v_flex()
            .size_full()
            .child(
                div()
                    .pt(px(14.))
                    .px(px(18.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child("Tasks"),
            )
            .child(
                div()
                    .id("task-filter-scroll")
                    .min_h_0()
                    .flex_1()
                    .overflow_y_scroll()
                    .child(rows),
            )
            .into_any_element()
    }

    /// The left bar's numbers: All tasks, and each view's, by id. Open
    /// tasks, unless done ones show (by the switch, or because the view asks
    /// for them).
    fn count_task_filters(&self) -> (usize, std::collections::HashMap<String, usize>) {
        use crate::task_views::Lens;
        let clock = threadbear_core::task_views::Clock::local(crate::now_ms());
        let switches = self.task_show_switches();
        let tasks: Vec<_> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .map(|t| (t, self.task_standing(t)))
            .collect();
        let count = |lens: &Lens| {
            let closed = lens.show(switches).closed;
            tasks
                .iter()
                .filter(|(task, standing)| lens.matches(task, *standing, &clock))
                .filter(|(task, _)| closed || !task.state.closed())
                .count()
        };
        let views = self
            .list_task_views()
            .iter()
            .map(|v| (v.id.clone(), count(&Lens::View(Box::new(v.clone())))))
            .collect();
        (count(&Lens::All), views)
    }

    pub(crate) fn task_projects_label(&self, task: &ProjectTask) -> String {
        if task.memberships().is_empty() {
            return "No project".into();
        }
        task.memberships()
            .iter()
            .map(|id| self.project(id).map_or(id.as_str(), |p| &p.title))
            .collect::<Vec<_>>()
            .join(" + ")
    }

    /// The filter menu's switches as they're set.
    fn task_show_switches(&self) -> Show {
        let saved = &self.settings.saved;
        Show {
            closed: saved.task_show_closed.unwrap_or(false),
            subtask_rows: saved.task_subtask_rows.unwrap_or(false),
            agent_added: !saved.task_hide_agent_added.unwrap_or(false),
        }
    }

    /// The switches as they apply to the list: a view never hides what it
    /// asks for.
    fn task_show(&self) -> Show {
        self.task_lens().show(self.task_show_switches())
    }

    /// The open view's own sort, else the app's.
    fn task_sort(&self) -> TaskSort {
        self.task_lens()
            .view()
            .and_then(|v| v.sort)
            .or(self.settings.saved.task_sort)
            .unwrap_or_default()
    }

    fn task_group(&self) -> TaskGroup {
        self.task_lens()
            .view()
            .and_then(|v| v.group)
            .or(self.settings.saved.task_group)
            .unwrap_or_default()
    }

    /// The open view's own layout, else the app's.
    fn task_layout(&self) -> TaskLayout {
        self.task_lens()
            .view()
            .and_then(TaskView::layout)
            .or(self.settings.saved.task_layout)
            .unwrap_or_default()
    }

    fn task_sort_menu(&self) -> Vec<MenuRow> {
        let selected = self.task_sort();
        std::iter::once(MenuRow::heading("Sort tasks by"))
            .chain(TaskSort::ALL.into_iter().map(|sort| {
                MenuRow::item(
                    sort.title(),
                    sort.symbol(),
                    MenuAction::ProjectTask(TaskMenuAction::SortTasks(sort)),
                )
                .checked(sort == selected)
            }))
            .collect()
    }

    fn task_group_menu(&self) -> Vec<MenuRow> {
        let selected = self.task_group();
        std::iter::once(MenuRow::heading("Group tasks by"))
            .chain(TaskGroup::ALL.into_iter().map(|group| {
                MenuRow::item(
                    group.title(),
                    group.symbol(),
                    MenuAction::ProjectTask(TaskMenuAction::GroupTasks(group)),
                )
                .checked(group == selected)
            }))
            .collect()
    }

    /// The Show menu: the switches as set, but one the open view asks for
    /// (done tasks, or ones agents added, in an or-group too) is ticked and
    /// can't be turned off here.
    fn task_shown_menu(&self) -> Vec<MenuRow> {
        let set = self.task_show_switches();
        let none = Show {
            closed: false,
            subtask_rows: false,
            agent_added: false,
        };
        let forced = self.task_lens().view().map(|v| v.show(none));
        let row =
            |title: &'static str, symbol: &'static str, shown: Shown, on: bool, asks: bool| {
                let row = MenuRow::item(
                    title,
                    symbol,
                    MenuAction::ProjectTask(TaskMenuAction::ToggleShown(shown)),
                )
                .checked(on || asks);
                if asks {
                    row.disabled().with_detail("This view asks for it")
                } else {
                    row
                }
            };
        let asks = |pick: fn(Show) -> bool| forced.is_some_and(pick);
        vec![
            MenuRow::heading("Show"),
            row(
                "Done and dropped",
                "checkmark.circle.fill",
                Shown::Closed,
                set.closed,
                asks(|s| s.closed),
            ),
            row(
                "Subtasks as their own rows",
                "arrow.turn.down.right",
                Shown::SubtaskRows,
                set.subtask_rows,
                false,
            ),
            row(
                "Tasks agents added",
                "sparkle",
                Shown::AgentAdded,
                set.agent_added,
                asks(|s| s.agent_added),
            ),
        ]
    }

    /// A named tool that opens a menu hung under it: a dim label and what
    /// it's set to ("Sort Due date"), or only its name (Show), in blue once
    /// it's off its default.
    fn render_task_menu_tool(
        &self,
        label: &'static str,
        value: Option<&'static str>,
        tip: &'static str,
        changed: bool,
        rows: fn(&Self) -> Vec<MenuRow>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let placed: std::rc::Rc<std::cell::Cell<Bounds<Pixels>>> = Default::default();
        let anchor = placed.clone();
        let hover = style::hover_fill(cx);
        let secondary = style::secondary_text(cx);
        let label_color = if changed && value.is_none() {
            style::link_text(cx)
        } else {
            secondary
        };
        tipped(
            h_flex()
                .id(SharedString::from(format!("task-{}", label.to_lowercase())))
                .relative()
                .flex_none()
                .items_center()
                .gap(px(5.))
                .h(px(26.))
                .px(px(9.))
                .rounded(px(6.))
                .text_size(px(style::size::DETAIL))
                .when(value.is_some(), |el| {
                    el.border_1()
                        .border_color(style::hairline(cx))
                        .bg(style::chip_fill(cx))
                })
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .child(div().text_color(label_color).child(label))
                .children(value.map(|v| {
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .when(changed, |el| el.text_color(style::link_text(cx)))
                        .child(v)
                }))
                .child(
                    crate::icons::symbol("chevron.down")
                        .with_size(px(9.))
                        .text_color(secondary),
                ),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            let button = anchor.get();
            let at = point(button.left(), button.bottom() + px(6.));
            this.open_menu(None, rows(this), at, false, window, cx);
        }))
        .child(
            canvas(move |bounds, _, _| placed.set(bounds), |_, _, _, _| {})
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
        )
        .into_any_element()
    }

    /// List | Columns | Calendar, the one in use lit.
    fn render_layout_switch(&self, cx: &mut Context<Self>) -> AnyElement {
        let current = self.task_layout();
        let hover = style::hover_fill(cx);
        let mut switch = h_flex()
            .flex_none()
            .items_center()
            .gap(px(2.))
            .p(px(2.))
            .rounded(px(7.))
            .border_1()
            .border_color(style::hairline(cx))
            .bg(style::chip_fill(cx));
        for layout in TaskLayout::ALL {
            let on = layout == current;
            let tip = match layout {
                TaskLayout::List => "Show as a list",
                TaskLayout::Columns => "Show in columns",
                TaskLayout::Calendar => "Show on a calendar",
            };
            switch = switch.child(
                tipped(
                    h_flex()
                        .id(SharedString::from(format!(
                            "task-layout-{}",
                            layout.title()
                        )))
                        .items_center()
                        .gap(px(5.))
                        .h(px(22.))
                        .px(px(8.))
                        .rounded(px(5.))
                        .text_size(px(style::size::DETAIL))
                        .when(on, |el| {
                            el.bg(style::sidebar_selected(cx))
                                .font_weight(FontWeight::MEDIUM)
                        })
                        .when(!on, |el| {
                            el.text_color(style::secondary_text(cx))
                                .cursor_pointer()
                                .hover(move |s| s.bg(hover))
                        })
                        .child(crate::icons::symbol(layout.symbol()).with_size(px(12.)))
                        .child(layout.title()),
                    tip,
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.choose_task_layout(layout, cx);
                })),
            );
        }
        switch.into_any_element()
    }

    /// Sort, Group (the list's own: columns go by status and the calendar
    /// by day), Show, and the layout switch. They wrap in a narrow pane.
    fn render_task_tools(&self, cx: &mut Context<Self>) -> AnyElement {
        let (show, sort, group) = (
            self.task_show_switches(),
            self.task_sort(),
            self.task_group(),
        );
        let grouping = (self.task_layout() == TaskLayout::List).then(|| {
            self.render_task_menu_tool(
                "Group",
                Some(match group {
                    TaskGroup::None => "None",
                    group => group.title(),
                }),
                "Group tasks",
                group != TaskGroup::default(),
                Self::task_group_menu,
                cx,
            )
        });
        h_flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.))
            .child(self.render_task_menu_tool(
                "Sort",
                Some(sort.title()),
                "Sort tasks",
                sort != TaskSort::default(),
                Self::task_sort_menu,
                cx,
            ))
            .children(grouping)
            .child(self.render_task_menu_tool(
                "Show",
                None,
                "Choose which tasks show",
                show != Show::default(),
                Self::task_shown_menu,
                cx,
            ))
            .child(self.render_layout_switch(cx))
            .into_any_element()
    }

    fn render_workspace_task(
        &self,
        line: &Line,
        section: &str,
        sort: TaskSort,
        fold: Fold,
        cx: &Context<Self>,
    ) -> AnyElement {
        let (task, status) = (line.task, line.standing.status);
        let board = self.task_layout() == TaskLayout::Columns;
        let selected = self
            .tasks
            .active_drawer
            .as_ref()
            .is_some_and(|(_, id)| id == &task.id);
        let hover = style::hover_fill(cx);
        let title = div()
            .text_size(px(style::size::WORK))
            .font_weight(FontWeight::MEDIUM)
            .when(task.state.closed(), |el| {
                el.text_color(style::secondary_text(cx))
            })
            .when(task.state.closed() && fold.depth > 0, |el| {
                el.line_through()
            })
            // A better title is on its way from the model.
            .when(task.filling("title"), |el| {
                el.text_color(style::faint_text(cx)).italic()
            })
            .child(task.title.clone());
        let content = if board {
            let mut secondary = vec![self.task_projects_label(task)];
            if !task.tags.is_empty() {
                secondary.push(task.tags.join(", "));
            }
            if let Some(parent) = task
                .parent_id
                .as_deref()
                .and_then(|id| self.task_for(&task.project_id, id))
            {
                secondary.push(format!("Subtask of {}", parent.title));
            } else if let Some(note) = task
                .details
                .as_deref()
                .and_then(|s| s.trim().lines().next())
            {
                secondary.push(note.chars().take(128).collect());
            }
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(title)
                .child(
                    div()
                        .truncate()
                        .text_size(px(style::size::DETAIL))
                        .text_color(style::secondary_text(cx))
                        .child(secondary.join(" · ")),
                )
                .into_any_element()
        } else {
            self.render_list_content(line, title, cx)
        };
        // The list already shows the due date beside the project.
        let time_sort = if !board && sort == TaskSort::Due {
            TaskSort::Added
        } else {
            sort
        };
        let when = task_view::when(task, time_sort, crate::now_ms());
        let id = task.id.clone();
        let (menu_pid, menu_id) = (task.project_id.clone(), task.id.clone());
        // The fold arrow, or its place on a row with nothing to unfold.
        let arrow = fold.list.then(|| {
            let slot = div().flex_none().w(px(14.));
            let Some(open) = fold.open else {
                return slot.into_any_element();
            };
            let key = task.id.clone();
            tipped(
                h_flex()
                    .id(SharedString::from(format!(
                        "workspace-fold-{section}-{}-{id}",
                        fold.depth
                    )))
                    .flex_none()
                    .size(px(14.))
                    .justify_center()
                    .rounded(px(4.))
                    .cursor_pointer()
                    .text_color(style::secondary_text(cx))
                    .hover(move |s| s.bg(hover))
                    .child(
                        crate::icons::symbol(if open {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        })
                        .with_size(px(10.)),
                    ),
                format!(
                    "{} subtasks of {}",
                    if open { "Hide" } else { "Show" },
                    task.title
                ),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                cx.stop_propagation();
                if !this.tasks.page.unfolded.remove(&key) {
                    this.tasks.page.unfolded.insert(key.clone());
                }
                cx.notify();
            }))
            .into_any_element()
        });
        let mut row = h_flex()
            .id(SharedString::from(format!(
                "workspace-{section}-{}-{id}",
                fold.depth
            )))
            .w_full()
            .gap(px(10.))
            .border_color(style::hairline(cx))
            .border_b_1()
            .px(px(9.))
            .py(px(8.))
            .cursor_pointer()
            .when(board, |el| {
                el.rounded(px(7.))
                    .bg(style::chip_fill(cx))
                    .border_1()
                    .items_start()
            })
            .when(fold.quiet, |el| el.opacity(0.55))
            .when(selected, |el| el.bg(style::sidebar_selected(cx)))
            .hover(move |s| s.bg(hover))
            .children(arrow)
            .when(!board, |row| {
                row.min_h(px(45.))
                    .child(list::render_priority(task.priority, cx))
            })
            .child(tipped_as(
                div()
                    .id("status")
                    .flex_none()
                    .child(status_or_filling(task, status, cx)),
                if task.auto_filling.is_empty() {
                    status.heading().to_owned()
                } else {
                    "Filling in from what you wrote".to_owned()
                },
                Role::Image,
            ))
            .child(content);
        row = row.child(render_task_end(line, when, board, cx));
        // On the calendar, a row drags onto a day to be due then.
        if self.task_layout() == TaskLayout::Calendar {
            row = row.on_drag(self.task_drag_pill(task, status), |drag, _, _, cx| {
                cx.new(|_| drag.clone())
            });
        }
        tipped(row, format!("Open task {}", task.title))
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_workspace_task(&id, window, cx)
            }))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.open_task_row_menu(&menu_pid, &menu_id, ev.position, window, cx);
                }),
            )
            .into_any_element()
    }

    /// The one dim line a task's quiet subtasks sink into: agent subtasks
    /// nobody has touched for two weeks. It never asks for anything.
    fn render_quiet_tasks(
        &self,
        parent: &ProjectTask,
        count: usize,
        open: bool,
        section: &str,
        cx: &Context<Self>,
    ) -> AnyElement {
        let hover = style::hover_fill(cx);
        let key = task_view::quiet_key(&parent.id);
        let subtasks = if count == 1 { "subtask" } else { "subtasks" };
        tipped(
            h_flex()
                .id(SharedString::from(format!(
                    "workspace-quiet-{section}-{}",
                    parent.id
                )))
                .w_full()
                .gap(px(10.))
                .border_color(style::hairline(cx))
                .border_b_1()
                .px(px(9.))
                .py(px(7.))
                .cursor_pointer()
                .opacity(0.55)
                .text_size(px(style::size::DETAIL))
                .text_color(style::secondary_text(cx))
                .hover(move |s| s.bg(hover))
                .child(
                    h_flex().flex_none().size(px(14.)).justify_center().child(
                        crate::icons::symbol(if open {
                            "chevron.down"
                        } else {
                            "chevron.right"
                        })
                        .with_size(px(10.)),
                    ),
                )
                .child(format!("{count} quiet for over two weeks")),
            format!(
                "{} {count} quiet {subtasks} of {}",
                if open { "Hide" } else { "Show" },
                parent.title
            ),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            if !this.tasks.page.unfolded.remove(&key) {
                this.tasks.page.unfolded.insert(key.clone());
            }
            cx.notify();
        }))
        .into_any_element()
    }

    /// One heading's rows. In the list, each unfolded task's subtasks sit in
    /// a holder under it that has a guide line down its left.
    fn render_folding_tasks(
        &self,
        lines: &[Line],
        all: &[(&ProjectTask, Standing)],
        section: &str,
        (sort, show): (TaskSort, Show),
        cx: &Context<Self>,
    ) -> Vec<AnyElement> {
        // Columns hold cards, which don't unfold.
        if self.task_layout() == TaskLayout::Columns {
            let card =
                |line: &Line| self.render_workspace_task(line, section, sort, Fold::default(), cx);
            return lines.iter().map(card).collect();
        }
        // `levels[n]` is what's gathered so far at depth n.
        let mut levels: Vec<Vec<AnyElement>> = vec![Vec::new()];
        let guide = style::hairline(cx);
        let close = |levels: &mut Vec<Vec<AnyElement>>, depth: usize| {
            while levels.len() > depth + 1 {
                let kids = levels.pop().unwrap_or_default();
                // Padding, not a margin: a full-width holder pushed right
                // by one runs past the list's edge.
                let holder = div().w_full().pl(px(15.)).child(
                    v_flex()
                        .w_full()
                        .pl(px(7.))
                        .border_l_1()
                        .border_color(guide)
                        .children(kids),
                );
                if let Some(above) = levels.last_mut() {
                    above.push(holder.into_any_element());
                }
            }
        };
        let unfolded = &self.tasks.page.unfolded;
        for row in task_view::rows(lines, all, unfolded, show, crate::now_ms()) {
            let (depth, element) = match row {
                Row::Task {
                    line,
                    depth,
                    open,
                    quiet,
                } => {
                    let fold = Fold {
                        depth,
                        open,
                        quiet,
                        list: true,
                    };
                    (
                        depth,
                        self.render_workspace_task(&line, section, sort, fold, cx),
                    )
                }
                Row::Quiet {
                    parent,
                    count,
                    depth,
                    open,
                } => (
                    depth,
                    self.render_quiet_tasks(parent, count, open, section, cx),
                ),
            };
            close(&mut levels, depth);
            levels.resize_with(depth + 1, Vec::new);
            levels[depth].push(element);
        }
        close(&mut levels, 0);
        levels.pop().unwrap_or_default()
    }

    pub(crate) fn reveal_ready_tasks(&mut self) {
        if self.has_unread_tasks() {
            self.tasks.page.filter = Filter::All;
        }
    }

    /// The top of the page for what's picked (task #167): All tasks keeps
    /// the bear and its tiles, with the tools under them; a saved view and
    /// a project get a compact top: their name, counts and tools on one
    /// line, then a saved view's chips. Then the add box, at full width.
    fn render_task_top(
        &mut self,
        counts: Counts,
        quick: AnyElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let tools = self.render_task_tools(cx);
        if self.tasks.page.filter == Filter::All {
            let band = self.render_tasks_band(counts, cx);
            return v_flex()
                .flex_none()
                .w_full()
                .child(band)
                .child(
                    h_flex()
                        .w_full()
                        .justify_end()
                        .px(px(16.))
                        .pb(px(10.))
                        .child(tools),
                )
                .child(div().w_full().px(px(16.)).pb(px(10.)).child(quick))
                .into_any_element();
        }
        let open = self.find_open_view().cloned();
        let line = self.render_top_line(open.as_ref(), counts, tools, cx);
        let under = open
            .as_ref()
            .map(|view| self.render_view_conditions(view, cx));
        let note = self.render_view_note(cx);
        v_flex()
            .flex_none()
            .w_full()
            .gap(px(10.))
            .px(px(16.))
            .pt(px(18.))
            .pb(px(10.))
            .child(line)
            .children(under)
            .children(note)
            .child(quick)
            .into_any_element()
    }

    /// Line 1 of the compact top: the name (a saved view's renames in place
    /// when clicked), its counts, and the tools, which wrap under them when
    /// the pane is narrow.
    fn render_top_line(
        &self,
        open: Option<&TaskView>,
        counts: Counts,
        tools: AnyElement,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = self.tasks.page.filter.label(self);
        let title_text = |el: Stateful<Div>| {
            el.min_w_0()
                .truncate()
                .text_size(px(24.))
                .line_height(px(30.))
                .font_weight(FontWeight::SEMIBOLD)
        };
        let renaming = open.and_then(|v| self.tasks.page.edit.find_rename_input(&v.id));
        let title = match (renaming, open) {
            (Some(input), _) => tipped_as(
                title_text(div().id("task-view-rename"))
                    .w(px(300.))
                    // Escape puts it back: captured so the box doesn't keep it.
                    .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                        if ev.keystroke.key == "escape" {
                            this.cancel_view_edit(cx);
                            cx.stop_propagation();
                        }
                    })),
                "Type a name and press Return",
                Role::GenericContainer,
            )
            .child(Input::new(input).appearance(false).pl(px(0.)))
            .into_any_element(),
            (None, Some(view)) => {
                let id = view.id.clone();
                tipped(
                    title_text(div().id("task-view-title")).cursor_text(),
                    "Rename this view",
                )
                .child(name.clone())
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.start_renaming_view(&id, window, cx);
                }))
                .into_any_element()
            }
            _ => title_text(div().id("task-page-title"))
                .child(name.clone())
                .into_any_element(),
        };
        let icon = match &self.tasks.page.filter {
            Filter::Project(id) => Some(crate::projects::project_icon(
                self.project(id),
                &name,
                22.,
                cx,
            )),
            _ => None,
        };
        let needs = if counts.needs_you == 1 {
            "needs you"
        } else {
            "need you"
        };
        let numbers = tipped_as(
            div()
                .id("task-top-counts")
                .flex_none()
                .text_size(px(style::size::LABEL))
                .text_color(style::secondary_text(cx)),
            "Open tasks here, and those waiting on you",
            Role::GenericContainer,
        )
        .child(format!(
            "{} open \u{b7} {} {needs}",
            counts.open, counts.needs_you
        ));
        h_flex()
            .w_full()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap_x(px(16.))
            .gap_y(px(8.))
            .child(
                h_flex()
                    .flex_grow(1.)
                    .min_w_0()
                    .items_center()
                    .gap(px(10.))
                    .children(icon)
                    .child(title)
                    .child(numbers),
            )
            .child(tools)
            .into_any_element()
    }

    /// All tasks' top: the bear, the page's name and its numbers.
    fn render_tasks_band(&mut self, counts: Counts, cx: &mut Context<Self>) -> AnyElement {
        // The picture a home page shows, at six sevenths: 240 by 180.
        let picture = self.render_home_picture(crate::home_page::Art::Tasks, 6. / 7., cx);
        let title = "Tasks";
        let count = |id: &'static str, value: usize, label: &'static str, tip: &'static str| {
            tipped_as(
                h_flex()
                    .id(id)
                    .flex_none()
                    .items_baseline()
                    .gap(px(6.))
                    .rounded(px(9.))
                    .px(px(12.))
                    .py(px(8.))
                    .bg(style::primary_opacity(cx, 0.04)),
                tip,
                Role::GenericContainer,
            )
            .child(
                div()
                    .text_size(px(17.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(value.to_string()),
            )
            .child(
                div()
                    .text_size(px(style::size::LABEL))
                    .text_color(style::secondary_text(cx))
                    .child(label),
            )
        };
        h_flex()
            .flex_none()
            .w_full()
            .items_center()
            .gap(px(26.))
            .px(px(28.))
            .pt(px(18.))
            // Room under the picture for what it says when it's poked.
            .pb(px(26.))
            .child(picture)
            .child(
                v_flex()
                    .min_w_0()
                    .flex_1()
                    .gap(px(16.))
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(24.))
                                    .line_height(px(29.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(title),
                            )
                            .child(crate::home_page::info_tip("tasks-more", TASKS_MORE, cx)),
                    )
                    .child(
                        h_flex()
                            .flex_wrap()
                            .gap(px(10.))
                            .child(count(
                                "tasks-open",
                                counts.open,
                                "open",
                                "Tasks here that aren't done or dropped",
                            ))
                            .child(count(
                                "tasks-need-you",
                                counts.needs_you,
                                if counts.needs_you == 1 {
                                    "needs you"
                                } else {
                                    "need you"
                                },
                                "Open tasks here waiting on you",
                            ))
                            .child(count(
                                "tasks-added",
                                counts.added_this_week,
                                "added this week",
                                "Tasks here added in the last 7 days",
                            )),
                    ),
            )
            .into_any_element()
    }

    /// Finished work stays out of a newest-first list until it's asked for.
    fn render_show_closed(&self, hidden: usize, cx: &mut Context<Self>) -> Option<AnyElement> {
        (hidden > 0)
            .then(|| {
                let hover = cx.theme().foreground;
                tipped(
                    div()
                        .id("task-show-closed")
                        .px(px(9.))
                        .py(px(12.))
                        .cursor_pointer()
                        .text_size(px(style::size::LABEL))
                        .text_color(style::secondary_text(cx))
                        .hover(move |s| s.text_color(hover))
                        .child(format!("{hidden} done or dropped")),
                    "Show done and dropped tasks",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
                    this.run_project_task_menu(
                        TaskMenuAction::ToggleShown(Shown::Closed),
                        window,
                        cx,
                    );
                }))
            })
            .map(IntoElement::into_any_element)
    }

    /// One heading and its rows: a group of the list, or a column.
    fn render_task_section(
        &self,
        section: &Section,
        all: &[(&ProjectTask, Standing)],
        order: (TaskSort, Show),
        board: bool,
        cx: &Context<Self>,
    ) -> AnyElement {
        let mut column = v_flex()
            .flex_none()
            .when(board, |el| el.w(px(272.)).gap(px(6.)))
            .when(!board, |el| el.w_full());
        let collapsed =
            !section.title.is_empty() && self.tasks.page.collapsed.contains(&section.key);
        if !section.title.is_empty() {
            let key = section.key.clone();
            column = column.child(
                tipped(
                    h_flex()
                        .id(SharedString::from(format!("task-section-{key}")))
                        .gap(px(7.))
                        .cursor_pointer()
                        .py(px(10.))
                        .text_size(px(style::size::LABEL))
                        .child(
                            crate::icons::symbol(if collapsed {
                                "chevron.right"
                            } else {
                                "chevron.down"
                            })
                            .with_size(px(10.)),
                        )
                        .child(
                            div()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(section.title.clone()),
                        )
                        .child(
                            div()
                                .text_color(style::secondary_text(cx))
                                .child(section.lines.len().to_string()),
                        ),
                    format!(
                        "{} {} tasks",
                        if collapsed { "Show" } else { "Hide" },
                        section.title
                    ),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if !this.tasks.page.collapsed.remove(&key) {
                        this.tasks.page.collapsed.insert(key.clone());
                    }
                    cx.notify();
                })),
            );
        }
        if !collapsed {
            column = column.children(self.render_folding_tasks(
                &section.lines,
                all,
                &section.key,
                order,
                cx,
            ));
        }
        column.into_any_element()
    }

    pub(crate) fn render_all_tasks(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self.task_workspace_on() {
            return div().into_any_element();
        }
        self.settle_task_filter();
        let layout = self.task_layout();
        let board = layout == TaskLayout::Columns;
        let (show, sort) = (self.task_show(), self.task_sort());
        let group = if board {
            TaskGroup::Status
        } else {
            self.task_group()
        };
        let app = cx.weak_entity();
        let quick = self
            .tasks
            .page
            .quick
            .get_or_insert_with(|| {
                cx.new(|cx| crate::task_capture::TaskCapture::new(app, false, window, cx))
            })
            .clone();
        // The Undo and the amber line from a change go once another list is
        // picked.
        let filter = self.tasks.page.filter.clone();
        if self
            .tasks
            .page
            .undo
            .as_ref()
            .is_some_and(|u| u.shown_on != filter)
        {
            self.tasks.page.undo = None;
        }
        if self
            .tasks
            .page
            .view_note
            .as_ref()
            .is_some_and(|(on, _)| *on != filter)
        {
            self.tasks.page.view_note = None;
        }
        let ready = self.render_ready_tasks(cx);
        let lens = self.task_lens();
        let clock = threadbear_core::task_views::Clock::local(crate::now_ms());
        let counts = {
            let here: Vec<_> = self
                .tasks
                .by_project
                .values()
                .flatten()
                .map(|t| (t, self.task_standing(t)))
                .filter(|(t, s)| lens.matches(t, *s, &clock))
                .collect();
            task_view::counts(&here, crate::now_ms())
        };
        let top = self.render_task_top(counts, quick.into_any_element(), cx);
        // A drop from a row's menu or the drawer, on any project, can be put
        // back from here as on a project's own page.
        let undo = self
            .tasks
            .last_undo
            .clone()
            .map(|undo| self.render_page_task_undo(&undo, cx));
        let all: Vec<_> = self
            .tasks
            .by_project
            .values()
            .flatten()
            .map(|t| (t, self.task_standing(t)))
            .collect();
        let matching: Vec<_> = all
            .iter()
            .copied()
            .filter(|(t, s)| lens.matches(t, *s, &clock) && !self.is_ready_task(t))
            .collect();
        let hidden = if show.closed {
            0
        } else {
            matching.iter().filter(|(t, _)| t.state.closed()).count()
        };
        let projects: Vec<(String, String)> = self
            .projects
            .list
            .iter()
            .map(|p| (p.id.clone(), p.title.clone()))
            .collect();
        let lines = task_view::lines(&matching, &all, show, sort);
        let calendar = (layout == TaskLayout::Calendar)
            .then(|| self.render_task_calendar(&matching, &all, &lines, (sort, show), cx));
        let empty = lines.is_empty();
        let mut rows = if board {
            h_flex().items_start().gap(px(26.))
        } else {
            v_flex().w_full()
        };
        if calendar.is_none() && empty && hidden == 0 && ready.is_none() {
            rows = rows.child(
                div()
                    .p(px(16.))
                    .text_color(style::secondary_text(cx))
                    .child("No tasks here yet"),
            );
        }
        if board && calendar.is_none() {
            for (group, columns) in task_view::columns(lines) {
                rows =
                    rows.child(
                        v_flex()
                            .flex_none()
                            .child(
                                div()
                                    .w_full()
                                    .pb(px(7.))
                                    .border_b_1()
                                    .border_color(style::hairline(cx))
                                    .text_size(px(style::size::LABEL))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .child(group.heading()),
                            )
                            .child(h_flex().items_start().gap(px(14.)).children(
                                columns.iter().map(|c| {
                                    self.render_task_section(c, &all, (sort, show), true, cx)
                                }),
                            )),
                    );
            }
        } else if calendar.is_none() {
            for section in &task_view::sections(lines, group, &projects) {
                rows = rows.child(self.render_task_section(section, &all, (sort, show), false, cx));
            }
        }
        let closed = self.render_show_closed(hidden, cx);
        v_flex()
            .size_full()
            .bg(cx.theme().background)
            .child(top)
            .child(
                div()
                    .id("workspace-list")
                    .min_h_0()
                    .flex_1()
                    .w_full()
                    .overflow_y_scroll()
                    .when(board, |el| el.overflow_x_scroll())
                    .px(px(16.))
                    .pb(px(16.))
                    .children(undo)
                    .children(ready)
                    .child(calendar.unwrap_or_else(|| rows.into_any_element()))
                    .children(closed),
            )
            .into_any_element()
    }

    pub(crate) fn render_task_memberships(
        &self,
        task: &ProjectTask,
        cx: &Context<Self>,
    ) -> AnyElement {
        let id = task.id.clone();
        let pid = task.project_id.clone();
        let none = task.memberships().is_empty();
        let hover = style::hover_fill(cx);
        tipped(
            div()
                .id("task-projects")
                .role(Role::Button)
                .min_w_0()
                .truncate()
                .rounded(px(5.))
                .px(px(7.))
                .py(px(3.))
                .border_1()
                .border_color(style::card_border(cx))
                // Always here, dashed while empty: it's where Start runs.
                .when(none, |s| {
                    s.border_dashed().text_color(style::secondary_text(cx))
                })
                .when(!none, |s| {
                    s.bg(style::chip_fill(cx))
                        .text_color(Self::chip_ink(task, "projects", cx))
                })
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .cursor_pointer()
                .child(if none {
                    "+  Project".to_owned()
                } else {
                    self.task_projects_label(task)
                }),
            Self::chip_tip(task, "projects", "Add or remove projects"),
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let Some(task) = this.task_for(&pid, &id) else {
                return;
            };
            let rows = this.task_membership_rows(&task);
            this.open_menu(None, rows, ev.position(), false, window, cx);
        }))
        .into_any_element()
    }

    /// The tags box takes what's typed, once it's drawn.
    pub(crate) fn focus_task_tags(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some((_, _, input, _)) = self.tasks.page.tags.as_ref() {
            input.update(cx, |s, cx| s.focus(window, cx));
            crate::web_panels::keyboard_to_app(window);
        }
    }

    /// Escape: what was typed goes, and the next box starts from the task.
    pub(crate) fn forget_task_tags_box(&mut self) {
        self.tasks.page.tags = None;
    }

    pub(crate) fn render_task_tags(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !self
            .tasks
            .page
            .tags
            .as_ref()
            .is_some_and(|(id, tags, _, _)| id == &task.id && tags == &task.tags)
        {
            let input = cx.new(|cx| InputState::new(window, cx).placeholder("Add tags"));
            input.update(cx, |state, cx| {
                state.set_value(task.tags.join(", "), window, cx)
            });
            let pid = task.project_id.clone();
            let id = task.id.clone();
            let sub = cx.subscribe_in(&input, window, move |this, input, event, _, cx| {
                if let InputEvent::PressEnter { .. } = event {
                    let Some(task) = this.task_for(&pid, &id) else {
                        return;
                    };
                    let tags = parse_tags(input.read(cx).value().as_ref());
                    if tags != task.tags {
                        let fields = Map::from_iter([("tags".into(), json!(&tags))]);
                        this.patch_project_task(&task, move |t| t.tags = tags, fields, cx);
                    }
                    this.tasks.tags_editing = None;
                    cx.notify();
                }
            });
            self.tasks.page.tags = Some((task.id.clone(), task.tags.clone(), input, sub));
        }
        let Some((_, _, input, _)) = self.tasks.page.tags.as_ref() else {
            return div().into_any_element();
        };
        tipped_as(
            div().id("task-tags").min_w_0().flex_1(),
            "Separate tags with commas and press Return to save",
            Role::GenericContainer,
        )
        .child(Input::new(input).small())
        .into_any_element()
    }
}

pub(crate) fn parse_tags(text: &str) -> Vec<String> {
    let mut seen = BTreeSet::new();
    text.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && seen.insert(s.to_lowercase()))
        .map(str::to_owned)
        .collect()
}

impl Threadbear {
    pub(crate) fn stage_task_thread(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.new_thread.creating {
            return;
        }
        let composer = self.ensure_new_composer(window, cx);
        if composer.read(cx).holds_anything(cx) {
            self.show_error(
                "There’s an unsent new thread. Send or clear that draft first.".to_owned(),
                cx,
            );
            return;
        }
        let project = task
            .memberships()
            .iter()
            .find_map(|id| self.project(id))
            .cloned();
        // The task's chip, not a copy of its words (Mike, 19 Dec): the
        // agent reads the rest, comments included, with list_tasks.
        self.start_thread_about(String::new(), window, cx);
        let chip = threadbear_core::inline_chips::task_reference(
            &task.id,
            task.number.into(),
            &task.title,
        ) + " ";
        composer.update(cx, |c, cx| {
            c.insert_pieces(
                threadbear_core::inline_chips::draft_pieces(&chip, 0),
                &[],
                window,
                cx,
            );
        });
        self.choose_new_thread_runner(None, true, cx);
        self.new_thread.picks.project = project.as_ref().map(|p| p.id.clone());
        self.new_thread.picks.cwd = project.as_ref().and_then(|p| p.folders.first().cloned());
        self.new_thread.task = Some((task.id.clone(), task.title.clone()));
        cx.notify();
    }

    pub(crate) fn link_sent_task(&mut self, id: String, thread_id: &str, cx: &mut Context<Self>) {
        let going = crate::call_action(
            self.client.clone(),
            "tasks.update",
            json!({"taskId":id,"addThread":thread_id,"state":"doing"}),
        );
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                match result {
                    Ok(value) => {
                        if let Ok(task) =
                            serde_json::from_value::<ProjectTask>(value["task"].clone())
                        {
                            this.replace_task_if_newer(task);
                        }
                    }
                    Err(error) => this.show_error(
                        format!(
                            "Started the thread, but couldn’t link the task. {}",
                            error.message
                        ),
                        cx,
                    ),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_tags, ProjectFilter, ProjectStats};
    use crate::task_views::Lens;
    use serde_json::json;
    use threadbear_core::project_tasks::decode_list;
    use threadbear_core::task_views::Clock;

    #[test]
    fn a_project_row_shows_every_task_in_it() {
        let tasks = decode_list(&json!([{
            "id":"t","number":1,"projectId":"old","projectIds":["new","also"],
            "title":"Test","state":"todo","tags":["Design"],"list":"Up next"
        }]));
        let clock = Clock::local(0);
        let in_project = |id: &str| {
            Lens::Project(id.to_owned()).matches(&tasks[0], tasks[0].standing(|_| None), &clock)
        };
        assert!(in_project("also"));
        assert!(!in_project("old"));
    }

    #[test]
    fn a_project_row_counts_the_tasks_its_filter_shows() {
        let stats = ProjectStats {
            total: 5,
            open: 1,
            needs_you: 1,
            latest: None,
        };
        assert_eq!(stats.count(ProjectFilter::All, true), 5);
        assert_eq!(stats.count(ProjectFilter::HasTasks, true), 5);
        assert_eq!(stats.count(ProjectFilter::All, false), 1);
        assert_eq!(stats.count(ProjectFilter::HasTasks, false), 1);
        assert_eq!(stats.count(ProjectFilter::Open, true), 1);
        assert_eq!(stats.count(ProjectFilter::NeedsYou, false), 1);
        assert!(!ProjectStats::default().matches(ProjectFilter::NeedsYou));
    }

    #[test]
    fn capture_and_drawer_parse_the_same_tags() {
        assert_eq!(parse_tags(" Design, idea, DESIGN,, "), ["Design", "idea"]);
        assert!(parse_tags(" ,").is_empty());
    }
}
