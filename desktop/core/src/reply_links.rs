// What a link in a reply does, with no UI in it: the Swift app's FileLinks
// (what a click on a file or web link does, and the right-click menus that
// also set it), ChromeProfiles and Chrome's windows from BrowserBear (a web
// link's "Open in Chrome" items) and LinkPeekCard's words (the card that
// shows after the pointer rests on a link). The GPUI app draws and acts on
// these (gpui/src/reply_links.rs), everything it opens going through its
// open gate.
use crate::highlights::{self, text::address};
use serde_json::Value;
use std::path::{Path, PathBuf};

// ---------------------------------------------------------------- file links

/// What a file link can do, from its right-click menu; the menu's Default
/// also sets which one a plain click does (`FileLinkAction`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum FileLinkAction {
    /// Docs and pictures in the pane, anything else (code) in its app: how a
    /// click worked before there was a choice.
    #[default]
    Automatic,
    Panel,
    App,
    Finder,
}

impl FileLinkAction {
    /// The ways to open a file, in the menu's order.
    pub const OPEN: [FileLinkAction; 3] = [
        FileLinkAction::Panel,
        FileLinkAction::App,
        FileLinkAction::Finder,
    ];
    /// The choices under Default.
    pub const DEFAULTS: [FileLinkAction; 4] = [
        FileLinkAction::Automatic,
        FileLinkAction::Panel,
        FileLinkAction::App,
        FileLinkAction::Finder,
    ];

    /// The name it's saved under: the Swift app's raw values, so the two
    /// read each other's choice the same way.
    pub fn key(self) -> &'static str {
        match self {
            FileLinkAction::Automatic => "automatic",
            FileLinkAction::Panel => "panel",
            FileLinkAction::App => "app",
            FileLinkAction::Finder => "finder",
        }
    }

    pub fn from_key(key: &str) -> Option<FileLinkAction> {
        FileLinkAction::DEFAULTS
            .into_iter()
            .find(|a| a.key() == key)
    }

    pub fn symbol(self) -> &'static str {
        match self {
            FileLinkAction::Automatic => "wand.and.stars",
            FileLinkAction::Panel => "sidebar.right",
            FileLinkAction::App => "arrow.up.forward.app",
            FileLinkAction::Finder => "folder",
        }
    }

    /// Its menu item's words. `app` is the app the system opens this file
    /// in ("Xcode"), for "Open in Xcode".
    pub fn title(self, app: Option<&str>) -> String {
        match self {
            FileLinkAction::Automatic => {
                "Panel for Docs, Code and Pictures, App for the Rest".to_owned()
            }
            FileLinkAction::Panel => "Open in Panel".to_owned(),
            FileLinkAction::App => app.map_or_else(
                || "Open in Default App".to_owned(),
                |name| format!("Open in {name}"),
            ),
            FileLinkAction::Finder => finder_title().to_owned(),
        }
    }

    /// What a click on a file link does: another machine's file always opens
    /// in the pane (it isn't on this Mac to open in an app or show in Finder);
    /// otherwise ⌘ (Control elsewhere) always means its app, and so does a
    /// project file on this computer with an app to open it; otherwise what
    /// Default says (`FileLinkAction.forClick`).
    pub fn for_click(
        command_key: bool,
        remote: bool,
        opens_in_its_app: bool,
        chosen: FileLinkAction,
    ) -> FileLinkAction {
        if remote {
            return FileLinkAction::Panel;
        }
        if command_key || opens_in_its_app {
            return FileLinkAction::App;
        }
        chosen
    }

    /// Automatic made definite for one file: the kinds the pane draws (docs,
    /// pictures, pages, text, data and code) and folders in the pane, the
    /// rest in its app (`openTranscriptFile`). An app is a folder that
    /// launches: an ask's "Open Bearmail" button browsed its insides in the
    /// pane (7 Dec 2026).
    pub fn resolved(self, path: &str, is_folder: bool) -> FileLinkAction {
        match self {
            FileLinkAction::Automatic if is_folder && is_app_bundle(path) => FileLinkAction::App,
            FileLinkAction::Automatic if is_folder || highlights::previews_in_pane(path) => {
                FileLinkAction::Panel
            }
            FileLinkAction::Automatic => FileLinkAction::App,
            other => other,
        }
    }
}

/// A macOS app bundle by its name (`Bearmail.app`, `Bearmail.app/`).
pub fn is_app_bundle(path: &str) -> bool {
    highlights::last_component(path.trim_end_matches('/'))
        .to_ascii_lowercase()
        .ends_with(".app")
}

/// "Show in Finder" on a Mac; the system's file browser elsewhere.
pub fn finder_title() -> &'static str {
    if cfg!(target_os = "macos") {
        "Show in Finder"
    } else {
        "Show in Folder"
    }
}

// ---------------------------------------------------------------- web links

/// What a click on a web link does, in a reply and in Highlights' Links:
/// Mike's browser by default (where his sign-ins are), or the pane. Set
/// from Default in a link's right-click menu (`WebLinkAction`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum WebLinkAction {
    #[default]
    Browser,
    Panel,
}

impl WebLinkAction {
    pub const ALL: [WebLinkAction; 2] = [WebLinkAction::Browser, WebLinkAction::Panel];

    pub fn key(self) -> &'static str {
        match self {
            WebLinkAction::Browser => "browser",
            WebLinkAction::Panel => "panel",
        }
    }

    pub fn from_key(key: &str) -> Option<WebLinkAction> {
        WebLinkAction::ALL.into_iter().find(|a| a.key() == key)
    }

    pub fn symbol(self) -> &'static str {
        match self {
            WebLinkAction::Browser => "safari",
            WebLinkAction::Panel => "sidebar.right",
        }
    }

    /// `browser` is the default browser's name ("Google Chrome").
    pub fn title(self, browser: Option<&str>) -> String {
        match self {
            WebLinkAction::Browser => browser.map_or_else(
                || "Open in Browser".to_owned(),
                |name| format!("Open in {name}"),
            ),
            WebLinkAction::Panel => "Open in Panel".to_owned(),
        }
    }

    /// What a click does: ⌘ always means the browser, whatever Default says.
    pub fn for_click(command_key: bool, chosen: WebLinkAction) -> WebLinkAction {
        if command_key {
            WebLinkAction::Browser
        } else {
            chosen
        }
    }
}

// ---------------------------------------------------------------- Chrome's profiles

/// Chrome's own id, which the default browser and running apps are matched by.
pub const CHROME_BUNDLE_ID: &str = "com.google.Chrome";

/// A Chrome profile with a window open, for "Open in Chrome: convex.dev":
/// Mike runs a Chrome window per account (personal, Convex, ...), and a
/// plain open goes to whichever he used last, often the wrong sign-in
/// (Mike, 6 Nov).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChromeProfile {
    /// The profile's folder in Chrome's data, "Default" or "Profile 5":
    /// what `--profile-directory` takes.
    pub directory: String,
    /// The name Chrome shows on the profile ("convex.dev").
    pub name: String,
    /// Its Google account picture, when Chrome has saved one.
    pub picture: Option<PathBuf>,
}

impl ChromeProfile {
    pub fn title(&self) -> String {
        format!("Open in Chrome: {}", self.name)
    }
}

/// Where Chrome keeps its profiles' data on this system, under `home`.
pub fn chrome_data_folder(home: &str) -> PathBuf {
    let home = Path::new(home);
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Google/Chrome")
    } else if cfg!(windows) {
        std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| home.join("AppData/Local"))
            .join("Google/Chrome/User Data")
    } else {
        home.join(".config/google-chrome")
    }
}

/// The open profiles in Chrome's "Local State": `last_active_profiles` is
/// the ones with a window, which Chrome rewrites as windows open and close
/// (a few seconds late, as it batches writes), named from `info_cache`. In
/// Chrome's order, so the menu doesn't reshuffle (`ChromeProfiles.parse`).
pub fn chrome_profiles(
    local_state: &str,
    folder: &Path,
    exists: &dyn Fn(&Path) -> bool,
) -> Vec<ChromeProfile> {
    let Ok(root) = serde_json::from_str::<Value>(local_state) else {
        return Vec::new();
    };
    let profile = &root["profile"];
    let (Some(active), Some(info)) = (
        profile["last_active_profiles"].as_array(),
        profile["info_cache"].as_object(),
    ) else {
        return Vec::new();
    };
    active
        .iter()
        .filter_map(Value::as_str)
        .filter_map(|directory| {
            let entry = info.get(directory)?;
            let name = entry["name"]
                .as_str()
                .filter(|n| !n.is_empty())
                .unwrap_or(directory)
                .to_owned();
            let picture = entry["gaia_picture_file_name"]
                .as_str()
                .filter(|f| !f.is_empty())
                .map(|file| folder.join(directory).join(file))
                .filter(|p| exists(p));
            Some(ChromeProfile {
                directory: directory.to_owned(),
                name,
                picture,
            })
        })
        .collect()
}

/// The profiles a web link's menu offers: only when Chrome is the default
/// browser and running, and more than one has a window open; with one
/// there's nothing to choose, so the menu keeps its single browser item.
pub fn offered_profiles(
    profiles: Vec<ChromeProfile>,
    chrome_is_default_and_running: bool,
) -> Vec<ChromeProfile> {
    if chrome_is_default_and_running && profiles.len() > 1 {
        profiles
    } else {
        Vec::new()
    }
}

// ---------------------------------------------------------------- Chrome's windows

/// A tab in one of Chrome's windows. Its icon is what tells two windows of
/// one profile apart in the menu.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChromeTab {
    pub title: String,
    /// The tab the window is showing.
    pub active: bool,
    /// Its favicon's key in `ChromeWindows::icons`, when Chrome has one.
    pub icon: Option<String>,
}

/// One of Chrome's open windows, for a web link's "Open in Chrome" submenu.
/// Mike keeps several windows across his profiles and wants the link in a
/// particular one (18 Dec). Each is named by its profile and told apart by
/// its tabs' icons (Mike, 19 Dec). The list comes from BrowserBear, whose
/// extension runs in each profile: macOS keeps other apps out of Chrome's
/// own files (`Local State`, `Sessions`), so Threadbear can't work out a
/// window's profile itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChromeWindow {
    /// BrowserBear's id for the profile, which opening in it takes.
    pub profile_id: String,
    /// The profile's name as Chrome shows it ("Michael (convex.dev)"), else
    /// its email.
    pub profile: String,
    /// Chrome's id for the window.
    pub window_id: i64,
    pub incognito: bool,
    pub tabs: Vec<ChromeTab>,
}

impl ChromeWindow {
    /// What the window is showing: its front tab's title.
    pub fn showing(&self) -> &str {
        self.tabs
            .iter()
            .find(|t| t.active)
            .map(|t| t.title.trim())
            .filter(|t| !t.is_empty())
            .unwrap_or("Untitled window")
    }

    /// The profile's name, marked when the window is incognito.
    pub fn label(&self) -> String {
        if self.incognito {
            format!("{} (Incognito)", self.profile)
        } else {
            self.profile.clone()
        }
    }
}

/// Chrome's windows, most recently used first, and their tabs' favicons
/// (PNG bytes) by key.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChromeWindows {
    pub windows: Vec<ChromeWindow>,
    pub icons: std::collections::BTreeMap<String, Vec<u8>>,
}

/// BrowserBear's command listing every Chrome window in every profile it's
/// in, with the tabs' favicons, and the one opening a page in one of them.
pub const CHROME_WINDOWS_COMMAND: &str = "panelChromeWindows";
pub const CHROME_OPEN_COMMAND: &str = "panelChromeOpen";

/// `CHROME_WINDOWS_COMMAND`'s answer read back: `{windows: [{profile: {id,
/// name, email}, windowId, incognito, tabs: [{title, active, icon}]}],
/// icons: {key: "data:image/png;base64,…"}}`. None when it isn't that, as
/// from a BrowserBear too old to have the command.
pub fn chrome_windows(result: &Value) -> Option<ChromeWindows> {
    use base64::Engine as _;
    let windows = result["windows"]
        .as_array()?
        .iter()
        .filter_map(|w| {
            let profile = &w["profile"];
            let profile_id = profile["id"].as_str().filter(|id| !id.is_empty())?;
            let name = [&profile["name"], &profile["email"]]
                .into_iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .find(|n| !n.is_empty())
                .unwrap_or("Chrome");
            let tabs = w["tabs"]
                .as_array()
                .map(|tabs| {
                    tabs.iter()
                        .map(|t| ChromeTab {
                            title: t["title"].as_str().unwrap_or("").to_owned(),
                            active: t["active"].as_bool().unwrap_or(false),
                            icon: t["icon"].as_str().map(str::to_owned),
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(ChromeWindow {
                profile_id: profile_id.to_owned(),
                profile: name.to_owned(),
                window_id: w["windowId"].as_i64()?,
                incognito: w["incognito"].as_bool().unwrap_or(false),
                tabs,
            })
        })
        .collect();
    let icons = result["icons"]
        .as_object()
        .map(|icons| {
            icons
                .iter()
                .filter_map(|(key, data)| {
                    let encoded = data.as_str()?.strip_prefix("data:image/png;base64,")?;
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(encoded)
                        .ok()?;
                    Some((key.clone(), bytes))
                })
                .collect()
        })
        .unwrap_or_default();
    Some(ChromeWindows { windows, icons })
}

/// What a web link's menu offers for Chrome, past its plain browser item.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ChromeOffer {
    /// Just the browser item: Chrome isn't the browser in use, or there's
    /// one window, or one profile open.
    #[default]
    Nothing,
    /// "Open in Chrome ›", a submenu of every window: more than one is open.
    Windows(ChromeWindows),
    /// "Open in Chrome: <profile>" each: when BrowserBear couldn't list
    /// Chrome's windows, from `Local State` (which Windows and Linux let
    /// Threadbear read, though macOS doesn't).
    Profiles(Vec<ChromeProfile>),
}

impl ChromeOffer {
    /// `windows` is BrowserBear's list, `None` when it couldn't be asked;
    /// `profiles` the open ones `Local State` names, used only then.
    pub fn new(
        chrome_is_default_and_running: bool,
        windows: Option<ChromeWindows>,
        profiles: impl FnOnce() -> Vec<ChromeProfile>,
    ) -> ChromeOffer {
        if !chrome_is_default_and_running {
            return ChromeOffer::Nothing;
        }
        match windows {
            Some(windows) if windows.windows.len() > 1 => ChromeOffer::Windows(windows),
            Some(_) => ChromeOffer::Nothing,
            None => match offered_profiles(profiles(), true) {
                profiles if profiles.is_empty() => ChromeOffer::Nothing,
                profiles => ChromeOffer::Profiles(profiles),
            },
        }
    }
}

pub const OPEN_IN_CHROME_TITLE: &str = "Open in Chrome";

/// The most tab icons a window's row shows; past it, "+N".
pub const WINDOW_ICONS: usize = 10;

/// The "Open in Chrome" submenu: a row per window, its profile's name over
/// its tabs' icons (Mike's pick, 19 Dec). The order never follows which
/// window was used last, which kept swapping the rows (Mike, 23 Dec):
/// profiles go by name, and a profile's windows by Chrome's id for them,
/// which is the order they were opened in.
pub fn chrome_window_entries(windows: &ChromeWindows) -> Vec<LinkMenuEntry> {
    let mut rows: Vec<(usize, &ChromeWindow)> = windows.windows.iter().enumerate().collect();
    rows.sort_by_cached_key(|(_, w)| (w.profile.to_lowercase(), w.profile_id.clone(), w.window_id));
    rows.into_iter()
        .map(|(index, w)| LinkMenuEntry::Window {
            title: format!("{}: {}", w.label(), w.showing()),
            profile: w.label(),
            icons: w
                .tabs
                .iter()
                .take(WINDOW_ICONS)
                .map(|t| (t.icon.clone(), t.active))
                .collect(),
            more: w.tabs.len().saturating_sub(WINDOW_ICONS),
            choice: LinkChoice::OpenInWindow(index),
        })
        .collect()
}

// ---------------------------------------------------------------- the menus

/// What choosing a link menu's item does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkChoice {
    OpenFile(FileLinkAction),
    SetFileClick(FileLinkAction),
    OpenWeb(WebLinkAction),
    /// The `index`-th offered Chrome profile.
    OpenInProfile(usize),
    /// The `index`-th offered Chrome window.
    OpenInWindow(usize),
    SetWebClick(WebLinkAction),
    CopyPath,
    CopyLink,
}

/// One line of a link's menu.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkMenuEntry {
    Item {
        title: String,
        symbol: &'static str,
        choice: LinkChoice,
    },
    /// Greyed: said, with nothing to do.
    Note {
        title: String,
        symbol: &'static str,
    },
    Separator,
    /// One of Chrome's windows in "Open in Chrome ›": its profile's name
    /// over its tabs' icons (the key in `ChromeWindows::icons`, and whether
    /// it's the tab in front), and how many more tabs there are. `title`
    /// names it for scripts and screen readers: the profile and what the
    /// window is showing.
    Window {
        title: String,
        profile: String,
        icons: Vec<(Option<String>, bool)>,
        more: usize,
        choice: LinkChoice,
    },
    /// A submenu: "Open in Chrome ›" and its windows.
    Submenu {
        title: String,
        symbol: &'static str,
        entries: Vec<LinkMenuEntry>,
    },
    /// "Default", which sets what a plain click does: its choices, the
    /// current one ticked.
    Defaults {
        choices: Vec<(String, &'static str, LinkChoice, bool)>,
    },
}

impl LinkMenuEntry {
    /// The words a script names it by.
    pub fn title(&self) -> &str {
        match self {
            LinkMenuEntry::Item { title, .. }
            | LinkMenuEntry::Note { title, .. }
            | LinkMenuEntry::Window { title, .. }
            | LinkMenuEntry::Submenu { title, .. } => title,
            LinkMenuEntry::Separator => "---",
            LinkMenuEntry::Defaults { .. } => "Default",
        }
    }
}

pub const DEFAULT_TITLE: &str = "Default";
pub const DEFAULT_SYMBOL: &str = "cursorarrow.click";

/// A file link's right-click menu (`FileLinkMenu`): the ways to open it,
/// Copy Path, and Default. `found` is whether the link names a file; `remote`
/// is another machine's thread (whose files aren't on this Mac to open in an
/// app or show in Finder, only to read into the pane); `app` is the app the
/// system opens it in.
pub fn file_link_menu(
    found: bool,
    remote: bool,
    app: Option<&str>,
    click: FileLinkAction,
) -> Vec<LinkMenuEntry> {
    if !found {
        return vec![LinkMenuEntry::Note {
            title: "Couldn't Find This File".to_owned(),
            symbol: "questionmark.folder",
        }];
    }
    if remote {
        return vec![
            LinkMenuEntry::Item {
                title: FileLinkAction::Panel.title(None),
                symbol: FileLinkAction::Panel.symbol(),
                choice: LinkChoice::OpenFile(FileLinkAction::Panel),
            },
            LinkMenuEntry::Separator,
            LinkMenuEntry::Item {
                title: "Copy Path".to_owned(),
                symbol: "doc.on.doc",
                choice: LinkChoice::CopyPath,
            },
        ];
    }
    let mut menu: Vec<LinkMenuEntry> = FileLinkAction::OPEN
        .into_iter()
        .map(|a| LinkMenuEntry::Item {
            title: a.title(app),
            symbol: a.symbol(),
            choice: LinkChoice::OpenFile(a),
        })
        .collect();
    menu.push(LinkMenuEntry::Separator);
    menu.push(LinkMenuEntry::Item {
        title: "Copy Path".to_owned(),
        symbol: "doc.on.doc",
        choice: LinkChoice::CopyPath,
    });
    menu.push(LinkMenuEntry::Separator);
    // "Default App" rather than this file's app: the choice is for every
    // file link, and they open in different apps.
    let choices = FileLinkAction::DEFAULTS
        .into_iter()
        .map(|a| {
            (
                a.title(None),
                a.symbol(),
                LinkChoice::SetFileClick(a),
                a == click,
            )
        })
        .collect();
    menu.push(LinkMenuEntry::Defaults { choices });
    menu
}

/// A web link's right-click menu (`WebLinkMenu`): the browser, or Chrome's
/// windows in a submenu, or one item per open Chrome profile; the pane,
/// Copy Link, and Default.
pub fn web_link_menu(
    browser: Option<&str>,
    chrome: &ChromeOffer,
    click: WebLinkAction,
) -> Vec<LinkMenuEntry> {
    let mut menu = Vec::new();
    match chrome {
        ChromeOffer::Nothing => menu.push(LinkMenuEntry::Item {
            title: WebLinkAction::Browser.title(browser),
            symbol: WebLinkAction::Browser.symbol(),
            choice: LinkChoice::OpenWeb(WebLinkAction::Browser),
        }),
        ChromeOffer::Windows(windows) => menu.push(LinkMenuEntry::Submenu {
            title: OPEN_IN_CHROME_TITLE.to_owned(),
            symbol: WebLinkAction::Browser.symbol(),
            entries: chrome_window_entries(windows),
        }),
        ChromeOffer::Profiles(profiles) => {
            for (index, profile) in profiles.iter().enumerate() {
                menu.push(LinkMenuEntry::Item {
                    title: profile.title(),
                    symbol: WebLinkAction::Browser.symbol(),
                    choice: LinkChoice::OpenInProfile(index),
                });
            }
        }
    }
    menu.push(LinkMenuEntry::Item {
        title: WebLinkAction::Panel.title(browser),
        symbol: WebLinkAction::Panel.symbol(),
        choice: LinkChoice::OpenWeb(WebLinkAction::Panel),
    });
    menu.push(LinkMenuEntry::Separator);
    menu.push(LinkMenuEntry::Item {
        title: "Copy Link".to_owned(),
        symbol: "link",
        choice: LinkChoice::CopyLink,
    });
    menu.push(LinkMenuEntry::Separator);
    menu.push(LinkMenuEntry::Defaults {
        choices: web_defaults(browser, click),
    });
    menu
}

/// Default's choices for web links, the current one ticked: the same
/// choice in a reply's menu and a Highlights link's.
pub fn web_defaults(
    browser: Option<&str>,
    click: WebLinkAction,
) -> Vec<(String, &'static str, LinkChoice, bool)> {
    WebLinkAction::ALL
        .into_iter()
        .map(|a| {
            (
                a.title(browser),
                a.symbol(),
                LinkChoice::SetWebClick(a),
                a == click,
            )
        })
        .collect()
}

// ---------------------------------------------------------------- the hover card

/// What a link's hover card says (`LinkPeekCard`): a page's title and
/// address; a file's name and folder, and whether it's here to open.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeekWords {
    pub title: String,
    pub detail: String,
    pub footer: String,
}

/// A page's card: the link's words, unless they're just the address again,
/// then the page's host.
pub fn page_peek(url: &str, words: &str) -> PeekWords {
    let shown = address(url);
    let words = words.trim();
    let title = if !words.is_empty() && !shown.starts_with(words) && !url.starts_with(words) {
        words.to_owned()
    } else {
        host(url).unwrap_or_else(|| shown.clone())
    };
    PeekWords {
        title,
        detail: shown,
        footer: "Click to open".to_owned(),
    }
}

/// A file's card: its name, its folder with `~` for home, and what a click
/// does. `away` names another Mac whose file it is.
pub fn file_peek(path: &str, exists: bool, away: Option<&str>, home: &str) -> PeekWords {
    let name = highlights::last_component(path).to_owned();
    let trimmed = path.trim_end_matches('/');
    let split = if crate::reducer::text::is_windows_path(trimmed) {
        trimmed.rsplit_once(['/', '\\'])
    } else {
        trimmed.rsplit_once('/')
    };
    let parent = split.map_or("", |(dir, _)| if dir.is_empty() { "/" } else { dir });
    let detail = crate::new_thread::abbreviate_home(parent, home);
    let footer = match (exists, away) {
        (true, _) => "Click to open".to_owned(),
        (false, Some(away)) => format!("On {away}. Click to open."),
        (false, None) => "Not found on this Mac".to_owned(),
    };
    PeekWords {
        title: name,
        detail,
        footer,
    }
}

/// What a file's card shows over its words.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PeekPicture {
    /// The picture itself.
    Image,
    /// Its first lines: text, code, Markdown and pages.
    Lines,
    /// A bounded first-page or first-frame raster, when the platform can make one.
    Thumbnail,
    /// Its kind's symbol.
    Symbol,
}

/// The pictures and text the pane previews get a look at their contents;
/// anything else (a folder, a PDF, a project) its symbol.
pub fn peek_picture(path: &str) -> PeekPicture {
    if matches!(
        crate::open_policy::media_kind(path),
        Some(crate::open_policy::Media::Pdf | crate::open_policy::Media::Video)
    ) {
        return PeekPicture::Thumbnail;
    }
    let lower = path.to_lowercase();
    if highlights::looks_like_picture(path) || lower.ends_with(".svg") {
        return PeekPicture::Image;
    }
    match highlights::viewer_for_path(path) {
        highlights::Viewer::Text | highlights::Viewer::Web => PeekPicture::Lines,
        highlights::Viewer::Picture => PeekPicture::Symbol,
    }
}

/// The first `lines` lines of a file's start, for its card: tabs as spaces,
/// none longer than `width` characters, a cut-off character at the end of
/// the sample dropped. None for one that isn't text.
pub fn first_lines(sample: &[u8], lines: usize, width: usize) -> Option<Vec<String>> {
    if !highlights::looks_like_text(sample) {
        return None;
    }
    let text = match std::str::from_utf8(sample) {
        Ok(text) => text.to_owned(),
        Err(e) => String::from_utf8_lossy(&sample[..e.valid_up_to()]).into_owned(),
    };
    Some(
        text.lines()
            .take(lines)
            .map(|line| {
                line.replace('\t', "    ")
                    .chars()
                    .take(width)
                    .collect::<String>()
                    .trim_end()
                    .to_owned()
            })
            .collect(),
    )
}

/// A web address's host, without its port or sign-in (`URL.host()`).
pub fn host(url: &str) -> Option<String> {
    let rest = url.split_once("://")?.1;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if authority.starts_with('[') {
        authority.split_inclusive(']').next().unwrap_or(authority)
    } else {
        authority.split(':').next().unwrap_or(authority)
    };
    (!host.is_empty()).then(|| host.to_owned())
}

// ------------------------------------------------------ links into the thread

/// A link back into the thread (docs/protocol.md, "Links into the thread"):
/// `work:<words>` quotes a step of the turn's working, `thread:<id>` is
/// another thread, `review:<id>` a design review, and `button:<id>` a reply
/// button (reply_buttons.rs), which its pill presses rather than a click.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ThreadLink {
    Step(String),
    Thread(String),
    Review(String),
    Button(String),
}

/// What a link in a reply opens in the app, or None for anything else (a
/// page, a file). The scheme in any case; the rest percent-decoded as it is,
/// so an empty or spaced one still names its (missing) step or thread, and
/// the click says it found nothing. The phones and the website trim it and
/// read an empty one as no link (shared/cases/thread-links.json).
pub fn thread_link(url: &str) -> Option<ThreadLink> {
    let (scheme, rest) = url.split_once(':')?;
    match scheme.to_ascii_lowercase().as_str() {
        "work" => Some(ThreadLink::Step(percent_decode(rest))),
        "thread" => Some(ThreadLink::Thread(percent_decode(rest))),
        "review" => Some(ThreadLink::Review(percent_decode(rest))),
        "button" => crate::reply_buttons::id_of(url).map(|id| ThreadLink::Button(id.to_owned())),
        _ => None,
    }
}

/// `%20` and friends back to what a link's words were; a `%` not followed by
/// two hex digits stays as it is, and bytes that aren't UTF-8 become U+FFFD.
pub fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(a), Some(b)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(a * 16 + b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_click_on_a_file_link_does_what_default_says_unless_command_is_held() {
        assert_eq!(
            FileLinkAction::for_click(false, false, false, FileLinkAction::Automatic),
            FileLinkAction::Automatic
        );
        assert_eq!(
            FileLinkAction::for_click(true, false, false, FileLinkAction::Panel),
            FileLinkAction::App,
            "⌘ always means its app"
        );
        assert_eq!(
            FileLinkAction::for_click(false, false, true, FileLinkAction::Panel),
            FileLinkAction::App,
            "a project file goes to its app"
        );
        assert_eq!(
            FileLinkAction::for_click(false, true, true, FileLinkAction::Panel),
            FileLinkAction::Panel,
            "another Mac's copy has none of its media"
        );
        assert_eq!(
            FileLinkAction::for_click(false, true, false, FileLinkAction::Finder),
            FileLinkAction::Panel,
            "another machine's file opens in the pane even when Default is Show in Finder"
        );
        assert_eq!(
            FileLinkAction::for_click(false, true, false, FileLinkAction::App),
            FileLinkAction::Panel,
            "another machine's file opens in the pane even when Default is App"
        );
        assert_eq!(
            FileLinkAction::for_click(true, true, false, FileLinkAction::Automatic),
            FileLinkAction::Panel,
            "command-clicking another machine's file still opens in the pane"
        );
        // Automatic made definite: docs, code and pictures in the pane, the rest in its app.
        assert_eq!(
            FileLinkAction::Automatic.resolved("/w/notes.md", false),
            FileLinkAction::Panel
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/w/shot.PNG", false),
            FileLinkAction::Panel
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/w/main.rs", false),
            FileLinkAction::Panel
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/w/put-1.json", false),
            FileLinkAction::Panel
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/w/build.zip", false),
            FileLinkAction::App
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/w/src", true),
            FileLinkAction::Panel,
            "a folder is browsed in the pane"
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/Applications/Bearmail.app", true),
            FileLinkAction::App,
            "an app launches"
        );
        assert_eq!(
            FileLinkAction::Automatic.resolved("/Applications/Bearmail.App/", true),
            FileLinkAction::App
        );
        assert_eq!(
            FileLinkAction::Panel.resolved("/Applications/Bearmail.app", true),
            FileLinkAction::Panel,
            "Open in Panel still browses it"
        );
        // A plain click sends an app to itself whatever Default says (the
        // desktop app's `opens_in_its_app`).
        assert!(is_app_bundle("/Applications/Bearmail.app"));
        assert!(is_app_bundle("/Applications/Bearmail.APP/"));
        assert!(!is_app_bundle("/w/apps"));
        assert!(!is_app_bundle("/w/Bearmail.app.md"));
        assert_eq!(
            FileLinkAction::Finder.resolved("/w/notes.md", false),
            FileLinkAction::Finder
        );
        assert_eq!(
            WebLinkAction::for_click(true, WebLinkAction::Panel),
            WebLinkAction::Browser
        );
        assert_eq!(
            WebLinkAction::for_click(false, WebLinkAction::Panel),
            WebLinkAction::Panel
        );
    }

    #[test]
    fn choices_are_saved_by_the_swift_apps_names() {
        for a in FileLinkAction::DEFAULTS {
            assert_eq!(FileLinkAction::from_key(a.key()), Some(a));
        }
        assert_eq!(
            FileLinkAction::from_key("automatic"),
            Some(FileLinkAction::Automatic)
        );
        assert_eq!(WebLinkAction::from_key("panel"), Some(WebLinkAction::Panel));
        assert_eq!(WebLinkAction::from_key("nonsense"), None);
    }

    #[test]
    fn a_file_links_menu_has_its_ways_to_open_copy_path_and_default() {
        let menu = file_link_menu(true, false, Some("Xcode"), FileLinkAction::Panel);
        let titles: Vec<&str> = menu.iter().map(LinkMenuEntry::title).collect();
        assert_eq!(
            titles,
            [
                "Open in Panel",
                "Open in Xcode",
                finder_title(),
                "---",
                "Copy Path",
                "---",
                "Default"
            ]
        );
        let LinkMenuEntry::Defaults { choices } = menu.last().unwrap() else {
            panic!()
        };
        let named: Vec<(&str, bool)> = choices
            .iter()
            .map(|(t, _, _, on)| (t.as_str(), *on))
            .collect();
        // Default App, not this file's app: the choice is for every file link.
        assert_eq!(
            named,
            [
                ("Panel for Docs, Code and Pictures, App for the Rest", false),
                ("Open in Panel", true),
                ("Open in Default App", false),
                (finder_title(), false)
            ]
        );
        assert_eq!(
            file_link_menu(false, false, None, FileLinkAction::Automatic)
                .iter()
                .map(LinkMenuEntry::title)
                .collect::<Vec<_>>(),
            ["Couldn't Find This File"]
        );
        // With no app found for it.
        assert_eq!(
            file_link_menu(true, false, None, FileLinkAction::Automatic)[1].title(),
            "Open in Default App"
        );
    }

    #[test]
    fn a_remote_file_links_menu_only_offers_panel_and_copy_path() {
        let menu = file_link_menu(true, true, None, FileLinkAction::Automatic);
        let titles: Vec<&str> = menu.iter().map(LinkMenuEntry::title).collect();
        assert_eq!(titles, ["Open in Panel", "---", "Copy Path"]);
        assert_eq!(
            file_link_menu(false, true, None, FileLinkAction::Automatic)
                .iter()
                .map(LinkMenuEntry::title)
                .collect::<Vec<_>>(),
            ["Couldn't Find This File"]
        );
    }

    #[test]
    fn a_web_links_menu_has_one_item_a_profile_when_chrome_has_several_open() {
        assert_eq!(
            titles(web_link_menu(
                Some("Safari"),
                &ChromeOffer::Nothing,
                WebLinkAction::Browser
            )),
            [
                "Open in Safari",
                "Open in Panel",
                "---",
                "Copy Link",
                "---",
                "Default"
            ]
        );
        let profiles = vec![
            ChromeProfile {
                directory: "Default".into(),
                name: "Alex".into(),
                picture: None,
            },
            ChromeProfile {
                directory: "Profile 5".into(),
                name: "Work".into(),
                picture: None,
            },
        ];
        let menu = web_link_menu(
            Some("Google Chrome"),
            &ChromeOffer::Profiles(profiles),
            WebLinkAction::Panel,
        );
        assert_eq!(
            titles(menu.clone()),
            [
                "Open in Chrome: Alex",
                "Open in Chrome: Work",
                "Open in Panel",
                "---",
                "Copy Link",
                "---",
                "Default"
            ]
        );
        assert!(matches!(
            &menu[1],
            LinkMenuEntry::Item {
                choice: LinkChoice::OpenInProfile(1),
                ..
            }
        ));
        let LinkMenuEntry::Defaults { choices } = menu.last().unwrap() else {
            panic!()
        };
        assert_eq!(
            choices
                .iter()
                .map(|(t, _, _, on)| (t.as_str(), *on))
                .collect::<Vec<_>>(),
            [("Open in Google Chrome", false), ("Open in Panel", true)]
        );
        assert_eq!(
            web_link_menu(None, &ChromeOffer::Nothing, WebLinkAction::Browser)[0].title(),
            "Open in Browser"
        );
    }

    fn titles(menu: Vec<LinkMenuEntry>) -> Vec<String> {
        menu.iter().map(|e| e.title().to_owned()).collect()
    }

    fn tab(title: &str, active: bool, icon: Option<&str>) -> ChromeTab {
        ChromeTab {
            title: title.into(),
            active,
            icon: icon.map(str::to_owned),
        }
    }

    fn window(profile: &str, id: i64, tabs: Vec<ChromeTab>) -> ChromeWindow {
        ChromeWindow {
            profile_id: format!("id-{profile}"),
            profile: profile.into(),
            window_id: id,
            incognito: false,
            tabs,
        }
    }

    fn windows(list: Vec<ChromeWindow>) -> ChromeWindows {
        ChromeWindows {
            windows: list,
            icons: Default::default(),
        }
    }

    #[test]
    fn browserbears_list_of_chromes_windows_is_read_with_their_profiles_and_icons() {
        let png = [0x89, b'P', b'N', b'G'];
        let answer = serde_json::json!({
            "windows": [
                {"profile": {"id": "a1", "name": "Alex", "email": "alex@example.com"},
                 "windowId": 244022998, "focused": true, "incognito": false,
                 "tabs": [{"title": "Inbox", "url": "https://mail.example.com", "active": true, "icon": "https://mail.example.com"},
                          {"title": "New Tab", "url": "chrome://newtab/", "active": false, "icon": null}]},
                {"profile": {"id": "w2", "name": null, "email": "alex@work.dev"},
                 "windowId": 244023018, "incognito": true, "tabs": []},
                {"profile": {"id": "", "name": "Lost"}, "windowId": 3, "tabs": []},
                {"profile": {"id": "x"}, "tabs": []}
            ],
            "icons": {
                "https://mail.example.com": "data:image/png;base64,iVBORw==",
                "https://odd.example.com": "data:image/svg+xml;base64,PHN2Zz4=",
                "https://bad.example.com": "data:image/png;base64,!!"
            }
        });
        let read = chrome_windows(&answer).unwrap();
        assert_eq!(
            read.windows,
            [
                ChromeWindow {
                    profile_id: "a1".into(),
                    ..window(
                        "Alex",
                        244022998,
                        vec![
                            tab("Inbox", true, Some("https://mail.example.com")),
                            tab("New Tab", false, None)
                        ]
                    )
                },
                ChromeWindow {
                    profile_id: "w2".into(),
                    profile: "alex@work.dev".into(),
                    window_id: 244023018,
                    incognito: true,
                    tabs: vec![],
                },
            ],
            "a profile with no name goes by its email; one with no id or window is left out"
        );
        assert_eq!(read.windows[0].showing(), "Inbox");
        assert_eq!(read.windows[1].showing(), "Untitled window");
        assert_eq!(read.windows[1].label(), "alex@work.dev (Incognito)");
        assert_eq!(
            read.icons.keys().collect::<Vec<_>>(),
            ["https://mail.example.com"],
            "only PNGs that decode"
        );
        assert_eq!(read.icons["https://mail.example.com"], png);
        assert_eq!(
            chrome_windows(&serde_json::json!({})),
            None,
            "a BrowserBear without the command"
        );
    }

    #[test]
    fn more_than_one_chrome_window_makes_a_submenu_of_profiles_over_their_tabs() {
        let many: Vec<ChromeTab> = (0..13)
            .map(|i| tab(&format!("Tab {i}"), i == 12, Some("k")))
            .collect();
        let list = windows(vec![
            window("Alex", 1, vec![tab("PR #12 · alex/app", true, Some("gh"))]),
            window(
                "Work",
                2,
                vec![tab("Studio", true, Some("yt")), tab("Notion", false, None)],
            ),
            window("Alex", 3, many),
        ]);
        let offer = ChromeOffer::new(true, Some(list), Vec::new);
        let menu = web_link_menu(Some("Google Chrome"), &offer, WebLinkAction::Browser);
        assert_eq!(
            titles(menu.clone()),
            [
                "Open in Chrome",
                "Open in Panel",
                "---",
                "Copy Link",
                "---",
                "Default"
            ]
        );
        let LinkMenuEntry::Submenu { entries, .. } = &menu[0] else {
            panic!()
        };
        assert_eq!(
            titles(entries.clone()),
            ["Alex: PR #12 · alex/app", "Alex: Tab 12", "Work: Studio"],
            "a profile's windows together, the profiles by name"
        );
        let LinkMenuEntry::Window {
            profile,
            icons,
            more,
            choice,
            ..
        } = &entries[1]
        else {
            panic!()
        };
        assert_eq!(profile, "Alex");
        assert_eq!(icons.len(), WINDOW_ICONS);
        assert_eq!(*more, 3);
        assert_eq!(*choice, LinkChoice::OpenInWindow(2));
        let LinkMenuEntry::Window { icons, .. } = &entries[2] else {
            panic!()
        };
        assert_eq!(
            icons,
            &[(Some("yt".to_owned()), true), (None, false)],
            "the tab in front is marked; one with no icon keeps its place"
        );
    }

    #[test]
    fn chromes_windows_keep_their_order_whichever_was_used_last() {
        let personal = window("Michael", 7, vec![tab("GitHub", true, None)]);
        let older = window("michael (work)", 3, vec![tab("Studio", true, None)]);
        let newer = window("michael (work)", 9, vec![tab("Calendar", true, None)]);
        for used in [
            [&personal, &older, &newer],
            [&newer, &personal, &older],
            [&older, &newer, &personal],
        ] {
            let list = windows(used.map(Clone::clone).to_vec());
            let entries = chrome_window_entries(&list);
            assert_eq!(
                titles(entries.clone()),
                [
                    "Michael: GitHub",
                    "michael (work): Studio",
                    "michael (work): Calendar"
                ]
            );
            let picked = entries.iter().map(|e| match e {
                LinkMenuEntry::Window {
                    choice: LinkChoice::OpenInWindow(index),
                    ..
                } => list.windows[*index].window_id,
                _ => panic!(),
            });
            assert_eq!(
                picked.collect::<Vec<_>>(),
                [7, 3, 9],
                "each row still opens its own window"
            );
        }
    }

    #[test]
    fn one_chrome_window_keeps_the_plain_item_and_no_browserbear_falls_back_to_profiles() {
        let one = windows(vec![window("Alex", 1, vec![tab("PR", true, None)])]);
        let profiles = || {
            vec![
                ChromeProfile {
                    directory: "Default".into(),
                    name: "Alex".into(),
                    picture: None,
                },
                ChromeProfile {
                    directory: "Profile 5".into(),
                    name: "Work".into(),
                    picture: None,
                },
            ]
        };
        assert_eq!(
            ChromeOffer::new(true, Some(one.clone()), profiles),
            ChromeOffer::Nothing
        );
        assert_eq!(
            ChromeOffer::new(true, Some(ChromeWindows::default()), profiles),
            ChromeOffer::Nothing
        );
        assert_eq!(
            ChromeOffer::new(true, None, profiles),
            ChromeOffer::Profiles(profiles()),
            "BrowserBear couldn't be asked: the profiles Local State names"
        );
        assert_eq!(
            ChromeOffer::new(true, None, || profiles()[..1].to_vec()),
            ChromeOffer::Nothing
        );
        let mut two = one;
        two.windows.push(window("Work", 2, vec![]));
        assert_eq!(
            ChromeOffer::new(false, Some(two), profiles),
            ChromeOffer::Nothing,
            "not the browser in use"
        );
        assert_eq!(
            titles(web_link_menu(
                Some("Google Chrome"),
                &ChromeOffer::Nothing,
                WebLinkAction::Browser
            ))[0],
            "Open in Google Chrome"
        );
    }

    #[test]
    fn chromes_open_profiles_come_from_its_local_state_in_its_order() {
        let folder = Path::new("/Chrome");
        let state = r#"{"profile":{"last_active_profiles":["Profile 5","Default","Gone"],"info_cache":{
            "Default":{"name":"Alex","gaia_picture_file_name":"Google Profile Picture.png"},
            "Profile 5":{"name":"","gaia_picture_file_name":""},
            "Profile 9":{"name":"Closed"}}}}"#;
        let exists = |p: &Path| p == Path::new("/Chrome/Default/Google Profile Picture.png");
        let profiles = chrome_profiles(state, folder, &exists);
        assert_eq!(
            profiles.len(),
            2,
            "a profile Chrome no longer has is left out"
        );
        assert_eq!(
            (
                profiles[0].directory.as_str(),
                profiles[0].name.as_str(),
                profiles[0].picture.is_none()
            ),
            ("Profile 5", "Profile 5", true),
            "no name: its folder's"
        );
        assert_eq!(
            profiles[1].picture.as_deref(),
            Some(Path::new("/Chrome/Default/Google Profile Picture.png"))
        );
        assert_eq!(profiles[1].title(), "Open in Chrome: Alex");
        assert!(chrome_profiles("not json", folder, &exists).is_empty());
        assert!(chrome_profiles(r#"{"profile":{}}"#, folder, &exists).is_empty());
        // Offered only with more than one, and Chrome the browser in use.
        assert_eq!(offered_profiles(profiles.clone(), true).len(), 2);
        assert!(offered_profiles(profiles.clone(), false).is_empty());
        assert!(offered_profiles(profiles[..1].to_vec(), true).is_empty());
    }

    #[test]
    fn a_pages_card_is_titled_by_its_words_unless_theyre_its_address() {
        let card = page_peek(
            "https://github.com/alex-example/threadbear/pull/12",
            "the PR",
        );
        assert_eq!(
            (
                card.title.as_str(),
                card.detail.as_str(),
                card.footer.as_str()
            ),
            (
                "the PR",
                "github.com/alex-example/threadbear/pull/12",
                "Click to open"
            )
        );
        assert_eq!(
            page_peek("https://www.example.com/a", "example.com/a").title,
            "www.example.com"
        );
        assert_eq!(
            page_peek("https://example.com/a", "https://example.com/a").title,
            "example.com"
        );
        assert_eq!(page_peek("https://example.com/", "").detail, "example.com");
    }

    #[test]
    fn a_files_card_names_it_its_folder_and_whether_its_here() {
        let card = file_peek(
            "/Users/alex/dev/app/docs/plan.md",
            true,
            None,
            "/Users/alex",
        );
        assert_eq!(
            (
                card.title.as_str(),
                card.detail.as_str(),
                card.footer.as_str()
            ),
            ("plan.md", "~/dev/app/docs", "Click to open")
        );
        assert_eq!(
            file_peek("/tmp/a.png", false, None, "/Users/alex").footer,
            "Not found on this Mac"
        );
        assert_eq!(
            file_peek("/Users/alex/a.png", false, Some("mac-mini"), "/Users/alex").footer,
            "On mac-mini. Click to open."
        );
        assert_eq!(
            file_peek("/Users/alex/a.png", true, None, "/Users/alex").detail,
            "~"
        );
        assert_eq!(
            file_peek("/Users/alexa/a.png", true, None, "/Users/alex").detail,
            "/Users/alexa",
            "not home, just a name like it"
        );
        assert_eq!(file_peek("/a.png", true, None, "").detail, "/");
    }

    #[test]
    fn a_files_card_shows_a_picture_its_first_lines_or_its_symbol() {
        assert_eq!(peek_picture("/a/shot.png"), PeekPicture::Image);
        assert_eq!(peek_picture("/a/logo.svg"), PeekPicture::Image);
        assert_eq!(peek_picture("/a/plan.md"), PeekPicture::Lines);
        assert_eq!(peek_picture("/a/main.rs"), PeekPicture::Lines);
        assert_eq!(peek_picture("/a/page.html"), PeekPicture::Lines);
        assert_eq!(peek_picture("/a/report.pdf"), PeekPicture::Thumbnail);
        assert_eq!(peek_picture("/a/clip.MP4"), PeekPicture::Thumbnail);
        assert_eq!(peek_picture("/a/clip.mov"), PeekPicture::Thumbnail);
        assert_eq!(peek_picture("/a/project.tandem"), PeekPicture::Symbol);
        assert_eq!(
            first_lines(b"one\n\ttwo\nthree\nfour", 3, 80).unwrap(),
            ["one", "    two", "three"]
        );
        assert_eq!(
            first_lines("caf\u{e9}".as_bytes().split_last().unwrap().1, 2, 80).unwrap(),
            ["caf"],
            "a character cut off at the end"
        );
        assert_eq!(first_lines(b"0123456789", 1, 4).unwrap(), ["0123"]);
        assert!(first_lines(b"\x00\x01png", 3, 80).is_none());
    }

    #[test]
    fn hosts() {
        assert_eq!(
            host("https://user:pw@example.com:8080/a?b").as_deref(),
            Some("example.com")
        );
        assert_eq!(host("http://[::1]:3000/").as_deref(), Some("[::1]"));
        assert_eq!(host("mailto:a@b.c"), None);
    }

    /// The cases the phones and the website run too (shared/cases/thread-links.json).
    #[test]
    fn thread_links_match_the_shared_cases() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/thread-links.json"
        );
        let file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut ran = 0;
        for case in file["cases"].as_array().unwrap() {
            if case["differs"].get("desktop").is_some() {
                continue;
            }
            let name = case["name"].as_str().unwrap();
            let got = thread_link(case["input"].as_str().unwrap()).map(|t| match t {
                ThreadLink::Step(v) => ("step", v),
                ThreadLink::Thread(v) => ("thread", v),
                ThreadLink::Review(v) => ("review", v),
                ThreadLink::Button(v) => ("button", v),
            });
            let want = case["expect"].as_object().map(|e| {
                (
                    e["kind"].as_str().unwrap(),
                    e["value"].as_str().unwrap().to_owned(),
                )
            });
            assert_eq!(got, want, "{name}");
            ran += 1;
        }
        assert!(ran > 5);
    }
}
