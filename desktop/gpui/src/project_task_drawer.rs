//! Slide-over Linear-style inspector drawer for a selected `ProjectTask`.
//! Opened beside the project page or coordinator Tasks tab when clicking any
//! task row or board card.
use crate::app::Threadbear;
use crate::icons;
use crate::project_tasks::{
    list_color, priority_color, status_color, status_icon, TaskDetailsEdit, TaskMenuAction,
    TaskTitleEdit,
};
use crate::sidebar::{MenuAction, MenuRow};
use crate::style::{self, px};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map, Value};
use threadbear_core::project_tasks::{
    lists_in, subtasks_of, Owner, Priority, ProjectTask, State, TaskLink, ThreadLive, WorkKind,
};

const LIST_PRESETS: [&str; 4] = ["Backlog", "Milestone 1", "Milestone 2", "Ideas"];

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

    fn start_editing_task_due(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let current = task.due.clone().unwrap_or_default();
        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("YYYY-MM-DD")
                .default_value(current)
        });
        let pid = task.project_id.clone();
        let tid = task.id.clone();
        let sub = cx.subscribe_in(&input, window, move |this, _, ev: &InputEvent, _, cx| {
            if let InputEvent::PressEnter { .. } = ev {
                this.commit_task_due(&pid, &tid, cx);
            }
        });
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
        self.tasks.due_input = Some((task.id.clone(), input, sub));
        cx.notify();
    }

    fn commit_task_due(&mut self, project_id: &str, task_id: &str, cx: &mut Context<Self>) {
        let Some((id, input, _)) = self.tasks.due_input.take() else {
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
        let status = self.task_status(&task);
        let closed = task.state.closed();
        let discussing = self.is_discussing_task(&task.id);
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let removed_color = style::removed_text(cx);

        let complete_task = task.clone();
        let discuss_task = task.clone();
        let discuss_pid = task.project_id.clone();
        let drop_task = task.clone();
        let close_pid = project_id.to_owned();

        let fg = cx.theme().foreground;
        let top_bar = h_flex()
            .flex_none()
            .w_full()
            .h(px(42.))
            .px(px(14.))
            .gap(px(6.))
            .items_center()
            .border_b_1()
            .border_color(style::hairline(cx))
            .child(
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
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if complete_task.state.closed() {
                        this.set_task_state(&complete_task, State::Todo, cx);
                    } else {
                        this.resolve_task(&complete_task, None, cx);
                    }
                })),
            )
            .child(
                crate::highlights::tipped(
                    div()
                        .id("task-drawer-start-thread")
                        .role(Role::Button)
                        .size(px(26.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .border_1()
                        .border_color(style::card_border(cx))
                        .bg(style::button_fill(cx))
                        .when(!discussing, |s| {
                            s.cursor_pointer().hover(move |s| s.bg(hover))
                        })
                        .when(discussing, |s| s.opacity(0.5))
                        .child(
                            icons::symbol("bubble.left.and.bubble.right")
                                .with_size(px(12.))
                                .text_color(secondary),
                        ),
                    format!("Start a thread for #{}", task.number),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.discuss_project_task(&discuss_pid, &discuss_task, window, cx);
                })),
            )
            .child(div().flex_1())
            .when(!closed, |bar| {
                bar.child(
                    crate::highlights::tipped(
                        div()
                            .id("task-drawer-drop")
                            .role(Role::Button)
                            .size(px(26.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.))
                            .cursor_pointer()
                            .text_color(faint)
                            .hover(move |s| s.bg(hover).text_color(removed_color))
                            .child(icons::symbol("trash").with_size(px(12.))),
                        if task.is_question() {
                            "Drop this question"
                        } else {
                            "Drop this task"
                        },
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.drop_task(&drop_task, cx);
                        },
                    )),
                )
            })
            .child(
                crate::highlights::tipped(
                    div()
                        .id("task-drawer-close")
                        .role(Role::Button)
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

        // Linear-style properties table
        let props = self.render_drawer_properties(&task, status, window, cx);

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
                    .child(props)
                    .children(resolution_block)
                    .child(desc_block)
                    .child(subtasks_block),
            );

        Some(
            v_flex()
                .id("project-task-drawer")
                .size_full()
                .bg(cx.theme().background)
                .child(top_bar)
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

    fn render_drawer_properties(
        &mut self,
        task: &ProjectTask,
        status: threadbear_core::project_tasks::Status,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let _ = window;
        let secondary = style::secondary_text(cx);
        let prop_row = |label: &'static str, value: AnyElement| {
            h_flex()
                .w_full()
                .items_start()
                .gap(px(8.))
                .child(
                    div()
                        .flex_none()
                        .w(px(74.))
                        .pt(px(3.))
                        .text_size(px(style::size::SMALL))
                        .text_color(secondary)
                        .child(label),
                )
                .child(h_flex().flex_1().min_w_0().items_center().child(value))
        };

        v_flex()
            .w_full()
            .gap(px(8.))
            .pb(px(14.))
            .border_b_1()
            .border_color(style::hairline(cx))
            .child(prop_row("List", self.render_prop_list(task, cx)))
            .child(prop_row("Type", self.render_prop_type(task, cx)))
            .child(prop_row(
                "Status",
                self.render_prop_status(task, status, cx),
            ))
            .child(prop_row("Priority", self.render_prop_priority(task, cx)))
            .child(prop_row("Owner", self.render_prop_owner(task, cx)))
            .child(prop_row("Threads", self.render_prop_threads(task, cx)))
            .child(prop_row("Due date", self.render_prop_due(task, cx)))
            .child(prop_row("Links", self.render_prop_links(task, cx)))
            .into_any_element()
    }

    fn render_prop_list(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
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
            let existing_lists = lists_in(self.tasks_for(&task.project_id));
            let mut choices: Vec<String> = existing_lists;
            for preset in LIST_PRESETS {
                if !choices.iter().any(|c| c.eq_ignore_ascii_case(preset)) {
                    choices.push(preset.to_owned());
                }
            }
            let current_list = task.list.clone();
            let chip_label = current_list.clone().unwrap_or_else(|| "None".to_owned());
            let chip_dot = current_list.as_deref().map(|l| list_color(l, cx));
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
                    .text_color(if current_list.is_some() {
                        cx.theme().foreground
                    } else {
                        faint
                    })
                    .when_some(chip_dot, |el, color| {
                        el.child(
                            div()
                                .size(px(7.))
                                .rounded_full()
                                .border(px(1.5))
                                .border_color(color),
                        )
                    })
                    .child(chip_label),
                "Change this task's list",
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let mut rows: Vec<MenuRow> = choices
                    .iter()
                    .map(|name| {
                        MenuRow::item(
                            name.clone(),
                            "tag",
                            MenuAction::ProjectTask(TaskMenuAction::SetList {
                                project_id: pid.clone(),
                                task_id: tid.clone(),
                                list: Some(name.clone()),
                            }),
                        )
                    })
                    .collect();
                rows.push(MenuRow::separator());
                rows.push(MenuRow::item(
                    "New list…",
                    "plus",
                    MenuAction::ProjectTask(TaskMenuAction::PromptCustomList {
                        project_id: pid.clone(),
                        task_id: tid.clone(),
                    }),
                ));
                if current_list.is_some() {
                    rows.push(MenuRow::item(
                        "Clear list",
                        "xmark",
                        MenuAction::ProjectTask(TaskMenuAction::SetList {
                            project_id: pid.clone(),
                            task_id: tid.clone(),
                            list: None,
                        }),
                    ));
                }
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
        let pid_type = task.project_id.clone();
        let tid_type = task.id.clone();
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
                .child(
                    icons::symbol(type_symbol)
                        .with_size(px(11.))
                        .text_color(secondary),
                )
                .child(type_label),
            "Change task type",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let mut rows: Vec<MenuRow> = WorkKind::ALL
                .iter()
                .map(|&wk| {
                    MenuRow::item(
                        wk.label(),
                        wk.symbol(),
                        MenuAction::ProjectTask(TaskMenuAction::SetWorkKind {
                            project_id: pid_type.clone(),
                            task_id: tid_type.clone(),
                            kind: Some(wk),
                            is_question: false,
                        }),
                    )
                })
                .collect();
            rows.push(MenuRow::item(
                "Task",
                "checklist",
                MenuAction::ProjectTask(TaskMenuAction::SetWorkKind {
                    project_id: pid_type.clone(),
                    task_id: tid_type.clone(),
                    kind: None,
                    is_question: false,
                }),
            ));
            rows.push(MenuRow::separator());
            rows.push(MenuRow::item(
                "Question",
                "questionmark.circle",
                MenuAction::ProjectTask(TaskMenuAction::SetWorkKind {
                    project_id: pid_type.clone(),
                    task_id: tid_type.clone(),
                    kind: None,
                    is_question: true,
                }),
            ));
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_status(
        &self,
        task: &ProjectTask,
        status: threadbear_core::project_tasks::Status,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hover = style::hover_fill(cx);
        let pid_st = task.project_id.clone();
        let tid_st = task.id.clone();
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
                .child(status_icon(status, cx))
                .child(status.heading()),
            "Change task status",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let choices = [
                (State::Todo, "To do", "circle"),
                (State::Doing, "In progress", "task.progress"),
                (State::Waiting, "Waiting", "circle.dashed"),
                (State::Done, "Done", "checkmark.circle.fill"),
                (State::Dropped, "Dropped", "minus.circle"),
            ];
            let rows = choices
                .into_iter()
                .map(|(state, label, sym)| {
                    MenuRow::item(
                        label,
                        sym,
                        MenuAction::ProjectTask(TaskMenuAction::SetState {
                            project_id: pid_st.clone(),
                            task_id: tid_st.clone(),
                            state,
                        }),
                    )
                })
                .collect();
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_priority(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let pid_pri = task.project_id.clone();
        let tid_pri = task.id.clone();
        let has_pri = task.priority.is_some();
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
                .text_color(if has_pri {
                    cx.theme().foreground
                } else {
                    faint
                })
                .when_some(task.priority, |el, p| {
                    el.child(
                        icons::symbol(p.symbol())
                            .with_size(px(11.))
                            .text_color(priority_color(p, cx)),
                    )
                    .child(p.label())
                })
                .when(!has_pri, |el| el.child("None")),
            "Change priority",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let mut rows: Vec<MenuRow> = Priority::ALL
                .iter()
                .map(|&p| {
                    MenuRow::item(
                        p.label(),
                        p.symbol(),
                        MenuAction::ProjectTask(TaskMenuAction::SetPriority {
                            project_id: pid_pri.clone(),
                            task_id: tid_pri.clone(),
                            priority: Some(p),
                        }),
                    )
                })
                .collect();
            if has_pri {
                rows.push(MenuRow::separator());
                rows.push(MenuRow::item(
                    "None",
                    "minus",
                    MenuAction::ProjectTask(TaskMenuAction::SetPriority {
                        project_id: pid_pri.clone(),
                        task_id: tid_pri.clone(),
                        priority: None,
                    }),
                ));
            }
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_owner(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let pid_own = task.project_id.clone();
        let tid_own = task.id.clone();
        let owner_label = task
            .owner
            .as_ref()
            .map(|o| o.label().to_owned())
            .unwrap_or_else(|| "Unassigned".to_owned());
        let has_owner = task.owner.is_some();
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
                .text_color(if has_owner {
                    cx.theme().foreground
                } else {
                    faint
                })
                .child(owner_label),
            "Change owner",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let rows = vec![
                MenuRow::item(
                    "You",
                    "person.2",
                    MenuAction::ProjectTask(TaskMenuAction::SetOwner {
                        project_id: pid_own.clone(),
                        task_id: tid_own.clone(),
                        owner: Some(Owner::You),
                    }),
                ),
                MenuRow::item(
                    "Agent",
                    "sparkles",
                    MenuAction::ProjectTask(TaskMenuAction::SetOwner {
                        project_id: pid_own.clone(),
                        task_id: tid_own.clone(),
                        owner: Some(Owner::Agent),
                    }),
                ),
                MenuRow::separator(),
                MenuRow::item(
                    "Unassigned",
                    "minus",
                    MenuAction::ProjectTask(TaskMenuAction::SetOwner {
                        project_id: pid_own.clone(),
                        task_id: tid_own.clone(),
                        owner: None,
                    }),
                ),
            ];
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    fn render_prop_threads(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let link_color = style::link_text(cx);
        let mut threads_wrap = h_flex().flex_wrap().gap(px(5.)).items_center();
        for (i, tid) in task.thread_ids.iter().enumerate() {
            let Some(summary) = self.threads.get(tid) else {
                continue;
            };
            let title = if summary.title.is_empty() {
                "Untitled".to_owned()
            } else {
                summary.title.clone()
            };
            let live = self.task_thread_live(tid).unwrap_or(ThreadLive::Idle);
            let dot_color = match live {
                ThreadLive::NeedsYou => style::needs_you(cx),
                ThreadLive::Running => style::status_progress(cx),
                ThreadLive::Idle => faint,
            };
            let open_id = tid.clone();
            threads_wrap = threads_wrap.child(
                crate::highlights::tipped(
                    h_flex()
                        .id(("task-drawer-thread", i))
                        .role(Role::Button)
                        .gap(px(5.))
                        .items_center()
                        .max_w(px(180.))
                        .px(px(7.))
                        .py(px(3.))
                        .rounded(px(5.))
                        .bg(style::chip_fill(cx))
                        .border_1()
                        .border_color(style::card_border(cx))
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover))
                        .child(div().flex_none().size(px(6.)).rounded_full().bg(dot_color))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(style::size::SMALL))
                                .text_color(link_color)
                                .child(title.clone()),
                        ),
                    format!("Open {title}"),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.open_thread_from_page(open_id.clone(), window, cx);
                })),
            );
        }
        let spawn_task = task.clone();
        let spawn_pid = task.project_id.clone();
        threads_wrap = threads_wrap.child(
            crate::highlights::tipped(
                div()
                    .id("task-prop-add-thread")
                    .role(Role::Button)
                    .size(px(22.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(5.))
                    .bg(style::chip_fill(cx))
                    .border_1()
                    .border_color(style::card_border(cx))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .child(
                        icons::symbol("plus")
                            .with_size(px(10.))
                            .text_color(secondary),
                    ),
                format!("Start a linked thread for #{}", task.number),
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.discuss_project_task(&spawn_pid, &spawn_task, window, cx);
            })),
        );
        threads_wrap.into_any_element()
    }

    fn render_prop_due(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        if let Some((_, input, _)) = self
            .tasks
            .due_input
            .as_ref()
            .filter(|(id, _, _)| id == &task.id)
        {
            let input = input.clone();
            let pid = task.project_id.clone();
            let tid = task.id.clone();
            h_flex()
                .w_full()
                .gap(px(5.))
                .items_center()
                .capture_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                    if ev.keystroke.key == "escape" {
                        this.tasks.due_input = None;
                        cx.notify();
                        cx.stop_propagation();
                    }
                }))
                .child(div().flex_1().min_w_0().child(Input::new(&input).small()))
                .child(
                    crate::highlights::tipped(
                        div()
                            .id("task-due-save")
                            .role(Role::Button)
                            .px(px(6.))
                            .py(px(3.))
                            .rounded(px(5.))
                            .bg(style::button_fill(cx))
                            .cursor_pointer()
                            .text_size(px(style::size::SMALL))
                            .child("Set"),
                        "Save due date",
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.commit_task_due(&pid, &tid, cx);
                        },
                    )),
                )
                .into_any_element()
        } else {
            let due_task = task.clone();
            let due_text = task
                .due
                .as_deref()
                .map(|d| d.split('T').next().unwrap_or(d).to_owned())
                .unwrap_or_else(|| "Set date".to_owned());
            let has_due = task.due.is_some();
            crate::highlights::tipped(
                h_flex()
                    .id("task-prop-due")
                    .role(Role::Button)
                    .gap(px(5.))
                    .items_center()
                    .px(px(7.))
                    .py(px(3.))
                    .rounded(px(5.))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover))
                    .text_size(px(style::size::SMALL))
                    .text_color(if has_due {
                        cx.theme().foreground
                    } else {
                        faint
                    })
                    .child(
                        icons::symbol("calendar")
                            .with_size(px(11.))
                            .text_color(faint),
                    )
                    .child(due_text),
                "Set or clear due date",
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.start_editing_task_due(&due_task, window, cx);
            }))
            .into_any_element()
        }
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
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let edit_task = task.clone();
        let pid = task.project_id.clone();
        let tid = task.id.clone();

        let header = h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(px(style::size::SMALL))
                    .font_semibold()
                    .text_color(secondary)
                    .child("Description"),
            )
            .when(editing.is_none(), |bar| {
                let edit_btn_task = edit_task.clone();
                bar.child(
                    crate::highlights::tipped(
                        div()
                            .id("task-desc-edit-btn")
                            .role(Role::Button)
                            .px(px(6.))
                            .py(px(2.))
                            .rounded(px(4.))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover))
                            .text_size(px(style::size::SMALL))
                            .text_color(faint)
                            .child("Edit"),
                        "Edit description",
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, window, cx| {
                            this.start_editing_task_details(&edit_btn_task, window, cx);
                        },
                    )),
                )
            });

        let content: AnyElement = if let Some(input) = editing {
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
                    .p(px(10.))
                    .rounded(px(6.))
                    .bg(style::primary_opacity(cx, 0.03))
                    .border_1()
                    .border_color(style::hairline(cx))
                    .cursor_pointer()
                    .text_size(px(style::size::DETAIL))
                    .line_height(px(18.))
                    .text_color(secondary)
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
                    .p(px(10.))
                    .rounded(px(6.))
                    .bg(style::primary_opacity(cx, 0.02))
                    .border_1()
                    .border_color(style::hairline(cx))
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
        };

        v_flex()
            .w_full()
            .gap(px(8.))
            .pb(px(14.))
            .border_b_1()
            .border_color(style::hairline(cx))
            .child(header)
            .child(content)
            .into_any_element()
    }

    fn render_drawer_subtasks(
        &mut self,
        task: &ProjectTask,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let kids: Vec<ProjectTask> = subtasks_of(self.tasks_for(&task.project_id), &task.id)
            .into_iter()
            .cloned()
            .collect();
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        let hover = style::hover_fill(cx);
        let input = self.ensure_subtask_input(task, window, cx);

        let mut col = v_flex().w_full().gap(px(6.)).child(
            h_flex()
                .gap(px(6.))
                .items_center()
                .child(
                    div()
                        .text_size(px(style::size::SMALL))
                        .font_semibold()
                        .text_color(secondary)
                        .child("Subtasks"),
                )
                .when(!kids.is_empty(), |el| {
                    el.child(
                        div()
                            .text_size(px(style::size::SMALL))
                            .text_color(faint)
                            .child(kids.len().to_string()),
                    )
                }),
        );

        for kid in kids {
            let kid_status = self.task_status(&kid);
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
                                    .child(status_icon(kid_status, cx)),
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
                                        this.set_task_state(&tick_kid, State::Todo, cx);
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
                        .child(
                            div()
                                .flex_none()
                                .text_size(px(style::size::SMALL))
                                .text_color(status_color(kid_status, cx))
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
