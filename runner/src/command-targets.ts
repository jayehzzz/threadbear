// Whether a command a saved "Always allow" rule covers still names the files
// it did when Mike allowed it. A rule is text (a Codex or ACP command's argv
// in its folder, a Claude Bash rule), and a repo can change what that text
// reaches without changing the text: pull in a link where a file or folder
// was, and `rm docs/sub/x` or `touch docs/sub/x` acts on a file outside the
// folder through `docs`, or `cat docs/x` reads one (Daybreak 252). So every
// time a rule would answer a command, each word of it is walked on the disk
// as a path, part by part, and the rule only answers when the command is
// `bound`: no word goes through a link (other than one the system made) or
// ends at a file with a second name (a hard link), which is `link`, and nothing about what it names is beyond
// the words (a variable, a glob, a program running a script of its own, a
// link followed inside a folder), which is `unknown`. Either way it asks
// again on a card, as a command no rule covers does; after `link` the card
// is Mike's alone, since Auto's reviewer would see only the same words.
//
// The files themselves aren't pinned: a file the agent rewrites, or a folder
// deleted and made again, is a new inode but the same place in the folder,
// and a rule that stopped at every rewrite would be no rule at all. What a
// repo can't do through a pull is reach outside by a real path: only a link
// does that, and git never makes hard links.
import fs from 'node:fs';
import path from 'node:path';
import { IS_WINDOWS, isLocalPath } from './platform.ts';

export type Bound = 'bound' | 'unknown' | 'link';
const RANK: Record<Bound, number> = { bound: 0, unknown: 1, link: 2 };
const worse = (a: Bound, b: Bound): Bound => (RANK[b] > RANK[a] ? b : a);

const SEP = IS_WINDOWS ? /[\\/]/ : /\//;

// A link or a second name only the system could have made: owned by root,
// with every folder above it, up to `/`, root's and nobody else's to write
// to. A repo's folder never is, so a root-owned folder a container left in
// one (Docker on Linux) isn't the system's.
function systemMade(file: string, st: fs.Stats): boolean {
  // A runner running as root makes its pulls' links root's too.
  if (IS_WINDOWS || st.uid !== 0 || process.getuid?.() === 0) return false;
  try {
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      const d = fs.statSync(dir);
      if (d.uid !== 0 || (d.mode & 0o022) !== 0) return false;
      if (path.dirname(dir) === dir) return true;
    }
  } catch {
    return false;
  }
}

// How much one check may look at the disk, so a command an agent proposes
// can't keep the runner walking (a long word of many parts): past it,
// `unknown`.
const STEPS = 20000;
let steps = STEPS;

// Folders where a lookup goes to another machine (macOS's automounts),
// checked as the walk reaches them, however the path got there (`//net`,
// `x/../../net`). Elsewhere `/home` is where folders are.
const REMOTE = process.platform !== 'darwin' ? undefined : /^\/(?:System\/Volumes\/Data\/)?(?:net|Network|home)(?:\/|$)/i;

// One path, as a program would open it from `cwd`, walked part by part as
// the disk has it. A link the system made is followed; one anyone else made
// is `link`, even one that stays in the folder (`CLAUDE.md -> AGENTS.md`):
// pointed at `.env`, `.git/hooks` or `.threadbear`, it reaches a file the
// rule was never for. A file with a second name is `link` unless the system
// made it. `..` is
// taken as the disk does, from where the parts before it really are. A part
// that isn't there is walked on as a folder the command might make (`mkdir
// -p a/../link/x` makes `a`, then goes through `link`). A path to another
// machine (a share, macOS's /net) is `unknown` without being looked up.
// `noFollowLast`: the program acts on a link at the end itself (`rm`).
function pathBound(word: string, cwd: string, noFollowLast = false): Bound {
  if (!word) return 'bound';
  if (!isLocalPath(word) || /^\/(?:net|Network)(?:\/|$)/i.test(word)) return 'unknown';
  // The process's own files (`> /dev/stderr`).
  if (/^\/dev\/(?:std(?:in|out|err)|fd\/\d+)$/.test(word)) return 'bound';
  // Git Bash's `/c/...` is a drive on Windows.
  if (IS_WINDOWS && /^\/[A-Za-z](?:\/|$)/.test(word)) return 'unknown';
  const top = path.parse(path.resolve(cwd)).root;
  let cur = path.isAbsolute(word) ? path.parse(word).root || top : cwd;
  const parts = (path.isAbsolute(word) ? word.slice(path.parse(word).root.length) : word).split(SEP);
  let last: { file: string; st: fs.Stats } | undefined;
  let hops = 0;
  while (parts.length) {
    const part = parts.shift()!;
    if (part === '' || part === '.') continue;
    if (--steps < 0 || cur.length > 4096) return 'unknown';
    if (part === '..') cur = path.dirname(cur);
    else {
      const next = path.join(cur, part);
      if (REMOTE?.test(next)) return 'unknown';
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(next);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ENAMETOOLONG') return 'unknown';
      }
      if (st?.isSymbolicLink() && noFollowLast && !parts.some((p) => p !== '' && p !== '.') && !/[\\/]$/.test(word)) return 'bound';
      if (st?.isSymbolicLink()) {
        if (++hops > 40) return 'unknown';
        if (!systemMade(next, st) || st.nlink !== 1) return 'link';
        let to: string;
        try {
          to = fs.readlinkSync(next);
        } catch {
          return 'unknown';
        }
        if (path.isAbsolute(to)) cur = path.parse(to).root || top;
        parts.unshift(...(path.isAbsolute(to) ? to.slice(path.parse(to).root.length) : to).split(SEP));
        last = undefined;
        continue;
      }
      cur = next;
      last = st ? { file: next, st } : undefined;
    }
  }
  if (last && !last.st.isDirectory() && last.st.nlink > 1 && !noFollowLast && !systemMade(last.file, last.st)) return 'link';
  return 'bound';
}

// Each place a word could name a file: itself, each piece of it between
// spaces (a quoted script or message), and in each piece what comes before
// and after any of `= @ : , ; < >` (`--file=x`, `f=@x;type=y`, `data:/x`),
// and for a short option what follows each of its letters (options cluster:
// `-Dox`).
// Null for a word too long to read this way. `pieces`: those from between
// spaces, which a plain program takes as text (a message), not a path: a
// link there makes the command not known rather than Mike's alone, so a
// commit message naming `CLAUDE.md -> AGENTS.md` isn't held.
function candidates(word: string): { whole: string[]; pieces: string[] } | null {
  if (word.length > 8192) return null;
  const split = (piece: string, out: Set<string>) => {
    out.add(piece);
    for (let i = 0; i < piece.length; i++) {
      if (!'=@:,;<>'.includes(piece[i]!)) continue;
      out.add(piece.slice(0, i));
      out.add(piece.slice(i + 1));
    }
    for (const bit of piece.split(/[=@:,;<>]/)) out.add(bit);
    if (/^-[^-]/.test(piece) && piece.length <= 256) for (let i = 2; i < piece.length; i++) out.add(piece.slice(i));
  };
  const whole = new Set<string>();
  split(word, whole);
  const pieces = new Set<string>();
  // The whole word as well as its pieces: `--file=my dir/x` names `my dir/x`.
  if (/\s/.test(word)) for (const piece of word.split(/\s+/)) split(piece, pieces);
  for (const c of whole) pieces.delete(c);
  if (whole.size + pieces.size > 4000) return null;
  // On Windows a `:` past a drive is a stream or a drive-relative path: its
  // pieces are walked instead.
  const keep = (c: string) => !IS_WINDOWS || !/:/.test(c.replace(/^[A-Za-z]:(?=[\\/])/, ''));
  return { whole: [...whole].filter(keep), pieces: [...pieces].filter(keep) };
}

function walk(words: readonly string[], bases: readonly string[], noFollowLast = false): Bound {
  let b: Bound = 'bound';
  for (const w of words) {
    const c = candidates(w);
    if (!c) {
      b = worse(b, 'unknown');
      continue;
    }
    for (const base of bases) {
      for (const one of c.whole) if ((b = worse(b, pathBound(one, base, noFollowLast))) === 'link') return b;
      for (const one of c.pieces) b = worse(b, pathBound(one, base) === 'bound' ? 'bound' : 'unknown');
    }
  }
  return b;
}

// Programs that name a file by itself: into a folder given as the last word
// (`cp a dir/` writes `dir/a`), or from a URL. `cp -R` into a folder
// writes names no word shows.
const INTO_FOLDER = new Set(['cp', 'ln', 'install']);
const NO_FOLLOW_LAST = new Set(['rm', 'unlink', 'rmdir', 'readlink']);
// A message's words aren't paths: `git commit -m`, `gh pr create --body`.
// A word that is itself an option's value (`-t -t x`) takes no value.
function messageAt(argv: readonly string[], i: number): boolean {
  if (i < 1) return false;
  const n = name(argv[0] ?? '');
  const sub = argv.slice(1).find((w) => !w.startsWith('-'));
  const prev = argv[i - 1]!;
  const w = argv[i]!;
  if (n === 'git' && sub && ['commit', 'tag', 'merge', 'notes', 'stash'].includes(sub)) return /^--message=|^-m./.test(w) || ((prev === '-m' || prev === '--message') && !messageAt(argv, i - 1));
  if (n === 'gh' && sub && ['pr', 'issue', 'release'].includes(sub)) return /^--(?:title|body)=/.test(w) || (['--title', '-t', '--body', '-b'].includes(prev) && !messageAt(argv, i - 1));
  return false;
}

// The words of one program's command, as the files it acts on: the program
// word itself is what runs, not a file it opens (a rule for it trusts what
// runs, and a repo can change that without a link), and is left out.
function walkArgv(argv: readonly string[], bases: readonly string[]): Bound {
  const n = name(argv[0] ?? '');
  const words = argv.slice(1).filter((_, i) => !messageAt(argv, i + 1));
  let b = walk(words, bases, NO_FOLLOW_LAST.has(n));
  if (b === 'link') return b;
  const ops = argv.slice(1).filter((w) => !w.startsWith('-'));
  if (INTO_FOLDER.has(n) && argv.some((w) => /^-[^-]*t/.test(w) || longIs(w, ['--target-directory']))) return worse(b, 'unknown');
  if (INTO_FOLDER.has(n) && ops.length >= 2) {
    const dest = ops.at(-1)!;
    for (const base of bases) {
      let isDir = false;
      try {
        isDir = fs.statSync(path.resolve(base, dest)).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) continue;
      if (n === 'cp' && argv.some((w) => /^-[^-]*[rRa]/.test(w) || longIs(w, ['--recursive', '--archive']))) return worse(b, 'unknown');
      for (const src of ops.slice(0, -1)) b = worse(b, walk([`${dest}/${path.basename(src)}`], [base]));
    }
  }
  if ((n === 'curl' && argv.some((w) => /^-[^-]*[OJ]/.test(w) || longIs(w, ['--remote-name', '--remote-name-all', '--remote-header-name', '--output-dir']))) || n === 'wget' || n === 'split' || n === 'csplit') return worse(b, 'unknown');
  return b;
}

const name = (w: string): string => (w.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
const shortHas = (w: string, letters: string): boolean => /^-[^-]/.test(w) && [...letters].some((c) => w.slice(1).includes(c));
// A long option or any prefix of it GNU's getopt would take (`--deref`,
// `--targ`).
const longIs = (w: string, names: readonly string[]): boolean => {
  if (!w.startsWith('--')) return false;
  const given = w.split('=')[0]!;
  return names.some((n) => n === given || (given.length >= 3 && n.startsWith(given)));
};

// Programs that, told to, follow links they find inside a folder they're
// given (or `.`): only the words are walked, so with these options a rule
// can't vouch for the command. `tar` takes its letters without a dash too;
// `zip` follows links unless told not to, and `diff -r` always does.
const FOLLOWS_INSIDE: Record<string, { short: string; long: string[]; noDash?: true }> = {
  grep: { short: 'RSO', long: ['--dereference-recursive'] },
  egrep: { short: 'RSO', long: ['--dereference-recursive'] },
  fgrep: { short: 'RSO', long: ['--dereference-recursive'] },
  rg: { short: 'L', long: ['--follow'] },
  fd: { short: 'L', long: ['--follow'] },
  du: { short: 'L', long: ['--dereference'] },
  ls: { short: 'L', long: ['--dereference'] },
  tree: { short: 'l', long: [] },
  cp: { short: 'LHr', long: ['--dereference'] },
  chmod: { short: 'LH', long: ['--dereference'] },
  chown: { short: 'LH', long: ['--dereference'] },
  chgrp: { short: 'LH', long: ['--dereference'] },
  rsync: { short: 'LkK', long: ['--copy-links', '--copy-dirlinks', '--copy-unsafe-links', '--keep-dirlinks'] },
  tar: { short: 'hL', long: ['--dereference'], noDash: true },
  bsdtar: { short: 'hL', long: ['--dereference'], noDash: true },
  gtar: { short: 'hL', long: ['--dereference'], noDash: true },
  diff: { short: 'r', long: ['--recursive'] },
};

// Options that have a program run another one, named in its words or
// config (`rg --pre`, `fd -x`, `rsync -e`, `tar -I`).
const RUNS_OTHER: Record<string, { short: string; long: string[]; noDash?: true }> = {
  rg: { short: '', long: ['--pre', '--hostname-bin'] },
  fd: { short: 'xX', long: ['--exec', '--exec-batch'] },
  sort: { short: '', long: ['--compress-program'] },
  sdiff: { short: '', long: ['--diff-program'] },
  rsync: { short: 'e', long: ['--rsh', '--rsync-path'] },
  tar: { short: 'IF', long: ['--use-compress-program', '--to-command', '--info-script', '--new-volume-script', '--checkpoint-action', '--rsh-command'], noDash: true },
  bsdtar: { short: 'IF', long: ['--use-compress-program', '--to-command', '--info-script', '--new-volume-script', '--checkpoint-action', '--rsh-command'], noDash: true },
  gtar: { short: 'IF', long: ['--use-compress-program', '--to-command', '--info-script', '--new-volume-script', '--checkpoint-action', '--rsh-command'], noDash: true },
};
const optionHit = (args: readonly string[], f: { short: string; long: string[]; noDash?: true }): boolean =>
  args.some((w, i) => longIs(w, f.long) || shortHas(w, f.short) || (f.noDash === true && i === 0 && !w.startsWith('-') && [...f.short].some((c) => w.includes(c))));

// Shell builtins that run text: only a program where a command starts (or
// after `builtin` or `command`), so `ls .` isn't one.
const BUILTINS = new Set(['.']);

// Programs that run text of their own (another shell's script, an
// interpreter's, names read from input, a command as another user), whose
// files no word shows.
const RUNS_TEXT = new Set(['eval', 'source', 'alias', 'coproc', 'repeat', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'xargs', 'parallel', 'pwsh', 'powershell', 'sudo', 'doas', 'su', 'alias', 'awk', 'gawk', 'mawk', 'nawk', 'sqlite3', 'vi', 'vim', 'nvim', 'ex', 'emacs', 'watch', 'script']);
// Interpreters: running a file (the repo's code, which a rule for it already
// trusts) is fine; code given inline or on their input isn't. Only a file
// straight after the program counts (`python -m mod` too): an option before
// it may take the next word as its value (`python -W ignore`), leaving the
// code on stdin.
const INLINE_CODE: Record<string, RegExp> = {
  node: /^-(?:[a-z]*[ep][a-z]*)$|^--(?:eval|print)/,
  nodejs: /^-(?:[a-z]*[ep][a-z]*)$|^--(?:eval|print)/,
  bun: /^-[ep]$|^--(?:eval|print)/,
  deno: /^(?:eval|repl)$/,
  python: /^-[A-Za-z]*c/,
  pypy: /^-[A-Za-z]*c/,
  perl: /^-[A-Za-z]*[eE]/,
  ruby: /^-[A-Za-z]*e/,
  php: /^-[A-Za-z]*[rBRFE]/,
  lua: /^-[A-Za-z]*e/,
  luajit: /^-[A-Za-z]*e/,
  rscript: /^-e$/,
  osascript: /^-[A-Za-z]*e/,
  julia: /^-[eE]$|^--(?:eval|print)/,
  swift: /^-e$/,
  tclsh: /^$/,
  wish: /^$/,
  jshell: /^$/,
};

// A sed script that only prints, deletes or substitutes (no file named in
// it, nothing run).
function plainSed(script: string): boolean {
  return script.split(/[;\n]/).every((cmd) => {
    const m = /^\s*(?:(?:\d+|\$|\/(?:[^/\\\n]|\\.)*\/)(?:,(?:\d+|\$|\/(?:[^/\\\n]|\\.)*\/))?)?\s*(.*)$/s.exec(cmd)!;
    const rest = m[1]!.trim();
    if (/^[pdq=]?$/.test(rest)) return true;
    if (rest[0] !== 's' || rest.length < 2) return false;
    const d = rest[1]!;
    if (/[\s\\\n]/.test(d)) return false;
    let n = 0;
    let i = 2;
    for (; i < rest.length && n < 2; i++) {
      if (rest[i] === '\\') i++;
      else if (rest[i] === d) n++;
    }
    return n === 2 && /^[gpiI0-9]*$/.test(rest.slice(i));
  });
}

// A script from a file (`-f`) isn't in the words. On a Mac `-i` takes the
// next word as its suffix (BSD), elsewhere not (GNU): on a Mac both words
// after it are read as the script.
// Any option but the few known here is not known.
const SED_LONG = ['--quiet', '--silent', '--regexp-extended', '--posix', '--null-data', '--zero-terminated', '--separate', '--sandbox', '--debug', '--unbuffered'];
function sedUnknown(args: readonly string[]): boolean {
  const scripts: string[] = [];
  let given = false;
  let explicit = false;
  const bsd = process.platform === 'darwin';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      if (!explicit && !given) scripts.push(args[i + 1] ?? '');
      break;
    }
    if (a.startsWith('--')) {
      const [opt, value] = [a.split('=')[0]!, a.includes('=') ? a.slice(a.indexOf('=') + 1) : undefined];
      if (longIs(opt, ['--expression']) && !SED_LONG.some((n) => n.startsWith(opt))) {
        explicit = true;
        scripts.push(value ?? args[++i] ?? '');
      }
      else if (longIs(opt, ['--line-length'])) i += value === undefined ? 1 : 0;
      else if (longIs(opt, ['--in-place']) && !SED_LONG.some((n) => n.startsWith(opt))) continue;
      else if (!SED_LONG.includes(opt) || value !== undefined) return true;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if ('nErsuz'.includes(c)) continue;
        if (c === 'e') {
          explicit = true;
          scripts.push(a.slice(j + 1) || args[++i] || '');
          break;
        }
        if (c === 'l') {
          if (j === a.length - 1) i++;
          break;
        }
        if (c === 'i' || c === 'I') {
          // BSD's suffix is the next word when not joined; GNU's never is,
          // so one that doesn't look like a suffix is read as a script too.
          if (j === a.length - 1 && bsd) {
            const suffix = args[++i] ?? '';
            if (!/^[\w.~-]*$/.test(suffix)) scripts.push(suffix);
          }
          break;
        }
        return true;
      }
      continue;
    }
    if (!explicit && !given) {
      given = true;
      scripts.push(a);
    }
  }
  return (!explicit && !given) || !scripts.every(plainSed);
}

const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'ls-files', 'ls-tree', 'rev-parse', 'blame', 'grep', 'shortlog', 'describe', 'cat-file', 'rev-list', 'reflog', 'fetch', 'remote', 'branch', 'tag', 'merge-base', 'name-rev', 'for-each-ref', 'show-ref', 'count-objects', 'help', 'version']);
// Programs that can put links in the folder from data, not code (git
// bringing in a branch, an archive unpacked): a word checked before one of
// these runs may be a link by the time a later command reads it.
const TREE_CHANGERS = new Set(['tar', 'bsdtar', 'gtar', 'unzip', 'ditto', 'cpio', 'pax', 'ln', 'cp', 'mv', 'rsync', 'patch', 'svn', 'hg', 'jj', 'gh', '7z', '7za', 'unar', 'curl', 'wget', 'install']);
// Any word of the command counts, so a wrapper (`timeout 9 git pull`,
// `command ln`) doesn't hide one.
function changesTree(argv: readonly string[]): boolean {
  return argv.some((w, k) => {
    const n = name(w);
    if (n === 'git') {
      const sub = argv.slice(k + 1).find((a) => !a.startsWith('-'));
      return argv.includes('-C') || argv.includes('-c') || !sub || !GIT_READS.has(sub);
    }
    return TREE_CHANGERS.has(n);
  });
}

// Whether a program, given these words (its own first), does something its
// words don't show: see the tables above.
// `first`: where a command starts, so a shell builtin could be what runs.
function beyondWords(argv: readonly string[], first = true): boolean {
  const n = name(argv[0] ?? '');
  const args = argv.slice(1);
  if (BUILTINS.has(n)) return first;
  if (RUNS_TEXT.has(n) || n === 'zip') return true;
  if (n === 'env' && args.some((w) => /^-[^-]*S/.test(w) || longIs(w, ['--split-string']))) return true;
  if (n === 'find' && args.some((w) => /^-(?:[A-Za-z]*[LH][A-Za-z]*|follow|exec|execdir|ok|okdir)$/.test(w))) return true;
  if (n === 'sed' && sedUnknown(args)) return true;
  // git's own config for this run (`-c core.fsmonitor=...`) runs programs.
  if (n === 'git') {
    let sub = 0;
    for (; sub < args.length && args[sub]!.startsWith('-'); sub++) {
      const w = args[sub]!;
      if (w === '-c' || /^-c./.test(w) || longIs(w, ['--config-env', '--exec-path'])) return true;
      if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source', '--list-cmds'].includes(w)) sub++;
    }
    const rest = args.slice(sub + 1);
    if (rest.some((w) => longIs(w, ['--upload-pack', '--receive-pack', '--open-files-in-pager', '--extcmd', '--exec', '--config']) || /^-c./.test(w))) return true;
    if ((args[sub] === 'grep' && rest.some((w) => shortHas(w, 'O'))) || (['difftool', 'rebase'].includes(args[sub] ?? '') && rest.some((w) => shortHas(w, 'x')))) return true;
  }
  const interp = n.replace(/[\d.]+$/, '');
  const code = INLINE_CODE[interp];
  if (code) {
    if (args.some((w) => w === '-' || code.test(w))) return true;
    const file = /^python|^pypy/.test(interp) && args[0] === '-m' ? args[1] : args[0];
    if (file === undefined || file.startsWith('-')) return true;
  }
  const runs = RUNS_OTHER[n];
  if (runs && optionHit(args, runs)) return true;
  const f = FOLLOWS_INSIDE[n];
  return f ? optionHit(args, f) : false;
}

// Each place in a command a program could start, wrappers' included
// (`timeout 5 sh -c`): a word with a `/` that isn't absolute and has no `..`
// (`src/node`) is a file of the folder's, whose running a rule for the
// command already trusts.
const STARTS = new Set(['builtin', 'command', 'if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time', 'exec', 'noglob', 'nocorrect', '{', 'coproc', 'nohup', 'nice']);
// After a start word and its options (`time -p .`, `command -p .`).
const atStart = (argv: readonly string[], k: number): boolean => {
  let j = k - 1;
  while (j > 0 && argv[j]!.startsWith('-')) j--;
  return k === 0 || STARTS.has(argv[j]!);
};
// A relative word with a `/` and no `..` is a file in the folder.
const folderFile = (w: string): boolean => /[\\/]/.test(w) && !path.isAbsolute(w) && !w.split(/[\\/]/).includes('..');
function anyBeyondWords(argv: readonly string[]): boolean {
  return argv.some((w, k) => (k === 0 || !folderFile(w)) && beyondWords(argv.slice(k), atStart(argv, k)));
}

// Whether a folder is where it says: there, and its own real path.
function realCwd(cwd: string): boolean {
  try {
    return fs.realpathSync.native(cwd) === cwd;
  } catch {
    return false;
  }
}

// A plain argv (quotes already taken off) run in `cwd`, which must be a real
// folder's own path (the folder a Codex or ACP rule was saved for, as the
// disk has it).
export function targetsBound(argv: readonly string[], cwd: string): Bound {
  if (!realCwd(cwd)) return 'unknown';
  if (anyBeyondWords(argv)) return 'unknown';
  steps = STEPS;
  return walkArgv(argv, [cwd]);
}

// ---- Claude's Bash commands, which can be any shell

type Segment = { words: string[]; targets: string[] };

// Claude's own way of passing a commit or PR message: a heredoc with a
// quoted delimiter (nothing in it expands) that `cat` prints into a quoted
// word. Its text is a word, not commands: only where a word could start
// outside quotes, and only up to the first line that ends the heredoc (any
// line that is its delimiter, give or take blanks, and it isn't this).
const MESSAGE = /"\$\(cat <<(-?)'([A-Za-z_]+)'\n([\s\S]*?)\n(\t*)\2\n\)"/y;
function message(command: string, at: number): { text: string; end: number } | undefined {
  MESSAGE.lastIndex = at;
  const m = MESSAGE.exec(command);
  if (!m || (m[4] && !m[1])) return undefined;
  if (m[3]!.split('\n').some((line) => line.trim() === m[2])) return undefined;
  return { text: m[3]!, end: at + m[0].length - 1 };
}

// A shell command's simple commands, split at `;`, `&`, `|`, `(`, `)`,
// `&&`, `||` and newlines, each with its words (quotes taken off) and the
// files its redirections name. Null when what it names isn't all in the
// text: anything the shell would expand ($, backticks, a glob, a `~` that
// means home, a brace list, a word starting with `=`, a `(` inside a word as
// extglob and zsh's qualifiers read it), a heredoc or `<(`, or a quote left
// open. A `#` starting a word starts a comment.
export function shellSegments(command: string): Segment[] | null {
  const segments: Segment[] = [];
  let seg: Segment = { words: [], targets: [] };
  let cur = '';
  let inWord = false;
  let target = false;
  // Whether the word so far has quotes or a backslash in it.
  let quoted = false;
  const endWord = () => {
    if (inWord) (target ? seg.targets : seg.words).push(cur);
    if (inWord) target = false;
    cur = '';
    inWord = false;
    quoted = false;
  };
  const endSegment = () => {
    endWord();
    if (target) return false;
    if (seg.words.length || seg.targets.length) segments.push(seg);
    seg = { words: [], targets: [] };
    return true;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += command.slice(i + 1, end);
      inWord = true;
      quoted = true;
      i = end;
      continue;
    }
    if (c === '"') {
      const msg = message(command, i);
      if (msg) {
        cur += msg.text;
        inWord = true;
        quoted = true;
        i = msg.end;
        continue;
      }
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const d = command[j]!;
        if (d === '$' || d === '`') return null;
        if (d === '\\' && j + 1 < command.length) {
          j++;
          cur += command[j] === '\n' ? '' : '"\\$`'.includes(command[j]!) ? command[j] : `\\${command[j]}`;
          continue;
        }
        cur += d;
      }
      if (j >= command.length) return null;
      inWord = true;
      quoted = true;
      i = j;
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= command.length) return null;
      i++;
      quoted = true;
      if (command[i] !== '\n') {
        cur += command[i];
        inWord = true;
      }
      continue;
    }
    if (c === '#' && !inWord) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '{') {
      // `stash@{0}` is a word; `{a,b}` and `{1..3}` are lists.
      const end = command.indexOf('}', i);
      if (end < 0 || !/^[\w@.^:\/+-]*$/.test(command.slice(i + 1, end)) || command.slice(i + 1, end).includes('..') || !inWord) return null;
      cur += command.slice(i, end + 1);
      i = end;
      continue;
    }
    if ('$`*?['.includes(c) || (c === '=' && !inWord) || (c === '(' && inWord)) return null;
    if (c === '~' && (!inWord || /[=:]$/.test(cur))) return null;
    if (c === ' ' || c === '\t') {
      endWord();
      continue;
    }
    // zsh's number range glob (`log<1-3>`).
    if (c === '<' && /^<\d*-\d*>/.test(command.slice(i))) return null;
    // A `(` after a command's first word is zsh's pattern (`(a|b)x`).
    if (c === '(' && (inWord || seg.words.length || seg.targets.length)) return null;
    if ((c === '<' || c === '>') || (c === '&' && command[i + 1] === '>')) {
      // `2>x`: the number, unquoted and right before `<` or `>`, is which
      // file it redirects, not a word (`1&>x` is a word and a redirection).
      if (inWord && !quoted && c !== '&' && /^\d+$/.test(cur)) {
        cur = '';
        inWord = false;
      }
      endWord();
      let op = '';
      while (i < command.length && '<>&|'.includes(command[i]!)) op += command[i++];
      i--;
      if (op.startsWith('<<') && op !== '<<<') return null;
      if (command[i + 1] === '(') return null;
      target = true;
      continue;
    }
    if (';&|()\n'.includes(c)) {
      if (!endSegment()) return null;
      continue;
    }
    cur += c;
    inWord = true;
  }
  if (!endSegment()) return null;
  return segments;
}

const CHANGES_FOLDER = new Set(['cd', 'chdir', 'pushd', 'popd']);

// A shell command run from `cwd` (which must be its own real path), read
// from there and from every folder a `cd` or `pushd` in it could move to
// (any word could be read from any of them). `unknown` too: it can't be
// split into words (shellSegments), a program at any place in it does more
// than its words show (beyondWords: wrappers like `timeout 5 sh -c` are
// caught too), a `cd` that isn't the first word of its command, goes nowhere
// there yet, to `-`, or with CDPATH set, a `popd`, or a command after one
// that can bring links in from data (`git pull && rm x`). A program's own
// option for another folder (`git -C`, `make -C`, `tar -C`) isn't followed:
// for the ones above it's `unknown`, and the rest run the repo's code, which
// a rule for them already trusts.
export function shellTargetsBound(command: string, cwd: string): Bound {
  if (!realCwd(cwd)) return 'unknown';
  steps = STEPS;
  gaveUp = false;
  const result = shellBound(command, cwd);
  if (result !== 'unknown' || !gaveUp) return result;
  // Not read to the end: still Mike's alone if any word as written goes
  // through a link.
  steps = STEPS;
  return worse(result, walk(command.split(/[\s;&|()<>'"`$]+/).filter(Boolean), [cwd]) === 'link' ? 'link' : 'unknown');
}

// The words of a shell command, as written, that go through a link the
// system didn't make: to tell whether one has become a link since a card
// went up, whatever was a link before. Words as the shell reads them when it
// can, else split at spaces and shell punctuation.
export function linkedWords(command: string, cwd: string): Set<string> {
  const out = new Set<string>();
  if (!realCwd(cwd)) return out;
  const segments = shellSegments(command);
  const words = segments ? segments.flatMap((g) => [...g.words, ...g.targets]) : command.split(/[\s;&|()<>'"`$]+/).filter(Boolean);
  steps = STEPS;
  for (const w of words) if (walk([w], [cwd]) === 'link') out.add(w);
  return out;
}

let gaveUp = false;
const giveUp = (b: Bound): Bound => {
  gaveUp = true;
  return worse(b, 'unknown');
};
function shellBound(command: string, cwd: string): Bound {
  const segments = shellSegments(command);
  if (!segments) return giveUp('bound');
  const cdpath = Boolean(process.env.CDPATH) || /CDPATH/.test(command);
  const bases = [cwd];
  let result: Bound = 'bound';
  let changed = false;
  for (const { words, targets } of segments) {
    if (changed) return giveUp(result);
    result = worse(result, walk(targets, bases));
    const at = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const argv = at < 0 ? [] : words.slice(at);
    result = worse(result, walk(at < 0 ? words : words.slice(0, at), bases));
    if (!argv.length) continue;
    // A variable for one program (`GIT_PAGER=..., PATH=./bin`) can change
    // what it runs.
    if (at > 0) result = worse(result, 'unknown');
    if (argv.slice(1).some((w) => CHANGES_FOLDER.has(w))) return giveUp(result);
    if (CHANGES_FOLDER.has(argv[0]!)) {
      const args = argv.slice(1).filter((w) => w !== '-P' && w !== '-L' && w !== '--');
      if (argv[0] === 'popd' || args.length !== 1 || args[0] === '-' || cdpath) return giveUp(result);
      const dir = args[0]!;
      // `cd -P a/..` and `cd a/..` can end in different places.
      if (dir.split(/[\\/]/).includes('..')) return giveUp(result);
      result = worse(result, walk([dir], bases));
      if (result === 'link') return result;
      for (const b of [...bases]) {
        let to: string;
        try {
          to = fs.realpathSync.native(path.resolve(b, dir));
        } catch {
          // Not there yet (a `mkdir` before it could make it).
          return giveUp(result);
        }
        if (!bases.includes(to)) bases.push(to);
      }
      continue;
    }
    result = worse(result, walkArgv(argv, bases));
    if (result === 'link') return result;
    if (anyBeyondWords(argv)) result = worse(result, 'unknown');
    if (changesTree(argv)) changed = true;
  }
  return result;
}
