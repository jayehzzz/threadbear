//! Which of the left bar's buttons show, and when. Each one Mike can tuck
//! away has a rule: always there, only while it needs him (its accent dot or
//! star), or hidden. Threads and Settings always show, and Finish setting up
//! keeps its own Hide (`setupHidden`). A button whose page or panel is open
//! shows whatever its rule, so what's on screen keeps its lit button. Saved
//! in desktop-settings.json (`leftBar`), button key to rule key, so a newer
//! build's button or rule survives a trip back a version. The GPUI rail
//! draws the buttons, their right-click menus and the Edit left bar popover
//! (`left_bar.rs` there). Mike picked B of three, 19 Dec 2026.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A left-bar button that can be tucked away.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Button {
    Tasks,
    Scheduled,
    Projects,
    Librarian,
    Recipes,
    LivePages,
    /// The quilt (quilt.rs), while its experiment is on.
    Quilt,
    Plugins,
    Updates,
    Usage,
}

impl Button {
    /// In the bar's order, top to foot.
    pub const ALL: [Self; 10] = [
        Self::Tasks,
        Self::Scheduled,
        Self::Projects,
        Self::Librarian,
        Self::Recipes,
        Self::LivePages,
        Self::Quilt,
        Self::Plugins,
        Self::Updates,
        Self::Usage,
    ];

    /// Its name in the saved settings.
    pub fn key(self) -> &'static str {
        match self {
            Self::Tasks => "tasks",
            Self::Scheduled => "scheduled",
            Self::Projects => "projects",
            Self::Librarian => "librarian",
            Self::Recipes => "recipes",
            Self::LivePages => "livePages",
            Self::Quilt => "quilt",
            Self::Plugins => "plugins",
            Self::Updates => "updates",
            Self::Usage => "usage",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Tasks => "Tasks",
            Self::Scheduled => "Scheduled",
            Self::Projects => "Projects",
            Self::Librarian => "Librarian",
            Self::Recipes => "Recipes",
            Self::LivePages => crate::live_pages::TITLE,
            Self::Quilt => crate::quilt::TITLE,
            Self::Plugins => crate::plugins_page::TITLE,
            Self::Updates => "Updates",
            Self::Usage => "Usage",
        }
    }

    /// Its icon, the rail's.
    pub fn symbol(self) -> &'static str {
        match self {
            Self::Tasks => "checklist",
            Self::Scheduled => "clock",
            Self::Projects => "square.stack.3d.up",
            Self::Librarian => "books.vertical",
            Self::Recipes => "book",
            Self::LivePages => "macwindow",
            Self::Quilt => "square.grid.2x2",
            // As Settings' section of the same name.
            Self::Plugins => "shippingbox",
            Self::Updates => "arrow.down.circle",
            Self::Usage => "gauge.with.dots.needle.33percent",
        }
    }

    /// Whether it ever asks for Mike: a needs-you dot or star of its own.
    /// Scheduled, Projects and Live pages only count things, so they're
    /// either there or not.
    pub fn can_need_you(self) -> bool {
        !matches!(self, Self::Scheduled | Self::Projects | Self::LivePages)
    }

    /// Its rule until Mike picks one. The quilt is only there for a new
    /// square, which he picked over always (22 Dec 2026).
    pub fn default_show(self) -> Show {
        match self {
            Self::Quilt => Show::NeedsYou,
            _ => Show::Always,
        }
    }
}

/// When a button shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Show {
    #[default]
    Always,
    NeedsYou,
    Hidden,
}

impl Show {
    pub const ALL: [Self; 3] = [Self::Always, Self::NeedsYou, Self::Hidden];

    pub fn key(self) -> &'static str {
        match self {
            Self::Always => "always",
            Self::NeedsYou => "needsYou",
            Self::Hidden => "hidden",
        }
    }

    fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.key() == key)
    }

    /// Its line in a button's menu.
    pub fn menu_label(self) -> &'static str {
        match self {
            Self::Always => "Always Show",
            Self::NeedsYou => "Only When It Needs Me",
            Self::Hidden => "Hide",
        }
    }

    /// Its part of a switch in Edit left bar.
    pub fn short_label(self) -> &'static str {
        match self {
            Self::Always => "Always",
            Self::NeedsYou => "Needs me",
            Self::Hidden => "Hidden",
        }
    }
}

/// Each button's rule, by key. A button missing has its default.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Rules(BTreeMap<String, String>);

impl Rules {
    /// The button's rule. Needs you on a button that never needs Mike (a
    /// hand-edited file) is Always, so it doesn't vanish for good.
    pub fn get(&self, button: Button) -> Show {
        let show = self
            .0
            .get(button.key())
            .and_then(|k| Show::from_key(k))
            .unwrap_or(button.default_show());
        if show == Show::NeedsYou && !button.can_need_you() {
            Show::Always
        } else {
            show
        }
    }

    pub fn set(&mut self, button: Button, show: Show) {
        if show == Show::NeedsYou && !button.can_need_you() {
            return;
        }
        if show == button.default_show() {
            self.0.remove(button.key());
        } else {
            self.0
                .insert(button.key().to_owned(), show.key().to_owned());
        }
    }

    /// How many buttons aren't as they come, for the bar's tip.
    pub fn tucked(&self) -> usize {
        Button::ALL
            .into_iter()
            .filter(|b| self.get(*b) != b.default_show())
            .count()
    }
}

/// Whether a button with `show` is drawn: `needs_you` is its accent dot or
/// star lit, `open` its page or panel on show.
pub fn shows(show: Show, needs_you: bool, open: bool) -> bool {
    open || match show {
        Show::Always => true,
        Show::NeedsYou => needs_you,
        Show::Hidden => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_button_with_no_rule_always_shows() {
        let rules = Rules::default();
        for button in Button::ALL {
            assert_eq!(rules.get(button), button.default_show());
        }
        assert_eq!(rules.get(Button::Tasks), Show::Always);
        assert_eq!(rules.tucked(), 0);
    }

    #[test]
    fn the_quilt_is_there_for_a_new_square_unless_kept() {
        let mut rules = Rules::default();
        assert_eq!(rules.get(Button::Quilt), Show::NeedsYou);
        // Always is a choice there, so it's kept.
        rules.set(Button::Quilt, Show::Always);
        assert_eq!(rules.get(Button::Quilt), Show::Always);
        assert_ne!(rules, Rules::default());
        rules.set(Button::Quilt, Show::NeedsYou);
        assert_eq!(rules, Rules::default());
    }

    #[test]
    fn needs_you_shows_only_while_it_needs_you_or_is_open() {
        assert!(!shows(Show::NeedsYou, false, false));
        assert!(shows(Show::NeedsYou, true, false));
        assert!(shows(Show::NeedsYou, false, true));
    }

    #[test]
    fn a_hidden_button_comes_back_while_its_page_is_open() {
        assert!(!shows(Show::Hidden, true, false));
        assert!(shows(Show::Hidden, false, true));
        assert!(shows(Show::Always, false, false));
    }

    #[test]
    fn setting_always_forgets_the_rule() {
        let mut rules = Rules::default();
        rules.set(Button::Recipes, Show::NeedsYou);
        assert_eq!(rules.get(Button::Recipes), Show::NeedsYou);
        assert_eq!(rules.tucked(), 1);
        rules.set(Button::Recipes, Show::Always);
        assert_eq!(rules, Rules::default());
    }

    #[test]
    fn a_button_that_never_needs_you_cant_be_set_to_needs_you() {
        let mut rules = Rules::default();
        rules.set(Button::Projects, Show::NeedsYou);
        assert_eq!(rules.get(Button::Projects), Show::Always);
        // Nor read as it from a hand-edited file.
        let rules: Rules = serde_json::from_str(r#"{"projects":"needsYou"}"#).unwrap();
        assert_eq!(rules.get(Button::Projects), Show::Always);
    }

    #[test]
    fn plugins_can_need_you() {
        let mut rules = Rules::default();
        rules.set(Button::Plugins, Show::NeedsYou);
        assert_eq!(rules.get(Button::Plugins), Show::NeedsYou);
    }

    #[test]
    fn a_newer_builds_buttons_and_rules_survive_a_round_trip() {
        let json = r#"{"inbox2":"hidden","recipes":"sometimes","usage":"hidden"}"#;
        let rules: Rules = serde_json::from_str(json).unwrap();
        assert_eq!(rules.get(Button::Recipes), Show::Always);
        assert_eq!(rules.get(Button::Usage), Show::Hidden);
        let back: serde_json::Value = serde_json::to_value(&rules).unwrap();
        assert_eq!(
            back,
            serde_json::from_str::<serde_json::Value>(json).unwrap()
        );
    }
}
