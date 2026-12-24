#!/usr/bin/env node
// Builds a mockup of Threadbear from HTML written with the kit's parts
// (README.md): one page with the app's font, colours, sizes and icons inside
// it, which show_options runs live.
//   node shared/mock-kit/mock.mjs new <file.html>
//   node shared/mock-kit/mock.mjs build <file.html>... [--out <folder>]
//   node shared/mock-kit/mock.mjs shot <built.html>...
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { lucide } from './icon-files.mjs';
import { colours, honeyPot, leftBar, ROOT, sizes, symbols } from './tokens.mjs';

const KIT = import.meta.dirname;
const read = (file) => fs.readFileSync(path.join(KIT, file), 'utf8');
const ICONS = JSON.parse(read('icons.json'));
const byName = new Map(Object.keys(ICONS).map((name) => [name.replaceAll('-', ''), name]));
const html = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** An icon by the name the Rust code uses ("checklist") or Lucide's ("list-checks"). */
export function icon(name, size = 16) {
  if (!(size > 0)) throw new Error(`An icon's size is a number of points, such as size="16" (${name}).`);
  const plain = (symbols()[name] ?? name).toLowerCase().replaceAll('-', '');
  const drawing = ICONS[byName.get(plain)] ?? lucide(plain)?.[1];
  if (!drawing) throw new Error(`No icon called "${name}". Use a name from https://lucide.dev/icons or one in desktop/gpui/src/icons.rs. One the app doesn't use yet also needs cargo fetch run once in desktop/.`);
  return `<svg class="tb-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${drawing}</svg>`;
}

// Usage's own icon, a little under half full.
function pot() {
  const { outline, inside } = honeyPot();
  return `<svg class="tb-icon" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><clipPath id="tb-honey"><rect x="0" y="16" width="24" height="8"/></clipPath><g clip-path="url(#tb-honey)" fill="rgba(217,164,65,.55)" stroke="none">${inside}</g>${outline}</svg>`;
}

const pairs = (list = '') => list.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split(':').map((part) => part.trim()));

/** The left bar as it is today, with `on` lit. `add` puts new buttons after the views. */
function bar({ on = 'Threads', counts, dots, add }) {
  const buttons = leftBar();
  buttons.splice(buttons.findIndex((b) => b.foot), 0, ...pairs(add).map(([label, symbol]) => ({ label, symbol, foot: false })));
  const count = Object.fromEntries(pairs(counts));
  const dotted = pairs(dots).map(([label]) => label);
  const unknown = [on, ...Object.keys(count), ...dotted].filter((name) => name !== 'none' && !buttons.some((b) => b.label === name));
  if (unknown.length) throw new Error(`The left bar has no ${unknown.join(' or ')}. It has ${buttons.map((b) => b.label).join(', ')}; add="Name:icon" adds one.`);
  const draw = (b) =>
    `<div class="tb-bar-button${b.label === on ? ' on' : ''}" data-pick><span>${b.label === 'Usage' ? pot() : icon(b.symbol)}${count[b.label] ? `<em>${html(count[b.label])}</em>` : ''}${dotted.includes(b.label) ? '<b></b>' : ''}</span>${html(b.label)}</div>`;
  const part = (foot) => buttons.filter((b) => b.foot === foot).map(draw).join('');
  return `<div class="tb-lights"><i></i><i></i><i></i></div><nav class="tb-bar">${part(false)}<div class="tb-bar-space"></div>${part(true)}</nav>`;
}

/** The main checkout, whose .stories/ holds the screenshots every worktree shares. */
function mainCheckout() {
  const found = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' });
  return found.status === 0 ? path.dirname(found.stdout.trim()) : ROOT;
}

function shot({ story }, theme) {
  const folder = path.join(mainCheckout(), '.stories/shots/desktop', theme);
  const file = path.join(folder, `${(story ?? '').replaceAll('/', '__')}.png`);
  if (!story || !fs.existsSync(file)) {
    const have = fs.existsSync(folder) ? fs.readdirSync(folder).map((f) => f.replace('.png', '').replace('__', '/')) : [];
    throw new Error(`No ${theme} screenshot for story="${story ?? ''}". ${have.length ? `There are: ${have.join(', ')}.` : 'Take them with: node scripts/stories/capture-desktop.mjs'}`);
  }
  const days = Math.floor((Date.now() - fs.statSync(file).mtimeMs) / 86_400_000);
  if (days > 7) console.warn(`The ${story} screenshot is ${days} days old, so the app may look different now. node scripts/stories/capture-desktop.mjs --story ${story} takes a new one.`);
  return `<div class="tb-shot"><img class="tb-shot-picture" alt="" src="data:image/png;base64,${fs.readFileSync(file).toString('base64')}">`;
}

const attributes = (text) => Object.fromEntries([...text.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)].map(([, name, a, b, c]) => [name, a ?? b ?? c ?? '']));

function tokenCss(theme) {
  const at = theme === 'light' ? 1 : 0;
  const lines = Object.entries(sizes()).map(([name, value]) => `--tb-${name}:${value}px`);
  for (const [name, both] of Object.entries(colours())) lines.push(`--tb-${name}:${both[at]}`);
  // Written in place in settings_window.rs (`segmented`) and mac_switch.rs.
  lines.push(`--tb-tab-on:${at ? 'rgba(0,0,0,.14)' : 'rgba(255,255,255,.14)'}`, `--tb-knob:${at ? '#fff' : '#e0e0e0'}`);
  return `:root{color-scheme:${theme};${lines.join(';')}}`;
}

function fontCss() {
  const face = (file, weight) => {
    const font = fs.readFileSync(path.join(ROOT, 'desktop/gpui/fonts/allo', file)).toString('base64');
    return `@font-face{font-family:Allo;font-weight:${weight};src:url(data:font/otf;base64,${font})}`;
  };
  return face('Allo-Regular.otf', 400) + face('Allo-Medium.otf', 500) + face('Allo-SemiBold.otf', 600);
}

/** The finished page for a mockup's source: one <tb-mock> with the parts inside. */
export function build(source) {
  const mock = source.match(/<tb-mock\b([^>]*)>([\s\S]*)<\/tb-mock>/);
  if (!mock) throw new Error('A mockup is one <tb-mock title="…" width="1280" height="800">…</tb-mock>.');
  const { title = 'Mockup', width = '1280', height = '800', theme = 'dark' } = attributes(mock[1]);
  for (const [name, value] of Object.entries({ width, height })) {
    if (!/^\d+$/.test(value) || value < 160 || value > 4096) throw new Error(`${name}="${value}" should be a whole number from 160 to 4096.`);
  }
  if (theme !== 'dark' && theme !== 'light') throw new Error(`theme="${theme}" should be dark or light.`);
  const inside = mock[2]
    .replace(/<tb-icon\b([^>]*?)\/?>(?:<\/tb-icon>)?/g, (_, a) => icon(attributes(a).name ?? '', Number(attributes(a).size ?? 16)))
    .replace(/<tb-bar\b([^>]*?)\/?>(?:<\/tb-bar>)?/g, (_, a) => bar(attributes(a)))
    .replace(/<tb-shot\b([^>]*)>/g, (_, a) => shot(attributes(a), theme))
    .replaceAll('</tb-shot>', '</div>');
  const left = inside.match(/<tb-[\w-]+/);
  if (left) throw new Error(`${left[0]}> isn't a tag of the kit: only tb-mock, tb-bar, tb-icon and tb-shot are. The rest are classes, class="tb-…".`);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${width}, height=${height}"><title>${html(title)}</title>
<style>${fontCss()}
${tokenCss(theme)}
${read('kit.css')}</style></head>
<body>${inside}<script>${read('kit.js')}</script></body></html>
`;
}

function chrome() {
  const found = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((file) => file && fs.existsSync(file));
  if (!found) throw new Error('No Chrome found. Set CHROME_PATH.');
  return found;
}

/** A PNG of a built page beside it, for the agent to look at. Never the thing to show. */
function picture(file) {
  const size = fs.readFileSync(file, 'utf8').match(/content="width=(\d+), height=(\d+)"/);
  if (!size) throw new Error(`${file} isn't a page this built.`);
  const out = `${file.replace(/\.html$/, '')}.check.png`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mock-'));
  const args = ['--headless=new', '--hide-scrollbars', '--no-first-run', '--force-device-scale-factor=2', `--user-data-dir=${profile}`, `--window-size=${size[1]},${size[2]}`, `--screenshot=${out}`, pathToFileURL(file).href];
  const [command, all] = process.platform === 'darwin' ? ['taskpolicy', ['-c', 'utility', chrome(), ...args]] : [chrome(), args];
  try {
    fs.rmSync(out, { force: true });
    const ran = spawnSync(command, all, { encoding: 'utf8', timeout: 60_000 });
    if (!fs.existsSync(out)) throw new Error(`Chrome made no picture: ${ran.stderr || ran.error}`);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
  return out;
}

function main([command, ...rest]) {
  const at = rest.indexOf('--out');
  const out = at < 0 ? undefined : rest.splice(at, 2)[1];
  const files = rest.map((file) => path.resolve(file));
  if (!files.length || (at >= 0 && !out)) command = undefined;
  if (command === 'new') {
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(path.join(KIT, 'example.html'), file, fs.constants.COPYFILE_EXCL);
      console.log(file);
    }
  } else if (command === 'build') {
    for (const file of files) {
      const folder = out ? path.resolve(out) : path.join(path.dirname(file), 'built');
      fs.mkdirSync(folder, { recursive: true });
      const built = path.join(folder, path.basename(file));
      if (built === file) throw new Error('--out is the folder the source is in, so the page would replace it.');
      const page = build(fs.readFileSync(file, 'utf8'));
      if (Buffer.byteLength(page) > 10 * 1024 * 1024) throw new Error(`${file} comes to over 10 MB, the most show_options takes.`);
      fs.writeFileSync(built, page);
      console.log(built);
    }
  } else if (command === 'shot') {
    for (const file of files) console.log(picture(file));
  } else {
    console.error('node shared/mock-kit/mock.mjs new <file.html> | build <file.html>... [--out <folder>] | shot <built.html>...');
    process.exitCode = 2;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
