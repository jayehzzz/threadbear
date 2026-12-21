//! The Tasks page's saved views
//! (docs/protocol/task-workspace.md, "Saved views (desktop)"): a name and a
//! filter the user made by saying a sentence, matched here with no model.
//! The left bar lists them under All tasks; `desktop-settings.json` keeps
//! them (`taskViews`).
//!
//! A clause this version can't read is kept as it came, so saving the list
//! loses nothing, and is ignored when matching. A value it doesn't know
//! matches nothing.

use crate::project_tasks::{Owner, ProjectTask, Status};
use crate::task_badge::{due_day, Rules};
use crate::task_view::{added_ms, changed_ms, Show, TaskGroup, TaskSort};
use chrono::{Datelike, Duration, FixedOffset, NaiveDate, TimeZone};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

pub const VIEWS_MAX: usize = 50;
pub const CLAUSES_MAX: usize = 12;
pub const VALUES_MAX: usize = 20;
pub const NAME_CHARS_MAX: usize = 40;
pub const VALUE_CHARS_MAX: usize = 200;
pub const PROMPT_CHARS_MAX: usize = 500;
/// `builtin` for the view that matches what the Tasks badge counts.
pub const PRESSING: &str = "pressing";

/// One view in the left bar.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// `"pressing"`: matches what the badge counts, and `filter` is unused.
    /// Any other value matches nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub builtin: Option<String>,
    #[serde(default)]
    pub filter: ViewFilter,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "lenient"
    )]
    pub sort: Option<TaskSort>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "lenient"
    )]
    pub group: Option<TaskGroup>,
    /// Fields a newer version wrote, kept as they are.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Every clause holds.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ViewFilter {
    #[serde(default)]
    pub all: Vec<Clause>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Clause {
    Known(Condition),
    /// A field or op this version doesn't know: saved back as it came, and
    /// ignored when matching.
    Unknown(Value),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Condition {
    pub field: Field,
    pub op: Op,
    pub values: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    Is,
    IsNot,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Field {
    Status,
    List,
    Priority,
    Due,
    Project,
    Tag,
    Kind,
    Owner,
    AddedBy,
    Threads,
    Title,
    Added,
    Changed,
}

impl Field {
    /// The fields a condition can be added for by hand, in the ＋ chip's
    /// order. `title` text comes only from the sentence.
    pub const PICKABLE: [Self; 12] = [
        Self::Status,
        Self::Priority,
        Self::Due,
        Self::Project,
        Self::Tag,
        Self::List,
        Self::Kind,
        Self::Owner,
        Self::AddedBy,
        Self::Threads,
        Self::Added,
        Self::Changed,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Status => "Status",
            Self::List => "List",
            Self::Priority => "Priority",
            Self::Due => "Due date",
            Self::Project => "Project",
            Self::Tag => "Tag",
            Self::Kind => "Type",
            Self::Owner => "Owner",
            Self::AddedBy => "Added by",
            Self::Threads => "Threads",
            Self::Title => "Title",
            Self::Added => "Added",
            Self::Changed => "Changed",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Status => "circle",
            Self::List => "tray",
            Self::Priority => "flag",
            Self::Due => "calendar",
            Self::Project => "folder",
            Self::Tag => "tag",
            Self::Kind => "ladybug",
            Self::Owner => "person.crop.circle",
            Self::AddedBy => "sparkle",
            Self::Threads => "bubble.left",
            Self::Title => "textformat",
            Self::Added | Self::Changed => "clock",
        }
    }

    /// Its fixed values, in menu order. None for the ones taken from the
    /// tasks (list, project, tag) and for title text.
    pub fn fixed_values(self) -> Option<&'static [&'static str]> {
        let values: &'static [&'static str] = match self {
            Self::Status => &["needsYou", "doing", "waiting", "todo", "done", "dropped"],
            Self::Priority => &["urgent", "high", "medium", "low", "none"],
            Self::Due => &[
                "overdue",
                "today",
                "tomorrow",
                "thisWeek",
                "next7Days",
                "thisMonth",
                "any",
                "none",
            ],
            Self::Kind => &["feature", "bug", "chore", "none"],
            Self::Owner => &["you", "agent", "none"],
            Self::AddedBy => &["you", "agent", "librarian"],
            Self::Threads => &["any", "none"],
            Self::Added | Self::Changed => &["today", "last7Days", "last30Days"],
            Self::List | Self::Project | Self::Tag | Self::Title => return None,
        };
        Some(values)
    }

    /// A value as a chip shows it. A project's is its id: the app puts the
    /// project's name in.
    pub fn value_label(self, value: &str) -> String {
        let word = match (self, value) {
            (Self::Status, "needsYou") => "Needs you",
            (Self::Status, "doing") => "In progress",
            (Self::Status, "waiting") => "Waiting",
            (Self::Status, "todo") => "To do",
            (Self::Status, "done") => "Done",
            (Self::Status, "dropped") => "Dropped",
            (Self::Priority, "urgent") => "Urgent",
            (Self::Priority, "high") => "High",
            (Self::Priority, "medium") => "Medium",
            (Self::Priority, "low") => "Low",
            (Self::Due, "overdue") => "Overdue",
            (Self::Due, "today") | (Self::Added | Self::Changed, "today") => "Today",
            (Self::Due, "tomorrow") => "Tomorrow",
            (Self::Due, "thisWeek") => "This week",
            (Self::Due, "next7Days") => "Next 7 days",
            (Self::Due, "thisMonth") => "This month",
            (Self::Due, "any") => "Any date",
            (Self::Due, "none") => "No date",
            (Self::Kind, "feature") => "Feature",
            (Self::Kind, "bug") => "Bug",
            (Self::Kind, "chore") => "Chore",
            (Self::Owner | Self::AddedBy, "you") => "You",
            (Self::Owner | Self::AddedBy, "agent") => "An agent",
            (Self::AddedBy, "librarian") => "The librarian",
            (Self::Threads, "any") => "Linked",
            (Self::Threads, "none") => "None linked",
            (Self::Added | Self::Changed, "last7Days") => "Last 7 days",
            (Self::Added | Self::Changed, "last30Days") => "Last 30 days",
            (Self::List, "none") => "No list",
            (Self::Project, "none") => "No project",
            (Self::Tag, "none") => "No tag",
            (_, "none") => "None",
            (Self::Title, text) => return format!("“{text}”"),
            (_, other) => other,
        };
        word.to_owned()
    }

    /// Whether the task matches one value. An unknown value matches nothing.
    fn matches(self, value: &str, task: &ProjectTask, status: Status, clock: &Clock) -> bool {
        let token = |want: &str| value.eq_ignore_ascii_case(want);
        let today = clock.today();
        match self {
            Self::Status => status_word(status).eq_ignore_ascii_case(value),
            Self::List => {
                let list = task
                    .list
                    .as_deref()
                    .map(str::trim)
                    .filter(|l| !l.is_empty());
                match list {
                    None => token("none"),
                    Some(list) => list.to_lowercase() == value.trim().to_lowercase(),
                }
            }
            Self::Priority => match task.priority {
                None => token("none"),
                Some(p) => token(p.wire()),
            },
            Self::Due => {
                let text = task.due.as_deref().map(str::trim).filter(|d| !d.is_empty());
                let Some(text) = text else {
                    return token("none");
                };
                let Some(day) = due_day(text, &clock.zone) else {
                    return false;
                };
                let monday =
                    today - Duration::days(i64::from(today.weekday().num_days_from_monday()));
                match value {
                    v if v.eq_ignore_ascii_case("overdue") => day < today,
                    v if v.eq_ignore_ascii_case("today") => day == today,
                    v if v.eq_ignore_ascii_case("tomorrow") => day == today + Duration::days(1),
                    v if v.eq_ignore_ascii_case("thisWeek") => {
                        day >= monday && day <= monday + Duration::days(6)
                    }
                    v if v.eq_ignore_ascii_case("next7Days") => {
                        day >= today && day <= today + Duration::days(6)
                    }
                    v if v.eq_ignore_ascii_case("thisMonth") => {
                        day.year() == today.year() && day.month() == today.month()
                    }
                    v if v.eq_ignore_ascii_case("any") => true,
                    _ => false,
                }
            }
            Self::Project => {
                if token("none") {
                    task.memberships().is_empty()
                } else {
                    task.memberships().iter().any(|id| id == value)
                }
            }
            Self::Tag => {
                if token("none") {
                    task.tags.is_empty()
                } else {
                    let want = value.trim().to_lowercase();
                    task.tags.iter().any(|t| t.trim().to_lowercase() == want)
                }
            }
            Self::Kind => match task.work_kind {
                None => token("none"),
                Some(kind) => token(kind.wire()),
            },
            Self::Owner => match &task.owner {
                None => token("none"),
                Some(Owner::You) => token("you"),
                Some(Owner::Agent) => token("agent"),
                Some(Owner::Person { .. } | Owner::Other) => false,
            },
            Self::AddedBy => {
                let by = task.by.as_deref().unwrap_or("you");
                ["you", "agent", "librarian"]
                    .iter()
                    .any(|known| token(known) && by.eq_ignore_ascii_case(known))
            }
            Self::Threads => match value {
                v if v.eq_ignore_ascii_case("any") => !task.thread_ids.is_empty(),
                v if v.eq_ignore_ascii_case("none") => task.thread_ids.is_empty(),
                _ => false,
            },
            Self::Title => task.title.to_lowercase().contains(&value.to_lowercase()),
            Self::Added | Self::Changed => {
                let ms = if self == Self::Added {
                    added_ms(task)
                } else {
                    changed_ms(task)
                };
                let day = if ms > 0 { clock.day_of_ms(ms) } else { None };
                let Some(day) = day else {
                    return false;
                };
                let since = match value {
                    v if v.eq_ignore_ascii_case("today") => 0,
                    v if v.eq_ignore_ascii_case("last7Days") => 6,
                    v if v.eq_ignore_ascii_case("last30Days") => 29,
                    _ => return false,
                };
                day >= today - Duration::days(since)
            }
        }
    }
}

/// A status as the `status` field names it.
pub fn status_word(status: Status) -> &'static str {
    match status {
        Status::NeedsYou => "needsYou",
        Status::Doing => "doing",
        Status::Waiting => "waiting",
        Status::Todo => "todo",
        Status::Done => "done",
        Status::Dropped => "dropped",
    }
}

/// When matching happens: now, and this machine's offset from UTC, which
/// turns a time into a local day.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Clock {
    pub now_ms: i64,
    pub zone: FixedOffset,
}

impl Clock {
    /// Now, where this machine is.
    pub fn local(now_ms: i64) -> Self {
        let zone = chrono::Local
            .timestamp_millis_opt(now_ms)
            .single()
            .map(|t| *t.offset())
            .unwrap_or_else(|| chrono::Offset::fix(&chrono::Utc));
        Self { now_ms, zone }
    }

    pub fn today(&self) -> NaiveDate {
        self.day_of_ms(self.now_ms).unwrap_or_default()
    }

    fn day_of_ms(&self, ms: i64) -> Option<NaiveDate> {
        self.zone
            .timestamp_millis_opt(ms)
            .single()
            .map(|t| t.date_naive())
    }
}

impl Condition {
    pub fn new(field: Field, op: Op, values: Vec<String>) -> Self {
        Self {
            field,
            op,
            values,
            extra: Map::new(),
        }
    }

    fn holds(&self, task: &ProjectTask, status: Status, clock: &Clock) -> bool {
        let any = self
            .values
            .iter()
            .any(|v| self.field.matches(v, task, status, clock));
        match self.op {
            Op::Is => any,
            Op::IsNot => !any,
        }
    }

    /// Whether it says `is` one of these.
    fn is_any_of(&self, field: Field, words: &[&str]) -> bool {
        self.field == field
            && self.op == Op::Is
            && self
                .values
                .iter()
                .any(|v| words.iter().any(|w| v.eq_ignore_ascii_case(w)))
    }
}

impl ViewFilter {
    pub fn of(clauses: Vec<Condition>) -> Self {
        Self {
            all: clauses.into_iter().map(Clause::Known).collect(),
            extra: Map::new(),
        }
    }

    pub fn conditions(&self) -> impl Iterator<Item = (usize, &Condition)> {
        self.all.iter().enumerate().filter_map(|(i, c)| match c {
            Clause::Known(c) => Some((i, c)),
            Clause::Unknown(_) => None,
        })
    }

    fn condition_mut(&mut self, at: usize) -> Option<&mut Condition> {
        match self.all.get_mut(at) {
            Some(Clause::Known(c)) => Some(c),
            _ => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.all.is_empty()
    }

    /// Clicking a chip's op: is becomes is not, and back.
    pub fn flip_op(&mut self, at: usize) {
        if let Some(c) = self.condition_mut(at) {
            c.op = match c.op {
                Op::Is => Op::IsNot,
                Op::IsNot => Op::Is,
            };
        }
    }

    /// Ticking a value in a chip's menu, or unticking it. Unticking the last
    /// one takes the clause away.
    pub fn toggle_value(&mut self, at: usize, value: &str) {
        let Some(c) = self.condition_mut(at) else {
            return;
        };
        if let Some(i) = c.values.iter().position(|v| v == value) {
            c.values.remove(i);
            if c.values.is_empty() {
                self.all.remove(at);
            }
        } else if c.values.len() < VALUES_MAX {
            c.values.push(clip(value, VALUE_CHARS_MAX));
        }
    }

    pub fn remove(&mut self, at: usize) {
        if at < self.all.len() {
            self.all.remove(at);
        }
    }

    /// The ＋ chip: a new `is` clause with one value. False when there's no
    /// room for another.
    pub fn add(&mut self, field: Field, value: &str) -> bool {
        if self.all.len() >= CLAUSES_MAX {
            return false;
        }
        self.all.push(Clause::Known(Condition::new(
            field,
            Op::Is,
            vec![clip(value, VALUE_CHARS_MAX)],
        )));
        true
    }

    /// The single value of its only `is` clause for `field`, as a new task
    /// made in the view takes it (a tag view's tag).
    pub fn find_only_value(&self, field: Field) -> Option<&str> {
        let mut found = self.conditions().filter(|(_, c)| c.field == field);
        let (_, c) = found.next()?;
        if found.next().is_some() || c.op != Op::Is || c.values.len() != 1 {
            return None;
        }
        c.values
            .first()
            .map(String::as_str)
            .filter(|v| !v.eq_ignore_ascii_case("none"))
    }
}

impl TaskView {
    pub fn is_pressing(&self) -> bool {
        self.builtin.as_deref() == Some(PRESSING)
    }

    /// Whether a task shows in it. `pressing` is the badge's rules, for the
    /// built-in Pressing view.
    pub fn matches(
        &self,
        task: &ProjectTask,
        status: Status,
        clock: &Clock,
        pressing: &Rules,
    ) -> bool {
        match self.builtin.as_deref() {
            Some(PRESSING) => pressing.matches(task, status, clock.today()),
            Some(_) => false,
            None => self.filter.all.iter().all(|c| match c {
                Clause::Known(c) => c.holds(task, status, clock),
                Clause::Unknown(_) => true,
            }),
        }
    }

    /// Done and dropped tasks show in a view that asks for them by status.
    pub fn shows_closed(&self) -> bool {
        self.filter
            .conditions()
            .any(|(_, c)| c.is_any_of(Field::Status, &["done", "dropped"]))
    }

    /// Tasks an agent or the librarian added show in a view that asks for them.
    pub fn shows_agent_added(&self) -> bool {
        self.filter
            .conditions()
            .any(|(_, c)| c.is_any_of(Field::AddedBy, &["agent", "librarian"]))
    }

    /// The filter menu's switches as they apply in this view: never hiding
    /// what it asks for.
    pub fn show(&self, base: Show) -> Show {
        Show {
            closed: base.closed || self.shows_closed(),
            agent_added: base.agent_added || self.shows_agent_added(),
            ..base
        }
    }

    /// Its icon in the left bar: the starters keep the ones they had as
    /// fixed filters, the rest take their first clause's field's.
    pub fn symbol(&self) -> &'static str {
        if self.is_pressing() {
            return "flame";
        }
        if let Some((_, icon)) = starters_with_icons()
            .into_iter()
            .find(|(s, _)| s.builtin.is_none() && s.filter.all == self.filter.all)
        {
            return icon;
        }
        self.filter
            .conditions()
            .next()
            .map_or("line.3.horizontal.decrease", |(_, c)| c.field.symbol())
    }
}

/// A name for the left bar: trimmed and at most 40 characters. None when
/// nothing's left.
pub fn tidy_name(name: &str) -> Option<String> {
    let name = clip(name.trim(), NAME_CHARS_MAX);
    let name = name.trim().to_owned();
    (!name.is_empty()).then_some(name)
}

fn clip(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

/// A fresh id, "v_" and base 36, not one already taken.
pub fn new_view_id(seed: u64, taken: &[TaskView]) -> String {
    let mut seed = seed;
    loop {
        let mut digits = base36(seed);
        while digits.len() < 6 {
            digits.insert(0, '0');
        }
        digits.truncate(18);
        let id = format!("v_{digits}");
        if !taken.iter().any(|v| v.id == id) {
            return id;
        }
        seed = seed.wrapping_add(1);
    }
}

fn base36(mut n: u64) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    loop {
        out.push(DIGITS[(n % 36) as usize]);
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// FNV-1a, for a tag view's id that comes out the same every time.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn starter(id: &str, name: &str, clauses: Vec<Condition>) -> TaskView {
    TaskView {
        id: id.to_owned(),
        name: name.to_owned(),
        prompt: None,
        builtin: None,
        filter: ViewFilter::of(clauses),
        sort: None,
        group: None,
        extra: Map::new(),
    }
}

fn is(field: Field, value: &str) -> Condition {
    Condition::new(field, Op::Is, vec![value.to_owned()])
}

/// The five fixed starters and the icons the fixed filters had.
fn starters_with_icons() -> Vec<(TaskView, &'static str)> {
    let mut pressing = starter("v_pressing", "Pressing", vec![]);
    pressing.builtin = Some(PRESSING.to_owned());
    vec![
        (
            starter(
                "v_needsyou",
                "Needs you",
                vec![is(Field::Status, "needsYou")],
            ),
            "questionmark.circle",
        ),
        (pressing, "flame"),
        (
            starter(
                "v_upnext",
                "Up next",
                vec![is(Field::Status, "todo"), is(Field::List, "Up next")],
            ),
            "arrow.right.circle",
        ),
        (
            starter(
                "v_backlog",
                "Backlog",
                vec![is(Field::Status, "todo"), is(Field::List, "Backlog")],
            ),
            "tray",
        ),
        (
            starter(
                "v_noproject",
                "No project",
                vec![is(Field::Project, "none")],
            ),
            "square",
        ),
    ]
}

/// The views a user starts with, made once the first task list has
/// arrived: the old fixed filters, then a view per tag on an open task.
pub fn starter_views<'a>(tags: impl IntoIterator<Item = &'a str>) -> Vec<TaskView> {
    let mut views: Vec<TaskView> = starters_with_icons().into_iter().map(|(v, _)| v).collect();
    let mut tags: Vec<&str> = tags
        .into_iter()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect();
    tags.sort_by_key(|t| t.to_lowercase());
    tags.dedup_by_key(|t| t.to_lowercase());
    for tag in tags {
        if views.len() >= VIEWS_MAX {
            break;
        }
        let id = new_view_id(hash(&tag.to_lowercase()), &views);
        let value = clip(tag, VALUE_CHARS_MAX);
        let name = tidy_name(tag).unwrap_or_else(|| value.clone());
        views.push(starter(&id, &name, vec![is(Field::Tag, &value)]));
    }
    views
}

/// The tags the starters make views for: those on open tasks.
pub fn list_open_tags(tasks: &[&ProjectTask]) -> Vec<String> {
    tasks
        .iter()
        .filter(|t| !t.state.closed())
        .flat_map(|t| t.tags.iter().cloned())
        .collect()
}

/// `tasks.parseView`'s answer.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedView {
    #[serde(default, deserialize_with = "lenient")]
    pub view: Option<ParsedDraft>,
    #[serde(default, deserialize_with = "lenient_list")]
    pub unused: Vec<String>,
    #[serde(default, deserialize_with = "lenient")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedDraft {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub filter: ViewFilter,
    #[serde(default, deserialize_with = "lenient")]
    pub sort: Option<TaskSort>,
    #[serde(default, deserialize_with = "lenient")]
    pub group: Option<TaskGroup>,
}

impl ParsedView {
    /// The one amber line under the chips: what couldn't be used, or why
    /// nothing could.
    pub fn note(&self) -> Option<String> {
        let unused: Vec<&str> = self
            .unused
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        if self.view.is_none() {
            return Some(
                self.reason
                    .clone()
                    .filter(|r| !r.trim().is_empty())
                    .unwrap_or_else(|| "Couldn't read that. Add conditions by hand.".to_owned()),
            );
        }
        (!unused.is_empty()).then(|| format!("Couldn't use: {}", unused.join(", ")))
    }
}

/// A field that can't be read is left out rather than failing the whole.
fn lenient<'de, D: Deserializer<'de>, T: DeserializeOwned>(d: D) -> Result<Option<T>, D::Error> {
    let value = Option::<Value>::deserialize(d)?;
    Ok(value.and_then(|v| serde_json::from_value(v).ok()))
}

fn lenient_list<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<String>, D::Error> {
    let value = Option::<Value>::deserialize(d)?;
    Ok(value
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect())
}

/// `taskViews` as `desktop-settings.json` has it: a view that can't be
/// read is left out (and logged), not the whole list.
pub fn read_list<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Vec<TaskView>>, D::Error> {
    let Some(items) = Option::<Vec<Value>>::deserialize(d)? else {
        return Ok(None);
    };
    Ok(Some(
        items
            .into_iter()
            .filter_map(crate::wire::read::<TaskView>)
            .collect(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_tasks::decode_list;
    use crate::task_badge::Rule;
    use serde_json::json;

    fn day(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    /// Noon on a day, in UTC+8.
    fn clock_on(date: &str) -> Clock {
        let zone = FixedOffset::east_opt(8 * 3600).unwrap();
        let noon = zone
            .from_local_datetime(&day(date).and_hms_opt(12, 0, 0).unwrap())
            .single()
            .unwrap();
        Clock {
            now_ms: noon.timestamp_millis(),
            zone,
        }
    }

    fn task(extra: Value) -> ProjectTask {
        let mut v = json!({ "id": "t", "number": 1, "projectId": "p", "type": "task", "title": "Fix the Upload button", "state": "todo", "threadIds": [], "order": 1, "rev": 1 });
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        decode_list(&json!([v])).remove(0)
    }

    fn view(clauses: Value) -> TaskView {
        serde_json::from_value(
            json!({ "id": "v_test01", "name": "Test", "filter": { "all": clauses } }),
        )
        .unwrap()
    }

    fn hit(clauses: Value, t: &ProjectTask, status: Status, clock: &Clock) -> bool {
        view(clauses).matches(t, status, clock, &Rules::default())
    }

    fn one(field: &str, op: &str, values: &[&str]) -> Value {
        json!([{ "field": field, "op": op, "values": values }])
    }

    #[test]
    fn status_matches_the_live_status_with_both_ops() {
        let c = clock_on("2026-12-16");
        let t = task(json!({}));
        assert!(hit(
            one("status", "is", &["needsYou"]),
            &t,
            Status::NeedsYou,
            &c
        ));
        assert!(!hit(
            one("status", "is", &["needsYou"]),
            &t,
            Status::Todo,
            &c
        ));
        assert!(hit(
            one("status", "is", &["todo", "doing"]),
            &t,
            Status::Doing,
            &c
        ));
        assert!(hit(
            one("status", "isNot", &["done", "dropped"]),
            &t,
            Status::Waiting,
            &c
        ));
        assert!(!hit(
            one("status", "isNot", &["done", "dropped"]),
            &t,
            Status::Done,
            &c
        ));
        for (status, word) in [
            (Status::Todo, "todo"),
            (Status::Doing, "doing"),
            (Status::NeedsYou, "needsYou"),
            (Status::Waiting, "waiting"),
            (Status::Done, "done"),
            (Status::Dropped, "dropped"),
        ] {
            assert!(hit(one("status", "is", &[word]), &t, status, &c), "{word}");
        }
    }

    #[test]
    fn list_tag_and_title_compare_without_case() {
        let c = clock_on("2026-12-16");
        let t = task(json!({ "list": "Up next", "tags": ["Design", "weekend"] }));
        assert!(hit(one("list", "is", &["up NEXT"]), &t, Status::Todo, &c));
        assert!(!hit(one("list", "is", &["none"]), &t, Status::Todo, &c));
        assert!(hit(
            one("list", "is", &["none"]),
            &task(json!({})),
            Status::Todo,
            &c
        ));
        assert!(hit(one("tag", "is", &["design"]), &t, Status::Todo, &c));
        assert!(hit(one("tag", "isNot", &["Work"]), &t, Status::Todo, &c));
        assert!(!hit(one("tag", "is", &["none"]), &t, Status::Todo, &c));
        assert!(hit(
            one("tag", "is", &["none"]),
            &task(json!({})),
            Status::Todo,
            &c
        ));
        assert!(hit(one("title", "is", &["upload"]), &t, Status::Todo, &c));
        assert!(!hit(
            one("title", "is", &["download"]),
            &t,
            Status::Todo,
            &c
        ));
        assert!(hit(
            one("title", "isNot", &["download"]),
            &t,
            Status::Todo,
            &c
        ));
    }

    #[test]
    fn priority_kind_owner_and_threads() {
        let c = clock_on("2026-12-16");
        let t = task(
            json!({ "priority": "high", "kind": "bug", "owner": { "kind": "you" }, "threadIds": ["th"] }),
        );
        let bare = task(json!({}));
        assert!(hit(
            one("priority", "is", &["urgent", "high"]),
            &t,
            Status::Todo,
            &c
        ));
        assert!(!hit(one("priority", "is", &["none"]), &t, Status::Todo, &c));
        assert!(hit(
            one("priority", "is", &["none"]),
            &bare,
            Status::Todo,
            &c
        ));
        assert!(hit(one("kind", "is", &["bug"]), &t, Status::Todo, &c));
        assert!(hit(one("kind", "is", &["none"]), &bare, Status::Todo, &c));
        assert!(hit(one("owner", "is", &["you"]), &t, Status::Todo, &c));
        assert!(hit(one("owner", "is", &["none"]), &bare, Status::Todo, &c));
        let agent = task(json!({ "owner": { "kind": "agent" } }));
        assert!(hit(
            one("owner", "is", &["agent"]),
            &agent,
            Status::Todo,
            &c
        ));
        let person = task(json!({ "owner": { "kind": "person", "name": "Wayne" } }));
        assert!(!hit(
            one("owner", "is", &["you", "agent", "none"]),
            &person,
            Status::Todo,
            &c
        ));
        assert!(hit(one("threads", "is", &["any"]), &t, Status::Todo, &c));
        assert!(hit(
            one("threads", "is", &["none"]),
            &bare,
            Status::Todo,
            &c
        ));
    }

    #[test]
    fn project_is_any_membership_and_none_is_in_no_project() {
        let c = clock_on("2026-12-16");
        let shared = task(json!({ "projectIds": ["p_a", "p_b"] }));
        let loose = task(json!({ "projectId": "unfiled" }));
        assert!(hit(
            one("project", "is", &["p_b"]),
            &shared,
            Status::Todo,
            &c
        ));
        assert!(
            !hit(one("project", "is", &["P_B"]), &shared, Status::Todo, &c),
            "ids are exact"
        );
        assert!(hit(
            one("project", "is", &["none"]),
            &loose,
            Status::Todo,
            &c
        ));
        assert!(hit(
            one("project", "isNot", &["none"]),
            &shared,
            Status::Todo,
            &c
        ));
    }

    #[test]
    fn added_by_takes_a_task_with_no_by_as_the_users() {
        let c = clock_on("2026-12-16");
        assert!(hit(
            one("addedBy", "is", &["you"]),
            &task(json!({})),
            Status::Todo,
            &c
        ));
        assert!(hit(
            one("addedBy", "is", &["librarian"]),
            &task(json!({ "by": "librarian" })),
            Status::Todo,
            &c
        ));
        assert!(!hit(
            one("addedBy", "is", &["you"]),
            &task(json!({ "by": "agent" })),
            Status::Todo,
            &c
        ));
    }

    fn due(date: &str) -> ProjectTask {
        task(json!({ "due": date }))
    }

    #[test]
    fn due_tokens_on_a_wednesday() {
        // Wednesday 16 Dec 2026: the week is Mon 14 to Sun 20.
        let c = clock_on("2026-12-16");
        let is_due =
            |token: &str, date: &str| hit(one("due", "is", &[token]), &due(date), Status::Todo, &c);
        assert!(is_due("overdue", "2026-12-15") && !is_due("overdue", "2026-12-16"));
        assert!(is_due("today", "2026-12-16") && !is_due("today", "2026-12-17"));
        assert!(is_due("tomorrow", "2026-12-17"));
        assert!(is_due("thisWeek", "2026-12-14") && is_due("thisWeek", "2026-12-20"));
        assert!(!is_due("thisWeek", "2026-12-13") && !is_due("thisWeek", "2026-12-21"));
        assert!(is_due("next7Days", "2026-12-16") && is_due("next7Days", "2026-12-22"));
        assert!(!is_due("next7Days", "2026-12-23") && !is_due("next7Days", "2026-12-15"));
        assert!(is_due("thisMonth", "2026-12-01") && is_due("thisMonth", "2026-12-31"));
        assert!(!is_due("thisMonth", "2027-01-01") && !is_due("thisMonth", "2025-12-16"));
        assert!(is_due("any", "2027-05-01"));
        assert!(hit(
            one("due", "is", &["none"]),
            &task(json!({})),
            Status::Todo,
            &c
        ));
        assert!(!is_due("none", "2026-12-16"));
    }

    #[test]
    fn due_tokens_across_a_year_and_a_week_edge() {
        // Sunday 3 Jan 2027: its week began Monday 28 Dec 2026.
        let c = clock_on("2027-01-03");
        let is_due =
            |token: &str, date: &str| hit(one("due", "is", &[token]), &due(date), Status::Todo, &c);
        assert!(is_due("thisWeek", "2026-12-28") && is_due("thisWeek", "2027-01-03"));
        assert!(!is_due("thisWeek", "2027-01-04"));
        assert!(!is_due("thisMonth", "2026-12-31") && is_due("thisMonth", "2027-01-31"));
        assert!(is_due("overdue", "2026-12-31"));
        // Monday 29 Feb 2028, a leap day, at the start of its week.
        let c = clock_on("2028-02-28");
        let is_due =
            |token: &str, date: &str| hit(one("due", "is", &[token]), &due(date), Status::Todo, &c);
        assert!(is_due("tomorrow", "2028-02-29"));
        assert!(is_due("thisWeek", "2028-02-28") && is_due("thisWeek", "2028-03-05"));
        assert!(is_due("next7Days", "2028-03-05") && !is_due("next7Days", "2028-03-06"));
        assert!(!is_due("thisMonth", "2028-03-01"));
    }

    #[test]
    fn a_due_time_falls_on_the_local_day() {
        // 23:30 UTC on the 15th is 07:30 on the 16th in UTC+8.
        let c = clock_on("2026-12-16");
        assert!(hit(
            one("due", "is", &["today"]),
            &due("2026-12-15T23:30:00Z"),
            Status::Todo,
            &c
        ));
    }

    #[test]
    fn added_and_changed_count_back_from_today() {
        let c = clock_on("2026-12-16");
        let at = |created: &str, updated: &str| {
            task(json!({ "createdAt": created, "updatedAt": updated }))
        };
        let t = at("2026-12-10T02:00:00Z", "2026-12-16T01:00:00Z");
        assert!(hit(
            one("added", "is", &["last7Days"]),
            &t,
            Status::Todo,
            &c
        ));
        assert!(!hit(one("added", "is", &["today"]), &t, Status::Todo, &c));
        assert!(hit(one("changed", "is", &["today"]), &t, Status::Todo, &c));
        let old = at("2026-11-01T02:00:00Z", "2026-11-17T02:00:00Z");
        assert!(!hit(
            one("added", "is", &["last30Days"]),
            &old,
            Status::Todo,
            &c
        ));
        assert!(hit(
            one("changed", "is", &["last30Days"]),
            &old,
            Status::Todo,
            &c
        ));
        assert!(!hit(
            one("changed", "is", &["last7Days"]),
            &old,
            Status::Todo,
            &c
        ));
        // 16:30 UTC on the 15th is half past midnight on the 16th in UTC+8.
        let early = at("2026-12-15T16:30:00Z", "2026-12-15T16:30:00Z");
        assert!(hit(
            one("added", "is", &["today"]),
            &early,
            Status::Todo,
            &c
        ));
    }

    #[test]
    fn an_unknown_value_matches_nothing_and_every_clause_must_hold() {
        let c = clock_on("2026-12-16");
        let t = task(json!({ "priority": "high" }));
        assert!(!hit(
            one("priority", "is", &["critical"]),
            &t,
            Status::Todo,
            &c
        ));
        assert!(hit(
            one("priority", "isNot", &["critical"]),
            &t,
            Status::Todo,
            &c
        ));
        assert!(!hit(
            one("due", "is", &["someday"]),
            &due("2026-12-16"),
            Status::Todo,
            &c
        ));
        let both = json!([
            { "field": "priority", "op": "is", "values": ["high"] },
            { "field": "status", "op": "is", "values": ["doing"] },
        ]);
        assert!(!hit(both.clone(), &t, Status::Todo, &c));
        assert!(hit(both, &t, Status::Doing, &c));
    }

    #[test]
    fn a_clause_it_cannot_read_survives_a_save_and_is_ignored() {
        let text = json!({
            "id": "v_abc123", "name": "Soon", "prompt": "soon", "color": "red",
            "filter": { "all": [
                { "field": "estimate", "op": "is", "values": ["small"] },
                { "field": "priority", "op": "near", "values": ["high"] },
                { "field": "priority", "op": "is", "values": ["high"], "weight": 2 },
            ], "any": [] },
            "sort": "random", "group": "status"
        });
        let read: TaskView = serde_json::from_value(text.clone()).unwrap();
        assert_eq!(read.filter.conditions().count(), 1);
        assert_eq!(read.sort, None, "an unknown sort is left out");
        assert_eq!(read.group, Some(TaskGroup::Status));
        let written = serde_json::to_value(&read).unwrap();
        assert_eq!(written["filter"], text["filter"]);
        assert_eq!(written["color"], "red");
        let c = clock_on("2026-12-16");
        assert!(read.matches(
            &task(json!({ "priority": "high" })),
            Status::Todo,
            &c,
            &Rules::default()
        ));
        assert!(!read.matches(&task(json!({})), Status::Todo, &c, &Rules::default()));
    }

    #[test]
    fn a_list_drops_only_the_view_it_cannot_read() {
        #[derive(Deserialize)]
        struct Holder {
            #[serde(default, deserialize_with = "read_list")]
            views: Option<Vec<TaskView>>,
        }
        let h: Holder = serde_json::from_value(json!({ "views": [
            { "id": "v_aaaaaa", "name": "A", "filter": { "all": [] } },
            { "name": 4 },
        ] }))
        .unwrap();
        assert_eq!(h.views.unwrap().len(), 1);
        let none: Holder = serde_json::from_value(json!({})).unwrap();
        assert!(none.views.is_none());
        let empty: Holder = serde_json::from_value(json!({ "views": [] })).unwrap();
        assert_eq!(empty.views, Some(vec![]));
    }

    #[test]
    fn writes_the_contracts_shape() {
        let mut v = view(one("priority", "isNot", &["low"]));
        v.sort = Some(TaskSort::Due);
        let written = serde_json::to_value(&v).unwrap();
        assert_eq!(
            written,
            json!({ "id": "v_test01", "name": "Test", "filter": { "all": [
                { "field": "priority", "op": "isNot", "values": ["low"] }
            ] }, "sort": "due" })
        );
    }

    #[test]
    fn the_switches_give_way_to_what_a_view_asks_for() {
        let base = Show::default();
        let closed = view(one("status", "is", &["done"]));
        assert!(closed.show(base).closed);
        assert!(!view(one("status", "isNot", &["done"])).show(base).closed);
        assert!(!view(one("status", "is", &["todo"])).show(base).closed);
        let hidden = Show {
            agent_added: false,
            ..base
        };
        assert!(
            view(one("addedBy", "is", &["librarian"]))
                .show(hidden)
                .agent_added
        );
        assert!(
            !view(one("addedBy", "is", &["you"]))
                .show(hidden)
                .agent_added
        );
        assert!(
            !view(one("addedBy", "isNot", &["agent"]))
                .show(hidden)
                .agent_added
        );
    }

    /// Today's fixed filters, as task_workspace.rs had them.
    fn old_filter(name: &str, t: &ProjectTask, status: Status) -> bool {
        match name {
            "Needs you" => status == Status::NeedsYou,
            "Up next" => t.workspace_group(status) == "Up next",
            "Backlog" => t.workspace_group(status) == "Backlog",
            "No project" => t.memberships().is_empty(),
            tag => t.tags.iter().any(|x| x == tag),
        }
    }

    #[test]
    fn the_starters_show_what_the_fixed_filters_did() {
        let c = clock_on("2026-12-16");
        let tasks = [
            task(json!({ "list": "Backlog" })),
            task(json!({ "list": "Up next", "tags": ["Design"] })),
            task(json!({ "list": "Ideas", "projectIds": [] })),
            task(json!({ "projectId": "unfiled", "list": "Backlog", "tags": ["weekend"] })),
            task(json!({ "projectIds": ["p", "q"] })),
            task(json!({ "state": "done", "list": "Up next", "tags": ["Old"] })),
        ];
        let refs: Vec<&ProjectTask> = tasks.iter().collect();
        let views = starter_views(list_open_tags(&refs).iter().map(String::as_str));
        let names: Vec<&str> = views.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Needs you",
                "Pressing",
                "Up next",
                "Backlog",
                "No project",
                "Design",
                "weekend"
            ]
        );
        for v in views.iter().filter(|v| !v.is_pressing()) {
            for t in &tasks {
                for status in [
                    Status::NeedsYou,
                    Status::Doing,
                    Status::Waiting,
                    Status::Todo,
                    Status::Done,
                    Status::Dropped,
                ] {
                    assert_eq!(
                        v.matches(t, status, &c, &Rules::default()),
                        old_filter(&v.name, t, status),
                        "{} on {:?} {status:?}",
                        v.name,
                        t.list
                    );
                }
            }
        }
    }

    #[test]
    fn pressing_follows_the_badge_rules() {
        let views = starter_views([]);
        let pressing = views.iter().find(|v| v.is_pressing()).unwrap();
        let c = Clock::local(1_800_000_000_000);
        let urgent = task(json!({ "priority": "urgent" }));
        let rules = Rules::default();
        assert!(pressing.matches(&urgent, Status::Todo, &c, &rules));
        let mut none = rules.clone();
        none.toggle(Rule::Urgent);
        assert!(!pressing.matches(&urgent, Status::Todo, &c, &none));
        let mut odd = pressing.clone();
        odd.builtin = Some("someday".into());
        assert!(!odd.matches(&urgent, Status::Todo, &c, &rules));
    }

    #[test]
    fn starters_keep_their_icons_and_others_take_their_first_fields() {
        let views = starter_views(["Design"]);
        let icons: Vec<&str> = views.iter().map(TaskView::symbol).collect();
        assert_eq!(
            icons,
            [
                "questionmark.circle",
                "flame",
                "arrow.right.circle",
                "tray",
                "square",
                "tag"
            ]
        );
        assert_eq!(view(one("due", "is", &["today"])).symbol(), "calendar");
        assert_eq!(view(json!([])).symbol(), "line.3.horizontal.decrease");
        let mut renamed = views[3].clone();
        renamed.name = "Later".into();
        assert_eq!(renamed.symbol(), "tray");
    }

    #[test]
    fn starter_ids_fit_the_contract_and_stop_at_fifty() {
        let tags: Vec<String> = (0..80).map(|i| format!("tag{i}")).collect();
        let views = starter_views(tags.iter().map(String::as_str));
        assert_eq!(views.len(), VIEWS_MAX);
        let mut ids: Vec<&str> = views.iter().map(|v| v.id.as_str()).collect();
        for id in &ids {
            let rest = id.strip_prefix("v_").unwrap();
            assert!((6..=20).contains(&rest.len()), "{id}");
            assert!(
                rest.bytes()
                    .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase()),
                "{id}"
            );
        }
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), VIEWS_MAX);
        assert_eq!(starter_views(["Design", "design", " "]).len(), 6);
    }

    #[test]
    fn chips_edit_the_filter() {
        let mut f = view(one("priority", "is", &["high"])).filter;
        f.flip_op(0);
        assert!(matches!(&f.all[0], Clause::Known(c) if c.op == Op::IsNot));
        f.toggle_value(0, "urgent");
        assert!(matches!(&f.all[0], Clause::Known(c) if c.values == ["high", "urgent"]));
        f.toggle_value(0, "high");
        f.toggle_value(0, "urgent");
        assert!(
            f.is_empty(),
            "unticking the last value takes the clause away"
        );
        assert!(f.add(Field::Due, "none"));
        assert!(f.add(Field::Tag, "Design"));
        assert_eq!(f.find_only_value(Field::Tag), Some("Design"));
        f.remove(0);
        assert_eq!(f.all.len(), 1);
        for _ in 0..20 {
            f.add(Field::Status, "todo");
        }
        assert_eq!(f.all.len(), CLAUSES_MAX);
        assert_eq!(f.find_only_value(Field::Status), None);
    }

    #[test]
    fn names_are_trimmed_and_clipped() {
        assert_eq!(tidy_name("  High, no date "), Some("High, no date".into()));
        assert_eq!(tidy_name("   "), None);
        assert_eq!(
            tidy_name(&"x".repeat(60)).unwrap().chars().count(),
            NAME_CHARS_MAX
        );
    }

    #[test]
    fn a_parse_answer_says_what_it_couldnt_use() {
        let parsed: ParsedView = serde_json::from_value(json!({
            "view": { "name": "High, no date", "filter": { "all": [
                { "field": "priority", "op": "is", "values": ["high"] }
            ] }, "sort": "due" },
            "unused": ["by Friday", " "]
        }))
        .unwrap();
        assert_eq!(parsed.view.as_ref().unwrap().sort, Some(TaskSort::Due));
        assert_eq!(parsed.note().as_deref(), Some("Couldn't use: by Friday"));
        let none: ParsedView =
            serde_json::from_value(json!({ "unused": [], "reason": "No model could be reached." }))
                .unwrap();
        assert_eq!(none.note().as_deref(), Some("No model could be reached."));
        let clean: ParsedView = serde_json::from_value(
            json!({ "view": { "name": "A", "filter": { "all": [] } }, "unused": [] }),
        )
        .unwrap();
        assert_eq!(clean.note(), None);
    }

    #[test]
    fn new_ids_skip_ones_taken() {
        let taken = vec![view(json!([]))];
        let id = new_view_id(0, &taken);
        assert_eq!(id, "v_000000");
        let mut first = view(json!([]));
        first.id = id;
        assert_eq!(new_view_id(0, &[first]), "v_000001");
    }

    #[test]
    fn value_labels_read_plainly() {
        assert_eq!(Field::Due.value_label("none"), "No date");
        assert_eq!(Field::Status.value_label("needsYou"), "Needs you");
        assert_eq!(Field::Title.value_label("upload"), "“upload”");
        assert_eq!(Field::List.value_label("Ideas"), "Ideas");
        assert!(Field::PICKABLE.iter().all(|f| *f != Field::Title));
    }
}
