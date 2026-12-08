// Web panels beside a thread (panel.web, panel.bar, panel.convex): a patch's
// url panel and the Convex panel, ports of the Swift app's WebPanel,
// WebPanelPool, DockPaneButtons, ConvexPanel and ConvexWebPage
// (PanelsView.swift), drawn through the web runtime (web_runtime.rs).
//
// A page is a native view (threadbear_web::PanelPage) over its panel's
// layout slot, kept loaded between visits, four at a time as the Swift pool
// keeps them, the one used longest ago closing first. GPUI can't draw over a
// native view, so a page is shown and placed by the main window once a frame,
// after everything's laid out (`sweep`): where its panel was drawn that
// frame, hidden everywhere else, and hidden while a dialog, a sheet or one of
// the app's menus could be over it. For the same reason the Convex panel's
// deployment menu is a native one, as the Swift app's is anyway.
//
// Until the runtime's installed (or where there's none yet), a panel asks for
// it as diagrams do, says why when it can't, and offers Open in browser, so
// the app works without it.
use crate::app::Threadbear;
use crate::highlights::{icon, palette, tipped, tipped_as, Palette};
use crate::push_button::PushButton;
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::web_runtime::{self, Engine};
use futures::StreamExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use threadbear_client::runner::Client;
use threadbear_core::convex_panel::{self as convex, Choice, Deployment, Key, Login};
use threadbear_core::highlights::Panel;
use threadbear_core::inbox::ThreadSummary;
use threadbear_core::web_runtime::State;
use threadbear_web::{PanelEvent, PanelKind, PanelPage};

/// Pages kept loaded at once (WebPanelPool.capacity).
const CAPACITY: usize = 4;

thread_local! {
    /// The main window's frames, counted as it starts each: a page placed in
    /// this frame is shown, one that wasn't is hidden (`sweep`).
    static FRAME: Cell<u64> = const { Cell::new(0) };
}

pub(crate) fn frame_now() -> u64 {
    FRAME.with(Cell::get)
}

/// A page in the pool.
struct Kept {
    /// A patch's url, or "convex:<deployment>".
    key: String,
    page: Rc<PanelPage>,
    /// The frame it was last placed in, and where.
    drawn: Rc<Cell<(u64, Bounds<Pixels>)>>,
    _events: Task<()>,
}

/// What a Convex panel holds (ConvexPanel's state), by "<thread>/<panel>".
#[derive(Default)]
struct ConvexState {
    thread: String,
    panel: String,
    configured: Deployment,
    choices: Vec<Choice>,
    note: Option<String>,
    loading_choices: bool,
    /// The key for the deployment shown, once the runner's made it.
    key: Option<Key>,
    /// The deployment a key is being asked for.
    fetching: Option<String>,
    /// Why there's no key: the runner's words and its error code.
    failure: Option<(String, i64)>,
    sign_in: Option<Login>,
    sign_in_failure: Option<String>,
    sign_in_task: Option<Task<()>>,
    /// The deployment menu's up (native, and modal while it is).
    menu_open: bool,
}

pub(crate) struct WebPanels {
    pages: Vec<Kept>,
    /// Why a page couldn't be made, by its key.
    failed: HashMap<String, String>,
    /// Pages asked for this frame, made just after it.
    making: HashSet<String>,
    convex: HashMap<String, ConvexState>,
    /// The deployment each Convex panel shows, by the one it's configured
    /// with, so threads in the same project share it (the Swift app's
    /// `convexPanelDeployments`).
    selections: HashMap<String, String>,
    /// Deployments whose New deploy key was pressed, until it's asked for.
    renewing: HashSet<String>,
    client: Option<Arc<Client>>,
    /// Links that left a panel for the browser, newest last (the dump's).
    left: Vec<String>,
    /// A page of its own site a panel goes to once its page is made, by the
    /// panel's key (`visit`).
    visits: HashMap<String, String>,
    /// Whether something could be over the pages in the last frame.
    covered: bool,
}

struct Shared(Entity<WebPanels>);
impl Global for Shared {}

pub(crate) fn init(cx: &mut App) {
    let selections = load_selections();
    let entity = cx.new(|_| WebPanels {
        pages: Vec::new(),
        failed: HashMap::new(),
        making: HashSet::new(),
        convex: HashMap::new(),
        selections,
        renewing: HashSet::new(),
        client: None,
        left: Vec::new(),
        visits: HashMap::new(),
        covered: false,
    });
    cx.set_global(Shared(entity.clone()));
    // The app draws the panels, so it's told when a page, a Convex panel or
    // the runtime changes.
    // ⌘C and the like while a page has the keyboard are the page's.
    cx.intercept_keystrokes(|event, window, cx| {
        // Native focus can change before a frame rebuilds GPUI's key tree.
        crate::review_window::guard_page_shortcut(&event.keystroke, window, cx);
        if edit_key(&event.keystroke, window.window_handle(), cx) {
            cx.stop_propagation();
        }
    })
    .detach();
    cx.observe_new(
        move |app: &mut Threadbear, _: Option<&mut Window>, cx: &mut Context<Threadbear>| {
            let client = app.client.clone();
            entity.update(cx, |p, _| p.client = Some(client));
            cx.observe(&entity, |_, _, cx| cx.notify()).detach();
            if let Some(runtime) = web_runtime::runtime(cx) {
                cx.observe(&runtime, |_, _, cx| cx.notify()).detach();
            }
        },
    )
    .detach();
}

fn panels(cx: &App) -> Option<Entity<WebPanels>> {
    cx.try_global::<Shared>().map(|s| s.0.clone())
}

thread_local! {
    /// Each page's count of clicks and keys when last asked, and when it
    /// last changed, by its key (`holds_a_restart`).
    static USED: std::cell::RefCell<HashMap<String, (u64, Option<std::time::Instant>)>> = std::cell::RefCell::new(HashMap::new());
}

/// Whether a web panel's page holds an update's restart off: what's typed
/// in a page can't be read from here, so one with the keyboard, or clicked
/// or typed in within the last minute, counts as being typed in (core's
/// `web_page_holds`). Asked once a second (app_update.rs).
pub(crate) fn holds_a_restart(cx: &App) -> bool {
    let Some(panels) = panels(cx) else {
        return false;
    };
    let now = std::time::Instant::now();
    USED.with(|used| {
        let mut used = used.borrow_mut();
        let pages = &panels.read(cx).pages;
        used.retain(|key, _| pages.iter().any(|k| &k.key == key));
        let mut holds = false;
        for kept in pages {
            let count = kept.page.input_count();
            // A page first seen here hasn't been used since: only a change
            // in its count from here on counts.
            let seen = used.entry(kept.key.clone()).or_insert((count, None));
            if seen.0 != count {
                *seen = (count, Some(now));
            }
            let ago = seen.1.map(|at| now.duration_since(at).as_secs_f64());
            holds |= threadbear_core::app_update::web_page_holds(kept.page.has_keyboard(), ago);
        }
        holds
    })
}

/// ⌘C, ⌘X, ⌘V, ⌘A, ⌘Z and ⇧⌘Z while a page has the keyboard: that page's
/// own Edit command, as the Swift app's Edit menu sends copy: to its web
/// view. GPUI's view sees key equivalents before the page does (it answers
/// performKeyEquivalent for the whole window), so without this they'd go to
/// whatever GPUI has focused, the composer say. True when the page took it.
fn edit_key(keystroke: &Keystroke, handle: AnyWindowHandle, cx: &App) -> bool {
    let m = &keystroke.modifiers;
    if !m.platform || m.control || m.alt || m.function {
        return false;
    }
    let command = match (keystroke.key.as_str(), m.shift) {
        ("c", false) => "copy",
        ("x", false) => "cut",
        ("v", false) => "paste",
        ("a", false) => "selectAll",
        ("z", false) => "undo",
        ("z", true) => "redo",
        _ => return false,
    };
    if let Some(handled) = crate::review_window::edit_page_command(handle, command, cx) {
        if handled {
            record_edit(command);
        }
        return handled;
    }
    let Some(panels) = panels(cx) else {
        return false;
    };
    let p = panels.read(cx);
    let Some(kept) = p
        .pages
        .iter()
        .find(|k| !k.page.hidden() && k.page.has_keyboard())
    else {
        return false;
    };
    kept.page.edit(command);
    record_edit(command);
    true
}

fn record_edit(command: &str) {
    EDITS.with(|e| {
        let mut e = e.borrow_mut();
        e.push(command.to_owned());
        let extra = e.len().saturating_sub(10);
        e.drain(..extra);
    });
}

thread_local! {
    /// The Edit commands a page took from the keyboard lately, for the dump.
    static EDITS: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

// ---------------------------------------------------------------- the frame

/// Made as the main window's frame starts (Threadbear's render) and drawn
/// after everything else in it: counts the frame, then once the panels are
/// laid out shows the pages placed in it, where they were placed. `menu_at`
/// is where one of the app's menus is open, if one is; `popover` is the share
/// popover being up.
pub(crate) fn sweeper(menu_at: Option<Point<Pixels>>, popover: bool) -> AnyElement {
    let frame = FRAME.with(|f| {
        f.set(f.get() + 1);
        f.get()
    });
    canvas(
        move |_, window, cx| sweep(frame, menu_at, popover, window, cx),
        |_, _, window, _| {
            // A press anywhere GPUI draws is one outside every page (a page's
            // own view takes the presses over it), so the keyboard comes back
            // from a page that had it, as a click in another view takes it in
            // any Mac app. GPUI's view never asks for it on a click itself.
            window.on_mouse_event(|_: &MouseDownEvent, phase, window, _| {
                if phase.capture()
                    // SAFETY: null or the content view of `window`, open while
                    // its event is handled, on the main thread.
                    && unsafe {
                        threadbear_web::keyboard_holder(
                            native_view(window).unwrap_or(std::ptr::null_mut()),
                        )
                    } == threadbear_web::KeyboardHolder::Page
                {
                    keyboard_to_app(window);
                }
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

/// The comparison window has no panel pool, but needs the same native
/// keyboard sweep and capture-phase click reclaim as the main window.
pub(crate) fn keyboard_guard() -> AnyElement {
    canvas(
        |_, window, _| {
            // SAFETY: this open window's view is borrowed on the main thread.
            let holder = unsafe {
                threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
            };
            if reclaim_keyboard(holder) {
                keyboard_to_app(window);
            }
        },
        |_, _, window, _| {
            window.on_mouse_event(|_: &MouseDownEvent, phase, window, _| {
                if phase.capture() {
                    keyboard_to_app(window);
                }
            });
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

fn reclaim_keyboard(holder: threadbear_web::KeyboardHolder) -> bool {
    use threadbear_web::KeyboardHolder;
    matches!(
        holder,
        KeyboardHolder::HiddenPage | KeyboardHolder::Window | KeyboardHolder::Other
    )
}

/// Gives GPUI's view its window's keyboard. Called wherever the app asks GPUI
/// to focus something, at that moment: AppKit's keyboard follows GPUI's focus
/// as the Swift app's makeFirstResponder does, even when it's the same box
/// again (a picture dropped on the composer while a page had the keyboard),
/// and a page clicked after the request keeps it. GPUI's view never takes it
/// back by itself. `focus_requests_take_the_keyboard` checks every request
/// does this.
pub(crate) fn keyboard_to_app(window: &Window) {
    if let Some(view) = native_view(window) {
        // SAFETY: the content view of `window`, open while it's borrowed
        // here, on the main thread.
        unsafe { threadbear_web::take_keyboard(view) };
    }
}

/// The automation's `native-keys`: `text` typed through AppKit, so the keys
/// go wherever AppKit sends a person's (`keyboard` in the dump).
pub(crate) fn send_keys(
    window: AnyWindowHandle,
    text: &str,
    cx: &mut AsyncApp,
) -> Result<(), String> {
    let view = cx
        .update_window(window, |_, window, _| {
            native_view(window).map(|v| v as usize)
        })
        .map_err(|e| e.to_string())?
        .ok_or("the window has no view")?;
    // SAFETY: the content view of `window`, read just now in this task on the
    // main thread, with nothing awaited in between for it to close.
    unsafe { threadbear_web::send_keys(view as *mut c_void, text) };
    Ok(())
}

/// AppKit shortcut delivery, outside a window borrow so key equivalents can
/// reenter GPUI safely. Unlike the GPUI test helpers this forces no frame.
pub(crate) fn send_shortcut(
    window: AnyWindowHandle,
    code: u16,
    text: &str,
    modifiers: u32,
    cx: &mut AsyncApp,
) -> Result<(), String> {
    let view = cx
        .update_window(window, |_, window, _| {
            native_view(window).map(|v| v as usize)
        })
        .map_err(|e| e.to_string())?
        .ok_or("the window has no view")?;
    // SAFETY: this open window's view was read immediately above on the
    // main thread; nothing awaits between reading it and sending the event.
    unsafe { threadbear_web::send_shortcut(view as *mut c_void, code, text, modifiers) };
    Ok(())
}

/// The automation's `native-click`: a click at (`x`, `y`) in the window,
/// through AppKit.
/// Says what AppKit hit, and where the pages' views are in the window.
pub(crate) fn send_click(
    window: AnyWindowHandle,
    x: f32,
    y: f32,
    cx: &mut AsyncApp,
) -> Result<String, String> {
    let view = cx
        .update_window(window, |_, window, _| {
            native_view(window).map(|v| v as usize)
        })
        .map_err(|e| e.to_string())?
        .ok_or("the window has no view")?;
    // SAFETY: the content view of `window`, read just now in this task on the
    // main thread, with nothing awaited in between for it to close.
    Ok(unsafe { threadbear_web::send_click(view as *mut c_void, x, y) })
}

/// Who has the main window's keyboard, for the dump: "app" (GPUI's own
/// view), "page", "hidden page", "window" (nobody) or "other".
pub(crate) fn keyboard_dump(window: &Window) -> Value {
    json!(
        // SAFETY: null or the content view of `window`, open while it's
        // borrowed here, on the main thread.
        unsafe {
            threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
        }
        .name()
    )
}

fn sweep(
    frame: u64,
    menu_at: Option<Point<Pixels>>,
    popover: bool,
    window: &mut Window,
    cx: &mut App,
) {
    let modal = window.has_active_dialog(cx) || window.has_active_sheet(cx) || popover;
    // The kit's menus wherever they are, including ones the app doesn't
    // place itself (a panel tab's right-click menu is the dock's): without
    // them that menu opened behind the page (Mike, 13 Nov).
    let kit_menus = crate::media_view::open_menus(window, cx);
    // A review beside the thread has a page's view of its own, placed by the
    // same rules (review_window/pane.rs).
    {
        let under_kit_menu = Cell::new(false);
        let covered = |b: Bounds<Pixels>| {
            let menu_over = menu_at
                .is_some_and(|at| at.x + px(300.) > b.origin.x && at.x < b.origin.x + b.size.width);
            let kit_over = kit_menus.iter().any(|m| {
                m.size.width <= px(0.)
                    || (m.origin.x < b.origin.x + b.size.width
                        && m.origin.x + m.size.width > b.origin.x)
            });
            under_kit_menu.set(under_kit_menu.get() || kit_over);
            modal || menu_over || kit_over
        };
        crate::review_window::sweep_review_panes(frame, &covered, window, cx);
        if under_kit_menu.get() {
            crate::media_view::look_again_soon(window, cx);
        }
    }
    let Some(panels) = panels(cx) else { return };
    let height = f32::from(window.viewport_size().height);
    let mut covered_any = false;
    let mut kit_covered = false;
    let mut story_flipped = false;
    for kept in &panels.read(cx).pages {
        let (mut stamp, mut b) = kept.drawn.get();
        if stamp != frame {
            if let Some(at) = card_replayed(&kept.drawn, frame) {
                (stamp, b) = (frame, at);
            }
        }
        // A menu opens down and to the right of where it was asked for, about
        // this wide: one reaching the page's column covers it.
        let menu_over = menu_at
            .is_some_and(|at| at.x + px(300.) > b.origin.x && at.x < b.origin.x + b.size.width);
        // One not drawn yet could be anywhere, so it covers the page until
        // its first frame says where it is.
        let kit_over = kit_menus.iter().any(|m| {
            m.size.width <= px(0.)
                || (m.origin.x < b.origin.x + b.size.width
                    && m.origin.x + m.size.width > b.origin.x)
        });
        let covered = modal || menu_over || kit_over;
        let was_hidden = kept.page.hidden();
        covered_any |= covered && stamp == frame;
        kit_covered |= kit_over && stamp == frame;
        if stamp == frame
            && !covered
            && f32::from(b.size.width) >= 1.
            && f32::from(b.size.height) >= 1.
        {
            kept.page.set_bounds(
                f32::from(b.origin.x),
                f32::from(b.origin.y),
                f32::from(b.size.width),
                f32::from(b.size.height),
                height,
            );
            kept.page.set_hidden(false);
            window.add_tooltip_exclusion(b);
        } else {
            kept.page.set_hidden(true);
        }
        // A story's page coming or going changes the box's chip
        // (story_chip.rs), which this frame has already drawn.
        if was_hidden != kept.page.hidden()
            && crate::story_chip::story_of(&kept.page.address(), &kept.page.title()).is_some()
        {
            story_flipped = true;
        }
    }
    if story_flipped {
        cx.defer(|cx| cx.refresh_windows());
    }
    if kit_covered {
        crate::media_view::look_again_soon(window, cx);
    }
    if panels.read(cx).covered != covered_any {
        panels.update(cx, |p, _| p.covered = covered_any);
    }
    // A page's view that had the keyboard and went out of sight (⌘N's
    // new-thread page, another thread, a menu over it) leaves it with the
    // window itself, which beeps at every letter while GPUI draws its caret
    // and ⌘V still reaches GPUI (Mike, 12 Nov, a dictated paste and then
    // nothing he typed; features/tools/real-typing.ts plays it with real keys).
    // SAFETY: null or the content view of `window`, open while it's borrowed
    // here, on the main thread.
    let holder = unsafe {
        threadbear_web::keyboard_holder(native_view(window).unwrap_or(std::ptr::null_mut()))
    };
    if reclaim_keyboard(holder) {
        keyboard_to_app(window);
    }
}

/// The window's own view, a page's parent.
pub(crate) fn native_view(window: &Window) -> Option<*mut c_void> {
    #[cfg(target_os = "macos")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        let handle = HasWindowHandle::window_handle(window).ok()?;
        match handle.as_raw() {
            RawWindowHandle::AppKit(h) => Some(h.ns_view.as_ptr()),
            _ => None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

// ---------------------------------------------------------------- the pool

impl WebPanels {
    /// The page for `key`, moved to the end as the one used last.
    fn touch(&mut self, key: &str) -> Option<Rc<Cell<(u64, Bounds<Pixels>)>>> {
        let at = self.pages.iter().position(|k| k.key == key)?;
        let kept = self.pages.remove(at);
        let drawn = kept.drawn.clone();
        self.pages.push(kept);
        Some(drawn)
    }

    fn page(&self, key: &str) -> Option<&Rc<PanelPage>> {
        self.pages.iter().find(|k| k.key == key).map(|k| &k.page)
    }

    /// Makes the page for `key` in `parent`, closing the one used longest ago
    /// if that makes more than four.
    fn make(
        &mut self,
        key: String,
        url: String,
        kind: PanelKind,
        parent: *mut c_void,
        cx: &mut Context<Self>,
    ) {
        // No longer wanted since it was asked for (its local page closed).
        if !self.making.remove(&key) {
            return;
        }
        if self.page(&key).is_some() {
            return;
        }
        match PanelPage::open(parent, &url, kind) {
            Ok((page, mut events)) => {
                let named = key.clone();
                let task = cx.spawn(async move |this, cx| {
                    while let Some(event) = events.next().await {
                        if this
                            .update(cx, |p, cx| p.page_said(&named, event, cx))
                            .is_err()
                        {
                            break;
                        }
                    }
                });
                if let Some(to) = self.visits.remove(&key) {
                    page.visit(&to);
                }
                self.failed.remove(&key);
                self.pages.push(Kept {
                    key,
                    page: Rc::new(page),
                    drawn: Rc::new(Cell::new((0, Bounds::default()))),
                    _events: task,
                });
                while self.pages.len() > CAPACITY {
                    // Never the one just made: it's last.
                    self.pages.remove(0).page.set_hidden(true);
                }
            }
            Err(why) => {
                self.failed.insert(key, why);
            }
        }
        cx.notify();
    }

    fn page_said(&mut self, key: &str, event: PanelEvent, cx: &mut Context<Self>) {
        match event {
            PanelEvent::Leave(url) => {
                // As a link from a highlight goes: the browser, for now (the
                // Swift app can also open it over the panel, with Back).
                self.left.push(url.clone());
                if self.left.len() > 20 {
                    self.left.remove(0);
                }
                crate::open_gate::open_web(&url, cx);
            }
            PanelEvent::Changed => {
                // A move to another story changes the box's chip (story_chip.rs).
                if let Some(page) = self.page(key) {
                    if crate::story_chip::moved(key, &page.address(), &page.title()) {
                        cx.refresh_windows();
                    }
                }
            }
            PanelEvent::Focused => {}
        }
        cx.notify();
    }

    /// Drops a page (New deploy key): the next look makes a fresh one.
    fn forget(&mut self, key: &str) {
        // Out of sight now: the frame that drew it may hold on to it a
        // moment longer, and the sweep no longer sees it.
        for kept in self.pages.iter().filter(|k| k.key == key) {
            kept.page.set_hidden(true);
        }
        self.pages.retain(|k| k.key != key);
        self.failed.remove(key);
    }
}

/// The Storybook story on a url panel beside `thread` that's showing now,
/// for the box's chip (story_chip.rs).
pub(crate) fn story_beside(thread: &ThreadSummary, cx: &App) -> Option<crate::story_chip::Story> {
    let panels = panels(cx)?;
    let pool = panels.read(cx);
    thread
        .panels()
        .into_iter()
        .filter(|p| p.kind == "url" && p.convex.is_none())
        .filter_map(|p| p.url)
        .find_map(|url| {
            [false, true].into_iter().find_map(|pinned| {
                let page = pool.page(&page_key(url.clone(), pinned))?;
                if page.hidden() {
                    return None;
                }
                crate::story_chip::story_of(&page.address(), &page.title())
            })
        })
}

/// The thread's url panel on `url`'s site (scheme, host and port), so a
/// link to it opens there rather than in the browser: a Storybook story
/// beside the thread, say.
pub(crate) fn panel_for_link(
    thread: &ThreadSummary,
    url: &str,
) -> Option<threadbear_core::highlights::Panel> {
    let want = threadbear_web::site(url)?;
    thread
        .panels()
        .into_iter()
        .filter(|p| p.kind == "url" && p.convex.is_none())
        .find(|p| p.url.as_deref().and_then(threadbear_web::site).as_ref() == Some(&want))
}

/// Takes the url panel `panel_id` beside `thread` to `url`, a page of its
/// own site, as a link in it would: now if its page is made, else once it
/// is. Reload still goes back to the panel's own page.
pub(crate) fn visit(thread: &ThreadSummary, panel_id: &str, url: &str, cx: &mut App) {
    let Some(key) = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url" && p.convex.is_none())
        .and_then(|p| p.url)
        .filter(|u| !u.trim().is_empty())
    else {
        return;
    };
    let Some(panels) = panels(cx) else { return };
    panels.update(cx, |pool, _| {
        if let Some(page) = pool.page(&pinned_key(&key)) {
            page.visit(url);
        }
        match pool.page(&key) {
            Some(page) => page.visit(url),
            None => {
                pool.visits.insert(key, url.to_owned());
            }
        }
    });
}

/// show_panel's `reload` (`reloadRequested`): a url panel's page back to
/// its own address, so what the agent just changed is what Mike sees (the
/// app closes a preview opened over it). A page not made yet loads fresh
/// when it's drawn, so there's nothing to do for it.
pub(crate) fn reload_requested(thread: &ThreadSummary, panel_id: &str, cx: &mut App) {
    let Some(panel) = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url")
    else {
        return;
    };
    let Some(panels) = panels(cx) else { return };
    let key = match &panel.convex {
        Some(configured) => format!("convex:{}", panels.read(cx).selected(configured)),
        None => match panel.url.clone().filter(|u| !u.trim().is_empty()) {
            Some(url) => url,
            None => return,
        },
    };
    // And a pinned copy's (pinned_panels.rs), which is a page of its own.
    for key in [pinned_key(&key), key] {
        if let Some(page) = panels.read(cx).page(&key).cloned() {
            page.reload();
        }
    }
}

/// A pinned panel's page is its own, apart from the same page in the
/// ordinary panel (two threads in one Convex project, say), as one page can
/// only be placed in one slot a frame.
pub(crate) fn pinned_key(key: &str) -> String {
    format!("pin:{key}")
}

fn page_key(key: String, pinned: bool) -> String {
    if pinned {
        pinned_key(&key)
    } else {
        key
    }
}

/// The pane's slot for a page: a page kept from before, placed here this
/// frame, or (the first time) one made just after it. `parent` is the
/// window's view.
fn slot(
    panels: &Entity<WebPanels>,
    key: &str,
    url: &str,
    kind: impl FnOnce() -> PanelKind,
    parent: *mut c_void,
    open: Option<Opener>,
    cx: &mut App,
) -> AnyElement {
    if let Some(drawn) = panels.update(cx, |p, _| p.touch(key)) {
        return canvas(
            move |bounds, _, _| drawn.set((frame_now(), bounds)),
            |_, _, _, _| {},
        )
        .size_full()
        .into_any_element();
    }
    if let Some(why) = panels.read(cx).failed.get(key).cloned() {
        return away(&format!("Couldn't show this page: {why}"), open, cx);
    }
    if panels.update(cx, |p, _| p.making.insert(key.to_owned())) {
        let (panels, key, url, kind) = (panels.clone(), key.to_owned(), url.to_owned(), kind());
        // After this frame: Chromium makes its view as it's asked, which
        // shouldn't happen in the middle of the app's drawing.
        cx.defer(move |cx| panels.update(cx, |p, cx| p.make(key, url, kind, parent, cx)));
    }
    div().size_full().into_any_element()
}

thread_local! {
    /// What the pane's local page last found, for the dump.
    static LOCAL_PAGE: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// A local web page in the pane (`file.htmlpreview`), sealed: a page of the
/// pool like a panel's, but in the sealed context, reading only its own
/// folder's named assets (threadbear_web::preview_rules), with its scripts on
/// only for `scripts_for`'s bytes. `real` is the file the open gate found;
/// `opened` makes opening it again a fresh page, read again.
pub(crate) fn local_page(
    real: &str,
    scripts_for: Option<&str>,
    opened: u64,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    sealed_page(
        &preview_key(real, scripts_for, opened),
        real,
        scripts_for,
        false,
        false,
        main,
        window,
        cx,
    )
}

/// A live page's card in the transcript (live_pages.rs): the same sealed
/// page with its scripts on for `digest`'s bytes, a fresh one for each Run
/// (`run`). Shown only while the whole card is inside the transcript: its
/// native view can't be cut to the scrolled list, so partly out it hides,
/// and Chromium pauses a hidden page. `in_pane`: the same page opened big in
/// the side pane (Full size), placed whole as the pane's other pages are.
pub(crate) fn live_page(
    real: &str,
    digest: &str,
    run: u64,
    in_pane: bool,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    sealed_page(
        &live_key(real, digest, run),
        real,
        Some(digest),
        !in_pane,
        true,
        main,
        window,
        cx,
    )
}

thread_local! {
    /// The height, in points, each transcript last showed a running live
    /// page's card in, by the transcript's list, and the transcript being
    /// laid out now (`transcript_mark`). Each its own: two transcripts with a
    /// card for one page (the thread and one in a panel beside it) would
    /// otherwise overwrite one number with theirs each frame, each asking for
    /// a fresh layout, every frame (Codex's and Gemini's review, 25 Nov).
    static LIVE_ROOM: std::cell::RefCell<HashMap<EntityId, f32>> =
        std::cell::RefCell::new(HashMap::new());
    static TRANSCRIPT: Cell<Option<EntityId>> = const { Cell::new(None) };
    /// The main panel's frames (shell.rs, a cached view), from `main_panel_mark`.
    static MAIN: Cell<MainFrames> = const { Cell::new(MainFrames { laid_out: 0, drawn: 0, opaque: false, inside: false, ghost: false }) };
    /// The running live page's card as the main panel's last layout painted
    /// it: its page, that layout's frame, and where.
    static CARD: std::cell::RefCell<Option<(Rc<Cell<(u64, Bounds<Pixels>)>>, u64, Bounds<Pixels>)>> =
        const { std::cell::RefCell::new(None) };
}

#[derive(Clone, Copy)]
struct MainFrames {
    /// The last frame it was laid out afresh, and the last it was drawn at
    /// all (afresh or replayed from GPUI's cache), and whether fully opaque
    /// then (a drag dims it).
    laid_out: u64,
    drawn: u64,
    opaque: bool,
    /// Between its start and end marks as it's laid out, and inside the
    /// drag ghost's copy of it.
    inside: bool,
    ghost: bool,
}

/// Where `main_panel_mark` goes.
#[derive(Clone, Copy)]
pub(crate) enum MainMark {
    /// First and last inside the main panel's cached view, so they run only
    /// when it's laid out afresh.
    Start,
    End,
    /// Beside the cached view, so it runs whenever the panel's drawn.
    Drawn,
    /// Around the drag ghost's copy, which places nothing.
    GhostStart,
    GhostEnd,
}

/// Marks for the main panel's frames. On a frame that only redraws something
/// else (a running thread's spinner, the sidebar's ticking "20s") GPUI replays
/// the cached panel as it was, so a live page's card never places its page;
/// `sweep` then leaves the page where that layout painted it rather than
/// hiding it. Without this the page blinked on and off (Mike, 25 Nov).
pub(crate) fn main_panel_mark(mark: MainMark) -> AnyElement {
    canvas(
        move |_, window, _| {
            let frame = frame_now();
            let mut m = MAIN.with(Cell::get);
            match mark {
                MainMark::Start => {
                    m.laid_out = frame;
                    m.inside = true;
                    CARD.with(|c| c.borrow_mut().take());
                }
                MainMark::End => m.inside = false,
                MainMark::Drawn => {
                    m.drawn = frame;
                    m.opaque = window.element_opacity() >= 0.999;
                }
                MainMark::GhostStart => m.ghost = true,
                MainMark::GhostEnd => m.ghost = false,
            }
            MAIN.with(|c| c.set(m));
        },
        |_, _, _, _| {},
    )
    .absolute()
    .size_0()
    .into_any_element()
}

/// Where `drawn`'s card was painted in the main panel's last layout, if this
/// frame drew that layout again from GPUI's cache, fully opaque.
fn card_replayed(drawn: &Rc<Cell<(u64, Bounds<Pixels>)>>, frame: u64) -> Option<Bounds<Pixels>> {
    let m = MAIN.with(Cell::get);
    if m.drawn != frame || !m.opaque || m.laid_out == frame {
        return None;
    }
    CARD.with(|c| match &*c.borrow() {
        Some((card, at, bounds)) if *at == m.laid_out && Rc::ptr_eq(card, drawn) => Some(*bounds),
        _ => None,
    })
}

/// How tall the transcript is where a live page last ran, if one has.
pub(crate) fn live_room() -> Option<f32> {
    let transcript = TRANSCRIPT.with(Cell::get)?;
    LIVE_ROOM.with(|r| r.borrow().get(&transcript).copied())
}

/// Drawn just before a transcript's list (`Some`, its id) and just after
/// (`None`): the list lays its rows out, cards and all, in between, so a
/// card reads and measures its own transcript's room.
pub(crate) fn transcript_mark(transcript: Option<EntityId>) -> AnyElement {
    canvas(
        move |_, _, _| TRANSCRIPT.with(|t| t.set(transcript)),
        |_, _, _, _| {},
    )
    .absolute()
    .size_0()
    .into_any_element()
}

fn preview_key(real: &str, scripts_for: Option<&str>, opened: u64) -> String {
    format!("preview:{opened}:{}:{real}", scripts_for.unwrap_or(""))
}

/// Whether `other` is an earlier opening of the local page `key` opens (the
/// same file, opened before or with its scripts the other way): once this
/// one's made it can't be shown again, so it doesn't wait in the pool with
/// what it holds of the app's picture budget (Gemini, Daybreak 238 review).
fn earlier_preview(key: &str, other: &str) -> bool {
    other != key && preview_file(key).is_some() && preview_file(key) == preview_file(other)
}

/// The file a local page's key opens.
fn preview_file(key: &str) -> Option<&str> {
    key.strip_prefix("preview:")?.splitn(3, ':').nth(2)
}

/// Closes every opening of the local page `real` (its file panel closed):
/// none waits in the pool, holding its share of the app's picture budget
/// (Gemini's third review, Daybreak 238).
pub(crate) fn close_local_pages(real: &str, cx: &mut App) {
    let Some(panels) = panels(cx) else { return };
    panels.update(cx, |p, _| {
        // One asked for this frame isn't made after all.
        p.making.retain(|k| preview_file(k) != Some(real));
        let gone: Vec<String> = p
            .pages
            .iter()
            .map(|k| k.key.clone())
            .filter(|k| preview_file(k) == Some(real))
            .collect();
        for key in gone {
            p.forget(&key);
        }
    });
}

fn live_key(real: &str, digest: &str, run: u64) -> String {
    format!("live:{run}:{digest}:{real}")
}

/// Whether the live page made for this Run has its view hidden now (the
/// sweep hides it each frame its card isn't wholly in sight), or None
/// before it's made.
pub(crate) fn live_page_hidden(real: &str, digest: &str, run: u64, cx: &App) -> Option<bool> {
    let key = live_key(real, digest, run);
    panels(cx)?.read(cx).page(&key).map(|page| page.hidden())
}

/// Closes every live page's view but the one running now, if any: a
/// stopped page doesn't wait in the pool, running hidden.
pub(crate) fn close_live_pages(keep: Option<(&str, &str, u64)>, cx: &mut App) {
    let Some(panels) = panels(cx) else { return };
    let keep = keep.map(|(real, digest, run)| live_key(real, digest, run));
    panels.update(cx, |p, _| {
        // Nor is one asked for this frame made after all (Gemini's fifth review).
        p.making
            .retain(|k| !k.starts_with("live:") || Some(k) == keep.as_ref());
        let gone: Vec<String> = p
            .pages
            .iter()
            .map(|k| k.key.clone())
            .filter(|k| k.starts_with("live:") && Some(k) != keep.as_ref())
            .collect();
        for key in gone {
            p.forget(&key);
        }
    });
}

/// What a placement's paint does to `CARD`.
#[derive(Clone, Copy)]
enum Painted {
    /// Placed whole in the main panel's layout: where a replayed frame leaves it.
    Record,
    /// Placed in the side pane (Full size): no card of it to replay.
    Clear,
    Leave,
}

/// Placed this frame: whole, or (`clip`, a card in a transcript) only if
/// all of it is inside what the window shows of its scrolled parent.
fn placed(drawn: Rc<Cell<(u64, Bounds<Pixels>)>>, clip: bool) -> AnyElement {
    canvas(
        {
            let drawn = drawn.clone();
            move |bounds, window, _| {
                let frame = frame_now();
                let m = MAIN.with(Cell::get);
                // The drag ghost's small copy of the panel, and a panel
                // dimmed under a drag, place nothing and measure nothing: an
                // opaque page over either would hide the drag.
                if window.element_opacity() < 0.999 || (clip && m.ghost) {
                    return Painted::Leave;
                }
                if !clip {
                    drawn.set((frame, bounds));
                    return Painted::Clear;
                }
                // How tall the transcript shows, in points, for the card to
                // fit next frame (`live_room`): the answer card under the
                // reply can leave less room than the card's own height, and
                // then it would never show. Laid out again on the next frame,
                // as asking now, mid-draw, does nothing.
                let mask = window.content_mask().bounds;
                let room = f32::from(mask.size.height) / style::zoom_scale();
                if let Some(transcript) = TRANSCRIPT.with(Cell::get) {
                    let was = LIVE_ROOM.with(|r| r.borrow_mut().insert(transcript, room));
                    if was.is_none_or(|was| (was - room).abs() > 1.) {
                        window.on_next_frame(|window, _| window.refresh());
                    }
                }
                // Partly out of sight it isn't placed. Another card for the
                // same file may be, so this one leaves the page alone.
                if mask.intersect(&bounds) != bounds {
                    return Painted::Leave;
                }
                drawn.set((frame, bounds));
                if m.inside {
                    Painted::Record
                } else {
                    Painted::Leave
                }
            }
        },
        // Painted only for the layout GPUI kept: the place a replayed frame
        // leaves the page (`card_replayed`).
        move |bounds, painted, _, _| {
            CARD.with(|c| {
                let mut c = c.borrow_mut();
                match painted {
                    Painted::Record => *c = Some((drawn.clone(), frame_now(), bounds)),
                    Painted::Clear
                        if c.as_ref()
                            .is_some_and(|(card, _, _)| Rc::ptr_eq(card, &drawn)) =>
                    {
                        *c = None;
                    }
                    _ => {}
                }
            });
        },
    )
    .size_full()
    .into_any_element()
}

#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn sealed_page(
    key: &str,
    real: &str,
    scripts_for: Option<&str>,
    clip: bool,
    live: bool,
    main: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let Some(panels) = panels(cx) else {
        return note("This page can't show here.", cx);
    };
    let parent = match running("hl-page", "this page", main, None, window, cx) {
        Ok(parent) => parent,
        Err(instead) => {
            LOCAL_PAGE.with(|l| *l.borrow_mut() = format!("waiting (main window: {main})"));
            return instead;
        }
    };
    LOCAL_PAGE.with(|l| *l.borrow_mut() = "running".into());
    let key = key.to_owned();
    if let Some(drawn) = panels.update(cx, |p, _| p.touch(&key)) {
        return placed(drawn, clip);
    }
    if let Some(why) = panels.read(cx).failed.get(&key).cloned() {
        return note(&format!("Couldn't show this page: {why}"), cx);
    }
    if panels.update(cx, |p, _| p.making.insert(key.clone())) {
        // A live page gets its own bytes and nothing beside it.
        let site = match (live, scripts_for) {
            (true, Some(digest)) => threadbear_core::local_preview::Site::page_only(
                std::path::Path::new(real),
                digest.to_owned(),
            ),
            _ => threadbear_core::local_preview::Site::new(
                std::path::Path::new(real),
                scripts_for.map(str::to_owned),
            ),
        };
        match site {
            Some(site) => {
                let site = Arc::new(site);
                let preview = if live {
                    threadbear_web::PreviewSite::live(site)
                } else {
                    threadbear_web::PreviewSite::new(site, scripts_for.is_some())
                };
                let (panels, url) = (panels.clone(), preview.page_url());
                // After this frame, as a panel's page is made.
                cx.defer(move |cx| {
                    panels.update(cx, |p, cx| {
                        // Closed since it was asked for: nothing made, nothing let go.
                        if !p.making.contains(&key) {
                            return;
                        }
                        let earlier: Vec<String> = p
                            .pages
                            .iter()
                            .map(|k| k.key.clone())
                            .filter(|k| earlier_preview(&key, k))
                            .collect();
                        for gone in earlier {
                            p.forget(&gone);
                        }
                        p.make(key, url, PanelKind::Preview(preview), parent, cx)
                    })
                });
            }
            None => {
                panels.update(cx, |p, cx| {
                    p.making.remove(&key);
                    p.failed.insert(key, "its folder couldn't be read".into());
                    cx.notify();
                });
            }
        }
    }
    div().size_full().into_any_element()
}

// ---------------------------------------------------------------- drawing

/// What Open in browser opens, and its button's tip.
#[derive(Clone)]
struct Opener {
    url: String,
    tip: String,
}

/// A panel's section in the pane, drawn here rather than by the side pane so
/// its page is placed every frame (the side pane is a cached view, redrawn
/// only when it changes). None for a panel that isn't a page.
/// `pinned`: drawn in a pinned copy of the panel (pinned_panels.rs), with a
/// page of its own.
pub(crate) fn section(
    app: &Threadbear,
    thread: &ThreadSummary,
    panel_id: &str,
    pinned: bool,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let panel = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url")?;
    let panels = panels(cx)?;
    let main = window.window_handle() == app.main_window;
    let body = match &panel.convex {
        Some(configured) => convex_view(
            &panels, thread, &panel, configured, main, pinned, window, cx,
        ),
        None => page_view(&panels, &panel, main, pinned, window, cx),
    };
    let id = if pinned {
        format!("web-panel-pin-{}-{panel_id}", thread.id)
    } else {
        format!("web-panel-{panel_id}")
    };
    Some(
        div()
            .id(SharedString::from(id))
            .size_full()
            .child(body)
            .into_any_element(),
    )
}

/// What a patch's url panel can be: a web page, or one of the app's own
/// data: pages (the mock runner's stand-ins). A file or any other scheme
/// isn't loaded in a panel, which keeps its sign-ins: it opens elsewhere.
fn loads_in_panel(url: &str) -> bool {
    threadbear_web::site(url).is_some() || url.starts_with("data:")
}

fn page_view(
    panels: &Entity<WebPanels>,
    panel: &Panel,
    main: bool,
    pinned: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let Some(url) = panel.url.clone().filter(|u| !u.trim().is_empty()) else {
        return note("This panel has no page to show.", cx);
    };
    let open = Some(Opener {
        url: url.clone(),
        tip: "Open in browser".into(),
    });
    if !loads_in_panel(&url) {
        return away(
            "This panel's page isn't a web page, so it opens outside the app.",
            open,
            cx,
        );
    }
    match running(
        &format!("web-panel-{}", panel.id),
        "this panel's page",
        main,
        open.clone(),
        window,
        cx,
    ) {
        Ok(parent) => slot(
            panels,
            &page_key(url.clone(), pinned),
            &url,
            || PanelKind::Patch,
            parent,
            open,
            cx,
        ),
        Err(instead) => instead,
    }
}

/// The window's view once Chromium's running here, or what to show until it
/// is: the question, why not, or a note while it starts.
fn running(
    id: &str,
    wants: &str,
    main: bool,
    open: Option<Opener>,
    window: &mut Window,
    cx: &mut App,
) -> Result<*mut c_void, AnyElement> {
    if !main {
        // Its view is one per page, kept in the main window.
        return Err(away(
            "This panel's page shows when it's in the main window.",
            open,
            cx,
        ));
    }
    let Some(runtime) = web_runtime::runtime(cx) else {
        return Err(away(
            "There's no web runtime here, so this page opens in your browser.",
            open,
            cx,
        ));
    };
    if runtime.read(cx).state == State::Ready {
        if runtime.update(cx, |r, cx| r.ensure_engine(cx)) {
            return native_view(window)
                .ok_or_else(|| away("The window has no view to show the page in.", open, cx));
        }
        return Err(match &runtime.read(cx).engine {
            Engine::Failed(why) => away_with(
                &format!("The web runtime didn't start: {why}"),
                web_runtime::try_again_button("web-panel-try-again", cx),
                open,
                cx,
            ),
            _ => starting(cx),
        });
    }
    if let Some(prompt) = web_runtime::prompt(id, wants, cx) {
        let p = palette(cx);
        return Err(v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(14.))
            .p(px(24.))
            .child(div().max_w(px(320.)).child(prompt))
            .children(open.map(|o| open_button(&o, p, cx)))
            .into_any_element());
    }
    let why = match &runtime.read(cx).state {
        State::Unavailable => {
            "There's no web runtime for this system yet, so this page opens in your browser."
        }
        _ => "This page shows here once the web runtime is installed (Settings > Advanced).",
    };
    Err(away(why, open, cx))
}

fn starting(cx: &App) -> AnyElement {
    let secondary = style::secondary_text(cx);
    v_flex()
        .size_full()
        .items_center()
        .justify_center()
        .gap(px(10.))
        .child(Spinner::new().color(secondary).with_size(px(14.)))
        .child(
            div()
                .text_size(px(style::size::LABEL))
                .text_color(secondary)
                .child("Starting the web runtime…"),
        )
        .into_any_element()
}

/// A grey line in the middle of the pane (`PaneNote`).
fn note(text: &str, cx: &App) -> AnyElement {
    crate::files::pane_note(text, palette(cx)).into_any_element()
}

/// A line saying why the page isn't here, and Open in browser.
fn away(text: &str, open: Option<Opener>, cx: &App) -> AnyElement {
    away_with(text, None, open, cx)
}

/// `away` with a button of its own beside Open in browser.
fn away_with(text: &str, button: Option<AnyElement>, open: Option<Opener>, cx: &App) -> AnyElement {
    let p = palette(cx);
    v_flex()
        .size_full()
        .items_center()
        .justify_center()
        .gap(px(12.))
        .p(px(24.))
        .child(
            div()
                .max_w(px(320.))
                .text_center()
                .text_size(px(style::size::LABEL))
                .line_height(px(18.))
                .text_color(p.secondary)
                .child(text.to_owned()),
        )
        .child(
            h_flex()
                .gap(px(8.))
                .children(button)
                .children(open.map(|o| open_button(&o, p, cx))),
        )
        .into_any_element()
}

fn open_button(open: &Opener, _p: Palette, cx: &App) -> AnyElement {
    let url = open.url.clone();
    PushButton::new("web-panel-open", "Open in browser", open.tip.clone())
        .render(cx, move |_, _, cx| crate::files::open_web(&url, cx))
}

// ---------------------------------------------------------------- the bar

/// A pane panel's buttons at the end of its bar in the dock (`DockPaneButtons`):
/// for a page, Back once it's moved on from its own page, Reload and Open in
/// browser; for the Convex panel, New deploy key, Reload and Open in browser.
/// A pinned panel's are for its own thread's panel and page.
pub(crate) fn bar_buttons(app: &Threadbear, panel_id: &str, cx: &mut App) -> Option<AnyElement> {
    let (thread, panel_id, pinned) = match threadbear_core::pinned_panels::pinned(panel_id) {
        Some((thread, id)) => ((**app.threads.get(thread)?).clone(), id, true),
        None => (app.pane_thread()?, panel_id, false),
    };
    let panel = thread
        .panels()
        .into_iter()
        .find(|p| p.id == panel_id && p.kind == "url")?;
    // Over a preview the side pane draws its own bar.
    if !pinned
        && app
            .side
            .read(cx)
            .previews
            .get(&thread.id)
            .is_some_and(|pv| pv.from == panel_id)
    {
        return None;
    }
    let panels = panels(cx)?;
    let p = palette(cx);
    let mut row = h_flex().flex_none().items_center().pr(px(4.));
    if let Some(configured) = &panel.convex {
        let selected = panels.read(cx).selected(configured);
        let key = page_key(format!("convex:{selected}"), pinned);
        let page = panels.read(cx).page(&key).cloned();
        // A key and a reload only mean something with the dashboard here.
        let here = web_runtime::runtime(cx).is_some_and(|r| r.read(cx).engine == Engine::Running);
        if here {
            let (renew, reload) = (panels, page.clone());
            let deployment = selected.clone();
            row = row.child(bar_button(
                "web-bar-key",
                "key",
                format!("Make a new deploy key for {selected}, if the old one was revoked"),
                false,
                p,
                move |cx| {
                    renew.update(cx, |p, cx| p.renew(&deployment, cx));
                },
            ));
            row = row.child(bar_button(
                "web-bar-reload",
                "arrow.clockwise",
                "Reload panel".into(),
                page.as_ref().is_some_and(|pg| pg.loading()),
                p,
                move |_| {
                    if let Some(page) = &reload {
                        page.reload();
                    }
                },
            ));
        }
        if let Some(url) = convex::browser_url(&selected) {
            row = row.child(bar_button(
                "web-bar-open",
                "arrow.up.right",
                format!("Open {selected} in browser"),
                false,
                p,
                move |cx| {
                    crate::files::open_web(&url, cx);
                },
            ));
        }
        return Some(row.into_any_element());
    }
    let url = panel.url.filter(|u| !u.trim().is_empty())?;
    let page = panels
        .read(cx)
        .page(&page_key(url.clone(), pinned))
        .cloned();
    // Its own page moved on to another (a same-site link, a script's
    // window.open): back a page at a time.
    if let Some(page) = page.clone().filter(|pg| pg.can_go_back()) {
        row = row.child(bar_button(
            "web-bar-back",
            "chevron.left",
            "Back".into(),
            false,
            p,
            move |_| page.go_back(),
        ));
    }
    // Pin notes on the page for the thread's box (panel_pins.rs).
    if let (Some(page), Some(composer)) = (page.clone(), app.composers.get(&thread.id)) {
        let key = page_key(url.clone(), pinned);
        let on = crate::panel_pins::active(&key);
        let composer = composer.downgrade();
        row = row.child(bar_button(
            "web-bar-pins",
            if on { "paperplane" } else { "pin" },
            if on {
                "Send these notes to the message box".into()
            } else {
                "Pin notes on the page for the agent".into()
            },
            false,
            p,
            move |cx| crate::panel_pins::press(key.clone(), page.clone(), composer.clone(), cx),
        ));
    }
    if let Some(page) = page {
        let loading = page.loading();
        row = row.child(bar_button(
            "web-bar-reload",
            "arrow.clockwise",
            "Reload the panel's own page".into(),
            loading,
            p,
            move |_| page.reload(),
        ));
    }
    row = row.child(bar_button(
        "web-bar-open",
        "arrow.up.right",
        "Open in browser".into(),
        false,
        p,
        move |cx| {
            // The panel's page is the patch's to say: a web page opens, anything
            // else goes through the gate's rules as any link does.
            if loads_in_panel(&url) && !url.starts_with("data:") {
                crate::files::open_web(&url, cx);
            } else {
                crate::open_gate::open_link(&url, crate::open_gate::Origin::OtherMac, "", cx);
            }
        },
    ));
    Some(row.into_any_element())
}

/// `PaneHeaderButton`: a 26-point square with its symbol, grey until the
/// pointer's on it. `busy` shows a spinner in its place while what it
/// started is under way (a reload), and still takes a click.
fn bar_button(
    id: &'static str,
    symbol: &str,
    tip: String,
    busy: bool,
    p: Palette,
    action: impl Fn(&mut App) + 'static,
) -> AnyElement {
    let hover = p.hover;
    let fg = p.fg;
    let body: AnyElement = if busy {
        Spinner::new()
            .color(p.secondary)
            .with_size(px(11.))
            .into_any_element()
    } else {
        icon(symbol, style::size::LABEL, p.secondary).into_any_element()
    };
    tipped(
        div()
            .id(id)
            .size(px(26.))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(6.))
            .hover(move |s| s.bg(hover).text_color(fg))
            .cursor_pointer()
            .child(body),
        tip,
    )
    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
    .on_click(move |_, _, cx| action(cx))
    .into_any_element()
}

// ---------------------------------------------------------------- Convex

impl WebPanels {
    fn selected(&self, configured: &Deployment) -> String {
        self.selections
            .get(&configured.deployment)
            .cloned()
            .unwrap_or_else(|| configured.deployment.clone())
    }

    fn select(&mut self, configured: &Deployment, deployment: &str, cx: &mut Context<Self>) {
        self.selections
            .insert(configured.deployment.clone(), deployment.to_owned());
        save_selections(&self.selections);
        // Every panel showing that project now wants that deployment's key.
        let states: Vec<String> = self
            .convex
            .iter()
            .filter(|(_, s)| s.configured.deployment == configured.deployment)
            .map(|(k, _)| k.clone())
            .collect();
        for key in states {
            self.fetch(&key, cx);
        }
        cx.notify();
    }

    /// The panel's state, made (and its lookups started) the first time it's drawn.
    fn ensure_convex(
        &mut self,
        state_key: &str,
        thread: &ThreadSummary,
        panel: &Panel,
        configured: &Deployment,
        keys: bool,
        cx: &mut Context<Self>,
    ) {
        if !self.convex.contains_key(state_key) {
            self.convex.insert(
                state_key.to_owned(),
                ConvexState {
                    thread: thread.id.clone(),
                    panel: panel.id.clone(),
                    configured: configured.clone(),
                    loading_choices: true,
                    ..Default::default()
                },
            );
            self.load_choices(state_key, false, cx);
        }
        // A key only once there's a page to give it to: the runner makes
        // one on Convex the first time.
        let state = &self.convex[state_key];
        let wants = self.selected(configured);
        let has = state.key.as_ref().is_some_and(|k| k.deployment == wants)
            || state.fetching.as_deref() == Some(wants.as_str())
            || state.failure.is_some()
            || state.sign_in.is_some();
        if keys && !has {
            self.fetch(state_key, cx);
        }
    }

    fn load_choices(&mut self, state_key: &str, refresh: bool, cx: &mut Context<Self>) {
        let (Some(client), Some(state)) = (self.client.clone(), self.convex.get_mut(state_key))
        else {
            return;
        };
        state.loading_choices = true;
        let params =
            json!({ "threadId": state.thread, "panelId": state.panel, "refresh": refresh });
        let state_key = state_key.to_owned();
        cx.spawn(async move |this, cx| {
            let answer = crate::call(client, "panels.convexDeployments", params).await;
            this.update(cx, |p, cx| {
                let selected = p.convex.get(&state_key).map(|s| p.selected(&s.configured));
                let Some(state) = p.convex.get_mut(&state_key) else {
                    return;
                };
                match answer
                    .map(|v| serde_json::from_value::<convex::Choices>(v).unwrap_or_default())
                {
                    Ok(listed) => {
                        state.choices =
                            convex::with_configured(listed.deployments, &state.configured);
                        state.note = listed.note;
                    }
                    Err(e) => {
                        state.choices = convex::with_configured(Vec::new(), &state.configured);
                        state.note =
                            Some(format!("Couldn't load other deployments: {}", e.message));
                    }
                }
                state.loading_choices = false;
                let configured = state.configured.clone();
                // A remembered choice the project no longer has: back to its own.
                if selected.is_some_and(|s| !state.choices.iter().any(|c| c.deployment == s)) {
                    p.select(&configured, &configured.deployment, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// Asks the runner for the shown deployment's key (`panels.convexKey`),
    /// renewing it if New deploy key was pressed for it.
    fn fetch(&mut self, state_key: &str, cx: &mut Context<Self>) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let Some(configured) = self.convex.get(state_key).map(|s| s.configured.clone()) else {
            return;
        };
        let target = self.selected(&configured);
        let renew = self.renewing.remove(&target);
        let Some(state) = self.convex.get_mut(state_key) else {
            return;
        };
        if renew || state.key.as_ref().is_some_and(|k| k.deployment != target) {
            state.key = None;
        }
        state.failure = None;
        state.fetching = Some(target.clone());
        let params = json!({ "threadId": state.thread, "panelId": state.panel, "deployment": target, "renew": renew });
        let state_key = state_key.to_owned();
        cx.spawn(async move |this, cx| {
            let answer = crate::call(client, "panels.convexKey", params).await;
            this.update(cx, |p, cx| {
                let now = p.convex.get(&state_key).map(|s| p.selected(&s.configured));
                let Some(state) = p.convex.get_mut(&state_key) else {
                    return;
                };
                // A newer choice was made while this was on its way.
                if now.as_deref() != Some(target.as_str())
                    || state.fetching.as_deref() != Some(target.as_str())
                {
                    return;
                }
                state.fetching = None;
                match answer.map(serde_json::from_value::<Key>) {
                    Ok(Ok(key)) => {
                        state.key = Some(key);
                        state.sign_in_failure = None;
                    }
                    Ok(Err(_)) => {
                        state.failure = Some((
                            "The runner's answer had no deploy key in it.".into(),
                            -32000,
                        ))
                    }
                    Err(e) => state.failure = Some((e.message, e.code)),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    /// New deploy key: drops the page with the old key and asks for a fresh one.
    fn renew(&mut self, deployment: &str, cx: &mut Context<Self>) {
        self.forget(&format!("convex:{deployment}"));
        self.forget(&pinned_key(&format!("convex:{deployment}")));
        self.renewing.insert(deployment.to_owned());
        let states: Vec<String> = self
            .convex
            .iter()
            .filter(|(_, s)| self.selected(&s.configured) == deployment)
            .map(|(k, _)| k.clone())
            .collect();
        for key in states {
            if let Some(state) = self.convex.get_mut(&key) {
                state.key = None;
            }
            self.fetch(&key, cx);
        }
        cx.notify();
    }

    /// Signs the runner's Convex CLI in (`panels.convexLogin`): opens its page
    /// in the browser on this Mac (any browser can approve it, so another
    /// Mac's runner works too), polls until it's done, then asks for the key.
    fn sign_in(&mut self, state_key: &str, force: bool, cx: &mut Context<Self>) {
        let Some(client) = self.client.clone() else {
            return;
        };
        let Some(state) = self.convex.get_mut(state_key) else {
            return;
        };
        state.sign_in_failure = None;
        state.sign_in = Some(Login {
            state: "waiting".into(),
            ..Default::default()
        });
        let (thread, panel) = (state.thread.clone(), state.panel.clone());
        let key = state_key.to_owned();
        let task = cx.spawn(async move |this, cx| {
            let mut answer = crate::call(
                client.clone(),
                "panels.convexLogin",
                json!({ "threadId": thread, "panelId": panel, "force": force }),
            )
            .await
            .map(|v| serde_json::from_value::<Login>(v).unwrap_or_default());
            if let Ok(started) = &answer {
                if let Some(page) = started.page() {
                    cx.update(|cx| crate::files::open_web(&page, cx));
                }
            }
            loop {
                let now = match &answer {
                    Ok(now) if now.state == "waiting" => now.clone(),
                    _ => break,
                };
                // A page that isn't Convex's, first or on a later look:
                // nothing to open, and the sign-in stops saying so.
                if let Some(refused) = now.refused_page() {
                    let _ = this.update(cx, |p, cx| {
                        if let Some(s) = p.convex.get_mut(&key) {
                            s.sign_in = None;
                            s.sign_in_failure = Some(refused);
                        }
                        cx.notify();
                    });
                    return;
                }
                let _ = this.update(cx, |p, cx| {
                    if let Some(s) = p.convex.get_mut(&key) {
                        s.sign_in = Some(now);
                    }
                    cx.notify();
                });
                cx.background_executor().timer(Duration::from_secs(2)).await;
                answer = crate::call(
                    client.clone(),
                    "panels.convexLogin",
                    json!({ "threadId": thread, "panelId": panel, "check": true }),
                )
                .await
                .map(|v| serde_json::from_value::<Login>(v).unwrap_or_default());
            }
            let _ = this.update(cx, |p, cx| {
                let Some(s) = p.convex.get_mut(&key) else {
                    return;
                };
                s.sign_in = None;
                match answer {
                    Ok(done) if done.state == "done" => {
                        s.failure = None;
                        p.load_choices(&key, true, cx);
                        p.fetch(&key, cx);
                    }
                    Ok(other) => {
                        s.sign_in_failure = Some(
                            other
                                .message
                                .unwrap_or_else(|| "The sign-in didn't finish. Try again.".into()),
                        )
                    }
                    Err(e) => s.sign_in_failure = Some(e.message),
                }
                cx.notify();
            });
        });
        if let Some(state) = self.convex.get_mut(state_key) {
            state.sign_in_task = Some(task);
        }
        cx.notify();
    }

    fn stop_sign_in(&mut self, state_key: &str, cx: &mut Context<Self>) {
        if let Some(state) = self.convex.get_mut(state_key) {
            state.sign_in_task = None;
            state.sign_in = None;
        }
        cx.notify();
    }
}

/// Where Convex's embedded dashboard is: Convex's own, or in a scripted app
/// a stand-in a spec serves (THREADBEAR_CONVEX_EMBEDDED), so the key's way
/// into the page can be checked without Convex. Never in a release build:
/// the page gets a deploy key.
fn embedded() -> String {
    #[cfg(feature = "automation")]
    if let Some(url) = std::env::var("THREADBEAR_CONVEX_EMBEDDED")
        .ok()
        .filter(|u| u.starts_with("http://127.0.0.1:"))
    {
        return url;
    }
    convex::EMBEDDED.to_owned()
}

#[expect(
    clippy::too_many_arguments,
    reason = "baselined when the lint was turned on (20 Nov 2026); take it off when this is next split up"
)]
fn convex_view(
    panels: &Entity<WebPanels>,
    thread: &ThreadSummary,
    panel: &Panel,
    configured: &Deployment,
    main: bool,
    pinned: bool,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let state_key = format!("{}/{}", thread.id, panel.id);
    let selected = panels.read(cx).selected(configured);
    let open = convex::browser_url(&selected).map(|url| Opener {
        url,
        tip: format!("Open {selected} in browser"),
    });
    // The page, if Chromium's running here; else what's shown instead.
    let parent = running(
        &format!("convex-panel-{}", panel.id),
        "the Convex dashboard here",
        main,
        open.clone(),
        window,
        cx,
    );
    panels.update(cx, |p, cx| {
        p.ensure_convex(&state_key, thread, panel, configured, parent.is_ok(), cx)
    });
    let header = convex_header(panels, &state_key, configured, &selected, window, cx);
    let body = match parent {
        Err(instead) => instead,
        Ok(parent) => convex_body(panels, &state_key, &selected, pinned, parent, open, cx),
    };
    v_flex()
        .size_full()
        .child(header)
        .child(div().h(px(1.)).flex_none().bg(style::hairline(cx)))
        .child(div().flex_1().min_h_0().child(body))
        .into_any_element()
}

/// The project, the deployment menu and the deployment's name, with the
/// runner's note on what it couldn't list under them.
fn convex_header(
    panels: &Entity<WebPanels>,
    state_key: &str,
    configured: &Deployment,
    selected: &str,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let p = palette(cx);
    let state = panels.read(cx).convex.get(state_key);
    let loading = state.is_none_or(|s| s.loading_choices);
    let choices = state.map(|s| s.choices.clone()).unwrap_or_default();
    let label = convex::label(&choices, selected).to_owned();
    let note = state.and_then(|s| s.note.clone());
    let mut row = h_flex().gap(px(8.)).items_center().min_w_0();
    if let (Some(project), Some(tip)) = (&configured.project, configured.project_tip()) {
        row = row.child(tipped_as(
            div()
                .id("convex-project")
                .flex_none()
                .text_size(px(style::size::LABEL))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(p.fg)
                .child(project.clone()),
            tip,
            gpui_kit::Role::GenericContainer,
        ));
    }
    let view = native_view(window);
    let (menu_panels, menu_key, menu_configured) =
        (panels.clone(), state_key.to_owned(), configured.clone());
    let hover = p.hover;
    let mut menu = div()
        .id("convex-deployment-menu")
        .flex_none()
        .h(px(22.))
        .px(px(6.))
        .flex()
        .items_center()
        .gap(px(4.))
        .rounded(px(5.))
        .text_size(px(style::size::LABEL))
        .font_weight(FontWeight::MEDIUM)
        .text_color(p.fg)
        .child(label)
        .child(icon("chevron.down", style::size::SMALL - 2., p.secondary));
    if loading {
        menu = menu.opacity(0.5);
    } else {
        menu = menu
            .cursor_pointer()
            .hover(move |s| s.bg(hover))
            .on_click(move |event, _, cx| {
                let at = event.position();
                open_deployment_menu(&menu_panels, &menu_key, &menu_configured, view, at, cx);
            });
    }
    row = row.child(tipped(menu, "Choose the deployment shown in this panel"));
    row = row.child(tipped_as(
        div()
            .id("convex-deployment")
            .min_w_0()
            .truncate()
            .font_family(cx.theme().mono_font_family.clone())
            .text_size(px(style::size::SMALL))
            .text_color(p.secondary)
            .child(selected.to_owned()),
        selected.to_owned(),
        gpui_kit::Role::GenericContainer,
    ));
    row = row.child(div().flex_1());
    if loading {
        row = row.child(Spinner::new().color(p.secondary).with_size(px(10.)));
    }
    let mut header = v_flex()
        .flex_none()
        .gap(px(6.))
        .px(px(12.))
        .py(px(8.))
        .child(row);
    if let Some(note) = note {
        header = header.child(tipped_as(
            div()
                .id("convex-choices-note")
                .text_size(px(style::size::SMALL))
                .line_height(px(15.))
                .text_color(p.secondary)
                .line_clamp(2)
                .child(note.clone()),
            note,
            gpui_kit::Role::GenericContainer,
        ));
    }
    header.into_any_element()
}

/// The deployment menu, native so it comes up over the page: each choice
/// with its label and name, ticked when shown, then Refresh deployments.
fn open_deployment_menu(
    panels: &Entity<WebPanels>,
    state_key: &str,
    configured: &Deployment,
    view: Option<*mut c_void>,
    at: Point<Pixels>,
    cx: &mut App,
) {
    let Some(view) = view else { return };
    let (choices, selected) = {
        let p = panels.read(cx);
        (
            p.convex
                .get(state_key)
                .map(|s| s.choices.clone())
                .unwrap_or_default(),
            p.selected(configured),
        )
    };
    let mut items: Vec<threadbear_web::MenuItem> = choices
        .iter()
        .map(|c| threadbear_web::MenuItem {
            title: format!("{} · {}", c.label, c.deployment),
            symbol: "server.rack".into(),
            tip: format!("Show {} in this panel", c.deployment),
            checked: c.deployment == selected,
        })
        .collect();
    items.push(threadbear_web::MenuItem::default());
    items.push(threadbear_web::MenuItem {
        title: "Refresh deployments".into(),
        symbol: "arrow.clockwise".into(),
        tip: "Look up this project's development and production deployments again".into(),
        checked: false,
    });
    let (panels, state_key, configured) =
        (panels.clone(), state_key.to_owned(), configured.clone());
    panels.update(cx, |p, cx| {
        if let Some(s) = p.convex.get_mut(&state_key) {
            s.menu_open = true;
        }
        cx.notify();
    });
    // From a task, outside the app's update: the menu's loop runs until it's
    // closed, and the windows go on drawing behind it (as alert.rs's do).
    cx.spawn(async move |cx| {
        // SAFETY: the content view of the window the menu was clicked in
        // (native_view), and this task runs on the main thread on its loop's
        // next turn. The click being handled is the menu's, so nothing has
        // asked that window to close by then.
        let chosen = unsafe {
            threadbear_web::popup_menu(view, f32::from(at.x), f32::from(at.y) + 4., &items)
        };
        cx.update(|cx| {
            panels.update(cx, |p, cx| {
                if let Some(s) = p.convex.get_mut(&state_key) {
                    s.menu_open = false;
                }
                match chosen {
                    Some(i) if i < choices.len() => {
                        p.select(&configured, &choices[i].deployment, cx)
                    }
                    Some(i) if i == items.len() - 1 => p.load_choices(&state_key, true, cx),
                    _ => {}
                }
                cx.notify();
            })
        });
    })
    .detach();
}

/// The dashboard once there's a key, the sign-in under way, why there's no
/// key with what to do about it, or a note while it's asked for.
fn convex_body(
    panels: &Entity<WebPanels>,
    state_key: &str,
    selected: &str,
    pinned: bool,
    parent: *mut c_void,
    open: Option<Opener>,
    cx: &mut App,
) -> AnyElement {
    let p = palette(cx);
    let (key, sign_in, failure, sign_in_failure, loading) = {
        let s = panels.read(cx).convex.get(state_key);
        (
            s.and_then(|s| s.key.clone()),
            s.and_then(|s| s.sign_in.clone()),
            s.and_then(|s| s.failure.clone()),
            s.and_then(|s| s.sign_in_failure.clone()),
            s.is_none_or(|s| s.loading_choices),
        )
    };
    if let Some(key) = key.filter(|k| k.deployment == selected) {
        let url = embedded();
        let origin = convex::origin_of(&url);
        let script = move || PanelKind::Convex {
            credentials_script: convex::credentials_script(&key, &origin),
        };
        return slot(
            panels,
            &page_key(format!("convex:{selected}"), pinned),
            &url,
            script,
            parent,
            open,
            cx,
        );
    }
    let words = |text: String, color: Hsla, weight: FontWeight| {
        div()
            .max_w(px(320.))
            .text_center()
            .text_size(px(style::size::LABEL))
            .line_height(px(18.))
            .font_weight(weight)
            .text_color(color)
            .child(text)
    };
    let column = || {
        v_flex()
            .size_full()
            .items_center()
            .justify_center()
            .gap(px(12.))
            .p(px(24.))
    };
    if let Some(login) = sign_in.filter(|l| l.state == "waiting") {
        let stop = (panels.clone(), state_key.to_owned());
        let mut buttons = h_flex().gap(px(8.));
        if let Some(page) = login.page() {
            buttons = buttons.child(
                PushButton::new(
                    "convex-sign-in-again",
                    "Open the page again",
                    "Open Convex's sign-in page in your browser",
                )
                .render(cx, move |_, _, cx| crate::files::open_web(&page, cx)),
            );
        }
        buttons = buttons.child(
            PushButton::new(
                "convex-sign-in-cancel",
                "Cancel",
                "Stop waiting for the sign-in",
            )
            .render(cx, move |_, _, cx| {
                stop.0.update(cx, |p, cx| p.stop_sign_in(&stop.1, cx))
            }),
        );
        return column()
            .child(Spinner::new().color(p.secondary).with_size(px(14.)))
            .child(words("Approve the sign-in in your browser.".into(), p.fg, FontWeight::MEDIUM))
            .children(login.code.map(|code| words(format!("Convex shows the code {code}. The dashboard opens here once you've approved it."), p.secondary, FontWeight::NORMAL)))
            .child(buttons)
            .into_any_element();
    }
    if let Some((message, code)) = failure {
        let mut col = column();
        if code == convex::SIGNED_OUT {
            col = col
                .child(words(
                    "Sign in to Convex to see this dashboard.".into(),
                    p.fg,
                    FontWeight::MEDIUM,
                ))
                .child(words(
                    "Your browser opens to approve it, then the dashboard loads here by itself."
                        .into(),
                    p.secondary,
                    FontWeight::NORMAL,
                ));
        } else {
            col = col.child(words(message, p.secondary, FontWeight::NORMAL));
        }
        if let Some(why) = sign_in_failure {
            col = col.child(
                div()
                    .max_w(px(320.))
                    .text_center()
                    .text_size(px(style::size::SMALL))
                    .text_color(p.secondary)
                    .child(why),
            );
        }
        let mut buttons = h_flex().gap(px(8.));
        if code == convex::SIGNED_OUT {
            let go = (panels.clone(), state_key.to_owned());
            buttons = buttons.child(
                PushButton::new(
                    "convex-sign-in",
                    "Sign in to Convex",
                    "Sign the runner's Convex CLI in, in your browser",
                )
                .render(cx, move |_, _, cx| {
                    go.0.update(cx, |p, cx| p.sign_in(&go.1, false, cx))
                }),
            );
        } else if code == convex::NO_ACCESS {
            let go = (panels.clone(), state_key.to_owned());
            buttons = buttons.child(
                PushButton::new(
                    "convex-sign-in-other",
                    "Sign in as someone else",
                    "Sign the runner's Convex CLI in with another Convex account",
                )
                .render(cx, move |_, _, cx| {
                    go.0.update(cx, |p, cx| p.sign_in(&go.1, true, cx))
                }),
            );
        }
        let again = (panels.clone(), state_key.to_owned());
        buttons = buttons.child(
            PushButton::new(
                "convex-try-again",
                "Try again",
                "Ask the runner for a deploy key again",
            )
            .render(cx, move |_, _, cx| {
                again.0.update(cx, |p, cx| p.fetch(&again.1, cx))
            }),
        );
        return col.child(buttons).into_any_element();
    }
    note(
        &if loading {
            "Finding deployments…".to_owned()
        } else {
            format!("Getting a deploy key for {selected}…")
        },
        cx,
    )
}

// ---------------------------------------------------------------- remembered

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Stored {
    /// The deployment shown, by the one a panel is configured with.
    convex_deployments: HashMap<String, String>,
}

/// A small file in the data folder, as the Files panel's choices are
/// (files_store.rs); the Swift app keeps these in UserDefaults.
fn store_path() -> std::path::PathBuf {
    threadbear_client::config::RunnerConfig::from_env()
        .home
        .join("desktop-web-panels.json")
}

fn load_selections() -> HashMap<String, String> {
    std::fs::read_to_string(store_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Stored>(&text).ok())
        .unwrap_or_default()
        .convex_deployments
}

fn save_selections(selections: &HashMap<String, String>) {
    if let Ok(text) = serde_json::to_string_pretty(&Stored {
        convex_deployments: selections.clone(),
    }) {
        // Best effort: it's a preference, not data. Written whole, and only
        // this user's, as everything in the data folder is.
        let _ = threadbear_core::private_file::write(&store_path(), text.as_bytes());
    }
}

// ---------------------------------------------------------------- dumps

/// A kept page's address as the dump gives it: a pinned copy's as its own,
/// the Convex dashboard's as the embedded page.
fn dumped_url(key: &str) -> String {
    let key = key.strip_prefix("pin:").unwrap_or(key);
    key.strip_prefix("convex:")
        .map_or(key.to_owned(), |_| embedded())
}

fn page_dump(key: &str, kept: Option<&Kept>, frame: u64) -> Value {
    match kept {
        None => json!({ "key": key }),
        Some(k) => {
            let (stamp, b) = k.drawn.get();
            let (x, y, w, h) = k.page.bounds();
            json!({
                "key": key,
                "url": dumped_url(&k.key),
                "address": k.page.address(),
                "title": k.page.title(),
                "loading": k.page.loading(),
                "loads": k.page.loads(),
                "canGoBack": k.page.can_go_back(),
                "hidden": k.page.hidden(),
                "muted": k.page.muted(),
                "hasKeyboard": k.page.has_keyboard(),
                "placedThisFrame": stamp == frame,
                "slot": [f32::from(b.origin.x), f32::from(b.origin.y), f32::from(b.size.width), f32::from(b.size.height)],
                "frame": [x, y, w, h],
                "picture": k.page.picture_size().map(|(w, h)| json!([w, h])),
            })
        }
    }
}

/// The dump's `webPanels`: every page kept, and the links that left one.
pub(crate) fn dump(cx: &App) -> Value {
    let Some(panels) = panels(cx) else {
        return Value::Null;
    };
    let p = panels.read(cx);
    let frame = frame_now();
    json!({
        "pages": p.pages.iter().map(|k| page_dump(&k.key, Some(k), frame)).collect::<Vec<_>>(),
        "left": p.left,
        "covered": p.covered,
        // Why a page couldn't be made, by its key.
        "failed": p.failed,
        "localPage": LOCAL_PAGE.with(|l| l.borrow().clone()),
        "edits": EDITS.with(|e| e.borrow().clone()),
    })
}

/// The pane's `web`, for a page panel that's showing: what it shows (a page,
/// the runtime's question, why it can't, or a note), its bar's buttons, and
/// for the Convex panel its header and state.
pub(crate) fn fill_pane_dump(
    pane: &mut serde_json::Map<String, Value>,
    thread: &ThreadSummary,
    id: &str,
    cx: &App,
) {
    let Some(panel) = thread
        .panels()
        .into_iter()
        .find(|p| p.id == id && p.kind == "url")
    else {
        return;
    };
    let Some(panels) = panels(cx) else { return };
    let p = panels.read(cx);
    let runtime = web_runtime::runtime(cx).map(|r| r.read(cx));
    let ready = runtime.is_some_and(|r| r.state == State::Ready && r.engine == Engine::Running);
    let blocked = match runtime {
        _ if ready => None,
        Some(r) if r.asks() => Some(("prompt", String::new())),
        Some(r) if r.state == State::Ready => Some((
            "starting",
            match &r.engine {
                Engine::Failed(why) => format!("The web runtime didn't start: {why}"),
                _ => "Starting the web runtime…".into(),
            },
        )),
        Some(r) if r.state == State::Unavailable => Some((
            "note",
            "There's no web runtime for this system yet, so this page opens in your browser."
                .into(),
        )),
        _ => Some((
            "note",
            "This page shows here once the web runtime is installed (Settings > Advanced).".into(),
        )),
    };
    let mut web = serde_json::Map::new();
    let page_key;
    let mut buttons: Vec<String> = Vec::new();
    if let Some(configured) = &panel.convex {
        let selected = p.selected(configured);
        page_key = format!("convex:{selected}");
        let state = p.convex.get(&format!("{}/{}", thread.id, panel.id));
        let choices = state.map(|s| s.choices.clone()).unwrap_or_default();
        let shows = match (blocked.as_ref(), state) {
            (Some((what, _)), _) => (*what).to_owned(),
            (None, None) => "finding".into(),
            (None, Some(s)) if s.key.as_ref().is_some_and(|k| k.deployment == selected) => {
                if p.page(&page_key).is_some() {
                    "page".into()
                } else {
                    "loading".into()
                }
            }
            (None, Some(s)) if s.sign_in.as_ref().is_some_and(|l| l.state == "waiting") => {
                "signingIn".into()
            }
            (None, Some(s)) if s.failure.is_some() => "failed".into(),
            (None, Some(s)) if s.loading_choices => "finding".into(),
            _ => "gettingKey".into(),
        };
        web.insert("shows".into(), json!(shows));
        web.insert(
            "convex".into(),
            json!({
                "project": configured.project,
                "label": convex::label(&choices, &selected),
                "deployment": selected,
                "choices": choices.iter().map(|c| format!("{} · {}", c.label, c.deployment)).collect::<Vec<_>>(),
                "note": state.and_then(|s| s.note.clone()),
                "failure": state.and_then(|s| s.failure.as_ref().map(|f| f.0.clone())),
                "code": state.and_then(|s| s.sign_in.as_ref().and_then(|l| l.code.clone())),
                "signInFailure": state.and_then(|s| s.sign_in_failure.clone()),
                "menuOpen": state.is_some_and(|s| s.menu_open),
            }),
        );
        if ready {
            buttons.push(format!(
                "Make a new deploy key for {selected}, if the old one was revoked"
            ));
            buttons.push("Reload panel".into());
        }
        if convex::browser_url(&selected).is_some() {
            buttons.push(format!("Open {selected} in browser"));
        }
    } else {
        let url = panel.url.clone().unwrap_or_default();
        page_key = url.clone();
        web.insert("url".into(), json!(url));
        let shows = match blocked.as_ref() {
            _ if url.trim().is_empty() || !loads_in_panel(&url) => "note".to_owned(),
            Some((what, _)) => (*what).to_owned(),
            None if p.failed.contains_key(&url) => "failed".into(),
            None if p.page(&url).is_some() => "page".into(),
            None => "loading".into(),
        };
        web.insert("shows".into(), json!(shows));
        if let Some(page) = p.page(&url) {
            if page.can_go_back() {
                buttons.push("Back".into());
            }
            // The pins' button, as the bar draws it (panel_pins.rs).
            buttons.push(if crate::panel_pins::active(&url) {
                "Send these notes to the message box".into()
            } else {
                "Pin notes on the page for the agent".into()
            });
            buttons.push("Reload the panel's own page".into());
        }
        buttons.push("Open in browser".into());
    }
    if let Some((_, why)) = blocked.filter(|(_, why)| !why.is_empty()) {
        web.insert("note".into(), json!(why));
    }
    if let Some(why) = p.failed.get(&page_key) {
        web.insert(
            "note".into(),
            json!(format!("Couldn't show this page: {why}")),
        );
    }
    web.insert("buttons".into(), json!(buttons));
    let kept = p.pages.iter().find(|k| k.key == page_key);
    if kept.is_some() {
        web.insert("page".into(), page_dump(&page_key, kept, frame_now()));
    }
    pane.insert("web".into(), Value::Object(web));
}

// ---------------------------------------------------------------- automation

/// `{"cmd":"webPanel","do":"eval"|"click"|"drop"|"focus"|"wait"|"choose", "key"?, "js"?, "selector"?, "times"?, "file"?, "title"?, "deployment"?, "wait"?}`:
/// a script's way into a panel's page, the one shown last unless `key` names
/// another. `eval` runs `js` in the page and answers its value; `click`
/// clicks the element `selector` finds with a person's gesture behind it
/// (DevTools' `userGesture`, which is what decides whether a link leaves the
/// panel; `times` clicks again straight after); `drop` drops the file at
/// `file` on it as the Finder
/// would; `focus` gives the page
/// the keyboard, as a click in it does; `wait` waits until it's done loading
/// (and has `title`, if given). Each answers the page's dump. `choose` picks
/// `deployment` in the Convex panel that offers it.
#[cfg(feature = "automation")]
pub(crate) async fn automation(cmd: &Value, cx: &mut AsyncApp) -> Result<Value, String> {
    let wait = Duration::from_secs_f64(cmd["wait"].as_f64().unwrap_or(10.));
    let since = std::time::Instant::now();
    // `choose`: a pick from a Convex panel's deployment menu, which is a
    // native menu a script can't reach.
    if cmd["do"] == "choose" {
        let deployment = cmd["deployment"]
            .as_str()
            .ok_or("choose needs deployment")?
            .to_owned();
        return cx.update(|cx| {
            let panels = panels(cx).ok_or("no web panels")?;
            panels.update(cx, |p, cx| {
                let configured = p
                    .convex
                    .values()
                    .find(|s| s.choices.iter().any(|c| c.deployment == deployment))
                    .map(|s| s.configured.clone())
                    .ok_or(format!("no Convex panel offers {deployment}"))?;
                p.select(&configured, &deployment, cx);
                Ok(json!({ "chosen": deployment }))
            })
        });
    }
    let find = |cx: &mut AsyncApp| -> Option<(String, Rc<PanelPage>)> {
        cx.update(|cx| {
            let panels = panels(cx)?;
            let p = panels.read(cx);
            let kept = match cmd["key"].as_str() {
                Some(key) => p.pages.iter().find(|k| k.key == key),
                None => p.pages.iter().max_by_key(|k| k.drawn.get().0),
            }?;
            Some((kept.key.clone(), kept.page.clone()))
        })
    };
    // The page may still be on its way (made just after the frame that asked for it).
    let (key, page) = loop {
        if let Some(found) = find(cx) {
            break found;
        }
        if since.elapsed() > wait {
            return Err("there's no panel page".into());
        }
        cx.background_executor()
            .timer(Duration::from_millis(100))
            .await;
    };
    match cmd["do"].as_str().unwrap_or("") {
        "eval" => {
            let js = cmd["js"].as_str().ok_or("eval needs js")?;
            let answer = page
                .devtools(
                    "Runtime.evaluate",
                    json!({ "expression": js, "returnByValue": true, "awaitPromise": true }),
                )
                .await
                .map_err(|_| "the page went away".to_owned())??;
            if let Some(why) = answer.get("exceptionDetails") {
                return Err(format!(
                    "the script threw: {}",
                    why["exception"]["description"]
                        .as_str()
                        .or(why["text"].as_str())
                        .unwrap_or("?")
                ));
            }
            return Ok(
                json!({ "value": answer["result"]["value"], "page": cx.update(|cx| dump_page(&key, cx)) }),
            );
        }
        "click" => {
            let selector = cmd["selector"].as_str().ok_or("click needs selector")?;
            // The element's own click, run with a person's gesture behind it
            // (DevTools' `userGesture`), which is what the panel's rules go
            // by. Mouse events posted through DevTools' Input domain went
            // missing now and then on a busy check host (no new window was
            // even asked for), and a gesture is all they'd add.
            let click = format!(
                "(() => {{ const e = document.querySelector({}); if (!e) return false; e.scrollIntoView({{ block: 'center' }}); e.click(); return true; }})()",
                serde_json::to_string(selector).unwrap_or_default()
            );
            // `times`: clicks one straight after another, each a gesture of
            // its own, as fast as DevTools takes them.
            for _ in 0..cmd["times"].as_u64().unwrap_or(1).clamp(1, 10) {
                // Counted as a person's click in the page, as AppKit counts
                // a real one (LeaveGate).
                page.note_input();
                let done = page
                    .devtools(
                        "Runtime.evaluate",
                        json!({ "expression": click, "returnByValue": true, "userGesture": true }),
                    )
                    .await
                    .map_err(|_| "the page went away".to_owned())?;
                match done {
                    Ok(done) if done["result"]["value"] != json!(true) => {
                        return Err(format!("nothing in the page matches {selector}"))
                    }
                    Ok(_) => {}
                    // The click took the page somewhere before DevTools could
                    // answer: it worked.
                    Err(why) if why.contains("navigated or closed") => {}
                    Err(why) => return Err(why),
                }
            }
        }
        // A file from the Finder dropped on the page at (`x`, `y`), through
        // DevTools' Input domain as a real drop is delivered: `file` is its path.
        "drop" => {
            let file = cmd["file"].as_str().ok_or("drop needs file")?;
            let (x, y) = (
                cmd["x"].as_f64().unwrap_or(60.),
                cmd["y"].as_f64().unwrap_or(60.),
            );
            // Copy, link or move, as the Finder offers.
            let data = json!({ "items": [], "files": [file], "dragOperationsMask": 1 | 2 | 16 });
            for kind in ["dragEnter", "dragOver", "drop"] {
                page.devtools(
                    "Input.dispatchDragEvent",
                    json!({ "type": kind, "x": x, "y": y, "data": data }),
                )
                .await
                .map_err(|_| "the page went away".to_owned())??;
            }
        }
        // The keyboard, as a click in the page gives it. A scripted app's
        // window is never in front, so Chromium would take the page as
        // unfocused, as a page in a window behind others is, and leave
        // Select All and the like undone: it's told to act as a page in the
        // front window does.
        "focus" => {
            page.focus();
            page.devtools(
                "Emulation.setFocusEmulationEnabled",
                json!({ "enabled": true }),
            )
            .await
            .map_err(|_| "the page went away".to_owned())??;
        }
        "wait" => {
            let title = cmd["title"].as_str();
            loop {
                let done = !page.loading() && title.is_none_or(|t| page.title() == t);
                if done {
                    break;
                }
                if since.elapsed() > wait {
                    return Err(format!(
                        "the page didn't finish (title {:?}, loading {})",
                        page.title(),
                        page.loading()
                    ));
                }
                cx.background_executor()
                    .timer(Duration::from_millis(100))
                    .await;
            }
        }
        other => {
            return Err(format!(
                "do must be eval, click, drop, focus, wait or choose, not {other:?}"
            ))
        }
    }
    Ok(cx.update(|cx| dump_page(&key, cx)))
}

/// Swift's `convex` command, using the same validated list and selection
/// model as the deployment menu, even before a page has been made.
#[cfg(feature = "automation")]
pub(crate) async fn convex_command(
    app: &WeakEntity<Threadbear>,
    cmd: &Value,
    cx: &mut AsyncApp,
) -> Result<Value, String> {
    let (thread, panel, configured, client) = app
        .read_with(cx, |app, _| {
            let thread = app.open_thread()?;
            let panel = thread.panels().into_iter().find(|p| p.convex.is_some())?;
            Some((
                thread.id.clone(),
                panel.id.clone(),
                panel.convex?,
                app.client.clone(),
            ))
        })
        .map_err(|e| e.to_string())?
        .ok_or("no Convex cloud panel")?;
    if let Some(deployment) = cmd["deployment"].as_str() {
        let answer = crate::call(
            client,
            "panels.convexDeployments",
            json!({ "threadId": thread, "panelId": panel }),
        )
        .await
        .map_err(|e| e.message)?;
        let listed: convex::Choices = serde_json::from_value(answer).map_err(|e| e.to_string())?;
        let choices = convex::with_configured(listed.deployments, &configured);
        if !choices.iter().any(|c| c.deployment == deployment) {
            return Err("unknown deployment".into());
        }
        cx.update(|cx| {
            let panels = panels(cx).ok_or("no web panels")?;
            panels.update(cx, |p, cx| p.select(&configured, deployment, cx));
            Ok::<_, String>(())
        })?;
    }
    cx.update(|cx| {
        let panels = panels(cx).ok_or("no web panels")?;
        let selected = panels.read(cx).selected(&configured);
        Ok(json!(format!(
            "ok {selected} browser={}",
            convex::browser_url(&selected).unwrap_or_else(|| "none".into())
        )))
    })
}

#[cfg(feature = "automation")]
fn dump_page(key: &str, cx: &App) -> Value {
    let Some(panels) = panels(cx) else {
        return Value::Null;
    };
    let p = panels.read(cx);
    page_dump(key, p.pages.iter().find(|k| k.key == key), frame_now())
}

#[cfg(test)]
mod preview_tests {
    use super::{earlier_preview, preview_key};

    #[test]
    fn opening_a_local_page_again_lets_go_of_its_earlier_openings() {
        let now = preview_key("/r/a:b.html", Some("d1"), 3);
        assert!(earlier_preview(&now, &preview_key("/r/a:b.html", None, 2)));
        assert!(earlier_preview(
            &now,
            &preview_key("/r/a:b.html", Some("d1"), 1)
        ));
        assert!(!earlier_preview(&now, &now));
        assert!(!earlier_preview(&now, &preview_key("/r/a.html", None, 2)));
        assert!(!earlier_preview(&now, "live:2:d1:/r/a:b.html"));
        assert!(!earlier_preview(&now, "/r/a:b.html"));
        assert_eq!(super::preview_file(&now), Some("/r/a:b.html"));
        assert_eq!(super::preview_file("live:2:d1:/r/a.html"), None);
    }
}

#[cfg(test)]
mod keyboard_tests {
    #[test]
    fn a_hidden_or_dropped_page_returns_native_keys_but_a_visible_page_keeps_them() {
        use threadbear_web::KeyboardHolder;
        for holder in [
            KeyboardHolder::HiddenPage,
            KeyboardHolder::Window,
            KeyboardHolder::Other,
        ] {
            assert!(super::reclaim_keyboard(holder));
        }
        for holder in [KeyboardHolder::App, KeyboardHolder::Page] {
            assert!(!super::reclaim_keyboard(holder));
        }
    }
}
