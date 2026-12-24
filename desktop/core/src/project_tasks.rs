//! Each project's tasks and open questions (docs/protocol/projects.md,
//! "Tasks"; the projectTasks experiment): what `tasks.list` and
//! `tasks.updated` carry, and how the project page and Highlights order them.
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyTask {
    pub id: String,
    pub why: String,
    pub inline_thread_id: Option<String>,
    pub expires_at: i64,
}

/// One of the user's tasks an agent says it has finished: it stays open, on
/// that thread's done card, until they tick it there (`on`, which closes it
/// at once). Local to its runner (docs/protocol/task-workspace.md, "Closing
/// on the done card").
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskClosing {
    pub thread_id: String,
    pub on: bool,
    /// The user archived that thread without ticking it: no row on its done
    /// card any more, but the Tasks page still says an agent finished it.
    #[serde(default)]
    pub shelved: bool,
}

impl ProjectTask {
    /// An agent says it has finished this task of the user's, and it waits
    /// for their tick: what the Tasks page's Status column says.
    pub fn agent_finished(&self) -> bool {
        !self.state.closed() && self.closing.as_ref().is_some_and(|c| !c.on)
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTask {
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub ready: Option<ReadyTask>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub closing: Option<TaskClosing>,
    /// The fields the runner's small model filled in from what was typed
    /// (`list`, `priority`, `projects`, `tags`, `due`, `kind`), until someone
    /// changes them. Local to its runner (runner/src/task-autofill.ts).
    #[serde(default)]
    pub auto_filled: Vec<String>,
    /// The fields that model is filling in right now, from the save until
    /// it answers (`title` too, for long text): drawn greyed out until they
    /// land. Local to its runner.
    #[serde(default)]
    pub auto_filling: Vec<String>,
    pub id: String,
    pub number: u32,
    pub project_id: String,
    #[serde(default)]
    pub project_ids: Option<Vec<String>>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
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
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub list: Option<String>,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub priority: Option<Priority>,
    #[serde(rename = "kind", default, deserialize_with = "crate::wire::field")]
    pub work_kind: Option<WorkKind>,
    #[serde(default)]
    pub links: Vec<TaskLink>,
    #[serde(default)]
    pub thread_ids: Vec<String>,
    /// Threads the user took off it, so nothing links or shows them again.
    #[serde(default)]
    pub unlinked_thread_ids: Vec<String>,
    #[serde(default)]
    pub order: f64,
    #[serde(default)]
    pub rev: u64,
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub created_at: Option<String>,
    /// Who added it: "you", "agent" or "librarian".
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub by: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Urgent,
    High,
    Medium,
    Low,
    #[serde(other)]
    Other,
}

impl Priority {
    pub const ALL: [Self; 4] = [Self::Urgent, Self::High, Self::Medium, Self::Low];

    pub fn wire(self) -> &'static str {
        match self {
            Self::Urgent => "urgent",
            Self::High => "high",
            Self::Medium | Self::Other => "medium",
            Self::Low => "low",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Urgent => "Urgent",
            Self::High => "High",
            Self::Medium => "Medium",
            Self::Low => "Low",
            Self::Other => "Medium",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Urgent => "exclamationmark.circle",
            Self::High => "arrow.up",
            Self::Medium | Self::Other => "chevron.up",
            Self::Low => "chevron.down",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkKind {
    Feature,
    Bug,
    Chore,
    #[serde(other)]
    Other,
}

impl WorkKind {
    pub const ALL: [Self; 3] = [Self::Feature, Self::Bug, Self::Chore];

    pub fn wire(self) -> &'static str {
        match self {
            Self::Feature => "feature",
            Self::Bug => "bug",
            Self::Chore | Self::Other => "chore",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Feature => "Feature",
            Self::Bug => "Bug",
            Self::Chore | Self::Other => "Chore",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Feature => "sparkle",
            Self::Bug => "ladybug",
            Self::Chore | Self::Other => "wrench.and.screwdriver",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct TaskLink {
    #[serde(default, deserialize_with = "crate::wire::field")]
    pub title: Option<String>,
    pub url: String,
}

impl TaskLink {
    pub fn label(&self) -> &str {
        self.title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&self.url)
    }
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

/// How far a task is, as it shows: its stored state, raised by a running
/// thread, with the Backlog and Up next lists read as statuses
/// (docs/protocol/task-workspace.md, "Status, and whether it needs you").
/// In the order the lists show them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Status {
    Doing,
    Waiting,
    UpNext,
    Todo,
    Backlog,
    Done,
    Dropped,
}

impl Status {
    pub fn heading(self) -> &'static str {
        match self {
            Self::Doing => "In progress",
            Self::Waiting => "Waiting",
            Self::UpNext => "Up next",
            Self::Todo => "To do",
            Self::Backlog => "Backlog",
            Self::Done => "Done",
            Self::Dropped => "Dropped",
        }
    }

    /// As the `status` field of a saved view names it, but for `Todo`: a
    /// view's `todo` is the whole group, so To do itself is `plainTodo`.
    pub fn wire(self) -> &'static str {
        match self {
            Self::Doing => "doing",
            Self::Waiting => "waiting",
            Self::UpNext => "upNext",
            Self::Todo => "plainTodo",
            Self::Backlog => "backlog",
            Self::Done => "done",
            Self::Dropped => "dropped",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Doing => "task.progress",
            Self::Waiting => "task.waiting",
            Self::UpNext => "task.upnext",
            Self::Todo => "task.todo",
            Self::Backlog => "task.backlog",
            Self::Done => "task.done",
            Self::Dropped => "task.dropped",
        }
    }

    pub fn group(self) -> StatusGroup {
        match self {
            Self::Doing | Self::Waiting => StatusGroup::InProgress,
            Self::UpNext | Self::Todo | Self::Backlog => StatusGroup::Todo,
            Self::Done | Self::Dropped => StatusGroup::Complete,
        }
    }

    pub fn closed(self) -> bool {
        self.group() == StatusGroup::Complete
    }

    /// Its name for a row under its group's heading: none for the one the
    /// heading already says.
    pub fn row_label(self) -> Option<&'static str> {
        (!matches!(self, Self::Doing | Self::Todo | Self::Done)).then(|| self.heading())
    }

    /// The stored state it's written as.
    pub fn state(self) -> State {
        match self {
            Self::Doing => State::Doing,
            Self::Waiting => State::Waiting,
            Self::UpNext | Self::Todo | Self::Backlog => State::Todo,
            Self::Done => State::Done,
            Self::Dropped => State::Dropped,
        }
    }

    /// The list a task in `list` is on once it has this status: Backlog and
    /// Up next are lists on the wire, so they go with their status, and any
    /// other list stays.
    pub fn list_after(self, list: Option<&str>) -> Option<String> {
        match self {
            Self::UpNext | Self::Backlog => Some(self.heading().to_owned()),
            Self::Done | Self::Dropped => list.map(str::to_owned),
            Self::Doing | Self::Waiting | Self::Todo => list
                .filter(|l| status_of_list(l).is_none())
                .map(str::to_owned),
        }
    }
}

/// The three groups statuses come in, in the order the lists show them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum StatusGroup {
    InProgress,
    Todo,
    Complete,
}

impl StatusGroup {
    /// As the lists show them: what's going on first.
    pub const LISTED: [Self; 3] = [Self::InProgress, Self::Todo, Self::Complete];
    /// As menus and columns have them: the way a task moves.
    pub const ALL: [Self; 3] = [Self::Todo, Self::InProgress, Self::Complete];

    pub fn heading(self) -> &'static str {
        match self {
            Self::Todo => "To do",
            Self::InProgress => "In progress",
            Self::Complete => "Complete",
        }
    }

    /// Its columns, left to right. The menus' order puts what's next on top;
    /// across the page it's the last step before In progress.
    pub fn across(self) -> Vec<Status> {
        let mut statuses = self.statuses().to_vec();
        if self == Self::Todo {
            statuses.reverse();
        }
        statuses
    }

    pub fn statuses(self) -> &'static [Status] {
        match self {
            Self::Todo => &[Status::UpNext, Status::Todo, Status::Backlog],
            Self::InProgress => &[Status::Doing, Status::Waiting],
            Self::Complete => &[Status::Done, Status::Dropped],
        }
    }
}

/// The status a list's name stands for, for Backlog and Up next.
pub fn status_of_list(list: &str) -> Option<Status> {
    [Status::UpNext, Status::Backlog]
        .into_iter()
        .find(|s| s.heading().eq_ignore_ascii_case(list.trim()))
}

/// How a task stands: how far it is, and apart from that whether it's the
/// user's turn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Standing {
    pub status: Status,
    pub needs_you: bool,
}

/// What a linked thread is doing, as far as a task's status cares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadLive {
    Running,
    NeedsYou,
    Idle,
}

impl ProjectTask {
    /// Whether the runner's model is still filling in `field` (`auto_filling`).
    pub fn filling(&self, field: &str) -> bool {
        self.auto_filling.iter().any(|f| f == field)
    }

    /// project_id is the storage key and stays put when a task is refiled.
    pub fn memberships(&self) -> &[String] {
        self.project_ids.as_deref().unwrap_or_else(|| {
            if self.project_id == "unfiled" {
                &[]
            } else {
                std::slice::from_ref(&self.project_id)
            }
        })
    }

    /// The list it's in, when that's a list and not its status.
    pub fn own_list(&self) -> Option<&str> {
        self.list.as_deref().filter(|l| status_of_list(l).is_none())
    }

    pub fn is_question(&self) -> bool {
        self.kind == Kind::Question
    }

    /// Its status and whether it needs the user, from what its threads are
    /// doing. Every platform's copy runs shared/cases/task-status.json.
    pub fn standing(&self, thread: impl Fn(&str) -> Option<ThreadLive>) -> Standing {
        let lives: Vec<ThreadLive> = self.thread_ids.iter().filter_map(|id| thread(id)).collect();
        let running = lives.contains(&ThreadLive::Running);
        let status = match self.state {
            State::Done => Status::Done,
            State::Dropped => Status::Dropped,
            State::Doing => Status::Doing,
            _ if running => Status::Doing,
            State::Waiting => Status::Waiting,
            State::Todo | State::Other => self
                .list
                .as_deref()
                .and_then(status_of_list)
                .unwrap_or(Status::Todo),
        };
        // A job somebody else left the user, not one they wrote themselves,
        // started, or put off to the Backlog.
        let left_for_you = matches!(self.owner, Some(Owner::You))
            && self.by.as_deref().is_some_and(|by| by != "you")
            && matches!(status, Status::UpNext | Status::Todo | Status::Waiting);
        let needs_you = !status.closed()
            && (lives.contains(&ThreadLive::NeedsYou)
                || (!running && (self.is_question() || left_for_you)));
        Standing { status, needs_you }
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

/// Merges a `tasks.list` reply into the current per-project map without
/// clobbering any project that already received a newer `tasks.updated`
/// notification while `tasks.list` was in flight, preserving optimistic
/// `pending:` creates and single-task optimistic edits (when the loaded row
/// isn't strictly newer).
pub fn merge_loaded_tasks(
    current: &std::collections::HashMap<String, Vec<ProjectTask>>,
    mut loaded: std::collections::HashMap<String, Vec<ProjectTask>>,
    updated_projects: &std::collections::HashSet<String>,
    optimistic_tasks: &std::collections::HashMap<String, ProjectTask>,
) -> std::collections::HashMap<String, Vec<ProjectTask>> {
    for project_id in updated_projects {
        match current.get(project_id) {
            Some(newer) => {
                loaded.insert(project_id.clone(), newer.clone());
            }
            None => {
                loaded.remove(project_id);
            }
        }
    }
    for (project_id, existing) in current {
        if updated_projects.contains(project_id) {
            continue;
        }
        let pending: Vec<ProjectTask> = existing
            .iter()
            .filter(|t| t.id.starts_with("pending:"))
            .cloned()
            .collect();
        if !pending.is_empty() {
            loaded
                .entry(project_id.clone())
                .or_default()
                .extend(pending);
        }
    }
    for opt in optimistic_tasks.values() {
        if updated_projects.contains(&opt.project_id) {
            continue;
        }
        if let Some(list) = loaded.get_mut(&opt.project_id) {
            if let Some(slot) = list.iter_mut().find(|t| t.id == opt.id && t.rev <= opt.rev) {
                *slot = opt.clone();
            }
        }
    }
    loaded
}

/// One row of a grouped list: the task and how deep it nests.
#[derive(Clone, Debug, PartialEq)]
pub struct Row<'a> {
    pub task: &'a ProjectTask,
    pub depth: usize,
    pub standing: Standing,
}

/// The project page's list: the three status groups, top-level tasks under
/// their own status's with their subtasks nested under them whatever theirs,
/// in `order`.
pub fn grouped<'a>(
    tasks: &'a [ProjectTask],
    thread: impl Fn(&str) -> Option<ThreadLive>,
) -> Vec<(StatusGroup, Vec<Row<'a>>)> {
    let standings: HashMap<&str, Standing> = tasks
        .iter()
        .map(|t| (t.id.as_str(), t.standing(&thread)))
        .collect();
    let mut children: HashMap<&str, Vec<&ProjectTask>> = HashMap::new();
    let mut tops: Vec<&ProjectTask> = Vec::new();
    for t in tasks {
        match t.parent_id.as_deref().filter(|p| standings.contains_key(p)) {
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
    // Within a group by status, then their own order.
    tops.sort_by(|a, b| {
        let status = |t: &ProjectTask| standings[t.id.as_str()].status;
        status(a).cmp(&status(b)).then_with(|| by_order(a, b))
    });
    for list in children.values_mut() {
        list.sort_by(by_order);
    }
    let mut groups: Vec<(StatusGroup, Vec<Row<'a>>)> = Vec::new();
    for top in tops {
        let group = standings[top.id.as_str()].status.group();
        let at = match groups.iter().position(|(g, _)| *g == group) {
            Some(at) => at,
            None => {
                groups.push((group, Vec::new()));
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
                standing: standings[t.id.as_str()],
            });
            if let Some(kids) = children.get(t.id.as_str()) {
                for k in kids.iter().rev() {
                    stack.push((k, depth + 1));
                }
            }
        }
    }
    groups.sort_by_key(|(g, _)| *g);
    groups
}

/// Highlights' rows for a project: open tasks only, one line each, Needs
/// you first, then in progress, waiting, to do; subtasks only when their
/// parent is closed or not listed.
pub fn open_rows(
    tasks: &[ProjectTask],
    thread: impl Fn(&str) -> Option<ThreadLive>,
) -> Vec<(&ProjectTask, Standing)> {
    let open: HashMap<&str, &ProjectTask> = tasks
        .iter()
        .filter(|t| !t.state.closed())
        .map(|t| (t.id.as_str(), t))
        .collect();
    let mut rows: Vec<(&ProjectTask, Standing)> = tasks
        .iter()
        .filter(|t| !t.state.closed())
        .filter(|t| t.parent_id.as_deref().is_none_or(|p| !open.contains_key(p)))
        .map(|t| (t, t.standing(&thread)))
        .collect();
    rows.sort_by(|(a, sa), (b, sb)| {
        (!sa.needs_you, sa.status)
            .cmp(&(!sb.needs_you, sb.status))
            .then(
                a.order
                    .partial_cmp(&b.order)
                    .unwrap_or(std::cmp::Ordering::Equal),
            )
            .then(a.number.cmp(&b.number))
    });
    rows
}

/// Distinct list names on a project's tasks, in stable order, without the two
/// that are statuses (Backlog and Up next).
pub fn lists_in(tasks: &[ProjectTask]) -> Vec<String> {
    let mut lists = Vec::new();
    for task in tasks {
        if let Some(list) = task
            .list
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && status_of_list(s).is_none())
        {
            if !lists
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(list))
            {
                lists.push(list.to_owned());
            }
        }
    }
    lists
}

/// Filters tasks by optional list name and case-insensitive search query.
pub fn filtered<'a>(
    tasks: &'a [ProjectTask],
    list: Option<&str>,
    query: &str,
) -> Vec<&'a ProjectTask> {
    let list_filter = list.map(str::trim).filter(|s| !s.is_empty());
    let needle = query.trim().to_lowercase();
    tasks
        .iter()
        .filter(|task| {
            if let Some(want) = list_filter {
                let matches_list = task
                    .list
                    .as_deref()
                    .is_some_and(|have| have.eq_ignore_ascii_case(want));
                if !matches_list {
                    return false;
                }
            }
            if needle.is_empty() {
                return true;
            }
            let num = format!("#{}", task.number);
            task.title.to_lowercase().contains(&needle)
                || num.contains(&needle)
                || task
                    .details
                    .as_deref()
                    .is_some_and(|d| d.to_lowercase().contains(&needle))
                || task
                    .list
                    .as_deref()
                    .is_some_and(|l| l.to_lowercase().contains(&needle))
                || task
                    .owner
                    .as_ref()
                    .is_some_and(|o| o.label().to_lowercase().contains(&needle))
        })
        .collect()
}

/// Direct subtasks of `parent_id`, sorted by `order` then `number`.
pub fn subtasks_of<'a>(tasks: &'a [ProjectTask], parent_id: &str) -> Vec<&'a ProjectTask> {
    let mut kids: Vec<&ProjectTask> = tasks
        .iter()
        .filter(|t| t.parent_id.as_deref() == Some(parent_id) && t.state != State::Dropped)
        .collect();
    kids.sort_by(|a, b| {
        a.order
            .partial_cmp(&b.order)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.number.cmp(&b.number))
    });
    kids
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_task_says_which_fields_the_model_is_still_filling() {
        let t: ProjectTask = serde_json::from_value(task(
            "a",
            1,
            "todo",
            json!({ "autoFilling": ["title", "due"], "autoFilled": ["projects"] }),
        ))
        .unwrap();
        assert!(t.filling("title") && t.filling("due") && !t.filling("projects"));
        let plain: ProjectTask = serde_json::from_value(task("b", 2, "todo", json!({}))).unwrap();
        assert!(plain.auto_filling.is_empty() && !plain.filling("title"));
    }

    fn task(id: &str, n: u32, state: &str, extra: Value) -> Value {
        let mut v = json!({ "id": id, "number": n, "projectId": "p", "type": "task", "title": format!("T{n}"), "state": state, "threadIds": [], "order": n, "by": "agent", "rev": 1, "createdAt": "", "updatedAt": "" });
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        v
    }

    #[test]
    fn workspace_tracks_memberships_without_changing_legacy_ids() {
        let tasks = decode_list(&json!([
            task("old", 1, "todo", json!({})),
            task(
                "loose",
                2,
                "todo",
                json!({"projectId":"unfiled", "list":"Backlog"})
            ),
            task(
                "shared",
                3,
                "todo",
                json!({"projectIds":["p","q"],"tags":["Design"],"list":"Up next"})
            ),
            task("moved", 4, "todo", json!({"projectIds":[]})),
        ]));
        assert_eq!(tasks[0].memberships(), ["p"]);
        assert!(tasks[1].memberships().is_empty());
        assert_eq!(tasks[2].memberships(), ["p", "q"]);
        assert!(tasks[3].memberships().is_empty());
        assert_eq!(tasks[2].tags, ["Design"]);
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
    fn standings_match_the_shared_cases() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/task-status.json"
        );
        let file: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = file["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let task: ProjectTask = serde_json::from_value(case["task"].clone()).unwrap();
            let got = task.standing(|id| match case["threads"][id].as_str() {
                Some("running") => Some(ThreadLive::Running),
                Some("needsYou") => Some(ThreadLive::NeedsYou),
                Some("idle") => Some(ThreadLive::Idle),
                _ => None,
            });
            let status = match got.status {
                Status::Todo => "todo",
                other => other.wire(),
            };
            assert_eq!(
                json!({ "status": status, "needsYou": got.needs_you }),
                case["expect"],
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn picking_a_status_takes_backlog_and_up_next_with_it() {
        let after = |status: Status, list: Option<&str>| status.list_after(list);
        assert_eq!(after(Status::Backlog, None).as_deref(), Some("Backlog"));
        assert_eq!(
            after(Status::UpNext, Some("Ideas")).as_deref(),
            Some("Up next")
        );
        assert_eq!(after(Status::Todo, Some("Backlog")), None);
        assert_eq!(after(Status::Doing, Some("up next")), None);
        assert_eq!(
            after(Status::Waiting, Some("Ideas")).as_deref(),
            Some("Ideas")
        );
        assert_eq!(
            after(Status::Done, Some("Backlog")).as_deref(),
            Some("Backlog")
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
        let shape: Vec<(StatusGroup, Vec<(u32, usize)>)> = groups
            .iter()
            .map(|(s, rows)| (*s, rows.iter().map(|r| (r.task.number, r.depth)).collect()))
            .collect();
        assert_eq!(
            shape,
            vec![
                (
                    StatusGroup::InProgress,
                    vec![(1, 0), (2, 1), (4, 2), (3, 1)]
                ),
                (StatusGroup::Todo, vec![(6, 0)]),
                (StatusGroup::Complete, vec![(5, 0)]),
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

    #[test]
    fn merge_loaded_tasks_preserves_newer_updates_and_pending_items() {
        use std::collections::{HashMap, HashSet};
        let mk = |project: &str, id: &str, num: u32, title: &str| {
            serde_json::from_value::<ProjectTask>(json!({
                "id": id,
                "number": num,
                "projectId": project,
                "type": "task",
                "title": title,
                "state": "todo",
                "threadIds": [],
                "order": num,
                "by": "agent",
                "rev": 1,
                "createdAt": "c",
                "updatedAt": "u",
            }))
            .unwrap()
        };
        let current = HashMap::from([
            ("p_a".into(), vec![mk("p_a", "t_a_new", 2, "Newer A")]),
            ("p_cleared".into(), Vec::new()),
            (
                "p_c".into(),
                vec![mk("p_c", "pending:1", 0, "Local pending")],
            ),
        ]);
        let loaded = HashMap::from([
            ("p_a".into(), vec![mk("p_a", "t_a_old", 1, "Stale A")]),
            (
                "p_cleared".into(),
                vec![mk("p_cleared", "t_old", 1, "Deleted")],
            ),
            ("p_b".into(), vec![mk("p_b", "t_b", 1, "Project B")]),
            ("p_c".into(), vec![mk("p_c", "t_c", 1, "Project C")]),
        ]);
        let updated = HashSet::from(["p_a".to_owned(), "p_cleared".to_owned()]);
        let mut opt_c = mk("p_c", "t_c", 1, "Project C");
        opt_c.state = State::Done;
        let mut opt_stale = mk("p_b", "t_b", 1, "Stale optimistic B");
        opt_stale.state = State::Done;
        let mut loaded = loaded;
        loaded.get_mut("p_b").unwrap()[0].rev = 2; // server moved ahead on another device
        let optimistic = HashMap::from([("t_c".to_owned(), opt_c), ("t_b".to_owned(), opt_stale)]);

        let merged = merge_loaded_tasks(&current, loaded, &updated, &optimistic);
        assert_eq!(
            merged["p_a"]
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            vec!["t_a_new"]
        );
        assert!(merged["p_cleared"].is_empty());
        assert_eq!(merged["p_b"][0].state, State::Todo); // newer server rev 2 wins over rev 1 optimistic
        assert_eq!(
            merged["p_c"]
                .iter()
                .map(|t| (t.id.as_str(), t.state))
                .collect::<Vec<_>>(),
            vec![("t_c", State::Done), ("pending:1", State::Todo)]
        );
    }

    #[test]
    fn decodes_lists_priority_kind_links_and_filters() {
        let list = decode_list(&json!([
            task(
                "t_1",
                1,
                "doing",
                json!({
                    "title": "Build Linear table",
                    "list": "Milestone 2",
                    "priority": "high",
                    "kind": "feature",
                    "links": [{ "title": "Spec", "url": "https://example.com/spec" }]
                })
            ),
            task(
                "t_2",
                2,
                "todo",
                json!({
                    "title": "Fix crash on empty list",
                    "list": "Backlog",
                    "priority": "urgent",
                    "kind": "bug"
                })
            ),
            task(
                "t_3",
                3,
                "todo",
                json!({
                    "title": "Subtask row",
                    "parentId": "t_1",
                    "list": "Milestone 2"
                })
            ),
        ]));
        assert_eq!(list[0].list.as_deref(), Some("Milestone 2"));
        assert_eq!(list[0].priority, Some(Priority::High));
        assert_eq!(list[0].work_kind, Some(WorkKind::Feature));
        assert_eq!(list[0].links.len(), 1);
        assert_eq!(list[0].links[0].label(), "Spec");
        // Backlog is a status now, so it isn't offered as a list.
        assert_eq!(lists_in(&list), vec!["Milestone 2"]);
        assert_eq!(filtered(&list, Some("Milestone 2"), "").len(), 2);
        assert_eq!(filtered(&list, None, "crash").len(), 1);
        assert_eq!(filtered(&list, None, "#2").len(), 1);
        assert_eq!(subtasks_of(&list, "t_1").len(), 1);
    }
}
