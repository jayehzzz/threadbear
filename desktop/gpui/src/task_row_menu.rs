//! The right-click menu on a task's row (the Tasks page, a project's Tasks
//! list and its board), and the field pickers it shares with the task
//! drawer's chips, so a field changes the same way from either place.
use crate::app::Threadbear;
use crate::project_tasks::TaskMenuAction;
use crate::sidebar::{MenuAction, MenuRow};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::WindowExt as _;
use gpui_kit::*;
use serde_json::json;
use std::collections::HashSet;
use threadbear_core::project_tasks::{
    lists_in, status_of_list, Owner, Priority, ProjectTask, Status, StatusGroup, WorkKind,
};

pub(crate) const LIST_PRESETS: [&str; 3] = ["Milestone 1", "Milestone 2", "Ideas"];

fn act(action: TaskMenuAction) -> MenuAction {
    MenuAction::ProjectTask(action)
}

/// The Status picker: every status under its group, the task's own ticked
/// (as it's set, whatever a running thread makes it show).
pub(crate) fn status_rows(task: &ProjectTask) -> Vec<MenuRow> {
    let now = task.standing(|_| None).status;
    StatusGroup::ALL
        .iter()
        .flat_map(|group| {
            let rows = group.statuses().iter().map(|&status| {
                MenuRow::item(
                    status.heading(),
                    status.symbol(),
                    act(TaskMenuAction::SetStatus {
                        project_id: task.project_id.clone(),
                        task_id: task.id.clone(),
                        status,
                    }),
                )
                .checked(now == status)
            });
            std::iter::once(MenuRow::heading(group.heading())).chain(rows)
        })
        .collect()
}

/// The Priority picker, with None once one is set.
pub(crate) fn priority_rows(task: &ProjectTask) -> Vec<MenuRow> {
    let set = |priority: Option<Priority>| {
        act(TaskMenuAction::SetPriority {
            project_id: task.project_id.clone(),
            task_id: task.id.clone(),
            priority,
        })
    };
    let mut rows: Vec<MenuRow> = Priority::ALL
        .iter()
        .map(|&p| {
            MenuRow::item(p.label(), p.symbol(), set(Some(p))).checked(task.priority == Some(p))
        })
        .collect();
    if task.priority.is_some() {
        rows.push(MenuRow::separator());
        rows.push(MenuRow::item("None", "minus", set(None)));
    }
    rows
}

/// The Type picker: the kinds of work, plain Task, then Question.
pub(crate) fn type_rows(task: &ProjectTask) -> Vec<MenuRow> {
    let set = |kind: Option<WorkKind>, is_question: bool| {
        act(TaskMenuAction::SetWorkKind {
            project_id: task.project_id.clone(),
            task_id: task.id.clone(),
            kind,
            is_question,
        })
    };
    let question = task.is_question();
    let mut rows: Vec<MenuRow> = WorkKind::ALL
        .iter()
        .map(|&wk| {
            MenuRow::item(wk.label(), wk.symbol(), set(Some(wk), false))
                .checked(!question && task.work_kind == Some(wk))
        })
        .collect();
    rows.push(
        MenuRow::item("Task", "checklist", set(None, false))
            .checked(!question && task.work_kind.is_none()),
    );
    rows.push(MenuRow::separator());
    rows.push(MenuRow::item("Question", "questionmark.circle", set(None, true)).checked(question));
    rows
}

/// The Owner picker.
pub(crate) fn owner_rows(task: &ProjectTask) -> Vec<MenuRow> {
    let set = |owner: Option<Owner>| {
        act(TaskMenuAction::SetOwner {
            project_id: task.project_id.clone(),
            task_id: task.id.clone(),
            owner,
        })
    };
    let is_you = matches!(task.owner, Some(Owner::You));
    let is_agent = matches!(task.owner, Some(Owner::Agent | Owner::Other));
    vec![
        MenuRow::item("You", "person.2", set(Some(Owner::You))).checked(is_you),
        MenuRow::item("Agent", "sparkles", set(Some(Owner::Agent))).checked(is_agent),
        MenuRow::separator(),
        MenuRow::item("Unassigned", "minus", set(None)).checked(task.owner.is_none()),
    ]
}

impl Threadbear {
    /// The List picker: the project's lists and the presets, New list…, and
    /// Clear list once one is set. Backlog and Up next are statuses.
    pub(crate) fn task_list_rows(&self, task: &ProjectTask) -> Vec<MenuRow> {
        let mut choices = lists_in(self.tasks_for(&task.project_id));
        for preset in LIST_PRESETS {
            if !choices.iter().any(|c| c.eq_ignore_ascii_case(preset)) {
                choices.push(preset.to_owned());
            }
        }
        let set = |list: Option<String>| {
            act(TaskMenuAction::SetList {
                project_id: task.project_id.clone(),
                task_id: task.id.clone(),
                list,
            })
        };
        let mut rows: Vec<MenuRow> = choices
            .into_iter()
            .map(|name| {
                let on = task.list.as_deref() == Some(name.as_str());
                MenuRow::item(name.clone(), "tag", set(Some(name))).checked(on)
            })
            .collect();
        rows.push(MenuRow::separator());
        rows.push(MenuRow::item(
            "New list…",
            "plus",
            act(TaskMenuAction::PromptCustomList {
                project_id: task.project_id.clone(),
                task_id: task.id.clone(),
            }),
        ));
        if task.own_list().is_some() {
            rows.push(MenuRow::item("Clear list", "xmark", set(None)));
        }
        rows
    }

    /// The Projects picker: each live project (and any archived one the task
    /// is in), ticked when the task is in it.
    pub(crate) fn task_membership_rows(&self, task: &ProjectTask) -> Vec<MenuRow> {
        let members = task.memberships();
        self.projects
            .list
            .iter()
            .filter(|p| !p.archived || members.contains(&p.id))
            .map(|p| {
                MenuRow::item(
                    p.title.clone(),
                    if members.contains(&p.id) {
                        "checkmark"
                    } else {
                        "folder"
                    },
                    act(TaskMenuAction::ToggleProject {
                        project_id: task.project_id.clone(),
                        task_id: task.id.clone(),
                        member: p.id.clone(),
                    }),
                )
            })
            .collect()
    }

    /// Everything a task’s row offers on a right-click: open it, start it in
    /// the background, draft a thread, tick it, each field the drawer has,
    /// copy, and Delete… (for good, after asking; Status › Dropped and the
    /// row's × only drop).
    pub(crate) fn task_row_menu(&self, task: &ProjectTask) -> Vec<MenuRow> {
        let ids = || (task.project_id.clone(), task.id.clone());
        let closed = task.state.closed();
        let (pid, tid) = ids();
        let mut rows = vec![MenuRow::item(
            "Open",
            "sidebar.right",
            act(TaskMenuAction::OpenRow {
                project_id: pid,
                task_id: tid,
            }),
        )];
        if !closed {
            let (pid, tid) = ids();
            let start = MenuRow::item(
                "Start work on it",
                "play",
                act(TaskMenuAction::Start {
                    project_id: pid,
                    task_id: tid,
                }),
            );
            rows.push(if self.can_start_task(task) {
                start
            } else {
                start.disabled()
            });
        }
        let (pid, tid) = ids();
        let thread = MenuRow::item(
            if self.task_workspace_on() {
                "Draft a thread for it"
            } else {
                "Start a thread for it"
            },
            "bubble.left.and.bubble.right",
            act(TaskMenuAction::Discuss {
                project_id: pid,
                task_id: tid,
            }),
        );
        rows.push(if self.tasks.discussing.is_some() {
            thread.disabled()
        } else {
            thread
        });
        let (pid, tid) = ids();
        rows.push(MenuRow::item(
            if closed {
                "Open it again"
            } else if task.is_question() {
                "Mark it settled"
            } else {
                "Mark done"
            },
            if closed {
                "arrow.uturn.backward"
            } else {
                "checkmark.circle.fill"
            },
            act(TaskMenuAction::SetStatus {
                project_id: pid,
                task_id: tid,
                status: if closed {
                    // Where it was filed, as its tick does (`reopen_task`).
                    task.list
                        .as_deref()
                        .and_then(status_of_list)
                        .unwrap_or(Status::Todo)
                } else {
                    Status::Done
                },
            }),
        ));
        rows.push(MenuRow::separator());
        rows.push(MenuRow::submenu("Status", "task.todo", status_rows(task)));
        rows.push(MenuRow::submenu("Priority", "flag", priority_rows(task)));
        rows.push(MenuRow::submenu("List", "tag", self.task_list_rows(task)));
        let projects = self.task_membership_rows(task);
        if !projects.is_empty() {
            rows.push(MenuRow::submenu("Projects", "folder", projects));
        }
        rows.push(MenuRow::submenu("Owner", "person.2", owner_rows(task)));
        rows.push(MenuRow::submenu("Type", "checklist", type_rows(task)));
        rows.push(MenuRow::separator());
        rows.push(MenuRow::item(
            "Copy title",
            "doc.on.doc",
            act(TaskMenuAction::Copy(task.title.clone())),
        ));
        rows.push(MenuRow::item(
            format!("Copy #{}", task.number),
            "number",
            act(TaskMenuAction::Copy(format!("#{}", task.number))),
        ));
        let (pid, tid) = ids();
        rows.push(MenuRow::separator());
        rows.push(MenuRow::item(
            "Delete…",
            "trash",
            act(TaskMenuAction::Delete {
                project_id: pid,
                task_id: tid,
            }),
        ));
        rows
    }

    /// Opens a task row's right-click menu, owning the press so the dock
    /// panel's own menu (Hide Title, Open in New Window) stays shut.
    pub(crate) fn open_task_row_menu(
        &mut self,
        project_id: &str,
        task_id: &str,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.stop_propagation();
        if task_id.starts_with("pending:") {
            return;
        }
        let Some(task) = self.task_for(project_id, task_id) else {
            return;
        };
        let rows = self.task_row_menu(&task);
        self.open_menu(None, rows, position, false, window, cx);
    }

    /// The task and everything under it, here and in the order the runner
    /// would remove them (`tasks.delete` takes the subtasks too).
    fn task_and_descendants(&self, task: &ProjectTask) -> Vec<ProjectTask> {
        let all = self.storage_tasks_for(&task.project_id);
        let mut out = vec![task.clone()];
        let mut seen = HashSet::from([task.id.clone()]);
        let mut at = 0;
        while at < out.len() {
            let parent = out[at].id.clone();
            for t in all {
                if t.parent_id.as_deref() == Some(parent.as_str()) && seen.insert(t.id.clone()) {
                    out.push(t.clone());
                }
            }
            at += 1;
        }
        out
    }

    /// Asks first: deleting is for good, subtasks, comments and history too.
    pub(crate) fn ask_delete_task(
        &mut self,
        project_id: &str,
        task_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(task) = self.task_for(project_id, task_id) else {
            return;
        };
        let under = self.task_and_descendants(&task).len() - 1;
        let title = format!("Delete \u{201C}{}\u{201D}?", task.title);
        let description = match under {
            0 => "It's gone for good, with its comments and history. This can't be undone.".to_owned(),
            1 => "It's gone for good, with its subtask and their comments and history. This can't be undone.".to_owned(),
            n => format!("It's gone for good, with its {n} subtasks and their comments and history. This can't be undone."),
        };
        let (entity, pid, tid) = (
            cx.entity().downgrade(),
            project_id.to_owned(),
            task_id.to_owned(),
        );
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (entity, pid, tid) = (entity.clone(), pid.clone(), tid.clone());
            alert
                .title(title.clone())
                .description(description.clone())
                .button_props(
                    DialogButtonProps::default()
                        .ok_text("Delete")
                        .show_cancel(true),
                )
                .on_ok(move |_, _, cx| {
                    entity
                        .update(cx, |this, cx| this.confirmed_delete_task(&pid, &tid, cx))
                        .ok();
                    true
                })
        });
    }

    /// Gone at once, and back if the runner refuses (an older one, or a
    /// backend that can't delete yet).
    pub(crate) fn confirmed_delete_task(
        &mut self,
        project_id: &str,
        task_id: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(task) = self.task_for(project_id, task_id) else {
            return;
        };
        let gone: HashSet<String> = self
            .task_and_descendants(&task)
            .into_iter()
            .map(|t| t.id)
            .collect();
        if let Some(list) = self.tasks.by_project.get_mut(project_id) {
            list.retain(|t| !gone.contains(&t.id));
        }
        self.tasks.memberships.take();
        if self
            .tasks
            .selected
            .get(project_id)
            .is_some_and(|id| gone.contains(id))
        {
            self.select_project_task(project_id, None, cx);
        }
        if self
            .tasks
            .last_undo
            .as_ref()
            .is_some_and(|u| u.restores.iter().any(|e| gone.contains(&e.task_id)))
        {
            self.tasks.last_undo = None;
        }
        self.notify_task_panes(cx);
        cx.notify();
        let going = crate::call_action(
            self.client.clone(),
            "tasks.delete",
            json!({ "taskId": task_id }),
        );
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                if let Err(error) = result {
                    this.load_project_tasks(cx);
                    this.show_error(error.message, cx);
                }
            })
            .ok();
        })
        .detach();
    }
}
