import Foundation

/// Whether a reply's MP4 or QuickTime video, or a review's clip or sound, is
/// a size and kind the phone may decode, read from its boxes before
/// AVFoundation sees it. AVAssetImageGenerator's `maximumSize` only scales a
/// frame once it's decoded, at whatever size the file says, and a small file
/// can say 30000 pixels square (Daybreak, 11 Dec 2026). Every track's shown
/// size (tkhd) and every picture track's coded size (each stsd sample entry)
/// has to be within the budget, every picture track's codec one whose
/// decoders have limits of their own (H.264, HEVC, Dolby Vision, AV1; never
/// Photo-PNG, Photo-JPEG or ProRes, which decode whatever their frames say),
/// the picture tracks' coded pixels together within the budget too, the boxes
/// have to add up, with one moov and no compressed or reference movie, and a
/// video needs a shown picture track. The same rule as the runner's
/// `runner/src/video-budget.ts` and Android's VideoBudget.kt
/// (shared/cases/video-dimensions.json), here for what another Mac uploads.
public enum VideoBudget {
    public static let maxSide = 8192
    public static let maxPixels = 8192 * 4320

    static let codecs: Set<UInt32> = fourccs(["avc1", "avc3", "hvc1", "hev1", "dvh1", "dvhe", "dva1", "dvav", "av01"])
    /// Picture codecs a decoder would take: a track with one is a picture track
    /// whatever its handler says, and any not in `codecs` is refused.
    static let pictureFormats: Set<UInt32> = codecs.union(fourccs([
        "avc2", "avc4", "hvc2", "hev2", "dav1", "vp08", "vp09", "vvc1", "vvi1", "apv1", "mp4v", "encv", "resv", "s263", "h263", "H263",
        "jpeg", "mjpa", "mjpb", "mjp2", "png ", "tiff", "gif ", "bmp ", "rle ", "rpza", "cvid", "smc ", "8BPS", "SVQ1", "SVQ3", "dvc ", "dvcp",
        "apcn", "apch", "apcs", "apco", "ap4h", "ap4x", "raw ", "2vuy", "yuv2", "v210",
    ]))
    /// Picture tracks' handlers: video, which is shown and has to have a shown
    /// size, and HEIF's pictures and auxiliary video (depth, alpha), which
    /// aren't shown, so their tkhd may be 0 x 0 (an iPhone's Cinematic clips).
    static let shownHandler = fourcc("vide")
    static let hiddenHandlers: Set<UInt32> = fourccs(["pict", "auxv"])
    /// No real file has more; a crafted one could have millions to hold. Each
    /// box below a track comes once, and the file has one moov.
    static let maxTracks = 64
    static let maxEntries = 16

    public static func fits(width: Int, height: Int) -> Bool {
        width > 0 && height > 0 && width <= maxSide && height <= maxSide && width * height <= maxPixels
    }

    /// Throws `PictureDownloadError.tooManyPixels` unless `allows(data)`:
    /// called before anything hands the file to AVFoundation.
    public static func check(_ data: Data, needsPicture: Bool = true) throws {
        guard allows(data, needsPicture: needsPicture) else { throw PictureDownloadError.tooManyPixels }
    }

    /// `needsPicture: false` for a sound file (an M4A), which may have no
    /// picture track but mustn't carry one this would refuse.
    public static func allows(_ data: Data, needsPicture: Bool = true) -> Bool {
        data.withUnsafeBytes { raw in
            guard let shown = shownPictureTracks(raw) else { return false }
            return shown > 0 || !needsPicture
        }
    }

    struct Box {
        let start: Int
        let end: Int
        var format: UInt32 = 0
    }

    enum TrackKind { case shown, picture, other, bad }

    static func shownPictureTracks(_ b: UnsafeRawBufferPointer) -> Int? {
        guard let moov = boxes(b, from: 0, to: b.count, type: fourcc("moov"), limit: 1)?.first,
              let traks = boxes(b, from: moov.start, to: moov.end, type: fourcc("trak"), limit: maxTracks),
              boxes(b, from: moov.start, to: moov.end, type: fourcc("cmov"), limit: 0) != nil,
              boxes(b, from: moov.start, to: moov.end, type: fourcc("rmra"), limit: 0) != nil else { return nil }
        var shown = 0
        // The picture tracks' coded pixels together, as a player can decode
        // them all at once.
        var spent = 0
        for trak in traks {
            let kind = trackKind(b, trak, spent: &spent)
            guard spent <= maxPixels else { return nil }
            switch kind {
            case .bad: return nil
            case .shown: shown += 1
            case .picture, .other: break
            }
        }
        return shown
    }

    /// The one box of a type in another: `.some(nil)` if there's none, nil if
    /// there's more than one or the boxes don't add up.
    static func only(_ b: UnsafeRawBufferPointer, _ parent: Box?, _ type: String) -> Box?? {
        guard let parent else { return .some(nil) }
        guard let found = boxes(b, from: parent.start, to: parent.end, type: fourcc(type), limit: 1) else { return nil }
        return .some(found.first)
    }

    static func trackKind(_ b: UnsafeRawBufferPointer, _ trak: Box, spent: inout Int) -> TrackKind {
        guard let tkhd = only(b, trak, "tkhd"), let mdia = only(b, trak, "mdia") else { return .bad }
        // As shown: 16.16 fixed point, rounded up. Any track's: one that isn't a
        // picture has 0 x 0 or a size within the budget too (a text track can
        // have a width and no height).
        var shownSize = false
        if let tkhd {
            guard tkhd.start + 84 <= tkhd.end else { return .bad }
            // Version 1 has 8-byte times, which moves the rest along 12; there's no other.
            guard b[tkhd.start] <= 1 else { return .bad }
            let shift = b[tkhd.start] == 1 ? 12 : 0
            guard tkhd.start + 84 + shift <= tkhd.end else { return .bad }
            let w = (Int(u32(b, tkhd.start + 76 + shift)) + 0xFFFF) >> 16
            let h = (Int(u32(b, tkhd.start + 80 + shift)) + 0xFFFF) >> 16
            guard w <= maxSide, h <= maxSide, w * h <= maxPixels else { return .bad }
            shownSize = w > 0 && h > 0
        }
        guard let hdlr = only(b, mdia, "hdlr"), let minf = only(b, mdia, "minf"),
              let stbl = only(b, minf, "stbl"), let stsd = only(b, stbl, "stsd") else { return .bad }
        var handler: UInt32 = 0
        if let hdlr {
            guard hdlr.start + 12 <= hdlr.end else { return .bad }
            handler = u32(b, hdlr.start + 8)
        }
        var entries: [Box] = []
        if let stsd {
            guard let found = sampleEntries(b, stsd) else { return .bad }
            entries = found
        }
        if entries.contains(where: { pictureFormats.contains($0.format) && !codecs.contains($0.format) }) { return .bad }
        let shown = handler == shownHandler
        let hidden = hiddenHandlers.contains(handler)
        guard shown || hidden || entries.contains(where: { pictureFormats.contains($0.format) }) else { return .other }
        // A picture track: a shown size unless it's one that isn't shown, and
        // entries, each in a codec allowed, with a coded size within the budget.
        guard !entries.isEmpty, hidden || shownSize else { return .bad }
        var coded = 0
        for entry in entries {
            // As coded: a visual sample entry's width and height, after 8 bytes
            // of SampleEntry and 16 of VisualSampleEntry.
            guard codecs.contains(entry.format), entry.start + 28 <= entry.end else { return .bad }
            let w = Int(u16(b, entry.start + 24)), h = Int(u16(b, entry.start + 26))
            guard fits(width: w, height: h) else { return .bad }
            coded = max(coded, w * h)
        }
        spent += coded
        return shown ? .shown : .picture
    }

    /// An stsd's version and flags, a count, then exactly that many boxes
    /// filling it. An empty one is fine (a chapter track's).
    static func sampleEntries(_ b: UnsafeRawBufferPointer, _ stsd: Box) -> [Box]? {
        guard stsd.start + 8 <= stsd.end else { return nil }
        let count = Int(u32(b, stsd.start + 4))
        guard count <= maxEntries else { return nil }
        var out: [Box] = []
        var at = stsd.start + 8
        while at + 8 <= stsd.end {
            guard var entry = box(b, at: at, to: stsd.end), out.count < count else { return nil }
            entry.format = u32(b, at + 4)
            out.append(entry)
            at = entry.end
        }
        return out.count == count ? out : nil
    }

    /// The boxes of one type between two offsets, or nil if there are more
    /// than `limit` or any box there runs past the end or is shorter than its
    /// own header. Only the ones asked for are kept, and never more than the
    /// limit. Under 8 bytes left over is let go.
    static func boxes(_ b: UnsafeRawBufferPointer, from: Int, to: Int, type: UInt32, limit: Int) -> [Box]? {
        var out: [Box] = []
        var at = from
        while at + 8 <= to {
            guard let found = box(b, at: at, to: to) else { return nil }
            if u32(b, at + 4) == type {
                guard out.count < limit else { return nil }
                out.append(found)
            }
            at = found.end
        }
        return out
    }

    /// The contents of the box at `at`, or nil if it doesn't fit before `to`.
    /// A size of 1 is a 64-bit one after the type; 0 runs to the end.
    static func box(_ b: UnsafeRawBufferPointer, at: Int, to: Int) -> Box? {
        var size = Int(u32(b, at))
        var header = 8
        if size == 1 {
            guard at + 16 <= to else { return nil }
            let big = UInt64(u32(b, at + 8)) << 32 | UInt64(u32(b, at + 12))
            guard big <= UInt64(to - at) else { return nil }
            size = Int(big)
            header = 16
        } else if size == 0 {
            size = to - at
        }
        guard size >= header, at + size <= to else { return nil }
        return Box(start: at + header, end: at + size)
    }

    static func u32(_ b: UnsafeRawBufferPointer, _ at: Int) -> UInt32 {
        UInt32(b[at]) << 24 | UInt32(b[at + 1]) << 16 | UInt32(b[at + 2]) << 8 | UInt32(b[at + 3])
    }

    static func u16(_ b: UnsafeRawBufferPointer, _ at: Int) -> UInt16 {
        UInt16(b[at]) << 8 | UInt16(b[at + 1])
    }

    static func fourcc(_ s: String) -> UInt32 {
        s.unicodeScalars.reduce(0) { $0 << 8 | UInt32($1.value & 0xFF) }
    }

    static func fourccs(_ list: [String]) -> Set<UInt32> { Set(list.map(fourcc)) }
}
