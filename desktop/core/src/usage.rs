// The Usage panel's numbers and words, and the honey pot's level, with no UI
// in sight: a port of the Swift app's UsageStats.swift (UsageStatsMath,
// LimitPace, RollingWeek), UsageGroups, HoneyLevel, the parts of
// AccountUsageText the panel reads, LoginColours' palette, and what
// UsagePanel.swift works out for each tile, chart, card, login and meter.
// desktop/gpui/src/usage.rs draws what's here and the automation's dump reads
// the same, so the two can't say different things.
//
// Times are milliseconds since the epoch. Days and hours are the app's own
// time zone's (the Swift app's `Calendar.current`), handed in as `zone` so the
// tests can pin one.
use crate::inbox::parse_ms;
use crate::logins::{provider_title, Account, Pool};
use crate::new_thread::{clock, day_name, login_name, percent, pool_providers, reset_day_words};
use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveTime, TimeZone, Timelike, Weekday};
use serde_json::Value;
use std::collections::HashMap;

const HOUR: i64 = 3_600_000;
const DAY: i64 = 86_400_000;
const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// A reading older than this gets its time shown on the login's row. Matches
/// the runner's STALE_MS (runner/src/usage.ts): without Token Stats polling,
/// a reading never gets marked stale even when it's hours old.
pub const OLD_READING_MS: i64 = 15 * 60_000;

/// `AccountUsageText.chipWarning`: under this much room a window's words go
/// orange.
pub const CHIP_WARNING: f64 = 25.;

// ---- What the runner sends ----

/// `UsageWindow`: one limit, "5-hour 89% left, resets at 1 pm".
#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    /// "five_hour", "weekly", "weekly_model", "model_five_hour", "model_weekly", "daily", "monthly", "allowance"
    /// or "other"; kept as it came so a new kind still shows by its title.
    pub kind: String,
    pub title: String,
    /// 0 to 100, may be fractional.
    pub remaining: f64,
    pub resets_at: Option<i64>,
    /// "$132.79 left".
    pub detail: Option<String>,
}

impl Window {
    /// A window with no percentage can't be shown, so it's left out.
    fn decode(v: &Value) -> Option<Window> {
        let remaining = v["remainingPercent"].as_f64()?.clamp(0., 100.);
        let kind = v["kind"].as_str().unwrap_or("other").to_owned();
        let title = v["title"]
            .as_str()
            .map_or_else(|| kind.clone(), str::to_owned);
        Some(Window {
            kind,
            title,
            remaining,
            resets_at: v["resetsAt"].as_str().and_then(parse_ms),
            detail: v["detail"].as_str().map(str::to_owned),
        })
    }

    /// The weekly windows get a chart of the week; the 5-hour one a bar.
    pub fn is_week(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "weekly" | "weekly_model" | "model_weekly"
        )
    }
}

/// `AccountUsage`: how much room a login has, from Token Stats' file or the
/// runner's own readings.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Usage {
    pub windows: Vec<Window>,
    /// When the newest reading in it was taken.
    pub read_at: Option<i64>,
    /// "tokenStats", "live", or "shared".
    pub source: String,
    /// Token Stats has gone quiet and there's no live reading since.
    pub stale: bool,
    /// The provider says this login is at its limit.
    pub blocked: bool,
    /// Token Stats' own note ("64,390 credits · 2 limit resets available").
    pub notice: Option<String>,
}

impl Usage {
    /// Leniently, as the Swift decoder: a field it can't read takes its
    /// default, and a block that isn't an object is no usage at all.
    pub fn decode(v: &Value) -> Option<Usage> {
        v.as_object()?;
        Some(Usage {
            windows: v["windows"]
                .as_array()
                .map(|list| list.iter().filter_map(Window::decode).collect())
                .unwrap_or_default(),
            read_at: v["readAt"].as_str().and_then(parse_ms),
            source: v["source"].as_str().unwrap_or("tokenStats").to_owned(),
            stale: v["stale"].as_bool().unwrap_or(false),
            blocked: v["blocked"].as_bool().unwrap_or(false),
            notice: v["notice"].as_str().map(str::to_owned),
        })
    }
}

/// A login's usage, if the runner sent any it can read. None once its plan
/// has ended: its last numbers and resets would only mislead (claude-main,
/// 16 Nov: "Used up, back Wed 5 am" on a plan that had lapsed).
pub fn usage(account: &Account) -> Option<Usage> {
    if account.plan_ended {
        return None;
    }
    account.usage.as_ref().and_then(Usage::decode)
}

/// One hour of a login's tokens (`TokenHour`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Hour {
    pub start: i64,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

impl Hour {
    /// Held at the most an i64 can say: every row can be in range and a
    /// quarter of a million of them not (the Swift app's cross-lab review,
    /// 7 Nov).
    pub fn total(&self) -> i64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
    }

    fn plus(self, other: &Hour) -> Hour {
        Hour {
            start: self.start,
            input: self.input.saturating_add(other.input),
            output: self.output.saturating_add(other.output),
            cache_read: self.cache_read.saturating_add(other.cache_read),
            cache_write: self.cache_write.saturating_add(other.cache_write),
        }
    }
}

/// One reading of a window (`LimitSample`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sample {
    pub at: i64,
    pub remaining: f64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AccountTokens {
    pub account_id: String,
    /// Oldest first.
    pub hours: Vec<Hour>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelTokens {
    pub account_id: String,
    pub model: String,
    /// Oldest first.
    pub hours: Vec<Hour>,
}

/// All recorded token counts for one account/model, including hours no longer
/// retained for the chart.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ModelLifetime {
    pub account_id: String,
    pub model: String,
    pub counts: Hour,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Lifetime {
    pub since: Option<i64>,
    pub models: Vec<ModelLifetime>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct LimitHistory {
    pub account_id: String,
    pub kind: String,
    /// A model's own week's title ("Weekly Fable"); None for the main two.
    pub title: Option<String>,
    /// Oldest first.
    pub samples: Vec<Sample>,
}

/// One hour of API spend for one upstream provider and model.
#[derive(Clone, Debug, PartialEq)]
pub struct SpendHour {
    pub start: i64,
    pub provider: String,
    pub model: String,
    pub cost_usd: f64,
    pub tokens: i64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AccountSpend {
    pub account_id: String,
    /// Oldest first.
    pub hours: Vec<SpendHour>,
}

/// `UsageStats` (docs/protocol/settings.md, "Usage history"): what the runner has
/// kept about each login's spending, for the panel's numbers and charts.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stats {
    /// False until the runner's first read of the transcripts is done.
    pub ready: bool,
    pub tokens: Vec<AccountTokens>,
    /// Optional per-model hourly token breakdown (empty on older runners).
    pub models: Vec<ModelTokens>,
    pub lifetime: Lifetime,
    pub limits: Vec<LimitHistory>,
    /// Optional hourly API spend (e.g. OpenCode's Google and Console spend).
    pub spend: Vec<AccountSpend>,
}

impl Stats {
    /// `usage.stats`'s answer. A short or odd row is left out rather than
    /// failing the lot, and an entry without its login is skipped.
    pub fn decode(v: &Value) -> Stats {
        let tokens = v["tokens"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|t| {
                let account_id = t["accountId"].as_str()?.to_owned();
                let mut hours: Vec<Hour> = t["hours"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(hour_row)
                    .collect();
                hours.sort_by_key(|h| h.start);
                Some(AccountTokens { account_id, hours })
            })
            .collect();
        let models = v["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let account_id = m["accountId"].as_str()?.to_owned();
                let model = m["model"].as_str()?.trim().to_owned();
                if model.is_empty() {
                    return None;
                }
                let mut hours: Vec<Hour> = m["hours"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(hour_row)
                    .collect();
                hours.sort_by_key(|h| h.start);
                Some(ModelTokens {
                    account_id,
                    model,
                    hours,
                })
            })
            .collect();
        let lifetime = Lifetime {
            since: v["lifetime"]["since"].as_i64(),
            models: v["lifetime"]["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|row| {
                    let account_id = row["accountId"].as_str()?.to_owned();
                    let model = row["model"].as_str()?.to_owned();
                    let parts = row["counts"].as_array()?;
                    if model.is_empty() || parts.len() != 4 {
                        return None;
                    }
                    Some(ModelLifetime {
                        account_id,
                        model,
                        counts: Hour {
                            input: parts[0].as_i64()?,
                            output: parts[1].as_i64()?,
                            cache_read: parts[2].as_i64()?,
                            cache_write: parts[3].as_i64()?,
                            ..Default::default()
                        },
                    })
                })
                .collect(),
        };
        let limits = v["limits"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|l| {
                let account_id = l["accountId"].as_str()?.to_owned();
                let kind = l["kind"].as_str()?.to_owned();
                let mut samples: Vec<Sample> = l["samples"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|row| {
                        let row = row.as_array()?;
                        let (at, left) = (row.first()?.as_f64()?, row.get(1)?.as_f64()?);
                        (at.is_finite() && left.is_finite()).then(|| Sample {
                            at: at as i64,
                            remaining: left.clamp(0., 100.),
                        })
                    })
                    .collect();
                samples.sort_by_key(|s| s.at);
                Some(LimitHistory {
                    account_id,
                    kind,
                    title: l["title"].as_str().map(str::to_owned),
                    samples,
                })
            })
            .collect();
        let spend = v["spend"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|s| {
                let account_id = s["accountId"].as_str()?.to_owned();
                let mut hours: Vec<SpendHour> = s["hours"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(spend_row)
                    .collect();
                hours.sort_by_key(|h| h.start);
                Some(AccountSpend { account_id, hours })
            })
            .collect();
        Stats {
            ready: v["ready"].as_bool().unwrap_or(true),
            tokens,
            models,
            lifetime,
            limits,
            spend,
        }
    }

    pub fn hours(&self, account: &str) -> &[Hour] {
        self.tokens
            .iter()
            .find(|t| t.account_id == account)
            .map_or(&[], |t| &t.hours)
    }

    pub fn spend_hours(&self, account: &str) -> &[SpendHour] {
        self.spend
            .iter()
            .find(|s| s.account_id == account)
            .map_or(&[], |s| &s.hours)
    }

    /// A window's readings. A model's own week ("Weekly Fable") is told
    /// apart from the others by its title.
    pub fn samples(&self, account: &str, kind: &str, title: Option<&str>) -> &[Sample] {
        let per_model = matches!(kind, "weekly_model" | "model_five_hour" | "model_weekly");
        self.limits
            .iter()
            .find(|l| {
                l.account_id == account
                    && l.kind == kind
                    && (!per_model || l.title.as_deref() == title)
            })
            .map_or(&[], |l| &l.samples)
    }
}

/// `[startMs, input, output, cacheRead, cacheWrite]`. A count past ten
/// trillion an hour is no real reading, and the sums over a month of them
/// stay well inside an i64.
fn hour_row(row: &Value) -> Option<Hour> {
    let row = row.as_array()?;
    if row.len() < 5 {
        return None;
    }
    let start = row[0].as_f64()?;
    if !start.is_finite() || start.abs() > 8.64e15 {
        return None;
    }
    let count = |i: usize| -> Option<i64> {
        let x = row[i].as_f64()?;
        (x.is_finite() && (0. ..=1e13).contains(&x) && x.trunc() == x).then_some(x as i64)
    };
    Some(Hour {
        start: start as i64,
        input: count(1)?,
        output: count(2)?,
        cache_read: count(3)?,
        cache_write: count(4)?,
    })
}

/// `[startMs, provider, model, costUsd, totalTokens]`.
fn spend_row(row: &Value) -> Option<SpendHour> {
    let row = row.as_array()?;
    if row.len() < 5 {
        return None;
    }
    let start = row[0].as_f64()?;
    if !start.is_finite() || start.abs() > 8.64e15 {
        return None;
    }
    let provider = row[1].as_str()?.to_owned();
    let model = row[2].as_str()?.to_owned();
    let cost_usd = row[3].as_f64()?;
    if !cost_usd.is_finite() || !(0. ..=1e9).contains(&cost_usd) {
        return None;
    }
    let tokens = row[4].as_f64()?;
    if !tokens.is_finite() || !(0. ..=1e13).contains(&tokens) {
        return None;
    }
    Some(SpendHour {
        start: start as i64,
        provider,
        model,
        cost_usd,
        tokens: tokens.round() as i64,
    })
}

// ---- Days and hours in the app's time zone ----

fn local<Tz: TimeZone>(ms: i64, zone: &Tz) -> Option<DateTime<Tz>> {
    zone.timestamp_millis_opt(ms).single()
}

/// A date's first moment: midnight, unless a clock change skips it, when the
/// day starts once the clocks have moved on (`Calendar.startOfDay`).
fn first_moment<Tz: TimeZone>(date: NaiveDate, zone: &Tz) -> Option<i64> {
    let midnight = date.and_time(NaiveTime::MIN);
    (0..=12)
        .find_map(|step| {
            zone.from_local_datetime(&(midnight + Duration::minutes(15 * step)))
                .earliest()
        })
        .map(|d| d.timestamp_millis())
}

/// `Calendar.startOfDay(for:)`.
pub fn start_of_day<Tz: TimeZone>(ms: i64, zone: &Tz) -> i64 {
    local(ms, zone)
        .and_then(|d| first_moment(d.date_naive(), zone))
        .unwrap_or(ms)
}

/// The start of the day `days` days after the one `ms` is in (negative for
/// before): `Calendar.date(byAdding: .day, ...)` on a day's start, which keeps
/// to midnight across a clock change, where adding 24 hours wouldn't.
pub fn day_start_after<Tz: TimeZone>(ms: i64, days: i64, zone: &Tz) -> i64 {
    local(ms, zone)
        .and_then(|d| d.date_naive().checked_add_signed(Duration::days(days)))
        .and_then(|date| first_moment(date, zone))
        .unwrap_or(start_of_day(ms, zone) + days * DAY)
}

/// The start of the hour `ms` is in, on the local clock
/// (`Calendar.dateInterval(of: .hour, for:)`), which a zone half an hour off
/// UTC puts on the half hour.
pub fn hour_start<Tz: TimeZone>(ms: i64, zone: &Tz) -> i64 {
    match local(ms, zone) {
        Some(d) => {
            ms - (i64::from(d.minute()) * 60_000
                + i64::from(d.second()) * 1000
                + i64::from(d.timestamp_subsec_millis()))
        }
        None => ms - ms.rem_euclid(HOUR),
    }
}

fn same_day<Tz: TimeZone>(a: i64, b: i64, zone: &Tz) -> bool {
    match (local(a, zone), local(b, zone)) {
        (Some(a), Some(b)) => a.date_naive() == b.date_naive(),
        _ => false,
    }
}

pub use crate::new_thread::reset_words;

/// `AccountUsageText.clock`: "3:40 pm", "1 pm" on the hour.
pub fn clock_words<Tz: TimeZone>(at: i64, zone: &Tz) -> String {
    local(at, zone).map(|d| clock(&d)).unwrap_or_default()
}

/// `AccountUsageText.when`: "6:02 am" today, "Mon 6:02 am" within a week,
/// else "12 Nov 6:02 am".
pub fn when<Tz: TimeZone>(at: i64, now: i64, zone: &Tz) -> String {
    match (local(at, zone), local(now, zone)) {
        (Some(d), Some(n)) if d.date_naive() == n.date_naive() => clock(&d),
        (Some(d), Some(n)) if (n.date_naive() - d.date_naive()).num_days().abs() < 7 => {
            format!("{} {}", day_name(&d, &n), clock(&d))
        }
        (Some(d), _) => format!("{} {} {}", d.day(), MONTHS[d.month0() as usize], clock(&d)),
        _ => String::new(),
    }
}

fn weekday<Tz: TimeZone>(at: i64, zone: &Tz) -> &'static str {
    local(at, zone).map_or("", |d| {
        WEEKDAYS[d.weekday().num_days_from_sunday() as usize]
    })
}

// ---- Sums (UsageStatsMath) ----

/// Tokens the logins spent in [from, to), by whole hours: an hour counts if
/// it starts in the range.
pub fn total(stats: &Stats, accounts: &[impl AsRef<str>], from: i64, to: i64) -> Hour {
    let mut sum = Hour {
        start: from,
        ..Default::default()
    };
    for id in accounts {
        for hour in stats.hours(id.as_ref()) {
            if hour.start >= from && hour.start < to {
                sum = sum.plus(hour);
            }
        }
    }
    sum
}

/// Today so far.
pub fn today<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[impl AsRef<str>],
    now: i64,
    zone: &Tz,
) -> Hour {
    total(stats, accounts, start_of_day(now, zone), now + 1000)
}

/// The last 60 minutes, as near as hourly buckets allow: this hour so far,
/// plus the part of the last hour that's still inside the 60.
pub fn last_hour<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[impl AsRef<str>],
    now: i64,
    zone: &Tz,
) -> i64 {
    let this_hour = hour_start(now, zone);
    let elapsed = (now - this_hour) as f64 / HOUR as f64;
    let current = total(stats, accounts, this_hour, this_hour + HOUR).total();
    let before = total(stats, accounts, this_hour - HOUR, this_hour).total();
    current.saturating_add((before as f64 * (1. - elapsed)).round() as i64)
}

/// What a usual day had spent by this time of day: the average of the
/// previous `days` days from midnight to the same clock time. None when the
/// stats don't go back that far.
pub fn usual_by_now<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[impl AsRef<str>],
    now: i64,
    days: i64,
    zone: &Tz,
) -> Option<i64> {
    let earliest = accounts
        .iter()
        .filter_map(|id| stats.hours(id.as_ref()).first().map(|h| h.start))
        .min()?;
    let today = start_of_day(now, zone);
    if earliest >= day_start_after(today, -(days - 1), zone) {
        return None;
    }
    let since_midnight = now - today;
    let mut sum: i64 = 0;
    for back in 1..=days {
        let day = day_start_after(today, -back, zone);
        sum = sum.saturating_add(total(stats, accounts, day, day + since_midnight + 1000).total());
    }
    Some(sum / days)
}

/// One bar of a chart: a login's tokens in an hour or a day.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bar {
    pub start: i64,
    pub account_id: String,
    pub tokens: i64,
}

/// Today's hours from midnight to now, one bar per login per hour, zeros
/// left out.
pub fn today_by_hour<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[impl AsRef<str>],
    now: i64,
    zone: &Tz,
) -> Vec<Bar> {
    let start = start_of_day(now, zone);
    let mut bars = Vec::new();
    for id in accounts {
        for hour in stats.hours(id.as_ref()) {
            if hour.start >= start && hour.start <= now && hour.total() > 0 {
                bars.push(Bar {
                    start: hour_start(hour.start, zone),
                    account_id: id.as_ref().to_owned(),
                    tokens: hour.total(),
                });
            }
        }
    }
    merge(bars)
}

/// The last `days` days, today included, one bar per login per day.
pub fn by_day<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[impl AsRef<str>],
    days: i64,
    now: i64,
    zone: &Tz,
) -> Vec<Bar> {
    let first = day_start_after(now, -(days - 1), zone);
    let mut bars = Vec::new();
    for id in accounts {
        for hour in stats.hours(id.as_ref()) {
            if hour.start >= first && hour.total() > 0 {
                bars.push(Bar {
                    start: start_of_day(hour.start, zone),
                    account_id: id.as_ref().to_owned(),
                    tokens: hour.total(),
                });
            }
        }
    }
    merge(bars)
}

/// One bar per login per slot, for the 30 and 90 days' charts: `slots` are
/// (start, length), in order and not overlapping.
pub fn by_slot(stats: &Stats, accounts: &[impl AsRef<str>], slots: &[(i64, i64)]) -> Vec<Bar> {
    let mut bars = Vec::new();
    for id in accounts {
        for hour in stats.hours(id.as_ref()) {
            let Some((start, _)) = slots
                .iter()
                .find(|(s, len)| hour.start >= *s && hour.start < s + len)
            else {
                continue;
            };
            if hour.total() > 0 {
                bars.push(Bar {
                    start: *start,
                    account_id: id.as_ref().to_owned(),
                    tokens: hour.total(),
                });
            }
        }
    }
    merge(bars)
}

/// One bar per login per slot, in time order and then by login id, which is
/// the order the Swift chart stacks them in (the first at the bottom).
fn merge(bars: Vec<Bar>) -> Vec<Bar> {
    let mut out: Vec<Bar> = Vec::new();
    let mut at: HashMap<(i64, String), usize> = HashMap::new();
    for bar in bars {
        match at.get(&(bar.start, bar.account_id.clone())) {
            Some(&i) => out[i].tokens = out[i].tokens.saturating_add(bar.tokens),
            None => {
                at.insert((bar.start, bar.account_id.clone()), out.len());
                out.push(bar);
            }
        }
    }
    out.sort_by(|a, b| (a.start, &a.account_id).cmp(&(b.start, &b.account_id)));
    out
}

// ---- Words ----

/// "4.2M", "380k", "12.4k", "912".
pub fn tokens(n: i64) -> String {
    let value = n as f64;
    let short = |v: f64, suffix: &str| {
        let text = if v < 10. {
            format!("{v:.1}")
        } else {
            format!("{}", v.round() as i64)
        };
        format!("{}{suffix}", text.strip_suffix(".0").unwrap_or(&text))
    };
    if value >= 1e9 {
        short(value / 1e9, "B")
    } else if value >= 1e6 {
        short(value / 1e6, "M")
    } else if value >= 1e3 {
        short(value / 1e3, "k")
    } else {
        n.to_string()
    }
}

/// The tooltip's breakdown: "4.2M tokens: 3.9M cache reads, 210k cache
/// writes, 40k input, 52k output".
pub fn breakdown(sum: &Hour) -> String {
    let parts: Vec<String> = [
        (sum.cache_read, "cache reads"),
        (sum.cache_write, "cache writes"),
        (sum.input, "input"),
        (sum.output, "output"),
    ]
    .into_iter()
    .filter(|(n, _)| *n > 0)
    .map(|(n, name)| format!("{} {name}", tokens(n)))
    .collect();
    let head = format!("{} tokens", tokens(sum.total()));
    if parts.is_empty() {
        head
    } else {
        format!("{head}: {}", parts.join(", "))
    }
}

// ---- Pace (LimitPace) ----

/// How fast a window is going down, and whether it lasts until it resets.
/// Worked out from the window alone (what's gone since it started, over the
/// time since), or from the readings over the last day when there are
/// enough of them, as the week's average hides a busy day.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pace {
    /// Percentage points a day (weekly) or an hour (5-hour) at this rate.
    pub rate: f64,
    /// When it runs out at this rate, if that's before the reset.
    pub runs_out_at: Option<i64>,
    /// What's left when it resets, if it lasts.
    pub left_at_reset: Option<f64>,
    /// Set when the week was worked out with quiet weekends
    /// (`quiet_weekends`): a weekend day's share of a weekday's use. `rate`
    /// is then a weekday's.
    pub weekends: Option<f64>,
}

impl Pace {
    pub fn of(window: &Window, samples: &[Sample], now: i64) -> Option<Pace> {
        Self::with_weekends(window, samples, now, None, &chrono::Utc)
    }

    /// `of`, for a login that keeps its weekends quiet (`weekends`, from
    /// `quiet_weekends`): a week is measured and run on with a weekend hour
    /// counting for that share of a weekday's, so a Monday-to-Friday pace
    /// isn't spread over Saturday and Sunday and a quiet weekend doesn't make
    /// a weekday look slow. Without it, or when nothing measured has enough
    /// weekday in it, every hour counts alike.
    pub fn with_weekends<Tz: TimeZone>(
        window: &Window,
        samples: &[Sample],
        now: i64,
        weekends: Option<f64>,
        zone: &Tz,
    ) -> Option<Pace> {
        let reset = window.resets_at.filter(|r| *r > now)?;
        let span = match window.kind.as_str() {
            "five_hour" | "model_five_hour" => 5 * HOUR,
            // A model's own week ("Weekly Fable") goes like the main one.
            "weekly" | "weekly_model" | "model_weekly" => 7 * DAY,
            _ => return None,
        };
        let week = span > DAY;
        let start = reset - span;
        let left = window.remaining;
        let elapsed = (now - start) as f64 / HOUR as f64;
        // What a pace can be measured over, best first, as (from, to, points
        // gone between). The readings of the last day, within this window:
        // the oldest one to now, with at least half a day of them.
        let since = start.max(now - DAY);
        let last_day = samples
            .iter()
            .filter(|_| week)
            .find(|s| s.at >= since && s.at < now)
            .filter(|oldest| now - oldest.at >= 12 * HOUR)
            .map(|oldest| (oldest.at, now, (oldest.remaining - left).max(0.)));
        // Prefer live readings for 5-hour windows once they show movement
        // across at least 15 minutes inside the current window.
        let live_five_hour = samples
            .iter()
            .find(|s| !week && s.at >= start && s.at < now)
            .filter(|oldest| now - oldest.at >= 15 * 60_000 && oldest.remaining > left + 0.1)
            .map(|oldest| (oldest.at, now, oldest.remaining - left));
        // The window so far, once it's far enough in to say anything: under
        // half a day into the week, a busy first hour run on around the clock
        // says it runs out in two days.
        let so_far = (elapsed >= if week { 12. } else { 0.25 }).then_some((
            start,
            now,
            (100. - left).max(0.),
        ));
        // Early in the week, use the last stretch of the previous week long
        // enough to measure a pace (so an early refill doesn't erase it).
        let week_before = week
            .then(|| previous_week_measure(samples, start))
            .flatten();
        let measures = [live_five_hour, last_day, so_far, week_before];
        // Points gone an hour by the first measure that will do, its hours
        // counted by `share`. With quiet weekends one needs a few weekday
        // hours in it: the last day alone may have been Sunday, or the week
        // begun on Saturday.
        let measure = |share: Option<f64>| {
            measures.iter().flatten().find_map(|&(from, to, gone)| {
                let hours = counted_hours(from, to, share, zone);
                (share.is_none() || hours >= MIN_WEEKDAY_HOURS).then_some((gone / hours, share))
            })
        };
        let (per_hour, share) = measure(weekends.filter(|_| week)).or_else(|| measure(None))?;
        let mut pace = Pace {
            rate: per_hour * if week { 24. } else { 1. },
            runs_out_at: None,
            left_at_reset: None,
            weekends: share,
        };
        let ahead = per_hour * counted_hours(now, reset, share, zone);
        if per_hour > 0. && ahead > left {
            pace.runs_out_at = Some(match share {
                None => now + (left / per_hour * HOUR as f64) as i64,
                Some(share) => runs_out(now, reset, left, per_hour, share, zone),
            });
        } else {
            pace.left_at_reset = Some((left - ahead).max(0.));
        }
        Some(pace)
    }

    /// "9% a day", "12% an hour".
    pub fn rate_text(&self, kind: &str) -> String {
        let value = if self.rate < 1. {
            format!("{:.1}", self.rate)
        } else {
            format!("{}", self.rate.round() as i64)
        };
        format!(
            "{value}{}",
            if matches!(kind, "five_hour" | "model_five_hour") {
                "% an hour"
            } else {
                "% a day"
            }
        )
    }
}

fn previous_week_measure(samples: &[Sample], current_start: i64) -> Option<(i64, i64, f64)> {
    let previous_start = current_start - WEEK;
    let mut prev: Vec<&Sample> = samples
        .iter()
        .filter(|s| s.at >= previous_start && s.at < current_start)
        .collect();
    prev.sort_by_key(|s| s.at);
    let mut from = previous_start;
    let mut initial = 100.;
    let mut previous = initial;
    let mut measured = None;
    for sample in prev {
        if sample.remaining - previous >= RESET_RISE {
            // A refill starts a new stretch; keep the earlier measurement
            // until the new stretch has enough history.
            from = sample.at;
            initial = sample.remaining;
        } else if sample.at - from >= 12 * HOUR {
            measured = Some((from, sample.at, (initial - sample.remaining).max(0.)));
        }
        previous = sample.remaining;
    }
    measured
}

// ---- Quiet weekends ----

/// A weekend day using under this share of a weekday's tokens is quiet.
pub const QUIET_WEEKEND: f64 = 0.25;
/// Whole days of token history needed before the weekends are judged.
const MIN_WEEKEND_DAYS: usize = 3;
/// The whole days `quiet_weekends` looks back over: the two weeks the panel
/// always has.
const WEEKEND_DAYS_BACK: i64 = 13;
const MIN_WEEKDAYS: usize = 5;
/// Weekdays that spent anything: a login used on a day or two in two weeks
/// says nothing about its weekends.
const MIN_WORKED_DAYS: usize = 3;
/// A pace measured over fewer weekday hours than this (a stretch that was
/// mostly weekend) says too little with quiet weekends.
const MIN_WEEKDAY_HOURS: f64 = 6.;

fn is_weekend<Tz: TimeZone>(at: i64, zone: &Tz) -> bool {
    local(at, zone).is_some_and(|d| matches!(d.weekday(), Weekday::Sat | Weekday::Sun))
}

/// From `from` to `to`, cut at each local midnight: each piece's start and
/// end.
fn day_pieces<Tz: TimeZone>(from: i64, to: i64, zone: &Tz) -> Vec<(i64, i64)> {
    let mut pieces = Vec::new();
    let mut at = from;
    while at < to {
        let next = day_start_after(at, 1, zone);
        // Never stuck, should a zone's odd clock not give a later day.
        let end = if next > at {
            next.min(to)
        } else {
            (at + DAY).min(to)
        };
        pieces.push((at, end));
        at = end;
    }
    pieces
}

/// What an hour of the day starting at `at` counts for: a weekend's `share`
/// of a weekday's.
fn weight<Tz: TimeZone>(at: i64, share: f64, zone: &Tz) -> f64 {
    if is_weekend(at, zone) {
        share
    } else {
        1.
    }
}

/// Hours from `from` to `to`, a weekend hour counting for `share` of one
/// when there is one.
fn counted_hours<Tz: TimeZone>(from: i64, to: i64, share: Option<f64>, zone: &Tz) -> f64 {
    let hours = |ms: i64| ms as f64 / HOUR as f64;
    match share {
        None => hours(to - from),
        Some(share) => day_pieces(from, to, zone)
            .into_iter()
            .map(|(a, b)| weight(a, share, zone) * hours(b - a))
            .sum(),
    }
}

/// When `left` points are gone from `from`, at `per_hour` a weekday hour and
/// `share` of that a weekend one; `until` at the latest.
fn runs_out<Tz: TimeZone>(
    from: i64,
    until: i64,
    left: f64,
    per_hour: f64,
    share: f64,
    zone: &Tz,
) -> i64 {
    let mut need = left;
    for (a, b) in day_pieces(from, until, zone) {
        let rate = per_hour * weight(a, share, zone);
        let gone = rate * (b - a) as f64 / HOUR as f64;
        if rate > 0. && gone >= need {
            return a + (need / rate * HOUR as f64) as i64;
        }
        need -= gone;
    }
    until
}

/// A weekend day's share of a weekday's tokens, when a login's token history
/// (`Stats::hours`) is long enough to tell and its weekends are clearly quiet;
/// None otherwise, and its pace goes on as if every day were alike. Only
/// whole days count: from the day after its first hour with tokens (the
/// history may begin part way through it) to yesterday, and no more than the
/// last `WEEKEND_DAYS_BACK` of them, so the verdict doesn't change when the
/// chart's 30 or 90 days bring in a longer history.
pub fn quiet_weekends<Tz: TimeZone>(hours: &[Hour], now: i64, zone: &Tz) -> Option<f64> {
    let first = hours
        .iter()
        .filter(|h| h.total() > 0)
        .map(|h| h.start)
        .min()?;
    let (mut weekdays, mut weekend_days, mut worked_days) = (0, 0, 0);
    let (mut weekday_tokens, mut weekend_tokens) = (0., 0.);
    let today = start_of_day(now, zone);
    for (a, b) in day_pieces(
        day_start_after(first, 1, zone).max(day_start_after(today, -WEEKEND_DAYS_BACK, zone)),
        today,
        zone,
    ) {
        let tokens: f64 = hours
            .iter()
            .filter(|h| h.start >= a && h.start < b)
            .map(|h| h.total() as f64)
            .sum();
        if is_weekend(a, zone) {
            weekend_days += 1;
            weekend_tokens += tokens;
        } else {
            weekdays += 1;
            weekday_tokens += tokens;
            if tokens > 0. {
                worked_days += 1;
            }
        }
    }
    if weekend_days < MIN_WEEKEND_DAYS || weekdays < MIN_WEEKDAYS || worked_days < MIN_WORKED_DAYS {
        return None;
    }
    let share = (weekend_tokens / weekend_days as f64) / (weekday_tokens / weekdays as f64);
    (share < QUIET_WEEKEND).then_some(share)
}

/// How much of a weekly window left unused at the reset is worth pointing
/// at. Under this it's just about right.
pub const SPARE_WORTH_SAYING: f64 = 15.;

/// What a verdict's words are about, for their colour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    /// Used up now.
    Out,
    /// Runs out before it resets: spend it more slowly, or elsewhere.
    Short,
    /// A good part of it will go unused: lean on this one.
    Spare,
    /// Nothing to do.
    Fine,
}

/// What to do about a window, in one line under its meter (Mike, 5 Nov: the
/// graphs are good but he wants something to act on when he looks).
#[derive(Clone, Debug, PartialEq)]
pub struct Verdict {
    pub text: String,
    pub tone: Tone,
}

/// `LimitPace.verdict`: used up, runs out early, unused, on track, or when it
/// resets. Option B of Mike's 11 Dec 2026 review: crisp one-liners for
/// forecasts ("Runs out 5 days early", "About 99% unused, resets Wed", "On
/// track, lasts till Sat"); exact clocks stay on "Used up, back …" and on
/// hover.
pub fn verdict<Tz: TimeZone>(
    window: &Window,
    pace: Option<&Pace>,
    stale: bool,
    now: i64,
    zone: &Tz,
) -> Option<Verdict> {
    let reset = window.resets_at.map(|at| reset_words(at, now, zone));
    if window.remaining < 1. {
        if let Some(reset) = &reset {
            return Some(Verdict {
                text: format!("Used up, back {reset}"),
                tone: Tone::Out,
            });
        }
    }
    // Old numbers can't say how fast it's going now.
    if let (Some(pace), false) = (pace, stale) {
        if let Some(runs_out) = pace.runs_out_at {
            let text = match window.resets_at {
                Some(resets_at) => {
                    format!(
                        "Runs out {} early",
                        gap((resets_at - runs_out) as f64 / 1000.)
                    )
                }
                None => format!("Runs out {}", reset_day_words(runs_out, now, zone)),
            };
            return Some(Verdict {
                text,
                tone: Tone::Short,
            });
        }
        // Only the week: a 5-hour window nearly always has room left over,
        // so saying so would be on every row and mean nothing.
        if let (true, Some(left), Some(resets_at)) = (
            matches!(window.kind.as_str(), "weekly" | "model_weekly"),
            pace.left_at_reset,
            window.resets_at,
        ) {
            let day = reset_day_words(resets_at, now, zone);
            if left >= SPARE_WORTH_SAYING {
                return Some(Verdict {
                    text: format!("About {} unused, resets {day}", percent(left)),
                    tone: Tone::Spare,
                });
            }
            return Some(Verdict {
                text: format!("On track, lasts till {day}"),
                tone: Tone::Fine,
            });
        }
        // Active model 5-hour windows (e.g. Antigravity Gemini 5h) show what's
        // projected to remain at reset once burn starts.
        if let (true, Some(left), Some(reset)) = (
            window.kind == "model_five_hour" && window.remaining < 99.5,
            pace.left_at_reset,
            &reset,
        ) {
            let tone = if left >= 30. { Tone::Spare } else { Tone::Fine };
            return Some(Verdict {
                text: format!("Lasts to {reset}, about {} left at reset", percent(left)),
                tone,
            });
        }
    }
    reset.map(|reset| Verdict {
        text: format!("Resets {reset}"),
        tone: Tone::Fine,
    })
}

/// "2 days", "1 day", "5 hours", "1 hour", "40 min": roughly how long, as
/// nobody plans around "1 day 7 hours".
pub fn gap(seconds: f64) -> String {
    let hours = seconds / 3600.;
    if hours >= 36. {
        format!("{} days", (hours / 24.).round() as i64)
    } else if hours >= 24. {
        "1 day".to_owned()
    } else if hours >= 1.5 {
        format!("{} hours", hours.round() as i64)
    } else if hours >= 1. {
        "1 hour".to_owned()
    } else {
        format!("{} min", ((seconds / 60.).round() as i64).max(1))
    }
}

// ---- The weekly charts' line (RollingWeek) ----

/// The rolling week the weekly charts show.
pub const WEEK: i64 = 7 * DAY;
/// A reading this many points over the one before it is a reset. Smaller
/// rises are a reading being revised, and stay joined.
pub const RESET_RISE: f64 = 5.;

/// The readings from a week ago to now, ending on what's left now, cut into
/// runs at each reset, so a jump back to full isn't drawn as a slope across
/// the hours between two readings. `window_start` is when the current week
/// began (its reset less a week), if known: the line is full there by
/// definition, whatever the readings around it say. A week that hasn't
/// started since its reset still shows the week before (Mike, 11 Nov).
pub fn runs(
    samples: &[Sample],
    current: f64,
    window_start: Option<i64>,
    now: i64,
) -> Vec<Vec<Sample>> {
    let from = now - WEEK;
    let mut points: Vec<Sample> = samples
        .iter()
        .filter(|s| s.at >= from && s.at < now)
        .copied()
        .collect();
    points.sort_by_key(|s| s.at);
    let mut break_at = None;
    if let Some(start) = window_start.filter(|s| *s > from && *s < now) {
        let before = points.iter().filter(|s| s.at < start).copied();
        let after = points.iter().filter(|s| s.at > start).copied();
        points = before
            .chain(std::iter::once(Sample {
                at: start,
                remaining: 100.,
            }))
            .chain(after)
            .collect();
        break_at = Some(start);
    }
    points.push(Sample {
        at: now,
        remaining: current,
    });
    let mut out: Vec<Vec<Sample>> = Vec::new();
    for point in points {
        match out.last_mut() {
            Some(run)
                if Some(point.at) != break_at
                    && run
                        .last()
                        .is_some_and(|last| point.remaining - last.remaining < RESET_RISE) =>
            {
                run.push(point)
            }
            _ => out.push(vec![point]),
        }
    }
    out
}

/// Each midnight from `from` to `to`, for the charts' day lines.
pub fn midnights<Tz: TimeZone>(from: i64, to: i64, zone: &Tz) -> Vec<i64> {
    let mut day = start_of_day(from, zone);
    if day < from {
        day = day_start_after(day, 1, zone);
    }
    let mut out = Vec::new();
    while day <= to {
        out.push(day);
        let next = day_start_after(day, 1, zone);
        if next <= day {
            break;
        }
        day = next;
    }
    out
}

// ---- Windows in words (AccountUsageText) ----

/// The 5-hour and weekly windows, the two that decide whether there's room.
/// Codex Pro Lite and Claude Max (since the end of Oct 2026) have only the
/// weekly one. Antigravity has separate quotas for its model groups, all
/// shown as meters, with no account-wide room inferred from one group.
pub fn main_windows(usage: &Usage) -> Vec<&Window> {
    let main: Vec<&Window> = ["five_hour", "weekly"]
        .iter()
        .filter_map(|kind| usage.windows.iter().find(|w| w.kind == *kind))
        .collect();
    if !main.is_empty() {
        return main;
    }
    usage
        .windows
        .iter()
        .filter(|w| matches!(w.kind.as_str(), "model_five_hour" | "model_weekly"))
        .collect()
}

/// Everything else (a model's own weekly limit, an allowance, Codex's other
/// buckets), each once.
pub fn extra_windows(usage: &Usage) -> Vec<&Window> {
    let main: Vec<(&str, &str)> = main_windows(usage)
        .iter()
        .map(|w| (w.kind.as_str(), w.title.as_str()))
        .collect();
    let mut seen: Vec<(String, String)> = Vec::new();
    usage
        .windows
        .iter()
        .filter(|w| {
            if main.contains(&(w.kind.as_str(), w.title.as_str()))
                || seen.iter().any(|(k, t)| *k == w.kind && *t == w.title)
            {
                return false;
            }
            seen.push((w.kind.clone(), w.title.clone()));
            true
        })
        .collect()
}

/// A model's own weeks ("Weekly Fable"), each once. The panel gives them
/// meters of their own under the main two, as Claude Code's /usage does
/// (Ayush, 6 Nov). They never decide the room: a login out of Fable can still
/// run other models.
pub fn model_weeks(usage: &Usage) -> Vec<&Window> {
    extra_windows(usage)
        .into_iter()
        .filter(|w| w.kind == "weekly_model")
        .collect()
}

/// The tighter of the main windows, the one that runs out first.
pub fn tightest(usage: &Usage) -> Option<&Window> {
    main_windows(usage)
        .into_iter()
        .filter(|w| matches!(w.kind.as_str(), "five_hour" | "weekly"))
        .min_by(|a, b| {
            a.remaining
                .partial_cmp(&b.remaining)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
}

/// The room left: the tighter of the 5-hour and weekly windows.
pub fn room(usage: &Usage) -> Option<f64> {
    tightest(usage).map(|w| w.remaining)
}

/// One window in words: "89% left, resets 3:40 pm". The window's detail
/// ("64,390 credits") is left out when `notice` already says it.
pub fn window_line<Tz: TimeZone>(
    window: &Window,
    now: i64,
    zone: &Tz,
    notice: Option<&str>,
) -> String {
    let mut line = format!("{} left", percent(window.remaining));
    if let Some(detail) = window
        .detail
        .as_deref()
        .filter(|d| !d.is_empty() && !notice.unwrap_or("").contains(*d))
    {
        line.push_str(&format!(" ({detail})"));
    }
    if let Some(reset) = window.resets_at {
        line.push_str(&format!(", resets {}", reset_words(reset, now, zone)));
    }
    line
}

/// Where the numbers came from: "Usage from Token Stats at 7:15 am", or
/// "Token Stats hasn't updated since 6:02 am" when every reading from it is
/// stale. None when no login has a reading from Token Stats.
pub fn source_line<Tz: TimeZone>(accounts: &[Account], now: i64, zone: &Tz) -> Option<String> {
    let from_token_stats: Vec<Usage> = accounts
        .iter()
        .filter_map(usage)
        .filter(|u| u.source == "tokenStats")
        .collect();
    let newest = from_token_stats.iter().filter_map(|u| u.read_at).max()?;
    let day = when(newest, now, zone);
    if from_token_stats.iter().all(|u| u.stale) {
        Some(format!("Token Stats hasn't updated since {day}"))
    } else {
        Some(format!("Usage from Token Stats at {day}"))
    }
}

/// The quiet lines under a login, after its meters. A bare percentage
/// (Codex's other buckets) only when it's tighter than the main windows,
/// since otherwise it never decides anything; any other window by its detail
/// ("$250 allowance: $132.79 left"); then the login's own part of Token
/// Stats' notice. A model's own week has a meter of its own.
pub fn extra_lines<Tz: TimeZone>(
    usage: &Usage,
    notice: Option<&str>,
    now: i64,
    zone: &Tz,
) -> Vec<String> {
    let room = room(usage).unwrap_or(100.);
    // The panel shows the main windows' resets just above these lines.
    let main_resets: Vec<i64> = main_windows(usage)
        .iter()
        .filter_map(|w| w.resets_at)
        .collect();
    let mut lines = Vec::new();
    let mut money = Vec::new();
    for window in extra_windows(usage).into_iter().filter(|w| {
        !matches!(
            w.kind.as_str(),
            "weekly_model" | "model_five_hour" | "model_weekly"
        )
    }) {
        let detail = window.detail.as_deref().unwrap_or("");
        if detail.is_empty() && window.kind != "allowance" {
            if window.remaining >= room {
                continue;
            }
            let mut line = format!("{} {} left", window.title, percent(window.remaining));
            if let Some(reset) = window
                .resets_at
                .filter(|r| !main_resets.iter().any(|m| (m - r).abs() < 60_000))
            {
                line.push_str(&format!(", resets {}", reset_words(reset, now, zone)));
            }
            lines.push(line);
        } else if !detail.is_empty() {
            if !notice.unwrap_or("").contains(detail) {
                money.push(format!("{}: {detail}", window.title));
            }
        } else {
            money.push(format!(
                "{}: {} left",
                window.title,
                percent(window.remaining)
            ));
        }
    }
    if let Some(notice) = notice.filter(|n| !n.is_empty()) {
        money.insert(0, notice.to_owned());
    }
    if !money.is_empty() {
        lines.push(money.join(" · "));
    }
    lines
}

/// Token Stats' notices, with what several logins say said once: "Couldn't
/// check usage just now, so these are from 1:19 pm." under each of four
/// logins read as four problems. A notice is split on " · "; a part two or
/// more logins have goes in the first, in the order it first comes, and the
/// map keeps each login's other parts ("$48.85 extra usage spent").
pub fn notices(accounts: &[Account]) -> (Option<String>, HashMap<String, String>) {
    let trim = |s: &str| {
        s.trim_matches(|c: char| c.is_whitespace() && c != '\n' && c != '\r')
            .to_owned()
    };
    let mut parts: Vec<(String, Vec<String>)> = Vec::new();
    for account in accounts {
        let Some(notice) = usage(account)
            .and_then(|u| u.notice)
            .map(|n| trim(&n))
            .filter(|n| !n.is_empty())
        else {
            continue;
        };
        parts.push((
            account.id.clone(),
            notice
                .split(" · ")
                .map(trim)
                .filter(|p| !p.is_empty())
                .collect(),
        ));
    }
    let mut common: Vec<String> = Vec::new();
    for (_, own) in &parts {
        for part in own {
            if !common.contains(part) && parts.iter().filter(|(_, p)| p.contains(part)).count() > 1
            {
                common.push(part.clone());
            }
        }
    }
    let mut own = HashMap::new();
    for (id, list) in &parts {
        let rest: Vec<&str> = list
            .iter()
            .filter(|p| !common.contains(p))
            .map(String::as_str)
            .collect();
        if !rest.is_empty() {
            own.insert(id.clone(), rest.join(" · "));
        }
    }
    ((!common.is_empty()).then(|| common.join(" · ")), own)
}

// ---- Pools (UsageGroups) ----

/// The id of the group for logins in no pool.
pub const UNPOOLED: &str = "threadbear.unpooled";

/// One card: a pool, or a provider's logins on a runner without pools.
#[derive(Clone, Debug)]
pub struct Group<'a> {
    pub id: String,
    pub title: String,
    /// The pool, for its icon. None for a provider's group and for "Not in a
    /// pool".
    pub pool: Option<&'a Pool>,
    pub providers: Vec<ProviderLogins<'a>>,
}

impl Group<'_> {
    pub fn accounts(&self) -> Vec<&Account> {
        self.providers
            .iter()
            .flat_map(|p| p.accounts.iter().copied())
            .collect()
    }
}

/// One provider's logins within a card.
#[derive(Clone, Debug)]
pub struct ProviderLogins<'a> {
    pub provider: String,
    pub accounts: Vec<&'a Account>,
}

/// How the panel groups the logins: by pool, as threads run on pools (Mike,
/// 28 Oct: "pools and then the providers within them"), each pool's logins
/// split by provider, as a Claude and a Codex login have different windows.
/// Logins in no pool get a card of their own at the end. A runner without
/// pools gets one card per provider.
pub fn groups<'a>(pools: &'a [Pool], accounts: &'a [Account]) -> Vec<Group<'a>> {
    if pools.is_empty() {
        return by_provider(accounts.iter().collect(), false)
            .into_iter()
            .map(|p| Group {
                id: p.provider.clone(),
                title: provider_title(&p.provider),
                pool: None,
                providers: vec![p],
            })
            .collect();
    }
    let mut out: Vec<Group<'a>> = pools
        .iter()
        .filter_map(|pool| {
            // In the pool's order: it decides which provider comes first.
            let members: Vec<&Account> = pool
                .account_ids
                .iter()
                .filter_map(|id| accounts.iter().find(|a| a.id == *id))
                .collect();
            (!members.is_empty()).then(|| Group {
                id: pool.id.clone(),
                title: pool.title.clone(),
                pool: Some(pool),
                providers: by_provider(members, true),
            })
        })
        .collect();
    let rest: Vec<&Account> = accounts
        .iter()
        .filter(|a| !pools.iter().any(|p| p.account_ids.contains(&a.id)))
        .collect();
    if !rest.is_empty() {
        out.push(Group {
            id: UNPOOLED.to_owned(),
            title: "Not in a pool".to_owned(),
            pool: None,
            providers: by_provider(rest, false),
        });
    }
    out
}

/// Claude, then Codex, then any other; or, with `keep_order`, in the order
/// the providers first turn up.
pub fn by_provider(accounts: Vec<&Account>, keep_order: bool) -> Vec<ProviderLogins<'_>> {
    let mut order: Vec<String> = Vec::new();
    for a in &accounts {
        if !order.iter().any(|p| p == a.provider_id()) {
            order.push(a.provider_id().to_owned());
        }
    }
    if !keep_order {
        let rank = |p: &str| match p {
            "claude" => 0,
            "codex" => 1,
            _ => 2,
        };
        let mut indexed: Vec<(usize, String)> = order.into_iter().enumerate().collect();
        indexed.sort_by_key(|(i, p)| (rank(p), *i));
        order = indexed.into_iter().map(|(_, p)| p).collect();
    }
    order
        .into_iter()
        .map(|provider| ProviderLogins {
            accounts: accounts
                .iter()
                .copied()
                .filter(|a| a.provider_id() == provider)
                .collect(),
            provider,
        })
        .collect()
}

/// `Pools.symbol`: the pool's icon, the one Mike picked, else its first
/// provider's (Claude's sparkle, Codex's brackets), else a stack.
pub fn pool_symbol(pool: &Pool, accounts: &[Account]) -> String {
    if let Some(icon) = pool.icon.as_deref().filter(|i| !i.is_empty()) {
        return icon.to_owned();
    }
    match pool_providers(pool, accounts).first().map(String::as_str) {
        Some("claude") => "sparkle".to_owned(),
        Some("codex") => "chevron.left.forwardslash.chevron.right".to_owned(),
        Some(_) => "cpu".to_owned(),
        None => "square.stack".to_owned(),
    }
}

/// Provider rows, grouped by pool when needed. Backup capacity is always
/// named separately, including when only some logins of a provider are backups.
pub fn icon_tooltip<Tz: TimeZone>(groups: &[Group], now: i64, zone: &Tz) -> String {
    let mut lines = vec!["Usage".to_owned()];
    for group in groups {
        let header = group.id == UNPOOLED
            || group.pool.is_some_and(|p| {
                group.providers.len() != 1
                    || provider_title(&group.providers[0].provider) != p.title
            });
        if header {
            lines.push(if group.id == UNPOOLED {
                group.title.clone()
            } else {
                format!("{} pool", group.title)
            });
        }
        for backup in [false, true] {
            for provider in &group.providers {
                let accounts: Vec<&Account> = provider
                    .accounts
                    .iter()
                    .copied()
                    .filter(|a| crate::pools::is_backup(group.pool, a) == backup)
                    .collect();
                if !accounts.is_empty() {
                    lines.push(tooltip_line(
                        &provider.provider,
                        &accounts,
                        backup,
                        now,
                        zone,
                    ));
                }
            }
        }
    }
    lines.join("\n")
}

/// The tooltip with any sign-ins that need Mike under the provider lines.
pub fn icon_tooltip_with_sign_ins<Tz: TimeZone>(
    groups: &[Group],
    accounts: &[Account],
    now: i64,
    zone: &Tz,
) -> String {
    let mut tip = icon_tooltip(groups, now, zone);
    for line in sign_in_lines(accounts, now, zone)
        .into_iter()
        .chain(crate::reset_hint::icon_lines(accounts, now, zone))
    {
        tip.push('\n');
        tip.push_str(&line);
    }
    tip
}

fn available(account: &Account) -> bool {
    !account.signed_out && !account.plan_ended
}

fn mean_level(accounts: &[&Account]) -> f64 {
    let usable: Vec<_> = accounts
        .iter()
        .filter(|a| available(a) && a.provider_id() != "opencode")
        .collect();
    if usable.is_empty() {
        return 0.;
    }
    usable
        .iter()
        .map(|a| honey_level(usage(a).as_ref()))
        .sum::<f64>()
        / usable.len() as f64
}

/// Every exhausted window must reset before this login is back. Never
/// promise a past reset or the first reset when its week is also empty.
fn next_back(u: &Usage, now: i64) -> Option<i64> {
    let exhausted: Vec<_> = main_windows(u)
        .into_iter()
        .filter(|w| w.remaining < 1.)
        .collect();
    if exhausted.is_empty() {
        // A blocked flag alone cannot identify which window stopped it.
        return None;
    }
    exhausted
        .iter()
        .map(|w| w.resets_at.filter(|at| *at > now))
        .collect::<Option<Vec<_>>>()?
        .into_iter()
        .max()
}

fn is_short_block(u: &Usage) -> bool {
    let windows = main_windows(u);
    windows
        .iter()
        .any(|w| w.kind == "five_hour" && w.remaining < 1.)
        && windows
            .iter()
            .any(|w| w.kind == "weekly" && w.remaining >= 1.)
}

fn tooltip_line<Tz: TimeZone>(
    provider: &str,
    accounts: &[&Account],
    backup: bool,
    now: i64,
    zone: &Tz,
) -> String {
    let title = format!(
        "{}{}",
        provider_title(provider),
        if backup { " (backup)" } else { "" }
    );
    let usable: Vec<_> = accounts.iter().copied().filter(|a| available(a)).collect();
    if usable.is_empty() {
        return format!("{title}: no usable logins");
    }
    if provider == "opencode" {
        return format!("{title}: pay as you go");
    }
    let readings: Vec<_> = usable.iter().filter_map(|a| usage(a)).collect();
    let known = readings
        .iter()
        .filter(|u| room(u).is_some() || u.blocked)
        .count();
    if known == 0 {
        return format!("{title}: usage unknown");
    }
    let ready = readings
        .iter()
        .filter(|u| !u.blocked && room(u).is_some_and(|r| r >= 1.))
        .count();
    let weekly: f64 = readings
        .iter()
        .filter_map(|u| {
            main_windows(u)
                .into_iter()
                .find(|w| w.kind == "weekly")
                .map(|w| w.remaining)
        })
        .sum::<f64>()
        / usable.len() as f64;
    let short_block = ready == 0 && weekly >= 1. && readings.iter().any(is_short_block);
    let back = readings
        .iter()
        .filter(|u| {
            if short_block {
                is_short_block(u)
            } else {
                u.blocked || room(u).is_some_and(|r| r < 1.)
            }
        })
        .filter_map(|u| next_back(u, now))
        .min();
    let mut text = if short_block {
        format!(
            "{title}: 0% now{} ({} this week)",
            back.map_or_else(String::new, |at| format!(", back {}", when(at, now, zone))),
            percent(weekly)
        )
    } else {
        format!(
            "{title}: {} left{}",
            percent((mean_level(&usable) * 100.).round()),
            if ready == 0 {
                back.map_or_else(String::new, |at| format!(", back {}", when(at, now, zone)))
            } else {
                String::new()
            }
        )
    };
    let mut details = Vec::new();
    if usable.len() > 1 {
        details.push(format!("{ready} of {} ready", usable.len()));
    }
    if ready > 0 {
        if let Some(at) = back {
            details.push(format!("next back {}", when(at, now, zone)));
        }
    }
    if known < usable.len() {
        details.push(format!("{} usage unknown", usable.len() - known));
    }
    if ready == 0 && back.is_none() {
        details.push("reset unknown".to_owned());
    }
    if !details.is_empty() {
        text.push_str(&format!(" ({})", details.join(", ")));
    }
    text
}

// ---- The honey pot (HoneyLevel) ----

/// One login's fill level, 0 to 1: the tighter of its 5-hour and weekly
/// windows. A pool averages its main logins for the selected provider.
/// Unknown or at its limit is an empty pot; the tooltip and the panel say
/// the rest.
pub fn honey_level(usage: Option<&Usage>) -> f64 {
    match usage {
        Some(u) if !u.blocked => room(u).map_or(0., |r| (r / 100.).clamp(0., 1.)),
        _ => 0.,
    }
}

/// The pot and its tooltip share the same accounts and pool ordering.
pub struct HoneyIcon {
    pub level: f64,
    /// The selected login, for diagnostics.
    pub login: Option<String>,
    /// Allowance identity, so a pool/provider change is never a refill.
    pub scope: Option<String>,
    pub tip: String,
}

pub fn thread_honey<Tz: TimeZone>(
    pools: &[Pool],
    accounts: &[Account],
    pool_id: Option<&str>,
    account_id: &str,
    now: i64,
    zone: &Tz,
) -> HoneyIcon {
    let pool = pool_id.and_then(|id| pools.iter().find(|p| p.id == id));
    let selected = accounts.iter().find(|a| a.id == account_id);
    let members: Vec<&Account> = if let Some(pool) = pool {
        crate::pools::logins(pool, accounts)
    } else if account_id.is_empty() {
        accounts.iter().collect()
    } else {
        selected.into_iter().collect()
    };
    let explicitly_backup = selected.is_some_and(|a| crate::pools::is_backup(pool, a));
    let main: Vec<_> = members
        .iter()
        .copied()
        .filter(|a| {
            !crate::pools::is_backup(pool, a)
                && a.provider_id() != "opencode"
                && (account_id.is_empty()
                    || selected.is_some_and(|s| a.provider_id() == s.provider_id()))
        })
        .collect();
    let level = if explicitly_backup {
        0.
    } else {
        mean_level(&main)
    };
    let mut providers = by_provider(members, true);
    if let Some(selected) = selected {
        providers.sort_by_key(|p| p.provider != selected.provider_id());
    }
    let scope = Group {
        id: pool.map_or_else(|| account_id.to_owned(), |p| p.id.clone()),
        title: pool.map_or_else(|| "Selected login".to_owned(), |p| p.title.clone()),
        pool,
        providers,
    };
    let mut tip = icon_tooltip_with_sign_ins(std::slice::from_ref(&scope), accounts, now, zone);
    if scope.providers.is_empty() {
        tip.push_str("\nUsage not available");
    }
    if explicitly_backup || selected.is_some_and(|a| a.provider_id() == "opencode") {
        tip.insert_str(
            "Usage".len(),
            &format!(
                "\nUsing {}{}",
                selected.map_or_else(String::new, |a| provider_title(a.provider_id())),
                if selected.is_some_and(|a| a.provider_id() == "opencode") {
                    " pay as you go"
                } else {
                    " backup"
                }
            ),
        );
    }
    HoneyIcon {
        level,
        login: selected.map(|a| a.id.clone()),
        scope: Some(
            serde_json::json!([
                pool_id,
                selected.map(Account::provider_id),
                explicitly_backup,
                main.iter()
                    .filter(|a| available(a))
                    .map(|a| &a.id)
                    .collect::<Vec<_>>()
            ])
            .to_string(),
        ),
        tip,
    }
}

/// The same login's window has reset, rather than the pot just changing
/// hands to a login with more room, or room coming back a bit at a time as
/// an old 5-hour window slides off. Worth the rise and the drip.
pub fn refilled(old: f64, new: f64, same_login: bool) -> bool {
    same_login && new >= 0.95 && new - old >= 0.1
}

// ---- Colours (LoginColours) ----

/// The reference categorical palette, light and dark, as 0xRRGGBB.
const LIGHT: [u32; 8] = [
    0x2A78D6, 0xEB6834, 0x1BAF7A, 0xEDA100, 0xE87BA4, 0x008300, 0x6250D6, 0xE34948,
];
const DARK: [u32; 8] = [
    0x3987E5, 0xD95926, 0x199E70, 0xC98500, 0xD55181, 0x008300, 0x9085E9, 0xE66767,
];

/// A login's colour in the charts: the palette's slots in the logins' own
/// order, so a login keeps its colour whichever card or chart it's in. A
/// ninth login gets None (grey) rather than repeating a colour. Text never
/// wears them; a dot beside a name does.
pub fn login_colour(account: &str, accounts: &[Account], dark: bool) -> Option<u32> {
    let slot = accounts.iter().position(|a| a.id == account)?;
    (if dark { DARK } else { LIGHT }).get(slot).copied()
}

// ---- What the panel shows ----

/// A number with its name over it and a quiet line under it (`StatTile`).
#[derive(Clone, Debug, PartialEq)]
pub struct Tile {
    pub title: &'static str,
    pub value: String,
    /// Shown only when it fits on its line; the tip says it either way.
    pub detail: Option<String>,
    pub tip: String,
}

/// Today's tokens, the last hour's and the chart's range's (`SpendSection`):
/// the week's, or 30 or 90 days' when the chart shows those (Mike's pick, 9
/// Dec). One short line under each number, the sentence in its tip: two
/// lines of "Usually 120M by n..." in the docked panel read as clutter (Mike,
/// 2 Nov).
pub fn tiles<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[Account],
    range: Range,
    now: i64,
    zone: &Tz,
) -> Vec<Tile> {
    let ids: Vec<&str> = accounts.iter().map(|a| a.id.as_str()).collect();
    let today_sum = today(stats, &ids, now, zone);
    let last = last_hour(stats, &ids, now, zone);
    let usual = usual_by_now(stats, &ids, now, 7, zone);
    let days = range.days();
    let span = total(
        stats,
        &ids,
        day_start_after(now, -(days - 1), zone),
        now + 1000,
    );
    let hours_today = ((now - start_of_day(now, zone)) as f64 / HOUR as f64).max(1.);
    let per_hour = tokens((today_sum.total() as f64 / hours_today) as i64);
    vec![
        Tile {
            title: "Today",
            value: tokens(today_sum.total()),
            detail: usual.map(|u| format!("usually {}", tokens(u))),
            tip: format!("{}{}", usual.map(|u| format!("Usually {} by this time of day. ", tokens(u))).unwrap_or_default(), breakdown(&today_sum)),
        },
        Tile {
            title: "Last hour",
            value: tokens(last),
            detail: Some(format!("{per_hour}/h today")),
            tip: format!("Tokens in the last 60 minutes, across every login. Today has averaged {per_hour} an hour."),
        },
        Tile { title: range.span_title(), value: tokens(span.total()), detail: Some(format!("{} a day", tokens(span.total() / days))), tip: breakdown(&span) },
    ]
}

/// Which the chart shows: today by the hour, the last 7, 14 or 30 days by the
/// day, or the last 13 weeks by the week (90 days, as daily bars there turn
/// into slivers). Remembered as the Swift app's `usage.chartRange` is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Range {
    #[default]
    Today,
    Week,
    TwoWeeks,
    Month,
    Quarter,
}

impl Range {
    pub const ALL: [Range; 5] = [
        Range::Today,
        Range::Week,
        Range::TwoWeeks,
        Range::Month,
        Range::Quarter,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Range::Today => "today",
            Range::Week => "week",
            Range::TwoWeeks => "two_weeks",
            Range::Month => "month",
            Range::Quarter => "quarter",
        }
    }

    pub fn from_name(name: &str) -> Option<Range> {
        if name == "14d" {
            return Some(Range::TwoWeeks);
        }
        Range::ALL.into_iter().find(|r| r.name() == name)
    }

    /// Its words in the chart's menu.
    pub fn title(self) -> &'static str {
        match self {
            Range::Today => "Today",
            _ => self.span_title(),
        }
    }

    /// The third tile's name: today has its own tile, so the week's there.
    pub fn span_title(self) -> &'static str {
        match self {
            Range::Today | Range::Week => "7 days",
            Range::TwoWeeks => "14 days",
            Range::Month => "30 days",
            Range::Quarter => "90 days",
        }
    }

    /// The days the third tile adds up.
    pub fn days(self) -> i64 {
        match self {
            Range::Today | Range::Week => 7,
            Range::TwoWeeks => 14,
            Range::Month => 30,
            Range::Quarter => 90,
        }
    }

    /// The days of `usage.stats` the panel asks for: two weeks at least
    /// (`quiet_weekends`), or enough for the chart's first whole day; 13
    /// weeks for 90 days.
    pub fn stats_days(self) -> i64 {
        match self {
            Range::Today | Range::Week => 14,
            Range::TwoWeeks => 15,
            Range::Month => 31,
            Range::Quarter => 92,
        }
    }
}

/// How many weeks the 90 days' chart has.
const QUARTER_WEEKS: i64 = 13;

/// The chart over the cards (`TokensChart`): tokens by the hour today or by
/// the day for the last week, stacked by login.
#[derive(Clone, Debug, PartialEq)]
pub struct Chart {
    pub range: Range,
    pub title: &'static str,
    /// In time order, then by login id: the order they stack in, the first
    /// at the bottom.
    pub bars: Vec<Bar>,
    /// The time axis: midnight to midnight, or the week to the end of today.
    pub start: i64,
    pub end: i64,
    /// Where each bar's slot starts and how long it is: hours, or days (a
    /// day's slot runs to the next midnight).
    pub slots: Vec<(i64, i64)>,
    /// The time axis's marks and their words: every 6 hours, or each day.
    pub ticks: Vec<(i64, String)>,
    /// The dashed line at now, on today's chart.
    pub now: Option<i64>,
    /// The logins that spent something here, in the logins' own order, for
    /// the colours and the key.
    pub spending: Vec<String>,
    /// The value axis's marks, 0 first.
    pub value_ticks: Vec<i64>,
    /// What the empty chart says.
    pub empty: Option<&'static str>,
}

impl Chart {
    /// The slot a moment is in, for the pointer's hover.
    pub fn slot_at(&self, at: i64) -> Option<i64> {
        self.slots
            .iter()
            .find(|(start, length)| at >= *start && at < start + length)
            .map(|(start, _)| *start)
    }

    /// The bars in one slot.
    pub fn bars_at(&self, slot: i64) -> Vec<&Bar> {
        self.bars.iter().filter(|b| b.start == slot).collect()
    }

    /// The tallest slot, every login's bars stacked.
    pub fn tallest(&self) -> i64 {
        let mut sums: HashMap<i64, i64> = HashMap::new();
        for bar in &self.bars {
            let sum = sums.entry(bar.start).or_default();
            *sum = sum.saturating_add(bar.tokens);
        }
        sums.into_values().max().unwrap_or(0)
    }

    /// A slot's name, for the hover's note: "1 pm", or "Mon" or "Today".
    pub fn slot_words<Tz: TimeZone>(&self, slot: i64, now: i64, zone: &Tz) -> String {
        match self.range {
            Range::Today => clock_words(slot, zone),
            Range::Week => day_label(slot, now, zone),
            Range::TwoWeeks => date_day_label(slot, now, zone),
            Range::Month if same_day(slot, now, zone) => "Today".to_owned(),
            Range::Month => format!("{} {}", weekday(slot, zone), date_words(slot, zone)),
            Range::Quarter => format!("Week from {}", date_words(slot, zone)),
        }
    }
}

/// "24 Nov".
pub fn date_words<Tz: TimeZone>(at: i64, zone: &Tz) -> String {
    local(at, zone).map_or_else(String::new, |d| {
        format!("{} {}", d.day(), MONTHS[d.month0() as usize])
    })
}

/// "Mon", "Today".
pub fn day_label<Tz: TimeZone>(at: i64, now: i64, zone: &Tz) -> String {
    if same_day(at, now, zone) {
        "Today".to_owned()
    } else {
        weekday(at, zone).to_owned()
    }
}

/// "13 Nov", "Today".
pub fn date_day_label<Tz: TimeZone>(at: i64, now: i64, zone: &Tz) -> String {
    if same_day(at, now, zone) {
        "Today".to_owned()
    } else {
        local(at, zone)
            .map(|d| d.date_naive().format("%-d %b").to_string())
            .unwrap_or_default()
    }
}

struct ChartAxis {
    title: &'static str,
    start: i64,
    end: i64,
    slots: Vec<(i64, i64)>,
    ticks: Vec<(i64, String)>,
}

fn chart_axis<Tz: TimeZone>(range: Range, now: i64, zone: &Tz) -> ChartAxis {
    let (start, end) = range_bounds(range, now, zone);
    let title = match range {
        Range::Today => "Tokens by hour",
        Range::Quarter => "Tokens by week",
        _ => "Tokens by day",
    };
    let slots: Vec<(i64, i64)> = match range {
        Range::Today => (0..)
            .map(|h| start + h * HOUR)
            .take_while(|s| *s < end)
            .map(|s| hour_start(s, zone))
            .fold(Vec::new(), |mut out: Vec<i64>, s| {
                if out.last() != Some(&s) {
                    out.push(s);
                }
                out
            })
            .into_iter()
            .map(|s| (s, HOUR))
            .collect(),
        Range::Week | Range::TwoWeeks | Range::Month => (0..range.days())
            .map(|d| day_start_after(start, d, zone))
            .map(|s| (s, day_start_after(s, 1, zone) - s))
            .collect(),
        Range::Quarter => (0..QUARTER_WEEKS)
            .map(|w| day_start_after(start, 7 * w, zone))
            .map(|s| (s, day_start_after(s, 7, zone) - s))
            .collect(),
    };
    let ticks = match range {
        // Every 6 hours on the clock, as `.stride(by: .hour, count: 6)`.
        Range::Today => slots
            .iter()
            .map(|(s, _)| *s)
            .filter(|s| local(*s, zone).is_some_and(|d| d.hour() % 6 == 0 && d.minute() == 0))
            .map(|s| (s, clock_words(s, zone)))
            .collect(),
        Range::Week => slots
            .iter()
            .map(|(s, _)| (*s, day_label(*s, now, zone)))
            .collect(),
        Range::TwoWeeks => slots
            .iter()
            .enumerate()
            .filter(|(i, _)| i % 2 == 1 || *i == slots.len() - 1)
            .map(|(_, (s, _))| (*s, date_day_label(*s, now, zone)))
            .collect(),
        // A date every week, or every four, from the first slot: none near
        // the right edge, where its words wouldn't fit.
        Range::Month | Range::Quarter => {
            let every = if range == Range::Month { 7 } else { 4 };
            slots
                .iter()
                .enumerate()
                .filter(|(i, _)| i % every == 0 && i + 3 <= slots.len())
                .map(|(_, (s, _))| (*s, date_words(*s, zone)))
                .collect()
        }
    };
    ChartAxis {
        title,
        start,
        end,
        slots,
        ticks,
    }
}

pub fn chart<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[Account],
    range: Range,
    now: i64,
    zone: &Tz,
) -> Chart {
    let ids: Vec<&str> = accounts.iter().map(|a| a.id.as_str()).collect();
    let ChartAxis {
        title,
        start,
        end,
        slots,
        ticks,
    } = chart_axis(range, now, zone);
    let bars = match range {
        Range::Today => today_by_hour(stats, &ids, now, zone),
        _ => by_slot(stats, &ids, &slots),
    };
    let spending: Vec<String> = ids
        .iter()
        .filter(|id| bars.iter().any(|b| b.account_id == **id))
        .map(|id| (*id).to_owned())
        .collect();
    let empty = bars.is_empty().then_some(if stats.ready {
        "Nothing spent yet"
    } else {
        "Reading the transcripts…"
    });
    let mut chart = Chart {
        range,
        title,
        bars,
        start,
        end,
        slots,
        ticks,
        now: (range == Range::Today).then_some(now),
        spending,
        value_ticks: Vec::new(),
        empty,
    };
    chart.value_ticks = value_ticks(chart.tallest(), 3);
    chart
}

/// The value axis: about `count` marks from 0 at a round step (1, 2 or 5
/// times a power of ten), the top one at or over `max`, as Swift Charts'
/// `.automatic(desiredCount: 3)` puts them (100M over a 72M bar, at 50M).
pub fn value_ticks(max: i64, count: usize) -> Vec<i64> {
    if max <= 0 || count < 2 {
        return vec![0];
    }
    let raw = max as f64 / (count - 1) as f64;
    let power = 10f64.powf(raw.log10().floor());
    let step = [1., 2., 5., 10.]
        .iter()
        .map(|m| m * power)
        .find(|s| *s >= raw)
        .unwrap_or(10. * power)
        .max(1.);
    let top = (max as f64 / step).ceil() * step;
    let mut out = Vec::new();
    let mut at = 0.;
    while at <= top + step / 2. {
        out.push(at.round() as i64);
        at += step;
    }
    out
}

/// One window's meter (`WindowMeter`): its name and what's left, a bar (the
/// 5-hour) or a chart of the week, and what to do about it.
#[derive(Clone, Debug, PartialEq)]
pub struct Meter {
    pub title: String,
    pub kind: String,
    pub remaining: f64,
    /// "78% left".
    pub left: String,
    pub resets_at: Option<i64>,
    /// The words are coloured: red used up, orange under a quarter.
    pub short: bool,
    pub verdict: Option<Verdict>,
    pub tip: String,
    /// What the chart draws on from now (None for old numbers, which can't
    /// say how fast it's going now).
    pub pace: Option<Pace>,
    /// The window's readings, for its chart.
    pub samples: Vec<Sample>,
}

impl Meter {
    pub fn new<Tz: TimeZone>(
        window: &Window,
        samples: &[Sample],
        weekends: Option<f64>,
        stale: bool,
        now: i64,
        zone: &Tz,
    ) -> Meter {
        let pace = Pace::with_weekends(window, samples, now, weekends, zone);
        // The tooltip says how fast it's going even from old numbers, as the
        // Swift meter's does; only the chart and the line under it don't.
        let mut tip = vec![window_line(window, now, zone, None)];
        if let Some(pace) = &pace {
            let mut line = format!("Going at about {}", pace.rate_text(&window.kind));
            if pace.weekends.is_some() {
                line.push_str(" on weekdays, with quiet weekends");
            }
            if let Some(at) = pace.runs_out_at {
                line.push_str(&format!(", so it runs out {}", reset_words(at, now, zone)));
            } else if let Some(left) = pace.left_at_reset {
                line.push_str(&format!(
                    ", so about {} is left when it resets",
                    percent(left)
                ));
            }
            tip.push(line);
        }
        Meter {
            title: window.title.clone(),
            kind: window.kind.clone(),
            remaining: window.remaining,
            left: format!("{} left", percent(window.remaining)),
            resets_at: window.resets_at,
            short: window.remaining < CHIP_WARNING,
            verdict: verdict(window, pace.as_ref(), stale, now, zone),
            tip: tip.join(". "),
            pace: pace.filter(|_| !stale),
            samples: samples.to_vec(),
        }
    }

    pub fn is_week(&self) -> bool {
        matches!(
            self.kind.as_str(),
            "weekly" | "weekly_model" | "model_weekly"
        )
    }

    pub fn is_five_hour(&self) -> bool {
        matches!(self.kind.as_str(), "five_hour" | "model_five_hour")
    }

    fn five_hour_from(&self, now: i64) -> i64 {
        let reset = self.resets_at.filter(|r| *r > now);
        reset
            .map(|r| r - 5 * HOUR)
            .unwrap_or(now - 5 * HOUR)
            .min(now - 30 * 60_000)
    }

    /// Both 5-hour and weekly quota windows (including Antigravity's) can draw
    /// a burn-down prediction curve. Untouched 100% 5-hour windows (or ones
    /// with only stale samples outside the 5-hour span) stay as a compact
    /// percentage bar instead of an empty plot with a lone point.
    pub fn has_burn_chart(&self, now: i64) -> bool {
        self.is_week() || self.show_five_hour_burn_chart(now)
    }

    /// Whether a 5-hour meter has in-window burn history or an active burn
    /// curve/forecast that warrants a burn-down chart over a compact bar.
    pub fn show_five_hour_burn_chart(&self, now: i64) -> bool {
        if !self.is_five_hour() {
            return false;
        }
        let from = self.five_hour_from(now);
        let has_reset = self.resets_at.is_some_and(|r| r > now);
        let has_in_range_burn = self
            .samples
            .iter()
            .any(|s| s.at >= from && s.at < now && s.remaining < 99.5);
        let has_active_forecast = has_reset && self.pace.is_some_and(|p| p.rate > 0.);
        let has_active_curve = has_reset && self.remaining < 99.5;
        has_in_range_burn || has_active_forecast || has_active_curve
    }

    /// Burn-down curve for either a 5-hour or weekly quota window: recorded
    /// remaining% samples, dotted forecast line to run-out or reset, and axis
    /// markers.
    pub fn burn_chart<Tz: TimeZone>(&self, now: i64, zone: &Tz) -> BurnChart {
        let five_hour = self.is_five_hour();
        let span = if five_hour { 5 * HOUR } else { WEEK };
        let reset = self.resets_at.filter(|r| *r > now);
        let to = reset.map_or(now, |r| r.min(now + 4 * WEEK));
        let from = if five_hour {
            self.five_hour_from(now)
        } else {
            now - WEEK
        };
        let window_start = reset.map(|r| r - span);
        let runs = runs_window(&self.samples, self.remaining, from, window_start, now);
        let pace = self.pace.filter(|_| reset.is_some());
        let ahead = pace
            .map(|p| self.forecast_line(p, now, to, zone))
            .unwrap_or_default();
        let (grid_lines, labels) = if five_hour {
            let mut h = hour_start(from, zone);
            if h < from {
                h += HOUR;
            }
            let mut lines = Vec::new();
            let mut ticks = Vec::new();
            while h <= to {
                lines.push(h);
                ticks.push((h, clock_words(h, zone)));
                h += HOUR;
            }
            (lines, ticks)
        } else {
            let mids = midnights(from, to, zone);
            let noons = midnights(start_of_day(from, zone), to, zone)
                .into_iter()
                .map(|m| m + 12 * HOUR)
                .filter(|n| *n > from && *n < to)
                .map(|n| (n, weekday(n, zone).to_owned()))
                .collect();
            (mids, noons)
        };
        BurnChart {
            from,
            to,
            runs,
            ahead,
            short: self.pace.is_some_and(|p| p.runs_out_at.is_some()),
            now: Sample {
                at: now,
                remaining: self.remaining,
            },
            runs_out: pace.and_then(|p| p.runs_out_at),
            reset_at: reset,
            left_at_reset: pace.and_then(|p| p.left_at_reset),
            grid_lines,
            labels,
            is_five_hour: five_hour,
        }
    }

    /// The weekly chart's pieces (`WeekChart`).
    pub fn week_chart<Tz: TimeZone>(&self, now: i64, zone: &Tz) -> WeekChart {
        let from = now - WEEK;
        let reset = self.resets_at.filter(|r| *r > now);
        // A week's window resets within about the week: a provider's odd
        // date years out drew a line and a label for every day to it.
        let to = reset.map_or(now, |r| r.min(now + 4 * WEEK));
        let runs = runs(&self.samples, self.remaining, reset.map(|r| r - WEEK), now);
        // Each day's name under the middle of its day, where that's on the
        // chart.
        let noons = midnights(start_of_day(from, zone), to, zone)
            .into_iter()
            .map(|m| m + 12 * HOUR)
            .filter(|n| *n > from && *n < to)
            .map(|n| (n, weekday(n, zone).to_owned()))
            .collect();
        let pace = self.pace.filter(|_| reset.is_some());
        let ahead = pace
            .map(|p| self.forecast_line(p, now, to, zone))
            .unwrap_or_default();
        WeekChart {
            from,
            to,
            runs,
            ahead,
            short: self.pace.is_some_and(|p| p.runs_out_at.is_some()),
            now: Sample {
                at: now,
                remaining: self.remaining,
            },
            runs_out: pace.and_then(|p| p.runs_out_at),
            midnights: midnights(from, to, zone),
            noons,
        }
    }

    fn forecast_line<Tz: TimeZone>(&self, pace: Pace, now: i64, to: i64, zone: &Tz) -> Vec<Sample> {
        let end = pace.runs_out_at.map_or(
            Sample {
                at: to,
                remaining: pace.left_at_reset.unwrap_or(self.remaining),
            },
            |at| Sample { at, remaining: 0. },
        );
        let mut line = vec![Sample {
            at: now,
            remaining: self.remaining,
        }];
        // Bend the forecast when a quiet weekend starts or ends.
        if let Some(share) = pace.weekends {
            let per_hour = pace.rate / 24.;
            let mut left = self.remaining;
            let pieces = day_pieces(now, end.at, zone);
            for pair in pieces.windows(2) {
                let [(a, b), (next, _)] = pair else { continue };
                let gone = per_hour * weight(*a, share, zone) * (b - a) as f64;
                left = (left - gone / HOUR as f64).max(0.);
                if is_weekend(*next, zone) != is_weekend(*a, zone) {
                    line.push(Sample {
                        at: *b,
                        remaining: left,
                    });
                }
            }
        }
        line.push(end);
        line
    }
}

/// Burn-down samples over an arbitrary `[from, now]` span, splitting at resets.
fn runs_window(
    samples: &[Sample],
    current: f64,
    from: i64,
    window_start: Option<i64>,
    now: i64,
) -> Vec<Vec<Sample>> {
    let mut points: Vec<Sample> = samples
        .iter()
        .filter(|s| s.at >= from && s.at < now)
        .copied()
        .collect();
    points.sort_by_key(|s| s.at);
    let mut break_at = None;
    if let Some(start) = window_start.filter(|s| *s >= from && *s < now) {
        let before = points.iter().filter(|s| s.at < start).copied();
        let after = points.iter().filter(|s| s.at > start).copied();
        points = before
            .chain(std::iter::once(Sample {
                at: start,
                remaining: 100.,
            }))
            .chain(after)
            .collect();
        break_at = Some(start);
    }
    points.push(Sample {
        at: now,
        remaining: current,
    });
    let mut out: Vec<Vec<Sample>> = Vec::new();
    for point in points {
        match out.last_mut() {
            Some(run)
                if Some(point.at) != break_at
                    && run
                        .last()
                        .is_some_and(|last| point.remaining - last.remaining < RESET_RISE) =>
            {
                run.push(point)
            }
            _ => out.push(vec![point]),
        }
    }
    out
}

/// A 5-hour or weekly quota burn-down chart with predicted trajectory.
#[derive(Clone, Debug, PartialEq)]
pub struct BurnChart {
    pub from: i64,
    pub to: i64,
    pub runs: Vec<Vec<Sample>>,
    pub ahead: Vec<Sample>,
    pub short: bool,
    pub now: Sample,
    pub runs_out: Option<i64>,
    pub reset_at: Option<i64>,
    pub left_at_reset: Option<f64>,
    pub grid_lines: Vec<i64>,
    pub labels: Vec<(i64, String)>,
    pub is_five_hour: bool,
}

/// The last seven days of a weekly window, rolling: what was left over time,
/// last week's readings too, breaking at each reset, then this pace dashed
/// on from now to the reset, with the days along the bottom.
#[derive(Clone, Debug, PartialEq)]
pub struct WeekChart {
    pub from: i64,
    pub to: i64,
    pub runs: Vec<Vec<Sample>>,
    /// Now, then where this pace leads: empty without a pace or a reset.
    /// With quiet weekends, a point between where each weekend starts or
    /// ends, as the line bends there.
    pub ahead: Vec<Sample>,
    /// The pace runs out before the reset: the dashed line is orange.
    pub short: bool,
    pub now: Sample,
    /// Where it runs out, marked in orange.
    pub runs_out: Option<i64>,
    /// A faint line at each.
    pub midnights: Vec<i64>,
    /// Each day's name, under its middle.
    pub noons: Vec<(i64, String)>,
}

/// A login's row in its card (`LoginRow`): its name and what it's spent
/// today, then its windows' meters, the main two then a model's own week
/// ("Weekly Fable"), then only the extras that decide something.
#[derive(Clone, Debug, PartialEq)]
pub struct LoginRow {
    pub id: String,
    /// One of a login's separate quotas (Google's "Claude and GPT" beside its
    /// Gemini one), shown as a row of its own: None for a login's only row.
    /// `id` stays the login's, for its actions.
    pub part: Option<String>,
    /// Its email, or its title.
    pub name: String,
    pub note: Option<String>,
    /// "86M today" and its breakdown, once the stats have come and it's spent
    /// any.
    pub today: Option<(String, String)>,
    /// The stats have come, so its colour's dot goes beside its name.
    pub dot: bool,
    /// Its name and plan, "mike@example.com, Max".
    pub tip: String,
    /// "Nothing known yet", or "Limit reached" in red.
    pub status: Option<LoginStatus>,
    /// "Sign-in ends Tue 6 pm", in the last SIGN_IN_WARN_MS of a sign-in.
    pub sign_in_ends: Option<String>,
    /// A Claude login on this Mac that can be given a year-long token
    /// (Year-long token… on its row), or be given a new one.
    pub can_token: bool,
    /// It runs on one: "Year-long token until 17 Nov 2027".
    pub year_token: Option<String>,
    pub meters: Vec<Meter>,
    /// Old numbers' "Numbers from 6:02 am", then the extra lines.
    pub more: Vec<String>,
    /// "claude", "codex", "grok": the logo on its card.
    pub provider: String,
    /// The ring at the right of its card: the week's room, else the tighter
    /// window's. None with no reading.
    pub ring: Option<f64>,
    /// The one line under its name: "Used up, back 8 am" in red rather than
    /// "Limit reached" over it (Mike, 17 Nov), else the week's verdict.
    pub headline: Option<Verdict>,
    /// The tooltip for `headline`: the exact pace and clock times from the
    /// meter that produced it.
    pub headline_tip: Option<String>,
    /// The 5-hour window, as a chip at the card's foot.
    pub five_hour: Option<Chip>,
    /// No reading: why, in place of "Nothing known yet".
    pub unknown: Option<Unknown>,
    /// Pay-as-you-go API spend (e.g. OpenCode), shown in place of the dashed
    /// `?` ring when the login has no quota windows of its own.
    pub spend: Option<SpendSummary>,
    /// A usage reset worth using now (reset_hint.rs): its line and Use a
    /// reset, shown open or shut, as a sign-in that's ending is.
    pub reset: Option<ResetLine>,
}

/// Inline API spend summary for a pay-as-you-go login (Option A of Mike's
/// 27 Nov 2026 review): badge and one-line summary on the closed row, plus a
/// 7-day daily dollar bar chart and provider/model breakdown when expanded.
#[derive(Clone, Debug, PartialEq)]
pub struct SpendSummary {
    /// Short badge text for the 34px circle: "$37", "$0".
    pub badge: String,
    /// One line under the login name: "$36.54 today · $50.15 this week".
    pub line: String,
    /// Tooltip for the badge and subtitle.
    pub tip: String,
    /// Formatted 7-day total: "$50.15".
    pub week_total: String,
    /// Seven local days ending today, oldest first, stacked by upstream provider.
    pub days: Vec<SpendDay>,
    /// Value-axis ticks for the 7-day bar chart (USD, 0 first).
    pub value_ticks: Vec<f64>,
    /// Tooltip for the 7-day spend chart.
    pub chart_tip: String,
    /// Top paid provider/model rows in the last 7 days, plus grouped free models.
    pub breakdown: Vec<SpendBreakdownRow>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SpendDay {
    pub start: i64,
    pub label: String,
    pub is_today: bool,
    pub total_usd: f64,
    /// Stacked segments by upstream provider key ("google", "opencode", ...).
    pub providers: Vec<(String, f64)>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SpendBreakdownRow {
    /// Display name ("Google", "OpenCode", "Free models").
    pub provider: String,
    /// Raw upstream provider key for colour matching ("" for free models).
    pub provider_key: String,
    /// Model id when paid ("gemini-4-neon"), None for grouped free/other rows.
    pub model: Option<String>,
    /// Right-hand text: "$36.52 today · $36.52 wk", or "8.9M today · $0".
    pub summary: String,
    /// Tooltip with exact today and 7-day dollars and tokens.
    pub tip: String,
}

/// Format USD for prose and breakdowns ("$0", "$0.42", "$36.54").
pub fn dollars(usd: f64) -> String {
    if !usd.is_finite() || usd < 0.005 {
        "$0".to_owned()
    } else {
        format!("${usd:.2}")
    }
}

/// Compact USD for the 34px circle badge ("$0", "$.42", "$1", "$37", "$1.2k").
pub fn dollars_badge(usd: f64) -> String {
    if !usd.is_finite() || usd < 0.005 {
        return "$0".to_owned();
    }
    if usd < 1. {
        let cents = (usd * 100.).round() as i64;
        if cents >= 100 {
            return "$1".to_owned();
        }
        return format!("$.{cents:02}");
    }
    if usd < 1000. {
        return format!("${}", usd.round() as i64);
    }
    format!("${:.1}k", usd / 1000.)
}

/// Format USD for chart value-axis ticks ("$0", "$20", "$0.50").
pub fn dollars_axis(usd: f64) -> String {
    if !usd.is_finite() || usd < 0.005 {
        return "$0".to_owned();
    }
    if (usd - usd.round()).abs() < 0.005 {
        format!("${}", usd.round() as i64)
    } else {
        format!("${usd:.2}")
    }
}

/// Clean round dollar axis ticks from 0 up to at least `max`.
pub fn dollar_ticks(max: f64, count: usize) -> Vec<f64> {
    if !max.is_finite() || max <= 0. || count < 2 {
        return vec![0.];
    }
    let raw = max / (count - 1) as f64;
    let power = 10f64.powf(raw.log10().floor());
    let step = [1., 2., 5., 10.]
        .iter()
        .map(|m| m * power)
        .find(|s| *s >= raw)
        .unwrap_or(10. * power);
    let top = (max / step).ceil() * step;
    let mut out = Vec::new();
    let mut at = 0.;
    while at <= top + step * 0.25 {
        out.push((at * 100.).round() / 100.);
        at += step;
    }
    out
}

/// Friendly name for an upstream provider id from OpenCode's db.
pub fn upstream_provider_name(provider: &str) -> String {
    match provider.to_lowercase().as_str() {
        "" => "Other".to_owned(),
        "google" | "google-vertex" => "Google".to_owned(),
        "opencode" | "opencode-go" => "OpenCode".to_owned(),
        "anthropic" => "Anthropic".to_owned(),
        "openai" => "OpenAI".to_owned(),
        "xai" => "xAI".to_owned(),
        "zai" => "Z.AI".to_owned(),
        "openrouter" => "OpenRouter".to_owned(),
        "amazon-bedrock" => "Bedrock".to_owned(),
        "azure" => "Azure".to_owned(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => "Other".to_owned(),
            }
        }
    }
}

/// Distinct palette index for an upstream provider key in the spend chart and
/// breakdown dots.
pub fn spend_provider_colour(provider_key: &str, dark: bool) -> Option<u32> {
    if provider_key.is_empty() {
        return None;
    }
    let palette = if dark { DARK } else { LIGHT };
    let idx = match provider_key.to_lowercase().as_str() {
        "google" | "google-vertex" => 6, // purple
        "opencode" | "opencode-go" => 0, // blue
        "anthropic" => 1,                // orange
        "openai" => 2,                   // green
        "xai" => 3,                      // gold
        other => {
            let hash = other.bytes().fold(0usize, |h, b| {
                h.wrapping_mul(31).wrapping_add(usize::from(b))
            });
            hash % palette.len()
        }
    };
    Some(palette[idx])
}

/// Build the inline spend summary for a login over the last 7 local days.
pub fn spend_summary<Tz: TimeZone>(
    stats: Option<&Stats>,
    account_id: &str,
    now: i64,
    zone: &Tz,
) -> Option<SpendSummary> {
    let entries = stats?.spend_hours(account_id);
    if entries.is_empty() {
        return None;
    }
    let today_start = start_of_day(now, zone);
    let week_start = day_start_after(today_start, -6, zone);
    let cutoff = now + 1000;
    let relevant: Vec<&SpendHour> = entries
        .iter()
        .filter(|e| e.start >= week_start && e.start < cutoff && (e.cost_usd > 0. || e.tokens > 0))
        .collect();
    if relevant.is_empty() {
        return None;
    }
    let mut today_usd = 0.;
    let mut week_usd = 0.;
    let mut by_provider_week: HashMap<String, f64> = HashMap::new();
    for e in &relevant {
        week_usd += e.cost_usd;
        if e.start >= today_start {
            today_usd += e.cost_usd;
        }
        if e.cost_usd > 0. {
            *by_provider_week.entry(e.provider.clone()).or_default() += e.cost_usd;
        }
    }
    let days = build_spend_days(&relevant, week_start, today_start, now, zone);
    let tallest = days.iter().map(|d| d.total_usd).fold(0f64, f64::max);
    let value_ticks = dollar_ticks(tallest, 3);
    let breakdown = build_spend_breakdown(&relevant, today_start);
    let mut prov_list: Vec<(String, f64)> = by_provider_week.into_iter().collect();
    prov_list.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let prov_note = if prov_list.is_empty() {
        String::new()
    } else {
        let parts: Vec<String> = prov_list
            .iter()
            .map(|(p, c)| format!("{} {}", upstream_provider_name(p), dollars(*c)))
            .collect();
        format!(" ({})", parts.join(", "))
    };
    let tip = format!(
        "Estimated API spend: {} today, {} in the last 7 days{prov_note}",
        dollars(today_usd),
        dollars(week_usd),
    );
    let chart_tip = days
        .iter()
        .filter(|d| d.total_usd >= 0.005)
        .map(|d| format!("{} {}", d.label, dollars(d.total_usd)))
        .collect::<Vec<_>>()
        .join(" · ");
    let chart_tip = if chart_tip.is_empty() {
        "No paid API spend in the last 7 days".to_owned()
    } else {
        format!("Daily spend, last 7 days: {chart_tip}")
    };
    Some(SpendSummary {
        badge: dollars_badge(today_usd),
        line: format!(
            "{} today · {} this week",
            dollars(today_usd),
            dollars(week_usd)
        ),
        tip,
        week_total: dollars(week_usd),
        days,
        value_ticks,
        chart_tip,
        breakdown,
    })
}

fn build_spend_days<Tz: TimeZone>(
    relevant: &[&SpendHour],
    week_start: i64,
    today_start: i64,
    now: i64,
    zone: &Tz,
) -> Vec<SpendDay> {
    (0..7)
        .map(|d| {
            let start = day_start_after(week_start, d, zone);
            let end = day_start_after(start, 1, zone);
            let mut per_prov: HashMap<String, f64> = HashMap::new();
            let mut total_usd = 0.;
            for e in relevant {
                if e.start >= start && e.start < end && e.cost_usd > 0. {
                    total_usd += e.cost_usd;
                    *per_prov.entry(e.provider.clone()).or_default() += e.cost_usd;
                }
            }
            let mut providers: Vec<(String, f64)> = per_prov.into_iter().collect();
            providers.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            SpendDay {
                start,
                label: day_label(start, now, zone),
                is_today: start == today_start,
                total_usd,
                providers,
            }
        })
        .collect()
}

fn build_spend_breakdown(relevant: &[&SpendHour], today_start: i64) -> Vec<SpendBreakdownRow> {
    #[derive(Default)]
    struct Agg {
        today_usd: f64,
        week_usd: f64,
        today_tokens: i64,
        week_tokens: i64,
    }
    let mut paid: HashMap<(String, String), Agg> = HashMap::new();
    let mut free = Agg::default();
    for e in relevant {
        let is_today = e.start >= today_start;
        if e.cost_usd > 0. {
            let a = paid
                .entry((e.provider.clone(), e.model.clone()))
                .or_default();
            a.week_usd += e.cost_usd;
            a.week_tokens = a.week_tokens.saturating_add(e.tokens);
            if is_today {
                a.today_usd += e.cost_usd;
                a.today_tokens = a.today_tokens.saturating_add(e.tokens);
            }
        } else if e.tokens > 0 {
            free.week_tokens = free.week_tokens.saturating_add(e.tokens);
            if is_today {
                free.today_tokens = free.today_tokens.saturating_add(e.tokens);
            }
        }
    }
    let mut items: Vec<((String, String), Agg)> = paid.into_iter().collect();
    items.sort_by(|a, b| {
        b.1.week_usd
            .total_cmp(&a.1.week_usd)
            .then_with(|| b.1.today_usd.total_cmp(&a.1.today_usd))
            .then_with(|| a.0.cmp(&b.0))
    });
    const MAX_PAID: usize = 5;
    let mut out = Vec::new();
    let mut overflow = Agg::default();
    for (idx, ((prov, model), a)) in items.into_iter().enumerate() {
        if idx < MAX_PAID {
            let summary = format_breakdown_spend(a.today_usd, a.week_usd);
            let name = upstream_provider_name(&prov);
            let label = if model.is_empty() {
                name.clone()
            } else {
                format!("{name} {model}")
            };
            let tip = format!(
                "{label}: {} today ({}), {} in 7 days ({})",
                dollars(a.today_usd),
                tokens(a.today_tokens),
                dollars(a.week_usd),
                tokens(a.week_tokens),
            );
            out.push(SpendBreakdownRow {
                provider: name,
                provider_key: prov,
                model: (!model.is_empty()).then_some(model),
                summary,
                tip,
            });
        } else {
            overflow.today_usd += a.today_usd;
            overflow.week_usd += a.week_usd;
            overflow.today_tokens = overflow.today_tokens.saturating_add(a.today_tokens);
            overflow.week_tokens = overflow.week_tokens.saturating_add(a.week_tokens);
        }
    }
    if overflow.week_usd > 0. {
        out.push(SpendBreakdownRow {
            provider: "Other paid".to_owned(),
            provider_key: String::new(),
            model: None,
            summary: format_breakdown_spend(overflow.today_usd, overflow.week_usd),
            tip: format!(
                "Other paid models: {} today, {} in 7 days",
                dollars(overflow.today_usd),
                dollars(overflow.week_usd)
            ),
        });
    }
    if free.week_tokens > 0 {
        let summary = if free.today_tokens > 0 {
            format!("{} today · $0", tokens(free.today_tokens))
        } else {
            format!("{} wk · $0", tokens(free.week_tokens))
        };
        out.push(SpendBreakdownRow {
            provider: "Free models".to_owned(),
            provider_key: String::new(),
            model: None,
            summary,
            tip: format!(
                "Free models: {} today, {} in 7 days ($0)",
                tokens(free.today_tokens),
                tokens(free.week_tokens)
            ),
        });
    }
    out
}

/// Compact right-hand text for a paid breakdown row so model names keep room
/// in narrow docked panels: "$36.52 today" when all of the week's spend was
/// today, "$13.51 wk" when none was today, else "$36.52 · $50.03 wk".
fn format_breakdown_spend(today_usd: f64, week_usd: f64) -> String {
    if today_usd < 0.005 {
        format!("{} wk", dollars(week_usd))
    } else if (week_usd - today_usd).abs() < 0.005 {
        format!("{} today", dollars(today_usd))
    } else {
        format!("{} · {} wk", dollars(today_usd), dollars(week_usd))
    }
}

/// A login's reset hint on its Usage row: "2 resets left, the next expires
/// 9 Dec", Use a reset's tip, and whether it's about to expire (orange)
/// rather than the login being out.
#[derive(Clone, Debug, PartialEq)]
pub struct ResetLine {
    pub action: crate::reset_hint::ResetAction,
    pub words: String,
    pub tip: String,
    pub expiring: bool,
}

/// The row's reset line, from the runner's hint.
pub fn reset_line<Tz: TimeZone>(
    account: &Account,
    accounts: &[Account],
    now: i64,
    zone: &Tz,
) -> Option<ResetLine> {
    let (action, hint) = crate::reset_hint::offer(account, now)?;
    Some(ResetLine {
        action,
        words: crate::reset_hint::row_words(hint, now, zone),
        tip: crate::reset_hint::use_tip(action, account, accounts, hint, now, zone),
        expiring: crate::reset_hint::expiring(hint),
    })
}

/// A small window's room as a chip: "5-hour 91%", coloured as its meter's
/// words would be, with the meter's tip.
#[derive(Clone, Debug, PartialEq)]
pub struct Chip {
    pub text: String,
    pub tone: Tone,
    pub tip: String,
}

/// Why a login has no number, short, and the longer why for its tip.
#[derive(Clone, Debug, PartialEq)]
pub struct Unknown {
    pub text: String,
    pub tip: String,
}

/// Why there's no reading, by provider. Claude reports its own on every
/// turn, so one with none hasn't run a turn here. Codex reports on every turn
/// too, and the runner also asks a Codex login with no reading a minute after
/// it starts (limit-recheck.ts), so one with none hasn't been read yet (or the
/// read failed). The
/// runner reads a Grok login's plan from Grok a minute after it starts (`_x.ai/billing`,
/// since 24 Nov 2026), and a Gemini login's from its own `/usage` every 10
/// minutes and after each of its turns (since 23 Nov 2026), so one with none
/// hasn't been read yet (or its answer didn't read); OpenCode's own models
/// bill a balance. A Cursor login is read from Cursor's dashboard every 10
/// minutes only with a Cursor API key in the runner's secrets folder (since
/// 29 Nov 2026), so one with none has no key there (or it was refused).
pub fn unknown_reason(provider: &str, provider_name: &str) -> Unknown {
    let (text, tip) = match provider {
        "claude" | "" => ("No turn has run on it yet".to_owned(), "Its limit shows after its first turn here".to_owned()),
        "codex" => (
            "No reading from Codex yet".to_owned(),
            "Threadbear asks Codex how much of its plan is left a minute after the runner starts, and each Codex turn reports it".to_owned(),
        ),
        "antigravity" => (
            "No reading from Gemini yet".to_owned(),
            "Threadbear asks Gemini how much of your Google plan is left every 10 minutes and after each Gemini turn".to_owned(),
        ),
        "grok" => (
            "Not read yet".to_owned(),
            "Threadbear asks Grok how much of its plan is left a minute after the runner starts, and after Grok turns".to_owned(),
        ),
        "cursor" => (
            "Needs a Cursor API key".to_owned(),
            "Threadbear reads your Cursor plan every 10 minutes with a Cursor user API key saved as cursor-api-key in its secrets folder. The guide's Usage section says how".to_owned(),
        ),
        "opencode" => ("Pay as you go, no weekly limit".to_owned(), "OpenCode's own models spend a balance rather than a weekly limit, and its turns don't report either".to_owned()),
        _ => (format!("{provider_name} doesn't report its limit"), "Threadbear reads each login's limit from what its turns report".to_owned()),
    };
    Unknown { text, tip }
}

/// The card's one line and the meter tooltip behind it: signed out or ended
/// first, then the most pressing main window's verdict (used up, runs out
/// early), then a block with no reset to name, then the week's verdict (or the
/// only window's).
fn headline(status: Option<LoginStatus>, meters: &[Meter]) -> (Option<Verdict>, Option<String>) {
    match status {
        Some(LoginStatus::PlanEnded) => {
            return (
                Some(Verdict {
                    text: LoginStatus::PlanEnded.words().to_owned(),
                    tone: Tone::Fine,
                }),
                None,
            );
        }
        Some(LoginStatus::SignedOut) => {
            return (
                Some(Verdict {
                    text: LoginStatus::SignedOut.words().to_owned(),
                    tone: Tone::Out,
                }),
                None,
            );
        }
        Some(LoginStatus::NothingKnown) => return (None, None),
        _ => {}
    }
    let main: Vec<&Meter> = meters
        .iter()
        .filter(|m| m.kind == "five_hour" || m.kind == "weekly")
        .collect();
    for tone in [Tone::Out, Tone::Short] {
        if let Some(m) = main
            .iter()
            .find(|m| m.verdict.as_ref().is_some_and(|v| v.tone == tone))
        {
            return (m.verdict.clone(), Some(m.tip.clone()));
        }
    }
    if status == Some(LoginStatus::LimitReached) {
        return (
            Some(Verdict {
                text: LoginStatus::LimitReached.words().to_owned(),
                tone: Tone::Out,
            }),
            None,
        );
    }
    match main.iter().find(|m| m.kind == "weekly").or(main.first()) {
        Some(m) => (m.verdict.clone(), m.verdict.as_ref().map(|_| m.tip.clone())),
        None => (None, None),
    }
}

fn ring(meters: &[Meter]) -> Option<f64> {
    let main = || {
        meters
            .iter()
            .filter(|m| m.kind == "five_hour" || m.kind == "weekly")
    };
    main()
        .find(|m| m.kind == "weekly")
        .or_else(|| main().min_by(|a, b| a.remaining.total_cmp(&b.remaining)))
        .map(|m| m.remaining)
}

fn five_hour_chip(meters: &[Meter]) -> Option<Chip> {
    let m = meters.iter().find(|m| m.kind == "five_hour")?;
    let tone = if m.remaining < 1. {
        Tone::Out
    } else if m.short || m.verdict.as_ref().is_some_and(|v| v.tone == Tone::Short) {
        Tone::Short
    } else {
        Tone::Fine
    };
    Some(Chip {
        text: format!("{} {}", m.title, percent(m.remaining)),
        tone,
        tip: m.tip.clone(),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginStatus {
    NothingKnown,
    LimitReached,
    /// No turn can run on it until someone signs it in again.
    SignedOut,
    /// Its paid plan lapsed: the row fades, with no meters, reset or Sign in….
    PlanEnded,
}

impl LoginStatus {
    pub fn words(self) -> &'static str {
        match self {
            LoginStatus::NothingKnown => "Nothing known yet",
            LoginStatus::LimitReached => "Limit reached",
            LoginStatus::SignedOut => "Signed out",
            LoginStatus::PlanEnded => "Plan ended",
        }
    }

    /// Red: nothing runs on it until something changes.
    pub fn is_stop(self) -> bool {
        matches!(self, LoginStatus::LimitReached | LoginStatus::SignedOut)
    }
}

// ---- Sign-ins that end (docs/protocol/settings.md, Pools, "Signed out") ----

/// How long before a Claude sign-in ends its row and the Usage button say
/// so: from Claude Code 2.1.325 a sign-in lasts 28 days and can't be
/// renewed, and a scheduled job on it fails overnight once it's gone (the
/// nightly retro, 14 and 15 Nov). Not a notification: Mike finds those
/// annoying for something that can wait a day.
pub const SIGN_IN_WARN_MS: i64 = 3 * DAY;
/// How long `claude setup-token`'s token lasts: the runner's loginEndsAt for
/// a token login is this after it was made (year-token.ts).
pub const YEAR_MS: i64 = 365 * DAY;

/// "Year-long token until 17 Nov 2027" for a login on one, None otherwise:
/// its Usage row and, for another runner's, Settings > Runners.
pub fn year_token_words<Tz: TimeZone>(account: &Account, zone: &Tz) -> Option<String> {
    account
        .year_token
        .as_ref()
        .map(|t| match t.made_at.as_deref().and_then(parse_ms) {
            Some(made) => match local(made + YEAR_MS, zone) {
                Some(d) => format!(
                    "Year-long token until {} {} {}",
                    d.day(),
                    [
                        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct",
                        "Nov", "Dec"
                    ][d.month0() as usize],
                    d.year()
                ),
                None => "Year-long token".to_owned(),
            },
            None => "Year-long token".to_owned(),
        })
}

/// When a login's sign-in ends, while that's within SIGN_IN_WARN_MS and it
/// isn't already signed out.
pub fn sign_in_ends(account: &Account, now: i64) -> Option<i64> {
    // A lapsed plan: signing in again wouldn't bring it back.
    if account.signed_out || account.plan_ended {
        return None;
    }
    let at = account.login_ends_at.as_deref().and_then(parse_ms)?;
    (at - now < SIGN_IN_WARN_MS).then_some(at)
}

/// Whether any login is signed out or ending soon: the Usage button's dot.
pub fn sign_in_needed(accounts: &[Account], now: i64) -> bool {
    accounts
        .iter()
        .any(|a| (a.signed_out && !a.plan_ended) || sign_in_ends(a, now).is_some())
}

/// The Usage button's dot: a sign-in that needs Mike, or a usage reset worth
/// using (reset_hint.rs). Its tooltip says which.
pub fn usage_dot(accounts: &[Account], now: i64) -> bool {
    sign_in_needed(accounts, now) || crate::reset_hint::any(accounts, now)
}

/// "Sign-in ends Tue 6 pm", "Sign-in ends 3:40 pm" today.
pub fn sign_in_ends_words<Tz: TimeZone>(at: i64, now: i64, zone: &Tz) -> String {
    if at <= now {
        return "Sign-in has ended".to_owned();
    }
    format!("Sign-in ends {}", reset_words(at, now, zone))
}

/// The Usage button's tooltip lines for them: "claude-1 (a@b.com) is signed
/// out", "claude-3 (c@d.com): sign-in ends Tue 6 pm".
pub fn sign_in_lines<Tz: TimeZone>(accounts: &[Account], now: i64, zone: &Tz) -> Vec<String> {
    accounts
        .iter()
        .filter_map(|a| {
            let who = sign_in_label(a);
            if a.plan_ended {
                None
            } else if a.signed_out {
                Some(format!("{who} is signed out"))
            } else {
                sign_in_ends(a, now)
                    .map(|at| format!("{who}: sign-in ends {}", reset_words(at, now, zone)))
            }
        })
        .collect()
}

pub use crate::logins::sign_in_label;

/// One provider's logins in a card, named only when the card mixes
/// providers.
#[derive(Clone, Debug, PartialEq)]
pub struct CardSection {
    pub title: Option<String>,
    pub logins: Vec<LoginRow>,
}

/// One pool's card (`PoolCard`): its name and what it's spent today, then
/// each login in it.
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    pub id: String,
    pub title: String,
    pub symbol: String,
    pub today: Option<(String, String)>,
    pub sections: Vec<CardSection>,
}

fn spent_today<Tz: TimeZone>(
    stats: Option<&Stats>,
    ids: &[&str],
    now: i64,
    zone: &Tz,
) -> Option<(String, String)> {
    let sum = today(stats?, ids, now, zone);
    (sum.total() > 0).then(|| (format!("{} today", tokens(sum.total())), breakdown(&sum)))
}

/// `show_model_weeks` is the panel's own switch (`usage.showModelWeeks`): off,
/// the logins leave out a model's own week ("Weekly Fable").
pub fn cards<Tz: TimeZone>(
    pools: &[Pool],
    accounts: &[Account],
    stats: Option<&Stats>,
    show_model_weeks: bool,
    now: i64,
    zone: &Tz,
) -> Vec<Card> {
    cards_named(
        pools,
        accounts,
        stats,
        show_model_weeks,
        now,
        zone,
        provider_title,
    )
}

pub fn cards_named<Tz: TimeZone>(
    pools: &[Pool],
    accounts: &[Account],
    stats: Option<&Stats>,
    show_model_weeks: bool,
    now: i64,
    zone: &Tz,
    name: impl Fn(&str) -> String,
) -> Vec<Card> {
    let (_, own) = notices(accounts);
    groups(pools, accounts)
        .iter()
        .map(|group| {
            let ids: Vec<&str> = group.accounts().iter().map(|a| a.id.as_str()).collect();
            let mixed = group.providers.len() > 1;
            Card {
                id: group.id.clone(),
                title: if group.pool.is_none() && group.providers.len() == 1 && group.id != UNPOOLED
                {
                    name(&group.providers[0].provider)
                } else {
                    group.title.clone()
                },
                symbol: group
                    .pool
                    .map_or_else(|| "tray".to_owned(), |p| pool_symbol(p, accounts)),
                today: spent_today(stats, &ids, now, zone),
                sections: group
                    .providers
                    .iter()
                    .map(|section| CardSection {
                        title: mixed.then(|| name(&section.provider)),
                        logins: section
                            .accounts
                            .iter()
                            .flat_map(|a| {
                                let row = |quota: Option<&Quota>| {
                                    login_row(
                                        (a, quota),
                                        &name(&section.provider),
                                        own.get(&a.id).map(String::as_str),
                                        stats,
                                        show_model_weeks,
                                        now,
                                        zone,
                                    )
                                };
                                let quotas = quotas(a);
                                let mut rows: Vec<LoginRow> = if quotas.is_empty() {
                                    vec![row(None)]
                                } else {
                                    quotas.iter().map(|q| row(Some(q))).collect()
                                };
                                if let Some(first) = rows.first_mut() {
                                    first.reset = reset_line(a, accounts, now, zone);
                                }
                                rows
                            })
                            .collect(),
                    })
                    .collect(),
            }
        })
        .collect()
}

/// `login`: the account, and which of its quotas this row is (None for its
/// only row).
fn login_row<Tz: TimeZone>(
    (account, quota): (&Account, Option<&Quota>),
    provider_name: &str,
    notice: Option<&str>,
    stats: Option<&Stats>,
    show_model_weeks: bool,
    now: i64,
    zone: &Tz,
) -> LoginRow {
    let usage = match quota {
        Some(q) => Some(q.usage.clone()),
        None => usage(account),
    };
    // A quota after the first: the sign-in's own lines stay on the first.
    let later = quota.is_some_and(|q| !q.first);
    let status = match &usage {
        _ if account.plan_ended => Some(LoginStatus::PlanEnded),
        _ if account.signed_out => Some(LoginStatus::SignedOut),
        None => Some(LoginStatus::NothingKnown),
        Some(u) if u.blocked => Some(LoginStatus::LimitReached),
        _ => None,
    };
    let mut meters = Vec::new();
    let mut more = Vec::new();
    if let Some(u) = &usage {
        let model_weeks = if show_model_weeks {
            model_weeks(u)
        } else {
            Vec::new()
        };
        // Whether this login keeps its weekends quiet, from its tokens.
        let weekends = stats.and_then(|s| quiet_weekends(s.hours(&account.id), now, zone));
        for window in main_windows(u).into_iter().chain(model_weeks) {
            // A quota's windows keep their readings under the names the
            // runner sent them by.
            let (kind, title) = quota
                .and_then(|q| q.history(window))
                .unwrap_or((&window.kind, &window.title));
            let samples = stats.map_or(&[][..], |s| s.samples(&account.id, kind, Some(title)));
            meters.push(Meter::new(window, samples, weekends, u.stale, now, zone));
        }
        // When the numbers are old, since when. Check the clock as well as
        // stale: without Token Stats, the runner doesn't flag old readings
        // stale, so hours-old numbers would otherwise look live.
        if let Some(read_at) = u.read_at.filter(|at| u.stale || now - at > OLD_READING_MS) {
            more.push(format!("Numbers from {}", when(read_at, now, zone)));
        }
        more.extend(extra_lines(u, notice, now, zone));
    }
    let spend = (status == Some(LoginStatus::NothingKnown))
        .then(|| spend_summary(stats, &account.id, now, zone))
        .flatten();
    let name = match quota {
        // "Gemini" is the provider's own name, which says nothing a quota's
        // doesn't; an email tells two Google logins apart.
        Some(q) if account.name().contains('@') => format!("{} · {}", account.name(), q.name),
        Some(q) => q.name.clone(),
        None => account.name(),
    };
    let (headline, headline_tip) = headline(status, &meters);
    let row = LoginRow {
        id: account.id.clone(),
        part: quota.map(|q| q.name.clone()),
        tip: [
            Some(name.clone()),
            account.plan.clone().filter(|_| !account.plan_ended),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(", "),
        name,
        note: account.note.clone().filter(|n| !n.is_empty()),
        today: spent_today(stats, &[account.id.as_str()], now, zone),
        dot: stats.is_some(),
        status,
        sign_in_ends: sign_in_ends(account, now).map(|at| {
            if account.year_token.is_some() {
                sign_in_ends_words(at, now, zone).replacen("Sign-in", "Token", 1)
            } else {
                sign_in_ends_words(at, now, zone)
            }
        }),
        can_token: account.provider_id() == "claude"
            && !account.plan_ended
            && (account.id == "claude-main" || !account.config_dir.trim().is_empty()),
        year_token: year_token_words(account, zone),
        provider: account.provider.clone(),
        ring: ring(&meters),
        headline,
        headline_tip,
        five_hour: five_hour_chip(&meters),
        unknown: (status == Some(LoginStatus::NothingKnown) && spend.is_none())
            .then(|| unknown_reason(&account.provider, provider_name)),
        spend,
        meters,
        more,
        reset: None,
    };
    if later {
        LoginRow {
            today: None,
            sign_in_ends: None,
            can_token: false,
            year_token: None,
            ..row
        }
    } else {
        row
    }
}

/// One of a login's separate quotas: Google's plan gives its Gemini models
/// and its Claude and GPT models a 5-hour and a weekly limit each, and one
/// running out leaves the other's models running (Mike, 9 Dec 2026: "its
/// almost like they are entirely separate accounts within one. As unlike
/// fable they dont contribute to the same quota"). Each gets a row of its own.
#[derive(Clone, Debug, PartialEq)]
pub struct Quota {
    /// "Gemini models", "Claude and GPT models".
    pub name: String,
    /// Its windows as a login's own: "5-hour" and "Weekly".
    pub usage: Usage,
    /// The kind and title each window came under, for its readings.
    sent: Vec<(String, String)>,
    /// The login's first quota, which keeps its sign-in's lines.
    first: bool,
}

impl Quota {
    /// A quota has one window of each kind, so its kind says which.
    fn history(&self, window: &Window) -> Option<(&String, &String)> {
        let i = self
            .usage
            .windows
            .iter()
            .position(|w| w.kind == window.kind)?;
        self.sent.get(i).map(|(k, t)| (k, t))
    }
}

/// A Gemini login's quotas, from the windows the runner sends it
/// (agy-usage.ts): its main 5-hour and weekly are the Gemini models', and
/// each other group's come as "Weekly Claude and GPT" and "5-hour Claude and
/// GPT". Empty for any other login, or a Gemini one with only the one group:
/// a Claude login's "Weekly Fable" counts against its week, so it's no quota
/// of its own.
pub fn quotas(account: &Account) -> Vec<Quota> {
    if account.provider_id() != "antigravity" {
        return Vec::new();
    }
    let Some(u) = usage(account) else {
        return Vec::new();
    };
    let mut names: Vec<String> = Vec::new();
    let mut groups: Vec<Vec<(&Window, &str)>> = Vec::new();
    for w in &u.windows {
        let (name, kind) = match (w.kind.as_str(), w.title.as_str()) {
            ("five_hour" | "weekly", _) => ("Gemini".to_owned(), w.kind.as_str()),
            ("weekly_model", t) if t.starts_with("Weekly ") => {
                (t["Weekly ".len()..].to_owned(), "weekly")
            }
            ("other", t) if t.starts_with("5-hour ") => {
                (t["5-hour ".len()..].to_owned(), "five_hour")
            }
            _ => continue,
        };
        let i = names.iter().position(|n| *n == name).unwrap_or_else(|| {
            names.push(name);
            groups.push(Vec::new());
            names.len() - 1
        });
        groups[i].push((w, kind));
    }
    if names.len() < 2 {
        return Vec::new();
    }
    names
        .into_iter()
        .zip(groups)
        .enumerate()
        .map(|(i, (name, windows))| {
            let blocked = windows.iter().any(|(w, _)| w.remaining < 1.);
            Quota {
                name: if name.to_lowercase().ends_with("models") {
                    name
                } else {
                    format!("{name} models")
                },
                usage: Usage {
                    windows: windows
                        .iter()
                        .map(|(w, kind)| Window {
                            kind: (*kind).to_owned(),
                            title: if *kind == "weekly" {
                                "Weekly"
                            } else {
                                "5-hour"
                            }
                            .to_owned(),
                            ..(*w).clone()
                        })
                        .collect(),
                    blocked,
                    // The login's notes and money lines stay on its first row.
                    notice: if i == 0 { u.notice.clone() } else { None },
                    ..u.clone()
                },
                sent: windows
                    .iter()
                    .map(|(w, _)| (w.kind.clone(), w.title.clone()))
                    .collect(),
                first: i == 0,
            }
        })
        .collect()
}

/// The line at the foot of the panel: where the numbers came from, and what
/// Token Stats says about all of them, once.
pub fn footer<Tz: TimeZone>(accounts: &[Account], now: i64, zone: &Tz) -> Option<String> {
    let parts: Vec<String> = [source_line(accounts, now, zone), notices(accounts).0]
        .into_iter()
        .flatten()
        .collect();
    (!parts.is_empty()).then(|| parts.join(". "))
}

/// "Weekly Fable": each model's own week any login has, once each, in the
/// logins' order (`UsagePanel.modelWeekTitles`). The panel's Settings card
/// only shows when there's one, or its switch would do nothing.
pub fn model_week_titles(accounts: &[Account]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for u in accounts.iter().filter_map(usage) {
        for window in model_weeks(&u) {
            if !seen.contains(&window.title) {
                seen.push(window.title.clone());
            }
        }
    }
    seen
}

/// The Settings card's switch: "Show Weekly Fable".
pub fn model_weeks_switch(titles: &[String]) -> String {
    format!("Show {}", titles.join(", "))
}

/// The spare week nudge's switch, in Settings and in the panel's menu.
pub const SPARE_WEEK_SWITCH: &str = "Tell me when a week's about to go unused";

/// The tooltip of the button on the panel's header that opens its menu.
pub const SETTINGS_MENU_TIP: &str = "Usage settings";

/// One of the panel's own settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PanelSetting {
    /// Whether an open row shows a model's own week (the app's own).
    ModelWeeks,
    /// The spare week nudge (runner.json `spareWeek`).
    SpareWeek,
}

/// A line of the menu on the panel's header: what it says, whether it's
/// ticked, and the setting a click on it flips.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SettingsLine {
    pub setting: PanelSetting,
    pub title: String,
    pub on: bool,
}

/// The panel's settings as a menu on its header, the same two switches as
/// Settings › General › Usage. Mike, 3 Dec 2026: Show Weekly Fable was off,
/// nothing in the panel said so, and he asked for the meter as if it had
/// never been built. Each is left out as Settings leaves it out: a model's
/// week while no login has one, the nudge on a runner from before it. With
/// neither there's no menu.
pub fn settings_menu(
    accounts: &[Account],
    show_model_weeks: bool,
    spare_week: Option<bool>,
) -> Vec<SettingsLine> {
    let mut lines = Vec::new();
    let titles = model_week_titles(accounts);
    if !titles.is_empty() {
        lines.push(SettingsLine {
            setting: PanelSetting::ModelWeeks,
            title: model_weeks_switch(&titles),
            on: show_model_weeks,
        });
    }
    if let Some(on) = spare_week {
        lines.push(SettingsLine {
            setting: PanelSetting::SpareWeek,
            title: SPARE_WEEK_SWITCH.to_owned(),
            on,
        });
    }
    lines
}

/// Whether a login's card offers Find work for it (`accounts.findWork`):
/// its week will go partly unused (the green line), and it can run a turn.
/// Mike, 18 Nov: the action next to the number that prompts it.
pub fn can_find_work(login: &LoginRow) -> bool {
    login
        .headline
        .as_ref()
        .is_some_and(|v| v.tone == Tone::Spare)
        && !matches!(
            login.status,
            Some(LoginStatus::SignedOut) | Some(LoginStatus::PlanEnded)
        )
}

pub const FIND_WORK: &str = "Find work for it";
pub const FINDING_WORK: &str = "Finding work…";
pub const FIND_WORK_TIP: &str = "Start a thread on this login that suggests work to spend the rest of its week on, and asks before starting any";

/// Its tooltip, for someone who never runs that model.
pub const MODEL_WEEKS_TIP: &str =
    "A login's own limit on one model. Hide it if you don't use that model";

/// A runner from before usage sends none: the panel says so over the cards.
pub fn needs_newer_runner(accounts: &[Account]) -> bool {
    !accounts
        .iter()
        .any(|a| a.usage.as_ref().is_some_and(|u| !u.is_null()))
}

pub const NEWER_RUNNER: &str = "The usage numbers need a newer runner.";
pub const PARTIAL: &str = "Still reading the transcripts, so these are partial.";

/// The panel as text, for the automation (the Swift app's `usageLines`, less
/// the CLIs, which are the Updates panel's): the spend, then each login's
/// room by pool (`#`) and provider (`##`), then where the numbers came from.
pub fn lines<Tz: TimeZone>(
    pools: &[Pool],
    accounts: &[Account],
    stats: Option<&Stats>,
    now: i64,
    zone: &Tz,
) -> Vec<String> {
    lines_named(pools, accounts, stats, now, zone, provider_title)
}

pub fn lines_named<Tz: TimeZone>(
    pools: &[Pool],
    accounts: &[Account],
    stats: Option<&Stats>,
    now: i64,
    zone: &Tz,
    name: impl Fn(&str) -> String,
) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(stats) = stats {
        let ids: Vec<&str> = accounts.iter().map(|a| a.id.as_str()).collect();
        let mut spend = format!(
            "Today {}, last hour {}",
            tokens(today(stats, &ids, now, zone).total()),
            tokens(last_hour(stats, &ids, now, zone))
        );
        if !stats.ready {
            spend.push_str(" (still reading)");
        }
        out.push(spend);
    }
    let groups = groups(pools, accounts);
    let pooled = groups.iter().any(|g| g.pool.is_some());
    for group in &groups {
        if pooled {
            out.push(format!("# {}", group.title));
        }
        for section in &group.providers {
            out.push(format!(
                "{}{}",
                if pooled { "## " } else { "# " },
                name(&section.provider)
            ));
            for account in &section.accounts {
                let mut line = account.name();
                if let Some(plan) = account.plan.as_ref().filter(|_| !account.plan_ended) {
                    line.push_str(&format!(" ({plan})"));
                }
                if let Some(note) = &account.note {
                    line.push_str(&format!(", {note}"));
                }
                match usage(account) {
                    Some(u) => {
                        if u.blocked {
                            line.push_str(", limit reached");
                        }
                        if u.stale {
                            line.push_str(", stale");
                        }
                        let windows: Vec<String> = u
                            .windows
                            .iter()
                            .map(|w| format!("{} {}", w.title, percent(w.remaining)))
                            .collect();
                        if !windows.is_empty() {
                            line.push_str(&format!(": {}", windows.join(", ")));
                        }
                        if let Some(notice) = &u.notice {
                            line.push_str(&format!(" [{notice}]"));
                        }
                    }
                    None if account.plan_ended => line.push_str(": plan ended"),
                    None => match spend_summary(stats, &account.id, now, zone) {
                        Some(s) => line.push_str(&format!(": {}", s.line)),
                        None => line.push_str(": nothing known"),
                    },
                }
                out.push(line);
            }
        }
    }
    if let Some(source) = source_line(accounts, now, zone) {
        out.push(source);
    }
    out
}

/// The names in the chart's key and the hover's note (`AccountName.login`).
pub fn login_label(account: &str, accounts: &[Account]) -> String {
    login_name(account, accounts)
}

// ---- Runway Studio: quota predictions, per-model token anatomy & quiet cost ----

/// Categorical model palette (dark / light) so each model stays visually
/// consistent between the stacked daily chart and the anatomy bars below.
const MODEL_DARK: [u32; 8] = [
    0x0A84FF, 0xBF5AF2, 0x30D158, 0x5AC8FA, 0xFF9F0A, 0xFF375F, 0x5E5CE6, 0xFFD60A,
];
const MODEL_LIGHT: [u32; 8] = [
    0x007AFF, 0xAF52DE, 0x28A745, 0x32ADE6, 0xFF9500, 0xFF2D55, 0x5856D6, 0xD4A100,
];

pub fn model_colour(slot: usize, dark: bool) -> u32 {
    let palette = if dark { MODEL_DARK } else { MODEL_LIGHT };
    palette[slot % palette.len()]
}

/// Intentional colour identity for quota cards and standby model-access chips
/// so Codex vs. Antigravity, 5-hour vs. Weekly, and model groups never blend
/// together, while urgent/depleted states always stand out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunwayAccent {
    Red,
    Orange,
    Blue,
    Cyan,
    Indigo,
    Coral,
    Emerald,
    Purple,
}

fn runway_accent(
    provider: &str,
    kind: &str,
    title: &str,
    remaining: f64,
    urgent: bool,
) -> RunwayAccent {
    if remaining < 1. {
        return RunwayAccent::Red;
    }
    if urgent {
        return RunwayAccent::Orange;
    }
    let lower = title.to_ascii_lowercase();
    let five_hour = matches!(kind, "five_hour" | "model_five_hour");
    if provider == "antigravity" {
        if lower.contains("claude") || lower.contains("gpt") {
            RunwayAccent::Coral
        } else if lower.contains("argon") {
            RunwayAccent::Emerald
        } else if five_hour {
            RunwayAccent::Cyan
        } else {
            RunwayAccent::Indigo
        }
    } else if provider == "codex" {
        if five_hour {
            RunwayAccent::Blue
        } else {
            RunwayAccent::Purple
        }
    } else if provider == "claude" {
        if five_hour {
            RunwayAccent::Coral
        } else {
            RunwayAccent::Purple
        }
    } else if five_hour {
        RunwayAccent::Cyan
    } else {
        RunwayAccent::Emerald
    }
}

/// Strip the trailing " · 5h" or " · week" suffix from a model-group window title.
fn base_group_title(title: &str) -> String {
    for suffix in [" · 5h", " · week", " · 5-hour", " · weekly"] {
        if let Some(stripped) = title.strip_suffix(suffix) {
            return stripped.trim().to_owned();
        }
    }
    title.trim().to_owned()
}

/// One active quota bucket drawn as a forecast card at the top of Runway Studio.
#[derive(Clone, Debug, PartialEq)]
pub struct RunwayCard {
    pub id: String,
    pub account_id: String,
    pub provider_title: String,
    pub account_name: String,
    pub window_badge: Option<&'static str>,
    pub accent: RunwayAccent,
    pub meter: Meter,
    pub rate_text: Option<String>,
    /// Reading timestamp shown when the quota reading is stale or older than OLD_READING_MS.
    pub as_of: Option<String>,
    pub urgent: bool,
    pub healthy: bool,
}

/// A grouped standby / untouched model-access entry (e.g. "Claude and GPT
/// models" combining its 5h 100% and Week 100% buckets in one compact chip).
#[derive(Clone, Debug, PartialEq)]
pub struct StandbyGroup {
    pub id: String,
    pub provider_title: String,
    pub title: String,
    pub accent: RunwayAccent,
    pub five_hour: Option<f64>,
    pub weekly: Option<f64>,
    pub tip: String,
}

/// An untouched 100% bucket shown as a compact pill under the runway cards.
#[derive(Clone, Debug, PartialEq)]
pub struct RunwayPill {
    pub id: String,
    pub label: String,
    pub remaining: String,
    pub tip: String,
}

/// The top Runway Studio forecast strip: active burn-down cards + grouped
/// standby model-access chips.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Runways {
    pub cards: Vec<RunwayCard>,
    pub standby: Vec<StandbyGroup>,
    pub pills: Vec<RunwayPill>,
}

/// Partition every account's quota windows into forecast runway cards (burning,
/// tight, or primary weekly windows) and grouped standby chips (untouched 100% buckets).
pub fn runways_named<Tz: TimeZone>(
    accounts: &[Account],
    stats: Option<&Stats>,
    show_model_weeks: bool,
    now: i64,
    zone: &Tz,
    name: impl Fn(&str) -> String,
) -> Runways {
    let mut provider_counts: HashMap<&str, usize> = HashMap::new();
    for account in accounts {
        *provider_counts.entry(account.provider_id()).or_default() += 1;
    }
    let mut all_cards: Vec<(u8, RunwayCard)> = Vec::new();
    let mut pills: Vec<RunwayPill> = Vec::new();
    let mut standby: Vec<StandbyGroup> = Vec::new();
    for account in accounts {
        let Some(u) = usage(account) else { continue };
        let prov_id = account.provider_id();
        let prov_base = name(prov_id);
        let acct_name = account.name();
        let prov = if provider_counts.get(prov_id).copied().unwrap_or(0) > 1 {
            format!("{prov_base} · {}", login_name(&account.id, accounts))
        } else {
            prov_base
        };
        let as_of = u
            .read_at
            .filter(|at| u.stale || now - at > OLD_READING_MS)
            .map(|at| format!("From {}", when(at, now, zone)));
        let extra = if show_model_weeks {
            model_weeks(&u)
        } else {
            Vec::new()
        };
        let weekends = stats.and_then(|s| quiet_weekends(s.hours(&account.id), now, zone));
        for window in main_windows(&u).into_iter().chain(extra) {
            let samples = stats.map_or(&[][..], |s| {
                s.samples(&account.id, &window.kind, Some(&window.title))
            });
            let meter = Meter::new(window, samples, weekends, u.stale, now, zone);
            let urgent = meter.remaining < 1.
                || meter.short
                || meter
                    .verdict
                    .as_ref()
                    .is_some_and(|v| matches!(v.tone, Tone::Out | Tone::Short));
            let active_burn = meter.remaining < 99.5;
            let primary_weekly = matches!(meter.kind.as_str(), "weekly");
            let rate_text = meter
                .pace
                .as_ref()
                .filter(|p| p.rate >= 0.05)
                .map(|p| format!("-{}", p.rate_text(&meter.kind)));
            let id = format!("{}:{}:{}", account.id, meter.kind, meter.title);
            let window_badge = if meter.is_five_hour() {
                Some("5h")
            } else if meter.is_week() {
                Some("Week")
            } else {
                None
            };
            let accent = runway_accent(prov_id, &meter.kind, &meter.title, meter.remaining, urgent);
            if urgent || active_burn || primary_weekly {
                let rank = if urgent {
                    0
                } else if active_burn && meter.is_five_hour() {
                    1
                } else if active_burn {
                    2
                } else {
                    3
                };
                let healthy = !urgent
                    && meter
                        .verdict
                        .as_ref()
                        .is_some_and(|v| v.tone == Tone::Spare);
                all_cards.push((
                    rank,
                    RunwayCard {
                        id,
                        account_id: account.id.clone(),
                        provider_title: prov.clone(),
                        account_name: acct_name.clone(),
                        window_badge,
                        accent,
                        meter,
                        rate_text,
                        as_of: as_of.clone(),
                        urgent,
                        healthy,
                    },
                ));
            } else {
                let group_title = base_group_title(&meter.title);
                let group_id = format!("{}:{group_title}", account.id);
                if let Some(existing) = standby.iter_mut().find(|g| g.id == group_id) {
                    if meter.is_five_hour() {
                        existing.five_hour = Some(meter.remaining);
                    } else if meter.is_week() {
                        existing.weekly = Some(meter.remaining);
                    }
                    if !existing.tip.contains(&meter.tip) {
                        existing.tip = format!("{} · {}: {}", existing.tip, meter.title, meter.tip);
                    }
                } else {
                    standby.push(StandbyGroup {
                        id: group_id,
                        provider_title: prov.clone(),
                        title: group_title,
                        accent,
                        five_hour: meter.is_five_hour().then_some(meter.remaining),
                        weekly: meter.is_week().then_some(meter.remaining),
                        tip: format!("{}: {}", meter.title, meter.tip),
                    });
                }
                pills.push(RunwayPill {
                    id,
                    label: format!("{prov} · {}", meter.title),
                    remaining: percent(meter.remaining),
                    tip: meter.tip,
                });
            }
        }
    }
    // If every single bucket is at 100% (none active yet), promote the first up
    // to 3 untouched buckets so the top forecast section is never blank.
    if all_cards.is_empty() && !pills.is_empty() {
        for account in accounts {
            let Some(u) = usage(account) else { continue };
            let prov_id = account.provider_id();
            let prov_base = name(prov_id);
            let prov = if provider_counts.get(prov_id).copied().unwrap_or(0) > 1 {
                format!("{prov_base} · {}", login_name(&account.id, accounts))
            } else {
                prov_base
            };
            let acct_name = account.name();
            let as_of = u
                .read_at
                .filter(|at| u.stale || now - at > OLD_READING_MS)
                .map(|at| format!("From {}", when(at, now, zone)));
            let weekends = stats.and_then(|s| quiet_weekends(s.hours(&account.id), now, zone));
            for window in main_windows(&u).into_iter().take(3) {
                let samples = stats.map_or(&[][..], |s| {
                    s.samples(&account.id, &window.kind, Some(&window.title))
                });
                let meter = Meter::new(window, samples, weekends, u.stale, now, zone);
                let id = format!("{}:{}:{}", account.id, meter.kind, meter.title);
                let group_id = format!("{}:{}", account.id, base_group_title(&meter.title));
                let window_badge = if meter.is_five_hour() {
                    Some("5h")
                } else if meter.is_week() {
                    Some("Week")
                } else {
                    None
                };
                let accent =
                    runway_accent(prov_id, &meter.kind, &meter.title, meter.remaining, false);
                pills.retain(|p| p.id != id);
                if let Some(group) = standby.iter_mut().find(|g| g.id == group_id) {
                    if meter.is_five_hour() {
                        group.five_hour = None;
                    } else if meter.is_week() {
                        group.weekly = None;
                    }
                }
                standby.retain(|g| g.five_hour.is_some() || g.weekly.is_some());
                all_cards.push((
                    4,
                    RunwayCard {
                        id,
                        account_id: account.id.clone(),
                        provider_title: prov.clone(),
                        account_name: acct_name.clone(),
                        window_badge,
                        accent,
                        meter,
                        rate_text: None,
                        as_of: as_of.clone(),
                        urgent: false,
                        healthy: true,
                    },
                ));
                if all_cards.len() >= 3 {
                    break;
                }
            }
            if all_cards.len() >= 3 {
                break;
            }
        }
    }
    all_cards.sort_by_key(|(rank, _)| *rank);
    Runways {
        cards: all_cards.into_iter().map(|(_, c)| c).collect(),
        standby,
        pills,
    }
}

/// One stacked bar segment for a model in a given hour or day slot.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelBar {
    pub start: i64,
    pub provider: String,
    pub model: String,
    pub tokens: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelSeries {
    pub provider: String,
    pub model: String,
    pub tokens: i64,
}

/// Token chart stacked by model (today by hour, or 7/14 days by day).
#[derive(Clone, Debug, PartialEq)]
pub struct ModelChart {
    pub range: Range,
    pub title: &'static str,
    pub bars: Vec<ModelBar>,
    pub start: i64,
    pub end: i64,
    pub slots: Vec<(i64, i64)>,
    pub ticks: Vec<(i64, String)>,
    pub now: Option<i64>,
    /// Models that spent tokens in this chart, ordered by total tokens descending.
    pub models: Vec<ModelSeries>,
    pub value_ticks: Vec<i64>,
    pub empty: Option<&'static str>,
}

impl ModelChart {
    pub fn slot_at(&self, at: i64) -> Option<i64> {
        self.slots
            .iter()
            .find(|(start, length)| at >= *start && at < start + length)
            .map(|(start, _)| *start)
    }

    pub fn slot_len(&self, slot: i64) -> Option<i64> {
        self.slots
            .iter()
            .find(|(start, _)| *start == slot)
            .map(|(_, len)| *len)
    }

    pub fn bars_at(&self, slot: i64) -> Vec<&ModelBar> {
        self.bars.iter().filter(|b| b.start == slot).collect()
    }

    pub fn slot_total(&self, slot: i64) -> i64 {
        self.bars_at(slot)
            .into_iter()
            .fold(0i64, |s, b| s.saturating_add(b.tokens))
    }

    pub fn tallest(&self) -> i64 {
        let mut sums: HashMap<i64, i64> = HashMap::new();
        for bar in &self.bars {
            let sum = sums.entry(bar.start).or_default();
            *sum = sum.saturating_add(bar.tokens);
        }
        sums.into_values().max().unwrap_or(0)
    }

    pub fn model_index(&self, provider: &str, model: &str) -> usize {
        self.models
            .iter()
            .position(|series| series.provider == provider && series.model == model)
            .unwrap_or(0)
    }

    pub fn slot_words<Tz: TimeZone>(&self, slot: i64, now: i64, zone: &Tz) -> String {
        match self.range {
            Range::Today => clock_words(slot, zone),
            Range::Week => day_label(slot, now, zone),
            Range::TwoWeeks => date_day_label(slot, now, zone),
            Range::Month if same_day(slot, now, zone) => "Today".to_owned(),
            Range::Month => format!("{} {}", weekday(slot, zone), date_words(slot, zone)),
            Range::Quarter => format!("Week from {}", date_words(slot, zone)),
        }
    }
}

pub fn range_bounds<Tz: TimeZone>(range: Range, now: i64, zone: &Tz) -> (i64, i64) {
    let midnight = start_of_day(now, zone);
    let first_day = match range {
        Range::Today => 0,
        Range::Quarter => 1 - 7 * QUARTER_WEEKS,
        _ => 1 - range.days(),
    };
    (
        day_start_after(midnight, first_day, zone),
        day_start_after(midnight, 1, zone),
    )
}

fn chart_slot(slots: &[(i64, i64)], at: i64) -> Option<i64> {
    let (start, duration) = *slots.get(
        slots
            .partition_point(|(start, _)| *start <= at)
            .checked_sub(1)?,
    )?;
    (at < start + duration).then_some(start)
}

pub fn model_chart<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[Account],
    range: Range,
    now: i64,
    zone: &Tz,
) -> ModelChart {
    let provider_by_id: HashMap<&str, String> = accounts
        .iter()
        .map(|a| (a.id.as_str(), provider_title(a.provider_id())))
        .collect();
    let ChartAxis {
        title,
        start,
        end,
        slots,
        ticks,
    } = chart_axis(range, now, zone);

    let mut per_slot: HashMap<(i64, String, String), i64> = HashMap::new();
    let mut totals: HashMap<(String, String), i64> = HashMap::new();
    for mt in &stats.models {
        let Some(provider) = provider_by_id.get(mt.account_id.as_str()) else {
            continue;
        };
        for hour in &mt.hours {
            let t = hour.total();
            if t <= 0
                || hour.start < start
                || hour.start >= end
                || (range == Range::Today && hour.start > now)
            {
                continue;
            }
            let at = if range == Range::Today {
                hour_start(hour.start, zone)
            } else {
                hour.start
            };
            let Some(bucket) = chart_slot(&slots, at) else {
                continue;
            };
            let entry = per_slot
                .entry((bucket, provider.clone(), mt.model.clone()))
                .or_default();
            *entry = entry.saturating_add(t);
            let msum = totals
                .entry((provider.clone(), mt.model.clone()))
                .or_default();
            *msum = msum.saturating_add(t);
        }
    }
    let mut models: Vec<ModelSeries> = totals
        .into_iter()
        .map(|((provider, model), tokens)| ModelSeries {
            provider,
            model,
            tokens,
        })
        .collect();
    models.sort_by(|a, b| {
        b.tokens
            .cmp(&a.tokens)
            .then_with(|| a.provider.cmp(&b.provider))
            .then_with(|| a.model.cmp(&b.model))
    });
    let order: HashMap<(&str, &str), usize> = models
        .iter()
        .enumerate()
        .map(|(i, s)| ((s.provider.as_str(), s.model.as_str()), i))
        .collect();
    let mut bars: Vec<ModelBar> = per_slot
        .into_iter()
        .map(|((start, provider, model), tokens)| ModelBar {
            start,
            provider,
            model,
            tokens,
        })
        .collect();
    bars.sort_by_key(|b| {
        (
            b.start,
            order
                .get(&(b.provider.as_str(), b.model.as_str()))
                .copied()
                .unwrap_or(usize::MAX),
        )
    });

    let empty = bars.is_empty().then_some(if stats.ready {
        "Nothing spent yet"
    } else {
        "Reading the transcripts…"
    });
    let mut out = ModelChart {
        range,
        title,
        bars,
        start,
        end,
        slots,
        ticks,
        now: (range == Range::Today).then_some(now),
        models,
        value_ticks: Vec::new(),
        empty,
    };
    out.value_ticks = value_ticks(out.tallest(), 3);
    out
}

/// Reference API-equivalent pricing ($ per 1M tokens: input, output, cache_read, cache_write).
/// Subscription plans (Codex / Claude Max / Antigravity) are flat-rate; this is
/// shown only in the quiet collapsible total-value pill as an estimate.
pub fn est_cost_usd(
    model: &str,
    input: i64,
    output: i64,
    cache_read: i64,
    cache_write: i64,
) -> f64 {
    let lower = model.to_ascii_lowercase();
    let (ri, ro, rcr, rcw) = if lower.contains("opus") {
        (15.0, 75.0, 1.5, 18.75)
    } else if lower.contains("haiku")
        || lower.contains("flash")
        || lower.contains("mini")
        || lower.contains("luna")
    {
        (0.8, 4.0, 0.08, 1.0)
    } else if lower.contains("gemini") {
        (2.0, 12.0, 0.20, 2.5)
    } else if lower.contains("gpt-6.2") {
        (3.0, 12.0, 0.30, 3.75)
    } else if lower.contains("sonnet") || lower.contains("claude") {
        (3.0, 15.0, 0.30, 3.75)
    } else {
        // Default frontier tier (gpt-6.1-sol, chatgpt-web/gpt-6-sol, etc.)
        (2.5, 10.0, 0.25, 3.125)
    };
    (input as f64 * ri + output as f64 * ro + cache_read as f64 * rcr + cache_write as f64 * rcw)
        / 1_000_000.
}

pub fn format_usd(amount: f64) -> String {
    if amount >= 100. {
        format!("${amount:.0}")
    } else {
        format!("${amount:.2}")
    }
}

pub fn format_usd_exact(amount: f64) -> String {
    format!("${amount:.2}")
}

/// One model's token anatomy row (Fresh input / Cache read / Output + share).
#[derive(Clone, Debug, PartialEq)]
pub struct ModelBreakdown {
    pub model: String,
    pub provider: String,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub total: i64,
    pub share_pct: f64,
    pub cache_pct: Option<f64>,
    pub est_usd: f64,
    pub zero_cache_bridge: bool,
}

/// Per-model token breakdown in `[from, to)`, sorted by total tokens descending.
pub fn model_breakdowns(
    stats: &Stats,
    accounts: &[Account],
    from: i64,
    to: i64,
) -> Vec<ModelBreakdown> {
    let provider_by_id: HashMap<&str, String> = accounts
        .iter()
        .map(|a| (a.id.as_str(), provider_title(a.provider_id())))
        .collect();
    let mut by_model: HashMap<(String, String), Hour> = HashMap::new();
    for mt in &stats.models {
        let Some(prov) = provider_by_id.get(mt.account_id.as_str()) else {
            continue;
        };
        for hour in &mt.hours {
            if hour.start >= from && hour.start < to && hour.total() > 0 {
                let entry = by_model
                    .entry((prov.clone(), mt.model.clone()))
                    .or_default();
                *entry = entry.plus(hour);
            }
        }
    }
    let grand: i64 = by_model
        .values()
        .fold(0i64, |s, h| s.saturating_add(h.total()));
    let mut out: Vec<ModelBreakdown> = by_model
        .into_iter()
        .map(|((provider, model), h)| {
            let total = h.total();
            let denom = h
                .input
                .saturating_add(h.cache_read)
                .saturating_add(h.cache_write);
            let cache_pct = (denom > 0).then(|| h.cache_read as f64 / denom as f64 * 100.);
            let zero_cache_bridge =
                model.starts_with("chatgpt-web/") && h.cache_read == 0 && h.input > 0;
            ModelBreakdown {
                est_usd: est_cost_usd(&model, h.input, h.output, h.cache_read, h.cache_write),
                model,
                provider,
                input: h.input,
                output: h.output,
                cache_read: h.cache_read,
                cache_write: h.cache_write,
                total,
                share_pct: if grand > 0 {
                    total as f64 / grand as f64 * 100.
                } else {
                    0.
                },
                cache_pct,
                zero_cache_bridge,
            }
        })
        .collect();
    out.sort_by(|a, b| b.total.cmp(&a.total).then_with(|| a.model.cmp(&b.model)));
    out
}

/// Quiet collapsible API-equivalent spend summary for the Runway Studio header pill.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CostSummary {
    pub range_usd: f64,
    pub today_usd: f64,
    pub daily_avg_usd: f64,
    pub days: i64,
    pub has_zero_cache_bridge: bool,
    pub by_model: Vec<(String, f64)>,
    pub tracked_usd: f64,
    pub tracked_tokens: i64,
    pub tracked_since: Option<i64>,
    pub tracked_by_model: Vec<(String, f64)>,
}

pub fn cost_summary<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[Account],
    range: Range,
    now: i64,
    zone: &Tz,
) -> CostSummary {
    let (from, to) = range_bounds(range, now, zone);
    let rows = model_breakdowns(stats, accounts, from, to);
    let range_usd: f64 = rows.iter().map(|r| r.est_usd).sum();
    let today_rows = model_breakdowns(stats, accounts, start_of_day(now, zone), now + 1000);
    let today_usd: f64 = today_rows.iter().map(|r| r.est_usd).sum();
    let days = if range == Range::Today {
        1
    } else {
        range.days()
    };
    let has_zero_cache_bridge = rows.iter().any(|r| r.zero_cache_bridge);
    let mut by_model: Vec<(String, f64)> = rows
        .into_iter()
        .map(|r| (format!("{} · {}", r.provider, r.model), r.est_usd))
        .collect();
    by_model.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let provider_by_id: HashMap<&str, String> = accounts
        .iter()
        .map(|a| (a.id.as_str(), provider_title(a.provider_id())))
        .collect();
    let mut tracked_usd = 0.;
    let mut tracked_tokens = 0i64;
    let mut tracked_by_model = Vec::new();
    for row in &stats.lifetime.models {
        let Some(provider) = provider_by_id.get(row.account_id.as_str()) else {
            continue;
        };
        let counts = row.counts;
        tracked_tokens = tracked_tokens.saturating_add(counts.total());
        let cost = est_cost_usd(
            &row.model,
            counts.input,
            counts.output,
            counts.cache_read,
            counts.cache_write,
        );
        tracked_usd += cost;
        tracked_by_model.push((format!("{provider} · {}", row.model), cost));
    }
    tracked_by_model.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    CostSummary {
        range_usd,
        today_usd,
        daily_avg_usd: range_usd / days as f64,
        days,
        has_zero_cache_bridge,
        by_model,
        tracked_usd,
        tracked_tokens,
        tracked_since: stats.lifetime.since,
        tracked_by_model,
    }
}

/// Estimated API-equivalent USD per local hour/day, on the same slots as the
/// token chart. Each model-hour is priced before it is added to its slot.
#[derive(Clone, Debug, PartialEq)]
pub struct CostSlot {
    pub start: i64,
    pub length: i64,
    pub usd: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CostChart {
    pub start: i64,
    pub end: i64,
    pub slots: Vec<CostSlot>,
    pub ticks: Vec<(i64, String)>,
}

impl CostChart {
    pub fn slot_at(&self, at: i64) -> Option<i64> {
        self.slots
            .iter()
            .find(|slot| at >= slot.start && at < slot.start + slot.length)
            .map(|slot| slot.start)
    }

    pub fn cost_at(&self, at: i64) -> f64 {
        self.slots
            .iter()
            .find(|slot| slot.start == at)
            .map_or(0., |slot| slot.usd)
    }

    pub fn peak(&self) -> f64 {
        self.slots.iter().map(|slot| slot.usd).fold(0., f64::max)
    }

    pub fn total(&self) -> f64 {
        self.slots.iter().map(|slot| slot.usd).sum()
    }
}

pub fn cost_chart<Tz: TimeZone>(
    stats: &Stats,
    accounts: &[Account],
    range: Range,
    now: i64,
    zone: &Tz,
) -> CostChart {
    let layout = model_chart(stats, accounts, range, now, zone);
    let known_accounts: std::collections::HashSet<&str> =
        accounts.iter().map(|account| account.id.as_str()).collect();
    let mut by_slot: HashMap<i64, f64> = HashMap::new();
    for model in &stats.models {
        if !known_accounts.contains(model.account_id.as_str()) {
            continue;
        }
        for hour in &model.hours {
            if hour.start < layout.start || hour.start >= layout.end || hour.total() <= 0 {
                continue;
            }
            let at = if range == Range::Today {
                hour_start(hour.start, zone)
            } else {
                hour.start
            };
            let Some(bucket) = chart_slot(&layout.slots, at) else {
                continue;
            };
            *by_slot.entry(bucket).or_default() += est_cost_usd(
                &model.model,
                hour.input,
                hour.output,
                hour.cache_read,
                hour.cache_write,
            );
        }
    }
    CostChart {
        start: layout.start,
        end: layout.end,
        ticks: layout.ticks,
        slots: layout
            .slots
            .into_iter()
            .map(|(start, length)| CostSlot {
                start,
                length,
                usd: by_slot.get(&start).copied().unwrap_or(0.),
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::iso_time;
    use crate::logins::RunnerLogins;
    use chrono::{FixedOffset, TimeZone};
    use serde_json::json;

    // The Swift tests' clock: Perth, which has no clock changes.
    fn zone() -> FixedOffset {
        FixedOffset::east_opt(8 * 3600).unwrap()
    }

    /// A moment in October 2026, Perth time. The 29th is a Thursday.
    fn at_on(day: u32, hour: u32, minute: u32) -> i64 {
        zone()
            .with_ymd_and_hms(2026, 10, day, hour, minute, 0)
            .unwrap()
            .timestamp_millis()
    }

    fn at(hour: u32, minute: u32) -> i64 {
        at_on(29, hour, minute)
    }

    fn hour_of(start: i64, tokens: i64) -> Hour {
        Hour {
            start,
            output: tokens / 10,
            cache_read: tokens - tokens / 10,
            ..Default::default()
        }
    }

    fn stats(tokens: Vec<(&str, Vec<Hour>)>) -> Stats {
        Stats {
            ready: true,
            tokens: tokens
                .into_iter()
                .map(|(id, hours)| AccountTokens {
                    account_id: id.into(),
                    hours,
                })
                .collect(),
            ..Default::default()
        }
    }

    fn window(kind: &str, title: &str, left: f64, resets_at: Option<i64>) -> Window {
        Window {
            kind: kind.into(),
            title: title.into(),
            remaining: left,
            resets_at,
            detail: None,
        }
    }

    fn weekly(left: f64, resets_at: i64) -> Window {
        window("weekly", "Weekly", left, Some(resets_at))
    }

    /// A login with a 5-hour window (if any) and a weekly one.
    fn login(
        id: &str,
        provider: &str,
        five: Option<f64>,
        week: f64,
        blocked: bool,
        reset: Option<i64>,
    ) -> Account {
        let mut windows = vec![];
        if let Some(five) = five {
            windows.push(json!({ "kind": "five_hour", "title": "5-hour", "remainingPercent": five, "resetsAt": reset.map(iso_time) }));
        }
        windows.push(json!({ "kind": "weekly", "title": "Weekly", "remainingPercent": week }));
        Account {
            id: id.into(),
            provider: provider.into(),
            title: id.into(),
            usage: Some(json!({ "windows": windows, "blocked": blocked })),
            ..Default::default()
        }
    }

    fn pool(id: &str, title: &str, logins: &[&str]) -> Pool {
        Pool {
            id: id.into(),
            title: title.into(),
            account_ids: logins.iter().map(|l| l.to_string()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn honey_tracks_provider_pinned_login_and_non_thread_pool() {
        let mut accounts = vec![
            login("c1", "claude", None, 20., false, None),
            login("c2", "claude", Some(60.), 90., false, None),
            login("x", "codex", None, 95., false, None),
            login("g", "grok", None, 87., false, None),
            login("o", "opencode", None, 100., false, None),
        ];
        let mut pools = [pool("main", "Main", &["c1", "c2", "x", "g", "o"])];
        let icon = |accounts: &[Account], pools: &[Pool], pool_id, account| {
            thread_honey(pools, accounts, pool_id, account, at(13, 0), &zone())
        };
        assert_eq!(icon(&accounts, &pools, Some("main"), "c1").level, 0.4);
        assert_eq!(icon(&accounts, &pools, Some("main"), "x").level, 0.95);
        assert_eq!(icon(&accounts, &pools, None, "c1").level, 0.2);
        assert!((icon(&accounts, &pools, Some("main"), "").level - 1.75 / 3.).abs() < 0.0001);
        for id in ["g", "o"] {
            let result = icon(&accounts, &pools, Some("main"), id);
            assert_eq!(result.level, 0.);
            assert!(result.tip.contains("Using "));
        }
        assert!(icon(&accounts, &pools, Some("main"), "o")
            .tip
            .contains("OpenCode (backup): pay as you go"));
        pools[0].backup.insert("g".into(), false);
        assert_eq!(icon(&accounts, &pools, Some("main"), "g").level, 0.87);
        pools[0].backup.insert("o".into(), false);
        assert_eq!(icon(&accounts, &pools, Some("main"), "o").level, 0.);
        accounts[1].signed_out = true;
        assert_eq!(icon(&accounts, &pools, Some("main"), "c1").level, 0.2);
        accounts[1].signed_out = false;
        accounts[1].usage = None;
        let unknown = icon(&accounts, &pools, Some("main"), "c1");
        assert_eq!(unknown.level, 0.1);
        assert!(unknown.tip.contains("1 usage unknown"));
        accounts[0].plan_ended = true;
        assert_eq!(icon(&accounts, &pools, Some("main"), "c1").level, 0.);
        assert_eq!(icon(&accounts, &[], Some("old-pool"), "c2").level, 0.);
        assert_eq!(icon(&[], &[], None, "").level, 0.);
    }

    #[test]
    fn honey_averages_the_threads_provider_and_excludes_backups() {
        let accounts = vec![
            login("c1", "claude", None, 0., true, None),
            login("c2", "claude", None, 0., true, None),
            login("c3", "claude", None, 14., false, None),
            login("g", "grok", None, 87., false, None),
        ];
        let pools = [pool("main", "Main", &["c1", "c2", "c3", "g"])];
        let icon = thread_honey(&pools, &accounts, Some("main"), "c3", at(13, 0), &zone());
        assert!((icon.level - 0.14 / 3.).abs() < 0.0001);
        assert!(
            icon.tip.contains("Claude: 5% left (1 of 3 ready)"),
            "{}",
            icon.tip
        );
        assert!(icon.tip.contains("Grok (backup): 87% left"), "{}", icon.tip);
    }

    #[test]
    fn honey_tooltip_includes_sign_in_and_reset_notices_across_pools() {
        let accounts = vec![
            login("c1", "claude", None, 50., false, None),
            Account {
                id: "codex-main".into(),
                provider: "codex".into(),
                title: "Codex · alex@example.com".into(),
                email: Some("alex@example.com".into()),
                reset_hint: Some(crate::logins::ResetHint {
                    why: "out".into(),
                    available: 2,
                    next_expires_at: Some(iso_time(at(13, 0) + 12 * DAY)),
                }),
                usage: Some(json!({
                    "windows": [{"kind": "weekly", "remainingPercent": 0.}],
                    "blocked": true,
                })),
                ..Default::default()
            },
        ];
        let pools = [pool("claude", "Claude", &["c1"])];
        let icon = thread_honey(&pools, &accounts, Some("claude"), "c1", at(13, 0), &zone());
        assert!(
            icon.tip
                .contains("codex-main (alex@example.com): out of room, 2 resets left"),
            "tooltip should include resets from accounts outside the current pool: {}",
            icon.tip
        );
    }

    #[test]
    fn provider_tooltip_tells_a_short_block_from_an_empty_week() {
        let accounts = [login(
            "gem",
            "gemini",
            Some(0.),
            24.,
            true,
            Some(at(13, 10)),
        )];
        let tip = icon_tooltip(&groups(&[], &accounts), at(13, 0), &zone());
        assert!(
            tip.contains("Gemini: 0% now, back 1:10 pm (24% this week)"),
            "{tip}"
        );
        let mut accounts = accounts;
        accounts[0].usage.as_mut().unwrap()["windows"][1]["remainingPercent"] = json!(0);
        accounts[0].usage.as_mut().unwrap()["windows"][1]["resetsAt"] =
            json!(iso_time(at(13, 0) + 3 * DAY));
        let tip = icon_tooltip(&groups(&[], &accounts), at(13, 0), &zone());
        assert!(tip.contains("0% left, back"), "{tip}");
        assert!(!tip.contains("this week"), "{tip}");
    }

    #[test]
    fn next_back_waits_for_all_exhausted_windows_and_ignores_past_resets() {
        let now = at(13, 0);
        let u = Usage {
            windows: vec![
                window("five_hour", "5-hour", 0., Some(now + HOUR)),
                weekly(0., now + 3 * DAY),
            ],
            blocked: true,
            ..Default::default()
        };
        assert_eq!(next_back(&u, now), Some(now + 3 * DAY));
        let mut unknown = u;
        unknown.windows[1].resets_at = None;
        assert_eq!(next_back(&unknown, now), None);
        unknown.windows[1].resets_at = Some(now - HOUR);
        assert_eq!(next_back(&unknown, now), None);
        unknown.windows.iter_mut().for_each(|w| w.remaining = 50.);
        assert_eq!(
            next_back(&unknown, now),
            None,
            "a positive window reset is not a known unblock time"
        );
    }

    #[test]
    fn partly_ready_tooltip_keeps_next_back_and_separates_backups_within_a_provider() {
        let accounts = [
            login("a", "claude", None, 14., false, None),
            login("b", "claude", Some(0.), 40., true, Some(at(14, 0))),
            login("backup", "claude", None, 90., false, None),
        ];
        let mut pool = pool("main", "Main", &["a", "b", "backup"]);
        pool.backup.insert("backup".into(), true);
        let icon = thread_honey(&[pool], &accounts, Some("main"), "a", at(13, 0), &zone());
        assert_eq!(icon.level, 0.07);
        assert!(
            icon.tip
                .contains("Claude: 7% left (1 of 2 ready, next back 2 pm)"),
            "{}",
            icon.tip
        );
        assert!(
            icon.tip.contains("Claude (backup): 90% left"),
            "{}",
            icon.tip
        );
    }

    #[test]
    fn short_blocks_require_a_usable_week_on_the_same_login() {
        let now = at(13, 0);
        let mut exhausted = login("out", "antigravity", Some(0.), 0.4, true, Some(at(14, 0)));
        exhausted.usage.as_mut().unwrap()["windows"][1]["resetsAt"] =
            json!(iso_time(now + 3 * DAY));
        let tip = icon_tooltip(&groups(&[], &[exhausted]), now, &zone());
        assert!(!tip.contains("0% now"), "{tip}");
        assert!(tip.contains("0% left, back"), "{tip}");
        let mut weekly_out = login("out", "claude", Some(0.), 0., true, Some(now + 20 * 60_000));
        weekly_out.usage.as_mut().unwrap()["windows"][1]["resetsAt"] =
            json!(iso_time(now + 30 * 60_000));
        for five in [Some(0.), None] {
            let peer = login("peer", "claude", five, 40., true, None);
            let tip = icon_tooltip(&groups(&[], &[weekly_out.clone(), peer]), now, &zone());
            if five.is_some() {
                assert!(tip.contains("0% now"), "{tip}");
                assert!(!tip.contains("back "), "{tip}");
            } else {
                assert!(!tip.contains("0% now"), "{tip}");
            }
        }
        let peer = login("peer", "claude", Some(0.), 40., true, Some(at(14, 0)));
        let tip = icon_tooltip(&groups(&[], &[weekly_out, peer]), now, &zone());
        assert!(tip.contains("0% now, back 2 pm (20% this week)"), "{tip}");
    }

    // ---- Ported from the Swift app's UsageStatsTests ----

    #[test]
    fn decodes_the_runners_shape_and_skips_bad_rows() {
        let s = Stats::decode(&json!({
            "generatedAt": "2026-10-29T02:00:00.000Z", "ready": false,
            "tokens": [{ "accountId": "c1", "hours": [[1761703200000u64, 10, 20, 300, 4], [1], [1761699600000u64, 1, 2, 3, 4]] }, { "hours": [] }],
            "limits": [{ "accountId": "c1", "kind": "weekly", "samples": [[1761703200000u64, 40.5], [1761699600000u64, 120]] }],
            "somethingNew": 1
        }));
        assert!(!s.ready);
        assert_eq!(s.tokens.len(), 1);
        let hours = s.hours("c1");
        assert_eq!(hours.len(), 2);
        assert_eq!(hours[0].total(), 10, "oldest first");
        assert_eq!(hours[1].total(), 334);
        assert_eq!(
            s.samples("c1", "weekly", None)
                .iter()
                .map(|s| s.remaining)
                .collect::<Vec<_>>(),
            vec![100., 40.5],
            "sorted, and clamped to 100"
        );
        assert!(s.samples("c1", "five_hour", None).is_empty());
    }

    #[test]
    fn odd_rows_are_left_out_rather_than_failing_the_lot() {
        let s = Stats::decode(
            &json!({ "tokens": [{ "accountId": "a", "hours": [[0, -1, 0, 0, 0], [0, 1.5, 0, 0, 0], [1e20, 1, 1, 1, 1], [3600000, 10, 0, 0, 0]] }] }),
        );
        assert!(s.ready, "a runner that doesn't say is taken to be ready");
        assert_eq!(
            s.hours("a")
                .iter()
                .map(|h| (h.start, h.total()))
                .collect::<Vec<_>>(),
            vec![(3_600_000, 10)]
        );
    }

    #[test]
    fn today_counts_from_local_midnight() {
        let z = zone();
        let s = stats(vec![
            (
                "a",
                vec![
                    hour_of(at_on(28, 23, 0), 500),
                    hour_of(at(0, 0), 1_000),
                    hour_of(at(9, 0), 2_000),
                ],
            ),
            ("b", vec![hour_of(at(9, 0), 300)]),
        ]);
        let now = at(9, 30);
        assert_eq!(today(&s, &["a", "b"], now, &z).total(), 3_300);
        assert_eq!(today(&s, &["b"], now, &z).total(), 300);
    }

    #[test]
    fn the_last_hour_takes_the_tail_of_the_previous_hour() {
        let s = stats(vec![(
            "a",
            vec![hour_of(at(8, 0), 1_000), hour_of(at(9, 0), 400)],
        )]);
        // At 9:15, three quarters of 8 o'clock's hour is still inside the 60.
        assert_eq!(last_hour(&s, &["a"], at(9, 15), &zone()), 400 + 750);
    }

    #[test]
    fn a_usual_day_averages_the_same_time_on_previous_days() {
        let z = zone();
        let mut hours = vec![];
        for day in 22..=28 {
            hours.push(hour_of(at_on(day, 8, 0), 700)); // before 9:30, counts
            hours.push(hour_of(at_on(day, 15, 0), 9_000)); // after, doesn't
        }
        let s = stats(vec![("a", hours)]);
        assert_eq!(usual_by_now(&s, &["a"], at(9, 30), 7, &z), Some(700));
        // Only two days of history: no usual day yet.
        let short = stats(vec![("a", vec![hour_of(at_on(28, 8, 0), 700)])]);
        assert_eq!(usual_by_now(&short, &["a"], at(9, 30), 7, &z), None);
    }

    #[test]
    fn bars_by_hour_and_by_day() {
        let z = zone();
        let s = stats(vec![
            (
                "a",
                vec![
                    hour_of(at_on(27, 10, 0), 100),
                    hour_of(at_on(28, 9, 0), 50),
                    hour_of(at_on(28, 10, 0), 50),
                    hour_of(at(8, 0), 10),
                    hour_of(at(9, 0), 0),
                ],
            ),
            ("b", vec![hour_of(at(8, 0), 5)]),
        ]);
        let now = at(9, 30);
        let today = today_by_hour(&s, &["a", "b"], now, &z);
        assert_eq!(
            today
                .iter()
                .map(|b| b.account_id.as_str())
                .collect::<Vec<_>>(),
            vec!["a", "b"],
            "zeros left out"
        );
        assert_eq!(
            today.iter().map(|b| b.tokens).collect::<Vec<_>>(),
            vec![10, 5]
        );
        let days = by_day(&s, &["a", "b"], 2, now, &z);
        assert_eq!(
            days.iter().map(|b| b.tokens).collect::<Vec<_>>(),
            vec![100, 10, 5],
            "the 27th is outside two days; the 28th's hours add up"
        );
        assert_eq!(days[0].start, at_on(28, 0, 0));
    }

    #[test]
    fn token_words() {
        assert_eq!(tokens(912), "912");
        assert_eq!(tokens(12_400), "12k");
        assert_eq!(tokens(4_400), "4.4k");
        assert_eq!(tokens(380_000), "380k");
        assert_eq!(tokens(4_000_000), "4M");
        assert_eq!(tokens(4_210_000), "4.2M");
        assert_eq!(tokens(1_500_000_000), "1.5B");
        assert_eq!(tokens(9_960_000), "10M", "9.96 rounds up to a whole one");
        assert_eq!(
            breakdown(&Hour {
                input: 40_000,
                output: 52_000,
                cache_read: 3_900_000,
                ..Default::default()
            }),
            "4M tokens: 3.9M cache reads, 40k input, 52k output"
        );
        assert_eq!(breakdown(&Hour::default()), "0 tokens");
    }

    #[test]
    fn a_week_going_too_fast_runs_out_before_it_resets() {
        // Three and a half days in, 30% left: 20% a day, 1.5 days to go and
        // 3.5 until the reset.
        let now = at(12, 0);
        let pace = Pace::of(&weekly(30., now + 84 * HOUR), &[], now).unwrap();
        assert!((pace.rate - 20.).abs() < 0.01);
        assert!((pace.runs_out_at.unwrap() - (now + 36 * HOUR)).abs() < 1000);
        assert_eq!(pace.left_at_reset, None);
        assert_eq!(pace.rate_text("weekly"), "20% a day");
    }

    #[test]
    fn a_week_that_lasts_says_whats_left_at_the_reset() {
        let now = at(12, 0);
        let pace = Pace::of(&weekly(80., now + 5 * DAY), &[], now).unwrap();
        assert!((pace.rate - 10.).abs() < 0.01);
        assert_eq!(pace.runs_out_at, None);
        assert!((pace.left_at_reset.unwrap() - 30.).abs() < 0.01);
    }

    #[test]
    fn the_last_days_readings_win_over_the_weeks_average() {
        // A quiet start to the week, then a busy last day: 60% to 40% in the
        // last 20 hours is 24% a day, not the week's 15%.
        let now = at(12, 0);
        let w = weekly(40., now + 3 * DAY);
        let samples = [
            Sample {
                at: now - 30 * HOUR,
                remaining: 62.,
            },
            Sample {
                at: now - 20 * HOUR,
                remaining: 60.,
            },
            Sample {
                at: now - HOUR,
                remaining: 41.,
            },
        ];
        assert!((Pace::of(&w, &samples, now).unwrap().rate - 24.).abs() < 0.01);
        // Under half a day of readings: the week's average instead.
        let recent = [Sample {
            at: now - 6 * HOUR,
            remaining: 45.,
        }];
        assert!((Pace::of(&w, &recent, now).unwrap().rate - 15.).abs() < 0.01);
    }

    /// Tokens from 9 am to 5 pm on each October day from `first` to the 28th
    /// that `works` picks. The 17th, 24th and 31st are Saturdays.
    fn history(first: u32, works: impl Fn(u32) -> bool) -> Vec<Hour> {
        (first..=28)
            .filter(|d| works(*d))
            .flat_map(|d| (9..17).map(move |h| hour_of(at_on(d, h, 0), 1_000_000)))
            .collect()
    }

    fn weekday_of(day: u32) -> bool {
        !is_weekend(at_on(day, 12, 0), &zone())
    }

    #[test]
    fn monday_to_friday_history_has_quiet_weekends() {
        let z = zone();
        let now = at(12, 0);
        assert_eq!(quiet_weekends(&history(16, weekday_of), now, &z), Some(0.));
        // An hour one Saturday is still a quiet weekend.
        let mut light = history(16, weekday_of);
        light.push(hour_of(at_on(24, 10, 0), 1_000_000));
        let share = quiet_weekends(&light, now, &z).unwrap();
        assert!(share > 0. && share < QUIET_WEEKEND, "{share}");
        // Today's tokens, a day still going, don't count.
        let mut today = history(16, weekday_of);
        today.push(hour_of(at(10, 0), 1_000_000));
        assert_eq!(quiet_weekends(&today, now, &z), Some(0.));
    }

    #[test]
    fn busy_weekends_or_too_little_history_keep_the_plain_pace() {
        let z = zone();
        let now = at(12, 0);
        // Every day alike.
        assert_eq!(quiet_weekends(&history(16, |_| true), now, &z), None);
        // Weekends at half a weekday's tokens.
        let mut half = history(16, weekday_of);
        half.extend(
            [17, 18, 24, 25]
                .into_iter()
                .flat_map(|d| (9..13).map(move |h| hour_of(at_on(d, h, 0), 1_000_000))),
        );
        assert_eq!(quiet_weekends(&half, now, &z), None);
        // Five whole days, with two weekend days in them: too few to judge.
        assert_eq!(quiet_weekends(&history(23, weekday_of), now, &z), None);
        // A login used on two days in two weeks says nothing about weekends.
        assert_eq!(
            quiet_weekends(&history(16, |d| d == 16 || d == 27), now, &z),
            None
        );
        assert_eq!(quiet_weekends(&[], now, &z), None);
    }

    #[test]
    fn quiet_weekends_look_back_two_weeks_however_much_history_there_is() {
        let z = zone();
        let now = at(12, 0);
        // Busy weekends at the start of October, quiet ones since: the 30
        // and 90 days' history mustn't change the verdict.
        let mut long = history(1, weekday_of);
        long.extend(
            [3, 4, 10, 11]
                .into_iter()
                .flat_map(|d| (9..17).map(move |h| hour_of(at_on(d, h, 0), 1_000_000))),
        );
        assert_eq!(quiet_weekends(&long, now, &z), Some(0.));
    }

    #[test]
    fn quiet_weekends_dont_count_against_the_week() {
        // Friday noon, four weekdays in with 40% left: 15% a day. Run on
        // around the clock it runs out early Sunday; with quiet weekends
        // only Friday afternoon and Monday morning are left to use, 15%.
        let z = zone();
        let now = at_on(30, 12, 0);
        let w = weekly(40., at_on(26, 12, 0) + 7 * DAY);
        let plain = Pace::of(&w, &[], now).unwrap();
        assert!(plain.runs_out_at.is_some());
        let pace = Pace::with_weekends(&w, &[], now, Some(0.), &z).unwrap();
        assert!((pace.rate - 15.).abs() < 0.01, "{}", pace.rate);
        assert_eq!(pace.runs_out_at, None);
        assert!((pace.left_at_reset.unwrap() - 25.).abs() < 0.01);
        assert_eq!(pace.weekends, Some(0.));
        let meter = Meter::new(&w, &[], Some(0.), false, now, &z);
        assert!(
            meter
                .tip
                .contains("Going at about 15% a day on weekdays, with quiet weekends"),
            "{}",
            meter.tip
        );
        // A weekend hour at a fifth of a weekday's: Friday afternoon and
        // Monday morning are 24 hours, and the weekend's 48 count for 9.6.
        let fifth = Pace::with_weekends(&w, &[], now, Some(0.2), &z).unwrap();
        assert!((fifth.rate - 15.).abs() < 0.01);
        let ahead = 15. / 24. * (24. + 9.6);
        assert!((fifth.left_at_reset.unwrap() - (40. - ahead)).abs() < 0.01);
        // No quiet weekends: as before.
        assert_eq!(Pace::with_weekends(&w, &[], now, None, &z), Some(plain));
        // The 5-hour window goes by the hour, weekend or not.
        let five = window("five_hour", "5-hour", 50., Some(now + 2 * HOUR));
        assert_eq!(
            Pace::with_weekends(&five, &[], now, Some(0.), &z),
            Pace::of(&five, &[], now)
        );
    }

    #[test]
    fn a_week_that_runs_short_runs_out_on_a_working_day() {
        // Friday noon, three weekdays in with 25% left: 25% a day. Run on
        // around the clock it's out Saturday noon; with quiet weekends
        // Friday afternoon takes half of it and the rest lasts to Monday
        // noon.
        let z = zone();
        let now = at_on(30, 12, 0);
        let w = weekly(25., at_on(27, 12, 0) + 7 * DAY);
        let plain = Pace::of(&w, &[], now).unwrap();
        assert!((plain.runs_out_at.unwrap() - at_on(31, 12, 0)).abs() < 1000);
        let pace = Pace::with_weekends(&w, &[], now, Some(0.), &z).unwrap();
        assert!((pace.rate - 25.).abs() < 0.01);
        assert!((pace.runs_out_at.unwrap() - (at_on(26, 12, 0) + 7 * DAY)).abs() < 1000);
        assert_eq!(pace.left_at_reset, None);
    }

    #[test]
    fn a_quiet_weekend_doesnt_make_the_week_look_slow() {
        // Sunday evening: nothing gone since Saturday, so the last day's pace
        // is nothing and says it all goes unused. With quiet weekends that
        // day says nothing; the week's three weekdays used 50%, and Monday
        // and Tuesday will use about 33% more.
        let z = zone();
        let now = at_on(1, 20, 0) + 31 * DAY; // 1 November, a Sunday
        let w = weekly(50., at_on(28, 0, 0) + 7 * DAY);
        let samples = [Sample {
            at: now - 23 * HOUR,
            remaining: 50.,
        }];
        let plain = Pace::of(&w, &samples, now).unwrap();
        assert!((plain.left_at_reset.unwrap() - 50.).abs() < 0.01);
        let pace = Pace::with_weekends(&w, &samples, now, Some(0.), &z).unwrap();
        assert!((pace.rate - 50. / 3.).abs() < 0.01, "{}", pace.rate);
        assert!((pace.left_at_reset.unwrap() - 50. / 3.).abs() < 0.01);
    }

    #[test]
    fn a_week_begun_at_the_weekend_goes_by_the_week_before() {
        // A week that reset Saturday noon, on Sunday evening: a day and a
        // half of quiet weekend says nothing, so the week before, 70% over
        // its five weekdays, says 14% a weekday.
        let z = zone();
        let now = at_on(1, 20, 0) + 31 * DAY;
        let start = at_on(31, 12, 0);
        let w = weekly(98., start + 7 * DAY);
        let samples = [Sample {
            at: start - 60_000,
            remaining: 30.,
        }];
        let pace = Pace::with_weekends(&w, &samples, now, Some(0.), &z).unwrap();
        assert!((pace.rate - 14.).abs() < 0.01, "{}", pace.rate);
        // Plain, the week's own day and a half goes on.
        let plain = Pace::of(&w, &samples, now).unwrap();
        assert!((plain.rate - 2. / 32. * 24.).abs() < 0.01, "{}", plain.rate);
    }

    #[test]
    fn the_week_charts_line_stays_flat_over_a_quiet_weekend() {
        // Friday noon, 40% left at 15% a weekday: 32.5% by Saturday, flat
        // through the weekend, 25% at Monday noon's reset.
        let z = zone();
        let now = at_on(30, 12, 0);
        let w = weekly(40., at_on(26, 12, 0) + 7 * DAY);
        let chart = Meter::new(&w, &[], Some(0.), false, now, &z).week_chart(now, &z);
        let line: Vec<(i64, i64)> = chart
            .ahead
            .iter()
            .map(|s| (s.at, (s.remaining * 10.).round() as i64))
            .collect();
        assert_eq!(
            line,
            vec![
                (now, 400),
                (at_on(31, 0, 0), 325),
                (at_on(2, 0, 0) + 31 * DAY, 325),
                (at_on(26, 12, 0) + 7 * DAY, 250),
            ]
        );
        // Running out: the line bends at the weekend and ends at nothing.
        let short = weekly(25., at_on(27, 12, 0) + 7 * DAY);
        let chart = Meter::new(&short, &[], Some(0.), false, now, &z).week_chart(now, &z);
        let end = chart.ahead.last().unwrap();
        assert_eq!(chart.ahead.len(), 4);
        assert!((end.at - (at_on(26, 12, 0) + 7 * DAY)).abs() < 1000 && end.remaining == 0.);
        // Every day alike: a straight line, now to the reset.
        let plain = Meter::new(&w, &[], None, false, now, &z).week_chart(now, &z);
        assert_eq!(plain.ahead.len(), 2);
    }

    #[test]
    fn the_quota_forecast_draws_the_same_quiet_weekend_as_the_week_chart() {
        let z = zone();
        let now = at_on(30, 12, 0);
        let w = weekly(40., at_on(26, 12, 0) + 7 * DAY);
        let meter = Meter::new(&w, &[], Some(0.), false, now, &z);
        assert_eq!(
            meter.burn_chart(now, &z).ahead,
            meter.week_chart(now, &z).ahead
        );
    }

    #[test]
    fn a_week_just_reset_goes_by_the_week_before() {
        // Two hours after the reset with 5% gone: run on around the clock
        // that's 60% a day, out on day two. The week before used 70% in its
        // seven days: 10% a day.
        let now = at(12, 0);
        let start = now - 2 * HOUR;
        let w = weekly(95., start + 7 * DAY);
        let samples = [
            Sample {
                at: start - 3 * DAY,
                remaining: 60.,
            },
            Sample {
                at: start - 60_000,
                remaining: 30.,
            },
            Sample {
                at: start + HOUR,
                remaining: 97.,
            },
        ];
        let pace = Pace::of(&w, &samples, now).unwrap();
        assert!((pace.rate - 10.).abs() < 0.01);
        assert!(pace.runs_out_at.is_none());
        // No week before: too early to say.
        assert!(Pace::of(&w, &[], now).is_none());
        // Half a day in, the week's own readings take over again: 97% to
        // 95% over 12 hours.
        let later = start + 13 * HOUR;
        assert!((Pace::of(&w, &samples, later).unwrap().rate - 4.).abs() < 0.01);
    }

    #[test]
    fn an_early_refill_does_not_erase_previous_week_pace() {
        let now = at(12, 0);
        let start = now - 9 * HOUR;
        let window = weekly(65., start + WEEK);
        let samples = [
            Sample {
                at: start - DAY,
                remaining: 43.,
            },
            Sample {
                at: start - 20 * HOUR,
                remaining: 100.,
            },
            Sample {
                at: start - HOUR,
                remaining: 62.,
            },
            Sample {
                at: start - 30 * 60_000,
                remaining: 100.,
            },
        ];
        let pace = Pace::of(&window, &samples, now).unwrap();
        assert!((pace.rate - 48.).abs() < 0.01);
        assert_eq!(pace.runs_out_at, Some(now + 32 * HOUR + 30 * 60_000));

        let meter = Meter::new(&window, &samples, None, false, now, &zone());
        assert!((meter.pace.unwrap().rate - 48.).abs() < 0.01);
        assert_eq!(
            meter.burn_chart(now, &zone()).ahead.last(),
            Some(&Sample {
                at: now + 32 * HOUR + 30 * 60_000,
                remaining: 0.,
            })
        );
    }

    #[test]
    fn fables_own_week_goes_like_a_week_but_never_says_going_spare() {
        let z = zone();
        let now = at(12, 0);
        let fable = window("weekly_model", "Weekly Fable", 30., Some(now + 84 * HOUR));
        let pace = Pace::of(&fable, &[], now).unwrap();
        assert!((pace.rate - 20.).abs() < 0.01);
        assert_eq!(pace.rate_text("weekly_model"), "20% a day");
        assert_eq!(
            verdict(&fable, Some(&pace), false, now, &z).map(|v| v.tone),
            Some(Tone::Short)
        );
        // Untouched: most logins never run out of Fable, so "100% will go
        // unused" on each would be noise. Just when it resets.
        let untouched = window("weekly_model", "Weekly Fable", 100., Some(now + 5 * DAY));
        let v = verdict(
            &untouched,
            Pace::of(&untouched, &[], now).as_ref(),
            false,
            now,
            &z,
        )
        .unwrap();
        assert_eq!((v.tone, v.text.as_str()), (Tone::Fine, "Resets Tue 12 pm"));
    }

    #[test]
    fn a_models_weeks_readings_are_found_by_title() {
        let s = Stats::decode(&json!({ "ready": true, "tokens": [], "limits": [
            { "accountId": "a", "kind": "weekly", "samples": [[1793000000000u64, 50]] },
            { "accountId": "a", "kind": "weekly_model", "title": "Weekly Opus", "samples": [[1793000000000u64, 80]] },
            { "accountId": "a", "kind": "weekly_model", "title": "Weekly Fable", "samples": [[1793000000000u64, 70]] }
        ]}));
        assert_eq!(s.samples("a", "weekly", None)[0].remaining, 50.);
        assert_eq!(
            s.samples("a", "weekly_model", Some("Weekly Fable"))[0].remaining,
            70.
        );
        assert!(s
            .samples("a", "weekly_model", Some("Weekly Sonnet"))
            .is_empty());
    }

    #[test]
    fn a_five_hour_pace_is_per_hour_and_needs_some_time() {
        let now = at(12, 0);
        let pace = Pace::of(
            &window("five_hour", "5-hour", 40., Some(now + 3 * HOUR)),
            &[],
            now,
        )
        .unwrap();
        assert!((pace.rate - 30.).abs() < 0.01);
        assert!((pace.runs_out_at.unwrap() - (now + 80 * 60_000)).abs() < 1000);
        assert_eq!(pace.rate_text("five_hour"), "30% an hour");
        assert_eq!(
            Pace::of(
                &window("five_hour", "5-hour", 99., Some(now + 5 * HOUR - 60_000)),
                &[],
                now
            ),
            None,
            "a minute in is too early to say"
        );
        assert_eq!(
            Pace::of(&window("weekly", "Weekly", 50., None), &[], now),
            None,
            "no reset, no pace"
        );
    }

    #[test]
    fn running_out_says_how_long_before_the_reset() {
        // 20% a day with 30% left: out in 1.5 days, 2 days before the reset.
        let now = at(12, 0);
        let w = weekly(30., now + 84 * HOUR);
        let v = verdict(&w, Pace::of(&w, &[], now).as_ref(), false, now, &zone()).unwrap();
        assert_eq!(
            (v.tone, v.text.as_str()),
            (Tone::Short, "Runs out 2 days early")
        );

        // Without a reset timestamp, fall back to the run-out day without minutes.
        let no_reset = window("weekly", "Weekly", 30., None);
        let pace = Pace {
            rate: 20.,
            runs_out_at: Some(now + 36 * HOUR),
            left_at_reset: None,
            weekends: None,
        };
        let v = verdict(&no_reset, Some(&pace), false, now, &zone()).unwrap();
        assert_eq!((v.tone, v.text.as_str()), (Tone::Short, "Runs out Sat"));
    }

    #[test]
    fn a_week_with_lots_left_over_says_it_will_go_unused() {
        let now = at(12, 0);
        let w = weekly(80., now + 5 * DAY);
        let v = verdict(&w, Pace::of(&w, &[], now).as_ref(), false, now, &zone()).unwrap();
        assert_eq!(
            (v.tone, v.text.as_str()),
            (Tone::Spare, "About 30% unused, resets Tue")
        );
    }

    #[test]
    fn a_week_about_right_is_on_track() {
        // 5 days in with 35% left: 13% a day, about 9% left at the reset.
        let now = at(12, 0);
        let w = weekly(35., now + 2 * DAY);
        let v = verdict(&w, Pace::of(&w, &[], now).as_ref(), false, now, &zone()).unwrap();
        assert_eq!(
            (v.tone, v.text.as_str()),
            (Tone::Fine, "On track, lasts till Sat")
        );
    }

    #[test]
    fn a_five_hour_window_with_room_just_says_when_it_resets() {
        let z = zone();
        let now = at(12, 0);
        let w = window("five_hour", "5-hour", 90., Some(now + 2 * HOUR));
        assert_eq!(
            verdict(&w, Pace::of(&w, &[], now).as_ref(), false, now, &z),
            Some(Verdict {
                text: "Resets 2 pm".into(),
                tone: Tone::Fine
            })
        );
        let used = window("five_hour", "5-hour", 0., Some(now + 2 * HOUR));
        assert_eq!(
            verdict(&used, None, false, now, &z),
            Some(Verdict {
                text: "Used up, back 2 pm".into(),
                tone: Tone::Out
            })
        );
    }

    #[test]
    fn old_numbers_dont_guess_at_the_pace() {
        let now = at(12, 0);
        let w = weekly(30., now + 84 * HOUR);
        assert_eq!(
            verdict(&w, Pace::of(&w, &[], now).as_ref(), true, now, &zone()),
            Some(Verdict {
                text: "Resets Mon 12 am".into(),
                tone: Tone::Fine
            })
        );
    }

    #[test]
    fn gaps_read_roughly() {
        assert_eq!(gap(2.1 * 86400.), "2 days");
        assert_eq!(gap(30. * 3600.), "1 day");
        assert_eq!(gap(5.2 * 3600.), "5 hours");
        assert_eq!(gap(70. * 60.), "1 hour");
        assert_eq!(gap(40. * 60.), "40 min");
    }

    #[test]
    fn the_rolling_week_keeps_last_week_and_breaks_at_the_reset() {
        // Last week ran down to 5% and reset 20 hours ago; the new week
        // hasn't been touched, so there's no reset time yet.
        let now = at(12, 0);
        let h = |n: i64| now + n * HOUR;
        let samples = [
            Sample {
                at: h(-200),
                remaining: 90.,
            }, // over a week ago
            Sample {
                at: h(-150),
                remaining: 60.,
            },
            Sample {
                at: h(-30),
                remaining: 5.,
            },
            Sample {
                at: h(-19),
                remaining: 100.,
            },
            Sample {
                at: h(-2),
                remaining: 100.,
            },
        ];
        let r = runs(&samples, 100., None, now);
        assert_eq!(
            r.iter()
                .map(|run| run.iter().map(|s| s.remaining).collect::<Vec<_>>())
                .collect::<Vec<_>>(),
            vec![vec![60., 5.], vec![100., 100., 100.]]
        );
        assert_eq!(r.last().and_then(|run| run.last()).map(|s| s.at), Some(now));
    }

    #[test]
    fn the_rolling_week_starts_the_current_week_full() {
        // The week began 30 hours ago: full there whatever the readings
        // around it, and a small rise in it (a revised reading) stays joined.
        let now = at(12, 0);
        let h = |n: i64| now + n * HOUR;
        let samples = [
            Sample {
                at: h(-40),
                remaining: 97.,
            },
            Sample {
                at: h(-20),
                remaining: 90.,
            },
            Sample {
                at: h(-10),
                remaining: 92.,
            },
        ];
        let r = runs(&samples, 85., Some(h(-30)), now);
        assert_eq!(
            r.iter()
                .map(|run| run.iter().map(|s| s.remaining).collect::<Vec<_>>())
                .collect::<Vec<_>>(),
            vec![vec![97.], vec![100., 90., 92., 85.]]
        );
        assert_eq!(r[1][0].at, h(-30));
    }

    #[test]
    fn the_rolling_weeks_day_lines_are_midnights() {
        let now = at(12, 0);
        let lines = midnights(now - 7 * DAY, now, &zone());
        assert_eq!(lines.len(), 7);
        assert!(lines.iter().all(|m| zone()
            .timestamp_millis_opt(*m)
            .unwrap()
            .format("%H:%M")
            .to_string()
            == "00:00"));
    }

    // ---- Ported from the Swift app's UsageGroupsTests and AccountUsageTests ----

    #[test]
    fn groups_by_pool_then_provider_in_the_pools_order() {
        let accounts = [
            login("c1", "claude", Some(90.), 80., false, None),
            login("c2", "claude", Some(50.), 40., false, None),
            login("x1", "codex", None, 70., false, None),
            login("c3", "claude", None, 10., false, None),
        ];
        let pools = [
            pool("mixed", "Mixed", &["x1", "c2"]),
            pool("claude", "Claude", &["c1", "c2"]),
        ];
        let g = groups(&pools, &accounts);
        assert_eq!(
            g.iter().map(|g| g.title.as_str()).collect::<Vec<_>>(),
            vec!["Mixed", "Claude", "Not in a pool"]
        );
        // The pool's order decides which provider comes first.
        assert_eq!(
            g[0].providers
                .iter()
                .map(|p| p.provider.as_str())
                .collect::<Vec<_>>(),
            vec!["codex", "claude"]
        );
        assert_eq!(
            g[1].accounts()
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec!["c1", "c2"]
        );
        assert_eq!(
            g[2].accounts()
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec!["c3"]
        );
    }

    #[test]
    fn without_pools_each_provider_is_a_group_claude_first() {
        let accounts = [
            login("x1", "codex", None, 70., false, None),
            login("c1", "claude", None, 80., false, None),
        ];
        let g = groups(&[], &accounts);
        assert_eq!(
            g.iter().map(|g| g.title.as_str()).collect::<Vec<_>>(),
            vec!["Claude", "Codex"]
        );
        assert!(g[0].pool.is_none());
        let gone = [pool("gone", "Gone", &["nobody"])];
        assert_eq!(
            groups(&gone, &accounts[1..])
                .iter()
                .map(|g| g.title.as_str())
                .collect::<Vec<_>>(),
            vec!["Not in a pool"],
            "a pool with no logins here is left out"
        );
    }

    #[test]
    fn the_usage_tooltip_averages_each_providers_logins() {
        let accounts = [
            login("c1", "claude", Some(94.), 93., false, None),
            login("c2", "claude", Some(100.), 16., false, None),
            login("x1", "codex", None, 79., false, None),
        ];
        let pools = [
            pool("claude", "Claude", &["c1", "c2"]),
            pool("codex", "Codex", &["x1"]),
        ];
        assert_eq!(
            icon_tooltip(&groups(&pools, &accounts), at_on(28, 10, 0), &zone()),
            "Usage\nClaude: 55% left (2 of 2 ready)\nCodex: 79% left"
        );
    }

    #[test]
    fn the_usage_tooltip_says_when_a_pool_at_its_limit_comes_back() {
        let accounts = [
            login("c1", "claude", Some(0.), 50., true, Some(at_on(28, 13, 26))),
            login("c2", "claude", Some(0.), 40., true, Some(at_on(28, 12, 56))),
        ];
        let pools = [pool("claude", "Claude", &["c1", "c2"])];
        assert_eq!(
            icon_tooltip(&groups(&pools, &accounts), at_on(28, 10, 0), &zone()),
            "Usage\nClaude: 0% now, back 12:56 pm (45% this week) (0 of 2 ready)"
        );
    }

    fn reading(read_at: i64, stale: bool, source: &str) -> Account {
        Account {
            id: format!("a{read_at}{stale}"),
            usage: Some(
                json!({ "windows": [], "readAt": iso_time(read_at), "source": source, "stale": stale }),
            ),
            ..Default::default()
        }
    }

    #[test]
    fn the_source_line_says_where_the_numbers_came_from() {
        let z = zone();
        let now = at_on(27, 10, 0);
        assert_eq!(
            source_line(
                &[
                    reading(at_on(27, 7, 15), false, "tokenStats"),
                    reading(at_on(27, 6, 2), false, "tokenStats")
                ],
                now,
                &z
            )
            .as_deref(),
            Some("Usage from Token Stats at 7:15 am")
        );
        assert_eq!(
            source_line(&[reading(at_on(27, 6, 2), true, "tokenStats")], now, &z).as_deref(),
            Some("Token Stats hasn't updated since 6:02 am")
        );
        // One fresh reading is enough for "from Token Stats".
        assert_eq!(
            source_line(
                &[
                    reading(at_on(27, 6, 2), true, "tokenStats"),
                    reading(at_on(27, 7, 15), false, "tokenStats")
                ],
                now,
                &z
            )
            .as_deref(),
            Some("Usage from Token Stats at 7:15 am")
        );
        assert_eq!(
            source_line(&[reading(at_on(27, 9, 0), false, "live")], now, &z),
            None
        );
        assert_eq!(source_line(&[], now, &z), None);
    }

    #[test]
    fn extra_windows_leave_out_the_main_ones() {
        let u = Usage {
            windows: vec![
                window("five_hour", "5-hour", 89., None),
                window("weekly_model", "Weekly Fable", 71., None),
                window("weekly", "Weekly", 78., None),
            ],
            ..Default::default()
        };
        assert_eq!(
            main_windows(&u)
                .iter()
                .map(|w| w.kind.as_str())
                .collect::<Vec<_>>(),
            vec!["five_hour", "weekly"]
        );
        assert_eq!(
            extra_windows(&u)
                .iter()
                .map(|w| w.title.as_str())
                .collect::<Vec<_>>(),
            vec!["Weekly Fable"]
        );
        assert_eq!(room(&u), Some(78.));
    }

    #[test]
    fn antigravity_quota_groups_have_independent_meters_and_history() {
        let now = at(12, 0);
        let windows = vec![
            window(
                "model_five_hour",
                "Gemini Models · 5h",
                90.,
                Some(now + 3 * HOUR),
            ),
            window(
                "model_weekly",
                "Gemini Models · week",
                70.,
                Some(now + 5 * DAY),
            ),
            window(
                "model_five_hour",
                "Claude and GPT models · 5h",
                35.,
                Some(now + 3 * HOUR),
            ),
            window(
                "model_weekly",
                "Claude and GPT models · week",
                20.,
                Some(now + 5 * DAY),
            ),
            window(
                "model_weekly",
                "Gemini 4 Argon · week",
                100.,
                Some(now + 5 * DAY),
            ),
        ];
        let u = Usage {
            windows: windows.clone(),
            source: "live".into(),
            ..Default::default()
        };
        assert_eq!(main_windows(&u).len(), 5);
        assert!(extra_windows(&u).is_empty());
        assert!(extra_lines(&u, None, now, &zone()).is_empty());
        assert_eq!(
            room(&u),
            None,
            "a model-specific limit does not block the whole account"
        );
        let stats = Stats::decode(&json!({ "ready": true, "limits": [
            { "accountId": "antigravity-main", "kind": "model_five_hour", "title": "Gemini Models · 5h", "samples": [[now - HOUR, 95]] },
            { "accountId": "antigravity-main", "kind": "model_five_hour", "title": "Claude and GPT models · 5h", "samples": [[now - HOUR, 40]] },
            { "accountId": "antigravity-main", "kind": "model_weekly", "title": "Gemini Models · week", "samples": [[now - DAY, 80]] },
        ] }));
        assert_eq!(
            stats.samples(
                "antigravity-main",
                "model_five_hour",
                Some("Gemini Models · 5h")
            )[0]
            .remaining,
            95.
        );
        assert_eq!(
            stats.samples(
                "antigravity-main",
                "model_five_hour",
                Some("Claude and GPT models · 5h")
            )[0]
            .remaining,
            40.
        );
        assert!(stats
            .samples(
                "antigravity-main",
                "model_weekly",
                Some("Gemini 4 Argon · week")
            )
            .is_empty());
        let account = Account {
            id: "antigravity-main".into(),
            provider: "antigravity".into(),
            title: "Antigravity".into(),
            usage: Some(json!({ "windows": windows.iter().map(|w| json!({
                "kind": w.kind, "title": w.title, "remainingPercent": w.remaining,
                "resetsAt": w.resets_at.map(iso_time),
            })).collect::<Vec<_>>() })),
            ..Default::default()
        };
        let row = login_row(
            (&account, None),
            "Antigravity",
            None,
            Some(&stats),
            false,
            now,
            &zone(),
        );
        assert_eq!(
            row.meters.len(),
            5,
            "Antigravity quotas are visible with Claude model weeks hidden"
        );
        assert!(row.meters[1].is_week());
        assert!(!row.meters[0].is_week());
        assert_eq!(row.meters[0].samples[0].remaining, 95.);
        assert_eq!(row.meters[2].samples[0].remaining, 40.);
        assert_eq!(
            row.meters[0]
                .pace
                .as_ref()
                .unwrap()
                .rate_text("model_five_hour"),
            "5% an hour"
        );
        assert_eq!(row.status, None);
        assert!(row.more.is_empty());
    }

    #[test]
    fn a_notice_several_logins_share_is_said_once() {
        let with = |id: &str, notice: Option<&str>| Account {
            id: id.into(),
            usage: Some(json!({ "windows": [], "notice": notice })),
            ..Default::default()
        };
        let couldnt = "Couldn't check usage just now, so these are from 1:19 pm.";
        let accounts = [
            with("claude-main", Some(couldnt)),
            with(
                "claude-1",
                Some(&format!("{couldnt} · $48.85 extra usage spent")),
            ),
            with("claude-3", Some(couldnt)),
            with(
                "codex-main",
                Some("64,390 credits · 2 limit resets available"),
            ),
            with("claude-4", None),
        ];
        let (shared, own) = notices(&accounts);
        assert_eq!(shared.as_deref(), Some(couldnt));
        assert_eq!(
            own,
            HashMap::from([
                (
                    "claude-1".to_string(),
                    "$48.85 extra usage spent".to_string()
                ),
                (
                    "codex-main".to_string(),
                    "64,390 credits · 2 limit resets available".to_string()
                )
            ])
        );
        // One login's notice stays its own.
        let (shared, own) = notices(&[with("codex-main", Some("64,390 credits"))]);
        assert_eq!(
            (shared, own.get("codex-main").map(String::as_str)),
            (None, Some("64,390 credits"))
        );
    }

    #[test]
    fn credits_show_once() {
        let z = zone();
        let mut w = window("weekly", "Weekly", 93., None);
        w.detail = Some("64,390 credits".into());
        assert_eq!(
            window_line(
                &w,
                at(10, 0),
                &z,
                Some("64,390 credits · 2 limit resets available")
            ),
            "93% left"
        );
        assert_eq!(
            window_line(&w, at(10, 0), &z, None),
            "93% left (64,390 credits)"
        );
    }

    #[test]
    fn the_extra_lines_keep_only_what_decides_something() {
        let z = zone();
        let now = at_on(27, 10, 0);
        let usage_of = |five: Option<f64>, week: f64, weekly_reset: Option<i64>| {
            let mut windows = vec![];
            if let Some(five) = five {
                windows.push(window("five_hour", "5-hour", five, None));
            }
            windows.push(window("weekly", "Weekly", week, weekly_reset));
            Usage {
                windows,
                ..Default::default()
            }
        };
        // Alex's main login: Fable's own week has a meter, not a line; the
        // allowance and the spend are one line.
        let mut gmail = usage_of(Some(90.), 16., Some(at_on(30, 1, 0)));
        gmail.windows.push(window(
            "weekly_model",
            "Weekly Fable",
            96.,
            Some(at_on(30, 1, 0)),
        ));
        gmail.windows.push(Window {
            detail: Some("$132.79 left".into()),
            ..window(
                "allowance",
                "$250 allowance",
                53.1,
                Some(at_on(30, 8, 0) + 5 * DAY),
            )
        });
        assert_eq!(
            extra_lines(&gmail, Some("$48.85 extra usage spent"), now, &z),
            vec!["$48.85 extra usage spent · $250 allowance: $132.79 left"]
        );
        // A model's own week has its own meter, so it's never a line here,
        // however tight.
        let mut tight = usage_of(Some(90.), 60., None);
        tight.windows.push(window(
            "weekly_model",
            "Weekly Fable",
            5.,
            Some(at_on(29, 13, 0)),
        ));
        assert!(extra_lines(&tight, None, now, &z).is_empty());
        assert_eq!(
            model_weeks(&tight)
                .iter()
                .map(|w| w.title.as_str())
                .collect::<Vec<_>>(),
            vec!["Weekly Fable"]
        );
        // A bare bucket tighter than the main windows still is.
        let mut codex_tight = usage_of(None, 60., None);
        codex_tight
            .windows
            .push(window("other", "GPT-6.1-Sol", 5., None));
        assert_eq!(
            extra_lines(&codex_tight, None, now, &z),
            vec!["GPT-6.1-Sol 5% left"]
        );
        // Codex's credits come in the notice; a window repeating them doesn't
        // say them again.
        let mut codex = usage_of(None, 89., None);
        codex.windows.push(Window {
            detail: Some("64,390 credits".into()),
            ..window("other", "Credits", 100., None)
        });
        assert_eq!(
            extra_lines(
                &codex,
                Some("64,390 credits · 2 limit resets available"),
                now,
                &z
            ),
            vec!["64,390 credits · 2 limit resets available"]
        );
    }

    // ---- The panel's own pieces ----

    #[test]
    fn usage_is_read_as_the_swift_app_reads_it() {
        let u = Usage::decode(&json!({ "windows": [
            { "kind": "weekly", "title": "Weekly", "remainingPercent": 130 },
            { "kind": "five_hour", "remainingPercent": 50, "resetsAt": "2026-11-11T05:00:00.000Z" },
            { "kind": "other", "title": "No number" }
        ], "stale": true }))
        .unwrap();
        assert_eq!(
            u.windows.len(),
            2,
            "a window with no percentage is left out"
        );
        assert_eq!(u.windows[0].remaining, 100.);
        assert_eq!(
            u.windows[1].title, "five_hour",
            "the kind stands in for a missing title"
        );
        assert_eq!(u.source, "tokenStats");
        assert!(u.stale && !u.blocked);
        assert_eq!(Usage::decode(&json!("nonsense")), None);
        assert_eq!(tightest(&u).map(|w| w.kind.as_str()), Some("five_hour"));
    }

    /// Alex's logins, much as the mock runner has them.
    fn logins() -> RunnerLogins {
        RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "claude-main", "provider": "claude", "email": "alex@example.com", "plan": "Max", "usage": {
                    "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 78 }, { "kind": "weekly_model", "title": "Weekly Fable", "remainingPercent": 71 }],
                    "readAt": iso_time(at(11, 15)), "notice": "Couldn't check usage just now. · $48.85 extra usage spent" } },
                { "id": "claude-2", "provider": "claude", "email": "work@example.com", "note": "Work only", "usage": {
                    "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 95 }, { "kind": "weekly", "title": "Weekly", "remainingPercent": 100 }],
                    "notice": "Couldn't check usage just now." } },
                { "id": "claude-4", "provider": "claude", "email": "alex+4@example.com", "usage": { "blocked": true,
                    "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 0, "resetsAt": iso_time(at(15, 40)) }, { "kind": "weekly", "title": "Weekly", "remainingPercent": 31 }] } },
                { "id": "codex-main", "provider": "codex", "title": "Codex · alex@example.com", "email": "alex@example.com", "usage": { "source": "live",
                    "notice": "64,390 credits · 2 limit resets available",
                    "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 64, "detail": "64,390 credits" }, { "kind": "other", "title": "GPT-6.1-Sol", "remainingPercent": 82 }] } },
                { "id": "new", "provider": "claude", "email": "new@example.com" }
            ],
            "pools": [
                { "id": "claude", "title": "Claude", "accountIds": ["claude-main", "claude-4"] },
                { "id": "mixed", "title": "Personal", "icon": "hammer", "accountIds": ["codex-main", "claude-main"] },
                { "id": "weekends", "title": "Weekends", "accountIds": ["claude-4"] },
                { "id": "gone", "title": "Gone", "accountIds": ["nobody"] }
            ]
        }))
    }

    #[test]
    fn the_icons_tooltip_groups_provider_averages_by_pool() {
        let l = logins();
        let tip = icon_tooltip(&groups(&l.pools, &l.accounts), at(13, 0), &zone());
        assert_eq!(tip, "Usage\nClaude: 39% left (1 of 2 ready, next back 3:40 pm)\nPersonal pool\nCodex: 64% left\nClaude: 78% left\nWeekends pool\nClaude: 0% now, back 3:40 pm (31% this week)\nNot in a pool\nClaude: 48% left (1 of 2 ready, 1 usage unknown)");
        assert_eq!(pool_symbol(&l.pools[0], &l.accounts), "sparkle");
        assert_eq!(pool_symbol(&l.pools[1], &l.accounts), "hammer");
    }

    #[test]
    fn the_pot_fills_to_the_room_and_refills_only_on_a_reset() {
        let l = logins();
        assert_eq!(honey_level(usage(&l.accounts[0]).as_ref()), 0.78);
        assert_eq!(
            honey_level(usage(&l.accounts[2]).as_ref()),
            0.,
            "at its limit"
        );
        assert_eq!(honey_level(None), 0.);
        assert!(refilled(0.4, 1., true));
        assert!(
            !refilled(0.4, 1., false),
            "a change of login isn't a refill"
        );
        assert!(
            !refilled(0.9, 0.95, true),
            "nor is a little room coming back"
        );
    }

    #[test]
    fn each_login_keeps_its_colour() {
        let l = logins();
        assert_eq!(
            login_colour("claude-main", &l.accounts, true),
            Some(0x3987E5)
        );
        assert_eq!(login_colour("claude-2", &l.accounts, false), Some(0xEB6834));
        assert_eq!(login_colour("nobody", &l.accounts, false), None);
        assert_eq!(login_label("claude-main", &l.accounts), "alex");
        assert_eq!(login_label("codex-main", &l.accounts), "Codex");
    }

    #[test]
    fn the_cards_say_what_each_login_has_left() {
        let l = logins();
        let z = zone();
        let now = at(13, 0);
        let c = cards(&l.pools, &l.accounts, None, true, now, &z);
        assert_eq!(
            c.iter().map(|c| c.title.as_str()).collect::<Vec<_>>(),
            vec!["Claude", "Personal", "Weekends", "Not in a pool"]
        );
        let main = &c[0].sections[0].logins[0];
        assert_eq!(main.name, "alex@example.com");
        assert_eq!(main.tip, "alex@example.com, Max");
        assert_eq!(
            main.meters
                .iter()
                .map(|m| format!("{} {}", m.title, m.left))
                .collect::<Vec<_>>(),
            vec!["Weekly 78% left", "Weekly Fable 71% left"],
            "the model's own week under the main one"
        );
        assert_eq!(
            main.more,
            vec!["Numbers from 11:15 am", "$48.85 extra usage spent"],
            "a reading this old is dated; the shared part of the notice goes to the foot"
        );
        assert!(!main.dot, "no colours before the stats");
        let blocked = &c[0].sections[0].logins[1];
        assert_eq!(blocked.status, Some(LoginStatus::LimitReached));
        assert_eq!(
            blocked.meters[0].verdict.as_ref().map(|v| v.text.as_str()),
            Some("Used up, back 3:40 pm")
        );
        assert!(blocked.meters[0].short);
        // The mixed pool names its providers.
        assert_eq!(
            c[1].sections
                .iter()
                .map(|s| s.title.clone())
                .collect::<Vec<_>>(),
            vec![Some("Codex".to_string()), Some("Claude".to_string())]
        );
        assert_eq!(c[0].sections[0].title, None);
        let codex = &c[1].sections[0].logins[0];
        assert_eq!(
            codex.more,
            vec!["64,390 credits · 2 limit resets available"],
            "the credits once, and the roomier bucket not at all"
        );
        assert_eq!(
            c[3].sections[0].logins[1].status,
            Some(LoginStatus::NothingKnown)
        );
        assert_eq!(
            (c[0].symbol.as_str(), c[3].symbol.as_str()),
            ("sparkle", "tray")
        );
        assert_eq!(
            footer(&l.accounts, now, &z).as_deref(),
            Some("Usage from Token Stats at 11:15 am. Couldn't check usage just now.")
        );
        assert!(!needs_newer_runner(&l.accounts));
        assert!(needs_newer_runner(&l.accounts[4..]));
    }

    #[test]
    fn a_token_login_says_until_when_and_its_warning_says_token() {
        let now = parse_ms("2026-11-17T01:00:00Z").unwrap();
        let account = |id: &str, made: Option<&str>, ends: Option<&str>| Account {
            id: id.into(),
            provider: "claude".into(),
            title: format!("{id}@example.com"),
            config_dir: format!("/tmp/{id}"),
            year_token: made.map(|m| crate::logins::YearToken {
                made_at: Some(m.into()),
            }),
            login_ends_at: ends.map(str::to_owned),
            ..Account::default()
        };
        let plain = row_for(account("claude-1", None, None), now);
        assert_eq!((plain.can_token, plain.year_token.as_deref()), (true, None));
        let token = row_for(
            account(
                "claude-4",
                Some("2026-11-17T00:00:00Z"),
                Some("2027-11-17T00:00:00Z"),
            ),
            now,
        );
        assert_eq!(
            token.year_token.as_deref(),
            Some("Year-long token until 17 Nov 2027")
        );
        assert_eq!(token.sign_in_ends, None);
        let late = row_for(
            account(
                "claude-4",
                Some("2025-11-18T00:00:00Z"),
                Some("2026-11-18T00:00:00Z"),
            ),
            now,
        );
        assert!(
            late.sign_in_ends
                .as_deref()
                .is_some_and(|w| w.starts_with("Token ends")),
            "{:?}",
            late.sign_in_ends
        );
        let codex = row_for(
            Account {
                provider: "codex".into(),
                ..account("codex-1", None, None)
            },
            now,
        );
        assert!(!codex.can_token);
    }

    /// Google's plan: the Gemini models' and the Claude and GPT models'
    /// limits are separate, so each gets a row of its own (Mike, 9 Dec 2026).
    #[test]
    fn a_gemini_logins_quotas_get_rows_of_their_own() {
        let now = at(13, 0);
        let gemini = Account {
            id: "antigravity-main".into(),
            provider: "antigravity".into(),
            title: "Gemini".into(),
            usage: Some(json!({ "windows": [
                { "kind": "five_hour", "title": "5-hour", "remainingPercent": 91 },
                { "kind": "weekly", "title": "Weekly", "remainingPercent": 9 },
                { "kind": "weekly_model", "title": "Weekly Claude and GPT", "remainingPercent": 100 },
                { "kind": "other", "title": "5-hour Claude and GPT", "remainingPercent": 0 },
            ] })),
            ..Default::default()
        };
        let accounts = [gemini];
        let rows = cards(&[], &accounts, None, true, now, &zone())
            .remove(0)
            .sections
            .remove(0)
            .logins;
        let seen: Vec<_> = rows
            .iter()
            .map(|r| (r.name.as_str(), r.part.as_deref(), r.ring, r.status))
            .collect();
        assert_eq!(
            seen,
            [
                ("Gemini models", Some("Gemini models"), Some(9.), None),
                (
                    "Claude and GPT models",
                    Some("Claude and GPT models"),
                    Some(100.),
                    Some(LoginStatus::LimitReached)
                ),
            ]
        );
        assert!(rows.iter().all(|r| r.id == "antigravity-main"));
        assert_eq!(
            rows[1].five_hour.as_ref().map(|c| c.text.as_str()),
            Some("5-hour 0%")
        );
        assert!(
            rows[1].more.is_empty(),
            "the other quota's windows aren't extra lines: {:?}",
            rows[1].more
        );

        // A Claude login's Weekly Fable counts against its week: one row.
        let mut claude = login("claude-1", "claude", Some(80.), 70., false, None);
        claude.usage = Some(json!({ "windows": [
            { "kind": "weekly", "title": "Weekly", "remainingPercent": 70 },
            { "kind": "weekly_model", "title": "Weekly Fable", "remainingPercent": 40 },
        ] }));
        assert!(quotas(&claude).is_empty());
        let row = row_for(claude, now);
        assert_eq!(row.part, None);
    }

    fn row_for(account: Account, now: i64) -> LoginRow {
        let accounts = [account];
        cards(&[], &accounts, None, true, now, &zone())
            .remove(0)
            .sections
            .remove(0)
            .logins
            .remove(0)
    }

    #[test]
    fn find_work_is_on_a_card_whose_week_will_go_unused() {
        let now = at(13, 0);
        let mut row = row_for(
            login("c1", "claude", Some(91.), 39., false, Some(at(15, 40))),
            now,
        );
        row.headline = Some(Verdict {
            text: "About 46% unused, resets Mon".into(),
            tone: Tone::Spare,
        });
        assert!(can_find_work(&row));
        row.status = Some(LoginStatus::SignedOut);
        assert!(!can_find_work(&row), "nothing can run on it");
        row.status = None;
        row.headline = Some(Verdict {
            text: "On track, lasts till Mon".into(),
            tone: Tone::Fine,
        });
        assert!(!can_find_work(&row));
    }

    #[test]
    fn each_login_card_has_one_line_and_a_ring() {
        let now = at(13, 0);
        let back = at(15, 40);
        // Room in both: the week's number in the ring, the 5-hour as a chip.
        let fine = row_for(
            login("c1", "claude", Some(91.), 39., false, Some(back)),
            now,
        );
        assert_eq!(fine.provider, "claude");
        assert_eq!(fine.ring, Some(39.));
        assert_eq!(
            fine.five_hour.as_ref().map(|c| (c.text.as_str(), c.tone)),
            Some(("5-hour 91%", Tone::Fine))
        );
        assert!(fine.unknown.is_none());
        // At its limit on the 5-hour: one red line saying when it's back, not
        // "Limit reached" over "Used up", with the 5-hour window's tooltip.
        let out = row_for(login("c2", "claude", Some(0.), 50., true, Some(back)), now);
        assert_eq!(
            out.headline,
            Some(Verdict {
                text: "Used up, back 3:40 pm".into(),
                tone: Tone::Out
            })
        );
        assert_eq!(
            out.headline_tip.as_deref(),
            Some(out.meters[0].tip.as_str()),
            "headline tip comes from the 5-hour meter that produced the verdict"
        );
        assert!(out
            .headline_tip
            .as_deref()
            .is_some_and(|t| t.starts_with("0% left, resets 3:40 pm")));
        assert_eq!(out.ring, Some(50.), "the ring stays the week's");
        assert_eq!(out.five_hour.as_ref().map(|c| c.tone), Some(Tone::Out));
        // Blocked with nothing saying when it's back.
        let blocked = row_for(login("c3", "claude", Some(30.), 50., true, None), now);
        assert_eq!(
            blocked.headline,
            Some(Verdict {
                text: "Limit reached".into(),
                tone: Tone::Out
            })
        );
        assert_eq!(blocked.headline_tip, None);
        // A week used up rings red at 0.
        let mut week_out = login("c4", "codex", None, 0., true, None);
        week_out.usage = Some(
            json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 0, "resetsAt": iso_time(back) }], "blocked": true }),
        );
        let week_out = row_for(week_out, now);
        assert_eq!(week_out.ring, Some(0.));
        assert_eq!(
            week_out.headline.as_ref().map(|v| v.text.as_str()),
            Some("Used up, back 3:40 pm")
        );
        assert!(week_out.five_hour.is_none());
    }

    #[test]
    fn a_login_with_no_reading_says_why() {
        let now = at(13, 0);
        let bare = |id: &str, provider: &str| Account {
            id: id.into(),
            provider: provider.into(),
            title: id.into(),
            ..Default::default()
        };
        let grok = row_for(bare("grok-main", "grok"), now);
        assert_eq!(grok.ring, None);
        assert_eq!(grok.headline, None);
        assert_eq!(
            grok.unknown.as_ref().map(|u| u.text.as_str()),
            Some("Not read yet")
        );
        assert_eq!(
            row_for(bare("oc", "opencode"), now).unknown.map(|u| u.text),
            Some("Pay as you go, no weekly limit".into())
        );
        assert_eq!(
            row_for(bare("cursor-main", "cursor"), now)
                .unknown
                .map(|u| u.text),
            Some("Needs a Cursor API key".into())
        );
        assert_eq!(
            row_for(bare("c9", "claude"), now).unknown.map(|u| u.text),
            Some("No turn has run on it yet".into())
        );
        assert_eq!(
            row_for(bare("x9", "codex"), now).unknown.map(|u| u.text),
            Some("No reading from Codex yet".into())
        );
        // A login that's signed out or ended says that instead.
        let mut gone = bare("c8", "claude");
        gone.signed_out = true;
        let gone = row_for(gone, now);
        assert!(gone.unknown.is_none());
        assert_eq!(gone.headline.map(|v| v.text), Some("Signed out".into()));
    }

    #[test]
    fn a_stale_login_says_since_when() {
        let mut l = logins();
        l.accounts[0].usage = Some(
            json!({ "stale": true, "readAt": iso_time(at(11, 55)), "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 40 }] }),
        );
        let c = cards(&l.pools, &l.accounts, None, true, at(13, 0), &zone());
        assert_eq!(
            c[0].sections[0].logins[0].more,
            vec!["Numbers from 11:55 am"]
        );
    }

    #[test]
    fn an_old_reading_says_since_when_even_when_not_stale() {
        let mut l = logins();
        l.accounts[0].usage = Some(
            json!({ "source": "live", "readAt": iso_time(at(11, 55)), "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 40 }] }),
        );
        let c = cards(&l.pools, &l.accounts, None, true, at(13, 0), &zone());
        assert_eq!(
            c[0].sections[0].logins[0].more,
            vec!["Numbers from 11:55 am"]
        );
    }

    #[test]
    fn a_fresh_reading_does_not_say_since_when() {
        let mut l = logins();
        l.accounts[0].usage = Some(
            json!({ "source": "live", "readAt": iso_time(at(12, 55)), "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 40 }] }),
        );
        let c = cards(&l.pools, &l.accounts, None, true, at(13, 0), &zone());
        assert!(
            !c[0].sections[0].logins[0]
                .more
                .iter()
                .any(|line| line.starts_with("Numbers from")),
            "a reading 5 minutes old gets no such line: {:?}",
            c[0].sections[0].logins[0].more
        );
    }

    #[test]
    fn when_shows_day_and_month_once_a_week_apart() {
        let now = at(13, 0);
        assert_eq!(when(now - 8 * DAY, now, &zone()), "21 Oct 1 pm");
    }

    #[test]
    fn the_settings_switch_hides_a_models_own_week() {
        let mut l = logins();
        assert_eq!(model_week_titles(&l.accounts), vec!["Weekly Fable"]);
        // A second login with the same model's week names it once.
        l.accounts[1].usage = Some(
            json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 90 }, { "kind": "weekly_model", "title": "Weekly Fable", "remainingPercent": 97 }] }),
        );
        let titles = model_week_titles(&l.accounts);
        assert_eq!(titles, vec!["Weekly Fable"]);
        assert_eq!(model_weeks_switch(&titles), "Show Weekly Fable");
        let on = cards(&l.pools, &l.accounts, None, true, at(13, 0), &zone());
        let off = cards(&l.pools, &l.accounts, None, false, at(13, 0), &zone());
        let main = &off[0].sections[0].logins[0];
        assert_eq!(on[0].sections[0].logins[0].meters.len(), 2);
        assert_eq!(
            main.meters
                .iter()
                .map(|m| m.title.as_str())
                .collect::<Vec<_>>(),
            vec!["Weekly"],
            "only the main windows"
        );
        assert_eq!(
            main.more, on[0].sections[0].logins[0].more,
            "and nothing else changes"
        );
        // No login with a model's own week: no switch to show.
        assert!(model_week_titles(&l.accounts[2..]).is_empty());
    }

    #[test]
    fn the_panels_menu_has_the_same_two_switches_as_settings() {
        let l = logins();
        let lines = settings_menu(&l.accounts, false, Some(true));
        assert_eq!(
            lines
                .iter()
                .map(|l| (l.setting, l.title.as_str(), l.on))
                .collect::<Vec<_>>(),
            vec![
                (PanelSetting::ModelWeeks, "Show Weekly Fable", false),
                (PanelSetting::SpareWeek, SPARE_WEEK_SWITCH, true),
            ]
        );
        // No login with a model's own week, and a runner from before the
        // nudge: nothing to set, so no menu.
        assert!(settings_menu(&l.accounts[2..], true, None).is_empty());
        let nudge_only = settings_menu(&l.accounts[2..], true, Some(false));
        assert_eq!(nudge_only.len(), 1);
        assert_eq!(nudge_only[0].setting, PanelSetting::SpareWeek);
        assert!(!nudge_only[0].on);
    }

    #[test]
    fn the_tiles_say_today_the_last_hour_and_the_week() {
        let z = zone();
        let l = logins();
        let now = at(14, 30);
        let s = stats(vec![(
            "claude-main",
            vec![
                hour_of(at_on(26, 0, 0), 7_000_000),
                hour_of(at(9, 0), 2_000_000),
                hour_of(at(14, 0), 500_000),
            ],
        )]);
        let t = tiles(&s, &l.accounts, Range::Today, now, &z);
        assert_eq!(
            t.iter()
                .map(|t| (t.title, t.value.as_str()))
                .collect::<Vec<_>>(),
            vec![("Today", "2.5M"), ("Last hour", "500k"), ("7 days", "9.5M")]
        );
        assert_eq!(t[0].detail, None, "no usual day without a week of stats");
        assert_eq!(t[1].detail.as_deref(), Some("172k/h today"));
        assert_eq!(t[2].detail.as_deref(), Some("1.4M a day"));
        // The third follows the chart's range; today's has its own tile.
        let titles = |r| tiles(&s, &l.accounts, r, now, &z)[2].title;
        assert_eq!(titles(Range::Week), "7 days");
        assert_eq!(titles(Range::Month), "30 days");
        assert_eq!(titles(Range::Quarter), "90 days");
        let month = tiles(&s, &l.accounts, Range::Month, now, &z);
        assert_eq!(month[2].value, "9.5M");
        assert_eq!(month[2].detail.as_deref(), Some("317k a day"));
        assert_eq!(
            t[1].tip,
            "Tokens in the last 60 minutes, across every login. Today has averaged 172k an hour."
        );
    }

    #[test]
    fn the_chart_says_its_range_and_marks() {
        let z = zone();
        let now = at(14, 30);
        let l = logins();
        let s = stats(vec![
            ("claude-main", vec![hour_of(at(9, 0), 72_000_000)]),
            ("claude-2", vec![hour_of(at_on(26, 0, 0), 10)]),
        ]);
        let today_chart = chart(&s, &l.accounts, Range::Today, now, &z);
        assert_eq!(today_chart.title, "Tokens by hour");
        assert_eq!(
            today_chart
                .ticks
                .iter()
                .map(|(_, w)| w.as_str())
                .collect::<Vec<_>>(),
            vec!["12 am", "6 am", "12 pm", "6 pm"]
        );
        assert_eq!(today_chart.slots.len(), 24);
        assert_eq!(
            today_chart.spending,
            vec!["claude-main".to_string()],
            "claude-2 spent nothing today"
        );
        assert_eq!(
            today_chart.value_ticks,
            vec![0, 50_000_000, 100_000_000],
            "a 72M bar under a 100M top, as the Swift chart has it"
        );
        assert_eq!(today_chart.slot_at(at(9, 40)), Some(at(9, 0)));
        assert_eq!(today_chart.now, Some(now));
        assert_eq!(today_chart.slot_words(at(13, 0), now, &z), "1 pm");
        let week = chart(&s, &l.accounts, Range::Week, now, &z);
        assert_eq!(week.title, "Tokens by day");
        assert_eq!(
            week.ticks.first().map(|(_, w)| w.as_str()),
            Some("Fri"),
            "six days before a Thursday"
        );
        assert_eq!(week.ticks.last().map(|(_, w)| w.as_str()), Some("Today"));
        assert_eq!(
            week.spending,
            vec!["claude-main".to_string(), "claude-2".to_string()],
            "in the logins' own order"
        );
        assert_eq!(week.now, None);
        let empty = chart(&Stats::default(), &l.accounts, Range::Today, now, &z);
        assert_eq!(empty.empty, Some("Reading the transcripts…"));
        assert_eq!(value_ticks(40_000_000, 3), vec![0, 20_000_000, 40_000_000]);
        assert_eq!(value_ticks(0, 3), vec![0]);
        assert_eq!(Range::from_name("week"), Some(Range::Week));
        let month = chart(&s, &l.accounts, Range::Month, now, &z);
        assert_eq!(month.title, "Tokens by day");
        assert_eq!(month.slots.len(), 30);
        assert_eq!(
            month.slots[0].0,
            at_on(30, 0, 0) - 30 * DAY,
            "the 30th of September"
        );
        assert_eq!(
            month
                .ticks
                .iter()
                .map(|(_, w)| w.as_str())
                .collect::<Vec<_>>(),
            vec!["30 Sep", "7 Oct", "14 Oct", "21 Oct"],
            "a date a week, none at the right edge"
        );
        assert_eq!(month.slot_words(at_on(26, 0, 0), now, &z), "Mon 26 Oct");
        assert_eq!(month.slot_words(at(0, 0), now, &z), "Today");
        let quarter = chart(&s, &l.accounts, Range::Quarter, now, &z);
        assert_eq!(quarter.title, "Tokens by week");
        assert_eq!(quarter.slots.len(), 13);
        assert_eq!(quarter.end, at_on(30, 0, 0), "to the end of today");
        assert_eq!(
            quarter
                .ticks
                .iter()
                .map(|(_, w)| w.as_str())
                .collect::<Vec<_>>(),
            vec!["31 Jul", "28 Aug", "25 Sep"]
        );
        let last = quarter.slots[12].0;
        assert_eq!(last, at_on(23, 0, 0));
        assert_eq!(
            quarter
                .bars_at(last)
                .iter()
                .map(|b| b.tokens)
                .collect::<Vec<_>>(),
            vec![10, 72_000_000],
            "both logins' days in this week, claude-2 then claude-main"
        );
        assert_eq!(quarter.slot_words(last, now, &z), "Week from 23 Oct");
        for r in Range::ALL {
            assert_eq!(Range::from_name(r.name()), Some(r));
        }
        assert_eq!(
            Range::Today.stats_days(),
            14,
            "two weeks for quiet weekends"
        );
        assert!(Range::Quarter.stats_days() * DAY >= now - quarter.start);
    }

    #[test]
    fn the_week_chart_runs_to_the_reset() {
        let z = zone();
        let now = at(12, 0);
        // Half gone three days in: runs out a day before the reset.
        let w = weekly(50., now + 4 * DAY);
        let last_week = [
            Sample {
                at: now - 6 * DAY,
                remaining: 70.,
            },
            Sample {
                at: now - 4 * DAY,
                remaining: 30.,
            },
        ];
        let meter = Meter::new(&w, &last_week, None, false, now, &z);
        assert_eq!(
            meter.verdict.as_ref().map(|v| v.text.as_str()),
            Some("Runs out 1 day early")
        );
        assert_eq!(
            meter.tip,
            "50% left, resets Mon 12 pm. Going at about 17% a day, so it runs out Sun 12 pm"
        );
        let c = meter.week_chart(now, &z);
        assert_eq!((c.from, c.to), (now - WEEK, now + 4 * DAY));
        assert!(c.short, "the dashed line is orange");
        let end = c.ahead.last().unwrap();
        assert!((end.at - (now + 3 * DAY)).abs() < 1000 && end.remaining == 0.);
        assert_eq!(
            c.runs.iter().map(Vec::len).collect::<Vec<_>>(),
            vec![2, 2],
            "last week, then this one from full"
        );
        assert_eq!(c.noons.first().map(|(_, d)| d.as_str()), Some("Fri"));
        assert_eq!(c.noons.len(), 10);
        // Old numbers draw no pace.
        let stale = Meter::new(&w, &last_week, None, true, now, &z).week_chart(now, &z);
        assert!(stale.ahead.is_empty() && stale.runs_out.is_none());
    }

    /// A reset years out (a provider's odd date) drew a day line and a label
    /// for every day to it, on every frame: the chart stops four weeks ahead.
    #[test]
    fn the_week_chart_stops_a_few_weeks_ahead() {
        let z = zone();
        let now = at(12, 0);
        let w = weekly(50., now + 26_000 * DAY);
        let c = Meter::new(&w, &[], None, false, now, &z).week_chart(now, &z);
        assert!(c.to <= now + 4 * WEEK);
        assert!(c.midnights.len() <= 40, "{}", c.midnights.len());
        assert!(c.noons.len() <= 40, "{}", c.noons.len());
    }

    #[test]
    fn the_last_days_readings_can_turn_spare_into_short() {
        let z = zone();
        let now = at(12, 0);
        // 80 left three days in is a quiet week, but 20 points in the last
        // 15 hours runs it out before the reset.
        let w = weekly(80., now + 4 * DAY);
        assert_eq!(
            verdict(&w, Pace::of(&w, &[], now).as_ref(), false, now, &z).map(|v| v.tone),
            Some(Tone::Spare)
        );
        let busy = [Sample {
            at: now - 15 * HOUR,
            remaining: 100.,
        }];
        let pace = Pace::of(&w, &busy, now).unwrap();
        assert_eq!(pace.rate_text("weekly"), "32% a day");
        assert_eq!(
            verdict(&w, Some(&pace), false, now, &z).map(|v| v.tone),
            Some(Tone::Short)
        );
    }

    #[test]
    fn the_lines_are_the_swift_apps() {
        let l = logins();
        let lines = lines(&l.pools, &l.accounts, None, at(13, 0), &zone());
        assert_eq!(&lines[..3], &["# Claude", "## Claude", "alex@example.com (Max): Weekly 78%, Weekly Fable 71% [Couldn't check usage just now. · $48.85 extra usage spent]"]);
        assert!(lines.contains(&"new@example.com: nothing known".to_string()));
        assert!(
            lines.contains(&"alex+4@example.com, limit reached: 5-hour 0%, Weekly 31%".to_string())
        );
        assert_eq!(
            lines.last().map(String::as_str),
            Some("Usage from Token Stats at 11:15 am")
        );
    }

    #[test]
    fn antigravity_five_hour_and_weekly_burn_charts_predict_reset_and_run_out() {
        let z = zone();
        let now = at(10, 0);
        // Antigravity Gemini 5-hour: started 2h ago at 100%, now 91%, resets in 3h (1 pm).
        let w5 = window(
            "model_five_hour",
            "Gemini Models · 5h",
            91.,
            Some(now + 3 * HOUR),
        );
        let samples5 = [
            Sample {
                at: now - 2 * HOUR,
                remaining: 100.,
            },
            Sample {
                at: now - HOUR,
                remaining: 95.5,
            },
        ];
        let m5 = Meter::new(&w5, &samples5, None, false, now, &z);
        assert!(m5.has_burn_chart(now));
        assert_eq!(m5.verdict.as_ref().map(|v| v.tone), Some(Tone::Spare));
        assert!(m5.verdict.as_ref().unwrap().text.contains("Lasts to 1 pm"));
        let b5 = m5.burn_chart(now, &z);
        assert!(b5.is_five_hour);
        assert!(!b5.short);
        assert_eq!(b5.ahead.len(), 2);
        assert!((b5.left_at_reset.unwrap() - 77.5).abs() < 0.5);

        // Codex / Claude five_hour window at 40% with fast burn predicts run-out before reset.
        let codex_five = window("five_hour", "5-hour", 40., Some(now + 3 * HOUR));
        let codex_samples = [
            Sample {
                at: now - 2 * HOUR,
                remaining: 100.,
            },
            Sample {
                at: now - HOUR,
                remaining: 70.,
            },
        ];
        let mf = Meter::new(&codex_five, &codex_samples, None, false, now, &z);
        assert!(mf.is_five_hour() && mf.has_burn_chart(now));
        assert_eq!(mf.verdict.as_ref().map(|v| v.tone), Some(Tone::Short));
        let bf = mf.burn_chart(now, &z);
        assert!(bf.is_five_hour && bf.short && bf.runs_out.is_some());
        assert_eq!(bf.ahead.len(), 2);

        // Fresh untouched 100% five_hour window with no samples, or only an old
        // sample outside the 5-hour chart span, or a zero-rate reset stays a compact bar.
        let fresh_five = window("five_hour", "5-hour", 100., None);
        let m_fresh = Meter::new(&fresh_five, &[], None, false, now, &z);
        assert!(m_fresh.is_five_hour());
        assert!(!m_fresh.show_five_hour_burn_chart(now) && !m_fresh.has_burn_chart(now));

        let old_sample = [Sample {
            at: now - 6 * HOUR,
            remaining: 40.,
        }];
        let m_old_only = Meter::new(&fresh_five, &old_sample, None, false, now, &z);
        assert!(!m_old_only.show_five_hour_burn_chart(now) && !m_old_only.has_burn_chart(now));

        let full_with_reset = window("five_hour", "5-hour", 100., Some(now + 4 * HOUR));
        let m_full_reset = Meter::new(&full_with_reset, &[], None, false, now, &z);
        assert!(!m_full_reset.show_five_hour_burn_chart(now));

        // Antigravity Gemini weekly: 97% left 2 days in, resets in 5 days -> ~90% goes unused.
        let ww = window(
            "model_weekly",
            "Gemini Models · week",
            97.,
            Some(now + 5 * DAY),
        );
        let mw = Meter::new(&ww, &[], None, false, now, &z);
        assert!(mw.has_burn_chart(now));
        assert_eq!(mw.verdict.as_ref().map(|v| v.tone), Some(Tone::Spare));
        assert!(mw.verdict.as_ref().unwrap().text.contains("unused"));
    }

    #[test]
    fn runways_separate_active_cards_from_untouched_pills() {
        let z = zone();
        let now = at(10, 0);
        let accounts = vec![
            Account {
                id: "codex-main".into(),
                provider: "codex".into(),
                title: "Codex".into(),
                usage: Some(
                    json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 9, "resetsAt": iso_time(now + DAY) }] }),
                ),
                ..Default::default()
            },
            Account {
                id: "antigravity-main".into(),
                provider: "antigravity".into(),
                title: "Antigravity".into(),
                usage: Some(json!({ "windows": [
                    { "kind": "model_five_hour", "title": "Gemini Models · 5h", "remainingPercent": 91, "resetsAt": iso_time(now + 3 * HOUR) },
                    { "kind": "model_weekly", "title": "Gemini Models · week", "remainingPercent": 97, "resetsAt": iso_time(now + 5 * DAY) },
                    { "kind": "model_five_hour", "title": "Claude and GPT · 5h", "remainingPercent": 100 },
                    { "kind": "model_weekly", "title": "Claude and GPT · week", "remainingPercent": 100 },
                    { "kind": "model_weekly", "title": "Gemini 4 Argon · week", "remainingPercent": 100 }
                ] })),
                ..Default::default()
            },
        ];
        let r = runways_named(&accounts, None, true, now, &z, provider_title);
        assert_eq!(r.cards.len(), 3);
        assert_eq!(
            r.cards[0].account_id, "codex-main",
            "urgent window sorted first"
        );
        assert!(r.cards[0].urgent && r.cards[0].accent == RunwayAccent::Orange);
        assert_eq!(r.cards[1].meter.title, "Gemini Models · 5h");
        assert_eq!(r.cards[1].accent, RunwayAccent::Cyan);
        assert_eq!(r.cards[1].window_badge, Some("5h"));
        assert_eq!(r.cards[2].meter.title, "Gemini Models · week");
        assert_eq!(r.cards[2].accent, RunwayAccent::Indigo);
        assert_eq!(r.cards[2].window_badge, Some("Week"));
        // Claude and GPT 5h + week merge into one Coral standby group; Argon is Emerald.
        assert_eq!(r.standby.len(), 2);
        assert_eq!(r.standby[0].title, "Claude and GPT");
        assert_eq!(r.standby[0].accent, RunwayAccent::Coral);
        assert_eq!(
            (r.standby[0].five_hour, r.standby[0].weekly),
            (Some(100.), Some(100.))
        );
        assert_eq!(r.standby[1].title, "Gemini 4 Argon");
        assert_eq!(r.standby[1].accent, RunwayAccent::Emerald);
        assert_eq!(
            (r.standby[1].five_hour, r.standby[1].weekly),
            (None, Some(100.))
        );
    }

    #[test]
    fn all_untouched_antigravity_windows_keep_unpromoted_weekly_access() {
        let z = zone();
        let now = at(10, 0);
        let accounts = vec![Account {
            id: "antigravity-main".into(),
            provider: "antigravity".into(),
            title: "Antigravity".into(),
            usage: Some(json!({ "windows": [
                { "kind": "model_five_hour", "title": "Gemini Models · 5h", "remainingPercent": 100 },
                { "kind": "model_weekly", "title": "Gemini Models · week", "remainingPercent": 100 },
                { "kind": "model_five_hour", "title": "Claude and GPT · 5h", "remainingPercent": 100 },
                { "kind": "model_weekly", "title": "Claude and GPT · week", "remainingPercent": 100 },
                { "kind": "model_weekly", "title": "Gemini 4 Argon · week", "remainingPercent": 100 }
            ] })),
            ..Default::default()
        }];

        let r = runways_named(&accounts, None, true, now, &z, provider_title);
        assert_eq!(
            r.cards
                .iter()
                .map(|c| c.meter.title.as_str())
                .collect::<Vec<_>>(),
            vec![
                "Gemini Models · 5h",
                "Gemini Models · week",
                "Claude and GPT · 5h"
            ]
        );
        assert_eq!(r.standby.len(), 2);
        assert_eq!(r.standby[0].title, "Claude and GPT");
        assert_eq!(
            (r.standby[0].five_hour, r.standby[0].weekly),
            (None, Some(100.))
        );
        assert_eq!(r.standby[1].title, "Gemini 4 Argon");
        assert_eq!(
            (r.standby[1].five_hour, r.standby[1].weekly),
            (None, Some(100.))
        );
    }

    #[test]
    fn fallback_runway_cards_identify_each_login_when_a_provider_has_two() {
        let z = zone();
        let now = at(10, 0);
        let accounts = vec![
            Account {
                id: "codex-one".into(),
                provider: "codex".into(),
                title: "One".into(),
                usage: Some(
                    json!({ "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 100 }] }),
                ),
                ..Default::default()
            },
            Account {
                id: "codex-two".into(),
                provider: "codex".into(),
                title: "Two".into(),
                usage: Some(
                    json!({ "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 100 }] }),
                ),
                ..Default::default()
            },
        ];
        let r = runways_named(&accounts, None, false, now, &z, provider_title);
        assert_eq!(r.cards.len(), 2);
        assert_ne!(r.cards[0].provider_title, r.cards[1].provider_title);
        assert!(r
            .cards
            .iter()
            .all(|c| c.provider_title.starts_with("Codex · ")));
    }

    #[test]
    fn runway_cards_show_as_of_only_when_reading_is_old_or_stale() {
        let z = zone();
        let now = at(10, 0);
        let accounts = vec![
            Account {
                id: "codex-fresh".into(),
                provider: "codex".into(),
                title: "Fresh".into(),
                usage: Some(json!({
                    "readAt": iso_time(now - 5 * 60_000),
                    "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 70 }]
                })),
                ..Default::default()
            },
            Account {
                id: "codex-old".into(),
                provider: "codex".into(),
                title: "Old".into(),
                usage: Some(json!({
                    "readAt": iso_time(now - 2 * HOUR),
                    "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 43 }]
                })),
                ..Default::default()
            },
            Account {
                id: "claude-stale".into(),
                provider: "claude".into(),
                title: "Stale".into(),
                usage: Some(json!({
                    "readAt": iso_time(now - 2 * 60_000),
                    "stale": true,
                    "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 60 }]
                })),
                ..Default::default()
            },
        ];
        let r = runways_named(&accounts, None, false, now, &z, provider_title);
        let fresh = r
            .cards
            .iter()
            .find(|c| c.account_id == "codex-fresh")
            .unwrap();
        let old = r
            .cards
            .iter()
            .find(|c| c.account_id == "codex-old")
            .unwrap();
        let stale = r
            .cards
            .iter()
            .find(|c| c.account_id == "claude-stale")
            .unwrap();
        assert_eq!(fresh.as_of, None);
        assert!(old.as_of.as_deref().is_some_and(|s| s.starts_with("From ")));
        assert!(stale
            .as_of
            .as_deref()
            .is_some_and(|s| s.starts_with("From ")));
    }

    #[test]
    fn model_chart_breakdowns_and_quiet_cost_summary_decode_and_filter_by_day() {
        let z = zone();
        let now = at(14, 0);
        let accounts = vec![Account {
            id: "codex-main".into(),
            provider: "codex".into(),
            title: "Codex".into(),
            ..Default::default()
        }];
        let s = Stats::decode(&json!({
            "ready": true,
            "tokens": [{ "accountId": "codex-main", "hours": [
                [at_on(28, 10, 0), 1_000_000, 100_000, 9_000_000, 0],
                [at_on(29, 10, 0), 2_000_000, 50_000, 0, 0]
            ] }],
            "models": [
                { "accountId": "codex-main", "model": "gpt-6.1-sol", "hours": [[at_on(28, 10, 0), 1_000_000, 100_000, 9_000_000, 0]] },
                { "accountId": "codex-main", "model": "chatgpt-web/gpt-6-sol", "hours": [[at_on(29, 10, 0), 2_000_000, 50_000, 0, 0]] }
            ],
            "limits": []
        }));
        let mc = model_chart(&s, &accounts, Range::Week, now, &z);
        assert_eq!(mc.models.len(), 2);
        assert_eq!(
            mc.models[0].model, "gpt-6.1-sol",
            "sorted by total tokens descending"
        );
        assert_eq!(mc.bars.len(), 2);

        // Full week breakdown
        let (from, to) = range_bounds(Range::Week, now, &z);
        let all = model_breakdowns(&s, &accounts, from, to);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].model, "gpt-6.1-sol");
        assert!((all[0].cache_pct.unwrap() - 90.0).abs() < 0.1);
        assert!(all[1].zero_cache_bridge);

        // Single-day filter (today only -> only chatgpt-web/gpt-6-sol)
        let today_start = start_of_day(now, &z);
        let only_today = model_breakdowns(
            &s,
            &accounts,
            today_start,
            day_start_after(today_start, 1, &z),
        );
        assert_eq!(only_today.len(), 1);
        assert_eq!(only_today[0].model, "chatgpt-web/gpt-6-sol");

        let cost = cost_summary(&s, &accounts, Range::Week, now, &z);
        assert!(cost.range_usd > cost.today_usd && cost.today_usd > 0.);
        assert!(cost.has_zero_cache_bridge);
    }

    #[test]
    fn all_tracked_usage_and_estimated_price_are_independent_of_chart_window() {
        let z = zone();
        let now = at(14, 0);
        let accounts = vec![Account {
            id: "codex-main".into(),
            provider: "codex".into(),
            ..Default::default()
        }];
        let since = at_on(1, 9, 0);
        let stats = Stats::decode(&json!({
            "ready": true,
            "models": [{ "accountId": "codex-main", "model": "gpt-6.1-sol", "hours": [
                [at(10, 0), 1_000_000, 100_000, 2_000_000, 0]
            ] }],
            "lifetime": {
                "since": since,
                "models": [
                    { "accountId": "codex-main", "model": "gpt-6.1-sol", "counts": [4_000_000, 800_000, 10_000_000, 100_000] },
                    { "accountId": "unknown-account", "model": "gpt-6.1-sol", "counts": [1_000_000, 0, 0, 0] },
                    { "accountId": "codex-main", "model": "bad", "counts": [1, 2] }
                ]
            }
        }));
        assert_eq!(
            stats.lifetime.models.len(),
            2,
            "malformed lifetime counts are skipped"
        );
        let today = cost_summary(&stats, &accounts, Range::Today, now, &z);
        let week = cost_summary(&stats, &accounts, Range::Week, now, &z);
        assert_eq!(today.tracked_since, Some(since));
        assert_eq!(today.tracked_tokens, 14_900_000);
        assert_eq!(
            today.tracked_by_model.len(),
            1,
            "unknown logins are omitted"
        );
        assert_eq!(today.tracked_by_model[0].0, "Codex · gpt-6.1-sol");
        assert!(today.tracked_usd > today.range_usd);
        assert_eq!(today.tracked_usd, week.tracked_usd);
        assert_eq!(today.tracked_tokens, week.tracked_tokens);
    }

    #[test]
    fn model_chart_keeps_identical_model_names_separate_by_provider() {
        let z = zone();
        let now = at(14, 0);
        let accounts = vec![
            Account {
                id: "codex-main".into(),
                provider: "codex".into(),
                ..Default::default()
            },
            Account {
                id: "antigravity-main".into(),
                provider: "antigravity".into(),
                ..Default::default()
            },
        ];
        let s = Stats::decode(&json!({
            "ready": true,
            "models": [
                { "accountId": "codex-main", "model": "shared-model", "hours": [[at(10, 0), 10, 5, 0, 0]] },
                { "accountId": "antigravity-main", "model": "shared-model", "hours": [[at(10, 0), 20, 10, 0, 0]] }
            ]
        }));
        let chart = model_chart(&s, &accounts, Range::Today, now, &z);
        assert_eq!(chart.models.len(), 2);
        let codex = chart.model_index("Codex", "shared-model");
        let gemini = chart.model_index("Gemini", "shared-model");
        assert_ne!(codex, gemini);
        assert_eq!(chart.models[codex].provider, "Codex");
        assert_eq!(chart.models[gemini].provider, "Gemini");
        assert_eq!(chart.bars.len(), 2);
        assert_eq!(chart.bars.iter().map(|b| b.tokens).sum::<i64>(), 45);
        assert_eq!(chart.models.iter().map(|m| m.tokens).sum::<i64>(), 45);
        let breakdowns = model_breakdowns(&s, &accounts, start_of_day(now, &z), now + 1);
        assert_eq!(breakdowns.len(), 2);
        assert_eq!(breakdowns[0].provider, "Gemini");
        let cost = cost_summary(&s, &accounts, Range::Today, now, &z);
        assert_eq!(cost.by_model.len(), 2);
        assert!(cost
            .by_model
            .iter()
            .any(|(m, _)| m == "Codex · shared-model"));
    }

    #[test]
    fn cost_chart_prices_each_model_hour_and_matches_selected_cost_summary() {
        let z = zone();
        let now = at(14, 0);
        let accounts = vec![
            Account {
                id: "codex-main".into(),
                provider: "codex".into(),
                ..Default::default()
            },
            Account {
                id: "antigravity-main".into(),
                provider: "antigravity".into(),
                ..Default::default()
            },
        ];
        let stats = Stats::decode(&json!({
            "ready": true,
            "models": [
                { "accountId": "codex-main", "model": "gpt-6.1-sol", "hours": [
                    [at_on(28, 10, 0), 1_000_000, 200_000, 0, 0],
                    [at(10, 0), 500_000, 100_000, 0, 0],
                    [at(11, 0), 500_000, 100_000, 0, 0]
                ] },
                { "accountId": "antigravity-main", "model": "gemini-3.8-flash-high", "hours": [
                    [at(10, 0), 1_000_000, 300_000, 0, 0]
                ] },
                { "accountId": "unknown", "model": "claude-opus-5.5", "hours": [
                    [at(10, 0), 100_000_000, 100_000_000, 0, 0]
                ] }
            ]
        }));
        let hourly = cost_chart(&stats, &accounts, Range::Today, now, &z);
        assert_eq!(hourly.slots.len(), 24);
        let gpt = est_cost_usd("gpt-6.1-sol", 500_000, 100_000, 0, 0);
        let flash = est_cost_usd("gemini-3.8-flash-high", 1_000_000, 300_000, 0, 0);
        assert!((hourly.cost_at(at(10, 0)) - gpt - flash).abs() < 1e-9);
        assert!((hourly.cost_at(at(11, 0)) - gpt).abs() < 1e-9);
        assert_eq!(hourly.cost_at(at(9, 0)), 0.);
        assert_eq!(hourly.slot_at(at(10, 30)), Some(at(10, 0)));

        for range in Range::ALL {
            let chart = cost_chart(&stats, &accounts, range, now, &z);
            let summary = cost_summary(&stats, &accounts, range, now, &z);
            assert!((chart.total() - summary.range_usd).abs() < 1e-8);
            assert_eq!(
                chart.slots.len(),
                match range {
                    Range::Today => 24,
                    Range::Week => 7,
                    Range::TwoWeeks => 14,
                    Range::Month => 30,
                    Range::Quarter => 13,
                }
            );
        }
        let daily = cost_chart(&stats, &accounts, Range::Week, now, &z);
        assert!((daily.cost_at(at(0, 0)) - (gpt * 2. + flash)).abs() < 1e-9);
        assert!(daily.peak() >= daily.cost_at(at(0, 0)));
    }

    #[test]
    fn cost_chart_keeps_empty_hours_and_models_at_zero() {
        let now = at(14, 0);
        let empty = Stats::default();
        let chart = cost_chart(&empty, &[], Range::Week, now, &zone());
        assert_eq!(chart.slots.len(), 7);
        assert_eq!(chart.total(), 0.);
        assert_eq!(chart.peak(), 0.);
        assert_eq!(chart.slot_at(now), Some(start_of_day(now, &zone())));
    }

    // From Claude Code 2.1.325 a sign-in ends 28 days after it was made, and
    // claude-1's ended unnoticed on 14 Nov: its row says so, with Sign in…,
    // a few days ahead and once it's out, and the Usage button gets a dot.
    #[test]
    fn sign_ins_ending_or_ended_show_on_the_row_and_the_button() {
        let now = at(10, 0);
        let login = |id: &str, ends: Option<i64>, out: bool| Account {
            id: id.into(),
            provider: "claude".into(),
            title: format!("{id}@example.com"),
            email: Some(format!("{id}@example.com")),
            signed_out: out,
            login_ends_at: ends.map(iso_time),
            usage: Some(
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 71.0 }] }),
            ),
            ..Default::default()
        };
        let fine = login("claude-4", Some(now + 20 * DAY), false);
        let ending = login("claude-3", Some(at_on(31, 18, 0)), false);
        let out = login("claude-1", None, true);
        assert_eq!(sign_in_ends(&fine, now), None);
        assert_eq!(sign_in_ends(&ending, now), Some(at_on(31, 18, 0)));
        assert_eq!(
            sign_in_ends(&out, now),
            None,
            "already out says signed out instead"
        );
        assert!(!sign_in_needed(std::slice::from_ref(&fine), now));
        assert!(sign_in_needed(&[fine.clone(), ending.clone()], now));
        assert!(sign_in_needed(std::slice::from_ref(&out), now));
        let pools = vec![Pool {
            id: "claude".into(),
            title: "Claude".into(),
            account_ids: vec!["claude-4".into(), "claude-3".into(), "claude-1".into()],
            ..Default::default()
        }];
        let accounts = vec![fine, ending, out];
        let cards = cards(&pools, &accounts, None, false, now, &zone());
        let rows = &cards[0].sections[0].logins;
        assert_eq!(
            (rows[0].status, rows[0].sign_in_ends.as_deref()),
            (None, None)
        );
        assert_eq!(
            (rows[1].status, rows[1].sign_in_ends.as_deref()),
            (None, Some("Sign-in ends Sat 6 pm"))
        );
        assert_eq!(
            (rows[2].status, rows[2].sign_in_ends.as_deref()),
            (Some(LoginStatus::SignedOut), None)
        );
        assert_eq!(rows[2].meters.len(), 1, "its numbers stay");
        let tip = icon_tooltip_with_sign_ins(&groups(&pools, &accounts), &accounts, now, &zone());
        assert!(tip.ends_with("claude-3 (claude-3@example.com): sign-in ends Sat 6 pm\nclaude-1 (claude-1@example.com) is signed out"), "{tip}");
        assert_eq!(
            sign_in_label(&Account {
                id: "claude-main".into(),
                ..Default::default()
            }),
            "claude-main"
        );
    }

    /// claude-main, 16 Nov: its Max lapsed to the free plan, and its row
    /// still said "Sign-in ends Wed", offered Sign in… and "Used up, back Wed".
    #[test]
    fn a_login_whose_plan_ended_says_so_and_nothing_else() {
        let now = at(10, 0);
        let ended = Account {
            id: "claude-main".into(),
            provider: "claude".into(),
            email: Some("a@example.com".into()),
            plan: Some("Max".into()),
            plan_ended: true,
            login_ends_at: Some(iso_time(now + DAY)),
            usage: Some(
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 0.0, "resetsAt": iso_time(now + DAY) }], "blocked": true }),
            ),
            ..Default::default()
        };
        assert_eq!(sign_in_ends(&ended, now), None);
        assert!(!sign_in_needed(std::slice::from_ref(&ended), now));
        assert!(
            !sign_in_needed(
                &[Account {
                    signed_out: true,
                    ..ended.clone()
                }],
                now
            ),
            "signing in wouldn't help"
        );
        assert!(sign_in_lines(std::slice::from_ref(&ended), now, &zone()).is_empty());
        let accounts = vec![ended];
        let cards = cards(&[], &accounts, None, false, now, &zone());
        let row = &cards[0].sections[0].logins[0];
        assert_eq!(
            (row.status, row.sign_in_ends.as_deref()),
            (Some(LoginStatus::PlanEnded), None)
        );
        assert!(
            row.meters.is_empty() && row.more.is_empty(),
            "no reset promised"
        );
        assert_eq!(row.tip, "a@example.com", "not still called Max");
        assert_eq!(LoginStatus::PlanEnded.words(), "Plan ended");
        assert!(!LoginStatus::PlanEnded.is_stop());
    }

    #[test]
    fn opencode_spend_shows_inline_badge_line_and_breakdown() {
        let z = zone();
        let now = at(15, 0); // Thu 29 Oct 2026 3 pm
        let raw = json!({
            "ready": true,
            "tokens": [{
                "accountId": "opencode-main",
                "hours": [[at(10, 0), 4_000_000, 1_000_000, 67_000_000, 0]]
            }],
            "limits": [],
            "spend": [{
                "accountId": "opencode-main",
                "hours": [
                    [at_on(26, 11, 0), "opencode", "grok-4.7", 13.51, 18_000_000],
                    [at(10, 0), "google", "gemini-4-neon", 36.52, 72_000_000],
                    [at(11, 0), "opencode", "seaglass-alpha-free", 0.0, 8_900_000],
                    [at_on(20, 10, 0), "google", "gemini-4-carbon", 99.0, 50_000_000],
                    ["bad", "row"]
                ]
            }]
        });
        let decoded = Stats::decode(&raw);
        assert_eq!(decoded.spend_hours("opencode-main").len(), 4);
        assert_eq!(dollars(0.001), "$0");
        assert_eq!(dollars(36.52), "$36.52");
        assert_eq!(dollars_badge(0.0), "$0");
        assert_eq!(dollars_badge(0.42), "$.42");
        assert_eq!(dollars_badge(36.52), "$37");
        assert_eq!(dollars_badge(1250.0), "$1.2k");
        assert_eq!(dollars_axis(20.0), "$20");
        assert_eq!(dollars_axis(0.5), "$0.50");
        assert_eq!(dollar_ticks(36.52, 3), vec![0.0, 20.0, 40.0]);

        let opencode = Account {
            id: "opencode-main".into(),
            provider: "opencode".into(),
            title: "OpenCode".into(),
            ..Default::default()
        };
        let cards_with = cards(
            &[],
            std::slice::from_ref(&opencode),
            Some(&decoded),
            true,
            now,
            &z,
        );
        let row = &cards_with[0].sections[0].logins[0];
        assert_eq!(
            row.unknown, None,
            "spend replaces the pay-as-you-go fallback"
        );
        assert_eq!(row.ring, None);
        assert_eq!(
            row.today.as_ref().map(|(w, _)| w.as_str()),
            Some("72M today")
        );
        let spend = row.spend.as_ref().expect("spend summary");
        assert_eq!(spend.badge, "$37");
        assert_eq!(spend.line, "$36.52 today · $50.03 this week");
        assert_eq!(spend.week_total, "$50.03");
        assert_eq!(spend.days.len(), 7);
        assert!(spend.days[6].is_today);
        assert!((spend.days[6].total_usd - 36.52).abs() < 1e-6);
        assert!((spend.days[3].total_usd - 13.51).abs() < 1e-6);
        assert_eq!(spend.breakdown.len(), 3);
        assert_eq!(spend.breakdown[0].provider, "Google");
        assert_eq!(spend.breakdown[0].model.as_deref(), Some("gemini-4-neon"));
        assert_eq!(spend.breakdown[0].summary, "$36.52 today");
        assert_eq!(spend.breakdown[1].provider, "OpenCode");
        assert_eq!(spend.breakdown[1].model.as_deref(), Some("grok-4.7"));
        assert_eq!(spend.breakdown[1].summary, "$13.51 wk");
        assert_eq!(spend.breakdown[2].provider, "Free models");
        assert_eq!(spend.breakdown[2].summary, "8.9M today · $0");

        let text = lines(
            &[],
            std::slice::from_ref(&opencode),
            Some(&decoded),
            now,
            &z,
        );
        assert!(text.contains(&"OpenCode: $36.52 today · $50.03 this week".to_string()));

        // Without spend, OpenCode keeps its fallback reason.
        let cards_without = cards(&[], &[opencode], None, true, now, &z);
        let empty = &cards_without[0].sections[0].logins[0];
        assert!(empty.spend.is_none());
        assert_eq!(
            empty.unknown.as_ref().map(|u| u.text.as_str()),
            Some("Pay as you go, no weekly limit")
        );
    }
}
