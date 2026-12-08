// Careful mode after an email (runner/src/runner/outside.ts): the note that
// an email holds the thread back until Mike writes, and the one saying his
// message lifted it, explain why its agent asks before sending, so they
// stay on show rather than folding into the turn's work.

mod support;

use serde_json::json;
use support::*;

const HELD: &str = "An email started this, so until you next write here its agent works on Auto and asks you before sending anything.";
const LIFTED: &str = "You've written here, so its agent is back to your settings.";
const LIFTED_BY_MODE: &str = "You switched to Full access, so the hold is lifted.";

#[test]
fn the_notes_an_email_held_the_thread_back_and_mike_lifted_it_stay_on_show() {
    let events = vec![
        event_turn(
            1,
            "system.note",
            json!({"text": HELD, "outside": true}),
            Some("t1"),
        ),
        event_turn(
            2,
            "user.message",
            json!({"text": "Threadbear's email watcher passed you this email.", "images": [], "origin": "runner"}),
            Some("t1"),
        ),
        event_turn(
            3,
            "assistant.text",
            json!({"itemId": "m1", "text": "Drafted a reply."}),
            Some("t1"),
        ),
        done_turn(4, "t1"),
        event_turn(
            5,
            "system.note",
            json!({"text": LIFTED, "outside": true}),
            None,
        ),
        event_turn(
            6,
            "user.message",
            json!({"text": "Send it", "images": []}),
            Some("t2"),
        ),
        event_turn(
            7,
            "assistant.text",
            json!({"itemId": "m2", "text": "Sent."}),
            Some("t2"),
        ),
        done_turn(8, "t2"),
    ];
    let model = from_events(events);
    for id in ["n:1", "n:5"] {
        assert!(
            ids(&model).contains(&id.to_owned()),
            "{id} is a row of its own: {:?}",
            ids(&model)
        );
    }
}

#[test]
fn the_note_that_full_access_lifted_the_hold_stays_on_show() {
    let events = vec![
        event_turn(
            1,
            "system.note",
            json!({"text": HELD, "outside": true}),
            Some("t1"),
        ),
        event_turn(
            2,
            "user.message",
            json!({"text": "Threadbear's email watcher passed you this email.", "images": [], "origin": "runner"}),
            Some("t1"),
        ),
        event_turn(
            3,
            "assistant.text",
            json!({"itemId": "m1", "text": "Ready to release."}),
            Some("t1"),
        ),
        done_turn(4, "t1"),
        event_turn(
            5,
            "system.note",
            json!({"text": LIFTED_BY_MODE, "outside": true}),
            None,
        ),
    ];
    let model = from_events(events);
    for id in ["n:1", "n:5"] {
        assert!(
            ids(&model).contains(&id.to_owned()),
            "{id} is a row of its own: {:?}",
            ids(&model)
        );
    }
}
