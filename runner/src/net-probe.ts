// Whether a provider's API can be reached again, after a turn failed
// because it couldn't be (errorKind network). The runner asks this while
// such threads wait, and carries them on once it says yes
// (Runner.onNetworkLost).
//
// A TLS handshake to the API host's port 443 is enough: the turn failed
// before any answer (DNS, no route, a dropped line, a captive portal), and a
// verified TLS handshake means the CLI's own request would get through too
// (plain TCP connect can succeed against a hotel/airline captive portal and
// burn every carry-on try on EPROTO). Through a proxy (HTTPS_PROXY, which the
// CLIs use as well) the proxy is asked for a tunnel to the host, as the CLI's
// request would.
import net from 'node:net';
import tls from 'node:tls';
import type { Provider } from './protocol.ts';

export type Reachable = (provider: Provider, model?: string) => Promise<boolean>;

const HOSTS: Record<Provider, string> = {
  claude: 'api.anthropic.com',
  // Codex logins are ChatGPT ones; its requests go to chatgpt.com.
  codex: 'chatgpt.com',
  cursor: 'api2.cursor.sh',
  // Its free models; a login's own provider may be elsewhere (OPENCODE_HOSTS).
  opencode: 'opencode.ai',
  // Its CLI's requests go through Grok's own chat proxy.
  grok: 'cli-chat-proxy.grok.com',
  // Gemini on a Google plan goes through Google's Code Assist service.
  antigravity: 'cloudcode-pa.googleapis.com',
};

const OPENCODE_HOSTS: Record<string, string> = {
  google: 'generativelanguage.googleapis.com',
  anthropic: 'api.anthropic.com',
  openai: 'api.openai.com',
  xai: 'api.x.ai',
  openrouter: 'openrouter.ai',
};

// How long a probe may take in all, whatever arrives meanwhile: a proxy
// sending a little at a time mustn't keep one going (Daybreak, 8 Nov).
const PROBE_TIMEOUT_MS = 5_000;
// The most of a proxy's answer read for its status line. A real one is a few
// dozen bytes; one sending more without a line end is no proxy to trust, and
// what it sends is never kept past this.
export const PROXY_HEAD_MAX = 1024;

export type ProbeTarget = { host: string; port: number; proxy?: { host: string; port: number; tls: boolean } };

export function probeTarget(provider: Provider, env: NodeJS.ProcessEnv = process.env, model?: string): ProbeTarget {
  const modelVendor = provider === 'opencode' && model ? model.split('/')[0]?.toLowerCase() : undefined;
  const host = (modelVendor ? OPENCODE_HOSTS[modelVendor] : undefined) ?? HOSTS[provider] ?? HOSTS.claude;
  const proxy = env.HTTPS_PROXY || env.https_proxy;
  if (proxy) {
    try {
      const u = new URL(proxy);
      // An https:// proxy is spoken to over TLS, its certificate checked, as
      // the CLIs do: not a plain connection anyone on the way can answer.
      const secure = u.protocol === 'https:';
      return { host, port: 443, proxy: { host: u.hostname, port: Number(u.port) || (secure ? 443 : 80), tls: secure } };
    } catch {
      // Not a URL; try the host directly.
    }
  }
  return { host, port: 443 };
}

export function makeReachable(opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; targetOverride?: { host: string; port: number; servername?: string } } = {}): Reachable {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  return (provider, model) => {
    const resolved = probeTarget(provider, opts.env ?? process.env, model);
    const { host, port, proxy } = opts.targetOverride && !resolved.proxy
      ? { host: opts.targetOverride.host, port: opts.targetOverride.port, proxy: undefined }
      : resolved;
    const directTls = !proxy;
    const useTls = directTls || proxy.tls;
    const servername = directTls
      ? (opts.targetOverride?.servername ?? (net.isIP(host) ? undefined : host))
      : (net.isIP(proxy.host) ? undefined : proxy.host);
    return new Promise((resolve) => {
      let settled = false;
      const socket = useTls
        ? tls.connect({ host: proxy ? proxy.host : host, port: proxy ? proxy.port : port, ...(servername ? { servername } : {}) })
        : net.connect(proxy);
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        socket.destroy();
        resolve(ok);
      };
      const deadline = setTimeout(() => done(false), timeoutMs);
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('error', () => done(false));
      socket.once(useTls ? 'secureConnect' : 'connect', () => {
        if (!proxy) return done(true);
        // The proxy's answer to CONNECT: a 2xx means it reached the host.
        socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
        let head = '';
        socket.on('data', (b: Buffer) => {
          if (settled) return;
          head += b.subarray(0, PROXY_HEAD_MAX + 2 - head.length).toString('latin1');
          const end = head.indexOf('\r\n');
          if (end >= 0) done(/^HTTP\/1\.[01] 2\d\d/.test(head.slice(0, end)));
          else if (head.length > PROXY_HEAD_MAX) done(false);
        });
        socket.once('end', () => done(false));
      });
    });
  };
}

export const reachable: Reachable = makeReachable();
