//! What a task's work card shows (the task panel, "Start"): one state, worked
//! out from the task and the thread working on it. The card starts the work,
//! says what the agent is doing, asks its question and offers its result, so
//! nothing here needs the thread open.
//!
//! Ready -> Starting -> Working <-> Asking -> Finished or Stopped -> (Start
//! again) Starting. Only Starting and `sending` are the app's own; the rest
//! follows the runner's thread summary.
use crate::inbox::ThreadSummary;
use crate::project_tasks::{ProjectTask, State, ThreadLive};

/// Why Start can't be pressed yet, in its tooltip.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hold {
    /// The task is still being saved.
    Saving,
    /// Its project, which decides the folder, is still being filled in.
    FillingProject,
    Offline,
}

impl Hold {
    pub fn tip(self) -> &'static str {
        match self {
            Self::Saving => "Saving this task first",
            Self::FillingProject => "Working out this task's project first",
            Self::Offline => "Not connected to the runner",
        }
    }
}

/// A question with answers to press.
#[derive(Clone, Debug, PartialEq)]
pub struct Question {
    /// The ask's own words, as an answer names it.
    pub action: String,
    /// Its place on the card when there's more than one ask, for the message.
    pub number: Option<usize>,
    /// Each answer, and what picking it does.
    pub choices: Vec<(String, Option<String>)>,
    pub suggested: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Work {
    Ready(Option<Hold>),
    Starting,
    Working {
        doing: String,
    },
    /// One question left, answered from here.
    Asking(Question),
    /// Needs the user in a way only the thread can show: several questions, a
    /// permission, a design review, a rule, something to do.
    NeedsThread {
        why: String,
    },
    Finished {
        said: String,
    },
    /// Ended without saying it finished, or put away.
    Stopped {
        label: &'static str,
        said: String,
    },
}

/// The thread the card is about: one that needs the user, then one that's
/// running, then the newest that isn't archived. None on a task nobody has
/// started: adding or editing a task links the thread that did it, whatever
/// else that thread is busy with, while taking the work on moves it out of
/// to do.
pub fn thread_on_card<'a>(
    task: &ProjectTask,
    thread: impl Fn(&str) -> Option<&'a ThreadSummary>,
    live: impl Fn(&str) -> Option<ThreadLive>,
) -> Option<&'a ThreadSummary> {
    if task.state == State::Todo && !task.agent_finished() {
        return None;
    }
    let newest_first: Vec<&ThreadSummary> = task
        .thread_ids
        .iter()
        .rev()
        .filter_map(|id| thread(id))
        .filter(|t| !t.is_archived())
        .collect();
    let first = |want: ThreadLive| {
        newest_first
            .iter()
            .find(|t| live(&t.id) == Some(want))
            .copied()
    };
    first(ThreadLive::NeedsYou)
        .or_else(|| first(ThreadLive::Running))
        .or_else(|| newest_first.first().copied())
}

/// What the card shows. `starting` is a press the runner hasn't answered, and
/// the thread's `ThreadLive` is the one its tasks' status goes by (a thread
/// the user put away is idle, whatever it was asking).
pub fn work(
    task: &ProjectTask,
    thread: Option<(&ThreadSummary, ThreadLive)>,
    starting: bool,
    can_act: bool,
) -> Work {
    if starting {
        return Work::Starting;
    }
    let Some((thread, live)) = thread else {
        return Work::Ready(hold(task, can_act));
    };
    let said = thread.preview.trim().to_owned();
    match live {
        ThreadLive::Running => Work::Working { doing: said },
        ThreadLive::NeedsYou => match only_question(thread) {
            Some(question) => Work::Asking(question),
            None => Work::NeedsThread {
                why: needs_words(thread),
            },
        },
        ThreadLive::Idle if thread.waiting_on_work() => Work::Working { doing: said },
        ThreadLive::Idle if task.agent_finished() || thread.said_done() => Work::Finished { said },
        ThreadLive::Idle => Work::Stopped {
            label: match thread.status.as_str() {
                "error" => "Hit a problem",
                _ if thread.snoozed_until.is_some() => "Hibernating",
                _ => "Stopped",
            },
            said,
        },
    }
}

/// Whether Start can be pressed on this task, a second time included.
pub fn hold(task: &ProjectTask, can_act: bool) -> Option<Hold> {
    if task.id.starts_with("pending:") {
        Some(Hold::Saving)
    } else if task.filling("projects") {
        Some(Hold::FillingProject)
    } else if !can_act {
        Some(Hold::Offline)
    } else {
        None
    }
}

/// The one ask left, when it has answers to press. A rule ask is drawn with
/// its change, which only the thread's card does, and one with a link wants
/// looking at first.
fn only_question(thread: &ThreadSummary) -> Option<Question> {
    if thread.on_card() || !thread.waiting_on_mike() {
        return None;
    }
    let asks = thread.asks.as_deref()?;
    let mut open = asks
        .iter()
        .enumerate()
        .filter(|(_, a)| a.ticked != Some(true));
    let (index, ask) = open.next()?;
    if open.next().is_some()
        || ask.rule.is_some()
        || ask.links.as_ref().is_some_and(|l| !l.is_empty())
    {
        return None;
    }
    let labels = ask.options.as_deref().filter(|o| !o.is_empty())?;
    let notes = ask.option_notes.as_deref().unwrap_or(&[]);
    Some(Question {
        action: ask.action.clone(),
        number: (asks.len() > 1).then_some(index + 1),
        choices: labels
            .iter()
            .enumerate()
            .map(|(i, label)| {
                let note = notes.get(i).filter(|n| !n.trim().is_empty()).cloned();
                (label.clone(), note)
            })
            .collect(),
        suggested: ask.suggested.filter(|s| *s < labels.len()),
    })
}

fn needs_words(thread: &ThreadSummary) -> String {
    if thread.on_card() {
        return "Waiting on a card in the thread".to_owned();
    }
    let open: Vec<_> = thread
        .asks
        .iter()
        .flatten()
        .filter(|a| a.ticked != Some(true))
        .collect();
    let Some(first) = open.first() else {
        return if thread.review_waiting() {
            "Something to review".to_owned()
        } else {
            thread.preview.trim().to_owned()
        };
    };
    let words = first
        .rule
        .as_ref()
        .map(|r| r.title.as_str())
        .filter(|t| !t.is_empty())
        .unwrap_or(&first.action);
    let words = crate::sidebar::preview_plain(words);
    match open.len() - 1 {
        0 => words,
        1 => format!("{words} (and 1 more)"),
        n => format!("{words} (and {n} more)"),
    }
}

/// The message an answer sends: the question then the answer, as the
/// thread's own card writes it (`composer::answers_message`).
pub fn answer_text(question: &Question, choice: &str) -> String {
    match question.number {
        None => format!("{}\n{choice}", question.action),
        Some(n) => format!("{n}. {}\n   {choice}", question.action),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::project_tasks::thread_live;
    use serde_json::{json, Value};

    fn task(extra: Value) -> ProjectTask {
        let mut v = json!({"id":"t1","number":1,"projectId":"unfiled","title":"Try it","state":"doing","threadIds":["old","new"]});
        merge(&mut v, extra);
        serde_json::from_value(v).unwrap()
    }

    fn thread(id: &str, extra: Value) -> ThreadSummary {
        let mut v = json!({"id":id,"title":"Try it","status":"idle","preview":"Reading the code"});
        merge(&mut v, extra);
        serde_json::from_value(v).unwrap()
    }

    fn merge(into: &mut Value, extra: Value) {
        for (k, v) in extra.as_object().unwrap() {
            into[k] = v.clone();
        }
    }

    fn shown(t: &ThreadSummary) -> Work {
        work(&task(json!({})), Some((t, thread_live(t))), false, true)
    }

    #[test]
    fn start_waits_for_the_project_and_the_save() {
        let ready = |extra, can_act| work(&task(extra), None, false, can_act);
        assert_eq!(ready(json!({}), true), Work::Ready(None));
        assert_eq!(
            ready(json!({"autoFilling":["projects"]}), true),
            Work::Ready(Some(Hold::FillingProject))
        );
        // Only the project decides where it runs.
        assert_eq!(
            ready(json!({"autoFilling":["due"]}), true),
            Work::Ready(None)
        );
        assert_eq!(
            ready(json!({"id":"pending:1"}), true),
            Work::Ready(Some(Hold::Saving))
        );
        assert_eq!(ready(json!({}), false), Work::Ready(Some(Hold::Offline)));
        assert_eq!(work(&task(json!({})), None, true, true), Work::Starting);
    }

    #[test]
    fn the_card_follows_the_thread() {
        let doing = "Reading the code".to_owned();
        assert_eq!(
            shown(&thread("a", json!({"status":"running"}))),
            Work::Working { doing }
        );
        assert!(matches!(
            shown(&thread("a", json!({"needs":"nothing"}))),
            Work::Finished { .. }
        ));
        assert!(matches!(
            shown(&thread("a", json!({"status":"stopped"}))),
            Work::Stopped { .. }
        ));
        let finished = task(json!({"closing":{"threadId":"a","on":false}}));
        assert!(matches!(
            work(
                &finished,
                Some((&thread("a", json!({})), ThreadLive::Idle)),
                false,
                true
            ),
            Work::Finished { .. }
        ));
    }

    #[test]
    fn one_question_with_answers_is_answered_here() {
        let one = thread(
            "a",
            json!({"needs":"you","asks":[{"action":"Which clips?","options":["Unnamed","All"],"optionNotes":["Only new ones",""],"suggested":1}]}),
        );
        let Work::Asking(q) = shown(&one) else {
            panic!("no question: {:?}", shown(&one));
        };
        assert_eq!(q.number, None);
        assert_eq!(q.suggested, Some(1));
        assert_eq!(
            q.choices,
            [
                ("Unnamed".to_owned(), Some("Only new ones".to_owned())),
                ("All".to_owned(), None)
            ]
        );
        assert_eq!(answer_text(&q, "All"), "Which clips?\nAll");
    }

    #[test]
    fn a_question_after_a_ticked_one_keeps_its_number() {
        let t = thread(
            "a",
            json!({"needs":"you","asks":[{"action":"Sign in","ticked":true},{"action":"Ship it?","options":["Yes","No"]}]}),
        );
        let Work::Asking(q) = shown(&t) else {
            panic!("no question");
        };
        assert_eq!(answer_text(&q, "Yes"), "2. Ship it?\n   Yes");
    }

    #[test]
    fn what_only_the_thread_can_show_opens_it() {
        for (asks, why) in [
            (
                json!([{"action":"One?","options":["a","b"]},{"action":"Two?","options":["a","b"]}]),
                "One? (and 1 more)",
            ),
            (json!([{"action":"Sign in to Stripe"}]), "Sign in to Stripe"),
            (
                json!([{"action":"Which?","options":["a","b"],"links":[{"title":"See","url":"review:1"}]}]),
                "Which?",
            ),
            (
                json!([{"action":"Add this rule","options":["Add","Skip"],"rule":{"title":"Add a rule?"}}]),
                "Add a rule?",
            ),
        ] {
            assert_eq!(
                shown(&thread("a", json!({"needs":"you","asks":asks}))),
                Work::NeedsThread { why: why.into() }
            );
        }
        assert!(matches!(
            shown(&thread("a", json!({"status":"waiting"}))),
            Work::NeedsThread { .. }
        ));
    }

    #[test]
    fn the_thread_that_wants_the_user_comes_first() {
        let pick = |threads: &[ThreadSummary]| {
            thread_on_card(
                &task(json!({})),
                |id| threads.iter().find(|t| t.id == id),
                |id| threads.iter().find(|t| t.id == id).map(thread_live),
            )
            .map(|t| t.id.clone())
        };
        let old_running = thread("old", json!({"status":"running"}));
        assert_eq!(
            pick(&[old_running.clone(), thread("new", json!({}))]).as_deref(),
            Some("old")
        );
        assert_eq!(
            pick(&[
                old_running,
                thread("new", json!({"needs":"you","asks":[{"action":"Go?"}]}))
            ])
            .as_deref(),
            Some("new")
        );
        // An archived thread leaves the task ready to start again.
        let gone = json!({"archivedAt":"2026-12-22T01:00:00.000Z"});
        assert_eq!(pick(&[thread("new", gone)]), None);
    }

    #[test]
    fn a_thread_that_only_filed_the_task_isnt_on_its_card() {
        let busy = thread("new", json!({"status":"running"}));
        let pick = |extra| {
            thread_on_card(
                &task(extra),
                |id| (id == "new").then_some(&busy),
                |_| Some(ThreadLive::Running),
            )
            .map(|t| t.id.clone())
        };
        assert_eq!(pick(json!({"state":"todo"})), None);
        assert_eq!(pick(json!({"state":"todo","list":"Backlog"})), None);
        assert_eq!(pick(json!({"state":"doing"})).as_deref(), Some("new"));
        assert_eq!(pick(json!({"state":"waiting"})).as_deref(), Some("new"));
        // An agent can finish a to do in one go, and that waits for the user.
        let finished = json!({"state":"todo","closing":{"threadId":"new","on":false}});
        assert_eq!(pick(finished).as_deref(), Some("new"));
    }
}
