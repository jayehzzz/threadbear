//! Each project's tasks and open questions (docs/protocol/projects.md,
//! "Tasks"; the projectTasks experiment): what `tasks.list` and
//! `tasks.updated` carry, and how the project page and Highlights order them.
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTask {
    pub id: String,
    pub number: u32,
    pub project_id: String,
    #[serde(rename = "type", default)]
    pub kind: Kind,
    pub title: String,
    pub state: State,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub owner: Option<Owner>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub parent_id: Option<String>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub details: Option<String>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub answer: Option<String>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub due: Option<String>,
    #[serde(default)]
    pub thread_ids: Vec<String>,
    #[serde(default)]
    pub order: f64,
    #[serde(default)]
    pub rev: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    #[default]
    Task,
    Question,
    #[serde(other)]
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Todo,
    Doing,
    Waiting,
    Done,
    Dropped,
    #[serde(other)]
    Other,
}

impl State {
    pub fn wire(self) -> &'static str {
        match self {
            Self::Todo | Self::Other => "todo",
            Self::Doing => "doing",
            Self::Waiting => "waiting",
            Self::Done => "done",
            Self::Dropped => "dropped",
        }
    }

    pub fn closed(self) -> bool {
        matches!(self, Self::Done | Self::Dropped)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Owner {
    You,
    Agent,
    Person {
        name: String,
    },
    #[serde(other)]
    Other,
}

impl Owner {
    pub fn label(&self) -> &str {
        match self {
            Self::You => "You",
            Self::Agent | Self::Other => "Agent",
            Self::Person { name } => name,
        }
    }
}

/// How a task shows: its stored state, raised by what its threads are doing.
/// A question with nobody's answer, a task on Mike, or one whose thread is
/// waiting on him, needs him.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Status {
    NeedsYou,
    Doing,
    Waiting,
    Todo,
    Done,
    Dropped,
}

impl Status {
    pub fn heading(self) -> &'static str {
        match self {
            Self::NeedsYou => "Needs you",
            Self::Doing => "In progress",
            Self::Waiting => "Waiting",
            Self::Todo => "To do",
            Self::Done => "Done",
            Self::Dropped => "Dropped",
        }
    }
}

/// What a linked thread is doing, as far as a task's status cares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadLive {
    Running,
    NeedsYou,
    Idle,
}

impl ProjectTask {
    pub fn is_question(&self) -> bool {
        self.kind == Kind::Question
    }

    pub fn status(&self, thread: impl Fn(&str) -> Option<ThreadLive>) -> Status {
        match self.state {
            State::Done => return Status::Done,
            State::Dropped => return Status::Dropped,
            _ => {}
        }
        let lives: Vec<ThreadLive> = self.thread_ids.iter().filter_map(|id| thread(id)).collect();
        if lives.contains(&ThreadLive::NeedsYou) {
            return Status::NeedsYou;
        }
        // A question whose linked thread is actively running is being worked
        // on, so don't keep nagging the user as NeedsYou until it stops.
        if self.is_question() && lives.contains(&ThreadLive::Running) {
            return Status::Doing;
        }
        if self.is_question() || matches!(self.owner, Some(Owner::You)) {
            return Status::NeedsYou;
        }
        if self.state == State::Doing || lives.contains(&ThreadLive::Running) {
            return Status::Doing;
        }
        if self.state == State::Waiting {
            return Status::Waiting;
        }
        Status::Todo
    }
}

/// What a thread is doing, for its tasks' status. An archived thread is no
/// longer an active Needs-you thread, so questions pointing to it stay
/// standalone instead of jumping into the archive.
pub fn thread_live(thread: &crate::inbox::ThreadSummary) -> ThreadLive {
    if thread.is_archived() {
        return ThreadLive::Idle;
    }
    if thread.on_card() || thread.waiting_on_mike() || thread.review_waiting() {
        ThreadLive::NeedsYou
    } else if thread.busy() || thread.working_in_background() {
        ThreadLive::Running
    } else {
        ThreadLive::Idle
    }
}

/// `tasks.list`'s or `tasks.updated`'s list. A row it can't read is left out.
pub fn decode_list(value: &Value) -> Vec<ProjectTask> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| serde_json::from_value(v.clone()).ok())
        .collect()
}

/// One row of a grouped list: the task and how deep it nests.
#[derive(Clone, Debug, PartialEq)]
pub struct Row<'a> {
    pub task: &'a ProjectTask,
    pub depth: usize,
    pub status: Status,
}

/// The project page's list: a group per status, Needs you first, top-level
/// tasks grouped by their own status with their subtasks nested under them
/// whatever theirs, in `order`. Closed groups come last.
pub fn grouped<'a>(
    tasks: &'a [ProjectTask],
    thread: impl Fn(&str) -> Option<ThreadLive>,
) -> Vec<(Status, Vec<Row<'a>>)> {
    let statuses: HashMap<&str, Status> = tasks
        .iter()
        .map(|t| (t.id.as_str(), t.status(&thread)))
        .collect();
    let mut children: HashMap<&str, Vec<&ProjectTask>> = HashMap::new();
    let mut tops: Vec<&ProjectTask> = Vec::new();
    for t in tasks {
        match t.parent_id.as_deref().filter(|p| statuses.contains_key(p)) {
            Some(p) => children.entry(p).or_default().push(t),
            None => tops.push(t),
        }
    }
    let by_order = |a: &&ProjectTask, b: &&ProjectTask| {
        a.order
            .partial_cmp(&b.order)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.number.cmp(&b.number))
    };
    tops.sort_by(by_order);
    for list in children.values_mut() {
        list.sort_by(by_order);
    }
    let mut groups: Vec<(Status, Vec<Row<'a>>)> = Vec::new();
    for top in tops {
        let status = statuses[top.id.as_str()];
        let at = match groups.iter().position(|(s, _)| *s == status) {
            Some(at) => at,
            None => {
                groups.push((status, Vec::new()));
                groups.len() - 1
            }
        };
        let rows = &mut groups[at].1;
        let mut stack = vec![(top, 0usize)];
        let mut seen = 0;
        while let Some((t, depth)) = stack.pop() {
            seen += 1;
            if seen > tasks.len() {
                break;
            }
            rows.push(Row {
                task: t,
                depth,
                status: statuses[t.id.as_str()],
            });
            if let Some(kids) = children.get(t.id.as_str()) {
                for k in kids.iter().rev() {
                    stack.push((k, depth + 1));
                }
            }
        }
    }
    groups.sort_by_key(|(s, _)| *s);
    groups
}

/// Highlights' rows for a project: open tasks only, one line each, Needs
/// you first, then in progress, waiting, to do; subtasks only when their
/// parent is closed or not listed.
pub fn open_rows(
    tasks: &[ProjectTask],
    thread: impl Fn(&str) -> Option<ThreadLive>,
) -> Vec<(&ProjectTask, Status)> {
    let open: HashMap<&str, &ProjectTask> = tasks
        .iter()
        .filter(|t| !t.state.closed())
        .map(|t| (t.id.as_str(), t))
        .collect();
    let mut rows: Vec<(&ProjectTask, Status)> = tasks
        .iter()
        .filter(|t| !t.state.closed())
        .filter(|t| t.parent_id.as_deref().is_none_or(|p| !open.contains_key(p)))
        .map(|t| (t, t.status(&thread)))
        .collect();
    rows.sort_by(|(a, sa), (b, sb)| {
        sa.cmp(sb)
            .then(
                a.order
                    .partial_cmp(&b.order)
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
            .then(a.number.cmp(&b.number))
    });
    rows
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task(id: &str, n: u32, state: &str, extra: Value) -> Value {
        let mut v = json!({ "id": id, "number": n, "projectId": "p", "type": "task", "title": format!("T{n}"), "state": state, "threadIds": [], "order": n, "by": "agent", "rev": 1, "createdAt": "", "updatedAt": "" });
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        v
    }

    #[test]
    fn decodes_and_skips_what_it_cannot_read() {
        let list = decode_list(&json!([
            task("t_a", 1, "todo", json!({ "owner": { "kind": "person", "name": "Wayne" } })),
            { "id": "bad" },
            task("t_b", 2, "someday", json!({ "type": "question" })),
        ]));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].owner.as_ref().unwrap().label(), "Wayne");
        assert_eq!(list[1].state, State::Other);
        assert!(list[1].is_question());
    }

    #[test]
    fn questions_owner_you_and_waiting_threads_need_you() {
        let list = decode_list(&json!([
            task("t_q", 1, "todo", json!({ "type": "question" })),
            task("t_y", 2, "todo", json!({ "owner": { "kind": "you" } })),
            task("t_t", 3, "todo", json!({ "threadIds": ["th_wait"] })),
            task("t_r", 4, "todo", json!({ "threadIds": ["th_run"] })),
            task("t_w", 5, "waiting", json!({})),
            task("t_d", 6, "done", json!({ "type": "question" })),
            task(
                "t_qr",
                7,
                "todo",
                json!({ "type": "question", "threadIds": ["th_run"] })
            ),
            task(
                "t_qw",
                8,
                "todo",
                json!({ "type": "question", "threadIds": ["th_wait"] })
            ),
        ]));
        let live = |id: &str| match id {
            "th_wait" => Some(ThreadLive::NeedsYou),
            "th_run" => Some(ThreadLive::Running),
            _ => None,
        };
        let statuses: Vec<Status> = list.iter().map(|t| t.status(live)).collect();
        assert_eq!(
            statuses,
            vec![
                Status::NeedsYou,
                Status::NeedsYou,
                Status::NeedsYou,
                Status::Doing,
                Status::Waiting,
                Status::Done,
                Status::Doing,
                Status::NeedsYou,
            ]
        );
    }

    #[test]
    fn groups_nest_subtasks_under_their_parent() {
        let list = decode_list(&json!([
            task("t_c", 3, "done", json!({ "parentId": "t_a" })),
            task("t_a", 1, "doing", json!({})),
            task("t_b", 2, "todo", json!({ "parentId": "t_a" })),
            task("t_d", 4, "todo", json!({ "parentId": "t_b" })),
            task("t_e", 5, "done", json!({})),
            task("t_f", 6, "todo", json!({ "parentId": "t_gone" })),
        ]));
        let groups = grouped(&list, |_| None);
        let shape: Vec<(Status, Vec<(u32, usize)>)> = groups
            .iter()
            .map(|(s, rows)| (*s, rows.iter().map(|r| (r.task.number, r.depth)).collect()))
            .collect();
        assert_eq!(
            shape,
            vec![
                (Status::Doing, vec![(1, 0), (2, 1), (4, 2), (3, 1)]),
                (Status::Todo, vec![(6, 0)]),
                (Status::Done, vec![(5, 0)]),
            ]
        );
    }

    #[test]
    fn highlights_lists_open_ones_needs_you_first() {
        let list = decode_list(&json!([
            task("t_a", 1, "todo", json!({})),
            task("t_b", 2, "doing", json!({})),
            task("t_c", 3, "todo", json!({ "type": "question" })),
            task("t_d", 4, "todo", json!({ "parentId": "t_b" })),
            task("t_e", 5, "done", json!({})),
            task("t_f", 6, "todo", json!({ "parentId": "t_e" })),
        ]));
        let rows: Vec<u32> = open_rows(&list, |_| None)
            .iter()
            .map(|(t, _)| t.number)
            .collect();
        assert_eq!(rows, vec![3, 2, 1, 6]);
    }
}
