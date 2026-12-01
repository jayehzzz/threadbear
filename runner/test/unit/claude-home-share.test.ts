// Local extra Claude logins share CLAUDE.md, skills/ and projects/<slug>/memory/
// with ~/.claude (claude-home-share.ts), without touching files a login owns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sameClaudeHome, shareClaudeHome } from '../../src/claude-home-share.ts';
import { homeSlug } from '../../src/memory-sync.ts';

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-claude-share-')));
}

test('shareClaudeHome links CLAUDE.md, skills/ and matching project memory without clobbering own files', () => {
  const root = tmp();
  const main = path.join(root, '.claude');
  const extra = path.join(root, 'accounts', 'claude-1');
  const cwd = path.join(root, 'work', 'repo');
  const slug = homeSlug(cwd);
  fs.mkdirSync(path.join(main, 'skills', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(main, 'projects', slug, 'memory'), { recursive: true });
  fs.mkdirSync(extra, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(main, 'CLAUDE.md'), '# Global rules\n');
  fs.writeFileSync(path.join(main, 'projects', slug, 'memory', 'MEMORY.md'), '- Repo memory\n');

  const first = shareClaudeHome(main, extra, { cwd });
  assert.equal(first.changes.length, 3);
  assert.equal(fs.lstatSync(path.join(extra, 'CLAUDE.md')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(extra, 'skills')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(extra, 'projects', slug, 'memory')).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(extra, 'projects', slug, 'memory', 'MEMORY.md'), 'utf8'), /Repo memory/);

  // Idempotent on second call.
  const second = shareClaudeHome(main, extra, { cwd });
  assert.deepEqual(second.changes, []);

  // Same home is a no-op.
  assert.equal(sameClaudeHome(main, main), true);
  assert.deepEqual(shareClaudeHome(main, main, { cwd }).changes, []);

  // Never replaces a real file owned by the extra login.
  const extra2 = path.join(root, 'accounts', 'claude-2');
  fs.mkdirSync(extra2, { recursive: true });
  fs.writeFileSync(path.join(extra2, 'CLAUDE.md'), '# Own rules\n');
  const own = shareClaudeHome(main, extra2, { cwd });
  assert.equal(fs.lstatSync(path.join(extra2, 'CLAUDE.md')).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(extra2, 'CLAUDE.md'), 'utf8'), '# Own rules\n');
  assert.ok(own.skipped.some((s) => s.includes('CLAUDE.md')));

  // Removes dangling link when target is deleted from main.
  fs.rmSync(path.join(main, 'CLAUDE.md'));
  const cleaned = shareClaudeHome(main, extra, { cwd });
  assert.ok(cleaned.changes.some((c) => c.includes('removed')));
  assert.equal(fs.existsSync(path.join(extra, 'CLAUDE.md')), false);
});

test('shareClaudeHome links rules/, where the memory vault writes rule topics, once ~/.claude has it', () => {
  // Codex and Neon's review, 1 Dec 2026: an extra login loaded CLAUDE.md but none of its topics.
  const root = tmp();
  const main = path.join(root, '.claude');
  const extra = path.join(root, 'accounts', 'claude-1');
  fs.mkdirSync(extra, { recursive: true });
  fs.mkdirSync(main, { recursive: true });
  shareClaudeHome(main, extra);
  assert.equal(fs.existsSync(path.join(extra, 'rules')), false, 'nothing to link yet');
  fs.mkdirSync(path.join(main, 'rules'));
  fs.writeFileSync(path.join(main, 'rules', 'typescript.md'), '- Await every promise.\n');
  shareClaudeHome(main, extra);
  assert.equal(fs.lstatSync(path.join(extra, 'rules')).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(extra, 'rules', 'typescript.md'), 'utf8'), /Await/);
});
