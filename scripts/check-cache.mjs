#!/usr/bin/env node
// check.sh's pass records: a step, or one of the runner's unit test files,
// that passed with exactly these inputs before is skipped (Ville, 21 Nov
// 2026: "Keep track of changes and only run the deltas"). A landing's check
// on a Mac with no check host took 20 to 25 minutes, most of it the runner's
// unit tests, rerunning files nothing had touched.
//
// The key is made from what the files hold (git's blob ids), never from
// commits or dates, so a pass in one worktree counts in every other, after
// a rebase, and after one of Mike's releases comes in: a release that
// changes 1000 files reruns only what those files reach. Each key also
// holds the Node version, the step's command line, its tool's version
// (cargo, swift), check.sh and this file, so a new tool or a changed check
// reruns everything it touches.
//
//   node scripts/check-cache.mjs tree <checkout> <out>
//       writes "<blob id> <path>" for every file the checkout has (tracked
//       and untracked, not ignored; or every file, with no .git)
//   node scripts/check-cache.mjs step <tree> <checkout> <step name> [<command and args...>]
//       prints the step's key, or nothing for a step that's never skipped
//   node scripts/check-cache.mjs tests <tree> <checkout> <records> <file...>
//       for each test file (from runner/): "run <file> <key>" or
//       "skip <file> <key> <when and where it passed>" (or "as in Mike's
//       release <date>": the section on releases below)
//
// The records are small files named by key, holding when they passed,
// under check.sh's records folder (~/Library/Caches/Threadbear/check-passes
// on a Mac, ~/.cache/threadbear/check-passes elsewhere, and
// ~/.cache/threadbear-check/passes on a check host), shared by every
// checkout. One older than RECORD_DAYS doesn't count, so whatever a key
// misses (a file a test reads by a name built at run time) runs again
// within a week anyway. What a test file's key holds was checked against
// strace of every one on Linux (22 Nov 2026; makeReader says how).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { gitResult, refuseSubstitutes, verifyRepositoryObjects } from '../runner/scripts/deploy-git.mjs';

export const RECORD_DAYS = 7;
const VERSION = 'check-cache 1';

// What every key holds besides its own inputs: the check itself.
const CHECK_FILES = ['check.sh', 'scripts/check-cache.mjs', 'scripts/limit-step.mjs', 'runner/scripts/find-node.sh'];
// And every test file's: git's and npm's settings for the checkout, which a
// test running git or npm in it (or in a copy of these) reads.
const REPO_SETTINGS = ['.gitattributes', '.gitignore', 'runner/.gitignore', '.git-blame-ignore-revs', '.npmrc', 'runner/.npmrc', '.nvmrc', 'runner/.nvmrc'];
// And every test file's: how the tests are run, and the packages they get.
const TEST_FILES = ['runner/package.json', 'runner/package-lock.json', 'runner/tsconfig.json',
  'runner/test/helpers/clean-env.ts', 'runner/test/helpers/failed-files-reporter.mjs', 'runner/test/helpers/passed-files-reporter.mjs',
  'runner/test/helpers/run-test-files.mjs'];

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const blob = (buf) => crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

// ---- the checkout's files ---------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', '.build', 'target', '.fixtures', 'dist', '.swiftpm']);

// "<git mode>-<blob id>": what it holds and how, as git has it, so making a
// script not executable, or a link a plain file holding its target, is a
// change too (Codex's and Gemini's reviews, 22 Nov 2026).
function hashFile(abs) {
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) return `120000-${blob(Buffer.from(fs.readlinkSync(abs)))}`;
  if (!st.isFile()) return undefined;
  // Git's rule: executable when the owner may run it.
  return `${st.mode & 0o100 ? '100755' : '100644'}-${blob(fs.readFileSync(abs))}`;
}

function walk(root) {
  const out = new Map();
  const go = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) go(r);
      } else if (e.isFile() || e.isSymbolicLink()) {
        const h = hashFile(path.join(root, r));
        if (h) out.set(r, h);
      }
    }
  };
  go('');
  return out;
}

// git ls-files -s gives tracked files' blob ids without reading them; files
// that differ from the index, and untracked ones, are hashed here the same
// way, so a dirty checkout and a clean one with the same text agree.
export function treeOf(root) {
  const git = (args) => gitResult(root, args);
  const top = git(['rev-parse', '--show-toplevel']);
  if (!top.ok || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(root)) return withoutCheckFiles(walk(root));
  const staged = git(['ls-files', '-s', '-z']);
  const dirty = git(['ls-files', '-m', '-o', '--exclude-standard', '-z']);
  if (!staged.ok || !dirty.ok) return withoutCheckFiles(walk(root));
  const out = new Map();
  for (const entry of staged.stdout.split('\0')) {
    const m = /^(\d+) ([0-9a-f]+) \d\t(.+)$/s.exec(entry);
    // Submodules (160000) aren't files here.
    if (m && m[1] !== '160000') out.set(m[3], `${m[1]}-${m[2]}`);
  }
  for (const rel of dirty.stdout.split('\0')) {
    if (!rel) continue;
    let h;
    try { h = hashFile(path.join(root, rel)); } catch { h = undefined; }
    if (h) out.set(rel, h); else out.delete(rel);
  }
  return withoutCheckFiles(out);
}

// A check host's copy has the list of what the checkout changes from main
// beside its files (scripts/check-remote.sh): which steps run, not what
// any of them reads, and different for the same files in a group's check.
// And, when the checkout changes eslint-suppressions.json, main's copy of
// it: only the "lint suppressions" step reads that, and it's never skipped.
function withoutCheckFiles(tree) {
  tree.delete('.check-changed');
  tree.delete('.check-suppressions-base');
  return tree;
}

export function readTree(file) {
  const out = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) out.set(line.slice(i + 1), line.slice(0, i));
  }
  return out;
}

// MCP's instructions link to the guide if present. Only a regular file can
// take the shortcut. Keep links and mode changes distinct. NUL can't occur
// in a checkout path, and an independent content edge still wins.
const GUIDE = 'docs/guide.md';
const GUIDE_LINK = '\0guide-link';
function inputStamp(tree, f) {
  if (f !== GUIDE_LINK) return tree.get(f);
  const stamp = tree.get(GUIDE);
  return stamp?.startsWith('100644-') ? 'present' : stamp;
}

const keyOf = (tree, files, extra) => {
  const lines = [VERSION, ...extra];
  for (const f of [...new Set(files)].sort()) lines.push(`${inputStamp(tree, f) ?? 'none'} ${f}`);
  return sha(lines.join('\n'));
};

// ---- steps ------------------------------------------------------------------

// Top-level files a step's tools read (package.json, tsconfig, eslint config),
// not the docs beside them.
const rootConfig = (f) => !f.includes('/') && !f.endsWith('.md');
const under = (...prefixes) => (f) => prefixes.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
// Any TypeScript, JavaScript or JSON, wherever it is: tsc follows imports
// out of its folder (the runner's tests import convex/, relay/, web/,
// site/ and features/ code), and type-aware lint rules read the types of
// what a file imports, so a change there can fail a file nobody touched.
const code = (f) => /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx|json)$/.test(f) || rootConfig(f);

// Step name → which files it reads, a superset of what check.sh's own
// test for running it looks at. A step not listed keys on every file: it's
// skipped only when nothing at all changed (a rebase with nothing new).
const STEPS = [
  [/^runner typecheck$/, code],
  [/^mock runner parse$/, under('mock-runner/')],
  // scripts/unused-exports.mjs reads every module, each HTML page's script
  // tags, each package.json and its own list of what passes.
  [/^unused exports$/, (f) => code(f) || f.endsWith('.html') || f === 'scripts/unused-exports-allow.txt'],
  // web's tests read shared/cases/; web and convex import nothing outside
  // these (the packages are the top's lockfile, and vendor/'s tarball).
  [/^(convex|web) /, (f) => rootConfig(f) || under('convex/', 'web/', 'shared/', 'vendor/', 'convex.json')(f)],
  // .check-left-out: the pictures a check host's copy leaves out, which
  // the build takes as there.
  [/^site build$/, under('site/', 'docs/guide.md', 'docs/experiments.md', '.check-left-out')],
  [/^feature/, (f) => under('features/', 'docs/gpui-port/', 'desktop/scripts/')(f) || rootConfig(f)],
  // desktop format/lint/check/build only compile Rust (never run mock-runner).
  [/^desktop format$/, under('desktop/', 'rust-toolchain.toml')],
  [/^desktop (lint|app check|macos check|build)/, under('desktop/', 'rust-toolchain.toml', 'features/support/', 'site/app-doc-slugs.json', 'shared/')],
  [/^desktop /, under('desktop/', 'rust-toolchain.toml', 'features/support/', 'site/app-doc-slugs.json', 'mock-runner/',
    'runner/package.json', 'runner/package-lock.json', 'shared/')],
  [/^iphone /, under('ios/', 'shared/')],
];
// Never skipped: installs aren't checks, and the end-to-end tests are asked
// for to be run. Nor "lint suppressions" (scripts/check-suppressions.mjs):
// its answer depends on main's copy of eslint-suppressions.json as well,
// which isn't a file of the checkout, so the same files can pass against one
// main and fail against another. It costs nothing when no count rose.
const NEVER = /( packages| e2e)$|^lint suppressions$/;
// Where the checks run: a record from one system never vouches for another
// (a test that skips itself on Linux passes there).
const PLATFORM = `platform ${process.platform} ${process.arch}`;

// The version line of the tool a command runs, once a check (kept beside the
// tree). Cargo is asked in desktop/, so rust-toolchain.toml's pin is the one
// it names, and never through the shared-cargo wrapper, which would take a
// build slot's lock and copy the checkout over to answer.
//
// Asking installs nothing (RUSTUP_AUTO_INSTALL=0): rustup's cargo and rustc
// download the toolchain they'd run when it isn't there, and Homebrew's
// rustup does that for stable with no toolchain set at all. On GitHub's
// Macs a test's rustc, asked its version with a made-up HOME, put 1.4 GB
// there in 17 s (22 Nov 2026; check-cache.test.ts, checkout). A toolchain
// that's missing reads as no version, and that answer isn't kept: the step
// that needs it installs it, the key made after it has the version, and so
// a pass is never recorded under "no version".
function toolVersion(treeFile, args, root) {
  const tool = args.some((a) => /(^|\/)cargo$/.test(a)) ? 'cargo'
    : args.some((a) => /(^|\/)swift$/.test(a)) ? 'swift'
    : args.some((a) => /(^|\/)xcodebuild$/.test(a)) ? 'xcodebuild' : args.includes('npm') ? 'npm' : '';
  if (!tool) return '';
  const memo = path.join(path.dirname(treeFile), `${tool}-version`);
  try { return fs.readFileSync(memo, 'utf8'); } catch {}
  let cargo = args.find((a) => /(^|\/)cargo$/.test(a));
  if (cargo && /(^|\/)shared-cargo\/cargo$/.test(cargo)) cargo = process.env.THREADBEAR_SHARED_CARGO_REAL || 'cargo';
  const cmd = tool === 'cargo' ? [cargo, ['--version', '--verbose']]
    : tool === 'swift' ? ['swift', ['--version']]
    : tool === 'xcodebuild' ? ['xcodebuild', ['-version']] : ['npm', ['--version']];
  const cwd = tool === 'cargo' && root && fs.existsSync(path.join(root, 'desktop')) ? path.join(root, 'desktop') : path.dirname(treeFile);
  const env = { ...process.env, RUSTUP_AUTO_INSTALL: '0' };
  const r = spawnSync(cmd[0], cmd[1], { encoding: 'utf8', cwd, env });
  let v = `${tool}: ${(r.stdout ?? '').trim()} ${r.status}`;
  let said = r.status === 0;
  if (tool === 'cargo') {
    const beside = path.join(path.dirname(cargo), 'rustc');
    const rustc = spawnSync(cargo.includes('/') && fs.existsSync(beside) ? beside : 'rustc', ['--version', '--verbose'], { encoding: 'utf8', cwd, env });
    v += ` rustc: ${(rustc.stdout ?? '').trim()}`;
    said &&= rustc.status === 0;
  }
  if (said) try { fs.writeFileSync(memo, v); } catch {}
  return v;
}

export function stepKey(tree, name, args, { root = '', tools = '' } = {}) {
  if (NEVER.test(name) || name === 'runner unit tests') return '';
  // Where the checkout is doesn't matter, only what it holds.
  const rel = args.map((a) => (root && a.startsWith(`${root}/`) ? a.slice(root.length + 1) : a === root && root ? '.' : a));
  let pick = STEPS.find(([re]) => re.test(name))?.[1] ?? (() => true);
  // Lint: the files it's given (in its arguments, so in the key) as they
  // read every file's types, so all the code, or everything for "lint .".
  if (name === 'lint') pick = rel.includes('.') ? () => true : code;
  const files = [...tree.keys()].filter((f) => pick(f));
  // desktop core tests starts mock-runner, which imports a small slice of
  // runner/src/. Follow mock-runner's actual closure instead of keying on
  // all of runner/src/; fall back when no root or mock scripts are present.
  if (/^desktop /.test(name) && !/^desktop (format$|lint|app check|macos check|build)/.test(name)) {
    const mockScripts = [...tree.keys()].filter((f) => /^mock-runner\/.*\.mjs$/.test(f));
    if (root && mockScripts.length) {
      const reader = makeReader(root, tree);
      for (const s of mockScripts) files.push(...reader.closure(s));
    } else {
      for (const f of tree.keys()) if (f.startsWith('runner/src/')) files.push(f);
    }
  }
  return keyOf(tree, [...files, ...CHECK_FILES], [`step ${name}`, `args ${JSON.stringify(rel)}`, `node ${process.version}`, PLATFORM, tools]);
}

// ---- test files -------------------------------------------------------------

// Files that run (and so read others), and of those the modules Node loads.
const CODE = /\.(ts|mts|cts|tsx|js|mjs|cjs|sh|bash|pl|py|ps1)$/;
const MODULE = /\.(ts|mts|cts|tsx|js|mjs|cjs)$/;
const TEST_SIDE = /^(runner\/test\/|scripts\/|runner\/scripts\/|runner\/bin\/|desktop\/scripts\/|[^/]+\.(sh|pl)$)/;
// runner/scripts/deploy-git.mjs is a pure git library imported by check-cache
// and deploy scripts (it only imports ../src/safe-git.ts and runs git); keeping
// it on the code side prevents its ['launch.mjs'] git-tree query from pulling
// launch.mjs -> main.ts into every check-remote/deploy test.
const isTestSide = (f) => TEST_SIDE.test(f) && f !== 'runner/scripts/deploy-git.mjs';
const runsAsProgram = (f) => CODE.test(f) || /(^|\/)bin\/[^/.]+$/.test(f);
// `import type` and `export type ... from` are gone before the code runs
// (Node strips types), so a test doesn't read what they name: the typecheck
// step covers those. `import { type X }` stays, as Node still loads the file.
const TYPE_ONLY = /^[ \t]*(?:import|export)[ \t]+type[ \t][^;'"`]*?\bfrom[ \t]*['"][^'"]+['"];?/gm;
// What a path.join or path.resolve starts from when it means "beside this
// file": its folder.
const HERE = /^(?:import\.meta\.dirname|__dirname|(?:path\.)?dirname\((?:url\.)?fileURLToPath\(import\.meta\.url\)\))$/;
const STAT_ONLY_CALL = /\b(?:existsSync|statSync|lstatSync|accessSync|rmSync|unlinkSync|isDir)\(\s*(?:(?:[A-Za-z_$][\w$]*)\.)?$/;
const MKDIR_CALL = /\bmkdirSync\(\s*(?:(?:[A-Za-z_$][\w$]*)\.)?$/;

// Splits comma-separated arguments inside balanced delimiters starting right
// after the opening delimiter (paren or bracket), stopping at its match.
function splitBalanced(text, start, openChar, closeChar) {
  let depth = 1, i = start, arg = '', q = '';
  const args = [];
  for (; i < text.length && depth > 0; i++) {
    const c = text[i];
    if (q) { arg += c; if (c === '\\') { arg += text[++i] ?? ''; } else if (c === q) q = ''; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; arg += c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) break; }
    if (c === ',' && depth === 1) { args.push(arg.trim()); arg = ''; continue; }
    arg += c;
  }
  if (depth !== 0) return undefined;
  if (arg.trim()) args.push(arg.trim());
  return { args, end: i };
}

// Each run of string arguments of each join(...) or resolve(...) call:
// [previous argument, strings, statOnly] (path.join(ROOT, 'desktop', crate)
// gives the 'desktop' folder; keeping every run ensures a later literal after
// a dynamic subdir like join(dirname, '..', sub, 'src', 'deep.ts') is not lost).
function joins(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:join|resolve)\(/g)) {
    const parsed = splitBalanced(text, m.index + m[0].length, '(', ')');
    if (!parsed || parsed.args.length > 60) continue;
    const { args } = parsed;
    const prefix = text.slice(Math.max(0, m.index - 40), m.index);
    if (MKDIR_CALL.test(prefix)) continue;
    const statOnly = STAT_ONLY_CALL.test(prefix);
    const lit = (a) => /^(['"])([^'"`$\\]*)\1$/.exec(a)?.[2];
    for (let k = 0; k < args.length; k++) {
      if (lit(args[k]) === undefined) continue;
      const run = [];
      const first = k > 0 ? args[k - 1] : '';
      while (k < args.length && lit(args[k]) !== undefined) run.push(lit(args[k++]));
      out.push([first, run, statOnly]);
    }
  }
  return out;
}

// Replaces quoted string interiors with spaces of the same length (keeping
// newlines and '-C' / "-C") so fixture strings like "cwd: REPO" don't trip
// wildcard detection while preserving character offsets into the original text.
// Tracks control-statement parens (`if (...) /re/`) so regexes after `)` aren't
// mistaken for division, and fails closed on unclosed quotes by leaving them
// unblanked so a stray quote can never hide code later on the line.
function blankStrings(text) {
  let out = '';
  const n = text.length;
  const tplDepths = [];
  const parenCtrl = [];
  let prev = '';
  let afterCtrlClose = false;
  const CTRL = /^(?:if|while|for|with)$/;
  const regexBefore = (ch, word) => !ch || afterCtrlClose || '([,{};:!&|?+-*%^~<>='.includes(ch) || /^(?:return|typeof|void|delete|in|of|case|throw|new|else|await|yield|do|export|default|instanceof)$/.test(word);
  let curWord = '';
  let lastWord = '';
  let afterDot = false;
  let inMemberIdent = false;
  const activeWord = () => curWord || lastWord;
  const resetWord = () => { curWord = ''; lastWord = ''; afterDot = false; inMemberIdent = false; };
  for (let i = 0; i < n; i++) {
    const c = text[i];
    // Handle closing '}' of a template literal ${...} expression.
    if (c === '}' && tplDepths.length && tplDepths[tplDepths.length - 1] === 0) {
      tplDepths.pop();
      out += '}';
      let j = i + 1;
      while (j < n) {
        const ch = text[j];
        if (ch === '\\') { out += ' '; if (j + 1 < n) out += text[j + 1] === '\n' ? '\n' : ' '; j += 2; continue; }
        if (ch === '`') { out += '`'; prev = '`'; resetWord(); afterCtrlClose = false; break; }
        if (ch === '$' && text[j + 1] === '{') { out += '${'; tplDepths.push(0); prev = '{'; resetWord(); afterCtrlClose = false; j++; break; }
        out += ch === '\n' ? '\n' : ' ';
        j++;
      }
      i = j;
      continue;
    }
    if (c === '{' && tplDepths.length) { tplDepths[tplDepths.length - 1]++; out += c; prev = c; resetWord(); afterCtrlClose = false; continue; }
    if (c === '}' && tplDepths.length) { tplDepths[tplDepths.length - 1]--; out += c; prev = c; resetWord(); afterCtrlClose = false; continue; }
    // Line / block comments (for inline comments not stripped by whole-line pass).
    if (c === '/' && text[i + 1] === '/') {
      if (curWord) { lastWord = curWord; curWord = ''; }
      inMemberIdent = false;
      while (i < n && text[i] !== '\n') { out += ' '; i++; }
      if (i < n) out += '\n';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      if (curWord) { lastWord = curWord; curWord = ''; }
      inMemberIdent = false;
      out += '  '; i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { out += text[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i++; }
      continue;
    }
    // Regex literal: skip without letting quotes inside it confuse string mode.
    if (c === '/' && regexBefore(prev, activeWord())) {
      let j = i + 1, inClass = false, closed = false;
      while (j < n && text[j] !== '\n') {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) { closed = true; break; }
        j++;
      }
      if (closed) {
        // Keep identifiers verbatim (fail-closed if division were ever mistaken
        // for a regex), while blanking quotes/delimiters so `/"/`, `/}{/` and
        // `/\`...\`/` cannot confuse quote or balanced-delimiter scanning.
        out += '/' + text.slice(i + 1, j).replace(/['"`{}()[\]]/g, ' ') + '/';
        i = j; prev = '/'; resetWord(); afterCtrlClose = false;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== c && text[j] !== '\n') {
        if (text[j] === '\\' && j + 1 < n) j += 2;
        else j++;
      }
      if (j < n && text[j] === c) {
        const lit = text.slice(i, j + 1);
        if (lit === "'-C'" || lit === '"-C"') out += lit;
        else out += c + ' '.repeat(Math.max(0, j - i - 1)) + c;
        i = j; prev = c; resetWord(); afterCtrlClose = false;
        continue;
      }
      // Unclosed quote before newline/EOF: fail closed and leave verbatim.
      out += c; prev = c; resetWord(); afterCtrlClose = false;
      continue;
    }
    if (c === '`') {
      out += '`';
      let j = i + 1;
      while (j < n) {
        const ch = text[j];
        if (ch === '\\') { out += ' '; if (j + 1 < n) out += text[j + 1] === '\n' ? '\n' : ' '; j += 2; continue; }
        if (ch === '`') { out += '`'; prev = '`'; resetWord(); afterCtrlClose = false; break; }
        if (ch === '$' && text[j + 1] === '{') { out += '${'; tplDepths.push(0); prev = '{'; resetWord(); afterCtrlClose = false; j++; break; }
        out += ch === '\n' ? '\n' : ' ';
        j++;
      }
      i = j;
      continue;
    }
    out += c;
    if (c === '(') {
      parenCtrl.push(CTRL.test(activeWord()));
      prev = c; resetWord(); afterCtrlClose = false;
    } else if (c === ')') {
      afterCtrlClose = parenCtrl.length ? parenCtrl.pop() : false;
      prev = c; resetWord();
    } else if (c === '.' || c === '#') {
      // Property names (`obj.do`) and private fields (`this.#do`) are never keywords.
      prev = c; resetWord(); afterDot = true; afterCtrlClose = false;
    } else if (/[A-Za-z0-9_$]/.test(c)) {
      if (afterDot || inMemberIdent) {
        // Member property names (e.g. `obj.do / 2`) are never keywords.
        afterDot = false; inMemberIdent = true;
      } else {
        curWord += c;
      }
      prev = c; afterCtrlClose = false;
    } else if (/\s/.test(c)) {
      if (curWord) { lastWord = curWord; curWord = ''; }
      inMemberIdent = false;
    } else {
      prev = c; resetWord(); afterCtrlClose = false;
    }
  }
  return out;
}

// When a `cwd: <r>` or `'-C', <r>` match sits inside a literal `git`
// `ls-files`, `ls-tree` or `grep` call whose pathspecs after `--` are all
// plain string literals naming specific existing files/folders (no `.` or
// globs, at least one positive pathspec), returns those positive pathspecs
// so the test depends on them instead of the whole checkout.
function scopedGitPaths(text, blanked, matchIndex, rootVar, tree, dirs) {
  // Walk backwards in blanked to find the enclosing `spawnSync`/`execFileSync`
  // call's opening '('.
  let depth = 0, callOpen = -1;
  for (let i = matchIndex; i >= 0; i--) {
    const c = blanked[i];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) depth--;
      else if (c === '(') {
        const before = blanked.slice(Math.max(0, i - 30), i);
        if (/\b(?:spawnSync|execFileSync|spawn|execFile)\s*$/.test(before)) { callOpen = i; break; }
      }
    }
  }
  if (callOpen < 0) return null;
  const call = splitBalanced(text, callOpen + 1, '(', ')');
  if (!call || call.end < matchIndex || blanked[call.end] !== ')' || call.args.length < 2 || call.args.length > 3) return null;
  const lit = (a) => /^(['"])([^'"`$\\]*)\1$/.exec(a)?.[2];
  if (lit(call.args[0]) !== 'git') return null;
  const arrArg = call.args[1];
  if (!arrArg.startsWith('[') || !arrArg.endsWith(']')) return null;
  const parsedArr = splitBalanced(arrArg, 1, '[', ']');
  if (!parsedArr || parsedArr.end !== arrArg.length - 1) return null;
  const gitArgs = parsedArr.args;
  // Walk leading git options before the subcommand: only allow -C <rootVar>
  // and safe -c settings that cannot read external files (e.g. never
  // core.attributesFile, core.excludesFile or include.path).
  const SAFE_GIT_C = new Set(['core.fsmonitor=false']);
  let idx = 0;
  let usedDashC = false;
  while (idx < gitArgs.length) {
    const a = lit(gitArgs[idx]);
    if (a === '-C') {
      if (gitArgs[idx + 1] !== rootVar) return null;
      usedDashC = true;
      idx += 2;
    } else if (a === '-c') {
      const cfg = lit(gitArgs[idx + 1]);
      if (!cfg || !SAFE_GIT_C.has(cfg)) return null;
      idx += 2;
    } else break;
  }
  // Verify the options object (if any) is a plain object literal with no
  // spreads, computed keys, regexes/comments, or env overrides, that
  // splitBalanced consumed the entire object, that every non-cwd value is a
  // simple literal, and that `cwd` (if present) appears at most once and is
  // literally `rootVar` alone.
  let cwdCount = 0;
  if (call.args.length > 3) return null;
  if (call.args.length === 3) {
    const optsArg = call.args[2];
    if (!optsArg.startsWith('{') || !optsArg.endsWith('}') || optsArg.includes('/')) return null;
    const parsedOpts = splitBalanced(optsArg, 1, '{', '}');
    if (!parsedOpts || parsedOpts.end !== optsArg.length - 1) return null;
    const SAFE_OPT_KEYS = new Set(['cwd', 'encoding', 'maxBuffer', 'timeout', 'stdio', 'input', 'windowsHide', 'killSignal']);
    const SIMPLE_VAL = /^(?:(['"])[^'"`$\\]*\1|true|false|\d[\d_]*(?:\s*\*\s*\d[\d_]*)*|\[\s*(?:(['"])[^'"`$\\]*\2(?:\s*,\s*(['"])[^'"`$\\]*\3)*)?\s*\])$/;
    for (const prop of parsedOpts.args) {
      if (prop.startsWith('...') || prop.startsWith('[')) return null;
      const colon = prop.indexOf(':');
      if (colon < 0) return null; // shorthand (e.g. `{ cwd }` or `{ env }`)
      const rawKey = prop.slice(0, colon).trim();
      const key = lit(rawKey) ?? (/^[A-Za-z_$][\w$]*$/.test(rawKey) ? rawKey : '');
      if (!key || !SAFE_OPT_KEYS.has(key)) return null;
      const val = prop.slice(colon + 1).trim();
      if (key === 'cwd') {
        cwdCount++;
        if (cwdCount > 1 || val !== rootVar) return null;
      } else if (!SIMPLE_VAL.test(val)) {
        return null;
      }
    }
  }
  if (cwdCount === 0 && !usedDashC) return null;
  const sub = lit(gitArgs[idx]);
  if (!sub || !['ls-files', 'ls-tree', 'grep'].includes(sub)) return null;
  const dashDash = gitArgs.findIndex((a, k) => k > idx && lit(a) === '--');
  if (dashDash < 0 || dashDash === gitArgs.length - 1) return null;
  // Subcommand-specific strict allowlists before `--` so `--` genuinely
  // introduces checkout-root pathspecs:
  // - `grep`: only known boolean flags + `-e <pat>`, and an explicit pattern
  //   before `--` (`git grep -A 1 -- ios` or `git grep -- ios` searches the
  //   whole checkout for `ios`).
  // - `ls-tree`: only known boolean flags + one root tree-ish with no `:`
  //   (`HEAD:runner -- scripts` reads `runner/scripts/`, not root `scripts/`).
  // - `ls-files`: only known boolean flags (no `--exclude*`, `-X`, `--with-tree`,
  //   `--pathspec-from-file`).
  const pre = gitArgs.slice(idx + 1, dashDash);
  if (sub === 'grep') {
    const GREP_BOOL = /^(?:-[lIEFinhoqcwv]+|--files-with-matches|--untracked|--ignore-case|--extended-regexp|--fixed-strings|--line-number|--no-filename|--only-matching|--quiet|--count|--word-regexp|--invert-match)$/;
    let hasPattern = false;
    let positional = false;
    for (let k = 0; k < pre.length; k++) {
      if (pre[k].startsWith('...')) return null; // spread could inject flags like -A 1
      const a = lit(pre[k]);
      if (a === undefined) return null; // dynamic patterns must follow `-e` (otherwise e.g. pattern='-i' turns '-- ios' into the pattern)
      if (a === '-e') {
        if (k + 1 >= pre.length || pre[k + 1].startsWith('...')) return null;
        hasPattern = true;
        k++;
        continue;
      }
      if (a.startsWith('-')) {
        if (!GREP_BOOL.test(a)) return null;
        continue;
      }
      if (hasPattern || positional) return null;
      hasPattern = true;
      positional = true;
    }
    if (!hasPattern) return null;
  } else if (sub === 'ls-tree') {
    const LSTREE_BOOL = /^(?:-[rdtz]+|--name-only|--full-name)$/;
    let treeIsh = null;
    for (const raw of pre) {
      const a = lit(raw);
      if (a === undefined) return null;
      if (a.startsWith('-')) {
        if (!LSTREE_BOOL.test(a)) return null;
        continue;
      }
      if (treeIsh !== null || !/^[A-Za-z0-9._/@~^-]+$/.test(a)) return null;
      treeIsh = a;
    }
    if (!treeIsh) return null;
  } else if (sub === 'ls-files') {
    const LSFILES_BOOL = /^(?:-[zcmodkus]+|--cached|--modified|--others|--deleted|--killed|--unmerged|--stage|--exclude-standard)$/;
    for (const raw of pre) {
      const a = lit(raw);
      if (a === undefined || !LSFILES_BOOL.test(a)) return null;
    }
  }
  const positive = [];
  for (let k = dashDash + 1; k < gitArgs.length; k++) {
    const p = lit(gitArgs[k]);
    if (p === undefined) return null;
    if (p.startsWith(':!') || p.startsWith(':(exclude)')) continue;
    if (!p || p.startsWith(':') || p.startsWith('/') || p === '.' || p === '..' || p.startsWith('./') || p.startsWith('../') || p.includes('/..') || /[*?[\]]/.test(p)) return null;
    const norm = p.replace(/\/+$/, '');
    if (!tree.has(norm) && !dirs.has(norm)) return null;
    positive.push(norm);
  }
  return positive.length ? positive : null;
}

// What one file reads: its relative imports, and any string in it that
// names a file or folder of the checkout ('docs/guide.md', path.join(ROOT,
// 'scripts', 'check-remote.sh'), 'runner/test/fixtures', a folder beside it
// that it lists). A bare name matching more than three files counts only
// beside the file, at the top or in runner/ (index.ts, package.json).
function indexTree(tree) {
  const byBase = new Map();
  const dirs = new Map();
  const add = (m, k, v) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
  for (const f of tree.keys()) {
    add(byBase, path.posix.basename(f), f);
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      if (!dirs.has(d)) add(byBase, `${parts[i - 1]}/`, d);
      add(dirs, d, f);
    }
  }
  return { byBase, dirs };
}

// The instructions only check for a file and print its path. Recognise
// those uses narrowly. A fork can instead inline the guide, or a caller
// can use guidePath to read it. Either needs the normal content key.
function linksGuideOnly(text) {
  const line = text.match(/^export function guideLine\(file = guidePath\(\), exists: [^\n]* = fs\.existsSync\).*?^\}/ms)?.[0];
  const patches = text.match(/^export function patchesLine\(guide = guidePath\(\), exists: [^\n]* = fs\.existsSync\).*?^\}/ms)?.[0];
  if (!line || !patches) return false;
  const other = text.replace(line, '').replace(patches, '').replace('function guidePath(', '(');
  const link = line.replace('file = guidePath()', '').replace('!exists(file)', '')
    .replace(/return\s*\(?\s*`[^`$]*\$\{file\}([^`$]*\$\{path\.dirname\(path\.dirname\(file\)\)\})?[^`$]*`/, '');
  const protocol = patches.replace('guide = guidePath()', '')
    .replace("const protocol = path.join(path.dirname(guide), 'protocol', 'patches.md');", '');
  return !/\bguidePath\b/.test(other) && !/\b(?:file|guidePath)\b/.test(link) && !/\b(?:guide|guidePath)\b/.test(protocol);
}

export function makeReader(root, tree) {
  const { byBase, dirs } = indexTree(tree);
  const memo = new Map();
  const textOf = (file) => {
    try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return undefined; }
  };
  // Names in a file of data a test reads (AGENTS.md, a fixture's JSON): the
  // files it names, which a test that checks them reads in turn.
  const named = (file, out) => {
    const text = textOf(file);
    if (text === undefined || text.length > 2_000_000 || text.includes('\0')) return;
    for (const m of text.matchAll(/(?:^|[^\w.@+/-])((?:[\w.@+-]+\/)+[\w.@+-]+)(?![\w/])/gm)) {
      const s = m[1].replace(/^(\.\.?\/)+/, '').replace(/\.+$/, '');
      for (const f of tree.has(s) ? [s] : dirs.get(s) ?? []) if (!out.has(f)) out.set(f, 'leaf');
    }
  };
  // direct(file, mode): what the file reads, as a map of file → how it's
  // reached. A file is read in one of three ways:
  //   test  a test, or a helper or script on the tests' side (TEST_SIDE)
  //         that a test reaches: every name in it counts, and the names in
  //         the data it reads
  //   code  the app's own code (runner/src and the like), reached by an
  //         import or started as a script beside it (patches.ts's
  //         patch-child.ts): its imports count, and what it names beside
  //         itself or by a whole path, only as files it reads (it names
  //         scripts and docs all over, mostly to tell an agent or a person
  //         about them, and following those made nearly every test read
  //         nearly everything: 1750 files each)
  //   leaf  read as it is: what it holds counts, nothing it names
  const direct = (file, mode = isTestSide(file) ? 'test' : 'code') => {
    const memoKey = `${mode} ${file}`;
    if (memo.has(memoKey)) return memo.get(memoKey);
    const out = new Map();
    memo.set(memoKey, out);
    // The check's own files are in every key already, and this one names
    // folders all over.
    if (mode === 'leaf' || !runsAsProgram(file) || !tree.has(file) || CHECK_FILES.includes(file)) return out;
    let text = textOf(file);
    if (text === undefined) return out;
    if (/\.(ts|mts|cts|tsx)$/.test(file)) text = text.replace(TYPE_ONLY, '');
    // Whole lines of comment run nothing, and scripts name each other in
    // theirs so widely that following them reached nearly every file
    // (remote.sh's "the rule test-remote-freshness.sh keeps").
    text = MODULE.test(file) ? text.replace(/^[ \t]*(?:\/\/|\/\*|\*(?!\/)|\*\/).*$/gm, '') : text.replace(/^[ \t]*#(?!!).*$/gm, '');
    const here = path.posix.dirname(file);
    const testSide = mode === 'test';
    // How a file this one reaches is read in turn (above).
    // Another test file named (a script's comment saying which test covers
    // it) is read at most: no test runs another.
    // A module or script the code joins a path to, or finds beside itself
    // ('run'), it imports or starts (update.ts's join(dir, 'scripts',
    // 'deploy.mjs'), tb-dev.ts's ../bin/tb): it's read as code too, its
    // imports followed (Gemini's review, 22 Nov 2026).
    const as = (f, how) => (how === 'module' || (how === 'run' && runsAsProgram(f)) ? (testSide && isTestSide(f) ? 'test' : 'code')
      : /^runner\/test\/(unit|e2e|deploy)\/.*\.test\.ts$/.test(f) ? 'leaf'
      : testSide ? (isTestSide(f) || !CODE.test(f) ? 'test' : 'code')
      : 'leaf');
    const rank = { leaf: 0, code: 1, test: 2 };
    const addFile = (f, how = 'name') => {
      if (!tree.has(f) || f === file) return;
      const m = as(f, how);
      const had = out.get(f);
      if (had && rank[had] >= rank[m]) return;
      out.set(f, m);
      if (testSide && !had && !runsAsProgram(f)) named(f, out);
    };
    if (/\bguidePath\b|\b(?:guideLine|patchesLine)\(\s*undefined\s*,/.test(text)) {
      const link = "return path.join(release?.checkout ?? sourceRepo, 'docs', 'guide.md');";
      if (file === 'runner/src/threadbear-mcp.ts' && text.includes(link) && linksGuideOnly(text)) {
        text = text.replace(link, '');
        out.set(GUIDE_LINK, 'leaf');
      } else {
        addFile(GUIDE);
      }
    }
    // Not a folder the file is in (join(import.meta.dirname, '..') is
    // where it starts from, not what it reads), nor the checkout's top.
    // What's in a folder it names is read, as text, not run: a test that
    // copies one of scripts/ by a name it makes runs a script it names too.
    const addDir = (d) => {
      if (!d || d === '.' || here === d || here.startsWith(`${d}/`)) return;
      for (const f of dirs.get(d) ?? []) if (!out.has(f)) out.set(f, 'leaf');
    };
    const near = (list) => (testSide && list.length <= 3 ? list : list.filter((f) => [here, path.posix.dirname(here), '.', 'runner'].includes(path.posix.dirname(f))));
    // A path by itself: the file or folder it names, wherever it is.
    const byPath = (s, inJoin = false) => {
      const how = inJoin ? 'run' : 'name';
      s = s.replace(/^(\.\.?\/)+/, '').replace(/\/+$/, '');
      if (!s || s.startsWith('/')) return;
      const base = path.posix.basename(s);
      if (s.includes('/')) {
        for (const f of byBase.get(base) ?? []) if (f === s || f.endsWith(`/${s}`)) addFile(f, how);
        for (const d of byBase.get(`${base}/`) ?? []) if (d === s || d.endsWith(`/${s}`)) addDir(d);
      } else if (/^[\w.@+-]+\.[A-Za-z0-9]{1,8}$/.test(s)) {
        for (const f of near(byBase.get(s) ?? [])) addFile(f, how);
      } else if (inJoin) {
        // A folder's bare name in a join: beside the file, at the top or (for
        // files under runner/) in runner/ (so `$base/src` in scripts/*.sh
        // doesn't pull in runner/src/, while `const here = import.meta.dirname;
        // path.join(here, 'templates')` still hashes runner/src/templates/).
        const baseDirs = file.startsWith('runner/') ? [here, '.', 'runner'] : [here, '.'];
        for (const d of byBase.get(`${s}/`) ?? []) if (baseDirs.includes(path.posix.dirname(d))) addDir(d);
      }
    };
    // Beside the file: './x', '../x', or join(import.meta.dirname, 'x'). A
    // module there is imported or started as a script of its own.
    const relative = (s) => {
      const r = path.posix.normalize(path.posix.join(here, s));
      // All that it could be: experiments.ts's 'experiments' is the folder
      // beside it, not itself.
      let found = false;
      // (A bundler's too: './_generated/server' is server.js.)
      for (const c of [r, `${r}.ts`, `${r}.tsx`, `${r}.js`, `${r}.mjs`, `${r}/index.ts`, `${r}/index.js`, r.endsWith('.js') ? r.replace(/\.js$/, '.ts') : '']) {
        if (c && c !== file && tree.has(c)) { addFile(c, MODULE.test(c) ? 'module' : 'run'); found = true; }
      }
      if (dirs.has(r)) { addDir(r); found = true; }
      return found;
    };
    for (const m of text.matchAll(/['"`]([^'"`\s$<>{}*|,;:!?]{2,200})['"`]/g)) {
      const s = m[1];
      if ((s.startsWith('./') || s.startsWith('../')) && relative(s)) continue;
      // From the app's code, a whole path, or a bare name of data beside it
      // (package.json); a bare module's name is mostly a message.
      if (testSide || s.includes('/') || (/\.[A-Za-z0-9]{1,8}$/.test(s) && !MODULE.test(s))) byPath(s);
    }
    for (const [first, segs, statOnly] of joins(text)) {
      const s = segs.join('/');
      if (HERE.test(first.replace(/\s+/g, '')) && relative(s)) continue;
      // In app code, statSync/existsSync(path.join(...)) inspects a path and
      // never imports or runs it (restart.ts checking <home>/runner/current/bin/tb).
      byPath(path.posix.normalize(s), testSide || !statOnly);
    }
    if (testSide || !MODULE.test(file)) {
      // A path after a variable, "${ROOT}/scripts/x.sh" or `${dir}/a/b.json`
      // (the regex below wants what comes before a path not to be a slash).
      for (const m of text.matchAll(/\$\{?[A-Za-z_][\w.]*\}?\/((?:[\w.@+-]+\/)*[\w.@+-]+)/g)) byPath(m[1], true);
    }
    if (testSide) {
      // In a script, a file's bare name outside quotes (a shell loop's `for
      // f in hangup-guard.sh perf-lock.pl`), as a quoted one. (In code those
      // are comments, and the harness every test loads names half the
      // runner in its own.)
      // After a slash too: "$here/hangup-guard.sh" is the one beside it.
      if (!MODULE.test(file)) for (const m of text.matchAll(/(?:^|[^\w.@+$-])([\w@+-][\w.@+-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?![\w/])/gm)) byPath(m[1]);
      // Names a test goes through one by one, each likely joined to a
      // folder: `for (const dir of ['convex', 'relay/convex'])`, or
      // `['client', 'core'].map(...)`, as if each were in a join.
      for (const m of text.matchAll(/(?:\bof\s*\[([^\]]*)\]|\[([^\]]*)\]\s*\.\s*(?:map|flatMap|forEach|filter|some|every)\()/g)) {
        const items = (m[1] ?? m[2]).split(',').map((x) => x.trim()).filter(Boolean);
        const lit = items.map((x) => /^(['"])([^'"`$\\]*)\1$/.exec(x)?.[2]);
        if (lit.every((x) => x !== undefined)) for (const x of lit) byPath(path.posix.normalize(x), true);
      }
      // A test that runs a command in the checkout itself (git grep, git
      // ls-files, a patch's command) can read any file of it: all of them.
      // Blank string interiors first so fixture strings like "cwd: REPO" in
      // check-cache.test.ts don't trip wildcard detection.
      const codeText = MODULE.test(file) ? blankStrings(text) : text;
      const roots = new Set(['REPO', 'ROOT', 'REPO_ROOT', 'repoRoot']);
      // Only top-level const variables proven to resolve directly to checkout
      // root `.` — with complete initializer consumption (no `&& ...`) and no
      // reassignment, destructured binding, parameter shadowing or redeclaration
      // anywhere in the file — qualify for git pathspec narrowing.
      const isCleanBinding = (name, declStart, declEnd) => {
        // Must be at brace depth 0 (top-level declaration).
        let depth = 0;
        for (let i = 0; i < declStart; i++) {
          if (codeText[i] === '{') depth++;
          else if (codeText[i] === '}') depth--;
        }
        if (depth !== 0) return false;
        // Inspect every other occurrence of `name` in codeText: reject any
        // assignment, arrow param, destructuring, param list, catch, for-in/of,
        // class/function/import/var/let/const binding.
        const occRe = new RegExp(`(?<![.\\w$])${name}\\b`, 'g');
        for (const occ of codeText.matchAll(occRe)) {
          if (occ.index >= declStart && occ.index < declEnd) continue;
          const after = codeText.slice(occ.index + name.length);
          if (/^\s*(?:=(?!=)|=>)/.test(after)) return false;
          // Check statement prefix back to nearest statement separator: reject
          // if preceded by a declaration keyword with no `=`, `in`, `of`, or
          // closed `)` before `occ.index` (so `for (const f of xs) use(REPO)`
          // is allowed while `let REPO;` / `const REPO = ...` is rejected).
          const stmtStart = Math.max(codeText.lastIndexOf('\n', occ.index), codeText.lastIndexOf(';', occ.index), codeText.lastIndexOf('{', occ.index), codeText.lastIndexOf('}', occ.index)) + 1;
          const stmtBefore = codeText.slice(stmtStart, occ.index);
          if (/\b(?:const|let|var|function|class|import)\b/.test(stmtBefore) && !/[=)]|\b(?:in|of)\b/.test(stmtBefore)) return false;
          // Walk enclosing delimiters around occ.index:
          // - `{...}` or `[...]` followed by `=` or `=>` (destructuring/params)
          // - `{...}` preceded by `import` (`import { x as REPO }`)
          // - `(...)` followed by `{`, `=>`, or `:` (function/method/arrow/catch/for header)
          let d = 0;
          for (let i = occ.index - 1; i >= 0; i--) {
            const c = codeText[i];
            if (c === ')' || c === ']' || c === '}') d++;
            else if (c === '(' || c === '[' || c === '{') {
              if (d > 0) { d--; continue; }
              const closeChar = c === '(' ? ')' : c === '[' ? ']' : '}';
              const parsed = splitBalanced(codeText, i + 1, c, closeChar);
              if (!parsed) return false;
              const tail = codeText.slice(parsed.end + 1);
              if (c === '{' || c === '[') {
                if (/^\s*(?:=(?!=)|=>|:|!|\b(?:in|of)\b)/.test(tail)) return false;
                const head = codeText.slice(Math.max(0, i - 20), i);
                if (/\b(?:const|let|var|import)\s*$/.test(head)) return false;
              } else if (c === '(') {
                if (/^\s*(?:\{|=>|:)/.test(tail)) return false;
                const head = codeText.slice(Math.max(0, i - 20), i);
                if (/\b(?:for|catch)\s*$/.test(head)) return false;
              }
            }
          }
        }
        return true;
      };
      const exactRoots = new Set();
      for (const m of codeText.matchAll(/\b(const|let)\s+(\w+)\s*=\s*path\.(?:resolve|join)\(([^;\n]*)\)\s*;/g)) {
        const inner = text.slice(m.index + m[0].indexOf('(') + 1, m.index + m[0].lastIndexOf(')'));
        const parsed = splitBalanced(inner + ')', 0, '(', ')');
        const j = joins(`join(${inner})`)[0];
        if (j && HERE.test(j[0].replace(/\s+/g, '')) && path.posix.normalize(path.posix.join(here, ...j[1])) === '.') {
          roots.add(m[2]);
          if (m[1] === 'const' && parsed && parsed.end === inner.length && parsed.args.length === 1 + j[1].length && isCleanBinding(m[2], m.index, m.index + m[0].length)) {
            exactRoots.add(m[2]);
          }
        }
      }
      // Or hands the checkout to code that goes through it (protocol
      // citations' check(ROOT), a git history read, a workflow scan).
      const pathish = /^(?:join|resolve|relative|dirname|basename|normalize|split|update|includes|startsWith|endsWith|replace|replaceAll|indexOf|push|add|has|set|get|log|equal|ok|match|existsSync|statSync|lstatSync|realpathSync|readdirSync|rmSync|mkdirSync|rmdirSync|unlinkSync|chmodSync)$/;
      let wild = false;
      for (const r of roots) {
        for (const m of codeText.matchAll(new RegExp(`(?:\\bcwd:\\s*${r}\\b|['"]-C['"],\\s*${r}\\b)`, 'g'))) {
          const scoped = MODULE.test(file) && exactRoots.has(r) ? scopedGitPaths(text, codeText, m.index, r, tree, dirs) : null;
          if (scoped) {
            // Explicit git pathspecs include all descendants even when the
            // directory is an ancestor of this test file (e.g. `-- runner`).
            for (const p of scoped) {
              if (tree.has(p)) addFile(p);
              else for (const f of dirs.get(p) ?? []) if (f !== file && !out.has(f)) out.set(f, 'leaf');
            }
          } else {
            wild = true;
            break;
          }
        }
        if (wild) break;
        if ([...codeText.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)\\(\\s*${r}\\s*[,)]`, 'g'))].some((m) => !pathish.test(m[1]))) { wild = true; break; }
      }
      if (wild) out.set('*', 'leaf');
    }
    // And from the tests' side, or a script, paths with a folder in them
    // outside quotes, or inside a shell's "$ROOT/scripts/x.sh" (in the app's
    // code those are in comments and messages: what it reads it names in
    // quotes or a join).
    if (testSide || !MODULE.test(file)) for (const m of text.matchAll(/(?:^|[^\w.@+/-])((?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z0-9]{1,8})(?![\w/])/gm)) {
      const s = m[1];
      for (const f of byBase.get(path.posix.basename(s)) ?? []) if (f === s || f.endsWith(`/${s}`) || s.endsWith(`/${f}`)) addFile(f);
    }
    return out;
  };
  // Everything a file reaches, each the strongest way it's reached.
  const closure = (file) => {
    const rank = { leaf: 0, code: 1, test: 2 };
    const seen = new Map();
    const todo = [[file, isTestSide(file) ? 'test' : 'code']];
    let all = false;
    while (todo.length) {
      const [f, m] = todo.pop();
      if (f === '*') { all = true; continue; }
      if (seen.has(f) && rank[seen.get(f)] >= rank[m]) continue;
      seen.set(f, m);
      for (const [g, gm] of direct(f, m)) if (!seen.has(g) || rank[seen.get(g)] < rank[gm]) todo.push([g, gm]);
    }
    const out = new Set(all ? tree.keys() : seen.keys());
    // Node reads the package.json beside a module and in each folder above
    // it for its "type" (android-push's relay/package.json), and esbuild the
    // tsconfig.json (site-no-frames bundles convex/http.ts): those that are
    // there, and those that aren't, as one appearing changes how it loads.
    for (const f of seen.keys()) {
      if (!MODULE.test(f)) continue;
      for (let d = path.posix.dirname(f); ; d = path.posix.dirname(d)) {
        // And the tsconfig.json a bundler (esbuild) reads the same way.
        for (const n of ['package.json', 'tsconfig.json']) out.add(d === '.' ? n : `${d}/${n}`);
        if (d === '.') break;
      }
    }
    return out;
  };
  return { direct, closure };
}

export function testKeys(root, tree, files, { withFiles = false } = {}) {
  const reader = makeReader(root, tree);
  const common = new Set([...CHECK_FILES, ...REPO_SETTINGS]);
  for (const f of TEST_FILES) for (const g of reader.closure(f)) common.add(g);
  const out = new Map();
  for (const t of files) {
    const all = [...reader.closure(`runner/${t}`), ...common];
    const key = keyOf(tree, all, ['test', `file ${t}`, `node ${process.version}`, PLATFORM]);
    out.set(t, withFiles ? { key, files: all } : key);
  }
  return out;
}

// ---- Mike's releases --------------------------------------------------------

// In a fork, a test file that reads exactly what Mike's newest release has
// (every file it reaches, byte for byte) passed his check already: his main
// takes commits only through tb land's check, and a release is a main commit
// his runner ran for six hours and GitHub's checks passed on
// (docs/setup-and-updates.md, "Releases, not Mike's main"). So it isn't run
// again here. Ville, 22 Nov 2026: "If Mike has changed the runner but I
// haven't it shouldn't need to rerun checks as Mike ran them before
// releasing". Every file counts, the check's own and the test helpers
// loaded around every test file too: with those left out, a fork that broke
// clean-env.ts skipped every test file, and nothing loaded it (Gemini's
// review, 22 Nov 2026). Only a release the runner checked the signature of
// counts (refs/threadbear/upstream/), never a release/ tag, which anyone
// can make on any commit (Codex's). THREADBEAR_CHECK_TRUST_RELEASE=off turns it off. Never in Mike's own copy
// (origin is mikecann/threadbear): his release is a commit of his main, so
// it would vouch for his own unchecked work, and his checks run in full.

// A fork's origin as host/owner/repo, or '' when it isn't a plain https or
// ssh address (scp-style included) with a clean path: a local path, another
// protocol, a port, a query, an empty or dotted path part. Mike's copy is
// told apart by its path alone, whatever the host or ssh user, as an ssh
// host alias (git@gh-work:mikecann/threadbear) reaches GitHub too: a list of
// the ways Mike's address can be written can't be complete (Gemini's review
// of 187/188, 27 Nov 2026: a doubled slash and a local path both read as a
// fork), so anything that isn't plainly someone else's isn't a fork.
export function forkKey(value) {
  const text = value.trim();
  let host, pathname;
  const scp = /^(?:[A-Za-z0-9._~+-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):([^:]+)$/.exec(text);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return ''; }
    if (!['https:', 'ssh:'].includes(url.protocol) || url.search || url.hash || url.port || url.password || !url.hostname || /%/.test(url.pathname)) return '';
    host = url.hostname; pathname = url.pathname;
  } else if (scp && !scp[2].startsWith('/')) {
    host = scp[1]; pathname = scp[2];
  } else {
    return '';
  }
  const parts = pathname.replace(/^\//, '').replace(/\/$/, '').replace(/\.git$/i, '').split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || !/^[A-Za-z0-9._-]+$/.test(p))) return '';
  const key = `${host}/${parts.join('/')}`.toLowerCase();
  return /(^|\/)mikecann\/threadbear$/.test(key) ? '' : key;
}

// The newest verified release already in HEAD: { name, tree } or undefined.
export function releaseIn(root) {
  if (process.env.THREADBEAR_CHECK_TRUST_RELEASE === 'off') return undefined;
  try { refuseSubstitutes(root); } catch { return undefined; }
  const git = (args) => gitResult(root, args);
  // A fork's own copy only: one with an origin that isn't Mike's. Mike's
  // copy, and a check host's copy (no origin), never take a release's word.
  const origin = git(['config', '--get-all', 'remote.origin.url']);
  const urls = origin.ok ? origin.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  if (urls.length !== 1 || !forkKey(urls[0])) return undefined;
  // refs/threadbear/upstream/ holds the releases the runner checked the
  // signature of (runner/src/upstream.ts).
  const r = git(['for-each-ref', '--merged', 'HEAD', '--sort=-refname', '--count=1', '--format=%(refname)', 'refs/threadbear/upstream/']);
  const name = r.ok ? r.stdout.trim() : '';
  if (!name) return undefined;
  try { verifyRepositoryObjects(root, [`${name}^{commit}`]); } catch { return undefined; }
  const ls = git(['ls-tree', '-r', '-z', `${name}^{commit}`]);
  if (!ls.ok) return undefined;
  const tree = new Map();
  for (const entry of ls.stdout.split('\0')) {
    const m = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/s.exec(entry);
    if (m && m[1] !== '160000') tree.set(m[3], `${m[1]}-${m[2]}`);
  }
  return { name: name.replace(/^refs\/threadbear\/upstream\//, ''), tree };
}

export function sameAsRelease(tree, release, files) {
  return files.every((f) => inputStamp(release.tree, f) === inputStamp(tree, f));
}

// When a key passed: the record's text, or undefined if there's none or it's
// older than RECORD_DAYS.
export function passed(records, kind, key, now = Date.now()) {
  const file = path.join(records, kind, key);
  try {
    const st = fs.statSync(file);
    if (now - st.mtimeMs > RECORD_DAYS * 86_400_000) return undefined;
    return fs.readFileSync(file, 'utf8').trim() || 'before';
  } catch {
    return undefined;
  }
}

// ---- command line -----------------------------------------------------------

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'tree') {
    const [root, out] = rest;
    const tree = treeOf(path.resolve(root));
    fs.writeFileSync(out, [...tree].map(([f, h]) => `${h} ${f}`).join('\n') + '\n');
    return 0;
  }
  if (cmd === 'step') {
    const [treeFile, root, name, ...args] = rest;
    const key = stepKey(readTree(treeFile), name, args, { root, tools: toolVersion(treeFile, args, root) });
    if (key) console.log(key);
    return 0;
  }
  if (cmd === 'tests') {
    const [treeFile, root, records, ...files] = rest;
    const tree = readTree(treeFile);
    const lines = [];
    let release;
    for (const [t, { key, files: read }] of testKeys(root, tree, files, { withFiles: true })) {
      let when = passed(records, 'tests', key);
      if (!when) {
        if (release === undefined) release = releaseIn(root) ?? null;
        if (release && sameAsRelease(tree, release, read)) when = `as in Mike's release ${release.name}`;
      }
      lines.push(when ? `skip ${t} ${key} ${when}` : `run ${t} ${key}`);
    }
    if (lines.length) console.log(lines.join('\n'));
    return 0;
  }
  console.error('usage: check-cache.mjs tree|step|tests ...');
  return 2;
}

// pathToFileURL, not `file://${argv[1]}`: a path with a space (Application
// Support on a runner) is %20 in import.meta.url, and main never ran; realpath
// as import.meta.url has symlinks resolved (/tmp on a Mac).
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
