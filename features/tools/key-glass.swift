// Real key presses timed to the glass, for typing-perf.ts, the way ADEMark's
// typing-lag test (A8) times them: posts `count` letters through the window
// server to whatever has the keyboard, one every `every` ms with up to
// `jitter` (a share of it) either way, records a strip of the screen with
// ScreenCaptureKit at the screen's refresh, and for each key says how long
// after it was posted the strip first showed something it hadn't in the
// 1.2 s before (in at least 3 columns), so a blinking caret doesn't count.
// Each time is to within a refresh. Takes the keyboard and needs Screen
// Recording: Tinker Desk's desktop only, never Mike's (AGENTS.md).
//
//   key-glass <count> <every ms> <jitter, 0 to 1> <x> <y> <w> <h>
//
// The strip is in screen points from the top left. Each line out:
// "<posted ns> <ms to the glass, or -1>", the ns on CLOCK_UPTIME_RAW (the
// clock macOS stamps events with, and the app's input probe reads).
import AppKit
import CoreMedia
import ScreenCaptureKit

let a = CommandLine.arguments
let count = Int(a[1])!, every = Double(a[2])!, jitter = Double(a[3])!
let strip = CGRect(x: Double(a[4])!, y: Double(a[5])!, width: Double(a[6])!, height: Double(a[7])!)
// "ademarkqz", ADEMark's probe letters, as US key codes.
let codes: [CGKeyCode] = [0, 2, 14, 46, 0, 15, 40, 12, 6]
let source = CGEventSource(stateID: .hidSystemState)

func key(_ code: CGKeyCode, _ down: Bool) {
    guard let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { return }
    // No modifiers, whatever the session holds: a stuck Command (Tinker
    // Desk, 4 Dec) made the probe's "q" a Command-Q, which quit the app.
    e.flags = []
    e.post(tap: .cghidEventTap)
}

final class Watcher: NSObject, SCStreamOutput {
    let lock = NSLock()
    /// Each frame's column sums, newest last, with when it was on screen
    /// (mach time), as far back as 1.2 s before the key being timed.
    var frames: [(at: UInt64, columns: [Int])] = []
    /// The key being timed: when it was posted, the frames before it, and
    /// when the strip first showed something new after it.
    var armedAt: UInt64 = .max
    var before: [[Int]] = []
    var changedAt: UInt64?

    func columns(_ buffer: CVPixelBuffer) -> [Int] {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let base = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
        let row = CVPixelBufferGetBytesPerRow(buffer), w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer)
        var out = [Int](repeating: 0, count: w)
        for y in 0..<h {
            let line = base + y * row
            for x in 0..<w {
                let p = line + x * 4
                out[x] += Int(p[0]) + Int(p[1]) + Int(p[2])
            }
        }
        return out
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let buffer = CMSampleBufferGetImageBuffer(sample) else { return }
        // A frame ScreenCaptureKit repeats because nothing changed has no
        // new pixels to show.
        if let info = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let raw = info.first?[.status] as? Int, SCFrameStatus(rawValue: raw) != .complete {
            return
        }
        let shown = CMClockConvertHostTimeToSystemUnits(CMSampleBufferGetPresentationTimeStamp(sample))
        let now = columns(buffer)
        lock.lock(); defer { lock.unlock() }
        if changedAt == nil, shown >= armedAt, !before.isEmpty {
            // New against every frame of the 1.2 s before the key.
            let new = before.allSatisfy { old in
                zip(old, now).reduce(0) { $0 + (abs($1.0 - $1.1) > 90 ? 1 : 0) } >= 3
            }
            if new { changedAt = shown }
        }
        frames.append((shown, now))
        let keep = shown > ms(1200) ? shown - ms(1200) : 0
        frames.removeAll { $0.at < keep }
    }
}

let timebase: mach_timebase_info_data_t = { var tb = mach_timebase_info_data_t(); mach_timebase_info(&tb); return tb }()
func ms(_ v: Double) -> UInt64 { UInt64(v * 1e6 * Double(timebase.denom) / Double(timebase.numer)) }
func toMs(_ t: UInt64) -> Double { Double(t) * Double(timebase.numer) / Double(timebase.denom) / 1e6 }

let done = DispatchSemaphore(value: 0)
Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let display = content.displays.first { CGDisplayBounds($0.displayID).contains(strip.origin) } ?? content.displays[0]
        let bounds = CGDisplayBounds(display.displayID)
        let scale = Double(CGDisplayPixelsWide(display.displayID)) / bounds.width
        let config = SCStreamConfiguration()
        config.sourceRect = strip.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
        config.width = Int(strip.width * scale)
        config.height = Int(strip.height * scale)
        config.minimumFrameInterval = CMTime(value: 1, timescale: 120)
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = false
        config.queueDepth = 8
        let watcher = Watcher()
        let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: config, delegate: nil)
        try stream.addStreamOutput(watcher, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
        try await stream.startCapture()
        try await Task.sleep(nanoseconds: 1_300_000_000)
        var out = ""
        for i in 0..<count {
            let code = codes[i % codes.count]
            let at = mach_absolute_time()
            watcher.lock.withLock {
                watcher.before = watcher.frames.map(\.columns)
                watcher.changedAt = nil
                watcher.armedAt = at
            }
            let posted = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
            key(code, true)
            try await Task.sleep(nanoseconds: 30_000_000)
            key(code, false)
            let wait = every * (1 + Double.random(in: -jitter...jitter)) - 30
            try await Task.sleep(nanoseconds: UInt64(max(0, wait) * 1e6))
            let changed = watcher.lock.withLock { () -> UInt64? in
                let c = watcher.changedAt
                watcher.armedAt = .max
                return c
            }
            out += String(format: "%llu %.1f\n", posted, changed.map { toMs($0) - toMs(at) } ?? -1)
        }
        try await stream.stopCapture()
        print(out, terminator: "")
        done.signal()
    } catch {
        // No Screen Recording, no display: say so rather than wait forever.
        FileHandle.standardError.write("key-glass: \(error)\n".data(using: .utf8)!)
        exit(1)
    }
}
done.wait()
