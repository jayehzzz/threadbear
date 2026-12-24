// What a link in a reply does when it's clicked, ⌘-clicked (Control
// elsewhere), middle-clicked, right-clicked or pointed at (rich.cmdclick,
// rich.filerefs, rich.filemenu, rich.webmenu, rich.linkpeek): TextKit.swift's
// clicked(onLink:), fileLinkMenu and hoverPeek, LinkPeekCard, and AppModel's
// openTranscriptFileLink and openTranscriptWebLink. What a click does and what
// the menus say is threadbear_core::reply_links; which file a path names is
// file_refs. Everything opens through the open gate.
//
// Which link is under the pointer: gpui-kit's text view says which link was
// clicked and nothing else, so `link_at` asks it the same way. A mouse-up of a
// button nothing in the app acts on (the side "forward" button) goes to the
// window at the pointer, and the link handler (`linked_text` in rows.rs, and
// the gate's own text views) notes the link it lands on rather than following
// it (`noted_by_probe`). It's the kit's own hit test, so it's right however
// the words wrap. Only ever done between events, and never while the left
// button's down or something's being dragged (`watch`): a GPUI click fires on
// any button's release, so a probe then would click early or end the drag. A
// right-click's menu asks with the right button down, whose release nothing
// in a reply acts on.
use crate::a11y::A11yRole as _;
use crate::highlights::{PanePreview, Target};
use crate::open_gate::{self, Origin};
use crate::style::{self, size};
use crate::thread::ThreadPane;
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use threadbear_client::config::RunnerConfig;
use threadbear_core::file_refs::{self, FileLink};
use threadbear_core::highlights as hl;
use threadbear_core::open_policy::{self as policy, LinkKind};
use threadbear_core::reducer::{Row, RowContent};
use threadbear_core::reply_links::{
    self as rules, ChromeOffer, FileLinkAction, LinkChoice, LinkMenuEntry, PeekPicture,
    WebLinkAction,
};

/// How long the pointer has to stop before anything asks what's under it.
const REST: Duration = Duration::from_millis(60);
/// How long it rests on a link before its card shows: longer than a chip's,
/// as links are everywhere in replies and one shouldn't pop up under every
/// pass of the pointer while Mike reads (TextKit's hoverPeek).
const PEEK_AFTER: Duration = Duration::from_millis(500);
/// The button a probe "lets go of": the side forward button. The app goes
/// forward on its press, never its release (shell.rs).
pub(crate) const PROBE_BUTTON: MouseButton = MouseButton::Navigate(NavigationDirection::Forward);

// ---------------------------------------------------------------- what a click does, remembered

/// The Default choices, kept in the data folder as the Swift app keeps them
/// in UserDefaults (`transcriptFileLinkClick`, `webLinkClick`), under the
/// same names.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LinkPrefs {
    file_link_click: Option<String>,
    web_link_click: Option<String>,
    /// The PR tab's Merge, as its menu's Default set it (pr_view.rs).
    pr_merge_method: Option<String>,
    /// `prsInPane`: Settings > General > Panels' Open pull requests in the pane.
    /// None is on. Off, a PR link goes where any other web link goes.
    prs_in_pane: Option<bool>,
    /// Kinds of file Mike said always open in their app, from the open
    /// gate's question ("Always open .tandem in Tandem"). Read one by one,
    /// so an entry edited by hand into something else is dropped alone,
    /// not with every other choice here.
    #[serde(deserialize_with = "each_opener")]
    trusted_openers: Vec<threadbear_core::open_policy::TrustedOpener>,
}

fn each_opener<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Vec<threadbear_core::open_policy::TrustedOpener>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    let items = value.as_array().cloned().unwrap_or_default();
    Ok(items
        .into_iter()
        .filter_map(|v| serde_json::from_value(v).ok())
        .collect())
}

static PREFS: Mutex<Option<LinkPrefs>> = Mutex::new(None);

fn prefs_path() -> PathBuf {
    RunnerConfig::from_env().home.join("desktop-links.json")
}

fn with_prefs<R>(f: impl FnOnce(&mut LinkPrefs) -> R) -> R {
    let mut cached = PREFS.lock().unwrap_or_else(|e| e.into_inner());
    let prefs = cached.get_or_insert_with(|| {
        std::fs::read(prefs_path())
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default()
    });
    f(prefs)
}

fn save_prefs(update: impl FnOnce(&mut LinkPrefs)) {
    let data = with_prefs(|prefs| {
        update(prefs);
        serde_json::to_vec_pretty(prefs).ok()
    });
    // Best effort: it's a preference, not data. Written whole, and only
    // this user's, as everything in the data folder is.
    if let Some(data) = data {
        let _ = threadbear_core::private_file::write(&prefs_path(), &data);
    }
}

/// What a plain click on a file link does (Default in its menu).
pub(crate) fn file_click() -> FileLinkAction {
    with_prefs(|p| {
        p.file_link_click
            .as_deref()
            .and_then(FileLinkAction::from_key)
    })
    .unwrap_or_default()
}

/// What a plain click on a web link does, in a reply or Highlights' Links.
pub(crate) fn web_click() -> WebLinkAction {
    with_prefs(|p| {
        p.web_link_click
            .as_deref()
            .and_then(WebLinkAction::from_key)
    })
    .unwrap_or_default()
}

/// Whether a plain click on a PR link opens its panel beside the thread.
pub(crate) fn prs_in_pane() -> bool {
    with_prefs(|p| p.prs_in_pane).unwrap_or(true)
}

pub(crate) fn set_prs_in_pane(on: bool) {
    save_prefs(|p| p.prs_in_pane = Some(on));
}

pub(crate) fn set_file_click(action: FileLinkAction) {
    save_prefs(|p| p.file_link_click = Some(action.key().to_owned()));
}

pub(crate) fn set_web_click(action: WebLinkAction) {
    save_prefs(|p| p.web_link_click = Some(action.key().to_owned()));
}

/// The merge method Mike starred in a PR tab's Merge menu, if he has.
pub(crate) fn pr_merge_method() -> Option<threadbear_core::pull_requests::MergeMethod> {
    with_prefs(|p| {
        p.pr_merge_method
            .as_deref()
            .and_then(threadbear_core::pull_requests::MergeMethod::parse)
    })
}

/// The kinds of file that open in their app without asking (open_gate.rs).
pub(crate) fn trusted_openers() -> Vec<threadbear_core::open_policy::TrustedOpener> {
    with_prefs(|p| p.trusted_openers.clone())
}

/// Remembers that `kind` always opens in its app.
pub(crate) fn trust_opener(kind: threadbear_core::open_policy::TrustedOpener) {
    save_prefs(|p| {
        p.trusted_openers.retain(|k| !k.same(&kind));
        p.trusted_openers.push(kind);
    });
}

pub(crate) fn set_pr_merge_method(method: threadbear_core::pull_requests::MergeMethod) {
    save_prefs(|p| p.pr_merge_method = Some(method.id().to_owned()));
}

// ---------------------------------------------------------------- Chrome's windows and profiles

/// What a web link's menu offers for Chrome, when it's the default browser
/// and running: with more than one window open, each of them, named by
/// profile, as BrowserBear lists them when the menu opens (a few
/// milliseconds). Without BrowserBear, the profiles with a window that
/// Chrome's "Local State" names, where the system lets Threadbear read it
/// (macOS doesn't).
pub(crate) fn offered_chrome() -> ChromeOffer {
    // A spec's Chrome, taken as the browser in use and running so the menu
    // asks its stand-in BrowserBear (`BROWSERBEAR_HOME`) for the windows.
    #[cfg(feature = "automation")]
    let assumed = std::env::var_os("THREADBEAR_AUTOMATION").is_some()
        && std::env::var_os("THREADBEAR_TEST_CHROME_RUNNING").is_some();
    #[cfg(not(feature = "automation"))]
    let assumed = false;
    let chrome = assumed
        || open_gate::default_browser_app().is_some_and(|b| {
            b.bundle_id
                .as_deref()
                .is_some_and(|id| id.eq_ignore_ascii_case(rules::CHROME_BUNDLE_ID))
        }) && open_gate::is_running(rules::CHROME_BUNDLE_ID);
    if !chrome {
        return ChromeOffer::Nothing;
    }
    ChromeOffer::new(true, crate::agent_browser::chrome_windows(), || {
        let folder = rules::chrome_data_folder(&crate::files::home_dir());
        let state = std::fs::read_to_string(folder.join("Local State")).unwrap_or_default();
        rules::chrome_profiles(&state, &folder, &|p| p.exists())
    })
}

/// A Chrome window's row in "Open in Chrome ›": its profile's name over its
/// tabs' icons, the tab it's showing ringed (Mike's pick, 19 Dec), so two
/// windows of one profile can be told apart. A tab with no icon gets a
/// globe; past `WINDOW_ICONS`, a count.
pub(crate) fn chrome_window_row(
    title: &str,
    profile: &str,
    icons: &[(Option<String>, bool)],
    more: usize,
    pictures: &std::collections::BTreeMap<String, Vec<u8>>,
) -> PopupMenuItem {
    let icons: Vec<(Option<std::sync::Arc<Image>>, bool)> = icons
        .iter()
        .map(|(key, active)| {
            let picture = key.as_ref().and_then(|k| pictures.get(k)).map(|bytes| {
                std::sync::Arc::new(Image::from_bytes(ImageFormat::Png, bytes.clone()))
            });
            (picture, *active)
        })
        .collect();
    let title = SharedString::from(title.to_owned());
    let profile = SharedString::from(profile.to_owned());
    PopupMenuItem::element(move |_, cx| {
        let ring = cx.theme().primary;
        let muted = cx.theme().muted_foreground;
        let strip = h_flex()
            .gap(px(4.))
            .children(icons.iter().map(|(picture, active)| {
                let cell = div()
                    .size(px(18.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(4.))
                    .when(*active, |c| c.border_1().border_color(ring));
                match picture {
                    Some(picture) => cell.child(
                        img(crate::fit_picture::bytes_source(picture.clone())).size(px(14.)),
                    ),
                    None => cell.child(
                        crate::icons::symbol("globe")
                            .size(px(12.))
                            .text_color(muted),
                    ),
                }
            }));
        let strip = strip.when(more > 0, |s| {
            s.child(
                div()
                    .text_size(px(11.))
                    .text_color(muted)
                    .child(format!("+{more}")),
            )
        });
        v_flex()
            .id(ElementId::Name(title.clone()))
            .test_support()
            .a11y_role(Role::MenuItem)
            .aria_label(title.clone())
            .py(px(3.))
            .gap(px(4.))
            .child(profile.clone())
            .child(strip)
    })
    .icon(crate::icons::symbol("person.crop.circle"))
}

/// The default browser's name, for "Open in Google Chrome".
pub(crate) fn browser_name() -> Option<String> {
    open_gate::default_browser_app().map(|b| b.name)
}

// ---------------------------------------------------------------- the probe

thread_local! {
    /// Set while `link_at` is asking: the link the handler landed on.
    static PROBE: RefCell<Option<Option<String>>> = const { RefCell::new(None) };
    /// Whether the left button is down, as the window's last press, release
    /// or move said (`watch`). A probe then would be taken for its release:
    /// it would click what was pressed early, or end a selection being made.
    static LEFT_HELD: Cell<bool> = const { Cell::new(false) };
}

/// Keeps `LEFT_HELD` up to date from every press, release and move in the
/// window, wherever it is. In the thread pane once; it draws nothing and
/// takes no clicks. A right press needn't count: a right-click's menu asks
/// with it held (`link_menu`), and nothing in a reply acts on its release.
pub(crate) fn watch() -> impl IntoElement {
    canvas(
        |_, _, _| {},
        |_, _, window, _| {
            // Any press or release ends a file link's press (`LINK_PRESS`):
            // the next one is armed afresh by `link_pressed`, after this. A
            // ⌃-release of a left press comes as the right button's.
            window.on_mouse_event(|event: &MouseDownEvent, phase, _, _| {
                if phase.capture() {
                    LINK_PRESS.with(|p| p.borrow_mut().take());
                    if event.button == MouseButton::Left {
                        LEFT_HELD.with(|held| held.set(true));
                    }
                }
            });
            window.on_mouse_event(|event: &MouseUpEvent, phase, _, _| {
                if phase.capture() {
                    LINK_PRESS.with(|p| p.borrow_mut().take());
                    if event.button == MouseButton::Left {
                        LEFT_HELD.with(|held| held.set(false));
                    }
                }
            });
            // A release outside the window is still told by the next move.
            window.on_mouse_event(|event: &MouseMoveEvent, phase, window, cx| {
                if phase.capture() {
                    LEFT_HELD
                        .with(|held| held.set(event.pressed_button == Some(MouseButton::Left)));
                } else {
                    drag_moved(event, window, cx);
                }
            });
        },
    )
    .absolute()
    .inset_0()
}

/// Whether the left button is down in the window (`LEFT_HELD`): an update's
/// restart waits for the release (app_update.rs), and a draft box's words
/// step aside for a selection being made from outside them (draft_boxes.rs).
pub(crate) fn left_held() -> bool {
    LEFT_HELD.with(Cell::get)
}

/// Called first by every link handler: during a probe it notes the link and
/// says so, and the handler does nothing else.
pub(crate) fn noted_by_probe(url: &str) -> bool {
    PROBE.with(|probe| match probe.borrow_mut().as_mut() {
        Some(found) => {
            *found = Some(url.to_owned());
            true
        }
        None => false,
    })
}

/// The link the pointer at `position` is on, as the kit's text view hit-tests
/// it. Only between events: the window's listeners are its own while one is
/// being handled. `position` is where the pointer is, as GPUI moves its idea
/// of the pointer to the event's. Nothing while the left button is down or
/// something's being dragged: GPUI would take the probe's release for theirs
/// (it ends a drag on any release).
pub(crate) fn link_at(
    position: Point<Pixels>,
    window: &mut Window,
    cx: &mut App,
) -> Option<String> {
    if PROBE.with(|p| p.borrow().is_some()) || LEFT_HELD.with(Cell::get) || cx.has_active_drag() {
        return None;
    }
    PROBE.with(|p| *p.borrow_mut() = Some(None));
    let event = MouseUpEvent {
        button: PROBE_BUTTON,
        position,
        modifiers: window.modifiers(),
        click_count: 1,
    };
    window.dispatch_event(event.to_platform_input(), cx);
    let found = PROBE.with(|p| p.borrow_mut().take().flatten());
    remember_probe(position, found.clone());
    found
}

/// Whether a click on a link is one that follows it: the left button, or the
/// middle one as a browser has it. A right click is the link's menu.
pub(crate) fn follows(event: &ClickEvent) -> bool {
    match event {
        ClickEvent::Mouse(click) => {
            matches!(click.up.button, MouseButton::Left | MouseButton::Middle)
        }
        _ => true,
    }
}

// ---------------------------------------------------------------- what a link names

/// Where a link in a reply goes, once it's been read.
#[derive(Clone, Debug, PartialEq)]
enum LinkTarget {
    Web(String),
    /// A file, if it could be found: a link to one, or a path in inline code.
    File(Option<FileLink>),
}

impl ThreadPane {
    /// What `url` names, for a click, a menu or a card. `work:`, `thread:`
    /// and Threadbear's other links name neither.
    fn link_target(&self, url: &str) -> Option<LinkTarget> {
        let scheme = url
            .split_once(':')
            .map(|(s, _)| s.to_ascii_lowercase())
            .filter(|s| {
                !s.is_empty()
                    && s.chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
            });
        match scheme.as_deref() {
            Some("tbpath") => {
                let rest = &url["tbpath:".len()..];
                let text =
                    crate::rows::markdown::percent_decode(rest.strip_prefix("?p=").unwrap_or(rest));
                Some(LinkTarget::File(self.find_file(&text)))
            }
            Some("work" | "thread" | "review" | "tbchip" | "button") => None,
            // `Foo.swift:12` reads as a scheme, but it's a file and a line.
            Some(s) if s.contains('.') && file_refs::strip_line(url) != url => {
                Some(LinkTarget::File(self.find_file(url)))
            }
            _ => match policy::link_kind(url) {
                LinkKind::Web(web) => Some(LinkTarget::Web(web)),
                // A link with no scheme is looked for from the thread's folder
                // like a path in inline code; a `file:` URL is the file.
                LinkKind::File(path)
                    if path.starts_with('/')
                        || threadbear_core::reducer::text::is_windows_path(&path) =>
                {
                    Some(LinkTarget::File(Some(self.whole_path_link(path))))
                }
                LinkKind::File(path) => Some(LinkTarget::File(self.find_file(&path))),
                _ => None,
            },
        }
    }

    /// A link's whole path, and the lines after it (`/w/a.ts:12-18`), unless
    /// a file here has that very name.
    fn whole_path_link(&self, path: String) -> FileLink {
        let lines = file_refs::line_range(&path).filter(|_| {
            self.summary.is_remote() || policy::local_metadata(Path::new(&path)).is_err()
        });
        let path = if lines.is_some() {
            file_refs::strip_line(&path).to_owned()
        } else {
            path
        };
        FileLink {
            path,
            query: None,
            fragment: None,
            lines,
        }
    }

    /// The file a path in a reply names: from the thread's folder and what
    /// its tools touched (`transcriptLinkFile`). Another Mac's paths are
    /// that Mac's, so nothing is looked for here: the path as written or
    /// from the thread's folder there, and its runner says whether it's
    /// there when it's read.
    fn find_file(&self, text: &str) -> Option<FileLink> {
        let local_home = threadbear_core::reducer::text::home_directory();
        let cwd = self.summary.cwd.clone();
        let root = (!cwd.is_empty()).then_some(cwd.as_str());
        if self.summary.is_remote() {
            let home = file_refs::remote_home(&cwd, &local_home);
            let known = file_refs::tool_paths(self.feed.model().items(), &home);
            return file_refs::file_link(
                text,
                root,
                &known,
                &home,
                &|p| p.starts_with('/'),
                &|_, _| None,
            );
        }
        let known = file_refs::tool_paths(self.feed.model().items(), &local_home);
        file_refs::file_link(
            text,
            root,
            &known,
            &local_home,
            &|p| policy::local_metadata(Path::new(p)).is_ok(),
            &file_refs::search,
        )
    }

    /// Whether the pane beside the transcript is this thread's: it is for
    /// the selected thread, but a sub-agent's transcript or a thread in a
    /// panel of its own has none showing.
    fn owns_pane(&self, cx: &App) -> bool {
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return false;
        };
        let app = app.read(cx);
        self.subagent_id.is_none()
            && app.selected.as_deref() == Some(self.summary.id.as_str())
            && (app.projects.open.is_none()
                || app.pane_thread().is_some_and(|t| t.id == self.summary.id))
    }

    // ---------------------------------------------------------------- clicks

    /// A link in a reply clicked: `command` is ⌘ held (Control elsewhere).
    /// `work:`, `thread:` and `review:` links go somewhere in Threadbear;
    /// a file opens where Default says (⌘: its app); a web page in the
    /// browser or the pane; anything else through the open gate, which asks
    /// before another app starts.
    pub(crate) fn follow_link(
        &mut self,
        url: &str,
        row_id: &str,
        command: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // A button: link is its pill's to press, so it goes on as any other.
        match rules::thread_link(url) {
            Some(rules::ThreadLink::Step(words)) => {
                return self.open_work_link(&words, row_id, window, cx)
            }
            Some(rules::ThreadLink::Thread(id)) => return self.open_thread_link(&id, window, cx),
            Some(rules::ThreadLink::Review(id)) => return self.open_review_link(&id, window, cx),
            Some(rules::ThreadLink::Button(_)) | None => {}
        }
        match self.link_target(url) {
            Some(LinkTarget::File(Some(file))) => self.open_file_link(file, None, command, cx),
            Some(LinkTarget::File(None)) => {
                let name =
                    hl::last_component(&file_refs::strip_line(url).replace("tbpath:?p=", ""))
                        .to_owned();
                self.show_error(
                    format!(
                        "Couldn't find {}.",
                        crate::rows::markdown::percent_decode(&name)
                    ),
                    cx,
                );
            }
            // A PR opens as a panel beside the thread (unless turned off in
            // Settings); ⌘-click still takes it to the browser.
            Some(LinkTarget::Web(web))
                if !command
                    && prs_in_pane()
                    && crate::pr_view::pr_url(&web).is_some()
                    && self.owns_pane(cx) =>
            {
                self.open_pr_link(&web, cx)
            }
            // A page on the site of one of the thread's web panels (a
            // Storybook story) opens in that panel; ⌘-click still takes it
            // to the browser.
            Some(LinkTarget::Web(web))
                if !command && self.owns_pane(cx) && self.open_in_its_panel(&web, cx) => {}
            Some(LinkTarget::Web(web)) => {
                self.open_web_link(&web, WebLinkAction::for_click(command, web_click()), cx)
            }
            None => open_gate::open_link(url, self.origin(), &self.summary.cwd, cx),
        }
    }

    /// A file opened as `action` says, or as a click does (`None`): ⌘ means
    /// its app, a project file goes to its app, else what Default says.
    fn open_file_link(
        &mut self,
        file: FileLink,
        action: Option<FileLinkAction>,
        command: bool,
        cx: &mut Context<Self>,
    ) {
        let path = file.path.clone();
        let remote = self.summary.is_remote();
        let clicked = action.is_none();
        let action = action.unwrap_or_else(|| {
            FileLinkAction::for_click(command, remote, opens_in_its_app(&path), file_click())
        });
        // Another Mac's file isn't on this one: it's read into the pane
        // through its runner, whichever way it's opened, and isn't revealed.
        if remote {
            if action == FileLinkAction::Finder {
                open_gate::reveal(&path, Origin::OtherMac, cx);
            } else {
                self.preview_in_pane(&path, file.lines, cx);
            }
            return;
        }
        let meta = match policy::local_metadata(Path::new(&path)) {
            Ok(meta) => meta,
            Err(error) => {
                self.show_error(format!("Couldn't open that file: {error}"), cx);
                return;
            }
        };
        let mut action = action.resolved(&path, meta.is_dir());
        // A plain click on a kind the pane can't draw yet (a PDF, a film)
        // goes to its app, rather than to a note saying it opens there.
        if clicked
            && action == FileLinkAction::Panel
            && !pane_draws(&path)
            && file_click() == FileLinkAction::Automatic
        {
            action = FileLinkAction::App;
        }
        match action {
            FileLinkAction::Panel if self.owns_pane(cx) => {
                self.preview_in_pane(&path, file.lines, cx)
            }
            FileLinkAction::Finder => open_gate::reveal(&path, Origin::ThisMac, cx),
            // The pane belongs to the selected thread: a sub-agent's or a
            // project page's link goes to its app.
            _ => open_gate::open_link_file(&path, Origin::ThisMac, cx),
        }
    }

    /// A PR's panel beside this thread (tabbed with Highlights if open, else
    /// down the right).
    fn open_pr_link(&mut self, url: &str, cx: &mut Context<Self>) {
        let cwd = Some(self.summary.cwd.clone());
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return;
        };
        app.update(cx, |app, cx| app.open_pr_panel(url, cwd, cx));
    }

    /// `url` in the thread's web panel on its site, shown in the pane, if
    /// it has one: false if not.
    fn open_in_its_panel(&mut self, url: &str, cx: &mut Context<Self>) -> bool {
        let Some(panel) = crate::web_panels::panel_for_link(&self.summary, url).map(|p| p.id)
        else {
            return false;
        };
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return false;
        };
        let thread = self.summary.clone();
        crate::web_panels::visit(&thread, &panel, url, cx);
        let side = app.read(cx).side.clone();
        side.update(cx, |side, cx| side.choose_section(&thread.id, &panel, cx));
        show_pane(&app, &panel, cx);
        true
    }

    /// A web page where `action` says: the browser, or the pane (only the
    /// selected thread's has one; elsewhere the browser). A PR in the pane
    /// is its own tab, not GitHub's page, and a page on a web panel's site
    /// opens in that panel.
    fn open_web_link(&mut self, url: &str, action: WebLinkAction, cx: &mut Context<Self>) {
        if action == WebLinkAction::Panel && self.owns_pane(cx) {
            if crate::pr_view::pr_url(url).is_some() {
                return self.open_pr_link(url, cx);
            }
            if self.open_in_its_panel(url, cx) {
                return;
            }
            let thread = self.summary.clone();
            if let Some(app) = self.composer.read(cx).app.upgrade() {
                let side = app.read(cx).side.clone();
                let section = side.update(cx, |side, cx| {
                    let section = side.section_for(&thread);
                    side.show_preview(
                        PanePreview::new(
                            Target::Page(url.to_owned()),
                            hl::text::address(url),
                            section.clone(),
                        ),
                        &thread.id,
                        cx,
                    );
                    section
                });
                show_pane(&app, &section, cx);
            }
            return;
        }
        open_gate::open_link(url, self.origin(), &self.summary.cwd, cx);
    }

    /// A file or folder in a normal panel beside the transcript, with the
    /// `lines` a link named (`a.ts:12-18`) tinted and scrolled to.
    fn preview_in_pane(
        &mut self,
        path: &str,
        lines: Option<(usize, usize)>,
        cx: &mut Context<Self>,
    ) {
        let thread = self.summary.clone();
        let Some(app) = self.composer.read(cx).app.upgrade() else {
            return;
        };
        app.update(cx, |app, cx| {
            app.open_preview_panel(path, None, lines, false, None, &thread, cx)
        });
    }
}

fn show_pane(app: &Entity<crate::app::Threadbear>, section: &str, cx: &mut App) {
    let section = section.to_owned();
    app.update(cx, |t, cx| {
        if !t.dock.read(cx).is_showing(&section) {
            t.show_pane(&section, cx);
        }
    });
}

/// A project file with an app here to open it: a `.tandem` goes to Tandem
/// whatever Default says. The file itself counts, not the name a symlink
/// gives it (`FileLinkAction.opensInItsApp`); the gate looks again before
/// anything opens. An app opens as itself whatever Default says too: with
/// Default on Panel, an ask's "Open Bearmail" browsed the bundle (7 Dec
/// 2026).
fn opens_in_its_app(path: &str) -> bool {
    if rules::is_app_bundle(path) {
        return true;
    }
    if !hl::is_app_project(path) {
        return false;
    }
    let Ok(real) = threadbear_core::open_policy::real_path(Path::new(path)) else {
        return false;
    };
    let real = real.to_string_lossy().into_owned();
    hl::is_app_project(&real) && open_gate::opening_app(&real).is_some()
}

/// Whether the pane draws the file itself: text, code, Markdown, pages and
/// pictures. On macOS the picture viewer also hosts native PDF and video
/// previews (`file.quicklook`, `file.video`); elsewhere they open in their app.
fn pane_draws(path: &str) -> bool {
    match hl::viewer_for_path(path) {
        hl::Viewer::Text | hl::Viewer::Web => true,
        hl::Viewer::Picture => {
            hl::looks_like_picture(path) || path.to_lowercase().ends_with(".svg")
        }
    }
}

// ---------------------------------------------------------------- the link's menu

/// A reply's text with what its links do on a right-click and under the
/// pointer: the link's own menu in place of the row's when the press is on
/// a link, and the link's card after the pointer rests on it.
/// `thread` is the pane's thread, handed in as the pane is drawing and can't
/// be read through its handle meanwhile.
pub(crate) fn link_aware(
    text: impl IntoElement,
    ix: usize,
    row: &Row,
    thread: &str,
    cx: &mut Context<ThreadPane>,
) -> AnyElement {
    let weak = cx.weak_entity();
    let thread = thread.to_owned();
    let row_id = row.id.clone();
    let (moved_pane, moved_thread, moved_row) = (weak.clone(), thread.clone(), row_id.clone());
    let (left_thread, left_row) = (thread, row_id);
    let pressed_pane = weak.clone();
    let menu_row = row.clone();
    div()
        .id(("reply-links", ix))
        .w_full()
        .on_mouse_move(move |event: &MouseMoveEvent, window, cx| {
            pointer_moved(&moved_pane, &moved_thread, &moved_row, event, window, cx)
        })
        .on_hover(move |hovered: &bool, _, cx| {
            if !*hovered {
                pointer_left(&left_thread, &left_row, cx);
            }
        })
        .on_scroll(|_, _, cx| hide_peek(cx))
        // A press is the start of a click, a selection or a drag, never a rest.
        .on_mouse_down(MouseButton::Left, move |event: &MouseDownEvent, _, cx| {
            hide_peek(cx);
            link_pressed(&pressed_pane, event, cx);
        })
        .context_menu(move |menu, window, cx| link_menu(menu, &weak, &menu_row, window, cx))
        .child(text)
        .into_any_element()
}

// ---------------------------------------------------------------- dragging a link out

/// A left press on a file link in a reply, which becomes a drag of the file
/// once the pointer moves `DRAG_AFTER` (TextKit's mouseDown and
/// `FileDrag.isDrag`): onto the Finder, X's upload box, the message box.
/// Let go first and it's the link's click, as before. Mike dragged clips out
/// of replies in the Swift app and found the GPUI one selecting the words
/// instead (16 Nov).
struct LinkPress {
    what: Pressed,
    at: Point<Pixels>,
}

/// What a pressed link drags.
enum Pressed {
    /// The file it names, found and noted as it was pressed.
    File(crate::file_drag::DraggedFile),
    /// Another thread, or a PR, which the message box takes as its chip as
    /// it takes one from the sidebar or a pill (Mike, 22 Dec 2026).
    Thread(crate::composer_inline::DraggedThread),
    Pr(crate::pr_pills::PrPill),
}

thread_local! {
    static LINK_PRESS: RefCell<Option<LinkPress>> = const { RefCell::new(None) };
}

/// About what the Finder waits for, as the Swift drag did.
const DRAG_AFTER: f64 = 4.;

/// A press in a reply: on a link to a file that's on this Mac, in this
/// Mac's thread, it's kept for a drag and the words aren't selected from it,
/// as in the Swift app (TextKit's `peek(at:)` finds the file on the press
/// too). The text view says which link it went down on
/// (`take_pressed_link`). A link to a thread the app has, or to a PR, is
/// kept the same way, whichever Mac's thread it's in. A web page's link, one
/// to a file that isn't there, or a file's in another Mac's thread selects
/// as ever.
fn link_pressed(pane: &WeakEntity<ThreadPane>, event: &MouseDownEvent, cx: &mut App) {
    let Some(url) = gpui_kit::base::GlobalState::take_pressed_link(cx) else {
        return;
    };
    let Some(pane) = pane.upgrade() else { return };
    if event.click_count != 1 || event.modifiers.modified() {
        return;
    }
    let Some(what) = pane.read(cx).pressed_link(&url, cx) else {
        return;
    };
    gpui_kit::base::GlobalState::suppress_text_selection(cx);
    LINK_PRESS.with(|p| {
        *p.borrow_mut() = Some(LinkPress {
            what,
            at: event.position,
        })
    });
}

impl ThreadPane {
    /// What a press on the link `url` would drag, if anything.
    fn pressed_link(&self, url: &str, cx: &App) -> Option<Pressed> {
        if let Some(rules::ThreadLink::Thread(id)) = rules::thread_link(url) {
            let app = self.app.upgrade()?;
            let app = app.read(cx);
            // The whole id, as an agent often links a thread by its start.
            let id = threadbear_core::link_marks::resolve_in(&id, app.threads.keys())?;
            return Some(Pressed::Thread(app.dragged_thread(&id)));
        }
        if let Some(pill) = crate::pr_pills::PrPill::link(url, cx) {
            return Some(Pressed::Pr(pill));
        }
        // Another Mac's paths are that Mac's: never a file here to hand out
        // (file_drag.rs).
        if self.summary.is_remote() {
            return None;
        }
        let Some(LinkTarget::File(Some(file))) = self.link_target(url) else {
            return None;
        };
        policy::local_metadata(Path::new(&file.path)).ok()?;
        let file = crate::file_drag::grab(PathBuf::from(file.path));
        Some(Pressed::File(file))
    }
}

/// The pointer moving with a link pressed, anywhere in the window (`watch`):
/// far enough, and its file, thread or PR goes with it. A file gone or swapped since
/// the press, the drag hands nothing on (`DraggedFile::still_grabbed`; Codex's
/// review, 16 Nov).
fn drag_moved(event: &MouseMoveEvent, window: &mut Window, cx: &mut App) {
    let press = LINK_PRESS.with(|p| {
        let mut p = p.borrow_mut();
        if event.pressed_button != Some(MouseButton::Left) {
            p.take();
        }
        let far = p
            .as_ref()
            .is_some_and(|press| (event.position - press.at).magnitude() >= DRAG_AFTER);
        if far {
            p.take()
        } else {
            None
        }
    });
    match press.map(|p| p.what) {
        Some(Pressed::File(file)) => crate::file_drag::start(file, window, cx),
        Some(Pressed::Thread(thread)) => start_chip(thread, window, cx),
        Some(Pressed::Pr(pr)) => start_chip(pr, window, cx),
        None => {}
    }
}

/// Starts dragging a chip, drawn as itself with the pointer a little way in
/// from its left end.
fn start_chip<T: Render + Clone>(chip: T, window: &mut Window, cx: &mut App) {
    let view = cx.new(|_| chip.clone());
    let drag = AnyDrag {
        view: view.into(),
        value: std::sync::Arc::new(chip),
        cursor_offset: point(px(14.), px(10.)),
        cursor_style: None,
        external_payload_source: None,
    };
    cx.start_drag(drag, window);
}

/// The menu for a right-click on a reply: the link's, if the press is on a
/// file or a web link (`fileLinkMenu(at:)`), else the row's own.
fn link_menu(
    menu: PopupMenu,
    pane: &WeakEntity<ThreadPane>,
    row: &Row,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    hide_peek(cx);
    let at = window.mouse_position();
    let url = recent_probe(at).unwrap_or_else(|| link_at(at, window, cx));
    let Some(entity) = pane.upgrade() else {
        return menu;
    };
    let target = url.as_deref().and_then(|u| entity.read(cx).link_target(u));
    match target {
        None => {
            let open = entity.read(cx).row_open(row);
            ThreadPane::row_context_menu(row.clone(), menu, pane.clone(), open, window, cx)
        }
        Some(LinkTarget::Web(url)) => {
            let chrome = offered_chrome();
            let entries = rules::web_link_menu(browser_name().as_deref(), &chrome, web_click());
            fill_menu(
                menu,
                &entries,
                &MenuTarget {
                    pane: pane.clone(),
                    link: LinkTarget::Web(url),
                    chrome,
                },
                window,
                cx,
            )
        }
        Some(LinkTarget::File(file)) => {
            let remote = entity.read(cx).summary.is_remote();
            let app = file
                .as_ref()
                .filter(|_| !remote)
                .and_then(|f| open_gate::opening_app(&f.path))
                .map(|a| a.name);
            let entries =
                rules::file_link_menu(file.is_some(), remote, app.as_deref(), file_click());
            fill_menu(
                menu,
                &entries,
                &MenuTarget {
                    pane: pane.clone(),
                    link: LinkTarget::File(file),
                    chrome: ChromeOffer::Nothing,
                },
                window,
                cx,
            )
        }
    }
}

/// What a link menu's choices act on.
#[derive(Clone)]
struct MenuTarget {
    pane: WeakEntity<ThreadPane>,
    link: LinkTarget,
    chrome: ChromeOffer,
}

fn fill_menu(
    mut menu: PopupMenu,
    entries: &[LinkMenuEntry],
    target: &MenuTarget,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    for entry in entries {
        match entry {
            LinkMenuEntry::Separator => menu = menu.separator(),
            LinkMenuEntry::Note { title, symbol } => {
                menu = menu.item(
                    PopupMenuItem::new(title.clone())
                        .icon(crate::icons::symbol(symbol))
                        .disabled(true),
                )
            }
            LinkMenuEntry::Item {
                title,
                symbol,
                choice,
            } => {
                let (target, choice) = (target.clone(), choice.clone());
                menu = menu.item(
                    PopupMenuItem::new(title.clone())
                        .icon(crate::icons::symbol(symbol))
                        .on_click(move |_, _, cx| choose(&target, &choice, cx)),
                );
            }
            LinkMenuEntry::Window {
                title,
                profile,
                icons,
                more,
                choice,
            } => {
                let pictures = match &target.chrome {
                    ChromeOffer::Windows(windows) => windows.icons.clone(),
                    _ => Default::default(),
                };
                let (target, choice) = (target.clone(), choice.clone());
                menu = menu.item(
                    chrome_window_row(title, profile, icons, *more, &pictures)
                        .on_click(move |_, _, cx| choose(&target, &choice, cx)),
                );
            }
            LinkMenuEntry::Submenu {
                title,
                symbol,
                entries,
            } => {
                let (entries, target) = (entries.clone(), target.clone());
                menu = menu.submenu_with_icon(
                    Some(crate::icons::symbol(symbol)),
                    title.clone(),
                    window,
                    cx,
                    move |sub, window, cx| fill_menu(sub, &entries, &target, window, cx),
                );
            }
            LinkMenuEntry::Defaults { choices } => {
                let (choices, target) = (choices.clone(), target.clone());
                menu = menu.submenu_with_icon(
                    Some(crate::icons::symbol(rules::DEFAULT_SYMBOL)),
                    rules::DEFAULT_TITLE,
                    window,
                    cx,
                    move |mut sub, _, _| {
                        for (title, symbol, choice, on) in &choices {
                            let (target, choice) = (target.clone(), choice.clone());
                            sub = sub.item(
                                PopupMenuItem::new(title.clone())
                                    .icon(crate::icons::symbol(symbol))
                                    .checked(*on)
                                    .on_click(move |_, _, cx| choose(&target, &choice, cx)),
                            );
                        }
                        sub
                    },
                );
            }
        }
    }
    menu
}

/// A link menu's choice made.
fn choose(target: &MenuTarget, choice: &LinkChoice, cx: &mut App) {
    match (choice, &target.link) {
        (LinkChoice::SetFileClick(action), _) => set_file_click(*action),
        (LinkChoice::SetWebClick(action), _) => set_web_click(*action),
        (LinkChoice::CopyPath, LinkTarget::File(Some(file))) => {
            cx.write_to_clipboard(ClipboardItem::new_string(file.path.clone()))
        }
        (LinkChoice::CopyLink, LinkTarget::Web(url)) => {
            cx.write_to_clipboard(ClipboardItem::new_string(url.clone()))
        }
        (LinkChoice::OpenInProfile(index), LinkTarget::Web(url)) => {
            if let ChromeOffer::Profiles(profiles) = &target.chrome {
                if let Some(profile) = profiles.get(*index) {
                    open_gate::open_in_chrome_profile(url, &profile.directory, cx);
                }
            }
        }
        (LinkChoice::OpenInWindow(index), LinkTarget::Web(url)) => {
            if let ChromeOffer::Windows(windows) = &target.chrome {
                if let Some(w) = windows.windows.get(*index) {
                    open_gate::open_in_chrome_window(url, &w.profile_id, w.window_id, cx);
                }
            }
        }
        (LinkChoice::OpenWeb(action), LinkTarget::Web(url)) => {
            let (url, action) = (url.clone(), *action);
            let _ = target
                .pane
                .update(cx, |pane, cx| pane.open_web_link(&url, action, cx));
        }
        (LinkChoice::OpenFile(action), LinkTarget::File(Some(file))) => {
            let (file, action) = (file.clone(), *action);
            let _ = target.pane.update(cx, |pane, cx| {
                pane.open_file_link(file, Some(action), false, cx)
            });
        }
        _ => {}
    }
}

// ---------------------------------------------------------------- the hover card

/// The link the pointer is resting on, and its card once it's due.
struct Peek {
    /// Bumped by every move, so only the last rest asks.
    serial: u64,
    /// The reply the pointer's in (its thread and row), from its moves until
    /// it leaves: a rest that comes due once it's gone has nothing to ask.
    inside: Option<(String, String)>,
    hovered: Option<Hovered>,
    /// The last probe: where, what it found, and when, so a right-click
    /// where the pointer has rested needn't ask again.
    last: Option<(Point<Pixels>, Option<String>, Instant)>,
}

#[derive(Clone)]
struct Hovered {
    pane: WeakEntity<ThreadPane>,
    thread: String,
    row: String,
    url: String,
    /// Where it is on the line the pointer came to rest on.
    spot: Spot,
    card: Option<Card>,
}

/// Where a link sits on the line the pointer rests on: its left edge there,
/// kept so a card from it stays in the window, and the line's top and
/// bottom. Its card goes under that line, lined up with the link, or over
/// it when there's no room below, as ChipCardWindow places it.
#[derive(Clone, Copy, Debug)]
struct Spot {
    left: Pixels,
    top: Pixels,
    bottom: Pixels,
}

/// Where the link to `url` that the point `at` is on sits (`Spot`), found by
/// asking up, down and along its line, as the kit says where a link is only
/// by whether a point is on it. About twenty asks, once per card. The last
/// is where the pointer is, as each moves GPUI's idea of the pointer there.
fn link_spot(at: Point<Pixels>, url: &str, window: &mut Window, cx: &mut App) -> Spot {
    let line = gpui_kit::px(style::zoomed(size::BODY_LINE));
    let top = last_on(url, at, point(at.x, at.y - line), window, cx).y;
    let bottom = last_on(url, at, point(at.x, at.y + line), window, cx).y;
    let reach = gpui_kit::px(style::zoomed(480.));
    let left = last_on(
        url,
        at,
        point((at.x - reach).max(Pixels::ZERO), at.y),
        window,
        cx,
    )
    .x;
    link_at(at, window, cx);
    // In the window, as the card's 300 wide (4 from the screen's edges on the Mac).
    let margin = gpui_kit::px(style::zoomed(4.));
    let furthest = window.viewport_size().width - gpui_kit::px(style::zoomed(300.)) - margin;
    Spot {
        left: left.min(furthest).max(margin),
        top,
        bottom,
    }
}

/// The last point from `from`, which is on the link, towards `to` that's
/// still on it: a link is one run on its line, so halving the gap finds
/// its edge to a pixel.
fn last_on(
    url: &str,
    from: Point<Pixels>,
    to: Point<Pixels>,
    window: &mut Window,
    cx: &mut App,
) -> Point<Pixels> {
    let on = |p: Point<Pixels>, window: &mut Window, cx: &mut App| {
        link_at(p, window, cx).as_deref() == Some(url)
    };
    if on(to, window, cx) {
        return to;
    }
    let (mut inside, mut outside) = (from, to);
    while (outside - inside).magnitude() > 1. {
        let middle = point((inside.x + outside.x) / 2., (inside.y + outside.y) / 2.);
        if on(middle, window, cx) {
            inside = middle;
        } else {
            outside = middle;
        }
    }
    inside
}

thread_local! {
    static PEEK: RefCell<Peek> = const { RefCell::new(Peek { serial: 0, inside: None, hovered: None, last: None }) };
}

fn remember_probe(at: Point<Pixels>, found: Option<String>) {
    PEEK.with(|p| p.borrow_mut().last = Some((at, found, Instant::now())));
}

/// What the last probe found here, if it was here and just now.
fn recent_probe(at: Point<Pixels>) -> Option<Option<String>> {
    PEEK.with(|p| {
        let p = p.borrow();
        let (where_, found, when) = p.last.as_ref()?;
        ((*where_ - at).magnitude() < 0.5 && when.elapsed() < Duration::from_secs(5))
            .then(|| found.clone())
    })
}

fn pointer_moved(
    pane: &WeakEntity<ThreadPane>,
    thread: &str,
    row: &str,
    event: &MouseMoveEvent,
    window: &mut Window,
    cx: &mut App,
) {
    let serial = PEEK.with(|p| {
        let mut p = p.borrow_mut();
        p.serial += 1;
        p.inside = Some((thread.to_owned(), row.to_owned()));
        p.serial
    });
    if event.pressed_button.is_some() {
        hide_peek(cx);
        return;
    }
    let (pane, thread, row) = (pane.clone(), thread.to_owned(), row.to_owned());
    window
        .spawn(cx, async move |cx| {
            cx.background_executor().timer(REST).await;
            let _ = cx.update(|window, cx| rested(serial, &pane, &thread, &row, window, cx));
        })
        .detach();
}

/// The pointer has stopped: which link it's on, and the card's timer if
/// it's a new one.
fn rested(
    serial: u64,
    pane: &WeakEntity<ThreadPane>,
    thread: &str,
    row: &str,
    window: &mut Window,
    cx: &mut App,
) {
    let due = PEEK.with(|p| {
        let p = p.borrow();
        p.serial == serial
            && p.inside
                .as_ref()
                .is_some_and(|(t, r)| t == thread && r == row)
    });
    if !due {
        return;
    }
    let at = window.mouse_position();
    let Some(url) = link_at(at, window, cx).filter(|u| has_card(u)) else {
        return hide_peek(cx);
    };
    // Still on the same link: its timer or its card stands. Which file a
    // path names is only worked out once its card is due, as that can mean
    // a look through folders.
    let same = PEEK.with(|p| {
        p.borrow()
            .hovered
            .as_ref()
            .is_some_and(|h| h.url == url && h.row == row && h.thread == thread)
    });
    if same {
        return;
    }
    hide_peek(cx);
    preload_pr(pane, &url, cx);
    let spot = link_spot(at, &url, window, cx);
    PEEK.with(|p| {
        p.borrow_mut().hovered = Some(Hovered {
            pane: pane.clone(),
            thread: thread.to_owned(),
            row: row.to_owned(),
            url: url.clone(),
            spot,
            card: None,
        })
    });
    let (pane, row, thread) = (pane.clone(), row.to_owned(), thread.to_owned());
    window
        .spawn(cx, async move |cx| {
            cx.background_executor()
                .timer(PEEK_AFTER.saturating_sub(REST))
                .await;
            let still = PEEK.with(|p| {
                p.borrow()
                    .hovered
                    .as_ref()
                    .is_some_and(|h| h.url == url && h.row == row && h.thread == thread)
            });
            if !still {
                return;
            }
            let Some(card) = pane
                .read_with(cx, |pane, _| pane.peek_card(&url, &row))
                .ok()
                .flatten()
            else {
                return;
            };
            let card = card.load(cx.background_executor().clone()).await;
            PEEK.with(|p| {
                if let Some(h) = p
                    .borrow_mut()
                    .hovered
                    .as_mut()
                    .filter(|h| h.url == url && h.row == row)
                {
                    h.card = Some(card);
                }
            });
            let _ = pane.update(cx, |_, cx| cx.notify());
        })
        .detach();
}

/// A rest on a PR link starts reading the PR, ahead of the click (pr_view.rs `preload_pr`).
fn preload_pr(pane: &WeakEntity<ThreadPane>, url: &str, cx: &mut App) {
    if !prs_in_pane() || crate::pr_view::pr_url(url).is_none() {
        return;
    }
    let Some(app) = pane.upgrade().and_then(|p| p.read(cx).app.upgrade()) else {
        return;
    };
    let side = app.read(cx).side.clone();
    side.update(cx, |side, cx| side.preload_pr(url, cx));
}

/// Whether a link can have a card, cheaply:a web page or a file does
/// (`peek(atCharacter:)`); Threadbear's own links (a step, a thread, a
/// review, a chip, a reply button) and other apps' (`mailto:`) don't.
pub(crate) fn has_card(url: &str) -> bool {
    match url.split_once(':').map(|(s, _)| s.to_ascii_lowercase()) {
        Some(s) if s == "http" || s == "https" || s == "file" || s == "tbpath" => true,
        // `Foo.swift:12`: a file and a line.
        Some(s) if s.contains('.') => file_refs::strip_line(url) != url,
        Some(s) if s.len() == 1 => true,
        Some(_) => false,
        None => !url.starts_with('#'),
    }
}

/// The pointer has left a reply's words: its card goes, and a rest still to
/// come there asks nothing. Only this reply's: moving straight into the next
/// one, that one's move can come first.
fn pointer_left(thread: &str, row: &str, cx: &mut App) {
    let here = |t: &str, r: &str| t == thread && r == row;
    let showing = PEEK.with(|p| {
        let mut p = p.borrow_mut();
        if p.inside.as_ref().is_some_and(|(t, r)| here(t, r)) {
            p.inside = None;
        }
        p.hovered.as_ref().is_some_and(|h| here(&h.thread, &h.row))
    });
    if showing {
        hide_peek(cx);
    }
}

/// Puts any card away, and lets a rest that's still to come go: whatever
/// put it away (a press, a scroll, the pointer leaving, a menu) means the
/// pointer isn't resting on a link any more.
pub(crate) fn hide_peek(cx: &mut App) {
    PEEK.with(|p| p.borrow_mut().serial += 1);
    let Some(gone) = PEEK.with(|p| p.borrow_mut().hovered.take()) else {
        return;
    };
    if gone.card.is_some() {
        let _ = gone.pane.update(cx, |_, cx| cx.notify());
    }
}

/// What a link's card shows (LinkPeekCard).
#[derive(Clone)]
enum Card {
    Page {
        title: String,
        detail: String,
        footer: String,
    },
    File {
        words: rules::PeekWords,
        picture: FilePicture,
    },
}

#[derive(Clone)]
enum FilePicture {
    Image(ImageSource),
    Thumbnail(ImageSource, &'static str),
    /// Its first lines, read once the card's due.
    Lines(PathBuf, Option<Vec<String>>),
    Symbol(&'static str),
}

impl Card {
    /// A text file's first lines, read off the main thread: a file on a
    /// slow disk mustn't hold up the window.
    async fn load(self, executor: BackgroundExecutor) -> Card {
        match self {
            Card::File {
                words,
                picture: FilePicture::Lines(path, None),
            } => {
                let read = path.clone();
                let lines = executor.spawn(async move { first_lines_of(&read) }).await;
                Card::File {
                    words,
                    picture: FilePicture::Lines(path, lines),
                }
            }
            other => other,
        }
    }
}

/// The asset cache runs this work once for a file version and redraws the
/// card when it finishes; both reply links and card buttons share it.
struct MediaThumbnail;

impl Asset for MediaThumbnail {
    type Source = (String, Option<threadbear_core::open_policy::MediaVersion>);
    /// The system's thumbnail as a PNG, drawn through the picture budget
    /// (fit_picture.rs), so its pixels go when it's out of sight.
    type Output = Result<std::sync::Arc<Image>, ImageCacheError>;

    fn load(
        (path, expected): Self::Source,
        cx: &mut App,
    ) -> impl std::future::Future<Output = Self::Output> + Send + 'static {
        let background = cx.background_executor().clone();
        static DECODER: futures::lock::Mutex<()> = futures::lock::Mutex::new(());
        async move {
            let _decoding = DECODER.lock().await;
            let bytes = background
                .spawn(async move { open_gate::media_thumbnail(&path, Origin::ThisMac, expected) })
                .await
                .ok_or_else(|| std::io::Error::other("No media thumbnail"))?;
            Ok(std::sync::Arc::new(Image::from_bytes(
                ImageFormat::Png,
                bytes,
            )))
        }
    }
}

fn media_picture(path: &str, meta: Option<&std::fs::Metadata>) -> ImageSource {
    let version = meta.and_then(policy::media_version);
    let key = (path.to_owned(), version);
    ImageSource::Custom(std::sync::Arc::new(move |window, cx| {
        // At most MEDIA_KEPT kept, the longest kept going first: each card
        // hovered over is one, so hovering over many can't pile them up.
        type Kept = (
            std::collections::VecDeque<<MediaThumbnail as Asset>::Source>,
            std::collections::HashSet<<MediaThumbnail as Asset>::Source>,
        );
        static KEPT: std::sync::LazyLock<std::sync::Mutex<Kept>> =
            std::sync::LazyLock::new(Default::default);
        const MEDIA_KEPT: usize = 200;
        {
            let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
            let (order, known) = &mut *kept;
            if known.insert(key.clone()) {
                order.push_back(key.clone());
                while order.len() > MEDIA_KEPT {
                    if let Some(old) = order.pop_front() {
                        known.remove(&old);
                        cx.remove_asset::<MediaThumbnail>(&old);
                    }
                }
            }
        }
        match window.use_asset::<MediaThumbnail>(&key, cx)? {
            Ok(png) => crate::fit_picture::draw_bytes(&png, cx),
            Err(e) => Some(Err(e)),
        }
    }))
}

/// The start of a file, as its card's lines.
fn first_lines_of(path: &Path) -> Option<Vec<String>> {
    let sample = policy::local_read(path, 4096).ok()?;
    rules::first_lines(&sample, 10, 70)
}

impl ThreadPane {
    /// A web page's card: what a click does says so when it opens in one of
    /// the thread's web panels (`open_in_its_panel`).
    fn page_card(&self, web: &str, words: &str) -> Card {
        let words = rules::page_peek(web, words);
        let footer = match crate::web_panels::panel_for_link(&self.summary, web) {
            Some(panel) => format!(
                "Click to open in {}. {} for your browser.",
                panel.title,
                if cfg!(target_os = "macos") {
                    "⌘-click"
                } else {
                    "Ctrl-click"
                }
            ),
            None => words.footer,
        };
        Card::Page {
            title: words.title,
            detail: words.detail,
            footer,
        }
    }

    /// The card for the link `url` in `row`, or None for one with no card:
    /// another Mac's file, which isn't here to look at.
    fn peek_card(&self, url: &str, row: &str) -> Option<Card> {
        match self.link_target(url)? {
            LinkTarget::Web(web) => {
                let words = self.link_words(row, url).unwrap_or_default();
                Some(self.page_card(&web, &words))
            }
            LinkTarget::File(_) if self.summary.is_remote() => None,
            LinkTarget::File(None) => None,
            LinkTarget::File(Some(file)) => {
                let meta = policy::local_metadata(Path::new(&file.path)).ok();
                let exists = meta.is_some();
                let words = rules::file_peek(&file.path, exists, None, &crate::files::home_dir());
                let picture = match (exists, rules::peek_picture(&file.path)) {
                    (true, PeekPicture::Image) => {
                        FilePicture::Image(crate::rows::markdown::file_picture(&file.path))
                    }
                    (true, PeekPicture::Thumbnail)
                        if cfg!(target_os = "macos")
                            && meta.as_ref().is_some_and(|m| m.is_file()) =>
                    {
                        FilePicture::Thumbnail(
                            media_picture(&file.path, meta.as_ref()),
                            hl::file_symbol(&file.path),
                        )
                    }
                    (true, PeekPicture::Lines) => {
                        FilePicture::Lines(PathBuf::from(&file.path), None)
                    }
                    _ => FilePicture::Symbol(if meta.is_some_and(|m| m.is_dir()) {
                        "folder"
                    } else {
                        hl::file_symbol(&file.path)
                    }),
                };
                Some(Card::File { words, picture })
            }
        }
    }

    /// A Needs you card's link button's card (the guide's "in a reply or on
    /// a Needs you card's buttons"): what `peek_card` shows for a reply's
    /// link, with the button's words for a page's title. Drawn at once, so
    /// a text file shows its symbol rather than its first lines, which are
    /// only read off the main thread. None for a link with no card (a
    /// review, a thread, another Mac's file).
    pub(crate) fn ask_link_card(&self, title: &str, url: &str, cx: &App) -> Option<AnyElement> {
        if !has_card(url) {
            return None;
        }
        Some(match self.peek_card_named(url, title)? {
            Card::Page {
                title,
                detail,
                footer,
            } => crate::chips::words_card_saying(&title, &detail, &footer, cx),
            Card::File { words, picture } => file_card(&words, &picture, cx),
        })
    }

    /// The card's title and detail, for the dump (`peek` on a card's link).
    #[cfg(feature = "automation")]
    pub(crate) fn ask_link_words(&self, title: &str, url: &str) -> Option<(String, String)> {
        has_card(url).then_some(())?;
        Some(match self.peek_card_named(url, title)? {
            Card::Page { title, detail, .. } => (title, detail),
            Card::File { words, .. } => (words.title, words.detail),
        })
    }

    fn peek_card_named(&self, url: &str, words: &str) -> Option<Card> {
        match self.link_target(url)? {
            LinkTarget::Web(web) => Some(self.page_card(&web, words)),
            LinkTarget::File(_) if self.summary.is_remote() => None,
            LinkTarget::File(None) => None,
            LinkTarget::File(Some(file)) => {
                let meta = policy::local_metadata(Path::new(&file.path)).ok();
                let exists = meta.is_some();
                let words = rules::file_peek(&file.path, exists, None, &crate::files::home_dir());
                let picture = match (exists, rules::peek_picture(&file.path)) {
                    (true, PeekPicture::Image) => {
                        FilePicture::Image(crate::rows::markdown::file_picture(&file.path))
                    }
                    (true, PeekPicture::Thumbnail)
                        if cfg!(target_os = "macos")
                            && meta.as_ref().is_some_and(|m| m.is_file()) =>
                    {
                        FilePicture::Thumbnail(
                            media_picture(&file.path, meta.as_ref()),
                            hl::file_symbol(&file.path),
                        )
                    }
                    _ => FilePicture::Symbol(if meta.is_some_and(|m| m.is_dir()) {
                        "folder"
                    } else {
                        hl::file_symbol(&file.path)
                    }),
                };
                Some(Card::File { words, picture })
            }
        }
    }

    /// A link's words in a row's reply, for its card's title.
    fn link_words(&self, row: &str, url: &str) -> Option<String> {
        let row = self.feed.model().rows().iter().find(|r| r.id == row)?;
        let source = match &row.content {
            RowContent::Assistant(item) => {
                crate::rows::markdown::prepare(&item.text, &self.summary.id)
            }
            RowContent::User(message) => message.agent_header()?.body,
            _ => return None,
        };
        reply_links_in(&source)
            .into_iter()
            .find(|(_, u)| u == url)
            .map(|(words, _)| words)
    }
}

/// Every link in a reply's markdown as the reply draws it, in order: its
/// words and where it goes.
fn reply_links_in(source: &str) -> Vec<(String, String)> {
    fn walk(node: &markdown::mdast::Node, out: &mut Vec<(String, String)>) {
        if let markdown::mdast::Node::Link(link) = node {
            out.push((node.to_string(), link.url.clone()));
            return;
        }
        for child in node.children().into_iter().flatten() {
            walk(child, out);
        }
    }
    let mut out = Vec::new();
    if let Ok(tree) = markdown::to_mdast(source, &markdown::ParseOptions::gfm()) {
        walk(&tree, &mut out);
    }
    out
}

/// The card under the link the pointer's resting on, if this pane's.
pub(crate) fn peek_overlay(pane: &ThreadPane, cx: &App) -> Option<AnyElement> {
    let (card, spot) = PEEK.with(|p| {
        p.borrow()
            .hovered
            .as_ref()
            .filter(|h| h.thread == pane.summary.id)
            .and_then(|h| h.card.clone().map(|c| (c, h.spot)))
    })?;
    let card = match card {
        Card::Page {
            title,
            detail,
            footer,
        } => crate::chips::words_card_saying(&title, &detail, &footer, cx),
        Card::File { words, picture } => file_card(&words, &picture, cx),
    };
    // 4 under the link's line, lined up with it, or 4 over the line when
    // there's no room below (ChipCardWindow): `anchored` turns the card over
    // about its position, without the offset, so the position is over the
    // line and the offset takes it under. Hover only: it takes no clicks,
    // so the link under it is still what's there.
    let gap = gpui_kit::px(style::zoomed(4.));
    let under = point(Pixels::ZERO, spot.bottom - spot.top + gap * 2.);
    Some(
        deferred(
            anchored()
                .position(point(spot.left, spot.top - gap))
                .offset(under)
                .child(card),
        )
        .with_priority(2)
        .into_any_element(),
    )
}

/// A file's card (LinkPeekCard): its picture or first lines over its name,
/// or its symbol beside it, its folder, and what a click does.
fn file_card(words: &rules::PeekWords, picture: &FilePicture, cx: &App) -> AnyElement {
    const BOX: (f32, f32) = (276., 170.);
    let (secondary, tertiary, label) = (
        style::secondary_label(cx),
        style::tertiary_label(cx),
        style::label_text(cx),
    );
    let picture_box = || {
        div()
            .w(px(BOX.0))
            .h(px(BOX.1))
            .rounded(px(4.))
            .bg(style::primary_opacity(cx, 0.05))
            .overflow_hidden()
    };
    let shown = match picture {
        FilePicture::Image(path) => Some(
            picture_box()
                .flex()
                .items_center()
                .justify_center()
                .child(
                    img(path.clone())
                        .max_w(px(BOX.0))
                        .max_h(px(BOX.1))
                        .rounded(px(3.))
                        .object_fit(ObjectFit::Contain),
                )
                .into_any_element(),
        ),
        FilePicture::Thumbnail(source, symbol) => {
            let symbol = *symbol;
            Some(
                picture_box()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        img(source.clone())
                            .max_w(px(BOX.0))
                            .max_h(px(BOX.1))
                            .object_fit(ObjectFit::Contain)
                            .with_loading(move || {
                                crate::spinner::TurningArc::new(14., secondary).into_any_element()
                            })
                            .with_fallback(move || {
                                crate::icons::symbol(symbol)
                                    .size(px(28.))
                                    .into_any_element()
                            }),
                    )
                    .into_any_element(),
            )
        }
        FilePicture::Lines(_, Some(lines)) => Some(
            picture_box()
                .p(px(8.))
                .child(v_flex().children(lines.iter().map(|line| {
                    div()
                        .text_size(px(10.))
                        .line_height(px(14.))
                        .font_family(cx.theme().mono_font_family.clone())
                        .text_color(secondary)
                        .whitespace_nowrap()
                        .child(if line.is_empty() {
                            " ".to_owned()
                        } else {
                            line.clone()
                        })
                })))
                .into_any_element(),
        ),
        FilePicture::Lines(_, None) => Some(picture_box().into_any_element()),
        FilePicture::Symbol(_) => None,
    };
    let symbol = match picture {
        FilePicture::Symbol(name) => Some(
            div()
                .flex_none()
                .size(px(28.))
                .flex()
                .items_center()
                .justify_center()
                .child(
                    crate::icons::symbol(name)
                        .size(px(22.))
                        .text_color(secondary),
                ),
        ),
        _ => None,
    };
    crate::chips::card_frame(cx)
        .w(px(300.))
        .px(px(12.))
        .py(px(10.))
        .child(
            v_flex()
                .gap(px(3.))
                .when_some(shown, |d, picture| d.child(div().pb(px(5.)).child(picture)))
                .child(
                    h_flex().items_start().gap(px(8.)).children(symbol).child(
                        v_flex()
                            .min_w_0()
                            .gap(px(3.))
                            .child(
                                div()
                                    .text_size(px(size::LABEL))
                                    .line_height(px(style::natural_line(size::LABEL)))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(label)
                                    .line_clamp(2)
                                    .child(words.title.clone()),
                            )
                            .child(
                                div()
                                    .text_size(px(size::DETAIL))
                                    .line_height(px(style::natural_line(size::DETAIL)))
                                    .text_color(secondary)
                                    .truncate()
                                    .child(words.detail.clone()),
                            ),
                    ),
                )
                .child(
                    div()
                        .pt(px(3.))
                        .text_size(px(size::SMALL))
                        .line_height(px(style::natural_line(size::SMALL)))
                        .text_color(tertiary)
                        .child(words.footer.clone()),
                ),
        )
        .into_any_element()
}

// ---------------------------------------------------------------- scripts

/// `peek` on a reply (the Swift app's, for its links): `{"row": id}` lists
/// the links with a card ("words=url | words=/path"); with `words` (part of
/// a link's words), shows that link's card as resting on it would ("ok
/// window 0") and `show: false` puts it away; `menu: true` lists its
/// right-click menu, `click` runs one of its items and `default` picks one
/// under its Default; `follow: true` clicks it through real pointer events,
/// with ⌘ held for `"command": true`.
#[cfg(feature = "automation")]
pub(crate) fn peek_command(
    app: &Entity<crate::app::Threadbear>,
    cmd: &serde_json::Value,
    window: &mut Window,
    cx: &mut App,
) -> Option<Result<serde_json::Value, String>> {
    use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
    use serde_json::json;
    let pane = app.read(cx).pane.clone()?;
    let prefix = cmd["row"].as_str()?;
    let (ix, row) = {
        let rows = pane.read(cx).feed.model().rows();
        let ix = rows.iter().position(|r| r.id.starts_with(prefix))?;
        (ix, rows[ix].clone())
    };
    let RowContent::Assistant(item) = &row.content else {
        return None;
    };
    if cmd["show"].as_bool() == Some(false) {
        hide_peek(cx);
        return Some(Ok(json!("ok")));
    }
    let links = reply_links_in(&crate::rows::markdown::prepare(
        &item.text,
        &pane.read(cx).summary.id,
    ));
    let named = |url: &str| -> Option<String> {
        match pane.read(cx).link_target(url)? {
            LinkTarget::Web(web) => Some(web),
            LinkTarget::File(Some(file))
                if !pane.read(cx).summary.is_remote()
                    && policy::local_metadata(Path::new(&file.path)).is_ok() =>
            {
                Some(file.path)
            }
            LinkTarget::File(_) => None,
        }
    };
    let Some(words) = cmd["words"].as_str() else {
        let listed: Vec<String> = links
            .iter()
            .filter_map(|(w, u)| named(u).map(|to| format!("{}={to}", w.trim())))
            .collect();
        return Some(Ok(json!(if listed.is_empty() {
            "ok none".to_owned()
        } else {
            format!("ok {}", listed.join(" | "))
        })));
    };
    let Some((_, url)) = links.iter().find(|(w, _)| w.contains(words)).cloned() else {
        return Some(Err(format!("no link with {words} in {}", row.id)));
    };
    // On screen first, as a person would see it, then where the kit says
    // the link is.
    if let Err(e) = pane.update(cx, |p, cx| p.scroll_command(None, Some(&row.id), 120., cx)) {
        return Some(Err(e));
    }
    window.render_frame(cx);
    let Some(at) = find_link(&url, ix, words, window, cx) else {
        // What was there instead, for a script to say why.
        let mine = ElementId::NamedInteger("reply-links".into(), ix as u64);
        let texts = gpui_kit::base::test_support::texts(window)
            .into_iter()
            .filter(|t| t.visible() && t.path().contains(&mine))
            .map(|t| t.text().to_owned())
            .collect::<Vec<_>>();
        return Some(Err(format!(
            "the link {words} isn't on screen (its row shows {texts:?})"
        )));
    };
    if cmd["menu"].as_bool() == Some(true)
        || cmd.get("click").is_some()
        || cmd.get("default").is_some()
    {
        // A right-click through real events and hit testing, as a person's
        // goes. The kit builds the menu once the press has been handled,
        // which is after this command's turn: `menu_command` reads it then.
        hide_peek(cx);
        window.pointer_move(at, None, cx);
        window.pointer_down(at, MouseButton::Right, cx);
        window.pointer_up(at, MouseButton::Right, cx);
        return Some(Ok(json!("ok right-clicked")));
    }
    if cmd["follow"].as_bool() == Some(true) {
        let modifiers = if cmd["command"].as_bool() == Some(true) {
            Modifiers::secondary_key(cx)
        } else {
            Modifiers::default()
        };
        window.pointer_move(at, None, cx);
        window.dispatch_event(
            MouseDownEvent {
                button: MouseButton::Left,
                position: at,
                modifiers,
                click_count: 1,
                first_mouse: false,
            }
            .to_platform_input(),
            cx,
        );
        window.dispatch_event(
            MouseUpEvent {
                button: MouseButton::Left,
                position: at,
                modifiers,
                click_count: 1,
            }
            .to_platform_input(),
            cx,
        );
        window.render_frame(cx);
        return Some(Ok(json!("ok")));
    }
    let picture_key =
        if cmd["picture"].as_bool() == Some(true) && !pane.read(cx).summary.is_remote() {
            match pane.read(cx).link_target(&url) {
                Some(LinkTarget::File(Some(file))) => policy::local_metadata(Path::new(&file.path))
                    .ok()
                    .and_then(|meta| policy::media_version(&meta))
                    .map(|version| (file.path, Some(version))),
                _ => None,
            }
        } else {
            None
        };
    // Its card, as resting the pointer there shows it, and a PR's read
    // started, as the rest starts it.
    hide_peek(cx);
    preload_pr(&pane.downgrade(), &url, cx);
    let Some(card) = pane.read(cx).peek_card(&url, &row.id) else {
        return Some(Err(format!("{words} has no card")));
    };
    let card = match card {
        Card::File {
            words,
            picture: FilePicture::Lines(path, None),
        } => {
            let lines = first_lines_of(&path);
            Card::File {
                words,
                picture: FilePicture::Lines(path, lines),
            }
        }
        other => other,
    };
    let spot = link_spot(at, &url, window, cx);
    PEEK.with(|p| {
        p.borrow_mut().hovered = Some(Hovered {
            pane: pane.downgrade(),
            thread: pane.read(cx).summary.id.clone(),
            row: row.id.clone(),
            url,
            spot,
            card: Some(card),
        })
    });
    pane.update(cx, |_, cx| cx.notify());
    window.render_frame(cx);
    let picture = picture_key.map(|key| match window.get_asset::<MediaThumbnail>(&key, cx) {
        Some(Ok(image)) => {
            // A PNG now, drawn through the picture budget: its own size.
            let (width, height) = crate::fit_picture::size_of(image.bytes()).unwrap_or((0, 0));
            format!("ok thumbnail {width}x{height}")
        }
        Some(Err(_)) => "ok thumbnail failed".to_owned(),
        None => "ok thumbnail loading".to_owned(),
    });
    Some(Ok(json!(
        picture.unwrap_or_else(|| "ok window 0".to_owned())
    )))
}

/// Where the link with `words` is drawn in a reply: the row whose id starts
/// with `prefix`, or the last reply with such a link. Scrolled on screen
/// first, as a person would see it (`file-drag` with `link`).
#[cfg(feature = "automation")]
pub(crate) fn link_point(
    app: &Entity<crate::app::Threadbear>,
    prefix: &str,
    words: &str,
    window: &mut Window,
    cx: &mut App,
) -> Result<Point<Pixels>, String> {
    use gpui_kit::test::TestWindowExt as _;
    let pane = app.read(cx).pane.clone().ok_or("no thread open")?;
    let thread = pane.read(cx).summary.id.clone();
    let found = pane
        .read(cx)
        .feed
        .model()
        .rows()
        .iter()
        .enumerate()
        .rev()
        .find_map(|(ix, row)| {
            let RowContent::Assistant(item) = &row.content else {
                return None;
            };
            if !row.id.starts_with(prefix) {
                return None;
            }
            let links = reply_links_in(&crate::rows::markdown::prepare(&item.text, &thread));
            links
                .into_iter()
                .find(|(w, _)| w.contains(words))
                .map(|(_, url)| (ix, row.id.clone(), url))
        });
    let (ix, row, url) = found.ok_or_else(|| format!("no reply with a link saying {words}"))?;
    pane.update(cx, |p, cx| p.scroll_command(None, Some(&row), 120., cx))?;
    window.render_frame(cx);
    find_link(&url, ix, words, window, cx)
        .ok_or_else(|| format!("the link {words} isn't on screen"))
}

/// `peek` with `menu`, `click` or `default`: the right-click (`peek_command`),
/// then, once the kit has built the menu, it read back; `click` presses one
/// of its items and `default` one of Default's (`under` names another
/// submenu to read or press in), through real events, a
/// command's turn each, as each waits on the one before to be drawn.
#[cfg(feature = "automation")]
pub(crate) async fn menu_command(
    app: &WeakEntity<crate::app::Threadbear>,
    window: AnyWindowHandle,
    cmd: &serde_json::Value,
    cx: &mut AsyncApp,
) -> Result<serde_json::Value, String> {
    use gpui_kit::test::{TestEventExt as _, TestWindowExt as _};
    use serde_json::json;
    let app = app.upgrade().ok_or("the app has gone")?;
    let words = cmd["words"].as_str().unwrap_or("").to_owned();
    let clicked = cx
        .update_window(window, |_, window, cx| {
            crate::thread::scripted_input(|| peek_command(&app, cmd, window, cx))
        })
        .map_err(|e| e.to_string())?;
    match clicked {
        Some(Ok(_)) => {}
        Some(Err(e)) => return Err(e),
        None => return Err("that row has no links of a reply's".into()),
    }
    let settle = Duration::from_millis(150);
    cx.background_executor().timer(settle).await;
    let read = |nth: usize, cx: &mut AsyncApp| {
        cx.update_window(window, |_, window, cx| {
            window.render_frame(cx);
            open_menu_items(window, nth)
        })
        .map_err(|e| e.to_string())
    };
    let press = |at: Point<Pixels>, cx: &mut AsyncApp| {
        cx.update_window(window, |_, window, cx| {
            crate::thread::scripted_input(|| {
                window.pointer_move(at, None, cx);
                window.pointer_down(at, MouseButton::Left, cx);
                window.pointer_up(at, MouseButton::Left, cx);
            })
        })
        .map_err(|e| e.to_string())
    };
    let items = read(0, cx)?;
    if items.is_empty() {
        return Err(format!("no menu came up on {words}"));
    }
    // `default` picks one of Default's choices; `under` opens another
    // submenu ("Open in Chrome") to list its items or, with `click`, press one.
    let under = cmd["under"]
        .as_str()
        .or(cmd["default"].as_str().map(|_| rules::DEFAULT_TITLE));
    if let Some(parent) = under {
        let Some((_, opener)) = items.iter().find(|(t, _)| t == parent) else {
            return Err(format!("no {parent} in that menu: {items:?}"));
        };
        // Its items open beside it once the pointer's on it.
        let at = opener.center();
        cx.update_window(window, |_, window, cx| {
            crate::thread::scripted_input(|| window.pointer_move(at, None, cx))
        })
        .map_err(|e| e.to_string())?;
        cx.background_executor()
            .timer(Duration::from_millis(400))
            .await;
        let choices = read(1, cx)?;
        let Some(title) = cmd["default"].as_str().or(cmd["click"].as_str()) else {
            let titles: Vec<&str> = choices.iter().map(|(t, _)| t.as_str()).collect();
            // Left up for a picture with `keep: true`, as the menu is.
            if cmd["keep"].as_bool() != Some(true) {
                cx.update_window(window, |_, window, cx| window.press("escape", cx))
                    .map_err(|e| e.to_string())?;
            }
            return Ok(json!(format!(
                "ok {}",
                serde_json::to_string(&titles).unwrap_or_default()
            )));
        };
        let Some((_, choice)) = choices.iter().find(|(t, _)| t == title) else {
            return Err(format!("no {parent} item {title} in {choices:?}"));
        };
        press(choice.center(), cx)?;
        return Ok(json!("ok"));
    }
    if let Some(title) = cmd["click"].as_str() {
        let Some((_, item)) = items.iter().find(|(t, _)| t == title) else {
            return Err(format!("no item {title} in {items:?}"));
        };
        press(item.center(), cx)?;
        return Ok(json!("ok"));
    }
    let titles: Vec<&str> = items.iter().map(|(t, _)| t.as_str()).collect();
    let listed = json!(format!(
        "ok {}",
        serde_json::to_string(&titles).unwrap_or_default()
    ));
    // Left up for a picture with `keep: true`; put away otherwise.
    if cmd["keep"].as_bool() != Some(true) {
        cx.update_window(window, |_, window, cx| window.press("escape", cx))
            .map_err(|e| e.to_string())?;
    }
    Ok(listed)
}

/// The items of the `nth` menu on screen (0 the first opened, 1 a submenu
/// beside it), by their words and where they are, top to bottom.
#[cfg(feature = "automation")]
pub(crate) fn open_menu_items(window: &mut Window, nth: usize) -> Vec<(String, Bounds<Pixels>)> {
    use gpui_kit::test::TestQueryExt as _;
    let elements = window.elements();
    let mut menus: Vec<_> = elements
        .iter()
        .filter(|e| e.visible() && e.role() == Some(Role::Menu))
        .collect();
    menus.sort_by(|a, b| {
        a.bounds()
            .origin
            .x
            .partial_cmp(&b.bounds().origin.x)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let Some(menu) = menus.get(nth) else {
        return Vec::new();
    };
    let path = menu.path().to_vec();
    elements
        .iter()
        .filter(|e| {
            e.visible()
                && e.path().len() > path.len()
                && e.path().starts_with(&path)
                && e.role() != Some(Role::Menu)
        })
        .filter_map(|e| e.label().map(|label| (label.to_owned(), e.bounds())))
        .collect()
}

/// Where on screen the link to `url` in the `ix`-th row is: the kit's text
/// for that row says which paragraph holds the words, the words shaped as
/// the kit shapes them say about where in it, and asking there finds the
/// link itself, as only the kit knows where it put each word. Each ask goes
/// through the whole window, so it asks a few times, not along every line.
#[cfg(feature = "automation")]
fn find_link(
    url: &str,
    ix: usize,
    words: &str,
    window: &mut Window,
    cx: &mut App,
) -> Option<Point<Pixels>> {
    use gpui_kit::test::TestEventExt as _;
    let mine = ElementId::NamedInteger("reply-links".into(), ix as u64);
    let words = words.trim();
    let texts: Vec<(String, Bounds<Pixels>)> = gpui_kit::base::test_support::texts(window)
        .into_iter()
        .filter(|t| t.visible() && t.path().contains(&mine) && t.text().contains(words))
        .map(|t| (t.text().to_owned(), t.bounds()))
        .collect();
    let line = gpui_kit::px(style::zoomed(size::BODY_LINE));
    // After a key (a script's Escape closing a menu), GPUI counts nothing
    // as under the pointer until it moves, and the probe is a release, which
    // doesn't count as moving. A person's hand goes back to the mouse first.
    window.pointer_move(window.mouse_position(), None, cx);
    let ask = |at: Point<Pixels>, window: &mut Window, cx: &mut App| {
        link_at(at, window, cx).as_deref() == Some(url)
    };
    // A PR's pill (pr_pills.rs) isn't in the paragraph's text: it's a control
    // of its own among the words, which answers for its link.
    let pills: Vec<Point<Pixels>> = gpui_kit::test::TestQueryExt::elements(window)
        .into_iter()
        .filter(|e| e.visible() && e.role() == Some(Role::Link) && e.path().contains(&mine))
        .map(|e| e.visible_bounds().center())
        .collect();
    for at in pills {
        if ask(at, window, cx) {
            return Some(at);
        }
    }
    for (text, bounds) in &texts {
        if let Some(guess) = shaped_middle(text, words, bounds, window) {
            let nudge = gpui_kit::px(style::zoomed(6.));
            for (dx, dy) in [
                (0., 0.),
                (-1., 0.),
                (1., 0.),
                (-2., 0.),
                (2., 0.),
                (0., -1.),
                (0., 1.),
            ] {
                let at = point(guess.x + nudge * dx, guess.y + line * dy);
                if bounds.contains(&at) && ask(at, window, cx) {
                    return Some(at);
                }
            }
        }
    }
    // The guess missed (a bold word or a code span shapes wider): along
    // each line, a link's width at a time.
    let step = gpui_kit::px(style::zoomed(10.));
    for (_, bounds) in &texts {
        let mut y = bounds.top() + line / 2.;
        while y < bounds.bottom() {
            let mut x = bounds.left() + step / 2.;
            while x < bounds.right() {
                if ask(point(x, y), window, cx) {
                    return Some(point(x, y));
                }
                x += step;
            }
            y += line;
        }
    }
    None
}

/// Where the middle of `words` would be in a paragraph of `text` laid out in
/// `bounds`, shaped in the reply's font and size and wrapped at its width.
#[cfg(feature = "automation")]
fn shaped_middle(
    text: &str,
    words: &str,
    bounds: &Bounds<Pixels>,
    window: &Window,
) -> Option<Point<Pixels>> {
    let start = text.find(words)?;
    let mut middle = start + words.len() / 2;
    while !text.is_char_boundary(middle) {
        middle -= 1;
    }
    let line = gpui_kit::px(style::zoomed(size::BODY_LINE));
    let style = window.text_style();
    let mut top = Pixels::ZERO;
    let mut from = 0;
    for hard in text.split('\n') {
        let end = from + hard.len();
        if middle <= end {
            let run = TextRun {
                len: hard.len().max(1),
                font: style.font(),
                color: style.color,
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            let shaped = window
                .text_system()
                .shape_text(
                    SharedString::from(if hard.is_empty() {
                        " ".to_owned()
                    } else {
                        hard.to_owned()
                    }),
                    gpui_kit::px(style::zoomed(size::BODY)),
                    &[run],
                    Some(bounds.size.width),
                    None,
                )
                .ok()?;
            let at = shaped.first()?.position_for_index(middle - from, line)?;
            return Some(point(
                bounds.left() + at.x,
                bounds.top() + top + at.y + line / 2.,
            ));
        }
        // A hard line's height, shaped the same way.
        let run = TextRun {
            len: hard.len().max(1),
            font: style.font(),
            color: style.color,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        let shaped = window
            .text_system()
            .shape_text(
                SharedString::from(if hard.is_empty() {
                    " ".to_owned()
                } else {
                    hard.to_owned()
                }),
                gpui_kit::px(style::zoomed(size::BODY)),
                &[run],
                Some(bounds.size.width),
                None,
            )
            .ok()?;
        top += line * (shaped.first().map_or(0, |l| l.wrap_boundaries.len()) + 1) as f32;
        from = end + 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{has_card, reply_links_in};

    #[test]
    fn pages_and_files_have_cards_and_threadbears_own_links_dont() {
        for url in [
            "https://x.dev/a",
            "http://x.dev",
            "file:///tmp/a.md",
            "tbpath:?p=src/a.rs",
            "/tmp/a.md",
            "docs/plan.md",
            "Foo.swift:12",
            "~/notes.md",
        ] {
            assert!(has_card(url), "{url}");
        }
        for url in [
            "work:npm%20test",
            "thread:4f9c2e7a",
            "review:r1",
            "tbchip:abc",
            "button:b7k2",
            "mailto:a@b.c",
            "slack://open",
            "#usage",
        ] {
            assert!(!has_card(url), "{url}");
        }
    }

    #[test]
    fn a_replys_links_are_found_with_their_words_in_order() {
        let links = reply_links_in(
            "See [the **notes**](https://x.dev/n) and [`a.rs`](tbpath:?p=a.rs), not `code`.",
        );
        assert_eq!(
            links,
            [
                ("the notes".to_owned(), "https://x.dev/n".to_owned()),
                ("a.rs".to_owned(), "tbpath:?p=a.rs".to_owned())
            ]
        );
        assert!(
            reply_links_in("```\n[x](https://x.dev)\n```").is_empty(),
            "a link in a code block is code"
        );
    }
}

/// The probe against the gate's own text view (the handler every reply link
/// goes through) and a real click target, in a window of the test platform's,
/// which opens nothing (the kit's test support comes with the `automation`
/// feature).
#[cfg(all(test, feature = "automation"))]
mod probe_tests {
    use super::{link_at, link_spot, watch};
    use crate::open_gate::{self, Origin};
    use gpui_kit::base::TextViewState;
    use gpui_kit::prelude::*;
    use gpui_kit::test::TestEventExt as _;
    // By name: a glob of the kit would bring its `test` over the one the
    // test macro's own expansion uses.
    use gpui_kit::{
        div, point, px, size, Bounds, Entity, MouseButton, Point, TestAppContext, Window,
        WindowBounds, WindowOptions,
    };
    use std::cell::Cell;
    use std::rc::Rc;

    struct Reply {
        text: Entity<TextViewState>,
        pressed: Rc<Cell<u32>>,
    }

    impl Render for Reply {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let pressed = self.pressed.clone();
            div()
                .size_full()
                .child(watch())
                .child(div().w(px(240.)).child(open_gate::text_view(
                    &self.text,
                    Origin::ThisMac,
                    "",
                )))
                .child(
                    div()
                        .id("button")
                        .absolute()
                        .left(px(0.))
                        .top(px(200.))
                        .w(px(100.))
                        .h(px(30.))
                        .on_click(move |_, _, _| pressed.set(pressed.get() + 1)),
                )
        }
    }

    #[gpui_kit::test]
    fn a_probe_finds_the_link_and_never_clicks_what_the_left_button_holds(cx: &mut TestAppContext) {
        cx.update(gpui_kit::init);
        let pressed = Rc::new(Cell::new(0));
        let in_view = pressed.clone();
        let window = cx.update(|cx| {
            let bounds = Bounds {
                origin: Point::default(),
                size: size(px(400.), px(300.)),
            };
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                ..Default::default()
            };
            gpui_kit::open_window(options, cx, move |_, cx| {
                cx.new(|cx| Reply {
                    text: cx.new(|cx| {
                        TextViewState::markdown("See [example](https://example.com) now.", cx)
                    }),
                    pressed: in_view,
                })
            })
            .expect("a test window")
            .0
        });
        let url = "https://example.com";
        cx.update_window(window, |_, window, cx| {
            use gpui_kit::test::TestWindowExt as _;
            window.render_frame(cx);
            assert_eq!(
                link_at(point(px(1.), px(10.)), window, cx),
                None,
                "\"See\" isn't the link"
            );
            let on_link = (1..120)
                .map(|x| point(px(x as f32 * 2.), px(10.)))
                .find(|&p| link_at(p, window, cx).as_deref() == Some(url))
                .expect("the link along its line");
            // Where it sits, for its card: its start, and its line's top and bottom.
            let spot = link_spot(on_link, url, window, cx);
            assert!(
                spot.left > px(4.) && spot.left <= on_link.x,
                "{spot:?} from {on_link:?}"
            );
            assert_eq!(
                link_at(point(spot.left + px(1.), on_link.y), window, cx).as_deref(),
                Some(url)
            );
            assert_ne!(
                link_at(point(spot.left - px(2.), on_link.y), window, cx).as_deref(),
                Some(url)
            );
            assert!(
                spot.top < on_link.y && on_link.y < spot.bottom && spot.bottom - spot.top < px(40.),
                "{spot:?}"
            );
            let button = point(px(50.), px(215.));
            assert_eq!(link_at(button, window, cx), None, "no link there");
            assert_eq!(pressed.get(), 0, "a probe's release isn't a click");
            // Pressed and held, as a quick click on a chip is when the
            // pointer's rest comes due: a probe would be the release.
            window.pointer_move(button, None, cx);
            window.pointer_down(button, MouseButton::Left, cx);
            assert_eq!(link_at(button, window, cx), None);
            assert_eq!(pressed.get(), 0, "the probe clicked the held button early");
            window.pointer_up(button, MouseButton::Left, cx);
            assert_eq!(pressed.get(), 1, "the real release is the click");
            // Let go, it asks again.
            assert_eq!(link_at(on_link, window, cx).as_deref(), Some(url));
        })
        .expect("the test window");
        // Every one of those asks landed on the gate's handler, which noted
        // the link and followed nothing.
        assert_eq!(cx.opened_url(), None);
    }
}
