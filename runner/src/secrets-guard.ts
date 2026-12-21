// Keeps a thread that isn't on Full access from reading the runner's secrets
// with Claude's own tools (docs/protocol/connection.md, "Who's really calling"). Defence in
// depth behind the RPC's own check of the caller's process: a shell that's
// allowed to run anything can spell a path in ways no pattern will see, and
// SECURITY.md says so. A Full access thread can already run anything as you,
// so it isn't checked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listLegacyTokenPaths, TOKEN_FILE } from './year-token.ts';
import { paths, peekRunnerJson } from './config.ts';
import { canonicalPath } from './code-writes.ts';

const REASON = "The runner's secrets aren't readable from a thread without Full access. tb in this thread already works with its own key.";

// ask_secret's answers (config.ts paths.answers): a command uses one, as the
// tool says, and no file tool reads, lists or changes them, which would put
// the value in the conversation or another thread's answer in reach.
const ANSWERS_REASON = "ask_secret answers are used inside a command (TOKEN=\"$(cat '<file>')\" some-cli), never read, listed or changed with a file tool.";
const GREP_REASON = "This search's folder holds the runner's secrets, which aren't readable from a thread without Full access. Search a folder further in instead.";

const SHARE_REASON = "A network path (\\\\host\\share) can name this PC's own folders, the runner's secrets among them, so a thread without Full access can't use one with Claude's file tools. If it needs files on a share, ask for Full access.";

const PATH_KEYS = ['file_path', 'path', 'notebook_path'] as const;

function expand(p: string): string {
  return p === '~' || p.startsWith('~/') || (path.sep === '\\' && p.startsWith('~\\')) ? path.join(os.homedir(), p.slice(1)) : p;
}

// A Mac's disk by its other name: /System/Volumes/Data/Users/me is
// /Users/me (the data volume, which the folders at / are linked from), and
// nothing turns one into the other, realpath included. A file tool's path
// written that way named the secrets, or the data folder, past every check
// here (Opus's review, 11 Dec 2026). A shell command's text names the data
// folder's own path inside that one, which denySecrets finds as it is.
// Only ever compared, so dropping it from a path that isn't linked at / is
// harmless.
export function offDataVolume(p: string): string {
  if (process.platform !== 'darwin') return p;
  if (/^\/System\/Volumes\/Data\/?$/i.test(p)) return '/';
  return p.replace(/^\/System\/Volumes\/Data(?=\/)/i, '');
}

// A path a tool named, absolute, as it's compared.
function abs(p: string, cwd?: string): string {
  return offDataVolume(path.resolve(cwd ?? process.cwd(), expand(p)));
}

// The deepest part of a path that exists, with links followed, and the rest
// on the end: a Read of secrets/runner-token through a link in the path is
// that file.
function resolved(p: string, cwd?: string): string {
  return offDataVolume(resolvedAsIs(p, cwd));
}
// The same for other files (auto-mode-rules.ts).
export const diskPath = (p: string): string => resolved(p);
function resolvedAsIs(p: string, cwd?: string): string {
  let head = abs(p, cwd);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail);
    } catch {
      const up = path.dirname(head);
      if (up === head) return path.join(head, ...tail);
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

// A path as Windows opens it. A name's stream (secrets::$INDEX_ALLOCATION is
// the folder itself, runner-token::$DATA the file) and dots or spaces on its
// end (secrets.) are dropped, a \\?\ or \\.\ prefix names the path after
// it, and a share of this machine's own drive (\\localhost\c$\...) is
// that drive. Elsewhere a path is as written: a colon or a dot on the end is
// part of a Mac or Linux name.
function plain(p: string): string {
  if (path.sep !== '\\') return p;
  const local = p
    .replace(/^\\\\[?.]\\unc\\/i, '\\\\')
    // Only before a drive: \\?\GLOBALROOT\... and \\.\HarddiskVolume3\...
    // stay as they are, which no folder of a drive's starts with.
    .replace(/^\\\\[?.]\\(?=[a-z]:)/i, '')
    .replace(new RegExp(`^\\\\\\\\(?:localhost|127\\.\\d+\\.\\d+\\.\\d+|\\[?::1\\]?|${os.hostname().replace(/[^\w-]/g, '') || 'localhost'})\\\\([a-z])\\$(?=\\\\|$)`, 'i'), '$1:');
  return local
    .split('\\')
    .map((s, i) => (i === 0 || s === '.' || s === '..' ? s : s.replace(/:.*$/, '').replace(/[. ]+$/, '') || s))
    .join('\\');
}

// Paths and commands are compared without regard to case: APFS as it's usually
// made (and NTFS) opens the same folder whatever the letters. Where the file
// system tells them apart, a folder of the same name in other letters is
// refused too, which nothing has a reason to read.
// Unicode is folded to one form first too: APFS opens "é" whether it's written
// as one character or as "e" and an accent (cross-lab review, 11 Nov 2026).
const fold = (s: string) => s.normalize('NFC').toLowerCase();
const same = (a: string, b: string) => fold(plain(a)) === fold(plain(b));
const inside = (p: string, dir: string) => {
  const [low, root] = [fold(plain(p)), fold(plain(dir))];
  // `/` already ends in the separator: `//` would never match.
  return low === root || low.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
};

// A path or a command as it's compared: forward slashes, folded (see `fold`).
const slashed = (s: string) => fold(s.replace(/\\/g, '/'));

// A Windows path as Git Bash writes it: C:\Users\me as /c/Users/me.
function gitBashForm(p: string): string[] {
  const m = /^([a-z]):[\\/](.*)$/i.exec(p);
  return m ? [`/${m[1]}/${m[2]}`] : [];
}

// The ways one command can be read, for the patterns to look at. A shell
// drops its quotes and the backslashes before other characters (bash), but on
// Windows a backslash is the separator (C:\Users\me\secrets), so it's read
// with them kept and as forward slashes too. PowerShell's escape is a
// backtick and cmd's a caret, so it's read without those as well. A share of
// this machine's own drive (\\localhost\c$\...) and a \\?\ or \\.\
// prefix name the drive's own path (Keith's fork, 10 Nov 2026).
function commandSpellings(command: string): string[] {
  const unquoted = command.replace(/["']/g, '');
  const hosts = ['localhost', '127\\.\\d+\\.\\d+\\.\\d+', '\\[?::1\\]?', os.hostname().replace(/[^\w-]/g, '') || 'localhost'].join('|');
  const share = new RegExp(`[\\\\/]{2}(?:[?.][\\\\/]unc[\\\\/])?(?:${hosts})[\\\\/]([a-z])\\$[\\\\/]`, 'gi');
  const local = (s: string) => s.replace(share, '$1:/').replace(/[\\/]{2}[?.][\\/]/g, '');
  const escapes = unquoted.replace(/[`^]/g, '');
  // Most commands read the same every way, so each reading is looked at once.
  return [...new Set([command.replace(/\\(.)/g, '$1').replace(/["']/g, ''), unquoted, escapes, local(escapes)].flatMap((c) => [c, c.replace(/\\/g, '/')]))];
}

function listProtectedTokenPaths(home: string): string[] {
  return [...new Set(listLegacyTokenPaths(home).flatMap((file) => [file, resolved(file)]))];
}

export function protectedRunnerPaths(home: string): { secrets: string[]; tools: string[]; home: string[] } {
  const forms = (name: string) => [...new Set([path.resolve(home, name), resolved(path.join(home, name))])];
  // The copies of repositories' git config untrusted git reads
  // (safe-git.ts snapshotGit) count as secrets too: no thread reads them,
  // whatever a swapped folder got copied in (Daybreak 228 break-it reviews).
  const roots = [...forms('secrets'), ...forms(path.join('runner', 'git-snapshots'))];
  return {
    // guardRunnerPaths retains this object while logins can change.
    get secrets() { return [...roots, ...listProtectedTokenPaths(home)]; },
    tools: forms('tools'), home: [...new Set([path.resolve(home), resolved(home)])],
  };
}

// A shell command's words, as a shell splits them: quotes taken off, and a
// backslash before a character dropped (not on Windows, where it's the
// separator), a line it continues onto joined. Enough to find the paths a
// command names; nothing is run.
const GROUP = '\0group';

// Split into the simple commands a shell runs one after another (at `;`,
// `&`, `|`, a bracket, a backtick or a new line), each as its words.
function shellCommands(command: string): string[][] {
  const out: string[][] = [[]];
  let word = '';
  let has = false;
  let quote = '';
  const text = path.sep === '/' ? command.replace(/\\\r?\n/g, '') : command;
  // The word after `>`, `>>`, `>&`...: where output goes, not something
  // the command runs (a log the doorbell writes as it goes). One after `<`
  // is kept: `sh < fetch.sh` runs it (Codex's third review).
  let redirect = false;
  const end = () => {
    if ((has || word) && !redirect) out[out.length - 1].push(word);
    if (has || word) redirect = false;
    word = '';
    has = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && path.sep === '/' && i + 1 < text.length) word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && path.sep === '/' && i + 1 < text.length) {
      word += text[++i];
      has = true;
    } else if (/[;&|()`\n]/.test(c)) {
      end();
      if (out[out.length - 1].length) out.push([]);
      // A bracket's group: where a `cd` in it stops counting.
      if (c === '(' || c === ')') out.splice(out.length - 1, 0, [GROUP + c]);
    } else if (c === '<' || c === '>') {
      // A file descriptor's number in front (`2>`) goes with it.
      if (/^\d+$/.test(word)) word = '';
      end();
      while (i + 1 < text.length && /[<>&|]/.test(text[i + 1])) i++;
      redirect = c === '>';
    } else if (/\s/.test(c)) {
      end();
    } else {
      word += c;
    }
  }
  end();
  return out.filter((c) => c.length);
}

// What runs another program as its first word: dropped, with its own
// options, to find the program (`env -i FOO=1 python3 x.py`, `nice -n 5 x`).
// The options that take a value, after each.
const WRAPPERS: Record<string, string[]> = {
  env: ['-u', '--unset', '-C', '--chdir'],
  exec: ['-a'],
  command: [],
  builtin: [],
  nohup: [],
  time: [],
  nice: ['-n', '--adjustment'],
  timeout: ['-s', '--signal', '-k', '--kill-after'],
  caffeinate: ['-t', '-w'],
  arch: [],
  stdbuf: ['-i', '-o', '-e'],
};
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|mksh|fish)$/;
// What a shell runs itself, never a program PATH finds (Gemini's third
// review: `set -e` would otherwise deny a `set` in every PATH folder).
const BUILTINS = new Set(['.', ':', '[', 'alias', 'bg', 'break', 'builtin', 'cd', 'command', 'continue', 'declare', 'echo', 'eval', 'exec', 'exit', 'export', 'false', 'fg', 'getopts', 'hash', 'jobs', 'kill', 'let', 'local', 'popd', 'printf', 'pushd', 'pwd', 'read', 'readonly', 'return', 'set', 'shift', 'shopt', 'source', 'test', 'trap', 'true', 'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'wait']);

// Where a path with `..` in it leads as a shell takes it (up from where a
// link leads, not from where it is), and each link met on the way, the
// ones before a `..` too (Gemini's third review).
function physicalWay(base: string, word: string): { end: string; links: string[] } {
  const links: string[] = [];
  let at = path.isAbsolute(word) ? path.parse(word).root : base;
  for (const seg of word.split(/[\\/]/).filter((x) => x && x !== '.')) {
    if (seg !== '..') {
      at = path.join(at, seg);
      continue;
    }
    links.push(...linksOnTheWay(at).links);
    try {
      // (Not path.join, which would go up from the link's own name.)
      at = fs.realpathSync.native(`${at}${path.sep}..`);
    } catch {
      at = path.dirname(at);
    }
  }
  return { end: at, links: [...new Set([...links, ...linksOnTheWay(at).links])] };
}

// The simple commands a mail command runs, each with the folder its
// relative paths are from: the user's home, or where a `cd` (or `pushd`,
// or `env -C`) before it went. A wrapper's own words are dropped, and a
// shell's `-c` string is read as commands of its own, three deep.
// `program`: the program it runs, after any `VAR=value`.
// `searchPath`: a PATH the command set for it (`PATH=~/x:$PATH cmd`, or an
// `export PATH=...` before), with `$PATH` left for the runner's own.
type MailCommandPart = { words: string[]; program?: string; base: string; searchPath?: string };
function mailCommandParts(command: string, userHome: string, base = userHome, depth = 0, searchPath?: string): MailCommandPart[] {
  const tilde = (p: string) => (p === '~' || p.startsWith('~/') ? path.join(userHome, p.slice(1)) : p).replace(/^\$(?:HOME\b|\{HOME\})/, userHome);
  const out: MailCommandPart[] = [];
  const bases: string[] = [];
  // A PATH value as the shell expands it: `~` and $HOME in each part, and
  // $PATH as it was.
  const pathValue = (v: string, was: string | undefined) => v.split(':').map((d) => (/^\$(?:PATH\b|\{PATH\})$/.test(d) ? (was ?? '$PATH') : tilde(d))).join(':');
  for (const all of shellCommands(command)) {
    if (all[0] === `${GROUP}(`) {
      bases.push(base);
      continue;
    }
    if (all[0] === `${GROUP})`) {
      base = bases.pop() ?? base;
      continue;
    }
    let words = all;
    // `{ cd x; ...; }` runs in the same shell: a `cd` in it holds after it
    // (Codex's third review).
    if (words[0] === '{') {
      words = words.slice(1);
      if (!words.length) continue;
    }
    if (words.length === 1 && words[0] === '}') continue;
    let i = 0;
    // `env -C` changes folder for its own command only, as does a PATH set
    // in front of it.
    let here = base;
    let herePath = searchPath;
    // `export PATH=...`: for the rest of the command.
    if (words[0] === 'export' || words[0] === 'declare' || words[0] === 'typeset') {
      for (const w of words.slice(1)) if (w.startsWith('PATH=')) searchPath = pathValue(w.slice(5), searchPath);
      continue;
    }
    for (;;) {
      while (i < words.length && /^[A-Za-z_]\w*=/.test(words[i])) {
        if (words[i].startsWith('PATH=')) herePath = pathValue(words[i].slice(5), herePath);
        i++;
      }
      // `PATH=... ;` alone sets it for the rest.
      if (i >= words.length) {
        searchPath = herePath;
        break;
      }
      const name = path.basename(words[i] ?? '');
      const takes = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
      if (!takes || i >= words.length) break;
      // The wrapper is a program that runs too, found on PATH or named.
      out.push({ words: [words[i]], program: words[i], base: here, ...(herePath !== undefined ? { searchPath: herePath } : {}) });
      i++;
      // `timeout 30 cmd`: its duration is a word of its own.
      let durations = name === 'timeout' ? 1 : 0;
      while (i < words.length) {
        const w = words[i];
        if (takes.includes(w)) {
          if ((name === 'env' && (w === '-C' || w === '--chdir')) && words[i + 1]) here = path.resolve(here, tilde(words[i + 1]));
          i += 2;
        } else if (w.startsWith('-') && w !== '-') {
          const chdir = /^(?:--chdir=|-C)(.+)$/.exec(w);
          if (name === 'env' && chdir) here = path.resolve(here, tilde(chdir[1]));
          // `env -S 'python3 x.py'` splits its string into the command.
          if (name === 'env' && (w === '-S' || w === '--split-string') && words[i + 1] !== undefined) {
            words = [...words.slice(0, i), ...shellCommands(words[i + 1]).flat().filter((x) => !x.startsWith(GROUP)), ...words.slice(i + 2)];
            continue;
          }
          i++;
        } else if (name === 'env' && /^[A-Za-z_]\w*=/.test(w)) {
          if (w.startsWith('PATH=')) herePath = pathValue(w.slice(5), herePath);
          i++;
        }
        else if (durations && /^\d/.test(w)) {
          durations--;
          i++;
        } else break;
      }
    }
    if (i >= words.length) continue;
    const program = words[i];
    const rest = words.slice(i);
    if (program === 'cd' || program === 'pushd') {
      base = path.resolve(base, tilde(rest.find((w, n) => n > 0 && !w.startsWith('-')) ?? '~'));
      continue;
    }
    out.push({ words: rest, program, base: here, ...(herePath !== undefined ? { searchPath: herePath } : {}) });
    if (program && SHELLS.test(path.basename(program)) && depth < 3) {
      // The first option with a c in it (`-c`, `-lc`, `-ec`) takes the string.
      for (let n = 1; n < rest.length; n++) {
        if (!/^[-+]/.test(rest[n])) break;
        if (/^-[a-z]*c[a-z]*$/.test(rest[n]) && rest[n + 1] !== undefined) {
          out.push(...mailCommandParts(rest[n + 1], userHome, here, depth + 1, herePath));
          break;
        }
        // `-o pipefail`, `+O extglob`: an option that takes the next word.
        if (/^[-+][a-zA-Z]*[oO]$/.test(rest[n])) n++;
      }
    }
  }
  return out;
}

// Where a shell finds a program named without a folder: the first
// executable file of that name on PATH, and the folders before it on PATH,
// where one of that name made later would run instead.
// A relative folder on it (`PATH=./bin:$PATH`) is from where the command
// runs (`base`).
// An empty entry is that folder too, as a shell has it (a PATH of nothing
// at all has none).
function onPath(name: string, envPath: string | undefined, base: string): { found?: string; before: string[] } {
  const before: string[] = [];
  for (const entry of envPath ? envPath.split(path.delimiter) : []) {
    const dir = path.resolve(base, entry);
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) {
        fs.accessSync(file, fs.constants.X_OK);
        return { found: file, before };
      }
    } catch {
      // Not here.
    }
    before.push(dir);
  }
  return { before };
}

// Names that are code whatever they hold.
const CODE_NAME = /\.(?:py|pyw|js|mjs|cjs|ts|mts|cts|tsx|jsx|sh|bash|zsh|fish|rb|pl|pm|php|lua|swift|ps1|psm1|bat|cmd|applescript|scpt|awk|tcl|exs?)$/i;

// What a path names, opened without waiting (a FIFO swapped in for a file
// would otherwise hold the runner at open): a `script` by its name or its
// `#!`, some `other` file (a program, a config), or nothing to protect.
function fileKind(file: string): 'script' | 'other' | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    if (!fs.fstatSync(fd).isFile()) return undefined;
    if (CODE_NAME.test(file)) return 'script';
    const buf = Buffer.alloc(2);
    return fs.readSync(fd, buf, 0, 2, 0) === 2 && buf.toString('latin1') === '#!' ? 'script' : 'other';
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// As written, letter for letter: for leaving out what the data folder's own
// denial already covers, where folding case (as `inside` does, to refuse
// more) would leave out a different folder on a disk that tells them apart.
function exactlyInside(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

// Every link met on the way to what `p` names, each by its own path, and
// where it all ends up (as far as it exists). A link anywhere on the way
// counts, a folder's too: swapping `current` in `~/current/fetch.py`
// repoints the script as surely as swapping the file (both reviews of this,
// 11 Dec 2026).
function linksOnTheWay(p: string): { links: string[]; end: string } {
  const links: string[] = [];
  // The parts after the root: on Windows the root is C:\ and the drive
  // isn't a part (C:\C:\Users when joined back, CI 11 Dec 2026).
  const parts = (q: string) => q.slice(path.parse(q).root.length).split(path.sep).filter(Boolean);
  let rest = parts(path.resolve(p));
  let at = path.parse(path.resolve(p)).root;
  for (let hops = 0; rest.length && hops < 400; ) {
    const next = path.join(at, rest[0]);
    let to: string | undefined;
    try {
      if (fs.lstatSync(next).isSymbolicLink()) to = fs.readlinkSync(next);
    } catch {
      return { links, end: path.join(next, ...rest.slice(1)) };
    }
    if (to === undefined) {
      at = next;
      rest = rest.slice(1);
      continue;
    }
    hops++;
    links.push(next);
    const target = path.resolve(at, to);
    rest = [...parts(target), ...rest.slice(1)];
    at = path.parse(target).root;
  }
  // Links that go round in a circle lead nowhere: the path as written, and
  // each link once (never the root it was last reset to).
  return rest.length ? { links: [...new Set(links)], end: path.resolve(p) } : { links, end: at };
}

// Whether the user can swap the entry at `p` (make, remove or rename it in
// its folder): /tmp and /var on a Mac are links only root can change.
function swappable(p: string): boolean {
  try {
    fs.accessSync(path.dirname(p), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// What a thread below Full access may no more write than the data folder,
// outside it. `trees`: a file, or a folder with everything under it.
// `links`: a link on the way to one, itself only (not what's under the
// folder it names).
export type Outside = { trees: string[]; links: string[] };

// What the email watcher's commands (runner.json `mailWatch.command`,
// `watchCommand`, `markCommand`) run that isn't in the data folder: the
// runner runs them by itself, as its user, outside any sandbox, so a thread
// below Full access that could change one would run anything unasked
// (Codex's review of the email hold, 11 Dec 2026).
//
// Every file a command names by its path (absolute, `~/`, `$HOME/`, or from
// the user's home, where the commands run; a script's bare name there too)
// is protected, by its name, its real place and each link on the way. A
// script (by its name or its `#!`) brings its whole folder with it: what
// it imports from beside itself, a module planted there under a standard
// one's name, or a compiled copy (`__pycache__`), runs as surely as the
// script does. One named by its full path that isn't there yet is denied
// by its name, from the first folder on the way that's missing.
// Unless that folder is `shared`: the user's home or above it, the top of
// a git checkout, a `bin` folder, or the folder the watcher's threads start
// in (`mailWatch.folder`, `defaults.cwd`, as written) or one above those,
// where denying every write would stop ordinary work. Then only the file itself is
// protected. A command is read through a `cd` first, a wrapper, a
// shell's `-c` string and a program found on PATH (mailCommandParts,
// onPath). `unknown`: the commands no script was found in even so, which
// nothing here protects. The runner says both as it starts (main.ts).
//
// This is a guard on paths; mail-pins.ts fingerprints what it names, so a
// change by a side route isn't run. What a script loads from elsewhere
// (installed packages, a virtual environment) isn't covered by either
// (docs/protocol/outside.md).
export function mailScriptProtection(home: string, userHome: string = os.homedir(), envPath: string | undefined = process.env.PATH): Outside & { shared: string[]; unknown: string[]; folders: string[]; commands?: unknown[] } {
  const trees = new Set<string>();
  const links = new Set<string>();
  const shared = new Set<string>();
  const folderSet = new Set<string>();
  const unknown: string[] = [];
  // `commands`: runner.json's, from the same read (undefined: it couldn't
  // be read), so the pins judge what was protected.
  let commands: unknown[] | undefined;
  const done = () => ({ trees: [...trees], links: [...links], shared: [...shared], unknown, folders: [...folderSet], ...(commands ? { commands } : {}) });
  let json: ReturnType<typeof peekRunnerJson>;
  try {
    json = peekRunnerJson(home);
  } catch {
    return done();
  }
  const mw = json.mailWatch;
  commands = [mw?.command, mw?.watchCommand, mw?.markCommand];
  if (!mw || typeof mw !== 'object') return done();
  const dataDirs = [path.resolve(home), resolved(home)];
  const inData = (p: string) => dataDirs.some((d) => exactlyInside(p, d));
  const tilde = (p: string) => (p === '~' || p.startsWith('~/') || (path.sep === '\\' && p.startsWith('~\\')) ? path.join(userHome, p.slice(1)) : p);
  // Too much to deny whole, whatever led there: the root, the user's home
  // or a folder above it.
  const mine = resolved(userHome);
  const tooWide = (p: string) => path.dirname(p) === p || inside(mine, p) || inside(path.resolve(userHome), p);
  // Whether other work shares a script's folder. Only by what a thread
  // below Full access can't change once the folder is denied: the names in
  // runner.json as written (never where a link at one leads: swapping the
  // start folder for a link to the scripts' folder would otherwise undo its
  // protection), the folder's own name, and a `.git` straight in it or in
  // a folder straight in it (one in a folder above could be made by
  // anyone, to the same end: Gemini's review, 11 Dec 2026). So a script in
  // a checkout's subfolder brings that subfolder.
  const busy = [mw.folder, json.defaults?.cwd].filter((f): f is string => typeof f === 'string' && f.length > 0).map((f) => path.resolve(userHome, tilde(f)));
  // A folder of checkouts (`~/dev`) is shared too: a `.git` one folder down.
  const holdsCheckouts = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).some((d) => d.isDirectory() && fs.existsSync(path.join(dir, d.name, '.git')));
    } catch {
      return false;
    }
  };
  const isShared = (dir: string) => tooWide(dir) || busy.some((b) => inside(b, dir)) || /^(?:s?bin|\.bin|shims)$/i.test(path.basename(dir)) || fs.existsSync(path.join(dir, '.git')) || holdsCheckouts(dir);
  const exists = (p: string) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  for (const key of ['command', 'watchCommand', 'markCommand'] as const) {
    const command = mw[key];
    if (typeof command !== 'string' || !command.trim()) continue;
    let script = false;
    for (const part of mailCommandParts(command, userHome)) {
      let words = part.words;
      let program = part.program;
      // A program named without a folder is the one PATH finds (the runner's
      // own PATH, which the command runs with): that file, and its name in
      // each folder before it on PATH, where one made later would run instead.
      if (program && !/[\\/]/.test(program) && !/^[A-Za-z_]\w*=/.test(program) && !BUILTINS.has(program) && program.length < 256) {
        // (A PATH the command sets to nothing is its own folder, as a
        // shell has it: Codex's fifth review.)
        const own = part.searchPath === undefined ? undefined : part.searchPath.replace(/\$PATH/g, envPath ?? '') || '.';
        const where = onPath(program, own ?? envPath, part.base);
        for (const dir of where.before) {
          const shadow = path.join(dir, program);
          // Whatever's there now (nothing, a file that can't run, a link to
        // nothing) could become one; a PATH folder that isn't there yet
        // could be made, from the first folder on the way that's missing.
        if (inData(shadow)) continue;
        if (exists(dir)) {
          if (swappable(shadow)) trees.add(shadow);
          const way = linksOnTheWay(shadow);
          for (const l of way.links) if (!inData(l) && swappable(l)) links.add(l);
          // A PATH folder that's a link: the name where it leads too, and
          // the first folder there that's missing (Gemini's fourth review).
          if (way.end !== shadow && !inData(way.end) && !tooWide(way.end)) {
            let gone = way.end;
            while (path.dirname(gone) !== gone && !exists(path.dirname(gone))) gone = path.dirname(gone);
            if (exists(path.dirname(way.end))) trees.add(way.end);
            else if (!tooWide(gone)) trees.add(gone);
          }
          continue;
        }
        let missing = dir;
        while (path.dirname(missing) !== missing && !exists(path.dirname(missing))) missing = path.dirname(missing);
        trees.add(shadow);
        if (!tooWide(missing)) trees.add(missing);
        }
        if (where.found) {
          words = [where.found, ...words.slice(1)];
          program = where.found;
        }
      }
      // A word, and what follows an `=` in it (`--config=/x`, `VAR=/x`): a
      // shell keeps `=` in a file's name, so both are tried.
      const tries = words.flatMap((w) => (w.includes('=') ? [w, w.slice(w.indexOf('=') + 1)] : [w]));
      for (const raw of tries) {
        const word = tilde(raw.replace(/^\$(?:HOME\b|\{HOME\})/, userHome));
        if (!word || word.length > 4096 || word.includes('\0')) continue;
        const named = /[\\/]/.test(word);
        // A bare name is a file only when it reads as a script: `python3
        // fetch.py` runs the one in the user's home (or where a `cd` went).
        if (!named && !CODE_NAME.test(word)) continue;
        // `current/../x.py` through a link: the shell goes up from where
        // the link leads, not from where it is.
        let written = path.resolve(part.base, word);
        const before: string[] = [];
        if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(word)) {
          const phys = physicalWay(part.base, word);
          written = phys.end;
          before.push(...phys.links);
        }
        const way = linksOnTheWay(written);
        way.links = [...new Set([...before, ...way.links])];
        const real = resolved(written);
        const add = (p: string) => {
          if (!inData(p) && !tooWide(p)) trees.add(p);
        };
        // A script's folder as the disk has it, and the folder of the name
        // it runs by when that's another (the script is a link, or reached
        // through one): `$(dirname "$0")` and a script's own `__file__` are
        // the name's folder.
        const folders = (file: string) => {
          for (const dir of new Set([path.dirname(file), resolved(path.dirname(written))])) {
            if (inData(dir)) continue;
            if (isShared(dir)) shared.add(file);
            else {
              trees.add(dir);
              folderSet.add(dir);
            }
          }
        };
        const kind = fileKind(written);
        if (!kind) {
          // Not there yet (or a link to nothing): what the command runs once
          // something makes it, when it's named by its full path and reads
          // as a script, or is the command's first word (the program
          // itself). Its folder as for any script, and the first folder on
          // the way that isn't there, so nothing below Full access makes one
          // (as a link to elsewhere, say).
          // (Relative too, from where a `cd` went, as a word of its own.)
        if (!(CODE_NAME.test(word) || raw === program) || !(path.isAbsolute(word) || (part.base !== userHome && !/^-|=/.test(raw)))) continue;
          let there = true;
          try {
            fs.statSync(written);
          } catch {
            there = false;
          }
          if (there) continue;
          script = true;
          for (const l of way.links) if (!inData(l) && swappable(l)) links.add(l);
          let missing = way.end;
          while (path.dirname(missing) !== missing && !exists(path.dirname(missing))) missing = path.dirname(missing);
          add(missing);
          add(way.end);
          if (!exists(written)) add(written);
          if (exists(path.dirname(way.end))) folders(way.end);
          continue;
        }
        for (const l of way.links) if (!inData(l) && swappable(l)) links.add(l);
        for (const p of [written, real, way.end]) add(p);
        if (kind !== 'script') continue;
        script = true;
        folders(real);
      }
    }
    if (!script) unknown.push(key);
  }
  for (const l of links) trees.delete(l);
  return done();
}

// Where the links straight in the data folder lead: a file or folder of the
// runner's that's a link to somewhere else is read through the link, so
// its target is the runner's data, and denying writes to the data folder
// alone left the target open (Codex's review, 11 Dec 2026). The real place
// at the end, and each link on the way to it. Not one that leads to the
// user's home or above, which can't be denied whole. (A linked runner.json
// itself the runner replaces with a plain copy as it reads it: config.ts,
// ownRunnerJson.)
function linkTargets(home: string, userHome: string): Outside {
  const trees = new Set<string>();
  const links = new Set<string>();
  const dataDirs = [path.resolve(home), resolved(home)];
  const inData = (p: string) => dataDirs.some((d) => exactlyInside(p, d));
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(home, { withFileTypes: true });
  } catch {
    return { trees: [], links: [] };
  }
  const mine = resolved(userHome);
  for (const d of names) {
    if (!d.isSymbolicLink()) continue;
    // From the folder's real place: a relative link is read from there.
    const way = linksOnTheWay(path.join(dataDirs[1], d.name));
    for (const l of way.links) if (!inData(l) && swappable(l)) links.add(l);
    // Where it ends, or the first folder on the way that isn't there (so
    // nothing below Full access makes one, as a link to elsewhere).
    let end = way.end;
    const there = (p: string) => {
      try {
        fs.lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };
    while (path.dirname(end) !== end && !there(path.dirname(end))) end = path.dirname(end);
    if (inData(end) || path.dirname(end) === end || inside(mine, end)) continue;
    trees.add(end);
  }
  return { trees: [...trees], links: [...links] };
}

// The email watcher's standing decisions (runner.json `mailWatch.decisions`):
// what it may do with an email by itself, so a thread below Full access
// that wrote one there could have a crafted email acted on. Each file
// alone (never its folder: a memory folder is other work's too), by its
// name, its real place and each link on the way; one not there yet by its
// name. The runner also only takes a change to one it can vouch for
// (mail-pins.ts).
export function mailDecisionFiles(home: string, userHome: string = os.homedir()): string[] {
  let json: ReturnType<typeof peekRunnerJson>;
  try {
    json = peekRunnerJson(home);
  } catch {
    return [];
  }
  const files = json.mailWatch && typeof json.mailWatch === 'object' && Array.isArray(json.mailWatch.decisions) ? json.mailWatch.decisions : [];
  return decisionPaths(files, userHome).filter((p): p is string => p !== undefined);
}

// Each entry of `mailWatch.decisions` as a path (undefined: not one), the
// one way the guard, the pins and the watcher read them.
export function decisionPaths(files: unknown[], userHome: string = os.homedir()): (string | undefined)[] {
  return files.map((f) => (typeof f === 'string' && f.trim().length > 0 && f.length < 4096 && !f.includes('\0') ? path.resolve(userHome, f === '~' || f.startsWith('~/') ? path.join(userHome, f.slice(1)) : f) : undefined));
}

function mailDecisionProtection(home: string, userHome: string = os.homedir()): Outside {
  const trees = new Set<string>();
  const links = new Set<string>();
  const dataDirs = [path.resolve(home), resolved(home)];
  const inData = (p: string) => dataDirs.some((d) => exactlyInside(p, d));
  const mine = resolved(userHome);
  const tooWide = (p: string) => path.dirname(p) === p || inside(mine, p) || inside(path.resolve(userHome), p);
  for (const file of mailDecisionFiles(home, userHome)) {
    const way = linksOnTheWay(file);
    for (const l of way.links) if (!inData(l) && swappable(l)) links.add(l);
    // And the first folder on the way that isn't there, so nothing below
    // Full access makes one (as a link to elsewhere).
    let missing = way.end;
    const there = (p: string) => {
      try {
        fs.lstatSync(p);
        return true;
      } catch {
        return false;
      }
    };
    while (path.dirname(missing) !== missing && !there(path.dirname(missing))) missing = path.dirname(missing);
    for (const p of [file, resolved(file), way.end, missing]) if (!inData(p) && !tooWide(p)) trees.add(p);
  }
  for (const l of links) trees.delete(l);
  return { trees: [...trees], links: [...links] };
}

// Everything outside the data folder that a thread below Full access may no
// more write than the folder itself: where its links lead, what the
// email watcher runs, and its standing decisions. Claude's file tools are
// refused them (denySecrets), auto mode's rules name them
// (auto-mode-rules.ts), and the other CLIs' writes ask (writeRunsAsCode).
// Never throws: what can't be read protects nothing more.
export function protectedOutside(home: string, userHome: string = os.homedir()): Outside {
  try {
    const linked = linkTargets(home, userHome);
    const mail = mailScriptProtection(home, userHome);
    const decisions = mailDecisionProtection(home, userHome);
    return { trees: [...new Set([...linked.trees, ...mail.trees, ...decisions.trees])], links: [...new Set([...linked.links, ...mail.links, ...decisions.links])] };
  } catch {
    return { trees: [], links: [] };
  }
}

// Whether `file` (as written, from `cwd`) is one of those, or in one.
export function inProtectedOutside(file: string, home: string, cwd?: string, userHome: string = os.homedir()): boolean {
  const { trees, links } = protectedOutside(home, userHome);
  if (!trees.length && !links.length) return false;
  const written = abs(file, cwd);
  const real = resolved(file, cwd);
  // And where a link to something not there yet leads: a Write through
  // `notes.txt -> <scripts>/json.py` makes the module (Opus's review).
  const made = offDataVolume(canonicalPath(written));
  if (trees.some((p) => [real, made].some((r) => inside(r, resolved(p)) || inside(r, p)) || inside(written, p))) return true;
  // A link by its own name: the folder it's in as the disk has it, and its name.
  const entry = path.join(resolved(path.dirname(written)), path.basename(written));
  return links.some((l) => same(written, l) || same(entry, l) || same(entry, path.join(resolved(path.dirname(l)), path.basename(l))));
}

const OUTSIDE_REASON = "Threadbear runs or reads this file by itself (the email watcher's script or its standing decisions, or where a link in its data folder leads), so it can't be changed from a thread without Full access. To add a rule, use the propose_rule tool if you have it; otherwise ask the user to switch this thread to Full access, or to make the change themselves.";

// The variables every thread is given for the data dir (threadEnv in
// restart.ts), the old names too, as each shell writes them: bash's $X
// and ${X}, PowerShell's $env:X, ${env:X} and $($env:X), and cmd's %X%
// and !X!.
const GIVEN = ['THREADBEAR_HOME', 'THREADBEAR_RUNNER_HOME', 'THREADBARE_HOME', 'THREADBARE_RUNNER_HOME'].flatMap((v) => [`$${v}`, `\${${v}}`, `$env:${v}`, `\${env:${v}}`, `$($env:${v})`, `%${v}%`, `!${v}!`]);

// The data dir as a path, as written: its own spelling, from the home
// folder (~, $HOME, ${HOME}), and on Windows as Git Bash writes a drive
// (/c/Users/...).
function asPaths(p: string, userHome: string = os.homedir()): string[] {
  return [p, p.replace(userHome, '~'), p.replace(userHome, '$HOME'), p.replace(userHome, '${HOME}'), ...gitBashForm(p)];
}

// The reason a call is denied, or undefined if it's fine. `home` is the
// runner's data dir.
export function denySecrets(tool: string, input: Record<string, unknown>, home: string, cwd?: string): string | undefined {
  const secrets = path.join(home, 'secrets');
  // Claude on Windows can have a PowerShell tool as well as Bash; the runner
  // turns it off (adapter.ts), and if one gets through it's checked the same.
  // Monitor runs a shell command too (input.command), like Bash.
  if (tool === 'Bash' || tool === 'PowerShell' || tool === 'Monitor') {
    const command = typeof input.command === 'string' ? input.command : '';
    const readings = commandSpellings(command);
    for (const c of readings) {
      // The token file's name first, before anything below folds a letter:
      // NFC and lower-casing both turn the Kelvin sign (K, U+212A) into a K,
      // and `runner-tokenK` (which a shell's ${x%K} cuts back to the file's
      // name) lost its word boundary that way (cross-lab review, 11 Nov 2026).
      if (/\brunner-token\b|claude-year-[a-f0-9]{64}\.json/i.test(c) || slashed(c).includes(TOKEN_FILE)) return REASON;
    }
    // Then the ways a shell writes the same folder: `/./` and `//`, an accent
    // as one character or two, and in any letters (see `same`). Checked as
    // written and also with `${X:-y}` or `${X%y}` read as `${X}`, which names
    // the same folder whenever X is set; as written too, as the fallback can
    // hold the path itself (`${X:-$THREADBEAR_HOME/secrets/...}`). The
    // modifier can hold a `$` (`${THREADBEAR_HOME:-$HOME}`) and is bounded,
    // so the match stays linear; a longer one gets past, as any spelling a
    // pattern doesn't know does. Each is checked without NFC as well, as NFC
    // can join an accent onto the s of secrets that the shell then cuts off
    // (`${p%<accent>}`, the third pass).
    const tidy = (c: string) => c.replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/');
    const spellings = readings
      .flatMap((c) => [c, c.replace(/\$\{(\w+)(?!\w)[^}\n]{0,300}\}/g, '${$1}')])
      .flatMap((c) => [tidy(c).toLowerCase(), fold(tidy(c))])
      .filter((c, i, all) => all.indexOf(c) === i);
    const forms = [
      ...asPaths(secrets),
      // And as the disk has it (/tmp/tb is /private/tmp/tb on a Mac).
      ...asPaths(resolved(secrets)),
      ...GIVEN.map((v) => `${v}/secrets`),
      // Its usual name, under any folder: on a Mac, Application Support; on
      // Windows, %LOCALAPPDATA% (and %APPDATA%, where Keith's fork kept it).
      'Threadbear/secrets',
    ].map(slashed);
    if (spellings.some((c) => forms.some((f) => c.includes(f)))) return REASON;
    // Those variables in any other syntax: PowerShell's $($env:X), cmd's
    // delayed !X!, [Environment]::GetEnvironmentVariable('X'). The name, then
    // only punctuation, then the folder (Codex's review, 18 Nov 2026).
    const varThen = /\b(?:threadbear|threadbare)_(?:runner_)?home\W{0,40}?\/(?:secrets\b|\S*[*?[])/;
    if (spellings.some((c) => varThen.test(c))) return REASON;
    // A name Windows made for a long one (8.3): Threadbear is THREAD~1 and
    // runner-token RUNNER~1, so a command can name `THREAD~1\secrets\RUNNER~1`
    // without either word (Keith's fork, 10 Nov 2026). A data folder's short
    // name counts before its secrets folder (or a wildcard) wherever it is:
    // THREAD~1, or the short form of the data folder's own name when it's
    // somewhere else (D:\TB-Data is TBDATA~1; Codex's review). RUNNER~1
    // counts in a secrets folder, or run from inside one, as runner~1 is
    // Git's revision syntax too (git diff runner~1 -- secrets.ts).
    // Windows' rule: spaces and dots dropped, +,;=[] as _, the first six.
    // The stem is from the name before its last dot (D:\\TB.data is
    // TB~1.DAT, Codex's fourth review).
    const base = path.basename(home).toLowerCase();
    const dot = base.lastIndexOf('.');
    const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/[\s.]/g, '').replace(/[+,;=[\]]/g, '_').slice(0, 6);
    const names = ['thread', ...(stem && stem !== 'thread' ? [stem.replace(/[^\w]/g, '\\$&')] : [])].join('|');
    // With the first three letters after the last dot as its extension
    // (D:\\Threadbear.data is THREAD~1.DAT, Codex's third review).
    const short = new RegExp(`(?:^|/)(?:${names})~\\d+(?:\\.[^/\\s.]{1,3})?/(?:secrets\\b|secret~\\d|\\S*[*?[])`);
    const inSecrets = cwd !== undefined && inside(resolved(cwd), resolved(secrets));
    const token = inSecrets ? /(?:^|[\s/=])runner~\d/ : /(?:^|[\s/=])(?:secrets|secret~\d+)\/runner~\d/;
    if (spellings.some((c) => short.test(c) || token.test(c))) return REASON;
    const wild = /[*?[]/.test(command);
    if (wild && listLegacyTokenPaths(home).length) {
      const dirs = listLegacyTokenPaths(home).flatMap((file) => asPaths(path.dirname(file))).map(slashed);
      if (spellings.some((c) => c.includes('claude_config_dir') || dirs.some((d) => c.includes(d + '/')))) return REASON;
    }
    if (path.sep === '\\' && spellings.some((c) => /\bthread~\d+\.jso\b/.test(c))) return REASON;
    // The data dir named with a wildcard after it reaches the same files
    // without those words (secr*/*).
    const dataDir = [...asPaths(home), ...asPaths(resolved(home)), ...GIVEN, 'Application Support/Threadbear', 'AppData/Local/Threadbear', 'AppData/Roaming/Threadbear', '%LOCALAPPDATA%/Threadbear', '$env:LOCALAPPDATA/Threadbear', '%APPDATA%/Threadbear', '$env:APPDATA/Threadbear'].map(slashed);
    if (wild && spellings.some((c) => dataDir.some((d) => c.includes(d)))) return REASON;
    return undefined;
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const tools = home;
    for (const k of PATH_KEYS) {
      const value = input[k];
      if (typeof value !== 'string') continue;
      // A share is refused below before anything resolves it: looking one
      // up waits on the network and sends this machine's credentials.
      if (path.sep === '\\' && plain(abs(value, cwd)).startsWith('\\\\')) return SHARE_REASON;
      if ((inside(resolved(value, cwd), resolved(tools)) || inside(abs(value, cwd), tools) || inside(offDataVolume(canonicalPath(abs(value, cwd))), resolved(tools)))) return "The runner's data files cannot be changed directly from a thread without Full access. Use Threadbear's tools to change its state.";
      if (inProtectedOutside(value, home, cwd)) return OUTSIDE_REASON;
    }
  }
  const target = resolved(secrets);
  // And the copies of repositories' git config (protectedRunnerPaths): no
  // file tool reads them either.
  const copies = path.join(home, 'runner', 'git-snapshots');
  const copiesTarget = resolved(copies);
  const tokens = listProtectedTokenPaths(home);
  const answers = paths.answers(home);
  const answersReal = resolved(answers);
  for (const k of PATH_KEYS) {
    const v = input[k];
    if (typeof v !== 'string' || !v) continue;
    const written = abs(v, cwd);
    // A share as written is refused before anything looks it up: resolving
    // \\\\192.168.1.77\\... waited on the network for seconds (CI, 18 Nov).
    if (path.sep === '\\' && plain(written).startsWith('\\\\')) return SHARE_REASON;
    const real = resolved(v, cwd);
    if ([real, written, offDataVolume(canonicalPath(written))].some((file) => fold(plain(path.basename(file))).includes(TOKEN_FILE))) return REASON;
    if (tokens.some((file) => inside(real, file) || inside(written, file))) return REASON;
    if (inside(real, target) || inside(written, secrets) || inside(real, copiesTarget) || inside(written, copies)) return REASON;
    // Where a link not yet leading anywhere would write too (canonicalPath).
    if (inside(real, answersReal) || inside(written, answers) || inside(offDataVolume(canonicalPath(written)), answersReal)) return ANSWERS_REASON;
    // On Windows, a share (\\host\share\...) can be any folder of this PC's
    // by a name of its own (C:\Users\me shared as Profile), and a mapped
    // drive resolves to one: no spelling of the data folder says which. So
    // without Full access, a file tool doesn't reach through one at all
    // (Codex's review, 18 Nov 2026).
    if (path.sep === '\\' && [real, written].some((p) => plain(p).startsWith('\\\\'))) return SHARE_REASON;
  }
  // A Glob or Grep from the data dir itself reaches the folder whatever its
  // pattern says. From further up, a Glob only lists names, so it's refused
  // when its pattern names the folder; a Grep reads what's in every file it
  // passes, and its glob, not its pattern, picks the files (`pattern: "."`
  // with `glob: "Threadbear/secrets/runner-token"` printed the token, cross-lab
  // review, 11 Nov 2026), so it's refused whenever the folder is under it.
  if (tool === 'Glob' || tool === 'Grep') {
    const base = typeof input.path === 'string' && input.path ? input.path : (cwd ?? '.');
    // The folder it searches whether or not it was named: with no path,
    // it's the thread's own, which can be a share too (Codex's review).
    if (path.sep === '\\' && plain(path.resolve(cwd ?? process.cwd(), base)).startsWith('\\\\')) return SHARE_REASON;
    const dir = resolved(base, cwd);
    if (path.sep === '\\' && plain(dir).startsWith('\\\\')) return SHARE_REASON;
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    // From a higher ancestor, a flat Glob can only list names at that level.
    const recursive = tool === 'Grep' || /[\\/]/.test(pattern) || pattern.includes('**');
    if (fold(pattern).includes(TOKEN_FILE) || fold(String(input.glob ?? '')).includes(TOKEN_FILE)) return GREP_REASON;
    if (tokens.some((file) => inside(dir, file) || same(dir, path.dirname(file)) || (recursive && (inside(file, dir) || inside(file, abs(base, cwd)))))) return GREP_REASON;
    if (same(dir, resolved(home))) return REASON;
    if (inside(target, dir) && (tool === 'Grep' || /\bsecrets\b|runner-token/i.test(pattern))) return GREP_REASON;
    if (tool === 'Grep' && (inside(copiesTarget, dir) || inside(dir, copiesTarget))) return GREP_REASON;
    // The answers folder: from it or under it; a Grep from above it; a Glob
    // whose pattern names it (`.asked-*/*` from above, or its own path), as
    // for secrets/: an answer's random name is what keeps it another
    // thread's. Not a Grep's pattern, which is text to find ("masked"), nor
    // a Glob that only passes through, which lists names its pattern
    // matches: the same-user boundary's (SECURITY.md).
    if (inside(dir, answersReal) || (tool === 'Grep' && inside(answersReal, dir)) || (tool === 'Glob' && /\.asked-/i.test(pattern))) return ANSWERS_REASON;
  }
  return undefined;
}
