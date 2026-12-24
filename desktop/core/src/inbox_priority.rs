//! The Inbox's Priority first order, and the task pill on a thread's row
//! (docs/guide.md, "The list"). A thread ranks by the most pressing open
//! task linked to it: urgent, overdue or due today first, then high, then
//! due in the next few days, then medium. Low and untasked threads keep the
//! Needs you first order below them, so a quiet low-priority thread never
//! jumps a thread that's waiting on Mike.
//!
//! A subtask with no priority or due date of its own takes its parent's,
//! as agents add subtasks under Mike's tasks without either.
use crate::project_tasks::{Priority, ProjectTask};
use chrono::NaiveDate;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};

/// The tier of a thread with no task that ranks: low, none, or no task.
pub const UNRANKED: u8 = 4;

/// How many days out a due date still counts as soon.
pub const SOON_DAYS: i64 = 3;

/// The open task a thread's row shows and sorts by.
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadTask {
    pub task_id: String,
    pub project_id: String,
    pub number: u32,
    pub title: String,
    /// Its own, or else the nearest parent's.
    pub priority: Option<Priority>,
    pub due: Option<NaiveDate>,
    /// 0 is most pressing, `UNRANKED` doesn't rank.
    pub tier: u8,
}

impl ThreadTask {
    /// Something to show on the row: a priority or a due date.
    pub fn shows(&self) -> bool {
        self.priority.is_some() || self.due.is_some()
    }
}

/// Where a priority and due date put a task, today being `today`.
pub fn tier(priority: Option<Priority>, due: Option<NaiveDate>, today: NaiveDate) -> u8 {
    let days = due.map(|d| (d - today).num_days());
    if priority == Some(Priority::Urgent) || days.is_some_and(|d| d <= 0) {
        0
    } else if priority == Some(Priority::High) {
        1
    } else if days.is_some_and(|d| d <= SOON_DAYS) {
        2
    } else if matches!(priority, Some(Priority::Medium | Priority::Other)) {
        3
    } else {
        UNRANKED
    }
}

/// A task's due date as a day: the wire's `2026-12-21` or a time on it.
pub fn due_day(due: Option<&str>) -> Option<NaiveDate> {
    due.and_then(|s| s.get(..10))
        .and_then(|day| day.parse::<NaiveDate>().ok())
}

/// The next local midnight, when a task due tomorrow is due today.
pub fn next_midnight_ms() -> i64 {
    let tomorrow = chrono::Local::now()
        .date_naive()
        .succ_opt()
        .unwrap_or(NaiveDate::MAX);
    tomorrow
        .and_hms_opt(0, 0, 0)
        .and_then(|t| t.and_local_timezone(chrono::Local).earliest())
        .map(|t| t.timestamp_millis())
        .unwrap_or(i64::MAX)
}

/// Changes whenever anything the index reads does, so the app can keep the
/// index (and the Inbox's order) until then without building it each frame.
pub fn fingerprint<'a>(tasks: impl IntoIterator<Item = &'a ProjectTask>) -> u64 {
    let mut h = DefaultHasher::new();
    for t in tasks {
        t.id.hash(&mut h);
        t.rev.hash(&mut h);
        t.state.hash(&mut h);
        t.priority.hash(&mut h);
        t.due.hash(&mut h);
        t.parent_id.hash(&mut h);
        t.thread_ids.hash(&mut h);
        t.number.hash(&mut h);
        t.title.hash(&mut h);
        t.closing
            .as_ref()
            .map(|c| (&c.thread_id, c.on))
            .hash(&mut h);
    }
    h.finish()
}

/// Each thread's most pressing open task. Done and dropped tasks don't
/// count, nor one an agent finished in that thread (it waits there for the
/// user's tick, not for more work).
pub fn thread_tasks<'a>(
    tasks: impl IntoIterator<Item = &'a ProjectTask>,
    today: NaiveDate,
) -> HashMap<String, ThreadTask> {
    let tasks: Vec<&ProjectTask> = tasks.into_iter().collect();
    let by_id: HashMap<&str, &ProjectTask> = tasks.iter().map(|t| (t.id.as_str(), *t)).collect();
    let mut out: HashMap<String, ThreadTask> = HashMap::new();
    for task in &tasks {
        if task.state.closed() || task.thread_ids.is_empty() {
            continue;
        }
        let (priority, due) = inherited(task, &by_id);
        let candidate = ThreadTask {
            task_id: task.id.clone(),
            project_id: task.project_id.clone(),
            number: task.number,
            title: task.title.clone(),
            priority,
            due,
            tier: tier(priority, due, today),
        };
        for thread in &task.thread_ids {
            let closing_here = task
                .closing
                .as_ref()
                .is_some_and(|c| &c.thread_id == thread);
            if closing_here {
                continue;
            }
            match out.get(thread) {
                Some(best) if !better(&candidate, best) => {}
                _ => {
                    out.insert(thread.clone(), candidate.clone());
                }
            }
        }
    }
    out
}

/// A task's priority and due date, each its own or its nearest parent's.
fn inherited(
    task: &ProjectTask,
    by_id: &HashMap<&str, &ProjectTask>,
) -> (Option<Priority>, Option<NaiveDate>) {
    let mut priority = task.priority;
    let mut due = due_day(task.due.as_deref());
    let mut parent = task.parent_id.as_deref();
    // Deep enough for any real tree, and a cycle can't loop for ever.
    for _ in 0..16 {
        if priority.is_some() && due.is_some() {
            break;
        }
        let Some(p) = parent.and_then(|id| by_id.get(id)) else {
            break;
        };
        priority = priority.or(p.priority);
        due = due.or_else(|| due_day(p.due.as_deref()));
        parent = p.parent_id.as_deref();
    }
    (priority, due)
}

pub(crate) fn rank(p: Option<Priority>) -> u8 {
    match p {
        Some(Priority::Urgent) => 0,
        Some(Priority::High) => 1,
        Some(Priority::Medium | Priority::Other) => 2,
        Some(Priority::Low) => 3,
        None => 4,
    }
}

/// The task to show for a thread: the lower tier, then the higher
/// priority, the sooner due date, something to show at all, the lower number.
fn better(a: &ThreadTask, b: &ThreadTask) -> bool {
    let key = |t: &ThreadTask| {
        (
            t.tier,
            rank(t.priority),
            t.due.unwrap_or(NaiveDate::MAX),
            !t.shows(),
            t.number,
        )
    };
    key(a) < key(b)
}

/// A row pill's words, for its tooltip, its accessible name and the specs:
/// "#57 Remind ticket holders · Urgent priority · Due today".
pub fn pill_label(task: &ThreadTask, today: NaiveDate) -> String {
    let mut parts = vec![format!("#{} {}", task.number, task.title)];
    if let Some(p) = task.priority {
        parts.push(format!("{} priority", p.label()));
    }
    if let Some(due) = task.due {
        let day = crate::task_capture::due_label(due, today);
        let day = match day.as_str() {
            "Today" | "Tomorrow" => day.to_lowercase(),
            _ => day,
        };
        parts.push(format!("Due {day}"));
    }
    parts.join(" · ")
}

/// Each thread's tier, for `inbox::sections_prioritized`.
pub fn tiers(index: &HashMap<String, ThreadTask>) -> HashMap<String, u8> {
    index
        .iter()
        .filter(|(_, t)| t.tier < UNRANKED)
        .map(|(id, t)| (id.clone(), t.tier))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task(v: serde_json::Value) -> ProjectTask {
        let mut base = json!({
            "id": "t", "number": 1, "projectId": "p", "title": "A task",
            "state": "todo", "threadIds": [],
        });
        for (k, val) in v.as_object().unwrap() {
            base[k] = val.clone();
        }
        serde_json::from_value(base).unwrap()
    }

    fn day(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    #[test]
    fn tiers_go_urgent_or_due_then_high_then_soon_then_medium() {
        let today = day("2026-12-18");
        assert_eq!(tier(Some(Priority::Urgent), None, today), 0);
        assert_eq!(tier(None, Some(day("2026-12-18")), today), 0);
        assert_eq!(tier(Some(Priority::Low), Some(day("2026-12-10")), today), 0);
        assert_eq!(tier(Some(Priority::High), None, today), 1);
        assert_eq!(tier(None, Some(day("2026-12-21")), today), 2);
        assert_eq!(tier(Some(Priority::Medium), None, today), 3);
        assert_eq!(
            tier(Some(Priority::Medium), Some(day("2027-01-01")), today),
            3
        );
        assert_eq!(tier(Some(Priority::Low), None, today), UNRANKED);
        assert_eq!(tier(None, Some(day("2026-12-30")), today), UNRANKED);
        assert_eq!(tier(None, None, today), UNRANKED);
    }

    #[test]
    fn a_thread_takes_its_most_pressing_open_task() {
        let today = day("2026-12-18");
        let tasks = [
            task(json!({"id": "a", "number": 1, "priority": "medium", "threadIds": ["th"]})),
            task(json!({"id": "b", "number": 2, "priority": "high", "threadIds": ["th"]})),
            task(
                json!({"id": "c", "number": 3, "priority": "urgent", "state": "done", "threadIds": ["th"]}),
            ),
        ];
        let index = thread_tasks(&tasks, today);
        assert_eq!(index["th"].number, 2);
        assert_eq!(index["th"].tier, 1);
    }

    #[test]
    fn a_task_finished_in_the_thread_no_longer_ranks_it() {
        let today = day("2026-12-18");
        let tasks = [task(json!({
            "id": "a", "priority": "urgent", "threadIds": ["th", "other"],
            "closing": {"threadId": "th", "on": false},
        }))];
        let index = thread_tasks(&tasks, today);
        assert!(!index.contains_key("th"));
        assert_eq!(index["other"].tier, 0);
    }

    #[test]
    fn subtasks_take_their_parents_priority_and_due_date() {
        let today = day("2026-12-18");
        let tasks = [
            task(json!({"id": "top", "number": 27, "priority": "high", "due": "2026-12-20"})),
            task(json!({"id": "mid", "number": 30, "parentId": "top"})),
            task(
                json!({"id": "leaf", "number": 31, "parentId": "mid", "priority": "low", "threadIds": ["th"]}),
            ),
        ];
        let index = thread_tasks(&tasks, today);
        let t = &index["th"];
        assert_eq!(t.number, 31);
        assert_eq!(t.priority, Some(Priority::Low));
        assert_eq!(t.due, Some(day("2026-12-20")));
        assert_eq!(t.tier, 2);
    }

    #[test]
    fn a_parent_cycle_stops() {
        let today = day("2026-12-18");
        let tasks = [
            task(json!({"id": "a", "parentId": "b", "threadIds": ["th"]})),
            task(json!({"id": "b", "parentId": "a"})),
        ];
        let index = thread_tasks(&tasks, today);
        assert_eq!(index["th"].tier, UNRANKED);
        assert!(!index["th"].shows());
    }

    #[test]
    fn the_fingerprint_moves_with_a_priority_change() {
        let a = [task(json!({"id": "a", "threadIds": ["th"]}))];
        let b = [task(
            json!({"id": "a", "threadIds": ["th"], "priority": "high"}),
        )];
        assert_ne!(fingerprint(&a), fingerprint(&b));
        assert_eq!(fingerprint(&a), fingerprint(&a));
    }

    #[test]
    fn the_pill_names_the_task_its_priority_and_day() {
        let today = day("2026-12-18");
        let mut t = ThreadTask {
            task_id: "t".into(),
            project_id: "p".into(),
            number: 57,
            title: "Remind ticket holders".into(),
            priority: Some(Priority::Urgent),
            due: Some(today),
            tier: 0,
        };
        assert_eq!(
            pill_label(&t, today),
            "#57 Remind ticket holders · Urgent priority · Due today"
        );
        t.priority = None;
        t.due = Some(day("2026-12-21"));
        assert_eq!(
            pill_label(&t, today),
            "#57 Remind ticket holders · Due Mon 21 Dec"
        );
    }

    #[test]
    fn due_days_read_dates_and_times() {
        assert_eq!(
            due_day(Some("2026-12-24T09:00:00+08:00")),
            Some(day("2026-12-24"))
        );
        assert_eq!(due_day(Some("2026-12-24")), Some(day("2026-12-24")));
        assert_eq!(due_day(Some("soon")), None);
        assert_eq!(due_day(None), None);
    }
}
