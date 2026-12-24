// One row in the transcript: a port of Transcript/TranscriptRow.swift.
use super::diff::DiffBuilder;
use super::event::*;
use super::text;
use super::turn_gap::TurnGap;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};

/// Row versions are unique across all models and rebuilds, so a cache keyed
/// by (row id, version) can never return a stale render (`RowVersion`).
pub(crate) fn next_row_version() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    COUNTER.fetch_add(1, Ordering::Relaxed) + 1
}

/// `TranscriptRow`.
#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub id: String,
    /// Bumped every time the content changes, so caches keyed by (id,
    /// version) know when to re-render or re-measure.
    pub version: u64,
    /// Seq of the event that created the row.
    pub seq: i64,
    pub turn_id: Option<String>,
    pub content: RowContent,
    /// Shown inside an open work group. Set on display rows only; the same
    /// item renders differently there.
    pub in_group: bool,
    /// When the event that made it happened (its `ts`), kept for the rows that
    /// show a time: a system note's pill says it.
    pub at: Option<String>,
    /// The thread a note's follow-up was started in (`startedThreadId`):
    /// its pill opens it.
    pub started_thread: Option<String>,
}

impl Row {
    pub fn new(id: &str, seq: i64, turn_id: Option<String>, content: RowContent) -> Row {
        Row {
            id: id.to_owned(),
            version: 0,
            seq,
            turn_id,
            content,
            in_group: false,
            at: None,
            started_thread: None,
        }
    }

    pub fn kind(&self) -> RowKind {
        self.content.kind()
    }
}

/// `RowKind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RowKind {
    User,
    Assistant,
    Reasoning,
    Tool,
    Diff,
    Images,
    Approval,
    Question,
    Review,
    Plan,
    Footer,
    Note,
    Error,
    Secret,
    Asks,
    Group,
    Working,
    Background,
    Gap,
    PlanCard,
    /// Another lab's review of the turn's change: a quiet line in the
    /// transcript over the reply, with its findings under it.
    LabReview,
}

impl RowKind {
    /// `rawValue`, as `dump` and the golden files show it.
    pub fn as_str(self) -> &'static str {
        match self {
            RowKind::User => "user",
            RowKind::Assistant => "assistant",
            RowKind::Reasoning => "reasoning",
            RowKind::Tool => "tool",
            RowKind::Diff => "diff",
            RowKind::Images => "images",
            RowKind::Approval => "approval",
            RowKind::Question => "question",
            RowKind::Review => "review",
            RowKind::Plan => "plan",
            RowKind::Footer => "footer",
            RowKind::Note => "note",
            RowKind::Error => "error",
            RowKind::Secret => "secret",
            RowKind::Asks => "asks",
            RowKind::Group => "group",
            RowKind::Working => "working",
            RowKind::Background => "background",
            RowKind::Gap => "gap",
            RowKind::PlanCard => "planCard",
            RowKind::LabReview => "labReview",
        }
    }
}

/// `TextItem`.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct TextItem {
    pub item_id: String,
    pub text: String,
    /// Still receiving deltas.
    pub is_streaming: bool,
    /// The turn's summary from end_turn: the turn's reply, while its other
    /// messages fold into the work.
    pub is_summary: bool,
    /// A summary written with bullet replies off: any message of the turn
    /// is the reply over it, however short.
    pub gives_way: bool,
    /// Claude sent it as a narration block: its text is only the API's
    /// paraphrase of what the agent wrote, not the words.
    pub is_narration: bool,
    /// One reply's reply: the turn's reply, whatever else the turn wrote.
    pub is_final: bool,
    /// Queued CLI part index (0 for the initial part, 1+ after a queued rollover).
    pub part: u32,
}

impl TextItem {
    pub fn new(item_id: &str, text: &str) -> TextItem {
        TextItem {
            item_id: item_id.to_owned(),
            text: text.to_owned(),
            ..TextItem::default()
        }
    }
}

/// A message sent from this app and not shown by the runner yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pending {
    Sending,
    Queued,
    /// Held until a restarting runner is back.
    WaitingForRunner,
}

/// `UserMessage`.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct UserMessage {
    pub text: String,
    pub images: Vec<ImageRef>,
    /// "runner" when the runner sent it by itself, "schedule" when a
    /// schedule did, None when a person or a client did.
    pub origin: Option<String>,
    /// For the runner's own message, what happened in a few words
    /// (`wakeReason`, "Moved to another login").
    pub wake_reason: Option<String>,
    /// The asks it answered from the card.
    pub answers: Vec<AskAnswer>,
    /// His answer to a review.
    pub review: Option<ReviewAnswer>,
    /// The seq of the message this one replaced, when Mike edited one.
    pub edit_of: Option<i64>,
    /// Mike can edit it and carry on from there. Set by the reducer.
    pub editable: bool,
    /// Sent from this app and not shown by the runner yet.
    pub pending: Option<Pending>,
    /// The runner's message saying another lab's review came back, read
    /// into its findings (review_note.rs): drawn as a checklist.
    pub review_note: Option<Box<super::review_note::ReviewNote>>,
    /// The email or message that woke the thread, drawn as its sender's
    /// (person_wait.rs), only on the runner's own message.
    pub reply: Option<Box<crate::person_wait::WokenBy>>,
    /// What the agent did about those findings: the ledger of the turn that
    /// answered them, set by the reducer once it's done (build_rows).
    pub review_ledger: Option<Box<super::event::LabReview>>,
}

impl UserMessage {
    pub fn new(text: &str) -> UserMessage {
        UserMessage {
            text: text.to_owned(),
            ..UserMessage::default()
        }
    }

    /// Mike wrote it, in the app or on the phone: not the runner, a
    /// schedule or an agent.
    pub fn is_mike(&self) -> bool {
        (self.origin.is_none() || self.origin.as_deref() == Some("phone"))
            && self.agent_header().is_none()
    }

    /// The person's message this one brought, which is drawn in its place
    /// (gpui's rows/person_wait.rs). Only the runner's own can.
    pub fn woken_by(&self) -> Option<&crate::person_wait::WokenBy> {
        self.reply.as_deref().filter(|_| self.is_from_runner())
    }

    /// Sent by the runner, not by Mike: a quiet centred line.
    pub fn is_from_runner(&self) -> bool {
        self.origin.as_deref() == Some("runner")
    }

    /// Sent by a schedule: also a note.
    pub fn is_from_schedule(&self) -> bool {
        self.origin.as_deref() == Some("schedule")
    }

    /// The runner's note's first line: what made it send the message, from
    /// its wake reason, or that it restarted when that's the reason or
    /// none came with it (older runners).
    pub fn runner_header(&self) -> String {
        const RESTARTED: &str = "Sent by the runner after it restarted";
        let Some(reason) = self
            .wake_reason
            .as_deref()
            .map(str::trim)
            .filter(|r| !r.is_empty())
        else {
            return RESTARTED.to_owned();
        };
        if matches!(reason, "The runner restarted" | "The runner came back") {
            return RESTARTED.to_owned();
        }
        let mut chars = reason.chars();
        let first = chars
            .next()
            .map(|c| c.to_lowercase().collect::<String>())
            .unwrap_or_default();
        format!("Sent by the runner: {first}{}", chars.as_str())
    }

    /// Drawn as a centred note rather than Mike's bubble.
    pub fn shows_as_note(&self) -> bool {
        self.is_from_runner() || self.is_from_schedule()
    }

    /// The schedule's title and time from the message's first line.
    pub fn scheduled_header(&self) -> Option<ScheduledHeader> {
        if self.is_from_schedule() {
            ScheduledHeader::parse(&self.text)
        } else {
            None
        }
    }

    /// A message from a schedule or another thread's agent: drawn as one
    /// line until it's clicked open, as more of them came in (email doorbell
    /// checks, threads briefing each other) and each ran a card tall (Mike,
    /// 3 Dec 2026). A move's note and the runner's own notes don't fold.
    pub fn folds(&self) -> bool {
        self.is_from_schedule() || self.agent_header().is_some_and(|h| h.moved_to.is_none())
    }

    /// The folded line's words: what a schedule's check found when it found
    /// something (the brief is the same every run), or else the message's
    /// first sentence, without its Markdown.
    pub fn gist(&self) -> String {
        let body = match (self.scheduled_header(), self.agent_header()) {
            (Some(h), _) => h.body,
            (None, Some(h)) => h.body,
            (None, None) => self.text.clone(),
        };
        if let Some(at) = body.rfind(FOUND) {
            return check_found(&body[at..]).unwrap_or_else(|| first_sentence(&body[..at]));
        }
        first_sentence(&body)
    }

    /// What a schedule's check found, when it found something: the first
    /// line after "Its check found this:", clipped as the gist is.
    pub fn check_found(&self) -> Option<String> {
        let body = self.scheduled_header()?.body;
        check_found(&body[body.rfind(FOUND)?..])
    }

    /// Sent by another thread's agent, or by this thread's own agent as the
    /// `then` of a `move_thread`: drawn as a card, not Mike's bubble.
    pub fn agent_header(&self) -> Option<AgentHeader> {
        if self.origin.is_none() {
            AgentHeader::parse(&self.text)
        } else {
            None
        }
    }
}

/// The line the runner starts a message from another thread's agent with
/// (`AgentHeader`).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct AgentHeader {
    /// The sending thread's title and id; empty for a move's `then`.
    pub title: String,
    pub thread_id: String,
    /// For a move's `then`: the folder the thread moved to.
    pub moved_to: Option<String>,
    /// The message without the header line.
    pub body: String,
}

impl AgentHeader {
    pub fn parse(message: &str) -> Option<AgentHeader> {
        let (first_raw, rest) = split_first_line(message);
        let first = text::trim_whitespace(first_raw);
        const THREAD: &str = "[Sent by the agent in the thread \"";
        const MOVE: &str = "[Sent by the agent before moving to ";
        let mut header = AgentHeader::default();
        if first.starts_with(THREAD) && first.ends_with(")]") {
            let inner = &first[THREAD.len()..first.len() - 2];
            // The title may hold quotes and brackets; the id never holds `" (`.
            let split = inner.rfind("\" (")?;
            header.title = inner[..split].to_owned();
            header.thread_id = inner[split + 3..].to_owned();
        } else if first.starts_with(MOVE)
            && first.ends_with(']')
            && text::count(first) > text::count(MOVE) + 1
        {
            header.moved_to = Some(first[MOVE.len()..first.len() - 1].to_owned());
        } else {
            return None;
        }
        header.body = rest
            .map(|r| text::trim_newlines(r).to_owned())
            .unwrap_or_default();
        Some(header)
    }
}

/// `ScheduledHeader`: the line a schedule's message starts with,
/// `[Scheduled: "<title>", <whenText>]`.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct ScheduledHeader {
    pub title: String,
    pub when_text: String,
    /// The message without the header line.
    pub body: String,
}

impl ScheduledHeader {
    pub fn parse(message: &str) -> Option<ScheduledHeader> {
        let (first_raw, rest) = split_first_line(message);
        let first = text::trim_whitespace(first_raw);
        const LEAD: &str = "[Scheduled: \"";
        if !first.starts_with(LEAD) || !first.ends_with(']') {
            return None;
        }
        let inner = &first[LEAD.len()..first.len() - 1];
        // The title may hold quotes and commas; the runner's words for the
        // time never hold `", `, so the last one splits them.
        let split = inner.rfind("\", ")?;
        Some(ScheduledHeader {
            title: inner[..split].to_owned(),
            when_text: inner[split + 3..].to_owned(),
            body: rest
                .map(|r| text::trim_newlines(r).to_owned())
                .unwrap_or_default(),
        })
    }
}

const FOUND: &str = "Its check found this:";

/// The first line of words after `FOUND`, which `from` starts with.
fn check_found(from: &str) -> Option<String> {
    let found = crate::thread_find::markdown_words(&from[FOUND.len()..]);
    let line = found.lines().map(str::trim).find(|l| !l.is_empty())?;
    Some(clip(&found_words(line)))
}

/// A folded message's first sentence: its first line of words, up to the
/// first full stop, question or exclamation mark followed by a space.
fn first_sentence(markdown: &str) -> String {
    let words = crate::thread_find::markdown_words(markdown);
    let Some(line) = words.lines().map(str::trim).find(|l| !l.is_empty()) else {
        return String::new();
    };
    let end = [". ", "? ", "! "]
        .iter()
        .filter_map(|stop| line.find(stop))
        .min()
        .map_or(line.len(), |at| at + 1);
    clip(&line[..end])
}

/// A check's line as words: a check that prints tab-separated fields after
/// its words ("PR #65178 changed: OPEN\t2\t2\t893d05f92c81…") keeps only
/// the words, as the fields drew as wide gaps and a commit's whole hash on
/// the folded line (Mike, 18 Dec 2026); the whole output is in the opened
/// message. Runs of spaces close up too.
fn found_words(line: &str) -> String {
    let words = match line.split_once('\t') {
        Some((before, _)) if !before.trim().is_empty() => before,
        _ => line,
    };
    words.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// At most 300 characters: the line truncates long before that, and a
/// whole paragraph needn't be laid out to be cut.
fn clip(line: &str) -> String {
    match line.char_indices().nth(300) {
        Some((at, _)) => format!("{}…", &line[..at]),
        None => line.to_owned(),
    }
}

// `text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)`.
fn split_first_line(s: &str) -> (&str, Option<&str>) {
    let mut parts = text::split_lf(s).into_iter();
    let first = parts.next().unwrap_or("");
    if s.len() > first.len() {
        (first, Some(&s[first.len() + 1..]))
    } else {
        (first, None)
    }
}

/// `ToolItem`.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct ToolItem {
    pub item_id: String,
    pub call: Option<ToolCall>,
    pub result: Option<ToolResult>,
    /// Live output from `tool.output.delta`, dropped once the result lands.
    pub live_output: String,
    /// The runner's `edit.diff`s for this item, one per path, in the order
    /// the paths first came. A Codex patch can touch several files.
    pub diffs: Vec<EditDiff>,
    /// The thread's working folder, so a file row names its folder from
    /// there ("scripts", not "photo-sync/scripts").
    pub root: Option<String>,
}

impl ToolItem {
    /// Adds an `edit.diff`: one for a path already here replaces that
    /// path's diff (Codex sends a patch again as it changes), a new path
    /// adds one.
    pub fn add(&mut self, diff: EditDiff) {
        if let Some(index) = self.diffs.iter().position(|d| d.path == diff.path) {
            self.diffs[index] = diff;
        } else {
            self.diffs.push(diff);
        }
    }

    pub fn name(&self) -> String {
        self.call
            .as_ref()
            .map(|c| c.name.clone())
            .unwrap_or_else(|| "Tool".to_owned())
    }

    pub fn title(&self) -> String {
        self.call
            .as_ref()
            .map(|c| c.title.clone())
            .unwrap_or_else(|| self.name())
    }

    pub fn tool_kind(&self) -> ToolKind {
        self.call
            .as_ref()
            .map(|c| c.kind)
            .unwrap_or(ToolKind::Other)
    }

    pub fn is_finished(&self) -> bool {
        self.result.is_some()
    }

    pub fn failed(&self) -> bool {
        self.result.as_ref().map(|r| !r.ok).unwrap_or(false) && !self.sent_back()
    }

    /// An end_turn the runner sent back with one of its once-a-turn notes
    /// ("Not ended: read this card as the user will."). The runner returns an
    /// error so the agent knows the turn didn't end, not because end_turn broke.
    pub fn sent_back(&self) -> bool {
        let Some(result) = self.result.as_ref().filter(|r| !r.ok) else {
            return false;
        };
        let name = self.name();
        name.starts_with("mcp__threadbear")
            && name.ends_with("__end_turn")
            && result.text.trim_start().starts_with("Not ended")
    }

    /// The diffs to show: the runner's `edit.diff`s if it sent any,
    /// otherwise one built from the Edit/MultiEdit/Write input.
    pub fn effective_diffs(&self) -> Vec<EditDiff> {
        if !self.diffs.is_empty() {
            return self.diffs.clone();
        }
        self.call
            .as_ref()
            .and_then(DiffBuilder::diff_for_tool)
            .map(|d| vec![d])
            .unwrap_or_default()
    }

    /// The paths it changes, cheaply (no diff is built): the runner's
    /// diffs, else the input's file path, else Codex's `paths` list.
    pub fn edited_paths(&self) -> Vec<String> {
        if !self.diffs.is_empty() {
            return self.diffs.iter().map(|d| d.path.clone()).collect();
        }
        let input = self.call.as_ref().map(|c| &c.input);
        if let Some(path) = input.and_then(|i| {
            i.get("file_path")
                .and_then(|v| v.as_str())
                .or_else(|| i.get("path").and_then(|v| v.as_str()))
        }) {
            return vec![path.to_owned()];
        }
        input
            .and_then(|i| i.get("paths"))
            .and_then(|v| v.as_array())
            .map(|paths| {
                paths
                    .iter()
                    .filter_map(|p| p.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// `PlanCard.State`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum PlanCardState {
    #[default]
    Waiting,
    Approved,
    SentBack,
}

/// "Plan first": the plan the agent put to Mike (`PlanCard`).
#[derive(Clone, Debug, PartialEq, Default)]
pub struct PlanCard {
    pub item_id: String,
    pub text: String,
    pub state: PlanCardState,
    pub entries: Vec<PlanEntry>,
}

impl PlanCard {
    pub fn new(item_id: &str, text: &str) -> PlanCard {
        PlanCard {
            item_id: item_id.to_owned(),
            text: text.to_owned(),
            ..PlanCard::default()
        }
    }
}

/// `ApprovalItem`.
#[derive(Clone, Debug, PartialEq)]
pub struct ApprovalItem {
    pub request: ApprovalRequest,
    pub resolution: Option<ApprovalResolution>,
    /// The thread's working folder, for the file's folder in the card.
    pub root: Option<String>,
    /// The tool call it asked about has a row of its own, which opens to
    /// the same command or file. Settled, this line then doesn't open.
    pub tool_shown: bool,
    /// Another runner asking for a thread: the request as it was filed,
    /// once this Mac's runner has read it.
    pub start_request: Option<StartRequest>,
    queued_calls: Vec<ApprovalRequest>,
}

impl ApprovalItem {
    pub fn new(
        request: ApprovalRequest,
        root: Option<String>,
        tool_shown: bool,
        start_request: Option<StartRequest>,
    ) -> ApprovalItem {
        ApprovalItem {
            request,
            resolution: None,
            root,
            tool_shown,
            start_request,
            queued_calls: Vec::new(),
        }
    }

    pub fn is_start_request(&self) -> bool {
        self.request.name == StartRequest::CARD_NAME
    }

    /// The agent's other calls waiting behind this one. Always empty on
    /// another runner's start request: a queue on the card swapped the
    /// request this Mac's runner read for the owning runner's own
    /// harmless-looking calls (Daybreak, 8 Nov). See `ApprovalItem.queued`.
    pub fn queued(&self) -> &[ApprovalRequest] {
        if self.is_start_request() {
            &[]
        } else {
            &self.queued_calls
        }
    }

    pub fn set_queued(&mut self, calls: Vec<ApprovalRequest>) {
        self.queued_calls = calls
            .into_iter()
            .filter(|c| c.name != StartRequest::CARD_NAME)
            .collect();
    }

    /// It shows what it asked: always while it waits (a card then), and
    /// once settled only if its tool call has no row to show it.
    pub fn opens(&self) -> bool {
        self.resolution.is_none() || !self.tool_shown
    }

    /// Mike let it happen: the request is now just a step of the work it
    /// allowed, so it folds into the run of work around it.
    pub fn is_allowed(&self) -> bool {
        matches!(
            self.resolution.as_ref().map(|r| r.decision),
            Some(ApprovalDecision::Allow) | Some(ApprovalDecision::AllowAlways)
        )
    }
}

/// `QuestionItem`.
#[derive(Clone, Debug, PartialEq)]
pub struct QuestionItem {
    pub request: QuestionRequest,
    pub resolution: Option<ApprovalResolution>,
}

/// `SecretItem`: an agent asking for a secret, and how it ended. The value
/// itself is never in here.
#[derive(Clone, Debug, PartialEq)]
pub struct SecretItem {
    pub request: SecretRequest,
    pub resolution: Option<ApprovalResolution>,
}

impl SecretItem {
    /// The settled card's one line: "Mac administrator password · Saved
    /// securely", "Declined", "Request ended".
    pub fn resolved_text(&self) -> Option<String> {
        let resolution = self.resolution.as_ref()?;
        Some(match resolution.decision {
            ApprovalDecision::Answered => format!("{} · Saved securely", self.request.label),
            ApprovalDecision::Expired => format!("{} · Request ended", self.request.label),
            _ => format!("{} · Declined", self.request.label),
        })
    }
}

/// `RowContent`.
#[derive(Clone, Debug, PartialEq)]
pub enum RowContent {
    User(UserMessage),
    Assistant(TextItem),
    Reasoning(TextItem),
    Tool(ToolItem),
    /// A tool's pictures, under its row. `generated` is an image the agent
    /// made (Codex's image generation), shown larger than a screenshot.
    Images {
        item_id: String,
        images: Vec<ImageRef>,
        generated: bool,
    },
    Approval(ApprovalItem),
    Question(QuestionItem),
    Secret(SecretItem),
    Review(DesignReview),
    Plan(Vec<PlanEntry>),
    PlanCard(PlanCard),
    Footer(TurnCompletion),
    /// The asks a finished turn left for Mike, under its footer.
    Asks(AsksCard),
    Note(String),
    /// A failed turn's message, and why it failed when the runner said.
    Error {
        message: String,
        kind: Option<TurnErrorKind>,
    },
    Group(WorkGroup),
    Working(WorkingStatus),
    Background(BackgroundStatus),
    /// "6 min later · Mine the repo finished" before a turn background work
    /// woke.
    Gap(TurnGap),
    /// Review by another lab's ledger, drawn over a finished turn's reply
    /// (derived from the turn's footer, `TurnCompletion.review`). It was on
    /// the done card until 12 Nov 2026; Mike wanted it in the transcript:
    /// "this should just be happening in the background. It doesn't need
    /// to draw my attention."
    LabReview(super::event::LabReview),
}

impl RowContent {
    pub fn kind(&self) -> RowKind {
        match self {
            RowContent::User(_) => RowKind::User,
            RowContent::Assistant(_) => RowKind::Assistant,
            RowContent::Reasoning(_) => RowKind::Reasoning,
            RowContent::Tool(tool) => {
                if tool
                    .call
                    .as_ref()
                    .map(DiffBuilder::is_edit_tool)
                    .unwrap_or(false)
                    || !tool.diffs.is_empty()
                {
                    RowKind::Diff
                } else {
                    RowKind::Tool
                }
            }
            RowContent::Images { .. } => RowKind::Images,
            RowContent::Approval(_) => RowKind::Approval,
            RowContent::Question(_) => RowKind::Question,
            RowContent::Secret(_) => RowKind::Secret,
            RowContent::Review(_) => RowKind::Review,
            RowContent::Plan(_) => RowKind::Plan,
            RowContent::PlanCard(_) => RowKind::PlanCard,
            RowContent::Footer(_) => RowKind::Footer,
            RowContent::Asks(_) => RowKind::Asks,
            RowContent::Note(_) => RowKind::Note,
            RowContent::Error { .. } => RowKind::Error,
            RowContent::Group(_) => RowKind::Group,
            RowContent::Working(_) => RowKind::Working,
            RowContent::Background(_) => RowKind::Background,
            RowContent::Gap(_) => RowKind::Gap,
            RowContent::LabReview(_) => RowKind::LabReview,
        }
    }

    /// The note a thread back from hibernating says so in (`isWakeNote`).
    /// The runner words it (runner/src/runner/hibernation.ts) and it's what
    /// Mike came to the thread to read, so it never folds into the work
    /// above it.
    pub fn is_wake_note(&self) -> bool {
        matches!(self, RowContent::Note(text) if text.starts_with("Woke up"))
    }

    /// The note a thread leaves when its login ran out: it moved to another
    /// one ("Moved to mike@example.org: mike@example.net hit its 5-hour
    /// limit, back at 6:10 pm."), or nothing had room and it's waiting
    /// ("Every login in Claude is out of room. Carrying on at 5:00 am when
    /// mike@example.net is back."). The runner words both
    /// (runner/src/runner/pools.ts, `moveLogin` and `startWait`). It never
    /// folds into the work: a thread that changed login by itself has to say
    /// so, or all there is to see is a red "You've hit your limit" and then
    /// a reply (Mike, 13 Nov 2026: "I keep hitting this but then it carries
    /// on. Is that because it auto picked another provider? If so, it should
    /// tell me"). A move to another folder starts "Moved to" too and still
    /// folds: that one he asked for. "Won't carry on by itself." (his No on
    /// the limit box) stays with them, or the wait note above it would go
    /// on promising a time (Codex's review, 13 Nov).
    pub fn is_login_note(&self) -> bool {
        let RowContent::Note(text) = self else {
            return false;
        };
        let moved = text.starts_with("Moved to ")
            && text.contains(": ")
            && !text.contains("The session carries on there");
        moved
            || text.starts_with("Model changed by the pool on ")
            || is_out_of_text(text)
            || text.contains(" Carrying on at ")
            || text.starts_with("Won't carry on by itself")
    }

    /// The note an early Stop leaves when it keeps Mike's message (and its
    /// pictures) for his next send (`savedMessage`, runner.ts). It's how he
    /// knows his words weren't lost, so like a login note it never folds
    /// into the work: folded, its turn showed nothing at all (the nightly
    /// parity run, 14 Nov 2026). Another Mac gets it marked `login` and
    /// this one `savedMessage`, so the runner's words are what's read.
    pub fn is_saved_message_note(&self) -> bool {
        matches!(self, RowContent::Note(text) if text.starts_with("Your stopped message"))
    }

    /// The note a thread leaves when it's archived, brought back,
    /// hibernated, woken or moved under Hibernating for a schedule, saying
    /// who did it and why (runner/src/place-notes.ts, and the quiet inbox's,
    /// end_turn's and a wait's own lines). They come after the turn, so they
    /// folded into its line of work and never showed: on 25 Nov 2026 a
    /// thread the quiet inbox archived and an agent brought back showed
    /// neither move. Like a login note, they never fold. The runner words
    /// them; these are the starts it uses.
    pub fn is_place_note(&self) -> bool {
        const STARTS: &[&str] = &[
            "Archived",
            "Brought back",
            "Back in the archive",
            "Back in the inbox",
            "Hibernated ",
            "Hibernating until",
            "Not hibernated",
            "Woken ",
            "Moved to Hibernating",
            "Back to waiting ",
            "Back to hibernating ",
        ];
        matches!(self, RowContent::Note(text) if STARTS.iter().any(|s| text.starts_with(s)))
    }

    /// The note a replacement cloud box leaves when its last machine stopped
    /// before saving (`boxLost`, runner/src/runner/new-threads.ts): never folds
    /// into a turn's work, so the warning stays visible in the transcript.
    pub fn is_box_lost_note(&self) -> bool {
        matches!(self, RowContent::Note(text) if text.starts_with("This thread's earlier messages are gone"))
    }

    /// The notes that an email holds the thread back until Mike writes, and
    /// that his message lifted it (`outside`, runner/src/runner/outside.ts):
    /// they say why its agent asks before sending, so they never fold.
    pub fn is_outside_note(&self) -> bool {
        const STARTS: &[&str] = &[
            "An email started this, so",
            "Something from outside started this, so",
            "You've written here, so its agent is back",
            "You switched to Full access, so ",
        ];
        matches!(self, RowContent::Note(text) if STARTS.iter().any(|s| text.starts_with(s)))
    }

    /// A note that never folds into a turn's work: Mike came to the thread
    /// to read it.
    pub fn is_standalone_note(&self) -> bool {
        self.is_wake_note()
            // An agent switch doesn't mean a preceding usage limit was handled.
            || matches!(self, RowContent::Note(text) if text.starts_with("Login changed by ") || text.starts_with("Model changed by "))
            || self.is_login_note()
            || self.is_saved_message_note()
            || self.is_place_note()
            || self.is_box_lost_note()
            || self.is_outside_note()
            || self.is_started_thread_note()
    }

    /// The note a done card's Start it in a new thread leaves
    /// (`threads.carryOn`, runner/src/runner/new-threads.ts): Mike started
    /// that thread from here, so it never folds into the turn's work.
    pub fn is_started_thread_note(&self) -> bool {
        matches!(self, RowContent::Note(text) if text.starts_with(STARTED_NOTE))
    }

    /// The "Hibernating until \"Review: ...\"" note left while waiting on
    /// another lab's review (hibernation.ts `waitOnReview`, lab-review.ts).
    /// Stays visible while still hibernating, then folds into `Worked for …`
    /// once the review wakes the thread.
    pub fn is_review_hibernate_note(&self) -> bool {
        matches!(self, RowContent::Note(text) if text.starts_with("Hibernating until \"Review: "))
    }

    /// The "Woke up...: <who> reviewed the change." / "the review panel
    /// reviewed the change." note emitted when a code review comes back
    /// (hibernation.ts `deliverReview`, `deliverPanel`). Folds into
    /// `Worked for …` when the review round it woke folds too.
    pub fn is_review_wake_note(&self) -> bool {
        matches!(
            self,
            RowContent::Note(text)
                if text.starts_with("Woke up") && (text.ends_with(" reviewed the change.") || text.ends_with("the review ended without a verdict."))
        )
    }

    /// What hovering a note explains, when it names something Mike may not
    /// know: the quiet inbox, which archives threads by itself. Also its
    /// lines from before 25 Nov 2026, which didn't name it ("Archived
    /// quietly: ...", "Brought back by you: you should have been shown
    /// this.").
    pub fn note_tip(&self) -> Option<&'static str> {
        match self {
            RowContent::Note(text)
                if text.contains("Quiet inbox")
                    || text.starts_with("Archived quietly:")
                    || text.ends_with("you should have been shown this.") =>
            {
                Some(QUIET_INBOX_TIP)
            }
            _ => None,
        }
    }
}

/// What Quiet inbox is (Settings > Notifications > Quiet inbox, `quietInbox` in
/// runner.json), for hovering the line it leaves in a thread it archived or
/// that came back. Broken into lines by hand: the tooltip doesn't wrap, and
/// one line ran off the window (Gemini's review, 25 Nov 2026).
pub const QUIET_INBOX_TIP: &str = "When one of your own threads finishes with nothing for you,\n\
Quiet inbox asks a model whether you needed to read the reply,\n\
and if not, archives the thread straight away (Settings > Notifications > Quiet inbox).\n\
If it hid one you wanted, right-click the thread and pick\n\
Should Have Shown Me.";

/// What Mike has put in an ask's own box (its Something else): his words
/// and any pictures he pasted or dropped there.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct AskNote {
    pub text: String,
    pub images: Vec<ImageRef>,
}

impl AskNote {
    pub fn is_empty(&self) -> bool {
        text::trim_ws_nl(&self.text).is_empty() && self.images.is_empty()
    }
}

/// A finished turn's asks (`AsksCard`, docs/protocol/needs-you.md "Needs you"). Only
/// the card of the thread's last finished turn is open.
#[derive(Clone, Debug, PartialEq)]
pub struct AsksCard {
    /// The seq of the turn.completed the asks came with.
    pub seq: i64,
    /// The first turn that asked for this decision, also the draft's key.
    pub source_seq: i64,
    pub asks: Vec<Ask>,
    pub ticked: BTreeSet<i64>,
    pub resolved: BTreeSet<i64>,
    pub is_open: bool,
    /// The option picked on each ask (ask index to option index).
    pub picks: BTreeMap<i64, i64>,
    /// The done card's follow-ups (end_turn's `next`).
    pub next: Vec<String>,
    /// "one" when follow-ups are mutually exclusive directions; None means multi-pick.
    pub next_pick: Option<String>,
    /// Index into `next` of the agent's recommendation when `next_pick` is "one".
    pub next_suggested: Option<usize>,
    pub picked_next: BTreeSet<i64>,
    /// The follow-ups whose "?" is on, by index.
    pub explain_next: BTreeSet<i64>,
    /// The follow-ups started in a new thread (`threads.carryOn`), by
    /// index: the thread each made, read from the note the runner leaves.
    pub started_next: BTreeMap<i64, String>,
    /// What Mike has written and pasted in the boxes under the asks.
    pub notes: BTreeMap<i64, AskNote>,
    /// The done card's loose ends, as the runner checked them: None when
    /// it didn't, empty when nothing's left.
    pub loose_ends: Option<Vec<LooseEnd>>,
    /// The thread's background work while a done card is up (sub-agents,
    /// shell jobs, a result about to be read): the card holds Done and
    /// Archive until it's all over, as the agent's "nothing needed" came
    /// while a land or a build was still going (Ville, 12 Nov).
    pub running: Vec<BackgroundTask>,
}

/// How the note a done card's Start it in a new thread leaves begins:
/// `Started a new thread from a follow-up: "<row>".`, the row cut to 120
/// characters with "..." (runner/src/runner/new-threads.ts).
const STARTED_NOTE: &str = "Started a new thread from a follow-up";

/// Of `rows`, the one the note names: the row its words are, or the only
/// row they start when the runner may have cut them short ("Run the tests..."
/// could be either of two rows, so it names neither).
pub(crate) fn started_note_row<'a>(
    note: &str,
    rows: impl Iterator<Item = (usize, &'a str)>,
) -> Option<usize> {
    let quoted = note
        .strip_prefix(STARTED_NOTE)
        .and_then(|rest| rest.strip_prefix(": \""))
        .and_then(|rest| rest.strip_suffix("\"."))?;
    // One ending in "..." may have been cut, or be a row's own words.
    let Some(start) = quoted.strip_suffix("...").filter(|s| !s.is_empty()) else {
        let mut rows = rows;
        return rows.find(|(_, row)| *row == quoted).map(|(i, _)| i);
    };
    let mut starting = rows.filter(|(_, row)| row.starts_with(start));
    match (starting.next(), starting.next()) {
        (Some((i, _)), None) => Some(i),
        _ => None,
    }
}

impl AsksCard {
    pub fn new(seq: i64, asks: Vec<Ask>) -> AsksCard {
        AsksCard {
            seq,
            source_seq: seq,
            asks,
            ticked: BTreeSet::new(),
            resolved: BTreeSet::new(),
            is_open: true,
            picks: BTreeMap::new(),
            next: Vec::new(),
            next_pick: None,
            next_suggested: None,
            picked_next: BTreeSet::new(),
            explain_next: BTreeSet::new(),
            started_next: BTreeMap::new(),
            notes: BTreeMap::new(),
            loose_ends: None,
            running: Vec::new(),
        }
    }

    /// An open done card with background work still going: it says Still
    /// running, with no Archive, and turns into Done once that's over.
    pub fn still_running(&self) -> bool {
        self.is_done() && self.is_open && !self.running.is_empty()
    }

    pub fn next_pick_one(&self) -> bool {
        self.next_pick.as_deref() == Some("one") && self.next.len() > 1
    }

    pub fn can_answer(&self, index: usize) -> bool {
        index < self.asks.len() && !self.resolved.contains(&(index as i64))
    }

    pub fn active_picks(&self, picks: &BTreeMap<i64, i64>) -> BTreeMap<i64, i64> {
        picks
            .iter()
            .filter(|(index, _)| !self.resolved.contains(index))
            .map(|(&index, &choice)| (index, choice))
            .collect()
    }

    pub fn ticked_count(&self) -> usize {
        (0..self.asks.len() as i64)
            .filter(|i| self.ticked.contains(i))
            .count()
    }

    /// A turn that said it needs nothing gets a card too, with no asks: a
    /// turn that needs Mike only gets a card when it has asks, so no asks
    /// means this.
    pub fn is_done(&self) -> bool {
        self.asks.is_empty()
    }
}

// The rows the model derives rather than reads from events. Their data lives
// here with the other rows; groups.rs works them out (deslop-please's
// module-cycle).

/// A run of work inside one turn folded into one line (`WorkGroup`).
#[derive(Clone, Debug, PartialEq)]
pub struct WorkGroup {
    /// Row ids of the folded items, oldest first.
    pub member_ids: Vec<String>,
    /// "Read 3 files, searched twice, ran 4 commands".
    pub summary: String,
    /// Tool calls in the group that failed.
    pub failed_count: usize,
    pub is_expanded: bool,
    /// The last group of a turn that's still running.
    pub is_live: bool,
    /// While live, what's happening now ("Running npm test"), if anything is.
    pub current_action: Option<String>,
}

/// The view counts the seconds itself, so the row doesn't change as they
/// pass.
#[derive(Clone, Debug, PartialEq)]
pub struct WorkingStatus {
    pub turn_id: String,
    /// When the turn started (seconds since 1970), if the loaded events say.
    pub started_at: Option<f64>,
}

/// The line at the end of a thread whose turn is over but whose CLI still
/// has sub-agents or jobs running in the background (`BackgroundStatus`).
#[derive(Clone, Debug, PartialEq)]
pub struct BackgroundStatus {
    pub tasks: Vec<BackgroundTask>,
}

/// A usage limit's amber note (`note_view::out_of`): "Out of Claude: now on
/// Gemini Neon." or a pinned thread's "Out of Claude: back Thu 2:36 pm.".
/// It always names the model or login on a line of its own.
pub(crate) fn is_out_of_text(text: &str) -> bool {
    let mut lines = text.split('\n').map(str::trim);
    lines
        .next()
        .and_then(|head| head.strip_prefix("Out of "))
        .is_some_and(|head| head.contains(": "))
        && lines.any(|l| l.starts_with("Model: ") || l.starts_with("Login: "))
}

#[cfg(test)]
mod started_note_tests {
    use super::started_note_row;
    use serde_json::{json, Map, Value};

    /// The phones and the website match the notes by the same cases.
    #[test]
    fn a_note_names_its_row_as_the_shared_cases() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../shared/cases/started-rows.json"
        );
        let file: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        for case in file["cases"].as_array().unwrap() {
            let input = &case["input"];
            let next: Vec<&str> = input["next"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row.as_str().unwrap())
                .collect();
            let mut started = Map::new();
            for note in input["notes"].as_array().unwrap() {
                // The model only hands it notes under the open card, with a thread.
                if note["startedThreadId"].is_null()
                    || note["seq"].as_i64() <= input["card"].as_i64()
                {
                    continue;
                }
                let text = note["text"].as_str().unwrap();
                if let Some(i) = started_note_row(text, next.iter().copied().enumerate()) {
                    started.insert(i.to_string(), json!(note["startedThreadId"]));
                }
            }
            assert_eq!(Value::Object(started), case["expect"], "{}", case["name"]);
        }
    }
}
