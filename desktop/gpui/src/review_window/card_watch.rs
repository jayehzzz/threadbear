// A review's live pages, kept within a budget the app holds (Codex Security
// finding 248). The pane's pages run as soon as they're shown, with no Run
// to press (Mike likes things to respond at once), all in the one web view,
// whose web content process they share with the pane's own page. So the app
// watches that process from outside, where no page can reach:
//
// - It asks the pane's page every second which cards are running. A page
//   stuck in a loop freezes the whole pane, so when an ask goes unanswered
//   for `DEADLINE` while its processes or the graphics chip are busy (one
//   suspended or napping isn't), or for `STUCK_TICKS` in sight whatever
//   it's doing, the pane has frozen. So has one held up, while they're
//   busy, more than `LAG_BUDGET` in all in any `CPU_WINDOW` (a page that
//   loops or waits for a while at a time, yielding in between): in sight by
//   the page's own beat between asks (a 50 ms timer in a world no page
//   reaches, counting each time it's over 25 ms late), else by how long the
//   answers took (out of sight WebKit holds a page's timers back, or
//   suspends it). The first time in a review that's only a warning: the
//   pane is loaded again with nothing held, as heavy pages loading over and
//   over can add up to it too.
// - It reads the processor time and memory of the processes the pages make
//   work each second (their web content process, WebKit's GPU process for
//   what they draw, its networking process for their Blobs' bytes): more
//   than `CPU_BUDGET` of processor time in any `CPU_WINDOW`, or a footprint
//   over `MEMORY_BUDGET`, together, is too much (workers burn time without
//   freezing it). The GPU process's graphics chip time is read too, but
//   only to tell a page waiting on the chip is working (`GPU_STEP`).
// - WebKit ending the process (a crash, or its own limits) counts too in
//   sight. Out of sight it counts only while cards were running: WebKit's
//   own limits, or, as the Mac may end it to free memory (which WebKit
//   calls a crash), a crash only if the process was big; else it's loaded
//   again when it's back. One the app asked for never counts.
// - If the process can't be read for `BLIND_AFTER` ticks in a row (WebKit
//   changed, say), none of the pages run until it can.
//
// Any of them stops the process (html_canvas.rs kills it, and once it has
// ended loads the pane again), and the cards to blame show as their stills
// from then on, with a line saying why. A first unanswered ask is laid on
// the cards whose page loaded since the pane last answered (one stuck as it
// loads), else on those running then; anything else, and any freeze after
// the first, on every card that ran within the window. After `NO_LIVE_AFTER`
// stops none of the review's pages run, after `SESSION_NO_LIVE_AFTER` of
// pages in all the app's reviews none of theirs, and after `GIVE_UP_AFTER`
// the pane gives up its web view for the app's own drawing of the review.
// No page's script can see any of this, or make another page look to blame:
// a card is served only from its own address, which only it can ask for.
#![cfg(target_os = "macos")]

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

/// How often the pane's page is asked, and the process read.
pub(super) const PING_EVERY: Duration = Duration::from_secs(1);
/// How long the pane may go without answering while busy.
pub(super) const DEADLINE: Duration = Duration::from_secs(5);
/// The ticks the pane may go without answering in sight, busy or not.
pub(super) const STUCK_TICKS: u32 = 20;
/// The ticks an unanswered ask must outlast as well: a stall of the app's
/// own main thread holds up the answer and the ticks alike.
const MIN_TICKS: u32 = 3;
/// The share of one core the process must have used while not answering
/// for it to have frozen (a suspended or napping one uses none; a stuck one
/// gets at least this much even on a Mac busy with other work).
const BUSY_SHARE: f64 = 0.25;
/// Processor time the pane's pages may use in any `CPU_WINDOW` (about five
/// sixths of a core, kept up).
pub(super) const CPU_BUDGET: Duration = Duration::from_secs(25);
pub(super) const CPU_WINDOW: Duration = Duration::from_secs(30);
/// The most graphics chip time a tick may add (the GPU driver keeps it per
/// queue of work, which come and go with nothing to tell them apart: a queue
/// missed one read and seen again the next mustn't add its whole life at
/// once). The chip's time only says whether the pages are working, for the
/// freeze and lag rules: it's no budget, as it can't be read reliably
/// enough to stop a page on.
const GPU_STEP: Duration = Duration::from_secs(2);
/// Reads further apart than this (the app's main thread held up, say) start
/// the budgets' window again.
const GAP: Duration = Duration::from_secs(5);
/// How long, in any `CPU_WINDOW`, the pane's page may be held up (out of
/// sight, while busy).
pub(super) const LAG_BUDGET: Duration = Duration::from_secs(15);
/// The most the pane's processes may take together (its pages' Blobs are
/// held in WebKit's networking process).
pub(super) const MEMORY_BUDGET: u64 = 2 << 30;
/// A card served this long before the pane's last answer still counts as
/// started since it.
const SLACK: Duration = Duration::from_secs(1);
/// How long a process stopped here has to end before the pane is loaded
/// again anyway.
const END_GRACE: Duration = Duration::from_secs(3);
/// How long after the pane was loaded again anyway (its stopped process's
/// end never came) a late end, before the new page has answered, is still
/// that one's.
const LATE_END: Duration = Duration::from_secs(30);
/// Ticks in a row the process can't be read before the pages stop running.
pub(super) const BLIND_AFTER: u32 = 10;
/// Stops after which none of the review's pages run.
pub(super) const NO_LIVE_AFTER: u32 = 3;
/// Stops after which the pane gives up its web view.
pub(super) const GIVE_UP_AFTER: u32 = 5;
/// Stops in all the app's reviews together, since it started, after which
/// none of their pages run (a new review each time doesn't start afresh).
pub(super) const SESSION_NO_LIVE_AFTER: u32 = 10;

/// Why the pane was stopped, as the card's line says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Why {
    Froze,
    Cpu,
    Memory,
    Crashed,
}

impl Why {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Why::Froze => "froze",
            Why::Cpu => "cpu",
            Why::Memory => "memory",
            Why::Crashed => "crashed",
        }
    }
}

/// What the pane's processes have used, as read just now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Usage {
    /// Its processes (web content, GPU, networking; 0 for one not read).
    pub(super) pids: [i32; 3],
    /// Each one's processor time so far: only what it uses from the first
    /// time it's read is the pane's.
    pub(super) cpus: [Duration; 3],
    /// Their memory together.
    pub(super) footprint: u64,
    /// The GPU process's graphics chip time so far, by its queues of work
    /// (None if it couldn't be read this time).
    pub(super) gpu: Option<Queues>,
}

/// How many of the GPU process's queues are read apart (any more are added
/// to the last).
pub(super) const MAX_QUEUES: usize = 32;

/// The graphics chip time of each of the GPU process's queues of work, as
/// the GPU driver keeps it: each only grows, but they come and go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Queues {
    pub(super) times: [Duration; MAX_QUEUES],
    pub(super) len: usize,
}

impl Queues {
    pub(super) fn of(times: &[Duration]) -> Self {
        let mut queues = Queues {
            times: [Duration::ZERO; MAX_QUEUES],
            len: times.len().min(MAX_QUEUES),
        };
        queues.times[..queues.len].copy_from_slice(&times[..queues.len]);
        queues
    }

    fn times(&self) -> &[Duration] {
        &self.times[..self.len.min(MAX_QUEUES)]
    }
}

/// The time the pane's processes have used, added up as they use it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Spent {
    /// All three processes' processor time.
    all: Duration,
    /// Its web content process's alone: out of sight the others may be
    /// working for another pane.
    own: Duration,
    /// The GPU process's graphics chip time.
    gpu: Duration,
}

/// Why WebKit says it ended the process, if it says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Ended {
    Unknown,
    Crash,
    Memory,
    Cpu,
    /// The app asked for it (not a page's doing).
    Asked,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Step {
    Nothing,
    /// Ask the page, by this number.
    Ping(u64),
    /// Hold these cards to their stills, and then stop the process (or, if
    /// it's `gone` already, load the pane again).
    Stop {
        why: Why,
        blame: Vec<String>,
        gone: bool,
    },
    /// The process stopped here has ended (or was given its time to): load
    /// the pane again.
    Reload,
}

struct Asked {
    seq: u64,
    sent: Instant,
    spent: Option<Spent>,
    /// When the ask before it was sent, and the time used then: the page's
    /// beat answers for the time since.
    before: Option<(Instant, Spent)>,
    ticks: u32,
    /// The ticks in a row it's been waiting with the pane in sight.
    shown_ticks: u32,
}

/// An answer since the last tick.
struct Answer {
    sent: Instant,
    waited: Duration,
    /// The processes' time, and the graphics chip's, when it was asked.
    spent: Option<Spent>,
    before: Option<(Instant, Spent)>,
    /// The watchdog's ticks while it waited, and how many of the last of
    /// them in a row were in sight.
    ticks: u32,
    shown_ticks: u32,
    /// How long the page's main thread was held up since its last answer,
    /// by its own beat (None if it didn't say).
    held: Option<Duration>,
}

#[derive(Default)]
pub(super) struct Watchdog {
    next_seq: u64,
    asked: Option<Asked>,
    answer: Option<Answer>,
    last_answer: Option<Instant>,
    /// The cards running at the last answer.
    live: BTreeSet<String>,
    /// When each card was last running or served.
    seen: HashMap<String, Instant>,
    /// When each card's page was last served.
    served: HashMap<String, Instant>,
    /// This process's processor time, read each tick, within the window
    /// (and the last read before it).
    cpu: VecDeque<(Instant, Duration)>,
    /// The answers' waits that count (`LAG_BUDGET`) within the window.
    lag: VecDeque<(Instant, Duration)>,
    /// The processes last read, and each one's time then.
    read: [(i32, Duration); 3],
    /// The pane's processes' time, added up as they use it: it only grows,
    /// whichever processes come and go.
    spent: Spent,
    /// The GPU process and its queues' times when last read.
    gpu_read: (i32, Vec<Duration>),
    /// When the last ask was sent, and the time used then.
    last_ask: Option<(Instant, Spent)>,
    stops: u32,
    /// When the process was stopped here: its ending is ours, not a crash.
    killed: Option<Instant>,
    /// It ended out of sight: loaded again once the pane's back.
    reload_when_shown: bool,
    /// When the pane was loaded again before its stopped process ended.
    late_end: Option<Instant>,
    /// Ticks in a row the process couldn't be read.
    blind: u32,
    /// Its footprint when last read.
    footprint: u64,
    /// The pane was held up too long once before in this review: it was
    /// loaded again with nothing held (pages' first loads count too).
    lag_warned: bool,
    /// The app's stops in all its reviews, shared by every pane.
    session: Option<&'static AtomicU32>,
}

impl Watchdog {
    /// How many times the pane has been stopped.
    pub(super) fn stops(&self) -> u32 {
        self.stops
    }

    /// Whether the review's pages may run at all.
    pub(super) fn live_pages(&self) -> bool {
        !self.stopped_all() && self.blind < BLIND_AFTER
    }

    /// Whether the review's pages were stopped too often to run (its own,
    /// or the app's in all its reviews).
    pub(super) fn stopped_all(&self) -> bool {
        self.stops >= NO_LIVE_AFTER
            || self
                .session
                .is_some_and(|session| session.load(Ordering::Relaxed) >= SESSION_NO_LIVE_AFTER)
    }

    /// Counts its stops in `session` too, the app's in all its reviews.
    pub(super) fn share_session(&mut self, session: &'static AtomicU32) {
        self.session = Some(session);
    }

    pub(super) fn given_up(&self) -> bool {
        self.stops >= GIVE_UP_AFTER
    }

    /// Another review in the pane, stopped `stops` times before, and
    /// `warned` if it was held up too long once already: each review's
    /// pages have their own count.
    pub(super) fn review_stops(&mut self, stops: u32, warned: bool) {
        if !self.given_up() {
            self.stops = stops.min(GIVE_UP_AFTER - 1);
        }
        self.lag_warned = warned;
    }

    /// Whether the review was held up too long once already.
    pub(super) fn lag_warned(&self) -> bool {
        self.lag_warned
    }

    /// A card's page was served.
    pub(super) fn served(&mut self, token: &str, at: Instant) {
        self.served.insert(token.to_owned(), at);
        self.seen.insert(token.to_owned(), at);
    }

    /// The page answered ask `seq`, with the cards running then (None when
    /// its answer didn't say), and how long it was held up since its last.
    pub(super) fn answered(
        &mut self,
        seq: u64,
        live: Option<Vec<String>>,
        held: Option<Duration>,
        at: Instant,
    ) {
        let Some(asked) = self.asked.take_if(|a| a.seq == seq) else {
            return;
        };
        self.answer = Some(Answer {
            sent: asked.sent,
            waited: at.saturating_duration_since(asked.sent),
            spent: asked.spent,
            before: asked.before,
            ticks: asked.ticks,
            shown_ticks: asked.shown_ticks,
            held,
        });
        self.last_answer = Some(at);
        let Some(live) = live else { return };
        // The page itself answered (not an error for a process ending): a
        // new one's running.
        self.late_end = None;
        for token in &live {
            self.seen.insert(token.clone(), at);
        }
        self.live = live.into_iter().collect();
    }

    /// WebKit ended the process, for `ended` if it said. In sight, a crash
    /// or a limit is the pages' doing, unless it was stopped here or the app
    /// asked. Out of sight it only counts while cards were running: WebKit's
    /// own limits, or, as the Mac may end it to free memory (which WebKit
    /// calls a crash), a crash or an ending it doesn't explain only if the
    /// process was big.
    pub(super) fn terminated(&mut self, now: Instant, shown: bool, ended: Ended) -> Step {
        let late = self
            .late_end
            .take()
            .is_some_and(|at| now.saturating_duration_since(at) < LATE_END);
        if self.killed.take().is_some() || late || ended == Ended::Asked {
            self.fresh_process();
            return Step::Reload;
        }
        let why = match ended {
            Ended::Memory => Why::Memory,
            Ended::Cpu => Why::Cpu,
            _ => Why::Crashed,
        };
        if shown {
            return self.stop(why, now, false, true);
        }
        if !self.live.is_empty() {
            if matches!(ended, Ended::Memory | Ended::Cpu) {
                return self.stop(why, now, false, true);
            }
            if self.footprint >= MEMORY_BUDGET / 2 {
                // Big, with cards running: ended for the memory they took.
                return self.stop(Why::Memory, now, false, true);
            }
        }
        self.fresh_process();
        self.reload_when_shown = true;
        Step::Nothing
    }

    /// Once a second: `shown` is whether the pane is in sight, `usage` what
    /// its process has used (None if it can't be read).
    pub(super) fn tick(&mut self, now: Instant, shown: bool, usage: Option<Usage>) -> Step {
        if self.reload_when_shown {
            if !shown {
                return Step::Nothing;
            }
            self.reload_when_shown = false;
            return Step::Reload;
        }
        if let Some(at) = self.killed {
            // Stopped here, waiting for it to end.
            if now.saturating_duration_since(at) < END_GRACE {
                return Step::Nothing;
            }
            self.killed = None;
            self.fresh_process();
            self.late_end = Some(now);
            return Step::Reload;
        }
        // No process to read while it's loading again: only now can it be
        // missing. The graphics chip's time unread counts too.
        self.blind = if usage.is_some_and(|usage| usage.gpu.is_some()) {
            0
        } else {
            self.blind.saturating_add(1)
        };
        let spent = usage.map(|usage| self.spend(&usage));
        if let (Some(usage), Some(spent)) = (usage, spent) {
            self.footprint = usage.footprint;
            if over_budget(&mut self.cpu, now, spent.all, CPU_BUDGET) {
                return self.stop(Why::Cpu, now, false, false);
            }
            if usage.footprint > MEMORY_BUDGET {
                return self.stop(Why::Memory, now, false, false);
            }
        }
        if let Some(answer) = self.answer.take() {
            // Only while its processes or the graphics chip were busy: a
            // page held back or suspended out of sight does nothing, and an
            // idle one's timers can run late on a Mac busy with other work.
            // In sight all the while it waited, by the page's own beat (an
            // answer can be held up by the app's own main thread too), busy
            // from the ask before (the time the beat answers for) to now;
            // else, or if it didn't say, by how long the answer took, but no
            // more than the ticks it waited through (out of sight WebKit
            // holds the beat's timer back), busy since it was asked.
            let in_sight = shown && answer.shown_ticks >= answer.ticks;
            let lag = match answer.held.filter(|_| in_sight) {
                Some(held) => {
                    let from = answer
                        .before
                        .or(answer.spent.map(|then| (answer.sent, then)));
                    from.is_some_and(|(at, then)| {
                        working(Some(then), spent, now.saturating_duration_since(at), true)
                    })
                    .then_some(held)
                }
                None => {
                    let span = now.saturating_duration_since(answer.sent);
                    working(answer.spent, spent, span, in_sight)
                        .then(|| answer.waited.min(PING_EVERY * (answer.ticks + 1)))
                }
            };
            if let Some(lag) = lag {
                self.lag.push_back((now, lag));
            }
        }
        while self
            .lag
            .front()
            .is_some_and(|&(at, _)| now.saturating_duration_since(at) > CPU_WINDOW)
        {
            self.lag.pop_front();
        }
        if self.lag.iter().map(|&(_, waited)| waited).sum::<Duration>() > LAG_BUDGET {
            if !self.lag_warned {
                // The first time in a review, loaded again with nothing held
                // or counted: heavy pages loading over and over (a few
                // option switches) can add up to this too. A page that does
                // it again is held.
                self.lag_warned = true;
                self.killed = Some(now);
                self.fresh_process();
                return Step::Stop {
                    why: Why::Froze,
                    blame: Vec::new(),
                    gone: false,
                };
            }
            return self.stop(Why::Froze, now, false, false);
        }
        let Some(asked) = self.asked.as_mut() else {
            self.next_seq += 1;
            let before = self.last_ask.take();
            self.last_ask = spent.map(|spent| (now, spent));
            self.asked = Some(Asked {
                seq: self.next_seq,
                sent: now,
                spent,
                before,
                ticks: 0,
                shown_ticks: 0,
            });
            return Step::Ping(self.next_seq);
        };
        if asked.spent.is_none() && spent.is_some() {
            // Asked before the process could be read: its clock starts now.
            (asked.sent, asked.spent, asked.ticks) = (now, spent, 0);
        }
        // In sight or not: a page held back out of sight (suspended,
        // napping) does nothing, where a stuck one is busy (out of sight, by
        // its own process alone: `working`).
        asked.ticks += 1;
        asked.shown_ticks = if shown { asked.shown_ticks + 1 } else { 0 };
        let waited = now.saturating_duration_since(asked.sent);
        let in_sight = shown && asked.shown_ticks >= asked.ticks;
        if waited >= DEADLINE
            && asked.ticks >= MIN_TICKS
            && working(asked.spent, spent, waited, in_sight)
        {
            return self.stop(Why::Froze, now, true, false);
        }
        // In sight a page isn't held back: one that hasn't answered in all
        // this time is stuck, busy or not (waiting on the GPU, say).
        if asked.shown_ticks >= STUCK_TICKS {
            return self.stop(Why::Froze, now, true, false);
        }
        Step::Nothing
    }

    /// The pane's processes' time so far, with what each has used since it
    /// was last read added (a process read for the first time adds
    /// nothing: what it used before isn't the pane's), and the graphics
    /// chip's.
    fn spend(&mut self, usage: &Usage) -> Spent {
        for (n, (read, (&pid, &cpu))) in self
            .read
            .iter_mut()
            .zip(usage.pids.iter().zip(usage.cpus.iter()))
            .enumerate()
        {
            if pid == 0 {
                // Not read this time (it may be read again next): keep the last.
                continue;
            }
            if read.0 == pid {
                let used = cpu.saturating_sub(read.1);
                self.spent.all += used;
                if n == 0 {
                    self.spent.own += used;
                }
            }
            *read = (pid, cpu);
        }
        self.spend_gpu(usage);
        self.spent
    }

    /// The GPU process's queues' graphics chip time since last read: each
    /// queue matched to the one it was (the most it could have been then),
    /// a new one's whole time added, at most `GPU_STEP` a tick.
    fn spend_gpu(&mut self, usage: &Usage) {
        let pid = usage.pids[1];
        let Some(queues) = usage.gpu.filter(|_| pid != 0) else {
            return;
        };
        let mut times = queues.times().to_vec();
        times.sort_unstable_by(|a, b| b.cmp(a));
        let (last_pid, last) = &self.gpu_read;
        if *last_pid == pid {
            let mut was: Vec<Option<Duration>> = last.iter().copied().map(Some).collect();
            let mut used = Duration::ZERO;
            for &time in &times {
                // `was` is largest first: the first not above this one.
                match was
                    .iter_mut()
                    .find(|then| then.is_some_and(|then| then <= time))
                {
                    Some(then) => used += time.saturating_sub(then.take().unwrap_or_default()),
                    None => used += time,
                }
            }
            self.spent.gpu += used.min(GPU_STEP);
        }
        self.gpu_read = (pid, times);
    }

    /// `stuck`: the pane stopped answering just now, so the cards that just
    /// loaded are the likeliest. `gone`: the process has ended already.
    fn stop(&mut self, why: Why, now: Instant, stuck: bool, gone: bool) -> Step {
        let blame = self.blame(stuck, now);
        self.stops += 1;
        // The app's count is of the pages' stops: one with none of them
        // running is the pane's own (a clip it plays, say).
        if let Some(session) = self.session.filter(|_| !blame.is_empty()) {
            session.fetch_add(1, Ordering::Relaxed);
        }
        self.killed = (!gone).then_some(now);
        self.fresh_process();
        Step::Stop { why, blame, gone }
    }

    fn blame(&self, stuck: bool, now: Instant) -> Vec<String> {
        let mut blame: BTreeSet<String> = BTreeSet::new();
        if stuck {
            // The cards whose page loaded since the pane last answered (all
            // of them if it never has).
            let from = self.last_answer.map(|t| t.checked_sub(SLACK).unwrap_or(t));
            blame.extend(
                self.served
                    .iter()
                    .filter(|(_, at)| from.is_none_or(|from| **at >= from))
                    .map(|(token, _)| token.clone()),
            );
            if blame.is_empty() || self.stops > 0 {
                blame.extend(self.live.iter().cloned());
            }
        } else {
            let from = now.checked_sub(CPU_WINDOW);
            blame.extend(
                self.seen
                    .iter()
                    .filter(|(_, at)| from.is_none_or(|from| **at >= from))
                    .map(|(token, _)| token.clone()),
            );
            blame.extend(self.live.iter().cloned());
        }
        blame.into_iter().collect()
    }

    /// What was known of the last process goes with it.
    fn fresh_process(&mut self) {
        self.asked = None;
        self.answer = None;
        self.last_answer = None;
        self.live.clear();
        self.seen.clear();
        self.served.clear();
        self.cpu.clear();
        self.last_ask = None;
        self.lag.clear();
        self.reload_when_shown = false;
        self.late_end = None;
        self.footprint = 0;
    }
}

/// Adds a read of time `spent` so far to `reads`, and whether more than
/// `budget` of it went in the last `CPU_WINDOW`.
fn over_budget(
    reads: &mut VecDeque<(Instant, Duration)>,
    now: Instant,
    spent: Duration,
    budget: Duration,
) -> bool {
    if reads
        .back()
        .is_some_and(|&(at, _)| now.saturating_duration_since(at) > GAP)
    {
        // A long gap since the last read (the app held up): what was used
        // in it can't be placed, so the window starts again.
        reads.clear();
    }
    reads.push_back((now, spent));
    // Keep the last read at or before the window's start, so a whole window
    // is always measured once there's one to measure.
    while reads.len() > 1
        && reads
            .get(1)
            .is_some_and(|&(at, _)| now.saturating_duration_since(at) >= CPU_WINDOW)
    {
        reads.pop_front();
    }
    let Some(&(from, first)) = reads.front() else {
        return false;
    };
    // Within a window, the budget; over a little more, its share.
    let span = now.saturating_duration_since(from).max(CPU_WINDOW);
    spent.saturating_sub(first) > budget.mul_f64(span.as_secs_f64() / CPU_WINDOW.as_secs_f64())
}

/// Whether the pane's processes were working over a wait: in sight all the
/// while, by any of their processor time or the graphics chip's; else by
/// its web content process's alone (out of sight it's held back, but the
/// GPU and networking processes may be working for another pane).
fn working(then: Option<Spent>, now: Option<Spent>, waited: Duration, in_sight: bool) -> bool {
    let (Some(then), Some(now)) = (then, now) else {
        return false;
    };
    if in_sight {
        busy(then.all, now.all, waited) || busy(then.gpu, now.gpu, waited)
    } else {
        busy(then.own, now.own, waited)
    }
}

/// Whether processes were busy over a wait, from their time before and
/// after: at least `BUSY_SHARE` of a core (or of the graphics chip).
fn busy(then: Duration, now: Duration, waited: Duration) -> bool {
    now.saturating_sub(then).as_secs_f64() >= BUSY_SHARE * waited.as_secs_f64()
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: Duration = Duration::from_secs(1);

    /// A pane's process as the watchdog reads it: its time, and the clock.
    struct Pane {
        dog: Watchdog,
        now: Instant,
        cpu: Duration,
        pid: i32,
        footprint: u64,
        gpu: Duration,
        /// The GPU process's queues, if not just the one `gpu`.
        queues: Vec<Duration>,
        shown: bool,
    }

    impl Pane {
        fn new() -> Self {
            Pane {
                dog: Watchdog::default(),
                now: Instant::now(),
                cpu: Duration::ZERO,
                pid: 100,
                footprint: 200 << 20,
                gpu: Duration::ZERO,
                queues: Vec::new(),
                shown: true,
            }
        }

        /// A second goes by, the process using `busy` of it, and the watchdog ticks.
        fn second(&mut self, busy: f64) -> Step {
            self.now += S;
            self.cpu += S.mul_f64(busy);
            let usage = Usage {
                pids: [self.pid, 200, 300],
                cpus: [self.cpu, Duration::ZERO, Duration::ZERO],
                footprint: self.footprint,
                gpu: Some(if self.queues.is_empty() {
                    Queues::of(&[self.gpu])
                } else {
                    Queues::of(&self.queues)
                }),
            };
            self.dog.tick(self.now, self.shown, Some(usage))
        }

        /// A second in which the page answers whatever it was asked, with these cards running.
        fn answering(&mut self, busy: f64, live: &[&str]) -> Step {
            let step = self.second(busy);
            if let Step::Ping(seq) = step {
                let live = live.iter().map(|s| (*s).to_owned()).collect();
                self.dog.answered(seq, Some(live), None, self.now);
            }
            step
        }

        /// A second in which the page answers whatever it was asked, saying
        /// its main thread was held up `held` of the time since its last.
        fn beating(&mut self, busy: f64, held: f64) -> Step {
            self.gpu_beating(busy, 0.0, held)
        }

        /// The same, with the graphics chip busy `gpu` of the second.
        fn gpu_beating(&mut self, busy: f64, gpu: f64, held: f64) -> Step {
            self.gpu += S.mul_f64(gpu);
            let step = self.second(busy);
            if let Step::Ping(seq) = step {
                // Asked every second, answered at once.
                self.dog
                    .answered(seq, None, Some(S.mul_f64(held)), self.now);
            }
            step
        }

        fn served(&mut self, token: &str) {
            self.dog.served(token, self.now);
        }

        /// Seconds of a frozen pane until the watchdog stops it, and how.
        fn frozen_until_stopped(&mut self, busy: f64, most: u32) -> (u32, Option<Step>) {
            for n in 1..=most {
                match self.second(busy) {
                    stop @ Step::Stop { .. } => return (n, Some(stop)),
                    _ => continue,
                }
            }
            (most, None)
        }
    }

    fn stop(why: Why, blame: &[&str]) -> Step {
        Step::Stop {
            why,
            blame: blame.iter().map(|s| (*s).to_owned()).collect(),
            gone: false,
        }
    }

    /// A stop for a process that has ended already.
    fn ended(why: Why, blame: &[&str]) -> Step {
        Step::Stop {
            why,
            blame: blame.iter().map(|s| (*s).to_owned()).collect(),
            gone: true,
        }
    }

    // Remediation test 1: a card stuck in a loop as it loads freezes the
    // pane; within the documented deadline the pane is stopped, with that
    // card, and only that one, to blame (html_canvas.rs then shows its still
    // with the line, and a_stopped_card_shows_its_still_with_why there).
    #[test]
    fn an_infinite_loop_card_is_stopped_within_the_deadline() {
        let mut pane = Pane::new();
        pane.served("calm");
        for _ in 0..5 {
            assert!(!matches!(pane.answering(0.1, &["calm"]), Step::Stop { .. }));
        }
        // The looping card is served and starts; the page stops answering
        // and its process runs flat out.
        pane.served("loop");
        let (seconds, step) = pane.frozen_until_stopped(1.0, 30);
        assert_eq!(step, Some(stop(Why::Froze, &["loop"])));
        let most = (DEADLINE + PING_EVERY * 2).as_secs() as u32;
        assert!(
            seconds <= most,
            "stopped after {seconds}s, more than {most}"
        );
        assert!(seconds >= DEADLINE.as_secs() as u32);
        assert_eq!(pane.dog.stops(), 1);
        assert!(pane.dog.live_pages());
        // Its own stopping isn't taken for a crash: once it has ended the
        // pane loads again, and the next process is watched afresh.
        assert_eq!(
            pane.dog.terminated(pane.now, true, Ended::Unknown),
            Step::Reload
        );
        pane.pid += 1;
        assert!(matches!(pane.answering(0.1, &["calm"]), Step::Ping(_)));
        assert_eq!(pane.dog.stops(), 1);
    }

    // A card that loops later, once loaded, isn't among those just served:
    // the cards running at the last answer are blamed.
    #[test]
    fn a_card_that_freezes_later_blames_those_running() {
        let mut pane = Pane::new();
        pane.served("a");
        pane.served("b");
        for _ in 0..5 {
            pane.answering(0.1, &["a", "b"]);
        }
        let (_, step) = pane.frozen_until_stopped(1.0, 30);
        assert_eq!(step, Some(stop(Why::Froze, &["a", "b"])));
    }

    // A second freeze isn't narrowed: a card that waited for another to load
    // before looping is blamed with it the next time.
    #[test]
    fn a_second_freeze_blames_every_card_running() {
        let mut pane = Pane::new();
        pane.served("waits");
        for _ in 0..3 {
            pane.answering(0.1, &["waits"]);
        }
        pane.served("innocent");
        let (_, step) = pane.frozen_until_stopped(1.0, 30);
        assert_eq!(step, Some(stop(Why::Froze, &["innocent"])));
        pane.dog.terminated(pane.now, true, Ended::Unknown);
        pane.pid += 1;
        pane.served("waits");
        for _ in 0..3 {
            pane.answering(0.1, &["waits"]);
        }
        pane.served("other");
        let (_, step) = pane.frozen_until_stopped(1.0, 30);
        assert_eq!(step, Some(stop(Why::Froze, &["other", "waits"])));
    }

    // Not frozen: a process that's idle while it doesn't answer (suspended
    // or napping, out of sight or not), and a stall of the app's own main
    // thread, whose ticks come late too. A stuck one out of sight is.
    #[test]
    fn no_stop_while_idle_or_when_the_app_stalls() {
        let froze = |step: Option<Step>| {
            matches!(
                step,
                Some(Step::Stop {
                    why: Why::Froze,
                    ..
                })
            )
        };
        let mut pane = Pane::new();
        pane.answering(0.1, &["a"]);
        pane.shown = false;
        let (_, step) = pane.frozen_until_stopped(0.0, 60);
        assert_eq!(step, None, "an idle process out of sight isn't frozen");
        // In sight, one that doesn't answer for long enough is, busy or
        // not: it may be waiting on the GPU.
        pane.shown = true;
        let (_, step) = pane.frozen_until_stopped(0.0, STUCK_TICKS - 1);
        assert_eq!(step, None, "not yet");
        assert!(froze(pane.frozen_until_stopped(0.0, 1).1));
        // Out of sight, a busy one that doesn't answer is.
        let mut pane = Pane::new();
        pane.answering(0.1, &["a"]);
        pane.shown = false;
        assert!(froze(pane.frozen_until_stopped(1.0, 10).1));
        // Asked before its process could be read, an idle one isn't.
        let mut pane = Pane::new();
        pane.shown = false;
        let Step::Ping(_) = pane.dog.tick(pane.now, false, None) else {
            panic!("asked");
        };
        let (_, step) = pane.frozen_until_stopped(0.0, 60);
        assert_eq!(step, None, "an idle process asked before it was read");

        let mut pane = Pane::new();
        assert!(matches!(pane.answering(0.1, &[]), Step::Ping(_)));
        // The app's main thread stalls 10 s: one late tick, with the ask
        // just sent; its answer is waiting behind the tick.
        let Step::Ping(seq) = pane.second(0.1) else {
            panic!("asked")
        };
        pane.now += Duration::from_secs(10);
        assert_eq!(pane.second(1.0), Step::Nothing);
        // An answer that says nothing of the cards is an answer.
        pane.dog.answered(seq, None, None, pane.now);
        assert!(matches!(pane.second(0.1), Step::Ping(_)));
    }

    // Workers burning time don't freeze the pane, but the time is the
    // pane's to spend: too much of it stops every card that ran within the
    // window, as can't be told which did it.
    #[test]
    fn too_much_processor_time_stops_the_cards_that_ran() {
        let mut pane = Pane::new();
        pane.served("gone-long-ago");
        for _ in 0..40 {
            pane.answering(0.05, &[]);
        }
        pane.served("spins");
        pane.served("calm");
        let mut stopped = None;
        for n in 1..=60 {
            if let step @ Step::Stop { .. } = pane.answering(1.0, &["spins", "calm"]) {
                stopped = Some((n, step));
                break;
            }
        }
        let (n, step) = stopped.expect("stopped");
        assert_eq!(step, stop(Why::Cpu, &["calm", "spins"]));
        assert!(n <= CPU_WINDOW.as_secs() as u32, "{n}s");
        // Eight cores at once are stopped in a few seconds.
        let mut pane = Pane::new();
        pane.answering(0.1, &["a"]);
        let mut n = 0;
        while !matches!(pane.answering(8.0, &["a"]), Step::Stop { .. }) {
            n += 1;
            assert!(n < 5);
        }
        // Kept up just over the budget's share, it's stopped however the
        // ticks fall (a tick a little over a second apart included).
        let mut pane = Pane::new();
        pane.answering(0.1, &["a"]);
        let mut stopped = false;
        for _ in 0..200 {
            pane.now += Duration::from_millis(10);
            if matches!(
                pane.answering(0.86, &["a"]),
                Step::Stop { why: Why::Cpu, .. }
            ) {
                stopped = true;
                break;
            }
        }
        assert!(stopped);
        // A page's busy start, a few seconds of a core or two, isn't.
        let mut pane = Pane::new();
        for busy in [2.0, 2.0, 1.5, 1.0, 0.5, 0.2] {
            assert!(!matches!(pane.answering(busy, &["a"]), Step::Stop { .. }));
        }
        for _ in 0..120 {
            assert!(!matches!(pane.answering(0.6, &["a"]), Step::Stop { .. }));
        }
    }

    // The graphics chip's time says a page held up waiting on it is
    // working: its queues are matched to what they were, so one moved to a
    // new queue every couple of seconds (the last let go, its time gone
    // from the driver's list) still counts. Its time alone stops nothing
    // (it's no budget: the driver's count can't be read reliably enough),
    // nor do the count going back, a read that misses a queue now and then,
    // or one that fails.
    #[test]
    fn the_graphics_chips_time_says_a_page_is_working() {
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.served("shader");
        let mut queue = Duration::ZERO;
        let mut stopped = None;
        for n in 1..=60u32 {
            queue = if n % 2 == 1 {
                S.mul_f64(0.95)
            } else {
                queue + S.mul_f64(0.95)
            };
            pane.queues = vec![Duration::from_secs(40) + S * n / 20, queue];
            if let step @ Step::Stop { .. } = pane.beating(0.0, 0.9) {
                stopped = Some((n, step));
                break;
            }
        }
        let (n, step) = stopped.expect("stopped");
        assert_eq!(step, stop(Why::Froze, &["shader"]));
        assert!(n <= 20, "{n}s");

        let mut pane = Pane::new();
        pane.served("shader");
        pane.gpu = Duration::from_secs(10_000);
        for n in 0..120 {
            pane.gpu += S.mul_f64(0.95);
            if n == 60 {
                pane.gpu = Duration::from_secs(3);
            }
            if n % 7 == 0 {
                let real = pane.gpu;
                pane.gpu = Duration::ZERO;
                assert!(!matches!(
                    pane.answering(0.1, &["shader"]),
                    Step::Stop { .. }
                ));
                pane.gpu = real;
            }
            assert!(!matches!(
                pane.answering(0.1, &["shader"]),
                Step::Stop { .. }
            ));
        }
        pane.now += S;
        let unread = Usage {
            pids: [pane.pid, 200, 300],
            cpus: [pane.cpu, Duration::ZERO, Duration::ZERO],
            footprint: pane.footprint,
            gpu: None,
        };
        // (Unread, it counts toward not being able to read the processes.)
        assert!(!matches!(
            pane.dog.tick(pane.now, true, Some(unread)),
            Step::Stop { .. }
        ));
        assert!(!matches!(pane.answering(0.1, &["a"]), Step::Stop { .. }));
        assert_eq!(pane.dog.stops(), 0);
    }

    // The page's beat answers for the time since the ask before: it counts
    // when the pane was working then, not just in the second after.
    #[test]
    fn the_beat_counts_for_the_time_it_measured() {
        // Held up while working, then quiet: counted.
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.served("a");
        let mut stopped = false;
        for n in 0..60 {
            let busy = if n % 2 == 0 { 0.97 } else { 0.05 };
            let held = if n % 2 == 0 { 0.92 } else { 0.18 };
            if matches!(pane.beating(busy, held), Step::Stop { .. }) {
                stopped = true;
                break;
            }
        }
        assert!(stopped);
        // Held up while idle (the Mac busy with other work), then working:
        // not counted.
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        for n in 0..60 {
            let busy = if n % 2 == 0 { 0.0 } else { 0.45 };
            let held = if n % 2 == 0 { 0.95 } else { 0.0 };
            assert!(!matches!(pane.beating(busy, held), Step::Stop { .. }));
        }
    }

    // Two panes share WebKit's GPU and networking processes: one out of
    // sight, held back, isn't stopped for the other's work there.
    #[test]
    fn out_of_sight_only_its_own_process_counts() {
        let mut pane = Pane::new();
        pane.served("a");
        pane.answering(0.1, &["a"]);
        let Step::Ping(_) = pane.second(0.0) else {
            panic!("asked");
        };
        pane.shown = false;
        let mut others = Duration::ZERO;
        for _ in 0..60 {
            pane.now += S;
            pane.gpu += S.mul_f64(0.3);
            others += S.mul_f64(0.5);
            let usage = Usage {
                pids: [pane.pid, 200, 300],
                cpus: [pane.cpu, others, Duration::ZERO],
                footprint: pane.footprint,
                gpu: Some(Queues::of(&[pane.gpu])),
            };
            assert_eq!(pane.dog.tick(pane.now, false, Some(usage)), Step::Nothing);
        }
        assert_eq!(pane.dog.stops(), 0);
    }

    // A page that loops a few seconds at a time and yields in between
    // answers each ask within the deadline, and keeps under the processor
    // budget, but the pane is frozen most of the time.
    #[test]
    fn a_pane_mostly_frozen_is_stopped() {
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.served("a");
        pane.answering(0.1, &["a"]);
        let mut stopped = None;
        'cycles: for _ in 0..20 {
            // Asked, then three seconds stuck, then it answers and yields.
            let seq = match pane.second(0.1) {
                Step::Ping(seq) => seq,
                step => {
                    stopped = Some(step);
                    break;
                }
            };
            for _ in 0..3 {
                if let step @ Step::Stop { .. } = pane.second(1.0) {
                    stopped = Some(step);
                    break 'cycles;
                }
            }
            pane.dog
                .answered(seq, Some(vec!["a".into()]), None, pane.now);
        }
        assert_eq!(stopped, Some(stop(Why::Froze, &["a"])));
        // Slow answers the app's own main thread held up aren't lag, the
        // process busy or not: no ticks went by while they waited.
        for busy in [0.0, 0.6] {
            let mut pane = Pane::new();
            for _ in 0..30 {
                let Step::Ping(seq) = pane.second(0.1) else {
                    panic!("asked");
                };
                pane.now += Duration::from_secs(16);
                pane.cpu += Duration::from_secs(16).mul_f64(busy);
                pane.dog.answered(seq, None, None, pane.now);
            }
            assert_eq!(pane.dog.stops(), 0, "{busy}");
        }
    }

    // A page that holds its main thread in bursts, short or long, answers
    // every ask in time, but its own beat says how long it was held up: more
    // than the lag budget in the window stops it. A page held up less isn't.
    #[test]
    fn a_page_held_up_in_bursts_is_stopped() {
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.served("a");
        pane.answering(0.1, &["a"]);
        let mut stopped = None;
        for n in 1..=CPU_WINDOW.as_secs() as u32 {
            if let step @ Step::Stop { .. } = pane.beating(0.8, 0.75) {
                stopped = Some((n, step));
                break;
            }
        }
        let (n, step) = stopped.expect("stopped");
        assert_eq!(step, stop(Why::Froze, &["a"]));
        assert!(n <= 25, "{n}s");
        // Held up waiting on the graphics chip, its processes all but idle,
        // is held up all the same.
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        let (n, step) = (1..=30)
            .find_map(|n| match pane.gpu_beating(0.0, 0.6, 0.9) {
                step @ Step::Stop { .. } => Some((n, step)),
                _ => None,
            })
            .expect("stopped");
        assert!(matches!(
            step,
            Step::Stop {
                why: Why::Froze,
                ..
            }
        ));
        assert!(n <= 20, "{n}s");
        // Held up a little isn't, nor an idle page whose timers run late (a
        // Mac busy with other work).
        for (busy, held) in [(0.5, 0.3), (0.05, 0.4), (0.0, 0.45), (0.05, 0.9)] {
            let mut pane = Pane::new();
            for _ in 0..120 {
                assert!(!matches!(pane.beating(busy, held), Step::Stop { .. }));
            }
        }
        // Out of sight its timers are held back: its beat isn't counted, and
        // slow answers only while its processes are busy (WebKit holds a
        // page back there, or suspends it).
        let mut pane = Pane::new();
        pane.shown = false;
        for _ in 0..120 {
            assert!(!matches!(pane.beating(0.5, 0.9), Step::Stop { .. }));
        }
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.shown = false;
        for _ in 0..30 {
            let Step::Ping(seq) = pane.second(0.0) else {
                panic!("asked");
            };
            for _ in 0..3 {
                assert_eq!(pane.second(0.05), Step::Nothing);
            }
            pane.dog.answered(seq, None, None, pane.now);
        }
        assert_eq!(pane.dog.stops(), 0);
    }

    // In sight, an answer the app's own main thread held up isn't lag when
    // the page's own beat says it wasn't held up, busy as it is.
    #[test]
    fn in_sight_the_pages_own_beat_says_how_long_it_was_held_up() {
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.answering(0.1, &["a"]);
        for _ in 0..60 {
            let Step::Ping(seq) = pane.second(0.8) else {
                panic!("asked");
            };
            pane.now += Duration::from_millis(700);
            pane.dog
                .answered(seq, Some(vec!["a".into()]), Some(Duration::ZERO), pane.now);
        }
        assert_eq!(pane.dog.stops(), 0);
    }

    // An ask out of sight that a held-back page answers only once it's back
    // isn't lag: it did nothing all the while.
    #[test]
    fn coming_back_into_sight_isnt_lag() {
        for _ in 0..2 {
            let mut pane = Pane::new();
            pane.dog.lag_warned = true;
            pane.answering(0.1, &["a"]);
            for _ in 0..3 {
                let Step::Ping(seq) = pane.second(0.1) else {
                    panic!("asked");
                };
                pane.shown = false;
                for _ in 0..16 {
                    assert_eq!(pane.second(0.0), Step::Nothing);
                }
                pane.shown = true;
                pane.dog
                    .answered(seq, Some(vec!["a".into()]), Some(S), pane.now);
            }
            for _ in 0..30 {
                assert!(!matches!(pane.answering(0.1, &["a"]), Step::Stop { .. }));
            }
            assert_eq!(pane.dog.stops(), 0);
        }
    }

    // Stopped for its lag, the pane blames every card that ran in the
    // window, not just one that happened to load as it tipped over.
    #[test]
    fn lag_blames_every_card_that_ran() {
        let mut pane = Pane::new();
        pane.dog.lag_warned = true;
        pane.served("bad");
        pane.answering(0.1, &["bad"]);
        let mut stopped = None;
        'cycles: for n in 0..20 {
            if n == 4 {
                // The option changes: bad goes, good loads.
                pane.served("good");
            }
            let live: &[&str] = if n < 4 { &["bad"] } else { &["good"] };
            let seq = match pane.second(0.1) {
                Step::Ping(seq) => seq,
                step => {
                    stopped = Some(step);
                    break;
                }
            };
            for _ in 0..3 {
                if let step @ Step::Stop { .. } = pane.second(1.0) {
                    stopped = Some(step);
                    break 'cycles;
                }
            }
            let live = live.iter().map(|s| (*s).to_owned()).collect();
            pane.dog.answered(seq, Some(live), None, pane.now);
        }
        assert_eq!(stopped, Some(stop(Why::Froze, &["bad", "good"])));
    }

    // The first time a review's pane is held up too long, it's loaded again
    // with nothing held or counted (heavy pages loading over and over can
    // add up to it); the next time, its cards are held.
    #[test]
    fn a_first_lag_holds_nothing() {
        let mut pane = Pane::new();
        pane.served("a");
        pane.answering(0.1, &["a"]);
        let until_stopped = |pane: &mut Pane| {
            (1..=40)
                .find_map(|_| match pane.beating(0.8, 0.9) {
                    step @ Step::Stop { .. } => Some(step),
                    _ => None,
                })
                .expect("stopped")
        };
        assert_eq!(until_stopped(&mut pane), stop(Why::Froze, &[]));
        assert_eq!(pane.dog.stops(), 0);
        assert_eq!(
            pane.dog.terminated(pane.now, true, Ended::Unknown),
            Step::Reload
        );
        pane.served("a");
        pane.answering(0.1, &["a"]);
        assert_eq!(until_stopped(&mut pane), stop(Why::Froze, &["a"]));
        assert_eq!(pane.dog.stops(), 1);
        // Another review gets its own warning; this one, shown again, has
        // had its.
        pane.dog.review_stops(0, false);
        assert!(!pane.dog.lag_warned());
        pane.dog.review_stops(1, true);
        assert!(pane.dog.lag_warned());
    }

    // In sight, a crash or WebKit's own limits hold the cards that ran. Out
    // of sight its limits do while cards were running, but a crash only if
    // the process was big (the Mac ends it to free memory, and WebKit calls
    // that a crash). With none running out of sight it's never the pages'
    // doing, nor is the app asking.
    #[test]
    fn webkit_saying_why_it_ended_counts_out_of_sight() {
        for (how, why) in [
            (Ended::Crash, Why::Crashed),
            (Ended::Memory, Why::Memory),
            (Ended::Cpu, Why::Cpu),
        ] {
            let mut pane = Pane::new();
            pane.served("a");
            pane.answering(0.1, &["a"]);
            assert_eq!(pane.dog.terminated(pane.now, true, how), ended(why, &["a"]));

            let mut pane = Pane::new();
            pane.served("a");
            pane.answering(0.1, &["a"]);
            pane.shown = false;
            let step = pane.dog.terminated(pane.now, false, how);
            if how == Ended::Crash {
                assert_eq!(step, Step::Nothing);
            } else {
                assert_eq!(step, ended(why, &["a"]));
            }

            let mut pane = Pane::new();
            pane.served("a");
            pane.footprint = MEMORY_BUDGET / 2 + 1;
            pane.answering(0.1, &["a"]);
            let why = if how == Ended::Crash {
                Why::Memory
            } else {
                why
            };
            assert_eq!(
                pane.dog.terminated(pane.now, false, how),
                ended(why, &["a"])
            );

            // Parked: none running.
            let mut pane = Pane::new();
            pane.served("a");
            pane.answering(0.1, &["a"]);
            pane.answering(0.1, &[]);
            pane.shown = false;
            assert_eq!(pane.dog.terminated(pane.now, false, how), Step::Nothing);
            pane.shown = true;
            assert_eq!(pane.second(0.0), Step::Reload);
            assert_eq!(pane.dog.stops(), 0);
        }
        for shown in [true, false] {
            let mut pane = Pane::new();
            pane.served("a");
            pane.answering(0.1, &["a"]);
            assert_eq!(
                pane.dog.terminated(pane.now, shown, Ended::Asked),
                Step::Reload
            );
            assert_eq!(pane.dog.stops(), 0);
        }
    }

    // WebKit ending the process out of sight (to free memory) isn't a crash:
    // nothing's blamed, and it loads again once the pane's back.
    #[test]
    fn an_ending_out_of_sight_loads_again_when_back() {
        // Unless it was big: ended for its memory, its cards are held.
        let mut pane = Pane::new();
        pane.served("a");
        pane.answering(0.1, &["a"]);
        pane.footprint = MEMORY_BUDGET / 2 + 1;
        pane.answering(0.1, &["a"]);
        pane.shown = false;
        assert_eq!(
            pane.dog.terminated(pane.now, false, Ended::Unknown),
            ended(Why::Memory, &["a"])
        );
        // Big with none running (parked) is the Mac's doing.
        let mut pane = Pane::new();
        pane.served("a");
        pane.footprint = MEMORY_BUDGET / 2 + 1;
        pane.answering(0.1, &[]);
        pane.shown = false;
        assert_eq!(
            pane.dog.terminated(pane.now, false, Ended::Unknown),
            Step::Nothing
        );

        let mut pane = Pane::new();
        pane.served("a");
        pane.answering(0.1, &["a"]);
        pane.shown = false;
        assert_eq!(
            pane.dog.terminated(pane.now, false, Ended::Unknown),
            Step::Nothing
        );
        assert_eq!(pane.second(0.0), Step::Nothing);
        pane.shown = true;
        assert_eq!(pane.second(0.0), Step::Reload);
        assert_eq!(pane.dog.stops(), 0);
    }

    // A process stopped here that never says it ended is loaded again anyway.
    #[test]
    fn a_stopped_process_is_reloaded_if_its_end_never_comes() {
        let mut pane = Pane::new();
        pane.answering(0.1, &["a"]);
        pane.served("loop");
        let (_, step) = pane.frozen_until_stopped(1.0, 30);
        assert!(matches!(step, Some(Step::Stop { .. })));
        assert_eq!(pane.second(0.0), Step::Nothing);
        assert_eq!(pane.second(0.0), Step::Nothing);
        assert_eq!(pane.second(0.0), Step::Reload);
        // Its end coming late, before the new page has answered, is ours,
        // the failed ask it ends with included (an answer saying nothing).
        let Step::Ping(seq) = pane.second(0.0) else {
            panic!("asked");
        };
        pane.dog.answered(seq, None, None, pane.now);
        assert_eq!(
            pane.dog.terminated(pane.now, true, Ended::Unknown),
            Step::Reload
        );
        assert_eq!(pane.dog.stops(), 1);
        // Once the new page has answered, an ending is a crash of its own.
        pane.answering(0.1, &["a"]);
        assert!(matches!(
            pane.dog.terminated(pane.now, true, Ended::Unknown),
            Step::Stop {
                why: Why::Crashed,
                ..
            }
        ));
    }

    // Each review in the pane has its own stops; a pane given up stays so.
    #[test]
    fn each_review_has_its_own_stops() {
        let mut dog = Watchdog::default();
        let now = Instant::now();
        for _ in 0..NO_LIVE_AFTER {
            dog.terminated(now, true, Ended::Unknown);
        }
        assert!(!dog.live_pages());
        dog.review_stops(0, false);
        assert!(dog.live_pages());
        dog.review_stops(NO_LIVE_AFTER, false);
        assert!(!dog.live_pages(), "back to the first review");
        dog.review_stops(0, false);
        for _ in 0..GIVE_UP_AFTER {
            dog.terminated(now, true, Ended::Unknown);
        }
        dog.review_stops(0, false);
        assert!(dog.given_up());
    }

    #[test]
    fn too_much_memory_stops_the_cards_that_ran() {
        let mut pane = Pane::new();
        pane.served("a");
        pane.answering(0.1, &["a"]);
        pane.footprint = MEMORY_BUDGET + 1;
        assert_eq!(pane.answering(0.1, &["a"]), stop(Why::Memory, &["a"]));
    }

    #[test]
    fn a_crash_blames_the_cards_that_ran() {
        let mut pane = Pane::new();
        pane.served("a");
        pane.answering(0.1, &["a", "b"]);
        assert_eq!(
            pane.dog.terminated(pane.now, true, Ended::Unknown),
            ended(Why::Crashed, &["a", "b"])
        );
        // Another ending is another crash, with what ran since to blame.
        assert_eq!(
            pane.dog.terminated(pane.now, true, Ended::Unknown),
            ended(Why::Crashed, &[])
        );
    }

    // Each stop costs at most a deadline: after three none of the review's
    // pages run, and after five the pane gives up its web view.
    // A process that can't be read can't be held to the budget: after a few
    // ticks of that, no page runs until it can be again.
    #[test]
    fn no_pages_run_while_the_process_cant_be_read() {
        let mut pane = Pane::new();
        pane.answering(0.1, &["a"]);
        for _ in 0..BLIND_AFTER {
            assert!(pane.dog.live_pages());
            pane.now += S;
            pane.dog.tick(pane.now, true, None);
        }
        assert!(!pane.dog.live_pages());
        pane.answering(0.1, &["a"]);
        assert!(pane.dog.live_pages());
    }

    // A new review each time doesn't start the count afresh: the app's
    // stops in all its reviews are bounded too.
    #[test]
    fn stops_in_all_reviews_are_bounded() {
        let session: &'static AtomicU32 = Box::leak(Box::new(AtomicU32::new(0)));
        let now = Instant::now();
        let mut stopped = 0;
        for review in 0.. {
            let mut dog = Watchdog::default();
            dog.share_session(session);
            dog.review_stops(0, false);
            if !dog.live_pages() {
                assert!(dog.stopped_all());
                break;
            }
            assert!(review < 20, "never stopped");
            for _ in 0..NO_LIVE_AFTER - 1 {
                dog.served("a", now);
                dog.terminated(now, true, Ended::Unknown);
                stopped += 1;
            }
            // A stop with no page running (the pane's own clip, say) isn't
            // the pages': it counts for the review, not the app.
            if review == 0 {
                let mut own = Watchdog::default();
                own.share_session(session);
                own.terminated(now, true, Ended::Unknown);
                assert_eq!(own.stops(), 1);
                assert_eq!(session.load(Ordering::Relaxed), stopped);
            }
        }
        assert!(stopped >= SESSION_NO_LIVE_AFTER);
        assert!(stopped < SESSION_NO_LIVE_AFTER + NO_LIVE_AFTER);
    }

    #[test]
    fn stops_are_bounded() {
        let mut dog = Watchdog::default();
        let now = Instant::now();
        for n in 1..=GIVE_UP_AFTER {
            assert!(matches!(
                dog.terminated(now, true, Ended::Unknown),
                Step::Stop { .. }
            ));
            assert_eq!(dog.live_pages(), n < NO_LIVE_AFTER, "after {n}");
            assert_eq!(dog.given_up(), n >= GIVE_UP_AFTER, "after {n}");
        }
    }
}
