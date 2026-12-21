import CoreML
import Foundation
import UIKit
import os
import ThreadbearKit
import whisper

/// whisper.cpp, its encoder on the Neural Engine (Core ML) once that's
/// downloaded and on the GPU until then, with the decoding settings Voice Type on the Mac
/// uses (its WhisperEngine, which matched what its benchmark measured), less
/// the word list, which lives on the Mac and isn't in this public repo.
///
/// One serial queue owns the context. Loading takes a few seconds, so it
/// starts when a box with the mic opens (Dictation.prepare) and stays until
/// the app goes to the background or memory runs short.
nonisolated final class WhisperEngine: @unchecked Sendable {
    static let shared = WhisperEngine()

    private let queue = DispatchQueue(label: "threadbear.whisper", qos: .userInitiated)
    private var context: OpaquePointer?
    private let log = Logger(subsystem: "com.mikecann.threadbear", category: "whisper")
    /// On the queue: how long the last load took, and the last run's time,
    /// for `note`.
    private var loadMs: Int?
    private var runMs = 0
    private var loadedDuringRun = false
    /// On the queue: the context came from the weights alone, on the GPU,
    /// as the Neural Engine isn't ready for this build yet (`readyEncoder`).
    private var gpuOnly = false
    /// On the queue: the Neural Engine is being readied.
    private var readying = false
    /// On the queue: readying the encoder failed, so the GPU it is until the
    /// app next comes back to the front.
    private var encoderFailed = false
    /// The app's in the background, where nothing's readied. A lock, not the
    /// queue, so it's set at once rather than after a dictation still typing out.
    private let inBackground = OSAllocatedUnfairLock(initialState: false)
    /// On the queue: counts the app's returns to the front, so a readying that
    /// failed across a trip to the background doesn't count against this one.
    private var visit = 0
    private let readyQueue = DispatchQueue(label: "threadbear.whisper.encoder", qos: .utility)

    private init() {
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification,
                                               object: nil, queue: nil) { [weak self] _ in self?.unload() }
    }

    /// Loads the model if it isn't already. Safe to call often.
    func warm() {
        queue.async { _ = self.loaded() }
    }

    /// The model is about 2.5 GB in memory with the Neural Engine encoder, so
    /// it goes when the app goes to the background.
    func unload() {
        queue.async {
            if let context = self.context { whisper_free(context) }
            self.context = nil
            self.gpuOnly = false
        }
    }

    /// The app's gone to the background: the model goes, and no encoder is
    /// readied until it's back (Core ML's load is 1.2 GB and may use the GPU).
    func wentToBackground() {
        inBackground.withLock { $0 = true }
        unload()
    }

    /// Back in front: an encoder that failed to ready gets another go.
    func cameBack() {
        inBackground.withLock { $0 = false }
        queue.async {
            self.visit += 1
            self.encoderFailed = false
        }
    }

    /// 16 kHz mono samples in, text out ("" for nothing heard). `prompt` is
    /// the word list (DictationWords).
    func transcribe(_ samples: [Float], prompt: String? = nil) async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result { try self.run(samples, prompt: prompt) })
            }
        }
    }

    private func loaded() -> OpaquePointer? {
        if let context { return context }
        let path = WhisperModel.fileURL.path
        guard FileManager.default.fileExists(atPath: path) else { return nil }
        // The first Core ML load after an install or update took 30 s on the
        // 15 Pro Max while the Neural Engine readied the encoder for the new
        // build, against about 1 s after (Mike's first dictation sat on "Typing
        // it out" for 23 s, 18 Dec). Until it's ready, the weights alone go on
        // the GPU (about 1 s to load, 2.6 s a dictation) and the encoder is
        // readied on its own meanwhile, then swapped in.
        let encoderThere = FileManager.default.fileExists(atPath: WhisperModel.encoderURL.path)
        let weightsAlone = encoderThere && !Self.encoderReady ? Self.weightsAlone() : nil
        whisper_log_set({ _, _, _ in }, nil)
        // On the main queue, so the two land in order.
        DispatchQueue.main.async { MainActor.assumeIsolated { WhisperModel.shared.loading = true } }
        defer { DispatchQueue.main.async { MainActor.assumeIsolated { WhisperModel.shared.loading = false } } }
        let started = Date()
        var params = whisper_context_default_params()
        // The simulator's Metal can't map a buffer this big (an XPC trap in
        // MTLSimDriver), so it runs on the CPU there. Phones use the GPU.
        #if targetEnvironment(simulator)
        params.use_gpu = false
        #else
        params.use_gpu = true
        #endif
        params.flash_attn = true
        if let weightsAlone {
            context = whisper_init_from_file_with_params(weightsAlone.path, params)
            gpuOnly = context != nil
            if gpuOnly { readyEncoder() }
        }
        if context == nil { context = whisper_init_from_file_with_params(path, params) }
        // whisper.cpp won't load at all if the Core ML encoder beside the
        // weights is bad, so that goes and the GPU does it all instead. Not
        // when the weights alone failed too: that's not the encoder (memory,
        // say), and dropping it would delete a good 1.2 GB download.
        // Nor in the background, where the GPU's off limits and any load can fail.
        if context == nil, weightsAlone == nil, !inBackground.withLock({ $0 }),
           FileManager.default.fileExists(atPath: WhisperModel.encoderURL.path) {
            log.error("Whisper wouldn't load with the Core ML encoder; dropping it")
            WhisperModel.dropEncoder()
            context = whisper_init_from_file_with_params(path, params)
        }
        loadMs = Int(Date().timeIntervalSince(started) * 1000)
        log.info("Whisper loaded: \(self.context != nil) in \(Int(Date().timeIntervalSince(started) * 1000)) ms, GPU only: \(self.gpuOnly)")
        appendTiming("loaded ok=\(context != nil) in \(loadMs ?? 0)ms gpuOnly=\(gpuOnly)")
        return context
    }

    /// On the queue. Loads the Core ML encoder on its own, which readies it on
    /// the Neural Engine for this build, with the same compute units as
    /// whisper.cpp's own load (`.all`), so that finds what this readied. Then
    /// the GPU-only context goes, and the next load (about 1 s now, when the mic
    /// next starts or a dictation needs it) is the full one. Not loaded here,
    /// as this can land with the app gone to the background, where a failed
    /// load would look like a bad encoder and have it deleted.
    private func readyEncoder() {
        guard !readying, !encoderFailed, !inBackground.withLock({ $0 }) else { return }
        readying = true
        // Taken before, so an encoder replaced meanwhile isn't marked ready.
        let stamp = Self.encoderStamp
        let visit = visit
        readyQueue.async {
            // Gone to the background while this waited its turn: not now.
            if self.inBackground.withLock({ $0 }) {
                self.queue.async { self.readying = false }
                return
            }
            let started = Date()
            let failure: String? = autoreleasepool {
                let config = MLModelConfiguration()
                config.computeUnits = .all
                do {
                    _ = try MLModel(contentsOf: WhisperModel.encoderURL, configuration: config)
                    return nil
                } catch {
                    return error.localizedDescription
                }
            }
            let ms = Int(Date().timeIntervalSince(started) * 1000)
            self.queue.async {
                self.readying = false
                self.log.info("Whisper encoder readied: \(failure == nil) in \(ms) ms \(failure ?? "", privacy: .public)")
                self.appendTiming("readied encoder ok=\(failure == nil) in \(ms)ms\(failure.map { " error=\($0)" } ?? "")")
                // The GPU carries on for the rest of this run. Not dropped as a
                // bad encoder: the app going to the background mid-load could
                // fail it too, and that would delete a good 1.2 GB download.
                guard failure == nil else {
                    if visit == self.visit {
                        self.encoderFailed = true
                    } else if self.gpuOnly {
                        // It failed over a trip to the background; this visit tries again.
                        self.readyEncoder()
                    }
                    return
                }
                // Not marked (it couldn't be written, or the encoder changed):
                // keep the GPU one rather than load and ready all over again.
                guard Self.markEncoderReady(stamp), self.gpuOnly, let context = self.context else { return }
                whisper_free(context)
                self.context = nil
                self.gpuOnly = false
            }
        }
    }

    /// The weights alone in a folder of their own, linked, so whisper.cpp
    /// finds no Core ML encoder beside them and does it all on the GPU.
    private static func weightsAlone() -> URL? {
        let folder = WhisperModel.folder.appendingPathComponent("weights-alone")
        let link = folder.appendingPathComponent(WhisperModel.fileURL.lastPathComponent)
        // fileExists follows the link, so a dangling one is made again.
        if FileManager.default.fileExists(atPath: link.path) { return link }
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try? FileManager.default.removeItem(at: link)
            try FileManager.default.createSymbolicLink(at: link, withDestinationURL: WhisperModel.fileURL)
            return link
        } catch {
            return nil
        }
    }

    /// Which build and which encoder the Neural Engine was readied for: a new
    /// install or update gets a new bundle path and executable, and a fresh
    /// download a new encoder date.
    private static var encoderStamp: String {
        let fm = FileManager.default
        let executable = Bundle.main.executableURL.flatMap { try? fm.attributesOfItem(atPath: $0.path)[.modificationDate] as? Date }
        let encoder = (try? fm.attributesOfItem(atPath: WhisperModel.encoderURL.path)[.modificationDate]) as? Date
        // An iOS update clears what the Neural Engine readied too.
        return [Bundle.main.bundlePath, "\(executable?.timeIntervalSince1970 ?? 0)", "\(encoder?.timeIntervalSince1970 ?? 0)",
                ProcessInfo.processInfo.operatingSystemVersionString].joined(separator: "\n")
    }

    private static var readyMarker: URL { WhisperModel.folder.appendingPathComponent("encoder-ready") }

    private static var encoderReady: Bool {
        (try? String(contentsOf: readyMarker, encoding: .utf8)) == encoderStamp
    }

    /// Whether `stamp` is still this encoder's, and is now written down.
    private static func markEncoderReady(_ stamp: String) -> Bool {
        guard stamp == encoderStamp, FileManager.default.fileExists(atPath: WhisperModel.encoderURL.path) else { return false }
        do {
            try stamp.write(to: readyMarker, atomically: true, encoding: .utf8)
            return true
        } catch {
            return false
        }
    }

    private func run(_ samples: [Float], prompt: String?) throws -> String {
        // Under a third of a second, or near silence: nothing to hear, and
        // Whisper makes words up ("Thank you.") when given nothing.
        guard samples.count > 5_000, let peak = samples.lazy.map(abs).max(), peak > 0.01 else { return "" }
        loadedDuringRun = context == nil
        guard let context = loaded() else { throw WhisperError.notLoaded }
        let started = Date()
        var p = whisper_full_default_params(WHISPER_SAMPLING_GREEDY)
        // The A17 Pro's two fast cores; the GPU does the heavy part.
        p.n_threads = 2
        p.no_context = true
        p.no_timestamps = false
        p.single_segment = false
        p.print_special = false
        p.print_progress = false
        p.print_realtime = false
        p.print_timestamps = false
        p.suppress_blank = true
        p.suppress_nst = true
        p.temperature = 0
        p.temperature_inc = 0.2
        p.max_initial_ts = 1.0
        p.entropy_thold = 2.4
        p.logprob_thold = -1.0
        p.no_speech_thold = 0.6
        p.detect_language = false
        // Every 30 s window gets the word list, not just the first.
        p.carry_initial_prompt = true
        let tokens = promptTokens(prompt, context: context)
        let rc: Int32 = "en".withCString { language in
            p.language = language
            return tokens.withUnsafeBufferPointer { prompt in
                p.prompt_tokens = prompt.isEmpty ? nil : prompt.baseAddress
                p.prompt_n_tokens = Int32(prompt.count)
                return samples.withUnsafeBufferPointer { whisper_full(context, p, $0.baseAddress, Int32($0.count)) }
            }
        }
        guard rc == 0 else { throw WhisperError.failed(rc) }
        let eot = whisper_token_eot(context)
        let segments = (0..<whisper_full_n_segments(context)).map { i in
            WhisperSegment(
                text: String(cString: whisper_full_get_segment_text(context, i)),
                // whisper.cpp counts time in 10 ms steps.
                start: Double(whisper_full_get_segment_t0(context, i)) / 100,
                end: Double(whisper_full_get_segment_t1(context, i)) / 100,
                // Text tokens only: the special and timestamp ones come after eot.
                tokenProbs: (0..<whisper_full_n_tokens(context, i)).compactMap { j in
                    let token = whisper_full_get_token_data(context, i, j)
                    return token.id < eot ? Double(token.p) : nil
                }
            )
        }
        runMs = Int(Date().timeIntervalSince(started) * 1000)
        log.info("Whisper: \(samples.count / 16) ms of audio in \(self.runMs) ms")
        // Without the "Thank you." it makes up over the pause before the mic's
        // tapped off, or over a clip that was only the room.
        let text = MadeUpWords.keptText(segments, samples: samples)
        #if DEBUG
        // For -WhisperTestWAV: what Whisper typed before anything was dropped.
        if UserDefaults.standard.string(forKey: "WhisperTestWAV") != nil {
            FileHandle.standardError.write(Data("WHISPER-RAW: \(segments.map { "[\($0.start)-\($0.end) p0=\($0.tokenProbs.first ?? -1)]\($0.text)" }.joined())\n".utf8))
        }
        #endif
        return text
    }
}

nonisolated extension WhisperEngine {
    /// One line per dictation in Application Support/Whisper/timings.log, so
    /// how long the phone takes can be read off it later (`devicectl device
    /// copy from --domain-type appDataContainer`) rather than guessed.
    func note(audioMs: Int, tapToTextMs: Int) {
        queue.async {
            self.appendTiming("audio=\(audioMs)ms tapToText=\(tapToTextMs)ms run=\(self.runMs)ms "
                + "load=\(self.loadMs.map { "\($0)ms" } ?? "-") loadedDuringRun=\(self.loadedDuringRun) gpuOnly=\(self.gpuOnly)")
        }
    }

    /// On the queue: a dated line in timings.log.
    fileprivate func appendTiming(_ text: String) {
        let line = "\(ISO8601DateFormatter().string(from: .now)) \(text)\n"
        let url = WhisperModel.fileURL.deletingLastPathComponent().appendingPathComponent("timings.log")
        guard let handle = try? FileHandle(forWritingTo: url) else {
            try? Data(line.utf8).write(to: url)
            return
        }
        defer { try? handle.close() }
        // A few hundred dictations at most; past 64 KB it starts again.
        if (try? handle.seekToEnd()) ?? 0 > 64_000 { try? handle.truncate(atOffset: 0) }
        try? handle.write(contentsOf: Data(line.utf8))
    }

    /// With a leading space, as mlx-whisper encoded the prompts Voice Type's
    /// benchmark measured (VocabularyPrompt.tokenizerInput there).
    fileprivate func promptTokens(_ prompt: String?, context: OpaquePointer) -> [whisper_token] {
        guard let prompt else { return [] }
        let text = " " + prompt.trimmingCharacters(in: .whitespaces)
        var tokens = [whisper_token](repeating: 0, count: 512)
        let n = whisper_tokenize(context, text, &tokens, Int32(tokens.count))
        return n > 0 ? Array(tokens.prefix(Int(n))) : []
    }
}

enum WhisperError: LocalizedError {
    case notLoaded
    case failed(Int32)

    var errorDescription: String? {
        switch self {
        case .notLoaded: "Whisper couldn't load. Try Apple's dictation in Settings."
        case let .failed(rc): "Whisper stopped part way (\(rc))."
        }
    }
}

#if DEBUG
import AVFoundation

nonisolated extension WhisperEngine {
    /// `-WhisperTestWAV <path>`: transcribes a recording at launch and prints
    /// it, to check Whisper in the simulator, which has no useful mic.
    static func testFromLaunchArguments() {
        guard let path = UserDefaults.standard.string(forKey: "WhisperTestWAV") else { return }
        Task.detached {
            do {
                let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
                let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
                let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
                try file.read(into: input)
                let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(Double(file.length) * 16_000 / file.processingFormat.sampleRate) + 32)!
                var given = false
                _ = AVAudioConverter(from: file.processingFormat, to: target)!.convert(to: out, error: nil) { _, status in
                    if given { status.pointee = .endOfStream; return nil }
                    given = true
                    status.pointee = .haveData
                    return input
                }
                let samples = Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
                let started = Date()
                let prompt = await DictationWords.shared.prompt
                let text = try await shared.transcribe(samples, prompt: prompt)
                FileHandle.standardError.write(Data("WHISPER-TEST (\(Int(Date().timeIntervalSince(started) * 1000)) ms incl. load): \(text)\n".utf8))
            } catch {
                FileHandle.standardError.write(Data("WHISPER-TEST failed: \(error)\n".utf8))
            }
        }
    }
}
#endif
