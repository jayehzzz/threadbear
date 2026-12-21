// The Updates panel, a port of the Swift app's UpdatesPanel.swift: what's on
// its way for the app, the runner and the agent CLIs, with the one or two
// things Mike can do about each. The runner's side comes from hello's
// `updates` and then `runner.updates`; the CLIs from hello's `clis` (or
// `clis.list`) and then `clis.updated`. The words are threadbear_core::updates.
//
// The app's own update (app_update.rs) is its App section, and a right-click
// on the icon puts it in a popover beside it with Restart to Update, the quick
// way to take one (Swift's AppUpdatePopover).
use crate::a11y::A11yRole as _;
use crate::activity_panels::{
    button_row, panel_column, push_button, small_heading, system_orange, text_button, text_line,
    MenuLabel,
};
use crate::app::Threadbear;
use crate::{call, icons, now_ms, shell, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::new_thread::{Draft, NewThreadPicks};
use threadbear_core::updates::{self as rules, AppSide, CliStatus, RunnerUpdates};

/// The Updates panel's state in the app (`Threadbear::updates_panel`).
#[derive(Default)]
pub(crate) struct UpdatesPanelState {
    pub(crate) tour: crate::release_tour::TourState,
    /// The view the dock shows it in, made the first time it's drawn.
    pub(crate) view: Option<Entity<crate::activity_panels::PanelView>>,
    /// The runner's own update (protocol "Runner updates"); None from a
    /// runner that doesn't say.
    pub(crate) runner: Option<RunnerUpdates>,
    pub(crate) clis: Vec<CliStatus>,
    /// Some(false): a runner from before the CLIs' requests. None: not known
    /// yet (one that put none in its hello, before `clis.list` answers).
    pub(crate) clis_supported: Option<bool>,
    /// The buttons' calls on their way: "check", "update/<provider>",
    /// "policy/<provider>" (the Swift app's `BusyKey`s).
    pub(crate) busy: HashSet<String>,
    /// Bring Them In or Let's Discuss is starting its thread.
    pub(crate) bringing_in: bool,
    /// Port this on its way, by commit.
    pub(crate) porting: HashSet<String>,
    /// Update it is on its way to the runner (runner.reinstall), until
    /// its answer brings the runner's own word of it.
    pub(crate) reinstalling: bool,
    /// The icon's right-click popover is up, and its keyboard (Return
    /// restarts, Esc puts it away).
    pub(crate) popover: bool,
    popover_focus: Option<FocusHandle>,
    /// The From Mike cards' pictures, by address, fetched from the site
    /// the first time a card needs one and kept while the app runs.
    pictures: HashMap<String, Picture>,
}

enum Picture {
    Loading,
    Ready(Arc<Image>),
    Failed,
}

/// A card's picture from the What's new page, at most 4 MB, sniffed: a
/// page or anything that isn't a PNG, JPEG or WebP fails. Public addresses
/// only (composer_url's resolver), as for a dragged web picture.
fn fetch_picture(url: &str) -> Result<Image, String> {
    if !url.starts_with("https://") {
        return Err("not https".into());
    }
    #[cfg(target_os = "macos")]
    let resolver: crate::composer_url::PublicResolver = Default::default();
    #[cfg(target_os = "macos")]
    let agent = crate::composer_url::agent(resolver);
    // composer_url's address check is the Mac's (its interface list); the
    // address is the runner's, made from Mike's site, so elsewhere a plain one.
    #[cfg(not(target_os = "macos"))]
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .timeout_global(Some(std::time::Duration::from_secs(30)))
        .build()
        .into();
    let mut response = agent.get(url).call().map_err(|e| e.to_string())?;
    let data = response
        .body_mut()
        .with_config()
        .limit(4 * 1024 * 1024)
        .read_to_vec()
        .map_err(|e| e.to_string())?;
    let format = match image::guess_format(&data).map_err(|e| e.to_string())? {
        image::ImageFormat::Png => ImageFormat::Png,
        image::ImageFormat::Jpeg => ImageFormat::Jpeg,
        image::ImageFormat::WebP => ImageFormat::Webp,
        other => return Err(format!("{other:?} isn't a card picture")),
    };
    Ok(Image::from_bytes(format, data))
}

/// A card's picture is this tall; the cards share the panel's width.
const CARD_PICTURE: f32 = 78.;

impl Threadbear {
    // What the runner says.

    /// From hello: a runner since step 4 puts its CLIs there; an older one
    /// has none, and `clis.list` tells which.
    pub(crate) fn updates_from_hello(&mut self, hello: &Value) {
        let panel = &mut self.updates_panel;
        panel.clis = rules::decode_clis_with(&hello["clis"], &self.logins);
        panel.clis_supported = if panel.clis.is_empty() {
            None
        } else {
            Some(true)
        };
        panel.runner = RunnerUpdates::decode(&hello["updates"]);
        panel.busy.clear();
    }

    /// After hello, for a runner that didn't put its CLIs in it.
    pub(crate) fn load_clis(&mut self, cx: &mut Context<Self>) {
        if !self.updates_panel.clis.is_empty() {
            return;
        }
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "clis.list", json!({})).await;
            this.update(cx, |t, cx| {
                match res {
                    Ok(v) => {
                        t.updates_panel.clis = rules::decode_clis_with(&v["clis"], &t.logins);
                        t.updates_panel.clis_supported = Some(true);
                    }
                    Err(e) if e.code == -32601 => {
                        t.updates_panel.clis.clear();
                        t.updates_panel.clis_supported = Some(false);
                    }
                    Err(_) => {}
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// `clis.updated`: the latest list wins.
    pub(crate) fn clis_updated(&mut self, params: &Value) {
        self.updates_panel.clis = rules::decode_clis_with(&params["clis"], &self.logins);
        self.updates_panel.clis_supported = Some(true);
    }

    /// `runner.updates`: replaces the one from hello.
    pub(crate) fn runner_updates_changed(&mut self, params: &Value) {
        self.updates_panel.runner = RunnerUpdates::decode(&params["updates"]);
        // The first upstream check can start after hello, so refresh this
        // from runner.updates too (otherwise Updates from Mike goes missing).
        (self.upstream_on, self.upstream_checkout) = rules::upstream_following(&params["updates"]);
    }

    /// The app's own update (app_update.rs).
    fn app_side(&self) -> AppSide {
        self.app_update_side()
    }

    /// Something on its way for the runner or a CLI: the icon's grey dot.
    pub(crate) fn updates_quiet_dot(&self) -> bool {
        rules::quiet_dot(
            &self.app_side(),
            self.updates_panel.runner.as_ref(),
            &self.updates_panel.clis,
        )
    }

    /// The ring while the next version builds, green once it's ready.
    pub(crate) fn next_version(&self) -> rules::NextVersion {
        rules::next_version(&self.app_side(), self.updates_panel.runner.as_ref())
    }

    /// Something only Mike can do: the accent dot.
    pub(crate) fn updates_dot(&self) -> bool {
        rules::needs_you(&self.app_side(), self.updates_panel.runner.as_ref())
    }

    pub(crate) fn updates_tooltip(&self) -> String {
        rules::icon_tooltip(
            &self.app_side(),
            self.updates_panel.runner.as_ref(),
            &self.updates_panel.clis,
        )
    }

    // The buttons.

    /// A CLI call: the button spins until the runner takes it, and the list it
    /// answers with is the new one; progress comes through `clis.updated`.
    /// `undo` puts back a change shown before the answer (the policy).
    fn cli_call(
        &mut self,
        key: String,
        method: &'static str,
        params: Value,
        undo: Option<Box<dyn FnOnce(&mut Threadbear)>>,
        cx: &mut Context<Self>,
    ) {
        if !self.updates_panel.busy.insert(key.clone()) {
            return;
        }
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, method, params).await;
            this.update(cx, |t, cx| {
                t.updates_panel.busy.remove(&key);
                match res {
                    Ok(v) => {
                        t.updates_panel.clis = rules::decode_clis_with(&v["clis"], &t.logins);
                        t.updates_panel.clis_supported = Some(true);
                    }
                    Err(e) => {
                        if let Some(undo) = undo {
                            undo(t);
                        }
                        if e.code == -32601 {
                            t.updates_panel.clis_supported = Some(false);
                        } else {
                            t.show_error(e.message, cx);
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Check now: both CLIs looked at again.
    pub(crate) fn check_clis(&mut self, cx: &mut Context<Self>) {
        self.cli_call("check".into(), "clis.check", json!({}), None, cx);
    }

    /// Update, Update anyway (`force`, past a hold) or Go back (`version`).
    pub(crate) fn update_cli(
        &mut self,
        provider: &str,
        version: Option<String>,
        force: bool,
        cx: &mut Context<Self>,
    ) {
        let mut params = json!({ "provider": provider });
        if let Some(version) = version {
            params["version"] = json!(version);
        }
        if force {
            params["force"] = json!(true);
        }
        self.cli_call(
            format!("update/{provider}"),
            "clis.update",
            params,
            None,
            cx,
        );
    }

    /// The menu says the new setting at once, and goes back if it's refused.
    pub(crate) fn set_cli_policy(&mut self, provider: &str, policy: &str, cx: &mut Context<Self>) {
        let before = self
            .updates_panel
            .clis
            .iter()
            .find(|c| c.provider == provider)
            .map(|c| c.policy.clone());
        if let Some(cli) = self
            .updates_panel
            .clis
            .iter_mut()
            .find(|c| c.provider == provider)
        {
            cli.policy = policy.to_owned();
        }
        let (p, guess) = (provider.to_owned(), policy.to_owned());
        let undo: Box<dyn FnOnce(&mut Threadbear)> = Box::new(move |t| {
            if let (Some(before), Some(cli)) = (
                before,
                t.updates_panel.clis.iter_mut().find(|c| c.provider == p),
            ) {
                if cli.policy == guess {
                    cli.policy = before;
                }
            }
        });
        self.cli_call(
            format!("policy/{provider}"),
            "clis.setPolicy",
            json!({ "provider": provider, "policy": policy }),
            Some(undo),
            cx,
        );
    }

    /// Bring Them In, or Let's Discuss: a thread in the checkout the runner
    /// follows about Mike's newest release, that merges it, or talks it
    /// through first and changes nothing until he says
    /// (`bringInUpstream`). On the new-thread box's login or pool and model,
    /// with full access; it spins until the runner has made it, then opens.
    pub(crate) fn bring_in_upstream(
        &mut self,
        discuss: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.updates_panel.bringing_in || self.new_thread.creating {
            return;
        }
        let Some(upstream) = self
            .updates_panel
            .runner
            .as_ref()
            .and_then(|r| r.upstream.clone())
        else {
            return;
        };
        let Some(release) = upstream.release.clone() else {
            return;
        };
        let prompt = if discuss {
            rules::discuss_prompt(&release)
        } else {
            rules::bring_in_prompt(&release)
        };
        // This Mac's logins: the thread starts on this runner, whatever the
        // new-thread box has picked for another.
        let picks = if self.new_thread.picks.runner.is_some() {
            NewThreadPicks::default()
        } else {
            self.new_thread.picks.clone()
        };
        let home = std::env::var("HOME").unwrap_or_default();
        let draft = Draft {
            logins: &self.logins,
            picks: &picks,
            mem: &self.new_thread.prefs.remembered,
            home: &home,
            now_ms: now_ms(),
        };
        let mut params = draft.create_params(&prompt, vec![], false);
        if let Some(checkout) = upstream.checkout.as_deref().filter(|c| !c.is_empty()) {
            params["cwd"] = json!(checkout);
        }
        params["permissionMode"] = json!("full");
        params["title"] = json!(rules::bring_in_title(&release, discuss));
        self.updates_panel.bringing_in = true;
        cx.notify();
        let going = crate::call_action(self.client.clone(), "threads.create", params);
        cx.spawn_in(window, async move |this, cx| {
            let res = going.await;
            this.update_in(cx, |t, window, cx| {
                t.updates_panel.bringing_in = false;
                match res.map(|v| serde_json::from_value::<ThreadSummary>(v["thread"].clone())) {
                    Ok(Ok(thread)) if !thread.id.is_empty() => {
                        let id = thread.id.clone();
                        t.store_reply_summary(thread);
                        t.open(id, window, cx);
                    }
                    Ok(_) => {
                        t.show_error("The runner didn't say what thread it made.".to_owned(), cx)
                    }
                    Err(e) => t.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Update it (or Try again): the runner stages its LaunchAgent
    /// without stopping anything (protocol "Runner updates"). The button spins
    /// and takes no clicks from the press until the runner says where it's
    /// got to; an error puts it back, with the error.
    fn reinstall_runner(&mut self, cx: &mut Context<Self>) {
        if self.updates_panel.reinstalling {
            return;
        }
        self.updates_panel.reinstalling = true;
        cx.notify();
        let going = crate::call_action(self.client.clone(), "runner.reinstall", json!({}));
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |t, cx| {
                t.updates_panel.reinstalling = false;
                match res {
                    Ok(v) => {
                        if let Some(r) = t.updates_panel.runner.as_mut() {
                            r.reinstall = rules::Reinstall::decode(&v["reinstall"]);
                        }
                    }
                    // A runner from before Update it: it gets it with
                    // its next update from main, a few minutes after this app.
                    Err(e) if e.code == -32601 => t.show_error("This runner can't update Threadbear Runner yet. It can once it updates to main, in a few minutes; try again then.".to_owned(), cx),
                    Err(e) => t.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Port this: the runner starts a thread to rebuild that one change in
    /// this app (or names the one already on it), and it opens. The button
    /// spins and takes no clicks until then.
    fn port_swift_change(&mut self, commit: String, window: &mut Window, cx: &mut Context<Self>) {
        if !self.updates_panel.porting.insert(commit.clone()) {
            return;
        }
        cx.notify();
        let going = crate::call_action(
            self.client.clone(),
            "swiftChanges.port",
            json!({ "commit": commit }),
        );
        cx.spawn_in(window, async move |this, cx| {
            let res = going.await;
            this.update_in(cx, |t, window, cx| {
                t.updates_panel.porting.remove(&commit);
                match res {
                    Ok(v) => {
                        t.take_swift_changes(&v["swiftChanges"]);
                        // The thread itself, so it opens before the list's
                        // own word of it arrives (open goes nowhere for a
                        // thread it doesn't know; Windows lost that race).
                        if let Ok(thread) =
                            serde_json::from_value::<ThreadSummary>(v["thread"].clone())
                        {
                            if !thread.id.is_empty() && !t.threads.contains_key(&thread.id) {
                                t.threads
                                    .insert(thread.id.clone(), std::sync::Arc::new(thread));
                            }
                        }
                        match v["threadId"].as_str() {
                            Some(id) if !id.is_empty() => t.open(id.to_owned(), window, cx),
                            _ => t.show_error(
                                "The runner didn't say what thread it made.".to_owned(),
                                cx,
                            ),
                        }
                    }
                    Err(e) => t.show_error(e.message, cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Dismiss: off the list at once, back with the error if the runner
    /// refuses.
    fn dismiss_swift_change(&mut self, commit: String, cx: &mut Context<Self>) {
        let Some(runner) = self.updates_panel.runner.as_mut() else {
            return;
        };
        let before = runner.swift_changes.clone();
        runner.swift_changes.retain(|c| c.commit != commit);
        cx.notify();
        let going = crate::call_action(
            self.client.clone(),
            "swiftChanges.dismiss",
            json!({ "commit": commit }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |t, cx| {
                match res {
                    Ok(v) => t.take_swift_changes(&v["swiftChanges"]),
                    Err(e) => {
                        if let Some(r) = t.updates_panel.runner.as_mut() {
                            r.swift_changes = before;
                        }
                        t.show_error(e.message, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// A request's answer, ahead of the `runner.updates` that follows it.
    fn take_swift_changes(&mut self, v: &Value) {
        if let (Some(runner), true) = (self.updates_panel.runner.as_mut(), v.is_object()) {
            runner.swift_changes = RunnerUpdates::decode(&json!({ "swiftChanges": v }))
                .map(|u| u.swift_changes)
                .unwrap_or_default();
        }
    }

    // What it shows.

    /// A thread's title for a link to it, or the start of its id when it
    /// isn't listed here.
    pub(crate) fn thread_title(&self, id: &str) -> String {
        match self.threads.get(id) {
            Some(t) if !t.title.is_empty() => t.title.clone(),
            _ => id.chars().take(8).collect(),
        }
    }

    /// `UpdatesPanel`: a fork's own Swift changes when it has any, App,
    /// Runner, From Mike when there's a release to say anything about, and
    /// the CLIs.
    pub(crate) fn render_updates_panel(
        &mut self,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = style::label_text(cx);
        let line = |text: String| text_line(text, 12., fg).into_any_element();
        let app = self.render_app_update(cx);
        // A fork's own Swift changes, to rebuild here, first: the one part
        // that asks for something doing, and its buttons stay in reach in a
        // short window (GitHub's Mac, 1024x768, missed the second row's).
        let mut sections = Vec::new();
        let swift = self
            .updates_panel
            .runner
            .as_ref()
            .map(|r| r.swift_changes.clone())
            .unwrap_or_default();
        if !swift.is_empty() {
            sections.push(section(
                "Not in the new app yet",
                self.render_swift_changes(&swift, cx),
                cx,
            ));
        }
        let offers: Vec<_> = self
            .release_replay(cx)
            .into_iter()
            .chain(self.shared_offer(cx))
            .collect();
        if !offers.is_empty() {
            sections.push(section("What’s new", offers, cx));
        }
        sections.push(section("App", app, cx));
        sections.push(section("Runner", self.render_runner_updates(cx), cx));
        let upstream = self
            .updates_panel
            .runner
            .as_ref()
            .and_then(|r| r.upstream.clone());
        if let Some(text) = rules::upstream_line(upstream.as_ref()) {
            let mut content = vec![line(text)];
            if let Some(release) = upstream
                .as_ref()
                .filter(|u| u.available())
                .and_then(|u| u.release.clone())
            {
                content.extend(self.render_release(&release, cx));
            }
            sections.push(section("From Mike", content, cx));
        }
        // The CLIs' versions and whether they update by themselves. In Usage
        // until 28 Oct; they're updates, not room.
        sections.push(section("CLIs", vec![self.render_clis(cx)], cx));
        panel_column("updates-panel", 14., sections)
    }

    /// The Updates icon with its right-click popover (`onRightClick` and
    /// `AppUpdatePopover`): the app's update in a line, with Restart to Update
    /// once a new version is ready, or the log once a build failed. It
    /// follows the update as it goes, so one opened mid-build gets its
    /// button once the build is staged.
    pub(crate) fn with_update_popover(
        &mut self,
        icon: AnyElement,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let popover = self
            .updates_panel
            .popover
            .then(|| self.render_update_popover(window, cx));
        div()
            .id("rail-updates-wrap")
            .relative()
            .flex_none()
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|this, _: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    this.toggle_update_popover(window, cx);
                }),
            )
            .child(icon)
            .children(popover)
            .into_any_element()
    }

    pub(crate) fn toggle_update_popover(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let panel = &mut self.updates_panel;
        panel.popover = !panel.popover;
        if panel.popover {
            let focus = panel
                .popover_focus
                .get_or_insert_with(|| cx.focus_handle())
                .clone();
            window.focus(&focus, cx);
            crate::web_panels::keyboard_to_app(window);
        }
        cx.notify();
    }

    fn render_update_popover(
        &mut self,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let side = self.app_side();
        let staged = self
            .updater
            .staged
            .as_ref()
            .map(|s| s.short.clone())
            .filter(|_| side.staged.is_some());
        let secondary = style::secondary_text(cx);
        let line = h_flex()
            .gap(px(7.))
            .items_center()
            .when(side.building && side.staged.is_none(), |s| {
                s.child(
                    div().size(px(11.)).child(
                        crate::spinner::Spinner::new()
                            .icon(gpui_kit::assets::IconName::LoaderCircle)
                            .color(secondary)
                            .with_size(px(11.)),
                    ),
                )
            })
            .child(
                div()
                    .whitespace_nowrap()
                    .text_size(px(12.))
                    .text_color(style::label_text(cx))
                    .child(rules::popover_line(&side)),
            );
        let button = match &staged {
            // Return takes it, as the popover is there for this.
            Some(short) => Some(push_button(
                "updates-popover-restart",
                "Restart to Update",
                format!("Quit and reopen on {short}. Running threads carry on in the runner."),
                false,
                false,
                cx,
                |t, _, cx| {
                    t.updates_panel.popover = false;
                    t.restart_to_update(cx);
                },
            )),
            // A failed build isn't tried again until main moves, so the
            // quick way is building it again; the panel says why and has
            // the log. Not while a newer main builds: the line is about that.
            None if side.failed && !side.building => Some(push_button(
                "updates-popover-retry",
                "Try Again",
                "Build the app from main again now",
                false,
                false,
                cx,
                |t, _, cx| {
                    t.updates_panel.popover = false;
                    t.retry_update(cx);
                    cx.notify();
                },
            )),
            None => None,
        };
        let focus = self.updates_panel.popover_focus.clone();
        let (bg, border) = (cx.theme().popover, cx.theme().border);
        let body = v_flex()
            .id("updates-popover")
            .occlude()
            .p(px(14.))
            .gap(px(10.))
            .rounded(px(10.))
            .bg(bg)
            .border_1()
            .border_color(border)
            .shadow_lg()
            .when_some(focus, |s, f| s.track_focus(&f))
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, _, cx| {
                match ev.keystroke.key.as_str() {
                    "enter" if this.updater.staged.is_some() => {
                        this.updates_panel.popover = false;
                        this.restart_to_update(cx);
                    }
                    "escape" => {
                        this.updates_panel.popover = false;
                        cx.notify();
                    }
                    _ => {}
                }
            }))
            .on_mouse_down_out(cx.listener(|this, _: &MouseDownEvent, _, cx| {
                this.updates_panel.popover = false;
                cx.notify();
            }))
            .child(line)
            .children(button.map(|b| h_flex().child(b)))
            .child(self.left_bar_popover_foot(threadbear_core::left_bar::Button::Updates, cx));
        // Beside the button, whatever its width (it has its name under it in
        // a tall enough window), its foot level with the button's, kept in
        // the window.
        div()
            .absolute()
            .left_full()
            .ml(px(8.))
            .bottom_0()
            .child(
                deferred(
                    anchored()
                        .anchor(Anchor::BottomLeft)
                        .snap_to_window_with_margin(px(8.))
                        .child(body),
                )
                .with_priority(2),
            )
            .into_any_element()
    }

    /// The app's own update, as the Swift panel's App section: what's on its
    /// way, with Restart to Update once it's ready, or Try Again and the log once
    /// it failed.
    fn render_app_update(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let side = self.app_side();
        let mut out =
            vec![text_line(rules::app_line(&side), 12., style::label_text(cx)).into_any_element()];
        // The thread whose box holds it, to go and send or clear it there.
        if let (Some(threadbear_core::app_update::RestartWait::Held(_)), Some(id)) =
            (&side.wait, self.updater.hold_thread.clone())
        {
            let open = id.clone();
            out.push(text_button(
                SharedString::from(format!("updates-hold-{id}")),
                self.thread_title(&id),
                "Open the thread with the words still typed",
                12.,
                true,
                false,
                cx,
                move |t, window, cx| t.open(open.clone(), window, cx),
            ));
        }
        if side.staged.is_some() {
            out.push(h_flex().child(push_button("updates-restart", "Restart to Update", "Quit and reopen on the new version. Running threads carry on in the runner.", false, false, cx, |t, _, cx| t.restart_to_update(cx))).into_any_element());
        } else if side.failed {
            // Try Again turns as it's pressed and until that build ends (or
            // a newer main's, which the line is then about).
            out.push(
                h_flex()
                    .gap(px(6.))
                    .child(push_button(
                        "updates-retry",
                        "Try Again",
                        "Build the app from main again now",
                        false,
                        side.building,
                        cx,
                        |t, _, cx| t.retry_update(cx),
                    ))
                    .child(push_button(
                        "updates-log",
                        "Show the Log",
                        "Open the update build's log, to see why it failed",
                        false,
                        false,
                        cx,
                        |_, _, cx| crate::open_gate::open_own(&crate::app_update::log_path(), cx),
                    ))
                    .into_any_element(),
            );
        }
        out.extend(self.render_waiting_fixes(&side, cx));
        out
    }

    /// The threads waiting for the app to restart onto what they landed,
    /// each with which build has it (`FixPlace`), and opening it on a click.
    fn render_waiting_fixes(&mut self, side: &AppSide, cx: &mut Context<Self>) -> Vec<AnyElement> {
        use threadbear_core::updates::FixPlace;
        let fixes = self.waiting_fixes();
        if fixes.is_empty() {
            return Vec::new();
        }
        let (secondary, green) = (style::secondary_text(cx), style::tick_green(cx));
        let mut out = vec![small_heading("Threads waiting on this version", cx)
            .pt(px(4.))
            .into_any_element()];
        for (id, title, place) in fixes {
            let color = match place {
                FixPlace::Ready | FixPlace::InApp => green,
                _ => secondary,
            };
            let open = id.clone();
            out.push(
                h_flex()
                    .w_full()
                    .gap(px(8.))
                    .justify_between()
                    .child(text_button(
                        SharedString::from(format!("updates-waiting-{id}")),
                        title,
                        "Open this thread",
                        12.,
                        true,
                        false,
                        cx,
                        move |t, window, cx| t.open(open.clone(), window, cx),
                    ))
                    .child(
                        h_flex()
                            .flex_none()
                            .gap(px(4.))
                            .children((place == FixPlace::Building).then(|| {
                                crate::spinner::TurningArc::new(9., secondary).outside_threads()
                            }))
                            .child(text_line(rules::fix_label(place, side), 11., color)),
                    )
                    .into_any_element(),
            );
        }
        out
    }

    /// The waiting threads with their titles, by title.
    fn waiting_fixes(&self) -> Vec<(String, String, threadbear_core::updates::FixPlace)> {
        let mut fixes: Vec<_> = self
            .updater
            .fixes
            .iter()
            .map(|(id, place)| (id.clone(), self.thread_title(id), *place))
            .collect();
        fixes.sort_by(|a, b| a.1.cmp(&b.1));
        fixes
    }

    /// The runner's lines: not following main, its build, the threads still
    /// on the previous version (which open), and the LaunchAgent's command.
    fn render_runner_updates(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let fg = style::label_text(cx);
        let line = |text: String| text_line(text, 12., fg).into_any_element();
        let Some(runner) = self.updates_panel.runner.clone() else {
            return rules::runner_lines(None).into_iter().map(line).collect();
        };
        let (build, old, launcher) = (
            rules::build_line(&runner),
            rules::old_runners_line(&runner),
            rules::launcher_line(&runner),
        );
        let not_following = rules::follow_lines(&runner);
        let mut out = Vec::new();
        if build.is_none()
            && old.is_none()
            && launcher.is_none()
            && not_following.is_empty()
            && runner.web_runtime_problem.is_none()
            && runner.web_runtime_note.is_none()
        {
            out.push(line("The runner is up to date.".to_owned()));
        }
        out.extend(not_following.into_iter().map(line));
        out.extend(runner.web_runtime_problem.clone().map(line));
        out.extend(runner.web_runtime_note.clone().map(line));
        out.extend(build.map(line));
        if let Some(old) = old {
            out.push(line(old));
            for id in runner.old_runners.iter().flat_map(|o| o.threads.iter()) {
                let open = id.clone();
                out.push(text_button(
                    SharedString::from(format!("updates-old-{id}")),
                    self.thread_title(id),
                    "Open this thread",
                    12.,
                    true,
                    false,
                    cx,
                    move |t, window, cx| t.open(open.clone(), window, cx),
                ));
            }
        }
        if let Some(launcher) = launcher {
            out.push(line(launcher));
            let log = runner
                .reinstall
                .as_ref()
                .filter(|r| r.state == "failed")
                .and_then(|r| r.log_file.clone());
            if let Some((label, tip, on_its_way)) = rules::launcher_button(&runner) {
                let busy = on_its_way || self.updates_panel.reinstalling;
                out.push(
                    h_flex()
                        .gap(px(6.))
                        .child(push_button(
                            "updates-reinstall",
                            label,
                            tip,
                            false,
                            busy,
                            cx,
                            |t, _, cx| t.reinstall_runner(cx),
                        ))
                        .children(log.map(|file| {
                            push_button(
                                "updates-reinstall-log",
                                "Show the Log",
                                "Open the update's output, to see why it didn't work",
                                false,
                                false,
                                cx,
                                move |_, _, cx| {
                                    crate::open_gate::open_own(std::path::Path::new(&file), cx)
                                },
                            )
                        }))
                        .into_any_element(),
                );
            }
        }
        out
    }

    /// Mike's plain-words notes, or commit subjects from a release made
    /// before there were any, then Bring Them In and Let's Discuss.
    fn render_release(
        &mut self,
        release: &rules::Release,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut out = Vec::new();
        match rules::release_digest(release) {
            Some(digest) => out.extend(self.render_digest(&digest, cx)),
            None => out.extend(notes_lines(rules::release_lines(release), cx)),
        }
        let busy = self.updates_panel.bringing_in || self.new_thread.creating;
        let buttons = vec![
            push_button("updates-bring-in", "Bring Them In", "Start a thread that merges Mike's release into your main. It asks before it lands.", false, false, cx, |t, window, cx| t.bring_in_upstream(false, window, cx)),
            push_button("updates-discuss", "Let's Discuss", "Start a thread that talks the release through against your own changes first, and changes nothing until you say", false, false, cx, |t, window, cx| t.bring_in_upstream(true, window, cx)),
        ];
        // Both stay put and take no clicks while the thread is on its way.
        let row = button_row(buttons, busy, cx);
        out.push(if busy {
            div().opacity(0.5).child(row).into_any_element()
        } else {
            row
        });
        out
    }

    /// The What's new page's cards for the releases main doesn't have (Mike
    /// picked them over the notes as text, 17 Nov 2026): two to a row, each
    /// its picture and title, the rest of its words behind a tip, opening
    /// its release on the page; then how many changes of each kind with See
    /// all, the Important fixes in a line with theirs behind a tip, and the
    /// notes of a release the page has no entry for yet.
    fn render_digest(&mut self, d: &rules::Digest, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let (fg, secondary) = (style::label_text(cx), style::secondary_text(cx));
        let mut out = Vec::new();
        let mut cards: Vec<AnyElement> = Vec::new();
        for (i, (card, link)) in d.cards.iter().enumerate() {
            self.want_picture(&card.picture, cx);
            // A frame of its own holds the picture to the card's height
            // (an img's own size gave way to a tall picture's), and the whole
            // picture fits in it: a crop of a screenshot cut its words.
            let frame = div()
                .w_full()
                .h(px(CARD_PICTURE))
                .flex_none()
                .overflow_hidden()
                .bg(hsla(0., 0., 0., 0.25))
                .border_b_1()
                .border_color(style::hairline(cx));
            // Loading or failed: the card keeps its shape, and its title says what it is.
            let picture: AnyElement = match self.updates_panel.pictures.get(&card.picture) {
                Some(Picture::Ready(image)) => frame
                    .child(
                        img(ImageSource::Image(image.clone()))
                            .size_full()
                            .object_fit(ObjectFit::Contain),
                    )
                    .into_any_element(),
                _ => frame.into_any_element(),
            };
            let play = card.clip.then(|| {
                div()
                    .absolute()
                    .right(px(6.))
                    .top(px(CARD_PICTURE - 20.))
                    .px(px(5.))
                    .py(px(1.))
                    .rounded(px(8.))
                    .bg(hsla(0., 0., 0., 0.65))
                    .child(
                        icons::symbol("play")
                            .size(px(9.))
                            .text_color(hsla(0., 0., 1., 1.)),
                    )
            });
            let link = link.clone();
            let tip = if card.clip {
                format!("{}\nOpens the clip on the What's new page", card.text)
            } else {
                format!("{}\nOpens it on the What's new page", card.text)
            };
            cards.push(
                crate::highlights::tipped(
                    div()
                        .id(SharedString::from(format!("updates-card-{i}")))
                        .relative()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .rounded(px(7.))
                        .border_1()
                        .border_color(style::hairline(cx))
                        .bg(cx.theme().secondary)
                        .cursor_pointer()
                        .hover(|s| s.border_color(style::secondary_text(cx).opacity(0.5)))
                        .child(picture)
                        .children(play)
                        .child(
                            text_line(card.title.clone(), 11.5, fg)
                                .px(px(8.))
                                .py(px(5.))
                                .line_clamp(2),
                        ),
                    tip,
                )
                .on_click(move |_, _, cx| crate::files::open_web(&link, cx))
                .into_any_element(),
            );
        }
        let mut cards = cards.into_iter();
        loop {
            let row: Vec<AnyElement> = cards.by_ref().take(2).collect();
            if row.is_empty() {
                break;
            }
            // A last card on its own keeps half the width, as in a grid.
            let spacer = (row.len() == 1).then(|| div().flex_1().into_any_element());
            out.push(
                h_flex()
                    .gap(px(8.))
                    .items_start()
                    .children(row)
                    .children(spacer)
                    .into_any_element(),
            );
        }
        let page = d.page.clone();
        let more = if d.more > 0 {
            format!("See all, and {} more like these", d.more)
        } else {
            "See all".to_owned()
        };
        let counts = rules::digest_counts(d);
        out.push(
            h_flex()
                .gap(px(10.))
                .pt(px(2.))
                .when(!counts.is_empty(), |r| {
                    r.child(text_line(counts, 11., secondary))
                })
                .child(text_button(
                    "updates-changelog",
                    "See all",
                    format!("{more} on the What's new page"),
                    11.,
                    true,
                    false,
                    cx,
                    move |_, _, cx| crate::files::open_web(&page, cx),
                ))
                .into_any_element(),
        );
        if let Some(line) = rules::important_line(d.important.len()) {
            let whys = rules::important_tip(&d.important);
            out.push(
                crate::highlights::tipped(
                    div()
                        .id("updates-important")
                        .child(text_line(line, 11., system_orange(cx))),
                    whys,
                )
                .into_any_element(),
            );
        }
        out.extend(notes_lines(d.notes.clone(), cx));
        out
    }

    /// Fetches a card's picture once, off the main thread.
    pub(crate) fn release_picture(
        &mut self,
        url: &str,
        cx: &mut Context<Self>,
    ) -> Option<Arc<Image>> {
        self.want_picture(url, cx);
        match self.updates_panel.pictures.get(url)? {
            Picture::Ready(image) => Some(image.clone()),
            _ => None,
        }
    }

    fn want_picture(&mut self, url: &str, cx: &mut Context<Self>) {
        if self.updates_panel.pictures.contains_key(url) {
            return;
        }
        self.updates_panel
            .pictures
            .insert(url.to_owned(), Picture::Loading);
        let url = url.to_owned();
        cx.spawn(async move |this, cx| {
            let from = url.clone();
            let got = cx
                .background_executor()
                .spawn(async move { fetch_picture(&from) })
                .await;
            let _ = this.update(cx, |t, cx| {
                let picture = match got {
                    Ok(image) => Picture::Ready(Arc::new(image)),
                    Err(e) => {
                        use std::io::Write as _;
                        let _ = writeln!(
                            std::io::stderr(),
                            "threadbear: couldn't load a changelog picture {url}: {e}"
                        );
                        Picture::Failed
                    }
                };
                t.updates_panel.pictures.insert(url, picture);
                cx.notify();
            });
        })
        .detach();
    }

    /// Each change: its subject, when and what, and Port this and Dismiss,
    /// or a link to the thread already rebuilding it and Dismiss.
    fn render_swift_changes(
        &mut self,
        changes: &[rules::SwiftChange],
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let (fg, secondary) = (style::label_text(cx), style::secondary_text(cx));
        let mut out =
            vec![text_line(rules::swift_changes_line(changes.len()), 12., fg).into_any_element()];
        for c in changes {
            let commit = c.commit.clone();
            let mut row = v_flex()
                .gap(px(3.))
                .pt(px(2.))
                .child(text_line(c.subject.clone(), 12., fg).line_clamp(2))
                .child(text_line(rules::swift_change_detail(c), 11., secondary).truncate());
            let mut buttons = Vec::new();
            if let Some(id) = c.thread_id.clone() {
                let title = format!("Being rebuilt in {}", self.thread_title(&id));
                buttons.push(text_button(
                    SharedString::from(format!("updates-swift-open-{commit}")),
                    title,
                    "Open the thread rebuilding this change",
                    11.,
                    true,
                    false,
                    cx,
                    move |t, window, cx| t.open(id.clone(), window, cx),
                ));
            } else {
                let busy = self.updates_panel.porting.contains(&commit);
                let port = commit.clone();
                buttons.push(push_button(SharedString::from(format!("updates-swift-port-{commit}")), "Port this", "Start a thread that rebuilds this change in the new app. It asks before changing anything.", true, busy, cx, move |t, window, cx| t.port_swift_change(port.clone(), window, cx)));
            }
            let dismiss = commit.clone();
            buttons.push(push_button(
                SharedString::from(format!("updates-swift-dismiss-{commit}")),
                "Dismiss",
                "Leave this change out of the new app and off this list",
                true,
                false,
                cx,
                move |t, _, cx| t.dismiss_swift_change(dismiss.clone(), cx),
            ));
            row = row.child(button_row(buttons, false, cx));
            out.push(row.into_any_element());
        }
        out
    }

    /// `CliSection`: each CLI's row, then when the runner last looked and
    /// Check now.
    fn render_clis(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let (secondary, tertiary) = (style::secondary_text(cx), style::tertiary_label(cx));
        if self.updates_panel.clis_supported == Some(false)
            || (self.updates_panel.clis_supported.is_none() && self.updates_panel.clis.is_empty())
        {
            return text_line("The CLI versions need a newer runner.", 12., secondary)
                .into_any_element();
        }
        let mut column = v_flex().gap(px(12.));
        for cli in self.updates_panel.clis.clone() {
            column = column.child(self.render_cli_row(&cli, cx));
        }
        let checked = rules::checked_line(
            &self.updates_panel.clis,
            &threadbear_core::sidebar::local_now(),
        );
        let busy = self.updates_panel.busy.contains("check");
        column
            .child(
                h_flex()
                    .items_center()
                    .children(checked.map(|c| text_line(c, 11., tertiary)))
                    .child(div().flex_1())
                    .child(text_button(
                        "updates-check",
                        "Check now",
                        "Look for new versions of the CLIs now",
                        11.,
                        false,
                        busy,
                        cx,
                        |t, _, cx| t.check_clis(cx),
                    )),
            )
            .into_any_element()
    }

    /// `CliRow`: its version and Update (or Update anyway), what an update is
    /// doing, what a held one lacks, and whether updates install by
    /// themselves, with Go back for a kept version.
    fn render_cli_row(&mut self, cli: &CliStatus, cx: &mut Context<Self>) -> AnyElement {
        let (fg, secondary, tertiary) = (
            style::label_text(cx),
            style::secondary_text(cx),
            style::tertiary_label(cx),
        );
        let provider = cli.provider.clone();
        let updating = self
            .updates_panel
            .busy
            .contains(&format!("update/{provider}"));
        let title = rules::update_title(cli);
        // Its first line's baseline on the button's, as the Swift row's
        // `.firstTextBaseline` puts it.
        // Being looked into needs nothing from Mike, so it isn't orange.
        let status = text_line(
            rules::status_line(cli),
            12.,
            if cli.status == "held" && !rules::is_investigated(cli) {
                system_orange(cx)
            } else {
                fg
            },
        )
        .flex_1()
        .min_w_0()
        .when(title.is_some(), |s| s.mt(px(2.)));
        let mut top = h_flex().items_start().gap(px(6.)).child(status);
        if let Some(title) = title {
            let tip = if cli.can_update_now {
                "Ask it to update itself"
            } else if cli.status == "held" {
                "Install it even though the check held it back"
            } else {
                "Install the new version now"
            };
            let (p, force) = (provider.clone(), cli.status == "held");
            top = top.child(push_button(
                SharedString::from(format!("updates-update-{provider}")),
                title,
                tip,
                true,
                updating,
                cx,
                move |t, _, cx| t.update_cli(&p, None, force, cx),
            ));
        }
        let mut row = v_flex().gap(px(6.)).child(top);
        if let (true, Some(text)) = (rules::is_updating(cli), rules::banner_text(cli)) {
            row = row.child(text_line(text, 11., secondary));
        }
        if let Some(missing) = cli
            .hold
            .as_ref()
            .map(|h| &h.missing)
            .filter(|m| !m.is_empty())
        {
            row = row.child(
                text_line(format!("Missing: {}", missing.join(", ")), 11., tertiary).line_clamp(2),
            );
        }
        if let Some(id) = rules::hold_thread(cli) {
            let open = id.to_owned();
            let tip = if rules::is_investigated(cli) {
                "Open the thread looking into it"
            } else {
                "Open the thread that looked into it"
            };
            row = row.child(text_button(
                SharedString::from(format!("updates-hold-{provider}")),
                self.thread_title(id),
                tip,
                12.,
                true,
                false,
                cx,
                move |t, window, cx| t.open(open.clone(), window, cx),
            ));
        }
        if let Some(managed) = rules::managed_line(cli) {
            row = row.child(text_line(managed, 11., tertiary));
        }
        let mut bottom = h_flex().items_center().gap(px(8.));
        // A menu, not a segmented control: two rows of three buttons were
        // most of the popover's noise, and the choice is set once and left.
        if rules::has_policy(cli) {
            bottom = bottom.child(self.render_policy_menu(cli, cx));
        }
        bottom = bottom.child(div().flex_1());
        if let (Some(back), Some(previous)) =
            (rules::go_back_title(cli), cli.previous_version.clone())
        {
            let p = provider.clone();
            bottom = bottom.child(text_button(
                SharedString::from(format!("updates-back-{provider}")),
                back,
                "Go back to the version you had before the last update",
                11.,
                false,
                updating,
                cx,
                move |t, _, cx| t.update_cli(&p, Some(previous.clone()), false, cx),
            ));
        }
        row.child(bottom).into_any_element()
    }

    /// "Updates: Automatic", and the three choices with a tick on the one set.
    /// It already says the new one while the runner takes it, and takes no
    /// other choice meanwhile.
    fn render_policy_menu(&mut self, cli: &CliStatus, cx: &mut Context<Self>) -> AnyElement {
        let tip = "Whether new versions install by themselves";
        let provider = cli.provider.clone();
        let busy = self
            .updates_panel
            .busy
            .contains(&format!("policy/{provider}"));
        let current = cli.policy.clone();
        let app = cx.entity().downgrade();
        let words = format!("Updates: {}", rules::policy_title(&cli.policy));
        let tag = SharedString::from(format!("updates-policy-{}", cli.provider));
        let label_id = SharedString::from(format!("updates-policy-{provider}-label"));
        if busy {
            // Taking no other choice until the runner has this one.
            return div()
                .id(tag)
                .flex_none()
                .test_support()
                .a11y_role(Role::GenericContainer)
                .aria_label(tip)
                .tip(tip)
                .opacity(0.5)
                .child(MenuLabel::new(label_id, words, 11., style::label_text(cx)))
                .into_any_element();
        }
        let menu_label =
            MenuLabel::new(label_id.clone(), words.clone(), 11., style::label_text(cx));
        let inner = MenuLabel::new(label_id, words, 11., style::label_text(cx)).into_inner();
        crate::popup_host::dropdown_trigger(
            tag.clone(),
            tag,
            menu_label,
            inner,
            tip,
            px(180.),
            move |menu: PopupMenu, _, _, _| {
                let mut menu = menu;
                for policy in rules::POLICIES {
                    let (app, p) = (app.clone(), provider.clone());
                    let checked = current == policy;
                    let mut item = PopupMenuItem::new(rules::policy_title(policy))
                        .checked(checked)
                        .on_click(move |_, _, cx| {
                            app.update(cx, |t, cx| t.set_cli_policy(&p, policy, cx))
                                .ok();
                        });
                    // A real tick beside the icon: the tick used to be the
                    // icon, so it was hidden along with all of them.
                    if !checked {
                        item = item.icon(icons::symbol(rules::policy_symbol(policy)));
                    }
                    menu = menu.item(item);
                }
                menu
            },
        )
    }

    // For scripts and the specs.

    /// What the panel says, a line each, in the Swift app's dump shape.
    pub(crate) fn updates_dump(&self, cx: &App) -> Value {
        let mut lines = self.release_tour_lines();
        let swift = self
            .updates_panel
            .runner
            .as_ref()
            .map(|r| r.swift_changes.as_slice())
            .unwrap_or_default();
        if !swift.is_empty() {
            lines.push("# Not in the new app yet".to_owned());
            lines.push(rules::swift_changes_line(swift.len()));
            for c in swift {
                lines.push(format!(
                    "  {} ({})",
                    c.subject,
                    rules::swift_change_detail(c)
                ));
                lines.push(match &c.thread_id {
                    Some(id) => format!("  > Being rebuilt in {} [Dismiss]", self.thread_title(id)),
                    None if self.updates_panel.porting.contains(&c.commit) => {
                        "  [Port this: starting] [Dismiss]".to_owned()
                    }
                    None => "  [Port this] [Dismiss]".to_owned(),
                });
            }
        }
        let side = self.app_side();
        lines.extend(["# App".to_owned(), rules::app_line(&side)]);
        if let (Some(threadbear_core::app_update::RestartWait::Held(_)), Some(id)) =
            (&side.wait, &self.updater.hold_thread)
        {
            lines.push(format!("  > {}", self.thread_title(id)));
        }
        let fixes = self.waiting_fixes();
        if !fixes.is_empty() {
            lines.push("## Threads waiting on this version".to_owned());
            for (_, title, place) in fixes {
                lines.push(format!("  {title}: {}", rules::fix_label(place, &side)));
            }
        }
        lines.push("# Runner".to_owned());
        match &self.updates_panel.runner {
            Some(runner) => {
                let (build, old, launcher) = (
                    rules::build_line(runner),
                    rules::old_runners_line(runner),
                    rules::launcher_line(runner),
                );
                let not_following = rules::follow_lines(runner);
                if build.is_none()
                    && old.is_none()
                    && launcher.is_none()
                    && not_following.is_empty()
                    && runner.web_runtime_problem.is_none()
                    && runner.web_runtime_note.is_none()
                {
                    lines.push("The runner is up to date.".to_owned());
                }
                lines.extend(not_following);
                lines.extend(runner.web_runtime_problem.clone());
                lines.extend(runner.web_runtime_note.clone());
                lines.extend(build);
                if let Some(old) = old {
                    lines.push(old);
                    lines.extend(
                        runner
                            .old_runners
                            .iter()
                            .flat_map(|o| o.threads.iter())
                            .map(|id| format!("  > {}", self.thread_title(id))),
                    );
                }
                if let Some(launcher) = launcher {
                    lines.push(launcher);
                    if let Some((label, _, on_its_way)) = rules::launcher_button(runner) {
                        let busy = on_its_way || self.updates_panel.reinstalling;
                        lines.push(format!("  [{label}{}]", if busy { ": busy" } else { "" }));
                    }
                }
            }
            None => lines.extend(rules::runner_lines(None)),
        }
        let upstream = self
            .updates_panel
            .runner
            .as_ref()
            .and_then(|r| r.upstream.as_ref());
        if let Some(text) = rules::upstream_line(upstream) {
            lines.push("# From Mike".to_owned());
            lines.push(text);
            if let Some(release) = upstream
                .filter(|u| u.available())
                .and_then(|u| u.release.as_ref())
            {
                // The page's cards as "[card] <title> (clip) -> <link>", then
                // the counts and See all, the Important line, and any notes.
                let groups = match rules::release_digest(release) {
                    Some(d) => {
                        for (card, link) in &d.cards {
                            lines.push(format!(
                                "[card] {}{} -> {link}",
                                card.title,
                                if card.clip { " (clip)" } else { "" }
                            ));
                        }
                        lines.push(
                            format!("{} [See all -> {}]", rules::digest_counts(&d), d.page)
                                .trim_start()
                                .to_owned(),
                        );
                        if let Some(line) = rules::important_line(d.important.len()) {
                            lines.push(format!("{line} (tip: {})", d.important.join("; ")));
                        }
                        d.notes
                    }
                    None => rules::release_lines(release),
                };
                for (heading, group) in groups {
                    lines.extend(heading.map(|h| format!("## {h}")));
                    lines.extend(group.into_iter().map(|l| format!("  {l}")));
                }
                lines.push("[Bring Them In] [Let's Discuss]".to_owned());
            }
        }
        lines.push("# CLIs".to_owned());
        let clis = &self.updates_panel.clis;
        if self.updates_panel.clis_supported == Some(false)
            || (self.updates_panel.clis_supported.is_none() && clis.is_empty())
        {
            lines.push("The CLI versions need a newer runner.".to_owned());
        } else {
            for cli in clis {
                lines.push(rules::dump_line(cli));
                if let Some(missing) = cli
                    .hold
                    .as_ref()
                    .map(|h| &h.missing)
                    .filter(|m| !m.is_empty())
                {
                    lines.push(format!("  Missing: {}", missing.join(", ")));
                }
                if let Some(id) = rules::hold_thread(cli) {
                    lines.push(format!("  [{}]", self.thread_title(id)));
                }
                lines.extend(rules::managed_line(cli).map(|m| format!("  {m}")));
            }
            let checked = rules::checked_line(clis, &threadbear_core::sidebar::local_now());
            lines.push(
                checked.map_or_else(|| "[Check now]".to_owned(), |c| format!("{c} [Check now]")),
            );
        }
        json!({
            "shown": self.activity_panel_showing(shell::UPDATES, cx),
            "docked": self.dock.read(cx).layout().contains(shell::UPDATES),
            "lines": lines
        })
    }
}

/// Release notes as the section has always listed them: a day's heading
/// when there are several, then its lines.
fn notes_lines(groups: Vec<(Option<String>, Vec<String>)>, cx: &App) -> Vec<AnyElement> {
    let (fg, secondary) = (style::label_text(cx), style::secondary_text(cx));
    let mut out = Vec::new();
    for (heading, lines) in groups {
        if let Some(heading) = heading {
            out.push(
                text_line(heading, 11., fg)
                    .font_weight(FontWeight::MEDIUM)
                    .pt(px(2.))
                    .into_any_element(),
            );
        }
        out.extend(lines.into_iter().map(|l| {
            text_line(l, 11., secondary)
                .line_clamp(2)
                .into_any_element()
        }));
    }
    out
}

/// Small headings, as the Usage panel groups its logins (`section`).
fn section(title: &'static str, content: Vec<AnyElement>, cx: &App) -> AnyElement {
    v_flex()
        .gap(px(7.))
        .child(small_heading(title, cx))
        .children(content)
        .into_any_element()
}

/// The automation's `updates` (the Swift app's): `show` opens or closes the
/// panel; with nothing, whether the icon has its dot, its tooltip, and what
/// the panel says about the app and the runner. `preview` makes up the app's
/// own update first (`staged`, `building`, `settling`, `failed`, `waiting` or `none`), as
/// the Swift app's; this app has no right-click popover (`rightClick`).
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    // What a restart onto an update leaves for the next launch, put back as
    // that launch does (app_update.rs, `restore_after_update`): a scripted
    // app never restarts itself.
    // {"restartState": true}: what a restart onto an update would leave
    // for the next launch now (app_update.rs, `restore_state`).
    if cmd["restartState"].as_bool() == Some(true) {
        let state = app.update(cx, |t, cx| t.restore_state(false, cx));
        return Ok(json!(format!("ok {state}")));
    }
    if let Some(saved) = cmd.get("restore").filter(|v| v.is_object()) {
        app.update(cx, |t, cx| {
            // {"fresh": true}: as a new launch would be, with no thread's
            // place remembered and no thread kept loaded, so only what was
            // saved can put a thread back where it was.
            if cmd["fresh"].as_bool() == Some(true) {
                crate::rows::forget_scroll_memories();
                t.kept.retain(cx, |_| false);
            }
            t.settings.saved.update_restore = Some(saved.clone());
            t.restore_after_update(cx);
        });
        return Ok(json!("ok"));
    }
    if let Some(state) = cmd["preview"].as_str() {
        if ![
            "staged",
            "building",
            "queued",
            "settling",
            "failed",
            "waiting",
            "no-builder",
            "none",
        ]
        .contains(&state)
        {
            return Err(
                "preview is staged, building, queued, settling, failed, waiting, no-builder or none".into(),
            );
        }
        app.update(cx, |t, cx| t.preview_update(state, cx));
    }
    // Made-up threads waiting on the app, with where each one's fix is:
    // {"waiting": {"<thread id>": "in-app" | "ready" | "building" | "next" | "unknown"}}.
    if let Some(waiting) = cmd["waiting"].as_object() {
        use threadbear_core::updates::FixPlace;
        let mut fixes = Vec::new();
        for (id, place) in waiting {
            fixes.push((
                id.clone(),
                match place.as_str() {
                    Some("in-app") => FixPlace::InApp,
                    Some("ready") => FixPlace::Ready,
                    Some("building") => FixPlace::Building,
                    Some("next") => FixPlace::Next,
                    Some("unknown") => FixPlace::Unknown,
                    _ => {
                        return Err(
                            "waiting's places are in-app, ready, building, next or unknown".into(),
                        )
                    }
                },
            ));
        }
        app.update(cx, |t, cx| {
            t.updater.preview = true;
            t.updater.fixes = fixes;
            cx.notify();
        });
    }
    // {"rightClick": true}: the icon's right-click, which opens or closes
    // the popover; {"popover": false} closes it.
    if cmd["rightClick"].as_bool() == Some(true) {
        let shown = app.update(cx, |t, cx| {
            t.toggle_update_popover(window, cx);
            t.updates_panel.popover
        });
        return Ok(json!(format!(
            "ok popover {}",
            if shown { "shown" } else { "closed" }
        )));
    }
    if let Some(popover) = cmd["popover"].as_bool() {
        app.update(cx, |t, cx| {
            t.updates_panel.popover = popover;
            cx.notify();
        });
        return Ok(json!(format!(
            "ok popover {}",
            if popover { "shown" } else { "closed" }
        )));
    }
    if let Some(show) = cmd["show"].as_bool() {
        let shown = app.update(cx, |t, cx| {
            if t.activity_panel_showing(shell::UPDATES, cx) != show {
                t.toggle_under_threads(shell::UPDATES, cx);
            }
            t.activity_panel_showing(shell::UPDATES, cx)
        });
        return match (show, shown) {
            (false, _) => Ok(json!("ok closed")),
            (true, true) => Ok(json!("ok shown")),
            (true, false) => Err("the panel didn't open".into()),
        };
    }
    let t = app.read(cx);
    let side = t.app_side();
    let runner = t.updates_panel.runner.as_ref();
    let popover = format!(
        "popover: {}, {}",
        if t.updates_panel.popover {
            "shown"
        } else {
            "closed"
        },
        rules::popover_line(&side)
    );
    let mut lines = vec![
        format!("shown: {}", rules::shown(&side, runner)),
        format!("tip: {}", t.updates_tooltip().replace('\n', " / ")),
        popover,
        rules::app_line(&side),
    ];
    lines.extend(rules::runner_lines(runner));
    Ok(json!(format!(
        "ok {}",
        serde_json::to_string(&lines).unwrap_or_default()
    )))
}
