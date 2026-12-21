//! The transcript's code blocks, coloured off the main thread.
//!
//! Syntect (with the pure-Rust regexes it had then) took about 60 ms to colour
//! a 40-line TypeScript block. Coloured during layout, that was a 60 ms frame each time
//! a reply with code scrolled into view: the stutter Mike saw scrolling on 24
//! Nov, the day code fences got their colours (long-thread.ts on Tinker Desk:
//! worst frame 3.5 ms plain, 60 ms coloured). So a block is drawn plain until
//! its colours are worked out on the background executor, then the windows
//! are drawn again with them. Colours are kept by theme, language and text, so
//! a block that scrolls away and back, or is in another thread, isn't done
//! twice.
//!
//! A block still waiting asks again every frame it's drawn (the kit doesn't
//! keep an empty answer), so the queue can drop what it likes: it keeps the
//! newest few and colours newest first. A fling past fifty replies, or a fence
//! growing word by word as it streams, doesn't leave the block on screen
//! waiting behind ones long gone (Codex and Gemini's review, 24 Nov).
//!
//! What's kept is held to a byte budget, and a fence that streamed in keeps
//! only its newest colours: each length it had is a block of its own here, so
//! five replies streaming TypeScript kept one set of colours per word until
//! 4,000 were kept (ADEMark's A7, 1 Dec). Most of the 200 MB the app gained
//! there was syntect's regexes themselves, which now come from Oniguruma
//! (desktop/Cargo.toml).

use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use futures::channel::mpsc::{unbounded, UnboundedSender};
use futures::StreamExt as _;
use gpui_kit::base::text::CodeBlock;
use gpui_kit::component::highlighter::HighlightTheme;
use gpui_kit::component::text::{shared_code_block_highlighter, SharedCodeBlockHighlighter};
use gpui_kit::{App, HighlightStyle};

pub(crate) type Styles = Vec<(Range<usize>, HighlightStyle)>;
/// The theme's own number (never reused, unlike its address) and a hash of
/// the block's language and text.
type Key = (u64, u64);

/// About a long day's worth of code blocks; each is a short list of ranges.
const KEPT: usize = 4000;
/// What the kept colours may take together, by their ranges' size: a range
/// and its style are about 140 bytes, and a 40-line TypeScript block has a
/// few hundred, so this is some hundreds of blocks.
const KEPT_BYTES: usize = 16 * 1024 * 1024;
/// Blocks coloured lately whose text is kept, to find the older lengths of a
/// fence still streaming: about one per reply streaming at once, with room.
const RECENT: usize = 16;
/// The most text those may keep together. A bigger block isn't one of them,
/// so its older lengths, if it streamed, wait their turn to go by age.
const RECENT_BYTES: usize = 512 * 1024;
/// Jobs waiting at most; older ones are dropped and asked for again if
/// they're still on screen. Large enough for a multi-file PR diff to colour
/// in a single wave.
const QUEUED: usize = 64;
/// The windows are drawn again at most this often while colours come in, as
/// a refresh draws every view afresh, cached ones too.
const REDRAW_EVERY: Duration = Duration::from_millis(100);

struct Job {
    key: Key,
    lang: String,
    code: String,
    colour: Arc<SharedCodeBlockHighlighter>,
    /// True for transcript code fences that may grow while streaming (older
    /// prefixes are evicted); false for static diff hunks where old and new
    /// snapshots can legitimately share a prefix.
    streaming: bool,
}

/// A block coloured lately, by its text (`RECENT`).
struct Recent {
    key: Key,
    lang: String,
    code: String,
}

#[derive(Default)]
struct Store {
    done: HashMap<Key, Arc<Styles>>,
    order: VecDeque<Key>,
    /// What `done`'s colours take, by `cost`.
    bytes: usize,
    asked: HashSet<Key>,
    /// Oldest first; taken from the back.
    queue: VecDeque<Job>,
    /// Oldest first.
    recent: VecDeque<Recent>,
}

/// What a block's colours take in `done`.
fn cost(styles: &[(Range<usize>, HighlightStyle)]) -> usize {
    std::mem::size_of_val(styles) + std::mem::size_of::<Styles>()
}

impl Store {
    /// Drops a block's colours, without touching `order`.
    fn drop_done(&mut self, key: &Key) {
        if let Some(styles) = self.done.remove(key) {
            self.bytes = self.bytes.saturating_sub(cost(&styles));
        }
    }

    /// Keeps `styles` for a block just coloured. For streaming fences, older
    /// lengths of the same fence go (a streaming fence's every length is a
    /// block of its own), then the oldest blocks until what's kept fits.
    fn keep(&mut self, key: Key, lang: String, code: String, styles: Styles, streaming: bool) {
        if streaming {
            let theme = key.0;
            let mut older = Vec::new();
            self.recent.retain(|r| {
                let stale =
                    r.key.0 == theme && r.key != key && r.lang == lang && code.starts_with(&r.code);
                if stale {
                    older.push(r.key);
                }
                !stale && r.key != key
            });
            if !older.is_empty() {
                self.order.retain(|k| !older.contains(k));
                for old in &older {
                    self.drop_done(old);
                }
            }
            // Nothing to colour (a language syntect doesn't know) has no
            // lengths worth finding again.
            if !styles.is_empty() && code.len() <= RECENT_BYTES {
                self.recent.push_back(Recent { key, lang, code });
            }
            while self.recent.len() > RECENT
                || self.recent.iter().map(|r| r.code.len()).sum::<usize>() > RECENT_BYTES
            {
                self.recent.pop_front();
            }
        }
        let styles = Arc::new(styles);
        self.bytes += cost(&styles);
        if let Some(had) = self.done.insert(key, styles) {
            self.bytes = self.bytes.saturating_sub(cost(&had));
            self.order.retain(|k| *k != key);
        }
        self.order.push_back(key);
        // Never the block just coloured, however big: it's on screen, and
        // dropped it would only be asked for again, and again.
        while self.order.len() > KEPT || self.bytes > KEPT_BYTES {
            if self.order.len() == 1 {
                break;
            }
            let Some(old) = self.order.pop_front() else {
                break;
            };
            self.drop_done(&old);
        }
    }
}

static STORE: LazyLock<Mutex<Store>> = LazyLock::new(Mutex::default);
/// Wakes the colouring loop; none, or closed, until one is running.
static WAKE: Mutex<Option<UnboundedSender<()>>> = Mutex::new(None);
static THEMES: AtomicU64 = AtomicU64::new(1);

fn store() -> std::sync::MutexGuard<'static, Store> {
    STORE.lock().unwrap_or_else(|e| e.into_inner())
}

struct ThemeEntry {
    theme: Arc<HighlightTheme>,
    id: u64,
    colour: Arc<SharedCodeBlockHighlighter>,
    wrapped: Arc<SharedCodeBlockHighlighter>,
}

fn theme_entry(
    theme: &Arc<HighlightTheme>,
) -> (
    u64,
    Arc<SharedCodeBlockHighlighter>,
    Arc<SharedCodeBlockHighlighter>,
) {
    thread_local! {
        static MADE: std::cell::RefCell<Vec<ThemeEntry>> = const { std::cell::RefCell::new(Vec::new()) };
    }
    MADE.with(|made| {
        let mut made = made.borrow_mut();
        if let Some(entry) = made.iter().find(|e| Arc::ptr_eq(&e.theme, theme)) {
            return (entry.id, entry.colour.clone(), entry.wrapped.clone());
        }
        let colour = shared_code_block_highlighter(theme);
        let id = THEMES.fetch_add(1, Ordering::Relaxed);
        let colour_for_closure = colour.clone();
        let wrapped: Arc<SharedCodeBlockHighlighter> =
            Arc::new(move |block: &CodeBlock| lookup(id, &colour_for_closure, block));
        if made.len() == 4 {
            made.remove(0);
        }
        made.push(ThemeEntry {
            theme: theme.clone(),
            id,
            colour: colour.clone(),
            wrapped: wrapped.clone(),
        });
        (id, colour, wrapped)
    })
}

/// The highlighter for `theme`: the same `Arc` every time for a theme, as the
/// kit takes a new one as a reflow and keeps the old selection through it
/// (rows.rs, `code_blocks`).
pub(crate) fn highlighter(
    theme: &Arc<HighlightTheme>,
    cx: &App,
) -> Arc<SharedCodeBlockHighlighter> {
    start(cx);
    theme_entry(theme).2
}

/// Cached syntax styles for a static snippet (such as a diff hunk) if ready;
/// otherwise queues colouring off the main thread and returns `None` until the
/// background worker refreshes the window.
pub(crate) fn styles_for(
    theme: &Arc<HighlightTheme>,
    lang: &str,
    code: &str,
    cx: &App,
) -> Option<Arc<Styles>> {
    if code.is_empty() {
        return None;
    }
    start(cx);
    let (theme_id, colour, _) = theme_entry(theme);
    lookup_arc(theme_id, &colour, lang, code, false)
}

/// A block's colours if they're ready; otherwise none, and they're asked for.
fn lookup(theme_id: u64, colour: &Arc<SharedCodeBlockHighlighter>, block: &CodeBlock) -> Styles {
    let Some(lang) = block.lang() else {
        return Vec::new();
    };
    lookup_arc(theme_id, colour, lang.as_ref(), block.code().as_ref(), true)
        .map(|s| (*s).clone())
        .unwrap_or_default()
}

fn lookup_arc(
    theme_id: u64,
    colour: &Arc<SharedCodeBlockHighlighter>,
    lang: &str,
    code: &str,
    streaming: bool,
) -> Option<Arc<Styles>> {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    lang.hash(&mut hasher);
    code.hash(&mut hasher);
    let key = (theme_id, hasher.finish());
    let mut store = store();
    if let Some(styles) = store.done.get(&key).cloned() {
        return Some(styles);
    }
    if store.asked.insert(key) {
        // One wake per empty queue: the loop runs until it's empty again.
        let was_idle = store.queue.is_empty();
        store.queue.push_back(Job {
            key,
            lang: lang.to_owned(),
            code: code.to_owned(),
            colour: colour.clone(),
            streaming,
        });
        while store.queue.len() > QUEUED {
            if let Some(old) = store.queue.pop_front() {
                store.asked.remove(&old.key);
            }
        }
        drop(store);
        if was_idle {
            if let Some(wake) = WAKE.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                let _ = wake.unbounded_send(());
            }
        }
    }
    None
}

/// Starts the loop that colours what's asked for, unless one is running.
/// Started again if it ever stops (its app gone, as in tests).
fn start(cx: &App) {
    let mut wake = WAKE.lock().unwrap_or_else(|e| e.into_inner());
    if wake.as_ref().is_some_and(|w| !w.is_closed()) {
        return;
    }
    let (tx, mut rx) = unbounded::<()>();
    // Whatever was asked of a loop that stopped is asked again, and what it
    // was colouring when it stopped is forgotten, so it's asked for anew.
    {
        let mut store = store();
        let queued: HashSet<Key> = store.queue.iter().map(|j| j.key).collect();
        store.asked = queued;
    }
    let _ = tx.unbounded_send(());
    *wake = Some(tx);
    drop(wake);
    cx.spawn(async move |cx| {
        let mut redrawn = Instant::now();
        let mut owed = false;
        loop {
            let job = {
                let mut store = store();
                let job = store.queue.pop_back();
                // A fence that streamed in left a job for each length it
                // had; the newest covers them all. Static diff hunks don't
                // stream, so two hunks sharing a prefix both stay queued.
                if let Some(job) = &job {
                    if job.streaming {
                        let mut dropped = Vec::new();
                        store.queue.retain(|older| {
                            let stale = older.streaming
                                && older.lang == job.lang
                                && job.code.starts_with(&older.code);
                            if stale {
                                dropped.push(older.key);
                            }
                            !stale
                        });
                        for key in dropped {
                            store.asked.remove(&key);
                        }
                    }
                }
                job
            };
            let Some(job) = job else {
                if owed {
                    let since = redrawn.elapsed();
                    if since < REDRAW_EVERY {
                        cx.background_executor().timer(REDRAW_EVERY - since).await;
                        if !store().queue.is_empty() {
                            continue;
                        }
                    }
                    owed = false;
                    redrawn = Instant::now();
                    cx.update(|cx| cx.refresh_windows());
                }
                if rx.next().await.is_none() {
                    return;
                }
                continue;
            };
            let key = job.key;
            let lang = job.lang.clone();
            let code = job.code.clone();
            let streaming = job.streaming;
            let styles = cx
                .background_executor()
                .spawn(async move {
                    // A grammar that panics on some text leaves that block
                    // plain, not every block after it.
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        let block = CodeBlock::from_code(job.code, Some(job.lang));
                        (job.colour)(&block)
                    }))
                    .unwrap_or_default()
                })
                .await;
            // Nothing to show is nothing to draw again for.
            owed |= !styles.is_empty();
            {
                let mut store = store();
                store.keep(key, lang, code, styles, streaming);
                store.asked.remove(&key);
            }
            if owed && redrawn.elapsed() >= REDRAW_EVERY {
                owed = false;
                redrawn = Instant::now();
                cx.update(|cx| cx.refresh_windows());
            }
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn styles(n: usize) -> Styles {
        (0..n)
            .map(|i| (i..i + 1, HighlightStyle::default()))
            .collect()
    }

    /// A fence that streamed in is coloured at many lengths; only the newest
    /// is kept, so five streaming replies don't fill the store (ADEMark A7).
    #[test]
    fn a_streaming_fence_keeps_only_its_newest_colours() {
        let mut store = Store::default();
        let mut code = String::new();
        for n in 0..200 {
            code.push_str(&format!("const a{n} = {n};\n"));
            store.keep(
                (7, n),
                "ts".into(),
                code.clone(),
                styles(n as usize + 1),
                true,
            );
        }
        assert_eq!(store.done.len(), 1);
        assert_eq!(store.order.len(), 1);
        assert!(store.done.contains_key(&(7, 199)));
        assert_eq!(store.bytes, cost(&styles(200)));

        // Another block, another language or another theme isn't an older
        // length of it, even when its text is a start of this one's.
        store.keep((7, 1000), "ts".into(), "let b = 1;".into(), styles(3), true);
        store.keep((7, 1001), "rust".into(), "const a0".into(), styles(3), true);
        store.keep((8, 1002), "ts".into(), "const a0".into(), styles(3), true);
        assert_eq!(store.done.len(), 4);
    }

    /// Static snippets (diff hunks) that share a prefix keep both entries so
    /// old and new hunk snapshots never evict each other in a loop.
    #[test]
    fn static_snippets_sharing_a_prefix_both_stay_kept() {
        let mut store = Store::default();
        store.keep((7, 1), "ts".into(), "const a = 1;".into(), styles(3), false);
        store.keep(
            (7, 2),
            "ts".into(),
            "const a = 1; // comment".into(),
            styles(4),
            false,
        );
        assert!(store.done.contains_key(&(7, 1)));
        assert!(store.done.contains_key(&(7, 2)));
        assert!(store.recent.is_empty());
    }

    /// A block whose colours alone are over the budget is still kept, or it
    /// would be coloured again every frame it's drawn (Codex's review).
    #[test]
    fn a_block_over_the_budget_is_kept_alone() {
        let mut store = Store::default();
        store.keep((1, 1), "ts".into(), "small".into(), styles(10), true);
        let huge = KEPT_BYTES / std::mem::size_of::<(Range<usize>, HighlightStyle)>() + 10;
        store.keep((1, 2), "ts".into(), "huge".into(), styles(huge), true);
        assert!(store.done.contains_key(&(1, 2)));
        assert!(!store.done.contains_key(&(1, 1)));
        assert_eq!(store.order.len(), 1);
        // A block coloured again moves to the back, rather than staying
        // first in line to go.
        let mut store = Store::default();
        store.keep((1, 1), "ts".into(), "one".into(), styles(10), true);
        store.keep((1, 2), "ts".into(), "two".into(), styles(10), true);
        store.keep((1, 1), "ts".into(), "one".into(), styles(10), true);
        assert_eq!(store.order, VecDeque::from([(1, 2), (1, 1)]));
        assert_eq!(store.done.len(), store.order.len());
        let total: usize = store.done.values().map(|s| cost(s.as_slice())).sum();
        assert_eq!(store.bytes, total);
    }

    /// The text kept to spot a streaming fence's older lengths has a limit
    /// of its own, and nothing uncoloured is kept for it (Codex's review).
    #[test]
    fn recent_text_is_bounded() {
        let mut store = Store::default();
        let big = "x".repeat(RECENT_BYTES / 4);
        for n in 0..10u64 {
            store.keep((1, n), "ts".into(), format!("{n}{big}"), styles(1), true);
        }
        let kept: usize = store.recent.iter().map(|r| r.code.len()).sum();
        assert!(kept <= RECENT_BYTES, "{kept} bytes of text kept");
        store.keep(
            (1, 100),
            "no-such-language".into(),
            "y".repeat(1000),
            Vec::new(),
            true,
        );
        assert!(store.recent.iter().all(|r| r.key != (1, 100)));
        store.keep(
            (1, 101),
            "ts".into(),
            "z".repeat(RECENT_BYTES + 1),
            styles(1),
            true,
        );
        assert!(store.recent.iter().all(|r| r.key != (1, 101)));
    }

    /// Many big blocks: what's kept stays inside the byte budget, newest kept.
    #[test]
    fn kept_colours_stay_inside_their_budget() {
        let mut store = Store::default();
        let big = 20_000;
        for n in 0..400u64 {
            store.keep(
                (1, n),
                "ts".into(),
                format!("block {n:04}"),
                styles(big),
                true,
            );
        }
        assert!(store.bytes <= KEPT_BYTES, "{} bytes kept", store.bytes);
        assert!(store.done.len() < 400);
        assert!(store.done.contains_key(&(1, 399)));
        assert!(!store.done.contains_key(&(1, 0)));
        assert_eq!(store.done.len(), store.order.len());
        let total: usize = store.done.values().map(|s| cost(s.as_slice())).sum();
        assert_eq!(store.bytes, total);
    }

    /// Not ready the first time, so layout never waits on syntect, and asked
    /// for once however many frames draw it before it's done.
    #[test]
    fn a_block_waits_plain_and_the_queue_keeps_the_newest() {
        let theme = HighlightTheme::default_dark();
        let colour = shared_code_block_highlighter(&theme);
        let block = CodeBlock::from_code("const a = 1; // asked once", Some("ts"));
        let id = THEMES.fetch_add(1, Ordering::Relaxed);
        let queued = || {
            store()
                .queue
                .iter()
                .filter(|j| j.code.contains("// asked once"))
                .count()
        };
        assert!(lookup(id, &colour, &block).is_empty());
        assert_eq!(queued(), 1);
        assert!(lookup(id, &colour, &block).is_empty());
        assert_eq!(queued(), 1);

        // The queue keeps the newest few (one test, as the store is the
        // process's); a dropped block is asked for again when next drawn.
        let first = CodeBlock::from_code("let first = 0; // newest test", Some("ts"));
        lookup(id, &colour, &first);
        for n in 0..QUEUED {
            lookup(
                id,
                &colour,
                &CodeBlock::from_code(format!("let n = {n}; // newest test"), Some("ts")),
            );
        }
        let has_first = || {
            store()
                .queue
                .iter()
                .any(|j| j.code.starts_with("let first"))
        };
        assert!(!has_first());
        assert!(store().queue.len() <= QUEUED);
        lookup(id, &colour, &first);
        assert!(has_first());
    }
}
