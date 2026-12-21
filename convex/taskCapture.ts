// POST /tasks/add: a task from one of Mike's own shortcuts (an iPhone
// Shortcut, a script), with a key that can add tasks and nothing else
// (docs/protocol/projects.md, "Adding tasks from a shortcut"). A phone
// token would do too, but it reads every thread and runs out within a year,
// so it doesn't belong in a shortcut.
//
// Off unless the deployment has both TASK_CAPTURE_RUNNER (the runner the
// tasks are for) and TASK_CAPTURE_KEY_SHA256 (the SHA-256, in hex, of the
// key the shortcut sends as `Authorization: Bearer <key>`). The key itself
// is never stored here; changing the hash turns the old key off.
import { ConvexError } from 'convex/values';
import { internal } from './_generated/api';
import { httpAction, type ActionCtx } from './_generated/server';
import { sha256 } from './lib';
import { cappedJson } from './httpJson';

export const TASK_CAPTURE_PATH = '/tasks/add';
const MAX_BODY_BYTES = 8 * 1024;

type Env = Record<string, string | undefined>;

// The runner a key adds tasks to, and an id for the key (the start of its
// hash, so a new key gets limits of its own), or null for a missing or
// wrong key, or when capture is off.
export async function captureRunner(authorization: string | null, env: Env = process.env): Promise<{ runnerId: string; keyId: string } | null> {
  const runnerId = env.TASK_CAPTURE_RUNNER?.trim();
  const want = env.TASK_CAPTURE_KEY_SHA256?.trim().toLowerCase();
  if (!runnerId || !want || !/^[0-9a-f]{64}$/.test(want)) return null;
  const key = /^Bearer\s+(\S+)\s*$/i.exec(authorization?.trim() ?? '')?.[1];
  if (!key) return null;
  const got = await sha256(key);
  // Both are hashes of the same length, compared in full.
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0 ? { runnerId, keyId: want.slice(0, 16) } : null;
}

const reply = (status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

const STATUS: Record<string, number> = { badArgs: 400, notFound: 404, rateLimited: 429, full: 507 };

export async function takeCapture(ctx: Pick<ActionCtx, 'runMutation'>, request: Request, env: Env = process.env): Promise<Response> {
  const caller = await captureRunner(request.headers.get('authorization'), env);
  if (!caller) return reply(401, { error: 'Bad or missing key.' });
  const body = await cappedJson(request, MAX_BODY_BYTES);
  if (body === 'tooBig') return reply(413, { error: 'Too long.' });
  const title = body?.title;
  const details = body?.details ?? undefined;
  if (typeof title !== 'string' || (details !== undefined && typeof details !== 'string')) return reply(400, { error: 'Send JSON with a "title", and "details" if any, as text.' });
  try {
    const task = await ctx.runMutation(internal.phone.captureTask, { ...caller, title, ...(details !== undefined ? { details } : {}) });
    return reply(200, { number: task.number, title: task.title, text: `Added #${task.number}: ${task.title}` });
  } catch (e) {
    const data: unknown = e instanceof ConvexError ? e.data : null;
    const kind = data && typeof data === 'object' && 'kind' in data && typeof data.kind === 'string' ? data.kind : null;
    if (kind === null) return reply(500, { error: 'Something went wrong. Try again.' });
    const message = 'message' in (data as object) && typeof (data as { message?: unknown }).message === 'string' ? (data as { message: string }).message : 'Refused.';
    return reply(Object.prototype.hasOwnProperty.call(STATUS, kind) ? STATUS[kind]! : 400, { error: message });
  }
}

export const capture = httpAction(async (ctx, request) => takeCapture(ctx, request));
