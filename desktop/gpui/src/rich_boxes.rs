// ```mermaid and ```html blocks in a reply (rich.mermaid, rich.html,
// rich.chrome, rich.fullsize): drawn as what they show, in a box with the
// block's language, a Diagram / Source switch, Copy and full size, as the
// Swift app's RichBlockCell (RichBlocks.swift). The web runtime draws them
// (threadbear_web's rich.rs, sealed as the Swift app's are) one at a time,
// and the pictures are kept on disk in the folder the Swift app keeps its own
// in, under the same names, so a block either app drew shows at once.
//
// Until the runtime's installed a block shows its source with the question
// above it (web_runtime::prompt), and after Not now just its source. A block
// still streaming in stays the kit's code. The pure parts (which fences
// count, the ids, the pages) are threadbear_core::rich_block.
//
// A block plugin of the kit's, as the drafts are: draft_boxes.rs says why
// that, rather than the reply split around the box.
use crate::style::{self, px, size};
use crate::web_runtime::{self, Engine};
use futures::future::{select, Either};
use gpui_kit::base::text::{MarkdownNode, MarkdownParseContext, MarkdownPlugin};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_core::rich_block::{
    self as rich, png_cost, FrameBudget, PictureBudget, RichBlock, RichKind, RichViewState,
    INLINE_PAD,
};
use threadbear_core::web_runtime::State;

/// What the kit calls the box's nodes.
const NODE: &str = "rich-box";

/// The box's measures, in points at 100% (RichBlockCell's).
const TOOLBAR: f32 = 30.;
const PAD: f32 = INLINE_PAD;
const RADIUS: f32 = 8.;
/// Height of the bottom drag-to-resize handle.
const RESIZE_BAR: f32 = 14.;
/// Wheel lines converted to points when panning with a notched scroll wheel.
const WHEEL_LINE: f32 = 16.;

/// A drawing given up on after this, its pages dropped (RichRenderer.timeout).
const TIMEOUT: Duration = Duration::from_secs(15);
/// How long Copy shows its tick.
const COPIED_FOR: Duration = Duration::from_millis(1500);
/// Blocks' states kept in memory (sizes only). Their pictures are kept by
/// what they take up (`PictureBudget`).
const STATES_KEPT: usize = 2000;
/// The biggest picture file read back from the disk cache: a page's look is
/// at most ~4.6 million pixels, under 20 MB even as noise.
const PICTURE_FILE_MAX: u64 = 40 * 1024 * 1024;

/// The buttons' tips (RichBlockCell.Action.tip), which scripts find them by.
pub(crate) fn drawn_tip(block: &RichBlock) -> &'static str {
    match block.kind {
        RichKind::Mermaid => "Show the diagram",
        RichKind::Html => "Show the page",
    }
}
pub(crate) const SOURCE_TIP: &str = "Show the source";
pub(crate) const COPY_TIP: &str = "Copy the source";
pub(crate) const OPEN_TIP: &str = "Open it full size in its own window";
pub(crate) const WIDEN_TIP: &str = "Make wider than the reading column";
pub(crate) const NARROW_TIP: &str = "Fit to the reading column";
pub(crate) const ZOOM_OUT_TIP: &str = "Zoom out";
pub(crate) const ZOOM_IN_TIP: &str = "Zoom in";
pub(crate) const FIT_TIP: &str = "Reset zoom and position";
pub(crate) const FIT_ALL_TIP: &str = "Fit entire page in view";
pub(crate) const RESIZE_TIP: &str = "Drag to resize height, double-click to reset";

// ---------------------------------------------------------------- the plugin

/// The kit's block plugin: a closed ```mermaid or ```html fence is drawn as
/// its box; anything else, or one still streaming in, stays the kit's own.
#[derive(Default)]
pub(crate) struct RichBoxes(std::sync::Mutex<HashSet<usize>>);

#[derive(Clone)]
struct RichRef(RichBlock);

impl MarkdownPlugin for RichBoxes {
    fn is_block(&self) -> bool {
        true
    }

    fn name(&self) -> &str {
        NODE
    }

    fn parse(
        &self,
        node: &markdown::mdast::Node,
        cx: &MarkdownParseContext<'_>,
    ) -> Option<MarkdownNode> {
        let block = closed_rich(node, cx.source())?;
        let at = node.position()?.start.offset + cx.offset();
        let mut accepted = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !accepted.contains(&at) && accepted.len() >= 4 {
            return None;
        }
        accepted.insert(at);
        drop(accepted);
        let source = cx.node_source(node).unwrap_or_default().to_owned();
        // A selection across the reply copies the block as its fenced source,
        // as the Swift box's copy text is.
        let fence = if block.source.contains("```") {
            "~~~~"
        } else {
            "```"
        };
        let fenced = format!("{fence}{}\n{}\n{fence}", block.label(), block.source);
        Some(
            MarkdownNode::new(NODE, RichRef(block.clone()))
                .text(fenced)
                .markdown(source)
                .wide(true)
                .accessibility_label(format!("{} block", block.label())),
        )
    }

    fn render(&self, node: &MarkdownNode, window: &mut Window, cx: &mut App) -> impl IntoElement {
        match node.data::<RichRef>() {
            Some(RichRef(block)) => rich_box(block, window, cx),
            None => div().child(node.as_text().to_owned()).into_any_element(),
        }
    }
}

/// The block a code node is, once its closing fence has come: half a page
/// or diagram stays code until then (MarkdownRenderer.richBlock).
pub(crate) fn closed_rich(node: &markdown::mdast::Node, source: &str) -> Option<RichBlock> {
    let markdown::mdast::Node::Code(code) = node else {
        return None;
    };
    let block = RichBlock::from(code.lang.as_deref(), &code.value)?;
    let at = code.position.as_ref()?;
    threadbear_core::draft_block::fence_closed(source, at.start.offset, at.end.offset)
        .then_some(block)
}

/// The closed rich blocks a reply holds, in order, wherever they are in it.
pub(crate) fn blocks_in(text: &str) -> Vec<RichBlock> {
    if !rich::may_hold_rich(text) {
        return Vec::new();
    }
    let Ok(tree) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    collect(&tree, text, &mut found);
    found
}

fn collect(node: &markdown::mdast::Node, text: &str, found: &mut Vec<RichBlock>) {
    if found.len() >= 4 {
        return;
    }
    if let Some(block) = closed_rich(node, text) {
        found.push(block);
        return;
    }
    for child in node.children().into_iter().flatten() {
        collect(child, text, found);
    }
}

// ---------------------------------------------------------------- the store

/// Where a block's drawing has got to.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Drawing {
    /// Waiting its turn, or for Chromium to start.
    Queued,
    /// Being drawn now.
    InProgress,
    /// In points at the zoom it was drawn for.
    Drawn {
        width: f32,
        height: f32,
        clipped: bool,
    },
    Failed(String),
}

/// Active pointer drag inside a rich block: panning the image or dragging
/// the bottom resize handle.
#[derive(Clone, Debug)]
enum BoxDrag {
    Pan {
        id: String,
        kind: RichKind,
        natural: (f32, f32),
        last: Point<Pixels>,
    },
    Resize {
        id: String,
        start_y: Pixels,
        start_height: f32,
    },
}

/// Every block's state, its pictures, the queue of those still to draw, and
/// the full-size windows. One per app.
pub(crate) struct RichStore {
    states: HashMap<String, Drawing>,
    state_order: VecDeque<String>,
    /// Blocks showing their source, by id (RichBlocks.showingSource).
    showing_source: HashSet<String>,
    /// Per-block inline pan/zoom/resize/wide state, by block id.
    views: HashMap<String, RichViewState>,
    /// Live viewport bounds in window points, updated during paint.
    viewport_bounds: HashMap<String, Rc<Cell<Option<Bounds<Pixels>>>>>,
    /// Live card bounds in window points, for click-outside deactivation.
    card_bounds: HashMap<String, Rc<Cell<Option<Bounds<Pixels>>>>>,
    /// Block currently hovered by the pointer (for revealing the zoom pill on
    /// short boxes).
    hovered: Option<String>,
    /// Block activated by a click or zoom so two-finger scroll pans inside it
    /// without trapping normal transcript scrolling on untouched boxes.
    active: Option<String>,
    /// In-progress pan or height-resize drag.
    drag: Option<BoxDrag>,
    pictures: PictureBudget<(Arc<Image>, Arc<Image>)>,
    /// Pictures that just left `pictures`, for `release` to take out of
    /// gpui's caches.
    let_go: Vec<Arc<Image>>,
    /// The decoded pictures boxes have drawn, by image id, for `release` to
    /// drop their textures.
    textures: HashMap<u64, Arc<RenderImage>>,
    /// The pictures handed to boxes in the frame being drawn (`FrameBudget`),
    /// and whether the frame's end is waited for.
    in_frame: FrameBudget,
    frame_images: HashMap<u64, Arc<Image>>,
    frame_hooked: bool,
    queue: VecDeque<(String, RichBlock, u32)>,
    /// Asked for while the runtime couldn't draw them: asked again once it can.
    asked: HashSet<String>,
    busy: bool,
    copied: HashMap<String, Instant>,
    /// Open full-size windows, by block id (rich_window.rs).
    pub(crate) windows: HashMap<String, AnyWindowHandle>,
    /// Diagrams' full-size pages drawn this run, by block id (they reach the
    /// disk a moment later).
    window_pages: HashMap<String, String>,
    _subs: Vec<Subscription>,
}

struct Shared(Entity<RichStore>);
impl Global for Shared {}

pub(crate) fn init(cx: &mut App) {
    let store = cx.new(|cx| {
        let mut subs = Vec::new();
        // The runtime installed or started: draw what's waiting.
        if let Some(runtime) = web_runtime::runtime(cx) {
            subs.push(cx.observe(&runtime, |store: &mut RichStore, runtime, cx| {
                let (ready, failed) = {
                    let r = runtime.read(cx);
                    (
                        r.state == State::Ready,
                        if let Engine::Failed(why) = &r.engine {
                            Some(why.clone())
                        } else {
                            None
                        },
                    )
                };
                if ready && !store.asked.is_empty() {
                    store.asked.clear();
                    cx.notify();
                }
                if let Some(why) = failed {
                    store.fail_queued(&why, cx);
                }
                store.pump(cx);
            }));
        }
        RichStore {
            states: HashMap::new(),
            state_order: VecDeque::new(),
            showing_source: HashSet::new(),
            views: HashMap::new(),
            viewport_bounds: HashMap::new(),
            card_bounds: HashMap::new(),
            hovered: None,
            active: None,
            drag: None,
            pictures: PictureBudget::new(PictureBudget::<(Arc<Image>, Arc<Image>)>::BYTES),
            let_go: Vec::new(),
            textures: HashMap::new(),
            in_frame: FrameBudget::default(),
            frame_images: HashMap::new(),
            frame_hooked: false,
            queue: VecDeque::new(),
            asked: HashSet::new(),
            busy: false,
            copied: HashMap::new(),
            windows: HashMap::new(),
            window_pages: HashMap::new(),
            _subs: subs,
        }
    });
    cx.set_global(Shared(store));
}

pub(crate) fn store(cx: &App) -> Option<Entity<RichStore>> {
    cx.try_global::<Shared>().map(|s| s.0.clone())
}

impl RichStore {
    fn remember(&mut self, key: String, state: Drawing, cx: &mut App) {
        self.state_order.retain(|k| *k != key);
        self.state_order.push_back(key.clone());
        self.states.insert(key, state);
        while self.state_order.len() > STATES_KEPT {
            let Some(oldest) = self.state_order.pop_front() else {
                break;
            };
            if matches!(
                self.states.get(&oldest),
                Some(Drawing::Queued | Drawing::InProgress)
            ) {
                self.state_order.push_back(oldest);
                break;
            }
            self.states.remove(&oldest);
            if let Some((dark, light)) = self.pictures.remove(&oldest) {
                self.let_go.extend([dark, light]);
            }
        }
        self.release(cx);
    }

    pub(crate) fn state(&self, block: &RichBlock, zoom: u32) -> Option<&Drawing> {
        self.states.get(&block.key(zoom))
    }

    pub(crate) fn shows_source(&self, block: &RichBlock) -> bool {
        self.showing_source.contains(&block.id)
    }

    pub(crate) fn set_shows_source(
        &mut self,
        block: &RichBlock,
        show: bool,
        cx: &mut Context<Self>,
    ) {
        let changed = if show {
            self.showing_source.insert(block.id.clone())
        } else {
            self.showing_source.remove(&block.id)
        };
        if show {
            if self.active.as_deref() == Some(block.id.as_str()) {
                self.active = None;
            }
            if self.is_dragging(&block.id) {
                self.drag = None;
            }
        }
        if changed {
            cx.notify();
        }
    }

    /// A block a box has just shown: drawn already on disk, queued, or
    /// waiting for the runtime.
    fn want(&mut self, block: RichBlock, zoom: u32, cx: &mut Context<Self>) {
        let key = block.key(zoom);
        if self.states.contains_key(&key) {
            return;
        }
        if let Some(drawn) = disk::load_size(&key) {
            self.remember(key, drawn, cx);
            cx.notify();
            return;
        }
        let ready = web_runtime::runtime(cx).is_some_and(|r| r.read(cx).state == State::Ready);
        if !ready {
            self.asked.insert(key);
            return;
        }
        if self.queue.len() >= 16 {
            self.remember(
                key,
                Drawing::Failed(
                    "Too many previews are waiting; show the source instead.".to_owned(),
                ),
                cx,
            );
            return;
        }
        self.remember(key.clone(), Drawing::Queued, cx);
        self.queue.push_back((key, block, zoom));
        cx.notify();
        self.pump(cx);
    }

    fn fail_queued(&mut self, why: &str, cx: &mut Context<Self>) {
        for (key, _, _) in std::mem::take(&mut self.queue) {
            self.remember(
                key,
                Drawing::Failed(format!("the web runtime didn't start: {why}")),
                cx,
            );
        }
        cx.notify();
    }

    /// Draws the next block, if Chromium's up and nothing else is drawing:
    /// one at a time, as the pages are shared.
    fn pump(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.queue.is_empty() {
            return;
        }
        let Some(runtime) = web_runtime::runtime(cx) else {
            return;
        };
        if !runtime.update(cx, |r, cx| r.ensure_engine(cx)) {
            // Starting: the runtime says when it's up (the observer above).
            return;
        }
        let Some((key, block, zoom)) = self.queue.pop_front() else {
            return;
        };
        self.busy = true;
        self.remember(key.clone(), Drawing::InProgress, cx);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = draw(&block, zoom, cx).await;
            let _ = this.update(cx, |store, cx| store.finish(key, block, result, cx));
        })
        .detach();
    }

    fn finish(
        &mut self,
        key: String,
        block: RichBlock,
        result: Result<threadbear_web::Drawn, String>,
        cx: &mut Context<Self>,
    ) {
        self.busy = false;
        match result {
            Ok(drawn) => {
                let dark = Arc::new(Image::from_bytes(ImageFormat::Png, drawn.dark.clone()));
                let light = Arc::new(Image::from_bytes(ImageFormat::Png, drawn.light.clone()));
                self.keep_pictures(key.clone(), (dark, light), cx);
                if block.kind == RichKind::Mermaid {
                    self.window_pages
                        .insert(block.id.clone(), drawn.window_page.clone());
                }
                self.remember(
                    key.clone(),
                    Drawing::Drawn {
                        width: drawn.width,
                        height: drawn.height,
                        clipped: drawn.clipped,
                    },
                    cx,
                );
                // Onto disk off the main thread: the next launch shows it at once.
                cx.background_executor()
                    .spawn(async move { disk::save(&key, &block.id, &drawn) })
                    .detach();
            }
            Err(why) => self.remember(key, Drawing::Failed(why), cx),
        }
        cx.notify();
        self.pump(cx);
    }

    fn keep_pictures(&mut self, key: String, pictures: (Arc<Image>, Arc<Image>), cx: &mut App) {
        // One allocation for the same picture however many blocks drew it.
        let dark = self.shared(pictures.0);
        // A page that looks the same in both: one allocation for the two.
        let light = if pictures.1.id() == dark.id() {
            dark.clone()
        } else {
            self.shared(pictures.1)
        };
        let pictures = (dark, light);
        let in_frame = &self.in_frame;
        let parts = [
            (pictures.0.id(), png_cost(&pictures.0.bytes)),
            (pictures.1.id(), png_cost(&pictures.1.bytes)),
        ];
        for (dark, light) in self
            .pictures
            .keep_parts_with(key, pictures, &parts, |key| in_frame.pins(key))
        {
            self.let_go.extend([dark, light]);
        }
        self.release(cx);
    }

    /// A drawn block's pictures, read back from disk if they've left memory.
    fn pictures(&mut self, key: &str, cx: &mut App) -> Option<(Arc<Image>, Arc<Image>)> {
        if let Some(found) = self.pictures.get(key) {
            return Some(found);
        }
        let loaded = disk::load_pictures(key)?;
        self.keep_pictures(key.to_owned(), loaded.clone(), cx);
        // The pair as kept: the same allocation as another block drawn alike.
        self.pictures.get(key).or(Some(loaded))
    }

    /// Takes the pictures that left memory out of gpui's caches at once,
    /// wherever they left from (a box needn't be on screen): their decoded
    /// pixels, which gpui keeps until an image is removed, and for one that
    /// was drawn its texture in every window, after the frame being drawn.
    fn release(&mut self, cx: &mut App) {
        let mut dropped = false;
        for picture in std::mem::take(&mut self.let_go) {
            // Still kept under another key (two blocks drawn the same):
            // still wanted.
            if self
                .pictures
                .values()
                .any(|(dark, light)| dark.id() == picture.id() || light.id() == picture.id())
            {
                continue;
            }
            // Drawn in this frame: let go once it's over (`end_frame`).
            if self.in_frame.holds(picture.id()) {
                self.let_go.push(picture);
                continue;
            }
            if let Some(texture) = self.textures.remove(&picture.id()) {
                cx.defer(move |cx| cx.drop_image(texture, None));
                dropped = true;
            }
            picture.remove_asset(cx);
        }
        // A thread drawn before (its scene kept, not built again) may still
        // show it: the panes watching the store draw again, and a box still
        // there asks for its pictures afresh.
        if dropped {
            if let Some(store) = store(cx) {
                cx.defer(move |cx| store.update(cx, |_, cx| cx.notify()));
            }
        }
    }

    /// A box's pictures for this frame, if they fit in what the frame's
    /// boxes may take up together (the first always does).
    fn hand_out(&mut self, key: &str, pictures: &(Arc<Image>, Arc<Image>)) -> bool {
        let cost = png_cost(&pictures.0.bytes).saturating_add(png_cost(&pictures.1.bytes));
        let fits = self.in_frame.hand_out(
            key,
            [pictures.0.id(), pictures.1.id()],
            cost,
            FrameBudget::BYTES,
        );
        if fits {
            for picture in [&pictures.0, &pictures.1] {
                self.frame_images
                    .entry(picture.id())
                    .or_insert_with(|| picture.clone());
            }
        }
        fits
    }

    /// The picture already in memory with the same bytes, if there is one
    /// (another block that drew the same, or one drawn this frame), so a
    /// reply of many blocks drawn alike holds one copy, not one each
    /// (Codex's third look at Daybreak 92).
    fn shared(&self, picture: Arc<Image>) -> Arc<Image> {
        let id = picture.id();
        if let Some(found) = self.frame_images.get(&id) {
            return found.clone();
        }
        self.pictures
            .values()
            .flat_map(|(dark, light)| [dark, light])
            .find(|p| p.id() == id)
            .cloned()
            .unwrap_or(picture)
    }

    /// The frame's drawn: what was let go during it goes now.
    fn end_frame(&mut self, cx: &mut Context<Self>) {
        self.frame_hooked = false;
        self.in_frame.end();
        self.frame_images.clear();
        // What went over the budget for the frame's pictures comes back
        // within it.
        for (dark, light) in self.pictures.trim_with(|_| false) {
            self.let_go.extend([dark, light]);
        }
        self.release(cx);
    }

    fn copy(&mut self, block: &RichBlock, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(block.source.clone()));
        self.copied.retain(|_, at| at.elapsed() < COPIED_FOR * 4);
        self.copied.insert(block.id.clone(), Instant::now());
        cx.notify();
        // Back to the copy icon once its moment's over.
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(COPIED_FOR + Duration::from_millis(50))
                .await;
            let _ = this.update(cx, |_, cx| cx.notify());
        })
        .detach();
    }

    fn just_copied(&self, block: &RichBlock) -> bool {
        self.copied
            .get(&block.id)
            .is_some_and(|at| at.elapsed() < COPIED_FOR)
    }

    /// The page a block's full-size window shows: the agent's html, or the
    /// diagram as it was drawn (from disk, where the drawing put it).
    pub(crate) fn window_page(&self, block: &RichBlock) -> Option<String> {
        match block.kind {
            RichKind::Html => Some(rich::html_page(&block.source)),
            RichKind::Mermaid => self
                .window_pages
                .get(&block.id)
                .cloned()
                .or_else(|| disk::load_window_page(&block.id))
                .map(|page| rich::fitted_to_window(&page)),
        }
    }

    fn view(&self, id: &str) -> RichViewState {
        self.views.get(id).cloned().unwrap_or_default()
    }

    fn viewport_slot(&mut self, id: &str) -> Rc<Cell<Option<Bounds<Pixels>>>> {
        self.viewport_bounds
            .entry(id.to_owned())
            .or_default()
            .clone()
    }

    fn card_slot(&mut self, id: &str) -> Rc<Cell<Option<Bounds<Pixels>>>> {
        self.card_bounds.entry(id.to_owned()).or_default().clone()
    }

    fn is_dragging(&self, id: &str) -> bool {
        matches!(
            &self.drag,
            Some(BoxDrag::Pan { id: d, .. } | BoxDrag::Resize { id: d, .. }) if d == id
        )
    }

    fn is_panning(&self, id: &str) -> bool {
        matches!(&self.drag, Some(BoxDrag::Pan { id: d, .. }) if d == id)
    }

    fn measured_view(&self, id: &str, kind: RichKind, natural: (f32, f32)) -> (f32, f32) {
        if let Some(bounds) = self.viewport_bounds.get(id).and_then(|c| c.get()) {
            let (w, h) = (f32::from(bounds.size.width), f32::from(bounds.size.height));
            if w > 1. && h > 1. {
                return (w, h);
            }
        }
        let view = self.view(id);
        let tw = view.target_width(
            kind,
            natural,
            style::MAX_CONTENT_WIDTH,
            style::MAX_WIDE_WIDTH,
        );
        let vh = view.viewport_height(kind, natural, tw, style::MAX_CONTENT_WIDTH);
        (style::zoomed(tw), style::zoomed(vh))
    }

    fn local_cursor(
        &self,
        id: &str,
        kind: RichKind,
        natural: (f32, f32),
        at: Point<Pixels>,
    ) -> (f32, f32) {
        if let Some(bounds) = self.viewport_bounds.get(id).and_then(|c| c.get()) {
            return (
                f32::from(at.x - bounds.origin.x),
                f32::from(at.y - bounds.origin.y),
            );
        }
        let (vw, vh) = self.measured_view(id, kind, natural);
        (vw * 0.5, vh * 0.5)
    }

    fn natural_window(natural: (f32, f32)) -> (f32, f32) {
        (style::zoomed(natural.0), style::zoomed(natural.1))
    }

    fn set_hovered(&mut self, id: &str, on: bool, cx: &mut Context<Self>) {
        let changed = if on {
            self.hovered.as_deref() != Some(id) && {
                self.hovered = Some(id.to_owned());
                true
            }
        } else if self.hovered.as_deref() == Some(id) {
            self.hovered = None;
            true
        } else {
            false
        };
        if changed {
            cx.notify();
        }
    }

    fn set_active(&mut self, id: Option<&str>, cx: &mut Context<Self>) {
        if self.active.as_deref() == id {
            return;
        }
        self.active = id.map(str::to_owned);
        cx.notify();
    }

    fn zoom_by_center(
        &mut self,
        id: &str,
        kind: RichKind,
        natural: (f32, f32),
        factor: f32,
        cx: &mut Context<Self>,
    ) {
        let vp = self.measured_view(id, kind, natural);
        let nat = Self::natural_window(natural);
        let pad = style::zoomed(PAD);
        let view = self.views.entry(id.to_owned()).or_default();
        view.zoom_at(kind, nat, vp, pad, factor, (vp.0 * 0.5, vp.1 * 0.5));
        self.active = Some(id.to_owned());
        cx.notify();
    }

    fn zoom_at_point(
        &mut self,
        id: &str,
        kind: RichKind,
        natural: (f32, f32),
        factor: f32,
        at: Point<Pixels>,
        cx: &mut Context<Self>,
    ) {
        let vp = self.measured_view(id, kind, natural);
        let cursor = self.local_cursor(id, kind, natural, at);
        let nat = Self::natural_window(natural);
        let pad = style::zoomed(PAD);
        let view = self.views.entry(id.to_owned()).or_default();
        view.zoom_at(kind, nat, vp, pad, factor, cursor);
        self.active = Some(id.to_owned());
        cx.notify();
    }

    fn fit_view(&mut self, id: &str, kind: RichKind, natural: (f32, f32), cx: &mut Context<Self>) {
        let vp = self.measured_view(id, kind, natural);
        let nat = Self::natural_window(natural);
        let pad = style::zoomed(PAD);
        let view = self.views.entry(id.to_owned()).or_default();
        view.fit(kind, nat, vp, pad);
        cx.notify();
    }

    fn toggle_wide(
        &mut self,
        id: &str,
        kind: RichKind,
        natural: (f32, f32),
        cx: &mut Context<Self>,
    ) {
        let view = self.views.entry(id.to_owned()).or_default();
        let wide = view.is_wide(
            kind,
            natural,
            style::MAX_CONTENT_WIDTH,
            style::MAX_WIDE_WIDTH,
        );
        view.wide = Some(!wide);
        cx.notify();
    }

    fn start_pan(
        &mut self,
        id: &str,
        kind: RichKind,
        natural: (f32, f32),
        at: Point<Pixels>,
        clicks: usize,
        cx: &mut Context<Self>,
    ) {
        self.active = Some(id.to_owned());
        if clicks == 2 {
            let is_default = self.view(id).is_default_transform();
            if is_default {
                self.zoom_at_point(id, kind, natural, 1.5, at, cx);
            } else {
                self.fit_view(id, kind, natural, cx);
            }
            return;
        }
        let vp = self.measured_view(id, kind, natural);
        let placed =
            self.view(id)
                .place(kind, Self::natural_window(natural), vp, style::zoomed(PAD));
        if placed.overflows_x || placed.overflows_y {
            self.drag = Some(BoxDrag::Pan {
                id: id.to_owned(),
                kind,
                natural,
                last: at,
            });
        }
        cx.notify();
    }

    fn start_resize(
        &mut self,
        id: &str,
        start_y: Pixels,
        start_height: f32,
        clicks: usize,
        cx: &mut Context<Self>,
    ) {
        if clicks == 2 {
            if let Some(view) = self.views.get_mut(id) {
                view.reset_height();
                if view.wide.is_none() {
                    view.pan_x = 0.;
                    view.pan_y = 0.;
                }
            }
            self.drag = None;
            cx.notify();
            return;
        }
        self.drag = Some(BoxDrag::Resize {
            id: id.to_owned(),
            start_y,
            start_height,
        });
        cx.notify();
    }

    fn drag_moved(&mut self, ev: &MouseMoveEvent, cx: &mut Context<Self>) {
        if ev.pressed_button != Some(MouseButton::Left) {
            if self.drag.take().is_some() {
                cx.notify();
            }
            return;
        }
        let Some(drag) = self.drag.clone() else {
            return;
        };
        match drag {
            BoxDrag::Pan {
                id,
                kind,
                natural,
                last,
            } => {
                let (dx, dy) = (
                    f32::from(ev.position.x - last.x),
                    f32::from(ev.position.y - last.y),
                );
                let vp = self.measured_view(&id, kind, natural);
                let nat = Self::natural_window(natural);
                let pad = style::zoomed(PAD);
                self.views
                    .entry(id.clone())
                    .or_default()
                    .pan_by(kind, nat, vp, pad, dx, dy);
                self.drag = Some(BoxDrag::Pan {
                    id,
                    kind,
                    natural,
                    last: ev.position,
                });
                cx.notify();
            }
            BoxDrag::Resize {
                id,
                start_y,
                start_height,
            } => {
                let dy = f32::from(ev.position.y - start_y) / style::zoom_scale().max(0.1);
                self.views
                    .entry(id)
                    .or_default()
                    .set_custom_height(start_height + dy);
                cx.notify();
            }
        }
    }

    fn drag_ended(&mut self, cx: &mut Context<Self>) {
        if self.drag.take().is_some() {
            cx.notify();
        }
    }

    /// Handles scroll wheel / trackpad scroll over the viewport. Returns `true`
    /// when the event was consumed and should not scroll the transcript.
    fn handle_scroll(
        &mut self,
        id: &str,
        kind: RichKind,
        natural: (f32, f32),
        ev: &ScrollEvent,
        cx: &mut Context<Self>,
    ) -> bool {
        if ev.modifiers.platform || ev.modifiers.control {
            let factor = match ev.delta {
                ScrollDelta::Pixels(d) => (f32::from(d.y) * 0.008).exp(),
                ScrollDelta::Lines(l) => (l.y * 0.12).exp(),
            };
            self.zoom_at_point(id, kind, natural, factor, ev.position, cx);
            return true;
        }
        let is_active = self.active.as_deref() == Some(id);
        let is_zoomed = self.view(id).is_zoomed();
        if !is_active && !is_zoomed {
            return false;
        }
        let (dx, dy) = match ev.delta {
            ScrollDelta::Pixels(d) => (f32::from(d.x), f32::from(d.y)),
            ScrollDelta::Lines(l) => (l.x * WHEEL_LINE, l.y * WHEEL_LINE),
        };
        let vp = self.measured_view(id, kind, natural);
        let nat = Self::natural_window(natural);
        let pad = style::zoomed(PAD);
        let moved = self
            .views
            .entry(id.to_owned())
            .or_default()
            .pan_by(kind, nat, vp, pad, dx, dy);
        if moved {
            cx.notify();
            return true;
        }
        is_zoomed
    }
}

/// One block drawn, given up on after TIMEOUT (when the shared pages go too,
/// so a stuck one is never waited on again).
async fn draw(
    block: &RichBlock,
    zoom: u32,
    cx: &mut AsyncApp,
) -> Result<threadbear_web::Drawn, String> {
    // Two pixels a point: the box scales the picture to the column.
    let scale = 2.;
    let drawing = async move {
        match block.kind {
            RichKind::Mermaid => threadbear_web::draw_diagram(&block.source, zoom, scale).await,
            RichKind::Html => threadbear_web::draw_page(&block.source, zoom, scale).await,
        }
    };
    let timer = cx.background_executor().timer(TIMEOUT);
    match select(Box::pin(drawing), Box::pin(timer)).await {
        Either::Left((result, _)) => result,
        Either::Right(_) => {
            threadbear_web::reset_rich();
            Err("it took too long".into())
        }
    }
}

// ---------------------------------------------------------------- on disk

/// The pictures on disk (RichDiskCache in the Swift app, the same folder and
/// names): `<key>-dark.png`, `<key>-light.png`, `<key>.size` with the size in
/// points and whether it was cut, and `page-<id>/index.html` for full size.
mod disk {
    use super::Drawing;
    use gpui_kit::{Image, ImageFormat};
    use std::path::PathBuf;
    use std::sync::Arc;

    /// `THREADBEAR_RICH_CACHE_DIR` for the specs, else the user's Caches.
    pub(super) fn folder() -> Option<PathBuf> {
        if let Some(dir) = std::env::var_os("THREADBEAR_RICH_CACHE_DIR").filter(|d| !d.is_empty()) {
            return Some(PathBuf::from(dir));
        }
        let home = PathBuf::from(std::env::var_os("HOME").filter(|h| !h.is_empty())?);
        Some(if cfg!(target_os = "macos") {
            home.join("Library/Caches/Threadbear/rich")
        } else {
            home.join(".cache/threadbear/rich")
        })
    }

    pub(super) fn load_size(key: &str) -> Option<Drawing> {
        let dir = folder()?;
        let line = std::fs::read_to_string(dir.join(format!("{key}.size"))).ok()?;
        let parts: Vec<f32> = line
            .split_whitespace()
            .filter_map(|p| p.parse().ok())
            .collect();
        let [width, height, clipped] = parts.as_slice() else {
            return None;
        };
        let both = dir.join(format!("{key}-dark.png")).is_file()
            && dir.join(format!("{key}-light.png")).is_file();
        both.then_some(Drawing::Drawn {
            width: *width,
            height: *height,
            clipped: *clipped != 0.,
        })
    }

    pub(super) fn load_pictures(key: &str) -> Option<(Arc<Image>, Arc<Image>)> {
        let dir = folder()?;
        // Only a file no bigger than a page's look can be: the Swift app
        // shares the folder, and it's read whole.
        let read = |look: &str| {
            let file = dir.join(format!("{key}-{look}.png"));
            let meta = std::fs::metadata(&file).ok()?;
            (meta.is_file() && meta.len() <= super::PICTURE_FILE_MAX).then_some(())?;
            std::fs::read(&file)
                .ok()
                .map(|bytes| Arc::new(Image::from_bytes(ImageFormat::Png, bytes)))
        };
        Some((read("dark")?, read("light")?))
    }

    pub(super) fn load_window_page(id: &str) -> Option<String> {
        std::fs::read_to_string(folder()?.join(format!("page-{id}")).join("index.html")).ok()
    }

    /// Written whole and renamed into place, so the Swift app or the next
    /// launch never reads half a picture, and only this user's: it's a
    /// picture of a reply (`private_file`).
    fn write(path: &std::path::Path, bytes: &[u8]) {
        let _ = threadbear_core::private_file::write(path, bytes);
    }

    pub(super) fn save(key: &str, id: &str, drawn: &threadbear_web::Drawn) {
        let Some(dir) = folder() else { return };
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        write(&dir.join(format!("{key}-dark.png")), &drawn.dark);
        write(&dir.join(format!("{key}-light.png")), &drawn.light);
        let page = dir.join(format!("page-{id}"));
        if std::fs::create_dir_all(&page).is_ok() {
            write(&page.join("index.html"), drawn.window_page.as_bytes());
        }
        // The size last: it's what says the pictures are there.
        write(
            &dir.join(format!("{key}.size")),
            format!(
                "{} {} {}",
                drawn.width,
                drawn.height,
                u8::from(drawn.clipped)
            )
            .as_bytes(),
        );
        prune(&dir);
    }

    /// The newest 900 files kept once there are more than 1200 (RichDiskCache.prune).
    fn prune(dir: &PathBuf) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
            .flatten()
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        if files.len() <= 1200 {
            return;
        }
        files.sort();
        let excess = files.len() - 900;
        for (_, path) in files.into_iter().take(excess) {
            if path.is_dir() {
                let _ = std::fs::remove_dir_all(path);
            } else {
                let _ = std::fs::remove_file(path);
            }
        }
    }
}

// ---------------------------------------------------------------- the box

fn dark(cx: &App) -> bool {
    cx.theme().is_dark()
}

/// The switch's track and its thumb (Theme.switchTrack, switchThumb).
fn switch_track(cx: &App) -> Hsla {
    if dark(cx) {
        hsla(0., 0., 1., 0.06)
    } else {
        hsla(0., 0., 0., 0.05)
    }
}

fn switch_thumb(cx: &App) -> Hsla {
    if dark(cx) {
        hsla(0., 0., 1., 0.16)
    } else {
        hsla(0., 0., 1., 1.)
    }
}

/// codeBackground over the transcript as one solid colour, for the fade at
/// a cut-off page's foot (Theme.codeBackgroundOpaque).
fn box_fill_opaque(cx: &App) -> Hsla {
    if dark(cx) {
        rgb(0x282828).into()
    } else {
        rgb(0xf7f7f7).into()
    }
}

/// NSColor.systemOrange, for why a block couldn't be drawn.
fn orange(cx: &App) -> Hsla {
    if dark(cx) {
        rgb(0xff9f0a).into()
    } else {
        rgb(0xff9500).into()
    }
}

/// Per-box layout and interaction values gathered once per render.
struct BoxRender {
    natural: (f32, f32),
    clipped: bool,
    view: RichViewState,
    target_width: f32,
    viewport_height: f32,
    is_wide: bool,
    is_active: bool,
    is_hovered: bool,
    is_panning: bool,
    is_dragging: bool,
    vp_slot: Rc<Cell<Option<Bounds<Pixels>>>>,
    card_slot: Rc<Cell<Option<Bounds<Pixels>>>>,
}

/// The box (RichBlockCell): a header with the language, the switch, Copy,
/// widen toggle and full size, and under it the interactive picture or source.
fn rich_box(block: &RichBlock, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some(store) = store(cx) else {
        return div().child(block.source.clone()).into_any_element();
    };
    let zoom = style::zoom_percent();
    let key = block.key(zoom);
    let (state, shows_source, copied, asked, view, is_active, is_hovered, is_panning, is_dragging) = {
        let s = store.read(cx);
        (
            s.state(block, zoom).cloned(),
            s.shows_source(block),
            s.just_copied(block),
            s.asked.contains(&key),
            s.view(&block.id),
            s.active.as_deref() == Some(block.id.as_str()),
            s.hovered.as_deref() == Some(block.id.as_str()),
            s.is_panning(&block.id),
            s.is_dragging(&block.id),
        )
    };
    if state.is_none() && !asked {
        // Looked for after this frame: a box only asks as it's drawn.
        let (store, block) = (store.clone(), block.clone());
        cx.defer(move |cx| store.update(cx, |s, cx| s.want(block, zoom, cx)));
    }
    let pictures = match (&state, shows_source) {
        (Some(Drawing::Drawn { .. }), false) => store.update(cx, |s, cx| s.pictures(&key, cx)),
        _ => None,
    };
    // Only as many as the frame's budget holds (`hand_out`); the rest show
    // their source this frame.
    let pictures = pictures.filter(|pair| store.update(cx, |s, _| s.hand_out(&key, pair)));
    // The frame's end, once a frame has handed any out.
    let hook = store.update(cx, |s, _| {
        !s.in_frame.is_empty() && !std::mem::replace(&mut s.frame_hooked, true)
    });
    if hook {
        let store = store.clone();
        window.on_next_frame(move |_, cx| store.update(cx, |s, cx| s.end_frame(cx)));
    }

    let (vp_slot, card_slot) = store.update(cx, |s, _| {
        (s.viewport_slot(&block.id), s.card_slot(&block.id))
    });
    let drawn = match (&state, pictures) {
        (
            Some(Drawing::Drawn {
                width,
                height,
                clipped,
            }),
            Some((dark_picture, light_picture)),
        ) => {
            let picture = if dark(cx) {
                dark_picture
            } else {
                light_picture
            };
            // Its texture, once decoded, for `release` to drop.
            if !store.read(cx).textures.contains_key(&picture.id()) {
                if let Some(texture) = picture.clone().get_render_image(window, cx) {
                    store.update(cx, |s, _| s.textures.insert(picture.id(), texture));
                }
            }
            let natural = (*width, *height);
            let target_width = view.target_width(
                block.kind,
                natural,
                style::MAX_CONTENT_WIDTH,
                style::MAX_WIDE_WIDTH,
            );
            let measured_w = vp_slot
                .get()
                .map(|b| (f32::from(b.size.width) / style::zoom_scale().max(0.1)).round())
                .filter(|w| *w > 32.);
            let effective_w = measured_w.map_or(target_width, |mw| mw.min(target_width));
            let viewport_height =
                view.viewport_height(block.kind, natural, effective_w, style::MAX_CONTENT_WIDTH);
            let is_wide = view.is_wide(
                block.kind,
                natural,
                style::MAX_CONTENT_WIDTH,
                style::MAX_WIDE_WIDTH,
            );
            Some((
                picture,
                BoxRender {
                    natural,
                    clipped: *clipped,
                    view,
                    target_width,
                    viewport_height,
                    is_wide,
                    is_active,
                    is_hovered,
                    is_panning,
                    is_dragging,
                    vp_slot,
                    card_slot: card_slot.clone(),
                },
            ))
        }
        _ => None,
    };

    let (fill, edge) = (style::code_background(cx), style::card_border(cx));
    // The frame and its controls show only while the pointer's over the box
    // or it's in use; at rest the page sits in the reply on its own.
    let chrome = is_hovered || is_active || is_panning || is_dragging;
    let active_edge = drawn
        .as_ref()
        .is_some_and(|(_, info)| info.is_active)
        .then(|| style::accent(cx).opacity(0.65));
    let target_width = drawn
        .as_ref()
        .map_or(style::MAX_CONTENT_WIDTH, |(_, info)| info.target_width);
    let toolbar = chrome.then(|| {
        box_toolbar(
            block,
            shows_source,
            copied,
            drawn.as_ref().map(|(_, info)| info),
            &store,
            cx,
        )
    });
    let id = block.id.clone();
    let hover_store = store.clone();
    let hover_id = id.clone();
    let watch = drawn
        .as_ref()
        .filter(|(_, info)| info.is_dragging || info.is_active)
        .map(|(_, info)| {
            interaction_watch(
                store.clone(),
                id.clone(),
                info.is_dragging,
                info.card_slot.clone(),
            )
        });
    let card_slot_paint = card_slot;
    let (body, resize) = match drawn {
        Some((picture, info)) => {
            let resize = resize_bar(block, info.viewport_height, chrome, &store, cx);
            let body = picture_body(block, &info, picture, &store, cx);
            (body, Some(resize))
        }
        None => (source_body(block, &state, cx), None),
    };
    let card = v_flex()
        .id(SharedString::from(format!("rich-box-{id}")))
        .relative()
        .w_full()
        .max_w(px(target_width))
        .my(px(4.))
        .rounded(px(RADIUS))
        .bg(fill)
        .border(gpui_kit::px(if active_edge.is_some() { 1. } else { 0.5 }))
        .border_color(active_edge.unwrap_or(if chrome { edge } else { edge.opacity(0.) }))
        .overflow_hidden()
        .on_hover(move |on, _, cx| {
            hover_store.update(cx, |s, cx| s.set_hovered(&hover_id, *on, cx))
        })
        // Not the start of a selection in the reply around it.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(
            canvas(
                move |bounds, _, _| card_slot_paint.set(Some(bounds)),
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0()
            .size_full(),
        )
        .children(watch)
        .child(body)
        .children(resize)
        .children(toolbar);
    h_flex()
        .w_full()
        .justify_center()
        .child(card)
        .into_any_element()
}

/// The box's toolbar, floating over its top-right corner while the pointer's
/// over the box: the language, the Preview/Source switch, Copy, the widen
/// toggle and Open full size.
fn box_toolbar(
    block: &RichBlock,
    shows_source: bool,
    copied: bool,
    info: Option<&BoxRender>,
    store: &Entity<RichStore>,
    cx: &App,
) -> AnyElement {
    let secondary = style::secondary_label(cx);
    let float = floating(cx);
    let id = block.id.clone();
    let wide_btn = info.map(|i| {
        let store = store.clone();
        let id = id.clone();
        let kind = block.kind;
        let natural = i.natural;
        icon_button(
            format!("rich-wide-{id}"),
            "arrow.left.and.right",
            if i.is_wide { NARROW_TIP } else { WIDEN_TIP },
            i.is_wide,
            cx,
            move |_, cx| store.update(cx, |s, cx| s.toggle_wide(&id, kind, natural, cx)),
        )
    });
    h_flex()
        .id(SharedString::from(format!("rich-toolbar-{id}")))
        .absolute()
        .top(px(6.))
        .right(px(6.))
        .h(px(TOOLBAR))
        .pl(px(10.))
        .pr(px(3.))
        .gap(px(4.))
        .items_center()
        .rounded(px(8.))
        .bg(float.bg)
        .border(gpui_kit::px(0.5))
        .border_color(float.border)
        .shadow_md()
        // Not a pan of the page under it.
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(
            div()
                .flex_none()
                .pr(px(4.))
                .font_family(cx.theme().mono_font_family.clone())
                .text_size(px(size::DETAIL))
                .text_color(secondary)
                .child(block.label()),
        )
        .child(switch(block, shows_source, store, cx))
        .child(div().w(px(4.)))
        .child(icon_button(
            format!("rich-copy-{id}"),
            if copied { "checkmark" } else { "doc.on.doc" },
            COPY_TIP,
            copied,
            cx,
            {
                let (store, block) = (store.clone(), block.clone());
                move |_, cx| store.update(cx, |s, cx| s.copy(&block, cx))
            },
        ))
        .children(wide_btn)
        .child(icon_button(
            format!("rich-open-{id}"),
            "arrow.up.left.and.arrow.down.right",
            OPEN_TIP,
            false,
            cx,
            {
                let block = block.clone();
                move |window, cx| crate::rich_window::open(&block, window, cx)
            },
        ))
        .into_any_element()
}

/// Tracks window-level pointer moves/releases while panning or resizing, and
/// deactivates an active box when clicking anywhere outside its card.
fn interaction_watch(
    store: Entity<RichStore>,
    id: String,
    dragging: bool,
    card_slot: Rc<Cell<Option<Bounds<Pixels>>>>,
) -> AnyElement {
    canvas(
        |_, _, _| (),
        move |_, _, window, _| {
            if dragging {
                let moving = store.clone();
                window.on_mouse_event(move |ev: &MouseMoveEvent, phase, _, cx| {
                    if phase.bubble() {
                        moving.update(cx, |s, cx| s.drag_moved(ev, cx));
                    }
                });
                let ending = store;
                window.on_mouse_event(move |_: &MouseUpEvent, phase, _, cx| {
                    if phase.bubble() {
                        ending.update(cx, |s, cx| s.drag_ended(cx));
                    }
                });
            } else {
                let outside = store;
                let active_id = id;
                let card = card_slot;
                window.on_mouse_event(move |ev: &MouseDownEvent, phase, _, cx| {
                    if phase.capture()
                        && card
                            .get()
                            .is_some_and(|bounds| !bounds.contains(&ev.position))
                    {
                        outside.update(cx, |s, cx| {
                            if s.active.as_deref() == Some(active_id.as_str()) {
                                s.set_active(None, cx);
                            }
                        });
                    }
                });
            }
        },
    )
    .absolute()
    .size_0()
    .into_any_element()
}

/// The Diagram (or Preview) / Source switch.
fn switch(
    block: &RichBlock,
    shows_source: bool,
    store: &Entity<RichStore>,
    cx: &App,
) -> AnyElement {
    let (label, secondary, track, thumb) = (
        style::label_text(cx),
        style::secondary_label(cx),
        switch_track(cx),
        switch_thumb(cx),
    );
    let segment = |title: &'static str, tip: &'static str, selected: bool, source: bool| {
        let (store, block) = (store.clone(), block.clone());
        let el = div()
            .id(SharedString::from(format!(
                "rich-{}-{}",
                if source { "source" } else { "drawn" },
                block.id
            )))
            .role(Role::Button)
            .h(px(18.))
            .px(px(9.))
            .rounded(px(5.))
            .flex()
            .items_center()
            .cursor_pointer()
            .text_size(px(size::DETAIL))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if selected { label } else { secondary })
            .when(selected, |d| d.bg(thumb))
            .child(title)
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(move |_, _, cx| {
                store.update(cx, |s, cx| s.set_shows_source(&block, source, cx))
            });
        crate::highlights::tipped(el, tip)
    };
    h_flex()
        .h(px(22.))
        .p(px(2.))
        .rounded(px(6.))
        .bg(track)
        .child(segment(
            block.drawn_title(),
            drawn_tip(block),
            !shows_source,
            false,
        ))
        .child(segment("Source", SOURCE_TIP, shows_source, true))
        .into_any_element()
}

/// A grey glyph button in the header: Copy, widen and full size.
fn icon_button(
    id: String,
    symbol: &'static str,
    tip: &'static str,
    lit: bool,
    cx: &App,
    action: impl Fn(&mut Window, &mut App) + 'static,
) -> AnyElement {
    let (hover, secondary, fg) = (
        style::primary_opacity(cx, 0.08),
        style::secondary_label(cx),
        cx.theme().foreground,
    );
    let color = if lit {
        if symbol == "checkmark" {
            rgb(if dark(cx) { 0x30d158 } else { 0x34c759 }).into()
        } else {
            style::accent(cx)
        }
    } else {
        secondary
    };
    let button = div()
        .id(SharedString::from(id))
        .role(Role::Button)
        .flex_none()
        .size(px(24.))
        .rounded(px(5.))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_color(color)
        .hover(move |s| s.bg(hover).text_color(fg))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |_, window, cx| action(window, cx))
        .child(crate::icons::symbol(symbol).size(px(size::DETAIL)));
    crate::highlights::tipped(button, tip).into_any_element()
}

/// Interactive pan & zoom viewport for drawn HTML pages and Mermaid diagrams.
fn picture_body(
    block: &RichBlock,
    info: &BoxRender,
    picture: Arc<Image>,
    store: &Entity<RichStore>,
    cx: &App,
) -> AnyElement {
    let (width, height) = info.natural;
    let ratio = if height > 0. { width / height } else { 1. };
    let image = img(ImageSource::Image(picture))
        .size_full()
        .object_fit(ObjectFit::Fill);

    let measured = info
        .vp_slot
        .get()
        .map(|b| (f32::from(b.size.width), f32::from(b.size.height)))
        .filter(|(w, h)| *w > 1. && *h > 1.);
    let vp_win = measured.unwrap_or((
        style::zoomed(info.target_width),
        style::zoomed(info.viewport_height),
    ));
    let nat_win = RichStore::natural_window(info.natural);
    let placed = info
        .view
        .place(block.kind, nat_win, vp_win, style::zoomed(PAD));
    let overflows = placed.overflows_x || placed.overflows_y;

    let stage = if measured.is_none()
        && info.view.is_default_transform()
        && info.view.custom_height.is_none()
    {
        match block.kind {
            RichKind::Mermaid => {
                let widest = width.min((info.viewport_height - PAD * 2.).max(1.) * ratio);
                div()
                    .size_full()
                    .p(px(PAD))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .w(px(widest))
                            .max_w_full()
                            .aspect_ratio(ratio)
                            .child(image),
                    )
                    .into_any_element()
            }
            RichKind::Html => div()
                .w_full()
                .aspect_ratio(ratio)
                .child(image)
                .into_any_element(),
        }
    } else {
        div()
            .absolute()
            .left(gpui_kit::px(placed.left))
            .top(gpui_kit::px(placed.top))
            .w(gpui_kit::px(placed.width))
            .h(gpui_kit::px(placed.height))
            .child(image)
            .into_any_element()
    };

    let show_fade = block.kind == RichKind::Html
        && (placed.bottom_hidden > 2. || info.clipped)
        && !info.is_panning;
    let fade = linear_gradient(
        180.,
        linear_color_stop(box_fill_opaque(cx).opacity(0.), 0.),
        linear_color_stop(box_fill_opaque(cx), 1.),
    );
    let show_pill = info.is_hovered || info.is_active || info.is_panning || info.is_dragging;
    let fit_tip = if info.view.is_default_transform() && placed.overflows_y {
        FIT_ALL_TIP
    } else {
        FIT_TIP
    };
    let pill = show_pill.then(|| zoom_pill(block, info, fit_tip, store, cx));

    let vp_slot = info.vp_slot.clone();
    let (id, kind, natural) = (block.id.clone(), block.kind, info.natural);
    let (pan_store, pan_id) = (store.clone(), id.clone());
    let (scroll_store, scroll_id) = (store.clone(), id.clone());
    let (pinch_store, pinch_id) = (store.clone(), id.clone());

    div()
        .id(SharedString::from(format!("rich-viewport-{id}")))
        .relative()
        .w_full()
        .h(px(info.viewport_height))
        .overflow_hidden()
        .cursor(if info.is_panning {
            CursorStyle::ClosedHand
        } else if overflows {
            CursorStyle::OpenHand
        } else {
            CursorStyle::Arrow
        })
        .on_mouse_down(MouseButton::Left, move |ev: &MouseDownEvent, _, cx| {
            cx.stop_propagation();
            pan_store.update(cx, |s, cx| {
                s.start_pan(&pan_id, kind, natural, ev.position, ev.click_count, cx)
            });
        })
        .on_scroll(move |ev: &ScrollEvent, _, cx| {
            let handled = scroll_store.update(cx, |s, cx| {
                s.handle_scroll(&scroll_id, kind, natural, ev, cx)
            });
            if handled {
                cx.stop_propagation();
            }
        })
        .on_pinch(move |ev: &PinchEvent, _, cx| {
            let factor = (1. + ev.delta).clamp(0.25, 4.);
            pinch_store.update(cx, |s, cx| {
                s.zoom_at_point(&pinch_id, kind, natural, factor, ev.position, cx)
            });
            cx.stop_propagation();
        })
        .child(
            canvas(
                move |bounds, _, _| vp_slot.set(Some(bounds)),
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0()
            .size_full(),
        )
        .child(stage)
        .when(show_fade, |d| {
            d.child(
                div()
                    .absolute()
                    .left_0()
                    .right_0()
                    .bottom_0()
                    .h(px(28.))
                    .bg(fade),
            )
        })
        .children(pill)
        .into_any_element()
}

/// The frosted look of what floats over a box's page (the toolbar and the
/// zoom pill).
struct Floating {
    bg: Hsla,
    border: Hsla,
    fg: Hsla,
    muted: Hsla,
}

fn floating(cx: &App) -> Floating {
    if dark(cx) {
        Floating {
            bg: hsla(0., 0., 0.11, 0.90),
            border: hsla(0., 0., 1., 0.14),
            fg: rgb(0xe5e5e7).into(),
            muted: rgb(0xd1d1d6).into(),
        }
    } else {
        Floating {
            bg: hsla(0., 0., 1., 0.92),
            border: hsla(0., 0., 0., 0.12),
            fg: rgb(0x1d1d1f).into(),
            muted: rgb(0x48484a).into(),
        }
    }
}

/// Floating frosted zoom pill anchored in the viewport's bottom-right corner.
fn zoom_pill(
    block: &RichBlock,
    info: &BoxRender,
    fit_tip: &'static str,
    store: &Entity<RichStore>,
    cx: &App,
) -> AnyElement {
    let Floating {
        bg: pill_bg,
        border: pill_border,
        fg: pill_fg,
        muted: pill_muted,
    } = floating(cx);
    let pill_sep = pill_border;
    let (id, kind, natural) = (block.id.clone(), block.kind, info.natural);
    let (out_store, out_id) = (store.clone(), id.clone());
    let (in_store, in_id) = (store.clone(), id.clone());
    let (fit_store, fit_id) = (store.clone(), id.clone());
    h_flex()
        .id(SharedString::from(format!("rich-zoom-pill-{id}")))
        .absolute()
        .right(px(10.))
        .bottom(px(10.))
        .h(px(28.))
        .px(px(4.))
        .gap(px(2.))
        .items_center()
        .rounded_full()
        .bg(pill_bg)
        .border(gpui_kit::px(0.5))
        .border_color(pill_border)
        .shadow_md()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(pill_button(
            format!("rich-zout-{id}"),
            "−",
            ZOOM_OUT_TIP,
            pill_fg,
            cx,
            move |cx| {
                out_store.update(cx, |s, cx| {
                    s.zoom_by_center(&out_id, kind, natural, 0.8, cx)
                })
            },
        ))
        .child(
            div()
                .min_w(px(38.))
                .flex()
                .justify_center()
                .text_size(px(11.5))
                .text_color(pill_muted)
                .child(format!("{}%", info.view.zoom_percent())),
        )
        .child(pill_button(
            format!("rich-zin-{id}"),
            "+",
            ZOOM_IN_TIP,
            pill_fg,
            cx,
            move |cx| {
                in_store.update(cx, |s, cx| {
                    s.zoom_by_center(&in_id, kind, natural, 1.25, cx)
                })
            },
        ))
        .child(div().w(gpui_kit::px(1.)).h(px(14.)).mx(px(2.)).bg(pill_sep))
        .child(pill_button(
            format!("rich-zfit-{id}"),
            "Fit",
            fit_tip,
            pill_fg,
            cx,
            move |cx| fit_store.update(cx, |s, cx| s.fit_view(&fit_id, kind, natural, cx)),
        ))
        .into_any_element()
}

fn pill_button(
    id: String,
    label: &'static str,
    tip: &'static str,
    fg: Hsla,
    cx: &App,
    action: impl Fn(&mut App) + 'static,
) -> AnyElement {
    let hover = style::primary_opacity(cx, 0.12);
    let btn = div()
        .id(SharedString::from(id))
        .role(Role::Button)
        .h(px(22.))
        .min_w(px(24.))
        .px(px(6.))
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(px(12.))
        .font_weight(FontWeight::MEDIUM)
        .text_color(fg)
        .hover(move |s| s.bg(hover))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |_, _, cx| action(cx))
        .child(label);
    crate::highlights::tipped(btn, tip).into_any_element()
}

/// Bottom drag handle to resize the viewport height (and grow wider
/// symmetrically past the reading column when dragged taller). Away from the
/// box it's only the box's own colour, still there to drag.
fn resize_bar(
    block: &RichBlock,
    viewport_height: f32,
    shown: bool,
    store: &Entity<RichStore>,
    cx: &App,
) -> AnyElement {
    let (bar_bg, bar_hover, grip, hairline): (Hsla, Hsla, Hsla, Hsla) = if dark(cx) {
        (
            rgb(0x232325).into(),
            rgb(0x2d2d30).into(),
            hsla(0., 0., 1., 0.28),
            style::hairline(cx),
        )
    } else {
        (
            rgb(0xf0f0f2).into(),
            rgb(0xe5e5ea).into(),
            hsla(0., 0., 0., 0.24),
            style::hairline(cx),
        )
    };
    let id = block.id.clone();
    let store = store.clone();
    let bar = div()
        .id(SharedString::from(format!("rich-resize-{id}")))
        .role(Role::Splitter)
        .aria_label("Resize height")
        .h(px(RESIZE_BAR))
        .w_full()
        .flex_none()
        .when(shown, |d| d.bg(bar_bg))
        .border_t(gpui_kit::px(0.5))
        .border_color(if shown {
            hairline
        } else {
            hairline.opacity(0.)
        })
        .flex()
        .items_center()
        .justify_center()
        .cursor(CursorStyle::ResizeUpDown)
        .hover(move |s| s.bg(bar_hover))
        .on_mouse_down(MouseButton::Left, move |ev: &MouseDownEvent, _, cx| {
            cx.stop_propagation();
            store.update(cx, |s, cx| {
                s.start_resize(&id, ev.position.y, viewport_height, ev.click_count, cx)
            });
        })
        .when(shown, |d| {
            d.child(div().w(px(36.)).h(px(3.)).rounded(px(2.)).bg(grip))
        });
    crate::highlights::tipped(bar, RESIZE_TIP).into_any_element()
}

/// The source, under why it couldn't be drawn or the question about the
/// runtime, if there's one.
fn source_body(block: &RichBlock, state: &Option<Drawing>, cx: &App) -> AnyElement {
    let wants = match block.kind {
        RichKind::Mermaid => "this diagram",
        RichKind::Html => "this page",
    };
    let failure = match state {
        Some(Drawing::Failed(why)) => Some(why.clone()),
        _ => None,
    };
    let code = div()
        .w_full()
        .font_family(cx.theme().mono_font_family.clone())
        .text_size(px(size::CODE))
        .line_height(px(size::CODE_LINE))
        .text_color(style::label_text(cx))
        .whitespace_normal()
        .child(block.source.clone());
    v_flex()
        .w_full()
        .p(px(PAD))
        .gap(px(8.))
        .when_some(failure, |d, why| {
            d.child(
                div()
                    .text_size(px(size::DETAIL))
                    .line_height(px(17.))
                    .text_color(orange(cx))
                    .child(format!("Couldn't draw this: {why}")),
            )
        })
        .when_some(
            web_runtime::prompt(&format!("rich-{}", block.id), wants, cx),
            |d, prompt| d.child(prompt),
        )
        .child(code)
        .into_any_element()
}

// ---------------------------------------------------------------- the dump

/// A reply's rich blocks as drawn, for the specs (`rich` on a row): its
/// language, whether the picture or the source shows, where its drawing has
/// got to, and whether it's asking about the runtime.
pub(crate) fn dump(text: &str, cx: &App) -> Option<Value> {
    let blocks = blocks_in(text);
    if blocks.is_empty() {
        return None;
    }
    let store = store(cx)?;
    let s = store.read(cx);
    let zoom = style::zoom_percent();
    let asks = web_runtime::runtime(cx).is_some_and(|r| r.read(cx).asks());
    let out: Vec<Value> = blocks
        .iter()
        .map(|block| {
            let state = s.state(block, zoom);
            let drawn = matches!(state, Some(Drawing::Drawn { .. }));
            let mut item = json!({
                "kind": block.label(),
                "shows": if drawn && !s.shows_source(block) { "drawn" } else { "source" },
                "state": match state {
                    Some(Drawing::Queued) => "queued".to_owned(),
                    Some(Drawing::InProgress) => "drawing".to_owned(),
                    Some(Drawing::Drawn { .. }) => "drawn".to_owned(),
                    Some(Drawing::Failed(why)) => format!("failed: {why}"),
                    None => "waiting".to_owned(),
                },
                "asks": asks && !drawn,
                "copy": if s.just_copied(block) { "Copied" } else { "Copy" },
            });
            // Its middle in the window, for a script to point at it: its
            // toolbar only shows while the pointer's over it.
            if let Some(card) = s.card_bounds.get(&block.id).and_then(|c| c.get()) {
                item["at"] = json!({
                    "x": f32::from(card.center().x).round(),
                    "y": f32::from(card.center().y).round(),
                });
            }
            if let Some(Drawing::Drawn { width, height, .. }) = state {
                let view = s.view(&block.id);
                let natural = (*width, *height);
                let target_w = view.target_width(
                    block.kind,
                    natural,
                    style::MAX_CONTENT_WIDTH,
                    style::MAX_WIDE_WIDTH,
                );
                let vp_h =
                    view.viewport_height(block.kind, natural, target_w, style::MAX_CONTENT_WIDTH);
                item["size"] = json!(format!("{}x{}", width.round(), height.round()));
                item["zoom"] = json!(view.zoom_percent());
                item["wide"] = json!(view.is_wide(
                    block.kind,
                    natural,
                    style::MAX_CONTENT_WIDTH,
                    style::MAX_WIDE_WIDTH,
                ));
                item["boxWidth"] = json!(target_w.round() as u32);
                item["boxHeight"] = json!(vp_h.round() as u32);
            }
            item
        })
        .collect();
    Some(json!(out))
}

/// The full-size windows open, for the dump's `richWindows`.
pub(crate) fn windows_dump(cx: &App) -> Value {
    let Some(store) = store(cx) else {
        return json!([]);
    };
    let ids: Vec<&String> = store.read(cx).windows.keys().collect();
    json!(ids)
}

/// A transcript's watch on the boxes' store and the runtime: it's a cached
/// view, so it only draws again when told.
pub(crate) fn watch(cx: &mut Context<crate::thread::ThreadPane>) -> Vec<Subscription> {
    let mut subs = Vec::new();
    if let Some(store) = store(cx) {
        subs.push(cx.observe(&store, |pane, _, cx| pane.rich_changed(cx)));
    }
    if let Some(runtime) = web_runtime::runtime(cx) {
        subs.push(cx.observe(&runtime, |pane, _, cx| pane.rich_changed(cx)));
    }
    subs
}

/// Every reply's boxes measured again: a drawing landing, or the switch,
/// changes how tall its row is.
impl crate::thread::ThreadPane {
    pub(crate) fn rich_changed(&mut self, cx: &mut Context<Self>) {
        let rows: Vec<usize> = self
            .feed
            .model()
            .rows()
            .iter()
            .enumerate()
            .filter(|(_, row)| matches!(&row.content, threadbear_core::reducer::RowContent::Assistant(item) if rich::may_hold_rich(&item.text)))
            .map(|(i, _)| i)
            .collect();
        if rows.is_empty() {
            return;
        }
        self.scroller.update(cx, |s, cx| {
            for i in rows {
                s.remeasure_items(i..i + 1, cx);
            }
        });
        cx.notify();
    }
}
