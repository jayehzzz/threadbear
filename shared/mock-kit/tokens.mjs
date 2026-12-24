// The desktop app's own colours, sizes, left bar and icon names, read out of
// its Rust when a mockup is built, so the kit has no list of its own to go
// stale. A name that moves or changes shape throws here, and
// runner/test/unit/mock-kit.test.ts fails: point the entry at its new home.
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '../..');
const sources = new Map();
function source(file) {
  if (!sources.has(file)) sources.set(file, fs.readFileSync(path.join(ROOT, 'desktop', file), 'utf8'));
  return sources.get(file);
}

const STYLE = 'gpui/src/style.rs';
const RAILS = 'gpui/src/rails.rs';
const SIDEBAR = 'gpui/src/sidebar.rs';
const ROWS = 'gpui/src/rows/metrics.rs';
const SWITCH = 'gpui/src/mac_switch.rs';
const MENU = 'vendor/gpui-component/src/menu/mac_look.rs';
const LEFT_BAR = 'core/src/left_bar.rs';
const ICONS = 'gpui/src/icons.rs';

// CSS name: [file, the Rust constant]. In points, which are px at 100%.
const SIZES = {
  body: [STYLE, 'BODY'], 'body-line': [STYLE, 'BODY_LINE'],
  work: [STYLE, 'WORK'], 'work-line': [STYLE, 'WORK_LINE'],
  code: [STYLE, 'CODE'], 'code-line': [STYLE, 'CODE_LINE'],
  'card-title': [STYLE, 'CARD_TITLE'], label: [STYLE, 'LABEL'], detail: [STYLE, 'DETAIL'], small: [STYLE, 'SMALL'],
  'row-title': [STYLE, 'SIDEBAR_TITLE'], 'row-meta': [STYLE, 'SIDEBAR_META'],
  'section-title': [STYLE, 'SIDEBAR_HEADING'], 'list-title': [STYLE, 'SIDEBAR_BUTTON'],
  'header-title': [STYLE, 'HEADER'], 'composer-text': [STYLE, 'COMPOSER'], chip: [STYLE, 'CHIP'],
  'composer-controls': [STYLE, 'COMPOSER_CONTROLS'], 'send-button': [STYLE, 'SEND_BUTTON'],
  'content-width': [STYLE, 'MAX_CONTENT_WIDTH'], 'side-inset': [STYLE, 'SIDE_INSET'],
  'composer-radius': [STYLE, 'COMPOSER_RADIUS'], 'composer-padding': [STYLE, 'COMPOSER_PADDING'], 'composer-gap': [STYLE, 'COMPOSER_GAP'],
  'header-height': ['gpui/src/header.rs', 'HEADER_HEIGHT'],
  'bar-width': [RAILS, 'BAR_WIDTH'], 'bar-button-width': [RAILS, 'NAMED_WIDTH'], 'bar-button-height': [RAILS, 'NAMED_HEIGHT'],
  'bar-icon-height': [RAILS, 'NAMED_ICON_HEIGHT'], 'bar-top': [RAILS, 'NAMED_TOP'], 'bar-gap': [RAILS, 'NAMED_GAP'], 'bar-foot': [RAILS, 'FOOT_PAD'],
  'bar-count': [RAILS, 'PILL'], 'bar-corner': [STYLE, 'RAIL_CORNER'], 'rail-width': [RAILS, 'RIGHT_RAIL_WIDTH'], 'rail-button': [RAILS, 'BUTTON'],
  'list-inset': [SIDEBAR, 'OUTER_INSET'], 'row-leading': [SIDEBAR, 'LEADING'], 'row-trailing': [SIDEBAR, 'TRAILING'],
  'row-corner': [SIDEBAR, 'CORNER'], tile: [SIDEBAR, 'TILE'],
  'bubble-pad-h': [ROWS, 'BUBBLE_PAD_H'], 'bubble-pad-v': [ROWS, 'BUBBLE_PAD_V'], 'bubble-radius': [ROWS, 'BUBBLE_RADIUS'],
  'bubble-top': [ROWS, 'USER_TOP'], 'bubble-bottom': [ROWS, 'USER_BOTTOM'],
  'card-pad': [ROWS, 'CARD_PAD'], 'card-radius': [ROWS, 'CARD_RADIUS'], 'card-accent': [ROWS, 'ACCENT_BAR'], 'pill-height': [ROWS, 'BUTTON_HEIGHT'],
  'switch-width': [SWITCH, 'TRACK_W'], 'switch-height': [SWITCH, 'TRACK_H'], 'knob-width': [SWITCH, 'KNOB_W'], 'knob-height': [SWITCH, 'KNOB_H'], 'knob-inset': [SWITCH, 'INSET'],
  'menu-row': [MENU, 'ROW_HEIGHT'], 'menu-text': [MENU, 'TEXT_SIZE'], 'menu-radius': [MENU, 'RADIUS'], 'menu-row-radius': [MENU, 'ROW_RADIUS'],
  'menu-padding': [MENU, 'PADDING'], 'menu-icon': [MENU, 'ICON_SIZE'], 'menu-separator-inset': [MENU, 'SEPARATOR_INSET'],
};

// CSS name: the function in style.rs that picks it for dark and light.
const COLOURS = {
  text: 'label_text', secondary: 'secondary_text', faint: 'faint_text', quiet: 'quiet_text', icon: 'pane_icon', 'icon-faint': 'faint_icon', link: 'link_text',
  hairline: 'hairline', hover: 'hover_fill', 'row-hover': 'sidebar_hover',
  card: 'card_background', 'card-border': 'card_border', 'code-fill': 'code_background', 'inline-code': 'inline_code_background',
  'composer-fill': 'composer_fill', 'chip-fill': 'chip_fill', accent: 'control_accent', 'needs-you': 'needs_you_text',
  added: 'added_text', removed: 'removed_text', failed: 'status_failed', warning: 'status_warning', progress: 'status_progress', done: 'tick_green',
};

const escaped = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function size([file, name]) {
  const all = [...source(file).matchAll(new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))? )?const ${escaped(name)}: (?:f32|Pixels) = (?:px\\()?(-?[\\d.]+)\\)?;`, 'gm'))];
  const found = all[0];
  if (all.length > 1) throw new Error(`mock-kit: ${all.length} numbers called ${name} in desktop/${file}, so say which`);
  if (!found) throw new Error(`mock-kit: no plain number called ${name} in desktop/${file}`);
  return Number(found[1]);
}

const N = '\\s*([\\d.]+)\\s*';
const COLOUR_FORMS = [
  [new RegExp(`^white\\(${N}\\)`), (a) => [255, 255, 255, a]],
  [new RegExp(`^black\\(${N}\\)`), (a) => [0, 0, 0, a]],
  [new RegExp(`^srgb\\(${N},${N},${N},${N},?\\s*\\)`), (r, g, b, a) => [r * 255, g * 255, b * 255, a]],
  [/^(?:rgb_hsla|rgb)\(0x([\da-f]{6})\)(?:\.into\(\))?/i, null],
];

/** The colour written at the start of `rust`, as CSS, and what's left after it. */
function readColour(rust, where) {
  for (const [form, make] of COLOUR_FORMS) {
    const found = rust.match(form);
    if (!found) continue;
    const rest = rust.slice(found[0].length);
    if (!make) return [`#${found[1].toLowerCase()}`, rest];
    const [r, g, b, a] = make(...found.slice(1).map(Number));
    return [`rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`, rest];
  }
  throw new Error(`mock-kit: can't read the colour in ${where}: ${rust.slice(0, 40)}`);
}

function body(name) {
  const found = source(STYLE).match(new RegExp(`\\nfn ${escaped(name)}\\(|\\npub fn ${escaped(name)}\\(`));
  if (!found) throw new Error(`mock-kit: no function called ${name} in desktop/${STYLE}`);
  const end = source(STYLE).indexOf('\n}', found.index);
  const next = source(STYLE).slice(found.index + 1, end).search(/\n(?:pub(?:\([^)]*\))? )?fn /);
  if (end < 0 || next >= 0) throw new Error(`mock-kit: can't find the end of ${name} in desktop/${STYLE}`);
  return source(STYLE).slice(found.index, end);
}

/** [dark, light] from `pick(cx, dark, light)`, or white and black at one opacity. */
function colour(name) {
  const rust = body(name);
  const same = rust.match(/\{\s*primary_opacity\(cx, ([\d.]+)\)\s*$/);
  if (same) return [`rgba(255, 255, 255, ${same[1]})`, `rgba(0, 0, 0, ${same[1]})`];
  const at = rust.lastIndexOf('pick(');
  if (at < 0) throw new Error(`mock-kit: ${name} in desktop/${STYLE} no longer picks a dark and a light colour`);
  const [dark, rest] = readColour(rust.slice(at).replace(/^pick\(\s*cx,\s*/, ''), name);
  const [light, after] = readColour(rest.replace(/^,\s*/, ''), name);
  // More than the two colours (an opacity put on one, say) isn't read here.
  if (!/^,?\s*\)+\s*$/.test(after)) throw new Error(`mock-kit: ${name} in desktop/${STYLE} does more than pick two colours: ${after.trim()}`);
  return [dark, light];
}

/** The few colours written inline: `pattern`'s one or two numbers, in `file`. */
function inline(file, pattern, what) {
  const found = source(file).match(pattern);
  if (!found) throw new Error(`mock-kit: ${what} has moved in desktop/${file}`);
  return found.slice(1);
}

function menuColours() {
  const [dark, light] = inline(MENU, /is_dark\(\) \{\s*Colors \{([\s\S]*?)\n {8}\}[\s\S]*?Colors \{([\s\S]*?)\n {8}\}/, 'the menu look');
  const read = (block, field) => {
    const at = block.match(new RegExp(`\\n\\s*${field}: `));
    if (!at) throw new Error(`mock-kit: no ${field} in the menu look, desktop/${MENU}`);
    return readColour(block.slice(at.index + at[0].length), `the menu's ${field}`)[0];
  };
  const fields = { menu: 'background', 'menu-edge': 'edge', 'menu-rim': 'rim', 'menu-label': 'label', 'menu-icon-colour': 'icon', 'menu-secondary': 'secondary', 'menu-line': 'separator', 'menu-hover': 'highlight' };
  return Object.fromEntries(Object.entries(fields).map(([css, field]) => [css, [read(dark, field), read(light, field)]]));
}

/** Every colour as { name: [dark, light] }. */
export function colours() {
  const [selected] = inline(STYLE, /primary_opacity\(cx, if active \{ ([\d.]+) \}/, "the open row's fill");
  const [tile] = inline(SIDEBAR, /\btile: style::primary_opacity\(cx, ([\d.]+)\)/, "a tile's fill");
  const [folderTile] = inline(SIDEBAR, /\btile_empty: style::primary_opacity\(cx, ([\d.]+)\)/, "a folder tile's fill");
  const ink = (a) => [`rgba(255, 255, 255, ${a})`, `rgba(0, 0, 0, ${a})`];
  // AppKit's windowBackgroundColor, which isn't a number in the source: as
  // measured from the app on macOS 27.
  const window = ['#1e1e1e', '#ffffff'];
  // Titles: the window's theme, brighter than body text.
  const themes = JSON.parse(source('vendor/gpui-component/src/theme/default-theme.json')).themes;
  const title = ['dark', 'light'].map((mode) => themes.find((t) => t.mode === mode)?.colors['sidebar.foreground']);
  if (!title.every((c) => /^#[\da-f]{6}$/i.test(c))) throw new Error(`mock-kit: the title colours aren't plain hex in the desktop theme: ${title}`);
  // The accent at 0.09 over a faint fill (`bubble_background`).
  const [darkBase, darkAccent, lightBase, lightAccent] = inline(STYLE, /\(1\., ([\d.]+), ([\d.]+)\)\s*\} else \{\s*\(0\., ([\d.]+), ([\d.]+)\)/, "Mike's bubble").map(Number);
  const mix = (accent, base, baseAlpha, alpha) => {
    const total = alpha + baseAlpha * (1 - alpha);
    return `rgba(${accent.map((c) => Math.round((c * alpha + base * baseAlpha * (1 - alpha)) / total)).join(', ')}, ${Number(total.toFixed(3))})`;
  };
  const [accentDark, accentLight] = colour('control_accent').map((c) => (c.startsWith('#') ? c.match(/[\da-f]{2}/gi).map((n) => parseInt(n, 16)) : c.match(/\d+/g).slice(0, 3).map(Number)));
  return {
    window,
    title,
    ...Object.fromEntries(Object.entries(COLOURS).map(([css, fn]) => [css, colour(fn)])),
    selected: ink(selected),
    'tile-fill': ink(tile),
    'folder-tile': ink(folderTile),
    bubble: [mix(accentDark, 255, darkBase, darkAccent), mix(accentLight, 0, lightBase, lightAccent)],
    ...menuColours(),
  };
}

export function sizes() {
  return Object.fromEntries(Object.entries(SIZES).map(([css, from]) => [css, size(from)]));
}

/** SF Symbol name, as the Rust code says it, to the Lucide icon it draws. */
export function symbols() {
  const found = {};
  for (const [, names, icon] of source(ICONS).matchAll(/^\s*((?:"[^"]+"\s*\|?\s*)+)=> IconName::(\w+),/gm)) {
    for (const [, name] of names.matchAll(/"([^"]+)"/g)) found[name] = icon;
  }
  return found;
}

/** Usage's honey pot, which the bar draws in place of an icon: its outline and the inside of it. */
export function honeyPot() {
  const [outline] = inline('gpui/src/usage.rs', /const POT: &\[u8\] = br#"<svg[^>]*>([\s\S]*?)<\/svg>"#/, 'the honey pot');
  const [inside] = outline.match(/<path[^>]*>/) ?? [];
  if (!inside) throw new Error('mock-kit: the honey pot in desktop/gpui/src/usage.rs has no body to fill');
  return { outline, inside };
}

/** Every `IconName::X` the desktop app's own code draws (`ALL` is the list of them, not one). */
export function usedIcons() {
  const names = new Set();
  const read = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) read(file);
      else if (entry.name.endsWith('.rs')) for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/\bIconName::(?!ALL\b)([A-Z]\w*)/g)) names.add(name);
    }
  };
  read(path.join(ROOT, 'desktop/gpui/src'));
  return [...names].sort();
}

/** The left bar's buttons in order: { label, symbol, foot }. */
export function leftBar() {
  const rust = source(LEFT_BAR);
  const [all] = inline(LEFT_BAR, /const ALL: \[Self; \d+\] = \[([\s\S]*?)\];/, "the left bar's order");
  const [labels] = inline(LEFT_BAR, /fn label\([\s\S]*?match self \{([\s\S]*?)\n {8}\}/, "the left bar's names");
  const [icons] = inline(LEFT_BAR, /fn symbol\([\s\S]*?match self \{([\s\S]*?)\n {8}\}/, "the left bar's icons");
  const arm = (arms, key) => {
    const found = arms.match(new RegExp(`Self::${key} => ("[^"]+"|crate::[\\w:]+)`));
    if (!found) throw new Error(`mock-kit: no ${key} in desktop/${LEFT_BAR}`);
    if (found[1].startsWith('"')) return found[1].slice(1, -1);
    const [, module, name] = found[1].split('::');
    return inline(`core/src/${module}.rs`, new RegExp(`const ${name}: &str = "([^"]+)"`), name)[0];
  };
  const keys = [...all.matchAll(/Self::(\w+)/g)].map(([, key]) => key);
  if (!rust.includes('Threads and Settings always show')) throw new Error(`mock-kit: check which buttons always show in desktop/${LEFT_BAR}`);
  return [
    { label: 'Threads', symbol: 'bubble.left.and.bubble.right', foot: false },
    ...keys.map((key) => ({ label: arm(labels, key), symbol: arm(icons, key), foot: key === 'Updates' || key === 'Usage' })),
    { label: 'Settings', symbol: 'gearshape', foot: true },
  ];
}
