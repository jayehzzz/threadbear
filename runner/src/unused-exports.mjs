#!/usr/bin/env node
// Fails when an export is no longer imported anywhere, so dead code and old
// APIs don't sit around for agents to copy. Mike asked for it on 8 Dec 2026,
// after an audit of the repo against Lauren Tan's list of what keeps a
// codebase workable for agents ("dead code and unused-export detection",
// https://x.com/poteto/status/2130046873268334977).
//
//   node scripts/unused-exports.mjs           check
//   node scripts/unused-exports.mjs --list    every finding, the listed and
//                                             the only-tests ones too
//   node scripts/unused-exports.mjs --update  rewrite unused-exports-allow.txt
//
// It reads every code file in the repo in one pass (a second or two, with
// runner/'s oxc-parser) and builds who imports what from the syntax alone,
// every time. Not an ESLint rule and not knip: a landing lints only the files
// it changed, and the export that just lost its last importer is in a file
// the change never touched. It was checked against knip 6.53 once, on the day
// it came in, and takes knip's side where the two differed (the type in a
// used export's signature, and the names read off an import(), below).
//
// Whose exports are held to it: CHECKED, below. Who counts as a user: every
// code file in the repo (scripts/, mock-runner/, runner/test, the patches,
// the vite configs and the rest), so no folder that uses these can be missed.
//
// An export only test files import passes, and is counted apart ("only tests
// use"): tests here reach internals on purpose, and failing those would turn
// most of them into a rewrite. The check fails only for an export nothing at
// all imports.
//
// What counts as a use:
// - an import of the name, type-only or not, and `export { a } from './x'`,
//   which uses x's `a` and is itself an export that needs a user
// - everything in the file, where the syntax can't tell which names: `import
//   * as ns`, `export * from`, `import()`, `typeof import()` and `require()`
//   of a plain string, in code, in types and in JSDoc (listLoads has the
//   whole list, and the two ways the runner's tests load a file by a path
//   they work out)
// - for a type, being named in the signature of a function, class or const
//   of the same file that is itself used: whoever imports the function is
//   handed its options type with it
//
// Used without an import, so never reported:
// - Convex functions (an export of a file in a convex/ folder whose value
//   comes from query, mutation, action, their internal forms, httpAction or a
//   builder named like them): the Rust, Swift and Kotlin clients call them by
//   string, and the TypeScript ones through `api` and `internal`. The
//   generated api imports every Convex file whole, so _generated/ is not a
//   user: a helper beside the functions still needs a real import.
// - the default export of a file Convex or a tool loads by its name
//   (schema.ts, http.ts, crons.ts, convex.config.ts, auth.config.ts, any
//   *.config.* and cucumber.mjs)
// - every export of a file a package.json names (bin, main, module, types,
//   exports) or an HTML page loads with <script src>
// What it can't see is a name read some other way (main.ts's
// REPORTS_LISTENING, which a launcher installed before 27 Oct 2026 reads off
// whichever release it starts): that one goes on the list below with its
// reason.
//
// unused-exports-allow.txt beside this script lists the findings from the
// day the check came in, which pass (the way desktop/scripts/structure.mjs
// does with structure-allow.txt). A line whose export has since gone or
// found a user never fails, as removing dead code must never break a
// landing; --update prunes those, and keeps the reason after a `#`.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const ALLOW_FILE = 'scripts/unused-exports-allow.txt';

// The folders whose exports must have a user: the runner, its evals, the
// relay, the Convex functions, the website and the desktop specs' steps and
// tools. shared/ has no modules, and scripts/, site/ and mock-runner/ are
// scripts with next to no exports: they only count as users.
const CHECKED = ['runner/src/', 'runner/evals/', 'relay/', 'convex/', 'web/src/', 'features/'];
const MODULE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts'];
// Never read: packages, build output, generated code, and any dot folder but
// the two that hold code of ours. The main checkout's .claude/ holds other
// threads' whole worktrees, whose files would each count as a user.
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'build', '_generated']);
const DOT_DIRS = new Set(['.threadbear', '.github']);
// A user that is a test: its import alone doesn't make an export used by the
// product. features/ is the desktop app's spec suite.
const TEST_FILE = /(^|\/)(test|e2e)\/|\.test\.[cm]?[jt]sx?$|^features\//;
const CONVEX_BUILDER = /^(query|mutation|action|httpAction)$|(Query|Mutation|Action)$/;
const CONVEX_DEFAULTS = /^(schema|http|crons|convex\.config|auth\.config)\.[cm]?[jt]s$/;
const TOOL_DEFAULTS = /\.config\.[cm]?[jt]s$|^cucumber\.[cm]?js$/;

const isChecked = (file) => CHECKED.some((dir) => file.startsWith(dir)) && MODULE.test(file) && !file.endsWith('.d.ts');
const isConvexFile = (file) => /(^|\/)convex\//.test(file);

/** oxc-parser is one of runner/'s packages, not the root's. */
function getParser() {
  try {
    return createRequire(import.meta.url)('oxc-parser').parseSync;
  } catch (e) {
    throw new Error(`oxc-parser isn't installed (cd runner && npm ci): ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

/** How Node would read the file, as runner/src/module-scan.ts tells the parser. */
function sourceTypeOf(file) {
  const ext = path.extname(file);
  return ext === '.cjs' || ext === '.cts' ? 'commonjs' : ext === '.mjs' || ext === '.mts' ? 'module' : 'unambiguous';
}
/** The name the parser reads the file's language from: a bin/ command is JavaScript. */
const parseNameOf = (file) => (MODULE.test(file) ? file : `${file}.mjs`);

/** Every file under root this reads, as paths from root with forward slashes. */
function listFiles(root, tracked) {
  // Git supplies the same spelling the check host receives, even on Macs
  // where readdir returns decomposed Unicode.
  const readsFile = (dir, name) => MODULE.test(name) || name.endsWith('.html') || name === 'package.json' || (path.posix.basename(dir) === 'bin' && !name.includes('.'));
  const skipsDir = (name) => SKIP_DIRS.has(name) || (name.startsWith('.') && !DOT_DIRS.has(name));
  if (tracked) return [...tracked].filter((rel) => {
    const parts = rel.split('/');
    const name = parts.pop();
    return !parts.some(skipsDir) && readsFile(path.posix.dirname(rel), name);
  }).sort();
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipsDir(entry.name)) continue;
        walk(rel);
      } else if (entry.isFile() && readsFile(dir, entry.name)) {
        out.push(rel);
      }
    }
  };
  walk('');
  return out.sort();
}

/** Calls visit on every node of a syntax tree, a parent before its children. */
function walkTree(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walkTree(child, visit);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const key in node) {
    const value = node[key];
    if (value && typeof value === 'object') walkTree(value, visit);
  }
}

const literalOf = (node) => (node?.type === 'Literal' && typeof node.value === 'string' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined);

/**
 * The module paths an expression spells out: each plain string in it, and
 * the strings of each call joined as one path (path.join(here, '..', 'src',
 * 'images.ts')). A name is read through to the top-level const it names.
 */
function listSpelledPaths(expression, consts) {
  const out = [];
  walkTree(expression?.type === 'Identifier' ? consts.get(expression.name) : expression, (node) => {
    if (literalOf(node) !== undefined) out.push(literalOf(node));
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
    for (let i = 0; i < node.arguments.length; i++) {
      const run = [];
      while (i < node.arguments.length && literalOf(node.arguments[i]) !== undefined) run.push(literalOf(node.arguments[i++]));
      if (run.length > 1) out.push(run.join('/'));
    }
  });
  return out.filter((value) => MODULE.test(value) && !/^[a-z][a-z0-9+.-]*:|\s/i.test(value));
}

/**
 * What a file loads other than by an import statement, as [specifier, name]
 * from its own folder, the name null when the load reaches every export:
 * - import() and require() of a plain string. `const { a, b } = await
 *   import('./x.ts')` and `(await import('./x.ts')).a` use just those names.
 * - `typeof import('./x.ts')` in a type, and `import('./x.ts').A`, which
 *   uses just A.
 * - `import('./x.ts')` in a comment (JSDoc types in the .mjs scripts)
 * - a path handed to `new URL(..., import.meta.url)`
 *
 * And two loads no specifier shows, both from the runner's tests:
 * - `import()` of a path worked out as it runs, as in
 *   `import(pathToFileURL(path.join(ROOT, 'features/support/gpui.ts')).href)`:
 *   the paths spelled out inside it, taken from the file's own folder or any
 *   folder above it.
 * - runner/test/helpers/convex-memory.ts runs Convex files itself:
 *   `load('boxes')` is convex/boxes.ts, and with a second argument
 *   (`load('relay', RELAY)`) relay/convex/relay.ts.
 */
function listLoads(parsed, src, file) {
  const out = [];
  const loader = /convex-memory/.test(src);
  if (loader || /\bimport\s*\(|\brequire\s*\(|import\.meta\.url/.test(src)) {
    const up = path.posix.relative(path.posix.dirname(file), '') || '.';
    const consts = new Map();
    for (const statement of parsed.program.body) {
      if (statement.type === 'VariableDeclaration') for (const d of statement.declarations) if (d.id.type === 'Identifier' && d.init) consts.set(d.id.name, d.init);
    }
    // An import() whose names were read where it's used, below.
    const read = new Set();
    const awaited = (node) => {
      while (node?.type === 'ParenthesizedExpression' || node?.type === 'TSAsExpression' || node?.type === 'TSNonNullExpression') node = node.expression;
      const inner = node?.type === 'AwaitExpression' ? node.argument : undefined;
      return inner?.type === 'ImportExpression' && literalOf(inner.source) !== undefined ? inner : undefined;
    };
    walkTree(parsed.program, (node) => {
      if (node.type === 'TSImportType') {
        let left = node.qualifier;
        while (left?.type === 'TSQualifiedName') left = left.left;
        out.push([literalOf(node.source), left?.type === 'Identifier' ? left.name : null]);
      } else if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && awaited(node.init)) {
        const keys = node.id.properties.map((p) => (p.type === 'Property' && !p.computed && p.key.type === 'Identifier' ? p.key.name : undefined));
        if (keys.includes(undefined)) return;
        const loaded = awaited(node.init);
        read.add(loaded);
        for (const key of keys) out.push([literalOf(loaded.source), key]);
      } else if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier' && awaited(node.object)) {
        const loaded = awaited(node.object);
        read.add(loaded);
        out.push([literalOf(loaded.source), node.property.name]);
      } else if (node.type === 'ImportExpression') {
        if (read.has(node)) return;
        if (literalOf(node.source) !== undefined) out.push([literalOf(node.source), null]);
        else {
          for (const spelled of listSpelledPaths(node.source, consts)) {
            for (let dir = '.'; ; dir = dir === '.' ? '..' : `${dir}/..`) {
              out.push([`${dir}/${spelled}`, null]);
              if (path.posix.normalize(dir) === path.posix.normalize(up)) break;
            }
          }
        }
      } else if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference.type === 'TSExternalModuleReference') out.push([literalOf(node.moduleReference.expression), null]);
      else if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'URL' && node.arguments.length === 2) {
        const spec = literalOf(node.arguments[0]);
        if (spec && MODULE.test(spec)) out.push([/^\.{1,2}\//.test(spec) ? spec : `./${spec}`, null]);
      } else if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
        const first = literalOf(node.arguments[0]);
        if (node.callee.name === 'require') out.push([first, null]);
        if (loader && node.callee.name === 'load' && first !== undefined) {
          for (const folder of node.arguments.length > 1 ? ['convex', 'relay/convex'] : ['convex']) out.push([`${up}/${folder}/${first}.ts`, null]);
        }
      }
    });
  }
  for (const comment of parsed.comments) {
    for (const m of comment.value.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push([m[1], null]);
  }
  return out.filter(([spec]) => typeof spec === 'string');
}

/** The top-level names of a Convex file whose value a function builder made. */
function listConvexFunctions(program) {
  const out = [];
  const isBuilt = (init) => {
    if (init?.type !== 'CallExpression') return false;
    const callee = init.callee;
    const name = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : '';
    return CONVEX_BUILDER.test(name);
  };
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type !== 'VariableDeclaration') continue;
    for (const d of declaration.declarations) if (d.id.type === 'Identifier' && isBuilt(d.init)) out.push(d.id.name);
  }
  return out;
}

/** The parts of a declaration that are its shape to an importer, not its body. */
function listSignatureParts(declaration) {
  const ofFunction = (fn) => [fn.typeParameters, fn.params, fn.returnType];
  switch (declaration?.type) {
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return ofFunction(declaration);
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return [declaration.typeAnnotation];
    case 'ObjectExpression':
      // An exported object of methods (the runner's mixins).
      return declaration.properties.flatMap((property) => (property.type === 'Property' ? listSignatureParts(property.value) : []));
    case 'ClassDeclaration':
    case 'ClassExpression':
      return [
        declaration.typeParameters,
        declaration.superTypeArguments,
        declaration.implements,
        ...declaration.body.body.flatMap((member) => (member.type === 'MethodDefinition' ? ofFunction(member.value) : [member.typeAnnotation])),
      ];
    default:
      return [];
  }
}

/**
 * How a file uses its own names.
 * `counts`: how often each is used as a name, its declaration and every
 * reference, but not a property, a key or an export list's entry spelled the
 * same: a name seen once is only declared.
 * `shown`: for each name, the functions, classes and consts declared at the
 * top whose signature names it as a type (a parameter's, what it returns, a
 * class's field), not counting their bodies.
 */
function readNames(program) {
  const counts = new Map();
  const shown = new Map();
  const skipped = new Set();
  const skip = (node) => node && skipped.add(node);
  const show = (holder, parts) => {
    walkTree(parts, (node) => {
      let named = node.type === 'TSTypeReference' ? node.typeName : node.type === 'TSTypeQuery' ? node.exprName : node.type === 'TSClassImplements' ? node.expression : undefined;
      while (named?.type === 'TSQualifiedName') named = named.left;
      if (named?.type !== 'Identifier' || named.name === holder) return;
      if (!shown.has(named.name)) shown.set(named.name, new Set());
      shown.get(named.name).add(holder);
    });
  };
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration' ? statement.declaration : statement;
    if (declaration?.type === 'VariableDeclaration') {
      for (const d of declaration.declarations) if (d.id.type === 'Identifier') show(d.id.name, [d.id.typeAnnotation, ...listSignatureParts(d.init)]);
    } else if (declaration?.id?.type === 'Identifier') show(declaration.id.name, listSignatureParts(declaration));
  }
  walkTree(program, (node) => {
    switch (node.type) {
      case 'MemberExpression':
      case 'Property':
      case 'PropertyDefinition':
      case 'MethodDefinition':
      case 'AccessorProperty':
      case 'TSPropertySignature':
      case 'TSMethodSignature':
        // `{ a }` is both a key and a use of `a`: its value is counted.
        if (!node.computed) skip(node.type === 'MemberExpression' ? node.property : node.key);
        break;
      case 'TSEnumMember':
        skip(node.id);
        break;
      case 'TSQualifiedName':
        skip(node.right);
        break;
      case 'ImportSpecifier':
        skip(node.imported);
        break;
      case 'ExportSpecifier':
        skip(node.local);
        skip(node.exported);
        break;
      case 'LabeledStatement':
      case 'BreakStatement':
      case 'ContinueStatement':
        skip(node.label);
        break;
      case 'JSXAttribute':
        skip(node.name);
        break;
      case 'JSXMemberExpression':
        skip(node.property);
        break;
      case 'Identifier':
      case 'JSXIdentifier':
        if (!skipped.has(node)) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);
        break;
      default:
    }
  });
  return { counts, shown };
}

/** The file a relative specifier names, or null (a package, or no such file). */
function findTarget(from, spec, files) {
  if (!/^\.{1,2}(\/|$)/.test(spec)) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec.replace(/[?#].*$/, '')));
  if (base.startsWith('..')) return null;
  const tries = [base, ...EXTENSIONS.map((ext) => base + ext)];
  // TypeScript's way of naming a .ts file by the .js it would become.
  const js = /^(.*)\.([cm]?)js(x?)$/.exec(base);
  if (js) tries.push(`${js[1]}.${js[2]}ts${js[3]}`);
  for (const ext of EXTENSIONS) tries.push(`${base}/index${ext}`);
  return tries.find((file) => files.has(file) && MODULE.test(file)) ?? null;
}

/** The files a package.json names as what it runs or hands out. */
function listPackageEntries(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const out = [];
  const add = (value) => {
    if (typeof value === 'string') out.push(value);
    else if (value && typeof value === 'object') for (const inner of Object.values(value)) add(inner);
  };
  for (const key of ['bin', 'main', 'module', 'types', 'exports']) add(json?.[key]);
  return out.map((entry) => (entry.startsWith('.') ? entry : `./${entry}`));
}

/** The scripts an HTML page loads, as specifiers from its folder (vite's root). */
function listPageScripts(text) {
  const out = [];
  for (const m of text.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
    if (!/^[a-z][a-z0-9+.-]*:|^\/\//i.test(m[1])) out.push(m[1].startsWith('/') ? `.${m[1]}` : m[1].startsWith('.') ? m[1] : `./${m[1]}`);
  }
  return out;
}

/**
 * Reads every code file under root and returns the exports of the checked
 * folders that nothing imports (`unused`), and those only test files import
 * (`testOnly`). Each is { file, name, line, ownUse }: ownUse says the file
 * itself still uses the name, so only the `export` is dead. Throws on a
 * checked file that doesn't parse; one anywhere else is named in `unread`.
 */
export function scanExports(root, tracked) {
  const parseSync = getParser();
  const all = listFiles(root, tracked);
  const files = new Set(all);
  // file -> { whole: by, names: Map(name -> by) }, by being who uses it: 1 a
  // test, 2 anything else, 3 both.
  const uses = new Map();
  const use = (from, spec, name) => {
    const target = findTarget(from, spec, files);
    if (!target || target === from) return;
    let entry = uses.get(target);
    if (!entry) uses.set(target, (entry = { whole: 0, names: new Map() }));
    const by = TEST_FILE.test(from) && !TEST_FILE.test(target) ? 1 : 2;
    if (name === null) entry.whole |= by;
    else entry.names.set(name, (entry.names.get(name) ?? 0) | by);
  };
  const exported = new Map();
  const entryFiles = new Set();
  const unread = [];

  for (const file of all) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    if (file.endsWith('.html') || file.endsWith('package.json')) {
      const entries = file.endsWith('.html') ? listPageScripts(src) : listPackageEntries(src);
      for (const spec of entries) {
        const target = findTarget(file, spec, files);
        if (target) entryFiles.add(target);
      }
      continue;
    }
    // A command with no extension (runner/bin/tb) is a module when Node runs it.
    if (!MODULE.test(file) && !/^#!.*\bnode\b/.test(src)) continue;
    const parsed = parseSync(parseNameOf(file), src, { sourceType: sourceTypeOf(file) });
    if (parsed.errors.length) {
      const at = parsed.errors[0].labels?.[0]?.start ?? 0;
      const where = `${file}:${src.slice(0, at).split('\n').length} doesn't parse (${parsed.errors[0].message})`;
      // A page's script or a template outside the checked folders is not
      // this check's to fail: it's noted, and read as importing nothing.
      if (!isChecked(file)) {
        unread.push(where);
        continue;
      }
      throw new Error(`${where}, so its imports and exports can't be read`);
    }
    for (const statement of parsed.module.staticImports) {
      const spec = statement.moduleRequest.value;
      // `import './x'` runs the file and names nothing.
      for (const e of statement.entries) use(file, spec, e.importName.kind === 'Name' ? e.importName.name : e.importName.kind === 'Default' ? 'default' : null);
    }
    for (const [spec, name] of listLoads(parsed, src, file)) use(file, spec, name);
    const own = [];
    for (const statement of parsed.module.staticExports) {
      for (const e of statement.entries) {
        if (e.moduleRequest) use(file, e.moduleRequest.value, e.importName.kind === 'Name' ? e.importName.name : e.importName.kind === 'Default' ? 'default' : null);
        const name = e.exportName.kind === 'Name' ? e.exportName.name : e.exportName.kind === 'Default' ? 'default' : null;
        if (name !== null) own.push({ name, local: e.localName.kind === 'Name' ? e.localName.name : null, start: e.start });
      }
    }
    if (isChecked(file) && own.length) exported.set(file, { own, src, convex: isConvexFile(file) ? new Set(listConvexFunctions(parsed.program)) : null });
  }

  const unused = [];
  const testOnly = [];
  for (const [file, { own, src, convex }] of exported) {
    if (entryFiles.has(file)) continue;
    const used = uses.get(file) ?? { whole: 0, names: new Map() };
    const base = path.posix.basename(file);
    const usedBy = (name) => used.whole | (used.names.get(name) ?? 0);
    const isCalledByName = (o) => (convex !== null && o.local !== null && convex.has(o.local)) || (o.name === 'default' && (TOOL_DEFAULTS.test(base) || (convex !== null && CONVEX_DEFAULTS.test(base))));
    // A type and a value exported under one name are one export.
    const left = own.filter((o, i) => usedBy(o.name) < 2 && !isCalledByName(o) && own.findIndex((other) => other.name === o.name) === i);
    if (left.length === 0) continue;
    const names = readNames(parseSync(file, src, { sourceType: sourceTypeOf(file) }).program);
    const alive = new Set(own.filter((o) => o.local !== null && (usedBy(o.name) > 0 || isCalledByName(o))).map((o) => o.local));
    for (const { name, local, start } of left) {
      const finding = { file, name, line: src.slice(0, start).split('\n').length, ownUse: false };
      if (usedBy(name) === 1) {
        testOnly.push(finding);
        continue;
      }
      if (local !== null) {
        // A type in the signature of an export that is used goes wherever
        // that export goes: whoever imports the function is handed its
        // options type with it. knip passes these too.
        if ([...(names.shown.get(local) ?? [])].some((holder) => alive.has(holder))) continue;
        // Its other exported names keep the declaration alive too.
        const others = own.filter((o) => o.local === local && o.name !== name).length;
        finding.ownUse = (names.counts.get(local) ?? 0) + others > 1;
      }
      unused.push(finding);
    }
  }
  const order = (a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || (a.name < b.name ? -1 : 1));
  return { unused: unused.sort(order), testOnly: testOnly.sort(order), unread };
}

/** The allow list as `file:name` -> the reason after its `#` ('' with none). */
export function parseAllowList(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const hash = line.indexOf('#');
    const key = (hash < 0 ? line : line.slice(0, hash)).trim();
    if (key) out.set(key, hash < 0 ? '' : line.slice(hash + 1).trim());
  }
  return out;
}

const HEADER = `# Exports nothing imports that stay exported all the same, each with why
# after a \`#\` on its line. These pass; one not listed fails. (The 786 found
# the day scripts/unused-exports.mjs came in, 8 Dec 2026, were cleared on
# 10 Dec: what's here is here on purpose.)
# A line whose export has gone or found a user never fails a check:
#   node scripts/unused-exports.mjs --update
# rewrites this file from what's found now (and keeps each line's reason).
`;

function formatAllowList(unused, reasons) {
  const lines = [...new Set(unused.map((f) => `${f.file}:${f.name}`))].sort();
  return HEADER + lines.map((key) => (reasons.get(key) ? `${key}  # ${reasons.get(key)}` : key)).join('\n') + (lines.length ? '\n' : '');
}

const describeFix = (f) => (f.ownUse ? 'its own file still uses it: drop `export`' : 'nothing uses it: delete it');

export function checkUnusedExports(argv, tracked) {
  const rootAt = argv.indexOf('--root');
  const root = rootAt >= 0 ? path.resolve(argv[rootAt + 1] ?? '') : repo;
  const allowPath = path.join(root, ALLOW_FILE);
  let found;
  try {
    found = scanExports(root, tracked);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const { unused, testOnly } = found;
  for (const where of found.unread) console.log(`note  ${where}: read as importing nothing`);
  const allowed = parseAllowList((!tracked || tracked.has(ALLOW_FILE)) && fs.lstatSync(allowPath, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(allowPath, 'utf8') : '');
  if (argv.includes('--update')) {
    fs.mkdirSync(path.dirname(allowPath), { recursive: true });
    fs.writeFileSync(allowPath, formatAllowList(unused, allowed));
    console.log(`wrote ${ALLOW_FILE}: ${unused.length} exports nothing imports`);
    return 0;
  }
  const keys = new Set(unused.map((f) => `${f.file}:${f.name}`));
  const added = unused.filter((f) => !allowed.has(`${f.file}:${f.name}`));
  const stale = [...allowed.keys()].filter((key) => !keys.has(key));
  console.log(`unused exports: ${unused.length} nothing imports (${unused.length - added.length} listed in ${path.basename(ALLOW_FILE)}), ${testOnly.length} only tests use (allowed)`);
  if (argv.includes('--list')) {
    for (const f of unused) console.log(`${allowed.has(`${f.file}:${f.name}`) ? 'listed' : 'new   '}  ${f.file}:${f.line}  ${f.name}  (${describeFix(f)})`);
    for (const f of testOnly) console.log(`tests   ${f.file}:${f.line}  ${f.name}`);
  }
  if (stale.length) console.log(`note  ${stale.length} line${stale.length === 1 ? '' : 's'} in ${path.basename(ALLOW_FILE)} no longer match${stale.length === 1 ? 'es' : ''} a finding (node scripts/unused-exports.mjs --update prunes them)`);
  if (added.length === 0) {
    console.log('No new unused exports.');
    return 0;
  }
  console.log(`\n${added.length} export${added.length === 1 ? '' : 's'} nothing imports:`);
  for (const f of added) console.log(`  ${f.file}:${f.line}  ${f.name}  (${describeFix(f)})`);
  console.log(
    '\nNo file in the repo imports these, so they are dead code or an old API left' +
      '\nfor the next agent to copy. Fix the cause:' +
      '\n- Nothing uses it: delete it, and whatever only it used.' +
      '\n- Its own file still uses it: drop `export`.' +
      '\n- You just removed its last importer: it goes with that change.' +
      '\nOne that has to stay (something calls it by a name this can\'t see):' +
      '\nnode scripts/unused-exports.mjs --update, then say why after a `#` on its' +
      `\nline in ${ALLOW_FILE}.`,
  );
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  // A local worktree can contain ignored imports or build output missing
  // from the check host. Only descend into folders in the committed tree.
  const args = process.argv.slice(2);
  let tracked;
  if (args.includes('--tracked')) {
    const { untrustedGitRunSync } = await import('./safe-git.ts');
    const tree = untrustedGitRunSync(process.cwd(), ['ls-tree', '-r', '-z', 'HEAD']);
    if (!tree.ok) throw Error(`Couldn't list files to check: ${tree.stderr}`);
    tracked = new Set();
    for (const row of tree.stdout.split('\0')) {
      if (/^100(?:644|755) blob /.test(row)) tracked.add(row.slice(row.indexOf('\t') + 1));
    }
  }
  process.exitCode = checkUnusedExports(args, tracked);
}
