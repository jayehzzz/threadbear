// Videos, sounds and HTML pages in design reviews (show_options): the copy
// the thread keeps, and a still of each (a sound's is its waveform). The still is the shot's `image`, which
// the window's thumbnails and side-by-side cells show and which a client
// from before videos and pages shows in their place; `media` is what the
// window plays or shows on the stage (docs/protocol/events.md, "Design reviews").
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { cssUrlCaptures, cutQueryAndHash } from './linear-text.ts';
import { copyImageInto, readAudioInfo, readImageInfo, readVideoInfo } from './media.ts';
import type { ImageRef } from './protocol.ts';
import { copyRegular, openRegular, readRegular } from './fsutil.ts';

const MAC = process.platform === 'darwin';
// Longest side of a still, about what the window's stage shows.
const STILL_PX = 1600;
// What a page may bring with it from its own folder.
const maxPageAssets = 100;
const maxPageAssetBytes = 50 * 1024 * 1024;
// reviews.ts's limits for the page itself, a clip and a sound.
const maxPageBytes = 10 * 1024 * 1024;
const maxVideoBytes = 200 * 1024 * 1024;
const maxAudioBytes = 100 * 1024 * 1024;

export type ReviewMediaKind = 'video' | 'audio' | 'page';

export function copyReviewMedia(dir: string, src: string, kind: ReviewMediaKind): { image: ImageRef; media: ImageRef } {
  const media = kind === 'video' ? copyVideo(dir, src) : kind === 'audio' ? copyAudio(dir, src) : copyPage(dir, src);
  return { image: stillOf(dir, media.path, kind, kind === 'page' ? pageSizeOf(media) : undefined), media };
}

// The size a page says it's drawn at, in its viewport meta:
// <meta name="viewport" content="width=1280, height=800">. Without one it's
// laid out 1024 wide and as tall as Quick Look's still, a square, which cut
// the right side off every mockup of a window, so agents showed screenshots
// of their pages instead (Mike, 22 Dec 2026: "why can't you just use the
// HTML anyway?"). Both or neither: a width alone says nothing about shape.
export type PageSize = { width: number; height: number };
const PAGE_SIDE = { min: 160, max: 4096 };
const PAGE_TOP = 8192;
export function pageSize(html: string): PageSize | undefined {
  // The top only: that's where it belongs, and it bounds the matching. A
  // tag in a comment, a script or a stylesheet isn't one.
  const top = html.slice(0, PAGE_TOP).replace(/<!--[\s\S]*?(?:-->|$)|<(script|style|template)\b[\s\S]*?(?:<\/\1|$)/gi, '');
  let size: PageSize | undefined;
  for (const [tag] of top.matchAll(/<meta\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi)) {
    const said = new Map<string, string>();
    for (const [, name, a, b, c] of tag.slice(5).matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+?)(?=\/?>|\s)))?/g)) said.set(name!.toLowerCase(), a ?? b ?? c ?? '');
    if (said.get('name')?.trim().toLowerCase() !== 'viewport') continue;
    const sides = new Map((said.get('content') ?? '').split(/[,;]/).map((part) => part.split('=').map((s) => s.trim().toLowerCase()) as [string, string]));
    const side = (name: string) => (/^\d+$/.test(sides.get(name) ?? '') ? Number(sides.get(name)) : 0);
    const [width, height] = [side('width'), side('height')];
    const ok = (n: number) => n >= PAGE_SIDE.min && n <= PAGE_SIDE.max;
    // The last one that says a size, as a browser takes the last tag.
    if (ok(width) && ok(height)) size = { width, height };
  }
  return size;
}

/** The size the page in a file says it is, from its top alone. */
export function pageSizeIn(file: string): PageSize | undefined {
  const opened = openRegular(file);
  if (!opened) return undefined;
  try {
    const top = Buffer.alloc(Math.min(opened.size, PAGE_TOP * 2));
    return pageSize(top.subarray(0, fs.readSync(opened.fd, top, 0, top.length, 0)).toString('utf8'));
  } catch {
    return undefined;
  } finally {
    fs.closeSync(opened.fd);
  }
}

/** That size for a page from another runner, which sends none. Not when marks were drawn on a still of another shape: they'd point at the wrong things. */
export function pageSizeFor(file: string, still: ImageRef | undefined, marked: boolean): PageSize | undefined {
  const size = pageSizeIn(file);
  if (!size || !marked) return size;
  const shape = still?.width && still.height ? still.width / still.height : 0;
  return Math.abs((shape * size.height) / size.width - 1) < 0.02 ? size : undefined;
}

const pageSizeOf = (media: ImageRef): PageSize | undefined => (media.width && media.height ? { width: media.width, height: media.height } : undefined);

const AUDIO_EXT: Record<string, string> = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav' };

function copyAudio(dir: string, src: string): ImageRef {
  const info = readAudioInfo(src);
  if (!info) throw new Error(`Not a sound: ${path.basename(src)}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${crypto.randomUUID()}.${AUDIO_EXT[info.mediaType]}`);
  copyRegular(src, file, maxAudioBytes);
  return { path: file, mediaType: info.mediaType };
}

function copyVideo(dir: string, src: string): ImageRef {
  const info = readVideoInfo(src);
  if (!info) throw new Error(`Not a video: ${path.basename(src)}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${crypto.randomUUID()}.${info.mediaType === 'video/quicktime' ? 'mov' : 'mp4'}`);
  copyRegular(src, file, maxVideoBytes);
  return { path: file, mediaType: info.mediaType, ...(info.width ? { width: info.width } : {}), ...(info.height ? { height: info.height } : {}) };
}

// The page goes in a folder of its own under its own name, with the files
// beside it that it names (pictures, styles, scripts, fonts), so a mockup
// split into a few files still looks right. Only from its own folder down:
// a page naming ../../.ssh/id_rsa doesn't get a copy of it.
function copyPage(dir: string, src: string): ImageRef {
  const root = path.dirname(src);
  const into = path.join(dir, crypto.randomUUID());
  fs.mkdirSync(into, { recursive: true });
  const page = path.join(into, path.basename(src));
  // Read once, from the open file (readRegular): the path was checked
  // when the review was made, and could be a named pipe by now.
  const html = readRegular(src, maxPageBytes);
  if (!html) throw new Error(`Not a page: ${path.basename(src)}`);
  fs.writeFileSync(page, withCharset(html));
  const queue = [...namedFiles(html.toString('utf8'), root, root)];
  const seen = new Set<string>();
  const realRoot = fs.realpathSync(root);
  let bytes = 0;
  // By index, not shift(): a page naming one file a million times would
  // move the rest of the queue up once for each.
  for (let next = 0; next < queue.length && seen.size < maxPageAssets; ) {
    const file = queue[next++]!;
    if (seen.has(file)) continue;
    seen.add(file);
    let st: fs.Stats;
    try {
      // A link beside the page to somewhere else counts as somewhere else.
      if (!inside(fs.realpathSync(file), realRoot)) continue;
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile() || bytes + st.size > maxPageAssetBytes) continue;
    // What's read counts, not what the name said a moment before.
    const asset = readRegular(file, maxPageAssetBytes - bytes);
    if (!asset) continue;
    bytes += asset.length;
    const out = path.join(into, path.relative(root, file));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, asset);
    // A stylesheet names its own pictures and fonts.
    if (/\.css$/i.test(file)) for (const named of namedFiles(asset.toString('utf8'), path.dirname(file), root)) queue.push(named);
  }
  return { path: page, mediaType: 'text/html', ...pageSize(html.toString('utf8')) };
}

// A page with no charset of its own is read as Latin-1, by WebKit and by
// Quick Look making its still, so an agent's UTF-8 mockup showed ✓ as "âœ“"
// (Mike, 7 Nov). Agents write UTF-8 and rarely declare it, so a page that
// is valid UTF-8 and doesn't say otherwise gets the declaration added in
// its copy: after the doctype, which must come first or the page drops
// into quirks mode.
export function withCharset(bytes: Buffer): Buffer {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes; // a BOM says it already
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return bytes; // some other encoding: leave it to the page
  }
  // Browsers look for the declaration in the first 1024 bytes.
  if (/<meta[^>]+charset/i.test(text.slice(0, 1024))) return bytes;
  const meta = '<meta charset="utf-8">';
  const doctype = /^\s*<!doctype[^>]*>/i.exec(text);
  return Buffer.from(doctype ? doctype[0] + meta + text.slice(doctype[0].length) : meta + text, 'utf8');
}

// Local files named in markup or CSS, resolved from `base`, kept only when
// they're inside `root`. Links to other pages aren't followed.
export function namedFiles(text: string, base: string, root: string): string[] {
  const refs: string[] = [];
  // Quoted or bare: `<link rel=stylesheet href=base.css>` is a stylesheet
  // too, and missing it showed Mike a review's pages unstyled (19 Nov).
  for (const m of text.matchAll(/\b(?:src|href|poster|data)\s*=\s*(?:["']([^"']+)["']|([^\s"'<>=`]+))/gi)) refs.push(m[1] ?? m[2]);
  // Loops, not push(...): a page of millions of names overflowed the stack.
  for (const m of text.matchAll(/\bsrcset\s*=\s*(?:["']([^"']+)["']|([^\s"'<>=`]+))/gi)) for (const s of (m[1] ?? m[2]).split(',')) refs.push(s.trim().split(/\s+/)[0]);
  // `url(...)` and a query or hash cut off are read in one pass each
  // (linear-text.ts): as regexes, a page of `url(` and spaces, or a name
  // of `?` after `?`, took time in the square of its length, on the
  // runner's one event loop (Daybreak, 7 Nov 2026).
  for (const ref of cssUrlCaptures(text)) refs.push(ref);
  for (const m of text.matchAll(/@import\s+["']([^"']+)["']/gi)) refs.push(m[1]);
  const files: string[] = [];
  for (const raw of refs) {
    const ref = cutQueryAndHash(raw.trim());
    // An address with a scheme (https:, data:, mailto:) or from the root isn't a file beside the page.
    if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('/') || /\.html?$/i.test(ref)) continue;
    let name: string;
    try {
      name = decodeURIComponent(ref);
    } catch {
      name = ref;
    }
    const file = path.resolve(base, name);
    if (inside(file, root)) files.push(file);
  }
  return files;
}

function inside(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// A still of the video, sound or page, copied in as a picture. Quick Look
// on a Mac (a frame of a video, the top of a page); ffmpeg for a video
// elsewhere, and for a sound its waveform (Quick Look's is a music note);
// a plain dark card when none can, so the review still opens.
function stillOf(dir: string, file: string, kind: ReviewMediaKind, size?: PageSize): ImageRef {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(dir, '.still-'));
  try {
    const made = kind === 'audio' ? stills.ffmpegWaveform(file, tmp) : (MAC ? (size ? stills.sizedPage(file, tmp, size) : stills.quickLook(file, tmp)) : undefined) ?? (kind === 'video' ? stills.ffmpegFrame(file, tmp) : undefined);
    if (made) return copyImageInto(dir, made);
    const card = path.join(tmp, 'card.png');
    // In a sized page's own shape, which the pane gives the page.
    fs.writeFileSync(card, size ? solidPng(Math.round(size.width / 4), Math.round(size.height / 4), [24, 24, 27]) : solidPng(16, 9, [24, 24, 27]));
    return copyImageInto(dir, card);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The makers of stills, an object so a test can stand in for them.
export const stills = { quickLook, sizedPage, ffmpegFrame, ffmpegWaveform };

function quickLook(file: string, out: string): string | undefined {
  try {
    // A real clip or page takes about 0.1 s; a broken clip hangs Quick
    // Look for good, and this blocks the runner, so it's cut short.
    execFileSync('/usr/bin/qlmanage', ['-t', '-s', String(STILL_PX), '-o', out, file], { stdio: 'ignore', timeout: 8_000 });
  } catch {
    return undefined;
  }
  const made = path.join(out, path.basename(file) + '.png');
  return readImageInfo(made)?.width ? made : undefined;
}

// Quick Look draws any page in a 1024 pt square. So a page with a size goes
// in a frame that size, scaled to fit the middle of the square, and the bars
// either side are cut off. The frame's page sits beside the real one when that
// names files, which it finds from there. A page Quick Look is too slow for
// isn't tried again without the frame: the runner waits on it.
const QUICK_LOOK_SIDE = 1024;
function sizedPage(file: string, out: string, { width, height }: PageSize): string | undefined {
  const scale = QUICK_LOOK_SIDE / Math.max(width, height);
  const at = (side: number) => (QUICK_LOOK_SIDE - side * scale) / 2;
  const folder = path.dirname(file);
  const alone = fs.readdirSync(folder).length === 1;
  const framed = path.join(alone ? out : folder, `.still-${crypto.randomUUID()}.html`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
  } catch {
    return stills.quickLook(file, out); // some other encoding, which the frame would garble
  }
  try {
    const page = text.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    fs.writeFileSync(framed, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}iframe{position:absolute;border:0;width:${width}px;height:${height}px;left:${at(width)}px;top:${at(height)}px;transform:scale(${scale});transform-origin:0 0}</style><iframe srcdoc="${page}"></iframe>`);
    const square = quickLook(framed, out);
    if (!square) return undefined;
    const cut = path.join(out, 'page.png');
    const drawn = readImageInfo(square)?.width ?? 0;
    const side = (n: number) => String(Math.round((n / Math.max(width, height)) * drawn));
    execFileSync('/usr/bin/sips', ['-c', side(height), side(width), square, '--out', cut], { stdio: 'ignore', timeout: 8_000 });
    return readImageInfo(cut)?.width ? cut : undefined;
  } catch {
    return undefined;
  } finally {
    fs.rmSync(framed, { force: true });
  }
}

function ffmpegFrame(file: string, out: string): string | undefined {
  const made = path.join(out, 'frame.png');
  // A second in, past a fade from black, or the first frame of a shorter clip.
  for (const at of ['1', '0']) {
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', at, '-i', file, '-frames:v', '1', made], { stdio: 'ignore', timeout: 30_000 });
    } catch {
      continue;
    }
    if (readImageInfo(made)?.width) return made;
  }
  return undefined;
}

// A sound's waveform, light on the dark of the card, at a still's size.
function ffmpegWaveform(file: string, out: string): string | undefined {
  const made = path.join(out, 'wave.png');
  const graph = `[0:a:0]aformat=channel_layouts=mono,showwavespic=s=${STILL_PX - 160}x620:colors=0xd4d4d8:scale=sqrt[w];color=c=0x18181b:s=${STILL_PX}x900[bg];[bg][w]overlay=80:140:format=auto`;
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-filter_complex', graph, '-frames:v', '1', made], { stdio: 'ignore', timeout: 30_000 });
  } catch {
    return undefined;
  }
  return readImageInfo(made)?.width ? made : undefined;
}

// A PNG of one colour, for the card in place of a still.
function solidPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3);
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
