// What GPUI can't do for a torn-out window: move it by hand and fade it. The
// Swift dock does both with AppKit (setFrameOrigin, alphaValue) so a window
// follows the pointer back over the dock with the drop targets showing through.
//
// On the Mac this is a little objc2 against the window's own NSWindow. On
// Windows and X11 it isn't written yet, so `can_move_windows_by_hand` is false
// there and dragging a panel's window title moves it with the OS's own window
// drag, without targets. On Wayland it can never work: apps aren't told where
// the pointer is outside their own windows and can't place their own windows,
// so the compass's Window button and the Put Back menu command are the way
// there (the task's plan for it: docs/gpui-port.md, "BearDock").
//
// And zooming a window from a double-click on its bars (`toggle_zoom`), which
// on the Mac AppKit's own zoom gets wrong when something nudges the zoomed
// window off a bar at the screen's edge.
#[cfg(not(target_os = "macos"))]
use gpui_kit::*;

pub fn can_move_windows_by_hand() -> bool {
    cfg!(target_os = "macos")
}

static SCRIPTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// For the demo's scripted events: pointer positions come from the script's
/// events, not the real mouse (which is somewhere else entirely).
pub fn set_scripted_pointer(on: bool) {
    SCRIPTED.store(on, std::sync::atomic::Ordering::Relaxed);
}

fn pointer_is_scripted() -> bool {
    SCRIPTED.load(std::sync::atomic::Ordering::Relaxed)
}

/// Where a window and the pointer were when a press began, in the OS's own
/// screen coordinates, for moving the window with the pointer from then on.
///
/// Why by hand: a bar can't start the OS's window drag on the press, as the
/// press might be a click or a held panel drag, and by the time the pointer
/// has moved AppKit won't start one (`performWindowDragWithEvent:` wants the
/// mouse-down and does nothing with a later event). Swift's dock moves the
/// window itself for the same reason (DockView's `.window` mode).
#[derive(Clone, Copy)]
pub struct WindowGrab {
    #[cfg(target_os = "macos")]
    origin: (f64, f64),
    #[cfg(target_os = "macos")]
    mouse: (f64, f64),
}

#[cfg(target_os = "macos")]
mod mac {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use gpui_kit::{App, Pixels, Window, WindowId};
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use raw_window_handle::RawWindowHandle;

    #[repr(C)]
    #[derive(Clone, Copy)]
    #[cfg_attr(test, derive(Debug, PartialEq))]
    struct NSPoint {
        x: f64,
        y: f64,
    }

    // SAFETY: NSPoint is repr(C) with two f64 fields, the same layout as
    // CGPoint on 64-bit macOS, which is what this encoding says.
    unsafe impl objc2::Encode for NSPoint {
        const ENCODING: objc2::Encoding =
            objc2::Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    #[cfg_attr(test, derive(Debug, PartialEq))]
    struct NSSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    #[cfg_attr(test, derive(Debug, PartialEq))]
    struct NSRect {
        origin: NSPoint,
        size: NSSize,
    }

    // SAFETY: NSSize is repr(C) with two f64 fields, the same layout as
    // CGSize on 64-bit macOS, which is what this encoding says.
    unsafe impl objc2::Encode for NSSize {
        const ENCODING: objc2::Encoding =
            objc2::Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }

    // SAFETY: NSRect is repr(C) as an NSPoint then an NSSize, the same layout
    // as CGRect, and the encoding is built from theirs.
    unsafe impl objc2::Encode for NSRect {
        const ENCODING: objc2::Encoding =
            objc2::Encoding::Struct("CGRect", &[NSPoint::ENCODING, NSSize::ENCODING]);
    }

    fn ns_window(window: &Window) -> Option<*mut AnyObject> {
        let handle = <Window as raw_window_handle::HasWindowHandle>::window_handle(window).ok()?;
        let RawWindowHandle::AppKit(handle) = handle.as_raw() else {
            return None;
        };
        let view = handle.ns_view.as_ptr() as *mut AnyObject;
        // SAFETY: GPUI hands us its live content view on this (main) thread.
        let window: *mut AnyObject = unsafe { msg_send![view, window] };
        (!window.is_null()).then_some(window)
    }

    /// `origin` in GPUI's window coordinates: top-left on the main display.
    pub fn set_window_origin(window: &Window, origin: gpui_kit::Point<Pixels>) {
        let Some(ns) = ns_window(window) else { return };
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, which the
        // borrow keeps open, and GPUI calls us on the main thread as AppKit
        // needs. screen, frame and setFrameOrigin:
        // are NSWindow/NSScreen methods with the types used here, and a nil
        // screen returns early.
        unsafe {
            let screen: *mut AnyObject = msg_send![ns, screen];
            if screen.is_null() {
                return;
            }
            // GPUI's bounds() flips about this window's screen; do the same
            // so a frame read from it comes back to the same place.
            let screen_frame: NSRect = msg_send![screen, frame];
            let frame: NSRect = msg_send![ns, frame];
            // GPUI: x is relative to the screen's origin; y from its top.
            let x = screen_frame.origin.x + origin.x.as_f32() as f64;
            let bottom_y = screen_frame.origin.y + screen_frame.size.height
                - origin.y.as_f32() as f64
                - frame.size.height;
            let _: () = msg_send![ns, setFrameOrigin: NSPoint { x, y: bottom_y }];
        }
    }

    pub fn set_window_alpha(window: &Window, alpha: f64) {
        let Some(ns) = ns_window(window) else { return };
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, which the
        // borrow keeps open, and GPUI calls us on the main thread as AppKit
        // needs. setAlphaValue: takes a CGFloat (f64).
        unsafe {
            let _: () = msg_send![ns, setAlphaValue: alpha];
        }
    }

    /// Where the pointer is relative to the window's corner, in the window's
    /// points, read fresh from AppKit. Events carry the same thing, but one
    /// already in the queue was computed against where the window was before
    /// we moved it, which shakes a window that's following the pointer; the
    /// Swift dock reads NSEvent.mouseLocation for the same reason.
    pub fn pointer_in_window(window: &Window) -> Option<gpui_kit::Point<Pixels>> {
        use gpui_kit::{point, px};
        if super::pointer_is_scripted() {
            return None;
        }
        let ns = ns_window(window)?;
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, which the
        // borrow keeps open, and GPUI calls us on the main thread as AppKit
        // needs. +[NSEvent mouseLocation] and -frame
        // return the NSPoint and NSRect read here.
        unsafe {
            let location: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
            let frame: NSRect = msg_send![ns, frame];
            Some(point(
                px((location.x - frame.origin.x) as f32),
                px((frame.origin.y + frame.size.height - location.y) as f32),
            ))
        }
    }

    /// In AppKit's global coordinates, not GPUI's: those are relative to the
    /// window's current display, so they'd jump as it crossed to another.
    pub fn grab_window(window: &Window) -> Option<super::WindowGrab> {
        if super::pointer_is_scripted() {
            return None;
        }
        let ns = ns_window(window)?;
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, which the
        // borrow keeps open, and GPUI calls us on the main thread as AppKit
        // needs. +[NSEvent mouseLocation] and -frame
        // return the NSPoint and NSRect read here.
        unsafe {
            let mouse: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
            let frame: NSRect = msg_send![ns, frame];
            Some(super::WindowGrab {
                origin: (frame.origin.x, frame.origin.y),
                mouse: (mouse.x, mouse.y),
            })
        }
    }

    pub fn move_grabbed_window(window: &Window, grab: super::WindowGrab) {
        let Some(ns) = ns_window(window) else { return };
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, which the
        // borrow keeps open, and GPUI calls us on the main thread as AppKit
        // needs. +[NSEvent mouseLocation] returns an
        // NSPoint and setFrameOrigin: takes one.
        unsafe {
            let mouse: NSPoint = msg_send![objc2::class!(NSEvent), mouseLocation];
            let origin = NSPoint {
                x: grab.origin.0 + mouse.x - grab.mouse.0,
                y: grab.origin.1 + mouse.y - grab.mouse.1,
            };
            let _: () = msg_send![ns, setFrameOrigin: origin];
        }
    }

    /// Clicks go through the window to whatever is under it: the outline of a
    /// window about to open, which mustn't catch the pointer it follows.
    pub fn set_ignores_mouse_events(window: &Window, ignores: bool) {
        let Some(ns) = ns_window(window) else { return };
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, which the
        // borrow keeps open, and GPUI calls us on the main thread as AppKit
        // needs. setIgnoresMouseEvents: takes a BOOL.
        unsafe {
            let _: () = msg_send![ns, setIgnoresMouseEvents: ignores];
        }
    }

    /// A window `toggle_zoom` zoomed: where from, and where AppKit put it.
    #[derive(Clone, Copy)]
    struct Zoomed {
        from: NSRect,
        to: NSRect,
    }

    thread_local! {
        /// The windows `toggle_zoom` zoomed, by GPUI's id for the window.
        /// AppKit runs on the main thread only, as does this.
        static ZOOMED: RefCell<HashMap<WindowId, Zoomed>> = RefCell::new(HashMap::new());
    }

    /// How far a zoomed window's edges can be from where it was zoomed to, or
    /// from the screen's: a bar along an edge that keeps windows off it
    /// (a taskbar app's, 32 points on Mike's Macs).
    const NUDGE: f64 = 48.;

    /// How little AppKit's zoom moves a window it has nowhere to put back to
    /// (measured: 20 points off two edges).
    const BARELY: f64 = 24.;

    /// How much of the screen a window takes when it's put back with no frame
    /// to put it back to (it opened that big), centred.
    const UNZOOMED_SHARE: f64 = 0.75;

    /// NSWindowStyleMaskResizable.
    const RESIZABLE: usize = 1 << 3;

    /// NSWindowStyleMaskFullScreen.
    const FULL_SCREEN: usize = 1 << 14;

    /// AppKit's `zoom:` picks between zooming in and putting the window back
    /// from `isZoomed`, which says no once something has nudged the zoomed
    /// window (on Mike's Macs a taskbar app keeps windows off its 32 points
    /// at the bottom, and with the menu bar hiding itself the screen's
    /// visible frame includes them). So every double-click zoomed again, to
    /// the same frame. This zooms in with AppKit's `zoom:`, but remembers
    /// where from and where to, and while the window is still about that
    /// big, puts it back itself.
    pub fn toggle_zoom(window: &Window, cx: &mut App) {
        let Some(ns) = ns_window(window) else {
            window.zoom_window();
            return;
        };
        // SAFETY: `ns` is the live NSWindow behind GPUI's `window`, read on
        // the main thread; Retained keeps it alive until the task below has
        // run, even if the window closes first.
        let Some(ns) = (unsafe { Retained::retain(ns) }) else {
            return;
        };
        let id = window.window_handle().window_id();
        // Later, as GPUI's own zoom does: the frame change calls back into
        // GPUI, which is still busy with the click that asked for it.
        cx.spawn(async move |cx| {
            // A window closed since has nothing to zoom, and nothing to
            // remember for it.
            let open: Vec<WindowId> =
                cx.update(|cx| cx.windows().iter().map(|w| w.window_id()).collect());
            ZOOMED.with_borrow_mut(|z| z.retain(|id, _| open.contains(id)));
            if !open.contains(&id) {
                return;
            }
            // SAFETY: `ns` is a retained NSWindow, so a live object, and
            // this runs on the main thread, as AppKit needs. isVisible,
            // styleMask, isZoomed, contentMinSize, frameRectForContentRect:,
            // screen, frame, visibleFrame, zoom: and setFrame:display:animate:
            // are NSWindow and NSScreen methods with the types used here, a
            // nil screen goes no further, and +[NSScreen screens] is an
            // NSArray of NSScreens read only below its count.
            unsafe {
                // Closed by its close button with GPUI yet to hear, or in the
                // Dock: nothing to zoom.
                let visible = || -> bool { msg_send![&*ns, isVisible] };
                if !visible() {
                    return;
                }
                // Both run to the end before they return (measured: about
                // 0.35 s), with the frame where they left it.
                let zoom = || {
                    let _: () = msg_send![&*ns, zoom: std::ptr::null_mut::<AnyObject>()];
                };
                let set_frame = |to: NSRect| {
                    let _: () = msg_send![&*ns, setFrame: to, display: true, animate: true];
                };
                let frame = || -> NSRect { msg_send![&*ns, frame] };
                // Full screen has a frame of its own, and a window that can't
                // be resized has no zoom: both are AppKit's, as before, and
                // what's remembered keeps for after.
                let style: usize = msg_send![&*ns, styleMask];
                if style & FULL_SCREEN != 0 || style & RESIZABLE == 0 {
                    zoom();
                    return;
                }
                // Off every screen: AppKit's zoom brings it back onto one.
                let screen: *mut AnyObject = msg_send![&*ns, screen];
                if screen.is_null() {
                    zoom();
                    return;
                }
                let fill: NSRect = msg_send![screen, visibleFrame];
                let unzoomed = || {
                    let content: NSSize = msg_send![&*ns, contentMinSize];
                    let min: NSRect = msg_send![
                        &*ns,
                        frameRectForContentRect: NSRect {
                            origin: NSPoint { x: 0., y: 0. },
                            size: content,
                        }
                    ];
                    centred(fill, min.size)
                };
                let was = frame();
                // Zoomed here and still that big, give or take a nudge (or
                // on another screen since): back where it was.
                if let Some(zoomed) = ZOOMED.with_borrow_mut(|z| z.remove(&id)) {
                    if near(was, zoomed.to, NUDGE) || near(was, fill, NUDGE) {
                        let screens: *mut AnyObject = msg_send![objc2::class!(NSScreen), screens];
                        let count: usize = msg_send![screens, count];
                        let screens: Vec<NSRect> = (0..count)
                            .map(|i| {
                                let screen: *mut AnyObject = msg_send![screens, objectAtIndex: i];
                                msg_send![screen, frame]
                            })
                            .collect();
                        set_frame(put_back(zoomed.from, &screens, fill).unwrap_or_else(unzoomed));
                        return;
                    }
                }
                // Zoomed some other way. AppKit knows where it was, unless it
                // opened that big, when AppKit barely moves it.
                let app_kit_zoomed: bool = msg_send![&*ns, isZoomed];
                if app_kit_zoomed {
                    zoom();
                    let now = frame();
                    if near(now, was, BARELY) && visible() {
                        set_frame(unzoomed());
                    }
                    return;
                }
                // As good as zoomed, but AppKit says not, as it was nudged
                // off a bar: it opened like that, and AppKit's zoom would
                // leave it there.
                if near(was, fill, NUDGE) {
                    set_frame(unzoomed());
                    return;
                }
                zoom();
                let to = frame();
                ZOOMED.with_borrow_mut(|z| z.insert(id, Zoomed { from: was, to }));
            }
        })
        .detach();
    }

    /// Each edge of `a` within `slack` of `b`'s.
    fn near(a: NSRect, b: NSRect, slack: f64) -> bool {
        let edges = |r: NSRect| {
            [
                r.origin.x,
                r.origin.y,
                r.origin.x + r.size.width,
                r.origin.y + r.size.height,
            ]
        };
        edges(a)
            .into_iter()
            .zip(edges(b))
            .all(|(a, b)| (a - b).abs() <= slack)
    }

    /// Where a window zoomed from `from` goes back to: there, if enough of it
    /// is on one of `screens` to see and take hold of. Otherwise its screen's
    /// gone, so onto `fill`'s, as near as fits; None when that would fill it
    /// anyway.
    fn put_back(from: NSRect, screens: &[NSRect], fill: NSRect) -> Option<NSRect> {
        if screens.iter().any(|&screen| overlaps(from, screen)) {
            return Some(from);
        }
        let back = inside(from, fill);
        (!near(back, fill, NUDGE)).then_some(back)
    }

    /// Enough of `rect` on `screen` to see it and take hold of it there.
    fn overlaps(rect: NSRect, screen: NSRect) -> bool {
        let across = (rect.origin.x + rect.size.width).min(screen.origin.x + screen.size.width)
            - rect.origin.x.max(screen.origin.x);
        let down = (rect.origin.y + rect.size.height).min(screen.origin.y + screen.size.height)
            - rect.origin.y.max(screen.origin.y);
        across >= rect.size.width.min(100.) && down >= rect.size.height.min(40.)
    }

    /// `rect` moved, and shrunk if it must be, to lie inside `bounds`.
    fn inside(rect: NSRect, bounds: NSRect) -> NSRect {
        let width = rect.size.width.min(bounds.size.width);
        let height = rect.size.height.min(bounds.size.height);
        let x = rect
            .origin
            .x
            .min(bounds.origin.x + bounds.size.width - width)
            .max(bounds.origin.x);
        let y = rect
            .origin
            .y
            .min(bounds.origin.y + bounds.size.height - height)
            .max(bounds.origin.y);
        NSRect {
            origin: NSPoint { x, y },
            size: NSSize { width, height },
        }
    }

    /// `UNZOOMED_SHARE` of `bounds`, at least `min`, in its middle.
    fn centred(bounds: NSRect, min: NSSize) -> NSRect {
        let width = (bounds.size.width * UNZOOMED_SHARE).max(min.width);
        let height = (bounds.size.height * UNZOOMED_SHARE).max(min.height);
        inside(
            NSRect {
                origin: NSPoint {
                    x: bounds.origin.x + (bounds.size.width - width) / 2.,
                    y: bounds.origin.y + (bounds.size.height - height) / 2.,
                },
                size: NSSize { width, height },
            },
            bounds,
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn rect(x: f64, y: f64, width: f64, height: f64) -> NSRect {
            NSRect {
                origin: NSPoint { x, y },
                size: NSSize { width, height },
            }
        }

        fn screen() -> NSRect {
            rect(0., 0., 1920., 1080.)
        }

        #[test]
        fn a_window_nudged_off_a_taskbar_is_still_near_where_it_was_zoomed_to() {
            assert!(near(rect(0., 32., 1920., 1048.), screen(), NUDGE));
            assert!(!near(
                rect(0., 59., 1470., 860.),
                rect(0., 0., 1470., 919.),
                NUDGE
            ));
            assert!(!near(rect(200., 32., 1920., 1048.), screen(), NUDGE));
        }

        #[test]
        fn a_window_goes_back_where_it_was_even_hanging_off_an_edge_or_across_screens() {
            let second = rect(1920., 0., 1920., 1080.);
            for from in [
                rect(200., 300., 800., 500.),
                rect(1500., 100., 800., 600.),
                rect(1800., 100., 800., 600.),
            ] {
                assert_eq!(put_back(from, &[screen(), second], screen()), Some(from));
            }
            // Its own frame on the second screen, though zoomed on this one.
            let there = rect(2400., 100., 800., 600.);
            assert_eq!(put_back(there, &[screen(), second], screen()), Some(there));
        }

        #[test]
        fn a_window_from_a_screen_thats_gone_comes_onto_this_one() {
            assert_eq!(
                put_back(rect(2400., 100., 800., 600.), &[screen()], screen()),
                Some(rect(1120., 100., 800., 600.))
            );
            // As big as this screen anyway: nothing to go back to.
            assert_eq!(
                put_back(rect(2400., 100., 2400., 1300.), &[screen()], screen()),
                None
            );
        }

        #[test]
        fn put_back_with_nowhere_to_go_is_three_quarters_of_the_screen_in_the_middle() {
            assert_eq!(
                centred(
                    screen(),
                    NSSize {
                        width: 0.,
                        height: 0.
                    }
                ),
                rect(240., 135., 1440., 810.)
            );
            assert_eq!(
                centred(
                    rect(0., 0., 960., 600.),
                    NSSize {
                        width: 760.,
                        height: 480.
                    }
                ),
                rect(100., 60., 760., 480.)
            );
            assert_eq!(
                centred(
                    rect(0., 0., 700., 400.),
                    NSSize {
                        width: 760.,
                        height: 480.
                    }
                ),
                rect(0., 0., 700., 400.)
            );
        }
    }
}

#[cfg(target_os = "macos")]
pub use mac::{
    grab_window, move_grabbed_window, pointer_in_window, set_ignores_mouse_events,
    set_window_alpha, set_window_origin, toggle_zoom,
};

/// Zooms the window to fill its screen. Elsewhere it's GPUI's own zoom, as
/// before; on Windows that only ever maximizes, so a second double-click
/// doesn't put it back there yet.
#[cfg(not(target_os = "macos"))]
pub fn toggle_zoom(window: &Window, _cx: &mut App) {
    window.zoom_window();
}

/// Everywhere else, the event's own position is the best there is.
#[cfg(not(target_os = "macos"))]
pub fn pointer_in_window(_window: &Window) -> Option<Point<Pixels>> {
    let _ = pointer_is_scripted();
    None
}

/// None here means the caller hands the move to the OS (`start_window_move`),
/// which on Windows and X11 is happy to start from a pointer move.
#[cfg(not(target_os = "macos"))]
pub fn grab_window(_window: &Window) -> Option<WindowGrab> {
    None
}
#[cfg(not(target_os = "macos"))]
pub fn move_grabbed_window(_window: &Window, _grab: WindowGrab) {}
#[cfg(not(target_os = "macos"))]
pub fn set_window_origin(_window: &Window, _origin: Point<Pixels>) {}
#[cfg(not(target_os = "macos"))]
pub fn set_window_alpha(_window: &Window, _alpha: f64) {}
#[cfg(not(target_os = "macos"))]
pub fn set_ignores_mouse_events(_window: &Window, _ignores: bool) {}
