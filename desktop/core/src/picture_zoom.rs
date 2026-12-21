// Zoom and pan for a picture drawn to fit a space: the picture viewer, a
// picture in the files pane (and, in TypeScript, web/src/picture-zoom.ts for
// the review pane). A pinch or ⌘-scroll zooms about the point under the
// fingers, a drag or plain scroll pans once it's bigger than its space, a
// double-click goes between fitting and actual size, and ⌘0, ⌘= and ⌘- fit
// and step. It never goes smaller than fitting, nor past `MAX_ZOOM` times it
// (or actual size, if that's further).
//
// Only where and how big the picture is drawn: the decoded picture is the
// same one, drawn larger (fit_picture.rs's budget is untouched).

use crate::review::ZoomStep;

/// How far in, times the fitted size.
pub const MAX_ZOOM: f32 = 8.;

/// What ⌘= and ⌘- go in and out by.
pub const STEP: f32 = 1.25;

/// The picture and the space it's shown in, in points.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Space {
    /// The picture's own size, one pixel to a point.
    pub natural: (f32, f32),
    /// The space it's drawn in.
    pub view: (f32, f32),
    /// Whether fitting may draw a small picture bigger than it is (the files
    /// pane does; the viewer shows a small picture at its own size).
    pub upscale: bool,
}

impl Space {
    fn view(self) -> (f32, f32) {
        (self.view.0.max(1.), self.view.1.max(1.))
    }

    fn natural(self) -> Option<(f32, f32)> {
        let (w, h) = self.natural;
        (w.is_finite() && h.is_finite() && w > 0. && h > 0.).then_some((w, h))
    }

    /// The picture's size when fitted.
    pub fn fitted(self) -> (f32, f32) {
        let (vw, vh) = self.view();
        let Some((w, h)) = self.natural() else {
            return (vw, vh);
        };
        let scale = (vw / w).min(vh / h);
        let scale = if self.upscale { scale } else { scale.min(1.) };
        (w * scale, h * scale)
    }

    /// The zoom that draws the picture one pixel to a point.
    pub fn actual(self) -> f32 {
        let Some((w, _)) = self.natural() else {
            return 1.;
        };
        (w / self.fitted().0).max(1.)
    }

    /// The furthest in it goes.
    pub fn most(self) -> f32 {
        MAX_ZOOM.max(self.actual())
    }
}

/// Where the picture is drawn in its space.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placed {
    pub left: f32,
    pub top: f32,
    pub width: f32,
    pub height: f32,
}

impl Placed {
    /// Whether it's bigger than its space, so a drag pans it.
    pub fn overflows(&self, space: Space) -> bool {
        let (vw, vh) = space.view();
        self.width > vw + 0.5 || self.height > vh + 0.5
    }
}

/// The zoom and pan of one picture. A new picture starts again fitted.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PictureZoom {
    /// Times the fitted size; 1 is fitted.
    zoom: f32,
    /// The picture's left and top edges, used only along a side it overflows.
    left: f32,
    top: f32,
}

impl Default for PictureZoom {
    fn default() -> Self {
        Self {
            zoom: 1.,
            left: 0.,
            top: 0.,
        }
    }
}

/// Along one side: centred when it fits, else kept covering the space.
fn along(offset: f32, size: f32, room: f32) -> f32 {
    if size > room + 0.5 {
        offset.clamp(room - size, 0.)
    } else {
        (room - size) * 0.5
    }
}

impl PictureZoom {
    pub fn zoom(&self) -> f32 {
        self.zoom
    }

    pub fn is_zoomed(&self) -> bool {
        self.zoom > 1.001
    }

    /// Back to fitted.
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// How big it's drawn, as a percent of actual size.
    pub fn percent(&self, space: Space) -> u32 {
        (self.zoom / space.actual() * 100.).round().max(1.) as u32
    }

    pub fn place(&self, space: Space) -> Placed {
        let (vw, vh) = space.view();
        let (fw, fh) = space.fitted();
        let zoom = self.zoom.clamp(1., space.most());
        let (width, height) = (fw * zoom, fh * zoom);
        Placed {
            left: along(self.left, width, vw),
            top: along(self.top, height, vh),
            width,
            height,
        }
    }

    /// Zooms to `zoom` keeping the picture's point under `at` (in the
    /// space's points) where it is.
    pub fn zoom_to(&mut self, space: Space, zoom: f32, at: (f32, f32)) {
        if !zoom.is_finite() {
            return;
        }
        let old = self.place(space);
        let u = ((at.0 - old.left) / old.width.max(1.)).clamp(0., 1.);
        let v = ((at.1 - old.top) / old.height.max(1.)).clamp(0., 1.);
        self.zoom = zoom.clamp(1., space.most());
        let (fw, fh) = space.fitted();
        let (width, height) = (fw * self.zoom, fh * self.zoom);
        let (vw, vh) = space.view();
        self.left = along(at.0 - u * width, width, vw);
        self.top = along(at.1 - v * height, height, vh);
    }

    /// A pinch or ⌘-scroll: `factor` times as big, about `at`.
    pub fn zoom_at(&mut self, space: Space, factor: f32, at: (f32, f32)) {
        if factor.is_finite() && factor > 0. {
            self.zoom_to(space, self.zoom * factor, at);
        }
    }

    /// A drag or a plain scroll once zoomed. Says whether it moved, so a
    /// scroll that didn't can go on to whatever's under it.
    pub fn pan_by(&mut self, space: Space, dx: f32, dy: f32) -> bool {
        let before = self.place(space);
        let (vw, vh) = space.view();
        self.left = along(before.left + dx, before.width, vw);
        self.top = along(before.top + dy, before.height, vh);
        (self.left - before.left).abs() > 0.1 || (self.top - before.top).abs() > 0.1
    }

    /// A double-click at `at`: fitted goes to actual size there (or twice
    /// the size, for a picture already drawn at its own size), anything
    /// else back to fitted.
    pub fn toggle_at(&mut self, space: Space, at: (f32, f32)) {
        if self.is_zoomed() {
            self.reset();
            return;
        }
        let actual = space.actual();
        let to = if actual > 1.01 { actual } else { 2. };
        self.zoom_to(space, to, at);
    }

    /// ⌘0 (fit), actual size, ⌘= and ⌘- (about the middle).
    pub fn step(&mut self, space: Space, step: ZoomStep) {
        let (vw, vh) = space.view();
        let middle = (vw * 0.5, vh * 0.5);
        match step {
            ZoomStep::Fit => self.reset(),
            ZoomStep::Actual => self.zoom_to(space, space.actual(), middle),
            ZoomStep::Closer => self.zoom_to(space, self.zoom * STEP, middle),
            ZoomStep::Further => self.zoom_to(space, self.zoom / STEP, middle),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 2000 x 1000 picture in a 500 x 500 space: fitted 500 x 250.
    fn big() -> Space {
        Space {
            natural: (2000., 1000.),
            view: (500., 500.),
            upscale: false,
        }
    }

    #[test]
    fn fits_centred_and_never_upscales_a_small_one_unless_asked() {
        let z = PictureZoom::default();
        assert_eq!(
            z.place(big()),
            Placed {
                left: 0.,
                top: 125.,
                width: 500.,
                height: 250.
            }
        );
        let small = Space {
            natural: (100., 50.),
            ..big()
        };
        assert_eq!(small.fitted(), (100., 50.));
        assert_eq!(small.actual(), 1.);
        let pane = Space {
            upscale: true,
            ..small
        };
        assert_eq!(pane.fitted(), (500., 250.));
    }

    #[test]
    fn zooms_about_the_point_under_the_fingers() {
        let mut z = PictureZoom::default();
        // The picture's point at (100, 200) is 1/5 across, 3/10 down.
        z.zoom_at(big(), 3., (100., 200.));
        let p = z.place(big());
        assert_eq!((p.width, p.height), (1500., 750.));
        assert_eq!((p.left, p.top), (100. - 0.2 * 1500., 200. - 0.3 * 750.));
    }

    #[test]
    fn clamps_between_fitted_and_eight_times_or_actual_size() {
        let mut z = PictureZoom::default();
        z.zoom_at(big(), 0.2, (250., 250.));
        assert_eq!(z.zoom(), 1.);
        assert!(!z.is_zoomed());
        z.zoom_at(big(), 100., (250., 250.));
        assert_eq!(z.zoom(), MAX_ZOOM);
        // A picture 20 times its space goes on to its actual size.
        let huge = Space {
            natural: (10_000., 5_000.),
            ..big()
        };
        assert_eq!(huge.most(), 20.);
        z.zoom_at(huge, 100., (250., 250.));
        assert_eq!(z.zoom(), 20.);
        assert_eq!(z.percent(huge), 100);
    }

    #[test]
    fn pans_only_as_far_as_the_edges() {
        let mut z = PictureZoom::default();
        assert!(!z.pan_by(big(), 30., 30.), "fitted doesn't pan");
        z.zoom_at(big(), 4., (250., 250.));
        // 2000 x 1000 in 500 x 500, centred: left -750, top -250.
        let p = z.place(big());
        assert_eq!((p.left, p.top), (-750., -250.));
        assert!(z.pan_by(big(), 10_000., -10_000.));
        let p = z.place(big());
        assert_eq!((p.left, p.top), (0., -500.));
        assert!(!z.pan_by(big(), 5., -5.), "already at the edge");
    }

    #[test]
    fn double_click_goes_to_actual_size_and_back() {
        let mut z = PictureZoom::default();
        z.toggle_at(big(), (0., 125.));
        assert_eq!(z.zoom(), 4.);
        assert_eq!(z.percent(big()), 100);
        let p = z.place(big());
        assert_eq!((p.left, p.top), (0., 0.));
        z.toggle_at(big(), (0., 125.));
        assert_eq!(z, PictureZoom::default());
        // One already at its own size doubles.
        let small = Space {
            natural: (100., 50.),
            ..big()
        };
        z.toggle_at(small, (250., 250.));
        assert_eq!(z.zoom(), 2.);
    }

    #[test]
    fn keys_fit_and_step() {
        let mut z = PictureZoom::default();
        z.step(big(), ZoomStep::Closer);
        assert_eq!(z.zoom(), STEP);
        z.step(big(), ZoomStep::Further);
        z.step(big(), ZoomStep::Further);
        assert_eq!(z.zoom(), 1.);
        z.step(big(), ZoomStep::Actual);
        assert_eq!(z.percent(big()), 100);
        z.step(big(), ZoomStep::Fit);
        assert!(!z.is_zoomed());
    }

    #[test]
    fn a_smaller_space_keeps_it_covering() {
        let mut z = PictureZoom::default();
        z.zoom_at(big(), 2., (0., 0.));
        let narrow = Space {
            view: (200., 500.),
            ..big()
        };
        // Fitted 200 x 100 there, zoomed 400 x 200: the left edge stays in range.
        let p = z.place(narrow);
        assert!(p.left <= 0. && p.left >= 200. - 400.);
        assert_eq!(p.top, 150.);
    }

    #[test]
    fn an_unknown_size_fills_the_space() {
        let space = Space {
            natural: (0., 0.),
            ..big()
        };
        assert_eq!(space.fitted(), (500., 500.));
        assert_eq!(space.actual(), 1.);
    }
}
