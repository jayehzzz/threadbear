//! The compact Tasks list. Board cards keep their own description line.
use super::*;
use crate::project_tasks::list_color;
use threadbear_core::project_tasks::Priority;
use threadbear_core::task_capture::{due_label, today, NaiveDate};

pub(super) const SUBTASK_WIDTH: f32 = 52.;

pub(super) fn render_priority(priority: Option<Priority>, cx: &App) -> AnyElement {
    let slot = h_flex().flex_none().w(px(16.)).justify_center();
    let Some(priority) = priority else {
        return slot.into_any_element();
    };
    let slot = match priority {
        Priority::Urgent => {
            let fill = style::removed_text(cx);
            slot.child(
                div()
                    .size(px(14.))
                    .rounded(px(3.))
                    .bg(fill)
                    .text_color(style::text_on_fill(fill))
                    .text_center()
                    .text_size(px(12.))
                    .line_height(px(14.))
                    .font_weight(FontWeight::BOLD)
                    .child("!"),
            )
        }
        _ => {
            let bars = match priority {
                Priority::High => 3,
                Priority::Low => 1,
                _ => 2,
            };
            slot.items_end().gap(px(2.)).children((0..3).map(|i| {
                div()
                    .w(px(3.))
                    .h(px(5. + 4. * i as f32))
                    .rounded(px(1.))
                    .bg(style::primary_opacity(
                        cx,
                        if i < bars { 0.82 } else { 0.2 },
                    ))
            }))
        }
    };
    tipped_as(
        slot.id("priority"),
        format!("{} priority", priority.label()),
        Role::Image,
    )
    .into_any_element()
}

fn render_tags(tags: &[String], cx: &App) -> AnyElement {
    let chips = tags.iter().take(2).map(|tag| {
        h_flex()
            .min_w_0()
            .max_w(px(98.))
            .gap(px(5.))
            .px(px(6.))
            .border_1()
            .border_color(style::hairline(cx))
            .rounded_full()
            .child(
                div()
                    .flex_none()
                    .size(px(6.))
                    .rounded_full()
                    .bg(list_color(tag, cx)),
            )
            .child(div().min_w_0().truncate().child(tag.clone()))
    });
    let row = h_flex()
        .id("tags")
        .min_w_0()
        .gap(px(5.))
        .text_size(px(style::size::SMALL))
        .children(chips)
        .when(tags.len() > 2, |row| {
            row.child(format!("+{}", tags.len() - 2))
        });
    tipped_as(row, format!("Tags: {}", tags.join(", ")), Role::Image).into_any_element()
}

impl Threadbear {
    fn render_list_project(&self, task: &ProjectTask, cx: &App) -> AnyElement {
        let ids = task.memberships();
        let mut row = h_flex().id("projects").w(px(142.)).min_w_0().gap(px(5.));
        let Some(id) = ids.first() else {
            return row
                .child(crate::icons::symbol("square").with_size(px(13.)))
                .child(div().truncate().child("No project"))
                .into_any_element();
        };
        let project = self.project(id);
        let name = project.map_or(id.as_str(), |p| &p.title);
        row = row
            .child(crate::projects::project_icon(project, name, 14., cx))
            .child(div().min_w_0().truncate().child(name.to_owned()));
        if ids.len() > 1 {
            row = row.child(div().flex_none().child(format!("+{}", ids.len() - 1)));
        }
        tipped_as(
            row,
            format!("Projects: {}", self.task_projects_label(task)),
            Role::Image,
        )
        .into_any_element()
    }

    pub(super) fn render_list_content(&self, line: &Line, title: Div, cx: &App) -> AnyElement {
        let task = line.task;
        let due = task
            .due
            .as_deref()
            .and_then(|s| s.get(..10))
            .and_then(|day| day.parse::<NaiveDate>().ok());
        // Fold counts share the date space on undated tasks, so the project
        // column stays aligned with rows that have only a thread count.
        let date_width = if due.is_none() && line.subtasks.is_some() {
            88. - SUBTASK_WIDTH
        } else {
            88.
        };
        let date = h_flex()
            .w(px(date_width))
            .min_w_0()
            .gap(px(4.))
            .when_some(due, |el, day| {
                let now = today();
                el.when(day == now, |el| el.text_color(style::needs_you_text(cx)))
                    .when(day < now, |el| el.text_color(style::removed_text(cx)))
                    .child(crate::icons::symbol("calendar").with_size(px(12.)))
                    .child(div().truncate().child(due_label(day, now)))
            });
        let labels = h_flex()
            .min_w_0()
            .max_w_full()
            .flex_wrap()
            .gap_x(px(12.))
            .gap_y(px(3.))
            .text_color(style::secondary_text(cx))
            .text_size(px(style::size::DETAIL))
            .when(!task.tags.is_empty(), |el| {
                el.child(render_tags(&task.tags, cx))
            })
            .when(task.tags.is_empty() && task.filling("tags"), |el| {
                el.child(crate::project_tasks::filling_bar(
                    SharedString::from(format!("task-filling-tags-{}", task.id)),
                    64.,
                    crate::project_tasks::filling_look(cx),
                ))
            })
            // A guess the model may still change: faint until it answers.
            .child(
                div()
                    .min_w_0()
                    .when(task.filling("projects"), |el| el.opacity(0.45))
                    .child(self.render_list_project(task, cx)),
            )
            .child(date);
        // Let the actual space in the dock decide where the labels go, including
        // when a drawer opens or a subtask is several levels deep.
        h_flex()
            .min_w_0()
            .flex_1()
            .flex_wrap()
            .gap_x(px(14.))
            .gap_y(px(3.))
            .child(
                title
                    .flex_grow(1.)
                    .flex_basis(px(285.))
                    .min_w_0()
                    .overflow_hidden(),
            )
            .child(labels)
            .into_any_element()
    }
}
