// Asking for a thread in Open Anything (
// docs/protocol/threads.md, "Asking for a thread"). Mike typed `footage` to
// find a running thread called "Upload SF office takes to Bruce", got eight
// other threads, and started a new thread to ask where it was (10 Dec 2026).
// So ⌘K can be told what a thread is about in a sentence, and the runner's
// small model (the librarian's) says which thread that is, in about two
// seconds. A name he's sure of opens exactly as before, with no model call.
//
// What's here has no window in it: whether what's typed needs the librarian
// (`need`), what its group in the box reads as it goes from offered to
// looking to answered (`Asking`), and where the pick goes when the answer
// comes. gpui/src/open_anything.rs holds the pause, the request and the
// drawing.
use crate::inbox::fold;
use crate::open_anything::{
    flat, picked, score, thread_key, Catalog, Group, Item, Kind, Target, FOUND_MARK,
};
use serde_json::Value;

/// Fewer characters than this are a name being typed, never a description.
pub const MIN_CHARS: usize = 4;
/// How long typing has to pause before a sentence is asked by itself.
pub const PAUSE_MS: u64 = 700;
/// The most of what's typed that `ask.threads` takes.
pub const MAX_TEXT: usize = 500;
/// The most threads an answer shows.
pub const HITS_SHOWN: usize = 3;
/// The group's heading, always the box's last.
pub const GROUP: &str = Kind::Ask.group();
/// The key of the librarian's own row, offered or looking.
pub const ASK_KEY: &str = "ask";
/// On the right of the offered row: the key that asks.
pub const ASK_WITH: &str = "⇥";
pub const OFFER: &str = "Ask the librarian";
pub const LOOKING: &str = "Looking…";
pub const NOTHING: &str = "No thread like that";
/// A title scoring this or more for what's typed is a strong hit: it
/// starts with the words, or has them at the start of a word or inside
/// one. Under it are letters in order, the last reply and the librarian's
/// search words.
const STRONG: i32 = 500;

/// Whether what's typed needs the librarian.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Need {
    /// A name: nothing of the librarian's shows.
    No,
    /// The box found things, so the librarian is one quiet row to ask with.
    Offer,
    /// A description: asked by itself once typing pauses.
    Auto,
}

/// What `text` needs, given what the box found for it (`Catalog::groups`,
/// without the librarian's own group).
pub fn need(text: &str, groups: &[Group]) -> Need {
    let text = text.trim();
    if text.chars().count() < MIN_CHARS {
        return Need::No;
    }
    // Named for what's typed: Return opens it, as it always has.
    if picked(groups, None).is_some_and(|i| i.named > 0) {
        return Need::No;
    }
    let items = flat(groups);
    let q = fold(text);
    let strong = items.iter().any(|i| {
        let title = fold(&i.title);
        (i.kind == Kind::Thread && crate::open_anything::has_whole_words(&q, &title))
            || score(&q, &title).is_some_and(|s| s >= STRONG)
    });
    let sentence = text.split_whitespace().count() >= 3;
    if !strong && (sentence || items.is_empty()) {
        Need::Auto
    } else {
        Need::Offer
    }
}

/// What's sent as `ask.threads`' text: what's typed, kept to its limit.
pub fn question(text: &str) -> String {
    text.trim().chars().take(MAX_TEXT).collect()
}

/// One thread the librarian says the words describe (`AskHit`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hit {
    pub thread_id: String,
    /// The model would bet on this one; false is a maybe.
    pub sure: bool,
    /// The librarian's line on where the thread is up to.
    pub brief: Option<String>,
}

impl Hit {
    /// A hit as the runner sends it. One without an id is left out, and one
    /// that doesn't say it's sure is a maybe.
    pub fn decode(v: &Value) -> Option<Self> {
        let thread_id = v["threadId"].as_str().map(str::trim)?;
        if thread_id.is_empty() {
            return None;
        }
        // One line, whatever it came as.
        let brief = v["brief"]
            .as_str()
            .map(|b| b.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|b| !b.is_empty());
        Some(Self {
            thread_id: thread_id.to_owned(),
            sure: v["sure"].as_bool() == Some(true),
            brief,
        })
    }
}

/// What `ask.threads` (or `ask.warm`) came back with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Answer {
    /// Best first; none when nothing fits.
    Hits(Vec<Hit>),
    /// The runner has no model to ask, or is from before this or from
    /// when it was an experiment that was off (`off`): nothing of the
    /// librarian's shows.
    Off,
}

pub fn decode(v: &Value) -> Answer {
    if v.get("off").is_some_and(|o| !o.is_null()) {
        return Answer::Off;
    }
    Answer::Hits(
        v["hits"]
            .as_array()
            .map(|a| a.iter().filter_map(Hit::decode).collect())
            .unwrap_or_default(),
    )
}

/// Where the librarian's group is up to for what's typed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum State {
    /// Nothing shows.
    #[default]
    Quiet,
    /// "Ask the librarian", with Tab on the right.
    Offer,
    /// A sentence, waiting for typing to pause: "Looking…" already.
    Pausing,
    /// Asked. `armed` once Return was pressed on the row: an answer the
    /// librarian is sure of opens by itself.
    Looking { armed: bool },
    /// The answer, best first. None it knows of reads "No thread like that".
    Found(Vec<Hit>),
    /// Why the runner couldn't answer.
    Failed(String),
}

/// What the box has to start after a step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Start {
    Nothing,
    /// The pause, then `Asking::paused`.
    Pause,
    /// `ask.threads`, now.
    Ask,
}

/// What an answer did.
#[derive(Clone, Debug, PartialEq)]
pub enum Arrived {
    /// For words since changed, or nobody was waiting for it: dropped.
    Stale,
    /// The runner has it off: the group goes, and stays gone.
    Off,
    /// The group reads the answer now. `open` is the thread to open
    /// straight away: Return was pressed while it looked, and the first
    /// hit is one the librarian is sure of.
    Shown { open: Option<Item> },
}

/// The librarian's side of the box, for the words it was last matched to.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Asking {
    /// The runner said it can't be asked: nothing ever shows.
    off: bool,
    /// The trimmed words `state` is for.
    text: String,
    state: State,
    /// The words changed and the box's own matches for them aren't in yet:
    /// the group still shows what it did, but nothing in it is for them.
    held: bool,
}

impl Asking {
    pub fn new(on: bool) -> Self {
        Self {
            off: !on,
            ..Self::default()
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn on(&self) -> bool {
        !self.off
    }

    /// Whether the row reads "Looking…".
    pub fn looking(&self) -> bool {
        matches!(self.state, State::Pausing | State::Looking { .. })
    }

    /// The words changed: the wait is over, and an answer on its way is for
    /// the words before. The group stays as it reads until the box's own
    /// matches for the new words are in (`matched`), as the box's own rows
    /// do: taken away meanwhile, it blinked on every letter of a sentence.
    pub fn typed(&mut self) {
        self.text.clear();
        self.held = true;
    }

    /// Whether the group is still the words' before (`typed`), and
    /// `matched` has to say what these need before a key is acted on.
    pub fn held(&self) -> bool {
        self.held
    }

    /// The runner has it off (`Answer::Off`, or it doesn't know the method).
    pub fn turn_off(&mut self) {
        self.off = true;
        self.text.clear();
        self.state = State::Quiet;
        self.held = false;
    }

    /// The box's own matches for `text` are in. Asked or answered already
    /// for these words, it stays as it is: the list is made again while the
    /// app changes under the box.
    pub fn matched(&mut self, text: &str, groups: &[Group]) -> Start {
        let text = text.trim();
        if self.off {
            return Start::Nothing;
        }
        // Held, the state is the words' before, whatever these are.
        let same = !self.held && text == self.text;
        self.held = false;
        if same && !matches!(self.state, State::Quiet | State::Offer) {
            return Start::Nothing;
        }
        self.text = text.to_owned();
        self.state = match need(text, groups) {
            Need::No => State::Quiet,
            Need::Offer => State::Offer,
            Need::Auto => State::Pausing,
        };
        if self.state == State::Pausing {
            Start::Pause
        } else {
            Start::Nothing
        }
    }

    /// The pause after `text` is over: true when it's still what's wanted,
    /// and the question goes now.
    pub fn paused(&mut self, text: &str) -> bool {
        if self.held || self.state != State::Pausing || text.trim() != self.text {
            return false;
        }
        self.state = State::Looking { armed: false };
        true
    }

    /// Tab, or a click on the row: asks now. None when there's no row to
    /// ask with, and the key is the box's own as before.
    pub fn tab(&mut self) -> Option<Start> {
        match self.state {
            State::Quiet => None,
            // The row is the words' before: nothing to ask with yet.
            _ if self.held => Some(Start::Nothing),
            State::Offer | State::Pausing => {
                self.state = State::Looking { armed: false };
                Some(Start::Ask)
            }
            _ => Some(Start::Nothing),
        }
    }

    /// Return on the box's pick. None when the pick isn't the librarian's
    /// row, and Return opens it as it always has. On the offered row it
    /// asks; on a sentence still pausing it asks at once; and while it's
    /// looking it arms, so an answer the librarian is sure of opens.
    pub fn enter(&mut self, pick: Option<&Item>) -> Option<Start> {
        if pick.is_none_or(|i| i.target != Target::Ask) {
            return None;
        }
        Some(match self.state {
            _ if self.held => Start::Nothing,
            State::Offer => {
                self.state = State::Looking { armed: false };
                Start::Ask
            }
            State::Pausing => {
                self.state = State::Looking { armed: true };
                Start::Ask
            }
            State::Looking { .. } => {
                self.state = State::Looking { armed: true };
                Start::Nothing
            }
            _ => Start::Nothing,
        })
    }

    /// The runner's answer to the question asked for `text`, or why it
    /// couldn't answer.
    pub fn answered(
        &mut self,
        text: &str,
        answer: Result<Answer, String>,
        catalog: &Catalog,
    ) -> Arrived {
        let State::Looking { armed } = self.state else {
            return Arrived::Stale;
        };
        if self.held || text.trim() != self.text {
            return Arrived::Stale;
        }
        match answer {
            Ok(Answer::Off) => {
                self.turn_off();
                Arrived::Off
            }
            Ok(Answer::Hits(hits)) => {
                // Only the first, and only when the librarian would bet on
                // it: a maybe waits for the user to pick it.
                let open = hits
                    .first()
                    .filter(|h| armed && h.sure)
                    .and_then(|h| found_item(h, catalog));
                self.state = State::Found(hits);
                Arrived::Shown { open }
            }
            Err(why) => {
                self.state = State::Failed(why);
                Arrived::Shown { open: None }
            }
        }
    }

    /// The librarian's group as the box lists it, or None when nothing shows.
    pub fn group(&self, catalog: &Catalog) -> Option<Group> {
        let (items, note) = match &self.state {
            State::Quiet => return None,
            State::Offer => (vec![ask_row(OFFER, ASK_WITH)], None),
            State::Pausing | State::Looking { .. } => (vec![ask_row(LOOKING, "")], None),
            State::Found(hits) => {
                let mut items: Vec<Item> = Vec::new();
                for item in hits.iter().filter_map(|h| found_item(h, catalog)) {
                    if items.len() < HITS_SHOWN && !items.iter().any(|i| i.key == item.key) {
                        items.push(item);
                    }
                }
                let note = items.is_empty().then(|| NOTHING.to_owned());
                (items, note)
            }
            State::Failed(why) => (Vec::new(), Some(why.clone())),
        };
        Some(Group {
            title: GROUP,
            items,
            note,
        })
    }
}

fn ask_row(title: &str, detail: &str) -> Item {
    Item {
        key: ASK_KEY.to_owned(),
        kind: Kind::Ask,
        title: title.to_owned(),
        detail: detail.to_owned(),
        badge: None,
        symbol: "sparkle",
        target: Target::Ask,
        named: 0,
        brief: None,
        maybe: false,
        byline: None,
    }
}

/// A hit as the box lists it: the thread's own entry (its title, and on the
/// right what a thread always has there) with the librarian's line under
/// it. One something else started keeps that symbol (`Item::byline`), as
/// the heading says whose rows these are. None for a thread the app doesn't
/// have, which is left out.
fn found_item(hit: &Hit, catalog: &Catalog) -> Option<Item> {
    let item = catalog.find(&thread_key(&hit.thread_id))?;
    Some(Item {
        key: format!("{FOUND_MARK}{}", item.key),
        symbol: "sparkle",
        named: 0,
        brief: hit.brief.clone(),
        maybe: !hit.sure,
        ..item
    })
}

/// Everything the box lists: its own groups, then the librarian's, always
/// last, so nothing of the box's own moves when it comes or changes.
pub fn listed(own: &[Group], librarian: Option<Group>) -> Vec<Group> {
    own.iter().cloned().chain(librarian).collect()
}

/// The pick's key once an answer is in. With one of the box's own entries
/// picked it stays where it was. With the Looking row picked, the first
/// thread found is the pick, or with none found the box's own first.
pub fn pick_after(before: &[Group], selected: Option<&str>, after: &[Group]) -> Option<String> {
    if picked(before, selected).is_none_or(|i| i.key != ASK_KEY) {
        return selected.map(str::to_owned);
    }
    after
        .last()
        .filter(|g| g.title == GROUP)
        .and_then(|g| g.items.first())
        .map(|i| i.key.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::ThreadSummary;
    use crate::open_anything::{Page, PageEntry};
    use chrono::Utc;
    use serde_json::json;

    fn thread(id: &str, title: &str, minutes_ago: i64) -> ThreadSummary {
        let at = Utc::now() - chrono::Duration::minutes(minutes_ago);
        serde_json::from_value(json!({ "id": id, "title": title, "cwd": "/w/misc", "status": "idle", "lastActivityAt": at.to_rfc3339() })).unwrap()
    }

    fn pages() -> Vec<PageEntry> {
        vec![
            PageEntry {
                page: Page::Inbox,
                title: "Inbox".into(),
                shortcut: Some("⌘1".into()),
            },
            PageEntry {
                page: Page::Usage,
                title: "Usage".into(),
                shortcut: None,
            },
        ]
    }

    /// Mike's own case: the thread he wanted, and what `footage` found.
    fn catalog() -> Catalog {
        let mut upload = thread("up", "Upload SF office takes to Bruce", 3);
        upload.status = "running".into();
        let mut find = thread("find", "Find the footage upload job", 1);
        find.preview = "Looking through the running threads for it".into();
        let mut slack = thread("slack", "Check Slack for Liz's footage", 60 * 24 * 30);
        slack.archived_at = Some(Utc::now().to_rfc3339());
        let mut poster = thread("poster", "Make a poster for the meetup", 10);
        poster.keywords = Some("check the usage rights on the photos".into());
        Catalog::new(
            [&upload, &find, &slack, &poster],
            &[],
            pages(),
            &[],
            &Utc::now(),
        )
    }

    const SENTENCE: &str = "the thread uploading the footage from filming today";

    fn need_for(c: &Catalog, text: &str) -> Need {
        need(text, &c.groups(text, &[]))
    }

    fn hit(id: &str, sure: bool, brief: Option<&str>) -> Hit {
        Hit {
            thread_id: id.into(),
            sure,
            brief: brief.map(str::to_owned),
        }
    }

    /// The box as the app keeps it: its own groups for `text`, then the
    /// librarian's.
    fn box_for(c: &Catalog, a: &Asking, text: &str) -> Vec<Group> {
        listed(&c.groups(text, &[]), a.group(c))
    }

    fn lines(g: &Group) -> Vec<String> {
        g.items
            .iter()
            .map(|i| format!("{} | {}", i.title, i.detail))
            .collect()
    }

    #[test]
    fn a_name_needs_no_librarian() {
        let c = catalog();
        assert_eq!(need_for(&c, "usage"), Need::No, "a page named for it");
        assert_eq!(need_for(&c, "inbox"), Need::No);
        assert_eq!(need_for(&c, "inb"), Need::No, "too short to be anything");
        assert_eq!(
            need_for(&c, "upload sf office"),
            Need::No,
            "the start of a thread's title"
        );
        assert_eq!(
            need_for(&c, "foo"),
            Need::No,
            "three letters, even of nothing"
        );
        assert_eq!(need_for(&c, ""), Need::No);
    }

    #[test]
    fn hits_that_arent_named_for_it_offer_the_librarian() {
        let top = thread("top", "New footage", 1);
        let lower = thread("lower", "Footage upload plan", 10);
        let both = Catalog::new([&top, &lower], &[], vec![], &[], &Utc::now());
        assert_eq!(need_for(&both, "footage"), Need::Offer);
        let long = thread(
            "l",
            &format!("Preview the bus, then review the bus {}", "x".repeat(120)),
            1,
        );
        let catalog_with_long_title = Catalog::new([&long], &[], vec![], &[], &Utc::now());
        assert_eq!(
            need_for(&catalog_with_long_title, "review the bus"),
            Need::Offer
        );
        let c = catalog();
        // Mike's `footage`: two threads have the word, neither starts with it.
        assert_eq!(need_for(&c, "footage"), Need::Offer);
        assert_eq!(
            need_for(&c, "the footage upload"),
            Need::Offer,
            "three words, but a title has them"
        );
        assert_eq!(
            need_for(&c, "usage rights"),
            Need::Offer,
            "found by its search words alone, and not a sentence"
        );
    }

    #[test]
    fn a_sentence_or_words_nothing_has_are_asked_by_themselves() {
        let c = catalog();
        assert!(c.groups(SENTENCE, &[]).is_empty());
        assert_eq!(need_for(&c, SENTENCE), Need::Auto);
        assert_eq!(
            need_for(&c, "usage rights on"),
            Need::Auto,
            "three words that only a thread's search words have"
        );
        assert_eq!(
            need_for(&c, "zzzz"),
            Need::Auto,
            "one word nothing matched at all"
        );
    }

    #[test]
    fn an_offer_is_one_last_row_and_tab_or_return_on_it_asks() {
        let c = catalog();
        let mut a = Asking::new(true);
        assert_eq!(
            a.matched("footage", &c.groups("footage", &[])),
            Start::Nothing
        );
        let groups = box_for(&c, &a, "footage");
        assert_eq!(
            groups.iter().map(|g| g.title).collect::<Vec<_>>(),
            ["Threads", "Librarian"]
        );
        assert_eq!(lines(&groups[1]), ["Ask the librarian | ⇥"]);
        assert_eq!(
            picked(&groups, None).unwrap().title,
            "Find the footage upload job",
            "the pick is the box's own, as before"
        );
        // Return on the box's own pick is the box's.
        assert_eq!(a.enter(picked(&groups, None)), None);
        assert_eq!(a.state(), &State::Offer);
        // The arrows reach the row, and Return on it asks without arming.
        let row = picked(&groups, Some(ASK_KEY)).unwrap().clone();
        assert_eq!(row.target, Target::Ask);
        assert_eq!(a.enter(Some(&row)), Some(Start::Ask));
        assert_eq!(a.state(), &State::Looking { armed: false });
        assert_eq!(lines(&a.group(&c).unwrap()), ["Looking… | "]);
        // Tab does the same from the offer.
        let mut b = Asking::new(true);
        b.matched("footage", &c.groups("footage", &[]));
        assert_eq!(b.tab(), Some(Start::Ask));
        assert_eq!(b.state(), &State::Looking { armed: false });
        assert_eq!(
            b.tab(),
            Some(Start::Nothing),
            "asked already: Tab is still taken"
        );
    }

    #[test]
    fn tab_is_the_boxs_own_while_nothing_of_the_librarians_shows() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched("usage", &c.groups("usage", &[]));
        assert_eq!(a.group(&c), None);
        assert_eq!(a.tab(), None);
    }

    #[test]
    fn a_sentence_reads_looking_from_the_start_and_is_asked_after_the_pause() {
        let c = catalog();
        let mut a = Asking::new(true);
        assert_eq!(a.matched(SENTENCE, &[]), Start::Pause);
        let groups = box_for(&c, &a, SENTENCE);
        assert_eq!(groups.len(), 1);
        assert_eq!(lines(&groups[0]), ["Looking… | "]);
        assert_eq!(picked(&groups, None).unwrap().key, ASK_KEY, "the only row");
        assert!(a.looking());
        // The same words matched again (the app changed) don't start again.
        assert_eq!(a.matched(SENTENCE, &[]), Start::Nothing);
        assert!(!a.paused("something else"), "a pause for other words");
        assert!(a.paused(SENTENCE));
        assert_eq!(a.state(), &State::Looking { armed: false });
        assert!(!a.paused(SENTENCE), "only once");
    }

    #[test]
    fn return_before_the_pause_is_over_asks_at_once_and_arms() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        let groups = box_for(&c, &a, SENTENCE);
        assert_eq!(a.enter(picked(&groups, None)), Some(Start::Ask));
        assert_eq!(a.state(), &State::Looking { armed: true });
        assert!(!a.paused(SENTENCE), "the pause it replaced asks nothing");
    }

    #[test]
    fn the_answer_lists_up_to_three_threads_the_app_has_with_their_briefs() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        let before = box_for(&c, &a, SENTENCE);
        let brief = "Eight takes checked and archived on Bruce.";
        let answer = Answer::Hits(vec![
            hit("up", true, Some(brief)),
            hit("gone", true, None),
            hit("find", false, None),
            hit("up", false, None),
            hit("slack", false, None),
            hit("poster", false, None),
        ]);
        assert_eq!(
            a.answered(SENTENCE, Ok(answer), &c),
            Arrived::Shown { open: None },
            "nobody pressed Return: it waits"
        );
        let after = box_for(&c, &a, SENTENCE);
        let found = after.last().unwrap();
        assert_eq!(found.title, GROUP);
        assert_eq!(
            found
                .items
                .iter()
                .map(|i| i.title.as_str())
                .collect::<Vec<_>>(),
            [
                "Upload SF office takes to Bruce",
                "Find the footage upload job",
                "Check Slack for Liz's footage"
            ],
            "one the app hasn't got is left out, a repeat too, and three at most"
        );
        assert_eq!(found.note, None);
        let first = &found.items[0];
        assert_eq!(
            first.detail, "running",
            "what a thread row has on the right"
        );
        assert_eq!(first.brief.as_deref(), Some(brief));
        assert!(!first.maybe);
        assert_eq!(first.target, Target::Thread("up".into()));
        assert_eq!(
            first.kept_key(),
            thread_key("up"),
            "Recent keeps the thread"
        );
        assert!(first.found());
        assert!(found.items[1].maybe, "not sure: drawn dimmer");
        assert!(found.items[2].detail.starts_with("archived · "));
        // The Looking row was the pick, so the first thread is now.
        assert_eq!(pick_after(&before, None, &after), Some(first.key.clone()));
    }

    #[test]
    fn the_same_thread_can_be_under_threads_and_the_librarian() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched("footage", &c.groups("footage", &[]));
        a.tab();
        let before = box_for(&c, &a, "footage");
        a.answered(
            "footage",
            Ok(Answer::Hits(vec![hit("find", true, None)])),
            &c,
        );
        let after = box_for(&c, &a, "footage");
        assert_eq!(after.len(), 2);
        assert_eq!(after[0], before[0], "the box's own rows are as they were");
        let keys: Vec<&str> = flat(&after).iter().map(|i| i.key.as_str()).collect();
        assert_eq!(keys[0], thread_key("find"));
        assert_eq!(
            *keys.last().unwrap(),
            format!("{FOUND_MARK}{}", thread_key("find"))
        );
    }

    #[test]
    fn an_answer_never_moves_the_pick_off_one_of_the_boxs_own_rows() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched("footage", &c.groups("footage", &[]));
        a.tab();
        let before = box_for(&c, &a, "footage");
        a.answered("footage", Ok(Answer::Hits(vec![hit("up", true, None)])), &c);
        let after = box_for(&c, &a, "footage");
        // The first of its own, picked by default.
        assert_eq!(pick_after(&before, None, &after), None);
        assert_eq!(
            picked(&after, None).unwrap().title,
            "Find the footage upload job"
        );
        // One the arrows went to.
        let slack = thread_key("slack");
        assert_eq!(
            pick_after(&before, Some(slack.as_str()), &after),
            Some(slack.clone())
        );
        // Tab moved the pick to the row: the thread found takes it.
        assert_eq!(
            pick_after(&before, Some(ASK_KEY), &after),
            Some(format!("{FOUND_MARK}{}", thread_key("up")))
        );
    }

    #[test]
    fn return_while_looking_opens_a_sure_first_answer_and_only_that() {
        let c = catalog();
        let looking = || {
            let mut a = Asking::new(true);
            a.matched(SENTENCE, &[]);
            a.paused(SENTENCE);
            let groups = box_for(&c, &a, SENTENCE);
            assert_eq!(a.enter(picked(&groups, None)), Some(Start::Nothing));
            assert_eq!(a.state(), &State::Looking { armed: true });
            a
        };
        let mut a = looking();
        let Arrived::Shown { open: Some(open) } = a.answered(
            SENTENCE,
            Ok(Answer::Hits(vec![
                hit("up", true, None),
                hit("find", false, None),
            ])),
            &c,
        ) else {
            panic!("a sure first answer opens");
        };
        assert_eq!(open.target, Target::Thread("up".into()));
        // A maybe first: its rows show and wait, even with a sure one after.
        let mut a = looking();
        assert_eq!(
            a.answered(
                SENTENCE,
                Ok(Answer::Hits(vec![
                    hit("find", false, None),
                    hit("up", true, None)
                ])),
                &c,
            ),
            Arrived::Shown { open: None }
        );
        assert_eq!(a.group(&c).unwrap().items.len(), 2);
        // A sure one the app hasn't got opens nothing.
        let mut a = looking();
        assert_eq!(
            a.answered(
                SENTENCE,
                Ok(Answer::Hits(vec![hit("gone", true, None)])),
                &c
            ),
            Arrived::Shown { open: None }
        );
    }

    #[test]
    fn nothing_found_and_an_error_are_one_line_that_cant_be_picked() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        let before = box_for(&c, &a, SENTENCE);
        a.answered(SENTENCE, Ok(Answer::Hits(vec![])), &c);
        let after = box_for(&c, &a, SENTENCE);
        assert_eq!(after.len(), 1);
        assert!(after[0].items.is_empty());
        assert_eq!(after[0].note.as_deref(), Some("No thread like that"));
        assert_eq!(picked(&after, None), None);
        assert_eq!(pick_after(&before, Some(ASK_KEY), &after), None);
        // Only threads the app hasn't got is the same as none.
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        a.answered(
            SENTENCE,
            Ok(Answer::Hits(vec![hit("gone", true, None)])),
            &c,
        );
        assert_eq!(a.group(&c).unwrap().note.as_deref(), Some(NOTHING));
        // The runner's own words when it couldn't answer.
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        let why = "The librarian's model took too long to answer.";
        assert_eq!(
            a.answered(SENTENCE, Err(why.into()), &c),
            Arrived::Shown { open: None }
        );
        let group = a.group(&c).unwrap();
        assert!(group.items.is_empty());
        assert_eq!(group.note.as_deref(), Some(why));
    }

    #[test]
    fn an_answer_for_words_since_changed_is_dropped() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        // Typing drops the question, though its row stays up meanwhile.
        a.typed();
        let sure = || Ok(Answer::Hits(vec![hit("up", true, None)]));
        assert_eq!(a.answered(SENTENCE, sure(), &c), Arrived::Stale);
        // The rules run again for the new words.
        let longer = format!("{SENTENCE} please");
        assert_eq!(a.matched(&longer, &[]), Start::Pause);
        assert_eq!(
            a.answered(SENTENCE, sure(), &c),
            Arrived::Stale,
            "still pausing"
        );
        a.paused(&longer);
        assert_eq!(
            a.answered(SENTENCE, sure(), &c),
            Arrived::Stale,
            "the old words'"
        );
        assert_eq!(a.state(), &State::Looking { armed: false });
        assert_eq!(
            a.answered(&longer, sure(), &c),
            Arrived::Shown { open: None }
        );
        // A second answer for the same words has nobody waiting for it.
        assert_eq!(
            a.answered(&longer, Ok(Answer::Hits(vec![])), &c),
            Arrived::Stale
        );
        assert_eq!(a.group(&c).unwrap().items.len(), 1);
        // And once answered, the same words matched again keep the answer.
        assert_eq!(a.matched(&longer, &[]), Start::Nothing);
        assert!(matches!(a.state(), State::Found(_)));
    }

    /// Mike's recording: every letter of a sentence took the Looking row
    /// away for a frame, and the box said "Nothing by that name" under it.
    #[test]
    fn typing_keeps_the_group_until_the_new_words_are_matched() {
        let c = catalog();
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        let looking = a.group(&c);
        assert_eq!(looking.as_ref().unwrap().items[0].title, LOOKING);
        // A letter: the row is still there, and still reads Looking.
        a.typed();
        assert!(a.held());
        assert_eq!(a.group(&c), looking);
        assert!(a.looking());
        // It isn't for these words, though: the pause before is over, and
        // Tab and Return on it wait for the matches.
        assert!(!a.paused(SENTENCE));
        assert_eq!(a.tab(), Some(Start::Nothing));
        assert_eq!(
            a.enter(a.group(&c).unwrap().items.first()),
            Some(Start::Nothing)
        );
        assert_eq!(a.state(), &State::Pausing);
        // The matches for the new words start the pause again.
        let longer = format!("{SENTENCE} please");
        assert_eq!(a.matched(&longer, &[]), Start::Pause);
        assert!(!a.held());
        assert_eq!(a.group(&c), looking);

        // An answer stays up the same way, until the new words say
        // what they need: here a name, so it goes.
        a.paused(&longer);
        a.answered(&longer, Ok(Answer::Hits(vec![hit("up", true, None)])), &c);
        let found = a.group(&c);
        a.typed();
        assert_eq!(a.group(&c), found);
        assert_eq!(a.matched("usage", &c.groups("usage", &[])), Start::Nothing);
        assert_eq!(a.group(&c), None);

        // A letter typed and taken out again leaves the same words: the
        // question was dropped with the letter, so it's asked again.
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        a.typed();
        a.typed();
        assert_eq!(a.matched(SENTENCE, &[]), Start::Pause);
        assert_eq!(a.state(), &State::Pausing);
    }

    #[test]
    fn a_found_thread_something_else_started_keeps_that_mark() {
        let mine = thread("up", "Upload SF office takes to Bruce", 3);
        let mut daily = thread("liz", "Databased: new footage from Liz", 60);
        daily.started_by = Some(json!({ "kind": "schedule", "label": "Schedule" }));
        let c = Catalog::new([&mine, &daily], &[], pages(), &[], &Utc::now());
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        let hits = vec![hit("up", true, None), hit("liz", false, None)];
        a.answered(SENTENCE, Ok(Answer::Hits(hits)), &c);
        let group = a.group(&c).unwrap();
        // His own keeps the librarian's sparkle; the schedule's has its clock.
        assert_eq!(group.items[0].byline, None);
        assert_eq!(group.items[0].symbol, "sparkle");
        let by = group.items[1].byline.as_ref().unwrap();
        assert_eq!(
            (by.symbol.as_str(), by.tip.as_str()),
            ("clock", "Started by Schedule")
        );
    }

    #[test]
    fn off_shows_nothing_whatever_is_typed() {
        let c = catalog();
        let mut a = Asking::new(false);
        assert_eq!(a.matched(SENTENCE, &[]), Start::Nothing);
        assert_eq!(a.group(&c), None);
        assert_eq!(a.tab(), None);
        assert_eq!(box_for(&c, &a, "footage").len(), 1, "the box's own alone");
        // The runner saying so mid-question takes the group away for good.
        let mut a = Asking::new(true);
        a.matched(SENTENCE, &[]);
        a.paused(SENTENCE);
        assert_eq!(a.answered(SENTENCE, Ok(Answer::Off), &c), Arrived::Off);
        assert!(!a.on());
        assert_eq!(a.group(&c), None);
        assert_eq!(a.matched(SENTENCE, &[]), Start::Nothing);
        assert_eq!(a.group(&c), None);
    }

    #[test]
    fn the_runners_answers_are_read_leniently() {
        assert_eq!(
            decode(&json!({ "hits": [], "off": "experiment" })),
            Answer::Off
        );
        assert_eq!(decode(&json!({ "off": "no_model" })), Answer::Off);
        assert_eq!(decode(&json!({})), Answer::Hits(vec![]));
        assert_eq!(
            decode(&json!({ "hits": [
                { "threadId": "a", "sure": true, "brief": "  Waiting on\n you.  ", "later": 1 },
                { "threadId": "b" },
                { "sure": true },
                { "threadId": "c", "sure": false, "brief": "  " },
            ] })),
            Answer::Hits(vec![
                hit("a", true, Some("Waiting on you.")),
                hit("b", false, None),
                hit("c", false, None),
            ])
        );
    }

    #[test]
    fn the_question_is_whats_typed_kept_to_the_runners_limit() {
        assert_eq!(question("  the footage one  "), "the footage one");
        assert_eq!(question(&"é".repeat(600)).chars().count(), MAX_TEXT);
    }
}
