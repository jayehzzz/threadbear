// The new-thread page's collapsible Floating Active Horizon stats: threads
// opened/closed/mine and hourly/daily/weekly/monthly token totals (total,
// fresh input, output, cached) broken down by project, model, provider, pool
// or account, with zero UI dependencies so everything here unit-tests in
// milliseconds.
use crate::inbox::{parse_ms, ThreadSummary};
use crate::logins::{provider_title, short_account_name, RunnerLogins};
use crate::usage;
use chrono::{Datelike, Duration, NaiveDate, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// Presentation format for the Floating Active Horizon.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatsView {
    /// Classic GitHub-style 7-row rounded-square calendar spanning full width.
    #[default]
    Grid,
    /// Transparent-background floating Accent-square skyline over active history.
    Tiles,
    /// Full-width vertical bars (single, paired, or stacked by breakdown).
    Bars,
    /// Full-width smooth monotone area / line graph.
    Graph,
}

impl StatsView {
    pub const ALL: [StatsView; 4] = [
        StatsView::Grid,
        StatsView::Tiles,
        StatsView::Bars,
        StatsView::Graph,
    ];

    pub fn label(self) -> &'static str {
        match self {
            StatsView::Grid => "Grid",
            StatsView::Tiles => "Tiles",
            StatsView::Bars => "Bars",
            StatsView::Graph => "Graph",
        }
    }
}

/// What metric the horizon plots.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatsMetric {
    #[default]
    ThreadsOpened,
    ThreadsClosed,
    ThreadsOpenedVsClosed,
    ThreadsMine,
    TokensTotal,
    TokensInput,
    TokensOutput,
    TokensInputVsOutput,
}

impl StatsMetric {
    pub const THREADS: [StatsMetric; 4] = [
        StatsMetric::ThreadsOpened,
        StatsMetric::ThreadsClosed,
        StatsMetric::ThreadsOpenedVsClosed,
        StatsMetric::ThreadsMine,
    ];

    pub const TOKENS: [StatsMetric; 4] = [
        StatsMetric::TokensTotal,
        StatsMetric::TokensInput,
        StatsMetric::TokensOutput,
        StatsMetric::TokensInputVsOutput,
    ];

    pub fn is_token(self) -> bool {
        matches!(
            self,
            StatsMetric::TokensTotal
                | StatsMetric::TokensInput
                | StatsMetric::TokensOutput
                | StatsMetric::TokensInputVsOutput
        )
    }

    pub fn is_paired(self) -> bool {
        matches!(
            self,
            StatsMetric::ThreadsOpenedVsClosed | StatsMetric::TokensInputVsOutput
        )
    }

    pub fn label(self) -> &'static str {
        match self {
            StatsMetric::ThreadsOpened => "Threads opened",
            StatsMetric::ThreadsClosed => "Threads closed",
            StatsMetric::ThreadsOpenedVsClosed => "Opened vs closed",
            StatsMetric::ThreadsMine => "Started by you",
            StatsMetric::TokensTotal => "Total tokens",
            StatsMetric::TokensInput => "Input tokens",
            StatsMetric::TokensOutput => "Output tokens",
            StatsMetric::TokensInputVsOutput => "Input vs output",
        }
    }
}

/// Optional category breakdown for both threads and tokens.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatsBreakdown {
    #[default]
    None,
    Project,
    Model,
    Provider,
    Pool,
    Account,
}

impl StatsBreakdown {
    pub const ALL: [StatsBreakdown; 6] = [
        StatsBreakdown::None,
        StatsBreakdown::Project,
        StatsBreakdown::Model,
        StatsBreakdown::Provider,
        StatsBreakdown::Pool,
        StatsBreakdown::Account,
    ];

    pub fn label(self) -> &'static str {
        match self {
            StatsBreakdown::None => "All",
            StatsBreakdown::Project => "By project",
            StatsBreakdown::Model => "By model",
            StatsBreakdown::Provider => "By provider",
            StatsBreakdown::Pool => "By pool",
            StatsBreakdown::Account => "By account",
        }
    }

    pub fn short_noun(self) -> &'static str {
        match self {
            StatsBreakdown::None => "all",
            StatsBreakdown::Project => "project",
            StatsBreakdown::Model => "model",
            StatsBreakdown::Provider => "provider",
            StatsBreakdown::Pool => "pool",
            StatsBreakdown::Account => "account",
        }
    }
}

/// Lookback date range.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatsRange {
    Days7,
    Days14,
    Days30,
    /// Covers active history up to 90 days.
    #[default]
    Active,
    /// Full-width calendar year (auto-fills width in Grid mode).
    Year,
}

impl StatsRange {
    pub const ALL: [StatsRange; 5] = [
        StatsRange::Days7,
        StatsRange::Days14,
        StatsRange::Days30,
        StatsRange::Active,
        StatsRange::Year,
    ];

    pub fn label(self) -> &'static str {
        match self {
            StatsRange::Days7 => "Last 7d",
            StatsRange::Days14 => "Last 14d",
            StatsRange::Days30 => "Last 30d",
            StatsRange::Active => "Active",
            StatsRange::Year => "Full width (1y)",
        }
    }
}

/// Bucket periodicity.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatsPeriod {
    Hour,
    #[default]
    Day,
    Week,
    Month,
}

impl StatsPeriod {
    pub const ALL: [StatsPeriod; 4] = [
        StatsPeriod::Hour,
        StatsPeriod::Day,
        StatsPeriod::Week,
        StatsPeriod::Month,
    ];

    pub fn label(self) -> &'static str {
        match self {
            StatsPeriod::Hour => "Hour",
            StatsPeriod::Day => "Day",
            StatsPeriod::Week => "Week",
            StatsPeriod::Month => "Month",
        }
    }
}

/// Saved in `desktop-settings.json` under `newThreadStats`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewThreadStatsPrefs {
    pub open: bool,
    pub view: StatsView,
    pub metric: StatsMetric,
    pub breakdown: StatsBreakdown,
    pub range: StatsRange,
    pub period: StatsPeriod,
}

/// One headline number above the chart.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KpiStat {
    pub value: String,
    pub label: String,
    pub accent: bool,
}

/// One time bucket for Tiles, Bars, and Graph.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatBucket {
    pub label: String,
    pub short_label: String,
    pub primary: u64,
    pub secondary: u64,
    /// Per-category values aligned with `StatsSnapshot::categories`.
    pub parts: Vec<u64>,
    pub detail_main: String,
    pub detail_sub: String,
    pub is_today: bool,
}

/// One day cell in the GitHub-style 7-row Grid.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CalendarCell {
    pub col: usize,
    /// 0 = Sunday .. 6 = Saturday.
    pub row: usize,
    pub future: bool,
    pub is_today: bool,
    pub value: u64,
    /// 0 (empty) .. 4 (peak).
    pub level: u8,
    /// Index into `StatsSnapshot::categories` of the dominant breakdown category, if any.
    pub dominant_cat: Option<usize>,
    pub label: String,
    pub detail_main: String,
    pub detail_sub: String,
}

/// One ranked item in the right-hand breakdown rail.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CategoryTotal {
    pub name: String,
    pub total: u64,
    pub formatted: String,
}

/// Everything the GPUI view needs to draw one frame of the Floating Active Horizon.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StatsSnapshot {
    pub kpis: Vec<KpiStat>,
    pub pill_summary: String,
    pub pill_streak: String,
    /// Last 24 days' intensity (0.0..=1.0) for the collapsed floating pill.
    pub pill_recent: Vec<f32>,
    pub default_readout: String,
    pub buckets: Vec<StatBucket>,
    pub calendar: Vec<CalendarCell>,
    pub calendar_weeks: usize,
    pub month_marks: Vec<(usize, String)>,
    pub categories: Vec<CategoryTotal>,
    pub category_heading: String,
    pub is_token: bool,
    pub is_paired: bool,
    pub tokens_ready: bool,
    pub approx_token_breakdown: bool,
}

#[derive(Clone, Default)]
struct DayThreads {
    opened: u64,
    closed: u64,
    mine: u64,
    by_cat: HashMap<String, u64>,
}

#[derive(Clone, Copy, Default)]
struct TokenNums {
    input: u64,
    output: u64,
    cache: u64,
}

impl TokenNums {
    fn total(self) -> u64 {
        self.input
            .saturating_add(self.output)
            .saturating_add(self.cache)
    }

    fn add(&mut self, other: TokenNums) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache = self.cache.saturating_add(other.cache);
    }

    fn for_metric(self, metric: StatsMetric) -> u64 {
        match metric {
            StatsMetric::TokensInput => self.input,
            StatsMetric::TokensOutput => self.output,
            StatsMetric::TokensInputVsOutput => self.input.saturating_add(self.output),
            _ => self.total(),
        }
    }
}

struct IndexedData {
    thread_days: BTreeMap<NaiveDate, DayThreads>,
    thread_hours: BTreeMap<i64, DayThreads>,
    token_days: BTreeMap<NaiveDate, TokenNums>,
    token_hours: BTreeMap<i64, TokenNums>,
    token_days_cat: HashMap<NaiveDate, HashMap<String, u64>>,
    token_hours_cat: HashMap<i64, HashMap<String, u64>>,
    open_now: u64,
    tokens_ready: bool,
    approx_token_breakdown: bool,
}

/// Format compact numbers for tokens ("12.6B", "539.7M", "84k", "420").
pub fn format_tokens(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.1}B", n as f64 / 1e9)
    } else if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1e6)
    } else if n >= 10_000 {
        format!("{}k", ((n as f64) / 1e3).round() as u64)
    } else if n >= 1_000 {
        format!("{:.1}k", n as f64 / 1e3)
    } else {
        format_int(n)
    }
}

/// Format whole integers with comma separators ("1,662").
pub fn format_int(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn format_date_long(d: NaiveDate) -> String {
    let wd = WEEKDAYS[d.weekday().num_days_from_sunday() as usize];
    let mo = MONTHS[d.month0() as usize];
    format!("{wd}, {} {mo}", d.day())
}

fn format_date_short(d: NaiveDate) -> String {
    format!("{:02}-{:02}", d.month(), d.day())
}

fn level_for(val: u64, max_val: u64) -> u8 {
    if val == 0 || max_val == 0 {
        return 0;
    }
    let ratio = val as f64 / max_val as f64;
    if ratio < 0.22 {
        1
    } else if ratio < 0.45 {
        2
    } else if ratio < 0.72 {
        3
    } else {
        4
    }
}

fn is_started_by_user(t: &ThreadSummary) -> bool {
    if t.schedule.is_some() {
        return false;
    }
    match &t.started_by {
        None => true,
        Some(v) => {
            if let Some(s) = v.as_str() {
                !matches!(s, "agent" | "schedule" | "tool" | "cron" | "thread")
            } else if let Some(obj) = v.as_object() {
                let kind = obj.get("kind").and_then(|k| k.as_str()).unwrap_or("");
                !matches!(kind, "agent" | "schedule" | "tool" | "cron" | "thread")
            } else {
                true
            }
        }
    }
}

fn clean_model(model: &str) -> String {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return "Other".to_owned();
    }
    trimmed
        .strip_prefix("google/")
        .or_else(|| trimmed.strip_prefix("anthropic/"))
        .or_else(|| trimmed.strip_prefix("openai/"))
        .unwrap_or(trimmed)
        .to_owned()
}

fn pool_name_for_account(account_id: &str, logins: &RunnerLogins) -> String {
    for pool in &logins.pools {
        if pool.account_ids.iter().any(|id| id == account_id) {
            return pool.title.clone();
        }
    }
    "Unpooled".to_owned()
}

fn provider_name_for_account(account_id: &str, logins: &RunnerLogins) -> String {
    if let Some(a) = logins.account(account_id) {
        return provider_title(a.provider_id());
    }
    if account_id.starts_with("claude") {
        "Claude".to_owned()
    } else if account_id.starts_with("codex") {
        "Codex".to_owned()
    } else if account_id.starts_with("opencode") {
        "OpenCode".to_owned()
    } else if account_id.starts_with("grok") {
        "Grok".to_owned()
    } else if account_id.starts_with("antigravity") {
        "Gemini".to_owned()
    } else {
        "Other".to_owned()
    }
}

fn account_display(account_id: &str, logins: &RunnerLogins) -> String {
    if account_id.is_empty() {
        return "Other".to_owned();
    }
    if logins.account(account_id).is_some() {
        return short_account_name(account_id, &logins.accounts);
    }
    account_id.to_owned()
}

fn thread_category(t: &ThreadSummary, breakdown: StatsBreakdown, logins: &RunnerLogins) -> String {
    match breakdown {
        StatsBreakdown::None => String::new(),
        StatsBreakdown::Project => t
            .projects
            .as_ref()
            .and_then(|ps| ps.first())
            .map(|p| p.title.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "No project".to_owned()),
        StatsBreakdown::Model => t
            .model_in_use
            .as_deref()
            .or(t.model.as_deref())
            .map(clean_model)
            .unwrap_or_else(|| "Other".to_owned()),
        StatsBreakdown::Provider => {
            if !t.provider.is_empty() {
                provider_title(&t.provider)
            } else {
                provider_name_for_account(&t.account_id, logins)
            }
        }
        StatsBreakdown::Pool => {
            if let Some(pid) = t.pool_id.as_deref() {
                if let Some(p) = logins.pools.iter().find(|p| p.id == pid) {
                    return p.title.clone();
                }
            }
            pool_name_for_account(&t.account_id, logins)
        }
        StatsBreakdown::Account => account_display(&t.account_id, logins),
    }
}

fn top_categories(totals: &HashMap<String, u64>, limit: usize) -> Vec<String> {
    let mut sorted: Vec<(&String, u64)> = totals
        .iter()
        .filter(|(_, v)| **v > 0)
        .map(|(k, v)| (k, *v))
        .collect();
    sorted.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    let mut cats: Vec<String> = sorted
        .iter()
        .take(limit)
        .map(|(k, _)| (*k).clone())
        .collect();
    if sorted.len() > limit {
        cats.push("Other".to_owned());
    }
    cats
}

fn collapse_parts(
    src: Option<&HashMap<String, u64>>,
    active_cats: &[String],
    top_set: &HashSet<&str>,
) -> Vec<u64> {
    if active_cats.is_empty() {
        return Vec::new();
    }
    let mut out = vec![0u64; active_cats.len()];
    let Some(m) = src else {
        return out;
    };
    let other_idx = active_cats.iter().position(|c| c == "Other");
    for (k, v) in m {
        if top_set.contains(k.as_str()) {
            if let Some(pos) = active_cats.iter().position(|c| c == k) {
                out[pos] = out[pos].saturating_add(*v);
            }
        } else if let Some(oi) = other_idx {
            out[oi] = out[oi].saturating_add(*v);
        }
    }
    out
}

fn index_activity<'a, Tz: TimeZone>(
    threads: impl IntoIterator<Item = &'a ThreadSummary>,
    usage_stats: Option<&usage::Stats>,
    logins: &RunnerLogins,
    prefs: &NewThreadStatsPrefs,
    now_ms: i64,
    tz: &Tz,
) -> IndexedData {
    let mut thread_days: BTreeMap<NaiveDate, DayThreads> = BTreeMap::new();
    let mut thread_hours: BTreeMap<i64, DayThreads> = BTreeMap::new();
    let mut open_now: u64 = 0;

    for t in threads.into_iter().filter(|t| t.sample != Some(true)) {
        if !t.is_archived() && !t.snoozed(now_ms) {
            open_now += 1;
        }
        if let Some(ms) = t.created_at.as_deref().and_then(parse_ms) {
            if let Some(dt) = tz.timestamp_millis_opt(ms).single() {
                let d = dt.date_naive();
                let mine = is_started_by_user(t);
                let cat = (prefs.breakdown != StatsBreakdown::None)
                    .then(|| thread_category(t, prefs.breakdown, logins));

                let entry = thread_days.entry(d).or_default();
                entry.opened += 1;
                if mine {
                    entry.mine += 1;
                }
                if let Some(cat) = &cat {
                    *entry.by_cat.entry(cat.clone()).or_default() += 1;
                }

                let hour_ms = ms.div_euclid(HOUR_MS) * HOUR_MS;
                let h_entry = thread_hours.entry(hour_ms).or_default();
                h_entry.opened += 1;
                if mine {
                    h_entry.mine += 1;
                }
                if let Some(cat) = cat {
                    *h_entry.by_cat.entry(cat).or_default() += 1;
                }
            }
        }
        if let Some(ms) = t.archived_at.as_deref().and_then(parse_ms) {
            if let Some(dt) = tz.timestamp_millis_opt(ms).single() {
                thread_days.entry(dt.date_naive()).or_default().closed += 1;
                let hour_ms = ms.div_euclid(HOUR_MS) * HOUR_MS;
                thread_hours.entry(hour_ms).or_default().closed += 1;
            }
        }
    }

    let mut token_days: BTreeMap<NaiveDate, TokenNums> = BTreeMap::new();
    let mut token_hours: BTreeMap<i64, TokenNums> = BTreeMap::new();
    let mut token_days_cat: HashMap<NaiveDate, HashMap<String, u64>> = HashMap::new();
    let mut token_hours_cat: HashMap<i64, HashMap<String, u64>> = HashMap::new();
    let tokens_ready = usage_stats.is_some_and(|s| s.ready || !s.tokens.is_empty());

    if let Some(stats) = usage_stats {
        for acct in &stats.tokens {
            let direct_cat = match prefs.breakdown {
                StatsBreakdown::Account => Some(account_display(&acct.account_id, logins)),
                StatsBreakdown::Provider => {
                    Some(provider_name_for_account(&acct.account_id, logins))
                }
                StatsBreakdown::Pool => Some(pool_name_for_account(&acct.account_id, logins)),
                _ => None,
            };
            for h in &acct.hours {
                let nums = TokenNums {
                    input: h.input.max(0).saturating_add(h.cache_write.max(0)) as u64,
                    output: h.output.max(0) as u64,
                    cache: h.cache_read.max(0) as u64,
                };
                if nums.total() == 0 {
                    continue;
                }
                let hour_ms = h.start.div_euclid(HOUR_MS) * HOUR_MS;
                token_hours.entry(hour_ms).or_default().add(nums);
                if let Some(dt) = tz.timestamp_millis_opt(h.start).single() {
                    let d = dt.date_naive();
                    token_days.entry(d).or_default().add(nums);
                    if let Some(cat) = &direct_cat {
                        let v = nums.for_metric(prefs.metric);
                        *token_days_cat
                            .entry(d)
                            .or_default()
                            .entry(cat.clone())
                            .or_default() += v;
                        *token_hours_cat
                            .entry(hour_ms)
                            .or_default()
                            .entry(cat.clone())
                            .or_default() += v;
                    }
                }
            }
        }
    }

    let approx_token_breakdown = prefs.metric.is_token()
        && matches!(
            prefs.breakdown,
            StatsBreakdown::Project | StatsBreakdown::Model
        );
    if approx_token_breakdown {
        distribute_token_shares(&token_days, &thread_days, prefs.metric, &mut token_days_cat);
        distribute_token_shares(
            &token_hours,
            &thread_hours,
            prefs.metric,
            &mut token_hours_cat,
        );
    }

    IndexedData {
        thread_days,
        thread_hours,
        token_days,
        token_hours,
        token_days_cat,
        token_hours_cat,
        open_now,
        tokens_ready,
        approx_token_breakdown,
    }
}

fn distribute_token_shares<K: Copy + Eq + std::hash::Hash + Ord>(
    tokens: &BTreeMap<K, TokenNums>,
    threads: &BTreeMap<K, DayThreads>,
    metric: StatsMetric,
    out: &mut HashMap<K, HashMap<String, u64>>,
) {
    for (&k, tok) in tokens {
        let val = tok.for_metric(metric);
        if val == 0 {
            continue;
        }
        let Some(td) = threads.get(&k) else {
            continue;
        };
        let sum: u64 = td.by_cat.values().sum();
        if sum == 0 {
            continue;
        }
        let map = out.entry(k).or_default();
        for (cat, &cnt) in &td.by_cat {
            let share = ((val as f64) * (cnt as f64) / (sum as f64)).round() as u64;
            if share > 0 {
                *map.entry(cat.clone()).or_default() += share;
            }
        }
    }
}

/// What the headline numbers add up: the days or hours the chart shows.
struct KpiScope {
    /// "all time", "30d", "24h".
    label: String,
    opened: u64,
    closed: u64,
    mine: u64,
    tokens: TokenNums,
}

/// The hours an hourly chart shows: two days of them on the 7-day range,
/// one otherwise.
fn hours_shown(range: StatsRange) -> i64 {
    if range == StatsRange::Days7 {
        48
    } else {
        24
    }
}

/// Totals over what the chart shows, so the headline numbers follow the
/// range and period picked. The Grid is always by day, whatever the period.
fn kpi_scope(
    data: &IndexedData,
    prefs: &NewThreadStatsPrefs,
    start_day: NaiveDate,
    today: NaiveDate,
    span_days: i64,
    now_ms: i64,
) -> KpiScope {
    let mut scope = KpiScope {
        label: String::new(),
        opened: 0,
        closed: 0,
        mine: 0,
        tokens: TokenNums::default(),
    };
    if prefs.period == StatsPeriod::Hour && prefs.view != StatsView::Grid {
        let hours = hours_shown(prefs.range);
        let now_hour = now_ms.div_euclid(HOUR_MS) * HOUR_MS;
        for i in 0..hours {
            let h_ms = now_hour - i * HOUR_MS;
            if let Some(t) = data.thread_hours.get(&h_ms) {
                scope.opened += t.opened;
                scope.closed += t.closed;
                scope.mine += t.mine;
            }
            if let Some(t) = data.token_hours.get(&h_ms) {
                scope.tokens.add(*t);
            }
        }
        scope.label = format!("{hours}h");
        return scope;
    }
    let (opened, closed, mine, tokens, _) = aggregate_range(data, prefs.metric, start_day, today);
    scope.opened = opened;
    scope.closed = closed;
    scope.mine = mine;
    scope.tokens = tokens;
    // The runner keeps about 90 days of tokens, so a token range reaching
    // back that far may not be everything.
    let earliest = if prefs.metric.is_token() {
        data.token_days
            .keys()
            .next()
            .copied()
            .filter(|d| (today - *d).num_days() < 85)
    } else {
        data.thread_days.keys().next().copied()
    };
    scope.label = if earliest.is_some_and(|d| d >= start_day) {
        "all time".to_owned()
    } else if prefs.range == StatsRange::Year {
        "1y".to_owned()
    } else {
        format!("{span_days}d")
    };
    scope
}

fn build_kpis_and_pill(
    data: &IndexedData,
    metric: StatsMetric,
    scope: &KpiScope,
    today: NaiveDate,
) -> (Vec<KpiStat>, String, String, Vec<f32>) {
    let mut streak: u64 = 0;
    let mut cursor = if data.thread_days.get(&today).is_some_and(|d| d.opened > 0) {
        today
    } else {
        today - Duration::days(1)
    };
    while data.thread_days.get(&cursor).is_some_and(|d| d.opened > 0) {
        streak += 1;
        cursor -= Duration::days(1);
    }

    // The collapsed pill stays on the last week, whatever is picked.
    let mut opened_7d: u64 = 0;
    let mut tok_7d = TokenNums::default();
    for offset in 0..7 {
        let d = today - Duration::days(offset);
        if let Some(td) = data.thread_days.get(&d) {
            opened_7d += td.opened;
        }
        if let Some(tk) = data.token_days.get(&d) {
            tok_7d.add(*tk);
        }
    }

    let stat = |value: String, label: String, accent: bool| KpiStat {
        value,
        label,
        accent,
    };
    let kpis = if metric.is_token() {
        let tok = scope.tokens;
        let tot = tok.total();
        let hit = if tot > 0 {
            ((tok.cache as f64 / tot as f64) * 100.).round() as u64
        } else {
            0
        };
        vec![
            stat(
                format_tokens(tot),
                format!("tokens ({})", scope.label),
                false,
            ),
            stat(format_tokens(tok.input), "input".to_owned(), false),
            stat(format_tokens(tok.output), "output".to_owned(), false),
            stat(format!("{hit}%"), "cached".to_owned(), true),
        ]
    } else {
        vec![
            stat(
                format_int(scope.opened),
                format!("opened ({})", scope.label),
                false,
            ),
            stat(format_int(scope.closed), "closed".to_owned(), false),
            stat(format_int(scope.mine), "by you".to_owned(), false),
            stat(format_int(data.open_now), "open now".to_owned(), false),
            stat(format!("{streak}d"), "streak".to_owned(), true),
        ]
    };

    let pill_summary = if tok_7d.total() > 0 {
        format!(
            "{} threads · {} tokens (7d)",
            format_int(opened_7d),
            format_tokens(tok_7d.total())
        )
    } else {
        format!("{} threads (7d)", format_int(opened_7d))
    };
    let pill_streak = format!("{streak}d");

    let recent_raw: Vec<u64> = (0..24)
        .rev()
        .map(|i| {
            let d = today - Duration::days(i);
            data.thread_days.get(&d).map_or(0, |t| t.opened)
        })
        .collect();
    let recent_max = recent_raw.iter().copied().max().unwrap_or(0).max(1) as f32;
    let pill_recent: Vec<f32> = recent_raw
        .into_iter()
        .map(|v| (v as f32 / recent_max).clamp(0., 1.))
        .collect();

    (kpis, pill_summary, pill_streak, pill_recent)
}

fn pick_active_categories(
    data: &IndexedData,
    prefs: &NewThreadStatsPrefs,
    start_day: NaiveDate,
    today: NaiveDate,
    span_days: i64,
    now_ms: i64,
) -> Vec<String> {
    if prefs.breakdown == StatsBreakdown::None {
        return Vec::new();
    }
    let mut totals: HashMap<String, u64> = HashMap::new();
    if prefs.period == StatsPeriod::Hour {
        let hours_back = span_days.clamp(1, 7) * 24;
        let now_hour = now_ms.div_euclid(HOUR_MS) * HOUR_MS;
        let from_hour = now_hour - (hours_back - 1) * HOUR_MS;
        for h_idx in 0..hours_back {
            let h_ms = from_hour + h_idx * HOUR_MS;
            let map = if prefs.metric.is_token() {
                data.token_hours_cat.get(&h_ms)
            } else {
                data.thread_hours.get(&h_ms).map(|t| &t.by_cat)
            };
            if let Some(m) = map {
                for (k, v) in m {
                    *totals.entry(k.clone()).or_default() += *v;
                }
            }
        }
    } else {
        let mut d = start_day;
        while d <= today {
            let map = if prefs.metric.is_token() {
                data.token_days_cat.get(&d)
            } else {
                data.thread_days.get(&d).map(|t| &t.by_cat)
            };
            if let Some(m) = map {
                for (k, v) in m {
                    *totals.entry(k.clone()).or_default() += *v;
                }
            }
            d += Duration::days(1);
        }
    }
    top_categories(&totals, 5)
}

fn aggregate_range(
    data: &IndexedData,
    metric: StatsMetric,
    from: NaiveDate,
    to: NaiveDate,
) -> (u64, u64, u64, TokenNums, HashMap<String, u64>) {
    let mut opened = 0u64;
    let mut closed = 0u64;
    let mut mine = 0u64;
    let mut tk = TokenNums::default();
    let mut merged_cat: HashMap<String, u64> = HashMap::new();
    let mut cur = from;
    while cur <= to {
        if let Some(td) = data.thread_days.get(&cur) {
            opened += td.opened;
            closed += td.closed;
            mine += td.mine;
            if !metric.is_token() {
                for (k, v) in &td.by_cat {
                    *merged_cat.entry(k.clone()).or_default() += *v;
                }
            }
        }
        if let Some(t) = data.token_days.get(&cur) {
            tk.add(*t);
        }
        if metric.is_token() {
            if let Some(m) = data.token_days_cat.get(&cur) {
                for (k, v) in m {
                    *merged_cat.entry(k.clone()).or_default() += *v;
                }
            }
        }
        cur += Duration::days(1);
    }
    (opened, closed, mine, tk, merged_cat)
}

#[expect(
    clippy::too_many_arguments,
    reason = "bucketing takes the indexed maps and calendar bounds directly"
)]
fn build_buckets<Tz: TimeZone>(
    data: &IndexedData,
    prefs: &NewThreadStatsPrefs,
    start_day: NaiveDate,
    today: NaiveDate,
    active_cats: &[String],
    top_set: &HashSet<&str>,
    now_ms: i64,
    tz: &Tz,
) -> Vec<StatBucket> {
    let mut buckets = Vec::new();
    match prefs.period {
        StatsPeriod::Hour => {
            let hours_count = hours_shown(prefs.range);
            let now_hour = now_ms.div_euclid(HOUR_MS) * HOUR_MS;
            let start_hour = now_hour - (hours_count - 1) * HOUR_MS;
            for i in 0..hours_count {
                let h_ms = start_hour + i * HOUR_MS;
                let (label, short_label) = match tz.timestamp_millis_opt(h_ms).single() {
                    Some(d) => (
                        format!("{} {:02}:00", format_date_long(d.date_naive()), d.hour()),
                        format!("{:02}h", d.hour()),
                    ),
                    None => (String::new(), String::new()),
                };
                let td = data.thread_hours.get(&h_ms);
                let tk = data.token_hours.get(&h_ms).copied().unwrap_or_default();
                let (opened, closed, mine) = td.map_or((0, 0, 0), |t| (t.opened, t.closed, t.mine));
                let (primary, secondary, detail_main, detail_sub) =
                    bucket_values(prefs.metric, opened, closed, mine, tk);
                let parts = collapse_parts(
                    if prefs.metric.is_token() {
                        data.token_hours_cat.get(&h_ms)
                    } else {
                        td.map(|t| &t.by_cat)
                    },
                    active_cats,
                    top_set,
                );
                buckets.push(StatBucket {
                    label,
                    short_label,
                    primary,
                    secondary,
                    parts,
                    detail_main,
                    detail_sub,
                    is_today: i == hours_count - 1,
                });
            }
        }
        StatsPeriod::Day => {
            let mut d = start_day;
            while d <= today {
                let td = data.thread_days.get(&d);
                let tk = data.token_days.get(&d).copied().unwrap_or_default();
                let (opened, closed, mine) = td.map_or((0, 0, 0), |t| (t.opened, t.closed, t.mine));
                let (primary, secondary, detail_main, detail_sub) =
                    bucket_values(prefs.metric, opened, closed, mine, tk);
                let parts = collapse_parts(
                    if prefs.metric.is_token() {
                        data.token_days_cat.get(&d)
                    } else {
                        td.map(|t| &t.by_cat)
                    },
                    active_cats,
                    top_set,
                );
                buckets.push(StatBucket {
                    label: format_date_long(d),
                    short_label: format_date_short(d),
                    primary,
                    secondary,
                    parts,
                    detail_main,
                    detail_sub,
                    is_today: d == today,
                });
                d += Duration::days(1);
            }
        }
        StatsPeriod::Week => {
            let mut d = start_day;
            while d <= today {
                let end = (d + Duration::days(6)).min(today);
                let (opened, closed, mine, tk, merged) =
                    aggregate_range(data, prefs.metric, d, end);
                let (primary, secondary, detail_main, detail_sub) =
                    bucket_values(prefs.metric, opened, closed, mine, tk);
                buckets.push(StatBucket {
                    label: format!("Week of {} {}", d.day(), MONTHS[d.month0() as usize]),
                    short_label: format!("{} {}", d.day(), MONTHS[d.month0() as usize]),
                    primary,
                    secondary,
                    parts: collapse_parts(Some(&merged), active_cats, top_set),
                    detail_main,
                    detail_sub,
                    is_today: end == today,
                });
                d += Duration::days(7);
            }
        }
        StatsPeriod::Month => {
            let mut d = start_day;
            while d <= today {
                let (yr, mo) = (d.year(), d.month());
                let mut end = d;
                while end < today && (end + Duration::days(1)).month() == mo {
                    end += Duration::days(1);
                }
                let (opened, closed, mine, tk, merged) =
                    aggregate_range(data, prefs.metric, d, end);
                let (primary, secondary, detail_main, detail_sub) =
                    bucket_values(prefs.metric, opened, closed, mine, tk);
                let m_name = MONTHS[(mo - 1) as usize];
                buckets.push(StatBucket {
                    label: format!("{m_name} {yr}"),
                    short_label: m_name.to_owned(),
                    primary,
                    secondary,
                    parts: collapse_parts(Some(&merged), active_cats, top_set),
                    detail_main,
                    detail_sub,
                    is_today: yr == today.year() && mo == today.month(),
                });
                d = end + Duration::days(1);
            }
        }
    }
    buckets
}

fn build_calendar(
    data: &IndexedData,
    metric: StatsMetric,
    today: NaiveDate,
    weeks: usize,
    active_cats: &[String],
    top_set: &HashSet<&str>,
) -> (Vec<CalendarCell>, Vec<(usize, String)>) {
    let end_dow = today.weekday().num_days_from_sunday() as i64;
    let cal_start = today - Duration::days((weeks as i64 - 1) * 7 + end_dow);
    let mut raw = Vec::with_capacity(weeks * 7);
    let mut month_marks: Vec<(usize, String)> = Vec::new();
    let mut prev_month: Option<u32> = None;
    let mut cal_max: u64 = 0;

    for i in 0..(weeks * 7) {
        let d = cal_start + Duration::days(i as i64);
        let col = i / 7;
        let row = i % 7;
        if row == 0 && prev_month != Some(d.month()) {
            prev_month = Some(d.month());
            month_marks.push((col, MONTHS[d.month0() as usize].to_owned()));
        }
        let future = d > today;
        let td = data.thread_days.get(&d);
        let tk = data.token_days.get(&d).copied().unwrap_or_default();
        let (opened, closed, mine) = td.map_or((0, 0, 0), |t| (t.opened, t.closed, t.mine));
        let (val, _, detail_main, mut detail_sub) = bucket_values(metric, opened, closed, mine, tk);
        if !future {
            cal_max = cal_max.max(val);
        }
        let dominant_cat = if !future && val > 0 && !active_cats.is_empty() {
            let parts = collapse_parts(
                if metric.is_token() {
                    data.token_days_cat.get(&d)
                } else {
                    td.map(|t| &t.by_cat)
                },
                active_cats,
                top_set,
            );
            parts
                .iter()
                .enumerate()
                .max_by_key(|(_, v)| **v)
                .filter(|(_, v)| **v > 0)
                .map(|(idx, v)| {
                    detail_sub = format!(
                        "Top: {} ({})",
                        active_cats[idx],
                        if metric.is_token() {
                            format_tokens(*v)
                        } else {
                            format_int(*v)
                        }
                    );
                    idx
                })
        } else {
            None
        };
        raw.push((
            col,
            row,
            future,
            d == today,
            if future { 0 } else { val },
            dominant_cat,
            format_date_long(d),
            detail_main,
            detail_sub,
        ));
    }

    let cells = raw
        .into_iter()
        .map(
            |(col, row, future, is_today, value, dominant_cat, label, detail_main, detail_sub)| {
                CalendarCell {
                    col,
                    row,
                    future,
                    is_today,
                    value,
                    level: if future { 0 } else { level_for(value, cal_max) },
                    dominant_cat,
                    label,
                    detail_main,
                    detail_sub,
                }
            },
        )
        .collect();
    (cells, month_marks)
}

fn build_categories(
    buckets: &[StatBucket],
    active_cats: &[String],
    prefs: &NewThreadStatsPrefs,
) -> (Vec<CategoryTotal>, String) {
    if !active_cats.is_empty() {
        let mut totals = vec![0u64; active_cats.len()];
        for b in buckets {
            for (i, v) in b.parts.iter().enumerate() {
                if let Some(slot) = totals.get_mut(i) {
                    *slot = slot.saturating_add(*v);
                }
            }
        }
        let cats = active_cats
            .iter()
            .zip(totals)
            .map(|(name, total)| CategoryTotal {
                name: name.clone(),
                total,
                formatted: if prefs.metric.is_token() {
                    format_tokens(total)
                } else {
                    format_int(total)
                },
            })
            .collect();
        let kind = if prefs.metric.is_token() {
            "Tokens"
        } else {
            "Threads"
        };
        (cats, format!("{kind} by {}", prefs.breakdown.short_noun()))
    } else if prefs.metric.is_paired() {
        let sum_a: u64 = buckets.iter().map(|b| b.primary).sum();
        let sum_b: u64 = buckets.iter().map(|b| b.secondary).sum();
        let (a_lbl, b_lbl, heading) = if prefs.metric.is_token() {
            ("Fresh input", "Output", "Input vs output")
        } else {
            ("Opened", "Closed", "Opened vs closed")
        };
        let fmt = |v| {
            if prefs.metric.is_token() {
                format_tokens(v)
            } else {
                format_int(v)
            }
        };
        (
            vec![
                CategoryTotal {
                    name: a_lbl.to_owned(),
                    total: sum_a,
                    formatted: fmt(sum_a),
                },
                CategoryTotal {
                    name: b_lbl.to_owned(),
                    total: sum_b,
                    formatted: fmt(sum_b),
                },
            ],
            heading.to_owned(),
        )
    } else {
        (Vec::new(), String::new())
    }
}

fn build_default_readout(
    data: &IndexedData,
    metric: StatsMetric,
    start_day: NaiveDate,
    today: NaiveDate,
) -> String {
    if metric.is_token() {
        let mut tot = TokenNums::default();
        let mut d = start_day;
        while d <= today {
            if let Some(t) = data.token_days.get(&d) {
                tot.add(*t);
            }
            d += Duration::days(1);
        }
        if tot.total() == 0 {
            if data.tokens_ready {
                "No token activity in this range".to_owned()
            } else {
                "Loading token history…".to_owned()
            }
        } else {
            format!(
                "{} total · {} input · {} output",
                format_tokens(tot.total()),
                format_tokens(tot.input),
                format_tokens(tot.output)
            )
        }
    } else {
        let (noun, pick): (&str, fn(&DayThreads) -> u64) = match metric {
            StatsMetric::ThreadsClosed => ("closed", |t| t.closed),
            StatsMetric::ThreadsMine => ("started by you", |t| t.mine),
            _ => ("threads", |t| t.opened),
        };
        match data
            .thread_days
            .iter()
            .filter(|(d, _)| **d >= start_day && **d <= today)
            .max_by_key(|(d, t)| (pick(t), *d))
            .filter(|(_, t)| pick(t) > 0)
        {
            Some((best_day, best_td)) => format!(
                "Peak {} {noun} on {}",
                format_int(pick(best_td)),
                format_date_long(*best_day)
            ),
            None => "No thread activity in this range".to_owned(),
        }
    }
}

/// Computes the complete snapshot of stats, calendar cells, chart buckets,
/// and ranked breakdown totals from the app's loaded threads and `usage.stats`.
pub fn compute_snapshot<'a, Tz: TimeZone>(
    threads: impl IntoIterator<Item = &'a ThreadSummary>,
    usage_stats: Option<&usage::Stats>,
    logins: &RunnerLogins,
    prefs: &NewThreadStatsPrefs,
    calendar_weeks: usize,
    now_ms: i64,
    tz: &Tz,
) -> StatsSnapshot {
    let Some(now_dt) = tz.timestamp_millis_opt(now_ms).single() else {
        return StatsSnapshot::default();
    };
    let today = now_dt.date_naive();
    let data = index_activity(threads, usage_stats, logins, prefs, now_ms, tz);
    let earliest_active = if prefs.metric.is_token() {
        data.token_days
            .keys()
            .next()
            .copied()
            .or_else(|| data.thread_days.keys().next().copied())
    } else {
        data.thread_days
            .keys()
            .next()
            .copied()
            .or_else(|| data.token_days.keys().next().copied())
    }
    .unwrap_or(today - Duration::days(13));
    let active_days = (today - earliest_active).num_days().clamp(6, 89) + 1;
    let span_days: i64 = match prefs.range {
        StatsRange::Days7 => 7,
        StatsRange::Days14 => 14,
        StatsRange::Days30 => 30,
        StatsRange::Active => active_days,
        StatsRange::Year => 365,
    };
    let start_day = today - Duration::days(span_days - 1);
    let scope = kpi_scope(&data, prefs, start_day, today, span_days, now_ms);
    let (kpis, pill_summary, pill_streak, pill_recent) =
        build_kpis_and_pill(&data, prefs.metric, &scope, today);

    let active_cats = pick_active_categories(&data, prefs, start_day, today, span_days, now_ms);
    let top_set: HashSet<&str> = active_cats
        .iter()
        .filter(|c| c.as_str() != "Other")
        .map(String::as_str)
        .collect();

    let buckets = build_buckets(
        &data,
        prefs,
        start_day,
        today,
        &active_cats,
        &top_set,
        now_ms,
        tz,
    );
    let weeks = calendar_weeks.clamp(7, 64);
    let (calendar, month_marks) =
        build_calendar(&data, prefs.metric, today, weeks, &active_cats, &top_set);
    let (categories, category_heading) = build_categories(&buckets, &active_cats, prefs);
    let default_readout = build_default_readout(&data, prefs.metric, start_day, today);

    StatsSnapshot {
        kpis,
        pill_summary,
        pill_streak,
        pill_recent,
        default_readout,
        buckets,
        calendar,
        calendar_weeks: weeks,
        month_marks,
        categories,
        category_heading,
        is_token: prefs.metric.is_token(),
        is_paired: prefs.metric.is_paired(),
        tokens_ready: data.tokens_ready,
        approx_token_breakdown: data.approx_token_breakdown,
    }
}

fn bucket_values(
    metric: StatsMetric,
    opened: u64,
    closed: u64,
    mine: u64,
    tk: TokenNums,
) -> (u64, u64, String, String) {
    if metric.is_token() {
        let main = format!("{} total tokens", format_tokens(tk.total()));
        let sub = format!(
            "{} input · {} output · {} cached",
            format_tokens(tk.input),
            format_tokens(tk.output),
            format_tokens(tk.cache)
        );
        match metric {
            StatsMetric::TokensInputVsOutput => (tk.input, tk.output, main, sub),
            _ => (tk.for_metric(metric), 0, main, sub),
        }
    } else {
        let main = format!(
            "{} opened · {} closed",
            format_int(opened),
            format_int(closed)
        );
        let sub = format!("{} started by you", format_int(mine));
        match metric {
            StatsMetric::ThreadsClosed => (closed, 0, main, sub),
            StatsMetric::ThreadsMine => (mine, 0, main, sub),
            StatsMetric::ThreadsOpenedVsClosed => (opened, closed, main, sub),
            _ => (opened, 0, main, sub),
        }
    }
}

/// Keeps `DAY_MS` referenced for callers needing a day span.
pub const fn day_ms() -> i64 {
    DAY_MS
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::Project;
    use chrono::FixedOffset;
    use serde_json::json;

    fn utc() -> FixedOffset {
        FixedOffset::east_opt(0).unwrap()
    }

    fn ms(y: i32, m: u32, d: u32, h: u32) -> i64 {
        utc()
            .with_ymd_and_hms(y, m, d, h, 0, 0)
            .unwrap()
            .timestamp_millis()
    }

    fn thread(
        id: &str,
        created: &str,
        archived: Option<&str>,
        project: Option<&str>,
    ) -> ThreadSummary {
        ThreadSummary {
            id: id.into(),
            provider: "claude".into(),
            account_id: "claude-1".into(),
            model_in_use: Some("claude-opus-5-5".into()),
            created_at: Some(created.into()),
            archived_at: archived.map(str::to_owned),
            projects: project.map(|p| {
                vec![Project {
                    id: p.into(),
                    title: p.into(),
                    ..Default::default()
                }]
            }),
            ..Default::default()
        }
    }

    fn logins() -> RunnerLogins {
        RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "claude-1", "provider": "claude", "email": "mike@gmail.com" },
                { "id": "codex-1", "provider": "codex", "email": "mike@convex.dev" }
            ],
            "pools": [
                { "id": "main", "title": "Main", "accountIds": ["claude-1"] },
                { "id": "convex", "title": "Convex", "accountIds": ["codex-1"] }
            ],
            "defaults": { "cwd": "/tmp" }
        }))
    }

    #[test]
    fn counts_threads_streak_and_project_breakdown() {
        let mut sample = thread("sample", "2026-12-11T10:00:00Z", None, Some("Demo"));
        sample.sample = Some(true);
        let threads = [
            thread(
                "t1",
                "2026-12-09T10:00:00Z",
                Some("2026-12-09T12:00:00Z"),
                Some("Threadbear"),
            ),
            thread(
                "t2",
                "2026-12-10T10:00:00Z",
                Some("2026-12-10T15:00:00Z"),
                Some("Threadbear"),
            ),
            thread("t3", "2026-12-11T08:00:00Z", None, Some("Walkies")),
            sample,
        ];
        let prefs = NewThreadStatsPrefs {
            open: true,
            view: StatsView::Grid,
            metric: StatsMetric::ThreadsOpened,
            breakdown: StatsBreakdown::Project,
            range: StatsRange::Days7,
            period: StatsPeriod::Day,
        };
        let snap = compute_snapshot(
            threads.iter(),
            None,
            &logins(),
            &prefs,
            12,
            ms(2026, 12, 11, 12),
            &utc(),
        );
        assert_eq!(snap.kpis[0].value, "3");
        // Seven days reach back past the first thread.
        assert_eq!(snap.kpis[0].label, "opened (all time)");
        assert_eq!(snap.kpis[1].value, "2");
        assert_eq!(snap.kpis[2].value, "3");
        assert_eq!(snap.kpis[2].label, "by you");
        assert_eq!(snap.kpis[3].value, "1");
        assert_eq!(snap.kpis[4].value, "3d");
        assert_eq!(snap.categories.len(), 2);
        assert_eq!(snap.categories[0].name, "Threadbear");
        assert_eq!(snap.categories[0].total, 2);
        assert_eq!(snap.categories[1].name, "Walkies");
        assert_eq!(snap.categories[1].total, 1);
    }

    #[test]
    fn headline_numbers_follow_the_range_period_and_metric() {
        let threads = [
            thread(
                "old",
                "2026-10-01T10:00:00Z",
                Some("2026-10-02T10:00:00Z"),
                None,
            ),
            thread(
                "t1",
                "2026-12-01T10:00:00Z",
                Some("2026-12-10T09:00:00Z"),
                None,
            ),
            thread(
                "t2",
                "2026-12-10T10:00:00Z",
                Some("2026-12-11T11:30:00Z"),
                None,
            ),
            thread("t3", "2026-12-11T08:00:00Z", None, None),
        ];
        let snap_for = |prefs: &NewThreadStatsPrefs| {
            compute_snapshot(
                threads.iter(),
                None,
                &logins(),
                prefs,
                12,
                ms(2026, 12, 11, 12),
                &utc(),
            )
        };
        let mut prefs = NewThreadStatsPrefs {
            open: true,
            range: StatsRange::Active,
            ..Default::default()
        };
        // Active covers everything there is: the whole count shows.
        let snap = snap_for(&prefs);
        assert_eq!(snap.kpis[0].value, "4");
        assert_eq!(snap.kpis[0].label, "opened (all time)");
        assert_eq!(snap.kpis[1].value, "3");

        prefs.range = StatsRange::Days7;
        let snap = snap_for(&prefs);
        assert_eq!(snap.kpis[0].value, "2");
        assert_eq!(snap.kpis[0].label, "opened (7d)");
        assert_eq!(snap.kpis[1].value, "2");

        // An hourly chart shows the last day (two on the 7-day range).
        prefs.range = StatsRange::Days30;
        prefs.view = StatsView::Bars;
        prefs.period = StatsPeriod::Hour;
        let snap = snap_for(&prefs);
        assert_eq!(snap.kpis[0].value, "1");
        assert_eq!(snap.kpis[0].label, "opened (24h)");
        assert_eq!(snap.kpis[1].value, "1");
        // The Grid is by day whatever the period.
        prefs.view = StatsView::Grid;
        assert_eq!(snap_for(&prefs).kpis[0].label, "opened (30d)");

        prefs.metric = StatsMetric::ThreadsClosed;
        prefs.range = StatsRange::Active;
        let snap = snap_for(&prefs);
        assert!(
            snap.default_readout.starts_with("Peak 1 closed on"),
            "{}",
            snap.default_readout
        );
    }

    #[test]
    fn aggregates_tokens_by_provider_and_pool() {
        let stats = usage::Stats {
            ready: true,
            tokens: vec![
                usage::AccountTokens {
                    account_id: "claude-1".into(),
                    hours: vec![usage::Hour {
                        start: ms(2026, 12, 11, 9),
                        input: 1_000_000,
                        output: 500_000,
                        cache_read: 9_000_000,
                        cache_write: 500_000,
                    }],
                },
                usage::AccountTokens {
                    account_id: "codex-1".into(),
                    hours: vec![usage::Hour {
                        start: ms(2026, 12, 11, 10),
                        input: 2_000_000,
                        output: 200_000,
                        cache_read: 800_000,
                        cache_write: 0,
                    }],
                },
            ],
            limits: Vec::new(),
            spend: Vec::new(),
            ..Default::default()
        };
        let prefs = NewThreadStatsPrefs {
            open: true,
            view: StatsView::Bars,
            metric: StatsMetric::TokensTotal,
            breakdown: StatsBreakdown::Pool,
            range: StatsRange::Days7,
            period: StatsPeriod::Day,
        };
        let snap = compute_snapshot(
            std::iter::empty(),
            Some(&stats),
            &logins(),
            &prefs,
            12,
            ms(2026, 12, 11, 12),
            &utc(),
        );
        assert!(snap.is_token);
        assert_eq!(snap.kpis[0].value, "14.0M");
        assert_eq!(snap.kpis[1].value, "3.5M");
        assert_eq!(snap.kpis[2].value, "700k");
        assert_eq!(snap.categories[0].name, "Main");
        assert_eq!(snap.categories[0].total, 11_000_000);
        assert_eq!(snap.categories[1].name, "Convex");
        assert_eq!(snap.categories[1].total, 3_000_000);
    }

    #[test]
    fn defaults_to_grid_and_no_split_categories() {
        let prefs = NewThreadStatsPrefs::default();
        assert!(!prefs.open);
        assert_eq!(prefs.view, StatsView::Grid);
        assert_eq!(prefs.breakdown, StatsBreakdown::None);
        let snap = compute_snapshot(
            std::iter::empty(),
            None,
            &logins(),
            &prefs,
            12,
            ms(2026, 12, 11, 12),
            &utc(),
        );
        assert!(snap.categories.is_empty());
        assert_eq!(snap.calendar_weeks, 12);
        assert_eq!(snap.calendar.len(), 12 * 7);
    }
}
