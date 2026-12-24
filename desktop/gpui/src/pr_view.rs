// A GitHub pull request open as a dock panel beside the thread: a PR link
// clicked in a reply or in Highlights opens here rather than in the browser,
// with what's needed to decide on it and the buttons to act
// (docs/protocol/panels.md, "Pull requests"; the rules and words are
// threadbear_core::pull_requests). Mike picked this layout, option A of three
// mockups (18 Nov 2026), after trying Capy, and asked for PRs to be normal
// dock panels rather than an overlay inside Highlights (27 Nov 2026).
//
// Each PR opens as a real tab beside Highlights (or down the right when no
// side panel is open), with Refresh and Open on GitHub in its panel bar.
// Un-moved PR tabs follow their thread (closing on switch and coming back on
// return); dragging one into another group or a window of its own keeps it
// open across threads. The runner reads it with gh; every button spins and
// stops taking clicks until GitHub has answered, then the PR is read again.
use crate::app::Threadbear;
use crate::highlights::{icon, palette, tipped, Palette, SidePane};
use crate::style::{self, px};
use crate::tips::Tip as _;
use crate::{call, now_ms};
use gpui_kit::base::TextViewState;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use threadbear_core::inbox::{ago, parse_ms, ThreadSummary};
use threadbear_core::pr_activity::BodyBlock;
use threadbear_core::pull_requests::{
    self as rules, CachedPr, CheckState, MergeMethod, PrFiles, PrRef, PrState, PrTab, PrView,
};
use threadbear_core::thread_mentions::KnownPr;
use threadbear_dock::DockModel;

mod activity;
mod body;
mod code;
mod dock;
mod drafting;
#[cfg(feature = "automation")]
mod drive;
mod entry;
mod heading;
mod kept;
mod parts;
mod pictures;
mod reply;
mod reply_state;
mod select;

pub(crate) use dock::own_keys;
pub(crate) use entry::EntryAct;
pub(crate) use heading::ListAct;

/// The tip on a PR's buttons while the copy kept from an earlier run is
/// read again.
const CHECKING: &str = "Checking GitHub for changes first";

/// GitHub's merged purple: no other colour in the app means merged.
const MERGED: u32 = 0xa371f7;

pub(crate) enum PrLoad {
    Loading,
    Ready(Arc<PrView>),
    Failed(String),
}

/// What's kept of one PR's tab while the app runs.
#[derive(Default)]
pub(crate) struct PrUi {
    pub(crate) tab: PrTab,
    /// The button whose work is under way ("merge", "close", "comment", ...),
    /// spinning, with every action button holding off until it lands.
    pub(crate) busy: Option<&'static str>,
    pub(crate) error: Option<String>,
    /// The error's about a comment, so it shows over the reply box.
    error_at_box: bool,
    /// Read again after an action or Refresh, with the old one still showing.
    refreshing: bool,
    /// Markdown views by what they draw (the description's blocks, an
    /// entry's), each made again only when its words change, and only once
    /// it shows: a folded bot's entry has none.
    notes: HashMap<String, (String, Entity<TextViewState>)>,
    /// Words split into blocks (`split_body_blocks`) and bots' one-line
    /// summaries, by the same keys, kept until the words change.
    blocks: HashMap<String, (String, Arc<Vec<BodyBlock>>)>,
    summaries: HashMap<String, (String, SharedString)>,
    /// Folded Activity rows and `<details>` blocks clicked open, by a key
    /// that holds across a refresh (`activity_key`).
    flipped: std::collections::HashSet<String>,
    /// What Activity shows, till he leaves the PR.
    filter: threadbear_core::pr_code::ActivityFilter,
    /// Threads on lines of code whose Resolve is spinning.
    resolving: std::collections::HashSet<String>,
    /// The reply box and what's kept with it (pr_view/reply.rs).
    reply: reply_state::ReplyUi,
    /// Diff files folded shut, by path.
    folded: std::collections::HashSet<String>,
    scroll: ScrollHandle,
}

#[derive(Default)]
pub(crate) struct PrPanes {
    loads: HashMap<String, PrLoad>,
    ui: HashMap<String, PrUi>,
    /// The folder of the thread each PR was opened from, so "Start a thread"
    /// and "Ask Claude to review" still know where to start even if the panel
    /// was dragged out onto another thread.
    cwds: HashMap<String, String>,
    /// The thread starting a review or a thread on it, so a second click
    /// can't start two.
    starting: Option<String>,
    /// Each PR link's state, for its colour in Highlights' Links, and the
    /// links already asked about (`github.prStates`).
    states: HashMap<String, PrState>,
    /// Each PR link's title, from the same answer, for its pill in a reply.
    titles: HashMap<String, String>,
    asked: std::collections::HashSet<String>,
    /// Each PR's status for Highlights' Pull requests, with when it came, and
    /// the PRs being asked about.
    status: HashMap<String, (rules::PrStatus, i64)>,
    status_asking: std::collections::HashSet<String>,
    /// When `github.prStatus` last failed (gh missing or signed out): not
    /// asked again for a minute.
    status_failed_at: Option<i64>,
    /// A redraw is booked for when the statuses showing go stale.
    status_redraw: bool,
    /// Auto-fix wands pressed and not yet answered: what each was turned to.
    watch_pending: HashMap<String, bool>,
    /// A PR's files that came before the PR itself (`load_pr`).
    early_files: HashMap<String, PrFiles>,
    /// When each PR showing was read from GitHub, for reading it again
    /// behind it once that's a while ago (`rules::PR_FRESH_MS`).
    read_at: HashMap<String, i64>,
    /// How many reads of PRs have begun, and by PR the first whose answer
    /// still counts: one begun before that is older than what's showing.
    reads_begun: u64,
    first_read: HashMap<String, u64>,
    /// The PRs showing as the cache kept them from an earlier run, until
    /// GitHub's answer replaces them: their buttons wait for that.
    from_cache: std::collections::HashSet<String>,
    /// The text styles PR words are drawn in (as a reply's, and small
    /// print's), built once per look: a new one each frame would have the
    /// kit lay every view out again.
    text_styles: Option<(style::ReadingStyleKey, body::TextStyles)>,
    /// The reply boxes' file, read the first time it's wanted: the order of
    /// Activity, what drafts read, last looks and unsent comments.
    kept: Option<threadbear_core::pr_reply::KeptReplies>,
    keep_soon: Option<Task<()>>,
    /// The last write of it failed, and it's been said.
    keep_failed: bool,
    /// A press in a PR's words, and the bar over what it selected
    /// (pr_view/select.rs).
    press: Option<select::Press>,
    bar: Option<select::Bar>,
    /// The PR the pane drew last, for a script's click to scroll to a
    /// button below its bottom.
    #[cfg(feature = "automation")]
    shown: Option<String>,
}

impl PrPanes {
    /// The scroll of the PR on show, for a script's click to scroll down
    /// to Close without merging (below the bottom on GitHub's 1024 by
    /// 768 Macs, 18 Nov).
    #[cfg(feature = "automation")]
    pub(crate) fn shown_scroll(&self) -> Option<ScrollHandle> {
        self.shown
            .as_ref()
            .and_then(|url| self.ui.get(url))
            .map(|ui| ui.scroll.clone())
    }

    #[cfg(feature = "automation")]
    pub(crate) fn describe(&self, url: &str) -> Value {
        let ui = self.ui.get(url);
        let load = match self.loads.get(url) {
            // The words the tab draws, for the specs.
            Some(PrLoad::Ready(pr)) => {
                let (checks, failed) = rules::checks_summary(&pr.checks);
                let (syntax_lines, word_diff_lines) =
                    (0..pr.files.len()).fold((0usize, 0usize), |(syn, word), i| {
                        let s =
                            crate::rows::diff::diff_highlight_stats(&format!("pr-diff-{url}-{i}"));
                        (syn + s.syntax_lines, word + s.word_diff_lines)
                    });
                json!({ "title": pr.title, "state": pr.state.words(), "status": rules::status_words(pr), "checks": checks, "failed": failed, "files": pr.files.iter().map(|f| f.path.clone()).collect::<Vec<_>>(), "filesLater": pr.files_later, "activity": drive::describe_words(pr, ui), "activityRows": drive::describe_rows(self, pr, ui), "reply": drive::describe_reply(self, ui), "sort": self.sort().id(), "filter": ui.map(|u| u.filter.id()), "newLine": drive::describe_new_line(self, pr, ui), "folds": activity::describe_folds(pr, ui), "canMerge": pr.can_merge, "fromCache": self.from_cache.contains(url), "diffHighlights": { "syntaxLines": syntax_lines, "wordDiffLines": word_diff_lines } })
            }
            Some(PrLoad::Failed(e)) => json!({ "error": e }),
            _ => json!("loading"),
        };
        json!({ "url": url, "pr": load, "tab": ui.map(|u| u.tab.title()), "busy": ui.and_then(|u| u.busy), "error": ui.and_then(|u| u.error.clone()) })
    }
}

/// Just under a click, for its menu.
fn under(e: &ClickEvent) -> Point<Pixels> {
    let at = e.position();
    point(at.x, at.y + px(12.))
}

/// The canonical URL of a PR link, if it's one that opens here.
pub(crate) fn pr_url(url: &str) -> Option<String> {
    PrRef::parse(url).map(|r| r.url())
}

impl SidePane {
    /// Remembers the working folder of the thread a PR was opened from.
    pub(crate) fn remember_pr_cwd(&mut self, url: &str, cwd: String) {
        if !cwd.is_empty() {
            self.prs.cwds.insert(url.to_owned(), cwd);
        }
    }

    /// The PR's state, from its full read if ready else from `github.prStates`.
    pub(crate) fn pr_state(&self, url: &str) -> Option<PrState> {
        match self.prs.loads.get(url) {
            Some(PrLoad::Ready(pr)) => Some(pr.state),
            _ => self.prs.states.get(url).copied(),
        }
    }

    /// The PR's title, from its full read if ready else from
    /// `github.prStates`: for the dock tab's tooltip and its pill in a reply.
    pub(crate) fn pr_title(&self, url: &str) -> Option<String> {
        match self.prs.loads.get(url) {
            Some(PrLoad::Ready(pr)) => Some(pr.title.clone()),
            _ => self.prs.titles.get(url).cloned(),
        }
    }

    pub(crate) fn pr_refreshing(&self, url: &str) -> bool {
        self.prs.ui.get(url).is_some_and(|u| u.refreshing)
            || matches!(self.prs.loads.get(url), Some(PrLoad::Loading))
    }

    /// True when a PR panel restored from the saved layout hasn't started
    /// reading yet. Never true for a failed load (which waits for Try again).
    pub(crate) fn needs_pr_begin(&self, url: &str) -> bool {
        !self.prs.loads.contains_key(url)
    }

    pub(crate) fn refresh_pr(&mut self, url: &str, cx: &mut Context<Self>) {
        self.load_pr(url, cx);
    }

    /// Reads the PR the first time it shows, or again if the last read failed
    /// (a read started by a hover, say, that the runner or GitHub turned
    /// down), or behind what's showing once that was read a while ago.
    pub(crate) fn begin_pr(&mut self, url: &str, cx: &mut Context<Self>) {
        let stale = self
            .prs
            .read_at
            .get(url)
            .is_some_and(|at| now_ms() - at > rules::PR_FRESH_MS);
        let refreshing = self.prs.ui.get(url).is_some_and(|u| u.refreshing);
        match self.prs.loads.get(url) {
            None | Some(PrLoad::Failed(_)) => self.load_pr(url, cx),
            Some(PrLoad::Ready(_)) if stale && !refreshing => self.load_pr(url, cx),
            _ => {}
        }
    }

    /// The pointer resting on a PR link in a reply (reply_links.rs): read it
    /// now, so the click that usually follows finds it read or on its way.
    /// A read takes a second or more (three gh calls, behind whatever else
    /// the runner is doing), and Mike found the tab slow to fill (19 Nov).
    /// Once per PR while the app runs, as an opened one is. A thread showing
    /// reads the PRs its last messages link to the same way (thread.rs
    /// `preload_recent_prs`).
    pub(crate) fn preload_pr(&mut self, url: &str, cx: &mut Context<Self>) {
        let Some(url) = pr_url(url) else { return };
        if !self.prs.loads.contains_key(&url) {
            self.load_pr(&url, cx);
        }
    }

    /// Reads the PR in two: the PR itself, and its files apart
    /// (`github.prFiles`), as a big PR's diff is the slowest read. The tab
    /// shows the PR once the first answers, its Diff once the second does,
    /// whichever comes first. One the app hasn't read since it started
    /// shows as an earlier run kept it (`cache`) while GitHub's is read.
    fn load_pr(&mut self, url: &str, cx: &mut Context<Self>) {
        match self.prs.loads.get(url) {
            Some(PrLoad::Ready(_)) => {
                self.prs.ui.entry(url.to_owned()).or_default().refreshing = true
            }
            _ => {
                self.prs.loads.insert(url.to_owned(), PrLoad::Loading);
                let url = url.to_owned();
                let read = cx.background_spawn({
                    let url = url.clone();
                    async move { cache::read(&url) }
                });
                cx.spawn(async move |this, cx| {
                    let Some(kept) = read.await else { return };
                    this.update(cx, |this, cx| this.pr_from_cache(&url, kept, cx))
                        .ok();
                })
                .detach();
            }
        }
        self.prs.early_files.remove(url);
        let began = now_ms();
        self.prs.reads_begun += 1;
        let read = self.prs.reads_begun;
        let (client, url) = (self.client.clone(), url.to_owned());
        cx.spawn({
            let (client, url) = (client.clone(), url.clone());
            async move |this, cx| {
                let res = call(client, "github.prFiles", json!({ "url": url })).await;
                this.update(cx, |this, cx| this.pr_files_read(&url, res, cx))
                    .ok();
            }
        })
        .detach();
        cx.spawn(async move |this, cx| {
            let res = call(client, "github.pr", json!({ "url": url, "files": false })).await;
            this.update(cx, |this, cx| {
                // A later one is in, or on its way.
                if this.prs.first_read.get(&url).is_some_and(|n| read < *n) {
                    return;
                }
                let load = match res {
                    Ok(v) => match serde_json::from_value::<PrView>(v) {
                        Ok(mut pr) => {
                            // A reply's mark for it shows the new state too.
                            if this.prs.states.insert(url.clone(), pr.state) != Some(pr.state) {
                                cx.refresh_windows();
                            }
                            if pr.files_later {
                                if let Some(files) = this.prs.early_files.remove(&url) {
                                    pr = pr.with_files(files);
                                } else if let Some(PrLoad::Ready(before)) = this.prs.loads.get(&url)
                                {
                                    pr = pr.keeping_files_of(before);
                                }
                            }
                            if let Some(before) = this.prs.ready(&url) {
                                pr = pr.keeping_lines_of(before);
                            }
                            PrLoad::Ready(Arc::new(pr))
                        }
                        Err(e) => PrLoad::Failed(format!("Couldn't read the PR: {e}")),
                    },
                    // An older runner: no PRs here, so its page in the browser.
                    Err(e) if e.code == -32601 => PrLoad::Failed(
                        "This runner can't read PRs yet. Open it on GitHub instead.".into(),
                    ),
                    Err(e) => PrLoad::Failed(e.message),
                };
                // A refresh that failed keeps what was showing, with why.
                let ui = this.prs.ui.entry(url.clone()).or_default();
                ui.refreshing = false;
                match (load, this.prs.loads.get(&url)) {
                    // Why a comment didn't go says more than this does.
                    (PrLoad::Failed(_), Some(PrLoad::Ready(_)))
                        if ui.error_at_box && ui.error.is_some() => {}
                    (PrLoad::Failed(e), Some(PrLoad::Ready(_))) => {
                        (ui.error, ui.error_at_box) = (Some(e), false)
                    }
                    (load, _) => {
                        if let PrLoad::Ready(pr) = &load {
                            this.prs.read_at.insert(url.clone(), now_ms());
                            this.prs.first_read.insert(url.clone(), read);
                            this.prs.from_cache.remove(&url);
                            this.drop_posted(&url, pr, began);
                        }
                        this.prs.loads.insert(url.clone(), load);
                        this.keep_pr(&url, cx);
                    }
                }
                cx.refresh_windows();
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.refresh_windows();
        cx.notify();
    }

    /// `github.prFiles` answered: into the PR if it's read and waiting for
    /// them, kept for it if it isn't read yet. An older runner doesn't know
    /// the call, and its `github.pr` brought the files anyway.
    fn pr_files_read(
        &mut self,
        url: &str,
        res: Result<serde_json::Value, threadbear_client::runner::RpcError>,
        cx: &mut Context<Self>,
    ) {
        let files = match res {
            Ok(v) => serde_json::from_value::<PrFiles>(v).unwrap_or_else(|e| PrFiles {
                files_error: Some(e.to_string()),
                ..Default::default()
            }),
            Err(e) if e.code == -32601 => return,
            Err(e) => PrFiles {
                files_error: Some(e.message),
                ..Default::default()
            },
        };
        let refreshing = self.prs.ui.get(url).is_some_and(|u| u.refreshing);
        match self.prs.loads.get(url) {
            Some(PrLoad::Ready(pr)) if pr.files_later => {
                let pr = PrView::clone(pr).with_files(files);
                self.prs
                    .loads
                    .insert(url.to_owned(), PrLoad::Ready(Arc::new(pr)));
                self.keep_pr(url, cx);
            }
            // The PR (or a refresh of it) still to come: it takes them.
            Some(PrLoad::Loading) => {
                self.prs.early_files.insert(url.to_owned(), files);
            }
            Some(PrLoad::Ready(_)) if refreshing => {
                self.prs.early_files.insert(url.to_owned(), files);
            }
            // Failed, or a read of an older runner's that had them already.
            _ => return,
        }
        cx.notify();
    }

    /// The cache's copy of a PR, from an earlier run, shown while GitHub's
    /// is read if that hasn't come first. Its files are kept for GitHub's
    /// read without them, as a refresh's are.
    fn pr_from_cache(&mut self, url: &str, kept: CachedPr, cx: &mut Context<Self>) {
        if !matches!(self.prs.loads.get(url), Some(PrLoad::Loading)) {
            return;
        }
        if self.prs.states.insert(url.to_owned(), kept.pr.state) != Some(kept.pr.state) {
            cx.refresh_windows();
        }
        self.prs
            .loads
            .insert(url.to_owned(), PrLoad::Ready(Arc::new(kept.pr)));
        self.prs.read_at.insert(url.to_owned(), kept.read_at);
        self.prs.from_cache.insert(url.to_owned());
        self.prs.ui.entry(url.to_owned()).or_default().refreshing = true;
        cx.notify();
    }

    /// A whole read (its files too) goes in the cache for the next run,
    /// written off the main thread.
    fn keep_pr(&self, url: &str, cx: &mut Context<Self>) {
        let Some(PrLoad::Ready(pr)) = self.prs.loads.get(url) else {
            return;
        };
        if pr.files_later || pr.files_error.is_some() || self.prs.from_cache.contains(url) {
            return;
        }
        let kept = CachedPr {
            read_at: self.prs.read_at.get(url).copied().unwrap_or_else(now_ms),
            pr: PrView::clone(pr),
        };
        cx.background_spawn(async move { cache::write(&kept) })
            .detach();
    }

    /// A PR link's state for its row's colour, asked of the runner the first
    /// time the row shows; None until it answers, or if it can't say.
    pub(crate) fn pr_link_state(&mut self, url: &str, cx: &mut Context<Self>) -> Option<PrState> {
        let url = pr_url(url)?;
        self.ask_pr_states(std::slice::from_ref(&url), cx);
        self.prs.states.get(&url).copied()
    }

    /// Asks the runner once for the states of the links in `urls` it hasn't
    /// been asked about, in one `github.prStates`. The answer redraws every
    /// window, as the marks in replies are drawn from it too.
    pub(crate) fn ask_pr_states(&mut self, urls: &[String], cx: &mut Context<Self>) {
        let new: Vec<String> = urls
            .iter()
            .filter_map(|u| pr_url(u))
            .filter(|u| !self.prs.states.contains_key(u) && self.prs.asked.insert(u.clone()))
            .collect();
        if new.is_empty() {
            return;
        }
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let Ok(v) = call(client, "github.prStates", json!({ "urls": new })).await else {
                return;
            };
            this.update(cx, |this, cx| {
                for url in &new {
                    if let Some(s) = v["states"][url].as_str().and_then(PrState::parse) {
                        this.prs.states.insert(url.clone(), s);
                    }
                    if let Some(title) = v["titles"][url].as_str() {
                        this.prs.titles.insert(url.clone(), title.to_owned());
                    }
                }
                cx.refresh_windows();
            })
            .ok();
        })
        .detach();
    }

    /// The status of each PR in `urls` as last heard, asking the runner in
    /// one `github.prStatus` for those it hasn't heard about lately
    /// (`rules::PR_STATUS_FRESH_MS`). Called as Highlights draws, and it
    /// books a redraw for when they go stale, so a pane left open keeps up.
    pub(crate) fn pr_statuses(
        &mut self,
        urls: &[String],
        cx: &mut Context<Self>,
    ) -> HashMap<String, rules::PrStatus> {
        let now = now_ms();
        let canon: Vec<String> = urls.iter().filter_map(|u| pr_url(u)).collect();
        let stale = |s: &Self, u: &String| {
            s.prs
                .status
                .get(u)
                .is_none_or(|(_, at)| now - at >= rules::PR_STATUS_FRESH_MS)
        };
        let failed_lately = self
            .prs
            .status_failed_at
            .is_some_and(|at| now - at < 60_000);
        let ask: Vec<String> = canon
            .iter()
            .filter(|u| stale(self, u) && !self.prs.status_asking.contains(*u))
            .cloned()
            .collect();
        if !ask.is_empty() && !failed_lately {
            self.prs.status_asking.extend(ask.iter().cloned());
            let client = self.client.clone();
            cx.spawn(async move |this, cx| {
                let answer = call(client, "github.prStatus", json!({ "urls": ask })).await;
                this.update(cx, |this, cx| {
                    let at = now_ms();
                    for url in &ask {
                        this.prs.status_asking.remove(url);
                    }
                    match answer {
                        Ok(v) => {
                            this.prs.status_failed_at = None;
                            for url in &ask {
                                match rules::PrStatus::decode(&v["prs"][url]) {
                                    Some(s) => {
                                        this.prs.status.insert(url.clone(), (s, at));
                                    }
                                    // GitHub didn't give it: not asked again
                                    // until it goes stale like the rest.
                                    None => {
                                        if let Some(old) = this.prs.status.get_mut(url) {
                                            old.1 = at;
                                        }
                                    }
                                }
                            }
                        }
                        Err(_) => this.prs.status_failed_at = Some(at),
                    }
                    cx.notify();
                })
                .ok();
            })
            .detach();
        }
        if !canon.is_empty() && !self.prs.status_redraw {
            self.prs.status_redraw = true;
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(std::time::Duration::from_millis(
                        rules::PR_STATUS_FRESH_MS as u64,
                    ))
                    .await;
                this.update(cx, |this, cx| {
                    this.prs.status_redraw = false;
                    cx.notify();
                })
                .ok();
            })
            .detach();
        }
        canon
            .into_iter()
            .filter_map(|u| self.prs.status.get(&u).map(|(s, _)| (u, s.clone())))
            .collect()
    }

    /// Asks for the titles and states of the PRs a thread links to, for the
    /// # menu (thread_palette.rs).
    pub(crate) fn ask_thread_prs(
        &mut self,
        thread: Option<&str>,
        linked: &[String],
        cx: &mut Context<Self>,
    ) {
        let mut seen = std::collections::HashSet::new();
        let urls: Vec<String> = thread
            .into_iter()
            .flat_map(|t| self.thread_pr_links(t))
            .map(|r| r.url())
            .chain(linked.iter().cloned())
            .filter(|u| seen.insert(u.clone()))
            .take(rules::PR_STATUS_MAX)
            .collect();
        self.pr_statuses(&urls, cx);
    }

    fn thread_pr_links<'a>(&'a self, thread: &str) -> impl Iterator<Item = PrRef> + 'a {
        self.highlights
            .get(thread)
            .into_iter()
            .flat_map(|h| &h.highlights)
            .filter_map(|h| PrRef::parse(h.url.as_deref()?))
    }

    /// The PRs the app knows of, once each: the ones `thread` links to
    /// (`linked` too, from its messages), newest first, then those of other threads opened and any read or
    /// listed (`listed`) since, highest number first.
    pub(crate) fn known_prs(
        &self,
        thread: Option<&str>,
        linked: &[String],
        listed: &[&rules::RepoPr],
    ) -> Vec<KnownPr> {
        let here: Vec<PrRef> = thread
            .into_iter()
            .flat_map(|t| self.thread_pr_links(t))
            .chain(linked.iter().filter_map(|u| PrRef::parse(u)))
            .collect();
        let mut rest: Vec<PrRef> = self
            .highlights
            .keys()
            .flat_map(|t| self.thread_pr_links(t))
            .chain(self.prs.loads.keys().filter_map(|u| PrRef::parse(u)))
            .chain(listed.iter().filter_map(|p| PrRef::parse(&p.url)))
            .collect();
        rest.sort_by(|a, b| (b.number, &a.owner, &a.repo).cmp(&(a.number, &b.owner, &b.repo)));
        let own = here.len();
        let mut seen = std::collections::HashSet::new();
        here.into_iter()
            .chain(rest)
            .enumerate()
            // GitHub reads Acme/App and acme/app as one.
            .filter(|(_, pr)| seen.insert(pr.url().to_lowercase()))
            .map(|(i, pr)| {
                let url = pr.url();
                let status = self.prs.status.get(&url).map(|(s, _)| s);
                let read = match self.prs.loads.get(&url) {
                    Some(PrLoad::Ready(pr)) => Some(pr),
                    _ => None,
                };
                let row = listed.iter().find(|p| p.url.eq_ignore_ascii_case(&url));
                KnownPr {
                    title: [
                        status.map(|s| &s.title),
                        read.map(|r| &r.title),
                        // What its pill in a reply says (pr_pills.rs).
                        self.prs.titles.get(&url),
                        row.map(|r| &r.title),
                    ]
                    .into_iter()
                    .flatten()
                    .find(|t| !t.is_empty())
                    .cloned(),
                    state: status
                        .map(|s| s.state)
                        .or(read.map(|r| r.state))
                        .or_else(|| self.prs.states.get(&url).copied())
                        .or(row.map(|r| r.state)),
                    here: i < own,
                    pr,
                }
            })
            .collect()
    }

    /// A PR's status as last heard, asking nothing (the specs' dump).
    #[cfg(feature = "automation")]
    pub(crate) fn pr_status_heard(&self, url: &str) -> Option<rules::PrStatus> {
        pr_url(url).and_then(|u| self.prs.status.get(&u).map(|(s, _)| s.clone()))
    }

    /// A PR row's auto-fix wand as it shows: what it was pressed to while
    /// the runner answers, else what the highlight says.
    pub(crate) fn pr_watch_shown(&self, url: &str, watched: bool) -> (bool, bool) {
        match pr_url(url).and_then(|u| self.prs.watch_pending.get(&u).copied()) {
            Some(on) => (on, true),
            None => (watched, false),
        }
    }

    /// The auto-fix wand of the PR's own tab: the thread beside it, and the
    /// wand as its Highlights row shows it (on, still switching). None when
    /// that thread's Highlights has no row for the PR (a tab kept open across
    /// threads, a project's list), so there's one place a wand is turned off,
    /// and none for another machine's thread or a PR that's merged or closed.
    pub(crate) fn pr_tab_watch(
        &self,
        url: &str,
        thread: Option<ThreadSummary>,
    ) -> Option<(String, bool, bool)> {
        let open = matches!(self.prs.loads.get(url), Some(PrLoad::Ready(pr)) if matches!(pr.state, PrState::Open | PrState::Draft));
        if !open {
            return None;
        }
        let url = pr_url(url)?;
        let thread = thread.filter(|t| !t.is_remote())?;
        let row = self
            .highlights
            .get(&thread.id)?
            .highlights
            .iter()
            .find(|h| {
                h.kind == threadbear_core::highlights::HighlightKind::Pr
                    && h.url.as_deref().and_then(pr_url).as_deref() == Some(url.as_str())
            })?;
        let (on, pending) = self.pr_watch_shown(&url, row.watched);
        Some((thread.id, on, pending))
    }

    /// The wand pressed: the runner watches the PR for this thread, or stops
    /// (`prWatch.set`), then Highlights is read again for every wand.
    pub(crate) fn press_pr_watch(
        &mut self,
        thread_id: String,
        url: String,
        on: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(url) = pr_url(&url) else { return };
        if self.prs.watch_pending.contains_key(&url) {
            return;
        }
        self.prs.watch_pending.insert(url.clone(), on);
        crate::activity::menu_chosen(
            Some(format!("PR > auto-fix {}", if on { "on" } else { "off" })),
            None,
        );
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(
                client,
                "prWatch.set",
                json!({ "threadId": thread_id, "urls": [url], "on": on }),
            )
            .await;
            this.update(cx, |this, cx| {
                if let Err(e) = res {
                    this.note_error(
                        format!(
                            "Couldn't turn auto-fix {}: {}",
                            if on { "on" } else { "off" },
                            e.message
                        ),
                        cx,
                    );
                }
                this.refresh_highlights(thread_id.clone(), std::time::Duration::ZERO, cx);
                // Kept until the new highlights come, so the wand doesn't flick back.
                let url2 = url.clone();
                cx.spawn(async move |this, cx| {
                    cx.background_executor()
                        .timer(std::time::Duration::from_millis(1500))
                        .await;
                    this.update(cx, |this, cx| {
                        this.prs.watch_pending.remove(&url2);
                        cx.notify();
                    })
                    .ok();
                })
                .detach();
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// A button's work on GitHub: busy until it lands, then the PR read again.
    fn pr_act(
        &mut self,
        url: &str,
        key: &'static str,
        params: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if ui.busy.is_some() {
            return;
        }
        ui.busy = Some(key);
        (ui.error, ui.error_at_box) = (None, false);
        let sent = params["body"].as_str().map(str::to_owned);
        let mut params = params;
        params["url"] = json!(url);
        let url = url.to_owned();
        let going = crate::call_action(self.client.clone(), "github.prAct", params);
        crate::activity::menu_chosen(Some(format!("PR > {key}")), None);
        cx.spawn_in(window, async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                // Highlights' status asks again on its next draw.
                this.prs.status.remove(&url);
                let ui = this.prs.ui.entry(url.clone()).or_default();
                ui.busy = None;
                match res {
                    Ok(_) => {
                        // What was typed went with it: the box empties.
                        if let Some(sent) = sent {
                            this.review_sent(&url, &sent, cx);
                        }
                        this.load_pr(&url, cx);
                    }
                    Err(e) => ui.error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// The PR's panel body: Overview, Diff or Checks, under the bar and
    /// buttons, plus its Review/Merge popup menu when open.
    pub(crate) fn render_pr_panel(
        &mut self,
        url: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let cwd = self
            .prs
            .cwds
            .get(url)
            .cloned()
            .or_else(|| self.thread(cx).map(|t| t.cwd))
            .unwrap_or_default();
        let pr = match self.prs.loads.get(url) {
            None | Some(PrLoad::Loading) => {
                return pr_skeleton(style::primary_opacity(cx, 0.07)).into_any_element()
            }
            Some(PrLoad::Failed(e)) => {
                let (again, open) = (url.to_owned(), url.to_owned());
                return v_flex()
                    .size_full()
                    .items_center()
                    .justify_center()
                    .gap(px(10.))
                    .p(px(24.))
                    .child(
                        div()
                            .text_center()
                            .text_size(px(style::size::LABEL))
                            .text_color(p.secondary)
                            .child(format!("Couldn't read this PR: {e}")),
                    )
                    .child(
                        h_flex()
                            .gap(px(8.))
                            .child(
                                crate::push_button::PushButton::new(
                                    "pr-again",
                                    "Try again",
                                    "Read it from GitHub again",
                                )
                                .render(cx, {
                                    let side = cx.entity().downgrade();
                                    move |_, _, cx| {
                                        let _ =
                                            side.update(cx, |this, cx| this.load_pr(&again, cx));
                                    }
                                }),
                            )
                            .child(
                                crate::push_button::PushButton::new(
                                    "pr-browser",
                                    "Open on GitHub",
                                    "Open it in the browser",
                                )
                                .render(cx, move |_, _, cx| crate::files::open_web(&open, cx)),
                            ),
                    )
                    .into_any_element();
            }
            Some(PrLoad::Ready(pr)) => pr.clone(),
        };
        self.prs.ui.entry(url.to_owned()).or_default();
        #[cfg(feature = "automation")]
        {
            self.prs.shown = Some(url.to_owned());
        }
        let ui_tab = self.prs.ui[url].tab;
        let scroll = self.prs.ui[url].scroll.clone();
        self.look_at_pr(url);
        let body = match ui_tab {
            PrTab::Overview => self.pr_overview(&cwd, url, &pr, p, cx),
            PrTab::Diff => self.pr_diff(url, &pr, p, cx),
            PrTab::Checks => pr_checks(&pr, p, cx),
        };
        // The reply box stays in view under Overview, whatever's scrolled
        // to (Mike's pick of three places for it, 22 Dec 2026).
        let dock = (ui_tab == PrTab::Overview).then(|| {
            let place = parts::Place {
                cwd: &cwd,
                url,
                p,
                now: now_ms(),
            };
            self.reply_dock(place, &pr, window, cx)
        });
        let bar = self.selection_bar(url, window, cx);
        let menu = self
            .menu
            .as_ref()
            .filter(|m| m.owner.as_deref() == Some(url))
            .map(|m| (m.position, m.view.clone()));
        v_flex()
            .relative()
            .size_full()
            .text_color(p.fg)
            .child(self.pr_bar(url, &pr, p, cx))
            .child(
                div()
                    .id("pr-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .track_scroll(&scroll)
                    .child(v_flex().px(px(18.)).pt(px(4.)).pb(px(24.)).child(body)),
            )
            .children(dock)
            .child(self.reply_height(url, cx))
            .child(select::watch(cx.weak_entity(), url.to_owned()))
            .children(bar)
            .when_some(menu, |s, (position, view)| {
                s.child(
                    deferred(
                        anchored()
                            .position(position)
                            .snap_to_window_with_margin(px(8.))
                            .child(div().occlude().child(view)),
                    )
                    .with_priority(1),
                )
            })
            .into_any_element()
    }

    /// Overview, Diff, Checks, and on the right Review and Merge.
    fn pr_bar(
        &mut self,
        url: &str,
        pr: &Arc<PrView>,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let ui = &self.prs.ui[url];
        let (tab_now, busy) = (ui.tab, ui.busy);
        // A copy from an earlier run could say it can merge when it's merged
        // since: its buttons wait for GitHub's answer.
        let checking = ui.refreshing && self.prs.from_cache.contains(url);
        let held = busy.is_some() || checking;
        let mut tabs = h_flex()
            .p(px(2.))
            .gap(px(2.))
            .rounded(px(7.))
            .bg(style::chip_fill(cx));
        for tab in PrTab::ALL {
            let on = tab == tab_now;
            let label = match tab {
                PrTab::Diff if !pr.files.is_empty() => format!("Diff {}", pr.files.len()),
                PrTab::Checks if !pr.checks.is_empty() => format!("Checks {}", pr.checks.len()),
                _ => tab.title().to_owned(),
            };
            let key = url.to_owned();
            let hover = p.hover;
            tabs = tabs.child(
                tipped(
                    div()
                        .id(SharedString::from(format!("pr-view-{}", tab.title())))
                        .px(px(9.))
                        .h(px(22.))
                        .flex()
                        .items_center()
                        .rounded(px(5.))
                        .text_size(px(style::size::LABEL))
                        .cursor_pointer()
                        .when(on, |d| {
                            d.bg(style::chip_hover_fill(cx))
                                .text_color(p.fg)
                                .font_semibold()
                        })
                        .when(!on, |d| {
                            d.text_color(p.secondary).hover(move |s| s.bg(hover))
                        })
                        .child(label),
                    tab.title(),
                )
                .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.prs.ui.entry(key.clone()).or_default().tab = tab;
                    cx.notify();
                })),
            );
        }
        // Wrapping, so a narrow pane puts Merge under the others, not off its edge.
        let mut right = h_flex().flex_wrap().gap(px(6.)).items_center();
        if let Some((_, on, pending)) = self.pr_tab_watch(url, self.thread(cx)) {
            right = right.child(self.auto_fix_button(url, on, pending, p, cx));
        }
        if pr.can_merge {
            let review_url = url.to_owned();
            right = right.child(self.menu_button(
                "pr-review",
                "Review",
                busy.is_some_and(|b| matches!(b, "approve" | "requestChanges")),
                held,
                false,
                if checking {
                    CHECKING
                } else {
                    "Approve it, or ask for changes"
                },
                p,
                cx,
                move |this, position, window, cx| {
                    this.open_review_menu(&review_url, position, window, cx)
                },
            ));
            let method =
                rules::merge_method(&pr.merge_methods, crate::reply_links::pr_merge_method());
            if let Some(method) = method.filter(|_| pr.state == PrState::Open) {
                let merge_url = url.to_owned();
                let label = if busy == Some("merge") {
                    "Merging…"
                } else {
                    "Merge"
                };
                let tip = if checking {
                    CHECKING.to_owned()
                } else {
                    format!("{} (the arrow picks another way)", method.title())
                };
                right = right.child(self.menu_button(
                    "pr-merge",
                    label,
                    busy == Some("merge"),
                    held,
                    true,
                    &tip,
                    p,
                    cx,
                    move |this, position, window, cx| {
                        this.open_merge_menu(&merge_url, position, window, cx)
                    },
                ));
            }
            // A draft can't be merged, so GitHub's own next step stands where
            // Merge would, and the PR reads again with Merge once it's ready
            // (David Clark's fork, 25 Nov 2026).
            if pr.state == PrState::Draft {
                right =
                    right.child(self.ready_button(url, busy == Some("ready"), held, checking, cx));
            }
        }
        // The buttons go under the views when the pane's too narrow for both.
        let bar = h_flex()
            .flex_none()
            .flex_wrap()
            .px(px(14.))
            .py(px(8.))
            .gap(px(8.))
            .items_center()
            .child(tabs)
            .child(div().flex_1())
            .child(right);
        let read_at = self.prs.read_at.get(url).copied();
        v_flex()
            .flex_none()
            .child(bar)
            .when_some(read_at.filter(|_| checking), |col, at| {
                col.child(
                    div()
                        .px(px(18.))
                        .pb(px(4.))
                        .text_size(px(style::size::DETAIL))
                        .text_color(p.faint)
                        .child(format!(
                            "As it was {}. Checking GitHub for changes…",
                            ago_words(at)
                        )),
                )
            })
    }

    /// Auto-fix, the wand of the PR's row in Highlights, saying which way it
    /// is: green and "on", or plain and "off" (Mike took a plain "Auto-fix"
    /// for on, 11 Dec 2026). It opens a menu, as Merge does: on or off for
    /// this PR, and the default for PRs a thread opens. Faint, and taking no
    /// clicks, while the runner answers.
    fn auto_fix_button(
        &self,
        url: &str,
        on: bool,
        pending: bool,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let (fill, text) = if on {
            (
                Hsla {
                    a: 0.16,
                    ..style::tick_green(cx)
                },
                style::added_text(cx),
            )
        } else {
            (style::button_fill(cx), p.fg)
        };
        let mut b = div()
            .id("pr-auto-fix")
            .h(px(24.))
            .px(px(10.))
            .gap(px(5.))
            .flex()
            .items_center()
            .rounded(px(6.))
            .bg(fill)
            .text_size(px(style::size::LABEL))
            .text_color(text)
            .font_medium()
            .child(icon("wand.and.stars", 12., text))
            .child(if on { "Auto-fix on" } else { "Auto-fix off" })
            .child(icon("chevron.down", 9., text));
        if pending {
            b = b.opacity(0.6);
        } else {
            b = b.cursor_pointer();
        }
        let url = url.to_owned();
        tipped(b, auto_fix_tip(on, pending).to_owned()).on_click(cx.listener(
            move |this, e: &ClickEvent, window, cx| {
                if pending {
                    return;
                }
                let at = e.position();
                let items = this.auto_fix_menu(&url, cx);
                this.open_pr_menu(&url, items, point(at.x, at.y + px(14.)), window, cx);
            },
        ))
    }

    /// The Auto-fix button's menu: on or off for this PR, with a tick on
    /// which it is, then the default for PRs a thread opens, set from the
    /// same menu (AGENTS.md's rule for menus with a default; the runner's
    /// `prAutoFix`, left out for a runner that doesn't say).
    pub(crate) fn auto_fix_menu(&self, url: &str, cx: &App) -> Vec<crate::highlights::MenuItem> {
        use crate::highlights::{MenuAction, MenuItem};
        let Some((thread_id, on, _)) = self.pr_tab_watch(url, self.thread(cx)) else {
            return vec![];
        };
        let pick = |title: &str, to: bool| MenuItem {
            title: title.to_owned(),
            symbol: Some("wand.and.stars"),
            action: Some(MenuAction::PrAutoFix {
                url: url.to_owned(),
                thread_id: thread_id.clone(),
                on: to,
            }),
            checked: on == to,
            children: vec![],
            chrome_window: None,
        };
        let mut items = vec![
            pick(AUTO_FIX_ON, true),
            pick("Off for this pull request", false),
        ];
        let default = self.app.upgrade().and_then(|app| {
            app.read(cx)
                .runner_settings_state
                .displayed()
                .and_then(|s| s["prAutoFix"].as_bool())
        });
        if let Some(default) = default {
            let choice = |title: &str, to: bool| MenuItem {
                title: title.to_owned(),
                symbol: Some("star"),
                action: Some(MenuAction::PrAutoFixDefault { on: to }),
                checked: default == to,
                children: vec![],
                chrome_window: None,
            };
            items.push(MenuItem::separator());
            items.push(MenuItem::submenu(
                "Default",
                "star",
                vec![
                    choice("On for pull requests a thread opens", true),
                    choice("Off unless I turn it on", false),
                    MenuItem::separator(),
                    // Which repos that's in: your own, and the ones named
                    // in Settings > Code review > Pull requests.
                    MenuItem::action("Choose repos…", "gearshape", MenuAction::PrAutoFixRepos),
                ],
            ));
        }
        items
    }

    /// The specs' way into the Auto-fix menu of the PR on show: what it
    /// offers (a tick before what's picked), or with `click` one of its
    /// items chosen, the Default's among them.
    #[cfg(feature = "automation")]
    pub(crate) fn auto_fix_command(
        &mut self,
        click: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<String, String> {
        let url = self.prs.shown.clone().ok_or("no PR is showing")?;
        let offers: Vec<crate::highlights::MenuItem> = self
            .auto_fix_menu(&url, cx)
            .into_iter()
            .flat_map(|item| {
                if item.children.is_empty() {
                    vec![item]
                } else {
                    item.children
                }
            })
            .filter(|item| item.action.is_some())
            .collect();
        let Some(click) = click else {
            let lines: Vec<String> = offers
                .iter()
                .map(|i| format!("{}{}", if i.checked { "✓ " } else { "" }, i.title))
                .collect();
            return Ok(format!("ok {}", lines.join(" | ")));
        };
        let action = offers
            .into_iter()
            .find(|i| i.title == click)
            .and_then(|i| i.action)
            .ok_or_else(|| format!("the Auto-fix menu has no {click:?}"))?;
        let thread = self.thread(cx).ok_or("no thread is open")?;
        self.menu = None;
        self.run_menu_action(action, &thread, window, cx);
        Ok("ok".into())
    }

    /// Ready for review on a draft, in Merge's fill as it's what moves the
    /// PR on. It spins until GitHub has it, and does nothing while held.
    fn ready_button(
        &self,
        url: &str,
        spinning: bool,
        held: bool,
        checking: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let text = gpui::white();
        let mut b = div()
            .id("pr-ready")
            .h(px(24.))
            .px(px(10.))
            .gap(px(5.))
            .flex()
            .items_center()
            .rounded(px(6.))
            .bg(hsla(0.36, 0.45, 0.33, 1.))
            .text_size(px(style::size::LABEL))
            .text_color(text)
            .font_medium();
        if spinning {
            b = b.child(crate::spinner::TurningArc::new(11., text));
        }
        b = b.child(if spinning {
            "Marking ready…"
        } else {
            "Ready for review"
        });
        if held {
            b = b.opacity(0.7);
        } else {
            b = b.cursor_pointer();
        }
        let tip = if checking {
            CHECKING
        } else {
            "Marks the draft ready for review on GitHub, so it can be merged"
        };
        let url = url.to_owned();
        tipped(b, tip.to_owned()).on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if !held {
                this.pr_act(&url, "ready", json!({ "action": "ready" }), window, cx);
            }
        }))
    }

    /// A button that opens its menu below itself; `primary` is Merge's fill.
    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    fn menu_button(
        &self,
        id: &'static str,
        label: &str,
        spinning: bool,
        held: bool,
        primary: bool,
        tip: &str,
        p: Palette,
        cx: &mut Context<Self>,
        open: impl Fn(&mut SidePane, Point<Pixels>, &mut Window, &mut Context<SidePane>) + 'static,
    ) -> impl IntoElement {
        let fill = if primary {
            hsla(0.36, 0.45, 0.33, 1.)
        } else {
            style::button_fill(cx)
        };
        let text = if primary { gpui::white() } else { p.fg };
        let mut b = div()
            .id(id)
            .h(px(24.))
            .px(px(10.))
            .gap(px(5.))
            .flex()
            .items_center()
            .rounded(px(6.))
            .bg(fill)
            .text_size(px(style::size::LABEL))
            .text_color(text)
            .font_medium();
        if spinning {
            b = b.child(crate::spinner::TurningArc::new(11., text));
        }
        b = b
            .child(label.to_owned())
            .child(icon("chevron.down", 9., text));
        if held {
            b = b.opacity(0.7);
        } else {
            b = b.cursor_pointer();
        }
        tipped(b, tip.to_owned()).on_click(cx.listener(move |this, e: &ClickEvent, window, cx| {
            if held {
                return;
            }
            let at = e.position();
            open(this, point(at.x, at.y + px(14.)), window, cx);
        }))
    }

    fn open_merge_menu(
        &mut self,
        url: &str,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(PrLoad::Ready(pr)) = self.prs.loads.get(url) else {
            return;
        };
        let starred = rules::merge_method(&pr.merge_methods, crate::reply_links::pr_merge_method());
        let mut items: Vec<crate::highlights::MenuItem> = pr
            .merge_methods
            .iter()
            // The starred one is what the Merge button means.
            .map(|m| {
                crate::highlights::MenuItem::action(
                    m.title(),
                    if Some(*m) == starred {
                        "star.fill"
                    } else {
                        "arrow.triangle.merge"
                    },
                    crate::highlights::MenuAction::PrMerge {
                        url: url.to_owned(),
                        method: m.id().to_owned(),
                    },
                )
            })
            .collect();
        // The default, set from the same menu and marked (AGENTS.md's rule
        // for menus that pick one of several).
        items.push(crate::highlights::MenuItem::separator());
        let choices = pr
            .merge_methods
            .iter()
            .map(|m| crate::highlights::MenuItem {
                title: m.title().to_owned(),
                symbol: Some("star"),
                action: Some(crate::highlights::MenuAction::PrMergeDefault {
                    method: m.id().to_owned(),
                }),
                checked: Some(*m) == starred,
                children: vec![],
                chrome_window: None,
            })
            .collect();
        items.push(crate::highlights::MenuItem::submenu(
            "Default", "star", choices,
        ));
        self.open_pr_menu(url, items, position, window, cx);
    }

    fn open_review_menu(
        &mut self,
        url: &str,
        position: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use crate::highlights::{MenuAction, MenuItem};
        // Greyed, as it only says what will happen.
        let says = |words: &str| MenuItem {
            title: words.to_owned(),
            symbol: Some("text.bubble"),
            action: None,
            checked: false,
            children: vec![],
            chrome_window: None,
        };
        let reply = self.reply(url);
        let note = if reply.editing.is_some() {
            Some(says("Save or stop your edit first"))
        } else if reply.is_on_line() && !reply.is_empty() {
            Some(says("Post your reply on the line first"))
        } else if !reply.pictures.is_empty() {
            Some(says("Pictures only go with a comment"))
        } else {
            (!reply.is_empty()).then(|| says("Your unsent comment goes with it"))
        };
        let mut items: Vec<MenuItem> = note
            .into_iter()
            .flat_map(|note| [note, MenuItem::separator()])
            .collect();
        items.extend([
            MenuItem::action(
                "Approve",
                "checkmark",
                MenuAction::PrReview {
                    url: url.to_owned(),
                    action: "approve".into(),
                },
            ),
            MenuItem::action(
                "Request changes",
                "exclamationmark.triangle",
                MenuAction::PrReview {
                    url: url.to_owned(),
                    action: "requestChanges".into(),
                },
            ),
        ]);
        self.open_pr_menu(url, items, position, window, cx);
    }

    /// A merge or review chosen from its menu.
    pub(crate) fn pr_menu_action(
        &mut self,
        url: &str,
        action: &str,
        method: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            "merge" => {
                let Some(method) = method.and_then(MergeMethod::parse) else {
                    return;
                };
                self.pr_act(
                    url,
                    "merge",
                    json!({ "action": "merge", "method": method.id() }),
                    window,
                    cx,
                );
            }
            "approve" | "requestChanges" => {
                let needs_words = action == "requestChanges";
                let Some(body) = self.review_words(url, needs_words, cx) else {
                    return;
                };
                let key = if action == "approve" {
                    "approve"
                } else {
                    "requestChanges"
                };
                self.pr_act(
                    url,
                    key,
                    json!({ "action": action, "body": body }),
                    window,
                    cx,
                );
            }
            _ => {}
        }
    }

    fn pr_overview(
        &mut self,
        cwd: &str,
        url: &str,
        pr: &Arc<PrView>,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let now = now_ms();
        let mut col = v_flex().gap(px(0.));
        // Title, and who and when.
        col = col.child(
            div()
                .text_size(px(17.))
                .line_height(px(23.))
                .font_semibold()
                .text_color(p.fg)
                .child(pr.title.clone()),
        );
        let when = parse_ms(&pr.created_at)
            .map(|ms| format!(" · {} ago", ago(ms, now)))
            .unwrap_or_default();
        col = col.child(
            div()
                .mt(px(3.))
                .text_size(px(style::size::DETAIL))
                .text_color(p.secondary)
                .child(format!("{}{when}", pr.author)),
        );
        let error = self.prs.ui.get(url).filter(|u| !u.error_at_box);
        if let Some(e) = error.and_then(|u| u.error.clone()) {
            col = col.child(
                div()
                    .mt(px(10.))
                    .px(px(10.))
                    .py(px(7.))
                    .rounded(px(7.))
                    .bg(style::error_background(cx))
                    .text_size(px(style::size::DETAIL))
                    .text_color(style::failed_text(cx))
                    .child(e),
            );
        }
        col = col.child(self.pr_fields(url, pr, p, cx));
        col = col.child(self.pr_claude_buttons(cwd, pr, cx));
        let place = parts::Place { cwd, url, p, now };
        // The description, its <details> folded as on GitHub.
        if !pr.body.trim().is_empty() {
            let body = self.pr_body(place, body::DESCRIPTION, &pr.body, 0, cx);
            col = col.child(
                div()
                    .mt(px(16.))
                    .pt(px(12.))
                    .border_t_1()
                    .border_color(p.hairline)
                    .child(self.selectable(url, None, body, cx)),
            );
        }
        // What's happened on it.
        if !pr.activity.is_empty() || pr.lines_error.is_some() || self.has_sent(url) {
            col = col.child(self.pr_activity(place, pr, cx));
        }
        col.children(self.pr_footer(url, pr, cx)).into_any_element()
    }

    /// Branch, Status and Checks.
    fn pr_fields(
        &mut self,
        url: &str,
        pr: &Arc<PrView>,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let (checks_words, failed) = rules::checks_summary(&pr.checks);
        let mut fields = v_flex().mt(px(14.)).gap(px(7.));
        let mono = cx.theme().mono_font_family.clone();
        fields = fields.child(field(
            "Branch",
            h_flex()
                .gap(px(5.))
                .min_w_0()
                .child(
                    div()
                        .font_family(mono.clone())
                        .text_size(px(style::size::DETAIL))
                        .truncate()
                        .child(pr.head.clone()),
                )
                .child(div().text_color(p.faint).child("→"))
                .child(
                    div()
                        .font_family(mono)
                        .text_size(px(style::size::DETAIL))
                        .child(pr.base.clone()),
                )
                .child(
                    div()
                        .ml(px(4.))
                        .text_color(style::added_text(cx))
                        .child(format!("+{}", pr.additions)),
                )
                .child(
                    div()
                        .text_color(style::removed_text(cx))
                        .child(format!("−{}", pr.deletions)),
                )
                .into_any_element(),
            p,
        ));
        fields = fields.child(field(
            "Status",
            h_flex()
                .gap(px(6.))
                .items_center()
                .child(icon("arrow.triangle.pull", 11., state_colour(pr.state, cx)))
                .child(rules::status_words(pr))
                .into_any_element(),
            p,
        ));
        let to_checks = url.to_owned();
        fields.child(field(
            "Checks",
            tipped(
                div().id("pr-checks-row").cursor_pointer().child(
                    h_flex()
                        .gap(px(4.))
                        .child(checks_words)
                        .when_some(failed, |d, f| {
                            d.child(
                                div()
                                    .text_color(style::failed_text(cx))
                                    .child(format!("· {f}")),
                            )
                        }),
                ),
                "See each check",
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.prs.ui.entry(to_checks.clone()).or_default().tab = PrTab::Checks;
                cx.notify();
            }))
            .into_any_element(),
            p,
        ))
    }

    /// Claude: a thread to review it, or to work on it. Two buttons that
    /// wrap onto a second line in a narrow pane, rather than words saying
    /// what they're for: their tips say that.
    fn pr_claude_buttons(
        &mut self,
        cwd: &str,
        pr: &Arc<PrView>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let starting = self.prs.starting.is_some();
        let (review_pr, work_pr, review_cwd, work_cwd) =
            (pr.clone(), pr.clone(), cwd.to_owned(), cwd.to_owned());
        h_flex()
            .mt(px(14.))
            .flex_wrap()
            .gap(px(8.))
            .items_center()
            .child(
                crate::push_button::PushButton::new(
                    "pr-claude-work",
                    "Start a thread",
                    "A new thread in this folder, with the PR in its message box",
                )
                .small()
                .render(cx, {
                    let side = cx.entity().downgrade();
                    move |_, window, cx| {
                        let _ = side.update(cx, |this, cx| {
                            this.start_pr_draft(&work_pr, &work_cwd, window, cx)
                        });
                    }
                }),
            )
            .child(
                crate::push_button::PushButton::new(
                    "pr-claude-review",
                    "Ask Claude to review",
                    "Starts a thread in this folder that reads it and says whether to merge",
                )
                .small()
                .busy(starting)
                .render(cx, {
                    let side = cx.entity().downgrade();
                    move |_, window, cx| {
                        let _ = side.update(cx, |this, cx| {
                            this.start_pr_review(&review_pr, &review_cwd, window, cx)
                        });
                    }
                }),
            )
    }

    /// Close or Reopen, which is rare and final enough to sit at the bottom
    /// of the scroll, not beside Merge.
    fn pr_footer(
        &mut self,
        url: &str,
        pr: &Arc<PrView>,
        cx: &mut Context<Self>,
    ) -> Option<impl IntoElement> {
        if !(pr.can_merge || pr.state == PrState::Closed) || pr.state == PrState::Merged {
            return None;
        }
        let (label, action, tip) = if pr.state == PrState::Closed {
            ("Reopen", "reopen", "Opens the PR again on GitHub")
        } else {
            ("Close without merging", "close", "Closes the PR on GitHub")
        };
        let busy = self.prs.ui.get(url).and_then(|u| u.busy);
        let act_url = url.to_owned();
        let side = cx.weak_entity();
        Some(
            h_flex().mt(px(14.)).child(div().flex_1()).child(
                crate::push_button::PushButton::new("pr-close", label, tip)
                    .small()
                    .busy(busy == Some(action))
                    .render(cx, move |_, window, cx| {
                        let _ = side.update(cx, |this, cx| {
                            this.pr_act(&act_url, action, json!({ "action": action }), window, cx)
                        });
                    }),
            ),
        )
    }

    /// How tall the panel is, for the reply box's share of it.
    fn reply_height(&mut self, url: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let height = self.reply(url).height.clone();
        let side = cx.weak_entity();
        canvas(
            move |bounds, _, cx| {
                let now = f32::from(bounds.size.height);
                if (height.replace(now) - now).abs() > 1. {
                    cx.defer(move |cx| {
                        side.update(cx, |_, cx| cx.notify()).ok();
                    });
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0()
    }

    /// A markdown view kept under `key` (a block of the description or of
    /// a comment), made again only when its words change.
    fn pr_markdown(
        &mut self,
        url: &str,
        key: &str,
        text: &str,
        cx: &mut Context<Self>,
    ) -> Entity<TextViewState> {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if let Some((was, doc)) = ui.notes.get(key) {
            if was == text {
                return doc.clone();
            }
        }
        let source = text.to_owned();
        let doc = cx.new(|cx| TextViewState::markdown(&source, cx));
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        ui.notes.insert(key.to_owned(), (source, doc.clone()));
        doc
    }

    /// PR words, drawn as a reply's (`style`, from `text_styles`), their
    /// links going where a reply's go from the pane (another PR opens as
    /// its own panel).
    fn pr_text(
        &self,
        doc: &Entity<TextViewState>,
        cwd: &str,
        style: gpui_kit::base::TextViewStyle,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let side = cx.entity().downgrade();
        // Through the open gate's view, its click handler replaced by the
        // pane's, which still opens only through the gate (or as a PR panel).
        crate::open_gate::text_view(doc, crate::open_gate::Origin::ThisMac, cwd)
            .selectable(true)
            .style(style)
            .on_link_click(
                move |url: &SharedString, _: &ClickEvent, _: &mut Window, cx: &mut App| {
                    let url = url.to_string();
                    let _ = side.update(cx, |this, cx| this.follow_link(&url, cx));
                },
            )
            .image_source(pr_picture)
    }

    fn pr_diff(
        &mut self,
        url: &str,
        pr: &Arc<PrView>,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if pr.files.is_empty() && pr.files_later {
            return files_skeleton(style::primary_opacity(cx, 0.07)).into_any_element();
        }
        if pr.files.is_empty() {
            let note = pr.files_error.clone().map_or_else(
                || "No changes.".to_owned(),
                |e| format!("Couldn't read the diff: {e}"),
            );
            return div()
                .pt(px(20.))
                .text_size(px(style::size::LABEL))
                .text_color(p.secondary)
                .child(note)
                .into_any_element();
        }
        let folded = self
            .prs
            .ui
            .get(url)
            .map(|u| u.folded.clone())
            .unwrap_or_default();
        let mut col = v_flex().gap(px(6.));
        for (i, f) in pr.files.iter().enumerate() {
            let shut = folded.contains(&f.path);
            let (key, path) = (url.to_owned(), f.path.clone());
            let name = match &f.from {
                Some(from) => format!("{from} → {}", f.path),
                None => f.path.clone(),
            };
            let head = tipped(
                h_flex()
                    .id(("pr-file", i))
                    .gap(px(6.))
                    .py(px(4.))
                    .items_center()
                    .cursor_pointer()
                    .child(icon(
                        if shut {
                            "chevron.right"
                        } else {
                            "chevron.down"
                        },
                        10.,
                        p.faint,
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .font_family(cx.theme().mono_font_family.clone())
                            .text_size(px(style::size::DETAIL))
                            .child(name),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .text_color(style::added_text(cx))
                            .child(format!("+{}", f.additions)),
                    )
                    .child(
                        div()
                            .text_size(px(style::size::DETAIL))
                            .text_color(style::removed_text(cx))
                            .child(format!("−{}", f.deletions)),
                    ),
                if shut {
                    "Show this file's changes"
                } else {
                    "Hide this file's changes"
                },
            )
            .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                let ui = this.prs.ui.entry(key.clone()).or_default();
                if !ui.folded.remove(&path) {
                    ui.folded.insert(path.clone());
                }
                cx.notify();
            }));
            col = col.child(head);
            if shut {
                continue;
            }
            if f.binary {
                col = col.child(
                    div()
                        .pl(px(16.))
                        .text_size(px(style::size::DETAIL))
                        .text_color(p.secondary)
                        .child("Binary file"),
                );
            } else if !f.hunks.is_empty() {
                let diff = f.edit_diff(&format!("{url}#{i}"));
                col = col.child(
                    div()
                        .rounded(px(7.))
                        .border_1()
                        .border_color(p.card_border)
                        .py(px(4.))
                        .overflow_hidden()
                        .child(crate::rows::diff::diff_with_note(
                            SharedString::from(format!("pr-diff-{url}-{i}")),
                            std::slice::from_ref(&diff),
                            usize::MAX,
                            8.,
                            None,
                            crate::rows::diff::DiffNote::None,
                            cx,
                        )),
                );
            }
        }
        if let Some(cut) = pr.files_cut {
            col = col.child(
                div()
                    .pt(px(6.))
                    .text_size(px(style::size::DETAIL))
                    .text_color(p.secondary)
                    .child(format!("{cut} more lines are on GitHub.")),
            );
        }
        col.into_any_element()
    }

    /// Start a thread on it: the new-thread box in this thread's folder,
    /// with the PR's link and name in it for Mike to say what to do, keeping
    /// the PR panel open beside the new thread so he can read it as he writes.
    fn start_pr_draft(
        &mut self,
        pr: &PrView,
        cwd: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.start_pr_thread(&pr.url, rules::work_prompt(pr), cwd, window, cx);
    }

    /// The new-thread box with `text` in it, and the PR open beside it.
    fn start_pr_thread(
        &mut self,
        url: &str,
        text: String,
        cwd: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let (cwd, url) = (cwd.to_owned(), url.to_owned());
        app.update(cx, |app, cx| {
            app.new_thread(cx);
            app.choose_new_thread_runner(None, true, cx);
            if !cwd.is_empty() {
                app.new_thread.picks.cwd = Some(cwd.clone());
            }
            let composer = app.ensure_new_composer(window, cx);
            composer.update(cx, |c, cx| c.replace_text(text, cx));
            app.main_context_maybe_changed(cx);
            app.open_pr_panel(&url, (!cwd.is_empty()).then_some(cwd), cx);
            cx.notify();
        });
    }

    /// Ask Claude to review: a new thread in this folder that reads it and
    /// says whether to merge, opened once the runner has made it.
    fn start_pr_review(
        &mut self,
        pr: &PrView,
        cwd: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.prs.starting.is_some() {
            return;
        }
        let pr_url = pr.url.clone();
        self.prs.starting = Some(pr_url.clone());
        let params = json!({ "cwd": cwd, "text": rules::review_prompt(pr), "title": format!("Review #{}: {}", pr.number, pr.title) });
        let going = crate::call_action(self.client.clone(), "threads.create", params);
        let app = self.app.clone();
        cx.spawn_in(window, async move |this, cx| {
            let res = going.await;
            this.update_in(cx, |this, window, cx| {
                this.prs.starting = None;
                match res {
                    Ok(v) => {
                        if let (Ok(t), Some(app)) = (
                            serde_json::from_value::<ThreadSummary>(v["thread"].clone()),
                            app.upgrade(),
                        ) {
                            let cwd = t.cwd.clone();
                            app.update(cx, |app, cx| {
                                let id = t.id.clone();
                                app.store_reply_summary(t);
                                app.open(id, window, cx);
                                app.main_context_maybe_changed(cx);
                                app.open_pr_panel(&pr_url, Some(cwd), cx);
                            });
                        }
                    }
                    Err(e) => {
                        if let Some(ui) = this.prs.ui.get_mut(&pr_url) {
                            ui.error = Some(format!("Couldn't start the review: {}", e.message));
                        }
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }
}

// ---------------------------------------------------------------- dock panels

/// One PR open as a BearDock panel, drawing from `SidePane`'s shared PR cache
/// and redrawing when that PR's read or UI state changes.
pub(crate) struct PrPanelView {
    side: Entity<SidePane>,
    url: String,
    _subs: [Subscription; 3],
}

impl PrPanelView {
    fn new(
        side: Entity<SidePane>,
        url: String,
        panel: String,
        dock: &Entity<DockModel>,
        cx: &mut Context<Self>,
    ) -> Self {
        let watch = cx.observe(&side, |_, _, cx| cx.notify());
        // He's gone to another tab, or closed it: what was read is seen
        // ("New since you last looked").
        let left = cx.observe(dock, move |this: &mut Self, dock, cx| {
            if !dock.read(cx).is_showing(&panel) {
                this.side.update(cx, |s, cx| s.leave_pr(&this.url, cx));
            }
        });
        let closed = cx.on_release(|this, cx| {
            this.side.update(cx, |s, cx| s.leave_pr(&this.url, cx));
        });
        PrPanelView {
            side,
            url,
            _subs: [watch, left, closed],
        }
    }
}

impl Render for PrPanelView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.side.read(cx).needs_pr_begin(&self.url) {
            let (side, url) = (self.side.clone(), self.url.clone());
            cx.defer(move |cx| side.update(cx, |s, cx| s.begin_pr(&url, cx)));
        }
        let url = self.url.clone();
        let body = self
            .side
            .update(cx, |s, cx| s.render_pr_panel(&url, window, cx));
        div().size_full().bg(cx.theme().background).child(body)
    }
}

impl Threadbear {
    /// Opens a GitHub PR as a normal dock panel beside Highlights (or down the
    /// right if no side panel is open), tracked as a per-thread tab until Mike
    /// closes it or drags it into another group or window.
    pub(crate) fn open_pr_panel(&mut self, url: &str, cwd: Option<String>, cx: &mut Context<Self>) {
        let Some(r) = PrRef::parse(url) else { return };
        let canonical = r.url();
        let panel = r.panel_id();
        self.side.update(cx, |s, cx| {
            if let Some(cwd) = cwd {
                s.remember_pr_cwd(&canonical, cwd);
            }
            s.begin_pr(&canonical, cx);
        });
        self.dock_thread_tab(&panel, None, cx);
        cx.notify();
    }

    pub(crate) fn pr_panel_title(&self, panel: &str) -> Option<String> {
        Some(rules::panel_ref(panel)?.tab_title())
    }

    pub(crate) fn pr_panel_tip(&self, panel: &str, cx: &App) -> Option<String> {
        let r = rules::panel_ref(panel)?;
        let url = r.url();
        Some(match self.side.read(cx).pr_title(&url) {
            Some(title) => format!("{}/{}#{}: {title}", r.owner, r.repo, r.number),
            None => format!("{}/{}#{}", r.owner, r.repo, r.number),
        })
    }

    pub(crate) fn pr_panel_icon(&self, panel: &str, cx: &App) -> Option<AnyElement> {
        let url = rules::panel_url(panel)?;
        let color = self
            .side
            .read(cx)
            .pr_state(url)
            .map_or_else(|| cx.theme().muted_foreground, |s| state_colour(s, cx));
        Some(
            crate::icons::symbol("arrow.triangle.pull")
                .with_size(px(13.))
                .text_color(color)
                .into_any_element(),
        )
    }

    /// Refresh and Open on GitHub at the right end of a PR panel's dock bar.
    pub(crate) fn pr_panel_buttons(
        &mut self,
        url: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let p = palette(cx);
        let hover = p.hover;
        let fg = p.fg;
        let refreshing = self.side.read(cx).pr_refreshing(url);
        let side = self.side.clone();
        let refresh_url = url.to_owned();
        let open_url = url.to_owned();
        let mut row = h_flex().flex_none().items_center().pr(px(4.));
        if refreshing {
            let spinner = div()
                .id(SharedString::from(format!("pr-reading-{url}")))
                .size(px(26.))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .child(crate::spinner::TurningArc::new(12., p.secondary));
            row = row.child(tipped(spinner, "Reading it from GitHub".to_owned()));
        } else {
            row = row.child(
                tipped(
                    div()
                        .id(SharedString::from(format!("pr-refresh-{url}")))
                        .size(px(26.))
                        .flex()
                        .flex_none()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .hover(move |s| s.bg(hover).text_color(fg))
                        .cursor_pointer()
                        .child(icon("arrow.clockwise", style::size::LABEL, p.secondary)),
                    "Read it again from GitHub".to_owned(),
                )
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(move |_, _, cx| {
                    side.update(cx, |s, cx| s.refresh_pr(&refresh_url, cx));
                }),
            );
        }
        row = row.child(
            tipped(
                div()
                    .id(SharedString::from(format!("pr-open-{url}")))
                    .size(px(26.))
                    .flex()
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .rounded(px(6.))
                    .hover(move |s| s.bg(hover).text_color(fg))
                    .cursor_pointer()
                    .child(icon("arrow.up.right", style::size::LABEL, p.secondary)),
                "Open on GitHub".to_owned(),
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(move |_, _, cx| crate::files::open_web(&open_url, cx)),
        );
        Some(row.into_any_element())
    }

    pub(crate) fn pr_panel_view(
        &mut self,
        panel: &str,
        ghost: bool,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if ghost {
            return div()
                .size_full()
                .bg(cx.theme().background)
                .into_any_element();
        }
        let Some(url) = rules::panel_url(panel) else {
            return div().size_full().into_any_element();
        };
        let side = self.side.clone();
        let (url, dock) = (url.to_owned(), self.dock.clone());
        let view = self
            .thread_panels
            .pr_views
            .entry(panel.to_owned())
            .or_insert_with(|| {
                cx.new(|cx| PrPanelView::new(side, url, panel.to_owned(), &dock, cx))
            })
            .clone();
        AnyView::from(view).into_any_element()
    }

    #[cfg(feature = "automation")]
    pub(crate) fn pr_panels_dump(&self, cx: &App) -> Value {
        let dock = self.dock.read(cx);
        let side = self.side.read(cx);
        let list: Vec<Value> = dock
            .layout()
            .panels()
            .iter()
            .filter_map(|id| {
                let url = rules::panel_url(id)?;
                Some(json!({
                    "id": id,
                    "url": url,
                    "title": self.pr_panel_title(id),
                    "tip": self.pr_panel_tip(id, cx),
                    "showing": dock.is_showing(id),
                    "floating": dock.layout().is_floating(id),
                    "perThread": self.thread_panels.thread_tabs.contains_key(id),
                    "pr": side.prs.describe(url),
                    "autoFix": side.pr_tab_watch(url, self.pane_thread()).map(|(_, on, pending)| json!({ "on": on, "pending": pending, "default": self.runner_settings_state.displayed().and_then(|s| s["prAutoFix"].as_bool()) })),
                }))
            })
            .collect();
        json!(list)
    }
}

fn field(name: &'static str, value: AnyElement, p: Palette) -> impl IntoElement {
    h_flex()
        .gap(px(10.))
        .items_center()
        .text_size(px(style::size::LABEL))
        .child(
            div()
                .w(px(64.))
                .flex_none()
                .text_color(p.secondary)
                .child(name),
        )
        .child(div().flex_1().min_w_0().text_color(p.fg).child(value))
}

/// The Auto-fix menu's first item, which turns it on for the PR.
const AUTO_FIX_ON: &str = "On for this pull request";

/// What the PR tab's Auto-fix button says on hover, and the name the specs
/// press it by.
fn auto_fix_tip(on: bool, pending: bool) -> &'static str {
    match (pending, on) {
        (true, true) => "Auto-fix: switching on…",
        (true, false) => "Auto-fix: switching off…",
        (false, true) => "Auto-fix is on for this pull request: a conflict, failing CI or new review comments are sent to this thread to fix. Click to turn it off or change the default.",
        (false, false) => "Auto-fix is off for this pull request. Click to have this thread fix its conflicts, failing CI and review comments as they come, or to change the default.",
    }
}

/// A PR's colour by state: green while open, grey as a draft, purple
/// merged, red closed, as GitHub shows them.
pub(crate) fn state_colour(state: PrState, cx: &App) -> Hsla {
    match state {
        PrState::Open => style::tick_green(cx),
        PrState::Draft => style::secondary_text(cx),
        PrState::Merged => rgb(MERGED).into(),
        PrState::Closed => style::failed_text(cx),
    }
}

fn pr_checks(pr: &PrView, p: Palette, cx: &mut App) -> AnyElement {
    if pr.checks.is_empty() {
        return div()
            .pt(px(20.))
            .text_size(px(style::size::LABEL))
            .text_color(p.secondary)
            .child("No checks on this PR.")
            .into_any_element();
    }
    let mut col = v_flex().pt(px(4.));
    for (i, c) in pr.checks.iter().enumerate() {
        let (symbol, colour) = match c.state {
            CheckState::Passed => ("checkmark", style::tick_green(cx)),
            CheckState::Failed => ("xmark", style::failed_text(cx)),
            CheckState::Running => ("clock", style::status_progress(cx)),
            CheckState::Pending => ("circle", p.secondary),
            CheckState::Skipped => ("minus.circle", p.faint),
        };
        let mut row = h_flex()
            .id(("pr-check", i))
            .gap(px(8.))
            .py(px(5.))
            .items_center()
            .text_size(px(style::size::LABEL))
            .child(icon(symbol, 12., colour))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_color(p.fg)
                    .child(c.name.clone()),
            )
            .when_some(c.seconds, |d, s| {
                d.child(
                    div()
                        .text_size(px(style::size::DETAIL))
                        .text_color(p.faint)
                        .child(rules::duration(s)),
                )
            });
        if let Some(url) = c.url.clone() {
            let hover = p.hover;
            row = row
                .cursor_pointer()
                .rounded(px(5.))
                .hover(move |s| s.bg(hover))
                .on_click(move |_, _, cx| crate::files::open_web(&url, cx));
            col = col.child(tipped(row, "Open its log on GitHub"));
        } else {
            col = col.child(row);
        }
    }
    col.into_any_element()
}

/// A picture in a PR's words: fetched when it's one of GitHub's own, as
/// github.com would show it, and otherwise nothing, as in a reply
/// (pr_pictures.rs says why).
fn pr_picture(uri: &gpui_kit::SharedUri) -> gpui_kit::ImageSource {
    match threadbear_core::pr_pictures::picture_url(uri.as_ref()) {
        Some(url) => crate::fit_picture::web_source(url),
        None => crate::rows::markdown::picture_source(uri, false),
    }
}

/// The markdown plugin that draws `[\u{2060}](tbpr:<url>)` before a PR link
/// in a reply as GitHub's pull request mark in its state's colour (open,
/// draft, merged, closed), from what the pane knows of it; grey until the
/// runner says (`ask_pr_states`).
pub(crate) struct PrMarks;

#[derive(Clone)]
struct PrMarkRef {
    url: String,
}

impl gpui_kit::base::text::MarkdownPlugin for PrMarks {
    fn name(&self) -> &str {
        "pr-link-mark"
    }

    fn parse(
        &self,
        node: &markdown::mdast::Node,
        _cx: &gpui_kit::base::text::MarkdownParseContext<'_>,
    ) -> Option<gpui_kit::base::text::MarkdownNode> {
        let markdown::mdast::Node::Link(link) = node else {
            return None;
        };
        let url = link.url.strip_prefix(rules::MARK_SCHEME)?.to_owned();
        Some(
            gpui_kit::base::text::MarkdownNode::new("pr-link-mark", PrMarkRef { url })
                .text("")
                .markdown(""),
        )
    }

    fn render_inline(
        &self,
        node: &gpui_kit::base::text::MarkdownNode,
        _context: &gpui_kit::base::text::InlineRenderContext,
        _window: &mut Window,
        cx: &mut App,
    ) -> Option<gpui_kit::base::text::InlineElement> {
        let mark = node.data::<PrMarkRef>()?.clone();
        let app = cx
            .try_global::<crate::open_gate::GateNotices>()
            .and_then(|n| n.0.upgrade());
        let state = app.and_then(|a| a.read(cx).side.read(cx).prs.states.get(&mark.url).copied());
        let colour = state.map_or(style::faint_text(cx), |s| state_colour(s, cx));
        let mark_el = div()
            .id(SharedString::from(format!("pr-link-mark-{}", mark.url)))
            .flex_none()
            .mr(px(3.))
            .child(icon("arrow.triangle.pull", 12., colour))
            .tip(state.map_or("Pull request", PrState::words));
        Some(gpui_kit::base::text::InlineElement::new(mark_el).with_baseline(px(11.)))
    }
}

/// The PR links in a reply already read or being read (`preload_pr`, a
/// click), for the dump's `prsRead`.
#[cfg(feature = "automation")]
pub(crate) fn dump_read(text: &str, app: &crate::app::Threadbear, cx: &App) -> Option<Vec<String>> {
    let loads = &app.side.read(cx).prs.loads;
    let out: Vec<String> = rules::pr_links(text)
        .into_iter()
        .filter(|u| loads.contains_key(u))
        .collect();
    (!out.is_empty()).then_some(out)
}

/// For scripts: each PR link's mark in a reply, as "<url>: <state>" ("Pull
/// request" until the runner says), in order. None with no PR links.
#[cfg(feature = "automation")]
pub(crate) fn dump_marks(
    text: &str,
    app: &crate::app::Threadbear,
    cx: &App,
) -> Option<Vec<String>> {
    let states = &app.side.read(cx).prs.states;
    let out: Vec<String> = rules::pr_links(text)
        .into_iter()
        .map(|u| {
            format!(
                "{u}: {}",
                states.get(&u).map_or("Pull request", |s| s.words())
            )
        })
        .collect();
    (!out.is_empty()).then_some(out)
}

/// "5m ago", for how old the copy showing is.
fn ago_words(at: i64) -> String {
    match ago(at, now_ms()) {
        now if now == "now" => "just now".to_owned(),
        short => format!("{short} ago"),
    }
}

/// Grey shapes where a PR's bar, title, fields and description go, gently
/// pulsing, until it's read: the sidebar's loading rows' look
/// (sidebar.rs `render_loading_rows`). Mike asked for skeletons (19 Nov).
fn pr_skeleton(fill: Hsla) -> impl IntoElement {
    // Widths as parts of the pane, as it's often narrow.
    let bar = |w: f32, h: f32| {
        div()
            .flex_none()
            .w(relative(w))
            .h(px(h))
            .rounded_full()
            .bg(fill)
    };
    let block = |w: f32, h: f32| div().flex_none().w(px(w)).h(px(h)).rounded(px(6.)).bg(fill);
    let field = move |label: f32, value: f32| {
        h_flex()
            .w_full()
            .gap(px(14.))
            .items_center()
            .child(
                div()
                    .flex_none()
                    .w(px(label))
                    .h(px(8.))
                    .rounded_full()
                    .bg(fill),
            )
            .child(div().flex_1().child(bar(value, 8.)))
    };
    v_flex()
        .id("pr-skeleton")
        .size_full()
        .min_w_0()
        .overflow_hidden()
        .with_animation(
            "pr-skeleton",
            Animation::new(std::time::Duration::from_millis(1800))
                .repeat()
                .with_easing(bounce(ease_in_out)),
            |el, delta| el.opacity(1. - delta * 0.5),
        )
        // Nothing here may be wider than a narrow pane, or it widens the
        // whole skeleton past the pane's edge.
        .child(
            h_flex()
                .min_w_0()
                .px(px(14.))
                .py(px(8.))
                .gap(px(8.))
                .items_center()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(div().w(relative(0.6)).h(px(26.)).rounded(px(6.)).bg(fill)),
                )
                .child(block(64., 24.)),
        )
        .child(
            v_flex()
                .px(px(18.))
                .pt(px(12.))
                .gap(px(14.))
                .child(
                    v_flex()
                        .gap(px(8.))
                        .child(bar(0.85, 13.))
                        .child(bar(0.5, 13.)),
                )
                .child(field(52., 0.4))
                .child(field(52., 0.65))
                .child(field(52., 0.5))
                .child(
                    v_flex()
                        .pt(px(8.))
                        .gap(px(8.))
                        .child(bar(0.95, 8.))
                        .child(bar(0.85, 8.))
                        .child(bar(0.9, 8.))
                        .child(bar(0.55, 8.)),
                ),
        )
}

/// The Diff tab's rows while the PR's changes are read: a file's name and
/// its counts each.
fn files_skeleton(fill: Hsla) -> impl IntoElement {
    const NAMES: [f32; 4] = [0.6, 0.45, 0.7, 0.4];
    v_flex()
        .id("pr-files-skeleton")
        .w_full()
        .pt(px(6.))
        .gap(px(12.))
        .with_animation(
            "pr-files-skeleton",
            Animation::new(std::time::Duration::from_millis(1800))
                .repeat()
                .with_easing(bounce(ease_in_out)),
            |el, delta| el.opacity(1. - delta * 0.5),
        )
        .children(NAMES.into_iter().map(move |w| {
            h_flex()
                .w_full()
                .gap(px(8.))
                .items_center()
                .child(div().flex_none().size(px(9.)).rounded(px(2.)).bg(fill))
                .child(
                    div()
                        .flex_1()
                        .child(div().w(relative(w)).h(px(9.)).rounded_full().bg(fill)),
                )
                .child(
                    div()
                        .flex_none()
                        .w(px(46.))
                        .h(px(9.))
                        .rounded_full()
                        .bg(fill),
                )
        }))
}

/// PRs read before, kept between runs (`CachedPr`), one file each, so one
/// opened again shows at once while it's read again. A scripted app keeps
/// its own beside its automation file, never the user's.
mod cache {
    use std::path::PathBuf;
    use threadbear_core::pull_requests::{CachedPr, PrRef};

    /// How many are kept: the oldest go past this.
    const KEEP: usize = 200;

    fn folder() -> Option<PathBuf> {
        if crate::scripted::scripted() {
            let file = PathBuf::from(std::env::var_os("THREADBEAR_AUTOMATION")?);
            return Some(file.parent()?.join("prs"));
        }
        let home = PathBuf::from(std::env::var_os("HOME").filter(|h| !h.is_empty())?);
        Some(if cfg!(target_os = "macos") {
            home.join("Library/Caches/Threadbear/prs")
        } else {
            home.join(".cache/threadbear/prs")
        })
    }

    pub(super) fn read(url: &str) -> Option<CachedPr> {
        let name = PrRef::parse(url)?.cache_name();
        let bytes = std::fs::read(folder()?.join(name)).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    /// Written whole and moved into place, this user's only (private repos'
    /// PRs are in it), so a read never finds half.
    pub(super) fn write(kept: &CachedPr) {
        let (Some(dir), Some(r)) = (folder(), PrRef::parse(&kept.pr.url)) else {
            return;
        };
        let Ok(bytes) = serde_json::to_vec(kept) else {
            return;
        };
        if threadbear_core::private_file::write(&dir.join(r.cache_name()), &bytes).is_ok() {
            prune(&dir);
        }
    }

    fn prune(dir: &std::path::Path) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        if files.len() <= KEEP {
            return;
        }
        files.sort_by_key(|a| std::cmp::Reverse(a.0));
        for (_, path) in files.drain(KEEP..) {
            let _ = std::fs::remove_file(path);
        }
    }
}
