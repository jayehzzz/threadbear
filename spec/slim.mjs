// Writes a copy of a Quint file holding only one main module and the modules it
// imports, to stdout. Quint's JSON for Apalache carries every module of the file
// whatever --main says, so a file with many instances can pass Apalache's 20 MB
// limit; checking a slimmed copy keeps each check small.
//
//   node slim.mjs <file.qnt> <main>
//
// A module runs from a line starting `module ` to the next one (or the end).
import fs from 'node:fs';

const [file, main] = process.argv.slice(2);
if (!file || !main) {
  console.error('usage: node slim.mjs <file.qnt> <main>');
  process.exit(2);
}
const lines = fs.readFileSync(file, 'utf8').split('\n');
const header = [];
const modules = new Map();
let current;
for (const line of lines) {
  const m = /^module\s+([A-Za-z_]\w*)/.exec(line);
  if (m) {
    current = { name: m[1], lines: [] };
    modules.set(current.name, current);
  }
  (current ? current.lines : header).push(line);
}
if (!modules.has(main)) {
  console.error(`no module ${main} in ${file}`);
  process.exit(2);
}
const keep = new Set();
const visit = (name) => {
  if (keep.has(name) || !modules.has(name)) return;
  keep.add(name);
  for (const [, dep] of modules.get(name).lines.join('\n').matchAll(/\bimport\s+([A-Za-z_]\w*)/g)) visit(dep);
};
visit(main);
// The comments after a module's closing brace introduce the next module, and
// Quint refuses a comment after the last module: dropped.
const trimmed = (ls) => {
  const out = [...ls];
  while (out.length && /^\s*(\/\/.*|\/\*.*|\*.*)?$/.test(out[out.length - 1])) out.pop();
  return out;
};
const out = [...header];
for (const [name, mod] of modules) if (keep.has(name)) out.push(...trimmed(mod.lines), '');
process.stdout.write(out.join('\n'));
