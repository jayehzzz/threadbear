// The Usage panel and the activity bar's honey pot, a port of the Swift app's
// UsagePanel.swift and HoneyPot.swift. At the top of the panel, what's been
// spent: today's tokens, the last hour's and the week's, and a chart by the
// hour or the day with each login its own colour. Then a card per pool with a
// row for each login in it: a ring with its week's room, its logo and name,
// and one line saying whether it lasts. A click opens a row to its week's
// chart, its 5-hour window, a model's own week (Fable's, which Settings can
// hide) and its buttons. The panel's header has a button with its settings in
// a menu. The numbers and words are worked out in threadbear_core::usage;
// this draws them.
//
// The limits come with the runner's logins (hello, then `accounts.updated`
// and `pools.updated`); the tokens and the readings over time from
// `usage.stats`, asked for when the panel opens and once a minute while it's
// on screen. The icon, the chart's range, a login's row and the Show Weekly
// Fable switch send nothing to the runner, so they show at once; the spare
// week nudge goes through the app's runner settings, which show a change
// before the runner has it and take it back if it's refused.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::{call, icons, now_ms, shell, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::collections::HashSet;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use serde_json::{json, Value};
use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::chrono::{Local, TimeZone};
use threadbear_core::logins::{Account, RunnerLogins};
use threadbear_core::usage::{
    self as rules, BurnChart, Card, Chart, CostChart, CostSummary, LoginRow, LoginStatus, Meter,
    ModelBreakdown, ModelChart, Range, RunwayAccent, RunwayCard, Runways, SpendSummary,
    StandbyGroup, Stats, Tile, Tone,
};

/// How often the panel asks again while it's open, and how often it checks
/// it still is.
const REFRESH: Duration = Duration::from_secs(60);
const CHECK: Duration = Duration::from_secs(1);

/// Restrict both draft and saved defaults to this runner's effective pools.
fn honey_pool(logins: &RunnerLogins, draft: Option<String>) -> Option<String> {
    let effective_pools = logins.usage_pools.as_deref().unwrap_or(&logins.pools);
    let exists = |id: &String| effective_pools.iter().any(|p| &p.id == id);
    draft
        .filter(exists)
        .or_else(|| logins.defaults.pool_id.clone().filter(exists))
        .or_else(|| effective_pools.first().map(|p| p.id.clone()))
}

/// The Usage panel's and the icon's state (`Threadbear::usage`).
pub(crate) struct UsageState {
    /// `usage.stats`'s last answer.
    pub(crate) stats: Option<Stats>,
    /// `usageStatsSupported`: None until the runner has answered, false from
    /// one older than `usage.stats` (its spend isn't shown, and it isn't asked
    /// again).
    pub(crate) supported: Option<bool>,
    /// `None` until `usage.refresh` has answered; `false` on an older runner
    /// that returns `-32601`, falling back to `usage.stats`.
    pub(crate) refresh_supported: Option<bool>,
    /// True while a manual Refresh click is in flight.
    refreshing: bool,
    /// Generation counter so a superseded refresh task cannot clear a newer one.
    refresh_gen: u64,
    /// In-flight manual or reconnect refresh task.
    refresh_task: Option<Task<()>>,
    /// The chart's range, remembered as `usage.chartRange`.
    pub(crate) range: Range,
    /// Settings › General › Usage's switch, remembered as
    /// `usage.showModelWeeks`: on unless it's been turned off, when the
    /// logins leave out a model's own week ("Weekly Fable").
    pub(crate) show_model_weeks: bool,
    /// Logins a Find work for it is on its way for (`find_work`): their
    /// button spins and takes no clicks until the runner answers.
    pub(crate) finding_work: HashSet<String>,
    /// The logins' rows that are open to their charts and buttons, by pool
    /// and login (`row_key`). Not remembered: the panel opens shut.
    pub(crate) open: HashSet<String>,
    /// Asking while the panel's on screen.
    poll: Option<Task<()>>,
    /// The chart's slot under the pointer.
    hovered: Option<i64>,
    /// A clicked day/hour slot isolating that slot's per-model breakdown.
    selected_slot: Option<i64>,
    /// Whether the quiet API-equivalent cost summary drawer is expanded.
    show_cost_drawer: bool,
    /// Whether the cost breakdown shows lifetime instead of selected-period models.
    cost_all_tracked: bool,
    cost_hovered: Option<i64>,
    cost_plot: Rc<Cell<Option<Bounds<Pixels>>>>,
    /// Whether the detailed quota forecasts at the top are expanded.
    show_runways: bool,
    /// Whether the legacy per-pool account cards at the foot are expanded.
    show_pool_details: bool,
    /// Whether the per-model input/cache/output breakdown is expanded.
    show_model_details: bool,
    /// The chart's plot, where it was last drawn, for the pointer.
    plot: Rc<Cell<Option<Bounds<Pixels>>>>,
    pub(crate) scroll: ScrollHandle,
    /// The panel's width when it was last drawn: SwiftUI's ViewThatFits picks
    /// the meters' layout and whether a tile's line fits from it.
    width: Rc<Cell<f32>>,
    pot: Pot,
    /// The panel as a view of its own, made the first time it's shown.
    pub(crate) view: Option<Entity<UsagePanelView>>,
    /// Lightweight background fetch for the new-thread stats horizon.
    new_thread_fetch: Option<Task<()>>,
    new_thread_fetched_at: Option<Instant>,
}

/// The Usage panel as a view of its own, so the dock reuses its last frame
/// (`cached` in shell.rs), as SidebarView does. A spinner anywhere redraws
/// the window every frame, and drawn in with the shell the panel was laid out
/// and painted again each time, charts and all: with it open wide, a debug
/// build spent so long on frames that it stopped answering. Everything it
/// draws is the app's state, so it draws again whenever the app notifies, and
/// when it scrolls or changes size.
pub(crate) struct UsagePanelView {
    app: WeakEntity<Threadbear>,
    _app_changed: Subscription,
}

impl UsagePanelView {
    pub(crate) fn new(app: &Entity<Threadbear>, cx: &mut Context<Self>) -> Self {
        let app_changed = cx.observe(app, |_, _, cx| cx.notify());
        Self {
            app: app.downgrade(),
            _app_changed: app_changed,
        }
    }
}

impl Render for UsagePanelView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        match self.app.upgrade() {
            Some(app) => app.update(cx, |t, cx| t.render_usage_panel(false, window, cx)),
            None => div().into_any_element(),
        }
    }
}

impl UsageState {
    pub(crate) fn new(range: Option<&str>, show_model_weeks: Option<bool>) -> Self {
        UsageState {
            stats: None,
            supported: None,
            refresh_supported: None,
            refreshing: false,
            refresh_gen: 0,
            refresh_task: None,
            range: range.and_then(Range::from_name).unwrap_or_default(),
            show_model_weeks: show_model_weeks.unwrap_or(true),
            finding_work: HashSet::new(),
            open: HashSet::new(),
            poll: None,
            hovered: None,
            selected_slot: None,
            show_cost_drawer: true,
            cost_all_tracked: false,
            cost_hovered: None,
            cost_plot: Rc::new(Cell::new(None)),
            show_runways: true,
            show_pool_details: false,
            show_model_details: false,
            plot: Rc::new(Cell::new(None)),
            scroll: ScrollHandle::new(),
            width: Rc::new(Cell::new(0.)),
            pot: Pot::default(),
            view: None,
            new_thread_fetch: None,
            new_thread_fetched_at: None,
        }
    }
}

/// `usage.stats` (or `usage.refresh`, with `force`) for `days` days. A
/// runner from before 9 Dec 2026 takes up to 14 and answers `-32602` for
/// more: it gets 14, and the 30 and 90 days' charts show what it has.
async fn usage_call(
    client: Arc<threadbear_client::runner::Client>,
    method: &'static str,
    days: i64,
    force: Option<bool>,
) -> Result<Value, threadbear_client::runner::RpcError> {
    let params = |days: i64| match force {
        Some(force) => json!({ "days": days, "force": force }),
        None => json!({ "days": days }),
    };
    match call(client.clone(), method, params(days)).await {
        Err(e) if e.code == -32602 && days > 14 => call(client, method, params(14)).await,
        other => other,
    }
}

async fn fetch_usage(
    client: Arc<threadbear_client::runner::Client>,
    try_refresh: bool,
    force: bool,
    days: i64,
) -> (Result<Value, threadbear_client::runner::RpcError>, bool) {
    if try_refresh {
        let res = usage_call(client.clone(), "usage.refresh", days, Some(force)).await;
        match res {
            Err(e) if e.code == -32601 => {
                let fallback = usage_call(client, "usage.stats", days, None).await;
                return (fallback, true);
            }
            other => return (other, false),
        }
    }
    (usage_call(client, "usage.stats", days, None).await, false)
}

impl Threadbear {
    /// Loads up to 92 days of hourly token counts for the new-thread stats
    /// horizon when the Usage panel hasn't already fetched them recently.
    pub(crate) fn ensure_new_thread_usage_stats(&mut self, cx: &mut Context<Self>) {
        if !self.connected()
            || self.usage.supported == Some(false)
            || self.usage.new_thread_fetch.is_some()
        {
            return;
        }
        let fresh = self
            .usage
            .new_thread_fetched_at
            .is_some_and(|at| at.elapsed() < REFRESH);
        if fresh && self.usage.stats.is_some() {
            return;
        }
        self.usage.new_thread_fetched_at = Some(Instant::now());
        let client = self.client.clone();
        self.usage.new_thread_fetch = Some(cx.spawn(async move |this, cx| {
            let res = usage_call(client, "usage.stats", 92, None).await;
            this.update(cx, |t, cx| {
                t.usage.new_thread_fetch = None;
                match res {
                    Ok(v) => {
                        t.usage.stats = Some(Stats::decode(&v));
                        t.usage.supported = Some(true);
                        cx.notify();
                    }
                    Err(e) if e.code == -32601 => {
                        t.usage.supported = Some(false);
                    }
                    Err(_) => {}
                }
            })
            .ok();
        }));
    }

    /// The panel's charts (`loadUsageStats`): asks `usage.refresh` (soft) when
    /// the panel opens so stale quotas and token counts catch up at once, then
    /// polls `usage.stats` once a minute while it's on screen; ends when closed.
    fn keep_usage_fresh(&mut self, cx: &mut Context<Self>) {
        if self.usage.poll.is_some() || self.usage.supported == Some(false) {
            return;
        }
        self.usage.poll = Some(cx.spawn(async move |this, cx| {
            let mut asked: Option<Instant> = None;
            loop {
                if asked.is_none_or(|at| at.elapsed() >= REFRESH) {
                    let first = asked.is_none();
                    asked = Some(Instant::now());
                    let Ok((client, try_refresh, cached, days)) = this.read_with(cx, |t, _| {
                        (
                            t.client.clone(),
                            first && t.usage.refresh_supported != Some(false),
                            t.usage.stats.is_some(),
                            t.usage.range.stats_days(),
                        )
                    }) else {
                        break;
                    };
                    // The refresh re-reads every login's limits and can take
                    // up to 20 seconds: draw what the runner already has first,
                    // so the charts aren't a blank space until it lands.
                    if try_refresh && !cached {
                        if let Ok(v) = usage_call(client.clone(), "usage.stats", days, None).await {
                            this.update(cx, |t, cx| {
                                if t.usage.stats.is_none() {
                                    t.usage.stats = Some(Stats::decode(&v));
                                    t.usage.supported = Some(true);
                                    cx.notify();
                                }
                            })
                            .ok();
                        }
                    }
                    // Two weeks at least: the charts show one, and both tell
                    // whether a login keeps its weekends quiet
                    // (`usage::quiet_weekends`); 30 or 90 days when the chart
                    // shows those.
                    let (res, refresh_missing) =
                        fetch_usage(client, try_refresh, false, days).await;
                    let more = this.update(cx, |t, cx| {
                        if refresh_missing {
                            t.usage.refresh_supported = Some(false);
                        } else if try_refresh && res.is_ok() {
                            t.usage.refresh_supported = Some(true);
                        }
                        match res {
                            // Asked before the range went longer: the call
                            // set_usage_range made has the days it needs.
                            Ok(_) if days < t.usage.range.stats_days() => {}
                            Ok(v) => {
                                t.usage.stats = Some(Stats::decode(&v));
                                t.usage.supported = Some(true);
                            }
                            // A runner from before usage.stats.
                            Err(e) if e.code == -32601 => t.usage.supported = Some(false),
                            // Not connected just now: reconnect or the next minute tries again.
                            Err(_) => {}
                        }
                        cx.notify();
                        t.usage.supported != Some(false)
                    });
                    if !more.unwrap_or(false) {
                        break;
                    }
                }
                cx.background_executor().timer(CHECK).await;
                let showing = this
                    .read_with(cx, |t, cx| t.dock.read(cx).is_showing(shell::USAGE))
                    .unwrap_or(false);
                if !showing {
                    break;
                }
            }
            this.update(cx, |t, _| t.usage.poll = None).ok();
        }));
    }

    /// Triggers an on-demand `usage.refresh` (falling back to `usage.stats` on
    /// older runners). `force` comes from the Refresh icon button and shows a
    /// spinner while ignoring double-clicks until the runner answers.
    pub(crate) fn refresh_usage(&mut self, force: bool, cx: &mut Context<Self>) {
        if self.usage.refreshing {
            return;
        }
        self.usage.refresh_gen = self.usage.refresh_gen.wrapping_add(1);
        let gen = self.usage.refresh_gen;
        if force {
            self.usage.refreshing = true;
            cx.notify();
        }
        let client = self.client.clone();
        let try_refresh = self.usage.refresh_supported != Some(false);
        let days = self.usage.range.stats_days();
        self.usage.refresh_task = Some(cx.spawn(async move |this, cx| {
            let (res, refresh_missing) = fetch_usage(client, try_refresh, force, days).await;
            this.update(cx, |t, cx| {
                if t.usage.refresh_gen != gen {
                    return;
                }
                if refresh_missing {
                    t.usage.refresh_supported = Some(false);
                } else if try_refresh && res.is_ok() {
                    t.usage.refresh_supported = Some(true);
                }
                match res {
                    Ok(_) if days < t.usage.range.stats_days() => {}
                    Ok(v) => {
                        t.usage.stats = Some(Stats::decode(&v));
                        t.usage.supported = Some(true);
                    }
                    Err(e) if e.code == -32601 => t.usage.supported = Some(false),
                    Err(_) => {}
                }
                t.usage.refreshing = false;
                t.usage.refresh_task = None;
                cx.notify();
            })
            .ok();
        }));
    }

    /// Called when the runner reconnects: resets capability flags and refreshes
    /// immediately if the Usage panel is currently visible.
    pub(crate) fn on_usage_connected(&mut self, cx: &mut Context<Self>) {
        self.usage.supported = None;
        self.usage.refresh_supported = None;
        self.usage.refreshing = false;
        self.usage.refresh_gen = self.usage.refresh_gen.wrapping_add(1);
        self.usage.refresh_task = None;
        if self.dock.read(cx).is_showing(shell::USAGE) {
            self.refresh_usage(false, cx);
        }
    }

    /// The chart's range: shown at once from what the panel has, and
    /// remembered. A longer one than the last answer covered asks the runner
    /// for its days now rather than at the next minute's poll.
    pub(crate) fn set_usage_range(&mut self, range: Range, cx: &mut Context<Self>) {
        if self.usage.range == range {
            return;
        }
        let more = range.stats_days() > self.usage.range.stats_days();
        self.usage.range = range;
        self.usage.hovered = None;
        self.usage.cost_hovered = None;
        self.usage.selected_slot = None;
        self.settings.saved.usage_chart_range = Some(range.name().to_owned());
        self.save_settings_soon(cx);
        if more && self.usage.supported == Some(true) {
            let client = self.client.clone();
            let days = range.stats_days();
            cx.spawn(async move |this, cx| {
                let res = usage_call(client, "usage.stats", days, None).await;
                this.update(cx, |t, cx| {
                    // Only if the range hasn't moved on since.
                    if let (Ok(v), true) = (res, t.usage.range.stats_days() == days) {
                        t.usage.stats = Some(Stats::decode(&v));
                        cx.notify();
                    }
                })
                .ok();
            })
            .detach();
        }
        cx.notify();
    }

    pub(crate) fn toggle_usage_slot(&mut self, slot: Option<i64>, cx: &mut Context<Self>) {
        self.usage.selected_slot = if self.usage.selected_slot == slot {
            None
        } else {
            slot
        };
        cx.notify();
    }

    pub(crate) fn toggle_usage_cost_drawer(&mut self, cx: &mut Context<Self>) {
        self.usage.show_cost_drawer = !self.usage.show_cost_drawer;
        cx.notify();
    }

    pub(crate) fn set_usage_cost_scope(&mut self, all_tracked: bool, cx: &mut Context<Self>) {
        self.usage.cost_all_tracked = all_tracked;
        cx.notify();
    }

    pub(crate) fn toggle_usage_runways(&mut self, cx: &mut Context<Self>) {
        self.usage.show_runways = !self.usage.show_runways;
        cx.notify();
    }

    pub(crate) fn toggle_usage_pool_details(&mut self, cx: &mut Context<Self>) {
        self.usage.show_pool_details = !self.usage.show_pool_details;
        cx.notify();
    }

    pub(crate) fn toggle_usage_model_details(&mut self, cx: &mut Context<Self>) {
        self.usage.show_model_details = !self.usage.show_model_details;
        cx.notify();
    }

    /// Open or close a login's details in the Usage panel.
    pub(crate) fn toggle_usage_row(&mut self, key: &str, cx: &mut Context<Self>) {
        if !self.usage.open.remove(key) {
            self.usage.open.insert(key.to_owned());
        }
        cx.notify();
    }

    /// Settings › General › Usage's switch: the meters go or come back at
    /// once, and it's remembered. Nothing goes to the runner.
    pub(crate) fn set_show_model_weeks(&mut self, on: bool, cx: &mut Context<Self>) {
        if self.usage.show_model_weeks == on {
            return;
        }
        self.usage.show_model_weeks = on;
        self.settings.saved.usage_show_model_weeks = Some(on);
        self.save_settings_soon(cx);
        cx.notify();
    }

    /// The panel's settings as its header's menu lists them, each with
    /// whether it's on now (`rules::settings_menu`).
    pub(crate) fn usage_settings(&self) -> Vec<rules::SettingsLine> {
        let spare_week = self.runner_settings().and_then(|raw| {
            threadbear_core::runner_settings::RunnerSettings::decode(raw).spare_week
        });
        rules::settings_menu(
            &self.logins.accounts,
            self.usage.show_model_weeks,
            spare_week,
        )
    }

    /// A line of the header's menu, chosen: the same change its switch in
    /// Settings › General › Usage makes.
    fn set_usage_setting(
        &mut self,
        setting: rules::PanelSetting,
        on: bool,
        cx: &mut Context<Self>,
    ) {
        match setting {
            rules::PanelSetting::ModelWeeks => self.set_show_model_weeks(on, cx),
            rules::PanelSetting::SpareWeek => {
                self.update_runner_settings(json!({ "spareWeek": on }), cx)
            }
        }
    }

    /// The buttons on the panel's header (shell.rs's `accessory`): a simple
    /// refresh icon beside the settings menu button.
    pub(crate) fn usage_panel_buttons(&mut self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let show_refresh = self.usage.supported != Some(false);
        let has_settings = !self.usage_settings().is_empty();
        if !show_refresh && !has_settings {
            return None;
        }
        let secondary = palette(cx).secondary;
        let mut bar = h_flex().flex_none().items_center().gap(px(2.)).pr(px(4.));
        if show_refresh {
            let refresh = if self.usage.refreshing {
                div()
                    .id("usage-refresh")
                    .test_support()
                    .a11y_role(Role::Button)
                    .aria_label("Refreshing usage and quotas")
                    .flex_none()
                    .size(px(24.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .tip("Refreshing usage and quotas")
                    .child(
                        crate::spinner::Spinner::new()
                            .color(secondary)
                            .with_size(px(12.)),
                    )
                    .into_any_element()
            } else {
                div()
                    .id("usage-refresh")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label("Refresh usage and quotas")
                    .child(
                        Button::new("usage-refresh-button")
                            .icon(icons::symbol("arrow.clockwise").text_color(secondary))
                            .small()
                            .ghost()
                            .tooltip("Refresh usage and quotas")
                            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                                this.refresh_usage(true, cx)
                            })),
                    )
                    .into_any_element()
            };
            bar = bar.child(refresh);
        }
        if has_settings {
            let app = cx.entity().downgrade();
            let menu = crate::popup_host::dropdown_button(
                "usage-settings",
                Button::new("usage-settings-button")
                    .icon(icons::symbol("slider.horizontal.3").text_color(secondary))
                    .small()
                    .ghost()
                    .tooltip(rules::SETTINGS_MENU_TIP),
                px(260.),
                move |mut menu: PopupMenu, _, _, cx| {
                    // Read as the menu opens, so a tick is what's set now and
                    // not what was when the header was last drawn.
                    let lines = app
                        .upgrade()
                        .map(|a| a.read(cx).usage_settings())
                        .unwrap_or_default();
                    for line in lines {
                        let app = app.clone();
                        let (setting, on) = (line.setting, !line.on);
                        menu = menu.item(PopupMenuItem::new(line.title).checked(line.on).on_click(
                            move |_, _, cx| {
                                app.update(cx, |t, cx| t.set_usage_setting(setting, on, cx))
                                    .ok();
                            },
                        ));
                    }
                    menu
                },
            );
            bar = bar.child(
                div()
                    .id("usage-settings")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(rules::SETTINGS_MENU_TIP)
                    .child(menu),
            );
        }
        Some(bar.into_any_element())
    }

    /// Follow the open thread provider; other views use the active/default pool.
    fn honey_icon(&self) -> rules::HoneyIcon {
        let thread = self
            .selected
            .as_ref()
            .filter(|_| {
                self.home_page().is_none()
                    && self.projects.open.is_none()
                    && self.archive.open.is_none()
            })
            .and_then(|id| self.threads.get(id));
        let (logins, pool, account, runner) = if let Some(thread) = thread {
            let logins = match thread.runner_id.as_deref() {
                Some(runner) => self.remote.logins.get(runner),
                None => Some(&self.logins),
            };
            (
                logins,
                thread.pool_id.clone(),
                thread.account_id.clone(),
                thread.runner_id.as_deref(),
            )
        } else {
            let logins = self.new_thread_logins();
            let pool = logins.and_then(|l| honey_pool(l, self.with_draft(l, |d| d.pool_id())));
            (
                logins,
                pool,
                String::new(),
                self.new_thread.picks.runner.as_deref(),
            )
        };
        let mut icon = logins.map_or_else(
            || rules::HoneyIcon {
                level: 0.,
                login: None,
                scope: None,
                tip: "Usage\nWaiting for this runner's usage".to_owned(),
            },
            |l| {
                rules::thread_honey(
                    l.usage_pools.as_deref().unwrap_or(&l.pools),
                    &l.accounts,
                    pool.as_deref(),
                    &account,
                    now_ms(),
                    &Local,
                )
            },
        );
        // Equal local ids on two runners do not mean the same allowance.
        if let Some(runner) = runner {
            icon.login = icon.login.map(|login| format!("{runner}/{login}"));
            icon.scope = icon.scope.map(|scope| format!("{runner}/{scope}"));
        }
        icon
    }

    pub(crate) fn honey_pot(&mut self) -> (AnyElement, String) {
        let icon = self.honey_icon();
        self.usage.pot.see(icon.level, icon.scope);
        (self.usage.pot.element(), icon.tip)
    }

    /// The panel in the dock: its own view, drawn again only when it has to
    /// be. A drag's ghost of it is drawn in place, as the Threads panel's is.
    pub(crate) fn usage_panel(
        &mut self,
        ghost: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if ghost {
            return self.render_usage_panel(true, window, cx);
        }
        let app = cx.entity();
        let view = self
            .usage
            .view
            .get_or_insert_with(|| cx.new(|cx| UsagePanelView::new(&app, cx)))
            .clone();
        AnyView::from(view)
            .cached(StyleRefinement::default().size_full())
            .into_any_element()
    }

    /// The panel (`UsagePanel`): Runway Studio layout — forecast burn-down
    /// cards for Codex and Antigravity at the top, followed by the token-first
    /// explorer (daily/hourly stacked chart + per-model token anatomy + quiet
    /// collapsible total-value pill), then pool cards and settings.
    #[expect(
        clippy::too_many_lines,
        reason = "the panel lays out the forecasts, token charts and expandable account rows"
    )]
    pub(crate) fn render_usage_panel(
        &mut self,
        ghost: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if !ghost {
            self.keep_usage_fresh(cx);
        }
        let now = now_ms();
        let zone = Local;
        let p = palette(cx);
        let dark = cx.theme().is_dark();
        let accounts = &self.logins.accounts;
        let stats = self.usage.stats.as_ref();
        // Until it's been drawn once, about the width it docks at.
        let width = Some(self.usage.width.get())
            .filter(|w| *w > 0.)
            .unwrap_or(style::zoomed(320.));
        let content = (width - style::zoomed(32.)).max(0.);
        let mut column = v_flex().w_full().p(px(16.)).gap(px(14.));
        if rules::needs_newer_runner(accounts) {
            column = column.child(
                div()
                    .text_size(px(12.))
                    .line_height(px(15.))
                    .text_color(p.secondary)
                    .child(rules::NEWER_RUNNER),
            );
        }

        // 1. Forecast-first quota burn-down predictions (Codex + Antigravity 5h & weekly)
        //    plus grouped standby model-access cards (Claude & GPT, Argon, etc.).
        let runways = rules::runways_named(
            accounts,
            stats,
            self.usage.show_model_weeks,
            now,
            &zone,
            |prov| self.logins.provider_title(prov),
        );
        if !runways.cards.is_empty() || !runways.standby.is_empty() {
            column = column.child(runway_section(
                &runways,
                self.usage.show_runways,
                self.usage.refreshing,
                content,
                now,
                &p,
                cx,
            ));
        } else if self.usage.supported != Some(false) {
            column = column.child(
                h_flex()
                    .items_center()
                    .child(div().flex_1())
                    .child(usage_refresh_button(self.usage.refreshing, &p, cx)),
            );
        }

        // 2. Token-first explorer: summary tiles, daily/hourly stacked chart by
        //    model (Codex + Antigravity + Claude, clickable day filter),
        //    per-model Input/Cache/Output anatomy, and quiet collapsible cost pill.
        if let Some(stats) = stats {
            let tiles = rules::tiles(stats, accounts, self.usage.range, now, &zone);
            let cost = rules::cost_summary(stats, accounts, self.usage.range, now, &zone);
            let measuring: &Window = window;
            let mut spend = v_flex().gap(px(10.));

            // Show tracked total even when the selected chart range is empty.
            if cost.range_usd > 0.005 || cost.tracked_tokens > 0 {
                let chart = rules::cost_chart(stats, accounts, self.usage.range, now, &zone);
                spend = spend.child(cost_strip(
                    &cost,
                    &chart,
                    self.usage.show_cost_drawer,
                    self.usage.cost_all_tracked,
                    self.usage.cost_hovered,
                    self.usage.cost_plot.clone(),
                    self.usage.range,
                    content,
                    dark,
                    &p,
                    cx,
                ));
            }

            spend = spend.child(
                h_flex().items_start().gap(px(10.)).children(
                    tiles
                        .iter()
                        .enumerate()
                        .map(|(i, t)| stat_tile(i, t, content, &p, measuring)),
                ),
            );

            if !stats.models.is_empty() {
                let mchart = rules::model_chart(stats, accounts, self.usage.range, now, &zone);
                let selected = self
                    .usage
                    .selected_slot
                    .filter(|s| mchart.slots.iter().any(|(slot, _)| slot == s));
                let (from, to) = match selected {
                    Some(slot) => (slot, slot + mchart.slot_len(slot).unwrap_or(24 * 3_600_000)),
                    None => rules::range_bounds(self.usage.range, now, &zone),
                };
                let breakdowns = rules::model_breakdowns(stats, accounts, from, to);
                spend = spend.child(model_explorer_card(
                    &mchart,
                    &breakdowns,
                    self.usage.hovered,
                    selected,
                    self.usage.show_model_details,
                    self.usage.plot.clone(),
                    self.usage.range,
                    now,
                    dark,
                    &p,
                    cx,
                ));
            } else {
                let chart = rules::chart(stats, accounts, self.usage.range, now, &zone);
                spend = spend.child(tokens_chart(
                    &chart,
                    accounts,
                    self.usage.hovered,
                    self.usage.plot.clone(),
                    self.usage.range,
                    now,
                    &p,
                    cx,
                ));
            }
            if !stats.ready {
                spend = spend.child(
                    div()
                        .text_size(px(11.))
                        .line_height(px(14.))
                        .text_color(p.tertiary)
                        .child(rules::PARTIAL),
                );
            }
            column = column.child(spend);
        }
        // 3. Optional per-pool login breakdown (collapsed by default so there
        //    are no duplicate quota boxes at the foot of the panel). Its
        //    settings (whether to show a model's own week, and the spare week
        //    nudges) live in Settings › General › Usage and the header menu.
        let finding = &self.usage.finding_work;
        let pool_cards = rules::cards_named(
            &self.logins.pools,
            accounts,
            stats,
            self.usage.show_model_weeks,
            now,
            &zone,
            |prov| self.logins.provider_title(prov),
        );
        if !pool_cards.is_empty() {
            let expanded = self.usage.show_pool_details;
            let arrow = if expanded { "▾" } else { "▸" };
            let toggle = h_flex()
                .id("usage-pool-details-toggle")
                .role(Role::Button)
                .aria_expanded(expanded)
                .aria_label("Toggle per-pool login details")
                .gap(px(5.))
                .py(px(2.))
                .cursor_pointer()
                .tip("Show or hide detailed per-pool login cards")
                .on_click(
                    cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_usage_pool_details(cx)),
                )
                .child(
                    div()
                        .text_size(px(11.))
                        .line_height(px(14.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.tertiary)
                        .child(format!(
                            "{arrow} Pools & account details ({})",
                            pool_cards.len()
                        )),
                );
            column = column.child(toggle);
            if expanded {
                for card in pool_cards {
                    column = column.child(pool_card(
                        &card,
                        accounts,
                        &self.usage.open,
                        finding,
                        &self.resetting,
                        content,
                        dark,
                        now,
                        &p,
                        cx,
                    ));
                }
            }
        }
        if let Some(footer) = rules::footer(accounts, now, &zone) {
            column = column.child(
                div()
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .text_color(p.tertiary)
                    .child(footer),
            );
        }
        let scroll = self.usage.scroll.clone();
        let measured = self.usage.width.clone();
        div()
            .relative()
            .size_full()
            .child(
                div()
                    .id("usage-panel")
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&scroll)
                    .child(column),
            )
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .child(div().size_full().vertical_scrollbar(&scroll)),
            )
            .when(!ghost, |s| {
                // The width for the next frame; a change draws it again at
                // once, so the tiles and meters settle in the same moment.
                s.child(
                    canvas(
                        move |bounds, window, _| {
                            let now = f32::from(bounds.size.width);
                            if (now - measured.get()).abs() > 0.5 {
                                measured.set(now);
                                window.request_animation_frame();
                            }
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .size_full(),
                )
            })
            .into_any_element()
    }

    /// The panel as the automation's `dump` reports it, in the Swift app's
    /// shape (AppDump.Usage): whether it's open, its lines, and what each part
    /// says.
    #[cfg(feature = "automation")]
    pub(crate) fn usage_dump(&self, cx: &App) -> Value {
        let now = now_ms();
        let zone = Local;
        let accounts = &self.logins.accounts;
        let stats = self.usage.stats.as_ref();
        let icon = self.honey_icon();
        let mut notes = Vec::new();
        if rules::needs_newer_runner(accounts) {
            notes.push(rules::NEWER_RUNNER);
        }
        if stats.is_some_and(|s| !s.ready) {
            notes.push(rules::PARTIAL);
        }
        json!({
            "shown": self.dock.read(cx).is_showing(shell::USAGE),
            // The header's menu: each setting and whether it's ticked.
            "menu": self.usage_settings().iter().map(|l| json!({ "title": l.title, "on": l.on })).collect::<Vec<_>>(),
            "pools": self.logins.pools.iter().map(threadbear_core::pools::to_json).collect::<Vec<_>>(),
            "lines": rules::lines_named(&self.logins.pools, accounts, stats, now, &zone, |p| self.logins.provider_title(p)),
            "icon": {
                "percent": (icon.level * 100.).round() as i64,
                "login": icon.login,
                "tip": icon.tip,
                "dot": rules::usage_dot(accounts, now),
            },
            "tiles": stats.map(|s| rules::tiles(s, accounts, self.usage.range, now, &zone).iter().map(|t| json!({ "title": t.title, "value": t.value, "detail": t.detail })).collect::<Vec<_>>()).unwrap_or_default(),
            "chart": stats.map(|s| {
                let c = rules::chart(s, accounts, self.usage.range, now, &zone);
                json!({ "title": c.title, "range": c.range.name(), "key": c.spending.iter().map(|id| rules::login_label(id, accounts)).collect::<Vec<_>>(), "empty": c.empty })
            }),
            "cards": rules::cards_named(&self.logins.pools, accounts, stats, self.usage.show_model_weeks, now, &zone, |p| self.logins.provider_title(p)).iter().map(|card| json!({
                "title": card.title,
                "today": card.today.as_ref().map(|t| &t.0),
                "logins": card.sections.iter().flat_map(|section| section.logins.iter().map(move |l| json!({
                    "name": l.name,
                    "open": self.usage.open.contains(&row_key(&card.id, l)),
                    "provider": section.title,
                    "note": l.note,
                    "today": l.today.as_ref().map(|t| &t.0),
                    "status": l.status.map(LoginStatus::words),
                    // What the card draws: its logo, the one line under its
                    // name, the ring's number, the 5-hour chip and, with no
                    // reading, why.
                    "logo": l.provider,
                    "line": l.headline.as_ref().map(|v| &v.text).or_else(|| l.spend.as_ref().map(|s| &s.line)),
                    "lineTip": l.headline_tip.as_deref().or_else(|| l.spend.as_ref().map(|s| s.tip.as_str())),
                    "ring": l.ring.map(|r| r.round() as i64),
                    "fiveHour": l.five_hour.as_ref().map(|c| &c.text),
                    "why": l.unknown.as_ref().map(|u| &u.text),
                    "spend": l.spend.as_ref().map(|s| json!({
                        "badge": s.badge,
                        "line": s.line,
                        "weekTotal": s.week_total,
                        "breakdown": s.breakdown.iter().map(|b| json!({
                            "provider": b.provider,
                            "model": b.model,
                            "summary": b.summary,
                        })).collect::<Vec<_>>(),
                    })),
                    "signInEnds": l.sign_in_ends,
                    "reset": l.reset.as_ref().map(|r| json!({ "line": r.words, "tip": r.tip, "expiring": r.expiring, "button": r.action.label(), "busy": r.action.has_pending_state() && self.resetting.contains(&l.id) })),
                    "yearToken": l.year_token,
                    "findWork": rules::can_find_work(l),
                    "findingWork": self.usage.finding_work.contains(&l.id),
                    "tokenButton": l.can_token && (l.year_token.is_none() || l.status == Some(LoginStatus::SignedOut) || l.sign_in_ends.is_some()),
                    "meters": l.meters.iter().map(|m| json!({ "title": m.title, "left": m.left, "verdict": m.verdict.as_ref().map(|v| &v.text) })).collect::<Vec<_>>(),
                    "more": l.more,
                }))).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
            "notes": notes,
            // Settings › General › Usage's switch: what it says and whether
            // it's on, while some login has a model's own week to switch.
            "settings": Some(rules::model_week_titles(accounts)).filter(|t| !t.is_empty()).map(|t| json!({ "switch": rules::model_weeks_switch(&t), "on": self.usage.show_model_weeks })),
            "footer": rules::footer(accounts, now, &zone),
        })
    }
}

fn usage_range_picker(
    id: &'static str,
    menu_id: &'static str,
    button_id: &'static str,
    range: Range,
    cx: &mut Context<Threadbear>,
) -> impl IntoElement {
    const RANGE_TIP: &str =
        "Show today by the hour, the last 7, 14 or 30 days by the day, or 90 days by the week";
    let app = cx.entity().downgrade();
    div()
        .id(id)
        .flex_none()
        .test_support()
        .a11y_role(Role::GenericContainer)
        .aria_label(RANGE_TIP.to_owned())
        .child(crate::popup_host::dropdown_button(
            menu_id,
            Button::new(button_id)
                .label(range.title())
                .small()
                .ghost()
                .dropdown_caret(true)
                .tooltip(RANGE_TIP),
            px(110.),
            move |mut menu: PopupMenu, _, _, cx| {
                let on = app.upgrade().map(|a| a.read(cx).usage.range);
                for r in Range::ALL {
                    let app = app.clone();
                    menu = menu.item(
                        PopupMenuItem::new(r.title())
                            .checked(on == Some(r))
                            .on_click(move |_, _, cx| {
                                app.update(cx, |t, cx| t.set_usage_range(r, cx)).ok();
                            }),
                    );
                }
                menu
            },
        ))
}

/// `TokensChart`: tokens by the hour today, by the day for the last 7, 14 or 30
/// days, or by the week for 90, stacked by login. Hovering a bar shows what's in it.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn tokens_chart(
    chart: &Chart,
    accounts: &[Account],
    hovered: Option<i64>,
    plot: Rc<Cell<Option<Bounds<Pixels>>>>,
    range: Range,
    now: i64,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let accounts = accounts.to_vec();
    let dark = cx.theme().is_dark();
    let hovered = hovered.filter(|h| chart.slots.iter().any(|(s, _)| s == h));
    let segments = usage_range_picker(
        "usage-range",
        "usage-range-menu",
        "usage-range-button",
        range,
        cx,
    );
    let header = h_flex()
        .items_center()
        .child(
            div()
                .text_size(px(12.5))
                .line_height(px(15.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.fg)
                .child(chart.title),
        )
        .child(div().flex_1())
        .child(segments);
    let drawn = chart.clone();
    let names = accounts.clone();
    let (grid, rule, labels) = (p.grid, p.now_rule, p.secondary);
    let paint_plot = plot.clone();
    let picture = canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            paint_tokens(
                &drawn,
                &names,
                hovered,
                dark,
                grid,
                rule,
                labels,
                &paint_plot,
                bounds,
                window,
                cx,
            )
        },
    )
    .size_full();
    let mut area = div()
        .id("usage-chart")
        .relative()
        .w_full()
        .h(px(130.))
        .child(picture)
        .on_mouse_move(cx.listener({
            let chart = chart.clone();
            move |this, e: &MouseMoveEvent, _, cx| {
                let slot = plot
                    .get()
                    .filter(|b| b.contains(&e.position))
                    .and_then(|b| {
                        let along =
                            f32::from(e.position.x - b.origin.x) / f32::from(b.size.width).max(1.);
                        chart.slot_at(
                            chart.start
                                + ((chart.end - chart.start) as f64 * f64::from(along)) as i64,
                        )
                    });
                if this.usage.hovered != slot {
                    this.usage.hovered = slot;
                    cx.notify();
                }
            }
        }))
        .on_hover(cx.listener(|this, over: &bool, _, cx| {
            if !*over && this.usage.hovered.take().is_some() {
                cx.notify();
            }
        }));
    if let Some(slot) = hovered {
        area = area.child(hover_note(chart, slot, &accounts, dark, now, p, cx));
    }
    if let Some(empty) = chart.empty {
        area = area.child(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(11.))
                .text_color(p.tertiary)
                .child(empty),
        );
    }
    // The key: only the logins that spent something here, in the logins'
    // own order, so the colours read without a hover. Wrapped a whole
    // name at a time, as the Swift one is.
    let key = (chart.spending.len() > 1).then(|| {
        div()
            .flex()
            .flex_wrap()
            .gap_x(px(12.))
            .gap_y(px(4.))
            .children(chart.spending.iter().map(|id| {
                h_flex()
                    .flex_none()
                    .gap(px(5.))
                    .child(dot(login_colour(id, &accounts, dark), p))
                    .child(
                        div()
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .text_color(p.secondary)
                            .whitespace_nowrap()
                            .child(rules::login_label(id, &accounts)),
                    )
            }))
    });
    card_box(v_flex().gap(px(8.)).p(px(12.)), p)
        .child(header)
        .child(area)
        .children(key)
        .into_any_element()
}

/// The colours the panel draws in, for this look.
struct Palette {
    fg: Hsla,
    secondary: Hsla,
    tertiary: Hsla,
    card: Hsla,
    card_edge: Hsla,
    warn_card: Hsla,
    warn_edge: Hsla,
    divider: Hsla,
    grid: Hsla,
    now_rule: Hsla,
    track: Hsla,
    selected_segment: Hsla,
    bar_track: Hsla,
    bar_fill: Hsla,
    plot: Hsla,
    red: Hsla,
    orange: Hsla,
    green: Hsla,
    teal: Hsla,
    blue: Hsla,
    indigo: Hsla,
    coral: Hsla,
    purple: Hsla,
    note: Hsla,
    note_edge: Hsla,
}

fn palette(cx: &App) -> Palette {
    let dark = cx.theme().is_dark();
    let system = |dark_hex: u32, light_hex: u32| -> Hsla {
        rgb(if dark { dark_hex } else { light_hex }).into()
    };
    let primary = |alpha: f32| style::primary_opacity(cx, alpha);
    let orange = system(0xFF9F0A, 0xFF9500);
    Palette {
        fg: style::label_text(cx),
        secondary: style::secondary_text(cx),
        tertiary: style::tertiary_label(cx),
        // The cards' fill: a shade lighter than the panel, with a hairline.
        card: primary(0.035),
        card_edge: primary(0.07),
        warn_card: orange.opacity(if dark { 0.08 } else { 0.09 }),
        warn_edge: orange.opacity(if dark { 0.3 } else { 0.35 }),
        divider: style::hairline(cx).opacity(0.6),
        grid: primary(0.06),
        now_rule: primary(0.25),
        // The range's segmented control, as macOS draws a small one
        // (measured from the Swift app's: the same in both looks).
        track: primary(0.075),
        selected_segment: primary(0.19),
        bar_track: primary(0.08),
        bar_fill: primary(0.45),
        plot: primary(0.025),
        // Distinct semantic and provider/window accent colours.
        red: system(0xFF453A, 0xFF3B30),
        orange,
        green: system(0x30D158, 0x28A745),
        teal: system(0x5AC8FA, 0x32ADE6),
        blue: system(0x0A84FF, 0x007AFF),
        indigo: system(0x8E7CFF, 0x6E56CF),
        coral: system(0xFF7A59, 0xE85D3F),
        purple: system(0xBF5AF2, 0xAF52DE),
        note: cx.theme().popover,
        note_edge: style::hairline(cx),
    }
}

fn accent_colour(accent: RunwayAccent, p: &Palette) -> Hsla {
    match accent {
        RunwayAccent::Red => p.red,
        RunwayAccent::Orange => p.orange,
        RunwayAccent::Blue => p.blue,
        RunwayAccent::Cyan => p.teal,
        RunwayAccent::Indigo => p.indigo,
        RunwayAccent::Coral => p.coral,
        RunwayAccent::Emerald => p.green,
        RunwayAccent::Purple => p.purple,
    }
}

/// A model's colour in the stacked bar chart and anatomy bars.
fn model_colour(slot: usize, dark: bool) -> Hsla {
    rgb(rules::model_colour(slot, dark)).into()
}

/// A login's colour (`LoginColours`), grey past the palette's eight.
fn login_colour(id: &str, accounts: &[Account], dark: bool) -> Hsla {
    match rules::login_colour(id, accounts, dark) {
        Some(hex) => rgb(hex).into(),
        None => hsla(0., 0., 0.56, 1.),
    }
}

/// `Card`: the fill and hairline behind the tiles, the chart and each pool.
/// The hairline is drawn over the edge rather than taking room inside it, as
/// SwiftUI's strokeBorder in a background is; GPUI's own border pushed every
/// card's insides 1 in and made each 2 taller.
fn card_box(el: Div, p: &Palette) -> Div {
    el.relative().rounded(px(8.)).bg(p.card).child(
        div()
            .absolute()
            .inset_0()
            .rounded(px(8.))
            .border_1()
            .border_color(p.card_edge),
    )
}

/// `LoginDot`: a login's colour beside its name.
fn dot(colour: Hsla, _p: &Palette) -> Div {
    div().flex_none().size(px(7.)).rounded_full().bg(colour)
}

/// SwiftUI's `.monospacedDigit()`: the numbers don't shift as they change.
fn tabular() -> FontFeatures {
    FontFeatures(Arc::new(vec![("tnum".into(), 1)]))
}

fn text_width(text: &str, size: f32, weight: FontWeight, window: &Window) -> f32 {
    let font = Font {
        weight,
        ..window.text_style().font()
    };
    let run = TextRun {
        len: text.len(),
        font,
        color: Hsla::default(),
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    f32::from(
        window
            .text_system()
            .shape_line(
                SharedString::from(text.to_owned()),
                gpui_kit::px(size),
                &[run],
                None,
            )
            .width,
    )
}

/// `StatTile`: a number with its name over it and a quiet line under it, or
/// nothing there when the line doesn't fit (a narrow panel): the tip says it
/// either way. The number shrinks to fit, to six tenths of its size.
fn stat_tile(index: usize, tile: &Tile, content: f32, p: &Palette, window: &Window) -> AnyElement {
    let inner = ((content - style::zoomed(20.)) / 3. - style::zoomed(20.)).max(0.);
    let size = style::zoomed(22.);
    let natural = text_width(&tile.value, size, FontWeight::SEMIBOLD, window);
    let value_size = if natural > inner && natural > 0. {
        (inner / natural).max(0.6) * 22.
    } else {
        22.
    };
    let detail = tile
        .detail
        .clone()
        .filter(|d| text_width(d, style::zoomed(11.), FontWeight::NORMAL, window) <= inner);
    crate::highlights::tipped_as(
        card_box(div(), p)
            .id(("usage-tile", index))
            .flex_1()
            .min_w_0()
            .p(px(10.)),
        tile.tip.clone(),
        gpui_kit::Role::GenericContainer,
    )
    .child(
        v_flex()
            .gap(px(2.))
            .child(
                div()
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(p.secondary)
                    .child(tile.title),
            )
            .child(
                div()
                    .text_size(px(value_size))
                    .line_height(px(26.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .font_features(tabular())
                    .text_color(p.fg)
                    .whitespace_nowrap()
                    .child(tile.value.clone()),
            )
            .child(
                div()
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .text_color(p.tertiary)
                    .whitespace_nowrap()
                    .child(detail.unwrap_or_else(|| " ".to_owned())),
            ),
    )
    .into_any_element()
}

/// The chart itself: grid lines, the bars stacked by login, the dashed line
/// at now on today's, and the axes' words. The pointer's slot stays as it is
/// and the rest fade, as the Swift chart's selection does.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn paint_tokens(
    chart: &Chart,
    accounts: &[Account],
    hovered: Option<i64>,
    dark: bool,
    grid: Hsla,
    rule: Hsla,
    labels: Hsla,
    plot_out: &Cell<Option<Bounds<Pixels>>>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let z = style::zoomed;
    let label_size = z(11.);
    let value_words: Vec<String> = chart
        .value_ticks
        .iter()
        .map(|v| rules::tokens(*v))
        .collect();
    let widest = value_words
        .iter()
        .map(|w| text_width(w, label_size, FontWeight::NORMAL, window))
        .fold(0., f32::max);
    // The value axis on the trailing side, its words 5 from the plot; the
    // time axis's words under it, 18 in all.
    let (left, top) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
    let width = (f32::from(bounds.size.width) - widest - z(5.)).max(1.);
    let height = (f32::from(bounds.size.height) - z(18.)).max(1.);
    let plot = Bounds::new(
        point(gpui_kit::px(left), gpui_kit::px(top)),
        size(gpui_kit::px(width), gpui_kit::px(height)),
    );
    plot_out.set(Some(plot));
    if !shown(bounds, window) {
        return;
    }
    let span = (chart.end - chart.start).max(1) as f32;
    let x_of = |at: i64| left + width * (at - chart.start) as f32 / span;
    let top_value = chart.value_ticks.last().copied().unwrap_or(0).max(1) as f32;
    let y_of = |v: f32| top + height - height * (v / top_value);
    // The time axis's lines are dashed, its words after each mark; the value
    // axis's lines solid, its words centred on them (Swift Charts' own look).
    for (at, _) in &chart.ticks {
        hairline(
            point(x_of(*at), top),
            point(x_of(*at), top + height),
            true,
            grid,
            window,
        );
    }
    hairline(
        point(left + width, top),
        point(left + width, top + height),
        true,
        grid,
        window,
    );
    for value in &chart.value_ticks {
        let y = y_of(*value as f32);
        hairline(point(left, y), point(left + width, y), false, grid, window);
    }
    let mut stacked: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for bar in &chart.bars {
        let Some(&(slot, length)) = chart.slots.iter().find(|(s, _)| *s == bar.start) else {
            continue;
        };
        let below = *stacked.get(&slot).unwrap_or(&0);
        stacked.insert(slot, below.saturating_add(bar.tokens));
        let (x0, x1) = (x_of(slot), x_of(slot + length));
        // Four fifths of the slot, in its middle.
        let inset = (x1 - x0) * 0.1;
        let (y_low, y_high) = (y_of(below as f32), y_of((below + bar.tokens) as f32));
        let colour = login_colour(&bar.account_id, accounts, dark);
        let colour = if hovered.is_none_or(|h| h == slot) {
            colour
        } else {
            colour.opacity(0.45)
        };
        window.paint_quad(gpui_kit::fill(
            Bounds::new(
                point(gpui_kit::px(x0 + inset), gpui_kit::px(y_high)),
                size(
                    gpui_kit::px((x1 - x0 - 2. * inset).max(0.5)),
                    gpui_kit::px((y_low - y_high).max(0.)),
                ),
            ),
            colour,
        ));
    }
    if let Some(at) = chart
        .now
        .filter(|at| *at >= chart.start && *at <= chart.end)
    {
        dashed_line(
            point(x_of(at), top),
            point(x_of(at), top + height),
            1.,
            rule,
            window,
        );
    }
    for (value, words) in chart.value_ticks.iter().zip(&value_words) {
        paint_words(
            words,
            label_size,
            FontWeight::NORMAL,
            labels,
            point(left + width + z(5.), y_of(*value as f32)),
            Align::Left,
            window,
            cx,
        );
    }
    // Each word after its mark, under the plot, unless it would run past the
    // plot's end into the value axis or into the word before (a narrow
    // panel), as Swift Charts leaves them out.
    let mut clear = left;
    for (at, words) in &chart.ticks {
        let x = x_of(*at) + z(3.5);
        let end = x + text_width(words, label_size, FontWeight::NORMAL, window);
        if x < clear || end > left + width + z(2.) {
            continue;
        }
        clear = end + z(4.);
        paint_words(
            words,
            label_size,
            FontWeight::NORMAL,
            labels,
            point(x, top + height + z(10.5)),
            Align::Left,
            window,
            cx,
        );
    }
}

/// Whether a chart is in sight: one scrolled out of the panel isn't painted.
/// Its paths and dashes are most of a frame's work in a long panel, and
/// scrolling draws the panel again every frame.
fn shown(bounds: Bounds<Pixels>, window: &Window) -> bool {
    bounds.intersects(&window.content_mask().bounds)
}

#[derive(Clone, Copy)]
enum Align {
    Left,
    Centre,
}

/// One line of words, its middle at `at.y`.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn paint_words(
    text: &str,
    size: f32,
    weight: FontWeight,
    colour: Hsla,
    at: Point<f32>,
    align: Align,
    window: &mut Window,
    cx: &mut App,
) {
    let font = Font {
        weight,
        ..window.text_style().font()
    };
    let run = TextRun {
        len: text.len(),
        font,
        color: colour,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let line = window.text_system().shape_line(
        SharedString::from(text.to_owned()),
        gpui_kit::px(size),
        &[run],
        None,
    );
    let line_height = (size * 1.3).ceil();
    let x = match align {
        Align::Left => at.x,
        Align::Centre => at.x - f32::from(line.width()) / 2.,
    };
    let _ = line.paint(
        point(gpui_kit::px(x), gpui_kit::px(at.y - line_height / 2.)),
        gpui_kit::px(line_height),
        TextAlign::Left,
        None,
        window,
        cx,
    );
}

/// Swift Charts' grid line: half a point, dashed 3 on and 3 off down the time
/// axis. GPUI draws a path that thin at whole points as nothing at all, so
/// it's whole device pixels, on the pixel grid, the colour thinned to suit:
/// on a 1x screen one pixel at half the colour, as AppKit draws it there.
fn hairline(from: Point<f32>, to: Point<f32>, dashed: bool, colour: Hsla, window: &mut Window) {
    let scale = window.scale_factor().max(1.);
    let pixel = 1. / scale;
    let colour = colour.opacity((0.5 * scale).min(1.));
    let snap = |v: f32| (v * scale).floor() / scale;
    let step = style::zoomed(3.);
    let vertical = (from.x - to.x).abs() < 0.01;
    let (start, end) = if vertical {
        (from.y.min(to.y), from.y.max(to.y))
    } else {
        (from.x.min(to.x), from.x.max(to.x))
    };
    let mut at = start;
    while at < end {
        let until = if dashed { (at + step).min(end) } else { end };
        let piece = if vertical {
            Bounds::new(
                point(gpui_kit::px(snap(from.x)), gpui_kit::px(at)),
                size(gpui_kit::px(pixel), gpui_kit::px(until - at)),
            )
        } else {
            Bounds::new(
                point(gpui_kit::px(at), gpui_kit::px(snap(from.y))),
                size(gpui_kit::px(until - at), gpui_kit::px(pixel)),
            )
        };
        window.paint_quad(gpui_kit::fill(piece, colour));
        at = if dashed { at + 2. * step } else { end };
    }
}

fn dashed_line(from: Point<f32>, to: Point<f32>, width: f32, colour: Hsla, window: &mut Window) {
    dashed_path(&[from, to], width, colour, window);
}

/// A dashed line through each point in turn, its dashes running on round
/// each bend.
fn dashed_path(points: &[Point<f32>], width: f32, colour: Hsla, window: &mut Window) {
    let [first, rest @ ..] = points else { return };
    if rest.is_empty() {
        return;
    }
    let dash = gpui_kit::px(style::zoomed(3.));
    let mut builder = PathBuilder::stroke(gpui_kit::px(width)).dash_array(&[dash, dash]);
    builder.move_to(point(gpui_kit::px(first.x), gpui_kit::px(first.y)));
    for to in rest {
        builder.line_to(point(gpui_kit::px(to.x), gpui_kit::px(to.y)));
    }
    if let Ok(path) = builder.build() {
        window.paint_path(path, colour);
    }
}

/// `HoverNote`: the hovered bar's hour or day, its total and each login's
/// part, over the chart's top corner.
fn hover_note(
    chart: &Chart,
    slot: i64,
    accounts: &[Account],
    dark: bool,
    now: i64,
    p: &Palette,
    _cx: &App,
) -> AnyElement {
    let mut bars: Vec<&rules::Bar> = chart.bars_at(slot);
    bars.sort_by_key(|a| std::cmp::Reverse(a.tokens));
    let total = bars
        .iter()
        .fold(0i64, |sum, b| sum.saturating_add(b.tokens));
    v_flex()
        .absolute()
        .top_0()
        .left_0()
        .gap(px(3.))
        .px(px(8.))
        .py(px(6.))
        .rounded(px(6.))
        .bg(p.note)
        .border_1()
        .border_color(p.note_edge)
        .shadow_sm()
        .child(
            div()
                .text_size(px(11.))
                .line_height(px(14.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.fg)
                .whitespace_nowrap()
                .child(format!(
                    "{}  {}",
                    chart.slot_words(slot, now, &Local),
                    rules::tokens(total)
                )),
        )
        .children(bars.into_iter().map(|bar| {
            h_flex()
                .gap(px(5.))
                .text_size(px(11.))
                .line_height(px(14.))
                .text_color(p.secondary)
                .child(dot(login_colour(&bar.account_id, accounts, dark), p))
                .child(
                    div()
                        .whitespace_nowrap()
                        .child(rules::login_label(&bar.account_id, accounts)),
                )
                .child(div().flex_1().min_w(px(8.)))
                .child(
                    div()
                        .font_features(tabular())
                        .whitespace_nowrap()
                        .child(rules::tokens(bar.tokens)),
                )
        }))
        .into_any_element()
}

/// `PoolCard`: the pool's icon, name and what it's spent today, then one
/// card with a row for each login in it (option A of Mike's 20 Nov review:
/// the per-login cards and their charts took a screen for two or three
/// logins). A row opens to its charts and buttons when clicked.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn pool_card(
    card: &Card,
    accounts: &[Account],
    open: &HashSet<String>,
    finding: &HashSet<String>,
    resetting: &HashSet<String>,
    content: f32,
    dark: bool,
    now: i64,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let header = h_flex()
        .gap(px(7.))
        .px(px(2.))
        .child(icon(&card.symbol, 14., p.secondary))
        .child(
            div()
                .text_size(px(13.))
                .line_height(px(16.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.fg)
                .truncate()
                .child(card.title.clone()),
        )
        .child(div().flex_1())
        .children(card.today.as_ref().map(|(words, tip)| {
            today_words(
                SharedString::from(format!("usage-card-today-{}", card.id)),
                words,
                tip,
                p,
            )
        }));
    let mut rows = v_flex().w_full().gap(px(2.)).p(px(4.));
    for (s, section) in card.sections.iter().enumerate() {
        for login in &section.logins {
            let key = row_key(&card.id, login);
            rows = rows.child(login_row(
                &format!("{}-{s}", card.id),
                &key,
                login,
                accounts,
                open.contains(&key),
                finding.contains(&login.id),
                resetting.contains(&login.id),
                content,
                dark,
                now,
                p,
                cx,
            ));
        }
    }
    v_flex()
        .gap(px(8.))
        .child(header)
        .child(card_box(rows, p))
        .into_any_element()
}

/// A login's row in a pool's card, for remembering it's open: a login can
/// be in more than one pool.
/// A login's row, or one of its quotas' rows (`LoginRow.part`).
fn row_key(card: &str, login: &LoginRow) -> String {
    row_key_of(card, &login.id, login.part.as_deref())
}

fn row_key_of(card: &str, login: &str, part: Option<&str>) -> String {
    match part {
        Some(part) => format!("{card}/{login}#{part}"),
        None => format!("{card}/{login}"),
    }
}

fn icon(symbol: &str, size: f32, colour: Hsla) -> Icon {
    icons::try_symbol(symbol)
        .unwrap_or_else(|| icons::symbol("tray"))
        .with_size(px(size))
        .text_color(colour)
}

/// "86M today", with its breakdown in the tip.
fn today_words(id: SharedString, words: &str, tip: &str, p: &Palette) -> AnyElement {
    crate::highlights::tipped_as(
        div()
            .id(id)
            .flex_none()
            .text_size(px(11.))
            .line_height(px(14.))
            .font_features(tabular())
            .text_color(p.secondary)
            .whitespace_nowrap(),
        tip.to_owned(),
        gpui_kit::Role::GenericContainer,
    )
    .child(words.to_owned())
    .into_any_element()
}

/// A verdict's colour: red used up, orange runs out early, green room going
/// spare, else quiet.
fn tone_colour(tone: Tone, p: &Palette) -> (Hsla, bool) {
    match tone {
        Tone::Out => (p.red, true),
        Tone::Short => (p.orange, true),
        Tone::Spare => (p.green, false),
        Tone::Fine => (p.tertiary, false),
    }
}

/// `LoginRow`, as one row of its pool's card: a ring with the week's room,
/// the provider's logo and the login's name, one line saying how it stands,
/// and what it's spent today. Clicked, it opens to the week's chart, a
/// model's own week, the 5-hour window, Find work for it and the token
/// buttons. A sign-in that's ending or gone stays in sight when it's shut,
/// as that's the one thing that needs doing before a job fails overnight.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
#[expect(
    clippy::too_many_lines,
    reason = "baselined at 318 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
)]
fn login_row(
    key: &str,
    open_key: &str,
    login: &LoginRow,
    accounts: &[Account],
    open: bool,
    finding: bool,
    resetting: bool,
    content: f32,
    dark: bool,
    now: i64,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let colour = login_colour(&login.id, accounts, dark);
    let row_id = match &login.part {
        Some(quota) => format!("{}#{quota}", login.id),
        None => login.id.clone(),
    };
    let id = |part: &str| SharedString::from(format!("usage-{key}-{row_id}-{part}"));
    let name = crate::highlights::tipped_as(
        h_flex().id(id("name")).gap(px(6.)).items_center().min_w_0(),
        login.tip.clone(),
        gpui_kit::Role::GenericContainer,
    )
    .child(
        icons::provider_mark(&login.provider)
            .with_size(px(13.))
            .text_color(p.secondary),
    )
    .child(
        div()
            .min_w_0()
            .text_size(px(12.5))
            .line_height(px(15.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(p.fg)
            .truncate()
            .child(login.name.clone()),
    )
    .children(login.note.as_ref().map(|note| {
        div()
            .min_w_0()
            .text_size(px(11.))
            .line_height(px(14.))
            .text_color(p.tertiary)
            .truncate()
            .child(note.clone())
    }));
    let line: Option<AnyElement> = if let Some(spend) = &login.spend {
        Some(
            crate::highlights::tipped_as(
                div()
                    .id(id("spend-line"))
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .font_features(tabular())
                    .text_color(p.secondary)
                    .line_clamp(2),
                spend.tip.clone(),
                gpui_kit::Role::GenericContainer,
            )
            .child(spend.line.clone())
            .into_any_element(),
        )
    } else if let Some(unknown) = &login.unknown {
        Some(
            crate::highlights::tipped_as(
                div()
                    .id(id("why"))
                    .text_size(px(11.))
                    .line_height(px(14.))
                    .text_color(p.tertiary)
                    .line_clamp(2),
                unknown.tip.clone(),
                gpui_kit::Role::GenericContainer,
            )
            .child(unknown.text.clone())
            .into_any_element(),
        )
    } else {
        login.headline.as_ref().map(|v| {
            let (tone, loud) = tone_colour(v.tone, p);
            let words = div()
                .text_size(px(11.))
                .line_height(px(14.))
                .when(loud, |d| d.font_weight(FontWeight::MEDIUM))
                .text_color(tone)
                .line_clamp(2)
                .child(v.text.clone());
            match login.headline_tip.as_deref().filter(|t| !t.is_empty()) {
                Some(tip) => crate::highlights::tipped_as(
                    words.id(id("verdict")),
                    tip.to_owned(),
                    gpui_kit::Role::GenericContainer,
                )
                .into_any_element(),
                None => words.into_any_element(),
            }
        })
    };
    let ring_tip = login
        .spend
        .as_ref()
        .map(|s| s.tip.clone())
        .or_else(|| {
            login
                .meters
                .iter()
                .find(|m| m.kind == "weekly")
                .map(|m| m.tip.clone())
        })
        .or_else(|| login.unknown.as_ref().map(|u| u.tip.clone()))
        .unwrap_or_default();
    let ring = crate::highlights::tipped_as(
        div().id(id("ring")).flex_none().size(px(RING)),
        ring_tip,
        gpui_kit::Role::GenericContainer,
    )
    .child(if let Some(spend) = &login.spend {
        spend_badge(&spend.badge, colour, p)
    } else {
        room_ring(
            login.ring,
            if login.ring.is_some_and(|r| r < 1.) {
                p.red
            } else {
                colour
            },
            p,
        )
        .into_any_element()
    });
    // Its own spend, without the "today" the pool's header already says.
    let today = login
        .today
        .as_ref()
        .map(|(words, tip)| today_words(id("today"), words.trim_end_matches(" today"), tip, p));
    // Confetti pops from its name as it signs back in or a new token lands
    // (confetti.rs), open or not.
    let who = div()
        .relative()
        .min_w_0()
        .child(name)
        .child(crate::confetti::anchor(format!("signed-in:{}", login.id)))
        .child(crate::confetti::anchor(format!("token:{}", login.id)));
    let toggle = open_key.to_owned();
    let hover = p.bar_track;
    let row = h_flex()
        .id(id("row"))
        .role(gpui_kit::Role::Button)
        .aria_expanded(open)
        .aria_label(SharedString::from(login.name.clone()))
        .w_full()
        .gap(px(10.))
        .items_center()
        .px(px(8.))
        .py(px(7.))
        .rounded(px(6.))
        .cursor_pointer()
        .hover(move |s| s.bg(hover))
        .on_click(
            cx.listener(move |this, _: &ClickEvent, _, cx| this.toggle_usage_row(&toggle, cx)),
        )
        .child(ring)
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(1.))
                .child(who)
                .children(line),
        )
        .children(today)
        .child(icon(
            if open {
                "chevron.down"
            } else {
                "chevron.right"
            },
            10.,
            p.tertiary,
        ));
    // Signed out, or its sign-in ending within days: say so, with the same
    // Sign in… as the thread's signed-out line (header.rs), so a scheduled
    // job on it doesn't fail overnight (14 Nov).
    let signed_out = login.status == Some(LoginStatus::SignedOut);
    let ending = login
        .sign_in_ends
        .as_ref()
        .filter(|_| !signed_out)
        .map(|words| {
            div()
                .text_size(px(11.))
                .line_height(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(p.orange)
                .child(words.clone())
        });
    let due = signed_out || login.sign_in_ends.is_some();
    let small = |key: &str, tip: &'static str| {
        crate::highlights::tipped(
            div()
                .id(id(key))
                .flex_none()
                .px(px(7.))
                .py(px(2.))
                .rounded(px(5.))
                .text_size(px(11.))
                .line_height(px(14.))
                .text_color(p.fg)
                .bg(p.divider),
            tip,
        )
    };
    // A token login renews with a new token, not a sign-in.
    let sign_in = (due && login.year_token.is_none()).then(|| {
        let account = login.id.clone();
        small("sign-in", "Opens Terminal on this login's own sign-in")
            .on_click(
                cx.listener(move |this, _: &ClickEvent, _, cx| this.sign_in_login(&account, cx)),
            )
            .child("Sign in…")
    });
    // Year-long token…: a Claude sign-in lasts 28 days, a token from
    // `claude setup-token` a year (Mike, 17 Nov: opt in per login). Offered
    // on every Claude login without one, and on a token login near its end;
    // the offer on one that isn't due waits in the open row.
    let token = (login.can_token && (login.year_token.is_none() || due) && (open || due)).then(|| {
        let account = login.id.clone();
        let label = if login.year_token.is_some() { "New token…" } else { "Year-long token…" };
        small("token", "Opens Terminal on claude setup-token for this login: one sign-in, then it runs on that token for a year instead of signing in every 28 days. claude.ai's own connectors and Remote Control don't work on it")
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.make_year_token(&account, cx)))
            .child(label)
    });
    let quiet = login
        .year_token
        .clone()
        .filter(|_| !due && open)
        .map(|words| {
            div()
                .text_size(px(11.))
                .line_height(px(14.))
                .text_color(p.tertiary)
                .child(words)
        });
    let sign_in = (ending.is_some() || sign_in.is_some() || token.is_some() || quiet.is_some())
        .then(|| {
            h_flex()
                .gap(px(8.))
                .items_center()
                .children(ending)
                .children(quiet)
                .child(div().flex_1())
                .children(sign_in)
                .children(token)
        });
    // A usage reset worth using (reset_hint.rs; Mike, 26 Nov: two sat unused
    // for days while the login read 0% everywhere), open or shut, with Use
    // a reset. It spins and takes no clicks until the runner answers; the
    // row's numbers change with the login the answer brings.
    let reset = login.reset.as_ref().map(|r| {
        let action = r.action;
        let words = div()
            .min_w_0()
            .text_size(px(11.))
            .line_height(px(14.))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if r.expiring { p.orange } else { p.fg })
            .child(r.words.clone());
        let chip = crate::highlights::tipped(
            div()
                .id(id("use-reset"))
                .flex_none()
                .px(px(7.))
                .py(px(2.))
                .rounded(px(5.))
                .text_size(px(11.))
                .line_height(px(14.))
                .text_color(p.fg)
                .bg(p.divider),
            r.tip.clone(),
        );
        let chip = if action.has_pending_state() && resetting {
            chip.opacity(0.7)
                .child(
                    h_flex()
                        .gap(px(5.))
                        .items_center()
                        .child(
                            crate::spinner::Spinner::new()
                                .with_size(px(10.))
                                .color(p.secondary),
                        )
                        .child("Using a reset"),
                )
                .into_any_element()
        } else {
            let account = login.id.clone();
            chip.cursor_pointer()
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.take_reset_offer(action, None, account.clone(), cx)
                }))
                .child(action.label())
                .into_any_element()
        };
        h_flex()
            .gap(px(8.))
            .items_center()
            .child(words)
            .child(div().flex_1())
            .child(chip)
    });
    let has_below = open || sign_in.is_some() || reset.is_some();
    // Under the row, lined up with its name.
    let inset = RING + 18.;
    let mut below = v_flex()
        .gap(px(8.))
        .pl(px(inset))
        .pr(px(8.))
        .children(reset)
        .children(sign_in);
    if open {
        // The week's chart on its own: the ring says what's left and the
        // line above what to do, so it needs no title. A model's own week
        // keeps its meter's title, number and verdict.
        let week = login.meters.iter().find(|m| m.kind == "weekly").map(|m| {
            let chart = m.week_chart(now, &Local);
            let (grid, plot, labels, orange) = (p.grid, p.plot, p.secondary, p.orange);
            crate::highlights::tipped_as(
                div().id(id("week")).w_full(),
                m.tip.clone(),
                gpui_kit::Role::GenericContainer,
            )
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, window, cx| {
                        paint_week(
                            &chart, colour, grid, plot, labels, orange, bounds, window, cx,
                        )
                    },
                )
                .w_full()
                .h(px(58.)),
            )
        });
        let others: Vec<Meter> = login
            .meters
            .iter()
            .filter(|m| m.kind != "weekly" && m.kind != "five_hour")
            .cloned()
            .collect();
        let others = (!others.is_empty()).then(|| {
            meters_layout(
                &id(""),
                &others,
                colour,
                content - style::zoomed(inset + 16.),
                now,
                p,
            )
        });
        let chip = login.five_hour.as_ref().map(|c| {
            let text = match c.tone {
                Tone::Out => p.red,
                Tone::Short => p.orange,
                _ => p.secondary,
            };
            crate::highlights::tipped_as(
                div()
                    .id(id("five-hour"))
                    .flex_none()
                    .px(px(7.))
                    .py(px(1.))
                    .rounded(px(8.))
                    .bg(p.bar_track)
                    .text_size(px(11.))
                    .line_height(px(15.))
                    .font_features(tabular())
                    .text_color(text),
                c.tip.clone(),
                gpui_kit::Role::GenericContainer,
            )
            .child(c.text.clone())
        });
        // Find work for it, on a week that will go partly unused (option C
        // of Mike's 18 Nov review). It spins until the runner answers, then
        // the thread opens, and takes no clicks while it's on its way.
        let find_work = rules::can_find_work(login).then(|| {
            let chip = small("find-work", rules::FIND_WORK_TIP);
            if finding {
                chip.opacity(0.7)
                    .child(
                        h_flex()
                            .gap(px(5.))
                            .items_center()
                            .child(
                                crate::spinner::Spinner::new()
                                    .with_size(px(10.))
                                    .color(p.secondary),
                            )
                            .child(rules::FINDING_WORK),
                    )
                    .into_any_element()
            } else {
                let account = login.id.clone();
                chip.cursor_pointer()
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        this.find_work(account.clone(), cx)
                    }))
                    .child(rules::FIND_WORK)
                    .into_any_element()
            }
        });
        let foot = (chip.is_some() || find_work.is_some()).then(|| {
            h_flex()
                .gap(px(8.))
                .items_center()
                .children(chip)
                .child(div().flex_1())
                .children(find_work)
        });
        let more = (!login.more.is_empty()).then(|| {
            v_flex()
                .gap(px(2.))
                .text_size(px(11.))
                .line_height(px(14.))
                .text_color(p.tertiary)
                .children(login.more.iter().map(|line| div().child(line.clone())))
        });
        let spend_body = login
            .spend
            .as_ref()
            .map(|s| spend_details(&format!("usage-{key}-{}", login.id), s, dark, p));
        below = below
            .children(week)
            .children(spend_body)
            .children(others)
            .children(foot)
            .children(more);
    }
    // A lapsed plan stays listed, so Mike can see it's still there, but
    // faded: it isn't one to act on.
    let ended = login.status == Some(LoginStatus::PlanEnded);
    v_flex()
        .w_full()
        .rounded(px(6.))
        .when(open, |d| d.bg(p.plot))
        .when(ended, |d| d.opacity(0.5))
        .child(row)
        .when(has_below, |d| d.child(below.pb(px(10.))))
        .into_any_element()
}

/// The ring's size, as the mockup has it.
const RING: f32 = 34.;

/// Today's rounded API spend inside a subtle tinted circle, replacing the
/// dashed `?` ring on pay-as-you-go logins (Option A of Mike's 27 Nov review).
fn spend_badge(text: &str, colour: Hsla, p: &Palette) -> AnyElement {
    let size = if text.len() >= 4 { 9.5 } else { 10.5 };
    div()
        .size_full()
        .rounded_full()
        .bg(colour.opacity(0.14))
        .border_1()
        .border_color(colour.opacity(0.45))
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size))
        .font_weight(FontWeight::SEMIBOLD)
        .font_features(tabular())
        .text_color(p.fg)
        .whitespace_nowrap()
        .child(text.to_owned())
        .into_any_element()
}

/// Colour for an upstream provider key in the expanded spend chart and
/// breakdown dots; free/other rows get a quiet muted dot.
fn spend_dot_colour(provider_key: &str, dark: bool, p: &Palette) -> Hsla {
    match rules::spend_provider_colour(provider_key, dark) {
        Some(hex) => rgb(hex).into(),
        None => p.tertiary,
    }
}

/// Expanded body for a pay-as-you-go login's spend: a 7-day daily dollar bar
/// chart and a per-provider/model breakdown below a hairline divider.
fn spend_details(key: &str, spend: &SpendSummary, dark: bool, p: &Palette) -> AnyElement {
    let header = h_flex()
        .items_center()
        .text_size(px(11.))
        .line_height(px(14.))
        .text_color(p.secondary)
        .child("Spend, last 7 days")
        .child(div().flex_1())
        .child(
            div()
                .font_features(tabular())
                .whitespace_nowrap()
                .child(spend.week_total.clone()),
        );
    let drawn = spend.clone();
    let (grid, plot, labels, fg, muted) = (p.grid, p.plot, p.secondary, p.fg, p.tertiary);
    let chart = crate::highlights::tipped_as(
        div()
            .id(SharedString::from(format!("{key}-spend-chart")))
            .w_full(),
        spend.chart_tip.clone(),
        gpui_kit::Role::GenericContainer,
    )
    .child(
        canvas(
            |_, _, _| (),
            move |bounds, _, window, cx| {
                paint_spend_week(
                    &drawn,
                    SpendChartStyle {
                        dark,
                        grid,
                        plot,
                        labels,
                        fg,
                        muted,
                    },
                    bounds,
                    window,
                    cx,
                );
            },
        )
        .w_full()
        .h(px(66.)),
    );
    let breakdown = (!spend.breakdown.is_empty()).then(|| {
        v_flex()
            .gap(px(5.))
            .pt(px(6.))
            .border_t_1()
            .border_color(p.divider)
            .children(spend.breakdown.iter().enumerate().map(|(i, row)| {
                let mut left = h_flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(5.))
                    .items_center()
                    .child(dot(spend_dot_colour(&row.provider_key, dark, p), p))
                    .child(
                        div()
                            .flex_none()
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .text_color(p.fg)
                            .child(row.provider.clone()),
                    );
                if let Some(model) = &row.model {
                    left = left.child(
                        div()
                            .min_w_0()
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .text_color(p.tertiary)
                            .truncate()
                            .child(model.clone()),
                    );
                }
                crate::highlights::tipped_as(
                    h_flex()
                        .id(SharedString::from(format!("{key}-spend-bk-{i}")))
                        .gap(px(8.))
                        .items_center(),
                    row.tip.clone(),
                    gpui_kit::Role::GenericContainer,
                )
                .child(left)
                .child(
                    div()
                        .flex_none()
                        .text_size(px(11.))
                        .line_height(px(14.))
                        .font_features(tabular())
                        .text_color(p.secondary)
                        .whitespace_nowrap()
                        .child(row.summary.clone()),
                )
            }))
    });
    v_flex()
        .gap(px(8.))
        .child(v_flex().gap(px(4.)).child(header).child(chart))
        .children(breakdown)
        .into_any_element()
}

struct SpendChartStyle {
    dark: bool,
    grid: Hsla,
    plot: Hsla,
    labels: Hsla,
    fg: Hsla,
    muted: Hsla,
}

/// Seven daily stacked dollar bars, ending on Today, with a `$` value axis on
/// the right and weekday names underneath.
fn paint_spend_week(
    spend: &SpendSummary,
    s: SpendChartStyle,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    if !shown(bounds, window) || spend.days.is_empty() {
        return;
    }
    let z = style::zoomed;
    let label_size = z(9.5);
    let tick_words: Vec<String> = spend
        .value_ticks
        .iter()
        .map(|v| rules::dollars_axis(*v))
        .collect();
    let widest = tick_words
        .iter()
        .map(|w| text_width(w, label_size, FontWeight::NORMAL, window))
        .fold(0., f32::max);
    let (left, top) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
    let width = (f32::from(bounds.size.width) - widest - z(6.)).max(1.);
    let height = (f32::from(bounds.size.height) - z(16.)).max(1.);
    window.paint_quad(
        gpui_kit::fill(
            Bounds::new(
                point(gpui_kit::px(left), gpui_kit::px(top)),
                size(gpui_kit::px(width), gpui_kit::px(height)),
            ),
            s.plot,
        )
        .corner_radii(Corners::all(gpui_kit::px(z(4.)))),
    );
    let pad_top = z(6.);
    let top_val = spend.value_ticks.last().copied().unwrap_or(0.).max(0.01);
    let y_of =
        |usd: f64| top + height - (height - pad_top) * ((usd / top_val).clamp(0., 1.) as f32);
    for (v, words) in spend.value_ticks.iter().zip(&tick_words) {
        let y = y_of(*v);
        hairline(
            point(left, y),
            point(left + width, y),
            false,
            s.grid,
            window,
        );
        paint_words(
            words,
            label_size,
            FontWeight::NORMAL,
            s.labels,
            point(left + width + z(5.), y),
            Align::Left,
            window,
            cx,
        );
    }
    let n = spend.days.len() as f32;
    let slot_w = width / n;
    let bar_w = (slot_w * 0.56).max(2.);
    let mut clear = left;
    for (i, day) in spend.days.iter().enumerate() {
        let x0 = left + i as f32 * slot_w;
        let cx_pos = x0 + slot_w / 2.;
        let mut below = 0.;
        for (prov, usd) in &day.providers {
            if *usd <= 0. {
                continue;
            }
            let y_low = y_of(below);
            below += *usd;
            let y_high = y_of(below);
            let h = (y_low - y_high).max(z(1.5));
            let colour = match rules::spend_provider_colour(prov, s.dark) {
                Some(hex) => rgb(hex).into(),
                None => s.muted,
            };
            let colour = if day.is_today {
                colour
            } else {
                colour.opacity(0.8)
            };
            window.paint_quad(
                gpui_kit::fill(
                    Bounds::new(
                        point(gpui_kit::px(cx_pos - bar_w / 2.), gpui_kit::px(y_low - h)),
                        size(gpui_kit::px(bar_w), gpui_kit::px(h)),
                    ),
                    colour,
                )
                .corner_radii(Corners::all(gpui_kit::px(z(2.)))),
            );
        }
        let weight = if day.is_today {
            FontWeight::SEMIBOLD
        } else {
            FontWeight::NORMAL
        };
        let half = text_width(&day.label, label_size, weight, window) / 2.;
        if cx_pos - half >= clear && cx_pos + half <= left + width + z(4.) {
            clear = cx_pos + half + z(2.);
            paint_words(
                &day.label,
                label_size,
                weight,
                if day.is_today { s.fg } else { s.labels },
                point(cx_pos, top + height + z(9.)),
                Align::Centre,
                window,
                cx,
            );
        }
    }
}

/// The ring at the right of a login's card: the week's room as an arc in the
/// login's colour (red at nothing left) with the number inside, or a dashed
/// ring with a "?" when there's no reading.
fn room_ring(room: Option<f64>, colour: Hsla, p: &Palette) -> impl IntoElement {
    let (track, words, quiet) = (p.bar_track, p.fg, p.tertiary);
    canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            if !shown(bounds, window) {
                return;
            }
            let z = style::zoomed;
            let stroke = z(3.5);
            let centre = point(
                f32::from(bounds.origin.x) + f32::from(bounds.size.width) / 2.,
                f32::from(bounds.origin.y) + f32::from(bounds.size.height) / 2.,
            );
            let radius =
                (f32::from(bounds.size.width).min(f32::from(bounds.size.height)) - stroke) / 2.;
            let arc = |share: f32, colour: Hsla, dashed: bool, window: &mut Window| {
                let mut builder = PathBuilder::stroke(gpui_kit::px(stroke));
                if dashed {
                    let dash = gpui_kit::px(z(2.5));
                    builder = builder.dash_array(&[dash, dash]);
                }
                // From the top, clockwise, in short straight pieces: smooth at
                // this size, and no arc flags to get backwards.
                let steps = ((64. * share).ceil() as usize).max(1);
                let at = |i: usize| {
                    let angle = -std::f32::consts::FRAC_PI_2
                        + std::f32::consts::TAU * share * i as f32 / steps as f32;
                    point(
                        gpui_kit::px(centre.x + radius * angle.cos()),
                        gpui_kit::px(centre.y + radius * angle.sin()),
                    )
                };
                builder.move_to(at(0));
                for i in 1..=steps {
                    builder.line_to(at(i));
                }
                if let Ok(path) = builder.build() {
                    window.paint_path(path, colour);
                }
            };
            match room {
                Some(room) => {
                    arc(1., track, false, window);
                    let share = (room / 100.).clamp(0., 1.) as f32;
                    if share > 0.005 {
                        arc(share, colour, false, window);
                    } else {
                        // Nothing left: a dot of red at the top, so the ring
                        // still says which way it went.
                        let dot = z(2.);
                        let top = Bounds::new(
                            point(
                                gpui_kit::px(centre.x - dot),
                                gpui_kit::px(centre.y - radius - dot),
                            ),
                            size(gpui_kit::px(dot * 2.), gpui_kit::px(dot * 2.)),
                        );
                        window.paint_quad(
                            gpui_kit::fill(top, colour)
                                .corner_radii(Corners::all(gpui_kit::px(dot))),
                        );
                    }
                    paint_words(
                        &format!("{}%", room.round() as i64),
                        z(10.5),
                        FontWeight::SEMIBOLD,
                        words,
                        centre,
                        Align::Centre,
                        window,
                        cx,
                    );
                }
                None => {
                    arc(1., quiet, true, window);
                    paint_words(
                        "?",
                        z(12.),
                        FontWeight::MEDIUM,
                        quiet,
                        centre,
                        Align::Centre,
                        window,
                        cx,
                    );
                }
            }
        },
    )
    .size_full()
}

/// SwiftUI's ViewThatFits over the meters: a row of them when they fit at
/// their least (170 each, 18 apart), two a row for three in a panel too
/// narrow for that rather than three tall ones stacked, else one over the
/// other. Each takes its share of the row: capped, they stopped two thirds of
/// the way across a wide panel (Mike, 5 Nov).
fn meters_layout(
    key: &str,
    meters: &[Meter],
    colour: Hsla,
    room: f32,
    now: i64,
    p: &Palette,
) -> AnyElement {
    let z = style::zoomed;
    let fits = |n: usize| n as f32 * z(170.) + (n.saturating_sub(1)) as f32 * z(18.) <= room + 0.5;
    let meter = |i: usize| window_meter(&format!("{key}{i}"), &meters[i], colour, now, p);
    if fits(meters.len()) {
        return h_flex()
            .items_start()
            .gap(px(18.))
            .children((0..meters.len()).map(meter))
            .into_any_element();
    }
    if meters.len() > 2 && fits(2) {
        return v_flex()
            .gap(px(10.))
            .children((0..meters.len()).step_by(2).map(|i| {
                let second = if i + 1 < meters.len() {
                    meter(i + 1)
                } else {
                    div().flex_1().min_w(px(170.)).into_any_element()
                };
                h_flex()
                    .items_start()
                    .gap(px(18.))
                    .child(meter(i))
                    .child(second)
            }))
            .into_any_element();
    }
    v_flex()
        .gap(px(10.))
        .children((0..meters.len()).map(meter))
        .into_any_element()
}

/// `WindowMeter`: its name and what's left, a burn-down prediction chart (for
/// weekly and active 5-hour windows) or a bar, and what to do about it.
fn window_meter(key: &str, meter: &Meter, colour: Hsla, now: i64, p: &Palette) -> AnyElement {
    let fill = if meter.remaining < 1. {
        p.red
    } else if meter.short {
        p.orange
    } else {
        p.bar_fill
    };
    let header = h_flex()
        .items_center()
        .child(
            div()
                .text_size(px(11.))
                .line_height(px(15.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(p.secondary)
                .truncate()
                .child(meter.title.clone()),
        )
        .child(div().flex_1().min_w(px(6.)))
        .child(
            div()
                .flex_none()
                .text_size(px(12.))
                .line_height(px(15.))
                .font_weight(FontWeight::MEDIUM)
                .font_features(tabular())
                .text_color(if meter.short { fill } else { p.fg })
                .child(meter.left.clone()),
        );
    // Weekly windows and 5-hour windows with burn history or a forecast draw
    // burn-down prediction curves; untouched 100% 5h windows and other kinds
    // stay as a compact percentage bar.
    let picture: AnyElement = if meter.is_week() {
        let chart = meter.week_chart(now, &Local);
        let (grid, plot, labels, orange) = (p.grid, p.plot, p.secondary, p.orange);
        canvas(
            |_, _, _| (),
            move |bounds, _, window, cx| {
                paint_week(
                    &chart, colour, grid, plot, labels, orange, bounds, window, cx,
                )
            },
        )
        .w_full()
        .h(px(58.))
        .into_any_element()
    } else if meter.show_five_hour_burn_chart(now) {
        let chart = meter.burn_chart(now, &Local);
        let (grid, plot, labels, orange, green, red, rule) = (
            p.grid,
            p.plot,
            p.secondary,
            p.orange,
            p.green,
            p.red,
            p.now_rule,
        );
        let line_colour = if meter.remaining < 1. {
            red
        } else if meter.short || chart.short {
            orange
        } else if meter.kind == "model_five_hour" {
            p.teal
        } else {
            colour
        };
        canvas(
            |_, _, _| (),
            move |bounds, _, window, cx| {
                paint_burn_chart(
                    &chart,
                    line_colour,
                    grid,
                    plot,
                    labels,
                    orange,
                    green,
                    red,
                    rule,
                    bounds,
                    window,
                    cx,
                )
            },
        )
        .w_full()
        .h(px(58.))
        .into_any_element()
    } else {
        let share = (meter.remaining / 100.).clamp(0., 1.) as f32;
        div()
            .relative()
            .w_full()
            .h(px(4.))
            .rounded_full()
            .bg(p.bar_track)
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .h_full()
                    .w(relative(share))
                    .rounded_full()
                    .bg(fill),
            )
            .into_any_element()
    };
    let verdict = meter.verdict.as_ref().map(|v| {
        let (tone, loud) = match v.tone {
            Tone::Out => (p.red, true),
            Tone::Short => (p.orange, true),
            Tone::Spare => (p.green, false),
            Tone::Fine => (p.tertiary, false),
        };
        div()
            .text_size(px(11.))
            .line_height(px(14.))
            .when(loud, |d| d.font_weight(FontWeight::MEDIUM))
            .text_color(tone)
            .line_clamp(2)
            .child(v.text.clone())
    });
    crate::highlights::tipped_as(
        v_flex()
            .id(SharedString::from(format!("usage-meter-{key}")))
            .flex_1()
            .min_w(px(170.))
            .gap(px(4.)),
        meter.tip.clone(),
        gpui_kit::Role::GenericContainer,
    )
    .child(header)
    .child(picture)
    .children(verdict)
    .into_any_element()
}

/// `WeekChart`: what was left over the last seven days, last week's readings
/// too, breaking at each reset, then this pace dashed on from now to the
/// reset, a faint line at each midnight and the days along the bottom.
#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn paint_week(
    chart: &rules::WeekChart,
    colour: Hsla,
    grid: Hsla,
    plot_fill: Hsla,
    labels: Hsla,
    orange: Hsla,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    if !shown(bounds, window) {
        return;
    }
    let z = style::zoomed;
    let (left, top) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
    let width = f32::from(bounds.size.width).max(1.);
    // The plot, then 16 for the days' names.
    let height = (f32::from(bounds.size.height) - z(16.)).max(1.);
    window.paint_quad(gpui_kit::fill(
        Bounds::new(
            point(gpui_kit::px(left), gpui_kit::px(top)),
            size(gpui_kit::px(width), gpui_kit::px(height)),
        ),
        plot_fill,
    ));
    let span = (chart.to - chart.from).max(1) as f32;
    let x_of = |at: i64| left + width * (at - chart.from) as f32 / span;
    // A little room top and bottom, so the dots at full and empty aren't cut
    // in half by the edge.
    let pad = z(3.);
    let y_of =
        |left_percent: f64| top + pad + (height - 2. * pad) * (1. - (left_percent / 100.) as f32);
    for midnight in &chart.midnights {
        hairline(
            point(x_of(*midnight), top),
            point(x_of(*midnight), top + height),
            true,
            grid,
            window,
        );
    }
    for run in &chart.runs {
        let points: Vec<Point<f32>> = run
            .iter()
            .map(|s| point(x_of(s.at), y_of(s.remaining)))
            .collect();
        if points.is_empty() {
            continue;
        }
        let floor = y_of(0.);
        let mut area = PathBuilder::fill();
        area.move_to(point(gpui_kit::px(points[0].x), gpui_kit::px(floor)));
        area.line_to(px_point(points[0]));
        monotone(&mut area, &points);
        area.line_to(point(
            gpui_kit::px(points[points.len() - 1].x),
            gpui_kit::px(floor),
        ));
        area.close();
        if let Ok(path) = area.build() {
            window.paint_path(path, colour.opacity(0.07));
        }
        if points.len() > 1 {
            let mut line = PathBuilder::stroke(gpui_kit::px(z(1.5)));
            line.move_to(px_point(points[0]));
            monotone(&mut line, &points);
            if let Ok(path) = line.build() {
                window.paint_path(path, colour);
            }
        }
    }
    // Straight but for a bend at each end of a quiet weekend.
    let ahead: Vec<Point<f32>> = chart
        .ahead
        .iter()
        .map(|s| point(x_of(s.at), y_of(s.remaining)))
        .collect();
    let dashes = if chart.short {
        orange.opacity(0.8)
    } else {
        colour.opacity(0.6)
    };
    dashed_path(&ahead, z(1.), dashes, window);
    // Swift Charts' symbolSize 18 is the dot's area.
    let radius = z((18f32 / std::f32::consts::PI).sqrt());
    paint_dot(
        point(x_of(chart.now.at), y_of(chart.now.remaining)),
        radius,
        colour,
        window,
    );
    if let Some(out) = chart.runs_out {
        paint_dot(point(x_of(out), y_of(0.)), radius, orange, window);
    }
    // Each day's name under the middle of its day, or left out where it
    // would run off the chart or into the one before, as Swift Charts'
    // greedy collision resolution does (a reset just after noon left Sat's
    // name hanging off the end).
    let mut clear = left;
    for (noon, day) in &chart.noons {
        let half = text_width(day, z(9.5), FontWeight::NORMAL, window) / 2.;
        let x = x_of(*noon);
        if x - half < clear || x + half > left + width {
            continue;
        }
        clear = x + half + z(2.);
        paint_words(
            day,
            z(9.5),
            FontWeight::NORMAL,
            labels,
            point(x, top + height + z(9.)),
            Align::Centre,
            window,
            cx,
        );
    }
}

// ---- Runway Studio components ----

/// Top forecast-first section: active quota burn-down cards (Codex + Antigravity
/// 5h & weekly) in a responsive 1/2/3-column grid, plus grouped color-coded
/// standby model-access cards (Claude & GPT, Gemini 4 Argon, etc.).
fn usage_refresh_button(refreshing: bool, p: &Palette, cx: &mut Context<Threadbear>) -> AnyElement {
    let base = h_flex()
        .id("usage-refresh")
        .role(Role::Button)
        .aria_label("Refresh usage and quotas")
        .items_center()
        .gap(px(4.))
        .px(px(6.))
        .py(px(2.))
        .rounded(px(5.))
        .text_size(px(10.5))
        .line_height(px(14.))
        .text_color(p.secondary)
        .tip("Refresh quota limits and token counts");
    if refreshing {
        base.opacity(0.7)
            .child(
                crate::spinner::Spinner::new()
                    .with_size(px(10.))
                    .color(p.secondary),
            )
            .child("Refreshing")
            .into_any_element()
    } else {
        base.cursor_pointer()
            .hover(|s| s.bg(p.divider))
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.refresh_usage(true, cx)))
            .child(
                icons::symbol("arrow.clockwise")
                    .with_size(px(11.))
                    .text_color(p.secondary),
            )
            .child("Refresh")
            .into_any_element()
    }
}

fn runway_section(
    runways: &Runways,
    expanded: bool,
    refreshing: bool,
    content: f32,
    now: i64,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let z = style::zoomed;
    let arrow = if expanded { "▾" } else { "▸" };
    let toggle = h_flex()
        .id("usage-runways-toggle")
        .role(Role::Button)
        .aria_expanded(expanded)
        .aria_label("Toggle quota burn-down predictions")
        .gap(px(6.))
        .py(px(2.))
        .cursor_pointer()
        .tip("Expand or collapse quota forecasts and remaining model access")
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_usage_runways(cx)))
        .child(
            div()
                .text_size(px(12.))
                .line_height(px(15.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.secondary)
                .child(format!("{arrow} Quota burn-down predictions")),
        );
    let mut section = v_flex().gap(px(8.)).child(
        h_flex()
            .items_center()
            .gap(px(8.))
            .child(toggle)
            .child(div().flex_1())
            .when(expanded && content >= z(520.), |row| {
                row.child(
                    div()
                        .text_size(px(10.5))
                        .line_height(px(14.))
                        .text_color(p.tertiary)
                        .child("Solid recorded · Dotted pace · Vertical reset"),
                )
            })
            .when(!expanded, |row| {
                row.child(
                    div()
                        .text_size(px(10.5))
                        .line_height(px(14.))
                        .text_color(p.tertiary)
                        .child(format!(
                            "{} forecasts · {} groups",
                            runways.cards.len(),
                            runways.standby.len()
                        )),
                )
            })
            .child(usage_refresh_button(refreshing, p, cx)),
    );
    if !expanded {
        return section.into_any_element();
    }
    let cols = if content >= z(700.) && runways.cards.len() >= 3 {
        3
    } else if content >= z(460.) && runways.cards.len() >= 2 {
        2
    } else {
        1
    };
    if !runways.cards.is_empty() {
        let mut grid = v_flex().gap(px(10.));
        for chunk in runways.cards.chunks(cols) {
            let mut row = h_flex().items_stretch().gap(px(10.));
            for card in chunk {
                row = row.child(runway_card(card, now, p));
            }
            for _ in chunk.len()..cols {
                row = row.child(div().flex_1().min_w_0());
            }
            grid = grid.child(row);
        }
        section = section.child(grid);
    }

    if !runways.standby.is_empty() {
        let standby_cols = if content >= z(460.) && runways.standby.len() >= 2 {
            2
        } else {
            1
        };
        let mut sgrid = v_flex().gap(px(8.));
        for chunk in runways.standby.chunks(standby_cols) {
            let mut row = h_flex().items_stretch().gap(px(8.));
            for group in chunk {
                row = row.child(standby_card(group, p));
            }
            for _ in chunk.len()..standby_cols {
                row = row.child(div().flex_1().min_w_0());
            }
            sgrid = sgrid.child(row);
        }
        section = section.child(sgrid);
    }

    section.into_any_element()
}

/// Compact color-coded card showing available headroom for standby model groups
/// (e.g. "Claude and GPT models" with 5h 100% + Week 100% in one tidy strip).
fn standby_card(group: &StandbyGroup, p: &Palette) -> AnyElement {
    let accent = accent_colour(group.accent, p);
    let mut badges: Vec<(&'static str, f64)> = Vec::new();
    if let Some(five) = group.five_hour {
        badges.push(("5h", five));
    }
    if let Some(wk) = group.weekly {
        badges.push(("Week", wk));
    }
    let min_left = badges.iter().map(|(_, v)| *v).fold(100.0f64, f64::min);
    let share = (min_left / 100.).clamp(0., 1.) as f32;
    crate::highlights::tipped_as(
        v_flex()
            .id(SharedString::from(format!("usage-standby-{}", group.id)))
            .relative()
            .flex_1()
            .min_w_0()
            .rounded(px(8.))
            .bg(p.card)
            .px(px(10.))
            .py(px(8.))
            .gap(px(6.))
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(px(8.))
                    .border_1()
                    .border_color(accent.opacity(0.22)),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap(px(6.))
                    .child(dot(accent, p))
                    .child(
                        div()
                            .min_w_0()
                            .text_size(px(11.5))
                            .line_height(px(14.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(p.fg)
                            .truncate()
                            .child(group.title.clone()),
                    )
                    .child(div().flex_1())
                    .children(badges.into_iter().map(|(span, pct)| {
                        h_flex()
                            .flex_none()
                            .gap(px(3.))
                            .px(px(5.))
                            .py(px(1.5))
                            .rounded(px(4.))
                            .bg(accent.opacity(0.14))
                            .child(
                                div()
                                    .text_size(px(10.))
                                    .line_height(px(12.))
                                    .text_color(accent)
                                    .child(span),
                            )
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .line_height(px(12.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .font_features(tabular())
                                    .text_color(p.fg)
                                    .child(format!("{}%", pct.round() as i64)),
                            )
                    })),
            )
            .child(
                div()
                    .relative()
                    .w_full()
                    .h(px(3.5))
                    .rounded_full()
                    .bg(p.bar_track)
                    .child(
                        div()
                            .absolute()
                            .top_0()
                            .left_0()
                            .h_full()
                            .w(relative(share))
                            .rounded_full()
                            .bg(accent.opacity(0.85)),
                    ),
            ),
        group.tip.clone(),
        gpui_kit::Role::GenericContainer,
    )
    .into_any_element()
}

/// One Runway Studio quota forecast card with a distinct provider/window accent
/// colour and live burn-down prediction curve.
fn runway_card(card: &RunwayCard, now: i64, p: &Palette) -> AnyElement {
    let meter = &card.meter;
    let line_colour = accent_colour(card.accent, p);
    let pct_text = format!("{}%", meter.remaining.round() as i64);
    let header = h_flex()
        .items_start()
        .gap(px(6.))
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(2.))
                .child(
                    h_flex()
                        .items_center()
                        .gap(px(5.))
                        .child(dot(line_colour, p))
                        .child(
                            div()
                                .min_w_0()
                                .text_size(px(10.5))
                                .line_height(px(13.))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(p.secondary)
                                .truncate()
                                .child(card.provider_title.clone()),
                        )
                        .children(card.window_badge.map(|badge| {
                            div()
                                .flex_none()
                                .px(px(5.))
                                .py(px(1.))
                                .rounded(px(4.))
                                .bg(line_colour.opacity(0.16))
                                .text_size(px(9.5))
                                .line_height(px(12.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(line_colour)
                                .child(badge)
                        })),
                )
                .child(
                    div()
                        .text_size(px(12.5))
                        .line_height(px(15.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.fg)
                        .truncate()
                        .child(meter.title.clone()),
                ),
        )
        .child(
            v_flex()
                .flex_none()
                .items_end()
                .child(
                    div()
                        .text_size(px(17.))
                        .line_height(px(20.))
                        .font_weight(FontWeight::BOLD)
                        .font_features(tabular())
                        .text_color(line_colour)
                        .child(pct_text),
                )
                .children(card.rate_text.as_ref().map(|r| {
                    div()
                        .text_size(px(10.5))
                        .line_height(px(13.))
                        .font_features(tabular())
                        .text_color(p.secondary)
                        .whitespace_nowrap()
                        .child(r.clone())
                })),
        );

    let picture: AnyElement = if meter.has_burn_chart(now) {
        let chart = meter.burn_chart(now, &Local);
        let (grid, plot, labels, orange, green, red, rule) = (
            p.grid,
            p.plot,
            p.secondary,
            p.orange,
            p.green,
            p.red,
            p.now_rule,
        );
        canvas(
            |_, _, _| (),
            move |bounds, _, window, cx| {
                paint_burn_chart(
                    &chart,
                    line_colour,
                    grid,
                    plot,
                    labels,
                    orange,
                    green,
                    red,
                    rule,
                    bounds,
                    window,
                    cx,
                )
            },
        )
        .w_full()
        .h(px(64.))
        .into_any_element()
    } else {
        let share = (meter.remaining / 100.).clamp(0., 1.) as f32;
        div()
            .relative()
            .w_full()
            .h(px(5.))
            .rounded_full()
            .bg(p.bar_track)
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .h_full()
                    .w(relative(share))
                    .rounded_full()
                    .bg(line_colour),
            )
            .into_any_element()
    };

    let verdict = meter.verdict.as_ref().map(|v| {
        let (tone, loud) = match v.tone {
            Tone::Out => (p.red, true),
            Tone::Short => (p.orange, true),
            Tone::Spare => (line_colour, false),
            Tone::Fine => (p.secondary, false),
        };
        div()
            .text_size(px(11.))
            .line_height(px(14.))
            .when(loud, |d| d.font_weight(FontWeight::MEDIUM))
            .text_color(tone)
            .line_clamp(2)
            .child(v.text.clone())
    });

    let as_of = card.as_of.as_ref().map(|text| {
        div()
            .text_size(px(10.))
            .line_height(px(13.))
            .text_color(p.tertiary)
            .child(text.clone())
    });
    let tip = match &card.as_of {
        Some(text) => format!("{} · {text}", meter.tip),
        None => meter.tip.clone(),
    };
    let bg = if card.urgent {
        p.warn_card
    } else {
        line_colour.opacity(0.045)
    };
    let edge = if card.urgent {
        p.warn_edge
    } else {
        line_colour.opacity(0.22)
    };
    crate::highlights::tipped_as(
        v_flex()
            .id(SharedString::from(format!("usage-runway-{}", card.id)))
            .relative()
            .flex_1()
            .min_w_0()
            .rounded(px(9.))
            .bg(bg)
            .p(px(11.))
            .gap(px(6.))
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(px(9.))
                    .border_1()
                    .border_color(edge),
            )
            .child(header)
            .child(picture)
            .children(verdict)
            .children(as_of),
        tip,
        gpui_kit::Role::GenericContainer,
    )
    .into_any_element()
}

/// Paints a 5-hour or weekly burn-down prediction chart: soft fill under the
/// recorded monotone curve, vertical dashed Reset line, dotted forecast slope
/// to run-out (0%) or reset (% left at reset), and clean axis labels.
#[expect(
    clippy::too_many_arguments,
    reason = "the quota chart takes its data, colors and paint context from its card"
)]
fn paint_burn_chart(
    chart: &BurnChart,
    colour: Hsla,
    grid: Hsla,
    plot_fill: Hsla,
    labels: Hsla,
    orange: Hsla,
    green: Hsla,
    red: Hsla,
    rule: Hsla,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    if !shown(bounds, window) {
        return;
    }
    let z = style::zoomed;
    let (left, top) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
    let width = f32::from(bounds.size.width).max(1.);
    let height = (f32::from(bounds.size.height) - z(15.)).max(1.);
    window.paint_quad(gpui_kit::fill(
        Bounds::new(
            point(gpui_kit::px(left), gpui_kit::px(top)),
            size(gpui_kit::px(width), gpui_kit::px(height)),
        ),
        plot_fill,
    ));
    let span = (chart.to - chart.from).max(1) as f32;
    let x_of = |at: i64| left + width * ((at - chart.from) as f32 / span).clamp(0., 1.);
    let pad = z(3.5);
    let y_of = |left_percent: f64| {
        top + pad + (height - 2. * pad) * (1. - (left_percent.clamp(0., 100.) / 100.) as f32)
    };

    // Subtle horizontal guides (100%, 50%, 0%) and time grid lines.
    for pct in [100., 50., 0.] {
        let y = y_of(pct);
        hairline(point(left, y), point(left + width, y), false, grid, window);
    }
    for at in &chart.grid_lines {
        let x = x_of(*at);
        if x > left + z(2.) && x < left + width - z(2.) {
            hairline(point(x, top), point(x, top + height), true, grid, window);
        }
    }

    // Vertical Reset marker at the end of the window.
    if let Some(reset) = chart.reset_at {
        let rx = x_of(reset);
        dashed_line(
            point(rx, top + z(1.)),
            point(rx, top + height),
            z(1.),
            rule,
            window,
        );
    }

    // Recorded burn-down curve + soft area fill.
    for run in &chart.runs {
        let points: Vec<Point<f32>> = run
            .iter()
            .map(|s| point(x_of(s.at), y_of(s.remaining)))
            .collect();
        if points.is_empty() {
            continue;
        }
        let floor = y_of(0.);
        let mut area = PathBuilder::fill();
        area.move_to(point(gpui_kit::px(points[0].x), gpui_kit::px(floor)));
        area.line_to(px_point(points[0]));
        monotone(&mut area, &points);
        area.line_to(point(
            gpui_kit::px(points[points.len() - 1].x),
            gpui_kit::px(floor),
        ));
        area.close();
        if let Ok(path) = area.build() {
            window.paint_path(path, colour.opacity(0.12));
        }
        if points.len() > 1 {
            let mut line = PathBuilder::stroke(gpui_kit::px(z(1.75)));
            line.move_to(px_point(points[0]));
            monotone(&mut line, &points);
            if let Ok(path) = line.build() {
                window.paint_path(path, colour);
            }
        }
    }

    // Dotted forecast trajectory from now to run-out or reset.
    let proj_colour = if chart.short {
        orange.opacity(0.9)
    } else {
        colour.opacity(0.75)
    };
    let ahead: Vec<_> = chart
        .ahead
        .iter()
        .map(|s| point(x_of(s.at), y_of(s.remaining)))
        .collect();
    dashed_path(&ahead, z(1.3), proj_colour, window);

    let radius = z(2.7);
    paint_dot(
        point(x_of(chart.now.at), y_of(chart.now.remaining)),
        radius,
        colour,
        window,
    );
    if let Some(out) = chart.runs_out {
        paint_dot(point(x_of(out), y_of(0.)), radius, red, window);
    } else if let (Some(reset), Some(left_pct)) = (chart.reset_at, chart.left_at_reset) {
        paint_dot(point(x_of(reset), y_of(left_pct)), z(2.3), green, window);
    }

    // Bottom axis labels (clock times for 5h, weekdays for weekly).
    let mut clear = left;
    for (at, text) in &chart.labels {
        let half = text_width(text, z(9.5), FontWeight::NORMAL, window) / 2.;
        let x = x_of(*at).clamp(left + half, (left + width - half).max(left + half));
        if x - half < clear {
            continue;
        }
        clear = x + half + z(6.);
        paint_words(
            text,
            z(9.5),
            FontWeight::NORMAL,
            labels,
            point(x, top + height + z(8.5)),
            Align::Centre,
            window,
            cx,
        );
    }
}

/// Compact API-equivalent value summary with tracked lifetime details on demand.
fn chart_usd(amount: f64) -> String {
    if amount == 0. {
        "$0".to_owned()
    } else if amount < 0.01 {
        format!("${amount:.4}")
    } else if amount < 1. {
        format!("${amount:.3}")
    } else if amount < 100. {
        format!("${amount:.2}")
    } else {
        format!("${amount:.0}")
    }
}

fn cost_metric(
    title: &str,
    amount: Option<f64>,
    caption: String,
    colour: Hsla,
    p: &Palette,
) -> Div {
    card_box(
        v_flex()
            .flex_1()
            .min_w(px(94.))
            .gap(px(3.))
            .px(px(10.))
            .py(px(9.)),
        p,
    )
    .child(
        div()
            .text_size(px(10.5))
            .line_height(px(13.))
            .text_color(p.secondary)
            .child(title.to_owned()),
    )
    .child(
        div()
            .text_size(px(19.))
            .line_height(px(23.))
            .font_weight(FontWeight::SEMIBOLD)
            .font_features(tabular())
            .text_color(colour)
            .child(amount.map(chart_usd).unwrap_or_else(|| "—".to_owned())),
    )
    .child(
        div()
            .id(SharedString::from(format!("usage-cost-metric-{title}")))
            .text_size(px(10.))
            .line_height(px(13.))
            .text_color(p.tertiary)
            .truncate()
            .tip(caption.clone())
            .child(caption),
    )
}

/// Compact graphical API-equivalent spending: hourly/daily USD bars, plus the
/// models contributing the most cost in the selected range or all tracked time.
#[expect(
    clippy::too_many_arguments,
    reason = "the cost section combines chart data, panel state and rendering context"
)]
#[expect(
    clippy::too_many_lines,
    reason = "the existing cost section renders the drawer and chart together"
)]
fn cost_strip(
    cost: &CostSummary,
    chart: &CostChart,
    open: bool,
    all_tracked: bool,
    hovered: Option<i64>,
    plot: Rc<Cell<Option<Bounds<Pixels>>>>,
    range: Range,
    content_width: f32,
    dark: bool,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let has_lifetime = cost.tracked_since.is_some() || cost.tracked_tokens > 0;
    let since = cost
        .tracked_since
        .and_then(|ms| Local.timestamp_millis_opt(ms).single())
        .map(|time| time.format("%-d %b %Y").to_string())
        .unwrap_or_else(|| "tracking began".to_owned());
    let toggle = div()
        .id("usage-cost-toggle")
        .role(Role::Button)
        .aria_expanded(open)
        .aria_label("Toggle estimated API cost graphs")
        .cursor_pointer()
        .text_size(px(11.))
        .text_color(p.secondary)
        .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_usage_cost_drawer(cx)))
        .child(if open {
            "▾ Hide graphs"
        } else {
            "▸ Show graphs"
        });
    let mut section = v_flex()
        .gap(px(8.))
        .child(
            h_flex()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(12.))
                        .line_height(px(16.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.fg)
                        .child("Estimated API cost"),
                )
                .child(div().flex_1())
                .child(toggle),
        )
        .child(
            h_flex()
                .flex_wrap()
                .gap(px(7.))
                .child(cost_metric(
                    "Selected period",
                    Some(cost.range_usd),
                    match range {
                        Range::Today => "Today".to_owned(),
                        _ => format!("Last {}", range.title()),
                    },
                    p.teal,
                    p,
                ))
                .child(cost_metric(
                    "Today",
                    Some(cost.today_usd),
                    "So far today".to_owned(),
                    p.fg,
                    p,
                ))
                .child(cost_metric(
                    "All tracked",
                    has_lifetime.then_some(cost.tracked_usd),
                    if has_lifetime {
                        format!("Since {since}")
                    } else {
                        "History unavailable".to_owned()
                    },
                    p.green,
                    p,
                )),
        );
    if !open {
        return section.into_any_element();
    }

    let segments = usage_range_picker(
        "usage-cost-range",
        "usage-cost-range-menu",
        "usage-cost-range-button",
        range,
        cx,
    );

    let drawn = chart.clone();
    let paint_plot = plot.clone();
    let focus = hovered.filter(|at| chart.slots.iter().any(|s| s.start == *at));
    let (grid, labels, colour) = (p.grid, p.secondary, p.teal);
    let picture = canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            paint_cost_chart(
                &drawn,
                focus,
                grid,
                labels,
                colour,
                &paint_plot,
                bounds,
                window,
                cx,
            );
        },
    )
    .size_full();
    let area = div()
        .id("usage-cost-chart")
        .relative()
        .w_full()
        .h(px(116.))
        .child(picture)
        .on_mouse_move(cx.listener({
            let chart = chart.clone();
            move |this, e: &MouseMoveEvent, _, cx| {
                let hovered = plot
                    .get()
                    .filter(|b| b.contains(&e.position))
                    .and_then(|b| {
                        let along =
                            f32::from(e.position.x - b.origin.x) / f32::from(b.size.width).max(1.);
                        chart.slot_at(
                            chart.start
                                + ((chart.end - chart.start) as f64 * f64::from(along)) as i64,
                        )
                    });
                if this.usage.cost_hovered != hovered {
                    this.usage.cost_hovered = hovered;
                    cx.notify();
                }
            }
        }))
        .on_hover(cx.listener(|this, over: &bool, _, cx| {
            if !*over && this.usage.cost_hovered.take().is_some() {
                cx.notify();
            }
        }));
    let mut chart_card = card_box(v_flex().gap(px(6.)).p(px(10.)), p)
        .child(
            h_flex()
                .items_center()
                .flex_wrap()
                .gap_x(px(8.))
                .gap_y(px(5.))
                .child(
                    div()
                        .text_size(px(11.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(p.fg)
                        .child(match range {
                            Range::Today => "Cost per hour",
                            Range::Quarter => "Cost per week",
                            _ => "Cost per day",
                        }),
                )
                .child(div().flex_1())
                .child(segments),
        )
        .child(area);
    if let Some(slot) = focus {
        let label = match range {
            Range::Today => Local
                .timestamp_millis_opt(slot)
                .single()
                .map(|dt| dt.format("%-I %p").to_string())
                .unwrap_or_default(),
            _ => Local
                .timestamp_millis_opt(slot)
                .single()
                .map(|dt| dt.format("%a %-d %b").to_string())
                .unwrap_or_default(),
        };
        chart_card = chart_card.child(
            h_flex()
                .gap(px(6.))
                .child(
                    div()
                        .text_size(px(11.))
                        .text_color(p.secondary)
                        .child(label),
                )
                .child(div().flex_1())
                .child(
                    div()
                        .text_size(px(11.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .font_features(tabular())
                        .text_color(p.fg)
                        .child(chart_usd(chart.cost_at(slot))),
                ),
        );
    } else if chart.peak() == 0. {
        chart_card = chart_card.child(
            div()
                .text_size(px(10.5))
                .text_color(p.tertiary)
                .child("No recorded cost in this period"),
        );
    }
    section = section.child(chart_card);

    let rows = if all_tracked {
        &cost.tracked_by_model
    } else {
        &cost.by_model
    };
    let max_cost = rows
        .first()
        .map_or(1., |(_, value)| *value)
        .max(f64::EPSILON);
    let grand = if all_tracked {
        cost.tracked_usd
    } else {
        cost.range_usd
    };
    let switch = h_flex()
        .gap(px(3.))
        .p(px(2.))
        .rounded(px(5.))
        .bg(p.track)
        .children(
            [(false, "Period"), (true, "All tracked")].map(|(all, title)| {
                div()
                    .id(SharedString::from(format!("usage-cost-scope-{}", all)))
                    .role(Role::RadioButton)
                    .aria_toggled(if all == all_tracked {
                        Toggled::True
                    } else {
                        Toggled::False
                    })
                    .aria_label(title)
                    .px(px(7.))
                    .py(px(3.))
                    .rounded(px(4.))
                    .when(all == all_tracked, |s| s.bg(p.selected_segment))
                    .text_size(px(10.5))
                    .text_color(p.fg)
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        this.set_usage_cost_scope(all, cx)
                    }))
                    .child(title)
            }),
        );
    let mut model_card = card_box(v_flex().gap(px(8.)).p(px(10.)), p).child(
        h_flex()
            .flex_wrap()
            .items_center()
            .gap_x(px(8.))
            .gap_y(px(5.))
            .child(
                div()
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(p.fg)
                    .child("Cost by model"),
            )
            .child(div().flex_1())
            .child(switch),
    );
    if rows.is_empty() {
        model_card = model_card.child(div().text_size(px(11.)).text_color(p.tertiary).child(
            if all_tracked && !has_lifetime {
                "All-time model history unavailable"
            } else {
                "No model costs recorded"
            },
        ));
    }
    for (i, (name, amount)) in rows.iter().take(4).enumerate() {
        let model = name
            .rsplit_once(" · ")
            .map_or(name.as_str(), |(_, model)| model);
        let share = if grand > 0. {
            amount / grand * 100.
        } else {
            0.
        };
        let colour = model_colour(i, dark);
        model_card = model_card.child(
            v_flex()
                .gap(px(4.))
                .child(
                    h_flex()
                        .items_center()
                        .gap(px(6.))
                        .child(dot(colour, p))
                        .child(
                            div()
                                .id(SharedString::from(format!("usage-cost-model-{i}")))
                                .min_w_0()
                                .flex_1()
                                .text_size(px(11.))
                                .text_color(p.fg)
                                .truncate()
                                .tip(name.clone())
                                .child(model.to_owned()),
                        )
                        .child(
                            div()
                                .flex_none()
                                .text_size(px(10.))
                                .text_color(p.tertiary)
                                .font_features(tabular())
                                .child(format!("{share:.0}%")),
                        )
                        .child(
                            div()
                                .flex_none()
                                .text_size(px(11.))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(p.fg)
                                .font_features(tabular())
                                .child(chart_usd(*amount)),
                        ),
                )
                .child(
                    div()
                        .w_full()
                        .h(px(5.))
                        .rounded_full()
                        .bg(p.bar_track)
                        .overflow_hidden()
                        .child(
                            div()
                                .h_full()
                                .w(relative((*amount / max_cost).clamp(0., 1.) as f32))
                                .rounded_full()
                                .bg(colour),
                        ),
                ),
        );
    }
    if rows.len() > 4 {
        let other: f64 = rows.iter().skip(4).map(|(_, usd)| *usd).sum();
        model_card = model_card.child(
            h_flex()
                .gap(px(6.))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .text_size(px(10.5))
                        .text_color(p.secondary)
                        .child(format!("{} other models", rows.len() - 4)),
                )
                .child(
                    div()
                        .flex_none()
                        .text_size(px(10.5))
                        .font_features(tabular())
                        .text_color(p.secondary)
                        .child(chart_usd(other)),
                ),
        );
    }
    section = section.child(model_card);
    let note = if cost.has_zero_cache_bridge {
        "Estimated API-equivalent USD at reference rates, not subscription charges. Web bridge cache reads may be missing."
    } else {
        "Estimated API-equivalent USD at reference rates, not subscription charges."
    };
    section
        .child(
            div()
                .text_size(px(10.))
                .line_height(px(13.))
                .text_color(p.tertiary)
                .child(if content_width < style::zoomed(350.) || !has_lifetime {
                    note.to_owned()
                } else {
                    format!(
                        "{note} · Daily avg {} · Tracked {} tokens since {since}",
                        chart_usd(cost.daily_avg_usd),
                        rules::tokens(cost.tracked_tokens)
                    )
                }),
        )
        .into_any_element()
}

#[expect(
    clippy::too_many_arguments,
    reason = "the painter takes the chart, focus, palette and canvas geometry"
)]
fn paint_cost_chart(
    chart: &CostChart,
    focus: Option<i64>,
    grid: Hsla,
    labels: Hsla,
    colour: Hsla,
    plot_out: &Cell<Option<Bounds<Pixels>>>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let z = style::zoomed;
    let highest = chart.peak().max(0.0001);
    let value_labels = [chart_usd(0.), chart_usd(highest / 2.), chart_usd(highest)];
    let widest = value_labels
        .iter()
        .map(|word| text_width(word, z(10.), FontWeight::NORMAL, window))
        .fold(0., f32::max);
    let (left, top) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
    let width = (f32::from(bounds.size.width) - widest - z(6.)).max(1.);
    let height = (f32::from(bounds.size.height) - z(18.)).max(1.);
    let plot = Bounds::new(
        point(gpui_kit::px(left), gpui_kit::px(top)),
        size(gpui_kit::px(width), gpui_kit::px(height)),
    );
    plot_out.set(Some(plot));
    if !shown(bounds, window) {
        return;
    }
    let span = (chart.end - chart.start).max(1) as f32;
    let x_of = |at: i64| left + width * (at - chart.start) as f32 / span;
    let y_of = |amount: f64| top + height * (1. - (amount / highest).clamp(0., 1.) as f32);
    for level in [0., highest / 2., highest] {
        hairline(
            point(left, y_of(level)),
            point(left + width, y_of(level)),
            false,
            grid,
            window,
        );
    }
    for slot in &chart.slots {
        if slot.usd <= 0. {
            continue;
        }
        let (x0, x1) = (x_of(slot.start), x_of(slot.start + slot.length));
        let pad = (x1 - x0) * 0.16;
        let y = y_of(slot.usd);
        window.paint_quad(gpui_kit::fill(
            Bounds::new(
                point(gpui_kit::px(x0 + pad), gpui_kit::px(y)),
                size(
                    gpui_kit::px((x1 - x0 - pad * 2.).max(0.5)),
                    gpui_kit::px((top + height - y).max(0.)),
                ),
            ),
            if focus.is_none_or(|at| at == slot.start) {
                colour
            } else {
                colour.opacity(0.35)
            },
        ));
    }
    for (level, words) in [0., highest / 2., highest].iter().zip(value_labels.iter()) {
        paint_words(
            words,
            z(10.),
            FontWeight::NORMAL,
            labels,
            point(left + width + z(5.), y_of(*level)),
            Align::Left,
            window,
            cx,
        );
    }
    let mut clear = left;
    for (at, words) in &chart.ticks {
        let x = x_of(*at) + z(2.);
        let end = x + text_width(words, z(10.), FontWeight::NORMAL, window);
        if x < clear || end > left + width + z(2.) {
            continue;
        }
        clear = end + z(4.);
        paint_words(
            words,
            z(10.),
            FontWeight::NORMAL,
            labels,
            point(x, top + height + z(10.)),
            Align::Left,
            window,
            cx,
        );
    }
}

/// Token Explorer card: stacked daily/hourly bar chart coloured by model
/// (clickable to isolate any day) plus per-model Fresh Input / Cache / Output
/// anatomy bars right below.
#[expect(
    clippy::too_many_arguments,
    reason = "the token chart and breakdown share the panel selection and rendering context"
)]
#[expect(
    clippy::too_many_lines,
    reason = "the existing token explorer renders the range, chart and model breakdown together"
)]
fn model_explorer_card(
    chart: &ModelChart,
    breakdowns: &[ModelBreakdown],
    hovered: Option<i64>,
    selected: Option<i64>,
    show_model_details: bool,
    plot: Rc<Cell<Option<Bounds<Pixels>>>>,
    range: Range,
    now: i64,
    dark: bool,
    p: &Palette,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let hovered = hovered.filter(|h| chart.slots.iter().any(|(s, _)| s == h));
    let segments = usage_range_picker(
        "usage-range",
        "usage-range-menu",
        "usage-range-button",
        range,
        cx,
    );

    let header = h_flex()
        .items_center()
        .gap(px(8.))
        .child(
            div()
                .text_size(px(12.5))
                .line_height(px(15.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.fg)
                .child(chart.title),
        )
        .child(div().flex_1())
        .child(segments);

    let drawn = chart.clone();
    let (grid, rule, labels) = (p.grid, p.now_rule, p.secondary);
    let paint_plot = plot.clone();
    let active_slot = hovered.or(selected);
    let picture = canvas(
        |_, _, _| (),
        move |bounds, _, window, cx| {
            paint_model_tokens(
                &drawn,
                active_slot,
                selected,
                dark,
                grid,
                rule,
                labels,
                &paint_plot,
                bounds,
                window,
                cx,
            )
        },
    )
    .size_full();
    let click_plot = plot.clone();
    let mut area = div()
        .id("usage-chart")
        .role(Role::Button)
        .aria_label("Token usage chart. Click a bar to filter models.")
        .relative()
        .w_full()
        .h(px(138.))
        .cursor_pointer()
        .child(picture)
        .on_mouse_move(cx.listener({
            let chart = chart.clone();
            move |this, e: &MouseMoveEvent, _, cx| {
                let slot = plot
                    .get()
                    .filter(|b| b.contains(&e.position))
                    .and_then(|b| {
                        let along =
                            f32::from(e.position.x - b.origin.x) / f32::from(b.size.width).max(1.);
                        chart.slot_at(
                            chart.start
                                + ((chart.end - chart.start) as f64 * f64::from(along)) as i64,
                        )
                    });
                if this.usage.hovered != slot {
                    this.usage.hovered = slot;
                    cx.notify();
                }
            }
        }))
        .on_click(cx.listener({
            let chart = chart.clone();
            move |this, e: &ClickEvent, _, cx| {
                let slot = click_plot
                    .get()
                    .filter(|b| b.contains(&e.position()))
                    .and_then(|b| {
                        let along = f32::from(e.position().x - b.origin.x)
                            / f32::from(b.size.width).max(1.);
                        chart.slot_at(
                            chart.start
                                + ((chart.end - chart.start) as f64 * f64::from(along)) as i64,
                        )
                    });
                if slot.is_some() {
                    this.toggle_usage_slot(slot, cx);
                }
            }
        }))
        .on_hover(cx.listener(|this, over: &bool, _, cx| {
            if !*over && this.usage.hovered.take().is_some() {
                cx.notify();
            }
        }));
    if let Some(empty) = chart.empty {
        area = area.child(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(11.))
                .text_color(p.tertiary)
                .child(empty),
        );
    }
    // Keeping hover details below the plot leaves every bar visible. The
    // selected period's full model list is available below on click.
    let hover_note = hovered.map(|slot| model_hover_note(chart, slot, dark, now, p));

    // Per-Model Token Anatomy (Fresh input / Cache read / Output).
    let scope_title = match selected {
        Some(slot) => format!("Models on {}", chart.slot_words(slot, now, &Local)),
        None => format!("Tokens by model ({})", range.title()),
    };
    let clear_btn = selected.map(|_| {
        div()
            .id("usage-clear-slot")
            .role(Role::Button)
            .aria_label("Show all days")
            .px(px(7.))
            .py(px(2.))
            .rounded(px(5.))
            .bg(p.track)
            .text_size(px(10.5))
            .text_color(p.fg)
            .cursor_pointer()
            .tip("Clear day filter and show all days in range")
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_usage_slot(None, cx)))
            .child("Show all")
    });
    let mut anatomy = v_flex()
        .pt(px(10.))
        .gap(px(7.))
        .child(div().w_full().h(gpui_kit::px(1.)).bg(p.divider))
        .child(
            h_flex()
                .items_center()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(12.))
                        .line_height(px(15.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.fg)
                        .child(scope_title),
                )
                .child(div().flex_1())
                .children(clear_btn),
        );

    if breakdowns.is_empty() {
        anatomy = anatomy.child(
            div()
                .text_size(px(11.))
                .text_color(p.tertiary)
                .child("No token usage recorded for this selection."),
        );
    } else if !show_model_details {
        for b in breakdowns.iter().take(3) {
            anatomy = anatomy.child(
                h_flex()
                    .items_center()
                    .gap(px(6.))
                    .child(dot(
                        model_colour(chart.model_index(&b.provider, &b.model), dark),
                        p,
                    ))
                    .child(
                        div()
                            .id(SharedString::from(format!(
                                "usage-summary-{}-{}",
                                b.provider, b.model
                            )))
                            .min_w_0()
                            .flex_1()
                            .text_size(px(11.5))
                            .line_height(px(15.))
                            .text_color(p.fg)
                            .truncate()
                            .tip(format!("{} · {}", b.provider, b.model))
                            .child(b.model.clone()),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_size(px(10.5))
                            .line_height(px(14.))
                            .text_color(p.tertiary)
                            .font_features(tabular())
                            .child(format!("{}%", b.share_pct.round() as i64)),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_size(px(11.5))
                            .line_height(px(15.))
                            .font_weight(FontWeight::MEDIUM)
                            .font_features(tabular())
                            .text_color(p.fg)
                            .child(rules::tokens(b.total)),
                    ),
            );
        }
        if breakdowns.len() > 3 {
            let remaining = breakdowns[3..]
                .iter()
                .fold(0i64, |sum, b| sum.saturating_add(b.total));
            anatomy = anatomy.child(
                h_flex()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        div()
                            .flex_1()
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .text_color(p.secondary)
                            .child(format!("{} other models", breakdowns.len() - 3)),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_size(px(11.))
                            .line_height(px(14.))
                            .font_features(tabular())
                            .text_color(p.secondary)
                            .child(rules::tokens(remaining)),
                    ),
            );
        }
    } else {
        let max_tot = breakdowns.iter().map(|b| b.total).max().unwrap_or(1).max(1) as f32;
        for b in breakdowns {
            let color_idx = chart.model_index(&b.provider, &b.model);
            let colour = model_colour(color_idx, dark);
            let total_f = b.total.max(1) as f32;
            let bar_width = (total_f / max_tot).clamp(0.06, 1.0);
            let w_in =
                ((b.input as f32 / total_f) * bar_width).max(if b.input > 0 { 0.015 } else { 0. });
            let w_cr = ((b.cache_read.saturating_add(b.cache_write) as f32) / total_f) * bar_width;
            let w_out =
                ((b.output as f32 / total_f) * bar_width).max(if b.output > 0 { 0.01 } else { 0. });
            let share_str = format!("{}%", b.share_pct.round() as i64);
            let cache_label = if b.zero_cache_bridge {
                ("0% cache (web bridge)".to_owned(), p.tertiary)
            } else if let Some(pct) = b.cache_pct {
                let c = if pct >= 75. { p.green } else { p.secondary };
                (format!("{}% cached", pct.round() as i64), c)
            } else {
                (String::new(), p.tertiary)
            };
            let detail_left = format!(
                "In {} · Cache {} · Out {}",
                rules::tokens(b.input),
                rules::tokens(b.cache_read.saturating_add(b.cache_write)),
                rules::tokens(b.output),
            );
            anatomy = anatomy.child(
                v_flex()
                    .gap(px(4.))
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(6.))
                            .child(dot(colour, p))
                            .child(
                                div()
                                    .min_w_0()
                                    .text_size(px(12.))
                                    .line_height(px(15.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(p.fg)
                                    .truncate()
                                    .child(b.model.clone()),
                            )
                            .child(
                                div()
                                    .px(px(5.))
                                    .py(px(1.))
                                    .rounded(px(4.))
                                    .bg(p.track)
                                    .text_size(px(9.5))
                                    .line_height(px(12.))
                                    .text_color(p.tertiary)
                                    .child(b.provider.clone()),
                            )
                            .child(
                                div()
                                    .px(px(5.))
                                    .py(px(1.))
                                    .rounded(px(4.))
                                    .bg(p.track)
                                    .text_size(px(10.))
                                    .line_height(px(13.))
                                    .font_features(tabular())
                                    .text_color(p.secondary)
                                    .child(share_str),
                            )
                            .child(div().flex_1())
                            .child(
                                div()
                                    .flex_none()
                                    .text_size(px(12.))
                                    .line_height(px(15.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .font_features(tabular())
                                    .text_color(p.fg)
                                    .child(rules::tokens(b.total)),
                            ),
                    )
                    .child(
                        h_flex()
                            .w_full()
                            .h(px(6.))
                            .rounded_full()
                            .bg(p.bar_track)
                            .overflow_hidden()
                            .gap(gpui_kit::px(1.))
                            .when(w_in > 0., |bar| {
                                bar.child(div().h_full().w(relative(w_in)).bg(colour))
                            })
                            .when(w_cr > 0., |bar| {
                                bar.child(div().h_full().w(relative(w_cr)).bg(colour.opacity(0.36)))
                            })
                            .when(w_out > 0., |bar| {
                                bar.child(div().h_full().w(relative(w_out)).bg(p.fg.opacity(0.85)))
                            }),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .line_height(px(13.))
                                    .font_features(tabular())
                                    .text_color(p.secondary)
                                    .child(detail_left),
                            )
                            .child(div().flex_1())
                            .when(!cache_label.0.is_empty(), |row| {
                                row.child(
                                    div()
                                        .text_size(px(10.5))
                                        .line_height(px(13.))
                                        .font_features(tabular())
                                        .text_color(cache_label.1)
                                        .child(cache_label.0),
                                )
                            }),
                    ),
            );
        }
    }

    if !breakdowns.is_empty() {
        let label = if show_model_details {
            "▾ Hide model details".to_owned()
        } else {
            format!(
                "▸ Model details ({}) · Input, cache & output",
                breakdowns.len()
            )
        };
        anatomy = anatomy.child(
            div()
                .id("usage-model-details-toggle")
                .role(Role::Button)
                .aria_expanded(show_model_details)
                .aria_label("Toggle detailed per-model token usage")
                .cursor_pointer()
                .py(px(3.))
                .text_size(px(11.))
                .line_height(px(14.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(p.secondary)
                .on_click(
                    cx.listener(|this, _: &ClickEvent, _, cx| this.toggle_usage_model_details(cx)),
                )
                .child(label),
        );
    }

    card_box(v_flex().gap(px(8.)).p(px(12.)), p)
        .child(header)
        .child(area)
        .children(hover_note)
        .child(anatomy)
        .into_any_element()
}

/// Stacked token bar chart coloured by model, with optional clicked-day highlight.
#[expect(
    clippy::too_many_arguments,
    reason = "the painter takes the chart, focus, palette and canvas geometry"
)]
fn paint_model_tokens(
    chart: &ModelChart,
    focus: Option<i64>,
    selected: Option<i64>,
    dark: bool,
    grid: Hsla,
    rule: Hsla,
    labels: Hsla,
    plot_out: &Cell<Option<Bounds<Pixels>>>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let z = style::zoomed;
    let label_size = z(11.);
    let value_words: Vec<String> = chart
        .value_ticks
        .iter()
        .map(|v| rules::tokens(*v))
        .collect();
    let widest = value_words
        .iter()
        .map(|w| text_width(w, label_size, FontWeight::NORMAL, window))
        .fold(0., f32::max);
    let (left, top) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
    let width = (f32::from(bounds.size.width) - widest - z(5.)).max(1.);
    let height = (f32::from(bounds.size.height) - z(18.)).max(1.);
    let plot = Bounds::new(
        point(gpui_kit::px(left), gpui_kit::px(top)),
        size(gpui_kit::px(width), gpui_kit::px(height)),
    );
    plot_out.set(Some(plot));
    if !shown(bounds, window) {
        return;
    }
    let span = (chart.end - chart.start).max(1) as f32;
    let x_of = |at: i64| left + width * (at - chart.start) as f32 / span;
    let top_value = chart.value_ticks.last().copied().unwrap_or(0).max(1) as f32;
    let y_of = |v: f32| top + height - height * (v / top_value);

    for (at, _) in &chart.ticks {
        hairline(
            point(x_of(*at), top),
            point(x_of(*at), top + height),
            true,
            grid,
            window,
        );
    }
    hairline(
        point(left + width, top),
        point(left + width, top + height),
        true,
        grid,
        window,
    );
    for value in &chart.value_ticks {
        let y = y_of(*value as f32);
        hairline(point(left, y), point(left + width, y), false, grid, window);
    }

    if let Some(sel) = selected {
        if let Some(&(slot, length)) = chart.slots.iter().find(|(s, _)| *s == sel) {
            let (x0, x1) = (x_of(slot), x_of(slot + length));
            let hi = Bounds::new(
                point(gpui_kit::px(x0), gpui_kit::px(top)),
                size(gpui_kit::px((x1 - x0).max(1.)), gpui_kit::px(height)),
            );
            window.paint_quad(
                gpui_kit::fill(hi, rule.opacity(0.25))
                    .corner_radii(Corners::all(gpui_kit::px(z(4.)))),
            );
        }
    }

    let mut stacked: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
    for bar in &chart.bars {
        let Some(&(slot, length)) = chart.slots.iter().find(|(s, _)| *s == bar.start) else {
            continue;
        };
        let below = *stacked.get(&slot).unwrap_or(&0);
        stacked.insert(slot, below.saturating_add(bar.tokens));
        let (x0, x1) = (x_of(slot), x_of(slot + length));
        let inset = (x1 - x0) * 0.12;
        let (y_low, y_high) = (y_of(below as f32), y_of((below + bar.tokens) as f32));
        let base = model_colour(chart.model_index(&bar.provider, &bar.model), dark);
        let colour = if focus.is_none_or(|f| f == slot) {
            base
        } else {
            base.opacity(0.32)
        };
        window.paint_quad(gpui_kit::fill(
            Bounds::new(
                point(gpui_kit::px(x0 + inset), gpui_kit::px(y_high)),
                size(
                    gpui_kit::px((x1 - x0 - 2. * inset).max(0.5)),
                    gpui_kit::px((y_low - y_high).max(0.)),
                ),
            ),
            colour,
        ));
    }

    if let Some(at) = chart
        .now
        .filter(|at| *at >= chart.start && *at <= chart.end)
    {
        dashed_line(
            point(x_of(at), top),
            point(x_of(at), top + height),
            1.,
            rule,
            window,
        );
    }
    for (value, words) in chart.value_ticks.iter().zip(&value_words) {
        paint_words(
            words,
            label_size,
            FontWeight::NORMAL,
            labels,
            point(left + width + z(5.), y_of(*value as f32)),
            Align::Left,
            window,
            cx,
        );
    }
    let mut clear = left;
    for (at, words) in &chart.ticks {
        let x = x_of(*at) + z(3.5);
        let end = x + text_width(words, label_size, FontWeight::NORMAL, window);
        if x < clear || end > left + width + z(2.) {
            continue;
        }
        clear = end + z(4.);
        paint_words(
            words,
            label_size,
            FontWeight::NORMAL,
            labels,
            point(x, top + height + z(10.5)),
            Align::Left,
            window,
            cx,
        );
    }
}

/// Short per-period hover summary. Click the period for its full model list.
fn model_hover_note(
    chart: &ModelChart,
    slot: i64,
    dark: bool,
    now: i64,
    p: &Palette,
) -> AnyElement {
    let mut bars: Vec<&rules::ModelBar> = chart.bars_at(slot);
    bars.sort_by_key(|bar| std::cmp::Reverse(bar.tokens));
    let total = bars
        .iter()
        .fold(0i64, |sum, b| sum.saturating_add(b.tokens));
    let mut note = v_flex()
        .gap(px(3.))
        .px(px(8.))
        .py(px(6.))
        .rounded(px(6.))
        .bg(p.note)
        .border_1()
        .border_color(p.note_edge)
        .child(
            h_flex()
                .gap(px(8.))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .text_size(px(11.))
                        .line_height(px(14.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(p.fg)
                        .truncate()
                        .child(chart.slot_words(slot, now, &Local)),
                )
                .child(
                    div()
                        .flex_none()
                        .text_size(px(11.))
                        .line_height(px(14.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .font_features(tabular())
                        .text_color(p.fg)
                        .child(format!("{} tokens", rules::tokens(total))),
                ),
        );
    for bar in bars.iter().take(2) {
        note = note.child(
            h_flex()
                .gap(px(5.))
                .items_center()
                .text_size(px(11.))
                .line_height(px(14.))
                .text_color(p.secondary)
                .child(dot(
                    model_colour(chart.model_index(&bar.provider, &bar.model), dark),
                    p,
                ))
                .child(
                    div()
                        .id(SharedString::from(format!(
                            "usage-hover-{}-{}",
                            bar.provider, bar.model
                        )))
                        .min_w_0()
                        .flex_1()
                        .truncate()
                        .tip(format!("{} · {}", bar.provider, bar.model))
                        .child(bar.model.clone()),
                )
                .child(
                    div()
                        .flex_none()
                        .font_features(tabular())
                        .child(rules::tokens(bar.tokens)),
                ),
        );
    }
    if bars.len() > 2 {
        let rest = bars[2..]
            .iter()
            .fold(0i64, |sum, b| sum.saturating_add(b.tokens));
        note = note.child(
            h_flex()
                .text_size(px(10.5))
                .line_height(px(14.))
                .text_color(p.tertiary)
                .child(
                    div()
                        .flex_1()
                        .child(format!("{} other models", bars.len() - 2)),
                )
                .child(div().font_features(tabular()).child(rules::tokens(rest))),
        );
    }
    note.into_any_element()
}

fn px_point(p: Point<f32>) -> Point<Pixels> {
    point(gpui_kit::px(p.x), gpui_kit::px(p.y))
}

fn paint_dot(centre: Point<f32>, radius: f32, colour: Hsla, window: &mut Window) {
    let at = Bounds::new(
        point(
            gpui_kit::px(centre.x - radius),
            gpui_kit::px(centre.y - radius),
        ),
        size(gpui_kit::px(radius * 2.), gpui_kit::px(radius * 2.)),
    );
    window.paint_quad(gpui_kit::fill(at, colour).corner_radii(Corners::all(gpui_kit::px(radius))));
}

/// Swift Charts' `.monotone`: a smooth line through the points that never
/// overshoots them (Fritsch and Carlson's tangents), as Bézier pieces from
/// the first point on.
fn monotone(builder: &mut PathBuilder, points: &[Point<f32>]) {
    let n = points.len();
    if n < 2 {
        return;
    }
    let slope = |i: usize| {
        let dx = points[i + 1].x - points[i].x;
        if dx.abs() < f32::EPSILON {
            0.
        } else {
            (points[i + 1].y - points[i].y) / dx
        }
    };
    let slopes: Vec<f32> = (0..n - 1).map(slope).collect();
    let mut tangents = vec![0f32; n];
    tangents[0] = slopes[0];
    tangents[n - 1] = slopes[n - 2];
    for i in 1..n - 1 {
        tangents[i] = if slopes[i - 1] * slopes[i] <= 0. {
            0.
        } else {
            (slopes[i - 1] + slopes[i]) / 2.
        };
    }
    for i in 0..n - 1 {
        if slopes[i] == 0. {
            tangents[i] = 0.;
            tangents[i + 1] = 0.;
            continue;
        }
        let (a, b) = (tangents[i] / slopes[i], tangents[i + 1] / slopes[i]);
        let h = a * a + b * b;
        if h > 9. {
            let t = 3. / h.sqrt();
            tangents[i] = t * a * slopes[i];
            tangents[i + 1] = t * b * slopes[i];
        }
    }
    for i in 0..n - 1 {
        let (p0, p1) = (points[i], points[i + 1]);
        let third = (p1.x - p0.x) / 3.;
        let c1 = point(p0.x + third, p0.y + tangents[i] * third);
        let c2 = point(p1.x - third, p1.y - tangents[i + 1] * third);
        builder.cubic_bezier_to(px_point(p1), px_point(c1), px_point(c2));
    }
}

// ---- The honey pot ----

/// The pot's outline on the bear glyphs' 24 grid and line weight: body, rim,
/// lid and knob. Drawn as the other rail icons are, in the colour around it.
const POT: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8.2 9.6C4.2 10.6 3.6 19.4 7.6 20.8L16.4 20.8C20.4 19.4 19.8 10.6 15.8 9.6Z"/><rect x="7" y="7.1" width="10" height="2.5" rx="1.25"/><path d="M8.4 7.1C9 4.9 15 4.9 15.6 7.1"/><circle cx="12" cy="4.1" r="0.9"/></svg>"#;

/// The one drip, at its starting place on the shoulder of the pot.
const DRIP: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="black" d="M18.1 8.4C18.65 9.3 19.1 9.95 19.1 10.5A1 1 0 0 1 17.1 10.5C17.1 9.95 17.55 9.3 18.1 8.4Z"/></svg>"#;

/// The honey's colour: the only amber on the rail, and faint, as usage is the
/// one place amber means something.
fn honey() -> Hsla {
    Rgba {
        r: 217. / 255.,
        g: 164. / 255.,
        b: 65. / 255.,
        a: 1.,
    }
    .into()
}

/// What the pot shows, and the change it's part way through.
#[derive(Default)]
struct Pot {
    seen: bool,
    /// What it's filling to, 0 to 1, and for which allowance: the pot changing
    /// hands isn't a refill.
    level: f64,
    scope: Option<String>,
    /// Where the last change set off from, and when.
    from: f64,
    since: Option<Instant>,
    /// The last change was the same allowance resetting: it rises over
    /// 700 ms with a drip, where a spend drains in a short step.
    refill: bool,
    /// Counts the changes, so each gets an animation of its own.
    changes: u64,
}

impl Pot {
    fn duration(&self) -> Duration {
        Duration::from_millis(if self.refill { 700 } else { 260 })
    }

    fn easing(&self) -> impl Fn(f32) -> f32 + 'static {
        // SwiftUI's `.timingCurve(0.2, 0.8, 0.3, 1)` for the rise, and its
        // `.easeOut` for a spend.
        if self.refill {
            timing_curve(0.2, 0.8, 0.3, 1.)
        } else {
            timing_curve(0., 0., 0.58, 1.)
        }
    }

    /// What's on show now: part way through a change, the level it's got to.
    fn shown(&self) -> f64 {
        let Some(since) = self.since else {
            return self.level;
        };
        let t = (since.elapsed().as_secs_f32() / self.duration().as_secs_f32()).min(1.);
        self.from + (self.level - self.from) * f64::from((self.easing())(t))
    }

    /// The level and allowance now. The first is just shown, as the Swift pot's
    /// `onAppear` does; after that each change animates from wherever the
    /// last one has got to.
    fn see(&mut self, level: f64, scope: Option<String>) {
        if !self.seen {
            *self = Pot {
                seen: true,
                level,
                from: level,
                scope,
                ..Pot::default()
            };
            return;
        }
        if (level - self.level).abs() < 1e-9 && scope == self.scope {
            return;
        }
        let from = self.shown();
        self.refill = rules::refilled(self.level, level, scope == self.scope);
        self.from = from;
        self.level = level;
        self.scope = scope;
        self.since = Some(Instant::now());
        self.changes += 1;
    }

    /// The pot: the honey under the outline, slid up and down behind the
    /// body, and the drip after a refill. GPUI's animations stand in for
    /// SwiftUI's own, and under Reduce Motion both show where they end: the
    /// level just changes and there's no drip.
    fn element(&self) -> AnyElement {
        let (from, to) = (self.from, self.level);
        let colour = honey();
        let fill = div().absolute().inset_0().with_animation(
            ("usage-honey", self.changes),
            Animation::new(self.duration()).with_easing(self.easing()),
            move |el, t| {
                let level = from + (to - from) * f64::from(t);
                el.child(
                    canvas(
                        |_, _, _| (),
                        move |bounds, _, window, _| paint_honey(bounds, level, colour, window),
                    )
                    .size_full(),
                )
            },
        );
        let mut pot = div()
            .relative()
            .flex_none()
            .size(px(21.))
            .child(fill)
            .child(Icon::default().data(POT).with_size(px(21.)));
        if self.refill {
            // Near the top of the rise, as the honey gets to the rim: in for
            // 140 ms, then down the outside and gone over 340.
            let z = style::zoomed;
            let drip = div()
                .absolute()
                .top_0()
                .left_0()
                .size(px(21.))
                .child(
                    Icon::default()
                        .data(DRIP)
                        .with_size(px(21.))
                        .text_color(colour.opacity(0.9)),
                )
                .with_animations(
                    ("usage-drip", self.changes),
                    vec![
                        Animation::new(Duration::from_millis(520)),
                        Animation::new(Duration::from_millis(140)).with_easing(quadratic),
                        Animation::new(Duration::from_millis(340))
                            .with_easing(|t| 1. - (1. - t) * (1. - t)),
                    ],
                    move |el, part, t| {
                        let (opacity, x, y) = match part {
                            0 => (0., 0., 0.),
                            1 => (t, 0.7 * t, t),
                            _ => (1. - t, 0.7 + 1.2 * t, 1. + 4. * t),
                        };
                        el.opacity(opacity)
                            .left(gpui_kit::px(z(x)))
                            .top(gpui_kit::px(z(y)))
                    },
                );
            pot = pot.child(drip);
        }
        pot.into_any_element()
    }
}

/// A CSS-style timing curve, as SwiftUI's `.timingCurve` and `.easeOut` are:
/// the curve's y where its x is `t`.
fn timing_curve(x1: f32, y1: f32, x2: f32, y2: f32) -> impl Fn(f32) -> f32 + 'static {
    move |t: f32| {
        if t <= 0. {
            return 0.;
        }
        if t >= 1. {
            return 1.;
        }
        let along = |a: f32, b: f32, s: f32| {
            let u = 1. - s;
            3. * u * u * s * a + 3. * u * s * s * b + s * s * s
        };
        // x rises with s for control points inside the unit square.
        let (mut low, mut high) = (0f32, 1f32);
        for _ in 0..24 {
            let mid = (low + high) / 2.;
            if along(x1, x2, mid) < t {
                low = mid;
            } else {
                high = mid;
            }
        }
        along(y1, y2, (low + high) / 2.)
    }
}

/// The inside of the pot, from rim to floor (9.6 to 20.8 on the grid), as
/// short straight pieces.
fn pot_body(scale: f32) -> Vec<(f32, f32)> {
    let cubic = |p0: (f32, f32),
                 c1: (f32, f32),
                 c2: (f32, f32),
                 p1: (f32, f32),
                 out: &mut Vec<(f32, f32)>| {
        for i in 1..=16 {
            let t = i as f32 / 16.;
            let u = 1. - t;
            let at = |a: f32, b: f32, c: f32, d: f32| {
                u * u * u * a + 3. * u * u * t * b + 3. * u * t * t * c + t * t * t * d
            };
            out.push((at(p0.0, c1.0, c2.0, p1.0), at(p0.1, c1.1, c2.1, p1.1)));
        }
    };
    let mut points = vec![(8.2, 9.6)];
    cubic(
        (8.2, 9.6),
        (4.2, 10.6),
        (3.6, 19.4),
        (7.6, 20.8),
        &mut points,
    );
    points.push((16.4, 20.8));
    cubic(
        (16.4, 20.8),
        (20.4, 19.4),
        (19.8, 10.6),
        (15.8, 9.6),
        &mut points,
    );
    points
        .into_iter()
        .map(|(x, y)| (x * scale, y * scale))
        .collect()
}

/// The honey: the pot's inside below the level.
fn paint_honey(bounds: Bounds<Pixels>, level: f64, colour: Hsla, window: &mut Window) {
    if level <= 0. {
        return;
    }
    let scale = f32::from(bounds.size.width) / 24.;
    let cut = (9.6 + (1. - level.clamp(0., 1.) as f32) * 11.2) * scale;
    // The body clipped to the part under the cut (Sutherland and Hodgman,
    // against one edge).
    let body = pot_body(scale);
    let mut kept: Vec<(f32, f32)> = Vec::new();
    for i in 0..body.len() {
        let (a, b) = (body[i], body[(i + 1) % body.len()]);
        let (a_in, b_in) = (a.1 >= cut, b.1 >= cut);
        if a_in != b_in {
            let t = (cut - a.1) / (b.1 - a.1);
            kept.push((a.0 + (b.0 - a.0) * t, cut));
        }
        if b_in {
            kept.push(b);
        }
    }
    if kept.len() < 3 {
        return;
    }
    let origin = bounds.origin;
    let points: Vec<Point<Pixels>> = kept
        .into_iter()
        .map(|(x, y)| point(origin.x + gpui_kit::px(x), origin.y + gpui_kit::px(y)))
        .collect();
    let mut builder = PathBuilder::fill();
    builder.add_polygon(&points, true);
    if let Ok(path) = builder.build() {
        window.paint_path(path, colour.opacity(0.55));
    }
}

// ---- The automation ----

/// The Swift app's `usage` command: `show` opens or closes the panel, as the
/// icon does; `range` ("today" or "week") is the chart's control and
/// `showModelWeeks` the Settings card's switch; with none of them, the panel
/// as text. The CLIs' buttons it also takes in the Swift app are the Updates
/// panel's.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Value, String> {
    if cmd["scrollToSettings"].as_bool() == Some(true) {
        app.update(cx, |t, cx| {
            t.usage.scroll.scroll_to_bottom();
            cx.notify();
        });
        return Ok(json!("ok"));
    }
    if let Some(show) = cmd["show"].as_bool() {
        app.update(cx, |t, cx| {
            if t.dock.read(cx).is_showing(shell::USAGE) != show {
                t.toggle_under_threads(shell::USAGE, cx);
            }
        });
        let shown = app.read(cx).dock.read(cx).is_showing(shell::USAGE);
        return match (show, shown) {
            (true, true) => Ok(json!("ok shown")),
            (true, false) => Err("the panel didn't open".into()),
            (false, _) => Ok(json!("ok closed")),
        };
    }
    if let Some(range) = cmd["range"].as_str() {
        let range =
            Range::from_name(range).ok_or("range is today, week, two_weeks, month or quarter")?;
        app.update(cx, |t, cx| t.set_usage_range(range, cx));
        return Ok(json!(format!("ok {}", range.name())));
    }
    // Find work for it on that login's card, as a click does.
    if let Some(account) = cmd["findWork"].as_str() {
        let account = account.to_owned();
        app.update(cx, |t, cx| t.find_work(account, cx));
        return Ok(json!("ok"));
    }
    // Use a reset on that login's row, as a click does: only where the row
    // offers one.
    if let Some(account) = cmd["useReset"].as_str() {
        let offer = app
            .read(cx)
            .logins
            .account(account)
            .and_then(|a| threadbear_core::reset_hint::offer(a, now_ms()));
        let Some((action, _)) = offer else {
            return Err(format!("{account}'s row offers no reset"));
        };
        let account = account.to_owned();
        app.update(cx, |t, cx| t.take_reset_offer(action, None, account, cx));
        return Ok(json!("ok"));
    }
    // Opens or shuts a login's row in every pool it's in, as a click does.
    if let Some(account) = cmd["open"].as_str() {
        let keys: Vec<String> = {
            let t = app.read(cx);
            rules::groups(&t.logins.pools, &t.logins.accounts)
                .iter()
                .flat_map(|g| {
                    g.accounts()
                        .into_iter()
                        .filter(|a| a.id == account)
                        .flat_map(|a| {
                            let quotas = rules::quotas(a);
                            if quotas.is_empty() {
                                vec![row_key_of(&g.id, account, None)]
                            } else {
                                quotas
                                    .iter()
                                    .map(|q| row_key_of(&g.id, account, Some(&q.name)))
                                    .collect()
                            }
                        })
                        .collect::<Vec<_>>()
                })
                .collect()
        };
        if keys.is_empty() {
            return Err(format!("no row for {account}").into());
        }
        app.update(cx, |t, cx| {
            keys.iter().for_each(|k| t.toggle_usage_row(k, cx))
        });
        return Ok(json!("ok"));
    }
    if let Some(on) = cmd["showModelWeeks"].as_bool() {
        app.update(cx, |t, cx| t.set_show_model_weeks(on, cx));
        return Ok(json!(if on { "ok on" } else { "ok off" }));
    }
    if cmd.get("click").is_some() {
        return Err("the CLIs' buttons are in the Updates panel".into());
    }
    let lines = app.read(cx).usage_dump(cx)["lines"].clone();
    Ok(json!(format!(
        "ok {}",
        serde_json::to_string(&lines).unwrap_or_default()
    )))
}

#[cfg(test)]
mod tests {
    use super::{rules, Account, Pot};
    use threadbear_core::chrono::Utc;
    use threadbear_core::logins::{Pool, RunnerDefaults};

    #[test]
    fn stale_defaults_do_not_escape_effective_usage_pools() {
        let mut logins = super::RunnerLogins {
            pools: vec![Pool {
                id: "local".into(),
                ..Default::default()
            }],
            usage_pools: Some(vec![
                Pool {
                    id: "main".into(),
                    ..Default::default()
                },
                Pool {
                    id: "work".into(),
                    ..Default::default()
                },
            ]),
            defaults: RunnerDefaults {
                pool_id: Some("removed".into()),
                ..Default::default()
            },
            ..Default::default()
        };
        assert_eq!(super::honey_pool(&logins, None).as_deref(), Some("main"));
        assert_eq!(
            super::honey_pool(&logins, Some("local".into())).as_deref(),
            Some("main")
        );
        logins.defaults.pool_id = Some("work".into());
        assert_eq!(super::honey_pool(&logins, None).as_deref(), Some("work"));
        assert_eq!(
            super::honey_pool(&logins, Some("main".into())).as_deref(),
            Some("main")
        );
    }

    #[test]
    fn provider_switch_updates_the_pot_without_a_false_refill() {
        let accounts: Vec<Account> = serde_json::from_value(serde_json::json!([
            {"id":"c1", "provider":"claude", "usage":{"windows":[{"kind":"weekly", "remainingPercent":14}]}},
            {"id":"c2", "provider":"claude", "usage":{"windows":[{"kind":"weekly", "remainingPercent":0}]}},
            {"id":"x", "provider":"codex", "usage":{"windows":[{"kind":"weekly", "remainingPercent":100}]}},
            {"id":"g", "provider":"grok", "usage":{"windows":[{"kind":"weekly", "remainingPercent":87}]}}
        ])).unwrap();
        let pools = [Pool {
            id: "main".into(),
            account_ids: accounts.iter().map(|a| a.id.clone()).collect(),
            ..Default::default()
        }];
        let mut pot = Pot::default();
        for (login, level) in [("c1", 0.07), ("x", 1.), ("g", 0.)] {
            let icon = rules::thread_honey(&pools, &accounts, Some("main"), login, 0, &Utc);
            pot.see(icon.level, icon.scope);
            assert_eq!(pot.level, level);
            assert!(!pot.refill, "switching provider is not a usage reset");
        }
    }
    #[test]
    fn changing_pool_on_the_same_login_is_not_a_refill() {
        let accounts: Vec<Account> = serde_json::from_value(serde_json::json!([
            {"id":"c1", "provider":"claude", "usage":{"windows":[{"kind":"weekly", "remainingPercent":100}]}},
            {"id":"c2", "provider":"claude", "usage":{"windows":[{"kind":"weekly", "remainingPercent":0}]}}
        ])).unwrap();
        let pools = [
            Pool {
                id: "main".into(),
                account_ids: vec!["c1".into(), "c2".into()],
                ..Default::default()
            },
            Pool {
                id: "work".into(),
                account_ids: vec!["c1".into()],
                ..Default::default()
            },
        ];
        let mut pot = Pot::default();
        for pool in ["main", "work"] {
            let icon = rules::thread_honey(&pools, &accounts, Some(pool), "c1", 0, &Utc);
            pot.see(icon.level, icon.scope);
            assert!(!pot.refill);
        }
        assert_eq!(pot.level, 1.);
    }
}
