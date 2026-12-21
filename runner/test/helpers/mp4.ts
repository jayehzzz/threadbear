// Small MP4 and QuickTime files, as far as the boxes the size checks read:
// ftyp, then moov > trak > tkhd and mdia > hdlr, minf > stbl > stsd. Nothing
// in them plays. For the reply video tests and shared/cases/video-dimensions.json.

export function box(type: string, ...parts: Buffer[]): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0));
  return Buffer.concat([size, Buffer.from(type, 'latin1'), ...parts]);
}

// A box with a 64-bit size, as big files write their mdat (and some, moov).
export function bigBox(type: string, ...parts: Buffer[]): Buffer {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(1);
  head.write(type, 4, 'latin1');
  head.writeBigUInt64BE(BigInt(16 + parts.reduce((n, p) => n + p.length, 0)), 8);
  return Buffer.concat([head, ...parts]);
}

export function ftyp(brand = 'isom'): Buffer {
  return box('ftyp', Buffer.from(brand.padEnd(8, '\0'), 'latin1'));
}

export function tkhd(width: number, height: number, opts: { rotated?: boolean; version?: 0 | 1 } = {}): Buffer {
  const shift = opts.version === 1 ? 12 : 0;
  const b = Buffer.alloc(84 + shift);
  b[0] = opts.version ?? 0;
  // The matrix: a and d of 1, or a quarter turn (a and d 0), and w of 1.
  if (opts.rotated) {
    b.writeInt32BE(0x10000, 44 + shift);
    b.writeInt32BE(-0x10000, 52 + shift);
  } else {
    b.writeInt32BE(0x10000, 40 + shift);
    b.writeInt32BE(0x10000, 56 + shift);
  }
  b.writeInt32BE(0x40000000, 72 + shift);
  b.writeUInt32BE(Math.round(width * 0x10000) >>> 0, 76 + shift);
  b.writeUInt32BE(Math.round(height * 0x10000) >>> 0, 80 + shift);
  return box('tkhd', b);
}

export function hdlr(handler: string): Buffer {
  const b = Buffer.alloc(25);
  b.write(handler, 8, 'latin1');
  return box('hdlr', b);
}

// A visual sample entry (avc1 and the rest): its coded width and height.
export function visualEntry(width: number, height: number, format = 'avc1'): Buffer {
  const b = Buffer.alloc(78);
  b.writeUInt16BE(1, 6); // data reference index
  b.writeUInt16BE(width, 24);
  b.writeUInt16BE(height, 26);
  b.writeUInt32BE(0x480000, 28);
  b.writeUInt32BE(0x480000, 32);
  b.writeUInt16BE(1, 40); // frame count
  b.writeUInt16BE(0x18, 74); // depth
  b.writeInt16BE(-1, 76);
  return box(format, b);
}

export function soundEntry(format = 'mp4a'): Buffer {
  const b = Buffer.alloc(28);
  b.writeUInt16BE(1, 6);
  b.writeUInt16BE(2, 16); // channels
  b.writeUInt16BE(16, 18); // sample size
  b.writeUInt32BE(44100 * 0x10000, 24);
  return box(format, b);
}

// QuickTime's timecode entry: a timescale where a picture's width would be.
export function timecodeEntry(): Buffer {
  const b = Buffer.alloc(26);
  b.writeUInt16BE(1, 6);
  b.writeUInt32BE(600, 16);
  b.writeUInt32BE(20, 20);
  b[24] = 30;
  return box('tmcd', b);
}

// A phone's metadata entry: its keys in a box of their own.
export function metadataEntry(): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt16BE(1, 6);
  return box('mebx', b, box('keys', box('\0\0\0\x01', box('keyd', Buffer.from('mdtacom.apple.quicktime.video-orientation', 'latin1')))));
}

export function stsd(entries: Buffer[], count = entries.length): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(count, 4);
  return box('stsd', head, ...entries);
}

export function trak(opts: { tkhd?: Buffer; handler?: string; stsd?: Buffer | null }): Buffer {
  const minf = box('minf', box('stbl', ...(opts.stsd === null ? [] : [opts.stsd ?? stsd([])])));
  return box('trak', ...(opts.tkhd ? [opts.tkhd] : []), box('mdia', box('mdhd', Buffer.alloc(24)), ...(opts.handler ? [hdlr(opts.handler)] : []), minf));
}

// A picture track: shown at the tkhd's size, coded at the entry's.
export function videoTrak(width: number, height: number, opts: { coded?: [number, number]; rotated?: boolean; version?: 0 | 1; handler?: string } = {}): Buffer {
  const [cw, ch] = opts.coded ?? [width, height];
  return trak({ tkhd: tkhd(width, height, opts), handler: opts.handler ?? 'vide', stsd: stsd([visualEntry(cw, ch)]) });
}

export function soundTrak(): Buffer {
  return trak({ tkhd: tkhd(0, 0), handler: 'soun', stsd: stsd([soundEntry()]) });
}

export function moov(...traks: Buffer[]): Buffer {
  return box('moov', box('mvhd', Buffer.alloc(100)), ...traks);
}

// ftyp, a little mdat, then moov, as a camera writes it (or moov first, fast start).
export function mp4(traks: Buffer[], opts: { brand?: string; moovFirst?: boolean } = {}): Buffer {
  const mdat = box('mdat', Buffer.alloc(32));
  const m = moov(...traks);
  return Buffer.concat([ftyp(opts.brand), ...(opts.moovFirst ? [m, mdat] : [mdat, m])]);
}
