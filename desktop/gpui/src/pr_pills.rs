//! A pull request named in a reply (`[#72](https://github.com/…/pull/72)`)
//! as a pill inside the text: a solid tab in its state's colour with GitHub's
//! pull request mark, then its number and the first few words of its title.
//! The tab is what tells it from a task's pill (task_pills.rs), which can have
//! the same number. Mike picked both from mockups on 22 Dec 2026. A click
//! opens the PR as its link would, and it drags into the message box.
//!
//! A link whose words are part of a sentence stays a link, with the mark
//! before it (pr_view.rs's `PrMarks`); threadbear_core::pull_requests'
//! `PrName` says which is which.
use crate::style::{self, px};
use crate::thread::ThreadPane;
use gpui_kit::base::text::{
    InlineElement, InlineRenderContext, MarkdownNode, MarkdownParseContext, MarkdownPlugin,
};
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::pull_requests::{self as rules, PrName, PrRef, PrState, PILL_SCHEME};

/// What a pill shows of its PR, and what a drop of it puts in the message.
#[derive(Clone)]
pub(crate) struct PrPill {
    /// The link's own address, which a click follows.
    url: String,
    name: PrName,
    /// The PR's whole title, once GitHub has said.
    title: Option<String>,
    state: Option<PrState>,
}

impl PrPill {
    fn new(url: &str, name: PrName, pr: &PrRef, cx: &App) -> Self {
        let canonical = pr.url();
        let (title, state) = side(cx).map_or((None, None), |side| {
            let side = side.read(cx);
            (side.pr_title(&canonical), side.pr_state(&canonical))
        });
        Self {
            url: url.to_owned(),
            name,
            title,
            state,
        }
    }

    /// A PR as its chip in a message: only the words its link has, so it's
    /// as wide when its title comes as before.
    pub(crate) fn chip(title: &str, url: &str, cx: &App) -> Option<Self> {
        let pr = PrRef::parse(url)?;
        Some(Self::new(url, PrName::for_chip(title, &pr), &pr, cx))
    }

    /// A PR as a link in a reply names it, for dragging that link.
    pub(crate) fn link(url: &str, cx: &App) -> Option<Self> {
        let pr = PrRef::parse(url)?;
        let name = PrName {
            label: pr.tab_title(),
            words: None,
        };
        Some(Self::new(url, name, &pr, cx))
    }

    /// The words after the number: the link's own, else the title's first few.
    fn words(&self) -> Option<String> {
        self.name
            .words
            .clone()
            .or_else(|| {
                self.title
                    .as_deref()
                    .map(threadbear_core::task_mentions::short_title)
            })
            .filter(|w| !w.is_empty())
    }

    /// Its name to a screen reader, and to the specs.
    fn label(&self) -> String {
        let mut label = format!("Pull request {}", self.name.label);
        if let Some(words) = self.name.words.as_ref().or(self.title.as_ref()) {
            label.push_str(&format!(" {words}"));
        }
        if let Some(state) = self.state {
            label.push_str(&format!(" · {}", state.words()));
        }
        label
    }

    /// The link a drop puts in the message.
    pub(crate) fn reference(&self) -> String {
        let title = self.title.as_deref().or(self.name.words.as_deref());
        // A bracket in the address would end the link early: the PR's own then.
        let url = if self.url.contains(['(', ')', ' ']) {
            crate::pr_view::pr_url(&self.url).unwrap_or_default()
        } else {
            self.url.clone()
        };
        rules::pr_reference(&url, &self.name.label, title)
    }

    /// The text its face draws, for measuring it (`width`).
    fn runs(&self) -> [Option<String>; 2] {
        [Some(self.name.label.clone()), self.words()]
    }

    /// How wide `chip`'s face is, with `text` measuring a run of its words.
    pub(crate) fn width(
        title: &str,
        url: &str,
        text: impl Fn(&str, f32) -> Pixels,
    ) -> Option<Pixels> {
        let pr = PrRef::parse(url)?;
        let name = PrName::for_chip(title, &pr);
        let pill = Self {
            url: String::new(),
            name,
            title: None,
            state: None,
        };
        let words = pill
            .runs()
            .into_iter()
            .flatten()
            .map(|run| px(GAP) + text(&run, style::size::LABEL).ceil())
            .fold(Pixels::ZERO, |a, b| a + b);
        Some(px(TAB + END) + words)
    }

    pub(crate) fn face(&self, selected: bool, cx: &App) -> Div {
        let [label, words] = self.runs();
        h_flex()
            .relative()
            .flex_none()
            .h(px(HEIGHT))
            .pr(px(END))
            .gap(px(GAP))
            .rounded(px(CORNER))
            .bg(style::chip_fill(cx))
            .text_size(px(style::size::LABEL))
            // The same in a bold sentence as anywhere else.
            .font_weight(FontWeight::NORMAL)
            .line_height(px(16.))
            .text_color(style::label_text(cx))
            .whitespace_nowrap()
            .child(
                h_flex()
                    .flex_none()
                    .h_full()
                    .w(px(TAB))
                    .justify_center()
                    .rounded_l(px(CORNER))
                    .bg(style::pr_tab(self.state, cx))
                    .child(
                        crate::icons::symbol("arrow.triangle.pull")
                            .size(px(12.))
                            .text_color(white()),
                    ),
            )
            .children(label.map(|l| div().child(l)))
            .children(words.map(|w| div().text_color(style::secondary_text(cx)).child(w)))
            // Over the tab too, and taking no room, so picking it moves nothing.
            .when(selected, |d| {
                d.child(
                    div()
                        .absolute()
                        .inset_0()
                        .rounded(px(CORNER))
                        .border_1()
                        .border_color(style::accent(cx)),
                )
            })
    }

    /// The face as something to press and drag; what a press does is the
    /// caller's.
    pub(crate) fn pressable(&self, key: SharedString, cx: &App) -> Stateful<Div> {
        let hover = style::hover_fill(cx);
        self.face(false, cx)
            .id(ElementId::Name(key))
            .hover(move |s| s.bg(hover))
            .cursor_pointer()
            // Not the start of a selection in the text around it.
            .on_mouse_down(MouseButton::Left, |_, _, cx| {
                crate::reply_links::hide_peek(cx);
                cx.stop_propagation();
            })
            .on_drag(self.clone(), |drag, _, _, cx| cx.new(|_| drag.clone()))
    }
}

impl Render for PrPill {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.face(false, cx)
    }
}

/// As a task's pill (task_pills.rs), on the reply's baseline.
const HEIGHT: f32 = 20.;
const BASELINE: f32 = 14.9;
const CORNER: f32 = 5.;
const TAB: f32 = 20.;
const GAP: f32 = 5.;
const END: f32 = 6.;

fn side(cx: &App) -> Option<Entity<crate::highlights::SidePane>> {
    let app = cx
        .try_global::<crate::open_gate::GateNotices>()?
        .0
        .upgrade()?;
    Some(app.read(cx).side.clone())
}

/// Asks the runner for the state and title of the PR `url` links to, the
/// first time it's drawn.
pub(crate) fn ask(url: &str, cx: &mut App) {
    let (Some(side), Some(url)) = (side(cx), crate::pr_view::pr_url(url)) else {
        return;
    };
    side.update(cx, |side, cx| side.ask_pr_states(&[url], cx));
}

/// The markdown plugin that draws `[#72](<tbprpill:url>)` as the PR's pill.
pub(crate) struct Pills {
    pub(crate) row: String,
    pub(crate) pane: WeakEntity<ThreadPane>,
}

#[derive(Clone)]
struct PillRef {
    url: String,
    pr: PrRef,
    name: PrName,
}

impl MarkdownPlugin for Pills {
    fn name(&self) -> &str {
        "pr-pill"
    }

    fn parse(
        &self,
        node: &markdown::mdast::Node,
        _cx: &MarkdownParseContext<'_>,
    ) -> Option<MarkdownNode> {
        let markdown::mdast::Node::Link(link) = node else {
            return None;
        };
        let url = link.url.strip_prefix(PILL_SCHEME)?.to_owned();
        let pr = PrRef::parse(&url)?;
        let words = node.to_string();
        let name = PrName::of(&words, &pr)?;
        // Copied, it's the link the agent wrote.
        let markdown = if words == url {
            url.clone()
        } else {
            format!("[{words}]({url})")
        };
        Some(
            MarkdownNode::new("pr-pill", PillRef { url, pr, name })
                .text(words)
                .markdown(markdown),
        )
    }

    fn render_inline(
        &self,
        node: &MarkdownNode,
        _context: &InlineRenderContext,
        _window: &mut Window,
        cx: &mut App,
    ) -> Option<InlineElement> {
        let at = node.data::<PillRef>()?.clone();
        let pill = PrPill::new(&at.url, at.name, &at.pr, cx);
        // Where it is in the text too: a reply can name a PR twice.
        let key = format!(
            "pr-pill-{}-{}",
            self.row,
            node.source_range().map_or(0, |r| r.start)
        );
        let (probed, pressed) = (at.url.clone(), at.url);
        let (row, pane) = (self.row.clone(), self.pane.clone());
        let el = pill
            .pressable(key.into(), cx)
            .mx(px(2.))
            // It answers for its link when a reply is asked what's under the
            // pointer (reply_links.rs), so it has a link's menu and card.
            .on_mouse_up(crate::reply_links::PROBE_BUTTON, move |_, _, _| {
                crate::reply_links::noted_by_probe(&probed);
            })
            .on_click(move |event, window, cx| {
                let command = event.modifiers().secondary(cx);
                let (url, row, pane) = (pressed.clone(), row.clone(), pane.clone());
                window.defer(cx, move |window, cx| {
                    let _ = pane.update(cx, |pane, cx| {
                        pane.follow_link(&url, &row, command, window, cx)
                    });
                });
            });
        let el = crate::a11y::A11yRole::a11y_role(el.test_support(), Role::Link)
            .aria_label(pill.label());
        Some(InlineElement::new(el).with_baseline(px(BASELINE)))
    }
}
