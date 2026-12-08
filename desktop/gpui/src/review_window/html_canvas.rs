// Sealed macOS WKWebView host for the shared HTML comparison board
// (web/src/review-canvas-view.tsx, compiled into assets/review-canvas.html),
// and for a review beside the thread (web/src/review-pane-host.tsx, compiled
// into assets/review-pane.html; pane.rs), which is the same view showing
// another document.
//
// Keeps all path allowlisting, LocalPreview Site isolation, digest checking,
// and HTTP Range byte slicing in Rust; native/canvas_webkit.m is a thin
// WKWebView + WKURLSchemeHandler wrapper.
#![cfg(target_os = "macos")]

use futures::channel::mpsc;
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::fs::File;
use std::io::{Read as _, Seek as _, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use threadbear_core::local_preview::Site;
use threadbear_core::reducer::{DesignReview, ReviewDraft, UserMarkKind};

const CANVAS_HTML: &str = include_str!("../../assets/review-canvas.html");
const PANE_HTML: &str = include_str!("../../assets/review-pane.html");
const CAVEAT_FONT: &[u8] = include_bytes!("../../fonts/caveat/Caveat-Bold.ttf");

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
    ) -> *mut c_void;
    fn tb_canvas_place(handle: *mut c_void, x: f64, y: f64, w: f64, h: f64);
    fn tb_canvas_set_hidden(handle: *mut c_void, hidden: bool);
    fn tb_canvas_set_plain_scroll(handle: *mut c_void, plain: bool);
    fn tb_canvas_eval(handle: *mut c_void, js: *const c_char);
    fn tb_canvas_focus(handle: *mut c_void);
    fn tb_canvas_has_keyboard(handle: *mut c_void) -> bool;
    fn tb_canvas_edit(handle: *mut c_void, command: *const c_char) -> bool;
    fn tb_canvas_close(handle: *mut c_void);
    #[cfg(feature = "automation")]
    fn tb_canvas_debug_wheel(handle: *mut c_void, x: f64, y: f64, notches: i32);
    #[cfg(feature = "automation")]
    fn tb_canvas_debug_card_scrolls(handle: *mut c_void) -> *const c_char;
}

#[derive(Debug, Clone)]
pub(super) struct HtmlCanvasSnapshot {
    pub(super) stop: usize,
    pub(super) stops: usize,
    pub(super) lit: String,
    pub(super) roaming: bool,
    /// A fly to a stop or a place is still under way.
    pub(super) flying: bool,
    pub(super) camera: [f32; 3],
    pub(super) active_card: Option<(usize, usize)>,
    pub(super) playing: Option<String>,
    pub(super) live_cards: Vec<(usize, usize)>,
}

#[derive(Debug, Clone)]
pub(super) struct HtmlMarkRequest {
    pub(super) kind: UserMarkKind,
    pub(super) option_id: String,
    pub(super) shot: usize,
    pub(super) bbox: [f64; 4],
    pub(super) path: Vec<[f64; 2]>,
}

#[derive(Debug, Clone)]
pub(super) enum CanvasEvent {
    Ready,
    TogglePick(String),
    AddMark(HtmlMarkRequest),
    Snapshot(HtmlCanvasSnapshot),
    SetTool(String),
    Key(String),
    Focused(bool),
    /// What a review beside the thread is showing: the option, the shot in
    /// view, and how far into its clip or sound it is.
    At {
        option: usize,
        shot: usize,
        time: Option<u64>,
    },
}

/// Which document the view shows. The native side lets its main frame load
/// `index.html` and nothing else, so this is chosen here.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Document {
    Board,
    Pane,
}

#[derive(Clone)]
struct CardEntry {
    token: String,
    site: Arc<Site>,
    option: usize,
    shot: usize,
    path: PathBuf,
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
    document: Document,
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
                    match data.document {
                        Document::Board => CANVAS_HTML,
                        Document::Pane => PANE_HTML,
                    }
                    .as_bytes()
                    .to_vec(),
                    None,
                );
            }
            "fonts/Caveat-Bold.ttf" => {
                fill_response(out, 200, "font/ttf", None, None, CAVEAT_FONT.to_vec(), None);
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
    let asked = path_and_q.split('#').next().unwrap_or("");
    let rel_path = asked.split('?').next().unwrap_or("");
    // Pictures only from its own pictures' folder, which answers with what
    // the app made of the data: pictures written into the page, never one as
    // written, nor the page itself taken for a picture (WebKit decodes what
    // an `<img>` is given whatever its type: Gemini, Daybreak 236 review).
    let csp = format!(
        "default-src tb-card://{token} 'unsafe-inline' 'unsafe-eval' data: blob:; img-src tb-card://{token}/{CARD_PICTURES}; connect-src tb-card://{token} data: blob:; frame-src tb-card://{token}; worker-src blob:; form-action 'none'; base-uri 'none'; object-src 'none'"
    );
    if let Some(n) = rel_path.strip_prefix(CARD_PICTURES) {
        let made = (asked == rel_path)
            .then(|| threadbear_web::pictures::index(n))
            .flatten()
            .and_then(|n| card.pictures.made(n).ok());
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
        "togglePick" => Some(CanvasEvent::TogglePick(
            value.get("optionId")?.as_str()?.to_owned(),
        )),
        "setTool" => Some(CanvasEvent::SetTool(
            value.get("tool")?.as_str()?.to_owned(),
        )),
        "key" => Some(CanvasEvent::Key(value.get("key")?.as_str()?.to_owned())),
        "at" => Some(CanvasEvent::At {
            option: value.get("option")?.as_u64()? as usize,
            shot: value.get("shot")?.as_u64()? as usize,
            time: value.get("time").and_then(Value::as_u64),
        }),
        "addMark" => {
            let m = value.get("mark")?;
            let kind = match m.get("kind")?.as_str()? {
                "highlight" => UserMarkKind::Highlight,
                "pin" => UserMarkKind::Pin,
                _ => UserMarkKind::Circle,
            };
            let option_id = m.get("optionId")?.as_str()?.to_owned();
            let shot = m.get("shot")?.as_u64()? as usize;
            let b = m.get("box")?.as_array()?;
            if b.len() != 4 {
                return None;
            }
            let bbox = [
                b[0].as_f64()?,
                b[1].as_f64()?,
                b[2].as_f64()?,
                b[3].as_f64()?,
            ];
            let path = m
                .get("path")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| {
                            let pair = p.as_array()?;
                            Some([pair.first()?.as_f64()?, pair.get(1)?.as_f64()?])
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(CanvasEvent::AddMark(HtmlMarkRequest {
                kind,
                option_id,
                shot,
                bbox,
                path,
            }))
        }
        "snapshot" => {
            let s = value.get("snapshot")?;
            let stop = s.get("stop")?.as_u64()? as usize;
            let stops = s.get("stops")?.as_u64()? as usize;
            let lit = s
                .get("lit")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let roaming = s.get("roaming").and_then(Value::as_bool).unwrap_or(false);
            let flying = s.get("flying").and_then(Value::as_bool).unwrap_or(false);
            let cam = s.get("camera").and_then(Value::as_array);
            let camera = cam
                .filter(|c| c.len() == 3)
                .and_then(|c| {
                    Some([
                        c[0].as_f64()? as f32,
                        c[1].as_f64()? as f32,
                        c[2].as_f64()? as f32,
                    ])
                })
                .unwrap_or([0.4, 0., 0.]);
            let active_card = s
                .get("activeCard")
                .and_then(Value::as_array)
                .and_then(|a| Some((a.first()?.as_u64()? as usize, a.get(1)?.as_u64()? as usize)));
            let playing = s.get("playing").and_then(Value::as_str).map(str::to_owned);
            let live_cards = s
                .get("liveCards")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| {
                            let pair = item.as_array()?;
                            Some((
                                pair.first()?.as_u64()? as usize,
                                pair.get(1)?.as_u64()? as usize,
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(CanvasEvent::Snapshot(HtmlCanvasSnapshot {
                stop,
                stops,
                lit,
                roaming,
                flying,
                camera,
                active_card,
                playing,
                live_cards,
            }))
        }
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
extern "C" fn tb_canvas_on_focus(instance_id: u64, focused: bool) {
    if let Some(tx) = SENDERS
        .lock()
        .ok()
        .and_then(|m| m.get(&instance_id).cloned())
    {
        let _ = tx.unbounded_send(CanvasEvent::Focused(focused));
    }
}

/// Whether this Mac can run the sealed WKWebView comparison board (macOS 14+ with WebRTC lock).
pub(super) fn supported() -> bool {
    // SAFETY: Pure capability query on AppKit/WebKit.
    unsafe { tb_canvas_supported() }
}

fn sha256_hex_bounded(path: &Path, limit: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut buf = Vec::with_capacity(meta.len().min(limit) as usize);
    let mut reader = file.take(limit.saturating_add(1));
    reader.read_to_end(&mut buf).ok()?;
    if (buf.len() as u64) > limit {
        return None;
    }
    Some(threadbear_core::local_preview::digest(&buf))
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

fn build_serve_data(
    document: Document,
    session_token: &str,
    review: &DesignReview,
) -> (ServeData, HashMap<(usize, usize), String>) {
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
                            card_urls.insert((oi, si), card_url);
                            let pictures = threadbear_web::pictures::Shelf::at(format!(
                                "tb-card://{token}/{}",
                                CARD_PICTURES.trim_end_matches('/')
                            ));
                            cards.insert(
                                token.clone(),
                                CardEntry {
                                    pictures,
                                    token,
                                    site: Arc::new(site),
                                    option: oi,
                                    shot: si,
                                    path: real_path,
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
            document,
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
    document: Document,
    instance_id: u64,
    session_token: String,
    handle: *mut c_void,
    ready: bool,
    frame: Cell<(f32, f32, f32, f32)>,
    hidden: Cell<bool>,
    review_key: String,
    card_urls: HashMap<(usize, usize), String>,
    last_sync: String,
    pending_commands: Vec<Value>,
}

impl HtmlCanvas {
    pub(super) fn open(
        parent: *mut c_void,
        review: &DesignReview,
    ) -> Option<(HtmlCanvas, mpsc::UnboundedReceiver<CanvasEvent>)> {
        Self::open_document(Document::Board, parent, review)
    }

    /// The view for a review beside the thread: the pane's document, which
    /// scrolls as a page does.
    pub(super) fn open_pane(
        parent: *mut c_void,
        review: &DesignReview,
    ) -> Option<(HtmlCanvas, mpsc::UnboundedReceiver<CanvasEvent>)> {
        let opened = Self::open_document(Document::Pane, parent, review)?;
        // SAFETY: the handle was made just now, on the main thread.
        unsafe { tb_canvas_set_plain_scroll(opened.0.handle, true) };
        Some(opened)
    }

    fn open_document(
        document: Document,
        parent: *mut c_void,
        review: &DesignReview,
    ) -> Option<(HtmlCanvas, mpsc::UnboundedReceiver<CanvasEvent>)> {
        if parent.is_null() || !supported() {
            return None;
        }
        let instance_id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let session_token = random_token();
        let (serve_data, card_urls) = build_serve_data(document, &session_token, review);
        let (tx, rx) = mpsc::unbounded();
        if let Ok(mut reg) = REGISTRY.lock() {
            reg.insert(instance_id, Arc::new(serve_data));
        }
        if let Ok(mut senders) = SENDERS.lock() {
            senders.insert(instance_id, tx);
        }
        let token_c = CString::new(session_token.as_str()).ok()?;
        // SAFETY: `parent` is the window's NSView on the main thread; `token_c` is valid UTF-8.
        let handle = unsafe { tb_canvas_create(parent, instance_id, token_c.as_ptr()) };
        if handle.is_null() {
            if let Ok(mut reg) = REGISTRY.lock() {
                reg.remove(&instance_id);
            }
            if let Ok(mut senders) = SENDERS.lock() {
                senders.remove(&instance_id);
            }
            return None;
        }
        Some((
            HtmlCanvas {
                document,
                instance_id,
                session_token,
                handle,
                ready: false,
                frame: Cell::new((0., 0., 0., 0.)),
                hidden: Cell::new(true),
                review_key: match document {
                    Document::Board => format!("{}:{}", review.id, review.revision),
                    Document::Pane => pane_key(review),
                },
                card_urls,
                last_sync: String::new(),
                pending_commands: Vec::new(),
            },
            rx,
        ))
    }

    pub(super) fn mark_ready(&mut self) {
        self.ready = true;
        self.last_sync.clear();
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

    pub(super) fn has_keyboard(&self) -> bool {
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_has_keyboard(self.handle) }
    }

    pub(super) fn focus(&self) {
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_focus(self.handle) };
    }

    pub(super) fn edit(&self, command: &str) -> bool {
        let Ok(c) = CString::new(command) else {
            return false;
        };
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_edit(self.handle, c.as_ptr()) }
    }

    /// Checks whether any sealed HTML card file changed on disk since activation.
    /// Revokes changed cards so they fall back cleanly to their still.
    pub(super) fn check_changed_cards(&mut self) -> Option<String> {
        let data = REGISTRY
            .lock()
            .ok()
            .and_then(|reg| reg.get(&self.instance_id).cloned())?;
        let mut changed: Option<(String, (usize, usize), String)> = None;
        for card in data.cards.values() {
            let now = sha256_hex_bounded(&card.path, MAX_CARD_HTML_BYTES);
            if now.as_deref() != Some(card.digest.as_str()) {
                let name =
                    threadbear_core::highlights::last_component(&card.path.to_string_lossy())
                        .to_owned();
                changed = Some((card.token.clone(), (card.option, card.shot), name));
                break;
            }
        }
        let (bad_token, key, name) = changed?;
        self.card_urls.remove(&key);
        if let Ok(mut reg) = REGISTRY.lock() {
            if let Some(old) = reg.get(&self.instance_id).cloned() {
                let mut new_cards = old.cards.clone();
                new_cards.remove(&bad_token);
                reg.insert(
                    self.instance_id,
                    Arc::new(ServeData {
                        document: old.document,
                        session_token: old.session_token.clone(),
                        stills: old.stills.clone(),
                        made: old.made.clone(),
                        media: old.media.clone(),
                        cards: new_cards,
                    }),
                );
            }
        }
        self.last_sync.clear();
        Some(name)
    }

    pub(super) fn sync(
        &mut self,
        review: &DesignReview,
        draft: &ReviewDraft,
        dark: bool,
        tool: &str,
        show_notes: bool,
        initial_focus: Option<(usize, usize)>,
    ) -> bool {
        self.serve(review);
        if !self.ready {
            return false;
        }
        let payload = self.build_sync_payload(review, draft, dark, tool, show_notes, initial_focus);
        self.send_sync(&payload)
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
        let mut payload =
            self.build_sync_payload(review, &ReviewDraft::default(), dark, "", true, None);
        payload["option"] = json!(option);
        payload["marks"] = json!(marks);
        payload["colors"] = colors.clone();
        self.send_sync(&payload)
    }

    /// The files this review's document may read, made again when the review changes.
    fn serve(&mut self, review: &DesignReview) {
        let next_key = match self.document {
            Document::Board => format!("{}:{}", review.id, review.revision),
            // A tick is a new revision, and new addresses for the option's
            // pages would load them again under the pointer: the pane keeps
            // them while the files are the same.
            Document::Pane => pane_key(review),
        };
        if next_key != self.review_key {
            let (mut serve_data, card_urls) =
                build_serve_data(self.document, &self.session_token, review);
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
        if !self.ready {
            self.pending_commands.push(cmd);
            return;
        }
        self.eval(&format!("window.__tbCanvas?.command({cmd});"));
    }

    /// For specs: mouse-wheel notches at a point on the board, as fractions
    /// of its width and height, through the window's own event dispatch.
    #[cfg(feature = "automation")]
    pub(super) fn debug_wheel(&self, fx: f64, fy: f64, notches: i32) {
        let (_, _, w, h) = self.frame.get();
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe {
            tb_canvas_debug_wheel(self.handle, fx * f64::from(w), fy * f64::from(h), notches)
        };
    }

    /// For specs: how far each live card's page has scrolled, as
    /// `[option, shot, scrollTop]`. Lags a call behind (see the native side).
    #[cfg(feature = "automation")]
    pub(super) fn debug_card_scrolls(&self) -> Vec<(usize, usize, f64)> {
        // SAFETY: `self.handle` is owned by `self` on the main thread; the
        // string stays valid until the next call, and is copied here.
        let json = unsafe {
            let ptr = tb_canvas_debug_card_scrolls(self.handle);
            if ptr.is_null() {
                return Vec::new();
            }
            std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned()
        };
        let Ok(Value::Object(by_token)) = serde_json::from_str::<Value>(&json) else {
            return Vec::new();
        };
        let mut out: Vec<(usize, usize, f64)> = self
            .card_urls
            .iter()
            .filter_map(|(&(o, s), url)| {
                let token = url.strip_prefix("tb-card://")?.split('/').next()?;
                Some((o, s, by_token.get(token)?.as_f64()?))
            })
            .collect();
        out.sort_by_key(|&(o, s, _)| (o, s));
        out
    }

    fn eval(&self, js: &str) {
        let Ok(c) = CString::new(js) else {
            return;
        };
        // SAFETY: `self.handle` is owned by `self` on the main thread.
        unsafe { tb_canvas_eval(self.handle, c.as_ptr()) };
    }
}

impl Drop for HtmlCanvas {
    fn drop(&mut self) {
        if let Ok(mut reg) = REGISTRY.lock() {
            reg.remove(&self.instance_id);
        }
        if let Ok(mut senders) = SENDERS.lock() {
            senders.remove(&self.instance_id);
        }
        if !self.handle.is_null() {
            // SAFETY: `self.handle` was created by `tb_canvas_create` and is released once here.
            unsafe { tb_canvas_close(self.handle) };
            self.handle = std::ptr::null_mut();
        }
    }
}

impl HtmlCanvas {
    fn build_sync_payload(
        &self,
        review: &DesignReview,
        draft: &ReviewDraft,
        dark: bool,
        tool: &str,
        show_notes: bool,
        initial_focus: Option<(usize, usize)>,
    ) -> Value {
        let session_token = &self.session_token;
        let card_urls = &self.card_urls;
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
                        let still_url = format!("tb-canvas://{session_token}/still/{oi}/{si}");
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
                        if let Some(card_url) = card_urls.get(&(oi, si)) {
                            pic_entry["cardUrl"] = json!(card_url);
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

                        let marks: Vec<Value> = shot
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
                            "preview": true,
                            "marks": marks,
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
                // The board has one place for an option's words, so each
                // shot's note goes there with it; the pane has a place
                // under each shot.
                let note = match self.document {
                    Document::Board => opt.words(),
                    Document::Pane => opt.note.clone(),
                };
                if let Some(note) = note {
                    opt_obj["note"] = json!(note);
                }
                opt_obj
            })
            .collect();

        let draft_marks: Vec<Value> = draft
            .marks
            .iter()
            .map(|m| {
                json!({
                    "n": m.n,
                    "kind": m.kind.name(),
                    "optionId": m.option_id,
                    "shot": m.shot,
                    "box": m.bbox,
                    "path": m.path,
                })
            })
            .collect();

        let mut review_obj = json!({
            "id": review.id,
            "title": review.title,
            "status": review.status,
            "revision": review.revision,
            "canMark": true,
            "options": options,
            "draft": { "notes": {} },
        });
        if let Some(note) = &review.note {
            review_obj["note"] = json!(note);
        }
        if let Some(rec) = &review.recommended {
            review_obj["recommended"] = json!(rec);
        }

        let draft_obj = json!({
            "pickedId": draft.picked_id(),
            "pickedIds": draft.picked_ids,
            "notes": draft.notes,
            "reply": draft.reply,
            "none": draft.none,
            "marks": draft_marks,
        });

        json!({
            "review": review_obj,
            "draft": draft_obj,
            "pictures": pictures,
            "theme": if dark { "dark" } else { "light" },
            "tool": tool,
            "showNotes": show_notes,
            "canMark": true,
            "liveHtml": true,
            "initialFocus": initial_focus.map(|(o, s)| json!([o, s])),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_event, parse_range, sha256_hex_bounded, CanvasEvent, RANGE_CHUNK_MAX};
    use serde_json::json;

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
                document: super::Document::Board,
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
        assert!(card.contains("img-src tb-card://{token}/{CARD_PICTURES};"));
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

    #[test]
    fn bounded_digest_rejects_oversized_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("card.html");
        std::fs::write(&file, b"0123456789").expect("write");
        assert!(sha256_hex_bounded(&file, 10).is_some());
        assert!(sha256_hex_bounded(&file, 9).is_none());
    }

    #[test]
    fn parses_bridge_events_safely() {
        assert!(matches!(
            parse_event(&json!({"type": "ready"})),
            Some(CanvasEvent::Ready)
        ));
        assert!(matches!(
            parse_event(&json!({"type": "togglePick", "optionId": "A"})),
            Some(CanvasEvent::TogglePick(id)) if id == "A"
        ));
        assert!(parse_event(&json!({"type": "unknown"})).is_none());
        assert!(matches!(
            parse_event(&json!({
                "type": "addMark",
                "mark": { "kind": "circle", "optionId": "B", "shot": 1, "box": [0.1, 0.2, 0.5, 0.6], "path": [[0.1, 0.2]] }
            })),
            Some(CanvasEvent::AddMark(m)) if m.option_id == "B" && m.shot == 1
        ));
    }
}
