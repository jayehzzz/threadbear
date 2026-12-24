//! The quilt: felt squares you earn as you go (docs/protocol/quilt.md). The
//! runner says which are earned (`quilt.get`); this has their names, what to
//! celebrate next, and every bit of the drawing's timing and geometry: the
//! new square being sewn on, the share animation and the confetti. The window
//! draws it with GPUI and the share picture with tiny-skia (`quilt/` in the
//! GPUI crate), both from here, so the two can't drift.
//!
//! All of it is a function of the seconds since it started, so a frame the
//! main thread misses is skipped rather than slowing it down. Mike picked the
//! quilt from three designs on 22 Dec 2026, then the numbers on the count
//! squares and the left-bar button that's only there for a new one.

use serde::Deserialize;
use serde_json::Value;
use std::f32::consts::{FRAC_PI_2, PI};

/// Squares along each side.
pub const SIDE: usize = 4;
pub const SQUARES: usize = SIDE * SIDE;
pub const TITLE: &str = "Quilt";

/// One square's picture and words. Its place in `DESIGNS` is its place on the
/// quilt and on the sheet of pictures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Design {
    pub id: &'static str,
    pub name: &'static str,
    pub how: &'static str,
}

const fn design(id: &'static str, name: &'static str, how: &'static str) -> Design {
    Design { id, name, how }
}

pub const DESIGNS: [Design; SQUARES] = [
    design(
        "threadbear.threads-100",
        "Getting the hang of it",
        "100 threads",
    ),
    design(
        "threadbear.threads-1000",
        "The bear needs a lie down",
        "1,000 threads",
    ),
    design("threadbear.threads-5000", "Moving out", "5,000 threads"),
    design("threadbear.threads-10000", "Lost count", "10,000 threads"),
    design(
        "threadbear.days-30",
        "Keep it lit",
        "A thread every day for 30 days",
    ),
    design(
        "threadbear.days-100",
        "King of the woods",
        "A thread every day for 100 days",
    ),
    design(
        "threadbear.day-100",
        "Busy paws",
        "Start 100 threads in a day",
    ),
    design(
        "threadbear.agents-5",
        "Full table",
        "Use five different agents",
    ),
    design("threadbear.night", "Night owl", "Start a thread at 3 am"),
    design(
        "threadbear.away",
        "Out of the den",
        "Reply away from your computer",
    ),
    design(
        "threadbear.month",
        "Long sleep",
        "Wake a thread after a month",
    ),
    design("threadbear.max", "Too hot", "Run a thread on max effort"),
    design(
        "threadbear.allowance",
        "All the honey",
        "Use up a week's allowance",
    ),
    design("threadbear.plugin", "Sew your own", "Make a plugin"),
    design(
        "threadbear.asleep",
        "Sleepwalker",
        "A thread finishes while you sleep",
    ),
    design("threadbear.inbox", "Swept the den", "Empty your inbox"),
];

/// The thread counts with a square, and where each is on the quilt.
const COUNTS: [(u64, usize); 4] = [(100, 0), (1000, 1), (5000, 2), (10_000, 3)];

/// Whether a square is a thread count, whose stitches are gold.
pub fn is_count(square: usize) -> bool {
    square < COUNTS.len()
}

/// The count a thread-count square stands for.
pub fn count_of(square: usize) -> Option<u64> {
    COUNTS.iter().find(|(_, i)| *i == square).map(|(n, _)| *n)
}

/// Whether a thread milestone (milestones.rs) has a square, which celebrates
/// it instead of the note.
pub fn has_square_for(tier: usize) -> bool {
    COUNTS.iter().any(|(n, _)| *n == tier as u64)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Progress {
    pub have: u64,
    pub of: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Square {
    /// When it was earned, as the runner wrote it. None is not yet.
    pub earned_at: Option<String>,
    pub shown: bool,
    pub seen: bool,
    pub progress: Option<Progress>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Stats {
    pub threads: u64,
    pub days_in_a_row: u64,
    pub most_in_a_day: u64,
    pub agents: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Quilt {
    pub squares: [Square; SQUARES],
    pub stats: Stats,
}

/// What's owed for a square nobody's been shown yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Moment {
    /// The whole window: a thousand threads and up.
    Celebration(usize),
    /// A note at the top.
    Note(usize),
}

impl Quilt {
    /// The runner's answer, or None while the experiment's off. A square this
    /// build doesn't know is skipped; one the runner doesn't is not earned.
    pub fn decode(v: &Value) -> Option<Self> {
        if v["on"] != true {
            return None;
        }
        let mut quilt = Quilt {
            stats: Stats::deserialize(&v["stats"]).unwrap_or_default(),
            ..Default::default()
        };
        for sent in v["squares"].as_array().into_iter().flatten() {
            let Some(i) = DESIGNS.iter().position(|d| sent["id"] == d.id) else {
                continue;
            };
            let number = |v: &Value| v.as_u64();
            quilt.squares[i] = Square {
                earned_at: sent["at"].as_str().map(str::to_owned),
                shown: sent["shownAt"].is_string(),
                seen: sent["seenAt"].is_string(),
                progress: number(&sent["progress"]["have"])
                    .zip(number(&sent["progress"]["of"]))
                    .map(|(have, of)| Progress { have, of }),
            };
        }
        Some(quilt)
    }

    pub fn is_earned(&self, square: usize) -> bool {
        self.squares[square].earned_at.is_some()
    }

    pub fn earned(&self) -> [bool; SQUARES] {
        std::array::from_fn(|i| self.is_earned(i))
    }

    pub fn earned_count(&self) -> usize {
        self.earned().into_iter().filter(|e| *e).count()
    }

    /// The earned squares, oldest first.
    pub fn in_order(&self) -> Vec<usize> {
        let mut all: Vec<usize> = (0..SQUARES).filter(|i| self.is_earned(*i)).collect();
        // Ones earned at once (the first look back) go along the quilt.
        all.sort_by(|a, b| {
            self.squares[*a]
                .earned_at
                .cmp(&self.squares[*b].earned_at)
                .then(a.cmp(b))
        });
        all
    }

    /// Earned squares not looked at yet: what lights the left-bar button.
    pub fn unseen(&self) -> Vec<usize> {
        self.in_order()
            .into_iter()
            .filter(|i| !self.squares[*i].seen)
            .collect()
    }

    /// What a finished celebration counts as looked at. A square earned since
    /// that hasn't had its note yet still gets it, once the window's closed.
    pub fn seen_celebrating(&self) -> Vec<usize> {
        let mut seen = self.unseen();
        seen.retain(|i| self.squares[*i].shown);
        seen
    }

    /// The next thing to show: a celebration before any note, else the oldest.
    pub fn next_moment(&self) -> Option<Moment> {
        let owed: Vec<usize> = self
            .in_order()
            .into_iter()
            .filter(|i| !self.squares[*i].shown)
            .collect();
        let big = |i: &usize| count_of(*i).is_some_and(|n| n >= 1000);
        owed.iter()
            .rev()
            .find(|i| big(i))
            .map(|i| Moment::Celebration(*i))
            .or_else(|| owed.first().map(|i| Moment::Note(*i)))
    }
}

/// 5000 as "5,000".
pub fn with_commas(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// The bear's line for a number of threads, whatever it is.
pub fn line_for(threads: u64) -> &'static str {
    let threads = threads as usize;
    crate::milestones::line(if threads < 1000 {
        100
    } else {
        threads / 1000 * 1000
    })
}

// Easing.

pub fn along(t: f32, from: f32, to: f32) -> f32 {
    ((t - from) / (to - from)).clamp(0., 1.)
}
fn smooth(x: f32) -> f32 {
    x * x * (3. - 2. * x)
}
fn settle(x: f32) -> f32 {
    1. - (1. - x).powi(3)
}
/// Past the end and back.
fn overshoot(x: f32) -> f32 {
    1. + 2.4 * (x - 1.).powi(3) + 1.4 * (x - 1.).powi(2)
}
fn mix(a: f32, b: f32, x: f32) -> f32 {
    a + (b - a) * x
}
/// A knock at 0 that rings and dies away.
fn ring(t: f32, size: f32, speed: f32, fade: f32) -> f32 {
    if t > 0. {
        size * (t * speed).sin() * (-t * fade).exp()
    } else {
        0.
    }
}

// Stitches and the needle, on a square one unit wide.

/// How far in from the edge the stitches run.
pub const INSET: f32 = 0.055;
pub const STITCH_WIDTH: f32 = 0.018;

pub type Spot = (f32, f32);

/// `along` a side (0 to 1 between its corners) of the stitches' square.
fn on_side(side: usize, along: f32) -> Spot {
    let a = INSET + along * (1. - 2. * INSET);
    match side % 4 {
        0 => (a, INSET),
        1 => (1. - INSET, a),
        2 => (1. - a, 1. - INSET),
        _ => (INSET, 1. - a),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stitch {
    pub from: Spot,
    pub to: Spot,
    pub width: f32,
    /// Every other one is a shade darker.
    pub dark: bool,
}

/// The stitches of a square sewn `sewn` of the way round (0 to 1), with `per`
/// to a side. One just sewn is fatter and settles.
pub fn stitches(sewn: f32, per: usize) -> Vec<Stitch> {
    let done = sewn.clamp(0., 1.) * (per * 4) as f32;
    (0..done.ceil() as usize)
        .map(|i| {
            let start = ((i % per) as f32 + 0.2) / per as f32;
            let sewn = (done - i as f32).min(1.);
            let side = i / per;
            Stitch {
                from: on_side(side, start),
                to: on_side(side, start + 0.62 * sewn / per as f32),
                width: STITCH_WIDTH * (1. + 0.55 * (-(done - i as f32) * 0.9).exp()),
                dark: side % 2 == 1,
            }
        })
        .collect()
}

/// Stitches along each side of a big square.
pub const PER_SIDE: usize = 9;

/// Where the needle is: its point, the way it's heading (radians), how much
/// of the point is down in the felt (of its length), and the thread from the
/// last stitch to its eye, a cubic curve.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Needle {
    pub point: Spot,
    pub heading: f32,
    pub hidden: f32,
    pub lift: f32,
    pub thread: [Spot; 4],
}

pub const NEEDLE_LENGTH: f32 = 0.8;

/// It hops a stitch at a time: dips into the felt, comes up and pulls its
/// thread after it.
pub fn needle(sewn: f32, t: f32) -> Needle {
    let edge = |p: f32| {
        let d = p.clamp(0., 0.9999) * 4.;
        let side = d as usize;
        (on_side(side, d.fract()), side)
    };
    let n = sewn * (PER_SIDE * 4) as f32;
    let lift = (n.fract() * PI).sin();
    let ahead = (sewn + 0.004).min(0.9999);
    let ((x, y), side) = edge(ahead);
    let last = edge((n.floor() - 0.18) / (PER_SIDE * 4) as f32).0;
    // Round a corner it swings rather than snaps.
    let corner = (ahead * 4.).fract();
    let turned = if side > 0 && corner < 0.09 {
        smooth(corner / 0.09)
    } else {
        1.
    };
    let heading = (side as f32 - (1. - turned)) * FRAC_PI_2 - 0.42 + 0.2 * lift;
    let (dx, dy) = (heading.cos(), heading.sin());
    let y = y - lift * 0.05;
    let reach = NEEDLE_LENGTH * 0.9;
    let eye = (x - dx * reach, y - dy * reach);
    let sag = 0.27 + 0.06 * (t * 11.).sin();
    Needle {
        point: (x, y),
        heading,
        hidden: (1. - lift) * 0.16,
        lift,
        thread: [
            last,
            (last.0 - dx * 0.12, last.1 + sag),
            (eye.0 - dx * 0.35, eye.1 - dy * 0.35 + sag),
            eye,
        ],
    }
}

/// A filled shape, on a square one unit wide.
#[derive(Clone, Debug, PartialEq)]
pub struct Shape {
    pub points: Vec<Spot>,
    pub colour: u32,
    pub opacity: f32,
}

impl Needle {
    /// What's drawn of it, its shadow first: a tapered steel body, lit along
    /// one side, with an eye. Shapes rather than a picture, as GPUI can't
    /// turn a picture.
    pub fn shapes(&self) -> Vec<Shape> {
        const AROUND: usize = 28;
        // How far back from its point the felt hides, and half its width at
        // each distance back, as parts of its length.
        let from = self.hidden;
        let half = |u: f32| {
            const WIDTH: [(f32, f32); 6] = [
                (0., 0.004),
                (0.1, 0.02),
                (0.3, 0.038),
                (0.6, 0.058),
                (0.8, 0.078),
                (0.92, 0.09),
            ];
            if u >= 0.92 {
                let q = (u - 0.92) / 0.08;
                return 0.09 * (1. - q * q).max(0.).sqrt();
            }
            WIDTH
                .windows(2)
                .find(|w| u <= w[1].0)
                .map_or(0.09, |w| mix(w[0].1, w[1].1, along(u, w[0].0, w[1].0)))
        };
        let (sin, cos) = self.heading.sin_cos();
        // `u` back from the point, `v` across it.
        let spot = |u: f32, v: f32| {
            let (dx, dy) = (-u * NEEDLE_LENGTH, v * NEEDLE_LENGTH);
            (
                self.point.0 + dx * cos - dy * sin,
                self.point.1 + dx * sin + dy * cos,
            )
        };
        // Between two lines along it, each a part of its half width.
        let strip = |a: f32, b: f32, from: f32, to: f32, more: f32| {
            let steps = || (0..=AROUND).map(move |i| mix(from, to, i as f32 / AROUND as f32));
            steps()
                .map(|u| spot(u, half(u) * a - more))
                .chain(steps().rev().map(|u| spot(u, half(u) * b + more)))
                .collect::<Vec<_>>()
        };
        let eye = |grow: f32| {
            (0..AROUND)
                .map(|i| {
                    let (s, c) = (i as f32 / AROUND as f32 * 2. * PI).sin_cos();
                    // Narrower towards the point.
                    spot(0.875 + c * (0.075 + grow), s * (0.034 + 0.012 * c + grow))
                })
                .collect::<Vec<_>>()
        };
        let body = strip(-1., 1., from, 1., 0.007);
        let (down, right) = (0.07 * (0.5 + self.lift), 0.03);
        let shape = |points, colour, opacity| Shape {
            points,
            colour,
            opacity,
        };
        vec![
            shape(
                body.iter().map(|(x, y)| (x + right, y + down)).collect(),
                0x000000,
                0.32,
            ),
            shape(body, 0x2b2725, 1.),
            shape(strip(-1., 1., from, 1., 0.), 0xb7b1ac, 1.),
            shape(strip(0.45, 1., from, 0.995, 0.), 0x7f7874, 1.),
            shape(strip(-0.7, -0.2, from, 0.97, 0.), 0xf6f4f1, 1.),
            shape(eye(0.007), 0x2b2725, 1.),
            shape(eye(0.), 0x120d0b, 0.75),
        ]
    }
}

/// How a square is drawn just now, in quilt units (the quilt is 4 across).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Patch {
    pub square: usize,
    /// Its middle.
    pub at: Spot,
    /// How wide and tall, 1 being its place on the quilt.
    pub size: Spot,
    /// Radians.
    pub turn: f32,
    /// How far off the quilt, 0 (on it) to 1: its shadow.
    pub height: f32,
    pub opacity: f32,
    /// How far round it's sewn, 0 to 1.
    pub sewn: f32,
    pub needle: bool,
    /// A wash of warm white as the thread pulls tight.
    pub glow: f32,
    /// A greyed-out place for one not earned.
    pub grey: bool,
}

impl Patch {
    fn sewn_on(square: usize, scale: f32) -> Self {
        let (col, row) = place(square);
        Patch {
            square,
            at: (col + 0.5, row + 0.5),
            size: (scale, scale),
            turn: 0.,
            height: 0.,
            opacity: 1.,
            sewn: 1.,
            needle: false,
            glow: 0.,
            grey: false,
        }
    }
    fn missing(square: usize, scale: f32) -> Self {
        Patch {
            sewn: 0.,
            grey: true,
            ..Self::sewn_on(square, scale)
        }
    }
}

/// A square's column and row.
pub fn place(square: usize) -> Spot {
    ((square % SIDE) as f32, (square / SIDE) as f32)
}

fn squares_apart(a: usize, b: usize) -> f32 {
    let ((ax, ay), (bx, by)) = (place(a), place(b));
    (ax - bx).hypot(ay - by)
}

/// The quilt as it hangs, with `lifted` (0 to 1 each) for the one pointed at.
pub fn hanging(earned: &[bool; SQUARES], lifted: &[f32; SQUARES]) -> Vec<Patch> {
    let mut all: Vec<Patch> = (0..SQUARES)
        .map(|i| {
            let up = lifted[i];
            if earned[i] {
                Patch {
                    height: up * 0.18,
                    ..Patch::sewn_on(i, 1. + up * 0.09)
                }
            } else {
                Patch::missing(i, 1. + up * 0.05)
            }
        })
        .collect();
    in_drawing_order(&mut all);
    all
}

/// The grey places first, then the quilt, then anything up off it.
fn in_drawing_order(all: &mut [Patch]) {
    let up =
        |p: &Patch| p.height + if p.needle { 1. } else { 0. } + if p.grey { 0. } else { 0.001 };
    all.sort_by(|a, b| up(a).total_cmp(&up(b)));
}

/// The celebration's beats, in seconds: the new square drops in, lands, is
/// sewn on, and pulls tight.
pub mod beat {
    pub const DROP: f32 = 0.55;
    pub const LAND: f32 = 1.12;
    pub const SEW: f32 = 1.3;
    pub const TIGHT: f32 = 3.75;
    /// Everything has stopped moving, confetti aside.
    pub const END: f32 = 5.6;
}

/// Where the view is: drawn at `scale`, with this spot of the quilt (from its
/// middle, in squares) at this offset from the middle of its place.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Camera {
    pub scale: f32,
    pub offset: Spot,
    pub opacity: f32,
}

impl Camera {
    pub const STILL: Camera = Camera {
        scale: 1.,
        offset: (0., 0.),
        opacity: 1.,
    };
    /// Where a spot on the quilt (4 across) lands, from the middle of its
    /// place, in squares.
    pub fn place(&self, (x, y): Spot) -> Spot {
        let half = SIDE as f32 / 2.;
        (
            self.offset.0 + (x - half) * self.scale,
            self.offset.1 + (y - half) * self.scale,
        )
    }
}

/// Pushes in on the new square to be sewn and springs back as it's pulled.
pub fn camera(t: f32, new: usize) -> Camera {
    let opened = overshoot(along(t, 0., 0.42));
    let open = mix(0.9, 1., opened);
    let pulled = t - beat::TIGHT;
    let back = if pulled > -0.02 {
        let q = pulled + 0.02;
        1. - (-q * 8.).exp() * (q * 6.5).cos()
    } else {
        0.
    };
    let near = smooth(along(t, beat::LAND - 0.05, beat::SEW + 0.35)) * (1. - back);
    let (col, row) = place(new);
    let half = SIDE as f32 / 2.;
    let (cx, cy) = (col + 0.5 - half, row + 0.5 - half);
    let scale = 1. + near * 1.15;
    // The knock through the whole quilt as the thread pulls tight.
    let knock = ring(pulled, 0.018, 26., 5.);
    Camera {
        scale: open * scale,
        offset: (
            open * (near * 0.786 - cx * near * scale) + knock,
            open * (near * 0.143 - cy * near * scale),
        ),
        opacity: along(t, 0., 0.2),
    }
}

/// How far round it's sewn: two slow stitches, then away.
fn sewing(t: f32) -> f32 {
    let x = along(t, beat::SEW, beat::TIGHT - 0.12);
    if x >= 1. {
        1.
    } else if x < 0.12 {
        x * 0.55
    } else {
        let q = (x - 0.12) / 0.88;
        mix(0.066, 1., q * (1.18 - 0.18 * q))
    }
}

/// The quilt `t` seconds into celebrating `new`.
pub fn celebration(t: f32, new: usize, earned: &[bool; SQUARES]) -> Vec<Patch> {
    let mut all = Vec::with_capacity(SQUARES + 1);
    for (i, earned) in earned.iter().enumerate() {
        if i == new {
            continue;
        }
        // The knock spreads out from it.
        let far = squares_apart(i, new);
        let soft = 1. + far * 0.25;
        let scale = 1.
            + ring(t - beat::LAND - far * 0.07, -0.05, 17., 6.5) / soft
            + ring(t - beat::TIGHT - far * 0.07, 0.085, 17., 6.5) / soft;
        all.push(if *earned {
            Patch::sewn_on(i, scale)
        } else {
            Patch::missing(i, scale)
        });
    }
    if t < beat::LAND {
        all.push(Patch::missing(new, 1.));
    }
    if t >= beat::DROP {
        let fall = settle(along(t, beat::DROP, beat::LAND));
        let landed = t - beat::LAND;
        let squash = ring(landed, 0.13, 24., 9.);
        let pulled = t - beat::TIGHT;
        let pull = if pulled < 0. {
            1. - 0.09 * smooth(along(t, beat::TIGHT - 0.16, beat::TIGHT))
        } else {
            1. + ring(pulled, 0.16, 15., 5.) - 0.09 * (-pulled * 30.).exp()
        };
        let grown = pull * (1. + (1. - fall) * 0.35);
        let (col, row) = place(new);
        all.push(Patch {
            square: new,
            at: (
                col + 0.5 + mix(4., 0., fall),
                row + 0.5 + mix(1.36, 0., fall) - (fall * PI).sin() * 0.79,
            ),
            size: (grown * (1. + squash), grown * (1. - squash)),
            turn: mix(0.7, 0., fall),
            height: 1. - fall,
            opacity: 1.,
            sewn: if t > beat::SEW { sewing(t) } else { 0. },
            needle: t > beat::SEW && t < beat::TIGHT - 0.12,
            glow: if pulled > 0. {
                0.55 * (-pulled * 6.).exp()
            } else {
                0.
            },
            grey: false,
        });
    }
    in_drawing_order(&mut all);
    all
}

/// A small seeded random (as confetti.rs's), so a thing is the same every
/// frame it's drawn.
struct Random(u64);

impl Random {
    fn new(seed: u64) -> Self {
        Random(seed % 2_147_483_646 + 1)
    }
    fn between(&mut self, a: f32, b: f32) -> f32 {
        self.0 = self.0 * 16_807 % 2_147_483_647;
        a + self.0 as f32 / 2_147_483_647. * (b - a)
    }
}

/// A round bit of something, in quilt units.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fluff {
    pub at: Spot,
    pub radius: f32,
    pub colour: u32,
    pub opacity: f32,
}

/// Felt knocked loose as the square lands.
pub fn fluff(t: f32, new: usize) -> Vec<Fluff> {
    let q = t - beat::LAND;
    if !(0. ..0.8).contains(&q) {
        return Vec::new();
    }
    let (col, row) = place(new);
    let mut r = Random::new(11);
    let out = 1. - (-q * 5.).exp();
    (0..22)
        .map(|i| {
            let angle = i as f32 / 22. * 2. * PI + r.between(-0.1, 0.1);
            let reach = 0.5 + r.between(0.43, 1.21) * out * 0.6;
            Fluff {
                at: (
                    col + 0.5 + angle.cos() * reach,
                    row + 0.5 + angle.sin() * reach + q * q * 0.5,
                ),
                radius: r.between(0.014, 0.036) * (1. - q * 0.6),
                colour: [0x2f5e45, 0x8c3a2e, 0xe9dcb8][i % 3],
                opacity: (1. - q / 0.8) * 0.9,
            }
        })
        .collect()
}

/// A burst of paper: from where, which way (degrees, 90 is up), how wide a
/// fan, how many and how fast (points a second).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cannon {
    pub from: Spot,
    pub aim: f32,
    pub fan: f32,
    pub count: usize,
    pub speed: f32,
    /// Seconds after the thread pulls tight.
    pub delay: f32,
}

/// The celebration's: one from the square, then one from each corner of a
/// window this size.
pub fn cannons(square: Spot, (width, height): Spot) -> [Cannon; 3] {
    let corner = |x: f32, aim: f32| Cannon {
        from: (x, height),
        aim,
        fan: 17.,
        count: 120,
        speed: 1750. * (height / 820.).sqrt(),
        delay: 0.3,
    };
    [
        Cannon {
            from: square,
            aim: 90.,
            fan: 150.,
            count: 130,
            speed: 900.,
            delay: 0.12,
        },
        corner(0., 62.),
        corner(width, 118.),
    ]
}

/// How long paper's in the air.
pub const PAPER: f32 = 5.5;

/// A bit of paper: `size` already has its tumble in it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Paper {
    pub at: Spot,
    pub size: Spot,
    pub turn: f32,
    pub colour: u32,
    pub round: bool,
    pub opacity: f32,
}

/// A cannon's paper `t` seconds after it goes off. It slows in the air, then
/// flutters down.
pub fn paper(cannon: &Cannon, seed: u64, t: f32) -> Vec<Paper> {
    const DRAG: f32 = 1.5;
    const FALL: f32 = 620. / DRAG;
    if !(0. ..PAPER).contains(&t) {
        return Vec::new();
    }
    let mut r = Random::new(seed);
    let slowed = (1. - (-DRAG * t).exp()) / DRAG;
    (0..cannon.count)
        .filter_map(|i| {
            let aim = (cannon.aim + r.between(-cannon.fan, cannon.fan)).to_radians();
            let speed = cannon.speed * r.between(0.35, 1.);
            let (w, h) = (r.between(6., 11.), r.between(9., 17.));
            let (turn, spin) = (r.between(0., 6.), r.between(-7., 7.));
            let (phase, tumble) = (r.between(0., 6.), r.between(5., 12.));
            let life = r.between(3.2, PAPER);
            let left = life - t;
            if left <= 0. {
                return None;
            }
            let round = i % 5 == 0;
            let sway = ((phase).cos() - (t * 3. + phase).cos()) * 22. / 3.;
            Some(Paper {
                at: (
                    cannon.from.0 + aim.cos() * speed * slowed + sway,
                    cannon.from.1 + (-aim.sin() * speed - FALL) * slowed + FALL * t,
                ),
                size: if round {
                    (w, w)
                } else {
                    (w, h * (t * tumble + phase).cos().abs().max(0.06))
                },
                turn: turn + spin * t,
                colour: crate::confetti::COLOURS[i % crate::confetti::COLOURS.len()],
                round,
                opacity: (left * 2.).min(1.),
            })
        })
        .collect()
}

/// The share animation: every square starts grey, the ones earned go on one
/// by one as the count climbs, and the last pulls tight on the number.
#[derive(Clone, Debug, PartialEq)]
pub struct Share {
    /// Each square's start and how long it takes, by its place on the quilt.
    sewing: [Option<(f32, f32)>; SQUARES],
    last: Option<usize>,
    /// The count at these times, straight lines between.
    climb: Vec<(f32, f32)>,
    /// When the last one pulls tight.
    pub done: f32,
    pub length: f32,
    pub threads: u64,
}

pub const SHARE_SIZE: (u32, u32) = (1200, 675);

impl Share {
    /// `order` is the earned squares in the order to sew them, the one to
    /// finish on last.
    pub fn new(order: &[usize], threads: u64) -> Self {
        let mut sewing = [None; SQUARES];
        let mut t = 0.7;
        let mut climb = vec![(0., 0.)];
        let final_count = threads as f32;
        // Quicker as they go, then a slow last one.
        let pace = order.len().saturating_sub(2).max(1) as f32;
        for (n, square) in order.iter().enumerate() {
            let q = n as f32 / pace;
            let is_last = n + 1 == order.len();
            if is_last {
                t += 0.25;
            }
            let takes = if is_last { 1.25 } else { mix(0.62, 0.4, q) };
            sewing[*square] = Some((t, takes));
            if is_last {
                climb.push((t, (final_count - 1.).max(0.)));
            } else if let Some(count) = count_of(*square) {
                climb.push((t + 0.4, count as f32));
            }
            t += if is_last { takes } else { mix(0.36, 0.2, q) };
        }
        climb.push((t - 0.02, (final_count - 1.).max(0.)));
        climb.push((t, final_count));
        // It only ever goes up, and never past the end.
        let mut high = 0f32;
        for (_, count) in &mut climb {
            high = high.max(count.min(final_count));
            *count = high;
        }
        Share {
            sewing,
            last: order.last().copied(),
            climb,
            done: t,
            length: t + 3.1,
            threads,
        }
    }

    /// The order for sharing: as earned, with `last` (the one being
    /// celebrated) moved to the end.
    pub fn order(quilt: &Quilt, last: Option<usize>) -> Vec<usize> {
        let mut order = quilt.in_order();
        if let Some(last) = last.filter(|l| order.contains(l)) {
            order.retain(|i| *i != last);
            order.push(last);
        }
        order
    }

    /// The moment a still picture is of: finished, its paper in the air.
    pub fn still_at(&self) -> f32 {
        self.done + 0.75
    }

    pub fn count(&self, t: f32) -> u64 {
        for pair in self.climb.windows(2) {
            let ((from, a), (to, b)) = (pair[0], pair[1]);
            if t < to {
                return mix(a, b, along(t, from, to)).round() as u64;
            }
        }
        self.threads
    }

    /// How big the number is drawn: it jumps as the last one pulls tight.
    pub fn number_scale(&self, t: f32) -> f32 {
        1. + ring(t - self.done, 0.13, 14., 6.)
    }

    /// The bear's line, once it's done.
    pub fn line_opacity(&self, t: f32) -> f32 {
        along(t - self.done, 0.15, 0.45)
    }

    pub fn patches(&self, t: f32) -> Vec<Patch> {
        let after = t - self.done;
        let mut all = Vec::with_capacity(SQUARES + 1);
        for (i, sewing) in self.sewing.iter().enumerate() {
            let far = self.last.map_or(0., |l| squares_apart(i, l));
            let scale = 1. + ring(after - far * 0.07, 0.08, 17., 6.);
            let Some((start, takes)) = *sewing else {
                all.push(Patch::missing(i, scale));
                continue;
            };
            let landed = t - start - 0.2;
            if landed <= 0. {
                all.push(Patch::missing(i, scale));
            }
            if t <= start {
                continue;
            }
            let is_last = self.last == Some(i);
            let up = 1. - settle(along(t, start, start + 0.2));
            let high = up * if is_last { 1. } else { 0.6 };
            let size = scale * (1. + ring(landed, 0.09, 20., 8.)) * (1. + high * 0.35);
            let (col, row) = place(i);
            let sewn = along(t, start + 0.22, start + takes);
            all.push(Patch {
                square: i,
                at: (
                    col + 0.5,
                    row + 0.5 - up * if is_last { 0.91 } else { 0.35 },
                ),
                size: (size, size),
                turn: up * if i % 2 == 1 { 0.3 } else { -0.3 },
                height: high,
                opacity: along(t, start, start + 0.067),
                sewn,
                needle: is_last && sewn > 0. && sewn < 1.,
                glow: if landed > 0. {
                    0.35 * (-landed * 9.).exp()
                } else {
                    0.
                },
                grey: false,
            });
        }
        in_drawing_order(&mut all);
        all
    }

    /// The paper from the picture's two bottom corners, in its own pixels.
    pub fn paper(&self, t: f32) -> Vec<Paper> {
        const DRAG: f32 = 1.5;
        let after = t - self.done;
        if !(0. ..3.).contains(&after) {
            return Vec::new();
        }
        let mut r = Random::new(self.threads + 5);
        let slowed = (1. - (-DRAG * after).exp()) / DRAG;
        let (width, height) = (SHARE_SIZE.0 as f32, SHARE_SIZE.1 as f32);
        (0..110)
            .map(|i| {
                let left = i % 2 == 0;
                let aim = if left { 58. } else { 122. };
                let aim: f32 = (aim + r.between(-20., 20.)).to_radians();
                let speed = r.between(500., 1350.);
                let (w, h) = (r.between(6., 12.), r.between(9., 17.));
                let (turn, tumble) = (r.between(0., 6.), r.between(5., 11.));
                Paper {
                    at: (
                        if left { 0. } else { width } + aim.cos() * speed * slowed,
                        height + 25. - aim.sin() * speed * 1.25 * slowed + 300. * after * after,
                    ),
                    size: (w, h * (after * tumble).cos().abs().max(0.06)),
                    turn: turn + after * 3.,
                    colour: crate::confetti::COLOURS[i % crate::confetti::COLOURS.len()],
                    round: false,
                    opacity: ((2.9 - after) * 1.5).clamp(0., 1.),
                }
            })
            .collect()
    }
}

/// How big the heading beside the quilt is drawn, `t` seconds after it comes
/// up: a jump and back.
pub fn heading_scale(t: f32) -> f32 {
    1. + ring(t, 0.2, 9., 7.)
}

/// How far in a line beside the quilt is, the `nth` of them: past 1 and back.
pub fn line_in(t: f32, nth: usize) -> f32 {
    overshoot(along(t - nth as f32 * 0.08, 0., 0.45))
}

/// The small note's square: sewn as it drops in, with a hop at the end. How
/// far round, and how big.
pub fn note_square(t: f32) -> (f32, f32) {
    const DONE: f32 = 1.35;
    (along(t, 0.45, DONE), 1. + ring(t - DONE, 0.14, 18., 7.))
}
/// When the note's square has stopped moving.
pub const NOTE_STILL: f32 = 2.4;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mikes() -> Quilt {
        let at = |id: &str, n: u8| {
            json!({ "id": format!("threadbear.{id}"),
                "at": format!("2026-12-{n:02}T00:00:00Z"), "shownAt": "x", "seenAt": "x" })
        };
        Quilt::decode(&json!({
            "on": true,
            "squares": [
                at("threads-100", 1), at("threads-1000", 4),
                { "id": "threadbear.threads-5000", "at": "2026-12-22T00:00:00Z" },
                { "id": "threadbear.threads-10000", "progress": { "have": 5000, "of": 10000 } },
                at("night", 2),
                { "id": "someone.elses", "at": "2026-12-01T00:00:00Z" },
            ],
            "stats": { "threads": 5000, "daysInARow": 58, "mostInADay": 120, "agents": 5 },
        }))
        .unwrap()
    }

    #[test]
    fn it_reads_what_the_runner_sends_and_skips_what_it_doesnt_know() {
        let quilt = mikes();
        assert_eq!(quilt.earned_count(), 4);
        assert_eq!(quilt.in_order(), vec![0, 8, 1, 2]);
        assert_eq!(quilt.unseen(), vec![2]);
        assert_eq!(
            quilt.squares[3].progress,
            Some(Progress {
                have: 5000,
                of: 10000
            })
        );
        assert_eq!(quilt.stats.days_in_a_row, 58);
        assert_eq!(Quilt::decode(&json!({ "on": false })), None);
        assert_eq!(Quilt::decode(&json!(null)), None);
        // Nothing sent for the rest: not earned.
        assert!(Quilt::decode(&json!({ "on": true }))
            .unwrap()
            .in_order()
            .is_empty());
    }

    #[test]
    fn a_thousand_threads_gets_the_window_and_the_rest_a_note() {
        let mut quilt = mikes();
        assert_eq!(quilt.next_moment(), Some(Moment::Celebration(2)));
        quilt.squares[2].shown = true;
        assert_eq!(quilt.next_moment(), None);
        quilt.squares[8].shown = false;
        quilt.squares[0].shown = false;
        assert_eq!(quilt.next_moment(), Some(Moment::Note(0)));
        quilt.squares[2].shown = false;
        assert_eq!(quilt.next_moment(), Some(Moment::Celebration(2)));
        // A celebration doesn't use up the note of one earned overnight.
        quilt.squares[2].shown = true;
        quilt.squares[8].seen = false;
        assert_eq!(quilt.seen_celebrating(), vec![2]);
        assert!(has_square_for(5000) && !has_square_for(6000));
    }

    #[test]
    fn numbers_and_lines_read_right() {
        assert_eq!(with_commas(100), "100");
        assert_eq!(with_commas(5000), "5,000");
        assert_eq!(with_commas(1_234_567), "1,234,567");
        assert_eq!(line_for(12), line_for(900));
        assert_eq!(line_for(5400), "The bear's thinking of moving out");
    }

    #[test]
    fn the_celebration_ends_as_the_quilt_hangs() {
        let mut earned = mikes().earned();
        earned[2] = true;
        let still = hanging(&earned, &[0.; SQUARES]);
        let end = celebration(beat::END, 2, &earned);
        assert_eq!(end.len(), still.len());
        for a in &still {
            let b = end.iter().find(|b| b.square == a.square).unwrap();
            assert!((a.size.0 - b.size.0).abs() < 0.002, "{a:?} {b:?}");
            assert!((a.at.0 - b.at.0).abs() < 0.001 && (a.at.1 - b.at.1).abs() < 0.001);
            assert_eq!((a.sewn, a.grey), (b.sewn, b.grey));
        }
        let view = camera(beat::END, 2);
        assert!((view.scale - 1.).abs() < 0.002);
        assert!(view.offset.0.abs() < 0.002 && view.offset.1.abs() < 0.002);
    }

    #[test]
    fn the_new_square_waits_drops_and_is_drawn_over_the_rest() {
        let earned = [true; SQUARES];
        let new = |t: f32| {
            celebration(t, 2, &earned)
                .into_iter()
                .filter(|p| p.square == 2)
                .collect::<Vec<_>>()
        };
        assert!(new(0.2).iter().all(|p| p.grey));
        assert_eq!(new(0.8).len(), 2);
        assert_eq!(new(2.).len(), 1);
        let sewing = celebration(2., 2, &earned);
        assert!(sewing.last().unwrap().needle);
        // It only ever gets further round, and gets there.
        let mut last = 0.;
        for step in 0..60 {
            let sewn = new(beat::SEW + step as f32 * 0.05)[0].sewn;
            assert!(sewn >= last);
            last = sewn;
        }
        assert_eq!(last, 1.);
    }

    #[test]
    fn the_view_is_on_the_new_square_while_its_sewn() {
        for new in [0, 1, 2, 3, 13] {
            let view = camera(2.5, new);
            let (col, row) = place(new);
            let (x, y) = view.place((col + 0.5, row + 0.5));
            assert!(view.scale > 2.1);
            assert!((x - 0.786).abs() < 0.01 && (y - 0.143).abs() < 0.01);
        }
    }

    #[test]
    fn stitches_go_all_the_way_round_inside_the_edge() {
        assert!(stitches(0., PER_SIDE).is_empty());
        let all = stitches(1., PER_SIDE);
        assert_eq!(all.len(), PER_SIDE * 4);
        for s in &all {
            for v in [s.from.0, s.from.1, s.to.0, s.to.1] {
                assert!((INSET - 0.001..=1. - INSET + 0.001).contains(&v));
            }
        }
        // Clockwise from the top left.
        assert_eq!(all[0].from.1, INSET);
        assert!(all[0].to.0 > all[0].from.0);
        assert!(all[PER_SIDE].to.1 > all[PER_SIDE].from.1);
    }

    #[test]
    fn the_needle_never_jumps() {
        let mut last = needle(0.0, 0.);
        for i in 1..=2000 {
            let now = needle(i as f32 / 2000., 0.);
            let moved = (now.point.0 - last.point.0).hypot(now.point.1 - last.point.1);
            assert!(moved < 0.02, "at {i}: {moved}");
            assert!((now.heading - last.heading).abs() < 0.1, "at {i}");
            last = now;
        }
    }

    #[test]
    fn the_needle_is_drawn_from_its_point_back() {
        let at = needle(0.3, 0.);
        let shapes = at.shapes();
        assert_eq!(shapes.len(), 7);
        for (x, y) in shapes.iter().flat_map(|s| &s.points) {
            assert!(x.is_finite() && y.is_finite());
            let far = (x - at.point.0).hypot(y - at.point.1);
            assert!(far < NEEDLE_LENGTH * 1.15, "{far}");
        }
    }

    #[test]
    fn sharing_starts_grey_and_counts_up_to_the_number() {
        let quilt = mikes();
        let order = Share::order(&quilt, Some(1));
        assert_eq!(order, vec![0, 8, 2, 1]);
        let share = Share::new(&Share::order(&quilt, Some(2)), 5000);
        assert!(share.patches(0.).iter().all(|p| p.grey));
        assert_eq!(share.count(0.), 0);
        assert_eq!(share.count(share.done), 5000);
        assert!(share.count(share.done - 0.05) < 5000);
        let mut last = 0;
        for i in 0..200 {
            let now = share.count(i as f32 / 200. * share.length);
            assert!(now >= last);
            last = now;
        }
        let end = share.patches(share.length);
        assert_eq!(end.iter().filter(|p| !p.grey).count(), 4);
        assert_eq!(end.len(), SQUARES);
        assert!(!share.paper(share.still_at()).is_empty());
        assert!(share.paper(share.length).is_empty());
    }

    #[test]
    fn sharing_copes_with_one_square_or_a_full_quilt() {
        for order in [vec![8], (0..SQUARES).collect::<Vec<_>>()] {
            // Fewer threads than a count square says still only climbs to it.
            let share = Share::new(&order, 40);
            assert_eq!(share.count(share.length), 40);
            assert!((0..100).all(|i| share.count(i as f32 / 10.) <= 40));
            assert!(share.length < 11.);
        }
    }

    #[test]
    fn paper_goes_up_first_and_is_gone_by_the_end() {
        let cannon = cannons((400., 300.), (1280., 820.))[1];
        let early = paper(&cannon, 3, 0.3);
        assert_eq!(early.len(), cannon.count);
        assert!(early.iter().all(|p| p.at.1 < cannon.from.1));
        assert_eq!(paper(&cannon, 3, 0.3), early);
        assert!(paper(&cannon, 3, PAPER).is_empty());
        assert!(paper(&cannon, 3, -0.1).is_empty());
    }

    #[test]
    fn the_lines_beside_it_come_in_one_after_another() {
        assert!(line_in(0., 0).abs() < 0.01);
        assert!(line_in(0.2, 0) > line_in(0.2, 2));
        assert_eq!(line_in(2., 5), 1.);
        assert_eq!(heading_scale(0.), 1.);
        assert!((heading_scale(3.) - 1.).abs() < 0.001);
    }

    #[test]
    fn the_note_is_sewn_then_still() {
        assert_eq!(note_square(0.).0, 0.);
        let (sewn, scale) = note_square(NOTE_STILL);
        assert_eq!(sewn, 1.);
        assert!((scale - 1.).abs() < 0.01);
    }
}
