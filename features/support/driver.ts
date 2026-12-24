// What a spec can do to the GPUI app and read back: its scripted JSON
// commands and its `dump` (the `automation` feature, desktop/README.md). The
// Swift app took the same commands until it was deleted (2 Dec 2026), so some
// notes below still say "GPUI only".
export type Row = {
  id: string;
  kind: string;
  text: string;
  expanded?: boolean;
  /** A schedule's or another thread's message, folded: the words its line shows. */
  gist?: string;
  /** A system note on its own (rows/note.rs): its kind, whether it's a
   * warning, the words on its pill and the facts its box lists. */
  note?: { kind: string; warning: boolean; pill: string; facts: [string, string][] };
  /** The card a hibernating note is drawn as while the thread waits for a
   * person (rows/person_wait.rs): its title, and what wakes it. */
  waiting?: { title: string; wakes: string };
  /** The message that woke a thread waiting for a person, and whether Not
   * it, keep waiting is offered. */
  reply?: { from: string; app?: string | null; text?: string | null; keepWaiting: boolean; open?: string | null };
  seq?: number;
  turn?: string;
  inGroup?: boolean;
  /** Its height once it's been drawn (GPUI only measures rows it has laid out). */
  height?: number;
  onScreen?: boolean;
  /** What the row's buttons say, on the apps that report them. */
  buttons?: string[];
  /** A reply's ```slack, ```email and ```draft boxes as drawn: the label, each
   * line, each formatted piece ("bold: Hi", "link: docs <https://x.dev>") and
   * what Copy says ("Copy" or "Copied"). */
  drafts?: { label: string; lines: string[]; styled: string[]; copy: string; edited?: boolean; editing?: boolean }[];
  /** A reply's closed ```bash blocks and their icons: "[put, copy] npm test", or "[copy] npm test". */
  shellBlocks?: string[];
  /** The chips a row draws among its words: "picture: Picture 1", "card:
   * Fix the button", "thread: Morning brief". */
  chips?: string[];
  /** My message's changed drafts, drawn as chips under its words (GPUI):
   * the words it shows and each chip's label. */
  editedDrafts?: { words: string; chips: string[] };
  /** The web addresses my bubble draws as links (GPUI). */
  links?: string[];
  /** A gap row's words as drawn, from the row's own top, while it's on screen. */
  label?: { top: number; height: number };
};

export type Thread = {
  id: string;
  title: string;
  status: string;
  needsYou: boolean;
  unread: boolean;
  /** The sidebar row as drawn (sidebar specs). */
  place?: string;
  bold?: boolean;
  mark?: string | null;
  trailing?: string;
  tile?: string;
  origin?: string | null;
  hovered?: boolean;
  hoverButtons?: string[] | null;
  background?: string | null;
  waiting?: string | null;
  subagents?: { id: string; depth: number; status: string; title: string; detail: string; selected: boolean }[];
  /** "On mac-mini" for another runner's thread ("On mac-mini, offline"). */
  runner?: string | null;
  /** The row is laid out within the part of the list that's showing (GPUI only; null when it isn't drawn). */
  inView?: boolean | null;
  /** The threads it started, nested under it (nestedThreads, GPUI only): its
   *  count's words, whether it's open, and its threads while open, each with
   *  its second line and whether that's a question waiting on Mike. */
  /** On `selection`: the line above the transcript naming the thread that started it (nestedThreads, GPUI only). */
  startedBy?: { text: string; threadId?: string | null } | null;
  group?: { words: string; open: boolean; needsYou: number; working: number; finished: number; dot: boolean; threads: (Thread & { line?: string; question?: boolean })[] } | null;
};

export type Dump = {
  connection: string;
  selection?: Thread | null;
  sidebar: {
    mode: string;
    sections: { name: string; collapsed?: boolean; count?: number | null; shown?: number | null; threads: Thread[]; tasks?: { id: string; number: number; title: string }[] }[];
    snoozed: number;
    archived: number;
    /** The Inbox's sort: "needsYou", "newest" or "oldest". */
    sort?: string;
    /** What the Inbox is grouped by: "none", "project", "folder" or "machine" (GPUI only). */
    group?: string;
    /** The Inbox's groups, top to bottom, while it's grouped (GPUI only). */
    groups?: { title: string; count: number; folded: boolean }[];
    /** Before the runner's first list: the grey loading rows are showing. */
    loading?: boolean;
    /** The Threads panel has the keyboard, for its arrows and Esc (GPUI only). */
    keyboard?: boolean;
    /** The section key currently being dragged to reorder, if any (GPUI only). */
    dragging?: string | null;
    /** Title of the open section currently pinned as a sticky header, if any (GPUI only). */
    stickySection?: string | null;
    /** Vertical scroll offset of the Threads sidebar list in points (GPUI only). */
    scrollTop?: number;
  };
  /** The line under the bar when the thread can't go on where it is (LimitBanner). */
  limit?: { text: string; button?: string | null; carryOn?: string | null } | null;
  composer: { draft: string; text: string; images?: number; editing?: number | null; chip?: string; chipBadge?: string | null; mode?: string; card?: string[] | null; drafts?: string[]; cwd?: string; runner?: string | null; creating?: boolean };
  /** The new-thread page while it's showing. */
  newThread?: { heading: string; note: string; project?: string | null; rooms: { label: string; line: string; selected: boolean; note?: string | null }[] } | null;
  /** The slash palette over the composer while it's open. */
  palette?: {
    query: string;
    category: string;
    categories: { title: string; count: number }[];
    commands: string[];
    picked?: string | null;
    detail?: { title: string; usage: string; description?: string | null; now?: string | null; also?: string | null; origin: string; path?: string | null; buttons: string[] } | null;
    note?: string | null;
  } | null;
  /** The # thread picker over the composer while it's open (GPUI only). */
  threadPicker?: { query: string; threads: { id: string; title: string; folder: string }[]; picked?: string | null } | null;
  /** The : emoji list over the composer while it's open. */
  emojiPicker?: { query: string; emoji: { emoji: string; name: string }[]; picked?: string | null } | null;
  /** ⌘K's box while it's up: what's typed, each group's entries as their
   *  lines read ("Inbox | ⌘1"), and the pick's title. */
  anything?: {
    query: string;
    /** The words the groups are for: behind `query` while a search is out. */
    matched?: string;
    groups: { title: string; items: string[]; note?: string | null }[];
    /** The threads listed that something else started: the symbol in each
     *  one's icon (the sidebar's) and what hovering its row says. */
    startedBy?: { group: string; title: string; symbol: string; tip: string }[];
    picked?: string | null;
    /** The pick is one of the threads the librarian found. */
    pickedFound?: boolean;
    recent: string[];
    /** Describing a thread to the librarian. */
    librarian?: { on: boolean; state: 'quiet' | 'offer' | 'looking' | 'found' | 'failed'; found: { title: string; detail: string; brief?: string | null; sure: boolean }[] };
  } | null;
  /** The Move sheet while it's up. */
  moveSheet?: { title: string; subtitle: string; folder: string; login: string; problems: string[]; leftBehind: string[]; clone?: string | null; cloneFrom?: string | null; asking: boolean; canMove: boolean } | null;
  decisions?: string[] | null;
  transcript: {
    threadId?: string;
    state?: string;
    /** The selected thread's error line (separate from the app's error bar). */
    error?: string | null;
    atBottom?: boolean;
    hasMoreAbove?: boolean;
    /** The spinner in the middle while it's read (the GPUI app's; the Swift dump has only `state`). */
    spinner?: boolean;
    /** The find bar over the transcript while it's up (GPUI only): its line ("upload: 2 of 5") and the row with the picked match. */
    threadFind?: { line: string; row: string | null } | null;
    rows: Row[];
  };
  banner?: { style: string; text: string; detail?: string } | null;
  /** The sub-agent whose transcript is open in place of its thread's, by id. */
  subagent?: string | null;
  /** The error bar's text, when it's up. */
  error?: string | null;
  /** Pending visitor access requests on private hosted HTML pages (GPUI). */
  artifactAccessRequests?: { id: string; slug: string; title: string; requesterName?: string | null; requestedAt: number; resolving?: string | null }[];
  /** The window's panels, in one line ("row[threads (no title) 29% | thread 47% | ...]"). */
  dock?: string;
  /** The Threads panel is on screen: in the layout and not folded away with ⌘/. */
  threadsShowing?: boolean;
  /** Threads open in panels of their own: whether each one's tab is showing, and its transcript. */
  threadPanels?: { id: string; title: string; showing: boolean; transcript?: Dump['transcript'] | null; mode?: string | null; archived?: boolean }[];
  /** The thread the main panel says is open in its own panel. */
  openElsewhere?: string | null;
  /** The keys shown beside the buttons while ⌘ is held ("Threads ⌘1"). */
  keyHints?: string[];
  /** The card a page swipe shows while it's under way: its lines ("Back to", the thread, its place). */
  pageSwipe?: { lines: string[]; armed: boolean; progress: number } | null;
  /** The window's zoom, in percent. */
  zoom?: number;
  /** The thread the Archived note names, while it's up. */
  archivedNote?: string | null;
  archivedNoteHibernated?: boolean | null;
  /** The last archive or hibernate flight: where the page started (the
   * transcript, in window points from the top left) and aimed, and once it
   * landed, where the heading's box was. */
  flight?: Flight | null;
  /** Whether motion is reduced, so flights and glides don't play (GPUI only). */
  reduceMotion?: boolean;
  /** How the last thread opened ("click", "down", "up", "newPage" or
   * "still", under the archive flight), and from the new-thread page, how
   * far its box dropped, negative for down (GPUI only: open_motion.rs). */
  opening?: { thread: string; how: string; boxDrop: number | null } | null;
  /** The small motions as last seen (GPUI only): the row a click last slid
   * off, and the card that last arrived while its thread was on screen. */
  /** `confetti`: the last burst asked for, from which anchor, and whether it's popped (its anchor was drawn). */
  juice?: {
    slidOff: string | null;
    cardArrived: number | null;
    confetti?: { anchor: string; popped: boolean } | null;
    /** The answer whose tick last animated, as "ask:option" from 0. */
    answerFilled?: string | null;
    /** How many pictures have dropped into the box. */
    picturesDropped?: number | null;
    /** How long a streaming reply's new words take to fade in; 0 under Reduce Motion. */
    replyFadeMs?: number;
  } | null;
  /** The last time the panels moved with their glide: where each panel was
   * drawn and where it is (or, in the GPUI app, is going), by panel
   * ("thread", "terminal"), and whether it's still moving (GPUI only). */
  panelMotion?: { from: Record<string, Rect>; to: Record<string, Rect>; moving?: boolean } | null;
  /** "end" or "empty" while the end-of-inbox note is up. */
  inboxEndNote?: string | null;
  /** The panel bar's title line and its buttons' tips. */
  header?: { title?: string; renaming?: boolean; backTip?: string; forwardTip?: string; shared?: boolean };
  /** The activity bar and the right rail, as drawn. */
  rails?: { activity: RailButton[]; right: RailButton[]; names?: boolean };
  /** What Settings › Runners, the Updates panel and Settings › Connectors say, a line each. `shown` for the two in Settings: the window is on that section. */
  runners?: PanelLines;
  updates?: PanelLines;
  connectors?: PanelLines;
  /** The Terminal panel: whether it's up, the open thread's shell and its screen, and every shell ("thread:<id> running in <folder>"). */
  terminal?: {
    shown: boolean;
    cwd: string;
    note?: string | null;
    shell: 'running' | 'exited' | 'none';
    waitingForReturn: boolean;
    /** The program has asked for pastes to be marked (bracketed paste): a shell at its prompt. */
    pastesMarked: boolean;
    focused: boolean;
    cols?: number | null;
    rows?: number | null;
    screen?: string[] | null;
    /** The GPUI app's: the screen as lines, rows the text wrapped over joined. */
    lines?: string[] | null;
    shells: string[];
  } | null;
};

export type Rect = { x: number; y: number; width: number; height: number };
type Flight = { to: 'archive' | 'hibernate'; thread?: string | null; start: Rect; end?: { x: number; y: number } | null; onHeading: boolean; landed: boolean; landedBox?: Rect | null };

/** `dot` is the accent dot (something only you can do), `quietDot` the grey one. */
/** `nextVersion` (Updates only): what its icon shows of the next version, a turning ring while it's on its way and green once it's ready. */
type RailButton = { title: string; tip?: string; badge?: number | null; dot?: boolean; quietDot?: boolean; nextVersion?: 'none' | 'coming' | 'ready'; active: boolean };

/** One of the activity bar's panels: whether it's on show, and what it says. */
/** `docked`: in the layout, in front of its tab group or behind another tab (GPUI only). */
type PanelLines = { shown: boolean; docked?: boolean; lines: string[] };

export interface Driver {
  readonly name: 'gpui';
  getAppTempDir(): string;
  start(): Promise<void>;
  /** Runs one command and returns its result line. Throws if it failed. */
  do(cmd: Record<string, unknown>, timeoutSeconds?: number): Promise<string>;
  dump(): Promise<Dump>;
  /** Saves a picture of the window, for a failed scenario. */
  shot(file: string): Promise<void>;
  /** Quits the app and opens it again, keeping its data and its settings. */
  relaunch(between?: () => void): Promise<void>;
  /** The app's own log so far (the connection, failed requests, notices). */
  appLog(): Promise<string>;
  stop(): Promise<void>;
}

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** What a command answered, past the "ok" (the GPUI app's lines start
 * "ok ..."; the Swift app's started "<cmd> ok ..."). */
export const okValue = (out: string) => out.replace(/^(\S+ )?ok ?/, '').trim();
