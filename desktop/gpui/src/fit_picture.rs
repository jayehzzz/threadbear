// Every picture a thread can put in front of this app without a click (a
// transcript's tiles and inline pictures, another Mac's, the viewer, the
// files pane, a review, a patch's picture, a project's icon) is decoded
// within one budget. A thread's pictures are its agent's, a cloned repo's or
// another runner's word, and GPUI's own loaders decoded whatever they were
// handed to full-size RGBA and kept every GIF frame, for as long as the app
// ran: a 16,384-square greyscale PNG of a few hundred KB was 1 GiB decoded,
// and a GIF of a thousand tiny frames several GiB (Daybreak 170, 23 Nov 2026).
//
// What one picture may cost is GPUI's `image_budget` (our patch in
// desktop/vendor/gpui-pre): its size read from its header first, at most
// 64 million pixels decoded and 32 million kept, a moving one at most 600
// frames and 256 MB, else its first frame still, an SVG at most 16 million
// pixels without its `<image>`s. GPUI's own decoders use it too, so a
// picture drawn any other way is held to the same.
//
// What they may cost together is the books here. Pixels live only in the
// books, never with whoever shows them (the viewer, the pane and a patch's
// panel keep the file's bytes and draw through `bytes_source`), so the books
// can always make room: every decode reserves what it may hold at its peak
// before it starts and waits when the books are full; what's kept is
// charged at its real size; and to make room, every window is drawn again
// and the pictures it didn't draw go, least recently drawn first, out of
// the GPU's atlas too. Pictures on screen stay, and the decode waits for
// them to scroll away. Bytes read whole but not yet reserved for (a file,
// another Mac's answer) are held to WAITING_BYTES apiece for this Mac's
// and other Macs', and SVGs waiting their drawing turn to four of the
// biggest (`Reads`), so a few big ones waiting don't hold up small ones. A
// file is opened only once there's room for it.

use gpui_kit::image_budget::{self, DecodeLimits, DecodeRefused};
use gpui_kit::{
    App, AsyncApp, Global, Image, ImageCacheError, ImageSource, RenderImage, SvgRenderer,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// What one picture may cost (GPUI's `image_budget`).
pub(crate) const LIMITS: DecodeLimits = DecodeLimits::DEFAULT;

/// Everything decoded and kept at once, decodes under way included.
pub(crate) const BUDGET_BYTES: u64 = 1024 * 1024 * 1024;

/// Bytes read whole and waiting for their reservation, for this Mac's
/// pictures and for other Macs', each.
const WAITING_BYTES: u64 = 256 * 1024 * 1024;

/// The biggest picture file read (as `markdown::PICTURE_MAX_BYTES`).
pub(crate) const FILE_MAX_BYTES: u64 = 50 * 1024 * 1024;

/// How often a waiting decode has every window drawn again to see which
/// pictures are still on screen.
const LOOK_AGAIN: Duration = Duration::from_secs(2);

/// Tries at a picture that couldn't be read (a file being written, a lock
/// on Windows), a little later each time, before it's left as it is.
const TRIES: u32 = 6;

/// Why a picture isn't drawn.
pub(crate) type Refused = DecodeRefused;

/// A picture ready to keep: its pixels, its own size and what it costs.
pub(crate) struct Ready {
    pub image: Arc<RenderImage>,
    pub source: (u32, u32),
    pub cost: u64,
}

/// The books: bytes reserved by decodes under way and kept by pictures
/// decoded, against one limit.
pub(crate) struct Books {
    limit: u64,
    used: u64,
    kept: HashMap<String, Kept>,
    /// The most a decode asked for and didn't get since the last clear-out.
    wanted: u64,
    /// When every window was last asked to draw again for a clear-out.
    looked: Option<Instant>,
    /// What's kept, of `used`; the rest is decodes under way.
    kept_bytes: u64,
    /// The last clear-out found nothing it could drop and nothing under way
    /// that would give bytes back: what's waiting won't fit until pictures
    /// go out of sight, so it's refused as Busy and tried later.
    stuck: bool,
    /// Bytes read whole and waiting, by `Reads`.
    waiting: [u64; 3],
    /// Clear-outs started (each `LookAgain`), so a wait gives up as Busy
    /// only on one that looked at the screen after it began waiting:
    /// `stuck` from before is about pictures since scrolled away.
    cleared: u64,
    /// Which clear-out `stuck` comes from.
    stuck_from: u64,
    /// What's held for pictures a browser has (`Held`), of `used`: like
    /// what's kept, not given back by any decode finishing, but never
    /// dropped to make room.
    held_bytes: u64,
}

struct Kept {
    image: Arc<RenderImage>,
    source: (u32, u32),
    cost: u64,
    drawn: Instant,
}

/// What a clear-out wants done on the main thread.
pub(crate) enum ClearOut {
    Nothing,
    /// Draw every window again, so the pictures on screen say so.
    LookAgain,
    /// These went: out of the atlas with them.
    Gone(Vec<Arc<RenderImage>>),
}

impl Books {
    pub(crate) fn new(limit: u64) -> Self {
        Books {
            limit,
            used: 0,
            kept: HashMap::new(),
            wanted: 0,
            looked: None,
            kept_bytes: 0,
            stuck: false,
            waiting: [0; 3],
            cleared: 0,
            stuck_from: 0,
            held_bytes: 0,
        }
    }

    pub(crate) fn used(&self) -> u64 {
        self.used
    }

    /// Takes `bytes` when they fit. When not, notes what's wanted, for
    /// `clear_out`. More than the whole budget never fits.
    pub(crate) fn try_reserve(&mut self, bytes: u64) -> Result<bool, Refused> {
        if bytes > self.limit {
            return Err(Refused::TooBig);
        }
        if self.used.saturating_add(bytes) <= self.limit {
            self.used += bytes;
            Ok(true)
        } else {
            self.wanted = self.wanted.max(bytes);
            wake_janitor();
            Ok(false)
        }
    }

    /// Nothing waits for room and nothing's over the limit: the janitor
    /// has nothing to do until a decode is refused room.
    pub(crate) fn idle(&self) -> bool {
        self.wanted == 0 && self.used <= self.limit
    }

    pub(crate) fn release(&mut self, bytes: u64) {
        self.used = self.used.saturating_sub(bytes);
        if bytes > 0 {
            self.stuck = false;
        }
    }

    /// Whether a decode that started waiting at clear-out `since` should
    /// give up for now: one since found nothing it could drop (`stuck`).
    pub(crate) fn stuck(&self, since: u64) -> bool {
        self.stuck && self.stuck_from > since
    }

    /// How many clear-outs have been done, for `stuck`.
    pub(crate) fn cleared(&self) -> u64 {
        self.cleared
    }

    /// Keeps a picture under `key` in place of the `reserved` bytes its
    /// decode took, charged at what it really costs. Hands back the
    /// picture it replaces, to come out of the atlas.
    pub(crate) fn keep(
        &mut self,
        key: String,
        ready: Ready,
        reserved: u64,
        now: Instant,
    ) -> Option<Arc<RenderImage>> {
        self.release(reserved);
        let old = self.forget(&key);
        self.used = self.used.saturating_add(ready.cost);
        if self.used > self.limit {
            wake_janitor();
        }
        self.kept_bytes = self.kept_bytes.saturating_add(ready.cost);
        self.kept.insert(
            key,
            Kept {
                image: ready.image,
                source: ready.source,
                cost: ready.cost,
                drawn: now,
            },
        );
        old
    }

    /// A kept picture and its own size, marked as drawn just now.
    pub(crate) fn drawn(
        &mut self,
        key: &str,
        now: Instant,
    ) -> Option<(Arc<RenderImage>, (u32, u32))> {
        let kept = self.kept.get_mut(key)?;
        kept.drawn = now;
        Some((kept.image.clone(), kept.source))
    }

    pub(crate) fn forget(&mut self, key: &str) -> Option<Arc<RenderImage>> {
        let kept = self.kept.remove(key)?;
        self.release(kept.cost);
        self.kept_bytes = self.kept_bytes.saturating_sub(kept.cost);
        Some(kept.image)
    }

    /// Making room for a waiting decode, in two steps: first every window
    /// is drawn again (`LookAgain`), then, at least `settle` later, the
    /// pictures not drawn since go, least recently drawn first, until what
    /// it wants fits. One drawn since is on screen and stays.
    pub(crate) fn clear_out(&mut self, now: Instant, settle: Duration) -> ClearOut {
        if self.wanted == 0 && self.used <= self.limit {
            return ClearOut::Nothing;
        }
        let Some(looked) = self.looked else {
            self.looked = Some(now);
            self.cleared += 1;
            return ClearOut::LookAgain;
        };
        if now.saturating_duration_since(looked) < settle {
            return ClearOut::Nothing;
        }
        let wanted = std::mem::take(&mut self.wanted);
        self.looked = None;
        let mut unseen: Vec<(Instant, String)> = self
            .kept
            .iter()
            .filter(|(_, k)| k.drawn < looked)
            .map(|(key, k)| (k.drawn, key.clone()))
            .collect();
        unseen.sort();
        let mut gone = Vec::new();
        for (_, key) in unseen {
            if self.used.saturating_add(wanted) <= self.limit {
                break;
            }
            gone.extend(self.forget(&key));
        }
        // Still no room, and no decode under way to give any back.
        self.stuck = self.used.saturating_add(wanted) > self.limit
            && self.used <= self.kept_bytes.saturating_add(self.held_bytes);
        self.stuck_from = self.cleared;
        ClearOut::Gone(gone)
    }

    fn try_wait(&mut self, reads: Reads, bytes: u64) -> bool {
        let held = &mut self.waiting[reads as usize];
        if held.saturating_add(bytes) <= reads.most() {
            *held += bytes;
            true
        } else {
            false
        }
    }

    fn stop_waiting(&mut self, reads: Reads, bytes: u64) {
        let held = &mut self.waiting[reads as usize];
        *held = held.saturating_sub(bytes);
    }
}

/// The app's books.
pub(crate) type Ledger = &'static Mutex<Books>;
static BOOKS: LazyLock<Mutex<Books>> = LazyLock::new(|| Mutex::new(Books::new(BUDGET_BYTES)));

fn books() -> std::sync::MutexGuard<'static, Books> {
    open(&BOOKS)
}

fn open(ledger: Ledger) -> std::sync::MutexGuard<'static, Books> {
    ledger.lock().unwrap_or_else(|e| e.into_inner())
}

/// Bytes taken in the books, given back when dropped (a decode refused,
/// or its task gone).
struct Lease {
    bytes: u64,
    ledger: Ledger,
}

impl Lease {
    fn new(bytes: u64) -> Lease {
        Lease {
            bytes,
            ledger: &BOOKS,
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        open(self.ledger).release(self.bytes);
    }
}

/// Whose pictures are read.
#[derive(Clone, Copy)]
pub(crate) enum Reads {
    /// Files on this Mac, and bytes in hand.
    Here = 0,
    /// Another Mac's, asked of the runner.
    Remote = 1,
    /// An SVG waiting for its drawing turn (svg_worker.rs draws one at a
    /// time, for up to 10 s each): its bytes move here from `Here` the
    /// moment it's known to be one, so a queue of a repo's icons can't hold
    /// up the pictures behind them (Gemini, rounds 10 and 11).
    Svg = 2,
}

impl Reads {
    /// The most bytes waiting at once: SVGs have room for four of the
    /// biggest, as they're drawn one at a time.
    pub(crate) const fn most(self) -> u64 {
        match self {
            Reads::Svg => 4 * image_budget::SVG_MAX_BYTES as u64,
            Reads::Here | Reads::Remote => WAITING_BYTES,
        }
    }
}

/// What a runner's answer of at most `most` bytes holds at once: the bytes
/// as base64 in the answer, and decoded (Gemini, Daybreak 170 round 11).
pub(crate) const fn answer_bytes(most: u64) -> u64 {
    most.div_ceil(3) * 4 + most + 1024 * 1024
}

/// Room for a picture's bytes, read whole, until it's reserved for.
pub(crate) struct Reader {
    reads: Reads,
    bytes: u64,
}

impl Drop for Reader {
    fn drop(&mut self) {
        books().stop_waiting(self.reads, self.bytes);
    }
}

impl Reader {
    /// The same bytes waiting in `reads`' room instead, if there's room
    /// there now; None, and this let go, if not.
    pub(crate) fn move_to(self, reads: Reads) -> Option<Reader> {
        let bytes = self.bytes;
        let moved = books().try_wait(reads, bytes);
        drop(self);
        moved.then_some(Reader { reads, bytes })
    }

    /// Down to what was really read.
    pub(crate) fn read(&mut self, bytes: u64) {
        let less = self.bytes.saturating_sub(bytes);
        books().stop_waiting(self.reads, less);
        self.bytes -= less;
    }
}

/// Room for `bytes` read whole, waiting for it.
pub(crate) async fn reader(reads: Reads, bytes: u64, cx: &mut AsyncApp) -> Reader {
    let bytes = bytes.min(reads.most());
    loop {
        if books().try_wait(reads, bytes) {
            return Reader { reads, bytes };
        }
        cx.background_executor()
            .timer(Duration::from_millis(100))
            .await;
    }
}

/// Bytes reserved in the books, waiting while they're full (the janitor
/// makes room from pictures that aren't on screen), or Busy when nothing
/// can go.
async fn reserve(bytes: u64, cx: &mut AsyncApp) -> Result<Lease, Refused> {
    cx.update(start_janitor);
    let since = books().cleared();
    loop {
        {
            let mut books = books();
            if books.try_reserve(bytes)? {
                return Ok(Lease::new(bytes));
            }
            if books.stuck(since) {
                return Err(Refused::Busy);
            }
        }
        cx.background_executor()
            .timer(Duration::from_millis(250))
            .await;
    }
}

/// Started once: while a decode waits for room, makes it (`clear_out`).
#[derive(Default)]
struct Janitor(bool);
impl Global for Janitor {}

pub(crate) fn start_janitor(cx: &mut App) {
    if std::mem::replace(&mut cx.default_global::<Janitor>().0, true) {
        return;
    }
    let (tx, mut rx) = futures::channel::mpsc::unbounded::<()>();
    let _ = JANITOR_WAKE.set(tx);
    cx.spawn(async move |cx| loop {
        // With nothing waiting for room it sleeps until a decode is refused
        // (`wake_janitor`), rather than waking an idle app twice a second. A
        // refusal between the look and the wait is already in the channel.
        if books().idle() && futures::StreamExt::next(&mut rx).await.is_none() {
            break;
        }
        while rx.try_recv().is_ok() {}
        cx.background_executor()
            .timer(Duration::from_millis(500))
            .await;
        cx.update(clear_out);
    })
    .detach();
}

/// The janitor's wake-up, once it's started (`start_janitor`).
static JANITOR_WAKE: std::sync::OnceLock<futures::channel::mpsc::UnboundedSender<()>> =
    std::sync::OnceLock::new();

/// A decode was refused room, or kept pictures went over the limit: the
/// janitor looks again (it may be asleep, with nothing to do).
fn wake_janitor() {
    if let Some(tx) = JANITOR_WAKE.get() {
        let _ = tx.unbounded_send(());
    }
}

fn clear_out(cx: &mut App) {
    let step = books().clear_out(Instant::now(), LOOK_AGAIN);
    match step {
        ClearOut::Nothing => {}
        ClearOut::LookAgain => cx.refresh_windows(),
        ClearOut::Gone(gone) => {
            for image in gone {
                cx.drop_image(image, None);
            }
        }
    }
}

/// A kept picture and its own size, marked as drawn.
pub(crate) fn drawn(key: &str) -> Option<(Arc<RenderImage>, (u32, u32))> {
    books().drawn(key, Instant::now())
}

/// A picture's bytes, as `decode_kept` takes them.
pub(crate) type Bytes = Arc<dyn AsRef<[u8]> + Send + Sync>;

/// What decoding `bytes` may hold at its peak.
fn peak(bytes: &[u8]) -> u64 {
    let len = bytes.len() as u64;
    if image_budget::is_svg(bytes) {
        // Drawn in a process of its own (svg_worker.rs): all it may take,
        // that process's own start, and the copies here of what it's sent
        // and sends back.
        crate::svg_worker::held_for(len)
    } else {
        let size = image_budget::size_of(bytes);
        image_budget::peak_bytes(len, size, image_budget::may_move(bytes), &LIMITS)
    }
}

static SVG_TURN: futures::lock::Mutex<()> = futures::lock::Mutex::new(());

/// Stage a private PNG for the usual media.import. Keep the lease and the
/// staged file owned even if the composer stops waiting during the draw.
pub(crate) async fn svg_attachment(
    path: PathBuf,
    cx: &mut AsyncApp,
) -> Result<crate::composer_media::PreparedPictures, String> {
    // A slow source mustn't hold up unrelated drawings.
    let max = image_budget::SVG_MAX_BYTES as u64;
    let room = reader(Reads::Here, max, cx).await;
    let (bytes, mut room) = cx
        .background_executor()
        .spawn(async move {
            let (file, len) = open_file(&path).ok()?;
            if len > max {
                return None;
            }
            Some((read_file(file, len).ok()?, room))
        })
        .await
        .ok_or_else(|| {
            "Can't read this SVG preview. You can still send the file path.".to_owned()
        })?;
    room.read(bytes.len() as u64);
    let room = room.move_to(Reads::Svg).ok_or_else(|| {
        "Too many SVG previews waiting. You can still send the file path.".to_owned()
    })?;
    let turn = SVG_TURN.lock().await;
    let lease = reserve(crate::svg_worker::held_for(bytes.len() as u64), cx)
        .await
        .map_err(|_| "Not enough room for an SVG preview".to_owned())?;
    drop(room);
    cx.background_executor()
        .spawn(async move {
            let _turn = turn;
            let _lease = lease;
            let png = crate::svg_worker::preview(&bytes)?;
            let staged = crate::composer::stage_private(
                &crate::composer::paste_base(),
                "preview.png",
                &png,
            )?;
            Some(crate::composer_media::PreparedPictures {
                paths: vec![staged],
            })
        })
        .await
        .ok_or_else(|| {
            "This SVG preview is unavailable. You can still send the file path.".to_owned()
        })
}

/// A raster picture decoded within `image_budget`'s limits, or an SVG
/// drawn within them. With `fit`, a raster one is shrunk to at most that
/// many pixels a side by averaging, as a small icon is drawn: the GPU
/// samples a picture without mipmaps, so a 256 px icon drawn at 44 px
/// skipped most of its pixels and came out jagged.
fn decode(bytes: &[u8], renderer: &SvgRenderer, fit: Option<u32>) -> Result<Ready, Refused> {
    if image_budget::is_svg(bytes) {
        let (image, cost) = image_budget::render_svg(bytes, renderer)?;
        let size = image.size(0);
        let source = (size.width.0.max(0) as u32, size.height.0.max(0) as u32);
        return Ok(Ready {
            image,
            source,
            cost,
        });
    }
    let decoded = image_budget::decode(bytes, &fit_limits(fit))?;
    let cost = decoded.cost();
    Ok(Ready {
        source: decoded.source,
        image: Arc::new(RenderImage::new(decoded.frames)),
        cost,
    })
}

/// `LIMITS`, kept to `fit` pixels a side when there is one.
fn fit_limits(fit: Option<u32>) -> DecodeLimits {
    match fit {
        Some(side) => {
            let side = side.clamp(1, LIMITS.max_side);
            DecodeLimits {
                max_side: side,
                shown_pixels: u64::from(side) * u64::from(side),
                ..LIMITS
            }
        }
        None => LIMITS,
    }
}

/// Decodes `bytes` off the main thread within the budget and keeps it
/// under `key`, a raster one shrunk to `fit` pixels a side when given. `reader` is the room the bytes were read into, given back
/// once they're reserved for.
pub(crate) async fn decode_kept(
    key: String,
    bytes: Bytes,
    svg: bool,
    fit: Option<u32>,
    reader: Reader,
    cx: &mut AsyncApp,
) -> Result<(), Refused> {
    if !svg && image_budget::is_svg((*bytes).as_ref()) {
        return Err(Refused::Unreadable(
            "It isn't a picture this app can show here.".into(),
        ));
    }
    // An SVG is drawn one at a time (svg_worker.rs), so one waits for its
    // turn before it takes the room its drawing needs, not while holding it,
    // and waits in room of its own: none there now, and it's tried later.
    let (_turn, reader) = if image_budget::is_svg((*bytes).as_ref()) {
        let reader = reader.move_to(Reads::Svg).ok_or(Refused::Busy)?;
        (Some(SVG_TURN.lock().await), reader)
    } else {
        (None, reader)
    };
    let measured = bytes.clone();
    let need = cx
        .background_executor()
        .spawn(async move { peak((*measured).as_ref()) })
        .await;
    let mut lease = reserve(need, cx).await?;
    // Reserved for now, encoded bytes included.
    drop(reader);
    let renderer = cx.update(|cx| cx.svg_renderer());
    let ready = cx
        .background_executor()
        .spawn(async move { decode((*bytes).as_ref(), &renderer, fit) })
        .await?;
    cx.update(|cx| {
        let reserved = std::mem::take(&mut lease.bytes);
        let old = books().keep(key, ready, reserved, Instant::now());
        if let Some(old) = old {
            cx.drop_image(old, None);
        }
    });
    Ok(())
}

/// Where a budgeted picture's bytes come from.
#[derive(Clone)]
enum Origin {
    /// A file on this Mac, read under the path guard; an SVG drawn only
    /// when `svg` (a project's icon, not a transcript's picture); a raster
    /// one shrunk to `fit` pixels a side when given (an icon's drawn size).
    File {
        path: PathBuf,
        svg: bool,
        fit: Option<u32>,
    },
    /// Bytes in hand (the viewer's, the pane's, a patch's); an SVG drawn
    /// only when `svg` (a file the viewer or the pane opened), so a panel
    /// or a thumbnail that changes every few seconds can't keep starting
    /// SVG drawing processes (svg_worker.rs).
    Bytes { image: Arc<Image>, svg: bool },
    /// A raster picture on GitHub, fetched over the public internet only
    /// (`web_source`).
    Web { url: String },
}

/// Budgeted pictures being read, or refused, by key.
#[derive(Default)]
struct Loads(HashMap<String, Load>);
impl Global for Loads {}

enum Load {
    Loading,
    Failed {
        refused: Refused,
        /// When it's tried again; never once TRIES have gone.
        again: Option<Instant>,
        tries: u32,
    },
}

/// A picture file of this Mac's, drawn through the books. `stamp` tells one
/// version of the file from the next (its size and time, where they're
/// cheap to read), so a file written again is read again.
pub(crate) fn file_source(path: PathBuf, stamp: String) -> ImageSource {
    let key = format!("file\n{}\n{stamp}", path.to_string_lossy());
    let origin = Origin::File {
        path,
        svg: false,
        fit: None,
    };
    ImageSource::Custom(Arc::new(move |_window, cx| budgeted(&key, &origin, cx)))
}

/// The biggest picture fetched from the web (GitHub's own limit for a
/// picture dropped into a comment is 10 MB).
const WEB_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// A raster picture at `url`, fetched once through the public-only resolver
/// (composer_url.rs, so no redirect can reach this Mac or its network) and
/// drawn through the books. Only for an address the caller has already
/// checked is one to fetch (`pr_pictures::picture_url`).
pub(crate) fn web_source(url: String) -> ImageSource {
    let key = format!("web\n{url}");
    let origin = Origin::Web { url };
    ImageSource::Custom(Arc::new(move |_window, cx| budgeted(&key, &origin, cx)))
}

fn fetch_picture(url: &str) -> Result<Vec<u8>, Refused> {
    let unreadable = |e: &dyn std::fmt::Display| Refused::Unreadable(e.to_string());
    // composer_url's address check is the Mac's (its interface list);
    // elsewhere every hop is still one of GitHub's hosts (below).
    #[cfg(target_os = "macos")]
    let agent = {
        let resolver: crate::composer_url::PublicResolver = Default::default();
        crate::composer_url::agent(resolver)
    };
    #[cfg(not(target_os = "macos"))]
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .proxy(None)
        .timeout_global(Some(std::time::Duration::from_secs(30)))
        .build()
        .into();
    // Redirects followed here, so each hop is held to GitHub's picture
    // addresses as the first was (github.com/<repo>/raw goes on to
    // raw.githubusercontent.com, a dropped-in picture to
    // private-user-images), not to wherever a hop points.
    let mut at = url.to_owned();
    for _ in 0..=5 {
        let mut response = agent
            .get(&at)
            .config()
            .max_redirects(0)
            .build()
            .header("Accept", "image/*")
            .call()
            .map_err(|e| match e {
                // Gone, or private (a private repo's file asked for with no
                // login): asking again won't change it, so it isn't retried.
                ureq::Error::StatusCode(code)
                    if (400..500).contains(&code) && code != 408 && code != 429 =>
                {
                    Refused::TooBig
                }
                e => unreadable(&e),
            })?;
        if response.status().is_redirection() {
            // A refusal here won't change, so it's never tried again (TooBig).
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or(Refused::TooBig)?;
            // One on the same host may be a path alone (a renamed repo).
            let location = match location.strip_prefix('/') {
                Some(rest) if !rest.starts_with('/') => {
                    let host = at["https://".len()..].split('/').next().unwrap_or("");
                    format!("https://{host}/{rest}")
                }
                _ => location.to_owned(),
            };
            at = threadbear_core::pr_pictures::picture_url(&location).ok_or(Refused::TooBig)?;
            continue;
        }
        // A raster picture by its type before any of it is read: a video
        // dropped into a comment or an SVG badge (never drawn here) isn't
        // fetched whole.
        let kind = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !kind.starts_with("image/") || kind.starts_with("image/svg") {
            return Err(Refused::TooBig);
        }
        return response
            .body_mut()
            .with_config()
            .limit(WEB_MAX_BYTES)
            .read_to_vec()
            .map_err(|e| match e {
                ureq::Error::BodyExceedsLimit(_) => Refused::TooBig,
                e => unreadable(&e),
            });
    }
    Err(Refused::TooBig)
}

/// Web pictures fetched at once, so a PR with hundreds of them asks GitHub
/// for a few at a time and leaves the read room to this Mac's pictures.
const WEB_FETCHES_AT_ONCE: usize = 4;

/// The fetches running, and those waiting for one to finish, first come
/// first served: any free turn goes to the next, so one slow picture holds
/// up none of the rest while others are free (Opus, third review round).
struct WebTurns {
    busy: usize,
    waiting: std::collections::VecDeque<futures::channel::oneshot::Sender<()>>,
}

static WEB_TURNS: Mutex<WebTurns> = Mutex::new(WebTurns {
    busy: 0,
    waiting: std::collections::VecDeque::new(),
});

fn web_turns() -> std::sync::MutexGuard<'static, WebTurns> {
    WEB_TURNS.lock().unwrap_or_else(|e| e.into_inner())
}

/// A fetch's turn, handed to the next waiting one when dropped.
struct WebTurn;

impl WebTurn {
    async fn take() -> WebTurn {
        let rx = {
            let mut turns = web_turns();
            if turns.busy < WEB_FETCHES_AT_ONCE {
                turns.busy += 1;
                return WebTurn;
            }
            let (tx, rx) = futures::channel::oneshot::channel();
            turns.waiting.push_back(tx);
            rx
        };
        let mut waiting = Waiting(Some(rx));
        let given = match waiting.0.as_mut() {
            Some(rx) => rx.await.is_ok(),
            None => false,
        };
        waiting.0 = None;
        if given {
            WebTurn
        } else {
            // Never happens: a sender is only dropped by sending. Wait as
            // a newcomer would rather than run beyond the limit.
            Box::pin(WebTurn::take()).await
        }
    }
}

impl Drop for WebTurn {
    fn drop(&mut self) {
        let mut turns = web_turns();
        while let Some(next) = turns.waiting.pop_front() {
            if next.send(()).is_ok() {
                return;
            }
        }
        turns.busy -= 1;
    }
}

/// A turn being waited for. Dropped with the wait (its task gone) after a
/// turn was sent to it, it hands that turn on rather than losing it.
struct Waiting(Option<futures::channel::oneshot::Receiver<()>>);

impl Drop for Waiting {
    fn drop(&mut self) {
        if let Some(mut rx) = self.0.take() {
            rx.close();
            if let Ok(Some(())) = rx.try_recv() {
                drop(WebTurn);
            }
        }
    }
}

/// A raster picture's bytes, drawn through the books.
pub(crate) fn bytes_source(image: Arc<Image>) -> ImageSource {
    let key = format!("bytes\n{}", image.id());
    let origin = Origin::Bytes { image, svg: false };
    ImageSource::Custom(Arc::new(move |_window, cx| budgeted(&key, &origin, cx)))
}

/// A file's bytes the viewer or the Files pane opened, a raster picture or
/// an SVG, drawn through the books.
pub(crate) fn file_bytes_source(image: Arc<Image>) -> ImageSource {
    // Not `bytes_source`'s key: what one may draw, the other mayn't.
    let key = format!("svg bytes\n{}", image.id());
    let origin = Origin::Bytes { image, svg: true };
    ImageSource::Custom(Arc::new(move |_window, cx| budgeted(&key, &origin, cx)))
}

/// What `bytes_source` draws, for a custom source that has the bytes only
/// once its own asset has loaded (a media card's thumbnail).
pub(crate) fn draw_bytes(
    image: &Arc<Image>,
    cx: &mut App,
) -> Option<Result<Arc<RenderImage>, ImageCacheError>> {
    let key = format!("bytes\n{}", image.id());
    let origin = Origin::Bytes {
        image: image.clone(),
        svg: false,
    };
    budgeted(&key, &origin, cx)
}

/// A project's icon or a recipe's header, a picture file a repo or an
/// agent can name, a raster one or an SVG: through the books, read under
/// the path guard, as a thread's pictures are. `side` is the size it's
/// drawn at, in points, when it's known: a raster one is then shrunk to
/// that many of the window's pixels before the GPU gets it (`decode`).
pub(crate) fn icon_source(path: &str, side: Option<f32>) -> ImageSource {
    let path = PathBuf::from(path);
    // The size ahead of the stamp: a key ending in a newline has none.
    let rest = format!("{}\n{}", path.to_string_lossy(), stamp_of(&path));
    ImageSource::Custom(Arc::new(move |window, cx| {
        let fit = side.map(|side| icon_pixels(side, window.scale_factor()));
        let key = match fit {
            Some(fit) => format!("icon {fit}\n{rest}"),
            None => format!("icon\n{rest}"),
        };
        let origin = Origin::File {
            path: path.clone(),
            svg: true,
            fit,
        };
        budgeted(&key, &origin, cx)
    }))
}

/// The pixels an icon `side` points across takes at `scale`.
pub(crate) fn icon_pixels(side: f32, scale: f32) -> u32 {
    (side * scale).ceil().clamp(1., LIMITS.max_side as f32) as u32
}

/// A file's size and time, for its key, looked at most every few seconds
/// (icons are drawn every frame; the guarded look walks the path).
fn stamp_of(path: &Path) -> String {
    type Seen = HashMap<PathBuf, (Instant, String)>;
    static SEEN: LazyLock<Mutex<Seen>> = LazyLock::new(Default::default);
    let now = Instant::now();
    let mut seen = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, stamp)) = seen.get(path) {
        if now.saturating_duration_since(*at) < Duration::from_secs(3) {
            return stamp.clone();
        }
    }
    let stamp = threadbear_core::open_policy::local_metadata(path)
        .ok()
        .map(|meta| format!("{} {:?}", meta.len(), meta.modified().ok()))
        .unwrap_or_default();
    if seen.len() > 2000 {
        seen.clear();
    }
    seen.insert(path.to_owned(), (now, stamp.clone()));
    stamp
}

/// A regular file (a link followed to what it names, never a device) of
/// at most FILE_MAX_BYTES, opened under the path guard, and its length.
/// One bigger is too big, not unreadable, so it isn't read again.
fn open_file(path: &Path) -> Result<(std::fs::File, u64), Refused> {
    let unreadable = |e: std::io::Error| Refused::Unreadable(e.to_string());
    let file = threadbear_core::open_policy::local_open(path).map_err(unreadable)?;
    let meta = file.metadata().map_err(unreadable)?;
    if !meta.is_file() {
        return Err(Refused::Unreadable("Not a picture file".into()));
    }
    if meta.len() > FILE_MAX_BYTES {
        return Err(Refused::TooBig);
    }
    Ok((file, meta.len()))
}

/// A picture file's length, from a look at it, without opening it: what
/// `open_file` would say of it.
fn file_len(path: &Path) -> Result<u64, Refused> {
    let meta = threadbear_core::open_policy::local_metadata(path)
        .map_err(|e| Refused::Unreadable(e.to_string()))?;
    if !meta.is_file() {
        return Err(Refused::Unreadable("Not a picture file".into()));
    }
    if meta.len() > FILE_MAX_BYTES {
        return Err(Refused::TooBig);
    }
    Ok(meta.len())
}

/// At most `len` bytes of an open file: what was made room for.
fn read_file(file: std::fs::File, len: u64) -> Result<Vec<u8>, Refused> {
    use std::io::Read as _;
    let mut bytes = Vec::new();
    file.take(len)
        .read_to_end(&mut bytes)
        .map_err(|e| Refused::Unreadable(e.to_string()))?;
    Ok(bytes)
}

fn budgeted(
    key: &str,
    origin: &Origin,
    cx: &mut App,
) -> Option<Result<Arc<RenderImage>, ImageCacheError>> {
    if let Some((image, _)) = drawn(key) {
        return Some(Ok(image));
    }
    let tries = match cx.default_global::<Loads>().0.get(key) {
        Some(Load::Loading) => return None,
        Some(Load::Failed {
            refused,
            again,
            tries,
        }) => {
            if again.is_none_or(|at| Instant::now() < at) {
                return Some(Err(std::io::Error::other(refused.to_string()).into()));
            }
            *tries
        }
        None => 0,
    };
    let loads = &mut cx.default_global::<Loads>().0;
    if loads.len() > 5000 {
        loads.retain(|_, s| matches!(s, Load::Loading));
    }
    loads.insert(key.to_owned(), Load::Loading);
    // A key with no stamp (Windows, where looking at the file each frame
    // costs too much) may be a file written again since: always tried again.
    let stamped = !key.ends_with('\n');
    let (key, origin) = (key.to_owned(), origin.clone());
    let svg = matches!(
        origin,
        Origin::File { svg: true, .. } | Origin::Bytes { svg: true, .. }
    );
    cx.spawn(async move |cx| {
        let done = match origin {
            Origin::File { path, fit, .. } => {
                // Its size first, then room for it, and only then is it
                // opened: one held open while it waited its turn was a
                // descriptor, and hundreds waiting ran the app out of them
                // (Gemini, round 11).
                let look = path.clone();
                let sized = cx
                    .background_executor()
                    .spawn(async move { file_len(&look) })
                    .await;
                match sized {
                    Ok(len) => {
                        let room = reader(Reads::Here, len, cx).await;
                        let read = cx
                            .background_executor()
                            .spawn(async move {
                                open_file(&path).and_then(|(file, _)| read_file(file, len))
                            })
                            .await;
                        match read {
                            Ok(bytes) => {
                                // Down to what was read, if it's shrunk since.
                                let mut room = room;
                                room.read(bytes.len() as u64);
                                decode_kept(key.clone(), Arc::new(bytes), svg, fit, room, cx).await
                            }
                            Err(refused) => Err(refused),
                        }
                    }
                    Err(refused) => Err(refused),
                }
            }
            Origin::Web { url } => {
                // Room for the most it may be before it's asked for, then
                // down to what came: a slow server holds no more than that.
                let turn = WebTurn::take().await;
                let mut room = reader(Reads::Here, WEB_MAX_BYTES, cx).await;
                let (tx, rx) = futures::channel::oneshot::channel();
                // Its own thread: ureq blocks, for up to its 30 s timeout.
                let spawned = std::thread::Builder::new()
                    .name("web picture".into())
                    .spawn(move || {
                        let _ = tx.send(fetch_picture(&url));
                    });
                let fetched = match spawned {
                    Ok(_) => rx
                        .await
                        .unwrap_or_else(|_| Err(Refused::Unreadable("Gone.".into()))),
                    Err(e) => Err(Refused::Unreadable(e.to_string())),
                };
                drop(turn);
                match fetched {
                    Ok(bytes) => {
                        room.read(bytes.len() as u64);
                        // Bytes that won't decode won't next time either:
                        // not fetched again (TooBig is never retried).
                        match decode_kept(key.clone(), Arc::new(bytes), false, None, room, cx).await
                        {
                            Err(Refused::Unreadable(_)) => Err(Refused::TooBig),
                            done => done,
                        }
                    }
                    Err(refused) => Err(refused),
                }
            }
            Origin::Bytes { image, .. } => {
                // Held only by whoever shows it while it waits its turn: if
                // they let it go (a panel's next picture), so does this.
                let weak = Arc::downgrade(&image);
                let len = image.bytes().len() as u64;
                drop(image);
                let room = reader(Reads::Here, len, cx).await;
                match weak.upgrade() {
                    Some(image) => {
                        decode_kept(key.clone(), Arc::new(Encoded(image)), svg, None, room, cx)
                            .await
                    }
                    None => Err(Refused::Unreadable("Gone.".into())),
                }
            }
        };
        cx.update(|cx| {
            let loads = &mut cx.default_global::<Loads>().0;
            match done {
                Ok(()) => {
                    loads.remove(&key);
                }
                Err(refused) => {
                    // Busy is tried again when there may be room; one that
                    // couldn't be read a little later each time (a file
                    // being written, a lock on Windows) until TRIES have
                    // gone; one too big never, for that version of it.
                    let wait = Duration::from_secs(2u64 << tries.min(5));
                    // (A key with no stamp is tried again only when it
                    // couldn't be read: one too big stays too big.)
                    let again = match refused {
                        Refused::Busy => Some(Duration::from_secs(30)),
                        Refused::Unreadable(_) if !stamped || tries + 1 < TRIES => Some(wait),
                        _ => None,
                    };
                    loads.insert(
                        key,
                        Load::Failed {
                            refused,
                            again: again.map(|wait| Instant::now() + wait),
                            tries: tries.saturating_add(1),
                        },
                    );
                    if let Some(wait) = again {
                        // Drawn again then, so the try happens without
                        // waiting for something else to redraw.
                        cx.spawn(async move |cx| {
                            cx.background_executor().timer(wait).await;
                            cx.update(|cx| cx.refresh_windows());
                        })
                        .detach();
                    }
                }
            }
            cx.refresh_windows();
        });
    })
    .detach();
    None
}

/// An `Image`'s bytes, as `decode_kept` reads them.
struct Encoded(Arc<Image>);

impl AsRef<[u8]> for Encoded {
    fn as_ref(&self) -> &[u8] {
        self.0.bytes()
    }
}

/// A turn at `decode_now`, waited for on the caller's own task before its
/// work goes to a background thread: `decode_now` holds its thread while it
/// waits for room, so each folder entry or project card that went straight
/// to the background parked a thread of the pool, and enough of them
/// starved the janitor's own timer (Gemini, Daybreak 170 round 12). Starts
/// the janitor too, as `decode_now` can't.
pub(crate) fn decode_now_turn(
    cx: &mut App,
) -> impl std::future::Future<Output = futures::lock::MutexGuard<'static, ()>> {
    static TURN: futures::lock::Mutex<()> = futures::lock::Mutex::new(());
    start_janitor(cx);
    TURN.lock()
}

/// Why `decode_now` made nothing.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Missed {
    /// No room in the books for now (pictures on screen hold it): try
    /// again later, as it may well fit then.
    Busy,
    /// It can't be read or is too big: no use trying this version again.
    Failed,
}

/// What `decode_now` decodes a picture to, from its size: at most
/// `shown_pixels` kept, and room for `made_bytes` more, the most what's
/// made from it may hold while it's made.
pub(crate) struct Plan {
    pub shown_pixels: u64,
    pub made_bytes: u64,
}

impl Plan {
    /// A small picture made from at most `shown_pixels` of it, in one copy
    /// (a thumbnail cut to its box, a backdrop's band).
    pub(crate) fn small(shown_pixels: u64) -> impl FnOnce((u32, u32)) -> Plan {
        move |_| Plan {
            shown_pixels,
            made_bytes: shown_pixels.saturating_mul(4) + (1 << 20),
        }
    }
}

/// Reads and decodes a picture there and then, its first frame only, as
/// `plan` says from its size, and hands it to `then` as RGBA: for the ones
/// made smaller still before they're shown (file thumbnails, a project's
/// backdrop, a review's cut-out). Run off the main thread, one at a time,
/// the file read inside that turn, with room in the books for the decode
/// and for what `then` makes until it's done. When there's no room it waits
/// a while, the janitor making some, and then gives up as Busy, to be
/// tried again later rather than taken as a picture it can't read.
pub(crate) fn decode_now<T>(
    read: impl FnOnce() -> Option<Vec<u8>>,
    plan: impl FnOnce((u32, u32)) -> Plan,
    then: impl FnOnce(image::RgbaImage) -> Option<T>,
) -> Result<T, Missed> {
    decode_now_within(&BOOKS, read, plan, LIMITS.max_side, |_| 0, then).map(|(made, _)| made)
}

/// `bytes` reserved in the books there and then, waiting a while for room
/// (the janitor making some) before giving up as Busy. Blocks its thread.
fn reserve_now(ledger: Ledger, bytes: u64) -> Result<Lease, Missed> {
    let mut tries = 0;
    let since = open(ledger).cleared();
    loop {
        {
            let mut books = open(ledger);
            if books.try_reserve(bytes).map_err(|_| Missed::Failed)? {
                return Ok(Lease { bytes, ledger });
            }
            // Nothing out of sight to drop: no use holding the turn.
            if books.stuck(since) {
                return Err(Missed::Busy);
            }
        }
        tries += 1;
        if tries > 40 {
            return Err(Missed::Busy);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// `decode_now` against `ledger`, kept to `max_side`, with `keep` bytes more
/// reserved in the same turn and the same reservation (so pictures waiting
/// their turn hold nothing: Codex, Daybreak 236 review) and handed back,
/// still reserved, with what `then` made.
fn decode_now_within<T>(
    ledger: Ledger,
    read: impl FnOnce() -> Option<Vec<u8>>,
    plan: impl FnOnce((u32, u32)) -> Plan,
    max_side: u32,
    keep: impl FnOnce((u32, u32)) -> u64,
    then: impl FnOnce(image::RgbaImage) -> Option<T>,
) -> Result<(T, Lease), Missed> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _turn = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    let bytes = read().ok_or(Missed::Failed)?;
    let size = image_budget::size_of(&bytes).ok_or(Missed::Failed)?;
    let plan = plan(size);
    let limits = DecodeLimits {
        shown_pixels: plan.shown_pixels.clamp(1, LIMITS.shown_pixels),
        max_side: max_side.clamp(1, LIMITS.max_side),
        frames: 1,
        ..LIMITS
    };
    let need = image_budget::peak_bytes(bytes.len() as u64, Some(size), false, &limits)
        .saturating_add(plan.made_bytes);
    let keep = keep(size);
    let mut lease = reserve_now(ledger, need.saturating_add(keep))?;
    let decoded = image_budget::decode(&bytes, &limits).map_err(|refused| match refused {
        Refused::Busy => Missed::Busy,
        _ => Missed::Failed,
    })?;
    drop(bytes);
    let frame = decoded.frames.into_iter().next().ok_or(Missed::Failed)?;
    let mut buffer = frame.into_buffer();
    for pixel in buffer.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    let made = then(buffer).ok_or(Missed::Failed)?;
    // The decode's part given back; what's kept stays.
    let done = lease.bytes.saturating_sub(keep);
    open(ledger).release(done);
    lease.bytes -= done;
    Ok((made, lease))
}

// What a browser is handed (Daybreak 236, 237, 238). WebKit's review canvas
// and Chromium's sealed and local pages decode what they're given in their
// own processes, outside the books: a review's still, a picture written into
// an agent's html, or a repo page's asset, each a few KB that could declare a
// billion pixels. So none is handed over as it came: each is decoded here,
// within `image_budget`'s limits and the books, first frame only, shrunk to
// at most BROWSER_PIXELS and BROWSER_SIDE, and handed over as a PNG made
// here; and what the browser will hold of it, decoded, stays reserved in the
// books (`Held`) for as long as the page that showed it is open.

/// The most pixels a browser is handed of one picture, as the web app's
/// `IMAGE_BUDGET.pixels` (runner/src/image-budget.ts): past a 4K screen.
pub(crate) const BROWSER_PIXELS: u64 = 16 * 1024 * 1024;
/// The longest side a browser is handed, as the web app's.
pub(crate) const BROWSER_SIDE: u32 = 8192;

/// Room in the books for a picture a browser holds, given back when dropped
/// (its page closed).
pub(crate) struct Held(Lease);

impl Drop for Held {
    fn drop(&mut self) {
        let mut books = open(self.0.ledger);
        books.held_bytes = books.held_bytes.saturating_sub(self.0.bytes);
    }
}

impl Held {
    fn new(lease: Lease) -> Held {
        let mut books = open(lease.ledger);
        books.held_bytes = books.held_bytes.saturating_add(lease.bytes);
        drop(books);
        Held(lease)
    }

    pub(crate) fn bytes(&self) -> u64 {
        self.0.bytes
    }

    /// Down to `bytes`, the rest given back.
    fn shrink_to(&mut self, bytes: u64) {
        let less = self.0.bytes.saturating_sub(bytes);
        let mut books = open(self.0.ledger);
        books.release(less);
        books.held_bytes = books.held_bytes.saturating_sub(less);
        self.0.bytes -= less;
    }
}

/// A picture made fit for a browser: a PNG of at most BROWSER_PIXELS, its
/// size, and its room in the books.
pub(crate) struct ForBrowser {
    pub png: Vec<u8>,
    pub size: (u32, u32),
    pub held: Held,
}

impl std::fmt::Debug for ForBrowser {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ForBrowser")
            .field("png", &self.png.len())
            .field("size", &self.size)
            .field("held", &self.held.bytes())
            .finish()
    }
}

/// What a browser holds of a `width` by `height` picture it's handed as a
/// PNG of `png` bytes: its pixels decoded, and the PNG.
pub(crate) fn browser_cost((width, height): (u32, u32), png: u64) -> u64 {
    u64::from(width) * u64::from(height) * 4 + png
}

/// The only way a picture reaches a browser: decoded within the books (only
/// the kinds `image_budget` reads, by their bytes; never an SVG), as
/// `decode_now`, and made a PNG of at most BROWSER_PIXELS, with what the
/// browser will hold of it kept in the books until `held` is dropped. Busy
/// when the books have no room for it now. Blocks its thread: run it off the
/// main one.
pub(crate) fn for_browser(read: impl FnOnce() -> Option<Vec<u8>>) -> Result<ForBrowser, Missed> {
    for_browser_in(&BOOKS, read)
}

/// `for_browser` against `ledger`'s books (the app's, or a test's).
pub(crate) fn for_browser_in(
    ledger: Ledger,
    read: impl FnOnce() -> Option<Vec<u8>>,
) -> Result<ForBrowser, Missed> {
    let bytes = read().ok_or(Missed::Failed)?;
    if image_budget::readable(&bytes).is_none() {
        return Err(Missed::Failed);
    }
    let size = image_budget::size_of(&bytes).ok_or(Missed::Failed)?;
    if u64::from(size.0) * u64::from(size.1) > LIMITS.source_pixels {
        return Err(Missed::Failed);
    }
    let fitted = image_budget::fitted(
        size,
        &DecodeLimits {
            shown_pixels: BROWSER_PIXELS,
            max_side: BROWSER_SIDE,
            ..LIMITS
        },
    );
    // Room for what the browser will hold, taken in the decode's own turn
    // and reservation: a PNG is at most a little over its pixels.
    let area = u64::from(fitted.0) * u64::from(fitted.1);
    let (png, lease) = decode_now_within(
        ledger,
        move || Some(bytes),
        |_| Plan {
            shown_pixels: BROWSER_PIXELS,
            // The PNG being made.
            made_bytes: area * 4 + (1 << 20),
        },
        BROWSER_SIDE,
        |_| browser_cost(fitted, area * 4 + (1 << 20)),
        |picture| {
            let size = picture.dimensions();
            let mut png = Vec::new();
            image::ImageEncoder::write_image(
                image::codecs::png::PngEncoder::new_with_quality(
                    &mut png,
                    image::codecs::png::CompressionType::Fast,
                    image::codecs::png::FilterType::Adaptive,
                ),
                picture.as_raw(),
                size.0,
                size.1,
                image::ExtendedColorType::Rgba8,
            )
            .ok()?;
            Some((png, size))
        },
    )?;
    let mut held = Held::new(lease);
    let (png, size) = png;
    held.shrink_to(browser_cost(size, png.len() as u64));
    Ok(ForBrowser { png, size, held })
}

/// `for_browser` as Chromium's pages ask for it (threadbear_web::pictures).
pub(crate) fn browser_bounder(
    bytes: Vec<u8>,
) -> Result<threadbear_web::pictures::Bounded, threadbear_web::pictures::Refused> {
    use threadbear_web::pictures::{Bounded, Refused as Why};
    match for_browser(move || Some(bytes)) {
        Ok(made) => Ok(Bounded::new(made.png, made.size, made.held)),
        Err(Missed::Busy) => Err(Why::Busy),
        Err(Missed::Failed) => Err(Why::Failed),
    }
}

/// After a Busy, how long before a picture made by `decode_now` is tried
/// again.
pub(crate) const BUSY_AGAIN: Duration = Duration::from_secs(30);

/// `picture` cut to `width` by `height`'s shape round its middle and then
/// shrunk to it: `resize_to_fill` without its first step, which makes the
/// whole picture as big as filling needs (a 1 x 16,384 strip would be
/// 112 x 1.8 million).
pub(crate) fn fill(picture: &image::RgbaImage, width: u32, height: u32) -> image::RgbaImage {
    let (w, h) = picture.dimensions();
    let (w64, h64) = (u64::from(w), u64::from(h));
    let (cw, ch) = if w64 * u64::from(height) > h64 * u64::from(width) {
        (
            ((h64 * u64::from(width)) / u64::from(height.max(1))).max(1) as u32,
            h,
        )
    } else {
        (
            w,
            ((w64 * u64::from(height)) / u64::from(width.max(1))).max(1) as u32,
        )
    };
    let part = image::imageops::crop_imm(picture, (w - cw) / 2, (h - ch) / 2, cw, ch).to_image();
    image::imageops::resize(&part, width, height, image::imageops::FilterType::Triangle)
}

/// A picture's size from its header, without decoding it.
pub(crate) fn size_of(bytes: &[u8]) -> Option<(u32, u32)> {
    image_budget::size_of(bytes)
}

#[cfg(test)]
mod tests;
