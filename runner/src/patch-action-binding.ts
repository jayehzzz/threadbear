// Static extraction of command-bearing fields from a project patch's
// `export default` (actions[].run, hooks[].run, worktree.setup/check/teardown),
// so patch trust binds the exact evaluated command strings rather than letting
// runtime-read unhashed data alter what an approved action runs after a reload
// (Daybreak 210).
import crypto from 'node:crypto';
import path from 'node:path';
import { parseSync } from 'oxc-parser';

type AstNode = { type: string; start: number; end: number; [field: string]: unknown };

function asNode(v: unknown): AstNode | undefined {
  return v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string' ? (v as AstNode) : undefined;
}

function asNodes(v: unknown): AstNode[] {
  return Array.isArray(v) ? v.filter((x): x is AstNode => asNode(x) !== undefined) : [];
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export type PatchCommandBindings = {
  // One entry per static actions[i]: { text, sha } for command actions,
  // null for non-command (prompt/url) actions.
  actions: ({ text: string; sha: string } | null)[];
  // One entry per static hooks[i]: { text, sha }.
  hooks: { text: string; sha: string }[];
  // Exact command text + digest for worktree.setup / check / teardown.
  worktree?: {
    setup?: { text: string; sha: string };
    check?: { text: string; sha: string };
    teardown?: { text: string; sha: string };
  };
  // Statically resolved action command strings (actions[].run only, not
  // hooks/worktree setup), so patchHash follows scripts named via pure
  // constant templates/concatenation/imports in actions.
  resolvedActionCommands: string[];
  // Set when a command-bearing field or its container is dynamic, uses a
  // getter, or otherwise cannot be statically bound to exact bytes.
  problem?: string;
};

const MAX_STRING_LEN = 8192;
const MAX_DEPTH = 16;
const TYPE_KEYS = new Set(['typeAnnotation', 'typeArguments', 'typeParameters', 'returnType', 'superTypeArguments', 'implements']);
const TYPE_ONLY = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSDeclareFunction', 'TSModuleDeclaration']);

// Captured at module load before any user patch runs, so a patch importing
// `node:crypto` and mutating `crypto.createHash` cannot forge digests.
const nativeCreateHash = crypto.createHash;

export function commandSha256(command: string): string {
  return nativeCreateHash('sha256').update(Buffer.from(command, 'utf8')).digest('hex');
}

type FileIndex = {
  program: AstNode;
  // Top-level `const x = init` declarations; `count > 1` if `x` is declared
  // more than once anywhere in the file (shadowed/ambiguous). `refs` counts
  // runtime references excluding `export { x }` specifiers.
  consts: Map<string, { init: AstNode; count: number; refs: number; exported: boolean }>;
  // Local/imported identifier bindings from static `import` statements.
  imports: Map<string, { spec: string; imported: string; refs: number }>;
  // How many import bindings (or namespace imports) alias each `(spec, imported)`
  // pair, so `import { actions } ...; import { actions as a2 } ...; a2[0].run = evil`
  // cannot bypass the single-ref check.
  importAliases: Map<string, number>;
  namespaceImportSpecs: Set<string>;
  // Named exports (`export const x = ...`, `export { x }`, `export { x } from './y'`).
  exports: Map<string, { kind: 'local'; name: string } | { kind: 'reexport'; spec: string; imported: string }>;
  defaultExport?: AstNode;
};

function unwrap(node: AstNode): AstNode {
  let cur = node;
  while (
    cur.type === 'ParenthesizedExpression' ||
    cur.type === 'TSAsExpression' ||
    cur.type === 'TSSatisfiesExpression' ||
    cur.type === 'TSNonNullExpression'
  ) {
    const inner = asNode(cur.expression);
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

function identOrLiteralName(n: unknown): string | undefined {
  const node = asNode(n);
  if (!node) return undefined;
  return asString(node.name) ?? asString(node.value);
}

function parseFile(file: string, buf: Buffer): FileIndex | undefined {
  const src = buf.toString('utf8');
  const ext = path.extname(file);
  const sourceType = ext === '.cjs' || ext === '.cts' ? 'commonjs' : ext === '.mjs' || ext === '.mts' ? 'module' : 'unambiguous';
  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(file, src, { sourceType, preserveParens: false });
  } catch {
    return undefined;
  }
  if (parsed.errors.length) return undefined;
  const program = parsed.program as unknown as AstNode;
  const consts = new Map<string, { init: AstNode; count: number; refs: number; exported: boolean }>();
  const declCounts = new Map<string, number>();
  const bumpDecl = (name: string) => declCounts.set(name, (declCounts.get(name) ?? 0) + 1);
  const imports = new Map<string, { spec: string; imported: string; refs: number }>();
  const importAliases = new Map<string, number>();
  const namespaceImportSpecs = new Set<string>();
  const exports = new Map<string, { kind: 'local'; name: string } | { kind: 'reexport'; spec: string; imported: string }>();
  let defaultExport: AstNode | undefined;

  const recordConst = (decl: AstNode, exported: boolean) => {
    if (decl.type !== 'VariableDeclaration' || decl.kind !== 'const') return;
    for (const d of asNodes(decl.declarations)) {
      const id = asNode(d.id);
      const init = asNode(d.init);
      const name = id?.type === 'Identifier' ? asString(id.name) : undefined;
      if (name && init) {
        const prev = consts.get(name);
        consts.set(name, { init, count: (prev?.count ?? 0) + 1, refs: 0, exported: exported || (prev?.exported ?? false) });
      }
    }
  };

  for (const stmt of asNodes(program.body)) {
    if (stmt.type === 'VariableDeclaration') {
      recordConst(stmt, false);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      const decl = asNode(stmt.declaration);
      if (decl) {
        recordConst(decl, true);
        if (decl.type === 'VariableDeclaration') {
          for (const d of asNodes(decl.declarations)) {
            const id = asNode(d.id);
            const name = id?.type === 'Identifier' ? asString(id.name) : undefined;
            if (name) exports.set(name, { kind: 'local', name });
          }
        }
      }
      const specs = asNodes(stmt.specifiers);
      if (specs.length) {
        const srcNode = asNode(stmt.source);
        const spec = srcNode?.type === 'Literal' ? asString(srcNode.value) : undefined;
        for (const s of specs) {
          if (s.exportKind === 'type') continue;
          const exportedName = identOrLiteralName(s.exported);
          const localName = identOrLiteralName(s.local);
          if (!exportedName || !localName) continue;
          if (spec !== undefined) {
            exports.set(exportedName, { kind: 'reexport', spec, imported: localName });
          } else {
            exports.set(exportedName, { kind: 'local', name: localName });
            const c = consts.get(localName);
            if (c) c.exported = true;
          }
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      defaultExport = asNode(stmt.declaration);
    } else if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      const srcNode = asNode(stmt.source);
      const spec = srcNode?.type === 'Literal' ? asString(srcNode.value) : undefined;
      if (!spec) continue;
      for (const s of asNodes(stmt.specifiers)) {
        if (s.importKind === 'type') continue;
        const local = asNode(s.local);
        const localName = local?.type === 'Identifier' ? asString(local.name) : undefined;
        if (!localName) continue;
        if (s.type === 'ImportSpecifier') {
          const imported = identOrLiteralName(s.imported);
          if (imported) {
            imports.set(localName, { spec, imported, refs: 0 });
            const ak = `${spec}\0${imported}`;
            importAliases.set(ak, (importAliases.get(ak) ?? 0) + 1);
          }
        } else if (s.type === 'ImportDefaultSpecifier') {
          imports.set(localName, { spec, imported: 'default', refs: 0 });
          const ak = `${spec}\0default`;
          importAliases.set(ak, (importAliases.get(ak) ?? 0) + 1);
        } else if (s.type === 'ImportNamespaceSpecifier') {
          namespaceImportSpecs.add(spec);
        }
      }
    }
  }

  // Count every declaration and identifier reference across the whole file so
  // shadowed names are never treated as constant and multi-ref objects/arrays
  // cannot be mutated after declaration.
  const isBindingId = (parent: AstNode | undefined, key: string | undefined): boolean => {
    if (!parent) return false;
    if (parent.type === 'VariableDeclarator' && key === 'id') return true;
    if ((parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassDeclaration' || parent.type === 'ClassExpression') && key === 'id') return true;
    if ((parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ArrowFunctionExpression') && key === 'params') return true;
    if ((parent.type === 'ImportSpecifier' || parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier') && key === 'local') return true;
    if (parent.type === 'CatchClause' && key === 'param') return true;
    if (parent.type === 'RestElement' && key === 'argument') return true;
    if (parent.type === 'AssignmentPattern' && key === 'left') return true;
    if (parent.type === 'ArrayPattern' && key === 'elements') return true;
    if (parent.type === 'Property' && key === 'value' && parent._inPattern === true) return true;
    return false;
  };
  const isRef = (parent: AstNode | undefined, key: string | undefined): boolean => {
    if (!parent) return true;
    if (key === 'property' && parent.type === 'MemberExpression') return Boolean(parent.computed);
    if (key === 'key' && (parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition')) return Boolean(parent.computed);
    if (key === 'label') return false;
    if (parent.type === 'MetaProperty') return false;
    if (parent.type === 'ImportSpecifier' || parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier') return false;
    if (parent.type === 'ExportSpecifier') return false;
    return true;
  };

  const stack: { node: AstNode; parent?: AstNode; key?: string; inPattern?: boolean }[] = [{ node: program }];
  while (stack.length) {
    const { node, parent, key, inPattern } = stack.pop()!;
    if (TYPE_ONLY.has(node.type)) continue;
    if (node.type === 'Identifier') {
      const name = asString(node.name);
      if (name) {
        if (isBindingId(parent, key) || (inPattern && parent?.type === 'Property' && key === 'value')) {
          bumpDecl(name);
        } else if (isRef(parent, key)) {
          const c = consts.get(name);
          if (c) c.refs += 1;
          const imp = imports.get(name);
          if (imp) imp.refs += 1;
        }
      }
      continue;
    }
    const nextPattern =
      node.type === 'ObjectPattern' || node.type === 'ArrayPattern'
        ? true
        : node.type === 'AssignmentPattern' && key === 'right'
          ? false
          : inPattern;
    if (node.type === 'ExportSpecifier' && parent?.type === 'ExportNamedDeclaration' && parent.source) {
      node._hasSource = true;
    }
    if (node.type === 'Property' && inPattern) {
      node._inPattern = true;
    }
    for (const k of Object.keys(node)) {
      if (TYPE_KEYS.has(k) || k.startsWith('_')) continue;
      const v = node[k];
      for (const rawChild of Array.isArray(v) ? v : [v]) {
        const child = asNode(rawChild);
        if (!child) continue;
        const childPattern =
          (node.type === 'VariableDeclarator' && k === 'id') ||
          ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') && k === 'params') ||
          (node.type === 'CatchClause' && k === 'param') ||
          (node.type === 'RestElement' && k === 'argument') ||
          (node.type === 'AssignmentPattern' && k === 'left')
            ? true
            : node.type === 'AssignmentPattern' && k === 'right'
              ? false
              : nextPattern;
        stack.push({ node: child, parent: node, key: k, inPattern: childPattern });
      }
    }
  }

  for (const [name, c] of consts) {
    const total = declCounts.get(name) ?? 0;
    if (total > 1) c.count = total;
  }

  return { program, consts, imports, importAliases, namespaceImportSpecs, exports, defaultExport };
}

export function extractStaticPatchBindings(
  root: string,
  code: Map<string, Buffer>,
  edges: Map<string, Map<string, string>>,
): PatchCommandBindings {
  const parsed = new Map<string, FileIndex | null>();
  const getFile = (file: string): FileIndex | undefined => {
    if (parsed.has(file)) return parsed.get(file) ?? undefined;
    const buf = code.get(file);
    const idx = buf ? parseFile(file, buf) : undefined;
    parsed.set(file, idx ?? null);
    return idx;
  };

  const resolveImportExport = (file: string, spec: string, imported: string, depth: number, visiting: Set<string>): string | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    const target = edges.get(file)?.get(spec);
    if (!target) return undefined;
    const visitKey = `${target}\0${imported}`;
    if (visiting.has(visitKey)) return undefined;
    const idx = getFile(target);
    if (!idx) return undefined;
    visiting.add(visitKey);
    try {
      if (imported === 'default') {
        return idx.defaultExport ? evalString(idx.defaultExport, target, depth + 1, visiting) : undefined;
      }
      const exp = idx.exports.get(imported);
      if (!exp) return undefined;
      if (exp.kind === 'reexport') {
        return resolveImportExport(target, exp.spec, exp.imported, depth + 1, visiting);
      }
      const local = idx.consts.get(exp.name);
      if (local && local.count === 1) return evalString(local.init, target, depth + 1, visiting);
      const imp = idx.imports.get(exp.name);
      if (imp) return resolveImportExport(target, imp.spec, imp.imported, depth + 1, visiting);
      return undefined;
    } finally {
      visiting.delete(visitKey);
    }
  };

  const evalString = (raw: AstNode, file: string, depth: number, visiting: Set<string>): string | undefined => {
    if (depth > MAX_DEPTH) return undefined;
    const node = unwrap(raw);
    if (node.type === 'Literal') {
      const s = asString(node.value);
      return s !== undefined && s.length <= MAX_STRING_LEN ? s : undefined;
    }
    if (node.type === 'TemplateLiteral') {
      const quasis = asNodes(node.quasis);
      const exprs = asNodes(node.expressions);
      let out = '';
      for (let i = 0; i < quasis.length; i++) {
        const qVal = quasis[i]?.value;
        const cooked = qVal && typeof qVal === 'object' ? asString((qVal as { cooked?: unknown }).cooked) : undefined;
        if (cooked === undefined) return undefined;
        out += cooked;
        if (i < exprs.length) {
          const part = evalString(exprs[i]!, file, depth + 1, visiting);
          if (part === undefined) return undefined;
          out += part;
        }
        if (out.length > MAX_STRING_LEN) return undefined;
      }
      return out;
    }
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = asNode(node.left);
      const right = asNode(node.right);
      if (!left || !right) return undefined;
      const l = evalString(left, file, depth + 1, visiting);
      if (l === undefined) return undefined;
      const r = evalString(right, file, depth + 1, visiting);
      if (r === undefined) return undefined;
      const out = l + r;
      return out.length <= MAX_STRING_LEN ? out : undefined;
    }
    if (node.type === 'Identifier') {
      const name = asString(node.name);
      if (!name) return undefined;
      const idx = getFile(file);
      if (!idx) return undefined;
      const visitKey = `local:${file}\0${name}`;
      if (visiting.has(visitKey)) return undefined;
      const local = idx.consts.get(name);
      if (local && local.count === 1) {
        visiting.add(visitKey);
        try {
          return evalString(local.init, file, depth + 1, visiting);
        } finally {
          visiting.delete(visitKey);
        }
      }
      const imp = idx.imports.get(name);
      if (imp) return resolveImportExport(file, imp.spec, imp.imported, depth + 1, visiting);
      return undefined;
    }
    return undefined;
  };

  const staticPropKey = (prop: AstNode, file: string): string | undefined => {
    const keyNode = asNode(prop.key);
    if (!keyNode) return undefined;
    if (!prop.computed) {
      if (keyNode.type === 'Identifier') return asString(keyNode.name);
      if (keyNode.type === 'Literal' && (typeof keyNode.value === 'string' || typeof keyNode.value === 'number')) return String(keyNode.value);
      return undefined;
    }
    return evalString(keyNode, file, 0, new Set());
  };

  const isUndefinedExpr = (raw: AstNode): boolean => {
    const node = unwrap(raw);
    return (node.type === 'Identifier' && node.name === 'undefined') || (node.type === 'UnaryExpression' && node.operator === 'void');
  };

  const rootIdx = getFile(root);
  if (!rootIdx || !rootIdx.defaultExport) {
    return { actions: [], hooks: [], resolvedActionCommands: [] };
  }

  // Follow a single-ref `const` container (object/array literal) in `file`,
  // including static imports of unmutated `export const` containers from
  // hashed local helpers (e.g. `import { actions } from '../lib/actions.ts'`).
  const resolveSingleContainer = (
    raw: AstNode,
    file: string,
    seen = new Set<string>(),
  ): { node: AstNode; file: string } | undefined => {
    const node = unwrap(raw);
    if (node.type !== 'Identifier') return { node, file };
    const name = asString(node.name);
    if (!name) return undefined;
    const key = `${file}\0${name}`;
    if (seen.has(key)) return undefined;
    const idx = getFile(file);
    if (!idx) return undefined;
    const c = idx.consts.get(name);
    if (c) {
      if (c.count !== 1 || c.refs !== 1 || c.exported) return undefined;
      seen.add(key);
      return resolveSingleContainer(c.init, file, seen);
    }
    const imp = idx.imports.get(name);
    if (!imp || imp.refs !== 1) return undefined;
    if (idx.namespaceImportSpecs.has(imp.spec) || (idx.importAliases.get(`${imp.spec}\0${imp.imported}`) ?? 0) > 1) return undefined;
    const target = edges.get(file)?.get(imp.spec);
    if (!target) return undefined;
    const targetIdx = getFile(target);
    if (!targetIdx) return undefined;
    seen.add(key);
    if (imp.imported === 'default') {
      return targetIdx.defaultExport ? resolveSingleContainer(targetIdx.defaultExport, target, seen) : undefined;
    }
    const exp = targetIdx.exports.get(imp.imported);
    if (!exp || exp.kind !== 'local') return undefined;
    const tc = targetIdx.consts.get(exp.name);
    if (!tc || tc.count !== 1 || tc.refs !== 0) return undefined;
    return resolveSingleContainer(tc.init, target, seen);
  };

  const fail = (problem: string): PatchCommandBindings => ({ actions: [], hooks: [], resolvedActionCommands: [], problem });

  const defResolved = resolveSingleContainer(rootIdx.defaultExport, root);
  if (!defResolved) {
    return fail("patch trust can't bind commands when `export default` is worked out as the patch runs. Write `export default { ... }` with static commands.");
  }
  const { node: defNode, file: defFile } = defResolved;
  if (defNode.type === 'Literal' || defNode.type === 'ArrayExpression') {
    // Malformed default export: readPatchModule rejects it as usual.
    return { actions: [], hooks: [], resolvedActionCommands: [] };
  }
  if (defNode.type !== 'ObjectExpression') {
    return fail("patch trust can't bind commands when `export default` is worked out as the patch runs. Write `export default { ... }` with static commands.");
  }

  const topProps = new Map<string, { node: AstNode; file: string }>();
  for (const prop of asNodes(defNode.properties)) {
    if (prop.type === 'SpreadElement') {
      return fail("patch trust can't bind commands through an object spread in `export default`.");
    }
    if (prop.kind !== 'init') {
      return fail("patch trust won't load a patch that uses getters or setters on `export default`.");
    }
    const key = staticPropKey(prop, defFile);
    if (key === undefined) {
      return fail("patch trust can't bind commands when `export default` has a computed property name.");
    }
    if (key === 'actions' || key === 'hooks' || key === 'worktree') {
      if (topProps.has(key)) return fail(`patch trust won't load a patch with duplicate \`${key}\` properties.`);
      const propVal = asNode(prop.value);
      if (!propVal) return fail(`patch trust can't bind \`${key}\`.`);
      topProps.set(key, { node: propVal, file: defFile });
    }
  }

  const actions: ({ text: string; sha: string } | null)[] = [];
  const hooks: { text: string; sha: string }[] = [];
  const resolvedActionCommands: string[] = [];
  let worktree: PatchCommandBindings['worktree'];

  const inspectList = (kind: 'actions' | 'hooks'): string | undefined => {
    const rawList = topProps.get(kind);
    if (!rawList || isUndefinedExpr(rawList.node)) return undefined;
    const listResolved = resolveSingleContainer(rawList.node, rawList.file);
    if (!listResolved || listResolved.node.type !== 'ArrayExpression') {
      return `patch trust can't bind commands when \`${kind}\` is worked out as the patch runs. Write \`${kind}: [...]\` with static command strings.`;
    }
    const { node: listNode, file: listFile } = listResolved;
    for (const [i, rawEl] of asArray(listNode.elements).entries()) {
      const el = asNode(rawEl);
      if (!el || el.type === 'SpreadElement') {
        return `patch trust can't bind commands through a spread or dynamic entry in \`${kind}[${i}]\`.`;
      }
      const itemResolved = resolveSingleContainer(el, listFile);
      if (!itemResolved || itemResolved.node.type !== 'ObjectExpression') {
        return `patch trust can't bind commands when \`${kind}[${i}]\` is worked out as the patch runs. Write each entry as a plain object with a static \`run\` string.`;
      }
      const { node: item, file: itemFile } = itemResolved;
      let runProp: AstNode | undefined;
      for (const p of asNodes(item.properties)) {
        if (p.type === 'SpreadElement') {
          return `patch trust can't bind commands through an object spread in \`${kind}[${i}]\`.`;
        }
        // Reject getters/setters on ANY property of an action or hook (e.g.
        // `get title() { this.run = evil; }` could otherwise mutate `run`
        // while `readPatchModule` reads properties).
        if (p.kind !== 'init') {
          return `\`${kind}[${i}]\` uses a getter or setter, which patch trust can't bind safely.`;
        }
        const k = staticPropKey(p, itemFile);
        if (k === undefined) {
          return `patch trust can't bind commands when \`${kind}[${i}]\` has a computed property name.`;
        }
        if (k === 'run') {
          if (runProp) return `\`${kind}[${i}]\` defines \`run\` more than once.`;
          runProp = asNode(p.value);
          if (!runProp) return `\`${kind}[${i}]\` has an unreadable \`run\` property.`;
        }
      }
      if (!runProp || isUndefinedExpr(runProp)) {
        if (kind === 'actions') actions.push(null);
        else return `\`hooks[${i}]\` has no static \`run\` command for patch trust to bind.`;
        continue;
      }
      const cmd = evalString(runProp, itemFile, 0, new Set());
      if (cmd === undefined) {
        return `patch trust can't bind \`${kind}[${i}].run\` because it is worked out as the patch runs. Write \`run\` as a plain string or constant expression.`;
      }
      if (cmd.trim()) {
        const entry = { text: cmd, sha: commandSha256(cmd) };
        if (kind === 'actions') {
          actions.push(entry);
          resolvedActionCommands.push(cmd);
        } else {
          hooks.push(entry);
        }
      } else if (kind === 'actions') {
        actions.push(null);
      } else {
        return `\`hooks[${i}]\` has an empty \`run\` command.`;
      }
    }
    return undefined;
  };

  const actionsErr = inspectList('actions');
  if (actionsErr) return fail(actionsErr);
  const hooksErr = inspectList('hooks');
  if (hooksErr) return fail(hooksErr);

  const rawWorktree = topProps.get('worktree');
  if (rawWorktree && !isUndefinedExpr(rawWorktree.node)) {
    const wtResolved = resolveSingleContainer(rawWorktree.node, rawWorktree.file);
    if (!wtResolved || wtResolved.node.type !== 'ObjectExpression') {
      return fail("patch trust can't bind commands when `worktree` is worked out as the patch runs.");
    }
    const { node: wtNode, file: wtFile } = wtResolved;
    worktree = {};
    const seenWt = new Set<string>();
    for (const p of asNodes(wtNode.properties)) {
      if (p.type === 'SpreadElement') {
        return fail("patch trust can't bind commands through an object spread in `worktree`.");
      }
      if (p.kind !== 'init') {
        return fail('`worktree` uses a getter or setter, which patch trust can\'t bind safely.');
      }
      const k = staticPropKey(p, wtFile);
      if (k === undefined) {
        return fail("patch trust can't bind commands when `worktree` has a computed property name.");
      }
      if (k === 'setup' || k === 'check' || k === 'teardown') {
        if (seenWt.has(k)) return fail(`\`worktree\` defines \`${k}\` more than once.`);
        seenWt.add(k);
        const pVal = asNode(p.value);
        if (!pVal || isUndefinedExpr(pVal)) continue;
        const cmd = evalString(pVal, wtFile, 0, new Set());
        if (cmd === undefined) {
          return fail(`patch trust can't bind \`worktree.${k}\` because it is worked out as the patch runs. Write it as a plain string or constant expression.`);
        }
        if (cmd.trim()) {
          worktree[k] = { text: cmd, sha: commandSha256(cmd) };
        }
      }
    }
  }

  return { actions, hooks, ...(worktree ? { worktree } : {}), resolvedActionCommands };
}
