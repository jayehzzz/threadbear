// Whether an MP4 or QuickTime file's picture is a size, and a kind, a phone
// can decode. A reply's video goes to the iPhone and Android apps, which make
// its poster with the platform's decoder; that sizes its frames by what the
// file says, and a small file can say 30000 pixels square (Daybreak, 11 Dec
// 2026). So the file stays on the Mac unless:
// - every track's shown size (tkhd) is within the budget below;
// - every picture track's coded size (each stsd sample entry) is too, and
//   its codec is one of CODECS (H.264, HEVC, Dolby Vision, AV1), whose
//   decoders have size limits of their own: a still-picture codec in a video
//   (Photo-PNG, Photo-JPEG) or ProRes decodes whatever its frames say, so
//   those are refused on any track;
// - its boxes add up, with no compressed movie (cmov) or reference movie
//   (rmra) inside that this can't see into;
// - the picture tracks' coded pixels together are within the budget too;
// - and it has one moov, and, for a video, a shown picture track.
// The iPhone and Android kits run the same check on what another Mac sends
// (shared/cases/video-dimensions.json).
//
// The size a codec's own stream gives (an H.264 or HEVC SPS) isn't read:
// streams can carry new ones anywhere, and the phones' decoders of the codecs
// allowed hold those to their own limits.
const VIDEO_BUDGET = { side: 8192, pixels: 8192 * 4320 } as const;

// The codecs a picture track may use.
const CODECS = new Set(['avc1', 'avc3', 'hvc1', 'hev1', 'dvh1', 'dvhe', 'dva1', 'dvav', 'av01']);
// Picture codecs a decoder would take, for a track to count as a picture one
// whatever its handler says (Android's extractor goes by the codec). Any of
// them not in CODECS is refused wherever it is.
const PICTURE_FORMATS = new Set([
  ...CODECS, 'avc2', 'avc4', 'hvc2', 'hev2', 'dav1', 'vp08', 'vp09', 'vvc1', 'vvi1', 'apv1', 'mp4v', 'encv', 'resv', 's263', 'h263', 'H263',
  'jpeg', 'mjpa', 'mjpb', 'mjp2', 'png ', 'tiff', 'gif ', 'bmp ', 'rle ', 'rpza', 'cvid', 'smc ', '8BPS', 'SVQ1', 'SVQ3', 'dvc ', 'dvcp',
  'apcn', 'apch', 'apcs', 'apco', 'ap4h', 'ap4x', 'raw ', '2vuy', 'yuv2', 'v210',
]);
// Picture tracks' handlers: video, which is shown and has to have a shown
// size, and HEIF's pictures and auxiliary video (depth or alpha), which
// aren't shown, so their tkhd may be 0 x 0 (an iPhone's Cinematic clips).
const SHOWN_HANDLER = 'vide';
const HIDDEN_HANDLERS = new Set(['pict', 'auxv']);
// No real file has more; a crafted one could have millions to hold. Each
// box below a track (tkhd, mdia, hdlr, minf, stbl, stsd) comes once, and the
// file has one moov.
const MAX_TRACKS = 64;
const MAX_ENTRIES = 16;

type Box = { start: number; end: number };
type Entry = Box & { format: string };

// `needsPicture: false` for a sound file (an M4A), which may have no picture
// track but mustn't carry one this would refuse.
export function isVideoWithinBudget(bytes: Uint8Array, { needsPicture = true } = {}): boolean {
  try {
    const shown = shownPictureTracks(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return shown !== null && (shown > 0 || !needsPicture);
  } catch {
    return false; // a read past the end this missed: refused, never thrown at the upload
  }
}

// How many shown picture tracks the file has, or null to refuse it.
function shownPictureTracks(view: DataView): number | null {
  const moov = childBoxes(view, 0, view.byteLength, 'moov', 1)?.[0];
  if (!moov) return null;
  const traks = childBoxes(view, moov.start, moov.end, 'trak', MAX_TRACKS);
  if (!traks || !childBoxes(view, moov.start, moov.end, 'cmov', 0) || !childBoxes(view, moov.start, moov.end, 'rmra', 0)) return null;
  let shown = 0;
  // The picture tracks' coded pixels together, as a player can decode them
  // all at once: 64 tracks of 8K each would be 64 frames.
  const spent = { pixels: 0 };
  for (const trak of traks) {
    const kind = trackKind(view, trak, spent);
    if (kind === 'bad' || spent.pixels > VIDEO_BUDGET.pixels) return null;
    if (kind === 'shown') shown++;
  }
  return shown;
}

function fits(w: number, h: number): boolean {
  return w > 0 && h > 0 && w <= VIDEO_BUDGET.side && h <= VIDEO_BUDGET.side && w * h <= VIDEO_BUDGET.pixels;
}

function trackKind(view: DataView, trak: Box, spent: { pixels: number }): 'shown' | 'picture' | 'other' | 'bad' {
  const tkhd = only(view, trak, 'tkhd');
  const mdia = only(view, trak, 'mdia');
  if (tkhd === null || mdia === null) return 'bad';
  // As shown: 16.16 fixed point, rounded up. Any track's: one that isn't a
  // picture has 0 x 0 or a size within the budget too (a text track can
  // have a width and no height).
  let shownSize = false;
  if (tkhd) {
    if (tkhd.start + 84 > tkhd.end) return 'bad';
    // Version 1 has 8-byte times, which moves the rest along 12; there's no other.
    const version = view.getUint8(tkhd.start);
    if (version > 1) return 'bad';
    const shift = version === 1 ? 12 : 0;
    if (tkhd.start + 84 + shift > tkhd.end) return 'bad';
    const w = Math.ceil(view.getUint32(tkhd.start + 76 + shift) / 0x10000);
    const h = Math.ceil(view.getUint32(tkhd.start + 80 + shift) / 0x10000);
    if (w > VIDEO_BUDGET.side || h > VIDEO_BUDGET.side || w * h > VIDEO_BUDGET.pixels) return 'bad';
    shownSize = w > 0 && h > 0;
  }
  const hdlr = mdia && only(view, mdia, 'hdlr');
  const minf = mdia && only(view, mdia, 'minf');
  const stbl = minf && only(view, minf, 'stbl');
  const stsd = stbl && only(view, stbl, 'stsd');
  if (hdlr === null || minf === null || stbl === null || stsd === null) return 'bad';
  if (hdlr && hdlr.start + 12 > hdlr.end) return 'bad';
  const handler = hdlr ? fourcc(view, hdlr.start + 8) : '';
  const entries = stsd ? sampleEntries(view, stsd) : [];
  if (!entries) return 'bad';
  if (entries.some((e) => PICTURE_FORMATS.has(e.format) && !CODECS.has(e.format))) return 'bad';
  const shownHandler = handler === SHOWN_HANDLER;
  const hidden = HIDDEN_HANDLERS.has(handler);
  if (!shownHandler && !hidden && !entries.some((e) => PICTURE_FORMATS.has(e.format))) return 'other';
  // A picture track: a shown size unless it's one that isn't shown, and
  // entries, each in a codec allowed, with a coded size within the budget.
  if (!entries.length || (!hidden && !shownSize)) return 'bad';
  let coded = 0;
  for (const entry of entries) {
    // As coded: a visual sample entry's width and height, after 8 bytes of
    // SampleEntry and 16 of VisualSampleEntry (QuickTime's video
    // description has them in the same place).
    if (!CODECS.has(entry.format) || entry.start + 28 > entry.end) return 'bad';
    const w = view.getUint16(entry.start + 24);
    const h = view.getUint16(entry.start + 26);
    if (!fits(w, h)) return 'bad';
    coded = Math.max(coded, w * h);
  }
  spent.pixels += coded;
  return shownHandler ? 'shown' : 'picture';
}

// The one box of a type in another: the box, undefined if there's none, or
// null if there's more than one or the boxes don't add up.
function only(view: DataView, parent: Box, type: string): Box | undefined | null {
  const found = childBoxes(view, parent.start, parent.end, type, 1);
  return found ? found[0] : null;
}

// The sample entries in an stsd: version and flags, a count, then exactly
// that many boxes, which have to fill it. An empty one is fine (a chapter
// track's); a picture track needs an entry.
function sampleEntries(view: DataView, stsd: Box): Entry[] | null {
  if (stsd.start + 8 > stsd.end) return null;
  const count = view.getUint32(stsd.start + 4);
  if (count > MAX_ENTRIES) return null;
  const out: Entry[] = [];
  let at = stsd.start + 8;
  while (at + 8 <= stsd.end) {
    const box = boxAt(view, at, stsd.end);
    if (!box || out.length === count) return null;
    out.push({ ...box, format: fourcc(view, at + 4) });
    at = box.end;
  }
  return out.length === count ? out : null;
}

// The boxes of one type between two offsets, or null if there are more
// than `limit` or any box there runs past the end or is shorter than its
// own header. Only the ones asked for are kept, and never more than the
// limit, so a file of millions of tiny boxes holds nothing. Under 8 bytes
// left over is let go (QuickTime ends some lists with a 4-byte zero).
function childBoxes(view: DataView, from: number, to: number, type: string, limit: number): Box[] | null {
  const want = ((type.charCodeAt(0) << 24) | (type.charCodeAt(1) << 16) | (type.charCodeAt(2) << 8) | type.charCodeAt(3)) >>> 0;
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    const box = boxAt(view, at, to);
    if (!box) return null;
    if (view.getUint32(at + 4) === want) {
      if (out.length === limit) return null;
      out.push(box);
    }
    at = box.end;
  }
  return out;
}

// The contents of the box at `at`, or null if it doesn't fit before `to`. A
// size of 1 is a 64-bit one after the type; 0 runs to the end.
function boxAt(view: DataView, at: number, to: number): Box | null {
  let size = view.getUint32(at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > to) return null;
    const big = view.getBigUint64(at + 8);
    if (big > BigInt(to - at)) return null;
    size = Number(big);
    header = 16;
  } else if (size === 0) size = to - at;
  if (size < header || at + size > to) return null;
  return { start: at + header, end: at + size };
}

function fourcc(view: DataView, at: number): string {
  return String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
}
