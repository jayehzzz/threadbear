// Property tests for "is this path inside that folder" (patches.ts isInside;
// codex-home-share.ts sameLinkTarget and linkTargetInside, in both path.posix
// and path.win32), against an oracle built from path.resolve and
// path.relative, over paths made of awkward segments ('..', '.', '', '..foo',
// 'ü', 'a b') joined by '/' or '//' (and '\' on Windows).
//
// Bug family "a path check that a crafted path walks out of":
//   fc04a55e2  Keep nested snapshot paths inside real directories
//   d09ca82a0  Undo of an edit: never through a link, a pipe, or a moved thread's diffs
//   98a6d7828  Fresh worktree trust: bounded reads, no links followed
//   913606cba  Preserve relative local Windows symlink targets with parent segments
//   6ac0c6db6  Open policy on Windows: a path still verbatim, or naming a device, is refused, not opened broken
//
// Two kinds of disagreement are told apart: an unsafe one (says inside for a
// path that's outside) and a fail-safe one (refuses a path that's really
// inside). The first must never happen; two of the second (a child named
// "..foo", a root folder) were fixed on 4 Dec.
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isInside } from '../../src/patches.ts';
import { linkTargetInside, sameLinkTarget } from '../../src/codex-home-share.ts';
import { array, check, elementOf, frequency, map, oneOf, record, tuple, type Gen } from '../helpers/prop.ts';

const SEGMENTS = ['a', '..', '.', '', '..foo', 'ü', 'a b'] as const;

// A relative path: segments joined by '/' or '//'.
const relPosix: Gen<string> = map(array(tuple(elementOf<string>(...SEGMENTS), elementOf('/', '//')), { max: 6 }), (parts) =>
  parts.map(([seg, sep], i) => (i === 0 ? seg : sep + seg)).join(''),
);
const posixPath: Gen<string> = frequency<string>([4, map(relPosix, (r) => '/' + r)], [1, relPosix]);
const absPosix: Gen<string> = map(relPosix, (r) => '/' + r);

// ---- oracles ----

// Strictly or not, under `dir`, by string prefix on resolved paths (a
// different construction from the code's).
function posixUnder(target: string, dir: string, strict: boolean): boolean {
  const t = path.posix.resolve(target);
  const d = path.posix.resolve(dir);
  if (t === d) return !strict;
  return t.startsWith(d === '/' ? '/' : d + '/');
}

// Windows: by path.win32.relative, which compares without case.
function winUnder(target: string, dir: string, strict: boolean): boolean {
  const rel = path.win32.relative(path.win32.resolve(dir), path.win32.resolve(target));
  if (rel === '') return !strict;
  return rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel);
}

// ---- isInside (posix: it uses the platform's path) ----

test('isInside never says inside for a path that resolves outside the parent', async () => {
  if (path.sep !== '/') return;
  await check('isInside sound', tuple(posixPath, posixPath), ([dir, parent]) => {
    if (isInside(dir, parent)) assert.ok(posixUnder(dir, parent, false), `isInside(${JSON.stringify(dir)}, ${JSON.stringify(parent)}) said inside`);
  }, { runs: 400 });
});

test('isInside says inside for every path under the parent, a first segment named like ..foo too', async () => {
  if (path.sep !== '/') return;
  await check('isInside complete', tuple(posixPath, posixPath), ([dir, parent]) => {
    assert.equal(isInside(dir, parent), posixUnder(dir, parent, false));
  }, { runs: 400, examples: [['/a/..foo', '/a'], ['/..foo', '/']] });
});

test('isInside: a parent is inside itself, and inside is transitive', async () => {
  if (path.sep !== '/') return;
  await check('isInside reflexive transitive', tuple(posixPath, posixPath, posixPath), ([a, b, c]) => {
    assert.equal(isInside(a, a), true);
    if (isInside(a, b) && isInside(b, c)) assert.equal(isInside(a, c), true);
  }, { runs: 300 });
});

// ---- link targets, posix ----

type LinkCase = { link: string; got: string; dir: string };
const posixLink: Gen<LinkCase> = record({ link: absPosix, got: posixPath, dir: absPosix });

test('linkTargetInside (posix) never says inside for a target outside the folder or the folder itself', async () => {
  await check('linkTargetInside posix sound', posixLink, ({ link, got, dir }) => {
    const target = path.posix.resolve(path.posix.dirname(link), got);
    if (linkTargetInside(link, got, dir, path.posix)) assert.ok(posixUnder(target, dir, true), `${target} said inside ${dir}`);
  }, { runs: 500 });
});

test('linkTargetInside (posix) says inside for every target strictly under the folder, the root too', async () => {
  await check('linkTargetInside posix complete', posixLink, ({ link, got, dir }) => {
    const target = path.posix.resolve(path.posix.dirname(link), got);
    assert.equal(linkTargetInside(link, got, dir, path.posix), posixUnder(target, dir, true));
  }, { runs: 500, examples: [{ link: '/l', got: 'a', dir: '/' }] });
});

test('sameLinkTarget (posix) is true exactly when the target resolves to the wanted path', async () => {
  await check('sameLinkTarget posix', record({ link: absPosix, got: posixPath, want: absPosix }), ({ link, got, want }) => {
    const target = path.posix.resolve(path.posix.dirname(link), got);
    assert.equal(sameLinkTarget(link, got, want, path.posix), target === path.posix.resolve(want));
  }, { runs: 500 });
});

// ---- link targets, Windows ----

const WIN_SEGMENTS = [...SEGMENTS, 'A', 'Ü'];
const relWin: Gen<string> = map(array(tuple(elementOf<string>(...WIN_SEGMENTS), elementOf('\\', '/', '\\\\', '//')), { max: 6 }), (parts) =>
  parts.map(([seg, sep], i) => (i === 0 ? seg : sep + seg)).join(''),
);
const drive = elementOf('C:', 'c:', 'D:');
const absWin: Gen<string> = map(tuple(drive, relWin), ([d, r]) => `${d}\\${r}`);
// What readlink can hand back on Windows: a plain path, relative or not, or
// a junction's verbatim form (\\?\ or \??\) of an absolute one.
type WinGot = { body: string; prefix: string };
const winGot: Gen<WinGot> = oneOf<WinGot>(
  map(absWin, (body) => ({ body, prefix: '' })),
  map(relWin, (body) => ({ body, prefix: '' })),
  map(tuple(absWin, elementOf('\\\\?\\', '\\??\\')), ([body, prefix]) => ({ body, prefix })),
);
const winLink = record({ link: absWin, got: winGot, dir: absWin });

// Two slashes with no share after them ("\\\\a", "//") name a server, not a
// folder, though path.win32.resolve puts them on the drive: inside nothing.
const shareless = (p: string) => /^[\\/]{2}/.test(p) && !/^[\\/]{2}[^\\/]+[\\/][^\\/]/.test(p);
// Windows leaves a verbatim path as written: "/", an empty segment, "." and
// ".." are names in it, not steps, so it names no folder of these.
const untidy = (prefix: string, body: string) => prefix !== '' && /\/|\\\\|(?:^|\\)\.{1,2}(?:\\|$)/.test(body);

// Device (\\.\), verbatim UNC, volume and device-namespace forms, a share
// that isn't one, and slashes either way, for soundness only: the code reads
// none of them as a drive path, which refuses (fail-safe). Each of these said
// inside once (cross-lab review, 4 Dec).
const ODD_PREFIXES = ['\\\\.\\', '\\\\?\\UNC\\', '\\??\\UNC\\', '\\\\?\\unc\\', '\\??\\Unc\\', '\\\\?\\Volume{01234567-89ab}\\', '\\??\\Volume{01234567-89ab}\\', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume2\\', '//', '\\/', '/\\', '\\\\'];
const winGotAny: Gen<WinGot> = oneOf<WinGot>(
  winGot,
  map(tuple(absWin, elementOf(...ODD_PREFIXES)), ([body, prefix]) => ({ body, prefix })),
  map(tuple(relWin, elementOf(...ODD_PREFIXES, '\\\\?\\C:', '\\\\?\\', '\\??\\')), ([body, prefix]) => ({ body, prefix })),
  // A verbatim UNC path to the share the folders below are on.
  map(tuple(relWin, elementOf('\\\\?\\UNC\\', '\\??\\unc\\')), ([r, prefix]) => ({ body: `main\\skills\\${r}`, prefix })),
  // Drive-relative: from that drive's working folder, which isn't known.
  map(tuple(drive, relWin), ([d, r]) => ({ body: d + r, prefix: '' })),
);
// A link folder on a share as well as a drive.
const anyWinDir: Gen<string> = frequency<string>([3, absWin], [1, map(relWin, (r) => `\\\\main\\skills\\${r}`)]);
const PLAIN = new Set(['', '\\\\?\\', '\\??\\']);

test('linkTargetInside (win32) never says inside for a target outside the folder or the folder itself', async () => {
  await check('linkTargetInside win32 sound', record({ link: anyWinDir, got: winGotAny, dir: anyWinDir }), ({ link, got, dir }) => {
    // A plain path that isn't drive-relative, a verbatim drive path, or a
    // verbatim UNC share, each tidy, names something the oracle can resolve;
    // the rest are inside nothing.
    const unc = /^(?:\\\\\?|\\\?\?)\\unc\\$/i.test(got.prefix);
    const full = unc ? `\\\\${got.body}` : got.body;
    const target = path.win32.resolve(path.win32.dirname(link), full);
    const plain = unc
      ? // A server named "C:" is no host (and Node's relative() puts it on drive C:).
        !untidy(got.prefix, got.body) && !shareless(full) && !/^[^\\/]*:/.test(got.body)
      : PLAIN.has(got.prefix) && (got.prefix === '' ? !/^[a-z]:(?![\\/])/i.test(got.body) : /^[a-z]:\\/i.test(got.body)) && !untidy(got.prefix, got.body);
    const said = linkTargetInside(link, got.prefix + got.body, dir, path.win32);
    if (said) assert.ok(plain && winUnder(target, dir, true), `${got.prefix}${got.body} from ${link} said inside ${dir}`);
    // And a verbatim UNC share is read: inside exactly when it is.
    if (unc && plain) assert.equal(said, winUnder(target, dir, true), `${got.prefix}${got.body} in ${dir}`);
  }, {
    runs: 500,
    examples: [
      { link: 'D:\\', got: { body: 'C:\\', prefix: '\\\\?\\UNC\\' }, dir: 'D:\\' },
      { link: 'C:\\a\\b\\link', got: { body: 'evil\\share\\x', prefix: '\\\\?\\unc\\' }, dir: 'C:\\a' },
      { link: 'C:\\a\\b\\link', got: { body: 'x', prefix: '\\\\?\\Volume{01234567-89ab}\\' }, dir: 'C:\\a' },
      { link: 'C:\\a\\b\\link', got: { body: 'x', prefix: '\\\\?\\C:' }, dir: 'C:\\a' },
      { link: 'C:\\a\\link', got: { body: 'C:/', prefix: '//' }, dir: 'C:\\' },
      { link: 'C:\\a\\link', got: { body: 'foo', prefix: '\\/' }, dir: 'C:\\' },
      { link: 'C:\\x\\l', got: { body: 'a\\', prefix: '\\\\?\\UNC\\' }, dir: '\\\\?\\UNC\\a' },
      { link: '\\\\main\\skills\\login', got: { body: 'orphan', prefix: '\\\\?\\UNC\\' }, dir: '\\\\main\\skills' },
      { link: 'C:\\login\\skills\\a', got: { body: 'C:\\other\\..\\main\\skills\\a', prefix: '\\\\?\\' }, dir: 'C:\\main\\skills' },
      { link: 'C:\\x\\l', got: { body: 'main\\\\skills\\\\a', prefix: '\\\\' }, dir: '\\\\main\\skills' },
      { link: 'C:\\login\\skills\\l', got: { body: 'C:foo', prefix: '' }, dir: 'C:\\login\\skills' },
      { link: '\\\\main\\skills\\l', got: { body: 'main\\skills\\a', prefix: '\\\\?\\UNC\\' }, dir: '\\\\main\\skills' },
    ],
  });
});

test('linkTargetInside (win32) says inside for every target strictly under the folder, a drive root too', async () => {
  await check('linkTargetInside win32 complete', winLink, ({ link, got, dir }) => {
    const target = path.win32.resolve(path.win32.dirname(link), got.body);
    assert.equal(linkTargetInside(link, got.prefix + got.body, dir, path.win32), !shareless(got.body) && !untidy(got.prefix, got.body) && winUnder(target, dir, true));
  }, { runs: 500 });
});

test('sameLinkTarget (win32) is true exactly when the target resolves to the wanted path, any case, verbatim or not', async () => {
  await check('sameLinkTarget win32', record({ link: absWin, got: winGot, want: absWin, wantPrefix: elementOf('', '\\\\?\\') }), ({ link, got, want, wantPrefix }) => {
    const target = path.win32.resolve(path.win32.dirname(link), got.body);
    const same = !shareless(got.body) && !untidy(got.prefix, got.body) && !untidy(wantPrefix, want) && path.win32.relative(target, path.win32.resolve(want)) === '';
    assert.equal(sameLinkTarget(link, got.prefix + got.body, wantPrefix + want, path.win32), same);
  }, { runs: 500 });
});
