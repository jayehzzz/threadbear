// Which computers get this Mac's memory, from Settings > Runners
// (docs/protocol/settings.md, "Shared memory", "Which runners get it";
// `runners.memoryAccess` and `runners.setMemoryAccess`). On, that runner
// gets this Mac's rules and memory notes; off, it gets none and removes the
// copy it has. Never chosen gets none either, and is drawn as off, with a
// Remove its copy button that says off outright: switching it on first, to
// switch it off, would send it everything in between. The words and rules
// are here; the panel (desktop/gpui/src/runners_panel.rs) only draws them.
use serde_json::Value;

pub const HEADING: &str = "Memory";
pub const SWITCH: &str = "Get this Mac's memory";
pub const TURNING_ON: &str = "Switching on…";
pub const TURNING_OFF: &str = "Switching off…";
pub const ON: &str = "Gets your rules and memory notes.";
// An older Threadbear there takes the off but can't remove anything.
pub const OFF: &str =
    "Gets none of them. Its copy is removed when it next checks in on an up to date Threadbear.";
pub const UNSET: &str =
    "Not chosen yet, so it gets none of them. Anything it has from before stays.";
pub const REMOVE: &str = "Remove its copy";
pub const REMOVING: &str = "Removing its copy…";

/// What this Mac has said about one runner.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    On,
    Off,
    /// Never chosen: it gets nothing, and what it has stays as it is.
    Unset,
}

impl Access {
    /// A word this app doesn't know is drawn as not on.
    fn from_word(word: &str) -> Access {
        match word {
            "on" => Access::On,
            "off" => Access::Off,
            _ => Access::Unset,
        }
    }

    pub fn of(on: bool) -> Access {
        if on {
            Access::On
        } else {
            Access::Off
        }
    }
}

/// `runners.memoryAccess`' answer: each other runner's switch by its id, and
/// why this Mac has none to show (a runner key, sync off, an older backend,
/// both memory experiments off), which hides the switch.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Switches {
    pub rows: Vec<(String, Access)>,
    pub blocked: Option<String>,
}

/// One row, as `runners.memoryAccess` lists it or `runners.setMemoryAccess`
/// answers: None without a runner or a word for its switch.
pub fn decode_row(value: &Value) -> Option<(String, Access)> {
    let id = value["runnerId"].as_str().filter(|s| !s.is_empty())?;
    let access = value["access"].as_str()?;
    Some((id.to_owned(), Access::from_word(access)))
}

pub fn decode(value: &Value) -> Switches {
    Switches {
        rows: value["runners"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(decode_row)
            .collect(),
        blocked: value["blocked"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    }
}

/// The switch's tooltip: what on and off each do.
pub fn tip(runner: &str) -> String {
    format!(
        "On: {runner} gets your rules and memory notes. Off: it stops getting them and its copy is removed."
    )
}

/// Remove its copy's tooltip.
pub fn remove_tip(runner: &str) -> String {
    format!(
        "Tell {runner} to delete the rules and memory notes it has from this Mac. It goes on getting none."
    )
}

/// Whether the row has Remove its copy: a runner never chosen may hold a
/// copy from before there was a switch, and this says off without switching
/// it on first. Not while it's being switched on.
pub fn offers_remove(access: Access, going: Option<bool>) -> bool {
    access == Access::Unset && going != Some(true)
}

/// A press of Remove its copy on its way: the button shows it, not the switch.
pub fn removing(access: Access, going: Option<bool>) -> bool {
    access == Access::Unset && going == Some(false)
}

/// The line under the switch. `going` is the click still on its way, and
/// which way.
pub fn line(access: Access, going: Option<bool>) -> &'static str {
    match (going, access) {
        (Some(true), _) => TURNING_ON,
        (Some(false), Access::Unset) => REMOVING,
        (Some(false), _) => TURNING_OFF,
        (None, Access::On) => ON,
        (None, Access::Off) => OFF,
        (None, Access::Unset) => UNSET,
    }
}

/// The switch's state as drawn: the click on its way wins, then the runner's.
pub fn shown_on(access: Access, going: Option<bool>) -> bool {
    going.unwrap_or(access == Access::On)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rows_decode_and_blocked_hides_the_switch() {
        let s = decode(&json!({ "runners": [
            { "runnerId": "bruce", "access": "on" },
            { "runnerId": "cloud", "access": "unset" },
            { "runnerId": "desk", "access": "off" },
            { "runnerId": "later", "access": "paused" },
            { "access": "on" },
            { "runnerId": "nothing-said" },
        ] }));
        assert_eq!(
            s.rows,
            vec![
                ("bruce".to_owned(), Access::On),
                ("cloud".to_owned(), Access::Unset),
                ("desk".to_owned(), Access::Off),
                ("later".to_owned(), Access::Unset),
            ],
            "a row with no runner or no word is dropped, and an unknown word isn't on"
        );
        assert_eq!(s.blocked, None);
        assert_eq!(
            decode(&json!({ "runners": [], "blocked": "Only the main Mac's runner chooses which computers get its memory." }))
                .blocked
                .as_deref(),
            Some("Only the main Mac's runner chooses which computers get its memory.")
        );
        assert_eq!(decode(&json!({})), Switches::default());
    }

    #[test]
    fn the_answer_to_a_click_is_that_runners_row() {
        assert_eq!(
            decode_row(&json!({ "runnerId": "bruce", "access": "off" })),
            Some(("bruce".to_owned(), Access::Off))
        );
        assert_eq!(decode_row(&json!({ "access": "off" })), None);
        assert_eq!(Access::of(true), Access::On);
        assert_eq!(Access::of(false), Access::Off);
    }

    #[test]
    fn never_chosen_is_drawn_off_and_a_click_on_its_way_wins() {
        assert!(shown_on(Access::On, None));
        assert!(!shown_on(Access::Off, None));
        assert!(!shown_on(Access::Unset, None), "default off");
        assert!(shown_on(Access::Unset, Some(true)));
        assert!(!shown_on(Access::On, Some(false)));
        // Refused, the click goes and the line is the runner's own again.
        assert_eq!(line(Access::Unset, Some(true)), TURNING_ON);
        assert_eq!(line(Access::Unset, None), UNSET);
        assert_eq!(line(Access::On, Some(false)), TURNING_OFF);
        assert_eq!(line(Access::On, None), ON);
        assert_eq!(line(Access::Off, None), OFF);
    }

    #[test]
    fn only_a_never_chosen_runner_has_remove_its_copy() {
        assert!(offers_remove(Access::Unset, None));
        assert!(!offers_remove(Access::Off, None), "already told");
        assert!(!offers_remove(Access::On, None));
        assert!(!offers_remove(Access::On, Some(false)), "that's the switch");
        // Pressed: still there, as the spinner, and the line says what's happening.
        assert!(offers_remove(Access::Unset, Some(false)));
        assert!(removing(Access::Unset, Some(false)));
        assert_eq!(line(Access::Unset, Some(false)), REMOVING);
        assert!(
            !shown_on(Access::Unset, Some(false)),
            "the switch never shows on"
        );
        // Being switched on instead: no button to press meanwhile.
        assert!(!offers_remove(Access::Unset, Some(true)));
        assert!(!removing(Access::Unset, Some(true)));
        assert!(!removing(Access::On, Some(false)));
        assert_eq!(
            remove_tip("cloud"),
            "Tell cloud to delete the rules and memory notes it has from this Mac. It goes on getting none."
        );
    }

    #[test]
    fn the_tip_says_what_on_and_off_do() {
        assert_eq!(
            tip("bruce"),
            "On: bruce gets your rules and memory notes. Off: it stops getting them and its copy is removed."
        );
    }
}
