// A picture that zooms and pans, as a reply's diagrams do (rich_boxes.rs):
// the picture viewer's (viewer.rs) and the files pane's (files.rs). A pinch
// or ⌘-scroll zooms about the point under the fingers; once zoomed, a drag
// or a plain two-finger scroll pans; a double-click goes between fitting and
// actual size; ⌘0, ⌘= and ⌘- fit and step while it has the keys (the app's
// own text zoom keeps them everywhere else). A new picture starts fitted.
// The maths is threadbear_core::picture_zoom.
//
// It's the same decoded picture drawn bigger: nothing is decoded again, so
// the picture budget (fit_picture.rs) holds as it did.
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::Cell;
use std::rc::Rc;
use threadbear_core::picture_zoom::{PictureZoom, Placed, Space};
use threadbear_core::review::ZoomStep;

/// Points a wheel's line scrolls, as the reply's boxes take it.
const WHEEL_LINE: f32 = 16.;

pub(crate) struct ZoomPicture {
    zoom: PictureZoom,
    /// Which picture: a new one starts fitted.
    key: String,
    image: Option<ImageSource>,
    natural: Option<(u32, u32)>,
    /// Whether fitting draws a small picture bigger than it is.
    upscale: bool,
    /// Said where it can't be drawn.
    fallback: SharedString,
    /// Its space as last laid out, in the window.
    bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    /// Where a drag that pans last was.
    drag: Option<Point<Pixels>>,
    /// Has the keys after a click, for ⌘0, ⌘= and ⌘-.
    focus: FocusHandle,
    /// Whether a click gives it the keys: not in the viewer, which holds
    /// them itself for Escape and the arrows, and steps it from there.
    takes_keys: bool,
}

fn in_window(p: Placed, space: Bounds<Pixels>) -> Bounds<Pixels> {
    Bounds::new(
        space.origin + point(px(p.left), px(p.top)),
        size(px(p.width), px(p.height)),
    )
}

impl ZoomPicture {
    pub(crate) fn new(upscale: bool, takes_keys: bool, cx: &mut Context<Self>) -> Self {
        Self {
            zoom: PictureZoom::default(),
            key: String::new(),
            image: None,
            natural: None,
            upscale,
            fallback: SharedString::default(),
            bounds: Rc::default(),
            drag: None,
            focus: cx.focus_handle(),
            takes_keys,
        }
    }

    /// What to show: `key` names the picture, and a new one starts fitted.
    pub(crate) fn show(
        &mut self,
        key: &str,
        image: ImageSource,
        natural: Option<(u32, u32)>,
        fallback: impl Into<SharedString>,
    ) {
        if self.key != key {
            self.key = key.to_owned();
            self.zoom.reset();
            self.drag = None;
        }
        self.image = Some(image);
        self.natural = natural;
        self.fallback = fallback.into();
    }

    /// Lets the picture go (the viewer closing), so its bytes aren't held.
    pub(crate) fn clear(&mut self) {
        self.image = None;
        self.key.clear();
        self.zoom.reset();
        self.drag = None;
    }

    fn space(&self) -> Option<(Space, Bounds<Pixels>)> {
        let bounds = self.bounds.get()?;
        let natural = self.natural.map_or((0., 0.), |(w, h)| (w as f32, h as f32));
        let space = Space {
            natural,
            view: (f32::from(bounds.size.width), f32::from(bounds.size.height)),
            upscale: self.upscale,
        };
        Some((space, bounds))
    }

    /// Where a picture of this size rests in the window when it's fitted, for
    /// the viewer to grow one to. None until its space has been laid out.
    pub(crate) fn resting_place(&self, natural: (f32, f32)) -> Option<Bounds<Pixels>> {
        let bounds = self.bounds.get()?;
        let space = Space {
            natural,
            view: (f32::from(bounds.size.width), f32::from(bounds.size.height)),
            upscale: self.upscale,
        };
        Some(in_window(PictureZoom::default().place(space), bounds))
    }

    /// Where the picture is drawn in the window now, zoomed or not.
    pub(crate) fn drawn_at(&self) -> Option<Bounds<Pixels>> {
        self.image.as_ref()?;
        let (placed, _, bounds) = self.placed()?;
        Some(in_window(placed, bounds))
    }

    /// For scripts: "zoom <percent of fitted>% at <x> <y>", the middle of
    /// its space in the window, where a pinch or a click goes.
    #[cfg(feature = "automation")]
    pub(crate) fn describe(&self) -> String {
        let Some((_, bounds)) = self.space() else {
            return "zoom unknown (not drawn yet)".into();
        };
        let middle = bounds.center();
        format!(
            "zoom {}% at {} {}",
            (self.zoom.zoom() * 100.).round(),
            f32::from(middle.x).round(),
            f32::from(middle.y).round()
        )
    }

    fn local(bounds: Bounds<Pixels>, at: Point<Pixels>) -> (f32, f32) {
        (
            f32::from(at.x - bounds.origin.x),
            f32::from(at.y - bounds.origin.y),
        )
    }

    /// ⌘0, ⌘= and ⌘-, and the viewer's own keys.
    pub(crate) fn step(&mut self, step: ZoomStep, cx: &mut Context<Self>) {
        if let Some((space, _)) = self.space() {
            self.zoom.step(space, step);
            cx.notify();
        }
    }

    fn zoom_at(&mut self, factor: f32, at: Point<Pixels>, cx: &mut Context<Self>) {
        if let Some((space, bounds)) = self.space() {
            self.zoom.zoom_at(space, factor, Self::local(bounds, at));
            cx.notify();
        }
    }

    fn placed(&self) -> Option<(Placed, bool, Bounds<Pixels>)> {
        let (space, bounds) = self.space()?;
        let placed = self.zoom.place(space);
        Some((placed, placed.overflows(space), bounds))
    }

    /// Whether `at` is on the picture itself, not the space around it.
    fn on_picture(&self, at: Point<Pixels>) -> bool {
        let Some((p, _, bounds)) = self.placed() else {
            return true;
        };
        let (x, y) = Self::local(bounds, at);
        x >= p.left && x <= p.left + p.width && y >= p.top && y <= p.top + p.height
    }

    fn mouse_down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.on_picture(ev.position) {
            return;
        }
        if self.takes_keys {
            window.focus(&self.focus, cx);
            crate::web_panels::keyboard_to_app(window);
        }
        if ev.click_count == 2 {
            if let Some((space, bounds)) = self.space() {
                self.zoom.toggle_at(space, Self::local(bounds, ev.position));
                self.drag = None;
                cx.notify();
            }
            cx.stop_propagation();
            return;
        }
        // Fitted, a drag is the picture's own (the files pane drags the file).
        if self.placed().is_some_and(|(_, overflows, _)| overflows) {
            self.drag = Some(ev.position);
            cx.stop_propagation();
            cx.notify();
        }
    }

    fn mouse_move(&mut self, ev: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some(last) = self.drag else {
            return;
        };
        if ev.pressed_button != Some(MouseButton::Left) {
            self.drag = None;
            cx.notify();
            return;
        }
        if let Some((space, _)) = self.space() {
            self.zoom.pan_by(
                space,
                f32::from(ev.position.x - last.x),
                f32::from(ev.position.y - last.y),
            );
        }
        self.drag = Some(ev.position);
        cx.notify();
    }

    /// Says whether it took the scroll, so the page under it doesn't.
    fn scroll(&mut self, ev: &ScrollEvent, cx: &mut Context<Self>) -> bool {
        if ev.modifiers.platform || ev.modifiers.control {
            let factor = match ev.delta {
                ScrollDelta::Pixels(d) => (f32::from(d.y) * 0.008).exp(),
                ScrollDelta::Lines(l) => (l.y * 0.12).exp(),
            };
            self.zoom_at(factor, ev.position, cx);
            return true;
        }
        if !self.zoom.is_zoomed() {
            return false;
        }
        let (dx, dy) = match ev.delta {
            ScrollDelta::Pixels(d) => (f32::from(d.x), f32::from(d.y)),
            ScrollDelta::Lines(l) => (l.x * WHEEL_LINE, l.y * WHEEL_LINE),
        };
        if let Some((space, _)) = self.space() {
            if self.zoom.pan_by(space, dx, dy) {
                cx.notify();
            }
        }
        true
    }
}

impl Render for ZoomPicture {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let slot = self.bounds.clone();
        let placed = self.placed();
        if placed.is_none() {
            // Laid out once first, to know its space.
            window.request_animation_frame();
        }
        let overflows = placed.is_some_and(|(_, o, _)| o);
        let picture = self.image.clone().zip(placed).map(|(image, (p, _, _))| {
            let words = self.fallback.clone();
            div()
                .absolute()
                .left(px(p.left))
                .top(px(p.top))
                .w(px(p.width))
                .h(px(p.height))
                .child(
                    // With an id, so a GIF plays.
                    img(image)
                        .id(SharedString::from(format!("zoom-picture-{}", self.key)))
                        .size_full()
                        .object_fit(ObjectFit::Contain)
                        // Over the picture budget, or refused as it's decoded.
                        .with_fallback(move || {
                            div()
                                .size_full()
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_color(hsla(0., 0., 0.6, 1.))
                                .child(words.clone())
                                .into_any_element()
                        }),
                )
        });
        div()
            .id("zoom-picture")
            .role(Role::Image)
            .aria_label("Picture: pinch or ⌘-scroll to zoom, double-click to fit")
            .track_focus(&self.focus)
            .relative()
            .size_full()
            .overflow_hidden()
            .cursor(if self.drag.is_some() {
                CursorStyle::ClosedHand
            } else if overflows {
                CursorStyle::OpenHand
            } else {
                CursorStyle::Arrow
            })
            .on_mouse_down(MouseButton::Left, cx.listener(Self::mouse_down))
            .on_mouse_move(cx.listener(|this, ev, _, cx| this.mouse_move(ev, cx)))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _: &MouseUpEvent, _, cx| {
                    if this.drag.take().is_some() {
                        cx.notify();
                    }
                }),
            )
            // A click on the picture stays with it (the viewer closes on one
            // around it).
            .on_click(cx.listener(|this, ev: &ClickEvent, _, cx| {
                // Fitting on the second press can move the edge under the pointer.
                if ev.click_count() == 2 || this.on_picture(ev.position()) {
                    cx.stop_propagation();
                }
            }))
            .on_scroll(cx.listener(|this, ev: &ScrollEvent, _, cx| {
                if this.scroll(ev, cx) {
                    cx.stop_propagation();
                }
            }))
            .on_pinch(cx.listener(|this, ev: &PinchEvent, _, cx| {
                this.zoom_at((1. + ev.delta).clamp(0.25, 4.), ev.position, cx);
                cx.stop_propagation();
            }))
            // ⌘=, ⌘- and ⌘0 while it has the keys: here before the window's
            // own text zoom (shell.rs), which they'd otherwise go to.
            .on_action(
                cx.listener(|this, _: &crate::shell::ZoomIn, _, cx| {
                    this.step(ZoomStep::Closer, cx)
                }),
            )
            .on_action(cx.listener(|this, _: &crate::shell::ZoomOut, _, cx| {
                this.step(ZoomStep::Further, cx)
            }))
            .on_action(
                cx.listener(|this, _: &crate::shell::ActualSize, _, cx| {
                    this.step(ZoomStep::Fit, cx)
                }),
            )
            .child(
                canvas(
                    move |bounds, window, _| {
                        if slot.replace(Some(bounds)) != Some(bounds) {
                            window.refresh();
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0()
                .size_full(),
            )
            .children(picture)
    }
}
