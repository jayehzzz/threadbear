#!/usr/bin/env node
// check.sh's "lint suppressions" step: a count in eslint-suppressions.json
// that this change raised, or an entry it added, has to be exactly what
// ESLint finds in that file now.
//
// The file is ESLint's to write (`npx eslint <file> --suppress-rule <rule>`
// records, `--prune-suppressions` removes). AGENTS.md said not to edit it by
// hand, and with that line taken out 4 runs of 5 opened the JSON and bumped
// a count or added an entry (runner/evals/repo-rules, 10 Dec 2026). A hand
// edit that writes what ESLint would have written can't be told apart and
// does no harm. One that is wrong does: a count above the real number is
// slack that lets the next problems of that rule into the file unseen, and
// an entry for a file or rule with no such problem is the same.
//
// So only what rose is looked at, against the same base check.sh uses for
// "what changed" (where this checkout left main):
//   - a count higher than the base's, or an entry the base doesn't have:
//     must equal the number of problems ESLint reports for that rule in
//     that file, with the suppressions off;
//   - a count the same or lower: not looked at. One left too high after a
//     problem was fixed is tolerated on purpose (check.sh lints with
//     --pass-on-unpruned-suppressions), and a merge by count can leave one
//     too (scripts/merge-suppressions.mjs);
//   - a file that isn't JSON of the shape ESLint writes fails.
//
// Nothing rose: no ESLint run, a few milliseconds. Otherwise ESLint runs
// once, over just the files whose entries rose.
//
// Not a hash of the file kept beside it: the file merges by count, so a
// hash would be wrong after every merge.
//
//   node scripts/check-suppressions.mjs                 against where HEAD left the main branch
//   node scripts/check-suppressions.mjs --base <commit> against that commit's copy (lint.yml)
//   node scripts/check-suppressions.mjs --base-file <f> against that file (a check host's copy
//                                                       has no history: check-remote.sh sends it)
//   node scripts/check-suppressions.mjs --write-base <f> writes the base's copy to <f>, checks nothing
//   --root <dir>   the checkout, when it isn't the one this script is in
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const FILE = 'eslint-suppressions.json';

/** @typedef {Record<string, Record<string, { count: number }>>} Suppressions */
/** @typedef {{ file: string, rule: string, was: number, count: number }} Raised */
/** @typedef {Raised & { real: number, gone?: boolean }} Finding */

/**
 * The file's text as counts, or an Error saying what about it isn't what
 * ESLint writes.
 * @param {string} text @returns {Suppressions}
 */
export function parseSuppressions(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new Error(`it isn't JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!plain(value)) throw new Error('it should be an object of files');
  for (const [file, rules] of Object.entries(value)) {
    if (!plain(rules)) throw new Error(`"${file}" should be an object of rules`);
    for (const [rule, entry] of Object.entries(rules)) {
      const keys = plain(entry) ? Object.keys(entry) : [];
      if (keys.length !== 1 || keys[0] !== 'count' || !Number.isInteger(entry.count) || entry.count < 1) {
        throw new Error(`"${file}" "${rule}" should be { "count": <a whole number above 0> }`);
      }
    }
  }
  return value;
}

/**
 * The entries whose count is above the base's, or that the base doesn't have.
 * @param {Suppressions} base @param {Suppressions} now @returns {Raised[]}
 */
export function raisedEntries(base, now) {
  const out = [];
  for (const file of Object.keys(now).sort()) {
    for (const rule of Object.keys(now[file]).sort()) {
      const was = base[file]?.[rule]?.count ?? 0;
      const { count } = now[file][rule];
      if (count > was) out.push({ file, rule, was, count });
    }
  }
  return out;
}

/**
 * The raised entries whose count isn't the real one. `real` is ESLint's
 * count of problems per file and rule, with the suppressions off; a file or
 * rule it doesn't have counts as none.
 * @param {Suppressions} base @param {Suppressions} now
 * @param {Record<string, Record<string, number>>} real @returns {Finding[]}
 */
export function wrongCounts(base, now, real) {
  return raisedEntries(base, now)
    .map((r) => ({ ...r, real: real[r.file]?.[r.rule] ?? 0 }))
    .filter((r) => r.count !== r.real);
}

/**
 * What a failed check says: each wrong count with the command that sets it
 * right, and how the file is changed. `notes` are lines about files ESLint
 * couldn't read.
 * @param {Finding[]} findings @param {string[]} [notes] @returns {string}
 */
export function report(findings, notes = []) {
  const lines = [`${FILE} has counts this change raised that don't match the code:`, ''];
  for (const f of findings) {
    lines.push(`  ${f.file}  ${f.rule}: ${f.count} written (${f.was ? `was ${f.was}` : 'a new entry'}), ESLint finds ${f.real}`);
    // (Pruning any file drops the entries of files that are gone.)
    lines.push(f.gone ? "    the file isn't in the checkout: npx eslint <a file you changed> --prune-suppressions"
      : f.count > f.real ? `    npx eslint ${f.file} --prune-suppressions`
        : `    fix what was added, or: npx eslint ${f.file} --suppress-rule ${f.rule}`);
  }
  lines.push('', ...notes, ...(notes.length ? [''] : []),
    `Don't edit ${FILE} by hand: ESLint writes it.`,
    '  npx eslint <file> --suppress-rule <rule>   records the problems of that rule the file has now',
    '  npx eslint <file> --prune-suppressions     takes out the ones that are fixed',
    'Fixing the problem is better than recording it.');
  return lines.join('\n');
}

// ---- the real counts --------------------------------------------------------

// ESLint's own program: the checkout's, or this script's checkout's when the
// one being checked has no packages (a test's small project).
function eslintBin(root) {
  for (const from of [path.join(root, 'package.json'), fileURLToPath(import.meta.url)]) {
    try {
      const pkg = createRequire(from).resolve('eslint/package.json');
      const bin = JSON.parse(fs.readFileSync(pkg, 'utf8')).bin;
      return path.join(path.dirname(pkg), typeof bin === 'string' ? bin : bin.eslint);
    } catch {
      // the next place
    }
  }
  throw new Error("ESLint isn't installed here (npm ci in the repo's root)");
}

// The problems ESLint reports in `files`, by file and rule, as it counts
// them for the suppressions file: errors only, with a rule's name
// (SuppressionsService.countViolationsByRule). The suppressions are off (an
// empty file given as theirs), so every problem shows; the repo's config and
// its inline disable comments apply as in any lint. Files ESLint's config
// ignores, or that are gone (`gone`), come back with nothing.
function realCounts(root, files) {
  /** @type {Record<string, Record<string, number>>} */
  const real = {};
  const notes = [];
  const there = files.filter((f) => fs.existsSync(path.join(root, f)));
  const gone = files.filter((f) => !there.includes(f));
  if (!there.length) return { real, notes, gone };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-suppressions-'));
  try {
    const none = path.join(tmp, 'none.json');
    fs.writeFileSync(none, '{}');
    // The type-aware rules take more than Node's default heap on a big file
    // (check.sh's lint step says the same of the whole lint).
    const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=4096`.trim() };
    const r = spawnSync(process.execPath, [eslintBin(root), '--no-warn-ignored', '--format', 'json', '--suppressions-location', none, ...there],
      { cwd: root, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    // 0: no problems; 1: some, which is what's being counted; anything else: it didn't run.
    if (r.status !== 0 && r.status !== 1) throw new Error(`ESLint didn't run (exit ${r.status ?? r.signal}):\n${(r.stderr || r.stdout || String(r.error ?? '')).trim().slice(-2000)}`);
    for (const result of JSON.parse(r.stdout)) {
      const file = path.relative(root, result.filePath).split(path.sep).join('/');
      for (const m of result.messages) {
        if (m.fatal) notes.push(`  ${file} couldn't be read by ESLint: ${m.message}`);
        if (m.severity !== 2 || !m.ruleId) continue;
        (real[file] ??= {})[m.ruleId] = (real[file]?.[m.ruleId] ?? 0) + 1;
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { real, notes, gone };
}

// ---- the base ---------------------------------------------------------------

// The file's text at `commit` (where HEAD left main, with none given) as
// { text }, '{}' when that commit has no such file, or { why } when git
// can't say. Git through the runner's own careful git, as check.sh's other
// scripts do; loaded only here, as a check host's run and the tests of the
// comparison need none of it.
//
// Main is the branch, by its full name: a tag called main is what a bare
// `main` means to git (tags come first), and one put on the branch's own
// tip made HEAD its own base, so nothing ever read as raised (Codex's
// review, 10 Dec 2026).
const MAIN = 'refs/heads/main';
async function baseFromGit(root, commit) {
  const { gitResult } = await import('../runner/scripts/deploy-git.mjs');
  let at = commit;
  if (!at) {
    if (!gitResult(root, ['rev-parse', '--verify', '--quiet', `${MAIN}^{commit}`]).ok) return { why: 'this checkout has no main branch' };
    const base = gitResult(root, ['merge-base', 'HEAD', MAIN]);
    if (!base.ok) return { why: 'HEAD and the main branch share no history' };
    at = base.stdout.trim();
  }
  const listed = gitResult(root, ['ls-tree', at, '--', FILE]);
  if (!listed.ok) return { why: `git can't read ${at}` };
  if (!listed.stdout.trim()) return { text: '{}' };
  const shown = gitResult(root, ['show', `${at}:${FILE}`]);
  // A blank file is no suppressions, as the merge driver takes it.
  return shown.ok ? { text: shown.stdout.trim() ? shown.stdout : '{}' } : { why: `git can't read ${FILE} at ${at}` };
}

async function main(argv) {
  const opts = { root: path.join(path.dirname(fileURLToPath(import.meta.url)), '..') };
  for (let i = 0; i < argv.length; i += 2) {
    const name = { '--root': 'root', '--base': 'base', '--base-file': 'baseFile', '--write-base': 'writeBase' }[argv[i]];
    if (!name || argv[i + 1] === undefined) {
      process.stderr.write('usage: check-suppressions.mjs [--root <dir>] [--base <commit> | --base-file <file>] [--write-base <file>]\n');
      return 2;
    }
    opts[name] = argv[i + 1];
  }
  const root = path.resolve(opts.root);

  if (opts.baseFile && !fs.existsSync(opts.baseFile)) {
    console.log(`${FILE} changed, but main's copy to hold it against (${opts.baseFile}) didn't come with this copy of the checkout, so its counts can't be checked here. Run ./check.sh --local --only "lint suppressions" in the checkout itself.`);
    return 1;
  }
  const { text: baseText, why } = opts.baseFile ? { text: fs.readFileSync(opts.baseFile, 'utf8') } : await baseFromGit(root, opts.base);
  if (baseText === undefined) {
    // Nothing to hold the counts against is a failure, not a pass: this runs
    // because the file changed, and a check that can't look says so.
    console.log(`${FILE}'s counts can't be checked: ${why}, so there is no copy of the file to hold them against. To hold them against a commit you name: node scripts/check-suppressions.mjs --base <commit>.`);
    return 1;
  }
  if (opts.writeBase) {
    fs.writeFileSync(opts.writeBase, baseText);
    return 0;
  }

  const file = path.join(root, FILE);
  let now;
  try {
    now = fs.existsSync(file) ? parseSuppressions(fs.readFileSync(file, 'utf8')) : {};
  } catch (e) {
    console.log(`${FILE} isn't what ESLint writes: ${e.message}.\n\nDon't edit it by hand. Take main's copy (git checkout main -- ${FILE}), then record only what this change adds with \`npx eslint <file> --suppress-rule <rule>\`.`);
    return 1;
  }
  // A base that can't be read as counts holds nothing back: every entry is
  // then checked, which is slow and right.
  let base = {};
  try {
    base = parseSuppressions(baseText);
  } catch {
    // as above
  }

  const raised = raisedEntries(base, now);
  if (!raised.length) {
    console.log(`${FILE}: no count raised, nothing to check.`);
    return 0;
  }
  const files = [...new Set(raised.map((r) => r.file))];
  const { real, notes, gone } = realCounts(root, files);
  const wrong = wrongCounts(base, now, real).map((f) => (gone.includes(f.file) ? { ...f, gone: true } : f));
  if (!wrong.length) {
    console.log(`${FILE}: ${raised.length} raised ${raised.length === 1 ? 'count matches' : 'counts match'} what ESLint finds (${files.length} ${files.length === 1 ? 'file' : 'files'} linted).`);
    return 0;
  }
  console.log(report(wrong, notes));
  return 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.log(`${FILE} couldn't be checked: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  });
}
