// The quilt drawn off screen with tiny-skia: the squares as the window needs
// them (GPUI can't turn a picture, so the one dropping in is drawn at each
// angle ahead of time), and whole frames of the share animation. The timing
// and geometry are core's quilt.rs. All of this runs off the main thread.
use gpui_kit::RenderImage;
use image::{Frame, RgbaImage};
use resvg::tiny_skia::{
    self as skia, Color, FillRule, FilterQuality, GradientStop, LineCap, LinearGradient, Paint,
    Path, PathBuilder, Pattern, Pixmap, PremultipliedColorU8, RadialGradient, Rect, SpreadMode,
    Stroke, StrokeDash, Transform,
};
use resvg::usvg;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use threadbear_core::quilt::{
    self as rules, Patch, Share, Spot, PER_SIDE, SHARE_SIZE, SIDE, SQUARES,
};

/// How far the green binding goes past the squares in the window, in squares.
pub(super) const BINDING: f32 = 0.107;
/// A square on the sheet, and how much of its edge is cut off.
const SHEET_SQUARE: u32 = 310;
const SHEET_EDGE: u32 = 9;
const ART: u32 = SHEET_SQUARE - 2 * SHEET_EDGE;
const CORNER: f32 = 0.035;

/// The gold of the thread counts' stitches, then the cream of the rest: the
/// shade along the top and foot, then the sides'.
pub(super) const GOLD: [u32; 2] = [0xffd75e, 0xf5bf3a];
pub(super) const CREAM: [u32; 2] = [0xfff4d3, 0xefe2bd];
pub(super) const THREAD: u32 = 0xffd75e;

pub(super) fn thread_colours(square: usize) -> [u32; 2] {
    if rules::is_count(square) {
        GOLD
    } else {
        CREAM
    }
}

fn colour(rgb: u32, opacity: f32) -> Color {
    let part = |shift: u32| ((rgb >> shift) & 0xff) as f32 / 255.;
    Color::from_rgba(part(16), part(8), part(0), opacity.clamp(0., 1.)).unwrap_or(Color::BLACK)
}

fn solid(rgb: u32, opacity: f32) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color(colour(rgb, opacity));
    paint.anti_alias = true;
    paint
}

/// A blank picture. Never zero-sized, which is all that could fail.
fn blank(width: u32, height: u32) -> Pixmap {
    #[expect(clippy::expect_used, reason = "both sides are at least 1 and small")]
    Pixmap::new(width.clamp(1, 8192), height.clamp(1, 8192)).expect("a picture with a size")
}

fn round_rect(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<Path> {
    let r = r.min(w / 2.).min(h / 2.);
    // A quarter circle as a cubic.
    let k = r * 0.447_715;
    let mut p = PathBuilder::new();
    p.move_to(x + r, y);
    p.line_to(x + w - r, y);
    p.cubic_to(x + w - k, y, x + w, y + k, x + w, y + r);
    p.line_to(x + w, y + h - r);
    p.cubic_to(x + w, y + h - k, x + w - k, y + h, x + w - r, y + h);
    p.line_to(x + r, y + h);
    p.cubic_to(x + k, y + h, x, y + h - k, x, y + h - r);
    p.line_to(x, y + r);
    p.cubic_to(x, y + k, x + k, y, x + r, y);
    p.close();
    p.finish()
}

fn polygon(points: &[Spot]) -> Option<Path> {
    let mut p = PathBuilder::new();
    let (first, rest) = points.split_first()?;
    p.move_to(first.0, first.1);
    for (x, y) in rest {
        p.line_to(*x, *y);
    }
    p.close();
    p.finish()
}

fn fill(canvas: &mut Pixmap, path: Option<Path>, paint: &Paint, at: Transform) {
    if let Some(path) = path {
        canvas.fill_path(&path, paint, FillRule::Winding, at, None);
    }
}

/// Fills a path with a picture stretched over one unit.
fn fill_with(
    canvas: &mut Pixmap,
    path: Option<Path>,
    picture: &Pixmap,
    opacity: f32,
    at: Transform,
) {
    let paint = Paint {
        shader: Pattern::new(
            picture.as_ref(),
            SpreadMode::Pad,
            FilterQuality::Bilinear,
            opacity,
            Transform::from_scale(1. / picture.width() as f32, 1. / picture.height() as f32),
        ),
        anti_alias: true,
        ..Default::default()
    };
    fill(canvas, path, &paint, at);
}

/// The pictures, decoded: kept while the quilt's open.
pub(super) struct Sheet {
    sewn: Vec<Pixmap>,
    grey: Vec<Pixmap>,
    linen: Pixmap,
}

impl Sheet {
    pub(super) fn read() -> Result<Self, image::ImageError> {
        let sheet =
            image::load_from_memory(include_bytes!("../../icons/quilt/squares.jpg"))?.to_rgba8();
        let linen = image::load_from_memory(include_bytes!("../../icons/quilt/linen.jpg"))?;
        let cut = |i: usize| {
            let (col, row) = ((i % SIDE) as u32, (i / SIDE) as u32);
            image::imageops::crop_imm(
                &sheet,
                col * SHEET_SQUARE + SHEET_EDGE,
                row * SHEET_SQUARE + SHEET_EDGE,
                ART,
                ART,
            )
            .to_image()
        };
        let mut read = Sheet {
            sewn: Vec::with_capacity(SQUARES),
            grey: Vec::with_capacity(SQUARES),
            linen: opaque(&linen.to_rgba8()),
        };
        for i in 0..SQUARES {
            let mut square = cut(i);
            let mut faded = square.clone();
            for pixel in faded.pixels_mut() {
                let [r, g, b, _] = pixel.0.map(f32::from);
                let light = (0.299 * r + 0.587 * g + 0.114 * b) / 255.;
                let v = ((light - 0.5) * 0.62 + 0.3).clamp(0., 1.) * 255.;
                pixel.0 = [v as u8, v as u8, v as u8, 255];
            }
            // Light along the top edge and shade along the foot, as felt has.
            for (_, y, pixel) in square.enumerate_pixels_mut() {
                let down = y as f32 / ART as f32;
                let (to, by) = if down < 0.12 {
                    (255., 0.14 * (1. - down / 0.12))
                } else if down > 0.88 {
                    (0., 0.33 * (down - 0.88) / 0.12)
                } else {
                    continue;
                };
                for part in &mut pixel.0[..3] {
                    *part = (f32::from(*part) * (1. - by) + to * by) as u8;
                }
            }
            read.sewn.push(opaque(&square));
            read.grey.push(opaque(&faded));
        }
        Ok(read)
    }
}

fn opaque(picture: &RgbaImage) -> Pixmap {
    let mut out = blank(picture.width(), picture.height());
    out.data_mut().copy_from_slice(picture.as_raw());
    out
}

/// The soft shadow of a rounded square, `sigma` squares soft, black. Its
/// middle is the picture's; it goes 3 sigma past each edge.
struct Shadow {
    picture: Pixmap,
    /// The whole picture's width, in squares.
    width: f32,
}

fn shadow(size: f32, sigma: f32, per_square: f32) -> Shadow {
    let width = size + sigma * 6.;
    let side = (width * per_square).ceil().max(1.) as u32;
    let mut solid_square = blank(side, side);
    let edge = sigma * 3. * per_square;
    let across = size * per_square;
    fill(
        &mut solid_square,
        round_rect(edge, edge, across, across, CORNER * per_square),
        &solid(0, 1.),
        Transform::identity(),
    );
    // Three box blurs are as good as a Gaussian.
    let mut alpha: Vec<f32> = solid_square
        .pixels()
        .iter()
        .map(|p| f32::from(p.alpha()))
        .collect();
    let reach = (sigma * per_square * 0.97).round().max(1.) as usize;
    let n = side as usize;
    let mut line = vec![0f32; n];
    for _ in 0..3 {
        for down in [false, true] {
            for i in 0..n {
                let at = |j: usize| if down { j * n + i } else { i * n + j };
                let mut sum: f32 = (0..reach.min(n)).map(|j| alpha[at(j)]).sum();
                for (j, out) in line.iter_mut().enumerate() {
                    if j + reach < n {
                        sum += alpha[at(j + reach)];
                    }
                    *out = sum / (2 * reach + 1) as f32;
                    if j >= reach {
                        sum -= alpha[at(j - reach)];
                    }
                }
                for (j, v) in line.iter().enumerate() {
                    alpha[at(j)] = *v;
                }
            }
        }
    }
    let mut picture = blank(side, side);
    for (pixel, a) in picture.pixels_mut().iter_mut().zip(&alpha) {
        if let Some(p) = PremultipliedColorU8::from_rgba(0, 0, 0, a.round().clamp(0., 255.) as u8) {
            *pixel = p;
        }
    }
    Shadow { picture, width }
}

/// Draws squares at one size, keeping what's slow to make.
pub(super) struct Brush {
    sheet: Arc<Sheet>,
    /// A square lying on the quilt, and one well off it.
    near: Shadow,
    far: Shadow,
}

impl Brush {
    pub(super) fn new(sheet: Arc<Sheet>) -> Self {
        Brush {
            sheet,
            near: shadow(1., 0.021, 140.),
            far: shadow(1., 0.17, 60.),
        }
    }

    fn draw_shadow(&self, canvas: &mut Pixmap, patch: &Patch, at: Transform) {
        let up = patch.height;
        let (shadow, drop, dark) = if up > 0.02 {
            (&self.far, 0.014 + up * 0.24, 0.66 * (0.4 + 0.6 * up))
        } else {
            (&self.near, 0.014, 0.6)
        };
        // Straight down whatever way the square's turned.
        let w = shadow.width;
        let at = at
            .pre_concat(Transform::from_translate(
                patch.at.0,
                patch.at.1 + drop * patch.size.1,
            ))
            .pre_concat(Transform::from_rotate(patch.turn.to_degrees()))
            .pre_scale(w * patch.size.0, w * patch.size.1)
            .pre_translate(-0.5, -0.5);
        fill_with(
            canvas,
            Rect::from_xywh(0., 0., 1., 1.).map(PathBuilder::from_rect),
            &shadow.picture,
            dark * patch.opacity,
            at,
        );
    }

    /// One square, `at` taking the quilt's units to pixels.
    fn draw(&self, canvas: &mut Pixmap, patch: &Patch, at: Transform, with_shadow: bool, t: f32) {
        if with_shadow && !patch.grey {
            self.draw_shadow(canvas, patch, at);
        }
        let at = at
            .pre_translate(patch.at.0, patch.at.1)
            .pre_concat(Transform::from_rotate(patch.turn.to_degrees()))
            .pre_scale(patch.size.0, patch.size.1)
            .pre_translate(-0.5, -0.5);
        if patch.grey {
            let edge = CORNER;
            let place = || round_rect(edge, edge, 1. - 2. * edge, 1. - 2. * edge, 0.05);
            fill_with(canvas, place(), &self.sheet.grey[patch.square], 0.8, at);
            if let Some(path) = place() {
                canvas.stroke_path(
                    &path,
                    &solid(0xffffff, 0.16),
                    &Stroke {
                        width: 0.011,
                        dash: StrokeDash::new(vec![0.045, 0.04], 0.),
                        ..Default::default()
                    },
                    at,
                    None,
                );
            }
            return;
        }
        let felt = || round_rect(0.004, 0.004, 0.992, 0.992, CORNER);
        fill_with(
            canvas,
            felt(),
            &self.sheet.sewn[patch.square],
            patch.opacity,
            at,
        );
        if patch.glow > 0.01 {
            fill(canvas, felt(), &solid(0xfff4cd, patch.glow), at);
        }
        self.draw_stitches(canvas, patch, at);
        if patch.needle {
            draw_needle(canvas, &rules::needle(patch.sewn, t), at);
        }
    }

    fn draw_stitches(&self, canvas: &mut Pixmap, patch: &Patch, at: Transform) {
        let shades = thread_colours(patch.square);
        for stitch in rules::stitches(patch.sewn, PER_SIDE) {
            for (down, width, paint) in [
                (0.009, stitch.width * 1.17, solid(0, 0.45)),
                (
                    0.,
                    stitch.width,
                    solid(shades[usize::from(stitch.dark)], patch.opacity),
                ),
            ] {
                let mut p = PathBuilder::new();
                p.move_to(stitch.from.0, stitch.from.1 + down);
                p.line_to(stitch.to.0, stitch.to.1 + down);
                stroke_round(canvas, p, &paint, width, at);
            }
        }
    }

    /// One square alone, `side` pixels wide and nothing past its edges.
    fn square(&self, square: usize, grey: bool, sewn: bool, side: u32) -> Pixmap {
        let mut canvas = blank(side, side);
        let patch = Patch {
            square,
            at: (0.5, 0.5),
            size: (1., 1.),
            turn: 0.,
            height: 0.,
            opacity: 1.,
            sewn: if sewn { 1. } else { 0. },
            needle: false,
            glow: 0.,
            grey,
        };
        let at = Transform::from_scale(side as f32, side as f32);
        self.draw(&mut canvas, &patch, at, false, 0.);
        canvas
    }
}

fn stroke_round(canvas: &mut Pixmap, path: PathBuilder, paint: &Paint, width: f32, at: Transform) {
    if let Some(path) = path.finish() {
        let stroke = Stroke {
            width,
            line_cap: LineCap::Round,
            ..Default::default()
        };
        canvas.stroke_path(&path, paint, &stroke, at, None);
    }
}

fn draw_needle(canvas: &mut Pixmap, needle: &rules::Needle, at: Transform) {
    let [a, b, c, d] = needle.thread;
    for (down, width, paint) in [(0.03, 0.022, solid(0, 0.38)), (0., 0.02, solid(THREAD, 1.))] {
        let mut p = PathBuilder::new();
        p.move_to(a.0, a.1 + down);
        p.cubic_to(b.0, b.1 + down, c.0, c.1 + down, d.0, d.1 + down);
        stroke_round(canvas, p, &paint, width, at);
    }
    for shape in needle.shapes() {
        fill(
            canvas,
            polygon(&shape.points),
            &solid(shape.colour, shape.opacity),
            at,
        );
    }
}

/// The binding and the linen behind the squares, `at` taking the quilt's
/// units to pixels, the binding `b` squares wide.
fn draw_backing(canvas: &mut Pixmap, linen: &Pixmap, b: f32, at: Transform) {
    let across = SIDE as f32;
    let outer = || round_rect(-b, -b, across + 2. * b, across + 2. * b, b * 1.1);
    let shader = LinearGradient::new(
        skia::Point::from_xy(0., -b),
        skia::Point::from_xy(0., across + b),
        vec![
            GradientStop::new(0., colour(0x4d8a50, 1.)),
            GradientStop::new(1., colour(0x29502f, 1.)),
        ],
        SpreadMode::Pad,
        Transform::identity(),
    );
    if let Some(shader) = shader {
        let paint = Paint {
            shader,
            anti_alias: true,
            ..Default::default()
        };
        fill(canvas, outer(), &paint, at);
    }
    if let Some(path) = round_rect(-b * 0.5, -b * 0.5, across + b, across + b, b * 0.7) {
        canvas.stroke_path(
            &path,
            &solid(0xd9efc0, 0.67),
            &Stroke {
                width: b * 0.13,
                line_cap: LineCap::Round,
                dash: StrokeDash::new(vec![b * 0.55, b * 0.42], 0.),
                ..Default::default()
            },
            at,
            None,
        );
    }
    fill_with(
        canvas,
        round_rect(0., 0., 1., 1., 0.007),
        linen,
        1.,
        at.pre_scale(across, across),
    );
}

/// A picture for GPUI, which wants its blue first and its alpha apart.
fn for_window(picture: &Pixmap) -> Arc<RenderImage> {
    Arc::new(RenderImage::new(vec![Frame::new(straight(picture, true))]))
}

fn straight(picture: &Pixmap, blue_first: bool) -> RgbaImage {
    let mut out = RgbaImage::new(picture.width(), picture.height());
    for (to, from) in out.pixels_mut().zip(picture.pixels()) {
        let c = if from.is_opaque() {
            skia::ColorU8::from_rgba(from.red(), from.green(), from.blue(), 255)
        } else {
            from.demultiply()
        };
        to.0 = if blue_first {
            [c.blue(), c.green(), c.red(), c.alpha()]
        } else {
            [c.red(), c.green(), c.blue(), c.alpha()]
        };
    }
    out
}

/// What the window draws the quilt from.
#[derive(Clone)]
pub(super) struct Sprites {
    pub(super) backing: Arc<RenderImage>,
    /// Each square sewn on, or its greyed-out place.
    pub(super) squares: Vec<Arc<RenderImage>>,
    pub(super) falling: Option<Falling>,
}

/// The square being celebrated: its greyed-out place, itself with no
/// stitches, and itself at each angle on its way down, shadow and all.
#[derive(Clone)]
pub(super) struct Falling {
    pub(super) square: usize,
    pub(super) place: Arc<RenderImage>,
    pub(super) felt: Arc<RenderImage>,
    pub(super) turned: Vec<Arc<RenderImage>>,
}

/// Pixels a square is drawn at, for a window at 2x: more than it needs on the
/// quilt, less than it could use while the view's in close.
const SPRITE: u32 = 400;
const BACKING: f32 = 300.;
/// How many angles the falling square's drawn at, and the room each has for
/// its corners and shadow, in squares.
const TURNS: usize = 24;
pub(super) const TURNED_WIDTH: f32 = 2.7;
const TURNED_SQUARE: f32 = 220.;

impl Sprites {
    pub(super) fn draw(sheet: &Arc<Sheet>, earned: &[bool; SQUARES], new: Option<usize>) -> Self {
        let brush = Brush::new(sheet.clone());
        let one = |square: usize, grey: bool, sewn: bool| {
            for_window(&brush.square(square, grey, sewn, SPRITE))
        };
        let across = SIDE as f32 + 2. * BINDING;
        let side = (across * BACKING) as u32;
        let mut backing = blank(side, side);
        draw_backing(
            &mut backing,
            &sheet.linen,
            BINDING,
            Transform::from_scale(BACKING, BACKING).pre_translate(BINDING, BINDING),
        );
        Sprites {
            backing: for_window(&backing),
            squares: (0..SQUARES)
                .map(|i| one(i, !earned[i], earned[i]))
                .collect(),
            falling: new.map(|square| Falling {
                square,
                place: one(square, true, false),
                felt: one(square, false, false),
                turned: (0..TURNS)
                    .map(|i| {
                        // Turned and up by the same amount (celebration()).
                        let up = i as f32 / (TURNS - 1) as f32;
                        let side = (TURNED_WIDTH * TURNED_SQUARE) as u32;
                        let mut canvas = blank(side, side);
                        let patch = Patch {
                            square,
                            at: (TURNED_WIDTH / 2., TURNED_WIDTH / 2.),
                            size: (1., 1.),
                            turn: up * 0.7,
                            height: up,
                            opacity: 1.,
                            sewn: 0.,
                            needle: false,
                            glow: 0.,
                            grey: false,
                        };
                        let at = Transform::from_scale(TURNED_SQUARE, TURNED_SQUARE);
                        brush.draw(&mut canvas, &patch, at, true, 0.);
                        for_window(&canvas)
                    })
                    .collect(),
            }),
        }
    }

    pub(super) fn all(self) -> impl Iterator<Item = Arc<RenderImage>> {
        let falling = self.falling.into_iter().flat_map(|f| {
            f.turned
                .into_iter()
                .chain([f.place, f.felt])
                .collect::<Vec<_>>()
        });
        std::iter::once(self.backing)
            .chain(self.squares)
            .chain(falling)
    }
}

/// The small note's square, with no stitches.
pub(super) fn note_picture(square: usize) -> Result<Arc<RenderImage>, image::ImageError> {
    let brush = Brush::new(Arc::new(Sheet::read()?));
    Ok(for_window(&brush.square(square, false, false, 120)))
}

impl Falling {
    /// The picture for a square this far up off the quilt.
    pub(super) fn turned_at(&self, height: f32) -> &Arc<RenderImage> {
        let last = self.turned.len() - 1;
        &self.turned[((height * last as f32).round() as usize).min(last)]
    }
}

// The share picture.

/// The share picture's own letters: Geist, as the website's, at two weights
/// and only the characters it uses.
static FONTS: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
    let mut db = usvg::fontdb::Database::new();
    db.load_font_data(include_bytes!("../../fonts/geist/Geist-Bold.ttf").to_vec());
    db.load_font_data(include_bytes!("../../fonts/geist/Geist-Medium.ttf").to_vec());
    Arc::new(db)
});

struct Words<'a> {
    text: &'a str,
    at: Spot,
    size: f32,
    weight: u32,
    spacing: f32,
    colour: u32,
    opacity: f32,
}

fn write_words(canvas: &mut Pixmap, words: &Words, at: Transform) {
    let escaped = words.text.replace('&', "&amp;").replace('<', "&lt;");
    let svg = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675"><text x="{}" y="{}" font-family="Geist" font-weight="{}" font-size="{}" letter-spacing="{}" fill="#{:06x}" fill-opacity="{}">{escaped}</text></svg>"##,
        words.at.0,
        words.at.1,
        words.weight,
        words.size,
        words.spacing,
        words.colour,
        words.opacity,
    );
    let options = usvg::Options {
        fontdb: FONTS.clone(),
        ..Default::default()
    };
    if let Ok(tree) = usvg::Tree::from_str(&svg, &options) {
        resvg::render(&tree, at, &mut canvas.as_mut());
    }
}

/// Where the quilt is in the share picture, and how wide a square and its
/// binding are.
const SHARE_QUILT: Spot = (66., 73.);
const SHARE_SQUARE: f32 = 132.;
const SHARE_BINDING: f32 = 17. / SHARE_SQUARE;

/// Draws frames of one share animation at one size.
pub(super) struct ShareArtist {
    share: Share,
    brush: Brush,
    scale: f32,
    /// The background and backing, then with every greyed-out place on it.
    ground: Pixmap,
    /// Squares lying still, as most are in most frames: each place greyed
    /// out, and the ones earned sewn on.
    grey: Vec<Pixmap>,
    sewn: HashMap<usize, Pixmap>,
    line: &'static str,
}

impl ShareArtist {
    /// `scale` 1 is 1200 by 675.
    pub(super) fn new(sheet: Arc<Sheet>, share: Share, scale: f32) -> Self {
        let (width, height) = SHARE_SIZE;
        let mut ground = blank(
            (width as f32 * scale) as u32,
            (height as f32 * scale) as u32,
        );
        let page = Transform::from_scale(scale, scale);
        let all = Rect::from_xywh(0., 0., width as f32, height as f32).map(PathBuilder::from_rect);
        let glow = RadialGradient::new(
            skia::Point::from_xy(360., 335.),
            skia::Point::from_xy(360., 335.),
            900.,
            vec![
                GradientStop::new(0., colour(0x2c5a33, 1.)),
                GradientStop::new(1., colour(0x0f2214, 1.)),
            ],
            SpreadMode::Pad,
            Transform::identity(),
        );
        if let Some(shader) = glow {
            let paint = Paint {
                shader,
                ..Default::default()
            };
            fill(&mut ground, all, &paint, page);
        }
        let quilt = quilt_at(scale);
        let under = shadow(1., 0.05, 200.);
        let across = (SIDE as f32 + 2. * SHARE_BINDING) * under.width;
        let middle = SIDE as f32 / 2.;
        fill_with(
            &mut ground,
            Rect::from_xywh(0., 0., 1., 1.).map(PathBuilder::from_rect),
            &under.picture,
            0.7,
            quilt
                .pre_translate(middle - across / 2., middle + 0.17 - across / 2.)
                .pre_scale(across, across),
        );
        let brush = Brush::new(sheet);
        draw_backing(&mut ground, &brush.sheet.linen, SHARE_BINDING, quilt);
        write_words(
            &mut ground,
            &Words {
                text: "threadbear.mikecann.app",
                at: (668., 600.),
                size: 20.,
                weight: 500,
                spacing: 0.,
                colour: 0x8fb189,
                opacity: 1.,
            },
            page,
        );
        let side = (SHARE_SQUARE * scale).round() as u32;
        let sewn = share
            .patches(share.length)
            .iter()
            .filter(|p| !p.grey)
            .map(|p| (p.square, brush.square(p.square, false, true, side)))
            .collect();
        let grey = (0..SQUARES)
            .map(|i| brush.square(i, true, false, side))
            .collect();
        ShareArtist {
            line: rules::line_for(share.threads),
            share,
            brush,
            scale,
            ground,
            grey,
            sewn,
        }
    }

    pub(super) fn frame(&self, t: f32) -> Pixmap {
        let mut canvas = self.ground.clone();
        let quilt = quilt_at(self.scale);
        for patch in self.share.patches(t) {
            let at_rest = (patch.size.0 - 1.).abs() < 0.001
                && patch.height == 0.
                && patch.glow <= 0.01
                && patch.opacity >= 1.;
            let still = if !at_rest {
                None
            } else if patch.grey {
                self.grey.get(patch.square)
            } else if patch.sewn >= 1. {
                self.sewn.get(&patch.square)
            } else {
                None
            };
            if let Some(square) = still {
                if !patch.grey {
                    self.brush.draw_shadow(&mut canvas, &patch, quilt);
                }
                let corner = |v: f32, from: f32| {
                    ((from + (v - 0.5) * SHARE_SQUARE) * self.scale).round() as i32
                };
                canvas.draw_pixmap(
                    corner(patch.at.0, SHARE_QUILT.0),
                    corner(patch.at.1, SHARE_QUILT.1),
                    square.as_ref(),
                    &skia::PixmapPaint::default(),
                    Transform::identity(),
                    None,
                );
                continue;
            }
            self.brush.draw(&mut canvas, &patch, quilt, true, t);
        }
        self.write(&mut canvas, t);
        let page = Transform::from_scale(self.scale, self.scale);
        for paper in self.share.paper(t) {
            let (w, h) = paper.size;
            fill(
                &mut canvas,
                Rect::from_xywh(-w / 2., -h / 2., w, h).map(PathBuilder::from_rect),
                &solid(paper.colour, paper.opacity),
                page.pre_translate(paper.at.0, paper.at.1)
                    .pre_concat(Transform::from_rotate(paper.turn.to_degrees())),
            );
        }
        canvas
    }

    fn write(&self, canvas: &mut Pixmap, t: f32) {
        let page = Transform::from_scale(self.scale, self.scale);
        let big = self.share.number_scale(t);
        let number = page.pre_translate(664., 300.).pre_scale(big, big);
        let white = |text, at, size, spacing| Words {
            text,
            at,
            size,
            weight: 700,
            spacing,
            colour: 0xffffff,
            opacity: 1.,
        };
        let count = rules::with_commas(self.share.count(t));
        write_words(canvas, &white(&count, (0., 0.), 122., -5.), number);
        write_words(canvas, &white("threads", (4., 62.), 54., -1.5), number);
        let opacity = self.share.line_opacity(t);
        if opacity > 0. {
            let line = Words {
                text: self.line,
                at: (668., 424.),
                size: 25.,
                weight: 500,
                spacing: 0.,
                colour: 0xcfe3c9,
                opacity,
            };
            write_words(canvas, &line, page);
        }
    }

    pub(super) fn for_window(&self, t: f32) -> Arc<RenderImage> {
        for_window(&self.frame(t))
    }

    /// Opaque, red first.
    fn picture(&self, t: f32) -> RgbaImage {
        straight(&self.frame(t), false)
    }

    pub(super) fn png(&self) -> Result<Vec<u8>, image::ImageError> {
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(self.picture(self.share.still_at()))
            .to_rgb8()
            .write_to(&mut out, image::ImageFormat::Png)?;
        Ok(out.into_inner())
    }
}

fn quilt_at(scale: f32) -> Transform {
    Transform::from_scale(scale, scale)
        .pre_translate(SHARE_QUILT.0, SHARE_QUILT.1)
        .pre_scale(SHARE_SQUARE, SHARE_SQUARE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn artist(scale: f32) -> ShareArtist {
        let sheet = Arc::new(Sheet::read().unwrap());
        ShareArtist::new(sheet, Share::new(&[0, 8, 1, 2], 5000), scale)
    }

    /// Writes stills to look at, with THREADBEAR_QUILT_SHOTS naming a folder.
    #[test]
    fn the_share_picture_has_the_number_and_the_quilt() {
        let artist = artist(2. / 3.);
        let start = artist.picture(0.);
        let end = artist.picture(artist.share.still_at());
        assert_eq!((end.width(), end.height()), (800, 450));
        assert!(end.pixels().all(|p| p.0[3] == 255));
        // White digits where the number goes, more of them than of the 0.
        let white = |picture: &RgbaImage| {
            (443..760)
                .flat_map(|x| (140..200).map(move |y| (x, y)))
                .filter(|(x, y)| picture.get_pixel(*x, *y).0[..3].iter().all(|c| *c > 240))
                .count()
        };
        assert!(
            white(&end) > white(&start) * 2,
            "{} {}",
            white(&end),
            white(&start)
        );
        // The first square starts grey and ends in colour.
        let coloured = |picture: &RgbaImage| {
            let at = SHARE_SQUARE * 2. / 3.;
            let (x0, y0) = (44u32, 49u32);
            (0..at as u32)
                .filter(|d| {
                    let [r, g, b, _] = picture.get_pixel(x0 + d, y0 + d).0;
                    r.abs_diff(g).max(g.abs_diff(b)) > 12
                })
                .count()
        };
        assert!(coloured(&end) > coloured(&start) + 20);
        if let Ok(dir) = std::env::var("THREADBEAR_QUILT_SHOTS") {
            for t in [0., 2.5, artist.share.done - 0.5, artist.share.still_at()] {
                let path = std::path::Path::new(&dir).join(format!("share-{t:.1}.png"));
                artist.picture(t).save(path).unwrap();
            }
        }
    }

    #[test]
    fn the_window_gets_every_square_and_the_one_dropping_in() {
        let sheet = Arc::new(Sheet::read().unwrap());
        let mut earned = [false; SQUARES];
        earned[2] = true;
        let sprites = Sprites::draw(&sheet, &earned, Some(2));
        assert_eq!(sprites.squares.len(), SQUARES);
        let falling = sprites.falling.as_ref().unwrap();
        assert!(Arc::ptr_eq(falling.turned_at(0.), &falling.turned[0]));
        assert!(Arc::ptr_eq(
            falling.turned_at(1.),
            &falling.turned[TURNS - 1]
        ));
        assert_eq!(sprites.all().count(), 1 + SQUARES + TURNS + 2);
        assert!(Sprites::draw(&sheet, &earned, None).falling.is_none());
    }
}
