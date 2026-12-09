// Pure-GPUI option view for the review pane: used on Windows and Linux (and
// older macOS without the sealed WKWebView). Shows the selected option's shots
// stacked vertically with the agent's hand-drawn marks overlaid on each picture,
// pointing-note hover highlighting, markdown notes, media/page open buttons,
// and visible-shot tracking for the composer's "Looking at …" chip.
use super::super::inline_note;
use super::ReviewPane;
use crate::highlights::palette;
use crate::style::{self, px, size};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use threadbear_core::open_policy::Origin;
use threadbear_core::reducer::{AgentMark, MarkInk, MarkKind, ReviewOption, ReviewShot};
use threadbear_core::review_canvas::{agent_strokes, Rect};

/// Horizontal padding inside the scrollable option column.
const PAD_X: f32 = 20.;
/// Fallback column width before the first layout frame reports bounds.
const FALLBACK_WIDTH: f32 = 640.;

pub(super) struct NativeBodyState {
    pub(super) scroll: ScrollHandle,
    /// `(shot_idx, mark_idx)` whose pointing note is currently hovered.
    pub(super) hot_mark: Option<(usize, usize)>,
    viewport: Rc<Cell<Option<Bounds<Pixels>>>>,
    shot_bounds: Rc<RefCell<Vec<(usize, Bounds<Pixels>)>>>,
}

impl Default for NativeBodyState {
    fn default() -> Self {
        Self {
            scroll: ScrollHandle::new(),
            hot_mark: None,
            viewport: Rc::new(Cell::new(None)),
            shot_bounds: Rc::new(RefCell::new(Vec::new())),
        }
    }
}

impl NativeBodyState {
    pub(super) fn reset_option(&mut self) {
        self.hot_mark = None;
        self.scroll
            .set_offset(point(gpui_kit::px(0.), gpui_kit::px(0.)));
        self.shot_bounds.borrow_mut().clear();
    }

    fn content_width(&self) -> f32 {
        let w = self
            .viewport
            .get()
            .map(|b| f32::from(b.size.width))
            .filter(|&w| w > 40.)
            .unwrap_or(FALLBACK_WIDTH);
        (w - PAD_X * 2.).max(180.)
    }
}

/// The shot most in view: highest fraction of `min(shot_height, viewport_height)`
/// intersecting the viewport. Matches `review-pane-host.tsx`'s `look()` with a
/// 0.02 tie margin favoring earlier shots.
pub(super) fn most_visible_shot(view: Bounds<Pixels>, shots: &[(usize, Bounds<Pixels>)]) -> usize {
    let v_top = f32::from(view.origin.y);
    let v_bot = v_top + f32::from(view.size.height);
    let v_h = f32::from(view.size.height).max(1.);
    let mut best = shots.first().map_or(0, |&(i, _)| i);
    let mut most = -1.0_f32;
    for &(idx, r) in shots {
        let top = f32::from(r.origin.y);
        let h = f32::from(r.size.height);
        let bot = top + h;
        let seen = (bot.min(v_bot) - top.max(v_top)).max(0.);
        let share = seen / h.min(v_h).max(1.);
        if share > most + 0.02 {
            most = share;
            best = idx;
        }
    }
    best
}

fn ink_color(ink: MarkInk) -> Hsla {
    match ink {
        MarkInk::Yellow => rgb(0xF3B01C).into(),
        MarkInk::Green => rgb(0x6FD08C).into(),
        MarkInk::Rose => rgb(0xF07A9A).into(),
    }
}

fn mark_seed(option: usize, shot: usize, mark: usize) -> u32 {
    ((option as u32).wrapping_mul(131))
        ^ ((shot as u32).wrapping_mul(31))
        ^ ((mark as u32).wrapping_add(1).wrapping_mul(7))
}

fn shot_aspect(shot: &ReviewShot) -> f32 {
    if shot.audio().is_some() {
        return 5.0;
    }
    match (shot.image.width, shot.image.height) {
        (Some(w), Some(h)) if w > 0 && h > 0 => (w as f32 / h as f32).clamp(0.4, 4.0),
        _ => 16.0 / 10.0,
    }
}

/// Computes the actual image rectangle drawn by `ObjectFit::Contain` inside
/// a container of size `(box_w, box_h)` for an image with aspect `img_aspect`.
fn contained_image_rect(box_w: f32, box_h: f32, img_aspect: f32) -> Rect {
    if box_w <= 0. || box_h <= 0. || img_aspect <= 0. {
        return Rect::new(0., 0., box_w.max(0.), box_h.max(0.));
    }
    let box_aspect = box_w / box_h;
    if box_aspect > img_aspect {
        let w = box_h * img_aspect;
        Rect::new((box_w - w) * 0.5, 0., w, box_h)
    } else {
        let h = box_w / img_aspect;
        Rect::new(0., (box_h - h) * 0.5, box_w, h)
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "each argument is a distinct paint input for agent marks"
)]
fn paint_agent_marks(
    bounds: Bounds<Pixels>,
    option: usize,
    shot_idx: usize,
    img_aspect: f32,
    marks: &[AgentMark],
    marks_on: bool,
    hot: Option<usize>,
    window: &mut Window,
) {
    let w = f32::from(bounds.size.width);
    let h = f32::from(bounds.size.height);
    if w < 2. || h < 2. {
        return;
    }
    let frame = contained_image_rect(w, h, img_aspect);
    let at = |p: (f32, f32)| {
        point(
            bounds.origin.x + gpui_kit::px(p.0),
            bounds.origin.y + gpui_kit::px(p.1),
        )
    };
    for (i, mark) in marks.iter().enumerate() {
        let shown = hot == Some(i)
            || (marks_on
                && (hot.is_none()
                    || hot
                        .and_then(|h| marks.get(h))
                        .is_none_or(|m| m.note.is_none())));
        let faint = marks_on && hot.is_some() && hot != Some(i);
        if !shown && !faint {
            continue;
        }
        let strokes = agent_strokes(&frame, mark, mark_seed(option, shot_idx, i));
        if strokes.is_empty() {
            continue;
        }
        let is_highlight = mark.kind == MarkKind::Highlight;
        let alpha = (if is_highlight { 0.3 } else { 1.0 }) * (if faint { 0.25 } else { 1.0 });
        let color = ink_color(mark.ink).opacity(alpha);
        let width = if is_highlight {
            (frame.part(&mark.bbox).h.abs() * 1.05).max(8.)
        } else {
            2.6
        };
        for stroke in strokes {
            if stroke.curves.is_empty() {
                continue;
            }
            let mut path = PathBuilder::stroke(gpui_kit::px(width));
            path.move_to(at(stroke.start));
            for c in &stroke.curves {
                path.cubic_bezier_to(at(c[2]), at(c[0]), at(c[1]));
            }
            if let Ok(built) = path.build() {
                window.paint_path(built, color);
            }
        }
    }
}

impl ReviewPane {
    pub(super) fn render_native_body(
        &mut self,
        option_idx: usize,
        option: &ReviewOption,
        cwd: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let content_w = self.native.content_width();
        let shots = option.all_shots();
        let viewport_cell = self.native.viewport.clone();
        let shot_bounds = self.native.shot_bounds.clone();
        shot_bounds.borrow_mut().clear();

        let mut stack = v_flex()
            .id("review-pane-native-body")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(&self.native.scroll)
            .px(px(PAD_X))
            .py(px(16.))
            .gap(px(24.));

        for (shot_idx, shot) in shots.iter().enumerate() {
            let lead = (shot_idx == 0)
                .then_some(option.note.as_deref())
                .flatten()
                .filter(|n| !n.is_empty());
            let section =
                self.render_native_shot(option_idx, shot_idx, shot, lead, content_w, cwd, cx);
            let bounds_ref = shot_bounds.clone();
            stack = stack.child(
                div().relative().w_full().child(section).child(
                    canvas(
                        move |bounds, _, _| {
                            bounds_ref.borrow_mut().push((shot_idx, bounds));
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .inset_0(),
                ),
            );
        }

        // Track viewport bounds and update the current shot when scrolling settles.
        let pane_entity = cx.entity().downgrade();
        let bounds_for_check = self.native.shot_bounds.clone();
        let viewport_for_check = self.native.viewport.clone();
        div()
            .relative()
            .size_full()
            .child(stack)
            .child(
                canvas(
                    move |bounds, _, _| {
                        viewport_cell.set(Some(bounds));
                    },
                    move |_, _, _, cx| {
                        let Some(view) = viewport_for_check.get() else {
                            return;
                        };
                        let shots = bounds_for_check.borrow();
                        if shots.is_empty() {
                            return;
                        }
                        let best = most_visible_shot(view, &shots);
                        if let Some(pane) = pane_entity.upgrade() {
                            if pane.read(cx).shot != best {
                                cx.defer(move |cx| {
                                    pane.update(cx, |this, cx| {
                                        if this.shot != best {
                                            this.shot = best;
                                            this.tell_box(cx);
                                            cx.notify();
                                        }
                                    });
                                });
                            }
                        }
                    },
                )
                .absolute()
                .inset_0(),
            )
            .into_any_element()
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "each argument is a distinct layout input for one shot"
    )]
    fn render_native_shot(
        &self,
        option_idx: usize,
        shot_idx: usize,
        shot: &ReviewShot,
        lead: Option<&str>,
        content_w: f32,
        cwd: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let p = palette(cx);
        let quiet_color = style::secondary_text(cx);
        let fill_color = style::code_background(cx);
        let marks_on = self.marks_on;
        let shot_hot = self
            .native
            .hot_mark
            .filter(|&(s, _)| s == shot_idx)
            .map(|(_, m)| m);
        let aspect = shot_aspect(shot);
        let box_h = (content_w / aspect).clamp(96., 900.);
        let has_still = !shot.image.path.is_empty();
        let marks = shot.marks.clone();

        let mut media_box = div()
            .relative()
            .w_full()
            .h(gpui_kit::px(box_h))
            .rounded(px(10.))
            .overflow_hidden()
            .bg(fill_color)
            .border_1()
            .border_color(p.hairline);

        if has_still {
            media_box = media_box.child(
                img(crate::rows::markdown::file_picture(&shot.image.path))
                    .size_full()
                    .object_fit(ObjectFit::Contain),
            );
        } else {
            media_box = media_box.flex().items_center().justify_center().child(
                div()
                    .text_size(px(size::DETAIL))
                    .text_color(quiet_color)
                    .child("Preview unavailable"),
            );
        }

        if !marks.is_empty() {
            media_box = media_box.child(
                canvas(
                    |_, _, _| {},
                    move |bounds, _, window, _| {
                        paint_agent_marks(
                            bounds, option_idx, shot_idx, aspect, &marks, marks_on, shot_hot,
                            window,
                        );
                    },
                )
                .absolute()
                .inset_0(),
            );
        }

        // On platforms without embedded HTML/AVKit views, offer an on-media
        // button to open pages/clips/sounds through the open gate. Never open
        // untrusted remote HTML in the system browser outside the sealed view.
        let open_action = (!self.is_remote)
            .then(|| shot.page().map(|path| ("Open page", path.to_owned())))
            .flatten()
            .or_else(|| shot.video().map(|path| ("Play clip", path.to_owned())))
            .or_else(|| shot.audio().map(|path| ("Play sound", path.to_owned())));
        if let Some((action_label, path)) = open_action {
            media_box = media_box.child(
                div()
                    .id(("review-pane-open-media", option_idx * 16 + shot_idx))
                    .role(Role::Button)
                    .aria_label(action_label)
                    .absolute()
                    .bottom(px(10.))
                    .right(px(10.))
                    .px(px(10.))
                    .py(px(5.))
                    .rounded(px(6.))
                    .bg(black().opacity(0.75))
                    .hover(|s| s.bg(black().opacity(0.88)))
                    .text_color(white())
                    .text_size(px(size::DETAIL))
                    .font_weight(FontWeight::MEDIUM)
                    .cursor_pointer()
                    .on_click(move |_, _, cx| {
                        crate::open_gate::open_file(&path, Origin::ThisMac, cx);
                    })
                    .child(action_label),
            );
        }

        let mut section = v_flex().w_full().gap(px(8.));
        if let Some(title) = &shot.title {
            section = section.child(
                div()
                    .text_size(px(size::DETAIL))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(quiet_color)
                    .child(title.clone()),
            );
        }
        section = section.child(media_box);
        if let Some(notes) =
            self.render_native_notes(option_idx, shot_idx, shot, lead, shot_hot, cwd, cx)
        {
            section = section.child(notes);
        }
        section.into_any_element()
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "each argument is a distinct note input for one shot"
    )]
    fn render_native_notes(
        &self,
        option_idx: usize,
        shot_idx: usize,
        shot: &ReviewShot,
        lead: Option<&str>,
        shot_hot: Option<usize>,
        cwd: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let pointing: Vec<(usize, &AgentMark)> = shot
            .marks
            .iter()
            .enumerate()
            .filter(|(_, m)| m.note.is_some())
            .collect();
        let shot_note = shot.note.as_deref().filter(|n| !n.is_empty());
        if pointing.is_empty() && shot_note.is_none() && lead.is_none() {
            return None;
        }
        let p = palette(cx);
        let label_color = style::label_text(cx);
        let mut notes = v_flex().w_full().gap(px(6.)).pt(px(2.));
        for (mark_idx, mark) in pointing {
            let Some(note) = &mark.note else { continue };
            let is_hot = shot_hot == Some(mark_idx);
            let ring = ink_color(mark.ink);
            notes = notes.child(
                h_flex()
                    .id((
                        "review-pane-mark-note",
                        option_idx * 256 + shot_idx * 32 + mark_idx,
                    ))
                    .w_full()
                    .items_start()
                    .gap(px(8.))
                    .px(px(6.))
                    .py(px(3.))
                    .rounded(px(6.))
                    .when(is_hot, |s| s.bg(p.hover))
                    .on_hover(cx.listener(move |this, &hovered, _, cx| {
                        let target = (shot_idx, mark_idx);
                        if hovered {
                            if this.native.hot_mark != Some(target) {
                                this.native.hot_mark = Some(target);
                                cx.notify();
                            }
                        } else if this.native.hot_mark == Some(target) {
                            this.native.hot_mark = None;
                            cx.notify();
                        }
                    }))
                    .child(
                        div()
                            .flex_none()
                            .mt(px(5.))
                            .size(px(9.))
                            .rounded_full()
                            .border(px(2.))
                            .border_color(ring),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(size::WORK))
                            .line_height(px(size::WORK_LINE))
                            .text_color(label_color)
                            .child(note.clone()),
                    ),
            );
        }
        let note_origin = if self.is_remote {
            Origin::OtherMac
        } else {
            Origin::ThisMac
        };
        if let Some(note) = shot_note {
            notes = notes.child(
                div()
                    .px(px(6.))
                    .text_size(px(size::WORK))
                    .line_height(px(size::WORK_LINE))
                    .child(inline_note(
                        ("review-pane-shot-note", option_idx * 16 + shot_idx),
                        note,
                        label_color,
                        note_origin,
                        cwd,
                        cx,
                    )),
            );
        }
        if let Some(note) = lead {
            notes = notes.child(
                div()
                    .px(px(6.))
                    .text_size(px(size::WORK))
                    .line_height(px(size::WORK_LINE))
                    .child(inline_note(
                        ("review-pane-lead-note", option_idx),
                        note,
                        label_color,
                        note_origin,
                        cwd,
                        cx,
                    )),
            );
        }
        Some(notes.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::{contained_image_rect, most_visible_shot};
    use gpui_kit::{point, px, Bounds, Size};

    fn rect(y: f32, h: f32) -> Bounds<gpui_kit::Pixels> {
        Bounds {
            origin: point(px(0.), px(y)),
            size: Size {
                width: px(600.),
                height: px(h),
            },
        }
    }

    #[test]
    fn most_visible_shot_picks_shot_with_largest_visible_share() {
        let view = rect(0., 500.);
        // Shot 0 mostly scrolled above, shot 1 fully in view.
        let shots = vec![(0, rect(-350., 400.)), (1, rect(70., 400.))];
        assert_eq!(most_visible_shot(view, &shots), 1);

        // Both fully fit: earlier shot wins the tie.
        let tied = vec![(0, rect(10., 200.)), (1, rect(230., 200.))];
        assert_eq!(most_visible_shot(view, &tied), 0);
    }

    #[test]
    fn contained_image_rect_centers_letterboxed_tall_shots() {
        // 600x900 box holding a 0.5 aspect (tall) image -> 450x900 centered at x=75.
        let r = contained_image_rect(600., 900., 0.5);
        assert!((r.x - 75.).abs() < 0.01);
        assert!((r.y - 0.).abs() < 0.01);
        assert!((r.w - 450.).abs() < 0.01);
        assert!((r.h - 900.).abs() < 0.01);
    }
}
