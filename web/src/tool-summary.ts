// One-line summaries for folded tool runs (matching desktop/core/src/reducer/groups.rs
// WorkSummary::describe) and diff-line classification for expanded tool bodies.

type ToolCategory = 'read' | 'search' | 'edit' | 'command' | 'web' | 'agent' | 'plan' | 'image' | 'tool';

function classifyTool(toolKind?: string, text?: string): ToolCategory {
  const kind = toolKind?.toLowerCase();
  switch (kind) {
    case 'read':
      return 'read';
    case 'search':
      return 'search';
    case 'edit':
    case 'write':
      return 'edit';
    case 'command':
      return 'command';
    case 'web':
      return text && /\bsearch\b/i.test(text) ? 'search' : 'web';
    case 'task':
    case 'agent':
      return 'agent';
    case 'todo':
    case 'plan':
      return 'plan';
    case 'image':
      return 'image';
    default:
      break;
  }
  const head = text?.trim().toLowerCase() ?? '';
  if (head.startsWith('read ')) return 'read';
  if (head.startsWith('edit ') || head.startsWith('write ')) return 'edit';
  if (head.startsWith('search ') || head.startsWith('find ') || head.startsWith('grep ')) return 'search';
  if (head.startsWith('bash ') || head.startsWith('run ') || head.startsWith('ran ')) return 'command';
  return 'tool';
}

// Multi-file patch titles like "Edit 2 files" report their count directly
// rather than naming a single file path.
function parseMultiFileCount(text: string): number | undefined {
  const match = /^(?:read|edit|edited|write|wrote|update|updated)\s+(\d+)\s+files?$/i.exec(text.trim());
  if (!match) return undefined;
  const count = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}

// Normalises a read/edit tool line to its file target so reading or editing
// multiple ranges of the same file counts as one file (matching Desktop's
// WorkSummary::describe deduplication). Preserves case for case-sensitive
// filesystems, keeps filenames like "notes (1)" intact, and returns '' for
// generic tool titles with no file path (like "NotebookRead").
function normalizeFileTarget(text: string): string {
  const trimmed = text.trim();
  const verbMatch = /^(?:read|edit|edited|write|wrote|update|updated)\s+(.+)$/i.exec(trimmed);
  const candidate = verbMatch ? verbMatch[1]! : /[\\/]/.test(trimmed) ? trimmed : '';
  if (!candidate) return '';
  return candidate
    .replace(/\s*\(lines?\s+\d+(?:\s*[-–]\s*\d+)?\)\s*$/i, '')
    .replace(/:\d+(?:[-–]\d+)?(?:,\s*\d+(?:[-–]\d+)?)*\s*$/, '')
    .trim();
}

function formatCategoryCount(category: ToolCategory, count: number): string {
  switch (category) {
    case 'read':
      return count === 1 ? 'read a file' : `read ${count} files`;
    case 'search':
      return count === 1 ? 'searched once' : count === 2 ? 'searched twice' : `searched ${count} times`;
    case 'edit':
      return count === 1 ? 'edited a file' : `edited ${count} files`;
    case 'command':
      return count === 1 ? 'ran a command' : `ran ${count} commands`;
    case 'web':
      return count === 1 ? 'fetched a page' : `fetched ${count} pages`;
    case 'agent':
      return count === 1 ? 'ran an agent' : `ran ${count} agents`;
    case 'plan':
      return 'updated the plan';
    case 'image':
      return count === 1 ? 'made an image' : `made ${count} images`;
    case 'tool':
      return count === 1 ? 'used a tool' : `used ${count} tools`;
  }
}

export function describeToolRun(items: readonly { toolKind?: string; text: string }[]): string {
  if (!items.length) return 'Worked';
  const order: ToolCategory[] = [];
  const counts = new Map<ToolCategory, number>();
  const readPaths = new Set<string>();
  const editPaths = new Set<string>();
  items.forEach((item) => {
    const category = classifyTool(item.toolKind, item.text);
    if (!counts.has(category)) order.push(category);
    if (category === 'read' || category === 'edit') {
      const multi = parseMultiFileCount(item.text);
      if (multi !== undefined) {
        counts.set(category, (counts.get(category) ?? 0) + multi);
        return;
      }
      const target = normalizeFileTarget(item.text);
      if (target) {
        const seen = category === 'read' ? readPaths : editPaths;
        if (seen.has(target)) return;
        seen.add(target);
      }
    }
    counts.set(category, (counts.get(category) ?? 0) + 1);
  });
  const summary = order.map((category) => formatCategoryCount(category, counts.get(category) ?? 0)).join(', ');
  return summary ? summary[0]!.toUpperCase() + summary.slice(1) : 'Worked';
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'context';

// Hunk lines in `DiffFile.hunks[].lines` never include `+++`/`---` file headers
// (each file path sits on `DiffFile.path`), so every `+`/`-` line is a real
// addition or deletion (including lines like `+++ counter;` or `--- counter;`).
export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'context';
}
