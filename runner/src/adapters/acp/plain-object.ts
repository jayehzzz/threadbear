// Its own file so the usage readers (grok-billing, cursor-usage) needn't load
// normalize.ts, which pulls in oxc-parser: config.ts reaches them, and the
// mock runner imports config.ts without installing runner's packages
// (test/unit/mock-runner-imports.test.ts).
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
