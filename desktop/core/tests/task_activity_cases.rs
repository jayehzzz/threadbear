// The task activity timeline's words, against the cases the iPhone app and
// the website run too: shared/cases/task-activity-phrases.json (a change in
// words), task-activity-actor.json (who made it) and
// task-activity-turns.json (a change and its comment as one row).

use serde_json::{json, Map, Value};
use threadbear_core::project_tasks::{Priority, Status};
use threadbear_core::task_activity::{actor, phrases, turns, Entry, Phrase, Tone};

fn cases(file: &Value) -> Vec<Value> {
    file["cases"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["differs"].get("desktop").is_none())
        .cloned()
        .collect()
}

fn read(path: &str) -> Vec<Value> {
    let file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap_or_default())
        .unwrap_or_default();
    let cases = cases(&file);
    assert!(!cases.is_empty(), "no cases in {path}");
    cases
}

fn tone(t: Tone) -> String {
    match t {
        Tone::Status(s) => format!(
            "status:{}",
            match s {
                Status::Doing => "doing",
                Status::Waiting => "waiting",
                Status::UpNext => "upNext",
                Status::Todo => "todo",
                Status::Backlog => "backlog",
                Status::Done => "done",
                Status::Dropped => "dropped",
            }
        ),
        Tone::Priority(p) => format!(
            "priority:{}",
            match p {
                Priority::Urgent => "urgent",
                Priority::High => "high",
                Priority::Medium => "medium",
                Priority::Low => "low",
                Priority::Other => "other",
            }
        ),
        Tone::Date => "date".into(),
        Tone::Plain => "plain".into(),
    }
}

fn shape(p: &Phrase) -> Value {
    let mut out = Map::new();
    out.insert("verb".into(), json!(p.verb));
    if let Some((value, t)) = &p.value {
        out.insert("value".into(), json!(value));
        out.insert("tone".into(), json!(tone(*t)));
    }
    if let Some(rest) = &p.rest {
        out.insert("rest".into(), json!(rest));
    }
    Value::Object(out)
}

#[test]
fn changes_read_as_the_shared_phrases() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/cases/task-activity-phrases.json"
    );
    for case in read(path) {
        let name = case["name"].as_str().unwrap();
        let body = case["input"].as_str().unwrap();
        let got: Vec<Value> = phrases(body).iter().map(shape).collect();
        assert_eq!(Value::Array(got), case["expect"], "{name}: {body}");
    }
}

#[test]
fn entries_name_the_shared_actor() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/cases/task-activity-actor.json"
    );
    for case in read(path) {
        let name = case["name"].as_str().unwrap();
        let input = &case["input"];
        let got = actor(
            input["by"].as_str().unwrap(),
            input["provider"].as_str(),
            input["model"].as_str(),
        );
        assert_eq!(got, case["expect"].as_str().unwrap(), "{name}");
    }
}

struct Item(Vec<Value>);

impl Entry for Item {
    fn kind(&self) -> &str {
        self.0[0].as_str().unwrap_or_default()
    }
    fn by(&self) -> &str {
        self.0[1].as_str().unwrap_or_default()
    }
    fn created_at(&self) -> &str {
        self.0[2].as_str().unwrap_or_default()
    }
    fn thread_id(&self) -> Option<&str> {
        self.0[3].as_str()
    }
}

#[test]
fn entries_group_into_the_shared_turns() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../shared/cases/task-activity-turns.json"
    );
    for case in read(path) {
        let name = case["name"].as_str().unwrap();
        let items: Vec<Item> = case["input"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| Item(i.as_array().unwrap().clone()))
            .collect();
        let got: Vec<Value> = turns(&items)
            .iter()
            .map(|t| json!([t.change.is_some(), t.comment.is_some()]))
            .collect();
        assert_eq!(Value::Array(got), case["expect"], "{name}");
    }
}
