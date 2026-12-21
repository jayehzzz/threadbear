// Host management uses the enrolled runner's signature, never an MCP grant.
import { z } from 'zod';
import { panelRequest, remoteId, type providerAccess, type RemoteClient } from './shared-runners.ts';
import type { ServerOptions } from './connector-engine/src/server.ts';
import type { ApprovalRecord } from './connector-engine/src/db.ts';

const service = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  title: z.string().max(80),
  state: z.enum(['connected', 'connecting', 'disabled', 'error', 'needs_setup', 'signed_out']),
  message: z.string(),
  tools: z.number().int().nonnegative(),
});
const held = z.object({
  id: z.string().max(80),
  agent: z.string(),
  upstream: service.shape.id,
  tool: z.string(),
  upstreamTool: z.string(),
  argsJson: z.string(),
  expiresAt: z.number(),
});
const pendingItem = z.union([held, held.pick({ id: true, agent: true })]);
type Session = { thread: string; provider: string };
export type Held = Pick<ApprovalRecord, keyof z.infer<typeof held>>;
type Answer = 'allow' | 'deny' | 'expired';

// A card that couldn't be shown must leave the host's approval page usable.
export function connectorAnswer(answer: import('./adapters/types.ts').ToolApprovalAnswer): Answer {
  if (answer.noApp || answer.stopped || answer.decision === 'expired') return 'expired';
  return answer.decision === 'allow' ? 'allow' : 'deny';
}
type Ask = (threadId: string, record: Held, signal: AbortSignal) => Promise<Answer>;

export function servePanel(root: string, origin: string, scope: ReturnType<typeof providerAccess>): ServerOptions['panel'] {
  return (token, manager, approvals) => {
    const verified = panelRequest(root, origin, token);
    if (!verified) return new Response(null, { status: 401 });
    const { runner, action } = verified;
    const reply = (data: unknown) => Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
    if (action.type === 'status') {
      return reply(
        Object.values(manager.statuses())
          .filter((s) => runner.services.includes(s.id))
          .map((s) => service.parse(s)),
      );
    }
    if (!runner.approvals) return reply(action.type === 'pending' ? [] : false);
    const allowed = (session: Session, record: ApprovalRecord) =>
      record.agent === remoteId(runner.publicKey, session.thread) &&
      !!manager.get(record.upstream) &&
      (scope?.(session.provider, runner.services) ?? runner.services).includes(record.upstream);
    if (action.type === 'decide') {
      const record = approvals.get(action.id);
      if (!record || record.status !== 'pending' || !allowed(action.session, record)) return reply(false);
      return reply(approvals.decide(record.id, action.answer === 'allow' ? 'approved' : 'declined').ok);
    }
    // Only a send or an explicit await currently waiting on this host should
    // open a card. Don't reoffer yesterday's abandoned requests on a new turn.
    // Keep an already visible card open between the initial wait and an
    // await_approval call without sending abandoned requests' arguments.
    const sessions = new Map(action.sessions.map((s) => [remoteId(runner.publicKey, s.thread), s]));
    return reply(
      approvals
        .pending()
        .filter((r) => {
          const session = sessions.get(r.agent);
          return session && allowed(session, r);
        })
        .map((r) => (approvals.isWaiting(r.id) ? held.parse(r) : { id: r.id, agent: r.agent })),
    );
  };
}

type Active = Session & { id: string };
type Card = { retryAfter?: number; agent: string; controller: AbortController; answer?: Answer; sending?: boolean };

export class RemotePanel {
  private sessions = new Map<string, Active>();
  private cards = new Map<string, Card>();
  private timer?: NodeJS.Timeout;
  private polling = false;
  private stopped = false;
  private retryAt = 0;
  private client: RemoteClient;
  private ask?: Ask;
  private active: (id: string) => boolean;
  private usable: (id: string) => boolean;

  constructor(client: RemoteClient, opts: { ask?: Ask; active?: (id: string) => boolean; canUse?: (id: string) => boolean }) {
    this.client = client;
    this.ask = opts.ask;
    this.active = opts.active ?? (() => true);
    this.usable = opts.canUse ?? (() => true);
  }

  busy() {
    return this.cards.size > 0 || [...this.sessions.values()].some((s) => this.active(s.id) && this.usable(s.id));
  }

  async services() {
    const result = await this.client.request({ type: 'status' });
    if (result === null) return [];
    return z
      .array(service)
      .parse(result)
      .map((s) => ({ ...s, enabled: true }));
  }

  track(id: string, thread: string, provider: string) {
    if (!this.ask || this.stopped) return;
    this.sessions.set(remoteId(this.client.publicKey, thread), { id, thread, provider });
    this.timer ??= setInterval(() => void this.poll(), 2500).unref();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const card of this.cards.values()) card.controller.abort();
    this.cards.clear();
    this.sessions.clear();
  }

  private async deliver(id: string, card: Card) {
    const current = this.sessions.get(card.agent);
    if (!current || !this.usable(current.id) || card.sending || !card.answer || card.answer === 'expired' || card.controller.signal.aborted) return;
    card.sending = true;
    try {
      const { thread, provider } = current;
      const accepted = await this.client.request({ type: 'decide', id, session: { thread, provider }, answer: card.answer });
      if (accepted !== true) card.sending = false;
      // Keep the answered card until the next successful poll confirms closure.
    } catch {
      // Retry only the same decision on a later poll. The host decides once.
      card.sending = false;
    }
  }

  async poll() {
    if (this.stopped || this.polling || this.retryAt > Date.now() || !this.ask) return;
    this.polling = true;
    try {
      // An answer still belongs to its exact pending request if the
      // provider ended the turn before receiving the host's response.
      const answered = new Set([...this.cards.values()].filter((c) => c.answer === 'allow' || c.answer === 'deny').map((c) => c.agent));
      const sessions = [];
      for (const [agent, entry] of this.sessions) {
        if (!this.usable(entry.id)) this.sessions.delete(agent);
        else if (this.active(entry.id) || answered.has(agent)) sessions.push(entry);
      }
      const pending = new Set<string>();
      for (let i = 0; i < sessions.length; i += 100) {
        const batch = sessions.slice(i, i + 100);
        const result = await this.client.request({ type: 'pending', sessions: batch.map(({ thread, provider }) => ({ thread, provider })) });
        if (this.stopped) return;
        if (result === null) {
          this.retryAt = Date.now() + 60_000;
          break;
        }
        for (const record of z.array(pendingItem).parse(result)) {
          const entry = this.sessions.get(record.agent);
          if (!entry || !batch.includes(entry) || !this.usable(entry.id)) continue;
          const existing = this.cards.get(record.id);
          if (!this.active(entry.id) && !existing?.answer) continue;
          pending.add(record.id);
          if (existing) {
            if (existing.answer !== 'expired') {
              if (existing.answer) void this.deliver(record.id, existing);
              continue;
            }
            // A card that couldn't be shown can be retried if a desktop
            // returns or the agent explicitly waits for it in a new turn.
            if (Date.now() < (existing.retryAfter ?? 0)) continue;
            this.cards.delete(record.id);
          }
          if (!this.active(entry.id) || !('argsJson' in record) || record.expiresAt <= Date.now()) continue;
          const card: Card = { agent: record.agent, controller: new AbortController() };
          this.cards.set(record.id, card);
          void this.ask(entry.id, record, card.controller.signal)
            .then((answer) => {
              if (answer === 'expired') card.retryAfter = Date.now() + 30_000;
              card.answer = answer;
              return this.deliver(record.id, card);
            })
            .catch(() => {
              card.retryAfter = Date.now() + 30_000;
              card.answer = 'expired';
            });
        }
      }
      for (const [id, card] of this.cards) {
        if (pending.has(id)) continue;
        card.controller.abort();
        this.cards.delete(id);
      }
    } catch {
      this.retryAt = Date.now() + 5000;
      // A disconnected host retains the original decision and its web page.
    } finally {
      this.polling = false;
    }
  }
}
