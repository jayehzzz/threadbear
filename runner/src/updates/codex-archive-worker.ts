// The worker codex-integrity.ts looks at a Codex copy on (lookAtCopy), so a
// check that must answer at once can wait for it without an archive in
// memory. The thread waiting is let go however this ends: its error and exit
// events can't reach it while it waits, so the flag is set here, even on a
// crash.
import { workerData, type MessagePort } from 'node:worker_threads';
import type { WorkerReply } from './codex-integrity.ts';

const { folder, pins, flag, port } = workerData as { folder: string; pins: Record<string, string>; flag: Int32Array; port: MessagePort };
const letGo = () => {
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
};
process.once('exit', letGo);
let reply: WorkerReply;
try {
  const { lookAtCopy, toReply } = await import('./codex-integrity.ts');
  reply = toReply(await lookAtCopy(folder, pins));
} catch (e) {
  reply = { ok: false, error: (e as Error)?.message ?? String(e) };
}
try {
  port.postMessage(reply);
} catch (e) {
  port.postMessage({ ok: false, error: `the Codex check couldn't answer: ${(e as Error)?.message ?? String(e)}` } satisfies WorkerReply);
}
letGo();
