// The runner sends what a note's pill shows as its row's `noteCard`, for the
// phones and the website (runner/src/note-card.ts, docs/protocol/moves.md,
// "Messages"), worked out from the sentence as note_view does here. Every
// case in shared/cases/note-cards.json reads the same through note_view,
// put in the card's shape: kinds the apps don't draw (worktree, patch,
// review, session, network) go as "other", a warning is
// `warning: true`, and the folder stays the desktop's own.

use serde_json::{json, Map, Value};
use threadbear_core::reducer::{note_view, NoteKind, NoteTone, NoteView};

fn kind(k: NoteKind) -> &'static str {
    match k {
        NoteKind::Hibernate => "hibernate",
        NoteKind::Wake => "wake",
        NoteKind::Archive => "archive",
        NoteKind::Inbox => "inbox",
        NoteKind::Schedule => "schedule",
        NoteKind::Login => "login",
        NoteKind::Folder => "folder",
        NoteKind::Outside | NoteKind::Lifted => "outside",
        NoteKind::Saved => "saved",
        NoteKind::Model => "model",
        NoteKind::Later
        | NoteKind::Worktree
        | NoteKind::Patch
        | NoteKind::Review
        | NoteKind::Session
        | NoteKind::Compact
        | NoteKind::Resume
        | NoteKind::Clear
        | NoteKind::NewSession
        | NoteKind::Stopped
        | NoteKind::Instructions
        | NoteKind::Network
        | NoteKind::Message
        | NoteKind::Other => "other",
    }
}

fn card(v: &NoteView, input: &str) -> Value {
    let mut out = Map::new();
    out.insert("kind".into(), json!(kind(v.kind)));
    if v.tone == NoteTone::Warning {
        out.insert("warning".into(), json!(true));
    }
    out.insert("headline".into(), json!(v.headline));
    if let Some(detail) = &v.detail {
        out.insert("detail".into(), json!(detail));
    }
    if !v.facts.is_empty() {
        let facts: Vec<Value> = v
            .facts
            .iter()
            .map(|f| json!({ "label": f.label, "value": f.value }))
            .collect();
        out.insert("facts".into(), Value::Array(facts));
    }
    // The box's words, sent only when they aren't the whole note.
    if v.full != input.trim() {
        out.insert("full".into(), json!(v.full));
    }
    Value::Object(out)
}

#[test]
fn notes_read_as_the_shared_note_cards() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/cases/note-cards.json"
    );
    let file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let cases = file["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        if case["differs"].get("desktop").is_some() {
            continue;
        }
        let input = case["input"].as_str().unwrap();
        assert_eq!(
            card(&note_view(input), input),
            case["expect"],
            "{name}: {input}"
        );
    }
}

#[test]
fn the_switch_facts_leave_only_the_handoff_to_explain() {
    let change = "Login changed by an agent on Mon 21 Dec, 8:15 am: Claude 1 → Claude 2.";
    let handoff = "Opus takes over from your next message.";
    assert!(note_view(change).full.is_empty());
    assert_eq!(note_view(&format!("{change}\n{handoff}")).full, handoff);
}
