// What the relay sends Apple for a notification (apns.ts send). Plain
// TypeScript with no Convex or Node imports, so the runner's unit tests can
// check it.

// Apple refuses a payload over 4 KB.
const APNS_MAX_PAYLOAD = 4096;

// The alert is always the relay's own words: a caller never picks what
// shows in the clear (http.ts /send, Codex Security finding 250). The real
// title and text go sealed in `e`, which the app's notification extension
// opens. One too big for Apple with its sealed text (a long text and a long
// thread id) goes with the stand-in alone, as Android's does (http.ts),
// rather than not at all.
export function alertPayload(threadId: string, sealed?: string): string {
  const payload = (e?: string) => JSON.stringify({ aps: { alert: { title: 'Threadbear', body: 'A thread needs you' }, sound: 'default', ...(e ? { 'mutable-content': 1 } : {}), 'thread-id': threadId }, threadId, ...(e ? { e } : {}) });
  const full = payload(sealed);
  return new TextEncoder().encode(full).length <= APNS_MAX_PAYLOAD ? full : payload();
}
