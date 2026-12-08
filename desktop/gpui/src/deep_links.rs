// threadbear://thread/<id>, threadbear://new?text= and threadbear://settings[/<section>]
// links from outside the app: BrowserBear's Open thread pill on an agent's
// Chrome tab runs `open` on one, and the thread comes up in the window as it
// does from a notification (the Swift app's `application(_:open:)`). The bundle
// claims the scheme in its Info.plist (desktop/scripts/install-app.sh, which
// also says which of the two apps gets the links while both are installed). A
// link is input from outside the app, so all it can do is name a thread to
// show, fill in the new-thread box for Mike to send, or open one of Settings'
// fixed sections (threadbear_core::thread_link); anything else under the scheme
// is left alone.
use crate::app::Threadbear;
use crate::settings_window::Tab;
use futures::channel::mpsc::{unbounded, UnboundedReceiver};
use futures::StreamExt as _;
use gpui_kit::*;
use threadbear_core::thread_link;

/// The links the system hands over, from before the window is made. The
/// system's callback gets no app to work in, so it only queues them, and
/// `listen` takes them from there (macOS can hand one over while the app is
/// still starting, before there's a window to show it in).
pub(crate) fn receive(application: &Application) -> UnboundedReceiver<Vec<String>> {
    let (tx, rx) = unbounded();
    application.on_open_urls(move |urls| {
        let _ = tx.unbounded_send(urls);
    });
    rx
}

/// The Settings section a link names, matched against the window's fixed tabs.
/// A bare `threadbear://settings` opens General; an unknown name opens nothing.
pub(crate) fn settings_tab(url: &str) -> Option<Tab> {
    let link = thread_link::settings(url)?;
    match link.tab.as_deref() {
        None => Some(Tab::General),
        Some(name) => Tab::from_name(name),
    }
}

/// Handles the last recognized link in each batch the system hands over.
pub(crate) fn listen(
    mut links: UnboundedReceiver<Vec<String>>,
    app: WeakEntity<Threadbear>,
    window: AnyWindowHandle,
    cx: &mut App,
) {
    cx.spawn(async move |cx| {
        while let Some(urls) = links.next().await {
            for url in urls.iter().rev() {
                // A new thread to start (Earshot's Ask Claude): the box, filled in.
                if let Some(link) = thread_link::new_thread(url) {
                    let app = app.clone();
                    cx.update(|cx| compose(&app, window, link, true, cx));
                    break;
                }
                if let Some(tab) = settings_tab(url) {
                    let app = app.clone();
                    cx.update(|cx| open_settings_link(&app, tab, true, cx));
                    break;
                }
                if let Some(link) = thread_link::sign_in(url) {
                    let app = app.clone();
                    cx.update(|cx| open_sign_in(&app, window, link, true, cx));
                    break;
                }
                if let Some(id) = thread_link::thread_id(url) {
                    let app = app.clone();
                    cx.update(|cx| show(&app, window, id, true, cx));
                    break;
                }
            }
        }
    })
    .detach();
}

/// Opens Settings on the section a link named, activating the app for real
/// external links (not scripted ones).
fn open_settings_link(app: &WeakEntity<Threadbear>, tab: Tab, activate: bool, cx: &mut App) {
    if activate {
        cx.activate(true);
    }
    app.update(cx, |this, cx| this.open_settings(Some(tab), cx))
        .ok();
}

/// Opens the browser sign-in approval modal for `threadbear://sign-in`,
/// bringing the app and main window forward for real external links.
fn open_sign_in(
    app: &WeakEntity<Threadbear>,
    window: AnyWindowHandle,
    link: thread_link::SignInLink,
    activate: bool,
    cx: &mut App,
) {
    if activate {
        cx.activate(true);
    }
    window
        .update(cx, |_, window, cx| {
            if activate {
                window.activate_window();
            }
            app.update(cx, |this, cx| {
                this.open_sign_in_modal(link, window, cx);
            })
            .ok();
        })
        .ok();
}

/// The thread a link names, in front: the app and its window come forward
/// (not a script's, which stays behind whatever's on that screen), and the
/// thread opens in the Inbox view, or once the list has loaded
/// (`open_from_outside`).
pub(crate) fn show(
    app: &WeakEntity<Threadbear>,
    window: AnyWindowHandle,
    id: String,
    activate: bool,
    cx: &mut App,
) {
    if activate {
        cx.activate(true);
    }
    window
        .update(cx, |_, window, cx| {
            app.update(cx, |this, cx| {
                this.open_linked_thread(id, activate, window, cx)
            })
            .ok();
        })
        .ok();
}

/// A `threadbear://new` link: the new-thread box, in its project and folder
/// when this Mac has them, with the link's words in it. Nothing is sent: Mike
/// reads it and presses Send.
pub(crate) fn compose(
    app: &WeakEntity<Threadbear>,
    window: AnyWindowHandle,
    link: thread_link::NewThreadLink,
    activate: bool,
    cx: &mut App,
) {
    if activate {
        cx.activate(true);
    }
    window
        .update(cx, |_, window, cx| {
            if activate {
                window.activate_window();
            }
            app.update(cx, |this, cx| this.compose_from_link(link, window, cx))
                .ok();
        })
        .ok();
}

/// `~/x` as this user's `/Users/me/x`, as project folders are kept.
fn expand_home(path: &str) -> String {
    match (path.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(home)) => format!("{}/{rest}", home.trim_end_matches('/')),
        _ => path.to_owned(),
    }
}

impl Threadbear {
    /// The new-thread box from a link. A project this Mac doesn't have, or a
    /// folder that isn't one of the project's, is left out rather than
    /// trusted: the link can come from any app.
    pub(crate) fn compose_from_link(
        &mut self,
        link: thread_link::NewThreadLink,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // The newest link wins over one still waiting.
        self.waiting_link = None;
        let project = link
            .project
            .as_deref()
            .and_then(|id| self.project(id))
            .cloned();
        match &project {
            Some(p) => self.new_thread_in_project(&p.id, cx),
            None => {
                self.set_mode(crate::shell::SidebarMode::Inbox, cx);
                self.new_thread(cx);
                self.choose_new_thread_runner(None, true, cx);
            }
        }
        if let (Some(p), Some(folder)) = (&project, link.folder.as_deref()) {
            let folder = expand_home(folder);
            if let Some(f) = p.folders.iter().find(|f| expand_home(f) == folder) {
                self.new_thread.picks.cwd = Some(f.clone());
            }
        }
        let composer = self.ensure_new_composer(window, cx);
        composer.update(cx, |c, cx| c.replace_text(link.text, cx));
        cx.notify();
    }
}

impl Threadbear {
    /// A link's thread, once the list is in: one it doesn't have says so
    /// rather than leaving the click with nothing to show for it.
    pub(crate) fn open_linked_thread(
        &mut self,
        id: String,
        activate: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if activate {
            window.activate_window();
        }
        // Not until the lists it could be in have come: this Mac's, and the
        // other Macs' (which can come later, and a link to one of their
        // threads opened at launch went nowhere: Codex's review, 12 Nov).
        // Nor straight away for one the lists don't have: a thread just
        // made (`tb new`, then its link) can come before its first update
        // does, and said it wasn't there (the YouTube panel's Ask Claude, 4 Dec).
        if !self.sidebar.loaded || !self.threads.contains_key(&id) {
            self.wait_for_link(id, cx);
            return;
        }
        // The newest link wins over one still waiting.
        self.waiting_link = None;
        self.set_mode(crate::shell::SidebarMode::Inbox, cx);
        self.open(id, window, cx);
    }
}

/// How long a link waits for the lists before saying its thread isn't there.
const LINK_WAIT: std::time::Duration = std::time::Duration::from_secs(15);
/// How long a link to a thread the lists don't have waits for it to come,
/// once they're in.
const LINK_NEW_WAIT: std::time::Duration = std::time::Duration::from_secs(4);

impl Threadbear {
    /// Holds a link's thread until the lists are in and it's in them
    /// (`try_waiting_link`), and gives up after a while, saying so.
    fn wait_for_link(&mut self, id: String, cx: &mut Context<Self>) {
        // Where the window is, so a thread that comes after Mike has moved
        // on doesn't pull him back (Gemini's and Codex's reviews, 4 Dec).
        // Not before the sidebar's loaded: putting back the last place at
        // launch isn't him moving on.
        let from = self.sidebar.loaded.then(|| self.place());
        self.waiting_link = Some((id, std::time::Instant::now(), from));
        // A little over, so a timer that wakes a hair early doesn't find
        // the wait not quite up and leave the link waiting for nothing.
        for wait in [LINK_NEW_WAIT, LINK_WAIT] {
            cx.spawn(async move |this, cx| {
                let slack = std::time::Duration::from_millis(100);
                cx.background_executor().timer(wait + slack).await;
                this.update(cx, |this, cx| this.try_waiting_link(cx)).ok();
            })
            .detach();
        }
    }

    /// A list has come: opens the waiting link's thread if it's there now,
    /// says it isn't once both lists are in or it's waited long enough, or
    /// goes on waiting.
    pub(crate) fn try_waiting_link(&mut self, cx: &mut Context<Self>) {
        let Some((id, since, from)) = self.waiting_link.clone() else {
            return;
        };
        if from.is_some_and(|from| from != self.place()) {
            self.waiting_link = None;
            return;
        }
        let there = self.threads.contains_key(&id) && self.sidebar.loaded;
        // Lists from before a disconnect may be missing a thread made since,
        // so only connected ones cut the wait short (Codex's review, 4 Dec).
        let lists_in = self.sidebar.loaded && self.remote.heard && self.connected();
        let waited = since.elapsed();
        if !there && !(lists_in && waited >= LINK_NEW_WAIT) && waited < LINK_WAIT {
            return;
        }
        self.waiting_link = None;
        let (me, window) = (cx.entity().downgrade(), self.main_window);
        // Not from inside this update: opening needs the window, and the
        // window's update comes back to this entity.
        cx.defer(move |cx| {
            window
                .update(cx, |_, window, cx| {
                    me.update(cx, |this, cx| {
                        if this.threads.contains_key(&id) && this.sidebar.loaded {
                            this.set_mode(crate::shell::SidebarMode::Inbox, cx);
                            this.open(id, window, cx);
                        } else {
                            this.show_error("That link is to a thread that isn't in your sidebar. It was deleted, or it's on a machine this app can't reach.".into(), cx);
                        }
                    })
                    .ok();
                })
                .ok();
        });
    }
}

/// The automation's `open-url`: a link handed over as macOS hands one to the
/// app, through the same steps.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &serde_json::Value,
    window: AnyWindowHandle,
    cx: &mut App,
) -> Result<serde_json::Value, String> {
    let url = cmd["url"].as_str().ok_or("url is the link")?;
    if let Some(link) = thread_link::new_thread(url) {
        let weak = app.downgrade();
        cx.defer(move |cx| compose(&weak, window, link, false, cx));
        return Ok(serde_json::json!("ok"));
    }
    if let Some(tab) = settings_tab(url) {
        let weak = app.downgrade();
        cx.defer(move |cx| open_settings_link(&weak, tab, false, cx));
        return Ok(serde_json::json!("ok"));
    }
    if let Some(link) = thread_link::sign_in(url) {
        let weak = app.downgrade();
        cx.defer(move |cx| open_sign_in(&weak, window, link, false, cx));
        return Ok(serde_json::json!("ok"));
    }
    match thread_link::thread_id(url) {
        Some(id) => {
            // After this command's own update of the window is over.
            let weak = app.downgrade();
            cx.defer(move |cx| show(&weak, window, id, false, cx));
            Ok(serde_json::json!("ok"))
        }
        None => Ok(serde_json::json!("ok not a thread link")),
    }
}
