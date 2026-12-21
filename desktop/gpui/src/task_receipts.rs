//! Associate a thread's task changes with visible replies. This is a view
//! over the transcript, never another saved copy of a message. A task the
//! reply names is a pill in its words (task_pills.rs); one it changed without
//! naming gets a pill on a line under it.
use crate::rows::row_wrap;
use crate::style::{self, px};
use crate::task_activity::{Change, Page};
use crate::task_pills::{pill, Pill};
use crate::thread::ThreadPane;
use gpui_kit::component::h_flex;
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use threadbear_core::inbox::parse_ms;
use threadbear_core::reducer::{Event, Row, RowContent};

#[derive(Default)]
pub(crate) struct Receipts {
    generation: Option<u64>,
    request: u64,
    linked: HashMap<String, u64>,
    loading: bool,
    retry: bool,
    page: Page,
    shape: Option<(usize, usize, i64, i64)>,
    lines: HashMap<usize, Vec<usize>>,
    /// The task numbers the reply at a row names as pills, from that row's
    /// drawing until its line under it is drawn.
    pub(crate) mentioned: HashMap<usize, HashSet<u64>>,
    reveal: Option<String>,
}

// Prefer the last visible agent message. A folded group or a status line
// carries the changes while the turn is running, or if it ended silently.
fn index_replies(rows: &[Row]) -> HashMap<&str, usize> {
    let mut replies = HashMap::new();
    for (ix, row) in rows.iter().enumerate() {
        let Some(turn) = row.turn_id.as_deref() else {
            continue;
        };
        if row.in_group {
            continue;
        }
        match &row.content {
            RowContent::Assistant(_) => {
                replies.insert(turn, ix);
            }
            RowContent::Group(_) | RowContent::Footer(_) | RowContent::Working(_) => {
                replies.entry(turn).or_insert(ix);
            }
            _ => {}
        }
    }
    replies
}

// A librarian can write just after the last event. Associate its changes with
// that turn until the next one starts, never with a later reply.
fn find_source_row(events: &[Event], replies: &HashMap<&str, usize>, at: &str) -> Option<usize> {
    let at_ms = parse_ms(at)?;
    let end = events.partition_point(|e| parse_ms(&e.ts).is_none_or(|ms| ms <= at_ms));
    let turn = events[..end]
        .iter()
        .rev()
        .find_map(|e| e.turn_id.as_deref())?;
    replies.get(turn).copied()
}

// What a reply did to one task, for the line under it: making it counts
// over editing it, and a comment alone is its own word.
fn verb(items: &[&Change], task_id: &str) -> &'static str {
    let rank = items
        .iter()
        .filter(|item| item.task_id == task_id)
        .map(|item| match item.kind.as_str() {
            "created" => 0,
            "comment" => 2,
            _ => 1,
        })
        .min();
    match rank {
        Some(0) => "created",
        Some(2) => "commented on",
        _ => "updated",
    }
}

fn capitalised(word: &str) -> String {
    let mut chars = word.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

impl ThreadPane {
    pub(crate) fn reveal_task_change(
        &mut self,
        at: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let model = self.feed.model();
        if model.events().is_empty() {
            self.rows.task_receipts.reveal = Some(at.to_owned());
        } else if self.has_more_above()
            && model
                .events()
                .first()
                .is_some_and(|event| parse_ms(&event.ts) > parse_ms(at))
        {
            self.rows.task_receipts.reveal = Some(at.to_owned());
            self.load_older(cx);
        } else if let Some(ix) = find_source_row(model.events(), &index_replies(model.rows()), at) {
            let id = model.rows()[ix].id.clone();
            self.reveal_row(&id, window, cx);
        }
    }

    fn load_receipts(&mut self, older: bool, cx: &mut Context<Self>) {
        let state = &mut self.rows.task_receipts;
        state.retry = false;
        state.loading = true;
        state.request += 1;
        let request = state.request;
        let mut params = json!({"threadId":self.summary.id});
        if older {
            params["before"] = json!(state.page.before);
        }
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let client = app.read(cx).client.clone();
        cx.spawn(async move |this, cx| {
            let result = crate::task_activity::load_activity(client, params).await;
            this.update(cx, |this, cx| {
                let state = &mut this.rows.task_receipts;
                if request != state.request {
                    return;
                }
                state.loading = false;
                match result {
                    Ok(page) if older => state.page.prepend(page),
                    Ok(page) => state.page = page,
                    Err(_) => {
                        // Keep the last page visible until a reconnect or
                        // later task update retries the read.
                        state.retry = true;
                        state.page.before = None;
                    }
                }
                state.shape = None;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(crate) fn sync_task_receipts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.subagent_id.is_some() {
            return;
        }
        if !self.feed.model().events().is_empty() {
            if let Some(at) = self.rows.task_receipts.reveal.take() {
                self.reveal_task_change(&at, window, cx);
            }
        }
        let Some(app) = self.app.upgrade() else {
            return;
        };
        let app = app.read(cx);
        let state = &mut self.rows.task_receipts;
        let generation = app.task_workspace_on().then_some(app.tasks.generation);
        if generation != state.generation {
            state.generation = generation;
            let linked = app
                .tasks
                .by_project
                .values()
                .flatten()
                .filter(|task| generation.is_some() && task.thread_ids.contains(&self.summary.id))
                .map(|task| (task.id.clone(), task.rev))
                .collect::<HashMap<_, _>>();
            if !app.task_workspace_on() || linked.is_empty() {
                state.linked.clear();
                state.request += 1;
                state.page = Page::default();
                state.shape = None;
                state.loading = false;
            } else if state.retry || state.linked != linked {
                state.linked = linked;
                self.load_receipts(false, cx);
            }
        }
        let state = &self.rows.task_receipts;
        // Follow pagination only as far back as the loaded transcript.
        if !state.loading
            && state.page.before.is_some()
            && self.feed.model().events().first().is_some_and(|event| {
                state
                    .page
                    .items
                    .first()
                    .is_some_and(|item| parse_ms(&event.ts) <= parse_ms(&item.created_at))
            })
        {
            self.load_receipts(true, cx);
        }
        let state = &mut self.rows.task_receipts;
        if state.page.items.is_empty() && state.lines.is_empty() {
            return;
        }
        let model = self.feed.model();
        let rows = model.rows();
        let events = model.events();
        let shape = (
            rows.len(),
            events.len(),
            events.first().map_or(0, |e| e.seq),
            events.last().map_or(0, |e| e.seq),
        );
        if state.shape == Some(shape) {
            return;
        }
        let refreshed = state.shape.is_none();
        state.shape = Some(shape);
        let previous = std::mem::take(&mut state.lines);
        let replies = index_replies(rows);
        for (n, item) in state.page.items.iter().enumerate() {
            if let Some(ix) = find_source_row(events, &replies, &item.created_at) {
                state.lines.entry(ix).or_default().push(n);
            }
        }
        let changed = previous
            .keys()
            .chain(state.lines.keys())
            .filter(|ix| refreshed || previous.get(*ix) != state.lines.get(*ix))
            .copied()
            .collect::<HashSet<_>>();
        self.scroller.update(cx, |s, cx| {
            for i in changed {
                if i < rows.len() {
                    s.remeasure_items(i..i + 1, cx);
                }
            }
        });
    }

    /// The thread's tasks by number, for the pills in the reply at `ix`
    /// (task_pills.rs), each with what that reply did to it.
    pub(crate) fn task_pills(&self, ix: usize, cx: &App) -> Arc<HashMap<u64, Pill>> {
        let state = &self.rows.task_receipts;
        let mut pills = HashMap::new();
        let app = self.app.upgrade();
        let Some(app) = app
            .as_ref()
            .map(|app| app.read(cx))
            .filter(|app| !state.linked.is_empty() && app.task_workspace_on())
        else {
            return Arc::new(pills);
        };
        let changed: Vec<_> = state
            .lines
            .get(&ix)
            .into_iter()
            .flatten()
            .filter_map(|i| state.page.items.get(*i))
            .collect();
        // An explicit unlink hides this task here, but its own timeline
        // retains the original events and comments.
        for task in app
            .tasks
            .by_project
            .values()
            .flatten()
            .filter(|task| state.linked.contains_key(&task.id))
        {
            let changes = changed
                .iter()
                .filter(|item| item.task_id == task.id)
                .map(|item| item.body.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            pills.insert(
                u64::from(task.number),
                Pill {
                    id: task.id.clone(),
                    number: u64::from(task.number),
                    title: task.title.clone(),
                    status: app.task_status(task),
                    changes,
                },
            );
        }
        Arc::new(pills)
    }

    /// The line under a reply for the tasks it changed without naming them:
    /// "Also updated" and each one's pill. `mentioned` are the numbers the
    /// reply's own words carry as pills.
    pub(crate) fn render_task_receipt(
        &self,
        ix: usize,
        row: &Row,
        mentioned: &HashSet<u64>,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let state = &self.rows.task_receipts;
        let items: Vec<_> = state
            .lines
            .get(&ix)?
            .iter()
            .filter_map(|i| state.page.items.get(*i))
            .collect();
        let pills = self.task_pills(ix, cx);
        let mut seen = HashSet::new();
        let tasks: Vec<_> = items
            .iter()
            .filter(|item| seen.insert(&item.task_id))
            .filter_map(|item| pills.values().find(|pill| pill.id == item.task_id))
            .filter(|pill| !mentioned.contains(&pill.number))
            .collect();
        if tasks.is_empty() {
            return None;
        }
        let mut line = h_flex()
            .w_full()
            .flex_wrap()
            .gap_x(px(4.))
            .gap_y(px(4.))
            .pb(px(8.))
            .text_size(px(style::size::LABEL))
            .text_color(style::quiet_text(cx));
        let mut last = "";
        for (n, task) in tasks.into_iter().enumerate() {
            let word = verb(&items, &task.id);
            if word != last {
                line = line.child(match (n, mentioned.is_empty()) {
                    (0, true) => capitalised(word),
                    (0, false) => format!("Also {word}"),
                    _ => word.to_owned(),
                });
                last = word;
            }
            line = line.child(pill(format!("task-also-{ix}-{}", task.number), task, cx));
        }
        Some(row_wrap(row, line))
    }
}

#[cfg(test)]
mod tests {
    use super::{capitalised, find_source_row, index_replies, verb};
    use crate::task_activity::Change;
    use serde_json::json;
    use threadbear_core::reducer::{Event, EventPayload, Row, RowContent, WorkGroup};

    #[test]
    fn activity_follows_the_reply_even_when_the_work_is_expanded() {
        let event = |seq, turn, second| {
            Event::new(
                seq,
                &format!("2026-01-01T00:00:{second:02}Z"),
                "test",
                Some(turn),
                "turn.started",
                EventPayload::Unknown,
            )
        };
        let group = |seq, turn| {
            Row::new(
                turn,
                seq,
                Some(turn.to_owned()),
                RowContent::Group(WorkGroup::new(vec![], "Worked")),
            )
        };
        let mut inside = group(2, "first");
        inside.in_group = true;
        inside.id = "hidden".into();
        let rows = vec![group(1, "first"), inside, group(3, "second")];
        let events = [
            event(1, "first", 10),
            event(2, "first", 11),
            event(3, "second", 21),
        ];
        let find = |second| {
            find_source_row(
                &events,
                &index_replies(&rows),
                &format!("2026-01-01T00:00:{second:02}Z"),
            )
        };
        assert_eq!(find(1), None);
        assert_eq!(find(12), Some(0));
        assert_eq!(find(24), Some(2));
        assert_eq!(find(21), Some(2));
    }

    #[test]
    fn a_task_made_and_edited_is_created_and_a_comment_alone_is_its_own_word() {
        let mut items = Vec::new();
        for (id, kind) in [
            ("1", "created"),
            ("1", "updated"),
            ("1", "comment"),
            ("2", "updated"),
            ("2", "comment"),
            ("3", "comment"),
        ] {
            items.push(serde_json::from_value::<Change>(json!({"id":"a","taskId":id,"kind":kind,"body":"edit","by":"agent","createdAt":"2026-01-01T00:00:22Z"})).unwrap());
        }
        let items = items.iter().collect::<Vec<_>>();
        assert_eq!(verb(&items, "1"), "created");
        assert_eq!(verb(&items, "2"), "updated");
        assert_eq!(verb(&items, "3"), "commented on");
        assert_eq!(capitalised("commented on"), "Commented on");
    }
}
