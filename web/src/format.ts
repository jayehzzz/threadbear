// Small words for the pages: model names, dates, times since.

// "claude-opus-5-5" → "Claude Opus 5.5", "opus" → "Claude Opus",
// "gpt-6-astra" → "GPT-6 Astra". With no model, the CLI's name.
export function modelLabel(provider?: string, model?: string): string {
  const cli = provider === 'codex' ? 'Codex' : 'Claude';
  if (!model) return cli;
  const id = model.replace(/\[.*\]$/, '');
  const claude = id.match(/^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d+))?)?/i);
  if (claude) {
    const family = claude[1]![0]!.toUpperCase() + claude[1]!.slice(1).toLowerCase();
    const version = claude[2] ? ` ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}` : '';
    return `Claude ${family}${version}`;
  }
  const gpt = id.match(/^gpt-([\d.]+)(?:-(.+))?$/i);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${gpt[2].split('-').map(cap).join(' ')}` : ''}`;
  return id;
}

function cap(w: string): string {
  return w ? w[0]!.toUpperCase() + w.slice(1) : w;
}

// "3 Nov 2026"
export function day(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

// "now", "5m", "3h", "2d", then the date.
export function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// The last part of a folder's path: "acme-web".
export function folderName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path;
}

// A done card's follow-up row as its words: each Markdown link as its
// words, as the Mac draws them (a PR, thread or task link is a chip there),
// never the raw [words](address). Escaped brackets in the words come back.
export function linkWords(text: string): string {
  return text.replace(/!?\[((?:\\.|[^\]\\\n])*)\]\([^)\s]*\)/g, (_, words: string) => words.replace(/\\([[\]])/g, '$1'));
}

// Markdown as one line of plain text for a link preview, as convex/share.ts
// plainText makes it: each line or list item ends in a full stop.
export function sentences(md: string): string {
  const lines = md
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  return lines.map((l, i) => (i < lines.length - 1 && !/[.!?:…]$/.test(l) ? `${l}.` : l)).join(' ');
}

// A message a schedule sent, as the card the Mac and the phones draw (rows.rs
// schedule_message_row, ScheduledHeader.swift): a clock and the schedule's
// name and when on top, or "Sent by a schedule" when it has no header line.
export function scheduleCard(m: { role: string; origin?: string; text: string }): { label: string; body: string } | undefined {
  if (m.role !== 'user' || m.origin !== 'schedule') return undefined;
  const nl = m.text.indexOf('\n');
  const first = (nl < 0 ? m.text : m.text.slice(0, nl)).trim();
  const lead = '[Scheduled: "';
  const split = first.lastIndexOf('", ');
  if (!first.startsWith(lead) || !first.endsWith(']') || split < lead.length) return { label: 'Sent by a schedule', body: m.text.trim() };
  const name = first.slice(lead.length, split) || 'Untitled';
  const when = first.slice(split + 3, -1);
  return { label: when ? `${name} · ${when}` : name, body: nl < 0 ? '' : m.text.slice(nl + 1).trim() };
}

// The line a message starts with when a schedule or an agent sent it, not
// Mike (runner/src/protocol.ts AGENT_MESSAGE_PREFIX and schedules.ts; the
// apps' AgentHeader): who sent it, the message without the header, and the
// sending thread's title and id when another thread sent it.
export type MessageSender = {
  who: string;
  body: string;
  kind: 'schedule' | 'agent' | 'move';
  threadTitle?: string;
  threadId?: string;
};

export function sender(m: { role: string; origin?: string; text: string }): MessageSender | undefined {
  if (m.role !== 'user') return undefined;
  const nl = m.text.indexOf('\n');
  const first = (nl < 0 ? m.text : m.text.slice(0, nl)).trim();
  const body = nl < 0 ? '' : m.text.slice(nl + 1).replace(/^\n+/, '');
  if (m.origin === 'schedule' && first.startsWith('[Scheduled: ') && first.endsWith(']')) return { who: 'Scheduled', body, kind: 'schedule' };
  const agentLead = '[Sent by the agent in the thread "';
  if (!m.origin && first.startsWith(agentLead) && first.endsWith(')]')) {
    const inner = first.slice(agentLead.length, -2);
    const split = inner.lastIndexOf('" (');
    if (split >= 0) {
      const threadTitle = inner.slice(0, split);
      const threadId = inner.slice(split + 3);
      return { who: threadTitle || 'From another thread', body, kind: 'agent', threadTitle, threadId };
    }
    return { who: 'From another thread', body, kind: 'agent' };
  }
  if (!m.origin && first.startsWith('[Sent by the agent before moving to ') && first.endsWith(']')) return { who: 'The agent’s note before moving', body, kind: 'move' };
  return undefined;
}
