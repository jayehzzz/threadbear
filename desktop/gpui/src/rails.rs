// The columns of buttons down the window's edges: the activity bar on the left
// (ActivityBar.swift) and the rail of the thread's panels on the right
// (PanelsView.swift's PanelRail). Each button is the Swift app's ActivityButton:
// a grey icon in a 32 pt square, a faint square behind it on hover, lit when it's
// what's on show, with a small count or a dot in its corner. The left bar's also
// have their name under the icon (Mike picked it from four, 11 Dec, as the bar
// had grown to ten icons), in a window tall enough for them all.
use crate::app::Threadbear;
use crate::shell::{self, SidebarMode};
use crate::style::px;
use crate::tips::Tip as _;
use crate::{icons, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{v_flex, ActiveTheme as _, Icon, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Instant;
use threadbear_core::juice;
use threadbear_core::left_bar::Button as LeftButton;
use threadbear_core::shortcuts::ShortcutCommand;
use threadbear_core::task_views::BadgeColor;
use threadbear_core::updates::NextVersion;

/// The left bar's width: room for a name under each icon (set when the
/// longest was "Connectors", a button here until later on 11 Dec 2026). The
/// same in a short window, where the names go, so the
/// panels beside it don't jump sideways as the window is resized.
pub(crate) const BAR_WIDTH: f32 = 68.;
/// The right rail's (`ActivityBar.width`): bare icons, as a patch's panel
/// can be called anything.
const RIGHT_RAIL_WIDTH: f32 = 44.;
pub(crate) const BUTTON: f32 = 32.;
/// A button with its name under it.
const NAMED_WIDTH: f32 = 56.;
const NAMED_HEIGHT: f32 = 44.;
/// The icon's part of a named button, which its count, dot and star sit on.
const NAMED_ICON_HEIGHT: f32 = 24.;
/// Above a named button's icon.
const NAMED_TOP: f32 = 2.5;
/// Between the bar's buttons, and what's left under the last one.
const GAP: f32 = 4.;
/// Between named buttons: enough that each name reads as its own icon's, not
/// the next one's (Mike found 4 "a little too crowded" and picked 10 from
/// three, 11 Dec).
const NAMED_GAP: f32 = 10.;
const FOOT_PAD: f32 = 10.;
/// The least between the views and the foot.
const SPACE: f32 = 8.;

/// Whether a bar `height` tall has room for a name under every button,
/// `views` of them at the top and `foot` at the bottom. `zoomed` is a size at
/// the zoom `height` was measured at (`style::zoomed`). Too short for that and
/// they all go bare, the whole bar at once: half of them named would read as
/// two kinds of button.
fn names_fit(height: f32, views: usize, foot: usize, zoomed: impl Fn(f32) -> f32) -> bool {
    let buttons = (views + foot) as f32;
    // The gaps between the views, and around the grip, the views, the space
    // and each of the foot's.
    let gaps = (views.saturating_sub(1) + foot + 2) as f32;
    height
        >= zoomed(crate::header::HEADER_HEIGHT)
            + buttons * zoomed(NAMED_HEIGHT)
            + gaps * zoomed(NAMED_GAP)
            + zoomed(SPACE)
            + zoomed(FOOT_PAD)
}

/// What one button says and does, built fresh each frame.
pub(crate) struct RailButton {
    pub(crate) id: SharedString,
    pub(crate) symbol: &'static str,
    /// Its name, drawn under the icon (the left bar's, with room for them).
    pub(crate) label: Option<&'static str>,
    /// Drawn instead of `symbol`: a patch panel's own icon and origin badge.
    pub(crate) face: Option<AnyElement>,
    pub(crate) tip: String,
    /// What a screen reader (and automation) calls it, when the tip says
    /// more than its name: Tasks' tip carries its counts.
    pub(crate) aria: Option<String>,
    pub(crate) badge: Option<usize>,
    /// Tasks' badges in place of `badge` (`task_badge.rs`): each colour's
    /// count, red, amber then blue, only those over 0. Stacked down the
    /// icon's corner, over the button without moving anything in it.
    pub(crate) stack: Vec<(BadgeColor, usize)>,
    pub(crate) dot: bool,
    pub(crate) quiet_dot: bool,
    /// Small accent blue star in the bottom-right corner when something inside
    /// needs action (shown even alongside a count badge).
    pub(crate) star: bool,
    pub(crate) active: bool,
    /// Its key, shown beside it while ⌘ is held (key_hints.rs).
    pub(crate) hint: Option<String>,
    pub(crate) hint_placement: crate::key_hints::Placement,
    /// One of the views (Threads, Scheduled, Projects, Librarian), whose lit
    /// square slides between them; and whether it's sliding this frame.
    pub(crate) view: bool,
    pub(crate) lit_sliding: bool,
}

impl RailButton {
    fn new(
        id: impl Into<SharedString>,
        symbol: &'static str,
        title: impl Into<String>,
        active: bool,
    ) -> Self {
        Self {
            id: id.into(),
            symbol,
            label: None,
            face: None,
            tip: title.into(),
            aria: None,
            badge: None,
            stack: Vec::new(),
            dot: false,
            quiet_dot: false,
            star: false,
            active,
            hint: None,
            hint_placement: crate::key_hints::Placement::After,
            view: false,
            lit_sliding: false,
        }
    }

    /// With `label` under its icon, while the bar is showing names.
    fn named(mut self, label: &'static str, names: bool) -> Self {
        self.label = names.then_some(label);
        self
    }
}

thread_local! {
    /// When each button was last clicked, for its bounce. The window draws
    /// on one thread.
    static TAPS: RefCell<HashMap<SharedString, Instant>> = RefCell::new(HashMap::new());
    /// Whether each button's count and dot showed last time it was drawn,
    /// and when the one showing turned up, to pop it in.
    static SHOWN: RefCell<HashMap<String, (bool, Option<Instant>)>> = RefCell::new(HashMap::new());
    /// The view buttons' lit square: where each button was laid out this
    /// frame, the one lit, and the square on its way from the last one.
    static LIT: RefCell<Lit> = RefCell::new(Lit::default());
    /// Whether the left bar last drew its buttons' names, for the dump.
    static NAMES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[derive(Default)]
struct Lit {
    bounds: HashMap<SharedString, Bounds<Pixels>>,
    key: Option<SharedString>,
    slide: Option<(SharedString, Instant)>,
}

/// Says which view's button is lit, before they're drawn, and whether its
/// square is sliding there from the last one (`Juice.selection` over the
/// square matched across the bar; Mike picked it, 13 Nov). Not under Reduce
/// Motion, where it jumps.
fn lit(key: Option<SharedString>, reduce: bool) -> bool {
    LIT.with(|lit| {
        let mut lit = lit.borrow_mut();
        if lit.key != key {
            let from = lit
                .key
                .take()
                .filter(|from| !reduce && key.is_some() && lit.bounds.contains_key(from));
            lit.slide = from.map(|from| (from, Instant::now()));
            lit.key = key;
        }
        if lit
            .slide
            .as_ref()
            .is_some_and(|(_, at)| at.elapsed() >= juice::LIT_SLIDE)
        {
            lit.slide = None;
        }
        lit.slide.is_some()
    })
}

/// The lit square on its way, under the view buttons: their column's first
/// child, so it paints before them, once they've all been placed.
fn lit_marker(color: Hsla) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_, _, window, _| {
            LIT.with(|lit| {
                let lit = lit.borrow();
                let (Some(to), Some((from, at))) = (lit.key.as_ref(), lit.slide.as_ref()) else {
                    return;
                };
                let (Some(a), Some(b)) = (lit.bounds.get(from), lit.bounds.get(to)) else {
                    return;
                };
                let t = juice::snappy(at.elapsed().as_secs_f32(), juice::LIT_RESPONSE);
                let mix = |x: Pixels, y: Pixels| x + (y - x) * t;
                let bounds = Bounds::new(
                    point(mix(a.origin.x, b.origin.x), mix(a.origin.y, b.origin.y)),
                    b.size,
                );
                window.paint_quad(fill(bounds, color).corner_radii(px(style::RAIL_CORNER)));
                window.request_animation_frame();
            })
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

/// The icon, pressing in and bouncing back after a click (`ActivityButton`'s
/// taps): to 0.82 in 0.08 s, then a bouncy spring home.
fn bouncing(id: &SharedString, icon: Icon) -> AnyElement {
    let Some(at) = TAPS
        .with(|t| t.borrow().get(id).copied())
        .filter(|at| at.elapsed() < juice::RAIL_BOUNCE)
    else {
        return icon.into_any_element();
    };
    let length = juice::RAIL_BOUNCE;
    icon.with_animation(
        SharedString::from(format!("rail-bounce-{id}-{at:?}")),
        Animation::new(length),
        move |icon, t| {
            let scale = juice::rail_bounce(t * length.as_secs_f32());
            icon.transform(Transformation::scale(size(scale, scale)))
        },
    )
    .into_any_element()
}

/// The Updates icon as the next version stands, so a glance says it
/// without opening the panel (`next_version`): a quarter of a ring going
/// round its circle while it builds, and filled green once it's ready, popping
/// in as the dot does. None for the plain icon. Mike picked these from three
/// on 19 Nov (review d3ac73e3), after a week of opening Updates to look.
fn updates_face(next: NextVersion, cx: &App) -> Option<AnyElement> {
    let ready_pop = turned_up("updates-ready".to_owned(), next == NextVersion::Ready);
    match next {
        NextVersion::None => None,
        NextVersion::Coming => {
            let faint = style::secondary_text(cx).opacity(0.35);
            let ring = crate::spinner::TurningArc::new(UPDATES_RING, cx.theme().foreground)
                .sweep(0.25)
                .outside_threads();
            Some(
                div()
                    .relative()
                    .size(px(15.))
                    .child(
                        icons::symbol("arrow.down.circle")
                            .with_size(px(15.))
                            .text_color(faint),
                    )
                    .child(
                        div()
                            .absolute()
                            .top(px((15. - UPDATES_RING) / 2.))
                            .left(px((15. - UPDATES_RING) / 2.))
                            .child(ring),
                    )
                    .into_any_element(),
            )
        }
        NextVersion::Ready => {
            let reduce = cx.reduce_motion();
            let pop_length = if reduce {
                juice::POP_REDUCED
            } else {
                juice::POP
            };
            let green = div()
                .size(px(14.))
                .rounded_full()
                .flex()
                .items_center()
                .justify_center()
                .bg(style::tick_green(cx))
                .child(
                    icons::symbol("arrow.down")
                        .with_size(px(9.))
                        .text_color(cx.theme().background),
                );
            Some(match ready_pop {
                Some(at) => green
                    .with_animation(
                        SharedString::from(format!("rail-updates-ready-{at:?}")),
                        Animation::new(pop_length),
                        move |g, t| {
                            let (scale, opacity) = juice::pop_in(pop_length.mul_f32(t), reduce);
                            g.size(px(14. * scale)).opacity(opacity)
                        },
                    )
                    .into_any_element(),
                None => green.into_any_element(),
            })
        }
    }
}

/// The ring's side, as TurningArc reckons it (3 in from the sides): the
/// icon's own circle at 15 points.
const UPDATES_RING: f32 = 15.5;

/// When the count or dot at `key` turned up, while it's still popping in
/// (`Juice.popIn`): it pops only on turning up, not when the app first draws
/// it, nor when it changes number (that rolls).
fn turned_up(key: String, shown: bool) -> Option<Instant> {
    SHOWN.with(|m| {
        let mut m = m.borrow_mut();
        let entry = m.entry(key).or_insert((shown, None));
        if shown && !entry.0 {
            entry.1 = Some(Instant::now());
        }
        entry.0 = shown;
        if !shown {
            entry.1 = None;
        }
        entry.1.filter(|at| at.elapsed() < juice::POP)
    })
}

/// What a rail button shows in its corner.
#[derive(Debug, PartialEq, Eq)]
enum Corner {
    Nothing,
    Count(usize),
    Dot,
}

/// Something that needs Mike (`dot`, the accent) shows its dot even over a
/// count: a count only says what's there, the blue dot that he's needed. The
/// Librarian's queue count hid its "rule change waiting" dot, and Mike asked
/// for the blue dot whenever something needs him (1 Dec 2026). A grey quiet
/// dot still gives way to a count.
fn corner(badge: Option<usize>, dot: bool, quiet_dot: bool) -> Corner {
    if dot {
        return Corner::Dot;
    }
    match badge {
        Some(n) if n > 0 => Corner::Count(n),
        _ if quiet_dot => Corner::Dot,
        _ => Corner::Nothing,
    }
}

/// The small accent star at an icon's bottom-right corner, when something
/// inside needs action: bottom-left beside a stack of Tasks badges, which
/// come down the right.
fn star(named: bool, left: bool, cx: &App) -> Div {
    div()
        .absolute()
        // Clear of the name under it.
        .bottom(px(if named { 1. } else { -1. }))
        .map(|s| {
            if left {
                s.left(px(-2.))
            } else {
                s.right(px(-2.))
            }
        })
        .size(px(12.))
        .rounded_full()
        .bg(cx.theme().background)
        .flex()
        .items_center()
        .justify_center()
        .child(
            icons::symbol("star.fill")
                .with_size(px(9.))
                .text_color(style::control_accent(cx)),
        )
}

/// A count pill's height, and how far above the icon's top it sits.
const PILL: f32 = 14.;
const PILL_TOP: f32 = -2.;
/// A short window's stacked pills: smaller, and overlapping by their rings,
/// so three stay within the 32 pt button.
const SHORT_PILL: f32 = 12.;
/// How far a pill pokes out past the icon's right edge: a lone count's, and
/// a named button's stack, a little further out so the third pill only
/// grazes the end of the name under the icon.
const PILL_OUT: f32 = 3.;
const NAMED_STACK_OUT: f32 = 10.;

/// Where each of `count` stacked pills sits, down from the icon's top, and
/// how tall: in a named button 1 pt apart (their rings touching) down past
/// the name's right end if there are three; on a bare one overlapping by
/// their rings, the last ending inside the button.
fn stack_places(count: usize, named: bool) -> Vec<(f32, f32)> {
    let (size, step) = if named {
        (PILL, PILL - 1.)
    } else {
        (SHORT_PILL, SHORT_PILL - 2.)
    };
    (0..count)
        .map(|i| (PILL_TOP + step * i as f32, size))
        .collect()
}

/// Tasks' badges, red, amber then blue down the icon's corner, each popping
/// in when it turns up as a lone count does.
fn stack_pills(
    key: &SharedString,
    stack: &[(BadgeColor, usize)],
    named: bool,
    cx: &mut Context<Threadbear>,
) -> Vec<AnyElement> {
    // Every colour, shown or not, so one that comes back pops in again.
    let pops: Vec<(BadgeColor, Option<Instant>)> = BadgeColor::ALL
        .into_iter()
        .map(|c| {
            let shown = stack.iter().any(|(s, _)| *s == c);
            (c, turned_up(format!("badge-{key}-{}", c.wire()), shown))
        })
        .collect();
    let places = stack_places(stack.len(), named);
    // Drawn bottom first, so each sits over the ring of the one below and
    // red, the top one, is whole.
    stack
        .iter()
        .zip(places)
        .rev()
        .map(|((color, count), (top, size))| {
            let pop = pops
                .iter()
                .find(|(c, _)| c == color)
                .and_then(|(_, at)| *at);
            let pill_key: SharedString = format!("{key}-{}", color.wire()).into();
            let out = if named { NAMED_STACK_OUT } else { PILL_OUT };
            count_pill(&pill_key, *count, Some(*color), (top, out, size), pop, cx)
        })
        .collect()
}

/// A count at an icon's top-right corner, `top` down from it, `out` past
/// its right edge and `size` tall: grey in an outline, or filled in a Tasks badge's colour and ringed
/// in the bar's colour to cut it from the icon and the pill under it. It
/// rolls to a new number (row_motion.rs), as the Swift badge does, and
/// grows in when it has just turned up (`pop`).
fn count_pill(
    key: &SharedString,
    count: usize,
    color: Option<BadgeColor>,
    (top, out, size): (f32, f32, f32),
    pop: Option<Instant>,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let reduce = cx.reduce_motion();
    let pop_length = if reduce {
        juice::POP_REDUCED
    } else {
        juice::POP
    };
    let background = cx.theme().background;
    let text_size = if size < PILL { 8. } else { 9. };
    let text = crate::row_motion::rolling(&format!("rail-{key}"), count, size - 2., reduce, |n| {
        div()
            .child(if n > 99 {
                "99+".to_string()
            } else {
                n.to_string()
            })
            .into_any_element()
    });
    // Grey, not accent: a count of what's there, not an alarm.
    let (fill, ring, ink) = match color {
        Some(c) => (style::badge_fill(c, cx), background, style::badge_ink(c)),
        None => (background, style::hairline(cx), style::secondary_text(cx)),
    };
    let pill = div()
        .absolute()
        .top(px(top))
        .right(px(-out))
        .min_w(px(size))
        .h(px(size))
        .px(px(size / 4.))
        .flex()
        .items_center()
        .justify_center()
        .rounded_full()
        .bg(fill)
        .border_1()
        .border_color(ring)
        .text_size(px(text_size))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(ink)
        .child(text);
    match pop {
        // Turning up: it grows from a fifth of its size about its middle,
        // drawn smaller rather than scaled (GPUI can't scale a box).
        Some(at) => pill
            .with_animation(
                SharedString::from(format!("rail-badge-pop-{key}-{at:?}")),
                Animation::new(pop_length),
                move |pill, t| {
                    let (scale, opacity) = juice::pop_in(pop_length.mul_f32(t), reduce);
                    let grow = size * (1. - scale) / 2.;
                    pill.top(px(top + grow))
                        .right(px(-out + grow))
                        .min_w(px(size * scale))
                        .h(px(size * scale))
                        .px(px(size / 4. * scale))
                        .text_size(px(text_size * scale))
                        .opacity(opacity)
                },
            )
            .into_any_element(),
        None => pill.into_any_element(),
    }
}

/// `ActivityButton`: an icon, the hover square, a lit square for the view on
/// show, and a count or a dot in the corner.
fn rail_button(
    button: RailButton,
    on_click: impl Fn(&mut Threadbear, &mut Window, &mut Context<Threadbear>) + 'static,
    cx: &mut Context<Threadbear>,
) -> AnyElement {
    let (fg, secondary) = (cx.theme().foreground, style::secondary_text(cx));
    let hover_fill = style::sidebar_hover(cx);
    let active_fill = style::primary_opacity(cx, 0.08);
    let background = cx.theme().background;
    let dot_color = if button.dot {
        style::accent(cx)
    } else {
        secondary
    };
    let color = if button.active { fg } else { secondary };
    let label: SharedString = button.aria.unwrap_or_else(|| button.tip.clone()).into();
    let tip_text: SharedString = button.tip.into();
    let tip_for_tooltip = tip_text;
    let badge_key = button.id.clone();
    let tapped = button.id.clone();
    let named = button.label.is_some();
    let face = match button.face {
        Some(face) => face,
        None => bouncing(
            &button.id,
            icons::symbol(button.symbol).with_size(px(if named { 16. } else { 15. })),
        ),
    };
    // The icon, with the count, dot and star at its corners: all of a bare
    // button, and the top of a named one.
    let mut icon = div()
        .relative()
        .flex_none()
        .w(px(BUTTON))
        .h(px(if named { NAMED_ICON_HEIGHT } else { BUTTON }))
        .flex()
        .items_center()
        .justify_center()
        .child(face);
    // A view button notes where it is for the lit square to slide between.
    let placed = button.id.clone();
    let marker = canvas(
        move |bounds, _, _| LIT.with(|lit| lit.borrow_mut().bounds.insert(placed.clone(), bounds)),
        |_, _, _, _| {},
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full();
    let el = div()
        .id(button.id)
        .relative()
        .flex_none()
        .flex()
        .items_center()
        .map(|s| {
            if named {
                s.w(px(NAMED_WIDTH))
                    .h(px(NAMED_HEIGHT))
                    .flex_col()
                    .pt(px(NAMED_TOP))
            } else {
                s.size(px(BUTTON)).justify_center()
            }
        })
        .rounded(px(style::RAIL_CORNER))
        .text_color(color)
        // Not while its lit square slides here: `lit_marker` draws it then.
        .when(button.active && !button.lit_sliding, |s| s.bg(active_fill))
        .when(!button.active, |s| {
            s.hover(move |h| h.bg(hover_fill).text_color(fg))
        })
        .test_support()
        .role(Role::Button)
        .aria_toggled(if button.active {
            Toggled::True
        } else {
            Toggled::False
        })
        .aria_label(label)
        // None while its own popover is open, which the tip would cover.
        .when(!tip_for_tooltip.is_empty(), |s| s.tip(tip_for_tooltip))
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
            if !cx.reduce_motion() {
                TAPS.with(|t| t.borrow_mut().insert(tapped.clone(), Instant::now()));
            }
            on_click(this, window, cx)
        }))
        .when(button.view, |s| s.child(marker));
    let reduce = cx.reduce_motion();
    let pop_length = if reduce {
        juice::POP_REDUCED
    } else {
        juice::POP
    };
    let shows = corner(button.badge, button.dot, button.quiet_dot);
    let badge_shown = matches!(shows, Corner::Count(_));
    let badge_pop = turned_up(format!("badge-{badge_key}"), badge_shown);
    let dot_pop = turned_up(format!("dot-{badge_key}"), shows == Corner::Dot);
    if let Corner::Count(badge) = shows {
        icon = icon.child(count_pill(
            &badge_key,
            badge,
            None,
            (PILL_TOP, PILL_OUT, PILL),
            badge_pop,
            cx,
        ));
    }
    // Tasks' badges go over the whole button, the name too, laid where the
    // icon is: they move and pad nothing.
    let stack = (!button.stack.is_empty() && !button.dot).then(|| {
        div()
            .absolute()
            .top(px(if named { NAMED_TOP } else { 0. }))
            .left(px(if named {
                (NAMED_WIDTH - BUTTON) / 2.
            } else {
                0.
            }))
            .w(px(BUTTON))
            .h(px(if named { NAMED_ICON_HEIGHT } else { BUTTON }))
            .children(stack_pills(&badge_key, &button.stack, named, cx))
    });
    if shows == Corner::Dot {
        let dot = div()
            .absolute()
            .top(px(1.))
            .right(px(1.))
            .size(px(7.))
            .rounded_full()
            .bg(dot_color)
            .border_1()
            .border_color(background);
        icon = match dot_pop {
            Some(at) => icon.child(dot.with_animation(
                SharedString::from(format!("rail-dot-pop-{badge_key}-{at:?}")),
                Animation::new(pop_length),
                move |dot, t| {
                    let (scale, opacity) = juice::pop_in(pop_length.mul_f32(t), reduce);
                    let grow = 7. * (1. - scale) / 2.;
                    dot.top(px(1. + grow))
                        .right(px(1. + grow))
                        .size(px(7. * scale))
                        .opacity(opacity)
                },
            )),
            None => icon.child(dot),
        };
    }
    if button.star {
        icon = icon.child(star(named, !button.stack.is_empty(), cx));
    }
    let name = button.label.map(|label| {
        div()
            .flex_none()
            .text_size(px(10.))
            .line_height(px(11.))
            .font_weight(FontWeight::MEDIUM)
            .whitespace_nowrap()
            .child(label)
    });
    // Its key beside it while ⌘ is held (`shortcutHint`).
    el.child(icon)
        .children(name)
        .children(stack)
        .children(crate::key_hints::hint(button.hint, button.hint_placement))
        .into_any_element()
}

impl Threadbear {
    pub(crate) fn shortcut_tip(&self, title: &str, command: ShortcutCommand) -> String {
        match self.shortcuts.key(command) {
            Some(key) => format!("{title} ({})", key.display()),
            None => title.to_string(),
        }
    }

    /// A command's key as the menus show it ("⌘1"), if it has one.
    pub(crate) fn shortcut_display(&self, command: ShortcutCommand) -> Option<String> {
        self.shortcuts.key(command).map(|k| k.display())
    }

    /// How much is in the Inbox, threads and tasks, for the Threads badge and pinned Inbox heading.
    pub(crate) fn inbox_count(&self, cx: &App) -> usize {
        if let Some(count) = self.inbox_count_cache.get() {
            return count;
        }
        let now = crate::now_ms();
        let count = self
            .shown_sections(cx, now)
            .iter()
            .find(|s| s.key == "inbox")
            .map_or(0, |s| s.rows.len())
            + self.inbox_tasks(cx).len();
        self.inbox_count_cache.set(Some(count));
        count
    }

    /// `WindowGrip`: the strip under the traffic lights, which moves the
    /// window as the bars beside it do, double-click zooms.
    fn window_grip(&self) -> impl IntoElement {
        div()
            .id("window-grip")
            .w_full()
            .flex_none()
            .h(px(crate::header::HEADER_HEIGHT))
            .on_mouse_down(MouseButton::Left, |e: &MouseDownEvent, window, cx| {
                if e.click_count == 2 {
                    threadbear_dock::platform::toggle_zoom(window, cx);
                } else {
                    window.start_window_move();
                }
            })
    }

    /// How many buttons the bar has just now, the views and the foot's:
    /// those this window has and Mike's rules show (left_bar.rs). One that
    /// turns up because it needs him can tip a short window's names away.
    fn activity_counts(&self, cx: &App) -> (usize, usize) {
        let shown = |buttons: &[LeftButton]| {
            buttons
                .iter()
                .filter(|b| self.left_bar_offers(**b) && self.left_bar_shows(**b, cx))
                .count()
        };
        // Threads, then Settings, always. The foot's start at Updates.
        let foot_at = LeftButton::ALL
            .iter()
            .position(|b| *b == LeftButton::Updates)
            .unwrap_or(LeftButton::ALL.len());
        let (views, foot) = LeftButton::ALL.split_at(foot_at);
        let views = 1 + shown(views);
        let foot = 1 + usize::from(self.setup_shows_icon()) + shown(foot);
        (views, foot)
    }

    /// Give the sidebar focus so Escape goes back to the inbox.
    pub(crate) fn show_activity_page(
        &mut self,
        mode: SidebarMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.unfold_threads(cx);
        self.set_mode(mode, cx);
        window.focus(&self.sidebar.focus, cx);
        crate::web_panels::keyboard_to_app(window);
    }

    /// The views at the top of the bar, the one on show lit.
    fn activity_views(&mut self, names: bool, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let inbox_count = self.inbox_count(cx);
        let mut views = vec![];
        let mode = self.mode;
        // The view on show; its button's square slides to it from the last.
        let lit_id: SharedString = match mode {
            SidebarMode::Inbox => "rail-threads",
            SidebarMode::Tasks => "rail-tasks",
            SidebarMode::Scheduled => "rail-scheduled",
            SidebarMode::Projects => "rail-projects",
            SidebarMode::Librarian => "rail-librarian",
            SidebarMode::Recipes => "rail-recipes",
            SidebarMode::LivePages => "rail-live-pages-page",
            SidebarMode::Plugins => "rail-plugins",
        }
        .into();
        let sliding = lit(Some(lit_id.clone()), cx.reduce_motion());
        let view_button = |id: &'static str, symbol: &'static str, name: &'static str, on: bool| {
            let mut button = RailButton::new(id, symbol, name, on).named(name, names);
            button.view = true;
            button.lit_sliding = sliding && button.id == lit_id;
            button
        };
        let mut button = view_button(
            "rail-threads",
            "bubble.left.and.bubble.right",
            "Threads",
            mode == SidebarMode::Inbox,
        );
        button.tip = self.shortcut_tip("Threads", ShortcutCommand::ShowInbox);
        button.hint = self.shortcut_display(ShortcutCommand::ShowInbox);
        button.badge = Some(inbox_count);
        let threads = rail_button(
            button,
            |this, _, cx| {
                let already_inbox = this.mode == SidebarMode::Inbox && !this.shows_home;
                this.unfold_threads(cx);
                this.set_mode(SidebarMode::Inbox, cx);
                if already_inbox {
                    this.scroll_sidebar_to_top(cx);
                }
            },
            cx,
        );
        views.push(self.with_left_bar_menu(threads, "rail-threads-wrap", None, cx));
        let shows = |this: &Self, b: LeftButton, cx: &App| this.left_bar_shows(b, cx);
        if self.task_workspace_on() && shows(self, LeftButton::Tasks, cx) {
            let mut button = view_button(
                "rail-tasks",
                "checklist",
                "Tasks",
                mode == SidebarMode::Tasks,
            );
            self.dress_tasks_button(&mut button);
            let tasks = rail_button(
                button,
                |this, window, cx| {
                    this.reveal_ready_tasks();
                    this.show_activity_page(SidebarMode::Tasks, window, cx)
                },
                cx,
            );
            views.push(self.with_tasks_menu(tasks, cx));
        }
        if self.schedules_supported && shows(self, LeftButton::Scheduled, cx) {
            let mut button = view_button(
                "rail-scheduled",
                "clock",
                "Scheduled",
                mode == SidebarMode::Scheduled,
            );
            button.tip = self.shortcut_tip("Scheduled", ShortcutCommand::ShowScheduled);
            button.hint = self.shortcut_display(ShortcutCommand::ShowScheduled);
            button.badge = Some(self.scheduled.active_count());
            let el = rail_button(
                button,
                |this, window, cx| this.show_activity_page(SidebarMode::Scheduled, window, cx),
                cx,
            );
            views.push(self.with_left_bar_menu(
                el,
                "rail-scheduled-wrap",
                Some(LeftButton::Scheduled),
                cx,
            ));
        }
        if self.projects_supported && shows(self, LeftButton::Projects, cx) {
            let mut button = view_button(
                "rail-projects",
                "square.stack.3d.up",
                "Projects",
                mode == SidebarMode::Projects,
            );
            button.tip = self.shortcut_tip("Projects", ShortcutCommand::ShowProjects);
            button.hint = self.shortcut_display(ShortcutCommand::ShowProjects);
            let el = rail_button(
                button,
                |this, window, cx| this.show_activity_page(SidebarMode::Projects, window, cx),
                cx,
            );
            views.push(self.with_left_bar_menu(
                el,
                "rail-projects-wrap",
                Some(LeftButton::Projects),
                cx,
            ));
        }
        if self.projects_supported && shows(self, LeftButton::Librarian, cx) {
            let button = view_button(
                "rail-librarian",
                "books.vertical",
                "Librarian",
                mode == SidebarMode::Librarian,
            );
            views.push(self.librarian_view(button, cx));
        }
        // Recipes (recipes.rs): how many are on, plus a blue star when any
        // recipe needs attention (e.g. updated habit wording to approve).
        if shows(self, LeftButton::Recipes, cx) {
            let button = view_button(
                "rail-recipes",
                "book",
                "Recipes",
                mode == SidebarMode::Recipes,
            );
            views.push(self.recipes_view(button, cx));
        }
        // Live pages (live_pages_list.rs): how many pages are on the list.
        if self.live_pages.on && shows(self, LeftButton::LivePages, cx) {
            let mut button = view_button(
                "rail-live-pages-page",
                "macwindow",
                threadbear_core::live_pages::TITLE,
                mode == SidebarMode::LivePages,
            );
            button.tip = self.shortcut_tip(
                threadbear_core::live_pages::TITLE,
                ShortcutCommand::ShowLivePages,
            );
            button.hint = self.shortcut_display(ShortcutCommand::ShowLivePages);
            button.badge = Some(self.live_pages.pages.len()).filter(|n| *n > 0);
            let el = rail_button(
                button,
                |this, window, cx| {
                    this.unfold_threads(cx);
                    this.show_live_pages(None, cx);
                    window.focus(&this.sidebar.focus, cx);
                    crate::web_panels::keyboard_to_app(window);
                },
                cx,
            );
            views.push(self.with_left_bar_menu(
                el,
                "rail-live-pages-wrap",
                Some(LeftButton::LivePages),
                cx,
            ));
        }
        // The quilt (quilt.rs): only there for a new square, unless kept.
        if self.quilt_on() && shows(self, LeftButton::Quilt, cx) {
            let button = view_button(
                "rail-quilt",
                "square.grid.2x2",
                threadbear_core::quilt::TITLE,
                self.quilt.is_open(),
            );
            views.push(self.quilt_view(button, cx));
        }
        views.extend(self.plugins_view(&view_button, cx));
        views
    }

    /// The quilt's button, with its right-click menu.
    fn quilt_view(&mut self, mut button: RailButton, cx: &mut Context<Self>) -> AnyElement {
        button.dot = self.has_new_square();
        button.tip = if button.dot {
            "Quilt: a new square".to_owned()
        } else {
            "Quilt".to_owned()
        };
        let el = rail_button(button, |this, _, cx| this.show_quilt(cx), cx);
        self.with_left_bar_menu(el, "rail-quilt-wrap", Some(LeftButton::Quilt), cx)
    }

    /// The Recipes button, with its right-click menu.
    fn recipes_view(&mut self, mut button: RailButton, cx: &mut Context<Self>) -> AnyElement {
        let attention = self
            .recipes
            .list
            .as_ref()
            .map_or(0, |l| threadbear_core::recipes::attention_count(l));
        button.tip = if attention > 0 {
            format!(
                "Recipes: {} waiting for your approval",
                if attention == 1 {
                    "1 recipe has updated wording".to_owned()
                } else {
                    format!("{attention} recipes have updated wording")
                }
            )
        } else {
            self.shortcut_tip("Recipes", ShortcutCommand::ShowRecipes)
        };
        button.hint = self.shortcut_display(ShortcutCommand::ShowRecipes);
        button.badge = self
            .recipes
            .list
            .as_ref()
            .map(|l| threadbear_core::recipes::on_count(l))
            .filter(|n| *n > 0);
        button.star = attention > 0;
        let el = rail_button(
            button,
            |this, window, cx| {
                this.unfold_threads(cx);
                let page = this.recipes.open.clone();
                this.show_recipes(page, cx);
                window.focus(&this.sidebar.focus, cx);
                crate::web_panels::keyboard_to_app(window);
            },
            cx,
        );
        self.with_left_bar_menu(el, "rail-recipes-wrap", Some(LeftButton::Recipes), cx)
    }

    /// Plugins (plugins_page.rs), while the runner has the page: a dot while
    /// one you've added wants to reach more. What your repos suggest is only
    /// counted on the page.
    fn plugins_view(
        &mut self,
        view_button: &dyn Fn(&'static str, &'static str, &'static str, bool) -> RailButton,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !self.plugins_page.on || !self.left_bar_shows(LeftButton::Plugins, cx) {
            return None;
        }
        let mut button = view_button(
            "rail-plugins",
            LeftButton::Plugins.symbol(),
            threadbear_core::plugins_page::TITLE,
            self.mode == SidebarMode::Plugins,
        );
        button.tip = self.plugins_tip();
        button.hint = self.shortcut_display(ShortcutCommand::ShowPlugins);
        button.dot = self.plugins_needing_you() > 0;
        let el = rail_button(
            button,
            |this, window, cx| {
                this.unfold_threads(cx);
                this.show_plugins_page(cx);
                window.focus(&this.sidebar.focus, cx);
                crate::web_panels::keyboard_to_app(window);
            },
            cx,
        );
        Some(self.with_left_bar_menu(el, "rail-plugins-wrap", Some(LeftButton::Plugins), cx))
    }

    /// Its name and key, or what's waiting on you.
    fn plugins_tip(&self) -> String {
        match self.plugins_needing_you() {
            0 => self.shortcut_tip(
                threadbear_core::plugins_page::TITLE,
                ShortcutCommand::ShowPlugins,
            ),
            1 => "Plugins: 1 wants to reach more, and waits for your OK".to_owned(),
            n => format!("Plugins: {n} want to reach more, and wait for your OK"),
        }
    }

    /// The Librarian's button, with its right-click menu.
    fn librarian_view(&mut self, mut button: RailButton, cx: &mut Context<Self>) -> AnyElement {
        let proposals = self.memory_vault.proposal_count();
        button.tip = if proposals > 0 {
            format!(
                "Librarian · {} waiting for your approval",
                if proposals == 1 {
                    "1 rule change".to_owned()
                } else {
                    format!("{proposals} rule changes")
                }
            )
        } else {
            self.shortcut_tip("Librarian", ShortcutCommand::ShowLibrarian)
        };
        button.hint = self.shortcut_display(ShortcutCommand::ShowLibrarian);
        // The look under way and the ones waiting (`pendingCount`); the
        // blue dot instead while a Memory Vault rule change needs your OK.
        button.badge = self.librarian.status.as_ref().map(|s| s.pending_count());
        button.dot = proposals > 0;
        let el = rail_button(
            button,
            |this, window, cx| {
                this.unfold_threads(cx);
                this.set_mode(SidebarMode::Librarian, cx);
                this.load_memory_vault(cx);
                // Its page takes the thread's place, and the list the
                // keyboard, so Esc there goes back to the Inbox.
                window.focus(&this.sidebar.focus, cx);
                crate::web_panels::keyboard_to_app(window);
            },
            cx,
        );
        self.with_left_bar_menu(el, "rail-librarian-wrap", Some(LeftButton::Librarian), cx)
    }

    /// Updates at the foot (activity_panels.rs), with its dot: the accent
    /// when only Mike can do something, grey while something sorts itself
    /// out. Then Usage and Settings. Connectors and Runners sat here too
    /// until 11 Dec 2026: Mike rarely opened them, so they're sections of
    /// Settings now, and a service that needs signing in puts its dot on the
    /// gear.
    fn activity_foot(
        &mut self,
        names: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut foot = vec![];
        // Finish setting up, with how many are left: only while something's
        // left and it isn't hidden (setup_panel.rs).
        if self.setup_shows_icon() {
            let mut button = RailButton::new(
                "rail-setup",
                "checklist",
                "Finish setting up",
                self.activity_panel_showing(shell::SETUP, cx),
            )
            .named("Setup", names);
            button.badge = Some(self.setup_checklist().left());
            foot.push(rail_button(
                button,
                |this, _, cx| this.toggle_under_threads(shell::SETUP, cx),
                cx,
            ));
        }
        if self.left_bar_shows(LeftButton::Updates, cx) {
            let mut button = RailButton::new(
                "rail-updates",
                "arrow.down.circle",
                self.updates_tooltip(),
                self.activity_panel_showing(shell::UPDATES, cx),
            )
            .named("Updates", names);
            button.dot = self.updates_dot();
            button.quiet_dot = self.updates_quiet_dot();
            button.face = updates_face(self.next_version(), cx);
            let updates = rail_button(
                button,
                |this, _, cx| this.toggle_under_threads(shell::UPDATES, cx),
                cx,
            );
            // Right-click: the app's update in a popover (updates_panel.rs).
            foot.push(self.with_update_popover(updates, window, cx));
        }
        // Usage follows the open thread provider's main logins (usage.rs).
        // The tooltip names backup capacity separately. Toggles its panel
        // under the threads, as VS Code's bar does its views.
        if self.left_bar_shows(LeftButton::Usage, cx) {
            let usage_shown = self.dock.read(cx).is_showing(shell::USAGE);
            let (pot, tip) = self.honey_pot();
            let mut button = RailButton::new(
                "rail-usage",
                "gauge.with.dots.needle.33percent",
                "Usage",
                usage_shown,
            )
            .named("Usage", names);
            button.face = Some(pot);
            button.tip = tip;
            // A login signed out, or whose sign-in ends within days, or with a
            // usage reset worth using: its row in the panel says which, with
            // Sign in… or Use a reset (usage.rs).
            button.dot = threadbear_core::usage::usage_dot(&self.logins.accounts, crate::now_ms());
            let usage = rail_button(
                button,
                |this, _, cx| this.toggle_under_threads(shell::USAGE, cx),
                cx,
            );
            foot.push(self.with_left_bar_menu(
                usage,
                "rail-usage-wrap",
                Some(LeftButton::Usage),
                cx,
            ));
        }
        // The gear has the accent dot while a Connectors service needs
        // signing in, says which under its name, and opens Settings there.
        let connectors_need = self.connectors_panel.sign_in.clone();
        let mut button = RailButton::new("rail-settings", "gearshape", "Settings", false)
            .named("Settings", names);
        button.tip = self.shortcut_tip("Settings", ShortcutCommand::Settings);
        if let Some(line) = &connectors_need {
            button.tip = format!("{}\n{line}", button.tip);
        }
        button.dot = connectors_need.is_some();
        button.hint = self.shortcut_display(ShortcutCommand::Settings);
        let settings = rail_button(
            button,
            move |this, window, cx| {
                if connectors_need.is_some() {
                    this.open_settings(Some(crate::settings_window::Tab::Connectors), cx);
                } else {
                    this.run_command(shell::Command::Settings, window, cx);
                }
            },
            cx,
        );
        foot.push(self.with_left_bar_menu(settings, "rail-settings-wrap", None, cx));
        foot
    }

    /// The column down the left (`ActivityBar`).
    pub(crate) fn render_activity_bar(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        // A name under each button, in a window tall enough for them all.
        let (view_count, foot_count) = self.activity_counts(cx);
        let height = f32::from(window.viewport_size().height);
        let names = names_fit(height, view_count, foot_count, style::zoomed);
        NAMES.with(|n| n.set(names));
        let views = self.activity_views(names, cx);
        let foot = self.activity_foot(names, window, cx);
        let gap = if names { NAMED_GAP } else { GAP };
        let hairline = cx.theme().border;
        let popover = self.render_left_bar_popover(cx);
        div()
            .id("activity-bar")
            .relative()
            .flex_none()
            .w(px(BAR_WIDTH))
            .h_full()
            // Right-click the bar between its buttons: Edit left bar, to
            // bring back a button that's hidden (left_bar.rs).
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|this, e: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    this.open_left_bar_popover(e.position, window, cx);
                }),
            )
            .children(popover)
            // Starts under the title bar strip: the traffic lights are wider
            // than the bar, so a full-height line cut between the yellow and
            // green dots (ActivityBar).
            .child(
                div()
                    .absolute()
                    .top(px(crate::header::HEADER_HEIGHT))
                    .bottom_0()
                    .right_0()
                    .w(gpui_kit::px(1.))
                    .bg(hairline.opacity(0.7)),
            )
            .child(
                v_flex()
                    .size_full()
                    .items_center()
                    .pb(px(FOOT_PAD))
                    .gap(px(gap))
                    .child(self.window_grip())
                    // The views together, for the tour to light up (not the
                    // icons at the foot), over the lit square on its way.
                    .child(
                        v_flex()
                            .relative()
                            .items_center()
                            .gap(px(gap))
                            .child(lit_marker(style::primary_opacity(cx, 0.08)))
                            .children(views)
                            .children(crate::tour::mark(
                                threadbear_core::tour::Target::ActivityBar,
                            )),
                    )
                    .child(div().flex_1().min_h(px(SPACE)))
                    .children(foot),
            )
    }

    /// The column down the right (`PanelRail`): Highlights at the top, a
    /// button per panel, Files, and Patches at the foot. Only while a thread
    /// is open.
    pub(crate) fn render_right_rail(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        // On a project's page, the panels it borrows (`pane_thread`), with no
        // Highlights or Files: they're a thread's.
        let project_page = self.projects.open.is_some();
        let thread = self.pane_thread();
        let Some(thread) = thread else {
            return div().into_any_element();
        };
        let dock = self.dock.read(cx);
        let showing = |panel: &str| dock.is_showing(panel);
        let highlights_shown = showing(shell::HIGHLIGHTS);
        let files_shown = showing(shell::FILES);
        let patches_shown = showing(shell::PATCHES);
        let browser_shown = showing(shell::BROWSER);
        let live_pages_shown = showing(shell::LIVE_PAGES);
        // The accent dot while the last turn's asks aren't all ticked.
        let open_ask = thread
            .asks
            .iter()
            .flatten()
            .any(|a| !a.ticked.unwrap_or(false))
            && thread.asks_seq.is_some();
        let panels: Vec<(threadbear_core::highlights::Panel, bool)> = thread
            .panels()
            .into_iter()
            .map(|p| {
                // Or the thread's pinned copy of it (pinned_panels.rs).
                let shown = dock.is_showing(&p.id)
                    || dock.is_showing(&crate::pinned_panels::pinned_panel(&thread.id, &p.id));
                (p, shown)
            })
            .collect();
        let _ = dock;
        let mut column = vec![];
        let mut highlights =
            RailButton::new("rail-highlights", "pin", "Highlights", highlights_shown);
        highlights.tip = self.shortcut_tip("Highlights", ShortcutCommand::TogglePanels);
        highlights.hint = self.shortcut_display(ShortcutCommand::TogglePanels);
        highlights.hint_placement = crate::key_hints::Placement::Before;
        highlights.dot = open_ask;
        if !project_page {
            let button = rail_button(
                highlights,
                |this, _, cx| this.click_rail(shell::HIGHLIGHTS, cx),
                cx,
            );
            // The tour's Highlights step lights this when the panel's closed.
            column.push(
                div()
                    .relative()
                    .child(button)
                    .children(crate::tour::mark(
                        threadbear_core::tour::Target::HighlightsRail,
                    ))
                    .into_any_element(),
            );
        }
        for (panel, shown) in panels {
            // Its own icon, with where it came from in the corner and in the
            // tip ("Convex, from the Threadbear project"), as the Swift rail.
            let mut b = RailButton::new(
                SharedString::from(format!("rail-panel-{}", panel.id)),
                "square.dashed",
                crate::patch_icons::panel_tip(&panel, &thread),
                shown,
            );
            b.face = Some(crate::patch_icons::panel_face(
                &panel,
                &thread,
                &self.sidebar.project_icons,
                15.,
                13.,
                cx,
            ));
            b.badge = panel.badge.map(|n| n.max(0) as usize);
            let id = panel.id.clone();
            column.push(rail_button(
                b,
                move |this, _, cx| this.click_rail(&id, cx),
                cx,
            ));
        }
        // BrowserBear's pages for this thread, while it's on this Mac: their
        // count, and the accent dot while one's handed to Mike.
        if let Some((pages, yours)) = self.browser_rail(&thread.id, cx).filter(|_| !project_page) {
            let mut b = RailButton::new(
                "rail-browser",
                "globe",
                "This thread's browser",
                browser_shown,
            );
            b.badge = Some(pages);
            b.dot = yours;
            column.push(rail_button(
                b,
                |this, _, cx| this.click_rail(shell::BROWSER, cx),
                cx,
            ));
        }
        // Its project's live pages (live_pages_list.rs): only for a thread in
        // a project that has one.
        let live_pages = self.live_pages_panel_count();
        if live_pages > 0 {
            let mut b = RailButton::new(
                "rail-live-pages",
                "macwindow",
                crate::live_pages_list::PANEL_TIP,
                live_pages_shown,
            );
            b.badge = Some(live_pages);
            column.push(rail_button(
                b,
                |this, _, cx| this.click_rail(shell::LIVE_PAGES, cx),
                cx,
            ));
        }
        if !project_page {
            column.push(rail_button(
                RailButton::new("rail-files", "folder", "Files", files_shown),
                |this, _, cx| this.click_rail(shell::FILES, cx),
                cx,
            ));
        }
        let patches = thread.patches.as_ref().map_or(0, Vec::len);
        let hairline = cx.theme().border;
        let mut rail = v_flex()
            .size_full()
            .items_center()
            .pt(px(4.))
            .pb(px(10.))
            .gap(px(4.))
            .children(column)
            .child(div().flex_1().min_h(px(8.)));
        if patches > 0 {
            let mut b = RailButton::new("rail-patches", "square.dashed", "Patches", patches_shown);
            b.badge = Some(patches);
            rail = rail.child(rail_button(
                b,
                |this, _, cx| this.click_rail(shell::PATCHES, cx),
                cx,
            ));
        }
        div()
            .relative()
            .flex_none()
            .w(px(RIGHT_RAIL_WIDTH))
            .h_full()
            .child(
                div()
                    .absolute()
                    .top(px(4.))
                    .bottom(px(4.))
                    .left_0()
                    .w(gpui_kit::px(1.))
                    .bg(hairline.opacity(0.7)),
            )
            .child(rail)
            .into_any_element()
    }

    /// The rails as `dump` reports them, with the fields the Swift app's has.
    #[cfg(feature = "automation")]
    pub(crate) fn rails_dump(&self, cx: &App) -> serde_json::Value {
        use serde_json::json;
        let mode = self.mode;
        let mut activity = vec![
            json!({ "title": "Threads", "badge": self.inbox_count(cx), "active": mode == SidebarMode::Inbox }),
        ];
        if self.task_workspace_on() {
            // Each colour a view holds: its count (0 too) and the view's name.
            let badges: Vec<serde_json::Value> = self
                .task_badges()
                .iter()
                .map(|b| json!({ "color": b.color.wire(), "count": b.count, "view": b.view_name }))
                .collect();
            activity.push(json!({"title":"Tasks","active":mode==SidebarMode::Tasks,"dot":self.has_unread_tasks(),"badges":badges}));
        }
        if self.schedules_supported {
            activity.push(json!({ "title": "Scheduled", "badge": self.scheduled.active_count(), "active": mode == SidebarMode::Scheduled }));
        }
        if self.projects_supported {
            activity.push(json!({ "title": "Projects", "active": mode == SidebarMode::Projects }));
            activity.push(json!({ "title": "Librarian", "badge": self.librarian.status.as_ref().map(|s| s.pending_count()), "active": mode == SidebarMode::Librarian }));
        }
        activity.push(json!({
            "title": "Recipes",
            "badge": self.recipes.list.as_ref().map(|l| threadbear_core::recipes::on_count(l)),
            "star": self.recipes.list.as_ref().is_some_and(|l| threadbear_core::recipes::attention_count(l) > 0),
            "active": mode == SidebarMode::Recipes,
        }));
        if self.live_pages.on {
            activity.push(json!({
                "title": threadbear_core::live_pages::TITLE,
                "tip": self.shortcut_tip(threadbear_core::live_pages::TITLE, ShortcutCommand::ShowLivePages),
                "badge": self.live_pages.pages.len(),
                "active": mode == SidebarMode::LivePages,
            }));
        }
        if self.quilt_on() {
            activity.push(json!({
                "title": threadbear_core::quilt::TITLE,
                "dot": self.has_new_square(),
                "active": self.quilt.is_open(),
            }));
        }
        if self.plugins_page.on {
            activity.push(json!({
                "title": threadbear_core::plugins_page::TITLE,
                "tip": self.plugins_tip(),
                "dot": self.plugins_needing_you() > 0,
                "active": mode == SidebarMode::Plugins,
            }));
        }
        // The foot's panels, with their dots: `dot` the accent, `quietDot` the grey.
        activity.push(json!({ "title": "Updates", "dot": self.updates_dot(), "quietDot": self.updates_quiet_dot(), "nextVersion": format!("{:?}", self.next_version()).to_lowercase(), "active": self.activity_panel_showing(shell::UPDATES, cx) }));
        // The gear, whose dot is a Connectors service that needs signing in.
        activity.push(json!({ "title": "Settings", "dot": self.connectors_panel.sign_in.is_some(), "quietDot": false, "active": false }));
        // Only the buttons Mike's rules show (left_bar.rs).
        activity.retain(|b| {
            LeftButton::ALL
                .into_iter()
                .find(|button| b["title"] == button.label())
                .is_none_or(|button| self.left_bar_shows(button, cx))
        });
        let mut right = vec![];
        if let Some(thread) = self.pane_thread() {
            let project_page = self.projects.open.is_some();
            let dock = self.dock.read(cx);
            let showing = |p: &str| dock.is_showing(p);
            let open_ask = thread
                .asks
                .iter()
                .flatten()
                .any(|a| !a.ticked.unwrap_or(false))
                && thread.asks_seq.is_some();
            if !project_page {
                right.push(json!({ "title": "Highlights", "tip": self.shortcut_tip("Highlights", ShortcutCommand::TogglePanels), "dot": open_ask, "active": showing(shell::HIGHLIGHTS) }));
            }
            for p in thread.panels.iter().flatten() {
                if let (Some(id), Some(title)) = (p["id"].as_str(), p["title"].as_str()) {
                    right.push(
                        json!({ "title": title, "badge": p["badge"], "active": showing(id) }),
                    );
                }
            }
            if let Some((pages, yours)) =
                self.browser_rail(&thread.id, cx).filter(|_| !project_page)
            {
                right.push(json!({ "title": "Browser", "badge": pages, "dot": yours, "active": showing(shell::BROWSER) }));
            }
            let live_pages = self.live_pages_panel_count();
            if live_pages > 0 {
                right.push(json!({ "title": crate::live_pages_list::PANEL_TIP, "badge": live_pages, "active": showing(shell::LIVE_PAGES) }));
            }
            if !project_page {
                right.push(json!({ "title": "Files", "active": showing(shell::FILES) }));
            }
            if thread.patches.as_ref().is_some_and(|p| !p.is_empty()) {
                right.push(json!({ "title": "Patches", "badge": thread.patches.as_ref().map(Vec::len), "active": showing(shell::PATCHES) }));
            }
        }
        json!({ "activity": activity, "right": right, "names": NAMES.with(std::cell::Cell::get) })
    }
}

#[cfg(test)]
mod corner_tests {
    use super::{
        corner, names_fit, stack_places, Corner, BUTTON, NAMED_HEIGHT, NAMED_ICON_HEIGHT, NAMED_TOP,
    };

    fn plain(size: f32) -> f32 {
        size
    }

    #[test]
    fn the_names_show_in_a_window_with_room_for_every_button() {
        // Five views and a foot of five: 606 points at the 10 pt gap.
        assert!(names_fit(917., 5, 5, plain));
        assert!(names_fit(606., 5, 5, plain));
        assert!(!names_fit(605., 5, 5, plain));
    }

    #[test]
    fn the_shortest_window_has_room_for_no_names_on_a_bar_of_ten() {
        // `window_min_size` is 480 tall (main.rs).
        assert!(!names_fit(480., 5, 5, plain));
        assert!(!names_fit(480., 5, 6, plain));
    }

    #[test]
    fn the_bar_without_connectors_and_runners_needs_498_points() {
        // Five views, then Updates, Usage and Settings (Connectors and
        // Runners went into Settings on 11 Dec 2026): 498 points at the 10 pt
        // gap, so the shortest window (480) drops to bare icons. Finish
        // setting up makes it 552, and zoomed in needs more again.
        assert!(names_fit(498., 5, 3, plain));
        assert!(!names_fit(497., 5, 3, plain));
        assert!(!names_fit(480., 5, 3, plain));
        assert!(names_fit(552., 5, 4, plain));
        assert!(!names_fit(551., 5, 4, plain));
        assert!(!names_fit(498., 5, 3, |size| size * 1.25));
    }

    #[test]
    fn a_bar_with_fewer_buttons_keeps_its_names_in_a_shorter_window() {
        // No schedules, projects or Finish setting up: 2 and 3.
        assert!(names_fit(336., 2, 3, plain));
        assert!(!names_fit(335., 2, 3, plain));
    }

    #[test]
    fn zoomed_in_the_names_need_a_taller_window() {
        assert!(names_fit(606., 5, 5, plain));
        assert!(!names_fit(606., 5, 5, |size| size * 1.25));
        assert!(names_fit(758., 5, 5, |size| size * 1.25));
    }

    #[test]
    fn something_that_needs_mike_shows_the_blue_dot_over_a_count() {
        assert_eq!(corner(Some(22), true, false), Corner::Dot);
        assert_eq!(corner(None, true, false), Corner::Dot);
    }

    #[test]
    fn a_count_beats_a_quiet_dot_and_nothing_shows_nothing() {
        assert_eq!(corner(Some(3), false, true), Corner::Count(3));
        assert_eq!(corner(Some(0), false, true), Corner::Dot);
        assert_eq!(corner(Some(0), false, false), Corner::Nothing);
        assert_eq!(corner(None, false, false), Corner::Nothing);
    }

    #[test]
    fn three_tasks_badges_stack_inside_the_button_in_either_layout() {
        // Named: down the right edge, ending inside the 44 pt button, past
        // the icon and over the name's end.
        let named = stack_places(3, true);
        let (last_top, last_size) = named[2];
        assert!(NAMED_TOP + last_top + last_size <= NAMED_HEIGHT);
        assert!(NAMED_TOP + last_top + last_size > NAMED_TOP + NAMED_ICON_HEIGHT);
        assert!(named.windows(2).all(|w| w[1].0 + 1. >= w[0].0 + w[0].1));
        // Bare: overlapping, the last ending inside the 32 pt button.
        let bare = stack_places(3, false);
        let (last_top, last_size) = bare[2];
        assert!(last_top + last_size <= BUTTON);
        // The first sits where a lone count does.
        assert_eq!(named[0].0, bare[0].0);
        assert!(stack_places(0, true).is_empty());
    }
}
