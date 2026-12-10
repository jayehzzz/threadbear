// A folder in the side pane's browser, with no UI in it: ports of the Swift
// app's FolderEntry, FolderContents, FolderSort and FolderListing
// (ThreadbearCore/Threads/FolderListing.swift). What's in a folder always comes
// from the runner's `files.list`, so a thread on another Mac works the same.
use crate::inbox::parse_ms;
use serde_json::Value;
use std::cmp::Ordering;

/// One thing in a folder (`FolderEntry`).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct FolderEntry {
    pub name: String,
    pub path: String,
    pub is_folder: bool,
    pub hidden: bool,
    /// A file's. A folder has none of its own, as in the Finder.
    pub size: Option<i64>,
    pub modified_ms: Option<i64>,
}

/// What a folder holds (`FolderContents`). `truncated`: the runner said
/// there's more than it would send.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct FolderContents {
    pub path: String,
    pub entries: Vec<FolderEntry>,
    pub truncated: bool,
}

impl FolderContents {
    /// `files.list`'s answer. Tolerant, like the rest of the protocol: an entry
    /// with no name is dropped, and anything else it doesn't say is left out.
    pub fn decode(value: &Value) -> FolderContents {
        let path = value
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let entries = value
            .get("entries")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|item| {
                let name = item
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|n| !n.is_empty())?
                    .to_owned();
                Some(FolderEntry {
                    path: join(&path, &name),
                    is_folder: item
                        .get("isFolder")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    hidden: item
                        .get("hidden")
                        .and_then(Value::as_bool)
                        .unwrap_or_else(|| name.starts_with('.')),
                    // Another runner sends it: a size that isn't a whole number
                    // of bytes is none (Daybreak, 7 Nov).
                    size: item.get("size").and_then(|s| {
                        s.as_i64().or_else(|| {
                            s.as_f64()
                                .filter(|v| v.fract() == 0. && *v >= 0. && *v < 9.0e15)
                                .map(|v| v as i64)
                        })
                    }),
                    modified_ms: item
                        .get("modifiedAt")
                        .and_then(Value::as_str)
                        .and_then(parse_ms),
                    name,
                })
            })
            .collect();
        FolderContents {
            path,
            entries,
            truncated: value
                .get("truncated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }
}

/// The column Mike last clicked (`FolderSort.Key`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum SortKey {
    #[default]
    Name,
    Modified,
    Size,
}

impl SortKey {
    pub fn name(self) -> &'static str {
        match self {
            SortKey::Name => "name",
            SortKey::Modified => "modified",
            SortKey::Size => "size",
        }
    }

    pub fn from_name(name: &str) -> Option<SortKey> {
        [SortKey::Name, SortKey::Modified, SortKey::Size]
            .into_iter()
            .find(|k| k.name() == name)
    }

    /// The column's title and its row in the Sort by menu.
    pub fn title(self) -> &'static str {
        match self {
            SortKey::Name => "Name",
            SortKey::Modified => "Date Modified",
            SortKey::Size => "Size",
        }
    }
}

/// How a folder's rows are ordered (`FolderSort`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FolderSort {
    pub key: SortKey,
    pub ascending: bool,
}

impl Default for FolderSort {
    fn default() -> Self {
        FolderSort {
            key: SortKey::Name,
            ascending: true,
        }
    }
}

impl FolderSort {
    /// Folders first whatever the column, then by it. Names sort as the Finder
    /// sorts them (`clip 2` before `clip 10`). A row with nothing in the column
    /// goes last either way, and ties go by name, so the order never jumps when
    /// something else in the folder changes.
    pub fn apply(self, entries: &[FolderEntry]) -> Vec<FolderEntry> {
        let mut rows = entries.to_vec();
        rows.sort_by(|a, b| self.compare(a, b));
        rows
    }

    fn compare(self, a: &FolderEntry, b: &FolderEntry) -> Ordering {
        if a.is_folder != b.is_folder {
            return if a.is_folder {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        let column = match self.key {
            SortKey::Name => None,
            SortKey::Modified => order(a.modified_ms, b.modified_ms, self.ascending),
            SortKey::Size => order(a.size, b.size, self.ascending),
        };
        if let Some(column) = column.filter(|o| *o != Ordering::Equal) {
            return column;
        }
        let names = standard_compare(&a.name, &b.name);
        if names == Ordering::Equal {
            return a.path.cmp(&b.path);
        }
        // Only the name column's own direction flips the names.
        if self.key == SortKey::Name && !self.ascending {
            names.reverse()
        } else {
            names
        }
    }
}

fn order<T: Ord>(a: Option<T>, b: Option<T>, ascending: bool) -> Option<Ordering> {
    match (a, b) {
        (None, None) => None,
        (None, _) => Some(Ordering::Greater),
        (_, None) => Some(Ordering::Less),
        (Some(a), Some(b)) => Some(if ascending { a.cmp(&b) } else { b.cmp(&a) }),
    }
}

/// `localizedStandardCompare`, the Finder's order: runs of digits compare as
/// numbers, and letters without regard to case.
pub fn standard_compare(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let take = |it: &mut std::iter::Peekable<std::str::Chars>| {
                    let mut digits = String::new();
                    while let Some(d) = it.next_if(|c| c.is_ascii_digit()) {
                        digits.push(d);
                    }
                    digits
                };
                let (da, db) = (take(&mut a), take(&mut b));
                let (na, nb) = (da.trim_start_matches('0'), db.trim_start_matches('0'));
                let cmp = na.len().cmp(&nb.len()).then_with(|| na.cmp(nb));
                if cmp != Ordering::Equal {
                    return cmp;
                }
            }
            (Some(x), Some(y)) => {
                let (lx, ly) = (x.to_lowercase().to_string(), y.to_lowercase().to_string());
                if lx != ly {
                    return lx.cmp(&ly);
                }
                a.next();
                b.next();
            }
        }
    }
}

/// One step of the path bar (`FolderListing.Crumb`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Crumb {
    pub name: String,
    pub path: String,
}

fn trimmed(path: &str) -> &str {
    let t = path.trim_end_matches('/');
    if t.is_empty() {
        "/"
    } else {
        t
    }
}

/// Where a path bar's grey trail ends: the deepest folder or file below the
/// folder showing that was just come up from, so it can be gone back down to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trail {
    pub path: String,
    pub is_file: bool,
}

/// Whether `path` is inside `folder`, at any depth, and not `folder` itself.
pub fn is_under(path: &str, folder: &str) -> bool {
    let (path, folder) = (separators(path), separators(folder));
    let (path, folder) = (trimmed(&path), trimmed(&folder));
    if path == folder {
        return false;
    }
    let folder = folder.trim_end_matches('/');
    path.starts_with(&format!("{folder}/"))
}

/// The trail after going from `from` to `to`: going up keeps where it came
/// from (or the trail already there when that's deeper along the same
/// line), going down along the trail keeps it, and anywhere else, or its
/// end, drops it.
pub fn next_trail(old: Option<&Trail>, from: &Trail, to: &str) -> Option<Trail> {
    if is_under(&from.path, to) {
        return match old {
            Some(old) if is_under(&old.path, &from.path) => Some(old.clone()),
            _ => Some(from.clone()),
        };
    }
    old.filter(|old| is_under(&old.path, to)).cloned()
}

/// The trail's steps below `folder`, each a folder but perhaps the last.
pub fn trail_crumbs(folder: &str, trail: &Trail) -> Vec<(Crumb, bool)> {
    if !is_under(&trail.path, folder) {
        return vec![];
    }
    let folder = separators(folder);
    let folder = trimmed(&folder).trim_end_matches('/').to_owned();
    let path = separators(&trail.path);
    let rest = &trimmed(&path)[folder.len() + 1..];
    let names: Vec<&str> = rest.split('/').filter(|n| !n.is_empty()).collect();
    let mut at = folder;
    names
        .iter()
        .enumerate()
        .map(|(i, name)| {
            at = join(&at, name);
            let is_file = trail.is_file && i + 1 == names.len();
            (
                Crumb {
                    name: (*name).to_owned(),
                    path: at.clone(),
                },
                is_file,
            )
        })
        .collect()
}

/// The path bar's steps to `path`: from the home folder when it's under there
/// (the Finder's long run up from the disk says nothing Mike wants to click),
/// else from the top of the disk (`FolderListing.crumbs`).
pub fn crumbs(path: &str, home: &str) -> Vec<Crumb> {
    let home = separators(home);
    let path = separators(path);
    let home = trimmed(&home);
    let path = trimmed(&path);
    let mut out = Vec::new();
    let (mut at, rest) = if !home.is_empty()
        && home != "/"
        && (path == home || path.starts_with(&format!("{home}/")))
    {
        out.push(Crumb {
            name: name_of(home).to_owned(),
            path: home.to_owned(),
        });
        (home.to_owned(), &path[home.len()..])
    } else if crate::reducer::text::is_windows_path(path)
        || (path.len() == 2 && path.as_bytes()[0].is_ascii_alphabetic() && path.ends_with(':'))
    {
        out.push(Crumb {
            name: path[..2].to_owned(),
            path: format!("{}/", &path[..2]),
        });
        (path[..2].to_owned(), &path[2..])
    } else {
        out.push(Crumb {
            name: "/".into(),
            path: "/".into(),
        });
        (String::new(), path)
    };
    for part in rest.split('/').filter(|p| !p.is_empty()) {
        at.push('/');
        at.push_str(part);
        out.push(Crumb {
            name: part.to_owned(),
            path: at.clone(),
        });
    }
    out
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The folder above, or none at the top of the disk (`FolderListing.parent`).
pub fn parent(path: &str) -> Option<String> {
    let path = separators(path);
    let path = trimmed(&path);
    if path == "/" || path.is_empty() || (path.len() == 2 && path.ends_with(':')) {
        return None;
    }
    let up = path.rsplit_once('/').map_or("", |(up, _)| up);
    Some(if up.is_empty() {
        "/".to_owned()
    } else if up.len() == 2 && up.ends_with(':') {
        format!("{up}/")
    } else {
        up.to_owned()
    })
}

// A runner's Windows paths can be browsed from another system too.
fn separators(path: &str) -> String {
    if crate::reducer::text::is_windows_path(path) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

pub fn join(folder: &str, name: &str) -> String {
    if folder.ends_with('/') {
        format!("{folder}{name}")
    } else {
        format!("{folder}/{name}")
    }
}

/// A file's size in the Finder's words (`ByteCountFormatter`, file style):
/// decimal units, one decimal only past a megabyte.
pub fn size_words(bytes: i64) -> String {
    const KB: f64 = 1000.;
    let b = bytes as f64;
    if b < KB {
        return if bytes == 1 {
            "1 byte".to_owned()
        } else {
            format!("{bytes} bytes")
        };
    }
    if b < KB * KB {
        return format!("{} KB", (b / KB).round() as i64);
    }
    if b < KB * KB * KB {
        return format!("{:.1} MB", b / (KB * KB));
    }
    format!("{:.2} GB", b / (KB * KB * KB))
}

// ---------------------------------------------------------------- the view's rules

/// List or icons, the same for every folder, as the bar's button left it
/// (`FolderViewMode`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum FolderMode {
    #[default]
    List,
    Icons,
}

impl FolderMode {
    /// The Swift app's raw value, kept in the settings file.
    pub fn name(self) -> &'static str {
        match self {
            FolderMode::List => "list",
            FolderMode::Icons => "icons",
        }
    }

    pub fn from_name(name: &str) -> Option<FolderMode> {
        [FolderMode::List, FolderMode::Icons]
            .into_iter()
            .find(|m| m.name() == name)
    }

    pub fn other(self) -> FolderMode {
        match self {
            FolderMode::List => FolderMode::Icons,
            FolderMode::Icons => FolderMode::List,
        }
    }

    /// The button and the menu item that switch to the other view: their
    /// words and icon (`FolderModeButton`).
    pub fn switch_title(self) -> &'static str {
        match self {
            FolderMode::List => "Show as icons",
            FolderMode::Icons => "Show as a list",
        }
    }

    pub fn switch_symbol(self) -> &'static str {
        match self {
            FolderMode::List => "square.grid.2x2",
            FolderMode::Icons => "list.bullet",
        }
    }
}

/// How many steps from the start of the path bar go behind its "…" menu for
/// the rest to fit in `room`, each step `widths` wide with `gap` between, and
/// `more` for the "…" and its arrow. The last always stays
/// (`FolderPathBar.tuckedCount`).
pub fn tucked_count(widths: &[f32], gap: f32, more: f32, room: f32) -> usize {
    if widths.is_empty() {
        return 0;
    }
    let needed = |start: usize| -> f32 {
        widths[start..].iter().sum::<f32>()
            + gap * (widths.len() - start - 1) as f32
            + if start > 0 { more } else { 0. }
    };
    let mut start = 0;
    while start < widths.len() - 1 && needed(start) > room {
        start += 1;
    }
    start
}

/// The icon view's tiles: as many as fit at `TILE_MIN` wide, shared out so a
/// row fills the pane (`sizeForItemAt`).
pub const TILE_MIN: f32 = 116.;
pub const TILE_HEIGHT: f32 = 128.;
/// Around the grid, inside the pane.
pub const GRID_INSET: f32 = 8.;
/// The picture in a tile, square.
pub const TILE_PICTURE: f32 = 84.;

/// The columns of the icon view in a pane `width` wide, and each tile's width.
pub fn grid_columns(width: f32) -> (usize, f32) {
    let room = (width - GRID_INSET * 2. - 1.).max(110.);
    let columns = (room / TILE_MIN).floor().max(1.);
    (columns as usize, (room / columns).floor())
}

/// A folder a busy agent writes to fires many times a second: it's read once
/// it settles, and later for a huge one, which takes a while to sort and draw
/// (`FolderPaneView.changed`).
pub fn settle_ms(entries: usize) -> u64 {
    if entries > 2000 {
        3000
    } else {
        300
    }
}

/// Another Mac's folder can't be watched from here: it's read again this often
/// while it's showing.
pub const REMOTE_POLL_SECS: u64 = 15;

/// A file whose own picture can stand for its icon: one this app can decode,
/// and small enough to read for a thumbnail (`FolderThumbnails.isPicture`; the
/// Swift app also has Quick Look's frames of videos).
pub fn thumbnails(entry: &FolderEntry) -> bool {
    const MOST: i64 = 24 * 1024 * 1024;
    if entry.is_folder || !entry.size.is_some_and(|s| (0..=MOST).contains(&s)) {
        return false;
    }
    let ext = entry
        .name
        .rsplit_once('.')
        .map(|(_, e)| e.to_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico"
    )
}

/// Rows picked in the list or the icons, as NSTableView keeps them: a click
/// picks one, ⌘-click adds or takes away, ⇧-click picks the run from the
/// last plain click, and the arrows move from the last one touched.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Selection {
    /// In the order they were picked; the view draws them wherever they are.
    pub paths: Vec<String>,
    /// Where a ⇧-click or ⇧-arrow runs from.
    anchor: Option<String>,
    /// The row the arrows move from.
    lead: Option<String>,
}

impl Selection {
    pub fn of(paths: Vec<String>) -> Self {
        let last = paths.last().cloned();
        Selection {
            paths,
            anchor: last.clone(),
            lead: last,
        }
    }

    pub fn contains(&self, path: &str) -> bool {
        self.paths.iter().any(|p| p == path)
    }

    pub fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }

    /// The picked rows in the order they're drawn (`rows`, top to bottom).
    pub fn in_order(&self, rows: &[String]) -> Vec<String> {
        rows.iter().filter(|r| self.contains(r)).cloned().collect()
    }

    /// A click on `path`, with ⌘ (`toggle`) or ⇧ (`extend`) held.
    pub fn click(&mut self, rows: &[String], path: &str, toggle: bool, extend: bool) {
        if extend {
            let anchor = self.anchor.clone().unwrap_or_else(|| path.to_owned());
            self.paths = run(rows, &anchor, path);
            self.anchor = Some(anchor);
        } else if toggle {
            if self.contains(path) {
                self.paths.retain(|p| p != path);
            } else {
                self.paths.push(path.to_owned());
            }
            self.anchor = Some(path.to_owned());
        } else {
            self.paths = vec![path.to_owned()];
            self.anchor = Some(path.to_owned());
        }
        self.lead = Some(path.to_owned());
    }

    /// An arrow: `by` rows on (1 down the list, a row of tiles in the icons),
    /// `extend` with ⇧ held. With nothing picked, down picks the first row
    /// and up the last.
    pub fn step(&mut self, rows: &[String], by: isize, extend: bool) {
        if rows.is_empty() {
            return;
        }
        let at = self
            .lead
            .as_ref()
            .and_then(|lead| rows.iter().position(|r| r == lead));
        let next = match at {
            None => {
                if by > 0 {
                    0
                } else {
                    rows.len() - 1
                }
            }
            Some(i) => (i as isize + by).clamp(0, rows.len() as isize - 1) as usize,
        };
        let path = rows[next].clone();
        if extend && at.is_some() {
            let anchor = self
                .anchor
                .clone()
                .unwrap_or_else(|| rows[at.unwrap_or(next)].clone());
            self.paths = run(rows, &anchor, &path);
            self.anchor = Some(anchor);
        } else {
            self.paths = vec![path.clone()];
            self.anchor = Some(path.clone());
        }
        self.lead = Some(path);
    }

    /// ⌘A.
    pub fn select_all(&mut self, rows: &[String]) {
        self.paths = rows.to_vec();
        self.anchor = rows.first().cloned();
        self.lead = rows.last().cloned();
    }

    /// The rows are read again: what's gone drops out of the selection.
    pub fn keep_only(&mut self, rows: &[String]) {
        self.paths.retain(|p| rows.contains(p));
        if self.anchor.as_ref().is_some_and(|a| !rows.contains(a)) {
            self.anchor = self.paths.last().cloned();
        }
        if self.lead.as_ref().is_some_and(|l| !rows.contains(l)) {
            self.lead = self.paths.last().cloned();
        }
    }
}

/// The rows from `a` to `b`, either way round, in the order they're drawn.
fn run(rows: &[String], a: &str, b: &str) -> Vec<String> {
    match (
        rows.iter().position(|r| r == a),
        rows.iter().position(|r| r == b),
    ) {
        (Some(i), Some(j)) => rows[i.min(j)..=i.max(j)].to_vec(),
        _ => vec![b.to_owned()],
    }
}

/// Letters typed quickly over the list pick the first row whose name starts
/// with them (NSTableView's type select): from the row picked now, so typing
/// more of its name keeps it, then round from the top. Case doesn't matter.
pub fn type_select(names: &[&str], typed: &str, picked: Option<usize>) -> Option<usize> {
    if typed.is_empty() || names.is_empty() {
        return None;
    }
    let typed = typed.to_lowercase();
    let starts = |i: &usize| names[*i].to_lowercase().starts_with(&typed);
    let from = picked.unwrap_or(0).min(names.len() - 1);
    (from..names.len()).chain(0..from).find(starts)
}

/// How long a pause ends the letters typed for `type_select`.
pub const TYPE_SELECT_PAUSE_MS: u64 = 1000;

/// What an empty folder says.
pub const EMPTY_WORDS: &str = "Nothing in this folder";

/// What the browser says when the runner couldn't list a folder (`code` and
/// `message` its error), `away` naming another Mac's runner
/// (`FolderPaneView.words`).
pub fn failure_words(code: i64, message: &str, away: Option<&str>) -> String {
    if code == -32601 {
        return format!(
            "{}'s runner needs updating to show folders.",
            away.unwrap_or("That Mac")
        );
    }
    if away.is_none() && message.starts_with("No such folder") {
        return "This folder isn't there any more.".to_owned();
    }
    format!(
        "Couldn't read this folder{}.",
        away.map(|a| format!(" on {a}")).unwrap_or_default()
    )
}

#[cfg(test)]
mod tests {
    #[test]
    fn windows_breadcrumbs_start_at_the_drive_and_keep_each_folder() {
        let got = super::crumbs(r"C:\work\site\logs", r"C:\Users\alex");
        assert_eq!(
            got.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            ["C:", "work", "site", "logs"]
        );
        assert_eq!(got.last().unwrap().path, "C:/work/site/logs");
        assert_eq!(
            super::parent(r"C:\work\site\logs").as_deref(),
            Some("C:/work/site")
        );
        assert_eq!(super::parent("C:/"), None);
        let home = super::crumbs(r"C:\Users\alex\site\logs", "C:/Users/alex");
        assert_eq!(
            home.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            ["alex", "site", "logs"]
        );
    }
    use super::*;
    use serde_json::json;

    fn entry(name: &str, folder: bool, size: Option<i64>, at: Option<i64>) -> FolderEntry {
        FolderEntry {
            name: name.into(),
            path: format!("/f/{name}"),
            is_folder: folder,
            hidden: false,
            size,
            modified_ms: at,
        }
    }

    fn names(rows: &[FolderEntry]) -> Vec<String> {
        rows.iter().map(|e| e.name.clone()).collect()
    }

    #[test]
    fn name_sort_keeps_folders_first_and_numbers_in_order() {
        let rows = [
            entry("clip 10.mp4", false, None, None),
            entry("zed", true, None, None),
            entry("clip 2.mp4", false, None, None),
            entry("alpha", true, None, None),
        ];
        assert_eq!(
            names(&FolderSort::default().apply(&rows)),
            ["alpha", "zed", "clip 2.mp4", "clip 10.mp4"]
        );
        assert_eq!(
            names(
                &FolderSort {
                    key: SortKey::Name,
                    ascending: false
                }
                .apply(&rows)
            ),
            ["zed", "alpha", "clip 10.mp4", "clip 2.mp4"]
        );
    }

    /// Newest first is how Mike finds what an agent just made.
    #[test]
    fn date_sort_puts_the_undated_last_both_ways() {
        let rows = [
            entry("old", false, None, Some(1)),
            entry("none", false, None, None),
            entry("new", false, None, Some(9)),
            entry("mid", false, None, Some(5)),
        ];
        assert_eq!(
            names(
                &FolderSort {
                    key: SortKey::Modified,
                    ascending: false
                }
                .apply(&rows)
            ),
            ["new", "mid", "old", "none"]
        );
        assert_eq!(
            names(
                &FolderSort {
                    key: SortKey::Modified,
                    ascending: true
                }
                .apply(&rows)
            ),
            ["old", "mid", "new", "none"]
        );
    }

    #[test]
    fn ties_go_by_name_whichever_way_the_column_runs() {
        let rows = [
            entry("b", false, Some(5), None),
            entry("a", false, Some(5), None),
            entry("c", false, Some(9), None),
        ];
        assert_eq!(
            names(
                &FolderSort {
                    key: SortKey::Size,
                    ascending: false
                }
                .apply(&rows)
            ),
            ["c", "a", "b"]
        );
        assert_eq!(
            names(
                &FolderSort {
                    key: SortKey::Size,
                    ascending: true
                }
                .apply(&rows)
            ),
            ["a", "b", "c"]
        );
    }

    fn crumb(name: &str, path: &str) -> Crumb {
        Crumb {
            name: name.into(),
            path: path.into(),
        }
    }

    fn trail(path: &str, is_file: bool) -> Trail {
        Trail {
            path: path.into(),
            is_file,
        }
    }

    #[test]
    fn under_is_inside_and_not_itself() {
        assert!(is_under("/a/b/c", "/a"));
        assert!(is_under("/a/b", "/a/"));
        assert!(!is_under("/a", "/a"));
        assert!(!is_under("/ab/c", "/a"));
        assert!(is_under("/a", "/"));
        assert!(is_under("C:\\dev\\x", "C:/dev"));
        assert!(is_under("C:/dev", "C:/"));
    }

    #[test]
    fn going_up_from_a_file_leaves_a_trail_to_it() {
        let file = trail("/me/dev/src/main.rs", true);
        assert_eq!(next_trail(None, &file, "/me/dev"), Some(file.clone()));
        // Further up, from the folder the trail ran through, it's kept.
        let src = trail("/me/dev/src", false);
        assert_eq!(next_trail(Some(&file), &src, "/me"), Some(file));
    }

    #[test]
    fn going_down_along_the_trail_keeps_it_until_its_end() {
        let file = trail("/me/dev/src/main.rs", true);
        let me = trail("/me", false);
        assert_eq!(next_trail(Some(&file), &me, "/me/dev"), Some(file.clone()));
        let dev = trail("/me/dev", false);
        assert_eq!(
            next_trail(Some(&file), &dev, "/me/dev/src"),
            Some(file.clone())
        );
        // Reaching the file itself leaves nothing below to show.
        let src = trail("/me/dev/src", false);
        assert_eq!(next_trail(Some(&file), &src, "/me/dev/src/main.rs"), None);
    }

    #[test]
    fn going_off_the_trail_drops_it_or_starts_another() {
        let file = trail("/me/dev/src/main.rs", true);
        let dev = trail("/me/dev", false);
        assert_eq!(next_trail(Some(&file), &dev, "/me/dev/docs"), None);
        // Up from somewhere off the old trail: the new place is the trail.
        let docs = trail("/me/dev/docs", false);
        assert_eq!(next_trail(Some(&file), &docs, "/me/dev"), Some(docs));
    }

    #[test]
    fn a_trail_is_the_steps_below_the_folder() {
        let file = trail("/me/dev/src/main.rs", true);
        assert_eq!(
            trail_crumbs("/me/dev", &file),
            [
                (crumb("src", "/me/dev/src"), false),
                (crumb("main.rs", "/me/dev/src/main.rs"), true)
            ]
        );
        assert_eq!(trail_crumbs("/me/dev/src/main.rs", &file), []);
        assert_eq!(trail_crumbs("/other", &file), []);
        assert_eq!(
            trail_crumbs("/", &trail("/tmp", false)),
            [(crumb("tmp", "/tmp"), false)]
        );
    }

    #[test]
    fn crumbs_start_at_home_when_under_it() {
        assert_eq!(
            crumbs("/Users/me/dev/clips/", "/Users/me"),
            [
                crumb("me", "/Users/me"),
                crumb("dev", "/Users/me/dev"),
                crumb("clips", "/Users/me/dev/clips")
            ]
        );
        assert_eq!(crumbs("/Users/me", "/Users/me"), [crumb("me", "/Users/me")]);
    }

    #[test]
    fn crumbs_start_at_the_disk_outside_home() {
        // A sibling that only shares the prefix isn't under home.
        assert_eq!(
            crumbs("/Users/merle/x", "/Users/me"),
            [
                crumb("/", "/"),
                crumb("Users", "/Users"),
                crumb("merle", "/Users/merle"),
                crumb("x", "/Users/merle/x")
            ]
        );
        assert_eq!(crumbs("/", "/Users/me"), [crumb("/", "/")]);
    }

    #[test]
    fn parent_stops_at_the_top() {
        assert_eq!(parent("/a/b/").as_deref(), Some("/a"));
        assert_eq!(parent("/a").as_deref(), Some("/"));
        assert_eq!(parent("/"), None);
    }

    #[test]
    fn decodes_a_runners_list() {
        let folder = FolderContents::decode(&json!({
            "path": "/w/site",
            "truncated": true,
            "entries": [
                {"name": "docs", "isFolder": true, "hidden": false, "modifiedAt": "2026-11-09T01:02:03.000Z"},
                {"name": ".env", "isFolder": false, "size": 12, "modifiedAt": "2026-11-09T01:02:03.000Z"},
                {"name": "big.bin", "isFolder": false, "size": 1e100},
                {"isFolder": false}
            ]
        }));
        assert_eq!(folder.path, "/w/site");
        assert!(folder.truncated);
        assert_eq!(folder.entries.len(), 3, "the one with no name is dropped");
        assert_eq!(folder.entries[0].path, "/w/site/docs");
        assert!(folder.entries[0].is_folder);
        assert_eq!(folder.entries[0].size, None);
        assert!(
            folder.entries[1].hidden,
            "a dotfile with no hidden flag is hidden"
        );
        assert_eq!(folder.entries[1].size, Some(12));
        assert_eq!(folder.entries[2].size, None, "a size of 1e100 isn't a size");
    }

    #[test]
    fn sizes_read_like_the_finder() {
        assert_eq!(size_words(0), "0 bytes");
        assert_eq!(size_words(1), "1 byte");
        assert_eq!(size_words(999), "999 bytes");
        assert_eq!(size_words(1_000), "1 KB");
        assert_eq!(size_words(12_345), "12 KB");
        assert_eq!(size_words(4_500_000), "4.5 MB");
        assert_eq!(size_words(1_530_000_000), "1.53 GB");
    }

    #[test]
    fn base64_round_trips_with_and_without_padding() {
        assert_eq!(base64_decode("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(base64_decode("SGVsbG8").unwrap(), b"Hello");
        assert_eq!(base64_decode("").unwrap(), b"");
        assert!(base64_decode("not*valid").is_none());
    }

    // Daybreak 170, round 11 (Gemini's): a picture's answer was decoded
    // whole before its size was checked, however much more than it was
    // asked for the runner sent.
    #[test]
    fn an_answer_bigger_than_asked_for_isnt_decoded() {
        let answer =
            |data: &str| json!({ "path": "/w/a.png", "size": 9, "modifiedAt": "x", "data": data });
        // "Hello" is 5 bytes: asked for 5, it's read.
        let read = FileRead::decode_at_most(&answer("SGVsbG8="), 5).unwrap();
        assert_eq!(read.data, b"Hello");
        assert!(!read.truncated);
        // Asked for 1 byte, 3,000 bytes' worth isn't decoded.
        let big = "QUFB".repeat(1000);
        let read = FileRead::decode_at_most(&answer(&big), 1).unwrap();
        assert!(read.truncated);
        assert!(read.data.is_empty());
        assert_eq!(read.path, "/w/a.png");
        // Line breaks in the base64 are skipped as before.
        assert_eq!(base64_decode("SGVs\nbG8=").unwrap(), b"Hello");
    }

    #[test]
    fn a_file_read_answer_decodes() {
        let read = FileRead::decode(&json!({ "path": "/w/a.md", "size": 5, "modifiedAt": "2026-11-09T00:00:00.000Z", "mediaType": "text/markdown", "data": "SGVsbG8=", "truncated": true })).unwrap();
        assert_eq!(read.data, b"Hello");
        assert_eq!(read.media_type.as_deref(), Some("text/markdown"));
        assert!(read.truncated);
        let same = FileRead::decode(
            &json!({ "path": "/w/a.md", "unchanged": true, "size": 5, "modifiedAt": "x" }),
        )
        .unwrap();
        assert!(same.unchanged);
        assert!(same.data.is_empty());
        // Neither bytes nor "unchanged" is no answer at all.
        assert!(FileRead::decode(&json!({ "path": "/w/a.md" })).is_none());
    }

    #[test]
    fn the_path_bar_keeps_the_nearest_names() {
        let widths = [40., 40., 40., 40.];
        assert_eq!(tucked_count(&widths, 10., 20., 500.), 0);
        assert_eq!(tucked_count(&widths, 10., 20., 190.), 0, "exactly fits");
        assert_eq!(tucked_count(&widths, 10., 20., 189.), 1);
        assert_eq!(
            tucked_count(&widths, 10., 20., 100.),
            3,
            "the last always stays"
        );
        assert_eq!(tucked_count(&widths, 10., 20., 10.), 3);
        assert_eq!(tucked_count(&[], 10., 20., 10.), 0);
    }

    #[test]
    fn the_icons_fill_the_pane() {
        // 300 wide: 283 of room, two tiles of 141.
        assert_eq!(grid_columns(300.), (2, 141.));
        // Narrower than a tile still shows one.
        assert_eq!(grid_columns(60.), (1, 110.));
        assert_eq!(grid_columns(600.), (5, 116.));
    }

    #[test]
    fn the_view_mode_switches_and_says_so() {
        assert_eq!(FolderMode::default(), FolderMode::List);
        assert_eq!(FolderMode::List.switch_title(), "Show as icons");
        assert_eq!(FolderMode::Icons.switch_title(), "Show as a list");
        assert_eq!(FolderMode::from_name("icons"), Some(FolderMode::Icons));
        assert_eq!(FolderMode::List.other(), FolderMode::Icons);
    }

    fn paths(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| format!("/f/{n}")).collect()
    }

    #[test]
    fn clicks_pick_add_and_run() {
        let rows = paths(&["a", "b", "c", "d", "e"]);
        let mut picked = Selection::default();
        picked.click(&rows, "/f/b", false, false);
        assert_eq!(picked.paths, paths(&["b"]));
        // ⌘-click adds, and takes away again.
        picked.click(&rows, "/f/d", true, false);
        assert_eq!(picked.in_order(&rows), paths(&["b", "d"]));
        picked.click(&rows, "/f/b", true, false);
        assert_eq!(picked.in_order(&rows), paths(&["d"]));
        // ⇧-click runs from the last click, either way.
        picked.click(&rows, "/f/b", false, false);
        picked.click(&rows, "/f/e", false, true);
        assert_eq!(picked.in_order(&rows), paths(&["b", "c", "d", "e"]));
        picked.click(&rows, "/f/a", false, true);
        assert_eq!(picked.in_order(&rows), paths(&["a", "b"]));
    }

    #[test]
    fn arrows_move_and_extend() {
        let rows = paths(&["a", "b", "c", "d"]);
        let mut picked = Selection::default();
        picked.step(&rows, 1, false);
        assert_eq!(
            picked.paths,
            paths(&["a"]),
            "down with nothing picked is the first"
        );
        picked.step(&rows, 1, false);
        assert_eq!(picked.paths, paths(&["b"]));
        picked.step(&rows, 1, true);
        picked.step(&rows, 1, true);
        assert_eq!(picked.in_order(&rows), paths(&["b", "c", "d"]));
        picked.step(&rows, 1, true);
        assert_eq!(
            picked.in_order(&rows),
            paths(&["b", "c", "d"]),
            "stops at the end"
        );
        picked.step(&rows, -1, false);
        assert_eq!(picked.paths, paths(&["c"]));
        // A row of tiles at a time in the icons.
        picked.step(&rows, -2, false);
        assert_eq!(picked.paths, paths(&["a"]));
        let mut none = Selection::default();
        none.step(&rows, -1, false);
        assert_eq!(
            none.paths,
            paths(&["d"]),
            "up with nothing picked is the last"
        );
        none.select_all(&rows);
        assert_eq!(none.in_order(&rows), rows);
    }

    #[test]
    fn a_row_thats_gone_leaves_the_selection() {
        let rows = paths(&["a", "b", "c"]);
        let mut picked = Selection::of(paths(&["b", "c"]));
        picked.keep_only(&paths(&["a", "c"]));
        assert_eq!(picked.paths, paths(&["c"]));
        picked.step(&paths(&["a", "c"]), -1, false);
        assert_eq!(picked.paths, paths(&["a"]));
        let _ = rows;
    }

    #[test]
    fn typing_picks_the_row_its_name_starts_with() {
        let names = ["docs", "logs", "mockups", "screens", "src"];
        assert_eq!(type_select(&names, "s", None), Some(3));
        assert_eq!(
            type_select(&names, "Sr", None),
            Some(4),
            "case doesn't matter"
        );
        // More of the picked row's name keeps it; another letter goes on from it.
        assert_eq!(type_select(&names, "lo", Some(1)), Some(1));
        assert_eq!(type_select(&names, "s", Some(4)), Some(4));
        assert_eq!(
            type_select(&names, "d", Some(4)),
            Some(0),
            "round from the top"
        );
        assert_eq!(type_select(&names, "z", Some(1)), None);
        assert_eq!(type_select(&names, "", Some(1)), None);
    }

    #[test]
    fn a_folder_that_cant_be_read_says_why() {
        assert_eq!(
            failure_words(-32602, "No such folder: /a/b", None),
            "This folder isn't there any more."
        );
        assert_eq!(
            failure_words(-32602, "Not a folder: /a/b", None),
            "Couldn't read this folder."
        );
        assert_eq!(
            failure_words(-32601, "Method not found", Some("mac-mini")),
            "mac-mini's runner needs updating to show folders."
        );
        assert_eq!(
            failure_words(-32602, "No such folder: /a/b", Some("mac-mini")),
            "Couldn't read this folder on mac-mini."
        );
    }

    #[test]
    fn thumbnails_are_for_pictures_this_app_can_draw() {
        let picture = |name: &str, size: i64| FolderEntry {
            name: name.into(),
            path: format!("/f/{name}"),
            size: Some(size),
            ..Default::default()
        };
        assert!(thumbnails(&picture("pricing-before.png", 6000)));
        assert!(thumbnails(&picture("Photo.JPG", 6000)));
        assert!(!thumbnails(&picture("clip.mov", 6000)));
        assert!(!thumbnails(&picture("huge.png", 200 * 1024 * 1024)));
        assert!(!thumbnails(&FolderEntry {
            name: "x.png".into(),
            is_folder: true,
            ..Default::default()
        }));
        assert!(!thumbnails(&FolderEntry {
            name: "refused-link.png".into(),
            size: None,
            ..Default::default()
        }));
        assert_eq!(settle_ms(10), 300);
        assert_eq!(settle_ms(5000), 3000);
    }

    #[test]
    fn picture_sizes_read_from_their_headers() {
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend_from_slice(&[0, 0, 4, 176, 0, 0, 3, 32]);
        assert_eq!(picture_size(&png), Some((1200, 800)));
        let gif = [b"GIF89a".as_slice(), &[40, 0, 30, 0, 0, 0]].concat();
        assert_eq!(picture_size(&gif), Some((40, 30)));
        assert_eq!(picture_size(b"not a picture"), None);
    }
}

// ---------------------------------------------------------------- files.read

/// What `files.read` answers (`FileRead`): the bytes (at most `maxBytes`,
/// `truncated` when the file is longer), or `unchanged` with no bytes when
/// `known` still matched the file.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileRead {
    pub path: String,
    pub size: i64,
    pub modified_at: String,
    pub media_type: Option<String>,
    pub data: Vec<u8>,
    pub truncated: bool,
    pub unchanged: bool,
}

impl FileRead {
    /// Neither the bytes nor "unchanged" is no answer at all.
    pub fn decode(value: &Value) -> Option<FileRead> {
        let unchanged = value
            .get("unchanged")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let data = value.get("data").and_then(Value::as_str).map(base64_decode);
        let data = match data {
            Some(bytes) => bytes?,
            None if unchanged => Vec::new(),
            None => return None,
        };
        Some(FileRead {
            path: value
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            size: value.get("size").and_then(Value::as_i64).unwrap_or(0),
            modified_at: value
                .get("modifiedAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            media_type: value
                .get("mediaType")
                .and_then(Value::as_str)
                .map(str::to_owned),
            data,
            truncated: value
                .get("truncated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            unchanged,
        })
    }
}

impl FileRead {
    /// As `decode`, but bytes over `most` aren't decoded: an answer whose
    /// data is longer than `most` bytes' base64 is `truncated`, with none.
    /// A runner's answer can be bigger than what it was asked for, and a
    /// picture's bytes were decoded whole before their size was checked
    /// (Gemini, Daybreak 170 round 11).
    pub fn decode_at_most(value: &Value, most: u64) -> Option<FileRead> {
        let text = value
            .get("data")
            .and_then(Value::as_str)
            .map_or(0, str::len) as u64;
        if text <= most.div_ceil(3).saturating_mul(4).saturating_add(4) {
            return FileRead::decode(value);
        }
        let mut head = serde_json::Map::new();
        for (key, field) in value.as_object()? {
            if key != "data" {
                head.insert(key.clone(), field.clone());
            }
        }
        head.insert("data".into(), Value::String(String::new()));
        let mut read = FileRead::decode(&Value::Object(head))?;
        read.truncated = true;
        Some(read)
    }
}

/// Plain base64, as the runner sends a file's bytes; `None` if it isn't.
/// Written out rather than a crate for the one place that reads it.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    fn value(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a') as u32 + 26),
            b'0'..=b'9' => Some((c - b'0') as u32 + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    // Read as it goes, not copied first without its line breaks.
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let mut buffer = 0u32;
    let mut bits = 0;
    let digits = text.bytes().filter(|b| !b.is_ascii_whitespace());
    for b in digits.take_while(|&b| b != b'=') {
        buffer = (buffer << 6) | value(b)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// A picture's size from its header (`ImageHeader`): PNG, JPEG, GIF and WebP.
/// None for anything else.
pub fn picture_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?);
        let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?);
        return Some((width, height));
    }
    if bytes.len() >= 10 && bytes.starts_with(b"GIF8") {
        let width = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let height = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        return Some((width, height));
    }
    if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return match &bytes[12..16] {
            b"VP8 " => Some((
                u16::from_le_bytes([bytes[26], bytes[27]]) as u32 & 0x3fff,
                u16::from_le_bytes([bytes[28], bytes[29]]) as u32 & 0x3fff,
            )),
            b"VP8L" => {
                let b = &bytes[21..25];
                Some((
                    ((b[1] as u32 & 0x3f) << 8 | b[0] as u32) + 1,
                    (((b[3] as u32 & 0xf) << 10)
                        | ((b[2] as u32) << 2)
                        | ((b[1] as u32 & 0xc0) >> 6))
                        + 1,
                ))
            }
            b"VP8X" => Some((
                1 + (bytes[24] as u32 | (bytes[25] as u32) << 8 | (bytes[26] as u32) << 16),
                1 + (bytes[27] as u32 | (bytes[28] as u32) << 8 | (bytes[29] as u32) << 16),
            )),
            _ => None,
        };
    }
    if bytes.len() >= 4 && bytes.starts_with(&[0xff, 0xd8]) {
        let mut i = 2;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xff {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            if marker == 0xff {
                i += 1;
                continue;
            }
            let length = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            // Start-of-frame markers (not the DHT, JPEG or arithmetic-coding
            // ones between them) carry the size.
            if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) {
                let height = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                let width = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
                return Some((width, height));
            }
            if length < 2 {
                return None;
            }
            i += 2 + length;
        }
    }
    None
}
