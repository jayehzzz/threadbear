"use node";
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { escapeHtml } from './shareCard.ts';

let renderer: Promise<void> | undefined;
export type Artwork = { fontBuffers: Uint8Array[]; icon: Uint8Array };

// Find the longest prefix that fits, preferring a word boundary. Split
// unbroken names too, and leave room for the ellipsis on the last line.
function wrapLines(text: string, limit: number, fits: (s: string) => boolean): string[] {
  const lines: string[] = [];
  while (text && lines.length < limit) {
    if (fits(text)) return [...lines, text];
    const chars = Array.from(text);
    const suffix = lines.length + 1 === limit ? '…' : '';
    let lo = 0;
    let hi = chars.length;
    while (lo + 1 < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (fits(chars.slice(0, mid).join('') + suffix)) lo = mid;
      else hi = mid;
    }
    const space = chars.lastIndexOf(' ', lo);
    const end = space > 0 ? space : Math.max(1, lo);
    lines.push(chars.slice(0, end).join('').trimEnd() + suffix);
    text = chars.slice(end).join('').trimStart();
  }
  return lines;
}

export async function drawPreview(text: { title: string; description: string }, assets: Artwork): Promise<ArrayBuffer> {
  renderer ??= readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm')).then((bytes) => initWasm(bytes));
  await renderer;
  const font = { fontBuffers: assets.fontBuffers, defaultFontFamily: 'Allo' };
  function fitsLine(value: string, size: number, weight: number) {
    const probe = new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="20000" height="140"><text y="100" font-family="Allo" font-size="${size}" font-weight="${weight}">${escapeHtml(value)}</text></svg>`, { font });
    const bounds = probe.getBBox();
    try {
      return !!bounds && bounds.width <= 665;
    } finally {
      bounds?.free();
      probe.free();
    }
  }
  const titleSize = text.title.length > 36 ? 56 : 74;
  const title = wrapLines(text.title, 3, (s) => fitsLine(s, titleSize, 700));
  const description = wrapLines(text.description, title.length === 3 ? 2 : 3, (s) => fitsLine(s, 32, 400));
  const titleHeight = titleSize * 1.12;
  const height = title.length * titleHeight + (description.length ? 24 + description.length * 43 : 0);
  let y = 342 - height / 2;
  function drawLines(lines: string[], size: number, weight: number, leading: number, color: string) {
    return lines.map((line) => {
      const baseline = y + size * 0.85;
      y += leading;
      return `<text x="74" y="${baseline}" font-family="Allo" font-weight="${weight}" font-size="${size}" fill="${color}">${escapeHtml(line)}</text>`;
    }).join('');
  }
  const heading = drawLines(title, titleSize, 700, titleHeight, '#f4f5ed');
  y += 24;
  const detail = drawLines(description, 32, 400, 43, '#bfd2c3');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="1200" height="630">
    <defs>
      <radialGradient id="paper" cx="92%" cy="10%" r="100%">
        <stop stop-color="#193c29"/><stop offset="1" stop-color="#0d1410"/>
      </radialGradient>
      <clipPath id="bear"><rect x="796" y="149" width="332" height="332" rx="60"/></clipPath>
    </defs>
    <rect width="1200" height="630" fill="url(#paper)"/>
    <rect width="1200" height="8" fill="#50ce80"/>
    <text x="74" y="107" font-family="Caveat" font-weight="700" font-size="54" fill="#8deca9">Threadbear</text>
    ${heading}${detail}
    <image x="796" y="149" width="332" height="332" clip-path="url(#bear)" xlink:href="data:image/png;base64,${Buffer.from(assets.icon).toString('base64')}"/>
  </svg>`;
  const card = new Resvg(svg, { font });
  try {
    const rendered = card.render();
    try {
      return Uint8Array.from(rendered.asPng()).buffer;
    } finally {
      rendered.free();
    }
  } finally {
    card.free();
  }
}
