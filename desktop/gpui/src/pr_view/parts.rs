// The small pieces the PR panel's Activity and its reply box are both built
// from: a row on the rail, an author's picture, the pictures on a comment and
// the plain buttons. They know nothing of the files that draw with them.

use super::reply_state::Picture;
use crate::highlights::{icon, tipped, Palette};
use crate::style::{self, px};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use threadbear_core::pull_requests::PrActivity;

/// The rail's width, and a person's picture's size on it.
pub(super) const RAIL: f32 = 22.;

/// What every part of Activity draws against: the folder links open from,
/// the PR, the pane's colours and the time now.
#[derive(Clone, Copy)]
pub(super) struct Place<'a> {
    pub cwd: &'a str,
    pub url: &'a str,
    pub p: Palette,
    pub now: i64,
}

/// A row on the rail: its picture as the node on a hairline running from
/// the row above to the one below, and what it says beside it.
pub(super) fn rail_row(
    node: AnyElement,
    above: f32,
    (first, last): (bool, bool),
    content: impl IntoElement,
    below: f32,
    cx: &App,
) -> AnyElement {
    let hairline = style::hairline(cx);
    let rail = v_flex()
        .flex_none()
        .w(px(RAIL))
        .items_center()
        .child(
            div()
                .flex_none()
                .w(px(1.))
                .h(px(above))
                .when(!first, |d| d.bg(hairline)),
        )
        .child(
            div()
                .flex_none()
                .size(px(RAIL))
                .flex()
                .items_center()
                .justify_center()
                .child(node),
        )
        .when(!last, |s| s.child(div().flex_1().w(px(1.)).bg(hairline)));
    h_flex()
        .items_stretch()
        .gap(px(10.))
        .w_full()
        .child(rail)
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .when(!last, |s| s.pb(px(below)))
                .child(content),
        )
        .into_any_element()
}

/// An author's picture: GitHub's, where it may be fetched
/// (`pr_pictures::picture_url`), round for a person and a rounded square
/// for a bot, as GitHub draws them. Their first letter on a colour of their
/// own while it loads, if it can't be, and from an older runner that sends
/// none.
pub(super) fn avatar(a: &PrActivity, size: f32, round: bool) -> AnyElement {
    let letter: SharedString = a
        .author
        .chars()
        .next()
        .map(|c| c.to_uppercase().collect::<String>())
        .unwrap_or_default()
        .into();
    let fill = initial_colour(&a.author);
    let radius = if round { size / 2. } else { size * 0.25 };
    let tile = move || {
        div()
            .size(px(size))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(radius))
            .bg(fill)
            .text_size(px(size * 0.55))
            .line_height(px(size))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(style::text_on_fill(fill))
            .child(letter.clone())
            .into_any_element()
    };
    match a
        .avatar
        .as_deref()
        .and_then(threadbear_core::pr_pictures::picture_url)
    {
        Some(url) => img(crate::fit_picture::web_source(url))
            .size(px(size))
            .flex_none()
            .rounded(px(radius))
            .with_loading(tile.clone())
            .with_fallback(tile)
            .into_any_element(),
        None => tile(),
    }
}

/// A colour of the author's own for their letter, the same each time.
fn initial_colour(login: &str) -> Hsla {
    let hash = login.bytes().fold(2_166_136_261_u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(16_777_619)
    });
    hsla((hash % 360) as f32 / 360., 0.42, 0.44, 1.)
}

/// A picture going with the comment, or a spinner while it comes in.
pub(super) fn thumbnail(picture: &Picture, p: Palette) -> AnyElement {
    let tile = div()
        .id(SharedString::from(format!("pr-picture-{}", picture.id)))
        .h(px(46.))
        .min_w(px(46.))
        .max_w(px(110.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(6.))
        .border_1()
        .border_color(p.card_border)
        .overflow_hidden();
    let tile = match &picture.path {
        Some(path) => tile.child(
            img(crate::fit_picture::file_source(
                std::path::PathBuf::from(path),
                String::new(),
            ))
            .h(px(46.))
            .max_w(px(110.))
            .object_fit(ObjectFit::Cover),
        ),
        None => tile.child(crate::spinner::TurningArc::new(14., p.secondary)),
    };
    crate::highlights::tipped_as(tile, picture.name.clone(), Role::Image).into_any_element()
}

/// Pictures on a comment that's on its way.
pub(super) fn held_pictures(images: &[String], p: Palette) -> Option<AnyElement> {
    if images.is_empty() {
        return None;
    }
    let tiles = images.iter().enumerate().map(|(i, path)| {
        thumbnail(
            &Picture {
                id: u64::MAX - i as u64,
                name: format!("Picture {}", i + 1),
                path: Some(path.clone()),
            },
            p,
        )
    });
    Some(
        h_flex()
            .flex_wrap()
            .gap(px(8.))
            .mt(px(8.))
            .children(tiles)
            .into_any_element(),
    )
}

/// A 24-point icon button.
pub(super) fn small_button(
    id: impl Into<ElementId>,
    symbol: &'static str,
    tip: impl Into<SharedString>,
    p: Palette,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let hover = p.hover;
    tipped(
        div()
            .id(id)
            .size(px(22.))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .child(icon(symbol, 13., p.secondary)),
        tip,
    )
}

/// An icon that opens a menu, coloured while what it chose is on.
pub(super) fn icon_toggle(
    id: &'static str,
    symbol: &'static str,
    tip: impl Into<SharedString>,
    on: bool,
    p: Palette,
    cx: &App,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let (hover, accent) = (p.hover, style::link_text(cx));
    tipped(
        div()
            .id(id)
            .size(px(22.))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .cursor_pointer()
            .when(on, |s| s.bg(accent.opacity(0.14)))
            .hover(move |s| s.bg(hover))
            .child(icon(symbol, 13., if on { accent } else { p.secondary })),
        tip,
    )
}

/// A button that's only its words.
pub(super) fn words_button(
    id: impl Into<ElementId>,
    words: &'static str,
    tip: &'static str,
    p: Palette,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let fg = p.fg;
    tipped(
        h_flex()
            .id(id)
            .flex_none()
            .gap(px(4.))
            .items_center()
            .cursor_pointer()
            .text_size(px(style::size::DETAIL))
            .text_color(p.secondary)
            .hover(move |s| s.text_color(fg))
            .child(words),
        tip,
    )
}
