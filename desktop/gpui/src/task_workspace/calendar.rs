//! The Tasks page as a month: each task on the day it's due, dragged to
//! another day to move it. Beside Today, buttons open the open tasks due
//! before the month (on this month) and the ones with no due date over it,
//! to drag onto a day.
use super::*;

use crate::task_pills::Pill;
use threadbear_core::project_tasks::Status;
use threadbear_core::task_calendar::{
    by_local_day, local_due, month_of, shift_month, weeks, Datelike as _,
};
use threadbear_core::task_capture::{today, NaiveDate};

/// The chips a day shows before the rest go behind "+N more".
const CHIPS_PER_DAY: usize = 4;
/// The element ids (and row sections) of the tasks due before the month and
/// of the ones with no due date.
const EARLIER: &str = "calendar-earlier";
const UNDATED: &str = "calendar-undated";
const WEEKDAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

impl Threadbear {
    /// What a task drags as: the same pill a reply's task link drags as, so
    /// it drops on a calendar day or into the composer alike.
    pub(super) fn task_drag_pill(&self, task: &ProjectTask, status: Status) -> Pill {
        Pill {
            id: task.id.clone(),
            number: task.number.into(),
            title: task.title.clone(),
            status,
            changes: String::new(),
        }
    }

    /// Makes a task due on `day` (a plain date, so any time it had goes), or
    /// on no day. Shown at once; the drawer's due field writes the same way.
    fn set_task_due_day(&mut self, id: &str, day: Option<NaiveDate>, cx: &mut Context<Self>) {
        let Some(task) = self.task_for("", id) else {
            return;
        };
        if local_due(task.due.as_deref()) == day && (day.is_some() || task.due.is_none()) {
            return;
        }
        let next = day.map(|d| d.format("%Y-%m-%d").to_string());
        let mut fields = Map::new();
        fields.insert("due".into(), next.clone().map_or(json!(null), |d| json!(d)));
        self.patch_project_task(&task, move |t| t.due = next, fields, cx);
    }

    pub(super) fn render_task_calendar(
        &self,
        matching: &[(&ProjectTask, Standing)],
        all: &[(&ProjectTask, Standing)],
        lines: &[Line],
        (sort, show): (TaskSort, Show),
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let today = today();
        let month = self.tasks.page.month.unwrap_or_else(|| month_of(today));
        let grid = weeks(month);
        let first = grid.first().map_or(month, |w| w[0]);
        // Every dated task has its day, subtasks too: a subtask due Friday
        // is still due Friday when its parent folds it away in the list.
        let every = task_view::lines(
            matching,
            all,
            Show {
                subtask_rows: true,
                ..show
            },
            sort,
        );
        let (days, _) = by_local_day(&every);
        // Under the month, the list's own rows (folded as the list folds).
        let (dated, undated) = by_local_day(lines);
        let earlier: Vec<Line> = if month == month_of(today) {
            dated
                .range(..first)
                .flat_map(|(_, l)| l.iter().copied())
                .filter(|l| !l.task.state.closed())
                .collect()
        } else {
            Vec::new()
        };
        // Beside Today: the tasks due before the month (on this month) and
        // the ones with no due date, each opening its rows over the month.
        let earlier_open = self.tasks.page.earlier_open && !earlier.is_empty();
        let undated_open = self.tasks.page.undated_open && !undated.is_empty();
        let mut extras = Vec::new();
        if !earlier.is_empty() {
            let toggle = self
                .render_calendar_toggle(
                    EARLIER,
                    "overdue from before",
                    earlier.len(),
                    earlier_open,
                    true,
                    cx,
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.tasks.page.earlier_open = !this.tasks.page.earlier_open;
                    cx.notify();
                }));
            extras.push(
                tipped(
                    toggle,
                    if earlier_open {
                        "Hide tasks overdue from before this month"
                    } else {
                        "Show tasks overdue from before this month"
                    },
                )
                .into_any_element(),
            );
        }
        if !undated.is_empty() {
            let toggle = self
                .render_calendar_toggle(
                    UNDATED,
                    "with no due date",
                    undated.len(),
                    undated_open,
                    false,
                    cx,
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.tasks.page.undated_open = !this.tasks.page.undated_open;
                    cx.notify();
                }))
                .drag_over::<Pill>(drop_target(cx))
                .on_drop(cx.listener(|this, pill: &Pill, _, cx| {
                    this.set_task_due_day(&pill.id, None, cx);
                }));
            extras.push(
                tipped(
                    toggle,
                    if undated_open {
                        "Hide tasks with no due date"
                    } else {
                        "Show tasks with no due date, to drag onto a day"
                    },
                )
                .into_any_element(),
            );
        }
        let mut body = v_flex()
            .w_full()
            .child(self.render_calendar_header(month, today, extras, cx));
        if earlier_open {
            body = body.child(
                v_flex()
                    .w_full()
                    .pb(px(10.))
                    .children(self.render_folding_tasks(&earlier, all, EARLIER, (sort, show), cx)),
            );
        }
        if undated_open {
            body = body.child(
                v_flex()
                    .w_full()
                    .pb(px(10.))
                    .children(self.render_folding_tasks(&undated, all, UNDATED, (sort, show), cx)),
            );
        }
        body = body.child(
            h_flex()
                .w_full()
                .border_t_1()
                .border_l_1()
                .border_color(style::hairline(cx))
                .children(WEEKDAYS.iter().map(|d| {
                    div()
                        .flex_1()
                        .min_w_0()
                        .px(px(6.))
                        .py(px(4.))
                        .border_r_1()
                        .border_b_1()
                        .border_color(style::hairline(cx))
                        .text_size(px(style::size::SMALL))
                        .text_color(style::secondary_text(cx))
                        .child(*d)
                })),
        );
        for week in &grid {
            body = body.child(
                h_flex()
                    .w_full()
                    .items_stretch()
                    .border_l_1()
                    .border_color(style::hairline(cx))
                    .children(week.iter().map(|day| {
                        let lines = days.get(day).map_or(&[][..], Vec::as_slice);
                        self.render_calendar_day(*day, month, today, lines, cx)
                    })),
            );
        }
        body.into_any_element()
    }

    /// The month's name, the arrows either side of it, `extras`, and Today.
    fn render_calendar_header(
        &self,
        month: NaiveDate,
        today: NaiveDate,
        extras: Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hover = style::hover_fill(cx);
        let arrow = |id: &'static str, symbol: &'static str, tip: &'static str, by: i32| {
            tipped(
                h_flex()
                    .id(id)
                    .size(px(24.))
                    .justify_center()
                    .rounded(px(6.))
                    .cursor_pointer()
                    .text_color(style::secondary_text(cx))
                    .hover(move |s| s.bg(hover))
                    .child(crate::icons::symbol(symbol).with_size(px(12.))),
                tip,
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                let month = this.tasks.page.month.unwrap_or_else(|| month_of(today));
                this.tasks.page.month = Some(shift_month(month, by));
                cx.notify();
            }))
        };
        let on_this_month = month == month_of(today);
        h_flex()
            .w_full()
            .gap(px(6.))
            .pb(px(8.))
            .child(
                div()
                    .text_size(px(style::size::HEADER + 1.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .mr(px(4.))
                    .child(month.format("%B %Y").to_string()),
            )
            .child(arrow("calendar-back", "chevron.left", "Previous month", -1))
            .child(arrow("calendar-on", "chevron.right", "Next month", 1))
            .child(div().flex_1())
            .children(extras)
            .child(
                tipped(
                    div()
                        .id("calendar-today")
                        .px(px(9.))
                        .py(px(3.))
                        .rounded(px(6.))
                        .border_1()
                        .border_color(style::hairline(cx))
                        .text_size(px(style::size::DETAIL))
                        .when(on_this_month, |el| el.text_color(style::secondary_text(cx)))
                        .when(!on_this_month, |el| {
                            el.cursor_pointer().hover(move |s| s.bg(hover))
                        })
                        .child("Today"),
                    "Go to this month",
                )
                .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                    this.tasks.page.month = None;
                    cx.notify();
                })),
            )
            .into_any_element()
    }

    /// A day's square: its number, its first few tasks, and "+N more" for
    /// the rest. A task dropped on it is due that day.
    fn render_calendar_day(
        &self,
        day: NaiveDate,
        month: NaiveDate,
        today: NaiveDate,
        lines: &[Line],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let in_month = day.month() == month.month();
        let number = if day.day() == 1 {
            day.format("%-d %b").to_string()
        } else {
            day.day().to_string()
        };
        let number = if day == today {
            let fill = style::removed_text(cx);
            div()
                .px(px(6.))
                .rounded(px(8.))
                .bg(fill)
                .text_color(style::text_on_fill(fill))
                .font_weight(FontWeight::SEMIBOLD)
                .child(number)
        } else {
            div()
                .text_color(if in_month {
                    style::secondary_text(cx)
                } else {
                    style::tertiary_label(cx)
                })
                .child(number)
        };
        let shown = if lines.len() > CHIPS_PER_DAY {
            CHIPS_PER_DAY - 1
        } else {
            lines.len()
        };
        let more = (lines.len() > shown).then(|| {
            let rest: Vec<(String, String)> = lines[shown..]
                .iter()
                .map(|l| (l.task.id.clone(), l.task.title.clone()))
                .collect();
            let hover = style::hover_fill(cx);
            tipped(
                div()
                    .id("more")
                    .px(px(4.))
                    .rounded(px(4.))
                    .cursor_pointer()
                    .text_size(px(style::size::SMALL))
                    .text_color(style::secondary_text(cx))
                    .hover(move |s| s.bg(hover))
                    .child(format!("+{} more", rest.len())),
                format!("Show the other tasks due {}", day.format("%-d %B")),
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let rows = rest
                    .iter()
                    .map(|(id, title)| {
                        MenuRow::item(
                            title.clone(),
                            "circle",
                            MenuAction::ProjectTask(TaskMenuAction::OpenTask(id.clone())),
                        )
                    })
                    .collect();
                this.open_menu(None, rows, ev.position(), false, window, cx);
            }))
        });
        v_flex()
            .id(SharedString::from(format!("calendar-day-{day}")))
            .flex_1()
            .min_w_0()
            .min_h(px(112.))
            .p(px(4.))
            .gap(px(2.))
            .border_r_1()
            .border_b_1()
            .border_color(style::hairline(cx))
            .when(!in_month, |el| el.bg(style::primary_opacity(cx, 0.03)))
            .drag_over::<Pill>(drop_target(cx))
            .on_drop(cx.listener(move |this, pill: &Pill, _, cx| {
                this.set_task_due_day(&pill.id, Some(day), cx);
            }))
            .child(
                h_flex()
                    .pl(px(2.))
                    .pb(px(2.))
                    .text_size(px(style::size::SMALL))
                    .child(number),
            )
            .children(
                lines[..shown]
                    .iter()
                    .map(|line| self.render_calendar_chip(line, day, today, cx)),
            )
            .children(more)
            .into_any_element()
    }

    /// A task on its day: status, priority, title. Red once it's late and
    /// still open, struck through once it's closed.
    fn render_calendar_chip(
        &self,
        line: &Line,
        day: NaiveDate,
        today: NaiveDate,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (task, Standing { status, needs_you }) = (line.task, line.standing);
        let closed = task.state.closed();
        let late = !closed && day < today;
        let selected = self
            .tasks
            .active_drawer
            .as_ref()
            .is_some_and(|(_, id)| id == &task.id);
        let hover = style::hover_fill(cx);
        let red = style::removed_text(cx);
        let (id, menu_pid, menu_id) = (task.id.clone(), task.project_id.clone(), task.id.clone());
        let chip = h_flex()
            .id(SharedString::from(format!(
                "calendar-chip-{day}-{}",
                task.id
            )))
            .w_full()
            .min_w_0()
            .gap(px(4.))
            .px(px(4.))
            .py(px(2.))
            .rounded(px(4.))
            .cursor_pointer()
            .text_size(px(style::size::DETAIL))
            .when(!closed, |el| el.bg(style::chip_fill(cx)))
            .when(late, |el| el.bg(red.opacity(0.16)).text_color(red))
            .when(closed, |el| el.text_color(style::secondary_text(cx)))
            .when(selected, |el| el.border_1().border_color(style::accent(cx)))
            .hover(move |s| s.bg(hover))
            .child(status_or_filling(task, status, cx))
            .when(task.priority.is_some(), |el| {
                el.child(list::render_priority(task.priority, cx))
            })
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .when(closed, |el| el.line_through())
                    .child(task.title.clone()),
            )
            // No room for the badge on a day: its hand alone.
            .when(needs_you, |el| {
                el.child(tipped_as(
                    div().id("needs-you").flex_none().child(
                        crate::icons::symbol("task.needsyou")
                            .with_size(px(11.))
                            .text_color(style::needs_you(cx)),
                    ),
                    "This one is waiting on you",
                    Role::Image,
                ))
            })
            .on_drag(self.task_drag_pill(task, status), |drag, _, _, cx| {
                cx.new(|_| drag.clone())
            });
        tipped(chip, format!("Open task {}", task.title))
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

    /// A small button beside Today: "3 with no due date", its arrow
    /// showing whether its rows are open over the month. Red for late work.
    fn render_calendar_toggle(
        &self,
        id: &'static str,
        what: &'static str,
        count: usize,
        open: bool,
        late: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let hover = style::hover_fill(cx);
        h_flex()
            .id(id)
            .gap(px(5.))
            .px(px(9.))
            .py(px(3.))
            .rounded(px(6.))
            .border_1()
            .border_color(style::hairline(cx))
            .cursor_pointer()
            .text_size(px(style::size::DETAIL))
            .when(late, |el| el.text_color(style::removed_text(cx)))
            .when(!late, |el| el.text_color(style::secondary_text(cx)))
            .hover(move |s| s.bg(hover))
            .child(format!("{count} {what}"))
            .child(
                crate::icons::symbol(if open { "chevron.up" } else { "chevron.down" })
                    .with_size(px(9.)),
            )
    }
}

/// How a day or the No due date heading looks with a task held over it.
fn drop_target(
    cx: &App,
) -> impl Fn(StyleRefinement, &Pill, &mut Window, &mut App) -> StyleRefinement {
    let fill = style::accent(cx).opacity(0.14);
    move |s, _, _, _| s.bg(fill)
}
