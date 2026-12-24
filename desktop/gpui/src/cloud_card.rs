// Setting Cloud up from the thread that wants it (docs/protocol/cloud-start.md,
// docs/cloud-runner.md). A thread for Cloud is held on this Mac while Cloud is
// set up, then while it starts there, with one card on its composer, as the
// token card and the limit box have: Connect Fly, who pays, whether it gets
// this Mac's Claude logins, and a spinner while it's made. Mike picked this in
// Dec 2026 (option A) over a setup page of its own. What the card says and its
// buttons are threadbear_core::cloud's; the calls they make are here, with
// what's known of Cloud for Runs on and Settings > Runners.
//
// Each click shows at once: a spinner in its button with the rest off until
// the runner has answered and said how Cloud is now. Every waiting thread's
// card is about the same Cloud, so they share how the setup's going; only
// what's asked for one thread (run here, try again, GitHub) is that thread's.
//
// Once it's on Cloud the runner deletes the thread here and names the new one
// (`thread.deleted`'s `movedTo`): `follow_moved` puts that in its place, its
// transcript read first so the pane never goes blank, and its message box
// handed over whole, with whatever was being typed.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::composer::Composer;
use crate::style::{self, px};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use threadbear_core::cloud::{self, Answer, Card, CloudRunner, CloudState, Mark, Picks, Press};
use threadbear_core::inbox::ThreadSummary;

/// How long the old thread stays up while the new one's transcript is read.
const FOLLOW_WAIT: Duration = Duration::from_secs(4);
/// How long it waits for the new one to be listed at all: the runner has it
/// by then, but its row comes by way of the backend.
const LISTED_WAIT: Duration = Duration::from_secs(30);

/// What the app knows of the owner's cloud runner (`Threadbear::cloud`).
#[derive(Default)]
pub(crate) struct Cloud {
    pub(crate) answer: Answer,
    pub(crate) picks: Picks,
    /// The setup's click the runner hasn't answered.
    pub(crate) busy: Option<Press>,
    /// What went wrong with the last one.
    pub(crate) error: Option<String>,
    /// The same for what's asked for one thread.
    threads: HashMap<String, ThreadAsk>,
    /// How many times `cloudRunner.changed` has come: an answer asked for
    /// before the last of them is older than what's shown.
    heard: u64,
    /// The new thread's pane, being read, by the id of the one it replaces.
    following: HashMap<String, Entity<ThreadPane>>,
}

#[derive(Clone, Default)]
struct ThreadAsk {
    busy: Option<Press>,
    error: Option<String>,
}

impl Threadbear {
    // ---- How Cloud is ----

    /// Asks how Cloud is: on connecting, as the new-thread page or Settings >
    /// Runners opens, and after each click. An error (the experiment's off,
    /// this isn't the main Mac, an older runner) is no Cloud to offer.
    pub(crate) fn load_cloud(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| Self::read_cloud(&this, cx).await)
            .detach();
    }

    async fn read_cloud(this: &WeakEntity<Self>, cx: &mut AsyncApp) {
        let Ok((client, heard)) = this.update(cx, |t, _| (t.client.clone(), t.cloud.heard)) else {
            return;
        };
        let res = crate::call(client, "cloudRunner.state", json!({})).await;
        this.update(cx, |t, cx| {
            let answer = match res {
                Ok(v) => CloudState::decode(&v).map(Answer::Known),
                // No word on it: the connection went, and it's asked again.
                Err(e)
                    if matches!(
                        e.code,
                        threadbear_client::runner::CLOSED
                            | threadbear_client::runner::NOT_CONNECTED
                            | threadbear_client::runner::TIMED_OUT
                    ) =>
                {
                    None
                }
                Err(e) => Some(Answer::Off(e.message)),
            };
            if let Some(answer) = answer.filter(|_| t.cloud.heard == heard) {
                t.set_cloud(answer, cx);
            }
        })
        .ok();
    }

    /// `cloudRunner.changed`.
    pub(crate) fn cloud_changed(&mut self, params: &Value, cx: &mut Context<Self>) {
        if let Some(state) = CloudState::decode(&params["state"]) {
            self.cloud.heard += 1;
            self.set_cloud(Answer::Known(state), cx);
        }
    }

    fn set_cloud(&mut self, answer: Answer, cx: &mut Context<Self>) {
        if self.cloud.answer == answer {
            return;
        }
        let offered = self.cloud_offered();
        self.cloud.answer = answer;
        let state = self.cloud.answer.state();
        // Who pays is asked again at the next sign-in.
        if !state.is_some_and(|s| matches!(s.fly, cloud::Fly::Choose { .. })) {
            self.cloud.picks.org = None;
            self.cloud.picks.org_settled = false;
        }
        // It got going after all: what went wrong before is over.
        if state
            .and_then(|s| s.runner.as_ref())
            .is_some_and(|r| r.being_made() || r.is_ready())
        {
            self.cloud.error = None;
        }
        if offered != self.cloud_offered() {
            // A draft on Cloud that's no longer offered goes back to the default.
            if offered && self.new_thread.picks.service.as_deref() == Some(cloud::CLOUD) {
                self.new_thread.picks.service = None;
                self.new_thread.picks.runner_picked = false;
            }
            self.apply_default_runner(cx);
        }
        cx.notify();
    }

    /// Runs on has Cloud: the runner says how it is.
    pub(crate) fn cloud_offered(&self) -> bool {
        self.cloud.answer.state().is_some()
    }

    /// The cloud runner as a machine in the lists, which Runs on leaves out
    /// while it has Cloud.
    fn cloud_runner_id(&self) -> Option<&str> {
        self.cloud
            .answer
            .state()?
            .runner
            .as_ref()
            .map(|r| r.runner_id.as_str())
    }

    /// The machines Runs on lists: the cloud runner isn't one of them while
    /// it's there as Cloud.
    pub(crate) fn runs_on_machines(&self) -> Vec<threadbear_core::remote::RemoteRunner> {
        let cloud = self.cloud_runner_id();
        self.remote
            .machines()
            .into_iter()
            .filter(|r| Some(r.id.as_str()) != cloud)
            .collect()
    }

    /// Runs on's lines after the machines, as (id, name, note): each virtual
    /// runner, then Cloud.
    pub(crate) fn runs_on_services(&self) -> Vec<(String, String, Option<&'static str>)> {
        let cloud = self.cloud.answer.state().map(|s| {
            (
                cloud::CLOUD.to_owned(),
                cloud::NAME.to_owned(),
                s.menu_note(),
            )
        });
        self.remote
            .services()
            .iter()
            .map(|s| (s.id.clone(), s.name.clone(), None))
            .chain(cloud)
            .collect()
    }

    /// The default runner and virtual runner, with the cloud runner's own id,
    /// starred as a machine before Cloud was offered, read as Cloud.
    pub(crate) fn runs_on_default(&self) -> (Option<String>, Option<String>) {
        let kept = &self.new_thread.prefs.remembered;
        match &kept.default_runner {
            Some(id) if self.cloud_runner_id() == Some(id) => (None, Some(cloud::CLOUD.to_owned())),
            runner => (runner.clone(), kept.default_service.clone()),
        }
    }

    // ---- The card ----

    /// The card of a thread waiting for Cloud.
    pub(crate) fn cloud_card_for(&self, thread_id: &str) -> Option<Card> {
        let thread = self.threads.get(thread_id)?;
        if thread.is_archived() {
            return None;
        }
        let start = thread.cloud_start.as_ref()?;
        Some(cloud::start_card(
            start,
            &self.cloud.answer,
            &self.cloud.picks,
        ))
    }

    /// The click under way on a thread's card, and what went wrong: its own,
    /// or the setup every waiting thread shares.
    fn cloud_card_ask(&self, thread_id: &str) -> (Option<Press>, Option<String>) {
        let own = self
            .cloud
            .threads
            .get(thread_id)
            .cloned()
            .unwrap_or_default();
        // The setup's belong to the setup's card, not to a start that failed.
        let setup = self
            .threads
            .get(thread_id)
            .and_then(|t| t.cloud_start.as_ref())
            .is_some_and(|s| s.step == "setup");
        let shared = |v: Option<Press>| v.filter(|_| setup);
        (
            own.busy.or_else(|| shared(self.cloud.busy.clone())),
            own.error
                .or_else(|| self.cloud.error.clone().filter(|_| setup)),
        )
    }

    /// Who pays: a row clicked.
    fn pick_cloud_org(&mut self, org: String, cx: &mut Context<Self>) {
        if self.cloud.busy.is_none() {
            self.cloud.picks.org = Some(org);
            cx.notify();
        }
    }

    /// A button on a waiting thread's card, or in Settings (no thread).
    /// Deleting Cloud asks first, in `window`.
    pub(crate) fn press_cloud(
        &mut self,
        thread: Option<&str>,
        press: Press,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Press::Remove(id) = press {
            return self.ask_to_delete_cloud(id, window, cx);
        }
        self.do_cloud(thread, press, cx);
    }

    pub(crate) fn do_cloud(&mut self, thread: Option<&str>, press: Press, cx: &mut Context<Self>) {
        let action = match &press {
            Press::Here => Some("here"),
            Press::Retry => Some("retry"),
            Press::GitHub => Some("github"),
            _ => None,
        };
        if let (Some(action), Some(id)) = (action, thread) {
            return self.start_cloud_action(id.to_owned(), press, action, cx);
        }
        let (method, params) = match &press {
            // These are the app's own: nothing to wait for.
            Press::OpenPage(url) | Press::Page(url) => return crate::files::open_web(url, cx),
            Press::CopyCode { code, url } => {
                cx.write_to_clipboard(ClipboardItem::new_string(code.clone()));
                return crate::files::open_web(url, cx);
            }
            Press::UseOrg(org) => {
                self.cloud.picks.org = Some(org.clone());
                self.cloud.picks.org_settled = true;
                self.cloud.error = None;
                return cx.notify();
            }
            Press::Back => {
                self.cloud.picks.org_settled = false;
                self.cloud.error = None;
                return cx.notify();
            }
            Press::Connect => ("cloudRunner.connect", json!({})),
            Press::Cancel => ("cloudRunner.cancel", json!({})),
            Press::Create { org, share } => {
                let mut params = json!({ "orgId": org });
                if *share {
                    params["shareLogins"] = json!(true);
                }
                ("cloudRunner.create", params)
            }
            Press::Remove(id) => ("cloudRunner.remove", json!({ "runnerId": id })),
            Press::Gone(id) => (
                "cloudRunner.remove",
                json!({ "runnerId": id, "gone": true }),
            ),
            Press::Here | Press::Retry | Press::GitHub => return,
        };
        if self.cloud.busy.is_some() {
            return;
        }
        self.cloud.busy = Some(press.clone());
        self.cloud.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = crate::call(client, method, params).await;
            this.update(cx, |t, cx| match &res {
                Ok(v) => {
                    // Its Fly sign-in is over, or Fly wouldn't end it.
                    if let Some(out) = v["flySignedOut"].as_bool() {
                        t.cloud.picks.fly_signed_in = !out;
                        if !out && press == Press::Cancel {
                            t.cloud.error = Some(cloud::STILL_SIGNED_IN.to_owned());
                        }
                    }
                    if let (Press::Connect, Some(url)) = (&press, v["url"].as_str()) {
                        crate::files::open_web(url, cx);
                    }
                }
                Err(e) => t.cloud.error = Some(e.message.clone()),
            })
            .ok();
            // The card goes on to its next step as the buttons come back.
            Self::read_cloud(&this, cx).await;
            this.update(cx, |t, cx| {
                t.cloud.busy = None;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// `threads.cloudStart`, for one thread.
    fn start_cloud_action(
        &mut self,
        id: String,
        press: Press,
        action: &'static str,
        cx: &mut Context<Self>,
    ) {
        let ask = self.cloud.threads.entry(id.clone()).or_default();
        if ask.busy.is_some() {
            return;
        }
        *ask = ThreadAsk {
            busy: Some(press),
            error: None,
        };
        cx.notify();
        let going = crate::call_action(
            self.client.clone(),
            "threads.cloudStart",
            json!({ "threadId": id, "action": action }),
        );
        cx.spawn(async move |this, cx| {
            let res = going.await;
            // The code is in Cloud's state, for every waiting thread.
            if action == "github" && res.is_ok() {
                Self::read_cloud(&this, cx).await;
            }
            this.update(cx, |t, cx| {
                match res {
                    Ok(v) => {
                        t.cloud.threads.remove(&id);
                        if let Some(summary) =
                            threadbear_core::wire::read::<ThreadSummary>(v["thread"].clone())
                                .filter(|s| s.id == id && t.threads.contains_key(&id))
                        {
                            t.store_reply_summary(summary);
                            t.notify_panes_summary(&id, cx);
                        }
                    }
                    Err(e) => {
                        t.cloud.threads.insert(
                            id,
                            ThreadAsk {
                                busy: None,
                                error: Some(e.message),
                            },
                        );
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Cancel and delete it, and Settings' Delete Cloud…: there's no going
    /// back, so it asks.
    fn ask_to_delete_cloud(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let runner = self
            .cloud
            .answer
            .state()
            .and_then(|s| s.runner.as_ref())
            .filter(|r| r.runner_id == id);
        let (title, text, ok) = cloud::delete_question(runner);
        let no = if runner.is_some_and(cloud::CloudRunner::being_made) {
            "Keep Going"
        } else {
            "Cancel"
        };
        let app = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (app, id) = (app.clone(), id.clone());
            alert
                .title(title)
                .description(text)
                .button_props(
                    DialogButtonProps::default()
                        .ok_text(ok)
                        .cancel_text(no)
                        .show_cancel(true),
                )
                .on_ok(move |_, _, cx| {
                    app.update(cx, |t, cx| t.do_cloud(None, Press::Remove(id.clone()), cx))
                        .ok();
                    true
                })
        });
    }

    /// The runner Settings > Runners has a Cloud section for. With the
    /// experiment off nothing says how it is, only that it's there: a
    /// machine still being paid for, by its id.
    pub(crate) fn cloud_for_settings(&self) -> Option<CloudRunner> {
        if let Some(state) = self.cloud.answer.state() {
            return state.runner.clone();
        }
        if matches!(self.cloud.answer, Answer::Asking) {
            return None;
        }
        let listed = self.remote.machines();
        let runner = listed.iter().find(|r| cloud::is_cloud_runner(&r.id))?;
        Some(CloudRunner {
            runner_id: runner.id.clone(),
            ..CloudRunner::default()
        })
    }

    // ---- Onto Cloud ----

    /// `thread.deleted` with `movedTo`: the thread goes on as that one. If
    /// it's open, the new one is read behind it and takes its place once
    /// there's something to show; if not, it's only dropped, any words in
    /// its box going with it.
    pub(crate) fn follow_moved(&mut self, from: String, to: String, cx: &mut Context<Self>) {
        self.cloud.threads.remove(&from);
        if self.follow_step(&from, &to, Duration::ZERO, cx) {
            return;
        }
        let since = Instant::now();
        cx.spawn(async move |this, cx| loop {
            cx.background_executor()
                .timer(Duration::from_millis(30))
                .await;
            let over = this.update(cx, |t, cx| t.follow_step(&from, &to, since.elapsed(), cx));
            if over.unwrap_or(true) {
                break;
            }
        })
        .detach();
    }

    /// One look at it: whether it's done with.
    fn follow_step(
        &mut self,
        from: &str,
        to: &str,
        waited: Duration,
        cx: &mut Context<Self>,
    ) -> bool {
        let in_main = self
            .pane
            .as_ref()
            .is_some_and(|p| p.read(cx).summary.id == from);
        let showing = in_main || self.has_thread_panel(from, cx);
        let Some(summary) = self.threads.get(to).cloned() else {
            if showing && waited < LISTED_WAIT {
                return false;
            }
            self.forget_thread(from, cx);
            return true;
        };
        if !showing {
            // Read for nothing, but read: kept for when it's opened.
            if let Some(pane) = self.cloud.following.remove(from) {
                if self.pane_for(to, cx).is_none() {
                    self.kept.keep(pane, cx);
                }
            }
            self.hand_over_box(from, to, cx);
            self.forget_thread(from, cx);
            return true;
        }
        // Its box is this one, handed over, unless it's been open already.
        let composer = self.composers.get(to).or(self.composers.get(from));
        let Some(composer) = composer.cloned() else {
            self.forget_thread(from, cx);
            return true;
        };
        // One pane to a thread (pane_cache.rs): a kept one is it.
        let had = (self.kept.take(to, cx)).or_else(|| self.cloud.following.get(from).cloned());
        let pane = had.unwrap_or_else(|| {
            let client = self.client.clone();
            cx.new(|cx| ThreadPane::new(client, ThreadSummary::clone(&summary), composer, cx))
        });
        self.cloud.following.insert(from.to_owned(), pane.clone());
        if !pane.read(cx).has_words() && waited < FOLLOW_WAIT {
            return false;
        }
        self.cloud.following.remove(from);
        self.hand_over_box(from, to, cx);
        let was = self.place();
        if self.has_thread_panel(from, cx) {
            self.swap_panel_pane(from, to, pane.clone(), cx);
        } else {
            self.pane_events = None;
            self.pane = None;
            self.selected = Some(to.to_owned());
        }
        if let Some(runner) = summary.runner_id.clone() {
            self.load_remote_logins(runner, cx);
        }
        if let Some(composer) = self.composers.get(to) {
            composer.update(cx, |c, cx| {
                c.attach(pane.downgrade());
                cx.notify();
            });
        }
        pane.update(cx, |p, cx| {
            p.summary_changed(&summary, cx);
            p.mark_seen();
        });
        if in_main {
            self.pane = Some(pane.clone());
            // A thread: link in it, opened once this update's over, as that
            // needs the window.
            self.pane_events = Some(cx.subscribe(
                &pane,
                |t, _, event: &crate::rows::OpenThreadRequest, cx| {
                    let (link, me, window) =
                        (event.0.clone(), cx.entity().downgrade(), t.main_window);
                    cx.defer(move |cx| {
                        window
                            .update(cx, |_, window, cx| {
                                me.update(cx, |t, cx| t.open_thread_link(&link, window, cx))
                                    .ok();
                            })
                            .ok();
                    });
                },
            ));
            self.note_navigation();
            self.history.drop_previous_if(&was);
        }
        self.forget_thread(from, cx);
        cx.notify();
        true
    }

    /// The box itself becomes the new thread's, so the words, the cursor and
    /// the keyboard stay as they are, and what's saved of it does too.
    fn hand_over_box(&mut self, from: &str, to: &str, cx: &mut Context<Self>) {
        crate::thread::let_go_queued(from, cx);
        self.move_saved_draft(from, to);
        let Some(composer) = self.composers.remove(from) else {
            return;
        };
        match self.composers.get(to) {
            // Opened there already, so it has a box: only the words go over,
            // after any it has.
            Some(there) => {
                let (text, images) = composer.read(cx).draft_for_saving(cx);
                if !text.trim().is_empty() || !images.is_empty() {
                    let draft = crate::composer::RestoreDraft::plain(text, images);
                    there.update(cx, |c, cx| c.restore_draft(draft, cx));
                }
            }
            None => {
                composer.update(cx, |c, _| c.thread_id = Some(to.to_owned()));
                self.composers.insert(to.to_owned(), composer);
            }
        }
        self.drafts_changed(cx);
    }
}

#[cfg(feature = "automation")]
impl Threadbear {
    /// The open thread's card as `dump` says it.
    pub(crate) fn cloud_card_dump(&self) -> Value {
        let Some((id, card)) = self
            .open_thread()
            .and_then(|t| Some((t.id.clone(), self.cloud_card_for(&t.id)?)))
        else {
            return Value::Null;
        };
        let (busy, error) = self.cloud_card_ask(&id);
        json!({
            "title": card.title,
            "text": card.text,
            "spinner": card.mark == Mark::Spinner,
            "orgs": card.orgs.iter().map(|o| format!(
                "{}{} - {}", if o.picked { "[x] " } else if o.can_pay { "[ ] " } else { "[-] " }, o.label, o.note
            )).collect::<Vec<_>>(),
            "code": card.code,
            "buttons": card.buttons.iter().map(|b| b.label.as_str()).collect::<Vec<_>>(),
            "busy": busy.and_then(|p| card.buttons.iter().find(|b| b.press == p).map(|b| b.label.clone()).or(Some(String::new()))),
            "error": error,
        })
    }

    /// `{"cmd":"cloud-card","press":"Connect Fly"}` presses one of the
    /// card's buttons as a click does, `org` picks who pays by its row, and
    /// `answer: true` says yes to the question before deleting Cloud (which
    /// a press on it only asks).
    pub(crate) fn cloud_card_command(
        &mut self,
        cmd: &Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let id = self.open_thread().map(|t| t.id.clone());
        let id = id.ok_or("no thread open")?;
        let card = self
            .cloud_card_for(&id)
            .ok_or("no cloud card on the open thread")?;
        if self.cloud_card_ask(&id).0.is_some() {
            return Err("the card is busy".to_owned());
        }
        if let Some(label) = cmd["org"].as_str() {
            let row = card
                .orgs
                .iter()
                .find(|o| o.label == label)
                .ok_or_else(|| format!("no organization {label:?}"))?;
            if !row.can_pay {
                return Err(format!("{label} can't pay"));
            }
            self.pick_cloud_org(row.id.clone(), cx);
            return Ok(());
        }
        let label = cmd["press"].as_str().unwrap_or("");
        let button = card
            .buttons
            .iter()
            .find(|b| b.label == label)
            .ok_or_else(|| format!("the card has no {label:?}"))?;
        match &button.press {
            Press::Remove(_) if cmd["answer"] == true => {
                self.do_cloud(Some(&id), button.press.clone(), cx)
            }
            press => self.press_cloud(Some(&id), press.clone(), window, cx),
        }
        Ok(())
    }
}

impl Composer {
    /// The card, at the top of the box over a line, as the limit box is.
    pub(crate) fn render_cloud_card(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let thread_id = self.thread_id.clone()?;
        let app = self.app.upgrade()?;
        let (card, (busy, error)) = {
            let t = app.read(cx);
            (t.cloud_card_for(&thread_id)?, t.cloud_card_ask(&thread_id))
        };
        let secondary = style::secondary_text(cx);
        let mark = match card.mark {
            Mark::Spinner => crate::spinner::Spinner::new()
                .color(secondary)
                .with_size(px(13.))
                .into_any_element(),
            Mark::Cloud => crate::icons::symbol(crate::icons::VIRTUAL_RUNNER)
                .with_size(px(14.))
                .text_color(style::accent(cx))
                .into_any_element(),
            Mark::Trouble => crate::icons::symbol("exclamationmark.triangle")
                .with_size(px(13.))
                .text_color(style::needs_you(cx))
                .into_any_element(),
        };
        let mut body = v_flex().flex_1().min_w_0().gap(px(8.)).child(
            v_flex()
                .gap(px(3.))
                .child(
                    div()
                        .id("cloud-card-title")
                        .text_color(style::label_text(cx))
                        .font_weight(FontWeight::SEMIBOLD)
                        .tip("This thread is waiting to start on Cloud")
                        .child(card.title.clone()),
                )
                .when(!card.text.is_empty(), |s| {
                    s.child(div().text_color(secondary).child(card.text.clone()))
                }),
        );
        if !card.orgs.is_empty() {
            body = body.child(self.render_cloud_orgs(&card, busy.is_some(), cx));
        }
        if let Some(code) = &card.code {
            body = body.child(
                h_flex().child(
                    div()
                        .id("cloud-code")
                        .test_support()
                        .a11y_role(Role::GenericContainer)
                        .aria_label(code.clone())
                        .px(px(12.))
                        .py(px(7.))
                        .rounded(px(7.))
                        .border_1()
                        .border_color(style::hairline(cx))
                        .font_family(cx.theme().mono_font_family.clone())
                        .text_size(px(20.))
                        .line_height(px(26.))
                        .text_color(style::label_text(cx))
                        .tip("GitHub's one-time code for Cloud")
                        .child(code.clone()),
                ),
            );
        }
        if !card.buttons.is_empty() {
            body = body.child(self.render_cloud_buttons(&card, &thread_id, busy.as_ref()));
        }
        if let Some(error) = error {
            body = body.child(
                div()
                    .id("cloud-error")
                    .text_color(cx.theme().danger)
                    .tip(error.clone())
                    .child(error),
            );
        }
        let column = h_flex()
            .id("cloud-card")
            .w_full()
            .items_start()
            .gap(px(8.))
            .px(px(style::COMPOSER_PADDING))
            .pt(px(10.))
            .pb(px(10.))
            .text_size(px(style::size::LABEL))
            .line_height(px(16.))
            .child(
                div()
                    .flex_none()
                    .w(px(14.))
                    .h(px(16.))
                    .flex()
                    .items_center()
                    .child(mark),
            )
            .child(body);
        Some(
            v_flex()
                .w_full()
                .child(column)
                .child(div().w_full().h(gpui_kit::px(1.)).bg(style::hairline(cx)))
                .into_any_element(),
        )
    }

    /// Who pays: a radio row each, the ones with no card on file off.
    fn render_cloud_orgs(&self, card: &Card, busy: bool, cx: &App) -> AnyElement {
        let mut rows = v_flex()
            .id("cloud-orgs")
            .a11y_role(Role::RadioGroup)
            .aria_label("Who pays for Cloud")
            .gap(px(6.));
        for org in &card.orgs {
            let tip = if org.can_pay {
                format!("{} pays Fly for Cloud", org.label)
            } else {
                format!("{} has no card on Fly yet", org.label)
            };
            let on = org.can_pay && !busy;
            let (app, id) = (self.app.clone(), org.id.clone());
            rows = rows.child(
                h_flex()
                    .id(SharedString::from(format!("cloud-org-{}", org.id)))
                    .test_support()
                    .role(Role::RadioButton)
                    .aria_label(org.label.clone())
                    .aria_selected(org.picked)
                    .w_full()
                    .gap(px(9.))
                    .px(px(10.))
                    .py(px(7.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(if org.picked {
                        style::accent(cx)
                    } else {
                        style::hairline(cx)
                    })
                    .when(!org.can_pay, |s| s.opacity(0.5))
                    .child(crate::composer_card::radio_circle(org.picked, cx))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_color(style::label_text(cx))
                            .child(org.label.clone()),
                    )
                    .child(
                        div()
                            .flex_none()
                            .text_color(style::secondary_text(cx))
                            .child(org.note),
                    )
                    .tip(tip)
                    .when(on, |s| {
                        s.cursor_pointer()
                            .hover(|s| s.bg(style::chip_hover_fill(cx)))
                            .on_click(move |_, _, cx| {
                                app.update(cx, |t, cx| t.pick_cloud_org(id.clone(), cx))
                                    .ok();
                            })
                    }),
            );
        }
        rows.into_any_element()
    }

    fn render_cloud_buttons(
        &self,
        card: &Card,
        thread_id: &str,
        busy: Option<&Press>,
    ) -> AnyElement {
        use gpui_kit::component::button::{Button, ButtonVariants as _};
        use gpui_kit::component::Disableable as _;
        let mut row = h_flex().flex_wrap().gap(px(8.)).items_center();
        for (ix, b) in card.buttons.iter().enumerate() {
            let (app, thread, press) = (self.app.clone(), thread_id.to_owned(), b.press.clone());
            row = row.child(
                div()
                    .id(("cloud-press", ix))
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label(b.tip.clone())
                    .child(
                        Button::new(("cloud-press-button", ix))
                            .label(b.label.clone())
                            .small()
                            .map(|s| {
                                if b.primary {
                                    s.primary()
                                } else {
                                    s.secondary()
                                }
                            })
                            // The kit turns only an icon into its spinner.
                            .when(busy == Some(&b.press), |s| {
                                s.icon(gpui_kit::assets::IconName::LoaderCircle)
                            })
                            .loading(busy == Some(&b.press))
                            .disabled(busy.is_some())
                            .tooltip(b.tip.clone())
                            .on_click(move |_, window, cx| {
                                app.update(cx, |t, cx| {
                                    t.press_cloud(Some(&thread), press.clone(), window, cx)
                                })
                                .ok();
                            }),
                    ),
            );
        }
        row.into_any_element()
    }
}
