// The open card at the top of the composer (ComposerCard.swift, with the
// card's text and buttons from RowRenderer.asksText): Needs you with its asks,
// or Done with its follow-ups, drawn as ordinary elements. The Swift app's card
// is one attributed string with buttons drawn in it; here each ask is a block,
// which is how the transcript's rows are built too.
use crate::composer::Composer;
use crate::style;
use gpui_kit::assets::IconName;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::input::{Enter, InputEvent, Textarea, TextareaState};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::{Duration, Instant};
use threadbear_core::composer::{self, OWN_ANSWER};
use threadbear_core::reducer::{Ask, AskNote, AskRule, AsksCard, RowContent};

/// What Mike has picked on the open card, kept with the composer so it
/// survives moving to another thread and back (AppModel's askPicks, nextPicks
/// and collapsedCards).
#[derive(Default)]
pub(crate) struct CardState {
    pub(crate) source_seq: Option<i64>,
    // Unsent notes belong to the question, even if the next turn moves it.
    questions: Vec<Ask>,
    /// The card these are for.
    pub(crate) seq: Option<i64>,
    pub(crate) picks: BTreeMap<i64, i64>,
    pub(crate) notes: BTreeMap<i64, AskNote>,
    pub(crate) next_picks: BTreeSet<i64>,
    pub(crate) explain: BTreeSet<i64>,
    /// Follow-ups started in a new thread from their ⋯ menu
    /// (`threads.carryOn`): on their way, then the thread each made.
    carried: BTreeMap<i64, CarriedOn>,
    /// Whether the open asks card in the transcript is currently scrolled out
    /// of view, so the composer shows the slim sticky jump bar and picked chips.
    pub(crate) offscreen: bool,
    /// Pre-extracted pane info while `ThreadPane::render_item` draws the open
    /// asks card, so `AskHost` never reads back into the pane mid-update.
    render_ctx: Option<TranscriptCardRenderCtx>,
    /// The answer just picked with a click: its row's circle pops. Never set under Reduce
    /// Motion. Timed from the first frame that draws it (`pick_started`),
    /// not from the click, so a click that holds the main thread delays the
    /// motion rather than eating it, as the archive flight's is.
    picked: Option<(usize, i64)>,
    pick_started: std::cell::Cell<Option<Instant>>,
    /// The follow-up just ticked on the done card, the same.
    ticked: Option<usize>,
    tick_started: std::cell::Cell<Option<Instant>>,
    /// The last answer tick animation, for scripts (`dump`'s `juice`).
    pub(crate) last_fill: Option<(usize, i64)>,
    /// The ask a paged card is showing.
    pub(crate) page: usize,
    /// A press on ‹ or › came while the cursor was in the showing ask's
    /// box: the press itself takes the cursor before the click turns the
    /// page (`turn_page`).
    arrow_from_box: bool,
    /// The slide between two pages while it's going (CardDeck).
    slide: Option<PageSlide>,
    slide_serial: u64,
    /// The boxes under "Something else", by ask.
    inputs: HashMap<usize, Entity<TextareaState>>,
    /// Where each box is on screen, measured as it's drawn.
    box_bounds: BoxBounds,
    subs: Vec<Subscription>,
}

/// A follow-up's Start it in a new thread, from the click to the runner's
/// answer.
#[derive(Clone)]
enum CarriedOn {
    Starting,
    /// The new thread's id.
    Started(String),
}

/// How wide a follow-up's ⋯ menu is: its words fit, and the menu's right
/// edge sits under the ⋯ (A of Mike's mockups, 21 Dec 2026).
const FOLLOW_UP_MENU_WIDTH: f32 = 230.;

/// A follow-up's ⋯: faint at rest, brighter while the pointer's on its row
/// (`group`), filled under the pointer or while its menu's open. A trigger
/// `dropdown_menu` can open a menu from, as `MenuLabel` is.
#[derive(IntoElement)]
struct MoreDots {
    inner: Stateful<Div>,
    bright: Hsla,
    fill: Hsla,
}

impl MoreDots {
    /// `on`: Ask what this means is on for the row, so the ⋯ is in the
    /// accent, as the row's ? was, and says so without opening it.
    fn new(id: SharedString, group: SharedString, on: bool, open: bool, cx: &App) -> Self {
        let (bright, fill) = (style::label_text(cx), style::hover_fill(cx));
        let (rest, row_hover) = if on {
            (style::accent(cx), style::accent(cx))
        } else {
            (style::faint_text(cx), style::secondary_label(cx))
        };
        let inner = style::group_hover_text(
            div()
                .id(id)
                .flex_none()
                .size(px(22.))
                .rounded(px(5.))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_color(rest),
            group,
            row_hover,
        )
        .hover(move |s| s.bg(fill).text_color(bright))
        .child(Icon::from(IconName::Ellipsis).with_size(px(15.)));
        use gpui_kit::component::Selectable as _;
        Self {
            inner,
            bright,
            fill,
        }
        .selected(open)
    }

    fn into_inner(self) -> Stateful<Div> {
        self.inner
    }
}

impl RenderOnce for MoreDots {
    fn render(self, _window: &mut Window, _cx: &mut App) -> impl IntoElement {
        self.inner
    }
}

impl Styled for MoreDots {
    fn style(&mut self) -> &mut StyleRefinement {
        self.inner.style()
    }
}

impl InteractiveElement for MoreDots {
    fn interactivity(&mut self) -> &mut Interactivity {
        self.inner.interactivity()
    }
}

impl gpui_kit::component::Selectable for MoreDots {
    /// Its menu's open: lit as under the pointer, so it's clear whose menu it is.
    fn selected(mut self, open: bool) -> Self {
        if open {
            self.inner = self.inner.bg(self.fill).text_color(self.bright);
        }
        self
    }
    fn is_selected(&self) -> bool {
        false
    }
}

impl gpui_kit::component::menu::DropdownMenu for MoreDots {}

/// Pane-owned info handed into `Composer::render_transcript_open_card` so the
/// card never calls `pane.read(cx)` while `ThreadPane::render_item` holds a
/// mutable borrow of the pane.
struct TranscriptCardRenderCtx {
    origin: crate::open_gate::Origin,
    cwd: String,
    hides_done_archive: bool,
    is_archived: bool,
    link_cards: std::cell::RefCell<HashMap<(String, String), AnyElement>>,
    /// The thread's tasks by number, for a `#N` in a done card's row.
    tasks: std::sync::Arc<HashMap<u64, crate::task_pills::Pill>>,
}

/// Each Something else box's place in the window, by ask, for a file let go
/// over it.
#[derive(Default)]
struct BoxBounds(std::cell::RefCell<HashMap<usize, std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>>>);

impl BoxBounds {
    fn entry_cell(&self, ask: usize) -> std::rc::Rc<std::cell::Cell<Bounds<Pixels>>> {
        self.0.borrow_mut().entry(ask).or_default().clone()
    }

    fn get(&self, ask: usize) -> Option<Bounds<Pixels>> {
        self.0.borrow().get(&ask).map(|cell| cell.get())
    }
}

impl CardState {
    /// The Something else boxes there are, whose chips count in each.
    pub(crate) fn answer_inputs(&self) -> Vec<Entity<TextareaState>> {
        self.inputs.values().cloned().collect()
    }

    /// The Something else boxes whose words go with the answers: those of
    /// asks answered that way (`note_images`). Another kept box isn't sent.
    pub(crate) fn sent_answer_inputs(&self) -> Vec<Entity<TextareaState>> {
        self.inputs
            .iter()
            .filter(|(ask, _)| {
                self.picks.get(&(**ask as i64)) == Some(&threadbear_core::composer::OWN_ANSWER)
            })
            .map(|(_, input)| input.clone())
            .collect()
    }
}

/// A paged card going from one ask to another: the next pushes in from the
/// right as the old goes off left (back the other way), and the page number
/// rolls (Mike picked it from a mockup, 7 Nov).
#[derive(Clone, Copy)]
struct PageSlide {
    from: usize,
    to: usize,
    serial: u64,
}

/// How long the slide takes (CardDeck.duration).
const SLIDE: Duration = Duration::from_millis(180);
/// The crossfade in its place with Reduce Motion on.
const FADE: Duration = Duration::from_millis(120);

/// Easing out, as Core Animation's `.easeOut` does it near enough.
fn ease_out(t: f32) -> f32 {
    1. - (1. - t) * (1. - t)
}

impl Composer {
    /// The open card the thread's transcript has (TranscriptModel.openCard),
    /// as long as it's open.
    pub(crate) fn open_card(&self, cx: &App) -> Option<AsksCard> {
        let pane = self.pane.upgrade()?;
        let row = pane.read(cx).feed.model().open_card()?;
        let RowContent::Asks(card) = &row.content else {
            return None;
        };
        card.is_open.then(|| card.clone())
    }

    /// What the thread is waiting on, when it's put away to wait on its own
    /// work rather than done (`ThreadSummary::waiting_on_work`), and the
    /// tooltip that says more.
    pub(crate) fn waiting_on_work(&self, cx: &App) -> Option<(String, String)> {
        let id = self.thread_id.as_ref()?;
        let app = self.app.upgrade()?;
        let t = app.read(cx);
        let thread = t.threads.get(id)?;
        if !thread.waiting_on_work() {
            return None;
        }
        threadbear_core::sidebar::work_wait_row(thread, &threadbear_core::chrono::Local::now())
    }

    /// The done card's title: Done, or what it's waiting on with a spinner.
    /// A long thread title ends in "…" short of Archive, the whole of it in
    /// the tip (25 Nov: one ran on under the button).
    fn done_heading(&self, tick: AnyElement, cx: &App) -> AnyElement {
        match self.waiting_on_work(cx) {
            Some((words, tip)) => h_flex()
                .id("waiting-on-work")
                .flex_1()
                .min_w_0()
                .child(card_title(self.waiting_spinner(cx), 4., words, cx))
                .tip(tip)
                .into_any_element(),
            None => card_title(tick, 2.5, "Done", cx).into_any_element(),
        }
    }

    fn waiting_spinner(&self, cx: &App) -> AnyElement {
        crate::spinner::Spinner::new()
            .with_size(px(13.))
            .color(style::quiet_text(cx))
            .into_any_element()
    }

    /// The card's state, reset when a new card turns up: it opens on its
    /// first unanswered ask.
    /// The words in its Something else boxes from before a restart come
    /// back (drafts.rs).
    fn sync_card(&mut self, card: &AsksCard, cx: &mut Context<Self>) {
        if self.card.source_seq != Some(card.source_seq) {
            let previous = std::mem::take(&mut self.card);
            self.card = CardState {
                seq: Some(card.seq),
                source_seq: Some(card.source_seq),
                questions: card.asks.clone(),
                offscreen: previous.offscreen,
                ..Default::default()
            };
            let restored = self.restore_card_notes(card.source_seq);
            // Keep only drafts for identical, unambiguous open questions. Never
            // carry an approval or overwrite an answer saved for this card.
            for (&index, note) in &previous.notes {
                let Some(question) = previous.questions.get(index as usize) else {
                    continue;
                };
                if note.is_empty()
                    || previous.picks.get(&index) != Some(&OWN_ANSWER)
                    || previous.questions.iter().filter(|q| *q == question).count() != 1
                {
                    continue;
                }
                let mut matches = card.asks.iter().enumerate().filter(|(_, q)| *q == question);
                let Some((i, _)) = matches.next() else {
                    continue;
                };
                let target = i as i64;
                if matches.next().is_some()
                    || card.resolved.contains(&target)
                    || card.ticked.contains(&target)
                    || self.card.picks.contains_key(&target)
                    || card.picks.contains_key(&target)
                {
                    continue;
                }
                self.card.notes.insert(target, note.clone());
                self.card.picks.insert(target, OWN_ANSWER);
            }
            if restored || !self.card.notes.is_empty() {
                // Told to the transcript once this draw is done.
                let this = cx.weak_entity();
                cx.defer(move |cx| {
                    this.update(cx, |c, cx| c.push_card_state(cx)).ok();
                });
            }
        }
        self.card.seq = Some(card.seq);
        self.card
            .picks
            .retain(|index, _| !card.resolved.contains(index));
    }

    /// The card's saved Something else words (drafts.rs), into each box not
    /// typed in this run, answered that way. Whether any came back.
    fn restore_card_notes(&mut self, seq: i64) -> bool {
        let Some(thread) = self.thread_id.as_deref() else {
            return false;
        };
        let mut any = false;
        // The other asks' picks, so a mixed answer comes back whole.
        if let Some(picks) = crate::drafts::saved_picks::<BTreeMap<i64, i64>>(
            &crate::drafts::card_picks_key(thread, seq),
        ) {
            for (ask, option) in picks {
                if let std::collections::btree_map::Entry::Vacant(e) = self.card.picks.entry(ask) {
                    e.insert(option);
                    any = true;
                }
            }
        }
        // The ask a paged card was showing, not question 1 again.
        if self.card.page == 0 {
            if let Some(page) = crate::drafts::saved(&crate::drafts::card_page_key(thread, seq))
                .and_then(|d| d.text.trim().parse::<usize>().ok())
                .filter(|p| *p > 0 && *p < self.card.questions.len())
            {
                self.card.page = page;
                any = true;
            }
        }
        for (ask, draft) in crate::drafts::saved_card(thread, seq) {
            if self
                .card
                .notes
                .get(&ask)
                .is_some_and(|n| !n.text.trim().is_empty() || !n.images.is_empty())
            {
                continue;
            }
            self.card.notes.insert(
                ask,
                AskNote {
                    text: draft.text,
                    images: draft.images,
                },
            );
            self.card.picks.insert(ask, OWN_ANSWER);
            // A box made empty while a handover waited is made again with them.
            self.card.inputs.remove(&(ask as usize));
            any = true;
        }
        any
    }

    /// A handover's incoming app taking over: the card's and questions'
    /// boxes get their saved words, as the message box does.
    pub(crate) fn restore_box_drafts(&mut self, cx: &mut Context<Self>) {
        if let Some(seq) = self.card.source_seq {
            if self.restore_card_notes(seq) {
                self.push_card_state(cx);
                cx.notify();
            }
        }
        if let Some(pane) = self.pane.upgrade() {
            pane.update(cx, |p, cx| p.restore_question_boxes(cx));
        }
    }

    /// The card's and questions' boxes for the drafts file: the open card's
    /// boxes answered with Something else, or none once it's answered.
    /// Nothing said until the transcript's in, or the card's been drawn.
    pub(crate) fn box_drafts(&self, cx: &App) -> crate::drafts::ThreadBoxes {
        let (Some(thread), Some(pane)) = (self.thread_id.as_deref(), self.pane.upgrade()) else {
            return Default::default();
        };
        if !pane.read(cx).is_loaded() {
            return Default::default();
        }
        let card = match self.open_card(cx).filter(|c| !c.is_done()) {
            None => Some(Vec::new()),
            Some(card) if self.card.source_seq == Some(card.source_seq) => {
                let mut boxes: Vec<(String, crate::drafts::Draft)> = self
                    .card
                    .notes
                    .iter()
                    .filter(|(ask, _)| self.card.picks.get(ask) == Some(&OWN_ANSWER))
                    .map(|(ask, note)| {
                        (
                            crate::drafts::card_key(thread, card.source_seq, *ask),
                            crate::drafts::Draft {
                                text: note.text.clone(),
                                images: note.images.clone(),
                            },
                        )
                    })
                    .collect();
                let key = crate::drafts::card_picks_key(thread, card.source_seq);
                boxes.extend(
                    crate::drafts::picks_draft(&self.card.picks, self.card.picks.is_empty())
                        .map(|d| (key, d)),
                );
                if is_paged(&card) && self.card.page > 0 {
                    boxes.push((
                        crate::drafts::card_page_key(thread, card.source_seq),
                        crate::drafts::Draft {
                            text: self.card.page.to_string(),
                            images: Vec::new(),
                        },
                    ));
                }
                Some(boxes)
            }
            Some(_) => None,
        };
        let (questions, open) = pane.read(cx).question_box_drafts(cx);
        // Only with nothing older left to load: a waiting question on a page
        // not in yet isn't among them.
        let open_questions = (!pane.read(cx).feed.model().has_older_events()).then_some(open);
        crate::drafts::ThreadBoxes {
            card,
            questions,
            open_questions,
        }
    }

    /// Hands the picks to the reducer, so the rest of the app reads them off
    /// the row as the Swift app's does (setAskPicks and friends), and puts the
    /// picks back after the pane has been remade.
    pub(crate) fn push_card_state(&self, cx: &mut App) {
        let Some(pane) = self.pane.upgrade() else {
            return;
        };
        let Some(seq) = self
            .open_card(cx)
            .filter(|card| Some(card.source_seq) == self.card.source_seq)
            .map(|card| card.seq)
        else {
            return;
        };
        // The boxes' words are kept across a quit (drafts.rs), after this
        // update, as it may come from inside the app's.
        let app = self.app.clone();
        cx.defer(move |cx| {
            app.update(cx, |app, cx| app.drafts_changed(cx)).ok();
        });
        let (picks, notes, next, explain) = (
            self.card.picks.clone(),
            self.card.notes.clone(),
            self.card.next_picks.clone(),
            self.card.explain.clone(),
        );
        pane.update(cx, |p, cx| {
            p.set_card_picks(seq, picks, notes, next, explain, cx)
        });
    }

    /// Picks an answer, or unpicks it when it's already the pick
    /// (AppModel.pickAnswer). A picked answer on a paged card moves on to the
    /// next one still waiting, a beat later so the tick shows first.
    pub(crate) fn pick_answer(
        &mut self,
        ask: usize,
        option: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(card) = self.open_card(cx) else {
            return;
        };
        if !card.can_answer(ask) {
            return;
        }
        self.sync_card(&card, cx);
        let key = ask as i64;
        let picked = self.card.picks.get(&key) == Some(&option);
        if picked {
            self.card.picks.remove(&key);
            self.card.picked = None;
        } else {
            self.card.picks.insert(key, option);
            if !cx.reduce_motion() {
                self.card.picked = Some((ask, option));
                self.card.pick_started.set(None);
                self.card.last_fill = Some((ask, option));
            }
        }
        self.push_card_state(cx);
        self.notify_transcript_card(cx);
        cx.notify();
        if !picked && option == OWN_ANSWER {
            // A box on another page of a paged card can't take the cursor
            // (only a script reaches this), so it stays in the composer.
            if !is_paged(&card) || self.card.page == ask {
                self.focus_answer_box(ask, window, cx);
                // Keep the newly opened Something else box in view at the foot
                // of the transcript.
                if let Some(pane) = self.pane.upgrade() {
                    window.defer(cx, move |_, cx| {
                        pane.update(cx, |p, cx| p.scroll_to_open_card(cx));
                    });
                }
            }
            return;
        }
        if !picked && option != OWN_ANSWER && is_paged(&card) {
            let page = self.card.page;
            cx.spawn_in(window, async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(300))
                    .await;
                this.update_in(cx, |this, _window, cx| {
                    if this.card.page != page {
                        return;
                    }
                    if let Some(card) = this.open_card(cx) {
                        let mut picks = this.card.picks.clone();
                        picks.extend(card.resolved.iter().map(|&index| (index, 0)));
                        if let Some(next) =
                            composer::next_unanswered(page, card.asks.len(), &picks, false)
                        {
                            this.set_page(next, cx);
                        }
                    }
                })
                .ok();
            })
            .detach();
        } else if !picked {
            self.focus(window, cx);
            crate::web_panels::keyboard_to_app(window);
        }
    }

    fn set_note(
        &mut self,
        ask: usize,
        text: String,
        images: Vec<threadbear_core::reducer::ImageRef>,
        cx: &mut Context<Self>,
    ) {
        let note = self.card.notes.entry(ask as i64).or_default();
        note.text = text;
        note.images = images;
        self.push_card_state(cx);
        self.notify_transcript_card(cx);
        cx.notify();
    }

    /// What's in a Something else box changed (AskAnswerBox.textDidChange):
    /// its words and the pictures whose chips are in, in order, are that
    /// ask's answer.
    pub(crate) fn answer_box_changed(
        &mut self,
        input: &Entity<TextareaState>,
        cx: &mut Context<Self>,
    ) {
        let Some(ask) = self
            .card
            .inputs
            .iter()
            .find(|(_, i)| *i == input)
            .map(|(ask, _)| *ask)
        else {
            return;
        };
        let text = input.read(cx).value().to_string();
        let (draft, images) = threadbear_core::inline_chips::draft_in(
            &text,
            &self.box_chips_in(input, cx),
            0..text.len(),
        );
        self.set_note(ask, draft, images, cx);
    }

    pub(crate) fn toggle_follow_up(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = index as i64;
        // On its way to a new thread: ticked again, it would go with this
        // thread's next message as well.
        if matches!(self.card.carried.get(&key), Some(CarriedOn::Starting)) {
            return;
        }
        let pick_one = self.open_card(cx).is_some_and(|c| c.next_pick_one());
        if !self.card.next_picks.remove(&key) {
            if pick_one {
                self.card.next_picks.clear();
            }
            self.card.next_picks.insert(key);
            if !cx.reduce_motion() {
                self.card.ticked = Some(index);
                self.card.tick_started.set(None);
            }
        }
        self.push_card_state(cx);
        self.notify_transcript_card(cx);
        cx.notify();
        self.focus(window, cx);
        crate::web_panels::keyboard_to_app(window);
    }

    pub(crate) fn toggle_explain(
        &mut self,
        index: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = index as i64;
        if !self.card.explain.remove(&key) {
            self.card.explain.insert(key);
        }
        self.push_card_state(cx);
        self.notify_transcript_card(cx);
        cx.notify();
        self.focus(window, cx);
        crate::web_panels::keyboard_to_app(window);
    }

    /// A follow-up's Start it in a new thread: the runner makes a thread of
    /// Mike's for it, in this one's folder and login, and leaves a note here
    /// (`threads.carryOn`). He stays on this thread, as he may start two or
    /// three; the row says it's on its way, then links to the new thread, or
    /// the error bar says why the runner refused.
    ///
    /// `text` and `source` are the row's words and the card's as the menu
    /// opened: a card a newer turn has put up since, or whose row there
    /// says something else, starts nothing rather than the wrong row.
    pub(crate) fn carry_on_follow_up(
        &mut self,
        index: usize,
        text: String,
        source: i64,
        cx: &mut Context<Self>,
    ) {
        let key = index as i64;
        if self.card.carried.contains_key(&key) {
            return;
        }
        let (Some(card), Some(thread_id), Some(app)) = (
            self.open_card(cx),
            self.thread_id.clone(),
            self.app.upgrade(),
        ) else {
            return;
        };
        if card.source_seq != source || card.next.get(index) != Some(&text) {
            return;
        }
        self.card.carried.insert(key, CarriedOn::Starting);
        // The new thread has it now: still ticked, it would go with this
        // thread's next message too (even while the start is on its way),
        // and two agents would do it. Put back if the start fails.
        let (was_ticked, was_explained) = (
            self.card.next_picks.remove(&key),
            self.card.explain.remove(&key),
        );
        if was_ticked || was_explained {
            self.push_card_state(cx);
        }
        self.notify_transcript_card(cx);
        cx.notify();
        let params = json!({ "threadId": thread_id, "index": index, "text": text });
        let going = crate::call_action(app.read(cx).client.clone(), "threads.carryOn", params);
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                // The card it was for, not one a newer turn has put up since.
                let same = this.card.source_seq == Some(source);
                let put_back = |this: &mut Self, cx: &mut Context<Self>| {
                    this.card.carried.remove(&key);
                    // A pick-one card holds one pick: not back over another
                    // row picked meanwhile.
                    let pick_one = this.open_card(cx).is_some_and(|c| c.next_pick_one());
                    let ticked = was_ticked && !(pick_one && !this.card.next_picks.is_empty());
                    if ticked {
                        this.card.next_picks.insert(key);
                    }
                    if was_explained {
                        this.card.explain.insert(key);
                    }
                    if ticked || was_explained {
                        this.push_card_state(cx);
                    }
                };
                match res {
                    Ok(v) => {
                        let made = serde_json::from_value::<threadbear_core::inbox::ThreadSummary>(
                            v["thread"].clone(),
                        );
                        match made {
                            Ok(t) => {
                                if same {
                                    this.card
                                        .carried
                                        .insert(key, CarriedOn::Started(t.id.clone()));
                                    // Ticked again while it was starting.
                                    let unticked = this.card.next_picks.remove(&key);
                                    if this.card.explain.remove(&key) || unticked {
                                        this.push_card_state(cx);
                                    }
                                }
                                if let Some(app) = this.app.upgrade() {
                                    app.update(cx, |app, cx| {
                                        app.store_reply_summary(t);
                                        cx.notify();
                                    });
                                }
                            }
                            Err(_) if same => put_back(this, cx),
                            Err(_) => {}
                        }
                    }
                    Err(e) => {
                        // Put back only when the runner refused it, so
                        // nothing was made. A timeout or a lost connection
                        // (a relay's Convex wait gives the runner's "other")
                        // may yet start it there: the row stays off this
                        // thread's next message, and starting it again gets
                        // the same thread (carryOn's once per row).
                        use threadbear_client::runner::{
                            BAD_PARAMS, BUSY, METHOD_NOT_FOUND, NOT_ALLOWED,
                        };
                        let refused =
                            matches!(e.code, BAD_PARAMS | BUSY | METHOD_NOT_FOUND | NOT_ALLOWED);
                        if same && refused {
                            put_back(this, cx);
                        } else if same {
                            this.card.carried.remove(&key);
                        }
                        if let Some(app) = this.app.upgrade() {
                            app.update(cx, |app, cx| app.show_error(e.message, cx));
                        }
                    }
                }
                this.notify_transcript_card(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// ‹ and ›, and moving on after a pick: the asks slide like a deck while
    /// the heading stays put (ComposerCardHost.showPage). A click meanwhile
    /// goes to the page it's sliding to.
    fn set_page(&mut self, page: usize, cx: &mut Context<Self>) {
        let from = self.card.page;
        self.card.page = page;
        if from != page {
            // The page goes in the drafts file (`card_page_key`), so a crash
            // brings back the one he was on too.
            let app = self.app.clone();
            cx.defer(move |cx| {
                app.update(cx, |app, cx| app.drafts_changed(cx)).ok();
            });
        }
        if from != page {
            self.card.slide_serial += 1;
            let serial = self.card.slide_serial;
            self.card.slide = Some(PageSlide {
                from,
                to: page,
                serial,
            });
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(SLIDE + Duration::from_millis(20))
                    .await;
                this.update(cx, |this, cx| {
                    if this.card.slide.is_some_and(|s| s.serial == serial) {
                        this.card.slide = None;
                        this.notify_transcript_card(cx);
                        cx.notify();
                    }
                })
                .ok();
            })
            .detach();
        }
        self.notify_transcript_card(cx);
        cx.notify();
    }

    /// ‹ or ›: the page, and the cursor with it when it was in the box of
    /// the ask going out of sight. A page out of sight isn't drawn, so keys
    /// and a paste (Voice Type's) sent to its box went nowhere (16 Dec
    /// 2026): they go to the new page's Something else box if it's open,
    /// else to the message box.
    fn turn_page(&mut self, page: usize, window: &mut Window, cx: &mut Context<Self>) {
        let from = self.card.page;
        let was_in_box =
            std::mem::take(&mut self.card.arrow_from_box) || self.in_page_box(window, cx);
        self.set_page(page, cx);
        if !was_in_box || from == page {
            return;
        }
        if self.card.picks.get(&(page as i64)) == Some(&OWN_ANSWER) {
            self.focus_answer_box(page, window, cx);
        } else {
            self.focus(window, cx);
            crate::web_panels::keyboard_to_app(window);
        }
    }

    /// The cursor's in the box of the ask the card is showing.
    fn in_page_box(&self, window: &Window, cx: &App) -> bool {
        self.card
            .inputs
            .get(&self.card.page)
            .is_some_and(|i| i.read(cx).focus_handle(cx).is_focused(window))
    }

    fn note_arrow_press(&mut self, window: &Window, cx: &App) {
        self.card.arrow_from_box = self.in_page_box(window, cx);
    }

    pub(crate) fn set_asks_card_offscreen(&mut self, offscreen: bool, cx: &mut Context<Self>) {
        if self.card.offscreen != offscreen {
            self.card.offscreen = offscreen;
            cx.notify();
        }
    }

    /// Tells the transcript pane to remeasure and repaint the open asks row
    /// after card-owned state changes (paging, Something else box, pictures).
    pub(crate) fn notify_transcript_card(&self, cx: &mut App) {
        let pane = self.pane.clone();
        cx.defer(move |cx| {
            pane.update(cx, |p, cx| p.remeasure_open_asks_row(cx)).ok();
        });
    }

    /// Archives (or unarchives) this box's own thread, which in a thread's own
    /// panel isn't the main panel's.
    fn archive_thread(&self, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(app), Some(id)) = (self.app.upgrade(), self.thread_id.clone()) else {
            return;
        };
        app.update(cx, |app, cx| app.toggle_archive_of(id, window, cx));
    }

    /// The box under an ask's "Something else" (AskAnswerBox): its own text
    /// field, kept for as long as the card is open.
    fn answer_box(
        &mut self,
        ask: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<TextareaState> {
        if let Some(input) = self.card.inputs.get(&ask) {
            return input.clone();
        }
        let existing = self
            .card
            .notes
            .get(&(ask as i64))
            .cloned()
            .unwrap_or_default();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .placeholder("Say something else…")
                .auto_grow(1, 8)
                .submit_on_enter(true)
        });
        // Its words go across a restart in the drafts file (drafts.rs), so
        // they don't hold one off.
        // What was answered before (a refused send put back), its pictures
        // as chips again.
        if !existing.is_empty() {
            let content = self.content_for(&existing.text, &existing.images);
            input.update(cx, |s, cx| s.set_value(content, window, cx));
        }
        let sub = cx.subscribe_in(
            &input,
            window,
            move |this, input, ev: &InputEvent, window, cx| match ev {
                InputEvent::Change => this.answer_box_changed(input, cx),
                InputEvent::PressEnter {
                    secondary,
                    shift: false,
                } => this.answer_box_return(ask, *secondary, window, cx),
                _ => {}
            },
        );
        self.card.subs.push(sub);
        self.card.inputs.insert(ask, input.clone());
        input
    }

    /// Pictures for an ask's box, from its picture button
    /// (AskAnswerBox.choosePictures): chips where the cursor was, as a paste
    /// would put them.
    fn choose_answer_pictures(&mut self, ask: usize, window: &mut Window, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Add".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(paths))) = paths.await {
                this.update_in(cx, |this, window, cx| {
                    let input = this.answer_box(ask, window, cx);
                    this.take_paths_in(&input, paths, window, cx);
                })
                .ok();
            }
        })
        .detach();
    }

    fn focus_answer_box(&mut self, ask: usize, window: &mut Window, cx: &mut Context<Self>) {
        let input = self.answer_box(ask, window, cx);
        input.update(cx, |s, cx| s.focus(window, cx));
        crate::web_panels::keyboard_to_app(window);
    }

    /// Return in a Something else box goes on to the next ask still
    /// unanswered, and sends only once there's none; ⌘Return sends whatever's
    /// answered (TranscriptController.answerBoxReturn).
    fn answer_box_return(
        &mut self,
        ask: usize,
        command: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.open_card(cx).is_some_and(|card| card.can_answer(ask)) {
            return;
        }
        if command || !self.show_unanswered(ask, true, window, cx) {
            self.send(window, cx);
        }
    }

    /// Puts the next ask with nothing picked in front: its page on a paged
    /// card, or the Swift app's beep when they're all in sight already. False
    /// when none is left (TranscriptController.showUnanswered).
    pub(crate) fn show_unanswered(
        &mut self,
        ask: usize,
        or_this: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(card) = self.open_card(cx) else {
            return false;
        };
        let mut filled = composer::filled_picks(&self.card.picks, &self.card.notes);
        filled.extend(card.resolved.iter().map(|&index| (index, 0)));
        let Some(next) = composer::next_unanswered(ask, card.asks.len(), &filled, or_this) else {
            return false;
        };
        let scrolled_back = self.card.offscreen;
        if scrolled_back {
            if let Some(pane) = self.pane.upgrade() {
                window.defer(cx, move |_, cx| {
                    pane.update(cx, |p, cx| p.scroll_to_open_card(cx));
                });
            }
        }
        if is_paged(&card) && self.card.page != next {
            self.set_page(next, cx);
            self.focus(window, cx);
            crate::web_panels::keyboard_to_app(window);
        } else if !scrolled_back {
            // In sight already: the beep, as there's nowhere further to go.
            crate::composer_answers::beep();
        }
        true
    }

    /// Return with nothing typed and picks on the card
    /// (ComposerView.returnWhenEmpty): the next unanswered ask, or send them.
    pub(crate) fn return_with_picks(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(card) = self.open_card(cx) else {
            return false;
        };
        let has_answers = !card.active_picks(&self.card.picks).is_empty();
        if !has_answers && self.card.next_picks.is_empty() && self.card.explain.is_empty() {
            return false;
        }
        if has_answers && self.show_unanswered(self.card.page, true, window, cx) {
            return true;
        }
        self.send(window, cx);
        true
    }

    /// What the card puts in the message (AppModel.send): the answers go
    /// first, each ask then its answer, and the box's own words after them,
    /// or the ticked follow-ups. None when the card adds nothing.
    pub(crate) fn card_message(
        &self,
        words: &str,
        cx: &App,
    ) -> Option<(String, Vec<threadbear_core::reducer::ImageRef>, Value)> {
        let card = self.open_card(cx)?;
        if card.is_done() {
            let ticked: Vec<String> = card
                .next
                .iter()
                .enumerate()
                .filter(|(i, _)| self.card.next_picks.contains(&(*i as i64)))
                .map(|(_, t)| t.clone())
                .collect();
            let explain: Vec<String> = card
                .next
                .iter()
                .enumerate()
                .filter(|(i, _)| self.card.explain.contains(&(*i as i64)))
                .map(|(_, t)| t.clone())
                .collect();
            if ticked.is_empty() && explain.is_empty() {
                return None;
            }
            return Some((
                composer::follow_up_message(&ticked, &explain, words),
                Vec::new(),
                Value::Null,
            ));
        }
        let picks = card.active_picks(&self.card.picks);
        let answers = composer::answers(&card.asks, &picks, &self.card.notes);
        if answers.is_empty() {
            return None;
        }
        let answers_json: Vec<Value> = answers
            .iter()
            .map(|(i, a)| {
                let mut answer = json!({ "action": a.action, "answer": a.answer });
                let ask = card.asks.get(*i);
                // The buttons it drew, and what a rule card drew in place of
                // its words: a card is drawn from the thread's events, so the
                // runner checks these against the proposal before it acts.
                if let Some(ask) = ask {
                    answer["options"] = json!(composer::choices(ask));
                }
                if let Some(rule) = ask.and_then(|ask| ask.rule.as_ref()) {
                    answer["rule"] = rule.to_json();
                }
                // And whether it drew anything beside the words and buttons
                // (a reason, a note under a button, a link): a rule card of
                // the runner's has none, so one that did isn't acted on.
                if ask.is_some_and(Ask::draws_extras) {
                    answer["extras"] = json!(true);
                }
                answer
            })
            .collect();
        let images = composer::note_images(&card.asks, &picks, &self.card.notes);
        Some((
            composer::answers_message(&card.asks, &picks, &self.card.notes, words),
            images,
            Value::Array(answers_json),
        ))
    }

    /// What the box's card asks for next: its placeholder, by what's picked
    /// (ComposerView.placeholder).
    pub(crate) fn card_placeholder(&self, cx: &App) -> &'static str {
        let Some(card) = self.open_card(cx) else {
            return "Message";
        };
        if !card.active_picks(&self.card.picks).is_empty()
            || !self.card.next_picks.is_empty()
            || !self.card.explain.is_empty()
        {
            "Add anything else…"
        } else if !card.is_done() {
            "Or say something else…"
        } else {
            "Message"
        }
    }

    /// Everything goes as one message, so the picks go too when it's sent.
    pub(crate) fn clear_picks(&mut self, cx: &mut App) {
        self.card.picks.clear();
        self.card.notes.clear();
        self.card.next_picks.clear();
        self.card.explain.clear();
        self.card.inputs.clear();
        self.card.box_bounds = BoxBounds::default();
        self.card.subs.clear();
        self.push_card_state(cx);
        self.notify_transcript_card(cx);
    }

    // ---- Drawing ----

    /// What sits over a line at the top of the composer box: when the open
    /// card (Needs you / Decision or Done) in the transcript has scrolled out
    /// of view, a slim sticky bar that jumps back down to it (and keeps
    /// Archive one click away for Done cards).
    pub(crate) fn render_card(
        &mut self,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let Some(card) = self.open_card(cx) else {
            self.card_arrival
                .saw(self.thread_id.as_deref(), None, cx.reduce_motion());
            return None;
        };
        self.sync_card(&card, cx);
        if self.done_card_empty(&card, cx) {
            return None;
        }
        if !self.card.offscreen {
            return None;
        }
        // Keep arrival state aligned even when opening a thread scrolled up
        // above an existing card, so scrolling down later doesn't replay its
        // arrival animation.
        self.card_arrival.saw(
            self.thread_id.as_deref(),
            Some(card.seq),
            cx.reduce_motion(),
        );
        if card.is_done() {
            Some(self.render_sticky_done_bar(&card, cx))
        } else {
            Some(self.render_sticky_decision_bar(&card, cx))
        }
    }

    /// The open card (Needs you / Decision or Done) drawn inside the
    /// transcript at the bottom of the conversation, so tall cards and
    /// follow-up lists scroll naturally out of the way on smaller screens with
    /// no nested scrollbar.
    #[expect(
        clippy::too_many_arguments,
        reason = "pre-extracted ThreadPane fields avoid re-entrant pane borrows during list item render"
    )]
    pub(crate) fn render_transcript_open_card(
        &mut self,
        card: &AsksCard,
        origin: crate::open_gate::Origin,
        cwd: String,
        hides_done_archive: bool,
        is_archived: bool,
        link_cards: HashMap<(String, String), AnyElement>,
        tasks: std::sync::Arc<HashMap<u64, crate::task_pills::Pill>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let settle = self.card_arrival.saw(
            self.thread_id.as_deref(),
            Some(card.seq),
            cx.reduce_motion(),
        );
        self.sync_card(card, cx);
        self.card.render_ctx = Some(TranscriptCardRenderCtx {
            origin,
            cwd,
            hides_done_archive,
            is_archived,
            link_cards: std::cell::RefCell::new(link_cards),
            tasks,
        });
        let body = if card.is_done() {
            self.render_done_card(card, settle.filter(|_| !cx.reduce_motion()), window, cx)
        } else {
            self.render_asks_card(card, window, cx)
        };
        self.card.render_ctx = None;
        let body = apply_card_settle(body, settle, window, cx);
        // Capture HEIC-only pastes in Something else boxes here too, now that
        // the card lives in the transcript rather than inside the composer.
        let body = div()
            .w_full()
            .capture_action(
                cx.listener(|this, _: &gpui_kit::base::input::Paste, window, cx| {
                    if this.take_native_paste(window, cx) {
                        cx.stop_propagation();
                    }
                }),
            )
            .child(body)
            .into_any_element();
        // Dimmed while the thread moves, with nothing on it taking a click.
        match self.moving_line(cx) {
            Some(line) => div()
                .relative()
                .w_full()
                .child(div().opacity(0.5).child(body))
                .child(
                    div()
                        .id("transcript-card-moving")
                        .absolute()
                        .inset_0()
                        .occlude()
                        .tip(line),
                )
                .into_any_element(),
            None => body,
        }
    }

    /// Slim bar at the top of the composer once the open Done card scrolls out
    /// of the transcript viewport: shows its status, follow-up/still-open
    /// count, a Jump ↓ pill back to the card, and the Archive button.
    fn render_sticky_done_bar(&self, card: &AsksCard, cx: &mut Context<Self>) -> AnyElement {
        let subtitle = sticky_done_subtitle(card);
        let accent = style::accent(cx);
        let pane = self.pane.clone();
        let archive = (!card.still_running() && !self.done_heading_dropped(cx))
            .then(|| self.render_done_archive("sticky-done-archive", cx))
            .flatten();
        let left = if card.still_running() {
            h_flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap(px(6.))
                .child(
                    crate::icons::symbol("hourglass")
                        .with_size(px(14.))
                        .text_color(style::secondary_text(cx)),
                )
                .child(
                    div()
                        .flex_none()
                        .whitespace_nowrap()
                        .text_size(px(style::size::LABEL))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(style::label_text(cx))
                        .child("Still running"),
                )
                .when_some(subtitle, |row, sub| {
                    row.child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::SMALL))
                            .text_color(style::secondary_label(cx))
                            .child(sub),
                    )
                })
        } else if let Some((words, _)) = self.waiting_on_work(cx) {
            h_flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap(px(6.))
                .child(self.waiting_spinner(cx))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(px(style::size::LABEL))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(style::label_text(cx))
                        .child(words),
                )
                .when_some(subtitle, |row, sub| {
                    row.child(
                        div()
                            .flex_none()
                            .whitespace_nowrap()
                            .text_size(px(style::size::SMALL))
                            .text_color(style::secondary_label(cx))
                            .child(sub),
                    )
                })
        } else if !self.done_heading_dropped(cx) {
            h_flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap(px(6.))
                .child(
                    crate::icons::tall_checkmark()
                        .with_size(px(15.))
                        .text_color(style::tick_green(cx)),
                )
                .child(
                    div()
                        .flex_none()
                        .whitespace_nowrap()
                        .text_size(px(style::size::LABEL))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(style::label_text(cx))
                        .child("Done"),
                )
                .when_some(subtitle, |row, sub| {
                    row.child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::SMALL))
                            .text_color(style::secondary_label(cx))
                            .child(sub),
                    )
                })
        } else {
            h_flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap(px(6.))
                .when_some(subtitle, |row, sub| {
                    row.child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(style::size::LABEL))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(style::label_text(cx))
                            .child(sub),
                    )
                })
        };
        let bar = h_flex()
            .id("sticky-done-bar")
            .test_support()
            .role(Role::Button)
            .aria_label("Jump to done card")
            .w_full()
            .px(px(style::COMPOSER_PADDING))
            .py(px(if archive.is_some() { 5. } else { 7. }))
            .gap(px(8.))
            .items_center()
            .justify_between()
            .rounded_t(px(style::COMPOSER_RADIUS))
            .cursor_pointer()
            .hover(|s| s.bg(style::hover_fill(cx)))
            .tip("Jump to done card")
            .on_mouse_down(MouseButton::Left, |_, window, cx| {
                cx.stop_propagation();
                window.prevent_default();
            })
            .on_click(move |_, window, cx| {
                let pane = pane.clone();
                window.defer(cx, move |_, cx| {
                    pane.update(cx, |p, cx| p.scroll_to_open_card(cx)).ok();
                });
            })
            .child(left)
            .child(
                h_flex()
                    .flex_none()
                    .items_center()
                    .gap(px(7.))
                    .child(
                        div()
                            .flex_none()
                            .whitespace_nowrap()
                            .px(px(8.))
                            .py(px(2.))
                            .rounded_full()
                            .bg(accent.opacity(0.14))
                            .border(gpui_kit::px(0.5))
                            .border_color(accent.opacity(0.35))
                            .text_size(px(style::size::SMALL))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(accent)
                            .child("Jump ↓"),
                    )
                    .when_some(archive, |row, button| row.child(button)),
            );
        v_flex()
            .w_full()
            .child(bar)
            .child(div().w_full().h(px(0.5)).bg(style::hairline(cx)))
            .into_any_element()
    }

    /// Slim bar at the top of the composer once the open Decision / Needs you
    /// card scrolls out of the transcript viewport: shows its title, the first
    /// unanswered ask's preview, and a Jump ↓ pill that scrolls back down.
    fn render_sticky_decision_bar(&self, card: &AsksCard, cx: &mut Context<Self>) -> AnyElement {
        let title = asks_card_title(card);
        let preview = self.sticky_card_preview(card);
        let accent = style::accent(cx);
        let pane = self.pane.clone();
        let bar = h_flex()
            .id("sticky-decision-bar")
            .test_support()
            .role(Role::Button)
            .aria_label("Jump to decision card")
            .w_full()
            .px(px(style::COMPOSER_PADDING))
            .py(px(7.))
            .gap(px(8.))
            .items_center()
            .justify_between()
            .rounded_t(px(style::COMPOSER_RADIUS))
            .cursor_pointer()
            .hover(|s| s.bg(style::hover_fill(cx)))
            .tip("Jump to decision card")
            .on_mouse_down(MouseButton::Left, |_, window, cx| {
                cx.stop_propagation();
                window.prevent_default();
            })
            .on_click(move |_, window, cx| {
                let pane = pane.clone();
                window.defer(cx, move |_, cx| {
                    pane.update(cx, |p, cx| p.scroll_to_open_card(cx)).ok();
                });
            })
            .child(
                h_flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap(px(6.))
                    .child(
                        crate::icons::symbol("hand.raised.fill")
                            .with_size(px(14.5))
                            .text_color(style::needs_you(cx)),
                    )
                    .child(
                        div()
                            .flex_none()
                            .whitespace_nowrap()
                            .text_size(px(style::size::LABEL))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(style::label_text(cx))
                            .child(title),
                    )
                    .when_some(preview, |row, preview| {
                        row.child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_size(px(style::size::SMALL))
                                .text_color(style::secondary_label(cx))
                                .child(preview),
                        )
                    }),
            )
            .child(
                div()
                    .flex_none()
                    .whitespace_nowrap()
                    .px(px(8.))
                    .py(px(2.))
                    .rounded_full()
                    .bg(accent.opacity(0.14))
                    .border(gpui_kit::px(0.5))
                    .border_color(accent.opacity(0.35))
                    .text_size(px(style::size::SMALL))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(accent)
                    .child("Jump ↓"),
            );
        v_flex()
            .w_full()
            .child(bar)
            .child(div().w_full().h(px(0.5)).bg(style::hairline(cx)))
            .into_any_element()
    }

    /// Plain-text one-line preview for the sticky bar: the first unanswered
    /// ask, falling back to the first ask if all are picked.
    fn sticky_card_preview(&self, card: &AsksCard) -> Option<String> {
        let mut filled = composer::filled_picks(&self.card.picks, &self.card.notes);
        filled.extend(card.resolved.iter().map(|&index| (index, 0)));
        let ask = card
            .asks
            .iter()
            .enumerate()
            .find(|(i, _)| card.can_answer(*i) && !filled.contains_key(&(*i as i64)))
            .map(|(_, ask)| ask)
            .or_else(|| card.asks.first())?;
        let plain = threadbear_core::sidebar::preview_plain(ask.preview_words());
        (!plain.is_empty()).then_some(plain)
    }

    /// Pre-extracted thread flags when drawing inside `ThreadPane::render_item`,
    /// falling back to reading the pane directly outside transcript rendering.
    fn thread_flags(&self, cx: &App) -> Option<(bool, bool)> {
        if let Some(ctx) = &self.card.render_ctx {
            return Some((ctx.hides_done_archive, ctx.is_archived));
        }
        let pane = self.pane.upgrade()?;
        let summary = &pane.read(cx).summary;
        Some((summary.hides_done_archive(), summary.is_archived()))
    }

    /// A watch replaces the Done heading and archive button while it waits,
    /// and with no follow-ups or loose ends its done card has nothing to
    /// show at all. Waiting on its own work, it still says what for.
    fn done_heading_dropped(&self, cx: &App) -> bool {
        self.thread_flags(cx)
            .is_some_and(|(hides_done_archive, _)| hides_done_archive)
            && self.waiting_on_work(cx).is_none()
    }

    fn done_card_empty(&self, card: &AsksCard, cx: &App) -> bool {
        card.is_done()
            && !card.still_running()
            && card.next.is_empty()
            && card.loose_ends.as_ref().is_none_or(|ends| ends.is_empty())
            && self.done_heading_dropped(cx)
    }

    /// Whether this composer is currently drawing an open Done card with its
    /// Archive / Back to Inbox button (for key-hint automation dump).
    #[cfg(feature = "automation")]
    pub(crate) fn shows_done_archive(&self, cx: &App) -> bool {
        let Some(card) = self.open_card(cx) else {
            return false;
        };
        card.is_done() && !card.still_running() && !self.done_heading_dropped(cx)
    }

    fn render_done_archive(&self, id: &'static str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (hides_done_archive, is_archived) = self.thread_flags(cx)?;
        if hides_done_archive {
            return None;
        }
        // Already archived, it offers the way back instead (26 Nov: an
        // archived thread's card still said Archive).
        let (label, tip) = done_archive_words(is_archived);
        let archive_key = self.app.upgrade().and_then(|a| {
            a.read(cx)
                .shortcut_display(threadbear_core::shortcuts::ShortcutCommand::Archive)
        });
        let full_tip = match &archive_key {
            Some(key) => format!("{tip} ({key})"),
            None => tip.to_owned(),
        };
        let this = cx.entity().downgrade();
        Some(
            card_button((id, 0usize), label, ButtonLook::Plain, full_tip, cx)
                .relative()
                .test_support()
                .role(Role::Button)
                .aria_label(tip)
                .on_mouse_down(MouseButton::Left, |_, window, cx| {
                    cx.stop_propagation();
                    window.prevent_default();
                })
                .on_click(move |_event, window, cx| {
                    cx.stop_propagation();
                    if let Some(this) = this.upgrade() {
                        this.update(cx, |this, cx| this.archive_thread(window, cx));
                    }
                })
                .children(crate::key_hints::hint(
                    archive_key,
                    crate::key_hints::Placement::Before,
                ))
                .into_any_element(),
        )
    }

    /// RowRenderer.doneText: Done, with Archive at the right, and the agent's
    /// follow-ups under "Or carry on", each a row with a tick and a "?".
    fn render_done_card(
        &mut self,
        card: &AsksCard,
        drawing: Option<Instant>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut column = v_flex().w_full();
        let this = cx.entity().downgrade();
        let open_link = self.chip_opener(&this);
        // Background work still going (a land, a build, sub-agents): not done
        // yet, whatever the agent said, so no Done and no Archive until it's
        // over (Ville, 12 Nov). What's running is the transcript's last line.
        column = column.when(card.still_running(), |c| c.child(still_running_heading(cx)));
        // Arriving, its tick draws itself on; then it's the tick as ever.
        let green = style::tick_green(cx);
        let tick = match drawing.filter(|at| at.elapsed() < threadbear_core::juice::TICK_DRAW_END) {
            Some(at) => {
                window.request_animation_frame();
                drawn_tick(threadbear_core::juice::tick_drawn(at.elapsed()), green)
                    .into_any_element()
            }
            None => crate::icons::tall_checkmark()
                .with_size(px(16.))
                .text_color(green)
                .into_any_element(),
        };
        // Put away to wait on its own work (threads it's waiting to hear
        // from, or the app restarting onto what it landed): what for, with a
        // spinner, as it hasn't finished (19 Nov: one waiting to land read
        // Done and was archived with nothing landed).
        if !card.still_running() && !self.done_heading_dropped(cx) {
            let heading = self.done_heading(tick, cx);
            column = column.child(
                h_flex()
                    .w_full()
                    .h(px(metrics::PAGED_HEADING))
                    .justify_between()
                    .gap(px(8.))
                    .child(heading)
                    .when_some(
                        self.render_done_archive("done-archive", cx),
                        |row, button| row.child(button),
                    ),
            );
        }
        // What's still open (doneText): a booked check-in alone goes under
        // "Coming back", as it doesn't stop an archive.
        if let Some(ends) = &card.loose_ends {
            if !ends.is_empty() {
                let open = ends.iter().any(|e| !e.is_booked());
                column = column.child(small_label(
                    if open { "Still open" } else { "Coming back" },
                    cx,
                ));
                // Open ones first, then the check-ins (looseEndsText), each a
                // body line 4 under the last, its mark where a row's circle goes.
                for (n, end) in ends
                    .iter()
                    .filter(|e| !e.is_booked())
                    .chain(ends.iter().filter(|e| e.is_booked()))
                    .enumerate()
                {
                    let booked = end.is_booked();
                    let mark = if booked {
                        crate::icons::symbol("clock").text_color(style::secondary_text(cx))
                    } else {
                        crate::icons::symbol("exclamationmark.circle")
                            .text_color(style::needs_you_text(cx))
                    };
                    // An unmerged PR's chip in its words: "[repo #59] isn't merged".
                    let line_words = match &end.pr {
                        Some(pr) => crate::chips::row_words(
                            &format!("loose-end-{n}"),
                            vec![
                                crate::chips::RowPiece::Chip(crate::chips::ChipKind::Pr {
                                    title: pr.label.clone(),
                                    url: pr.url.clone(),
                                }),
                                crate::chips::RowPiece::Words(format!(" {}", pr.after)),
                            ],
                            open_link.clone(),
                            window,
                            cx,
                        ),
                        None => end.line(&threadbear_core::chrono::Local).into_any_element(),
                    };
                    let words = div()
                        .flex_1()
                        .min_w_0()
                        .text_size(px(style::size::BODY))
                        .line_height(px(style::size::BODY_LINE))
                        .text_color(style::label_text(cx))
                        .child(line_words);
                    let mut line = h_flex()
                        .id(("loose-end", n))
                        .w_full()
                        .items_start()
                        .mt(px(8.))
                        .pl(px(metrics::ROW_INSET))
                        .child(
                            div()
                                .flex_none()
                                .w(px(metrics::ROW_WORDS - metrics::ROW_INSET))
                                .h(px(style::size::BODY_LINE))
                                .flex()
                                .items_center()
                                .child(mark.with_size(px(15.))),
                        )
                        .child(words);
                    // A thread it started links to it (`thread:<id>`).
                    if let Some(id) = end.thread_id.clone() {
                        let this = this.clone();
                        line = line.cursor_pointer().tip("Open this thread").on_click(
                            move |_, window, cx| {
                                if let Some(this) = this.upgrade() {
                                    let target = format!("thread:{id}");
                                    this.update(cx, |this, cx| {
                                        this.open_ask_link(&target, window, cx)
                                    });
                                }
                            },
                        );
                    }
                    column = column.child(line);
                }
            }
        }
        let closes = self.task_close_rows(cx);
        if !closes.is_empty() {
            column = self.render_done_tasks(column, &closes, cx);
        }
        if !card.next.is_empty() {
            column = self.render_done_follow_ups(column, card, &this, window, cx);
        }
        column.into_any_element()
    }

    /// The user's tasks an agent finished in this thread, theirs to close
    /// with a tick: (id, number, title, ticked and so closed). None with
    /// Tasks off or on another runner's thread.
    fn task_close_rows(&self, cx: &App) -> Vec<(String, u32, String, bool)> {
        let (Some(app), Some(thread_id)) = (self.app.upgrade(), self.thread_id.as_ref()) else {
            return Vec::new();
        };
        let state = app.read(cx);
        if !state.task_workspace_on() || state.threads.get(thread_id).is_none_or(|t| t.is_remote())
        {
            return Vec::new();
        }
        state
            .tasks_closing_with(thread_id)
            .into_iter()
            .filter_map(|t| {
                let on = t.closing.as_ref()?.on;
                Some((t.id.clone(), t.number, t.title.clone(), on))
            })
            .collect()
    }

    /// The Tasks strip: the user's tasks an agent finished here. A tick
    /// closes one there and then; an untick opens it again.
    fn render_done_tasks(
        &self,
        mut column: Div,
        closes: &[(String, u32, String, bool)],
        cx: &mut Context<Self>,
    ) -> Div {
        let Some(app) = self.app.upgrade() else {
            return column;
        };
        column = column.child(small_label("Tasks", cx));
        for (n, (task_id, number, title, on)) in closes.iter().enumerate() {
            let (app, task_id, on) = (app.clone(), task_id.clone(), *on);
            let line = h_flex()
                .id(("task-close", n))
                .w_full()
                .items_start()
                .mt(px(if n == 0 { 3. } else { 6. }))
                .pl(px(metrics::ROW_INSET))
                .pr(px(8.))
                .py(px(5.))
                .rounded(px(6.))
                .cursor_pointer()
                .hover(|s| s.bg(style::hover_fill(cx)))
                .child(
                    div()
                        .flex_none()
                        .w(px(metrics::ROW_WORDS - metrics::ROW_INSET))
                        .h(px(style::size::BODY_LINE))
                        .flex()
                        .items_center()
                        .child(tick_circle(on, None, cx)),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(px(style::size::BODY))
                        .line_height(px(style::size::BODY_LINE))
                        .text_color(style::label_text(cx))
                        .child(format!("Close #{number} {title}")),
                )
                .child(
                    div()
                        .flex_none()
                        .ml(px(8.))
                        .text_size(px(style::size::SMALL))
                        .line_height(px(style::size::BODY_LINE))
                        .text_color(style::secondary_label(cx))
                        .child(if on {
                            "Closed"
                        } else {
                            "Agent says it's finished"
                        }),
                );
            column = column.child(
                crate::highlights::tipped(
                    line,
                    if on {
                        "Closed. Untick to open it again"
                    } else {
                        "The agent says this is finished. Tick to close the task now"
                    },
                )
                .on_click(move |_, _, cx| {
                    app.update(cx, |app, cx| app.set_task_closing(&task_id, !on, cx));
                }),
            );
        }
        column
    }

    /// Where a follow-up's Save as a task saves it: the app and this
    /// thread, with Tasks on and the thread this runner's. None hides the
    /// menu's item, as the icon was hidden before it.
    fn follow_up_save_target(
        &self,
        cx: &App,
    ) -> Option<(WeakEntity<crate::app::Threadbear>, String)> {
        let app = self.app.upgrade()?;
        let state = app.read(cx);
        if !state.task_workspace_on() {
            return None;
        }
        let thread = state.threads.get(self.thread_id.as_ref()?)?;
        if thread.is_remote() {
            return None;
        }
        Some((self.app.clone(), thread.id.clone()))
    }

    /// Whether this thread can start a follow-up in a new thread: not one
    /// on a virtual runner's box, whose runner can't make one beside it.
    /// (Whether another Mac's backend is new enough the app can't tell; its
    /// runner says so if not, in the error bar.)
    fn can_carry_on(&self, cx: &App) -> bool {
        let (Some(app), Some(id)) = (self.app.upgrade(), self.thread_id.as_ref()) else {
            return false;
        };
        let state = app.read(cx);
        let runner = state.threads.get(id).and_then(|t| t.runner_id.clone());
        !runner.is_some_and(|r| state.remote.is_box(&r))
    }

    /// The thread follow-up `index` was started in: from the note the
    /// runner leaves on the thread (so after a restart too), else from the
    /// reply to this app's own `threads.carryOn` (another runner's note
    /// comes through the backend without the thread's id).
    fn follow_up_started(&self, card: &AsksCard, index: usize) -> Option<String> {
        match self.card.carried.get(&(index as i64)) {
            Some(CarriedOn::Started(id)) => Some(id.clone()),
            _ => card.started_next.get(&(index as i64)).cloned(),
        }
    }

    /// A follow-up's ⋯ (A of Mike's mockups, 21 Dec 2026): faint, brighter
    /// while the pointer's on its row, and its menu holds what the row's
    /// own icons did: Add to my next message, Start it in a new thread, Save
    /// as a task, then Ask what this means. A click on it never ticks the
    /// row. A spinner in its place while Start it in a new thread is on
    /// its way, taking no clicks.
    #[expect(
        clippy::too_many_arguments,
        reason = "a row's state goes in as its own values, as render_done_follow_ups has them"
    )]
    fn follow_up_more_button(
        &self,
        index: usize,
        text: &str,
        why: Option<&str>,
        ticked: bool,
        explained: bool,
        started: Option<String>,
        group: SharedString,
        this: &gpui::WeakEntity<Self>,
        cx: &App,
    ) -> AnyElement {
        const TIP: &str = "More for this follow-up";
        let id = SharedString::from(format!("follow-up-more-{index}"));
        let slot = || {
            div()
                .flex_none()
                .mx(px(6.))
                .h(px(style::size::BODY_LINE))
                .flex()
                .items_center()
        };
        if matches!(
            self.card.carried.get(&(index as i64)),
            Some(CarriedOn::Starting)
        ) {
            return slot()
                .child(
                    crate::highlights::tipped_as(
                        div()
                            .id(id)
                            .size(px(22.))
                            .flex()
                            .items_center()
                            .justify_center(),
                        "Starting it in a new thread",
                        Role::Image,
                    )
                    .child(
                        crate::spinner::Spinner::new()
                            .color(style::quiet_text(cx))
                            .with_size(px(12.)),
                    ),
                )
                .into_any_element();
        }
        let save = self.follow_up_save_target(cx);
        // What Start it in a new thread does from here: open the thread it
        // started, start one for the row as it is now, or (on a thread with
        // nowhere to start one) nothing, and it isn't offered.
        let start = match started {
            Some(id) => Some(Err(id)),
            None if self.can_carry_on(cx) => self.card.source_seq.map(Ok),
            None => None,
        };
        let (text, why) = (text.to_owned(), why.map(str::to_owned));
        let this = this.clone();
        let build = std::rc::Rc::new(
            move |menu: gpui_kit::component::menu::PopupMenu,
                  owner: AnyWindowHandle,
                  _: &mut Window,
                  _: &mut Context<gpui_kit::component::menu::PopupMenu>| {
                use gpui_kit::component::menu::PopupMenuItem;
                // Each runs in the thread's window once the menu has gone:
                // the menu may be in a window of its own (popup_host.rs).
                let run = |act: std::rc::Rc<dyn Fn(&mut Self, &mut Window, &mut Context<Self>)>| {
                    let this = this.clone();
                    move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                        let (this, act) = (this.clone(), act.clone());
                        cx.defer(move |cx| {
                            owner
                                .update(cx, |_, window, cx| {
                                    this.update(cx, |c, cx| act(c, window, cx)).ok();
                                })
                                .ok();
                        });
                    }
                };
                let mut menu = menu.min_w(px(FOLLOW_UP_MENU_WIDTH)).item(
                    PopupMenuItem::new("Add to my next message")
                        .icon(crate::icons::symbol("text.bubble"))
                        .checked(ticked)
                        .on_click(run(std::rc::Rc::new(move |c, window, cx| {
                            c.toggle_follow_up(index, window, cx)
                        }))),
                );
                match start.clone() {
                    Some(Ok(source)) => {
                        let text = text.clone();
                        menu = menu.item(
                            PopupMenuItem::new("Start it in a new thread")
                                .icon(crate::icons::symbol("square.and.pencil"))
                                .on_click(run(std::rc::Rc::new(move |c, _, cx| {
                                    c.carry_on_follow_up(index, text.clone(), source, cx)
                                }))),
                        );
                    }
                    Some(Err(id)) => {
                        let target = format!("thread:{id}");
                        menu = menu.item(
                            PopupMenuItem::new("Open the new thread")
                                .icon(crate::icons::symbol("arrow.up.forward"))
                                .on_click(run(std::rc::Rc::new(move |c, window, cx| {
                                    c.open_ask_link(&target, window, cx)
                                }))),
                        );
                    }
                    None => {}
                }
                if let Some((app, thread_id)) = save.clone() {
                    let (text, why) = (text.clone(), why.clone());
                    menu = menu.item(
                        PopupMenuItem::new("Save as a task")
                            .icon(crate::icons::symbol("checklist"))
                            .on_click(run(std::rc::Rc::new(move |_, window, cx| {
                                app.update(cx, |app, cx| {
                                    app.capture_follow_up(
                                        &thread_id,
                                        &text,
                                        why.as_deref(),
                                        window,
                                        cx,
                                    )
                                })
                                .ok();
                            }))),
                    );
                }
                menu.separator().item(
                    PopupMenuItem::new("Ask what this means")
                        .icon(crate::icons::symbol("questionmark.circle"))
                        .checked(explained)
                        .on_click(run(std::rc::Rc::new(move |c, window, cx| {
                            c.toggle_explain(index, window, cx)
                        }))),
                )
            },
        );
        let dots =
            |id: SharedString, open: bool| MoreDots::new(id, group.clone(), explained, open, cx);
        // The press is the ⋯'s alone: without this the row under it took
        // the click too and ticked itself.
        let own_press =
            |el: Div| el.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        if crate::popup_host::supported() {
            let bounds_cell = std::rc::Rc::new(std::cell::Cell::new(Bounds::default()));
            let capture = bounds_cell.clone();
            let tag = SharedString::from(format!("follow-up-more-{index}"));
            let open = crate::popup_host::is_open_for(&tag);
            let trigger = crate::highlights::tipped(dots(id, open).into_inner(), TIP)
                .on_click(move |event: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    let mut at = bounds_cell.get();
                    if at.is_empty() {
                        at = Bounds::new(event.position(), size(px(1.), px(1.)));
                    }
                    // Its right edge under the ⋯'s, as the mockup has it:
                    // the popup lines its left edge up with the anchor's.
                    let width = px(FOLLOW_UP_MENU_WIDTH);
                    let anchor = Bounds::new(
                        point(at.right() - width, at.origin.y),
                        size(width, at.size.height),
                    );
                    let owner = window.window_handle();
                    let build = build.clone();
                    crate::popup_host::open_menu(
                        tag.clone(),
                        true,
                        anchor,
                        width,
                        window,
                        cx,
                        move |menu, popup_window, cx| build(menu, owner, popup_window, cx),
                    );
                    window.refresh();
                })
                .child(
                    canvas(move |bounds, _, _| capture.set(bounds), |_, _, _, _| {})
                        .absolute()
                        .inset_0(),
                );
            return own_press(slot()).child(trigger).into_any_element();
        }
        use gpui_kit::component::menu::DropdownMenu as _;
        own_press(slot())
            .child(
                crate::highlights::tipped(div().id(id).flex_none(), TIP).child(
                    dots(
                        SharedString::from(format!("follow-up-more-dots-{index}")),
                        false,
                    )
                    .dropdown_menu_with_anchor(
                        gpui_kit::Anchor::TopRight,
                        move |menu, window, cx| {
                            let owner = window.window_handle();
                            build(menu, owner, window, cx)
                        },
                    ),
                ),
            )
            .into_any_element()
    }

    /// Under a follow-up started in a new thread: "Started in a new
    /// thread", in the accent as a link is, opening that thread. A click
    /// on it doesn't tick the row.
    fn follow_up_started_line(
        &self,
        index: usize,
        thread_id: String,
        this: &gpui::WeakEntity<Self>,
        cx: &App,
    ) -> AnyElement {
        let this = this.clone();
        let accent = style::accent(cx);
        crate::highlights::tipped(
            h_flex()
                .id(("follow-up-started", index))
                .mt(px(2.))
                .gap(px(4.))
                .items_center()
                .cursor_pointer()
                .text_size(px(style::size::LABEL))
                .line_height(px(17.))
                .text_color(accent)
                .child("Started in a new thread")
                .child(
                    crate::icons::symbol("arrow.up.forward")
                        .with_size(px(11.))
                        .text_color(accent),
                ),
            "Open the thread it started",
        )
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            if let Some(this) = this.upgrade() {
                let target = format!("thread:{thread_id}");
                this.update(cx, |this, cx| this.open_ask_link(&target, window, cx));
            }
        })
        .into_any_element()
    }

    /// " [pr: README images #59] [thread: Fix login]": a row's chips, for
    /// the dump; nothing for a row with none.
    #[cfg(feature = "automation")]
    fn chips_said(text: &str, tasks: &HashMap<u64, crate::task_pills::Pill>, cx: &App) -> String {
        crate::chips::row_pieces(text, tasks, cx)
            .map(|pieces| {
                crate::chips::described_pieces(&pieces)
                    .iter()
                    .map(|c| format!(" [{c}]"))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// A chip's click on the card: its link, followed as the card's links are.
    fn chip_opener(&self, this: &gpui::WeakEntity<Self>) -> crate::chips::OpenLink {
        let this = this.clone();
        std::rc::Rc::new(move |target: &str, window: &mut Window, cx: &mut App| {
            let Some(this) = this.upgrade() else {
                return;
            };
            let target = target.to_owned();
            this.update(cx, |this, cx| this.open_ask_link(&target, window, cx));
        })
    }

    /// A follow-up's words: its PRs, threads, tasks and cards as chips
    /// among them (B of Mike's mockups, 17 Dec 2026), its other links as
    /// their words; just its words when it has none.
    fn follow_up_words(
        &self,
        index: usize,
        text: &str,
        this: &gpui::WeakEntity<Self>,
        window: &Window,
        cx: &mut App,
    ) -> AnyElement {
        let tasks = self
            .card
            .render_ctx
            .as_ref()
            .map(|ctx| ctx.tasks.clone())
            .unwrap_or_default();
        match crate::chips::row_pieces(text, &tasks, cx) {
            Some(pieces) => crate::chips::row_words(
                &format!("follow-up-{index}"),
                pieces,
                self.chip_opener(this),
                window,
                cx,
            ),
            None => threadbear_core::chips::link_words(text).into_any_element(),
        }
    }

    fn render_done_follow_ups(
        &mut self,
        mut column: Div,
        card: &AsksCard,
        this: &gpui::WeakEntity<Self>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let pick_one = card.next_pick_one();
        column = column.child(small_label(
            if pick_one {
                "Or pick one"
            } else {
                "Or carry on"
            },
            cx,
        ));
        let mut first = true;
        for (index, follow_up) in card.next.iter().enumerate() {
            let top = if std::mem::take(&mut first) { 3. } else { 6. };
            let (ticked, explained) = (
                self.card.next_picks.contains(&(index as i64)),
                self.card.explain.contains(&(index as i64)),
            );
            let suggested = pick_one && card.next_suggested == Some(index);
            let why = card.next_note(index);
            // Just ticked: its circle pops as the tick draws in.
            let popping = self
                .card
                .ticked
                .filter(|i| !pick_one && ticked && *i == index)
                .map(|_| first_frame(&self.card.tick_started).elapsed())
                .filter(|e| *e < threadbear_core::juice::TICK_POP);
            if popping.is_some() {
                window.request_animation_frame();
            }
            let this2 = this.clone();
            let group = SharedString::from(format!("follow-up-row-{index}"));
            let started = self.follow_up_started(card, index);
            // A row is a body line, 8 over and 8 under; its hover fill
            // reaches 5 past the line each way (drawHoveredRow), so the
            // fills sit 6 apart.
            column = column.child(
                h_flex()
                    .id(("follow-up", index))
                    .group(group.clone())
                    .role(Role::Button)
                    .w_full()
                    .items_start()
                    .mt(px(top))
                    .pl(px(metrics::ROW_INSET))
                    .py(px(5.))
                    .rounded(px(6.))
                    .cursor_pointer()
                    .hover(|s| s.bg(style::hover_fill(cx)))
                    .tip(if pick_one {
                        "Pick this direction to send"
                    } else {
                        "Send this with your next message"
                    })
                    .on_click(move |_, window, cx| {
                        if let Some(this) = this2.upgrade() {
                            this.update(cx, |this, cx| this.toggle_follow_up(index, window, cx));
                        }
                    })
                    .child(
                        div()
                            .flex_none()
                            .w(px(metrics::ROW_WORDS - metrics::ROW_INSET))
                            .h(px(style::size::BODY_LINE))
                            .flex()
                            .items_center()
                            .child(if pick_one {
                                radio_circle(ticked, cx).into_any_element()
                            } else {
                                tick_circle(ticked, popping, cx).into_any_element()
                            }),
                    )
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(
                                div()
                                    .text_size(px(style::size::BODY))
                                    .line_height(px(style::size::BODY_LINE))
                                    .text_color(style::label_text(cx))
                                    .child(
                                        self.follow_up_words(index, follow_up, this, window, cx),
                                    ),
                            )
                            .when(suggested, |s| {
                                s.child(
                                    h_flex()
                                        .mt(px(2.))
                                        .items_baseline()
                                        .gap(px(3.))
                                        .child(
                                            div()
                                                .text_size(px(9.))
                                                .text_color(style::recommended_star(cx))
                                                .child("★"),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(style::size::SMALL))
                                                .text_color(style::secondary_label(cx))
                                                .child("Recommended"),
                                        ),
                                )
                            })
                            // Why the agent suggests it, muted under its
                            // words as a question's option description is
                            // (rows/cards.rs question_option: 13 on a 17 line).
                            .when_some(why, |s, why| {
                                s.child(
                                    div()
                                        .text_size(px(style::size::LABEL))
                                        .line_height(px(17.))
                                        .text_color(style::secondary_label(cx))
                                        .child(threadbear_core::chips::link_words(why)),
                                )
                            })
                            // Started in a new thread from its ⋯: a link to
                            // that thread, and he stays on this one.
                            .when_some(started.clone(), |s, id| {
                                s.child(self.follow_up_started_line(index, id, this, cx))
                            }),
                    )
                    .child(self.follow_up_more_button(
                        index, follow_up, why, ticked, explained, started, group, this, cx,
                    )),
            );
        }
        column
    }

    /// RowRenderer.asksText: the heading, then each ask with its answers. Over
    /// the height a card can take, one ask at a time with ‹ 1 of 3 ›, the card
    /// as tall as its tallest page so the box doesn't jump as he pages
    /// (ComposerCardHost.render).
    fn render_asks_card(
        &mut self,
        card: &AsksCard,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let paged = is_paged(card);
        let page = self.card.page.min(card.asks.len().saturating_sub(1));
        let words = asks_card_title(card);
        let this = cx.entity().downgrade();
        // The heading line (asksHeading): a work line, or on a paged card a
        // button tall for the arrows.
        let mut heading = h_flex()
            .w_full()
            .h(px(if paged {
                metrics::PAGED_HEADING
            } else {
                metrics::HEADING
            }))
            .items_center()
            .justify_between()
            .child(card_title(
                crate::icons::symbol("hand.raised.fill")
                    .with_size(px(16.5))
                    .text_color(style::needs_you(cx))
                    .into_any_element(),
                3.5,
                words,
                cx,
            ));
        if paged {
            let (this_back, this_next) = (this.clone(), this.clone());
            let press = move || {
                let this = this.clone();
                move |window: &mut Window, cx: &mut App| {
                    if let Some(this) = this.upgrade() {
                        this.update(cx, |this, cx| this.note_arrow_press(window, cx));
                    }
                }
            };
            let right = h_flex()
                .flex_none()
                .items_center()
                .child(pager_arrow(
                    "‹",
                    page > 0,
                    "Previous ask",
                    ("page-back", 0usize),
                    cx,
                    press(),
                    move |_, window, cx| {
                        if let Some(this) = this_back.upgrade() {
                            this.update(cx, |this, cx| {
                                this.turn_page(page.saturating_sub(1), window, cx)
                            });
                        }
                    },
                ))
                // With Reduce Motion the number changes where it is (ComposerCardHost).
                .child(page_counter(
                    page,
                    card.asks.len(),
                    self.card
                        .slide
                        .filter(|s| s.to == page && !cx.reduce_motion()),
                    cx,
                ))
                .child(pager_arrow(
                    "›",
                    page + 1 < card.asks.len(),
                    "Next ask",
                    ("page-next", 0usize),
                    cx,
                    press(),
                    move |_, window, cx| {
                        if let Some(this) = this_next.upgrade() {
                            this.update(cx, |this, cx| this.turn_page(page + 1, window, cx));
                        }
                    },
                ));
            heading = heading.child(right);
        }
        let mut column = v_flex()
            .w_full()
            .child(heading.when(!paged, |h| h.mb(px(metrics::HEADING_SPACING))));
        let numbered = card.asks.len() > 1;
        if paged {
            // Every page in the same cell, so the cell is the tallest one's
            // height; only the page showing is drawn, and it goes last so
            // it's the one on top for the pointer.
            let slide = self
                .card
                .slide
                .filter(|s| s.to == page && s.from < card.asks.len());
            let reduce = cx.reduce_motion();
            let mut pages = div().w_full().grid().grid_cols(1).overflow_hidden();
            for (index, ask) in card
                .asks
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != page)
                .chain(card.asks.iter().enumerate().filter(|(i, _)| *i == page))
            {
                let body = v_flex()
                    .w_full()
                    .child(self.render_card_ask(card, index, ask, numbered, window, cx));
                let cell = div().w_full().min_w_0().col_start(1).row_start(1);
                pages = pages.child(match slide {
                    // The two asks sliding like a deck (CardDeck): the next
                    // pushes in from the right as the old goes off left, and
                    // back the other way.
                    // Reduce Motion: one page fades into the other where it
                    // is, in 0.12 s, as the Swift card's layers do.
                    Some(s) if reduce && (index == s.from || index == s.to) => {
                        let (from, to) = if index == s.to { (0., 1.) } else { (1., 0.) };
                        let id = ElementId::NamedInteger(
                            "card-fade".into(),
                            s.serial * 1000 + index as u64,
                        );
                        cell.child(body.with_animation(id, Animation::new(FADE), move |el, t| {
                            el.opacity(from + (to - from) * t)
                        }))
                    }
                    Some(s) if index == s.from || index == s.to => {
                        let forward = s.to > s.from;
                        let (start, end) = if index == s.to {
                            (if forward { 1. } else { -1. }, 0.)
                        } else {
                            (0., if forward { -1. } else { 1. })
                        };
                        let id = ElementId::NamedInteger(
                            "card-slide".into(),
                            s.serial * 1000 + index as u64,
                        );
                        cell.child(body.relative().with_animation(
                            id,
                            Animation::new(SLIDE).with_easing(ease_out),
                            move |el, t| el.left(relative(start + (end - start) * t)),
                        ))
                    }
                    _ => cell.when(index != page, |d| d.invisible()).child(body),
                });
            }
            column = column.child(pages);
        } else {
            for (index, ask) in card.asks.iter().enumerate() {
                column = column.child(self.render_card_ask(card, index, ask, numbered, window, cx));
            }
        }
        column.into_any_element()
    }

    fn render_card_ask(
        &mut self,
        card: &AsksCard,
        index: usize,
        ask: &Ask,
        numbered: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if card.can_answer(index) {
            return self.render_ask(index, ask, numbered, window, cx);
        }
        v_flex()
            .gap(px(4.))
            .p(px(8.))
            .text_color(style::secondary_text(cx))
            .child(ask.action.clone())
            .child(small_label("Handled on the task board", cx))
            .into_any_element()
    }

    /// One of an ask's links: through the thread's own link handling, as a
    /// link in its transcript goes (a file into the pane, a page through the
    /// open gate, a review to its window).
    /// A path becomes a file URL the one way the app makes them, with `#`,
    /// `?`, `%` and spaces kept as part of the name: pasted into `file://`,
    /// a `#` in a folder's name cut the path short there (the open gate's
    /// source check caught it).
    fn open_ask_link(&mut self, target: &str, window: &mut Window, cx: &mut Context<Self>) {
        let url = if target.starts_with('/') {
            threadbear_core::open_policy::file_url(target)
        } else {
            target.to_owned()
        };
        if let Some(pane) = self.pane.upgrade() {
            // Once this update is over: the pane reads this composer to reach
            // the app (a review's window, a file into the side pane), which
            // GPUI refuses while the composer is the one being updated.
            // "Open the design options" on a card crashed the app (12 Nov).
            window.defer(cx, move |window, cx| {
                pane.update(cx, |p, cx| p.link_clicked(&url, "", window, cx))
            });
        }
    }

    /// The reading column's text style for the card's paragraphs, one per
    /// appearance and text size, as its sizes are zoomed when it's built
    /// (see `rows::reading_style`).
    fn card_reading_style(&mut self, cx: &App) -> gpui_kit::base::TextViewStyle {
        let key = crate::style::reading_style_key(cx);
        match &self.card_style {
            Some((k, style)) if *k == key => style.clone(),
            _ => {
                let built = crate::rows::reading_style(cx);
                self.card_style = Some((key, built.clone()));
                built
            }
        }
    }
}

/// What drawing a card's asks (`render_ask`) needs from what it's on: the
/// composer's card (here) is the only one now. It was shared with the
/// Projects page's decision cards until the projectDecisions experiment was
/// taken out (24 Nov 2026), and stays a trait so another host can draw asks
/// the same way.
pub(crate) trait AskHost: Sized + 'static {
    /// The answer picked on this ask, `OWN_ANSWER` for Something else.
    fn ask_pick(&self, ask: usize) -> Option<i64>;
    /// Where the asks' links open from: this Mac or another, and the folder
    /// a relative file is in.
    fn ask_place(&self, cx: &App) -> (crate::open_gate::Origin, String);
    fn ask_reading_style(&mut self, cx: &App) -> gpui_kit::base::TextViewStyle;
    fn ask_pick_answer(
        &mut self,
        ask: usize,
        option: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    );
    /// When this answer was picked, if that was a click a moment ago: its
    /// row's circle pops. None where a host
    /// doesn't animate its picks.
    fn ask_picked_at(&self, _ask: usize, _option: i64) -> Option<Instant> {
        None
    }
    fn ask_open_link(&mut self, target: &str, window: &mut Window, cx: &mut Context<Self>);
    /// The card a link button shows while the pointer rests on it (a page's
    /// address, a file's picture or name), and the key its hover is kept
    /// under; None where its links have none.
    fn ask_link_card(&self, _title: &str, _target: &str, _cx: &App) -> Option<AnyElement> {
        None
    }
    fn ask_link_key(&self, _ask: usize, _link: usize) -> Option<SharedString> {
        None
    }
    fn ask_answer_box(
        &mut self,
        ask: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<TextareaState>;
    /// Return in an ask's box; `command` is ⌘Return.
    fn ask_box_return(
        &mut self,
        ask: usize,
        command: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    );
    /// The box's text field, given its chips and paste where a host takes
    /// pictures in it (the composer's card does).
    fn ask_box_field(&mut self, _ask: usize, field: Textarea, _cx: &mut Context<Self>) -> Textarea {
        field
    }
    /// ⌘C or ⌘X in an ask's box, where a host has chips in it: true when
    /// the host copied it, with what the chips stand for.
    fn ask_box_copy(
        &mut self,
        _ask: usize,
        _cut: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> bool {
        false
    }
    /// The pictures over the box's words and the button that adds them, where
    /// a host takes pictures; None for words alone.
    fn ask_box_pictures(
        &mut self,
        _ask: usize,
        _cx: &mut Context<Self>,
    ) -> Option<(Option<AnyElement>, AnyElement)> {
        None
    }
    /// Where the box is on screen, kept for a file dropped over it (the
    /// thread's drop layer is over everything while a file's dragged).
    fn ask_box_bounds(&self, _ask: usize) -> Option<std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>> {
        None
    }

    /// An ask: its paragraph (numbered on a card of several), where, its
    /// links, and its answers as rows, with Something else's box.
    #[expect(
        clippy::too_many_lines,
        reason = "baselined at 295 lines when the lint was turned on (20 Nov 2026); split it when it's next worked on"
    )]
    fn render_ask(
        &mut self,
        index: usize,
        ask: &Ask,
        numbered: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let picked = self.ask_pick(index);
        // Picked a moment ago: how long since, while its motion's going.
        let picking = picked
            .and_then(|p| self.ask_picked_at(index, p))
            .map(|at| at.elapsed())
            .filter(|e| *e < threadbear_core::juice::TICK_POP);
        if picking.is_some() {
            window.request_animation_frame();
        }
        // A numbered ask's text starts past its number, as in a list in a
        // message; its rows line up with the text, not the number.
        let indent = if numbered {
            px(metrics::INDENT)
        } else {
            px(0.)
        };
        // Its links through the open gate, from the thread's folder; with no
        // thread to say, or another runner's, no file of it opens here.
        let (origin, cwd) = self.ask_place(cx);
        // The paragraph, 12 under what's above, in a message's markdown, so a
        // list in the why looks the way it would in the message.
        // A rule card's question is the runner's own words about a rule, so
        // plain text like the blocks under it: nothing in a rule is markup.
        let text = match &ask.rule {
            Some(rule) => div().w_full().child(rule.title.clone()).into_any_element(),
            None => crate::open_gate::reading_markdown_view(
                ("ask-text", index),
                ask_paragraph(ask),
                origin,
                &cwd,
            )
            .style(self.ask_reading_style(cx))
            .into_any_element(),
        };
        let paragraph = if numbered {
            // The number where a list's goes (MarkdownRenderer.markerStart).
            h_flex()
                .w_full()
                .items_start()
                .child(
                    div()
                        .flex_none()
                        .w(indent)
                        .pl(px(metrics::NUMBER_AT))
                        .text_color(style::label_text(cx))
                        .child(format!("{}.", index + 1)),
                )
                .child(div().flex_1().min_w_0().child(text))
                .into_any_element()
        } else {
            div().w_full().child(text).into_any_element()
        };
        let mut block = v_flex().w_full().pt(px(metrics::ASK_BEFORE)).child(
            div()
                .w_full()
                .text_size(px(style::size::BODY))
                .line_height(px(style::size::BODY_LINE))
                .child(paragraph),
        );
        if let Some(rule) = &ask.rule {
            block = block.child(rule_change(rule, indent, cx));
        }
        // A quiet line of its own, 2 under the paragraph.
        if let Some(place) = ask.where_.as_deref().filter(|w| !w.is_empty()) {
            block = block.child(
                div()
                    .pl(indent)
                    .mt(px(metrics::ASK_AFTER))
                    .text_size(px(style::size::SMALL))
                    .line_height(px(metrics::WHERE_LINE))
                    .text_color(style::faint_text(cx))
                    .child(place.to_owned()),
            );
        }
        let this = cx.entity().downgrade();
        let half = (metrics::BUTTON_LINE - metrics::BUTTON_HEIGHT) / 2.;
        // Its links on a line of their own, over the answers: going to look
        // comes before answering. The first is the thing to go and do.
        let home = crate::files::home_dir();
        let links: Vec<(usize, String, String)> = ask
            .links
            .iter()
            .enumerate()
            .filter_map(|(n, link)| {
                link.target(&home)
                    .map(|target| (n, link.title.clone(), target))
            })
            .collect();
        if !links.is_empty() {
            let mut row = h_flex()
                .w_full()
                .pl(indent)
                .mt(px(metrics::ASK_AFTER + metrics::BUTTONS_BEFORE))
                .py(px(half))
                .flex_wrap()
                .gap_x(px(metrics::BUTTON_GAP))
                .gap_y(px(half * 2.));
            for (n, title, target) in links {
                let this = this.clone();
                let look = if n == 0 {
                    ButtonLook::Picked
                } else {
                    ButtonLook::Plain
                };
                // Resting on one shows where it goes, as a reply's link does
                // (RowRenderer's AskButton peek); a review has none, its
                // window being the look, and keeps its tip.
                let key = self
                    .ask_link_key(index, n)
                    .filter(|_| crate::reply_links::has_card(&target));
                let tip: &'static str = if key.is_some() {
                    ""
                } else if target.starts_with("review:") {
                    "Open the design options"
                } else if target.starts_with("thread:") {
                    "Open that thread"
                } else {
                    "Open this"
                };
                let shown = key
                    .as_ref()
                    .filter(|k| crate::chips::card_shown(k, crate::chips::SLOWER))
                    .and_then(|_| self.ask_link_card(&title, &target, cx))
                    .map(|card| crate::chips::under(metrics::BUTTON_HEIGHT, card));
                let button = card_button(
                    ("ask-link", index * 100 + n),
                    &format!("{title} ↗"),
                    look,
                    tip,
                    cx,
                )
                .relative()
                .when_some(key, |b, key| {
                    b.on_hover(move |on, window, cx| {
                        crate::chips::hover(&key, *on, crate::chips::SLOWER, window, cx)
                    })
                })
                .children(shown);
                row = row.child(button.on_click(move |_, window, cx| {
                    if let Some(this) = this.upgrade() {
                        let target = target.clone();
                        this.update(cx, |this, cx| this.ask_open_link(&target, window, cx));
                    }
                }));
            }
            block = block.child(row);
        }
        block = block.child(self.render_answer_rows(index, ask, picked, picking, indent, cx));
        if picked == Some(OWN_ANSWER) {
            let input = self.ask_answer_box(index, window, cx);
            let this3 = this.clone();
            let field = crate::composer::bare_textarea(Textarea::new(&input))
                .text_size(px(style::size::COMPOSER))
                .line_height(px(style::size::BODY_LINE));
            let field = self.ask_box_field(index, field, cx);
            // Its pictures over the words, and the button that adds them at
            // the right of its last line (AskAnswerBox).
            let (strip, add) = match self.ask_box_pictures(index, cx) {
                Some((strip, add)) => (strip, Some(add)),
                None => (None, None),
            };
            let measured = self.ask_box_bounds(index).map(|cell| {
                canvas(move |bounds, _, _| cell.set(bounds), |_, _, _, _| {})
                    .absolute()
                    .size_full()
            });
            // AskAnswerBox: 8 under the rows, 10 and 6 in from its edge.
            block = block.child(
                div()
                    .pl(indent)
                    .pt(px(8.))
                    // The box took the cursor on this press already; going on
                    // up, the composer's "a click on its padding puts the
                    // cursor in the text" took it back to the message box, so
                    // a click could never get back in here once the message
                    // box had had it (Mike, 17 Nov).
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .capture_action(move |action: &Enter, window, cx| {
                        if action.secondary {
                            if let Some(this) = this3.upgrade() {
                                this.update(cx, |this, cx| {
                                    this.ask_box_return(index, true, window, cx)
                                });
                                cx.stop_propagation();
                            }
                        }
                    })
                    // Copying or cutting a picture keeps the picture, as in
                    // the message box.
                    .capture_action({
                        let this = this.clone();
                        move |_: &gpui_kit::component::input::Copy, window, cx| {
                            if let Some(this) = this.upgrade() {
                                if this.update(cx, |this, cx| {
                                    this.ask_box_copy(index, false, window, cx)
                                }) {
                                    cx.stop_propagation();
                                }
                            }
                        }
                    })
                    .capture_action({
                        let this = this;
                        move |_: &gpui_kit::component::input::Cut, window, cx| {
                            if let Some(this) = this.upgrade() {
                                if this.update(cx, |this, cx| {
                                    this.ask_box_copy(index, true, window, cx)
                                }) {
                                    cx.stop_propagation();
                                }
                            }
                        }
                    })
                    .child(
                        v_flex()
                            .relative()
                            .w_full()
                            .px(px(10.))
                            .py(px(6.))
                            .gap(px(6.))
                            .rounded(px(10.))
                            .border_1()
                            .border_color(style::hairline(cx))
                            .bg(style::answer_box_fill(cx))
                            .children(strip)
                            .child(
                                h_flex()
                                    .w_full()
                                    .items_end()
                                    .gap(px(4.))
                                    .child(div().flex_1().min_w_0().child(field))
                                    .children(add),
                            )
                            .children(measured),
                    ),
            );
        }
        block.into_any_element()
    }

    /// An ask's answers as rows (RowRenderer.answerRows): a circle, the label,
    /// a star and "Recommended" on the agent's, what it does under it, then "Something else…".
    fn render_answer_rows(
        &mut self,
        index: usize,
        ask: &Ask,
        picked: Option<i64>,
        picking: Option<Duration>,
        indent: Pixels,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let choices = composer::choices(ask);
        let this = cx.entity().downgrade();
        // As the Swift rows are laid out, a paragraph each (measured against
        // its composer card): a
        // box with a small corner 4 under the ask's words, 14 over the first
        // row's words (12 here, as its box starts 2 into that) and 6 over the
        // others', 2 and 6 under each (a point less where the hairline over a
        // row takes one, which the Swift rule doesn't), a 13 pt line for a
        // note just under its label, the code pad under the last, and a line
        // of 8 under the box.
        let last = choices.len();
        let mut rows = v_flex()
            .mt(px(4.))
            .mb(px(8.))
            .ml(indent)
            .rounded(px(3.))
            .overflow_hidden()
            .bg(style::answer_rows_fill(cx))
            .border_1()
            .border_color(style::primary_opacity(cx, 0.05));
        for n in 0..=choices.len() {
            let own = n == choices.len();
            let value = if own { OWN_ANSWER } else { n as i64 };
            let is_picked = picked == Some(value);
            let suggested = !own && ask.suggested == Some(n);
            let this = this.clone();
            let label = if own {
                "Something else…".to_owned()
            } else {
                choices[n].clone()
            };
            let note = (!own)
                .then(|| ask.option_notes.get(n).cloned())
                .flatten()
                .filter(|s| !s.is_empty());
            rows = rows.child(
                h_flex()
                    .id(("answer-row", index * 100 + n))
                    .role(Role::Button)
                    .w_full()
                    .items_start()
                    .gap(px(8.))
                    .px(px(10.))
                    .pt(px(if n == 0 { 12. } else { 6. }))
                    .pb(px(if n == last {
                        12.
                    } else if n == 0 {
                        8.
                    } else {
                        7.
                    }))
                    .when(n > 0, |s| {
                        s.border_t_1()
                            .border_color(style::primary_opacity(cx, 0.055))
                    })
                    .cursor_pointer()
                    .hover(|s| s.bg(style::hover_fill(cx)))
                    .tip(if own {
                        "Answer in your own words"
                    } else {
                        "Pick this answer"
                    })
                    .on_click(move |_, window, cx| {
                        if let Some(this) = this.upgrade() {
                            this.update(cx, |this, cx| {
                                this.ask_pick_answer(index, value, window, cx)
                            });
                        }
                    })
                    .child(div().pt(px(1.)).child(tick_circle(
                        is_picked,
                        picking.filter(|_| is_picked),
                        cx,
                    )))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(
                                h_flex()
                                    .items_baseline()
                                    .gap(px(8.))
                                    .child(
                                        div()
                                            .text_size(px(style::size::COMPOSER))
                                            .line_height(px(18.))
                                            .text_color(if own {
                                                style::quiet_text(cx)
                                            } else {
                                                cx.theme().foreground
                                            })
                                            .child(label),
                                    )
                                    .when(suggested, |s| {
                                        // The small font, the star two points under it.
                                        s.child(
                                            h_flex()
                                                .items_baseline()
                                                .gap(px(3.))
                                                .child(
                                                    div()
                                                        .text_size(px(9.))
                                                        .text_color(style::recommended_star(cx))
                                                        .child("★"),
                                                )
                                                .child(
                                                    div()
                                                        .text_size(px(style::size::SMALL))
                                                        .text_color(style::secondary_label(cx))
                                                        .child("Recommended"),
                                                ),
                                        )
                                    }),
                            )
                            .when_some(note, |s, note| {
                                s.child(
                                    div()
                                        .mt(px(1.))
                                        .text_size(px(style::size::SMALL))
                                        .line_height(px(13.))
                                        .text_color(style::secondary_label(cx))
                                        .child(note),
                                )
                            }),
                    ),
            );
        }
        rows.into_any_element()
    }
}

impl AskHost for Composer {
    fn ask_pick(&self, ask: usize) -> Option<i64> {
        self.card.picks.get(&(ask as i64)).copied()
    }

    /// Its links through the open gate, from the thread's folder; with no
    /// thread to say, or another runner's, no file of it opens here.
    fn ask_place(&self, cx: &App) -> (crate::open_gate::Origin, String) {
        if let Some(ctx) = &self.card.render_ctx {
            return (ctx.origin, ctx.cwd.clone());
        }
        let thread = self.chip_data(cx).summary;
        let origin = if thread.as_ref().is_some_and(|t| !t.is_remote()) {
            crate::open_gate::Origin::ThisMac
        } else {
            crate::open_gate::Origin::OtherMac
        };
        (origin, thread.map(|t| t.cwd).unwrap_or_default())
    }

    fn ask_reading_style(&mut self, cx: &App) -> gpui_kit::base::TextViewStyle {
        self.card_reading_style(cx)
    }

    fn ask_pick_answer(
        &mut self,
        ask: usize,
        option: i64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.pick_answer(ask, option, window, cx);
    }

    fn ask_picked_at(&self, ask: usize, option: i64) -> Option<Instant> {
        self.card
            .picked
            .filter(|(a, o)| *a == ask && *o == option)
            .map(|_| first_frame(&self.card.pick_started))
    }

    fn ask_open_link(&mut self, target: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.open_ask_link(target, window, cx);
    }

    fn ask_link_card(&self, title: &str, target: &str, cx: &App) -> Option<AnyElement> {
        if let Some(ctx) = &self.card.render_ctx {
            return ctx
                .link_cards
                .borrow_mut()
                .remove(&(title.to_owned(), target.to_owned()));
        }
        self.pane
            .upgrade()?
            .read(cx)
            .ask_link_card(title, target, cx)
    }

    fn ask_link_key(&self, ask: usize, link: usize) -> Option<SharedString> {
        Some(format!("ask-link:{}:{ask}:{link}", self.thread_id.as_deref()?).into())
    }

    fn ask_answer_box(
        &mut self,
        ask: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Entity<TextareaState> {
        self.answer_box(ask, window, cx)
    }

    fn ask_box_return(
        &mut self,
        ask: usize,
        command: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.answer_box_return(ask, command, window, cx);
    }

    fn ask_box_copy(
        &mut self,
        ask: usize,
        cut: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(input) = self.card.inputs.get(&ask).cloned() else {
            return false;
        };
        self.copy_chips_in(&input, cut, window, cx)
    }

    /// Pictures pasted in an ask's box go in as chips where the cursor is,
    /// as in the composer (AskAnswerBox, Mike 1 Nov).
    fn ask_box_field(&mut self, ask: usize, field: Textarea, cx: &mut Context<Self>) -> Textarea {
        let Some(input) = self.card.inputs.get(&ask).cloned() else {
            return field;
        };
        let this = cx.entity().downgrade();
        let tokens = this.clone();
        let (clicks, click_input) = (this.clone(), input.clone());
        field
            .token(move |ctx, _window, cx| match tokens.upgrade() {
                Some(this) => this.read(cx).render_chip(ctx, cx),
                None => div().into_any_element(),
            })
            .on_paste(move |item, window, cx| {
                this.upgrade().is_some_and(|this| {
                    this.update(cx, |this, cx| {
                        this.take_clipboard_in(&input, item, window, cx)
                    })
                })
            })
            // A click on a picture's chip opens it among this box's others,
            // as in the message box (Composer::open_picture).
            .on_token_click(move |event, window, cx| {
                if let Some(this) = clicks.upgrade() {
                    this.update(cx, |this, cx| {
                        this.open_picture(&click_input, event.token().id(), window, cx)
                    });
                }
            })
    }

    /// Its pictures over the words, 44 square with × on hover, and the
    /// picture button at the right (AskAnswerBox's thumbs and addButton).
    fn ask_box_pictures(
        &mut self,
        ask: usize,
        cx: &mut Context<Self>,
    ) -> Option<(Option<AnyElement>, AnyElement)> {
        let input = self.card.inputs.get(&ask).cloned()?;
        let chips = Self::chips_in(&input, cx);
        let strip = (!chips.is_empty()).then(|| {
            let mut row = h_flex().gap(px(6.));
            for (n, (_, id)) in chips.into_iter().enumerate() {
                let path = self.pictures.get(&id).map(|c| {
                    c.image
                        .as_ref()
                        .map_or_else(|| c.source.clone(), |i| std::path::PathBuf::from(&i.path))
                });
                let in_yet = self.pictures.get(&id).is_some_and(|c| c.image.is_some());
                let (remove_input, remove_id) = (input.clone(), id.clone());
                let tile = div()
                    .relative()
                    .size(px(44.))
                    .rounded(px(6.))
                    .overflow_hidden()
                    .border(gpui_kit::px(0.5))
                    .border_color(style::hairline(cx))
                    .bg(style::chip_fill(cx))
                    .when_some(path, |d, path| {
                        d.child(
                            img(crate::rows::markdown::file_picture(&path.to_string_lossy()))
                                .size(px(44.))
                                .object_fit(ObjectFit::Cover)
                                .when(!in_yet, |i| i.opacity(0.5)),
                        )
                    });
                let remove =
                    crate::composer::remove_badge(("answer-picture-remove", ask * 100 + n))
                        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                            // Not the thumbnail's click under it, which opens the picture.
                            cx.stop_propagation();
                            this.remove_picture_in(&remove_input, remove_id.clone(), window, cx);
                        }));
                let (open_input, open_id) = (input.clone(), id.clone());
                let group: SharedString = format!("answer-picture-{ask}-{n}").into();
                row = row.child(
                    div()
                        .id(("answer-picture", ask * 100 + n))
                        .role(Role::Button)
                        .group(group.clone())
                        .relative()
                        .cursor_pointer()
                        .child(tile)
                        // Placed itself in the corner, as the message box's are
                        // (Composer::render_strip).
                        .child(
                            div()
                                .absolute()
                                .top(px(2.))
                                .right(px(2.))
                                .invisible()
                                .group_hover(group, |s| s.visible())
                                .child(remove),
                        )
                        .tip(crate::viewer::TILE_TIP)
                        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                            this.open_picture(&open_input, &open_id, window, cx);
                        })),
                );
            }
            row.into_any_element()
        });
        let add = div()
            .id(("answer-add-pictures", ask))
            .role(Role::Button)
            .flex_none()
            .size(px(22.))
            .mb(px((style::size::BODY_LINE - 22.) / 2.))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .cursor_pointer()
            .hover(|s| s.bg(style::hover_fill(cx)))
            .child(
                Icon::from(IconName::ImagePlus)
                    .with_size(px(14.))
                    .text_color(style::secondary_label(cx)),
            )
            .tip("Add pictures to this answer (or paste or drop them in the box)")
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.choose_answer_pictures(ask, window, cx)
            }))
            .into_any_element();
        Some((strip, add))
    }

    fn ask_box_bounds(&self, ask: usize) -> Option<std::rc::Rc<std::cell::Cell<Bounds<Pixels>>>> {
        Some(self.card.box_bounds.entry_cell(ask))
    }
}

impl Composer {
    pub(crate) fn native_paste_target(
        &self,
        window: &Window,
        cx: &App,
    ) -> Option<Entity<TextareaState>> {
        std::iter::once(&self.input)
            .chain(self.card.inputs.values())
            .find(|input| input.read(cx).focus_handle(cx).is_focused(window))
            .cloned()
    }

    /// Files dropped on the thread: on a Something else box they're that
    /// answer's, anywhere else the message's (ComposerDropView, AskAnswerBox).
    pub(crate) fn take_dropped_paths(
        &mut self,
        paths: Vec<std::path::PathBuf>,
        at: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let target = self.box_under(at, cx).unwrap_or_else(|| self.input.clone());
        self.caret_to_drop(&target, at, cx);
        self.take_drop_in(&target, paths, window, cx);
    }

    /// The box a point is over: an open card's Something else box, or the
    /// message box itself. On a paged card only the page showing has a box
    /// in sight; the others keep where they were last drawn. Scrolled off
    /// screen, the card's boxes don't catch drops over the transcript.
    pub(crate) fn box_under(&self, at: Point<Pixels>, cx: &App) -> Option<Entity<TextareaState>> {
        let card_in_view = !self.card.offscreen
            && self
                .pane
                .upgrade()
                .is_none_or(|pane| pane.read(cx).transcript_viewport_contains(at, cx));
        let shown = self
            .open_card(cx)
            .filter(|c| card_in_view && is_paged(c))
            .map(|_| self.card.page);
        self.card
            .inputs
            .iter()
            .filter(|(ask, _)| card_in_view && shown.is_none_or(|page| page == **ask))
            .find(|(ask, _)| {
                self.card
                    .box_bounds
                    .get(**ask)
                    .is_some_and(|b| b.contains(&at))
            })
            .map(|(_, input)| input.clone())
            .or_else(|| {
                self.input
                    .read(cx)
                    .input_bounds()
                    .contains(&at)
                    .then(|| self.input.clone())
            })
    }

    /// Let go over a box's words, a drop goes in where it was let go, as the
    /// Swift box's `characterIndexForInsertion` puts it; anywhere else over
    /// the thread it goes where the cursor already is, as a paste does.
    pub(crate) fn caret_to_drop(
        &self,
        target: &Entity<TextareaState>,
        at: Point<Pixels>,
        cx: &mut App,
    ) {
        if !target.read(cx).input_bounds().contains(&at) {
            return;
        }
        let offset = target.read(cx).offset_for_point(at);
        target.update(cx, |t, cx| t.set_selected_range(offset..offset, cx));
    }
}

impl Composer {
    // ---- For the automation ----

    /// The picks as the Swift dump's `decisions` says them.
    #[cfg(feature = "automation")]
    pub(crate) fn decision_lines(&self, cx: &App) -> Option<Vec<String>> {
        let card = self.open_card(cx)?;
        if card.is_done() {
            return None;
        }
        let mut lines = vec![format!("{} picked", self.card.picks.len())];
        for (i, ask) in card.asks.iter().enumerate() {
            if !card.can_answer(i) {
                continue;
            }
            let options = composer::choices(ask);
            // Each with what it does in brackets, when the agent said, and the
            // ask's links after, as the Swift dump's `decisions` has them (the
            // nightly parity run, scripts/parity, reads them here).
            let notes_fit = ask.option_notes.len() == ask.options.len();
            let choices: Vec<String> = options
                .iter()
                .enumerate()
                .map(|(n, o)| {
                    let star = if ask.suggested == Some(n) { "*" } else { "" };
                    let note = if notes_fit {
                        ask.option_notes.get(n).map(|s| s.trim()).unwrap_or("")
                    } else {
                        ""
                    };
                    if note.is_empty() {
                        format!("{star}{o}")
                    } else {
                        format!("{star}{o} ({note})")
                    }
                })
                .collect();
            let links = if ask.links.is_empty() {
                String::new()
            } else {
                format!(
                    " links: {}",
                    ask.links
                        .iter()
                        .map(|l| l.title.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            };
            let picked = self.card.picks.get(&(i as i64));
            let answer = match picked {
                // Its pictures after the words, as the Swift dump's ownAnswer.
                Some(&OWN_ANSWER) => {
                    let note = self
                        .card
                        .notes
                        .get(&(i as i64))
                        .cloned()
                        .unwrap_or_default();
                    let pictures = match note.images.len() {
                        0 => String::new(),
                        1 => " +1 picture".to_owned(),
                        n => format!(" +{n} pictures"),
                    };
                    format!("something else: \"{}\"{pictures}", note.text)
                }
                Some(n) => options
                    .get(*n as usize)
                    .cloned()
                    .unwrap_or_else(|| "no answer".to_owned()),
                None => "no answer".to_owned(),
            };
            lines.push(format!(
                "  {}. {} [{}]{links} -> {}",
                i + 1,
                ask.action,
                choices.join(" | "),
                answer
            ));
            // A rule card's blocks, as drawn under its question.
            if let Some(rule) = &ask.rule {
                lines.push(format!("     rule: {}", rule.title));
                lines.extend(rule.remove.iter().map(|l| format!("     out: {l}")));
                lines.extend(rule.add.iter().map(|l| format!("     in: {l}")));
            }
        }
        Some(lines)
    }

    /// The middle of an ask's Something else box as last drawn, in points
    /// from the window's top left, for a `click-at` into it. None while it
    /// isn't open.
    #[cfg(feature = "automation")]
    pub(crate) fn answer_box_point(&self, ask: usize, cx: &App) -> Option<(f32, f32)> {
        if self.card.offscreen {
            return None;
        }
        self.card.inputs.get(&ask)?;
        // Another page's box is drawn too, off to the side, so its bounds
        // aren't somewhere a click would land.
        if self
            .open_card(cx)
            .is_some_and(|card| is_paged(&card) && self.card.page != ask)
        {
            return None;
        }
        let bounds = self.card.box_bounds.get(ask)?;
        let at = bounds.center();
        (bounds.size.width > px(0.)).then(|| (f32::from(at.x), f32::from(at.y)))
    }

    /// The Swift automation's `decide`: picks as its buttons pick, waiting in
    /// the composer. `pick` is "ask:choice", 1-based, choice 0 for Something else.
    #[cfg(feature = "automation")]
    pub(crate) fn decide(
        &mut self,
        cmd: &Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<String, String> {
        let Some(card) = self.open_card(cx).filter(|c| !c.is_done()) else {
            return Err("the open thread has no card of asks to answer".to_owned());
        };
        self.sync_card(&card, cx);
        if cmd["clear"].as_bool().unwrap_or(false) {
            self.card.picks.clear();
            self.push_card_state(cx);
        }
        if let Some(pick) = cmd["pick"].as_str() {
            let parts: Vec<usize> = pick.split(':').filter_map(|p| p.parse().ok()).collect();
            let [ask, choice] = parts.as_slice() else {
                return Err(format!("no choice {pick}"));
            };
            let Some(the_ask) = card.asks.get(ask.wrapping_sub(1)) else {
                return Err(format!("no choice {pick}"));
            };
            if !card.can_answer(ask - 1) || *choice > composer::choices(the_ask).len() {
                return Err(format!("no choice {pick}"));
            }
            let option = if *choice == 0 {
                OWN_ANSWER
            } else {
                *choice as i64 - 1
            };
            self.pick_answer(ask - 1, option, window, cx);
        }
        if let Some(value) = cmd["write"].as_str() {
            let Some((n, rest)) = value.split_once(':') else {
                return Err(format!("no ask in {value}"));
            };
            let Ok(n) = n.parse::<usize>() else {
                return Err(format!("no ask in {value}"));
            };
            if !card.can_answer(n.wrapping_sub(1)) {
                return Err(format!("no ask in {value}"));
            }
            let ask = n - 1;
            if self.card.picks.get(&(ask as i64)) != Some(&OWN_ANSWER) {
                self.pick_answer(ask, OWN_ANSWER, window, cx);
            }
            self.set_note(ask, rest.to_owned(), Vec::new(), cx);
            let input = self.answer_box(ask, window, cx);
            input.update(cx, |s, cx| s.set_value(rest.to_owned(), window, cx));
        }
        // `picture`: "ask:path", a picture into that ask's box, after its
        // words, as the Swift `decide` adds one (addNoteImages).
        if let Some(value) = cmd["picture"].as_str() {
            let Some((n, path)) = value.split_once(':') else {
                return Err(format!("no ask in {value}"));
            };
            let Some(ask) = n
                .parse::<usize>()
                .ok()
                .map(|n| n.wrapping_sub(1))
                .filter(|&n| card.can_answer(n))
            else {
                return Err(format!("no ask in {value}"));
            };
            if self.card.picks.get(&(ask as i64)) != Some(&OWN_ANSWER) {
                self.pick_answer(ask, OWN_ANSWER, window, cx);
            }
            let input = self.answer_box(ask, window, cx);
            let end = input.read(cx).value().len();
            input.update(cx, |s, cx| s.set_selected_range(end..end, cx));
            self.take_paths_in(&input, vec![std::path::PathBuf::from(path)], window, cx);
        }
        if cmd["send"].as_bool().unwrap_or(false) {
            self.send(window, cx);
            return Ok("ok sent".to_owned());
        }
        Ok(format!(
            "ok {}",
            self.decision_lines(cx).unwrap_or_default().join("\n")
        ))
    }

    /// The Swift automation's `ask`: a card's button by its action
    /// ("pick:0:1", "next:0", "explain:0", "page:1", "collapse", "archive").
    #[cfg(feature = "automation")]
    pub(crate) fn card_action(
        &mut self,
        action: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let Some(card) = self.open_card(cx) else {
            return Err("that card is closed".to_owned());
        };
        self.sync_card(&card, cx);
        let parts: Vec<&str> = action.split(':').collect();
        match parts.as_slice() {
            ["archive"] => self.archive_thread(window, cx),
            ["jump"] => {
                if let Some(pane) = self.pane.upgrade() {
                    window.defer(cx, move |_, cx| {
                        pane.update(cx, |p, cx| p.scroll_to_open_card(cx));
                    });
                }
            }
            // As ‹ and › do it, the cursor going along.
            ["page", n] => self.turn_page(n.parse().map_err(|_| "bad page")?, window, cx),
            ["next", n] => self.toggle_follow_up(n.parse().map_err(|_| "bad index")?, window, cx),
            ["explain", n] => self.toggle_explain(n.parse().map_err(|_| "bad index")?, window, cx),
            ["link", a, n] => {
                let (a, n): (usize, usize) = (
                    a.parse().map_err(|_| "bad ask")?,
                    n.parse().map_err(|_| "bad link")?,
                );
                let home = crate::files::home_dir();
                let target = card
                    .asks
                    .get(a)
                    .and_then(|ask| ask.links.get(n))
                    .and_then(|l| l.target(&home))
                    .ok_or("no link like that")?;
                self.open_ask_link(&target, window, cx);
            }
            ["pick", a, n] => {
                let (a, n): (usize, i64) = (
                    a.parse().map_err(|_| "bad ask")?,
                    n.parse().map_err(|_| "bad choice")?,
                );
                self.pick_answer(a, n, window, cx);
            }
            // Rests on a link button: its card shows as it would after the
            // pause ("peek:0:0"), and "peek" alone puts it away.
            ["peek", a, n] => {
                let key = self
                    .ask_link_key(
                        a.parse().map_err(|_| "bad ask")?,
                        n.parse().map_err(|_| "bad link")?,
                    )
                    .ok_or("no thread")?;
                crate::chips::show_card(Some(&key));
                window.refresh();
            }
            ["peek"] => {
                crate::chips::show_card(None);
                window.refresh();
            }
            _ => return Err(format!("unknown card action {action}")),
        }
        Ok(())
    }

    /// The card as text lines, for the dump (composer.card): its heading and
    /// each follow-up or ask with what's picked.
    #[cfg(feature = "automation")]
    pub(crate) fn card_lines(&self, cx: &App) -> Option<Vec<String>> {
        let card = self.open_card(cx)?;
        let mut lines = Vec::new();
        // A link button's card while it shows: "peek: <title> | <detail>",
        // as its card says them, last.
        let home = crate::files::home_dir();
        let peek = card
            .asks
            .iter()
            .enumerate()
            .flat_map(|(a, ask)| {
                ask.links
                    .iter()
                    .enumerate()
                    .map(move |(n, link)| (a, n, link))
            })
            .find_map(|(a, n, link)| {
                let key = self.ask_link_key(a, n)?;
                let target = link.target(&home)?;
                (crate::chips::card_shown(&key, crate::chips::SLOWER)
                    && crate::reply_links::has_card(&target))
                .then_some(())?;
                self.pane
                    .upgrade()?
                    .read(cx)
                    .ask_link_words(&link.title, &target)
            });
        if self.done_card_empty(&card, cx) {
            return None;
        }
        if card.is_done() {
            if card.still_running() {
                lines.push("Still running".to_owned());
            } else if !self.done_heading_dropped(cx) {
                lines.push(
                    self.waiting_on_work(cx)
                        .map(|(words, _)| words)
                        .unwrap_or_else(|| "Done".to_owned()),
                );
            }
            // What closes with the thread, ticked unless he unticked it.
            for (_, number, title, on) in self.task_close_rows(cx) {
                let tick = if on { "[x]" } else { "[ ]" };
                lines.push(format!("{tick} Close #{number} {title}"));
            }
            // An unmerged PR still open, as its chip and words.
            for end in card.loose_ends.iter().flatten() {
                if let Some(pr) = &end.pr {
                    lines.push(format!("still open: [pr: {}] {}", pr.label, pr.after));
                }
            }
            let tasks = self
                .pane
                .upgrade()
                .map(|pane| pane.read(cx).task_pills(usize::MAX, cx))
                .unwrap_or_default();
            for (i, next) in card.next.iter().enumerate() {
                let tick = if self.card.next_picks.contains(&(i as i64)) {
                    "[x]"
                } else {
                    "[ ]"
                };
                // Its words as drawn, then the chips among them.
                lines.push(format!(
                    "{tick} {}{}{}",
                    threadbear_core::chips::link_words(next),
                    if self.card.explain.contains(&(i as i64)) {
                        " (?)"
                    } else {
                        ""
                    },
                    Self::chips_said(next, &tasks, cx)
                ));
                // Its reason, the muted line under it.
                if let Some(why) = card.next_note(i) {
                    lines.push(format!(
                        "    why: {}",
                        threadbear_core::chips::link_words(why)
                    ));
                }
                // Started in a new thread from its ⋯ menu.
                if let Some(id) = self.follow_up_started(&card, i) {
                    lines.push(format!("    new thread: {id}"));
                } else if self.card.carried.contains_key(&(i as i64)) {
                    lines.push("    new thread: starting".to_owned());
                }
            }
        } else {
            lines.push("Needs you".to_owned());
            if is_paged(&card) {
                lines.push(format!(
                    "page {} of {}",
                    self.card.page + 1,
                    card.asks.len()
                ));
            }
            for (i, ask) in card.asks.iter().enumerate() {
                let picked = self.card.picks.get(&(i as i64));
                let mark = if picked.is_some() { "[x]" } else { "[ ]" };
                lines.push(format!("{mark} {}. {}", i + 1, ask.action));
            }
        }
        if let Some((title, detail)) = peek {
            lines.push(format!("peek: {title} | {detail}"));
        }
        Some(lines)
    }

    /// The sticky jump bar over the composer when the open card (Needs you /
    /// Decision or Done) has scrolled out of view, for the dump
    /// (`composer.stickyCard`).
    #[cfg(feature = "automation")]
    pub(crate) fn sticky_bar_line(&self, cx: &App) -> Option<String> {
        if self.editing.is_some() || !self.card.offscreen {
            return None;
        }
        let card = self.open_card(cx)?;
        if self.done_card_empty(&card, cx) {
            return None;
        }
        if card.is_done() {
            let title = if card.still_running() {
                Some("Still running".to_owned())
            } else if let Some((words, _)) = self.waiting_on_work(cx) {
                Some(words)
            } else if !self.done_heading_dropped(cx) {
                Some("Done".to_owned())
            } else {
                None
            };
            let sub = sticky_done_subtitle(&card);
            return match (title, sub) {
                (Some(title), Some(sub)) => Some(format!("{title}: {sub}")),
                (Some(title), None) => Some(title),
                (None, Some(sub)) => Some(sub),
                (None, None) => None,
            };
        }
        let title = asks_card_title(&card);
        Some(match self.sticky_card_preview(&card) {
            Some(preview) => format!("{title}: {preview}"),
            None => title.to_owned(),
        })
    }
}

/// Summary-based check matching `Composer::done_heading_dropped`, safe to call
/// from `ThreadPane` without borrowing `Composer`.
pub(crate) fn done_heading_dropped_for(summary: &threadbear_core::inbox::ThreadSummary) -> bool {
    summary.hides_done_archive()
        && (!summary.waiting_on_work()
            || threadbear_core::sidebar::work_wait_row(
                summary,
                &threadbear_core::chrono::Local::now(),
            )
            .is_none())
}

/// Summary-based check matching `Composer::done_card_empty`, safe to call from
/// `ThreadPane` without borrowing `Composer`.
pub(crate) fn done_card_empty_for(
    summary: &threadbear_core::inbox::ThreadSummary,
    card: &AsksCard,
) -> bool {
    card.is_done()
        && !card.still_running()
        && card.next.is_empty()
        && card.loose_ends.as_ref().is_none_or(|ends| ends.is_empty())
        && done_heading_dropped_for(summary)
}

/// Short count subtitle for the sticky Done bar when the card is scrolled out
/// of view (e.g. "3 follow-ups", "2 still open · 3 follow-ups").
fn sticky_done_subtitle(card: &AsksCard) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(ends) = &card.loose_ends {
        if !ends.is_empty() {
            let open = ends.iter().filter(|e| !e.is_booked()).count();
            if open > 0 {
                parts.push(format!("{open} still open"));
            } else {
                parts.push("Coming back".to_owned());
            }
        }
    }
    match card.next.len() {
        0 => {}
        1 => parts.push("1 follow-up".to_owned()),
        n => parts.push(format!("{n} follow-ups")),
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

/// The heading for an open Needs you / Decision card, shared between the
/// transcript card and the sticky bar when scrolled out of view.
fn asks_card_title(card: &AsksCard) -> &'static str {
    let decisions = card.asks.iter().all(|a| !a.options.is_empty());
    if !decisions {
        "Needed from you"
    } else if card.asks.len() == 1 {
        "Decision needed"
    } else {
        "Decisions needed"
    }
}

/// Arriving while he's watching, a card comes up from a touch below as it
/// fades in (`ComposerCard`'s arriving card, Mike picked it 13 Nov).
fn apply_card_settle(
    body: AnyElement,
    settle: Option<Instant>,
    window: &mut Window,
    cx: &App,
) -> AnyElement {
    match settle {
        Some(at) => {
            let elapsed = at.elapsed();
            let (fade, below) = threadbear_core::juice::card_settle(elapsed, cx.reduce_motion());
            if threadbear_core::juice::card_settling(elapsed, cx.reduce_motion()) {
                window.request_animation_frame();
            }
            div()
                .relative()
                .top(px(below))
                .opacity(fade)
                .child(body)
                .into_any_element()
        }
        None => body,
    }
}

/// A rule card's change under its question (Mike's pick, 18 Dec 2026): the
/// rule line taken out, struck through in a block of its own, then the lines
/// put in. Plain text, never Markdown, and never cut short: his click
/// approves the rule as its characters are, so he sees every one.
fn rule_change(rule: &AskRule, indent: Pixels, cx: &App) -> AnyElement {
    let line = |text: &str, removed: bool| {
        let (bar, wash) = if removed {
            (style::diff_removed_gutter(cx), style::diff_removed_bg(cx))
        } else {
            (style::diff_added_gutter(cx), style::diff_added_bg(cx))
        };
        div()
            .w_full()
            .min_w_0()
            .px(px(metrics::RULE_PAD_X))
            .py(px(metrics::RULE_PAD_Y))
            .rounded(px(6.))
            .border_l(px(3.))
            .border_color(bar)
            .bg(wash)
            .text_size(px(style::size::WORK))
            .line_height(px(metrics::RULE_LINE))
            .when(removed, |d| {
                d.text_color(style::quiet_text(cx)).line_through()
            })
            .child(text.to_owned())
    };
    v_flex()
        .w_full()
        .pl(indent)
        .mt(px(metrics::RULE_BEFORE))
        .gap(px(metrics::RULE_GAP))
        .children(rule.remove.iter().map(|text| line(text, true)))
        .children(rule.add.iter().map(|text| line(text, false)))
        .into_any_element()
}

/// How tall a rule card's blocks are, about: for is_paged, which can't measure.
fn rule_change_height(rule: &AskRule) -> f32 {
    // Characters on a line of a block at its text size.
    let width_chars = 60_f32;
    let blocks = rule.remove.iter().chain(&rule.add);
    let count = blocks.clone().count() as f32;
    let lines: f32 = blocks
        .map(|text| (text.chars().count() as f32 / width_chars).ceil().max(1.))
        .sum();
    metrics::RULE_BEFORE
        + lines * metrics::RULE_LINE
        + count * 2. * metrics::RULE_PAD_Y
        + (count - 1.).max(0.) * metrics::RULE_GAP
}

/// Over this, a card of several asks shows one at a time (ComposerCardHost.
/// pagedOver is 240 pt). The Swift app measures the laid-out text; this
/// estimates it from the same line heights, and the first frame can't be
/// measured any other way.
pub(crate) fn is_paged(card: &AsksCard) -> bool {
    if !card.is_open || card.asks.len() < 2 {
        return false;
    }
    // Characters on a line of the reading column at the body size.
    let width_chars = 95_f32;
    let height: f32 = card
        .asks
        .iter()
        .map(|ask| {
            // A rule card draws its short question, then the change in blocks.
            let paragraph = match &ask.rule {
                Some(rule) => rule.title.clone(),
                None => ask_paragraph(ask),
            };
            let lines: f32 = paragraph
                .split('\n')
                .map(|line| (line.chars().count() as f32 / width_chars).ceil().max(1.))
                .sum();
            let change = ask.rule.as_ref().map_or(0., rule_change_height);
            let place = if ask.where_.as_deref().is_some_and(|w| !w.is_empty()) {
                metrics::ASK_AFTER + metrics::WHERE_LINE
            } else {
                0.
            };
            // Include the free answer and count older answers without a note
            // as single-line rows. Links still take their own line above.
            let links = if ask.links.is_empty() {
                0.
            } else {
                metrics::BUTTON_LINE
            };
            let notes = ask
                .option_notes
                .iter()
                .filter(|note| !note.is_empty())
                .count();
            let answers =
                links + 12. + 32. * (composer::choices(ask).len() + 1) as f32 + 13. * notes as f32;
            metrics::ASK_BEFORE + lines * style::size::BODY_LINE + change + place + answers
        })
        .sum();
    metrics::HEADING + metrics::HEADING_SPACING + height > 240.
}

/// An ask's paragraph, as the agent would have written it (Decisions.paragraph):
/// its action, then its why. The number a card of several puts by it is drawn
/// beside it, where a list's number goes, so words that would start a heading,
/// quote or list of their own ("- ", "2. ") are kept as words (askParagraph).
fn ask_paragraph(ask: &Ask) -> String {
    let action: String = ask
        .action
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let why = ask.why.as_deref().unwrap_or("").trim();
    let body = if why.is_empty() {
        action
    } else {
        let ends = action
            .chars()
            .rev()
            .find(|c| !"\"'”’)]*_`".contains(*c))
            .is_some_and(|c| ".?!…:".contains(c));
        format!("{action}{} {why}", if ends { "" } else { "." })
    };
    escape_block_start(&body)
}

/// `text` with what would start a block of its own escaped: a backslash
/// before the marker's punctuation, which for a number is after its digits,
/// as markdown can't escape a digit ("2\. Deploy", not "\2. Deploy").
fn escape_block_start(text: &str) -> String {
    if !starts_a_block(text) {
        return text.to_owned();
    }
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    format!("{}\\{}", &text[..digits], &text[digits..])
}

/// Whether markdown would read `text`'s start as a block of its own: a
/// heading, quote, list item, fence or HTML (askParagraph's pattern).
fn starts_a_block(text: &str) -> bool {
    let hashes = text.chars().take_while(|c| *c == '#').count();
    if (1..=6).contains(&hashes) && text[hashes..].starts_with(char::is_whitespace) {
        return true;
    }
    if text.starts_with('>')
        || text.starts_with("```")
        || text.starts_with("~~~")
        || text.starts_with('<')
    {
        return true;
    }
    let mut chars = text.chars();
    if matches!(chars.next(), Some('-' | '+' | '*'))
        && chars.next().is_some_and(char::is_whitespace)
    {
        return true;
    }
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    (1..=9).contains(&digits)
        && text[digits..].starts_with(['.', ')'])
        && text[digits + 1..].starts_with(char::is_whitespace)
}

/// The card's measures (RowRenderer.asksText and doneText, which build it as
/// TextKit lines, each a line height with spacing round it).
pub(crate) mod metrics {
    /// A paged card's heading, and the done card's: a button tall.
    pub const PAGED_HEADING: f32 = 38.;
    /// Otherwise the heading is a work line, 6 over the first ask.
    pub const HEADING: f32 = 20.;
    pub const HEADING_SPACING: f32 = 6.;
    /// Over an ask's paragraph, and under it and under its where line.
    pub const ASK_BEFORE: f32 = 12.;
    pub const ASK_AFTER: f32 = 2.;
    pub const WHERE_LINE: f32 = 19.;
    /// A rule card's blocks: 8 under its question, 6 apart, their text at
    /// the small size with room round it.
    pub const RULE_BEFORE: f32 = 8.;
    pub const RULE_GAP: f32 = 6.;
    pub const RULE_LINE: f32 = 20.;
    pub const RULE_PAD_X: f32 = 12.;
    pub const RULE_PAD_Y: f32 = 8.;
    /// A line of buttons, 6 under what's over it: rows that wrap keep this apart.
    pub const BUTTON_LINE: f32 = 38.;
    pub const BUTTONS_BEFORE: f32 = 6.;
    /// A button's box (drawButton): the label font's ascender to descender
    /// and 7 over and under it.
    pub const BUTTON_HEIGHT: f32 = 29.3;
    /// Three no-break spaces at 13 pt each side of a button's title, two for
    /// the pager's, and four between buttons.
    pub const BUTTON_PAD: f32 = 10.75;
    pub const PAGER_PAD: f32 = 7.15;
    pub const BUTTON_GAP: f32 = 14.3;
    /// A list's indent, and where its number starts (MarkdownRenderer.listIndent, markerStart).
    pub const INDENT: f32 = 30.;
    pub const NUMBER_AT: f32 = 8.;
    /// A done card's row: its circle in by the hover fill's padding
    /// (rowInset), its words past the circle.
    pub const ROW_INSET: f32 = 8.;
    pub const ROW_WORDS: f32 = 34.;
}

/// The done card's heading while background work goes on: an hourglass and
/// "Still running", with no Archive.
fn still_running_heading(cx: &App) -> AnyElement {
    let mark = crate::icons::symbol("hourglass")
        .with_size(px(15.))
        .text_color(style::secondary_text(cx))
        .into_any_element();
    h_flex()
        .w_full()
        .h(px(metrics::PAGED_HEADING))
        .child(card_title(mark, 3., "Still running", cx))
        .into_any_element()
}

/// A card's title: its mark, then the words in the title font (14 pt medium),
/// three quarters of a point lower than centring puts them, where TextKit's
/// rounded-down baseline offset leaves the Swift card's.
/// `gap` puts the words where the Swift title's space after its symbol does.
fn card_title(
    mark: AnyElement,
    gap: f32,
    words: impl Into<SharedString>,
    cx: &App,
) -> impl IntoElement {
    let words: SharedString = words.into();
    // Shrinks to an ellipsis rather than running under the buttons beside it.
    h_flex()
        .flex_1()
        .min_w_0()
        .items_center()
        .gap(px(gap))
        .child(mark)
        .child(
            div()
                .min_w_0()
                .truncate()
                .relative()
                .top(px(0.75))
                .text_size(px(style::size::CARD_TITLE))
                .line_height(px(17.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(style::label_text(cx))
                .child(words),
        )
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum ButtonLook {
    Plain,
    Picked,
}

/// The soft shadow a card's button sits up on (drawButton).
fn button_shadow() -> Vec<BoxShadow> {
    vec![BoxShadow::new(px(0.), px(1.), hsla(0., 0., 0., 0.25)).blur_radius(px(1.5))]
}

/// Which card the box last showed, for one that arrives while the thread's
/// on screen to settle in: not one that was there when the thread opened.
#[derive(Default)]
pub(crate) struct CardArrival {
    thread: Option<String>,
    seq: Option<i64>,
    since: Option<Instant>,
    /// The card settling in now, and when it arrived.
    arrived: Option<(i64, Instant)>,
    /// The last card seen arriving, for the dump.
    pub(crate) last: Option<i64>,
}

impl CardArrival {
    /// Notes the card showing now; says when it arrived, while it's settling
    /// or drawing its tick.
    pub(crate) fn saw(
        &mut self,
        thread: Option<&str>,
        seq: Option<i64>,
        reduce: bool,
    ) -> Option<Instant> {
        let now = Instant::now();
        if self.thread.as_deref() != thread || self.since.is_none() {
            // A thread just opened: its card was already there.
            *self = CardArrival {
                thread: thread.map(str::to_owned),
                seq,
                since: Some(now),
                arrived: None,
                last: None,
            };
            return None;
        }
        if self.seq != seq {
            self.seq = seq;
            // Not in the first moment after opening, while its events load.
            let settled_in = self
                .since
                .is_some_and(|since| now.duration_since(since) > Duration::from_millis(600));
            self.arrived = seq.filter(|_| settled_in).map(|seq| (seq, now));
            if let Some((seq, _)) = self.arrived {
                self.last = Some(seq);
            }
        }
        let (seq_now, at) = self.arrived?;
        let going = threadbear_core::juice::card_settling(at.elapsed(), reduce)
            || at.elapsed() < threadbear_core::juice::TICK_DRAW_END;
        (Some(seq_now) == seq && going).then_some(at)
    }
}

/// The done card's tick, drawn `t` of the way along (0 to 1): the tall
/// checkmark's own two strokes (icons.rs), 16 across, painted so far.
fn drawn_tick(t: f32, colour: Hsla) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |bounds, _, window, _| {
            let k = f32::from(bounds.size.width) / 24.;
            let at = |x: f32, y: f32| {
                point(
                    bounds.origin.x + gpui_kit::px(x * k),
                    bounds.origin.y + gpui_kit::px(y * k),
                )
            };
            let points: [(f32, f32); 3] = [(4., 13.5), (9., 19.), (20., 3.5)];
            let lengths: Vec<f32> = points
                .windows(2)
                .map(|w| (w[1].0 - w[0].0).hypot(w[1].1 - w[0].1))
                .collect();
            let mut left = t.clamp(0., 1.) * lengths.iter().sum::<f32>();
            if left <= 0. {
                return;
            }
            let width = 2. * k;
            let mut path = PathBuilder::stroke(gpui_kit::px(width));
            path.move_to(at(points[0].0, points[0].1));
            let mut ends = vec![points[0]];
            for (i, length) in lengths.iter().enumerate() {
                let (a, b) = (points[i], points[i + 1]);
                let u = (left / length).min(1.);
                let end = (a.0 + (b.0 - a.0) * u, a.1 + (b.1 - a.1) * u);
                path.line_to(at(end.0, end.1));
                ends.push(end);
                left -= length;
                if left <= 0. {
                    break;
                }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, colour);
            }
            // Round caps and joins: a dot at each point reached.
            for (x, y) in ends {
                let c = at(x, y);
                let dot = Bounds {
                    origin: point(
                        c.x - gpui_kit::px(width / 2.),
                        c.y - gpui_kit::px(width / 2.),
                    ),
                    size: size(gpui_kit::px(width), gpui_kit::px(width)),
                };
                window.paint_quad(fill(dot, colour).corner_radii(gpui_kit::px(width / 2.)));
            }
        },
    )
    .size(px(16.))
    .flex_none()
}

pub(crate) fn card_button(
    id: impl Into<ElementId>,
    title: &str,
    look: ButtonLook,
    tip: impl Into<SharedString>,
    cx: &App,
) -> Stateful<Div> {
    let tip: SharedString = tip.into();
    let (fill, text, edge) = match look {
        ButtonLook::Picked => (
            style::control_accent(cx),
            style::on_accent_text(cx),
            gpui_kit::transparent_black(),
        ),
        ButtonLook::Plain => (
            style::button_fill(cx),
            style::label_text(cx),
            style::button_edge(cx),
        ),
    };
    div()
        .id(id.into())
        .flex_none()
        .h(px(metrics::BUTTON_HEIGHT))
        // The edge is inside the box here, where the Swift one is on it.
        .px(px(metrics::BUTTON_PAD - 1.))
        .flex()
        .items_center()
        .rounded(px(7.5))
        .border_1()
        .border_color(edge)
        .bg(fill)
        .shadow(button_shadow())
        .text_color(text)
        .text_size(px(style::size::LABEL))
        .line_height(px(16.))
        .cursor_pointer()
        .hover(|s| s.opacity(0.85))
        // No tip where the button shows a card of its own instead.
        .when(!tip.is_empty(), |b| b.tip(tip))
        .child(title.to_owned())
}

/// When a motion's first frame was drawn: now, the first time it's asked.
pub(crate) fn first_frame(started: &std::cell::Cell<Option<Instant>>) -> Instant {
    started.get().unwrap_or_else(|| {
        let now = Instant::now();
        started.set(Some(now));
        now
    })
}

/// "2 of 3" between the pager's arrows. While the asks slide the number
/// rolls, the old one up and out as the new comes up from below (CardDeck).
fn page_counter(page: usize, count: usize, slide: Option<PageSlide>, cx: &App) -> AnyElement {
    let secondary = style::secondary_label(cx);
    let words = move |text: String| {
        div()
            .text_size(px(style::size::LABEL))
            .line_height(px(16.))
            .text_color(secondary)
            .child(text)
    };
    let Some(slide) = slide else {
        return div()
            .px(px(metrics::PAGER_PAD))
            .child(words(format!("{} of {count}", page + 1)))
            .into_any_element();
    };
    let travel = 10.;
    let new = ElementId::NamedInteger("card-page-in".into(), slide.serial);
    let old = ElementId::NamedInteger("card-page-out".into(), slide.serial);
    let number = div()
        .relative()
        .overflow_hidden()
        .child(words((slide.to + 1).to_string()).relative().with_animation(
            new,
            Animation::new(SLIDE).with_easing(ease_out),
            move |el, t| el.top(px(travel * (1. - t))).opacity(t),
        ))
        .child(
            words((slide.from + 1).to_string())
                .absolute()
                .top_0()
                .left_0()
                .with_animation(
                    old,
                    Animation::new(SLIDE).with_easing(ease_out),
                    move |el, t| el.top(px(-travel * t)).opacity(1. - t),
                ),
        );
    h_flex()
        .px(px(metrics::PAGER_PAD))
        .child(number)
        .child(words(format!(" of {count}")))
        .into_any_element()
}

/// ‹ and › on a paged card (asksHeading's arrows): boxed as a plain button
/// while there's a page that way, faint words otherwise, the same width either way.
fn pager_arrow(
    glyph: &'static str,
    enabled: bool,
    tip: &'static str,
    id: impl Into<ElementId>,
    cx: &App,
    on_press: impl Fn(&mut Window, &mut App) + 'static,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    div()
        .id(id.into())
        .flex_none()
        .h(px(metrics::BUTTON_HEIGHT))
        .flex()
        .items_center()
        .rounded(px(7.5))
        .text_size(px(style::size::LABEL))
        .line_height(px(16.))
        .tip(tip)
        .map(|s| {
            if enabled {
                s.px(px(metrics::PAGER_PAD - 1.))
                    .border_1()
                    .border_color(style::button_edge(cx))
                    .bg(style::button_fill(cx))
                    .shadow(button_shadow())
                    .text_color(style::label_text(cx))
                    .cursor_pointer()
                    .hover(|s| s.opacity(0.85))
                    // Before the window's own press takes the cursor.
                    .on_mouse_down(MouseButton::Left, move |_, window, cx| on_press(window, cx))
                    .on_click(on_click)
            } else {
                s.px(px(metrics::PAGER_PAD))
                    .text_color(style::faint_text(cx))
            }
        })
        .child(glyph)
}

fn tick_circle(ticked: bool, popping: Option<Duration>, cx: &App) -> impl IntoElement {
    let side = px(16.);
    if let Some(since) = popping.filter(|_| ticked) {
        // Just ticked (`juice::tick_pop`): the ring a little over its size
        // and back as the tick draws in, on the icon's own 24 grid (a ring
        // of 10 about the middle, the tick through 9,12 11,14 15,10).
        let (scale, drawn) = threadbear_core::juice::tick_pop(since);
        let accent = style::accent(cx);
        return canvas(
            |_, _, _| {},
            move |bounds, _, window, _| {
                let k = f32::from(bounds.size.width) / 24.;
                let middle = bounds.center();
                let at = |x: f32, y: f32| {
                    point(
                        middle.x + gpui_kit::px((x - 12.) * k * scale),
                        middle.y + gpui_kit::px((y - 12.) * k * scale),
                    )
                };
                let half = gpui_kit::px(11. * k * scale);
                let ring = Bounds {
                    origin: point(middle.x - half, middle.y - half),
                    size: size(half * 2., half * 2.),
                };
                window.paint_quad(
                    fill(ring, gpui_kit::transparent_black())
                        .corner_radii(half)
                        .border_widths(gpui_kit::px(2. * k))
                        .border_color(accent),
                );
                let points: [(f32, f32); 3] = [(9., 12.), (11., 14.), (15., 10.)];
                let lengths: Vec<f32> = points
                    .windows(2)
                    .map(|w| (w[1].0 - w[0].0).hypot(w[1].1 - w[0].1))
                    .collect();
                let mut left = drawn.clamp(0., 1.) * lengths.iter().sum::<f32>();
                if left <= 0. {
                    return;
                }
                let mut path = PathBuilder::stroke(gpui_kit::px(2. * k));
                path.move_to(at(points[0].0, points[0].1));
                for (i, length) in lengths.iter().enumerate() {
                    let (a, b) = (points[i], points[i + 1]);
                    let u = (left / length).min(1.);
                    path.line_to(at(a.0 + (b.0 - a.0) * u, a.1 + (b.1 - a.1) * u));
                    left -= length;
                    if left <= 0. {
                        break;
                    }
                }
                if let Ok(path) = path.build() {
                    window.paint_path(path, accent);
                }
            },
        )
        .size(side)
        .flex_none()
        .into_any_element();
    }
    if ticked {
        Icon::from(IconName::CircleCheck)
            .with_size(side)
            .text_color(style::accent(cx))
            .into_any_element()
    } else {
        div()
            .size(side)
            .rounded_full()
            .border_1()
            .border_color(style::quiet_text(cx))
            .into_any_element()
    }
}

fn radio_circle(picked: bool, cx: &App) -> impl IntoElement {
    let side = px(16.);
    if picked {
        div()
            .size(side)
            .flex_none()
            .rounded_full()
            .border_2()
            .border_color(style::accent(cx))
            .flex()
            .items_center()
            .justify_center()
            .child(div().size(px(7.)).rounded_full().bg(style::accent(cx)))
            .into_any_element()
    } else {
        div()
            .size(side)
            .flex_none()
            .rounded_full()
            .border_1()
            .border_color(style::quiet_text(cx))
            .into_any_element()
    }
}

/// "Or carry on" and the like: small, secondary, on a 19 pt line 10 under
/// what's above, in by the rows' inset.
fn small_label(text: &'static str, cx: &App) -> impl IntoElement {
    div()
        .mt(px(10.))
        .pl(px(metrics::ROW_INSET))
        .text_size(px(style::size::SMALL))
        .line_height(px(metrics::WHERE_LINE))
        .text_color(style::secondary_label(cx))
        .child(text)
}

/// The done card's button: Archive, or Back to Inbox on a thread that's
/// already archived (its click toggles either way, `toggle_archive_of`).
pub(crate) fn done_archive_words(archived: bool) -> (&'static str, &'static str) {
    if archived {
        ("Back to Inbox", "Unarchive this thread")
    } else {
        ("Archive", "Archive this thread")
    }
}

#[cfg(test)]
mod tests {
    // By name: the kit's prelude has a `test` of its own.
    use super::{ask_paragraph, metrics, rule_change_height, starts_a_block};
    use threadbear_core::reducer::{Ask, AskRule};

    #[test]
    fn a_rule_cards_blocks_count_toward_its_height() {
        let short = AskRule {
            title: "Add this rule to your global rules?".into(),
            remove: vec![],
            add: vec!["- Always run the linter before landing.".into()],
        };
        let one = metrics::RULE_BEFORE + metrics::RULE_LINE + 2. * metrics::RULE_PAD_Y;
        assert_eq!(rule_change_height(&short), one);
        // A long rule in place of an old one: two blocks, the long one on three lines.
        let swap = AskRule {
            remove: vec!["- Run slack-read for Slack.".into()],
            add: vec!["x".repeat(150)],
            ..short
        };
        assert_eq!(
            rule_change_height(&swap),
            one + 3. * metrics::RULE_LINE + 2. * metrics::RULE_PAD_Y + metrics::RULE_GAP
        );
    }

    #[test]
    fn an_ask_that_reads_as_markdown_structure_stays_words() {
        for (text, escaped) in [
            ("- remove the old key", "\\- remove the old key"),
            ("2. then this", "2\\. then this"),
            ("10) or this", "10\\) or this"),
            ("# not a heading", "\\# not a heading"),
            ("> quoted", "\\> quoted"),
            ("<b>", "\\<b>"),
        ] {
            assert!(starts_a_block(text), "{text}");
            assert_eq!(ask_paragraph(&Ask::new(text)), escaped);
        }
        for text in [
            "Accept the new agreement",
            "2026 was busy",
            "-1 is fine",
            "#hashtag",
            "10.5 points",
        ] {
            assert!(!starts_a_block(text), "{text}");
        }
    }
}
