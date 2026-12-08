// Relay calls keep one deadline through headers and body consumption.
export const RELAY_RESPONSE_MS = 5000;
export const RELAY_RESPONSE_BYTES = 8192;
export type RelayAnswer = { ok?: boolean; gone?: boolean; status?: number; reason?: string; error?: string; installId?: string; installKey?: string };

export async function relayResponse(url: string, init: RequestInit, fetcher: typeof fetch = fetch, timeoutMs = RELAY_RESPONSE_MS, maxBytes = RELAY_RESPONSE_BYTES): Promise<{ status: number; body: RelayAnswer; valid: boolean }> {
  const abort = new AbortController();
  let status = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { abort.abort(); reject(new Error('Relay response timed out')); }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      url = new URL(url).href;
      const res = await fetcher(url, { ...init, redirect: 'error', signal: abort.signal });
      if (abort.signal.aborted || res.redirected || res.url !== url) {
        void res.body?.cancel().catch(() => undefined);
        throw new Error('Unexpected relay response URL');
      }
      status = res.status;
      const said = res.headers.get('content-length');
      if (said && /^\d+$/.test(said) && Number(said) > maxBytes) {
        void res.body?.cancel().catch(() => undefined);
        throw new Error('Relay response is too large');
      }
      if (!res.body) throw new Error('Empty relay response');
      reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (abort.signal.aborted) throw new Error('Relay response timed out');
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error('Relay response is too large');
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
      const body: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid relay answer');
      const b = body as Record<string, unknown>;
      if (Object.keys(b).some((key) => !['ok', 'gone', 'status', 'reason', 'error', 'installId', 'installKey'].includes(key))) throw new Error('Unknown relay answer field');
      const answer: RelayAnswer = {};
      for (const key of ['ok', 'gone'] as const) {
        if (b[key] !== undefined) { if (typeof b[key] !== 'boolean') throw new Error('Invalid relay answer'); answer[key] = b[key]; }
      }
      for (const key of ['reason', 'error', 'installId', 'installKey'] as const) {
        if (b[key] !== undefined) { if (typeof b[key] !== 'string' || b[key].length > 512) throw new Error('Invalid relay answer'); answer[key] = b[key]; }
      }
      if (b.status !== undefined) {
        // 0 is the relay's own code when the upstream Apple/Firebase call
        // failed before returning an HTTP status (timeout, network error, unconfigured).
        if (typeof b.status !== 'number' || !Number.isInteger(b.status) || (b.status !== 0 && (b.status < 100 || b.status > 599))) throw new Error('Invalid relay status');
        answer.status = b.status;
      }
      return { status: res.status, body: answer, valid: true };
    })()]);
  } catch {
    return { status, body: { reason: 'Relay response failed validation or timed out' }, valid: false };
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (reader) void reader.cancel().catch(() => undefined);
  }
}
