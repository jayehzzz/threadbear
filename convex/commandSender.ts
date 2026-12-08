// Who stands behind a command (Daybreak 242): the phone or browser token that
// queued it (issuerTokenId) has to be good still when anything acts on it for
// that token: its runner listing or taking it (sync.ts pendingCommands,
// takeCommand), a box waking for it or kept up by it (boxes.ts wakeFor,
// boxHooks.ts wakeIfPending, boxService.ts waitingFor), an archive the
// backend does itself (boxes.ts archiveUnstarted). Otherwise revoking a lost
// phone, or its sign-in running out, would leave whatever it queued for an
// asleep runner to run when that runner wakes, for up to two weeks. On its
// own, with nothing but types imported, so each of those can use it.
import type { QueryCtx } from './_generated/server';
import type { Doc } from './_generated/dataModel';

// A command a runner or the backend queued (relay.ts queueCommand and
// boxes.ts mark theirs from: 'mac'; a box's save is the backend's own), so
// no phone or browser token stands behind it. A phone's args never carry
// `from` (phone.ts's validators), and every phone or browser command keeps
// its token (issuerTokenId): one with neither is a phone's from before that
// (7 Dec 2026), whose sender can't be checked.
export function queuedByBackend(c: { kind: string; args?: unknown }): boolean {
  return (c.args as { from?: unknown } | undefined)?.from === 'mac' || c.kind === 'save';
}

export const SENDER_GONE_NOTE = 'The phone or browser that sent it was signed out before its runner took it.';
export const SENDER_UNKNOWN_NOTE = "It was sent before Threadbear kept which phone or browser sent what, so it can't be checked: send it again.";

// Undefined while the command may run, else the note the phone shows for why
// it didn't. A runner's or the backend's own has no token behind it. A
// phone's from before issuerTokenId can't be checked, so it fails closed, and
// the phone can send it again.
export async function senderGone(ctx: Pick<QueryCtx, 'db'>, c: Doc<'commands'>): Promise<string | undefined> {
  if (c.issuerTokenId === undefined) return queuedByBackend(c) ? undefined : SENDER_UNKNOWN_NOTE;
  const id = ctx.db.normalizeId('tokens', c.issuerTokenId);
  const t = id ? await ctx.db.get('tokens', id) : null;
  // As lib.ts checkPhoneToken: good until the moment after it expires.
  return t && !t.revokedAt && t.expiresAt >= Date.now() ? undefined : SENDER_GONE_NOTE;
}
