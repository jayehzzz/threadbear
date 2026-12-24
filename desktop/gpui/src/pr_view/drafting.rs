// Draft reply: words written by the runner (`github.prDraft`) for the reply
// box, never posted by themselves, and never put over words typed since.

use super::reply_state::{Drafting, Note, ReplyUi};
use crate::highlights::SidePane;
use gpui_kit::*;
use serde_json::json;
use threadbear_core::pr_reply::{self as rules, DraftLanding, DraftReads};

impl SidePane {
    /// Draft reply: words from the runner, into the box. Pressed while one's
    /// being written, it stops it.
    pub(super) fn draft_reply(&mut self, url: &str, cx: &mut Context<Self>) {
        let reads = self.prs.reads();
        let thread = self.thread(cx).map(|t| t.id);
        let ui = self.reply(url);
        if ui.drafting.take().is_some() {
            return cx.notify();
        }
        if ui.editing.is_some() {
            return;
        }
        // A draft he hasn't touched is written again from his own words,
        // not from the draft.
        let asked = match (&ui.before_draft, &ui.drafted) {
            (Some(before), Some(drafted)) if *drafted == ui.text => before.clone(),
            _ => ui.text.clone(),
        };
        let id = ui.next_id();
        ui.drafting = Some(Drafting {
            id,
            to: ui.to.clone(),
            was: ui.text.clone(),
            before: asked.clone(),
        });
        (ui.open, ui.preview, ui.note) = (true, false, None);
        let mut params = json!({ "url": url });
        if !asked.trim().is_empty() {
            params["text"] = json!(asked);
        }
        if let Some(to) = ui.to.as_ref().and_then(|t| t.id.as_ref()) {
            params["replyTo"] = json!(to);
        }
        if let Some(thread) = thread.filter(|_| reads == DraftReads::Thread) {
            params["threadId"] = json!(thread);
        }
        self.prs.ui.entry(url.to_owned()).or_default().error = None;
        let going = crate::call_action(self.client.clone(), "github.prDraft", params);
        let key = url.to_owned();
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                let ui = this.reply(&key);
                let Some(drafting) = ui.drafting.take_if(|d| d.id == id) else {
                    return;
                };
                match res {
                    Ok(v) => {
                        let words = v["text"].as_str().unwrap_or_default();
                        ui.note = v["note"].as_str().map(|n| Note::Words(n.to_owned()));
                        if words.trim().is_empty() {
                            this.reply_error(&key, "The draft came back empty. Try again.".into());
                        } else {
                            ui.land(&drafting, words);
                        }
                    }
                    Err(e) if e.code == -32601 => this.reply_error(
                        &key,
                        "This runner can't draft replies yet. Update it first.".into(),
                    ),
                    Err(e) => this.reply_error(&key, e.message),
                }
                this.keep_replies_soon(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// Undo draft: his exact words back. A draft he's changed is kept to
    /// one side, as those are his words too.
    pub(super) fn undo_draft(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        if ui.editing.is_some() {
            return;
        }
        let Some(before) = ui.before_draft.take() else {
            return;
        };
        let changed = ui.drafted.take().is_some_and(|d| d != ui.text);
        ui.spare_draft = (changed && !ui.text.trim().is_empty()).then(|| ui.text.clone());
        ui.put(before, true);
        self.open_reply(url, cx);
        self.keep_replies_soon(cx);
    }

    /// The draft kept to one side goes in, and what was there can come back.
    pub(super) fn use_spare_draft(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        // An edit is of a comment that's up already: a draft never goes there.
        if ui.editing.is_some() {
            return;
        }
        let Some(draft) = ui.spare_draft.take() else {
            return;
        };
        ui.before_draft = Some(ui.text.clone());
        ui.drafted = Some(draft.clone());
        ui.put(draft, true);
        self.open_reply(url, cx);
        self.keep_replies_soon(cx);
    }

    pub(super) fn drop_spare_draft(&mut self, url: &str, cx: &mut Context<Self>) {
        self.reply(url).spare_draft = None;
        self.keep_replies_soon(cx);
        cx.notify();
    }

    pub(super) fn switch_reads(&mut self, cx: &mut Context<Self>) {
        if let Some(kept) = self.prs.kept() {
            kept.reads = match kept.reads {
                DraftReads::Thread => DraftReads::Pr,
                DraftReads::Pr => DraftReads::Thread,
            };
        }
        self.keep_replies_soon(cx);
        cx.notify();
    }
}

impl ReplyUi {
    /// A draft that's come: into the box, or to one side if he's typed since
    /// it was asked for, or it's now answering someone else.
    fn land(&mut self, asked: &Drafting, words: &str) {
        match rules::land_draft(&asked.before, &asked.was, &self.text, words) {
            DraftLanding::Box(text) if asked.to != self.to => self.spare_draft = Some(text),
            DraftLanding::Box(text) => {
                self.before_draft = Some(asked.before.clone());
                self.drafted = Some(text.clone());
                self.spare_draft = None;
                self.put(text, false);
            }
            DraftLanding::Waits(text) => self.spare_draft = Some(text),
        }
    }
}
