// Hearing folders change on this machine (`foundation.filewatch`), as the
// Swift app's DispatchSource watches do for the folder browser and an open
// file: notify's watcher (FSEvents on the Mac, inotify on Linux,
// ReadDirectoryChangesW on Windows), already in the build through gpui-kit.
// Only folders are watched, each on its own (not what's inside its folders):
// a file is heard through its folder, which also hears an agent's atomic write
// (a new file renamed over the old one) that a watch on the file would lose.
//
// What's heard is only a nudge: the folder or file is then read again through
// the runner, as everything the pane shows is.
//
// The watcher lives on a thread of its own, never the main thread: on the Mac
// starting or stopping a watch waits on the file events service
// (FSEventStreamStart, and the stream's thread joined on stop), which a big
// delete elsewhere can keep busy for seconds. On 2 Dec two fuzz rounds caught
// the app's main thread stuck 4 to 18 s at its start in the watch on
// shortcuts.json's folder (hang-watch.feature). As its owner has moved on by
// the time a watch starts, each start nudges the owner once, for whatever
// changed meanwhile, and one that couldn't start is tried again every few
// seconds (a folder made since).
use gpui_kit::*;
use notify::{RecursiveMode, Watcher as _};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

/// How often a folder that couldn't be watched is tried again.
const RETRY: Duration = Duration::from_secs(2);
/// A watch that takes this long to start says so on stderr.
const SLOW: Duration = Duration::from_secs(1);

/// Each folder watched, by its real path (what the system reports, after
/// symlinks: /tmp is /private/tmp on the Mac) to the paths it was asked for
/// as (a folder and a link to it are one watch, heard by both).
type Folders = HashMap<PathBuf, Vec<String>>;

/// A watch on some folders, telling its owner which of them changed.
pub(crate) struct FolderWatch {
    /// To the watcher's thread, which ends (dropping the watcher there) when this goes.
    asks: mpsc::Sender<Ask>,
    /// The folders last asked for: the watcher's thread may still be on them.
    asked: HashSet<String>,
    /// Set when this goes, so the watcher's thread starts nothing more for it.
    gone: Arc<AtomicBool>,
    _task: Task<()>,
}

enum Ask {
    /// Watch exactly these.
    Set(HashSet<String>),
    /// Say what's watched once everything asked before has been done.
    Watched(futures::channel::oneshot::Sender<HashSet<String>>),
}

/// What the watcher's thread tells the owner's task.
enum Heard {
    /// The paths the system named.
    Paths(Vec<PathBuf>),
    /// This folder's watch has started.
    Started(String),
}

impl Drop for FolderWatch {
    fn drop(&mut self) {
        self.gone.store(true, Ordering::Relaxed);
    }
}

impl FolderWatch {
    /// A watch that calls `changed` on its owner with the folders (as they
    /// were asked for) something happened in, or to, and the paths the system
    /// named (real ones), for a watch on one file in its folder to pick out.
    /// No paths means the folder's watch has just started: anything in it may
    /// have changed unheard since its owner last looked.
    pub(crate) fn new<T: 'static>(
        cx: &mut Context<T>,
        changed: impl Fn(&mut T, Vec<String>, Vec<PathBuf>, &mut Context<T>) + 'static,
    ) -> Option<Self> {
        // What the owner's task looks events up in. Written only by the
        // watcher's thread, never held across a watch.
        let folders: Arc<Mutex<Folders>> = Arc::default();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Heard>();
        let started = tx.clone();
        // Making one starts nothing yet (no stream on the Mac): only `watch` waits.
        let watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            if let Ok(event) = event {
                // Nothing to hear in a file being read.
                if !matches!(event.kind, notify::EventKind::Access(_)) {
                    let _ = tx.send(Heard::Paths(event.paths));
                }
            }
        })
        .ok()?;
        let (asks, asked) = mpsc::channel::<Ask>();
        let gone = Arc::new(AtomicBool::new(false));
        let thread = Watching {
            watcher,
            folders: HashMap::new(),
            published: folders.clone(),
            started,
            gone: gone.clone(),
        };
        std::thread::Builder::new()
            .name("folder watch".into())
            .spawn(move || thread.run(asked))
            .ok()?;
        let task = cx.spawn(async move |this, cx| {
            while let Some(heard) = rx.recv().await {
                let (touched, paths) = match heard {
                    Heard::Started(folder) => (vec![folder], Vec::new()),
                    Heard::Paths(paths) => {
                        let Ok(folders) = folders.lock() else {
                            continue;
                        };
                        let mut out: Vec<String> = Vec::new();
                        for path in &paths {
                            // The folder itself, or the one it's in.
                            let found = folders
                                .get(path)
                                .or_else(|| path.parent().and_then(|p| folders.get(p)));
                            for folder in found.into_iter().flatten() {
                                if !out.contains(folder) {
                                    out.push(folder.clone());
                                }
                            }
                        }
                        (out, paths)
                    }
                };
                if touched.is_empty() {
                    continue;
                }
                if this
                    .update(cx, |this, cx| changed(this, touched, paths, cx))
                    .is_err()
                {
                    break;
                }
            }
        });
        Some(FolderWatch {
            asks,
            asked: HashSet::new(),
            gone,
            _task: task,
        })
    }

    /// Watches exactly `wanted`: new ones start, ones no longer wanted stop,
    /// on the watcher's thread, so this never waits. The same set again asks
    /// for nothing (folders.rs asks at each draw).
    pub(crate) fn set(&mut self, wanted: &HashSet<String>) {
        if *wanted == self.asked {
            return;
        }
        self.asked = wanted.clone();
        let _ = self.asks.send(Ask::Set(wanted.clone()));
    }

    /// The folders watched, as they were asked for, once every `set` before
    /// this has been done: empty if none could be (or the watcher has gone).
    pub(crate) fn watched(&self) -> impl std::future::Future<Output = HashSet<String>> {
        let (tx, rx) = futures::channel::oneshot::channel();
        let _ = self.asks.send(Ask::Watched(tx));
        async move { rx.await.unwrap_or_default() }
    }
}

/// The watcher's thread's own: the watcher, and what it watches.
struct Watching {
    watcher: notify::RecommendedWatcher,
    folders: Folders,
    /// `folders` as the owner's task looks events up in it.
    published: Arc<Mutex<Folders>>,
    started: tokio::sync::mpsc::UnboundedSender<Heard>,
    gone: Arc<AtomicBool>,
}

fn publish(published: &Mutex<Folders>, change: impl FnOnce(&mut Folders)) {
    if let Ok(mut shared) = published.lock() {
        change(&mut shared);
    }
}

impl Watching {
    /// Does each ask in turn, and drops the watcher (which waits on the system
    /// too) here once its FolderWatch has gone. Sets that queued up while one
    /// was slow are done as the newest of them; while one of a set couldn't
    /// be watched, it's tried again every `RETRY`.
    fn run(mut self, asked: mpsc::Receiver<Ask>) {
        let mut current: HashSet<String> = HashSet::new();
        let mut missed = false;
        loop {
            let first = if missed {
                match asked.recv_timeout(RETRY) {
                    Ok(ask) => Some(ask),
                    Err(mpsc::RecvTimeoutError::Timeout) => None,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            } else {
                match asked.recv() {
                    Ok(ask) => Some(ask),
                    Err(_) => return,
                }
            };
            let mut replies = Vec::new();
            for ask in first.into_iter().chain(asked.try_iter()) {
                match ask {
                    Ask::Set(set) => current = set,
                    Ask::Watched(reply) => replies.push(reply),
                }
            }
            missed = !self.apply(&current);
            if self.gone.load(Ordering::Relaxed) {
                return;
            }
            for reply in replies {
                let _ = reply.send(self.folders.values().flatten().cloned().collect());
            }
        }
    }

    /// Watches exactly `wanted`. A folder goes into `published` before its
    /// watch starts, so nothing heard as it starts is dropped, and comes out
    /// if it couldn't be watched. False if one of them couldn't be.
    fn apply(&mut self, wanted: &HashSet<String>) -> bool {
        let mut all = true;
        let mut stop = Vec::new();
        for (real, spellings) in self.folders.iter_mut() {
            spellings.retain(|asked| wanted.contains(asked));
            if spellings.is_empty() {
                stop.push(real.clone());
            }
        }
        for real in stop {
            if self.gone.load(Ordering::Relaxed) {
                return all;
            }
            let _ = self.watcher.unwatch(&real);
            self.folders.remove(&real);
        }
        publish(&self.published, |shared| shared.clone_from(&self.folders));
        for asked in wanted {
            if self.gone.load(Ordering::Relaxed) {
                return all;
            }
            if self.folders.values().flatten().any(|a| a == asked) {
                continue;
            }
            let (folders, published, watcher) = (&self.folders, &self.published, &mut self.watcher);
            let watched =
                threadbear_core::open_policy::with_local_path(Path::new(asked), |local| {
                    #[cfg(windows)]
                    let real = local.to_path_buf();
                    #[cfg(not(windows))]
                    let real = std::fs::canonicalize(local)?;
                    let new = !folders.contains_key(&real);
                    publish(published, |shared| {
                        shared.entry(real.clone()).or_default().push(asked.clone());
                    });
                    // Another spelling of a folder already watched shares its watch.
                    if !new {
                        return Ok(real);
                    }
                    let started = std::time::Instant::now();
                    slow_start();
                    let result = watcher.watch(&real, RecursiveMode::NonRecursive);
                    let took = started.elapsed();
                    if took >= SLOW {
                        // What the main thread was spared, in the log a spec keeps.
                        use std::io::Write as _;
                        let _ = writeln!(
                            std::io::stderr(),
                            "threadbear: a folder watch took {:.1} s to start",
                            took.as_secs_f64()
                        );
                    }
                    if let Err(e) = result {
                        publish(published, |shared| {
                            shared.remove(&real);
                        });
                        return Err(std::io::Error::other(e));
                    }
                    Ok(real)
                });
            match watched {
                Ok(real) => {
                    self.folders.entry(real).or_default().push(asked.clone());
                    let _ = self.started.send(Heard::Started(asked.clone()));
                }
                Err(_) => all = false,
            }
        }
        all
    }
}

/// How long each watch takes to start, scripted (`slow-folder-watch`), in ms.
#[cfg(feature = "automation")]
static SLOW_START_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[cfg(feature = "automation")]
pub(crate) fn slow_starts(seconds: f64) {
    SLOW_START_MS.store(
        (seconds * 1000.) as u64,
        std::sync::atomic::Ordering::Relaxed,
    );
}

/// A busy file events service, scripted: FSEventStreamStart waits on it.
fn slow_start() {
    #[cfg(feature = "automation")]
    std::thread::sleep(std::time::Duration::from_millis(
        SLOW_START_MS.load(std::sync::atomic::Ordering::Relaxed),
    ));
}
