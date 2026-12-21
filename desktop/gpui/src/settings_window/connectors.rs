// Settings › Connectors. The runner supplies accounts and the catalog together.
use super::{plain_note, row_with, section, SettingsWindow};
use gpui_kit::*;

impl SettingsWindow {
    pub(super) fn render_connectors(&mut self, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let Some(app) = self.app.upgrade() else {
            return vec![plain_note("Not connected to the runner.", cx)];
        };
        let rows = app
            .update(cx, |t, cx| t.connector_rows(cx))
            .into_iter()
            .map(|(label, control)| row_with(label, control, cx))
            .collect();
        vec![section(
            "settings-connectors",
            "Connectors",
            "Add a service once for your agents to use in new sessions. Your account permissions still apply. Connect opens sign-in in your browser. Use Manage or the arrow to change an account.",
            "help me connect a service.",
            rows,
            cx,
        )]
    }

    /// Search: the services' names find it too.
    pub(super) fn connectors_matches(&self, query: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let status = app.read(cx).connectors_panel.status.as_ref();
        let mut extra: Vec<&str> = status
            .iter()
            .flat_map(|s| s.services.iter())
            .map(|s| s.title.as_str())
            .collect();
        extra.extend(["Shared connections", "MCP", "PlugBear"]);
        if let Some(shared) = &app.read(cx).connectors_panel.shared {
            extra.extend(
                shared["services"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s["title"].as_str()),
            );
        }
        threadbear_core::settings_search::matches_section(
            threadbear_core::settings_search::SettingsSection::Connectors,
            query,
            &extra,
        )
    }
}
