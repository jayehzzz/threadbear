//! The Tasks page's saved views
//! (docs/protocol/task-workspace.md, "Saved views (desktop)"): a name and a
//! filter the user made by saying a sentence, matched here with no model.
//! The left bar lists them under All tasks; `desktop-settings.json` keeps
//! them (`taskViews`).
//!
//! A filter joins its entries one way (and, or), and a group its clauses the
//! other way. A clause this version can't read is kept as it came, so
//! saving the list loses nothing, and is ignored when matching, in a group
//! too. A value it doesn't know matches nothing.
//!
//! Up to three views give the Tasks button its badges (`badge`: red, amber,
//! blue), each counting the open tasks it shows (`count_badges`).

use crate::project_tasks::{Owner, ProjectTask, Standing, Status, StatusGroup};
use crate::task_badge::{due_day, Rule, Rules};
use crate::task_calendar::TaskLayout;
use crate::task_view::{added_ms, changed_ms, Show, TaskGroup, TaskSort};
use chrono::{Datelike, Duration, FixedOffset, NaiveDate, TimeZone};
use serde::de::{DeserializeOwned, Error as _};
use serde::ser::SerializeMap as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

pub const VIEWS_MAX: usize = 50;
pub const CLAUSES_MAX: usize = 12;
/// Clauses in one group.
pub const GROUP_MAX: usize = 6;
pub const VALUES_MAX: usize = 20;
pub const NAME_CHARS_MAX: usize = 40;
pub const VALUE_CHARS_MAX: usize = 200;
pub const PROMPT_CHARS_MAX: usize = 500;
/// `builtin` for the view that matched what the old Tasks badge counted,
/// retired: a list that still has one is moved on (`migrate_pressing`).
pub const PRESSING: &str = "pressing";

/// A Tasks badge's colour, which one view at a time holds. Their order is
/// the rail's, top to bottom.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BadgeColor {
    Red,
    Amber,
    Blue,
}

impl BadgeColor {
    pub const ALL: [Self; 3] = [Self::Red, Self::Amber, Self::Blue];

    pub fn label(self) -> &'static str {
        match self {
            Self::Red => "Red",
            Self::Amber => "Amber",
            Self::Blue => "Blue",
        }
    }

    pub fn wire(self) -> &'static str {
        match self {
            Self::Red => "red",
            Self::Amber => "amber",
            Self::Blue => "blue",
        }
    }

    fn read(value: &Value) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|c| value.as_str() == Some(c.wire()))
    }
}

/// One view in the left bar.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// Retired. `"pressing"` (a list from before badges came from views)
    /// matches what the old badge counted by default until it's moved on
    /// (`migrate_pressing`), and `filter` is unused. Any other value
    /// matches nothing.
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
    /// Fields a newer version wrote, kept as they are. `layout`, `badge`
    /// and `inbox` live here too, so a value this version doesn't know survives a save.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// How a filter or a group joins its entries: every one must hold (`all`),
/// or one is enough (`any`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Join {
    #[default]
    And,
    Or,
}

impl Join {
    pub const BOTH: [Self; 2] = [Self::And, Self::Or];

    pub fn other(self) -> Self {
        match self {
            Self::And => Self::Or,
            Self::Or => Self::And,
        }
    }

    /// The key it's written under.
    pub fn key(self) -> &'static str {
        match self {
            Self::And => "all",
            Self::Or => "any",
        }
    }

    /// The word between two chips.
    pub fn word(self) -> &'static str {
        match self {
            Self::And => "and",
            Self::Or => "or",
        }
    }

    /// Its line in the joiner's menu.
    pub fn label(self) -> &'static str {
        match self {
            Self::And => "And",
            Self::Or => "Or",
        }
    }

    /// The dim words beside it in that menu.
    pub fn hint(self) -> &'static str {
        match self {
            Self::And => "every one must hold",
            Self::Or => "any one is enough",
        }
    }

    /// Results joined this way, None when there were none to join.
    fn fold(self, results: impl Iterator<Item = bool>) -> Option<bool> {
        let mut seen = false;
        let mut out = self == Self::And;
        for r in results {
            seen = true;
            match self {
                Self::And => out &= r,
                Self::Or => out |= r,
            }
        }
        seen.then_some(out)
    }
}

/// The filter: its entries (clauses, or groups of them) joined one way.
/// Written `{ "all": [...] }` for and, as it always was, and `{ "any": [...] }`
/// with no `all` for or, so a reader from before or-filters, which takes a
/// missing `all` as empty, shows everything rather than hiding tasks.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ViewFilter {
    pub join: Join,
    pub entries: Vec<Clause>,
    /// Keys a newer version wrote, kept as they are (never `all` or `any`:
    /// the one not written would be stale).
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Clause {
    Known(Condition),
    /// `{ "any": [...] }` or `{ "all": [...] }`: holds when one, or all, of
    /// its clauses do. Only at the top: one inside a group is ignored.
    Group(Group),
    /// A field or op this version doesn't know: saved back as it came, and
    /// ignored when matching.
    Unknown(Value),
}

/// Clauses joined one way, as one entry of the filter. Editing only ever
/// makes them joined the other way to the filter; matching takes either.
#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub join: Join,
    pub clauses: Vec<Clause>,
    pub extra: Map<String, Value>,
}

/// Where a condition is: its entry in the filter, and its place in that
/// entry's group when it's in one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct At {
    pub entry: usize,
    pub choice: Option<usize>,
}

impl At {
    pub fn plain(entry: usize) -> Self {
        Self {
            entry,
            choice: None,
        }
    }
}

impl Clause {
    /// Whether it holds, or None when this version can't read it, so it's
    /// left out: an unknown clause, or a group of nothing but those.
    fn find_holds(&self, task: &ProjectTask, standing: Standing, clock: &Clock) -> Option<bool> {
        match self {
            Self::Known(c) => Some(c.holds(task, standing, clock)),
            Self::Group(g) => g.join.fold(g.clauses.iter().filter_map(|c| match c {
                Self::Known(c) => Some(c.holds(task, standing, clock)),
                _ => None,
            })),
            Self::Unknown(_) => None,
        }
    }
}

/// A group of one clause is that clause, and an empty one is nothing. A
/// group of one group stays as it is: lifted, the inner one would start
/// matching, where every reader ignores a group inside a group.
fn tidy_entry(clause: Clause) -> Option<Clause> {
    match clause {
        Clause::Group(g) if g.clauses.is_empty() => None,
        Clause::Group(mut g) if g.clauses.len() == 1 && !g.holds_a_group() => g.clauses.pop(),
        other => Some(other),
    }
}

impl Group {
    /// Whether a group is inside it (ignored when matching, and never
    /// lifted out).
    fn holds_a_group(&self) -> bool {
        self.clauses.iter().any(|c| matches!(c, Clause::Group(_)))
    }
}

/// An entry as written: whatever this version can't read is kept as it came.
fn read_clause(value: Value) -> Clause {
    match Clause::deserialize(&value) {
        Ok(clause) => clause,
        Err(_) => Clause::Unknown(value),
    }
}

/// `all` or `any` read as the contract says: a non-empty `any` list wins
/// whatever `all` holds; otherwise `all` (missing is empty). None when
/// `all` is there and isn't a list. Both keys come out of `map`.
fn take_join(map: &mut Map<String, Value>) -> Option<(Join, Vec<Value>)> {
    let any = map.remove("any");
    let all = map.remove("all");
    match (any, all) {
        (Some(Value::Array(any)), _) if !any.is_empty() => Some((Join::Or, any)),
        (_, Some(Value::Array(all))) => Some((Join::And, all)),
        (Some(Value::Array(any)), None) => Some((Join::Or, any)),
        (_, None) => Some((Join::And, Vec::new())),
        (_, Some(_)) => None,
    }
}

fn write_joined<S: Serializer>(
    s: S,
    join: Join,
    entries: &[Clause],
    extra: &Map<String, Value>,
) -> Result<S::Ok, S::Error> {
    let mut map = s.serialize_map(None)?;
    map.serialize_entry(join.key(), entries)?;
    for (key, value) in extra {
        if key != "all" && key != "any" {
            map.serialize_entry(key, value)?;
        }
    }
    map.end()
}

impl<'de> Deserialize<'de> for ViewFilter {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut extra = Map::<String, Value>::deserialize(d)?;
        let (join, list) =
            take_join(&mut extra).ok_or_else(|| D::Error::custom("a filter's all isn't a list"))?;
        let mut filter = Self {
            join,
            entries: list
                .into_iter()
                .map(read_clause)
                .filter_map(tidy_entry)
                .collect(),
            extra,
        };
        filter.tidy();
        Ok(filter)
    }
}

impl Serialize for ViewFilter {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        // `tidy` keeps a line of under two entries "and", but one built by
        // hand may not be: it matches the same, written as today's `all`.
        let join = if self.entries.len() < 2 {
            Join::And
        } else {
            self.join
        };
        write_joined(s, join, &self.entries, &self.extra)
    }
}

impl<'de> Deserialize<'de> for Group {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut extra = Map::<String, Value>::deserialize(d)?;
        // Read as the filter is, but only a list makes it a group.
        let (join, list) = match (extra.remove("any"), extra.remove("all")) {
            (Some(Value::Array(any)), _) if !any.is_empty() => (Join::Or, any),
            (_, Some(Value::Array(all))) => (Join::And, all),
            (Some(Value::Array(any)), _) => (Join::Or, any),
            _ => return Err(D::Error::custom("not a group")),
        };
        Ok(Self {
            join,
            clauses: list.into_iter().map(read_clause).collect(),
            extra,
        })
    }
}

impl Serialize for Group {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        write_joined(s, self.join, &self.clauses, &self.extra)
    }
}

/// A date op reads only as the contract has it (`due`, and as many real days
/// as it takes): anything off is no condition, so the clause is one this
/// version doesn't know.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "RawCondition")]
pub struct Condition {
    pub field: Field,
    pub op: Op,
    pub values: Vec<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A condition as written, before its days are checked.
#[derive(Deserialize)]
struct RawCondition {
    field: Field,
    op: Op,
    values: Vec<String>,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl TryFrom<RawCondition> for Condition {
    type Error = &'static str;

    fn try_from(raw: RawCondition) -> Result<Self, Self::Error> {
        let RawCondition {
            field,
            op,
            values,
            extra,
        } = raw;
        let c = Self {
            field,
            op,
            values,
            extra,
        };
        if op.is_date_op() && c.days().is_none() {
            return Err("a date op without the days it takes");
        }
        Ok(c)
    }
}

/// How a condition compares, as the wire has it. The date ops are `due`'s
/// alone, and compare with days that stay put.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Op {
    Is,
    IsNot,
    On,
    Before,
    After,
    OnOrBefore,
    OnOrAfter,
    /// From its first day to its last, both included.
    Between,
}

impl Op {
    /// Takes days picked from a calendar, not values ticked in a menu.
    pub fn is_date_op(self) -> bool {
        !matches!(self, Self::Is | Self::IsNot)
    }
}

/// A day as a date op's value holds it. None for one in a year four digits
/// can't say (a calendar pages past 9999).
pub fn write_day(day: NaiveDate) -> Option<String> {
    let text = day.format("%Y-%m-%d").to_string();
    crate::task_badge::read_day(&text).map(|_| text)
}

/// A day as a chip shows it: "25 Dec", with the year when it isn't this one.
pub fn day_label(day: NaiveDate, today: NaiveDate) -> String {
    let format = if day.year() == today.year() {
        "%-d %b"
    } else {
        "%-d %b %Y"
    };
    day.format(format).to_string()
}

/// A chip's op as its menu offers it (Notion's): Is, Is not and the date ops
/// are the wire's own; Is empty and Is not empty are values on the wire (`is [none]`,
/// `isNot [none]`, or `is [any]` for `due` and `threads`). Needs you has only
/// those two, said as No and Yes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ChipOp {
    Is,
    IsNot,
    On,
    Before,
    After,
    OnOrBefore,
    OnOrAfter,
    Between,
    IsEmpty,
    IsNotEmpty,
}

impl ChipOp {
    /// Its line in the op menu. `tag`, `project` and `title`, which hold
    /// text a task can have several of, say Contains.
    pub fn label(self, field: Field) -> &'static str {
        if field == Field::NeedsYou {
            return if self == Self::IsEmpty { "No" } else { "Yes" };
        }
        match (self, field.contains()) {
            (Self::Is, true) => "Contains",
            (Self::IsNot, true) => "Does not contain",
            (Self::Is, false) => "Is",
            (Self::IsNot, false) => "Is not",
            (Self::On, _) => "Is on",
            (Self::Before, _) => "Is before",
            (Self::After, _) => "Is after",
            (Self::OnOrBefore, _) => "Is on or before",
            (Self::OnOrAfter, _) => "Is on or after",
            (Self::Between, _) => "Is between",
            (Self::IsEmpty, _) => "Is empty",
            (Self::IsNotEmpty, _) => "Is not empty",
        }
    }

    /// As the chip shows it.
    pub fn word(self, field: Field) -> &'static str {
        if field == Field::NeedsYou {
            return if self == Self::IsEmpty { "no" } else { "yes" };
        }
        match (self, field.contains()) {
            (Self::Is, true) => "contains",
            (Self::IsNot, true) => "does not contain",
            (Self::Is, false) => "is",
            (Self::IsNot, false) => "is not",
            (Self::On, _) => "is on",
            (Self::Before, _) => "is before",
            (Self::After, _) => "is after",
            (Self::OnOrBefore, _) => "is on or before",
            (Self::OnOrAfter, _) => "is on or after",
            (Self::Between, _) => "is between",
            (Self::IsEmpty, _) => "is empty",
            (Self::IsNotEmpty, _) => "is not empty",
        }
    }

    /// The wire's op, for those that take values or days.
    pub fn wire(self) -> Option<Op> {
        match self {
            Self::Is => Some(Op::Is),
            Self::IsNot => Some(Op::IsNot),
            Self::On => Some(Op::On),
            Self::Before => Some(Op::Before),
            Self::After => Some(Op::After),
            Self::OnOrBefore => Some(Op::OnOrBefore),
            Self::OnOrAfter => Some(Op::OnOrAfter),
            Self::Between => Some(Op::Between),
            Self::IsEmpty | Self::IsNotEmpty => None,
        }
    }

    /// Is empty or Is not empty: no values on the chip.
    pub fn is_empty_op(self) -> bool {
        self.wire().is_none()
    }
}

impl From<Op> for ChipOp {
    fn from(op: Op) -> Self {
        match op {
            Op::Is => Self::Is,
            Op::IsNot => Self::IsNot,
            Op::On => Self::On,
            Op::Before => Self::Before,
            Op::After => Self::After,
            Op::OnOrBefore => Self::OnOrBefore,
            Op::OnOrAfter => Self::OnOrAfter,
            Op::Between => Self::Between,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Field {
    Status,
    /// Whether it needs the user, a yes or no of its own to the user but
    /// written as `status` `needsYou`, so it's never on the wire: a
    /// condition's `shown` says when it's this one.
    #[serde(skip)]
    NeedsYou,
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
    pub const PICKABLE: [Self; 13] = [
        Self::Status,
        Self::NeedsYou,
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
            Self::NeedsYou => "Needs you",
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
            Self::NeedsYou => "hand.raised",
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

    /// Text a task can hold several of, or contain: its ops say Contains.
    fn contains(self) -> bool {
        matches!(self, Self::Tag | Self::Project | Self::Title)
    }

    /// The ops its chip's menu offers, in order.
    pub fn ops(self) -> &'static [ChipOp] {
        use ChipOp::{
            After, Before, Between, Is, IsEmpty, IsNot, IsNotEmpty, On, OnOrAfter, OnOrBefore,
        };
        match self {
            Self::Status | Self::AddedBy | Self::Added | Self::Changed | Self::Title => {
                &[Is, IsNot]
            }
            Self::Priority | Self::Kind | Self::Owner | Self::List | Self::Tag | Self::Project => {
                &[Is, IsNot, IsEmpty, IsNotEmpty]
            }
            Self::Due => &[
                Is, IsNot, On, Before, After, OnOrBefore, OnOrAfter, Between, IsEmpty, IsNotEmpty,
            ],
            Self::Threads => &[IsEmpty, IsNotEmpty],
            Self::NeedsYou => &[IsNotEmpty, IsEmpty],
        }
    }

    /// Whether `op` starts a new part of its op menu, a line above it:
    /// `due`'s has three (its words, days, set or not), the rest one.
    pub fn op_starts_part(self, op: ChipOp) -> bool {
        self == Self::Due && matches!(op, ChipOp::On | ChipOp::IsEmpty)
    }

    /// Whether a task can leave it unset, so it offers Is empty.
    pub fn has_empty_ops(self) -> bool {
        self.ops().contains(&ChipOp::IsEmpty)
    }

    /// The op a chip added for it starts with: Is (Contains), or none for
    /// `threads`, which only has the empty ops.
    pub fn first_op(self) -> Option<Op> {
        self.ops().iter().find_map(|op| op.wire())
    }

    /// Values that only say whether it's set (`none`, and `any` for `due`
    /// and `threads`): the empty ops stand for them, so its values menu
    /// leaves them out.
    pub fn is_empty_token(self, value: &str) -> bool {
        self.has_empty_ops()
            && (value.eq_ignore_ascii_case("none")
                || (matches!(self, Self::Due | Self::Threads) && value.eq_ignore_ascii_case("any")))
    }

    /// Its fixed values as its values menu offers them: without the ones
    /// the empty ops stand for. None as `fixed_values`.
    pub fn menu_values(self) -> Option<Vec<&'static str>> {
        Some(
            self.fixed_values()?
                .iter()
                .copied()
                .filter(|v| !self.is_empty_token(v))
                .collect(),
        )
    }

    /// Its fixed values, in menu order. None for the ones taken from the
    /// tasks (list, project, tag) and for title text.
    pub fn fixed_values(self) -> Option<&'static [&'static str]> {
        let values: &'static [&'static str] = match self {
            Self::Status => &[
                "upNext",
                "plainTodo",
                "backlog",
                "doing",
                "waiting",
                "done",
                "dropped",
            ],
            Self::NeedsYou => &[],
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
            (Self::Status, "todo") => "To do (all)",
            (Self::Status, "plainTodo") => "To do",
            (Self::Status, "upNext") => "Up next",
            (Self::Status, "backlog") => "Backlog",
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
    fn matches(self, value: &str, task: &ProjectTask, standing: Standing, clock: &Clock) -> bool {
        let token = |want: &str| value.eq_ignore_ascii_case(want);
        let today = clock.today();
        match self {
            Self::Status if token(NEEDS_YOU) => standing.needs_you,
            Self::Status => read_statuses(value).contains(&standing.status),
            Self::NeedsYou => standing.needs_you,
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
                let Some(text) = due_text(task) else {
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

/// The `status` value that isn't one: whether the task needs the user.
const NEEDS_YOU: &str = "needsYou";

/// The statuses a `status` value stands for: `todo` the whole To do group,
/// as it did before Backlog and Up next were statuses. None for one it
/// doesn't know, and for `needsYou`.
fn read_statuses(value: &str) -> Vec<Status> {
    let group = value.eq_ignore_ascii_case("todo");
    StatusGroup::ALL
        .iter()
        .flat_map(|g| g.statuses())
        .copied()
        .filter(|s| {
            (group && s.group() == StatusGroup::Todo) || s.wire().eq_ignore_ascii_case(value)
        })
        .collect()
}

/// These statuses as `status` values, in the menu's order: the whole To do
/// group as `todo`.
fn write_statuses(on: &[Status]) -> Vec<String> {
    StatusGroup::ALL
        .iter()
        .flat_map(|g| {
            let ticked: Vec<Status> = g
                .statuses()
                .iter()
                .copied()
                .filter(|s| on.contains(s))
                .collect();
            if *g == StatusGroup::Todo && ticked.len() == g.statuses().len() {
                return vec!["todo".to_owned()];
            }
            ticked.iter().map(|s| s.wire().to_owned()).collect()
        })
        .collect()
}

/// A task's due as written, when it has one.
fn due_text(task: &ProjectTask) -> Option<&str> {
    task.due.as_deref().map(str::trim).filter(|d| !d.is_empty())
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

    fn holds(&self, task: &ProjectTask, standing: Standing, clock: &Clock) -> bool {
        let any = || {
            self.values
                .iter()
                .any(|v| self.field.matches(v, task, standing, clock))
        };
        match self.op {
            Op::Is => any(),
            Op::IsNot => !any(),
            op => self.holds_on_day(op, task, clock),
        }
    }

    /// The field its chip says: Needs you for a `status` of just that.
    pub fn shown(&self) -> Field {
        match (self.field, self.values.as_slice()) {
            (Field::Status, [one]) if one.eq_ignore_ascii_case(NEEDS_YOU) => Field::NeedsYou,
            (field, _) => field,
        }
    }

    /// The statuses it has ticked.
    pub fn statuses(&self) -> Vec<Status> {
        self.values.iter().flat_map(|v| read_statuses(v)).collect()
    }

    /// Its values as its chip names them, a whole status group once. A
    /// project's is its id: the app puts the project's name in.
    pub fn value_labels(&self) -> Vec<String> {
        if self.field != Field::Status {
            return self
                .values
                .iter()
                .map(|v| self.field.value_label(v))
                .collect();
        }
        let on = self.statuses();
        let groups = StatusGroup::ALL.iter().flat_map(|g| {
            let ticked: Vec<Status> = g
                .statuses()
                .iter()
                .copied()
                .filter(|s| on.contains(s))
                .collect();
            if ticked.len() < g.statuses().len() {
                return ticked.iter().map(|s| s.heading().to_owned()).collect();
            }
            vec![match g {
                StatusGroup::Complete => g.heading().to_owned(),
                _ => format!("{} (all)", g.heading()),
            }]
        });
        let rest = self
            .values
            .iter()
            .filter(|v| read_statuses(v).is_empty())
            .map(|v| self.field.value_label(v));
        groups.chain(rest).collect()
    }

    /// A date op: never holds for a task with no due date, or one that
    /// can't be read.
    fn holds_on_day(&self, op: Op, task: &ProjectTask, clock: &Clock) -> bool {
        let day = due_text(task).and_then(|text| due_day(text, &clock.zone));
        let (Some((first, last)), Some(day)) = (self.days(), day) else {
            return false;
        };
        match op {
            Op::Before => day < first,
            Op::After => day > first,
            Op::OnOrBefore => day <= first,
            Op::OnOrAfter => day >= first,
            _ => first <= day && day <= last,
        }
    }

    /// The first and last day of a date op, the same one twice when it
    /// takes one, `between`'s earliest first however they were written.
    /// None for the other ops, and for days that aren't as the contract has
    /// them.
    pub fn days(&self) -> Option<(NaiveDate, NaiveDate)> {
        if self.field != Field::Due {
            return None;
        }
        match (self.op, self.values.as_slice()) {
            (Op::Is | Op::IsNot, _) => None,
            (Op::Between, [a, b]) => {
                let (a, b) = (
                    crate::task_badge::read_day(a)?,
                    crate::task_badge::read_day(b)?,
                );
                Some((a.min(b), a.max(b)))
            }
            (Op::Between, _) => None,
            (_, [one]) => crate::task_badge::read_day(one).map(|day| (day, day)),
            _ => None,
        }
    }

    /// Days picked for a date op: `between` written earliest first, any
    /// other with the first alone. The days it already has change nothing,
    /// `between`'s written the other way round too, and nor does one
    /// `write_day` can't say.
    pub fn set_days(&mut self, op: Op, a: NaiveDate, b: NaiveDate) {
        if self.op == op && self.days() == Some((a.min(b), a.max(b))) {
            return;
        }
        let days = if op == Op::Between {
            vec![a.min(b), a.max(b)]
        } else {
            vec![a]
        };
        let Some(values) = days.into_iter().map(write_day).collect::<Option<Vec<_>>>() else {
            return;
        };
        self.op = op;
        self.values = values;
    }

    /// A date op's days as its chip shows them: "25 Dec", or "25 Dec – 3
    /// Jan" (one day when both are the same). None for the other ops.
    pub fn days_label(&self, today: NaiveDate) -> Option<String> {
        let (first, last) = self.days()?;
        let first_label = day_label(first, today);
        Some(if first == last {
            first_label
        } else {
            format!("{first_label} – {}", day_label(last, today))
        })
    }

    /// A condition for an empty op on `field`, as the wire has it. None for
    /// the others, which need a value or a day.
    pub fn empty(field: Field, op: ChipOp) -> Option<Self> {
        if !field.ops().contains(&op) {
            return None;
        }
        if field == Field::NeedsYou {
            let op = if op == ChipOp::IsEmpty {
                Op::IsNot
            } else {
                Op::Is
            };
            return Some(Self::new(Field::Status, op, vec![NEEDS_YOU.to_owned()]));
        }
        let (op, value) = match op {
            ChipOp::IsEmpty => (Op::Is, "none"),
            ChipOp::IsNotEmpty if matches!(field, Field::Due | Field::Threads) => (Op::Is, "any"),
            ChipOp::IsNotEmpty => (Op::IsNot, "none"),
            _ => return None,
        };
        Some(Self::new(field, op, vec![value.to_owned()]))
    }

    /// The op its chip shows. Is empty and Is not empty are read from the
    /// values, on a field that offers them: `is [none]` is empty, `isNot
    /// [none]` not; `is [any]` on `due` and `threads` is not empty, and
    /// `isNot [any]` on `threads` is empty. Anything else, `none` mixed with
    /// other values too, is Is or Is not with its values.
    pub fn chip_op(&self) -> ChipOp {
        if self.shown() == Field::NeedsYou {
            return match self.op {
                Op::IsNot => ChipOp::IsEmpty,
                _ => ChipOp::IsNotEmpty,
            };
        }
        let only = match self.values.as_slice() {
            [one] if self.field.has_empty_ops() => one.to_ascii_lowercase(),
            _ => return self.op.into(),
        };
        match (self.field, self.op, only.as_str()) {
            (_, Op::Is, "none") | (Field::Threads, Op::IsNot, "any") => ChipOp::IsEmpty,
            (_, Op::IsNot, "none") | (Field::Due | Field::Threads, Op::Is, "any") => {
                ChipOp::IsNotEmpty
            }
            _ => self.op.into(),
        }
    }

    /// Its op picked from the chip's menu, as `ViewFilter::set_op`.
    pub fn set_op(&mut self, op: ChipOp) -> Result<(), Refused> {
        let now = self.chip_op();
        if now == op {
            return Ok(());
        }
        let field = self.shown();
        if !field.ops().contains(&op) {
            return Err(Refused::Gone);
        }
        if let Some(empty) = Self::empty(field, op) {
            self.op = empty.op;
            self.values = empty.values;
            return Ok(());
        }
        let wire = op.wire().ok_or(Refused::Gone)?;
        match self.days() {
            // Its day (between's first) kept.
            Some((first, _)) if wire.is_date_op() && wire != Op::Between => {
                self.set_days(wire, first, first);
                Ok(())
            }
            // Is ⇄ Is not.
            None if !wire.is_date_op() && !now.is_empty_op() => {
                self.op = wire;
                Ok(())
            }
            _ => Err(Refused::NeedsValue),
        }
    }

    /// `op` with these values (one, or a status group's), as
    /// `ViewFilter::set_op_values`.
    pub fn set_op_values(&mut self, op: Op, values: &[String]) {
        self.op = op;
        self.values.clear();
        self.toggle_values(values);
    }

    /// Values ticked, or unticked when they all were: one, or a status
    /// group's together. False when that was its last one, and it's no
    /// condition any more.
    pub fn toggle_values(&mut self, values: &[String]) -> bool {
        let picked: Vec<Status> = values
            .iter()
            .filter(|_| self.field == Field::Status)
            .flat_map(|v| read_statuses(v))
            .collect();
        if picked.is_empty() {
            for value in values {
                self.toggle_word(value);
            }
            return !self.values.is_empty();
        }
        let mut on = self.statuses();
        if picked.iter().all(|s| on.contains(s)) {
            on.retain(|s| !picked.contains(s));
        } else {
            on.extend(picked);
        }
        let mut kept = write_statuses(&on);
        kept.extend(
            self.values
                .drain(..)
                .filter(|v| read_statuses(v).is_empty()),
        );
        self.values = kept;
        !self.values.is_empty()
    }

    fn toggle_word(&mut self, value: &str) {
        if let Some(i) = self.values.iter().position(|v| v == value) {
            self.values.remove(i);
        } else if self.values.len() < VALUES_MAX {
            self.values.push(clip(value, VALUE_CHARS_MAX));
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

/// Why a change to the filter wasn't made.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// No condition there, or no group to add to.
    Gone,
    /// An op what the chip has now can't fill: Is or Is not on an empty op
    /// or a date op, a date op on any of those, or between on one day. It
    /// needs a value ticked, or its days picked, before there's a condition
    /// to save.
    NeedsValue,
    /// Over 12 entries, 6 in a group or 20 values.
    Full,
}

impl ViewFilter {
    pub fn of(clauses: Vec<Condition>) -> Self {
        Self {
            join: Join::And,
            entries: clauses.into_iter().map(Clause::Known).collect(),
            extra: Map::new(),
        }
    }

    /// As it's kept after every change and read: a line of under two
    /// entries is "and" (it matches the same, and is written so), and a
    /// lone group that then joins the same way as the line is spread into
    /// it. A group holding a group, or keys of its own a newer version
    /// wrote, is left as it is: it matches the same either way.
    fn tidy(&mut self) {
        if self.entries.len() >= 2 {
            return;
        }
        self.join = Join::And;
        if let [Clause::Group(g)] = self.entries.as_slice() {
            if g.join == self.join && !g.holds_a_group() && g.extra.is_empty() {
                let Some(Clause::Group(g)) = self.entries.pop() else {
                    return;
                };
                self.entries = g.clauses;
            }
        }
    }

    /// Whether another entry fits, with `held` more being made (a new
    /// group not saved yet).
    pub fn has_room(&self, held: usize) -> bool {
        self.entries.len() + held < CLAUSES_MAX
    }

    /// Every condition it can read, those in groups too, in order.
    pub fn conditions(&self) -> impl Iterator<Item = (At, &Condition)> {
        self.entries.iter().enumerate().flat_map(|(entry, clause)| {
            let found: Box<dyn Iterator<Item = (At, &Condition)>> = match clause {
                Clause::Known(c) => Box::new(std::iter::once((At::plain(entry), c))),
                Clause::Group(g) => Box::new(g.clauses.iter().enumerate().filter_map(
                    move |(choice, c)| match c {
                        Clause::Known(c) => Some((
                            At {
                                entry,
                                choice: Some(choice),
                            },
                            c,
                        )),
                        _ => None,
                    },
                )),
                Clause::Unknown(_) => Box::new(std::iter::empty()),
            };
            found
        })
    }

    pub fn find_condition(&self, at: At) -> Option<&Condition> {
        self.conditions().find(|(i, _)| *i == at).map(|(_, c)| c)
    }

    fn condition_mut(&mut self, at: At) -> Option<&mut Condition> {
        let clause = self.entries.get_mut(at.entry)?;
        let clause = match (clause, at.choice) {
            (clause, None) => clause,
            (Clause::Group(g), Some(choice)) => g.clauses.get_mut(choice)?,
            _ => return None,
        };
        match clause {
            Clause::Known(c) => Some(c),
            _ => None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// How the entry's group joins, when it's a group.
    pub fn find_group_join(&self, entry: usize) -> Option<Join> {
        match self.entries.get(entry) {
            Some(Clause::Group(g)) => Some(g.join),
            _ => None,
        }
    }

    /// The entries this version can read: unknown clauses left out, in
    /// groups too, and a group left with one clause is that clause.
    fn known_entries(&self) -> Vec<Clause> {
        self.entries
            .iter()
            .filter_map(|clause| match clause {
                Clause::Known(_) => Some(clause.clone()),
                Clause::Group(g) => tidy_entry(Clause::Group(Group {
                    join: g.join,
                    clauses: g
                        .clauses
                        .iter()
                        .filter(|c| matches!(c, Clause::Known(_)))
                        .cloned()
                        .collect(),
                    extra: Map::new(),
                })),
                Clause::Unknown(_) => None,
            })
            .collect()
    }

    /// A chip's op menu. Is ⇄ Is not keeps the values, a date op to one that
    /// takes a day keeps its (first) day; Is empty and Is not empty set them
    /// to the one that says so. Anything else needs a value (`set_op_values`)
    /// or days (`Condition::set_days`) first, and changes nothing.
    pub fn set_op(&mut self, at: At, op: ChipOp) -> Result<(), Refused> {
        self.condition_mut(at).ok_or(Refused::Gone)?.set_op(op)
    }

    /// The condition at `at` replaced by `c`, a chip's after a change.
    pub fn set_condition(&mut self, at: At, c: Condition) -> Result<(), Refused> {
        *self.condition_mut(at).ok_or(Refused::Gone)? = c;
        Ok(())
    }

    /// The first value ticked on a chip whose op was just changed to Is or
    /// Is not (`Refused::NeedsValue`): the condition is that op with that
    /// value (or a status group's).
    pub fn set_op_values(&mut self, at: At, op: Op, values: &[String]) -> Result<(), Refused> {
        self.condition_mut(at)
            .ok_or(Refused::Gone)?
            .set_op_values(op, values);
        Ok(())
    }

    /// Ticking a value in a chip's menu, or unticking it. Unticking the last
    /// one takes the clause away.
    pub fn toggle_values(&mut self, at: At, values: &[String]) {
        let Some(c) = self.condition_mut(at) else {
            return;
        };
        if !c.toggle_values(values) {
            self.remove(at);
        }
    }

    /// A chip's ×. Taking one out of a group of two leaves the other as a
    /// plain clause.
    pub fn remove(&mut self, at: At) {
        if at.entry >= self.entries.len() {
            return;
        }
        match at.choice {
            None => {
                self.entries.remove(at.entry);
            }
            Some(choice) => {
                let Clause::Group(g) = &mut self.entries[at.entry] else {
                    return;
                };
                if choice < g.clauses.len() {
                    g.clauses.remove(choice);
                }
                let entry = self.entries.remove(at.entry);
                if let Some(kept) = tidy_entry(entry) {
                    self.entries.insert(at.entry, kept);
                }
            }
        }
        self.tidy();
    }

    /// How a choice added beside the chip at `at` joins it (Or… or And…):
    /// its group's way, or the other way to the line for a plain chip.
    pub fn choice_join(&self, at: At) -> Join {
        self.find_group_join(at.entry)
            .unwrap_or_else(|| self.join.other())
    }

    /// Whether the chip at `at` can take another choice beside it: a plain
    /// chip can, a group while it has room.
    pub fn has_room_for_choice(&self, at: At) -> bool {
        match self.entries.get(at.entry) {
            Some(Clause::Group(g)) => g.clauses.len() < GROUP_MAX,
            Some(Clause::Known(_)) => true,
            _ => false,
        }
    }

    /// A chip's Or… (And… on an "or" line): a new `is` clause with one value,
    /// as another choice beside that chip, making a group joined the other
    /// way to the line or adding to its group. False when there's no room.
    pub fn add_choice(&mut self, at: At, field: Field, value: &str) -> bool {
        self.add_choice_condition(
            at,
            Condition::new(field, Op::Is, vec![clip(value, VALUE_CHARS_MAX)]),
        )
    }

    /// `add_choice` with a whole condition: an Is empty or Is not empty
    /// from the top of the Or… menu's field.
    pub fn add_choice_condition(&mut self, at: At, c: Condition) -> bool {
        let new = Clause::Known(c);
        let join = self.join.other();
        match self.entries.get_mut(at.entry) {
            Some(Clause::Group(g)) if g.clauses.len() < GROUP_MAX => {
                g.clauses.push(new);
                true
            }
            Some(slot) if matches!(slot, Clause::Known(_)) => {
                let old = std::mem::replace(slot, Clause::Unknown(Value::Null));
                *slot = Clause::Group(Group {
                    join,
                    clauses: vec![old, new],
                    extra: Map::new(),
                });
                true
            }
            _ => false,
        }
    }

    /// A finished condition from a dashed chip: at the end of the line
    /// (`group` None), or at the end of that entry's group. Where it went.
    pub fn add_condition(&mut self, c: Condition, group: Option<usize>) -> Result<At, Refused> {
        let Some(entry) = group else {
            if self.entries.len() >= CLAUSES_MAX {
                return Err(Refused::Full);
            }
            self.entries.push(Clause::Known(c));
            self.tidy();
            return Ok(At::plain(self.entries.len() - 1));
        };
        match self.entries.get_mut(entry) {
            Some(Clause::Group(g)) if g.clauses.len() < GROUP_MAX => {
                g.clauses.push(Clause::Known(c));
                Ok(At {
                    entry,
                    choice: Some(g.clauses.len() - 1),
                })
            }
            Some(Clause::Group(_)) => Err(Refused::Full),
            _ => Err(Refused::Gone),
        }
    }

    /// A new group's conditions, once it holds two: one entry at the end of
    /// the line, joined the other way to it. Its entry.
    pub fn add_group(&mut self, clauses: Vec<Condition>) -> Result<usize, Refused> {
        if self.entries.len() >= CLAUSES_MAX || !(2..=GROUP_MAX).contains(&clauses.len()) {
            return Err(Refused::Full);
        }
        self.entries.push(Clause::Group(Group {
            join: self.join.other(),
            clauses: clauses.into_iter().map(Clause::Known).collect(),
            extra: Map::new(),
        }));
        self.tidy();
        Ok(self.entries.len() - 1)
    }

    /// How many entries the line would have joined `join`: each group that
    /// would then join the same way as the line is spread into it.
    fn count_joined(&self, join: Join) -> usize {
        self.entries
            .iter()
            .map(|e| match e {
                Clause::Group(g) if g.join == join && !g.holds_a_group() => g.clauses.len(),
                _ => 1,
            })
            .sum()
    }

    /// Whether the line can be switched to join `join`: not when spreading
    /// its groups would make more than 12 entries.
    pub fn can_join(&self, join: Join) -> bool {
        self.can_join_holding(join, 0)
    }

    /// `can_join` with `held` more entries being made (a new group not
    /// saved yet), which need room after the spread too.
    pub fn can_join_holding(&self, join: Join, held: usize) -> bool {
        join == self.join || self.count_joined(join) + held <= CLAUSES_MAX
    }

    /// The joiner's menu: the whole line joins `join`. Groups keep how they
    /// join, so one that now joins the same way as the line is spread into
    /// it (its clauses become entries), which holds as it did.
    pub fn set_join(&mut self, join: Join) -> Result<(), Refused> {
        if join == self.join {
            return Ok(());
        }
        if !self.can_join(join) {
            return Err(Refused::Full);
        }
        self.entries = std::mem::take(&mut self.entries)
            .into_iter()
            .flat_map(|e| match e {
                Clause::Group(g) if g.join == join && !g.holds_a_group() => g.clauses,
                other => vec![other],
            })
            .collect();
        self.join = join;
        self.tidy();
        Ok(())
    }

    /// The single value of its only `is` clause for `field`, as a new task
    /// made in the view takes it (a tag view's tag). Only one every task in
    /// the view must match: not one choice of several, in a group or on an
    /// "or" line of more than one entry.
    pub fn find_only_value(&self, field: Field) -> Option<&str> {
        let mut found = self.conditions().filter(|(_, c)| c.field == field);
        let (at, c) = found.next()?;
        // Only what this version reads counts: an unknown entry beside it
        // is ignored when matching.
        let must_hold = |join: Join, count: usize| join == Join::And || count == 1;
        let line_holds = must_hold(self.join, self.known_entries().len());
        let group_holds = match (&self.entries[at.entry], at.choice) {
            (Clause::Group(g), Some(_)) => must_hold(
                g.join,
                g.clauses
                    .iter()
                    .filter(|c| matches!(c, Clause::Known(_)))
                    .count(),
            ),
            _ => true,
        };
        if found.next().is_some()
            || !line_holds
            || !group_holds
            || c.op != Op::Is
            || c.values.len() != 1
        {
            return None;
        }
        c.values
            .first()
            .map(String::as_str)
            .filter(|v| !v.eq_ignore_ascii_case("none"))
    }
}

impl TaskView {
    /// The retired built-in Pressing view, before it's moved on.
    pub fn is_old_pressing(&self) -> bool {
        self.builtin.as_deref() == Some(PRESSING)
    }

    /// Whether a task shows in it. The old built-in Pressing shows what the
    /// old badge counted by default, open tasks only.
    pub fn matches(&self, task: &ProjectTask, standing: Standing, clock: &Clock) -> bool {
        // The entries this version can read, joined the filter's way; none
        // left (an empty filter, or one of only unknowns) shows everything.
        let holds = |filter: &ViewFilter| {
            filter
                .join
                .fold(
                    filter
                        .entries
                        .iter()
                        .filter_map(|c| c.find_holds(task, standing, clock)),
                )
                .unwrap_or(true)
        };
        match self.builtin.as_deref() {
            Some(PRESSING) => !task.state.closed() && holds(&filter_from_rules(&Rules::default())),
            Some(_) => false,
            None => holds(&self.filter),
        }
    }

    /// The Tasks badge colour it holds, when this version knows it. An
    /// unknown one stays in `extra` as written and reads as none.
    pub fn badge(&self) -> Option<BadgeColor> {
        self.extra.get("badge").and_then(BadgeColor::read)
    }

    /// Gives it a colour, or takes its colour away. Only one view holds
    /// each: `give_badge` takes it off the others, and a copy is made with
    /// none.
    pub fn set_badge(&mut self, color: Option<BadgeColor>) {
        match color {
            Some(c) => {
                self.extra
                    .insert("badge".to_owned(), Value::String(c.wire().to_owned()));
            }
            None => {
                self.extra.remove("badge");
            }
        }
    }

    /// Whether its open tasks show in the Inbox (inbox_tasks.rs).
    pub fn in_inbox(&self) -> bool {
        self.extra.get("inbox") == Some(&Value::Bool(true))
    }

    pub fn set_in_inbox(&mut self, on: bool) {
        if on {
            self.extra.insert("inbox".to_owned(), Value::Bool(true));
        } else {
            self.extra.remove("inbox");
        }
    }

    /// The icon picked for it by hand (Change icon), as a Lucide name; None
    /// takes the automatic one (`symbol`). It stays in `extra` as written,
    /// so one this version has no drawing of is kept on save.
    pub fn icon(&self) -> Option<&str> {
        self.extra.get("icon").and_then(Value::as_str)
    }

    pub fn set_icon(&mut self, icon: Option<&str>) {
        match icon {
            Some(name) => {
                self.extra
                    .insert("icon".to_owned(), Value::String(name.to_owned()));
            }
            None => {
                self.extra.remove("icon");
            }
        }
    }

    /// Done and dropped tasks show in a view that asks for them by status,
    /// in a group too.
    pub fn shows_closed(&self) -> bool {
        self.filter
            .conditions()
            .any(|(_, c)| c.is_any_of(Field::Status, &["done", "dropped"]))
    }

    /// Tasks an agent or the librarian added show in a view that asks for
    /// them, in a group too.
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

    /// The layout it opens in, when this version knows it; None means the
    /// app's own. It stays in `extra` as written, so a value a newer app
    /// wrote is kept when the list is saved, and read as unset here.
    pub fn layout(&self) -> Option<TaskLayout> {
        self.extra
            .get("layout")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
    }

    pub fn set_layout(&mut self, layout: TaskLayout) {
        if let Ok(value) = serde_json::to_value(layout) {
            self.extra.insert("layout".to_owned(), value);
        }
    }

    /// The view as `tasks.parseView` is given it to change (`current`): its
    /// name, its filter without the clauses this version can't read, and
    /// its sort and grouping.
    pub fn as_current(&self) -> Value {
        let mut current = Map::new();
        current.insert("name".to_owned(), Value::String(self.name.clone()));
        let filter = ViewFilter {
            join: self.filter.join,
            entries: self.filter.known_entries(),
            extra: Map::new(),
        };
        if let Ok(filter) = serde_json::to_value(filter) {
            current.insert("filter".to_owned(), filter);
        }
        for (key, value) in [
            ("sort", self.sort.map(serde_json::to_value)),
            ("group", self.group.map(serde_json::to_value)),
        ] {
            if let Some(Ok(value)) = value {
                current.insert(key.to_owned(), value);
            }
        }
        Value::Object(current)
    }

    /// A change in words read: the filter the model wrote, with the clauses
    /// this version couldn't read (and so never sent) put back; its sort and
    /// grouping when it gave them; its name when it gave one.
    pub fn take_change(&mut self, read: ParsedDraft) {
        let mut filter = read.filter;
        let mut kept = Vec::new();
        let mut kept_in_groups = Vec::new();
        let mut matched = vec![false; filter.entries.len()];
        for clause in &self.filter.entries {
            match clause {
                Clause::Unknown(_) => kept.push(clause.clone()),
                Clause::Group(g) => {
                    let (known, unknown): (Vec<Clause>, Vec<Clause>) = g
                        .clauses
                        .iter()
                        .cloned()
                        .partition(|c| matches!(c, Clause::Known(_)));
                    // The same group, as it was sent, gets back what it
                    // wasn't sent with.
                    let same = filter.entries.iter().enumerate().position(|(i, e)| {
                        !matched[i]
                            && matches!(e, Clause::Group(r) if r.join == g.join && r.clauses == known)
                    });
                    match same {
                        Some(i) => {
                            matched[i] = true;
                            if let Clause::Group(r) = &mut filter.entries[i] {
                                r.clauses.extend(unknown);
                                for (key, value) in &g.extra {
                                    r.extra.entry(key.clone()).or_insert_with(|| value.clone());
                                }
                            }
                        }
                        // An unknown clause is ignored in a group as on
                        // its own, whichever way either joins: back on its
                        // own it matches the same. A group inside it stays
                        // inside one, where it's ignored: on the line it
                        // would start matching.
                        None => {
                            let (nested, unknown): (Vec<Clause>, Vec<Clause>) = unknown
                                .into_iter()
                                .partition(|c| matches!(c, Clause::Group(_)));
                            if !nested.is_empty() {
                                kept_in_groups.push(Clause::Group(Group {
                                    join: g.join,
                                    clauses: nested,
                                    extra: g.extra.clone(),
                                }));
                            }
                            kept_in_groups.extend(unknown);
                        }
                    }
                }
                Clause::Known(_) => {}
            }
        }
        filter.entries.extend(kept_in_groups);
        filter.entries.extend(kept);
        for (key, value) in &self.filter.extra {
            filter
                .extra
                .entry(key.clone())
                .or_insert_with(|| value.clone());
        }
        filter.tidy();
        self.filter = filter;
        self.builtin = None;
        self.sort = read.sort.or(self.sort);
        self.group = read.group.or(self.group);
        if let Some(name) = tidy_name(&read.name) {
            self.name = name;
        }
    }

    /// Its automatic icon in the left bar, for a view with none picked
    /// (`icon`): the starters keep the ones they had as fixed filters, the
    /// rest take their first clause's field's.
    pub fn symbol(&self) -> &'static str {
        if self.is_old_pressing() {
            return "flame";
        }
        if let Some((_, icon)) = starters_with_icons().into_iter().find(|(s, _)| {
            s.filter.join == self.filter.join && s.filter.entries == self.filter.entries
        }) {
            return icon;
        }
        self.filter
            .conditions()
            .next()
            .map_or("line.3.horizontal.decrease", |(_, c)| c.shown().symbol())
    }
}

/// A name for the left bar: trimmed and at most 40 characters. None when
/// nothing's left.
pub fn tidy_name(name: &str) -> Option<String> {
    let name = clip(name.trim(), NAME_CHARS_MAX);
    let name = name.trim().to_owned();
    (!name.is_empty()).then_some(name)
}

/// `base`, or `base 2`, `base 3`… when a view already has that name.
pub fn unique_name(base: &str, taken: &[TaskView]) -> String {
    let free = |name: &str| !taken.iter().any(|v| v.name.eq_ignore_ascii_case(name));
    (1..)
        .map(|n| match n {
            1 => base.to_owned(),
            n => format!("{base} {n}"),
        })
        .find(|name| free(name))
        .unwrap_or_else(|| base.to_owned())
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

/// The five fixed starters and the icons the fixed filters had. Needs you
/// holds the blue badge and Pressing (due or overdue, or urgent) the amber.
fn starters_with_icons() -> Vec<(TaskView, &'static str)> {
    let mut needs_you = starter(
        "v_needsyou",
        "Needs you",
        vec![is(Field::Status, "needsYou")],
    );
    needs_you.set_badge(Some(BadgeColor::Blue));
    let mut pressing = starter("v_pressing", "Pressing", vec![]);
    pressing.filter = filter_from_rules(&Rules::default());
    pressing.set_badge(Some(BadgeColor::Amber));
    vec![
        (needs_you, "questionmark.circle"),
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

/// Whether a saved list has had its starters. A list saved before the
/// `taskViewStarters` mark was kept can only be judged by what's in it: a
/// starter (even renamed or re-described) keeps its fixed id, and a tag's
/// view or a copy of one has no sentence, where a view the user made
/// always has. So a list of nothing but views made from sentences never
/// got them (an update dropped the starters as it took over, and a view
/// made before the next task list then stood in for the whole list).
pub fn has_had_starters(list: &[TaskView]) -> bool {
    let fixed = starters_with_icons();
    list.iter()
        .any(|v| v.prompt.is_none() || fixed.iter().any(|(s, _)| s.id == v.id))
}

/// The starters put before the views the user already made, which all
/// stay: it's the starters that give way at the limit.
pub fn starters_before<'a>(
    own: Vec<TaskView>,
    tags: impl IntoIterator<Item = &'a str>,
) -> Vec<TaskView> {
    let room = VIEWS_MAX.saturating_sub(own.len());
    let mut views: Vec<TaskView> = starter_views(tags)
        .into_iter()
        .filter(|s| !own.iter().any(|v| v.id == s.id))
        .take(room)
        .collect();
    views.extend(own);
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

/// The old badge's rules as a view's filter, for moving the old built-in
/// Pressing on: the due rules join into one `due` clause, needs you and all
/// open into one `status` clause, and more than one field makes an "or"
/// group. No rules is an empty filter.
pub fn filter_from_rules(rules: &Rules) -> ViewFilter {
    let words = |pairs: &[(Rule, &str)]| -> Vec<String> {
        pairs
            .iter()
            .filter(|(r, _)| rules.on(*r))
            .map(|(_, w)| (*w).to_owned())
            .collect()
    };
    let due = words(&[(Rule::Overdue, "overdue"), (Rule::DueToday, "today")]);
    let priority = words(&[(Rule::Urgent, "urgent")]);
    let status: Vec<String> = if rules.on(Rule::Open) {
        ["todo", "doing", "needsYou", "waiting"]
            .map(str::to_owned)
            .to_vec()
    } else {
        words(&[(Rule::NeedsYou, "needsYou")])
    };
    let mut clauses: Vec<Clause> = [
        (Field::Due, due),
        (Field::Priority, priority),
        (Field::Status, status),
    ]
    .into_iter()
    .filter(|(_, values)| !values.is_empty())
    .map(|(field, values)| Clause::Known(Condition::new(field, Op::Is, values)))
    .collect();
    let entries = match clauses.len() {
        0 => vec![],
        1 => clauses,
        _ => vec![Clause::Group(Group {
            join: Join::Or,
            clauses: std::mem::take(&mut clauses),
            extra: Map::new(),
        })],
    };
    ViewFilter {
        join: Join::And,
        entries,
        extra: Map::new(),
    }
}

/// A list with the retired built-in Pressing in it, moved on: that view
/// (same id, name, sort, group and layout) becomes an ordinary one showing
/// what this Mac's badge `rules` counted, holding the amber badge. None
/// when there's nothing to move, or when a view already has a `badge` (the
/// list another device has already moved on).
pub fn migrate_pressing(list: &[TaskView], rules: &Rules) -> Option<Vec<TaskView>> {
    if !list.iter().any(TaskView::is_old_pressing)
        || list.iter().any(|v| v.extra.contains_key("badge"))
    {
        return None;
    }
    let mut out = list.to_vec();
    let mut amber = Some(BadgeColor::Amber);
    for v in out.iter_mut().filter(|v| v.is_old_pressing()) {
        v.builtin = None;
        v.filter = filter_from_rules(rules);
        v.set_badge(amber.take());
    }
    Some(out)
}

/// The view holding each badge colour, in the rail's order: the first
/// with it, should a list somehow have two.
pub fn badge_views(list: &[TaskView]) -> Vec<(BadgeColor, &TaskView)> {
    BadgeColor::ALL
        .into_iter()
        .filter_map(|c| list.iter().find(|v| v.badge() == Some(c)).map(|v| (c, v)))
        .collect()
}

/// The colour a view's count is drawn in: the badge it holds.
pub fn find_view_badge(list: &[TaskView], id: &str) -> Option<BadgeColor> {
    badge_views(list)
        .into_iter()
        .find(|(_, v)| v.id == id)
        .map(|(c, _)| c)
}

/// Gives the view `id` a badge colour, taking it off whichever view had
/// it, or (None) takes its colour away.
pub fn give_badge(list: &mut [TaskView], id: &str, color: Option<BadgeColor>) {
    if let Some(c) = color {
        for v in list
            .iter_mut()
            .filter(|v| v.id != id && v.badge() == Some(c))
        {
            v.set_badge(None);
        }
    }
    if let Some(v) = list.iter_mut().find(|v| v.id == id) {
        v.set_badge(color);
    }
}

/// The colour taken off whichever view holds it: that badge goes.
pub fn take_badge(list: &mut [TaskView], color: BadgeColor) {
    for v in list.iter_mut().filter(|v| v.badge() == Some(color)) {
        v.set_badge(None);
    }
}

/// One badge on the Tasks button: its colour, the view it counts, and how
/// many open tasks that view shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BadgeCount {
    pub color: BadgeColor,
    pub view_id: String,
    pub view_name: String,
    pub count: usize,
}

/// Each badge's count, in the rail's order, for every colour a view holds
/// (0 included). Only open tasks count, whatever the view asks for, and a
/// task two badge views show counts in both, so each agrees with its
/// view's count in the left bar.
pub fn count_badges<'a>(
    list: &[TaskView],
    tasks: impl IntoIterator<Item = (&'a ProjectTask, Standing)>,
    clock: &Clock,
) -> Vec<BadgeCount> {
    let held = badge_views(list);
    let mut counts = vec![0; held.len()];
    for (task, standing) in tasks {
        if task.state.closed() {
            continue;
        }
        for ((_, view), n) in held.iter().zip(counts.iter_mut()) {
            if view.matches(task, standing, clock) {
                *n += 1;
            }
        }
    }
    held.into_iter()
        .zip(counts)
        .map(|((color, view), count)| BadgeCount {
            color,
            view_id: view.id.clone(),
            view_name: view.name.clone(),
            count,
        })
        .collect()
}

/// The Tasks button's tip: "2 in Overdue, 5 in Needs you", the badges with
/// anything to count. None when none has.
pub fn badges_tip(counts: &[BadgeCount]) -> Option<String> {
    let parts: Vec<String> = counts
        .iter()
        .filter(|b| b.count > 0)
        .map(|b| format!("{} in {}", b.count, b.view_name))
        .collect();
    (!parts.is_empty()).then(|| parts.join(", "))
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
    /// Set on every answer to a request that carried `current`. A runner
    /// from before changes in words leaves it out, and read the sentence
    /// as a new view: that answer isn't used.
    #[serde(default, deserialize_with = "lenient")]
    pub changed: Option<bool>,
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

/// Said of a change in words that this runner is too old for.
pub const OLD_RUNNER: &str = "The runner needs updating to change this view in words.";

/// Why `tasks.parseView` refused, in words. One changing a view gets a
/// `-32602` naming `current` from a runner that can't read all of the view
/// (it's from before a date op, say).
pub fn parse_refusal(code: i64, message: &str, changing: bool) -> String {
    if changing && code == -32602 && message.contains("current") {
        OLD_RUNNER.to_owned()
    } else {
        format!("Couldn't read that: {message}.")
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

/// Three lists of saved views by id: `base` as this Mac had it before
/// changing it unsynced, `local` as it has it now, `server` as the backend
/// has it (another device may have changed it meanwhile). A view changed on
/// one side only keeps that change; changed on both, this Mac's wins (the
/// later edit, as a synced one would have been). One deleted on one side
/// goes unless the other changed it. New views from both are kept, this
/// Mac's order first and the backend's new ones after.
pub fn merge_views(base: &[TaskView], local: &[TaskView], server: &[TaskView]) -> Vec<TaskView> {
    let find = |list: &[TaskView], id: &str| list.iter().find(|v| v.id == id).cloned();
    let mut out: Vec<TaskView> = Vec::new();
    for v in local {
        let was = find(base, &v.id);
        let changed_here = was.as_ref() != Some(v);
        match find(server, &v.id) {
            Some(s) => out.push(if changed_here { v.clone() } else { s }),
            // Deleted on the backend: kept only if it's new or changed here.
            None => {
                if changed_here {
                    out.push(v.clone());
                }
            }
        }
    }
    for s in server {
        if out.iter().any(|v| v.id == s.id) || local.iter().any(|v| v.id == s.id) {
            continue;
        }
        match find(base, &s.id) {
            // Deleted here: gone, unless the backend changed it since.
            Some(was) if was == *s => {}
            _ => out.push(s.clone()),
        }
    }
    out.truncate(VIEWS_MAX);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_tasks::decode_list;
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

    fn at(status: Status) -> Standing {
        Standing {
            status,
            needs_you: false,
        }
    }

    fn needing(status: Status) -> Standing {
        Standing {
            status,
            needs_you: true,
        }
    }

    fn hit(clauses: Value, t: &ProjectTask, status: Status, clock: &Clock) -> bool {
        view(clauses).matches(t, at(status), clock)
    }

    fn one(field: &str, op: &str, values: &[&str]) -> Value {
        json!([{ "field": field, "op": op, "values": values }])
    }

    #[test]
    fn status_matches_the_live_status_with_both_ops() {
        let c = clock_on("2026-12-16");
        let t = task(json!({}));
        let is = |values: &[&str], s| hit(one("status", "is", values), &t, s, &c);
        assert!(is(&["todo", "doing"], Status::Doing));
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
        for status in StatusGroup::ALL.iter().flat_map(|g| g.statuses()) {
            assert!(is(&[status.wire()], *status), "{status:?}");
            assert_eq!(
                is(&["todo"], *status),
                status.group() == StatusGroup::Todo,
                "todo is the whole group: {status:?}"
            );
        }
    }

    #[test]
    fn needs_you_matches_whatever_the_status_is() {
        let c = clock_on("2026-12-16");
        let t = task(json!({}));
        let yes = view(one("status", "is", &["needsYou"]));
        let no = view(one("status", "isNot", &["needsYou"]));
        for status in [Status::Doing, Status::Todo, Status::Backlog] {
            assert!(yes.matches(&t, needing(status), &c));
            assert!(!yes.matches(&t, at(status), &c));
            assert!(!no.matches(&t, needing(status), &c));
            assert!(no.matches(&t, at(status), &c));
        }
        let mixed = view(one("status", "is", &["needsYou", "doing"]));
        assert!(mixed.matches(&t, needing(Status::Waiting), &c));
        assert!(mixed.matches(&t, at(Status::Doing), &c));
        assert!(!mixed.matches(&t, at(Status::Waiting), &c));
    }

    #[test]
    fn needs_you_is_a_yes_or_no_of_its_own_on_the_chip() {
        let read = |v: Value| serde_json::from_value::<Condition>(v).unwrap();
        let mut c = read(json!({ "field": "status", "op": "is", "values": ["needsYou"] }));
        assert_eq!(c.shown(), Field::NeedsYou);
        assert_eq!(c.chip_op().word(c.shown()), "yes");
        assert!(c.chip_op().is_empty_op(), "no values on the chip");
        c.set_op(ChipOp::IsEmpty).unwrap();
        assert_eq!(c.chip_op().word(c.shown()), "no");
        assert_eq!(
            serde_json::to_value(&c).unwrap(),
            json!({ "field": "status", "op": "isNot", "values": ["needsYou"] })
        );
        assert_eq!(
            Condition::empty(Field::NeedsYou, ChipOp::IsNotEmpty)
                .map(|c| (c.field, c.op, c.values)),
            Some((Field::Status, Op::Is, vec!["needsYou".to_owned()]))
        );
        // Mixed with statuses it's a status chip, as it always was.
        let c = read(json!({ "field": "status", "op": "is", "values": ["needsYou", "doing"] }));
        assert_eq!(c.shown(), Field::Status);
        assert_eq!(c.value_labels(), ["In progress", "Needs you"]);
    }

    #[test]
    fn ticking_statuses_writes_a_whole_to_do_group_as_todo() {
        let words = |w: &[&str]| w.iter().map(|w| (*w).to_owned()).collect::<Vec<_>>();
        let mut c = Condition::new(Field::Status, Op::Is, words(&["todo"]));
        assert_eq!(c.value_labels(), ["To do (all)"]);
        assert!(c.toggle_values(&words(&["backlog"])));
        assert_eq!(c.values, ["upNext", "plainTodo"]);
        assert_eq!(c.value_labels(), ["Up next", "To do"]);
        assert!(c.toggle_values(&words(&["doing", "waiting"])));
        assert_eq!(c.values, ["upNext", "plainTodo", "doing", "waiting"]);
        assert_eq!(c.value_labels(), ["Up next", "To do", "In progress (all)"]);
        // Some of the group ticked: its line ticks the rest, then unticks it.
        assert!(c.toggle_values(&words(&["todo"])));
        assert_eq!(c.values, ["todo", "doing", "waiting"]);
        assert!(c.toggle_values(&words(&["todo"])));
        assert_eq!(c.values, ["doing", "waiting"]);
        assert!(!c.toggle_values(&words(&["doing", "waiting"])));
        // What it doesn't know, and Needs you, stay.
        let mut c = Condition::new(Field::Status, Op::Is, words(&["needsYou", "later", "done"]));
        assert!(c.toggle_values(&words(&["dropped"])));
        assert_eq!(c.values, ["done", "dropped", "needsYou", "later"]);
        assert_eq!(c.value_labels(), ["Complete", "Needs you", "later"]);
        assert!(c.toggle_values(&words(&["needsYou"])));
        assert_eq!(c.values, ["done", "dropped", "later"]);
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
        assert_eq!(
            written["filter"],
            json!({ "all": text["filter"]["all"] }),
            "kept, but not the stale any beside it"
        );
        assert_eq!(written["color"], "red");
        let c = clock_on("2026-12-16");
        assert!(read.matches(&task(json!({ "priority": "high" })), at(Status::Todo), &c));
        assert!(!read.matches(&task(json!({})), at(Status::Todo), &c));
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

    fn urgent_or_due() -> Value {
        json!({ "any": [
            { "field": "due", "op": "is", "values": ["overdue", "today"] },
            { "field": "priority", "op": "is", "values": ["urgent"] },
        ] })
    }

    #[test]
    fn a_group_holds_when_one_of_its_clauses_does() {
        let c = clock_on("2026-12-16");
        let shows = |clauses: Value, t: &ProjectTask| hit(clauses, t, Status::Todo, &c);
        let group = json!([urgent_or_due()]);
        assert!(shows(group.clone(), &due("2026-12-15")));
        assert!(shows(group.clone(), &due("2026-12-16")));
        assert!(shows(group.clone(), &task(json!({ "priority": "urgent" }))));
        assert!(!shows(
            group,
            &task(json!({ "priority": "high", "due": "2026-12-20" }))
        ));
        // (overdue or today or urgent) and weekend.
        let narrowed =
            json!([urgent_or_due(), { "field": "tag", "op": "is", "values": ["weekend"] }]);
        assert!(!shows(
            narrowed.clone(),
            &task(json!({ "priority": "urgent" }))
        ));
        assert!(shows(
            narrowed,
            &task(json!({ "priority": "urgent", "tags": ["weekend"] }))
        ));
    }

    #[test]
    fn groups_of_one_or_none_read_as_a_clause_or_nothing() {
        let v = view(json!([
            { "any": [] },
            { "any": [{ "field": "kind", "op": "is", "values": ["bug"] }] },
        ]));
        assert_eq!(v.filter.entries.len(), 1);
        assert!(matches!(&v.filter.entries[0], Clause::Known(c) if c.field == Field::Kind));
        let written = serde_json::to_value(&v).unwrap();
        assert_eq!(
            written["filter"],
            json!({ "all": [{ "field": "kind", "op": "is", "values": ["bug"] }] })
        );
        let empty = view(json!([{ "any": [] }]));
        assert!(empty.filter.is_empty());
        let c = clock_on("2026-12-16");
        assert!(empty.matches(&task(json!({})), at(Status::Todo), &c));
    }

    #[test]
    fn in_a_group_an_unknown_clause_never_holds_and_is_kept() {
        let c = clock_on("2026-12-16");
        let clauses = json!([{ "any": [
            { "field": "estimate", "op": "is", "values": ["small"] },
            { "field": "priority", "op": "is", "values": ["urgent"] },
            { "any": [{ "field": "kind", "op": "is", "values": ["bug"] }, { "field": "kind", "op": "is", "values": ["chore"] }] },
        ] }]);
        assert!(!hit(clauses.clone(), &task(json!({})), Status::Todo, &c));
        assert!(
            !hit(
                clauses.clone(),
                &task(json!({ "kind": "bug" })),
                Status::Todo,
                &c
            ),
            "a group in a group never holds"
        );
        assert!(hit(
            clauses.clone(),
            &task(json!({ "priority": "urgent" })),
            Status::Todo,
            &c
        ));
        let written = serde_json::to_value(view(clauses.clone())).unwrap();
        assert_eq!(written["filter"]["all"], clauses, "kept as it came");
        // A group of nothing it can read is left out, as an unknown clause is.
        let unknown = json!([
            { "any": [{ "field": "estimate", "op": "is", "values": ["small"] }, { "field": "size", "op": "is", "values": ["big"] }] },
            { "field": "priority", "op": "is", "values": ["high"] },
        ]);
        assert!(hit(
            unknown,
            &task(json!({ "priority": "high" })),
            Status::Todo,
            &c
        ));
    }

    #[test]
    fn a_group_round_trips_and_an_old_file_still_reads() {
        let clauses =
            json!([urgent_or_due(), { "field": "tag", "op": "is", "values": ["weekend"] }]);
        let v = view(clauses.clone());
        assert_eq!(
            v.filter.conditions().map(|(at, _)| at).collect::<Vec<_>>(),
            [
                At {
                    entry: 0,
                    choice: Some(0)
                },
                At {
                    entry: 0,
                    choice: Some(1)
                },
                At::plain(1)
            ]
        );
        let written = serde_json::to_value(&v).unwrap();
        assert_eq!(written["filter"], json!({ "all": clauses }));
        let back: TaskView = serde_json::from_value(written).unwrap();
        assert_eq!(back, v);
        let old: TaskView = serde_json::from_value(json!({
            "id": "v_jr5zvu6c7", "name": "Due Now", "prompt": "due today or overdue",
            "filter": { "all": [{ "field": "due", "op": "is", "values": ["today", "overdue"] }] }
        }))
        .unwrap();
        assert_eq!(old.filter.conditions().count(), 1);
        assert!(matches!(&old.filter.entries[0], Clause::Known(_)));
    }

    #[test]
    fn or_on_a_chip_makes_a_group_and_removing_down_to_one_leaves_a_clause() {
        let mut f = view(one("priority", "is", &["urgent"])).filter;
        assert!(f.add_choice(At::plain(0), Field::Due, "overdue"));
        assert!(matches!(&f.entries[0], Clause::Group(g) if g.clauses.len() == 2));
        let in_group = At {
            entry: 0,
            choice: Some(1),
        };
        f.toggle_values(in_group, &["today".to_owned()]);
        assert!(f.add_choice(in_group, Field::Tag, "weekend"));
        assert_eq!(f.conditions().count(), 3);
        assert_eq!(
            f.find_only_value(Field::Tag),
            None,
            "a choice isn't what a new task takes"
        );
        for _ in 0..10 {
            f.add_choice(At::plain(0), Field::Kind, "bug");
        }
        assert!(matches!(&f.entries[0], Clause::Group(g) if g.clauses.len() == GROUP_MAX));
        assert!(!f.add_choice(At::plain(0), Field::Kind, "bug"));
        f.set_op(in_group, ChipOp::IsNot).unwrap();
        assert!(
            matches!(&f.entries[0], Clause::Group(g) if matches!(&g.clauses[1], Clause::Known(c) if c.op == Op::IsNot))
        );
        for _ in 0..GROUP_MAX - 1 {
            f.remove(At {
                entry: 0,
                choice: Some(1),
            });
        }
        assert!(matches!(&f.entries[0], Clause::Known(c) if c.field == Field::Priority));
        f.add_choice(At::plain(0), Field::Due, "today");
        f.toggle_values(
            At {
                entry: 0,
                choice: Some(0),
            },
            &["urgent".to_owned()],
        );
        assert!(
            matches!(&f.entries[0], Clause::Known(c) if c.field == Field::Due),
            "unticking the last value leaves the other plain"
        );
    }

    #[test]
    fn the_switches_look_inside_groups() {
        let hidden = Show {
            agent_added: false,
            ..Show::default()
        };
        let v = view(json!([{ "any": [
            { "field": "status", "op": "is", "values": ["done"] },
            { "field": "addedBy", "op": "is", "values": ["agent"] },
        ] }]));
        assert!(v.show(hidden).closed && v.show(hidden).agent_added);
        let not = view(json!([{ "any": [
            { "field": "status", "op": "isNot", "values": ["done"] },
            { "field": "addedBy", "op": "is", "values": ["you"] },
        ] }]));
        assert!(!not.show(hidden).closed && !not.show(hidden).agent_added);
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

    /// The old fixed filters, by what their names say now.
    fn old_filter(name: &str, t: &ProjectTask, s: Standing) -> bool {
        match name {
            "Needs you" => s.needs_you,
            "Up next" => s.status == Status::UpNext,
            "Backlog" => s.status == Status::Backlog,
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
        for v in views.iter().filter(|v| v.name != "Pressing") {
            for t in &tasks {
                for needs_you in [false, true] {
                    let s = Standing {
                        needs_you,
                        ..t.standing(|_| None)
                    };
                    assert_eq!(
                        v.matches(t, s, &c),
                        old_filter(&v.name, t, s),
                        "{} on {:?} {s:?}",
                        v.name,
                        t.list
                    );
                }
            }
        }
    }

    #[test]
    fn a_list_of_only_his_own_views_is_owed_the_starters() {
        let mut own = starter("v_jr5zvu6c7", "Due Now", vec![is(Field::Due, "today")]);
        own.prompt = Some("due today or overdue".into());
        assert!(!has_had_starters(std::slice::from_ref(&own)));
        assert!(!has_had_starters(&[]));

        let views = starters_before(vec![own.clone()], ["video"]);
        let names: Vec<&str> = views.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Needs you",
                "Pressing",
                "Up next",
                "Backlog",
                "No project",
                "video",
                "Due Now"
            ]
        );
        assert!(has_had_starters(&views), "and only once");

        // A starter he re-described has a sentence but keeps its id, and a
        // tag's view has no sentence: either says the starters were made.
        let mut redescribed = starter_views([]).remove(0);
        redescribed.prompt = Some("questions for me".into());
        assert!(has_had_starters(&[redescribed, own.clone()]));
        let tag = starter_views(["video"]).pop().unwrap();
        assert!(has_had_starters(&[tag, own.clone()]));

        // His own views all stay at the limit; the starters give way.
        let full: Vec<TaskView> = (0..VIEWS_MAX - 2)
            .map(|n| {
                let mut v = own.clone();
                v.id = format!("v_own{n:04}");
                v
            })
            .collect();
        let views = starters_before(full, ["video"]);
        assert_eq!(views.len(), VIEWS_MAX);
        assert_eq!(views[1].name, "Pressing");
        assert_eq!(views[2].id, "v_own0000");
    }

    /// The cases the iPhone and the website run too
    /// (shared/cases/task-views.json), so the three copies can't drift.
    #[test]
    fn shared_cases_match() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/task-views.json"
        );
        let file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut wrong: Vec<String> = Vec::new();
        let mut ran = 0;
        for case in file["cases"].as_array().unwrap() {
            if case["differs"].get("desktop").is_some() {
                continue;
            }
            ran += 1;
            let name = case["name"].as_str().unwrap();
            let Some(view) = crate::wire::read::<TaskView>(case["view"].clone()) else {
                wrong.push(format!("{name}: the view didn't read"));
                continue;
            };
            if case.get("task").is_none() {
                let got = json!({
                    "showsClosed": view.shows_closed(),
                    "showsAgentAdded": view.shows_agent_added(),
                });
                if got != case["expect"] {
                    wrong.push(format!("{name}: got {got}"));
                }
                continue;
            }
            let Some(task) = decode_list(&json!([case["task"]])).pop() else {
                wrong.push(format!("{name}: the task didn't read"));
                continue;
            };
            let word = case["status"].as_str().unwrap();
            let status = StatusGroup::ALL
                .iter()
                .flat_map(|g| g.statuses())
                .copied()
                .find(|s| *s == Status::Todo && word == "todo" || s.wire() == word)
                .unwrap_or_else(|| panic!("{name}: unknown status {word}"));
            let standing = Standing {
                status,
                needs_you: case["needsYou"].as_bool().unwrap_or(false),
            };
            let now = chrono::DateTime::parse_from_rfc3339(case["now"].as_str().unwrap()).unwrap();
            let clock = Clock {
                now_ms: now.timestamp_millis(),
                zone: *now.offset(),
            };
            let got = view.matches(&task, standing, &clock);
            if Some(got) != case["expect"].as_bool() {
                wrong.push(format!("{name}: got {got}"));
            }
        }
        assert!(ran > 200, "only {ran} cases ran");
        assert!(
            wrong.is_empty(),
            "{} of {ran} wrong: {wrong:#?}",
            wrong.len()
        );
    }

    #[test]
    fn the_old_pressing_shows_the_old_default_until_moved_on() {
        let mut old = starter("v_pressing", "Pressing", vec![]);
        old.builtin = Some(PRESSING.into());
        let c = Clock::local(1_800_000_000_000);
        let urgent = task(json!({ "priority": "urgent" }));
        assert!(old.matches(&urgent, at(Status::Todo), &c));
        let done = task(json!({ "priority": "urgent", "state": "done" }));
        assert!(!old.matches(&done, at(Status::Done), &c));
        assert!(!old.matches(&task(json!({})), needing(Status::Todo), &c));
        let mut odd = old;
        odd.builtin = Some("someday".into());
        assert!(!odd.matches(&urgent, at(Status::Todo), &c));
    }

    fn old_list() -> Vec<TaskView> {
        serde_json::from_value(json!([
            { "id": "v_needsyou", "name": "Needs you", "filter": { "all": [
                { "field": "status", "op": "is", "values": ["needsYou"] }] } },
            { "id": "v_pressing", "name": "Hot", "builtin": "pressing", "filter": { "all": [] },
              "sort": "due", "group": "project", "layout": "columns" },
            { "id": "v_upnext", "name": "Up next", "filter": { "all": [] } },
        ]))
        .unwrap()
    }

    fn rules(on: &[Rule]) -> Rules {
        Rules(on.iter().map(|r| (*r, r.default_tone())).collect())
    }

    #[test]
    fn the_old_pressing_moves_on_in_place_with_the_rules_as_its_filter() {
        let moved = migrate_pressing(&old_list(), &Rules::default()).unwrap();
        let v = serde_json::to_value(&moved[1]).unwrap();
        assert_eq!(
            v,
            json!({ "id": "v_pressing", "name": "Hot", "filter": { "all": [{ "any": [
                { "field": "due", "op": "is", "values": ["overdue", "today"] },
                { "field": "priority", "op": "is", "values": ["urgent"] },
            ] }] }, "sort": "due", "group": "project", "layout": "columns", "badge": "amber" })
        );
        assert_eq!(moved[0], old_list()[0], "the others stay as they were");
        assert_eq!(moved.len(), 3);
        // Moved on: nothing more to do, and it's the starter's filter.
        assert_eq!(migrate_pressing(&moved, &Rules::default()), None);
        assert_eq!(moved[1].filter, starter_views([])[1].filter);
        assert_eq!(moved[1].symbol(), "flame");
    }

    #[test]
    fn each_rule_becomes_its_clause_and_one_field_stays_a_clause() {
        let filter = |on: &[Rule]| serde_json::to_value(filter_from_rules(&rules(on))).unwrap();
        assert_eq!(filter(&[]), json!({ "all": [] }));
        assert_eq!(
            filter(&[Rule::Overdue]),
            json!({ "all": [{ "field": "due", "op": "is", "values": ["overdue"] }] })
        );
        assert_eq!(
            filter(&[Rule::DueToday, Rule::Overdue]),
            json!({ "all": [{ "field": "due", "op": "is", "values": ["overdue", "today"] }] })
        );
        assert_eq!(
            filter(&[Rule::NeedsYou]),
            json!({ "all": [{ "field": "status", "op": "is", "values": ["needsYou"] }] })
        );
        assert_eq!(
            filter(&[Rule::Open, Rule::NeedsYou]),
            json!({ "all": [{ "field": "status", "op": "is", "values": ["todo", "doing", "needsYou", "waiting"] }] })
        );
        assert_eq!(
            filter(&[Rule::Urgent, Rule::NeedsYou, Rule::DueToday]),
            json!({ "all": [{ "any": [
                { "field": "due", "op": "is", "values": ["today"] },
                { "field": "priority", "op": "is", "values": ["urgent"] },
                { "field": "status", "op": "is", "values": ["needsYou"] },
            ] }] })
        );
        // No rules: an empty filter, which shows every open task's view.
        let moved = migrate_pressing(&old_list(), &rules(&[])).unwrap();
        assert!(moved[1].filter.is_empty());
        assert_eq!(moved[1].badge(), Some(BadgeColor::Amber));
    }

    #[test]
    fn a_list_another_device_moved_on_is_left_alone() {
        let mut list = old_list();
        list[0].extra.insert("badge".into(), json!("blue"));
        assert_eq!(migrate_pressing(&list, &Rules::default()), None);
        // An unknown colour is still a badge someone set.
        list[0].extra.insert("badge".into(), json!("green"));
        assert_eq!(migrate_pressing(&list, &Rules::default()), None);
        assert_eq!(list[0].badge(), None);
        assert_eq!(
            serde_json::to_value(&list[0]).unwrap()["badge"],
            "green",
            "kept on save"
        );
        // No old Pressing: nothing to move.
        let starters = starter_views([]);
        assert_eq!(migrate_pressing(&starters, &Rules::default()), None);
    }

    #[test]
    fn the_starters_hold_blue_and_amber() {
        let views = starter_views(["Design"]);
        let held: Vec<(BadgeColor, &str)> = badge_views(&views)
            .into_iter()
            .map(|(c, v)| (c, v.name.as_str()))
            .collect();
        assert_eq!(
            held,
            [
                (BadgeColor::Amber, "Pressing"),
                (BadgeColor::Blue, "Needs you")
            ]
        );
        assert!(views.iter().all(|v| v.builtin.is_none()));
        let pressing = serde_json::to_value(&views[1]).unwrap();
        assert_eq!(
            pressing,
            json!({ "id": "v_pressing", "name": "Pressing", "filter": { "all": [{ "any": [
                { "field": "due", "op": "is", "values": ["overdue", "today"] },
                { "field": "priority", "op": "is", "values": ["urgent"] },
            ] }] }, "badge": "amber" })
        );
        assert_eq!(serde_json::to_value(&views[0]).unwrap()["badge"], "blue");
    }

    #[test]
    fn a_colour_is_held_by_one_view_at_a_time() {
        let mut views = starter_views([]);
        // Amber moves from Pressing to Up next.
        give_badge(&mut views, "v_upnext", Some(BadgeColor::Amber));
        assert_eq!(find_view_badge(&views, "v_upnext"), Some(BadgeColor::Amber));
        assert_eq!(find_view_badge(&views, "v_pressing"), None);
        assert!(!views[1].extra.contains_key("badge"));
        // A view has one colour: red replaces its amber.
        give_badge(&mut views, "v_upnext", Some(BadgeColor::Red));
        assert_eq!(views[2].badge(), Some(BadgeColor::Red));
        assert_eq!(badge_views(&views).len(), 2);
        give_badge(&mut views, "v_upnext", None);
        assert_eq!(views[2].badge(), None);
        take_badge(&mut views, BadgeColor::Blue);
        assert!(badge_views(&views).is_empty());
        // A list that somehow has two: the first holds it.
        let mut two = starter_views([]);
        two[3].set_badge(Some(BadgeColor::Blue));
        assert_eq!(find_view_badge(&two, "v_needsyou"), Some(BadgeColor::Blue));
        assert_eq!(find_view_badge(&two, "v_backlog"), None);
    }

    #[test]
    fn badges_count_open_tasks_and_a_task_in_two_counts_in_both() {
        let c = clock_on("2026-12-16");
        let mut views = starter_views([]);
        give_badge(&mut views, "v_noproject", Some(BadgeColor::Red));
        let tasks = [
            // Pressing and needs you.
            (task(json!({ "priority": "urgent" })), needing(Status::Todo)),
            (task(json!({ "due": "2026-12-15" })), at(Status::Todo)),
            (task(json!({})), needing(Status::Todo)),
            // Closed: never counted, even by a view that asks for them.
            (
                task(json!({ "state": "done", "priority": "urgent" })),
                needing(Status::Todo),
            ),
            (
                task(json!({ "state": "dropped", "projectIds": [] })),
                at(Status::Dropped),
            ),
            (task(json!({ "projectIds": ["p"] })), at(Status::Todo)),
        ];
        let counts = count_badges(&views, tasks.iter().map(|(t, s)| (t, *s)), &c);
        let got: Vec<(BadgeColor, &str, usize)> = counts
            .iter()
            .map(|b| (b.color, b.view_name.as_str(), b.count))
            .collect();
        assert_eq!(
            got,
            [
                (BadgeColor::Red, "No project", 0),
                (BadgeColor::Amber, "Pressing", 2),
                (BadgeColor::Blue, "Needs you", 2),
            ]
        );
        assert_eq!(
            badges_tip(&counts).as_deref(),
            Some("2 in Pressing, 2 in Needs you")
        );
        let mut all_done = views.clone();
        give_badge(&mut all_done, "v_needsyou", None);
        let none = count_badges(&all_done, std::iter::empty(), &c);
        assert_eq!(badges_tip(&none), None);
        assert_eq!(none.len(), 2);
        // A view asking for done tasks still counts only open ones.
        let mut done_view = view(one("status", "is", &["done", "needsYou"]));
        done_view.set_badge(Some(BadgeColor::Red));
        let counts = count_badges(
            std::slice::from_ref(&done_view),
            tasks.iter().map(|(t, s)| (t, *s)),
            &c,
        );
        assert_eq!(counts[0].count, 2);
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
    fn a_picked_icon_is_kept_beside_the_automatic_one() {
        let mut view = view(one("tag", "is", &["weekend"]));
        assert_eq!(view.icon(), None);
        view.set_icon(Some("coffee"));
        let saved = serde_json::to_value(&view).unwrap();
        assert_eq!(saved["icon"], "coffee");
        let mut read: TaskView = serde_json::from_value(saved).unwrap();
        assert_eq!(read.icon(), Some("coffee"));
        // Changing what it shows leaves it, and so does a copy.
        read.filter = ViewFilter::default();
        assert_eq!(read.clone().icon(), Some("coffee"));
        read.set_icon(None);
        assert!(!serde_json::to_value(&read)
            .unwrap()
            .as_object()
            .unwrap()
            .contains_key("icon"));
        // Something that isn't a name is kept, and reads as none.
        read.extra.insert("icon".into(), json!({ "emoji": "x" }));
        assert_eq!(read.icon(), None);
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
        f.set_op(At::plain(0), ChipOp::IsNot).unwrap();
        assert!(matches!(&f.entries[0], Clause::Known(c) if c.op == Op::IsNot));
        f.toggle_values(At::plain(0), &["urgent".to_owned()]);
        assert!(matches!(&f.entries[0], Clause::Known(c) if c.values == ["high", "urgent"]));
        f.toggle_values(At::plain(0), &["high".to_owned()]);
        f.toggle_values(At::plain(0), &["urgent".to_owned()]);
        assert!(
            f.is_empty(),
            "unticking the last value takes the clause away"
        );
        assert_eq!(
            f.add_condition(is(Field::Due, "none"), None),
            Ok(At::plain(0))
        );
        assert_eq!(
            f.add_condition(is(Field::Tag, "Design"), None),
            Ok(At::plain(1))
        );
        assert_eq!(f.find_only_value(Field::Tag), Some("Design"));
        f.remove(At::plain(0));
        assert_eq!(f.entries.len(), 1);
        for _ in 0..20 {
            let _ = f.add_condition(is(Field::Status, "todo"), None);
        }
        assert_eq!(f.entries.len(), CLAUSES_MAX);
        assert_eq!(f.find_only_value(Field::Status), None);
    }

    fn filter(value: Value) -> ViewFilter {
        serde_json::from_value(value).unwrap()
    }

    fn clause(field: &str, op: &str, values: &[&str]) -> Value {
        json!({ "field": field, "op": op, "values": values })
    }

    #[test]
    fn an_or_filter_is_written_as_any_with_no_all() {
        let or = filter(
            json!({ "any": [clause("tag", "is", &["weekday"]), clause("priority", "is", &["urgent"])] }),
        );
        assert_eq!(or.join, Join::Or);
        assert_eq!(
            serde_json::to_value(&or).unwrap(),
            json!({ "any": [clause("tag", "is", &["weekday"]), clause("priority", "is", &["urgent"])] })
        );
        // A non-empty any wins, and the stale all beside it isn't written.
        let both = filter(json!({
            "all": [clause("priority", "is", &["high"])],
            "any": [clause("tag", "is", &["x"]), clause("tag", "is", &["y"])],
            "note": 1,
        }));
        assert_eq!(both.join, Join::Or);
        assert_eq!(
            serde_json::to_value(&both).unwrap(),
            json!({ "any": [clause("tag", "is", &["x"]), clause("tag", "is", &["y"])], "note": 1 })
        );
        // An empty any is read as all, and the and filter written as today.
        let and = filter(json!({ "any": [], "all": [clause("priority", "is", &["high"])] }));
        assert_eq!(and.join, Join::And);
        assert_eq!(
            serde_json::to_value(&and).unwrap(),
            json!({ "all": [clause("priority", "is", &["high"])] })
        );
        assert_eq!(filter(json!({})), ViewFilter::default());
        // An or line of one entry is written as all: it matches the same.
        let lone = filter(json!({ "any": [clause("tag", "is", &["x"])] }));
        assert_eq!(lone.join, Join::And);
        assert_eq!(
            serde_json::to_value(&lone).unwrap(),
            json!({ "all": [clause("tag", "is", &["x"])] })
        );
        // A non-empty any wins even when all beside it isn't a list.
        assert_eq!(
            filter(json!({ "all": 3, "any": [clause("tag", "is", &["x"]), clause("tag", "is", &["y"])] }))
                .join,
            Join::Or
        );
        let group = filter(
            json!({ "all": [{ "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])], "any": [clause("tag", "is", &["c"]), clause("tag", "is", &["d"])] }] }),
        );
        assert_eq!(
            group.find_group_join(0),
            Some(Join::Or),
            "a group's non-empty any wins"
        );
        assert!(serde_json::from_value::<ViewFilter>(json!({ "all": "x" })).is_err());
    }

    #[test]
    fn groups_of_either_kind_round_trip_and_odd_ones_are_kept() {
        let text = json!({ "any": [
            clause("tag", "is", &["weekday"]),
            { "all": [clause("priority", "is", &["urgent"]), clause("list", "is", &["Up next"])], "x": 2 },
            { "all": "priority" },
        ] });
        let f = filter(text.clone());
        assert!(
            matches!(&f.entries[1], Clause::Group(g) if g.join == Join::And && g.clauses.len() == 2)
        );
        assert!(matches!(&f.entries[2], Clause::Unknown(_)));
        assert_eq!(serde_json::to_value(&f).unwrap(), text);
        assert_eq!(f.conditions().count(), 3);
        // A group's stale other key isn't written either.
        let g = filter(
            json!({ "any": [clause("tag", "is", &["c"]), { "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])], "any": [] }] }),
        );
        assert_eq!(
            serde_json::to_value(&g).unwrap(),
            json!({ "any": [clause("tag", "is", &["c"]), { "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] }] })
        );
    }

    #[test]
    fn a_chip_reads_its_op_from_its_values() {
        let read = |field: &str, op: &str, values: &[&str]| -> ChipOp {
            serde_json::from_value::<Condition>(clause(field, op, values))
                .unwrap()
                .chip_op()
        };
        assert_eq!(read("priority", "is", &["none"]), ChipOp::IsEmpty);
        assert_eq!(read("priority", "is", &["None"]), ChipOp::IsEmpty);
        assert_eq!(read("priority", "isNot", &["none"]), ChipOp::IsNotEmpty);
        assert_eq!(read("priority", "is", &["high", "none"]), ChipOp::Is);
        assert_eq!(read("due", "is", &["any"]), ChipOp::IsNotEmpty);
        assert_eq!(read("due", "isNot", &["none"]), ChipOp::IsNotEmpty);
        assert_eq!(read("due", "isNot", &["any"]), ChipOp::IsNot);
        assert_eq!(read("threads", "is", &["any"]), ChipOp::IsNotEmpty);
        assert_eq!(read("threads", "isNot", &["any"]), ChipOp::IsEmpty);
        assert_eq!(read("tag", "is", &["none"]), ChipOp::IsEmpty);
        assert_eq!(read("owner", "is", &["any"]), ChipOp::Is);
        // Fields that are never empty, and title text, keep Is.
        assert_eq!(read("status", "is", &["none"]), ChipOp::Is);
        assert_eq!(read("title", "is", &["none"]), ChipOp::Is);
        assert_eq!(ChipOp::Is.label(Field::Tag), "Contains");
        assert_eq!(ChipOp::IsNot.word(Field::Project), "does not contain");
        assert_eq!(ChipOp::IsNot.word(Field::Priority), "is not");
        assert_eq!(Field::Threads.ops(), [ChipOp::IsEmpty, ChipOp::IsNotEmpty]);
        assert_eq!(Field::Status.ops(), [ChipOp::Is, ChipOp::IsNot]);
        assert_eq!(Field::Threads.first_op(), None);
        assert_eq!(Field::Tag.first_op(), Some(Op::Is));
    }

    #[test]
    fn values_menus_leave_out_what_the_empty_ops_say() {
        assert_eq!(
            Field::Priority.menu_values().unwrap(),
            ["urgent", "high", "medium", "low"]
        );
        assert!(!Field::Due.menu_values().unwrap().contains(&"any"));
        assert!(!Field::Due.menu_values().unwrap().contains(&"none"));
        assert_eq!(
            Field::Status.menu_values().unwrap().len(),
            Field::Status.fixed_values().unwrap().len()
        );
        assert!(Field::Tag.is_empty_token("NONE"));
        assert!(!Field::Status.is_empty_token("none"));
    }

    #[test]
    fn the_op_menu_keeps_values_or_sets_the_empty_ones() {
        let mut f = view(one("priority", "is", &["high", "low"])).filter;
        let at = At::plain(0);
        f.set_op(at, ChipOp::IsNot).unwrap();
        assert_eq!(f.find_condition(at).unwrap().values, ["high", "low"]);
        assert_eq!(f.find_condition(at).unwrap().op, Op::IsNot);
        f.set_op(at, ChipOp::IsEmpty).unwrap();
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            json!({ "all": [clause("priority", "is", &["none"])] })
        );
        f.set_op(at, ChipOp::IsNotEmpty).unwrap();
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            json!({ "all": [clause("priority", "isNot", &["none"])] })
        );
        // Is from an empty op needs a value first: nothing changes till one.
        assert_eq!(f.set_op(at, ChipOp::Is), Err(Refused::NeedsValue));
        assert_eq!(f.find_condition(at).unwrap().chip_op(), ChipOp::IsNotEmpty);
        f.set_op_values(at, Op::Is, &["urgent".to_owned()]).unwrap();
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            json!({ "all": [clause("priority", "is", &["urgent"])] })
        );
        // Due and threads write Is not empty as is [any].
        let mut due = view(one("due", "is", &["today"])).filter;
        due.set_op(at, ChipOp::IsNotEmpty).unwrap();
        assert_eq!(due.find_condition(at).unwrap().values, ["any"]);
        assert_eq!(due.find_condition(at).unwrap().op, Op::Is);
        assert_eq!(
            Condition::empty(Field::Threads, ChipOp::IsEmpty).unwrap(),
            is(Field::Threads, "none")
        );
        assert_eq!(Condition::empty(Field::Tag, ChipOp::Is), None);
        assert_eq!(f.set_op(At::plain(5), ChipOp::Is), Err(Refused::Gone));
    }

    #[test]
    fn a_date_op_with_anything_off_is_kept_as_it_came_and_has_no_chip() {
        let bad = [
            clause("added", "before", &["2026-12-25"]),
            clause("due", "before", &[]),
            clause("due", "before", &["2026-12-25", "2026-12-26"]),
            clause("due", "on", &["today"]),
            clause("due", "on", &["2026-02-31"]),
            clause("due", "on", &["2026-1-01"]),
            clause("due", "on", &["+026-01-01"]),
            clause("due", "on", &[" 2026-12-25"]),
            clause("due", "on", &["2026-12-25T00:00:00Z"]),
            clause("due", "OnOrBefore", &["2026-12-25"]),
            clause("due", "between", &["2026-12-25"]),
            clause("due", "between", &["2026-12-25", "2027-13-01"]),
            json!({ "field": "due", "op": "on", "values": "2026-12-25", "x": 1 }),
        ];
        for value in &bad {
            assert!(
                serde_json::from_value::<Condition>(value.clone()).is_err(),
                "{value}"
            );
        }
        let text = json!({ "all": bad });
        let f = filter(text.clone());
        assert_eq!(f.conditions().count(), 0);
        assert_eq!(serde_json::to_value(&f).unwrap(), text);
        // In a group too, with the good one beside it as it was written.
        let text = json!({ "all": [{ "any": [
            clause("due", "before", &["soon"]),
            { "field": "due", "op": "between", "values": ["2027-01-03", "2026-12-25"], "x": 1 },
        ] }] });
        let f = filter(text.clone());
        assert_eq!(f.conditions().count(), 1);
        assert_eq!(serde_json::to_value(&f).unwrap(), text);
        // And none of them goes to the runner to be changed.
        let v = view(json!([bad[3], clause("due", "after", &["2026-12-25"])]));
        assert_eq!(
            v.as_current()["filter"],
            json!({ "all": [clause("due", "after", &["2026-12-25"])] })
        );
    }

    #[test]
    fn every_op_move_on_due_keeps_a_day_or_needs_one() {
        const ONE_DAY: [ChipOp; 5] = [
            ChipOp::On,
            ChipOp::Before,
            ChipOp::After,
            ChipOp::OnOrBefore,
            ChipOp::OnOrAfter,
        ];
        let due = |op: Op, values: &[&str]| {
            let values = values.iter().map(|v| (*v).to_owned()).collect();
            Condition::new(Field::Due, op, values)
        };
        let empties = [ChipOp::IsEmpty, ChipOp::IsNotEmpty];
        let mut starts = vec![
            due(Op::Is, &["today", "overdue"]),
            due(Op::IsNot, &["today"]),
            due(Op::Between, &["2027-01-03", "2026-12-25"]),
            due(Op::Is, &["none"]),
            due(Op::Is, &["any"]),
        ];
        starts.extend(ONE_DAY.map(|op| due(op.wire().unwrap(), &["2026-12-25"])));
        for c in &starts {
            for &to in Field::Due.ops() {
                let from = c.chip_op();
                let mut moved = c.clone();
                let got = moved.set_op(to);
                let day_now = ONE_DAY.contains(&from) || from == ChipOp::Between;
                let words = [ChipOp::Is, ChipOp::IsNot];
                let keeps = from == to
                    || empties.contains(&to)
                    || (day_now && ONE_DAY.contains(&to))
                    || (words.contains(&from) && words.contains(&to));
                if !keeps {
                    assert_eq!(got, Err(Refused::NeedsValue), "{from:?} to {to:?}");
                    assert_eq!(moved, *c, "{from:?} to {to:?} changed it");
                    continue;
                }
                assert_eq!(got, Ok(()), "{from:?} to {to:?}");
                assert_eq!(moved.chip_op(), to);
                if from != to && ONE_DAY.contains(&to) {
                    assert_eq!(moved.values, ["2026-12-25"], "{from:?} to {to:?}");
                }
            }
        }
        // No other field takes them.
        let mut added = Condition::new(Field::Added, Op::Is, vec!["today".into()]);
        assert_eq!(added.set_op(ChipOp::Before), Err(Refused::Gone));
        assert!(Field::PICKABLE
            .iter()
            .filter(|f| **f != Field::Due)
            .all(|f| !f.ops().iter().any(|op| ONE_DAY.contains(op))));
    }

    #[test]
    fn picked_days_are_written_earliest_first_and_read_as_a_person_says_them() {
        let today = day("2026-12-22");
        let mut c = is(Field::Due, "today");
        assert_eq!(c.days_label(today), None);
        c.set_days(Op::Between, day("2027-01-03"), day("2026-12-25"));
        assert_eq!(
            serde_json::to_value(&c).unwrap(),
            clause("due", "between", &["2026-12-25", "2027-01-03"])
        );
        assert_eq!(c.days_label(today).unwrap(), "25 Dec – 3 Jan 2027");
        // The same day twice is two days on the wire, and one on the chip.
        c.set_days(Op::Between, day("2026-12-25"), day("2026-12-25"));
        assert_eq!(c.values, ["2026-12-25", "2026-12-25"]);
        assert_eq!(c.days_label(today).unwrap(), "25 Dec");
        c.set_days(Op::OnOrAfter, day("2027-12-25"), day("2027-12-25"));
        assert_eq!(c.values, ["2027-12-25"]);
        assert_eq!(c.days_label(today).unwrap(), "25 Dec 2027");
        assert_eq!(c.chip_op().word(c.field), "is on or after");
        // Picking the days it has, written backwards, isn't a change.
        let mut back = Condition::new(
            Field::Due,
            Op::Between,
            vec!["2027-01-03".into(), "2026-12-25".into()],
        );
        assert_eq!(back.days_label(today).unwrap(), "25 Dec – 3 Jan 2027");
        let was = back.clone();
        back.set_days(Op::Between, day("2026-12-25"), day("2027-01-03"));
        assert_eq!(back, was);
        // A day in a year four digits can't say is never written.
        let far = day("9999-12-31").succ_opt().unwrap();
        assert_eq!(write_day(far), None);
        back.set_days(Op::Before, far, far);
        assert_eq!(back, was);
        // Never one a new task can take as its value.
        assert_eq!(ViewFilter::of(vec![c]).find_only_value(Field::Due), None);
    }

    #[test]
    fn switching_the_line_spreads_groups_that_join_its_new_way() {
        let mut f = filter(json!({ "all": [
            clause("status", "isNot", &["done"]),
            { "any": [clause("due", "is", &["today"]), clause("priority", "is", &["urgent"])] },
            clause("tag", "is", &["weekday"]),
        ] }));
        assert!(f.can_join(Join::Or));
        f.set_join(Join::Or).unwrap();
        assert_eq!(f.join, Join::Or);
        assert_eq!(f.entries.len(), 4, "the or group is spread into the line");
        assert!(f.entries.iter().all(|e| matches!(e, Clause::Known(_))));
        // An and group on an or line stays a group when it goes back.
        f.remove(At::plain(3));
        assert!(f.add_choice(At::plain(0), Field::Tag, "weekday"));
        assert!(matches!(&f.entries[0], Clause::Group(g) if g.join == Join::And));
        f.set_join(Join::And).unwrap();
        assert_eq!(f.entries.len(), 4, "the and group is spread back");
        // Spreading past 12 is refused, and nothing changes.
        let mut big = ViewFilter::of(vec![]);
        for _ in 0..3 {
            big.add_group(vec![
                is(Field::Tag, "a"),
                is(Field::Tag, "b"),
                is(Field::Tag, "c"),
                is(Field::Tag, "d"),
                is(Field::Tag, "e"),
            ])
            .unwrap();
        }
        assert!(!big.can_join(Join::Or));
        assert!(big.can_join(Join::And));
        let before = big.clone();
        assert_eq!(big.set_join(Join::Or), Err(Refused::Full));
        assert_eq!(big, before);
    }

    #[test]
    fn finished_chips_go_on_the_line_or_into_a_group() {
        let mut f = ViewFilter::of(vec![is(Field::Status, "todo")]);
        assert_eq!(f.add_condition(is(Field::Tag, "a"), None), Ok(At::plain(1)));
        assert_eq!(
            f.add_condition(is(Field::Tag, "a"), Some(1)),
            Err(Refused::Gone),
            "not a group"
        );
        let entry = f
            .add_group(vec![is(Field::Priority, "urgent"), is(Field::Due, "today")])
            .unwrap();
        assert_eq!(entry, 2);
        assert_eq!(f.find_group_join(entry), Some(Join::Or));
        assert_eq!(
            f.add_condition(is(Field::Kind, "bug"), Some(entry)),
            Ok(At {
                entry,
                choice: Some(2)
            })
        );
        assert_eq!(f.add_group(vec![is(Field::Tag, "a")]), Err(Refused::Full));
        for n in 0..GROUP_MAX - 3 {
            assert!(f
                .add_condition(is(Field::Tag, &n.to_string()), Some(entry))
                .is_ok());
        }
        assert_eq!(
            f.add_condition(is(Field::Tag, "x"), Some(entry)),
            Err(Refused::Full)
        );
        // On an or line a group joins with and, and so does a chip's And….
        let mut or =
            filter(json!({ "any": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] }));
        assert_eq!(or.choice_join(At::plain(0)), Join::And);
        let g = or
            .add_group(vec![
                is(Field::Priority, "urgent"),
                is(Field::List, "Up next"),
            ])
            .unwrap();
        assert_eq!(or.find_group_join(g), Some(Join::And));
        assert!(or.add_choice(At::plain(1), Field::Kind, "bug"));
        assert_eq!(or.find_group_join(1), Some(Join::And));
        assert_eq!(
            serde_json::to_value(&or).unwrap()["any"][2],
            json!({ "all": [clause("priority", "is", &["urgent"]), clause("list", "is", &["Up next"])] })
        );
        while f.entries.len() < CLAUSES_MAX {
            f.add_condition(is(Field::Tag, "z"), None).unwrap();
        }
        assert_eq!(
            f.add_condition(is(Field::Tag, "z"), None),
            Err(Refused::Full)
        );
        assert_eq!(
            f.add_group(vec![is(Field::Tag, "a"), is(Field::Tag, "b")]),
            Err(Refused::Full)
        );
    }

    #[test]
    fn a_new_task_takes_no_value_from_one_choice_of_several() {
        let or = filter(
            json!({ "any": [clause("tag", "is", &["a"]), clause("priority", "is", &["urgent"])] }),
        );
        assert_eq!(or.find_only_value(Field::Tag), None);
        let lone = filter(json!({ "any": [clause("tag", "is", &["a"])] }));
        assert_eq!(lone.find_only_value(Field::Tag), Some("a"));
        // An and group that's the whole of an or line must hold.
        let and_group = filter(
            json!({ "any": [{ "all": [clause("tag", "is", &["a"]), clause("priority", "is", &["urgent"])] }] }),
        );
        assert_eq!(and_group.find_only_value(Field::Tag), Some("a"));
        let or_group = filter(
            json!({ "all": [{ "any": [clause("tag", "is", &["a"]), clause("priority", "is", &["urgent"])] }] }),
        );
        assert_eq!(or_group.find_only_value(Field::Tag), None);
    }

    #[test]
    fn an_or_view_is_sent_and_changed_as_or() {
        let mut v: TaskView = serde_json::from_value(json!({
            "id": "v_test01", "name": "Either",
            "filter": { "any": [
                clause("estimate", "is", &["small"]),
                clause("tag", "is", &["a"]),
                { "all": [clause("priority", "is", &["urgent"]), clause("mood", "is", &["calm"])] },
            ] }
        }))
        .unwrap();
        assert_eq!(
            v.as_current(),
            json!({ "name": "Either", "filter": { "any": [
                clause("tag", "is", &["a"]),
                clause("priority", "is", &["urgent"]),
            ] } })
        );
        let read: ParsedDraft = serde_json::from_value(json!({ "name": "", "filter": { "any": [
            clause("tag", "is", &["b"]),
            clause("priority", "is", &["urgent"]),
        ] } }))
        .unwrap();
        v.take_change(read);
        assert_eq!(v.filter.join, Join::Or);
        assert_eq!(
            serde_json::to_value(&v.filter).unwrap(),
            json!({ "any": [
                clause("tag", "is", &["b"]),
                clause("priority", "is", &["urgent"]),
                clause("mood", "is", &["calm"]),
                clause("estimate", "is", &["small"]),
            ] })
        );
        // An or line of only unknowns, and an empty one, show everything.
        let c = clock_on("2026-12-16");
        let unknowns = TaskView {
            filter: filter(json!({ "any": [clause("mood", "is", &["calm"])] })),
            ..v.clone()
        };
        assert!(unknowns.matches(&task(json!({})), at(Status::Todo), &c));
        let mut empty = v;
        empty.filter = ViewFilter {
            join: Join::Or,
            ..ViewFilter::default()
        };
        assert!(empty.matches(&task(json!({})), at(Status::Todo), &c));
        assert_eq!(empty.symbol(), "line.3.horizontal.decrease");
    }

    #[test]
    fn a_nested_group_is_never_lifted_to_the_line() {
        let nested = json!({ "all": [{ "any": [{ "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] }] }] });
        let f = filter(nested.clone());
        assert!(
            matches!(&f.entries[0], Clause::Group(g) if g.join == Join::Or && g.clauses.len() == 1),
            "a group whose one item is a group stays a group"
        );
        assert_eq!(serde_json::to_value(&f).unwrap(), nested);
        assert_eq!(f.conditions().count(), 0, "nothing in it is read");
        // Removing beside a nested group leaves the group as it is.
        let mut f = filter(json!({ "all": [
            clause("status", "is", &["todo"]),
            { "any": [clause("tag", "is", &["a"]), { "all": [clause("tag", "is", &["b"]), clause("tag", "is", &["c"])] }] },
        ] }));
        f.remove(At {
            entry: 1,
            choice: Some(0),
        });
        assert!(matches!(&f.entries[1], Clause::Group(g) if g.clauses.len() == 1));
        // A group holding a nested group isn't spread on a join switch.
        let mut f = filter(json!({ "all": [
            clause("status", "is", &["todo"]),
            { "any": [clause("tag", "is", &["a"]), { "all": [clause("tag", "is", &["b"]), clause("tag", "is", &["c"])] }] },
        ] }));
        f.set_join(Join::Or).unwrap();
        assert_eq!(f.entries.len(), 2);
        assert!(matches!(&f.entries[1], Clause::Group(g) if g.clauses.len() == 2));
    }

    #[test]
    fn a_line_of_under_two_entries_is_and_in_memory_too() {
        let lone = filter(json!({ "any": [clause("tag", "is", &["x"])] }));
        assert_eq!(lone.join, Join::And);
        assert_eq!(filter(json!({ "any": [] })).join, Join::And);
        // Down to one entry by a remove: and, and its and group spread.
        let mut f = filter(json!({ "any": [
            { "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] },
            clause("tag", "is", &["c"]),
        ] }));
        f.remove(At::plain(1));
        assert_eq!(f.join, Join::And);
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            json!({ "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] })
        );
        assert_eq!(
            f,
            filter(serde_json::to_value(&f).unwrap()),
            "as it reads back"
        );
        // A chip added then makes an and line, its choice an Or….
        f.remove(At::plain(1));
        assert_eq!(f.choice_join(At::plain(0)), Join::Or);
        f.add_condition(is(Field::Priority, "urgent"), None)
            .unwrap();
        assert_eq!(f.join, Join::And);
        // Pressing's lone or group is kept as it is.
        let pressing = json!({ "all": [{ "any": [clause("due", "is", &["today"]), clause("priority", "is", &["urgent"])] }] });
        let p = filter(pressing.clone());
        assert_eq!(serde_json::to_value(&p).unwrap(), pressing);
        // On read, a lone and group under a one-entry or line is spread.
        let read = filter(
            json!({ "any": [{ "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] }] }),
        );
        assert_eq!(
            serde_json::to_value(&read).unwrap(),
            json!({ "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])] })
        );
    }

    #[test]
    fn room_counts_a_group_being_made() {
        let mut f = ViewFilter::of(vec![]);
        while f.entries.len() < CLAUSES_MAX - 1 {
            f.add_condition(is(Field::Tag, "z"), None).unwrap();
        }
        assert!(f.has_room(0));
        assert!(!f.has_room(1), "the group being made takes the last place");
        let mut g = ViewFilter::of(vec![is(Field::Status, "todo")]);
        g.add_choice(At::plain(0), Field::Status, "doing");
        while g.entries.len() < CLAUSES_MAX - 1 {
            g.add_condition(is(Field::Tag, "z"), None).unwrap();
        }
        // Spreading the or group makes 12: fine alone, not with one held.
        assert!(g.can_join_holding(Join::Or, 0));
        assert!(!g.can_join_holding(Join::Or, 1));
        assert!(g.can_join_holding(Join::And, 1), "the way it joins now");
    }

    #[test]
    fn the_or_menu_offers_the_empty_ops() {
        let mut f = ViewFilter::of(vec![is(Field::Tag, "a")]);
        assert!(f.add_choice_condition(
            At::plain(0),
            Condition::empty(Field::Due, ChipOp::IsNotEmpty).unwrap()
        ));
        assert_eq!(
            serde_json::to_value(&f).unwrap(),
            json!({ "all": [{ "any": [clause("tag", "is", &["a"]), clause("due", "is", &["any"])] }] })
        );
    }

    #[test]
    fn a_field_takes_only_the_ops_it_offers() {
        assert_eq!(Condition::empty(Field::Status, ChipOp::IsEmpty), None);
        assert!(Condition::empty(Field::Threads, ChipOp::IsEmpty).is_some());
        let mut status = is(Field::Status, "todo");
        assert_eq!(status.set_op(ChipOp::IsEmpty), Err(Refused::Gone));
        assert_eq!(status, is(Field::Status, "todo"));
        let mut threads = Condition::empty(Field::Threads, ChipOp::IsEmpty).unwrap();
        assert_eq!(threads.set_op(ChipOp::Is), Err(Refused::Gone));
        assert_eq!(threads.set_op(ChipOp::IsNotEmpty), Ok(()));
    }

    #[test]
    fn a_change_in_words_keeps_the_filters_odd_keys_and_its_groups() {
        let mut v: TaskView = serde_json::from_value(json!({
            "id": "v_test02", "name": "Odd",
            "filter": { "all": [
                clause("tag", "is", &["a"]),
                { "any": [clause("priority", "is", &["urgent"]), clause("due", "is", &["today"]), clause("mood", "is", &["calm"])], "x": 1 },
            ], "note": "kept" }
        }))
        .unwrap();
        let read: ParsedDraft = serde_json::from_value(json!({ "name": "", "filter": { "all": [
            clause("tag", "is", &["b"]),
            { "any": [clause("priority", "is", &["urgent"]), clause("due", "is", &["today"])] },
        ] } }))
        .unwrap();
        v.take_change(read);
        assert_eq!(
            serde_json::to_value(&v.filter).unwrap(),
            json!({ "all": [
                clause("tag", "is", &["b"]),
                { "any": [clause("priority", "is", &["urgent"]), clause("due", "is", &["today"]), clause("mood", "is", &["calm"])], "x": 1 },
            ], "note": "kept" })
        );
    }

    #[test]
    fn unknown_entries_dont_stop_a_value_being_inherited() {
        let f = filter(
            json!({ "any": [clause("tag", "is", &["weekday"]), clause("mood", "is", &["calm"])] }),
        );
        assert_eq!(f.find_only_value(Field::Tag), Some("weekday"));
        let g = filter(
            json!({ "all": [{ "any": [clause("tag", "is", &["weekday"]), clause("mood", "is", &["calm"])] }] }),
        );
        assert_eq!(g.find_only_value(Field::Tag), Some("weekday"));
        let two = filter(
            json!({ "any": [clause("tag", "is", &["weekday"]), clause("priority", "is", &["urgent"])] }),
        );
        assert_eq!(two.find_only_value(Field::Tag), None);
    }

    #[test]
    fn a_lone_group_with_keys_of_its_own_isnt_spread() {
        let text = json!({ "all": [{ "all": [clause("tag", "is", &["a"]), clause("tag", "is", &["b"])], "futureKey": 1 }] });
        let f = filter(text.clone());
        assert_eq!(serde_json::to_value(&f).unwrap(), text);
    }

    #[test]
    fn a_change_in_words_keeps_a_nested_group_inside_a_group() {
        let mut v: TaskView = serde_json::from_value(json!({
            "id": "v_test03", "name": "Nested",
            "filter": { "all": [
                clause("tag", "is", &["a"]),
                { "any": [
                    clause("priority", "is", &["urgent"]),
                    { "all": [clause("due", "is", &["today"]), clause("kind", "is", &["bug"])] },
                    clause("mood", "is", &["calm"]),
                ], "x": 1 },
            ] }
        }))
        .unwrap();
        // The model drops the group: what it held that wasn't sent comes
        // back, the nested group still inside a group so it's still ignored.
        let read: ParsedDraft = serde_json::from_value(json!({ "name": "", "filter": { "all": [
            clause("tag", "is", &["b"]),
            clause("priority", "is", &["high"]),
        ] } }))
        .unwrap();
        v.take_change(read);
        assert_eq!(
            serde_json::to_value(&v.filter).unwrap(),
            json!({ "all": [
                clause("tag", "is", &["b"]),
                clause("priority", "is", &["high"]),
                { "any": [{ "all": [clause("due", "is", &["today"]), clause("kind", "is", &["bug"])] }], "x": 1 },
                clause("mood", "is", &["calm"]),
            ] })
        );
        assert_eq!(
            v.filter.conditions().count(),
            2,
            "the nested group isn't read"
        );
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
    fn a_runner_too_old_for_the_view_says_so_plainly() {
        let old = "current.filter.all[0] is not a clause or group a view can hold.";
        assert_eq!(parse_refusal(-32602, old, true), OLD_RUNNER);
        let said = "Say what the view shows, in 1 to 500 characters";
        assert_eq!(
            parse_refusal(-32602, said, true),
            format!("Couldn't read that: {said}.")
        );
        assert_eq!(
            parse_refusal(-1, "current connection lost", true),
            "Couldn't read that: current connection lost."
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
    fn a_layout_is_kept_per_view_and_an_unknown_one_survives_a_save() {
        let mut v = view(json!([]));
        assert_eq!(v.layout(), None);
        v.set_layout(TaskLayout::Columns);
        assert_eq!(v.layout(), Some(TaskLayout::Columns));
        assert_eq!(serde_json::to_value(&v).unwrap()["layout"], "columns");
        let newer: TaskView = serde_json::from_value(json!({
            "id": "v_test01", "name": "Test", "filter": { "all": [] }, "layout": "timeline"
        }))
        .unwrap();
        assert_eq!(newer.layout(), None, "a layout it doesn't know is unset");
        assert_eq!(serde_json::to_value(&newer).unwrap()["layout"], "timeline");
    }

    #[test]
    fn a_change_in_words_is_sent_without_unknown_clauses_and_they_come_back() {
        let mut v: TaskView = serde_json::from_value(json!({
            "id": "v_test01", "name": "Soon", "sort": "due",
            "filter": { "all": [
                { "field": "estimate", "op": "is", "values": ["small"] },
                { "any": [
                    { "field": "due", "op": "is", "values": ["today"] },
                    { "field": "mood", "op": "is", "values": ["calm"] },
                ] },
            ] }
        }))
        .unwrap();
        assert_eq!(
            v.as_current(),
            json!({ "name": "Soon", "sort": "due", "filter": { "all": [
                { "field": "due", "op": "is", "values": ["today"] },
            ] } })
        );
        let read: ParsedView = serde_json::from_value(json!({
            "view": { "name": "", "filter": { "all": [{ "any": [
                { "field": "due", "op": "is", "values": ["today"] },
                { "field": "priority", "op": "is", "values": ["urgent"] },
            ] }] } },
            "unused": [], "changed": true
        }))
        .unwrap();
        assert_eq!(read.changed, Some(true));
        v.take_change(read.view.unwrap());
        assert_eq!(v.name, "Soon", "no name keeps the old one");
        assert_eq!(v.sort, Some(TaskSort::Due), "no sort keeps the old one");
        let written = serde_json::to_value(&v).unwrap();
        assert_eq!(
            written["filter"]["all"],
            json!([
                { "any": [
                    { "field": "due", "op": "is", "values": ["today"] },
                    { "field": "priority", "op": "is", "values": ["urgent"] },
                ] },
                { "field": "mood", "op": "is", "values": ["calm"] },
                { "field": "estimate", "op": "is", "values": ["small"] },
            ])
        );
        let old: ParsedView =
            serde_json::from_value(json!({ "view": { "name": "A", "filter": { "all": [] } } }))
                .unwrap();
        assert_eq!(old.changed, None, "an old runner's answer isn't a change");
    }

    #[test]
    fn a_made_name_skips_ones_taken() {
        let mut a = view(json!([]));
        a.name = "New view".into();
        assert_eq!(unique_name("New view", &[]), "New view");
        assert_eq!(unique_name("New view", &[a.clone()]), "New view 2");
        let mut b = a.clone();
        b.name = "new view 2".into();
        assert_eq!(unique_name("New view", &[a, b]), "New view 3");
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

    #[test]
    fn merge_views_keeps_both_sides_changes() {
        let v = |id: &str, name: &str| -> TaskView {
            serde_json::from_value(serde_json::json!({ "id": id, "name": name })).unwrap()
        };
        let base = vec![v("a", "A"), v("b", "B"), v("c", "C")];
        // Here: renamed A, deleted C, added D.
        let local = vec![v("a", "A renamed"), v("b", "B"), v("d", "D")];
        // There: renamed B, added E.
        let server = vec![v("a", "A"), v("b", "B2"), v("c", "C"), v("e", "E")];
        assert_eq!(
            merge_views(&base, &local, &server),
            vec![v("a", "A renamed"), v("b", "B2"), v("d", "D"), v("e", "E")]
        );
        // Deleted there, untouched here: gone. Changed here: kept.
        let server = vec![v("c", "C")];
        assert_eq!(
            merge_views(&base, &local, &server),
            vec![v("a", "A renamed"), v("d", "D")]
        );
        // Nothing changed there: this Mac's list as it is.
        assert_eq!(merge_views(&base, &local, &base), local);
    }
}
