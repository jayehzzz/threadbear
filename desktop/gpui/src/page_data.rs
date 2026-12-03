//! The Data view of a hosted page with tables of its own (API 123): the
//! side pane's Data button swaps the page preview for its saved rows, a tab
//! per table, newest first, with Export CSV and deleting a row. Read through
//! the runner's `artifacts.data`, which only the app may call. While the
//! view is open the runner follows the page live (`artifacts.watchData`,
//! API 125) and says `artifacts.dataChanged` when its rows change.

use crate::highlights::{Palette, SidePane};
use crate::push_button::PushButton;
use crate::spinner::Spinner;
use crate::style::px;
use crate::{icons, style};
use gpui_kit::component::{h_flex, v_flex, Sizable as _};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{json, Value};

/// Rows on screen at once; Load more reads the next page.
const PAGE: u64 = 100;
/// How often an open view renews its live watch; the runner lets one go
/// after three minutes without.
const WATCH_RENEW: std::time::Duration = std::time::Duration::from_secs(60);
/// Columns shown when a table doesn't fix its fields.
const MAX_COLUMNS: usize = 8;
/// Columns an export takes; any other keys go in one "other" column as JSON,
/// so a visitor's rows can't make a sheet a quarter-million columns wide.
const MAX_EXPORT_COLUMNS: usize = 64;
/// A cell on screen: one line, this many characters at most.
const CELL_CHARS: usize = 200;

#[derive(Clone, Debug, Default)]
pub(crate) struct PageData {
    /// The runner said the page has tables: the Data button shows.
    pub has_tables: bool,
    /// The Data view is up instead of the page.
    pub showing: bool,
    pub loading: bool,
    pub exporting: bool,
    pub error: Option<String>,
    pub tables: Vec<Table>,
    pub selected: usize,
    /// The selected table's rows read so far, newest first.
    pub rows: Vec<Row>,
    /// Where the next page starts, while there's more.
    pub more: Option<String>,
    /// The row whose Delete is waiting for a second click.
    pub confirming: Option<String>,
    /// Where the last export went.
    pub exported: Option<String>,
    /// A delete the runner refused, kept past the reload it starts.
    pub notice: Option<String>,
    /// The web link the rows came from: a delete names it, so it never
    /// lands on a copy put up in its place since.
    pub url: Option<String>,
    /// Bumped by every request that replaces what's shown: an answer to an
    /// older one is dropped. It only ever grows, a reset included.
    pub generation: u64,
    /// The columns shown, worked out when the rows or the table change
    /// rather than at every frame.
    pub cols: Vec<String>,
    /// Bumped each time the view opens: the live watch's renewals stop
    /// when it no longer matches, or the view closed.
    pub watch: u64,
    /// The runner said the rows changed while a read was under way: read
    /// again once it's done, rather than throwing that read away.
    pub live_pending: bool,
}

/// The page the Data view stands in for: its name, for an export's file,
/// and whether visitors can reach it now.
pub(crate) struct PageInfo {
    pub title: String,
    pub public: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct Table {
    pub name: String,
    pub access: String,
    pub max_rows: u64,
    pub rows: u64,
    pub fields: Vec<String>,
    /// Which table this is, apart from one put back under its name later.
    pub id: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Row {
    pub id: String,
    pub data: Value,
    pub created_at: f64,
}

impl PageData {
    pub(crate) fn total_rows(&self) -> u64 {
        self.tables.iter().map(|t| t.rows).sum()
    }

    fn table(&self) -> Option<&Table> {
        self.tables.get(self.selected)
    }

    /// The columns to show: the table's own fields, or the keys most of its
    /// rows use (one visitor's row of junk keys can't take them over).
    fn columns(&self) -> Vec<String> {
        if let Some(table) = self.table().filter(|t| !t.fields.is_empty()) {
            return table.fields.clone();
        }
        let mut counts: Vec<(String, usize)> = Vec::new();
        let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        // Oldest rows first, so among keys used as often, the ones there
        // first win: a visitor can't post a row older than the rest.
        for row in self.rows.iter().rev() {
            if let Some(obj) = row.data.as_object() {
                for key in obj.keys() {
                    match index.get(key) {
                        Some(&i) => counts[i].1 += 1,
                        None => {
                            index.insert(key.clone(), counts.len());
                            counts.push((key.clone(), 1));
                        }
                    }
                }
            }
        }
        // Most used first; a stable sort keeps first-seen order among equals.
        counts.sort_by_key(|c| std::cmp::Reverse(c.1));
        counts
            .into_iter()
            .take(MAX_COLUMNS)
            .map(|(k, _)| k)
            .collect()
    }
}

fn parse_tables(result: &Value) -> Vec<Table> {
    result["tables"]
        .as_array()
        .map(|tables| {
            tables
                .iter()
                .filter_map(|t| {
                    Some(Table {
                        name: t["name"].as_str()?.to_owned(),
                        access: t["access"].as_str().unwrap_or("owner").to_owned(),
                        max_rows: t["maxRows"].as_u64().unwrap_or(0),
                        rows: t["rows"].as_u64().unwrap_or(0),
                        id: t["id"].as_str().map(str::to_owned),
                        fields: t["fields"]
                            .as_array()
                            .map(|f| {
                                f.iter()
                                    .filter_map(|f| f["name"].as_str().map(str::to_owned))
                                    .collect()
                            })
                            .unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_rows(result: &Value) -> (Vec<Row>, Option<String>) {
    let rows = result["rows"]
        .as_array()
        .map(|rows| {
            rows.iter()
                .filter_map(|r| {
                    Some(Row {
                        id: r["id"].as_str()?.to_owned(),
                        data: r["data"].clone(),
                        created_at: r["createdAt"].as_f64().unwrap_or(0.),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    (rows, result["cursor"].as_str().map(str::to_owned))
}

/// A cell's words: text as it is, yes/no for true/false, JSON for the rest.
pub(crate) fn cell_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => if *b { "Yes" } else { "No" }.to_owned(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
    }
}

/// A cell on screen: on one line and cut short.
fn cell_line(value: Option<&Value>) -> String {
    let text = cell_text(value);
    let mut line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(CELL_CHARS)
        .collect();
    if text.chars().count() > CELL_CHARS {
        line.push('…');
    }
    line
}

/// One CSV field, quoted when it has to be. Text a spreadsheet could take as
/// a formula (=, +, -, @ first, after any spaces or line breaks too) gets a
/// quote mark first, so a visitor's words never run as one.
pub(crate) fn csv_field(text: &str) -> String {
    let trimmed = text.trim_start_matches([' ', '\t', '\r', '\n']);
    let guarded =
        if trimmed.starts_with(['=', '+', '-', '@']) || text.starts_with(['\t', '\r', '\n']) {
            format!("'{text}")
        } else {
            text.to_owned()
        };
    if guarded.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", guarded.replace('"', "\"\""))
    } else {
        guarded
    }
}

/// An export's columns: what's shown first, then other keys up to the cap,
/// and the rest in one "other" column.
pub(crate) fn export_columns(shown: &[String], rows: &[Row]) -> (Vec<String>, bool) {
    let mut columns = shown.to_vec();
    let mut seen: std::collections::HashSet<String> = columns.iter().cloned().collect();
    let mut other = false;
    for row in rows {
        if let Some(obj) = row.data.as_object() {
            for key in obj.keys() {
                if seen.contains(key) {
                    continue;
                }
                if columns.len() < MAX_EXPORT_COLUMNS {
                    seen.insert(key.clone());
                    columns.push(key.clone());
                } else {
                    other = true;
                }
            }
        }
    }
    (columns, other)
}

pub(crate) fn to_csv(columns: &[String], other: bool, rows: &[Row]) -> String {
    let named: std::collections::HashSet<&str> = columns.iter().map(String::as_str).collect();
    let mut out = String::new();
    let head: Vec<String> = columns
        .iter()
        .map(|c| csv_field(c))
        .chain(other.then(|| "other".to_owned()))
        .chain(["added".to_owned()])
        .collect();
    out.push_str(&head.join(","));
    out.push('\n');
    for row in rows {
        let mut fields: Vec<String> = columns
            .iter()
            .map(|c| csv_field(&cell_text(row.data.get(c))))
            .collect();
        if other {
            let rest: serde_json::Map<String, Value> = row
                .data
                .as_object()
                .map(|o| {
                    o.iter()
                        .filter(|(k, _)| !named.contains(k.as_str()))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect()
                })
                .unwrap_or_default();
            fields.push(csv_field(&if rest.is_empty() {
                String::new()
            } else {
                Value::Object(rest).to_string()
            }));
        }
        fields.push(iso_time(row.created_at));
        out.push_str(&fields.join(","));
        out.push('\n');
    }
    out
}

/// UTC, to the second (days-from-civil, Howard Hinnant's algorithm).
fn iso_time(ms: f64) -> String {
    let secs = (ms / 1000.).floor() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn ago(ms: f64) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(ms);
    let secs = ((now - ms) / 1000.).max(0.) as u64;
    match secs {
        0..=59 => "just now".to_owned(),
        60..=3599 => format!("{}m ago", secs / 60),
        3600..=86_399 => format!("{}h ago", secs / 3600),
        _ => format!("{}d ago", secs / 86_400),
    }
}

/// Who can do what with a table, in a few words.
fn access_words(access: &str) -> &'static str {
    match access {
        "public-read" => "Anyone with the link can see it; only you can add",
        "public-write" => "Anyone with the link can add; only you can see",
        "public-read-write" => "Anyone with the link can see and add",
        _ => "Only you can see or add",
    }
}

/// A file in Downloads for an export, not over one that's there.
/// One opening of one Data view, as the runner's live watch knows it: the
/// panel's id hashed, as it holds the whole file path and could be long.
fn watch_view(panel_id: &str, opened: u64, token: u64) -> String {
    use std::hash::{Hash as _, Hasher as _};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    panel_id.hash(&mut h);
    format!("{:016x}#{opened}#{token}", h.finish())
}

fn export_path(title: &str, table: &str) -> std::path::PathBuf {
    let clean = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>()
            .trim_matches('-')
            .chars()
            .take(60)
            .collect()
    };
    let dir = std::path::Path::new(&crate::files::home_dir()).join("Downloads");
    let base = format!("{}-{}", clean(title), clean(table));
    let mut path = dir.join(format!("{base}.csv"));
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{base}-{n}.csv"));
        n += 1;
    }
    path
}

impl SidePane {
    fn page_data_mut(&mut self, panel_id: &str, opened: u64) -> Option<(&mut PageData, String)> {
        let open = self
            .files
            .open
            .get_mut(panel_id)
            .filter(|f| f.opened == opened)?;
        let crate::files::FileBody::Page(page) = &mut open.body else {
            return None;
        };
        let real = page.real.clone();
        Some((&mut page.data, real))
    }

    /// What the runner's asked: the page's file, and the web link the shown
    /// rows came from, so a change lands on that copy or nowhere.
    fn page_data_call(
        &self,
        real: &str,
        url: Option<&str>,
        req: Value,
    ) -> impl std::future::Future<Output = Result<Value, String>> + 'static {
        let call = crate::call_action(
            self.client.clone(),
            "artifacts.data",
            json!({ "path": real, "expected": url, "req": req }),
        );
        async move { call.await.map_err(|e| e.message) }
    }

    /// The tables and their counts: after an upload says the page has tables,
    /// on Refresh, and before the rows when the view opens.
    pub(crate) fn load_page_tables(
        &mut self,
        panel_id: &str,
        opened: u64,
        then_rows: bool,
        cx: &mut Context<Self>,
    ) {
        let Some((data, real)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        data.generation += 1;
        let generation = data.generation;
        data.loading = true;
        data.error = None;
        let url = data.url.clone();
        let call = self.page_data_call(&real, url.as_deref(), json!({ "op": "tables" }));
        let panel_id = panel_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call.await;
            this.update(cx, |this, cx| {
                let Some((data, _)) = this.page_data_mut(&panel_id, opened) else {
                    return;
                };
                if data.generation != generation {
                    return;
                }
                match result {
                    Ok(result) => {
                        // The copy there now: one put up in place of the one
                        // the rows came from starts the view again.
                        let url = result["url"].as_str().map(str::to_owned);
                        // Another copy or table than the rows shown: its rows
                        // are read even when only the counts were asked for.
                        let mut switched = false;
                        if url.is_some() && url != data.url {
                            switched = true;
                            data.url = url;
                            data.tables.clear();
                            data.rows.clear();
                            data.more = None;
                            data.confirming = None;
                        }
                        let tables = parse_tables(&result);
                        let was = data.table().map(|t| (t.name.clone(), t.id.clone()));
                        let keep = was.as_ref().and_then(|(name, id)| {
                            tables.iter().position(|t| &t.name == name && &t.id == id)
                        });
                        data.selected = keep.unwrap_or(0);
                        data.tables = tables;
                        // Another table now, or none: its rows and their
                        // Delete don't carry over.
                        if keep.is_none() {
                            switched = true;
                            data.rows.clear();
                            data.more = None;
                            data.confirming = None;
                        }
                        data.cols = data.columns();
                        data.has_tables = !data.tables.is_empty();
                        if !data.has_tables {
                            data.showing = false;
                        }
                        if (then_rows || (switched && data.showing)) && data.has_tables {
                            this.load_page_rows(&panel_id, opened, false, cx);
                            return;
                        }
                        data.loading = false;
                    }
                    Err(message) => {
                        data.loading = false;
                        data.error = Some(message);
                    }
                }
                this.after_page_load(&panel_id, opened, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The selected table's newest rows, or the next page of them.
    fn load_page_rows(&mut self, panel_id: &str, opened: u64, more: bool, cx: &mut Context<Self>) {
        let Some((data, real)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        let Some(table) = data.table().map(|t| t.name.clone()) else {
            return;
        };
        let cursor = if more { data.more.clone() } else { None };
        if more && cursor.is_none() {
            return;
        }
        if !more {
            data.generation += 1;
        }
        let generation = data.generation;
        data.loading = true;
        data.error = None;
        let mut req = json!({ "op": "list", "table": table, "order": "desc", "limit": PAGE });
        if let Some(cursor) = cursor {
            req["cursor"] = json!(cursor);
        }
        let url = data.url.clone();
        let call = self.page_data_call(&real, url.as_deref(), req);
        let panel_id = panel_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call.await;
            this.update(cx, |this, cx| {
                let Some((data, _)) = this.page_data_mut(&panel_id, opened) else {
                    return;
                };
                // Another tab, copy, refresh or delete since: this answer is old.
                if data.generation != generation
                    || data.url != url
                    || data.table().map(|t| t.name.as_str()) != Some(table.as_str())
                {
                    return;
                }
                data.loading = false;
                match result {
                    Ok(result) => {
                        let (rows, cursor) = parse_rows(&result);
                        if more {
                            data.rows.extend(rows);
                        } else {
                            // A Delete waiting for its second click is for
                            // the row as it was: gone, or another in its place
                            // under the same id, and it waits no more.
                            let confirmed = |rows: &[Row], id: &str| {
                                rows.iter().find(|r| r.id == id).map(|r| r.created_at)
                            };
                            if let Some(id) = data.confirming.clone() {
                                let was = confirmed(&data.rows, &id);
                                if was.is_none() || confirmed(&rows, &id) != was {
                                    data.confirming = None;
                                }
                            }
                            data.rows = rows;
                        }
                        data.more = cursor;
                        data.cols = data.columns();
                    }
                    Err(message) => data.error = Some(message),
                }
                this.after_page_load(&panel_id, opened, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The Data button: the rows instead of the page, or back.
    pub(crate) fn toggle_page_data(&mut self, panel_id: &str, opened: u64, cx: &mut Context<Self>) {
        let Some((data, _)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        data.showing = !data.showing;
        data.confirming = None;
        data.notice = None;
        data.generation += 1;
        let showing = data.showing;
        if !showing {
            data.loading = false;
        }
        cx.notify();
        if showing {
            self.load_page_tables(panel_id, opened, true, cx);
            self.watch_page_data(panel_id, opened, cx);
        } else if let Some((data, real)) = self.page_data_mut(panel_id, opened) {
            data.live_pending = false;
            let view = watch_view(panel_id, opened, data.watch);
            let stop = crate::call_action(
                self.client.clone(),
                "artifacts.watchData",
                json!({ "path": real, "view": view, "on": false }),
            );
            cx.background_spawn(async move {
                stop.await.ok();
            })
            .detach();
        }
    }

    /// Asks the runner to follow the page live while this view stays open,
    /// again every minute, and to stop once it's closed (or the file is).
    /// Each opening is its own view to the runner, so closing one never
    /// stops another's. A runner too old to answer leaves Refresh as the
    /// way to see new rows.
    fn watch_page_data(&mut self, panel_id: &str, opened: u64, cx: &mut Context<Self>) {
        let Some((data, real)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        data.watch += 1;
        let token = data.watch;
        let view = watch_view(panel_id, opened, token);
        let client = self.client.clone();
        let panel_id = panel_id.to_owned();
        cx.spawn(async move |this, cx| {
            loop {
                let renew = crate::call_action(
                    client.clone(),
                    "artifacts.watchData",
                    json!({ "path": real, "view": view, "on": true }),
                );
                renew.await.ok();
                cx.background_executor().timer(WATCH_RENEW).await;
                let open = this
                    .update(cx, |this, _| {
                        this.page_data_mut(&panel_id, opened)
                            .is_some_and(|(d, _)| d.showing && d.watch == token)
                    })
                    .unwrap_or(false);
                if !open {
                    break;
                }
            }
            let stop = crate::call_action(
                client,
                "artifacts.watchData",
                json!({ "path": real, "view": view, "on": false }),
            );
            stop.await.ok();
        })
        .detach();
    }

    /// The runner says a page's rows changed: every open Data view of that
    /// file reads them again. One with older pages loaded keeps them and
    /// only updates its counts, rather than jumping back to the newest.
    pub(crate) fn page_data_changed(&mut self, path: &str, cx: &mut Context<Self>) {
        self.reload_page_data_where(|real| real == path, cx);
    }

    /// Back on the runner after being away: a change it reported meanwhile
    /// went nowhere, so every open Data view reads its rows again, and asks
    /// for its live watch now rather than at its next minute (a restarted
    /// runner holds none).
    pub(crate) fn page_data_reconnected(&mut self, cx: &mut Context<Self>) {
        for (panel_id, opened) in self.reload_page_data_where(|_| true, cx) {
            self.watch_page_data(&panel_id, opened, cx);
        }
    }

    /// Reads the rows again in every open Data view of a file `of` takes,
    /// and says which views those were.
    fn reload_page_data_where(
        &mut self,
        of: impl Fn(&str) -> bool,
        cx: &mut Context<Self>,
    ) -> Vec<(String, u64)> {
        let views: Vec<(String, u64, bool)> = self
            .files
            .open
            .iter_mut()
            .filter_map(|(panel_id, open)| {
                let crate::files::FileBody::Page(page) = &mut open.body else {
                    return None;
                };
                if !of(&page.real) || !page.data.showing {
                    return None;
                }
                // A read under way (Load more, a delete's reload) finishes
                // first, then this one follows it.
                if page.data.loading {
                    page.data.live_pending = true;
                }
                Some((panel_id.clone(), open.opened, page.data.loading))
            })
            .collect();
        for (panel_id, opened, loading) in &views {
            if !loading {
                self.reload_live(panel_id, *opened, cx);
            }
        }
        views.into_iter().map(|(p, o, _)| (p, o)).collect()
    }

    fn reload_live(&mut self, panel_id: &str, opened: u64, cx: &mut Context<Self>) {
        let Some((data, _)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        data.live_pending = false;
        let then_rows = data.rows.len() as u64 <= PAGE;
        self.load_page_tables(panel_id, opened, then_rows, cx);
    }

    /// After a read: a change the runner reported meanwhile is read now.
    fn after_page_load(&mut self, panel_id: &str, opened: u64, cx: &mut Context<Self>) {
        let pending = self
            .page_data_mut(panel_id, opened)
            .is_some_and(|(d, _)| d.live_pending && d.showing && !d.loading);
        if pending {
            self.reload_live(panel_id, opened, cx);
        }
    }

    fn select_page_table(
        &mut self,
        panel_id: &str,
        opened: u64,
        index: usize,
        cx: &mut Context<Self>,
    ) {
        let Some((data, _)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        if data.selected == index {
            return;
        }
        data.selected = index;
        data.rows.clear();
        data.cols = data.columns();
        data.more = None;
        data.confirming = None;
        data.notice = None;
        self.load_page_rows(panel_id, opened, false, cx);
    }

    /// Delete, after its second click: gone from the list at once. Anything
    /// still being read was read before it, so that's dropped, and once the
    /// runner answers the view reads the table again, counts and all, with
    /// the runner's reason if it said no.
    fn delete_page_row(&mut self, panel_id: &str, opened: u64, id: String, cx: &mut Context<Self>) {
        let Some((data, real)) = self.page_data_mut(panel_id, opened) else {
            return;
        };
        if data.confirming.as_deref() != Some(id.as_str()) {
            data.confirming = Some(id);
            cx.notify();
            return;
        }
        data.confirming = None;
        data.notice = None;
        let Some((table, table_id)) = data.table().map(|t| (t.name.clone(), t.id.clone())) else {
            return;
        };
        let created = data.rows.iter().find(|r| r.id == id).map(|r| r.created_at);
        data.generation += 1;
        data.loading = false;
        data.rows.retain(|r| r.id != id);
        data.cols = data.columns();
        if let Some(t) = data.tables.get_mut(data.selected) {
            t.rows = t.rows.saturating_sub(1);
        }
        let url = data.url.clone();
        // The row as shown: one put in its place under the same id since
        // (a visitor removing it and adding another) isn't this one.
        let mut req = json!({ "op": "remove", "table": table, "id": id });
        if let Some(table_id) = &table_id {
            req["tableId"] = json!(table_id);
        }
        if let Some(created) = created {
            req["createdAt"] = json!(created);
        }
        let call = self.page_data_call(&real, url.as_deref(), req);
        let panel_id = panel_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let result = call.await;
            this.update(cx, |this, cx| {
                let Some((data, _)) = this.page_data_mut(&panel_id, opened) else {
                    return;
                };
                // Counts are read again for the copy still open, whichever
                // table is up; the reason only shows on the table it was for.
                if data.url != url {
                    return;
                }
                let same = data.table().map(|t| (&t.name, &t.id)) == Some((&table, &table_id));
                if let Err(message) = result {
                    if same && data.showing {
                        data.notice = Some(format!("Couldn't delete: {message}"));
                    }
                }
                let showing = data.showing;
                this.load_page_tables(&panel_id, opened, showing, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Every row of the selected table, oldest first, as a CSV in Downloads,
    /// shown in Finder. The rows come in pages over the runner; the CSV is
    /// made and written off the main thread.
    fn export_page_table(
        &mut self,
        panel_id: &str,
        opened: u64,
        title: String,
        cx: &mut Context<Self>,
    ) {
        let (real, table, url, shown) = {
            let Some((data, real)) = self.page_data_mut(panel_id, opened) else {
                return;
            };
            if data.exporting {
                return;
            }
            let Some(table) = data.table().map(|t| t.name.clone()) else {
                return;
            };
            data.exporting = true;
            data.exported = None;
            data.error = None;
            data.notice = None;
            (real, table, data.url.clone(), data.cols.clone())
        };
        let client = self.client.clone();
        let panel_id = panel_id.to_owned();
        cx.notify();
        cx.spawn(async move |this, cx| {
            let mut rows: Vec<Row> = Vec::new();
            let mut cursor: Option<String> = None;
            let fetched: Result<(), String> = async {
                loop {
                    let mut req =
                        json!({ "op": "list", "table": table, "order": "asc", "limit": 200 });
                    if let Some(c) = &cursor {
                        req["cursor"] = json!(c);
                    }
                    let result = crate::call_action(
                        client.clone(),
                        "artifacts.data",
                        json!({ "path": real, "expected": url, "req": req }),
                    )
                    .await
                    .map_err(|e| e.message)?;
                    let (page, next) = parse_rows(&result);
                    rows.extend(page);
                    cursor = next;
                    if cursor.is_none() {
                        return Ok(());
                    }
                }
            }
            .await;
            let outcome = match fetched {
                Err(message) => Err(message),
                Ok(()) => {
                    cx.background_executor()
                        .spawn(async move {
                            let (columns, other) = export_columns(&shown, &rows);
                            let path = export_path(&title, &table);
                            threadbear_core::private_file::write(
                                &path,
                                to_csv(&columns, other, &rows).as_bytes(),
                            )
                            .map(|()| path)
                            .map_err(|e| e.to_string())
                        })
                        .await
                }
            };
            this.update(cx, |this, cx| {
                if let Some((data, _)) = this.page_data_mut(&panel_id, opened) {
                    data.exporting = false;
                    match &outcome {
                        Ok(path) => data.exported = Some(path.to_string_lossy().into_owned()),
                        Err(message) => data.error = Some(format!("Couldn't export: {message}")),
                    }
                }
                if let Ok(path) = outcome {
                    crate::files::reveal(
                        &path.to_string_lossy(),
                        crate::open_gate::Origin::ThisMac,
                        cx,
                    );
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The Data button for the page's web row: only on a page with tables,
    /// with how many rows they hold.
    pub(crate) fn page_data_button(
        &self,
        data: &PageData,
        panel_id: &str,
        opened: u64,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if !data.has_tables {
            return None;
        }
        let label = if data.tables.is_empty() {
            if data.showing {
                "Show page".to_owned()
            } else {
                "Data".to_owned()
            }
        } else if data.showing {
            "Show page".to_owned()
        } else {
            format!("Data · {}", data.total_rows())
        };
        let panel_id = panel_id.to_owned();
        Some(
            PushButton::new(
                "hl-page-data",
                label,
                if data.showing {
                    "Go back to the page"
                } else {
                    "See what this page has saved"
                },
            )
            .render(
                cx,
                cx.listener(move |this, _, _, cx| this.toggle_page_data(&panel_id, opened, cx)),
            ),
        )
    }

    /// The view that stands in for the page while Data is on.
    pub(crate) fn page_data_view(
        &self,
        data: &PageData,
        panel_id: &str,
        opened: u64,
        page: &PageInfo,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let small = px(style::size::SMALL);
        let label = px(style::size::LABEL);
        if data.tables.is_empty() {
            let words = data.error.clone().unwrap_or_else(|| {
                if data.loading {
                    "Loading…"
                } else {
                    "This page has no saved data."
                }
                .to_owned()
            });
            return div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .gap(px(6.))
                .when(data.loading, |d| {
                    d.child(Spinner::new().with_size(px(12.)).color(p.secondary))
                })
                .child(div().text_size(label).text_color(p.secondary).child(words))
                .into_any_element();
        }

        let tabs = h_flex()
            .flex_none()
            .px(px(10.))
            .pt(px(6.))
            .gap(px(4.))
            .border_b_1()
            .border_color(p.hairline)
            .children(data.tables.iter().enumerate().map(|(i, t)| {
                let on = i == data.selected;
                let panel_id = panel_id.to_owned();
                div()
                    .id(("hl-page-data-tab", i))
                    .role(gpui_kit::Role::Tab)
                    .aria_selected(on)
                    .px(px(9.))
                    .py(px(5.))
                    .rounded_t(px(6.))
                    .text_size(label)
                    .cursor_pointer()
                    .when(on, |d| {
                        d.bg(p.hover)
                            .text_color(p.fg)
                            .font_weight(FontWeight::SEMIBOLD)
                    })
                    .when(!on, |d| {
                        d.text_color(p.secondary).hover(|s| s.text_color(p.fg))
                    })
                    .child(format!("{} · {}", t.name, t.rows))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.select_page_table(&panel_id, opened, i, cx)
                    }))
            }));

        let columns = data.cols.clone();
        let header = h_flex()
            .flex_none()
            .px(px(10.))
            .py(px(6.))
            .gap(px(8.))
            .border_b_1()
            .border_color(p.hairline)
            .text_size(small)
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(p.secondary)
            .children(
                columns
                    .iter()
                    .map(|c| div().flex_1().min_w_0().truncate().child(c.clone())),
            )
            .child(div().w(px(64.)).flex_none().child("Added"))
            .child(div().w(px(58.)).flex_none());

        let rows = data.rows.iter().enumerate().map(|(i, row)| {
            let confirming = data.confirming.as_deref() == Some(row.id.as_str());
            let (panel_id, id) = (panel_id.to_owned(), row.id.clone());
            let delete = div()
                .id(("hl-page-data-delete", i))
                .role(gpui_kit::Role::Button)
                .aria_label(if confirming {
                    "Confirm delete row"
                } else {
                    "Delete row"
                })
                .w(px(58.))
                .flex_none()
                .flex()
                .justify_end()
                .cursor_pointer()
                .child(if confirming {
                    div()
                        .px(px(6.))
                        .py(px(1.))
                        .rounded(px(5.))
                        .bg(p.status_failed)
                        .text_color(gpui::white())
                        .text_size(small)
                        .font_weight(FontWeight::MEDIUM)
                        .child("Delete")
                        .into_any_element()
                } else {
                    icons::symbol("trash")
                        .with_size(px(12.))
                        .text_color(p.faint)
                        .into_any_element()
                })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.delete_page_row(&panel_id, opened, id.clone(), cx)
                }));
            h_flex()
                .px(px(10.))
                .py(px(6.))
                .gap(px(8.))
                .items_start()
                .border_b_1()
                .border_color(p.hairline)
                .text_size(label)
                .text_color(p.fg)
                .children(columns.iter().map(|c| {
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .child(cell_line(row.data.get(c)))
                }))
                .child(
                    div()
                        .w(px(64.))
                        .flex_none()
                        .text_size(small)
                        .text_color(p.secondary)
                        .child(ago(row.created_at)),
                )
                .child(delete)
        });

        let empty = data.rows.is_empty() && !data.loading;
        let list = div()
            .id("hl-page-data-rows")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .children(rows)
            .when(empty, |d| {
                d.child(
                    div()
                        .p(px(16.))
                        .text_size(label)
                        .text_color(p.secondary)
                        .child("Nothing saved yet."),
                )
            })
            .when(data.more.is_some(), |d| {
                let panel_id = panel_id.to_owned();
                d.child(
                    div().p(px(10.)).child(
                        PushButton::new("hl-page-data-more", "Load more", "Show older rows")
                            .busy(data.loading)
                            .render(
                                cx,
                                cx.listener(move |this, _, _, cx| {
                                    this.load_page_rows(&panel_id, opened, true, cx)
                                }),
                            ),
                    ),
                )
            });

        let footer = self.page_data_footer(data, panel_id, opened, page, p, cx);

        v_flex()
            .id("hl-page-data")
            .size_full()
            .child(tabs)
            .child(header)
            .child(list)
            .child(footer)
            .into_any_element()
    }

    /// Who can do what, the counts, Export CSV and Refresh, and what went wrong.
    fn page_data_footer(
        &self,
        data: &PageData,
        panel_id: &str,
        opened: u64,
        page: &PageInfo,
        p: Palette,
        cx: &mut Context<Self>,
    ) -> Div {
        let small = px(style::size::SMALL);
        let table = data.table();
        let mut summary = table
            .map(|t| access_words(&t.access).to_owned())
            .unwrap_or_default();
        if !page.public && table.is_some_and(|t| t.access != "owner") {
            summary.push_str(" (once the page is Anyone with link)");
        }
        if let Some(t) = table {
            summary.push_str(&format!(" · {} of {}", t.rows, t.max_rows));
        }
        let (export_panel, refresh_panel) = (panel_id.to_owned(), panel_id.to_owned());
        let title = page.title.clone();
        let footer = v_flex()
            .flex_none()
            .px(px(10.))
            .py(px(8.))
            .gap(px(4.))
            .border_t_1()
            .border_color(p.hairline)
            .child(
                h_flex()
                    .gap(px(6.))
                    .items_center()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(small)
                            .text_color(p.secondary)
                            .child(summary),
                    )
                    .when(data.loading, |d| {
                        d.child(Spinner::new().with_size(px(11.)).color(p.secondary))
                    })
                    .child(
                        PushButton::new(
                            "hl-page-data-export",
                            if data.exporting {
                                "Exporting…"
                            } else {
                                "Export CSV"
                            },
                            "Save every row as a CSV in Downloads",
                        )
                        .busy(data.exporting)
                        .render(
                            cx,
                            cx.listener(move |this, _, _, cx| {
                                this.export_page_table(&export_panel, opened, title.clone(), cx)
                            }),
                        ),
                    )
                    .child(
                        PushButton::new("hl-page-data-refresh", "Refresh", "Read the rows again")
                            .busy(data.loading)
                            .render(
                                cx,
                                cx.listener(move |this, _, _, cx| {
                                    this.load_page_tables(&refresh_panel, opened, true, cx)
                                }),
                            ),
                    ),
            )
            .children(
                data.notice
                    .clone()
                    .map(|e| div().text_size(small).text_color(p.status_failed).child(e)),
            )
            .children(
                data.error
                    .clone()
                    .map(|e| div().text_size(small).text_color(p.status_failed).child(e)),
            )
            .children(data.exported.clone().map(|path| {
                div()
                    .text_size(small)
                    .text_color(p.secondary)
                    .child(format!("Saved to {path}"))
            }));
        footer
    }
}

#[cfg(test)]
mod tests {
    // Not `super::*`: that brings in gpui's own `test` attribute.
    use super::{
        csv_field, export_columns, iso_time, to_csv, watch_view, PageData, Row, Table,
        MAX_EXPORT_COLUMNS,
    };
    use serde_json::{json, Value};

    #[test]
    fn csv_quotes_and_defuses_formulas() {
        assert_eq!(csv_field("plain"), "plain");
        assert_eq!(csv_field("a, b"), "\"a, b\"");
        assert_eq!(csv_field("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(csv_field("=HYPERLINK(\"x\")"), "\"'=HYPERLINK(\"\"x\"\")\"");
        assert_eq!(csv_field("+1"), "'+1");
        let rows = vec![Row {
            id: "a".into(),
            data: json!({ "name": "Ann", "coming": true }),
            created_at: 0.,
        }];
        assert_eq!(
            to_csv(&["name".into(), "coming".into()], false, &rows),
            "name,coming,added\nAnn,Yes,1970-01-01T00:00:00Z\n"
        );
        assert_eq!(csv_field(" =1+1"), "' =1+1");
        assert_eq!(csv_field("\n=1"), "\"'\n=1\"");
        // Past the cap, other keys share one column.
        let wide = vec![Row {
            id: "w".into(),
            data: Value::Object((0..100).map(|i| (format!("k{i:03}"), json!(i))).collect()),
            created_at: 0.,
        }];
        let (columns, other) = export_columns(&[], &wide);
        assert_eq!((columns.len(), other), (MAX_EXPORT_COLUMNS, true));
        assert!(to_csv(&columns, other, &wide)
            .lines()
            .next()
            .is_some_and(|h| h.ends_with(",other,added")));
    }

    #[test]
    fn watch_view_stays_short_for_long_paths() {
        let long = format!("threadbear.file:/{}.html", "a".repeat(4000));
        let view = watch_view(&long, 7, 3);
        assert!(view.len() < 64, "{view}");
        assert_ne!(view, watch_view(&long, 7, 4));
        assert_ne!(view, watch_view("threadbear.file:/b.html", 7, 3));
    }

    #[test]
    fn iso_time_is_utc() {
        assert_eq!(iso_time(1_796_112_868_169.), "2026-12-01T08:14:28Z");
        assert_eq!(iso_time(951_782_400_000.), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn columns_follow_fields_or_the_rows() {
        let mut data = PageData {
            tables: vec![Table {
                name: "t".into(),
                access: "owner".into(),
                max_rows: 5,
                rows: 1,
                fields: vec![],
                id: None,
            }],
            rows: vec![Row {
                id: "a".into(),
                data: json!({ "b": 1, "a": 2 }),
                created_at: 0.,
            }],
            ..Default::default()
        };
        assert_eq!(data.columns().len(), 2);
        data.tables[0].fields = vec!["x".into()];
        assert_eq!(data.columns(), vec!["x".to_owned()]);
        // The keys most rows use win over one row's junk.
        data.tables[0].fields = vec![];
        data.rows = (0..3)
            .map(|i| Row {
                id: i.to_string(),
                data: json!({ "name": "n" }),
                created_at: 0.,
            })
            .collect();
        data.rows.insert(
            0,
            Row {
                id: "junk".into(),
                data: Value::Object((0..9).map(|i| (format!("j{i}"), json!(1))).collect()),
                created_at: 0.,
            },
        );
        assert_eq!(data.columns()[0], "name");
        // Used as often: the oldest row's keys win over a newer junk row's.
        data.rows = vec![
            Row {
                id: "junk".into(),
                data: Value::Object((0..8).map(|i| (format!("j{i}"), json!(1))).collect()),
                created_at: 2.,
            },
            Row {
                id: "ann".into(),
                data: json!({ "name": "Ann", "email": "a@x" }),
                created_at: 1.,
            },
        ];
        let mut first: Vec<String> = data.columns()[..2].to_vec();
        first.sort();
        assert_eq!(first, vec!["email".to_owned(), "name".to_owned()]);
    }
}
