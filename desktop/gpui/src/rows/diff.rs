// Diffs: RowRenderer's diffText, diffWithNote and fileNameLine. A diff row is
// one flex row per line: GPUI has no tab stops, so the number, sign and text
// sit in columns. Syntax highlighting runs off the main thread via
// `code_colours`, paired with inline word-diff highlights and a left gutter
// accent bar on changed lines.
use super::diff_highlight::{self, HighlightLine};
use super::metrics::*;
use super::parts::stats_text;
use crate::style::{self, size};
use crate::thread::ThreadPane;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use threadbear_core::reducer::{
    DiffBuilder, DiffDisplayLine, DiffLineKind, DiffPreview, EditDiff, PathDisplay, Row,
};

/// Generous monospaced digit width at `size::CODE` so multi-digit line numbers
/// never wrap across fonts or zoom levels.
const LINE_NUM_DIGIT_WIDTH: f32 = 8.4;
/// Width of the left gutter accent stripe on added/removed lines.
const GUTTER_BAR_WIDTH: f32 = 2.5;

/// `previewLines`: how many lines a diff opened short shows (a break between
/// two diffs counts as a line, as `diffText` draws it).
pub(crate) fn preview_lines(diffs: &[EditDiff]) -> usize {
    let between = if names_files(diffs) {
        diffs.len()
    } else {
        diffs.len().saturating_sub(1)
    };
    let total: usize = diffs
        .iter()
        .map(|d| DiffBuilder::display_lines(d, usize::MAX).len())
        .sum::<usize>()
        + between;
    DiffPreview::shown(total)
}

/// `namesFiles`: more than one file (a Codex patch), so each gets its name
/// over it; several edits to one file don't.
pub(crate) fn names_files(diffs: &[EditDiff]) -> bool {
    let mut paths: Vec<&String> = diffs.iter().map(|d| &d.path).collect();
    paths.sort();
    paths.dedup();
    paths.len() > 1
}

/// One row of a diff, in order: what `diffText` writes as a line.
enum DiffRow {
    FileName {
        name: String,
        folder: String,
        added: i64,
        removed: i64,
        first: bool,
    },
    Break,
    Line {
        kind: DiffLineKind,
        number: Option<i64>,
        sign: &'static str,
        text: String,
        lang: Option<&'static str>,
        background: Option<Hsla>,
        gutter: Option<Hsla>,
    },
}

/// The rows `diffText` lays out, and how many lines it left out.
fn diff_rows(
    diffs: &[EditDiff],
    max_lines: usize,
    root: Option<&str>,
    cx: &App,
) -> (Vec<DiffRow>, usize) {
    let (added_bg, removed_bg) = (style::diff_added_bg(cx), style::diff_removed_bg(cx));
    let (added_gutter, removed_gutter) =
        (style::diff_added_gutter(cx), style::diff_removed_gutter(cx));
    let named = names_files(diffs);
    let mut lines: Vec<(DiffDisplayLine, Option<&'static str>)> = vec![];
    let mut placed = vec![];
    let mut hidden = 0usize;
    for (index, diff) in diffs.iter().enumerate() {
        let room = max_lines.saturating_sub(lines.len());
        if room == 0 {
            hidden += DiffBuilder::display_lines(diff, usize::MAX).len();
            continue;
        }
        let lang = diff_highlight::diff_language(&diff.path);
        if named {
            let (name, folder) = (
                diff.path
                    .rsplit('/')
                    .next()
                    .unwrap_or(&diff.path)
                    .to_owned(),
                PathDisplay::folder_relative(&diff.path, root),
            );
            let (a, r) = DiffBuilder::stats(diff);
            placed.push((
                lines.len(),
                DiffRow::FileName {
                    name,
                    folder,
                    added: a,
                    removed: r,
                    first: index == 0,
                },
            ));
        } else if index > 0 {
            placed.push((lines.len(), DiffRow::Break));
        }
        for line in DiffBuilder::display_lines(diff, room) {
            if line.kind == DiffLineKind::Elided {
                hidden += line
                    .text
                    .split(' ')
                    .next()
                    .and_then(|n| n.parse::<usize>().ok())
                    .unwrap_or(0);
            } else {
                lines.push((line, lang));
            }
        }
    }
    // A new file is all additions: shown as plain content with green signs
    // rather than a solid green slab, the loudest thing on screen.
    let new_file = lines
        .iter()
        .all(|(l, _)| l.kind != DiffLineKind::Removed && l.kind != DiffLineKind::Context);
    let mut rows = vec![];
    let mut placed = placed.into_iter().peekable();
    for (i, (line, lang)) in lines.iter().enumerate() {
        while let Some((_, row)) = placed.next_if(|(at, _)| *at == i) {
            rows.push(row);
        }
        rows.push(match line.kind {
            // A quiet break between hunks rather than the @@ header.
            DiffLineKind::HunkHeader | DiffLineKind::Elided => DiffRow::Break,
            DiffLineKind::Added => DiffRow::Line {
                kind: DiffLineKind::Added,
                number: line.new_number,
                sign: "+",
                text: tabs_to_spaces(&line.text),
                lang: *lang,
                background: (!new_file).then_some(added_bg),
                gutter: (!new_file).then_some(added_gutter),
            },
            // One column of new-file numbers that only counts up: a removed
            // line's old number made it run 20, 20, ... 27, 25.
            DiffLineKind::Removed => DiffRow::Line {
                kind: DiffLineKind::Removed,
                number: None,
                sign: "−",
                text: tabs_to_spaces(&line.text),
                lang: *lang,
                background: Some(removed_bg),
                gutter: Some(removed_gutter),
            },
            DiffLineKind::Context => DiffRow::Line {
                kind: DiffLineKind::Context,
                number: line.new_number,
                sign: "",
                text: tabs_to_spaces(&line.text),
                lang: *lang,
                background: None,
                gutter: None,
            },
        });
    }
    for (_, row) in placed {
        rows.push(row);
    }
    (rows, hidden)
}

/// Computes merged syntax + inline word-diff highlights per row index,
/// isolating each hunk (between breaks and file headers) so a cut-off comment
/// or string in one hunk can't bleed into the next.
fn compute_row_highlights(
    rows: &[DiffRow],
    cx: &App,
) -> Vec<Vec<(std::ops::Range<usize>, HighlightStyle)>> {
    let added_word_bg = style::diff_added_word_bg(cx);
    let removed_word_bg = style::diff_removed_word_bg(cx);
    let mut out = vec![Vec::new(); rows.len()];
    let mut i = 0usize;
    while i < rows.len() {
        let DiffRow::Line { lang, .. } = rows[i] else {
            i += 1;
            continue;
        };
        let start = i;
        while i < rows.len() && matches!(rows[i], DiffRow::Line { lang: l, .. } if l == lang) {
            i += 1;
        }
        let hunk_lines: Vec<HighlightLine<'_>> = rows[start..i]
            .iter()
            .filter_map(|r| match r {
                DiffRow::Line { kind, text, .. } => Some(HighlightLine {
                    kind: *kind,
                    text: text.as_str(),
                }),
                _ => None,
            })
            .collect();
        let hunk_styles =
            diff_highlight::highlight_hunk(lang, &hunk_lines, added_word_bg, removed_word_bg, cx);
        for (offset, styles) in hunk_styles.into_iter().enumerate() {
            out[start + offset] = styles;
        }
    }
    out
}

fn tabs_to_spaces(text: &str) -> String {
    text.replace('\t', "    ")
}

/// What sits under a diff that was cut short.
pub(crate) enum DiffNote {
    /// `diffWithNote`'s "Show 30 more lines", opening the rest.
    ShowMore(Box<dyn Fn(&ClickEvent, &mut Window, &mut App) + 'static>),
    /// All of it is already open, up to the cap: a quiet "N more lines not shown".
    Quiet,
    /// Nothing: an approval card's preview shows its own start and no note.
    None,
}

/// `diffText` and what `diffWithNote` adds under it.
pub(crate) fn diff_with_note(
    key: impl Into<SharedString>,
    diffs: &[EditDiff],
    max_lines: usize,
    inset: f32,
    root: Option<&str>,
    note: DiffNote,
    cx: &App,
) -> Div {
    let key: SharedString = key.into();
    let (faint, quiet, label) = (
        style::faint_text(cx),
        style::quiet_text(cx),
        style::label_text(cx),
    );
    let (rows, hidden) = diff_rows(diffs, max_lines, root, cx);
    let row_highlights = compute_row_highlights(&rows, cx);
    #[cfg(feature = "automation")]
    record_diff_highlights(&key, &row_highlights);
    let digits = rows
        .iter()
        .filter_map(|r| match r {
            DiffRow::Line {
                number: Some(n), ..
            } => Some(*n),
            _ => None,
        })
        .max()
        .map(|n| n.to_string().len())
        .unwrap_or(0)
        .max(2);
    let number_width = digits as f32 * LINE_NUM_DIGIT_WIDTH + 2.;
    let pad_left = if inset > GUTTER_BAR_WIDTH {
        inset - GUTTER_BAR_WIDTH
    } else {
        3.
    };
    let effective_inset = GUTTER_BAR_WIDTH + pad_left;
    let added_text = style::added_text(cx);
    let removed_text = style::removed_text(cx);
    let added_sign = added_text.opacity(0.9);
    let removed_sign = removed_text.opacity(0.9);
    let mono = cx.theme().mono_font_family.clone();
    let mut col = v_flex()
        .font_family(mono)
        .text_size(px(size::CODE))
        .line_height(px(size::CODE_LINE));
    for ((i, row), highlights) in rows.into_iter().enumerate().zip(row_highlights) {
        col = col.child(match row {
            DiffRow::FileName {
                name,
                folder,
                added,
                removed,
                first,
            } => h_flex()
                .when(!first, |d| d.mt(px(8.)))
                .px(px(effective_inset))
                .text_size(px(size::DETAIL))
                .line_height(px(size::CODE_LINE))
                .gap(px(2.))
                .child(div().text_color(quiet).child(name))
                .when(!folder.is_empty(), |d| {
                    d.child(div().ml(px(8.)).text_color(faint).child(folder))
                })
                .child(
                    div()
                        .ml(px(8.))
                        .child(stats_text(added, removed, added_text, removed_text)),
                )
                .into_any_element(),
            DiffRow::Break => h_flex()
                .pl(px(effective_inset + number_width + 10.))
                .text_color(faint)
                .child("⋯")
                .into_any_element(),
            DiffRow::Line {
                kind,
                number,
                sign,
                text,
                background,
                gutter,
                ..
            } => {
                let sign_color = match kind {
                    DiffLineKind::Added => added_sign,
                    DiffLineKind::Removed => removed_sign,
                    _ => faint,
                };
                h_flex()
                    .id((key.clone(), i))
                    .w_full()
                    .items_start()
                    .border_l(px(GUTTER_BAR_WIDTH))
                    .border_color(gutter.unwrap_or_else(transparent_black))
                    .pl(px(pad_left))
                    .when_some(background, |d, bg| d.bg(bg))
                    .child(
                        div()
                            .flex_none()
                            .w(px(number_width))
                            .whitespace_nowrap()
                            .text_right()
                            .text_color(faint)
                            .child(number.map(|n| n.to_string()).unwrap_or_default()),
                    )
                    .child(div().flex_none().w(px(10.)))
                    .child(
                        div()
                            .flex_none()
                            .w(px(14.))
                            .text_color(sign_color)
                            .child(sign),
                    )
                    // Wrapped lines stop as far from the box's right edge as
                    // the numbers start from its left.
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .pr(px(inset))
                            .text_color(label)
                            .child(
                                gpui_kit::base::SelectableText::new(("t", i), text)
                                    .highlights(highlights),
                            ),
                    )
                    .into_any_element()
            }
        });
    }
    if hidden > 0 && !matches!(note, DiffNote::None) {
        let lines = if hidden == 1 {
            "1 more line".to_owned()
        } else {
            format!("{hidden} more lines")
        };
        col = col.child(match note {
            DiffNote::ShowMore(on_click) => div()
                .id((key, 1_000_000usize))
                .pl(px(effective_inset))
                .h(px(26.))
                .flex()
                .items_center()
                .text_size(px(size::DETAIL))
                .text_color(quiet)
                .cursor_pointer()
                .hover(|s| s.underline())
                .tip("Show the whole diff")
                .aria_label(SharedString::from(format!("Show {lines}")))
                .role(Role::Button)
                .on_click(move |e, window, cx| on_click(e, window, cx))
                .child(format!("Show {lines}"))
                .test_support()
                .into_any_element(),
            _ => div()
                .pl(px(effective_inset))
                .h(px(24.))
                .flex()
                .items_center()
                .text_size(px(size::SMALL))
                .text_color(faint)
                .child(format!("{lines} not shown"))
                .into_any_element(),
        });
    }
    col
}

#[cfg(feature = "automation")]
#[derive(Clone, Copy, Default)]
pub(crate) struct DiffHighlightStats {
    pub(crate) syntax_lines: usize,
    pub(crate) word_diff_lines: usize,
}

#[cfg(feature = "automation")]
thread_local! {
    static DIFF_HIGHLIGHT_STATS: std::cell::RefCell<std::collections::HashMap<String, DiffHighlightStats>> =
        std::cell::RefCell::new(std::collections::HashMap::new());
}

#[cfg(feature = "automation")]
fn record_diff_highlights(key: &str, rows: &[Vec<(std::ops::Range<usize>, HighlightStyle)>]) {
    let mut stats = DiffHighlightStats::default();
    for line in rows {
        if line.iter().any(|(_, s)| s.color.is_some()) {
            stats.syntax_lines += 1;
        }
        if line.iter().any(|(_, s)| s.background_color.is_some()) {
            stats.word_diff_lines += 1;
        }
    }
    DIFF_HIGHLIGHT_STATS.with(|map| {
        map.borrow_mut().insert(key.to_owned(), stats);
    });
}

#[cfg(feature = "automation")]
pub(crate) fn diff_highlight_stats(key: &str) -> DiffHighlightStats {
    DIFF_HIGHLIGHT_STATS.with(|map| map.borrow().get(key).copied().unwrap_or_default())
}

impl ThreadPane {
    /// The open diff under a tool row, in its box.
    pub(crate) fn diff_box(
        &mut self,
        ix: usize,
        row: &Row,
        diffs: &[EditDiff],
        root: Option<&str>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let all_key = DiffPreview::all_key(&row.id);
        let show_all = self.open_rows.contains(&all_key);
        let max_lines = if show_all {
            MAX_DIFF_LINES
        } else {
            preview_lines(diffs)
        };
        let note = if show_all {
            DiffNote::Quiet
        } else {
            let (row_id, key) = (row.id.clone(), all_key);
            DiffNote::ShowMore(Box::new(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.show_all_lines(&key, &row_id, cx)
            })))
        };
        let body = diff_with_note(
            SharedString::from(format!("diff-{ix}")),
            diffs,
            max_lines,
            10.,
            root,
            note,
            cx,
        );
        div()
            .ml(px(TITLE_INDENT))
            .mt(px(2.))
            .mb(px(8.))
            .py(px(DIFF_PAD_V))
            .rounded(px(10.))
            .bg(style::card_background(cx))
            .border_1()
            .border_color(style::card_border(cx))
            .child(body)
            .into_any_element()
    }
}
