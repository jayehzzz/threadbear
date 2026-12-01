// Inspect compressed metadata without decoding pixels. Bounds cover composed
// canvases too: a tiny animation rectangle can retain a full canvas per frame.
export const IMAGE_BUDGET = { pixels: 16 * 1024 * 1024, frames: 120, totalPixels: 64 * 1024 * 1024, pixelsPerSecond: 64 * 1024 * 1024 } as const;
export type BudgetedImage = { mediaType: string; width: number; height: number; decodedPixels: number };

export function imageBudget(bytes: Uint8Array): BudgetedImage | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, n: number) => String.fromCharCode(...bytes.subarray(at, at + n));
  const u16 = (at: number, little = false) => view.getUint16(at, little);
  const u32 = (at: number, little = false) => view.getUint32(at, little);
  const u24 = (at: number) => bytes[at] + bytes[at + 1] * 256 + bytes[at + 2] * 65536;
  let width = 0;
  let height = 0;
  let frames = 0;
  let fast = false;
  const size = (w: number, h: number) => Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0 && w <= 8192 && h <= 8192 && w * h <= IMAGE_BUDGET.pixels;
  const frame = (w: number, h: number, delayMs: number) => {
    frames++;
    fast ||= width * height * 1000 / Math.max(10, delayMs) > IMAGE_BUDGET.pixelsPerSecond;
    return size(w, h) && w <= width && h <= height && frames <= IMAGE_BUDGET.frames && width * height * frames <= IMAGE_BUDGET.totalPixels;
  };
  try {
    let mediaType: string;
    if (bytes.length >= 24 && u32(0) === 0x89504e47 && u32(4) === 0x0d0a1a0a) {
      mediaType = 'image/png'; width = u32(16); height = u32(20);
      if (!size(width, height)) return null;
      let advertised: number | undefined;
      for (let at = 8; at + 12 <= bytes.length;) {
        const n = u32(at); const kind = ascii(at + 4, 4);
        if (n > bytes.length - at - 12) return null;
        if (kind === 'IHDR' && at !== 8) return null;
        if (kind === 'acTL') {
          if (n !== 8 || advertised !== undefined) return null;
          advertised = u32(at + 8);
          if (!advertised || advertised > IMAGE_BUDGET.frames || advertised * width * height > IMAGE_BUDGET.totalPixels) return null;
        }
        if (kind === 'fcTL') {
          if (n !== 26 || advertised === undefined) return null;
          const w = u32(at + 12); const h = u32(at + 16);
          if (u32(at + 20) + w > width || u32(at + 24) + h > height || !frame(w, h, u16(at + 28) * 1000 / (u16(at + 30) || 100))) return null;
        }
        at += n + 12;
      }
      if (advertised !== undefined && frames !== advertised) return null;
    } else if (bytes.length >= 13 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) {
      mediaType = 'image/gif'; width = u16(6, true); height = u16(8, true);
      if (!size(width, height)) return null;
      let at = 13 + ((bytes[10] & 128) ? 3 * (2 ** ((bytes[10] & 7) + 1)) : 0);
      let delay = 0;
      const blocks = () => {
        for (;;) {
          if (at >= bytes.length) return false;
          const n = bytes[at++];
          if (!n) return true;
          if (n > bytes.length - at) return false;
          at += n;
        }
      };
      let ended = false;
      while (at < bytes.length) {
        const kind = bytes[at++];
        if (kind === 0x3b) { ended = true; break; }
        if (kind === 0x21) {
          const label = bytes[at++];
          if (label === 0xf9) { if (bytes[at] !== 4 || at + 6 > bytes.length) return null; delay = u16(at + 2, true) * 10; }
          if (!blocks()) return null;
        } else if (kind === 0x2c) {
          if (at + 9 >= bytes.length) return null;
          const w = u16(at + 4, true); const h = u16(at + 6, true);
          if (u16(at, true) + w > width || u16(at + 2, true) + h > height || !frame(w, h, delay)) return null;
          const flags = bytes[at + 8];
          at += 9 + ((flags & 128) ? 3 * (2 ** ((flags & 7) + 1)) : 0);
          at++; // LZW minimum code size, then bounded sub-blocks.
          if (!blocks()) return null;
          delay = 0;
        } else return null;
      }
      if (!ended || !frames) return null;
    } else if (bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
      mediaType = 'image/webp';
      if (u32(4, true) + 8 !== bytes.length) return null;
      let animated = false;
      const encodedSize = (kind: string, p: number, n: number) => {
        if (kind === 'VP8 ' && n >= 10 && ascii(p + 3, 3) === '\u009d\u0001\u002a') return [u16(p + 6, true) & 0x3fff, u16(p + 8, true) & 0x3fff];
        if (kind === 'VP8L' && n >= 5 && bytes[p] === 0x2f) { const bits = u32(p + 1, true); return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]; }
        return null;
      };
      for (let at = 12; at + 8 <= bytes.length;) {
        const n = u32(at + 4, true); const kind = ascii(at, 4); const p = at + 8;
        if (n > bytes.length - p) return null;
        if (kind === 'VP8X') { if (n !== 10 || width) return null; width = u24(p + 4) + 1; height = u24(p + 7) + 1; animated = !!(bytes[p] & 2); }
        if (kind === 'VP8 ' && !width) { if (n < 10) return null; width = u16(p + 6, true) & 0x3fff; height = u16(p + 8, true) & 0x3fff; }
        if (kind === 'VP8L' && !width) { if (n < 5 || bytes[p] !== 0x2f) return null; const bits = u32(p + 1, true); width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1; }
        if (kind === 'VP8 ' || kind === 'VP8L') {
          const encoded = encodedSize(kind, p, n);
          if (animated || !encoded || encoded[0] !== width || encoded[1] !== height) return null;
        }
        if (kind === 'ANMF') {
          if (!animated || n < 16 || !size(width, height)) return null;
          const w = u24(p + 6) + 1; const h = u24(p + 9) + 1;
          if (u24(p) * 2 + w > width || u24(p + 3) * 2 + h > height || !frame(w, h, u24(p + 12))) return null;
          let image = false;
          for (let sub = p + 16; sub + 8 <= p + n;) {
            const length = u32(sub + 4, true); const type = ascii(sub, 4); const data = sub + 8;
            if (length > p + n - data) return null;
            if (type === 'VP8 ' || type === 'VP8L') {
              const encoded = encodedSize(type, data, length);
              if (image || !encoded || encoded[0] !== w || encoded[1] !== h) return null;
              image = true;
            } else if (type !== 'ALPH') return null;
            sub = data + length + (length & 1);
          }
          if (!image) return null;
        }
        at = p + n + (n & 1);
      }
      if (animated && !frames) return null;
    } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      mediaType = 'image/jpeg';
      for (let at = 2; at + 4 <= bytes.length;) {
        if (bytes[at++] !== 0xff) return null;
        while (bytes[at] === 0xff) at++;
        const marker = bytes[at++];
        if (marker === 0xda || marker === 0xd9) break;
        if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const n = u16(at);
        if (n < 2 || n > bytes.length - at) return null;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          if (n < 8) return null;
          const h = u16(at + 3); const w = u16(at + 5);
          if (width && (width !== w || height !== h)) return null;
          width = w; height = h;
          if (!size(width, height)) return null;
        }
        at += n;
      }
    } else return null;
    return size(width, height) && !(frames > 1 && fast) ? { mediaType, width, height, decodedPixels: width * height * Math.max(1, frames) } : null;
  } catch { return null; }
}

// An octet-stream label cannot hide common browser-decodable image bytes.
export function hasImageSignature(b: Uint8Array): boolean {
  const brand = String.fromCharCode(...b.subarray(8, 12));
  return (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) || (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) || (b[0] === 0x42 && b[1] === 0x4d) || (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) || (String.fromCharCode(...b.subarray(4, 8)) === 'ftyp' && ['avif', 'avis', 'heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) || (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50);
}
