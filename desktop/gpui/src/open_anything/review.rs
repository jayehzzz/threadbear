//! A time-limited, local review of where people find things in ⌘K.
//! Separate opt-in and output from the activity log. Never save edits.
use super::{rules, AnythingBox, Item};
use gpui_kit::{App, ScrollHandle};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Write as _;
use std::sync::{Arc, OnceLock};
use threadbear_client::config::RunnerConfig;
use threadbear_core::{chrono::Utc, private_file};

/// Read before the pick, off the UI thread. A missing or pending answer
/// means no review for this search. Check again before writing.
pub(super) type Consent = Arc<OnceLock<Review>>;
pub(super) fn load_consent(cx: &App) -> Consent {
    let consent = Consent::default();
    if crate::activity::is_on() {
        let slot = consent.clone();
        cx.background_executor()
            .spawn(async move {
                if let Some(review) = find_review() {
                    let _ = slot.set(review);
                }
            })
            .detach();
    }
    consent
}

fn find_review() -> Option<Review> {
    let path = RunnerConfig::from_env()
        .home
        .join("activity/search-review.json");
    let review: Review = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    (Utc::now().timestamp() < review.until).then_some(review)
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
pub(super) struct Review {
    until: i64,
    detail: Detail,
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Detail {
    Counts,
    Titles,
    Searches,
}

#[derive(Default, Clone, Copy)]
pub(super) struct Effort {
    pub(super) arrows: usize,
    wheel_events: usize,
    deepest_wheel_px: u32,
}

fn depth_px(scroll: &ScrollHandle) -> u32 {
    (-f32::from(scroll.offset().y))
        .min(f32::from(scroll.max_offset().y))
        .round() as u32
}

impl Effort {
    pub(super) fn note_scroll(&mut self, scroll: &ScrollHandle) {
        self.wheel_events += 1;
        self.deepest_wheel_px = self.deepest_wheel_px.max(depth_px(scroll));
    }
}

impl AnythingBox {
    pub(super) fn review_search(&self, choice: Option<&Item>, cx: &App) {
        let Some(&review) = self.review.get() else {
            return;
        };
        if !crate::activity::is_on() || self.matched.trim().is_empty() {
            return;
        }
        // A click can still be on the previous list while a new search runs.
        if self.query(cx) != self.matched {
            return;
        }
        let query = self.matched.clone();
        let groups = self.groups.clone();
        let catalog = self.matched_catalog.clone();
        let choice = choice.cloned();
        let effort = self.effort;
        let at = Utc::now();
        let depth = depth_px(&self.scroll);
        let height = f32::from(self.scroll.bounds().size.height).round() as u32;
        cx.background_executor()
            .spawn(async move {
                let dir = RunnerConfig::from_env().home.join("activity");
                let mut row = json!({
                    "at": at.to_rfc3339(), "chars": query.chars().count(),
                    "words": query.split_whitespace().count(), "arrows": effort.arrows,
                    "wheelEvents": effort.wheel_events, "deepestWheelPx": effort.deepest_wheel_px,
                    "offsetPx": depth, "heightPx": height, "rows": rules::flat(&groups).len(),
                    "outcome": "dismissed",
                });
                if let Some(item) = choice {
                    let all = rules::flat(&groups);
                    let Some(index) = all.iter().position(|i| i.key == item.key) else {
                        return;
                    };
                    let Some((group, rank)) = groups.iter().find_map(|g| {
                        g.items
                            .iter()
                            .position(|i| i.key == item.key)
                            .map(|i| (g.title, i + 1))
                    }) else {
                        return;
                    };
                    row["outcome"] = json!(group);
                    row["position"] = json!(index + 1);
                    row["groupRank"] = json!(rank);
                    row["match"] = json!(rules::title_match_kind(&query, &item.title));
                    row["default"] = json!(rules::picked(&groups, None) == Some(&item));
                    row["previousThreadRank"] = json!(catalog.previous_thread_rank(&query, &item));
                    add_detail(&mut row, review.detail, &query, &item.title);
                }
                if !crate::activity::is_on() || find_review() != Some(review) {
                    return;
                }
                let Ok(mut file) = private_file::append(&dir.join("search-review.jsonl")) else {
                    return;
                };
                if file.metadata().is_ok_and(|m| m.len() < 1_048_576) {
                    let _ = file.write_all(format!("{row}\n").as_bytes());
                }
            })
            .detach();
    }
}

fn add_detail(row: &mut Value, detail: Detail, query: &str, title: &str) {
    if matches!(detail, Detail::Titles | Detail::Searches) {
        row["title"] = json!(title.chars().take(200).collect::<String>());
    }
    if matches!(detail, Detail::Searches) && query.chars().count() <= 120 {
        row["query"] = json!(query);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_searches_can_save_a_short_final_query() {
        let mut row = json!({});
        add_detail(&mut row, Detail::Counts, "bus", "Night bus");
        assert_eq!(row, json!({}));
        add_detail(&mut row, Detail::Titles, "bus", "Night bus");
        assert_eq!(row, json!({"title":"Night bus"}));
        add_detail(&mut row, Detail::Searches, &"x".repeat(121), "Night bus");
        assert!(row.get("query").is_none());
        add_detail(&mut row, Detail::Searches, "bus", "Night bus");
        assert_eq!(row["query"], "bus");
    }
}
