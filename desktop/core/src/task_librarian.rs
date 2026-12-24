//! The librarian's box on a task: what was asked and answered, the buttons
//! an answer came with, and when the box closes by itself. The app draws it
//! and sends what the moves here say to send
//! (desktop/gpui/src/task_librarian.rs).
//! docs/protocol/task-workspace.md, "Asking the librarian about a task".
use crate::inline_chips::{draft_pieces, DraftPiece};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

/// How long the box stays with nothing happening in it.
pub const QUIET: Duration = Duration::from_secs(60);
/// What the runner takes in one go (`TASK_ASK_TEXT_MAX`).
pub const TEXT_MAX: usize = 1000;
/// The earlier turns the runner reads (`TASK_ASK_TURNS_MAX`).
const TURNS_SENT: usize = 6;

/// A button the answer came with: `changes` is what it does, sent back as
/// it came, and `done` what the box says once it has.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Offer {
    pub label: String,
    pub done: String,
    pub changes: Value,
}

/// `tasks.ask`'s answer.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Reply {
    pub say: Option<String>,
    pub undo: Option<Value>,
    pub offers: Vec<Offer>,
    pub reason: Option<String>,
}

/// Where a question has got to.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// With the runner.
    Asking,
    /// Answered with nothing to press.
    Said,
    /// Answered, its buttons waiting to be pressed.
    Offering(Vec<Offer>),
    /// That button's change is being made; the others wait.
    Making { offers: Vec<Offer>, at: usize },
    /// A change was made, and this puts it back.
    Changed { undo: Value },
    /// Undo pressed.
    PuttingBack { undo: Value },
}

/// One thing asked, and what came of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Turn {
    pub asked: String,
    pub said: String,
    /// It couldn't be answered, or a press didn't work: why.
    pub problem: Option<String>,
    pub step: Step,
}

/// The conversation. Only the newest turn can have anything to press: a
/// question asked over the buttons of the last one leaves them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Talk {
    pub turns: Vec<Turn>,
}

impl Talk {
    /// Something is with the runner, so nothing else can be asked or pressed.
    pub fn is_busy(&self) -> bool {
        self.turns.last().is_some_and(|t| {
            matches!(
                t.step,
                Step::Asking | Step::Making { .. } | Step::PuttingBack { .. }
            )
        })
    }

    /// A question goes to the runner. None when it's blank or another is
    /// still out; else the earlier turns, as `tasks.ask` takes them.
    pub fn ask(&mut self, text: &str) -> Option<(String, Vec<Value>)> {
        let asked: String = text.trim().chars().take(TEXT_MAX).collect();
        if asked.is_empty() || self.is_busy() {
            return None;
        }
        let answered: Vec<Value> = self
            .turns
            .iter()
            .filter(|t| !t.said.is_empty())
            .map(|t| serde_json::json!({ "asked": t.asked, "said": t.said }))
            .collect();
        if let Some(last) = self.turns.last_mut() {
            last.step = Step::Said;
        }
        self.turns.push(Turn {
            asked: asked.clone(),
            said: String::new(),
            problem: None,
            step: Step::Asking,
        });
        let from = answered.len().saturating_sub(TURNS_SENT);
        Some((asked, answered[from..].to_vec()))
    }

    /// The runner's answer to the question that's out. False when none is.
    pub fn land(&mut self, reply: Reply) -> bool {
        let Some(turn) = self.turns.last_mut().filter(|t| t.step == Step::Asking) else {
            return false;
        };
        turn.said = reply.say.unwrap_or_default();
        turn.problem = match reply.reason {
            None if turn.said.is_empty() => Some("The librarian had no answer. Try again.".into()),
            reason => reason,
        };
        turn.step = match (reply.undo, reply.offers) {
            (Some(undo), _) => Step::Changed { undo },
            (None, offers) if offers.is_empty() => Step::Said,
            (None, offers) => Step::Offering(offers),
        };
        true
    }

    /// One of the buttons pressed: the changes to send. None when it isn't
    /// there to press.
    pub fn press(&mut self, at: usize) -> Option<Value> {
        let turn = self.turns.last_mut()?;
        let Step::Offering(offers) = &turn.step else {
            return None;
        };
        let changes = offers.get(at)?.changes.clone();
        turn.problem = None;
        turn.step = Step::Making {
            offers: offers.clone(),
            at,
        };
        Some(changes)
    }

    /// The buttons turned down: nothing changes.
    pub fn leave(&mut self) -> bool {
        match self.turns.last_mut() {
            Some(turn) if matches!(turn.step, Step::Offering(_)) => {
                turn.said.push_str("\nLeft as it was.");
                turn.problem = None;
                turn.step = Step::Said;
                true
            }
            _ => false,
        }
    }

    /// Undo pressed: the changes that put it back.
    pub fn undo(&mut self) -> Option<Value> {
        let turn = self.turns.last_mut()?;
        let Step::Changed { undo } = &turn.step else {
            return None;
        };
        let undo = undo.clone();
        turn.problem = None;
        turn.step = Step::PuttingBack { undo: undo.clone() };
        Some(undo)
    }

    /// What came of a press or an Undo: the runner's `undo`, or why not. A
    /// press that didn't work can be pressed again. False when none is out.
    pub fn settle(&mut self, result: Result<Value, String>) -> bool {
        let Some(turn) = self.turns.last_mut() else {
            return false;
        };
        let (step, line) = match (&turn.step, &result) {
            (Step::Making { offers, at }, Ok(undo)) => (
                Step::Changed { undo: undo.clone() },
                offers.get(*at).map(|o| o.done.clone()),
            ),
            (Step::Making { offers, .. }, Err(_)) => (Step::Offering(offers.clone()), None),
            (Step::PuttingBack { .. }, Ok(_)) => (Step::Said, Some("Put back as it was.".into())),
            (Step::PuttingBack { undo }, Err(_)) => (Step::Changed { undo: undo.clone() }, None),
            _ => return false,
        };
        if let Some(line) = line.filter(|l| !l.is_empty()) {
            if !turn.said.is_empty() {
                turn.said.push('\n');
            }
            turn.said.push_str(&line);
        }
        turn.problem = result.err();
        turn.step = step;
        true
    }
}

/// Whether the box goes by itself now. Never while an answer is on its way,
/// something's half typed, a button waits to be pressed, the pointer's over
/// it or the app isn't in front, as each means it isn't finished with.
pub fn closes_itself(
    talk: &Talk,
    typed: bool,
    over: bool,
    in_front: bool,
    quiet: Duration,
) -> bool {
    let waiting = talk.is_busy()
        || talk
            .turns
            .last()
            .is_some_and(|t| matches!(t.step, Step::Offering(_)));
    quiet >= QUIET && !waiting && !typed && !over && in_front
}

/// A piece of an answer: words, or another task by id with its title.
#[derive(Clone, Debug, PartialEq)]
pub enum Piece {
    Words(String),
    Task { id: String, title: String },
}

/// A line of an answer cut at the tasks it names, `[#31 Title](task:t_…)`.
pub fn list_answer_pieces(line: &str) -> Vec<Piece> {
    let mut out: Vec<Piece> = Vec::new();
    for piece in draft_pieces(line, 0) {
        let piece = match piece {
            DraftPiece::Words(words) => Piece::Words(words),
            DraftPiece::Mention(m, raw) => match m.url.strip_prefix("task:") {
                Some(id) => Piece::Task {
                    id: id.to_owned(),
                    title: m.title,
                },
                None => Piece::Words(raw),
            },
            DraftPiece::Picture(_) => continue,
        };
        match (out.last_mut(), piece) {
            (Some(Piece::Words(before)), Piece::Words(more)) => before.push_str(&more),
            (_, piece) => out.push(piece),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asked(text: &str) -> Talk {
        let mut talk = Talk::default();
        talk.ask(text).expect("goes");
        talk
    }

    fn offered() -> Talk {
        let mut talk = asked("isn't this a duplicate?");
        talk.land(Reply {
            say: Some("Yes.".into()),
            offers: vec![Offer {
                label: "Merge #31 into this".into(),
                done: "Merged.".into(),
                changes: json!([1]),
            }],
            ..Reply::default()
        });
        talk
    }

    #[test]
    fn a_change_is_said_and_can_be_put_back_once() {
        let mut talk = asked("  move it to Friday ");
        assert_eq!(talk.turns[0].asked, "move it to Friday");
        assert!(talk.is_busy());
        assert_eq!(talk.ask("and this"), None, "one at a time");
        assert!(talk.land(Reply {
            say: Some("Moved.".into()),
            undo: Some(json!(["back"])),
            ..Reply::default()
        }));
        assert_eq!(talk.undo(), Some(json!(["back"])));
        assert_eq!(talk.undo(), None, "already going");
        assert!(talk.settle(Ok(json!([]))));
        assert_eq!(talk.turns[0].said, "Moved.\nPut back as it was.");
        assert_eq!(talk.turns[0].step, Step::Said);
        assert_eq!(talk.undo(), None);
    }

    #[test]
    fn a_button_does_its_change_or_can_be_pressed_again() {
        let mut talk = offered();
        assert_eq!(talk.press(4), None);
        assert_eq!(talk.press(0), Some(json!([1])));
        assert_eq!(talk.press(0), None, "not twice");
        assert!(talk.settle(Err("It changed meanwhile.".into())));
        assert_eq!(
            talk.turns[0].problem.as_deref(),
            Some("It changed meanwhile.")
        );
        assert_eq!(talk.press(0), Some(json!([1])));
        assert!(talk.settle(Ok(json!(["back"]))));
        assert_eq!(talk.turns[0].said, "Yes.\nMerged.");
        assert_eq!(talk.turns[0].problem, None);
        assert_eq!(talk.undo(), Some(json!(["back"])));
    }

    #[test]
    fn turning_the_buttons_down_or_asking_on_leaves_nothing_to_press() {
        let mut talk = offered();
        assert!(talk.leave());
        assert!(!talk.leave());
        assert_eq!(talk.press(0), None);
        let mut talk = offered();
        let (_, turns) = talk.ask("which came first?").expect("goes");
        assert_eq!(
            turns,
            vec![json!({"asked": "isn't this a duplicate?", "said": "Yes."})]
        );
        assert_eq!(talk.turns[0].step, Step::Said);
    }

    #[test]
    fn an_unanswered_question_says_why_and_is_not_sent_again_as_a_turn() {
        let mut talk = asked("hello?");
        assert!(talk.land(Reply {
            reason: Some("No room.".into()),
            ..Reply::default()
        }));
        assert_eq!(talk.turns[0].problem.as_deref(), Some("No room."));
        assert!(!talk.land(Reply::default()), "nothing is out");
        assert_eq!(talk.ask("again").map(|(_, turns)| turns), Some(vec![]));
        assert!(talk.land(Reply::default()));
        assert!(talk.turns[1].problem.is_some(), "never a blank answer");
    }

    #[test]
    fn it_closes_itself_only_once_it_is_finished_with() {
        let quiet = QUIET;
        let empty = Talk::default();
        assert!(closes_itself(&empty, false, false, true, quiet));
        assert!(!closes_itself(&empty, false, false, true, quiet / 2));
        assert!(!closes_itself(&empty, true, false, true, quiet), "typing");
        assert!(!closes_itself(&empty, false, true, true, quiet), "pointer");
        assert!(!closes_itself(&empty, false, false, false, quiet), "away");
        assert!(!closes_itself(&asked("hm"), false, false, true, quiet));
        let mut talk = offered();
        assert!(!closes_itself(&talk, false, false, true, quiet), "to press");
        talk.leave();
        assert!(closes_itself(&talk, false, false, true, quiet));
    }

    #[test]
    fn an_answer_names_tasks_among_its_words() {
        assert_eq!(
            list_answer_pieces("Yes, [#31 Fix \\[beta\\]](task:t_ab12cd34ef) is it."),
            vec![
                Piece::Words("Yes, ".into()),
                Piece::Task {
                    id: "t_ab12cd34ef".into(),
                    title: "#31 Fix [beta]".into()
                },
                Piece::Words(" is it.".into()),
            ]
        );
    }
}
