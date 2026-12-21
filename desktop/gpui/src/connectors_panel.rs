// Settings › Connectors. Accounts can come from Threadbear or an existing
// external gateway. Only the runner checks them or configures shared services.
mod logo;
use crate::activity_panels::{dot, icon_button, system_green, system_orange, text_line};
use crate::app::Threadbear;
use crate::push_button::PushButton;
use crate::settings_window::Tab;
use crate::{call, style};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use logo::{logo, service_logo};
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use serde_json::{json, Value};
use threadbear_core::connectors::{self as rules, ConnectorService, ConnectorsStatus};

/// What the app knows of the Connectors (`Threadbear::connectors_panel`).
#[derive(Default)]
pub(crate) struct ConnectorsPanelState {
    /// What the runner last said, once it has (`connectors.status`, then
    /// `connectors.updated`). None from a runner before Connectors.
    pub(crate) status: Option<ConnectorsStatus>,
    /// The refresh button's look at the gateway is on its way.
    pub(crate) refreshing: bool,
    pub(crate) shared: Option<Value>,
    // The gear redraws frequently. Recompute its tooltip on a status change.
    pub(crate) sign_in: Option<String>,
    expanded: bool,
    pending: Option<String>,
}

impl Threadbear {
    /// After hello (`loadConnectors`); `connectors.updated` keeps it current.
    pub(crate) fn load_connectors(&mut self, cx: &mut Context<Self>) {
        self.fetch_connectors(false, false, cx);
    }

    /// A fresh look at the gateway: Settings › Connectors coming on show, or
    /// its refresh button (`shown`), whose icon spins and which says if the gateway's
    /// state couldn't be read. The runner skips the ask if it made one a
    /// moment ago.
    pub(crate) fn refresh_connectors(&mut self, shown: bool, cx: &mut Context<Self>) {
        if shown {
            if self.connectors_panel.refreshing {
                return;
            }
            self.connectors_panel.refreshing = true;
            cx.notify();
        }
        self.fetch_connectors(true, shown, cx);
    }

    fn fetch_connectors(&mut self, refresh: bool, shown: bool, cx: &mut Context<Self>) {
        self.shared_request("refresh", "", cx);
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "connectors.status", json!({ "refresh": refresh })).await;
            this.update(cx, |t, cx| {
                if shown {
                    t.connectors_panel.refreshing = false;
                }
                match res {
                    Ok(v) => {
                        t.connectors_panel.status = Some(ConnectorsStatus::decode(&v["connectors"]))
                    }
                    // A runner from before Connectors.
                    Err(e) if e.code == -32601 => t.connectors_panel.status = None,
                    Err(e) if shown => t.show_error(e.message, cx),
                    Err(_) => {}
                }
                t.connectors_panel.sign_in = t.connectors_panel.list().needs_you_line();
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// `connectors.updated`.
    pub(crate) fn connectors_updated(&mut self, params: &Value) {
        self.connectors_panel.status = Some(ConnectorsStatus::decode(&params["connectors"]));
        self.connectors_panel.sign_in = self.connectors_panel.list().needs_you_line();
    }

    /// A service's page on the gateway in the browser: its sign-in when it's
    /// signed out, else where it can be signed out or retried.
    fn open_connect(&mut self, service: &ConnectorService, cx: &mut Context<Self>) {
        if let Some(url) = rules::service_url(self.connectors_panel.status.as_ref(), service) {
            crate::open_gate::open_web(&url, cx);
        }
    }

    /// The gateway's admin page, with every service on it.
    fn open_connectors_admin(&mut self, cx: &mut Context<Self>) {
        if let Some(url) = rules::manage_url(self.connectors_panel.status.as_ref()) {
            crate::open_gate::open_web(&url, cx);
        }
    }

    /// Keep the configured accounts in one list, ahead of the catalog.
    pub(crate) fn connector_rows(&self, cx: &mut Context<Self>) -> Vec<(AnyElement, AnyElement)> {
        let panel = &self.connectors_panel;
        let page = panel.list();
        let status = panel.status.as_ref().filter(|s| s.state != "off");
        let host = rules::host(status).unwrap_or_else(|| "the gateway".to_owned());
        let mut buttons = h_flex().flex_none().gap(px(10.)).items_center();
        if rules::manage_url(status).is_some() {
            buttons = buttons.child(icon_button(
                "connectors-manage",
                "arrow.up.forward.square",
                format!("Manage connectors on {host}"),
                false,
                cx,
                |t, _, cx| t.open_connectors_admin(cx),
            ));
        }
        buttons = buttons.child(icon_button(
            "connectors-refresh",
            "arrow.clockwise",
            "Check all connections again",
            panel.refreshing || panel.pending.is_some(),
            cx,
            |t, _, cx| t.refresh_connectors(true, cx),
        ));
        let mut summary = v_flex().gap(px(2.));
        let intro = if let Some(remote) = page.remote {
            if page.active.is_empty() {
                format!("Shared host at {remote}")
            } else {
                format!(
                    "Connected through {}",
                    rules::host_name(remote).unwrap_or_else(|| remote.to_owned())
                )
            }
        } else if !page.gateway.is_empty() && page.active.is_empty() {
            format!("Connected through {host}")
        } else {
            "Connect once to use the same account across agents.".to_owned()
        };
        summary = summary.child(text_line(intro, 13., style::label_text(cx)));
        if let Some(line) = panel.gateway_note().or_else(|| {
            status.and_then(|s| s.checked_ms).and_then(|at| {
                use threadbear_core::chrono::TimeZone as _;
                threadbear_core::chrono::Local
                    .timestamp_millis_opt(at)
                    .single()
                    .map(|d| {
                        format!(
                            "Last checked {}.",
                            threadbear_core::schedules::time_of_day(&d)
                        )
                    })
            })
        }) {
            summary = summary.child(text_line(line, 12., style::secondary_text(cx)));
        }
        if let Some(error) = panel.shared.as_ref().and_then(|s| s["error"].as_str()) {
            summary = summary.child(text_line(error.to_owned(), 12., system_orange(cx)));
        }
        let mut rows = vec![(summary.into_any_element(), buttons.into_any_element())];
        let mixed = !page.gateway.is_empty() && !page.active.is_empty();
        for service in &page.gateway {
            rows.push(self.connector_row(service, false, mixed.then_some(host.as_str()), cx));
        }
        for service in &page.active {
            let local = mixed && page.remote.is_none();
            rows.push(self.connector_row(service, true, local.then_some("This device"), cx));
        }
        let Some(shared) = panel.shared.as_ref() else {
            return rows;
        };
        rows.extend(self.match_rows(shared, cx));
        if page.available.is_empty() {
            return rows;
        }
        if !page.active.is_empty() || !page.gateway.is_empty() {
            rows.push((
                text_line(
                    "Services you can add on this device",
                    13.,
                    style::label_text(cx),
                )
                .into_any_element(),
                self.shared_button(
                    "expand",
                    "",
                    panel.disclosure(),
                    "Show or hide services you can add on this device",
                    cx,
                ),
            ));
            if !panel.expanded {
                return rows;
            }
        }
        for service in &page.available {
            let logo = service_logo(service);
            let count = page
                .gateway
                .iter()
                .filter(|s| logo.is_some() && service_logo(s) == logo)
                .count();
            let own_app = needs_own_app(shared, &service.id);
            let hint = match count {
                0 if own_app => format!("Needs your own {} app", service.title),
                0 => match service.id.as_str() {
                    "deepwiki" => "No sign-in needed".into(),
                    "gmail" | "gcal" => "Google Cloud setup required".into(),
                    _ => String::new(),
                },
                1 => format!("Also on {host}"),
                _ => format!("{count} accounts on {host}"),
            };
            let button = if own_app {
                self.shared_button(
                    "setup",
                    &service.id,
                    "Set up with an agent",
                    format!(
                        "Start a thread that helps you make your own {} app and connect it",
                        service.title
                    ),
                    cx,
                )
            } else {
                self.shared_button(
                    "enable",
                    &service.id,
                    "Add",
                    format!("Add {} on this device", service.title),
                    cx,
                )
            };
            let controls = h_flex()
                .gap(px(10.))
                .items_center()
                .child(text_line(hint, 12., style::secondary_text(cx)))
                .child(button);
            rows.push((
                service_label(service, None, false, cx),
                controls.into_any_element(),
            ));
        }
        rows
    }

    fn connector_row(
        &self,
        service: &ConnectorService,
        shared: bool,
        origin: Option<&str>,
        cx: &mut Context<Self>,
    ) -> (AnyElement, AnyElement) {
        let secondary = style::secondary_text(cx);
        let mark = match service.state.as_str() {
            "signed_out" => style::accent(cx),
            "connected" => system_green(cx).opacity(0.85),
            "error" | "needs_setup" => system_orange(cx),
            _ => secondary.opacity(0.3),
        };
        let label = service_label(service, origin, true, cx);
        let mut control = h_flex().flex_none().gap(px(10.)).items_center().child(
            h_flex()
                .gap(px(6.))
                .items_center()
                .child(dot(mark))
                .child(text_line(rules::state_line(service), 13., secondary)),
        );
        if shared {
            for (action, title) in self.connectors_panel.actions(service) {
                let tip = if action == "open" {
                    format!("Open {} in your browser", service.title)
                } else {
                    format!("Stop sharing {} with agents on this device", service.title)
                };
                control = control.child(self.shared_button(action, &service.id, title, tip, cx));
            }
        } else if let Some(title) = rules::button_title(service) {
            let (me, s) = (cx.entity().downgrade(), service.clone());
            control = control.child(
                PushButton::new(
                    SharedString::from(format!("connector-connect-{}", service.id)),
                    title,
                    format!("Open {}'s sign-in page in your browser", service.title),
                )
                .render(cx, move |_, _, cx| {
                    me.update(cx, |t, cx| t.open_connect(&s, cx)).ok();
                }),
            );
        } else if rules::service_url(self.connectors_panel.status.as_ref(), service).is_some() {
            let s = service.clone();
            control = control.child(icon_button(
                SharedString::from(format!("connector-page-{}", service.id)),
                "arrow.up.forward",
                format!("Open {} to sign out or reconnect", service.title),
                false,
                cx,
                move |t, _, cx| t.open_connect(&s, cx),
            ));
        }
        (label, control.into_any_element())
    }

    pub(crate) fn connectors_dump(&self, cx: &App) -> Value {
        let panel = &self.connectors_panel;
        let page = panel.list();
        let mut lines = vec!["Connectors".to_owned()];
        lines.extend(panel.gateway_note());
        for s in &page.gateway {
            lines.push(format!(
                "{}: {}{}",
                s.title,
                rules::state_line(s),
                rules::button_title(s).map_or_else(String::new, |b| format!(" [{b}]"))
            ));
            if let Some(message) = s.message.as_ref().filter(|_| s.state != "connected") {
                lines.push(format!("  {message}"));
            }
        }
        for s in &page.active {
            let mut line = format!("{}: {}", s.title, rules::state_line(s));
            for (_, title) in panel.actions(s) {
                line.push_str(&format!(" [{title}]"));
            }
            lines.push(line);
        }
        if let Some(shared) = &panel.shared {
            for m in items(shared, "matches") {
                lines.push(format!(
                    "{} · Same account in Codex [{}]",
                    field(m, "service"),
                    match_button(m).0
                ));
                lines.push(field(m, "action").to_owned());
            }
        }
        let fresh = page.gateway.is_empty() && page.active.is_empty();
        if !fresh && !page.available.is_empty() {
            lines.push(format!(
                "Services you can add on this device [{}]",
                panel.disclosure()
            ));
        }
        if fresh || panel.expanded {
            let shared = panel.shared.as_ref();
            lines.extend(page.available.iter().map(|s| {
                if shared.is_some_and(|v| needs_own_app(v, &s.id)) {
                    format!(
                        "{}: Needs your own {} app [Set up with an agent]",
                        s.title, s.title
                    )
                } else {
                    format!("{} [Add]", s.title)
                }
            }));
        }
        json!({
            "shown": self.settings_showing(Tab::Connectors, cx),
            "lines": lines
        })
    }
}

fn service_label(
    service: &ConnectorService,
    origin: Option<&str>,
    active: bool,
    cx: &App,
) -> AnyElement {
    let mut words = v_flex()
        .flex_1()
        .min_w_0()
        .gap(px(1.))
        .child(text_line(service.title.clone(), 13., style::label_text(cx)).truncate());
    if let Some(message) = service
        .message
        .as_deref()
        .filter(|m| active && service.state != "connected" && !m.is_empty())
    {
        words = words
            .child(text_line(message.to_owned(), 12., style::secondary_text(cx)).line_clamp(3));
    }
    h_flex()
        .items_center()
        .gap(px(8.))
        .child(logo(service))
        .child(words)
        .when_some(origin, |row, host| {
            row.child(text_line(host.to_owned(), 12., style::secondary_text(cx)))
        })
        .into_any_element()
}

impl ConnectorsPanelState {
    fn list(&self) -> rules::ConnectorList<'_> {
        rules::ConnectorList::new(self.status.as_ref(), self.shared.as_ref())
    }

    fn gateway_note(&self) -> Option<String> {
        let status = self.status.as_ref();
        if self.shared.is_some() && status.is_none_or(|s| s.state == "off") {
            return None;
        }
        rules::empty_line(status)
    }

    fn disclosure(&self) -> &'static str {
        if self.expanded {
            "Hide"
        } else {
            "Show"
        }
    }

    fn actions(&self, s: &ConnectorService) -> Vec<(&'static str, &'static str)> {
        let state = self.shared.as_ref().and_then(|v| v["state"].as_str());
        let mut actions = vec![];
        if matches!(state, Some("running" | "remote")) {
            actions.push((
                "open",
                if s.state == "connected" {
                    "Manage"
                } else {
                    "Connect"
                },
            ));
        }
        if state != Some("remote") && !self.shared.as_ref().is_some_and(|v| v["managed"] == true) {
            actions.push(("disable", "Remove"));
        }
        actions
    }
}

/// The automation's `connectors` (the Swift app's): `show` opens Settings on
/// Connectors, or closes Settings; `click` presses a service's Connect
/// (which opens its page in the browser); with neither, the dots and
/// tooltip and each service's line.
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Value, String> {
    if let Some(show) = cmd["show"].as_bool() {
        app.update(cx, |t, cx| {
            t.show_settings_section(Tab::Connectors, show, cx)
        });
        return Ok(json!(if show { "ok shown" } else { "ok closed" }));
    }
    let status = app.read(cx).connectors_panel.status.clone();
    if let Some(id) = cmd["click"].as_str() {
        let service = status
            .as_ref()
            .and_then(|s| s.services.iter().find(|x| x.id == id))
            .cloned()
            .ok_or_else(|| format!("no service {id}"))?;
        if rules::button_title(&service).is_none() {
            return Err(format!("{id} has no button"));
        }
        app.update(cx, |t, cx| t.open_connect(&service, cx));
        return Ok(json!(format!(
            "ok opened {}",
            service.connect_url.unwrap_or_default()
        )));
    }
    let Some(s) = status else {
        return Err("the runner has no connectors".into());
    };
    let mut lines = vec![
        format!("state: {}", s.state),
        format!("dot: {}", rules::needs_you(Some(&s))),
        format!("quietDot: {}", rules::quiet(Some(&s))),
        format!("tip: {}", rules::tooltip(Some(&s)).replace('\n', " / ")),
    ];
    lines.extend(rules::empty_line(Some(&s)));
    lines.extend(s.services.iter().map(|x| {
        format!(
            "{}: {}{}",
            x.id,
            rules::state_line(x),
            rules::button_title(x).map_or_else(String::new, |b| format!(" [{b}]"))
        )
    }));
    Ok(json!(format!(
        "ok {}",
        serde_json::to_string(&lines).unwrap_or_default()
    )))
}

/// A built-in service that works only through an app the user makes
/// (Slack): Set up with an agent in place of Add (`setup: "agent"`).
fn needs_own_app(shared: &Value, id: &str) -> bool {
    items(shared, "services").any(|s| s["id"] == id && s["setup"] == "agent")
}
fn items<'a>(v: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    v[key].as_array().into_iter().flatten()
}
fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_default()
}
fn match_button(m: &Value) -> (&'static str, &'static str) {
    if m["applied"] == true {
        ("Undo", "undo")
    } else {
        ("Apply", "apply")
    }
}

impl Threadbear {
    fn shared_request(&mut self, action: &str, id: &str, cx: &mut Context<Self>) {
        if self.connectors_panel.pending.is_some() {
            return;
        }
        let read = action == "refresh";
        let method = if read {
            "connectors.shared"
        } else {
            "connectors.configure"
        };
        let params = if read {
            json!({})
        } else {
            json!({"action":action,"id":id})
        };
        let report = !read || self.connectors_panel.refreshing;
        let setup = action == "setup";
        let client = self.client.clone();
        self.connectors_panel.pending = Some(format!("{action}-{id}"));
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call(client, method, params).await;
            this.update(cx, |t, cx| {
                t.connectors_panel.pending = None;
                match result {
                    Ok(v) if v["state"] == "unavailable" => t.connectors_panel.shared = None,
                    Ok(v) => {
                        if setup {
                            t.open_setup_thread(&v, cx);
                        }
                        t.connectors_panel.shared = Some(v);
                    }
                    Err(e) if e.code == -32601 => t.connectors_panel.shared = None,
                    Err(e) if report => t.show_error(e.message, cx),
                    Err(_) => {}
                }
                t.connectors_panel.sign_in = t.connectors_panel.list().needs_you_line();
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Set up with an agent: the runner started a thread, which opens in
    /// the main window, in front.
    fn open_setup_thread(&mut self, v: &Value, cx: &mut Context<Self>) {
        let id = field(v, "threadId").to_owned();
        if id.is_empty() {
            self.show_error(
                "The runner didn't say what thread it started.".to_owned(),
                cx,
            );
            return;
        }
        // Listed now, so it opens before threads.created.
        if let Ok(thread) =
            serde_json::from_value::<threadbear_core::inbox::ThreadSummary>(v["thread"].clone())
        {
            if thread.id == id {
                self.store_reply_summary(thread);
            }
        }
        let (me, window) = (cx.entity().downgrade(), self.main_window);
        cx.defer(move |cx| {
            window
                .update(cx, |_, window, cx| {
                    me.update(cx, |this, cx| this.open_from_outside(id, window, cx))
                        .ok()
                })
                .ok();
        });
    }

    fn shared_button(
        &self,
        action: &'static str,
        id: &str,
        title: &'static str,
        tip: impl Into<SharedString>,
        cx: &Context<Self>,
    ) -> AnyElement {
        let key = format!("{action}-{id}");
        let me = cx.entity().downgrade();
        let id = id.to_owned();
        PushButton::new(SharedString::from(format!("shared-{key}")), title, tip)
            .busy(self.connectors_panel.pending.as_ref() == Some(&key))
            .render(cx, move |_, _, cx| {
                me.update(cx, |t, cx| match action {
                    "expand" => {
                        t.connectors_panel.expanded = !t.connectors_panel.expanded;
                        cx.notify();
                    }
                    "choose" => {
                        t.connectors_panel.expanded = true;
                        t.shared_request("dismiss", "", cx);
                        t.open_settings(Some(Tab::Connectors), cx);
                    }
                    "enable" => {
                        t.connectors_panel.expanded = true;
                        t.shared_request(action, &id, cx);
                    }
                    _ => t.shared_request(action, &id, cx),
                })
                .ok();
            })
    }

    pub(crate) fn shared_offer(&self, cx: &Context<Self>) -> Option<AnyElement> {
        if self.connectors_panel.shared.as_ref()?["offered"] != true {
            return None;
        }
        let title = text_line(
            "Use the same tools across agents",
            13.,
            style::label_text(cx),
        );
        let info = "Add a service in Threadbear to use the same account across agents. Your existing connections keep working.";
        let controls = h_flex()
            .gap(px(8.))
            .child(self.shared_button(
                "choose",
                "",
                "Choose services",
                "Open Settings › Connectors",
                cx,
            ))
            .child(self.shared_button(
                "dismiss",
                "",
                "Skip",
                "Hide this suggestion. You can connect later in Settings.",
                cx,
            ));
        Some(
            v_flex()
                .gap(px(7.))
                .child(title)
                .child(text_line(info, 12., style::secondary_text(cx)))
                .child(controls)
                .into_any_element(),
        )
    }

    fn match_rows(&self, shared: &Value, cx: &Context<Self>) -> Vec<(AnyElement, AnyElement)> {
        let mut rows = Vec::new();
        let words = |title: String, detail: String| {
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(3.))
                .child(text_line(title, 13., style::label_text(cx)))
                .child(text_line(detail, 12., style::secondary_text(cx)))
                .into_any_element()
        };
        for m in items(shared, "matches") {
            let (title, action) = match_button(m);
            let effect = if action == "undo" {
                "New sessions use the Codex label list."
            } else {
                "Apply to keep the Codex list and hide the shared copy in new sessions."
            };
            rows.push((
                words(
                    format!("{} · Same account in Codex", field(m, "service")),
                    effect.to_owned(),
                ),
                self.shared_button(
                    action,
                    field(m, "id"),
                    title,
                    "Change which tools new sessions see for this account",
                    cx,
                ),
            ));
            rows.push((
                words(field(m, "action").into(), field(m, "evidence").into()),
                text_line(
                    if action == "undo" { "Codex" } else { "Both" },
                    12.,
                    style::secondary_text(cx),
                )
                .into_any_element(),
            ));
            rows.push((
                words(
                    "All other tools".into(),
                    "Attachment, draft and new mail tools stay as they are.".into(),
                ),
                text_line("Unchanged", 12., style::secondary_text(cx)).into_any_element(),
            ));
        }
        rows
    }
}
