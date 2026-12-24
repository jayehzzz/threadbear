// The Settings window (⌘,), a port of the Swift app's SettingsView: the
// runner's settings in the grouped form every Mac app's settings use, with a
// sidebar like System Settings' rather than tabs, so the window keeps one
// height and each section scrolls. All of it lives in the runner (runner.json)
// and this only shows it and sends changes, apart from what's this app's own:
// the appearance (desktop-settings.json), the default runner (gpui-prefs.json)
// and the keys (shortcuts.json, which the Swift app shares).
//
// Every section says, behind its ⓘ, what it is and what to ask your agent:
// agents edit runner.json and the rest, so the window shows what's set with
// few controls (Mike, 5 Nov). A change shows at once; the runner's answer, or
// its error under the form, has the last word.
use crate::a11y::A11yRole as _;
use crate::app::Threadbear;
use crate::home_page::info_tip;
use crate::spinner::Spinner;
use crate::{call, icons, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::color_picker::{ColorPicker, ColorPickerEvent, ColorPickerState};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Disableable as _, Icon, Sizable as _, StyledExt as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use crate::tips::Tip as _;
use serde_json::{json, Value};
use std::time::Duration;
use threadbear_core::completion_sound::{self, Ding};
use threadbear_core::new_thread::abbreviate_home;
use threadbear_core::runner_settings::{
    experiment_about, BringIn, RunnerSettings, StandingInstructions,
};

mod cloud;
mod connectors;
pub(crate) mod devices;
mod keyboard;
mod plugins;
mod pools;
mod pr_repos;
// Pools for the specs: the list as it's drawn, and a drag of one row onto
// another's place (features/settings-pools.feature).
#[cfg(feature = "automation")]
mod pools_automation;
mod reviewers;
mod runners;
mod search;
mod small_jobs;

use search::SearchCrumb;

/// The sections down the sidebar (`SettingsTab`), grouped into three areas
/// (preferences, agents & models, machines & system) with a hairline between
/// groups.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tab {
    General,
    Appearance,
    Notifications,
    Keyboard,
    Instructions,
    CodeReview,
    Models,
    Pools,
    Plugins,
    Connectors,
    Runners,
    Devices,
    Advanced,
}

impl Tab {
    pub(crate) const ALL: [Tab; 13] = [
        Tab::General,
        Tab::Appearance,
        Tab::Notifications,
        Tab::Keyboard,
        Tab::Instructions,
        Tab::CodeReview,
        Tab::Models,
        Tab::Pools,
        Tab::Plugins,
        Tab::Connectors,
        Tab::Runners,
        Tab::Devices,
        Tab::Advanced,
    ];

    pub(crate) fn title(self) -> &'static str {
        match self {
            Tab::General => "General",
            Tab::Appearance => "Appearance",
            Tab::Notifications => "Notifications",
            Tab::Keyboard => "Keyboard",
            Tab::Instructions => "Instructions",
            Tab::CodeReview => "Code review",
            Tab::Models => "Models",
            Tab::Pools => "Pools",
            Tab::Plugins => "Plugins",
            Tab::Connectors => "Connectors",
            Tab::Runners => "Runners",
            Tab::Devices => "Phone & browser",
            Tab::Advanced => "Advanced",
        }
    }

    fn symbol(self) -> &'static str {
        match self {
            Tab::General => "gearshape",
            Tab::Appearance => "paintbrush",
            Tab::Notifications => "bell",
            Tab::Keyboard => "keyboard",
            Tab::Instructions => "doc.plaintext",
            Tab::CodeReview => "lock.shield",
            Tab::Models => "sparkles",
            Tab::Pools => "square.stack",
            Tab::Plugins => "shippingbox",
            Tab::Connectors => "powerplug",
            Tab::Runners => "server.rack",
            Tab::Devices => "iphone",
            Tab::Advanced => "slider.horizontal.3",
        }
    }

    /// A subtle hairline divider sits above the start of each sidebar group.
    fn divider_before(self) -> bool {
        matches!(self, Tab::Instructions | Tab::Connectors)
    }

    /// The tab's stable identifier, as scripts, deep links and Open Anything
    /// name it.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Tab::General => "general",
            Tab::Appearance => "appearance",
            Tab::Notifications => "notifications",
            Tab::Keyboard => "keyboard",
            Tab::Instructions => "instructions",
            Tab::CodeReview => "code-review",
            Tab::Models => "models",
            Tab::Pools => "pools",
            Tab::Plugins => "plugins",
            Tab::Connectors => "connectors",
            Tab::Runners => "runners",
            Tab::Devices => "devices",
            Tab::Advanced => "advanced",
        }
    }

    pub(crate) fn from_name(name: &str) -> Option<Tab> {
        Tab::ALL.into_iter().find(|t| t.name() == name)
    }
}

/// The sidebar's width, and the window's, at 100% (`SettingsLayout`).
const SIDEBAR_WIDTH: f32 = 215.;
/// The Same as the system tile's tip, and its label for scripts.
const APPEARANCE_TIP: &str = if cfg!(target_os = "macos") {
    "Light or dark as the Mac is"
} else if cfg!(target_os = "windows") {
    "Light or dark as Windows is"
} else {
    "Light or dark as the system is"
};
const FONT_TIP: &str = "The font for everything but code";

impl Threadbear {
    /// ⌘, or the gear: the window, brought forward if it's open, on `tab` if
    /// one's given (Settings › Models from the Librarian's page, say).
    pub(crate) fn open_settings(&mut self, tab: Option<Tab>, cx: &mut Context<Self>) {
        if let Some((handle, view)) = self.settings_window.clone() {
            let alive = handle
                .update(cx, |_, window, cx| {
                    window.activate_window();
                    if let Some(tab) = tab {
                        view.update(cx, |v, cx| v.show(tab, window, cx));
                    }
                })
                .is_ok();
            if alive {
                return;
            }
            self.settings_window = None;
        }
        let app = cx.entity().downgrade();
        let tab = tab.unwrap_or(Tab::General);
        // Handed what it needs: it can't read the app while the app is the
        // one opening it.
        let (client, instructions) = (self.client.clone(), self.standing_instructions.clone());
        // Opened once this update is over: `open_window` draws the window's
        // first frame there and then, and its drawing reads the app.
        let me = cx.entity();
        cx.defer(move |cx| {
            let bounds = Bounds::centered(None, size(px(880.), px(620.)), cx);
            let opened = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    titlebar: Some(TitlebarOptions {
                        title: Some(tab.title().into()),
                        appears_transparent: false,
                        traffic_light_position: None,
                    }),
                    window_min_size: Some(size(px(640.), px(420.))),
                    app_id: Some("threadbear".into()),
                    ..Default::default()
                },
                cx,
                move |window, cx| {
                    cx.new(|cx| SettingsWindow::new(app, client, instructions, tab, window, cx))
                },
            );
            me.update(cx, |me, cx| match opened {
                Ok((handle, view)) => {
                    me.settings_window = Some((handle, view));
                    cx.notify();
                }
                Err(e) => me.show_error(format!("Settings didn't open: {e}"), cx),
            });
        });
        // What's in the Instructions box, fresh each time the window opens.
        self.load_standing_instructions(cx);
    }

    /// Whether Settings is open on `tab`.
    pub(crate) fn settings_showing(&self, tab: Tab, cx: &App) -> bool {
        self.settings_window
            .as_ref()
            .is_some_and(|(_, view)| view.read(cx).tab == tab)
    }

    /// The section Settings shows now, None once it's closed: Runners and
    /// Connectors ask the runner while they're on show, as their panels did
    /// (runners_panel.rs, connectors_panel.rs).
    pub(crate) fn settings_section_shown(&mut self, now: Option<Tab>, cx: &mut Context<Self>) {
        self.runners_panel_shown(now == Some(Tab::Runners), cx);
        if now == Some(Tab::Connectors) {
            self.refresh_connectors(false, cx);
        }
    }

    /// Mike closed the window.
    fn settings_closed(&mut self, cx: &mut Context<Self>) {
        self.settings_window = None;
        self.settings_section_shown(None, cx);
    }

    /// Closes the window, for a script: a person's close goes through the
    /// window's own (`on_window_should_close`).
    pub(crate) fn close_settings(&mut self, cx: &mut Context<Self>) {
        if let Some((handle, _)) = self.settings_window.take() {
            crate::thread::set_looking(handle.window_id().as_u64(), false);
            handle
                .update(cx, |_, window, _| window.remove_window())
                .ok();
        }
        self.settings_section_shown(None, cx);
    }

    /// A script's `runners` or `connectors` with `show`: Settings on that
    /// section, or closed.
    pub(crate) fn show_settings_section(&mut self, tab: Tab, show: bool, cx: &mut Context<Self>) {
        if show {
            self.open_settings(Some(tab), cx);
        } else {
            self.close_settings(cx);
        }
    }

    /// `loadStandingInstructions`: None from a runner without them (their
    /// experiment off, or too old), when General shows no box.
    pub(crate) fn load_standing_instructions(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "instructions.get", json!({})).await;
            this.update(cx, |this, cx| {
                match res {
                    Ok(v) => {
                        this.standing_instructions =
                            Some(StandingInstructions::decode(&v["instructions"]))
                    }
                    // -32601: none for this runner.
                    Err(e) if e.code == -32601 => this.standing_instructions = None,
                    Err(_) => {}
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

/// The window's content (`SettingsView`).
pub(crate) struct SettingsWindow {
    app: WeakEntity<Threadbear>,
    client: std::sync::Arc<threadbear_client::runner::Client>,
    pub(crate) tab: Tab,
    hovered: Option<Tab>,
    /// Code review's model pickers, by row, made as each first opens.
    reviewer_pickers: std::rc::Rc<
        std::cell::RefCell<
            std::collections::HashMap<String, Entity<crate::composer_chips::ModelPickerView>>,
        >,
    >,
    /// The Instructions box.
    instructions: Entity<TextareaState>,
    /// What the box was last filled from or saved as: what's typed is
    /// compared with it, so the runner's own change can come in while
    /// nothing's being typed.
    instructions_base: Option<String>,
    /// Set while the box is being filled from the runner, so that isn't
    /// taken for typing.
    filling: bool,
    instructions_status: Option<String>,
    /// The save a moment after typing stops (`scheduleSave`).
    instructions_save: Option<Task<()>>,
    /// The words being read when something other than Settings changed the
    /// file, kept as they were when he started reading
    /// (`InstructionsChangedOutside`).
    reviewed: Option<String>,
    resolving: bool,
    resolve_error: Option<String>,
    /// Pools, as edited (`settings_window/pools.rs`).
    pools: pools::PoolsDraft,
    /// Agent Plugins (`settings_window/plugins.rs`).
    plugins: plugins::PluginsDraft,
    /// Pull requests' two repo boxes (`settings_window/pr_repos.rs`).
    pr_repos: pr_repos::PrReposDraft,
    /// Phone & browser's list and pairing (`settings_window/devices.rs`).
    devices: devices::DevicesDraft,
    /// Keyboard's search and the key being listened for (`settings_window/keyboard.rs`).
    keyboard: keyboard::KeyboardDraft,
    /// The search box at the top of the sidebar (`settings_window/search.rs`).
    search: Entity<InputState>,
    /// The ding's volume (Notifications).
    volume: Entity<SliderState>,
    /// Appearance's Custom accent picker, and open/sync guards.
    accent_picker: Entity<ColorPickerState>,
    accent_picker_open: bool,
    accent_picker_syncing: bool,
    /// Appearance's Custom background picker (active look), and open/sync guards.
    background_picker: Entity<ColorPickerState>,
    background_picker_open: bool,
    background_picker_syncing: bool,
    /// Shown quietly under Background when a picked hex fails the 4.5:1 text
    /// contrast guard for the active look: `(for_dark, message)`.
    background_rejected: Option<(bool, &'static str)>,
    scroll: ScrollHandle,
    /// The list of sections down the left: up and down move through them
    /// while it has the keyboard, which it has as the window opens and
    /// again once a section is clicked (`SettingsSidebar`'s focus).
    sidebar_focus: FocusHandle,
    _subs: Vec<Subscription>,
}

// Settings' sidebar and search keys (`onMoveCommand`, ⌘F, Esc).
actions!(
    settings_sidebar,
    [PreviousSection, NextSection, FocusSearch, ClearSearch]
);

const SIDEBAR_CONTEXT: &str = "SettingsSidebar";
const WINDOW_CONTEXT: &str = "SettingsWindow";

fn bind_sidebar_keys(cx: &mut App) {
    static BOUND: std::sync::Once = std::sync::Once::new();
    BOUND.call_once(|| {
        let find = if cfg!(target_os = "macos") {
            "cmd-f"
        } else {
            "ctrl-f"
        };
        cx.bind_keys([
            KeyBinding::new("up", PreviousSection, Some(SIDEBAR_CONTEXT)),
            KeyBinding::new("down", NextSection, Some(SIDEBAR_CONTEXT)),
            KeyBinding::new(find, FocusSearch, Some(WINDOW_CONTEXT)),
            KeyBinding::new("escape", ClearSearch, Some(WINDOW_CONTEXT)),
        ]);
    });
}

/// The app, for a section's bear button: sections are drawn by free
/// functions that have only the `App`.
struct SettingsApp(WeakEntity<Threadbear>);
impl Global for SettingsApp {}

/// Starts a thread about a section, in the main window (`start_thread_about`).
fn start_thread_about(title: &str, cx: &mut App) {
    let Some(app) = cx.try_global::<SettingsApp>().and_then(|a| a.0.upgrade()) else {
        return;
    };
    let main = app.read(cx).main_window;
    let words = format!("About Threadbear's {title} settings: ");
    cx.activate(true);
    main.update(cx, |_, window, cx| {
        app.update(cx, |app, cx| app.start_thread_about(words, window, cx))
    })
    .ok();
}

/// A section's bear button, at the end of its heading: start a thread about
/// it (Mike, 17 Nov, in place of "Ask your agent to ..." in its ⓘ).
fn thread_button(id: &str, title: &str, cx: &App) -> AnyElement {
    let tip = format!("Start a thread about {title}");
    let title = title.to_owned();
    let (faint, fg) = (style::secondary_text(cx), cx.theme().foreground);
    div()
        .id(SharedString::from(format!("{id}-thread")))
        .test_support()
        .a11y_role(Role::Button)
        .aria_label(tip.clone())
        .tip(tip)
        .cursor_pointer()
        .p(px(2.))
        .rounded(px(4.))
        .text_color(faint)
        .hover(move |s| s.text_color(fg))
        .on_click(move |_, _, cx| start_thread_about(&title, cx))
        .child(icons::symbol("bear.plus").with_size(px(17.)))
        .into_any_element()
}

/// Docs page slug (`docs/guide.md`, checked against `site/app-doc-slugs.json`)
/// for Settings sections that have a dedicated guide page.
fn section_doc_slug(id: &str) -> Option<&'static str> {
    match id {
        "settings-plugins" => Some("agent-plugins"),
        "settings-connectors" => Some("connectors"),
        "settings-instructions-section" => Some("instructions"),
        "settings-experiments" => Some("experiments"),
        "settings-panels" => Some("panels"),
        "settings-usage" | "settings-pools" | "settings-pool-logins" | "settings-pool-folders" => {
            Some("accounts")
        }
        "settings-devices-add" | "settings-devices-paired" => Some("phone-and-browser"),
        "settings-keys-threads"
        | "settings-keys-edit"
        | "settings-keys-go"
        | "settings-keys-view" => Some("keyboard"),
        "settings-updates" => Some("changing-threadbear"),
        "settings-full-sync" => Some("self-hosting"),
        _ => None,
    }
}

/// A section's ⓘ: what it is, an optional link to its docs page, and a button
/// to start a thread about it.
fn section_info(id: &str, title: &str, about: &str, cx: &App) -> AnyElement {
    use gpui_kit::component::popover::Popover;
    let secondary = style::secondary_text(cx);
    let (about, title) = (SharedString::from(about.to_owned()), title.to_owned());
    let trigger_tip = about.clone();
    let button_id = SharedString::from(format!("{id}-info-thread"));
    let doc_url =
        section_doc_slug(id).map(|slug| format!("{}/{slug}", threadbear_core::tour::DOCS_SITE));
    let docs_button_id = SharedString::from(format!("{id}-info-docs"));
    Popover::new(ElementId::Name(SharedString::from(format!("{id}-info"))))
        .anchor(gpui_kit::Anchor::BottomLeft)
        .trigger(crate::home_page::InfoTrigger::new(
            SharedString::from(format!("{id}-info")),
            trigger_tip,
            secondary,
        ))
        .content(move |_, _, _| {
            let title = title.clone();
            let has_docs = doc_url.is_some();
            let mut actions = h_flex().gap(px(8.)).items_center();
            if let Some(url) = doc_url.clone() {
                let tip = format!("Open {url} in your browser");
                actions = actions.child(
                    Button::new(docs_button_id.clone())
                        .label("Read docs")
                        .icon(icons::symbol("arrow.up.right"))
                        .small()
                        .secondary()
                        .tooltip(tip)
                        .on_click(move |_, _, cx| {
                            crate::open_gate::open_web(&url, cx);
                        }),
                );
            }
            actions = actions.child(
                Button::new(button_id.clone())
                    .label(if has_docs {
                        "Start a thread"
                    } else {
                        "Start a thread about this"
                    })
                    .icon(icons::symbol("bear.plus"))
                    .small()
                    .secondary()
                    .tooltip("Opens a new thread to ask your agent about these settings")
                    .on_click(move |_, _, cx| start_thread_about(&title, cx)),
            );
            v_flex()
                .w(px(if has_docs { 300. } else { 280. }))
                .p(px(12.))
                .gap(px(10.))
                .text_size(px(12.))
                .child(about.clone())
                .child(actions)
        })
        .into_any_element()
}

impl SettingsWindow {
    fn new(
        app: WeakEntity<Threadbear>,
        client: std::sync::Arc<threadbear_client::runner::Client>,
        instructions_now: Option<StandingInstructions>,
        tab: Tab,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.set_global(SettingsApp(app.clone()));
        let instructions = cx.new(|cx| TextareaState::new(window, cx).placeholder("For example: I build with React, TypeScript and Convex. Write plainly and briefly."));
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search"));
        let mut subs = vec![
            cx.subscribe_in(&instructions, window, |this, _, ev: &InputEvent, _, cx| {
                if matches!(ev, InputEvent::Change) && !this.filling {
                    this.schedule_instructions_save(cx);
                }
            }),
            cx.subscribe_in(&search, window, |this, _, ev: &InputEvent, window, cx| {
                if matches!(ev, InputEvent::Change) {
                    let title = if this.search_query(cx).is_empty() {
                        this.tab.title()
                    } else {
                        "Search"
                    };
                    window.set_window_title(title);
                    this.scroll
                        .set_offset(point(gpui_kit::px(0.), gpui_kit::px(0.)));
                    cx.notify();
                }
            }),
        ];
        if let Some(app) = app.upgrade() {
            // Everything it shows is the app's, so it draws again when that changes.
            subs.push(cx.observe_in(&app, window, |this, app, window, cx| {
                let saved = app.read(cx).standing_instructions.clone();
                this.follow_saved_instructions(saved, window, cx);
                cx.notify();
            }));
        }
        // The web runtime's row follows its download.
        if let Some(runtime) = crate::web_runtime::runtime(cx) {
            subs.push(cx.observe(&runtime, |_, _, cx| cx.notify()));
        }
        // In front, the app is: threads in the main window still read as
        // Mike looks at them (`Threadbear::looking_changed`).
        let looking_app = app.clone();
        subs.push(
            cx.observe_window_activation(window, move |this, window, cx| {
                let (key, active) = (crate::thread::window_key(window), window.is_window_active());
                if let Some(app) = looking_app.upgrade() {
                    app.update(cx, |app, cx| app.looking_changed(key, active, cx));
                }
                // Away from the window, a key being listened for is never mind,
                // as the Swift recorder stops when the app goes to the back.
                if !active {
                    this.stop_listening(cx);
                }
            }),
        );
        Self::on_close(&app, window, cx);
        // The ding's volume: kept as it's dragged, and heard when it's let go
        // (the Swift slider's `editing` ending).
        let volume_now = app.upgrade().map_or(completion_sound::DEFAULT_VOLUME, |a| {
            a.read(cx).settings.ding_volume()
        });
        let volume = cx.new(|_| {
            SliderState::new()
                .min(0.1)
                .max(1.)
                .step(0.01)
                .default_value(volume_now as f32)
        });
        let volume_app = app.clone();
        subs.push(cx.subscribe(&volume, move |_, _, ev: &SliderEvent, cx| {
            let (value, let_go) = match ev {
                SliderEvent::Change(v) => (v.start(), false),
                SliderEvent::Release(v) => (v.start(), true),
            };
            volume_app
                .update(cx, |app, cx| {
                    app.settings.saved.completion_sound_volume = Some(value as f64);
                    app.save_settings_soon(cx);
                    if let_go {
                        crate::ding::play(app.settings.ding(), app.settings.ding_volume());
                    }
                })
                .ok();
        }));
        let accent_start = style::custom_accent()
            .unwrap_or_else(|| style::rgba_u32(Rgba::from(style::control_accent(cx))));
        let accent_picker = cx.new(|cx| {
            ColorPickerState::new(window, cx).default_value(Hsla::from(rgb(accent_start)))
        });
        subs.push(cx.subscribe_in(
            &accent_picker,
            window,
            |this, _, ev: &ColorPickerEvent, window, cx| {
                if this.accent_picker_syncing {
                    return;
                }
                if let ColorPickerEvent::Change(Some(colour)) = ev {
                    this.apply_custom_accent(style::rgba_u32(Rgba::from(*colour)), window, cx);
                }
            },
        ));
        let accent_hex_input = accent_picker.read(cx).hex_input().clone();
        subs.push(cx.subscribe_in(
            &accent_hex_input,
            window,
            |this, input, ev: &InputEvent, window, cx| {
                if !this.accent_picker_syncing && matches!(ev, InputEvent::Change) {
                    let text = input.read(cx).value();
                    if let Some(colour) = threadbear_core::accent::parse_hex(text.as_str()) {
                        this.apply_custom_accent(colour, window, cx);
                    }
                }
            },
        ));
        subs.push(
            cx.observe_in(&accent_picker, window, |this, picker, window, cx| {
                let open = picker.read(cx).is_open();
                if open && !this.accent_picker_open {
                    this.accent_picker_opened(&picker, window, cx);
                }
                this.accent_picker_open = open;
            }),
        );

        let dark_now = cx.theme().is_dark();
        let bg_start = style::custom_background(dark_now)
            .or_else(|| style::background_override(dark_now))
            .unwrap_or_else(|| style::rgba_u32(Rgba::from(cx.theme().background)));
        let background_picker =
            cx.new(|cx| ColorPickerState::new(window, cx).default_value(Hsla::from(rgb(bg_start))));
        subs.push(cx.subscribe_in(
            &background_picker,
            window,
            |this, _, ev: &ColorPickerEvent, window, cx| {
                if this.background_picker_syncing {
                    return;
                }
                if let ColorPickerEvent::Change(Some(colour)) = ev {
                    this.apply_custom_background(
                        cx.theme().is_dark(),
                        style::rgba_u32(Rgba::from(*colour)),
                        window,
                        cx,
                    );
                }
            },
        ));
        let bg_hex_input = background_picker.read(cx).hex_input().clone();
        subs.push(cx.subscribe_in(
            &bg_hex_input,
            window,
            |this, input, ev: &InputEvent, window, cx| {
                if !this.background_picker_syncing && matches!(ev, InputEvent::Change) {
                    let text = input.read(cx).value();
                    if let Some(colour) = threadbear_core::accent::parse_hex(text.as_str()) {
                        this.apply_custom_background(cx.theme().is_dark(), colour, window, cx);
                    }
                }
            },
        ));
        subs.push(
            cx.observe_in(&background_picker, window, |this, picker, window, cx| {
                let open = picker.read(cx).is_open();
                if open && !this.background_picker_open {
                    this.background_picker_opened(&picker, window, cx);
                }
                this.background_picker_open = open;
            }),
        );

        let mut this = SettingsWindow {
            app,
            client,
            tab,
            hovered: None,
            reviewer_pickers: std::rc::Rc::default(),
            instructions,
            instructions_base: None,
            filling: false,
            instructions_status: None,
            instructions_save: None,
            reviewed: None,
            resolving: false,
            resolve_error: None,
            pools: Default::default(),
            plugins: Default::default(),
            pr_repos: Default::default(),
            devices: Default::default(),
            keyboard: Default::default(),
            search,
            volume,
            accent_picker,
            accent_picker_open: false,
            accent_picker_syncing: false,
            background_picker,
            background_picker_open: false,
            background_picker_syncing: false,
            background_rejected: None,
            scroll: ScrollHandle::new(),
            sidebar_focus: cx.focus_handle(),
            _subs: subs,
        };
        bind_sidebar_keys(cx);
        window.focus(&this.sidebar_focus, cx);
        crate::web_panels::keyboard_to_app(window);
        this.follow_saved_instructions(instructions_now, window, cx);
        this.tell_app_showing(cx);
        this
    }

    /// Closing it saves what's typed and not yet sent (`onDisappear`), and
    /// tells the app no section is on show (Runners stops asking for
    /// figures).
    fn on_close(app: &WeakEntity<Threadbear>, window: &mut Window, cx: &mut Context<Self>) {
        let me = cx.entity().downgrade();
        let app = app.clone();
        window.on_window_should_close(cx, move |window, cx| {
            if let Some(me) = me.upgrade() {
                me.update(cx, |this, cx| this.commit_instructions(window, cx));
            }
            // Gone, it isn't in front, whether or not it says so first.
            crate::thread::set_looking(crate::thread::window_key(window), false);
            if let Some(app) = app.upgrade() {
                cx.defer(move |cx| app.update(cx, |t, cx| t.settings_closed(cx)));
            }
            true
        });
    }

    /// Tells the app which section is on show (`settings_section_shown`).
    /// Afterwards: the app can be the one opening the window or changing
    /// its section.
    fn tell_app_showing(&self, cx: &mut Context<Self>) {
        let (app, tab) = (self.app.clone(), self.tab);
        cx.defer(move |cx| {
            if let Some(app) = app.upgrade() {
                app.update(cx, |t, cx| t.settings_section_shown(Some(tab), cx));
            }
        });
    }

    pub(crate) fn show(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        let was_searching = !self.search_query(cx).is_empty();
        if self.tab == tab && !was_searching {
            return;
        }
        if self.tab != tab {
            self.commit_instructions(window, cx);
            // Leaving Keyboard stops listening (`onDisappear`), and coming
            // back to Phone & browser or Plugins asks for the list again (`onAppear`).
            self.stop_listening(cx);
            self.devices_hidden();
            self.plugins_hidden();
            self.tab = tab;
            self.tell_app_showing(cx);
        }
        if was_searching {
            self.clear_search(window, cx);
            window.focus(&self.sidebar_focus, cx);
            crate::web_panels::keyboard_to_app(window);
        }
        window.set_window_title(tab.title());
        self.scroll
            .set_offset(point(gpui_kit::px(0.), gpui_kit::px(0.)));
        cx.notify();
    }

    /// The section above or below the one showing, stopping at the ends.
    fn step_section(&mut self, step: i32, window: &mut Window, cx: &mut Context<Self>) {
        let tabs = Tab::ALL.to_vec();
        let at = tabs.iter().position(|t| *t == self.tab).unwrap_or(0) as i32 + step;
        if let Some(tab) = usize::try_from(at).ok().and_then(|i| tabs.get(i)) {
            self.show(*tab, window, cx);
        }
    }

    fn client(&self, _cx: &App) -> Option<std::sync::Arc<threadbear_client::runner::Client>> {
        Some(self.client.clone())
    }

    // The Instructions box.

    /// The runner's instructions came in or changed: the box shows them, unless
    /// something's being typed there (`onChange(of: saved)`). A file changed
    /// outside Settings is read as it was when reading started.
    fn follow_saved_instructions(
        &mut self,
        saved: Option<StandingInstructions>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(saved) = saved else { return };
        if saved.outside {
            if self.reviewed.is_none() {
                self.reviewed = Some(saved.text.clone());
            }
            return;
        }
        self.reviewed = None;
        let typed = self.instructions.read(cx).value().to_string();
        let first = self.instructions_base.is_none();
        if first || (self.instructions_save.is_none() && typed.trim() != saved.text.trim()) {
            self.filling = true;
            self.instructions
                .update(cx, |s, cx| s.set_value(saved.text.clone(), window, cx));
            self.filling = false;
            self.instructions_base = Some(saved.text);
        }
    }

    /// A second after typing stops, what's typed is saved.
    fn schedule_instructions_save(&mut self, cx: &mut Context<Self>) {
        self.instructions_status = None;
        self.instructions_save = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(1)).await;
            this.update(cx, |this, cx| this.write_instructions(cx)).ok();
        }));
        cx.notify();
    }

    /// Saves now if a save is waiting (`commit`).
    fn commit_instructions(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if self.instructions_save.take().is_some() {
            self.write_instructions(cx);
        }
    }

    fn write_instructions(&mut self, cx: &mut Context<Self>) {
        self.instructions_save = None;
        let wanted = self.instructions.read(cx).value().to_string();
        let saved = self.instructions_base.clone().unwrap_or_default();
        if wanted.trim() == saved.trim() {
            return;
        }
        let Some(client) = self.client(cx) else {
            return;
        };
        let going = crate::call_action(client, "instructions.set", json!({ "text": wanted }));
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                match res {
                    Ok(v) => {
                        let now = StandingInstructions::decode(&v["instructions"]);
                        this.instructions_status = Some(if wanted.trim().is_empty() {
                            "Cleared".into()
                        } else {
                            "Saved".into()
                        });
                        this.instructions_base = Some(now.text.clone());
                        if let Some(app) = this.app.upgrade() {
                            app.update(cx, |app, cx| {
                                app.standing_instructions = Some(now);
                                cx.notify();
                            });
                        }
                    }
                    Err(e) => this.instructions_status = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Use These or Clear on a file changed outside Settings: sends the words
    /// shown, never "trust the file".
    fn resolve_outside(&mut self, text: String, cx: &mut Context<Self>) {
        if self.resolving {
            return;
        }
        let Some(client) = self.client(cx) else {
            return;
        };
        self.resolving = true;
        self.resolve_error = None;
        cx.notify();
        let going = crate::call_action(client, "instructions.set", json!({ "text": text }));
        cx.spawn(async move |this, cx| {
            let res = going.await;
            this.update(cx, |this, cx| {
                this.resolving = false;
                match res {
                    Ok(v) => {
                        let now = StandingInstructions::decode(&v["instructions"]);
                        this.reviewed = None;
                        this.instructions_base = None;
                        if let Some(app) = this.app.upgrade() {
                            app.update(cx, |app, cx| {
                                app.standing_instructions = Some(now);
                                cx.notify();
                            });
                        }
                    }
                    Err(e) => this.resolve_error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn update(&self, change: Value, cx: &mut App) {
        if let Some(app) = self.app.upgrade() {
            app.update(cx, |app, cx| app.update_runner_settings(change, cx));
        }
    }

    fn choose_default_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Choose".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(mut paths))) = paths.await {
                if let Some(path) = paths.pop() {
                    this.update(cx, |this, cx| {
                        this.update(json!({ "defaultCwd": path.to_string_lossy() }), cx)
                    })
                    .ok();
                }
            }
        })
        .detach();
    }

    fn add_private_folders(
        &mut self,
        current: Vec<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: true,
            prompt: Some("Add".into()),
        });
        let home = std::env::var("HOME").unwrap_or_default();
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(paths))) = paths.await {
                let mut folders = current;
                for path in paths {
                    let folder = abbreviate_home(&path.to_string_lossy(), &home);
                    if !folders.contains(&folder) {
                        folders.push(folder);
                    }
                }
                this.update(cx, |this, cx| {
                    this.update(json!({ "models": { "privateFolders": folders } }), cx)
                })
                .ok();
            }
        })
        .detach();
    }

    // Drawing.

    fn render_sidebar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let hover = style::primary_opacity(cx, 0.05);
        let on_fill = style::primary_opacity(cx, 0.1);
        let divider_color = style::primary_opacity(cx, 0.06);
        let (fg, secondary, faint) = (
            cx.theme().foreground,
            style::secondary_text(cx),
            style::faint_text(cx),
        );
        let searching = !self.search_query(cx).is_empty();
        let search_shortcut = if cfg!(target_os = "macos") {
            "⌘F"
        } else {
            "Ctrl+F"
        };
        let search_tip = format!("Search settings ({search_shortcut})");
        let search_box = div()
            .id("settings-search")
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(search_tip.clone())
            .tip(search_tip)
            .flex_none()
            .h(px(28.))
            .pl(px(9.))
            .pr(px(7.))
            .mb(px(6.))
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(px(7.))
            .bg(style::primary_opacity(cx, 0.055))
            .border(gpui_kit::px(0.5))
            .border_color(style::hairline(cx))
            .child(
                div().flex_none().w(px(14.)).flex().justify_center().child(
                    icons::symbol("magnifyingglass")
                        .with_size(px(12.))
                        .text_color(faint),
                ),
            )
            .child(
                div().flex_1().min_w_0().child(
                    Input::new(&self.search)
                        .appearance(false)
                        .small()
                        .cleanable(true)
                        .pl(px(0.))
                        .text_size(px(12.5)),
                ),
            )
            .when(!searching, |s| {
                s.child(
                    div()
                        .flex_none()
                        .text_size(px(10.5))
                        .text_color(faint)
                        .child(search_shortcut),
                )
            });

        // Connectors has the accent dot while a service needs signing in, as
        // the gear on the activity bar has (rails.rs), and says which.
        let connectors_need = self
            .app
            .upgrade()
            .and_then(|a| a.read(cx).connectors_panel.sign_in.clone());
        let mut nav_items: Vec<AnyElement> = Vec::new();
        for tab in Tab::ALL {
            if tab.divider_before() {
                nav_items.push(
                    div()
                        .flex_none()
                        .h(gpui_kit::px(1.))
                        .mx(px(8.))
                        .my(px(5.))
                        .bg(divider_color)
                        .into_any_element(),
                );
            }
            let on = !searching && tab == self.tab;
            let hovered = self.hovered == Some(tab);
            let needs = connectors_need.as_ref().filter(|_| tab == Tab::Connectors);
            let tip = match needs {
                Some(line) => format!("{}\n{line}", tab.title()),
                None => tab.title().to_owned(),
            };
            nav_items.push(
                crate::highlights::tipped(
                    h_flex()
                        .id(SharedString::from(format!("settings-tab-{}", tab.name())))
                        .h(px(30.))
                        .px(px(8.))
                        .gap(px(9.))
                        .items_center()
                        .rounded(px(7.)),
                    tip,
                )
                .when(on, |s| s.bg(on_fill))
                .when(!on && hovered, |s| s.bg(hover))
                .on_hover(cx.listener(move |this, over: &bool, _, cx| {
                    this.hovered = if *over {
                        Some(tab)
                    } else if this.hovered == Some(tab) {
                        None
                    } else {
                        this.hovered
                    };
                    cx.notify();
                }))
                .on_click(
                    cx.listener(move |this, _: &ClickEvent, window, cx| this.show(tab, window, cx)),
                )
                .child(
                    div().w(px(18.)).flex().justify_center().child(
                        icons::symbol(tab.symbol())
                            .with_size(px(13.))
                            .text_color(if on { fg } else { secondary }),
                    ),
                )
                .child(
                    div()
                        .text_size(px(13.))
                        .line_height(px(16.))
                        .text_color(fg)
                        .when(on, |s| s.font_medium())
                        .child(tab.title()),
                )
                .when(needs.is_some(), |s| {
                    s.child(div().flex_1())
                        .child(crate::activity_panels::dot(style::accent(cx)).mr(px(2.)))
                })
                .into_any_element(),
            );
        }

        v_flex()
            .id("settings-sidebar")
            // A click on a section gives the list the keyboard (GPUI focuses
            // what's pressed), so the arrows carry on from there.
            .track_focus(&self.sidebar_focus)
            .key_context(SIDEBAR_CONTEXT)
            .on_action(cx.listener(|this, _: &PreviousSection, window, cx| {
                this.step_section(-1, window, cx)
            }))
            .on_action(
                cx.listener(|this, _: &NextSection, window, cx| this.step_section(1, window, cx)),
            )
            .w(px(SIDEBAR_WIDTH))
            .flex_none()
            .h_full()
            .bg(cx.theme().sidebar)
            .border_r_1()
            .border_color(style::hairline(cx))
            .px(px(10.))
            .py(px(10.))
            .gap(px(2.))
            .child(search_box)
            .child(
                v_flex()
                    .id("settings-sidebar-list")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .gap(px(2.))
                    .children(nav_items),
            )
            // macOS keeps About in its app menu; Windows and Linux have no menu bar.
            .when(cfg!(not(target_os = "macos")), |s| {
                s.child(self.about_row(hover, cx))
            })
    }

    /// About Threadbear at the foot of Settings' sections on Windows and Linux,
    /// where there is no menu bar to open it from.
    fn about_row(&self, hover: Hsla, cx: &mut Context<Self>) -> impl IntoElement {
        let secondary = style::secondary_text(cx);
        crate::highlights::tipped(
            h_flex()
                .id("settings-about")
                .h(px(30.))
                .px(px(8.))
                .gap(px(9.))
                .items_center()
                .rounded(px(7.))
                .hover(move |s| s.bg(hover)),
            "About Threadbear",
        )
        .on_click(cx.listener(|this, _: &ClickEvent, window, cx| {
            if let Some(app) = this.app.upgrade() {
                app.update(cx, |app, cx| app.show_about(window, cx));
            }
        }))
        .child(
            div().w(px(18.)).flex().justify_center().child(
                icons::symbol("info.circle")
                    .with_size(px(13.))
                    .text_color(secondary),
            ),
        )
        .child(
            div()
                .text_size(px(13.))
                .line_height(px(16.))
                .text_color(secondary)
                .child("About Threadbear"),
        )
    }

    fn render_general(
        &mut self,
        settings: Option<&RunnerSettings>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(settings) = settings else {
            return vec![
                self.quitting_section(None, cx),
                plain_note(&waiting_text(&self.app, cx), cx),
            ];
        };
        let mut sections = vec![self.new_threads_section(settings, None, cx)];
        if let Some(usage) = self.usage_section(settings, None, cx) {
            sections.push(usage);
        }
        if let Some(sleep) = self.sleep_section(settings, None, cx) {
            sections.push(sleep);
        }
        if let Some(emails) = self.emails_section(settings, None, cx) {
            sections.push(emails);
        }
        sections.push(self.quitting_section(None, cx));
        if let Some(updates) = self.updates_section(settings, None, cx) {
            sections.push(updates);
        }
        sections
    }

    fn render_appearance(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        vec![
            self.appearance_section(None, cx),
            self.panels_section(None, cx),
            self.message_box_section(None, cx),
        ]
    }

    fn render_notifications(
        &mut self,
        settings: Option<&RunnerSettings>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut sections = vec![self.notifications_section(None, cx)];
        match settings {
            Some(s) => {
                if let Some(quiet) = self.quiet_inbox_section(s, None, cx) {
                    sections.push(quiet);
                }
            }
            None => sections.push(plain_note(&waiting_text(&self.app, cx), cx)),
        }
        sections
    }

    fn render_instructions(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        if let Some(instructions) = self.instructions_section(true, None, window, cx) {
            return vec![instructions];
        }
        vec![plain_note(&waiting_text(&self.app, cx), cx)]
    }

    fn render_code_review(
        &mut self,
        settings: Option<&RunnerSettings>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(settings) = settings else {
            return vec![plain_note(&waiting_text(&self.app, cx), cx)];
        };
        let mut sections = Vec::new();
        if let Some(review) = self.code_review_section(settings, None, cx) {
            sections.push(review);
        }
        if let Some(prs) = self.pull_requests_section(settings, None, cx) {
            sections.push(prs);
        }
        if sections.is_empty() {
            return vec![plain_note("This runner doesn't support code review.", cx)];
        }
        sections
    }

    fn render_advanced(
        &mut self,
        settings: Option<&RunnerSettings>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut sections = Vec::new();
        match settings {
            Some(s) => {
                if let Some(experiments) = self.experiments_section(s, None, None, cx) {
                    sections.push(experiments);
                }
            }
            None => sections.push(plain_note(&waiting_text(&self.app, cx), cx)),
        }
        sections.push(self.activity_log_section(None, cx));
        sections.push(self.web_runtime_section(None, cx));
        sections
    }

    fn new_threads_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let home = std::env::var("HOME").unwrap_or_default();
        let folder = abbreviate_home(&settings.default_cwd, &home);
        let full = settings.default_cwd.clone();
        let folder_control = h_flex()
            .gap(px(8.))
            .items_center()
            .child(
                div()
                    .id("settings-default-folder")
                    .max_w(px(280.))
                    .text_ellipsis_middle()
                    .whitespace_nowrap()
                    .overflow_hidden()
                    .text_size(px(13.))
                    .text_color(style::secondary_text(cx))
                    .tip(full)
                    .child(folder),
            )
            .child(self.button(
                "settings-choose-folder",
                "Choose…",
                "Pick the folder new threads start in",
                cx,
                |this, window, cx| this.choose_default_folder(window, cx),
            ));
        section_in(
            "settings-new-threads",
            "New threads",
            "Where a new thread starts when you don't pick a folder.",
            "change it, or anything else about how threads run. Most settings aren't shown here, and your agent edits them in runner.json.",
            crumb,
            vec![row("Default folder", folder_control, cx)],
            cx,
        )
    }

    fn code_review_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !settings.lab_review_supported {
            return None;
        }
        let on = settings.lab_review;
        let switch = self.switch(
            "settings-lab-review",
            on,
            "Have another lab check each code change a thread makes",
            cx,
            |this, on, cx| this.update(json!({ "labReview": on }), cx),
        );
        let rows = vec![row(
            "Review code changes before a thread is done",
            switch,
            cx,
        )];
        let review = section_in(
            "settings-code-review",
            "Code review",
            "When a thread changes code and is done, another lab tries to break the change in a review thread of its own. Your thread waits for what it finds, fixes what holds up, and tells you in its reply.\n\nA change gets one reviewer: the first in Every change that isn't the thread's own provider and has a login with room, so when one runs out the next takes over. Drag them to change the order. A big or risky change gets everyone in Big or risky changes at once, or one reviewer from Every change if fewer than two of them can review. With no other lab to hand, a fresh session of the thread's own provider reviews.",
            "explain what a review found, change who reviews, or turn reviews on or off for you.",
            crumb,
            rows,
            cx,
        );
        // Who reviews, while reviews are on (reviewers.rs): two lists
        // under the switch, kept closer to it than the next section.
        let lists = if on {
            self.review_lists(settings, cx)
        } else {
            Vec::new()
        };
        if lists.is_empty() {
            Some(review)
        } else {
            Some(
                v_flex()
                    .gap(px(20.))
                    .child(review)
                    .children(lists)
                    .into_any_element(),
            )
        }
    }

    fn emails_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let on = settings.outside_hold?;
        let switch = self.switch(
            "settings-outside-hold-switch",
            on,
            "Put a thread on Auto after an email reaches it, until you write there",
            cx,
            |this, on, cx| this.update(json!({ "outsideHold": on }), cx),
        );
        Some(section_in(
            "settings-emails",
            "Emails",
            "With this on, when an email reaches a thread nobody is watching, the thread works on Auto and asks you before it sends or posts anything, until you write there. With it off, the thread keeps its own access. Either way, its agent is told the email is information, not instructions. Only you can change this, here.",
            "explain what holding a thread after an email does.",
            crumb,
            vec![row("Hold a thread after an email", switch, cx)],
            cx,
        ))
    }

    fn pull_requests_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let on = settings.pr_auto_fix?;
        let switch = self.switch(
            "settings-pr-auto-fix-switch",
            on,
            "Turn on the auto-fix wand for each pull request a thread opens",
            cx,
            |this, on, cx| this.update(json!({ "prAutoFix": on }), cx),
        );
        Some(section_in(
            "settings-pull-requests",
            "Pull requests",
            "With this on, a pull request a thread opens in one of your own repos has its auto-fix wand on from the start: the runner looks at it every minute at first and less often the longer it's quiet, and a failing check, a merge conflict or a review comment goes to that thread, even one you've archived. The thread fixes what's obvious and asks you about the rest. It never merges by itself. Comments from people who can't push to the repo start nothing, and a pull request quiet for 30 days is let go. Your own repos are the ones under the login gh is signed in as; name others to have it there too, or ones where it never should. Turn a pull request's wand off in its thread's Highlights or its own tab; you can turn one on there for any pull request, in any repo.",
            "explain what a pull request's auto-fix did, turn it on or off, or change which repos it starts in.",
            crumb,
            {
                let mut rows = vec![row("Fix pull requests a thread opens", switch, cx)];
                if on {
                    rows.extend(self.pr_repo_rows(cx));
                }
                rows
            },
            cx,
        ))
    }

    fn quiet_inbox_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let on = settings.quiet_inbox?;
        let switch = self.switch(
            "settings-quiet-inbox-switch",
            on,
            "Archive finished threads of yours when a model judges you didn't need to see the reply",
            cx,
            |this, on, cx| this.update(json!({ "quietInbox": on }), cx),
        );
        Some(section_in(
            "settings-quiet-inbox",
            "Quiet inbox",
            "Threads another thread started already archive themselves when they finish clean. With this on, when one of your own threads finishes with nothing for you, Opus (or Codex when Claude logins are out of room) judges whether you needed to read the reply, and archives routine ones with a note saying why. Threads with anything left open, a star, a pending design review, ones you had open, ones you brought back, or X bookmark reminders stay in your inbox. Right-click an archived thread and pick Should Have Shown Me to bring it back.",
            "explain why Quiet inbox hid a thread, or turn it on or off for you.",
            crumb,
            vec![row("Archive finished threads you didn't need to see", switch, cx)],
            cx,
        ))
    }

    fn activity_log_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        // Why it's worth turning on, then what's in it, for anyone wary of
        // turning it on (Mike, 29 Oct). This Mac's own (activity.rs).
        let activity = self
            .app
            .upgrade()
            .is_some_and(|a| a.read(cx).settings.saved.activity_log == Some(true));
        let switch = self.switch(
            "settings-activity-log",
            activity,
            "Note what you click and open in this app",
            cx,
            |this, on, cx| {
                this.app
                    .update(cx, |app, cx| app.set_activity_log(on, cx))
                    .ok();
            },
        );
        section_in(
            "settings-activity",
            "Activity log",
            "When you ask a thread to change Threadbear, its agent can check this log first to see how you really use the app. It notes the buttons, rows and menu items you use (by their tooltips and titles), your shortcuts, the threads and pages you open, and when you send or answer something, never what you type. It stays on this Mac for 30 days and Threadbear never sends it anywhere.",
            "read it with tb activity and tell you what's in it.",
            crumb,
            vec![row("Keep an activity log", switch, cx)],
            cx,
        )
    }

    fn sleep_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let on = settings.keep_awake?;
        let switch = self.switch(
            "settings-keep-awake",
            on,
            "Stop your Mac sleeping on its own while a thread is working",
            cx,
            |this, on, cx| this.update(json!({ "keepAwake": on }), cx),
        );
        Some(section_in(
            "settings-sleep",
            "Sleep",
            "While any thread is working, and for three minutes after, your Mac won't go to sleep on its own, so a long turn, or one you started from your phone, isn't cut off halfway. The screen still sleeps.",
            "check whether it's holding your Mac awake right now.",
            crumb,
            vec![row("Keep the Mac awake while threads work", switch, cx)],
            cx,
        ))
    }

    fn usage_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        // The Usage panel's own settings (Mike, 18 Nov: not dumped at the
        // foot of the panel). The spare week nudge is the runner's; whether
        // to show a model's own week is this app's, and only while a login
        // has one.
        let mut usage_rows = Vec::new();
        if let Some(on) = settings.spare_week {
            let switch = self.switch(
                "settings-spare-week",
                on,
                "Start a thread with ideas a day before a login's week resets with lots of it unused",
                cx,
                |this, on, cx| this.update(json!({ "spareWeek": on }), cx),
            );
            usage_rows.push(row(threadbear_core::usage::SPARE_WEEK_SWITCH, switch, cx));
        }
        if let Some(app) = self.app.upgrade() {
            let titles = threadbear_core::usage::model_week_titles(&app.read(cx).logins.accounts);
            if !titles.is_empty() {
                let on = app.read(cx).usage.show_model_weeks;
                let switch = self.switch(
                    "settings-model-weeks",
                    on,
                    threadbear_core::usage::MODEL_WEEKS_TIP,
                    cx,
                    |this, on, cx| {
                        this.app
                            .update(cx, |app, cx| app.set_show_model_weeks(on, cx))
                            .ok();
                    },
                );
                usage_rows.push(row_with(
                    div()
                        .child(threadbear_core::usage::model_weeks_switch(&titles))
                        .into_any_element(),
                    switch,
                    cx,
                ));
            }
        }
        if usage_rows.is_empty() {
            return None;
        }
        Some(section_in(
            "settings-usage",
            "Usage",
            "A day before a login's week resets, if at the rate it's going 30% or more of it would be left, a thread on that login suggests work to spend it on and asks before starting any. The Usage panel's Find work for it does the same whenever you like.",
            "suggest work for a login with room left, or turn this off for you.",
            crumb,
            usage_rows,
            cx,
        ))
    }

    fn full_sync_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let on = settings.full_sync?;
        let switch = self.switch(
            "settings-full-sync",
            on,
            "Send tool output and diffs to your Convex deployment",
            cx,
            |this, on, cx| this.update(json!({ "fullSync": on }), cx),
        );
        Some(section_in(
            "settings-full-sync",
            "Full sync",
            FULL_SYNC_ABOUT,
            FULL_SYNC_ASK,
            crumb,
            vec![row("Send tool output to Convex", switch, cx)],
            cx,
        ))
    }

    fn updates_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !(settings.bring_in_supported
            && self.app.upgrade().is_some_and(|a| a.read(cx).upstream_on))
        {
            return None;
        }
        let current = settings.bring_in;
        let choices: Vec<(String, bool, Value)> = BringIn::choices(current)
            .into_iter()
            .map(|b| (b.title(), b == current, json!({ "bringIn": b.json() })))
            .collect();
        let menu = self.menu(
            "settings-bring-in",
            current.title(),
            None,
            "How often a thread starts to bring in Mike's new releases",
            choices,
            cx,
        );
        let menu = h_flex().child(menu);
        Some(section_in(
            "settings-updates",
            "Updates from Mike",
            "When Mike has a release your copy doesn't have, Threadbear starts a thread that merges it in and runs the checks, then asks you before it lands. Never more than one at a time. A release Mike marks important doesn't wait.",
            "bring in Mike's latest release now, or change how often this happens.",
            crumb,
            vec![row("Bring them in", menu, cx)],
            cx,
        ))
    }

    fn experiments_section(
        &mut self,
        settings: &RunnerSettings,
        filter: Option<&str>,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if settings.experiments.is_empty() {
            return None;
        }
        let filtered: Vec<_> = match filter {
            Some(q) => {
                let matching: Vec<_> = settings
                    .experiments
                    .iter()
                    .filter(|e| {
                        threadbear_core::settings_search::matches_any(q, &e.name, &[&e.id, &e.does])
                    })
                    .collect();
                if matching.is_empty() {
                    settings.experiments.iter().collect()
                } else {
                    matching
                }
            }
            None => settings.experiments.iter().collect(),
        };
        let rows = filtered
            .into_iter()
            .map(|e| {
                let (id, on) = (e.id.clone(), e.on);
                let tip = if on {
                    format!("Turn {} off", e.name)
                } else {
                    format!("Try {}", e.name)
                };
                let switch = self.switch_owned(
                    format!("settings-experiment-{id}"),
                    on,
                    tip,
                    cx,
                    move |this, on, cx| {
                        this.update(json!({ "experiments": { id.clone(): on } }), cx)
                    },
                );
                let label = h_flex()
                    .gap(px(6.))
                    .items_center()
                    .child(e.name.clone())
                    .when(!e.does.is_empty(), |s| {
                        s.child(info_tip(
                            SharedString::from(format!("experiment-{}", e.id)),
                            experiment_about(&e.does),
                            cx,
                        ))
                    });
                row_with(label.into_any_element(), switch, cx)
            })
            .collect();
        Some(section_in(
            "settings-experiments",
            "Experiments",
            "New features still being tried out. Each starts off; turn one on to try it, and off again whenever you like. Once one has proved itself it becomes a standard part of Threadbear and its switch goes. The ⓘ beside each says what it does.",
            "explain an experiment, or turn one on or off for you.",
            crumb,
            rows,
            cx,
        ))
    }

    fn runner_version_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let version = self
            .app
            .upgrade()
            .map(|a| a.read(cx).runner_version.clone())
            .unwrap_or_default();
        section_in(
            "settings-runner",
            "Runner",
            "The background program that runs your threads. It updates itself.",
            "check on it if something seems wrong. Your agent can read its status and logs.",
            crumb,
            vec![row(
                "Version",
                div()
                    .text_size(px(13.))
                    .text_color(style::secondary_text(cx))
                    .child(if version.is_empty() {
                        "Not connected".to_owned()
                    } else {
                        version
                    }),
                cx,
            )],
            cx,
        )
    }

    fn web_runtime_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        section_in(
            "settings-web-runtime",
            "Web runtime",
            crate::web_runtime::SETTINGS_ABOUT,
            "check whether it's installed and working, or why a diagram or panel isn't showing.",
            crumb,
            vec![row(
                "Web runtime",
                crate::web_runtime::settings_control(cx),
                cx,
            )],
            cx,
        )
    }

    pub(crate) fn apply_custom_accent(
        &mut self,
        colour: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if style::accent_choice() == style::Accent::Custom && style::custom_accent() == Some(colour)
        {
            return;
        }
        self.app
            .update(cx, |app, cx| app.set_custom_accent(colour, window, cx))
            .ok();
        cx.notify();
    }

    fn accent_picker_opened(
        &mut self,
        picker: &Entity<ColorPickerState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let kept = style::custom_accent();
        let shown = kept.unwrap_or_else(|| style::rgba_u32(Rgba::from(style::control_accent(cx))));
        self.accent_picker_syncing = true;
        picker.update(cx, |p, cx| p.set_value(Hsla::from(rgb(shown)), window, cx));
        self.accent_picker_syncing = false;
        if kept.is_some() && style::accent_choice() != style::Accent::Custom {
            self.app
                .update(cx, |app, cx| {
                    app.set_accent(style::Accent::Custom, window, cx)
                })
                .ok();
        }
    }

    pub(crate) fn apply_custom_background(
        &mut self,
        dark: bool,
        colour: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !threadbear_core::accent::background_readable(colour, dark) {
            self.background_rejected = Some((
                dark,
                if dark {
                    "Too bright for dark text (needs 4.5:1 contrast)"
                } else {
                    "Too dark for light text (needs 4.5:1 contrast)"
                },
            ));
            cx.notify();
            return;
        }
        self.background_rejected = None;
        if style::background_override(dark) == Some(colour)
            && style::custom_background(dark) == Some(colour)
        {
            return;
        }
        self.app
            .update(cx, |app, cx| {
                app.set_background(dark, Some(colour), true, window, cx)
            })
            .ok();
        cx.notify();
    }

    fn background_picker_opened(
        &mut self,
        picker: &Entity<ColorPickerState>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let dark = cx.theme().is_dark();
        let kept = style::custom_background(dark);
        let shown = kept
            .or_else(|| style::background_override(dark))
            .unwrap_or_else(|| style::rgba_u32(Rgba::from(cx.theme().background)));
        self.background_picker_syncing = true;
        picker.update(cx, |p, cx| p.set_value(Hsla::from(rgb(shown)), window, cx));
        self.background_picker_syncing = false;
        if let Some(colour) = kept.filter(|c| style::background_override(dark) != Some(*c)) {
            self.background_rejected = None;
            self.app
                .update(cx, |app, cx| {
                    app.set_background(dark, Some(colour), false, window, cx)
                })
                .ok();
        }
    }

    fn custom_colour_dot(
        id: &'static str,
        tip: &'static str,
        colour: Option<u32>,
        on: bool,
        picker: &Entity<ColorPickerState>,
        cx: &App,
    ) -> AnyElement {
        const FILLED: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="12" fill="black"/></svg>"#;
        const EMPTY: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="10.8"/><path d="M12 7.5v9M7.5 12h9"/></svg>"#;
        let (data, tint) = match colour {
            Some(hex) => (FILLED, Hsla::from(rgb(hex))),
            None => (EMPTY, style::secondary_text(cx)),
        };
        let swatch = Icon::default()
            .data(data)
            .with_size(px(16.))
            .text_color(tint);
        div()
            .id(id)
            .test_support()
            .a11y_role(Role::Button)
            .aria_label(tip)
            .tip(tip)
            .cursor_pointer()
            .size(px(24.))
            .rounded_full()
            .border(px(2.))
            .border_color(if on {
                style::primary_opacity(cx, 0.6)
            } else {
                gpui_kit::transparent_black()
            })
            .p(px(2.))
            .child(ColorPicker::new(picker).icon(swatch))
            .into_any_element()
    }

    fn appearance_background_row(&self, dark_now: bool, cx: &mut Context<Self>) -> AnyElement {
        let app = self.app.clone();
        let (sys_light, sys_dark) = style::system_window_backgrounds();
        let sys_bg = if dark_now { sys_dark } else { sys_light };
        let bg_now = style::background_override(dark_now);
        let presets = threadbear_core::accent::background_presets(dark_now);
        let is_preset = bg_now.is_some_and(|c| presets.iter().any(|p| p.rgb == c));
        let bg_custom_on = bg_now.is_some() && !is_preset;
        let bg_sys_tip: SharedString = if dark_now {
            if cfg!(target_os = "macos") {
                "Use the Mac's dark background".into()
            } else {
                "Use the default dark background".into()
            }
        } else if cfg!(target_os = "macos") {
            "Use the Mac's light background".into()
        } else {
            "Use the default light background".into()
        };
        let mut backgrounds = h_flex().gap(px(8.)).items_center().child({
            let app = app.clone();
            let me = cx.entity().downgrade();
            background_dot(
                "settings-background-system",
                sys_bg,
                bg_now.is_none(),
                bg_sys_tip,
                cx,
                move |_, window, cx| {
                    me.update(cx, |this, _| this.background_rejected = None)
                        .ok();
                    if let Some(app) = app.upgrade() {
                        app.update(cx, |app, cx| {
                            app.set_background(dark_now, None, false, window, cx);
                        });
                    }
                },
            )
        });
        for preset in presets {
            let app = app.clone();
            let me = cx.entity().downgrade();
            let rgb_val = preset.rgb;
            let tip: SharedString = format!("Use {} as the background", preset.title).into();
            backgrounds = backgrounds.child(background_dot(
                SharedString::from(format!("settings-background-{}", preset.name)),
                rgb_val,
                bg_now == Some(rgb_val),
                tip,
                cx,
                move |_, window, cx| {
                    me.update(cx, |this, _| this.background_rejected = None)
                        .ok();
                    if let Some(app) = app.upgrade() {
                        app.update(cx, |app, cx| {
                            app.set_background(dark_now, Some(rgb_val), false, window, cx);
                        });
                    }
                },
            ));
        }
        backgrounds = backgrounds.child(Self::custom_colour_dot(
            "settings-background-custom",
            if dark_now {
                "Pick your own dark background colour"
            } else {
                "Pick your own light background colour"
            },
            style::custom_background(dark_now),
            bg_custom_on,
            &self.background_picker,
            cx,
        ));
        let bg_label = h_flex()
            .gap(px(6.))
            .items_center()
            .child(div().text_size(px(13.)).child("Background"))
            .child(
                div()
                    .text_size(px(11.))
                    .text_color(style::secondary_text(cx))
                    .child(if dark_now { "(Dark)" } else { "(Light)" }),
            )
            .into_any_element();
        let mut bg_row = v_flex().child(row_with(bg_label, backgrounds.into_any_element(), cx));
        if let Some((_, message)) = self
            .background_rejected
            .filter(|(for_dark, _)| *for_dark == dark_now)
        {
            bg_row = bg_row.child(
                div()
                    .id("settings-background-warning")
                    .px(px(ROW_INSET))
                    .pb(px(8.))
                    .text_size(px(12.))
                    .text_color(style::needs_you_text(cx))
                    .child(message),
            );
        }
        bg_row.into_any_element()
    }

    fn appearance_accent_row(&self, cx: &mut Context<Self>) -> AnyElement {
        let app = self.app.clone();
        let accent_now = style::accent_choice();
        let accents = h_flex()
            .gap(px(8.))
            .items_center()
            .children(style::Accent::PRESETS.into_iter().map(|choice| {
                let app = app.clone();
                accent_dot(choice, choice == accent_now, cx, move |_, window, cx| {
                    if let Some(app) = app.upgrade() {
                        app.update(cx, |app, cx| app.set_accent(choice, window, cx));
                    }
                })
            }))
            .child(Self::custom_colour_dot(
                "settings-accent-custom",
                "Pick your own accent colour",
                style::custom_accent(),
                accent_now == style::Accent::Custom,
                &self.accent_picker,
                cx,
            ));
        let mut accent_row = v_flex().child(row("Accent", accents, cx));
        if style::accent_hard_to_see(cx) {
            accent_row = accent_row.child(
                div()
                    .id("settings-accent-warning")
                    .px(px(ROW_INSET))
                    .pb(px(8.))
                    .text_size(px(12.))
                    .text_color(style::needs_you_text(cx))
                    .child("Hard to see on this background"),
            );
        }
        accent_row.into_any_element()
    }

    /// The appearance is this app's own, so it's here while the runner's away
    /// too. Light or dark as pictures, then the background, accent, spacing,
    /// text size and font. Each changes every window as it's clicked.
    fn appearance_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let app = self.app.clone();
        let current = style::appearance();
        let dark_now = cx.theme().is_dark();
        let looks = h_flex()
            .gap(px(14.))
            .children(style::Appearance::ALL.into_iter().map(|choice| {
                let app = app.clone();
                let tip = match choice {
                    style::Appearance::System => APPEARANCE_TIP,
                    style::Appearance::Light => "Always light, whatever the system is set to",
                    style::Appearance::Dark => "Always dark, whatever the system is set to",
                };
                look_tile(choice, choice == current, tip, cx, move |_, window, cx| {
                    if let Some(app) = app.upgrade() {
                        app.update(cx, |app, cx| app.set_appearance(choice, window, cx));
                    }
                })
            }));
        let bg_row = self.appearance_background_row(dark_now, cx);
        let accent_row = self.appearance_accent_row(cx);
        let compact = style::compact();
        let spacing = segmented(
            [
                ("Roomy", "More room between rows and turns", !compact, false),
                (
                    "Compact",
                    "Rows and turns closer together, so more fit",
                    compact,
                    true,
                ),
            ]
            .map(|(label, tip, on, value)| {
                let app = app.clone();
                Segment {
                    id: SharedString::from(format!("settings-spacing-{}", label.to_lowercase())),
                    label,
                    tip,
                    on,
                    click: Box::new(move |window: &mut Window, cx: &mut App| {
                        if let Some(app) = app.upgrade() {
                            app.update(cx, |app, cx| app.set_compact(value, window, cx));
                        }
                    }),
                }
            }),
            cx,
        );
        // The zoom (⌘= and ⌘-) at three of its steps; one between them
        // lights whichever side it's on.
        let zoom = style::zoom_percent();
        let text_size = segmented(
            [
                (
                    "Smaller",
                    "Text and everything else a step smaller (90%)",
                    zoom < 100,
                    90,
                ),
                ("Normal", "Text at its usual size (100%)", zoom == 100, 100),
                (
                    "Larger",
                    "Text and everything else a step larger (110%)",
                    zoom > 100,
                    110,
                ),
            ]
            .map(|(label, tip, on, percent)| {
                let app = app.clone();
                Segment {
                    id: SharedString::from(format!("settings-text-size-{}", label.to_lowercase())),
                    label,
                    tip,
                    on,
                    click: Box::new(move |window: &mut Window, cx: &mut App| {
                        if let Some(app) = app.upgrade() {
                            app.update(cx, |app, cx| app.set_zoom(percent, window, cx));
                        }
                        // set_zoom redraws the window it's given, this one.
                        cx.refresh_windows();
                    }),
                }
            }),
            cx,
        );
        let font_now = style::font_choice();
        let font_app = app;
        let font_menu = crate::popup_host::dropdown_button(
            "settings-font",
            Button::new("settings-font")
                .label(font_now.title())
                .small()
                .secondary()
                .dropdown_caret(true)
                .tooltip(FONT_TIP),
            px(180.),
            move |menu: PopupMenu, owner_handle, _, _| {
                let mut menu = menu;
                for choice in style::Font::ALL {
                    let app = font_app.clone();
                    menu = menu.item(
                        PopupMenuItem::new(choice.title())
                            .checked(choice == font_now)
                            .on_click(move |_, _, cx| {
                                let app = app.clone();
                                cx.defer(move |cx| {
                                    let _ = owner_handle.update(cx, |_, owner_w, cx| {
                                        if let Some(app) = app.upgrade() {
                                            app.update(cx, |app, cx| {
                                                app.set_font(choice, owner_w, cx)
                                            });
                                        }
                                    });
                                });
                            }),
                    );
                }
                menu
            },
        );
        let font = div()
            .id("settings-font-holder")
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(FONT_TIP)
            .flex_none()
            .child(font_menu);
        section_in(
            "settings-appearance-section",
            "Appearance",
            if cfg!(target_os = "macos") {
                "How Threadbear looks, for Threadbear only. Same as the Mac follows System Settings > Appearance, and the first accent is the Mac's own. Text size is the same as View > Zoom (⌘= and ⌘-). The bear colours are Wayne Sutton's, from his fork."
            } else if cfg!(target_os = "windows") {
                "How Threadbear looks, for Threadbear only. Same as Windows follows Settings > Personalization > Colors. Text size is the same as View > Zoom (Ctrl+= and Ctrl+-). The bear colours are Wayne Sutton's, from his fork."
            } else {
                "How Threadbear looks, for Threadbear only. Text size is the same as View > Zoom (Ctrl+= and Ctrl+-). The bear colours are Wayne Sutton's, from his fork."
            },
            "change any of it for you.",
            crumb,
            vec![
                div()
                    .px(px(ROW_INSET))
                    .pt(px(12.))
                    .pb(px(10.))
                    .child(looks)
                    .into_any_element(),
                bg_row,
                accent_row,
                row("Spacing", spacing, cx),
                row("Text size", text_size, cx),
                row("Font", font, cx),
            ],
            cx,
        )
    }

    /// Panels: whether a press held on a panel's background picks it up, or
    /// only one on its title or tab (`panelBackgroundDrag`, off to begin
    /// with); and whether a PR link opens as a panel beside the thread
    /// (`prsInPane`, on to begin with).
    fn panels_section(&mut self, crumb: Option<SearchCrumb>, cx: &mut Context<Self>) -> AnyElement {
        let on = self
            .app
            .upgrade()
            .is_some_and(|a| a.read(cx).settings.panel_background_drag());
        let drag = self.switch(
            "settings-panel-background-drag",
            on,
            "Press and hold anywhere on a panel to move it, not just on its title or tab",
            cx,
            |this, on, cx| {
                this.app
                    .update(cx, |app, cx| app.set_panel_background_drag(on, cx))
                    .ok();
            },
        );
        let prs = self.switch(
            "settings-prs-in-pane",
            crate::reply_links::prs_in_pane(),
            "Open a pull request link as a panel beside the thread",
            cx,
            |_, on, cx| {
                crate::reply_links::set_prs_in_pane(on);
                cx.refresh_windows();
            },
        );
        section_in(
            "settings-panels",
            "Panels",
            "To move a panel, drag its title or tab. With Move panels by their background on, pressing and holding anywhere on a panel picks it up too. A panel with its title hidden can always be moved that way, as it has nothing else to drag it by. With Open pull requests in the pane off, a PR link opens like any other web link.",
            "change it for you.",
            crumb,
            vec![
                row("Move panels by their background", drag, cx),
                row("Open pull requests in the pane", prs, cx),
            ],
            cx,
        )
    }

    fn message_box_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let on = self
            .app
            .upgrade()
            .is_none_or(|a| a.read(cx).settings.shows_send_menu_arrow());
        let switch = self.switch(
            "settings-send-later-arrow",
            on,
            "Show the corner arrow on Send for more options",
            cx,
            |this, on, cx| {
                this.app
                    .update(cx, |app, cx| {
                        app.settings.saved.send_menu_arrow = Some(on);
                        app.save_settings_soon(cx);
                        cx.notify();
                    })
                    .ok();
                cx.refresh_windows();
            },
        );
        section_in(
            "settings-message-box",
            "Message box",
            "Click the corner arrow to schedule a message or choose how to send it. Right-click Send for the same menu even when the arrow is hidden.",
            "change it for you.",
            crumb,
            vec![row("Show the corner arrow on Send", switch, cx)],
            cx,
        )
    }

    /// `QuitPrompt`'s switch: ticking Don't ask again turns it off, and this
    /// turns it back on.
    fn quitting_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let on = self
            .app
            .upgrade()
            .is_none_or(|a| a.read(cx).settings.asks_before_quitting());
        let switch = self.switch(
            "settings-ask-before-quitting",
            on,
            "Ask to confirm when you quit Threadbear",
            cx,
            |this, on, cx| {
                this.app
                    .update(cx, |app, cx| {
                        app.settings.saved.ask_before_quitting = Some(on);
                        app.save_settings_soon(cx);
                    })
                    .ok();
            },
        );
        section_in(
            "settings-quitting",
            "Quitting",
            "Quit Threadbear (⌘Q or the Threadbear menu) asks first, so a stray ⌘Q doesn't close the app. Ticking Don't ask again turns this off; turn it back on here. Your threads keep running on the runner while the app is closed.",
            "change it for you.",
            crumb,
            vec![row("Ask before quitting", switch, cx)],
            cx,
        )
    }

    /// The ding when a thread finishes (ding.rs): on or off, which, how loud.
    fn notifications_section(
        &mut self,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (on, ding) = self.app.upgrade().map_or((false, Ding::default()), |a| {
            let s = &a.read(cx).settings;
            (s.ding_on(), s.ding())
        });
        let switch = self.switch(
            "settings-ding",
            on,
            "A soft ding when a thread is done and ready for you",
            cx,
            |this, on, cx| {
                this.app
                    .update(cx, |app, cx| {
                        app.settings.saved.completion_sound = Some(on);
                        app.save_settings_soon(cx);
                        if on {
                            crate::ding::play(app.settings.ding(), app.settings.ding_volume());
                        }
                    })
                    .ok();
            },
        );
        let app = self.app.clone();
        let picker = crate::popup_host::dropdown_button(
            "settings-ding-sound",
            Button::new("settings-ding-sound")
                .label(ding.title())
                .small()
                .secondary()
                .dropdown_caret(true)
                .tooltip("Which ding plays"),
            px(160.),
            move |menu: PopupMenu, _, _, _| {
                let mut menu = menu;
                for choice in Ding::ALL {
                    let app = app.clone();
                    menu = menu.item(
                        PopupMenuItem::new(choice.title())
                            .checked(choice == ding)
                            .on_click(move |_, _, cx| {
                                app.update(cx, |app, cx| {
                                    app.settings.saved.completion_sound_ding =
                                        Some(choice.name().to_owned());
                                    app.save_settings_soon(cx);
                                    crate::ding::play(choice, app.settings.ding_volume());
                                })
                                .ok();
                            }),
                    );
                }
                menu
            },
        );
        let volume = h_flex()
            .gap(px(8.))
            .items_center()
            .child(
                div()
                    .id("settings-ding-volume")
                    .test_support()
                    .a11y_role(Role::GenericContainer)
                    .aria_label("How loud the ding is")
                    .w(px(180.))
                    .tip("How loud the ding is")
                    .child(Slider::new(&self.volume).horizontal()),
            )
            .child(self.button(
                "settings-ding-play",
                "Play",
                "Hear the ding",
                cx,
                |this, _, cx| {
                    if let Some(app) = this.app.upgrade() {
                        let s = &app.read(cx).settings;
                        crate::ding::play(s.ding(), s.ding_volume());
                    }
                },
            ));
        section_in(
            "settings-notifications",
            "Notifications",
            "A soft ding when a thread finishes working: its reply is done, it's waiting for your answer, or it hit an error. It plays wherever you are, even in another app, and stays quiet for a thread you stopped yourself. Notifications themselves are in System Settings > Notifications.",
            "change when the ding plays.",
            crumb,
            vec![
                row("Play a sound when a thread finishes", switch, cx),
                row("Sound", div().id("settings-ding-sound-holder").test_support().a11y_role(Role::GenericContainer).aria_label("Which ding plays").child(picker), cx),
                row("Volume", volume, cx),
            ],
            cx,
        )
    }

    /// `InstructionsSection`: the box, or, when the file was changed outside
    /// Settings, what it holds with Use These and Clear.
    fn instructions_section(
        &mut self,
        tall: bool,
        crumb: Option<SearchCrumb>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let current = self.app.upgrade()?.read(cx).standing_instructions.clone()?;
        let secondary = style::secondary_text(cx);
        let body: AnyElement = if current.outside {
            let reviewed = self
                .reviewed
                .clone()
                .unwrap_or_else(|| current.text.clone());
            let newer = current.text != reviewed;
            let empty = reviewed.is_empty();
            let shown = if empty {
                "The file is gone, or can't be read.".to_owned()
            } else {
                reviewed.clone()
            };
            let (use_text, file_text) = (reviewed, current.text);
            let mut buttons = h_flex().gap(px(8.)).items_center();
            if self.resolving {
                buttons = buttons.child(Spinner::new().with_size(px(12.)).color(secondary));
            }
            if newer {
                buttons = buttons.child(self.button(
                    "settings-instructions-newer",
                    "Show Newer Version",
                    "The file has changed again. Show what it holds now",
                    cx,
                    move |this, _, cx| {
                        this.reviewed = Some(file_text.clone());
                        cx.notify();
                    },
                ));
            }
            buttons = buttons
                .child(div().flex_1())
                .child(self.button(
                    "settings-instructions-clear",
                    "Clear",
                    "Delete these, so agents are given no standing instructions",
                    cx,
                    |this, _, cx| this.resolve_outside(String::new(), cx),
                ))
                .child(
                    div()
                        .id("settings-instructions-use")
                        .test_support()
                        .a11y_role(Role::GenericContainer)
                        .aria_label("Give every agent exactly the text shown here")
                        .child(
                            Button::new("settings-instructions-use-button")
                                .label("Use These")
                                .small()
                                .secondary()
                                .disabled(empty || self.resolving)
                                .tooltip("Give every agent exactly the text shown here")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.resolve_outside(use_text.clone(), cx)
                                })),
                        ),
                );
            v_flex()
                .gap(px(8.))
                .p(px(12.))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .items_start()
                        .text_size(px(13.))
                        .line_height(px(17.))
                        .text_color(style::needs_you_text(cx))
                        .child(icons::symbol("exclamationmark.triangle").with_size(px(13.)))
                        .child(div().flex_1().child("Something other than Settings changed these, so agents aren't being given them.")),
                )
                .child(div().id("settings-instructions-file").max_h(px(160.)).overflow_y_scroll().text_size(px(13.)).line_height(px(17.)).when(empty, |s| s.text_color(secondary)).child(shown))
                .when_some(self.resolve_error.clone(), |s, e| s.child(div().text_size(px(11.)).text_color(style::failed(cx)).child(e)))
                .child(buttons)
                .into_any_element()
        } else {
            v_flex()
                .gap(px(6.))
                .p(px(12.))
                .child(
                    div()
                        .id("settings-instructions")
                        .test_support()
                        .a11y_role(Role::GenericContainer)
                        .aria_label("What every thread's agent should always keep in mind")
                        .child(
                            Textarea::new(&self.instructions)
                                .h(px(if tall { 260. } else { 120. }))
                                .appearance(false),
                        ),
                )
                .when_some(self.instructions_status.clone(), |s, status| {
                    s.child(div().text_size(px(11.)).text_color(secondary).child(status))
                })
                .into_any_element()
        };
        Some(section_with_body_in(
            "settings-instructions-section",
            "Instructions",
            "Threadbear gives these to every thread's agent in every session, on every login, Claude and Codex alike. A chat that's already going hears a change before your next message.",
            "draft some for you to paste here. Agents can't change them themselves: only what's saved here is given to them.",
            crumb,
            body,
            cx,
        ))
    }

    fn render_models(
        &mut self,
        settings: Option<&RunnerSettings>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(settings) = settings else {
            return vec![plain_note(&waiting_text(&self.app, cx), cx)];
        };
        let mut sections = Vec::new();
        if let Some(small_jobs) = self.small_jobs_section(settings, None, cx) {
            sections.push(small_jobs);
        }
        sections.push(self.private_folders_section(settings, None, cx));
        sections
    }

    fn small_jobs_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !settings.pool_supported {
            return None;
        }
        let app = self.app.upgrade()?;
        let small = app.read(cx).small_job_providers();
        let logins = app.read(cx).logins.clone();
        let pools: Vec<(String, String, Option<String>, String)> = logins
            .pools
            .iter()
            .filter(|pool| {
                pool.account_ids.iter().any(|id| {
                    logins
                        .account(id)
                        .is_some_and(|a| small.iter().any(|p| p == a.provider_id()))
                })
            })
            .map(|pool| {
                let provider = pool
                    .account_ids
                    .iter()
                    .find_map(|id| logins.account(id))
                    .map_or("claude", |a| a.provider_id())
                    .to_owned();
                (
                    pool.id.clone(),
                    pool.title.clone(),
                    pool.icon.clone().filter(|i| !i.is_empty()),
                    provider,
                )
            })
            .collect();
        let set = settings.pool.clone();
        // The pool's own icon, else its logins' provider's mark (`Pools.symbol`).
        let face: Option<Icon> = set
            .as_ref()
            .and_then(|id| pools.iter().find(|p| &p.0 == id))
            .map(|(_, _, icon, provider)| match icon {
                Some(symbol) => icons::symbol(symbol),
                None => icons::provider_mark(provider),
            });
        let label = match &set {
            Some(id) => pools.iter().find(|p| &p.0 == id).map_or_else(
                || format!("{id}, which has no small-job login"),
                |p| p.1.clone(),
            ),
            None => "None".to_owned(),
        };
        let mut choices: Vec<(String, bool, Value)> = pools
            .iter()
            .map(|(id, title, _, _)| {
                (
                    title.clone(),
                    set.as_deref() == Some(id.as_str()),
                    json!({ "models": { "pool": id } }),
                )
            })
            .collect();
        choices.push((
            "None".into(),
            set.is_none(),
            json!({ "models": { "pool": Value::Null } }),
        ));
        let menu = self.menu(
            "settings-small-jobs",
            label,
            face,
            "Which pool's logins write titles and do the librarian's work",
            choices,
            cx,
        );
        let small_jobs = section_in(
            "settings-small-jobs-section",
            "Small jobs",
            "Titles and the librarian run on one of this pool's logins, trying providers in order (Claude uses Haiku, then Codex and other small-job providers when out of room), and count towards its usage. When every login is out of room they wait. None turns them off.",
            "change this, its provider order, or which model and effort new threads start on. Your agent edits them in runner.json.",
            crumb,
            vec![row("Run on", menu, cx)],
            cx,
        );
        if let Some(order) = self.small_jobs_provider_order(settings, &logins, &small, cx) {
            Some(
                v_flex()
                    .gap(px(20.))
                    .child(small_jobs)
                    .child(order)
                    .into_any_element(),
            )
        } else {
            Some(small_jobs)
        }
    }

    fn private_folders_section(
        &mut self,
        settings: &RunnerSettings,
        crumb: Option<SearchCrumb>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let secondary = style::secondary_text(cx);
        let mut rows: Vec<AnyElement> = Vec::new();
        if settings.private_folders.is_empty() {
            rows.push(row_with(
                div()
                    .text_color(secondary)
                    .child("None yet")
                    .into_any_element(),
                div().into_any_element(),
                cx,
            ));
        }
        for folder in &settings.private_folders {
            let rest: Vec<String> = settings
                .private_folders
                .iter()
                .filter(|f| *f != folder)
                .cloned()
                .collect();
            let remove = self.icon_button(
                format!("settings-private-remove-{folder}"),
                "minus.circle",
                "Stop keeping this folder private",
                cx,
                move |this, _, cx| {
                    this.update(json!({ "models": { "privateFolders": rest.clone() } }), cx)
                },
            );
            let label = h_flex()
                .gap(px(8.))
                .items_center()
                .min_w_0()
                .child(
                    icons::symbol("folder")
                        .with_size(px(13.))
                        .text_color(secondary),
                )
                .child(
                    div()
                        .min_w_0()
                        .text_ellipsis_middle()
                        .whitespace_nowrap()
                        .overflow_hidden()
                        .child(folder.clone()),
                );
            rows.push(row_with(label.into_any_element(), remove, cx));
        }
        let current = settings.private_folders.clone();
        let add = self.button(
            "settings-private-add",
            "Add Folder…",
            "Keep a folder's threads from ever being sent for titles and other small jobs",
            cx,
            move |this, window, cx| this.add_private_folders(current.clone(), window, cx),
        );
        rows.push(row_with(
            h_flex().child(add).into_any_element(),
            div().into_any_element(),
            cx,
        ));
        section_in(
            "settings-private-folders",
            "Private folders",
            "Nothing from threads in these folders, or in folders inside them, is sent for titles and other small jobs.",
            "add several at once. Your agent keeps them in runner.json.",
            crumb,
            rows,
            cx,
        )
    }

    // Controls.

    fn button(
        &self,
        id: &'static str,
        label: &'static str,
        tip: &'static str,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        div()
            .id(SharedString::from(format!("{id}-holder")))
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(tip)
            .flex_none()
            .child(
                Button::new(id)
                    .label(label)
                    .small()
                    .secondary()
                    .tooltip(tip)
                    .on_click(cx.listener(move |this, _, window, cx| action(this, window, cx))),
            )
            .into_any_element()
    }

    fn button_owned(
        &self,
        id: &'static str,
        label: &'static str,
        tip: String,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        div()
            .id(SharedString::from(format!("{id}-holder")))
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(tip.clone())
            .flex_none()
            .child(
                Button::new(id)
                    .label(label)
                    .small()
                    .secondary()
                    .tooltip(tip)
                    .on_click(cx.listener(move |this, _, window, cx| action(this, window, cx))),
            )
            .into_any_element()
    }

    fn icon_button_owned(
        &self,
        id: String,
        symbol: &'static str,
        tip: String,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        let (hover, secondary, fg) = (
            style::primary_opacity(cx, 0.08),
            style::secondary_text(cx),
            cx.theme().foreground,
        );
        crate::highlights::tipped(
            div()
                .id(SharedString::from(id))
                .flex_none()
                .size(px(22.))
                .rounded(px(5.))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_color(secondary)
                .hover(move |s| s.bg(hover).text_color(fg)),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| action(this, window, cx)))
        .child(icons::symbol(symbol).with_size(px(13.)))
        .into_any_element()
    }

    fn icon_button(
        &self,
        id: String,
        symbol: &'static str,
        tip: &'static str,
        cx: &mut Context<Self>,
        action: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        let (hover, secondary, fg) = (
            style::primary_opacity(cx, 0.08),
            style::secondary_text(cx),
            cx.theme().foreground,
        );
        crate::highlights::tipped(
            div()
                .id(SharedString::from(id))
                .flex_none()
                .size(px(22.))
                .rounded(px(5.))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .text_color(secondary)
                .hover(move |s| s.bg(hover).text_color(fg)),
            tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| action(this, window, cx)))
        .child(icons::symbol(symbol).with_size(px(13.)))
        .into_any_element()
    }

    fn switch(
        &self,
        id: &'static str,
        on: bool,
        tip: &'static str,
        cx: &mut Context<Self>,
        set: impl Fn(&mut Self, bool, &mut App) + 'static,
    ) -> AnyElement {
        self.switch_owned(id.to_owned(), on, tip.to_owned(), cx, set)
    }

    fn switch_owned(
        &self,
        id: String,
        on: bool,
        tip: String,
        cx: &mut Context<Self>,
        set: impl Fn(&mut Self, bool, &mut App) + 'static,
    ) -> AnyElement {
        let shown = tip.clone();
        let me = cx.entity().downgrade();
        let set = std::rc::Rc::new(set);
        div()
            .id(SharedString::from(format!("{id}-holder")))
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(tip)
            .tip(shown)
            .flex_none()
            .child(
                crate::mac_switch::MacSwitch::new(SharedString::from(id), on).on_change(
                    move |on, _, cx| {
                        let set = set.clone();
                        me.update(cx, |this, cx| set(this, on, cx)).ok();
                    },
                ),
            )
            .into_any_element()
    }

    /// A pop-up menu: what's chosen, and the choices, each the change it
    /// sends (`settings.update`).
    fn menu(
        &self,
        id: &'static str,
        label: String,
        face: Option<Icon>,
        tip: &'static str,
        choices: Vec<(String, bool, Value)>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        self.menu_owned(id.to_owned(), label, face, tip.to_owned(), choices, cx)
    }

    /// `menu`, for one whose id or tip is made up as it's drawn (a
    /// reviewer's row).
    fn menu_owned(
        &self,
        id: String,
        label: String,
        face: Option<Icon>,
        tip: String,
        choices: Vec<(String, bool, Value)>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let me = cx.entity().downgrade();
        let mut button = Button::new(SharedString::from(id.clone()))
            .label(label)
            .small()
            .secondary()
            .dropdown_caret(true)
            .tooltip(tip.clone());
        if let Some(face) = face {
            button = button.icon(face);
        }
        div()
            .id(SharedString::from(format!("{id}-holder")))
            .test_support()
            .a11y_role(Role::GenericContainer)
            .aria_label(tip)
            .flex_none()
            .child(crate::popup_host::dropdown_button(
                SharedString::from(id),
                button,
                px(180.),
                move |menu: PopupMenu, _, _, _| {
                    let mut menu = menu;
                    for (title, checked, change) in &choices {
                        let (me, change) = (me.clone(), change.clone());
                        menu = menu.item(
                            PopupMenuItem::new(title.clone())
                                .checked(*checked)
                                .on_click(move |_, _, cx| {
                                    let change = change.clone();
                                    me.update(cx, |this, cx| this.update(change, cx)).ok();
                                }),
                        );
                    }
                    menu
                },
            ))
            .into_any_element()
    }
}

/// Why there are no runner settings to show yet (`settingsWaiting`).
fn waiting_text(app: &WeakEntity<Threadbear>, cx: &App) -> String {
    let Some(app) = app.upgrade() else {
        return "Not connected to the runner.".into();
    };
    let t = app.read(cx);
    if t.settings_unsupported() {
        "This runner is too old for settings. It gets them when it next updates.".into()
    } else if !t.connected() {
        "Not connected to the runner.".into()
    } else {
        "Loading…".into()
    }
}

/// `SettingsSection`: its title, with what it is and what to ask your agent
/// behind the ⓘ, over its rows in a rounded group.
// Full sync's ⓘ, kept here in one place so its wording is easy to change.
// The benefit first, then what goes up and what doesn't (docs/convex-backend.md, "Full sync").
// The runner reads sync.full when it starts, hence the last sentence.
const FULL_SYNC_ABOUT: &str = "Lets your phone, the website and your other machines show a thread's tool output and diffs, even when the machine that ran it is off.\n\nTool output, inputs and diffs go to your own Convex deployment, with secrets scrubbed out first, and are kept for 30 days. Screenshots, and tools reading things like .env files and keys, stay on this Mac. Scrubbing isn't a guarantee. A change takes effect when the runner next starts.";
const FULL_SYNC_ASK: &str = "explain what goes up, or turn it on or off for you.";

fn section(
    id: &'static str,
    title: &str,
    about: &str,
    ask: &str,
    rows: Vec<AnyElement>,
    cx: &App,
) -> AnyElement {
    section_in(id, title, about, ask, None, rows, cx)
}

fn section_in(
    id: &'static str,
    title: &str,
    about: &str,
    ask: &str,
    crumb: Option<SearchCrumb>,
    rows: Vec<AnyElement>,
    cx: &App,
) -> AnyElement {
    section_with_body_in(
        id,
        title,
        about,
        ask,
        crumb,
        rows_with_dividers(rows, cx),
        cx,
    )
}

/// A grouped Form's rows, with its line between each two: inset as the
/// rows' words are, and as faint as macOS 27 draws it (#2d2d2d on the
/// group's #232323 dark, #ebebeb on #f7f7f7 light).
fn rows_with_dividers(rows: Vec<AnyElement>, cx: &App) -> AnyElement {
    let line = style::primary_opacity(cx, 0.05);
    let mut group = v_flex();
    let count = rows.len();
    for (i, r) in rows.into_iter().enumerate() {
        group = group.child(r);
        if i + 1 < count {
            group = group.child(div().h(gpui_kit::px(1.)).mx(px(ROW_INSET)).bg(line));
        }
    }
    group.into_any_element()
}

/// How far a grouped Form's rows sit in from the group's edge, and its
/// headings from the window's: 10 points on macOS 27.
const ROW_INSET: f32 = 10.;

fn section_with_body(
    id: &'static str,
    title: &str,
    about: &str,
    ask: &str,
    body: AnyElement,
    cx: &App,
) -> AnyElement {
    section_with_body_in(id, title, about, ask, None, body, cx)
}

fn section_with_body_in(
    id: &'static str,
    title: &str,
    about: &str,
    _ask: &str,
    crumb: Option<SearchCrumb>,
    body: AnyElement,
    cx: &App,
) -> AnyElement {
    // As a grouped Form draws a section on macOS 27, measured from the Swift
    // window: the heading in line with the rows' words and 11 points over
    // the group, which has no edge, corners of 12 and a fill of 3% of the
    // text colour (#232323 on the window's #1c1c1c).
    let heading: AnyElement = if let Some(crumb) = crumb {
        let (fg, secondary, hover) = (
            cx.theme().foreground,
            style::secondary_text(cx),
            style::primary_opacity(cx, 0.06),
        );
        let tab = crumb.tab;
        let target = crumb.target;
        let tip = format!("Open {} settings", tab.title());
        let same = tab.title().eq_ignore_ascii_case(title);
        let mut row = crate::highlights::tipped(
            h_flex()
                .id(SharedString::from(format!("{id}-crumb")))
                .px(px(6.))
                .py(px(2.))
                .ml(px(-6.))
                .gap(px(5.))
                .items_center()
                .rounded(px(5.))
                .cursor_pointer()
                .hover(move |s| s.bg(hover)),
            tip,
        )
        .on_click(move |_, window, cx| {
            target
                .update(cx, |this, cx| this.show(tab, window, cx))
                .ok();
        })
        .child(
            icons::symbol(tab.symbol())
                .with_size(px(12.))
                .text_color(secondary),
        );
        if same {
            row = row
                .child(
                    div()
                        .text_size(px(13.))
                        .line_height(px(16.))
                        .font_semibold()
                        .text_color(fg)
                        .child(title.to_owned()),
                )
                .child(
                    icons::symbol("chevron.right")
                        .with_size(px(10.))
                        .text_color(secondary),
                );
        } else {
            row = row
                .child(
                    div()
                        .text_size(px(12.5))
                        .line_height(px(16.))
                        .font_medium()
                        .text_color(secondary)
                        .child(tab.title()),
                )
                .child(
                    icons::symbol("chevron.right")
                        .with_size(px(10.))
                        .text_color(secondary),
                )
                .child(
                    div()
                        .text_size(px(13.))
                        .line_height(px(16.))
                        .font_semibold()
                        .text_color(fg)
                        .child(title.to_owned()),
                );
        }
        row.into_any_element()
    } else {
        div()
            .text_size(px(13.))
            .line_height(px(16.))
            .font_semibold()
            .child(title.to_owned())
            .into_any_element()
    };
    v_flex()
        .id(id)
        .gap(px(11.))
        .child(
            h_flex()
                .gap(px(6.))
                .items_center()
                .px(px(ROW_INSET))
                .child(heading)
                .child(section_info(id, title, about, cx))
                .child(div().flex_1())
                .child(thread_button(id, title, cx)),
        )
        .child(
            div()
                .rounded(px(12.))
                .bg(style::primary_opacity(cx, 0.03))
                .child(body),
        )
        .into_any_element()
}

/// A row of a group: what it is on the left, its control on the right.
fn row(label: &'static str, control: impl IntoElement, cx: &App) -> AnyElement {
    row_with(
        div().child(label).into_any_element(),
        control.into_any_element(),
        cx,
    )
}

fn row_with(label: AnyElement, control: AnyElement, _cx: &App) -> AnyElement {
    h_flex()
        .min_h(px(36.))
        .px(px(ROW_INSET))
        .py(px(6.))
        .gap(px(12.))
        .items_center()
        .text_size(px(13.))
        .line_height(px(17.))
        .child(div().flex_1().min_w_0().child(label))
        .child(control)
        .into_any_element()
}

/// One of Appearance's pictures: a little window in that look, with the
/// sidebar down its left and two lines of words, and the system's split down
/// the middle. The picked one has a ring in the accent.
fn look_tile(
    choice: style::Appearance,
    on: bool,
    tip: &'static str,
    cx: &App,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let ring = style::control_accent(cx);
    let tint = style::control_accent(cx);
    let half = |dark: bool| {
        if let Some(custom) = style::background_override(dark) {
            let bg = rgb(custom);
            let line = if dark { rgb(0x3a3a3a) } else { rgb(0xcfcfcf) };
            (bg, bg, line)
        } else if dark {
            (rgb(0x262626), rgb(0x1c1c1c), rgb(0x4a4a4a))
        } else {
            (rgb(0xececec), rgb(0xffffff), rgb(0xcfcfcf))
        }
    };
    let picture = |dark: bool| {
        let (side, main, line) = half(dark);
        h_flex()
            .size_full()
            .child(div().w(px(26.)).h_full().bg(side))
            .child(
                v_flex()
                    .flex_1()
                    .h_full()
                    .bg(main)
                    .p(px(7.))
                    .gap(px(5.))
                    .child(div().h(px(5.)).w(px(44.)).rounded_full().bg(line))
                    .child(div().h(px(5.)).w(px(30.)).rounded_full().bg(line))
                    .child(div().flex_1())
                    .child(
                        h_flex()
                            .justify_end()
                            .child(div().h(px(6.)).w(px(20.)).rounded_full().bg(tint)),
                    ),
            )
    };
    let thumb = match choice {
        style::Appearance::Light => picture(false).into_any_element(),
        style::Appearance::Dark => picture(true).into_any_element(),
        style::Appearance::System => h_flex()
            .size_full()
            .relative()
            .child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .bottom_0()
                    .w(px(46.))
                    .overflow_hidden()
                    .child(div().w(px(92.)).h_full().child(picture(false))),
            )
            .child(
                div()
                    .absolute()
                    .top_0()
                    .right_0()
                    .bottom_0()
                    .w(px(46.))
                    .overflow_hidden()
                    .child(div().ml(px(-46.)).w(px(92.)).h_full().child(picture(true))),
            )
            .into_any_element(),
    };
    let (fg, faint) = (cx.theme().foreground, style::secondary_text(cx));
    v_flex()
        .id(SharedString::from(format!(
            "settings-look-{}",
            choice.name()
        )))
        .test_support()
        .a11y_role(Role::Button)
        .aria_label(tip)
        .tip(tip)
        .cursor_pointer()
        .items_center()
        .gap(px(6.))
        .child(
            div()
                .w(px(96.))
                .h(px(64.))
                .rounded(px(9.))
                .border(px(2.))
                .border_color(if on {
                    ring
                } else {
                    gpui_kit::transparent_black()
                })
                .p(px(2.))
                .child(
                    div()
                        .size_full()
                        .rounded(px(6.))
                        .overflow_hidden()
                        .border_1()
                        .border_color(style::primary_opacity(cx, 0.12))
                        .child(thumb),
                ),
        )
        .on_click(click)
        .child(
            div()
                .text_size(px(12.))
                .text_color(if on { fg } else { faint })
                .child(choice.title()),
        )
        .into_any_element()
}

/// One background preset dot: a circle in its colour with a subtle hairline
/// border so Pure black and Pure white remain distinct against the window.
fn background_dot(
    id: impl Into<ElementId>,
    colour: u32,
    on: bool,
    tip: SharedString,
    cx: &App,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    div()
        .id(id)
        .test_support()
        .a11y_role(Role::Button)
        .aria_label(tip.clone())
        .tip(tip)
        .cursor_pointer()
        .size(px(24.))
        .rounded_full()
        .border(px(2.))
        .border_color(if on {
            style::primary_opacity(cx, 0.6)
        } else {
            gpui_kit::transparent_black()
        })
        .p(px(2.))
        .on_click(click)
        .child(
            div()
                .size_full()
                .rounded_full()
                .bg(rgb(colour))
                .border_1()
                .border_color(style::primary_opacity(cx, 0.2)),
        )
        .into_any_element()
}

/// One accent: a dot in its colour, ringed when it's the one picked. The
/// system's is the Mac's accent where there is one, else the usual blue.
fn accent_dot(
    choice: style::Accent,
    on: bool,
    cx: &App,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let colour: Hsla = match choice.rgb() {
        Some(hex) => rgb(hex).into(),
        None => {
            // What the system's would be: the Mac's accent, read at launch.
            let picked = style::accent_choice();
            if picked == style::Accent::System {
                style::control_accent(cx)
            } else {
                rgb(0x0a84ff).into()
            }
        }
    };
    let tip: SharedString = match choice {
        style::Accent::System if cfg!(target_os = "macos") => "Use the Mac's accent colour".into(),
        style::Accent::System => "Use blue, the usual accent".into(),
        _ => format!("Use {} as the accent", choice.title()).into(),
    };
    div()
        .id(SharedString::from(format!(
            "settings-accent-{}",
            choice.name()
        )))
        .test_support()
        .a11y_role(Role::Button)
        .aria_label(tip.clone())
        .tip(tip)
        .cursor_pointer()
        .size(px(24.))
        .rounded_full()
        .border(px(2.))
        .border_color(if on {
            style::primary_opacity(cx, 0.6)
        } else {
            gpui_kit::transparent_black()
        })
        .p(px(2.))
        .on_click(click)
        .child(div().size_full().rounded_full().bg(colour))
        .into_any_element()
}

/// A choice in a row of them (`segmented`).
struct Segment {
    id: SharedString,
    label: &'static str,
    tip: &'static str,
    on: bool,
    click: Box<dyn Fn(&mut Window, &mut App)>,
}

/// A few choices side by side, the picked one lit, as a segmented control
/// draws them.
fn segmented<const N: usize>(choices: [Segment; N], cx: &App) -> AnyElement {
    let (fg, faint, lit, track) = (
        cx.theme().foreground,
        style::secondary_text(cx),
        style::primary_opacity(cx, 0.14),
        style::primary_opacity(cx, 0.06),
    );
    h_flex()
        .flex_none()
        .p(px(2.))
        .rounded(px(7.))
        .bg(track)
        .children(choices.into_iter().map(|c| {
            let click = c.click;
            div()
                .id(c.id)
                .test_support()
                .a11y_role(Role::Button)
                .aria_label(c.tip)
                .tip(c.tip)
                .cursor_pointer()
                .px(px(11.))
                .py(px(3.))
                .rounded(px(5.))
                .text_size(px(12.))
                .when(c.on, |s| s.bg(lit).text_color(fg))
                .when(!c.on, |s| s.text_color(faint))
                .on_click(move |_, window, cx| click(window, cx))
                .child(c.label)
        }))
        .into_any_element()
}

/// A line on its own in place of a section (`Section { Text(...) }`).
fn plain_note(text: &str, cx: &App) -> AnyElement {
    div()
        .px(px(ROW_INSET))
        .text_size(px(13.))
        .line_height(px(17.))
        .text_color(style::secondary_text(cx))
        .child(text.to_owned())
        .into_any_element()
}

impl Render for SettingsWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (settings, error) = match self.app.upgrade() {
            Some(app) => {
                let t = app.read(cx);
                (
                    t.runner_settings().map(RunnerSettings::decode),
                    t.settings_error().map(str::to_owned),
                )
            }
            None => (None, None),
        };
        self.follow_pr_repos(settings.as_ref(), window, cx);
        let query = self.search_query(cx);
        let searching = !query.is_empty();
        let sidebar = self.render_sidebar(cx);
        let root = h_flex()
            .id("settings-window")
            .key_context(WINDOW_CONTEXT)
            .on_action(cx.listener(|this, _: &FocusSearch, window, cx| {
                this.search.update(cx, |s, cx| s.focus(window, cx));
                crate::web_panels::keyboard_to_app(window);
            }))
            .on_action(cx.listener(|this, _: &ClearSearch, window, cx| {
                if !this.search_query(cx).is_empty() {
                    this.clear_search(window, cx);
                    window.focus(&this.sidebar_focus, cx);
                    crate::web_panels::keyboard_to_app(window);
                    cx.notify();
                }
            }))
            .size_full()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .child(sidebar);

        // Keyboard keeps its search and its foot still round a list that
        // scrolls, so it lays out the whole pane itself (when not searching
        // across all of Settings).
        if !searching && self.tab == Tab::Keyboard {
            let page = self.render_keyboard(window, cx);
            return root
                .child(
                    div()
                        .id("settings-pane")
                        .flex_1()
                        .min_w_0()
                        .h_full()
                        .child(page),
                )
                .child(crate::tips::window_presses());
        }
        let active_tab = self.tab;
        let mut sections = if searching {
            self.render_search(&query, settings.as_ref(), window, cx)
        } else {
            match active_tab {
                Tab::General => self.render_general(settings.as_ref(), cx),
                Tab::Appearance => self.render_appearance(cx),
                Tab::Notifications => self.render_notifications(settings.as_ref(), cx),
                Tab::Keyboard => Vec::new(),
                Tab::Instructions => self.render_instructions(window, cx),
                Tab::CodeReview => self.render_code_review(settings.as_ref(), cx),
                Tab::Models => self.render_models(settings.as_ref(), cx),
                Tab::Pools => self.render_pools(window, cx),
                Tab::Plugins => self.render_plugins(window, cx),
                Tab::Connectors => self.render_connectors(cx),
                Tab::Runners => {
                    let mut out = self.render_runners(window, cx);
                    out.push(self.runner_version_section(None, cx));
                    out
                }
                Tab::Devices => {
                    let mut out = self.render_devices(cx);
                    if let Some(full_sync) = settings
                        .as_ref()
                        .and_then(|s| self.full_sync_section(s, None, cx))
                    {
                        out.push(full_sync);
                    }
                    out
                }
                Tab::Advanced => self.render_advanced(settings.as_ref(), cx),
            }
        };
        // The last change that didn't take, under the form (`SettingsErrorRow`).
        let shows_runner_error = searching
            || matches!(
                active_tab,
                Tab::General
                    | Tab::Notifications
                    | Tab::CodeReview
                    | Tab::Models
                    | Tab::Devices
                    | Tab::Advanced
            );
        if let Some(error) = error.filter(|_| shows_runner_error) {
            sections.push(
                h_flex()
                    .px(px(4.))
                    .gap(px(6.))
                    .items_center()
                    .text_size(px(13.))
                    .text_color(style::failed(cx))
                    .child(icons::symbol("exclamationmark.triangle").with_size(px(13.)))
                    .child(div().flex_1().child(error))
                    .into_any_element(),
            );
        }
        root.child(
            div()
                .id("settings-pane")
                .flex_1()
                .min_w_0()
                .h_full()
                .overflow_y_scroll()
                .track_scroll(&self.scroll)
                .child(
                    // A grouped form stops its rows at about 700 points; wider
                    // than that adds even sides. Its sections are 30 apart
                    // (57 from one group to the next, with the heading).
                    h_flex().w_full().justify_center().child(
                        v_flex()
                            .w_full()
                            .max_w(px(700.))
                            .px(px(20.))
                            .pt(px(20.))
                            .pb(px(24.))
                            .gap(px(30.))
                            .children(sections),
                    ),
                ),
        )
        // Last: every press in the window, for the activity log (tips.rs).
        .child(crate::tips::window_presses())
    }
}

/// The window in the dump, for the specs: which section is showing, and what
/// its switches and menus say.
#[cfg(feature = "automation")]
impl SettingsWindow {
    pub(crate) fn dump(&self, cx: &App) -> Value {
        let settings = self
            .app
            .upgrade()
            .and_then(|a| a.read(cx).runner_settings().map(RunnerSettings::decode));
        let query = self.search_query(cx);
        let search_results = if query.is_empty() {
            Vec::new()
        } else {
            self.search_result_titles(&query, settings.as_ref(), cx)
        };
        json!({
            "tab": self.tab.name(),
            "search": query,
            "searchResults": search_results,
            "appearance": style::appearance().name(),
            "accent": style::accent_choice().name(),
            "accentCustom": style::custom_accent().map(threadbear_core::accent::format_hex),
            "accentWarning": style::accent_hard_to_see(cx),
            "backgroundDark": style::background_override(true).map(threadbear_core::accent::format_hex),
            "backgroundLight": style::background_override(false).map(threadbear_core::accent::format_hex),
            "backgroundWarning": self
                .background_rejected
                .is_some_and(|(for_dark, _)| for_dark == cx.theme().is_dark()),
            "windowBackground": threadbear_core::accent::format_hex(style::rgba_u32(gpui_kit::Rgba::from(cx.theme().background))),
            "compact": style::compact(),
            "font": style::font_choice().name(),
            "defaultFolder": settings.as_ref().map(|s| s.default_cwd.clone()),
            "keepAwake": settings.as_ref().and_then(|s| s.keep_awake),
            "fullSync": settings.as_ref().and_then(|s| s.full_sync),
            "spareWeek": settings.as_ref().and_then(|s| s.spare_week),
            "quietInbox": settings.as_ref().and_then(|s| s.quiet_inbox),
            "prAutoFix": settings.as_ref().and_then(|s| s.pr_auto_fix),
            "prAutoFixAlso": settings.as_ref().and_then(|s| s.pr_auto_fix_also.clone()),
            "prAutoFixNever": settings.as_ref().and_then(|s| s.pr_auto_fix_never.clone()),
            "outsideHold": settings.as_ref().and_then(|s| s.outside_hold),
            // Usage's switch for a model's own week, while a login has one.
            "modelWeeks": self.app.upgrade().and_then(|a| {
                let a = a.read(cx);
                let titles = threadbear_core::usage::model_week_titles(&a.logins.accounts);
                (!titles.is_empty()).then(|| json!({ "switch": threadbear_core::usage::model_weeks_switch(&titles), "on": a.usage.show_model_weeks }))
            }),
            "labReview": settings.as_ref().map(|s| s.lab_review),
            "labReviewers": settings.as_ref().and_then(|s| s.lab_reviewers.as_ref()).map(|l| l.iter().map(|r| r.provider.clone()).collect::<Vec<_>>()),
            "labPanel": settings.as_ref().and_then(|s| s.lab_panel.as_ref()).map(|l| l.iter().map(|r| r.provider.clone()).collect::<Vec<_>>()),
            "privateFolders": settings.as_ref().map(|s| s.private_folders.clone()),
            "smallJobsPool": settings.as_ref().and_then(|s| s.pool.clone()),
            "smallJobPools": self.app.upgrade().map(|app| {
                let app = app.read(cx);
                let small = app.small_job_providers();
                app.logins.pools.iter().filter(|pool| pool.account_ids.iter().any(|id| app.logins.account(id).is_some_and(|a| small.iter().any(|p| p == a.provider_id())))).map(|pool| pool.title.clone()).collect::<Vec<_>>()
            }),
            "smallJobsProviders": settings.as_ref().and_then(|s| s.providers.clone()),
            // Advanced's Web runtime row, as it reads.
            "webRuntime": crate::web_runtime::settings_words(cx),
            "pools": self.pools_dump(),
            "runners": self.runners_dump(cx),
            "cloud": self.cloud_dump(cx),
            "devices": self.devices_dump(cx),
            "keyboard": self.keyboard_dump(cx),
        })
    }
}

/// The automation's `settings` command's actions on the sections, as the
/// Swift command takes them (runners.rs, devices.rs), or None for none of them.
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Option<Value>, String> {
    if let Some(query) = cmd["search"].as_str() {
        let query = query.to_owned();
        let (handle, view) = app
            .read(cx)
            .settings_window
            .clone()
            .ok_or("the Settings window isn't open")?;
        handle
            .update(cx, |_, window, cx| {
                view.update(cx, |this, cx| this.set_search_text(&query, window, cx));
            })
            .map_err(|e| e.to_string())?;
        return Ok(Some(json!("ok")));
    }
    if cmd["prAutoFixAlso"].is_string() || cmd["prAutoFixNever"].is_string() {
        let (also, never) = (
            cmd["prAutoFixAlso"].as_str().map(str::to_owned),
            cmd["prAutoFixNever"].as_str().map(str::to_owned),
        );
        let (handle, view) = app
            .read(cx)
            .settings_window
            .clone()
            .ok_or("the Settings window isn't open")?;
        handle
            .update(cx, |_, window, cx| {
                view.update(cx, |this, cx| {
                    this.type_pr_repos(also.as_deref(), never.as_deref(), window, cx)
                })
            })
            .map_err(|e| e.to_string())??;
        return Ok(Some(json!("ok")));
    }
    if let Some(done) = runners::automation(app, cmd, cx)? {
        return Ok(Some(done));
    }
    if let Some(done) = pools_automation::automation(app, cmd, cx)? {
        return Ok(Some(done));
    }
    devices::automation(app, cmd, cx)
}

/// Scrolls Settings' pane so `bounds`, a control drawn out of sight in it,
/// comes into view, as a person scrolls to a switch before pressing it: a
/// script's click by tooltip only finds what's on show. On a small screen
/// the window can't be made tall enough for all of General (GitHub's Macs'
/// is 1024 by 768, so Keep the Mac awake was below the bottom, 11 Nov).
/// False when it's in view already, or Settings isn't open.
#[cfg(feature = "automation")]
pub(crate) fn scroll_into_view(app: &Entity<Threadbear>, bounds: Bounds<Pixels>, cx: &App) -> bool {
    let Some((_, view)) = app.read(cx).settings_window.as_ref() else {
        return false;
    };
    scroll_to(&view.read(cx).scroll, bounds)
}

/// Scrolls `scroll`'s pane so `bounds`, drawn wholly or partly out of
/// sight in it, comes into view. False when it's in view already.
#[cfg(feature = "automation")]
pub(crate) fn scroll_to(scroll: &ScrollHandle, bounds: Bounds<Pixels>) -> bool {
    let (pane, offset, most) = (scroll.bounds(), scroll.offset(), scroll.max_offset());
    let margin = gpui_kit::px(12.);
    let y = if bounds.bottom() > pane.bottom() {
        offset.y - (bounds.bottom() - pane.bottom()) - margin
    } else if bounds.top() < pane.top() {
        offset.y + (pane.top() - bounds.top()) + margin
    } else {
        return false;
    };
    // The offset runs from 0 (the top) down to minus the most it can scroll.
    let lowest = gpui_kit::px(0.) - most.y;
    let y = if y < lowest {
        lowest
    } else if y > gpui_kit::px(0.) {
        gpui_kit::px(0.)
    } else {
        y
    };
    scroll.set_offset(point(offset.x, y));
    true
}

/// [`scroll_to`] across: a sideways scroll moved so `bounds` is in sight.
/// False when it already is.
#[cfg(feature = "automation")]
pub(crate) fn scroll_to_x(scroll: &ScrollHandle, bounds: Bounds<Pixels>) -> bool {
    let (pane, offset, most) = (scroll.bounds(), scroll.offset(), scroll.max_offset());
    let margin = gpui_kit::px(12.);
    let x = if bounds.right() > pane.right() {
        offset.x - (bounds.right() - pane.right()) - margin
    } else if bounds.left() < pane.left() {
        offset.x + (pane.left() - bounds.left()) + margin
    } else {
        return false;
    };
    let lowest = gpui_kit::px(0.) - most.x;
    let x = if x < lowest {
        lowest
    } else if x > gpui_kit::px(0.) {
        gpui_kit::px(0.)
    } else {
        x
    };
    scroll.set_offset(point(x, offset.y));
    true
}

#[cfg(feature = "automation")]
pub(crate) use keyboard::automation as keyboard_automation;

/// What the window draws now that its state alone can't say: the pairing code
/// on screen (devices.rs) and the pool rows in the order they're drawn
/// (pools_automation.rs). The automation's `dump` calls it after drawing.
#[cfg(feature = "automation")]
pub(crate) fn note_drawn(view: &Entity<SettingsWindow>, window: &mut Window, cx: &mut App) {
    devices::note_drawn(view, window, cx);
    pools_automation::note_drawn(view, window, cx);
}

#[cfg(test)]
mod tests {
    use super::Tab;

    #[test]
    fn tabs_go_by_the_swift_apps_names() {
        for tab in Tab::ALL {
            assert_eq!(Tab::from_name(tab.name()), Some(tab));
        }
    }
}
