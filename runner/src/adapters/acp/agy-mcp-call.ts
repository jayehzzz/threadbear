// Kept out of normalize.ts so agents.ts can use it without loading the
// tool normalizer's imports (the mock runner can't load oxc-parser).
import { isPlainObject } from './plain-object.ts';

// `agy acp` (1.5.x) wraps an MCP tool call as `call_mcp_tool`, its server and
// tool in rawInput ({ ServerName, ToolName, Arguments }), with no _meta.mcp.
// Only for Antigravity: another agent's tool of that name is its own.
export function antigravityMcpCall(call: unknown): { server: string; tool: string; args?: Record<string, unknown> } | undefined {
  if (!isPlainObject(call) || call.name !== 'call_mcp_tool') return undefined;
  if (isPlainObject(call._meta) && call._meta.is_mcp_tool_call === false) return undefined;
  const r = call.rawInput;
  if (!isPlainObject(r) || typeof r.ServerName !== 'string' || !r.ServerName.trim() || typeof r.ToolName !== 'string' || !r.ToolName.trim()) return undefined;
  return { server: r.ServerName, tool: r.ToolName, ...(isPlainObject(r.Arguments) ? { args: r.Arguments } : {}) };
}
