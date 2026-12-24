// Sealed macOS WKWebView host for a design review beside its thread
// (web/src/review-pane-host.tsx, compiled into assets/review-pane.html;
// pane.rs).
//
// Keeps all path allowlisting, LocalPreview Site isolation, digest checking,
// and HTTP Range byte slicing in Rust; native/canvas_webkit.m is a thin
// WKWebView + WKURLSchemeHandler wrapper.
#![cfg(target_os = "macos")]

use super::card_watch::{self, Ended, Queues, Step, Usage, Watchdog, Why, MAX_QUEUES};
use futures::channel::mpsc;
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::fs::File;
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use threadbear_core::local_preview::Site;
use threadbear_core::reducer::DesignReview;

const PANE_HTML: &str = include_str!("../../assets/review-pane.html");
/// Run in every card's frame before its own scripts: how many workers it may
/// run (card_watch.rs keeps what they do within the pane's budget).
const CARD_WORKERS_GUARD: &str = include_str!("../../native/card_workers.js");

/// Maximum bytes read per HTTP Range slice (keeps scrubbing fast and memory low).
const RANGE_CHUNK_MAX: u64 = 4 * 1024 * 1024;
/// Maximum non-range full media read.
const MAX_FULL_MEDIA_BYTES: u64 = 64 * 1024 * 1024;
/// Maximum size of an HTML option file loaded into a live card iframe (matches live_pages.rs).
const MAX_CARD_HTML_BYTES: u64 = 10 * 1024 * 1024;

const CANVAS_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' tb-canvas:; style-src 'unsafe-inline' tb-canvas:; img-src tb-canvas: data: blob:; font-src tb-canvas: data:; media-src tb-canvas: blob:; frame-src tb-card:; connect-src tb-canvas: data: blob:; form-action 'none'; base-uri 'none'; object-src 'none'";

const CARD_PERMISSIONS_HEADER: &str = "Permissions-Policy: accelerometer=(), autoplay=(self), camera=(), clipboard-read=(), clipboard-write=(), display-capture=(), encrypted-media=(), fullscreen=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), picture-in-picture=(), publickey-credentials-get=(), screen-wake-lock=(), serial=(), usb=(), web-share=()\nAccess-Control-Allow-Origin: *";

#[repr(C)]
struct NativeResponse {
    status: i32,
    mime: *const c_char,
    csp: *const c_char,
    extra_headers: *const c_char,
    bytes: *const u8,
    length: usize,
    range_start: i64,
    range_end: i64,
    total_length: i64,
    free_fn: Option<unsafe extern "C" fn(*mut c_void)>,
    free_ctx: *mut c_void,
}

/// Owned backing buffers for a `NativeResponse`, freed after Obj-C copies the bytes.
struct OwnedResponse {
    _mime: CString,
    _csp: Option<CString>,
    _extra: Option<CString>,
    _body: Vec<u8>,
}

unsafe extern "C" fn free_owned_response(ctx: *mut c_void) {
    if !ctx.is_null() {
        // SAFETY: `ctx` was created with `Box::into_raw(Box::new(OwnedResponse { ... }))`.
        drop(unsafe { Box::from_raw(ctx.cast::<OwnedResponse>()) });
    }
}

extern "C" {
    fn tb_canvas_supported() -> bool;
    fn tb_canvas_create(
        parent_nsview: *mut c_void,
        instance_id: u64,
        session_token: *const c_char,
        card_guard: *const c_char,
    ) -> *mut c_void;
    fn tb_canvas_place(handle: *mut c_void, x: f64, y: f64, w: f64, h: f64);
    fn tb_canvas_set_hidden(handle: *mut c_void, hidden: bool);
    fn tb_canvas_set_plain_scroll(handle: *mut c_void, plain: bool);
    fn tb_canvas_eval(handle: *mut c_void, js: *const c_char);
    fn tb_canvas_has_keyboard(handle: *mut c_void) -> bool;
    fn tb_canvas_edit(handle: *mut c_void, command: *const c_char) -> bool;
    fn tb_canvas_close(handle: *mut c_void);
    fn tb_canvas_ping(handle: *mut c_void, seq: u64);
    fn tb_canvas_usage(
        handle: *mut c_void,
        pids: *mut i32,
        cpu_ns: *mut u64,
        footprint: *mut u64,
        gpu_ns: *mut u64,
        gpu_cap: usize,
        gpu_len: *mut usize,
    ) -> bool;
    fn tb_canvas_stop(handle: *mut c_void) -> bool;
    fn tb_canvas_reload(handle: *mut c_void);
    fn tb_canvas_visible(handle: *mut c_void) -> bool;
    fn tb_canvas_stop_network(handle: *mut c_void, min_bytes: u64) -> bool;
}

#[derive(Debug, Clone)]
pub(super) enum CanvasEvent {
    Ready,
    /// What a review beside the thread is showing: the option, the shot in
    /// view, and how far into its clip or sound it is.
    At {
        option: usize,
        shot: usize,
        time: Option<u64>,
    },
}

#[derive(Clone)]
struct CardEntry {
    site: Arc<Site>,
    /// Its page's digest: a page stopped for taking a pane past its budget
    /// isn't served again.
    digest: String,
    /// The data: pictures taken out of its page, answered only as the app
    /// made them (Daybreak 236 review: a card is an agent's html too).
    pictures: Arc<threadbear_web::pictures::Shelf>,
}

/// Where a card's own pictures are answered, under its origin.
const CARD_PICTURES: &str = "__threadbear_picture/";

/// Stills made fit for WebKit, by option and shot, each with its room in
/// the books (fit_picture::for_browser) and the file it was made from, kept
/// while the review is open. One for the review window's whole life, shared
/// by each revision's `ServeData`, with the files the latest revision names
/// beside them, so a still made while the review changed is kept only if
/// it's still the one shown there (Gemini's third and fourth reviews).
type MadeStills = Arc<Mutex<Made>>;

#[derive(Default)]
struct Made {
    /// The file each still's address names now.
    current: HashMap<(usize, usize), PathBuf>,
    stills: HashMap<(usize, usize), (PathBuf, Arc<crate::fit_picture::ForBrowser>)>,
}

fn made_stills(current: &HashMap<(usize, usize), PathBuf>) -> MadeStills {
    Arc::new(Mutex::new(Made {
        current: current.clone(),
        stills: HashMap::new(),
    }))
}

struct ServeData {
    session_token: String,
    stills: HashMap<(usize, usize), PathBuf>,
    made: MadeStills,
    media: HashMap<(usize, usize), PathBuf>,
    cards: HashMap<String, CardEntry>,
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static REGISTRY: LazyLock<Mutex<HashMap<u64, Arc<ServeData>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static SENDERS: LazyLock<Mutex<HashMap<u64, mpsc::UnboundedSender<CanvasEvent>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// What each pane's web view has told its watchdog since the last tick: the
/// page's answers, the cards served, and whether WebKit ended its process.
#[derive(Default)]
struct Inbox {
    answers: Vec<Answered>,
    served: HashMap<String, Instant>,
    /// WebKit ended its process, and why if it said.
    ended: Option<Ended>,
}

/// The page's answer to the watchdog's ask `seq`, at `at`: the cards it's
/// running, and how long its main thread was held up since the last.
struct Answered {
    seq: u64,
    live: Option<Vec<String>>,
    held: Option<Duration>,
    at: Instant,
}

/// The most held-up time an answer may say (more is the page's word for a
/// minute).
const MAX_HELD_MS: u64 = 60_000;

static INBOX: LazyLock<Mutex<HashMap<u64, Inbox>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn to_inbox(instance_id: u64, f: impl FnOnce(&mut Inbox)) {
    if let Ok(mut inbox) = INBOX.lock() {
        if let Some(inbox) = inbox.get_mut(&instance_id) {
            f(inbox);
        }
    }
}

/// The pages stopped for taking a review pane past its budget, by their
/// digest, and why: shown as their stills from then on while the app runs,
/// in any review (a new copy of the page with other bytes runs again).
static HELD: LazyLock<Mutex<HashMap<String, Why>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Enough for every page a long session's reviews could stop.
const MAX_HELD: usize = 4096;

fn held(digest: &str) -> Option<Why> {
    HELD.lock().ok()?.get(digest).copied()
}

fn hold(digest: &str, why: Why) {
    if let Ok(mut held) = HELD.lock() {
        if held.len() < MAX_HELD || held.contains_key(digest) {
            held.entry(digest.to_owned()).or_insert(why);
        }
    }
}

/// How often each review has had its pages stopped, by its id, and whether
/// it was held up too long once already (card_watch.rs's warning), for any
/// pane that shows it while the app runs.
static REVIEW_STOPS: LazyLock<Mutex<HashMap<String, (u32, bool)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The networking process's memory at which a stop ends it too.
const NETWORK_STOP_BYTES: u64 = 256 << 20;

/// Stops in all the app's reviews since it started (card_watch.rs's
/// `SESSION_NO_LIVE_AFTER`).
static SESSION_STOPS: AtomicU32 = AtomicU32::new(0);

fn review_stops(review_id: &str) -> (u32, bool) {
    REVIEW_STOPS
        .lock()
        .ok()
        .and_then(|stops| stops.get(review_id).copied())
        .unwrap_or((0, false))
}

fn set_review_stops(review_id: &str, count: u32, warned: bool) {
    if let Ok(mut stops) = REVIEW_STOPS.lock() {
        if stops.len() < MAX_HELD || stops.contains_key(review_id) {
            stops.insert(review_id.to_owned(), (count, warned));
        }
    }
}

/// A card page's policy. Pictures only from its own pictures' folder, which
/// answers with what the app made of the data: pictures written into the
/// page, never one as written, nor the page itself taken for a picture
/// (WebKit decodes what an `<img>` is given whatever its type: Gemini,
/// Daybreak 236 review). No clips or sounds of its own: they'd play at once
/// and keep the Mac's media decoders busy outside the budget card_watch.rs
/// holds (a card is one file, so any would be ones it made itself).
fn card_csp(token: &str) -> String {
    format!(
        "default-src tb-card://{token} 'unsafe-inline' 'unsafe-eval' data: blob:; img-src tb-card://{token}/{CARD_PICTURES}; connect-src tb-card://{token} data: blob:; frame-src tb-card://{token}; worker-src blob:; media-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
    )
}

fn random_token() -> String {
    use std::hash::{BuildHasher as _, Hasher as _};
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let n = COUNT.fetch_add(1, Ordering::Relaxed);
    let half = |salt: u64| {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(n);
        h.write_u64(salt);
        h.finish()
    };
    format!("{:016x}{:016x}", half(0x9e37_79b9), half(0x85eb_ca6b))
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("avif") => "image/avif",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("wav") => "audio/wav",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        _ => "application/octet-stream",
    }
}

fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        let end = total - 1;
        return Some((start, end.min(start + RANGE_CHUNK_MAX - 1)));
    }
    let start: u64 = start_s.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let requested_end = if end_s.trim().is_empty() {
        total - 1
    } else {
        end_s.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if requested_end < start {
        return None;
    }
    let capped_end = requested_end.min(start.saturating_add(RANGE_CHUNK_MAX - 1));
    Some((start, capped_end))
}

fn fill_response(
    out: &mut NativeResponse,
    status: i32,
    mime: &str,
    csp: Option<&str>,
    extra: Option<&str>,
    body: Vec<u8>,
    range: Option<(i64, i64, i64)>,
) {
    let mime_c = CString::new(mime)
        .unwrap_or_else(|_| CString::new("application/octet-stream").unwrap_or_default());
    let csp_c = csp.and_then(|s| CString::new(s).ok());
    let extra_c = extra.and_then(|s| CString::new(s).ok());
    let len = body.len();
    let owned = Box::new(OwnedResponse {
        _mime: mime_c,
        _csp: csp_c,
        _extra: extra_c,
        _body: body,
    });
    let ptr = Box::into_raw(owned);
    // SAFETY: `ptr` stays alive until Obj-C invokes `free_owned_response`.
    let r = unsafe { &*ptr };
    out.status = status;
    out.mime = r._mime.as_ptr();
    out.csp = r._csp.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
    out.extra_headers = r._extra.as_ref().map_or(std::ptr::null(), |c| c.as_ptr());
    out.bytes = r._body.as_ptr();
    out.length = len;
    if let Some((rs, re, total)) = range {
        out.range_start = rs;
        out.range_end = re;
        out.total_length = total;
    } else {
        out.range_start = 0;
        out.range_end = 0;
        out.total_length = len as i64;
    }
    out.free_fn = Some(free_owned_response);
    out.free_ctx = ptr.cast::<c_void>();
}

fn fill_not_found(out: &mut NativeResponse) {
    fill_response(
        out,
        404,
        "text/plain; charset=utf-8",
        Some("default-src 'none'"),
        None,
        b"Not found".to_vec(),
        None,
    );
}

fn serve_file_with_range(
    path: &Path,
    range_header: Option<&str>,
    max_non_range: u64,
    out: &mut NativeResponse,
) {
    let Ok(mut file) = File::open(path) else {
        fill_not_found(out);
        return;
    };
    let Ok(meta) = file.metadata() else {
        fill_not_found(out);
        return;
    };
    if !meta.is_file() {
        fill_not_found(out);
        return;
    }
    let total = meta.len();
    let mime = mime_for_path(path);
    if let Some(rh) = range_header {
        let Some((start, end)) = parse_range(rh, total) else {
            fill_response(
                out,
                416,
                "text/plain; charset=utf-8",
                None,
                None,
                Vec::new(),
                Some((0, 0, total as i64)),
            );
            return;
        };
        let to_read = (end - start + 1) as usize;
        if file.seek(SeekFrom::Start(start)).is_err() {
            fill_not_found(out);
            return;
        }
        let mut buf = vec![0u8; to_read];
        if file.read_exact(&mut buf).is_err() {
            fill_not_found(out);
            return;
        }
        fill_response(
            out,
            206,
            mime,
            None,
            None,
            buf,
            Some((start as i64, end as i64, total as i64)),
        );
        return;
    }
    if total > max_non_range {
        // Large media without Range header: serve initial chunk as 206 or cap safely.
        let to_read = RANGE_CHUNK_MAX.min(total) as usize;
        let mut buf = vec![0u8; to_read];
        if file.read_exact(&mut buf).is_err() {
            fill_not_found(out);
            return;
        }
        fill_response(
            out,
            206,
            mime,
            None,
            None,
            buf,
            Some((0, (to_read.saturating_sub(1)) as i64, total as i64)),
        );
        return;
    }
    let mut buf = Vec::with_capacity(total.min(max_non_range) as usize);
    let mut reader = file.take(max_non_range.saturating_add(1));
    if reader.read_to_end(&mut buf).is_err() || (buf.len() as u64) > max_non_range {
        fill_not_found(out);
        return;
    }
    let len = buf.len() as i64;
    fill_response(out, 200, mime, None, None, buf, Some((0, 0, len)));
}

#[no_mangle]
extern "C" fn tb_canvas_serve(
    instance_id: u64,
    url_ptr: *const c_char,
    range_ptr: *const c_char,
    is_canvas_scheme: bool,
    out_ptr: *mut NativeResponse,
) {
    if out_ptr.is_null() {
        return;
    }
    // SAFETY: Obj-C passes a valid mutable `TBCanvasResponse`.
    let out = unsafe { &mut *out_ptr };
    if url_ptr.is_null() {
        fill_not_found(out);
        return;
    }
    // SAFETY: Obj-C passes a valid NUL-terminated UTF-8 string.
    let Ok(url) = unsafe { CStr::from_ptr(url_ptr) }.to_str() else {
        fill_not_found(out);
        return;
    };
    let range_header = if range_ptr.is_null() {
        None
    } else {
        // SAFETY: Obj-C passes a valid NUL-terminated UTF-8 string or NULL.
        unsafe { CStr::from_ptr(range_ptr) }.to_str().ok()
    };
    let data = REGISTRY
        .lock()
        .ok()
        .and_then(|map| map.get(&instance_id).cloned());
    let Some(data) = data else {
        fill_not_found(out);
        return;
    };

    if is_canvas_scheme {
        let Some(rest) = url.strip_prefix("tb-canvas://") else {
            fill_not_found(out);
            return;
        };
        let (host, path_and_q) = rest.split_once('/').unwrap_or((rest, ""));
        if host != data.session_token {
            fill_not_found(out);
            return;
        }
        let path = path_and_q.split(['?', '#']).next().unwrap_or("");
        match path {
            "index.html" => {
                fill_response(
                    out,
                    200,
                    "text/html; charset=utf-8",
                    Some(CANVAS_CSP),
                    None,
                    PANE_HTML.as_bytes().to_vec(),
                    None,
                );
            }
            other => {
                let parts: Vec<&str> = other.split('/').collect();
                if parts.len() == 3 {
                    let parsed = (
                        parts[1].parse::<usize>().ok(),
                        parts[2].parse::<usize>().ok(),
                    );
                    if let (Some(o), Some(s)) = parsed {
                        if parts[0] == "still" {
                            if let Some(file_path) = data.stills.get(&(o, s)) {
                                match still_for_webkit(&data.made, (o, s), file_path) {
                                    Some(still) => fill_response(
                                        out,
                                        200,
                                        "image/png",
                                        None,
                                        None,
                                        still.png.clone(),
                                        None,
                                    ),
                                    None => fill_not_found(out),
                                }
                                return;
                            }
                        } else if parts[0] == "media" {
                            if let Some(file_path) = data.media.get(&(o, s)) {
                                serve_file_with_range(
                                    file_path,
                                    range_header,
                                    MAX_FULL_MEDIA_BYTES,
                                    out,
                                );
                                return;
                            }
                        }
                    }
                }
                fill_not_found(out);
            }
        }
        return;
    }

    // Sealed HTML option card (`tb-card://<cardToken>/<relPath>`).
    let Some(rest) = url.strip_prefix("tb-card://") else {
        fill_not_found(out);
        return;
    };
    let (token, path_and_q) = rest.split_once('/').unwrap_or((rest, ""));
    let Some(card) = data.cards.get(token) else {
        fill_not_found(out);
        return;
    };
    if held(&card.digest).is_some() {
        fill_not_found(out);
        return;
    }
    let asked = path_and_q.split('#').next().unwrap_or("");
    let rel_path = asked.split('?').next().unwrap_or("");
    let csp = card_csp(token);
    if let Some(n) = rel_path.strip_prefix(CARD_PICTURES) {
        // Each ask charged to the page's budget like any other request, and
        // what's sent too (a page asking for its pictures in a loop runs out).
        let made = (asked == rel_path && card.site.charge(1, 0))
            .then(|| threadbear_web::pictures::index(n))
            .flatten()
            .and_then(|n| card.pictures.made(n).ok())
            .filter(|made| card.site.charge(0, made.png.len() as u64));
        match made {
            Some(made) => fill_response(
                out,
                200,
                "image/png",
                Some(&csp),
                Some(CARD_PERMISSIONS_HEADER),
                made.png.to_vec(),
                None,
            ),
            None => fill_not_found(out),
        }
        return;
    }
    let Some(mut served) = card.site.serve_asked(asked, rel_path) else {
        fill_response(
            out,
            404,
            "text/plain; charset=utf-8",
            Some(&csp),
            Some(CARD_PERMISSIONS_HEADER),
            b"Not available to this preview.".to_vec(),
            None,
        );
        return;
    };
    if served.mime.starts_with("text/html") {
        // A page of the card is loading: the watchdog lays a freeze first on
        // the cards that just started.
        to_inbox(instance_id, |inbox| {
            inbox.served.insert(token.to_owned(), Instant::now());
        });
        if let Ok(text) = std::str::from_utf8(&served.data) {
            served.data = Arc::from(card.pictures.take_from(text).into_bytes());
        }
    }
    let total = served.data.len() as u64;
    if let Some(rh) = range_header {
        if let Some((start, end)) = parse_range(rh, total) {
            let slice = served.data[start as usize..=end as usize].to_vec();
            fill_response(
                out,
                206,
                &served.mime,
                Some(&csp),
                Some(CARD_PERMISSIONS_HEADER),
                slice,
                Some((start as i64, end as i64, total as i64)),
            );
            return;
        }
    }
    fill_response(
        out,
        200,
        &served.mime,
        Some(&csp),
        Some(CARD_PERMISSIONS_HEADER),
        served.data.to_vec(),
        Some((0, 0, total as i64)),
    );
}

fn parse_event(value: &Value) -> Option<CanvasEvent> {
    match value.get("type")?.as_str()? {
        "ready" => Some(CanvasEvent::Ready),
        "at" => Some(CanvasEvent::At {
            option: value.get("option")?.as_u64()? as usize,
            shot: value.get("shot")?.as_u64()? as usize,
            time: value.get("time").and_then(Value::as_u64),
        }),
        _ => None,
    }
}

#[no_mangle]
extern "C" fn tb_canvas_on_message(instance_id: u64, json_ptr: *const c_char) {
    if json_ptr.is_null() {
        return;
    }
    // SAFETY: Obj-C passes a valid NUL-terminated UTF-8 string on the main thread.
    let Ok(raw) = unsafe { CStr::from_ptr(json_ptr) }.to_str() else {
        return;
    };
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let Some(event) = parse_event(&value) else {
        return;
    };
    if let Some(tx) = SENDERS
        .lock()
        .ok()
        .and_then(|m| m.get(&instance_id).cloned())
    {
        let _ = tx.unbounded_send(event);
    }
}

#[no_mangle]
extern "C" fn tb_canvas_on_focus(_instance_id: u64, _focused: bool) {}

/// The pane's page answered the watchdog's ask `seq`: the tokens of the
/// cards it's running, space-separated, or NULL when the answer said
/// nothing of them, and how many milliseconds its main thread was held up
/// since the last answer (negative when it didn't say).
#[no_mangle]
extern "C" fn tb_canvas_on_pong(instance_id: u64, seq: u64, live_ptr: *const c_char, held_ms: i64) {
    let held = u64::try_from(held_ms)
        .ok()
        .map(|ms| Duration::from_millis(ms.min(MAX_HELD_MS)));
    let live = (!live_ptr.is_null())
        // SAFETY: Obj-C passes a valid NUL-terminated UTF-8 string on the main thread.
        .then(|| unsafe { CStr::from_ptr(live_ptr) }.to_str().ok())
        .flatten()
        .map(|live| {
            live.split(' ')
                .filter(|t| !t.is_empty() && t.len() <= 64)
                .take(64)
                .map(str::to_owned)
                .collect::<Vec<String>>()
        });
    to_inbox(instance_id, |inbox| {
        if inbox.answers.len() < 16 {
            inbox.answers.push(Answered {
                seq,
                live,
                held,
                at: Instant::now(),
            });
        }
    });
}

/// WebKit ended the pane's web content process (canvas_webkit.m loads the
/// pane again in a new one).
#[no_mangle]
extern "C" fn tb_canvas_on_terminated(instance_id: u64, reason: i32) {
    // WebKit's _WKProcessTerminationReason: 0 over its memory limit, 1 over
    // its processor limit, 2 asked for by the app, 3 a crash (-1: it didn't
    // say).
    let ended = match reason {
        0 => Ended::Memory,
        1 => Ended::Cpu,
        2 => Ended::Asked,
        3 => Ended::Crash,
        _ => Ended::Unknown,
    };
    to_inbox(instance_id, |inbox| inbox.ended = Some(ended));
}

/// Whether this Mac can run the sealed WKWebView review pane (macOS 14+ with WebRTC lock).
pub(super) fn supported() -> bool {
    // SAFETY: Pure capability query on AppKit/WebKit.
    unsafe { tb_canvas_supported() }
}

/// A review's still as WebKit is handed it (Daybreak 236): never the file
/// the agent named, which could be a few KB declaring a billion pixels, but
/// a PNG the app decoded within its books and shrank to at most
/// `fit_picture::BROWSER_PIXELS`, made once, with what WebKit holds of it
/// kept in the books while the review is open. None when it can't be read,
/// is too big, or there's no room in the books now (WebKit shows it
/// couldn't load). Run on the scheme's own queue, never the main thread.
fn still_for_webkit(
    made: &MadeStills,
    key: (usize, usize),
    path: &Path,
) -> Option<Arc<crate::fit_picture::ForBrowser>> {
    let mine = |made: &Made| {
        made.stills
            .get(&key)
            .filter(|(from, _)| from == path)
            .map(|(_, still)| Arc::clone(still))
    };
    if let Some(still) = mine(&*made.lock().ok()?) {
        return Some(still);
    }
    let read = || crate::rows::markdown::checked_picture_bytes(path).ok();
    let still = Arc::new(crate::fit_picture::for_browser(read).ok()?);
    let mut made = made.lock().ok()?;
    // Made twice at once: the first kept.
    if let Some(first) = mine(&made) {
        return Some(first);
    }
    // The review changed while it was made, and its address names another
    // file now (or none): not kept, nor handed over to be shown unheld.
    if made.current.get(&key).map(PathBuf::as_path) != Some(path) {
        return None;
    }
    made.stills.insert(key, (path.to_path_buf(), still.clone()));
    Some(still)
}

/// The stills made for WebKit go on into `new`, the review's next revision:
/// the same ones, less those whose file `new` no longer names there.
fn carry_made_stills(old: &ServeData, new: &mut ServeData) {
    new.made = old.made.clone();
    if let Ok(mut made) = new.made.lock() {
        made.current = new.stills.clone();
        let Made { current, stills } = &mut *made;
        stills.retain(|key, (from, _)| current.get(key) == Some(from));
    }
}

/// A card on the pane: where it's served, and its page's digest, which a
/// stop holds it to its still by.
#[derive(Clone, Debug)]
struct CardAt {
    url: String,
    token: String,
    digest: String,
}

fn build_serve_data(
    session_token: &str,
    review: &DesignReview,
) -> (ServeData, HashMap<(usize, usize), CardAt>) {
    let mut stills = HashMap::new();
    let mut media = HashMap::new();
    let mut cards = HashMap::new();
    let mut card_urls = HashMap::new();

    for (oi, opt) in review.options.iter().enumerate() {
        for (si, shot) in opt.all_shots().into_iter().enumerate() {
            if !shot.image.path.is_empty() {
                stills.insert((oi, si), PathBuf::from(&shot.image.path));
            }
            if let Some(path) = shot.video().or_else(|| shot.audio()) {
                media.insert((oi, si), PathBuf::from(path));
            }
            if let Some(page_path) = shot.page() {
                if let Ok((real, digest)) = crate::live_pages::check(page_path) {
                    let real_path = PathBuf::from(&real);
                    let within_cap = std::fs::metadata(&real_path)
                        .map(|m| m.is_file() && m.len() <= MAX_CARD_HTML_BYTES)
                        .unwrap_or(false);
                    if within_cap {
                        if let Some(site) = Site::page_only(&real_path, digest.clone()) {
                            let token = random_token();
                            let encoded = threadbear_web::preview_rules::encode_path(&site.page);
                            let card_url = format!("tb-card://{token}/{encoded}");
                            card_urls.insert(
                                (oi, si),
                                CardAt {
                                    url: card_url,
                                    token: token.clone(),
                                    digest: digest.clone(),
                                },
                            );
                            let pictures = threadbear_web::pictures::Shelf::at(format!(
                                "tb-card://{token}/{}",
                                CARD_PICTURES.trim_end_matches('/')
                            ));
                            cards.insert(
                                token,
                                CardEntry {
                                    pictures,
                                    site: Arc::new(site),
                                    digest,
                                },
                            );
                        }
                    }
                }
            }
        }
    }

    (
        ServeData {
            session_token: session_token.to_owned(),
            made: made_stills(&stills),
            stills,
            media,
            cards,
        },
        card_urls,
    )
}

/// A review and the files its shots show, which is all the pane's document
/// is served.
fn pane_key(review: &DesignReview) -> String {
    let mut key = review.id.clone();
    for option in &review.options {
        for shot in option.all_shots() {
            key.push('\n');
            key.push_str(&shot.image.path);
            if let Some(media) = &shot.media {
                key.push('\t');
                key.push_str(&media.path);
            }
        }
    }
    key
}

pub(super) struct HtmlCanvas {
    instance_id: u64,
    session_token: String,
    handle: *mut c_void,
    ready: bool,
    frame: Cell<(f32, f32, f32, f32)>,
    hidden: Cell<bool>,
    review_key: String,
    card_urls: HashMap<(usize, usize), CardAt>,
    last_sync: String,
    pending_commands: Vec<Value>,
    watch: Watchdog,
    /// Every card address this pane has served, by token, with its page's
    /// digest: a stop can blame a card of a revision the pane has since
    /// moved on from (its frozen page never got the new one).
    known: HashMap<String, String>,
    review_id: String,
    /// Since when the pane's been out of sight, and whether that's been long
    /// enough that its pages are taken down (their workers ending with them).
    hidden_since: Option<Instant>,
    parked: bool,
    /// Whether its pages could run at its last tick (another pane's stop can
    /// change it too: `SESSION_NO_LIVE_AFTER`).
    was_live: bool,
}

/// How long the pane may be out of sight before its pages are taken down.
const PARK_AFTER: Duration = Duration::from_secs(10);
/// The most card addresses a pane remembers (it starts again past this).
const MAX_KNOWN: usize = 1024;

/// What the watchdog's tick came to, for the pane.
pub(super) enum Watch {
    Fine,
    /// A page was stopped and the pane is loading again: draw and sync it
    /// again once it's ready.
    Redraw,
    /// The pane's web view has been stopped too often: the pane draws the
    /// review itself.
    GaveUp,
}

/// How often the pane ticks its page's watchdog.
pub(super) const WATCH_EVERY: Duration = card_watch::PING_EVERY;

impl HtmlCanvas {
    /// The view for a review beside the thread: the pane's document, which
    /// scrolls as a page does.
    pub(super) fn open_pane(
        parent: *mut c_void,
        review: &DesignReview,
    ) -> Option<(HtmlCanvas, mpsc::UnboundedReceiver<CanvasEvent>)> {
        if parent.is_null() || !supported() {
            return None;
        }
        let instance_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let session_token = random_token();
        let (serve_data, card_urls) = build_serve_data(&session_token, review);
        let (tx, rx) = mpsc::unbounded();
        let token_c = CString::new(session_token.as_str()).ok()?;
        let guard_c = CString::new(CARD_WORKERS_GUARD).ok()?;
        if let Ok(mut reg) = REGISTRY.lock() {
            reg.insert(instance_id, Arc::new(serve_data));
        }
        if let Ok(mut senders) = SENDERS.lock() {
            senders.insert(instance_id, tx);
        }
        if let Ok(mut inbox) = INBOX.lock() {
            inbox.insert(instance_id, Inbox::default());
        }
        // SAFETY: `parent` is the window's NSView on the main thread; both strings are valid UTF-8.
        let handle =
            unsafe { tb_canvas_create(parent, instance_id, token_c.as_ptr(), guard_c.as_ptr()) };
        if handle.is_null() {
            forget_instance(instance_id);
            return None;
        }
        // SAFETY: the handle was made just now, on the main thread.
        unsafe { tb_canvas_set_plain_scroll(handle, true) };
        let mut canvas = HtmlCanvas {
            instance_id,
            session_token,
            handle,
            ready: false,
            frame: Cell::new((0., 0., 0., 0.)),
            hidden: Cell::new(true),
            review_key: pane_key(review),
            card_urls,
            last_sync: String::new(),
            pending_commands: Vec::new(),
            watch: Watchdog::default(),
            known: HashMap::new(),
            review_id: review.id.clone(),
            hidden_since: None,
            parked: false,
            was_live: true,
        };
        canvas.remember_cards();
        canvas.watch.share_session(&SESSION_STOPS);
        let (stops, warned) = review_stops(&review.id);
        canvas.watch.review_stops(stops, warned);
        Some((canvas, rx))
    }

    fn remember_cards(&mut self) {
        if self.known.len() + self.card_urls.len() > MAX_KNOWN {
            self.known.clear();
        }
        for card in self.card_urls.values() {
            self.known.insert(card.token.clone(), card.digest.clone());
        }
    }

    /// The watchdog's tick (card_watch.rs), once every `WATCH_EVERY`.
    pub(super) fn watch(&mut self) -> Watch {
        if self.watch.given_up() {
            return Watch::GaveUp;
        }
        let now = Instant::now();
        let inbox = INBOX
            .lock()
            .ok()
            .and_then(|mut inbox| inbox.get_mut(&self.instance_id).map(std::mem::take))
            .unwrap_or_default();
        for (token, at) in &inbox.served {
            self.watch.served(token, *at);
        }
        for answer in inbox.answers {
            self.watch
                .answered(answer.seq, answer.live, answer.held, answer.at);
        }
        // Out of sight: its dock tab not shown, or its window minimised,
        // covered or hidden with the app.
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        let hidden = self.hidden.get() || !unsafe { tb_canvas_visible(self.handle) };
        let step = if let Some(ended) = inbox.ended {
            // Nothing goes to a page that's gone.
            self.ready = false;
            self.last_sync.clear();
            self.watch.terminated(now, !hidden, ended)
        } else {
            let usage = self.usage();
            self.watch.tick(now, !hidden, usage)
        };
        let mut redraw = match step {
            Step::Nothing => false,
            Step::Ping(seq) => {
                // SAFETY: `self.handle` is owned by `self` on the main thread.
                unsafe { tb_canvas_ping(self.handle, seq) };
                false
            }
            Step::Stop { why, blame, gone } => {
                set_review_stops(&self.review_id, self.watch.stops(), self.watch.lag_warned());
                // Its pages' Blobs are held in WebKit's networking process,
                // which ending theirs only partly lets go of: that's ended
                // too if they left much there.
                // SAFETY: `self.handle` is owned by `self` on the main thread.
                unsafe { tb_canvas_stop_network(self.handle, NETWORK_STOP_BYTES) };
                for token in &blame {
                    if let Some(digest) = self.known.get(token) {
                        hold(digest, why);
                    }
                }
                if self.watch.given_up() {
                    // Its page is stopped all the same: the pane drawn
                    // natively doesn't end it.
                    // SAFETY: `self.handle` is owned by `self` on the main thread.
                    unsafe { tb_canvas_stop(self.handle) };
                    return Watch::GaveUp;
                }
                // Nothing goes to the page until it's loaded again and says
                // it's ready, when it's sent the review with those cards held.
                self.ready = false;
                self.last_sync.clear();
                if gone {
                    // SAFETY: `self.handle` is owned by `self` on the main thread.
                    unsafe { tb_canvas_reload(self.handle) };
                } else {
                    // Loaded again once it has ended (or after a moment, if
                    // that never comes: the watchdog's Reload).
                    // SAFETY: `self.handle` is owned by `self` on the main thread.
                    unsafe { tb_canvas_stop(self.handle) };
                }
                true
            }
            Step::Reload => {
                self.ready = false;
                self.last_sync.clear();
                // SAFETY: `self.handle` is owned by `self` on the main thread.
                unsafe { tb_canvas_reload(self.handle) };
                true
            }
        };
        // Out of sight a while, its pages are taken down, and their workers
        // end with them; back in sight, they load again.
        let since = if hidden {
            *self.hidden_since.get_or_insert(now)
        } else {
            self.hidden_since = None;
            now
        };
        let parked = hidden && now.saturating_duration_since(since) >= PARK_AFTER;
        // Its pages allowed to run or not since its last tick (a stop, here
        // or in another pane, or its process read again): the pane's next
        // sync says so.
        let live = self.watch.live_pages();
        redraw |= live != self.was_live;
        self.was_live = live;
        if parked != self.parked {
            self.parked = parked;
            // Straight to the page: out of sight, the pane may not be drawn.
            // And drawn again, so its next sync says so too.
            self.command(json!({ "kind": "park", "on": parked }));
            redraw = true;
        }
        if redraw {
            Watch::Redraw
        } else {
            Watch::Fine
        }
    }

    /// What the pane's web content process has used, if it can be read.
    fn usage(&self) -> Option<Usage> {
        let (mut pids, mut cpu_ns, mut footprint) = ([0i32; 3], [0u64; 3], 0u64);
        let (mut gpu_ns, mut gpu_len) = ([0u64; MAX_QUEUES], 0usize);
        // SAFETY: `self.handle` is owned by `self` on the main thread; the
        // outs are valid (`pids` and `cpu_ns` have the three it writes, and
        // `gpu_ns` the `MAX_QUEUES` it's told it may).
        let read = unsafe {
            tb_canvas_usage(
                self.handle,
                pids.as_mut_ptr(),
                cpu_ns.as_mut_ptr(),
                &mut footprint,
                gpu_ns.as_mut_ptr(),
                MAX_QUEUES,
                &mut gpu_len,
            )
        };
        let queues = gpu_ns.map(Duration::from_nanos);
        read.then(|| Usage {
            pids,
            cpus: cpu_ns.map(Duration::from_nanos),
            footprint,
            gpu: (gpu_len <= MAX_QUEUES).then(|| Queues::of(&queues[..gpu_len])),
        })
    }

    pub(super) fn mark_ready(&mut self) {
        self.ready = true;
        self.last_sync.clear();
        // A page loaded again while out of sight keeps its pages down.
        if self.parked {
            self.pending_commands
                .retain(|c| c.get("kind").and_then(Value::as_str) != Some("park"));
            self.pending_commands
                .push(json!({ "kind": "park", "on": true }));
        }
    }

    pub(super) fn place(&self, x: f32, y: f32, w: f32, h: f32, hidden: bool) {
        if self.frame.get() != (x, y, w, h) {
            self.frame.set((x, y, w, h));
            // SAFETY: `self.handle` is owned by `self` on the main thread.
            unsafe {
                tb_canvas_place(
                    self.handle,
                    f64::from(x),
                    f64::from(y),
                    f64::from(w),
                    f64::from(h),
                )
            };
        }
        if self.hidden.get() != hidden {
            self.hidden.set(hidden);
            // SAFETY: `self.handle` is owned by `self` on the main thread.
            unsafe { tb_canvas_set_hidden(self.handle, hidden) };
        }
    }

    pub(super) fn hidden(&self) -> bool {
        self.hidden.get()
    }

    pub(super) fn has_keyboard(&self) -> bool {
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_has_keyboard(self.handle) }
    }

    pub(super) fn edit(&self, command: &str) -> bool {
        let Ok(c) = CString::new(command) else {
            return false;
        };
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_edit(self.handle, c.as_ptr()) }
    }

    /// What the pane's document shows: the review, which of its options, and
    /// whether the agent's marks are drawn all the time. `colors` are the
    /// app's own, as CSS, by the names the document knows them by.
    pub(super) fn sync_pane(
        &mut self,
        review: &DesignReview,
        option: usize,
        marks: bool,
        dark: bool,
        colors: &Value,
    ) -> bool {
        self.serve(review);
        if !self.ready {
            return false;
        }
        let payload = self.build_pane_payload(review, option, marks, dark, colors);
        self.send_sync(&payload)
    }

    /// The files this review's document may read, made again when the review changes.
    fn serve(&mut self, review: &DesignReview) {
        // A tick is a new revision, and new addresses for the option's
        // pages would load them again under the pointer: the pane keeps
        // them while the files are the same.
        let next_key = pane_key(review);
        if next_key != self.review_key {
            let (mut serve_data, card_urls) = build_serve_data(&self.session_token, review);
            if let Ok(mut reg) = REGISTRY.lock() {
                // The stills WebKit already has stay held in the books while
                // their addresses still name the same files (a pick or a mark
                // is a new revision, and WebKit keeps what it decoded: Gemini,
                // Daybreak 236 review), and one still being made goes there too.
                if let Some(old) = reg.get(&self.instance_id) {
                    carry_made_stills(old, &mut serve_data);
                }
                reg.insert(self.instance_id, Arc::new(serve_data));
            }
            self.card_urls = card_urls;
            self.review_key = next_key;
            self.last_sync.clear();
            self.remember_cards();
        }
        if review.id != self.review_id {
            self.review_id = review.id.clone();
            let (stops, warned) = review_stops(&review.id);
            self.watch.review_stops(stops, warned);
        }
    }

    fn send_sync(&mut self, payload: &Value) -> bool {
        let serialized = payload.to_string();
        if serialized == self.last_sync {
            return true;
        }
        self.last_sync = serialized.clone();
        self.eval(&format!("window.__tbCanvas?.sync({serialized});"));
        let queued = std::mem::take(&mut self.pending_commands);
        for cmd in queued {
            self.eval(&format!("window.__tbCanvas?.command({cmd});"));
        }
        true
    }

    pub(super) fn command(&mut self, cmd: Value) {
        // A newer park says it all: one still queued from before mustn't
        // follow it in (Gemini's and Opus's reviews).
        if cmd.get("kind").and_then(Value::as_str) == Some("park") {
            self.pending_commands
                .retain(|c| c.get("kind").and_then(Value::as_str) != Some("park"));
        }
        if !self.ready {
            self.pending_commands.push(cmd);
            return;
        }
        self.eval(&format!("window.__tbCanvas?.command({cmd});"));
    }

    fn eval(&self, js: &str) {
        let Ok(c) = CString::new(js) else {
            return;
        };
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_eval(self.handle, c.as_ptr()) };
    }
}

fn forget_instance(instance_id: u64) {
    if let Ok(mut reg) = REGISTRY.lock() {
        reg.remove(&instance_id);
    }
    if let Ok(mut senders) = SENDERS.lock() {
        senders.remove(&instance_id);
    }
    if let Ok(mut inbox) = INBOX.lock() {
        inbox.remove(&instance_id);
    }
}

impl Drop for HtmlCanvas {
    fn drop(&mut self) {
        forget_instance(self.instance_id);
        if !self.handle.is_null() {
            // SAFETY: `self.handle` was created by `tb_canvas_create` and is released once here.
            unsafe { tb_canvas_close(self.handle) };
            self.handle = std::ptr::null_mut();
        }
    }
}

impl HtmlCanvas {
    fn build_pane_payload(
        &self,
        review: &DesignReview,
        option: usize,
        marks: bool,
        dark: bool,
        colors: &Value,
    ) -> Value {
        let mut payload = pane_payload(&self.session_token, &self.card_urls, review);
        payload["theme"] = json!(if dark { "dark" } else { "light" });
        payload["colors"] = colors.clone();
        payload["option"] = json!(option);
        payload["marks"] = json!(marks);
        // After a few stops none of the review's pages run (card_watch.rs),
        // and none while the pane's long out of sight.
        payload["liveHtml"] = json!(self.watch.live_pages() && !self.parked);
        payload["stoppedAll"] = json!(self.watch.stopped_all());
        payload
    }
}

/// The review and its pictures as the pane's document is sent them: each
/// card's address, unless its page was stopped for taking a pane past its
/// budget, when it's only its still, with why.
fn pane_payload(
    session_token: &str,
    card_urls: &HashMap<(usize, usize), CardAt>,
    review: &DesignReview,
) -> Value {
    let mut pictures: Vec<Value> = Vec::new();
    let options: Vec<Value> = review
        .options
        .iter()
        .enumerate()
        .map(|(oi, opt)| {
            let shots: Vec<Value> = opt
                .all_shots()
                .into_iter()
                .enumerate()
                .map(|(si, shot)| {
                    let still_src = format!("still:{oi}:{si}");
                    let has_still = !shot.image.path.is_empty();
                    let still_url = if has_still {
                        format!("tb-canvas://{session_token}/still/{oi}/{si}")
                    } else {
                        String::new()
                    };
                    let mut pic_entry = json!({
                        "src": still_src,
                        "url": still_url,
                    });
                    if let (Some(w), Some(h)) = (shot.image.width, shot.image.height) {
                        if w > 0 && h > 0 {
                            pic_entry["width"] = json!(w);
                            pic_entry["height"] = json!(h);
                        }
                    }
                    // The size a page says it is (review-media.ts, pageSize),
                    // held to its limits: another runner's word comes here too.
                    if let Some((w, h)) = shot.page().and(shot.media.as_ref()).and_then(|m| {
                        let ok = |n: &_| (160..=4096).contains(n);
                        Some((m.width.filter(ok)?, m.height.filter(ok)?))
                    }) {
                        pic_entry["pageWidth"] = json!(w);
                        pic_entry["pageHeight"] = json!(h);
                    }
                    if let Some(card) = card_urls.get(&(oi, si)) {
                        match held(&card.digest) {
                            Some(why) => pic_entry["stopped"] = json!(why.as_str()),
                            None => pic_entry["cardUrl"] = json!(card.url),
                        }
                    }
                    pictures.push(pic_entry);

                    let kind = if shot.page().is_some() {
                        "page"
                    } else if shot.video().is_some() {
                        "video"
                    } else if shot.audio().is_some() {
                        "audio"
                    } else {
                        "image"
                    };

                    let media_src = if shot.video().is_some() || shot.audio().is_some() {
                        let m_src = format!("media:{oi}:{si}");
                        pictures.push(json!({
                            "src": m_src,
                            "url": format!("tb-canvas://{session_token}/media/{oi}/{si}"),
                        }));
                        Some(m_src)
                    } else {
                        None
                    };

                    let marks_json: Vec<Value> = shot
                        .marks
                        .iter()
                        .map(|m| {
                            let mut obj = json!({
                                "kind": match m.kind {
                                    threadbear_core::reducer::MarkKind::Circle => "circle",
                                    threadbear_core::reducer::MarkKind::Underline => "underline",
                                    threadbear_core::reducer::MarkKind::Highlight => "highlight",
                                    threadbear_core::reducer::MarkKind::Arrow => "arrow",
                                },
                                "box": m.bbox,
                            });
                            if let Some(note) = &m.note {
                                obj["note"] = json!(note);
                            }
                            obj["ink"] = json!(match m.ink {
                                threadbear_core::reducer::MarkInk::Yellow => "yellow",
                                threadbear_core::reducer::MarkInk::Green => "green",
                                threadbear_core::reducer::MarkInk::Rose => "rose",
                            });
                            obj
                        })
                        .collect();

                    let mut shot_obj = json!({
                        "src": still_src,
                        "kind": kind,
                        "preview": has_still,
                        "marks": marks_json,
                    });
                    if let Some(title) = &shot.title {
                        shot_obj["title"] = json!(title);
                    }
                    if let Some(note) = &shot.note {
                        shot_obj["note"] = json!(note);
                    }
                    if let Some(m_src) = media_src {
                        shot_obj["media"] = json!(m_src);
                    }
                    shot_obj
                })
                .collect();

            let mut opt_obj = json!({
                "id": opt.id,
                "title": opt.title,
                "reference": opt.reference,
                "shots": shots,
            });
            if let Some(note) = &opt.note {
                opt_obj["note"] = json!(note);
            }
            opt_obj
        })
        .collect();

    let mut review_obj = json!({
        "id": review.id,
        "title": review.title,
        "status": review.status,
        "revision": review.revision,
        "options": options,
        "draft": { "notes": {} },
    });
    if review.options.iter().any(|o| o.question.is_some()) {
        review_obj["tabbed"] = json!(true);
    }
    if let Some(note) = &review.note {
        review_obj["note"] = json!(note);
    }
    if let Some(rec) = &review.recommended {
        review_obj["recommended"] = json!(rec);
    }

    json!({
        "review": review_obj,
        "pictures": pictures,
    })
}

#[cfg(test)]
mod tests {
    use super::{card_csp, parse_event, parse_range, CanvasEvent, RANGE_CHUNK_MAX};
    use serde_json::json;

    // A card can't play clips or sounds of its own (they'd start at once and
    // keep the Mac's media decoders busy outside the watchdog's budget), and
    // its workers come only from blob: addresses.
    #[test]
    fn a_card_has_no_media_of_its_own() {
        let csp = card_csp("tok");
        assert!(csp.contains("media-src 'none'"), "{csp}");
        assert!(csp.contains("worker-src blob:;"), "{csp}");
        assert!(csp.contains("object-src 'none'"), "{csp}");
    }

    #[test]
    fn parses_standard_and_suffix_byte_ranges() {
        assert_eq!(parse_range("bytes=0-1", 1000), Some((0, 1)));
        assert_eq!(parse_range("bytes=100-", 1000), Some((100, 999)));
        assert_eq!(parse_range("bytes=-50", 1000), Some((950, 999)));
        assert_eq!(parse_range("bytes=1000-1001", 1000), None);
        assert_eq!(parse_range("bytes=50-10", 1000), None);
        // Large open-ended ranges are capped to RANGE_CHUNK_MAX.
        assert_eq!(
            parse_range("bytes=0-", RANGE_CHUNK_MAX * 4),
            Some((0, RANGE_CHUNK_MAX - 1))
        );
    }

    // Daybreak 236: a review's still reaches WebKit only as a PNG the app
    // made within its picture budget, held in the books while the review is
    // open, never the file the agent named.
    #[test]
    fn native_review_stills_pass_through_the_shared_decoder_and_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        let shot = dir.path().join("shot.png");
        let mut bytes = Vec::new();
        image::RgbImage::from_pixel(120, 80, image::Rgb([1, 2, 3]))
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Jpeg,
            )
            .expect("jpeg");
        std::fs::write(&shot, &bytes).expect("write");
        // A few hundred bytes of PNG claiming 9,000 square: 81 million pixels.
        let bomb = dir.path().join("bomb.png");
        let mut header = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        header.extend_from_slice(&9000u32.to_be_bytes());
        header.extend_from_slice(&9000u32.to_be_bytes());
        header.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 0, 0]);
        std::fs::write(&bomb, &header).expect("write");

        let named: std::collections::HashMap<_, _> =
            [((0, 0), shot.clone()), ((0, 1), bomb.clone())].into();
        let made = super::made_stills(&named);
        let still = super::still_for_webkit(&made, (0, 0), &shot).expect("made");
        assert!(still.png.starts_with(b"\x89PNG"), "a PNG the app made");
        assert_ne!(still.png, bytes, "not the file as it came");
        assert_eq!(still.size, (120, 80));
        assert_eq!(
            still.held.bytes(),
            crate::fit_picture::browser_cost((120, 80), still.png.len() as u64)
        );
        // Made once, and held as long as the review's serving is.
        let again = super::still_for_webkit(&made, (0, 0), &shot).expect("again");
        assert!(std::sync::Arc::ptr_eq(&still, &again));
        assert!(super::still_for_webkit(&made, (0, 1), &bomb).is_none());
        // The scheme never serves a still's file as it is.
        let source = include_str!("html_canvas.rs");
        let serve = &source[source.find("if parts[0] == \"still\"").unwrap()..];
        let serve = &serve[..serve.find("} else if parts[0] == \"media\"").unwrap()];
        assert!(serve.contains("still_for_webkit(") && !serve.contains("serve_file_with_range"));
    }

    // Gemini's reviews: a new revision of the review kept the stills made
    // for the last one only while WebKit still showed them, so each held
    // twice, and one being made as the review changed was let go once made.
    // A still whose file is the same carries over; a changed one doesn't.
    #[test]
    fn a_new_revision_keeps_the_stills_made_for_the_last() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (a, b) = (dir.path().join("a.png"), dir.path().join("b.png"));
        for path in [&a, &b] {
            image::RgbImage::from_pixel(4, 4, image::Rgb([9, 9, 9]))
                .save(path)
                .expect("png");
        }
        let data = |stills: Vec<((usize, usize), &std::path::Path)>| {
            let stills: std::collections::HashMap<_, _> = stills
                .into_iter()
                .map(|(k, p)| (k, p.to_path_buf()))
                .collect();
            super::ServeData {
                session_token: "t".into(),
                made: super::made_stills(&stills),
                stills,
                media: Default::default(),
                cards: Default::default(),
            }
        };
        let old = data(vec![((0, 0), &a), ((0, 1), &a), ((0, 2), &a)]);
        let kept = super::still_for_webkit(&old.made, (0, 0), &a).expect("made");
        super::still_for_webkit(&old.made, (0, 1), &a).expect("made");
        let mut new = data(vec![((0, 0), &a), ((0, 1), &b), ((0, 2), &a)]);
        super::carry_made_stills(&old, &mut new);
        {
            let made = new.made.lock().unwrap();
            assert!(
                std::sync::Arc::ptr_eq(&made.stills[&(0, 0)].1, &kept),
                "the same file's still"
            );
            assert!(
                !made.stills.contains_key(&(0, 1)),
                "its file changed: made again when asked"
            );
        }
        // One the last revision was still making when this one came, of the
        // file this one shows there too, lands where this one keeps them...
        let late = super::still_for_webkit(&old.made, (0, 2), &a).expect("made");
        assert!(std::sync::Arc::ptr_eq(
            &new.made.lock().unwrap().stills[&(0, 2)].1,
            &late
        ));
        // ...but one of a file it no longer shows is neither kept nor handed
        // over, before or after the new file's is made.
        assert!(super::still_for_webkit(&old.made, (0, 1), &a).is_none());
        let fresh = super::still_for_webkit(&new.made, (0, 1), &b).expect("made");
        assert!(super::still_for_webkit(&old.made, (0, 1), &a).is_none());
        let made = new.made.lock().unwrap();
        assert!(std::sync::Arc::ptr_eq(&made.stills[&(0, 1)].1, &fresh));
        assert_eq!(made.stills[&(0, 1)].0, b);
    }

    // A review's html card is an agent's page too: its pictures come only
    // from its own origin, which answers its data: pictures as the app made
    // them, and never a data: or blob: one as written.
    #[test]
    fn a_cards_pictures_are_only_ones_the_app_made() {
        let source = include_str!("html_canvas.rs");
        let card = &source[source.find("// Sealed HTML option card").unwrap()..];
        let card = &card[..card.find("fn parse_event").unwrap()];
        assert!(card.contains("let csp = card_csp(token);"));
        assert!(super::card_csp("tok").contains("img-src tb-card://tok/__threadbear_picture/;"));
        assert!(card.contains("threadbear_web::pictures::index(n)"));
        assert!(
            card.contains("card.pictures.made(n)")
                && card.contains("card.pictures.take_from(text)")
        );
        let shelf =
            threadbear_web::pictures::Shelf::at("tb-card://abc/__threadbear_picture".into());
        let page = shelf.take_from("<img src=\"data:image/png;base64,iVBORw0KGgo=\">");
        assert_eq!(page, "<img src=\"tb-card://abc/__threadbear_picture/0\">");
        assert_eq!(super::CARD_PICTURES, "__threadbear_picture/");
    }

    // A page that says its size is laid out at it, so a mockup of a window
    // isn't cut to a square; one that doesn't sends none.
    #[test]
    fn a_page_is_sent_with_the_size_it_says() {
        use super::pane_payload;
        use threadbear_core::reducer::DesignReview;
        let still = |name: &str| json!({ "path": format!("/tmp/{name}.png"), "mediaType": "image/png", "width": 1600, "height": 1000 });
        let review = DesignReview::decode(&json!({
            "id": "r1", "title": "Pages", "status": "pending", "revision": 1,
            "createdAt": "2026-12-22T00:00:00Z", "updatedAt": "2026-12-22T00:00:00Z",
            "draft": { "notes": {} },
            "options": [{ "id": "A", "title": "A", "image": still("sized"), "shots": [
                { "image": still("sized"), "media": { "path": "/tmp/sized.html", "mediaType": "text/html", "width": 1280, "height": 800 } },
                { "image": still("bare"), "media": { "path": "/tmp/bare.html", "mediaType": "text/html" } },
            ] }]
        }))
        .expect("a review");
        let payload = pane_payload("s", &std::collections::HashMap::new(), &review);
        let pictures = payload["pictures"].as_array().unwrap();
        assert_eq!(pictures[0]["pageWidth"], 1280);
        assert_eq!(pictures[0]["pageHeight"], 800);
        assert!(pictures[1].get("pageWidth").is_none());
    }

    // Remediation test 1, the pane's half (card_watch.rs has the
    // watchdog's): a card stopped for freezing the pane is sent as its still
    // with why, never its address again, in this review or another with the
    // same page; the other cards keep running, and after a few stops none do.
    #[test]
    fn a_stopped_card_shows_its_still_with_why() {
        use super::{hold, pane_payload, CardAt, Why};
        use threadbear_core::reducer::DesignReview;
        let page = |path: &str| {
            json!({ "image": { "path": format!("/tmp/{path}.png"), "mediaType": "image/png" },
                    "media": { "path": format!("/tmp/{path}.html"), "mediaType": "text/html" } })
        };
        let review = DesignReview::decode(&json!({
            "id": "r1", "title": "Pages", "status": "pending", "revision": 1,
            "createdAt": "2026-12-09T00:00:00Z", "updatedAt": "2026-12-09T00:00:00Z",
            "draft": { "notes": {} },
            "options": [{ "id": "A", "title": "A", "image": { "path": "/tmp/loop.png", "mediaType": "image/png" },
                          "shots": [page("loop"), page("calm")] }]
        }))
        .expect("a review");
        let card = |token: &str, digest: &str| CardAt {
            url: format!("tb-card://{token}/page.html"),
            token: token.to_owned(),
            digest: digest.to_owned(),
        };
        let digest = format!("loop-{:?}", std::time::Instant::now());
        let cards: std::collections::HashMap<_, _> = [
            ((0, 0), card("t-loop", &digest)),
            ((0, 1), card("t-calm", "calm-digest-248")),
        ]
        .into();
        let pictures =
            |payload: &serde_json::Value| payload["pictures"].as_array().unwrap().clone();
        let before = pictures(&pane_payload("s", &cards, &review));
        assert_eq!(before[0]["cardUrl"], "tb-card://t-loop/page.html");

        hold(&digest, Why::Froze);
        let after = pictures(&pane_payload("s", &cards, &review));
        assert!(after[0].get("cardUrl").is_none(), "{:?}", after[0]);
        assert_eq!(after[0]["stopped"], "froze");
        assert_eq!(after[0]["url"], "tb-canvas://s/still/0/0", "its still");
        assert_eq!(after[1]["cardUrl"], "tb-card://t-calm/page.html");
        assert!(after[1].get("stopped").is_none());
        // The same page under a new address (the review's next revision, or
        // another review) is still held.
        let again: std::collections::HashMap<_, _> = [((0, 0), card("t-new", &digest))].into();
        let again = pictures(&pane_payload("s", &again, &review));
        assert!(again[0].get("cardUrl").is_none());
        assert_eq!(again[0]["stopped"], "froze");
        // The pane's own payload: no live pages at all after a few stops.
        let source = include_str!("html_canvas.rs");
        assert!(source
            .contains("payload[\"liveHtml\"] = json!(self.watch.live_pages() && !self.parked);"));
    }

    #[test]
    fn parses_bridge_events_safely() {
        assert!(matches!(
            parse_event(&json!({"type": "ready"})),
            Some(CanvasEvent::Ready)
        ));
        assert!(matches!(
            parse_event(&json!({"type": "at", "option": 1, "shot": 2, "time": 15})),
            Some(CanvasEvent::At {
                option: 1,
                shot: 2,
                time: Some(15),
            })
        ));
        assert!(parse_event(&json!({"type": "unknown"})).is_none());
    }

    // Mike, 16 Dec 2026: the old comparison board injected
    // `overscroll-behavior: contain !important` into card iframes, which
    // trapped mouse-wheel and trackpad scrolling inside any overflowing HTML
    // option in the review pane. Keep card iframes chaining scroll to the pane.
    #[test]
    fn card_iframe_guard_chains_overscroll_to_review_pane() {
        let webkit = include_str!("../../native/canvas_webkit.m");
        let start = webkit
            .find("static NSString *const TBSubframeClientGuard =")
            .expect("TBSubframeClientGuard");
        let end = webkit[start..]
            .find("static NSString *const TBSubframePageGuard =")
            .expect("TBSubframePageGuard");
        let guard = &webkit[start..start + end];
        assert!(
            !guard.contains("overscroll-behavior:contain"),
            "card guard must not trap overscroll inside review-pane iframes"
        );
        assert!(
            guard.contains("ensureCardStyles();")
                && guard.contains("if (isDirectCard) {")
                && guard.contains("html,body{overscroll-behavior:auto!important;}")
                && guard.contains("host.appendChild(s);"),
            "card guard should install overscroll chaining at the direct card boundary"
        );
    }
}
