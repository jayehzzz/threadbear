//! A running council's stage bar (protocol threads.md, "A council"): four
//! dots on a line, Alone, Measuring, Attacks and Chair, with the one it's at
//! lit, a short line per model, the minutes so far, and Finish now and Stop.
//! The runner sends `council` on the thread's summary while one runs and
//! drops it once it ends. Mike picked this over a live group chat and over
//! a status note per stage (20 Dec 2026).

use serde::Deserialize;

/// The thread summary's `council`, read leniently: a stage this app doesn't
/// know lights no dot, and the rest still draws.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CouncilProgress {
    #[serde(default)]
    pub stage: String,
    #[serde(default)]
    pub started_at: String,
    /// Only from round 3, which loops back through Measuring and Attacks.
    #[serde(default)]
    pub round: Option<u32>,
    /// Finish now was pressed: the chair decides on what there is.
    #[serde(default)]
    pub finishing: bool,
    /// Finish now would do something: before the chair, not yet pressed.
    #[serde(default)]
    pub can_finish: bool,
    #[serde(default)]
    pub models: Vec<CouncilModel>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct CouncilModel {
    #[serde(default)]
    pub name: String,
    /// The runner's own short line ("Grok running Evidence 1").
    #[serde(default)]
    pub status: String,
    /// Working now.
    #[serde(default)]
    pub active: bool,
    /// Dropped out, ran short or gave no reply.
    #[serde(default)]
    pub out: bool,
}

/// The four stages in order, as the bar labels them. The answer itself is
/// the thread's next reply, so it has no dot.
pub const STAGES: [(&str, &str); 4] = [
    ("alone", "Alone"),
    ("measuring", "Measuring"),
    ("attacks", "Attacks"),
    ("chair", "Chair"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StageMark {
    Done,
    Now,
    Ahead,
}

/// What a press on the bar asked for, until the runner's next summary says
/// it took (Finish now: `finishing`; Stop: no `council`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CouncilPress {
    Finish,
    Stop,
}

impl CouncilPress {
    /// The message it sends, as typing it would.
    pub fn command(self) -> &'static str {
        match self {
            Self::Finish => "/council finish",
            Self::Stop => "/council stop",
        }
    }
}

pub const FINISH_TIP: &str =
    "Stop what's still working and have the chair decide on what there is so far.";
pub const STOP_TIP: &str = "End the council now, with no answer.";

impl CouncilProgress {
    /// Each stage's mark, in STAGES order.
    pub fn marks(&self) -> [StageMark; 4] {
        let at = STAGES.iter().position(|(key, _)| *key == self.stage);
        std::array::from_fn(|i| match at {
            Some(at) if i < at => StageMark::Done,
            Some(at) if i == at => StageMark::Now,
            _ => StageMark::Ahead,
        })
    }

    /// The label under a stage: Attacks says which round from round 3.
    pub fn label(&self, i: usize) -> String {
        let (key, label) = STAGES[i];
        match self.round {
            Some(r) if key == "attacks" && r >= 3 => format!("{label} (round {r})"),
            _ => label.to_owned(),
        }
    }

    /// "16 min so far", from when it started.
    pub fn so_far(&self, now_ms: i64) -> String {
        let Some(start) = crate::inbox::parse_ms(&self.started_at) else {
            return String::new();
        };
        let mins = ((now_ms - start).max(0) / 60_000).max(1);
        if mins < 60 {
            format!("{mins} min so far")
        } else {
            format!("{} h {} min so far", mins / 60, mins % 60)
        }
    }

    /// What the bar says of a press the runner hasn't shown yet, or of
    /// Finish now once it has.
    pub fn pending_words(&self, pressed: Option<CouncilPress>) -> Option<&'static str> {
        match pressed {
            Some(CouncilPress::Stop) => Some("Stopping…"),
            Some(CouncilPress::Finish) => Some("Finishing early…"),
            None if self.finishing => Some("Finishing early"),
            None => None,
        }
    }

    /// Whether Finish now shows, and whether it can be pressed.
    pub fn finish_button(&self, pressed: Option<CouncilPress>) -> Option<bool> {
        (self.can_finish || pressed == Some(CouncilPress::Finish)).then_some(pressed.is_none())
    }

    /// A press stands until the summary shows it took: Finish now once the
    /// runner says it's finishing, Stop once the council is gone.
    pub fn press_taken(&self, pressed: CouncilPress) -> bool {
        match pressed {
            CouncilPress::Finish => self.finishing,
            CouncilPress::Stop => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(stage: &str) -> CouncilProgress {
        serde_json::from_value(serde_json::json!({
            "stage": stage,
            "startedAt": "2026-12-20T10:00:00.000Z",
            "canFinish": true,
            "models": [{ "name": "Grok", "status": "Grok running Evidence 1", "active": true }, { "name": "Codex", "status": "Codex dropped out", "out": true }],
        }))
        .unwrap()
    }

    #[test]
    fn marks_light_the_stage_it_is_at() {
        use StageMark::*;
        assert_eq!(bar("measuring").marks(), [Done, Now, Ahead, Ahead]);
        assert_eq!(bar("chair").marks(), [Done, Done, Done, Now]);
        assert_eq!(
            bar("answer").marks(),
            [Ahead; 4],
            "a stage it doesn't know lights none"
        );
    }

    #[test]
    fn minutes_so_far_and_round_three() {
        let b = bar("attacks");
        let start = crate::inbox::parse_ms(&b.started_at).unwrap();
        assert_eq!(b.so_far(start + 10_000), "1 min so far");
        assert_eq!(b.so_far(start + 16 * 60_000 + 5_000), "16 min so far");
        assert_eq!(b.so_far(start + 75 * 60_000), "1 h 15 min so far");
        assert_eq!(b.label(2), "Attacks");
        let three = CouncilProgress {
            round: Some(3),
            ..b
        };
        assert_eq!(three.label(2), "Attacks (round 3)");
        assert!(three.models[0].active && three.models[1].out);
    }

    #[test]
    fn a_press_shows_at_once_and_stands_until_it_took() {
        let b = bar("alone");
        assert_eq!(b.finish_button(None), Some(true));
        assert_eq!(
            b.finish_button(Some(CouncilPress::Finish)),
            Some(false),
            "shown, not pressable twice"
        );
        assert_eq!(b.pending_words(Some(CouncilPress::Stop)), Some("Stopping…"));
        assert!(!b.press_taken(CouncilPress::Finish));
        let finishing = CouncilProgress {
            finishing: true,
            can_finish: false,
            ..b
        };
        assert!(finishing.press_taken(CouncilPress::Finish));
        assert_eq!(finishing.finish_button(None), None, "gone once taken");
        assert_eq!(finishing.pending_words(None), Some("Finishing early"));
        assert_eq!(CouncilPress::Stop.command(), "/council stop");
    }
}
