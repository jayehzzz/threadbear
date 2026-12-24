//! The Plugins page (docs/protocol/plugins.md): what `plugins.list` says of
//! the plugins you've added and the ones your repos suggest, read
//! forgivingly, sorted into the page's groups and put into words. The views
//! are gpui/src/plugins_page.rs, which draws a `Detail` as it is, so what's
//! tested here is what's on screen.
//!
//! Every string a plugin or a repo wrote (its name, titles, commands, why
//! it's suggested) is untrusted. `line`, `exact` and `message` are the only
//! ways one gets into what's shown: they spell out characters that hide or
//! reorder text (`open_policy::visible`), and nothing here cuts one short,
//! as a cut command could hide its end. Paths, ids and digests are kept raw
//! too, to send back as they came.
use crate::agent_plugins::{PluginEntry, TrustState};
use crate::highlights::PanelItem;
use crate::inbox::{folder_name, ThreadSummary};
use crate::new_thread::abbreviate_home;
use crate::open_policy::visible;
use chrono::{DateTime, Datelike as _, TimeZone};
use serde_json::{json, Value};

/// The page's name: the left bar's button and the list's title.
pub const TITLE: &str = "Plugins";
/// The list with nothing on it.
pub const NONE_YET: &str = "No plugins yet. A repo in one of your projects, or that you have a thread in, can suggest its own, and they show up here. Or add a folder with a plugin in it. Nothing runs until you turn it on.";
/// Under the page's name while nothing is picked.
pub const ABOUT: &str = "Plugins add buttons and side panels to your threads. Pick one on the left to see what it's for.";
/// The warning over a Full access plugin.
pub const FULL_ACCESS: &str = "Full access. It can do anything you can do on this computer.";
/// A plugin that doesn't say what it looks like.
const PLAIN_ICON: &str = "shippingbox";
const TURN_ON_TIP: &str = "See what it can do, then turn it on";
pub const PICK_A_PROJECT: &str = "Pick at least one project first";
const UNREAD: &str = "Threadbear hasn't finished reading it. Try again in a moment";

// ------------------------------------------------- a plugin's own words

/// A name, title or sentence as one line: runs of spaces and line breaks are
/// one space, and characters that hide or reorder text are spelled out.
pub fn line(text: &str) -> String {
    // The emoji selector only picks a picture over a glyph: gone, not spelled.
    let kept: String = text.chars().filter(|c| *c != '\u{FE0F}').collect();
    visible(&kept.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// A command, page or host exactly as written, spaces and all.
pub fn exact(text: &str) -> String {
    visible(text)
}

/// A message, which can have lines of its own: each kept, the rest as `exact`.
pub fn message(text: &str) -> String {
    text.replace("\r\n", "\n")
        .split('\n')
        .map(|l| {
            visible(
                &l.replace('\t', "    ")
                    .chars()
                    .filter(|c| *c != '\u{FE0F}')
                    .collect::<String>(),
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A folder as shown, from the home folder down.
pub fn shown_path(path: &str, home: &str) -> String {
    exact(&abbreviate_home(path, home))
}

// ---------------------------------------------------------- what it sends

fn string(v: &Value, key: &str) -> Option<String> {
    v[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

fn words(v: &Value, key: &str) -> Option<String> {
    string(v, key).map(|s| line(&s)).filter(|s| !s.is_empty())
}

fn list<'a>(v: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    v[key].as_array().into_iter().flatten()
}

fn strings(v: &Value, key: &str) -> Vec<String> {
    list(v, key)
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn millis(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_f64().map(|f| f as i64))
        .unwrap_or_default()
}

/// Whether Threadbear holds it to a list, or it runs as you.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Limited,
    Full,
}

impl Access {
    /// Anything but `limited` is Full: a word this build doesn't know could
    /// mean more, never less.
    fn decode(v: &Value) -> Option<Self> {
        match v.as_str()? {
            "limited" => Some(Self::Limited),
            _ => Some(Self::Full),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReachKind {
    Run,
    /// A command after a turn.
    Turn,
    Git,
    Thread,
    Links,
    Prompt,
    Open,
    Page,
    Press,
    /// One a newer runner knows: its words are shown, and nothing is
    /// promised about what it leaves out.
    Other,
}

/// One thing a plugin can reach: `text`, then `code` whole.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reach {
    pub key: String,
    pub kind: ReachKind,
    pub text: String,
    pub code: Option<String>,
}

impl Reach {
    fn decode(v: &Value) -> Option<Self> {
        let kind = match v["kind"].as_str().unwrap_or_default() {
            "run" => ReachKind::Run,
            "turn" => ReachKind::Turn,
            "git" => ReachKind::Git,
            "thread" => ReachKind::Thread,
            "links" => ReachKind::Links,
            "prompt" => ReachKind::Prompt,
            "open" => ReachKind::Open,
            "page" => ReachKind::Page,
            "press" => ReachKind::Press,
            _ => ReachKind::Other,
        };
        let code = string(v, "code").map(|c| match kind {
            ReachKind::Prompt => message(&c),
            _ => exact(&c),
        });
        let text = words(v, "text").unwrap_or_default();
        // Nothing to show is still something it can reach: say so, from its
        // key, rather than leave it off the list you approve.
        let key = string(v, "key").unwrap_or_default();
        let text = match (&code, text.is_empty(), key.is_empty()) {
            (_, false, _) => text,
            (Some(_), true, _) => "Use".to_owned(),
            (None, true, false) => exact(&key),
            (None, true, true) => return None,
        };
        Some(Self {
            key,
            kind,
            text,
            code,
        })
    }

    fn decode_list(v: &Value, key: &str) -> Vec<Self> {
        list(v, key).filter_map(Self::decode).collect()
    }

    fn shown(&self, new: bool) -> Line {
        // The code goes on a line of its own, so the comma before it goes.
        let text = self.text.trim_end_matches([',', ':']).to_owned();
        Line {
            new,
            icon: Some(match self.kind {
                ReachKind::Run | ReachKind::Turn | ReachKind::Press => "terminal",
                ReachKind::Git => "arrow.triangle.branch",
                ReachKind::Thread => "bubble.left",
                ReachKind::Links => "link",
                ReachKind::Prompt => "paperplane",
                ReachKind::Open | ReachKind::Page => "globe",
                ReachKind::Other => "exclamationmark.triangle",
            }),
            text: if text.is_empty() {
                self.text.clone()
            } else {
                text
            },
            code: self.code.clone(),
            block: self.kind == ReachKind::Prompt,
            ..Line::default()
        }
    }
}

/// A button, a panel or a command after a turn that it adds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Adds {
    pub id: String,
    pub kind: AddsKind,
    pub title: String,
    pub detail: String,
    /// Why this one does nothing here.
    pub off: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddsKind {
    Button,
    Panel,
    AfterTurn,
    Other,
}

impl Adds {
    fn decode(v: &Value) -> Option<Self> {
        let kind = match v["kind"].as_str() {
            Some("button") => AddsKind::Button,
            Some("panel") => AddsKind::Panel,
            Some("afterTurn") => AddsKind::AfterTurn,
            _ => AddsKind::Other,
        };
        Some(Self {
            id: string(v, "id").unwrap_or_default(),
            kind,
            title: words(v, "title").or_else(|| words(v, "id"))?,
            detail: string(v, "detail")
                .map(|d| exact(d.trim()))
                .unwrap_or_default(),
            off: words(v, "off"),
        })
    }

    fn decode_list(v: &Value) -> Vec<Self> {
        list(v, "adds").filter_map(Self::decode).collect()
    }

    fn shown(&self) -> Line {
        let (text, icon) = match self.kind {
            AddsKind::Button => ("A button,", "cursorarrow.click"),
            AddsKind::Panel => ("A side panel,", "sidebar.right"),
            AddsKind::AfterTurn => ("A command,", "terminal"),
            AddsKind::Other => (
                "Something this Threadbear doesn't know,",
                "questionmark.circle",
            ),
        };
        let off = self.off.as_ref().map(|why| format!("Off. {why}"));
        Line {
            icon: Some(icon),
            text: text.to_owned(),
            strong: Some(self.title.clone()),
            note: off.or_else(|| (!self.detail.is_empty()).then(|| self.detail.clone())),
            ..Line::default()
        }
    }
}

/// A version of a plugin's folder, by its digest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VersionRef {
    pub digest: String,
    pub version: Option<String>,
}

impl VersionRef {
    fn decode(v: &Value) -> Option<Self> {
        Some(Self {
            digest: string(v, "digest")?,
            version: words(v, "version"),
        })
    }
}

/// How a version came to run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum How {
    You,
    Itself,
    Back,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub digest: String,
    pub version: Option<String>,
    pub at: i64,
    pub how: How,
    pub running: bool,
    /// It can't be gone back to.
    pub gone: bool,
}

impl Version {
    fn decode(v: &Value) -> Option<Self> {
        let named = VersionRef::decode(v)?;
        Some(Self {
            digest: named.digest,
            version: named.version,
            at: millis(&v["at"]),
            how: match v["how"].as_str() {
                Some("you") => How::You,
                Some("itself") => How::Itself,
                Some("back") => How::Back,
                _ => How::Unknown,
            },
            running: v["running"] == true,
            gone: v["gone"] == true,
        })
    }
}

/// A plugin you've added.
#[derive(Clone, Debug, PartialEq)]
pub struct Installed {
    pub id: String,
    /// Raw, to open.
    pub dir: String,
    /// Its title, or its name (an id) without one.
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub enabled: bool,
    pub valid: bool,
    pub trust: TrustState,
    pub digest: Option<String>,
    pub access: Access,
    pub full_why: Vec<String>,
    pub commands: Vec<String>,
    pub skills: Vec<(String, String)>,
    pub errors: Vec<String>,
    /// It has our section: it adds things you see, in the projects it's on for.
    pub has_ui: bool,
    pub adds: Vec<Adds>,
    pub ui_problem: Option<String>,
    pub reach: Vec<Reach>,
    pub page: Page,
    pub more: Vec<Reach>,
    pub needs_project: bool,
    /// Raw main checkouts, to send back.
    pub projects: Vec<String>,
    pub everywhere: bool,
    pub running: Option<VersionRef>,
    pub waiting: Option<VersionRef>,
    /// You've said not now to the one waiting.
    pub later: bool,
    pub held: Option<VersionRef>,
    pub versions: Vec<Version>,
    pub read_problem: Option<String>,
}

impl Installed {
    pub fn decode(v: &Value) -> Option<Self> {
        let base = PluginEntry::decode(v)?;
        // Without our section there's no `access`: a skill or a server is
        // Full access all the same.
        let access = Access::decode(&v["access"]).unwrap_or(
            if base.skills.is_empty() && base.mcp_servers.is_empty() && base.mcp_commands.is_empty()
            {
                Access::Limited
            } else {
                Access::Full
            },
        );
        let adds = Adds::decode_list(v);
        let reach = Reach::decode_list(v, "reach");
        let (waiting, held) = (
            VersionRef::decode(&v["waiting"]),
            VersionRef::decode(&v["held"]),
        );
        // Going back while a version waited holds that one too. It still wants
        // more than you've allowed, and what you went back to runs.
        let back = waiting.is_none()
            && held.is_some()
            && access == Access::Limited
            && base.trust_state == TrustState::Changed;
        let ui_problem = words(v, "uiProblem");
        let shown = |s: &Vec<String>| s.iter().map(|s| line(s)).collect();
        Some(Self {
            name: words(v, "title").unwrap_or_else(|| line(&base.name)),
            version: base.version.as_deref().map(line),
            description: base.description.as_deref().map(line),
            enabled: base.enabled,
            valid: base.valid,
            trust: base.trust_state,
            digest: base.digest,
            access,
            full_why: strings(v, "fullWhy").iter().map(|s| line(s)).collect(),
            commands: base.mcp_commands.iter().map(|c| exact(c)).collect(),
            skills: base
                .skills
                .iter()
                .map(|s| (line(&s.name), line(&s.description)))
                .collect(),
            errors: shown(&base.errors),
            has_ui: v["access"].is_string()
                || !adds.is_empty()
                || !reach.is_empty()
                || ui_problem.is_some(),
            adds,
            ui_problem,
            reach,
            page: Page::decode(v),
            more: Reach::decode_list(v, "more"),
            needs_project: v["needsProject"] == true,
            projects: strings(v, "projects"),
            everywhere: v["everywhere"] == true,
            running: VersionRef::decode(&v["running"]),
            waiting: waiting.or_else(|| held.clone().filter(|_| back)),
            later: back || v["waiting"]["later"] == true,
            held,
            versions: list(v, "versions").filter_map(Version::decode).collect(),
            read_problem: words(v, "readProblem"),
            id: base.id,
            dir: base.dir,
        })
    }

    pub fn full(&self) -> bool {
        self.access == Access::Full
    }

    /// Added, but never allowed: turning it on is the first time you've seen
    /// what it can reach.
    pub fn first_time(&self) -> bool {
        self.running.is_none()
            && self.versions.is_empty()
            && (self.trust == TrustState::Untrusted
                || (self.trust == TrustState::NotNeeded && self.waiting.is_some()))
    }

    /// It wants to reach more than you allowed, and waits for your OK.
    pub fn wants_more(&self) -> bool {
        self.waiting.is_some() && !self.first_time()
    }

    /// The same, till you've said not now to that version or turned the plugin
    /// off: the only thing that lights the left bar's dot.
    pub fn needs_you(&self) -> bool {
        self.wants_more() && !self.later && self.enabled
    }

    /// The version you allowed is still what's in your threads, whatever has
    /// become of its folder since.
    fn kept(&self) -> bool {
        self.enabled && self.running.is_some()
    }

    /// `ui_problem` is only a newer version's: the one you allowed still works.
    fn newer_broken(&self) -> bool {
        let ran = self.running.as_ref().map(|r| r.digest.as_str());
        self.ui_problem.is_some() && ran.is_some() && ran != self.digest.as_deref()
    }

    /// Something in it waits for your click before it runs.
    fn asks(&self) -> bool {
        self.first_time() || self.wants_more() || self.trust.needs_trust()
    }

    /// Nothing of it runs till you say so, or none of its skills and servers.
    /// A Limited one, and one whose skills alone you've trusted, has what you
    /// allowed before.
    fn stopped(&self) -> bool {
        let has = self.wants_more() || self.running.is_some();
        self.first_time() || (self.trust.needs_trust() && (self.full() || !has))
    }

    pub fn group(&self) -> Group {
        if self.needs_you() {
            Group::NeedsYou
        } else if self.kept() || (self.enabled && self.valid && !self.stopped()) {
            Group::On
        } else {
            Group::Off
        }
    }

    /// The digest its Turn on, Trust or Allow and update would allow: the one
    /// whose words are on screen.
    fn offered(&self) -> Option<&str> {
        self.waiting
            .as_ref()
            .map(|w| w.digest.as_str())
            .or(self.digest.as_deref())
    }

    /// It wants your OK, with nothing it adds on yet: trusted for its skills
    /// before Threadbear knew what else was in it.
    fn unseen(&self) -> bool {
        self.wants_more() && self.running.is_none()
    }

    /// Whether allowing it needs a word on where it's on. One that was on
    /// everywhere and can't be any more says which projects it's down to.
    fn asks_where(&self) -> bool {
        let nowhere = self.projects.is_empty() && !self.everywhere;
        let narrowed = self.everywhere && self.needs_project;
        self.has_ui && (self.first_time() || nowhere || narrowed)
    }

    /// The version it's on, as the row and the page say it.
    fn version_now(&self) -> Option<&str> {
        self.running
            .as_ref()
            .map_or(self.version.as_deref(), |r| r.version.as_deref())
    }

    fn running_digest(&self) -> Option<&str> {
        self.versions
            .iter()
            .find(|v| v.running)
            .map(|v| v.digest.as_str())
            .or(self.running.as_ref().map(|r| r.digest.as_str()))
    }

    /// What it can reach now: what you've allowed, without what's waiting.
    fn has(&self) -> impl Iterator<Item = &Reach> {
        self.reach
            .iter()
            .filter(|r| !self.more.iter().any(|m| m.key == r.key))
    }

    /// The panel of its own to show in a thread, by the id the thread has it as.
    pub fn panel_id(&self) -> Option<String> {
        self.adds
            .iter()
            .find(|a| a.kind == AddsKind::Panel && a.off.is_none())
            .map(|a| format!("plugin.{}.{}", self.id, a.id))
    }

    /// Whether a thread has a panel or button of its own.
    pub fn in_thread(&self, t: &ThreadSummary) -> bool {
        let of = format!("plugin:{}", self.id);
        [&t.panels, &t.actions]
            .into_iter()
            .flatten()
            .flatten()
            .any(|x| x["patch"].as_str() == Some(of.as_str()))
    }

    /// The row's second line: what's worth knowing, else what it's for.
    pub fn row_line(&self) -> String {
        let said = if self.needs_you() {
            Some(if self.unseen() {
                "Wants to add to your threads"
            } else if self.full() {
                "Changed, and waits for your OK"
            } else {
                "Wants to do more"
            })
        } else if !self.valid {
            Some(if self.kept() {
                "Its folder can't be read"
            } else {
                "Threadbear can't read it"
            })
        } else if self.stopped() && self.trust == TrustState::Changed {
            Some(if self.kept() {
                "Its skills and servers are stopped"
            } else {
                "Changed since you trusted it, so it's stopped"
            })
        } else if self.stopped() || !self.enabled {
            None
        } else if self.wants_more() {
            Some(if self.unseen() {
                "What it adds isn't on"
            } else {
                "You put off an update"
            })
        } else if self.ui_problem.is_some() {
            Some(if self.newer_broken() {
                "Its newer version can't be used"
            } else {
                "What it adds isn't working"
            })
        } else if self.has_ui && !self.everywhere && self.projects.is_empty() {
            Some("Not on for any project")
        } else if self.read_problem.is_some() {
            Some("Its last read didn't work")
        } else {
            None
        };
        match (said, &self.description) {
            (Some(words), _) => words.to_owned(),
            (None, Some(words)) => words.clone(),
            (None, None) if self.first_time() => "Not turned on yet".to_owned(),
            (None, None) if !self.enabled => "Turned off".to_owned(),
            (None, None) => "On".to_owned(),
        }
    }
}

/// A plugin one of your repos suggests, or one of your own.
#[derive(Clone, Debug, PartialEq)]
pub struct Suggested {
    /// Raw, to send back.
    pub repo: String,
    /// From your home folder's list, for `repo`, which knows nothing of it.
    pub own: bool,
    /// Yours, for more than one: all of them. Raw, to send back.
    pub projects: Vec<String>,
    /// Yours, for every project.
    pub everywhere: bool,
    pub repo_name: String,
    pub path: String,
    /// Raw, to send back.
    pub dir: String,
    pub why: Option<String>,
    /// Its title, or its name (an id) without one.
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub access: Access,
    pub full_why: Vec<String>,
    pub commands: Vec<String>,
    pub skills: Vec<(String, String)>,
    pub adds: Vec<Adds>,
    pub reach: Vec<Reach>,
    pub page: Page,
    pub digest: Option<String>,
    pub problem: Option<String>,
}

impl Suggested {
    pub fn decode(v: &Value) -> Option<Self> {
        let (repo, dir) = (string(v, "repo")?, string(v, "dir")?);
        Some(Self {
            repo_name: words(v, "repoName").unwrap_or_else(|| line(&folder_name(&repo))),
            path: string(v, "path")
                .map(|p| exact(p.trim_start_matches("./")))
                .unwrap_or_default(),
            why: words(v, "why"),
            name: words(v, "title")
                .or_else(|| words(v, "name"))
                .unwrap_or_else(|| line(&folder_name(&dir))),
            version: words(v, "version"),
            description: words(v, "description"),
            // Unsaid is the most it could be, never the least.
            access: Access::decode(&v["access"]).unwrap_or(Access::Full),
            full_why: strings(v, "fullWhy").iter().map(|s| line(s)).collect(),
            commands: strings(v, "mcpCommands").iter().map(|c| exact(c)).collect(),
            skills: list(v, "skills")
                .filter_map(|s| {
                    let about = words(s, "description").unwrap_or_default();
                    Some((words(s, "name")?, about))
                })
                .collect(),
            adds: Adds::decode_list(v),
            reach: Reach::decode_list(v, "reach"),
            page: Page::decode(v),
            digest: string(v, "digest"),
            problem: words(v, "problem"),
            own: v["own"] == true,
            projects: strings(v, "projects"),
            everywhere: v["everywhere"] == true,
            repo,
            dir,
        })
    }

    fn from(&self) -> String {
        if self.own {
            format!("Your own, for {}", self.place())
        } else {
            format!("From the {} repo", self.repo_name)
        }
    }

    /// Where a yes puts it, in few enough words for a title.
    fn place(&self) -> String {
        match self.projects.len() {
            _ if self.everywhere => "every project".to_owned(),
            0 | 1 => self.repo_name.clone(),
            n => format!("{n} projects"),
        }
    }

    /// The folders it goes on for: none is every project.
    pub fn folders(&self) -> Vec<String> {
        match (self.everywhere, self.projects.is_empty()) {
            (true, _) => Vec::new(),
            (_, true) => vec![self.repo.clone()],
            _ => self.projects.clone(),
        }
    }

    /// `plugins.addSuggested`, for what was on the screen.
    pub fn yes(&self) -> Value {
        let mut ask = json!({ "dir": self.dir, "digest": self.digest, "repo": self.repo, "reach": reach_keys(&self.reach) });
        if self.everywhere {
            ask["everywhere"] = true.into();
        } else if !self.projects.is_empty() {
            ask["projects"] = json!(self.projects);
        }
        ask
    }

    pub fn row_line(&self) -> String {
        match (&self.problem, &self.description, &self.why) {
            (Some(_), ..) => "It can't be added".to_owned(),
            (None, Some(words), _) | (None, None, Some(words)) => words.clone(),
            (None, None, None) => self.from(),
        }
    }
}

/// `plugins.list`, whole.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    /// The experiment is on, and the page exists. False from an older runner.
    pub ui: bool,
    pub installed: Vec<Installed>,
    pub suggested: Vec<Suggested>,
}

impl Snapshot {
    pub fn decode(v: &Value) -> Self {
        Self {
            ui: v["ui"] == true,
            installed: list(v, "plugins").filter_map(Installed::decode).collect(),
            suggested: list(v, "suggested").filter_map(Suggested::decode).collect(),
        }
    }

    /// How many want your OK to reach more: the left bar's dot.
    pub fn needs_you(&self) -> usize {
        self.installed.iter().filter(|p| p.needs_you()).count()
    }

    pub fn plugin(&self, id: &str) -> Option<&Installed> {
        self.installed.iter().find(|p| p.id == id)
    }

    pub fn suggestion(&self, dir: &str) -> Option<&Suggested> {
        self.suggested.iter().find(|s| s.dir == dir)
    }

    /// The ones you've added, in the groups that have any.
    pub fn groups(&self) -> Vec<(Group, Vec<&Installed>)> {
        [Group::NeedsYou, Group::On, Group::Off]
            .into_iter()
            .map(|g| {
                let of = self.installed.iter().filter(|p| p.group() == g).collect();
                (g, of)
            })
            .filter(|(_, of): &(_, Vec<_>)| !of.is_empty())
            .collect()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    NeedsYou,
    On,
    Off,
}

impl Group {
    pub const fn label(self) -> &'static str {
        match self {
            Self::NeedsYou => "Needs you",
            Self::On => "On",
            Self::Off => "Off",
        }
    }
}

/// A row picked: a suggestion by its folder, an added one by its id.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Pick {
    Suggested(String),
    Installed(String),
}

// ------------------------------------------------------- where it's on

/// Where you've said it should be on, before turning it on.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Place {
    pub everywhere: bool,
    /// Raw folders.
    pub projects: Vec<String>,
}

impl Place {
    /// How the choice starts: where it's on now, else everywhere if it can be
    /// and it's never been on. One you took off every project isn't put back.
    pub fn of(p: &Installed) -> Self {
        let fresh = p.projects.is_empty() && p.running.is_none();
        Self {
            everywhere: !p.needs_project && (p.everywhere || fresh),
            projects: p.projects.clone(),
        }
    }

    pub fn add(&mut self, folder: &str) {
        let folder = trimmed(folder);
        if !folder.is_empty() && !self.projects.iter().any(|p| p == folder) {
            self.projects.push(folder.to_owned());
        }
    }

    pub fn remove(&mut self, folder: &str) {
        self.projects.retain(|p| p != folder);
    }

    /// `plugins.setProjects` for it. Everywhere is never asked for a plugin
    /// that can't be.
    pub fn request(&self, p: &Installed) -> Value {
        json!({
            "id": p.id,
            "projects": self.projects,
            "everywhere": self.everywhere && !p.needs_project,
        })
    }
}

fn trimmed(folder: &str) -> &str {
    let cut = folder.trim_end_matches('/');
    if cut.is_empty() {
        folder
    } else {
        cut
    }
}

/// `plugins.trust` for what's on screen, or why it can't be sent yet. It
/// names the digest shown, so a folder changed since is refused, and leaves a
/// plugin you'd turned off as it was.
pub fn trust_request(p: &Installed, place: &Place) -> Result<Value, &'static str> {
    let digest = p.offered().ok_or(UNREAD)?;
    let mut params = json!({
        "id": p.id,
        "digest": digest,
        "enable": p.enabled || !p.wants_more(),
        "reach": reach_keys(&p.reach),
    });
    if p.asks_where() {
        if place.everywhere && !p.needs_project {
            params["everywhere"] = json!(true);
        } else {
            let first = place.projects.first().ok_or(PICK_A_PROJECT)?;
            // A runner from before `projects` takes the one.
            params["folder"] = json!(first);
            params["projects"] = json!(place.projects);
        }
    }
    Ok(params)
}

/// What was on the screen for it to do, for the runner to hold a yes to.
pub fn reach_keys(reach: &[Reach]) -> Vec<&str> {
    reach.iter().map(|r| r.key.as_str()).collect()
}

/// The projects to offer: `folders` in order, once each, without the home
/// folder itself or the ones it's on for.
pub fn offered_projects(
    folders: impl IntoIterator<Item = String>,
    home: &str,
    taken: &[String],
    most: usize,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for folder in folders {
        let folder = trimmed(&folder);
        if folder.is_empty()
            || folder == "/"
            || folder == trimmed(home)
            || taken.iter().any(|t| trimmed(t) == folder)
            || out.iter().any(|o| o == folder)
        {
            continue;
        }
        out.push(folder.to_owned());
        if out.len() == most {
            break;
        }
    }
    out
}

// ---------------------------------------------------- what its author says

/// The colours a plugin's tile can be.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tint {
    Blue,
    Green,
    Orange,
    Pink,
    Purple,
    Red,
    Teal,
    #[default]
    Grey,
}

impl Tint {
    fn decode(v: &Value) -> Self {
        match v.as_str().unwrap_or_default() {
            "blue" => Self::Blue,
            "green" => Self::Green,
            "orange" => Self::Orange,
            "pink" => Self::Pink,
            "purple" => Self::Purple,
            "red" => Self::Red,
            "teal" => Self::Teal,
            _ => Self::Grey,
        }
    }
}

/// A plugin's icon on its colour.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Tile {
    pub icon: String,
    pub tint: Tint,
}

/// A symbol's name, which the views draw or fall back from.
fn symbol_name(v: &Value, key: &str) -> Option<String> {
    string(v, key).filter(|s| {
        s.len() <= 80
            && s.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.')
    })
}

/// One line of How you use it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Use {
    pub icon: Option<String>,
    pub text: String,
}

/// Made-up rows for one of its panels.
#[derive(Clone, Debug, PartialEq)]
struct Sample {
    panel: String,
    summary: Option<String>,
    items: Vec<PanelItem>,
}

/// The page file, as the runner cleaned it (docs/protocol/plugins.md, "The
/// page"). None of it is Threadbear's word, and none of it is on the sheet
/// you approve but the tile.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Page {
    icon: Option<String>,
    tint: Tint,
    about: Option<String>,
    uses: Vec<Use>,
    samples: Vec<Sample>,
}

impl Page {
    fn decode(v: &Value) -> Self {
        let v = &v["page"];
        Self {
            icon: symbol_name(v, "icon"),
            tint: Tint::decode(&v["color"]),
            about: words(v, "about"),
            uses: list(v, "use")
                .filter_map(|u| {
                    Some(Use {
                        icon: symbol_name(u, "icon"),
                        text: words(u, "text")?,
                    })
                })
                .take(3)
                .collect(),
            samples: list(v, "sample")
                .filter_map(|s| {
                    Some(Sample {
                        panel: string(s, "panel")?,
                        summary: string(s, "summary").map(|t| message(&t)),
                        items: list(s, "items").filter_map(sample_row).take(8).collect(),
                    })
                })
                .collect(),
        }
    }

    pub fn tile(&self) -> Tile {
        Tile {
            icon: self.icon.clone().unwrap_or_else(|| PLAIN_ICON.to_owned()),
            tint: self.tint,
        }
    }
}

/// A made-up row has no link, file or switch, whatever the runner says.
fn sample_row(v: &Value) -> Option<PanelItem> {
    Some(PanelItem {
        title: words(v, "title")?,
        detail: words(v, "detail"),
        icon: symbol_name(v, "icon"),
        tone: string(v, "tone"),
        trailing: words(v, "trailing"),
        section: words(v, "section"),
        ..PanelItem::default()
    })
}

/// The picture of it in a thread: its buttons over the message box, and its
/// first panel with something to show.
#[derive(Clone, Debug, PartialEq)]
pub struct Sketch {
    pub buttons: Vec<String>,
    /// What runs after the turn, under what the agent said.
    pub checks: Vec<String>,
    pub panel: Option<SketchPanel>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SketchPanel {
    pub title: String,
    pub summary: Option<String>,
    pub items: Vec<PanelItem>,
    /// What it shows, for one with no made-up rows: "shows localhost:6006".
    pub shows: Option<String>,
}

fn sketch(adds: &[Adds], page: &Page) -> Option<Sketch> {
    let there = || adds.iter().filter(|a| a.off.is_none());
    let named = |kind: AddsKind, most: usize| -> Vec<String> {
        there()
            .filter(|a| a.kind == kind)
            .map(|a| a.title.clone())
            .take(most)
            .collect()
    };
    let buttons = named(AddsKind::Button, 3);
    let checks = named(AddsKind::AfterTurn, 3);
    let panels = || there().filter(|a| a.kind == AddsKind::Panel);
    let sampled = panels().find_map(|a| {
        let s = page.samples.iter().find(|s| s.panel == a.id)?;
        Some(SketchPanel {
            title: a.title.clone(),
            summary: s.summary.clone(),
            items: s.items.clone(),
            shows: None,
        })
    });
    let panel = sampled.or_else(|| {
        panels().next().map(|a| SketchPanel {
            title: a.title.clone(),
            summary: None,
            items: Vec::new(),
            shows: (!a.detail.is_empty()).then(|| a.detail.clone()),
        })
    });
    (panel.is_some() || !buttons.is_empty() || !checks.is_empty()).then_some(Sketch {
        buttons,
        checks,
        panel,
    })
}

// ------------------------------------------------------------- the detail

/// One line of a section: an icon, its words and a title in bold, code under
/// them in the mono font, and a quiet note under that. Everything wraps.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Line {
    /// Green with a plus: it's what's new.
    pub new: bool,
    pub icon: Option<&'static str>,
    pub text: String,
    pub strong: Option<String>,
    pub code: Option<String>,
    /// The code gets a box of its own (a message, which can have lines).
    pub block: bool,
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Section {
    pub title: String,
    pub lines: Vec<Line>,
    /// Quiet sentences under it.
    pub notes: Vec<&'static str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    /// `plugins.addSuggested`.
    AddSuggested,
    /// `plugins.trust`.
    Trust,
}

/// The page's blue button. It opens `sheet`, or acts at once without one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MainButton {
    pub act: Act,
    pub label: &'static str,
    pub tip: String,
    /// Why it can't be pressed yet.
    pub blocked: Option<&'static str>,
}

/// What you're agreeing to, asked once: everything it can reach, in
/// Threadbear's words. `digest` is the version these words are of.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sheet {
    pub digest: String,
    /// Raw folders it's on in or will be, or "everywhere": never drawn, and
    /// part of what you're agreeing to all the same.
    pub places: Vec<String>,
    pub title: String,
    /// Where it came from: its name is its author's, and could say anything.
    pub from: String,
    /// The Full access warning, with what makes it so.
    pub full: Option<Vec<String>>,
    pub sections: Vec<Section>,
    pub cannot: Option<&'static str>,
    pub notes: Vec<&'static str>,
    pub confirm: &'static str,
    pub confirm_tip: String,
}

/// One line of Versions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VersionLine {
    pub digest: String,
    pub text: String,
    pub note: Option<&'static str>,
    pub when: String,
    /// Its button's words and tip, on one that can be gone back to.
    pub button: Option<(&'static str, String)>,
}

/// Where it's on, or where it will be.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Projects {
    pub title: &'static str,
    /// Nothing for a plugin that can't be on everywhere.
    pub everywhere: Option<bool>,
    /// Raw folders, as `Place` has them.
    pub folders: Vec<String>,
    pub note: Option<&'static str>,
}

/// The main panel for a row picked, as it's drawn.
#[derive(Clone, Debug, PartialEq)]
pub struct Detail {
    pub title: String,
    pub tile: Tile,
    /// One line on what it's for: its author's, or the repo's.
    pub line: Option<String>,
    /// Beside the name.
    pub full: bool,
    /// It wants something of you: what, and how things stand till then.
    pub waits: Option<String>,
    /// What's wrong, in orange.
    pub problems: Vec<String>,
    pub notes: Vec<String>,
    pub about: Option<String>,
    pub uses: Vec<Use>,
    pub sketch: Option<Sketch>,
    pub sections: Vec<Section>,
    /// The choice of projects, while you're turning it on.
    pub choose: Option<Projects>,
    pub main: Option<MainButton>,
    pub sheet: Option<Sheet>,
    /// "Stay on 1.3.0", beside Review, till you've said so.
    pub stay: Option<String>,
    /// The switch at the top, for one that's been allowed.
    pub on: Option<bool>,
    pub projects: Option<Projects>,
    pub versions: Vec<VersionLine>,
    /// "From the Walkies repo", then its version: the quiet line at the foot.
    pub from: String,
    pub version: Option<String>,
    pub removable: bool,
}

/// Riskiest first, so a long list can't push a command out of sight under
/// things that don't matter.
fn by_risk<'a>(reach: impl IntoIterator<Item = &'a Reach>, new: bool) -> Vec<Line> {
    let mut of: Vec<&Reach> = reach.into_iter().collect();
    of.sort_by_key(|r| match r.kind {
        ReachKind::Other => 0,
        ReachKind::Run => 1,
        ReachKind::Turn => 2,
        ReachKind::Press => 3,
        ReachKind::Prompt => 4,
        ReachKind::Page => 5,
        ReachKind::Open => 6,
        ReachKind::Links => 7,
        ReachKind::Git => 8,
        ReachKind::Thread => 9,
    });
    of.into_iter().map(|r| r.shown(new)).collect()
}

fn nothing() -> Line {
    Line {
        text: "Only show what it adds".to_owned(),
        icon: Some("eye"),
        ..Line::default()
    }
}

/// "It will be able to", with how many when there are more than fit at once.
fn able_to(lines: Vec<Line>) -> Section {
    let title = match lines.len() {
        n if n > 5 => format!("It will be able to do these {n} things"),
        _ => "It will be able to".to_owned(),
    };
    Section {
        title,
        lines: if lines.is_empty() {
            vec![nothing()]
        } else {
            lines
        },
        notes: Vec::new(),
    }
}

/// The ways it runs a command.
const COMMANDS: [ReachKind; 3] = [ReachKind::Run, ReachKind::Turn, ReachKind::Press];

/// What a Limited plugin can't do, given what it can, and what's worth
/// knowing about the rest. A command it runs can read files and go online
/// itself, so neither is ruled out for a plugin with one.
pub fn cannot(reach: &[Reach]) -> (&'static str, Vec<&'static str>) {
    let ((one, _), notes) = limits(reach);
    (one, notes)
}

/// The same for one plugin and for several.
fn limits(reach: &[Reach]) -> ((&'static str, &'static str), Vec<&'static str>) {
    let has = |kinds: &[ReachKind]| reach.iter().any(|r| kinds.contains(&r.kind));
    let runs = has(&COMMANDS);
    let mut notes = Vec::new();
    if runs {
        notes.push("A command does whatever it does when you run it yourself, which can include reading files and going online.");
    }
    if has(&[ReachKind::Prompt]) {
        notes.push("A message goes to the thread's agent, which can do whatever you let it.");
    }
    if has(&[ReachKind::Page]) {
        notes.push("A page is a website, and works like one.");
    }
    // Its git questions name files, though never what's in them.
    let words = if has(&[ReachKind::Other]) {
        (
            "It can't do anything that isn't listed here.",
            "None of them can do anything that isn't listed here.",
        )
    } else if runs {
        (
            "It can't run anything else, or read your files or go online by itself.",
            "None of them can run anything else, or read your files or go online by itself.",
        )
    } else if has(&[ReachKind::Page, ReachKind::Open, ReachKind::Links]) {
        (
            "It can't read what's in your files, run commands or go anywhere else online.",
            "None of them can read what's in your files, run commands or go anywhere else online.",
        )
    } else {
        (
            "It can't read what's in your files, run commands or go online.",
            "None of them can read what's in your files, run commands or go online.",
        )
    };
    (words, notes)
}

/// What it adds, on the page of one that doesn't say how it's used, and
/// always for a part of it that does nothing here.
fn adds_section(adds: &[Adds], page: &Page) -> Option<Section> {
    let said = !page.uses.is_empty();
    let lines: Vec<Line> = adds
        .iter()
        .filter(|a| !said || a.off.is_some())
        .map(Adds::shown)
        .collect();
    (!lines.is_empty()).then(|| Section {
        title: "It adds".to_owned(),
        lines,
        notes: Vec::new(),
    })
}

/// All a Full access plugin starts, does in your threads and tells agents,
/// whole: a yes allows every bit of it.
fn full_sections(
    commands: &[String],
    skills: &[(String, String)],
    reach: &[Reach],
) -> Vec<Section> {
    let servers = commands.iter().map(|c| Line {
        icon: Some("terminal"),
        text: "A program for your agents".to_owned(),
        code: Some(c.clone()),
        ..Line::default()
    });
    let (own, other): (Vec<&Reach>, Vec<&Reach>) =
        (reach.iter()).partition(|r| COMMANDS.contains(&r.kind));
    let own = by_risk(own, false);
    let skills = skills.iter().map(|(name, about)| Line {
        icon: Some("text.alignleft"),
        strong: Some(name.clone()),
        note: (!about.is_empty()).then(|| about.clone()),
        ..Line::default()
    });
    [
        ("It runs", servers.chain(own).collect::<Vec<_>>()),
        ("In your threads, it can", by_risk(other, false)),
        ("Skills it gives your agents", skills.collect()),
    ]
    .into_iter()
    .filter(|(_, lines)| !lines.is_empty())
    .map(|(title, lines)| Section {
        title: title.to_owned(),
        lines,
        notes: Vec::new(),
    })
    .collect()
}

/// The suggested ones that one yes can turn on together, each for its own
/// repo. One with Full access is trusted on its own page, and one
/// folder two repos suggest is a choice between them.
pub fn suggested_together(list: &Snapshot) -> Vec<&Suggested> {
    let all = &list.suggested;
    all.iter()
        .filter(|s| s.access != Access::Full && s.problem.is_none() && s.digest.is_some())
        .filter(|s| all.iter().filter(|o| o.dir == s.dir).count() == 1)
        .collect()
}

fn place_line(text: &str, place: String) -> Line {
    Line {
        icon: Some("folder"),
        text: text.to_owned(),
        strong: Some(place),
        ..Line::default()
    }
}

/// Where one of several goes on. Its name is its author's and two repos'
/// folders can share one, so it's the whole path; with two of one name in a
/// repo, which of them it is too.
fn whose(s: &Suggested, of: &[&Suggested], home: &str) -> Vec<Line> {
    let line = |text: &str, path: &str| place_line(text, shown_path(path, home));
    let twice = (of.iter()).any(|o| o.dir != s.dir && o.repo == s.repo && o.name == s.name);
    let mut lines: Vec<Line> = (s.folders().iter()).map(|at| line("On in", at)).collect();
    if s.everywhere {
        lines.push(place_line("On in", s.place()));
    }
    lines.extend(twice.then(|| line("From", &s.dir)));
    lines
}

/// What turning them all on asks: everything each can do, under its name.
/// Nothing for fewer than two, which has a page to do it on.
pub fn together_sheet(of: &[&Suggested], home: &str) -> Option<Sheet> {
    if of.len() < 2 {
        return None;
    }
    let n = of.len();
    let every: Vec<Reach> = of.iter().flat_map(|s| s.reach.iter().cloned()).collect();
    let ((_, none_can), notes) = limits(&every);
    Some(Sheet {
        digest: (of.iter().filter_map(|s| s.digest.as_deref()))
            .collect::<Vec<_>>()
            .join(" "),
        // Which is which too: two could swap repos and read the same.
        places: of
            .iter()
            .flat_map(|s| [vec![s.dir.clone(), s.repo.clone()], s.folders()].concat())
            .collect(),
        title: format!("Turn on {n} plugins?"),
        from: "Each one only where it says".to_owned(),
        full: None,
        sections: of
            .iter()
            .map(|s| Section {
                title: s.name.clone(),
                lines: (whose(s, of, home).into_iter())
                    .chain(able_to(by_risk(&s.reach, false)).lines)
                    .collect(),
                notes: Vec::new(),
            })
            .collect(),
        cannot: Some(none_can),
        notes,
        confirm: "Turn them on",
        confirm_tip: format!("Turn on all {n}, each where it says"),
    })
}

pub fn suggested_detail(s: &Suggested, home: &str) -> Detail {
    let full = s.access == Access::Full;
    let sheet = (!full && s.problem.is_none())
        .then(|| s.digest.clone())
        .flatten()
        .map(|digest| {
            let (cannot, notes) = cannot(&s.reach);
            Sheet {
                digest,
                places: [vec![s.repo.clone()], s.folders()].concat(),
                title: format!("Turn on {} in {}?", s.name, s.place()),
                from: s.from(),
                full: None,
                sections: (!s.projects.is_empty())
                    .then(|| Section {
                        title: "Where it goes on".to_owned(),
                        lines: (s.projects.iter())
                            .map(|at| place_line("On in", shown_path(at, home)))
                            .collect(),
                        notes: Vec::new(),
                    })
                    .into_iter()
                    .chain([able_to(by_risk(&s.reach, false))])
                    .collect(),
                cannot: Some(cannot),
                notes,
                confirm: "Turn on",
                confirm_tip: format!("Turn on {} for {}", s.name, s.place()),
            }
        });
    Detail {
        title: s.name.clone(),
        tile: s.page.tile(),
        line: s.description.clone().or_else(|| s.why.clone()),
        full,
        waits: None,
        problems: s
            .problem
            .iter()
            .map(|p| format!("It can't be added: {p}"))
            .collect(),
        notes: Vec::new(),
        about: s.page.about.clone(),
        uses: s.page.uses.clone(),
        sketch: sketch(&s.adds, &s.page),
        sections: adds_section(&s.adds, &s.page).into_iter().collect(),
        choose: None,
        main: s.problem.is_none().then(|| MainButton {
            act: Act::AddSuggested,
            // Full access is only ever trusted on its own page.
            label: if full { "Add" } else { "Turn on" },
            tip: match (s.digest.is_none(), full) {
                (true, _) => UNREAD.to_owned(),
                (_, true) => format!("Add {}, turned off. You turn it on next", s.name),
                _ => TURN_ON_TIP.to_owned(),
            },
            blocked: s.digest.is_none().then_some(UNREAD),
        }),
        sheet,
        stay: None,
        on: None,
        projects: None,
        versions: Vec::new(),
        from: s.from(),
        version: s.version.clone(),
        removable: false,
    }
}

/// Where it'll be on, for the sheet's title: " in walkies", " everywhere".
fn placed(p: &Installed, place: &Place) -> String {
    if !p.has_ui {
        return String::new();
    }
    if place.everywhere && !p.needs_project {
        return " everywhere".to_owned();
    }
    // Two folders of one name are told apart by the folder they're in.
    let name = |f: &String| {
        let own = folder_name(f);
        let twice = (place.projects.iter()).any(|o| o != f && folder_name(o) == own);
        let above = trimmed(f).strip_suffix(own.as_str()).map(folder_name);
        match above.filter(|a| twice && !a.is_empty()) {
            Some(above) => exact(&format!("{above}/{own}")),
            None => exact(&own),
        }
    };
    match place.projects.as_slice() {
        [] => String::new(),
        [one] => format!(" in {}", name(one)),
        [one, two] => format!(" in {} and {}", name(one), name(two)),
        more => format!(" in {} projects", more.len()),
    }
}

/// What its blue button asks: the first time, what it can do; after that,
/// what's new since you last said yes.
fn installed_sheet(p: &Installed, place: &Place, home: &str) -> Option<Sheet> {
    let digest = p.offered()?.to_owned();
    let (first, update, full) = (p.first_time(), p.wants_more(), p.full());
    let to = p.waiting.as_ref().and_then(|w| w.version.as_deref());
    let mut sections = Vec::new();
    if full {
        sections.extend(full_sections(&p.commands, &p.skills, &p.reach));
    } else if first || p.more.is_empty() || p.unseen() {
        sections.push(able_to(by_risk(&p.reach, false)));
    } else {
        sections.push(Section {
            title: to.map_or_else(
                || "It would also be able to".to_owned(),
                |v| format!("With {v} it would also be able to"),
            ),
            lines: by_risk(&p.more, true),
            notes: Vec::new(),
        });
        let before = by_risk(p.has(), false);
        if !before.is_empty() {
            sections.push(Section {
                title: "As it can now".to_owned(),
                lines: before,
                notes: Vec::new(),
            });
        }
    }
    let (limits, notes) = cannot(&p.reach);
    // Somewhere new is part of the question. Where it was before isn't.
    let place_asked = if p.asks_where() {
        placed(p, place)
    } else {
        String::new()
    };
    let (title, confirm, confirm_tip) = match (full, first, update) {
        (_, true, _) => (
            format!("Turn on {}{place_asked}?", p.name),
            "Turn on",
            format!("Turn on {}", p.name),
        ),
        (_, _, true) if p.unseen() => (
            format!("Let {} add to your threads{}?", p.name, placed(p, place)),
            "Allow",
            format!("Let {} add this to your threads", p.name),
        ),
        (false, _, true) if p.more.is_empty() => (
            format!("Update {}{place_asked}?", p.name),
            "Allow and update",
            format!("Update {}", p.name),
        ),
        (false, _, true) => (
            format!("Let {} do more{place_asked}?", p.name),
            "Allow and update",
            format!("Let {} do what's new, and update it", p.name),
        ),
        _ => (
            format!("Trust {} as it is now{place_asked}?", p.name),
            "Trust",
            format!("Trust {} as it is now", p.name),
        ),
    };
    let (everywhere, folders) = if p.asks_where() {
        (place.everywhere, &place.projects)
    } else {
        (p.everywhere, &p.projects)
    };
    Some(Sheet {
        digest,
        places: if everywhere && !p.needs_project {
            vec!["everywhere".to_owned()]
        } else {
            folders.clone()
        },
        title,
        from: format!("From {}", shown_path(&p.dir, home)),
        full: full.then(|| p.full_why.clone()),
        sections,
        cannot: (!full).then_some(limits),
        notes: if full { Vec::new() } else { notes },
        confirm,
        confirm_tip,
    })
}

/// What leaving an update alone is called.
fn stays(p: &Installed) -> Option<String> {
    p.wants_more().then(|| {
        let to = p.waiting.as_ref().and_then(|w| w.version.as_deref());
        match p.version_now() {
            _ if p.full() || p.unseen() => "Not now".to_owned(),
            Some(v) if Some(v) != to => format!("Stay on {v}"),
            _ => "Keep the one I have".to_owned(),
        }
    })
}

/// What it wants of you, and how things are until you say.
fn waits_for(p: &Installed) -> Option<String> {
    let full = p.full();
    if !p.wants_more() {
        return (!p.first_time() && p.trust.needs_trust()).then(|| {
            "Its files changed since you trusted it, so it's stopped until you trust it again."
                .to_owned()
        });
    }
    let to = p.waiting.as_ref().and_then(|w| w.version.as_deref());
    let what = to.map_or_else(|| "A new version".to_owned(), |v| format!("Version {v}"));
    let wants = if p.unseen() {
        "It wants to add buttons and panels to your threads.".to_owned()
    } else if full {
        "It has changed.".to_owned()
    } else if p.more.is_empty() {
        format!("{what} is ready.")
    } else {
        format!("{what} wants to do more than you allowed.")
    };
    let still = match p.version_now() {
        // Its skills and servers are trusted already, and in use.
        _ if p.unseen() && full && p.enabled && !p.trust.needs_trust() => {
            "Everything else in it works as before.".to_owned()
        }
        _ if p.unseen() => "None of them are on yet.".to_owned(),
        // Those stop as soon as its files change. What it adds to threads
        // stays at the version allowed.
        _ if full => "Its skills and servers are stopped until you trust it again. Its buttons and panels are still the ones you had.".to_owned(),
        Some(v) if Some(v) != to && p.enabled => format!("You still have {v}, and it works."),
        Some(v) if Some(v) != to => format!("You still have {v}, and it's off."),
        _ if p.enabled => "You still have the one you allowed, and it works.".to_owned(),
        _ => "You still have the one you allowed, and it's off.".to_owned(),
    };
    Some(format!("{wants} {still}"))
}

/// `place` is what you've picked so far, for one you're turning on.
/// `ask_where` shows the choice of projects whatever the runner said, once it
/// has refused for want of one.
pub fn installed_detail<Tz: TimeZone>(
    p: &Installed,
    place: &Place,
    ask_where: bool,
    home: &str,
    now: &DateTime<Tz>,
) -> Detail {
    let (first, update, full) = (p.first_time(), p.wants_more(), p.full());
    let changed = !first && !update && p.stopped();
    let mut problems: Vec<String> = Vec::new();
    let had = p.version_now().unwrap_or("the version you allowed");
    if !p.valid {
        problems.push(if p.kept() {
            format!("Threadbear can't read its folder now, so you still have {had}.")
        } else {
            "Threadbear can't read this plugin.".to_owned()
        });
    }
    problems.extend(p.errors.iter().cloned());
    if let Some(why) = &p.ui_problem {
        problems.push(if p.newer_broken() {
            format!("Its newer version can't be used, so you still have {had}: {why}")
        } else {
            format!("None of what it adds works: {why}")
        });
    }
    if let Some(why) = p.read_problem.as_ref().filter(|_| p.enabled && !first) {
        problems.push(format!("Its last read didn't work: {why}"));
    }
    let notes = p
        .held
        .iter()
        .map(|held| {
            let from = held.version.as_deref().unwrap_or("a newer version");
            format!(
                "You went back from {from}. It stays on this one until its folder changes again."
            )
        })
        .collect();

    let mut sections: Vec<Section> = Vec::new();
    if p.valid {
        sections.extend(adds_section(&p.adds, &p.page));
        // Before it's on, this is the sheet's to ask.
        if !first {
            if full {
                sections.extend(full_sections(&p.commands, &p.skills, &p.reach));
            } else if p.ui_problem.is_none() && !p.unseen() {
                let mut lines = by_risk(p.has(), false);
                if lines.is_empty() {
                    lines.push(nothing());
                }
                sections.push(Section {
                    title: "What it can do".to_owned(),
                    lines,
                    notes: Vec::new(),
                });
            }
        }
    }

    let asks = p.valid && p.asks() && (full || p.ui_problem.is_none());
    let choosing = asks && (p.asks_where() || (ask_where && p.has_ui));
    let blocked = trust_request(p, place).err();
    let main = asks.then(|| MainButton {
        act: Act::Trust,
        label: if first { "Turn on" } else { "Review" },
        tip: match blocked {
            Some(why) => why.to_owned(),
            None if first => TURN_ON_TIP.to_owned(),
            None => "See what's new before you say yes".to_owned(),
        },
        blocked,
    });
    let allowed = p.valid && !first && !changed;
    // One stopped because its files changed can't be switched on (it's trusted
    // again, or removed), but what's still in your threads can be turned off.
    let switches = p.kept()
        || (allowed
            && if full {
                !p.trust.needs_trust()
            } else {
                !p.unseen()
            });
    Detail {
        title: p.name.clone(),
        tile: p.page.tile(),
        line: p.description.clone(),
        full,
        waits: asks.then(|| waits_for(p)).flatten(),
        problems,
        notes,
        about: p.page.about.clone(),
        uses: p.page.uses.clone(),
        sketch: sketch(&p.adds, &p.page),
        sections,
        choose: choosing.then(|| Projects {
            title: "Where should it be on?",
            everywhere: (!p.needs_project).then_some(place.everywhere),
            folders: place.projects.clone(),
            note: (p.needs_project && place.projects.is_empty()).then_some(
                "It works in a project's folder, so pick at least one. It does nothing in the others.",
            ),
        }),
        sheet: asks.then(|| installed_sheet(p, place, home)).flatten(),
        main,
        stay: stays(p).filter(|_| asks && !p.later),
        on: switches.then_some(p.enabled),
        projects: (allowed && p.has_ui && !choosing && !p.unseen()).then(|| Projects {
            title: "On for",
            everywhere: (!p.needs_project).then_some(p.everywhere),
            folders: p.projects.clone(),
            note: (!p.everywhere && p.projects.is_empty())
                .then_some("No project yet, so you won't see it anywhere."),
        }),
        // One alone is only the version it's on, which the foot has.
        versions: if p.versions.len() > 1 {
            version_lines(p, now)
        } else {
            Vec::new()
        },
        from: format!("From {}", shown_path(&p.dir, home)),
        version: p.version_now().map(str::to_owned),
        removable: true,
    }
}

fn version_lines<Tz: TimeZone>(p: &Installed, now: &DateTime<Tz>) -> Vec<VersionLine> {
    let running = p.running_digest();
    let held = p.held.as_ref().map(|h| h.digest.as_str());
    let oldest = p.versions.len().saturating_sub(1);
    let mut offered: Vec<&str> = Vec::new();
    p.versions
        .iter()
        .enumerate()
        .map(|(i, v)| {
            let label = v.version.as_deref().unwrap_or("No version number");
            let how = match v.how {
                // The runner keeps ten: past that, the oldest isn't the first.
                How::You if i == oldest && p.versions.len() < 10 => ", you turned it on",
                How::You => ", you allowed it",
                How::Itself => ", went in by itself",
                How::Back => ", you went back to it",
                How::Unknown => "",
            };
            let on = running == Some(v.digest.as_str());
            // The same files can be on the list twice (gone back to).
            let again = offered.contains(&v.digest.as_str());
            let button = (!on && !v.gone && !again).then(|| {
                offered.push(&v.digest);
                if held == Some(v.digest.as_str()) {
                    ("Use again", format!("Use {label} again"))
                } else {
                    ("Go back", format!("Go back to {label}"))
                }
            });
            VersionLine {
                digest: v.digest.clone(),
                text: format!("{label}{how}"),
                note: if on {
                    Some("the one you have")
                } else if v.gone && !again {
                    Some("not kept, so you can't go back to it")
                } else if v.how == How::Itself && !p.full() {
                    Some("reached nothing new")
                } else {
                    None
                },
                when: day(v.at, now),
                button,
            }
        })
        .collect()
}

// --------------------------------------------------------------- the days

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const WEEKDAYS: [&str; 7] = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
];

/// "Today", "Sunday", "9 December": nothing for a time the runner didn't say.
pub fn day<Tz: TimeZone>(at_ms: i64, now: &DateTime<Tz>) -> String {
    if at_ms <= 0 {
        return String::new();
    }
    let Some(at) = now.timezone().timestamp_millis_opt(at_ms).earliest() else {
        return String::new();
    };
    let ago = now
        .date_naive()
        .signed_duration_since(at.date_naive())
        .num_days();
    match ago {
        0 => "Today".to_owned(),
        1 => "Yesterday".to_owned(),
        2..=6 => WEEKDAYS[at.weekday().num_days_from_monday() as usize].to_owned(),
        _ => {
            let month = MONTHS[at.month0() as usize];
            if at.year() == now.year() {
                format!("{} {month}", at.day())
            } else {
                format!("{} {month} {}", at.day(), at.year())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    /// Tuesday 22 December 2026, noon.
    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap()
    }
    fn days_ago(n: i64) -> i64 {
        now().timestamp_millis() - n * 86_400_000
    }
    fn reach(kind: &str, text: &str, code: Option<&str>) -> Value {
        json!({ "key": format!("{kind}:{text}:{code:?}"), "kind": kind, "text": text, "code": code })
    }
    fn weather() -> Value {
        json!({
            "id": "weather", "dir": "/Users/alex/dev/weather", "name": "weather", "version": "2.0.2",
            "enabled": true, "valid": true, "trustState": "trusted", "digest": "d2", "access": "limited",
            "adds": [{ "id": "rain", "kind": "panel", "title": "Rain", "detail": "live rows" }],
            "reach": [reach("run", "Run, by itself,", Some("git log -1")), reach("thread", "See the thread's title", None)],
            "needsProject": true, "projects": ["/Users/alex/dev/walkies"],
            "running": { "digest": "d2", "version": "2.0.2", "at": days_ago(2) },
            "versions": [
                { "digest": "d2", "version": "2.0.2", "at": days_ago(2), "how": "itself", "running": true },
                { "digest": "d1", "version": "2.0.1", "at": days_ago(13), "how": "you" },
                { "digest": "d0", "version": "1.0.0", "at": days_ago(400), "how": "you", "gone": true }
            ]
        })
    }
    /// A copy with the fields in `over` put over it.
    fn with(mut base: Value, over: Value) -> Value {
        for (k, v) in over.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    }
    fn plugin(v: Value) -> Installed {
        Installed::decode(&v).unwrap()
    }
    fn wants_more() -> Value {
        with(
            weather(),
            json!({
                "id": "checks", "name": "rust-checks", "version": "1.4.0", "digest": "n4",
                "reach": [reach("run", "Run, by itself,", Some("cargo clippy")), reach("links", "Show links to", Some("api.example.com"))],
                "more": [reach("links", "Show links to", Some("api.example.com"))],
                "running": { "digest": "n3", "version": "1.3.0", "at": days_ago(9) },
                "waiting": { "digest": "n4", "version": "1.4.0" },
                "versions": [{ "digest": "n3", "version": "1.3.0", "at": days_ago(9), "how": "you", "running": true }]
            }),
        )
    }
    fn fresh(needs_project: bool) -> Value {
        json!({
            "id": "new", "dir": "/w/new", "name": "new", "version": "0.1.0", "enabled": false, "valid": true,
            "trustState": "untrusted", "digest": "f1", "access": "limited", "needsProject": needs_project,
            "adds": [], "reach": [reach("git", "Read git branches", None)], "projects": []
        })
    }
    fn detail(p: &Installed) -> Detail {
        installed_detail(p, &Place::of(p), false, "/Users/alex", &now())
    }

    #[test]
    fn an_older_runners_answer_has_no_page() {
        let snap = Snapshot::decode(&json!({ "enabled": true, "plugins": [weather()] }));
        assert!(!snap.ui);
        assert_eq!(snap.installed.len(), 1);
        assert_eq!(Snapshot::decode(&Value::Null), Snapshot::default());
    }

    #[test]
    fn odd_and_missing_fields_never_break_the_page() {
        let snap = Snapshot::decode(&json!({
            "ui": true,
            "plugins": [
                {}, 7, { "id": "bare" },
                { "id": "odd", "access": "sometimes", "reach": "none", "adds": [{}, { "kind": "gadget", "title": "G" }],
                  "projects": [1, "/w/a"], "versions": [{ "at": "soon" }, { "digest": "x", "how": "magic", "at": 1.5 }],
                  "waiting": {}, "running": 3, "needsProject": "yes", "new": { "field": true } }
            ],
            "suggested": [{ "name": "no folder" }, { "repo": "/w/walkies", "dir": "/w/walkies/tools/p" }]
        }));
        assert!(snap.ui);
        let ids: Vec<&str> = snap.installed.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["bare", "odd"]);
        let odd = snap.plugin("odd").unwrap();
        assert!(
            odd.full(),
            "an access it doesn't know is the most it could be"
        );
        assert_eq!(odd.adds[0].kind, AddsKind::Other);
        assert_eq!(odd.projects, ["/w/a"]);
        assert_eq!(odd.versions[0].how, How::Unknown);
        assert!(odd.waiting.is_none() && !odd.needs_project);
        let s = &snap.suggested[0];
        assert_eq!((s.name.as_str(), s.repo_name.as_str()), ("p", "walkies"));
        assert_eq!(s.access, Access::Full);
        for p in &snap.installed {
            detail(p);
        }
        suggested_detail(s, "/w");
    }

    #[test]
    fn only_one_that_wants_more_needs_you() {
        let snap = Snapshot::decode(&json!({
            "ui": true,
            "plugins": [
                with(weather(), json!({ "id": "off", "enabled": false })),
                weather(),
                with(fresh(true), json!({ "waiting": { "digest": "f1" } })),
                wants_more()
            ],
            "suggested": [{ "repo": "/w/a", "dir": "/w/a/p", "digest": "s" }]
        }));
        assert_eq!(snap.needs_you(), 1);
        let groups: Vec<(&str, Vec<&str>)> = snap
            .groups()
            .iter()
            .map(|(g, of)| (g.label(), of.iter().map(|p| p.id.as_str()).collect()))
            .collect();
        assert_eq!(
            groups,
            [
                ("Needs you", vec!["checks"]),
                ("On", vec!["weather"]),
                ("Off", vec!["off", "new"])
            ]
        );
    }

    // Codex's review, 23 Dec 2026: one of these read as off while its panel
    // still ran, and the other lit the dot with no way to put it out.
    #[test]
    fn what_you_allowed_is_on_whatever_its_folder_has_become() {
        // A newer version this Threadbear can't use: nothing to say yes to.
        let broken = plugin(with(
            weather(),
            json!({ "version": "3.0.0", "digest": "d3", "trustState": "changed", "reach": [], "adds": [], "uiProblem": "It needs a newer Threadbear." }),
        ));
        assert_eq!((broken.group(), broken.needs_you()), (Group::On, false));
        assert_eq!(broken.row_line(), "Its newer version can't be used");
        let d = detail(&broken);
        assert_eq!(
            d.problems,
            ["Its newer version can't be used, so you still have 2.0.2: It needs a newer Threadbear."]
        );
        assert_eq!((d.on, d.main, d.sheet), (Some(true), None, None));
        assert!(d.projects.is_some());

        let gone = plugin(with(
            weather(),
            json!({ "valid": false, "trustState": "not-needed", "digest": null, "errors": ["No plugin.json."] }),
        ));
        assert_eq!(gone.group(), Group::On);
        assert_eq!(gone.row_line(), "Its folder can't be read");
        let d = detail(&gone);
        assert_eq!(d.on, Some(true));
        assert_eq!(
            d.problems[0],
            "Threadbear can't read its folder now, so you still have 2.0.2."
        );

        // A Full access one's skills stop as soon as its files change. Its
        // panel doesn't, so it's on and can be turned off.
        let full = |over: Value| {
            plugin(with(
                wants_more(),
                with(
                    json!({ "access": "full", "trustState": "changed", "waiting": { "digest": "n4", "later": true } }),
                    over,
                ),
            ))
        };
        let put_off = full(json!({}));
        assert_eq!(put_off.group(), Group::On);
        assert_eq!(put_off.row_line(), "Its skills and servers are stopped");
        assert_eq!(detail(&put_off).on, Some(true));
        let off = full(json!({ "enabled": false, "waiting": { "digest": "n4" } }));
        assert_eq!((off.group(), off.needs_you()), (Group::Off, false));
        let d = detail(&off);
        assert_eq!(d.on, None, "it's trusted again before it can be on");
        assert!(d.main.is_some());
    }

    #[test]
    fn a_yes_covers_all_it_does_and_where() {
        // Its panel and buttons are allowed with its skills, so they're said.
        let full = plugin(with(
            fresh(false),
            json!({
                "access": "full", "fullWhy": ["It has skills."], "skills": [{ "name": "walk", "description": "" }],
                "reach": [
                    reach("prompt", "Send this message when you press “Go”:", Some("Delete it all.")),
                    reach("page", "Show the page", Some("https://a.com/")),
                    reach("press", "Run, when you press “Start”,", Some("npm start")),
                    reach("git", "Read git branches", None),
                    reach("thread", "See the thread's title", None)
                ]
            }),
        ));
        let sheet = detail(&full).sheet.unwrap();
        let said: Vec<(&str, usize)> = (sheet.sections.iter())
            .map(|s| (s.title.as_str(), s.lines.len()))
            .collect();
        assert_eq!(
            said,
            [
                ("It runs", 1),
                ("In your threads, it can", 4),
                ("Skills it gives your agents", 1)
            ]
        );
        let place = |of: &[&str]| Place {
            everywhere: false,
            projects: of.iter().map(|&f| f.to_owned()).collect(),
        };
        let asks = trust_request(&full, &place(&["/w/a"])).unwrap();
        assert_eq!(asks["reach"].as_array().unwrap().len(), 5);

        // An update that has to be somewhere now says where.
        let nowhere = plugin(with(
            wants_more(),
            json!({ "projects": [], "everywhere": true, "needsProject": true }),
        ));
        let d = installed_detail(&nowhere, &place(&["/w/a"]), false, "/Users/alex", &now());
        let sheet = d.sheet.unwrap();
        assert_eq!(sheet.title, "Let rust-checks do more in a?");
        assert_eq!(sheet.from, "From ~/dev/weather");
        assert_eq!(sheet.places, ["/w/a"]);

        // The same words about somewhere else aren't the same yes.
        let one = plugin(wants_more());
        let other = plugin(with(wants_more(), json!({ "projects": ["/w/walkies"] })));
        let (a, b) = (detail(&one).sheet.unwrap(), detail(&other).sheet.unwrap());
        assert_eq!(a.title, b.title);
        assert_ne!(a, b);
        assert_eq!(
            placed(&plugin(fresh(true)), &place(&["/w/a/app", "/w/b/app/"])),
            " in a/app and b/app"
        );
        assert_eq!(
            placed(&plugin(fresh(true)), &place(&["/w/a/app", "/w/b/web"])),
            " in app and web"
        );
    }

    #[test]
    fn a_rows_line_says_how_it_is() {
        let says = |over: Value| plugin(with(weather(), over)).row_line();
        // All's well, so it's what it's for: never that it's up to date.
        assert_eq!(says(json!({ "description": "Rain" })), "Rain");
        assert_eq!(says(json!({})), "On");
        assert_eq!(says(json!({ "enabled": false })), "Turned off");
        assert_eq!(
            says(json!({ "enabled": false, "description": "Rain" })),
            "Rain"
        );
        assert_eq!(
            says(json!({ "projects": [], "description": "Rain" })),
            "Not on for any project"
        );
        assert_eq!(
            says(json!({ "readProblem": "x" })),
            "Its last read didn't work"
        );
        assert_eq!(
            says(json!({ "valid": false, "running": null })),
            "Threadbear can't read it"
        );
        assert_eq!(plugin(wants_more()).row_line(), "Wants to do more");
        assert_eq!(plugin(fresh(true)).row_line(), "Not turned on yet");
    }

    #[test]
    fn a_thread_has_it_by_what_the_runner_put_in_it() {
        let p = plugin(weather());
        assert_eq!(p.panel_id().as_deref(), Some("plugin.weather.rain"));
        let thread = |v: Value| -> ThreadSummary {
            serde_json::from_value(with(
                json!({ "id": "t", "title": "T", "status": "idle" }),
                v,
            ))
            .unwrap()
        };
        let of = |patch: &str| json!([{ "id": "x", "title": "X", "patch": patch }]);
        assert!(p.in_thread(&thread(json!({ "panels": of("plugin:weather") }))));
        assert!(p.in_thread(&thread(json!({ "actions": of("plugin:weather") }))));
        assert!(!p.in_thread(&thread(json!({ "panels": of("plugin:weather-2") }))));
        assert!(!p.in_thread(&thread(json!({}))));
    }

    #[test]
    fn a_suggestions_line_says_what_its_for() {
        let of = |over: Value| {
            let base =
                json!({ "repo": "/w/walkies", "repoName": "Walkies", "dir": "/w/walkies/p" });
            Suggested::decode(&with(base, over)).unwrap().row_line()
        };
        assert_eq!(
            of(json!({ "description": "Live numbers", "why": "Ours" })),
            "Live numbers"
        );
        assert_eq!(of(json!({ "why": "Ours" })), "Ours");
        assert_eq!(of(json!({})), "From the Walkies repo");
        // Never said to come from a repo that knows nothing of it.
        assert_eq!(of(json!({ "own": true })), "Your own, for Walkies");
        let own = Suggested::decode(&with(stats(), json!({ "own": true }))).unwrap();
        let d = suggested_detail(&own, "/w");
        assert_eq!(d.from, "Your own, for Walkies");
        assert_eq!(d.sheet.unwrap().from, d.from);
        assert_eq!(
            of(json!({ "description": "x", "problem": "y" })),
            "It can't be added"
        );
    }

    #[test]
    fn your_own_can_be_for_several_projects_or_every_one() {
        let of = |over: Value| {
            let base = json!({ "own": true, "repo": "/w/a", "repoName": "A", "digest": "d" });
            Suggested::decode(&with(with(stats(), base), over)).unwrap()
        };
        let one = of(json!({}));
        assert_eq!(one.folders(), ["/w/a"]);
        // As it always was, for a runner from before there could be more.
        assert!(one.yes().get("projects").is_none() && one.yes().get("everywhere").is_none());

        // Each folder is there to read, and those are what the yes is to.
        let several = of(json!({ "projects": ["/w/a", "/w/b"] }));
        let sheet = suggested_detail(&several, "/w").sheet.unwrap();
        assert_eq!(sheet.title, "Turn on walkies-stats in 2 projects?");
        assert_eq!(sheet.from, "Your own, for 2 projects");
        let places: Vec<_> = (sheet.sections[0].lines.iter())
            .map(|l| l.strong.as_deref().unwrap())
            .collect();
        assert_eq!(places, ["~/a", "~/b"]);
        assert_eq!(several.yes()["projects"], json!(["/w/a", "/w/b"]));
        let fewer = of(json!({ "projects": ["/w/a", "/w/c"] }));
        assert_ne!(suggested_detail(&fewer, "/w").sheet.unwrap(), sheet);

        let every = of(json!({ "everywhere": true, "repo": "/w", "repoName": "every project" }));
        let sheet = suggested_detail(&every, "/w").sheet.unwrap();
        assert_eq!(sheet.title, "Turn on walkies-stats in every project?");
        assert!(every.folders().is_empty() && every.yes()["everywhere"] == true);

        let sheet = together_sheet(&[&several, &every], "/w").unwrap();
        let places: Vec<Vec<_>> = (sheet.sections.iter())
            .map(|s| s.lines.iter().filter_map(|l| l.strong.as_deref()).collect())
            .collect();
        assert_eq!(places[0][..2], ["~/a", "~/b"]);
        assert_eq!(places[1][0], "every project");
    }

    #[test]
    fn put_off_it_stops_asking_and_can_still_be_allowed() {
        let later = |v: Value| {
            let waiting = json!({ "digest": "n4", "version": "1.4.0", "later": true });
            plugin(with(v, json!({ "waiting": waiting })))
        };
        let p = later(wants_more());
        assert!(!p.needs_you() && p.wants_more());
        // The runner calls a Limited one with a version waiting changed: what
        // you allowed runs on all the same.
        let p = Installed {
            trust: TrustState::Changed,
            ..p
        };
        assert_eq!(p.group(), Group::On);
        assert_eq!(p.row_line(), "You put off an update");
        let d = detail(&p);
        assert_eq!(d.main.as_ref().unwrap().label, "Review");
        assert!(d.stay.is_none() && d.waits.is_some() && d.sheet.is_some());
        assert_eq!(d.on, Some(true));
        // A Full access one's skills are stopped till it's trusted again. What
        // it adds to threads isn't.
        let full = json!({ "access": "full", "trustState": "changed" });
        let p = later(with(wants_more(), full));
        assert_eq!(p.group(), Group::On);
        assert_eq!(p.row_line(), "Its skills and servers are stopped");
        // One with only its skills trusted has those.
        let unseen = json!({ "access": "full", "running": null, "versions": [] });
        let p = later(with(wants_more(), unseen));
        assert_eq!(p.group(), Group::On);
        assert_eq!(p.row_line(), "What it adds isn't on");
    }

    #[test]
    fn hidden_characters_are_spelled_out_and_nothing_is_cut() {
        let long = format!("npm run x {}", "y".repeat(4000));
        let p = plugin(with(
            weather(),
            json!({
                "name": "we\u{202E}ather\n  two",
                "reach": [reach("run", "Run,", Some("rm\u{200B} -rf  a\nb")), reach("run", "Run,", Some(&long)),
                          reach("prompt", "Send:", Some("one\ntwo\u{202E}"))],
                "mcpCommands": ["node\u{0007} x"], "skills": [{ "name": "s\u{2066}", "description": "**bold**" }]
            }),
        ));
        assert_eq!(p.name, "we[U+202E]ather two");
        assert_eq!(
            p.reach[0].code.as_deref(),
            Some("rm[U+200B] -rf  a[U+000A]b")
        );
        assert_eq!(p.reach[1].code.as_deref(), Some(long.as_str()));
        // Only a message has lines of its own, in a box that shows where it ends.
        assert_eq!(p.reach[2].code.as_deref(), Some("one\ntwo[U+202E]"));
        assert!(p.reach[2].shown(false).block);
        assert_eq!(p.commands, ["node[U+0007] x"]);
        assert_eq!(p.skills[0].0, "s[U+2066]");
        assert_eq!(p.skills[0].1, "**bold**");
    }

    #[test]
    fn a_reach_with_no_words_is_still_on_the_list() {
        let p = plugin(with(
            weather(),
            json!({ "reach": [{ "key": "camera:true", "kind": "camera" }, { "kind": "run", "code": "ls" }] }),
        ));
        assert_eq!(p.reach[0].text, "camera:true");
        assert_eq!(p.reach[0].kind, ReachKind::Other);
        assert_eq!(
            (p.reach[1].text.as_str(), p.reach[1].code.as_deref()),
            ("Use", Some("ls"))
        );
    }

    #[test]
    fn it_cant_only_promises_whats_true() {
        let of = |kinds: &[&str]| {
            let reach: Vec<Reach> = kinds
                .iter()
                .map(|k| Reach::decode(&reach(k, "x", None)).unwrap())
                .collect();
            let (words, notes) = cannot(&reach);
            (words, notes.len())
        };
        let plain = "It can't read what's in your files, run commands or go online.";
        assert_eq!(of(&["thread"]).0, plain);
        assert_eq!(of(&["git"]).0, plain);
        assert_eq!(
            of(&["links"]).0,
            "It can't read what's in your files, run commands or go anywhere else online."
        );
        // A command reads files and goes online as it likes.
        for kind in ["run", "turn", "press"] {
            let (words, notes) = of(&[kind, "git"]);
            assert_eq!(
                words,
                "It can't run anything else, or read your files or go online by itself."
            );
            assert_eq!(notes, 1);
        }
        assert_eq!(of(&["prompt", "page"]).1, 2);
        assert_eq!(
            of(&["run", "camera"]).0,
            "It can't do anything that isn't listed here."
        );
    }

    /// A suggestion with a page of its own.
    fn stats() -> Value {
        json!({
            "repo": "/w/walkies", "repoName": "Walkies", "path": "./tools/stats", "dir": "/w/walkies/tools/stats",
            "why": "Ours", "description": "Live numbers", "name": "walkies-stats", "version": "1.2.0", "access": "limited", "digest": "s1",
            "adds": [{ "id": "a", "kind": "button", "title": "Website", "detail": "opens walkies.example" },
                     { "id": "p", "kind": "panel", "title": "Stats", "detail": "reads while it's open" },
                     { "id": "b", "kind": "other", "title": "Clock", "detail": "", "off": "Needs a newer Threadbear." }],
            "reach": [reach("thread", "See the thread's title", None),
                      reach("open", "Open, when you press \u{201C}Website\u{201D},", Some("https://walkies.example")),
                      reach("run", "Run, by itself,", Some("npx convex run stats"))],
            "page": {
                "icon": "chart.bar", "color": "teal", "about": "How many walks\nare on.",
                "use": [{ "icon": "sidebar.right", "text": "Open Stats" }, { "text": "" }, { "text": "Press Website" }],
                "sample": [{ "panel": "p", "title": "Stats", "summary": "12 on now",
                    "items": [{ "title": "Bondi", "detail": "4 dogs", "tone": "done", "url": "https://x.example", "path": "/etc", "toggle": { "id": "t", "on": true } }] }]
            }
        })
    }

    #[test]
    fn a_suggestions_page_says_what_its_for_and_the_sheet_what_it_can_do() {
        let d = suggested_detail(&Suggested::decode(&stats()).unwrap(), "/w");
        assert_eq!(d.title, "walkies-stats");
        assert_eq!(d.line.as_deref(), Some("Live numbers"));
        assert_eq!(
            d.tile,
            Tile {
                icon: "chart.bar".into(),
                tint: Tint::Teal
            }
        );
        assert_eq!(d.about.as_deref(), Some("How many walks are on."));
        let uses: Vec<&str> = d.uses.iter().map(|u| u.text.as_str()).collect();
        assert_eq!(uses, ["Open Stats", "Press Website"]);
        assert_eq!(
            (d.from.as_str(), d.version.as_deref()),
            ("From the Walkies repo", Some("1.2.0"))
        );
        assert!(!d.full && d.waits.is_none() && d.on.is_none());
        // It says how it's used, so only the part that's off is listed.
        assert_eq!(d.sections.len(), 1);
        assert_eq!(
            d.sections[0].lines[0].note.as_deref(),
            Some("Off. Needs a newer Threadbear.")
        );
        let main = d.main.unwrap();
        assert_eq!((main.label, main.blocked), ("Turn on", None));

        let sheet = d.sheet.unwrap();
        assert_eq!(sheet.digest, "s1");
        assert_eq!(sheet.title, "Turn on walkies-stats in Walkies?");
        assert_eq!(sheet.confirm, "Turn on");
        assert!(sheet.full.is_none() && sheet.cannot.is_some());
        assert_eq!(sheet.sections[0].title, "It will be able to");
        // The command first, and each one's words before its code.
        let lines: Vec<(&str, Option<&str>)> = (sheet.sections[0].lines.iter())
            .map(|l| (l.text.as_str(), l.code.as_deref()))
            .collect();
        assert_eq!(
            lines,
            [
                ("Run, by itself", Some("npx convex run stats")),
                (
                    "Open, when you press \u{201C}Website\u{201D}",
                    Some("https://walkies.example")
                ),
                ("See the thread's title", None)
            ]
        );
    }

    #[test]
    fn the_picture_has_its_buttons_and_made_up_rows_that_go_nowhere() {
        let sketch = |v: Value| suggested_detail(&Suggested::decode(&v).unwrap(), "/w").sketch;
        let s = sketch(stats()).unwrap();
        assert_eq!(s.buttons, ["Website"]);
        let panel = s.panel.unwrap();
        assert_eq!(panel.title, "Stats");
        assert_eq!(panel.summary.as_deref(), Some("12 on now"));
        let row = &panel.items[0];
        assert_eq!(
            (row.title.as_str(), row.tone.as_deref()),
            ("Bondi", Some("done"))
        );
        assert!(row.url.is_none() && row.path.is_none() && row.toggle.is_none());
        // With no made-up rows it says what the panel does.
        let panel = sketch(with(stats(), json!({ "page": null })))
            .unwrap()
            .panel;
        assert_eq!(
            panel.unwrap().shows.as_deref(),
            Some("reads while it's open")
        );
        assert!(sketch(with(stats(), json!({ "adds": [] }))).is_none());
        // One that only runs after a turn is drawn under what the agent said.
        let check = json!([{ "id": "types", "kind": "afterTurn", "title": "Types", "detail": "runs after every turn" }]);
        let s = sketch(with(stats(), json!({ "adds": check }))).unwrap();
        assert_eq!((s.checks, s.panel), (vec!["Types".to_owned()], None));
    }

    #[test]
    fn an_odd_page_is_a_plain_one() {
        for page in [
            Value::Null,
            json!(7),
            json!({ "icon": "../x", "color": "#0a0", "use": 3, "sample": { "p": {} } }),
        ] {
            let d = suggested_detail(
                &Suggested::decode(&with(stats(), json!({ "page": page }))).unwrap(),
                "/w",
            );
            assert_eq!(d.tile, Page::default().tile());
            assert!(d.uses.is_empty() && d.about.is_none());
            // Nothing says how it's used, so what it adds is listed.
            assert_eq!(d.sections[0].title, "It adds");
            assert_eq!(d.sections[0].lines.len(), 3);
        }
    }

    #[test]
    fn a_long_list_says_how_many() {
        let many: Vec<Value> = (0..7)
            .map(|n| reach("links", "Show links to", Some(&format!("{n}.example"))))
            .collect();
        let s = Suggested::decode(&with(stats(), json!({ "reach": many }))).unwrap();
        let sheet = suggested_detail(&s, "/w").sheet.unwrap();
        assert_eq!(
            sheet.sections[0].title,
            "It will be able to do these 7 things"
        );
        let s = Suggested::decode(&with(stats(), json!({ "reach": [] }))).unwrap();
        let sheet = suggested_detail(&s, "/w").sheet.unwrap();
        assert_eq!(sheet.sections[0].lines[0].text, "Only show what it adds");
    }

    #[test]
    fn a_suggestion_with_full_access_is_only_added() {
        let s = Suggested::decode(&json!({ "repo": "/w/a", "dir": "/w/a/p", "access": "full", "fullWhy": ["It has a skill"], "digest": "s", "reach": [reach("git", "x", None)] })).unwrap();
        let d = suggested_detail(&s, "/w");
        assert!(d.full && d.sheet.is_none());
        // Trusting it is on its own page, where the sheet warns.
        assert_eq!(d.main.unwrap().label, "Add");
        let broken = Suggested {
            problem: Some("no plugin.json".into()),
            ..s
        };
        let d = suggested_detail(&broken, "/w");
        assert!(d.main.is_none() && d.sheet.is_none());
        assert_eq!(d.problems, ["It can't be added: no plugin.json"]);
    }

    #[test]
    fn one_that_works_in_a_projects_folder_waits_for_a_project() {
        let p = plugin(fresh(true));
        let mut place = Place::of(&p);
        assert!(!place.everywhere);
        assert_eq!(trust_request(&p, &place), Err(PICK_A_PROJECT));
        let d = detail(&p);
        assert_eq!(d.main.unwrap().blocked, Some(PICK_A_PROJECT));
        assert!(
            d.sections.is_empty(),
            "what it can do is the sheet's to say"
        );
        let choose = d.choose.unwrap();
        assert!(choose.everywhere.is_none() && choose.note.is_some());
        assert!(d.on.is_none() && d.projects.is_none());
        // Asking for everywhere anyway changes nothing.
        place.everywhere = true;
        assert_eq!(trust_request(&p, &place), Err(PICK_A_PROJECT));
        place.add("/w/walkies/");
        place.add("/w/walkies");
        assert_eq!(place.projects, ["/w/walkies"]);
        let titled = |place: &Place| {
            installed_detail(&p, place, false, "", &now())
                .sheet
                .unwrap()
                .title
        };
        assert_eq!(titled(&place), "Turn on new in walkies?");
        let mut more = place.clone();
        more.add("/w/a");
        assert_eq!(titled(&more), "Turn on new in walkies and a?");
        more.add("/w/b");
        assert_eq!(titled(&more), "Turn on new in 3 projects?");
        assert_eq!(
            trust_request(&p, &place).unwrap(),
            json!({ "id": "new", "digest": "f1", "enable": true, "folder": "/w/walkies", "projects": ["/w/walkies"], "reach": reach_keys(&p.reach) })
        );
    }

    #[test]
    fn one_that_doesnt_can_be_on_everywhere() {
        let p = plugin(fresh(false));
        let mut place = Place::of(&p);
        assert_eq!(trust_request(&p, &place).unwrap()["everywhere"], true);
        assert_eq!(detail(&p).choose.unwrap().everywhere, Some(true));
        assert_eq!(detail(&p).sheet.unwrap().title, "Turn on new everywhere?");
        place.everywhere = false;
        assert_eq!(trust_request(&p, &place), Err(PICK_A_PROJECT));
        assert_eq!(
            place.request(&p),
            json!({ "id": "new", "projects": [], "everywhere": false })
        );
        // Its files not read yet: nothing is allowed unseen.
        let unread = Installed { digest: None, ..p };
        assert!(trust_request(&unread, &Place::of(&unread)).is_err());
        assert!(detail(&unread).sheet.is_none());
    }

    #[test]
    fn wanting_more_shows_whats_new_and_keeps_what_you_have() {
        let p = plugin(wants_more());
        let d = detail(&p);
        assert_eq!(d.title, "rust-checks");
        assert_eq!(
            d.waits.as_deref(),
            Some("Version 1.4.0 wants to do more than you allowed. You still have 1.3.0, and it works.")
        );
        // The page has what it can do now; what's new is on the sheet.
        assert_eq!(d.sections.last().unwrap().title, "What it can do");
        assert_eq!(d.sections.last().unwrap().lines.len(), 1);
        assert_eq!(d.main.as_ref().unwrap().label, "Review");
        let sheet = d.sheet.as_ref().unwrap();
        assert_eq!(sheet.digest, "n4");
        assert_eq!(sheet.title, "Let rust-checks do more?");
        assert_eq!(
            sheet.sections[0].title,
            "With 1.4.0 it would also be able to"
        );
        assert_eq!(sheet.sections[0].lines.len(), 1);
        assert!(sheet.sections[0].lines[0].new);
        assert_eq!(
            sheet.sections[0].lines[0].code.as_deref(),
            Some("api.example.com")
        );
        assert_eq!(sheet.sections[1].title, "As it can now");
        assert_eq!(sheet.sections[1].lines.len(), 1);
        assert_eq!(sheet.confirm, "Allow and update");
        assert_eq!(d.stay.as_deref(), Some("Stay on 1.3.0"));
        assert_eq!(d.on, Some(true));
        // The one on screen, not the one it has; where it's on stays as it is.
        assert_eq!(
            trust_request(&p, &Place::of(&p)).unwrap(),
            json!({ "id": "checks", "digest": "n4", "enable": true, "reach": reach_keys(&p.reach) })
        );
        // Turned off, it's updated and stays off.
        let off = Installed {
            enabled: false,
            ..p
        };
        assert_eq!(
            trust_request(&off, &Place::of(&off)).unwrap()["enable"],
            false
        );
    }

    #[test]
    fn an_update_that_now_needs_a_project_asks_for_one() {
        let p = plugin(with(
            wants_more(),
            json!({ "projects": [], "everywhere": true }),
        ));
        let d = detail(&p);
        assert!(d.choose.is_some() && d.projects.is_none());
        assert_eq!(d.main.unwrap().blocked, Some(PICK_A_PROJECT));
        // One that kept a project from before it was on everywhere says so.
        let p = plugin(with(
            wants_more(),
            json!({ "projects": ["/w/walkies"], "everywhere": true }),
        ));
        let d = detail(&p);
        assert_eq!(d.choose.unwrap().folders, ["/w/walkies"]);
        assert_eq!(
            d.sheet.unwrap().title,
            "Let rust-checks do more in walkies?"
        );
        // And one the runner refuses for want of a project shows the choice.
        let p = plugin(with(wants_more(), json!({ "needsProject": null })));
        assert!(detail(&p).choose.is_none());
        let asked = installed_detail(&p, &Place::of(&p), true, "", &now());
        assert!(asked.choose.is_some());
    }

    #[test]
    fn one_trusted_before_its_section_was_seen_wants_your_ok() {
        let p = plugin(with(
            wants_more(),
            json!({ "access": "full", "trustState": "trusted", "running": null, "versions": [], "projects": [],
                "mcpCommands": ["checks: node ./server.mjs"], "waiting": { "digest": "n4", "version": "1.4.0" } }),
        ));
        assert!(p.needs_you() && !p.first_time());
        assert_eq!(p.group(), Group::NeedsYou);
        assert_eq!(p.row_line(), "Wants to add to your threads");
        let d = detail(&p);
        assert_eq!(
            d.waits.as_deref(),
            Some("It wants to add buttons and panels to your threads. Everything else in it works as before.")
        );
        let sheet = d.sheet.as_ref().unwrap();
        assert_eq!(sheet.title, "Let rust-checks add to your threads?");
        assert_eq!(sheet.confirm, "Allow");
        // It's Full access, so the warning is there and no promise is.
        assert!(sheet.full.is_some() && sheet.cannot.is_none());
        assert_eq!(d.stay.as_deref(), Some("Not now"));
        // Its skills are in use, so it can still be switched off; where what
        // it adds goes is asked for first.
        assert_eq!(d.on, Some(true));
        assert!(d.choose.is_some() && d.projects.is_none());
        let mut place = Place::of(&p);
        assert_eq!(trust_request(&p, &place), Err(PICK_A_PROJECT));
        place.add("/w/walkies");
        assert_eq!(
            trust_request(&p, &place).unwrap(),
            json!({ "id": "checks", "digest": "n4", "enable": true, "folder": "/w/walkies", "projects": ["/w/walkies"], "reach": reach_keys(&p.reach) })
        );
    }

    #[test]
    fn a_changed_full_access_one_doesnt_claim_to_work() {
        let p = plugin(with(
            wants_more(),
            json!({ "access": "full", "trustState": "changed" }),
        ));
        assert_eq!(p.row_line(), "Changed, and waits for your OK");
        let d = detail(&p);
        assert_eq!(
            d.waits.as_deref(),
            Some("It has changed. Its skills and servers are stopped until you trust it again. Its buttons and panels are still the ones you had.")
        );
        assert_eq!(
            d.sheet.as_ref().unwrap().title,
            "Trust rust-checks as it is now?"
        );
        assert!(d.on == Some(true) && d.projects.is_some());
        assert_eq!(d.stay.as_deref(), Some("Not now"));
    }

    #[test]
    fn one_taken_off_every_project_isnt_put_everywhere_by_an_update() {
        let p = plugin(with(
            wants_more(),
            json!({ "needsProject": false, "projects": [] }),
        ));
        assert!(!Place::of(&p).everywhere);
        assert_eq!(trust_request(&p, &Place::of(&p)), Err(PICK_A_PROJECT));
        assert_eq!(detail(&p).choose.unwrap().everywhere, Some(false));
    }

    #[test]
    fn a_title_is_shown_and_the_id_only_without_one() {
        assert_eq!(plugin(weather()).name, "weather");
        let titled = |title: Value| plugin(with(weather(), json!({ "title": title })));
        assert_eq!(titled(json!("Suburb weather")).name, "Suburb weather");
        assert_eq!(
            detail(&titled(json!("Suburb weather"))).title,
            "Suburb weather"
        );
        // It's the plugin's own words, so an empty or odd one isn't used.
        for odd in [json!(""), json!("  "), json!(7), Value::Null] {
            assert_eq!(titled(odd).name, "weather");
        }
        assert!(!titled(json!("Rain\u{202E}y")).name.contains('\u{202E}'));

        let suggested = |v: Value| {
            let base = json!({ "repo": "/w/a", "dir": "/w/a/tools/stats", "access": "limited", "digest": "s" });
            Suggested::decode(&with(base, v)).unwrap()
        };
        let s = suggested(json!({ "name": "walkies-stats", "title": "Walkies stats" }));
        assert_eq!(s.name, "Walkies stats");
        assert_eq!(suggested_detail(&s, "/w").title, "Walkies stats");
        assert_eq!(
            suggested_detail(&s, "/w").sheet.unwrap().title,
            "Turn on Walkies stats in a?"
        );
        assert_eq!(
            suggested(json!({ "name": "walkies-stats" })).name,
            "walkies-stats"
        );
        assert_eq!(suggested(json!({})).name, "stats");
    }

    #[test]
    fn the_suggested_ones_go_on_together_with_each_ones_list() {
        let suggest = |dir: &str, over: Value| {
            let base = json!({ "repo": format!("/w/{dir}"), "dir": format!("/w/{dir}/plugin"), "name": dir, "access": "limited", "digest": format!("d-{dir}"),
                "reach": [{ "key": "k", "kind": "run", "text": "Run, by itself,", "code": format!("./{dir}.sh") }] });
            with(base, over)
        };
        let list = |of: Vec<Value>| Snapshot::decode(&json!({ "ui": true, "suggested": of }));
        let two = list(vec![
            suggest("a", json!({})),
            suggest("full", json!({ "access": "full" })),
            suggest("odd", json!({ "problem": "no name" })),
            suggest("unread", json!({ "digest": null })),
            suggest("b", json!({ "title": "Bees" })),
        ]);
        let of = suggested_together(&two);
        let together_sheet = |of: &[&Suggested]| together_sheet(of, "/w");
        assert_eq!(
            of.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["a", "Bees"]
        );
        let sheet = together_sheet(&of).unwrap();
        assert_eq!(sheet.title, "Turn on 2 plugins?");
        let lists: Vec<(&str, &str, Option<&str>)> = (sheet.sections.iter())
            .map(|s| {
                let place = s.lines[0].strong.as_deref().unwrap();
                (s.title.as_str(), place, s.lines[1].code.as_deref())
            })
            .collect();
        assert_eq!(
            lists,
            [
                ("a", "~/a", Some("./a.sh")),
                ("Bees", "~/b", Some("./b.sh"))
            ]
        );
        assert!(sheet
            .cannot
            .unwrap()
            .starts_with("None of them can run anything else"));
        // Any of them changing, or being somewhere else, is another question.
        for other in [
            json!({ "digest": "d2" }),
            json!({ "repo": "/w/c" }),
            json!({ "dir": "/w/c/plugin" }),
        ] {
            let now = list(vec![
                suggest("a", json!({})),
                suggest("b", with(json!({ "title": "Bees" }), other)),
            ]);
            assert_ne!(together_sheet(&suggested_together(&now)).unwrap(), sheet);
        }
        // Two of one name are told apart, by repo and then by folder.
        let alike = |repo: &str, dir: &str| suggest("a", json!({ "repo": repo, "dir": dir }));
        let same = list(vec![
            alike("/w/x/a", "/w/x/a/1"),
            alike("/w/y/a", "/w/y/a/1"),
            alike("/w/y/a", "/w/y/a/2"),
        ]);
        let sheet = together_sheet(&suggested_together(&same)).unwrap();
        let places: Vec<Vec<&str>> = (sheet.sections.iter())
            .map(|s| s.lines.iter().filter_map(|l| l.strong.as_deref()).collect())
            .collect();
        assert_eq!(
            places,
            [
                vec!["~/x/a"],
                vec!["~/y/a", "~/y/a/1"],
                vec!["~/y/a", "~/y/a/2"]
            ]
        );
        // One folder two repos suggest is a choice between them.
        let shared = list(vec![
            alike("/w/x", "/w/x/y/1"),
            alike("/w/x/y", "/w/x/y/1"),
            suggest("b", json!({})),
        ]);
        assert_eq!(suggested_together(&shared).len(), 1);
        // One alone has its own page.
        assert!(together_sheet(&of[..1]).is_none());
    }

    #[test]
    fn versions_say_how_and_when_and_offer_going_back() {
        let p = plugin(weather());
        let lines = detail(&p).versions;
        assert_eq!(lines[0].text, "2.0.2, went in by itself");
        assert_eq!(lines[0].when, "Sunday");
        assert!(lines[0].button.is_none(), "it's the one you have");
        assert_eq!(lines[1].text, "2.0.1, you allowed it");
        assert_eq!(lines[1].when, "9 December");
        assert_eq!(
            lines[1].button,
            Some(("Go back", "Go back to 2.0.1".to_owned()))
        );
        assert_eq!(lines[2].text, "1.0.0, you turned it on");
        assert_eq!(lines[2].when, "17 November 2025");
        assert!(lines[2].button.is_none(), "it's gone");
    }

    #[test]
    fn gone_back_it_offers_the_newer_one_again_once() {
        let v = |digest: &str, version: &str, how: &str| json!({ "digest": digest, "version": version, "at": days_ago(1), "how": how });
        let p = plugin(with(
            weather(),
            json!({
                "running": { "digest": "d1", "version": "2.0.1", "at": days_ago(0) },
                "held": { "digest": "d2", "version": "2.0.2" },
                "versions": [with(v("d1", "2.0.1", "back"), json!({ "running": true })), v("d2", "2.0.2", "itself"), v("d1", "2.0.1", "you")]
            }),
        ));
        assert_eq!(p.group(), Group::On);
        assert_eq!(p.row_line(), "On");
        let d = detail(&p);
        assert_eq!(
            (d.from.as_str(), d.version.as_deref()),
            ("From ~/dev/weather", Some("2.0.1"))
        );
        assert_eq!(
            d.notes,
            ["You went back from 2.0.2. It stays on this one until its folder changes again."]
        );
        let buttons: Vec<Option<&str>> = d
            .versions
            .iter()
            .map(|v| v.button.as_ref().map(|b| b.0))
            .collect();
        assert_eq!(buttons, [None, Some("Use again"), None]);
    }

    #[test]
    fn gone_back_while_one_waited_what_you_have_still_runs() {
        let p = plugin(with(
            wants_more(),
            json!({ "waiting": null, "held": { "digest": "n4", "version": "1.4.0" }, "trustState": "changed" }),
        ));
        assert_eq!(p.group(), Group::On);
        assert!(!p.needs_you());
        assert_eq!(p.row_line(), "You put off an update");
        let d = detail(&p);
        assert!(d
            .waits
            .unwrap()
            .ends_with("You still have 1.3.0, and it works."));
        let sheet = d.sheet.unwrap();
        assert_eq!(sheet.title, "Let rust-checks do more?");
        assert_eq!(sheet.digest, "n4");
        assert!(d.stay.is_none());
    }

    #[test]
    fn full_access_shows_its_commands_and_no_list() {
        let p = plugin(json!({
            "id": "convex", "dir": "/w/convex", "name": "convex", "valid": true, "trustState": "untrusted", "digest": "c",
            "mcpCommands": ["convex: ./bin mcp start"], "skills": [{ "name": "auth", "description": "Add auth" }],
            "fullWhy": ["It runs a program"]
        }));
        assert!(p.full() && p.first_time() && !p.has_ui);
        let d = detail(&p);
        assert_eq!(d.main.as_ref().unwrap().label, "Turn on");
        assert!(d.full && d.choose.is_none());
        let sheet = d.sheet.unwrap();
        assert_eq!(sheet.title, "Turn on convex?");
        assert_eq!(sheet.full.as_deref().unwrap(), ["It runs a program"]);
        assert!(sheet.cannot.is_none());
        let titles: Vec<&str> = sheet.sections.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles, ["It runs", "Skills it gives your agents"]);
        assert_eq!(
            sheet.sections[0].lines[0].code.as_deref(),
            Some("convex: ./bin mcp start")
        );
        // Nothing it adds is in a project, so none is sent.
        assert_eq!(
            trust_request(&p, &Place::of(&p)).unwrap(),
            json!({ "id": "convex", "digest": "c", "enable": true, "reach": reach_keys(&p.reach) })
        );
        let changed = Installed {
            trust: TrustState::Changed,
            ..p
        };
        assert_eq!(changed.group(), Group::Off);
        assert!(!changed.needs_you() && !changed.first_time());
        let d = detail(&changed);
        assert_eq!(d.sheet.unwrap().title, "Trust convex as it is now?");
        assert!(d.main.is_some() && d.on.is_none() && d.waits.unwrap().contains("stopped"));
    }

    #[test]
    fn whats_wrong_is_said_plainly() {
        let p = plugin(with(
            weather(),
            json!({ "readProblem": "It took over 25 seconds", "uiProblem": null }),
        ));
        assert_eq!(
            detail(&p).problems,
            ["Its last read didn't work: It took over 25 seconds"]
        );
        let p = plugin(with(
            fresh(true),
            json!({ "uiProblem": "It needs a newer Threadbear.", "reach": [] }),
        ));
        let d = detail(&p);
        assert_eq!(
            d.problems,
            ["None of what it adds works: It needs a newer Threadbear."]
        );
        assert!(d.main.is_none(), "turning it on would do nothing");
        let p = plugin(with(
            weather(),
            json!({ "valid": false, "errors": ["plugin.json isn't valid JSON"] }),
        ));
        let d = detail(&p);
        assert_eq!(d.problems.len(), 2);
        assert!(d.main.is_none() && d.sections.is_empty() && d.removable);
        assert_eq!(d.on, Some(true), "the one you allowed runs, so it can stop");
    }

    #[test]
    fn projects_offered_are_once_each_and_never_home() {
        let of = ["/Users/alex", "/w/a", "/w/a/", "", "/w/b", "/w/c", "/"].map(str::to_owned);
        assert_eq!(
            offered_projects(of, "/Users/alex/", &["/w/b".into()], 9),
            ["/w/a", "/w/c"]
        );
    }

    #[test]
    fn days_read_as_a_person_says_them() {
        assert_eq!(day(days_ago(0), &now()), "Today");
        assert_eq!(day(days_ago(1), &now()), "Yesterday");
        assert_eq!(day(days_ago(6), &now()), "Wednesday");
        assert_eq!(day(days_ago(7), &now()), "15 December");
        assert_eq!(day(0, &now()), "");
    }
}
