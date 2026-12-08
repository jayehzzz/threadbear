import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const nightly = fileURLToPath(new URL('../../../scripts/parity/nightly.sh', import.meta.url));
const reportScript = fileURLToPath(new URL('../../../scripts/parity/report.py', import.meta.url));
const quota = 'no Claude login with room in the small-model pool';

test('nightly parity reports a quota block once and keeps reporting new failures', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-report-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Allow only the host probe. The check reads completed galleries locally.
  fs.writeFileSync(path.join(home, 'ssh'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const galleries = path.join(home, 'Library', 'Caches', 'Threadbear', 'parity');
  let day = 0;
  const report = (lookErrors: string[], failures: string[] = [], { looked = true, compared = false, legacy = false, preview = false } = {}) => {
    const gallery = path.join(galleries, `2026-11-${String(++day).padStart(2, '0')}-0400`);
    fs.mkdirSync(gallery, { recursive: true });
    const file = path.join(gallery, 'results.json');
    const results = JSON.stringify({ failures, differences: [], looked, ...(!legacy ? { compared } : {}), lookErrors });
    fs.writeFileSync(file, results);
    if (preview) execFileSync('/usr/bin/python3', [reportScript, gallery]);
    const out = execFileSync('bash', [nightly, '--check'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, THREADBEAR_PARITY_HOST: 'fixture' },
    });
    assert.equal(fs.readFileSync(file, 'utf8'), results, 'the gallery keeps the full warning');
    assert.ok(fs.existsSync(path.join(gallery, '.reported')));
    return out;
  };
  assert.match(report([quota], [], { preview: true }), /no Claude login with room/, 'an interrupted check can still report the first warning');
  assert.equal(report([quota]), '');
  const next = report([quota, 'judge timed out'], ['missing phone picture']);
  assert.match(next, /missing phone picture/);
  assert.match(next, /judge timed out/);
  assert.doesNotMatch(next, /no Claude login with room/);
  assert.equal(report([], [], { looked: false }), '', 'an unjudged gallery does not end the block');
  assert.match(report([], ['missing all phone pictures']), /missing all phone pictures/);
  assert.equal(report([quota]), '', 'no comparable screenshots do not prove recovery');
  for (const folder of fs.readdirSync(galleries).filter((name) => name.startsWith('2026-'))) {
    fs.rmSync(path.join(galleries, folder), { recursive: true });
  }
  assert.equal(report([quota]), '', 'gallery retention does not end the block');
  assert.equal(report([], [], { compared: true }), '', 'the judge is back');
  assert.match(report([quota]), /no Claude login with room/);
  assert.match(report([], ['missing all phone pictures'], { legacy: true }), /missing all phone pictures/);
  const marker = path.join(galleries, '.visual-quota');
  fs.unlinkSync(marker);
  assert.equal(report([quota]), '', 'a legacy gallery without comparable captures does not prove recovery either');
  fs.unlinkSync(marker);
  fs.mkdirSync(marker);
  fs.writeFileSync(path.join(galleries, `2026-11-${String(day).padStart(2, '0')}-0400`, 'results.json'), 'null');
  assert.match(report([], ['missing phone picture'], { compared: true }), /missing phone picture/, 'marker I/O cannot hide a real failure');
});

test('nightly parity reports a finished gallery while the host is unreachable', (t) => {
  // 4 Dec: Tinker Desk didn't answer at 04:00 and --check failed picking a
  // host, though it only had the 02:00 gallery to read here.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-report-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o700 });
  const gallery = path.join(home, 'Library', 'Caches', 'Threadbear', 'parity', '2026-12-04-0200');
  fs.mkdirSync(gallery, { recursive: true });
  fs.writeFileSync(path.join(gallery, 'results.json'), JSON.stringify({ failures: ['missing phone picture'], differences: [], looked: true, compared: true, lookErrors: [] }));
  const out = execFileSync('bash', [nightly, '--check'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}`, THREADBEAR_HOME: home },
  });
  assert.match(out, /missing phone picture/);
  assert.ok(fs.existsSync(path.join(gallery, '.reported')));
});
