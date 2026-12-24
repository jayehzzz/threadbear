// tb plugin new, check and preview: for writing a plugin that adds buttons
// or panels (docs/writing-plugins.md). No runner needed, and nothing here
// adds or allows one: that's the user's click on the Plugins page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgentPlugin, readPluginFile, PLUGIN_SCHEMA_V1, type LoadedPlugin } from './agent-plugins.ts';
import { PluginEngine, PluginReadError } from './plugin-engine.ts';
import { gitAnswer, runWords } from './plugin-host.ts';
import { readAnswer } from './plugin-panels.ts';
import { commandsOf, namesOwnFile, needsProject, PLUGIN_API, PLUGIN_FEATURES, PLUGIN_NAMESPACE, whereAdded } from './plugin-ui.ts';
import type { PanelItem } from './protocol.ts';

type Flags = Record<string, unknown>;

export async function pluginCommand(args: string[], flags: Flags): Promise<number> {
  const [what, folder] = args;
  if (!folder || !what || !['new', 'check', 'preview'].includes(what)) {
    console.error('tb plugin new <folder>, tb plugin check <folder> or tb plugin preview <folder>');
    return 1;
  }
  const dir = path.resolve(folder);
  if (what === 'new') return newPlugin(dir);
  if (what === 'check') return checkPlugin(dir, Boolean(flags.json));
  return previewPlugin(dir, flags);
}

function newPlugin(dir: string): number {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    console.error(`${dir} already has files in it. Pick a new folder.`);
    return 1;
  }
  const name = path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'my-plugin';
  const words = name.replace(/[.-]+/g, ' ');
  const title = words[0]!.toUpperCase() + words.slice(1);
  const ours = path.join(dir, PLUGIN_NAMESPACE);
  fs.mkdirSync(ours, { recursive: true });
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  fs.writeFileSync(path.join(dir, 'plugin.json'), json({ $schema: PLUGIN_SCHEMA_V1, name, version: '0.1.0', description: 'What it shows, in one line.', extensions: { [PLUGIN_NAMESPACE]: { api: PLUGIN_API, title: title.slice(0, 60), ui: `${PLUGIN_NAMESPACE}/ui.json`, page: `${PLUGIN_NAMESPACE}/page.json` } } }));
  fs.writeFileSync(
    path.join(ours, 'ui.json'),
    json({
      reach: { git: true },
      contributions: [
        { id: 'recent', kind: 'panel', title: 'Recent work', icon: 'clock', read: { script: `${PLUGIN_NAMESPACE}/recent.js`, cacheMs: 30_000 } },
        { id: 'explain', kind: 'button', title: 'Explain the last commit', prompt: 'Explain what the last commit changed, and why.' },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(ours, 'recent.js'),
    `// Gives the panel its rows. No imports, files or network: only what's handed
// in, and only what "reach" in ui.json asks for.
export async function read({ git }) {
  const commits = await git("log");
  return {
    summary: commits.length ? commits[0].subject : "No commits yet",
    items: commits.slice(0, 20).map((c) => ({ title: c.subject, detail: c.sha.slice(0, 8), trailing: c.at.slice(0, 10) })),
  };
}
`,
  );
  // What its page says before anyone turns it on.
  fs.writeFileSync(
    path.join(ours, 'page.json'),
    json({
      icon: 'clock',
      color: 'blue',
      about: 'Say what it is for in two or three sentences: what you see, and when you would want it.',
      use: [
        { icon: 'sidebar.right', text: 'Open Recent work on the right of a thread' },
        { icon: 'text.bubble', text: 'Click Explain the last commit above the message box' },
      ],
      sample: { recent: { summary: 'Fix the login button', items: [{ title: 'Fix the login button', detail: '3f9a1c22', trailing: '2026-12-21' }, { title: 'Add dark mode', detail: '88d0be41', trailing: '2026-12-20' }] } },
    }),
  );
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n\nWhat it's for, how to set it up, and what it reads.\n`);
  console.log(`Made ${dir}. Try it: tb plugin preview ${JSON.stringify(dir)}\nThen add the folder on Threadbear's Plugins page.`);
  return 0;
}

function problemsOf(p: LoadedPlugin, dir: string): string[] {
  const out = [...p.errors, ...p.warnings];
  if (p.valid && !p.ui) out.push(`plugin.json has no "${PLUGIN_NAMESPACE}" section, so it adds no buttons or panels.`);
  if (p.ui?.problem) out.push(p.ui.problem);
  for (const c of p.ui?.contributions ?? []) if (c.off) out.push(`${c.title}: ${c.off}`);
  // One from before these would show the button all the time, or not the panel, and say nothing of why.
  for (const c of p.ui?.contributions ?? []) {
    const needs = c.off || !c.read ? undefined : c.kind === 'button' ? 'button.read' : c.url !== undefined ? 'panel.url.read' : undefined;
    if (needs && !c.needs?.includes(needs)) out.push(`${c.title}: list "${needs}" in its needs, for a Threadbear from before that.`);
  }
  for (const words of p.ui ? commandsOf(p.ui) : []) {
    const own = namesOwnFile(words, whereAdded(dir), [dir]);
    if (own) out.push(`A command runs ${own}, one of the plugin's own files, which isn't supported yet.`);
  }
  return out;
}

// What would make its page say more. None of it stops the plugin working.
function pageAdvice(p: LoadedPlugin): string[] {
  if (!p.ui || p.ui.problem) return [];
  const out: string[] = [];
  if (!p.page?.about) out.push('Say what it is for: "about" in its page file.');
  if (!p.page?.use) out.push('Say how it is used: "use" in its page file.');
  if (p.ui.contributions.some((c) => c.kind === 'panel' && c.read && c.url === undefined && !c.off) && !p.page?.sample) out.push('Give its panel made-up rows to be drawn with: "sample" in its page file.');
  return out;
}

function checkPlugin(dir: string, json: boolean): number {
  const p = loadAgentPlugin(dir, path.join(os.tmpdir(), 'plugin-data'));
  const problems = [...problemsOf(p, dir), ...(p.pageProblems ?? [])];
  const advice = pageAdvice(p);
  if (json) {
    console.log(JSON.stringify({ name: p.name, title: p.title, version: p.version, access: p.uiOnly ? 'limited' : 'full', adds: p.ui?.contributions.map(({ id, kind, title, off }) => ({ id, kind, title, off })) ?? [], reach: p.ui?.reach ?? [], page: p.page, problems, advice }, null, 2));
  } else {
    if (p.name) console.log(`${p.title ? `${p.title} (${p.name})` : p.name}${p.version ? ` ${p.version}` : ''}`);
    if (p.ui && !p.ui.problem) {
      console.log(`\nAdds:\n${p.ui.contributions.filter((c) => !c.off).map((c) => `  ${c.kind} "${c.title}" (${c.id})`).join('\n') || '  nothing'}`);
      console.log(`\nCan reach:\n${p.ui.reach.map((r) => `  ${r.text}${r.code === undefined ? '' : ` ${r.code}`}`).join('\n') || '  nothing'}`);
      if (needsProject(p.ui)) console.log("\nIt runs commands by itself, so it's turned on for the projects picked, not every one.");
      if (!p.uiOnly) console.log('\nIt has skills or MCP servers too, so it needs Full access: every change to it waits for a click.');
    }
    console.log(problems.length ? `\nTo fix:\n${problems.map((x) => `  ${x}`).join('\n')}` : '\nNothing to fix.');
    if (advice.length) console.log(`\nFor a better page:\n${advice.map((x) => `  ${x}`).join('\n')}`);
  }
  return problems.length ? 1 : 0;
}

// Runs the panel's script in the real engine, held to the plugin's own reach,
// with this command's own access (nobody has approved the plugin).
async function previewPlugin(dir: string, flags: Flags): Promise<number> {
  const p = loadAgentPlugin(dir, path.join(os.tmpdir(), 'plugin-data'));
  const problems = problemsOf(p, dir);
  const reads = (p.ui?.contributions ?? []).filter((c) => c.read && !c.off);
  const panel = typeof flags.panel === 'string' ? reads.find((c) => c.id === flags.panel) : (reads.find((c) => c.kind === 'panel') ?? reads[0]);
  if (!panel?.read || !p.ui || !p.rootReal) {
    console.error(problems.join('\n') || (typeof flags.panel === 'string' ? `It has no panel or button with a script called ${flags.panel}.` : 'It has no panel or button with a script.'));
    return 1;
  }
  const cwd = path.resolve(typeof flags.in === 'string' ? flags.in : '.');
  const ui = p.ui;
  const script = readPluginFile(p.rootReal, panel.read.script);
  if ('error' in script) {
    console.error(script.error);
    return 1;
  }
  const engine = new PluginEngine();
  const started = Date.now();
  try {
    const { value, logs } = await engine.read({
      owner: dir,
      script: script.bytes.toString('utf8'),
      ctx: { panel: panel.id, features: PLUGIN_FEATURES, thread: { ...(ui.thread.includes('title') ? { title: 'A thread' } : {}), ...(ui.thread.includes('projects') ? { projects: ['A project'] } : {}) } },
      host: async (kind, arg, signal) => {
        if (kind === 'git') {
          if (!ui.git) throw new Error('"git" isn\'t in its reach');
          return gitAnswer(arg, { cwd, signal });
        }
        const words = Object.hasOwn(ui.run, arg) ? ui.run[arg] : undefined;
        if (!words) throw new Error(`"${arg}" isn't a command in its reach`);
        const own = namesOwnFile(words, cwd, [dir]);
        if (own) throw new Error(`it runs ${own}, one of the plugin's own files`);
        return runWords(words, { cwd, signal });
      },
    });
    for (const l of logs) console.error(`log: ${l}`);
    const answer = await readAnswer(value, ui.links, cwd);
    if (flags.json) {
      console.log(JSON.stringify(answer, null, 2));
      return 0;
    }
    // A button has nothing to draw but its count.
    if (panel.kind === 'button') {
      console.log(`${panel.title}${answer.badge ? ` (${answer.badge})` : ''}: ${answer.show ? 'shows' : 'hidden just now'}, read in ${Date.now() - started} ms`);
      return 0;
    }
    const out = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-preview-')), `${panel.id}.html`);
    fs.writeFileSync(out, previewPage(panel.title, answer));
    console.log(`${panel.title}${answer.badge ? ` (${answer.badge})` : ''}${answer.show ? '' : ' (hidden just now)'}, read in ${Date.now() - started} ms`);
    if (answer.summary) console.log(answer.summary);
    for (const i of answer.items) console.log(`  ${i.section ? `[${i.section}] ` : ''}${i.title}${i.detail ? `: ${i.detail}` : ''}${i.trailing ? ` (${i.trailing})` : ''}`);
    console.log(`Page: ${out}`);
    return 0;
  } catch (e) {
    if (e instanceof PluginReadError) for (const l of e.logs) console.error(`log: ${l}`);
    console.error(`Its script failed: ${(e as Error).message}`);
    return 1;
  } finally {
    engine.stop();
  }
}

/** The rows on a page of their own, near enough to the panel to judge the words by. */
export function previewPage(title: string, a: { items: PanelItem[]; badge?: number; summary?: string }): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const tone: Record<string, string> = { attention: '#6cb0ff', failed: '#ff7b72', warning: '#e8b45a', working: '#b8a1ff', done: '#7bc77b' };
  let section: string | undefined;
  const rows = a.items.map((i) => {
    const head = i.section && i.section !== section ? `<h2>${esc(i.section)}</h2>` : '';
    section = i.section;
    return `${head}<div class="row"><i style="background:${tone[i.tone ?? ''] ?? '#555'}"></i><div><b>${esc(i.title)}</b>${i.detail ? `<p>${esc(i.detail)}</p>` : ''}</div>${i.trailing ? `<span>${esc(i.trailing)}</span>` : ''}</div>`;
  });
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(title)}</title>
<style>body{background:#1c1c1c;color:#ddd;font:13px -apple-system,"Segoe UI",sans-serif;margin:0;padding:16px;max-width:440px}h1{font-size:15px;margin:0 0 4px}h2{font-size:12px;color:#999;margin:14px 0 6px}.sum{color:#999;margin:0 0 12px;white-space:pre-line}.row{display:flex;gap:9px;align-items:flex-start;background:#262626;border-radius:8px;padding:9px 11px;margin-bottom:6px}.row div{flex:1;min-width:0;overflow-wrap:anywhere}.row i{width:7px;height:7px;border-radius:50%;margin-top:5px}.row p{color:#999;font-size:12px;margin:3px 0 0}.row span{color:#888;font-size:12px}</style>
<h1>${esc(title)}${a.badge ? ` · ${a.badge}` : ''}</h1>${a.summary ? `<p class="sum">${esc(a.summary)}</p>` : ''}${rows.join('') || '<p class="sum">Nothing to show just now.</p>'}
`;
}
