// The quilt painted in the window: art.rs's pictures placed by core's
// quilt.rs, with the stitches going in, the needle, the fluff and the paper
// drawn as shapes on top.
use super::art::{self, Sprites, BINDING, TURNED_WIDTH};
use gpui_kit::*;
use threadbear_core::quilt::{self as rules, Camera, Fluff, Paper, Patch, Spot};

/// Where the quilt is: the middle of its place in the window, how many points
/// a square is, and the view of it.
#[derive(Clone, Copy)]
pub(super) struct Stage {
    pub(super) middle: Point<Pixels>,
    pub(super) square: f32,
    pub(super) camera: Camera,
}

impl Stage {
    fn unit(&self) -> f32 {
        self.square * self.camera.scale
    }

    fn spot(&self, at: Spot) -> Point<Pixels> {
        let (x, y) = self.camera.place(at);
        point(
            self.middle.x + px(x * self.square),
            self.middle.y + px(y * self.square),
        )
    }

    /// A box this big (in squares) with its middle at a spot.
    fn around(&self, at: Spot, (w, h): Spot) -> Bounds<Pixels> {
        let middle = self.spot(at);
        let (w, h) = (w * self.unit(), h * self.unit());
        Bounds {
            origin: point(middle.x - px(w / 2.), middle.y - px(h / 2.)),
            size: size(px(w), px(h)),
        }
    }
}

fn hsl(rgb_hex: u32, opacity: f32) -> Hsla {
    Hsla::from(rgb(rgb_hex)).opacity(opacity)
}

fn picture(bounds: Bounds<Pixels>, image: &std::sync::Arc<RenderImage>, window: &mut Window) {
    // It only fails when the atlas has no room, and the frame goes without.
    window
        .paint_image(bounds, bounds, Corners::default(), image.clone(), 0, false)
        .ok();
}

fn shadow(bounds: Bounds<Pixels>, radius: f32, down: f32, blur: f32, dark: f32, w: &mut Window) {
    let shadow = BoxShadow::new(px(0.), px(down), hsla(0., 0., 0., dark)).blur_radius(px(blur));
    w.paint_drop_shadows(bounds, Corners::all(px(radius)), &[shadow]);
}

pub(super) fn quilt(
    stage: &Stage,
    sprites: &Sprites,
    patches: &[Patch],
    t: f32,
    window: &mut Window,
) {
    let across = rules::SIDE as f32 + 2. * BINDING;
    let half = rules::SIDE as f32 / 2.;
    let u = stage.unit();
    let backing = stage.around((half, half), (across, across));
    shadow(backing, BINDING * u * 1.1, 0.17 * u, 0.43 * u, 0.75, window);
    // Not in a layer: GPUI draws a layer's pictures after its shapes,
    // whatever order they came in.
    picture(backing, &sprites.backing, window);
    for patch in patches {
        one(stage, sprites, patch, t, window);
    }
}

fn everywhere(window: &Window) -> Bounds<Pixels> {
    Bounds {
        origin: Point::default(),
        size: window.viewport_size(),
    }
}

fn one(stage: &Stage, sprites: &Sprites, patch: &Patch, t: f32, window: &mut Window) {
    let bounds = stage.around(patch.at, patch.size);
    let u = stage.unit() * patch.size.0;
    let falling = sprites
        .falling
        .as_ref()
        .filter(|f| f.square == patch.square);
    if patch.grey {
        let place = falling.map_or(&sprites.squares[patch.square], |f| &f.place);
        return picture(bounds, place, window);
    }
    // Off the quilt and turned: its picture has its shadow in it.
    if let Some(falling) = falling.filter(|_| patch.height > 0.02) {
        let room = (patch.size.0 * TURNED_WIDTH, patch.size.1 * TURNED_WIDTH);
        return picture(
            stage.around(patch.at, room),
            falling.turned_at(patch.height),
            window,
        );
    }
    shadow(
        bounds,
        0.035 * u,
        (0.014 + patch.height * 0.24) * u,
        (0.043 + patch.height * 0.36) * u,
        0.6,
        window,
    );
    let sewing = falling.filter(|_| patch.sewn < 1.);
    picture(
        bounds,
        sewing.map_or(&sprites.squares[patch.square], |f| &f.felt),
        window,
    );
    if patch.glow > 0.01 {
        window.paint_quad(fill(bounds, hsl(0xfff4cd, patch.glow)).corner_radii(px(0.035 * u)));
    }
    if sewing.is_some() && patch.sewn > 0. {
        let shades = art::thread_colours(patch.square);
        window.paint_layer(everywhere(window), |window| {
            stitches(
                bounds,
                &rules::stitches(patch.sewn, rules::PER_SIDE),
                shades,
                window,
            );
        });
    }
    if patch.needle {
        window.paint_layer(everywhere(window), |window| {
            needle(bounds, &rules::needle(patch.sewn, t), window);
        });
    }
}

/// Stitches run straight along an edge, so each is a rounded box.
pub(super) fn stitches(
    square: Bounds<Pixels>,
    all: &[rules::Stitch],
    shades: [u32; 2],
    window: &mut Window,
) {
    let (w, h) = (f32::from(square.size.width), f32::from(square.size.height));
    let line = |s: &rules::Stitch, thick: f32, down: f32| {
        let (x0, x1) = (s.from.0.min(s.to.0) * w, s.from.0.max(s.to.0) * w);
        let (y0, y1) = (s.from.1.min(s.to.1) * h, s.from.1.max(s.to.1) * h);
        Bounds {
            origin: point(
                square.origin.x + px(x0 - thick / 2.),
                square.origin.y + px(y0 - thick / 2. + down),
            ),
            size: size(px(x1 - x0 + thick), px(y1 - y0 + thick)),
        }
    };
    for s in all {
        let thick = s.width * w;
        let under = line(s, thick * 1.17, 0.009 * h);
        window.paint_quad(fill(under, hsl(0, 0.45)).corner_radii(px(thick)));
    }
    for s in all {
        let thick = s.width * w;
        let shade = hsl(shades[usize::from(s.dark)], 1.);
        window.paint_quad(fill(line(s, thick, 0.), shade).corner_radii(px(thick / 2.)));
    }
}

/// The note's little square: the picture, with four fat stitches a side going
/// in, as any more would be too small to see.
pub(super) fn note(
    place: Bounds<Pixels>,
    scale: f32,
    felt: &std::sync::Arc<RenderImage>,
    sewn: f32,
    shades: [u32; 2],
    window: &mut Window,
) {
    let across = place.size.width * scale;
    let bounds = Bounds {
        origin: point(
            place.center().x - across / 2.,
            place.center().y - across / 2.,
        ),
        size: size(across, across),
    };
    picture(bounds, felt, window);
    let mut all = rules::stitches(sewn, 4);
    all.iter_mut().for_each(|s| s.width *= 2.4);
    window.paint_layer(everywhere(window), |window| {
        stitches(bounds, &all, shades, window)
    });
}

fn needle(square: Bounds<Pixels>, needle: &rules::Needle, window: &mut Window) {
    let (w, h) = (f32::from(square.size.width), f32::from(square.size.height));
    let spot = |(x, y): Spot| point(square.origin.x + px(x * w), square.origin.y + px(y * h));
    let [a, b, c, d] = needle.thread;
    for (down, thick, shade) in [
        (0.03, 0.022, hsl(0, 0.38)),
        (0., 0.02, hsl(art::THREAD, 1.)),
    ] {
        let lower = |(x, y): Spot| spot((x, y + down));
        let mut path = PathBuilder::stroke(px(thick * w));
        path.move_to(lower(a));
        path.cubic_bezier_to(lower(d), lower(b), lower(c));
        if let Ok(path) = path.build() {
            window.paint_path(path, shade);
        }
    }
    for shape in needle.shapes() {
        polygon(
            shape.points.iter().map(|p| spot(*p)),
            hsl(shape.colour, shape.opacity),
            window,
        );
    }
}

fn polygon(mut points: impl Iterator<Item = Point<Pixels>>, colour: Hsla, window: &mut Window) {
    let Some(first) = points.next() else { return };
    let mut path = PathBuilder::fill();
    path.move_to(first);
    for at in points {
        path.line_to(at);
    }
    path.close();
    if let Ok(path) = path.build() {
        window.paint_path(path, colour);
    }
}

pub(super) fn fluff(stage: &Stage, bits: &[Fluff], window: &mut Window) {
    for bit in bits {
        let across = bit.radius * 2.;
        let bounds = stage.around(bit.at, (across, across));
        window.paint_quad(
            fill(bounds, hsl(bit.colour, bit.opacity)).corner_radii(bounds.size.width / 2.),
        );
    }
}

pub(super) fn paper(all: &[Paper], window: &mut Window) {
    // One layer, so all of it's drawn in one go.
    window.paint_layer(everywhere(window), |window| paint_paper(all, window));
}

fn paint_paper(all: &[Paper], window: &mut Window) {
    for bit in all {
        let (w, h) = bit.size;
        let colour = hsl(bit.colour, bit.opacity);
        if bit.round {
            let bounds = Bounds {
                origin: point(px(bit.at.0 - w / 2.), px(bit.at.1 - w / 2.)),
                size: size(px(w), px(w)),
            };
            window.paint_quad(fill(bounds, colour).corner_radii(px(w / 2.)));
            continue;
        }
        let (sin, cos) = bit.turn.sin_cos();
        let corner = |dx: f32, dy: f32| {
            point(
                px(bit.at.0 + dx * cos - dy * sin),
                px(bit.at.1 + dx * sin + dy * cos),
            )
        };
        let (w, h) = (w / 2., h / 2.);
        let corners = [corner(-w, -h), corner(w, -h), corner(w, h), corner(-w, h)];
        polygon(corners.into_iter(), colour, window);
    }
}
