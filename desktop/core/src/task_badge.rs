//! The Tasks button's badge: how many open tasks are pressing, by rules Mike
//! ticks (overdue, due today, urgent, needs you, all open), each with a tone
//! of grey, amber or red. One number for every task any ticked rule matches,
//! coloured by the strongest tone among them. Blue stays the needs-you dot's
//! alone, so it is never a tone. Saved in desktop-settings.json
//! (`taskBadge`); the GPUI rail draws it and its right-click popover
//! (`task_badge.rs` there).

use crate::project_tasks::{Priority, ProjectTask, Status};
use chrono::{DateTime, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Rule {
    Overdue,
    DueToday,
    Urgent,
    NeedsYou,
    Open,
}

impl Rule {
    pub const ALL: [Self; 5] = [
        Self::Overdue,
        Self::DueToday,
        Self::Urgent,
        Self::NeedsYou,
        Self::Open,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Overdue => "Overdue",
            Self::DueToday => "Due today",
            Self::Urgent => "Urgent",
            Self::NeedsYou => "Needs you",
            Self::Open => "All open",
        }
    }

    /// The tone a rule gets when it's ticked with none saved for it.
    pub fn default_tone(self) -> Tone {
        match self {
            Self::Overdue => Tone::Red,
            Self::DueToday | Self::Urgent => Tone::Amber,
            Self::NeedsYou | Self::Open => Tone::Grey,
        }
    }

    /// Whether it matches a task, given the day the task is due on.
    fn matches(
        self,
        due: Option<NaiveDate>,
        task: &ProjectTask,
        status: Status,
        today: NaiveDate,
    ) -> bool {
        match self {
            Self::Overdue => due.is_some_and(|d| d < today),
            Self::DueToday => due == Some(today),
            Self::Urgent => task.priority == Some(Priority::Urgent),
            Self::NeedsYou => status == Status::NeedsYou,
            Self::Open => true,
        }
    }
}

/// Grey says there's something there; amber, today; red, late. Ordered by
/// how strong, so the badge takes the strongest.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum Tone {
    #[default]
    Grey,
    Amber,
    Red,
}

impl Tone {
    pub fn label(self) -> &'static str {
        match self {
            Self::Grey => "Grey",
            Self::Amber => "Amber",
            Self::Red => "Red",
        }
    }

    /// The next tone round, for clicking a rule's swatch.
    pub fn next(self) -> Self {
        match self {
            Self::Grey => Self::Amber,
            Self::Amber => Self::Red,
            Self::Red => Self::Grey,
        }
    }
}

/// The ticked rules and their tones. None saved is the default: overdue in
/// red, due today and urgent in amber. Nothing ticked turns the badge off.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Rules(pub BTreeMap<Rule, Tone>);

impl Default for Rules {
    fn default() -> Self {
        Self(
            [Rule::Overdue, Rule::DueToday, Rule::Urgent]
                .into_iter()
                .map(|r| (r, r.default_tone()))
                .collect(),
        )
    }
}

impl Rules {
    pub fn on(&self, rule: Rule) -> bool {
        self.0.contains_key(&rule)
    }

    pub fn tone(&self, rule: Rule) -> Tone {
        self.0.get(&rule).copied().unwrap_or(rule.default_tone())
    }

    pub fn toggle(&mut self, rule: Rule) {
        if self.0.remove(&rule).is_none() {
            self.0.insert(rule, rule.default_tone());
        }
    }

    /// Clicking a rule's swatch: the next tone, ticking it if it wasn't.
    pub fn cycle_tone(&mut self, rule: Rule) {
        let next = self.tone(rule).next();
        self.0.insert(rule, next);
    }

    /// Whether a task counts towards the badge, for the Tasks page's
    /// Pressing filter.
    pub fn matches(&self, task: &ProjectTask, status: Status, today: NaiveDate) -> bool {
        let due = local_due(task);
        !task.state.closed() && self.0.keys().any(|r| r.matches(due, task, status, today))
    }
}

/// What the badge shows, and each rule's count for its popover and tooltip.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Summary {
    /// Open tasks any ticked rule matches, each once.
    pub total: usize,
    /// The strongest tone among the ticked rules they matched.
    pub tone: Tone,
    /// Every rule's open tasks, ticked or not, in `Rule::ALL`'s order.
    pub by_rule: Vec<(Rule, usize)>,
}

impl Summary {
    pub fn count(&self, rule: Rule) -> usize {
        self.by_rule
            .iter()
            .find(|(r, _)| *r == rule)
            .map_or(0, |(_, n)| *n)
    }

    /// The tooltip's breakdown, ticked rules with any tasks: "2 overdue, 3
    /// due today". None when nothing's pressing.
    pub fn breakdown(&self, rules: &Rules) -> Option<String> {
        let parts: Vec<String> = Rule::ALL
            .into_iter()
            .filter(|r| rules.on(*r))
            .filter_map(|r| {
                let n = self.count(r);
                (n > 0).then(|| match r {
                    Rule::Open => format!("{n} open"),
                    _ => format!("{n} {}", r.label().to_lowercase()),
                })
            })
            .collect();
        (!parts.is_empty()).then(|| parts.join(", "))
    }
}

/// Counts open tasks (not done or dropped, subtasks too) against the rules.
pub fn summarize<'a>(
    tasks: impl IntoIterator<Item = (&'a ProjectTask, Status)>,
    rules: &Rules,
    today: NaiveDate,
) -> Summary {
    let mut by_rule: Vec<(Rule, usize)> = Rule::ALL.into_iter().map(|r| (r, 0)).collect();
    let mut total = 0;
    let mut tone = Tone::Grey;
    for (task, status) in tasks {
        if task.state.closed() {
            continue;
        }
        let due = local_due(task);
        let mut counted: Option<Tone> = None;
        for (rule, n) in &mut by_rule {
            if !rule.matches(due, task, status, today) {
                continue;
            }
            *n += 1;
            if let Some(t) = rules.0.get(rule) {
                counted = Some(counted.map_or(*t, |c| c.max(*t)));
            }
        }
        if let Some(t) = counted {
            total += 1;
            tone = tone.max(t);
        }
    }
    Summary {
        total,
        tone,
        by_rule,
    }
}

fn local_due(task: &ProjectTask) -> Option<NaiveDate> {
    task.due.as_deref().and_then(|d| due_day(d, &chrono::Local))
}

/// The day a task is due, where the Mac is. A plain date ("2026-12-24") is
/// that day; a time ("2026-12-24T09:00:00+08:00", or one in UTC) is the
/// local day it falls on, not the first ten letters, which for a UTC time can
/// be a day out.
pub fn due_day<Tz: TimeZone>(due: &str, zone: &Tz) -> Option<NaiveDate> {
    let due = due.trim();
    if let Ok(at) = DateTime::parse_from_rfc3339(due) {
        return Some(at.with_timezone(zone).date_naive());
    }
    due.get(..10)?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_tasks::decode_list;
    use chrono::FixedOffset;
    use serde_json::{json, Value};

    fn day(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    fn tasks(extra: &[(&str, Value)]) -> Vec<ProjectTask> {
        let list: Vec<Value> = extra
            .iter()
            .enumerate()
            .map(|(i, (state, x))| {
                let mut v = json!({ "id": format!("t{i}"), "number": i, "projectId": "p", "type": "task", "title": "T", "state": state, "threadIds": [], "order": i, "by": "agent", "rev": 1, "createdAt": "", "updatedAt": "" });
                for (k, x) in x.as_object().unwrap() {
                    v[k] = x.clone();
                }
                v
            })
            .collect();
        decode_list(&json!(list))
    }

    #[test]
    fn due_day_reads_dates_and_times_where_the_mac_is() {
        let perth = FixedOffset::east_opt(8 * 3600).unwrap();
        assert_eq!(due_day("2026-12-24", &perth), Some(day("2026-12-24")));
        // 20:00 UTC on the 23rd is the 24th in Perth, not the 23rd its
        // first ten letters say.
        assert_eq!(
            due_day("2026-12-23T20:00:00Z", &perth),
            Some(day("2026-12-24"))
        );
        assert_eq!(
            due_day("2026-12-24T09:00:00+08:00", &perth),
            Some(day("2026-12-24"))
        );
        assert_eq!(due_day("soon", &perth), None);
    }

    #[test]
    fn default_counts_overdue_today_and_urgent_once_each_red_when_late() {
        let list = tasks(&[
            ("todo", json!({"due": "2026-12-17"})),
            ("todo", json!({"due": "2026-12-18", "priority": "urgent"})),
            ("doing", json!({"due": "2026-12-25"})),
            ("done", json!({"due": "2026-12-01"})),
            ("dropped", json!({"priority": "urgent"})),
            ("todo", json!({})),
        ]);
        let s = summarize(
            list.iter().map(|t| (t, Status::Todo)),
            &Rules::default(),
            day("2026-12-18"),
        );
        // The urgent task due today counts once.
        assert_eq!(s.total, 2);
        assert_eq!(s.tone, Tone::Red);
        assert_eq!(s.count(Rule::Overdue), 1);
        assert_eq!(s.count(Rule::DueToday), 1);
        assert_eq!(s.count(Rule::Urgent), 1);
        assert_eq!(s.count(Rule::Open), 4);
        assert_eq!(
            s.breakdown(&Rules::default()).as_deref(),
            Some("1 overdue, 1 due today, 1 urgent")
        );
    }

    #[test]
    fn tone_is_the_strongest_ticked_rule_matched() {
        let list = tasks(&[("todo", json!({"due": "2026-12-18"}))]);
        let today = day("2026-12-18");
        let s = summarize(
            list.iter().map(|t| (t, Status::Todo)),
            &Rules::default(),
            today,
        );
        assert_eq!((s.total, s.tone), (1, Tone::Amber));
        // A greyed due-today keeps the badge grey.
        let mut rules = Rules::default();
        rules.cycle_tone(Rule::DueToday);
        rules.cycle_tone(Rule::DueToday);
        assert_eq!(rules.tone(Rule::DueToday), Tone::Grey);
        let s = summarize(list.iter().map(|t| (t, Status::Todo)), &rules, today);
        assert_eq!((s.total, s.tone), (1, Tone::Grey));
    }

    #[test]
    fn needs_you_follows_status_and_unticked_rules_only_count() {
        let list = tasks(&[("todo", json!({})), ("todo", json!({}))]);
        let today = day("2026-12-18");
        let statuses = [Status::NeedsYou, Status::Doing];
        let pairs = || list.iter().zip(statuses);
        let s = summarize(pairs(), &Rules::default(), today);
        assert_eq!(s.total, 0);
        assert_eq!(s.count(Rule::NeedsYou), 1);
        let mut rules = Rules::default();
        rules.toggle(Rule::NeedsYou);
        let s = summarize(pairs(), &rules, today);
        assert_eq!((s.total, s.tone), (1, Tone::Grey));
        assert!(rules.matches(&list[0], Status::NeedsYou, today));
        assert!(!rules.matches(&list[1], Status::Doing, today));
    }

    #[test]
    fn nothing_ticked_turns_it_off_and_saves_as_a_map() {
        let mut rules = Rules::default();
        for r in [Rule::Overdue, Rule::DueToday, Rule::Urgent] {
            rules.toggle(r);
        }
        assert!(rules.0.is_empty());
        let list = tasks(&[("todo", json!({"due": "2026-12-01"}))]);
        let s = summarize(
            list.iter().map(|t| (t, Status::Todo)),
            &rules,
            day("2026-12-18"),
        );
        assert_eq!(s.total, 0);
        assert_eq!(s.breakdown(&rules), None);
        assert_eq!(
            serde_json::to_value(Rules::default()).unwrap(),
            json!({"overdue": "red", "dueToday": "amber", "urgent": "amber"})
        );
    }
}
