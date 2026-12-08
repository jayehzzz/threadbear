// Trackpad swipes going back and forward, as in Safari (the Swift app's
// SwipeNavigation): two fingers across the window, when System Settings has
// "Swipe between pages" on for scrolling. A card in the middle of the window
// says where letting go will go, filling from the side the fingers start on
// and turning blue at the line (`SwipeNavigationArrow`, the card Mike picked
// on 8 Nov); let go past it, or flicked, goes there. Three-finger swipes,
// which macOS sends as swipe events rather than scrolls, don't reach GPUI.
//
// A gesture is held back from whatever's under the pointer until it's clear
// which way it's going, a few points, and handed on to it if it's a scroll,
// as the Swift app (and WebKit) do. Over a sidebar row nothing's held: the
// row needs the whole gesture to slide, and gives a swipe the other way up to
// Back while there's somewhere to go (`swipe_takes_back`). Back moves the
// content right, whichever way the system scrolls, as GPUI's deltas are the
// content's way.
//
// The decisions are core's NavigationSwipe, so they're tested without a
// trackpad. The events are watched from the window, in the capture phase,
// before anything that scrolls gets them.
use crate::app::Threadbear;
use crate::style::{self, px};
use gpui_kit::base::HorizontalScrollRoom;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::time::{Duration, Instant};
use threadbear_core::navigation_swipe::{Direction, NavigationSwipe, Phase, Verdict};

/// Longer than this between the last movement and the lift isn't a flick
/// (`flickGap`): a quick move, a pause to look at the card, then a lift.
const FLICK_GAP: f64 = 0.1;
/// Longer than any gap between one gesture's events (`quietGap` in
/// SwipeNavigation.swift): a `Moved` arriving after a quiet pause in
/// `Ignoring` is a new gesture whose `Started` went elsewhere.
const QUIET_GAP: Duration = Duration::from_millis(200);

/// What `SwipeNav::handle_scroll` decided for one scroll event.
#[derive(Debug, Default)]
pub(crate) struct ScrollResult {
    /// Whether to keep the event from propagating to views underneath.
    pub(crate) stop_propagation: bool,
    /// Held events (plus the triggering event) to replay in order after dispatch.
    pub(crate) replay: Vec<ScrollEvent>,
    /// Navigation to perform when an armed or flicked gesture lifts.
    pub(crate) navigate: Option<Direction>,
    /// Whether the swipe card's visible state changed and needs a redraw.
    pub(crate) notify: bool,
}

/// What sits under the pointer when a trackpad scroll starts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct SwipeTarget {
    /// Over a swipeable sidebar row, which claims left swipes to archive.
    pub(crate) over_row: bool,
    /// Horizontal scroll room under the pointer (such as an overflowing table).
    pub(crate) hscroll: HorizontalScrollRoom,
}

/// The window's page swipe; the app holds one.
#[derive(Default)]
pub(crate) struct SwipeNav {
    pub(crate) swipe: NavigationSwipe,
    /// Natural scrolling, for the gesture under way: which side the card
    /// fills from.
    natural: bool,
    /// The fingers have touched: macOS says so (MayBegin) before their first
    /// movement (Began), and GPUI calls both Started.
    touched: bool,
    /// After a page swipe the trackpad keeps sending its momentum as more
    /// moves: they're the swipe's, or whatever's under the pointer scrolls.
    eating_momentum: bool,
    /// When the last of that momentum came (platforms without ScrollSource::Momentum).
    #[cfg(not(target_os = "macos"))]
    momentum_at: Option<Instant>,
    /// When the last of this gesture's events came, for its speed.
    last_event: Option<Instant>,
    /// The events held back while deciding, to hand on if it's a scroll.
    held: Vec<ScrollEvent>,
    /// Handing those on: they're on their way, not new.
    replaying: bool,
    /// This gesture began over a horizontally scrollable area (like a wide
    /// table), so a pause while fingers stay down at its edge must not flip
    /// the same gesture into page navigation.
    hscroll_gesture: bool,
}

impl SwipeNav {
    /// A page swipe following the fingers: an update's restart waits for it
    /// (app_update.rs). Only while its events are recent, so a gesture whose
    /// end never came can't hold the update off for good.
    pub(crate) fn under_way(&self) -> bool {
        (self.touched || self.swipe.direction().is_some())
            && self
                .last_event
                .is_some_and(|at| at.elapsed().as_secs_f32() < 30.)
    }

    /// A movement with no gesture under way, or after a scroll that went
    /// quiet here because something else took its end, is a new gesture whose
    /// start we missed (`missedTheStart` in SwipeNavigation.swift).
    fn missed_the_start(&self, now: Instant) -> bool {
        match self.swipe.phase {
            Phase::Idle => true,
            Phase::Ignoring => {
                !self.hscroll_gesture
                    && self
                        .last_event
                        .is_none_or(|at| now.saturating_duration_since(at) > QUIET_GAP)
            }
            Phase::Deciding | Phase::Tracking(_) => false,
        }
    }

    fn begin(
        &mut self,
        target: SwipeTarget,
        ways: &[Direction],
        swipes_on: impl FnOnce() -> bool,
        natural: impl FnOnce() -> bool,
    ) {
        self.eating_momentum = false;
        self.held.clear();
        self.hscroll_gesture = false;
        if !swipes_on() {
            self.swipe.reset();
            return;
        }
        self.natural = natural();
        self.hscroll_gesture = target.hscroll.can_scroll_left || target.hscroll.can_scroll_right;
        // Over a row, content going left is the row's (archive) and a way with
        // nowhere to go is too (it gives a little and stops); elsewhere the
        // card says there's nowhere to go.
        let (mut allowed, mut empty): (Vec<Direction>, Vec<Direction>) = if target.over_row {
            (
                ways.iter()
                    .copied()
                    .filter(|w| *w == Direction::Back)
                    .collect(),
                Vec::new(),
            )
        } else {
            let empty = [Direction::Back, Direction::Forward]
                .into_iter()
                .filter(|w| !ways.contains(w))
                .collect();
            (ways.to_vec(), empty)
        };
        // Over a horizontally scrollable area (like a wide table), whichever
        // direction still has room to scroll belongs to that area first, as in
        // Safari: Back moves content right (revealing left), Forward moves
        // content left (revealing right).
        if target.hscroll.can_scroll_left {
            allowed.retain(|d| *d != Direction::Back);
            empty.retain(|d| *d != Direction::Back);
        }
        if target.hscroll.can_scroll_right {
            allowed.retain(|d| *d != Direction::Forward);
            empty.retain(|d| *d != Direction::Forward);
        }
        let holds = !target.over_row && !(allowed.is_empty() && empty.is_empty());
        self.swipe.begin(&allowed, &empty, holds);
    }

    fn moved(&mut self, event: &ScrollEvent, dx: f64, dy: f64, elapsed: f64) -> ScrollResult {
        let (was, was_armed) = (self.swipe.direction(), self.swipe.armed());
        let verdict = self.swipe.move_by(dx, dy, elapsed);
        let notify =
            self.swipe.direction().is_some() || was.is_some() || self.swipe.armed() != was_armed;
        match verdict {
            Verdict::Wait if self.swipe.holds => {
                self.held.push(event.clone());
                ScrollResult {
                    stop_propagation: true,
                    notify,
                    ..Default::default()
                }
            }
            Verdict::Wait => ScrollResult {
                notify,
                ..Default::default()
            },
            // A scroll after all: what was held goes on to whatever's under
            // the pointer, and this after it.
            Verdict::Scroll if !self.held.is_empty() => {
                let mut replay = std::mem::take(&mut self.held);
                replay.push(event.clone());
                ScrollResult {
                    stop_propagation: true,
                    replay,
                    notify,
                    ..Default::default()
                }
            }
            Verdict::Scroll => ScrollResult {
                notify,
                ..Default::default()
            },
            Verdict::Swipe => {
                self.held.clear();
                ScrollResult {
                    stop_propagation: true,
                    notify,
                    ..Default::default()
                }
            }
        }
    }

    /// Processes a scroll event for page navigation and returns what the window
    /// should do with it.
    pub(crate) fn handle_scroll(
        &mut self,
        event: &ScrollEvent,
        target: SwipeTarget,
        ways: &[Direction],
        swipes_on: impl FnOnce() -> bool,
        natural: impl FnOnce() -> bool,
        now: Instant,
    ) -> ScrollResult {
        // Coasting trackpad momentum (`NSEvent.momentumPhase != .none`): eat it
        // only if it belongs to a page swipe we just finished; never feed it
        // into the swipe detector as finger movement.
        if let ScrollSource::Momentum { ended } = event.source {
            if !self.eating_momentum {
                return ScrollResult::default();
            }
            if ended {
                self.eating_momentum = false;
            }
            return ScrollResult {
                stop_propagation: true,
                ..Default::default()
            };
        }
        // A mouse wheel (even a smooth pixel-reporting one) has no phases:
        // never a swipe.
        if event.source == ScrollSource::Wheel {
            return ScrollResult::default();
        }
        let ScrollDelta::Pixels(delta) = event.delta else {
            return ScrollResult::default();
        };
        let (dx, dy) = (f64::from(f32::from(delta.x)), f64::from(f32::from(delta.y)));
        let elapsed = self.last_event.map_or(1. / 60., |at| {
            now.saturating_duration_since(at).as_secs_f64()
        });
        match event.touch_phase {
            TouchPhase::Started => {
                let had_direction = self.swipe.direction().is_some();
                self.eating_momentum = false;
                // The first movement after the fingers touched is more of the
                // same gesture.
                let same = self.touched && self.swipe.phase == Phase::Deciding;
                self.touched = true;
                let step_elapsed = if same { elapsed } else { 1. / 60. };
                self.last_event = Some(now);
                if !same {
                    self.begin(target, ways, swipes_on, natural);
                }
                if dx == 0. && dy == 0. {
                    // The fingers touching is held too, while it's the
                    // window's to decide.
                    let holds = self.swipe.holds && self.swipe.phase == Phase::Deciding;
                    if holds {
                        self.held.push(event.clone());
                    }
                    return ScrollResult {
                        stop_propagation: holds,
                        notify: had_direction,
                        ..Default::default()
                    };
                }
                let mut result = self.moved(event, dx, dy, step_elapsed);
                result.notify |= had_direction;
                result
            }
            TouchPhase::Moved => {
                self.touched = false;
                // Momentum after a page swipe on platforms without
                // ScrollSource::Momentum: nobody else's, till it stops.
                #[cfg(not(target_os = "macos"))]
                if self.eating_momentum && !crate::row_swipe::momentum_over(&mut self.momentum_at) {
                    return ScrollResult {
                        stop_propagation: true,
                        ..Default::default()
                    };
                }
                self.eating_momentum = false;
                let step_elapsed = if self.missed_the_start(now) {
                    self.begin(target, ways, swipes_on, natural);
                    1. / 60.
                } else {
                    elapsed
                };
                self.last_event = Some(now);
                self.moved(event, dx, dy, step_elapsed)
            }
            TouchPhase::Ended | TouchPhase::Cancelled => {
                self.touched = false;
                self.hscroll_gesture = false;
                let tracking = self.swipe.direction().is_some();
                let holds = self.swipe.holds;
                let ended = event.touch_phase == TouchPhase::Ended;
                let navigate = if ended {
                    self.swipe.end(elapsed < FLICK_GAP)
                } else {
                    self.swipe.reset();
                    None
                };
                self.eating_momentum = tracking && ended;
                #[cfg(not(target_os = "macos"))]
                {
                    self.momentum_at = Some(now);
                }
                self.last_event = None;
                if !tracking && !self.held.is_empty() {
                    let replay = if ended {
                        // Lifted before it was clear: a tap's worth, and what was
                        // held is the view's to have, the lift after it.
                        let mut events = std::mem::take(&mut self.held);
                        events.push(event.clone());
                        events
                    } else {
                        // Cancelled before it was clear: the view under the
                        // pointer never saw the gesture start, so discard the
                        // held events rather than leaving them stale.
                        self.held.clear();
                        Vec::new()
                    };
                    return ScrollResult {
                        stop_propagation: true,
                        replay,
                        ..Default::default()
                    };
                }
                self.held.clear();
                ScrollResult {
                    // Over a row the row saw the gesture start, and needs its
                    // end or cancel to stop listening.
                    stop_propagation: tracking && holds,
                    replay: Vec::new(),
                    navigate,
                    notify: tracking,
                }
            }
        }
    }
}

/// System Settings' "Swipe between pages" with two fingers
/// (`NSEvent.isSwipeTrackingFromScrollEventsEnabled`). Elsewhere it's on.
pub(crate) fn scroll_swipes_on() -> bool {
    #[cfg(target_os = "macos")]
    {
        #[allow(unused_unsafe, reason = "unsafe only in some objc2 versions")]
        // SAFETY: a class method that only reads a system setting, with no
        // arguments; unsafe only in some objc2-app-kit versions.
        unsafe {
            objc2_app_kit::NSEvent::isSwipeTrackingFromScrollEventsEnabled()
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Natural scrolling, as System Settings has it (the global
/// `com.apple.swipescrolldirection`, on unless it's been turned off). GPUI's
/// events don't carry `isDirectionInvertedFromDevice`.
fn natural_scrolling() -> bool {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSString, NSUserDefaults};
        let key = NSString::from_str("com.apple.swipescrolldirection");
        #[allow(unused_unsafe, reason = "unsafe only in some objc2 versions")]
        // SAFETY: NSUserDefaults is thread safe, and these only read one key
        // through a live NSString; unsafe only in some objc2-foundation versions.
        unsafe {
            let defaults = NSUserDefaults::standardUserDefaults();
            defaults.objectForKey(&key).is_none() || defaults.boolForKey(&key)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

impl Threadbear {
    /// Whether a swipe moving the content right goes Back just now: a row
    /// deciding what a swipe is asks, so the two never both take it.
    pub(crate) fn swipe_takes_back(&self) -> bool {
        scroll_swipes_on() && self.can_go_back()
    }

    /// The ways there's somewhere to go.
    fn history_ways(&self) -> Vec<Direction> {
        let mut ways = Vec::new();
        if self.can_go_back() {
            ways.push(Direction::Back);
        }
        if self.can_go_forward() {
            ways.push(Direction::Forward);
        }
        ways
    }

    /// A scroll event, seen before anything else in the window. Says whether
    /// it's the swipe's, to be kept from the rest.
    pub(crate) fn page_scrolled(
        &mut self,
        event: &ScrollEvent,
        target: SwipeTarget,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let ways = self.history_ways();
        let result = self.swipe_nav.handle_scroll(
            event,
            target,
            &ways,
            scroll_swipes_on,
            natural_scrolling,
            Instant::now(),
        );
        if !result.replay.is_empty() {
            self.release_held(result.replay, window, cx);
        }
        match result.navigate {
            Some(Direction::Back) => self.go_back(window, cx),
            Some(Direction::Forward) => self.go_forward(window, cx),
            None => {}
        }
        if result.notify {
            cx.notify();
        }
        result.stop_propagation
    }

    /// Hands the held events on, in order, once this one's been dispatched:
    /// from inside it they'd find nobody listening.
    fn release_held(
        &mut self,
        events: Vec<ScrollEvent>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let me = cx.entity().downgrade();
        window.defer(cx, move |window, cx| {
            me.update(cx, |this, _| this.swipe_nav.replaying = true)
                .ok();
            for event in events {
                window.dispatch_event(event.to_platform_input(), cx);
            }
            me.update(cx, |this, _| this.swipe_nav.replaying = false)
                .ok();
        });
    }

    /// The gesture's lift won't come here (the window went to the back).
    pub(crate) fn cancel_page_swipe(&mut self, cx: &mut Context<Self>) {
        let nav = &mut self.swipe_nav;
        if nav.swipe.phase == Phase::Idle && !nav.touched && !nav.eating_momentum {
            return;
        }
        nav.swipe.reset();
        nav.touched = false;
        nav.hscroll_gesture = false;
        nav.eating_momentum = false;
        nav.last_event = None;
        nav.held.clear();
        cx.notify();
    }

    /// The window's watch on scroll events, in the capture phase, so it hears
    /// them before anything that scrolls.
    pub(crate) fn page_swipe_watch(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let app = cx.entity().downgrade();
        canvas(
            |_, _, _| {},
            move |_, _, window, _| {
                let app = app;
                window.on_mouse_event(move |event: &ScrollEvent, phase, window, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    // Held events handed on: they go straight through. And
                    // nothing goes back or forward behind a dialog, which
                    // has the window (the Swift app's are windows of their own).
                    if app
                        .upgrade()
                        .is_none_or(|this| this.read(cx).swipe_nav.replaying)
                        || window.has_active_dialog(cx)
                        || window.has_active_sheet(cx)
                    {
                        return;
                    }
                    let mine = app
                        .update(cx, |this, cx| {
                            // The Archived note swipes away under the fingers
                            // (header.rs), so a gesture on it isn't Back's.
                            if this.archived_note.is_some()
                                && (this.toast_hovered || this.toast_swipe.x != gpui_kit::px(0.))
                            {
                                return false;
                            }
                            // A row's swipe under way has the whole gesture,
                            // wherever the pointer's got to (row_swipe.rs).
                            if let Some(mine) = this.row_swipe_scrolled(event, window, cx) {
                                return mine;
                            }
                            let target = SwipeTarget {
                                over_row: this.sidebar.gestures.pointer_on_swipe_row(window),
                                hscroll: gpui_kit::base::horizontal_scroll_room(window),
                            };
                            this.page_scrolled(event, target, window, cx)
                        })
                        .unwrap_or(false);
                    if mine {
                        cx.stop_propagation();
                    }
                });
            },
        )
        .absolute()
        .size_0()
    }

    /// The card in the middle of the window while a page swipe is under way:
    /// which thread or page letting go will open (`SwipeNavigationArrow`).
    pub(crate) fn render_swipe_card(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let swipe = &self.swipe_nav.swipe;
        let direction = swipe.direction()?;
        let back = direction == Direction::Back;
        let place = self.destination(back);
        // Nowhere to go: said, rather than nothing showing at all.
        let empty = swipe.is_empty() || place.is_none();
        let title = place.unwrap_or_else(|| {
            if back {
                "Nothing to go back to".into()
            } else {
                "Nothing to go forward to".into()
            }
        });
        let detail = if empty {
            None
        } else {
            self.destination_detail(back)
        };
        let armed = swipe.armed();
        let progress = swipe.progress() as f32;
        let accent = style::accent(cx);
        let (secondary, fg) = (style::secondary_text(cx), cx.theme().foreground);
        let width = style::zoomed(340.);
        // The fill starts from the side the fingers start on: Back moves the
        // content right, the fingers that way too with natural scrolling,
        // the other way without.
        let fingers_left = back != self.swipe_nav.natural;
        let fill = div()
            .absolute()
            .top_0()
            .bottom_0()
            .w(gpui_kit::px(width * progress))
            .when(fingers_left, |s| s.right_0())
            .when(!fingers_left, |s| s.left_0())
            .bg(if armed {
                accent.opacity(0.32)
            } else {
                style::primary_opacity(cx, 0.07)
            });
        let circle = div()
            .flex_none()
            .size(px(34.))
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(if armed {
                accent
            } else {
                style::primary_opacity(cx, 0.08)
            })
            .child(crate::sidebar::icon(
                if back {
                    "chevron.left"
                } else {
                    "chevron.right"
                },
                14.,
                if armed {
                    style::on_accent_text(cx)
                } else {
                    secondary
                },
            ));
        let label = style::size::LABEL;
        let words = v_flex()
            .flex_1()
            .min_w_0()
            .gap(px(2.))
            .when(!empty, |s| {
                s.child(
                    div()
                        .text_size(px(label))
                        .line_height(px(style::natural_line(label)))
                        .text_color(secondary)
                        .child(if back { "Back to" } else { "Forward to" }),
                )
            })
            .child(
                div()
                    .text_size(px(14.))
                    .line_height(px(style::natural_line(14.)))
                    .line_clamp(2)
                    .overflow_hidden()
                    .when(empty, |s| s.text_color(secondary))
                    .when(!empty, |s| {
                        s.font_weight(FontWeight::SEMIBOLD).text_color(fg)
                    })
                    .child(title),
            )
            .when_some(detail, |s, d| {
                s.child(
                    div()
                        .truncate()
                        .text_size(px(label))
                        .line_height(px(style::natural_line(label)))
                        .text_color(secondary)
                        .child(d),
                )
            });
        let card = div()
            .relative()
            .w(gpui_kit::px(width))
            .rounded(px(14.))
            .overflow_hidden()
            // Solid: the transcript mustn't show through behind the name.
            .bg(cx.theme().background)
            .border(if armed { px(1.) } else { px(0.5) })
            .border_color(if armed { accent } else { style::hairline(cx) })
            .shadow(vec![BoxShadow::new(
                gpui_kit::px(0.),
                px(6.),
                hsla(0., 0., 0., 0.4),
            )
            .blur_radius(px(20.))])
            .child(fill)
            .child(
                h_flex()
                    .relative()
                    .px(px(18.))
                    .py(px(16.))
                    .gap(px(12.))
                    .items_center()
                    .child(circle)
                    .child(words),
            );
        // In as soon as it's clear it's a swipe, not with the line; one with
        // nowhere to go only gives a little, so it's solid at once.
        let opacity = if swipe.is_empty() {
            1.
        } else {
            (0.4 + progress * 2.).min(1.)
        };
        Some(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .opacity(opacity)
                .child(card)
                .into_any_element(),
        )
    }

    /// The card's second line: a thread's place, as its sidebar row says it
    /// (`describe`), or "Project" for a project's page.
    fn destination_detail(&self, back: bool) -> Option<String> {
        let place = self.history.peek(back, |p| self.can_show(p))?;
        if place.project.is_some() {
            return Some("Project".into());
        }
        if place.home {
            return None;
        }
        place
            .thread
            .and_then(|id| self.threads.get(&id).map(|t| t.place()))
    }

    /// What the card says, for both apps' dumps (`pageSwipe`): its lines,
    /// whether letting go goes, and how far along it is.
    #[cfg(feature = "automation")]
    pub(crate) fn page_swipe_dump(&self) -> serde_json::Value {
        let swipe = &self.swipe_nav.swipe;
        let Some(direction) = swipe.direction() else {
            return serde_json::Value::Null;
        };
        let back = direction == Direction::Back;
        let place = self.destination(back);
        let empty = swipe.is_empty() || place.is_none();
        let mut lines = Vec::new();
        if !empty {
            lines.push(if back {
                "Back to".to_owned()
            } else {
                "Forward to".to_owned()
            });
        }
        lines.push(place.unwrap_or_else(|| {
            if back {
                "Nothing to go back to".into()
            } else {
                "Nothing to go forward to".into()
            }
        }));
        if let Some(detail) = (!empty).then(|| self.destination_detail(back)).flatten() {
            lines.push(detail);
        }
        serde_json::json!({ "lines": lines, "armed": swipe.armed(), "progress": swipe.progress() })
    }
}

/// The automation's `page-swipe`, as the Swift app's: two fingers across the
/// middle of the window (`{"dx": 150, "dy": 0}`, the content's way, right and
/// down positive; right is Back), as trackpad scrolls through the window's own
/// dispatch, a sixtieth of a second apart. `"lift": false` leaves the fingers
/// down, for a picture of the card; a later page-swipe carries on. Says how
/// far it got and where the window is after.
#[cfg(feature = "automation")]
pub(crate) async fn page_swipe_command(
    app: &WeakEntity<Threadbear>,
    window: AnyWindowHandle,
    cmd: &serde_json::Value,
    cx: &mut AsyncApp,
) -> Result<serde_json::Value, String> {
    use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
    let app = app.upgrade().ok_or("the app has gone")?;
    let (dx, dy) = (
        cmd["dx"].as_f64().unwrap_or(0.),
        cmd["dy"].as_f64().unwrap_or(0.),
    );
    let steps = cmd["steps"].as_u64().unwrap_or(8).max(1);
    // Right of the middle, so over the thread rather than the sidebar;
    // `x` and `y` (points from the top left) for somewhere else, such as a
    // note floating over the panel.
    let (x, y) = (cmd["x"].as_f64(), cmd["y"].as_f64());
    let at = cx
        .update_window(window, |_, window, cx| {
            let size = window.viewport_size();
            let at = match (x, y) {
                (Some(x), Some(y)) => point(gpui_kit::px(x as f32), gpui_kit::px(y as f32)),
                _ => point(size.width * 0.6, size.height * 0.45),
            };
            crate::thread::scripted_input(|| window.pointer_move(at, None, cx));
            at
        })
        .map_err(|e| e.to_string())?;
    let send = |x: f64, y: f64, phase: TouchPhase, cx: &mut AsyncApp| {
        cx.update_window(window, |_, window, cx| {
            let event = ScrollEvent {
                position: at,
                delta: ScrollDelta::Pixels(point(gpui_kit::px(x as f32), gpui_kit::px(y as f32))),
                modifiers: Modifiers::default(),
                touch_phase: phase,
                source: ScrollSource::Pointer,
            };
            crate::thread::scripted_input(|| {
                window.dispatch_event(event.to_platform_input(), cx);
                window.render_frame(cx);
            });
        })
        .map_err(|e| e.to_string())
    };
    // A new gesture unless one's under way (a page-swipe that didn't lift).
    let fresh = app.read_with(cx, |t, _| t.swipe_nav.swipe.direction().is_none());
    if fresh {
        send(0., 0., TouchPhase::Started, cx)?;
    }
    for _ in 0..steps {
        send(dx / steps as f64, dy / steps as f64, TouchPhase::Moved, cx)?;
        cx.background_executor()
            .timer(std::time::Duration::from_millis(16))
            .await;
    }
    let along = app.read_with(cx, |t, _| {
        let swipe = &t.swipe_nav.swipe;
        let way = match swipe.direction() {
            Some(Direction::Back) => "back",
            Some(Direction::Forward) => "forward",
            None => "no swipe",
        };
        format!(
            "{way} progress {:.2} armed {}",
            swipe.progress(),
            swipe.armed()
        )
    });
    if cmd["lift"].as_bool() == Some(false) {
        return Ok(serde_json::json!(format!("ok {along}")));
    }
    send(0., 0., TouchPhase::Ended, cx)?;
    cx.background_executor()
        .timer(std::time::Duration::from_millis(300))
        .await;
    let after = app.read_with(cx, |t, _| {
        format!(
            "{} back={} forward={}",
            t.selected.clone().unwrap_or_else(|| "new".into()),
            t.can_go_back(),
            t.can_go_forward()
        )
    });
    Ok(serde_json::json!(format!("ok {along}, let go: {after}")))
}

#[cfg(test)]
mod tests {
    use super::{HorizontalScrollRoom, ScrollResult, SwipeNav, SwipeTarget, QUIET_GAP};
    use gpui_kit::{point, Modifiers, ScrollDelta, ScrollEvent, ScrollSource, TouchPhase};
    use std::time::{Duration, Instant};
    use threadbear_core::navigation_swipe::{Direction, Phase};

    fn scroll(dx: f32, dy: f32, phase: TouchPhase, source: ScrollSource) -> ScrollEvent {
        ScrollEvent {
            position: point(gpui_kit::px(300.), gpui_kit::px(200.)),
            delta: ScrollDelta::Pixels(point(gpui_kit::px(dx), gpui_kit::px(dy))),
            modifiers: Modifiers::default(),
            touch_phase: phase,
            source,
        }
    }

    fn send(
        nav: &mut SwipeNav,
        event: ScrollEvent,
        over_row: bool,
        ways: &[Direction],
        now: Instant,
    ) -> ScrollResult {
        nav.handle_scroll(
            &event,
            SwipeTarget {
                over_row,
                hscroll: HorizontalScrollRoom::default(),
            },
            ways,
            || true,
            || true,
            now,
        )
    }

    fn send_with_hscroll(
        nav: &mut SwipeNav,
        event: ScrollEvent,
        hscroll: HorizontalScrollRoom,
        ways: &[Direction],
        now: Instant,
    ) -> ScrollResult {
        nav.handle_scroll(
            &event,
            SwipeTarget {
                over_row: false,
                hscroll,
            },
            ways,
            || true,
            || true,
            now,
        )
    }

    #[test]
    fn vertical_scroll_momentum_does_not_cancel_following_horizontal_swipe() {
        let mut nav = SwipeNav::default();
        let ways = [Direction::Back, Direction::Forward];
        let mut t = Instant::now();
        let frame = Duration::from_millis(16);

        // Vertical scroll finishes and starts coasting momentum.
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        t += frame;
        let r = send(
            &mut nav,
            scroll(0., -18., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert_eq!(r.replay.len(), 2, "held Started + vertical Moved replay");
        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert!(!nav.eating_momentum);

        // Coasting vertical momentum passes straight through to the transcript.
        t += frame;
        let r = send(
            &mut nav,
            scroll(
                0.,
                -24.,
                TouchPhase::Moved,
                ScrollSource::Momentum { ended: false },
            ),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Idle);

        // User starts a Back swipe while vertical momentum is still arriving.
        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Deciding);

        // Stray vertical momentum + momentum-cancelled arrive before Began/Moved:
        // neither may be fed into NavigationSwipe as finger movement.
        t += frame;
        let r = send(
            &mut nav,
            scroll(
                0.,
                -30.,
                TouchPhase::Moved,
                ScrollSource::Momentum { ended: false },
            ),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Deciding);

        t += frame;
        let r = send(
            &mut nav,
            scroll(
                0.,
                0.,
                TouchPhase::Moved,
                ScrollSource::Momentum { ended: true },
            ),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Deciding);

        // Horizontal finger movement now commits Back cleanly.
        t += frame;
        let r = send(
            &mut nav,
            scroll(12., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert_eq!(nav.swipe.direction(), Some(Direction::Back));

        t += frame;
        send(
            &mut nav,
            scroll(230., 0., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(nav.swipe.armed());

        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert_eq!(r.navigate, Some(Direction::Back));
        assert!(nav.eating_momentum);

        // Post-swipe momentum is eaten until Momentum { ended: true } clears it.
        t += frame;
        let r = send(
            &mut nav,
            scroll(
                18.,
                0.,
                TouchPhase::Moved,
                ScrollSource::Momentum { ended: false },
            ),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert!(nav.eating_momentum);

        t += frame;
        let r = send(
            &mut nav,
            scroll(
                0.,
                0.,
                TouchPhase::Moved,
                ScrollSource::Momentum { ended: true },
            ),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert!(!nav.eating_momentum);

        // Any subsequent momentum (e.g. from another control) is no longer eaten.
        t += frame;
        let r = send(
            &mut nav,
            scroll(
                0.,
                -12.,
                TouchPhase::Moved,
                ScrollSource::Momentum { ended: false },
            ),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
    }

    #[test]
    fn cancelled_gestures_clear_held_events_and_dismiss_tracking_without_navigating() {
        let mut nav = SwipeNav::default();
        let ways = [Direction::Back, Direction::Forward];
        let mut t = Instant::now();
        let frame = Duration::from_millis(16);

        // Touch down (MayBegin) then lift without moving (Cancelled): must not
        // leave stale held events or stay stuck in Deciding.
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert_eq!(nav.held.len(), 1);

        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Cancelled, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert!(r.replay.is_empty());
        assert_eq!(r.navigate, None);
        assert!(nav.held.is_empty());
        assert_eq!(nav.swipe.phase, Phase::Idle);
        assert!(!nav.eating_momentum);

        // A subsequent vertical scroll replays only its own events (no stale
        // Started from the cancelled gesture).
        t += frame;
        send(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        t += frame;
        let r = send(
            &mut nav,
            scroll(0., -12., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert_eq!(r.replay.len(), 2);

        // Cancelled while Ignoring propagates to the scroll view underneath.
        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Cancelled, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Idle);

        // Cancelled mid-Tracking dismisses the card, never navigates, and does
        // not eat momentum.
        t += frame;
        send(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        t += frame;
        send(
            &mut nav,
            scroll(-240., 0., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.direction(), Some(Direction::Forward));
        assert!(nav.swipe.armed());

        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Cancelled, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert!(r.notify);
        assert_eq!(r.navigate, None);
        assert_eq!(nav.swipe.phase, Phase::Idle);
        assert!(!nav.eating_momentum);
        assert!(nav.held.is_empty());
    }

    #[test]
    fn missed_start_recovers_on_moved_after_idle_or_quiet_gap_but_ignores_wheel() {
        let mut nav = SwipeNav::default();
        let ways = [Direction::Back, Direction::Forward];
        let mut t = Instant::now();
        let frame = Duration::from_millis(16);

        // Pixel-reporting mouse wheel must never trigger missed_the_start.
        let r = send(
            &mut nav,
            scroll(-20., 0., TouchPhase::Moved, ScrollSource::Wheel),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Idle);

        // Trackpad Moved arriving in Idle recovers as a fresh Forward swipe.
        t += frame;
        let r = send(
            &mut nav,
            scroll(-15., 0., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert_eq!(nav.swipe.direction(), Some(Direction::Forward));

        t += frame;
        send(
            &mut nav,
            scroll(-230., 0., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        t += frame;
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert_eq!(r.navigate, Some(Direction::Forward));

        // Vertical scroll enters Ignoring and never gets Ended; a horizontal
        // Move within QUIET_GAP stays ignored, while one after QUIET_GAP starts
        // a fresh Back swipe.
        t += frame;
        send(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        t += frame;
        send(
            &mut nav,
            scroll(0., -15., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.phase, Phase::Ignoring);

        t += Duration::from_millis(50);
        let r = send(
            &mut nav,
            scroll(20., 0., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Ignoring);

        t += QUIET_GAP + Duration::from_millis(50);
        let r = send(
            &mut nav,
            scroll(15., 0., TouchPhase::Moved, ScrollSource::Pointer),
            false,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        assert_eq!(nav.swipe.direction(), Some(Direction::Back));
    }

    #[test]
    fn forward_and_empty_card_work_when_not_over_row() {
        let mut nav = SwipeNav::default();
        let t = Instant::now();
        let frame = Duration::from_millis(16);

        // With only Back in history and over_row == false, swiping Forward shows
        // the empty-direction card ("Nothing to go forward to").
        send(
            &mut nav,
            scroll(-12., 0., TouchPhase::Started, ScrollSource::Pointer),
            false,
            &[Direction::Back],
            t,
        );
        assert_eq!(nav.swipe.direction(), Some(Direction::Forward));
        assert!(nav.swipe.is_empty());

        // Lift cleanly resets.
        let r = send(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            false,
            &[Direction::Back],
            t + frame,
        );
        assert_eq!(r.navigate, None);
        assert_eq!(nav.swipe.phase, Phase::Idle);

        // Over a swipeable row, Forward is left to the row (not taken as page swipe).
        let r = send(
            &mut nav,
            scroll(-12., 0., TouchPhase::Started, ScrollSource::Pointer),
            true,
            &[Direction::Back, Direction::Forward],
            t + frame * 2,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Ignoring);
    }

    #[test]
    fn horizontal_scroll_area_claims_its_scrollable_directions_before_page_swipe() {
        let mut nav = SwipeNav::default();
        let ways = [Direction::Back, Direction::Forward];
        let mut t = Instant::now();
        let frame = Duration::from_millis(16);

        // Table at its left edge: room to scroll right (content left, dx < 0),
        // no room left. Swiping left replays and scrolls the table instead of
        // triggering Forward page navigation.
        let left_edge = HorizontalScrollRoom {
            can_scroll_left: false,
            can_scroll_right: true,
        };
        let r = send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        assert!(r.stop_propagation);
        t += frame;
        let r = send_with_hscroll(
            &mut nav,
            scroll(-12., 0., TouchPhase::Moved, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.phase, Phase::Ignoring);
        assert_eq!(nav.swipe.direction(), None);
        assert_eq!(r.replay.len(), 2, "replays Started + Moved to the table");
        t += frame;
        let r = send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert!(!nav.eating_momentum);

        // At the left edge, swiping right (Back) still triggers Back navigation.
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(15., 0., TouchPhase::Moved, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.direction(), Some(Direction::Back));
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Cancelled, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );

        // Scrolled partway across the table: both directions belong to the
        // table, so Started is not even held.
        let mid_table = HorizontalScrollRoom {
            can_scroll_left: true,
            can_scroll_right: true,
        };
        t += frame;
        let r = send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            mid_table,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        t += frame;
        let r = send_with_hscroll(
            &mut nav,
            scroll(20., 0., TouchPhase::Moved, ScrollSource::Pointer),
            mid_table,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Ignoring);
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            mid_table,
            &ways,
            t,
        );

        // At the right edge, swiping right (dx > 0) scrolls the table back
        // left rather than triggering Back.
        let right_edge = HorizontalScrollRoom {
            can_scroll_left: true,
            can_scroll_right: false,
        };
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );
        t += frame;
        let r = send_with_hscroll(
            &mut nav,
            scroll(12., 0., TouchPhase::Moved, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.phase, Phase::Ignoring);
        assert_eq!(nav.swipe.direction(), None);
        assert_eq!(r.replay.len(), 2);
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );

        // Scrolling to the right edge, pausing past QUIET_GAP while keeping
        // fingers down, and continuing left must NOT flip into Forward
        // navigation; lifting and starting a fresh swipe at the edge does.
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(-20., 0., TouchPhase::Moved, ScrollSource::Pointer),
            left_edge,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.phase, Phase::Ignoring);
        t += QUIET_GAP + Duration::from_millis(50);
        let r = send_with_hscroll(
            &mut nav,
            scroll(-20., 0., TouchPhase::Moved, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );
        assert!(!r.stop_propagation);
        assert_eq!(nav.swipe.phase, Phase::Ignoring);
        assert_eq!(nav.swipe.direction(), None);
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Ended, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(0., 0., TouchPhase::Started, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );
        t += frame;
        send_with_hscroll(
            &mut nav,
            scroll(-20., 0., TouchPhase::Moved, ScrollSource::Pointer),
            right_edge,
            &ways,
            t,
        );
        assert_eq!(nav.swipe.direction(), Some(Direction::Forward));
    }
}
