// What a plugin adds that you can see, read as data (docs/protocol/plugins.md):
// its `ui.json`, what each contribution is, and the list of what it can
// reach. Nothing here runs any of the plugin.
//
// The list is what a Limited plugin is approved by, so everything in the file
// that could do something ends up on it, whole: a command's words, a prompt
// button's message, a page. `newReach` is the whole update rule: a version is
// let in by itself only when it's empty.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpath, repoTop } from './module-scan.ts';
import { isLocalPath } from './platform.ts';
import type { Hook } from './protocol.ts';
import { eitherOf, shellWord } from './plugin-words.ts';

export const PLUGIN_NAMESPACE = 'app.mikecann.threadbear';
export const PLUGIN_API = 1;

const MAX_UI_BYTES = 256 * 1024;
const MAX_SCRIPT_BYTES = 512 * 1024;
const MAX_CONTRIBUTIONS = 50;
const MAX_COMMANDS = 30;
const MAX_WORDS = 60;
const MAX_WORD_CHARS = 4000;
const MAX_PROMPT_CHARS = 8000;
const MIN_CACHE_MS = 5_000;
const MAX_CACHE_MS = 60 * 60_000;
const DEFAULT_CACHE_MS = 60_000;
const MAX_PICTURE_BYTES = 256 * 1024;
const MAX_PICTURE_SIDE = 1024;
/** A live panel is read by itself no more often than this. */
export const LIVE_MIN_MS = 20_000;

/** What a contribution's `needs` and `uses` can name, and a script's `features`. */
export const PLUGIN_FEATURES: readonly string[] = [
  'button', 'button.prompt', 'button.url', 'button.run', 'button.read',
  'panel.url', 'panel.read', 'panel.url.read', 'panel.url.port', 'picture', 'badge', 'summary', 'show', 'sections',
  'afterTurn', 'replaces',
  'reach.run', 'reach.git', 'reach.thread', 'reach.links',
];

const THREAD_FIELDS: Record<string, string> = {
  title: "See the thread's title",
  projects: 'See which of your projects the thread is in',
};
const PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const RUN_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const ICON_RE = /^[a-z0-9][a-z0-9.]{0,79}$/i;
// What `edited` can be made of. No spaces or quotes, so it can't end the
// sentence it's shown in and carry on as ours: `?` stands for a space.
const PATTERN_RE = /^[\p{L}\p{N}_@.+*?{},/()[\]-]{1,200}$/u;
// A patch's item, by the id it has in the app: `<patch>.<slug of its title>`.
const PATCH_ITEM_RE = /^[A-Za-z0-9][\w-]{0,79}\.[a-z0-9][a-z0-9-]{0,99}$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// Characters that hide, reorder or break up what the approval shows: C0 and
// C1 controls, zero-width, direction marks and overrides, line separators,
// tags, variation selectors past the emoji one, fillers. A tab and a line
// break are fine in a message, never in a command.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0e\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e0fff}]/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, 'gu');
// A stretch of nothing, which would push what comes after it out of sight on
// the sheet you approve. Fewer of the wide spaces make one (Japanese has a
// single one between words, which is fine), and a tab is drawn as four.
const GAP = /[^\S\n]{20}|(?:\t *){8}|[^\S \t\r\n]{5}|(?:[^\S\n]*\n){5}/u;

type ReachKind = 'run' | 'git' | 'thread' | 'links' | 'prompt' | 'open' | 'page' | 'press' | 'turn';
export type PluginReach = { key: string; kind: ReachKind; text: string; code?: string };

type PluginRead = { script: string; cacheMs: number; live: boolean };
export type PluginContribution = {
  id: string;
  kind: 'button' | 'panel' | 'afterTurn' | 'other';
  title: string;
  icon?: string;
  /** A PNG in the plugin, drawn in place of the icon. */
  picture?: string;
  note?: string;
  prompt?: string;
  url?: string;
  run?: string[];
  read?: PluginRead;
  /** afterTurn: only after a turn that changed a file one of these matches. */
  edited?: string[];
  /** afterTurn: when what it printed goes to the agent. */
  tell?: Hook['tell'];
  files?: string[];
  platform?: string[];
  /** What it takes over from a patch in the same place as the plugin, by id. */
  replaces?: string[];
  needs?: string[];
  /** Why this one does nothing here. */
  off?: string;
};

export type PluginUi = {
  /** Why none of it works: nothing below is used then. */
  problem?: string;
  contributions: PluginContribution[];
  run: Record<string, string[]>;
  git: boolean;
  thread: string[];
  links: string[];
  reach: PluginReach[];
};

const EMPTY = (problem: string): PluginUi => ({ problem, contributions: [], run: {}, git: false, thread: [], links: [], reach: [] });

class BadPluginUi extends Error {}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** One line of a plugin's own words, as shown: no hidden characters, cut to `max`. */
export function shownLine(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(HIDDEN_ALL, '').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : undefined;
}

/** What a panel's script is called: it's how the runner knows which of a plugin's files to keep as they're hashed. */
export const SCRIPT_RE = /\.m?js$/;

const SHELLS = /^(?:ba|z|da|k|mk|c|tc|fi)?sh$|^(?:cmd|powershell|pwsh)$/i;
const TAKES_CODE: [RegExp, RegExp][] = [
  [SHELLS, /^(?:-[a-z]*c[a-z]*|\/c|\/k|-(?:enc|encodedcommand|command))$/i],
  [/^(?:node|nodejs|bun|deno|tsx)$/i, /^(?:-p?e|-p|--eval|--print|eval)(?:=|$)|(?:^|=)data:(?:text|application)\/(?:java|ecma|type)script/],
  [/^(?:python|pypy)[\d.]*$/i, /^-[a-z]*c/i],
  [/^(?:perl|ruby|osascript|lua|Rscript)[\d.]*$/i, /^-[a-z]*e/i],
  [/^php[\d.]*$/i, /^-r/],
  // A program of its own on a Mac, that runs the shell's own commands.
  [/^(?:command|builtin)$/i, /^(?:eval|source|\.)$/],
];
/**
 * The program a command hands code to in its own words (`sh -c "..."`), even
 * through another (`env`, `nice`). Only its own flags count: those after its
 * script are the script's (`node serve.js -p 3000`).
 */
function inlineCode(words: string[]): string | undefined {
  for (const [i, w] of words.entries()) {
    const name = w.split(/[\\/]/).at(-1)!.replace(/\.exe$/i, '');
    const flag = TAKES_CODE.find(([program]) => program.test(name))?.[1];
    if (!flag) continue;
    for (let j = i + 1; j < words.length; j++) {
      if (flag.test(words[j]!)) return name;
      // The script, unless it could be what the flag before it takes.
      if (!/^(?:-|\/[a-z]$)/i.test(words[j]!) && !/^-[^=]*$/.test(words[j - 1]!)) break;
    }
  }
  return undefined;
}

// A command as an array of words. Kept exactly, so anything that couldn't be
// shown as it is refuses the command rather than changing it.
function readWords(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || !v.length) throw new BadPluginUi(`${what} is a list of words, like ["npm", "run", "stats"]`);
  if (v.length > MAX_WORDS) throw new BadPluginUi(`${what} has over ${MAX_WORDS} words`);
  const words: string[] = [];
  for (const w of v) {
    if (typeof w !== 'string') throw new BadPluginUi(`${what} has a word that isn't text`);
    if (w.length > MAX_WORD_CHARS) throw new BadPluginUi(`${what} has a word over ${MAX_WORD_CHARS} characters`);
    if (HIDDEN.test(w) || /[\t\r\n]/.test(w)) throw new BadPluginUi(`${what} has hidden characters or line breaks in it`);
    if (GAP.test(w)) throw new BadPluginUi(`${what} has a long gap in it, which could hide the rest of it`);
    if (/\$\{PLUGIN_(?:ROOT|DATA)\}/.test(w)) throw new BadPluginUi(`${what} runs one of the plugin's own files, which isn't supported yet`);
    words.push(w);
  }
  if (!words[0]!.trim() || words[0]!.startsWith('-')) throw new BadPluginUi(`${what} starts with no program`);
  const inline = inlineCode(words);
  if (inline) throw new BadPluginUi(`${what} gives ${inline} code to run, which can't be checked for the plugin's own files. Put it in a script in the project and run that`);
  return words;
}

/** Whether its port is for its read to say. Only ever this computer's: any other host is written out. */
const PORT_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1):\{port\}(?=[/?#]|$)/i;

/** The page a button or panel opens: http or https, shown whole. */
function readPage(v: unknown, what: string, plain: boolean): string {
  if (typeof v !== 'string' || v.length > 2000 || HIDDEN.test(v) || /\s/.test(v)) throw new BadPluginUi(`${what} needs a page's address`);
  // `{threadId}` is filled in with the thread's id, and stays as written here.
  const probe = plain ? v : v.replace(PORT_RE, (m) => m.replace('{port}', '1')).replaceAll('{threadId}', 'x');
  if (!plain && probe.includes('{port}')) throw new BadPluginUi(`${what} can have {port} only as the port of localhost`);
  let u: URL;
  try {
    u = new URL(probe);
  } catch {
    throw new BadPluginUi(`${what} needs a page's address`);
  }
  // Written out in full, as a browser also takes `https:/x` and `https:\\x`:
  // then where the host ends is where it looks to end.
  if (!/^https?:\/\/[^/?#]/i.test(v) || v.includes('\\') || !u.hostname || u.username || u.password) throw new BadPluginUi(`${what} needs an http or https page`);
  if (!plain && v.split('/')[2]!.split(/[?#]/)[0]!.includes('{threadId}')) throw new BadPluginUi(`${what} can't have {threadId} in its host`);
  return v;
}

/** Whether a panel's page has a port its read is to say. */
export const portIsRead = (url: string) => PORT_RE.test(url);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Its size is in the first chunk, which every PNG starts with.
function readPicture(v: unknown, what: string, readFile: (rel: string) => { bytes: Buffer } | { error: string }): string {
  if (typeof v !== 'string' || !/\.png$/i.test(v)) throw new BadPluginUi(`${what}'s picture is a .png in the plugin`);
  const file = readFile(v);
  if ('error' in file) throw new BadPluginUi(`${what}'s picture ${file.error}`);
  const { bytes } = file;
  if (bytes.length > MAX_PICTURE_BYTES) throw new BadPluginUi(`${what}'s picture is over ${MAX_PICTURE_BYTES / 1024} KB`);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG) || bytes.toString('latin1', 12, 16) !== 'IHDR') throw new BadPluginUi(`${what}'s picture isn't a PNG`);
  const [w, h] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (!w || !h || w > MAX_PICTURE_SIDE || h > MAX_PICTURE_SIDE) throw new BadPluginUi(`${what}'s picture is over ${MAX_PICTURE_SIDE} pixels a side`);
  return v;
}

function readStrings(v: unknown, what: string, max: number): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string')) throw new BadPluginUi(`${what} is a list of at most ${max} names`);
  return [...new Set(v as string[])];
}

const plainKey = (kind: string, value: unknown) => `${kind}:${JSON.stringify(value)}`;
/** A command as shown and as handed to a shell: each word quoted if it needs it. */
export const commandLine = (words: string[]) =>
  // A first word like A=b would be a setting to a shell, not a program.
  words.map((w, i) => (i === 0 && w.includes('=') ? `'${w.replace(/'/g, `'\\''`)}'` : shellWord(w))).join(' ');

/**
 * Parses `ui.json`. Never throws: a file that can't be used says why in
 * `problem`, and one contribution that can't be used says why in its `off`.
 */
export function parsePluginUi(section: unknown, readFile: (rel: string) => { bytes: Buffer } | { error: string }): PluginUi {
  try {
    return parse(section, readFile);
  } catch (e) {
    return EMPTY(e instanceof BadPluginUi ? `${e.message}.` : `ui.json couldn't be read: ${(e as Error).message}`);
  }
}

function parse(section: unknown, readFile: (rel: string) => { bytes: Buffer } | { error: string }): PluginUi {
  if (!isObject(section)) throw new BadPluginUi(`plugin.json's "${PLUGIN_NAMESPACE}" section isn't an object`);
  if (section.api !== PLUGIN_API) {
    throw new BadPluginUi(typeof section.api === 'number' && section.api > PLUGIN_API ? `It needs a newer Threadbear (plugin API ${section.api}, and this one has ${PLUGIN_API})` : `Its api should be ${PLUGIN_API}`);
  }
  if (typeof section.ui !== 'string' || !section.ui) throw new BadPluginUi('It names no ui file');
  const file = readFile(section.ui);
  if ('error' in file) throw new BadPluginUi(`${section.ui} ${file.error}`);
  if (file.bytes.length > MAX_UI_BYTES) throw new BadPluginUi(`${section.ui} is over ${MAX_UI_BYTES / 1024} KB`);
  let raw: unknown;
  try {
    raw = JSON.parse(file.bytes.toString('utf8'));
  } catch (e) {
    throw new BadPluginUi(`${section.ui} isn't valid JSON (${(e as Error).message})`);
  }
  if (!isObject(raw)) throw new BadPluginUi(`${section.ui} isn't an object`);

  const asks = raw.reach === undefined ? {} : raw.reach;
  if (!isObject(asks)) throw new BadPluginUi('reach is an object');
  // One it doesn't know could be anything, so nothing of the plugin's works
  // rather than all but that.
  const unknown = Object.keys(asks).filter((k) => !['run', 'git', 'thread', 'links'].includes(k));
  if (unknown.length) throw new BadPluginUi(`It needs a newer Threadbear, one with ${unknown.map((k) => shownLine(k, 40) ?? '?').join(', ')} in reach`);
  // No prototype: a command named "constructor" is a name like any other.
  const run = Object.create(null) as Record<string, string[]>;
  if (asks.run !== undefined) {
    if (!isObject(asks.run)) throw new BadPluginUi('reach.run gives each command a name');
    const entries = Object.entries(asks.run);
    if (entries.length > MAX_COMMANDS) throw new BadPluginUi(`reach.run has over ${MAX_COMMANDS} commands`);
    for (const [name, words] of entries) {
      if (!RUN_NAME_RE.test(name)) throw new BadPluginUi('A command in reach.run has a name that is not plain letters and numbers');
      run[name] = readWords(words, `The command "${name}"`);
    }
  }
  if (asks.git !== undefined && typeof asks.git !== 'boolean') throw new BadPluginUi('reach.git is true or false');
  const git = asks.git === true;
  const thread = readStrings(asks.thread, 'reach.thread', 20);
  const strange = thread.filter((f) => !Object.hasOwn(THREAD_FIELDS, f));
  if (strange.length) throw new BadPluginUi(`It needs a newer Threadbear, one that can tell it the thread's ${strange.map((k) => shownLine(k, 40) ?? '?').join(', ')}`);
  const links = readStrings(asks.links, 'reach.links', 20).map((h) => h.toLowerCase());
  for (const h of links) if (!HOST_RE.test(h) && h !== 'localhost' && !plainHttp(h)) throw new BadPluginUi('reach.links is a list of hosts, like "github.com", or "http://nas.example" for one that has no https');

  const list = raw.contributions;
  if (!Array.isArray(list) || !list.length) throw new BadPluginUi('It has no contributions');
  if (list.length > MAX_CONTRIBUTIONS) throw new BadPluginUi(`It has over ${MAX_CONTRIBUTIONS} contributions`);
  const seen = new Set<string>();
  const contributions = list.map((c, i): PluginContribution => {
    if (!isObject(c)) throw new BadPluginUi(`Contribution ${i + 1} isn't an object`);
    const id = c.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new BadPluginUi(`Contribution ${i + 1} needs an id of a to z, 0 to 9 and hyphens`);
    if (seen.has(id)) throw new BadPluginUi(`Two contributions are called "${id}"`);
    seen.add(id);
    const title = shownLine(c.title, 60) ?? id;
    const kind = c.kind === 'button' || c.kind === 'panel' || c.kind === 'afterTurn' ? c.kind : 'other';
    const icon = typeof c.icon === 'string' && ICON_RE.test(c.icon) ? c.icon : undefined;
    const note = shownLine(c.note, 200);
    const base = { id, kind, title, ...(icon ? { icon } : {}), ...(note ? { note } : {}) } satisfies PluginContribution;
    try {
      return { ...base, ...readContribution(c, kind, `"${title}"`, readFile) };
    } catch (e) {
      if (!(e instanceof BadPluginUi)) throw e;
      return { ...base, off: `${e.message}.` };
    }
  });
  const ui: PluginUi = { contributions, run, git, thread, links, reach: [] };
  ui.reach = reachOf(ui);
  return ui;
}

function readContribution(c: Record<string, unknown>, kind: PluginContribution['kind'], what: string, readFile: (rel: string) => { bytes: Buffer } | { error: string }): Partial<PluginContribution> {
  const needs = readStrings(c.needs, `${what}'s needs`, 30);
  const missing = needs.filter((f) => !PLUGIN_FEATURES.includes(f));
  if (missing.length) throw new BadPluginUi(`Needs a newer Threadbear, one with ${missing.map((k) => shownLine(k, 40) ?? '?').join(', ')}`);
  if (kind === 'other') throw new BadPluginUi(`Needs a newer Threadbear: this one doesn't know a ${shownLine(c.kind, 40) ?? 'nameless'} contribution`);
  const out: Partial<PluginContribution> = needs.length ? { needs } : {};
  if (c.where !== undefined) {
    if (!isObject(c.where)) throw new BadPluginUi(`${what}'s where is an object`);
    const known = new Set(['files', 'platform']);
    if (Object.keys(c.where).some((k) => !known.has(k))) throw new BadPluginUi(`Needs a newer Threadbear, one that knows what ${what}'s where asks`);
    const files = readStrings(c.where.files, `${what}'s where.files`, 10);
    if (files.some((f) => !f || f.length > 100 || /[/\\]/.test(f))) throw new BadPluginUi(`${what}'s where.files are names, not paths`);
    if (files.length) out.files = files;
    const platform = readStrings(c.where.platform, `${what}'s where.platform`, 3);
    if (platform.some((p) => !PLATFORMS.has(p))) throw new BadPluginUi(`${what}'s where.platform is darwin, win32 or linux`);
    if (platform.length) out.platform = platform;
  }
  // Asks for nothing: whoever can change the plugin can change that patch.
  const replaces = readStrings(typeof c.replaces === 'string' ? [c.replaces] : c.replaces, `${what}'s replaces`, 20);
  if (replaces.some((r) => !PATCH_ITEM_RE.test(r))) throw new BadPluginUi(`${what}'s replaces is what it takes over from a patch, like "checks.worktrees": the patch file's name, then the title in small letters with hyphens`);
  if (replaces.length) out.replaces = replaces;
  if (c.picture !== undefined) out.picture = readPicture(c.picture, what, readFile);
  if (kind === 'button') {
    const ways = (['prompt', 'url', 'run'] as const).filter((k) => c[k] !== undefined);
    if (ways.length !== 1) throw new BadPluginUi(`${what} needs one of prompt, url or run`);
    if (ways[0] === 'url') out.url = readPage(c.url, what, true);
    else if (ways[0] === 'run') out.run = readWords(c.run, `${what}'s command`);
    else {
      if (typeof c.prompt !== 'string' || !c.prompt.trim()) throw new BadPluginUi(`${what} has no message`);
      if (c.prompt.length > MAX_PROMPT_CHARS) throw new BadPluginUi(`${what}'s message is over ${MAX_PROMPT_CHARS} characters`);
      const prompt = c.prompt.replace(/\r\n/g, '\n').trim();
      if (HIDDEN.test(prompt)) throw new BadPluginUi(`${what}'s message has hidden characters in it`);
      if (GAP.test(prompt)) throw new BadPluginUi(`${what}'s message has a long gap in it, which could hide the rest of it`);
      out.prompt = prompt;
    }
    if (c.read !== undefined) out.read = { ...readRead(c.read, what, readFile), live: true };
    return out;
  }
  if (kind === 'afterTurn') {
    // Any other way of saying what it does would be shown as nothing.
    const odd = (['prompt', 'url', 'read', 'command'] as const).find((k) => c[k] !== undefined);
    if (odd) throw new BadPluginUi(`${what} runs a command after a turn, so it has run, not ${odd}`);
    out.run = readWords(c.run, `${what}'s command`);
    const edited = readStrings(typeof c.edited === 'string' ? [c.edited] : c.edited, `${what}'s edited`, 10);
    if (c.edited !== undefined && !edited.length) throw new BadPluginUi(`${what}'s edited names no files`);
    if (edited.some((p) => !PATTERN_RE.test(p) || HIDDEN.test(p) || p.startsWith('/') || p.split('/').some((x) => x === '..' || x === '.'))) throw new BadPluginUi(`${what}'s edited is patterns for files in the project, like "src/**/*.ts", with ? for a space`);
    if (edited.some((p) => !eitherOf(p))) throw new BadPluginUi(`${what}'s edited has too many {a,b} in it`);
    if (edited.length) out.edited = edited;
    const tell = c.tell ?? 'failures';
    if (tell !== 'failures' && tell !== 'always' && tell !== 'never') throw new BadPluginUi(`${what}'s tell is failures, always or never`);
    out.tell = tell;
    return out;
  }
  if (c.url === undefined && c.read === undefined) throw new BadPluginUi(`${what} needs a url or a read`);
  if (c.url !== undefined) out.url = readPage(c.url, what, false);
  // A page isn't read by being opened, so its badge and the rest are by itself.
  if (c.read !== undefined) out.read = { ...readRead(c.read, what, readFile), ...(out.url === undefined ? {} : { live: true }) };
  else if (portIsRead(out.url!)) throw new BadPluginUi(`${what} needs a read to say its {port}`);
  return out;
}

function readRead(v: unknown, what: string, readFile: (rel: string) => { bytes: Buffer } | { error: string }): PluginRead {
  if (!isObject(v) || typeof v.script !== 'string') throw new BadPluginUi(`${what}'s read needs a script`);
  if (!SCRIPT_RE.test(v.script)) throw new BadPluginUi(`${what}'s script needs a name ending in .js or .mjs`);
  const script = readFile(v.script);
  if ('error' in script) throw new BadPluginUi(`${what}'s script ${script.error}`);
  if (script.bytes.length > MAX_SCRIPT_BYTES) throw new BadPluginUi(`${what}'s script is over ${MAX_SCRIPT_BYTES / 1024} KB`);
  const ms = v.cacheMs ?? DEFAULT_CACHE_MS;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new BadPluginUi(`${what}'s cacheMs is a number`);
  return { script: v.script, cacheMs: Math.min(MAX_CACHE_MS, Math.max(MIN_CACHE_MS, Math.floor(ms))), live: v.live === true };
}

/** When an afterTurn runs. */
export function afterWhat(c: Pick<PluginContribution, 'edited'>): string {
  const which = (c.edited ?? []).map((p) => `“${p}”`);
  return which.length ? `after a turn that changes ${which.length > 1 ? `${which.slice(0, -1).join(', ')} or ${which.at(-1)}` : which[0]}` : 'after every turn';
}

// A host asked for over http, as a computer at home often is: said in full, so
// a host alone is always https.
function plainHttp(link: string): boolean {
  const host = /^http:\/\/([^/:]+)(?::\d{1,5})?$/.exec(link)?.[1];
  return host !== undefined && HOST_RE.test(host) && URL.canParse(link) && new URL(link).origin === link;
}

function reachOf(ui: PluginUi): PluginReach[] {
  const out = new Map<string, PluginReach>();
  const add = (kind: ReachKind, value: unknown, text: string, code?: string) => {
    const key = plainKey(kind, value);
    if (!out.has(key)) out.set(key, { key, kind, text, ...(code === undefined ? {} : { code }) });
  };
  for (const words of Object.values(ui.run)) add('run', words, 'Run, by itself,', commandLine(words));
  if (ui.git) add('git', true, 'Read git branches, history and worktrees, and which files have changed');
  for (const f of ui.thread) add('thread', f, THREAD_FIELDS[f]!);
  for (const h of ui.links) add('links', h, 'Show links to', h);
  for (const c of ui.contributions) {
    if (c.off) continue;
    // Its own word goes between our quotes, so it can't close them and carry
    // on as if the rest were ours.
    const name = c.title.replace(/["\u201c-\u201f\u00ab\u00bb\u2039\u203a\u2033\u2036\u300c-\u300f\u301d-\u301f\uff02]/g, "'");
    // By which button it is and what it says too, or "Deploy" could become
    // "Refresh", or two of them swap under a press already on its way.
    if (c.kind === 'afterTurn') {
      const told = c.tell === 'always' ? ', and tell the agent what it says' : c.tell === 'failures' ? ', and tell the agent if it fails' : '';
      add('turn', [c.id, c.title, c.edited ?? [], c.tell, ...c.run!], `Run “${name}” ${afterWhat(c)}${told}:`, commandLine(c.run!));
    } else if (c.prompt !== undefined) add('prompt', [c.id, c.title, c.prompt], `Send this message when you press “${name}”:`, c.prompt);
    else if (c.run) add('press', [c.id, c.title, ...c.run], `Run, when you press “${name}”,`, commandLine(c.run));
    else if (c.url !== undefined && c.kind === 'button') add('open', [c.id, c.title, c.url], `Open, when you press “${name}”,`, c.url);
    else if (c.url !== undefined) {
      const which = portIsRead(c.url) ? 'Show this page from this computer, at whatever port it picks' : c.url.includes('{threadId}') ? 'Show this page' : 'Show the page';
      add('page', c.url, `${which}${c.url.includes('{threadId}') ? ", and tell it which of your threads you're in" : ''}`, c.url);
    }
  }
  return [...out.values()];
}

/** What `ui` can reach that `allowed` (keys) doesn't have. */
export function newReach(ui: PluginUi, allowed: Iterable<string>): PluginReach[] {
  const has = new Set(allowed);
  return ui.reach.filter((r) => !has.has(r.key));
}

/**
 * Whether it runs commands with no press of yours, so has to be turned on for
 * each project: a command runs whatever that project's files say, even a plain
 * `npm run storybook`, and one you've only just opened mustn't have its code
 * run by that. Reading git runs nothing of the project's (safe-git.ts), and a
 * button is yours to press. A check with `edited` waits for an agent with Full
 * access to change a file there; one without would run after it only looked.
 */
export function needsProject(ui: PluginUi): boolean {
  return Object.keys(ui.run).length > 0 || ui.contributions.some((c) => !c.off && c.kind === 'afterTurn' && !c.edited);
}

/** Every command it holds, for checkOwnFiles. */
export function commandsOf(ui: PluginUi): string[][] {
  return [...Object.values(ui.run), ...ui.contributions.flatMap((c) => (c.run && !c.off ? [c.run] : []))];
}

/**
 * Where to look from for a plugin's own files before it's known where it will
 * be on: the repo it's in, as that's likely where. One in a folder of its own
 * will be on somewhere else, where only a whole path names its files.
 */
export function whereAdded(dir: string): string {
  const real = realpath(dir);
  const top = repoTop(real);
  return top === real ? path.parse(real).root : top;
}

/**
 * Whether a command names one of the plugin's own files, so that approving
 * its words wouldn't cover what's in the file (an update could change it).
 * `cwd` is where it would run; `dirs` the plugin's folders. Run inside the
 * plugin's folder, any command counts: `node helper` and `npm test` both go by
 * what's there. A word is looked at whole, after an `=` or a flag's letter,
 * and in the pieces a program would split it into.
 *
 * This catches the ways it's written, not every way there is: a command can
 * run anything it can find, its words are what the user agreed to, and a
 * project script that runs one of these files can't be seen from here. Nor can
 * a file on another computer: on Windows only looking at one sends that
 * computer your login, and this is asked before anything's been agreed to.
 */
export function namesOwnFile(words: string[], cwd: string, dirs: string[], isLocal: (p: string) => boolean = isLocalPath): string | undefined {
  // By file number, not name: the disk may not mind the case of a letter.
  const idOf = (p: string) => {
    try {
      const st = fs.statSync(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    } catch {
      return undefined;
    }
  };
  const roots = new Set(dirs.map(idOf).filter(Boolean));
  const seen = new Map<string, boolean>();
  // A file that isn't there yet still counts, by its nearest folder that is.
  const opened = (p: string) => {
    for (let at = p; at; at = at.replace(/[\\/]*[^\\/]*$/, '')) {
      try {
        return fs.realpathSync.native(at);
      } catch {
        // the folder it's in
      }
    }
    return path.parse(path.resolve(cwd)).root;
  };
  // Both as the system opens it, where `link/..` is the folder above where the
  // link goes, and as a program that tidies the path first (node) would.
  const inside = (p: string) => isLocal(p) && (within(opened(path.isAbsolute(p) ? p : `${cwd}/${p}`)) || within(opened(path.resolve(cwd, p))));
  const within = (start: string) => {
    const had = seen.get(start);
    if (had !== undefined) return had;
    let is = false;
    for (let d = start; !is; d = path.dirname(d)) {
      is = roots.has(idOf(d));
      if (path.dirname(d) === d) break;
    }
    seen.set(start, is);
    return is;
  };
  if (inside('.')) return words[0];
  for (const [i, word] of words.entries()) {
    // A piece with no slash or dot in it is a name (`stats:overview`), unless
    // it's all there is to the word or a flag's value.
    const pieces = word.split(/[\s'"`;|&()<>=,:]+/).filter((p) => /[\\/.]/.test(p));
    const value = /^-[^=]*=(.+)$/.exec(word)?.[1] ?? /^-[a-z](.+)$/i.exec(word)?.[1];
    // `python -m tools.stats.run` is tools/stats/run.py, however it's joined up.
    const m = /^-[a-z]*m(.*)$/i.exec(word);
    const module = m ? (m[1] || words[i + 1])?.replaceAll('.', '/') : undefined;
    for (const p of new Set([word, value, module, ...pieces])) if (p && !p.includes('\0') && inside(p)) return p;
    // A file: address, which can spell a name in other ways.
    for (const [url] of word.matchAll(/file:[^\s'"`<>]+/gi)) {
      try {
        const p = fileURLToPath(url);
        if (inside(p)) return p;
      } catch {
        return url;
      }
    }
  }
  return undefined;
}
