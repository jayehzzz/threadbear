// What the reply boxes keep between runs, in one file of their own in the
// runner's home: unsent comments, how far each PR was read, and two settings
// for every PR (the order of Activity, and what a draft reads).

use super::reply_state::PAUSE;
use super::{PrLoad, PrPanes};
use crate::highlights::SidePane;
use gpui_kit::*;
use std::path::PathBuf;
use std::sync::Arc;
use threadbear_core::pr_activity::activity_key;
use threadbear_core::pr_code::{find_said, find_said_mut};
use threadbear_core::pr_reply::{self as rules, ActivitySort, DraftReads, KeptReplies, KeptReply};
use threadbear_core::pull_requests::{PrActivity, PrView};

fn kept_path() -> PathBuf {
    threadbear_client::config::RunnerConfig::from_env()
        .home
        .join("desktop-pr-replies.json")
}

impl PrPanes {
    /// The settings, last looks and unsent comments, read the first time.
    /// None while an incoming app waits: they're the outgoing app's until
    /// it hands over (handover.rs).
    pub(super) fn kept(&mut self) -> Option<&mut KeptReplies> {
        if crate::handover::waiting() {
            return None;
        }
        Some(self.kept.get_or_insert_with(|| {
            KeptReplies::parse(&std::fs::read(kept_path()).unwrap_or_default())
        }))
    }

    pub(super) fn sort(&self) -> ActivitySort {
        self.kept.as_ref().map(|k| k.sort).unwrap_or_default()
    }

    pub(super) fn reads(&self) -> DraftReads {
        self.kept.as_ref().map(|k| k.reads).unwrap_or_default()
    }

    pub(super) fn ready(&self, url: &str) -> Option<&Arc<PrView>> {
        match self.loads.get(url) {
            Some(PrLoad::Ready(pr)) => Some(pr),
            _ => None,
        }
    }

    pub(super) fn entry(&self, url: &str, key: &str) -> Option<&PrActivity> {
        find_said(&self.ready(url)?.activity, |a| activity_key(a) == key).map(|(a, _)| a)
    }

    /// A change to a comment GitHub has taken, before the PR's read again.
    pub(super) fn change_entry(
        &mut self,
        url: &str,
        id: &str,
        change: impl FnOnce(&mut PrActivity),
    ) {
        if let Some(PrLoad::Ready(pr)) = self.loads.get_mut(url) {
            let activity = &mut Arc::make_mut(pr).activity;
            if let Some(a) = find_said_mut(activity, |a| a.id.as_deref() == Some(id)) {
                change(a);
            }
        }
    }

    /// A line of code's comment GitHub has resolved or opened again, before
    /// the PR's read again: it folds, however it was before.
    pub(super) fn mark_resolved(&mut self, url: &str, thread: &str, on: bool) {
        let Some(PrLoad::Ready(pr)) = self.loads.get_mut(url) else {
            return;
        };
        // A read already on its way may still have it as it was.
        self.first_read.insert(url.to_owned(), self.reads_begun + 1);
        let hit = Arc::make_mut(pr)
            .activity
            .iter_mut()
            .find(|a| a.code.as_ref().is_some_and(|c| c.thread == thread));
        let Some(a) = hit else { return };
        if let Some(code) = &mut a.code {
            code.resolved = on;
        }
        if let Some(ui) = self.ui.get_mut(url).filter(|_| on) {
            ui.flipped.remove(&activity_key(a));
        }
    }
}

impl SidePane {
    /// Writes the file a moment from now, once typing pauses.
    pub(super) fn keep_replies_soon(&mut self, cx: &mut Context<Self>) {
        self.prs.keep_soon = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(PAUSE).await;
            this.update(cx, |this, cx| this.keep_replies(cx)).ok();
        }));
    }

    /// Writes the file now: every box's words, and what the file had for
    /// PRs not opened this run.
    pub(crate) fn keep_replies(&mut self, cx: &mut Context<Self>) {
        self.prs.keep_soon = None;
        if crate::handover::handed_over() {
            return;
        }
        let drafts: Vec<(String, KeptReply)> = self
            .prs
            .ui
            .iter()
            .filter(|(_, ui)| ui.reply.loaded)
            .map(|(url, ui)| (url.clone(), ui.reply.kept()))
            .collect();
        // Nothing read or changed this run: nothing to write.
        if self.prs.kept.is_none() && drafts.is_empty() {
            return;
        }
        let Some(kept) = self.prs.kept() else { return };
        for (url, draft) in drafts {
            kept.set_draft(&url, draft);
        }
        let written = serde_json::to_vec(kept)
            .map_err(std::io::Error::other)
            .and_then(|data| threadbear_core::private_file::write(&kept_path(), &data));
        match written {
            Ok(()) => self.prs.keep_failed = false,
            // Said once, not on every key.
            Err(e) if !self.prs.keep_failed => {
                self.prs.keep_failed = true;
                // Later: the app may be in the middle of its own update (a
                // handover), and telling it now would borrow it twice.
                let app = self.app.clone();
                cx.defer(move |cx| {
                    app.update(cx, |app, cx| {
                        app.show_error(format!("Couldn't save your unsent PR comment: {e}"), cx)
                    })
                    .ok();
                });
            }
            Err(_) => {}
        }
    }

    /// Quitting: the PRs on show have been looked at, and what's typed is
    /// written.
    pub(crate) fn close_replies(&mut self, cx: &mut Context<Self>) {
        if crate::handover::handed_over() {
            return;
        }
        let showing: Vec<String> = self
            .prs
            .ui
            .iter()
            .filter(|(_, ui)| ui.reply.looking)
            .map(|(url, _)| url.clone())
            .collect();
        for url in showing {
            self.leave_pr(&url, cx);
        }
        self.keep_replies(cx);
    }

    /// The PR shows: how far he'd got last time is fixed for this look, so
    /// the line stays put while he reads.
    pub(super) fn look_at_pr(&mut self, url: &str) {
        if self.reply(url).looking {
            return;
        }
        let Some(seen) = self.prs.kept().map(|k| k.seen.get(url).copied()) else {
            return;
        };
        let ui = self.reply(url);
        (ui.looking, ui.seen) = (true, seen);
    }

    /// The PR stopped showing: he's seen as far as what was read.
    pub(crate) fn leave_pr(&mut self, url: &str, cx: &mut Context<Self>) {
        let Some(ui) = self.prs.ui.get_mut(url).filter(|u| u.reply.looking) else {
            return;
        };
        ui.reply.looking = false;
        ui.filter = Default::default();
        let Some(up_to) = self.prs.ready(url).and_then(|pr| rules::seen_up_to(pr)) else {
            return;
        };
        if let Some(kept) = self.prs.kept() {
            kept.mark_seen(url, up_to);
        }
        self.keep_replies_soon(cx);
    }
}
