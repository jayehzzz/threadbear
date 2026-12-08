// What a trusted repo's patch may load as it's imported (docs/protocol/
// trust.md, "What a patch may import"): files in its own `.threadbear`
// folder and Node's built-ins, nothing else.
//
// Trusting a repo trusts what's in its `.threadbear` folder, which nothing
// below Full access can write. Anything outside it (the repo's src/, its
// node_modules) any agent may change, so a patch that imported one would
// run that agent's code as you. patchHash refuses such a patch before it
// loads; this holds the same while Node loads it, for what a scan can't
// see (an import that names a link, a file swapped since, `import()` of a
// path built at run time).
//
// The patch is imported by a URL with `?tbp=<id>` on it (patchUrl), and
// every module it loads gets the same id, so this knows which `.threadbear`
// folder each import must stay inside. The id is made from the patch's
// hash and its folder, so Node loads a changed version afresh rather than
// reusing the old one, and two worktrees' copies of one version each keep
// to their own folder.
import fs from 'node:fs';
import path from 'node:path';
import { isBuiltin, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realPathSync } from './platform.ts';
import { digestOf } from './trusted-fs.ts';

type GraphEntry = { dir: string; digests?: Record<string, string> };
const graphs = new Map<string, GraphEntry>();
let installed = false;

function graphOf(url: string): string | undefined {
  const q = url.indexOf('?');
  if (q < 0) return undefined;
  return new URLSearchParams(url.slice(q + 1).split('#')[0]).get('tbp') ?? undefined;
}

function plainPath(url: string): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  return fileURLToPath(u);
}

function inside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// Why `file` (real path) can't be loaded as part of a patch in `dir`.
function refused(file: string, dir: string): string | undefined {
  if (!inside(file, dir)) return `it's outside ${dir}, and a patch may import only files in its .threadbear folder and Node's built-ins`;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return "it isn't a file";
    if (st.nlink > 1) return 'it has another name somewhere (a hard link), which anything may change';
  } catch {
    return "it isn't there";
  }
  return undefined;
}

// The URL to import `file` by, a patch in the `.threadbear` folder `dir`
// (real path, patchFolderOf), at version `hash`. When `digests` is given,
// every loaded module's raw bytes must match its checked SHA-256 (Worktrees F4).
export function patchUrl(file: string, dir: string, hash: string, digests?: Record<string, string>): string {
  install();
  // By version and folder: worktrees of one repo share versions, and each
  // must stay in its own folder. Include a digest marker so a digest-checked
  // load never collides with an un-digested call.
  const digestTag = digests ? `\0d:${digestOf('sha256', JSON.stringify(Object.entries(digests).sort(([a], [b]) => a.localeCompare(b))))}` : '';
  const id = digestOf('sha256', `${hash}\0${dir}${digestTag}`).slice(0, 40);
  graphs.set(id, { dir, ...(digests ? { digests } : {}) });
  const real = realPathSync(file);
  const why = refused(real, dir);
  if (why) throw new Error(`${file} can't be loaded: ${why}.`);
  return `${pathToFileURL(real).href}?tbp=${id}`;
}

function sourceBytes(source: unknown): Uint8Array | undefined {
  if (typeof source === 'string') return Buffer.from(source, 'utf8');
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  return undefined;
}

function install(): void {
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      const id = parent ? graphOf(parent) : undefined;
      if (!id) return nextResolve(specifier, context);
      const dir = graphs.get(id)?.dir;
      const from = plainPath(parent!);
      if (!dir) throw new Error(`${from} imports ${specifier}, and patch trust doesn't know its folder: not loaded.`);
      if (isBuiltin(specifier)) return nextResolve(specifier, context);
      const out = nextResolve(specifier, context);
      if (out.url.startsWith('node:')) return out;
      if (!out.url.startsWith('file:')) throw new Error(`${from} imports ${specifier}, which isn't a file in its .threadbear folder: not loaded.`);
      let real: string;
      try {
        real = realPathSync(plainPath(out.url));
      } catch {
        throw new Error(`${from} imports ${specifier}, which isn't there: not loaded.`);
      }
      const why = refused(real, dir);
      if (why) throw new Error(`${from} imports ${specifier}, and ${why}: not loaded.`);
      return { ...out, url: `${pathToFileURL(real).href}?tbp=${id}`, shortCircuit: true };
    },
    load(url, context, nextLoad) {
      const id = graphOf(url);
      if (!url.startsWith('file:') || !id) return nextLoad(url, context);
      const entry = graphs.get(id);
      const out = nextLoad(url, context);
      // CommonJS is loaded once per process, by its path, and its own
      // require() calls don't come through here with the folder's id.
      if (typeof out.format === 'string' && out.format.includes('commonjs')) {
        throw new Error(`${plainPath(url)} is CommonJS, which a patch can't load: make it an ES module (import and export, or .mjs).`);
      }
      if (entry?.digests) {
        const real = realPathSync(plainPath(url));
        const want = Object.prototype.hasOwnProperty.call(entry.digests, real) ? entry.digests[real] : undefined;
        if (!want) throw new Error(`${real} wasn't in the checked patch files: not loaded.`);
        const raw = sourceBytes(out.source);
        if (!raw || digestOf('sha256', raw) !== want) {
          throw new Error(`${real} changed after patch trust checked it: not loaded.`);
        }
      }
      return out;
    },
  });
}
