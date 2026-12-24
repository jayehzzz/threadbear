// The PR panel's reply box: what its buttons do. What's in it is
// reply_state.rs, and how it's drawn dock.rs; the rules (gaps, quoting,
// formatting, where a draft lands) are threadbear_core::pr_reply. Mike picked
// a box pinned to the bottom of the panel, one line until it's used, from
// three mockups (22 Dec 2026).
//
// Nothing typed is lost: the words, pictures and who they answer are kept
// per PR in `<runner home>/desktop-pr-replies.json`, a comment that's
// waiting its five seconds included, until GitHub has it. A quit inside
// those seconds brings it back as an unsent comment.

use super::reply_state::{Editing, Held, Note, Put, PAUSE};
use crate::highlights::SidePane;
use crate::now_ms;
use gpui_kit::component::input::{InputEvent, Position, TextDecoration, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::ops::Range;
use std::time::Duration;
use threadbear_core::pr_activity::list_activity_rows;
use threadbear_core::pr_code::ActivityFilter;
use threadbear_core::pr_reply::{
    self as rules, ActivitySort, EditingComment, KeptReply, Mark, ReplyTo,
};
use threadbear_core::pull_requests::{PrTab, PrView};

/// How long a comment waits with Undo before it goes.
const HOLD: Duration = Duration::from_secs(5);
/// Said when nothing's certain: no answer, or the app quit waiting for one.
const MAY_HAVE_GONE: &str =
    "This may already be on GitHub. Look for it above before you post it again.";
/// gh uploads pictures only with a comment on the PR itself.
pub(super) const NO_PICTURES_ON_LINES: &str = "Pictures can't go on a line of code. Take them off, or press × by the line to post it on the PR.";
const READING: &str = "Still reading the latest from GitHub. Try again in a moment.";

/// The cursor's place at byte `at`, as the box counts it.
fn position(text: &str, at: usize) -> Position {
    let before = text.get(..at).unwrap_or(text);
    let line = before.matches('\n').count() as u32;
    let column = before.rsplit('\n').next().unwrap_or("").chars().count() as u32;
    Position::new(line, column)
}

impl SidePane {
    // ------------------------------------------------------------ the box

    /// The box, made the first time it's drawn, with what was kept for it.
    pub(super) fn reply_input(
        &mut self,
        url: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<TextareaState> {
        let input = match self.reply(url).input.clone() {
            Some(input) => input,
            None => self.make_reply_input(url, window, cx),
        };
        if !self.reply(url).loaded {
            let kept = self
                .prs
                .kept()
                .map(|k| k.drafts.get(url).cloned().unwrap_or_default());
            if let Some(kept) = kept {
                let ui = self.reply(url);
                ui.loaded = true;
                // Typed while this app waited to take over: his words from
                // before go first.
                let typed = std::mem::take(&mut ui.text);
                ui.take_back(&kept);
                ui.aside.clone_from(&kept.aside);
                if kept.going.is_some() {
                    ui.note = Some(Note::Words(MAY_HAVE_GONE.into()));
                    ui.open = true;
                }
                if !typed.is_empty() {
                    ui.put(rules::put_back(&kept.text, &typed), true);
                }
                if let Some(edit) = kept.edit.clone() {
                    let text = edit.text.clone();
                    ui.set_images(&[]);
                    ui.set_drafts_aside();
                    ui.to = None;
                    ui.editing = Some(Editing {
                        comment: edit,
                        before: KeptReply {
                            edit: None,
                            aside: Vec::new(),
                            ..kept
                        },
                        saving: false,
                    });
                    ui.put(text, false);
                }
            }
        }
        self.settle_going(url, cx);
        if self.reply(url).put.is_some() {
            // After this frame: the box can't be written to as it's drawn.
            let (side, url) = (cx.weak_entity(), url.to_owned());
            window.defer(cx, move |window, cx| {
                side.update(cx, |this, cx| this.put_in_box(&url, window, cx))
                    .ok();
            });
        }
        input
    }

    fn make_reply_input(
        &mut self,
        url: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<TextareaState> {
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(3, 8)
                .placeholder("Comment on GitHub")
        });
        let key = url.to_owned();
        let typing = cx.subscribe(&input, move |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let text = input.read(cx).value().to_string();
                this.reply_typed(&key, text, cx);
            }
        });
        let ui = self.reply(url);
        ui.input = Some(input.clone());
        ui.typing = Some(typing);
        input
    }

    /// Puts words from a button (`put`) in the box, so ⌘Z takes them out.
    pub(super) fn put_in_box(&mut self, url: &str, window: &mut Window, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        let (Some(input), Some(put)) = (ui.input.clone(), ui.put.take()) else {
            return;
        };
        let text = ui.text.clone();
        input.update(cx, |s, cx| {
            if s.value().as_ref() != text {
                s.replace_all(text.clone(), window, cx);
            }
            if put.focus {
                s.set_cursor_position(position(&text, put.select.end), window, cx);
            }
            s.set_selected_range(put.select, cx);
        });
        if put.focus {
            crate::web_panels::keyboard_to_app(window);
        }
        self.reply_changed(url, cx);
    }

    fn reply_typed(&mut self, url: &str, text: String, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        // Words waiting to go in are newer than the box's.
        if ui.put.is_some() || ui.text == text {
            return;
        }
        ui.text = text;
        ui.confirm_gap = false;
        ui.names_shut = false;
        ui.picked_name = 0;
        self.reply_changed(url, cx);
    }

    /// After every change: kept, and checked once typing pauses.
    fn reply_changed(&mut self, url: &str, cx: &mut Context<Self>) {
        self.keep_replies_soon(cx);
        let key = url.to_owned();
        self.reply(url).check = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(PAUSE).await;
            this.update(cx, |this, cx| this.mark_reply(&key, cx)).ok();
        }));
        cx.notify();
    }

    /// Marks the gaps still to fill in, and misspelled words, as the message
    /// box does (composer_spelling.rs) but without its corrections or its
    /// right-click guesses, which are that box's own.
    fn mark_reply(&mut self, url: &str, cx: &mut Context<Self>) {
        use crate::text_services as spell;
        use threadbear_core::spelling;
        let ui = self.reply(url);
        let (Some(input), text) = (ui.input.clone(), ui.text.clone()) else {
            return;
        };
        let gaps = rules::find_gaps(&text);
        let yellow = HighlightStyle {
            background_color: Some(crate::style::status_warning(cx).opacity(0.22)),
            ..Default::default()
        };
        let mut marks: Vec<TextDecoration> = gaps
            .iter()
            .map(|r| TextDecoration::new(r.clone(), yellow))
            .collect();
        let checks = self
            .app
            .upgrade()
            .map(|a| a.read(cx).new_thread.prefs.text_checks)
            .unwrap_or_default();
        let on = spell::AVAILABLE
            && (checks.spelling || checks.grammar)
            && text.len() <= spell::MAX_CHECKED;
        if on {
            let found = spelling::without_own_words(
                &text,
                spell::check(&text, 0..text.len(), &checks, false),
            );
            let skip: Vec<Range<usize>> = gaps
                .into_iter()
                .chain(spelling::link_targets(&text))
                .collect();
            let caret = input.read(cx).cursor();
            for (range, grammar) in spelling::marks(&found, Some(caret), &skip) {
                marks.push(TextDecoration::new(
                    range,
                    crate::composer_spelling::mark_style(grammar),
                ));
            }
        }
        input.update(cx, |s, cx| s.set_text_marks(marks, cx));
    }

    /// Opens the box, ready to type in.
    pub(super) fn open_reply(&mut self, url: &str, cx: &mut Context<Self>) {
        let pr_ui = self.prs.ui.entry(url.to_owned()).or_default();
        pr_ui.tab = PrTab::Overview;
        let ui = &mut pr_ui.reply;
        ui.open = true;
        ui.preview = false;
        let end = ui.text.len();
        ui.put
            .get_or_insert(Put {
                select: end..end,
                focus: true,
            })
            .focus = true;
        cx.notify();
    }

    pub(super) fn fold_reply(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        ui.open = false;
        // Shut with nothing in it, it's the PR's box again: what's typed in
        // it next isn't for the line he'd pressed Reply on.
        if ui.editing.is_none() && ui.drafting.is_none() && ui.is_empty() {
            ui.to = None;
        }
        cx.notify();
    }

    pub(super) fn preview_reply(&mut self, url: &str, on: bool, cx: &mut Context<Self>) {
        if on {
            let ui = self.reply(url);
            (ui.open, ui.preview) = (true, true);
            cx.notify();
        } else {
            self.open_reply(url, cx);
        }
    }

    /// Adds `words` to the box as a quote, under what's there, answering
    /// whoever said them.
    pub(super) fn quote_in_reply(
        &mut self,
        url: &str,
        key: Option<&str>,
        words: &str,
        cx: &mut Context<Self>,
    ) {
        let to = key
            .zip(self.prs.ready(url))
            .and_then(|(key, pr)| ReplyTo::comment(&pr.activity, key));
        let ui = self.reply(url);
        let Some(text) = rules::add_quote(&ui.text, words) else {
            return;
        };
        if ui.editing.is_none() {
            ui.to = rules::retarget(ui.to.take(), to, ui.is_empty());
        }
        ui.put(text, true);
        self.open_reply(url, cx);
        self.keep_replies_soon(cx);
    }

    /// Quote on a comment: all of it.
    pub(super) fn quote_entry(&mut self, url: &str, key: &str, cx: &mut Context<Self>) {
        let words = self
            .prs
            .entry(url, key)
            .map(|a| rules::quotable(&a.body))
            .unwrap_or_default();
        self.quote_in_reply(url, Some(key), &words, cx);
    }

    /// "Replying to X" taken off; the words stay.
    pub(super) fn stop_replying(&mut self, url: &str, cx: &mut Context<Self>) {
        self.reply(url).to = None;
        self.keep_replies_soon(cx);
        cx.notify();
    }

    /// A formatting button or its key, on what's selected.
    pub(super) fn press_mark(
        &mut self,
        url: &str,
        mark: Mark,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let ui = self.reply(url);
        let Some(input) = ui.input.clone().filter(|_| !ui.preview) else {
            return;
        };
        input.update(cx, |s, cx| {
            let edit = rules::apply_mark(&s.value(), s.selected_range(), mark);
            s.set_selected_range(edit.range.clone(), cx);
            s.replace(edit.text, window, cx);
            s.set_selected_range(edit.select, cx);
            s.focus(window, cx);
        });
        crate::web_panels::keyboard_to_app(window);
        let text = input.read(cx).value().to_string();
        self.reply_typed(url, text, cx);
    }

    /// The names to offer for an `@` being typed, and where it is.
    pub(super) fn offer_names(&self, url: &str, cx: &App) -> Option<(Range<usize>, Vec<String>)> {
        let ui = &self.prs.ui.get(url)?.reply;
        if ui.names_shut || ui.preview || !ui.open || ui.put.is_some() {
            return None;
        }
        let input = ui.input.as_ref()?.read(cx);
        if !input.selected_range().is_empty() {
            return None;
        }
        let (range, typed) = rules::mention_at(&ui.text, input.cursor())?;
        let names = rules::suggest_people(&rules::list_people(self.prs.ready(url)?), &typed);
        (!names.is_empty()).then_some((range, names))
    }

    pub(super) fn pick_name(
        &mut self,
        url: &str,
        name: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((range, _)) = self.offer_names(url, cx) else {
            return;
        };
        let Some(input) = self.reply(url).input.clone() else {
            return;
        };
        input.update(cx, |s, cx| {
            s.set_selected_range(range, cx);
            s.replace(format!("@{name} "), window, cx);
            s.focus(window, cx);
        });
        crate::web_panels::keyboard_to_app(window);
        let text = input.read(cx).value().to_string();
        self.reply_typed(url, text, cx);
    }

    // ------------------------------------------------------------ sending

    /// Comment, or Save on an edit. With a gap left it asks once first.
    pub(super) fn press_comment(&mut self, url: &str, cx: &mut Context<Self>) {
        if self.reply(url).editing.is_some() {
            return self.save_comment_edit(url, cx);
        }
        let ui = self.reply(url);
        if ui.held.is_some() {
            ui.note = Some(Note::Words(
                "Your last comment is still on its way. This one can go after it.".into(),
            ));
            return cx.notify();
        }
        if ui.is_empty() {
            return self.open_reply(url, cx);
        }
        if ui.pictures.iter().any(|p| p.path.is_none()) {
            ui.note = Some(Note::Words("A picture is still coming in.".into()));
            return cx.notify();
        }
        if ui.is_on_line() && !ui.pictures.is_empty() {
            ui.open = true;
            ui.say(NO_PICTURES_ON_LINES);
            return cx.notify();
        }
        if ui.gaps() > 0 && !ui.confirm_gap {
            (ui.confirm_gap, ui.open) = (true, true);
            return cx.notify();
        }
        let twice = ui
            .going
            .as_ref()
            .is_some_and(|g| g.taken_out_of(&ui.text).is_some());
        if twice && !ui.warned {
            (ui.warned, ui.open) = (true, true);
            ui.note = Some(Note::Words(MAY_HAVE_GONE.into()));
            return self.load_pr(url, cx);
        }
        let (id, on_line) = (ui.next_id(), ui.is_on_line());
        ui.held = Some(Held {
            id,
            text: ui.text.trim().to_owned(),
            images: ui.images(),
            to: ui.to.take(),
            sending: false,
            sent_at: 0,
            posted_at: None,
        });
        ui.pictures.clear();
        self.empty_reply(url, cx);
        self.reply(url).open = false;
        self.prs.ui.entry(url.to_owned()).or_default().error = None;
        self.keep_replies(cx);
        // A reply shows on its line, which is where he is.
        if !on_line {
            self.unfilter_for_comment(url);
            self.scroll_to_comment(url);
        }
        let key = url.to_owned();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(HOLD).await;
            this.update(cx, |this, cx| this.send_comment(&key, id, cx))
                .ok();
        })
        .detach();
        cx.notify();
    }

    /// The box emptied: what was in it has gone.
    fn empty_reply(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        ui.put(String::new(), false);
        ui.before_draft = None;
        ui.drafted = None;
        ui.spare_draft = None;
        ui.drafting = None;
        ui.note = None;
        (ui.going, ui.warned) = (None, false);
        self.keep_replies_soon(cx);
    }

    /// A comment that may have gone, once a read of the PR shows it did: out
    /// of the box, so it isn't posted twice. Not while an edit has the box.
    fn settle_going(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        if ui.aside.iter().any(|a| a.going.is_some()) && !self.prs.from_cache.contains(url) {
            if let Some(pr) = self.prs.ready(url).cloned() {
                if rules::settle_aside(&mut self.reply(url).aside, &pr.activity) {
                    self.keep_replies_soon(cx);
                }
            }
        }
        let ui = self.reply(url);
        if ui.editing.is_some() || ui.held.is_some() {
            return;
        }
        let Some(going) = ui.going.clone() else {
            return;
        };
        if self.prs.from_cache.contains(url)
            || !self
                .prs
                .ready(url)
                .is_some_and(|pr| going.went_through(&pr.activity))
        {
            return;
        }
        let ui = self.reply(url);
        (ui.going, ui.warned) = (None, false);
        if let Some(rest) = going.taken_out_of(&ui.text) {
            ui.pictures
                .retain(|p| p.path.as_ref().is_none_or(|p| !going.images.contains(p)));
            // What's left is for where it was going.
            if rest.is_empty() {
                ui.to = None;
            }
            ui.put(rest, false);
            ui.note = Some(Note::Words(
                "That comment did reach GitHub, so it's been taken out of here.".into(),
            ));
            let ui = self.prs.ui.entry(url.to_owned()).or_default();
            if ui.error_at_box {
                ui.error = None;
            }
        }
        self.keep_replies_soon(cx);
    }

    /// The words sent with a review: out of the box, unless he's typed since.
    pub(super) fn review_sent(&mut self, url: &str, sent: &str, cx: &mut Context<Self>) {
        // With no words to send, what's in the box came after.
        if !sent.is_empty() && self.reply(url).text == sent {
            self.reply(url).to = None;
            self.empty_reply(url, cx);
        }
    }

    /// Undo while a comment waits: it goes back in the box.
    pub(super) fn undo_comment(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        if ui.held.as_ref().is_none_or(|h| h.sending) {
            return;
        }
        if let Some(held) = ui.held.take() {
            ui.put_held_back(held, None, true);
        }
        self.keep_replies(cx);
        cx.notify();
    }

    /// A comment put to one side goes in the box, and what's there takes its
    /// place.
    pub(super) fn use_aside(&mut self, url: &str, at: usize, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        if ui.editing.is_some() {
            ui.say("Save or stop your edit first.");
            return cx.notify();
        }
        if ui.pictures.iter().any(|p| p.path.is_none()) {
            ui.say("A picture is still coming in.");
            return cx.notify();
        }
        if at >= ui.aside.len() {
            return;
        }
        let kept = ui.aside.remove(at);
        ui.swap_in(&kept);
        ui.note = kept
            .going
            .is_some()
            .then(|| Note::Words(MAY_HAVE_GONE.into()));
        self.open_reply(url, cx);
        self.keep_replies_soon(cx);
    }

    pub(super) fn drop_aside(&mut self, url: &str, at: usize, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        if at < ui.aside.len() {
            ui.aside.remove(at);
        }
        self.keep_replies_soon(cx);
        cx.notify();
    }

    /// Its five seconds are up.
    fn send_comment(&mut self, url: &str, id: u64, cx: &mut Context<Self>) {
        // The new app has it, as an unsent comment: sending it from here
        // too could post it twice.
        if crate::handover::handed_over() {
            return;
        }
        let Some(held) = self
            .reply(url)
            .held
            .as_mut()
            .filter(|h| h.id == id && !h.sending)
        else {
            return;
        };
        (held.sending, held.sent_at) = (true, now_ms());
        let mut params = match held.thread() {
            Some(thread) => {
                json!({ "url": url, "action": "reply", "thread": thread, "body": held.text })
            }
            None => json!({ "url": url, "action": "comment", "body": held.text }),
        };
        if !held.images.is_empty() {
            params["images"] = json!(held.images);
        }
        let going = crate::call_action(self.client.clone(), "github.prAct", params);
        // Kept as one that may have gone, from here until there's an answer.
        self.keep_replies(cx);
        let key = url.to_owned();
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                let ui = this.reply(&key);
                let Some(mut held) = ui.held.take() else {
                    return;
                };
                match res {
                    Ok(v) => {
                        held.posted_at = Some(now_ms());
                        if v["pending"] == json!(true) {
                            ui.say("GitHub added this to the review you've started there. It shows once you submit that review.");
                        } else {
                            ui.posted.push(held);
                        }
                        this.prs.status.remove(&key);
                        this.load_pr(&key, cx);
                    }
                    Err(e) => {
                        use threadbear_client::runner::{CLOSED, TIMED_OUT};
                        let unsure = matches!(e.code, CLOSED | TIMED_OUT);
                        // Whatever was said, the PR is read again to see: gh
                        // can be stopped just after GitHub took it.
                        let going = held.going();
                        if ui.put_held_back(held, Some(going), false) {
                            ui.warned = !unsure;
                            if unsure {
                                ui.note = Some(Note::Words(MAY_HAVE_GONE.into()));
                            }
                        }
                        this.load_pr(&key, cx);
                        this.reply_error(&key, e.message);
                    }
                }
                this.keep_replies(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// An error of the box's, or a comment's, shown over the box.
    pub(super) fn reply_error(&mut self, url: &str, message: String) {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        ui.error = Some(message);
        ui.error_at_box = true;
    }

    /// `pr` is in, by a read that began at `began`: comments GitHub had by
    /// then are in it, but for a reply on a line when those weren't all read.
    pub(super) fn drop_posted(&mut self, url: &str, pr: &PrView, began: i64) {
        self.reply(url).posted.retain(|h| {
            let missed = pr.lines_error.is_some()
                && h.thread().is_some()
                && !h.going().went_through(&pr.activity);
            missed || h.posted_at.is_some_and(|at| at > began)
        });
    }

    /// A comment that's just been pressed shows whatever the filter is.
    fn unfilter_for_comment(&mut self, url: &str) {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if ui.filter != ActivityFilter::People {
            ui.filter = ActivityFilter::Everything;
        }
    }

    /// To where the new comment shows: the end with the oldest first, or
    /// Activity's top with the newest.
    fn scroll_to_comment(&mut self, url: &str) {
        let sort = self.prs.sort();
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        match sort {
            ActivitySort::Oldest => ui.scroll.scroll_to_bottom(),
            ActivitySort::Newest => {
                if let Some(heading) = ui.reply.heading.get() {
                    let mut to = ui.scroll.offset();
                    to.y -= heading.top() - ui.scroll.bounds().top();
                    to.y = to.y.min(gpui_kit::px(0.));
                    ui.scroll.set_offset(to);
                }
            }
        }
    }

    // ------------------------------------------------------------ editing

    /// Edit on a comment of yours: its words in the box, with what was there
    /// put aside until it's saved or stopped.
    pub(super) fn start_edit(&mut self, url: &str, key: &str, cx: &mut Context<Self>) {
        let Some((id, body)) = self
            .prs
            .entry(url, key)
            .filter(|a| a.mine)
            .and_then(|a| Some((a.id.clone()?, a.body.clone())))
        else {
            return;
        };
        // One from the last run may have changed on GitHub since: saving
        // would put its old words back.
        let why = if self.prs.from_cache.contains(url) {
            Some(READING)
        } else if self.reply(url).pictures.iter().any(|p| p.path.is_none()) {
            Some("A picture is still coming in. Edit once it's here.")
        } else {
            None
        };
        if let Some(why) = why {
            self.reply(url).note = Some(Note::Words(why.into()));
            return cx.notify();
        }
        self.stop_edit(url, cx);
        if self.reply(url).editing.is_some() {
            return;
        }
        let ui = self.reply(url);
        let before = ui.in_box();
        ui.to = None;
        ui.pictures.clear();
        ui.drafting = None;
        ui.set_drafts_aside();
        ui.note = None;
        ui.editing = Some(Editing {
            comment: EditingComment {
                id,
                key: key.to_owned(),
                text: body.clone(),
            },
            before,
            saving: false,
        });
        ui.put(body, true);
        self.open_reply(url, cx);
        self.keep_replies_soon(cx);
    }

    /// Escape or × on an edit. Not while it's being saved: the answer needs
    /// it, to give the words back if GitHub says no.
    pub(super) fn stop_edit(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        if ui.editing.as_ref().is_some_and(|e| e.saving) {
            ui.note = Some(Note::Words("Your edit is still being saved.".into()));
            return cx.notify();
        }
        self.end_edit(url, cx);
    }

    /// The edit's done with: what was in the box before comes back.
    fn end_edit(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        let Some(editing) = ui.editing.take() else {
            return;
        };
        ui.take_back(&editing.before);
        ui.open = !ui.is_empty();
        // Shut, it's the PR's box again, as when it's folded.
        if !ui.open {
            ui.to = None;
        }
        self.keep_replies_soon(cx);
        cx.notify();
    }

    fn save_comment_edit(&mut self, url: &str, cx: &mut Context<Self>) {
        let ui = self.reply(url);
        let body = ui.text.trim().to_owned();
        let Some(editing) = ui.editing.as_mut().filter(|e| !e.saving) else {
            return;
        };
        if body.is_empty() {
            ui.note = Some(Note::Words("A comment can't be empty.".into()));
            return cx.notify();
        }
        editing.saving = true;
        let id = editing.comment.id.clone();
        self.prs.ui.entry(url.to_owned()).or_default().error = None;
        let params = json!({ "url": url, "action": "edit", "id": id, "body": body });
        let going = crate::call_action(self.client.clone(), "github.prAct", params);
        let key = url.to_owned();
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                match res {
                    Ok(_) => {
                        let ui = this.reply(&key);
                        // Typed on while it was being saved: that's still
                        // to save.
                        let more = ui.text.trim() != body;
                        if let Some(editing) = &mut ui.editing {
                            editing.saving = false;
                        }
                        ui.note = None;
                        this.prs.change_entry(&key, &id, |a| a.body = body);
                        if !more {
                            this.end_edit(&key, cx);
                        }
                        this.load_pr(&key, cx);
                    }
                    Err(e) => {
                        if let Some(editing) = &mut this.reply(&key).editing {
                            editing.saving = false;
                        }
                        this.reply_error(&key, e.message);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    // ---------------------------------------------------------- reactions

    /// Your reaction on a comment, on or off: drawn at once, and put back if
    /// GitHub says no.
    pub(super) fn react(
        &mut self,
        url: &str,
        id: &str,
        content: &str,
        on: bool,
        cx: &mut Context<Self>,
    ) {
        let what = (id.to_owned(), content.to_owned());
        self.reply(url).reacting.insert(what.clone(), on);
        let params =
            json!({ "url": url, "action": "react", "id": id, "content": content, "on": on });
        let going = crate::call_action(self.client.clone(), "github.prAct", params);
        let key = url.to_owned();
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                let pending = &mut this.reply(&key).reacting;
                // Pressed again since: the later one's answer settles it.
                if pending.get(&what) == Some(&on) {
                    pending.remove(&what);
                }
                match res {
                    Ok(_) => this.prs.change_entry(&key, &what.0, |a| {
                        a.reactions = rules::with_reaction(&a.reactions, &what.1, on);
                    }),
                    Err(e) => this.reply_error(&key, e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// The words for a review (Approve, Request changes), or none after
    /// saying over the box why it can't go yet.
    pub(super) fn review_words(
        &mut self,
        url: &str,
        needs_words: bool,
        cx: &mut Context<Self>,
    ) -> Option<String> {
        let ui = self.reply(url);
        let why = if ui.editing.is_some() {
            "Save your edit or stop it first, then review."
        } else if ui.is_on_line() && !ui.is_empty() {
            "What's typed here is a reply on a line of code. Post it with Reply first, then review."
        } else if !ui.pictures.is_empty() {
            "Pictures only go with a comment, not a review. Post them with Comment, or take them off."
        } else if needs_words && ui.text.trim().is_empty() {
            // What he types next is for the review.
            ui.to = None;
            "Say what to change here, then Request changes."
        } else if ui.gaps() > 0 && !ui.confirm_gap {
            ui.confirm_gap = true;
            "There's still a gap to fill in. Choose it again to send it with the gap."
        } else {
            return Some(ui.text.clone());
        };
        ui.note = Some(Note::Words(why.into()));
        self.open_reply(url, cx);
        None
    }
}

/// The rows as drawn, and the row "New since you last looked" goes above.
pub(super) fn drawn_rows(
    pr: &PrView,
    sort: ActivitySort,
    filter: ActivityFilter,
    seen: Option<i64>,
) -> (
    Vec<threadbear_core::pr_activity::ActivityRow>,
    Option<usize>,
) {
    let rows = rules::order_rows(list_activity_rows(&pr.activity, filter, seen), sort);
    // With only what's new showing there's nothing to part it from.
    let line = (filter != ActivityFilter::New)
        .then(|| rules::place_new_line(&rows, &pr.activity, seen, sort))
        .flatten();
    (rows, line)
}
