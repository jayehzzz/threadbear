// Property tests for quoting words for a shell: whatever the word, the shell
// reads back exactly it. Checked by real shells (sh, bash, and zsh, the Mac's
// login shell, where `gh` runs and where printed commands get pasted).
//
// Bug family "a word the shell reads differently from what we meant":
//   8bf91914a  runner tests pass when the checkout path has a space
//   9ea33362b  a path quoted
//   07213ce3b  shellQuote for the login shell `gh` runs in
//
// PROP_RUNS=5000 for a deep pass; a failure prints PROP_REPLAY to rerun it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { shellQuote } from '../../src/ci-runs.ts';
import { shQuote } from '../../src/tb-dev.ts';
import { array, check, elementOf, frequency, map, nastyChar, stringOf, type Gen } from '../helpers/prop.ts';

const SHELLS = ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => fs.existsSync(s));

// Words a shell treats specially, at any place in the word.
const shellChar: Gen<string> = frequency(
  [4, nastyChar],
  [4, elementOf(...`'"\\$\`!*?[]{}()<>|&;#~=%^@,:+-./ \t\n`.split(''))],
  [1, elementOf('$(id)', '`id`', '${HOME}', '~root', "'\\''", '!!', '=ls', '*.ts', '[a]', '{a,b}', '%1')],
);
// No NUL: no shell word can hold one. Lone halves can't go through argv either.
// Half the words use only what shQuote leaves bare, so its unquoted branch is
// tried as hard as its quoted one.
const bareChar = elementOf(...'ab_Z09@%+=:,./-'.split(''));
const word = frequency<string>(
  [1, map(stringOf(shellChar, { max: 12 }), (s) => s.replaceAll('\0', '').toWellFormed())],
  [1, stringOf(bareChar, { min: 1, max: 6 })],
);

// What each shell reads the words as: printf prints each argument and a NUL.
function readBack(shell: string, line: string): string[] {
  const r = spawnSync(shell, ['-f', '-c', `printf '%s\\0' ${line}`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } });
  assert.equal(r.status, 0, `${shell}: ${r.stderr}`);
  return r.stdout.split('\0').slice(0, -1);
}

test('shellQuote: every shell reads back exactly the words', async () => {
  await check('shellQuote', array(word, { min: 1, max: 4 }), (words) => {
    for (const shell of SHELLS) assert.deepEqual(readBack(shell, shellQuote(words)), words, shell);
  }, { runs: 30 });
});

test('shQuote: every shell reads back exactly the word', async () => {
  await check('shQuote', word, (w) => {
    if (!w) return; // an empty word prints as nothing to quote
    for (const shell of SHELLS) assert.deepEqual(readBack(shell, shQuote(w)), [w], `${shell} read ${JSON.stringify(shQuote(w))}`);
  }, { runs: 30 });
});
