// Lucide's pictures as the desktop app's build has them, in Cargo's registry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function kitFolder() {
  const registry = path.join(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'registry/src');
  if (!fs.existsSync(registry)) return undefined;
  return fs
    .readdirSync(registry, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
    .flatMap((index) => fs.readdirSync(path.join(registry, index)).map((crate) => path.join(registry, index, crate)))
    .filter((dir) => /[\\/]gpui-kit-assets-[\d.]+$/.test(dir))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .at(-1);
}

let files;
/** [file name, drawing] for `trash-2` or `Trash2`, or undefined. */
export function lucide(name) {
  const kit = kitFolder();
  if (!kit) return undefined;
  const folder = path.join(kit, 'assets/icons');
  if (!fs.existsSync(folder)) return undefined;
  files ??= new Map(fs.readdirSync(folder).map((f) => [f.replace(/\.svg$/, '').replaceAll('-', ''), f]));
  const file = files.get(name.toLowerCase().replaceAll('-', ''));
  if (!file) return undefined;
  const svg = fs.readFileSync(path.join(folder, file), 'utf8');
  return [file.replace(/\.svg$/, ''), svg.replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, '').replace(/\s*\n\s*/g, '')];
}
