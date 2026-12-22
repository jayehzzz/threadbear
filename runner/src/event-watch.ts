import { z } from 'zod';
import { isDirectMessage } from './watch-sources.ts';
import type { Authority } from './access.ts';
import type { WatchView } from './protocol.ts';

const label = z.string().trim().min(1).max(120);
export const watchFields = {
  title: label.describe('Short reason for waiting'),
  person: label.optional().describe('Display name of the person sending Slack, chat or email messages'),
  until: z.string().max(64).describe('Fallback time, e.g. 1d or ISO with offset'),
  sources: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('slack'), label, url: z.string().max(500).describe('Slack message permalink for thread replies, or https://workspace.slack.com/archives/D… for new DM messages including self-messages'), slackUserId: z.string().max(40), slackPhotoUrl: z.string().max(512).optional().describe('Profile Pic from Slack user search for that ID') }),
    z.object({ kind: z.literal('email'), label, from: z.string().email().max(254), mailThreadId: z.string().trim().min(1).max(200), account: label.optional(), url: z.string().max(500).optional() }),
    z.object({ kind: z.literal('chat'), label: label.describe('App name, e.g. Messenger'), chatId: z.string().trim().min(1).max(200).describe('MessageBear chatId, e.g. messenger:123') }),
    z.object({ kind: z.literal('github'), label, url: z.string().max(500).describe('GitHub Actions run link') }),
    z.object({ kind: z.literal('thread'), threadId: z.string().min(1).max(80), condition: z.string().trim().min(1).max(250).describe('What the other thread must report') }),
  ])).min(1).max(6),
};
export const watchRequest = z.object(watchFields);
type Input = z.infer<typeof watchRequest>['sources'][number];
export type WatchSource = Input & { label: string; seq?: number; status?: string; checkedAt?: string };
type WatchSpec = {
  title: string;
  person?: string;
  sources: WatchSource[];
  until: string;
  since: string;
  by?: Authority;
  photo?: string;
};

// A source a person sends to, so the watch names them.
export function isPersonSource(s: { kind: string }): boolean {
  return s.kind === 'email' || s.kind === 'slack' || s.kind === 'chat';
}

export type EventWatch = WatchSpec & { id: string; phase: 'watching' | 'stopped'; previous?: WatchSpec };

export function describeWatch(w: EventWatch): WatchView {
  return {
    id: w.id, title: w.title, since: w.since, until: w.until,
    ...(w.person ? { person: w.person } : {}),
    ...(w.photo ? { photo: w.photo } : {}),
    ...(w.previous ? { undo: true } : {}),
    ...(w.phase === 'stopped' ? { stopped: true } : {}),
    sources: w.sources.map(s => ({
      kind: s.kind, label: s.label,
      ...(s.kind === 'thread' ? { threadId: s.threadId, condition: s.condition } : s.kind !== 'chat' && s.url ? { url: s.url } : {}),
      ...(isDirectMessage(s) ? { directMessage: true as const } : {}),
      ...(s.status ? { status: s.status } : {}),
      ...(s.checkedAt ? { checkedAt: s.checkedAt } : {}),
    })),
  };
}

// A control always names the revision it was drawn for. Undo restores one
// snapshot only, never a chain of prior revisions or a completed watch.
export function editWatchSources(current: EventWatch, action: string, indices: unknown, id: string): EventWatch {
  if (action === 'undo' && current.previous) return { ...current.previous, phase: 'watching', id };
  if (current.phase !== 'watching') throw new Error('This watch has already stopped.');
  const { previous: _previous, phase: _phase, id: _id, ...previous } = current;
  if (action === 'stop') return { ...previous, id, phase: 'stopped', previous };
  if (!(action === 'only' || action === 'remove') || !Array.isArray(indices) || !indices.length ||
    !indices.every(i => Number.isInteger(i) && i >= 0 && i < current.sources.length)) throw new Error('Select sources from the current watch.');
  const sources = previous.sources.filter((_, i) => indices.includes(i) === (action === 'only'));
  if (!sources.length) return { ...previous, id, phase: 'stopped', previous };
  const next: EventWatch = { ...previous, sources, id, phase: 'watching', previous };
  if (!sources.some(isPersonSource)) {
    delete next.person;
    delete next.photo;
  }
  return next;
}
