// Host management uses the enrolled runner's signature, never an MCP grant.
import { z } from 'zod';
import { panelRequest, type RemoteClient } from './shared-runners.ts';
import type { ServerOptions } from './connector-engine/src/server.ts';

const service = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  title: z.string().max(80),
  state: z.enum(['connected', 'connecting', 'disabled', 'error', 'needs_setup', 'signed_out']),
  message: z.string(),
  tools: z.number().int().nonnegative(),
});

export function servePanel(root: string, origin: string): ServerOptions['panel'] {
  return (token, manager) => {
    const verified = panelRequest(root, origin, token);
    if (!verified) return new Response(null, { status: 401 });
    const { runner } = verified;
    return Response.json(
      Object.values(manager.statuses())
        .filter((s) => runner.services.includes(s.id))
        .map((s) => service.parse(s)),
      { headers: { 'Cache-Control': 'no-store' } },
    );
  };
}

export class RemotePanel {
  private client: RemoteClient;

  constructor(client: RemoteClient) {
    this.client = client;
  }

  async services() {
    const result = await this.client.request({ type: 'status' });
    if (result === null) return [];
    return z
      .array(service)
      .parse(result)
      .map((s) => ({ ...s, enabled: true }));
  }
}
