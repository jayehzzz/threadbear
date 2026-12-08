// Bounds apply before a remote review reaches either storage or browser layout.
export const REVIEW_LIMITS = { bytes: 256 * 1024, reviews: 100, options: 12, shots: 48, marks: 96, text: 64 * 1024, lines: 4096, fieldSyntax: 1536, syntax: 8192 } as const;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(v) && !['__proto__', 'constructor', 'prototype'].includes(v);
const count = (v: unknown, max: number) => v === undefined || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max);

export function boundedReviewResult(value: unknown): boolean {
  if (!object(value)) return false;
  let text = 0;
  let lines = 0;
  let syntax = 0;
  const string = (v: unknown, max: number, required = false): boolean => {
    if (v === undefined) return !required;
    if (typeof v !== 'string' || v.length > max) return false;
    text += v.length;
    lines += (v.match(/\r\n|\r|\n/g) ?? []).length;
    const fieldSyntax = (v.match(/[\[\]*_`#|<>~]/g) ?? []).length;
    syntax += fieldSyntax;
    return text <= REVIEW_LIMITS.text && lines <= REVIEW_LIMITS.lines && fieldSyntax <= REVIEW_LIMITS.fieldSyntax && syntax <= REVIEW_LIMITS.syntax;
  };
  if (value.review === undefined) {
    if (!Array.isArray(value.reviews) || value.reviews.length > REVIEW_LIMITS.reviews) return false;
    const seen = new Set<string>();
    return value.reviews.every((r) => {
      if (!object(r) || !id(r.id) || seen.has(r.id) || !string(r.title, 200)) return false;
      seen.add(r.id);
      return true;
    });
  }
  const r = value.review;
  if (!object(r) || !id(r.id) || !string(r.title, 200) || !string(r.note, 8000) || !string(r.status, 32, true) || !count(r.revision, 0x7fffffff) || r.revision === undefined) return false;
  if (r.recommended !== undefined && !id(r.recommended)) return false;
  if (!Array.isArray(r.options) || r.options.length > REVIEW_LIMITS.options) return false;
  const seen = new Set<string>();
  let shots = 0;
  let marks = 0;
  for (const o of r.options) {
    if (!object(o) || !id(o.id) || seen.has(o.id) || !string(o.title, 200) || !string(o.note, 8000) || !Array.isArray(o.shots)) return false;
    seen.add(o.id);
    shots += o.shots.length;
    if (shots > REVIEW_LIMITS.shots) return false;
    for (const s of o.shots) {
      if (!object(s) || !string(s.src, 8192, true) || !string(s.media, 8192) || !string(s.title, 200) || !string(s.note, 8000) || !string(s.kind, 32, true)) return false;
      if (s.marks !== undefined) {
        if (!Array.isArray(s.marks) || s.marks.length > 20) return false;
        marks += s.marks.length;
        if (marks > REVIEW_LIMITS.marks) return false;
        for (const m of s.marks) {
          if (!object(m) || !string(m.kind, 32, true) || !string(m.ink, 32) || !string(m.note, 1000) || !Array.isArray(m.box) || m.box.length > 4 || !m.box.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) return false;
        }
      }
    }
  }
  if (r.draft !== undefined) {
    const d = r.draft;
    if (!object(d) || !string(d.reply, 8000) || !count(d.nextMark, 1_000_000) || !count(d.markCount, 20)) return false;
    if (d.pickedId !== undefined && (!id(d.pickedId) || !seen.has(d.pickedId))) return false;
    if (d.pickedIds !== undefined && (!Array.isArray(d.pickedIds) || d.pickedIds.length > REVIEW_LIMITS.options || !d.pickedIds.every((i) => id(i) && seen.has(i)))) return false;
    if (d.notes !== undefined) {
      if (!object(d.notes) || Object.keys(d.notes).length > REVIEW_LIMITS.options) return false;
      for (const [key, note] of Object.entries(d.notes)) if (!seen.has(key) || !string(note, 8000, true)) return false;
    }
  }
  return true;
}
