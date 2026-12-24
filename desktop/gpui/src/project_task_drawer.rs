//! Slide-over Linear-style inspector drawer for a selected `ProjectTask`.
//! Opened beside the project page or its Tasks workspace when clicking any
//! task row or board card.
use crate::app::Threadbear;
use crate::due_calendar;
use crate::icons;
use crate::project_tasks::{
    list_color, needs_you_badge, priority_color, status_color, status_turning, TaskDetailsEdit,
    TaskMenuAction, TaskTitleEdit,
};
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map, Value};
use threadbear_core::inbox_priority;
use threadbear_core::project_tasks::{subtasks_of, ProjectTask, Standing, Status, TaskLink};
use threadbear_core::task_capture::{due_label, today, NaiveDate};

/// A field the panel's + starts by typing, rather than from a menu.
#[derive(Clone, Copy, Debug)]
pub(crate) enum EmptyField {
    Tags,
    Link,
}

impl Threadbear {
    /// Starts editing the selected task's title inline.
    pub(crate) fn start_editing_task_title(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Task title")
                .default_value(task.title.clone())
        });
        let pid = task.project_id.clone();
        let tid = task.id.clone();
        let sub = cx.subscribe_in(&input, window, move |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.commit_task_title(&pid, &tid, cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.title_edit = Some(TaskTitleEdit {
            task_id: task.id.clone(),
            input,
            _sub: sub,
        });
        cx.notify();
    }

    pub(crate) fn commit_task_title(
        &mut self,
        project_id: &str,
        task_id: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(edit) = self.tasks.title_edit.take() else {
            return;
        };
        if edit.task_id != task_id {
            cx.notify();
            return;
        }
        let next = edit.input.read(cx).value().trim().to_owned();
        let Some(task) = self.task_for(project_id, task_id) else {
            cx.notify();
            return;
        };
        if next.is_empty() || next == task.title {
            cx.notify();
            return;
        }
        let mut fields = Map::new();
        fields.insert("title".into(), json!(next.clone()));
        self.patch_project_task(
            &task,
            move |t| {
                t.title = next;
            },
            fields,
            cx,
        );
    }

    pub(crate) fn cancel_task_title(&mut self, cx: &mut Context<Self>) {
        if self.tasks.title_edit.take().is_some() {
            cx.notify();
        }
    }

    /// Starts editing the selected task's Markdown description.
    pub(crate) fn start_editing_task_details(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let current = task.details.clone().unwrap_or_default();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(4, 14)
                .default_value(current)
        });
        let pid = task.project_id.clone();
        let tid = task.id.clone();
        let sub = cx.subscribe_in(&input, window, move |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter {
                secondary: true, ..
            } = ev
            {
                this.commit_task_details(&pid, &tid, cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.details_edit = Some(TaskDetailsEdit {
            task_id: task.id.clone(),
            input,
            _sub: sub,
        });
        cx.notify();
    }

    pub(crate) fn commit_task_details(
        &mut self,
        project_id: &str,
        task_id: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(edit) = self.tasks.details_edit.take() else {
            return;
        };
        if edit.task_id != task_id {
            cx.notify();
            return;
        }
        let raw = edit.input.read(cx).value().to_string();
        let next = (!raw.trim().is_empty()).then_some(raw);
        let Some(task) = self.task_for(project_id, task_id) else {
            cx.notify();
            return;
        };
        if next == task.details {
            cx.notify();
            return;
        }
        let mut fields = Map::new();
        fields.insert(
            "details".into(),
            match &next {
                Some(s) => json!(s),
                None => Value::Null,
            },
        );
        self.patch_project_task(
            &task,
            move |t| {
                t.details = next;
            },
            fields,
            cx,
        );
    }

    pub(crate) fn cancel_task_details(&mut self, cx: &mut Context<Self>) {
        if self.tasks.details_edit.take().is_some() {
            cx.notify();
        }
    }

    pub(crate) fn start_custom_task_list(
        &mut self,
        project_id: &str,
        task_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let current = self
            .task_for(project_id, task_id)
            .and_then(|t| t.list)
            .unwrap_or_default();
        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("List name (e.g. Milestone 2)")
                .default_value(current)
        });
        let pid = project_id.to_owned();
        let tid = task_id.to_owned();
        let sub = cx.subscribe_in(&input, window, move |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.commit_custom_task_list(&pid, &tid, cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.custom_list_input = Some((task_id.to_owned(), input, sub));
        cx.notify();
    }

    fn commit_custom_task_list(&mut self, project_id: &str, task_id: &str, cx: &mut Context<Self>) {
        let Some((id, input, _)) = self.tasks.custom_list_input.take() else {
            return;
        };
        if id != task_id {
            cx.notify();
            return;
        }
        let raw = input.read(cx).value().trim().to_owned();
        let next = (!raw.is_empty()).then_some(raw);
        let Some(task) = self.task_for(project_id, task_id) else {
            cx.notify();
            return;
        };
        self.set_task_list(&task, next, cx);
    }

    /// Opens the Due date's calendar card, or closes it when it's open.
    fn toggle_task_due_picker(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.tasks.due_closed_outside.just_closed(&task.id) {
            return;
        }
        if self.tasks.due_picker.take().is_some() {
            cx.notify();
            return;
        }
        let current = inbox_priority::due_day(task.due.as_deref());
        let state = due_calendar::new_state(current, window, cx);
        let pid = task.project_id.clone();
        let tid = task.id.clone();
        let picked = cx.subscribe_in(&state, window, move |this, _, ev, _, cx| {
            if let Some(day) = due_calendar::picked_day(ev) {
                this.set_task_due(&pid, &tid, Some(day), cx);
            }
        });
        state
            .update(cx, |s, _| s.focus_handle.clone())
            .focus(window, cx);
        crate::web_panels::keyboard_to_app(window);
        self.tasks.due_picker = Some(due_calendar::DuePicker {
            task_id: task.id.clone(),
            state,
            _picked: picked,
        });
        cx.notify();
    }

    /// Sets or clears a task's due date (a plain day), closing the picker.
    fn set_task_due(
        &mut self,
        project_id: &str,
        task_id: &str,
        day: Option<NaiveDate>,
        cx: &mut Context<Self>,
    ) {
        self.tasks.due_picker = None;
        let Some(task) = self.task_for(project_id, task_id) else {
            cx.notify();
            return;
        };
        let next = day.map(|d| d.format("%Y-%m-%d").to_string());
        if next == task.due {
            cx.notify();
            return;
        }
        let mut fields = Map::new();
        fields.insert(
            "due".into(),
            match &next {
                Some(s) => json!(s),
                None => Value::Null,
            },
        );
        self.patch_project_task(
            &task,
            move |t| {
                t.due = next;
            },
            fields,
            cx,
        );
    }

    fn start_adding_task_link(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("https://..."));
        let pid = task.project_id.clone();
        let tid = task.id.clone();
        let sub = cx.subscribe_in(&input, window, move |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.commit_adding_task_link(&pid, &tid, cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.link_input = Some((task.id.clone(), input, sub));
        cx.notify();
    }

    fn commit_adding_task_link(&mut self, project_id: &str, task_id: &str, cx: &mut Context<Self>) {
        let Some((id, input, _)) = self.tasks.link_input.take() else {
            return;
        };
        if id != task_id {
            cx.notify();
            return;
        }
        let url = input.read(cx).value().trim().to_owned();
        if url.is_empty() {
            cx.notify();
            return;
        }
        let Some(task) = self.task_for(project_id, task_id) else {
            cx.notify();
            return;
        };
        let mut next = task.links.clone();
        if !next.iter().any(|l| l.url == url) {
            next.push(TaskLink { title: None, url });
        }
        self.set_task_links(&task, next, cx);
    }

    fn remove_task_link(&mut self, task: &ProjectTask, index: usize, cx: &mut Context<Self>) {
        if index >= task.links.len() {
            return;
        }
        let mut next = task.links.clone();
        next.remove(index);
        self.set_task_links(task, next, cx);
    }

    fn set_task_links(&mut self, task: &ProjectTask, links: Vec<TaskLink>, cx: &mut Context<Self>) {
        let wire = if links.is_empty() {
            Value::Null
        } else {
            json!(links
                .iter()
                .map(|l| match &l.title {
                    Some(title) => json!({ "title": title, "url": l.url }),
                    None => json!({ "url": l.url }),
                })
                .collect::<Vec<_>>())
        };
        let mut fields = Map::new();
        fields.insert("links".into(), wire);
        self.patch_project_task(
            task,
            move |t| {
                t.links = links;
            },
            fields,
            cx,
        );
    }

    fn ensure_subtask_input(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<InputState> {
        if let Some((input, _)) = self.tasks.subtask_inputs.get(&task.id) {
            return input.clone();
        }
        let input = cx.new(|cx| InputState::new(window, cx).placeholder("Add subtask"));
        let pid = task.project_id.clone();
        let parent_id = task.id.clone();
        let parent_list = task.list.clone();
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, input, ev: &InputEvent, window, cx| {
                if let InputEvent::PressEnter { .. } = ev {
                    let title = input.read(cx).value().to_string();
                    if title.trim().is_empty() {
                        return;
                    }
                    input.update(cx, |s, cx| s.set_value("", window, cx));
                    let live_list = this
                        .task_for(&pid, &parent_id)
                        .and_then(|t| t.list)
                        .or_else(|| parent_list.clone());
                    this.add_project_task_in(&pid, &title, live_list, Some(parent_id.clone()), cx);
                }
            },
        );
        self.tasks
            .subtask_inputs
            .insert(task.id.clone(), (input.clone(), sub));
        input
    }

    /// Renders the right-hand slide-over Task Detail Drawer for `project_id`
    /// if a task is currently selected.
    pub(crate) fn render_project_task_drawer(
        &mut self,
        project_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let task = self.selected_project_task(project_id)?;
        let standing = self.task_standing(&task);
        let closed = task.state.closed();
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        // Its card offers Close then, so the bar doesn't say it twice.
        let finished = !closed
            && matches!(
                self.task_work(&task),
                threadbear_core::task_work::Work::Finished { .. }
            );

        let complete_task = task.clone();
        let menu_task = task.clone();
        let close_pid = project_id.to_owned();

        let fg = cx.theme().foreground;
        // In a narrow panel these go on two lines, so the menu and the
        // close beside them stay in view.
        let actions = h_flex()
            .flex_1()
            .min_w_0()
            .flex_wrap()
            .gap(px(6.))
            .items_center()
            .when(!finished, |bar| {
                bar.child(
                    crate::highlights::tipped(
                        h_flex()
                            .id("task-drawer-complete")
                            .role(Role::Button)
                            .gap(px(5.))
                            .items_center()
                            .px(px(9.))
                            .py(px(4.))
                            .rounded(px(6.))
                            .border_1()
                            .border_color(style::card_border(cx))
                            .bg(style::button_fill(cx))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover))
                            .text_size(px(style::size::SMALL))
                            .font_medium()
                            .child(icons::symbol("checkmark").with_size(px(11.)))
                            .child(if closed {
                                "Reopen"
                            } else if task.is_question() {
                                "Mark settled"
                            } else {
                                "Mark complete"
                            }),
                        if closed {
                            "Reopen this task"
                        } else {
                            "Mark this task complete"
                        },
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            if complete_task.state.closed() {
                                this.reopen_task(&complete_task, cx);
                            } else {
                                this.resolve_task(&complete_task, None, cx);
                            }
                        },
                    )),
                )
            })
            .children(self.render_librarian_button(&task, cx));
        let top_bar = h_flex()
            .flex_none()
            .w_full()
            .min_h(px(42.))
            .px(px(14.))
            .py(px(6.))
            .gap(px(6.))
            .items_center()
            .border_b_1()
            .border_color(style::hairline(cx))
            .child(actions)
            .child(
                crate::highlights::tipped(
                    div()
                        .id("task-drawer-more")
                        .role(Role::Button)
                        .flex_none()
                        .size(px(26.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .cursor_pointer()
                        .text_color(faint)
                        .hover(move |s| s.bg(hover).text_color(fg))
                        .child(icons::symbol("ellipsis").with_size(px(12.))),
                    "More for this task",
                )
                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    let Some(task) = this.task_for(&menu_task.project_id, &menu_task.id) else {
                        return;
                    };
                    // Its first line opens this panel.
                    let rows = this.task_row_menu(&task).split_off(1);
                    let at = ev.position();
                    this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
                })),
            )
            .child(
                crate::highlights::tipped(
                    div()
                        .id("task-drawer-close")
                        .role(Role::Button)
                        .flex_none()
                        .size(px(26.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .cursor_pointer()
                        .text_color(faint)
                        .hover(move |s| s.bg(hover).text_color(fg))
                        .child(icons::symbol("xmark").with_size(px(12.))),
                    "Close task details (Esc)",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.select_project_task(&close_pid, None, cx);
                })),
            );

        // Header: #number + inline editable title
        let title_block = self.render_drawer_title(&task, cx);

        // Start, then what the agent is doing on it
        let work_card = self.render_task_work_card(&task, cx);

        // Its fields as chips
        let props = self.render_drawer_properties(&task, standing, window, cx);

        // Question resolution block (if question)
        let resolution_block = self.render_drawer_resolution(&task, window, cx);

        // Description (Markdown / editable textarea)
        let desc_block = self.render_drawer_description(&task, cx);

        // Subtasks
        let subtasks_block = self.render_drawer_subtasks(&task, window, cx);

        let body = div()
            .id(SharedString::from(format!("task-drawer-body-{}", task.id)))
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.tasks.drawer_scroll)
            .child(
                v_flex()
                    .w_full()
                    .p(px(16.))
                    .gap(px(16.))
                    .child(title_block)
                    .children(work_card)
                    .children(resolution_block)
                    .child(desc_block)
                    .child(props)
                    .child(subtasks_block)
                    .children(self.render_task_activity(&task, window, cx)),
            );

        let librarian = self.render_librarian_box(&task, window, cx);
        Some(
            v_flex()
                .id("project-task-drawer")
                .size_full()
                .bg(cx.theme().background)
                .child(top_bar)
                .children(librarian)
                .child(body)
                .into_any_element(),
        )
    }

    /// Dock panel entry point for `shell::TASK_DETAIL` in the right sidebar.
    pub(crate) fn render_task_detail_panel(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some((pid, _)) = self.tasks.active_drawer.clone() else {
            return div()
                .size_full()
                .bg(cx.theme().background)
                .into_any_element();
        };
        self.render_project_task_drawer(&pid, window, cx)
            .unwrap_or_else(|| {
                div()
                    .size_full()
                    .bg(cx.theme().background)
                    .into_any_element()
            })
    }

    fn render_drawer_title(&mut self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let editing_title = self
            .tasks
            .title_edit
            .as_ref()
            .filter(|e| e.task_id == task.id)
            .map(|e| e.input.clone());
        let faint = style::faint_text(cx);
        let edit_task = task.clone();
        let pid = task.project_id.clone();
        let tid = task.id.clone();

        let title_el: AnyElement = if let Some(input) = editing_title {
            div()
                .w_full()
                .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                    if ev.keystroke.key == "escape" {
                        this.cancel_task_title(cx);
                        cx.stop_propagation();
                    }
                }))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .items_center()
                        .child(div().flex_1().min_w_0().child(Input::new(&input).small()))
                        .child(
                            crate::highlights::tipped(
                                div()
                                    .id("task-title-save")
                                    .role(Role::Button)
                                    .px(px(7.))
                                    .py(px(3.))
                                    .rounded(px(5.))
                                    .bg(style::button_fill(cx))
                                    .cursor_pointer()
                                    .text_size(px(style::size::SMALL))
                                    .child("Save"),
                                "Save title",
                            )
                            .on_click(cx.listener(
                                move |this, _: &ClickEvent, _, cx| {
                                    this.commit_task_title(&pid, &tid, cx);
                                },
                            )),
                        ),
                )
                .into_any_element()
        } else {
            crate::highlights::tipped(
                div()
                    .id(SharedString::from(format!("task-drawer-title-{}", task.id)))
                    .role(Role::Button)
                    .w_full()
                    .cursor_pointer()
                    .rounded(px(5.))
                    .px(px(4.))
                    .mx(px(-4.))
                    .py(px(2.))
                    .hover(|s| s.bg(style::hover_fill(cx)))
                    .text_size(px(16.))
                    .line_height(px(21.))
                    .font_semibold()
                    .when(task.state.closed(), |s| s.text_color(faint).line_through())
                    .when(task.filling("title"), |s| s.text_color(faint).italic())
                    .child(task.title.clone()),
                "Click to rename this task",
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.start_editing_task_title(&edit_task, window, cx);
            }))
            .into_any_element()
        };

        v_flex()
            .w_full()
            .gap(px(4.))
            .child(
                div()
                    .text_size(px(style::size::SMALL))
                    .text_color(faint)
                    .child(format!("#{}", task.number)),
            )
            .child(title_el)
            .into_any_element()
    }

    /// The task's fields as a row of chips: the ones with something in them,
    /// Projects (where Start runs) and the due date always, and a + for the
    /// rest. A chip in blue was filled in by the runner's small model from
    /// what was typed (task-autofill.ts), until it's changed.
    fn render_drawer_properties(
        &mut self,
        task: &ProjectTask,
        standing: Standing,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let filling_look = crate::project_tasks::filling_look(cx);
        // Still on its way from the model: a pulsing grey bar where it will go.
        let filling = |field: &str, width: f32| {
            task.filling(field).then(|| {
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("task-filling-{field}")))
                        .child(crate::project_tasks::filling_bar(
                            SharedString::from(format!("task-filling-bar-{field}")),
                            width,
                            filling_look,
                        )),
                    "Filling in from what you wrote",
                )
                .into_any_element()
            })
        };
        let workspace = self.task_workspace_on();
        let naming_list = self
            .tasks
            .custom_list_input
            .as_ref()
            .is_some_and(|(id, _, _)| id == &task.id);
        let adding_link = self
            .tasks
            .link_input
            .as_ref()
            .is_some_and(|(id, _, _)| id == &task.id);
        let editing_tags =
            workspace && self.tasks.tags_editing.as_deref() == Some(task.id.as_str());

        let mut chips = h_flex().w_full().flex_wrap().gap(px(6.)).items_center();
        if self.shows_status_chip(task, standing.status) {
            chips = chips.child(self.render_prop_status(task, standing.status, cx));
        }
        if standing.needs_you && !self.work_card_asks(task) {
            chips = chips.child(needs_you_badge(&task.id, cx));
        }
        if let Some(bar) = filling("list", 70.) {
            chips = chips.child(bar);
        } else if task.own_list().is_some() && !naming_list {
            chips = chips.child(self.render_prop_list(task, cx));
        }
        if let Some(bar) = filling("tags", 120.).filter(|_| workspace) {
            chips = chips.child(bar);
        } else if workspace && !editing_tags {
            for (i, tag) in task.tags.iter().enumerate() {
                chips = chips.child(self.render_tag_chip(task, i, tag, cx));
            }
        }
        if let Some(bar) = filling("kind", 70.) {
            chips = chips.child(bar);
        } else if task.is_question() || task.work_kind.is_some() {
            chips = chips.child(self.render_prop_type(task, cx));
        }
        if let Some(bar) = filling("priority", 70.) {
            chips = chips.child(bar);
        } else if task.priority.is_some() {
            chips = chips.child(self.render_prop_priority(task, cx));
        }
        if task.owner.is_some() {
            chips = chips.child(self.render_prop_owner(task, cx));
        }
        chips = chips.child(filling("due", 90.).unwrap_or_else(|| self.render_prop_due(task, cx)));
        if workspace {
            chips = chips.child(
                filling("projects", 120.).unwrap_or_else(|| self.render_task_memberships(task, cx)),
            );
        }
        let more_task = task.clone();
        chips = chips.child(
            crate::highlights::tipped(
                div()
                    .id("task-prop-more")
                    .role(Role::Button)
                    .size(px(22.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(5.))
                    .cursor_pointer()
                    .text_color(style::faint_text(cx))
                    .hover({
                        let hover = style::hover_fill(cx);
                        move |s| s.bg(hover)
                    })
                    .child(icons::symbol("plus").with_size(px(11.))),
                "Add another field",
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let Some(task) = this.task_for(&more_task.project_id, &more_task.id) else {
                    return;
                };
                let rows = this.empty_field_rows(&task);
                let at = ev.position();
                this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
            })),
        );

        v_flex()
            .w_full()
            .gap(px(8.))
            .child(chips)
            .when(naming_list, |el| el.child(self.render_prop_list(task, cx)))
            .when(editing_tags, |el| {
                el.child(self.render_tags_box(task, window, cx))
            })
            .when(!task.links.is_empty() || adding_link, |el| {
                el.child(self.render_prop_links(task, cx))
            })
            .into_any_element()
    }

    /// The work card already says it for a task an agent is on, and a task
    /// nobody has started is just that.
    fn shows_status_chip(&self, task: &ProjectTask, status: Status) -> bool {
        use threadbear_core::task_work::Work;
        task.state.closed()
            || match self.task_work(task) {
                Work::Ready(_) => status != Status::Todo,
                Work::Stopped { .. } => true,
                _ => false,
            }
    }

    /// The work card is already asking, so the badge needn't say it again.
    fn work_card_asks(&self, task: &ProjectTask) -> bool {
        use threadbear_core::task_work::Work;
        matches!(
            self.task_work(task),
            Work::Asking(_) | Work::NeedsThread { .. }
        )
    }

    /// The text of a field's chip: blue while it's the model's guess.
    pub(crate) fn chip_ink(task: &ProjectTask, field: &str, cx: &App) -> Hsla {
        if task.auto_filled.iter().any(|f| f == field) {
            style::link_text(cx)
        } else {
            cx.theme().foreground
        }
    }

    /// A chip's tooltip, saying so when the model filled it in.
    pub(crate) fn chip_tip(task: &ProjectTask, field: &str, tip: &str) -> String {
        if task.auto_filled.iter().any(|f| f == field) {
            format!("{tip}. Filled in from what you wrote")
        } else {
            tip.to_owned()
        }
    }

    fn render_tag_chip(
        &self,
        task: &ProjectTask,
        index: usize,
        tag: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hover = style::hover_fill(cx);
        let tid = task.id.clone();
        crate::highlights::tipped(
            div()
                .id(("task-tag", index))
                .role(Role::Button)
                .max_w_full()
                .truncate()
                .px(px(7.))
                .py(px(3.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .text_color(Self::chip_ink(task, "tags", cx))
                .child(tag.to_owned()),
            Self::chip_tip(task, "tags", "Change the tags"),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.edit_task_tags(tid.clone(), window, cx);
        }))
        .into_any_element()
    }

    fn edit_task_tags(&mut self, task_id: String, window: &mut Window, cx: &mut Context<Self>) {
        self.tasks.tags_editing = Some(task_id);
        // The box is made as it's drawn; typing goes to it from the start.
        cx.defer_in(window, |this, window, cx| {
            this.focus_task_tags(window, cx);
        });
        cx.notify();
    }

    fn render_tags_box(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        h_flex()
            .w_full()
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                if ev.keystroke.key == "escape" {
                    this.tasks.tags_editing = None;
                    this.forget_task_tags_box();
                    cx.notify();
                    cx.stop_propagation();
                }
            }))
            .child(self.render_task_tags(task, window, cx))
            .into_any_element()
    }

    /// What the + offers: every field the row above doesn't show.
    fn empty_field_rows(&self, task: &ProjectTask) -> Vec<MenuRow> {
        let fill = |field| {
            MenuAction::ProjectTask(TaskMenuAction::Fill(
                field,
                task.project_id.clone(),
                task.id.clone(),
            ))
        };
        let mut rows = Vec::new();
        if task.priority.is_none() {
            rows.push(MenuRow::submenu(
                "Priority",
                "flag",
                crate::task_row_menu::priority_rows(task),
            ));
        }
        if task.tags.is_empty() && self.task_workspace_on() {
            rows.push(MenuRow::item("Tags", "number", fill(EmptyField::Tags)));
        }
        if task.own_list().is_none() {
            rows.push(MenuRow::submenu("List", "tag", self.task_list_rows(task)));
        }
        if task.owner.is_none() {
            rows.push(MenuRow::submenu(
                "Owner",
                "person.2",
                crate::task_row_menu::owner_rows(task),
            ));
        }
        if task.work_kind.is_none() && !task.is_question() {
            rows.push(MenuRow::submenu(
                "Type",
                "checklist",
                crate::task_row_menu::type_rows(task),
            ));
        }
        rows.push(MenuRow::item("Link", "link", fill(EmptyField::Link)));
        rows
    }

    pub(crate) fn fill_task_field(
        &mut self,
        field: EmptyField,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match field {
            EmptyField::Tags => self.edit_task_tags(task.id.clone(), window, cx),
            EmptyField::Link => self.start_adding_task_link(task, window, cx),
        }
    }

    fn render_prop_list(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        if let Some((id, input, _)) = self
            .tasks
            .custom_list_input
            .as_ref()
            .filter(|(id, _, _)| id == &task.id)
        {
            let input = input.clone();
            let _ = id;
            let pid = task.project_id.clone();
            let tid = task.id.clone();
            h_flex()
                .w_full()
                .gap(px(5.))
                .items_center()
                .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                    if ev.keystroke.key == "escape" {
                        this.tasks.custom_list_input = None;
                        cx.notify();
                        cx.stop_propagation();
                    }
                }))
                .child(div().flex_1().min_w_0().child(Input::new(&input).small()))
                .child(
                    crate::highlights::tipped(
                        div()
                            .id("task-custom-list-save")
                            .role(Role::Button)
                            .px(px(6.))
                            .py(px(3.))
                            .rounded(px(5.))
                            .bg(style::button_fill(cx))
                            .cursor_pointer()
                            .text_size(px(style::size::SMALL))
                            .child("Set"),
                        "Save list name",
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.commit_custom_task_list(&pid, &tid, cx);
                        },
                    )),
                )
                .into_any_element()
        } else {
            let pid = task.project_id.clone();
            let tid = task.id.clone();
            let list = task.own_list().unwrap_or_default().to_owned();
            let dot = list_color(&list, cx);
            crate::highlights::tipped(
                h_flex()
                    .id("task-prop-list")
                    .role(Role::Button)
                    .gap(px(6.))
                    .items_center()
                    .px(px(7.))
                    .py(px(3.))
                    .rounded(px(5.))
                    .bg(style::chip_fill(cx))
                    .border_1()
                    .border_color(style::card_border(cx))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .text_size(px(style::size::SMALL))
                    .text_color(Self::chip_ink(task, "list", cx))
                    .child(
                        div()
                            .size(px(7.))
                            .rounded_full()
                            .border(px(1.5))
                            .border_color(dot),
                    )
                    .child(list),
                Self::chip_tip(task, "list", "Change this task's list"),
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let Some(task) = this.task_for(&pid, &tid) else {
                    return;
                };
                let rows = this.task_list_rows(&task);
                let at = ev.position();
                this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
            }))
            .into_any_element()
        }
    }

    fn render_prop_type(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let (type_symbol, type_label) = if task.is_question() {
            ("questionmark.circle", "Question")
        } else if let Some(wk) = task.work_kind {
            (wk.symbol(), wk.label())
        } else {
            ("checklist", "Task")
        };
        let type_task = task.clone();
        crate::highlights::tipped(
            h_flex()
                .id("task-prop-type")
                .role(Role::Button)
                .gap(px(5.))
                .items_center()
                .px(px(7.))
                .py(px(3.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .text_color(Self::chip_ink(task, "kind", cx))
                .child(
                    icons::symbol(type_symbol)
                        .with_size(px(11.))
                        .text_color(secondary),
                )
                .child(type_label),
            Self::chip_tip(task, "kind", "Change task type"),
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let rows = crate::task_row_menu::type_rows(&type_task);
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_status(
        &self,
        task: &ProjectTask,
        status: Status,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hover = style::hover_fill(cx);
        let status_task = task.clone();
        crate::highlights::tipped(
            h_flex()
                .id("task-prop-status")
                .role(Role::Button)
                .gap(px(6.))
                .items_center()
                .px(px(7.))
                .py(px(3.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .child(status_turning(status, cx))
                .child(status.heading()),
            "Change task status",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let rows = crate::task_row_menu::status_rows(&status_task);
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_priority(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        let priority_task = task.clone();
        crate::highlights::tipped(
            h_flex()
                .id("task-prop-priority")
                .role(Role::Button)
                .gap(px(5.))
                .items_center()
                .px(px(7.))
                .py(px(3.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .text_color(Self::chip_ink(task, "priority", cx))
                .when_some(task.priority, |el, p| {
                    el.child(
                        icons::symbol(p.symbol())
                            .with_size(px(11.))
                            .text_color(priority_color(p, cx)),
                    )
                    .child(p.label())
                }),
            Self::chip_tip(task, "priority", "Change priority"),
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let rows = crate::task_row_menu::priority_rows(&priority_task);
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_owner(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let hover = style::hover_fill(cx);
        let owner_task = task.clone();
        let owner_label = task
            .owner
            .as_ref()
            .map(|o| o.label().to_owned())
            .unwrap_or_default();
        crate::highlights::tipped(
            h_flex()
                .id("task-prop-owner")
                .role(Role::Button)
                .gap(px(5.))
                .items_center()
                .px(px(7.))
                .py(px(3.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .child(owner_label),
            "Change owner",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let rows = crate::task_row_menu::owner_rows(&owner_task);
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_due(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let day = inbox_priority::due_day(task.due.as_deref());
        let label = match (day, task.due.as_deref()) {
            (Some(d), _) => due_label(d, today()),
            (None, Some(raw)) => raw.to_owned(),
            (None, None) => "Add due date".to_owned(),
        };
        let has_due = task.due.is_some();
        let open_task = task.clone();
        let chip = crate::highlights::tipped(
            h_flex()
                .id("task-prop-due")
                .role(Role::Button)
                .gap(px(5.))
                .items_center()
                .px(px(7.))
                .py(px(3.))
                .rounded(px(5.))
                .bg(style::chip_fill(cx))
                .border_1()
                .border_color(style::card_border(cx))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .text_color(if has_due {
                    Self::chip_ink(task, "due", cx)
                } else {
                    faint
                })
                .child(
                    icons::symbol("calendar")
                        .with_size(px(11.))
                        .text_color(faint),
                )
                .child(label)
                .when(has_due, |el| {
                    let pid = task.project_id.clone();
                    let tid = task.id.clone();
                    el.child(
                        crate::highlights::tipped(
                            div()
                                .id("task-prop-due-clear")
                                .role(Role::Button)
                                .ml(px(2.))
                                .px(px(2.))
                                .rounded(px(3.))
                                .hover(move |s| s.bg(hover))
                                .child(icons::symbol("xmark").with_size(px(9.)).text_color(faint)),
                            "Clear the due date",
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| {
                                cx.stop_propagation();
                                this.set_task_due(&pid, &tid, None, cx);
                            },
                        )),
                    )
                }),
            if has_due {
                Self::chip_tip(task, "due", "Change the due date")
            } else {
                "Set a due date".to_owned()
            },
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            this.toggle_task_due_picker(&open_task, window, cx);
        }));
        let Some(picker) = self
            .tasks
            .due_picker
            .as_ref()
            .filter(|p| p.task_id == task.id)
        else {
            return chip.into_any_element();
        };
        let me = cx.entity().downgrade();
        let pid = task.project_id.clone();
        let tid = task.id.clone();
        let pick = move |day: Option<NaiveDate>, _: &mut Window, cx: &mut App| {
            me.update(cx, |this, cx| this.set_task_due(&pid, &tid, day, cx))
                .ok();
        };
        let close_tid = task.id.clone();
        let card = div()
            .id("task-due-picker")
            .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                if ev.keystroke.key == "escape" {
                    this.tasks.due_picker = None;
                    cx.notify();
                    cx.stop_propagation();
                }
            }))
            .on_mouse_down_out(cx.listener(move |this, _: &MouseDownEvent, _, cx| {
                if this.tasks.due_picker.take().is_some() {
                    this.tasks.due_closed_outside.note(&close_tid);
                    cx.notify();
                }
            }))
            .child(due_calendar::card(&picker.state, day, pick, cx));
        div()
            .relative()
            .child(chip)
            .child(crate::chips::under(24., card.into_any_element()))
            .into_any_element()
    }

    fn render_prop_links(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let link_color = style::link_text(cx);
        let mut links_col = v_flex().w_full().gap(px(4.));
        for (i, link) in task.links.iter().enumerate() {
            let url = link.url.clone();
            let label = link.label().to_owned();
            let rm_task = task.clone();
            links_col = links_col.child(
                h_flex()
                    .w_full()
                    .gap(px(5.))
                    .items_center()
                    .child(
                        crate::highlights::tipped(
                            h_flex()
                                .id(("task-link-open", i))
                                .role(Role::Button)
                                .flex_1()
                                .min_w_0()
                                .gap(px(5.))
                                .items_center()
                                .cursor_pointer()
                                .text_size(px(style::size::SMALL))
                                .text_color(link_color)
                                .hover(|s| s.underline())
                                .child(icons::symbol("link").with_size(px(10.)))
                                .child(div().min_w_0().truncate().child(label)),
                            url.clone(),
                        )
                        .on_click(move |_, _, cx| {
                            crate::open_gate::open_web(&url, cx);
                        }),
                    )
                    .child(
                        crate::highlights::tipped(
                            div()
                                .id(("task-link-remove", i))
                                .role(Role::Button)
                                .size(px(18.))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded(px(4.))
                                .cursor_pointer()
                                .text_color(faint)
                                .hover(move |s| s.bg(hover))
                                .child(icons::symbol("xmark").with_size(px(9.))),
                            "Remove link",
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| {
                                this.remove_task_link(&rm_task, i, cx);
                            },
                        )),
                    ),
            );
        }
        if let Some((_, input, _)) = self
            .tasks
            .link_input
            .as_ref()
            .filter(|(id, _, _)| id == &task.id)
        {
            let input = input.clone();
            let pid = task.project_id.clone();
            let tid = task.id.clone();
            links_col = links_col.child(
                h_flex()
                    .w_full()
                    .gap(px(5.))
                    .items_center()
                    .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                        if ev.keystroke.key == "escape" {
                            this.tasks.link_input = None;
                            cx.notify();
                            cx.stop_propagation();
                        }
                    }))
                    .child(div().flex_1().min_w_0().child(Input::new(&input).small()))
                    .child(
                        crate::highlights::tipped(
                            div()
                                .id("task-link-add-save")
                                .role(Role::Button)
                                .px(px(6.))
                                .py(px(3.))
                                .rounded(px(5.))
                                .bg(style::button_fill(cx))
                                .cursor_pointer()
                                .text_size(px(style::size::SMALL))
                                .child("Add"),
                            "Save link",
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, _, cx| {
                                this.commit_adding_task_link(&pid, &tid, cx);
                            },
                        )),
                    ),
            );
        } else {
            let link_task = task.clone();
            links_col = links_col.child(
                crate::highlights::tipped(
                    h_flex()
                        .id("task-prop-add-link")
                        .role(Role::Button)
                        .gap(px(4.))
                        .items_center()
                        .px(px(6.))
                        .py(px(2.))
                        .rounded(px(5.))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .text_size(px(style::size::SMALL))
                        .text_color(faint)
                        .child(icons::symbol("plus").with_size(px(10.)))
                        .child("Add link"),
                    "Attach an http(s) link to this task",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.start_adding_task_link(&link_task, window, cx);
                })),
            );
        }
        links_col.into_any_element()
    }

    fn render_drawer_resolution(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let answer = task
            .answer
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if !task.is_question() && answer.is_none() {
            return None;
        }
        let mut block = v_flex()
            .w_full()
            .gap(px(8.))
            .pb(px(14.))
            .border_b_1()
            .border_color(style::hairline(cx));
        if let Some(answer) = answer {
            block = block.child(
                div()
                    .w_full()
                    .text_size(px(style::size::DETAIL))
                    .line_height(px(17.))
                    .text_color(style::added_text(cx))
                    .child(format!("Resolution: {answer}")),
            );
        }
        if task.is_question() && !task.state.closed() {
            let input = self.ensure_page_answer_input(task, window, cx);
            let resolve_task = task.clone();
            let resolve_input = input.clone();
            let bg = style::needs_you(cx);
            let fg = style::text_on_fill(bg);
            block = block.child(
                h_flex()
                    .w_full()
                    .gap(px(6.))
                    .items_center()
                    .child(
                        crate::highlights::tipped_as(
                            div()
                                .id(SharedString::from(format!("drawer-ans-{}", task.id)))
                                .flex_1()
                                .min_w_0(),
                            "Optional resolution note; press Return to resolve",
                            Role::GenericContainer,
                        )
                        .child(Input::new(&input).small()),
                    )
                    .child(
                        crate::highlights::tipped(
                            div()
                                .id("drawer-resolve-btn")
                                .role(Role::Button)
                                .px(px(9.))
                                .py(px(4.))
                                .rounded(px(5.))
                                .bg(bg)
                                .text_color(fg)
                                .cursor_pointer()
                                .text_size(px(style::size::SMALL))
                                .font_semibold()
                                .child("Resolve"),
                            "Mark this question resolved with the note",
                        )
                        .on_click(cx.listener(
                            move |this, _: &ClickEvent, window, cx| {
                                let val = resolve_input.read(cx).value().to_string();
                                resolve_input.update(cx, |s, cx| s.set_value("", window, cx));
                                this.resolve_task(&resolve_task, Some(val), cx);
                            },
                        )),
                    ),
            );
        }
        Some(block.into_any_element())
    }

    fn render_drawer_description(
        &mut self,
        task: &ProjectTask,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let editing = self
            .tasks
            .details_edit
            .as_ref()
            .filter(|e| e.task_id == task.id)
            .map(|e| e.input.clone());
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let edit_task = task.clone();
        let pid = task.project_id.clone();
        let tid = task.id.clone();

        if let Some(input) = editing {
            v_flex()
                .w_full()
                .gap(px(8.))
                .items_end()
                .child(
                    div()
                        .w_full()
                        .min_h(px(90.))
                        .p(px(6.))
                        .rounded(px(6.))
                        .bg(style::primary_opacity(cx, 0.035))
                        .border_1()
                        .border_color(style::card_border(cx))
                        .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                            if ev.keystroke.key == "escape" {
                                this.cancel_task_details(cx);
                                cx.stop_propagation();
                            }
                        }))
                        .child(
                            crate::composer::bare_textarea(Textarea::new(&input))
                                .text_size(px(style::size::DETAIL))
                                .line_height(px(18.)),
                        ),
                )
                .child(
                    h_flex()
                        .gap(px(6.))
                        .child(
                            crate::highlights::tipped(
                                div()
                                    .id("task-desc-cancel")
                                    .role(Role::Button)
                                    .px(px(8.))
                                    .py(px(4.))
                                    .rounded(px(5.))
                                    .bg(style::button_fill(cx))
                                    .cursor_pointer()
                                    .text_size(px(style::size::SMALL))
                                    .child("Cancel"),
                                "Discard description changes (Esc)",
                            )
                            .on_click(cx.listener(
                                |this, _: &ClickEvent, _, cx| {
                                    this.cancel_task_details(cx);
                                },
                            )),
                        )
                        .child(
                            crate::highlights::tipped(
                                div()
                                    .id("task-desc-save")
                                    .role(Role::Button)
                                    .px(px(8.))
                                    .py(px(4.))
                                    .rounded(px(5.))
                                    .bg(style::accent(cx))
                                    .text_color(style::text_on_fill(style::accent(cx)))
                                    .cursor_pointer()
                                    .text_size(px(style::size::SMALL))
                                    .font_semibold()
                                    .child("Save"),
                                "Save description (⌘Return)",
                            )
                            .on_click(cx.listener(
                                move |this, _: &ClickEvent, _, cx| {
                                    this.commit_task_details(&pid, &tid, cx);
                                },
                            )),
                        ),
                )
                .into_any_element()
        } else if let Some(details) = task
            .details
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            crate::highlights::tipped(
                div()
                    .id(SharedString::from(format!("task-desc-body-{}", task.id)))
                    .role(Role::Button)
                    .w_full()
                    // Lines up with the title; the hover shows it's editable.
                    .mx(px(-6.))
                    .px(px(6.))
                    .py(px(4.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .text_size(px(style::size::DETAIL))
                    .line_height(px(18.))
                    .child(details.to_owned()),
                "Click to edit description",
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.start_editing_task_details(&edit_task, window, cx);
            }))
            .into_any_element()
        } else {
            crate::highlights::tipped(
                div()
                    .id(SharedString::from(format!("task-desc-empty-{}", task.id)))
                    .role(Role::Button)
                    .w_full()
                    .mx(px(-6.))
                    .px(px(6.))
                    .py(px(4.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .text_size(px(style::size::DETAIL))
                    .text_color(faint)
                    .child("Add description…"),
                "Click to add a description",
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.start_editing_task_details(&edit_task, window, cx);
            }))
            .into_any_element()
        }
    }

    fn render_drawer_subtasks(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let kids: Vec<ProjectTask> =
            subtasks_of(self.storage_tasks_for(&task.project_id), &task.id)
                .into_iter()
                .cloned()
                .collect();
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let input = self.ensure_subtask_input(task, window, cx);

        let mut col = v_flex().w_full().gap(px(6.)).when(!kids.is_empty(), |el| {
            el.child(
                h_flex()
                    .gap(px(6.))
                    .items_center()
                    .text_size(px(style::size::SMALL))
                    .child(
                        div()
                            .font_semibold()
                            .text_color(secondary)
                            .child("Subtasks"),
                    )
                    .child(div().text_color(faint).child(kids.len().to_string())),
            )
        });

        for kid in kids {
            let kid_standing = self.task_standing(&kid);
            let tick_kid = kid.clone();
            let open_pid = kid.project_id.clone();
            let open_id = kid.id.clone();
            let closed = kid.state.closed();
            col = col.child(
                crate::highlights::tipped(
                    h_flex()
                        .id(SharedString::from(format!("drawer-subtask-{}", kid.id)))
                        .role(Role::Button)
                        .w_full()
                        .gap(px(7.))
                        .items_center()
                        .px(px(6.))
                        .py(px(5.))
                        .rounded(px(5.))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .child(
                            crate::highlights::tipped(
                                div()
                                    .id(SharedString::from(format!("drawer-subtick-{}", kid.id)))
                                    .flex_none()
                                    .cursor_pointer()
                                    .child(status_turning(kid_standing.status, cx)),
                                if closed {
                                    "Open subtask again"
                                } else {
                                    "Mark subtask done"
                                },
                            )
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(
                                move |this, _: &ClickEvent, _, cx| {
                                    cx.stop_propagation();
                                    if tick_kid.state.closed() {
                                        this.reopen_task(&tick_kid, cx);
                                    } else {
                                        this.resolve_task(&tick_kid, None, cx);
                                    }
                                },
                            )),
                        )
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(style::size::DETAIL))
                                .when(closed, |s| s.text_color(faint).line_through())
                                .child(kid.title.clone()),
                        )
                        .when(kid_standing.needs_you, |el| {
                            el.child(needs_you_badge(&kid.id, cx))
                        })
                        .child(
                            div()
                                .flex_none()
                                .text_size(px(style::size::SMALL))
                                .text_color(status_color(kid_standing.status, cx))
                                .child(format!("#{}", kid.number)),
                        ),
                    format!("Open subtask #{}", kid.number),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.select_project_task(&open_pid, Some(open_id.clone()), cx);
                })),
            );
        }

        col.child(
            crate::highlights::tipped_as(
                div().id(SharedString::from(format!(
                    "drawer-subtask-new-{}",
                    task.id
                ))),
                "Add a subtask: type it and press Return",
                Role::GenericContainer,
            )
            .child(Input::new(&input).small()),
        )
        .into_any_element()
    }
}
