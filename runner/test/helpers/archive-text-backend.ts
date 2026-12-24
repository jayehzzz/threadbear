// The archive's text backend (archive-upload.ts, ArchiveTextBackend) behaving
// as convex/archive.ts does, in memory: archive-upload.test.ts's, and the
// schedule's tests' (archive-schedule.test.ts).
import assert from 'node:assert/strict';
import { blockText, readHeader } from '../../src/archive-format.ts';
import type { AddText, AddTextAnswer, ArchiveTextBackend, DropAnswer, TextMark, TextThreadAnswer } from '../../src/archive-upload.ts';

// Every block of a stretch's files, as Convex would read them back.
export function blocksOf(files: Uint8Array[]) {
  return files.flatMap((f) => {
    const h = readHeader(f);
    assert.ok('header' in h);
    return h.blocks.map((b) => ({ seq: b.seq, piece: b.piece, kind: b.kind, tool: b.tool, text: blockText(f.subarray(b.start, b.end)) }));
  });
}
// An event's text in the files, its pieces joined, by seq.
export const textsOf = (files: Uint8Array[]) => {
  const out = new Map<number, string>();
  for (const b of blocksOf(files)) out.set(b.seq, (out.get(b.seq) ?? '') + b.text);
  return out;
};

// As convex/archive.ts has it: a page of files a dropText, stretches whole.
const DROP_ROWS = 200;

type Row = { threadId: string; fromSeq: number; toSeq: number; part: number; storageId: string; sha256: string };
type Mark = TextMark & { holes?: { from: number; to: number }[] };
// What a 151 backend answers: no `high`, a drop to nothing deletes the mark, no re-send tickets.
// A re-send, as archiveFiles.ts isResendOf has it: past what's held, up to `high`.
const isResend = (m: Mark | undefined, toSeq: number) => Boolean(m && toSeq > m.throughSeq && toSeq <= (m.high ?? -1));

export class FakeBackend {
  files = new Map<string, Uint8Array>();
  rows: Row[] = [];
  stored = new Map<string, Mark>();
  urls: string[] = [];
  calls: string[] = [];
  fail?: string;
  // Threads no longer this runner's (dropText refuses them), and whether the owner allows it at all.
  notMine = new Set<string>();
  allowed = true;
  // An upload the route turns away for good (413), by the bytes.
  refuseUpload?: (bytes: Uint8Array) => boolean;
  // Uploads no stretch named, deleted by discard.
  discarded: string[] = [];
  // API 152 (high, keep, resend, the limit); false: as 151 answers.
  v152 = true;
  // The deployment's text and its limit, as usage says them; `full`: new text refused (at the limit).
  total = 0;
  // Its search index's bytes, in the total beside the text.
  index = 0;
  limit = 700;
  full = false;
  // Tickets asked as re-sends, and those Convex took as such (by its own mark).
  resends: string[] = [];
  // Each stretch stored adds its bytes to the deployment's total.
  grow = false;
  // The route turning away every upload's body as over (a 429, finishTextUpload's 'later').
  routeFull = false;
  // Sizes said with tickets (152).
  sizes: (number | undefined)[] = [];
  private n = 0;
  rev = 0;
  async uploadUrl(resend?: { threadId: string; toSeq: number }, bytes?: number): Promise<string> {
    this.calls.push(resend ? 'uploadUrl resend' : 'uploadUrl');
    this.sizes.push(bytes);
    if (!this.allowed) throw Object.assign(new Error('not allowed'), { data: { kind: 'forbidden' } });
    if (this.fail === 'later') throw Object.assign(new Error('at the cap'), { data: { kind: 'retryLater' } });
    if (this.fail === 'rateLimited') throw Object.assign(new Error('600 an hour'), { data: { kind: 'rateLimited' } });
    const m = resend && this.v152 ? this.stored.get(resend.threadId) : undefined;
    const again = isResend(m, resend?.toSeq ?? -1);
    if (again) this.resends.push(`${resend!.threadId} ${resend!.toSeq}`);
    if (this.full && !again) throw Object.assign(new Error('at the limit'), { data: { kind: 'retryLater' } });
    const url = `https://site.example/archive/upload?ticket=${++this.n}`;
    this.urls.push(url);
    return url;
  }
  async upload(url: string, bytes: Uint8Array): Promise<string> {
    this.calls.push('upload');
    if (this.fail === 'network') throw new Error('fetch failed');
    if (this.routeFull) throw Object.assign(new Error('upload refused: HTTP 429'), { data: { kind: 'retryLater' } });
    if (this.refuseUpload?.(bytes)) throw Object.assign(new Error('upload refused: HTTP 413'), { data: { kind: 'tooMany' } });
    const id = `s${url.split('=')[1]}`;
    this.files.set(id, bytes);
    return id;
  }
  async addText(a: AddText): Promise<AddTextAnswer> {
    this.calls.push(`addText ${a.fromSeq}${a.gap ? ' gap' : ''}`);
    const discard = () => a.files.forEach((f) => this.files.delete(f.storageId));
    if (!this.allowed) return (discard(), { notAllowed: true });
    if (this.closedAdd) return (discard(), { closed: true });
    if (this.notMine.has(a.threadId)) return (discard(), { refused: "not this runner's thread" });
    const m = this.stored.get(a.threadId);
    const expected = (m?.throughSeq ?? -1) + 1;
    const overlaps = this.rows.some((r) => r.threadId === a.threadId && r.toSeq >= a.fromSeq);
    if ((m && a.fromSeq < expected) || (a.fromSeq > expected && !a.gap) || overlaps) return (discard(), { stale: true, throughSeq: m?.throughSeq ?? -1, ...(m ? { rev: m.rev ?? 0, holes: m.holes ?? [] } : {}) });
    if (this.full && a.files.length && !(this.v152 && isResend(m, a.toSeq))) return (discard(), { over: true });
    for (const [part, f] of a.files.entries()) this.rows.push({ threadId: a.threadId, fromSeq: a.fromSeq, toSeq: a.toSeq, part, storageId: f.storageId, sha256: f.sha256 });
    const holes = a.fromSeq > expected ? [...(m?.holes ?? []), { from: expected, to: a.fromSeq - 1 }] : m?.holes;
    if (this.grow) this.total += a.files.reduce((n, f) => n + (this.files.get(f.storageId)?.length ?? 0), 0);
    const high = a.files.length ? Math.max(m?.high ?? -1, a.toSeq) : m?.high;
    const h = this.v152 && high !== undefined ? { high } : {};
    // The deployment's revision, one more a stretch (stage 3).
    const rev = ++this.rev;
    this.stored.set(a.threadId, { threadId: a.threadId, throughSeq: a.toSeq, rules: a.rules, rev, ...(holes ? { holes } : {}), ...h });
    return { ok: true, throughSeq: a.toSeq, rev, holes: holes ?? [], ...h, usage: this.usage() };
  }
  usage() {
    return { bytes: 0, files: this.rows.length, total: this.total + this.index, ...(this.v152 ? { textTotal: this.total, limit: this.limit } : {}), cap: this.limit, allowance: this.limit };
  }
  async dropText(threadId: string, fromSeq: number, keep?: boolean): Promise<DropAnswer> {
    this.calls.push(`dropText ${fromSeq}`);
    if (keep) this.kept.push(threadId);
    if (this.notMine.has(threadId)) return { refused: "not this runner's thread" };
    const mine = this.rows.filter((r) => r.threadId === threadId && r.toSeq >= fromSeq).sort((x, y) => y.fromSeq - x.fromSeq || y.part - x.part);
    let low = Infinity;
    let more = false;
    let last: number | undefined;
    let top = -1;
    const gone = new Set<Row>();
    for (const r of mine) {
      if (gone.size >= DROP_ROWS && r.fromSeq !== last) {
        more = true;
        break;
      }
      top = Math.max(top, r.toSeq);
      gone.add(r);
      this.files.delete(r.storageId);
      low = Math.min(low, r.fromSeq);
      last = r.fromSeq;
    }
    this.rows = this.rows.filter((r) => !gone.has(r));
    const m = this.stored.get(threadId);
    if (!m) return { throughSeq: -1, more };
    const through = Math.max(-1, Math.min(m.throughSeq, low - 1, more ? Infinity : fromSeq - 1));
    const top2 = Math.max(m.high ?? -1, top);
    if (through < 0 && !(keep && this.v152 && top2 >= 0)) {
      this.stored.delete(threadId);
      return { throughSeq: -1, more };
    }
    const high = this.v152 && top2 >= 0 ? { high: top2 } : {};
    this.stored.set(threadId, { ...m, throughSeq: through, ...high });
    // The mark's own, as markOut gives them (stage 3).
    return { throughSeq: through, more, ...high, ...(m.rev !== undefined ? { rev: m.rev, holes: m.holes ?? [] } : {}) };
  }
  // Threads dropped with `keep`.
  kept: string[] = [];
  marksCalls = 0;
  async marksPage(): Promise<{ marks: TextMark[]; usage: { bytes: number; files: number; cap: number; allowance: number } }> {
    this.marksCalls++;
    return { marks: [...this.stored.values()].map((m) => ({ threadId: m.threadId, throughSeq: m.throughSeq, ...(m.rules !== undefined ? { rules: m.rules } : {}), ...(this.v152 && m.high !== undefined ? { high: m.high } : {}), ...(m.rev !== undefined ? { rev: m.rev } : {}) })), usage: this.usageAlone() };
  }
  usageCalls = 0;
  usageAlone() {
    return { ...this.usage(), files: 0, allowance: this.allowed ? this.limit : 0 };
  }
  // Every thread closed (being cleared): asked about, and never uploaded.
  closedAll = false;
  // Closed only to addText (cleared after the question).
  closedAdd = false;
  asked: string[] = [];
  async thread(threadId: string): Promise<TextThreadAnswer> {
    this.calls.push('thread');
    this.asked.push(threadId);
    if (this.closedAll) return { closed: true };
    if (this.notMine.has(threadId)) return { refused: "not this runner's thread" };
    const m = this.stored.get(threadId);
    return { throughSeq: m?.throughSeq ?? -1, ...(m?.rules !== undefined ? { rules: m.rules } : {}), ...(m?.high !== undefined && this.v152 ? { high: m.high } : {}) };
  }
  async discard(ids: string[]): Promise<void> {
    this.calls.push('discard');
    for (const id of ids) {
      if (this.rows.some((r) => r.storageId === id)) continue;
      this.files.delete(id);
      this.discarded.push(id);
    }
  }
  get api(): ArchiveTextBackend {
    return {
      uploadUrl: (r, n) => this.uploadUrl(r, n),
      upload: (u, b) => this.upload(u, b),
      addText: (a) => this.addText(a),
      dropText: (t, f, k) => this.dropText(t, f, k),
      marks: () => this.marksPage(),
      thread: (t) => this.thread(t),
      discard: (ids) => this.discard(ids),
      ...(this.v152 ? { usage: async () => (this.usageCalls++, this.usageAlone()) } : {}),
    };
  }
  // The text Convex holds of a thread, by seq.
  texts(threadId: string): Map<number, string> {
    return textsOf(this.rows.filter((r) => r.threadId === threadId).sort((a, b) => a.fromSeq - b.fromSeq || a.part - b.part).map((r) => this.files.get(r.storageId)!));
  }
}
