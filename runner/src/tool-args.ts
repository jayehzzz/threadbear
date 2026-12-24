// The names in a threadbear tool call's arguments, settled before the tool
// runs. The schemas used to drop a name they didn't know without a word: in
// the first three weeks of Dec 2026 read_thread, called with `thread` or
// `thread_id`, showed 15 agents their own thread as if it were the one they
// asked for, and update_project's `appendNotes` lost the note and said the
// project was updated.
//
// So the tools that only read take the names agents reach for, and every
// tool refuses one it can't place, saying what it takes. A tool that changes
// something never guesses: the card the user allows, and what a reviewer or a
// rule judges, is the call as it was sent, which must name what it acts on.
// Not in the schemas: every thread would pay for words few calls need.

// What agents call each argument by mistake, from those calls. The first the
// tool really takes is the one they meant.
const MEANT: [argument: string, saidAs: string[]][] = [
  ['threadId', ['thread', 'thread_id']],
  ['project', ['projectId', 'project_id', 'id']],
  ['scheduleId', ['schedule', 'schedule_id', 'id']],
  ['text', ['message']],
  ['messages', ['limit']],
  ['appendNote', ['appendNotes', 'append_notes', 'notes_append']],
];
const READS = new Set(['read_thread', 'read_project']);

// Arguments no schema has now that a session from before their removal still
// sends: taken and ignored, as the rest of the call still means what it says
// (threadbear-mcp.ts, coordinatorsGone, says so for a coordinator). An
// argument taken out of a tool goes here.
const RETIRED: Record<string, string[]> = { create_project: ['coordinator', 'parent'], update_project: ['coordinator', 'parent', 'notion'] };

function findMeantArgument(takes: readonly string[], said: string): string | undefined {
  return MEANT.find(([argument, saidAs]) => takes.includes(argument) && saidAs.includes(said))?.[0];
}

export type SettledArgs = { args: Record<string, unknown> } | { problem: string };

// `takes`: the names in the tool's schema.
export function settleToolArgs(tool: string, takes: readonly string[], sent: Record<string, unknown>): SettledArgs {
  // A null or a blank is an argument left out, and a leading underscore is a
  // client's own field (_meta), never one of ours.
  const strays = Object.keys(sent).filter((k) => !takes.includes(k) && !RETIRED[tool]?.includes(k) && sent[k] != null && sent[k] !== '' && !k.startsWith('_'));
  if (!strays.length) return { args: sent };
  const args = { ...sent };
  const refused: string[] = [];
  for (const said of strays) {
    const meant = findMeantArgument(takes, said);
    // `id` is threadId's other name in the schemas themselves.
    const already = meant && (args[meant] ?? (meant === 'threadId' ? args.id : undefined));
    if (!meant || !READS.has(tool) || (already != null && already !== args[said])) {
      refused.push(`"${said}"${meant ? ` (did you mean ${meant}?)` : ''}`);
      continue;
    }
    args[meant] = args[said];
    delete args[said];
  }
  if (!refused.length) return { args };
  return { problem: `Nothing was done: ${tool} has no argument called ${refused.join(' or ')}. It takes ${takes.join(', ') || 'none'}.` };
}

// What each tool of a Claude thread's threadbear server takes, for its
// adapter: a call the server will refuse is refused before it puts up a card,
// as Codex's and ACP's are.
const TAKES = new WeakMap<object, ReadonlyMap<string, readonly string[]>>();
export function noteServerTakes(server: object, takes: ReadonlyMap<string, readonly string[]>): void {
  TAKES.set(server, takes);
}
export function findServerArgProblem(server: object | undefined, tool: string, sent: Record<string, unknown>): string | undefined {
  const takes = server && TAKES.get(server)?.get(tool);
  const settled = takes && settleToolArgs(tool, takes, sent);
  return settled && 'problem' in settled ? settled.problem : undefined;
}
