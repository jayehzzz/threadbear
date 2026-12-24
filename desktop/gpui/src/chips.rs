// Chips among a message's words (rich.picturechips, rich.cardchips,
// rich.threadchips): in Mike's bubble a "[Picture N]" is a chip for that
// picture, a Notion card's or another thread's link a chip with its title
// (RowRenderer.userText, PictureChips.swift, CardChips.swift); in a reply a
// thread's id is a chip, and a message from another thread's agent names
// that thread as one (ThreadChips.swift, RowRenderer.agentMessageText).
// Where they go is threadbear_core::chips; this draws them, lays the
// bubble's lines out round them, and shows a chip's card while the pointer
// rests on it (TextKit's hoverChip and ChipCardWindow).
use crate::open_gate::{self, Origin};
use crate::style::{self, size};
use crate::thread::ThreadPane;
use crate::tips::Tip as _;
use gpui_kit::base::text::{
    InlineElement, InlineRenderContext, MarkdownNode, MarkdownParseContext, MarkdownPlugin,
};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use std::collections::HashMap;
use std::ops::Range;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use threadbear_core::chips::{self as found, Mention, MentionKind, Piece, ThreadIndex};
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::reducer::{ImageRef, UserMessage};

/// A chip at the bubble's 15 pt (PictureChip.Metrics): 20 tall, a 14-point
/// picture 3 in from its edge, 5 to its label at 13 pt, 7 after it.
const CHIP_ICON: f32 = 14.;
const CHIP_INSET: f32 = 3.;
const CHIP_GAP: f32 = 5.;
const CHIP_TRAILING: f32 = 7.;
const CHIP_RADIUS: f32 = 6.;
const CHIP_LABEL: f32 = 13.;
/// The widest a card's title gets before it's cut short (CardChip.maxLabel).
const CARD_LABEL_MAX: f32 = 230.;

/// How long the pointer rests on a chip before its card shows: a thread's
/// and a picture's quickly, a page's a little longer, as links are
/// everywhere (TextKit's hoverChip and hoverPeek).
const QUICK: Duration = Duration::from_millis(350);
pub(crate) const SLOWER: Duration = Duration::from_millis(500);

// ---------------------------------------------------------------- hover cards

/// The chip the pointer is resting on, and since when: its card shows once
/// it's been there a moment, and goes when it leaves.
static HOVERED: Mutex<Option<(SharedString, Instant)>> = Mutex::new(None);

pub(crate) fn hover(
    key: &SharedString,
    on: bool,
    delay: Duration,
    window: &mut Window,
    cx: &mut App,
) {
    let mut hovered = HOVERED.lock().unwrap_or_else(|e| e.into_inner());
    if on {
        *hovered = Some((key.clone(), Instant::now()));
        cx.spawn(async move |cx| {
            cx.background_executor()
                .timer(delay + Duration::from_millis(20))
                .await;
            cx.update(|cx| cx.refresh_windows());
        })
        .detach();
    } else if hovered.as_ref().is_some_and(|(k, _)| k == key) {
        *hovered = None;
        window.refresh();
    }
}

pub(crate) fn card_shown(key: &str, delay: Duration) -> bool {
    HOVERED
        .lock()
        .ok()
        .and_then(|h| {
            h.as_ref()
                .map(|(k, at)| k.as_ref() == key && at.elapsed() >= delay)
        })
        .unwrap_or(false)
}

/// Shows `key`'s card now, as a script's `peek` does.
#[cfg(feature = "automation")]
pub(crate) fn show_card(key: Option<&str>) {
    let mut hovered = HOVERED.lock().unwrap_or_else(|e| e.into_inner());
    *hovered = key.map(|k| {
        (
            SharedString::from(k.to_owned()),
            Instant::now() - Duration::from_secs(10),
        )
    });
}

/// A card under a chip `height` tall (ChipCardWindow): its left edge on the
/// chip's, 4 below it, kept in the window.
pub(crate) fn under(height: f32, card: AnyElement) -> AnyElement {
    div()
        .absolute()
        .left_0()
        .top(px(height + 4.))
        .child(
            deferred(
                anchored()
                    .snap_to_window_with_margin(px(8.))
                    .child(div().occlude().child(card)),
            )
            .with_priority(2),
        )
        .into_any_element()
}

fn under_chip(card: AnyElement) -> AnyElement {
    under(size::CHIP_HEIGHT, card)
}

/// The card's look: a small rounded window's (ChipCardWindow), 8 round with
/// a hairline edge.
pub(crate) fn card_frame(cx: &App) -> Div {
    div()
        .rounded(px(8.))
        .bg(cx.theme().popover)
        .border(gpui_kit::px(0.5))
        .border_color(style::card_border(cx))
        .shadow_lg()
}

/// A thread's or a page's card (ThreadChipCard, LinkPeekCard): its title,
/// where it is, and that a click opens it.
pub(crate) fn words_card(title: &str, detail: &str, cx: &App) -> AnyElement {
    words_card_saying(title, detail, "Click to open", cx)
}

/// `words_card` with its own last line, for what a click does.
pub(crate) fn words_card_saying(title: &str, detail: &str, footer: &str, cx: &App) -> AnyElement {
    card_frame(cx)
        .w(px(300.))
        .px(px(12.))
        .py(px(10.))
        .child(
            v_flex()
                .gap(px(3.))
                .child(
                    div()
                        .text_size(px(size::LABEL))
                        .line_height(px(style::natural_line(size::LABEL)))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(style::label_text(cx))
                        .line_clamp(2)
                        .child(title.to_owned()),
                )
                .child(
                    div()
                        .text_size(px(size::DETAIL))
                        .line_height(px(style::natural_line(size::DETAIL)))
                        .text_color(style::secondary_label(cx))
                        .truncate()
                        .child(detail.to_owned()),
                )
                .child(
                    div()
                        .pt(px(3.))
                        .text_size(px(size::SMALL))
                        .line_height(px(style::natural_line(size::SMALL)))
                        .text_color(style::tertiary_label(cx))
                        .child(footer.to_owned()),
                ),
        )
        .into_any_element()
}

/// A picture chip's card: the picture alone in a 276 by 170 box, as its
/// file name means nothing to Mike (LinkPeekCard, pictureOnly).
fn picture_card(image: &ImageRef, cx: &App) -> AnyElement {
    const BOX: (f32, f32) = (276., 170.);
    // Fitted to the box, a small picture made bigger too, as SwiftUI's
    // resizable image fits it; its own size where the runner gave it, else
    // the box's shape.
    let (w, h) = match (image.width, image.height) {
        (Some(w), Some(h)) if w > 0 && h > 0 => (w as f32, h as f32),
        _ => BOX,
    };
    let scale = (BOX.0 / w).min(BOX.1 / h);
    card_frame(cx)
        .p(px(6.))
        .child(
            div()
                .w(px(BOX.0))
                .h(px(BOX.1))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    img(crate::rows::markdown::file_picture(&image.path))
                        .w(px((w * scale).floor()))
                        .h(px((h * scale).floor()))
                        .rounded(px(3.))
                        .object_fit(ObjectFit::Contain),
                ),
        )
        .into_any_element()
}

/// The card for a thread, or None if it's gone (ThreadChipCard.make).
pub(crate) fn thread_card(
    thread_id: &str,
    threads: &HashMap<String, Arc<ThreadSummary>>,
    accounts: &[threadbear_core::logins::Account],
    cx: &App,
) -> Option<AnyElement> {
    let thread = threads.get(thread_id)?;
    let title = if thread.title.is_empty() {
        "Untitled thread"
    } else {
        thread.title.as_str()
    };
    let account = (!thread.account_id.is_empty())
        .then(|| threadbear_core::logins::short_account_name(&thread.account_id, accounts));
    let status =
        threadbear_core::highlights::thread_status(thread, &threadbear_core::chrono::Local::now());
    let detail = found::thread_detail(
        &threadbear_core::new_thread::short_folder(&thread.cwd),
        account.as_deref(),
        &status,
    );
    Some(words_card(title, &detail, cx))
}

// ---------------------------------------------------------------- Mike's bubble

/// What a chip in the bubble stands for.
#[derive(Clone)]
pub(crate) enum ChipKind {
    /// The message's picture at this index.
    Picture(usize),
    Card {
        title: String,
        url: String,
    },
    Task {
        title: String,
        id: String,
    },
    Thread {
        title: String,
        id: String,
    },
    /// A file on the Mac that isn't uploaded, by its path (`find_files`).
    File {
        name: String,
        path: String,
    },
    /// A GitHub pull request, its link's words and its page.
    Pr {
        title: String,
        url: String,
    },
}

impl ChipKind {
    fn label(&self) -> String {
        match self {
            ChipKind::Picture(index) => format!("Picture {}", index + 1),
            ChipKind::Task { title, .. }
            | ChipKind::Card { title, .. }
            | ChipKind::Thread { title, .. } => title.clone(),
            ChipKind::File { name, .. } => name.clone(),
            ChipKind::Pr { title, url } => found::pr_chip_label(title, url),
        }
    }

    /// The bubble's symbol for it: the photo (the pictures are over the
    /// words there), a card, or a speech bubble for a thread.
    fn symbol(&self) -> &'static str {
        match self {
            ChipKind::Picture(_) => "photo",
            ChipKind::Card { .. } => "square.text.square",
            ChipKind::Task { .. } => "checklist",
            ChipKind::Thread { .. } => "bubble.left",
            ChipKind::File { name, .. } => crate::composer_inline::file_symbol(name),
            ChipKind::Pr { .. } => "arrow.triangle.pull",
        }
    }

    /// For the dump: "picture: Picture 1", "card: Fix the button",
    /// "thread: Morning brief".
    fn described(&self) -> String {
        let kind = match self {
            ChipKind::Picture(_) => "picture",
            ChipKind::Card { .. } => "card",
            ChipKind::Task { .. } => "task",
            ChipKind::Thread { .. } => "thread",
            ChipKind::File { .. } => "file",
            ChipKind::Pr { .. } => "pr",
        };
        format!("{kind}: {}", self.label())
    }
}

/// A piece of a bubble's line: words, or a chip.
enum Token {
    Words(String),
    Chip(ChipKind),
}

fn chip_kind(mention: &Mention) -> ChipKind {
    match (mention.kind, mention.thread_id()) {
        (MentionKind::Thread, Some(id)) => ChipKind::Thread {
            title: mention.title.clone(),
            id: id.to_owned(),
        },
        (MentionKind::Task, _) => ChipKind::Task {
            title: mention.title.clone(),
            id: mention.url.trim_start_matches("task:").to_owned(),
        },
        (MentionKind::File, _) => ChipKind::File {
            name: mention.title.clone(),
            path: mention.url.clone(),
        },
        (MentionKind::Pr, _) => ChipKind::Pr {
            title: mention.title.clone(),
            url: mention.url.clone(),
        },
        _ => ChipKind::Card {
            title: mention.title.clone(),
            url: mention.url.clone(),
        },
    }
}

/// The chips Mike's bubble draws among its words, for the dump (both apps'
/// `chips`).
pub(crate) fn described(message: &UserMessage) -> Option<Vec<String>> {
    if message.shows_as_note() || message.agent_header().is_some() {
        return None;
    }
    let chips: Vec<String> = found::message_pieces(&message.text, message.images.len())
        .iter()
        .filter_map(|p| match p {
            Piece::Picture(index) => Some(ChipKind::Picture(*index).described()),
            Piece::Mention(mention) => Some(chip_kind(mention).described()),
            Piece::Words(_) => None,
        })
        .collect();
    (!chips.is_empty()).then_some(chips)
}

fn text_width(text: &str, font_size: f32, window: &Window) -> Pixels {
    let style = window.text_style();
    let run = TextRun {
        len: text.len(),
        font: style.font(),
        color: style.color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    window
        .text_system()
        .shape_line(text.to_owned().into(), px(font_size), &[run], None)
        .width
}

/// A chip's width: its picture and gap, its label (a card's cut short), the
/// room after it, and its edges.
fn chip_width(kind: &ChipKind, window: &Window) -> Pixels {
    if let ChipKind::Pr { title, url } = kind {
        let measure = |text: &str, size: f32| text_width(text, size, window);
        if let Some(width) = crate::pr_pills::PrPill::width(title, url, measure) {
            return width;
        }
    }
    let mut label = text_width(&kind.label(), CHIP_LABEL, window).ceil();
    if !matches!(kind, ChipKind::Picture(_)) {
        label = label.min(px(CARD_LABEL_MAX));
    }
    // A file's dot, after the same gap.
    let dot = if matches!(kind, ChipKind::File { .. }) {
        CHIP_GAP + crate::composer_inline::FILE_DOT
    } else {
        0.
    };
    px(CHIP_INSET + CHIP_ICON + CHIP_GAP + CHIP_TRAILING + dot) + label
}

/// The bubble's lines, broken where the words would wrap at `max` with each
/// chip as one unbreakable piece, as TextKit lays the Swift bubble's
/// attachments out.
fn lay_out(pieces: Vec<Piece>, max: Pixels, window: &Window) -> Vec<Vec<Token>> {
    let mut lines: Vec<Vec<Token>> = vec![Vec::new()];
    // What the line's taken up to its last piece's end, its trailing spaces
    // counted (they hang past the edge when it wraps).
    let mut used = Pixels::ZERO;
    #[expect(
        clippy::expect_used,
        reason = "the list starts with a line and only grows"
    )]
    let add = |lines: &mut Vec<Vec<Token>>,
               used: &mut Pixels,
               token: Token,
               ink: Pixels,
               full: Pixels| {
        if lines.last().is_some_and(|l| !l.is_empty()) && *used + ink > max {
            lines.push(Vec::new());
            *used = Pixels::ZERO;
        }
        *used += full;
        lines.last_mut().expect("a line").push(token);
    };
    for piece in pieces {
        match piece {
            Piece::Words(text) => {
                for (n, paragraph) in text.split('\n').enumerate() {
                    if n > 0 {
                        lines.push(Vec::new());
                        used = Pixels::ZERO;
                    }
                    for word in paragraph.split_inclusive(' ') {
                        let full = text_width(word, size::BODY, window);
                        let ink = text_width(word.trim_end_matches(' '), size::BODY, window);
                        add(
                            &mut lines,
                            &mut used,
                            Token::Words(word.to_owned()),
                            ink,
                            full,
                        );
                    }
                }
            }
            Piece::Picture(index) => {
                let kind = ChipKind::Picture(index);
                let width = chip_width(&kind, window);
                add(&mut lines, &mut used, Token::Chip(kind), width, width);
            }
            Piece::Mention(mention) => {
                let kind = chip_kind(&mention);
                let width = chip_width(&kind, window);
                add(&mut lines, &mut used, Token::Chip(kind), width, width);
            }
        }
    }
    lines
}

/// A line's width as it's drawn: each run of words between chips measured
/// whole, as one text draws it, the line's last without its trailing
/// spaces, and the chips.
fn drawn_width(tokens: &[Token], window: &Window) -> Pixels {
    let mut width = Pixels::ZERO;
    let mut run = String::new();
    let measure = |run: &mut String, last: bool| -> Pixels {
        let text = if last {
            run.trim_end_matches(' ')
        } else {
            run.as_str()
        };
        let width = if text.is_empty() {
            Pixels::ZERO
        } else {
            text_width(text, size::BODY, window)
        };
        run.clear();
        width
    };
    for token in tokens {
        match token {
            Token::Words(words) => run.push_str(words),
            Token::Chip(kind) => {
                width += measure(&mut run, false);
                width += chip_width(kind, window);
            }
        }
    }
    width + measure(&mut run, true)
}

/// A chip's face (PictureChip.draw, CardChip.draw): a small rounded tag
/// with its symbol and its label, or a PR's pill (pr_pills.rs). Mike's
/// bubble's, and a done card's rows' (`row_words`).
fn chip_face(key: &SharedString, kind: &ChipKind, retina: bool, cx: &App) -> Stateful<Div> {
    if let ChipKind::Pr { title, url } = kind {
        if let Some(pill) = crate::pr_pills::PrPill::chip(title, url, cx) {
            return pill.pressable(key.clone(), cx);
        }
    }
    let (fill, secondary) = (style::chip_fill(cx), style::secondary_label(cx));
    // Its half-point edge (NSColor.separatorColor): a pixel on a Retina
    // screen; on a 1x one AppKit's comes out at half strength, so this
    // does too.
    let edge = if retina {
        style::hairline(cx)
    } else {
        style::hairline(cx).opacity(0.5)
    };
    let label = div()
        .text_size(px(CHIP_LABEL))
        .line_height(px(16.))
        .text_color(secondary)
        .whitespace_nowrap()
        .when(!matches!(kind, ChipKind::Picture(_)), |d| {
            d.max_w(px(CARD_LABEL_MAX)).truncate()
        })
        .child(kind.label());
    // SF's symbols fill the 14-point box; Lucide's draw a little inside theirs.
    let symbol = div()
        .size(px(CHIP_ICON))
        .flex()
        .items_center()
        .justify_center()
        .child(
            crate::icons::symbol(kind.symbol())
                .size(px(13.))
                .text_color(secondary),
        );
    div()
        .id(ElementId::Name(key.clone()))
        .relative()
        .flex_none()
        .h(px(size::CHIP_HEIGHT))
        .pl(px(CHIP_INSET))
        .pr(px(CHIP_TRAILING))
        .flex()
        .items_center()
        .gap(px(CHIP_GAP))
        .rounded(px(CHIP_RADIUS))
        .bg(fill)
        .border(gpui_kit::px(0.5))
        .border_color(edge)
        .cursor_pointer()
        .child(symbol)
        .child(label)
        .when(matches!(kind, ChipKind::File { .. }), |d| {
            d.child(crate::composer_inline::file_dot(cx))
        })
        // Not the start of a selection in the words round it.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
}

impl ThreadPane {
    /// The bubble's words with its chips among them, laid out line by line,
    /// and how wide its widest line is; None for a message with no chips,
    /// which stays one piece of selectable text.
    pub(crate) fn chip_lines(
        &mut self,
        ix: usize,
        row_id: &str,
        message: &UserMessage,
        max: Pixels,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<(Pixels, AnyElement)> {
        let pieces = found::message_pieces(&message.text, message.images.len());
        if pieces.iter().all(|p| matches!(p, Piece::Words(_))) {
            return None;
        }
        let lines = lay_out(pieces, max, window);
        let widest = lines
            .iter()
            .map(|l| drawn_width(l, window).min(max))
            .fold(Pixels::ZERO, Pixels::max)
            .ceil();
        let mut body = v_flex();
        for (n, tokens) in lines.into_iter().enumerate() {
            let mut line = h_flex().min_h(px(size::BODY_LINE)).items_center();
            // Words between chips as one run of selectable text each, its
            // web addresses links (`bubble_words`).
            let mut words = String::new();
            let (mut runs, mut chips) = (0, 0);
            let flush = |this: &Self,
                         line: Div,
                         words: &mut String,
                         runs: &mut usize,
                         cx: &mut Context<Self>|
             -> Div {
                if words.is_empty() {
                    return line;
                }
                *runs += 1;
                let id = ("user-chip-text", ix * 100_000 + n * 100 + *runs);
                // A word wider than the entire bubble already has a line to itself.
                // Give selectable text the bubble limit so GPUI wraps it without
                // splitting a link or a grapheme across separate text elements.
                line.child(div().flex_none().max_w(max).child(this.bubble_words(
                    id,
                    std::mem::take(words),
                    row_id,
                    cx,
                )))
            };
            for token in tokens {
                match token {
                    Token::Words(text) => words.push_str(&text),
                    Token::Chip(kind) => {
                        line = flush(self, line, &mut words, &mut runs, cx);
                        chips += 1;
                        line = line.child(self.bubble_chip(
                            ix,
                            n,
                            chips,
                            kind,
                            &message.images,
                            window.scale_factor() >= 2.,
                            cx,
                        ));
                    }
                }
            }
            line = flush(self, line, &mut words, &mut runs, cx);
            body = body.child(line);
        }
        Some((widest, body.into_any_element()))
    }

    /// One chip in the bubble (PictureChip.draw, CardChip.draw): a small
    /// rounded tag with its symbol and label, which opens what it stands
    /// for and shows its card after a moment.
    #[expect(
        clippy::too_many_arguments,
        reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
    )]
    fn bubble_chip(
        &self,
        ix: usize,
        line: usize,
        at: usize,
        kind: ChipKind,
        images: &[ImageRef],
        retina: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key = SharedString::from(format!("bubble-chip-{ix}-{line}-{at}-{}", kind.label()));
        if let ChipKind::Pr { url, .. } = &kind {
            crate::pr_pills::ask(url, cx);
        }
        let chip = chip_face(&key, &kind, retina, cx);
        let origin = self.origin();
        let name = kind.label();
        let place = crate::viewer::Place::default();
        let chip = match kind {
            // Another Mac's picture: its path names a file on that Mac, and
            // read here it's whatever this Mac has at that path (Codex's review
            // of the drags, 12 Nov), so it opens no card. The viewer asks that
            // Mac for it through the runner, as the tile over the words does
            // (remote_pictures.rs), so a click opens that (Mike, 18 Nov).
            ChipKind::Picture(index) if origin != Origin::ThisMac => {
                let runner = self.summary.runner_id.clone();
                let images = images.to_vec();
                let places = crate::viewer::Places::only(index, place.clone());
                chip.child(place.tracker())
                    .tip(crate::viewer::TILE_TIP)
                    .on_click(move |_, window, cx| {
                        crate::viewer::open_from_tile(
                            &images,
                            index,
                            &places,
                            runner.as_deref(),
                            window,
                            cx,
                        )
                    })
            }
            ChipKind::Picture(index) => {
                let picture = images.get(index);
                let shown = picture
                    .filter(|_| card_shown(&key, QUICK))
                    .map(|p| under_chip(picture_card(p, cx)));
                let images = images.to_vec();
                let places = crate::viewer::Places::only(index, place.clone());
                let hover_key = key;
                chip.child(place.tracker())
                    .on_hover(move |on, window, cx| hover(&hover_key, *on, QUICK, window, cx))
                    // The in-app viewer, as a click on the picture over the words does.
                    .on_click(move |_, window, cx| {
                        crate::viewer::open_from_tile(&images, index, &places, None, window, cx)
                    })
                    .children(shown)
            }
            ChipKind::Card { title, url } => {
                let shown = card_shown(&key, SLOWER).then(|| {
                    under_chip(words_card(
                        &page_title(&title, &url),
                        &threadbear_core::highlights::text::address(&url),
                        cx,
                    ))
                });
                let cwd = self.summary.cwd.clone();
                let hover_key = key;
                chip.on_hover(move |on, window, cx| hover(&hover_key, *on, SLOWER, window, cx))
                    // Through the open gate, as the reply's links go.
                    .on_click(move |_, _, cx| open_gate::open_link(&url, origin, &cwd, cx))
                    .children(shown)
            }
            // Another Mac's file is on that Mac, so it opens nothing here.
            ChipKind::File { .. } if origin != Origin::ThisMac => {
                let runner = self.summary.runner_id.clone().unwrap_or_default();
                let mac = self.composer.read(cx).app.upgrade().map_or_else(
                    || "another Mac".to_owned(),
                    |app| app.read(cx).runner_name_of(&runner),
                );
                chip.cursor_default()
                    .tip(format!("Not uploaded: this file is on {mac}"))
            }
            ChipKind::File { path, .. } => {
                let path = threadbear_core::reducer::text::expanding_tilde(&path);
                let shown = card_shown(&key, SLOWER).then(|| {
                    under_chip(words_card(
                        &name,
                        &crate::composer_inline::short_path(&path),
                        cx,
                    ))
                });
                let hover_key = key;
                chip.on_hover(move |on, window, cx| hover(&hover_key, *on, SLOWER, window, cx))
                    .on_click(move |_, _, cx| open_gate::open_file(&path, origin, cx))
                    .children(shown)
            }
            ChipKind::Task { id, .. } => {
                if let Some(task) = crate::task_pills::Pill::find_task_pill(&id, cx) {
                    return crate::task_pills::pill(key.to_string(), &task, cx).into_any_element();
                }
                chip.cursor_default().tip("Task unavailable")
            }
            ChipKind::Thread { id, .. } => {
                let shown = card_shown(&key, QUICK)
                    .then(|| self.thread_card_for(&id, cx))
                    .flatten()
                    .map(under_chip);
                let hover_key = key;
                chip.on_hover(move |on, window, cx| hover(&hover_key, *on, QUICK, window, cx))
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.open_thread_link(&id, window, cx)
                    }))
                    .children(shown)
            }
            // Beside the thread, as a PR link in a reply opens (`follow_link`).
            ChipKind::Pr { url, .. } => {
                let shown = card_shown(&key, SLOWER).then(|| under_chip(pr_card(&url, &name, cx)));
                let hover_key = key;
                chip.on_hover(move |on, window, cx| hover(&hover_key, *on, SLOWER, window, cx))
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        this.link_clicked(&url, "", window, cx)
                    }))
                    .children(shown)
            }
        };
        // Its label is what it's called to a screen reader, and to a script.
        chip.test_support()
            .role(Role::Link)
            .aria_label(name)
            .into_any_element()
    }

    /// The thread's hover card, from the app's thread list.
    pub(crate) fn thread_card_for(&self, id: &str, cx: &App) -> Option<AnyElement> {
        let app = self.composer.read(cx).app.upgrade()?;
        let app = app.read(cx);
        thread_card(id, &app.threads, &app.logins.accounts, cx)
    }
}

/// A page's card title: the link's words, unless they're the address again
/// (LinkPeekCard.title).
fn page_title(words: &str, url: &str) -> String {
    let address = threadbear_core::highlights::text::address(url);
    if !words.is_empty() && !address.starts_with(words) && !url.starts_with(words) {
        return words.to_owned();
    }
    address
}

// ---------------------------------------------------------------- PRs

fn the_app(cx: &App) -> Option<Entity<crate::app::Threadbear>> {
    cx.try_global::<crate::open_gate::GateNotices>()
        .and_then(|n| n.0.upgrade())
}

/// A PR chip's card: its title once the pane has read it, else the chip's
/// words, and its repo, number and state.
fn pr_card(url: &str, label: &str, cx: &App) -> AnyElement {
    let canonical = crate::pr_view::pr_url(url).unwrap_or_else(|| url.to_owned());
    let side = the_app(cx).map(|a| a.read(cx).side.clone());
    let (title, state) = side.map_or((None, None), |side| {
        let side = side.read(cx);
        (side.pr_title(&canonical), side.pr_state(&canonical))
    });
    let mut detail = threadbear_core::pull_requests::PrRef::parse(url).map_or_else(
        || threadbear_core::highlights::text::address(url),
        |r| format!("{}/{} #{}", r.owner, r.repo, r.number),
    );
    if let Some(state) = state {
        detail.push_str(" · ");
        detail.push_str(state.words());
    }
    words_card(title.as_deref().unwrap_or(label), &detail, cx)
}

// ---------------------------------------------------------------- a done card's rows

/// A piece of a done card's row: words, a chip, or a task's pill.
pub(crate) enum RowPiece {
    Words(String),
    Chip(ChipKind),
    Task(crate::task_pills::Pill),
}

/// A done card's row (a follow-up, a loose end) cut into its words and
/// chips, as Mike's bubble draws them: a link to a PR, a thread, a task or
/// a Notion card is its chip, a `#N` one of `tasks` (the thread's, by
/// number) that task's pill, and any other link its words. None when it
/// has no chip, so the row stays one text, as before.
pub(crate) fn row_pieces(
    text: &str,
    tasks: &HashMap<u64, crate::task_pills::Pill>,
    cx: &App,
) -> Option<Vec<RowPiece>> {
    let mut out = Vec::new();
    let words = |text: &str, out: &mut Vec<RowPiece>| {
        let text = found::link_words(text);
        let mut at = 0;
        for (start, end, n) in
            threadbear_core::task_mentions::task_numbers(&text, &|n| tasks.contains_key(&n))
        {
            if let Some(task) = tasks.get(&n) {
                if start > at {
                    out.push(RowPiece::Words(text[at..start].to_owned()));
                }
                out.push(RowPiece::Task(task.clone()));
                at = end;
            }
        }
        if at < text.len() {
            out.push(RowPiece::Words(text[at..].to_owned()));
        }
    };
    for piece in found::message_pieces(text, 0) {
        match piece {
            Piece::Words(text) => words(&text, &mut out),
            Piece::Mention(mention) => match chip_kind(&mention) {
                ChipKind::Task { title, id } => {
                    match crate::task_pills::Pill::find_task_pill(&id, cx) {
                        Some(task) => out.push(RowPiece::Task(task)),
                        None => out.push(RowPiece::Words(title)),
                    }
                }
                // A file opens where it is from Mike's own bubble; here its
                // path in backticks is words, as it was.
                ChipKind::File { .. } => {
                    out.push(RowPiece::Words(text[mention.range.clone()].to_owned()))
                }
                kind => out.push(RowPiece::Chip(kind)),
            },
            Piece::Picture(_) => {}
        }
    }
    out.iter()
        .any(|p| !matches!(p, RowPiece::Words(_)))
        .then_some(out)
}

/// A done card's row's chips, for the dump: "pr: README images #59",
/// "thread: Fix login", "task: #12 Tidy the imports".
#[cfg(feature = "automation")]
pub(crate) fn described_pieces(pieces: &[RowPiece]) -> Vec<String> {
    pieces
        .iter()
        .filter_map(|p| match p {
            RowPiece::Words(_) => None,
            RowPiece::Chip(kind) => Some(kind.described()),
            RowPiece::Task(task) => Some(format!("task: #{} {}", task.number, task.title)),
        })
        .collect()
}

/// What a click on a done card's chip opens, by its link (a PR's page,
/// `thread:<id>`, a card's page): the card's own way of following a link.
pub(crate) type OpenLink = std::rc::Rc<dyn Fn(&str, &mut Window, &mut App)>;

/// A done card's row's words with its chips among them, wrapping between
/// words as its words alone do. `key` makes each chip's hover its own. A
/// click on a chip opens it and goes no further, so it never ticks the row.
pub(crate) fn row_words(
    key: &str,
    pieces: Vec<RowPiece>,
    open: OpenLink,
    window: &Window,
    cx: &mut App,
) -> AnyElement {
    let retina = window.scale_factor() >= 2.;
    // Words next to words as one run, so a space between them stays with
    // the word before it.
    let mut merged: Vec<RowPiece> = Vec::with_capacity(pieces.len());
    for piece in pieces {
        match (merged.last_mut(), piece) {
            (Some(RowPiece::Words(before)), RowPiece::Words(more)) => before.push_str(&more),
            (_, piece) => merged.push(piece),
        }
    }
    let pieces = merged;
    let mut line = h_flex()
        .flex_wrap()
        .items_center()
        .min_h(px(size::BODY_LINE));
    for (n, piece) in pieces.into_iter().enumerate() {
        match piece {
            RowPiece::Words(text) => {
                for word in text.split_inclusive(' ') {
                    line = line.child(div().flex_none().whitespace_nowrap().child(word.to_owned()));
                }
            }
            RowPiece::Task(task) => {
                line = line.child(
                    crate::task_pills::pill(format!("{key}-task-{n}"), &task, cx)
                        .into_any_element(),
                );
            }
            RowPiece::Chip(kind) => {
                line = line.child(row_chip(
                    SharedString::from(format!("{key}-chip-{n}")),
                    kind,
                    open.clone(),
                    retina,
                    cx,
                ));
            }
        }
    }
    line.into_any_element()
}

/// One chip in a done card's row: the bubble's, its card after a moment.
fn row_chip(
    key: SharedString,
    kind: ChipKind,
    open: OpenLink,
    retina: bool,
    cx: &mut App,
) -> AnyElement {
    let name = kind.label();
    let (delay, target) = match &kind {
        ChipKind::Pr { url, .. } => {
            crate::pr_pills::ask(url, cx);
            (SLOWER, url.clone())
        }
        ChipKind::Thread { id, .. } => (QUICK, format!("thread:{id}")),
        ChipKind::Card { url, .. } => (SLOWER, url.clone()),
        ChipKind::Picture(_) | ChipKind::Task { .. } | ChipKind::File { .. } => {
            return div().child(name).into_any_element()
        }
    };
    let shown = card_shown(&key, delay)
        .then(|| match &kind {
            ChipKind::Pr { url, .. } => Some(pr_card(url, &name, cx)),
            ChipKind::Thread { id, .. } => the_app(cx).and_then(|app| {
                let app = app.read(cx);
                thread_card(id, &app.threads, &app.logins.accounts, cx)
            }),
            ChipKind::Card { title, url } => Some(words_card(
                &page_title(title, url),
                &threadbear_core::highlights::text::address(url),
                cx,
            )),
            _ => None,
        })
        .flatten()
        .map(under_chip);
    let hover_key = key.clone();
    chip_face(&key, &kind, retina, cx)
        .on_hover(move |on, window, cx| hover(&hover_key, *on, delay, window, cx))
        .on_click(move |_, window, cx| {
            cx.stop_propagation();
            open(&target, window, cx);
        })
        .children(shown)
        .test_support()
        .role(Role::Link)
        .aria_label(name)
        .into_any_element()
}

// ---------------------------------------------------------------- scripts

/// The web addresses among a bubble's words, which it draws as links: the
/// words between its chips, as `chip_lines` hands them to `bubble_words`.
#[cfg(feature = "automation")]
pub(crate) fn bubble_links(message: &UserMessage) -> Vec<String> {
    found::message_pieces(&message.text, message.images.len())
        .into_iter()
        .filter_map(|p| match p {
            Piece::Words(words) => Some(
                found::web_links(&words)
                    .into_iter()
                    .map(|r| words[r].to_owned())
                    .collect::<Vec<_>>(),
            ),
            _ => None,
        })
        .flatten()
        .collect()
}

/// `peek`, as the Swift app's: `{"row": id}` lists a message's chips with a
/// card ("Picture 1=/path | Fix the button=https://…"); with `words` (a
/// chip's label, or part of it) shows its card as resting the pointer on it
/// would ("ok window 0"), and `show: false` closes it; `press: true` presses
/// a picture's chip through real pointer events and says what the viewer
/// opened, as the Swift command says what Quick Look would ("ok quicklook
/// <index> of [paths]").
#[cfg(feature = "automation")]
pub(crate) fn peek_command(
    app: &Entity<crate::app::Threadbear>,
    cmd: &serde_json::Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<serde_json::Value, String> {
    use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
    use serde_json::json;
    use threadbear_core::reducer::RowContent;
    if cmd["show"].as_bool() == Some(false) {
        show_card(None);
        window.refresh();
        return Ok(json!("ok"));
    }
    let pane = app.read(cx).pane.clone().ok_or("no thread open")?;
    // With no `row`, the newest message with chips.
    let (ix, prefix, message) = {
        let rows = pane.read(cx).feed.model().rows();
        let ix = match cmd["row"].as_str() {
            Some(prefix) => rows
                .iter()
                .position(|r| r.id.starts_with(prefix))
                .ok_or_else(|| format!("no row starting {prefix:?}"))?,
            None => rows
                .iter()
                .rposition(|r| matches!(&r.content, RowContent::User(m) if described(m).is_some()))
                .ok_or("no message with chips")?,
        };
        let RowContent::User(message) = &rows[ix].content else {
            return Err(format!("{} isn't a message", rows[ix].id));
        };
        (ix, rows[ix].id.clone(), message.clone())
    };
    let chips: Vec<ChipKind> = found::message_pieces(&message.text, message.images.len())
        .iter()
        .filter_map(|p| match p {
            Piece::Picture(i) => Some(ChipKind::Picture(*i)),
            Piece::Mention(m) => Some(chip_kind(m)),
            Piece::Words(_) => None,
        })
        .collect();
    let Some(words) = cmd["words"].as_str() else {
        let lines: Vec<String> = chips
            .iter()
            .filter_map(|kind| match kind {
                ChipKind::Picture(i) => message
                    .images
                    .get(*i)
                    .map(|image| format!("{}={}", kind.label(), image.path)),
                ChipKind::Card { url, .. } => Some(format!("{}={url}", kind.label())),
                ChipKind::File { path, .. } => Some(format!("{}={path}", kind.label())),
                ChipKind::Pr { url, .. } => Some(format!("{}={url}", kind.label())),
                ChipKind::Task { .. } | ChipKind::Thread { .. } => None,
            })
            .collect();
        return Ok(json!(if lines.is_empty() {
            "ok none".to_owned()
        } else {
            format!("ok {}", lines.join(" | "))
        }));
    };
    let Some(kind) = chips.iter().find(|k| k.label().contains(words)).cloned() else {
        return Err(format!("no chip with {words} in {prefix}"));
    };
    // On screen first, as a person would see it.
    pane.update(cx, |p, cx| p.scroll_command(None, Some(&prefix), 120., cx))?;
    window.render_frame(cx);
    let mine = format!("bubble-chip-{ix}-");
    let element = window
        .find_all_by_label(&kind.label())
        .into_iter()
        .find(|e| {
            e.visible()
                && e.path()
                    .iter()
                    .any(|id| matches!(id, ElementId::Name(n) if n.starts_with(&mine)))
        })
        .ok_or_else(|| format!("the chip {words} isn't on screen"))?;
    if cmd["press"].as_bool() == Some(true) {
        let ChipKind::Picture(index) = kind else {
            return Err(format!("{words} isn't a picture's chip"));
        };
        let at = element.visible_bounds().center();
        window.pointer_move(at, None, cx);
        window.pointer_down(at, MouseButton::Left, cx);
        window.pointer_up(at, MouseButton::Left, cx);
        let side = app.read(cx).side.clone();
        let opened = crate::viewer::viewer_command(&side, &json!({}), cx)?;
        if opened.as_str().is_some_and(|s| s.starts_with("ok closed")) {
            return Err("nothing opened".into());
        }
        let paths: Vec<&str> = message.images.iter().map(|i| i.path.as_str()).collect();
        return Ok(json!(format!(
            "ok quicklook {index} of {}",
            serde_json::to_string(&paths).unwrap_or_default()
        )));
    }
    // Its card, as resting the pointer on it shows it.
    let key = element.path().iter().rev().find_map(|id| match id {
        ElementId::Name(n) if n.starts_with(&mine) => Some(n.to_string()),
        _ => None,
    });
    show_card(key.as_deref());
    window.refresh();
    window.render_frame(cx);
    Ok(json!("ok window 0"))
}

// ---------------------------------------------------------------- the thread list

/// Thread ids by their full id and 8-character prefix, from the app's
/// thread list (ThreadChips.update). Made again when the list changes
/// size, or a couple of seconds on, as a thread gone while another comes
/// leaves the size the same.
static INDEX: LazyLock<Mutex<Option<(usize, Instant, Arc<ThreadIndex>)>>> =
    LazyLock::new(|| Mutex::new(None));

pub(crate) fn thread_index(threads: &HashMap<String, Arc<ThreadSummary>>) -> Arc<ThreadIndex> {
    let mut cached = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((count, at, index)) = cached.as_ref() {
        if *count == threads.len() && at.elapsed() < Duration::from_secs(2) {
            return index.clone();
        }
    }
    let index = Arc::new(ThreadIndex::new(threads.keys().map(String::as_str)));
    *cached = Some((threads.len(), Instant::now(), index.clone()));
    index
}

// ---------------------------------------------------------------- a reply's thread ids

/// The link a reply's thread chip is written as for the markdown view:
/// `[85735a8f](tbchip:<the thread's id>)`, `?code` after the id for one that
/// was a code span. Threadbear's own, so an agent's own `thread:` links stay
/// links, as they are on the Mac.
const CHIP_SCHEME: &str = "tbchip:";

/// A reply's markdown with each thread id that names a thread as a chip's
/// link, and those chips' words and threads, in order (MarkdownRenderer.
/// markThreadRefs, ThreadChips). Only in its words as the parser reads
/// them: not in a code block, a link or an autolink, as a link keeps its
/// own destination. A code span that's just an id is the chip instead, as
/// the Mac draws its chip in place of the code's pill; an id inside longer
/// code stays code.
pub(crate) fn link_thread_ids<'a>(
    text: &'a str,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> (std::borrow::Cow<'a, str>, Vec<(String, String)>) {
    use std::borrow::Cow;
    let mut chips = Vec::new();
    if !found::thread_ref_candidates(text)
        .into_iter()
        .any(|r| resolve(&text[r]).is_some())
    {
        return (Cow::Borrowed(text), chips);
    }
    let Ok(root) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else {
        return (Cow::Borrowed(text), chips);
    };
    let mut ids: Vec<(Range<usize>, String, String, bool)> = Vec::new();
    collect_ids(&root, text, resolve, &mut ids);
    ids.sort_by_key(|(range, ..)| range.start);
    let mut out = String::with_capacity(text.len() + ids.len() * 56);
    let mut at = 0;
    for (range, word, id, code) in ids {
        // The id goes into the link's destination as it is, so only one of
        // a thread id's characters: an id another runner made up with a `)`
        // in it would end the link and write markdown of its own after it
        // (Daybreak 102). The index only holds such ids, but this is where
        // it's written.
        if range.start < at || !threadbear_core::thread_link::is_thread_id(&id) {
            continue;
        }
        out.push_str(&text[at..range.start]);
        out.push_str(&format!(
            "[{word}]({CHIP_SCHEME}{id}{})",
            if code { "?code" } else { "" }
        ));
        chips.push((word, id));
        at = range.end;
    }
    out.push_str(&text[at..]);
    (Cow::Owned(out), chips)
}

/// The ids in the reply's words, where they are in its text, and whether
/// each was a code span of its own.
fn collect_ids(
    node: &markdown::mdast::Node,
    text: &str,
    resolve: &dyn Fn(&str) -> Option<String>,
    out: &mut Vec<(Range<usize>, String, String, bool)>,
) {
    use markdown::mdast::Node;
    match node {
        Node::Text(words) => {
            let Some(at) = words.position.as_ref() else {
                return;
            };
            let Some(source) = text.get(at.start.offset..at.end.offset) else {
                return;
            };
            for found in found::thread_ref_candidates(source) {
                if let Some(id) = resolve(&source[found.clone()]) {
                    out.push((
                        at.start.offset + found.start..at.start.offset + found.end,
                        source[found].to_owned(),
                        id,
                        false,
                    ));
                }
            }
        }
        Node::InlineCode(code) => {
            let Some(at) = code.position.as_ref() else {
                return;
            };
            let whole = found::thread_ref_candidates(&code.value)
                .first()
                .is_some_and(|r| r.start == 0 && r.end == code.value.len());
            if let Some(id) = whole.then(|| resolve(&code.value)).flatten() {
                out.push((at.start.offset..at.end.offset, code.value.clone(), id, true));
            }
        }
        // A link keeps its own destination; code blocks and the rest aren't words.
        Node::Link(_)
        | Node::LinkReference(_)
        | Node::Code(_)
        | Node::Html(_)
        | Node::Image(_)
        | Node::ImageReference(_)
        | Node::Definition(_) => {}
        _ => {
            for child in node.children().into_iter().flatten() {
                collect_ids(child, text, resolve, out);
            }
        }
    }
}

/// The accent's faint fill behind a thread chip, and its words in the accent
/// (Theme.chipBackground, chipText).
fn chip_colours(cx: &App) -> (Hsla, Hsla) {
    let accent = style::control_accent(cx);
    (
        accent.opacity(if cx.theme().is_dark() { 0.2 } else { 0.12 }),
        accent,
    )
}

/// Opens a thread by its id from a chip, as a `thread:` link in the
/// transcript does (the app's own handling of OpenThreadRequest).
fn open_thread(id: &str, window: &mut Window, cx: &mut App) {
    let Some(app) = cx
        .try_global::<crate::open_gate::GateNotices>()
        .and_then(|n| n.0.upgrade())
    else {
        return;
    };
    let id = id.to_owned();
    app.update(cx, |t, cx| {
        if t.threads.contains_key(&id) {
            t.open(id, window, cx);
        }
    });
}

/// A thread chip's pill (BackgroundLayoutManager.drawPill): the accent's
/// fill reaching 2.5 past its words on each side into the spaces round it,
/// its words in the accent.
fn chip_pill(key: SharedString, word: String, height: f32, cx: &App) -> Stateful<Div> {
    let (fill, accent) = chip_colours(cx);
    div()
        .id(ElementId::Name(key))
        .relative()
        .flex_none()
        .h(px(height))
        .line_height(px(height))
        .px(px(2.5))
        .mx(px(-2.5))
        .rounded(px(3.5))
        .bg(fill)
        .text_color(accent)
        .whitespace_nowrap()
        .cursor_pointer()
        .child(word)
}

/// The markdown plugin that draws `[85735a8f](tbchip:<id>)` as the thread's
/// chip: its card after a moment, and a click opens the thread.
pub(crate) struct ThreadChipPills {
    /// The row it's in, so each chip's hover is its own and a script can
    /// find it.
    pub(crate) row: String,
}

#[derive(Clone)]
struct ChipRef {
    word: String,
    id: String,
    code: bool,
}

impl MarkdownPlugin for ThreadChipPills {
    fn name(&self) -> &str {
        "thread-chip"
    }

    fn parse(
        &self,
        node: &markdown::mdast::Node,
        _cx: &MarkdownParseContext<'_>,
    ) -> Option<MarkdownNode> {
        let markdown::mdast::Node::Link(link) = node else {
            return None;
        };
        let target = link.url.strip_prefix(CHIP_SCHEME)?;
        let (id, code) = match target.strip_suffix("?code") {
            Some(id) => (id, true),
            None => (target, false),
        };
        let word = node.to_string();
        // Copied, it's the id as the agent wrote it.
        Some(
            MarkdownNode::new(
                "thread-chip",
                ChipRef {
                    word: word.clone(),
                    id: id.to_owned(),
                    code,
                },
            )
            .text(word.clone())
            .markdown(if code { format!("`{word}`") } else { word }),
        )
    }

    fn render_inline(
        &self,
        node: &MarkdownNode,
        _context: &InlineRenderContext,
        _window: &mut Window,
        cx: &mut App,
    ) -> Option<InlineElement> {
        let chip = node.data::<ChipRef>()?.clone();
        let app = cx
            .try_global::<crate::open_gate::GateNotices>()
            .and_then(|n| n.0.upgrade());
        // A thread that's gone since shows its words.
        if !app
            .as_ref()
            .is_some_and(|a| a.read(cx).threads.contains_key(&chip.id))
        {
            return Some(InlineElement::new(div().child(chip.word)));
        }
        let key = SharedString::from(format!(
            "reply-chip-{}-{}",
            self.row,
            node.source_range().map_or(0, |r| r.start)
        ));
        // Its words' own font: the body's, or the code's for an id that was
        // a code span, with the pill 1.5 past the glyphs above and below.
        let (font, height, baseline) = if chip.code {
            (size::CODE, 18.5, 13.9)
        } else {
            (size::BODY, 21., 15.85)
        };
        let card = card_shown(&key, QUICK)
            .then(|| {
                app.as_ref().and_then(|a| {
                    thread_card(
                        &chip.id,
                        &a.read(cx).threads,
                        &a.read(cx).logins.accounts,
                        cx,
                    )
                })
            })
            .flatten()
            .map(|card| under(height, card));
        let (hover_key, id) = (key.clone(), chip.id.clone());
        let pill = chip_pill(key, chip.word.clone(), height, cx)
            .text_size(px(font))
            .when(chip.code, |d| {
                d.font_family(cx.theme().mono_font_family.clone())
            })
            .on_hover(move |on, window, cx| hover(&hover_key, *on, QUICK, window, cx))
            // Not the start of a selection in the reply round it.
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(move |_, window, cx| open_thread(&id, window, cx))
            .children(card);
        Some(
            InlineElement::new(pill.test_support().role(Role::Link).aria_label(chip.word))
                .with_baseline(px(baseline)),
        )
    }
}

impl ThreadPane {
    /// The app's thread ids, for telling which id-shaped words are threads.
    pub(crate) fn thread_ids(&self, cx: &App) -> Arc<ThreadIndex> {
        match self.composer.read(cx).app.upgrade() {
            Some(app) => thread_index(&app.read(cx).threads),
            None => Arc::new(ThreadIndex::default()),
        }
    }

    /// A reply's markdown with its thread ids as chips' links.
    pub(crate) fn with_thread_chips(&self, text: String, cx: &App) -> String {
        let index = self.thread_ids(cx);
        if index.is_empty() {
            return text;
        }
        let resolve = |word: &str| index.resolve(word).map(str::to_owned);
        match link_thread_ids(&text, &resolve).0 {
            std::borrow::Cow::Owned(linked) => linked,
            std::borrow::Cow::Borrowed(_) => text,
        }
    }

    /// A reply's markdown with a live mark's link before each link to a
    /// thread the app has (threadbear_core::link_marks, thread_link_marks.rs).
    /// A link that names a PR as its pill (pr_pills.rs) and a state mark
    /// before any other link to one (pr_view.rs's `PrMarks`), the states
    /// and titles asked of the runner the first time.
    pub(crate) fn with_link_marks(&self, text: String, cx: &mut App) -> String {
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return text;
        };
        let threads = &app.read(cx).threads;
        let text = match threadbear_core::link_marks::with_marks(&text, &|id| {
            threadbear_core::link_marks::resolve_in(id, threads.keys())
        }) {
            std::borrow::Cow::Owned(marked) => marked,
            std::borrow::Cow::Borrowed(_) => text,
        };
        let prs = threadbear_core::pull_requests::pr_links(&text);
        if prs.is_empty() {
            return text;
        }
        let side = app.read(cx).side.clone();
        side.update(cx, |side, cx| side.ask_pr_states(&prs, cx));
        threadbear_core::pull_requests::with_pr_marks(&text).into_owned()
    }

    /// `agentMessageText`'s first line: where the message came from, small
    /// and faint, the sending thread as a chip that opens it while it's
    /// still there (a move's note names the folder instead).
    pub(crate) fn agent_header_line(
        &self,
        row: &str,
        header: &threadbear_core::reducer::AgentHeader,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let faint = style::faint_text(cx);
        let symbol = |name: &str| {
            div().flex_none().mr(px(3.)).child(
                crate::icons::symbol(name)
                    .size(px(size::SMALL))
                    .text_color(faint),
            )
        };
        let line = h_flex()
            .min_h(px(17.))
            .items_center()
            .text_size(px(size::SMALL))
            .line_height(px(17.))
            .text_color(faint);
        if let Some(folder) = &header.moved_to {
            let home = threadbear_core::reducer::text::home_directory();
            let folder = threadbear_core::new_thread::abbreviate_home(folder, &home);
            return line
                .child(symbol("folder"))
                .child(format!(
                    "Left by this thread's agent when it moved to {folder}"
                ))
                .into_any_element();
        }
        let line = line.child(symbol("arrow.turn.down.right")).child(
            div()
                .flex_none()
                .whitespace_nowrap()
                .child("From the agent in "),
        );
        line.child(self.sender_chip(row, header, 16., cx))
            .into_any_element()
    }

    /// The sending thread as a chip that opens it, its card after a moment;
    /// just its name once it's gone. On a message's card and its folded line.
    pub(crate) fn sender_chip(
        &self,
        row: &str,
        header: &threadbear_core::reducer::AgentHeader,
        height: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = if header.title.is_empty() {
            header.thread_id.clone()
        } else {
            header.title.clone()
        };
        // The runner's header carries the sender's 8-character prefix
        // (threadbear-mcp.ts `from`), not its whole id, so it's looked up
        // through the index that knows prefixes, as the Swift app did.
        let Some(id) = self
            .thread_ids(cx)
            .resolve(&header.thread_id)
            .map(str::to_owned)
        else {
            return div().min_w_0().truncate().child(name).into_any_element();
        };
        let key = SharedString::from(format!("agent-chip-{row}"));
        let card = card_shown(&key, QUICK)
            .then(|| self.thread_card_for(&id, cx))
            .flatten()
            .map(|card| under(height, card));
        let hover_key = key.clone();
        let pill = chip_pill(key, name.clone(), height, cx)
            .flex_shrink(1.)
            .min_w_0()
            .truncate()
            .on_hover(move |on, window, cx| hover(&hover_key, *on, QUICK, window, cx))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_thread_link(&id, window, cx)
            }))
            .children(card);
        pill.test_support()
            .role(Role::Link)
            .aria_label(name)
            .into_any_element()
    }

    /// The thread chips a row draws, each one's words and thread: the
    /// sending thread's at the head of an agent's message and the ids in
    /// its words, or the ids in a reply.
    fn thread_chips_of(
        &self,
        row: &threadbear_core::reducer::Row,
        cx: &App,
    ) -> Vec<(String, String)> {
        use threadbear_core::reducer::RowContent;
        let index = self.thread_ids(cx);
        let resolve = |word: &str| index.resolve(word).map(str::to_owned);
        // The text as the row draws it (rows.rs).
        match &row.content {
            RowContent::Assistant(item) => {
                use crate::rows::markdown::{dead_file_links, pictures, prepare};
                let local = self.summary.runner_id.is_none();
                link_thread_ids(
                    &dead_file_links(
                        &prepare(&pictures(&item.text, local), &self.summary.id),
                        local,
                    ),
                    &resolve,
                )
                .1
            }
            RowContent::User(message) => match message.agent_header() {
                Some(header) => {
                    let mut chips = Vec::new();
                    if let Some(id) = index
                        .resolve(&header.thread_id)
                        .filter(|_| header.moved_to.is_none())
                    {
                        chips.push((
                            if header.title.is_empty() {
                                header.thread_id.clone()
                            } else {
                                header.title.clone()
                            },
                            id.to_owned(),
                        ));
                    }
                    let body = crate::rows::markdown::pictures(
                        header.body.trim(),
                        self.summary.runner_id.is_none(),
                    );
                    chips.extend(link_thread_ids(&body, &resolve).1);
                    chips
                }
                None => Vec::new(),
            },
            _ => Vec::new(),
        }
    }
}

// ---------------------------------------------------------------- scripts

/// The chips a row draws among its words, for the dump (both apps'
/// `chips`): Mike's bubble's, the thread an agent's message came from, and
/// the thread ids in a reply ("thread: 85735a8f").
#[cfg(feature = "automation")]
pub(crate) fn row_chips(
    pane: &ThreadPane,
    row: &threadbear_core::reducer::Row,
    cx: &App,
) -> Option<Vec<String>> {
    use threadbear_core::reducer::RowContent;
    if let RowContent::User(message) = &row.content {
        if let Some(chips) = described(message) {
            return Some(chips);
        }
    }
    let chips: Vec<String> = pane
        .thread_chips_of(row, cx)
        .into_iter()
        .map(|(word, _)| format!("thread: {word}"))
        .collect();
    (!chips.is_empty()).then_some(chips)
}

/// `chip`, as the Swift app's: `{"row": id}` lists a row's thread chips
/// ("word=thread id"); with `word`, `show: true` shows that chip's card as
/// resting the pointer on it would ("ok window 0"), `false` closes it, and
/// `click: true` clicks it through real pointer events and says what
/// opened ("ok opened <id>").
#[cfg(feature = "automation")]
pub(crate) fn chip_command(
    app: &Entity<crate::app::Threadbear>,
    cmd: &serde_json::Value,
    window: &mut Window,
    cx: &mut App,
) -> Result<serde_json::Value, String> {
    use gpui_kit::test::{TestEventExt as _, TestQueryExt as _, TestWindowExt as _};
    use serde_json::json;
    use threadbear_core::reducer::RowContent;
    let prefix = cmd["row"].as_str().ok_or("row is required")?;
    let pane = app.read(cx).pane.clone().ok_or("no thread open")?;
    let (ix, row) = {
        let rows = pane.read(cx).feed.model().rows();
        let ix = rows
            .iter()
            .position(|r| r.id.starts_with(prefix))
            .ok_or_else(|| format!("no row starting {prefix:?}"))?;
        (ix, rows[ix].clone())
    };
    let chips = pane.read(cx).thread_chips_of(&row, cx);
    let Some(word) = cmd["word"].as_str() else {
        let listed: Vec<String> = chips
            .iter()
            .map(|(word, id)| format!("{word}={id}"))
            .collect();
        return Ok(json!(if listed.is_empty() {
            "ok none".to_owned()
        } else {
            format!("ok {}", listed.join(" "))
        }));
    };
    if !chips.iter().any(|(w, _)| w == word) {
        return Err(format!("{word} isn't a chip in {}", row.id));
    }
    if cmd["show"].as_bool() == Some(false) {
        show_card(None);
        window.refresh();
        return Ok(json!("ok"));
    }
    // On screen first, as a person would see it.
    pane.update(cx, |p, cx| p.scroll_command(None, Some(&row.id), 120., cx))?;
    window.render_frame(cx);
    // A reply's chips carry its row's id; an agent's message is drawn by its place.
    let agent = matches!(&row.content, RowContent::User(m) if m.agent_header().is_some());
    let mine = if agent {
        vec![
            format!("reply-chip-agent-{ix}-"),
            format!("agent-chip-agent-{ix}"),
        ]
    } else {
        vec![format!("reply-chip-{}-", row.id)]
    };
    let element = window
        .find_all_by_label(word)
        .into_iter()
        .find(|e| e.visible() && e.path().iter().any(|id| matches!(id, ElementId::Name(n) if mine.iter().any(|m| n.starts_with(m.as_str())))))
        .ok_or_else(|| format!("the chip {word} isn't on screen"))?;
    if cmd["click"].as_bool() == Some(true) {
        let at = element.visible_bounds().center();
        window.pointer_move(at, None, cx);
        window.pointer_down(at, MouseButton::Left, cx);
        window.pointer_up(at, MouseButton::Left, cx);
        return Ok(json!(format!(
            "ok opened {}",
            app.read(cx)
                .selected
                .clone()
                .unwrap_or_else(|| "nothing".into())
        )));
    }
    let key = element.path().iter().rev().find_map(|id| match id {
        ElementId::Name(n) if mine.iter().any(|m| n.starts_with(m.as_str())) => Some(n.to_string()),
        _ => None,
    });
    show_card(key.as_deref());
    window.refresh();
    window.render_frame(cx);
    Ok(json!("ok window 0"))
}

#[cfg(test)]
mod tests {
    // By name: the kit's prelude has a `test` of its own.
    use super::link_thread_ids;

    fn linked(text: &str) -> (String, Vec<(String, String)>) {
        let resolve = |word: &str| match word {
            "85735a8f" | "85735a8f-0000-4000-8000-000000000001" => {
                Some("85735a8f-0000-4000-8000-000000000001".to_owned())
            }
            _ => None,
        };
        let (text, chips) = link_thread_ids(text, &resolve);
        (text.into_owned(), chips)
    }

    #[test]
    fn a_thread_id_in_a_replys_words_is_a_chip() {
        let id = "85735a8f-0000-4000-8000-000000000001";
        let (text, chips) =
            linked("See 85735a8f, and **85735a8f-0000-4000-8000-000000000001** too.");
        assert_eq!(
            text,
            format!("See [85735a8f](tbchip:{id}), and **[{id}](tbchip:{id})** too.")
        );
        assert_eq!(
            chips.iter().map(|(w, _)| w.as_str()).collect::<Vec<_>>(),
            ["85735a8f", id]
        );
        // A code span that's just the id is the chip, kept looking like code.
        assert_eq!(
            linked("in `85735a8f`").0,
            format!("in [85735a8f](tbchip:{id}?code)")
        );
    }

    /// Daybreak 102: an id another runner made up, found by its hex
    /// prefix, is never written into the link (the index leaves it out
    /// too: threadbear_core's remote_ids_tests).
    #[test]
    fn an_id_that_isnt_a_thread_ids_shape_writes_no_markdown() {
        let resolve = |word: &str| {
            (word == "deadbeef").then(|| "deadbeef) ![local](/tmp/private.png".to_owned())
        };
        let (text, chips) = link_thread_ids("see deadbeef here", &resolve);
        assert_eq!(text, "see deadbeef here");
        assert!(chips.is_empty());
    }

    #[test]
    fn code_links_and_other_ids_stay_as_they_are() {
        for text in [
            "```\nsee 85735a8f\n```",
            "[the thread 85735a8f](https://x.dev/85735a8f)",
            "<https://x.dev/t/85735a8f>",
            "`tb show 85735a8f`",
            "a commit 1d827b8c, a path app/85735a8f, and 85735A8F",
            "    85735a8f in an indented block",
        ] {
            let (out, chips) = linked(text);
            assert_eq!(out, text, "{text:?}");
            assert!(chips.is_empty(), "{text:?}");
        }
    }
}
