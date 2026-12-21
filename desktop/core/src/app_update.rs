//! What the installed app was built from, and the rules it follows main by,
//! a port of the Swift app's `BuildInfo` and `AppUpdate`. The bundle's
//! `Contents/Resources/build.json` says the commit, the tree of `desktop/` at
//! it and the checkout whose main to follow; crash reports go by its origin
//! (only Mike's own repo reports to his Sentry).
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// `build.json`, as desktop/scripts/make-bundle.sh writes it: the same fields
/// as the Swift app's, so one reader would do for both.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BuildInfo {
    pub commit: String,
    pub short: String,
    /// The tree hash of `desktop/` at that commit (`git rev-parse
    /// <commit>:desktop`). Only a change under it changes what runs, so this,
    /// not the commit, says whether a build would be any different.
    pub app_tree: String,
    pub built_at: String,
    /// The checkout it was built from, whose main the updater follows.
    pub checkout: String,
    pub configuration: String,
    /// The checkout's origin remote when it was built.
    pub origin: Option<String>,
    /// Where its binaries were built: an ssh host, or "" for this Mac. None
    /// from a make-bundle.sh before 12 Nov 2026, or one not told.
    pub built_on: Option<String>,
    /// The web runtime build the bundle has inside it (make-bundle.sh puts
    /// it there after build.json is written, with its own marker), read
    /// from that marker rather than build.json.
    #[serde(skip)]
    pub web_runtime: Option<String>,
}

impl BuildInfo {
    pub fn path_in(bundle: &Path) -> PathBuf {
        bundle.join("Contents").join("Resources").join("build.json")
    }

    pub fn read(bundle: &Path) -> Option<BuildInfo> {
        let data = std::fs::read(Self::path_in(bundle)).ok()?;
        let mut info: BuildInfo = serde_json::from_slice(&data).ok()?;
        info.web_runtime = crate::web_runtime::bundled_runtime(bundle);
        Some(info)
    }

    /// Whether this staged bundle should go in over `running`: another tree,
    /// or the same tree made again with a web runtime inside that the
    /// running one hasn't (wants_runtime_in_bundle in
    /// desktop/gpui/src/app_update.rs). Never the same tree with the runtime
    /// gone: that would turn Chromium's sandbox off for nothing new
    /// (Codex's and Gemini's third reviews).
    pub fn replaces(&self, running: &BuildInfo) -> bool {
        self.app_tree != running.app_tree
            || (self.web_runtime.is_some() && self.web_runtime != running.web_runtime)
    }

    /// What the swap note names a bundle by: desktop/'s tree, and the web
    /// runtime inside, so a crash in the middle of swapping two bundles of
    /// one tree still tells which is which.
    pub fn identity(&self) -> String {
        match &self.web_runtime {
            Some(runtime) => format!("{}+web-runtime:{runtime}", self.app_tree),
            None => self.app_tree.clone(),
        }
    }

    /// github.com/mikecann/threadbear, however the URL was written.
    pub fn is_mikes_repo(&self) -> bool {
        self.origin
            .as_deref()
            .is_some_and(|o| repo_key(o) == "github.com/mikecann/threadbear")
    }
}

/// An origin URL as host/owner/name, lowercased, however it was written
/// (`isMikesRepo`, `repoKey` in runner/src/upstream.ts).
pub fn repo_key(origin: &str) -> String {
    let mut key = origin.trim().to_lowercase();
    if let Some(rest) = key.strip_prefix("git@") {
        key = rest.replace(':', "/");
    }
    if let Some(at) = key.find("://") {
        key = key[at + 3..].to_owned();
    }
    if let Some(at) = key.find('@') {
        if !key[..at].contains('/') {
            key = key[at + 1..].to_owned();
        }
    }
    let key = key.strip_suffix('/').unwrap_or(&key);
    key.strip_suffix(".git").unwrap_or(key).to_owned()
}

/// The bundle an executable runs from: `<bundle>/Contents/MacOS/<exe>`.
pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    if macos.file_name()? != "MacOS" || contents.file_name()? != "Contents" {
        return None;
    }
    contents.parent().map(Path::to_path_buf)
}

/// The installed app's bundle, in ~/Applications.
pub const APP_BUNDLE: &str = "Threadbear.app";
/// What it was called until 11 Dec 2026, while the Swift app still had the
/// plain name. An app installed under it keeps working there, and takes the
/// plain name itself (`take_plain_name`).
pub const OLD_APP_BUNDLE: &str = "Threadbear GPUI.app";

/// A path beside the installed bundle, named after it: where its next build
/// is staged ("next"), where the one it replaced waits to be deleted ("old")
/// and the note of a swap under way ("swapping").
pub fn beside_bundle(install: &Path, what: &str) -> PathBuf {
    let name = install
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    install.with_file_name(format!(".{name}.{what}"))
}

/// Whether the bundle at `path` is the old Swift app: its own executable and
/// its bundle id, and not the desktop app's.
pub fn is_swift_app(path: &Path) -> bool {
    let macos = path.join("Contents").join("MacOS");
    macos.join("Threadbear").is_file()
        && !macos.join("threadbear-gpui").exists()
        && std::fs::read(path.join("Contents").join("Info.plist")).is_ok_and(|plist| {
            let id = b"<string>com.mikerosoft.threadbear</string>";
            plist.windows(id.len()).any(|w| w == id)
        })
}

/// Moves the app installed under its old name (`old`, "Threadbear GPUI.app")
/// to its plain one (`plain`, "Threadbear.app"), with what was staged or kept
/// beside it. True if it moved; false with nothing under the old name.
///
/// The old Swift app had the plain name, and is still there on a Mac that
/// used it (the repo dropped it on 2 Dec 2026): it goes to the Trash first
/// (`trash`), unless it's running (`swift_running`). Anything else at the
/// plain name, the desktop app installed a second time included, is left,
/// and the app stays under its old name, where it works as before.
///
/// Done by the app itself as it restarts (the caller starts the next one
/// from `plain`), since only an app that knows both names can be moved: one
/// from before this looks for itself and its updates under the old name.
pub fn take_plain_name(
    old: &Path,
    plain: &Path,
    swift_running: impl FnOnce() -> bool,
    trash: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<bool, String> {
    if !old.exists() {
        return Ok(false);
    }
    if plain.symlink_metadata().is_ok() {
        if !is_swift_app(plain) {
            return Err(format!(
                "{} isn't the old Swift app, so it's left there and this app keeps its old name",
                plain.display()
            ));
        }
        if swift_running() {
            return Err(format!(
                "the old Swift app at {} is running, so this app keeps its old name for now",
                plain.display()
            ));
        }
        trash(plain).map_err(|e| {
            format!(
                "couldn't move the old Swift app at {} to the Trash: {e}",
                plain.display()
            )
        })?;
    }
    // A build left half made by a script that has stopped: never moved in.
    let _ = std::fs::remove_dir_all(beside_bundle(old, "next.making"));
    std::fs::rename(old, plain).map_err(|e| {
        format!(
            "couldn't rename {} to {}: {e}",
            old.display(),
            plain.display()
        )
    })?;
    for what in ["next", "old", "swapping"] {
        let from = beside_bundle(old, what);
        if from.symlink_metadata().is_err() {
            continue;
        }
        let to = beside_bundle(plain, what);
        remove(&to);
        if std::fs::rename(&from, &to).is_err() {
            remove(&from);
        }
    }
    Ok(true)
}

/// What an app that had the old name left beside it, cleared once it's
/// gone: a build its update script finished after the app had moved.
pub fn drop_old_name_leftovers(old: &Path) {
    if old.exists() {
        return;
    }
    for what in ["next", "next.making", "old", "swapping"] {
        remove(&beside_bundle(old, what));
    }
}

fn remove(path: &Path) {
    match path.symlink_metadata() {
        Ok(m) if m.is_dir() => {
            let _ = std::fs::remove_dir_all(path);
        }
        Ok(_) => {
            let _ = std::fs::remove_file(path);
        }
        Err(_) => {}
    }
}

/// runner.json's `updateBuildHosts`: the only Macs trusted to build what this
/// one runs (desktop/scripts/stage-update.sh). Check hosts never are.
pub fn update_build_hosts(runner_json: &Path) -> Vec<String> {
    let Ok(data) = std::fs::read(runner_json) else {
        return Vec::new();
    };
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(&data) else {
        return Vec::new();
    };
    match &json["updateBuildHosts"] {
        serde_json::Value::String(h) => vec![h.clone()],
        serde_json::Value::Array(a) => a
            .iter()
            .filter_map(|h| h.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

/// Whether a staged build may go in: built on this Mac, or on a host that's
/// in `updateBuildHosts` now. One that doesn't say where it was built was
/// staged before that was asked, when a check host could have built it
/// (Daybreak 108), and one from a host taken off the list since is no longer
/// trusted either.
pub fn builder_trusted(staged: &BuildInfo, update_build_hosts: &[String]) -> bool {
    match staged.built_on.as_deref() {
        Some("") => true,
        Some(host) => update_build_hosts.iter().any(|h| h == host),
        None => false,
    }
}

/// Deletes the staged bundle at `next` if its builder isn't trusted, and says
/// why. Before every swap and every look at what's staged. A swap cut short
/// that left the old bundle at `next` loses it here rather than to `old`,
/// which is the same: it was going. Err when one that isn't trusted is
/// still there (it couldn't be deleted): then nothing may be swapped in.
pub fn drop_untrusted_staged(next: &Path, runner_json: &Path) -> Result<Option<String>, String> {
    let Some(staged) = BuildInfo::read(next) else {
        return Ok(None);
    };
    if builder_trusted(&staged, &update_build_hosts(runner_json)) {
        return Ok(None);
    }
    let why = match &staged.built_on {
        Some(host) => format!(
            "the staged build {}: {host} isn't in updateBuildHosts",
            staged.short
        ),
        None => format!(
            "the staged build {}: it doesn't say which Mac built it",
            staged.short
        ),
    };
    match std::fs::remove_dir_all(next) {
        _ if !next.exists() => Ok(Some(format!("dropped {why}"))),
        Ok(()) => Err(format!("couldn't drop {why}; not swapping anything in")),
        Err(e) => Err(format!(
            "couldn't drop {why} ({e}); not swapping anything in"
        )),
    }
}

// Following main (the Swift app's `AppUpdate`): what to build, and putting a
// staged build in the installed one's place.

/// `git rev-parse` for main's `desktop/` tree in a checkout: what a build of
/// main would be made from. The build takes three files from the Swift app's
/// folder too (two pictures and the diagram library): a change to only those
/// comes in with the next change under desktop/, rather than every change to
/// the Swift app's resources making a build.
pub fn rev_parse_arguments(checkout: &str) -> Vec<String> {
    ["-C", checkout, "rev-parse", "refs/heads/main:desktop"]
        .map(String::from)
        .to_vec()
}

/// The tree from `git rev-parse`'s output.
pub fn tree_from_rev_parse(output: &str) -> String {
    output
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("+")
}

/// What a look at main does, by runner.json's followMain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    /// Compare main with what's running, and build what's new.
    Follow,
    /// followMain is off: nothing is built or dropped, but a build staged by
    /// hand (`desktop/scripts/stage-update.sh`) is still noticed, so Restart
    /// to Update is offered for it. It used to sit unseen until a quit.
    StagedOnly,
}

/// Only an explicit false turns following off.
pub fn look(follow_main: Option<bool>) -> Look {
    if follow_main == Some(false) {
        Look::StagedOnly
    } else {
        Look::Follow
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Nothing,
    /// Main's tree differs from what's running, no build is staged or under
    /// way, and this tree isn't known to fail.
    Build(String),
    /// What's staged no longer matches main, and main is what's running
    /// already: drop it.
    DropStaged,
}

pub fn decide(
    main_tree: &str,
    running: &BuildInfo,
    staged: Option<&BuildInfo>,
    building: Option<&str>,
    failed: Option<&str>,
    restarting: bool,
) -> Action {
    if restarting || building.is_some() {
        return Action::Nothing;
    }
    if main_tree == running.app_tree {
        return if staged.is_some() {
            Action::DropStaged
        } else {
            Action::Nothing
        };
    }
    // Let a staged build go in before starting another. Otherwise an idle
    // restart can cut off the new build just after it starts.
    if staged.is_some() || failed == Some(main_tree) {
        return Action::Nothing;
    }
    Action::Build(main_tree.to_owned())
}

/// Nearby landings become one update build. Compare the desktop tree, so a
/// runner-only landing doesn't extend the wait. Observe during a build too:
/// when it ends, only the newest tree is considered, with its own quiet time.
#[derive(Default)]
pub struct BuildDebounce {
    observed: Option<(String, std::time::Instant)>,
}

impl BuildDebounce {
    pub fn ready(
        &mut self,
        tree: &str,
        now: std::time::Instant,
        quiet: std::time::Duration,
    ) -> bool {
        let (last, since) = self.observed.get_or_insert_with(|| (tree.to_owned(), now));
        if last != tree {
            *last = tree.to_owned();
            *since = now;
        }
        now.saturating_duration_since(*since) >= quiet
    }

    /// How long until the tree last seen has been quiet for `quiet`: when to
    /// look again, rather than at the next five-minute look (which made two
    /// minutes up to seven; Codex's and Gemini's reviews).
    pub fn left(
        &self,
        now: std::time::Instant,
        quiet: std::time::Duration,
    ) -> Option<std::time::Duration> {
        let (_, since) = self.observed.as_ref()?;
        let at = *since + quiet;
        (at > now).then(|| at - now)
    }
}

/// How long main has to stay as it is before the app builds it: runner.json's
/// `updateQuietMinutes`, two by default. A few landings in a row then make
/// one build, not one each. Mike's says three, as his threads land all day and
/// each build takes a build host for minutes (it said ten until 24 Nov, which
/// with the build put off behind agents' work left his app half an hour to two
/// hours behind main); on a copy where one person lands now and then, ten
/// minutes was most of the wait to see a fix (Ville, 21 Nov).
pub const DEFAULT_QUIET_MINUTES: u32 = 2;

pub fn quiet_minutes(runner_json: &Path) -> u32 {
    std::fs::read(runner_json)
        .ok()
        .and_then(|d| serde_json::from_slice::<serde_json::Value>(&d).ok())
        .and_then(|j| j["updateQuietMinutes"].as_u64())
        .map(|m| m.min(24 * 60) as u32)
        .unwrap_or(DEFAULT_QUIET_MINUTES)
}

/// The priority the update build runs at: runner.json's `jobPriority` (or
/// THREADBEAR_JOB_PRIORITY), as the runner's own builds and checks
/// (runner/src/background.ts): `background` is macOS's `taskpolicy -b`,
/// as Mike's says, `low` (the default) `nice -n 10`, `normal` as it is.
/// Background made the first build on a copy without build hosts take 31
/// minutes, and every update crawl even with the Mac idle (Ville, 21 Nov).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JobPriority {
    Background,
    Low,
    Normal,
}

fn priority_of(v: &str) -> Option<JobPriority> {
    match v {
        "background" => Some(JobPriority::Background),
        "low" => Some(JobPriority::Low),
        "normal" => Some(JobPriority::Normal),
        _ => None,
    }
}

pub fn job_priority(runner_json: &Path, env: Option<&str>) -> JobPriority {
    if let Some(p) = env.and_then(priority_of) {
        return p;
    }
    std::fs::read(runner_json)
        .ok()
        .and_then(|d| serde_json::from_slice::<serde_json::Value>(&d).ok())
        .and_then(|j| j["jobPriority"].as_str().and_then(priority_of))
        .unwrap_or(JobPriority::Low)
}

/// Puts the staged bundle in the installed one's place in one exchange, so
/// there's never a moment with no app there: two renames left none if the
/// app was killed between them (Codex's review, 12 Nov). The old bundle (the
/// running one, when this is done on quit) then goes to `old`, to be deleted
/// at the next launch. `swapping` notes the incoming build's tree while it
/// happens: killed after the exchange, the old bundle is left at `next`, and
/// the note says it isn't the one to put in (`apply_staged`). Not the build
/// times, which a wrong clock gets wrong (Codex's second look).
pub fn swap(
    install: &Path,
    next: &Path,
    old: &Path,
    swapping: &Path,
    incoming: &str,
) -> std::io::Result<()> {
    if old.exists() {
        std::fs::remove_dir_all(old)?;
    }
    if !install.exists() {
        return std::fs::rename(next, install);
    }
    crate::private_file::write(swapping, incoming.as_bytes())?;
    exchange(next, install)?;
    std::fs::rename(next, old)?;
    std::fs::remove_file(swapping)
}

/// Swaps what two paths name, at once.
#[cfg(target_os = "macos")]
fn exchange(a: &Path, b: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt as _;
    let a = std::ffi::CString::new(a.as_os_str().as_bytes())?;
    let b = std::ffi::CString::new(b.as_os_str().as_bytes())?;
    // SAFETY: two NUL-terminated paths that live until the call returns.
    if unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_SWAP) } == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(target_os = "linux")]
fn exchange(a: &Path, b: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt as _;
    let a = std::ffi::CString::new(a.as_os_str().as_bytes())?;
    let b = std::ffi::CString::new(b.as_os_str().as_bytes())?;
    // SAFETY: two NUL-terminated paths that live until the call returns.
    if unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            a.as_ptr(),
            libc::AT_FDCWD,
            b.as_ptr(),
            libc::RENAME_EXCHANGE,
        )
    } == 0
    {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// Elsewhere (Windows has its own way in), two renames, putting the old one
/// back if the second fails.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn exchange(a: &Path, b: &Path) -> std::io::Result<()> {
    let aside = b.with_extension("swapping");
    std::fs::rename(b, &aside)?;
    if let Err(e) = std::fs::rename(a, b) {
        let _ = std::fs::rename(&aside, b);
        return Err(e);
    }
    std::fs::rename(&aside, a)
}

/// Swaps a staged bundle in if it would change anything, and says what was
/// swapped in. A staged bundle that matches what's running (a build that
/// finished after the same tree went in another way), or that has no
/// build.json, is dropped. Leftovers of an earlier swap go first.
pub fn apply_staged(
    install: &Path,
    next: &Path,
    old: &Path,
    swapping: &Path,
    running: Option<&BuildInfo>,
) -> Result<Option<BuildInfo>, String> {
    if old.exists() {
        let _ = std::fs::remove_dir_all(old);
    }
    // A swap cut short. If what's at `next` isn't the build it was putting
    // in, the exchange happened and that's the old bundle: it goes, rather
    // than back in. If it is, the exchange never happened: on as usual. The
    // note goes only once that's sorted, and a note that can't be read, or a
    // move that fails, stops here, so a later launch still knows (Codex, 12 Nov).
    match std::fs::read_to_string(swapping) {
        Ok(incoming) => {
            let at_next = BuildInfo::read(next).map(|b| b.identity());
            if next.exists() && at_next.as_deref() != Some(incoming.trim()) {
                std::fs::rename(next, old).map_err(|e| {
                    format!(
                        "couldn't move the old bundle left by a swap cut short out of the way: {e}"
                    )
                })?;
            }
            std::fs::remove_file(swapping)
                .map_err(|e| format!("couldn't clear the note of a swap cut short: {e}"))?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("couldn't read the note of a swap cut short: {e}")),
    }
    if !next.exists() {
        return Ok(None);
    }
    let Some(staged) = BuildInfo::read(next).filter(|s| running.is_none_or(|r| s.replaces(r)))
    else {
        let _ = std::fs::remove_dir_all(next);
        return Ok(None);
    };
    swap(install, next, old, swapping, &staged.identity())
        .map_err(|e| format!("couldn't put {} in place: {e}", next.display()))?;
    Ok(Some(staged))
}

/// With the app in front, this long with no input at all (a key, a click,
/// the pointer moving, a scroll) counts as not using it. Mike, 12 Nov: "The
/// auto restart should wait for there to be inactivity for five seconds
/// before starting."
pub const AUTO_RESTART_IDLE_SECONDS: f64 = 5.;

/// Whether a field holds words a restart would lose: anything other than
/// what it held when it was made, or last saved, whitespace aside.
pub fn typed_since(saved: &str, now: &str) -> bool {
    saved.trim() != now.trim()
}

/// How long after the last click or key in a web panel's page its restart
/// waits: typing there can't be read from here, so a page used lately
/// counts as being typed in (Codex's review, 12 Nov).
pub const WEB_PAGE_USED_SECONDS: f64 = 60.;

/// Whether a web panel's page holds a restart off: it has the keyboard, or
/// was clicked or typed in within `WEB_PAGE_USED_SECONDS` (`used_ago`, none
/// if never since the app opened).
pub fn web_page_holds(has_keyboard: bool, used_ago: Option<f64>) -> bool {
    has_keyboard || used_ago.is_some_and(|ago| ago < WEB_PAGE_USED_SECONDS)
}

/// What a restart to take a staged build is weighed against, once a second.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RestartMoment {
    /// A build is staged.
    pub staged: bool,
    /// The threads are in, so there's a list and a thread to put back.
    pub loaded: bool,
    /// Words or pictures in a box that a restart would lose: a message box,
    /// a schedule being edited, a thread being renamed.
    pub has_drafts: bool,
    /// Something under way that a restart would cut off: a drag (a file, a
    /// row, a selection with the button held), a trackpad gesture, a menu, a
    /// popover, a sheet or a dialog.
    pub held: bool,
    /// A window other than the main one has focus with a field being typed
    /// in (Settings, a review's notes): it would close with the restart.
    pub other_window_input: bool,
    /// The app is in front.
    pub active: bool,
    /// Seconds since the last input.
    pub idle_for: f64,
}

/// Whether to restart on its own to take a staged build: nothing typed would
/// be lost, nothing under way would be cut off, the threads are in, and Mike
/// isn't in the app (another app is in front) or hasn't touched it for
/// `AUTO_RESTART_IDLE_SECONDS`. Running threads don't hold it up: the runner
/// owns the turns and the app replays what it missed when it reconnects
/// (`shouldAutoRestart`).
///
/// The Swift app restarts in front only when its handover would go unseen
/// (the new build comes up under the old window). The GPUI app has no
/// handover, so its window goes and comes back on the thread he had open:
/// Mike would rather that than clicking Restart to Update (12 Nov), as he
/// keeps the app in front and the update otherwise never went in.
pub fn should_auto_restart(m: &RestartMoment) -> bool {
    if !m.staged || !m.loaded || m.has_drafts || m.held || m.other_window_input {
        return false;
    }
    !m.active || m.idle_for >= AUTO_RESTART_IDLE_SECONDS
}

/// What a staged build's restart is waiting on just now, for the Updates
/// panel. Mike, 13 Nov, after one sat staged with no word of why: "can it
/// just have a little countdown number on there or something? And that gets
/// reset when I do something?"
#[derive(Clone, Debug, PartialEq)]
pub enum RestartWait {
    /// Only his input holds it: whole seconds left of the idle wait, back to
    /// the full wait at each key, click or pointer move.
    Countdown(u32),
    /// Something a restart would lose or cut off, as the end of "It
    /// switches in once ..." ("the threads have loaded").
    Held(String),
}

/// What the restart waits on (`should_auto_restart`'s own reasons, in the
/// same order), or none when nothing's staged or it's going now. `why_held`
/// names what's typed or under way, asked only when that's what holds it.
pub fn restart_wait(m: &RestartMoment, why_held: impl FnOnce() -> String) -> Option<RestartWait> {
    if !m.staged {
        return None;
    }
    if !m.loaded {
        return Some(RestartWait::Held("the threads have loaded".to_owned()));
    }
    if m.has_drafts || m.held || m.other_window_input {
        return Some(RestartWait::Held(why_held()));
    }
    if !m.active || m.idle_for >= AUTO_RESTART_IDLE_SECONDS {
        return None;
    }
    // Rounded up, so it reads 5 while he's using the app and 1 last.
    Some(RestartWait::Countdown(
        (AUTO_RESTART_IDLE_SECONDS - m.idle_for.max(0.))
            .ceil()
            .max(1.) as u32,
    ))
}

/// The update script's arguments, at the priority asked for (`job_priority`).
/// Everything it starts inherits it, the copy to a build host and back
/// included.
pub fn build_command(
    script: &str,
    checkout: &str,
    next: &str,
    priority: JobPriority,
) -> (String, Vec<String>) {
    let run = ["/bin/bash", script, checkout, "--next", next].map(String::from);
    match priority {
        // Without taskpolicy (Linux), background is nice's lowest, as the
        // runner's own (runner/src/background.ts).
        JobPriority::Background if !cfg!(target_os = "macos") => (
            "nice".into(),
            ["-n", "19"]
                .map(String::from)
                .into_iter()
                .chain(run)
                .collect(),
        ),
        JobPriority::Background => (
            "/usr/sbin/taskpolicy".into(),
            std::iter::once("-b".to_owned()).chain(run).collect(),
        ),
        JobPriority::Low => (
            "/usr/bin/nice".into(),
            ["-n", "10"]
                .map(String::from)
                .into_iter()
                .chain(run)
                .collect(),
        ),
        JobPriority::Normal => (run[0].clone(), run[1..].to_vec()),
    }
}

/// What the failed build's own output says went wrong, for the Updates
/// panel: `output` is what the update log gained during the build. Its last
/// error line, or else its last line, without the terminal's colours, the
/// app's own notes, or the "error: " in front, as the panel's sentence
/// already says it failed. A compiler error beats cargo's closing "could not
/// compile", which says nothing a person can act on. On 20 Nov 2026 Ville's
/// app failed every update for a day on a missing cargo, and only the log
/// said so.
pub fn failure_reason(output: &str) -> Option<String> {
    let lines: Vec<String> = output
        .lines()
        // A progress line redrawn with \r shows only its last state.
        .map(|l| {
            strip_ansi(l.rsplit('\r').next().unwrap_or(l))
                .trim()
                .to_owned()
        })
        .filter(|l| !l.is_empty() && !is_app_note(l))
        .collect();
    let tail = &lines[lines.len().saturating_sub(40)..];
    let error = |l: &&String| {
        l.starts_with("error")
            || l.starts_with("fatal:")
            || l.contains("command not found")
            || l.contains("No such file or directory")
            || l.contains("No space left on device")
    };
    let line = tail
        .iter()
        .rev()
        .filter(error)
        .find(|l| !l.contains("could not compile"))
        .or_else(|| tail.iter().rev().find(error))
        .or(tail.last())?;
    // A script's "/path/stage-update.sh: line 236: cargo: command not found"
    // reads as its end.
    let line = line
        .split_once(": line ")
        .and_then(|(_, rest)| rest.split_once(": "))
        .map_or(line.as_str(), |(_, why)| why);
    // "error: x", "error[E0061]: x" and git's "fatal: x" are x.
    let line = match line.split_once(": ") {
        Some((head, why))
            if head == "fatal"
                || head == "error"
                || (head.starts_with("error[") && head.ends_with(']')) =>
        {
            why
        }
        _ => line,
    };
    let mut why: String = line.chars().take(200).collect();
    if line.chars().count() > 200 {
        why.push('…');
    }
    Some(why)
}

/// A line the app wrote in the update log itself (`[<time>] app: …`).
fn is_app_note(line: &str) -> bool {
    line.starts_with('[')
        && line
            .split_once("] ")
            .is_some_and(|(_, rest)| rest.starts_with("app: "))
}

/// The line without the terminal's escape sequences (colours, mostly).
fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // ESC [ ... final letter; anything else after ESC is one character.
            if chars.next() == Some('[') {
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() || c == '~' {
                        break;
                    }
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Longer than any dictation, so a Voice Type that died mid-word, or whose
/// pid has gone to another process, can't hold an update for good.
pub const DICTATION_HOLD_MAX_SECONDS: i64 = 10 * 60;

/// Whether Voice Type (Mike's dictation app, mikerosoft-tools/voice-type)
/// is hearing or pasting words, from its `native-status.json`: it records,
/// transcribes, then pastes into the app that was in front at key-down.
/// Holding its key isn't input the idle clock sees, so a restart went in two
/// seconds into a dictation and the paste went to the app that had quit
/// (16 Dec 2026). Busy as its own `isBusy` says, only while its process
/// lives (`alive`) and the file is under `DICTATION_HOLD_MAX_SECONDS` old,
/// and for `AUTO_RESTART_IDLE_SECONDS` after it last changed (a dictation
/// just pasted or given up), as the idle clock didn't see him talking.
pub fn voice_type_busy(
    status: &str,
    now: chrono::DateTime<chrono::Utc>,
    alive: impl Fn(i32) -> bool,
) -> bool {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(status) else {
        return false;
    };
    let busy = matches!(v["state"].as_str(), Some("recording" | "finalising"))
        || v["finalize_in_flight"].as_bool() == Some(true);
    let Some(ago) = v["updated_at"]
        .as_str()
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|at| (now - at.with_timezone(&chrono::Utc)).num_milliseconds() as f64 / 1000.)
    else {
        return false;
    };
    let pid = v["pid"]
        .as_i64()
        .and_then(|p| i32::try_from(p).ok())
        .filter(|p| *p > 0);
    // A clock put back makes the file look newer than it is.
    let holds = ago > -AUTO_RESTART_IDLE_SECONDS
        && if busy {
            ago < DICTATION_HOLD_MAX_SECONDS as f64
        } else {
            ago < AUTO_RESTART_IDLE_SECONDS
        };
    holds && pid.is_some_and(alive)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_type_mid_dictation_holds_a_restart_only_while_it_lives() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-16T07:20:10Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let status = |state: &str, in_flight: bool, at: &str| {
            format!(
                r#"{{"pid":4989,"state":"{state}","finalize_in_flight":{in_flight},"updated_at":"{at}"}}"#
            )
        };
        let busy = |state: &str, in_flight: bool, at: &str, alive: bool| {
            voice_type_busy(&status(state, in_flight, at), now, |_| alive)
        };
        // Updated 14 s ago, and 6 s ago.
        let (talking, done) = ("2026-12-16T07:19:56.1+00:00", "2026-12-16T07:20:04Z");
        assert!(busy("recording", false, talking, true));
        assert!(busy("finalising", false, talking, true));
        assert!(busy("idle", true, talking, true));
        // Just finished: five seconds more, as the idle clock missed him talking.
        assert!(busy("idle", false, "2026-12-16T07:20:08Z", true));
        assert!(!busy("idle", false, done, true));
        // Its process gone, or the file left from long ago.
        assert!(!busy("recording", false, talking, false));
        assert!(!busy("recording", false, "2026-12-16T07:05:00Z", true));
        assert!(!busy("idle", false, "2026-12-16T08:20:00Z", true));
        assert!(!voice_type_busy("not json", now, |_| true));
        assert!(!voice_type_busy(r#"{"state":"recording"}"#, now, |_| true));
    }

    // What the panel says of a failed build is the line that says why, not
    // the last line of the log (20 Nov 2026, a missing cargo).
    #[test]
    fn a_failed_build_says_the_line_that_says_why() {
        let missing_cargo = "Staging main (abc1234) from /x into /y\n\
            No update build hosts or check hosts in /r.json: building here.\n\
            /Users/v/threadbear/desktop/scripts/stage-update.sh: line 236: cargo: command not found\n\
            [2026-11-20T08:10:50.880Z] app: the update build failed (Some(127)); not tried again until main moves on\n";
        assert_eq!(
            failure_reason(missing_cargo).as_deref(),
            Some("cargo: command not found")
        );
        // A remote build hands back cargo's last lines, in colour.
        let remote = "Building on tinker-desk\n\
            \u{1b}[1m\u{1b}[31merror[E0061]\u{1b}[0m: this function takes 2 arguments but 1 argument was supplied\n\
            For more information about this error, try `rustc --explain E0061`.\n\
            error: could not compile `threadbear-gpui` (bin \"threadbear-gpui\") due to 1 previous error\n\
            The build on tinker-desk failed (exit 101).\n";
        assert_eq!(
            failure_reason(remote).as_deref(),
            Some("this function takes 2 arguments but 1 argument was supplied")
        );
        let only_could_not = "error: could not compile `threadbear-gpui` due to 1 previous error\nThe build on tinker-desk failed (exit 101).\n";
        assert_eq!(
            failure_reason(only_could_not).as_deref(),
            Some("could not compile `threadbear-gpui` due to 1 previous error")
        );
        // Nothing error-like: the last thing it said.
        assert_eq!(
            failure_reason(
                "Building on tinker-desk\nThe build on tinker-desk didn't say where it built.\n"
            )
            .as_deref(),
            Some("The build on tinker-desk didn't say where it built.")
        );
        assert_eq!(
            failure_reason("fatal: not a git repository\n").as_deref(),
            Some("not a git repository")
        );
        assert_eq!(
            failure_reason("\n  \n[2026-11-20T08:10:50.880Z] app: building main\n"),
            None
        );
        let long = format!("error: {}", "x".repeat(300));
        let why = failure_reason(&long).unwrap_or_default();
        assert_eq!(why.chars().count(), 201);
        assert!(why.ends_with('…'));
    }

    #[test]
    fn a_build_staged_by_hand_is_still_noticed_with_follow_main_off() {
        assert_eq!(look(Some(false)), Look::StagedOnly);
        assert_eq!(look(Some(true)), Look::Follow);
        assert_eq!(look(None), Look::Follow);
    }

    fn info(origin: Option<&str>) -> BuildInfo {
        BuildInfo {
            origin: origin.map(str::to_owned),
            ..Default::default()
        }
    }

    fn build(short: &str, tree: &str) -> BuildInfo {
        BuildInfo {
            commit: format!("{short}000"),
            short: short.into(),
            app_tree: tree.into(),
            configuration: "release".into(),
            ..Default::default()
        }
    }

    /// A bundle folder with a build.json and a marker file naming it.
    fn bundle(dir: &Path, name: &str, info: &BuildInfo) -> PathBuf {
        let url = dir.join(name);
        std::fs::create_dir_all(url.join("Contents/Resources")).unwrap();
        std::fs::write(BuildInfo::path_in(&url), serde_json::to_vec(info).unwrap()).unwrap();
        std::fs::write(url.join("Contents/marker"), &info.short).unwrap();
        url
    }

    #[test]
    fn only_a_build_from_here_or_an_update_build_host_goes_in() {
        let dir = temp("trusted");
        let json = dir.join("runner.json");
        let next = dir.join("next.app");
        let staged = |built_on: Option<&str>| {
            let _ = std::fs::remove_dir_all(&next);
            bundle(
                &dir,
                "next.app",
                &BuildInfo {
                    built_on: built_on.map(str::to_owned),
                    ..build("new", "t2")
                },
            );
        };
        // Check hosts never count, and a bundle that doesn't say goes.
        std::fs::write(
            &json,
            r#"{"checkHosts":["build-box"],"checkHost":"build-box"}"#,
        )
        .unwrap();
        for who in [Some("build-box"), None] {
            staged(who);
            assert!(
                drop_untrusted_staged(&next, &json).unwrap().is_some(),
                "{who:?}"
            );
            assert!(!next.exists(), "{who:?}");
        }
        staged(Some(""));
        assert_eq!(drop_untrusted_staged(&next, &json), Ok(None));
        assert!(next.exists());
        std::fs::write(
            &json,
            r#"{"checkHosts":["build-box"],"updateBuildHosts":["builder"]}"#,
        )
        .unwrap();
        staged(Some("builder"));
        assert_eq!(drop_untrusted_staged(&next, &json), Ok(None));
        staged(Some("build-box"));
        assert!(drop_untrusted_staged(&next, &json).unwrap().is_some());
        // No runner.json, or one that can't be read: only a build here.
        std::fs::remove_file(&json).unwrap();
        staged(Some("builder"));
        assert!(drop_untrusted_staged(&next, &json).unwrap().is_some());
        // One that can't be deleted is an error, so nothing is swapped in.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            staged(Some("builder"));
            let locked = next.join("Contents");
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
            let held = drop_untrusted_staged(&next, &json);
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(held.is_err(), "{held:?}");
            assert!(next.exists());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn marker(url: &Path) -> Option<String> {
        std::fs::read_to_string(url.join("Contents/marker")).ok()
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tb-app-update-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_build_runs_at_the_priority_runner_json_asks() {
        let (program, args) = build_command(
            "/b/stage-update.sh",
            "/repo",
            "/next",
            JobPriority::Background,
        );
        if cfg!(target_os = "macos") {
            assert_eq!(program, "/usr/sbin/taskpolicy");
            assert_eq!(
                args,
                [
                    "-b",
                    "/bin/bash",
                    "/b/stage-update.sh",
                    "/repo",
                    "--next",
                    "/next"
                ]
            );
        } else {
            assert_eq!(program, "nice");
            assert_eq!(
                args,
                [
                    "-n",
                    "19",
                    "/bin/bash",
                    "/b/stage-update.sh",
                    "/repo",
                    "--next",
                    "/next"
                ]
            );
        }
        let (program, args) = build_command("/b/s.sh", "/repo", "/next", JobPriority::Low);
        assert_eq!(program, "/usr/bin/nice");
        assert_eq!(
            args,
            [
                "-n",
                "10",
                "/bin/bash",
                "/b/s.sh",
                "/repo",
                "--next",
                "/next"
            ]
        );
        let (program, args) = build_command("/b/s.sh", "/repo", "/next", JobPriority::Normal);
        assert_eq!(program, "/bin/bash");
        assert_eq!(args, ["/b/s.sh", "/repo", "--next", "/next"]);

        let dir = temp("priority");
        let json = dir.join("runner.json");
        assert_eq!(
            job_priority(&json, None),
            JobPriority::Low,
            "no runner.json: low"
        );
        std::fs::write(
            &json,
            r#"{"jobPriority":"background","updateQuietMinutes":10}"#,
        )
        .unwrap();
        assert_eq!(job_priority(&json, None), JobPriority::Background);
        assert_eq!(
            job_priority(&json, Some("normal")),
            JobPriority::Normal,
            "the environment wins"
        );
        assert_eq!(
            job_priority(&json, Some("fast")),
            JobPriority::Background,
            "an unknown one is ignored"
        );
        assert_eq!(quiet_minutes(&json), 10);
        std::fs::write(&json, "{}").unwrap();
        assert_eq!(quiet_minutes(&json), DEFAULT_QUIET_MINUTES);
    }

    #[test]
    fn decides_whether_to_build() {
        let running = build("aaa", "t1");
        assert_eq!(
            decide("t1", &running, None, None, None, false),
            Action::Nothing
        );
        assert_eq!(
            decide("t2", &running, None, None, None, false),
            Action::Build("t2".into())
        );
        // Already staged, being built or known to fail: leave it.
        assert_eq!(
            decide("t2", &running, Some(&build("bbb", "t2")), None, None, false),
            Action::Nothing
        );
        assert_eq!(
            decide("t2", &running, None, Some("t2"), None, false),
            Action::Nothing
        );
        // A look that finishes after a newer main was read must not start
        // another build alongside the one already running.
        assert_eq!(
            decide("t3", &running, None, Some("t2"), None, false),
            Action::Nothing
        );
        assert_eq!(
            decide("t2", &running, None, None, Some("t2"), false),
            Action::Nothing
        );
        // A staged build goes in first; the new app considers the latest main.
        assert_eq!(
            decide(
                "t3",
                &running,
                Some(&build("bbb", "t2")),
                None,
                Some("t2"),
                false
            ),
            Action::Nothing
        );
        assert_eq!(
            decide("t3", &running, None, None, Some("t2"), false),
            Action::Build("t3".into())
        );
        // Main is back to what's running while something else is staged.
        assert_eq!(
            decide("t1", &running, Some(&build("bbb", "t2")), None, None, false),
            Action::DropStaged
        );
        // During handover next has already moved into place, but the old
        // app is still alive. Its pending git read mustn't rebuild t2.
        assert_eq!(
            decide("t2", &running, None, None, None, true),
            Action::Nothing
        );
    }

    #[test]
    fn update_builds_wait_for_the_latest_desktop_tree_to_settle() {
        use std::time::{Duration, Instant};
        let now = Instant::now();
        let mut quiet = BuildDebounce::default();
        let ten = Duration::from_secs(600);
        assert!(!quiet.ready("t2", now, ten));
        assert!(!quiet.ready("t2", now + Duration::from_secs(599), ten));
        assert!(quiet.ready("t2", now + Duration::from_secs(600), ten));
        // More landings during a build collapse into the newest tree.
        assert!(!quiet.ready("t3", now + Duration::from_secs(601), ten));
        assert!(!quiet.ready("t4", now + Duration::from_secs(900), ten));
        assert!(!quiet.ready("t4", now + Duration::from_secs(1499), ten));
        assert!(quiet.ready("t4", now + Duration::from_secs(1500), ten));
        // A busy host retry, or a landing outside desktop/, keeps its wait.
        assert!(quiet.ready("t4", now + Duration::from_secs(1800), ten));
        // When to look again: the moment the newest tree's wait is up.
        let mut fresh = BuildDebounce::default();
        assert_eq!(fresh.left(now, ten), None);
        let two = Duration::from_secs(120);
        assert!(!fresh.ready("t5", now, two));
        assert_eq!(
            fresh.left(now + Duration::from_secs(30), two),
            Some(Duration::from_secs(90))
        );
        assert_eq!(fresh.left(now + two, two), None);
    }

    /// A moment that would restart: staged, loaded, nothing typed or under
    /// way, the app in front and untouched for the idle time.
    fn quiet() -> RestartMoment {
        RestartMoment {
            staged: true,
            loaded: true,
            active: true,
            idle_for: AUTO_RESTART_IDLE_SECONDS,
            ..Default::default()
        }
    }

    #[test]
    fn restarts_in_front_once_untouched_for_five_seconds() {
        assert_eq!(AUTO_RESTART_IDLE_SECONDS, 5.);
        assert!(should_auto_restart(&quiet()));
        assert!(should_auto_restart(&RestartMoment {
            idle_for: 600.,
            ..quiet()
        }));
        // Touched within the last five seconds: not yet.
        assert!(!should_auto_restart(&RestartMoment {
            idle_for: 4.9,
            ..quiet()
        }));
        assert!(!should_auto_restart(&RestartMoment {
            idle_for: 0.,
            ..quiet()
        }));
    }

    #[test]
    fn the_wait_counts_down_and_starts_again_with_input() {
        let held = || "the message box in “Fix it” is sent or cleared".to_owned();
        let wait = |m: RestartMoment| restart_wait(&m, held);
        // In use: the full five. Then down to 1, and none once it's going.
        assert_eq!(
            wait(RestartMoment {
                idle_for: 0.,
                ..quiet()
            }),
            Some(RestartWait::Countdown(5))
        );
        assert_eq!(
            wait(RestartMoment {
                idle_for: 0.4,
                ..quiet()
            }),
            Some(RestartWait::Countdown(5))
        );
        assert_eq!(
            wait(RestartMoment {
                idle_for: 2.5,
                ..quiet()
            }),
            Some(RestartWait::Countdown(3))
        );
        assert_eq!(
            wait(RestartMoment {
                idle_for: 4.9,
                ..quiet()
            }),
            Some(RestartWait::Countdown(1))
        );
        assert_eq!(wait(quiet()), None);
        assert_eq!(
            wait(RestartMoment {
                active: false,
                idle_for: 0.,
                ..quiet()
            }),
            None
        );
        // Whatever holds it is said instead, in front or behind.
        for moment in [
            RestartMoment {
                has_drafts: true,
                ..quiet()
            },
            RestartMoment {
                held: true,
                active: false,
                ..quiet()
            },
            RestartMoment {
                other_window_input: true,
                idle_for: 0.,
                ..quiet()
            },
        ] {
            assert_eq!(wait(moment), Some(RestartWait::Held(held())));
        }
        assert_eq!(
            wait(RestartMoment {
                loaded: false,
                has_drafts: true,
                ..quiet()
            }),
            Some(RestartWait::Held("the threads have loaded".into()))
        );
        assert_eq!(
            wait(RestartMoment {
                staged: false,
                idle_for: 0.,
                ..quiet()
            }),
            None
        );
        // It says a wait exactly when it isn't restarting.
        for m in [
            quiet(),
            RestartMoment {
                idle_for: 1.,
                ..quiet()
            },
            RestartMoment {
                held: true,
                ..quiet()
            },
            RestartMoment {
                active: false,
                ..quiet()
            },
        ] {
            assert_eq!(wait(m).is_none(), should_auto_restart(&m), "{m:?}");
        }
    }

    #[test]
    fn a_field_holds_what_was_typed_since_it_was_saved() {
        assert!(!typed_since("", ""));
        assert!(!typed_since("Ship it", "Ship it "));
        assert!(typed_since("", "half a thought"));
        assert!(typed_since("Ship it", "Ship it by Friday"));
        // Cleared is a change too: goals being rewritten from nothing.
        assert!(typed_since("Ship it", ""));
    }

    #[test]
    fn a_web_page_holds_while_it_has_the_keyboard_or_was_used_lately() {
        assert!(web_page_holds(true, None));
        assert!(web_page_holds(false, Some(5.)));
        assert!(!web_page_holds(false, Some(WEB_PAGE_USED_SECONDS)));
        assert!(!web_page_holds(false, None));
    }

    #[test]
    fn restarts_straight_away_with_another_app_in_front() {
        assert!(should_auto_restart(&RestartMoment {
            active: false,
            idle_for: 0.,
            ..quiet()
        }));
    }

    #[test]
    fn never_restarts_over_something_typed_or_under_way() {
        for (why, moment) in [
            (
                "unsent words",
                RestartMoment {
                    has_drafts: true,
                    ..quiet()
                },
            ),
            (
                "a drag, a gesture, a menu, a sheet or a dialog",
                RestartMoment {
                    held: true,
                    ..quiet()
                },
            ),
            (
                "typing in another window",
                RestartMoment {
                    other_window_input: true,
                    ..quiet()
                },
            ),
            (
                "no build staged",
                RestartMoment {
                    staged: false,
                    ..quiet()
                },
            ),
            (
                "the threads not in yet",
                RestartMoment {
                    loaded: false,
                    ..quiet()
                },
            ),
        ] {
            assert!(!should_auto_restart(&moment), "in front: {why}");
            // Nor with another app in front: what's typed or open would still go.
            assert!(
                !should_auto_restart(&RestartMoment {
                    active: false,
                    idle_for: 0.,
                    ..moment
                }),
                "behind: {why}"
            );
        }
    }

    #[test]
    fn the_tree_is_desktops_from_rev_parse() {
        assert_eq!(
            rev_parse_arguments("/repo"),
            ["-C", "/repo", "rev-parse", "refs/heads/main:desktop"]
        );
        assert_eq!(tree_from_rev_parse("aaa111\n"), "aaa111");
    }

    #[test]
    fn swap_puts_the_staged_bundle_in_place_and_keeps_the_old() {
        let dir = temp("swap");
        let install = bundle(&dir, "Threadbear GPUI.app", &build("aaa", "t1"));
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("bbb", "t2"));
        let old = dir.join(".Threadbear GPUI.app.old");
        let swapping = dir.join(".Threadbear GPUI.app.swapping");
        swap(&install, &next, &old, &swapping, "t2").unwrap();
        assert!(!swapping.exists(), "the note goes once it's done");
        assert_eq!(marker(&install).as_deref(), Some("bbb"));
        assert_eq!(marker(&old).as_deref(), Some("aaa"));
        assert!(!next.exists());
        // A swap that can't happen leaves the installed one where it is: the
        // exchange is one step, done or not.
        assert!(swap(&install, &dir.join("gone.app"), &old, &swapping, "t9").is_err());
        assert_eq!(marker(&install).as_deref(), Some("bbb"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The web runtime put in a bundle whole, as make-bundle.sh does.
    fn put_runtime_in(bundle: &Path) {
        let frameworks = bundle.join("Contents/Frameworks");
        let framework = frameworks.join(crate::web_runtime::FRAMEWORK);
        std::fs::create_dir_all(framework.join("Libraries")).unwrap();
        std::fs::write(framework.join("Chromium Embedded Framework"), b"cef").unwrap();
        std::fs::write(framework.join("Libraries/libcef_sandbox.dylib"), b"sb").unwrap();
        for (suffix, _) in crate::web_runtime::HELPER_KINDS {
            let name = format!("{}{suffix}", crate::web_runtime::HELPER_NAME);
            let macos = frameworks.join(format!("{name}.app/Contents/MacOS"));
            std::fs::create_dir_all(&macos).unwrap();
            std::fs::write(macos.join(name), b"helper").unwrap();
        }
        std::fs::write(
            bundle
                .join("Contents/Resources")
                .join(crate::web_runtime::IN_APP_MARKER),
            crate::web_runtime::CEF_VERSION,
        )
        .unwrap();
    }

    #[test]
    fn a_bundle_made_again_to_take_in_the_web_runtime_is_swapped_in() {
        let dir = temp("apply-runtime");
        let install = bundle(&dir, "Threadbear GPUI.app", &build("aaa", "t1"));
        let old = dir.join(".Threadbear GPUI.app.old");
        let swapping = dir.join(".Threadbear GPUI.app.swapping");
        let running = BuildInfo::read(&install).unwrap();
        assert_eq!(running.web_runtime, None);
        // A marker with parts missing counts as no runtime, as the app takes
        // it (InApp).
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("aab", "t1"));
        std::fs::write(
            next.join("Contents/Resources")
                .join(crate::web_runtime::IN_APP_MARKER),
            crate::web_runtime::CEF_VERSION,
        )
        .unwrap();
        assert_eq!(BuildInfo::read(&next).unwrap().web_runtime, None);
        // The same tree, made again with the runtime whole inside it: it goes
        // in, rather than being dropped as the build that's running.
        put_runtime_in(&next);
        let staged = BuildInfo::read(&next).unwrap();
        assert_eq!(
            staged.web_runtime.as_deref(),
            Some(crate::web_runtime::CEF_VERSION)
        );
        assert_ne!(staged.identity(), running.identity());
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&running))
                .unwrap()
                .map(|b| b.short),
            Some("aab".to_owned())
        );
        assert_eq!(marker(&install).as_deref(), Some("aab"));
        // Made again with the same runtime as what's running now: dropped.
        let running = BuildInfo::read(&install).unwrap();
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("aac", "t1"));
        put_runtime_in(&next);
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&running)),
            Ok(None)
        );
        assert!(!next.exists());
        // The same tree without the runtime (it was deleted, then main was
        // staged by hand): dropped, so Chromium's sandbox stays on.
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("aad", "t1"));
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&running)),
            Ok(None)
        );
        assert_eq!(marker(&install).as_deref(), Some("aab"));
        // Another tree without it (a CEF bump before its download): goes in.
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("bbb", "t2"));
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&running))
                .unwrap()
                .map(|b| b.short),
            Some("bbb".to_owned())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_staged_swaps_only_a_different_build() {
        let dir = temp("apply");
        let install = bundle(&dir, "Threadbear GPUI.app", &build("aaa", "t1"));
        let old = dir.join(".Threadbear GPUI.app.old");
        let swapping = dir.join(".Threadbear GPUI.app.swapping");
        // The same tree as what's running: dropped, nothing swapped.
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("aab", "t1"));
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&build("aaa", "t1"))),
            Ok(None)
        );
        assert!(!next.exists());
        assert_eq!(marker(&install).as_deref(), Some("aaa"));
        // A leftover from an earlier swap is cleared, and a new build goes in.
        bundle(&dir, ".Threadbear GPUI.app.old", &build("zzz", "t0"));
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("bbb", "t2"));
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&build("aaa", "t1")))
                .unwrap()
                .map(|b| b.short),
            Some("bbb".to_owned())
        );
        assert_eq!(marker(&install).as_deref(), Some("bbb"));
        assert_eq!(marker(&old).as_deref(), Some("aaa"));
        // Nothing staged: nothing happens.
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&build("bbb", "t2"))),
            Ok(None)
        );
        // A staged folder with no build.json is dropped.
        std::fs::create_dir_all(&next).unwrap();
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&build("bbb", "t2"))),
            Ok(None)
        );
        assert!(!next.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_swap_cut_short_is_finished_the_right_way() {
        let dir = temp("cut-short");
        let old = dir.join(".Threadbear GPUI.app.old");
        let swapping = dir.join(".Threadbear GPUI.app.swapping");
        // Killed after the exchange: the new one's in place, the old one's
        // left at next, and the note says t2 was coming in. The old one goes,
        // not back in, whatever the clocks said.
        let install = bundle(&dir, "Threadbear GPUI.app", &build("bbb", "t2"));
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("aaa", "t1"));
        std::fs::write(&swapping, "t2").unwrap();
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&build("bbb", "t2"))),
            Ok(None)
        );
        assert_eq!(marker(&install).as_deref(), Some("bbb"));
        assert!(!next.exists() && !swapping.exists());
        // Killed before it: the note and the staged one agree, so it goes in.
        let _ = std::fs::remove_dir_all(&old);
        let install = bundle(&dir, "Threadbear GPUI.app", &build("aaa", "t1"));
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("bbb", "t2"));
        std::fs::write(&swapping, "t2").unwrap();
        assert_eq!(
            apply_staged(&install, &next, &old, &swapping, Some(&build("aaa", "t1")))
                .unwrap()
                .map(|b| b.short),
            Some("bbb".to_owned())
        );
        assert_eq!(marker(&install).as_deref(), Some("bbb"));
        assert!(!swapping.exists());
        // Cut short after the exchange, and the old one can't be moved out of
        // the way (a file where .old goes): the note stays, nothing goes in.
        let install = bundle(&dir, "Threadbear GPUI.app", &build("ddd", "t4"));
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("ccc", "t3"));
        let _ = std::fs::remove_dir_all(&old);
        std::fs::create_dir_all(old.join("in-the-way")).unwrap();
        std::fs::write(old.join("in-the-way").join("x"), "x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o500)).unwrap();
            std::fs::write(&swapping, "t4").unwrap();
            assert!(
                apply_staged(&install, &next, &old, &swapping, Some(&build("ddd", "t4"))).is_err()
            );
            assert!(swapping.exists(), "the note stays until it's sorted");
            assert_eq!(marker(&install).as_deref(), Some("ddd"));
            std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Only a build of Mike's own repo reports to his Sentry.
    #[test]
    fn only_mikes_repo_counts_as_mikes() {
        for url in [
            "https://github.com/mikecann/threadbear.git",
            "https://github.com/MikeCann/threadbear",
            "git@github.com:mikecann/threadbear.git",
            "ssh://git@github.com/mikecann/threadbear",
            "https://x-access-token@github.com/mikecann/threadbear/",
        ] {
            assert!(info(Some(url)).is_mikes_repo(), "{url}");
        }
        assert!(!info(Some("https://github.com/someone/threadbear.git")).is_mikes_repo());
        assert!(!info(Some("")).is_mikes_repo());
        assert!(
            !info(None).is_mikes_repo(),
            "built before origin was recorded, or no origin"
        );
    }

    #[test]
    fn reads_what_the_bundle_script_writes() {
        let dir = std::env::temp_dir().join(format!("tb-build-info-{}", std::process::id()));
        let bundle = dir.join("Threadbear GPUI.app");
        std::fs::create_dir_all(bundle.join("Contents/Resources")).unwrap();
        std::fs::write(
            BuildInfo::path_in(&bundle),
            r#"{"commit":"abc1234def","short":"abc1234","appTree":"t9","builtAt":"2026-11-11T10:00:00+00:00","checkout":"/repo","configuration":"release","origin":"git@github.com:mikecann/threadbear.git"}"#,
        )
        .unwrap();
        let read = BuildInfo::read(&bundle).unwrap();
        assert_eq!(
            (read.short.as_str(), read.app_tree.as_str()),
            ("abc1234", "t9")
        );
        assert!(read.is_mikes_repo());
        assert_eq!(BuildInfo::read(&dir.join("missing.app")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A desktop bundle, as make-bundle.sh lays one out.
    fn desktop_app(dir: &Path, name: &str, info: &BuildInfo) -> PathBuf {
        let path = bundle(dir, name, info);
        std::fs::create_dir_all(path.join("Contents/MacOS")).unwrap();
        std::fs::write(path.join("Contents/MacOS/threadbear-gpui"), "app").unwrap();
        path
    }

    /// The old Swift app's bundle.
    fn swift_app(dir: &Path) -> PathBuf {
        let path = dir.join(APP_BUNDLE);
        std::fs::create_dir_all(path.join("Contents/MacOS")).unwrap();
        std::fs::write(path.join("Contents/MacOS/Threadbear"), "swift").unwrap();
        std::fs::write(
            path.join("Contents/Info.plist"),
            "<key>CFBundleIdentifier</key>\n\t<string>com.mikerosoft.threadbear</string>",
        )
        .unwrap();
        path
    }

    fn never_trashed(_: &Path) -> Result<(), String> {
        panic!("nothing should go to the Trash")
    }

    #[test]
    fn whats_beside_the_bundle_is_named_after_it() {
        assert_eq!(
            beside_bundle(Path::new("/a/Applications/Threadbear.app"), "next"),
            Path::new("/a/Applications/.Threadbear.app.next")
        );
        assert_eq!(
            beside_bundle(Path::new("/a/Applications/Threadbear GPUI.app"), "old"),
            Path::new("/a/Applications/.Threadbear GPUI.app.old")
        );
    }

    #[test]
    fn the_app_takes_its_plain_name_with_what_was_beside_it() {
        let dir = temp("plain-name");
        let old = desktop_app(&dir, OLD_APP_BUNDLE, &build("bbb", "t2"));
        let plain = dir.join(APP_BUNDLE);
        // The bundle a swap just replaced, the one this app still runs from.
        bundle(&dir, ".Threadbear GPUI.app.old", &build("aaa", "t1"));
        bundle(
            &dir,
            ".Threadbear GPUI.app.next.making",
            &build("ccc", "t3"),
        );
        // One left under the new name by something earlier goes.
        bundle(&dir, ".Threadbear.app.old", &build("zzz", "t0"));
        assert_eq!(
            take_plain_name(&old, &plain, || false, never_trashed),
            Ok(true)
        );
        assert!(!old.exists());
        assert_eq!(BuildInfo::read(&plain).unwrap().short, "bbb");
        assert_eq!(
            BuildInfo::read(&dir.join(".Threadbear.app.old"))
                .unwrap()
                .short,
            "aaa"
        );
        assert!(!dir.join(".Threadbear GPUI.app.old").exists());
        assert!(!dir.join(".Threadbear GPUI.app.next.making").exists());
        // Nothing under the old name: nothing to do, and nothing touched.
        assert_eq!(
            take_plain_name(&old, &plain, || false, never_trashed),
            Ok(false)
        );
        assert_eq!(BuildInfo::read(&plain).unwrap().short, "bbb");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_old_swift_app_goes_to_the_trash_unless_its_running() {
        let dir = temp("plain-name-swift");
        let old = desktop_app(&dir, OLD_APP_BUNDLE, &build("bbb", "t2"));
        let plain = swift_app(&dir);
        assert!(is_swift_app(&plain));
        assert!(!is_swift_app(&old));
        // Running: both stay where they are.
        let held = take_plain_name(&old, &plain, || true, never_trashed);
        assert!(held.unwrap_err().contains("is running"));
        assert!(old.exists() && is_swift_app(&plain));
        // A Trash that won't take it: the same.
        let refused = take_plain_name(&old, &plain, || false, |_| Err("no".into()));
        assert!(refused.unwrap_err().contains("to the Trash: no"));
        assert!(old.exists() && is_swift_app(&plain));
        // Not running: trashed, and the app has the name.
        let trash = dir.join("trash");
        let moved = take_plain_name(
            &old,
            &plain,
            || false,
            |app| std::fs::rename(app, &trash).map_err(|e| e.to_string()),
        );
        assert_eq!(moved, Ok(true));
        assert!(is_swift_app(&trash));
        assert!(!old.exists());
        assert_eq!(BuildInfo::read(&plain).unwrap().short, "bbb");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn anything_else_at_the_plain_name_is_left() {
        let dir = temp("plain-name-taken");
        let old = desktop_app(&dir, OLD_APP_BUNDLE, &build("bbb", "t2"));
        // The desktop app, installed again under the new name.
        let plain = desktop_app(&dir, APP_BUNDLE, &build("ccc", "t3"));
        let left = take_plain_name(&old, &plain, || false, never_trashed);
        assert!(left.unwrap_err().contains("isn't the old Swift app"));
        assert_eq!(BuildInfo::read(&old).unwrap().short, "bbb");
        assert_eq!(BuildInfo::read(&plain).unwrap().short, "ccc");
        // A plain file, or a folder that's no app at all.
        std::fs::remove_dir_all(&plain).unwrap();
        std::fs::write(&plain, "not an app").unwrap();
        assert!(take_plain_name(&old, &plain, || false, never_trashed).is_err());
        assert!(old.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn old_name_leftovers_go_once_the_app_has_moved() {
        let dir = temp("plain-name-leftovers");
        let old = desktop_app(&dir, OLD_APP_BUNDLE, &build("bbb", "t2"));
        let next = bundle(&dir, ".Threadbear GPUI.app.next", &build("ccc", "t3"));
        std::fs::write(dir.join(".Threadbear GPUI.app.swapping"), "x").unwrap();
        // Still installed under the old name: they're its own.
        drop_old_name_leftovers(&old);
        assert!(next.exists());
        std::fs::remove_dir_all(&old).unwrap();
        drop_old_name_leftovers(&old);
        assert!(!next.exists());
        assert!(!dir.join(".Threadbear GPUI.app.swapping").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_bundle_is_found_from_its_executable() {
        let exe =
            Path::new("/Users/me/Applications/Threadbear GPUI.app/Contents/MacOS/threadbear-gpui");
        assert_eq!(
            bundle_of(exe).as_deref(),
            Some(Path::new("/Users/me/Applications/Threadbear GPUI.app"))
        );
        assert_eq!(
            bundle_of(Path::new("/repo/desktop/target/debug/threadbear-gpui")),
            None
        );
    }
}
