//! The old Tasks badge's rules (overdue, due today, urgent, needs you, all
//! open, each with a tone), as `desktop-settings.json` kept them
//! (`taskBadge`). The badges now come from saved views
//! (`task_views::count_badges`); these are only read, once, to give the
//! retired built-in Pressing view its filter (`task_views::migrate_pressing`).
//! Also the day a task is due, which the views match on. It uses neither
//! `task_views` nor `task_calendar`, which both read days from here.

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
    /// The tone a rule got when it was ticked with none saved for it.
    pub fn default_tone(self) -> Tone {
        match self {
            Self::Overdue => Tone::Red,
            Self::DueToday | Self::Urgent => Tone::Amber,
            Self::NeedsYou | Self::Open => Tone::Grey,
        }
    }
}

/// A rule's colour in the old badge, read and not used.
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

/// The ticked rules and their tones. None saved is the default: overdue,
/// due today and urgent.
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
    read_day(due.get(..10)?)
}

/// A plain day, as a due date or a view's date op holds it: `YYYY-MM-DD` and
/// nothing else, and a real one.
pub(crate) fn read_day(value: &str) -> Option<NaiveDate> {
    let shaped = value.len() == 10
        && value.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            _ => b.is_ascii_digit(),
        });
    shaped.then(|| value.parse().ok())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use serde_json::json;

    fn day(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    #[test]
    fn due_day_takes_a_plain_date_only_as_the_other_apps_read_it() {
        let zone = FixedOffset::east_opt(0).unwrap();
        assert_eq!(due_day("2026-01-05 noon", &zone), Some(day("2026-01-05")));
        for odd in ["2026-1-02 09:00", "+2026-1-05", "02026-1-05"] {
            assert_eq!(due_day(odd, &zone), None, "{odd}");
        }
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
    fn the_saved_rules_still_read() {
        assert_eq!(
            serde_json::to_value(Rules::default()).unwrap(),
            json!({"overdue": "red", "dueToday": "amber", "urgent": "amber"})
        );
        let read: Rules =
            serde_json::from_value(json!({"needsYou": "grey", "open": "red"})).unwrap();
        assert!(read.on(Rule::NeedsYou) && read.on(Rule::Open) && !read.on(Rule::Overdue));
    }
}
