// The Live pages list (docs/protocol/connection.md, `artifacts.list`): every
// HTML page an agent showed in a reply or pinned, or that was opened in the
// app, with its web copy. The runner keeps the list and sends the whole of it
// each time it changes; what a row says, what the search and the filter leave
// and what picking it does are worked out here, with no window. The views
// are gpui/src/live_pages_list.rs: the Live pages page, a project's panel
// beside its threads, and Open Anything's group.
use crate::home::HomeStat;
use crate::inbox::fold;
use serde_json::Value;
use std::collections::HashSet;

/// The page's name: the rail button, the list's title, the panel's tab and
/// Open Anything's group.
pub const TITLE: &str = "Live pages";
/// The list with no pages at all.
pub const EMPTY: &str = "Pages an agent shows you, and HTML files you open, are listed here.";
/// The list with pages, none of which the search or the filter leaves.
pub const NO_MATCH: &str = "No pages match.";
/// The filter's tooltip, by whether it's on.
pub const FILTER_OFF_TIP: &str = "Hide pages you only opened once";
pub const FILTER_ON_TIP: &str = "Hiding pages you only opened once. Click to show every page";

/// A thread or a project a page came up in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Named {
    pub id: String,
    pub title: String,
}

/// Who can open a page's web copy, if it has one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sharing {
    /// Anyone with the link.
    Shared,
    Private,
    NotOnWeb,
}

impl Sharing {
    pub const fn label(self) -> &'static str {
        match self {
            Sharing::Shared => "Shared",
            Sharing::Private => "Private",
            Sharing::NotOnWeb => "Not on the web",
        }
    }
}

/// What picking a row puts in the main area.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum View {
    /// The file, in the page viewer.
    Page { path: String },
    /// Only its web copy can be shown: the file was never opened on this
    /// Mac, or has gone. The viewer loads its saved HTML.
    Web { url: String, missing: bool },
    /// The file has gone and there's no web copy: all that's left is taking
    /// it off the list.
    Gone,
}

/// A row of the list (`LivePage` in the protocol).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LivePage {
    /// The hash of the file's path; `web:<slug>` for a web copy with none.
    pub id: String,
    pub title: String,
    pub path: Option<String>,
    /// The file isn't there now.
    pub missing: bool,
    pub url: Option<String>,
    /// Its web copy opens for anyone with the link.
    pub public: bool,
    pub has_tables: bool,
    /// The threads that showed or opened it, the latest first, and theirs.
    pub threads: Vec<Named>,
    pub projects: Vec<Named>,
    pub shown_by_agent: bool,
    pub opens: u64,
    /// Opened at most once, never shared, holding no data.
    pub one_off: bool,
    /// When it was last opened, shown or saved, in ms.
    pub at: i64,
}

fn named_list(v: &Value) -> Vec<Named> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| {
            let id = n["id"].as_str().filter(|s| !s.is_empty())?;
            Some(Named {
                id: id.to_owned(),
                title: n["title"].as_str().unwrap_or_default().to_owned(),
            })
        })
        .collect()
}

impl LivePage {
    /// One row, or None for one with no id. Fields this build doesn't know
    /// are left alone, and a missing one reads as its quiet value.
    pub fn decode(v: &Value) -> Option<LivePage> {
        let id = v["id"].as_str().filter(|s| !s.is_empty())?;
        let text = |key: &str| {
            v[key]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let url = text("url");
        Some(LivePage {
            id: id.to_owned(),
            title: text("title").unwrap_or_else(|| "HTML page".to_owned()),
            path: text("path"),
            missing: v["missing"] == true,
            public: url.is_some() && v["visibility"] == "public",
            url,
            has_tables: v["hasTables"] == true,
            threads: named_list(&v["threads"]),
            projects: named_list(&v["projects"]),
            shown_by_agent: v["shownByAgent"] == true,
            opens: v["opens"].as_u64().unwrap_or(0),
            one_off: v["oneOff"] == true,
            at: v["at"]
                .as_i64()
                .or_else(|| v["at"].as_f64().map(|f| f as i64))
                .unwrap_or(0),
        })
    }

    /// `artifacts.list`'s and `artifacts.updated`'s `pages`, newest first.
    pub fn decode_list(v: &Value) -> Vec<LivePage> {
        let mut list: Vec<LivePage> = v
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(LivePage::decode)
            .collect();
        // The runner sends them newest first; a stable sort keeps its order
        // among pages of the same moment.
        list.sort_by_key(|page| std::cmp::Reverse(page.at));
        list
    }

    pub fn sharing(&self) -> Sharing {
        match (&self.url, self.public) {
            (Some(_), true) => Sharing::Shared,
            (Some(_), false) => Sharing::Private,
            (None, _) => Sharing::NotOnWeb,
        }
    }

    /// The row's icon: who can open it, or that its file has gone.
    pub fn symbol(&self) -> &'static str {
        if self.missing {
            return "exclamationmark.triangle";
        }
        match self.sharing() {
            Sharing::Shared => "globe",
            Sharing::Private => "lock",
            Sharing::NotOnWeb => "doc",
        }
    }

    /// The quiet line under the title: "Shared · Holds data".
    pub fn status_line(&self) -> String {
        if self.missing {
            return "File moved or deleted".to_owned();
        }
        let sharing = self.sharing().label();
        if self.has_tables {
            format!("{sharing} · Holds data")
        } else {
            sharing.to_owned()
        }
    }

    /// The project named under the title, if known.
    pub fn subtitle(&self) -> Option<&str> {
        self.project()
            .map(|p| p.title.trim())
            .filter(|name| !name.is_empty())
    }

    /// The latest thread's project.
    pub fn project(&self) -> Option<&Named> {
        self.projects.first()
    }

    /// Open Anything's words on the right: "Home · Shared".
    pub fn detail(&self) -> String {
        let state = if self.missing {
            "File moved or deleted"
        } else {
            self.sharing().label()
        };
        match self.project().filter(|p| !p.title.is_empty()) {
            Some(project) => format!("{} · {state}", project.title),
            None => state.to_owned(),
        }
    }

    /// What picking it shows.
    pub fn view(&self) -> View {
        match (&self.path, &self.url) {
            (Some(path), _) if !self.missing => View::Page { path: path.clone() },
            (_, Some(url)) => View::Web {
                url: url.clone(),
                missing: self.missing,
            },
            _ => View::Gone,
        }
    }

    /// The file, when there is one to show beside a thread or in Finder.
    pub fn file(&self) -> Option<&str> {
        self.path.as_deref().filter(|_| !self.missing)
    }

    /// Whether Remove from list is offered: only with no web copy, as one
    /// still up stays listed whatever this Mac forgets.
    pub fn can_forget(&self) -> bool {
        self.url.is_none()
    }

    /// Whether its web copy can be changed with no file to name it by
    /// (`artifacts.manage`'s `source`): the runner takes only the hash of a
    /// path there, not the `web:<slug>` of a copy the admin CLI made.
    pub fn can_manage_by_id(&self) -> bool {
        self.url.is_some()
            && self.id.len() == 64
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    /// Whether it came up in any of `projects`.
    pub fn in_projects(&self, projects: &[&str]) -> bool {
        self.projects
            .iter()
            .any(|x| projects.contains(&x.id.as_str()))
    }

    /// The row's tooltip: what doesn't fit its one line. Where the file is
    /// (`home` shortened to `~`), the threads it came from and how often it
    /// was opened.
    pub fn tip(&self, home: &str) -> String {
        let mut lines = Vec::new();
        match &self.path {
            Some(path) => lines.push(crate::new_thread::abbreviate_home(path, home)),
            None => lines.push("Only its web copy is known to this Mac".to_owned()),
        }
        if self.missing {
            lines.push("The file has been moved or deleted".to_owned());
        }
        let threads: Vec<&str> = self
            .threads
            .iter()
            .map(|t| {
                if t.title.is_empty() {
                    "Untitled"
                } else {
                    t.title.as_str()
                }
            })
            .collect();
        if !threads.is_empty() {
            lines.push(format!("From {}", threads.join(", ")));
        }
        match self.opens {
            0 => {}
            1 => lines.push("Opened once".to_owned()),
            n => lines.push(format!("Opened {n} times")),
        }
        lines.join("\n")
    }

    /// Whether its title has every word typed.
    pub fn matches(&self, query: &str) -> bool {
        let title = fold(&self.title);
        fold(query).split_whitespace().all(|w| title.contains(w))
    }
}

/// The pages the search and the filter leave, in the list's order.
pub fn shown<'a>(pages: &'a [LivePage], query: &str, hide_one_offs: bool) -> Vec<&'a LivePage> {
    pages
        .iter()
        .filter(|p| !(hide_one_offs && p.one_off))
        .filter(|p| p.matches(query))
        .collect()
}

/// Count the full list, even when the sidebar shows only search results.
pub fn overview_stats(pages: &[LivePage]) -> [HomeStat; 6] {
    let mut projects = HashSet::new();
    let (mut shared, mut private, mut tables, mut web_only) = (0, 0, 0, 0);
    for page in pages {
        projects.extend(page.projects.iter().map(|p| &p.id));
        match page.sharing() {
            Sharing::Shared => shared += 1,
            Sharing::Private => private += 1,
            Sharing::NotOnWeb => {}
        }
        tables += usize::from(page.has_tables);
        web_only += usize::from(page.url.is_some() && page.file().is_none());
    }
    [
        HomeStat::new(
            pages.len(),
            "Pages",
            "All pages, including those hidden by the filter or search",
        ),
        HomeStat::new(
            projects.len(),
            "Projects",
            "Projects with at least one page",
        ),
        HomeStat::new(shared, "Shared", "Pages anyone with the link can open"),
        HomeStat::new(private, "Private links", "Pages with a private web copy"),
        HomeStat::new(
            tables,
            "With data tables",
            "Pages that store data in tables",
        ),
        HomeStat::new(
            web_only,
            "Web only",
            "Pages with a web copy and no file on this computer",
        ),
    ]
}

/// A project's panel beside its threads: the pages that came up in any of
/// the thread's projects, newest first.
pub fn for_projects(pages: &[LivePage], projects: &[&str]) -> Vec<LivePage> {
    pages
        .iter()
        .filter(|p| p.in_projects(projects))
        .cloned()
        .collect()
}

/// How many `for_projects` would list: the panel's rail button and its badge.
pub fn count_for_projects(pages: &[LivePage], projects: &[&str]) -> usize {
    pages.iter().filter(|p| p.in_projects(projects)).count()
}

/// Whether opening `path` is told to the runner (`artifacts.recordOpen`): a
/// whole path to an HTML file, as the runner takes no other.
pub fn counts_as_page(path: &str) -> bool {
    let whole = path.starts_with('/') || crate::reducer::text::is_windows_path(path);
    let lower = path.to_ascii_lowercase();
    whole && (lower.ends_with(".html") || lower.ends_with(".htm"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(id: &str, title: &str, at: i64) -> Value {
        json!({ "id": id, "title": title, "path": format!("/Users/alex/pages/{id}.html"), "threads": [], "projects": [], "opens": 2, "at": at })
    }

    fn in_project(mut v: Value, id: &str, title: &str) -> Value {
        v["projects"] = json!([{ "id": id, "title": title }]);
        v
    }

    fn list(rows: Vec<Value>) -> Vec<LivePage> {
        LivePage::decode_list(&Value::Array(rows))
    }

    #[test]
    fn a_row_reads_what_the_runner_sends_and_ignores_the_rest() {
        let v = json!({
            "id": "abc", "title": "Christmas BBQ RSVP", "path": "/Users/alex/bbq.html",
            "url": "https://x.test/a/0123", "visibility": "public", "hasTables": true,
            "threads": [{ "id": "t1", "title": "BBQ invites" }, { "title": "no id" }],
            "projects": [{ "id": "p1", "title": "Home" }],
            "shownByAgent": true, "opens": 4, "at": 1_700_000_000_000_i64,
            "somethingNew": { "nested": true },
        });
        let p = LivePage::decode(&v).unwrap();
        assert_eq!(p.title, "Christmas BBQ RSVP");
        assert_eq!(p.path.as_deref(), Some("/Users/alex/bbq.html"));
        assert_eq!(p.sharing(), Sharing::Shared);
        assert!(p.has_tables && p.shown_by_agent && !p.one_off && !p.missing);
        assert_eq!(p.threads.len(), 1);
        assert_eq!(p.project().map(|x| x.title.as_str()), Some("Home"));
        assert_eq!(p.opens, 4);
        assert_eq!(p.at, 1_700_000_000_000);
        // Nothing but an id still makes a row; none makes none.
        let bare = LivePage::decode(&json!({ "id": "x" })).unwrap();
        assert_eq!(bare.title, "HTML page");
        assert_eq!(bare.sharing(), Sharing::NotOnWeb);
        assert!(LivePage::decode(&json!({ "title": "No id" })).is_none());
        assert!(LivePage::decode_list(&json!("not a list")).is_empty());
    }

    #[test]
    fn the_status_line_says_who_can_open_it_and_whether_it_holds_data() {
        let line = |v: Value| LivePage::decode(&v).unwrap().status_line();
        assert_eq!(line(json!({ "id": "a" })), "Not on the web");
        assert_eq!(
            line(json!({ "id": "a", "url": "https://x/a/1", "visibility": "private" })),
            "Private"
        );
        assert_eq!(
            line(json!({ "id": "a", "url": "https://x/a/1", "visibility": "public" })),
            "Shared"
        );
        assert_eq!(
            line(
                json!({ "id": "a", "url": "https://x/a/1", "visibility": "public", "hasTables": true })
            ),
            "Shared · Holds data"
        );
        // Public means nothing without a link to open.
        assert_eq!(
            line(json!({ "id": "a", "visibility": "public" })),
            "Not on the web"
        );
        assert_eq!(
            line(json!({ "id": "a", "missing": true, "url": "https://x/a/1", "hasTables": true })),
            "File moved or deleted"
        );
    }

    #[test]
    fn the_icon_says_shared_private_or_not_on_the_web() {
        let symbol = |v: Value| LivePage::decode(&v).unwrap().symbol();
        assert_eq!(symbol(json!({ "id": "a" })), "doc");
        assert_eq!(symbol(json!({ "id": "a", "url": "u" })), "lock");
        assert_eq!(
            symbol(json!({ "id": "a", "url": "u", "visibility": "public" })),
            "globe"
        );
        assert_eq!(
            symbol(json!({ "id": "a", "url": "u", "missing": true })),
            "exclamationmark.triangle"
        );
    }

    #[test]
    fn pages_stay_newest_first_across_projects() {
        let pages = list(vec![
            page("loose-new", "Kite log", 900),
            in_project(page("tb-old", "Usage rings", 100), "p_tb", "Threadbear"),
            in_project(page("home-new", "BBQ RSVP", 800), "p_home", "Home"),
            in_project(page("tb-new", "Answer speed", 700), "p_tb", "Threadbear"),
            in_project(page("home-old", "Garden lights", 200), "p_home", "Home"),
        ]);
        let rows = shown(&pages, "", false);
        assert_eq!(
            rows.iter()
                .map(|p| (p.title.as_str(), p.subtitle()))
                .collect::<Vec<_>>(),
            vec![
                ("Kite log", None),
                ("BBQ RSVP", Some("Home")),
                ("Answer speed", Some("Threadbear")),
                ("Garden lights", Some("Home")),
                ("Usage rings", Some("Threadbear"))
            ]
        );
    }

    #[test]
    fn a_page_in_several_projects_names_its_latest_threads_project() {
        let mut both = page("both", "Shared page", 500);
        both["projects"] =
            json!([{ "id": "p_new", "title": "Newer" }, { "id": "p_old", "title": "Older" }]);
        let pages = list(vec![both]);
        assert_eq!(pages[0].subtitle(), Some("Newer"));
        // Each project's panel has it all the same.
        assert_eq!(for_projects(&pages, &["p_old"]).len(), 1);
        assert_eq!(for_projects(&pages, &["p_new"]).len(), 1);
        assert!(for_projects(&pages, &["p_other"]).is_empty());
        assert!(for_projects(&pages, &[]).is_empty());
        assert_eq!(count_for_projects(&pages, &["p_old", "p_new"]), 1);
        assert_eq!(count_for_projects(&pages, &["p_other"]), 0);
    }

    #[test]
    fn the_filter_hides_one_offs_and_is_off_unless_asked() {
        let mut once = page("once", "Scratch mockup", 300);
        once["oneOff"] = json!(true);
        let pages = list(vec![page("kept", "Kept page", 400), once]);
        assert_eq!(shown(&pages, "", false).len(), 2);
        let left = shown(&pages, "", true);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].title, "Kept page");
        // The last match may be a one-off.
        let only_once = list(vec![{
            let mut v = in_project(page("o", "Only once", 1), "p", "Proj");
            v["oneOff"] = json!(true);
            v
        }]);
        assert!(shown(&only_once, "", true).is_empty());
    }

    #[test]
    fn search_narrows_by_title_whatever_the_case_or_accents() {
        let pages = list(vec![
            page("a", "Christmas BBQ RSVP", 3),
            page("b", "Café menu", 2),
            page("c", "Garden lights 3D", 1),
        ]);
        let found = |q: &str| {
            shown(&pages, q, false)
                .into_iter()
                .map(|p| p.title.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(found("bbq"), vec!["Christmas BBQ RSVP"]);
        assert_eq!(found("  rsvp christmas "), vec!["Christmas BBQ RSVP"]);
        assert_eq!(found("cafe"), vec!["Café menu"]);
        assert_eq!(found("").len(), 3);
        assert!(found("nothing like it").is_empty());
        // By its title only: not its path.
        assert!(found("pages").is_empty());
    }

    #[test]
    fn overview_counts_distinct_projects_and_only_existing_web_links() {
        let pages = list(vec![
            in_project(page("local", "Local", 200), "a", "Home"),
            json!({"id":"shared","url":"https://example.org/1","visibility":"public",
                "projects":[{"id":"a"},{"id":"b"}], "hasTables":true}),
            json!({"id":"moved","path":"/gone.html","missing":true,"url":"https://example.org/2"}),
            json!({"id":"gone","missing":true}),
        ]);
        assert_eq!(
            overview_stats(&pages).map(|stat| stat.value),
            ["4", "2", "1", "1", "1", "2"]
        );
        assert!(overview_stats(&[]).iter().all(|stat| stat.value == "0"));
    }

    #[test]
    fn picking_shows_the_file_or_only_its_web_copy_or_offers_to_forget_it() {
        let view = |v: Value| LivePage::decode(&v).unwrap().view();
        assert_eq!(
            view(json!({ "id": "a", "path": "/p/a.html", "url": "https://x/a/1" })),
            View::Page {
                path: "/p/a.html".into()
            }
        );
        assert_eq!(
            view(json!({ "id": "web:1", "url": "https://x/a/1" })),
            View::Web {
                url: "https://x/a/1".into(),
                missing: false
            }
        );
        assert_eq!(
            view(
                json!({ "id": "a", "path": "/p/a.html", "missing": true, "url": "https://x/a/1" })
            ),
            View::Web {
                url: "https://x/a/1".into(),
                missing: true
            }
        );
        assert_eq!(
            view(json!({ "id": "a", "path": "/p/a.html", "missing": true })),
            View::Gone
        );
        let p = |v: Value| LivePage::decode(&v).unwrap();
        // Remove from list only with no web copy; a file only while it's there.
        assert!(p(json!({ "id": "a", "path": "/p/a.html" })).can_forget());
        assert!(!p(json!({ "id": "a", "path": "/p/a.html", "url": "u" })).can_forget());
        assert_eq!(
            p(json!({ "id": "a", "path": "/p/a.html" })).file(),
            Some("/p/a.html")
        );
        assert_eq!(
            p(json!({ "id": "a", "path": "/p/a.html", "missing": true })).file(),
            None
        );
        // A web copy is changed by its id only where that's a path's hash.
        let hash = "0123456789abcdef".repeat(4);
        assert!(p(json!({ "id": hash, "url": "https://x/a/1" })).can_manage_by_id());
        assert!(!p(json!({ "id": hash })).can_manage_by_id());
        assert!(!p(json!({ "id": "web:abc", "url": "https://x/a/1" })).can_manage_by_id());
        assert!(
            !p(json!({ "id": hash.to_uppercase(), "url": "https://x/a/1" })).can_manage_by_id()
        );
    }

    #[test]
    fn the_tooltip_has_the_path_the_threads_and_how_often() {
        let p = LivePage::decode(&json!({
            "id": "a", "title": "T", "path": "/Users/alex/pages/bbq.html", "opens": 3,
            "threads": [{ "id": "t1", "title": "BBQ invites" }, { "id": "t2", "title": "" }],
        }))
        .unwrap();
        assert_eq!(
            p.tip("/Users/alex"),
            "~/pages/bbq.html\nFrom BBQ invites, Untitled\nOpened 3 times"
        );
        let web = LivePage::decode(&json!({ "id": "web:1", "url": "https://x/a/1" })).unwrap();
        assert_eq!(
            web.tip("/Users/alex"),
            "Only its web copy is known to this Mac"
        );
    }

    #[test]
    fn open_anything_says_the_project_and_who_can_open_it() {
        let p = LivePage::decode(&in_project(
            json!({ "id": "a", "url": "u", "visibility": "public" }),
            "p",
            "Home",
        ))
        .unwrap();
        assert_eq!(p.detail(), "Home · Shared");
        assert_eq!(
            LivePage::decode(&json!({ "id": "a" })).unwrap().detail(),
            "Not on the web"
        );
    }

    #[test]
    fn only_a_whole_path_to_an_html_file_is_counted_as_opened() {
        assert!(counts_as_page("/Users/alex/a.html"));
        assert!(counts_as_page("/Users/alex/A.HTM"));
        assert!(counts_as_page("C:\\Users\\alex\\a.html"));
        assert!(!counts_as_page("a.html"));
        assert!(!counts_as_page("/Users/alex/a.md"));
        assert!(!counts_as_page("/Users/alex/html"));
    }
}
