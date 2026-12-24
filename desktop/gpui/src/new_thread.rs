// The new-thread page: DetailView.swift's ComposerPlacement, NewThreadHeading,
// NewThreadNote, NewThreadProjectChip and AccountRoomCard, and the new-thread
// half of AppModel's send path. The box is the same Composer a thread has, with
// no thread behind it (`Composer::thread_id` None); what it's set to lives here
// as `NewThreadState`, and what those settings work out to (which pool and
// login, the words under the box) is in threadbear_core::new_thread.
use crate::app::Threadbear;
use crate::composer::Composer;
use crate::prefs::{self, Prefs};
use crate::style::{self, size};
use crate::{call, icons, now_ms};
use gpui_kit::assets::IconName;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// Shadows gpui's px, so sizes here follow the app's zoom (style.rs).
use crate::style::px;
use crate::tips::Tip as _;
use serde_json::{json, Value};
use threadbear_client::runner::RpcError;
use threadbear_core::cloud;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::logins::RunnerLogins;
use threadbear_core::new_thread::{
    self as draft_rules, Draft, NewThreadPicks, PoolRoomGroup, RoomCard,
};
use threadbear_core::new_thread_stats::NewThreadStatsPrefs;
use threadbear_core::reducer::ImageRef;

/// Below this pane width the pool list and chart controls each get one row.
pub(crate) const FULL_PAGE_WIDTH: f32 = 900.;

/// Everything about the new thread being written; the app holds one.
pub(crate) struct NewThreadState {
    /// Linked only once a staged task draft is successfully sent.
    pub(crate) task: Option<(String, String)>,
    /// The page's message box, made the first time the page shows.
    pub(crate) composer: Option<Entity<Composer>>,
    pub(crate) picks: NewThreadPicks,
    pub(crate) prefs: Prefs,
    /// A `threads.create` from the box hasn't come back: its words stay,
    /// greyed and locked, with a spinner for Send (AppModel.creatingThread).
    pub(crate) creating: bool,
    pub(crate) error: Option<String>,
    /// The chosen runner can't be reached, or hasn't said what logins it has.
    pub(crate) runner_problem: Option<String>,
    /// The box should take the cursor at the next render (⌘N, or the button).
    pub(crate) focus_pending: bool,
    /// The settings last sent to `threads.warm`, and the id the runner gave
    /// for them (docs/protocol/connection.md, "Warm start"): sent back with
    /// `threads.create` while the box still has those settings.
    pub(crate) warm_asked: Option<Value>,
    pub(crate) warm: Option<(Value, String)>,
    /// The whole pane in unzoomed points, even when the chart is closed.
    pub(crate) pane_width: f32,
    pub(crate) page_scroll: ScrollHandle,
    /// Reveal on focus or edit, leaving manual page scrolling alone in between.
    pub(crate) reveal_caret: bool,
    pub(crate) stats: crate::new_thread_stats::NewThreadStatsState,
}

impl NewThreadState {
    pub(crate) fn new(saved_stats: Option<NewThreadStatsPrefs>) -> Self {
        NewThreadState {
            composer: None,
            task: None,
            picks: NewThreadPicks::default(),
            prefs: prefs::load(),
            creating: false,
            error: None,
            runner_problem: None,
            focus_pending: false,
            warm_asked: None,
            warm: None,
            pane_width: style::MAX_CONTENT_WIDTH,
            page_scroll: ScrollHandle::new(),
            reveal_caret: false,
            stats: crate::new_thread_stats::NewThreadStatsState::new(saved_stats),
        }
    }

    pub(crate) fn is_compact(&self) -> bool {
        self.pane_width < FULL_PAGE_WIDTH
    }

    /// Saved when something that sticks changes (a model, a login used, the
    /// default runner).
    pub(crate) fn save(&self) {
        prefs::save(&self.prefs);
    }
}

fn home_dir() -> String {
    std::env::var("HOME").unwrap_or_default()
}

impl Threadbear {
    /// `newThreadLogins`: this Mac's, or the chosen runner's once it has said
    /// what logins it has (nil until then).
    pub(crate) fn new_thread_logins(&self) -> Option<&RunnerLogins> {
        match &self.new_thread.picks.runner {
            None => Some(&self.logins),
            Some(runner) => self.remote.logins.get(runner),
        }
    }

    /// `draftLogins`: the same, or nothing yet for a runner that hasn't said.
    pub(crate) fn draft_logins(&self) -> RunnerLogins {
        self.new_thread_logins().cloned().unwrap_or_default()
    }

    pub(crate) fn with_draft<R>(
        &self,
        logins: &RunnerLogins,
        f: impl FnOnce(&Draft<'_>) -> R,
    ) -> R {
        let home = home_dir();
        let draft = Draft {
            logins,
            picks: &self.new_thread.picks,
            mem: &self.new_thread.prefs.remembered,
            home: &home,
            now_ms: now_ms(),
        };
        f(&draft)
    }

    /// What `threads.warm` is asked for: the new thread's settings as
    /// `threads.create` would send them, without the words. None for a thread
    /// that starts on another runner or a virtual one, or while disconnected.
    fn warm_params(&self) -> Option<Value> {
        if self.new_thread.picks.runner.is_some()
            || self.new_thread.picks.service.is_some()
            || !self.connected()
        {
            return None;
        }
        let logins = self.draft_logins();
        let mut params = self.with_draft(&logins, |d| d.create_params("", Vec::new(), false));
        if let Some(map) = params.as_object_mut() {
            map.remove("text");
            map.remove("images");
        }
        if let Some(project) = &self.new_thread.picks.project {
            params["projectIds"] = json!([project]);
        }
        Some(params)
    }

    /// Asks the runner to start the new thread's CLI now, while its first
    /// message is written (docs/protocol/connection.md, "Warm start"), unless it was
    /// already asked for these settings. On ⌘N or the button, and as the box
    /// changes, so a folder or model picked after opening gets its own.
    pub(crate) fn warm_new_thread(&mut self, cx: &mut Context<Self>) {
        let Some(params) = self.warm_params() else {
            return;
        };
        if self.new_thread.warm_asked.as_ref() == Some(&params) {
            return;
        }
        self.new_thread.warm_asked = Some(params.clone());
        self.new_thread.warm = None;
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "threads.warm", params.clone()).await;
            let id = res
                .ok()
                .and_then(|v| v["warmId"].as_str().map(str::to_owned));
            this.update(cx, |this, _| {
                // Only for the settings still asked for.
                if this.new_thread.warm_asked.as_ref() == Some(&params) {
                    this.new_thread.warm = id.map(|id| (params, id));
                }
            })
            .ok();
        })
        .detach();
    }

    /// The box's chips read the draft through a `ThreadSummary`, as a
    /// thread's do; only the fields the chips look at matter.
    pub(crate) fn draft_summary(&self) -> ThreadSummary {
        let logins = self.draft_logins();
        self.with_draft(&logins, |d| {
            let provider = d.provider();
            ThreadSummary {
                account_id: d.account_id(),
                provider: provider.clone(),
                pool_id: d.pool_id(),
                model: self
                    .new_thread
                    .prefs
                    .remembered
                    .last_models
                    .get(&provider)
                    .cloned(),
                effort: self.new_thread.prefs.remembered.effort_for(&provider),
                permission_mode: d.permission(),
                cwd: d.cwd(),
                ..Default::default()
            }
        })
    }

    pub(crate) fn ensure_new_composer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<Composer> {
        if let Some(composer) = &self.new_thread.composer {
            return composer.clone();
        }
        let client = self.client.clone();
        let app = cx.entity().downgrade();
        let composer = cx.new(|cx| Composer::new(None, client, app, window, cx));
        self.new_thread.composer = Some(composer.clone());
        self.restore_saved_draft(crate::drafts::NEW_THREAD, &composer, cx);
        composer
    }

    // ---- Sending ----

    /// The new-thread half of `AppModel.send` (and `sendNewThread` when
    /// another runner is chosen): the words stay in the box, greyed, with a
    /// spinner for Send until the runner has made the thread; then it opens.
    /// While disconnected nothing is touched at all.
    pub(crate) fn send_new_thread(
        &mut self,
        text: String,
        images: Vec<ImageRef>,
        stored: String,
        send_once: Option<crate::composer_send::SendOnce>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.new_thread.creating {
            return;
        }
        if !self.can_act() {
            self.new_thread.error = Some(
                "Not connected to the runner, so that wasn't sent. It's still in the box."
                    .to_owned(),
            );
            cx.notify();
            return;
        }
        // A draft staged from a task links to it only while its chip is
        // still in the words: taking the chip out unlinks it.
        if self
            .new_thread
            .task
            .as_ref()
            .is_some_and(|(id, _)| !text.contains(&format!("(task:{id})")))
        {
            self.new_thread.task = None;
        }
        let logins = self.draft_logins();
        let runner = self.new_thread.picks.runner.clone();
        let logins_known = runner.is_none()
            || self
                .remote
                .logins
                .contains_key(runner.as_deref().unwrap_or(""));
        let image_json: Vec<Value> = images.iter().map(crate::composer::image_ref_json).collect();
        let mut params = self.with_draft(&logins, |d| {
            d.create_params(&text, image_json, !logins_known)
        });
        if let Some(choice) = send_once {
            choice.apply_to(&mut params);
        }
        if let Some(runner) = &runner {
            params["runnerId"] = json!(runner);
        }
        // A virtual runner: the folder and login are this Mac's, and the
        // runner here starts the thread there (Virtual runners, "Starting
        // from the Mac"); the box's runner comes back as the thread's.
        let service = self
            .new_thread
            .picks
            .service
            .clone()
            .filter(|_| runner.is_none());
        // Cloud, set up or not: a thread here that waits to start there
        // (cloud_card.rs).
        match service.as_deref() {
            Some(cloud::CLOUD) => params["cloud"] = json!(true),
            Some(service) => params["serviceId"] = json!(service),
            None => {}
        }
        // Its first message goes in the queue, not the transcript.
        let held = (service.as_deref() == Some(cloud::CLOUD)).then(|| {
            (
                params["text"].as_str().unwrap_or("").to_owned(),
                images.clone(),
            )
        });
        let project = self
            .new_thread
            .picks
            .project
            .clone()
            .filter(|p| self.sidebar.projects.iter().any(|known| &known.id == p));
        if let Some(project) = &project {
            params["projectIds"] = json!([project]);
        }
        // The CLI started for this draft, while its settings are the ones it
        // was started with (warm start). Used once either way.
        let warm = self.new_thread.warm.take();
        self.new_thread.warm_asked = None;
        if let (Some((warmed, id)), Some(now)) = (warm, self.warm_params()) {
            if warmed == now {
                params["warmId"] = json!(id);
            }
        }
        let account = self.with_draft(&logins, |d| d.account_id());
        let used_pool = params.get("poolId").is_some();
        self.new_thread.creating = true;
        self.new_thread.error = None;
        crate::activity::sent(None, images.len(), 0, false);
        cx.notify();
        let going = crate::call_action(self.client.clone(), "threads.create", params);
        let runner_name = runner
            .as_deref()
            .map(|id| self.runner_name_of(id))
            .or_else(|| service.as_deref().map(|id| self.service_name_of(id)));
        cx.spawn_in(window, async move |this, cx| {
            let res = going.await;
            // On a virtual runner, the thread is its box's runner's.
            let runner = runner.or_else(|| {
                service.and_then(|_| {
                    res.as_ref()
                        .ok()
                        .and_then(|v| v["thread"]["runnerId"].as_str())
                        .filter(|id| !id.is_empty())
                        .map(str::to_owned)
                })
            });
            this.update_in(cx, |this, window, cx| {
                if let (Some((text, images)), Ok(v)) = (held, &res) {
                    let thread = &v["thread"];
                    if let (Some(id), true) =
                        (thread["id"].as_str(), thread["cloudStart"].is_object())
                    {
                        crate::thread::held_for_cloud(id, &text, images, cx);
                    }
                }
                this.finish_new_thread(
                    res,
                    stored,
                    runner,
                    runner_name,
                    account,
                    used_pool,
                    window,
                    cx,
                )
            })
            .ok();
        })
        .detach();
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    fn finish_new_thread(
        &mut self,
        res: Result<Value, RpcError>,
        stored: String,
        runner: Option<String>,
        runner_name: Option<String>,
        account: String,
        used_pool: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.new_thread.creating = false;
        let thread = match res {
            Ok(value) => serde_json::from_value::<ThreadSummary>(value["thread"].clone())
                .ok()
                .filter(|t| !t.id.is_empty()),
            Err(e) => {
                // The draft never left the box.
                self.new_thread.error = Some(match &runner_name {
                    Some(name) => format!("Couldn't start it on {name}. {}", e.message),
                    None => e.message,
                });
                cx.notify();
                return;
            }
        };
        let Some(mut thread) = thread else {
            self.new_thread.error = Some("The runner didn't say what it made.".to_owned());
            cx.notify();
            return;
        };
        if let Some((id, _)) = self.new_thread.task.take() {
            self.link_sent_task(id, &thread.id, cx);
        }
        // Only what was sent goes; the box was locked meanwhile.
        if let Some(composer) = self.new_thread.composer.clone() {
            composer.update(cx, |c, cx| c.clear_sent_draft(&stored, window, cx));
        }
        // In a pool the runner picked the login; that's the one that counts
        // as used. A thread started on another runner doesn't move this
        // Mac's last login (`sendNewThread` doesn't remember one).
        if runner.is_none() {
            let used: &str = if used_pool {
                &thread.account_id
            } else {
                &account
            };
            let provider = self
                .logins
                .account(used)
                .map_or("claude", |a| a.provider_id())
                .to_owned();
            self.new_thread
                .prefs
                .remembered
                .used_account(used, &provider);
            self.new_thread.save();
        }
        // The folder and a picked login or pool were for this thread; the
        // next one starts from the defaults again. The model, effort and mode
        // stick (Remembered). One-turn options only go on the outgoing message.
        let picks = &mut self.new_thread.picks;
        *picks = NewThreadPicks {
            runner: None,
            runner_picked: false,
            ..Default::default()
        };
        self.new_thread.runner_problem = None;
        thread.runner_id = runner.clone();
        if runner.is_some() {
            // A relayed one waits for the sidebar table's row, listed as
            // that runner's meanwhile (with bounded TTL).
            self.remote
                .made
                .note_created(thread.id.clone(), crate::now_ms());
        }
        let id = thread.id.clone();
        self.threads.insert(id.clone(), std::sync::Arc::new(thread));
        // The box drops from where it was on the page to its place under
        // the new thread (open_motion.rs).
        if let Some(box_top) = self.opening.box_top.get() {
            self.opening.next = Some(crate::open_motion::Opening::FromNewPage { box_top });
        }
        self.consider_milestone(cx);
        // Still on the new-thread page (nothing else was picked while it
        // started): the thread takes the page's place in back/forward, so the
        // mouse's back button goes to where Mike was before ⌘N, not to the
        // emptied box (`showStartedThread`; missed in the port, 18 Nov).
        let page =
            (self.selected.is_none() && self.home_page().is_none() && self.projects.open.is_none())
                .then(|| self.place());
        self.open(id, window, cx);
        if let Some(page) = page {
            self.history.drop_previous_if(&page);
        }
        self.apply_default_runner(cx);
        cx.notify();
    }

    /// A chip's change to the draft (`AppModel.newThread*` setters), from the
    /// same params a thread's chip would send to `threads.update`.
    pub(crate) fn change_new_draft(&mut self, params: &Value, cx: &mut Context<Self>) {
        use threadbear_core::user_prefs::{LastPickerPrefs, UserPrefsPatch};
        let logins = self.draft_logins();
        let before_picker =
            LastPickerPrefs::from_remembered_for_pools(&self.new_thread.prefs.remembered, |id| {
                self.logins.pool(id).is_some_and(|p| !p.folders.is_empty())
            });
        if let Some(mode) = params["permissionMode"].as_str() {
            self.new_thread.picks.permission = Some(mode.to_owned());
            self.new_thread.prefs.remembered.set_permission(mode);
        }
        if let Some(cwd) = params["cwd"].as_str() {
            self.new_thread.picks.cwd = Some(cwd.to_owned());
        }
        if let Some(account) = params["accountId"].as_str() {
            self.new_thread.picks.pin_source = params["pinSource"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| self.with_draft(&logins, |d| d.pool_id()))
                .or_else(|| self.new_thread.picks.pin_source.clone());
            self.new_thread.picks.account = Some(account.to_owned());
            self.new_thread.picks.pool = None;
            self.new_thread.picks.provider = None;
        }
        if let Some(pool) = params["poolId"].as_str() {
            let provider = params["provider"].as_str().map(str::to_owned);
            self.new_thread.picks.pin_source = None;
            self.new_thread.picks.account = None;
            self.new_thread.picks.pool = Some(pool.to_owned());
            self.new_thread.picks.provider = provider.clone();
            let folder_kept = logins.pool(pool).is_some_and(|p| !p.folders.is_empty());
            self.new_thread
                .prefs
                .remembered
                .used_pool(pool, folder_kept, provider.as_deref());
        }
        let provider = self.with_draft(&logins, |d| d.provider());
        if let Some(model) = params.get("model") {
            self.new_thread
                .prefs
                .remembered
                .set_model(&provider, model.as_str());
        }
        if let Some(effort) = params.get("effort") {
            self.new_thread
                .prefs
                .remembered
                .set_effort(&provider, effort.as_str());
        }
        self.new_thread.save();
        let after_picker =
            LastPickerPrefs::from_remembered_for_pools(&self.new_thread.prefs.remembered, |id| {
                self.logins.pool(id).is_some_and(|p| !p.folders.is_empty())
            });
        if after_picker != before_picker {
            self.save_user_prefs(
                UserPrefsPatch {
                    last_picker: Some(after_picker),
                    ..Default::default()
                },
                UserPrefsPatch {
                    last_picker: Some(before_picker),
                    ..Default::default()
                },
                cx,
            );
        }
        cx.notify();
    }

    // ---- Which runner ----

    /// `chooseNewThreadRunner`: this Mac (nil), or another runner: what was
    /// picked so far was for this Mac, so it goes back to that runner's
    /// defaults, and its logins are fetched for the pickers.
    pub(crate) fn choose_new_thread_runner(
        &mut self,
        runner: Option<String>,
        by_mike: bool,
        cx: &mut Context<Self>,
    ) {
        if by_mike {
            self.new_thread.picks.runner_picked = true;
        }
        if self.new_thread.picks.runner == runner && self.new_thread.picks.service.is_none() {
            return;
        }
        let picks = &mut self.new_thread.picks;
        picks.service = None;
        if picks.runner == runner {
            cx.notify();
            return;
        }
        picks.pin_source = None;
        picks.runner = runner.clone();
        picks.cwd = None;
        picks.account = None;
        picks.pool = None;
        picks.provider = None;
        // Projects are this Mac's: another Mac's thread starts outside one.
        if runner.is_some() {
            picks.project = None;
        }
        self.new_thread.runner_problem = None;
        if let Some(runner) = runner {
            self.load_remote_logins(runner, cx);
        }
        cx.notify();
    }

    /// A virtual runner for the new thread (Runs on's entries after the
    /// machines): the draft goes back to this Mac's folder and logins, as
    /// the runner here reads the repo and the login's email for it.
    pub(crate) fn choose_new_thread_service(
        &mut self,
        service: String,
        by_mike: bool,
        cx: &mut Context<Self>,
    ) {
        if by_mike {
            self.new_thread.picks.runner_picked = true;
        }
        if self.new_thread.picks.service.as_deref() == Some(service.as_str()) {
            return;
        }
        if self.new_thread.picks.runner.is_some() {
            self.choose_new_thread_runner(None, false, cx);
        }
        self.new_thread.picks.service = Some(service);
        self.new_thread.runner_problem = None;
        cx.notify();
    }

    /// A virtual runner's name, or "the cloud" for one no longer listed.
    pub(crate) fn service_name_of(&self, id: &str) -> String {
        if id == cloud::CLOUD {
            return cloud::NAME.to_owned();
        }
        self.remote
            .services()
            .iter()
            .find(|s| s.id == id)
            .map_or_else(|| "the cloud".to_owned(), |s| s.name.clone())
    }

    /// The note under the box with Cloud picked: what's left to set up.
    fn cloud_hint(&self, d: &Draft<'_>) -> Option<String> {
        (self.new_thread.picks.service.as_deref() == Some(cloud::CLOUD)).then(|| {
            cloud::hint(
                &draft_rules::short_folder(&d.cwd()),
                self.cloud.answer.state(),
            )
        })
    }

    /// Default ▸ a virtual runner: new threads start there.
    pub(crate) fn set_default_service(&mut self, service: String, cx: &mut Context<Self>) {
        self.new_thread.prefs.remembered.default_runner = None;
        self.new_thread.prefs.remembered.default_service = Some(service);
        self.new_thread.picks.runner_picked = false;
        self.new_thread.save();
        self.apply_default_runner(cx);
        cx.notify();
    }

    /// `setDefaultRunner`: where the next new thread starts (nil: this Mac),
    /// and the runner the draft in front of Mike starts on.
    pub(crate) fn set_default_runner(&mut self, runner: Option<String>, cx: &mut Context<Self>) {
        self.new_thread.prefs.remembered.default_service = None;
        self.new_thread.prefs.remembered.default_runner = runner;
        self.new_thread.picks.runner_picked = false;
        self.new_thread.save();
        self.apply_default_runner(cx);
        cx.notify();
    }

    /// `applyDefaultRunner`: the default runner if it can take a new thread
    /// now (listed and online), else this Mac; unless Mike picked one himself
    /// for this draft.
    pub(crate) fn apply_default_runner(&mut self, cx: &mut Context<Self>) {
        if self.new_thread.picks.runner_picked {
            return;
        }
        // A virtual runner's always there while it's listed, and Cloud.
        let (default, default_service) = self.runs_on_default();
        if let Some(service) =
            default_service.filter(|id| self.runs_on_services().iter().any(|s| &s.0 == id))
        {
            return self.choose_new_thread_service(service, false, cx);
        }
        let ready = default.filter(|id| {
            self.remote
                .machines()
                .iter()
                .any(|r| &r.id == id && r.online)
        });
        self.choose_new_thread_runner(ready, false, cx);
    }

    /// The runner menu as the Swift `runnerMenu` builds it, for
    /// `composer-menu`: `[x]` on the chosen, `*` on the default.
    #[cfg(feature = "automation")]
    pub(crate) fn runner_menu_lines(&self) -> Vec<String> {
        let chosen = self.new_thread.picks.runner.clone();
        let service = self.new_thread.picks.service.clone();
        let (default, default_service) = self.runs_on_default();
        let mut lines = vec![
            format!(
                "{}This Mac{}",
                if chosen.is_none() && service.is_none() {
                    "[x] "
                } else {
                    "[ ] "
                },
                if default.is_none() && default_service.is_none() {
                    " *"
                } else {
                    ""
                }
            ),
            "---".to_owned(),
        ];
        for runner in &self.runs_on_machines() {
            let mut line = format!(
                "{}{}",
                if chosen.as_deref() == Some(runner.id.as_str()) {
                    "[x] "
                } else {
                    "[ ] "
                },
                runner.name
            );
            if default.as_deref() == Some(runner.id.as_str()) {
                line.push_str(" *");
            }
            if !runner.online {
                line.push_str(" - Offline");
            }
            lines.push(line);
        }
        // The virtual runners: always there, so no offline word.
        for (id, name, note) in self.runs_on_services() {
            let on = |picked: &Option<String>| picked.as_deref() == Some(id.as_str());
            lines.push(format!(
                "{}{name}{}{}",
                if on(&service) { "[x] " } else { "[ ] " },
                if on(&default_service) { " *" } else { "" },
                note.map(|n| format!(" - {n}")).unwrap_or_default()
            ));
        }
        lines.push("---".to_owned());
        lines.push("[ ] Default".to_owned());
        lines.push(format!(
            "    {}This Mac",
            if default.is_none() && default_service.is_none() {
                "[x] "
            } else {
                "[ ] "
            }
        ));
        for runner in &self.runs_on_machines() {
            lines.push(format!(
                "    {}{}",
                if default.as_deref() == Some(runner.id.as_str()) {
                    "[x] "
                } else {
                    "[ ] "
                },
                runner.name
            ));
        }
        for (id, name, _) in self.runs_on_services() {
            lines.push(format!(
                "    {}{name}",
                if default_service.as_deref() == Some(id.as_str()) {
                    "[x] "
                } else {
                    "[ ] "
                }
            ));
        }
        if let Some(runner) = chosen.as_deref() {
            let current = self.draft_summary().cwd;
            lines.push("---".to_owned());
            lines.push("[ ] Folder".to_owned());
            for folder in self.listed_remote_folders(runner, &current) {
                lines.push(format!(
                    "    {}{folder}",
                    if folder == current { "[x] " } else { "[ ] " }
                ));
            }
            lines.push("    [ ] Other…".to_owned());
        }
        lines
    }

    /// `remoteFolders`: folders a new thread on another runner might start
    /// in: its default and the folders of its threads this Mac lists, newest
    /// first. Paths on that Mac, so nothing here is checked.
    fn remote_folders(&self, runner: &str) -> Vec<String> {
        let default_folder = self
            .remote
            .logins
            .get(runner)
            .map_or_else(String::new, |l| l.defaults.cwd.clone());
        let mut threads: Vec<&ThreadSummary> = self
            .threads
            .values()
            .map(|t| &**t)
            .filter(|t| t.runner_id.as_deref() == Some(runner))
            .collect();
        threads.sort_by_cached_key(|t| std::cmp::Reverse(t.activity_ms()));
        let mut out = Vec::new();
        for folder in
            std::iter::once(default_folder).chain(threads.into_iter().map(|t| t.cwd.clone()))
        {
            if !folder.is_empty() && !out.contains(&folder) {
                out.push(folder);
            }
        }
        out.truncate(8);
        out
    }

    /// The "Runs on" menu (`runnerMenu`): this Mac, then each other runner
    /// (the offline ones saying so), a star on the default, then "Default"
    /// to set it here; on another runner, its folders after that.
    pub(crate) fn open_runner_menu(
        &mut self,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use crate::sidebar::{MenuAction, MenuRow};
        let chosen = self.new_thread.picks.runner.clone();
        let service = self.new_thread.picks.service.clone();
        let (default, default_service) = self.runs_on_default();
        let own = self.self_runner_symbol();
        let mut rows = vec![
            MenuRow::runner(
                "This Mac",
                own,
                chosen.is_none() && service.is_none(),
                default.is_none() && default_service.is_none(),
                MenuAction::Runner(None),
            ),
            MenuRow::separator(),
        ];
        for runner in &self.runs_on_machines() {
            let name = if runner.online {
                runner.name.clone()
            } else {
                format!("{} (offline)", runner.name)
            };
            let symbol = crate::icons::runner_symbol(runner.icon.as_deref());
            rows.push(MenuRow::runner(
                name,
                symbol,
                chosen.as_deref() == Some(runner.id.as_str()),
                default.as_deref() == Some(runner.id.as_str()),
                MenuAction::Runner(Some(runner.id.clone())),
            ));
        }
        // After the machines, one line per virtual runner: its own icon, and
        // no online word, as it's always there (docs/virtual-runners.md).
        // Then Cloud, saying so until it's set up (cloud_card.rs).
        for (id, name, note) in self.runs_on_services() {
            let on = |picked: &Option<String>| picked.as_deref() == Some(id.as_str());
            let mut row = MenuRow::runner(
                name,
                crate::icons::VIRTUAL_RUNNER,
                on(&service),
                on(&default_service),
                MenuAction::Service(id.clone()),
            );
            if let Some(note) = note {
                row = row
                    .with_shortcut(Some(note.to_owned()))
                    .with_shortcut_color(style::link_text(cx));
            }
            rows.push(row);
        }
        rows.push(MenuRow::separator());
        let mut defaults = vec![MenuRow::runner(
            "This Mac",
            own,
            default.is_none() && default_service.is_none(),
            false,
            MenuAction::DefaultRunner(None),
        )];
        for runner in &self.runs_on_machines() {
            defaults.push(MenuRow::runner(
                runner.name.clone(),
                crate::icons::runner_symbol(runner.icon.as_deref()),
                default.as_deref() == Some(runner.id.as_str()),
                false,
                MenuAction::DefaultRunner(Some(runner.id.clone())),
            ));
        }
        for (id, name, _) in self.runs_on_services() {
            defaults.push(MenuRow::runner(
                name,
                crate::icons::VIRTUAL_RUNNER,
                default_service.as_deref() == Some(id.as_str()),
                false,
                MenuAction::DefaultService(id),
            ));
        }
        rows.push(MenuRow::submenu("Default", "star", defaults));
        // On another runner there's no "+": its folders are here, always with
        // Other… to type one, so a first thread on a fresh Mac can still pick
        // its folder (`remoteFolderMenu`).
        if let Some(runner) = chosen.as_deref() {
            let current = self.draft_summary().cwd;
            let mut folders: Vec<MenuRow> = self
                .listed_remote_folders(runner, &current)
                .into_iter()
                .map(|f| {
                    let on = f == current;
                    MenuRow::runner_folder(f, on)
                })
                .collect();
            if !folders.is_empty() {
                folders.push(MenuRow::separator());
            }
            folders.push(MenuRow::type_runner_folder());
            rows.push(MenuRow::separator());
            rows.push(MenuRow::submenu("Folder", "folder", folders));
        }
        self.open_menu(None, rows, position, false, window, cx);
    }

    /// The Folder submenu's folders: the one the draft has first when it's
    /// none of that runner's known ones (one typed in), then those, eight at most.
    fn listed_remote_folders(&self, runner: &str, current: &str) -> Vec<String> {
        let mut folders = self.remote_folders(runner);
        if !current.is_empty() && !folders.iter().any(|f| f == current) {
            folders.insert(0, current.to_owned());
        }
        folders.truncate(8);
        folders
    }

    /// Other…: asks for a path on the other Mac, as there's no folder
    /// picker for it (`typeRemoteFolder`). Nothing is checked here; that
    /// runner says if it isn't there when the thread starts. Return in the
    /// field is Use. Hands back the field, for scripts.
    pub(crate) fn type_remote_folder(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<gpui_kit::component::input::InputState> {
        use gpui_kit::component::dialog::DialogButtonProps;
        use gpui_kit::component::input::{Input, InputEvent, InputState};
        use gpui_kit::component::WindowExt as _;
        let name = self
            .new_thread
            .picks
            .runner
            .as_deref()
            .map_or_else(|| "that Mac".to_owned(), |id| self.runner_name_of(id));
        let current = self.draft_summary().cwd;
        let field = cx.new(|cx| {
            let mut field = InputState::new(window, cx).placeholder(format!("/Users/{name}/dev"));
            field.set_value(current, window, cx);
            field
        });
        let typed_folder = |field: &Entity<InputState>, cx: &App| {
            Some(field.read(cx).value().trim().to_owned()).filter(|f| !f.is_empty())
        };
        cx.subscribe_in(
            &field,
            window,
            move |this, field, event: &InputEvent, window, cx| {
                if let InputEvent::PressEnter { .. } = event {
                    if let Some(folder) = typed_folder(field, cx) {
                        this.change_new_draft(&json!({ "cwd": folder }), cx);
                    }
                    window.close_dialog(cx);
                }
            },
        )
        .detach();
        let app = cx.entity().downgrade();
        let (typed, title, about) = (
            field.clone(),
            format!("A folder on {name}"),
            format!("Its full path, like /Users/{name}/dev."),
        );
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let (field, app) = (typed.clone(), app.clone());
            dialog
                .title(title.clone())
                .description(about.clone())
                .width(px(380.))
                .child(Input::new(&typed))
                .button_props(
                    DialogButtonProps::default()
                        .ok_text("Use")
                        .show_cancel(true),
                )
                .on_ok(move |_, _, cx| {
                    if let Some(folder) = typed_folder(&field, cx) {
                        app.update(cx, |this, cx| {
                            this.change_new_draft(&json!({ "cwd": folder }), cx)
                        })
                        .ok();
                    }
                    true
                })
        });
        let handle = field.read(cx).focus_handle(cx);
        window.focus(&handle, cx);
        crate::web_panels::keyboard_to_app(window);
        field
    }

    // ---- Drawing ----

    /// The box grows down from its usual position until the cards reach
    /// the chart. Then the space above the heading gives way first.
    pub(crate) fn render_new_page(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let composer = self.ensure_new_composer(window, cx);
        if std::mem::take(&mut self.new_thread.focus_pending) {
            self.new_thread.reveal_caret = true;
            // After the frame: focusing is for the next render, not this one.
            let target = composer.clone();
            window.defer(cx, move |window, cx| {
                target.update(cx, |c, cx| c.focus(window, cx));
                crate::web_panels::keyboard_to_app(window);
            });
        }
        let logins = self.new_thread_logins().cloned();
        let logins_known = logins.is_some();
        let logins = logins.unwrap_or_default();
        let runner_name = self
            .new_thread
            .picks
            .runner
            .as_deref()
            .map(|id| self.runner_name_of(id));
        let now = threadbear_core::sidebar::local_now();
        let (note, note_tip, pool_groups) = self.with_draft(&logins, |d| {
            (
                self.cloud_hint(d)
                    .unwrap_or_else(|| d.note(runner_name.as_deref(), logins_known)),
                d.note_tip(runner_name.as_deref()),
                d.pool_room_groups(&now),
            )
        });
        let project = self
            .new_thread
            .picks
            .project
            .clone()
            .and_then(|id| self.sidebar.projects.iter().find(|p| p.id == id).cloned());
        let heading = div().w_full().flex().justify_center().px(px(24.)).child(
            div()
                .text_size(px(24.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(cx.theme().foreground)
                .text_center()
                .child(draft_rules::HEADING),
        );
        let note_text = div()
            .id("new-thread-note")
            .text_size(px(size::LABEL))
            .text_color(style::faint_text(cx))
            .child(note)
            .tip(note_tip);
        let error = self.new_thread.error.clone();
        let danger = cx.theme().danger;
        let notes = v_flex()
            .w_full()
            .items_center()
            .gap(px(14.))
            .mt(px(-2.))
            .when_some(project, |s, project| {
                s.child(self.render_project_chip(project, cx))
            })
            .when_some(error, |s, e| {
                s.child(div().text_size(px(size::LABEL)).text_color(danger).child(e))
            })
            .child(note_text)
            .when(!pool_groups.is_empty(), |s| {
                s.child(self.render_pool_room_groups(pool_groups, cx))
            });
        let (opacity, rise) = self
            .opening
            .page(cx.reduce_motion(), window)
            .unwrap_or((1., 0.));
        let box_marker = self.opening.box_marker();
        let composer_top = if self.new_thread.stats.prefs.open {
            0.30
        } else {
            0.40
        };
        let stats_horizon = self.render_new_thread_stats(cx);
        let app = cx.entity().downgrade();
        let width = self.new_thread.pane_width;
        // Keep the old box position (30% or 40% minus 56 points) when
        // there's room. The heading stays in flow so it can wrap at high zoom.
        let top_padding = 12.;
        let heading_line = 30.;
        let heading_gap = 18.;
        let offset = 56. + top_padding + heading_line + heading_gap;
        let reveal = std::mem::take(&mut self.new_thread.reveal_caret).then(|| {
            (
                composer.read(cx).input.clone(),
                self.new_thread.page_scroll.clone(),
            )
        });
        let page = v_flex()
            .id("new-thread-page")
            .relative()
            .overflow_x_hidden()
            .overflow_y_scroll()
            .restrict_scroll_to_axis()
            .child(
                div()
                    .h(relative(composer_top))
                    .min_h(px(offset))
                    .mb(px(-offset))
                    .flex_shrink(1.),
            )
            .child(
                v_flex()
                    .w_full()
                    .flex_none()
                    .pt(px(top_padding + rise))
                    .opacity(opacity)
                    .child(heading.pb(px(heading_gap)).line_height(px(heading_line)))
                    .child(div().relative().w_full().child(composer).child(box_marker))
                    .child(notes),
            )
            .child(div().flex_1().min_h(px(16.)))
            .child(stats_horizon);
        crate::highlights::with_scroll_bar(page, &self.new_thread.page_scroll, "new-thread-bar")
            .size_full()
            .child(
                canvas(
                    move |bounds, window, cx| {
                        // Read the caret after the textarea has laid out and
                        // scrolled its own text. At high zoom even the box
                        // itself can be taller than the page.
                        if let Some((layout, scroll)) = reveal.and_then(|(input, scroll)| {
                            Some((input.read(cx).prepaint_caret_geometry()?, scroll))
                        }) {
                            let caret = layout.cursor_bounds();
                            let input = layout.input_bounds();
                            let (top, bottom) = if input.size.height <= bounds.size.height {
                                (input.top(), input.bottom())
                            } else {
                                // The field may itself have been scrolled away
                                // from the caret. Keep the page on the field.
                                let y = (caret.top() + layout.scroll_offset().y).clamp(
                                    input.top(),
                                    (input.bottom() - caret.size.height).max(input.top()),
                                );
                                (y, y + caret.size.height)
                            };
                            let dy = (bounds.top() - top).max(px(0.))
                                + (bounds.bottom() - bottom).min(px(0.));
                            if dy != px(0.) {
                                scroll.set_offset(scroll.offset() + point(px(0.), dy));
                                window.request_animation_frame();
                            }
                        }
                        let next = f32::from(bounds.size.width) / style::zoom_scale();
                        if (next - width).abs() > 0.5 {
                            // Invalidate after prepaint, even with Reduce Motion.
                            window.defer(cx, move |_, cx| {
                                app.update(cx, |t, cx| {
                                    t.new_thread.pane_width = next;
                                    cx.notify();
                                })
                                .ok();
                            });
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            )
            .into_any_element()
    }

    /// `NewThreadProjectChip`: "In builder-skills" with an x to start it
    /// outside the project instead.
    fn render_project_chip(
        &mut self,
        project: crate::sidebar::ProjectBrief,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let title = project.title.clone();
        h_flex()
            .id("new-thread-project")
            .gap(px(6.))
            .px(px(10.))
            .py(px(5.))
            .rounded_full()
            .bg(style::primary_opacity(cx, 0.06))
            .tip(format!("The thread joins {title} as it starts, so the agent has its goals from the first message"))
            .child(self.project_glyph(&project, 16., cx))
            .child(div().text_size(px(size::LABEL)).font_weight(FontWeight::MEDIUM).child(format!("In {}", project.title)))
            .child(
                div()
                    .id("new-thread-project-clear").role(Role::Button)
                    .cursor_pointer()
                    .text_color(style::quiet_text(cx))
                    .hover(|s| s.text_color(cx.theme().foreground))
                    .child(Icon::from(IconName::X).with_size(px(9.)))
                    .tip("Start it outside the project")
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        this.new_thread.picks.project = None;
                        cx.notify();
                    })),
            )
    }

    /// `ProjectIconView` at a small size: its picture or symbol, or its letter.
    fn project_glyph(
        &self,
        project: &crate::sidebar::ProjectBrief,
        side: f32,
        cx: &App,
    ) -> AnyElement {
        let icon = self.sidebar.project_icons.get(&project.id);
        let letter = project
            .title
            .chars()
            .next()
            .map(|c| c.to_uppercase().to_string())
            .unwrap_or_default();
        let tile = |content: AnyElement| {
            div()
                .flex()
                .items_center()
                .justify_center()
                .size(px(side))
                .rounded(px(4.))
                .bg(style::primary_opacity(cx, 0.08))
                .child(content)
                .into_any_element()
        };
        match icon {
            Some(icon) if icon.image_path.is_some() => img(crate::fit_picture::icon_source(
                icon.image_path.as_deref().unwrap_or_default(),
                Some(side),
            ))
            .size(px(side))
            .rounded(px(4.))
            .object_fit(ObjectFit::Contain)
            .into_any_element(),
            Some(icon)
                if icon
                    .symbol
                    .as_deref()
                    .is_some_and(|s| crate::icons::try_symbol(s).is_some()) =>
            {
                tile(
                    crate::icons::symbol(icon.symbol.as_deref().unwrap_or(""))
                        .with_size(px(side * 0.7))
                        .text_color(style::secondary_text(cx))
                        .into_any_element(),
                )
            }
            _ => tile(
                div()
                    .text_size(px(side * 0.6))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(style::secondary_text(cx))
                    .child(letter)
                    .into_any_element(),
            ),
        }
    }

    fn render_pool_room_groups(
        &mut self,
        mut groups: Vec<PoolRoomGroup>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let compact = self.new_thread.is_compact();
        let show_labels = groups.iter().any(|g| !g.title.is_empty());
        let inset = if compact { 16. } else { 24. };
        let mut menu = None;
        if compact && groups.len() > 1 {
            // A pin clears the pool, so find the row that contains the login.
            let source = self.new_thread.picks.pin_source.as_deref();
            let index = groups
                .iter()
                .position(|g| g.active)
                .or_else(|| {
                    groups.iter().position(|g| {
                        Some(g.id.as_str()) == source && g.cards.iter().any(|c| c.selected)
                    })
                })
                .or_else(|| {
                    groups
                        .iter()
                        .position(|g| g.cards.iter().any(|c| c.selected))
                })
                .unwrap_or_default();
            let choices: Vec<_> = groups
                .iter()
                .map(|g| (g.id.clone(), g.title.clone(), g.active))
                .collect();
            let group = groups.remove(index);
            let app = cx.entity().downgrade();
            menu = Some(
                crate::highlights::tipped_as(
                    div().id("new-thread-pool"),
                    "Choose a pool for this thread",
                    Role::GenericContainer,
                )
                .child(crate::popup_host::dropdown_button(
                    "new-thread-pools",
                    Button::new("new-thread-pool-btn")
                        .label(group.title.clone())
                        .ghost()
                        .compact()
                        .xsmall()
                        .max_w(px(78.))
                        .dropdown_caret(true),
                    px(170.),
                    move |mut menu, _, _, _| {
                        menu = menu.scrollable(true).max_h(px(360.));
                        for (id, title, active) in &choices {
                            let (app, id) = (app.clone(), id.clone());
                            menu = menu.item(
                                PopupMenuItem::new(title.clone()).checked(*active).on_click(
                                    move |_, _, cx| {
                                        app.update(cx, |t, cx| {
                                            t.change_new_draft(&json!({"poolId": id}), cx)
                                        })
                                        .ok();
                                    },
                                ),
                            );
                        }
                        menu
                    },
                )),
            );
            groups = vec![group];
        }
        let label_width = if menu.is_some() { 88. } else { 58. };
        let available = self.new_thread.pane_width.min(style::MAX_CONTENT_WIDTH)
            - 2. * inset
            - if show_labels { label_width + 10. } else { 0. };
        let accent = style::accent(cx);
        let secondary = style::secondary_text(cx);
        let faint = style::faint_text(cx);
        v_flex()
            .id("new-thread-room-groups")
            .test_support()
            .w_full()
            .max_w(px(style::MAX_CONTENT_WIDTH))
            .px(px(inset))
            .gap(px(8.))
            .children(groups.into_iter().map(|mut group| {
                let hidden = if compact {
                    group.take_overflow(available)
                } else {
                    Vec::new()
                };
                let active = group.active;
                let title = group.title;
                let id = group.id;
                h_flex()
                    .w_full()
                    .items_center()
                    .gap(px(10.))
                    .when(show_labels, |row| {
                        row.child(
                            h_flex()
                                .w(px(label_width))
                                .flex_none()
                                .items_center()
                                .gap(px(5.))
                                .when(active, |l| {
                                    l.child(
                                        div().flex_none().size(px(5.)).rounded_full().bg(accent),
                                    )
                                })
                                .child(match menu.take() {
                                    Some(selector) => selector.into_any_element(),
                                    None => div()
                                        .text_size(px(11.))
                                        .font_weight(if active {
                                            FontWeight::SEMIBOLD
                                        } else {
                                            FontWeight::MEDIUM
                                        })
                                        .text_color(if active { secondary } else { faint })
                                        .truncate()
                                        .child(title)
                                        .into_any_element(),
                                }),
                        )
                    })
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .when(!compact, |row| row.flex_wrap())
                            .gap(px(if compact { 6. } else { 7. }))
                            .children(
                                group
                                    .cards
                                    .into_iter()
                                    .map(|room| self.render_room_card(room, id.clone(), cx)),
                            )
                            .when(!hidden.is_empty(), |row| {
                                row.child(Self::render_more_logins(id, hidden, cx))
                            }),
                    )
            }))
    }

    fn render_more_logins(
        source: String,
        hidden: Vec<RoomCard>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let app = cx.entity().downgrade();
        crate::popup_host::dropdown_button(
            "more-logins",
            Button::new("more-logins-btn")
                .label(format!("+{}", hidden.len()))
                .small()
                .compact()
                .ghost()
                .tooltip("Show the remaining logins in this pool"),
            px(230.),
            move |mut menu, _, _, _| {
                menu = menu.scrollable(true).max_h(px(360.));
                for card in &hidden {
                    let (app, id, source) = (app.clone(), card.id.clone(), source.clone());
                    menu = menu.item(
                        PopupMenuItem::new(format!("{} · {}", card.label, card.line))
                            .icon(icons::provider_mark(&card.provider))
                            .on_click(move |_, _, cx| {
                                app.update(cx, |t, cx| t.pin_room_card(&id, &source, cx))
                                    .ok();
                            }),
                    );
                }
                menu
            },
        )
    }

    fn pin_room_card(&mut self, id: &str, source: &str, cx: &mut Context<Self>) {
        self.new_thread.picks.pin_source = Some(source.to_owned());
        self.new_thread.picks.pool = None;
        self.new_thread.picks.provider = None;
        self.new_thread.picks.account = Some(id.to_owned());
        cx.notify();
    }

    /// Compact login pill: provider logo left of name, dual 5-hour + weekly
    /// micro-bars (calm neutral grey when empty, never red), rich hover tip.
    /// A click pins the draft to that login.
    fn render_room_card(
        &mut self,
        room: RoomCard,
        source: String,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let id = room.id.clone();
        let tip = room.tooltip.clone();
        let selected = room.selected;
        let five_hour = room.five_hour;
        let weekly = room.weekly;
        let fully_empty = weekly.is_some_and(|w| w < 0.01) && five_hour.is_none_or(|f| f < 0.01);

        let bar_track = style::primary_opacity(cx, 0.09);
        let bar_5h_track = style::primary_opacity(cx, 0.07);
        let bar_fill = style::primary_opacity(cx, 0.50);
        let bar_5h_fill = style::primary_opacity(cx, 0.80);
        let unknown_track = style::primary_opacity(cx, 0.06);

        let icon_color = if fully_empty {
            style::primary_opacity(cx, 0.30)
        } else {
            style::primary_opacity(cx, 0.68)
        };
        let name_color = if fully_empty {
            style::primary_opacity(cx, 0.42)
        } else {
            cx.theme().foreground.opacity(0.88)
        };
        let (hover, background, edge) = (
            style::primary_opacity(cx, 0.065),
            if selected {
                style::accent(cx).opacity(0.11)
            } else if fully_empty {
                style::primary_opacity(cx, 0.018)
            } else {
                style::primary_opacity(cx, 0.032)
            },
            if selected {
                style::accent(cx).opacity(0.65)
            } else if fully_empty {
                style::primary_opacity(cx, 0.045)
            } else {
                style::primary_opacity(cx, 0.068)
            },
        );
        v_flex()
            .id(ElementId::Name(format!("room-card-{id}").into()))
            .test_support()
            .role(Role::RadioButton)
            .aria_toggled(if selected {
                Toggled::True
            } else {
                Toggled::False
            })
            .aria_label(tip.clone())
            .min_w(px(if self.new_thread.is_compact() {
                76.
            } else {
                96.
            }))
            .max_w(px(160.))
            .gap(px(5.))
            .px(px(9.))
            .py(px(6.))
            .rounded(px(9.))
            .bg(background)
            .when(!selected, |s| s.hover(move |s| s.bg(hover)))
            .border_1()
            .border_color(edge)
            .cursor_pointer()
            .tip(tip)
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.pin_room_card(&id, &source, cx);
            }))
            .child(
                h_flex()
                    .items_center()
                    .gap(px(5.))
                    .child(
                        icons::provider_mark(&room.provider)
                            .with_size(px(11.))
                            .text_color(icon_color),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(name_color)
                            .truncate()
                            .child(room.label),
                    ),
            )
            .child(
                v_flex()
                    .w_full()
                    .gap(px(2.5))
                    .when_some(five_hour, |bars, frac| {
                        bars.child(
                            div()
                                .relative()
                                .w_full()
                                .h(px(2.))
                                .rounded_full()
                                .bg(bar_5h_track)
                                .when(frac > 0.005, |t| {
                                    t.child(
                                        div()
                                            .absolute()
                                            .top_0()
                                            .left_0()
                                            .bottom_0()
                                            .w(relative(frac as f32))
                                            .rounded_full()
                                            .bg(bar_5h_fill),
                                    )
                                }),
                        )
                    })
                    .child(match weekly {
                        Some(frac) => div()
                            .relative()
                            .w_full()
                            .h(px(3.))
                            .rounded_full()
                            .bg(bar_track)
                            .when(frac > 0.005, |t| {
                                t.child(
                                    div()
                                        .absolute()
                                        .top_0()
                                        .left_0()
                                        .bottom_0()
                                        .w(relative(frac as f32))
                                        .rounded_full()
                                        .bg(bar_fill),
                                )
                            }),
                        None => div().w_full().h(px(3.)).rounded_full().bg(unknown_track),
                    }),
            )
    }
}

/// Scripted commands for the page: `new` (optionally for a project, as the
/// project page's New Thread is) and `options`, the Swift names and shapes.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<Value, String> {
    let name = cmd["cmd"].as_str().unwrap_or("");
    match name {
        "new" => {
            let project = cmd["project"].as_str().map(str::to_owned);
            app.update(cx, |t, cx| {
                t.new_thread(cx);
                t.ensure_new_composer(window, cx);
                if let Some(project) = &project {
                    // New Thread on a project's page: back to this Mac, in
                    // the project's first folder, joining the project.
                    t.choose_new_thread_runner(None, true, cx);
                    if let Some(known) = t
                        .sidebar
                        .projects
                        .iter()
                        .find(|p| &p.id == project)
                        .cloned()
                    {
                        t.new_thread.picks.project = Some(known.id.clone());
                        t.new_thread.picks.cwd = known.folders.first().cloned();
                    }
                }
                cx.notify();
            });
            if project.is_some() && app.read(cx).new_thread.picks.project.is_none() {
                return Err("no such project".to_owned());
            }
            Ok(json!("ok"))
        }
        "options" => {
            let unknown: Vec<&str> = cmd
                .as_object()
                .map(|o| {
                    o.keys()
                        .map(String::as_str)
                        .filter(|k| {
                            ![
                                "cmd", "rid", "token", "cwd", "account", "model", "effort", "ask",
                                "pool", "provider",
                            ]
                            .contains(k)
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !unknown.is_empty() {
                return Err(format!(
                    "options takes cwd, account, pool, provider, model, effort and ask, not {}",
                    unknown.join(", ")
                ));
            }
            if let Some(account) = cmd["account"].as_str() {
                let known = app.read(cx).logins.accounts.iter().any(|a| a.id == account);
                if !app.read(cx).logins.accounts.is_empty() && !known {
                    return Err(format!("no account {account}"));
                }
            }
            app.update(cx, |t, cx| {
                if let Some(cwd) = cmd["cwd"].as_str() {
                    t.new_thread.picks.cwd = Some(cwd.to_owned());
                }
                if let Some(account) = cmd["account"].as_str() {
                    t.change_new_draft(&json!({"accountId": account}), cx);
                }
                // A pool picked for the draft (null: back to the folder's or
                // the last one), and which of a mixed pool's providers. Both
                // unpin it, as the Swift `options` does.
                if let Some(pool) = cmd.get("pool") {
                    t.new_thread.picks.pin_source = None;
                    t.new_thread.picks.pool = pool.as_str().map(str::to_owned);
                    t.new_thread.picks.account = None;
                }
                if let Some(provider) = cmd.get("provider") {
                    t.new_thread.picks.provider = provider.as_str().map(str::to_owned);
                }
                if let Some(ask) = cmd["ask"].as_bool() {
                    t.new_thread.picks.permission =
                        Some(if ask { "ask" } else { "full" }.to_owned());
                }
                let logins = t.draft_logins();
                let provider = t.with_draft(&logins, |d| d.provider());
                if let Some(model) = cmd.get("model") {
                    t.new_thread
                        .prefs
                        .remembered
                        .set_model(&provider, model.as_str());
                }
                if let Some(effort) = cmd.get("effort") {
                    t.new_thread
                        .prefs
                        .remembered
                        .set_effort(&provider, effort.as_str());
                }
                cx.notify();
            });
            Ok(json!(new_thread_dump_line(app, cx)))
        }
        _ => Err(format!("unknown new-thread command {name}")),
    }
}

/// `options`' answer, as the Swift one words it.
#[cfg(feature = "automation")]
fn new_thread_dump_line(app: &Entity<Threadbear>, cx: &App) -> String {
    let t = app.read(cx);
    let logins = t.draft_logins();
    t.with_draft(&logins, |d| {
        let provider = d.provider();
        let model = t
            .new_thread
            .prefs
            .remembered
            .last_models
            .get(&provider)
            .cloned()
            .unwrap_or_else(|| "default".to_owned());
        let effort = t
            .new_thread
            .prefs
            .remembered
            .effort_for(&provider)
            .unwrap_or_else(|| "default".to_owned());
        let ask = d.permission() == "ask";
        format!(
            "ok cwd={} account={}{} model={model} effort={effort} ask={ask}",
            d.cwd(),
            d.account_id(),
            d.pool_id()
                .map(|p| format!(" pool={p}"))
                .unwrap_or_default()
        )
    })
}

/// The Runs on menu for scripts (`composer-menu` with `runner`): its lines,
/// or `click` picks one, or `setDefault` sets the star.
#[cfg(feature = "automation")]
pub(crate) fn runner_menu_command(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Value, String> {
    if app.read(cx).selected.is_some() {
        return Err("runner is for a new thread".to_owned());
    }
    let service = |name: &str, cx: &App| {
        app.read(cx)
            .runs_on_services()
            .into_iter()
            .find(|s| s.1 == name)
            .map(|s| s.0)
    };
    if let Some(name) = cmd["setDefault"].as_str() {
        if let Some(id) = service(name, cx) {
            app.update(cx, |t, cx| t.set_default_service(id, cx));
            return Ok(json!("ok"));
        }
        let runner = if name == "This Mac" {
            None
        } else {
            Some(
                app.read(cx)
                    .remote
                    .machines()
                    .into_iter()
                    .find(|r| r.name == name)
                    .ok_or_else(|| format!("no runner {name}"))?
                    .id,
            )
        };
        app.update(cx, |t, cx| t.set_default_runner(runner, cx));
        return Ok(json!("ok"));
    }
    if let Some(title) = cmd["click"].as_str() {
        if let Some(id) = service(title, cx) {
            app.update(cx, |t, cx| t.choose_new_thread_service(id, true, cx));
            return Ok(json!("ok"));
        }
        let runner = if title == "This Mac" {
            None
        } else {
            Some(
                app.read(cx)
                    .remote
                    .machines()
                    .into_iter()
                    .find(|r| r.name == title)
                    .ok_or_else(|| format!("no item {title}"))?
                    .id,
            )
        };
        app.update(cx, |t, cx| t.choose_new_thread_runner(runner, true, cx));
        return Ok(json!("ok"));
    }
    Ok(json!(app.read(cx).runner_menu_lines()))
}

/// The new-thread page's part of the dump (`AppDump.newThread`), or null
/// with something else in the pane.
#[cfg(feature = "automation")]
pub(crate) fn page_dump(t: &Threadbear, _cx: &App) -> Value {
    if t.selected.is_some() {
        return Value::Null;
    }
    let logins = t.new_thread_logins().cloned();
    let known = logins.is_some();
    let logins = logins.unwrap_or_default();
    let runner_name = t
        .new_thread
        .picks
        .runner
        .as_deref()
        .map(|id| t.runner_name_of(id));
    let now = threadbear_core::sidebar::local_now();
    let (note, rooms) = t.with_draft(&logins, |d| {
        let note = t.cloud_hint(d);
        (
            note.unwrap_or_else(|| d.note(runner_name.as_deref(), known)),
            d.room_cards(&now),
        )
    });
    let project = t
        .new_thread
        .picks
        .project
        .as_ref()
        .and_then(|id| t.sidebar.projects.iter().find(|p| &p.id == id))
        .map(|p| format!("In {}", p.title));
    json!({
        "heading": draft_rules::HEADING,
        "note": note,
        "project": project,
        "rooms": rooms.iter().map(|r| json!({ "label": r.label, "line": r.line, "selected": r.selected, "note": r.note })).collect::<Vec<_>>(),
    })
}
