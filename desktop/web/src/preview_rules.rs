// What a local page previewed in the app may do (file.htmlpreview,
// review.media), with nothing of Chromium's in it so it's tested
// on any system. mac/preview.rs acts on them. The Swift app's
// LocalPreviewSchemeHandler and PreviewSandbox, moved onto Chromium:
//
// - The page is served from an address of its own, `https://<token>.preview.
//   threadbear.invalid/<page>`, which only that page's view answers, from its
//   `Site` (threadbear_core::local_preview): the page and the passive assets
//   it names in its folder, nothing else. `.invalid` never resolves, the
//   sealed context's proxy goes nowhere, and every other request from the
//   view is cancelled before it starts, so nothing reaches the network.
//   A token per view keeps two previews' files apart, as the Swift app's did.
// - Its main frame shows that page and nothing else: no link, form, refresh or
//   script takes it anywhere. A frame inside it may be its own origin (which
//   serves only the page and its assets) or the page's own about:blank or
//   srcdoc; a data: html frame only while scripts are off.
// - No picture reaches Chromium as a file or a page holds it (Daybreak 238):
//   its pictures come only from its own origin, where a picture is answered
//   with what the app made of it within its budget (pictures.rs), and from
//   the app's picture address for the data: pictures written into its page
//   and stylesheets, taken onto the view's shelf. No data: or blob: picture,
//   and a script can't decode a Blob of its own making
//   (`createImageBitmap`, `ImageDecoder`) where the guard runs.
// - Every answer carries `policy` as its Content-Security-Policy, which a
//   page can't loosen.
// - Scripts run automatically once Chromium is sandboxed; the page is served
//   only while its scanned bytes match (`Site::page_digest`), and
//   `CLIPBOARD_GUARD` and `COPY_GUARD` run before its own.
use crate::pictures::{token, Shelf};
use std::sync::Arc;
use threadbear_core::local_preview::Site;

/// The host every preview's token is under. `.invalid` is reserved never to
/// resolve (RFC 2606).
pub const PREVIEW_DOMAIN: &str = "preview.threadbear.invalid";

/// A page to preview: its site, and whether its scripts run.
#[derive(Clone)]
pub struct PreviewSite {
    pub site: Arc<Site>,
    pub scripts: bool,
    /// A live page in the transcript (live_pages.rs, the livePages
    /// experiment): its scripts run, and may start workers the page makes
    /// itself (blob:), as three.js does to decode a model. A dedicated worker
    /// has no DOM, clipboard or WebRTC, and its requests are the view's,
    /// held to `connect-src 'self'` and `may_request` like the page's.
    pub workers: bool,
    /// The view's own origin, `https://<token>.preview.threadbear.invalid`.
    pub origin: String,
    /// Its pictures, made fit for the browser and held while it's open.
    pub shelf: Arc<Shelf>,
}

impl PreviewSite {
    /// A fresh origin for `site`: each view gets its own.
    pub fn new(site: Arc<Site>, scripts: bool) -> PreviewSite {
        PreviewSite {
            site,
            scripts,
            workers: false,
            origin: format!("https://{}.{PREVIEW_DOMAIN}", token()),
            shelf: Shelf::new(),
        }
    }

    /// A live page: scripts on, with workers of its own making.
    pub fn live(site: Arc<Site>) -> PreviewSite {
        PreviewSite {
            workers: true,
            ..PreviewSite::new(site, true)
        }
    }

    /// The page's address.
    pub fn page_url(&self) -> String {
        format!("{}/{}", self.origin, encode_path(&self.site.page))
    }
}

impl std::fmt::Debug for PreviewSite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreviewSite")
            .field("page", &self.site.page)
            .field("scripts", &self.scripts)
            .field("workers", &self.workers)
            .field("origin", &self.origin)
            .finish()
    }
}

impl PartialEq for PreviewSite {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.site, &other.site)
            && self.scripts == other.scripts
            && self.workers == other.workers
            && self.origin == other.origin
    }
}

impl Eq for PreviewSite {}

/// A file name for an address's path: each byte that isn't plainly safe
/// escaped, `/` kept.
pub fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~/".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The Content-Security-Policy every answer carries. Inline styles stay, for
/// mockups; everything else is the view's own origin, or data: and blob: made
/// on the page. A page running its scripts gets frames of its own origin
/// only, so a script can't make a data: or blob: frame to run in where the
/// guards might not be. Workers only for a live page (`PreviewSite::workers`),
/// and only ones it makes itself.
pub fn policy(scripts: bool, workers: bool) -> String {
    let frames = if scripts {
        "frame-src 'self'"
    } else {
        "frame-src 'self' data: blob:"
    };
    let workers = if scripts && workers {
        "worker-src blob:"
    } else {
        "worker-src 'none'"
    };
    let pictures = format!("img-src 'self' {}", threadbear_core::data_pictures::ORIGIN);
    [
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
        &pictures,
        "connect-src 'self'",
        "form-action 'none'",
        frames,
        "base-uri 'none'",
        "object-src 'none'",
        workers,
    ]
    .join("; ")
}

/// The Permissions-Policy every answer carries: no clipboard, camera,
/// microphone, screen capture or the like for the page or any frame in it,
/// below the guards, in Chromium itself.
pub const PERMISSIONS: &str = "clipboard-read=(), clipboard-write=(), camera=(), microphone=(), display-capture=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), payment=(), publickey-credentials-get=()";

/// Whether the view's frame may show `url`: the main frame its own page (a
/// jump to a place on it included) or a blank page; a frame inside it its own
/// origin or a blank or srcdoc page, and data: or blob: while scripts are off.
pub fn may_browse(url: &str, site: &PreviewSite, main: bool) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    if lower == "about:blank" {
        return true;
    }
    if main {
        let without_place = url.split('#').next().unwrap_or(url);
        return without_place == site.page_url();
    }
    if lower == "about:srcdoc" || own_path(url, &site.origin).is_some() {
        return true;
    }
    // Not a data: picture as a frame of its own, which Chromium would decode
    // (Daybreak 238); a blob: one needs a script to make.
    !site.scripts && lower.starts_with("data:text/html")
}

/// Whether a request from the view may start at all: its own origin, or
/// what's made on the page. Everything else is cancelled.
pub fn may_request(url: &str, site: &PreviewSite) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    own_path(url, &site.origin).is_some()
        || crate::pictures::find(url).is_some_and(|(shelf, _)| Arc::ptr_eq(&shelf, &site.shelf))
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower == "about:blank"
        || lower == "about:srcdoc"
}

/// The path `url` asks for on `origin`, decoded, without its query or
/// fragment, or None for another origin, a user or port in it, or an escape
/// that doesn't decode. What `Site::serve` is then asked for.
pub fn own_path(url: &str, origin: &str) -> Option<String> {
    let rest = url.strip_prefix(origin)?;
    // `https://<token>.preview.threadbear.invalid.evil` or `...:8443` aren't it.
    if !rest.starts_with('/') {
        return None;
    }
    let path = rest.split(['?', '#']).next().unwrap_or(rest);
    threadbear_core::local_preview::percent_decode(path)
}

/// What the view is answered with for `asked` (its address, query and all)
/// at `path` on its site, or None for a 404. A picture (`picture`: asked for
/// as one, or a picture file however asked for) only as the app made it fit
/// (pictures.rs), never the file's bytes; a page or stylesheet with its
/// data: pictures taken onto the view's shelf; anything else as served.
/// Blocks for a picture: never on Chromium's IO thread.
pub fn answer_for(
    preview: &PreviewSite,
    asked: &str,
    path: &str,
    picture: bool,
) -> Option<(String, Arc<[u8]>)> {
    let served = preview.site.serve_asked(asked, path)?;
    if picture || served.mime.starts_with("image/") {
        let made = preview.shelf.bound(asked, &served.data).ok()?;
        return Some(("image/png".into(), made.png.clone()));
    }
    if served.mime.starts_with("text/html") || served.mime.starts_with("text/css") {
        if let Ok(text) = std::str::from_utf8(&served.data) {
            let taken = preview.shelf.take_from(text);
            return Some((served.mime, Arc::from(taken.into_bytes())));
        }
    }
    Some((served.mime, served.data))
}

/// What `url` asks for on `origin` as the browser spelled it, query and all
/// but without a fragment (which never reaches a request): the key the
/// preview's budget counts by (`Site::serve_asked`). None for another origin.
pub fn asked_address(url: &str, origin: &str) -> Option<String> {
    let rest = url.strip_prefix(origin)?;
    if !rest.starts_with('/') {
        return None;
    }
    Some(rest.split('#').next().unwrap_or(rest).to_owned())
}

/// Run in the page's own world in every frame before its scripts, while they
/// run: no Clipboard API, and no `execCommand('copy')` or `'cut'`, either of
/// which a script can use on any click to put what it read on the clipboard;
/// and no WebRTC, whose connections go round the proxy and the request
/// handlers (the Swift app turns it off in WebKit; Grok's review, 13 Nov).
/// Not configurable once set, and everything the wrapper uses is taken before
/// the page's scripts can replace it.
pub const CLIPBOARD_GUARD: &str = r#"(() => {
  try { delete Navigator.prototype.clipboard; } catch (_) {}
  try { Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: false }); } catch (_) {}
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCRtpSender', 'RTCRtpReceiver', 'RTCIceCandidate', 'RTCSessionDescription']) {
    try { delete globalThis[name]; } catch (_) {}
    try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch (_) {}
  }
  // No decoding a Blob a script made (Daybreak 238): pictures reach
  // Chromium only as the app made them. The brand check is Blob's own
  // getter, so another frame's Blob or a lying toStringTag doesn't pass.
  // A worker the page starts (a live page's, which three.js uses) runs this
  // same guard before its own code, and so does any worker it starts in
  // turn: its script is loaded by a first one that guards it, then imports
  // it (the scanner's verify of Daybreak 238).
  (function pictureGuard() {
    const g = globalThis, define = Object.defineProperty, reflect = Reflect.apply, construct = Reflect.construct;
    try { delete g.ImageDecoder; } catch (_) {}
    try { define(g, 'ImageDecoder', { value: undefined, writable: false, configurable: false }); } catch (_) {}
    const bitmap = g.createImageBitmap, sizeOf = Object.getOwnPropertyDescriptor(Blob.prototype, 'size').get;
    const isBlob = (x) => { try { reflect(sizeOf, x, []); return true; } catch (_) { return false; } };
    if (bitmap) {
      try { define(g, 'createImageBitmap', { value: function (source) {
        if (isBlob(source)) return Promise.reject(new TypeError('Not available to this page.'));
        return reflect(bitmap, this, arguments);
      }, writable: false, configurable: false }); } catch (_) {}
    }
    const source = '(' + reflect(Function.prototype.toString, pictureGuard, []) + ')();';
    const MadeBlob = g.Blob, Address = g.URL, objectAddress = Address && Address.createObjectURL;
    const where = g.location && g.location.href, quote = JSON.stringify, text = String, iterator = Symbol.iterator;
    // The first script as one part, by an iterator of its own: the page's
    // can't swap what Blob reads in.
    const onePart = (boot) => {
      const parts = [boot];
      define(parts, iterator, { value: () => {
        let given = false;
        return { next: () => given ? { value: undefined, done: true } : (given = true, { value: boot, done: false }) };
      } });
      return parts;
    };
    // The worker's own script is read once the guard has run, later than
    // Chromium would have: a page that lets go of its address straight
    // after starting the worker (as Vite's inline workers do) has it let go
    // a minute later instead.
    const forget = Address && Address.revokeObjectURL, later = g.setTimeout, started = new Set();
    const add = Set.prototype.add, has = Set.prototype.has, drop = Set.prototype.delete;
    if (forget) {
      try { define(Address, 'revokeObjectURL', { value: function (url) {
        const href = text(url);
        if (!reflect(has, started, [href])) return reflect(forget, Address, [href]);
        reflect(drop, started, [href]);
        reflect(later, g, [() => reflect(forget, Address, [href]), 60000]);
      }, writable: false, configurable: false }); } catch (_) {}
    }
    for (const name of ['Worker', 'SharedWorker']) {
      const Real = g[name];
      if (typeof Real !== 'function') continue;
      const Guarded = function (url, options) {
        if (!new.target) throw new TypeError("Failed to construct '" + name + "': Please use the 'new' operator.");
        const href = new Address(text(url), where).href;
        const module = options !== null && typeof options === 'object' && options.type === 'module';
        // A module's own imports would run before this guard: it's imported
        // once the guard has run, as a classic script is.
        // Awaited, so the worker's first messages wait for its own script's
        // listener, as they would have.
        const boot = source + (module ? 'await import(' + quote(href) + ');' : 'importScripts(' + quote(href) + ');');
        const first = reflect(objectAddress, Address, [new MadeBlob(onePart(boot), { type: 'text/javascript' })]);
        reflect(add, started, [href]);
        if (forget) reflect(later, g, [() => reflect(forget, Address, [first]), 60000]);
        return construct(Real, [first, options], new.target === Guarded ? Real : new.target);
      };
      Guarded.prototype = Real.prototype;
      // Nor the real one from a worker's own constructor.
      try { define(Real.prototype, 'constructor', { value: Guarded, writable: false, configurable: false }); } catch (_) {}
      try { define(g, name, { value: Guarded, writable: false, configurable: false }); } catch (_) {}
    }
  })();
  // No print dialog over the app (the second review of live pages, 19 Nov).
  try { Object.defineProperty(globalThis, 'print', { value: () => {}, writable: false, configurable: false }); } catch (_) {}
  const exec = Document.prototype.execCommand;
  const apply = Reflect.apply, toString = String, lower = String.prototype.toLowerCase;
  Object.defineProperty(Document.prototype, 'execCommand', {
    value: function (command, showUI, value) {
      const name = toString(command);
      const key = apply(lower, name, []);
      if (key === 'copy' || key === 'cut') return false;
      return apply(exec, this, arguments.length > 2 ? [name, showUI, value] : arguments.length > 1 ? [name, showUI] : [name]);
    },
    writable: false, configurable: false,
  });
})();"#;

/// Run in a world of its own in every frame, first, while the page's scripts
/// run (so the page can't reach these listeners): nothing is dragged or
/// copied out of the page, as a script can read the assets the page names
/// and hand them to a drag or a copy, which go through the system rather
/// than the network.
pub const COPY_GUARD: &str = r#"(() => {
  for (const type of ['dragstart', 'copy', 'cut']) {
    addEventListener(type, (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
  }
})();"#;

#[cfg(test)]
mod tests {
    use super::*;

    // Local previews are unix only (Site::new is None elsewhere), so are
    // the tests that need one: requests_stay_on_its_origin, without the
    // mark, failed main's Windows run (22 Nov).
    #[cfg(unix)]
    fn preview(scripts: bool) -> PreviewSite {
        let dir =
            std::env::temp_dir().join(format!("preview-rules-{}-{}", std::process::id(), token()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("my page.html"), "<p>hi</p>").unwrap();
        let site = Site::new(&dir.join("my page.html"), None).expect("a site");
        PreviewSite::new(Arc::new(site), scripts)
    }

    #[cfg(unix)]
    #[test]
    fn each_view_has_its_own_origin() {
        let (a, b) = (preview(false), preview(false));
        assert_ne!(a.origin, b.origin);
        assert!(
            a.origin.starts_with("https://") && a.origin.ends_with(".preview.threadbear.invalid")
        );
        assert_eq!(a.page_url(), format!("{}/my%20page.html", a.origin));
    }

    #[cfg(unix)]
    #[test]
    fn the_main_frame_shows_its_page_and_nothing_else() {
        let p = preview(false);
        assert!(may_browse(&p.page_url(), &p, true));
        assert!(
            may_browse(&format!("{}#section", p.page_url()), &p, true),
            "a jump to a place on it"
        );
        assert!(may_browse("about:blank", &p, true));
        for away in [
            "https://example.com/",
            "file:///etc/passwd",
            "data:text/html,hi",
            &format!("{}/other.html", p.origin),
            &format!("{}?x=1", p.page_url()),
            "javascript:alert(1)",
            &format!("{}.evil.com/my%20page.html", p.origin),
        ] {
            assert!(!may_browse(away, &p, true), "{away}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn frames_inside_stay_on_its_origin() {
        let (off, on) = (preview(false), preview(true));
        assert!(may_browse(&format!("{}/pic.png", off.origin), &off, false));
        assert!(may_browse("about:srcdoc", &off, false));
        assert!(
            may_browse("data:text/html,x", &off, false),
            "scripts off: harmless"
        );
        assert!(
            !may_browse("data:text/html,x", &on, false),
            "scripts on: not a frame the guards might miss"
        );
        assert!(!may_browse("blob:https://x/1", &on, false));
        assert!(!may_browse("https://example.com/", &off, false));
        assert!(
            !may_browse(
                &format!("{}/x", on.origin.replace("https://", "https://a")),
                &on,
                false
            ),
            "another token"
        );
    }

    #[cfg(unix)]
    /// The budget's key keeps the query (Daybreak 168): `big.png?1` and
    /// `big.png?2` are two requests for one file.
    #[test]
    fn the_address_asked_keeps_its_query() {
        let p = preview(false);
        let o = &p.origin;
        assert_eq!(
            asked_address(&format!("{o}/big.png?1"), o).as_deref(),
            Some("/big.png?1")
        );
        assert_eq!(
            asked_address(&format!("{o}/big.png?1#top"), o).as_deref(),
            Some("/big.png?1")
        );
        assert_eq!(
            own_path(&format!("{o}/big.png?1"), o).as_deref(),
            Some("/big.png")
        );
        assert_eq!(asked_address(&format!("{o}.evil/x"), o), None);
        assert_eq!(asked_address("https://example.com/x", o), None);
    }

    #[cfg(unix)]
    #[test]
    fn requests_stay_on_its_origin() {
        let p = preview(false);
        assert!(may_request(&format!("{}/a/b.png?v=1", p.origin), &p));
        assert!(may_request("data:image/png;base64,AA", &p));
        for away in [
            "https://example.com/x.png",
            "http://127.0.0.1:9/",
            "ws://x/",
            "file:///etc/hosts",
            &format!("{}:443/x", p.origin),
            &format!("{}.x/y", p.origin),
            "chrome://settings",
        ] {
            assert!(!may_request(away, &p), "{away}");
        }
    }

    // Daybreak 238: a local page's pictures come only from its own origin,
    // where the app answers with what it made of each within its budget, and
    // from its own shelf on the app's picture address; a data: or blob:
    // picture is refused by its policy, in a frame as well, and a script
    // can't decode a Blob it made.
    #[cfg(unix)]
    #[test]
    fn data_and_blob_pictures_cant_go_round_the_budget() {
        let (p, other) = (preview(true), preview(true));
        for scripts in [true, false] {
            for workers in [true, false] {
                let policy = policy(scripts, workers);
                let img = policy
                    .split(';')
                    .map(str::trim)
                    .find(|d| d.starts_with("img-src"))
                    .expect("an img-src of its own, not default-src's data: and blob:");
                assert_eq!(
                    img,
                    format!("img-src 'self' {}", threadbear_core::data_pictures::ORIGIN)
                );
            }
        }
        let on_shelf = p.shelf.address(0);
        assert!(may_request(&on_shelf, &p));
        assert!(!may_request(&on_shelf, &other), "another view's shelf");
        let off = preview(false);
        assert!(!may_browse("data:image/png;base64,AAAA", &off, false));
        assert!(!may_browse("DATA:image/svg+xml,<svg/>", &off, false));
        assert!(!may_browse("blob:https://x/1", &off, false));
        assert!(may_browse("data:text/html,<p>x", &off, false));
        for decodes in [
            "ImageDecoder",
            "createImageBitmap",
            "isBlob(source)",
            "'Worker', 'SharedWorker'",
        ] {
            assert!(CLIPBOARD_GUARD.contains(decodes), "{decodes}");
        }
        // A picture file is one the app makes fit before Chromium has it.
        for name in [
            "a.png", "b.JPG", "c.avif", "d.ico", "e.heic", "f.webp", "g.gif", "h.bmp",
        ] {
            assert!(
                threadbear_core::local_preview::is_picture_name(name),
                "{name}"
            );
        }
        assert!(!threadbear_core::local_preview::is_picture_name("x.css"));
    }

    // Daybreak 238: what a local page's view is handed of its pictures,
    // with a stand-in for the app's bounder (the real one's refusals, over
    // 64 million pixels or a kind it doesn't read, are fit_picture's tests).
    #[cfg(unix)]
    #[test]
    fn a_local_pages_pictures_reach_chromium_only_as_the_app_made_them() {
        use base64::Engine as _;
        const PNG: &[u8] = b"\x89PNG\r\n\x1a\nraw";
        crate::pictures::tests::stand_in_bounder();
        let b64 = base64::engine::general_purpose::STANDARD.encode(PNG);
        let dir = std::env::temp_dir().join(format!(
            "preview-pictures-{}-{}",
            std::process::id(),
            token()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("page.html"),
            format!(
                "<link rel=stylesheet href=s.css><img src=a.png><img src=b.avif>\
                 <img src=f.woff><img src=\"data:image/png;base64,{b64}\">"
            ),
        )
        .unwrap();
        std::fs::write(
            dir.join("s.css"),
            format!("body {{ background: url(data:image/png;base64,{b64}) }}"),
        )
        .unwrap();
        std::fs::write(dir.join("a.png"), PNG).unwrap();
        std::fs::write(dir.join("b.avif"), b"not one the app reads").unwrap();
        std::fs::write(dir.join("f.woff"), b"wOFFfont").unwrap();
        let site = Site::new(&dir.join("page.html"), None).expect("a site");
        let p = PreviewSite::new(Arc::new(site), false);
        let answer = |path: &str, picture: bool| answer_for(&p, path, path, picture);
        // The page and its stylesheet, their data: pictures on the shelf.
        let (mime, page) = answer("/page.html", false).unwrap();
        let page = String::from_utf8(page.to_vec()).unwrap();
        assert!(mime.starts_with("text/html"));
        assert!(!page.contains("data:image"), "{page}");
        assert!(page.contains(&p.shelf.address(0)), "{page}");
        let (_, css) = answer("/s.css", false).unwrap();
        let css = String::from_utf8(css.to_vec()).unwrap();
        assert!(
            !css.contains("data:") && css.contains(&p.shelf.address(0)),
            "{css}"
        );
        assert_eq!(
            &*p.shelf.made(0).unwrap().png,
            [b"made:".as_slice(), PNG].concat()
        );
        // A picture file, asked for any way: what the app made, never its bytes.
        for picture in [true, false] {
            let (mime, png) = answer("/a.png", picture).unwrap();
            assert_eq!(mime, "image/png");
            assert_eq!(&*png, [b"made:".as_slice(), PNG].concat());
        }
        // One the app won't make fit is a 404, not left to Chromium.
        assert!(answer("/b.avif", false).is_none());
        // Nor is a file a picture is asked for as handed over unmade.
        assert!(answer("/f.woff", true).is_none());
        assert_eq!(&*answer("/f.woff", false).unwrap().1, b"wOFFfont");
    }

    #[test]
    fn a_pictures_number_has_one_spelling() {
        use crate::pictures::index;
        assert_eq!(index("0"), Some(0));
        assert_eq!(index("12"), Some(12));
        for other in ["", "+0", "-1", "00", "01", " 1", "1 ", "1e2", "\u{0661}"] {
            assert_eq!(index(other), None, "{other:?}");
        }
    }

    #[test]
    fn paths_are_decoded_and_cut() {
        let origin = "https://abc.preview.threadbear.invalid";
        assert_eq!(
            own_path(&format!("{origin}/my%20pic.png?v=2#x"), origin).as_deref(),
            Some("/my pic.png")
        );
        assert_eq!(
            own_path(&format!("{origin}/a%00.png"), origin).as_deref(),
            Some("/a\0.png"),
            "decoded, for the site to refuse"
        );
        assert_eq!(own_path(&format!("{origin}/bad%zz.png"), origin), None);
        assert_eq!(own_path(&format!("{origin}.evil/x.png"), origin), None);
        assert_eq!(own_path(&format!("{origin}:8443/x.png"), origin), None);
        assert_eq!(
            own_path("https://other.preview.threadbear.invalid/x.png", origin),
            None
        );
    }

    #[test]
    fn the_policy_keeps_frames_of_its_own_while_scripts_run() {
        assert!(
            policy(true, false).contains("frame-src 'self';")
                || policy(true, false).contains("frame-src 'self'")
        );
        assert!(!policy(true, false).contains("frame-src 'self' data:"));
        assert!(policy(false, false).contains("frame-src 'self' data: blob:"));
        // Workers only for a live page running its scripts, and only blob: ones.
        assert!(policy(true, false).contains("worker-src 'none'"));
        assert!(policy(false, true).contains("worker-src 'none'"));
        assert!(
            policy(true, true).contains("worker-src blob:")
                && !policy(true, true).contains("worker-src 'self'")
        );
        for both in [policy(true, false), policy(false, false)] {
            assert!(
                both.contains("connect-src 'self'")
                    && both.contains("form-action 'none'")
                    && both.contains("base-uri 'none'")
            );
        }
    }

    #[test]
    fn names_are_escaped_in_the_address() {
        assert_eq!(encode_path("a b/c#d?.html"), "a%20b/c%23d%3F.html");
        assert_eq!(encode_path("é.html"), "%C3%A9.html");
    }
}

/// Chromium zoom levels are logarithmic, with a factor of 1.2 per level.
pub fn zoom_level(factor: f64) -> Option<f64> {
    (factor.is_finite() && factor > 0.).then(|| factor.ln() / 1.2_f64.ln())
}

#[cfg(test)]
mod canvas_zoom_tests {
    #[test]
    fn zoom_preserves_the_design_viewport_when_a_card_shrinks() {
        for width in [160., 384., 640., 1024., 1433.6] {
            let factor = threadbear_core::review_canvas::html_zoom(width);
            let level = super::zoom_level(factor).unwrap();
            assert!((1.2_f64.powf(level) - factor).abs() < 1e-9);
            assert!((f64::from(width) / factor - 1024.).abs() < 1e-9);
        }
        for factor in [0., -1., f64::NAN, f64::INFINITY] {
            assert_eq!(super::zoom_level(factor), None);
        }
    }
}
