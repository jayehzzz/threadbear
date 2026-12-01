import Foundation

/// One of whisper.cpp's segments, as `MadeUpWords` needs it.
public struct WhisperSegment: Sendable, Equatable {
    public var text: String
    /// Where it starts and ends in the clip, in seconds.
    public var start: Double
    public var end: Double
    /// How sure Whisper was of each of its text tokens, special tokens left out.
    public var tokenProbs: [Double]

    public init(text: String, start: Double, end: Double, tokenProbs: [Double]) {
        self.text = text
        self.start = start
        self.end = end
        self.tokenProbs = tokenProbs
    }
}

/// Words Whisper makes up over silence: "Thank you.", "Okay.", "Thanks for
/// watching", "you". Mike pauses before tapping the mic off, and whisper.cpp
/// adds a segment of its own over that pause, after the real dictation.
///
/// Ported from Voice Type on the Mac (mikerosoft-tools, voice-type/native,
/// AudioGate.swift: `droppingSilentEnding`, `isLongNearSilentClip`,
/// `isSilenceHallucination`), where it was worked out on 1,865 saved
/// recordings. Trimming the silence before Whisper was tried there first and
/// only fixed 5 of 12, so this looks at what Whisper typed and where, and at
/// the audio under it.
///
/// The Mac's levels came from a Yeti mic and there's no archive of phone
/// recordings to tune on, so the phone leans on the relative checks (the
/// ending far quieter than the speech before it, Whisper unsure of it) and
/// keeps the absolute line only as a looser backstop: see `endingMaxPeak`.
public enum MadeUpWords {
    public static let sampleRate = 16_000

    /// What Whisper makes up for a clip with nothing in it, lower case,
    /// punctuation dropped: YouTube sign-offs from its training data, and
    /// "you". A quiet real "Sure." or "Okay." is deliberately not here.
    public static let silencePhrases: Set<String> = [
        "you", "thank you", "thanks", "thank you very much", "thank you so much",
        "thanks for watching", "thank you for watching", "thank you so much for watching",
        "thanks for watching and see you next time", "please subscribe", "bye", "bye bye",
        "subtitles by the amara org community",
    ]

    /// The silence phrases plus "Okay.", which Whisper also tacks onto the end
    /// of a real dictation. Not used for whole clips, where a quiet real
    /// "Okay." on its own is a dictation.
    public static let endingPhrases: Set<String> = silencePhrases.union(["okay", "ok"])

    /// The audio from where a made-up ending starts to the end of the clip
    /// has to stay under this, and under `endingMaxPeakRatio` of the
    /// dictation's own peak, for it to be dropped.
    ///
    /// The Mac uses 0.008, its Yeti's room level. The phone's mic (measurement
    /// mode, no automatic gain) is untuned, so this is the line the phone's
    /// engine already draws between near silence and something to hear
    /// (WhisperEngine.run's 0.01): a quiet room is well under it. It's kept,
    /// rather than leaving it all to the ratio, because a single pop ("p"
    /// into the mic) can set the speech's peak far above its usual level, and
    /// the ratio alone would then call real but quieter last words made up.
    /// A cross-lab review (1 Dec 2026) found 0.02 let that happen to quiet
    /// real words. Somewhere loud (a street, a car) the pause can be over it,
    /// and the made-up words stay, as they did before.
    public static let endingMaxPeak: Float = 0.01
    public static let endingMaxPeakRatio: Float = 0.15
    /// Whisper is sure of a real word. Its made-up endings on the Mac started
    /// at 13 to 69%.
    public static let endingMaxFirstTokenProb = 0.75
    /// Whisper starts a made-up segment where the last real one ended, so its
    /// first moments can still hold the end of the real sentence. Only
    /// skipped for `endingPhrases`, and counted from where the segment before
    /// ended (the Mac counts from the made-up one's start), so one Whisper
    /// put well after the speech isn't skipped into the tap.
    public static let endingGraceSec = 0.2
    /// Left out when measuring the pause: the tap on the mic button that ends
    /// the recording can thump the phone's mic in its last moments, which a
    /// key coming up on the Mac never did.
    public static let tapSec = 0.15
    /// Less pause than this left to measure, and the segment before decides,
    /// as what it measures covers this one too. Kept if that one stays.
    public static let minMeasuredSec = 0.1

    /// A clip of a second or more that never got this loud, the tap left out,
    /// is near silent, and is dropped if Whisper only typed a silence phrase
    /// for it. The engine's own guard drops a whole clip under 0.01 before
    /// Whisper; this catches one only the tap's thump took over it. No higher,
    /// as there's no confidence check here: a real quiet "Thank you." on its
    /// own would go too (a cross-lab review found that at 0.02).
    public static let nearSilentMaxPeak: Float = 0.01
    public static let nearSilentMinSec = 1.0

    /// The text to type: Whisper's segments without what it made up over the
    /// silence at the end, or "" for a near-silent clip it only made up words for.
    public static func keptText(_ segments: [WhisperSegment], samples: [Float]) -> String {
        let text = join(droppingSilentEnding(segments, samples: samples))
        if isLongNearSilentClip(samples), isSilenceHallucination(text) { return "" }
        return text
    }

    static func join(_ segments: [WhisperSegment]) -> String {
        segments.map(\.text).joined().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The segments without those Whisper made up at the end of a real
    /// dictation: after other text, Whisper under 75% sure of its first
    /// token, and the audio from its start (for the stock phrases, from 0.2 s
    /// after the segment before ended) to the tap never above the room.
    public static func droppingSilentEnding(_ segments: [WhisperSegment], samples: [Float]) -> [WhisperSegment] {
        let end = max(0, samples.count - sampleCount(tapSec))
        // Whisper's empty segments carry nothing; look past them.
        let real = segments.indices.filter { !segments[$0].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        var cut = segments.count
        // From the last, and only with real text before: a whole clip that's
        // silent is isLongNearSilentClip's job.
        var k = real.count - 1
        while k >= 1 {
            let last = segments[real[k]]
            let previous = segments[real[k - 1]]
            guard last.start.isFinite, previous.end.isFinite,
                  let first = last.tokenProbs.first, first < endingMaxFirstTokenProb else { break }
            let start = sampleIndex(last.start, in: samples)
            let text = last.text.trimmingCharacters(in: .whitespacesAndNewlines)
            let from = isSilenceHallucination(text, phrases: endingPhrases)
                ? max(start, sampleIndex(previous.end + endingGraceSec, in: samples)) : start
            k -= 1
            if end - from < sampleCount(minMeasuredSec) {
                // Too little to tell: the one before measures from earlier,
                // over this too, but only if some of this one's own audio is
                // before the tap. A real word said as the mic's tapped off is
                // all in the tap and would go unheard, so it stays, and with it
                // anything before. So does a made-up one Whisper put in the last
                // quarter second: the two sound the same here.
                guard end - start >= sampleCount(minMeasuredSec) else { break }
                continue
            }
            let before = peak(samples[..<start])
            let after = peak(samples[from..<end])
            guard after < endingMaxPeak, after < endingMaxPeakRatio * before else { break }
            cut = real[k + 1]
        }
        return Array(segments[..<cut])
    }

    /// A second or more that never got louder than `nearSilentMaxPeak`, the
    /// tap at the end left out.
    public static func isLongNearSilentClip(_ samples: [Float]) -> Bool {
        let seconds = Double(samples.count) / Double(sampleRate)
        guard seconds >= nearSilentMinSec else { return false }
        return peak(samples[..<max(0, samples.count - sampleCount(tapSec))]) < nearSilentMaxPeak
    }

    /// True when `text` is only Whisper's silence phrases (once or repeated),
    /// or is mostly not Latin letters (punctuation, "!", or a stray "C Надо";
    /// Whisper is told the speech is English).
    public static func isSilenceHallucination(_ text: String, phrases: Set<String> = silencePhrases) -> Bool {
        let scalars = text.lowercased().unicodeScalars
        // Digits count as words: "42" on its own is a dictation.
        let latin = scalars.filter { ("a"..."z").contains($0) || ("\u{E0}"..."\u{FF}").contains($0) || ("0"..."9").contains($0) }.count
        let otherLetters = scalars.filter { CharacterSet.letters.contains($0) }.count - latin
        guard latin > 0, latin >= otherLetters else { return true }
        let words = scalars
            .map { CharacterSet.letters.contains($0) || CharacterSet.decimalDigits.contains($0) || $0 == "'" ? Character($0) : " " }
            .split(separator: " ").map { String($0).replacingOccurrences(of: "'", with: "") }.filter { !$0.isEmpty }
        // Longest phrase first, so "thank you very much" isn't read as "thank you" + junk.
        let phrases = phrases.map { $0.split(separator: " ").map(String.init) }.sorted { $0.count > $1.count }
        var rest = words[...]
        while !rest.isEmpty {
            guard let phrase = phrases.first(where: { rest.starts(with: $0) }) else { return false }
            rest = rest.dropFirst(phrase.count)
        }
        return true
    }

    private static func sampleCount(_ seconds: Double) -> Int { Int(seconds * Double(sampleRate)) }

    /// Where `seconds` falls in the clip, held to it. Finite seconds only.
    private static func sampleIndex(_ seconds: Double, in samples: [Float]) -> Int {
        Int(min(Double(samples.count), max(0, seconds * Double(sampleRate))))
    }

    private static func peak(_ samples: ArraySlice<Float>) -> Float {
        samples.reduce(Float(0)) { max($0, abs($1)) }
    }
}
