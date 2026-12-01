// Detects whether an OpenCode Code Mode `execute` snippet invokes
// `tools.generate_image` or `tools.generate_video`, using a real JS AST
// (oxc-parser) so quoted strings / comments never false-positive and aliased
// or destructured calls are caught. Run on the untruncated input before
// `truncateInput` clips long scripts to 16 KB.
import { parseSync } from 'oxc-parser';

const VISUAL_TOOLS = new Set(['generate_image', 'generate_video']);
const FN_CALL_METHODS = new Set(['call', 'apply', 'bind']);
const EXECUTE_NAME = /(?:^|[._-])execute$/i;

type Node = Record<string, unknown> & { type?: string };

export function isCodeModeVisualCall(name: string, input: Record<string, unknown> | undefined): boolean {
  return EXECUTE_NAME.test(name) && typeof input?.code === 'string' && codeModeGeneratesVisual(input.code);
}

export function codeModeGeneratesVisual(code: string): boolean {
  if (!code || (!code.includes('generate_image') && !code.includes('generate_video'))) return false;
  // Code Mode snippets allow top-level `await` and top-level `return`.
  const parsed = parseSync('execute.mjs', `(async () => {\n${code}\n})`);
  if (parsed.errors.length > 0) return false;

  const toolObjs = new Set<string>(['tools']);
  const visualFns = new Set<string>();
  const strVars = new Map<string, string>();
  let found = false;

  const unwrap = (raw: unknown): Node | undefined => {
    let n = raw as Node | undefined;
    while (
      n &&
      (n.type === 'ChainExpression' || n.type === 'ParenthesizedExpression' || n.type === 'TSAsExpression' || n.type === 'TSNonNullExpression')
    ) {
      n = n.expression as Node | undefined;
    }
    return n;
  };

  const strValue = (raw: unknown): string | undefined => {
    const n = unwrap(raw);
    if (!n) return undefined;
    if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
    if (n.type === 'TemplateLiteral' && Array.isArray(n.expressions) && n.expressions.length === 0 && Array.isArray(n.quasis) && n.quasis.length === 1) {
      const q = n.quasis[0] as { value?: { cooked?: unknown } };
      return typeof q?.value?.cooked === 'string' ? q.value.cooked : undefined;
    }
    if (n.type === 'Identifier' && typeof n.name === 'string') return strVars.get(n.name);
    return undefined;
  };

  const propName = (raw: unknown, computed: boolean): string | undefined => {
    const n = unwrap(raw);
    if (!n) return undefined;
    if (!computed && n.type === 'Identifier' && typeof n.name === 'string') return n.name;
    return strValue(n);
  };

  const isToolsObj = (raw: unknown): boolean => {
    const n = unwrap(raw);
    if (!n) return false;
    if (n.type === 'Identifier' && typeof n.name === 'string') return toolObjs.has(n.name);
    if (n.type === 'MemberExpression') {
      const obj = unwrap(n.object);
      if (obj?.type === 'Identifier' && obj.name === 'globalThis') return propName(n.property, Boolean(n.computed)) === 'tools';
    }
    return false;
  };

  const isVisualFn = (raw: unknown): boolean => {
    const n = unwrap(raw);
    if (!n) return false;
    if (n.type === 'Identifier' && typeof n.name === 'string') return visualFns.has(n.name);
    if (n.type === 'MemberExpression') {
      const prop = propName(n.property, Boolean(n.computed));
      if (prop && VISUAL_TOOLS.has(prop) && isToolsObj(n.object)) return true;
      if (prop && FN_CALL_METHODS.has(prop) && isVisualFn(n.object)) return true;
    }
    return false;
  };

  const bindPattern = (target: unknown, rhs: unknown): void => {
    const id = unwrap(target);
    if (!id) return;
    if (id.type === 'Identifier' && typeof id.name === 'string') {
      if (isToolsObj(rhs)) toolObjs.add(id.name);
      else if (isVisualFn(rhs)) visualFns.add(id.name);
      else {
        const s = strValue(rhs);
        if (s !== undefined) strVars.set(id.name, s);
      }
      return;
    }
    if (id.type === 'ObjectPattern' && isToolsObj(rhs) && Array.isArray(id.properties)) {
      for (const prop of id.properties as Node[]) {
        if (prop.type !== 'Property') continue;
        const key = propName(prop.key, Boolean(prop.computed));
        if (!key || !VISUAL_TOOLS.has(key)) continue;
        let val = unwrap(prop.value);
        if (val?.type === 'AssignmentPattern') val = unwrap(val.left);
        if (val?.type === 'Identifier' && typeof val.name === 'string') visualFns.add(val.name);
      }
    }
  };

  const walk = (raw: unknown): void => {
    if (found || !raw || typeof raw !== 'object') return;
    if (Array.isArray(raw)) {
      for (const item of raw) walk(item);
      return;
    }
    const n = raw as Node;
    if (n.type === 'VariableDeclarator') {
      walk(n.init);
      bindPattern(n.id, n.init);
      return;
    }
    if (n.type === 'AssignmentExpression') {
      walk(n.right);
      bindPattern(n.left, n.right);
      return;
    }
    if (n.type === 'CallExpression' && isVisualFn(n.callee)) {
      found = true;
      return;
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      if (v && typeof v === 'object') walk(v);
    }
  };

  walk(parsed.program);
  return found;
}
