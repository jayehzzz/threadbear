#!/usr/bin/env node
// Git merge driver for eslint-suppressions.json, the lint problems recorded
// as exempt: `merge=suppressions` in .gitattributes, set up as
// merge.suppressions.driver by worktree-setup.sh. Called as
//   merge-suppressions.mjs <base> <ours> <theirs>
// it writes the merge into <ours>.
//
// The file is a count per file and rule. Two threads that each fixed or
// recorded problems, landing at once, touched neighbouring lines of it, and
// a text merge called that a conflict that stopped the second landing. Here
// each count comes out as the base's plus what each side added, less the
// larger of what they took away when both took some. Not the two added up:
// they may have fixed the same problem, and a count too low fails the next
// lint, where one too high only leaves slack. A count of 0 drops out, as
// ESLint drops it.
//
// It was the smaller of the two until 10 Dec 2026, which came out above the
// side that fixed more. Once a raised count had to match the code
// (scripts/check-suppressions.mjs), that stopped a branch where both sides
// had used ESLint as told: base 3, main fixed two and pruned to 1, a thread
// fixed the third and pruned to 2, merged 2, which read as raised from
// main's 1 with nothing left in the code (Codex's review). The larger is
// never above either side, so it can't read as a raise, and with only fixes
// on both sides it can't be too low: what's left is at most the base less
// the bigger set of fixes.
//
// Where it can still come out too low: a side's count went down on balance
// but it added problems too (fixed two, added one, pruned), and the other
// side fixed the same two. The counts alone don't show the one added, the
// rebased branch then fails lint as one over its count, and `npx eslint
// <file> --suppress-rule <rule>` records it.
//
// The output is what ESLint writes (keys sorted, two spaces, no newline at
// the end), so a later `eslint --prune-suppressions` changes only what it
// prunes. A side that isn't JSON (a conflict left in by hand) is a
// conflict: exit 1, ours untouched.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** @typedef {Record<string, Record<string, { count: number }>>} Suppressions */

/** @param {Suppressions} s */
const flat = (s) => {
  const m = new Map();
  for (const [file, rules] of Object.entries(s ?? {}))
    for (const [rule, { count }] of Object.entries(rules ?? {})) m.set(JSON.stringify([file, rule]), count);
  return m;
};

/** @param {unknown} value */
const sorted = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(/** @type {Record<string, unknown>} */ (value)[k])]));
};

/**
 * The three-way merge of three suppressions files, as text.
 * @param {string} base @param {string} ours @param {string} theirs
 * @returns {string}
 */
export function mergeSuppressions(base, ours, theirs) {
  const [o, a, b] = [base, ours, theirs].map((t) => flat(t.trim() ? JSON.parse(t) : {}));
  /** @type {Suppressions} */
  const out = {};
  for (const key of new Set([...o.keys(), ...a.keys(), ...b.keys()])) {
    const was = o.get(key) ?? 0;
    const da = (a.get(key) ?? 0) - was;
    const db = (b.get(key) ?? 0) - was;
    const taken = da < 0 && db < 0 ? Math.min(da, db) : Math.min(da, 0) + Math.min(db, 0);
    const count = was + Math.max(da, 0) + Math.max(db, 0) + taken;
    if (count <= 0) continue;
    const [file, rule] = JSON.parse(key);
    (out[file] ??= {})[rule] = { count };
  }
  const text = JSON.stringify(sorted(out), null, 2);
  // A Windows checkout may have the file with CRLF (core.autocrlf): keep ours'.
  return ours.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [basePath, oursPath, theirsPath] = process.argv.slice(2);
  if (!theirsPath) {
    process.stderr.write('usage: merge-suppressions.mjs <base> <ours> <theirs>\n');
    process.exit(2);
  }
  const read = (p) => fs.readFileSync(p, 'utf8');
  let merged;
  try {
    merged = mergeSuppressions(read(basePath), read(oursPath), read(theirsPath));
  } catch (e) {
    process.stderr.write(`eslint-suppressions.json: couldn't merge (${e instanceof Error ? e.message : String(e)}); take main's copy, then record only what this branch adds with \`npx eslint <files> --suppress-rule <rule>\`.\n`);
    process.exit(1);
  }
  fs.writeFileSync(oursPath, merged);
}
