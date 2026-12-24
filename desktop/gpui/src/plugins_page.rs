// The Plugins page (the rules and every word on it: core's plugins_page.rs;
// the runner's side: docs/protocol/plugins.md). One of the activity bar's
// views: the plugins you've added and the ones your repos suggest where the
// threads' list is, and the one picked in the main panel. How a plugin looks
// is look.rs, and the sheet that asks what it may do is sheet.rs.
//
// All of it is there only while the runner says `ui` (its `plugins`
// experiment). Settings > Plugins stays as it was, on its own copy of the
// list (settings_window/plugins.rs).
//
// A plugin's own words are drawn as plain text and wrapped, never as markdown
// or a link. What it can do is never cut, as a cut command could hide its
// end. Only a row's name and line in the list, and the picture's words, can
// end in an ellipsis.
mod look;
mod sheet;

use crate::app::Threadbear;
use crate::mac_switch::MacSwitch;
use crate::push_button::PushButton;
use crate::shell::SidebarMode;
use crate::sidebar::{icon, TRAILING};
use crate::sidebar::{palette, tipped, MenuAction, MenuRow, Palette, LEADING, OUTER_INSET};
use crate::spinner::Spinner;
use crate::style::{self, px};
use crate::tips::Tip as _;
use crate::{call, call_action};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::{
    h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _, WindowExt as _,
};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use threadbear_core::panel_requests::{RequestedPanel, RequestedPlace};
use threadbear_core::plugins_page::{
    self as rules, Access, Act, Detail, Group, Installed, MainButton, Pick, Place, Projects,
    Snapshot, Tile, VersionLine,
};
#[cfg(feature = "automation")]
use threadbear_core::plugins_page::{Line, Section};

const FULL: &str = "Full access";
const SUGGESTED: &str = "Suggested";
const ADD_TIP: &str = "Add a plugin from a folder on this computer";
const STAY_TIP: &str = "Leave it as it is. You won't be asked again about this version";
const ALL_TIP: &str = "See what each of these can do, and turn them all on with one yes";
const THREAD_TIP: &str = "Go to the thread you used last that has it";
const FOLDER_TIP: &str = "See its files, on this computer";
const REMOVE_TIP: &str = "Take it out of Threadbear";
const SWITCH_OFF: &str = "On. Turn it off and what it adds goes from your threads";
const SWITCH_ON: &str = "Off. Turn it on where it was";
/// How many projects the Add a project menu lists.
const PROJECTS_OFFERED: usize = 8;

/// The menu under Add a project, by the plugin's id.
#[derive(Clone, Debug)]
pub(crate) enum PluginAction {
    AddProject { id: String, folder: String },
    ChooseProject { id: String },
}

/// A request on its way for one plugin: what it is (its control spins, and
/// the plugin's others take no clicks), and what it will have changed, shown
/// at once over what the runner last said. It goes when the answer lands, so
/// a refusal puts things back by itself.
#[derive(Default)]
struct Pending {
    what: String,
    enabled: Option<bool>,
    place: Option<Place>,
    later: bool,
}

impl Pending {
    fn of(what: impl Into<String>) -> Self {
        Self {
            what: what.into(),
            ..Self::default()
        }
    }
}

/// The runner said no.
struct Refusal {
    /// Nothing for a folder that couldn't be added.
    pick: Option<Pick>,
    message: String,
    /// It's about where the plugin is on, so it goes by that choice.
    about_place: bool,
}

/// What the page holds (`Threadbear::plugins_page`).
#[derive(Default)]
pub(crate) struct PluginsState {
    /// The runner has the page (`plugins.list`'s `ui`). Off until it says so.
    pub(crate) on: bool,
    loaded: bool,
    /// As the runner last said it; `shown` has what's under way on top.
    list: Snapshot,
    picked: Option<Pick>,
    pending: HashMap<Pick, Pending>,
    adding: bool,
    /// Turn on all is under way.
    turning_all: bool,
    /// The ones it was refused for, by folder, and why. Each is said only
    /// while it's still suggested: an answer that was lost may have been a yes.
    not_on: Vec<(String, String)>,
    refusal: Option<Refusal>,
    /// The sheet that's asking, while it's up (sheet.rs).
    sheet: Option<sheet::Up>,
    /// Where each plugin not yet turned on would be, by its id.
    places: HashMap<String, Place>,
    /// Counts `plugins.list` asks, so an older answer never replaces a newer
    /// one.
    asked: u64,
    list_scroll: ScrollHandle,
    home_scroll: ScrollHandle,
}

impl PluginsState {
    /// The list with what's under way already done.
    fn shown(&self) -> Snapshot {
        let mut list = self.list.clone();
        for p in &mut list.installed {
            let Some(pending) = self.pending.get(&Pick::Installed(p.id.clone())) else {
                continue;
            };
            p.later |= pending.later;
            if let Some(on) = pending.enabled {
                p.enabled = on;
            }
            if let Some(place) = &pending.place {
                p.projects.clone_from(&place.projects);
                p.everywhere = place.everywhere;
            }
        }
        list
    }

    /// Whether the plugin's under way with anything, and with `what`.
    fn busy(&self, pick: &Pick, what: &str) -> (bool, bool) {
        self.pending
            .get(pick)
            .map_or((false, false), |p| (true, p.what == what))
    }

    /// The sheet comes down, and the page's own tooltips show again.
    fn take_sheet(&mut self) -> Option<sheet::Up> {
        crate::tips::cover(None);
        self.sheet.take()
    }

    /// Whether what's on the sheet is still what the page would ask. Here, not
    /// on `Up`, so the sheet needn't know the state that holds it.
    fn still_asks(&self, up: &sheet::Up) -> bool {
        let now = match &up.pick {
            Some(pick) => (self.detail().filter(|(of, _)| of == pick)).and_then(|(_, d)| d.sheet),
            None => self.together(),
        };
        now.as_ref() == Some(&up.sheet)
    }

    /// Where a plugin being turned on would be.
    fn place(&self, p: &Installed) -> Place {
        self.places
            .get(&p.id)
            .cloned()
            .unwrap_or_else(|| Place::of(p))
    }

    /// What Turn on all would ask, while there's more than one it can turn on.
    fn together(&self) -> Option<rules::Sheet> {
        rules::together_sheet(&self.candidates(), &crate::files::home_dir())
    }

    /// The suggested ones it would turn on: not one being turned on already.
    fn candidates(&self) -> Vec<&rules::Suggested> {
        let mut of = rules::suggested_together(&self.list);
        of.retain(|s| !self.pending.contains_key(&Pick::Suggested(s.dir.clone())));
        of
    }

    /// What's wrong that's about no one plugin's page.
    fn list_problem(&self) -> Option<String> {
        let refusal = self.refusal.as_ref().filter(|r| r.pick.is_none());
        let not_on = (self.not_on.iter()).filter(|(dir, _)| self.list.suggestion(dir).is_some());
        let said: Vec<&str> = (refusal.map(|r| r.message.as_str()).into_iter())
            .chain(not_on.map(|(_, why)| why.as_str()))
            .collect();
        (!said.is_empty()).then(|| said.join("\n"))
    }

    fn refused(&self, pick: &Pick) -> Option<&Refusal> {
        self.refusal
            .as_ref()
            .filter(|r| r.pick.as_ref() == Some(pick))
    }

    /// The main panel for what's picked, while it's still there.
    fn detail(&self) -> Option<(Pick, Detail)> {
        let list = self.shown();
        let pick = self.picked.clone()?;
        let detail = match &pick {
            Pick::Suggested(dir) => {
                rules::suggested_detail(list.suggestion(dir)?, &crate::files::home_dir())
            }
            Pick::Installed(id) => {
                let p = list.plugin(id)?;
                rules::installed_detail(
                    p,
                    &self.place(p),
                    self.refused(&pick).is_some_and(|r| r.about_place),
                    &crate::files::home_dir(),
                    &threadbear_core::sidebar::local_now(),
                )
            }
        };
        Some((pick, detail))
    }

    /// The folder of what's picked, raw.
    fn folder(&self, pick: &Pick) -> Option<String> {
        match pick {
            Pick::Suggested(dir) => Some(dir.clone()),
            Pick::Installed(id) => self.list.plugin(id).map(|p| p.dir.clone()),
        }
        .filter(|dir| !dir.is_empty())
    }
}

impl Threadbear {
    // ------------------------------------------------------------ the list

    /// After hello, on opening the page, on `plugins.updated` and when the
    /// experiments change: the list, and whether the runner has the page.
    pub(crate) fn load_plugins_page(&mut self, cx: &mut Context<Self>) {
        let client = self.client.clone();
        self.plugins_page.asked += 1;
        let asked = self.plugins_page.asked;
        cx.spawn(async move |this, cx| {
            let answer = call(client, "plugins.list", json!({})).await;
            this.update(cx, |this, cx| {
                if this.plugins_page.asked != asked {
                    return;
                }
                match answer {
                    Ok(v) => this.set_plugins(Snapshot::decode(&v), cx),
                    // A runner from before plugins.
                    Err(e) if e.code == -32601 => this.set_plugins(Snapshot::default(), cx),
                    // Not connected, say: what's shown stays until it is.
                    Err(_) => {}
                }
            })
            .ok();
        })
        .detach();
    }

    fn set_plugins(&mut self, list: Snapshot, cx: &mut Context<Self>) {
        let state = &mut self.plugins_page;
        state.on = list.ui;
        state.loaded = true;
        state.list = if list.ui { list } else { Snapshot::default() };
        // Gone since (removed elsewhere, or a suggestion that's been added).
        // One with an answer still to come is that answer's to move on from.
        let there = match &state.picked {
            Some(pick) if state.pending.contains_key(pick) => true,
            Some(Pick::Suggested(dir)) => state.list.suggestion(dir).is_some(),
            Some(Pick::Installed(id)) => state.list.plugin(id).is_some(),
            None => true,
        };
        if !there {
            state.picked = None;
        }
        // The experiment switched off with its page up: back to the Inbox.
        if !state.on && self.mode == SidebarMode::Plugins {
            self.set_mode(SidebarMode::Inbox, cx);
        }
        cx.notify();
    }

    /// How many added plugins want your OK to reach more: the dot's reason.
    pub(crate) fn plugins_needing_you(&self) -> usize {
        self.plugins_page.shown().needs_you()
    }

    /// The page. It opens on what needs you if anything does, else on what was
    /// picked last, else on the first there is. Nothing while the runner
    /// hasn't got it.
    pub(crate) fn show_plugins_page(&mut self, cx: &mut Context<Self>) {
        if !self.plugins_page.on {
            return;
        }
        let state = &mut self.plugins_page;
        let rows = || list_rows(&state.list).into_iter().flat_map(|(_, of)| of);
        let waiting = rows().find(|r| r.dot);
        let first = || rows().next();
        if let Some(row) = waiting.or_else(|| state.picked.is_none().then(first).flatten()) {
            state.picked = Some(row.pick);
        }
        self.set_mode(SidebarMode::Plugins, cx);
        // set_mode leaves things be when the view's already up with its page.
        self.shows_home = true;
        self.load_plugins_page(cx);
        cx.notify();
    }

    /// One plugin's page, from another window.
    pub(crate) fn show_plugin(&mut self, id: String, cx: &mut Context<Self>) {
        self.show_plugins_page(cx);
        self.pick_plugin(Some(Pick::Installed(id)), cx);
    }

    fn pick_plugin(&mut self, pick: Option<Pick>, cx: &mut Context<Self>) {
        let state = &mut self.plugins_page;
        if state.picked != pick {
            state.home_scroll.set_offset(Point::default());
        }
        state.picked = pick;
        cx.notify();
    }

    // ------------------------------------------------------------ requests

    /// Sends one of the page's clicks. One at a time for a plugin: `pending`
    /// is on show until the answer lands, and `then` runs once it's worked,
    /// told whether the plugin was still the one on show.
    fn plugin_request(
        &mut self,
        pick: Pick,
        method: &'static str,
        params: Value,
        pending: Pending,
        then: impl FnOnce(&mut Self, bool, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) {
        let state = &mut self.plugins_page;
        if state.pending.contains_key(&pick) {
            return;
        }
        let about_place = method == "plugins.trust"
            && params["folder"].is_null()
            && params["everywhere"].is_null()
            && self.main_place_missing(&pick);
        let state = &mut self.plugins_page;
        state.pending.insert(pick.clone(), pending);
        state.refusal = None;
        state.not_on.clear();
        // An answer still on its way was read before this.
        state.asked += 1;
        cx.notify();
        let going = call_action(self.client.clone(), method, params);
        cx.spawn(async move |this, cx| {
            let answer = going.await;
            this.update(cx, |this, cx| {
                this.plugins_page.pending.remove(&pick);
                let on_show = this.plugins_page.picked.as_ref() == Some(&pick);
                match answer {
                    Ok(v) => {
                        let list = Snapshot::decode(&v);
                        if list.ui {
                            this.plugins_page.asked += 1;
                            this.set_plugins(list, cx);
                        } else {
                            this.load_plugins_page(cx);
                        }
                        then(this, on_show, cx);
                    }
                    Err(e) => {
                        this.plugins_page.refusal = Some(Refusal {
                            pick: Some(pick),
                            message: e.message,
                            about_place,
                        });
                        // The folder may have changed since it was shown.
                        this.load_plugins_page(cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Whether a plugin has nowhere to be on, so a refusal of a request that
    /// named nowhere is about that.
    fn main_place_missing(&self, pick: &Pick) -> bool {
        let Pick::Installed(id) = pick else {
            return false;
        };
        self.plugins_page
            .list
            .plugin(id)
            .is_some_and(|p| p.has_ui && p.projects.is_empty())
    }

    /// What the page's blue button does, once the sheet's been said yes to.
    fn press_plugin_main(&mut self, pick: Pick, cx: &mut Context<Self>) {
        match pick.clone() {
            Pick::Suggested(dir) => {
                let Some(s) = self.plugins_page.list.suggestion(&dir).cloned() else {
                    return;
                };
                if s.digest.is_none() {
                    return;
                }
                let had: Vec<String> = (self.plugins_page.list.installed.iter())
                    .map(|p| p.id.clone())
                    .collect();
                self.plugin_request(
                    pick,
                    "plugins.addSuggested",
                    s.yes(),
                    Pending::of("main"),
                    move |this, on_show, cx| {
                        if on_show {
                            this.show_added_plugin(&dir, s.folders(), &had, cx);
                        }
                    },
                    cx,
                );
            }
            Pick::Installed(id) => {
                let Some(p) = self.plugins_page.list.plugin(&id).cloned() else {
                    return;
                };
                let mut place = self.plugins_page.place(&p);
                // Blocked says why on the button, which takes no clicks then.
                let params = if self
                    .plugins_page
                    .refused(&pick)
                    .is_some_and(|r| r.about_place)
                {
                    // It was refused for want of a project, whatever the
                    // plugin says it needs: send what's been picked since.
                    rules::trust_request(&p, &place).map(|mut params| {
                        if let Some(first) = place.projects.first() {
                            params["folder"] = json!(first);
                            params["projects"] = json!(place.projects);
                        }
                        params
                    })
                } else {
                    rules::trust_request(&p, &place)
                };
                let Ok(params) = params else { return };
                let picked = !params["folder"].is_null();
                let before = p.projects.clone();
                self.plugin_request(
                    pick,
                    "plugins.trust",
                    params,
                    Pending::of("main"),
                    move |this, _, cx| {
                        this.plugins_page.places.remove(&id);
                        // A runner from before `projects` took only the first,
                        // beside the ones it had.
                        let kept = this.plugins_page.list.plugin(&id);
                        let short = kept.is_some_and(|p| {
                            p.projects.len() < place.projects.len()
                                || before
                                    .iter()
                                    .any(|f| p.projects.contains(f) && !place.projects.contains(f))
                        });
                        if picked && short {
                            place.everywhere = false;
                            this.set_plugin_place(&id, place, cx);
                        }
                    },
                    cx,
                );
            }
        }
    }

    /// Every suggestion the sheet listed, once it's been said yes to: one after
    /// another, each as its own page's button would. One that's refused stays
    /// suggested, and the list says why.
    fn turn_on_all(&mut self, cx: &mut Context<Self>) {
        let state = &mut self.plugins_page;
        if state.turning_all {
            return;
        }
        let asks: Vec<(String, Vec<String>, String, Value)> = (state.candidates().into_iter())
            .map(|s| (s.dir.clone(), s.folders(), s.name.clone(), s.yes()))
            .collect();
        for (dir, ..) in &asks {
            let pick = Pick::Suggested(dir.clone());
            state.pending.insert(pick, Pending::of("main"));
        }
        state.turning_all = true;
        state.refusal = None;
        state.not_on.clear();
        // An answer still on its way was read before this.
        state.asked += 1;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            for (dir, folders, name, params) in asks {
                let answer = call_action(client.clone(), "plugins.addSuggested", params).await;
                let there = this.update(cx, |this, cx| {
                    let pick = Pick::Suggested(dir.clone());
                    let state = &mut this.plugins_page;
                    state.pending.remove(&pick);
                    match answer {
                        Ok(v) => {
                            let had: Vec<String> =
                                state.list.installed.iter().map(|p| p.id.clone()).collect();
                            let on_show = state.picked.as_ref() == Some(&pick);
                            state.asked += 1;
                            this.set_plugins(Snapshot::decode(&v), cx);
                            if on_show {
                                this.show_added_plugin(&dir, folders, &had, cx);
                            }
                        }
                        Err(e) => {
                            let why = format!("{name} isn't on: {}", e.message);
                            state.not_on.push((dir.clone(), why));
                        }
                    }
                    cx.notify();
                });
                if there.is_err() {
                    return;
                }
            }
            this.update(cx, |this, cx| {
                this.plugins_page.turning_all = false;
                // A folder may have changed since it was shown, and an answer
                // that was lost may have been a yes.
                this.load_plugins_page(cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// A suggestion turned on is an installed plugin: its page there. One with
    /// Full access is only added, and its page is where it's trusted, with the
    /// repo that suggested it already picked for what it adds.
    fn show_added_plugin(
        &mut self,
        dir: &str,
        folders: Vec<String>,
        had: &[String],
        cx: &mut Context<Self>,
    ) {
        let state = &mut self.plugins_page;
        let list = &state.list.installed;
        let added = (list.iter().find(|p| p.dir == dir))
            .or_else(|| list.iter().find(|p| !had.contains(&p.id)));
        if let Some(p) = added.filter(|p| p.first_time()) {
            let place = Place {
                everywhere: folders.is_empty(),
                projects: folders,
            };
            state.places.insert(p.id.clone(), place);
        }
        let added = added.map(|p| Pick::Installed(p.id.clone()));
        self.pick_plugin(added, cx);
    }

    fn set_plugin_enabled(&mut self, id: String, on: bool, cx: &mut Context<Self>) {
        let params = json!({ "id": id, "enabled": on });
        let pending = Pending {
            enabled: Some(on),
            ..Pending::of("enabled")
        };
        let pick = Pick::Installed(id);
        self.plugin_request(
            pick,
            "plugins.setEnabled",
            params,
            pending,
            |_, _, _| {},
            cx,
        );
    }

    /// Where an allowed plugin is on.
    fn set_plugin_place(&mut self, id: &str, place: Place, cx: &mut Context<Self>) {
        let Some(p) = self.plugins_page.list.plugin(id) else {
            return;
        };
        let params = place.request(p);
        let pending = Pending {
            place: Some(place),
            ..Pending::of("place")
        };
        let pick = Pick::Installed(id.to_owned());
        self.plugin_request(
            pick,
            "plugins.setProjects",
            params,
            pending,
            |_, _, _| {},
            cx,
        );
    }

    /// Everywhere, a project added or one taken off: kept here for a plugin
    /// you're still turning on, asked of the runner for one that's allowed.
    fn change_plugin_place(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut Place),
        cx: &mut Context<Self>,
    ) {
        let state = &mut self.plugins_page;
        let Some(p) = state.list.plugin(id).cloned() else {
            return;
        };
        let pick = Pick::Installed(id.to_owned());
        if state.pending.contains_key(&pick) {
            return;
        }
        let choosing = state
            .detail()
            .is_some_and(|(of, d)| of == pick && d.choose.is_some());
        if choosing {
            let mut place = state.place(&p);
            change(&mut place);
            state.places.insert(p.id, place);
            cx.notify();
        } else {
            let mut place = Place {
                everywhere: p.everywhere,
                projects: p.projects,
            };
            change(&mut place);
            self.set_plugin_place(id, place, cx);
        }
    }

    /// "Stay on 1.3.0": the version waiting stops asking.
    fn put_off_plugin(&mut self, id: String, cx: &mut Context<Self>) {
        let waiting = self.plugins_page.list.plugin(&id);
        let Some(digest) = waiting.and_then(|p| Some(p.waiting.as_ref()?.digest.clone())) else {
            return;
        };
        let params = json!({ "id": id, "digest": digest });
        let pending = Pending {
            later: true,
            ..Pending::of("later")
        };
        let pick = Pick::Installed(id);
        self.plugin_request(pick, "plugins.later", params, pending, |_, _, _| {}, cx);
    }

    fn go_back_plugin(&mut self, id: String, digest: String, cx: &mut Context<Self>) {
        let params = json!({ "id": id, "digest": digest });
        let pending = Pending::of(format!("back:{digest}"));
        let pick = Pick::Installed(id);
        self.plugin_request(pick, "plugins.goBack", params, pending, |_, _, _| {}, cx);
    }

    /// Remove, after asking: its versions and what you allowed go with it.
    fn remove_plugin(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(p) = self.plugins_page.list.plugin(&id) else {
            return;
        };
        let title = format!("Remove \u{201C}{}\u{201D}?", p.name);
        let entity = cx.entity().downgrade();
        window.open_alert_dialog(cx, move |alert, _, _| {
            let (entity, id) = (entity.clone(), id.clone());
            alert
                .title(title.clone())
                .description("What it adds goes from your threads, and Threadbear forgets what you allowed and its earlier versions. Its folder stays where it is, so you can add it again.")
                .button_props(DialogButtonProps::default().ok_text("Remove").show_cancel(true))
                .on_ok(move |_, _, cx| {
                    let id = id.clone();
                    entity
                        .update(cx, move |this, cx| this.confirmed_remove_plugin(id, cx))
                        .ok();
                    true
                })
        });
    }

    fn confirmed_remove_plugin(&mut self, id: String, cx: &mut Context<Self>) {
        let params = json!({ "id": id });
        let pending = Pending::of("remove");
        let pick = Pick::Installed(id);
        self.plugin_request(pick, "plugins.remove", params, pending, |_, _, _| {}, cx);
    }

    /// Add a folder: the folder picker, then `plugins.add`, as Settings >
    /// Plugins has it. It runs nothing until it's turned on.
    fn choose_plugin_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.plugins_page.adding {
            return;
        }
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Add plugin".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(mut paths))) = paths.await {
                if let Some(path) = paths.pop() {
                    this.update(cx, |this, cx| {
                        this.add_plugin_folder(path.to_string_lossy().into_owned(), cx)
                    })
                    .ok();
                }
            }
        })
        .detach();
    }

    fn add_plugin_folder(&mut self, dir: String, cx: &mut Context<Self>) {
        let state = &mut self.plugins_page;
        if state.adding {
            return;
        }
        state.adding = true;
        state.refusal = None;
        cx.notify();
        let going = call_action(self.client.clone(), "plugins.add", json!({ "dir": dir }));
        cx.spawn(async move |this, cx| {
            let answer = going.await;
            this.update(cx, |this, cx| {
                this.plugins_page.adding = false;
                match answer {
                    Ok(v) => {
                        let list = Snapshot::decode(&v["list"]);
                        if list.ui {
                            this.plugins_page.asked += 1;
                            this.set_plugins(list, cx);
                        } else {
                            this.load_plugins_page(cx);
                        }
                        let id = v["plugin"]["id"].as_str().map(str::to_owned);
                        this.pick_plugin(id.map(Pick::Installed), cx);
                    }
                    Err(e) => {
                        this.plugins_page.refusal = Some(Refusal {
                            pick: None,
                            message: e.message,
                            about_place: false,
                        });
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    // -------------------------------------------------------- the projects

    /// Folders to offer: the open thread's, then the ones used last, then
    /// your projects' own. A thread in a worktree counts as its checkout.
    fn plugin_project_choices(&self, taken: &[String]) -> Vec<String> {
        let mut threads: Vec<_> = (self.threads.values())
            .filter(|t| !t.is_remote())
            .map(|t| &**t)
            .collect();
        let open = self.selected.as_deref();
        threads.sort_by_cached_key(|t| {
            let first = open == Some(t.id.as_str());
            (!first, std::cmp::Reverse(t.activity_ms()))
        });
        let of_threads = threads.into_iter().map(|t| {
            let checkout = t.worktree.as_ref().and_then(|w| w["mainCheckout"].as_str());
            checkout.unwrap_or(&t.cwd).to_owned()
        });
        let of_projects = self.projects.list.iter().flat_map(|p| p.folders.clone());
        rules::offered_projects(
            of_threads.chain(of_projects),
            &crate::files::home_dir(),
            taken,
            PROJECTS_OFFERED,
        )
    }

    fn plugin_project_menu(&self, id: &str, taken: &[String]) -> Vec<MenuRow> {
        let home = crate::files::home_dir();
        let mut rows: Vec<MenuRow> = self
            .plugin_project_choices(taken)
            .into_iter()
            .map(|folder| {
                MenuRow::item(
                    rules::shown_path(&folder, &home),
                    "folder",
                    MenuAction::Plugin(PluginAction::AddProject {
                        id: id.to_owned(),
                        folder,
                    }),
                )
            })
            .collect();
        if !rows.is_empty() {
            rows.push(MenuRow::separator());
        }
        rows.push(MenuRow::item(
            "Choose a Folder…",
            "folder.badge.plus",
            MenuAction::Plugin(PluginAction::ChooseProject { id: id.to_owned() }),
        ));
        rows
    }

    /// A line of the Add a project menu, chosen (sidebar.rs,
    /// `run_menu_action`).
    pub(crate) fn run_plugin_action(
        &mut self,
        action: PluginAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match action {
            PluginAction::AddProject { id, folder } => {
                self.change_plugin_place(&id, |place| place.add(&folder), cx)
            }
            PluginAction::ChooseProject { id } => {
                let paths = cx.prompt_for_paths(PathPromptOptions {
                    files: false,
                    directories: true,
                    multiple: false,
                    prompt: Some("Choose".into()),
                });
                cx.spawn_in(window, async move |this, cx| {
                    if let Ok(Ok(Some(mut paths))) = paths.await {
                        if let Some(path) = paths.pop() {
                            let folder = path.to_string_lossy().into_owned();
                            this.update(cx, |this, cx| {
                                this.change_plugin_place(&id, |place| place.add(&folder), cx)
                            })
                            .ok();
                        }
                    }
                })
                .detach();
            }
        }
        cx.notify();
    }

    // ----------------------------------------------------- the page's list

    /// The list where the threads' is: the page's name and Add a folder, then
    /// the ones you've added in their groups and the ones your repos suggest.
    pub(crate) fn render_plugins_list(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let list = self.plugins_page.shown();
        let mut rows = v_flex().px(px(OUTER_INSET)).pb(px(32.));
        if let Some(problem) = self.plugins_page.list_problem() {
            rows = rows.child(
                div()
                    .px(px(LEADING))
                    .pt(px(8.))
                    .child(look::problem_line(&problem, cx)),
            );
        }
        for (name, of) in list_rows(&list) {
            let all = (name == SUGGESTED).then(|| self.render_turn_on_all(cx));
            rows = rows.child(group_heading(name, of.len(), all.flatten(), &p));
            for row in of {
                rows = rows.child(self.render_plugin_row(row, &p, cx));
            }
        }
        if let Some(note) = self.plugins_note(&list) {
            rows = rows.child(
                div()
                    .px(px(LEADING))
                    .pt(px(10.))
                    .text_size(px(style::size::SIDEBAR_PREVIEW))
                    .line_height(px(18.))
                    .text_color(p.secondary)
                    .child(note),
            );
        }
        v_flex()
            .size_full()
            .bg(p.side)
            .child(self.render_plugins_header(&p, cx))
            .child(
                div().flex_1().min_h_0().child(
                    div()
                        .id("plugins-list")
                        .size_full()
                        .overflow_y_scroll()
                        .track_scroll(&self.plugins_page.list_scroll)
                        .child(rows),
                ),
            )
            .into_any_element()
    }

    /// Beside Suggested, while there's more than one it can turn on.
    fn render_turn_on_all(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let busy = self.plugins_page.turning_all;
        if !busy && self.plugins_page.together().is_none() {
            return None;
        }
        let me = cx.entity().downgrade();
        let button = PushButton::new("plugins-turn-on-all", "Turn on all", ALL_TIP)
            .small()
            .busy(busy)
            .render(cx, move |_, window, cx| {
                me.update(cx, |this, cx| this.press_turn_on_all(window, cx))
                    .ok();
            });
        Some(button.into_any_element())
    }

    /// What the list says with nothing on it.
    fn plugins_note(&self, list: &Snapshot) -> Option<&'static str> {
        if !self.plugins_page.loaded {
            Some("Loading…")
        } else if list.installed.is_empty() && list.suggested.is_empty() {
            Some(rules::NONE_YET)
        } else {
            None
        }
    }

    fn render_plugins_header(&self, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        let me = cx.entity().downgrade();
        let add = PushButton::new("plugins-page-add", "Add a folder", ADD_TIP)
            .small()
            .busy(self.plugins_page.adding)
            .render(cx, move |_, window, cx| {
                me.update(cx, |this, cx| this.choose_plugin_folder(window, cx))
                    .ok();
            });
        // As the other views' (home_page.rs, `mode_header`), with a button.
        h_flex()
            .flex_none()
            .h(px(34.))
            .pt(px(4.))
            .pl(px(OUTER_INSET + LEADING))
            .pr(px(OUTER_INSET + TRAILING))
            .items_center()
            .child(
                div()
                    .flex_1()
                    .text_size(px(style::size::SIDEBAR_BUTTON))
                    .line_height(px(17.))
                    .font_semibold()
                    .text_color(p.fg)
                    .child(rules::TITLE),
            )
            .child(add)
            .into_any_element()
    }

    /// One plugin: its tile, its name with a line under it, and the dot on
    /// one that needs you.
    fn render_plugin_row(&self, row: Row, p: &Palette, cx: &mut Context<Self>) -> AnyElement {
        let lit =
            self.plugins_page_showing() && self.plugins_page.picked.as_ref() == Some(&row.pick);
        let (hover, selected) = (p.hover, style::sidebar_selected(cx));
        let key = match &row.pick {
            Pick::Suggested(dir) => format!("plugin-suggested-{dir}"),
            Pick::Installed(id) => format!("plugin-{id}"),
        };
        let pick = row.pick;
        tipped!(
            h_flex()
                .items_center()
                .gap(px(12.))
                .px(px(LEADING))
                .py(px(8.))
                .rounded(px(8.))
                .when(lit, |s| s.bg(selected))
                .when(!lit, move |s| s.hover(move |s| s.bg(hover))),
            SharedString::from(key),
            format!("Show {}", row.name),
            gpui_kit::Role::ListItem
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            this.shows_home = true;
            this.pick_plugin(Some(pick.clone()), cx);
        }))
        .child(look::tile(&row.tile, 32.))
        .child(
            v_flex()
                .flex_1()
                .min_w_0()
                .gap(px(1.))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .items_baseline()
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(style::size::SIDEBAR_TITLE))
                                .line_height(px(18.))
                                .text_color(p.fg)
                                .child(row.name),
                        )
                        .when(row.full, |s| {
                            s.child(
                                div()
                                    .flex_none()
                                    .text_size(px(style::size::SMALL))
                                    .line_height(px(16.))
                                    .text_color(p.secondary)
                                    .child(FULL),
                            )
                        }),
                )
                .child(
                    div()
                        .truncate()
                        .text_size(px(style::size::DETAIL))
                        .line_height(px(17.))
                        .text_color(p.secondary)
                        .child(row.line),
                ),
        )
        .when(row.dot, |s| {
            s.child(
                div()
                    .flex_none()
                    .size(px(9.))
                    .rounded_full()
                    .bg(style::accent(cx)),
            )
        })
        .into_any_element()
    }

    // ------------------------------------------------------ the main panel

    fn plugins_page_showing(&self) -> bool {
        self.home_page() == Some(SidebarMode::Plugins) && self.projects.open.is_none()
    }

    /// The plugin picked, or a few words on what plugins are.
    pub(crate) fn render_plugins_home(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let background = cx.theme().background;
        let body = match self.plugins_page.detail() {
            Some((pick, detail)) => self.render_plugin_detail(&pick, &detail, cx),
            None => v_flex()
                .pt(px(60.))
                .gap(px(8.))
                .items_center()
                .child(page_title(rules::TITLE.to_owned()))
                .child(look::quiet(cx).max_w(px(420.)).text_center().child(
                    if self.plugins_page.loaded {
                        rules::ABOUT
                    } else {
                        "Loading…"
                    },
                ))
                .into_any_element(),
        };
        div()
            .id("plugins-home")
            .size_full()
            .bg(background)
            .overflow_y_scroll()
            .track_scroll(&self.plugins_page.home_scroll)
            .child(
                h_flex().w_full().items_start().justify_center().child(
                    div()
                        .w_full()
                        .max_w(px(780.))
                        .px(px(36.))
                        .pt(px(30.))
                        .pb(px(48.))
                        .child(body),
                ),
            )
            .into_any_element()
    }

    /// `Detail`, top to bottom: what it is and its button, anything it wants
    /// of you, what it looks like, what it's for, then the rest of it.
    fn render_plugin_detail(
        &mut self,
        pick: &Pick,
        d: &Detail,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let refusal = (self.plugins_page.refused(pick)).map(|r| (r.message.clone(), r.about_place));
        let (by_place, by_buttons) = match refusal {
            Some((message, true)) if d.choose.is_some() => (Some(message), None),
            Some((message, _)) => (None, Some(message)),
            None => (None, None),
        };
        let picture = d.sketch.as_ref().map(|s| {
            crate::highlights::tipped_as(
                div().id("plugin-sketch").w_full(),
                "A picture of it in a thread. What's in it is made up",
                gpui_kit::Role::GenericContainer,
            )
            .child(look::sketch(s, &d.tile, cx))
        });
        let mut page = v_flex()
            .w_full()
            .gap(px(20.))
            .child(self.render_plugin_top(pick, d, cx))
            .children(by_buttons.map(|m| centred(look::problem_line(&m, cx))))
            .children((d.problems.iter()).map(|s| centred(look::problem_line(s, cx))))
            .children(
                (d.notes.iter()).map(|s| centred(look::quiet(cx).text_center().child(s.clone()))),
            )
            .children((d.waits.as_ref()).map(|w| self.render_plugin_waits(pick, d, w, cx)))
            .children(
                (d.choose.as_ref()).map(|c| {
                    look::card(cx).child(self.render_plugin_projects(pick, c, by_place, cx))
                }),
            )
            .children(picture)
            .children(
                d.about
                    .clone()
                    .map(|words| div().text_size(px(14.)).line_height(px(21.)).child(words)),
            )
            .when(!d.uses.is_empty(), |s| s.child(look::uses(&d.uses, cx)))
            .children(d.sections.iter().map(|s| look::section(s, cx)))
            .children(
                (d.projects.as_ref()).map(|p| self.render_plugin_projects(pick, p, None, cx)),
            );
        if !d.versions.is_empty() {
            page = page.child(self.render_plugin_versions(pick, &d.versions, cx));
        }
        page.child(self.render_plugin_foot(pick, d, cx))
            .into_any_element()
    }

    /// Its tile, name and line in the middle, then what you do with it: turn
    /// it on, or once it's on, go to a thread that has it.
    fn render_plugin_top(&self, pick: &Pick, d: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let mut buttons = h_flex()
            .pt(px(14.))
            .gap(px(12.))
            .items_center()
            .justify_center();
        // One that's waiting has its button in the box that says for what.
        let main = d.main.as_ref().filter(|_| d.waits.is_none());
        if let Some(main) = main {
            buttons = buttons.child(self.render_plugin_main(pick, main, cx));
        }
        let thread = self.plugin_thread(pick, d);
        let has_thread = thread.is_some();
        if let Some(thread) = thread {
            buttons = buttons.child(self.render_plugin_thread_button(pick, thread, cx));
        }
        if let (Some(on), Pick::Installed(id)) = (d.on, pick) {
            let (busy, _) = self.plugins_page.busy(pick, "enabled");
            let tip = if on { SWITCH_OFF } else { SWITCH_ON };
            let id = id.clone();
            buttons = buttons.child(switch(
                "plugin-switch",
                on,
                busy,
                tip,
                cx,
                move |this, on, cx| this.set_plugin_enabled(id.clone(), on, cx),
            ));
        }
        let full = d.full.then(|| {
            crate::highlights::tipped_as(
                div()
                    .id("plugin-full")
                    .flex_none()
                    .px(px(7.))
                    .rounded_full()
                    .border_1()
                    .border_color(style::needs_you_text(cx).opacity(0.5))
                    .text_size(px(style::size::SMALL))
                    .line_height(px(17.))
                    .text_color(style::needs_you_text(cx)),
                rules::FULL_ACCESS,
                gpui_kit::Role::GenericContainer,
            )
            .child(FULL)
        });
        v_flex()
            .w_full()
            .items_center()
            .child(look::tile(&d.tile, 68.))
            .child(
                h_flex()
                    .max_w_full()
                    .pt(px(12.))
                    .gap(px(9.))
                    .items_center()
                    .justify_center()
                    .child(page_title(d.title.clone()).min_w_0())
                    .children(full),
            )
            .children(d.line.clone().map(|line| {
                div()
                    .pt(px(2.))
                    .text_size(px(14.))
                    .line_height(px(20.))
                    .text_center()
                    .text_color(style::secondary_text(cx))
                    .child(line)
            }))
            .when(main.is_some() || has_thread || d.on.is_some(), |s| {
                s.child(buttons)
            })
            .into_any_element()
    }

    /// What it wants, how things stand till you say, and the two answers.
    fn render_plugin_waits(
        &self,
        pick: &Pick,
        d: &Detail,
        waits: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut buttons = h_flex().flex_wrap().gap(px(8.));
        if let Some(main) = &d.main {
            buttons = buttons.child(self.render_plugin_main(pick, main, cx));
        }
        if let (Some(stay), Pick::Installed(id)) = (&d.stay, pick) {
            let (busy, spinning) = self.plugins_page.busy(pick, "later");
            let id = id.clone();
            buttons = buttons.child(
                PushButton::new("plugin-stay", stay.clone(), STAY_TIP)
                    .busy(spinning)
                    .render(
                        cx,
                        cx.listener(move |this, _: &ClickEvent, _, cx| {
                            if !busy {
                                this.put_off_plugin(id.clone(), cx);
                            }
                        }),
                    ),
            );
        }
        look::card(cx)
            .child(div().child(waits.to_owned()))
            .child(buttons)
            .into_any_element()
    }

    fn render_plugin_main(
        &self,
        pick: &Pick,
        main: &MainButton,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        debug_assert_eq!(
            main.act == Act::AddSuggested,
            matches!(pick, Pick::Suggested(_))
        );
        let (busy, spinning) = self.plugins_page.busy(pick, "main");
        let pick = pick.clone();
        let can = main.blocked.is_none() && !busy;
        blue_button("plugin-main", main.tip.clone(), can, spinning, cx)
            .h(px(30.))
            .px(px(20.))
            .rounded(px(7.))
            .font_semibold()
            .when(can, |s| {
                s.on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                    this.press_plugin_button(pick.clone(), window, cx)
                }))
            })
            .child(main.label)
            .into_any_element()
    }

    /// The thread to see it in: the one used last that has it, on this Mac.
    fn plugin_thread(&self, pick: &Pick, d: &Detail) -> Option<String> {
        let Pick::Installed(id) = pick else {
            return None;
        };
        let p = self.plugins_page.list.plugin(id)?;
        if d.on != Some(true) {
            return None;
        }
        self.threads
            .values()
            .filter(|t| !t.is_remote() && !t.is_archived() && p.in_thread(t))
            .max_by_key(|t| t.activity_ms())
            .map(|t| t.id.clone())
    }

    fn render_plugin_thread_button(
        &self,
        pick: &Pick,
        thread: String,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let panel = match pick {
            Pick::Installed(id) => (self.plugins_page.list.plugin(id)).and_then(|p| p.panel_id()),
            Pick::Suggested(_) => None,
        };
        PushButton::new("plugin-thread", "Open a thread with it", THREAD_TIP).render(
            cx,
            cx.listener(move |this, _: &ClickEvent, window, cx| {
                this.open_thread_from_page(thread.clone(), window, cx);
                let has = this.threads.get(&thread).cloned().zip(panel.clone());
                if let Some((t, panel)) = has {
                    this.show_requested(
                        &RequestedPanel::Section(panel),
                        &RequestedPlace::Usual,
                        &t,
                        cx,
                    );
                }
            }),
        )
    }

    /// Where it's from and its version, then its folder and Remove, all quiet.
    fn render_plugin_foot(&self, pick: &Pick, d: &Detail, cx: &mut Context<Self>) -> AnyElement {
        let words = match &d.version {
            Some(version) => format!("{} \u{00B7} {version}", d.from),
            None => d.from.clone(),
        };
        let mut foot = h_flex()
            .w_full()
            .pt(px(6.))
            .flex_wrap()
            .justify_center()
            .gap(px(12.))
            .text_size(px(style::size::DETAIL))
            .line_height(px(17.))
            .text_color(style::secondary_text(cx))
            .child(div().min_w_0().child(words));
        if let Some(dir) = self.plugins_page.folder(pick) {
            foot = foot.child(
                quiet_link("plugin-folder", FOLDER_TIP, false, cx)
                    .on_click(move |_, _, cx| {
                        crate::files::reveal(&dir, crate::open_gate::Origin::ThisMac, cx)
                    })
                    .child("Open the folder"),
            );
        }
        if let (true, Pick::Installed(id)) = (d.removable, pick) {
            let (busy, spinning) = self.plugins_page.busy(pick, "remove");
            let id = id.clone();
            foot = foot.child(
                quiet_link("plugin-remove", REMOVE_TIP, spinning, cx)
                    .on_click(cx.listener(move |this, _: &ClickEvent, window, cx| {
                        if !busy {
                            this.remove_plugin(id.clone(), window, cx);
                        }
                    }))
                    .child("Remove"),
            );
        }
        foot.into_any_element()
    }

    /// Where it's on, or will be: everywhere if it can be, else the projects
    /// picked, each with a cross, and Add a project.
    fn render_plugin_projects(
        &self,
        pick: &Pick,
        at: &Projects,
        refused: Option<String>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Pick::Installed(id) = pick else {
            return div().into_any_element();
        };
        let (busy, placing) = self.plugins_page.busy(pick, "place");
        let home = crate::files::home_dir();
        let mut rows = v_flex().w_full().child(look::heading(at.title));
        if let Some(everywhere) = at.everywhere {
            let of = id.clone();
            let tip = if everywhere {
                "On in every thread. Turn it off to pick projects"
            } else {
                "On in the projects below. Turn it on for every thread"
            };
            rows = rows.child(
                row(cx)
                    .items_center()
                    .child(div().flex_1().child("Every project"))
                    .child(switch(
                        "plugin-everywhere",
                        everywhere,
                        busy,
                        tip,
                        cx,
                        move |this, on, cx| {
                            this.change_plugin_place(&of, |place| place.everywhere = on, cx)
                        },
                    )),
            );
        }
        if at.everywhere != Some(true) {
            for folder in &at.folders {
                rows = rows.child(self.render_plugin_project(id, folder, busy, &home, cx));
            }
            let (menu_id, taken) = (id.clone(), at.folders.clone());
            let add = PushButton::new(
                "plugin-add-project",
                "Add a project",
                "Pick another project for it to be on in",
            )
            .small()
            .busy(placing)
            .render(
                cx,
                cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    if !busy {
                        let rows = this.plugin_project_menu(&menu_id, &taken);
                        this.open_menu(None, rows, ev.position(), false, window, cx);
                    }
                }),
            );
            rows = rows.child(
                row(cx)
                    .items_center()
                    .child(add)
                    .children(at.note.map(|n| look::quiet(cx).flex_1().min_w_0().child(n))),
            );
        }
        rows.children(refused.map(|m| div().pt(px(6.)).child(look::problem_line(&m, cx))))
            .into_any_element()
    }

    fn render_plugin_project(
        &self,
        id: &str,
        folder: &str,
        busy: bool,
        home: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let name = rules::exact(&threadbear_core::inbox::folder_name(folder));
        let secondary = style::secondary_text(cx);
        let hover = style::hover_fill(cx);
        let (of, gone) = (id.to_owned(), folder.to_owned());
        let cross = tipped!(
            div()
                .flex_none()
                .size(px(20.))
                .rounded(px(5.))
                .flex()
                .items_center()
                .justify_center()
                .when(busy, |s| s.opacity(0.4))
                .when(!busy, |s| s.hover(move |s| s.bg(hover))),
            SharedString::from(format!("plugin-project-off-{folder}")),
            format!("Turn it off for {name}")
        )
        .when(!busy, |s| {
            s.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                this.change_plugin_place(&of, |place| place.remove(&gone), cx)
            }))
        })
        .child(icon("xmark", 10., secondary));
        row(cx)
            .items_center()
            .child(div().flex_none().max_w(relative(0.5)).child(name))
            .child(
                look::quiet(cx)
                    .flex_1()
                    .min_w_0()
                    .child(rules::shown_path(folder, home)),
            )
            .child(cross)
            .into_any_element()
    }

    /// Versions: how each went in and when, and a way back to it.
    fn render_plugin_versions(
        &self,
        pick: &Pick,
        lines: &[VersionLine],
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Pick::Installed(id) = pick else {
            return div().into_any_element();
        };
        let secondary = style::secondary_text(cx);
        v_flex()
            .w_full()
            .child(look::heading("Versions"))
            .children(lines.iter().enumerate().map(|(i, v)| {
                let button = v.button.clone().map(|(label, tip)| {
                    let (busy, spinning) =
                        self.plugins_page.busy(pick, &format!("back:{}", v.digest));
                    let (id, digest) = (id.clone(), v.digest.clone());
                    PushButton::new(("plugin-version", i), label, tip)
                        .small()
                        .busy(spinning)
                        .render(
                            cx,
                            cx.listener(move |this, _: &ClickEvent, _, cx| {
                                if !busy {
                                    this.go_back_plugin(id.clone(), digest.clone(), cx);
                                }
                            }),
                        )
                });
                row(cx)
                    .items_center()
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .flex_wrap()
                            .gap(px(5.))
                            .child(v.text.clone())
                            .children(v.note.map(|n| {
                                div().text_color(secondary).child(format!("\u{00B7} {n}"))
                            })),
                    )
                    .child(look::quiet(cx).flex_none().child(v.when.clone()))
                    .children(button)
            }))
            .into_any_element()
    }

    // ---------------------------------------------------------- the dump

    /// The page in the dump: the rows as they're drawn, the main panel from
    /// the same `Detail` it's drawn from, and the sheet that's up.
    #[cfg(feature = "automation")]
    pub(crate) fn plugins_dump(&self) -> Value {
        let state = &self.plugins_page;
        let list = state.shown();
        let groups: Vec<Value> = list_rows(&list)
            .into_iter()
            .map(|(name, of)| {
                let rows: Vec<Value> = of
                    .into_iter()
                    .map(|r| {
                        let picked = state.picked.as_ref() == Some(&r.pick);
                        json!({ "name": r.name, "line": r.line, "full": r.full, "dot": r.dot, "picked": picked })
                    })
                    .collect();
                json!({ "name": name, "rows": rows })
            })
            .collect();
        let detail = state.detail();
        // `current`: still what the page would ask.
        let sheet = (state.sheet.as_ref()).map(|up| sheet_dump(&up.sheet, state.still_asks(up)));
        let thread = (detail.as_ref()).and_then(|(pick, d)| self.plugin_thread(pick, d));
        json!({
            "on": state.on,
            "loaded": state.loaded,
            "groups": groups,
            "note": self.plugins_note(&list),
            "detail": detail.map(|(_, d)| detail_dump(&d)),
            "thread": thread,
            "sheet": sheet,
            "refusal": state.refusal.as_ref().map(|r| json!({ "message": r.message, "byProjects": r.about_place }))
                .or_else(|| state.list_problem().map(|said| json!({ "message": said, "byProjects": false }))),
            "busy": state.pending.values().map(|p| p.what.as_str()).collect::<Vec<_>>(),
            "adding": state.adding,
            "turningAll": state.turning_all,
        })
    }
}

/// A row of the list, as it's drawn.
struct Row {
    pick: Pick,
    tile: Tile,
    name: String,
    line: String,
    full: bool,
    dot: bool,
}

/// The list, each group with its rows.
fn list_rows(list: &Snapshot) -> Vec<(&'static str, Vec<Row>)> {
    let mut out: Vec<(&'static str, Vec<Row>)> = list
        .groups()
        .into_iter()
        .map(|(group, of)| {
            let rows = of.into_iter().map(|p| Row {
                pick: Pick::Installed(p.id.clone()),
                tile: p.page.tile(),
                name: p.name.clone(),
                line: p.row_line(),
                full: p.full(),
                dot: group == Group::NeedsYou,
            });
            (group.label(), rows.collect())
        })
        .collect();
    if !list.suggested.is_empty() {
        let rows = list.suggested.iter().map(|s| Row {
            pick: Pick::Suggested(s.dir.clone()),
            tile: s.page.tile(),
            name: s.name.clone(),
            line: s.row_line(),
            full: s.access == Access::Full,
            dot: false,
        });
        out.push((SUGGESTED, rows.collect()));
    }
    out
}

#[cfg(feature = "automation")]
fn sections_dump(sections: &[Section]) -> Value {
    let line = |l: &Line| {
        let words = [
            l.new.then_some("+"),
            Some(l.text.as_str()).filter(|t| !t.is_empty()),
            l.strong.as_deref(),
            l.code.as_deref(),
        ];
        json!({
            "text": words.into_iter().flatten().collect::<Vec<_>>().join(" "),
            "note": l.note,
        })
    };
    json!(sections
        .iter()
        .map(|s| json!({
            "title": s.title,
            "lines": s.lines.iter().map(line).collect::<Vec<_>>(),
            "notes": s.notes,
        }))
        .collect::<Vec<_>>())
}

#[cfg(feature = "automation")]
fn sheet_dump(s: &rules::Sheet, current: bool) -> Value {
    json!({
        "title": s.title,
        "from": s.from,
        "full": s.full,
        "sections": sections_dump(&s.sections),
        "cannot": s.cannot,
        "notes": s.notes,
        "confirm": s.confirm,
        "tip": s.confirm_tip,
        "current": current,
    })
}

/// `Detail` for the dump: each line as its words read.
#[cfg(feature = "automation")]
fn detail_dump(d: &Detail) -> Value {
    let projects =
        |p: &Projects| json!({ "everywhere": p.everywhere, "folders": p.folders, "note": p.note });
    json!({
        "title": d.title,
        "icon": d.tile.icon,
        "line": d.line,
        "full": d.full,
        "waits": d.waits,
        "problems": d.problems,
        "notes": d.notes,
        "about": d.about,
        "uses": d.uses.iter().map(|u| u.text.as_str()).collect::<Vec<_>>(),
        "sketch": d.sketch.as_ref().map(|s| json!({
            "buttons": s.buttons, "checks": s.checks,
            "panel": s.panel.as_ref().map(|p| json!({
                "title": p.title, "summary": p.summary, "shows": p.shows,
                "rows": p.items.iter().map(|i| i.title.as_str()).collect::<Vec<_>>(),
            })),
        })),
        "sections": sections_dump(&d.sections),
        "choose": d.choose.as_ref().map(projects),
        "main": d.main.as_ref().map(|m| json!({ "label": m.label, "tip": m.tip, "blocked": m.blocked })),
        "stay": d.stay,
        "on": d.on,
        "projects": d.projects.as_ref().map(projects),
        "versions": d.versions.iter().map(|v| json!({
            "text": v.text, "note": v.note, "when": v.when,
            "button": v.button.as_ref().map(|(label, _)| label),
            "tip": v.button.as_ref().map(|(_, tip)| tip),
        })).collect::<Vec<_>>(),
        "from": d.from,
        "version": d.version,
    })
}

// ---------------------------------------------------------------- the parts

fn page_title(words: String) -> Div {
    div()
        .text_size(px(22.))
        .line_height(px(30.))
        .font_semibold()
        .text_center()
        .child(words)
}

fn centred(what: impl IntoElement) -> Div {
    h_flex().w_full().justify_center().child(what)
}

/// A group's name, a line across, and how many are in it.
/// `button` goes before the count, so the counts line up down the list.
fn group_heading(
    title: &'static str,
    count: usize,
    button: Option<AnyElement>,
    p: &Palette,
) -> Div {
    h_flex()
        .px(px(LEADING))
        .pt(px(18.))
        .pb(px(6.))
        .gap(px(10.))
        .items_center()
        .text_size(px(style::size::SIDEBAR_HEADING))
        .line_height(px(16.))
        .text_color(p.secondary)
        .child(div().flex_none().font_medium().child(title))
        .child(div().flex_1().h(px(1.)).bg(p.hairline))
        .children(button)
        .child(
            div()
                .flex_none()
                .text_size(px(style::size::SIDEBAR_META))
                .child(count.to_string()),
        )
}

/// A line of a list with something at the end of it, under a hairline.
fn row(cx: &App) -> Div {
    h_flex()
        .w_full()
        .min_h(px(33.))
        .py(px(6.))
        .gap(px(14.))
        .border_t_1()
        .border_color(style::hairline(cx))
        .text_size(px(13.))
        .line_height(px(19.))
}

/// The accent's button. `can` is whether it takes a click, which the caller
/// gives it.
fn blue_button(
    id: &'static str,
    tip: String,
    can: bool,
    spinning: bool,
    cx: &App,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let (fill, ink) = (style::control_accent(cx), style::on_accent_text(cx));
    tipped!(
        h_flex()
            .flex_none()
            .h(px(24.))
            .px(px(12.5))
            .gap(px(6.))
            .rounded(px(5.))
            .items_center()
            .justify_center()
            .text_size(px(13.))
            .line_height(px(style::natural_line(13.)))
            .whitespace_nowrap()
            .bg(fill)
            .text_color(ink)
            .when(!can, |s| s.opacity(0.5))
            .when(can, |s| s.hover(|s| s.opacity(0.9))),
        id,
        tip
    )
    .when(spinning, |s| {
        s.child(Spinner::new().color(ink).with_size(px(11.)))
    })
}

/// Underlined words at the foot, in the colour of what's round them.
fn quiet_link(
    id: &'static str,
    tip: &'static str,
    spinning: bool,
    cx: &App,
) -> gpui_kit::base::ObservedElement<Stateful<Div>> {
    let (ink, fg) = (style::secondary_text(cx), style::label_text(cx));
    tipped!(
        h_flex()
            .flex_none()
            .gap(px(5.))
            .items_center()
            .underline()
            .hover(move |s| s.text_color(fg)),
        id,
        tip
    )
    .when(spinning, |s| {
        s.child(Spinner::new().color(ink).with_size(px(10.)))
    })
}

/// A switch with its tooltip, which moves at once and takes no more clicks
/// until its answer lands.
fn switch(
    id: &'static str,
    on: bool,
    busy: bool,
    tip: &'static str,
    cx: &mut Context<Threadbear>,
    change: impl Fn(&mut Threadbear, bool, &mut Context<Threadbear>) + 'static,
) -> AnyElement {
    let me = cx.entity().downgrade();
    crate::highlights::tipped_as(
        div().id(id).flex_none(),
        tip,
        gpui_kit::Role::GenericContainer,
    )
    .child(
        MacSwitch::new(SharedString::from(format!("{id}-switch")), on)
            .outside_form()
            .disabled(busy)
            .on_change(move |on, _, cx| {
                me.update(cx, |this, cx| change(this, on, cx)).ok();
            }),
    )
    .into_any_element()
}

/// The script's `plugins`: `"add": "<folder>"` and `"project": "<folder>"`
/// are what the two folder pickers would have answered. Everything else is
/// clicked by its label, as anything is (`click`).
#[cfg(feature = "automation")]
pub(crate) fn automation(
    app: &Entity<Threadbear>,
    cmd: &Value,
    cx: &mut App,
) -> Result<Value, String> {
    if !app.read(cx).plugins_page.on {
        return Err("the runner has no Plugins page".into());
    }
    if let Some(dir) = cmd["add"].as_str() {
        app.update(cx, |t, cx| t.add_plugin_folder(dir.to_owned(), cx));
    }
    if let Some(folder) = cmd["project"].as_str() {
        let Some(Pick::Installed(id)) = app.read(cx).plugins_page.picked.clone() else {
            return Err("no added plugin is picked".into());
        };
        app.update(cx, |t, cx| {
            t.change_plugin_place(&id, |place| place.add(folder), cx)
        });
    }
    Ok(json!("ok"))
}
