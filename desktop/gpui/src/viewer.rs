// A viewer for pictures in the transcript, the in-app replacement for Quick
// Look on Windows and Linux (and the Mac, for now): click a tile for an
// overlay with arrows through that message's pictures, Escape closes
// (docs/gpui-port/mac-only-parts.md, "Quick Look").
//
// The security rule carries over from the Swift app's `quickLooks` (Codex review,
// 7 Nov): only a real, decodable picture is ever shown, and never handed to
// its default app, so a `.command` posing as an image can't run. The image
// is decoded from the bytes here, not opened by the system.
use crate::a11y::A11yRole as _;
use crate::highlights::{icon, SidePane};
use crate::style;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::*;
use gpui_kit::*;
// Shadows gpui's px, so sizes here follow the app's zoom (style.rs).
use crate::style::px;
use serde_json::{json, Value};
use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::highlights::{looks_like_picture, runs_code};
use threadbear_core::reducer::ImageRef;
use threadbear_core::review::ZoomStep;

/// One picture of the message the viewer is on.
struct Shown {
    path: String,
    /// What draws it once it's read: its bytes, decoded within the
    /// picture budget as it's drawn (fit_picture.rs), or another Mac's from
    /// the tiles' books. Only the picture showing keeps its bytes: stepping
    /// on, or closing, lets them go.
    image: Option<ImageSource>,
    /// The file's own bytes behind `image`, for Copy image. None for another
    /// Mac's picture, asked of that Mac again when it's copied.
    file: Option<Arc<Image>>,
    size: Option<(u32, u32)>,
    /// Read and found wanting (refused, cut short, not a picture): it says
    /// "Couldn't show", not "Loading…" for ever (Codex, 18 Nov).
    failed: bool,
}

impl Shown {
    fn let_go(&mut self) {
        self.image = None;
        self.file = None;
    }
}

/// Where Copy image gets the picture on show.
#[derive(Clone)]
enum CopyFrom {
    Here(Arc<Image>),
    Runner {
        runner: String,
        path: String,
        client: Arc<threadbear_client::runner::Client>,
    },
}

/// The open picture's right-click menu. Nothing till there's a picture to copy.
fn copy_menu<T: HostsViewer>(
    host: WeakEntity<T>,
    from: Option<CopyFrom>,
) -> impl Fn(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static {
    move |menu, _, _| {
        let Some(from) = from.clone() else {
            return menu;
        };
        let host = host.clone();
        menu.item(
            PopupMenuItem::new("Copy image")
                .icon(crate::icons::symbol("photo"))
                .on_click(move |_, _, cx| {
                    host.update(cx, |host, cx| copy_picture(host, from.clone(), cx))
                        .ok();
                }),
        )
    }
}

/// Puts the picture on the clipboard as its own bytes (a PNG stays a PNG),
/// as the transcript's Copy image does. How it went is said beside the
/// picture's name, as a toast would be drawn under the viewer.
fn copy_picture<T: HostsViewer>(host: &mut T, from: CopyFrom, cx: &mut Context<T>) {
    let (runner, path, client) = match from {
        CopyFrom::Here(image) => {
            cx.write_to_clipboard(ClipboardItem::new_image(&image));
            host.viewer_state().copy_note = Some("Copied");
            cx.notify();
            return;
        }
        CopyFrom::Runner {
            runner,
            path,
            client,
        } => (runner, path, client),
    };
    let viewer = host.viewer_state();
    viewer.copy_note = Some("Copying…");
    let (opening, index) = (viewer.opening, viewer.index);
    cx.notify();
    let max = crate::remote_pictures::MAX_BYTES;
    let params = json!({ "path": path, "runnerId": runner, "maxBytes": max });
    cx.spawn(async move |this, cx| {
        let res = crate::call(client, "files.read", params).await.ok();
        let image = cx
            .background_executor()
            .spawn(async move {
                let read = threadbear_core::folders::FileRead::decode_at_most(&res?, max)?;
                if read.truncated || read.data.len() as u64 > max {
                    return None;
                }
                let format = format_of(&path, &read.data)?;
                // encoded: the file's bytes, never decoded here.
                Some(Image::from_bytes(format, read.data))
            })
            .await;
        this.update(cx, |t, cx| {
            let note = match &image {
                Some(image) => {
                    cx.write_to_clipboard(ClipboardItem::new_image(image));
                    "Copied"
                }
                None => "Couldn't copy it",
            };
            let viewer = t.viewer_state();
            // Not beside another picture's name.
            if (viewer.opening, viewer.index) == (opening, index) {
                viewer.copy_note = Some(note);
                cx.notify();
            }
        })
        .ok();
    })
    .detach();
}

/// Where a picture you can click is drawn, kept as it's laid out, so the
/// viewer can grow the picture out of it and shrink it back.
#[derive(Clone, Default)]
pub(crate) struct Place(Rc<Cell<Option<Bounds<Pixels>>>>);

impl Place {
    /// Goes in the picture's own element, and draws nothing.
    pub(crate) fn tracker(&self) -> impl IntoElement {
        let place = self.0.clone();
        canvas(move |bounds, _, _| place.set(Some(bounds)), |_, _, _, _| {})
            .absolute()
            .inset_0()
            .size_full()
    }
}

/// The places of a message's pictures, in their order.
#[derive(Clone, Default)]
pub(crate) struct Places {
    each: Vec<Place>,
    /// What's behind them, drawn over the one that's out in the viewer.
    /// None leaves it showing (a chip, which is words as well).
    behind: Option<Hsla>,
}

impl Places {
    pub(crate) fn of(each: Vec<Place>, behind: Option<Hsla>) -> Self {
        Self { each, behind }
    }

    /// Only the picture at `index` has one: a chip's.
    pub(crate) fn only(index: usize, place: Place) -> Self {
        let mut each = vec![Place::default(); index];
        each.push(place);
        Self::of(each, None)
    }
}

/// A picture on its way between its place and full size.
struct Flight {
    from: Bounds<Pixels>,
    image: ImageSource,
    /// Its last frame, and how long it had run by then. None before the first.
    clock: Cell<Option<(Instant, Duration)>>,
}

impl Flight {
    fn new(from: Bounds<Pixels>, image: ImageSource) -> Self {
        Self {
            from,
            image,
            clock: Cell::new(None),
        }
    }

    /// How long it's run as of this frame. A busy moment holds it where it is
    /// rather than eating what's left of it.
    fn tick(&self) -> Duration {
        let now = Instant::now();
        let run = self.clock.get().map_or(Duration::ZERO, |(last, run)| {
            threadbear_core::juice::picture_tick(run, now - last)
        });
        self.clock.set(Some((now, run)));
        run
    }
}

/// Closed → Opening → Open → Closing → Closed. With no place to grow from (or
/// under Reduce Motion) it skips the two in between, and either flight can be
/// cut short by the other.
enum Phase {
    Closed,
    Opening(Flight),
    Open,
    /// The keys and clicks are already the window's again.
    Closing {
        flight: Flight,
        to: Bounds<Pixels>,
        /// How dark the backdrop was when it set off, times its full dark.
        dark: f32,
    },
}

/// The picture itself, if it can be drawn this moment.
fn drawable(source: &ImageSource, window: &mut Window, cx: &mut App) -> Option<Arc<RenderImage>> {
    match source {
        ImageSource::Render(image) => Some(image.clone()),
        ImageSource::Custom(load) => load(window, cx)?.ok(),
        _ => None,
    }
}

fn between(from: Bounds<Pixels>, to: Bounds<Pixels>, t: f32) -> Bounds<Pixels> {
    let sides =
        |b: Bounds<Pixels>| [b.origin.x, b.origin.y, b.size.width, b.size.height].map(f32::from);
    let [x, y, w, h] =
        threadbear_core::juice::rect_between(sides(from), sides(to), t).map(gpui_kit::px);
    Bounds::new(point(x, y), size(w, h))
}

/// The picture in flight. Covering its box, it starts as its tile crops it
/// and ends whole, as the box ends at the picture's own shape.
fn flying(image: Arc<RenderImage>, at: Bounds<Pixels>, corner: f32) -> Div {
    div()
        .absolute()
        .left(at.origin.x)
        .top(at.origin.y)
        .w(at.size.width)
        .h(at.size.height)
        .rounded(px(corner))
        .overflow_hidden()
        .child(
            img(ImageSource::Render(image))
                .size_full()
                .rounded(px(corner))
                .object_fit(ObjectFit::Cover),
        )
}

/// A tile's corners, which open out square at full size.
const TILE_CORNER: f32 = 8.;
const BACKDROP: f32 = 0.82;

/// The viewer's own controls' tooltips.
const OWN_TIPS: [&str; 3] = [PREVIOUS_TIP, NEXT_TIP, CLOSE_TIP];
const PREVIOUS_TIP: &str = "Previous picture";
const NEXT_TIP: &str = "Next picture";
const CLOSE_TIP: &str = "Close";

/// What's open in the viewer.
pub(crate) struct ViewerState {
    pictures: Vec<Shown>,
    index: usize,
    phase: Phase,
    /// Where each of `pictures` is in the window under it, and the window's
    /// size then: resized, they've all moved.
    places: Places,
    laid_out: Size<Pixels>,
    /// The picture's box and the backdrop's dark as last drawn on the way up,
    /// for closing it part way.
    risen: Option<(Bounds<Pixels>, f32)>,
    /// For scripts: where the last picture grew from and shrank back to.
    #[cfg(feature = "automation")]
    flew: (Option<Point<Pixels>>, Option<Point<Pixels>>),
    /// Counts the openings, so a read that lands after the viewer has moved
    /// on (closed, opened on another message or another Mac's same path)
    /// is dropped, not put in the wrong picture's place (Codex, 18 Nov).
    opening: u64,
    /// Another Mac's thread: its pictures are that Mac's, asked of it through
    /// this runner (`files.read` with its `runnerId`), never read here.
    runner: Option<String>,
    /// Holds the keys while it's up: Escape and the arrows.
    focus: FocusHandle,
    /// What had the keys before it opened (the message box), given them
    /// back when it closes: typing and Voice Type's ⌘V went nowhere after
    /// Esc until the box was clicked.
    before: Option<FocusHandle>,
    /// The picture on show, which zooms and pans (zoom_picture.rs).
    picture: Entity<crate::zoom_picture::ZoomPicture>,
    /// How copying the picture on show went, beside its name.
    copy_note: Option<&'static str>,
}

impl ViewerState {
    pub(crate) fn new(cx: &mut App) -> Self {
        Self {
            pictures: vec![],
            index: 0,
            phase: Phase::Closed,
            places: Places::default(),
            laid_out: Size::default(),
            risen: None,
            #[cfg(feature = "automation")]
            flew: (None, None),
            opening: 0,
            runner: None,
            focus: cx.focus_handle(),
            before: None,
            picture: cx.new(|cx| crate::zoom_picture::ZoomPicture::new(false, false, cx)),
            copy_note: None,
        }
    }
}

impl ViewerState {
    /// Up over the window: a video or PDF view in the pane hides under it
    /// (media_view.rs), as it would be drawn over it. Still so on its way out.
    pub(crate) fn is_open(&self) -> bool {
        !matches!(self.phase, Phase::Closed)
    }

    /// Up, or on its way up: it has the keys and the clicks.
    fn is_up(&self) -> bool {
        matches!(self.phase, Phase::Opening(_) | Phase::Open)
    }

    fn place(&self) -> Option<Bounds<Pixels>> {
        self.places.each.get(self.index)?.0.get()
    }

    /// The way back into its place, for the picture as it's drawn now.
    fn way_back(&self, cx: &App) -> Option<Phase> {
        let to = self.place().filter(|_| !cx.reduce_motion())?;
        let (from, dark, image) = match &self.phase {
            Phase::Opening(flight) => {
                let (from, dark) = self.risen?;
                (from, dark, flight.image.clone())
            }
            Phase::Open => (
                self.picture.read(cx).drawn_at()?,
                1.,
                self.pictures.get(self.index)?.image.clone()?,
            ),
            Phase::Closed | Phase::Closing { .. } => return None,
        };
        Some(Phase::Closing {
            flight: Flight::new(from, image),
            to,
            dark,
        })
    }

    fn current_path(&self) -> Option<&str> {
        self.pictures.get(self.index).map(|p| p.path.as_str())
    }

    /// For scripts: "" while it's closed, else "<n> of <total> <path>", with
    /// " (loading)" until the picture's drawn, " (couldn't show)" if it won't be.
    #[cfg(feature = "automation")]
    pub(crate) fn describe(&self, cx: &App) -> String {
        if !self.is_up() {
            return String::new();
        }
        format!(
            "{} of {} {}{}",
            self.index + 1,
            self.pictures.len(),
            self.current_path().unwrap_or(""),
            self.state_words(cx)
        )
    }

    #[cfg(feature = "automation")]
    fn state_words(&self, cx: &App) -> &'static str {
        if matches!(self.phase, Phase::Opening(_)) {
            return " (loading)";
        }
        match self.pictures.get(self.index) {
            // Another Mac's is drawn from the tiles' books, so it's as far
            // as they've got: one that Mac never sent couldn't be shown.
            Some(p) if p.image.is_some() && self.runner.is_some() => {
                let runner = self.runner.as_deref().unwrap_or_default();
                match crate::remote_pictures::peek(runner, &p.path, cx) {
                    Some(crate::remote_pictures::Picture::Ready(_)) => "",
                    Some(
                        crate::remote_pictures::Picture::Failed(_)
                        | crate::remote_pictures::Picture::Truncated,
                    ) => " (couldn't show)",
                    _ => " (loading)",
                }
            }
            Some(p) if p.image.is_some() => "",
            Some(p) if p.failed => " (couldn't show)",
            _ => " (loading)",
        }
    }
}

/// A handle the transcript's rows use to open the viewer. One per window:
/// the tiles are drawn by the thread pane, the viewer by the side pane.
#[derive(Clone)]
pub(crate) struct ViewerHandle(pub WeakEntity<SidePane>);
impl Global for ViewerHandle {}

/// Whether a tile can open in the viewer at all (`quickLooks`): named like a
/// picture, and not something whose default app runs code.
fn opens_here(path: &str) -> bool {
    looks_like_picture(path) && !runs_code(path)
}

/// The same for another Mac's picture, which also may be one that Mac hasn't
/// put up yet (a `threadbear-relay:` place, remote_pictures.rs): the viewer
/// asks for it and says if it couldn't be got. Its bytes are decoded here,
/// never handed to an app, as this Mac's are.
fn opens_from(path: &str, remote: bool) -> bool {
    opens_here(path) || (remote && crate::remote_pictures::not_up_yet(path))
}

/// A click on a tile or a picture's chip in a message: the viewer on that
/// picture, stepping through the message's other real pictures. `runner`
/// is the thread's when it's another Mac's (Mike, 18 Nov: its pictures
/// showed, but a click on one opened nothing). It grows out of its place in
/// `places`, and goes back to the place of the one showing when it closes.
pub(crate) fn open_from_tile(
    images: &[ImageRef],
    index: usize,
    places: &Places,
    runner: Option<&str>,
    window: &mut Window,
    cx: &mut App,
) {
    let Some(handle) = cx.try_global::<ViewerHandle>().cloned() else {
        return;
    };
    let (paths, each): (Vec<String>, Vec<Place>) = images
        .iter()
        .enumerate()
        .filter(|(_, i)| opens_from(&i.path, runner.is_some()))
        .map(|(at, i)| {
            let place = places.each.get(at).cloned().unwrap_or_default();
            (i.path.clone(), place)
        })
        .unzip();
    let Some(chosen) = images
        .get(index)
        .map(|i| i.path.clone())
        .filter(|p| paths.contains(p))
    else {
        return;
    };
    let places = Places::of(each, places.behind);
    let runner = runner.map(str::to_owned);
    handle
        .0
        .update(cx, |pane, cx| {
            open_on(pane, paths, &chosen, places, runner, window, cx)
        })
        .ok();
}

/// A click on a picture in the message box (its chip among the words or its
/// thumbnail over them): the viewer on `chosen`, stepping through the box's
/// other real pictures, as a transcript tile's does. Says what it shows (the
/// paths and the place of `chosen` among them), or None when `chosen` isn't
/// one that opens here.
///
/// The opening waits for the click's turn to end: the click comes from inside
/// the composer's update, and the side pane can read the composer and the app
/// back while it opens, which would be a double lease.
pub(crate) fn open_from_composer(
    pictures: Vec<(String, Place)>,
    chosen: &str,
    window: &mut Window,
    cx: &mut App,
) -> Option<(Vec<String>, usize)> {
    cx.try_global::<ViewerHandle>()?;
    let (shown, each): (Vec<String>, Vec<Place>) =
        pictures.into_iter().filter(|(p, _)| opens_here(p)).unzip();
    let places = Places::of(
        each,
        Some(style::over_background(style::composer_fill(cx), cx)),
    );
    let index = shown.iter().position(|p| p == chosen)?;
    let (paths, chosen) = (shown.clone(), chosen.to_owned());
    window.defer(cx, move |window, cx| {
        let Some(handle) = cx.try_global::<ViewerHandle>().cloned() else {
            return;
        };
        handle
            .0
            .update(cx, |pane, cx| {
                open_on(pane, paths, &chosen, places, None, window, cx)
            })
            .ok();
    });
    Some((shown, index))
}

/// A window that shows the viewer over itself: the main window's side pane,
/// and the design review window, whose reply's picture chips open it (Mike,
/// 17 Nov). Its state, and the runner to read pictures through.
pub(crate) trait HostsViewer: Sized + 'static {
    fn viewer_state(&mut self) -> &mut ViewerState;
    fn viewer_client(&self) -> Arc<threadbear_client::runner::Client>;
}

impl HostsViewer for SidePane {
    fn viewer_state(&mut self) -> &mut ViewerState {
        &mut self.viewer
    }
    fn viewer_client(&self) -> Arc<threadbear_client::runner::Client> {
        self.client.clone()
    }
}

impl SidePane {
    pub(crate) fn close_viewer(&mut self, cx: &mut Context<Self>) {
        close(self, cx);
    }

    pub(crate) fn viewer_step(&mut self, delta: i64, cx: &mut Context<Self>) {
        step(self, delta, cx);
    }

    /// The overlay, drawn over the whole window while it's open.
    pub(crate) fn viewer_overlay(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        overlay(self, window, cx)
    }
}

/// The viewer on `chosen`, stepping through `paths`, in `host`'s window.
/// Only paths named like pictures that don't run code (`opens_here`), or on
/// `runner` when it's another Mac.
fn open_on<T: HostsViewer>(
    host: &mut T,
    paths: Vec<String>,
    chosen: &str,
    places: Places,
    runner: Option<String>,
    window: &mut Window,
    cx: &mut Context<T>,
) {
    // The callers have left out what doesn't open here, places and all.
    if !paths.iter().all(|p| opens_from(p, runner.is_some())) {
        return;
    }
    let Some(index) = paths.iter().position(|p| p == chosen) else {
        return;
    };
    let client = host.viewer_client();
    let viewer = host.viewer_state();
    if !viewer.is_up() {
        viewer.before = window.focused(cx).filter(|f| *f != viewer.focus);
    }
    viewer.pictures = paths
        .into_iter()
        .map(|path| Shown {
            path,
            image: None,
            file: None,
            size: None,
            failed: false,
        })
        .collect();
    viewer.index = index;
    viewer.copy_note = None;
    viewer.places = places;
    viewer.laid_out = window.viewport_size();
    crate::tips::cover(Some(OWN_TIPS.map(SharedString::from).to_vec()));
    viewer.risen = None;
    viewer.phase = match viewer.place().filter(|_| !cx.reduce_motion()) {
        // What its tile draws, so there's something to grow straight away.
        Some(from) => Phase::Opening(Flight::new(
            from,
            match &runner {
                Some(runner) => {
                    crate::remote_pictures::source(runner.clone(), chosen.to_owned(), client)
                }
                None => crate::rows::markdown::file_picture(chosen),
            },
        )),
        None => Phase::Open,
    };
    #[cfg(feature = "automation")]
    {
        viewer.flew = (None, None);
    }
    // It draws nothing of its own till the picture has arrived.
    let picture = viewer.picture.clone();
    picture.update(cx, |p, _| p.clear());
    viewer.opening += 1;
    viewer.runner = runner;
    // The overlay holds the keys: Escape closes, the arrows step.
    let focus = viewer.focus.clone();
    window.focus(&focus, cx);
    crate::web_panels::keyboard_to_app(window);
    read_picture(host, index, cx);
    cx.notify();
}

/// `close`, from a key or a click in the window: the keyboard goes back to
/// what had it before the viewer opened.
fn close_in<T: HostsViewer>(host: &mut T, window: &mut Window, cx: &mut Context<T>) {
    let viewer = host.viewer_state();
    let (focus, before) = (viewer.focus.clone(), viewer.before.take());
    close(host, cx);
    crate::sidebar::give_back_focus(&focus, before.as_ref(), window, cx);
}

pub(crate) fn close<T: HostsViewer>(host: &mut T, cx: &mut Context<T>) {
    let viewer = host.viewer_state();
    if !viewer.is_up() {
        return;
    }
    viewer.phase = viewer.way_back(cx).unwrap_or(Phase::Closed);
    crate::tips::cover(None);
    for shown in &mut viewer.pictures {
        shown.let_go();
    }
    let picture = viewer.picture.clone();
    picture.update(cx, |p, _| p.clear());
    cx.notify();
}

pub(crate) fn step<T: HostsViewer>(host: &mut T, delta: i64, cx: &mut Context<T>) {
    let viewer = host.viewer_state();
    let count = viewer.pictures.len() as i64;
    if !viewer.is_up() || count == 0 {
        return;
    }
    // The next one comes up at full size: the flight was the last one's.
    viewer.phase = Phase::Open;
    let next = (viewer.index as i64 + delta).rem_euclid(count) as usize;
    // The one left behind lets its pixels go: a row of big pictures
    // stepped through holds one at a time, and it's read again on the way back.
    if let Some(left) = viewer
        .pictures
        .get_mut(viewer.index)
        .filter(|_| next != viewer.index)
    {
        left.let_go();
        viewer.picture.update(cx, |p, _| p.clear());
    }
    viewer.index = next;
    viewer.copy_note = None;
    read_picture(host, next, cx);
    cx.notify();
}

/// Reads the picture through the runner, and another Mac's through it from
/// that Mac. Anything that doesn't decode just shows "Couldn't show this
/// picture": the bytes are never handed to another app.
fn read_picture<T: HostsViewer>(host: &mut T, index: usize, cx: &mut Context<T>) {
    let client = host.viewer_client();
    let viewer = host.viewer_state();
    let (runner, opening) = (viewer.runner.clone(), viewer.opening);
    let Some(shown) = viewer.pictures.get_mut(index) else {
        return;
    };
    if shown.image.is_some() || shown.failed {
        return;
    }
    // Another Mac's picture: from the tiles' books, as its tile draws it,
    // not asked again while they have it.
    if let Some(runner) = runner {
        shown.size = crate::remote_pictures::ready_size(&runner, &shown.path, cx);
        shown.image = Some(crate::remote_pictures::source(
            runner,
            shown.path.clone(),
            client,
        ));
        return;
    }
    let path = shown.path.clone();
    let params = json!({ "path": path, "maxBytes": crate::fit_picture::FILE_MAX_BYTES });
    cx.spawn(async move |this, cx| {
        let res = crate::call(client, "files.read", params).await.ok();
        // Off this thread, and not past what was asked for.
        let read = cx
            .background_executor()
            .spawn(async move {
                res.and_then(|value| {
                    threadbear_core::folders::FileRead::decode_at_most(
                        &value,
                        crate::fit_picture::FILE_MAX_BYTES,
                    )
                })
            })
            .await;
        // Its bytes, drawn through the picture budget (fit_picture.rs).
        let picture = read
            // Only its start won't draw, nor more than was asked for.
            .filter(|read| {
                !read.truncated && read.data.len() as u64 <= crate::fit_picture::FILE_MAX_BYTES
            })
            .and_then(|read| {
                let format = format_of(&path, &read.data)?;
                let size = crate::fit_picture::size_of(&read.data);
                // encoded: the file's bytes, never decoded here.
                let image = Arc::new(Image::from_bytes(format, read.data));
                Some((image, size))
            });
        this.update(cx, |t, cx| {
            let viewer = t.viewer_state();
            // Only into the opening that asked for it, while it's open and
            // on this picture: one stepped past keeps nothing.
            let current = viewer.pictures.get(viewer.index).map(|p| p.path.as_str());
            if viewer.opening != opening || !viewer.is_up() || current != Some(path.as_str()) {
                return;
            }
            let Some(slot) = viewer.pictures.get_mut(viewer.index) else {
                return;
            };
            match picture {
                Some((image, size)) => {
                    slot.size = size;
                    slot.image = Some(crate::fit_picture::file_bytes_source(image.clone()));
                    slot.file = Some(image);
                }
                None => slot.failed = true,
            }
            cx.notify();
        })
        .ok();
    })
    .detach();
}

/// The overlay, drawn over the whole of `host`'s window while it's open.
pub(crate) fn overlay<T: HostsViewer>(
    host: &mut T,
    window: &mut Window,
    cx: &mut Context<T>,
) -> Option<AnyElement> {
    let client = host.viewer_client();
    let viewer = host.viewer_state();
    let bounds = window.viewport_size();
    if viewer.laid_out != bounds {
        viewer.places = Places::default();
    }
    if !viewer.is_up() {
        return on_its_way_back(viewer, bounds, window, cx);
    }
    let rising = rise(viewer, window, cx);
    let dark = rising.as_ref().map_or(1., |r| r.dark);
    let gap = gap(viewer);
    let (index, total) = (viewer.index, viewer.pictures.len());
    let current = viewer.pictures.get(index)?;
    let (path, image, size) = (current.path.clone(), current.image.clone(), current.size);
    let copy_from = match &viewer.runner {
        Some(runner) => Some(CopyFrom::Runner {
            runner: runner.clone(),
            path: path.clone(),
            client,
        }),
        None => current.file.clone().map(CopyFrom::Here),
    };
    let (picture, opening) = (viewer.picture.clone(), viewer.opening);
    let copy_note = viewer.copy_note;
    let host = cx.weak_entity();
    // A picture only reads once; "Couldn't" after that means it failed.
    let loading = !current.failed;
    let focus = viewer.focus.clone();
    let name = threadbear_core::highlights::last_component(&path).to_owned();
    let backdrop = gpui_kit::hsla(0., 0., 0., BACKDROP * dark);
    let fg = gpui_kit::hsla(0., 0., 1., 0.92);
    let dim = gpui_kit::hsla(0., 0., 1., 0.55);
    let has_picture = image.is_some() || rising.is_some();
    let body: AnyElement = match image {
        // It zooms and pans in the space between the arrows, and a new
        // picture (or a new opening) starts fitted.
        _ if has_picture => {
            // Until it's there the one on its way is drawn over an empty space.
            if let Some(image) = image.filter(|_| rising.is_none()) {
                let key = format!("{opening}:{index}:{path}");
                let words = format!("Couldn't show {name}");
                picture.update(cx, |p, _| p.show(&key, image, size, words));
            }
            div()
                .id("viewer-picture")
                .w(bounds.width - px(152.))
                .h(bounds.height - px(120.))
                .child(picture.clone())
                .context_menu(copy_menu(host, copy_from))
                .into_any_element()
        }
        _ => div()
            .text_size(px(style::size::LABEL))
            .text_color(dim)
            .child(if loading {
                "Loading…".to_owned()
            } else {
                format!("Couldn't show {name}")
            })
            .into_any_element(),
    };
    let arrow = |id: &'static str,
                 symbol: &'static str,
                 delta: i64,
                 tip: &'static str,
                 cx: &mut Context<T>| {
        crate::highlights::tipped(
            div()
                .id(id)
                .size(px(44.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .bg(gpui_kit::hsla(0., 0., 1., 0.1))
                .hover(|s| s.bg(gpui_kit::hsla(0., 0., 1., 0.2)))
                .cursor_pointer()
                .child(icon(symbol, 18., fg)),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            // Not the backdrop's click, which closes it.
            cx.stop_propagation();
            step(this, delta, cx);
        }))
        .into_any_element()
    };
    let many = total > 1;
    let prev = many.then(|| arrow("viewer-prev", "chevron.left", -1, PREVIOUS_TIP, cx));
    let next = many.then(|| arrow("viewer-next", "chevron.right", 1, NEXT_TIP, cx));
    let close_button = crate::highlights::tipped(
        div()
            .id("viewer-close")
            .size(px(32.))
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .bg(gpui_kit::hsla(0., 0., 1., 0.12))
            .hover(|s| s.bg(gpui_kit::hsla(0., 0., 1., 0.24)))
            .cursor_pointer()
            .child(icon("xmark", 14., fg)),
        CLOSE_TIP,
    )
    .on_click(cx.listener(|this, _: &ClickEvent, window, cx| close_in(this, window, cx)));
    let caption = if total > 1 {
        format!("{name}  ·  {} of {total}", index + 1)
    } else {
        name
    };
    let caption = match copy_note {
        Some(note) => format!("{caption}  ·  {note}"),
        None => caption,
    };
    let overlay = div()
        .id("picture-viewer")
        .test_support()
        .a11y_role(Role::GenericContainer)
        .aria_label("Picture viewer")
        .track_focus(&focus)
        .w(bounds.width)
        .h(bounds.height)
        .bg(backdrop)
        .flex()
        .items_center()
        .justify_center()
        .occlude()
        // ⌘=, ⌘- and ⌘0 zoom the picture while the viewer's up, not the
        // window's text (zoom_picture.rs, when the picture has the keys).
        .on_action({
            let picture = picture.clone();
            move |_: &crate::shell::ZoomIn, _, cx| {
                picture.update(cx, |p, cx| p.step(ZoomStep::Closer, cx))
            }
        })
        .on_action({
            let picture = picture.clone();
            move |_: &crate::shell::ZoomOut, _, cx| {
                picture.update(cx, |p, cx| p.step(ZoomStep::Further, cx))
            }
        })
        .on_action({
            let picture = picture.clone();
            move |_: &crate::shell::ActualSize, _, cx| {
                picture.update(cx, |p, cx| p.step(ZoomStep::Fit, cx))
            }
        })
        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
            match ev.keystroke.key.as_str() {
                "escape" => close_in(this, window, cx),
                "left" => step(this, -1, cx),
                "right" => step(this, 1, cx),
                _ => return,
            }
            // Not the window's own keys under it (the review window steps
            // its stage with the arrows).
            cx.stop_propagation();
        }))
        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| close_in(this, window, cx)))
        .child(
            h_flex()
                .size_full()
                .opacity(dark)
                .items_center()
                .justify_between()
                .px(px(16.))
                .child(div().w(px(44.)).when_some(prev, |s, b| s.child(b)))
                // Clicks on the picture itself don't close it.
                .child(
                    v_flex()
                        .flex_1()
                        .min_w_0()
                        .items_center()
                        .gap(px(10.))
                        .child(
                            div()
                                .id("viewer-body")
                                .a11y_role(Role::GenericContainer)
                                // The picture handles its own clicks, leaving
                                // the empty margins to the backdrop.
                                .when(!has_picture, |s| {
                                    s.on_click(|_, _, cx| cx.stop_propagation())
                                })
                                .child(body),
                        )
                        .child(
                            div()
                                .text_size(px(style::size::DETAIL))
                                .text_color(dim)
                                .child(caption),
                        ),
                )
                .child(div().w(px(44.)).when_some(next, |s, b| s.child(b))),
        )
        .child(
            div()
                .absolute()
                .top(px(16.))
                .right(px(16.))
                .opacity(dark)
                .child(close_button),
        )
        .children(rising.map(|r| flying(r.image, r.at, r.corner)));
    Some(over_window(bounds, gap, overlay))
}

/// `layer` over the whole window, with the gap the picture left under it.
fn over_window(window: Size<Pixels>, gap: Option<Div>, layer: impl IntoElement) -> AnyElement {
    let all = div()
        .relative()
        .w(window.width)
        .h(window.height)
        .children(gap)
        .child(div().absolute().inset_0().child(layer));
    deferred(anchored().position(point(px(0.), px(0.))).child(all))
        .with_priority(2)
        .into_any_element()
}

/// Its place in the message while it's out in the viewer: just what's behind.
fn gap(viewer: &ViewerState) -> Option<Div> {
    let (at, fill) = (viewer.place()?, viewer.places.behind?);
    Some(
        div()
            .absolute()
            .left(at.origin.x)
            .top(at.origin.y)
            .w(at.size.width)
            .h(at.size.height)
            .bg(fill),
    )
}

/// This frame of a picture on its way up.
struct Rising {
    image: Arc<RenderImage>,
    at: Bounds<Pixels>,
    dark: f32,
    corner: f32,
}

/// Moves an opening on by a frame. None once the picture's own place at full
/// size draws it, or when there's nothing to grow.
fn rise(viewer: &mut ViewerState, window: &mut Window, cx: &mut App) -> Option<Rising> {
    let Phase::Opening(flight) = &viewer.phase else {
        return None;
    };
    let Some(image) = drawable(&flight.image, window, cx) else {
        viewer.phase = Phase::Open;
        return None;
    };
    let natural = image.size(0);
    let natural = (natural.width.0 as f32, natural.height.0 as f32);
    // Laid out in this first frame, so there's somewhere to go from the next.
    let Some(to) = viewer.picture.read(cx).resting_place(natural) else {
        window.request_animation_frame();
        viewer.risen = Some((flight.from, 0.));
        return Some(Rising {
            image,
            at: flight.from,
            dark: 0.,
            corner: TILE_CORNER,
        });
    };
    let elapsed = flight.tick();
    let landed = elapsed >= threadbear_core::juice::PICTURE_OPEN;
    // The whole file is read and decoded meanwhile. Not there yet, what the
    // tile drew stays up rather than blinking out.
    let shown = viewer.pictures.get(viewer.index);
    let whole = shown.is_some_and(|s| {
        s.failed
            || s.image.as_ref().is_some_and(|source| match source {
                ImageSource::Custom(load) => load(window, cx).is_some(),
                _ => true,
            })
    });
    if landed && whole {
        #[cfg(feature = "automation")]
        {
            viewer.flew.0 = Some(flight.from.center());
        }
        viewer.phase = Phase::Open;
        return None;
    }
    if !landed {
        window.request_animation_frame();
    }
    let t = threadbear_core::juice::picture_open(elapsed);
    let at = between(flight.from, to, t);
    viewer.risen = Some((at, t));
    Some(Rising {
        image,
        at,
        dark: t,
        corner: TILE_CORNER * (1. - t),
    })
}

/// A closing's frame: the picture on its way into its place, over a window
/// that already has its keys and clicks back.
fn on_its_way_back(
    viewer: &mut ViewerState,
    bounds: Size<Pixels>,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    let Phase::Closing { flight, to, dark } = &viewer.phase else {
        return None;
    };
    // One more frame either way: the last one brings back what hides under it.
    window.request_animation_frame();
    let elapsed = flight.tick();
    let image = drawable(&flight.image, window, cx)
        .filter(|_| elapsed < threadbear_core::juice::PICTURE_CLOSE && viewer.laid_out == bounds);
    let Some(image) = image else {
        #[cfg(feature = "automation")]
        {
            viewer.flew.1 = Some(to.center());
        }
        viewer.phase = Phase::Closed;
        return None;
    };
    let t = threadbear_core::juice::picture_close(elapsed);
    let layer = div()
        .size_full()
        .bg(gpui_kit::hsla(0., 0., 0., BACKDROP * dark * (1. - t)))
        .child(flying(image, between(flight.from, *to, t), TILE_CORNER * t));
    Some(over_window(bounds, gap(viewer), layer))
}

/// The image format from its bytes, so a mislabelled file still decodes as
/// what it really is, and a non-picture is refused.
pub(crate) fn format_of(path: &str, bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.starts_with(b"\x89PNG") {
        return Some(ImageFormat::Png);
    }
    if bytes.starts_with(&[0xff, 0xd8]) {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.starts_with(b"GIF8") {
        return Some(ImageFormat::Gif);
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    if bytes.starts_with(b"BM") {
        return Some(ImageFormat::Bmp);
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        return Some(ImageFormat::Tiff);
    }
    // An SVG is text, and only ever drawn, never run.
    (path.to_lowercase().ends_with(".svg")
        && String::from_utf8_lossy(&bytes[..bytes.len().min(200)]).contains("<svg"))
    .then_some(ImageFormat::Svg)
}

/// `viewer` for scripts: says what's open, and `step`, `close`, `open` act.
#[cfg(feature = "automation")]
pub(crate) fn viewer_command(
    side: &Entity<SidePane>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Value, String> {
    if let Some(delta) = cmd["step"].as_i64() {
        side.update(cx, |pane, cx| pane.viewer_step(delta, cx));
    }
    if cmd["close"].as_bool() == Some(true) {
        side.update(cx, |pane, cx| pane.close_viewer(cx));
    }
    let pane = side.read(cx);
    let viewer = &pane.viewer;
    // Where it grew from and shrank to, once each has finished.
    if cmd["flew"].as_bool() == Some(true) {
        let words = |at: Option<Point<Pixels>>| {
            at.map_or_else(
                || "nowhere".to_owned(),
                |p| format!("{} {}", f32::from(p.x).round(), f32::from(p.y).round()),
            )
        };
        return Ok(json!(format!(
            "ok grew from {}, shrank to {}",
            words(viewer.flew.0),
            words(viewer.flew.1)
        )));
    }
    if !viewer.is_up() {
        return Ok(json!("ok closed"));
    }
    // How far it's zoomed, and where its middle is for a pinch or a click.
    if cmd["zoom"].as_bool() == Some(true) {
        return Ok(json!(format!("ok {}", viewer.picture.read(cx).describe())));
    }
    Ok(json!(format!(
        "ok showing {} of {} {}{}",
        viewer.index + 1,
        viewer.pictures.len(),
        viewer.current_path().unwrap_or(""),
        viewer.state_words(cx)
    )))
}

/// The thread's action chips, for the thread pane to draw over the composer
/// (the chips live with the patches, patches.rs).
pub(crate) fn action_chips(
    thread: &threadbear_core::inbox::ThreadSummary,
    room: f32,
    project_icons: &std::collections::HashMap<String, crate::sidebar::ProjectIcon>,
    window: &mut Window,
    cx: &mut App,
) -> Option<AnyElement> {
    if !SidePane::has_action_chips(thread) {
        return None;
    }
    let handle = cx.try_global::<ViewerHandle>()?.clone();
    let entity = handle.0.upgrade()?;
    entity.update(cx, |pane, cx| {
        pane.render_action_chips(thread, room, project_icons, window, cx)
    })
}

/// The tile's tooltip words on a transcript row (`transcript.images`), and on
/// the message box's thumbnails.
pub(crate) const TILE_TIP: &str = "Open the picture";

pub(crate) fn viewer_handle_global(entity: WeakEntity<SidePane>, cx: &mut App) {
    cx.set_global(ViewerHandle(entity));
}

/// Value only used by the automation build.
#[cfg(not(feature = "automation"))]
#[allow(
    dead_code,
    reason = "keeps `Value` used in builds without the automation"
)]
fn _unused(_: &Value) {}
