// The composer's login picker and the model picker's pinned line: the logins
// grouped by provider, each with its note and the room it has left
// (AccountMenu and AccountUsageText.menuLine and subtitle in
// AccountUsageText.swift), and where Unpin puts a thread pinned to a login
// (Pools.unpinTarget, ThreadSettings.pinnedLine). The GPUI app draws these
// (desktop/gpui/src/composer_account.rs); its scripts read the same lines.
use crate::logins::{provider_title, Account, Pool};
use crate::new_thread::{
    chip_badge, login_name, main_windows, new_thread_pool, percent, pool_for_folder, pool_logins,
    reset_time, room, tightest, usage_of, AccountUsage, ChipBadge, UsageWindow,
};
use chrono::{DateTime, TimeZone};

/// "5h", "week": the short names the menu uses (AccountUsageText.shortName).
fn short_name(window: &UsageWindow) -> String {
    match window.kind.as_str() {
        "five_hour" => "5h".to_owned(),
        "weekly" => "week".to_owned(),
        _ => window.title.clone(),
    }
}

/// A moment in milliseconds in `now`'s zone.
fn at<Tz: TimeZone>(ms: i64, now: &DateTime<Tz>) -> DateTime<Tz> {
    now.timezone()
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(|| now.clone())
}

/// The menu's usage line (AccountUsageText.menuLine): "5h 89% · week 78%,
/// resets Thu 1 pm", the reset being the tighter window's; "Limit reached,
/// resets 3:40 pm" for a login at its limit. None with nothing known.
pub fn menu_line<Tz: TimeZone>(usage: &AccountUsage, now: &DateTime<Tz>) -> Option<String> {
    let main = main_windows(usage);
    if usage.blocked {
        let reset = main
            .iter()
            .filter(|w| w.remaining_percent < 1.)
            .filter_map(|w| w.resets_at)
            .min()
            .or_else(|| main.iter().filter_map(|w| w.resets_at).min());
        return Some(match reset {
            Some(ms) => format!("Limit reached, resets {}", reset_time(&at(ms, now), now)),
            None => "Limit reached".to_owned(),
        });
    }
    if main.is_empty() {
        return None;
    }
    let mut line = main
        .iter()
        .map(|w| format!("{} {}", short_name(w), percent(w.remaining_percent)))
        .collect::<Vec<_>>()
        .join(" · ");
    if let Some(ms) = tightest(usage).and_then(|w| w.resets_at) {
        line.push_str(&format!(", resets {}", reset_time(&at(ms, now), now)));
    }
    Some(line)
}

/// A login's line under its name (AccountUsageText.subtitle): its note,
/// then the room left.
pub fn subtitle<Tz: TimeZone>(account: &Account, now: &DateTime<Tz>) -> Option<String> {
    let line = if account.plan_ended {
        Some("Plan ended".to_owned())
    } else if account.signed_out {
        Some("Signed out".to_owned())
    } else {
        usage_of(account).and_then(|u| menu_line(&u, now))
    };
    let parts: Vec<String> = [account.note.clone(), line]
        .into_iter()
        .flatten()
        .filter(|p| !p.is_empty())
        .collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// A login in the picker (AccountMenu.Item).
#[derive(Clone, Debug, PartialEq)]
pub struct LoginItem {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub is_selected: bool,
    pub is_blocked: bool,
    /// Under a quarter left (orange) or at its limit (red), as on the chip.
    pub badge: Option<ChipBadge>,
    /// A usage reset worth using now: "2 resets left" beside it, with Use a
    /// reset (reset_hint.rs).
    pub reset: Option<ResetOffer>,
}

/// "2 resets left" on a login's line in a login list, and Use a reset's tip.
#[derive(Clone, Debug, PartialEq)]
pub struct ResetOffer {
    pub action: crate::reset_hint::ResetAction,
    pub words: String,
    pub tip: String,
}

/// The login's offer, from the runner's hint.
pub fn reset_offer<Tz: TimeZone>(
    account: &Account,
    accounts: &[Account],
    now: &DateTime<Tz>,
) -> Option<ResetOffer> {
    let ms = now.timestamp_millis();
    let (action, hint) = crate::reset_hint::offer(account, ms)?;
    Some(ResetOffer {
        action,
        words: crate::reset_hint::count_words(hint),
        tip: crate::reset_hint::use_tip(action, account, accounts, hint, ms, &now.timezone()),
    })
}

/// A provider's logins (AccountMenu.Section).
#[derive(Clone, Debug, PartialEq)]
pub struct LoginSection {
    pub id: String,
    pub title: String,
    pub items: Vec<LoginItem>,
}

/// The picker's sections (AccountMenu.sections): one a provider, Claude then
/// Codex then any other in the order they come, each login by its address
/// with its note and room under it. A login at its limit stays pickable.
pub fn login_sections<Tz: TimeZone>(
    accounts: &[Account],
    selected: &str,
    now: &DateTime<Tz>,
) -> Vec<LoginSection> {
    let mut sections: Vec<LoginSection> = Vec::new();
    for account in accounts {
        let provider = account.provider_id().to_owned();
        let item = LoginItem {
            id: account.id.clone(),
            title: account.name(),
            subtitle: subtitle(account, now),
            is_selected: account.id == selected,
            is_blocked: usage_of(account).is_some_and(|u| u.blocked),
            badge: chip_badge(Some(account)),
            reset: reset_offer(account, accounts, now),
        };
        match sections.iter_mut().find(|s| s.id == provider) {
            Some(section) => section.items.push(item),
            None => sections.push(LoginSection {
                title: provider_title(&provider),
                id: provider,
                items: vec![item],
            }),
        }
    }
    let rank = |id: &str| {
        ["claude", "codex"]
            .iter()
            .position(|p| *p == id)
            .unwrap_or(2)
    };
    // Stable, so the others keep their order.
    sections.sort_by_key(|s| rank(&s.id));
    sections
}

/// The picker as text, for the automation's `composer-menu` (AccountMenu.
/// lines): `#` on a section, `[x]` on the chosen login, its line after a
/// dash, then where the numbers came from.
pub fn login_lines(sections: &[LoginSection], footer: Option<&str>) -> Vec<String> {
    let mut lines = Vec::new();
    for section in sections {
        lines.push(format!("# {}", section.title));
        for item in &section.items {
            let mut line = format!(
                "{}{}",
                if item.is_selected { "[x] " } else { "[ ] " },
                item.title
            );
            if let Some(subtitle) = &item.subtitle {
                line.push_str(&format!(" - {subtitle}"));
            }
            if let Some(reset) = &item.reset {
                line.push_str(&format!(" [{}: {}]", reset.words, reset.action.label()));
            }
            lines.push(line);
        }
    }
    if let Some(footer) = footer {
        lines.push(format!("--- {footer}"));
    }
    lines
}

/// "Pinned to gmail", under the model picker's effort levels for a thread
/// pinned to a login (ThreadSettings.pinnedLine).
pub fn pinned_line(account_id: &str, accounts: &[Account]) -> String {
    format!("Pinned to {}", login_name(account_id, accounts))
}

/// The pool Unpin puts a pinned thread in (Pools.unpinTarget): one holding
/// its login, so it stays where it is until that login runs dry, its
/// folder's or the last one picked first; with none holding it, the pool a
/// new thread there would start in.
pub fn unpin_target(
    pools: &[Pool],
    account_id: &str,
    cwd: &str,
    home: &str,
    last: Option<&str>,
) -> Option<String> {
    let folder = pool_for_folder(pools, cwd, home);
    // Pools kept for other folders are passed over, as new threads do.
    let holding: Vec<&Pool> = pools
        .iter()
        .filter(|p| p.account_ids.iter().any(|a| a == account_id))
        .filter(|p| {
            p.folders.is_empty() || pool_for_folder(std::slice::from_ref(*p), cwd, home).is_some()
        })
        .collect();
    for candidate in [folder.as_deref(), last].into_iter().flatten() {
        if holding.iter().any(|p| p.id == candidate) {
            return Some(candidate.to_owned());
        }
    }
    if let Some(first) = holding.first() {
        return Some(first.id.clone());
    }
    new_thread_pool(pools, None, cwd, home, last, None)
}

// ---- The model picker's Login line ----
//
// Mike picked this on 12 Nov 2026 over logins in the rail, a strip of pills
// and a submenu: one quiet line under the effort levels, "Login: Auto
// (gmail for now)", that opens in place to list the pool's logins. Picking
// one pins the thread to it (`threads.update { accountId }`); Auto puts it
// back in the pool. It took the place of the old "Pinned to … · Unpin".

/// What Auto says under its name in the list.
pub const AUTO_HELP: &str = "The pool picks, and moves on when one runs out";

/// The closed line, in two parts: "Login: Auto" and "(acme for now)" for a
/// thread in a pool, the second only when its login is one of the pool's;
/// "Login: gmail" and nothing for one pinned to a pooled login; or
/// "Login: cannstudios" and "(not in a pool)" when pinned to an unpooled login.
pub fn login_line(
    account_id: &str,
    accounts: &[Account],
    pool: Option<&Pool>,
) -> (String, Option<String>) {
    login_line_for(account_id, accounts, pool, false)
}

/// Same as `login_line`, appending "(not in a pool)" when the thread is pinned
/// to a login that doesn't belong to any pool.
pub fn login_line_for(
    account_id: &str,
    accounts: &[Account],
    pool: Option<&Pool>,
    unpooled: bool,
) -> (String, Option<String>) {
    match pool {
        None => (
            format!("Login: {}", login_name(account_id, accounts)),
            unpooled.then(|| "(not in a pool)".to_owned()),
        ),
        Some(pool) => {
            let on = (!account_id.is_empty()
                && pool.account_ids.iter().any(|a| a == account_id)
                && accounts.iter().any(|a| a.id == account_id))
            .then(|| format!("({} for now)", login_name(account_id, accounts)));
            ("Login: Auto".to_owned(), on)
        }
    }
}

/// A row of the opened list: Auto (no `id`), or one of the pool's (or unpooled) logins.
#[derive(Clone, Debug, PartialEq)]
pub struct PoolLoginRow {
    pub id: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    /// The tightest window's room left, 0 at its limit; None when unknown.
    pub room: Option<f64>,
    /// Orange under a quarter, red at its limit, as on the chip.
    pub badge: Option<ChipBadge>,
    pub is_selected: bool,
    /// A usage reset worth using now (reset_hint.rs).
    pub reset: Option<ResetOffer>,
}

impl PoolLoginRow {
    /// What's at the row's end: "19%", or "limit".
    pub fn room_words(&self) -> Option<String> {
        match self.badge {
            Some(ChipBadge::Blocked) => return Some("limit".to_owned()),
            Some(ChipBadge::SignedOut) => return Some("signed out".to_owned()),
            Some(ChipBadge::PlanEnded) => return Some("plan ended".to_owned()),
            _ => {}
        }
        self.room.map(percent)
    }
}

fn account_login_row<Tz: TimeZone>(
    account: &Account,
    accounts: &[Account],
    is_selected: bool,
    now: &DateTime<Tz>,
) -> PoolLoginRow {
    let usage = usage_of(account);
    let left = usage.as_ref().and_then(room);
    // A window run dry is at its limit even before the runner's flag
    // says so, as the room cards have it (Codex's review, 12 Nov).
    let blocked = usage.as_ref().is_some_and(|u| u.blocked) || left.is_some_and(|r| r < 1.);
    PoolLoginRow {
        id: Some(account.id.clone()),
        title: login_name(&account.id, accounts),
        subtitle: subtitle(account, now),
        room: if blocked { Some(0.) } else { left },
        badge: if account.plan_ended {
            Some(ChipBadge::PlanEnded)
        } else if account.signed_out {
            Some(ChipBadge::SignedOut)
        } else if blocked {
            Some(ChipBadge::Blocked)
        } else {
            chip_badge(Some(account))
        },
        is_selected,
        reset: reset_offer(account, accounts, now),
    }
}

/// The opened list for `pool` (the rail's column): Auto, ticked when the
/// thread is in this pool, then the pool's logins, the one it's pinned to
/// ticked. `pinned_login` is the login of a pinned thread, listed first when
/// the pool doesn't hold it, so the tick always has a row.
pub fn pool_login_rows<Tz: TimeZone>(
    pool: &Pool,
    accounts: &[Account],
    thread_pool: Option<&str>,
    pinned_login: Option<&str>,
    now: &DateTime<Tz>,
) -> Vec<PoolLoginRow> {
    let mut rows = vec![PoolLoginRow {
        id: None,
        title: "Auto".to_owned(),
        subtitle: Some(AUTO_HELP.to_owned()),
        room: None,
        badge: None,
        is_selected: thread_pool == Some(pool.id.as_str()),
        reset: None,
    }];
    let mut logins: Vec<&Account> = pool_logins(pool, accounts, None);
    if let Some(pinned) = pinned_login.and_then(|id| accounts.iter().find(|a| a.id == id)) {
        if !logins.iter().any(|a| a.id == pinned.id) {
            logins.insert(0, pinned);
        }
    }
    for account in logins {
        let is_selected = thread_pool.is_none() && pinned_login == Some(account.id.as_str());
        rows.push(account_login_row(account, accounts, is_selected, now));
    }
    rows
}

/// The opened list when browsing the "No pool" tab: the unpooled logins (for
/// `provider` when given, else all unpooled logins), with no Auto row.
pub fn unpooled_login_rows<Tz: TimeZone>(
    pools: &[Pool],
    accounts: &[Account],
    provider: Option<&str>,
    thread_pool: Option<&str>,
    pinned_login: Option<&str>,
    now: &DateTime<Tz>,
) -> Vec<PoolLoginRow> {
    crate::new_thread::unpooled_logins(pools, accounts, provider)
        .into_iter()
        .map(|account| {
            let is_selected = thread_pool.is_none() && pinned_login == Some(account.id.as_str());
            account_login_row(account, accounts, is_selected, now)
        })
        .collect()
}

/// The pool's logins for the inline pill bar, scoped to `provider` when given
/// (falling back to every login in the pool if that provider isn't in it).
/// Unlike `pool_login_rows`, omits the synthetic Auto row because Auto is drawn
/// as its own pill.
pub fn pool_provider_login_rows<Tz: TimeZone>(
    pool: &Pool,
    accounts: &[Account],
    provider: Option<&str>,
    thread_pool: Option<&str>,
    pinned_login: Option<&str>,
    now: &DateTime<Tz>,
) -> Vec<PoolLoginRow> {
    let mut logins: Vec<&Account> = pool_logins(pool, accounts, provider);
    if logins.is_empty() && provider.is_some() {
        logins = pool_logins(pool, accounts, None);
    }
    if let Some(pinned) = pinned_login.and_then(|id| accounts.iter().find(|a| a.id == id)) {
        let same_provider = provider.is_none_or(|p| pinned.provider_id() == p);
        if same_provider && !logins.iter().any(|a| a.id == pinned.id) {
            logins.insert(0, pinned);
        }
    }
    logins
        .into_iter()
        .map(|account| {
            let is_selected = thread_pool.is_none() && pinned_login == Some(account.id.as_str());
            account_login_row(account, accounts, is_selected, now)
        })
        .collect()
}

/// Short summary of actionable usage resets across `accounts` ("2 resets
/// expiring" / "1 reset available"), or None when no login has an active offer.
pub fn pool_reset_summary<Tz: TimeZone>(
    accounts: &[&Account],
    now: &DateTime<Tz>,
) -> Option<String> {
    let ms = now.timestamp_millis();
    let mut offers = 0usize;
    let mut any_expiring = false;
    for account in accounts {
        if let Some((_, hint)) = crate::reset_hint::offer(account, ms) {
            offers += 1;
            if crate::reset_hint::expiring(hint) {
                any_expiring = true;
            }
        }
    }
    if offers == 0 {
        return None;
    }
    let noun = if offers == 1 { "reset" } else { "resets" };
    let verb = if any_expiring {
        "expiring"
    } else {
        "available"
    };
    Some(format!("{offers} {noun} {verb}"))
}

/// Layout of the inline pill row(s) inside [`LoginFooterPlan::Pills`].
#[derive(Clone, Debug, PartialEq)]
pub struct LoginPillsPlan {
    pub show_auto: bool,
    pub auto_selected: bool,
    pub visible: Vec<PoolLoginRow>,
    pub hidden_count: usize,
    pub show_less: bool,
    pub has_resets: bool,
    pub reset_summary: Option<String>,
}

/// What the model picker's login footer draws (Option C3: flat inline pills
/// with one-row collapse and inline `+N` expand).
#[derive(Clone, Debug, PartialEq)]
pub enum LoginFooterPlan {
    /// Single login on Auto with no actionable resets: keep the footer quiet.
    Hidden,
    /// Single login on Auto, with at least one reset ready or expiring in this pool.
    QuietResets {
        auto_summary: String,
        reset_label: String,
    },
    /// Flat inline login pills: one row by default (with `+N` when overflowing),
    /// or wrapped rows with `Less` when expanded.
    Pills(LoginPillsPlan),
}

fn is_stopped_badge(badge: Option<&ChipBadge>) -> bool {
    matches!(
        badge,
        Some(ChipBadge::Blocked | ChipBadge::SignedOut | ChipBadge::PlanEnded)
    )
}

fn estimate_pill_width(title: &str) -> f32 {
    (title.chars().count() as f32) * 5.8 + 18.0
}

fn pack_pills(rows: &[PoolLoginRow], budget: f32) -> usize {
    let mut used = 0.0_f32;
    let mut count = 0usize;
    for row in rows {
        let w = estimate_pill_width(&row.title);
        let extra = if count == 0 { w } else { w + 5.0 };
        if count == 0 || used + extra <= budget {
            used += extra;
            count += 1;
        } else {
            break;
        }
    }
    count
}

/// Plans the Option C3 login footer: hides when a single login is on Auto with
/// no resets, shows a quiet reset link if resets are ready/expiring, or lays
/// out flat pills sorted healthiest-first with one-row `+N` collapsing.
pub fn plan_login_pills(
    logins: Vec<PoolLoginRow>,
    show_auto: bool,
    auto_selected: bool,
    is_pinned: bool,
    active_login_name: Option<&str>,
    reset_summary: Option<String>,
    expanded: bool,
) -> LoginFooterPlan {
    if show_auto && !is_pinned && logins.len() <= 1 {
        if let Some(reset_label) = reset_summary {
            let auto_summary = match active_login_name.filter(|s| !s.is_empty()) {
                Some(name) => format!("Auto \u{00B7} {name}"),
                None => "Auto".to_owned(),
            };
            return LoginFooterPlan::QuietResets {
                auto_summary,
                reset_label,
            };
        }
        return LoginFooterPlan::Hidden;
    }

    // Sort healthiest / most room first so collapsed row 1 surfaces the logins
    // with room, preserving pool order on ties.
    let mut indexed: Vec<(usize, PoolLoginRow)> = logins.into_iter().enumerate().collect();
    indexed.sort_by(|(ia, a), (ib, b)| {
        let sa = is_stopped_badge(a.badge.as_ref());
        let sb = is_stopped_badge(b.badge.as_ref());
        sa.cmp(&sb)
            .then_with(|| b.room.unwrap_or(100.0).total_cmp(&a.room.unwrap_or(100.0)))
            .then_with(|| ia.cmp(ib))
    });
    let mut ordered: Vec<PoolLoginRow> = indexed.into_iter().map(|(_, r)| r).collect();

    // Right pane is 345 px wide; subtract horizontal padding (22 px), Usage
    // button + gap (24 px), and the Auto pill + gap (50 px) when present.
    let row_budget = if show_auto { 248.0 } else { 298.0 };
    let all_fit = pack_pills(&ordered, row_budget) == ordered.len();
    let has_resets = reset_summary.is_some();

    if all_fit {
        return LoginFooterPlan::Pills(LoginPillsPlan {
            show_auto,
            auto_selected,
            visible: ordered,
            hidden_count: 0,
            show_less: false,
            has_resets,
            reset_summary,
        });
    }

    if expanded {
        return LoginFooterPlan::Pills(LoginPillsPlan {
            show_auto,
            auto_selected,
            visible: ordered,
            hidden_count: 0,
            show_less: true,
            has_resets,
            reset_summary,
        });
    }

    // Reserve room for the "+N" toggle pill (37 px + 5 px gap).
    let collapsed_budget = (row_budget - 42.0).max(60.0);
    let mut take = pack_pills(&ordered, collapsed_budget);
    if let Some(selected_idx) = ordered.iter().position(|r| r.is_selected) {
        if selected_idx >= take {
            let selected = ordered.remove(selected_idx);
            ordered.insert(0, selected);
            take = pack_pills(&ordered, collapsed_budget);
        }
    }
    let hidden_count = ordered.len().saturating_sub(take);
    ordered.truncate(take);
    LoginFooterPlan::Pills(LoginPillsPlan {
        show_auto,
        auto_selected,
        visible: ordered,
        hidden_count,
        show_less: false,
        has_resets,
        reset_summary,
    })
}

/// Hover tooltip for a flat login pill: name, full usage/note line, and any
/// reset count so numbers stay out of the pill without being lost.
pub fn pill_tooltip(row: &PoolLoginRow) -> String {
    let mut parts = vec![row.title.clone()];
    if let Some(sub) = row.subtitle.as_deref().filter(|s| !s.is_empty()) {
        parts.push(sub.to_owned());
    }
    if let Some(reset) = &row.reset {
        parts.push(reset.words.clone());
    }
    parts.join(" \u{00B7} ")
}

/// The line and list as text, for the automation's `composer-menu`: the
/// line after `---`, then (opened or not) each row as `[x] title - line`.
pub fn pool_login_lines(line: &(String, Option<String>), rows: &[PoolLoginRow]) -> Vec<String> {
    let mut lines = vec![match &line.1 {
        Some(on) => format!("--- {} {on}", line.0),
        None => format!("--- {}", line.0),
    }];
    for row in rows {
        let mut text = format!(
            "{}{}",
            if row.is_selected { "[x] " } else { "[ ] " },
            row.title
        );
        if let Some(sub) = &row.subtitle {
            text.push_str(&format!(" - {sub}"));
        }
        if let Some(reset) = &row.reset {
            text.push_str(&format!(" [{}: {}]", reset.words, reset.action.label()));
        }
        lines.push(text);
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::FixedOffset;
    use serde_json::json;

    #[test]
    fn the_login_line_says_auto_and_who_for_now_or_the_pinned_login() {
        let accounts = vec![
            account(
                "claude-main",
                "claude",
                "alex@acme.io",
                None,
                serde_json::Value::Null,
            ),
            account(
                "claude-1",
                "claude",
                "alex@globex.io",
                None,
                serde_json::Value::Null,
            ),
        ];
        let pool = Pool {
            id: "claude".into(),
            title: "Claude".into(),
            account_ids: vec!["claude-main".into(), "claude-1".into()],
            backup: Default::default(),
            icon: None,
            folders: vec![],
            keep_threads: false,
        };
        assert_eq!(
            login_line("claude-main", &accounts, Some(&pool)),
            ("Login: Auto".to_owned(), Some("(acme for now)".to_owned()))
        );
        let other = Pool {
            account_ids: vec!["claude-1".into()],
            ..pool.clone()
        };
        assert_eq!(
            login_line("claude-main", &accounts, Some(&other)),
            ("Login: Auto".to_owned(), None),
            "not one of the pool's logins"
        );
        assert_eq!(
            login_line("", &accounts, Some(&pool)),
            ("Login: Auto".to_owned(), None)
        );
        assert_eq!(
            login_line("claude-1", &accounts, None),
            ("Login: globex".to_owned(), None)
        );
    }

    #[test]
    fn the_list_is_auto_then_the_pools_logins_with_their_room() {
        let accounts = vec![
            account(
                "claude-main",
                "claude",
                "alex@acme.io",
                None,
                json!({ "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 19 }, { "kind": "weekly", "title": "Weekly", "remainingPercent": 61 }] }),
            ),
            account(
                "claude-1",
                "claude",
                "alex@globex.io",
                None,
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 80 }] }),
            ),
            account(
                "claude-2",
                "claude",
                "alex@initech.io",
                None,
                json!({ "blocked": true, "windows": [] }),
            ),
            account(
                "claude-9",
                "claude",
                "alex@umbrella.io",
                None,
                serde_json::Value::Null,
            ),
        ];
        let pool = Pool {
            id: "claude".into(),
            title: "Claude".into(),
            account_ids: vec!["claude-main".into(), "claude-1".into(), "claude-2".into()],
            backup: Default::default(),
            icon: None,
            folders: vec![],
            keep_threads: false,
        };
        let rows = pool_login_rows(&pool, &accounts, Some("claude"), None, &now());
        assert_eq!(
            rows.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(),
            ["Auto", "acme", "globex", "initech"]
        );
        assert!(
            rows[0].is_selected && rows.iter().skip(1).all(|r| !r.is_selected),
            "in the pool: Auto"
        );
        assert_eq!(rows[1].room_words().as_deref(), Some("19%"));
        assert_eq!(rows[1].badge, Some(ChipBadge::Low("19%".into())));
        assert_eq!(
            (rows[2].room_words().as_deref(), &rows[2].badge),
            (Some("80%"), &None)
        );
        assert_eq!(
            (rows[3].room_words().as_deref(), &rows[3].badge),
            (Some("limit"), &Some(ChipBadge::Blocked))
        );
        // A window at 0% with no flag yet is at its limit too.
        let dry = vec![account(
            "claude-main",
            "claude",
            "alex@acme.io",
            None,
            json!({ "windows": [{ "kind": "five_hour", "title": "5-hour", "remainingPercent": 0.4 }] }),
        )];
        let one = Pool {
            account_ids: vec!["claude-main".into()],
            ..pool.clone()
        };
        assert_eq!(
            pool_login_rows(&one, &dry, Some("claude"), None, &now())[1]
                .room_words()
                .as_deref(),
            Some("limit")
        );
        // Pinned to one of them: that one ticked, Auto not.
        let pinned = pool_login_rows(&pool, &accounts, None, Some("claude-1"), &now());
        assert_eq!(
            pinned
                .iter()
                .filter(|r| r.is_selected)
                .map(|r| r.title.as_str())
                .collect::<Vec<_>>(),
            ["globex"]
        );
        // Pinned to a login the pool hasn't got: listed first, ticked.
        let outside = pool_login_rows(&pool, &accounts, None, Some("claude-9"), &now());
        assert_eq!(
            (
                outside[1].title.as_str(),
                outside[1].is_selected,
                outside[1].room_words()
            ),
            ("umbrella", true, None)
        );
        // In another pool: nothing here ticked.
        assert!(
            pool_login_rows(&pool, &accounts, Some("work"), None, &now())
                .iter()
                .all(|r| !r.is_selected)
        );
        assert_eq!(
            pool_login_lines(
                &login_line("claude-main", &accounts, Some(&pool)),
                &rows[..2]
            ),
            [
                "--- Login: Auto (acme for now)",
                &format!("[x] Auto - {AUTO_HELP}"),
                "[ ] acme - 5h 19% · week 61%"
            ]
        );
    }

    fn account(
        id: &str,
        provider: &str,
        email: &str,
        note: Option<&str>,
        usage: serde_json::Value,
    ) -> Account {
        Account {
            id: id.into(),
            provider: provider.into(),
            title: email.into(),
            email: Some(email.into()),
            note: note.map(str::to_owned),
            usage: (!usage.is_null()).then_some(usage),
            ..Account::default()
        }
    }

    fn now() -> DateTime<FixedOffset> {
        FixedOffset::east_opt(0)
            .unwrap()
            .with_ymd_and_hms(2026, 11, 11, 9, 0, 0)
            .unwrap()
    }

    #[test]
    fn a_logins_line_says_its_note_and_room() {
        let usage = json!({ "windows": [
            { "kind": "five_hour", "title": "5-hour", "remainingPercent": 89.6, "resetsAt": "2026-11-11T13:40:00Z" },
            { "kind": "weekly", "title": "Weekly", "remainingPercent": 78, "resetsAt": "2026-11-12T13:00:00Z" },
            { "kind": "weekly_model", "title": "Weekly Fable", "remainingPercent": 2, "resetsAt": "2026-11-12T13:00:00Z" },
        ] });
        let main = account(
            "claude-main",
            "claude",
            "alex@example.com",
            Some("Work only"),
            usage,
        );
        // The tighter main window's reset; a model's own week never decides it.
        assert_eq!(
            subtitle(&main, &now()).as_deref(),
            Some("Work only · 5h 89% · week 78%, resets tomorrow 1 pm")
        );
        let blocked = account(
            "claude-4",
            "claude",
            "alex+4@example.com",
            None,
            json!({ "blocked": true, "windows": [
            { "kind": "five_hour", "title": "5-hour", "remainingPercent": 0, "resetsAt": "2026-11-11T10:30:00Z" },
            { "kind": "weekly", "title": "Weekly", "remainingPercent": 31, "resetsAt": "2026-11-13T09:00:00Z" },
        ] }),
        );
        assert_eq!(
            subtitle(&blocked, &now()).as_deref(),
            Some("Limit reached, resets 10:30 am")
        );
        assert_eq!(
            subtitle(
                &account("x", "claude", "x@y.z", None, serde_json::Value::Null),
                &now()
            ),
            None
        );
        assert_eq!(
            subtitle(
                &account("x", "claude", "x@y.z", Some(""), json!({ "windows": [] })),
                &now()
            ),
            None
        );
    }

    #[test]
    fn the_picker_groups_logins_by_provider_claude_first() {
        let accounts = vec![
            account(
                "codex-main",
                "codex",
                "alex@example.com",
                None,
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 12 }] }),
            ),
            account(
                "claude-main",
                "claude",
                "alex@example.com",
                None,
                serde_json::Value::Null,
            ),
            account(
                "gemini",
                "gemini",
                "g@example.com",
                None,
                serde_json::Value::Null,
            ),
            account(
                "claude-2",
                "",
                "work@example.com",
                Some("Work only"),
                json!({ "blocked": true, "windows": [] }),
            ),
        ];
        let sections = login_sections(&accounts, "claude-2", &now());
        assert_eq!(
            sections
                .iter()
                .map(|s| s.title.as_str())
                .collect::<Vec<_>>(),
            ["Claude", "Codex", "Gemini"]
        );
        assert_eq!(
            sections[0]
                .items
                .iter()
                .map(|i| i.id.as_str())
                .collect::<Vec<_>>(),
            ["claude-main", "claude-2"],
            "a login with no provider is Claude's"
        );
        assert!(sections[0].items[1].is_selected && sections[0].items[1].is_blocked);
        assert_eq!(sections[0].items[1].badge, Some(ChipBadge::Blocked));
        assert_eq!(
            sections[1].items[0].badge,
            Some(ChipBadge::Low("12%".into()))
        );
        assert_eq!(
            login_lines(&sections, Some("Usage from Token Stats at 9 am")),
            [
                "# Claude",
                "[ ] alex@example.com",
                "[x] work@example.com - Work only · Limit reached",
                "# Codex",
                "[ ] alex@example.com - week 12%",
                "# Gemini",
                "[ ] g@example.com",
                "--- Usage from Token Stats at 9 am",
            ]
        );
    }

    #[test]
    fn unpin_puts_a_thread_in_a_pool_with_its_login() {
        let pool = |id: &str, accounts: &[&str], folders: &[&str]| Pool {
            id: id.into(),
            title: id.into(),
            account_ids: accounts.iter().map(|a| a.to_string()).collect(),
            backup: Default::default(),
            icon: None,
            folders: folders.iter().map(|f| f.to_string()).collect(),
            keep_threads: false,
        };
        let pools = vec![
            pool("claude", &["claude-main", "claude-3"], &[]),
            pool("work", &["claude-2"], &["~/dev/work"]),
            pool("personal", &["codex-main", "claude-3"], &[]),
        ];
        assert_eq!(
            unpin_target(&pools, "claude-3", "/Users/alex/code", "/Users/alex", None).as_deref(),
            Some("claude"),
            "the first holding its login"
        );
        assert_eq!(
            unpin_target(
                &pools,
                "claude-3",
                "/Users/alex/code",
                "/Users/alex",
                Some("personal")
            )
            .as_deref(),
            Some("personal"),
            "the last picked, when it holds the login"
        );
        assert_eq!(
            unpin_target(
                &pools,
                "claude-3",
                "/Users/alex/code",
                "/Users/alex",
                Some("work")
            )
            .as_deref(),
            Some("claude"),
            "not one without the login"
        );
        assert_eq!(
            unpin_target(
                &pools,
                "claude-9",
                "/Users/alex/dev/work/app",
                "/Users/alex",
                None
            )
            .as_deref(),
            Some("work"),
            "no pool holds it: where a new thread there starts"
        );
        assert_eq!(
            unpin_target(&[], "claude-3", "/", "/Users/alex", None),
            None
        );
        let kept_first = vec![
            pool("work", &["claude-2", "claude-3"], &["~/dev/work"]),
            pool("claude", &["claude-main", "claude-3"], &[]),
        ];
        for last in [None, Some("work")] {
            assert_eq!(
                unpin_target(
                    &kept_first,
                    "claude-3",
                    "/Users/alex/code",
                    "/Users/alex",
                    last
                )
                .as_deref(),
                Some("claude"),
                "a pool kept for other folders isn't where it goes"
            );
        }
        assert_eq!(
            unpin_target(
                &kept_first,
                "claude-2",
                "/Users/alex/code",
                "/Users/alex",
                None
            )
            .as_deref(),
            Some("claude")
        );
        assert_eq!(
            unpin_target(
                &kept_first,
                "claude-3",
                "/Users/alex/dev/work/x",
                "/Users/alex",
                None
            )
            .as_deref(),
            Some("work")
        );
        let nested = vec![
            pool("convex", &["claude-2"], &["~/dev/convex"]),
            pool("app", &["claude-3"], &["~/dev/convex/app"]),
        ];
        assert_eq!(
            unpin_target(
                &nested,
                "claude-2",
                "/Users/alex/dev/convex/app",
                "/Users/alex",
                None
            )
            .as_deref(),
            Some("convex"),
            "a pool kept for a folder holding this one still counts"
        );
    }

    #[test]
    fn unpooled_login_list_has_no_auto_and_marks_pinned_unpooled_login() {
        let accounts = vec![
            account(
                "claude-main",
                "claude",
                "alex@acme.io",
                None,
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 100 }] }),
            ),
            account(
                "claude-solo",
                "claude",
                "mike@cannstudios.co",
                None,
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 15 }] }),
            ),
            account(
                "claude-studio",
                "claude",
                "mike@studio.io",
                None,
                json!({ "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 88 }] }),
            ),
            account(
                "cursor-solo",
                "cursor",
                "mike@cursor.sh",
                None,
                serde_json::Value::Null,
            ),
        ];
        let pools = vec![Pool {
            id: "main".into(),
            title: "Main".into(),
            account_ids: vec!["claude-main".into()],
            backup: Default::default(),
            icon: None,
            folders: vec![],
            keep_threads: false,
        }];
        assert_eq!(
            login_line_for("claude-solo", &accounts, None, true),
            (
                "Login: cannstudios".to_owned(),
                Some("(not in a pool)".to_owned())
            )
        );
        let rows = unpooled_login_rows(
            &pools,
            &accounts,
            Some("claude"),
            None,
            Some("claude-studio"),
            &now(),
        );
        assert_eq!(
            rows.iter().map(|r| r.title.as_str()).collect::<Vec<_>>(),
            vec!["cannstudios", "studio"]
        );
        assert!(rows.iter().all(|r| r.id.is_some()), "no Auto row");
        assert!(!rows[0].is_selected && rows[1].is_selected);
        assert_eq!(rows[0].badge, Some(ChipBadge::Low("15%".into())));
        // When the thread is currently on a pool, none of the unpooled logins are ticked.
        let on_pool = unpooled_login_rows(
            &pools,
            &accounts,
            Some("claude"),
            Some("main"),
            None,
            &now(),
        );
        assert!(on_pool.iter().all(|r| !r.is_selected));
    }

    #[test]
    fn a_login_with_a_reset_worth_using_says_so_in_both_lists() {
        let mut gmail = account(
            "codex-1",
            "codex",
            "alex@example.com",
            None,
            json!({ "blocked": true, "windows": [{ "kind": "weekly", "title": "Weekly", "remainingPercent": 0 }] }),
        );
        gmail.reset_hint = Some(crate::logins::ResetHint {
            why: "out".into(),
            available: 2,
            next_expires_at: Some("2026-12-09T00:00:00.000Z".into()),
        });
        let other = account(
            "codex-2",
            "codex",
            "sam@example.com",
            None,
            serde_json::Value::Null,
        );
        let accounts = vec![gmail.clone(), other];
        let sections = login_sections(&accounts, "codex-2", &now());
        let item = &sections[0].items[0];
        assert_eq!(
            item.reset.as_ref().map(|r| r.words.as_str()),
            Some("2 resets left")
        );
        assert!(sections[0].items[1].reset.is_none());
        assert!(login_lines(&sections, None)[1].ends_with(" [2 resets left: Use a reset]"));
        let pool = Pool {
            id: "codex".into(),
            title: "Codex".into(),
            account_ids: vec!["codex-1".into(), "codex-2".into()],
            backup: Default::default(),
            icon: None,
            folders: vec![],
            keep_threads: false,
        };
        let rows = pool_login_rows(&pool, &accounts, Some("codex"), None, &now());
        assert!(rows[0].reset.is_none(), "not on Auto");
        let offer = rows[1]
            .reset
            .as_ref()
            .expect("the login out of room offers one");
        assert_eq!(offer.words, "2 resets left");
        assert!(
            offer
                .tip
                .starts_with("Restores Codex alex's 5-hour and weekly limits now. 2 left"),
            "{}",
            offer.tip
        );
        // Once the soonest has expired it can't be counted on.
        gmail.reset_hint.as_mut().unwrap().next_expires_at =
            Some("2026-11-11T08:00:00.000Z".into());
        assert!(reset_offer(&gmail, &accounts, &now()).is_none());
    }

    fn pill_row(
        id: &str,
        title: &str,
        room: Option<f64>,
        badge: Option<ChipBadge>,
        selected: bool,
    ) -> PoolLoginRow {
        PoolLoginRow {
            id: Some(id.into()),
            title: title.into(),
            subtitle: room.map(|r| format!("week {}%", r.round() as i64)),
            room,
            badge,
            is_selected: selected,
            reset: None,
        }
    }

    #[test]
    fn single_login_auto_hides_footer_unless_resets_are_ready() {
        let one = vec![pill_row("c1", "convex", Some(31.), None, false)];
        assert_eq!(
            plan_login_pills(one.clone(), true, true, false, Some("convex"), None, false),
            LoginFooterPlan::Hidden
        );
        assert_eq!(
            plan_login_pills(
                one,
                true,
                true,
                false,
                Some("convex"),
                Some("2 resets expiring".into()),
                false
            ),
            LoginFooterPlan::QuietResets {
                auto_summary: "Auto \u{00B7} convex".into(),
                reset_label: "2 resets expiring".into(),
            }
        );
    }

    #[test]
    fn three_short_logins_fit_on_one_row_without_more_pill() {
        let rows = vec![
            pill_row(
                "c3",
                "cannstudios",
                Some(0.),
                Some(ChipBadge::Blocked),
                false,
            ),
            pill_row("c1", "gmail", Some(100.), None, false),
            pill_row(
                "c2",
                "gangbusters",
                Some(35.),
                Some(ChipBadge::Low("35%".into())),
                false,
            ),
        ];
        let plan = plan_login_pills(rows, true, true, false, Some("gmail"), None, false);
        match plan {
            LoginFooterPlan::Pills(LoginPillsPlan {
                show_auto,
                auto_selected,
                visible,
                hidden_count,
                show_less,
                ..
            }) => {
                assert!(show_auto);
                assert!(auto_selected);
                let titles: Vec<&str> = visible.iter().map(|r| r.title.as_str()).collect();
                assert_eq!(titles, vec!["gmail", "gangbusters", "cannstudios"]);
                assert_eq!(hidden_count, 0);
                assert!(!show_less);
            }
            other => panic!("expected Pills, got {other:?}"),
        }
    }

    #[test]
    fn ten_logins_collapse_to_top_row_promote_pinned_and_expand_inline() {
        let make = |pinned_id: Option<&str>| {
            vec![
                pill_row("c1", "gmail", Some(100.), None, pinned_id == Some("c1")),
                pill_row("c2", "work-eu", Some(88.), None, pinned_id == Some("c2")),
                pill_row("c3", "studio", Some(76.), None, pinned_id == Some("c3")),
                pill_row("c4", "convex", Some(64.), None, pinned_id == Some("c4")),
                pill_row("c5", "team-us", Some(52.), None, pinned_id == Some("c5")),
                pill_row(
                    "c6",
                    "gangbusters",
                    Some(21.),
                    Some(ChipBadge::Low("21%".into())),
                    pinned_id == Some("c6"),
                ),
                pill_row(
                    "c7",
                    "client-a",
                    Some(14.),
                    Some(ChipBadge::Low("14%".into())),
                    pinned_id == Some("c7"),
                ),
                pill_row(
                    "c8",
                    "client-b",
                    Some(9.),
                    Some(ChipBadge::Low("9%".into())),
                    pinned_id == Some("c8"),
                ),
                pill_row(
                    "c9",
                    "sandbox",
                    Some(0.),
                    Some(ChipBadge::Blocked),
                    pinned_id == Some("c9"),
                ),
                pill_row(
                    "c10",
                    "cannstudios",
                    Some(0.),
                    Some(ChipBadge::Blocked),
                    pinned_id == Some("c10"),
                ),
            ]
        };

        // Collapsed on Auto: top 3 healthy logins + "+7"
        match plan_login_pills(make(None), true, true, false, Some("gmail"), None, false) {
            LoginFooterPlan::Pills(LoginPillsPlan {
                visible,
                hidden_count,
                show_less,
                ..
            }) => {
                assert_eq!(visible.len() + hidden_count, 10);
                assert!(hidden_count > 0);
                assert!(!show_less);
                assert_eq!(visible[0].title, "gmail");
            }
            other => panic!("expected Pills, got {other:?}"),
        }

        // Collapsed while pinned to #8 (client-b): client-b is promoted to row 1
        match plan_login_pills(
            make(Some("c8")),
            true,
            false,
            true,
            Some("client-b"),
            None,
            false,
        ) {
            LoginFooterPlan::Pills(LoginPillsPlan {
                visible,
                hidden_count,
                ..
            }) => {
                assert_eq!(visible[0].title, "client-b");
                assert!(hidden_count > 0);
            }
            other => panic!("expected Pills, got {other:?}"),
        }

        // Expanded: all 10 logins shown with Less toggle
        match plan_login_pills(
            make(Some("c8")),
            true,
            false,
            true,
            Some("client-b"),
            None,
            true,
        ) {
            LoginFooterPlan::Pills(LoginPillsPlan {
                visible,
                hidden_count,
                show_less,
                ..
            }) => {
                assert_eq!(visible.len(), 10);
                assert_eq!(hidden_count, 0);
                assert!(show_less);
            }
            other => panic!("expected Pills, got {other:?}"),
        }
    }

    #[test]
    fn pool_reset_summary_distinguishes_expiring_from_available() {
        let mut a = account(
            "codex-1",
            "codex",
            "alex@example.com",
            None,
            serde_json::Value::Null,
        );
        a.reset_hint = Some(crate::logins::ResetHint {
            why: "expiring".into(),
            available: 2,
            next_expires_at: Some("2026-12-09T00:00:00.000Z".into()),
        });
        let mut b = account(
            "claude-1",
            "claude",
            "sam@example.com",
            None,
            serde_json::Value::Null,
        );
        b.reset_hint = Some(crate::logins::ResetHint {
            why: "out".into(),
            available: 1,
            next_expires_at: Some("2026-12-09T00:00:00.000Z".into()),
        });
        assert_eq!(
            pool_reset_summary(&[&a, &b], &now()).as_deref(),
            Some("2 resets expiring")
        );
        assert_eq!(
            pool_reset_summary(&[&b], &now()).as_deref(),
            Some("1 reset available")
        );
    }

    #[test]
    fn pill_tooltip_includes_name_usage_and_reset() {
        let mut row = pill_row(
            "c8",
            "client-b",
            Some(9.),
            Some(ChipBadge::Low("9%".into())),
            false,
        );
        row.reset = Some(ResetOffer {
            action: crate::reset_hint::ResetAction::RedeemCodex,
            words: "2 resets left".into(),
            tip: String::new(),
        });
        assert_eq!(
            pill_tooltip(&row),
            "client-b \u{00B7} week 9% \u{00B7} 2 resets left"
        );
    }
}
