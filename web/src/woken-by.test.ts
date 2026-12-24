// node --test web/src/woken-by.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NO_WORDS, wokenBy, type MailReply } from './woken-by.ts';

type Case = { name: string; input: MailReply; expect: { from: string; initials: string; hue: number; words: string[]; open: string | null } | null; differs?: Record<string, string> };

test('the message that woke a thread follows the shared cases', () => {
  const file = new URL('../../shared/cases/woken-by.json', import.meta.url);
  const { cases } = JSON.parse(readFileSync(file, 'utf8')) as { cases: Case[] };
  assert.ok(cases.length >= 15);
  for (const c of cases.filter((x) => !x.differs?.web)) {
    const by = wokenBy(c.input);
    const words = by ? [by.subject, by.text].filter((x) => x !== undefined) : [];
    assert.deepEqual(by ? { from: by.from, initials: by.initials, hue: by.hue, words: words.length ? words : [NO_WORDS], open: by.link?.label ?? null } : null, c.expect, c.name);
  }
});
