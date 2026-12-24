//! The task panel's work card (Mike picked it on 22 Dec 2026): Start sets an
//! agent on the task in the background and the panel stays put. The card then
//! says what the agent is doing, asks its question, and offers its result.
//! What it shows is worked out in threadbear_core::task_work; this draws it
//! and makes its calls.
use crate::app::Threadbear;
use crate::highlights::tipped;
use crate::icons;
use crate::project_tasks::TaskMenuAction;
use crate::sidebar::{MenuAction, MenuRow};
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::{call_action, now_ms};
use gpui_kit::component::{h_flex, v_flex, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use threadbear_core::composer::model_title;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::new_thread::{short_folder, Draft, NewThreadPicks};
use threadbear_core::project_tasks::{ProjectTask, ThreadLive};
use threadbear_core::sidebar::preview_plain;
use threadbear_core::task_work::{answer_text, hold, thread_on_card, work, Question, Work};

/// How long an answer the runner took keeps its spinner if the thread's turn
/// is slow to show as started.
const ANSWER_SETTLES: Duration = Duration::from_secs(5);

/// The card's own part of the state: presses the runner hasn't answered yet,
/// and a folder picked for a task's next thread.
#[derive(Default)]
pub(crate) struct TaskWorkState {
    starting: HashSet<String>,
    /// By thread: the card answered (`asks_seq`) and the answer pressed.
    answering: HashMap<String, (Option<u64>, String)>,
    stopping: HashSet<String>,
    folders: HashMap<String, String>,
}

fn act(action: TaskMenuAction) -> MenuAction {
    MenuAction::ProjectTask(action)
}

impl Threadbear {
    /// Where Start runs: the folder picked for this task, else its first
    /// project's, else (None) the default folder.
    fn task_start_folder(&self, task: &ProjectTask) -> Option<String> {
        self.tasks.work.folders.get(&task.id).cloned().or_else(|| {
            task.memberships()
                .iter()
                .find_map(|id| self.project(id))
                .and_then(|p| p.folders.first().cloned())
        })
    }

    /// `threads.create`'s params for this task: the same login, model, effort
    /// and permission a new thread there would start with, on this Mac.
    /// Leaves the new-thread page and any draft in it alone.
    fn task_start_params(&self, task: &ProjectTask) -> Value {
        let picks = NewThreadPicks {
            cwd: self.task_start_folder(task),
            ..Default::default()
        };
        let home = std::env::var("HOME").unwrap_or_default();
        let draft = Draft {
            logins: &self.logins,
            picks: &picks,
            mem: &self.new_thread.prefs.remembered,
            home: &home,
            now_ms: now_ms(),
        };
        let chip = threadbear_core::inline_chips::task_reference(
            &task.id,
            task.number.into(),
            &task.title,
        );
        // The chip, not a copy of its words: the agent reads the rest,
        // comments included, with list_tasks.
        let text = if task.is_question() {
            format!("Help me settle {chip}")
        } else {
            format!("Start work on {chip}")
        };
        let mut params = draft.create_params(&text, Vec::new(), false);
        params["title"] = json!(task.title);
        if let Some(project) = task
            .memberships()
            .iter()
            .find(|id| self.project(id).is_some())
        {
            params["projectIds"] = json!([project]);
        }
        params
    }

    /// Whether Start would do something: not while it's starting, or an agent
    /// is already on it (the card's ⋯ starts another on purpose).
    pub(crate) fn can_start_task(&self, task: &ProjectTask) -> bool {
        hold(task, self.can_act()).is_none()
            && matches!(
                self.task_work(task),
                Work::Ready(None) | Work::Stopped { .. }
            )
    }

    /// Starts a thread on the task without opening it. A second press while
    /// the first is on its way does nothing.
    pub(crate) fn start_task_in_background(&mut self, task: &ProjectTask, cx: &mut Context<Self>) {
        if hold(task, self.can_act()).is_some() || !self.tasks.work.starting.insert(task.id.clone())
        {
            return;
        }
        let task_id = task.id.clone();
        let client = self.client.clone();
        let creating = call_action(
            client.clone(),
            "threads.create",
            self.task_start_params(task),
        );
        self.notify_task_panes(cx);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let created = creating.await.and_then(|v| {
                serde_json::from_value::<ThreadSummary>(v["thread"].clone())
                    .ok()
                    .filter(|t| !t.id.is_empty())
                    .ok_or_else(|| threadbear_client::runner::RpcError {
                        code: -1,
                        message: "The runner didn't say what it made.".into(),
                        data: None,
                    })
            });
            let thread = match created {
                Ok(thread) => thread,
                Err(error) => {
                    this.update(cx, |this, cx| {
                        this.tasks.work.starting.remove(&task_id);
                        this.show_error(format!("Couldn’t start it. {}", error.message), cx);
                    })
                    .ok();
                    return;
                }
            };
            let thread_id = thread.id.clone();
            this.update(cx, |this, cx| {
                // Unless a newer thread.updated got here first.
                if !this.threads.contains_key(&thread.id) {
                    this.store_reply_summary(thread);
                }
                cx.notify();
            })
            .ok();
            let link = json!({ "taskId": task_id, "addThread": thread_id, "state": "doing" });
            let mut linked = call_action(client.clone(), "tasks.update", link.clone()).await;
            // The thread is already working: one more try before saying it
            // couldn't be tied to its task.
            if linked.is_err() {
                linked = call_action(client, "tasks.update", link).await;
            }
            this.update(cx, |this, cx| {
                this.tasks.work.starting.remove(&task_id);
                this.tasks.work.folders.remove(&task_id);
                match linked {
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
                this.notify_task_panes(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Sends one answer to the thread, as its own card would.
    fn answer_task_question(
        &mut self,
        thread_id: &str,
        question: &Question,
        choice: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(thread) = self.threads.get(thread_id).cloned() else {
            return;
        };
        if !self.can_act() || self.task_answer_going(&thread).is_some() {
            return;
        }
        let sent = (thread.asks_seq, choice.to_owned());
        self.tasks
            .work
            .answering
            .insert(thread_id.to_owned(), sent.clone());
        let options: Vec<&str> = question.choices.iter().map(|(l, _)| l.as_str()).collect();
        let going = call_action(
            self.client.clone(),
            "threads.send",
            json!({
                "threadId": thread_id,
                "text": answer_text(question, choice),
                "runnerId": thread.runner_id,
                "answers": [{ "action": question.action, "answer": choice, "options": options }],
            }),
        );
        let thread_id = thread_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = going.await;
            if let Err(error) = &result {
                let message = error.message.clone();
                this.update(cx, |this, cx| this.show_error(message, cx))
                    .ok();
            } else {
                cx.background_executor().timer(ANSWER_SETTLES).await;
            }
            this.update(cx, |this, cx| {
                // Only its own mark: a newer card may have been answered since.
                if this.tasks.work.answering.get(&thread_id) == Some(&sent) {
                    this.tasks.work.answering.remove(&thread_id);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The answer on its way to the card this thread has open now.
    fn task_answer_going(&self, thread: &ThreadSummary) -> Option<&str> {
        self.tasks
            .work
            .answering
            .get(&thread.id)
            .filter(|(seq, _)| *seq == thread.asks_seq)
            .map(|(_, choice)| choice.as_str())
    }

    fn stop_task_thread(&mut self, thread_id: &str, cx: &mut Context<Self>) {
        if !self.tasks.work.stopping.insert(thread_id.to_owned()) {
            return;
        }
        let going = call_action(
            self.client.clone(),
            "threads.interrupt",
            json!({ "threadId": thread_id }),
        );
        let thread_id = thread_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = going.await;
            this.update(cx, |this, cx| {
                this.tasks.work.stopping.remove(&thread_id);
                if let Err(error) = result {
                    this.show_error(error.message, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn unlink_task_thread(
        &mut self,
        task: &ProjectTask,
        thread_id: &str,
        cx: &mut Context<Self>,
    ) {
        let unlink = thread_id.to_owned();
        let fields = Map::from_iter([("removeThread".into(), json!(unlink))]);
        self.patch_project_task(
            task,
            |t| {
                t.thread_ids.retain(|id| id != &unlink);
                t.unlinked_thread_ids.push(unlink.clone());
            },
            fields,
            cx,
        );
        self.notify_task_panes(cx);
    }

    pub(crate) fn pick_task_folder(
        &mut self,
        task_id: String,
        folder: String,
        cx: &mut Context<Self>,
    ) {
        self.tasks.work.folders.insert(task_id, folder);
        cx.notify();
    }

    /// What the panel's own menus do: Start, its threads and its empty fields.
    pub(crate) fn run_task_panel_menu(
        &mut self,
        action: TaskMenuAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            TaskMenuAction::Start {
                project_id,
                task_id,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    self.start_task_in_background(&task, cx);
                }
            }
            TaskMenuAction::StartIn { task_id, folder } => {
                self.pick_task_folder(task_id, folder, cx)
            }
            TaskMenuAction::OpenThread(id) => self.open_thread_from_page(id, window, cx),
            TaskMenuAction::UnlinkThread {
                project_id,
                task_id,
                thread_id,
            } => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    self.unlink_task_thread(&task, &thread_id, cx);
                }
            }
            TaskMenuAction::Fill(field, project_id, task_id) => {
                if let Some(task) = self.task_for(&project_id, &task_id) {
                    self.fill_task_field(field, &task, window, cx);
                }
            }
            _ => {}
        }
    }

    /// The thread the card is about, and how its task's status reads it.
    fn task_card_thread(&self, task: &ProjectTask) -> Option<(Arc<ThreadSummary>, ThreadLive)> {
        let shown = thread_on_card(
            task,
            |id| self.threads.get(id).map(|t| &**t),
            |id| self.task_thread_live(id),
        )?;
        let live = self.task_thread_live(&shown.id)?;
        self.threads.get(&shown.id).cloned().map(|t| (t, live))
    }

    /// What the card shows for an open task.
    pub(crate) fn task_work(&self, task: &ProjectTask) -> Work {
        let thread = self.task_card_thread(task);
        work(
            task,
            thread.as_ref().map(|(t, live)| (&**t, *live)),
            self.tasks.work.starting.contains(&task.id),
            self.can_act(),
        )
    }

    /// The folder and model beside Start, and the folders to pick from.
    fn render_start_place(&self, task: &ProjectTask, cx: &mut Context<Self>) -> AnyElement {
        let params = self.task_start_params(task);
        let folder = short_folder(params["cwd"].as_str().unwrap_or_default());
        let account = params["accountId"]
            .as_str()
            .or_else(|| {
                let pool = self.logins.pool(params["poolId"].as_str()?)?;
                pool.account_ids.first().map(String::as_str)
            })
            .and_then(|id| self.logins.account(id));
        let model = params["model"]
            .as_str()
            .or_else(|| {
                let provider = params["provider"]
                    .as_str()
                    .or_else(|| account.map(|a| a.provider_id()))?;
                self.logins.defaults.model_for(provider)
            })
            .or_else(|| account.and_then(|a| a.default_model.as_deref()));
        let label = match model {
            Some(model) => format!("{folder} · {}", model_title(Some(model))),
            None => folder,
        };
        let hover = style::hover_fill(cx);
        let task = task.clone();
        tipped(
            h_flex()
                .id("task-start-place")
                .role(Role::Button)
                .min_w_0()
                .gap(px(4.))
                .px(px(7.))
                .py(px(4.))
                .rounded(px(5.))
                .cursor_pointer()
                .hover(move |s| s.bg(hover))
                .text_size(px(style::size::SMALL))
                .text_color(style::secondary_text(cx))
                .child(div().min_w_0().truncate().child(label))
                .child(icons::symbol("chevron.down").with_size(px(9.))),
            "Choose the folder it starts in",
        )
        .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
            let rows = this.task_folder_rows(&task);
            let at = ev.position();
            this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
        }))
        .into_any_element()
    }

    /// The folders it can start in: its projects', the default, then the
    /// ones used most recently, eight at most. Another model is a draft's job.
    fn task_folder_rows(&self, task: &ProjectTask) -> Vec<MenuRow> {
        let default = self.logins.defaults.cwd.clone();
        let current = self
            .task_start_folder(task)
            .unwrap_or_else(|| default.clone());
        let mut recent: Vec<&Arc<ThreadSummary>> = self
            .threads
            .values()
            .filter(|t| t.runner_id.is_none() && t.worktree.is_none())
            .collect();
        recent.sort_by_cached_key(|t| std::cmp::Reverse(t.activity_ms()));
        let mut folders: Vec<String> = Vec::new();
        let projects = task
            .memberships()
            .iter()
            .filter_map(|id| self.project(id))
            .flat_map(|p| p.folders.iter().cloned());
        for folder in std::iter::once(current.clone())
            .chain(projects)
            .chain(std::iter::once(default))
            .chain(recent.into_iter().map(|t| t.cwd.clone()))
        {
            if !folder.is_empty() && !folders.contains(&folder) {
                folders.push(folder);
            }
            if folders.len() == 8 {
                break;
            }
        }
        let home = std::env::var("HOME").unwrap_or_default();
        let mut rows: Vec<MenuRow> = folders
            .into_iter()
            .map(|folder| {
                MenuRow::item(
                    threadbear_core::new_thread::abbreviate_home(&folder, &home),
                    "folder",
                    act(TaskMenuAction::StartIn {
                        task_id: task.id.clone(),
                        folder: folder.clone(),
                    }),
                )
                .checked(folder == current)
            })
            .collect();
        if self.task_workspace_on() {
            rows.push(MenuRow::separator());
            rows.push(MenuRow::item(
                "Pick another model in a draft…",
                "square.and.pencil",
                act(TaskMenuAction::Discuss {
                    project_id: task.project_id.clone(),
                    task_id: task.id.clone(),
                }),
            ));
        }
        rows
    }

    /// The card's ⋯: every thread on the task, to open or unlink, and another
    /// one. None with no thread yet.
    fn render_task_threads_button(
        &self,
        task: &ProjectTask,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if task.thread_ids.is_empty() {
            return None;
        }
        let task = task.clone();
        Some(
            tipped(
                icon_button("task-work-threads", cx)
                    .child(icons::symbol("ellipsis").with_size(px(12.))),
                "This task’s threads",
            )
            .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                let rows = this.task_thread_rows(&task);
                let at = ev.position();
                this.open_menu(None, rows, point(at.x, at.y + px(12.)), false, window, cx);
            }))
            .into_any_element(),
        )
    }

    fn task_thread_rows(&self, task: &ProjectTask) -> Vec<MenuRow> {
        let mut rows: Vec<MenuRow> = task
            .thread_ids
            .iter()
            .rev()
            .map(|id| {
                let thread = self.threads.get(id);
                let title = match thread {
                    Some(t) if t.title.is_empty() => "Untitled".to_owned(),
                    Some(t) => t.title.clone(),
                    None => format!("Unavailable thread · {id}"),
                };
                let mut actions = Vec::new();
                if thread.is_some() {
                    actions.push(MenuRow::item(
                        "Open",
                        "arrow.up.right",
                        act(TaskMenuAction::OpenThread(id.clone())),
                    ));
                }
                actions.push(MenuRow::item(
                    "Unlink from this task",
                    "xmark",
                    act(TaskMenuAction::UnlinkThread {
                        project_id: task.project_id.clone(),
                        task_id: task.id.clone(),
                        thread_id: id.clone(),
                    }),
                ));
                MenuRow::submenu(title, "bubble.left.and.bubble.right", actions)
            })
            .collect();
        if !task.state.closed() {
            let start = MenuRow::item(
                "Start another thread",
                "plus",
                act(TaskMenuAction::Start {
                    project_id: task.project_id.clone(),
                    task_id: task.id.clone(),
                }),
            );
            rows.push(MenuRow::separator());
            rows.push(if hold(task, self.can_act()).is_some() {
                start.disabled()
            } else {
                start
            });
        }
        rows
    }

    fn render_open_thread(&self, thread_id: &str, cx: &mut Context<Self>) -> AnyElement {
        let id = thread_id.to_owned();
        tipped(text_button("task-work-open", "Open", cx), "Open its thread")
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_thread_from_page(id.clone(), window, cx);
            }))
            .into_any_element()
    }

    fn render_start_button(
        &self,
        task: &ProjectTask,
        label: &'static str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let held = hold(task, self.can_act());
        let start = task.clone();
        tipped(
            primary_button("task-work-start", held.is_none(), cx)
                .child(icons::symbol("play").with_size(px(9.)))
                .child(label),
            match held {
                Some(held) => held.tip().to_owned(),
                None => format!("Start work on #{} and stay here", task.number),
            },
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.start_task_in_background(&start, cx);
        }))
        .into_any_element()
    }

    /// The card under the task's title. None for a closed task that never had
    /// a thread.
    pub(crate) fn render_task_work_card(
        &mut self,
        task: &ProjectTask,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let thread = self.task_card_thread(task).map(|(t, _)| t);
        let menu = self.render_task_threads_button(task, cx);
        let line = h_flex().w_full().min_w_0().gap(px(8.)).items_center();
        if task.state.closed() {
            let newest = task
                .thread_ids
                .iter()
                .rev()
                .find_map(|id| self.threads.get(id))
                .cloned()?;
            return Some(
                card(None, cx)
                    .child(
                        line.child(heading(newest.title.clone()))
                            .child(self.render_open_thread(&newest.id, cx))
                            .children(menu),
                    )
                    .into_any_element(),
            );
        }
        let open = thread.as_ref().map(|t| self.render_open_thread(&t.id, cx));
        let shown = self.task_work(task);
        Some(match shown {
            Work::Ready(_) => {
                let draft = self.task_workspace_on().then(|| {
                    let (pid, task) = (task.project_id.clone(), task.clone());
                    tipped(
                        text_button("task-drawer-start-thread", "Draft…", cx),
                        format!("Draft a thread for #{}", task.number),
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, window, cx| {
                            this.discuss_project_task(&pid, &task, window, cx);
                        },
                    ))
                });
                card(None, cx)
                    .child(
                        // In a narrow panel the folder drops below.
                        line.flex_wrap()
                            .child(self.render_start_button(task, "Start", cx))
                            .children(draft)
                            .child(
                                h_flex()
                                    .ml_auto()
                                    .min_w_0()
                                    .child(self.render_start_place(task, cx))
                                    .children(menu),
                            ),
                    )
                    .into_any_element()
            }
            Work::Starting => card(None, cx)
                .child(line.child(progress(cx)).child(heading("Starting")))
                .into_any_element(),
            Work::Working { doing } => {
                let stop = thread.as_ref().filter(|t| t.busy()).map(|t| {
                    let going = self.tasks.work.stopping.contains(&t.id);
                    let id = t.id.clone();
                    tipped(
                        icon_button("task-work-stop", cx)
                            .when(going, |s| s.opacity(0.5))
                            .child(
                                div()
                                    .size(px(8.))
                                    .rounded(px(1.5))
                                    .bg(style::secondary_text(cx)),
                            ),
                        if going {
                            "Stopping…"
                        } else {
                            "Stop the agent"
                        },
                    )
                    .on_click(cx.listener(
                        move |this, _: &ClickEvent, _, cx| {
                            this.stop_task_thread(&id, cx);
                        },
                    ))
                });
                card(None, cx)
                    .child(
                        line.child(progress(cx))
                            .child(heading("Working"))
                            .children(stop)
                            .children(open)
                            .children(menu),
                    )
                    .children(words(&doing, cx))
                    .into_any_element()
            }
            Work::Asking(question) => {
                let thread = thread?;
                self.render_task_question(&thread, &question, line, open, menu, cx)
            }
            Work::NeedsThread { why } => card(Some(style::needs_you(cx)), cx)
                .child(
                    line.child(dot(style::needs_you(cx)))
                        .child(heading(why))
                        .children(open)
                        .children(menu),
                )
                .into_any_element(),
            Work::Finished { said } => {
                let close = task.clone();
                let going = self.tasks.closing_going.contains(&task.id);
                let green = style::tick_green(cx);
                let button = tipped(
                    primary_button("task-work-close", !going, cx)
                        .child(icons::symbol("checkmark").with_size(px(10.)))
                        .child(format!("Close #{}", task.number)),
                    "Mark this task complete",
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    if close.agent_finished() {
                        this.set_task_closing(&close.id, true, cx);
                    } else {
                        this.resolve_task(&close, None, cx);
                    }
                }));
                card(Some(green), cx)
                    .child(
                        line.child(dot(green))
                            .child(heading("Agent finished"))
                            .children(open)
                            .children(menu),
                    )
                    .children(words(&said, cx))
                    .child(h_flex().child(button))
                    .into_any_element()
            }
            Work::Stopped { label, said } => card(None, cx)
                .child(
                    line.child(dot(style::faint_text(cx)))
                        .child(heading(label))
                        .children(open)
                        .children(menu),
                )
                .children(words(&said, cx))
                .child(h_flex().child(self.render_start_button(task, "Start again", cx)))
                .into_any_element(),
        })
    }

    fn render_task_question(
        &self,
        thread: &ThreadSummary,
        question: &Question,
        line: Div,
        open: Option<AnyElement>,
        menu: Option<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let sending = self.task_answer_going(thread).map(str::to_owned);
        let mut answers = h_flex().w_full().flex_wrap().gap(px(6.));
        for (i, (label, note)) in question.choices.iter().enumerate() {
            let (id, asked, choice) = (thread.id.clone(), question.clone(), label.clone());
            let going = sending.as_deref() == Some(label.as_str());
            let suggested = question.suggested == Some(i);
            let tip = match note {
                Some(note) => format!("Answer “{label}”: {note}"),
                None => format!("Answer “{label}”"),
            };
            answers = answers.child(
                tipped(
                    text_button(("task-work-answer", i), label.clone(), cx)
                        .max_w_full()
                        .gap(px(5.))
                        .when(suggested, |s| s.border_color(style::accent(cx)))
                        .when(sending.is_some() && !going, |s| s.opacity(0.5))
                        .when(going, |s| s.child(progress(cx))),
                    tip,
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.answer_task_question(&id, &asked, &choice, cx);
                })),
            );
        }
        card(Some(style::needs_you(cx)), cx)
            .child(
                line.items_start()
                    .child(div().pt(px(6.)).child(dot(style::needs_you(cx))))
                    .child(
                        // Whole, however long: it's what he's answering.
                        div()
                            .flex_1()
                            .min_w_0()
                            .pt(px(2.))
                            .text_size(px(style::size::DETAIL))
                            .line_height(px(17.))
                            .font_medium()
                            .child(preview_plain(&question.action)),
                    )
                    .children(open)
                    .children(menu),
            )
            .child(answers)
            .into_any_element()
    }
}

fn card(edge: Option<Hsla>, cx: &App) -> Div {
    v_flex()
        .w_full()
        .gap(px(9.))
        .p(px(9.))
        .rounded(px(8.))
        .border_1()
        .border_color(edge.map_or_else(|| style::card_border(cx), |c| c.opacity(0.5)))
        .bg(style::card_background(cx))
}

fn dot(color: Hsla) -> Div {
    div().flex_none().size(px(7.)).rounded_full().bg(color)
}

pub(crate) fn progress(cx: &App) -> Spinner {
    Spinner::new()
        .color(style::status_progress(cx))
        .with_size(px(12.))
}

/// The card's state, beside its buttons.
fn heading(state: impl Into<SharedString>) -> Div {
    div()
        .flex_1()
        .min_w_0()
        .truncate()
        .text_size(px(style::size::DETAIL))
        .font_semibold()
        .child(state.into())
}

/// The agent's latest words, on a line of their own: beside the buttons there's
/// no room for them.
fn words(said: &str, cx: &App) -> Option<Div> {
    let said = preview_plain(said);
    (!said.is_empty()).then(|| {
        div()
            .w_full()
            .line_clamp(2)
            .text_size(px(style::size::DETAIL))
            .line_height(px(17.))
            .text_color(style::secondary_text(cx))
            .child(said)
    })
}

pub(crate) fn text_button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    cx: &App,
) -> Stateful<Div> {
    let hover = style::hover_fill(cx);
    h_flex()
        .id(id)
        .role(Role::Button)
        .flex_none()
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
        .child(div().min_w_0().truncate().child(label.into()))
}

fn primary_button(id: &'static str, enabled: bool, cx: &App) -> Stateful<Div> {
    let hover = style::control_accent(cx).opacity(0.88);
    h_flex()
        .id(id)
        .role(Role::Button)
        .flex_none()
        .gap(px(5.))
        .px(px(10.))
        .py(px(4.))
        .rounded(px(6.))
        .bg(style::control_accent(cx))
        .text_color(style::on_accent_text(cx))
        .text_size(px(style::size::SMALL))
        .font_semibold()
        .when(enabled, |s| s.cursor_pointer().hover(move |s| s.bg(hover)))
        .when(!enabled, |s| s.opacity(0.5))
}

fn icon_button(id: &'static str, cx: &App) -> Stateful<Div> {
    let hover = style::hover_fill(cx);
    div()
        .id(id)
        .role(Role::Button)
        .flex_none()
        .size(px(24.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(6.))
        .cursor_pointer()
        .text_color(style::secondary_text(cx))
        .hover(move |s| s.bg(hover))
}
