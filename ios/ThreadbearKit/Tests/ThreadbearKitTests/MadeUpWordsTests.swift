import Testing
@testable import ThreadbearKit

/// Whisper's made-up "Thank you." after a pause before the mic's tapped off.
/// The first cases are Voice Type's (its SilentEndingTests), from real Mac
/// dictations; the rest are the phone's own: the tap's thump, a pop in the
/// speech, a noisy pause and a whole near-silent clip.
struct MadeUpWordsTests {
    let rate = MadeUpWords.sampleRate

    /// `seconds` of a tone peaking at `peak`, the stand-in for speech or room noise.
    func tone(_ seconds: Double, peak: Float) -> [Float] {
        (0..<Int(seconds * Double(rate))).map { $0 % 2 == 0 ? peak : -peak }
    }

    func segment(_ text: String, _ start: Double, _ end: Double, firstProb: Double) -> WhisperSegment {
        WhisperSegment(text: text, start: start, end: end, tokenProbs: [firstProb, 0.99])
    }

    // From Voice Type's recordings.

    @Test func dropsThankYouOverTheSilenceAfterThirtySeconds() {
        let samples = tone(30, peak: 0.095) + tone(2.16, peak: 0.0027)
        let segments = [
            segment(" So I'll have to fly from Perth again.", 0, 29.8, firstProb: 0.98),
            segment(" Thank you.", 30, 32.14, firstProb: 0.33),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "So I'll have to fly from Perth again.")
    }

    @Test func looksPastTheEndOfTheRealSentenceForStockPhrases() {
        // "Okay." starts at 17.5 s while "together." is still finishing.
        let samples = tone(17.6, peak: 0.099) + tone(1.42, peak: 0.003)
        let segments = [
            segment(" I think maybe we merge them together.", 0, 17.5, firstProb: 0.9),
            segment(" Okay.", 17.5, 19.02, firstProb: 0.51),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "I think maybe we merge them together.")
    }

    @Test func dropsAnySilentLowConfidenceEnding() {
        let samples = tone(9.38, peak: 0.057) + tone(1.5, peak: 0.0021)
        let segments = [
            segment(" Can you check it?", 0, 3.38, firstProb: 0.95),
            segment(" Yeah.", 9.38, 10.88, firstProb: 0.2),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Can you check it?")
    }

    @Test func dropsRepeatedMadeUpSegmentsAndEmptyOnes() {
        let samples = tone(5, peak: 0.1) + tone(3, peak: 0.002)
        let segments = [
            segment(" Ship it.", 0, 5, firstProb: 0.95),
            segment(" Thank you.", 5, 6, firstProb: 0.3),
            segment(" ", 6, 7, firstProb: 0.1),
            segment(" Thanks for watching!", 7, 8, firstProb: 0.4),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Ship it.")
    }

    @Test func keepsARealQuietYeah() {
        let samples = tone(5.24, peak: 0.059) + tone(0.52, peak: 0.04)
        let segments = [
            segment(" Ship it.", 0, 5.24, firstProb: 0.95),
            segment(" Yeah.", 5.24, 5.76, firstProb: 0.31),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Ship it. Yeah.")
    }

    @Test func keepsAnEndingWhisperIsSureOf() {
        let samples = tone(5, peak: 0.1) + tone(1, peak: 0.002)
        let segments = [
            segment(" Merge them all.", 0, 5, firstProb: 0.99),
            segment(" Thank you.", 5, 6, firstProb: 0.9),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Merge them all. Thank you.")
    }

    @Test func keepsASaidOkayAfterTheGrace() {
        let samples = tone(5, peak: 0.1) + tone(0.5, peak: 0.06) + tone(0.5, peak: 0.002)
        let segments = [
            segment(" That looks right.", 0, 5, firstProb: 0.99),
            segment(" Okay.", 5, 6, firstProb: 0.4),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "That looks right. Okay.")
    }

    @Test func keepsTheEndingOnAQuietMicrophone() {
        // Not much quieter than the speech, so it's real speech turned down.
        let samples = tone(5, peak: 0.02) + tone(1, peak: 0.006)
        let segments = [
            segment(" Same here.", 0, 5, firstProb: 0.99),
            segment(" Yes.", 5, 6, firstProb: 0.4),
        ]
        #expect(MadeUpWords.droppingSilentEnding(segments, samples: samples).count == 2)
    }

    @Test func neverDropsTheOnlySegmentOfAnAudibleClip() {
        let samples = tone(2, peak: 0.1)
        #expect(MadeUpWords.keptText([segment(" Thank you.", 0, 2, firstProb: 0.2)], samples: samples) == "Thank you.")
    }

    // The phone's own.

    @Test func theTapOnTheMicButtonDoesntCountAsSpeech() {
        // The finger on the glass thumps the mic in the last tenth of a second.
        let samples = tone(6, peak: 0.12) + tone(1.5, peak: 0.002) + tone(0.1, peak: 0.3)
        let segments = [
            segment(" Can you land that?", 0, 6, firstProb: 0.97),
            segment(" Thank you.", 6, 7.6, firstProb: 0.4),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Can you land that?")
    }

    @Test func aPopInTheSpeechDoesntMakeRealLastWordsLookSilent() {
        // A "p" into the mic at 0.9 puts quiet real words under 15% of it;
        // they're still over the room's line, so they stay. (At 0.02 they went.)
        var speech = tone(5, peak: 0.1)
        speech[8_000] = 0.9
        let samples = speech + tone(1, peak: 0.012) + tone(0.5, peak: 0.002)
        let segments = [
            segment(" Put it in the plan.", 0, 5, firstProb: 0.98),
            segment(" Then ship it.", 5, 6.5, firstProb: 0.6),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Put it in the plan. Then ship it.")
    }

    @Test func aNoisyPauseKeepsTheEndingAsBefore() {
        // Traffic at 0.03 is over the room's line: nothing's dropped.
        let samples = tone(5, peak: 0.4) + tone(2, peak: 0.03)
        let segments = [
            segment(" On my way.", 0, 5, firstProb: 0.98),
            segment(" Thank you.", 5, 7, firstProb: 0.3),
        ]
        #expect(MadeUpWords.droppingSilentEnding(segments, samples: samples).count == 2)
    }

    @Test func tooLittlePauseToMeasureKeepsTheEnding() {
        // 0.2 s of grace and 0.15 s of tap leave under 0.1 s of this 0.4 s pause.
        let samples = tone(5, peak: 0.1) + tone(0.4, peak: 0.002)
        let segments = [
            segment(" Looks good.", 0, 5, firstProb: 0.98),
            segment(" Okay.", 5, 5.4, firstProb: 0.3),
        ]
        #expect(MadeUpWords.droppingSilentEnding(segments, samples: samples).count == 2)
    }

    @Test func aNearSilentClipWithOnlyASilencePhraseIsNothing() {
        // Only the tap's thump took it over the engine's 0.01 guard.
        let samples = tone(3, peak: 0.005) + tone(0.1, peak: 0.3)
        #expect(MadeUpWords.keptText([segment(" Thank you.", 0, 3, firstProb: 0.2)], samples: samples) == "")
        #expect(MadeUpWords.keptText([segment(" you", 0, 3, firstProb: 0.2)], samples: samples) == "")
        #expect(MadeUpWords.keptText([segment(" !", 0, 3, firstProb: 0.2)], samples: samples) == "")
    }

    @Test func aNearSilentClipKeepsRealWords() {
        let samples = tone(3, peak: 0.005) + tone(0.1, peak: 0.3)
        #expect(MadeUpWords.keptText([segment(" Okay.", 0, 3, firstProb: 0.4)], samples: samples) == "Okay.")
        #expect(MadeUpWords.keptText([segment(" Sure.", 0, 3, firstProb: 0.4)], samples: samples) == "Sure.")
        #expect(MadeUpWords.keptText([segment(" 42", 0, 3, firstProb: 0.4)], samples: samples) == "42")
    }

    @Test func aRealQuietThankYouOnItsOwnStays() {
        // Over the engine's guard and the room's line: something said.
        let samples = tone(1.5, peak: 0.015)
        #expect(MadeUpWords.keptText([segment(" Thank you.", 0, 1.5, firstProb: 0.99)], samples: samples) == "Thank you.")
    }

    @Test func aMadeUpEndingPutRightAtTheTapStillGoes() {
        // Whisper starts it well after the speech: no grace to skip, so
        // there's enough pause left to measure before the tap.
        let samples = tone(5, peak: 0.15) + tone(2, peak: 0.002)
        let segments = [
            segment(" Check the PR.", 0, 5, firstProb: 0.98),
            segment(" Thank you.", 6.6, 7, firstProb: 0.3),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Check the PR.")
    }

    @Test func oneTooShortToMeasureGoesWithTheOneBefore() {
        let samples = tone(5, peak: 0.1) + tone(2.1, peak: 0.002)
        let segments = [
            segment(" Ship it.", 0, 5, firstProb: 0.98),
            segment(" Thank you.", 5, 6.8, firstProb: 0.3),
            segment(" Thank you.", 6.8, 7.1, firstProb: 0.3),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Ship it.")
    }

    @Test func aRealWordSaidAsTheMicsTappedOffStays() {
        // "No." is all in the tap's last 0.15 s, so nothing measures it.
        let samples = tone(5, peak: 0.1) + tone(2.06, peak: 0.002) + tone(0.14, peak: 0.06)
        let segments = [
            segment(" Ship it.", 0, 5, firstProb: 0.98),
            segment(" Thank you.", 5, 7.06, firstProb: 0.3),
            segment(" No.", 7.06, 7.2, firstProb: 0.4),
        ]
        #expect(MadeUpWords.keptText(segments, samples: samples).hasSuffix("No."))
    }

    @Test func theOnlyRealSegmentStaysAfterAnEmptyOne() {
        // A handling click before quiet real words: nothing before them was said.
        let samples = tone(1, peak: 0.2) + tone(1.5, peak: 0.009)
        let segments = [segment(" ", 0, 1, firstProb: 0.1), segment(" Yes.", 1, 2.5, firstProb: 0.5)]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "Yes.")
    }

    @Test func oddInputsDontCrash() {
        let nan = WhisperSegment(text: " Thank you.", start: .nan, end: .infinity, tokenProbs: [0.2])
        let segments = [segment(" Ship it.", 0, 5, firstProb: 0.98), nan]
        #expect(MadeUpWords.keptText(segments, samples: tone(6, peak: 0.1)) == "Ship it. Thank you.")
        #expect(MadeUpWords.keptText(segments, samples: []) == "Ship it. Thank you.")
        #expect(MadeUpWords.keptText([], samples: tone(2, peak: 0.002)) == "")
        let past = [segment(" Ship it.", 0, 5, firstProb: 0.98), segment(" Thank you.", 90, 95, firstProb: 0.2)]
        #expect(MadeUpWords.keptText(past, samples: tone(6, peak: 0.1)) == "Ship it. Thank you.")
    }

    @Test func aShortOrAudibleClipIsntNearSilent() {
        #expect(!MadeUpWords.isLongNearSilentClip(tone(0.9, peak: 0.002)))
        #expect(!MadeUpWords.isLongNearSilentClip(tone(3, peak: 0.05)))
        // The tap at the end doesn't make a silent clip audible.
        #expect(MadeUpWords.isLongNearSilentClip(tone(3, peak: 0.002) + tone(0.1, peak: 0.3)))
    }

    @Test func silencePhrases() {
        for text in ["Thank you.", " thank you very much", "Thanks for watching!", "you", "Thank you. Thank you.", "Bye-bye.", "!", "C Надо"] {
            #expect(MadeUpWords.isSilenceHallucination(text), "\(text)")
        }
        for text in ["Okay.", "Sure.", "Thank you for the fix.", "Yeah.", "42", "$50", "3:30"] {
            #expect(!MadeUpWords.isSilenceHallucination(text), "\(text)")
        }
        #expect(MadeUpWords.isSilenceHallucination("Okay.", phrases: MadeUpWords.endingPhrases))
    }

    @Test func joinsSegmentsAsWhisperSpacedThem() {
        let samples = tone(4, peak: 0.1)
        let segments = [segment(" One thing.", 0, 2, firstProb: 0.9), segment(" Another.", 2, 4, firstProb: 0.9)]
        #expect(MadeUpWords.keptText(segments, samples: samples) == "One thing. Another.")
    }
}
