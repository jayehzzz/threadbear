// Settings › Plugins: load local agent-plugins.org
// v1.0.0 folders, approve their MCP servers, toggle them on or off, and
// inspect their skills, MCP servers and validation diagnostics.
use super::{plain_note, row_with, section, SettingsWindow};
use crate::a11y::A11yRole as _;
use crate::highlights::tipped;
use crate::push_button::PushButton;
use crate::spinner::Spinner;
use crate::style::px;
use crate::tips::Tip as _;
use crate::{call, icons, style};
use gpui_kit::base::TestSupportExt as _;
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::collections::HashSet;
use threadbear_core::agent_plugins::{PluginEntry, PluginsSnapshot, TrustState};
use threadbear_core::new_thread::abbreviate_home;

/// Plugins tab state while the Settings window is open.
#[derive(Default)]
pub(crate) struct PluginsDraft {
    pub(super) snapshot: Option<PluginsSnapshot>,
    loaded: bool,
    unsupported: bool,
    error: Option<String>,
    adding: bool,
    reloading: bool,
    busy_ids: HashSet<String>,
    expanded: HashSet<String>,
    asked: bool,
    was_connected: bool,
    seen_rev: u64,
}

/// Opens a plugin's own page, in the main window.
fn show_on_plugins_page(id: String, cx: &mut App) {
    let Some(app) = cx
        .try_global::<super::SettingsApp>()
        .and_then(|a| a.0.upgrade())
    else {
        return;
    };
    let main = app.read(cx).main_window;
    cx.activate(true);
    main.update(cx, |_, window, cx| {
        window.activate_window();
        app.update(cx, |app, cx| app.show_plugin(id, cx));
    })
    .ok();
}

impl SettingsWindow {
    fn plugins_connected(&self, cx: &App) -> bool {
        self.app.upgrade().is_some_and(|a| a.read(cx).connected())
    }

    fn plugins_on_show(&mut self, cx: &mut Context<Self>) {
        let connected = self.plugins_connected(cx);
        let app_rev = self
            .app
            .upgrade()
            .map_or(0, |a| a.read(cx).agent_plugins_rev);
        if connected
            && (!self.plugins.asked
                || !self.plugins.was_connected
                || app_rev != self.plugins.seen_rev)
        {
            // A reload because the runner published a change keeps any error
            // on show ("changed since it was shown" publishes as it refuses).
            let fresh = !self.plugins.asked || !self.plugins.was_connected;
            self.plugins.asked = true;
            self.plugins.seen_rev = app_rev;
            self.load_plugins(fresh, cx);
        }
        self.plugins.was_connected = connected;
    }

    pub(super) fn plugins_hidden(&mut self) {
        self.plugins.asked = false;
    }

    fn load_plugins(&mut self, fresh: bool, cx: &mut Context<Self>) {
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "plugins.list", json!({})).await;
            this.update(cx, |this, cx| {
                match res {
                    Ok(v) => {
                        this.plugins.snapshot = Some(PluginsSnapshot::decode(&v));
                        this.plugins.loaded = true;
                        this.plugins.unsupported = false;
                        if fresh {
                            this.plugins.error = None;
                        }
                    }
                    Err(e) if e.code == -32601 => {
                        this.plugins.unsupported = true;
                        this.plugins.loaded = true;
                    }
                    Err(e) => {
                        this.plugins.error = Some(e.message);
                        this.plugins.loaded = true;
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn add_plugin_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.plugins.adding {
            return;
        }
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some("Add plugin".into()),
        });
        let client = self.client.clone();
        cx.spawn_in(window, async move |this, cx| {
            let Ok(Ok(Some(mut picked))) = paths.await else {
                return;
            };
            let Some(path) = picked.pop() else {
                return;
            };
            let dir = path.to_string_lossy().to_string();
            let started = this
                .update(cx, |this, cx| {
                    this.plugins.adding = true;
                    this.plugins.error = None;
                    cx.notify();
                })
                .is_ok();
            if !started {
                return;
            }
            let res = call(client, "plugins.add", json!({ "dir": dir })).await;
            this.update(cx, |this, cx| {
                this.plugins.adding = false;
                match res {
                    Ok(v) => {
                        let list = v.get("list").unwrap_or(&v);
                        this.plugins.snapshot = Some(PluginsSnapshot::decode(list));
                        if let Some(id) = v
                            .get("plugin")
                            .and_then(|p| p.get("id"))
                            .and_then(|s| s.as_str())
                        {
                            this.plugins.expanded.insert(id.to_owned());
                        }
                        this.plugins.error = None;
                    }
                    Err(e) => this.plugins.error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn reload_plugins(&mut self, cx: &mut Context<Self>) {
        if self.plugins.reloading {
            return;
        }
        self.plugins.reloading = true;
        self.plugins.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "plugins.reload", json!({})).await;
            this.update(cx, |this, cx| {
                this.plugins.reloading = false;
                match res {
                    Ok(v) => {
                        this.plugins.snapshot = Some(PluginsSnapshot::decode(&v));
                        this.plugins.error = None;
                    }
                    Err(e) => this.plugins.error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn toggle_plugin_enabled(&mut self, id: String, enabled: bool, cx: &mut Context<Self>) {
        if self.plugins.busy_ids.contains(&id) {
            return;
        }
        // Optimistic update so the switch moves straight away.
        if let Some(snap) = &mut self.plugins.snapshot {
            if let Some(p) = snap.plugins.iter_mut().find(|p| p.id == id) {
                p.enabled = enabled;
            }
        }
        self.plugins.busy_ids.insert(id.clone());
        self.plugins.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(
                client,
                "plugins.setEnabled",
                json!({ "id": id, "enabled": enabled }),
            )
            .await;
            this.update(cx, |this, cx| {
                this.plugins.busy_ids.remove(&id);
                match res {
                    Ok(v) => {
                        this.plugins.snapshot = Some(PluginsSnapshot::decode(&v));
                        this.plugins.error = None;
                    }
                    Err(e) => {
                        this.plugins.error = Some(e.message);
                        this.load_plugins(false, cx);
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn trust_plugin(&mut self, id: String, digest: Option<String>, cx: &mut Context<Self>) {
        if self.plugins.busy_ids.contains(&id) {
            return;
        }
        self.plugins.busy_ids.insert(id.clone());
        self.plugins.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let mut params = json!({ "id": id, "enable": true });
            if let Some(digest) = digest {
                params["digest"] = json!(digest);
            }
            let res = call(client, "plugins.trust", params).await;
            this.update(cx, |this, cx| {
                this.plugins.busy_ids.remove(&id);
                match res {
                    Ok(v) => {
                        this.plugins.snapshot = Some(PluginsSnapshot::decode(&v));
                        this.plugins.error = None;
                    }
                    Err(e) => this.plugins.error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn remove_plugin(&mut self, id: String, cx: &mut Context<Self>) {
        if self.plugins.busy_ids.contains(&id) {
            return;
        }
        self.plugins.busy_ids.insert(id.clone());
        self.plugins.error = None;
        cx.notify();
        let client = self.client.clone();
        cx.spawn(async move |this, cx| {
            let res = call(client, "plugins.remove", json!({ "id": id })).await;
            this.update(cx, |this, cx| {
                this.plugins.busy_ids.remove(&id);
                this.plugins.expanded.remove(&id);
                match res {
                    Ok(v) => {
                        this.plugins.snapshot = Some(PluginsSnapshot::decode(&v));
                        this.plugins.error = None;
                    }
                    Err(e) => this.plugins.error = Some(e.message),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn render_plugin_row(
        &self,
        plugin: &PluginEntry,
        home: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id = plugin.id.clone();
        let busy = self.plugins.busy_ids.contains(&id);
        let expanded = self.plugins.expanded.contains(&id);
        let secondary = style::secondary_text(cx);
        let tertiary = style::tertiary_label(cx);
        let status_color = if !plugin.valid {
            style::failed(cx)
        } else if plugin.trust_state.needs_trust() {
            crate::activity_panels::system_orange(cx)
        } else if plugin.enabled {
            style::tick_green(cx)
        } else {
            secondary
        };
        let short_dir = abbreviate_home(&plugin.dir, home);
        let subtitle = format!(
            "{} · {} · {}",
            plugin.summary_counts(),
            plugin.status_text(),
            short_dir
        );
        let expand_id = id.clone();
        let expand_tip = if expanded {
            format!("Hide details for {}", plugin.name)
        } else {
            format!("Show skills and MCP servers in {}", plugin.name)
        };
        let label = tipped(
            h_flex()
                .id(SharedString::from(format!("plugin-expand-{id}")))
                .cursor_pointer()
                .gap(px(8.))
                .items_center()
                .min_w_0()
                .flex_1(),
            expand_tip,
        )
        .on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
            if !this.plugins.expanded.remove(&expand_id) {
                this.plugins.expanded.insert(expand_id.clone());
            }
            cx.notify();
        }))
        .child(
            icons::symbol(if expanded {
                "chevron.down"
            } else {
                "chevron.right"
            })
            .with_size(px(11.))
            .text_color(tertiary),
        )
        .child(
            v_flex()
                .min_w_0()
                .flex_1()
                .gap(px(2.))
                .child(
                    h_flex()
                        .gap(px(6.))
                        .items_center()
                        .child(
                            div()
                                .text_size(px(13.))
                                .line_height(px(style::natural_line(13.)))
                                .font_medium()
                                .child(plugin.name.clone()),
                        )
                        .when_some(plugin.version.clone(), |s, v| {
                            s.child(
                                div()
                                    .text_size(px(11.5))
                                    .line_height(px(style::natural_line(11.5)))
                                    .text_color(tertiary)
                                    .child(v),
                            )
                        })
                        .child(
                            div()
                                .text_size(px(11.5))
                                .line_height(px(style::natural_line(11.5)))
                                .text_color(status_color)
                                .child(plugin.status_text()),
                        ),
                )
                .child(
                    div()
                        .text_size(px(11.5))
                        .line_height(px(style::natural_line(11.5)))
                        .text_color(secondary)
                        .truncate()
                        .child(subtitle),
                ),
        );

        let me = cx.entity().downgrade();
        let primary_control: AnyElement = if busy {
            div()
                .px(px(6.))
                .child(Spinner::new().color(secondary).with_size(px(14.)))
                .into_any_element()
        } else if plugin.valid && plugin.on_page && plugin.trust_state.needs_trust() {
            // This row can't show what it does in threads, so it's not the
            // place to say yes to it (Codex's review, 23 Dec 2026).
            let page_id = id.clone();
            PushButton::new(
                SharedString::from(format!("plugin-review-{id}")),
                "Review…",
                format!(
                    "See what {} can do, in Plugins on the left bar",
                    plugin.name
                ),
            )
            .render(cx, move |_, _, cx| {
                show_on_plugins_page(page_id.clone(), cx);
            })
        } else if plugin.valid && plugin.trust_state.needs_trust() {
            let trust_id = id.clone();
            let trust_digest = plugin.digest.clone();
            PushButton::new(
                SharedString::from(format!("plugin-trust-{id}")),
                if plugin.trust_state == TrustState::Changed {
                    "Trust changes"
                } else {
                    "Trust & turn on"
                },
                plugin.trust_tooltip(),
            )
            .render(cx, move |_, _, cx| {
                let trust_id = trust_id.clone();
                let trust_digest = trust_digest.clone();
                me.update(cx, |this, cx| this.trust_plugin(trust_id, trust_digest, cx))
                    .ok();
            })
        } else if plugin.valid {
            let toggle_id = id.clone();
            let tip = if plugin.enabled {
                format!("Turn {} off", plugin.name)
            } else {
                format!("Turn {} on", plugin.name)
            };
            self.switch_owned(
                format!("plugin-toggle-{id}"),
                plugin.enabled,
                tip,
                cx,
                move |_, on, cx| {
                    let toggle_id = toggle_id.clone();
                    let toggle_me = me.clone();
                    cx.defer(move |cx| {
                        toggle_me
                            .update(cx, |this, cx| this.toggle_plugin_enabled(toggle_id, on, cx))
                            .ok();
                    });
                },
            )
        } else {
            div().into_any_element()
        };

        let remove_id = id.clone();
        let remove_tip = format!("Remove {} from Threadbear", plugin.name);
        let remove_btn = div()
            .id(SharedString::from(format!("plugin-remove-{id}")))
            .test_support()
            .a11y_role(Role::Button)
            .aria_label(remove_tip.clone())
            .tip(remove_tip)
            .cursor_pointer()
            .size(px(24.))
            .rounded(px(5.))
            .flex()
            .items_center()
            .justify_center()
            .text_color(secondary)
            .hover(|s| {
                s.bg(style::primary_opacity(cx, 0.06))
                    .text_color(style::failed(cx))
            })
            .when(!busy, |s| {
                s.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
                    this.remove_plugin(remove_id.clone(), cx);
                }))
            })
            .child(icons::symbol("trash").with_size(px(13.)));

        let controls = h_flex()
            .gap(px(8.))
            .items_center()
            .flex_none()
            .child(primary_control)
            .child(remove_btn);

        let top = row_with(label.into_any_element(), controls.into_any_element(), cx);
        if !expanded {
            return top;
        }
        v_flex()
            .child(top)
            .child(render_plugin_details(plugin, cx))
            .into_any_element()
    }

    pub(super) fn render_plugins(
        &mut self,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        self.plugins_on_show(cx);
        let mut sections = Vec::new();
        if self.plugins.unsupported {
            sections.push(plain_note(
                "This runner does not support Agent Plugins yet.",
                cx,
            ));
            return sections;
        }
        let me = cx.entity().downgrade();
        let add_me = me.clone();
        let add_btn = PushButton::new(
            "plugins-add-folder",
            "Add folder…",
            "Choose a local agent-plugins.org plugin folder to add",
        )
        .busy(self.plugins.adding)
        .render(cx, move |_, window, cx| {
            add_me
                .update(cx, |this, cx| this.add_plugin_folder(window, cx))
                .ok();
        });
        let reload_btn = PushButton::new(
            "plugins-reload",
            "Reload",
            "Re-read every plugin's manifest, skills and MCP config from disk",
        )
        .busy(self.plugins.reloading)
        .render(cx, move |_, _, cx| {
            me.update(cx, |this, cx| this.reload_plugins(cx)).ok();
        });

        let header_controls = h_flex().gap(px(8.)).child(reload_btn).child(add_btn);
        let add_row = row_with(
            v_flex()
                .gap(px(2.))
                .child(div().text_size(px(13.)).child("Local plugin folders"))
                .child(
                    div()
                        .text_size(px(11.5))
                        .text_color(style::secondary_text(cx))
                        .child(
                            "Folders containing a portable agent-plugins.org v1.0.0 plugin.json",
                        ),
                )
                .into_any_element(),
            header_controls.into_any_element(),
            cx,
        );

        let home = std::env::var("HOME").unwrap_or_default();
        let mut rows = vec![add_row];
        if !self.plugins.loaded {
            rows.push(plain_note("Loading plugins…", cx));
        } else if let Some(snap) = self.plugins.snapshot.clone() {
            if snap.plugins.is_empty() {
                rows.push(plain_note(
                    "No plugins added yet. Choose a folder with plugin.json (plus optional skills/ and mcp.json) to test it across Claude Code, Codex and OpenCode.",
                    cx,
                ));
            } else {
                for plugin in &snap.plugins {
                    rows.push(self.render_plugin_row(plugin, &home, cx));
                }
            }
        }

        sections.push(section(
            "settings-plugins",
            "Agent plugins",
            "Load portable agent-plugins.org v1.0.0 folders across Claude Code, Codex and OpenCode. Skills and MCP servers stay off until you trust them, and again after the folder changes.",
            "explain how Agent Plugins work or help debug a plugin manifest.",
            rows,
            cx,
        ));

        if let Some(error) = self.plugins.error.clone() {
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
        sections
    }
}

fn render_plugin_details(plugin: &PluginEntry, cx: &App) -> AnyElement {
    let secondary = style::secondary_text(cx);
    let tertiary = style::tertiary_label(cx);
    let mut details = v_flex()
        .px(px(super::ROW_INSET))
        .pb(px(12.))
        .pt(px(2.))
        .gap(px(8.))
        .text_size(px(12.))
        .line_height(px(style::natural_line(12.)));

    if let Some(desc) = &plugin.description {
        details = details.child(div().text_color(secondary).child(desc.clone()));
    }
    details = details.child(
        div()
            .text_color(tertiary)
            .child(format!("Folder: {}", plugin.dir)),
    );
    for err in &plugin.errors {
        details = details.child(
            div()
                .text_color(style::failed(cx))
                .child(format!("Error: {err}")),
        );
    }
    for warn in &plugin.warnings {
        details = details.child(
            div()
                .text_color(crate::activity_panels::system_orange(cx))
                .child(format!("Warning: {warn}")),
        );
    }
    if !plugin.mcp_servers.is_empty() {
        let mut box_el = v_flex().gap(px(3.)).child(
            div()
                .font_medium()
                .text_color(cx.theme().foreground)
                .child(format!("MCP servers ({})", plugin.mcp_servers.len())),
        );
        for srv in &plugin.mcp_servers {
            box_el = box_el.child(
                div()
                    .text_color(secondary)
                    .child(format!("{} ({}): {}", srv.name, srv.transport, srv.detail)),
            );
        }
        details = details.child(box_el);
    }
    if !plugin.skills.is_empty() {
        let shown = plugin.skills.len().min(10);
        let mut box_el = v_flex().gap(px(3.)).child(
            div()
                .font_medium()
                .text_color(cx.theme().foreground)
                .child(format!("Skills ({})", plugin.skills.len())),
        );
        for sk in &plugin.skills[..shown] {
            box_el = box_el.child(
                div()
                    .text_color(secondary)
                    .child(format!("{}: {}", sk.name, sk.description)),
            );
        }
        if plugin.skills.len() > shown {
            box_el = box_el.child(
                div()
                    .text_color(tertiary)
                    .child(format!("+{} more skills", plugin.skills.len() - shown)),
            );
        }
        details = details.child(box_el);
    }
    if !plugin.ignored_extensions.is_empty() {
        details = details.child(div().text_color(tertiary).child(format!(
            "Ignored client extensions: {}",
            plugin.ignored_extensions.join(", ")
        )));
    }
    details.into_any_element()
}
