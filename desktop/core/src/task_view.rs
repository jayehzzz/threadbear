//! The Tasks page's one list (the taskWorkspace experiment): which tasks
//! show, in what order, and under which headings. Newest added first with
//! no headings until the sort or group menu says otherwise.
use crate::inbox::{ago, parse_ms};
use crate::project_tasks::{Priority, ProjectTask, Standing, Status, StatusGroup};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeSet, HashSet};

/// The sort menu's choice, saved with the app's settings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskSort {
    #[default]
    Added,
    Oldest,
    Changed,
    Priority,
    Due,
}

impl TaskSort {
    pub const ALL: [Self; 5] = [
        Self::Added,
        Self::Oldest,
        Self::Changed,
        Self::Priority,
        Self::Due,
    ];

    pub fn title(self) -> &'static str {
        match self {
            Self::Added => "Newest added",
            Self::Oldest => "Oldest added",
            Self::Changed => "Recently changed",
            Self::Priority => "Priority",
            Self::Due => "Due date",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Added => "arrow.down",
            Self::Oldest => "arrow.up",
            Self::Changed => "clock",
            Self::Priority => "flag",
            Self::Due => "calendar",
        }
    }
}

/// The group menu's choice, saved with the app's settings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskGroup {
    #[default]
    None,
    Status,
    Project,
    Priority,
}

impl TaskGroup {
    pub const ALL: [Self; 4] = [Self::None, Self::Status, Self::Project, Self::Priority];

    pub fn title(self) -> &'static str {
        match self {
            Self::None => "No grouping",
            Self::Status => "Status",
            Self::Project => "Project",
            Self::Priority => "Priority",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::None => "list.bullet",
            Self::Status => "checklist",
            Self::Project => "folder",
            Self::Priority => "flag",
        }
    }
}

/// The filter menu's switches.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Show {
    /// Done and dropped tasks.
    pub closed: bool,
    /// Subtasks as rows of their own, not counted on their parent's row.
    pub subtask_rows: bool,
    /// Tasks an agent or the librarian added.
    pub agent_added: bool,
}

impl Default for Show {
    fn default() -> Self {
        Self {
            closed: false,
            subtask_rows: false,
            agent_added: true,
        }
    }
}

/// One row of the list.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Line<'a> {
    pub task: &'a ProjectTask,
    pub standing: Standing,
    /// Subtasks folded into this row: how many are done, of how many.
    pub subtasks: Option<(usize, usize)>,
}

/// The rows under one heading. `title` is empty when nothing is grouped.
#[derive(Clone, Debug, PartialEq)]
pub struct Section<'a> {
    pub key: String,
    pub title: String,
    pub lines: Vec<Line<'a>>,
}

/// The numbers beside the bear, for the tasks the left bar's filter lets through.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub open: usize,
    pub needs_you: usize,
    pub added_this_week: usize,
}

const WEEK_MS: i64 = 7 * 86_400_000;
/// How long an agent's subtask goes untouched before it sinks into its
/// parent's one quiet line.
const QUIET_MS: i64 = 2 * WEEK_MS;
/// Deeper than this nothing unfolds, should tasks ever nest in a ring.
const DEPTH_MAX: usize = 12;

/// A row of the list once the folds are applied (`rows`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Row<'a> {
    Task {
        line: Line<'a>,
        /// How many tasks it is unfolded under: 0 for a row of its own.
        depth: usize,
        /// Whether its subtasks are unfolded. `None` with none to unfold.
        open: Option<bool>,
        /// One of the quiet subtasks, shown dim.
        quiet: bool,
    },
    /// The subtasks of `parent` nobody has touched for two weeks, as one
    /// dim line under the others.
    Quiet {
        parent: &'a ProjectTask,
        count: usize,
        depth: usize,
        open: bool,
    },
}

/// What `unfolded` holds for a task's quiet line (the task's own id opens
/// its subtasks).
pub fn quiet_key(task_id: &str) -> String {
    format!("quiet:{task_id}")
}

/// When it was added. A task from before the runner stamped that falls back
/// to its last change, so it still has a place in the order.
pub fn added_ms(task: &ProjectTask) -> i64 {
    task.created_at
        .as_deref()
        .and_then(parse_ms)
        .or_else(|| task.updated_at.as_deref().and_then(parse_ms))
        .unwrap_or(0)
}

/// When it last changed, or when it was added if it never has.
pub fn changed_ms(task: &ProjectTask) -> i64 {
    task.updated_at
        .as_deref()
        .and_then(parse_ms)
        .unwrap_or_else(|| added_ms(task))
}

/// Urgent first and no priority last, as Linear has it.
fn priority_rank(priority: Option<Priority>) -> u8 {
    match priority {
        Some(Priority::Urgent) => 0,
        Some(Priority::High) => 1,
        Some(Priority::Medium | Priority::Other) => 2,
        Some(Priority::Low) => 3,
        None => 4,
    }
}

fn newest_first(a: &ProjectTask, b: &ProjectTask) -> Ordering {
    added_ms(b)
        .cmp(&added_ms(a))
        .then(b.number.cmp(&a.number))
        .then(a.id.cmp(&b.id))
}

fn compare(sort: TaskSort, a: &ProjectTask, b: &ProjectTask) -> Ordering {
    match sort {
        TaskSort::Added => newest_first(a, b),
        TaskSort::Oldest => newest_first(b, a),
        TaskSort::Changed => changed_ms(b)
            .cmp(&changed_ms(a))
            .then_with(|| newest_first(a, b)),
        TaskSort::Priority => priority_rank(a.priority)
            .cmp(&priority_rank(b.priority))
            .then_with(|| newest_first(a, b)),
        // Dates are ISO, so they order as text. Undated tasks come after.
        TaskSort::Due => match (a.due.as_deref(), b.due.as_deref()) {
            (Some(x), Some(y)) => x.cmp(y).then_with(|| newest_first(a, b)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => newest_first(a, b),
        },
    }
}

fn is_child_of(child: &ProjectTask, parent: &ProjectTask) -> bool {
    child.project_id == parent.project_id && child.parent_id.as_deref() == Some(&parent.id)
}

/// A task's subtasks as its row counts them: how many are done, of how many
/// that weren't dropped.
fn folded(task: &ProjectTask, all: &[(&ProjectTask, Standing)]) -> Option<(usize, usize)> {
    let kids = all
        .iter()
        .filter(|(kid, s)| is_child_of(kid, task) && s.status != Status::Dropped);
    let (done, total) = kids.fold((0, 0), |(done, total), (_, s)| {
        (done + usize::from(s.status == Status::Done), total + 1)
    });
    (total > 0).then_some((done, total))
}

/// An agent's subtask that is open, isn't waiting on the user or being
/// worked on, has nothing open under it, and that nobody has touched for
/// two weeks. It sinks, without a nag: the user never asked for it.
fn is_quiet(
    task: &ProjectTask,
    standing: Standing,
    all: &[(&ProjectTask, Standing)],
    now_ms: i64,
) -> bool {
    task.by.as_deref().is_some_and(|by| by != "you")
        && !standing.needs_you
        && (standing.status.group() == StatusGroup::Todo || standing.status == Status::Waiting)
        && now_ms - changed_ms(task) > QUIET_MS
        && !all
            .iter()
            .any(|(kid, s)| is_child_of(kid, task) && !s.status.closed())
}

/// One heading's rows with each unfolded task's subtasks under it, every
/// level folding on its own. `unfolded` holds the ids of the tasks opened,
/// and a `quiet_key` for each quiet line opened. Open subtasks come first
/// in their own order, then finished ones, then the quiet line. Dropped
/// ones show only with done and dropped tasks switched on.
pub fn rows<'a>(
    lines: &[Line<'a>],
    all: &[(&'a ProjectTask, Standing)],
    unfolded: &BTreeSet<String>,
    show: Show,
    now_ms: i64,
) -> Vec<Row<'a>> {
    fn push<'a>(
        out: &mut Vec<Row<'a>>,
        line: Line<'a>,
        (depth, quiet): (usize, bool),
        all: &[(&'a ProjectTask, Standing)],
        unfolded: &BTreeSet<String>,
        show: Show,
        now_ms: i64,
    ) {
        let open = line
            .subtasks
            .map(|_| depth < DEPTH_MAX && unfolded.contains(&line.task.id));
        out.push(Row::Task {
            line,
            depth,
            open,
            quiet,
        });
        if open != Some(true) {
            return;
        }
        let mut kids: Vec<(&ProjectTask, Standing)> = all
            .iter()
            .copied()
            .filter(|(kid, s)| {
                is_child_of(kid, line.task) && (show.closed || s.status != Status::Dropped)
            })
            .collect();
        kids.sort_by(|a, b| {
            a.1.status
                .closed()
                .cmp(&b.1.status.closed())
                .then(a.0.order.total_cmp(&b.0.order))
                .then(a.0.number.cmp(&b.0.number))
        });
        let (sunk, live): (Vec<_>, Vec<_>) = kids
            .into_iter()
            .partition(|(kid, standing)| is_quiet(kid, *standing, all, now_ms));
        let under = |(task, standing): (&'a ProjectTask, Standing)| Line {
            task,
            standing,
            subtasks: folded(task, all),
        };
        for kid in live {
            push(
                out,
                under(kid),
                (depth + 1, false),
                all,
                unfolded,
                show,
                now_ms,
            );
        }
        if sunk.is_empty() {
            return;
        }
        let open = unfolded.contains(&quiet_key(&line.task.id));
        out.push(Row::Quiet {
            parent: line.task,
            count: sunk.len(),
            depth: depth + 1,
            open,
        });
        if open {
            for kid in sunk {
                push(
                    out,
                    under(kid),
                    (depth + 1, true),
                    all,
                    unfolded,
                    show,
                    now_ms,
                );
            }
        }
    }
    let mut out = Vec::new();
    for line in lines {
        push(&mut out, *line, (0, false), all, unfolded, show, now_ms);
    }
    out
}

/// The list's rows in order. `matching` is what the left bar's filter lets
/// through and `all` is every task, so a folded parent counts subtasks the
/// filter or the switches hide. A subtask that needs you keeps its own row:
/// folded away, nothing on the page would say so.
pub fn lines<'a>(
    matching: &[(&'a ProjectTask, Standing)],
    all: &[(&'a ProjectTask, Standing)],
    show: Show,
    sort: TaskSort,
) -> Vec<Line<'a>> {
    let visible: Vec<(&ProjectTask, Standing)> = matching
        .iter()
        .copied()
        .filter(|(_, s)| show.closed || !s.status.closed())
        .filter(|(task, _)| show.agent_added || task.by.as_deref().is_none_or(|by| by == "you"))
        .collect();
    let shown: HashSet<(&str, &str)> = visible
        .iter()
        .map(|(t, _)| (t.project_id.as_str(), t.id.as_str()))
        .collect();
    let mut lines: Vec<Line<'a>> = visible
        .iter()
        .filter(|(task, standing)| {
            show.subtask_rows
                || standing.needs_you
                || task
                    .parent_id
                    .as_deref()
                    .is_none_or(|parent| !shown.contains(&(task.project_id.as_str(), parent)))
        })
        .map(|(task, standing)| {
            let subtasks = (!show.subtask_rows).then(|| folded(task, all)).flatten();
            Line {
                task,
                standing: *standing,
                subtasks,
            }
        })
        .collect();
    lines.sort_by(|a, b| compare(sort, a.task, b.task));
    lines
}

/// The headings for a grouping, with their rows in the order they came.
/// `projects` is every project's id and title in the app's order. A task in
/// two projects shows under both.
pub fn sections<'a>(
    lines: Vec<Line<'a>>,
    group: TaskGroup,
    projects: &[(String, String)],
) -> Vec<Section<'a>> {
    let section = |key: String, title: &str, lines: Vec<Line<'a>>| Section {
        key,
        title: title.to_owned(),
        lines,
    };
    let mut out = match group {
        TaskGroup::None => vec![section(String::new(), "", lines)],
        TaskGroup::Status => StatusGroup::LISTED
            .iter()
            .map(|group| {
                // In the group's own order, each status keeping the sort.
                let mut rows: Vec<Line<'a>> = lines
                    .iter()
                    .filter(|l| l.standing.status.group() == *group)
                    .copied()
                    .collect();
                rows.sort_by_key(|l| l.standing.status);
                section(format!("status:{}", group.heading()), group.heading(), rows)
            })
            .collect(),
        TaskGroup::Priority => (0..=4)
            .map(|rank| {
                let title = match rank {
                    0 => "Urgent",
                    1 => "High",
                    2 => "Medium",
                    3 => "Low",
                    _ => "No priority",
                };
                let rows = lines
                    .iter()
                    .filter(|l| priority_rank(l.task.priority) == rank)
                    .copied()
                    .collect();
                section(format!("priority:{title}"), title, rows)
            })
            .collect(),
        TaskGroup::Project => {
            let mut known: Vec<(&str, &str)> = projects
                .iter()
                .map(|(id, title)| (id.as_str(), title.as_str()))
                .collect();
            // A project the app no longer lists still gets its heading.
            for line in &lines {
                for id in line.task.memberships() {
                    if !known.iter().any(|(k, _)| k == id) {
                        known.push((id, id));
                    }
                }
            }
            let mut out: Vec<Section<'a>> = known
                .iter()
                .map(|(id, title)| {
                    let rows = lines
                        .iter()
                        .filter(|l| l.task.memberships().iter().any(|m| m == id))
                        .copied()
                        .collect();
                    section(format!("project:{id}"), title, rows)
                })
                .collect();
            let unfiled = lines
                .iter()
                .filter(|l| l.task.memberships().is_empty())
                .copied()
                .collect();
            out.push(section("project:".into(), "No project", unfiled));
            out
        }
    };
    if group != TaskGroup::None {
        out.retain(|s| !s.lines.is_empty());
    }
    out
}

/// The board: each status group with a column per status that has a task,
/// the way a task moves. A group with none is left out.
pub fn columns(lines: Vec<Line<'_>>) -> Vec<(StatusGroup, Vec<Section<'_>>)> {
    StatusGroup::ALL
        .into_iter()
        .map(|group| {
            let columns: Vec<Section> = group
                .across()
                .into_iter()
                .map(|status| Section {
                    key: format!("column:{}", status.heading()),
                    title: status.heading().to_owned(),
                    lines: lines
                        .iter()
                        .filter(|l| l.standing.status == status)
                        .copied()
                        .collect(),
                })
                .filter(|c| !c.lines.is_empty())
                .collect();
            (group, columns)
        })
        .filter(|(_, columns)| !columns.is_empty())
        .collect()
}

pub fn counts(matching: &[(&ProjectTask, Standing)], now_ms: i64) -> Counts {
    let mut counts = Counts::default();
    for (task, standing) in matching {
        counts.open += usize::from(!standing.status.closed());
        counts.needs_you += usize::from(standing.needs_you);
        let added = added_ms(task);
        counts.added_this_week += usize::from(added > 0 && now_ms - added < WEEK_MS);
    }
    counts
}

/// The time at the end of a row, which follows the sort: when it was added,
/// when it last changed, or the day it's due.
pub fn when(task: &ProjectTask, sort: TaskSort, now_ms: i64) -> String {
    let since = |ms: i64| {
        if ms > 0 {
            ago(ms, now_ms)
        } else {
            String::new()
        }
    };
    match sort {
        TaskSort::Changed => since(changed_ms(task)),
        TaskSort::Due => task
            .due
            .as_deref()
            .and_then(due_day)
            .unwrap_or_else(|| since(added_ms(task))),
        _ => since(added_ms(task)),
    }
}

/// "2026-12-21" or a full ISO time as "21 Dec".
fn due_day(due: &str) -> Option<String> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month: usize = due.get(5..7)?.parse().ok()?;
    let day: u32 = due.get(8..10)?.parse().ok()?;
    Some(format!("{day} {}", MONTHS.get(month.checked_sub(1)?)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task(n: u32, extra: serde_json::Value) -> ProjectTask {
        let mut v = json!({
            "id": format!("t{n}"), "number": n, "projectId": "p", "type": "task",
            "title": format!("T{n}"), "state": "todo", "threadIds": [], "order": n,
            "by": "you", "rev": 1,
            "createdAt": format!("2026-12-{:02}T09:00:00.000Z", n),
            "updatedAt": format!("2026-12-{:02}T09:00:00.000Z", n),
        });
        for (k, val) in extra.as_object().into_iter().flatten() {
            v[k] = val.clone();
        }
        serde_json::from_value(v).expect("a task")
    }

    fn with_status(tasks: &[ProjectTask]) -> Vec<(&ProjectTask, Standing)> {
        tasks.iter().map(|t| (t, t.standing(|_| None))).collect()
    }

    fn numbers(lines: &[Line]) -> Vec<u32> {
        lines.iter().map(|l| l.task.number).collect()
    }

    #[test]
    fn the_task_added_last_is_first_until_another_sort_is_picked() {
        let tasks = [
            task(1, json!({ "priority": "low", "due": "2026-12-30" })),
            task(3, json!({ "updatedAt": "2026-12-03T09:00:00.000Z" })),
            task(
                2,
                json!({ "priority": "urgent", "updatedAt": "2026-12-09T09:00:00.000Z" }),
            ),
            task(4, json!({ "due": "2026-12-20T10:00:00.000Z" })),
        ];
        let all = with_status(&tasks);
        let order = |sort| numbers(&lines(&all, &all, Show::default(), sort));
        assert_eq!(order(TaskSort::Added), [4, 3, 2, 1]);
        assert_eq!(order(TaskSort::Oldest), [1, 2, 3, 4]);
        assert_eq!(order(TaskSort::Changed), [2, 4, 3, 1]);
        assert_eq!(order(TaskSort::Priority), [2, 1, 4, 3], "none comes last");
        assert_eq!(order(TaskSort::Due), [4, 1, 3, 2], "undated after dated");
    }

    #[test]
    fn a_task_with_no_added_time_sorts_by_its_last_change() {
        let tasks = [
            task(
                1,
                json!({ "createdAt": null, "updatedAt": "2026-12-08T09:00:00.000Z" }),
            ),
            task(5, json!({})),
            task(9, json!({})),
        ];
        let all = with_status(&tasks);
        assert_eq!(
            numbers(&lines(&all, &all, Show::default(), TaskSort::Added)),
            [9, 1, 5]
        );
    }

    #[test]
    fn done_and_agent_tasks_follow_the_filter_switches() {
        let tasks = [
            task(1, json!({ "state": "done" })),
            task(2, json!({ "by": "agent" })),
            task(3, json!({ "by": "librarian" })),
            task(4, json!({})),
        ];
        let all = with_status(&tasks);
        let order = |show| numbers(&lines(&all, &all, show, TaskSort::Added));
        assert_eq!(order(Show::default()), [4, 3, 2]);
        assert_eq!(
            order(Show {
                closed: true,
                ..Show::default()
            }),
            [4, 3, 2, 1]
        );
        assert_eq!(
            order(Show {
                agent_added: false,
                ..Show::default()
            }),
            [4]
        );
    }

    #[test]
    fn subtasks_fold_into_their_parent_unless_they_need_you_or_have_rows_of_their_own() {
        let tasks = [
            task(1, json!({})),
            task(2, json!({ "parentId": "t1", "state": "done" })),
            task(3, json!({ "parentId": "t1" })),
            task(4, json!({ "parentId": "t1", "state": "dropped" })),
            task(5, json!({ "parentId": "t1", "type": "question" })),
            task(6, json!({ "parentId": "gone" })),
        ];
        let all = with_status(&tasks);
        let folded = lines(&all, &all, Show::default(), TaskSort::Added);
        assert_eq!(
            numbers(&folded),
            [6, 5, 1],
            "the open question keeps its row"
        );
        assert_eq!(
            folded[2].subtasks,
            Some((1, 3)),
            "dropped ones aren't counted"
        );
        assert_eq!(folded[0].subtasks, None);
        let rows = Show {
            subtask_rows: true,
            ..Show::default()
        };
        let apart = lines(&all, &all, rows, TaskSort::Added);
        assert_eq!(numbers(&apart), [6, 5, 3, 1]);
        assert!(apart.iter().all(|l| l.subtasks.is_none()));
    }

    #[test]
    fn every_level_unfolds_in_place_and_quiet_agent_subtasks_sink_into_one_line() {
        const DAY: i64 = 86_400_000;
        let now = 1_800_000_000_000;
        let at = |days: i64| {
            chrono::DateTime::from_timestamp_millis(now - days * DAY)
                .unwrap()
                .to_rfc3339()
        };
        let tasks = [
            task(1, json!({ "updatedAt": at(40) })),
            task(
                2,
                json!({ "parentId": "t1", "by": "agent", "updatedAt": at(1) }),
            ),
            task(
                3,
                json!({ "parentId": "t2", "by": "agent", "state": "done", "updatedAt": at(30) }),
            ),
            task(
                4,
                json!({ "parentId": "t2", "by": "agent", "updatedAt": at(3) }),
            ),
            task(
                5,
                json!({ "parentId": "t1", "by": "agent", "updatedAt": at(20) }),
            ),
            task(
                6,
                json!({ "parentId": "t1", "by": "you", "updatedAt": at(90) }),
            ),
            task(
                7,
                json!({ "parentId": "t1", "by": "agent", "state": "doing", "updatedAt": at(20) }),
            ),
            task(
                8,
                json!({ "parentId": "t1", "by": "agent", "state": "dropped", "updatedAt": at(1) }),
            ),
            task(
                9,
                json!({ "parentId": "t1", "by": "librarian", "updatedAt": at(15) }),
            ),
        ];
        let all = with_status(&tasks);
        let top = lines(&all, &all, Show::default(), TaskSort::Added);
        assert_eq!(numbers(&top), [1]);
        let seen = |open: &[&str], show: Show| -> Vec<String> {
            let unfolded: BTreeSet<String> = open.iter().map(|s| (*s).to_owned()).collect();
            rows(&top, &all, &unfolded, show, now)
                .iter()
                .map(|row| match row {
                    Row::Task {
                        line,
                        depth,
                        open,
                        quiet,
                    } => format!(
                        "{}#{}{}{}",
                        "  ".repeat(*depth),
                        line.task.number,
                        match open {
                            Some(true) => " open",
                            Some(false) => " folded",
                            None => "",
                        },
                        if *quiet { " quiet" } else { "" }
                    ),
                    Row::Quiet {
                        count, depth, open, ..
                    } => format!(
                        "{}{count} quiet{}",
                        "  ".repeat(*depth),
                        if *open { " open" } else { "" }
                    ),
                })
                .collect()
        };
        assert_eq!(seen(&[], Show::default()), ["#1 folded"]);
        // The user's own old subtask and one being worked on never sink.
        assert_eq!(
            seen(&["t1"], Show::default()),
            ["#1 open", "  #2 folded", "  #6", "  #7", "  2 quiet"]
        );
        assert_eq!(
            seen(&["t1", "t2", "quiet:t1"], Show::default()),
            [
                "#1 open",
                "  #2 open",
                "    #4",
                "    #3",
                "  #6",
                "  #7",
                "  2 quiet open",
                "  #5 quiet",
                "  #9 quiet"
            ]
        );
        let closed = Show {
            closed: true,
            ..Show::default()
        };
        assert!(seen(&["t1"], closed).contains(&"  #8".to_owned()));
        // With subtasks as rows of their own there is nothing to unfold.
        let apart = Show {
            subtask_rows: true,
            ..Show::default()
        };
        let flat = lines(&all, &all, apart, TaskSort::Added);
        let none = BTreeSet::from(["t1".to_owned()]);
        assert_eq!(rows(&flat, &all, &none, apart, now).len(), flat.len());
    }

    #[test]
    fn a_subtask_shows_when_the_filter_hides_its_parent() {
        let tasks = [task(1, json!({})), task(2, json!({ "parentId": "t1" }))];
        let all = with_status(&tasks);
        let matching = vec![all[1]];
        assert_eq!(
            numbers(&lines(&matching, &all, Show::default(), TaskSort::Added)),
            [2]
        );
    }

    #[test]
    fn groups_keep_the_sort_inside_each_heading_and_drop_empty_ones() {
        let tasks = [
            task(1, json!({ "list": "Backlog" })),
            task(2, json!({ "state": "doing", "priority": "high" })),
            task(3, json!({ "projectId": "unfiled" })),
            task(4, json!({ "projectIds": ["p", "q"] })),
            task(5, json!({ "state": "doing", "projectIds": ["old"] })),
        ];
        let all = with_status(&tasks);
        let rows = lines(&all, &all, Show::default(), TaskSort::Added);
        let projects = [
            ("q".to_owned(), "Quill".to_owned()),
            ("p".to_owned(), "Pine".to_owned()),
        ];
        let shape = |group| -> Vec<(String, Vec<u32>)> {
            sections(rows.clone(), group, &projects)
                .into_iter()
                .map(|s| (s.title, s.lines.iter().map(|l| l.task.number).collect()))
                .collect()
        };
        assert_eq!(
            shape(TaskGroup::None),
            [(String::new(), vec![5, 4, 3, 2, 1])]
        );
        assert_eq!(
            shape(TaskGroup::Status),
            [
                ("In progress".to_owned(), vec![5, 2]),
                ("To do".to_owned(), vec![4, 3, 1]),
            ]
        );
        let board: Vec<(StatusGroup, Vec<(String, Vec<u32>)>)> = columns(rows.clone())
            .into_iter()
            .map(|(group, columns)| {
                let columns = columns
                    .into_iter()
                    .map(|c| (c.title, c.lines.iter().map(|l| l.task.number).collect()))
                    .collect();
                (group, columns)
            })
            .collect();
        let backlog = ("Backlog".to_owned(), vec![1]);
        let todo = ("To do".to_owned(), vec![4, 3]);
        let doing = ("In progress".to_owned(), vec![5, 2]);
        assert_eq!(board.len(), 2);
        assert!(board.contains(&(StatusGroup::Todo, vec![backlog, todo])));
        assert!(board.contains(&(StatusGroup::InProgress, vec![doing])));
        assert_eq!(
            shape(TaskGroup::Project),
            [
                ("Quill".to_owned(), vec![4]),
                ("Pine".to_owned(), vec![4, 2, 1]),
                ("old".to_owned(), vec![5]),
                ("No project".to_owned(), vec![3]),
            ]
        );
        assert_eq!(
            shape(TaskGroup::Priority),
            [
                ("High".to_owned(), vec![2]),
                ("No priority".to_owned(), vec![5, 4, 3, 1])
            ]
        );
    }

    #[test]
    fn counts_and_row_times_follow_the_filter_and_the_sort() {
        let tasks = [
            task(1, json!({ "state": "done" })),
            task(10, json!({ "type": "question", "due": "2026-12-21" })),
            task(12, json!({ "updatedAt": "2026-12-14T09:00:00.000Z" })),
        ];
        let all = with_status(&tasks);
        let now = parse_ms("2026-12-14T10:00:00.000Z").expect("a time");
        assert_eq!(
            counts(&all, now),
            Counts {
                open: 2,
                needs_you: 1,
                added_this_week: 2
            }
        );
        assert_eq!(when(&tasks[2], TaskSort::Added, now), "2d");
        assert_eq!(when(&tasks[2], TaskSort::Changed, now), "1h");
        assert_eq!(when(&tasks[1], TaskSort::Due, now), "21 Dec");
        assert_eq!(when(&tasks[2], TaskSort::Due, now), "2d");
    }
}
