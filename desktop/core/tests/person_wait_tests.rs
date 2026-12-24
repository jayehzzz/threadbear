// A message that woke a thread waiting for a person: drawn as its sender's,
// on show after the turn, in place of the "Woke up" note and the wait line
// (core's person_wait.rs, docs/protocol/hibernation.md).

mod support;

use serde_json::{json, Value};
use support::*;
use threadbear_core::reducer::*;

fn reply() -> Value {
    json!({ "from": "Priya", "app": "Slack", "text": "Here are the test files.", "url": "https://example.slack.com/archives/D1/p1" })
}

fn woken(seq: i64, turn: &str, reply: Value) -> Event {
    event_turn(
        seq,
        "user.message",
        json!({ "text": "You hibernated this thread until: Priya replies\n\nHere are the test files.", "origin": "runner", "wakeReason": "A Slack message it was waiting for came in", "reply": reply }),
        Some(turn),
    )
}

fn note(seq: i64, words: &str) -> Event {
    event_no_turn(seq, "system.note", json!({ "text": words }))
}

fn before() -> Vec<Event> {
    vec![
        user(1, "Yep, send it."),
        text(2, "m1", "Sent."),
        done_turn(3, "t1"),
        note(4, "Hibernating until Priya has sent the test files."),
        note(
            5,
            "Woke up: a Slack message came in that looks like what it was waiting for.",
        ),
    ]
}

fn from_priya(model: &TranscriptModel) -> &Row {
    model
        .rows()
        .iter()
        .find(|r| matches!(&r.content, RowContent::User(m) if m.reply.is_some()))
        .unwrap_or_else(|| panic!("the reply on show: {:?}", ids(model)))
}

#[test]
fn the_reply_stays_on_show_once_its_turn_is_done_and_the_woke_up_note_goes() {
    let mut events = before();
    events.extend([
        woken(6, "t2", reply()),
        event_turn(7, "turn.started", json!({ "turnId": "t2" }), Some("t2")),
        event_turn(
            8,
            "assistant.text",
            json!({ "itemId": "m2", "text": "Added the extra case." }),
            Some("t2"),
        ),
        done_turn(9, "t2"),
    ]);
    let model = from_events(events);
    let row = from_priya(&model);
    assert!(!row.in_group, "{:?}", ids(&model));
    let RowContent::User(message) = &row.content else {
        unreachable!()
    };
    let by = message.reply.as_deref().unwrap();
    assert_eq!((by.from.as_str(), by.held), ("Priya", false));
    assert!(
        !model.rows().iter().any(|r| r.content.is_wake_note()),
        "{:?}",
        ids(&model)
    );
}

#[test]
fn a_reply_kept_for_a_codex_agent_is_drawn_from_its_note() {
    let mut events = before();
    events.pop();
    events.push(event_no_turn(
        5,
        "system.note",
        json!({ "text": "A Slack message came in that looks like what this thread was waiting for.", "reply": reply() }),
    ));
    let model = from_events(events);
    let RowContent::User(message) = &from_priya(&model).content else {
        unreachable!()
    };
    assert!(message.reply.as_deref().unwrap().held);
    assert!(message.is_from_runner());
}

/// An older runner sends none, and one that can't be read is as if it did.
#[test]
fn without_a_reply_the_wake_reads_as_it_did() {
    for bad in [Value::Null, json!("Priya"), json!({ "from": "" })] {
        let mut events = before();
        events.push(woken(6, "t2", bad));
        let model = from_events(events);
        assert!(model.rows().iter().any(|r| r.content.is_wake_note()));
        assert!(!model
            .rows()
            .iter()
            .any(|r| matches!(&r.content, RowContent::User(m) if m.reply.is_some())));
    }
}

/// Only the runner says who woke a thread: his own message, or a client's,
/// carrying the field draws as his.
#[test]
fn nobody_else_can_send_a_reply_card() {
    let model = from_events(vec![event_turn(
        1,
        "user.message",
        json!({ "text": "hi", "reply": reply() }),
        Some("t1"),
    )]);
    assert!(model
        .rows()
        .iter()
        .all(|r| !matches!(&r.content, RowContent::User(m) if m.reply.is_some())));
}

/// The phones and the website draw the message from the same cases.
#[test]
fn a_reply_reads_as_the_shared_cases() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/cases/woken-by.json"
    );
    let file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    for case in file["cases"].as_array().unwrap() {
        let drawn = threadbear_core::person_wait::WokenBy::read(case["input"].clone()).map_or(
            Value::Null,
            |by| {
                let mut words: Vec<_> = by.subject.iter().chain(&by.text).cloned().collect();
                if words.is_empty() {
                    words.push(by.words());
                }
                json!({
                    "from": by.from,
                    "initials": by.initials(),
                    "hue": by.hue(),
                    "words": words,
                    "open": by.url.is_some().then(|| by.open_label()),
                })
            },
        );
        assert_eq!(drawn, case["expect"], "{}", case["name"]);
    }
}
