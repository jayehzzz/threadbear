// Tool-result image handling across adapters (Claude, Codex, and ACP).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileContext } from '../../src/adapters/context.ts';
import { ClaudeNormalizer } from '../../src/adapters/claude/normalize.ts';
import { CodexNormalizer } from '../../src/adapters/codex/normalize.ts';
import { makePng } from '../helpers/png.ts';
import { tmpDir } from '../helpers/tmp.ts';
import { AcpAdapter } from '../../src/adapters/acp/adapter.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';
import { ProcessRegistry } from '../../src/proc.ts';
import { nullLogger } from '../../src/log.ts';
import type { AdapterOutput, SessionSink } from '../../src/adapters/types.ts';
import { patiently } from '../helpers/patience.ts';
import { testSkippedOnWindows } from '../helpers/platform.ts';

describe('tool-image-adapters', () => {
  const png = makePng(2, 2).toString('base64');
  const size = Buffer.from(png, 'base64').length;
  const limits = { imageBytes: size, turnBytes: size, turnFiles: 1, threadBytes: size * 3, threadFiles: 3 };
  const claudeImage = (data: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] } });
  const items = [
    { type: 'mcpToolCall', server: 'test', tool: 'image', result: { content: [{ type: 'image', data: png, mimeType: 'image/png' }] } },
    { type: 'mcpToolCall', server: 'test', tool: 'resource', result: { content: [{ type: 'resource', resource: { blob: png, mimeType: 'image/png' } }] } },
    { type: 'dynamicToolCall', tool: 'image', contentItems: [{ type: 'inputImage', imageUrl: `data:image/png;base64,${png}` }], success: true },
    { type: 'imageGeneration', result: png },
  ];

  test('Claude images count per turn and storage persists after a session restarts', () => {
    const dir = tmpDir();
    const media = path.join(dir, 'media');
    const n = new ClaudeNormalizer(fileContext(dir, media, path.join(dir, 'blobs'), limits));
    const init = () => n.handle({ type: 'system', subtype: 'init', session_id: 'session' });
    init();
    n.handle(claudeImage(png));
    const refused = n.handle(claudeImage(png));
    assert.match(JSON.stringify(refused), /image could not be saved/);
    n.handle({ type: 'result', subtype: 'success', duration_ms: 1 });
    init();
    const next = n.handle(claudeImage(png));
    assert.doesNotMatch(JSON.stringify(next), /image could not be saved/);
    assert.equal(fs.readdirSync(media).length, 1, 'repeated image uses the same file');
  });

  for (const item of items) {
    test(`Codex ${item.type}: rejects oversized images and counts accepted results per turn`, () => {
      const dir = tmpDir();
      const media = path.join(dir, 'media');
      const n = new CodexNormalizer(fileContext(dir, media, path.join(dir, 'blobs'), limits));
      n.setThread('th');
      const start = (id: string) => n.handle('turn/started', { threadId: 'th', turn: { id } });
      const send = (id: string) => n.handle('item/completed', { threadId: 'th', item: { id, status: 'completed', ...item } });
      start('first');
      const first = send('a');
      assert.ok(first.some((x) => x.kind === 'event' && x.event.type === 'tool.result' && x.event.images.length === 1));
      start('first');
      const denied = send('b');
      assert.ok(!denied.some((x) => x.kind === 'event' && x.event.type === 'tool.result' && x.event.images.length));
      start('next');
      assert.ok(send('c').some((x) => x.kind === 'event' && x.event.type === 'tool.result' && x.event.images.length === 1));
      assert.equal(fs.readdirSync(media).length, 1);
      const oversized = JSON.parse(JSON.stringify(item).replaceAll(png, Buffer.concat([makePng(2, 2), Buffer.from('more')]).toString('base64')));
      const out = n.handle('item/completed', { threadId: 'th', item: { id: 'large', status: 'completed', ...oversized } });
      assert.ok(!out.some((x) => x.kind === 'event' && x.event.type === 'tool.result' && x.event.images.length));
      assert.equal(fs.readdirSync(media).length, 1);
    });
  }
});

describe('tool-image-acp', () => {
  const test = testSkippedOnWindows('The pretend ACP agent is a #! script');

  test('ACP renews its image allowance at each real prompt, not per session', async () => {
    const root = tmpDir();
    const outputs: AdapterOutput[] = [];
    let completed: (() => void) | undefined;
    const sink: SessionSink = {
      output(out) { outputs.push(out); if (out.kind === 'result') completed?.(); },
      requestApproval: async () => ({ decision: 'deny' }),
      requestQuestion: async () => ({ answers: {} }),
      exited: () => {},
    };
    const adapter = new AcpAdapter({ agent: ACP_AGENTS.opencode, binary: () => path.join(import.meta.dirname, '../helpers/fake-acp-agent.mjs'), registry: new ProcessRegistry(path.join(root, 'run'), nullLogger), log: nullLogger, env: { PATH: process.env.PATH }, timings: { closeWaitMs: 200 } });
    const session = adapter.start({ threadId: 't', cwd: root, account: { id: 'opencode-main', provider: 'opencode', title: 'test', configDir: root }, permissionMode: 'full', sessionId: 'unused', resume: false, mediaDir: path.join(root, 'media'), blobsDir: path.join(root, 'blobs'), tmpDir: root }, sink);
    try {
      await patiently(() => outputs.some((x) => x.kind === 'session'));
      for (const id of ['a', 'b']) {
        const before = outputs.length;
        const done = new Promise<void>((resolve) => { completed = resolve; });
        session.send({ id, text: `images 33 ${makePng(1, 1).toString('base64')}`, images: [] });
        await done;
        const results = outputs.slice(before).flatMap((x) => x.kind === 'event' && x.event.type === 'tool.result' ? [x.event] : []);
        assert.equal(results.length, 33);
        assert.equal(results.reduce((n, x) => n + x.images.length, 0), 33);
      }
    } finally { await session.end({ hard: true }); }
  });
});
