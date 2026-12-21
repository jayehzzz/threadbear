// The new-thread page's collapsible Floating Active Horizon: Accent-coloured
// animated activity stats (Grid, Tiles, Bars, Graph) for both Threads and
// Tokens, broken down by project, model, provider, pool or account.
// All math lives in `threadbear_core::new_thread_stats`; this module owns the
// GPUI canvas drawing, lightweight animation tick, and bottom controls.
use crate::app::Threadbear;
use crate::style::{self, px};
use crate::tips::Tip as _;
use crate::{icons, now_ms};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::chrono::Local;
use threadbear_core::new_thread_stats::{
    self as rules, CalendarCell, NewThreadStatsPrefs, StatBucket, StatsBreakdown, StatsMetric,
    StatsPeriod, StatsRange, StatsSnapshot, StatsView,
};

const ANIM_FRAME: Duration = Duration::from_millis(40);
const ENTER_SECS: f32 = 0.42;

/// Runtime UI state for the Floating Active Horizon (kept inside `NewThreadState`).
pub(crate) struct NewThreadStatsState {
    pub(crate) prefs: NewThreadStatsPrefs,
    pub(crate) anim_start: Instant,
    pub(crate) hover_idx: Option<usize>,
    pub(crate) hover_cell: Option<(usize, usize)>,
    pub(crate) hover_cat: Option<usize>,
    pub(crate) plot: Rc<Cell<Option<Bounds<Pixels>>>>,
    pub(crate) width: Rc<Cell<f32>>,
    pub(crate) anim_task: Option<Task<()>>,
}

impl NewThreadStatsState {
    pub(crate) fn new(saved: Option<NewThreadStatsPrefs>) -> Self {
        Self {
            prefs: saved.unwrap_or_default(),
            anim_start: Instant::now() - Duration::from_secs(3),
            hover_idx: None,
            hover_cell: None,
            hover_cat: None,
            plot: Rc::new(Cell::new(None)),
            width: Rc::new(Cell::new(720.)),
            anim_task: None,
        }
    }

    pub(crate) fn trigger_wave(&mut self) {
        self.anim_start = Instant::now();
    }
}

/// Colour palette derived live from Threadbear's active Accent & light/dark mode.
#[derive(Clone, Copy)]
struct HorizonPalette {
    accent: Hsla,
    scale: [Hsla; 4],
    empty_slot: Hsla,
    second: Hsla,
    categories: [Hsla; 6],
    label: Hsla,
    muted: Hsla,
    faint: Hsla,
    hairline: Hsla,
    pill_bg: Hsla,
}

fn horizon_palette(cx: &App) -> HorizonPalette {
    let dark = cx.theme().is_dark();
    let accent = style::accent(cx);
    // Four-step tonal ramp grounded in the user's chosen Accent colour.
    let scale = if dark {
        [
            hsla(accent.h, (accent.s * 0.65).min(1.), 0.20, 1.),
            hsla(accent.h, (accent.s * 0.80).min(1.), 0.34, 1.),
            hsla(accent.h, (accent.s * 0.95).min(1.), 0.50, 1.),
            hsla(accent.h, accent.s.min(1.), 0.68, 1.),
        ]
    } else {
        [
            hsla(accent.h, (accent.s * 0.60).min(1.), 0.84, 1.),
            hsla(accent.h, (accent.s * 0.78).min(1.), 0.68, 1.),
            hsla(accent.h, (accent.s * 0.92).min(1.), 0.52, 1.),
            hsla(accent.h, accent.s.min(1.), 0.38, 1.),
        ]
    };
    let emerald: Hsla = rgb(if dark { 0x4cc38a } else { 0x239b56 }).into();
    let honey: Hsla = rgb(if dark { 0xe0a33a } else { 0xc78114 }).into();
    let plum: Hsla = rgb(if dark { 0xc084fc } else { 0x8b46d9 }).into();
    let rose: Hsla = rgb(if dark { 0xf472b6 } else { 0xd1428a }).into();
    let slate: Hsla = rgb(if dark { 0x6b7280 } else { 0x7b8391 }).into();
    let second = if (accent.h - emerald.h).abs() < 0.08 {
        rgb(if dark { 0x409cff } else { 0x0a66d6 }).into()
    } else {
        emerald
    };
    HorizonPalette {
        accent,
        scale,
        empty_slot: style::primary_opacity(cx, if dark { 0.055 } else { 0.07 }),
        second,
        categories: [accent, second, honey, plum, rose, slate],
        label: style::label_text(cx),
        muted: style::secondary_text(cx),
        faint: style::faint_text(cx),
        hairline: style::primary_opacity(cx, 0.08),
        pill_bg: cx.theme().popover,
    }
}

fn tabular() -> FontFeatures {
    FontFeatures(Arc::new(vec![("tnum".into(), 1)]))
}

fn px_point(p: Point<f32>) -> Point<Pixels> {
    point(gpui_kit::px(p.x), gpui_kit::px(p.y))
}

fn paint_rounded_rect(
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    radius: f32,
    colour: Hsla,
    window: &mut Window,
) {
    if w <= 0.2 || h <= 0.2 || colour.a <= 0.001 {
        return;
    }
    let r = radius.min(w / 2.).min(h / 2.);
    window.paint_quad(PaintQuad {
        bounds: Bounds::new(
            point(gpui_kit::px(x), gpui_kit::px(y)),
            size(gpui_kit::px(w), gpui_kit::px(h)),
        ),
        corner_radii: Corners::all(gpui_kit::px(r)),
        background: colour.into(),
        border_widths: Edges::default(),
        border_color: Hsla::transparent_black(),
        border_style: BorderStyle::Solid,
    });
}

fn paint_circle(cx: f32, cy: f32, radius: f32, colour: Hsla, window: &mut Window) {
    paint_rounded_rect(
        cx - radius,
        cy - radius,
        radius * 2.,
        radius * 2.,
        radius,
        colour,
        window,
    );
}

#[derive(Clone, Copy)]
enum LabelAlign {
    Left,
    Centre,
    Right,
}

fn paint_label(
    text: &str,
    font_size: f32,
    colour: Hsla,
    at: Point<f32>,
    align: LabelAlign,
    window: &mut Window,
    cx: &mut App,
) {
    if text.is_empty() {
        return;
    }
    let font = Font {
        weight: FontWeight::NORMAL,
        ..window.text_style().font()
    };
    let run = TextRun {
        len: text.len(),
        font,
        color: colour,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let line = window.text_system().shape_line(
        SharedString::from(text.to_owned()),
        gpui_kit::px(font_size),
        &[run],
        None,
    );
    let lh = (font_size * 1.25).ceil();
    let w = f32::from(line.width());
    let x = match align {
        LabelAlign::Left => at.x,
        LabelAlign::Centre => at.x - w / 2.,
        LabelAlign::Right => at.x - w,
    };
    let _ = line.paint(
        point(gpui_kit::px(x), gpui_kit::px(at.y - lh / 2.)),
        gpui_kit::px(lh),
        TextAlign::Left,
        None,
        window,
        cx,
    );
}

/// Smooth monotone cubic Bezier spline through `points` (same Fritsch-Carlson
/// tangents as `usage.rs` so curves never overshoot past zero).
fn monotone_path(builder: &mut PathBuilder, points: &[Point<f32>]) {
    let n = points.len();
    if n < 2 {
        return;
    }
    if n == 2 {
        builder.line_to(px_point(points[1]));
        return;
    }
    let slope = |i: usize| {
        let dx = points[i + 1].x - points[i].x;
        if dx.abs() < 1e-4 {
            0.
        } else {
            (points[i + 1].y - points[i].y) / dx
        }
    };
    let slopes: Vec<f32> = (0..n - 1).map(slope).collect();
    let mut tangents = vec![0f32; n];
    tangents[0] = slopes[0];
    tangents[n - 1] = slopes[n - 2];
    for i in 1..n - 1 {
        tangents[i] = if slopes[i - 1] * slopes[i] <= 0. {
            0.
        } else {
            (slopes[i - 1] + slopes[i]) / 2.
        };
    }
    for i in 0..n - 1 {
        if slopes[i] == 0. {
            tangents[i] = 0.;
            tangents[i + 1] = 0.;
            continue;
        }
        let (a, b) = (tangents[i] / slopes[i], tangents[i + 1] / slopes[i]);
        let h = a * a + b * b;
        if h > 9. {
            let t = 3. / h.sqrt();
            tangents[i] = t * a * slopes[i];
            tangents[i + 1] = t * b * slopes[i];
        }
    }
    for i in 0..n - 1 {
        let (p0, p1) = (points[i], points[i + 1]);
        let third = (p1.x - p0.x) / 3.;
        let c1 = point(p0.x + third, p0.y + tangents[i] * third);
        let c2 = point(p1.x - third, p1.y - tangents[i + 1] * third);
        builder.cubic_bezier_to(px_point(p1), px_point(c1), px_point(c2));
    }
}

struct PaintSpec {
    view: StatsView,
    snapshot: StatsSnapshot,
    pal: HorizonPalette,
    elapsed: f32,
    phase: f32,
    reduce_motion: bool,
    hover_idx: Option<usize>,
    hover_cell: Option<(usize, usize)>,
    hover_cat: Option<usize>,
}

fn paint_horizon_canvas(
    spec: &PaintSpec,
    plot_out: &Cell<Option<Bounds<Pixels>>>,
    width_out: &Cell<f32>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    plot_out.set(Some(bounds));
    let w = f32::from(bounds.size.width).max(1.);
    if (w - width_out.get()).abs() > 2. {
        width_out.set(w);
        window.request_animation_frame();
    }
    if !bounds.intersects(&window.content_mask().bounds) {
        return;
    }
    match spec.view {
        StatsView::Grid => paint_grid(spec, bounds, window, cx),
        StatsView::Tiles => paint_tiles(spec, bounds, window, cx),
        StatsView::Bars => paint_bars(spec, bounds, window, cx),
        StatsView::Graph => paint_graph(spec, bounds, window, cx),
    }
}

/// Classic GitHub-style 7-row Accent square grid auto-fitted edge-to-edge.
fn paint_grid(spec: &PaintSpec, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    let z = style::zoomed;
    let left = f32::from(bounds.origin.x);
    let top = f32::from(bounds.origin.y);
    let width = f32::from(bounds.size.width).max(1.);
    let height = f32::from(bounds.size.height).max(1.);
    let top_pad = z(15.);
    let grid_h = (height - top_pad - z(2.)).max(14.);
    let weeks = spec.snapshot.calendar_weeks.max(1);
    let gap_y = grid_h / 7.;
    let gap_x = width / weeks as f32;
    let pad = z(2.6);
    let tile_w = (gap_x - pad).max(3.);
    let tile_h = (gap_y - pad).max(3.);
    let radius = z(2.6);

    // Month labels across the full width.
    let mut last_x = left - z(40.);
    let label_size = z(9.5);
    for (col, month) in &spec.snapshot.month_marks {
        let x = left + *col as f32 * gap_x + z(1.);
        if x - last_x < z(34.) {
            continue;
        }
        let (draw_x, align) = if x > left + width - z(24.) {
            (left + width - z(1.), LabelAlign::Right)
        } else {
            (x, LabelAlign::Left)
        };
        paint_label(
            month,
            label_size,
            spec.pal.faint,
            point(draw_x, top + z(6.)),
            align,
            window,
            cx,
        );
        last_x = x;
    }

    let sheen_pos = if spec.reduce_motion {
        -100.
    } else {
        ((spec.phase * 0.22) % 1.65) * (weeks as f32 + 7.) - 3.
    };
    let pulse = if spec.reduce_motion {
        0.5
    } else {
        0.5 + 0.5 * (spec.phase * 3.0).sin()
    };

    for cell in &spec.snapshot.calendar {
        if cell.future {
            continue;
        }
        let x = left + cell.col as f32 * gap_x + (gap_x - tile_w) / 2.;
        let y = top + top_pad + cell.row as f32 * gap_y + (gap_y - tile_h) / 2.;

        // Staggered kinetic flip/pop on open or filter switch.
        let (sx, sy) = if spec.reduce_motion || spec.elapsed >= ENTER_SECS + 0.6 {
            (1., 1.)
        } else {
            let delay = (cell.col as f32 / weeks as f32) * 0.28 + cell.row as f32 * 0.012;
            let p = ((spec.elapsed - delay) / 0.26).clamp(0., 1.);
            let ease = 1. - (1. - p).powi(3);
            (0.25 + 0.75 * ease, 0.45 + 0.55 * ease)
        };

        let is_self = spec.hover_cell == Some((cell.col, cell.row));
        let is_cross = spec
            .hover_cell
            .is_some_and(|(hc, hr)| (hc == cell.col || hr == cell.row) && !is_self);

        let mut fill = if cell.level == 0 {
            if is_cross {
                spec.pal.empty_slot.opacity(1.8)
            } else {
                spec.pal.empty_slot
            }
        } else if let Some(ci) = cell.dominant_cat {
            spec.pal.categories[ci % spec.pal.categories.len()]
        } else {
            spec.pal.scale[(cell.level as usize - 1).min(3)]
        };

        let dimmed =
            spec.hover_cat.is_some() && cell.level > 0 && cell.dominant_cat != spec.hover_cat;
        if dimmed {
            fill = fill.opacity(0.2);
        }

        let boost = if is_self { z(1.6) } else { 0. };
        let w = tile_w * sx + boost;
        let h = tile_h * sy + boost;
        let dx = x + (tile_w - w) / 2.;
        let dy = y + (tile_h - h) / 2.;

        if (is_self || cell.is_today) && !dimmed {
            let glow_a = if is_self { 0.34 } else { 0.14 + pulse * 0.22 };
            let glow = z(3.2);
            paint_rounded_rect(
                dx - glow,
                dy - glow,
                w + glow * 2.,
                h + glow * 2.,
                radius + glow * 0.6,
                fill.opacity(glow_a),
                window,
            );
        }

        paint_rounded_rect(dx, dy, w, h, radius, fill, window);

        // Diagonal specular sheen over active tiles.
        if cell.level > 0 && !dimmed {
            let sd = ((cell.col + cell.row) as f32 - sheen_pos).abs();
            if sd < 2.6 {
                let s = (1. - sd / 2.6) * 0.26;
                paint_rounded_rect(dx, dy, w, h, radius, hsla(0., 0., 1., s), window);
            }
        }
    }
}

/// Transparent-background floating Accent-square skyline rising cleanly off the canvas.
fn paint_tiles(spec: &PaintSpec, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    let z = style::zoomed;
    let left = f32::from(bounds.origin.x);
    let top = f32::from(bounds.origin.y);
    let width = f32::from(bounds.size.width).max(1.);
    let height = f32::from(bounds.size.height).max(1.);
    let buckets = &spec.snapshot.buckets;
    let n = buckets.len();
    if n == 0 {
        return;
    }

    let rows: usize = 6;
    let pad_t = z(4.);
    let pad_b = z(17.);
    let avail_h = (height - pad_t - pad_b).max(18.);
    let col_w = width / n as f32;
    let gap_x = (col_w * 0.18).clamp(z(2.), z(5.));
    let tile_w = (col_w - gap_x).max(z(4.));
    let gap_y = z(3.);
    let tile_h = ((avail_h - (rows as f32 - 1.) * gap_y) / rows as f32).max(z(4.));
    let radius = z(2.8);

    let max_val = buckets
        .iter()
        .map(|b| {
            if spec.snapshot.is_paired && spec.snapshot.categories.len() == 2 && b.parts.is_empty()
            {
                b.primary.saturating_add(b.secondary)
            } else {
                b.primary
            }
        })
        .max()
        .unwrap_or(0)
        .max(1);

    let sheen_pos = if spec.reduce_motion {
        -100.
    } else {
        ((spec.phase * 0.24) % 1.6) * n as f32 - 3.
    };

    for (ci, b) in buckets.iter().enumerate() {
        let total = if spec.snapshot.is_paired && b.parts.is_empty() {
            b.primary.saturating_add(b.secondary)
        } else {
            b.primary
        };
        let lit_rows = if total == 0 {
            0
        } else {
            (((total as f64 / max_val as f64) * rows as f64).round() as usize).clamp(1, rows)
        };
        let x = left + ci as f32 * col_w + gap_x / 2.;
        let is_h = spec.hover_idx == Some(ci);
        let sd = (ci as f32 - sheen_pos).abs();
        let sheen = if sd < 3. { (1. - sd / 3.) * 0.25 } else { 0. };

        // Determine colour stack if breakdown is active.
        let mut stack: Vec<(Hsla, Option<usize>)> = Vec::with_capacity(lit_rows);
        if !b.parts.is_empty() && lit_rows > 0 {
            let psum: u64 = b.parts.iter().sum();
            if psum > 0 {
                for (cat_i, &pv) in b.parts.iter().enumerate() {
                    let share = ((pv as f64 / psum as f64) * lit_rows as f64).round() as usize;
                    for _ in 0..share {
                        if stack.len() < lit_rows {
                            stack.push((
                                spec.pal.categories[cat_i % spec.pal.categories.len()],
                                Some(cat_i),
                            ));
                        }
                    }
                }
            }
            while stack.len() < lit_rows {
                stack.push((spec.pal.categories[0], Some(0)));
            }
        }

        // Only draw lit tiles: unlit slots stay completely transparent!
        for r in 0..lit_rows {
            let y = top + pad_t + (rows - 1 - r) as f32 * (tile_h + gap_y);
            let scale = if spec.reduce_motion || spec.elapsed >= ENTER_SECS + 0.5 {
                1.
            } else {
                let delay = (ci as f32 / n as f32) * 0.26 + r as f32 * 0.022;
                let p = ((spec.elapsed - delay) / 0.26).clamp(0., 1.);
                0.35 + 0.65 * (1. - (1. - p).powi(3))
            };
            let w = tile_w * scale;
            let h = tile_h * scale;
            let dx = x + (tile_w - w) / 2.;
            let dy = y + (tile_h - h) / 2.;

            let (mut fill, cat_idx) = if let Some(&(c, idx)) = stack.get(r) {
                (c, idx)
            } else {
                let lv = (((r + 1) as f32 / rows as f32) * 4.).ceil() as usize;
                (spec.pal.scale[lv.saturating_sub(1).min(3)], None)
            };

            let cat_dim = spec.hover_cat.is_some() && cat_idx != spec.hover_cat;
            if cat_dim {
                fill = fill.opacity(0.18);
            } else if spec.hover_idx.is_some() && !is_h {
                fill = fill.opacity(0.48);
            }

            if is_h && !cat_dim {
                let g = z(2.8);
                paint_rounded_rect(
                    dx - g,
                    dy - g,
                    w + g * 2.,
                    h + g * 2.,
                    radius + g * 0.5,
                    fill.opacity(0.28),
                    window,
                );
            }

            paint_rounded_rect(dx, dy, w, h, radius, fill, window);

            if !cat_dim && sheen > 0.02 {
                paint_rounded_rect(dx, dy, w, h, radius, hsla(0., 0., 1., sheen), window);
            }
            // Subtle top-edge highlight on the crown tile.
            if !cat_dim && r + 1 == lit_rows && w > z(4.) {
                paint_rounded_rect(
                    dx + z(1.5),
                    dy + z(0.5),
                    w - z(3.),
                    z(1.),
                    z(0.5),
                    hsla(0., 0., 1., 0.22),
                    window,
                );
            }
        }

        paint_x_label(
            ci,
            n,
            &b.short_label,
            x,
            tile_w,
            left,
            width,
            top + height - z(6.),
            is_h,
            &spec.pal,
            window,
            cx,
        );
    }
}

/// Edge-to-edge rounded bars (single, paired, or stacked by category).
fn paint_bars(spec: &PaintSpec, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    let z = style::zoomed;
    let left = f32::from(bounds.origin.x);
    let top = f32::from(bounds.origin.y);
    let width = f32::from(bounds.size.width).max(1.);
    let height = f32::from(bounds.size.height).max(1.);
    let buckets = &spec.snapshot.buckets;
    let n = buckets.len();
    if n == 0 {
        return;
    }

    let pad_t = z(6.);
    let pad_b = z(17.);
    let chart_h = (height - pad_t - pad_b).max(16.);
    let base_y = top + pad_t + chart_h;
    let col_w = width / n as f32;
    let gap = (col_w * 0.22).clamp(z(2.), z(7.));
    let bar_w = (col_w - gap).max(z(3.));
    let radius = z(2.8);

    let has_parts = buckets.iter().any(|b| !b.parts.is_empty());
    let max_val = buckets
        .iter()
        .map(|b| {
            if has_parts {
                b.parts.iter().sum()
            } else if spec.snapshot.is_paired {
                b.primary.max(b.secondary)
            } else {
                b.primary
            }
        })
        .max()
        .unwrap_or(0)
        .max(1);

    for (i, b) in buckets.iter().enumerate() {
        let x = left + i as f32 * col_w + gap / 2.;
        let ease = if spec.reduce_motion || spec.elapsed >= ENTER_SECS + 0.4 {
            1.
        } else {
            let delay = (i as f32 / n as f32) * 0.22;
            let p = ((spec.elapsed - delay) / 0.30).clamp(0., 1.);
            1. - (1. - p).powi(3)
        };
        let is_h = spec.hover_idx == Some(i);
        let other_dim = spec.hover_idx.is_some() && !is_h;

        if has_parts {
            let mut cur_y = base_y;
            for (ci, &v) in b.parts.iter().enumerate() {
                if v == 0 {
                    continue;
                }
                let bh = ((v as f64 / max_val as f64) as f32 * chart_h * ease).max(z(1.5));
                let cat_dim = spec.hover_cat.is_some() && spec.hover_cat != Some(ci);
                let mut col = spec.pal.categories[ci % spec.pal.categories.len()];
                if cat_dim {
                    col = col.opacity(0.16);
                } else if other_dim {
                    col = col.opacity(0.45);
                }
                paint_rounded_rect(
                    x,
                    cur_y - bh,
                    bar_w,
                    (bh - z(1.)).max(z(1.2)),
                    z(2.2),
                    col,
                    window,
                );
                cur_y -= bh;
            }
        } else if spec.snapshot.is_paired {
            let pw = ((bar_w - z(2.)) / 2.).max(z(2.));
            let h1 = (b.primary as f64 / max_val as f64) as f32 * chart_h * ease;
            let h2 = (b.secondary as f64 / max_val as f64) as f32 * chart_h * ease;
            let a = if other_dim { 0.42 } else { 0.96 };
            let c1 = if spec.hover_cat == Some(1) {
                spec.pal.accent.opacity(0.18)
            } else {
                spec.pal.accent.opacity(a)
            };
            let c2 = if spec.hover_cat == Some(0) {
                spec.pal.second.opacity(0.18)
            } else {
                spec.pal.second.opacity(a)
            };
            if h1 > 0.5 {
                paint_rounded_rect(x, base_y - h1, pw, h1, z(2.), c1, window);
            }
            if h2 > 0.5 {
                paint_rounded_rect(x + pw + z(2.), base_y - h2, pw, h2, z(2.), c2, window);
            }
        } else {
            let bh = (b.primary as f64 / max_val as f64) as f32 * chart_h * ease;
            if bh > 0.5 {
                let mut col = if is_h {
                    spec.pal.scale[3]
                } else {
                    spec.pal.accent
                };
                if other_dim {
                    col = col.opacity(0.42);
                }
                if is_h {
                    let g = z(2.5);
                    paint_rounded_rect(
                        x - g,
                        base_y - bh - g,
                        bar_w + g * 2.,
                        bh + g * 2.,
                        radius + g * 0.5,
                        col.opacity(0.24),
                        window,
                    );
                }
                paint_rounded_rect(x, base_y - bh, bar_w, bh, radius, col, window);
            }
        }

        paint_x_label(
            i,
            n,
            &b.short_label,
            x,
            bar_w,
            left,
            width,
            top + height - z(6.),
            is_h,
            &spec.pal,
            window,
            cx,
        );
    }
}

/// Edge-to-edge smooth monotone area / line graph with hover scrubber.
fn paint_graph(spec: &PaintSpec, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    let z = style::zoomed;
    let left = f32::from(bounds.origin.x);
    let top = f32::from(bounds.origin.y);
    let width = f32::from(bounds.size.width).max(1.);
    let height = f32::from(bounds.size.height).max(1.);
    let buckets = &spec.snapshot.buckets;
    let n = buckets.len();
    if n == 0 {
        return;
    }

    let pad_x = z(6.);
    let pad_t = z(10.);
    let pad_b = z(17.);
    let chart_w = (width - pad_x * 2.).max(1.);
    let chart_h = (height - pad_t - pad_b).max(16.);
    let base_y = top + pad_t + chart_h;

    let max_val = buckets
        .iter()
        .map(|b| {
            if spec.snapshot.is_paired {
                b.primary.max(b.secondary)
            } else {
                b.primary
            }
        })
        .max()
        .unwrap_or(0)
        .max(1);

    let x_at = |i: usize| {
        if n == 1 {
            left + width / 2.
        } else {
            left + pad_x + (i as f32 / (n - 1) as f32) * chart_w
        }
    };
    let y_at = |v: u64| base_y - (v as f64 / max_val as f64) as f32 * chart_h;

    // Subtle horizontal reference lines.
    for frac in [0.5_f32, 1.0_f32] {
        let y = top + pad_t + chart_h * (1. - frac);
        paint_rounded_rect(
            left + pad_x,
            y,
            chart_w,
            z(0.75),
            0.,
            spec.pal.hairline.opacity(0.6),
            window,
        );
    }

    let draw_series = |vals: &[u64], colour: Hsla, fill_alpha: f32, window: &mut Window| {
        let pts: Vec<Point<f32>> = vals
            .iter()
            .enumerate()
            .map(|(i, &v)| point(x_at(i), y_at(v)))
            .collect();
        if pts.len() >= 2 {
            let mut area = PathBuilder::fill();
            area.move_to(point(gpui_kit::px(pts[0].x), gpui_kit::px(base_y)));
            area.line_to(px_point(pts[0]));
            monotone_path(&mut area, &pts);
            area.line_to(point(
                gpui_kit::px(pts[pts.len() - 1].x),
                gpui_kit::px(base_y),
            ));
            area.close();
            if let Ok(path) = area.build() {
                window.paint_path(path, colour.opacity(fill_alpha));
            }

            // Soft outer glow stroke + crisp inner stroke.
            let mut glow = PathBuilder::stroke(gpui_kit::px(z(5.)));
            glow.move_to(px_point(pts[0]));
            monotone_path(&mut glow, &pts);
            if let Ok(path) = glow.build() {
                window.paint_path(path, colour.opacity(0.18));
            }

            let mut stroke = PathBuilder::stroke(gpui_kit::px(z(2.)));
            stroke.move_to(px_point(pts[0]));
            monotone_path(&mut stroke, &pts);
            if let Ok(path) = stroke.build() {
                window.paint_path(path, colour);
            }
        }
        pts
    };

    let primary_vals: Vec<u64> = buckets.iter().map(|b| b.primary).collect();
    if spec.snapshot.is_paired {
        let sec_vals: Vec<u64> = buckets.iter().map(|b| b.secondary).collect();
        let c2 = if spec.hover_cat == Some(0) {
            spec.pal.second.opacity(0.2)
        } else {
            spec.pal.second
        };
        let c1 = if spec.hover_cat == Some(1) {
            spec.pal.accent.opacity(0.2)
        } else {
            spec.pal.accent
        };
        draw_series(&sec_vals, c2, 0.10, window);
        let pts = draw_series(&primary_vals, c1, 0.16, window);
        if let Some(last) = pts.last() {
            paint_live_endpoint(*last, c1, spec.phase, spec.reduce_motion, window);
        }
    } else {
        let pts = draw_series(&primary_vals, spec.pal.accent, 0.18, window);
        if let Some(last) = pts.last() {
            paint_live_endpoint(
                *last,
                spec.pal.accent,
                spec.phase,
                spec.reduce_motion,
                window,
            );
        }
    }

    // Hover crosshair scrubber.
    if let Some(hi) = spec.hover_idx.filter(|&i| i < n) {
        let hx = x_at(hi);
        let hy = y_at(buckets[hi].primary);
        paint_rounded_rect(
            hx - z(0.5),
            top + pad_t,
            z(1.),
            chart_h,
            0.,
            spec.pal.muted.opacity(0.35),
            window,
        );
        paint_circle(hx, hy, z(5.2), spec.pal.accent.opacity(0.35), window);
        paint_circle(hx, hy, z(3.2), spec.pal.accent, window);
        paint_circle(hx, hy, z(1.6), hsla(0., 0., 1., 1.), window);
    }

    for (i, b) in buckets.iter().enumerate() {
        let x = x_at(i);
        paint_x_label(
            i,
            n,
            &b.short_label,
            x - z(1.),
            z(2.),
            left,
            width,
            top + height - z(6.),
            spec.hover_idx == Some(i),
            &spec.pal,
            window,
            cx,
        );
    }
}

fn paint_live_endpoint(
    at: Point<f32>,
    colour: Hsla,
    phase: f32,
    reduce_motion: bool,
    window: &mut Window,
) {
    let z = style::zoomed;
    if !reduce_motion {
        let pulse = (phase * 0.45) % 1.;
        paint_circle(
            at.x,
            at.y,
            z(3. + pulse * 6.5),
            colour.opacity((1. - pulse) * 0.45),
            window,
        );
    }
    paint_circle(at.x, at.y, z(3.2), colour, window);
}

#[expect(
    clippy::too_many_arguments,
    reason = "canvas label coordinates are clearest passed directly from each chart renderer"
)]
fn paint_x_label(
    index: usize,
    total: usize,
    text: &str,
    slot_x: f32,
    slot_w: f32,
    left: f32,
    width: f32,
    y: f32,
    highlighted: bool,
    pal: &HorizonPalette,
    window: &mut Window,
    cx: &mut App,
) {
    let step = (total as f32 / 9.).ceil().max(1.) as usize;
    let is_last = index + 1 == total;
    let close_to_last = !is_last && (total - 1 - index) < (step * 3 / 5).max(2);
    if (index.is_multiple_of(step) && !close_to_last) || is_last {
        let z = style::zoomed;
        let (x, align) = if index == 0 {
            (left + z(2.), LabelAlign::Left)
        } else if is_last {
            (left + width - z(2.), LabelAlign::Right)
        } else {
            (slot_x + slot_w / 2., LabelAlign::Centre)
        };
        paint_label(
            text,
            z(9.5),
            if highlighted { pal.label } else { pal.faint },
            point(x, y),
            align,
            window,
            cx,
        );
    }
}

fn render_kpis_row(
    snapshot: &StatsSnapshot,
    hover_readout: Option<String>,
    width: f32,
    pal: HorizonPalette,
) -> impl IntoElement {
    let has_hover = hover_readout.is_some();
    let readout_text = hover_readout.unwrap_or_else(|| {
        if width < crate::new_thread::FULL_PAGE_WIDTH {
            String::new()
        } else {
            snapshot.default_readout.clone()
        }
    });
    let visible = snapshot.kpis.iter().enumerate().filter(|(i, k)| {
        // Keep the total and streak, then open threads if they fit.
        // On hover give the date and value the whole line on small panes.
        if has_hover && width < 650. {
            return false;
        }
        width >= 650. || *i == 0 || k.accent || (width >= 460. && *i == 3)
    });
    h_flex()
        .w_full()
        .items_baseline()
        .min_h(px(24.))
        .justify_between()
        .gap(px(12.))
        .px(px(2.))
        .child(
            h_flex()
                .items_baseline()
                .gap(px(18.))
                .children(visible.map(|(i, k)| {
                    h_flex()
                        .items_baseline()
                        .gap(px(5.))
                        .when(i == 0, |el| {
                            el.child(
                                div()
                                    .flex_none()
                                    .size(px(6.))
                                    .rounded(px(2.))
                                    .bg(pal.accent)
                                    .mr(px(2.)),
                            )
                        })
                        .child(
                            div()
                                .text_size(px(14.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .font_features(tabular())
                                .text_color(if k.accent { pal.accent } else { pal.label })
                                .child(k.value.clone()),
                        )
                        .child(
                            div()
                                .text_size(px(11.5))
                                .text_color(pal.muted)
                                .child(k.label.clone()),
                        )
                })),
        )
        .child(
            div()
                .text_size(px(11.5))
                .font_features(tabular())
                .text_color(if has_hover { pal.label } else { pal.faint })
                .truncate()
                .child(readout_text),
        )
}

fn render_metric_menu(app: WeakEntity<Threadbear>, current: StatsMetric) -> AnyElement {
    crate::popup_host::dropdown_button(
        "stats-metric-menu",
        Button::new("stats-metric-btn")
            .label(current.label())
            .small()
            .ghost()
            .dropdown_caret(true)
            .tooltip("Choose which thread or token metric to chart"),
        px(170.),
        move |mut menu: PopupMenu, _, _, _| {
            for m in StatsMetric::THREADS {
                let app = app.clone();
                menu = menu.item(
                    PopupMenuItem::new(m.label())
                        .checked(current == m)
                        .on_click(move |_, _, cx| {
                            app.update(cx, |t, cx| {
                                t.update_new_thread_stats(
                                    |p| {
                                        p.metric = m;
                                        if m.is_paired()
                                            && matches!(p.view, StatsView::Grid | StatsView::Tiles)
                                        {
                                            p.view = StatsView::Graph;
                                        }
                                    },
                                    cx,
                                )
                            })
                            .ok();
                        }),
                );
            }
            menu = menu.separator();
            for m in StatsMetric::TOKENS {
                let app = app.clone();
                menu = menu.item(
                    PopupMenuItem::new(m.label())
                        .checked(current == m)
                        .on_click(move |_, _, cx| {
                            app.update(cx, |t, cx| {
                                t.update_new_thread_stats(
                                    |p| {
                                        p.metric = m;
                                        if m.is_paired()
                                            && matches!(p.view, StatsView::Grid | StatsView::Tiles)
                                        {
                                            p.view = StatsView::Bars;
                                        }
                                    },
                                    cx,
                                )
                            })
                            .ok();
                        }),
                );
            }
            menu
        },
    )
    .into_any_element()
}

fn render_breakdown_menu(app: WeakEntity<Threadbear>, current: StatsBreakdown) -> AnyElement {
    crate::popup_host::dropdown_button(
        "stats-breakdown-menu",
        Button::new("stats-breakdown-btn")
            .label(current.label())
            .small()
            .ghost()
            .dropdown_caret(true)
            .tooltip("Break activity down by project, model, provider, pool or account"),
        px(140.),
        move |menu: PopupMenu, _, _, _| fill_breakdowns(menu, &app, current),
    )
    .into_any_element()
}

fn fill_breakdowns(
    mut menu: PopupMenu,
    app: &WeakEntity<Threadbear>,
    current: StatsBreakdown,
) -> PopupMenu {
    for b in StatsBreakdown::ALL {
        let app = app.clone();
        menu = menu.item(
            PopupMenuItem::new(b.label())
                .checked(current == b)
                .on_click(move |_, _, cx| {
                    app.update(cx, |t, cx| {
                        t.update_new_thread_stats(|p| p.breakdown = b, cx)
                    })
                    .ok();
                }),
        );
    }
    menu
}

fn select_view(p: &mut NewThreadStatsPrefs, view: StatsView) {
    p.view = view;
    if view == StatsView::Grid {
        p.period = StatsPeriod::Day;
    }
}

fn select_period(p: &mut NewThreadStatsPrefs, period: StatsPeriod) {
    p.period = period;
    if period != StatsPeriod::Day && p.view == StatsView::Grid {
        p.view = StatsView::Bars;
    }
}

fn render_view_menu(app: WeakEntity<Threadbear>, current: StatsView) -> AnyElement {
    crate::popup_host::dropdown_button(
        "stats-view-menu",
        Button::new("stats-view-btn")
            .label(current.label())
            .small()
            .ghost()
            .dropdown_caret(true)
            .tooltip("Choose a chart type"),
        px(120.),
        move |mut menu, _, _, _| {
            for view in StatsView::ALL {
                let app = app.clone();
                menu = menu.item(
                    PopupMenuItem::new(view.label())
                        .checked(current == view)
                        .on_click(move |_, _, cx| {
                            app.update(cx, |t, cx| {
                                t.update_new_thread_stats(|p| select_view(p, view), cx)
                            })
                            .ok();
                        }),
                );
            }
            menu
        },
    )
}

fn render_more_menu(
    app: WeakEntity<Threadbear>,
    prefs: &NewThreadStatsPrefs,
    tucked_range: Option<StatsRange>,
) -> AnyElement {
    let breakdown = prefs.breakdown;
    let period = if prefs.view == StatsView::Grid {
        StatsPeriod::Day
    } else {
        prefs.period
    };
    crate::popup_host::dropdown_button(
        "stats-more-menu",
        Button::new("stats-more-btn")
            .icon(icons::symbol("ellipsis"))
            .small()
            .ghost()
            .tooltip("More chart options"),
        px(190.),
        move |menu, _, _, _| {
            // Keep the choices in the popup itself. The Mac host sizes its
            // window to this menu, so a taller submenu would be clipped.
            let mut menu = menu.scrollable(true).max_h(px(400.));
            if let Some(range) = tucked_range {
                menu = fill_ranges(menu.label("Range"), &app, range).separator();
            }
            menu = fill_breakdowns(menu.label("Breakdown"), &app, breakdown)
                .separator()
                .label("Period");
            for per in StatsPeriod::ALL {
                let app = app.clone();
                menu = menu.item(
                    PopupMenuItem::new(per.label())
                        .checked(period == per)
                        .on_click(move |_, _, cx| {
                            app.update(cx, |t, cx| {
                                t.update_new_thread_stats(|p| select_period(p, per), cx)
                            })
                            .ok();
                        }),
                );
            }
            menu
        },
    )
}

fn render_range_menu(app: WeakEntity<Threadbear>, current: StatsRange) -> AnyElement {
    crate::popup_host::dropdown_button(
        "stats-range-menu",
        Button::new("stats-range-btn")
            .label(current.label())
            .small()
            .ghost()
            .dropdown_caret(true)
            .tooltip("Choose how far back to show"),
        px(140.),
        move |menu, _, _, _| fill_ranges(menu, &app, current),
    )
}

fn fill_ranges(
    mut menu: PopupMenu,
    app: &WeakEntity<Threadbear>,
    current: StatsRange,
) -> PopupMenu {
    for r in StatsRange::ALL {
        let app = app.clone();
        menu = menu.item(
            PopupMenuItem::new(r.label())
                .checked(current == r)
                .on_click(move |_, _, cx| {
                    app.update(cx, |t, cx| t.update_new_thread_stats(|p| p.range = r, cx))
                        .ok();
                }),
        );
    }
    menu
}

impl Threadbear {
    /// Saves updated Floating Active Horizon preferences immediately and starts
    /// the entrance wave animation.
    pub(crate) fn update_new_thread_stats(
        &mut self,
        f: impl FnOnce(&mut NewThreadStatsPrefs),
        cx: &mut Context<Self>,
    ) {
        f(&mut self.new_thread.stats.prefs);
        self.new_thread.stats.trigger_wave();
        self.new_thread.stats.hover_idx = None;
        self.new_thread.stats.hover_cell = None;
        self.new_thread.stats.hover_cat = None;
        self.settings.saved.new_thread_stats = Some(self.new_thread.stats.prefs.clone());
        self.settings.save();
        if self.new_thread.stats.prefs.open || self.new_thread.stats.prefs.metric.is_token() {
            self.ensure_new_thread_usage_stats(cx);
        }
        cx.notify();
    }

    /// Lightweight ~25 fps tick only while the new-thread page is visible and
    /// Reduce Motion is off. Stops itself automatically as soon as you leave.
    fn ensure_stats_animation(&mut self, cx: &mut Context<Self>) {
        if cx.reduce_motion() || self.new_thread.stats.anim_task.is_some() {
            return;
        }
        self.new_thread.stats.anim_task = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(ANIM_FRAME).await;
                let keep = this
                    .update(cx, |t, cx| {
                        let on_new_page = t.selected.is_none() && !cx.reduce_motion();
                        if on_new_page {
                            cx.notify();
                        }
                        on_new_page
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
            this.update(cx, |t, _| t.new_thread.stats.anim_task = None)
                .ok();
        }));
    }

    /// Activity chart or summary at the foot of the new-thread page.
    pub(crate) fn render_new_thread_stats(&mut self, cx: &mut Context<Self>) -> AnyElement {
        self.ensure_new_thread_usage_stats(cx);
        self.ensure_stats_animation(cx);

        let logins = self.draft_logins();
        let prefs = self.new_thread.stats.prefs.clone();
        let measured_w = self.new_thread.stats.width.get().max(320.);
        let calendar_weeks = match prefs.range {
            StatsRange::Days7 => 7,
            StatsRange::Days14 => 10,
            StatsRange::Days30 => 14,
            StatsRange::Active => {
                ((measured_w / style::zoomed(16.)).floor() as usize).clamp(16, 54)
            }
            StatsRange::Year => ((measured_w / style::zoomed(15.)).floor() as usize).clamp(24, 56),
        };
        let local = Local;
        let snapshot = rules::compute_snapshot(
            self.threads.values().map(|t| &**t),
            self.usage.stats.as_ref(),
            &logins,
            &prefs,
            calendar_weeks,
            now_ms(),
            &local,
        );
        let pal = horizon_palette(cx);
        let phase = (now_ms() % 600_000) as f32 / 1000.;
        let reduce_motion = cx.reduce_motion();

        if !prefs.open {
            return self.render_collapsed_pill(&snapshot, pal, phase, reduce_motion, cx);
        }

        let elapsed = self.new_thread.stats.anim_start.elapsed().as_secs_f32();
        let hover_readout = self.active_hover_readout(&snapshot, prefs.view);
        let kpis_row = render_kpis_row(&snapshot, hover_readout, self.new_thread.pane_width, pal);

        // 2. Full-width chart canvas (+ ranked breakdown rail ONLY when a breakdown or paired metric is active).
        let show_rail = !snapshot.categories.is_empty();
        let plot_cell = self.new_thread.stats.plot.clone();
        let width_cell = self.new_thread.stats.width.clone();
        let hover_plot = plot_cell.clone();
        let spec = PaintSpec {
            view: prefs.view,
            snapshot: snapshot.clone(),
            pal,
            elapsed,
            phase,
            reduce_motion,
            hover_idx: self.new_thread.stats.hover_idx,
            hover_cell: self.new_thread.stats.hover_cell,
            hover_cat: self.new_thread.stats.hover_cat,
        };
        let cal_weeks = snapshot.calendar_weeks.max(1);
        let bucket_len = snapshot.buckets.len();
        let view_mode = prefs.view;

        let chart_canvas = div()
            .id("new-thread-stats-canvas")
            .relative()
            .flex_1()
            .min_w_0()
            .h(px(116.))
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, window, cx| {
                        paint_horizon_canvas(&spec, &plot_cell, &width_cell, bounds, window, cx)
                    },
                )
                .size_full(),
            )
            .on_mouse_move(cx.listener(move |this, e: &MouseMoveEvent, _, cx| {
                let Some(b) = hover_plot.get().filter(|b| b.contains(&e.position)) else {
                    if this.new_thread.stats.hover_idx.take().is_some()
                        || this.new_thread.stats.hover_cell.take().is_some()
                    {
                        cx.notify();
                    }
                    return;
                };
                let rel_x = (f32::from(e.position.x - b.origin.x)
                    / f32::from(b.size.width).max(1.))
                .clamp(0., 0.9999);
                if view_mode == StatsView::Grid {
                    let top_pad = style::zoomed(15.);
                    let py = f32::from(e.position.y - b.origin.y) - top_pad;
                    let grid_h = (f32::from(b.size.height) - top_pad - style::zoomed(2.)).max(1.);
                    let cell = if py >= 0. && py < grid_h {
                        let col = (rel_x * cal_weeks as f32).floor() as usize;
                        let row = ((py / grid_h) * 7.).floor() as usize;
                        Some((col.min(cal_weeks - 1), row.min(6)))
                    } else {
                        None
                    };
                    if this.new_thread.stats.hover_cell != cell {
                        this.new_thread.stats.hover_cell = cell;
                        this.new_thread.stats.hover_idx = None;
                        cx.notify();
                    }
                } else if bucket_len > 0 {
                    let idx = if view_mode == StatsView::Graph && bucket_len > 1 {
                        ((rel_x * (bucket_len - 1) as f32).round() as usize).min(bucket_len - 1)
                    } else {
                        ((rel_x * bucket_len as f32).floor() as usize).min(bucket_len - 1)
                    };
                    if this.new_thread.stats.hover_idx != Some(idx) {
                        this.new_thread.stats.hover_idx = Some(idx);
                        this.new_thread.stats.hover_cell = None;
                        cx.notify();
                    }
                }
            }))
            .on_hover(cx.listener(|this, over: &bool, _, cx| {
                if !*over
                    && (this.new_thread.stats.hover_idx.take().is_some()
                        || this.new_thread.stats.hover_cell.take().is_some())
                {
                    cx.notify();
                }
            }));

        let mut chart_row = h_flex()
            .w_full()
            .items_center()
            .gap(px(18.))
            .child(chart_canvas);
        if show_rail {
            chart_row = chart_row.child(self.render_breakdown_rail(&snapshot, pal, cx));
        }

        // 3. Controls cleanly anchored at the very bottom.
        let controls_row = self.render_controls_bar(&prefs, pal, cx);

        div()
            .id("new-thread-stats-horizon")
            .test_support()
            .w_full()
            .flex_none()
            .px(px(26.))
            .pt(px(8.))
            .pb(px(13.))
            .child(
                v_flex()
                    .w_full()
                    .gap(px(9.))
                    .child(kpis_row)
                    .child(chart_row)
                    .child(controls_row),
            )
            .into_any_element()
    }

    fn active_hover_readout(&self, snap: &StatsSnapshot, view: StatsView) -> Option<String> {
        if view == StatsView::Grid {
            let (col, row) = self.new_thread.stats.hover_cell?;
            let cell: &CalendarCell = snap
                .calendar
                .iter()
                .find(|c| c.col == col && c.row == row && !c.future)?;
            return Some(format!(
                "{} · {} · {}",
                cell.label, cell.detail_main, cell.detail_sub
            ));
        }
        let idx = self.new_thread.stats.hover_idx?;
        let b: &StatBucket = snap.buckets.get(idx)?;
        Some(format!(
            "{} · {} · {}",
            b.label, b.detail_main, b.detail_sub
        ))
    }

    fn render_breakdown_rail(
        &self,
        snap: &StatsSnapshot,
        pal: HorizonPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let max_tot = snap
            .categories
            .iter()
            .map(|c| c.total)
            .max()
            .unwrap_or(0)
            .max(1);
        let hovered = self.new_thread.stats.hover_cat;
        let heading = if snap.approx_token_breakdown {
            format!("{} (est.)", snap.category_heading)
        } else {
            snap.category_heading.clone()
        };
        let mut col = v_flex()
            .w(px(248.))
            .flex_none()
            .border_l_1()
            .border_color(pal.hairline)
            .pl(px(16.))
            .gap(px(5.))
            .child(
                div()
                    .text_size(px(10.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(pal.faint)
                    .child(heading),
            );
        for (idx, cat) in snap.categories.iter().enumerate() {
            let frac = (cat.total as f64 / max_tot as f64).clamp(0.02, 1.) as f32;
            let bar_col = if snap.is_paired && snap.categories.len() == 2 {
                if idx == 0 {
                    pal.accent
                } else {
                    pal.second
                }
            } else {
                pal.categories[idx % pal.categories.len()]
            };
            let dim = hovered.is_some() && hovered != Some(idx);
            col = col.child(
                h_flex()
                    .id(("stats-cat-row", idx))
                    .items_center()
                    .gap(px(8.))
                    .opacity(if dim { 0.35 } else { 1. })
                    .on_hover(cx.listener(move |this, over: &bool, _, cx| {
                        let next = if *over { Some(idx) } else { None };
                        if this.new_thread.stats.hover_cat != next {
                            this.new_thread.stats.hover_cat = next;
                            cx.notify();
                        }
                    }))
                    .child(
                        div()
                            .w(px(88.))
                            .flex_none()
                            .text_size(px(11.))
                            .text_color(pal.label)
                            .truncate()
                            .child(cat.name.clone()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .h(px(5.5))
                            .rounded(px(3.))
                            .bg(pal.hairline)
                            .overflow_hidden()
                            .child(div().h_full().w(relative(frac)).rounded(px(3.)).bg(bar_col)),
                    )
                    .child(
                        div()
                            .w(px(44.))
                            .flex_none()
                            .text_right()
                            .text_size(px(10.5))
                            .font_features(tabular())
                            .text_color(pal.muted)
                            .child(cat.formatted.clone()),
                    ),
            );
        }
        col
    }

    fn render_controls_bar(
        &self,
        prefs: &NewThreadStatsPrefs,
        pal: HorizonPalette,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let app = cx.entity().downgrade();
        let compact = self.new_thread.is_compact();
        let tuck_range = self.new_thread.pane_width < 500.;
        let controls = if compact {
            h_flex()
                .items_center()
                .gap(px(6.))
                .child(render_view_menu(app.clone(), prefs.view))
                .child(render_metric_menu(app.clone(), prefs.metric))
                .when(!tuck_range, |row| {
                    row.child(render_range_menu(app.clone(), prefs.range))
                })
                .child(render_more_menu(
                    app,
                    prefs,
                    tuck_range.then_some(prefs.range),
                ))
        } else {
            self.render_full_controls(prefs, pal, cx)
        };

        let hide_btn = h_flex()
            .id("new-thread-stats-hide")
            .test_support()
            .role(Role::Button)
            .aria_label("Hide activity stats")
            .cursor_pointer()
            .items_center()
            .gap(px(4.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(6.))
            .text_size(px(11.5))
            .text_color(pal.muted)
            .hover(|s| s.bg(style::primary_opacity(cx, 0.06)).text_color(pal.label))
            .tip("Collapse activity stats to the bottom pill")
            .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                this.update_new_thread_stats(|p| p.open = false, cx);
            }))
            .when(self.new_thread.pane_width >= 600., |b| b.child("Hide"))
            .child(icons::symbol("chevron.down").with_size(px(10.)));

        h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap(px(8.))
            .pt(px(8.))
            .border_t_1()
            .border_color(pal.hairline)
            .child(controls)
            .child(hide_btn)
    }

    fn render_full_controls(
        &self,
        prefs: &NewThreadStatsPrefs,
        pal: HorizonPalette,
        cx: &mut Context<Self>,
    ) -> Div {
        let app = cx.entity().downgrade();
        let seg_bg = style::primary_opacity(cx, 0.04);
        let seg_active = style::primary_opacity(cx, 0.11);

        // Format pills: Grid · Tiles · Bars · Graph
        let view_pills = h_flex()
            .p(px(2.))
            .gap(px(1.))
            .rounded(px(7.))
            .bg(seg_bg)
            .border_1()
            .border_color(pal.hairline)
            .children(StatsView::ALL.into_iter().map(|v| {
                let on = prefs.view == v;
                div()
                    .id(ElementId::Name(format!("stats-view-{}", v.label()).into()))
                    .test_support()
                    .role(Role::Tab)
                    .aria_toggled(if on { Toggled::True } else { Toggled::False })
                    .cursor_pointer()
                    .px(px(8.))
                    .py(px(2.5))
                    .rounded(px(5.))
                    .text_size(px(11.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if on { pal.label } else { pal.muted })
                    .when(on, |el| el.bg(seg_active))
                    .when(!on, |el| el.hover(|s| s.text_color(pal.label)))
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        this.update_new_thread_stats(|p| select_view(p, v), cx);
                    }))
                    .child(v.label())
            }));

        // Metric, breakdown & range menus
        let metric_btn = render_metric_menu(app.clone(), prefs.metric);
        let breakdown_btn = render_breakdown_menu(app.clone(), prefs.breakdown);
        let range_btn = render_range_menu(app, prefs.range);

        // Periodicity pills: Hour · Day · Week · Month
        let period_pills = h_flex()
            .p(px(2.))
            .gap(px(1.))
            .rounded(px(7.))
            .bg(seg_bg)
            .border_1()
            .border_color(pal.hairline)
            .children(StatsPeriod::ALL.into_iter().map(|per| {
                let on = prefs.period == per;
                div()
                    .id(ElementId::Name(
                        format!("stats-period-{}", per.label()).into(),
                    ))
                    .test_support()
                    .role(Role::Tab)
                    .aria_toggled(if on { Toggled::True } else { Toggled::False })
                    .cursor_pointer()
                    .px(px(7.))
                    .py(px(2.5))
                    .rounded(px(5.))
                    .text_size(px(11.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if on { pal.label } else { pal.muted })
                    .when(on, |el| el.bg(seg_active))
                    .when(!on, |el| el.hover(|s| s.text_color(pal.label)))
                    .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                        this.update_new_thread_stats(|p| select_period(p, per), cx);
                    }))
                    .child(per.label())
            }));

        h_flex()
            .items_center()
            .flex_wrap()
            .gap(px(6.))
            .child(view_pills)
            .child(metric_btn)
            .child(breakdown_btn)
            .child(range_btn)
            .child(period_pills)
    }

    fn render_collapsed_pill(
        &self,
        snap: &StatsSnapshot,
        pal: HorizonPalette,
        phase: f32,
        reduce_motion: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let recent = snap.pill_recent.clone();
        let mini_canvas = canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                if !bounds.intersects(&window.content_mask().bounds) || recent.is_empty() {
                    return;
                }
                let z = style::zoomed;
                let left = f32::from(bounds.origin.x);
                let top = f32::from(bounds.origin.y);
                let width = f32::from(bounds.size.width).max(1.);
                let height = f32::from(bounds.size.height).max(1.);
                let n = recent.len();
                let step = width / n as f32;
                let sz = (step - z(2.)).clamp(z(3.), z(7.));
                let y = top + (height - sz) / 2.;
                let sweep = if reduce_motion {
                    -100.
                } else {
                    ((phase * 0.28) % 1.6) * n as f32 - 2.
                };
                for (i, &ratio) in recent.iter().enumerate() {
                    let x = left + i as f32 * step + (step - sz) / 2.;
                    let col = if ratio <= 0.01 {
                        pal.empty_slot
                    } else {
                        let idx = ((ratio * 4.).ceil() as usize).clamp(1, 4) - 1;
                        pal.scale[idx]
                    };
                    paint_rounded_rect(x, y, sz, sz, z(1.8), col, window);
                    if ratio > 0.01 {
                        let sd = (i as f32 - sweep).abs();
                        if sd < 2.5 {
                            paint_rounded_rect(
                                x,
                                y,
                                sz,
                                sz,
                                z(1.8),
                                hsla(0., 0., 1., (1. - sd / 2.5) * 0.3),
                                window,
                            );
                        }
                    }
                }
            },
        )
        .w(px(168.))
        .h(px(14.));

        div()
            .w_full()
            .flex_none()
            .pb(px(14.))
            .flex()
            .justify_center()
            .child(
                h_flex()
                    .id("new-thread-stats-pill")
                    .test_support()
                    .role(Role::Button)
                    .aria_label("Show activity stats")
                    .cursor_pointer()
                    .items_center()
                    .gap(px(10.))
                    .px(px(14.))
                    .py(px(6.))
                    .rounded_full()
                    .bg(pal.pill_bg)
                    .border_1()
                    .border_color(pal.hairline)
                    .hover(|s| s.border_color(pal.accent.opacity(0.55)))
                    .tip("Expand activity stats (threads & tokens)")
                    .on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
                        this.new_thread.page_scroll.scroll_to_bottom();
                        this.update_new_thread_stats(|p| p.open = true, cx);
                    }))
                    .child(
                        div()
                            .flex_none()
                            .size(px(6.))
                            .rounded(px(2.))
                            .bg(pal.accent),
                    )
                    .when(self.new_thread.pane_width >= 520., |row| {
                        row.child(mini_canvas)
                    })
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_features(tabular())
                            .text_color(pal.muted)
                            .child(snap.pill_summary.clone()),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .font_features(tabular())
                            .text_color(pal.accent)
                            .child(snap.pill_streak.clone()),
                    )
                    .child(
                        icons::symbol("chevron.up")
                            .with_size(px(10.))
                            .text_color(pal.faint),
                    ),
            )
            .into_any_element()
    }
}
