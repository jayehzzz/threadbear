// What the new-thread page works out: which pool and login a draft starts on
// (Pools.swift, AccountUsageText.pickAccount, AppModel.newThreadAccountId), the
// note under the composer and the room cards (NewThreadNote and AccountRoomCard
// in DetailView.swift, AccountName, AccountUsageText). The Swift types' names
// are in the comments; `desktop/gpui/src/new_thread.rs` draws what's here.
use crate::inbox::{folder_name, parse_ms};
use crate::logins::{provider_title, short_account_name, Account, Pool, RunnerLogins};
use chrono::{DateTime, Datelike, Duration, TimeZone, Timelike};
use serde_json::Value;
use std::collections::HashMap;

// ---- Usage ----

/// `UsageWindow`, what `AccountUsageText` reads of one.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageWindow {
    /// "five_hour", "weekly", "weekly_model", ...
    pub kind: String,
    pub title: String,
    pub remaining_percent: f64,
    /// Milliseconds since the epoch.
    pub resets_at: Option<i64>,
}

/// `AccountUsage`, read leniently from the `Value` an `Account` keeps.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AccountUsage {
    pub windows: Vec<UsageWindow>,
    pub blocked: bool,
}

/// The account's usage, if the runner sent any.
pub fn usage_of(account: &Account) -> Option<AccountUsage> {
    // A signed-out login has no room for anything, as the runner's pools
    // have it (docs/protocol/settings.md, Pools, "Signed out").
    if (account.signed_out || account.plan_ended) && account.usage.is_none() {
        return Some(AccountUsage {
            windows: Vec::new(),
            blocked: true,
        });
    }
    let v = account.usage.as_ref()?;
    Some(AccountUsage {
        windows: v["windows"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|w: &Value| {
                        Some(UsageWindow {
                            kind: w["kind"].as_str()?.to_owned(),
                            title: w["title"].as_str().unwrap_or("").to_owned(),
                            remaining_percent: w["remainingPercent"].as_f64()?,
                            resets_at: w["resetsAt"].as_str().and_then(parse_ms),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
        blocked: v["blocked"].as_bool().unwrap_or(false)
            || account.signed_out
            || account.plan_ended,
    })
}

/// `AccountUsageText.mainWindows`: the 5-hour and weekly windows, the two
/// that decide whether there's room.
pub fn main_windows(usage: &AccountUsage) -> Vec<&UsageWindow> {
    ["five_hour", "weekly"]
        .iter()
        .filter_map(|kind| usage.windows.iter().find(|w| w.kind == *kind))
        .collect()
}

/// `AccountUsageText.tightest`: the tighter of the main windows, the one
/// that runs out first (the first of a tie, as `min` keeps it).
pub fn tightest(usage: &AccountUsage) -> Option<&UsageWindow> {
    main_windows(usage).into_iter().min_by(|a, b| {
        a.remaining_percent
            .partial_cmp(&b.remaining_percent)
            .unwrap_or(std::cmp::Ordering::Equal)
    })
}

/// The card can show a model-group quota when a provider has no account-wide
/// limit. Keep this separate from `room`, which controls login selection.
fn card_tightest(usage: &AccountUsage) -> Option<&UsageWindow> {
    tightest(usage).or_else(|| {
        usage
            .windows
            .iter()
            .filter(|w| matches!(w.kind.as_str(), "model_five_hour" | "model_weekly"))
            .min_by(|a, b| {
                a.remaining_percent
                    .partial_cmp(&b.remaining_percent)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    })
}

/// `AccountUsageText.room`.
pub fn room(usage: &AccountUsage) -> Option<f64> {
    tightest(usage).map(|w| w.remaining_percent)
}

/// `AccountUsageText.percent`: whole numbers, never "100%" for 99.6.
pub fn percent(value: f64) -> String {
    format!("{}%", value.floor() as i64)
}

fn short_name(window: &UsageWindow) -> String {
    match window.kind.as_str() {
        "five_hour" => "5h".to_owned(),
        "weekly" => "week".to_owned(),
        _ => window.title.clone(),
    }
}

/// `AccountUsageText.roomLine`: "5h 89% · week 78% left", or "Limit reached".
pub fn room_line(usage: Option<&AccountUsage>) -> Option<String> {
    let usage = usage?;
    if usage.blocked {
        return Some("Limit reached".to_owned());
    }
    let main = main_windows(usage);
    if main.is_empty() {
        let window = card_tightest(usage)?;
        return Some(format!(
            "{} left · {}",
            percent(window.remaining_percent),
            window.title
        ));
    }
    Some(format!(
        "{} left",
        main.iter()
            .map(|w| format!("{} {}", short_name(w), percent(w.remaining_percent)))
            .collect::<Vec<_>>()
            .join(" · ")
    ))
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// `AccountUsageText.clock`: "3:40 pm", "1 pm" on the hour.
pub fn clock<Tz: TimeZone>(d: &DateTime<Tz>) -> String {
    let (h, m) = (d.hour(), d.minute());
    let twelve = if h % 12 == 0 { 12 } else { h % 12 };
    let suffix = if h < 12 { "am" } else { "pm" };
    if m == 0 {
        format!("{twelve} {suffix}")
    } else {
        format!("{twelve}:{m:02} {suffix}")
    }
}

/// `AccountUsageText.dayName`: "tomorrow", "yesterday", else "Thu".
pub fn day_name<Tz: TimeZone>(d: &DateTime<Tz>, now: &DateTime<Tz>) -> String {
    if d.date_naive() == (now.clone() + Duration::days(1)).date_naive() {
        return "tomorrow".to_owned();
    }
    if d.date_naive() == (now.clone() - Duration::days(1)).date_naive() {
        return "yesterday".to_owned();
    }
    WEEKDAYS[d.weekday().num_days_from_sunday() as usize].to_owned()
}

/// `AccountUsageText.resetTime`: "now", "3:40 pm", "Thu 1 pm", "12 Nov".
pub fn reset_time<Tz: TimeZone>(date: &DateTime<Tz>, now: &DateTime<Tz>) -> String {
    if date <= now {
        return "now".to_owned();
    }
    if date.date_naive() == now.date_naive() {
        return clock(date);
    }
    let days = (date.date_naive() - now.date_naive()).num_days();
    if days < 7 {
        return format!("{} {}", day_name(date, now), clock(date));
    }
    format!("{} {}", date.day(), MONTHS[date.month0() as usize])
}

/// `AccountUsageText.resetTime`: "now", "3:40 pm", "Thu 1 pm", "12 Nov".
pub fn reset_words<Tz: TimeZone>(at: i64, now: i64, zone: &Tz) -> String {
    match (
        zone.timestamp_millis_opt(at).single(),
        zone.timestamp_millis_opt(now).single(),
    ) {
        (Some(at), Some(now)) => reset_time(&at, &now),
        _ => String::new(),
    }
}

/// Rough reset time without a clock when a day is enough: "now", "3:40 pm"
/// today, "tomorrow", "Thu", "12 Nov".
pub fn reset_day<Tz: TimeZone>(date: &DateTime<Tz>, now: &DateTime<Tz>) -> String {
    if date <= now {
        return "now".to_owned();
    }
    if date.date_naive() == now.date_naive() {
        return clock(date);
    }
    let days = (date.date_naive() - now.date_naive()).num_days();
    if days < 7 {
        return day_name(date, now);
    }
    format!("{} {}", date.day(), MONTHS[date.month0() as usize])
}

/// `reset_day` for millisecond timestamps: "now", "3:40 pm", "tomorrow", "Thu", "12 Nov".
pub fn reset_day_words<Tz: TimeZone>(at: i64, now: i64, zone: &Tz) -> String {
    match (
        zone.timestamp_millis_opt(at).single(),
        zone.timestamp_millis_opt(now).single(),
    ) {
        (Some(at), Some(now)) => reset_day(&at, &now),
        _ => String::new(),
    }
}

/// `AccountUsageText.tooltip`: "mike@example.com: 5-hour 89% left, weekly
/// 78% left, resets Thu 1 pm."
pub fn room_tooltip<Tz: TimeZone>(account: &Account, now: &DateTime<Tz>) -> String {
    let mut text = account.name();
    if let Some(note) = account.note.as_deref().filter(|n| !n.is_empty()) {
        text.push_str(&format!(" ({note})"));
    }
    if account.plan_ended {
        return format!("{text}: Plan ended.");
    }
    let Some(usage) = usage_of(account) else {
        return text;
    };
    let main = main_windows(&usage);
    let display: Vec<&UsageWindow> = if main.is_empty() {
        usage
            .windows
            .iter()
            .filter(|w| matches!(w.kind.as_str(), "model_five_hour" | "model_weekly"))
            .collect()
    } else {
        main.clone()
    };
    if usage.blocked {
        let reset = display
            .iter()
            .filter(|w| w.remaining_percent < 1.)
            .filter_map(|w| w.resets_at)
            .min()
            .or_else(|| display.iter().filter_map(|w| w.resets_at).min());
        let line = match reset {
            Some(ms) => format!("Limit reached, resets {}", reset_time(&at(ms, now), now)),
            None => "Limit reached".to_owned(),
        };
        return format!("{text}: {line}.");
    }
    if display.is_empty() {
        return text;
    }
    let mut words = display
        .iter()
        .map(|w| format!("{} {} left", w.title, percent(w.remaining_percent)))
        .collect::<Vec<_>>()
        .join(", ");
    if let Some(ms) = card_tightest(&usage).and_then(|w| w.resets_at) {
        words.push_str(&format!(", resets {}", reset_time(&at(ms, now), now)));
    }
    format!("{text}: {words}.")
}

/// A moment in milliseconds in the same zone as `reference`.
fn at<Tz: TimeZone>(ms: i64, reference: &DateTime<Tz>) -> DateTime<Tz> {
    reference
        .timezone()
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(|| reference.clone())
}

// ---- Names ----

fn local_part(address: &str) -> &str {
    address.split('@').next().unwrap_or(address)
}

fn domain_part(address: &str) -> Option<String> {
    let at = address.find('@')?;
    let first = address[at + 1..].split('.').next().unwrap_or("");
    (!first.is_empty()).then(|| first.to_owned())
}

/// `AccountName.login`: the first part of its email's domain ("acme" for
/// sam@acme.io), or the part before the @ when another login shares that
/// domain, else the whole address. Codex reads as `short` has it.
pub fn login_name(id: &str, accounts: &[Account]) -> String {
    let Some(account) = accounts.iter().find(|a| a.id == id) else {
        return id.to_owned();
    };
    if account.provider_id() == "codex" {
        return short_account_name(id, accounts);
    }
    let full = account.name();
    let Some(domain) = domain_part(&full) else {
        return full;
    };
    let siblings: Vec<String> = accounts
        .iter()
        .filter(|a| a.id != id && a.provider_id() == account.provider_id())
        .map(Account::name)
        .collect();
    if !siblings
        .iter()
        .any(|s| domain_part(s).as_deref() == Some(domain.as_str()))
    {
        return domain;
    }
    let local = local_part(&full).to_owned();
    if siblings.iter().any(|s| local_part(s) == local) {
        full
    } else {
        local
    }
}

/// `AccountName.label`: a name for a card, where a whole address doesn't fit.
pub fn account_label(id: &str, accounts: &[Account]) -> String {
    let Some(account) = accounts.iter().find(|a| a.id == id) else {
        return id.to_owned();
    };
    if account.provider_id() == "codex" {
        return short_account_name(id, accounts);
    }
    let full = account.name();
    let Some(at) = full.find('@') else {
        return full;
    };
    let siblings: Vec<String> = accounts
        .iter()
        .filter(|a| a.id != id && a.provider_id() == account.provider_id())
        .map(Account::name)
        .collect();
    let local = local_part(&full).to_owned();
    if !siblings.iter().any(|s| local_part(s) == local) {
        return local;
    }
    let domain = |address: &str| {
        address
            .split('@')
            .nth(1)
            .unwrap_or(address)
            .split('.')
            .next()
            .unwrap_or("")
            .to_owned()
    };
    let own = domain(&full[at..]);
    if own.is_empty() || siblings.iter().any(|s| domain(s) == own) {
        full
    } else {
        own
    }
}

// ---- Picking ----

/// The runner's `MIN_ROOM_PERCENT` (1%, so a login is used until it's
/// all but out rather than leaving 10% of each week unspent) and the Swift
/// app's `chipWarning`. The frozen Swift app's `pickFloor` stays at 10.
pub const PICK_FLOOR: f64 = 1.;
pub const CHIP_WARNING: f64 = 25.;

fn is_eligible(account: &Account) -> bool {
    let usage = usage_of(account);
    if usage.as_ref().is_some_and(|u| u.blocked) {
        return false;
    }
    if account.note.as_deref().is_some_and(|n| !n.is_empty()) {
        return false;
    }
    !usage
        .as_ref()
        .and_then(room)
        .is_some_and(|r| r < PICK_FLOOR)
}

/// `AccountUsageText.pickAccount`: the runner's rule for the account a new
/// thread starts on (see its Swift comment): the last-used account's provider,
/// never one that's blocked, nearly out or has a note; most room wins, the
/// last used on a tie; with every candidate skipped, the last-used one.
pub fn pick_account(accounts: &[Account], last_used: Option<&str>) -> Option<String> {
    if accounts.is_empty() {
        return None;
    }
    let last = accounts.iter().find(|a| Some(a.id.as_str()) == last_used);
    let provider = last.map_or(accounts[0].provider_id(), Account::provider_id);
    let eligible: Vec<&Account> = accounts
        .iter()
        .filter(|a| a.provider_id() == provider && is_eligible(a))
        .collect();
    let fallback = last.map(|a| a.id.clone());
    if let Some(last) = last {
        if eligible.iter().any(|a| a.id == last.id)
            && usage_of(last).as_ref().and_then(room).is_none()
        {
            return Some(last.id.clone());
        }
    }
    let known: Vec<(&Account, f64)> = eligible
        .iter()
        .filter_map(|a| usage_of(a).as_ref().and_then(room).map(|r| (*a, r)))
        .collect();
    let Some(best) = known
        .iter()
        .map(|(_, r)| *r)
        .max_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
    else {
        return fallback;
    };
    if let Some(last) = last {
        if known.iter().any(|(a, r)| a.id == last.id && *r >= best) {
            return Some(last.id.clone());
        }
    }
    // `max` keeps the last of equals; the first in the runner's order wins a tie.
    known
        .iter()
        .find(|(_, r)| *r == best)
        .map(|(a, _)| a.id.clone())
        .or(fallback)
}

/// `Pools.forFolder`: the pool whose `folders` hold `cwd`, the most specific
/// folder winning. The runner has the same rule.
pub fn pool_for_folder(pools: &[Pool], cwd: &str, home: &str) -> Option<String> {
    let folder = normalised(cwd, home);
    if folder.is_empty() {
        return None;
    }
    let mut best: Option<(String, usize)> = None;
    for pool in pools {
        for entry in &pool.folders {
            let root = normalised(entry, home);
            if root.is_empty() {
                continue;
            }
            let inside = folder == root
                || folder.starts_with(&if root == "/" {
                    "/".to_owned()
                } else {
                    format!("{root}/")
                });
            if inside && best.as_ref().is_none_or(|(_, length)| root.len() > *length) {
                best = Some((pool.id.clone(), root.len()));
            }
        }
    }
    best.map(|(id, _)| id)
}

/// The pool a thread's folder keeps it on (`Pool.keepThreads`): the one the
/// runner last saw it kept on (`keptPoolId`, which knows a worktree's repo and
/// a folder it has left), else its folder's.
pub fn kept_pool<'a>(
    pools: &'a [Pool],
    kept_id: Option<&str>,
    cwd: &str,
    home: &str,
) -> Option<&'a Pool> {
    let keeps = |id: &str| pools.iter().find(|p| p.id == id && p.keep_threads);
    pool_for_folder(pools, cwd, home)
        .and_then(|id| keeps(&id))
        .or_else(|| kept_id.and_then(keeps))
}

fn normalised(path: &str, home: &str) -> String {
    let mut text = path.trim().to_owned();
    if text == "~" {
        text = home.to_owned();
    } else if let Some(rest) = text.strip_prefix("~/") {
        text = format!("{home}/{rest}");
    }
    while text.len() > 1 && text.ends_with('/') {
        text.pop();
    }
    text
}

/// `Pools.newThreadPool`: the one its folder keeps its threads on, else the
/// one Mike picked for this draft, else its
/// folder's, else the one he last picked, else the runner's default, else the
/// first. A pool that's gone is skipped, and so is one kept for certain
/// folders past the folder step: picked once elsewhere, it mustn't follow
/// him into every other folder (6 Dec 2026). None only with no pools at all.
pub fn new_thread_pool(
    pools: &[Pool],
    picked: Option<&str>,
    cwd: &str,
    home: &str,
    last: Option<&str>,
    runner_default: Option<&str>,
) -> Option<String> {
    if let Some(kept) = kept_pool(pools, None, cwd, home) {
        return Some(kept.id.clone());
    }
    let has = |id: &str| pools.iter().any(|p| p.id == id);
    if let Some(picked) = picked.filter(|p| has(p)) {
        return Some(picked.to_owned());
    }
    if let Some(folder) = pool_for_folder(pools, cwd, home) {
        return Some(folder);
    }
    let open = |id: &&str| pools.iter().any(|p| p.id == *id && p.folders.is_empty());
    if let Some(last) = last.filter(open) {
        return Some(last.to_owned());
    }
    if let Some(default) = runner_default.filter(open) {
        return Some(default.to_owned());
    }
    // With every pool kept for folders, the runner's word, as it has it.
    pools
        .iter()
        .find(|p| p.folders.is_empty())
        .map(|p| p.id.as_str())
        .or(runner_default.filter(|p| has(p)))
        .or(pools.first().map(|p| p.id.as_str()))
        .map(str::to_owned)
}

/// `Pools.logins`: the pool's logins the runner has, in the pool's order,
/// optionally only one provider's.
pub fn pool_logins<'a>(
    pool: &Pool,
    accounts: &'a [Account],
    provider: Option<&str>,
) -> Vec<&'a Account> {
    pool.account_ids
        .iter()
        .filter_map(|id| accounts.iter().find(|a| a.id == *id))
        .filter(|a| provider.is_none_or(|p| a.provider_id() == p))
        .collect()
}

/// `Pools.providers`: the providers in the pool, in the order its logins name them.
pub fn pool_providers(pool: &Pool, accounts: &[Account]) -> Vec<String> {
    let mut seen = Vec::new();
    for account in pool_logins(pool, accounts, None) {
        let provider = account.provider_id().to_owned();
        if !seen.contains(&provider) {
            seen.push(provider);
        }
    }
    seen
}

/// The logins not in any pool, optionally only one provider's, in the runner's order.
pub fn unpooled_logins<'a>(
    pools: &[Pool],
    accounts: &'a [Account],
    provider: Option<&str>,
) -> Vec<&'a Account> {
    accounts
        .iter()
        .filter(|a| !pools.iter().any(|p| p.account_ids.contains(&a.id)))
        .filter(|a| provider.is_none_or(|p| a.provider_id() == p))
        .collect()
}

/// The providers of logins not in any pool, Claude then Codex then any others in order.
pub fn unpooled_providers(pools: &[Pool], accounts: &[Account]) -> Vec<String> {
    let mut order: Vec<String> = Vec::new();
    for account in unpooled_logins(pools, accounts, None) {
        let provider = account.provider_id().to_owned();
        if !order.contains(&provider) {
            order.push(provider);
        }
    }
    let rank = |p: &str| match p {
        "claude" => 0,
        "codex" => 1,
        _ => 2,
    };
    let mut indexed: Vec<(usize, String)> = order.into_iter().enumerate().collect();
    indexed.sort_by_key(|(i, p)| (rank(p), *i));
    indexed.into_iter().map(|(_, p)| p).collect()
}

/// The unpooled login of `provider` to pin to when picking a model from "No pool":
/// `current` if it is already one of them, else the one with the most known room
/// among those with room, else the first with room (usage unknown), else the first.
/// Notes don't disqualify a login here: the user explicitly chose "No pool".
pub fn pick_unpooled_login(
    pools: &[Pool],
    accounts: &[Account],
    provider: &str,
    current: Option<&str>,
) -> Option<String> {
    let own = unpooled_logins(pools, accounts, Some(provider));
    if let Some(current) = current {
        if own.iter().any(|a| a.id == current) {
            return Some(current.to_owned());
        }
    }
    let mut best: Option<(&Account, f64)> = None;
    for login in own.iter().copied().filter(|a| has_room(a)) {
        let Some(login_room) = usage_of(login).as_ref().and_then(room) else {
            continue;
        };
        if best.is_none_or(|(_, have)| login_room > have) {
            best = Some((login, login_room));
        }
    }
    if let Some((login, _)) = best {
        return Some(login.id.clone());
    }
    own.iter()
        .find(|a| has_room(a))
        .or(own.first())
        .map(|a| a.id.clone())
}

/// `AccountUsageText.ChipBadge`: after a chip's title, "· 12%" in orange
/// when a login is running out, "Limit reached" in red at its limit.
#[derive(Clone, Debug, PartialEq)]
pub enum ChipBadge {
    Low(String),
    Blocked,
    /// "Signed out" in red: no turn runs on it until it's signed in again.
    SignedOut,
    /// "Plan ended" in red: its paid plan lapsed, so no turn runs on it.
    PlanEnded,
}

impl ChipBadge {
    /// Red: nothing runs on it now.
    pub fn is_stop(&self) -> bool {
        matches!(
            self,
            ChipBadge::Blocked | ChipBadge::SignedOut | ChipBadge::PlanEnded
        )
    }
}

/// `AccountUsageText.chipBadge`, for one login.
pub fn chip_badge(account: Option<&Account>) -> Option<ChipBadge> {
    if account.is_some_and(|a| a.plan_ended) {
        return Some(ChipBadge::PlanEnded);
    }
    if account.is_some_and(|a| a.signed_out) {
        return Some(ChipBadge::SignedOut);
    }
    let usage = usage_of(account?)?;
    if usage.blocked {
        return Some(ChipBadge::Blocked);
    }
    let left = room(&usage)?;
    (left < CHIP_WARNING).then(|| ChipBadge::Low(percent(left)))
}

/// The most room any login in `logins` has, a blocked one counting as none.
pub fn best_room_of(logins: &[&Account]) -> Option<f64> {
    logins
        .iter()
        .filter_map(|a| {
            let usage = usage_of(a)?;
            if usage.blocked {
                Some(0.)
            } else {
                room(&usage)
            }
        })
        .fold(None, |best: Option<f64>, r| {
            Some(best.map_or(r, |b| b.max(r)))
        })
}

/// `Pools.bestRoom`: the most room any of its logins has, a blocked one
/// counting as none.
pub fn best_room(pool: &Pool, accounts: &[Account]) -> Option<f64> {
    best_room_of(&pool_logins(pool, accounts, None))
}

/// A group's badge (pool or unpooled bucket): only once every login in it is
/// running out (or all are at their limit).
pub fn group_chip_badge(logins: &[&Account]) -> Option<ChipBadge> {
    if logins.is_empty() {
        return None;
    }
    let usages: Vec<Option<AccountUsage>> = logins.iter().map(|a| usage_of(a)).collect();
    if usages.iter().all(|u| u.as_ref().is_some_and(|u| u.blocked)) {
        return Some(ChipBadge::Blocked);
    }
    let low = usages.iter().all(|u| match u {
        Some(u) if u.blocked => true,
        Some(u) => room(u).is_some_and(|r| r < CHIP_WARNING),
        None => false,
    });
    if !low {
        return None;
    }
    best_room_of(logins).map(|best| ChipBadge::Low(percent(best)))
}

/// `Pools.chipBadge`: the model chip's badge on a pool thread, only once
/// every login in the pool is running out (or all are at their limit).
pub fn pool_chip_badge(pool: &Pool, accounts: &[Account]) -> Option<ChipBadge> {
    group_chip_badge(&pool_logins(pool, accounts, None))
}

/// `AccountUsageText.switchTarget`: where a thread that hit its limit could
/// go: the login with the most room (known, and at least the floor), on the
/// same provider first, never one with a note or at its limit.
pub fn switch_target<'a>(accounts: &'a [Account], from: &str) -> Option<&'a Account> {
    switch_targets(accounts, from).into_iter().next()
}

/// Every login `switch_target` could pick, best first: the same provider's,
/// then the rest, each by most room. The limit box's Continue now on menu
/// (Mike, 12 Nov: a drop-down of the logins to carry on with).
pub fn switch_targets<'a>(accounts: &'a [Account], from: &str) -> Vec<&'a Account> {
    let room_of = |a: &Account| usage_of(a).as_ref().and_then(room);
    let provider = accounts
        .iter()
        .find(|a| a.id == from)
        .map(|a| a.provider_id());
    let mut list: Vec<&'a Account> = accounts
        .iter()
        .filter(|a| a.id != from && is_eligible(a) && room_of(a).is_some())
        .collect();
    // Stable, so a tie keeps the logins' own order.
    list.sort_by(|a, b| {
        let other = |x: &Account| Some(x.provider_id()) != provider;
        other(a).cmp(&other(b)).then(
            room_of(b)
                .partial_cmp(&room_of(a))
                .unwrap_or(std::cmp::Ordering::Equal),
        )
    });
    list
}

/// A row of that menu: "mike (78% left)".
pub fn continue_title(target: &Account, accounts: &[Account]) -> String {
    let mut title = short_account_name(&target.id, accounts);
    if let Some(left) = usage_of(target).as_ref().and_then(room) {
        title.push_str(&format!(" ({} left)", percent(left)));
    }
    title
}

/// `AccountUsageText.switchTitle`: "Switch to mike (78% left)".
pub fn switch_title(target: &Account, accounts: &[Account]) -> String {
    let mut title = format!("Switch to {}", short_account_name(&target.id, accounts));
    if let Some(left) = usage_of(target).as_ref().and_then(room) {
        title.push_str(&format!(" ({} left)", percent(left)));
    }
    title
}

/// `Pools.hasRoom`: not blocked, and at or over the floor (or usage unknown).
pub fn has_room(account: &Account) -> bool {
    let Some(usage) = usage_of(account) else {
        return true;
    };
    !usage.blocked && !room(&usage).is_some_and(|r| r < PICK_FLOOR)
}

/// `usage.resets`: a Codex login's usage resets left (docs/protocol/settings.md,
/// Pools, "Usage resets"), and when the soonest expires (ms).
#[derive(Clone, Debug, PartialEq)]
pub struct UsageResets {
    pub available: u64,
    pub next_expires_at: Option<i64>,
}

pub fn resets_of(account: &Account) -> Option<UsageResets> {
    let r = account.usage.as_ref()?.get("resets")?;
    Some(UsageResets {
        available: r["available"].as_u64()?,
        next_expires_at: r["nextExpiresAt"].as_str().and_then(parse_ms),
    })
}

/// The login the limit box offers to spend a usage reset on: the first of
/// `candidates` (the thread's own login, then its pool's) that is a Codex
/// login out of room with a reset left. Never by itself: Mike clicks it.
pub fn reset_target<'a>(candidates: impl IntoIterator<Item = &'a Account>) -> Option<&'a Account> {
    candidates.into_iter().find(|a| {
        a.provider_id() == "codex"
            && !a.signed_out
            && !has_room(a)
            && resets_of(a).is_some_and(|r| r.available > 0)
    })
}

/// The Use a reset button's tip: "Restores sam@example.com's 5-hour and
/// weekly limits now. 2 left, the next expires 2 Dec."
pub fn reset_tip<Tz: TimeZone>(
    target: &Account,
    accounts: &[Account],
    now: &DateTime<Tz>,
) -> String {
    let mut tip = format!(
        "Restores {}'s 5-hour and weekly limits now.",
        short_account_name(&target.id, accounts)
    );
    if let Some(r) = resets_of(target) {
        tip.push_str(&format!(" {} left", r.available));
        if let Some(at) = r
            .next_expires_at
            .and_then(|ms| now.timezone().timestamp_millis_opt(ms).single())
        {
            tip.push_str(&format!(", the next expires {}", reset_time(&at, now)));
        }
        tip.push('.');
    }
    tip
}

fn weekly_reset(account: &Account, now_ms: i64) -> f64 {
    let reset = usage_of(account).and_then(|u| {
        u.windows
            .iter()
            .find(|w| w.kind == "weekly")
            .and_then(|w| w.resets_at)
    });
    match reset {
        Some(ms) if ms > now_ms => (ms as f64 / 60_000.).round(),
        _ => f64::INFINITY,
    }
}

/// `Pools.pickLogin`: main logins before backups; within each tier, `current`
/// while it has room, else, of those with room, the one whose weekly window
/// resets soonest (the most room breaking a tie), as the runner's `pickInPool`;
/// else one whose usage isn't known, else the first.
pub fn pick_login(
    pool: &Pool,
    accounts: &[Account],
    provider: &str,
    current: Option<&str>,
    now_ms: i64,
) -> Option<String> {
    let own = pool_logins(pool, accounts, Some(provider));
    let (backup, main): (Vec<_>, Vec<_>) = own
        .into_iter()
        .partition(|a| crate::pools::is_backup(Some(pool), a));
    pick_ready_login(&main, current, now_ms)
        .or_else(|| pick_ready_login(&backup, current, now_ms))
        .or_else(|| main.first().or(backup.first()).map(|a| a.id.clone()))
}

fn pick_ready_login(own: &[&Account], current: Option<&str>, now_ms: i64) -> Option<String> {
    if let Some(current) = current {
        if own.iter().any(|a| a.id == current && has_room(a)) {
            return Some(current.to_owned());
        }
    }
    let open: Vec<&&Account> = own.iter().filter(|a| has_room(a)).collect();
    let mut best: Option<(String, f64, f64)> = None;
    for login in &open {
        let Some(login_room) = usage_of(login).as_ref().and_then(room) else {
            continue;
        };
        let reset = weekly_reset(login, now_ms);
        if best.as_ref().is_some_and(|(_, have_room, have_reset)| {
            !(reset < *have_reset || (reset == *have_reset && login_room > *have_room))
        }) {
            continue;
        }
        best = Some((login.id.clone(), login_room, reset));
    }
    if let Some((id, _, _)) = best {
        return Some(id);
    }
    own.iter().find(|a| has_room(a)).map(|a| a.id.clone())
}

/// `UsageGroups.byProvider`: Claude's logins, then Codex's, then the rest,
/// each in the runner's order. Flattened, as the room cards want them.
pub fn by_provider(accounts: &[Account]) -> Vec<&Account> {
    let mut order: Vec<String> = Vec::new();
    for a in accounts {
        if !order.iter().any(|p| p == a.provider_id()) {
            order.push(a.provider_id().to_owned());
        }
    }
    let rank = |p: &str| match p {
        "claude" => 0,
        "codex" => 1,
        _ => 2,
    };
    let mut indexed: Vec<(usize, &String)> = order.iter().enumerate().collect();
    indexed.sort_by_key(|(i, p)| (rank(p), *i));
    indexed
        .into_iter()
        .flat_map(|(_, p)| {
            accounts
                .iter()
                .filter(move |a| a.provider_id() == p.as_str())
        })
        .collect()
}

// ---- The draft ----

/// What Mike has picked for the next new thread (AppModel's newThread*);
/// each is cleared when it's sent, except what `Remembered` keeps.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NewThreadPicks {
    pub cwd: Option<String>,
    pub account: Option<String>,
    /// Display only. A pinned login can appear in more than one pool.
    pub pin_source: Option<String>,
    pub pool: Option<String>,
    pub provider: Option<String>,
    pub permission: Option<String>,
    pub project: Option<String>,
    /// The runner it starts on; None for this Mac.
    pub runner: Option<String>,
    pub runner_picked: bool,
    /// A virtual runner it starts on instead (`threads.create`'s
    /// `serviceId`), with `runner` None: the folder and login are this
    /// Mac's, as the runner here reads the repo and the login's email.
    pub service: Option<String>,
}

/// What the next new thread remembers across sends (AppModel's UserDefaults:
/// lastAccountId, lastPoolId, lastModels, lastEfforts). Saved in the app's
/// own settings file (desktop/gpui/src/prefs.rs).
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Remembered {
    pub last_account: Option<String>,
    pub last_account_by_provider: HashMap<String, String>,
    pub last_pool: Option<String>,
    pub last_pool_providers: HashMap<String, String>,
    pub last_models: HashMap<String, String>,
    pub last_efforts: HashMap<String, String>,
    /// The mode last picked in the new-thread composer: the next new thread
    /// starts on it too, as the model does (Mike, 13 Nov, after Ian kept
    /// landing back on Auto). Never Plan first, which is for one task.
    pub last_permission: Option<String>,
    /// The runner new threads start on ("Runs on"'s star), nil for this Mac.
    pub default_runner: Option<String>,
    /// Or the virtual runner they start on, when that has the star
    /// (`default_runner` is None then).
    pub default_service: Option<String>,
}

impl Remembered {
    /// AppModel.rememberLastAccount.
    pub fn used_account(&mut self, account: &str, provider: &str) {
        self.last_account = Some(account.to_owned());
        self.last_account_by_provider
            .insert(provider.to_owned(), account.to_owned());
    }

    /// AppModel.rememberPool. A pool kept for certain folders keeps its
    /// provider but isn't the last pool: it's for that draft only.
    pub fn used_pool(&mut self, pool: &str, folder_kept: bool, provider: Option<&str>) {
        if folder_kept {
            if self.last_pool.as_deref() == Some(pool) {
                self.last_pool = None;
            }
        } else {
            self.last_pool = Some(pool.to_owned());
        }
        if let Some(provider) = provider {
            self.last_pool_providers
                .insert(pool.to_owned(), provider.to_owned());
        }
    }

    /// AppModel.remember(model:provider:); empty clears it.
    pub fn set_model(&mut self, provider: &str, model: Option<&str>) {
        match model.filter(|m| !m.is_empty()) {
            Some(m) => self.last_models.insert(provider.to_owned(), m.to_owned()),
            None => self.last_models.remove(provider),
        };
    }

    /// A mode picked for a new thread; Plan first isn't kept.
    pub fn set_permission(&mut self, mode: &str) {
        if matches!(mode, "full" | "ask" | "auto") {
            self.last_permission = Some(mode.to_owned());
        }
    }

    pub fn set_effort(&mut self, provider: &str, effort: Option<&str>) {
        if effort == Some(crate::composer::PERSISTENT_EFFORT) {
            // Persistent is an option on a single send, never a draft preference.
            return;
        }
        match effort.filter(|e| !e.is_empty()) {
            Some(e) => self.last_efforts.insert(provider.to_owned(), e.to_owned()),
            None => self.last_efforts.remove(provider),
        };
    }

    pub fn effort_for(&self, provider: &str) -> Option<String> {
        self.last_efforts.get(provider).cloned()
    }
}

/// One login's card on the page (AccountRoomCard).
#[derive(Clone, Debug, PartialEq)]
pub struct RoomCard {
    pub id: String,
    /// Provider id ("claude", "codex", "grok", "opencode", "antigravity", ...).
    pub provider: String,
    pub label: String,
    pub note: Option<String>,
    /// The roomLine, or "Nothing known yet".
    pub line: String,
    pub tooltip: String,
    pub selected: bool,
    /// How much of the tighter bar is filled, 0 to 1; none with nothing known.
    pub fraction: Option<f64>,
    /// 5-hour remaining fraction (0 to 1), when the login reports a 5-hour window.
    pub five_hour: Option<f64>,
    /// Weekly remaining fraction (0 to 1), when the login reports a weekly window;
    /// 0 when blocked/signed-out/plan-ended, None when room is unknown.
    pub weekly: Option<f64>,
    pub look: RoomLook,
}

/// A pool's logins grouped together under the new-thread composer.
#[derive(Clone, Debug, PartialEq)]
pub struct PoolRoomGroup {
    pub id: String,
    pub title: String,
    pub active: bool,
    pub cards: Vec<RoomCard>,
}

impl PoolRoomGroup {
    /// Leave one line of cards, reserving space for +N only when needed.
    /// A login pinned from the menu replaces the last visible card.
    pub fn take_overflow(&mut self, width: f32) -> Vec<RoomCard> {
        const STEP: f32 = 86.; // 80 for a card and 6 for the gap
        if self.cards.len() as f32 * STEP <= width + 6. {
            return Vec::new();
        }
        let count = ((width - 40.).max(0.) / STEP) as usize;
        if count == 0 {
            return std::mem::take(&mut self.cards);
        }
        if let Some(index) = self.cards.iter().position(|c| c.selected) {
            if index >= count {
                self.cards[count - 1..=index].rotate_right(1);
            }
        }
        self.cards.split_off(count)
    }
}

/// The bar's colour (AccountRoomCard.fill): grey with room, orange under a
/// quarter, red at the limit; `Blocked` also turns the words red.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoomLook {
    Ample,
    Low,
    Blocked,
}

/// The new-thread draft against a set of logins: what the composer's chips
/// and the note under it say.
pub struct Draft<'a> {
    pub logins: &'a RunnerLogins,
    pub picks: &'a NewThreadPicks,
    pub mem: &'a Remembered,
    pub home: &'a str,
    pub now_ms: i64,
}

impl Draft<'_> {
    /// Where it will start.
    pub fn cwd(&self) -> String {
        self.picks
            .cwd
            .clone()
            .unwrap_or_else(|| self.logins.defaults.cwd.clone())
    }

    /// `newThreadUsesPools`: pools are on when the draft's logins have them.
    pub fn uses_pools(&self) -> bool {
        !self.logins.pools.is_empty()
    }

    /// `AppModel.lastPoolId`.
    fn last_pool(&self) -> Option<&str> {
        self.mem
            .last_pool
            .as_deref()
            .or(self.logins.defaults.pool_id.as_deref())
    }

    /// The pool its folder keeps its threads on, if one does.
    fn kept(&self) -> Option<&Pool> {
        kept_pool(&self.logins.pools, None, &self.cwd(), self.home)
    }

    /// The login it's pinned to. Not one picked before a folder that keeps
    /// its threads on a pool without it: the runner wouldn't use it.
    fn pinned(&self) -> Option<&str> {
        let kept = self.kept();
        self.picks
            .account
            .as_deref()
            .filter(|a| kept.is_none_or(|p| p.account_ids.iter().any(|id| id == a)))
    }

    /// `AppModel.newThreadPoolId`: None when it's pinned to a login.
    pub fn pool_id(&self) -> Option<String> {
        if !self.uses_pools() || self.pinned().is_some() {
            return None;
        }
        new_thread_pool(
            &self.logins.pools,
            self.picks.pool.as_deref(),
            &self.cwd(),
            self.home,
            self.last_pool(),
            self.logins.defaults.pool_id.as_deref(),
        )
    }

    pub fn pool(&self) -> Option<&Pool> {
        self.pool_id().and_then(|id| self.logins.pool(&id))
    }

    /// `AppModel.newThreadProvider(in:)`.
    pub fn provider_in(&self, pool: &Pool) -> String {
        let providers = pool_providers(pool, &self.logins.accounts);
        if let Some(provider) = self
            .picks
            .provider
            .as_ref()
            .filter(|p| providers.contains(p))
        {
            return provider.clone();
        }
        let main: Vec<_> = providers
            .iter()
            .filter(|provider| {
                pool_logins(pool, &self.logins.accounts, Some(provider))
                    .iter()
                    .any(|a| !crate::pools::is_backup(Some(pool), a))
            })
            .cloned()
            .collect();
        let eligible = if main.is_empty() { &providers } else { &main };
        if let Some(provider) = self
            .mem
            .last_pool_providers
            .get(&pool.id)
            .filter(|p| eligible.contains(p))
        {
            return provider.clone();
        }
        eligible
            .first()
            .cloned()
            .unwrap_or_else(|| "claude".to_owned())
    }

    /// `AppModel.newThreadAccountId`.
    pub fn account_id(&self) -> String {
        if let Some(account) = self
            .pinned()
            .filter(|a| self.picks.runner.is_none() || self.logins.account(a).is_some())
        {
            return account.to_owned();
        }
        if let Some(pool) = self.pool() {
            let provider = self.provider_in(pool);
            if let Some(login) = pick_login(
                pool,
                &self.logins.accounts,
                &provider,
                self.mem
                    .last_account_by_provider
                    .get(&provider)
                    .map(String::as_str),
                self.now_ms,
            ) {
                return login;
            }
        }
        let last = self
            .mem
            .last_account
            .as_deref()
            .unwrap_or(&self.logins.defaults.account_id);
        // On another runner only one of its own logins will do, so nothing
        // picked means its default; on this Mac it's the last one used.
        let fallback = if self.picks.runner.is_some() {
            self.logins.defaults.account_id.clone()
        } else {
            last.to_owned()
        };
        pick_account(&self.logins.accounts, Some(last)).unwrap_or(fallback)
    }

    pub fn provider(&self) -> String {
        self.logins
            .account(&self.account_id())
            .map_or_else(|| "claude".to_owned(), |a| a.provider_id().to_owned())
    }

    /// `AppModel.newThreadPermission`: picked, else the last one picked for a
    /// new thread, else the runner's default, else full access.
    pub fn permission(&self) -> String {
        self.picks
            .permission
            .clone()
            .or_else(|| self.mem.last_permission.clone())
            .or_else(|| self.logins.defaults.permission_mode.clone())
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| "full".to_owned())
    }

    /// What the note names after "on": the pool, or the login.
    fn on(&self) -> String {
        match self.pool() {
            Some(pool) => format!("the {} pool", pool.title),
            None => {
                let account = self.account_id();
                if self.uses_pools() {
                    login_name(&account, &self.logins.accounts)
                } else {
                    short_account_name(&account, &self.logins.accounts)
                }
            }
        }
    }

    /// NewThreadNote's words: "Starts in misc on the Claude pool", or with
    /// another runner, "Starts in misc on bruce, with the Claude pool"; a
    /// runner whose hello hasn't come says only "Starts on bruce".
    pub fn note(&self, runner_name: Option<&str>, logins_known: bool) -> String {
        match runner_name {
            Some(name) if !logins_known => format!("Starts on {name}"),
            Some(name) => format!(
                "Starts in {} on {name}, with {}",
                short_folder(&self.cwd()),
                self.on()
            ),
            None => format!("Starts in {} on {}", short_folder(&self.cwd()), self.on()),
        }
    }

    /// NewThreadNote's tooltip.
    pub fn note_tip(&self, runner_name: Option<&str>) -> String {
        let cwd = self.cwd();
        let what = match self.pool() {
            Some(pool) => format!("the {} pool, which picks the login", pool.title),
            None => {
                let account = self.account_id();
                self.logins.account(&account).map_or(account, Account::name)
            }
        };
        match runner_name {
            Some(name) => format!("{cwd} on {name}, with {what}"),
            None => format!("{} on {what}", abbreviate_home(&cwd, self.home)),
        }
    }

    fn build_room_card<Tz: TimeZone>(
        &self,
        account: &Account,
        selected_id: &str,
        in_pool: bool,
        now: &DateTime<Tz>,
    ) -> RoomCard {
        let usage = usage_of(account);
        let tight = usage.as_ref().and_then(card_tightest);
        let blocked =
            account.signed_out || account.plan_ended || usage.as_ref().is_some_and(|u| u.blocked);
        let look = match tight {
            _ if blocked => RoomLook::Blocked,
            Some(t)
                if matches!(t.kind.as_str(), "five_hour" | "weekly")
                    && t.remaining_percent < 1. =>
            {
                RoomLook::Blocked
            }
            Some(t) if t.remaining_percent < CHIP_WARNING => RoomLook::Low,
            _ => RoomLook::Ample,
        };
        let five_hour = usage
            .as_ref()
            .and_then(|u| u.windows.iter().find(|w| w.kind == "five_hour"))
            .map(|w| {
                if account.signed_out || account.plan_ended {
                    0.
                } else {
                    (w.remaining_percent / 100.).clamp(0., 1.)
                }
            });
        let weekly = if account.signed_out || account.plan_ended {
            Some(0.)
        } else if let Some(u) = usage.as_ref() {
            if u.blocked {
                Some(0.)
            } else {
                u.windows
                    .iter()
                    .find(|window| window.kind == "weekly")
                    .or_else(|| {
                        u.windows
                            .iter()
                            .filter(|window| window.kind == "model_weekly")
                            .min_by(|a, b| a.remaining_percent.total_cmp(&b.remaining_percent))
                    })
                    .map(|window| (window.remaining_percent / 100.).clamp(0., 1.))
            }
        } else {
            None
        };
        RoomCard {
            id: account.id.clone(),
            provider: account.provider_id().to_owned(),
            label: account_label(&account.id, &self.logins.accounts),
            note: account.note.clone().filter(|n| !n.is_empty()),
            line: if account.plan_ended {
                "Plan ended".to_owned()
            } else if account.signed_out {
                "Signed out".to_owned()
            } else {
                room_line(usage.as_ref()).unwrap_or_else(|| "Nothing known yet".to_owned())
            },
            tooltip: room_tooltip(account, now),
            selected: !in_pool && account.id == selected_id,
            fraction: tight.map(|t| (t.remaining_percent / 100.).clamp(0., 1.)),
            five_hour,
            weekly,
            look,
        }
    }

    /// The login cards under the note (NewThreadNote's grid): the pool's
    /// logins, or every one when the draft isn't in a pool; empty unless
    /// there's more than one and any has usage to compare.
    pub fn room_cards<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> Vec<RoomCard> {
        let pool = self.pool();
        let selected = self.account_id();
        let cards: Vec<&Account> = by_provider(&self.logins.accounts)
            .into_iter()
            .filter(|a| pool.is_none_or(|p| p.account_ids.contains(&a.id)))
            .collect();
        if cards.len() <= 1 || !cards.iter().any(|a| a.usage.is_some()) {
            return Vec::new();
        }
        cards
            .iter()
            .map(|account| self.build_room_card(account, &selected, pool.is_some(), now))
            .collect()
    }

    /// Every pool's logins grouped for the compact strip under the composer:
    /// the active pool first, then the rest, or one unlabelled group when
    /// pools aren't configured. Empty unless there's more than one login and
    /// at least one reports usage.
    pub fn pool_room_groups<Tz: TimeZone>(&self, now: &DateTime<Tz>) -> Vec<PoolRoomGroup> {
        let all = by_provider(&self.logins.accounts);
        if all.len() <= 1 || !all.iter().any(|a| a.usage.is_some()) {
            return Vec::new();
        }
        let active_pool = self.pool();
        let selected = self.account_id();
        if self.logins.pools.is_empty() {
            let cards = all
                .into_iter()
                .map(|a| self.build_room_card(a, &selected, false, now))
                .collect();
            return vec![PoolRoomGroup {
                id: String::new(),
                title: String::new(),
                active: true,
                cards,
            }];
        }
        let mut ordered: Vec<&Pool> = Vec::with_capacity(self.logins.pools.len());
        if let Some(active) = active_pool {
            ordered.push(active);
        }
        let kept = self.kept();
        for p in &self.logins.pools {
            let offered = kept.is_none_or(|k| k.id == p.id);
            if offered && active_pool.is_none_or(|a| a.id != p.id) {
                ordered.push(p);
            }
        }
        let mut groups = Vec::new();
        for p in ordered {
            let is_active = active_pool.is_some_and(|a| a.id == p.id);
            let cards: Vec<RoomCard> = all
                .iter()
                .copied()
                .filter(|a| p.account_ids.contains(&a.id))
                .map(|a| self.build_room_card(a, &selected, active_pool.is_some(), now))
                .collect();
            if !cards.is_empty() {
                groups.push(PoolRoomGroup {
                    id: p.id.clone(),
                    title: p.title.clone(),
                    active: is_active,
                    cards,
                });
            }
        }
        groups
    }

    /// `threads.create`'s params for this draft (AppModel.newThreadRequest):
    /// the text, its pictures' JSON, and the folder, pool or login, model,
    /// effort and mode. `away` is a runner that hasn't said its logins yet.
    pub fn create_params(&self, text: &str, images: Vec<Value>, away: bool) -> Value {
        let mut out = serde_json::json!({ "text": text, "permissionMode": self.permission() });
        if !images.is_empty() {
            out["images"] = Value::Array(images);
        }
        if away {
            if let Some(cwd) = &self.picks.cwd {
                out["cwd"] = serde_json::json!(cwd);
            }
            return out;
        }
        out["cwd"] = serde_json::json!(self.cwd());
        if let Some(pool) = self.pool() {
            let provider = self.provider_in(pool);
            out["poolId"] = serde_json::json!(pool.id);
            // Which of a mixed pool's providers, as the model alone can't
            // always say (an OpenCode model called gpt-…).
            if pool_providers(pool, &self.logins.accounts).len() > 1 {
                out["provider"] = serde_json::json!(provider);
            }
            let mut model = self.mem.last_models.get(&provider).cloned();
            if model.is_none() && pool_providers(pool, &self.logins.accounts).len() > 1 {
                model = self
                    .logins
                    .defaults
                    .model_for(&provider)
                    .map(str::to_owned)
                    .or_else(|| {
                        self.logins
                            .account(&self.account_id())
                            .and_then(|a| a.default_model.clone())
                    });
            }
            if let Some(model) = model {
                out["model"] = serde_json::json!(model);
            }
            if let Some(effort) = self.mem.effort_for(&provider) {
                out["effort"] = serde_json::json!(effort);
            }
            return out;
        }
        let account = self.account_id();
        out["accountId"] = serde_json::json!(account);
        let provider = self
            .logins
            .account(&account)
            .map_or("claude", Account::provider_id)
            .to_owned();
        if let Some(model) = self.mem.last_models.get(&provider) {
            out["model"] = serde_json::json!(model);
        }
        if let Some(effort) = self.mem.effort_for(&provider) {
            out["effort"] = serde_json::json!(effort);
        }
        out
    }
}

/// `FolderName.short`: the last part of a path ("/" for the root).
pub fn short_folder(path: &str) -> String {
    if path.trim_matches('/').is_empty() {
        return if path.is_empty() {
            String::new()
        } else {
            "/".to_owned()
        };
    }
    folder_name(path)
}

/// `String.abbreviatingHome`: the home folder shown as `~`. A Windows home
/// (`C:\Users\alex`, from a runner on Windows) matches whatever its case,
/// with `\` or `/` after it, as Windows reads both (runner-windows-plan.md,
/// slice 6); the rest of the path is kept as written.
pub fn abbreviate_home(path: &str, home: &str) -> String {
    let windows = crate::reducer::text::is_windows_path(home);
    let home = home.trim_end_matches(|c| c == '/' || (windows && c == '\\'));
    if home.is_empty() || path.len() < home.len() || !path.is_char_boundary(home.len()) {
        return path.to_owned();
    }
    let (head, rest) = path.split_at(home.len());
    let same = if windows {
        head.replace('\\', "/")
            .eq_ignore_ascii_case(&home.replace('\\', "/"))
    } else {
        head == home
    };
    let follows = rest.is_empty() || rest.starts_with('/') || (windows && rest.starts_with('\\'));
    if same && follows {
        format!("~{rest}")
    } else {
        path.to_owned()
    }
}

/// The page's heading (`NewThreadHeading`).
pub const HEADING: &str = "What should we work on?";

/// The title `provider_title` gives, kept here for the page's tooltips.
pub fn provider_name(provider: &str) -> String {
    provider_title(provider)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{FixedOffset, TimeZone};
    use serde_json::json;

    fn usage(five: f64, week: f64) -> Value {
        json!({ "blocked": false, "windows": [
            { "kind": "five_hour", "title": "5-hour", "remainingPercent": five, "resetsAt": "2026-11-09T18:00:00.000Z" },
            { "kind": "weekly", "title": "Weekly", "remainingPercent": week }
        ]})
    }

    fn logins(pools: Value, cwd: &str) -> RunnerLogins {
        RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "claude-main", "provider": "claude", "email": "alex@home.example", "usage": usage(52.0, 67.0) },
                { "id": "claude-2", "provider": "claude", "email": "alex@work.example", "note": "Work only", "usage": usage(90.0, 90.0) },
                { "id": "claude-3", "provider": "claude", "email": "alex@studio.example", "usage": usage(20.0, 88.0) },
                { "id": "codex-main", "provider": "codex", "title": "Codex · sam@example.com" }
            ],
            "pools": pools,
            "defaults": { "cwd": cwd, "accountId": "claude-main", "poolId": "claude", "permissionMode": "auto" }
        }))
    }

    #[test]
    fn a_thread_at_its_limit_is_offered_the_login_with_most_room() {
        let l = with_pools();
        // claude-main has 52% (5h, the tighter), claude-3 20%, claude-2 a note.
        let target = switch_target(&l.accounts, "claude-3").expect("somewhere to go");
        assert_eq!(target.id, "claude-main");
        // Three Claude logins share "mike", so the whole address (AccountName.short).
        assert_eq!(
            switch_title(target, &l.accounts),
            "Switch to alex@home.example (52% left)"
        );
        // The noted one is never offered, and codex has no room known.
        assert_eq!(
            switch_target(&l.accounts, "claude-main").map(|a| a.id.as_str()),
            Some("claude-3")
        );
        assert_eq!(
            continue_title(target, &l.accounts),
            "alex@home.example (52% left)"
        );
        // The Continue now on menu: the same choice first, then the rest.
        let ids: Vec<&str> = switch_targets(&l.accounts, "claude-3")
            .into_iter()
            .map(|a| a.id.as_str())
            .collect();
        assert_eq!(ids, vec!["claude-main"]);
        // Codex with more room still comes after the same provider's.
        let mut l = l;
        l.accounts
            .iter_mut()
            .find(|a| a.id == "codex-main")
            .unwrap()
            .usage = Some(usage(90., 95.));
        let ids: Vec<&str> = switch_targets(&l.accounts, "claude-3")
            .into_iter()
            .map(|a| a.id.as_str())
            .collect();
        assert_eq!(ids, vec!["claude-main", "codex-main"]);
    }

    #[test]
    fn a_codex_login_out_of_room_with_resets_left_is_offered_one() {
        let mut l = with_pools();
        let out = json!({ "blocked": true, "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 0 }], "resets": { "available": 2, "nextExpiresAt": "2026-12-01T22:37:40.000Z" } });
        // No count known: nothing to offer.
        assert!(reset_target(l.accounts.iter()).is_none());
        l.accounts
            .iter_mut()
            .find(|a| a.id == "codex-main")
            .unwrap()
            .usage = Some(out.clone());
        let target = reset_target(l.accounts.iter()).expect("codex-main is out with resets left");
        assert_eq!(target.id, "codex-main");
        assert_eq!(
            resets_of(target),
            Some(UsageResets {
                available: 2,
                next_expires_at: parse_ms("2026-12-01T22:37:40.000Z")
            })
        );
        let tz = FixedOffset::east_opt(8 * 3600).unwrap();
        let now = tz.with_ymd_and_hms(2026, 11, 16, 12, 0, 0).unwrap();
        assert_eq!(
            reset_tip(target, &l.accounts, &now),
            "Restores Codex's 5-hour and weekly limits now. 2 left, the next expires 2 Dec."
        );
        // A Claude login out of room never is, nor a Codex one with room,
        // none left, or signed out.
        l.accounts
            .iter_mut()
            .find(|a| a.id == "claude-main")
            .unwrap()
            .usage = Some(out);
        assert_eq!(
            reset_target(l.accounts.iter().filter(|a| a.id == "claude-main"))
                .map(|a| a.id.as_str()),
            None
        );
        let codex = l
            .accounts
            .iter_mut()
            .find(|a| a.id == "codex-main")
            .unwrap();
        codex.usage = Some(
            json!({ "blocked": false, "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 40 }], "resets": { "available": 2 } }),
        );
        assert!(reset_target(l.accounts.iter()).is_none(), "room left");
        let codex = l
            .accounts
            .iter_mut()
            .find(|a| a.id == "codex-main")
            .unwrap();
        codex.usage = Some(json!({ "blocked": true, "windows": [], "resets": { "available": 0 } }));
        assert!(reset_target(l.accounts.iter()).is_none(), "none left");
    }

    #[test]
    fn a_pools_chip_badge_waits_for_every_login_to_run_low() {
        let mut l = with_pools();
        let pool = l.pool("claude").unwrap().clone();
        assert_eq!(
            pool_chip_badge(&pool, &l.accounts),
            None,
            "claude-main still has room"
        );
        l.accounts[0].usage = Some(usage(12.0, 40.0));
        assert_eq!(
            pool_chip_badge(&pool, &l.accounts),
            Some(ChipBadge::Low("20%".into())),
            "the best room of two low logins"
        );
        for a in l.accounts.iter_mut() {
            a.usage = Some(json!({ "blocked": true, "windows": [] }));
        }
        assert_eq!(
            pool_chip_badge(&pool, &l.accounts),
            Some(ChipBadge::Blocked)
        );
        assert_eq!(chip_badge(l.accounts.first()), Some(ChipBadge::Blocked));
    }

    fn with_pools() -> RunnerLogins {
        logins(
            json!([
                { "id": "claude", "title": "Claude", "accountIds": ["claude-main", "claude-3"] },
                { "id": "work", "title": "Work", "accountIds": ["claude-2"], "folders": ["~/dev/work"] }
            ]),
            "/Users/alex/code/misc",
        )
    }

    fn no_pools() -> RunnerLogins {
        logins(json!([]), "/Users/alex/code/misc")
    }

    fn draft<'a>(l: &'a RunnerLogins, picks: &'a NewThreadPicks, mem: &'a Remembered) -> Draft<'a> {
        Draft {
            logins: l,
            picks,
            mem,
            home: "/Users/alex",
            now_ms: 1_762_600_000_000,
        }
    }

    #[test]
    fn the_note_says_where_a_draft_starts() {
        let l = with_pools();
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        assert_eq!(
            draft(&l, &picks, &mem).note(None, true),
            "Starts in misc on the Claude pool"
        );
    }

    #[test]
    fn the_folder_decides_the_pool() {
        let l = with_pools();
        let picks = NewThreadPicks {
            cwd: Some("/Users/alex/dev/work/app".into()),
            ..Default::default()
        };
        let mem = Remembered::default();
        let d = draft(&l, &picks, &mem);
        assert_eq!(d.pool_id().as_deref(), Some("work"));
        assert_eq!(d.note(None, true), "Starts in app on the Work pool");
    }

    #[test]
    fn pinning_a_login_leaves_the_pool() {
        let l = with_pools();
        let picks = NewThreadPicks {
            account: Some("claude-3".into()),
            ..Default::default()
        };
        let mem = Remembered::default();
        let d = draft(&l, &picks, &mem);
        assert_eq!(d.pool_id(), None);
        assert_eq!(d.account_id(), "claude-3");
        assert_eq!(d.note(None, true), "Starts in misc on studio");
        assert_eq!(d.note_tip(None), "~/code/misc on alex@studio.example");
    }

    #[test]
    fn without_pools_the_note_uses_the_short_name() {
        let l = no_pools();
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        let d = draft(&l, &picks, &mem);
        // claude-3 has the least room (20), so the note follows the picked
        // account: claude-main (67) wins, and its email's local part is shared.
        assert_eq!(d.account_id(), "claude-main");
        assert_eq!(d.note(None, true), "Starts in misc on alex@home.example");
    }

    #[test]
    fn another_runner_is_named() {
        let l = no_pools();
        let picks = NewThreadPicks {
            runner: Some("r".into()),
            ..Default::default()
        };
        let mem = Remembered::default();
        let d = draft(&l, &picks, &mem);
        assert_eq!(d.note(Some("mac-mini"), false), "Starts on mac-mini");
        assert!(d
            .note(Some("mac-mini"), true)
            .starts_with("Starts in misc on mac-mini, with "));
    }

    #[test]
    fn room_cards_keep_five_hour_usage_out_of_the_weekly_bar() {
        let mut logins = with_pools();
        logins.accounts[0].usage = Some(json!({
            "blocked": false,
            "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 25 }]
        }));
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .timestamp_millis_opt(0)
            .unwrap();
        let cards =
            draft(&logins, &NewThreadPicks::default(), &Remembered::default()).room_cards(&now);
        let card = cards.iter().find(|c| c.id == "claude-main").unwrap();
        assert_eq!(card.five_hour, Some(0.25));
        assert_eq!(card.fraction, Some(0.25));
        assert_eq!(card.weekly, None);
    }

    #[test]
    fn room_cards_are_the_pools_logins_with_usage() {
        let l = with_pools();
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .with_ymd_and_hms(2026, 11, 9, 9, 0, 0)
            .unwrap();
        let cards = draft(&l, &picks, &mem).room_cards(&now);
        let lines: Vec<(&str, &str, bool)> = cards
            .iter()
            .map(|c| (c.label.as_str(), c.line.as_str(), c.selected))
            .collect();
        // In a pool none is ringed: the pool picks.
        assert_eq!(
            lines,
            vec![
                ("home", "5h 52% · week 67% left", false),
                ("studio", "5h 20% · week 88% left", false)
            ]
        );
        assert_eq!(cards[1].look, RoomLook::Low);
        assert_eq!(cards[0].fraction, Some(0.52));
        assert_eq!(cards[0].provider, "claude");
        assert_eq!(cards[0].five_hour, Some(0.52));
        assert_eq!(cards[0].weekly, Some(0.67));
        assert_eq!(
            cards[0].tooltip,
            "alex@home.example: 5-hour 52% left, Weekly 67% left, resets 6 pm."
        );
        let groups = draft(&l, &picks, &mem).pool_room_groups(&now);
        assert_eq!(groups.len(), 2);
        assert!(groups[0].active);
        assert_eq!(groups[0].cards.len(), 2);
        assert!(!groups[1].active);
    }

    #[test]
    fn narrow_pool_rows_keep_the_pin_visible_and_account_for_every_login() {
        let l = no_pools();
        let picks = NewThreadPicks {
            account: Some("codex-main".into()),
            ..Default::default()
        };
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .timestamp_millis_opt(0)
            .unwrap();
        let mut group = draft(&l, &picks, &Remembered::default())
            .pool_room_groups(&now)
            .remove(0);
        assert!(group.take_overflow(636.).is_empty());
        let hidden = group.take_overflow(220.);
        assert_eq!(group.cards.len(), 2);
        assert!(group.cards.iter().any(|c| c.selected));
        assert_eq!(hidden.len(), 2);
        assert!(hidden.iter().all(|c| !c.selected));
        assert_eq!(group.take_overflow(52.).len(), 2);
        assert!(group.cards.is_empty());
    }

    #[test]
    fn antigravity_card_shows_model_quota_and_fills_its_bar() {
        let l = RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "codex-main", "provider": "codex", "usage": usage(50.0, 9.0) },
                { "id": "antigravity-main", "provider": "antigravity", "usage": {
                    "blocked": false,
                    "windows": [
                        { "kind": "model_five_hour", "title": "Gemini Models · 5h", "remainingPercent": 95.1 },
                        { "kind": "model_weekly", "title": "Gemini Models · week", "remainingPercent": 98.2 },
                        { "kind": "model_five_hour", "title": "Claude and GPT models · 5h", "remainingPercent": 100.0 },
                        { "kind": "model_weekly", "title": "Claude and GPT models · week", "remainingPercent": 100.0 },
                        { "kind": "model_weekly", "title": "Gemini 4 Argon · week", "remainingPercent": 100.0 }
                    ]
                }}
            ],
            "pools": [{ "id": "both", "title": "Both", "accountIds": ["codex-main", "antigravity-main"] }],
            "defaults": { "cwd": "/x", "accountId": "codex-main", "poolId": "both" }
        }));
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .timestamp_millis_opt(0)
            .unwrap();
        let cards = draft(&l, &picks, &mem).room_cards(&now);
        let codex = cards.iter().find(|c| c.id == "codex-main").unwrap();
        let antigravity = cards.iter().find(|c| c.id == "antigravity-main").unwrap();

        assert_eq!(codex.line, "5h 50% · week 9% left");
        assert_eq!(codex.fraction, Some(0.09));
        assert_eq!(antigravity.line, "95% left · Gemini Models · 5h");
        assert!((antigravity.fraction.unwrap() - 0.951).abs() < 0.0001);
        assert_eq!(antigravity.look, RoomLook::Ample);
        assert!(antigravity
            .tooltip
            .contains("Gemini Models · week 98% left"));
        assert!(antigravity
            .tooltip
            .contains("Claude and GPT models · week 100% left"));
        assert!(antigravity
            .tooltip
            .contains("Gemini 4 Argon · week 100% left"));
        assert_eq!(
            room(&usage_of(l.account("antigravity-main").unwrap()).unwrap()),
            None,
            "a single model group's quota does not determine account-wide login selection"
        );
    }

    #[test]
    fn empty_model_quota_does_not_block_other_antigravity_models() {
        let l = RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "codex-main", "provider": "codex", "usage": usage(80., 80.) },
                { "id": "antigravity-main", "provider": "antigravity", "usage": {
                    "windows": [
                        { "kind": "model_weekly", "title": "Gemini Models · week", "remainingPercent": 0. },
                        { "kind": "model_weekly", "title": "Claude and GPT models · week", "remainingPercent": 70. }
                    ]
                }}
            ],
            "pools": [],
            "defaults": { "cwd": "/x", "accountId": "codex-main" }
        }));
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .timestamp_millis_opt(0)
            .unwrap();
        let cards = draft(&l, &picks, &mem).room_cards(&now);
        let antigravity = cards.iter().find(|c| c.id == "antigravity-main").unwrap();

        assert_eq!(antigravity.line, "0% left · Gemini Models · week");
        assert_eq!(antigravity.fraction, Some(0.));
        assert_eq!(antigravity.look, RoomLook::Low);
    }

    #[test]
    fn one_account_has_nothing_to_compare() {
        let l = RunnerLogins::from_hello(&json!({
            "accounts": [{ "id": "claude-main", "provider": "claude", "email": "alex@home.example", "usage": usage(52.0, 67.0) }],
            "pools": [], "defaults": { "cwd": "/x", "accountId": "claude-main" }
        }));
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .timestamp_millis_opt(0)
            .unwrap();
        assert!(draft(&l, &picks, &mem).room_cards(&now).is_empty());
    }

    #[test]
    fn a_pinned_card_is_ringed_outside_a_pool() {
        let l = no_pools();
        let picks = NewThreadPicks {
            account: Some("claude-3".into()),
            ..Default::default()
        };
        let mem = Remembered::default();
        let now = FixedOffset::east_opt(0)
            .unwrap()
            .timestamp_millis_opt(0)
            .unwrap();
        let cards = draft(&l, &picks, &mem).room_cards(&now);
        assert_eq!(
            cards
                .iter()
                .filter(|c| c.selected)
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            vec!["claude-3"]
        );
    }

    // A signed-out login has no room for a new thread, and its chip says
    // why rather than "Limit reached" (Grok's review, 16 Nov).
    #[test]
    fn signed_out_logins_have_no_room_and_say_so() {
        let out = Account {
            id: "s".into(),
            provider: "claude".into(),
            signed_out: true,
            usage: Some(
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 71.0 }] }),
            ),
            ..Default::default()
        };
        assert!(usage_of(&out).unwrap().blocked);
        assert_eq!(chip_badge(Some(&out)), Some(ChipBadge::SignedOut));
        assert!(ChipBadge::SignedOut.is_stop());
        let ended = Account {
            id: "e".into(),
            provider: "claude".into(),
            plan_ended: true,
            usage: out.usage,
            ..Default::default()
        };
        assert_eq!(chip_badge(Some(&ended)), Some(ChipBadge::PlanEnded));
        assert!(
            usage_of(&ended).is_some_and(|u| u.blocked),
            "its old room is no room"
        );
        let bare = Account {
            id: "t".into(),
            signed_out: true,
            ..Default::default()
        };
        assert!(
            usage_of(&bare).unwrap().blocked,
            "no usage known still has no room"
        );
    }

    #[test]
    fn blocked_accounts_read_as_at_their_limit() {
        let blocked = Account {
            id: "b".into(),
            usage: Some(
                json!({ "blocked": true, "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 0.0 }] }),
            ),
            ..Default::default()
        };
        let usage = usage_of(&blocked).unwrap();
        assert_eq!(room_line(Some(&usage)), Some("Limit reached".to_owned()));
        assert!(!has_room(&blocked));
    }

    #[test]
    fn pick_account_follows_the_runners_rule() {
        let l = no_pools();
        // The most room among Claude logins without a note.
        assert_eq!(
            pick_account(&l.accounts, Some("claude-3")).as_deref(),
            Some("claude-main")
        );
        // A last-used login with its usage unknown stays.
        let unknown = Account {
            id: "x".into(),
            provider: "claude".into(),
            ..Default::default()
        };
        assert_eq!(
            pick_account(std::slice::from_ref(&unknown), Some("x")).as_deref(),
            Some("x")
        );
        // Nothing eligible on the provider: the last used, if there is one.
        let noted = Account {
            id: "n".into(),
            provider: "claude".into(),
            note: Some("work".into()),
            ..Default::default()
        };
        assert_eq!(pick_account(&[noted], Some("n")).as_deref(), Some("n"));
    }

    #[test]
    fn backups_do_not_become_automatic_new_thread_defaults() {
        let mut l = with_pools();
        let mut pool = l.pool("claude").unwrap().clone();
        pool.backup.insert("claude-main".into(), true);
        assert_eq!(
            pick_login(&pool, &l.accounts, "claude", Some("claude-main"), 0).as_deref(),
            Some("claude-3")
        );
        l.accounts
            .iter_mut()
            .find(|a| a.id == "claude-3")
            .unwrap()
            .usage = Some(usage(0., 0.));
        assert_eq!(
            pick_login(&pool, &l.accounts, "claude", None, 0).as_deref(),
            Some("claude-main")
        );
        pool.account_ids = vec!["claude-main".into(), "codex-main".into()];
        let picks = NewThreadPicks::default();
        let mut mem = Remembered::default();
        mem.last_pool_providers
            .insert(pool.id.clone(), "claude".into());
        assert_eq!(draft(&l, &picks, &mem).provider_in(&pool), "codex");
        let picks = NewThreadPicks {
            provider: Some("claude".into()),
            ..Default::default()
        };
        assert_eq!(draft(&l, &picks, &mem).provider_in(&pool), "claude");
        pool.backup.insert("codex-main".into(), true);
        assert_eq!(
            draft(&l, &NewThreadPicks::default(), &mem).provider_in(&pool),
            "claude"
        );
    }

    #[test]
    fn pick_login_keeps_the_current_one_while_it_has_room() {
        let l = with_pools();
        let pool = l.pool("claude").unwrap();
        assert_eq!(
            pick_login(pool, &l.accounts, "claude", Some("claude-3"), 0).as_deref(),
            Some("claude-3")
        );
        assert_eq!(
            pick_login(pool, &l.accounts, "claude", None, 0).as_deref(),
            Some("claude-main")
        );
    }

    #[test]
    fn folders_win_over_the_last_pool() {
        let l = with_pools();
        assert_eq!(
            pool_for_folder(&l.pools, "/Users/alex/dev/work/x", "/Users/alex").as_deref(),
            Some("work")
        );
        assert_eq!(
            pool_for_folder(&l.pools, "/Users/alex/code", "/Users/alex"),
            None
        );
    }

    #[test]
    fn a_folder_kept_pool_isnt_carried_to_other_folders() {
        let l = with_pools();
        let home = "/Users/alex";
        let elsewhere = "/Users/alex/code/misc";
        assert_eq!(
            new_thread_pool(&l.pools, None, elsewhere, home, Some("work"), Some("work")).as_deref(),
            Some("claude")
        );
        assert_eq!(
            new_thread_pool(&l.pools, Some("work"), elsewhere, home, None, None).as_deref(),
            Some("work"),
            "picking it for a draft still works"
        );
        assert_eq!(
            new_thread_pool(
                &l.pools,
                None,
                "/Users/alex/dev/work/x",
                home,
                Some("claude"),
                None
            )
            .as_deref(),
            Some("work")
        );
        let mut mem = Remembered::default();
        mem.used_pool("claude", false, Some("claude"));
        mem.used_pool("work", true, Some("codex"));
        assert_eq!(mem.last_pool.as_deref(), Some("claude"));
        assert_eq!(
            mem.last_pool_providers.get("work").map(String::as_str),
            Some("codex")
        );
        let picks = NewThreadPicks::default();
        mem.last_pool = Some("work".into());
        assert_eq!(draft(&l, &picks, &mem).pool_id().as_deref(), Some("claude"));
    }

    #[test]
    fn a_folder_kept_on_a_pool_beats_the_one_picked() {
        let pool = |id: &str, folders: &[&str], keep_threads| Pool {
            id: id.into(),
            folders: folders.iter().map(|f| (*f).to_owned()).collect(),
            keep_threads,
            ..Default::default()
        };
        let pools = [
            pool("main", &[], false),
            pool("client", &["~/clients"], true),
        ];
        let picked = |cwd| new_thread_pool(&pools, Some("main"), cwd, "/h", None, None);
        assert_eq!(picked("/h/clients/acme").as_deref(), Some("client"));
        assert_eq!(picked("/h/dev").as_deref(), Some("main"));
        let kept = |id, cwd| kept_pool(&pools, id, cwd, "/h").map(|p| p.id.as_str());
        assert_eq!(kept(None, "/h/clients"), Some("client"));
        assert_eq!(kept(Some("client"), "/h/dev"), Some("client"), "it left");
        assert_eq!(kept(Some("main"), "/h/dev"), None, "switched off since");
    }

    #[test]
    fn a_kept_folder_drops_a_login_pinned_outside_its_pool() {
        let mut l = with_pools();
        let kept = l.pools.iter_mut().find(|p| p.id == "claude").unwrap();
        kept.folders = vec!["/h/clients".into()];
        kept.keep_threads = true;
        let inside = kept.account_ids[0].clone();
        let mem = Remembered::default();
        let at = |cwd: &str, account: &str| {
            let picks = NewThreadPicks {
                cwd: Some(cwd.into()),
                account: Some(account.into()),
                ..Default::default()
            };
            draft(&l, &picks, &mem).create_params("hello", vec![], false)
        };
        let params = at("/h/clients/acme", "codex-main");
        assert_eq!(params["poolId"], "claude");
        assert!(params.get("accountId").is_none());
        assert_eq!(at("/h/clients/acme", &inside)["accountId"], inside);
        assert_eq!(at("/h/dev", "codex-main")["accountId"], "codex-main");
    }

    #[test]
    fn new_thread_pool_order() {
        let l = with_pools();
        assert_eq!(
            new_thread_pool(&l.pools, Some("work"), "/x", "/h", None, None).as_deref(),
            Some("work")
        );
        assert_eq!(
            new_thread_pool(&l.pools, Some("gone"), "/x", "/h", Some("claude"), None).as_deref(),
            Some("claude")
        );
        let mut pools = l.pools.clone();
        pools.push(Pool {
            id: "codex".into(),
            ..Default::default()
        });
        assert_eq!(
            new_thread_pool(&pools, None, "/x", "/h", Some("gone"), Some("codex")).as_deref(),
            Some("codex")
        );
        assert_eq!(
            new_thread_pool(&l.pools, None, "/x", "/h", None, None).as_deref(),
            Some("claude")
        );
        let work_first: Vec<Pool> = l.pools.iter().rev().cloned().collect();
        assert_eq!(
            new_thread_pool(&work_first, None, "/x", "/h", None, None).as_deref(),
            Some("claude"),
            "the first pool not kept for certain folders"
        );
        let all_kept = vec![work_first[0].clone()];
        assert_eq!(
            new_thread_pool(&all_kept, None, "/x", "/h", None, Some("work")).as_deref(),
            Some("work"),
            "with every pool kept for folders, the runner's word"
        );
        assert_eq!(new_thread_pool(&[], None, "/x", "/h", None, None), None);
    }

    #[test]
    fn persistent_mode_never_changes_the_new_thread_effort() {
        let l = with_pools();
        let mut mem = Remembered::default();
        mem.set_effort("codex", Some("xhigh"));
        mem.set_effort("codex", Some("persistent"));
        let picks = NewThreadPicks {
            account: Some("codex-main".into()),
            ..Default::default()
        };
        let params = draft(&l, &picks, &mem).create_params("hello", vec![], false);
        assert_eq!(params["effort"], "xhigh");
        assert!(params.get("persistentOnce").is_none());
        assert_eq!(mem.effort_for("codex").as_deref(), Some("xhigh"));
    }

    #[test]
    fn create_params_name_the_pool_or_the_login() {
        let l = with_pools();
        let mut mem = Remembered::default();
        mem.set_model("claude", Some("claude-opus-5-5"));
        mem.set_effort("claude", Some("high"));
        let picks = NewThreadPicks::default();
        let d = draft(&l, &picks, &mem);
        let params = d.create_params("hello", vec![], false);
        assert_eq!(params["poolId"], "claude");
        assert_eq!(params["cwd"], "/Users/alex/code/misc");
        assert_eq!(params["model"], "claude-opus-5-5");
        assert_eq!(params["effort"], "high");
        assert_eq!(params["permissionMode"], "auto");
        assert!(params.get("accountId").is_none());
        let picks = NewThreadPicks {
            account: Some("codex-main".into()),
            permission: Some("ask".into()),
            ..Default::default()
        };
        let d = draft(&l, &picks, &mem);
        let params = d.create_params("hello", vec![], false);
        assert_eq!(params["accountId"], "codex-main");
        assert_eq!(params["permissionMode"], "ask");
        assert!(params.get("poolId").is_none());
        assert!(
            params.get("model").is_none(),
            "the claude model doesn't follow a codex login"
        );
    }

    #[test]
    fn the_mode_picked_last_is_where_the_next_thread_starts() {
        let l = with_pools();
        let picks = NewThreadPicks::default();
        let mut mem = Remembered::default();
        assert_eq!(
            draft(&l, &picks, &mem).permission(),
            "auto",
            "the runner's default till one is picked"
        );
        mem.set_permission("full");
        assert_eq!(draft(&l, &picks, &mem).permission(), "full");
        mem.set_permission("plan");
        assert_eq!(
            mem.last_permission.as_deref(),
            Some("full"),
            "Plan first is for one task"
        );
        let picked = NewThreadPicks {
            permission: Some("ask".into()),
            ..Default::default()
        };
        assert_eq!(draft(&l, &picked, &mem).permission(), "ask");
    }

    #[test]
    fn a_mixed_pool_always_names_its_model() {
        let l = RunnerLogins::from_hello(&json!({
            "accounts": [
                { "id": "codex-main", "provider": "codex", "defaultModel": "gpt-6-luna" },
                { "id": "claude-1", "provider": "claude", "defaultModel": "claude-fable-5-1" }
            ],
            "pools": [{ "id": "mixed", "title": "Mixed", "accountIds": ["codex-main", "claude-1"] }],
            "defaults": { "cwd": "/x", "accountId": "codex-main", "models": { "codex": "gpt-6-luna" } }
        }));
        let (picks, mem) = (NewThreadPicks::default(), Remembered::default());
        let d = draft(&l, &picks, &mem);
        assert_eq!(d.provider_in(l.pool("mixed").unwrap()), "codex");
        assert_eq!(d.create_params("x", vec![], false)["model"], "gpt-6-luna");
    }

    #[test]
    fn a_runner_with_no_logins_yet_gets_only_the_mode() {
        let l = RunnerLogins::default();
        let picks = NewThreadPicks {
            runner: Some("r".into()),
            cwd: Some("/there".into()),
            ..Default::default()
        };
        let mem = Remembered::default();
        let params = draft(&l, &picks, &mem).create_params("x", vec![], true);
        assert_eq!(params["cwd"], "/there");
        assert_eq!(params["permissionMode"], "full");
        assert!(params.get("accountId").is_none());
    }

    #[test]
    fn labels_tell_the_logins_apart() {
        let l = no_pools();
        assert_eq!(account_label("claude-main", &l.accounts), "home");
        assert_eq!(account_label("claude-3", &l.accounts), "studio");
        assert_eq!(account_label("codex-main", &l.accounts), "Codex");
        assert_eq!(login_name("claude-2", &l.accounts), "work");
    }

    #[test]
    fn claude_comes_before_codex_on_the_cards() {
        let accounts = vec![
            Account {
                id: "c1".into(),
                provider: "codex".into(),
                ..Default::default()
            },
            Account {
                id: "a1".into(),
                provider: "claude".into(),
                ..Default::default()
            },
        ];
        assert_eq!(
            by_provider(&accounts)
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec!["a1", "c1"]
        );
    }

    #[test]
    fn reset_times_read_as_the_app_says_them() {
        let tz = FixedOffset::east_opt(0).unwrap();
        let now = tz.with_ymd_and_hms(2026, 11, 9, 9, 0, 0).unwrap();
        assert_eq!(reset_time(&now, &now), "now");
        assert_eq!(
            reset_time(&tz.with_ymd_and_hms(2026, 11, 9, 13, 40, 0).unwrap(), &now),
            "1:40 pm"
        );
        assert_eq!(
            reset_time(&tz.with_ymd_and_hms(2026, 11, 10, 13, 0, 0).unwrap(), &now),
            "tomorrow 1 pm"
        );
        assert_eq!(
            reset_time(&tz.with_ymd_and_hms(2026, 11, 12, 13, 0, 0).unwrap(), &now),
            "Thu 1 pm"
        );
        assert_eq!(
            reset_time(&tz.with_ymd_and_hms(2026, 11, 20, 13, 0, 0).unwrap(), &now),
            "20 Nov"
        );
        assert_eq!(reset_day(&now, &now), "now");
        assert_eq!(
            reset_day(&tz.with_ymd_and_hms(2026, 11, 9, 13, 40, 0).unwrap(), &now),
            "1:40 pm"
        );
        assert_eq!(
            reset_day(&tz.with_ymd_and_hms(2026, 11, 10, 13, 0, 0).unwrap(), &now),
            "tomorrow"
        );
        assert_eq!(
            reset_day(&tz.with_ymd_and_hms(2026, 11, 12, 13, 0, 0).unwrap(), &now),
            "Thu"
        );
        assert_eq!(
            reset_day(&tz.with_ymd_and_hms(2026, 11, 20, 13, 0, 0).unwrap(), &now),
            "20 Nov"
        );
    }

    #[test]
    fn folder_names_and_home() {
        assert_eq!(short_folder("/Users/alex/code/misc"), "misc");
        assert_eq!(short_folder("/"), "/");
        assert_eq!(abbreviate_home("/Users/alex/dev", "/Users/alex"), "~/dev");
        assert_eq!(abbreviate_home("/opt", "/Users/alex"), "/opt");
        assert_eq!(
            abbreviate_home("/Users/alexandra/dev", "/Users/alex"),
            "/Users/alexandra/dev"
        );
        assert_eq!(
            abbreviate_home("/users/alex/dev", "/Users/alex"),
            "/users/alex/dev"
        );
        assert_eq!(abbreviate_home("/Users/alex", "/Users/alex/"), "~");
        // A runner on Windows: any case, either slash, and nothing else.
        assert_eq!(
            abbreviate_home("C:\\Users\\mikec\\dev\\me", "C:\\Users\\mikec"),
            "~\\dev\\me"
        );
        assert_eq!(
            abbreviate_home("c:\\users\\MIKEC\\dev", "C:\\Users\\mikec"),
            "~\\dev"
        );
        assert_eq!(
            abbreviate_home("C:/Users/mikec/dev", "C:\\Users\\mikec"),
            "~/dev"
        );
        assert_eq!(
            abbreviate_home("C:\\Users\\mikec", "C:\\Users\\mikec\\"),
            "~"
        );
        assert_eq!(
            abbreviate_home("C:\\Users\\mikecann\\x", "C:\\Users\\mikec"),
            "C:\\Users\\mikecann\\x"
        );
        assert_eq!(
            abbreviate_home("D:\\Users\\mikec\\x", "C:\\Users\\mikec"),
            "D:\\Users\\mikec\\x"
        );
        assert_eq!(
            abbreviate_home("C:\\Users\\mikec\\x", "/Users/alex"),
            "C:\\Users\\mikec\\x"
        );
    }

    #[test]
    fn unpooled_logins_and_picking_prefer_most_room_and_keep_current() {
        let mk =
            |id: &str, provider: &str, room_pct: Option<f64>, blocked: bool, note: Option<&str>| {
                let usage = if blocked {
                    Some(serde_json::json!({ "blocked": true, "windows": [] }))
                } else {
                    room_pct.map(|r| {
                    serde_json::json!({
                        "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": r }]
                    })
                })
                };
                Account {
                    id: id.into(),
                    provider: provider.into(),
                    note: note.map(str::to_owned),
                    usage,
                    ..Account::default()
                }
            };
        let pools = vec![Pool {
            id: "main".into(),
            title: "Main".into(),
            account_ids: vec!["claude-pooled".into()],
            ..Pool::default()
        }];
        let accounts = vec![
            mk("claude-pooled", "claude", Some(100.), false, None),
            mk("cursor-solo", "cursor", Some(90.), false, None),
            mk("claude-low", "claude", Some(15.), false, Some("Personal")),
            mk("claude-high", "claude", Some(88.), false, Some("Studio")),
            mk("codex-solo", "codex", None, false, None),
            mk("claude-dry", "claude", None, true, None),
        ];

        let all = unpooled_logins(&pools, &accounts, None);
        assert_eq!(
            all.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            vec![
                "cursor-solo",
                "claude-low",
                "claude-high",
                "codex-solo",
                "claude-dry"
            ]
        );
        // Claude, then Codex, then others in order.
        assert_eq!(
            unpooled_providers(&pools, &accounts),
            vec!["claude", "codex", "cursor"]
        );
        // Picks the unpooled login with the most room, even when it has a note.
        assert_eq!(
            pick_unpooled_login(&pools, &accounts, "claude", None).as_deref(),
            Some("claude-high")
        );
        // Keeps the current unpooled login when already pinned to one of that provider.
        assert_eq!(
            pick_unpooled_login(&pools, &accounts, "claude", Some("claude-low")).as_deref(),
            Some("claude-low")
        );
        // Ignores current if it is in a pool.
        assert_eq!(
            pick_unpooled_login(&pools, &accounts, "claude", Some("claude-pooled")).as_deref(),
            Some("claude-high")
        );
        // Unknown usage still gets picked when it's the only one with room.
        assert_eq!(
            pick_unpooled_login(&pools, &accounts, "codex", None).as_deref(),
            Some("codex-solo")
        );
        // Group badge: low when every unpooled login is below CHIP_WARNING.
        let just_low = unpooled_logins(&pools, &accounts[..3], Some("claude"));
        assert_eq!(
            group_chip_badge(&just_low),
            Some(ChipBadge::Low("15%".into()))
        );
        assert_eq!(best_room_of(&just_low), Some(15.));
        // Group badge: None when at least one login has plenty of room.
        assert_eq!(group_chip_badge(&all), None);
        assert_eq!(best_room_of(&all), Some(90.));
    }
}
