//! Which of the Threads list's sections are in it: ticked on and off in the
//! menu from a right-click on the list or a heading (Mike picked A of three,
//! 23 Dec 2026). Only the list leaves them out: what's counted or searched
//! still goes by every section. Saved in desktop-settings.json
//! (`sectionsShown`), section key to shown or not, and only where that isn't
//! how the section comes, so one that starts off can be told from one that
//! was hidden. A key this build doesn't know is kept: a newer build's, or a
//! plugin's that's turned off. The GPUI menu is `section_menu.rs` there.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// The sections that aren't as they come, by key.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SectionChoices(BTreeMap<String, bool>);

/// Whether a section is in the list until Mike says otherwise: all of
/// today's are.
fn starts_shown(_key: &str) -> bool {
    true
}

impl SectionChoices {
    pub fn is_shown(&self, key: &str) -> bool {
        self.0
            .get(key)
            .copied()
            .unwrap_or_else(|| starts_shown(key))
    }

    pub fn set_shown(&mut self, key: &str, shown: bool) {
        if shown == starts_shown(key) {
            self.0.remove(key);
        } else {
            self.0.insert(key.to_owned(), shown);
        }
    }

    /// Whether every section is as it comes, so there's nothing to save.
    pub fn is_default(&self) -> bool {
        self.0.is_empty()
    }
}

/// A section's name, as its heading and the menu say it.
pub fn section_title(key: &str) -> &'static str {
    match key {
        "starred" => "Starred",
        "inbox" => "Inbox",
        "running" => "Running",
        "hibernating" => "Hibernating",
        _ => "Archived",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn showing_a_hidden_section_leaves_nothing_saved() {
        let mut choices = SectionChoices::default();
        choices.set_shown("running", false);
        choices.set_shown("running", false);
        assert!(!choices.is_shown("running"));
        assert!(choices.is_shown("inbox"));
        choices.set_shown("running", true);
        assert!(choices.is_shown("running"));
        assert!(choices.is_default());
    }

    #[test]
    fn a_section_this_build_doesnt_know_is_kept() {
        let mut choices: SectionChoices =
            serde_json::from_str(r#"{"archived":false,"plugin.a.b":true}"#).unwrap();
        choices.set_shown("archived", true);
        choices.set_shown("inbox", false);
        assert_eq!(
            serde_json::to_string(&choices).unwrap(),
            r#"{"inbox":false,"plugin.a.b":true}"#
        );
    }
}
