// What Chromium is handed of a picture (Daybreak 237, 238): never the bytes
// a page's author wrote or a repo holds, only what the app made of them
// within its picture budget (the app's fit_picture::for_browser, given here
// at start with `set_bounder`): decoded only if it's a kind the app reads and
// its header says it fits, first frame only, shrunk to a bounded PNG, with
// what Chromium will hold of it kept in the app's books for as long as the
// page is open. Until the app gives one, nothing is handed over at all.
//
// A page's pictures wait on a `Shelf`: the data: pictures taken out of an
// agent's html or a local page's html and CSS (threadbear_core::data_pictures),
// answered at `https://pictures.threadbear.invalid/<token>/<n>`, the one
// place a sealed page's policy lets it take pictures from, and a local
// page's own picture files once they've been made fit. The shelf goes with
// the page, and what's held for its pictures with it.
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, Weak};
use threadbear_core::data_pictures;

/// A picture made fit for a browser: a PNG of bounded size, and the app's
/// room for it, given back when the last copy goes.
pub struct Bounded {
    pub png: Arc<[u8]>,
    pub width: u32,
    pub height: u32,
    _held: Box<dyn Send + Sync>,
}

impl Bounded {
    /// What a browser holds of it: its pixels decoded, and the PNG.
    pub fn cost(&self) -> u64 {
        u64::from(self.width) * u64::from(self.height) * 4 + self.png.len() as u64
    }

    /// `held` is the app's room for it in its books, kept as long as this is.
    pub fn new(
        png: Vec<u8>,
        (width, height): (u32, u32),
        held: impl Send + Sync + 'static,
    ) -> Self {
        Bounded {
            png: Arc::from(png),
            width,
            height,
            _held: Box::new(held),
        }
    }
}

/// Why a picture isn't handed over.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// No room in the app's books just now: may fit later.
    Busy,
    /// Not a picture the app reads, too big, or no bounder yet.
    Failed,
}

type Bounder = dyn Fn(Vec<u8>) -> Result<Bounded, Refused> + Send + Sync;

static BOUNDER: OnceLock<Box<Bounder>> = OnceLock::new();

/// The app's way of making a picture fit, given once at start.
pub fn set_bounder(bounder: impl Fn(Vec<u8>) -> Result<Bounded, Refused> + Send + Sync + 'static) {
    let _ = BOUNDER.set(Box::new(bounder));
}

/// `bytes` made fit for a browser, by the app's bounder. Blocks its thread
/// (it may wait for room): never call it on the main or an IO thread.
pub fn bound(bytes: Vec<u8>) -> Result<Bounded, Refused> {
    match BOUNDER.get() {
        Some(bounder) => bounder(bytes),
        None => Err(Refused::Failed),
    }
}

/// 128 random bits as hex: the std hasher's keys are fresh random ones each
/// time it's made, and a counter keeps two made at once apart. Lowercase, as
/// a host is.
pub(crate) fn token() -> String {
    use std::hash::{BuildHasher as _, Hasher as _};
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let n = COUNT.fetch_add(1, Ordering::Relaxed);
    let half = || {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(n);
        h.finish()
    };
    format!("{:016x}{:016x}", half(), half())
}

/// The most pictures a shelf takes out of a page, and their bytes together:
/// past either, the rest stay as data: addresses and the policy refuses them.
pub const MAX_PICTURES: usize = 512;
pub const MAX_PICTURE_BYTES: u64 = 64 * 1024 * 1024;
/// The most one page holds in the app's books for its pictures, decoded and
/// as PNGs, so a page left open (or kept for a moment in the panels' pool)
/// can't take the whole budget from every other picture.
pub const MAX_HELD_BYTES: u64 = 256 * 1024 * 1024;

/// A page's pictures.
pub struct Shelf {
    token: String,
    /// Where its pictures are answered: the app's picture address, or a
    /// page's own (a review card's, in WebKit).
    base: String,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    /// Pictures taken out of the page, as written, by number.
    taken: Vec<(String, Arc<[u8]>)>,
    by_digest: HashMap<String, usize>,
    taken_bytes: u64,
    /// What's been made of a picture's bytes, by their digest: one PNG and
    /// one hold, however often it's asked for.
    made: HashMap<String, Arc<Bounded>>,
    /// What those hold, as `browser_cost` counts it.
    held_bytes: u64,
    /// Pictures refused for good: not ones the app reads, or no room left
    /// on the shelf (which never frees any). Asked for again, they're
    /// refused without being decoded again (Opus's review: a page asking
    /// for one in a loop kept the app decoding it).
    refused: HashSet<String>,
}

/// The most refusals a shelf remembers (past it, a refusal is decoded again).
const MAX_REFUSED: usize = 4096;

static SHELVES: LazyLock<Mutex<HashMap<String, Weak<Shelf>>>> = LazyLock::new(Default::default);

impl Shelf {
    pub fn new() -> Arc<Shelf> {
        let token = token();
        Shelf::made_at(format!("{}/{token}", data_pictures::ORIGIN), token)
    }

    /// A shelf whose pictures are answered at `base`/<n> by whoever holds
    /// it (`made`), never through `find`.
    pub fn at(base: String) -> Arc<Shelf> {
        Arc::new(Shelf {
            token: token(),
            base,
            inner: Mutex::new(Inner::default()),
        })
    }

    fn made_at(base: String, token: String) -> Arc<Shelf> {
        let shelf = Arc::new(Shelf {
            token,
            base,
            inner: Mutex::new(Inner::default()),
        });
        if let Ok(mut all) = SHELVES.lock() {
            all.retain(|_, s| s.strong_count() > 0);
            all.insert(shelf.token.clone(), Arc::downgrade(&shelf));
        }
        shelf
    }

    /// Where picture `n` is answered.
    pub fn address(&self, n: usize) -> String {
        format!("{}/{n}", self.base)
    }

    /// `text` (a page, or a stylesheet) with its plainly written raster data:
    /// pictures taken onto this shelf and addressed here instead.
    pub fn take_from(&self, text: &str) -> String {
        data_pictures::rewrite(text, |bytes| self.put(bytes))
    }

    fn put(&self, bytes: Vec<u8>) -> Option<String> {
        let digest = threadbear_core::local_preview::digest(&bytes);
        let mut inner = self.inner.lock().ok()?;
        if let Some(&n) = inner.by_digest.get(&digest) {
            return Some(self.address(n));
        }
        let total = inner.taken_bytes.saturating_add(bytes.len() as u64);
        if inner.taken.len() >= MAX_PICTURES || total > MAX_PICTURE_BYTES {
            return None;
        }
        let n = inner.taken.len();
        inner.taken_bytes = total;
        inner.taken.push((digest.clone(), Arc::from(bytes)));
        inner.by_digest.insert(digest, n);
        Some(self.address(n))
    }

    /// Picture `n` made fit, the first time it's asked for. Blocks.
    pub fn made(&self, n: usize) -> Result<Arc<Bounded>, Refused> {
        let (digest, bytes) = {
            let inner = self.inner.lock().map_err(|_| Refused::Failed)?;
            inner.taken.get(n).cloned().ok_or(Refused::Failed)?
        };
        self.made_of(digest, &bytes)
    }

    /// `bytes` (a page's picture file, asked for at `address`) made fit,
    /// held with the page. Kept by address as well as bytes: Chromium
    /// decodes each address it's given apart, so each is charged (a page's
    /// site allows only so many spellings of a file, `MAX_VARIANTS_PER_FILE`).
    /// Blocks.
    pub fn bound(&self, address: &str, bytes: &[u8]) -> Result<Arc<Bounded>, Refused> {
        let digest = threadbear_core::local_preview::digest(bytes);
        self.made_of(format!("{address}\n{digest}"), bytes)
    }

    fn made_of(&self, digest: String, bytes: &[u8]) -> Result<Arc<Bounded>, Refused> {
        {
            let inner = self.inner.lock().map_err(|_| Refused::Failed)?;
            if let Some(made) = inner.made.get(&digest) {
                return Ok(made.clone());
            }
            if inner.refused.contains(&digest) {
                return Err(Refused::Failed);
            }
        }
        let made = match bound(bytes.to_vec()) {
            Ok(made) => Arc::new(made),
            Err(Refused::Failed) => {
                self.refuse(digest);
                return Err(Refused::Failed);
            }
            // No room in the app's books just now: may fit later.
            Err(Refused::Busy) => return Err(Refused::Busy),
        };
        let mut inner = self.inner.lock().map_err(|_| Refused::Failed)?;
        // Made twice at once: the first one kept, the other's hold let go.
        if let Some(first) = inner.made.get(&digest) {
            return Ok(first.clone());
        }
        let cost = made.cost();
        if inner.held_bytes.saturating_add(cost) > MAX_HELD_BYTES {
            if inner.refused.len() < MAX_REFUSED {
                inner.refused.insert(digest);
            }
            return Err(Refused::Busy);
        }
        inner.held_bytes += cost;
        inner.made.insert(digest, made.clone());
        Ok(made)
    }

    fn refuse(&self, digest: String) {
        if let Ok(mut inner) = self.inner.lock() {
            if inner.refused.len() < MAX_REFUSED {
                inner.refused.insert(digest);
            }
        }
    }

    /// How many pictures are held for this shelf, for tests.
    pub fn held(&self) -> usize {
        self.inner.lock().map(|i| i.made.len()).unwrap_or(0)
    }
}

impl Drop for Shelf {
    fn drop(&mut self) {
        if let Ok(mut all) = SHELVES.lock() {
            all.remove(&self.token);
        }
    }
}

/// Whether `url` is on the app's picture address.
pub fn is_picture_address(url: &str) -> bool {
    url.strip_prefix(data_pictures::ORIGIN)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// The shelf and number `url` names, while its page is open. Only its one
/// spelling: with a query each would be decoded apart, for one charge.
pub fn find(url: &str) -> Option<(Arc<Shelf>, usize)> {
    let rest = url.strip_prefix(data_pictures::ORIGIN)?.strip_prefix('/')?;
    let (token, n) = rest.split_once('/')?;
    let n = index(n)?;
    let shelf = SHELVES.lock().ok()?.get(token)?.upgrade()?;
    Some((shelf, n))
}

/// A picture's number as an address spells it: digits only, no sign and no
/// leading zero, so each picture has one spelling (`+0` and `00` would each
/// be decoded apart, for one charge: Gemini, Daybreak 236 review).
pub fn index(n: &str) -> Option<usize> {
    let digits = !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    (digits && (n == "0" || !n.starts_with('0')))
        .then(|| n.parse().ok())
        .flatten()
}

/// Runs `job` on the one thread that makes pictures fit (the app's decodes
/// go one at a time anyway), never Chromium's IO thread or the main one.
pub fn later(job: impl FnOnce() + Send + 'static) {
    type Job = Box<dyn FnOnce() + Send>;
    static WORKER: LazyLock<Mutex<std::sync::mpsc::Sender<Job>>> = LazyLock::new(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("threadbear-web-pictures".into())
            .spawn(move || {
                for job in rx {
                    job();
                }
            })
            .ok();
        Mutex::new(tx)
    });
    if let Ok(tx) = WORKER.lock() {
        let _ = tx.send(Box::new(job));
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A stand-in for the app's bounder: a PNG's signature is "made" (its
    /// bytes after `made:`), 8000 pixels square if it says `big`, one pixel
    /// otherwise; anything else is refused.
    pub(crate) fn stand_in_bounder() {
        set_bounder(|bytes: Vec<u8>| {
            if bytes.windows(6).any(|w| w == b"marked") {
                MARKED_DECODES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err(Refused::Failed);
            }
            let side = if bytes.windows(3).any(|w| w == b"big") {
                8000
            } else {
                1
            };
            let png = [b"made:".as_slice(), &bytes].concat();
            Ok(Bounded::new(png, (side, side), ()))
        });
    }

    /// How often the stand-in has decoded a picture with `marked` in it.
    static MARKED_DECODES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    // A picture refused for good (no room left on its page's shelf, or not
    // one the app reads) is refused again without being decoded again,
    // however often the page asks for it.
    #[test]
    fn a_refused_picture_is_not_decoded_again() {
        stand_in_bounder();
        let shelf = Shelf::new();
        let big = b"\x89PNG\r\n\x1a\nbig".to_vec();
        shelf.bound("https://x/a.png", &big).unwrap();
        let again = b"\x89PNG\r\n\x1a\nbig marked".to_vec();
        let junk = b"marked, not a picture".to_vec();
        let before = MARKED_DECODES.load(std::sync::atomic::Ordering::Relaxed);
        assert_eq!(
            shelf.bound("https://x/b.png", &again).err(),
            Some(Refused::Busy)
        );
        assert_eq!(
            shelf.bound("https://x/c", &junk).err(),
            Some(Refused::Failed)
        );
        for _ in 0..100 {
            assert!(shelf.bound("https://x/b.png", &again).is_err());
            assert!(shelf.bound("https://x/c", &junk).is_err());
        }
        let decoded = MARKED_DECODES.load(std::sync::atomic::Ordering::Relaxed) - before;
        assert_eq!(decoded, 2);
    }

    #[test]
    fn a_page_holds_only_so_much_of_the_budget() {
        stand_in_bounder();
        let shelf = Shelf::new();
        let big = b"\x89PNG\r\n\x1a\nbig".to_vec();
        let first = shelf.bound("https://x/a.png", &big).unwrap();
        assert!(first.cost() < MAX_HELD_BYTES && 2 * first.cost() > MAX_HELD_BYTES);
        // The same picture at its address again is the one already held.
        assert!(Arc::ptr_eq(
            &first,
            &shelf.bound("https://x/a.png", &big).unwrap()
        ));
        // At another address it's decoded again, so charged again: no room.
        assert_eq!(
            shelf.bound("https://x/a.png?2", &big).err(),
            Some(Refused::Busy)
        );
        let small = b"\x89PNG\r\n\x1a\nsmall".to_vec();
        assert!(shelf.bound("https://x/b.png", &small).is_ok());
        assert_eq!(shelf.held(), 2);
        // Another page has room of its own.
        assert!(Shelf::new().bound("https://x/a.png", &big).is_ok());
    }

    #[test]
    fn a_shelf_answers_only_its_own_numbers_while_its_page_is_open() {
        let shelf = Shelf::new();
        let page = shelf.take_from("<img src=\"data:image/png;base64,iVBORw0KGgo=\">");
        let address = shelf.address(0);
        assert_eq!(page, format!("<img src=\"{address}\">"));
        assert!(is_picture_address(&address));
        let (found, n) = find(&address).unwrap();
        assert!(Arc::ptr_eq(&found, &shelf) && n == 0);
        assert!(find(&format!("{}/nope/0", data_pictures::ORIGIN)).is_none());
        // One spelling of each: no query, fragment or leading zero.
        for other in ["?1", "#x", "/", "x"] {
            assert!(find(&format!("{address}{other}")).is_none(), "{other}");
        }
        assert!(find(&address.replace("/0", "/00")).is_none());
        assert!(!is_picture_address(
            "https://pictures.threadbear.invalid.evil/x"
        ));
        // The same picture twice is one.
        let again = shelf.take_from("data:image/png;base64,iVBORw0KGgo=");
        assert_eq!(again, address);
        drop(found);
        drop(shelf);
        assert!(find(&address).is_none(), "gone with its page");
    }

    #[test]
    fn a_shelf_takes_only_so_many() {
        let shelf = Shelf::new();
        let mut page = String::new();
        for i in 0..MAX_PICTURES + 3 {
            use base64::Engine as _;
            let b = base64::engine::general_purpose::STANDARD.encode(format!("picture {i}"));
            page.push_str(&format!("<img src=\"data:image/png;base64,{b}\">"));
        }
        let out = shelf.take_from(&page);
        assert_eq!(out.matches("data:image/png").count(), 3);
    }
}
