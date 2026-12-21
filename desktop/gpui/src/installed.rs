// Whether this launch is the installed app, the one Mike really runs: a
// release build, running as ~/Applications/Threadbear.app, not scripted.
// Only that one reports crashes and freezes to Sentry, keeps a hang watch in
// ~/Library/Logs and (later) updates itself, as the Swift app's
// `AppUpdater.isInstalledApp` has it. Agents run debug builds, the specs'
// scripted builds and release builds in temp folders (the perf tools) all
// day, and none of those may report or touch the installed app's files.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use threadbear_core::app_update::{bundle_of, BuildInfo, APP_BUNDLE, OLD_APP_BUNDLE};

pub(crate) struct Launch {
    /// The bundle's build.json, from desktop/scripts/make-bundle.sh.
    pub(crate) build: Option<BuildInfo>,
    pub(crate) installed: bool,
    /// Driven by a script (the specs, an agent): THREADBEAR_AUTOMATION.
    pub(crate) scripted: bool,
}

/// Worked out once, at the first ask.
pub(crate) fn launch() -> &'static Launch {
    static LAUNCH: OnceLock<Launch> = OnceLock::new();
    LAUNCH.get_or_init(|| {
        let bundle = std::env::current_exe().ok().and_then(|exe| bundle_of(&exe));
        let build = bundle.as_deref().and_then(BuildInfo::read);
        let scripted = std::env::var_os("THREADBEAR_AUTOMATION").is_some();
        // A debug build, or one with the scripted control in it, is never the
        // installed app, wherever it is.
        let release = !cfg!(debug_assertions) && !cfg!(feature = "automation");
        let installed =
            release && !scripted && bundle.as_deref().is_some_and(|b| same(b, &install_dir()));
        Launch {
            build,
            installed,
            scripted,
        }
    })
}

/// Where the installed app lives: ~/Applications/Threadbear.app, as
/// desktop/scripts/install-app.sh puts it. Until 11 Dec 2026 it was
/// Threadbear GPUI.app, and an app still running from there is installed
/// there, updates and all, until it takes the plain name as it restarts
/// (app_update.rs, `take_plain_name`). THREADBEAR_GPUI_APP_DIR names another
/// place, for trying the self-update on a throwaway copy.
pub(crate) fn install_dir() -> PathBuf {
    match install_names() {
        Names::Elsewhere(dir) => dir,
        Names::Ours { plain, old } => {
            if under_old_name(&old) {
                old
            } else {
                plain
            }
        }
    }
}

pub(crate) enum Names {
    /// The usual place, and the one the app had under its old name.
    Ours { plain: PathBuf, old: PathBuf },
    /// THREADBEAR_GPUI_APP_DIR's.
    Elsewhere(PathBuf),
}

pub(crate) fn install_names() -> Names {
    match std::env::var_os("THREADBEAR_GPUI_APP_DIR") {
        Some(dir) if !dir.is_empty() => Names::Elsewhere(PathBuf::from(dir)),
        _ => {
            let apps = home_dir().join("Applications");
            Names::Ours {
                plain: apps.join(APP_BUNDLE),
                old: apps.join(OLD_APP_BUNDLE),
            }
        }
    }
}

/// Set once this run has moved the app to its plain name: it started under
/// the old one, and whatever turns up there afterwards isn't it.
static TOOK_PLAIN_NAME: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub(crate) fn took_plain_name() {
    TOOK_PLAIN_NAME.store(true, Ordering::Relaxed);
}

/// Whether this run is the app installed under its old name, still there.
fn under_old_name(old: &Path) -> bool {
    static STARTED_FROM: OnceLock<Option<PathBuf>> = OnceLock::new();
    !TOOK_PLAIN_NAME.load(Ordering::Relaxed)
        && STARTED_FROM
            .get_or_init(|| std::env::current_exe().ok().and_then(|exe| bundle_of(&exe)))
            .as_deref()
            .is_some_and(|bundle| old.exists() && same(bundle, old))
}

/// ~/Library/Logs/Threadbear, where the Swift app's hang watch writes too.
/// The runner keeps the Mac's folder names on every system for now, and so
/// does this.
pub(crate) fn logs_dir() -> PathBuf {
    home_dir().join("Library").join("Logs").join("Threadbear")
}

pub(crate) fn home_dir() -> PathBuf {
    // Windows has no HOME unless a shell set one; its home is USERPROFILE.
    // Without this the home was `.`, wherever the app was started from.
    std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .or_else(|| {
            if cfg!(windows) {
                std::env::var_os("USERPROFILE").filter(|h| !h.is_empty())
            } else {
                None
            }
        })
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn same(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// The app talks to the real runner's data folder (not the mock's or a dev
/// runner's), so what it does is Mike's.
pub(crate) fn on_real_data() -> bool {
    let home = threadbear_client::config::RunnerConfig::from_env().home;
    let default = threadbear_client::config::default_home();
    same(&home, &default)
}
