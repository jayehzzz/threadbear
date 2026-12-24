// How a PR's words are drawn: the description's, a comment's and the reply
// box's preview. They're split into blocks so `<details>` folds shut, `<sub>`
// small print draws small and faint, and a GitHub alert has its coloured bar,
// as github.com draws them.

use super::parts::Place;
use super::MERGED;
use crate::highlights::{icon, tipped, SidePane};
use crate::style::{self, px};
use gpui_kit::base::TextViewStyle;
use gpui_kit::component::{h_flex, v_flex, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::sync::Arc;
use threadbear_core::pr_activity::{self as act, AlertKind, BodyBlock};

/// The description's key among the views and blocks kept for a PR.
pub(super) const DESCRIPTION: &str = "description";
/// How deep `<details>` inside `<details>` still fold; deeper ones are drawn
/// as their markdown.
const DEEPEST: usize = 3;

/// The styles PR words draw in: a reply's, with a bar on quotes, and small
/// print's, faint.
#[derive(Clone)]
pub(super) struct TextStyles {
    text: TextViewStyle,
    small: TextViewStyle,
}

fn build_text_styles(cx: &App) -> TextStyles {
    // A reply's quotes have no bar (rows/markdown.rs); a PR's do, as on
    // GitHub, where a quoted line is how one comment answers another.
    let quote = StyleRefinement::default()
        .border_l(px(3.))
        .border_color(style::card_border(cx))
        .pl(px(12.))
        .text_color(style::secondary_label(cx));
    let text = crate::rows::reading_style(cx).with_blockquote_style(quote);
    let faint = style::faint_text(cx);
    let small = text
        .clone()
        .with_foreground(faint)
        .with_muted_foreground(faint);
    TextStyles { text, small }
}

impl SidePane {
    fn pr_text_styles(&mut self, cx: &App) -> TextStyles {
        let key = style::reading_style_key(cx);
        match &self.prs.text_styles {
            Some((k, styles)) if *k == key => styles.clone(),
            _ => {
                let built = build_text_styles(cx);
                self.prs.text_styles = Some((key, built.clone()));
                built
            }
        }
    }

    fn is_flipped(&self, url: &str, key: &str) -> bool {
        self.prs
            .ui
            .get(url)
            .is_some_and(|u| u.flipped.contains(key))
    }

    pub(super) fn flip_pr_open(&mut self, url: &str, key: &str) {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if !ui.flipped.remove(key) {
            ui.flipped.insert(key.to_owned());
        }
    }

    /// `text` split into blocks, kept under `key` until it changes.
    fn body_blocks(&mut self, url: &str, key: &str, text: &str) -> Arc<Vec<BodyBlock>> {
        let ui = self.prs.ui.entry(url.to_owned()).or_default();
        if let Some((was, blocks)) = ui.blocks.get(key) {
            if was == text {
                return blocks.clone();
            }
        }
        let blocks = Arc::new(act::split_body_blocks(text));
        ui.blocks
            .insert(key.to_owned(), (text.to_owned(), blocks.clone()));
        blocks
    }

    /// PR words as blocks: markdown, `<details>` folded shut, small print
    /// and alerts. `key` names what they are (the description, an entry,
    /// a details block inside one) for the views kept for them.
    pub(super) fn pr_body(
        &mut self,
        place: Place<'_>,
        key: &str,
        text: &str,
        depth: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let blocks = self.body_blocks(place.url, key, text);
        let styles = self.pr_text_styles(cx);
        let mut col = v_flex()
            .gap(px(8.))
            .text_size(px(style::size::LABEL))
            .line_height(px(20.));
        for (n, block) in blocks.iter().enumerate() {
            let k = format!("{key}#{n}");
            let el = match block {
                BodyBlock::Markdown(m) => {
                    let doc = self.pr_markdown(place.url, &k, m, cx);
                    self.pr_text(&doc, place.cwd, styles.text.clone(), cx)
                        .into_any_element()
                }
                BodyBlock::SmallPrint(m) => {
                    let doc = self.pr_markdown(place.url, &k, m, cx);
                    div()
                        .text_size(px(style::size::SMALL))
                        .line_height(px(16.))
                        .child(self.pr_text(&doc, place.cwd, styles.small.clone(), cx))
                        .into_any_element()
                }
                BodyBlock::Alert { kind, body } => {
                    let colour = alert_colour(*kind, cx);
                    let words = (!body.trim().is_empty()).then(|| {
                        let doc = self.pr_markdown(place.url, &k, body, cx);
                        self.pr_text(&doc, place.cwd, styles.text.clone(), cx)
                    });
                    h_flex()
                        .items_stretch()
                        .gap(px(10.))
                        .child(div().flex_none().w(px(3.)).rounded(px(1.5)).bg(colour))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap(px(2.))
                                .child(div().font_semibold().text_color(colour).child(kind.title()))
                                .children(words),
                        )
                        .into_any_element()
                }
                BodyBlock::Details { summary, body } => {
                    self.pr_details(place, &k, summary, body, depth, cx)
                }
            };
            col = col.child(el);
        }
        col.into_any_element()
    }

    /// A `<details>` block: its summary with a chevron, shut until clicked.
    fn pr_details(
        &mut self,
        place: Place<'_>,
        key: &str,
        summary: &str,
        body: &str,
        depth: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = place.p;
        let open = self.is_flipped(place.url, key);
        let (url, k) = (place.url.to_owned(), key.to_owned());
        let head = tipped(
            h_flex()
                .id(SharedString::from(format!("pr-fold-{}-{key}", place.url)))
                .gap(px(6.))
                .py(px(1.))
                .items_center()
                .cursor_pointer()
                .text_color(p.secondary)
                .hover(move |s| s.text_color(p.fg))
                .child(icon(
                    if open {
                        "chevron.down"
                    } else {
                        "chevron.right"
                    },
                    10.,
                    p.faint,
                ))
                .child(div().min_w_0().child(summary.to_owned())),
            format!("{} {summary}", if open { "Fold" } else { "Show" }),
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.flip_pr_open(&url, &k);
            cx.notify();
        }));
        let mut col = v_flex().child(head);
        if open && !body.trim().is_empty() {
            let inner = if depth < DEEPEST {
                self.pr_body(place, key, body, depth + 1, cx)
            } else {
                let styles = self.pr_text_styles(cx);
                let doc = self.pr_markdown(place.url, &format!("{key}#all"), body, cx);
                self.pr_text(&doc, place.cwd, styles.text, cx)
                    .into_any_element()
            };
            col = col.child(div().pl(px(16.)).pt(px(6.)).child(inner));
        }
        col.into_any_element()
    }
}

/// An alert's colour, as github.com's: blue, green, purple, yellow, red.
fn alert_colour(kind: AlertKind, cx: &App) -> Hsla {
    match kind {
        AlertKind::Note => style::link_text(cx),
        AlertKind::Tip => style::tick_green(cx),
        AlertKind::Important => rgb(MERGED).into(),
        AlertKind::Warning => style::status_warning(cx),
        AlertKind::Caution => style::failed_text(cx),
    }
}
