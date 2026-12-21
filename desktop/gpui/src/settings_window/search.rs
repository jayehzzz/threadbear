// Live search across Settings: filters every section (including dynamic
// experiments, shortcuts, pools, runners, plugins, reviewers, private folders
// and paired devices) and renders the real live controls with a clickable
// breadcrumb back to each setting's tab.
use super::{row, section_with_body_in, SettingsWindow, Tab, ROW_INSET};
use crate::{icons, style};
use gpui_kit::component::{h_flex, v_flex, ActiveTheme as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
// The zoom-aware px (style.rs), in place of GPUI's.
use crate::style::px;
use threadbear_core::keyboard::{self as key_rules, Group as KeyGroup};
use threadbear_core::runner_settings::RunnerSettings;
use threadbear_core::settings_search::{self as rules, SettingsSection};
use threadbear_core::shortcuts::ShortcutCommand;

/// Breadcrumb metadata passed into a section rendered inside Search results:
/// clicking it clears search and jumps straight to that tab.
#[derive(Clone)]
pub(super) struct SearchCrumb {
    pub(super) tab: Tab,
    pub(super) target: WeakEntity<SettingsWindow>,
}

/// How many matching keyboard shortcuts to show inline inside Search before
/// linking to the full Keyboard tab.
const MAX_INLINE_SHORTCUTS: usize = 8;

impl SettingsWindow {
    pub(super) fn search_query(&self, cx: &App) -> String {
        self.search.read(cx).value().trim().to_owned()
    }

    pub(super) fn clear_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.search.read(cx).value().is_empty() {
            self.search
                .update(cx, |s, cx| s.set_value(String::new(), window, cx));
        }
        window.set_window_title(self.tab.title());
    }

    pub(super) fn set_search_text(
        &mut self,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.search
            .update(cx, |s, cx| s.set_value(text.to_owned(), window, cx));
        let title = if text.trim().is_empty() {
            self.tab.title()
        } else {
            "Search"
        };
        window.set_window_title(title);
        self.scroll
            .set_offset(point(gpui_kit::px(0.), gpui_kit::px(0.)));
        cx.notify();
    }

    fn crumb(&self, tab: Tab, cx: &Context<Self>) -> SearchCrumb {
        SearchCrumb {
            tab,
            target: cx.entity().downgrade(),
        }
    }

    /// Collects the section titles that match `query` (used by automation dump).
    #[cfg(feature = "automation")]
    pub(super) fn search_result_titles(
        &self,
        query: &str,
        settings: Option<&RunnerSettings>,
        cx: &App,
    ) -> Vec<String> {
        let mut titles = Vec::new();
        if let Some(s) = settings {
            if rules::matches_section(SettingsSection::NewThreads, query, &[&s.default_cwd]) {
                titles.push(SettingsSection::NewThreads.title().to_owned());
            }
            if self.usage_matches(query, s, cx) {
                titles.push(SettingsSection::Usage.title().to_owned());
            }
            if s.keep_awake.is_some() && rules::matches_section(SettingsSection::Sleep, query, &[])
            {
                titles.push(SettingsSection::Sleep.title().to_owned());
            }
            if s.outside_hold.is_some()
                && rules::matches_section(SettingsSection::Emails, query, &[])
            {
                titles.push(SettingsSection::Emails.title().to_owned());
            }
        }
        if rules::matches_section(SettingsSection::Quitting, query, &[]) {
            titles.push(SettingsSection::Quitting.title().to_owned());
        }
        if let Some(s) = settings {
            if s.bring_in_supported
                && self.app.upgrade().is_some_and(|a| a.read(cx).upstream_on)
                && rules::matches_section(SettingsSection::Updates, query, &[])
            {
                titles.push(SettingsSection::Updates.title().to_owned());
            }
        }
        if rules::matches_section(SettingsSection::Appearance, query, &[]) {
            titles.push(SettingsSection::Appearance.title().to_owned());
        }
        if rules::matches_section(SettingsSection::Panels, query, &[]) {
            titles.push(SettingsSection::Panels.title().to_owned());
        }
        if rules::matches_section(SettingsSection::MessageBox, query, &[]) {
            titles.push(SettingsSection::MessageBox.title().to_owned());
        }
        if rules::matches_section(SettingsSection::Notifications, query, &[]) {
            titles.push(SettingsSection::Notifications.title().to_owned());
        }
        if settings.and_then(|s| s.quiet_inbox).is_some()
            && rules::matches_section(SettingsSection::QuietInbox, query, &[])
        {
            titles.push(SettingsSection::QuietInbox.title().to_owned());
        }
        if !self.matching_shortcuts(query, cx).is_empty()
            || rules::matches_section(SettingsSection::Keyboard, query, &[])
        {
            titles.push(SettingsSection::Keyboard.title().to_owned());
        }
        if self
            .app
            .upgrade()
            .is_some_and(|a| a.read(cx).standing_instructions.is_some())
            && rules::matches_section(SettingsSection::Instructions, query, &[])
        {
            titles.push(SettingsSection::Instructions.title().to_owned());
        }
        if let Some(s) = settings {
            if s.lab_review_supported && self.code_review_matches(query, s) {
                titles.push(SettingsSection::CodeReview.title().to_owned());
            }
            if s.pr_auto_fix.is_some()
                && rules::matches_section(SettingsSection::PullRequests, query, &[])
            {
                titles.push(SettingsSection::PullRequests.title().to_owned());
            }
            if s.pool_supported && rules::matches_section(SettingsSection::SmallJobs, query, &[]) {
                titles.push(SettingsSection::SmallJobs.title().to_owned());
            }
            if self.private_folders_matches(query, s) {
                titles.push(SettingsSection::PrivateFolders.title().to_owned());
            }
        }
        if self.pools_matches(query, cx) {
            titles.push(SettingsSection::Pools.title().to_owned());
        }
        if self.plugins_matches(query) {
            titles.push(SettingsSection::Plugins.title().to_owned());
        }
        if self.connectors_matches(query, cx) {
            titles.push(SettingsSection::Connectors.title().to_owned());
        }
        if self.runners_matches(query, cx) {
            titles.push(SettingsSection::Runners.title().to_owned());
        }
        if rules::matches_section(SettingsSection::RunnerVersion, query, &[]) {
            titles.push(SettingsSection::RunnerVersion.title().to_owned());
        }
        if self.devices_matches(query) {
            titles.push(Tab::Devices.title().to_owned());
        }
        if settings.and_then(|s| s.full_sync).is_some()
            && rules::matches_section(SettingsSection::FullSync, query, &[])
        {
            titles.push(SettingsSection::FullSync.title().to_owned());
        }
        if let Some(s) = settings {
            if self.experiments_matches(query, s) {
                titles.push(SettingsSection::Experiments.title().to_owned());
            }
        }
        if rules::matches_section(SettingsSection::ActivityLog, query, &[]) {
            titles.push(SettingsSection::ActivityLog.title().to_owned());
        }
        if rules::matches_section(SettingsSection::WebRuntime, query, &[]) {
            titles.push(SettingsSection::WebRuntime.title().to_owned());
        }
        titles
    }

    pub(super) fn render_search(
        &mut self,
        query: &str,
        settings: Option<&RunnerSettings>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let mut results: Vec<AnyElement> = Vec::new();
        self.push_general_search(query, settings, &mut results, cx);
        self.push_preferences_search(query, settings, &mut results, cx);
        self.push_agents_search(query, settings, window, &mut results, cx);
        self.push_system_search(query, settings, window, &mut results, cx);

        if results.is_empty() {
            results.push(
                div()
                    .id("settings-search-empty")
                    .w_full()
                    .py(px(48.))
                    .flex()
                    .justify_center()
                    .text_size(px(13.))
                    .text_color(style::secondary_text(cx))
                    .child(format!("No settings match \"{query}\"."))
                    .into_any_element(),
            );
        }
        results
    }

    fn push_general_search(
        &mut self,
        query: &str,
        settings: Option<&RunnerSettings>,
        out: &mut Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) {
        if let Some(s) = settings {
            if rules::matches_section(SettingsSection::NewThreads, query, &[&s.default_cwd]) {
                out.push(self.new_threads_section(s, Some(self.crumb(Tab::General, cx)), cx));
            }
            if self.usage_matches(query, s, cx) {
                if let Some(sec) = self.usage_section(s, Some(self.crumb(Tab::General, cx)), cx) {
                    out.push(sec);
                }
            }
            if s.keep_awake.is_some() && rules::matches_section(SettingsSection::Sleep, query, &[])
            {
                if let Some(sec) = self.sleep_section(s, Some(self.crumb(Tab::General, cx)), cx) {
                    out.push(sec);
                }
            }
            if rules::matches_section(SettingsSection::Emails, query, &[]) {
                if let Some(sec) = self.emails_section(s, Some(self.crumb(Tab::General, cx)), cx) {
                    out.push(sec);
                }
            }
        }
        if rules::matches_section(SettingsSection::Quitting, query, &[]) {
            out.push(self.quitting_section(Some(self.crumb(Tab::General, cx)), cx));
        }
        if let Some(s) = settings {
            if s.bring_in_supported
                && self.app.upgrade().is_some_and(|a| a.read(cx).upstream_on)
                && rules::matches_section(SettingsSection::Updates, query, &[])
            {
                if let Some(sec) = self.updates_section(s, Some(self.crumb(Tab::General, cx)), cx) {
                    out.push(sec);
                }
            }
        }
    }

    fn push_preferences_search(
        &mut self,
        query: &str,
        settings: Option<&RunnerSettings>,
        out: &mut Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) {
        if rules::matches_section(SettingsSection::Appearance, query, &[]) {
            out.push(self.appearance_section(Some(self.crumb(Tab::Appearance, cx)), cx));
        }
        if rules::matches_section(SettingsSection::Panels, query, &[]) {
            out.push(self.panels_section(Some(self.crumb(Tab::Appearance, cx)), cx));
        }
        if rules::matches_section(SettingsSection::MessageBox, query, &[]) {
            out.push(self.message_box_section(Some(self.crumb(Tab::Appearance, cx)), cx));
        }
        if rules::matches_section(SettingsSection::Notifications, query, &[]) {
            out.push(self.notifications_section(Some(self.crumb(Tab::Notifications, cx)), cx));
        }
        if let Some(s) = settings {
            if s.quiet_inbox.is_some()
                && rules::matches_section(SettingsSection::QuietInbox, query, &[])
            {
                if let Some(sec) =
                    self.quiet_inbox_section(s, Some(self.crumb(Tab::Notifications, cx)), cx)
                {
                    out.push(sec);
                }
            }
        }
        if let Some(sec) = self.search_keyboard_section(query, self.crumb(Tab::Keyboard, cx), cx) {
            out.push(sec);
        }
    }

    fn push_agents_search(
        &mut self,
        query: &str,
        settings: Option<&RunnerSettings>,
        window: &mut Window,
        out: &mut Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) {
        if rules::matches_section(SettingsSection::Instructions, query, &[]) {
            if let Some(sec) = self.instructions_section(
                false,
                Some(self.crumb(Tab::Instructions, cx)),
                window,
                cx,
            ) {
                out.push(sec);
            }
        }
        if let Some(s) = settings {
            if s.lab_review_supported && self.code_review_matches(query, s) {
                if let Some(sec) =
                    self.code_review_section(s, Some(self.crumb(Tab::CodeReview, cx)), cx)
                {
                    out.push(sec);
                }
            }
            if rules::matches_section(SettingsSection::PullRequests, query, &[]) {
                if let Some(sec) =
                    self.pull_requests_section(s, Some(self.crumb(Tab::CodeReview, cx)), cx)
                {
                    out.push(sec);
                }
            }
            if s.pool_supported && rules::matches_section(SettingsSection::SmallJobs, query, &[]) {
                if let Some(sec) = self.small_jobs_section(s, Some(self.crumb(Tab::Models, cx)), cx)
                {
                    out.push(sec);
                }
            }
            if self.private_folders_matches(query, s) {
                out.push(self.private_folders_section(s, Some(self.crumb(Tab::Models, cx)), cx));
            }
        }
        if self.pools_matches(query, cx) {
            let sections = self.render_pools(window, cx);
            out.push(self.search_tab_group(Tab::Pools, sections, cx));
        }
        if self.plugins_matches(query) {
            let sections = self.render_plugins(window, cx);
            out.push(self.search_tab_group(Tab::Plugins, sections, cx));
        }
    }

    fn push_system_search(
        &mut self,
        query: &str,
        settings: Option<&RunnerSettings>,
        window: &mut Window,
        out: &mut Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) {
        if self.connectors_matches(query, cx) {
            let sections = self.render_connectors(cx);
            out.push(self.search_tab_group(Tab::Connectors, sections, cx));
        }
        if self.runners_matches(query, cx) {
            let sections = self.render_runners(window, cx);
            out.push(self.search_tab_group(Tab::Runners, sections, cx));
        }
        if rules::matches_section(SettingsSection::RunnerVersion, query, &[]) {
            out.push(self.runner_version_section(Some(self.crumb(Tab::Runners, cx)), cx));
        }
        if self.devices_matches(query) {
            let sections = self.render_devices(cx);
            out.push(self.search_tab_group(Tab::Devices, sections, cx));
        }
        if let Some(s) = settings {
            if s.full_sync.is_some()
                && rules::matches_section(SettingsSection::FullSync, query, &[])
            {
                if let Some(sec) = self.full_sync_section(s, Some(self.crumb(Tab::Devices, cx)), cx)
                {
                    out.push(sec);
                }
            }
            if self.experiments_matches(query, s) {
                if let Some(sec) = self.experiments_section(
                    s,
                    Some(query),
                    Some(self.crumb(Tab::Advanced, cx)),
                    cx,
                ) {
                    out.push(sec);
                }
            }
        }
        if rules::matches_section(SettingsSection::ActivityLog, query, &[]) {
            out.push(self.activity_log_section(Some(self.crumb(Tab::Advanced, cx)), cx));
        }
        if rules::matches_section(SettingsSection::WebRuntime, query, &[]) {
            out.push(self.web_runtime_section(Some(self.crumb(Tab::Advanced, cx)), cx));
        }
    }

    fn usage_matches(&self, query: &str, settings: &RunnerSettings, cx: &App) -> bool {
        let model_switch = self.app.upgrade().and_then(|a| {
            let titles = threadbear_core::usage::model_week_titles(&a.read(cx).logins.accounts);
            (!titles.is_empty()).then(|| threadbear_core::usage::model_weeks_switch(&titles))
        });
        if settings.spare_week.is_none() && model_switch.is_none() {
            return false;
        }
        let extra: Vec<&str> = model_switch.as_deref().into_iter().collect();
        rules::matches_section(SettingsSection::Usage, query, &extra)
    }

    fn code_review_matches(&self, query: &str, settings: &RunnerSettings) -> bool {
        let mut extra: Vec<&str> = Vec::new();
        for list in [&settings.lab_reviewers, &settings.lab_panel]
            .into_iter()
            .flatten()
        {
            for r in list {
                extra.push(&r.provider);
                if let Some(m) = r.model.as_deref() {
                    extra.push(m);
                }
            }
        }
        rules::matches_section(SettingsSection::CodeReview, query, &extra)
    }

    fn private_folders_matches(&self, query: &str, settings: &RunnerSettings) -> bool {
        let extra: Vec<&str> = settings
            .private_folders
            .iter()
            .map(String::as_str)
            .collect();
        rules::matches_section(SettingsSection::PrivateFolders, query, &extra)
    }

    fn pools_matches(&self, query: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let t = app.read(cx);
        if t.logins.pools.is_empty() {
            return false;
        }
        let extra: Vec<&str> = t.logins.pools.iter().map(|p| p.title.as_str()).collect();
        rules::matches_section(SettingsSection::Pools, query, &extra)
    }

    fn plugins_matches(&self, query: &str) -> bool {
        let extra: Vec<&str> = self
            .plugins
            .snapshot
            .as_ref()
            .map(|s| {
                s.plugins
                    .iter()
                    .map(|p| p.name.as_str())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        rules::matches_section(SettingsSection::Plugins, query, &extra)
    }

    fn runners_matches(&self, query: &str, cx: &App) -> bool {
        let Some(app) = self.app.upgrade() else {
            return false;
        };
        let t = app.read(cx);
        let extra: Vec<&str> = t
            .remote
            .all_runners
            .iter()
            .map(|r| r.name.as_str())
            .collect();
        rules::matches_section(SettingsSection::DefaultRunner, query, &extra)
            || rules::matches_section(SettingsSection::Runners, query, &extra)
    }

    fn devices_matches(&self, query: &str) -> bool {
        let extra: Vec<&str> = self
            .devices
            .list
            .devices
            .iter()
            .map(|d| d.name.as_str())
            .collect();
        rules::matches_section(SettingsSection::DevicesAdd, query, &extra)
            || rules::matches_section(SettingsSection::DevicesPaired, query, &extra)
    }

    fn experiments_matches(&self, query: &str, settings: &RunnerSettings) -> bool {
        if settings.experiments.is_empty() {
            return false;
        }
        if rules::matches_section(SettingsSection::Experiments, query, &[]) {
            return true;
        }
        settings
            .experiments
            .iter()
            .any(|e| rules::matches_any(query, &e.name, &[&e.id, &e.does]))
    }

    fn matching_shortcuts(&self, query: &str, cx: &App) -> Vec<ShortcutCommand> {
        let bindings = self.bindings(cx);
        KeyGroup::ALL
            .into_iter()
            .flat_map(KeyGroup::commands)
            .filter(|c| key_rules::matches(*c, query, &bindings))
            .collect()
    }

    fn search_keyboard_section(
        &self,
        query: &str,
        crumb: SearchCrumb,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let matched = self.matching_shortcuts(query, cx);
        let section_match = rules::matches_section(SettingsSection::Keyboard, query, &[]);
        if matched.is_empty() && !section_match {
            return None;
        }
        let bindings = self.bindings(cx);
        let mut rows: Vec<AnyElement> = Vec::new();
        if matched.is_empty() {
            let target = crumb.target.clone();
            let open = self.button(
                "settings-search-open-keyboard",
                "Open Keyboard",
                "Open Keyboard settings",
                cx,
                move |_, window, cx| {
                    target
                        .update(cx, |this, cx| this.show(Tab::Keyboard, window, cx))
                        .ok();
                },
            );
            rows.push(row("Keyboard shortcuts", open, cx));
        } else {
            let total = matched.len();
            for cmd in matched.into_iter().take(MAX_INLINE_SHORTCUTS) {
                rows.push(self.shortcut_row(cmd, &bindings, cx));
            }
            if total > MAX_INLINE_SHORTCUTS {
                let target = crumb.target.clone();
                let more_label = format!("Show all {total} in Keyboard");
                let hover = style::primary_opacity(cx, 0.05);
                rows.push(
                    crate::highlights::tipped(
                        h_flex()
                            .id("settings-search-more-keyboard")
                            .min_h(px(34.))
                            .px(px(ROW_INSET))
                            .items_center()
                            .justify_between()
                            .cursor_pointer()
                            .text_size(px(12.5))
                            .text_color(style::secondary_text(cx))
                            .hover(move |s| s.bg(hover)),
                        "Open Keyboard settings",
                    )
                    .on_click(move |_, window, cx| {
                        target
                            .update(cx, |this, cx| this.show(Tab::Keyboard, window, cx))
                            .ok();
                    })
                    .child(more_label)
                    .child(icons::symbol("chevron.right").with_size(px(11.)))
                    .into_any_element(),
                );
            }
        }
        Some(section_with_body_in(
            "settings-search-keyboard",
            "Keyboard",
            "Click any command's key and press a new shortcut to change it.",
            key_rules::ASK,
            Some(crumb),
            super::rows_with_dividers(rows, cx),
            cx,
        ))
    }

    /// Wraps a multi-section tab (Pools, Plugins, Runners, Phone & browser) in
    /// Search with one clickable tab breadcrumb above its sections.
    fn search_tab_group(
        &self,
        tab: Tab,
        sections: Vec<AnyElement>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let target = cx.entity().downgrade();
        let hover = style::primary_opacity(cx, 0.06);
        let (fg, secondary) = (cx.theme().foreground, style::secondary_text(cx));
        let tip = format!("Open {} settings", tab.title());
        let header = crate::highlights::tipped(
            h_flex()
                .id(SharedString::from(format!(
                    "settings-search-group-{}",
                    tab.name()
                )))
                .px(px(ROW_INSET))
                .py(px(3.))
                .gap(px(6.))
                .items_center()
                .rounded(px(6.))
                .cursor_pointer()
                .text_size(px(12.))
                .font_medium()
                .text_color(secondary)
                .hover(move |s| s.bg(hover).text_color(fg)),
            tip,
        )
        .on_click(move |_, window, cx| {
            target
                .update(cx, |this, cx| this.show(tab, window, cx))
                .ok();
        })
        .child(icons::symbol(tab.symbol()).with_size(px(12.)))
        .child(tab.title())
        .child(icons::symbol("chevron.right").with_size(px(10.)));

        v_flex()
            .gap(px(12.))
            .child(h_flex().child(header))
            .children(sections)
            .into_any_element()
    }
}
