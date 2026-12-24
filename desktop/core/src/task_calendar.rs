//! The Tasks page's month view: which days a month's grid shows, and which
//! tasks sit on each day (the day they're due).
use crate::task_view::Line;
pub use chrono::Datelike;
use chrono::{Days, Months, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// How the Tasks page lays its tasks out, saved with the app's settings.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskLayout {
    #[default]
    List,
    /// A column per status.
    Columns,
    /// A month, each task on the day it's due.
    Calendar,
}

impl TaskLayout {
    pub const ALL: [Self; 3] = [Self::List, Self::Columns, Self::Calendar];

    pub fn title(self) -> &'static str {
        match self {
            Self::List => "List",
            Self::Columns => "Columns",
            Self::Calendar => "Calendar",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            Self::List => "list.bullet",
            Self::Columns => "square.grid.2x2",
            Self::Calendar => "calendar",
        }
    }
}

/// The first of the month `day` is in.
pub fn month_of(day: NaiveDate) -> NaiveDate {
    day.with_day(1).unwrap_or(day)
}

/// The first of the month `by` months on from `month` (back when negative).
pub fn shift_month(month: NaiveDate, by: i32) -> NaiveDate {
    let month = month_of(month);
    let step = Months::new(by.unsigned_abs());
    if by < 0 {
        month.checked_sub_months(step)
    } else {
        month.checked_add_months(step)
    }
    .unwrap_or(month)
}

/// The weeks a month's grid shows, Monday first: from the Monday on or
/// before the 1st to the Sunday on or after the last day, so four to six
/// rows with the neighbouring months' days filling the ends.
pub fn weeks(month: NaiveDate) -> Vec<[NaiveDate; 7]> {
    let first = month_of(month);
    let last = shift_month(first, 1).pred_opt().unwrap_or(first);
    let back = u64::from(first.weekday().num_days_from_monday());
    let mut day = first.checked_sub_days(Days::new(back)).unwrap_or(first);
    let mut out = Vec::new();
    while day <= last {
        let mut week = [day; 7];
        for (i, slot) in week.iter_mut().enumerate() {
            *slot = day + Days::new(i as u64);
        }
        out.push(week);
        day = day + Days::new(7);
    }
    out
}

/// The lines by the day they're due, where `zone` is (each day's in the
/// order they came), and the ones with no due date that can be read.
pub fn by_day<'a, Tz: TimeZone>(
    lines: &[Line<'a>],
    zone: &Tz,
) -> (BTreeMap<NaiveDate, Vec<Line<'a>>>, Vec<Line<'a>>) {
    let mut days: BTreeMap<NaiveDate, Vec<Line<'a>>> = BTreeMap::new();
    let mut undated = Vec::new();
    for line in lines {
        match line
            .task
            .due
            .as_deref()
            .and_then(|due| crate::task_badge::due_day(due, zone))
        {
            Some(day) => days.entry(day).or_default().push(*line),
            None => undated.push(*line),
        }
    }
    (days, undated)
}

/// `by_day` where the Mac is.
pub fn by_local_day<'a>(lines: &[Line<'a>]) -> (BTreeMap<NaiveDate, Vec<Line<'a>>>, Vec<Line<'a>>) {
    by_day(lines, &chrono::Local)
}

/// The local day a task's due, if it has one that reads as a date.
pub fn local_due(due: Option<&str>) -> Option<NaiveDate> {
    due.and_then(|d| crate::task_badge::due_day(d, &chrono::Local))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_tasks::ProjectTask;
    use chrono::FixedOffset;
    use serde_json::json;

    fn day(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    fn task(n: u32, due: Option<&str>) -> ProjectTask {
        serde_json::from_value(json!({
            "id": format!("t{n}"), "number": n, "projectId": "p", "type": "task",
            "title": format!("T{n}"), "state": "todo", "threadIds": [], "order": n,
            "by": "you", "rev": 1, "due": due,
        }))
        .expect("a task")
    }

    #[test]
    fn december_2026_runs_monday_30_november_to_sunday_3_january() {
        let w = weeks(day("2026-12-18"));
        assert_eq!(w.len(), 5);
        assert_eq!(w[0][0], day("2026-11-30"));
        assert_eq!(w[0][1], day("2026-12-01"));
        assert_eq!(w[4][6], day("2027-01-03"));
    }

    #[test]
    fn a_month_starting_on_monday_needs_no_days_before_it() {
        // February 2027 starts on a Monday and has exactly four weeks.
        let w = weeks(day("2027-02-10"));
        assert_eq!(w.len(), 4);
        assert_eq!(w[0][0], day("2027-02-01"));
        assert_eq!(w[3][6], day("2027-02-28"));
    }

    #[test]
    fn a_month_ending_on_monday_takes_six_rows() {
        // August 2027: Sunday the 1st, Tuesday the 31st.
        let w = weeks(day("2027-08-01"));
        assert_eq!(w.len(), 6);
        assert_eq!(w[0][6], day("2027-08-01"));
        assert_eq!(w[5][1], day("2027-08-31"));
    }

    #[test]
    fn shifting_months_lands_on_the_first() {
        assert_eq!(shift_month(day("2026-12-31"), 1), day("2027-01-01"));
        assert_eq!(shift_month(day("2026-03-31"), -1), day("2026-02-01"));
        assert_eq!(shift_month(day("2026-01-15"), -13), day("2024-12-01"));
        assert_eq!(shift_month(day("2026-05-09"), 0), day("2026-05-01"));
    }

    #[test]
    fn tasks_sit_on_their_local_due_day_and_undated_ones_stay_apart() {
        let tasks = [
            task(1, Some("2026-12-21")),
            task(2, None),
            // 16:00 UTC on the 20th is the 21st in Perth.
            task(3, Some("2026-12-20T16:00:00Z")),
            task(4, Some("not a date")),
        ];
        let lines: Vec<Line> = tasks
            .iter()
            .map(|t| Line {
                task: t,
                standing: t.standing(|_| None),
                subtasks: None,
            })
            .collect();
        let perth = FixedOffset::east_opt(8 * 3600).unwrap();
        let (days, undated) = by_day(&lines, &perth);
        let on_21: Vec<u32> = days[&day("2026-12-21")]
            .iter()
            .map(|l| l.task.number)
            .collect();
        assert_eq!(on_21, [1, 3]);
        assert_eq!(days.len(), 1);
        let rest: Vec<u32> = undated.iter().map(|l| l.task.number).collect();
        assert_eq!(rest, [2, 4]);
    }

    #[test]
    fn layout_saves_as_camel_case_and_defaults_to_the_list() {
        assert_eq!(
            serde_json::to_string(&TaskLayout::Calendar).unwrap(),
            "\"calendar\""
        );
        assert_eq!(TaskLayout::default(), TaskLayout::List);
    }
}
