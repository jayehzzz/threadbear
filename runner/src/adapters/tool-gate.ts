// Whether a threadbear tool call may run, for adapters whose CLI doesn't ask
// before a client-side tool itself (Codex's dynamic tools, an ACP agent's
// MCP server). delete_thread always asks; in any mode but Full, so does
// anything that changes something, unless "Always allow" covers it. Not in
// Plan first, which changes nothing without Mike: a rule saved before it
// doesn't count there, and none is offered (Daybreak 232).
import { ALWAYS_ASK_TOOLS, NEVER_ASK_TOOLS } from '../threadbear-mcp.ts';
import { cardInput, tooLongForCard, toolTitle } from '../tools.ts';
import type { PermissionMode } from '../protocol.ts';
import type { ToolApprovalAnswer, ToolApprovalRequest } from './types.ts';

export type ToolGateDeps = {
  requestApproval(req: ToolApprovalRequest): Promise<ToolApprovalAnswer>;
  cwd(): string;
  // The thread's permission mode now (not the turn's).
  mode(): PermissionMode;
  // "Always allow" rules: a tool's full name, as for Claude.
  rules(): Iterable<string>;
  addRules(rules: string[]): void;
  // Coordinator/helper boundary, checked before Full access or allow rules.
  checkCoordinator?(fullName: string, args: Record<string, unknown>): string | undefined;
};

export type ToolGateCall = {
  fullName: string; // mcp__threadbear__<tool>
  readOnlyHint?: boolean;
  args: Record<string, unknown>;
  toolUseId?: string;
  signal: AbortSignal;
};

// { allowed: false, message } is said to the agent as the tool's result.
export async function gateThreadbearTool(deps: ToolGateDeps, call: ToolGateCall): Promise<{ allowed: true } | { allowed: false; message: string }> {
  const { fullName, args } = call;
  const refused = deps.checkCoordinator?.(fullName, args);
  if (refused) return { allowed: false, message: refused };
  const alwaysAsk = ALWAYS_ASK_TOOLS.has(fullName);
  const readOnly = NEVER_ASK_TOOLS.has(fullName) || call.readOnlyHint === true;
  const plan = deps.mode() === 'plan';
  const allowed = !alwaysAsk && !plan && [...deps.rules()].includes(fullName);
  if (!alwaysAsk && (deps.mode() === 'full' || readOnly || allowed)) return { allowed: true };
  // All of it or nothing: an allow runs the whole of what it allowed, so a
  // card cut short would approve words nobody saw.
  const card = cardInput(args, 'all');
  if (card.tooLong) return { allowed: false, message: tooLongForCard(card.tooLong) };
  const ans = await deps.requestApproval({
    toolUseId: call.toolUseId,
    name: fullName,
    title: toolTitle(fullName, args, deps.cwd()),
    input: card.input,
    canAlwaysAllow: !alwaysAsk && !plan,
    signal: call.signal,
    fullAllows: !alwaysAsk,
  });
  if (ans.decision !== 'allow' && ans.decision !== 'allowAlways') {
    const base = ans.message || (ans.decision === 'expired' ? 'The request expired before the user answered.' : 'The user denied this. Ask them how to proceed.');
    return { allowed: false, message: [base, ans.reviewer].filter(Boolean).join(' ') };
  }
  // Read again: a card shown in Ask and answered after the thread went into
  // Plan first keeps no rule either (Codex's third review).
  if (ans.decision === 'allowAlways' && !alwaysAsk && !plan && deps.mode() !== 'plan') deps.addRules([fullName]);
  return { allowed: true };
}
