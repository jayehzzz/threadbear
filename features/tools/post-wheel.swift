// Posts mouse-wheel notches through the window server at a screen point, as a
// notched mouse wheel sends them (line units: no phase, no precise deltas).
// Moves the real pointer, so run it on Tinker Desk's desktop, never Mike's
// (AGENTS.md, "Tests that need the real screen").
//
// usage: post-wheel <x> <y> <notches> [cmd] [then <x2> <y2> <notches2>]
//   notches  positive scrolls up (away from you), negative down
//   cmd      hold Command for the notches
//   then     without a pause, move the pointer to x2,y2 and carry on the same
//            spin there (a spin's notches arriving after the pointer has left)
//
// usage: post-wheel flick <trace.tsv> <x> <y> [move <ms> <x2> <y2>] [again <ms>]
//   Replays a recorded flick of a smooth-scrolling wheel (features/tools/
//   wheel-flick.tsv: pixel steps, a coasting tail, no phase) at its own timing.
//   move     at <ms> into the flick, move the pointer to x2,y2 (its tail goes on)
//   again    at <ms>, start a second copy of the flick wherever the pointer is,
//            on top of the first one's tail
import CoreGraphics
import Foundation

func usage() -> Never {
    FileHandle.standardError.write("usage: post-wheel <x> <y> <notches> [cmd] [then <x2> <y2> <notches2>]\n       post-wheel flick <trace.tsv> <x> <y> [move <ms> <x2> <y2>] [again <ms>]\n".data(using: .utf8)!)
    exit(2)
}

func move(_ p: CGPoint) {
    CGWarpMouseCursorPosition(p)
    CGAssociateMouseAndMouseCursorPosition(1)
    // A warp alone sends no move, and WebKit hit-tests the wheel where it last saw the pointer.
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
}

var rest = Array(CommandLine.arguments.dropFirst())
if rest.first == "flick" {
    rest.removeFirst()
    guard rest.count >= 3, let text = try? String(contentsOfFile: rest[0], encoding: .utf8),
          let x = Double(rest[1]), let y = Double(rest[2]) else { usage() }
    rest.removeFirst(3)
    let steps: [(Double, Int32)] = text.split(separator: "\n").compactMap { line in
        if line.hasPrefix("#") { return nil }
        let f = line.split(separator: "\t")
        guard f.count == 2, let t = Double(f[0]), let d = Int32(f[1]) else { return nil }
        return (t, d)
    }
    guard !steps.isEmpty else { usage() }
    var moveAt: (Double, CGPoint)?
    var againAt: Double?
    while !rest.isEmpty {
        if rest[0] == "move", rest.count >= 4, let ms = Double(rest[1]), let x2 = Double(rest[2]), let y2 = Double(rest[3]) {
            moveAt = (ms, CGPoint(x: x2, y: y2))
            rest.removeFirst(4)
        } else if rest[0] == "again", rest.count >= 2, let ms = Double(rest[1]) {
            againAt = ms
            rest.removeFirst(2)
        } else {
            usage()
        }
    }
    // Every step of both flicks, and the move, in time order.
    enum Act { case step(Int32), move(CGPoint) }
    var plan: [(Double, Act)] = steps.map { ($0.0, .step($0.1)) }
    if let a = againAt { plan += steps.map { ($0.0 + a, .step($0.1)) } }
    if let (ms, p) = moveAt { plan.append((ms, .move(p))) }
    plan.sort { $0.0 < $1.0 }
    var at = CGPoint(x: x, y: y)
    move(at)
    usleep(300_000)
    let start = DispatchTime.now().uptimeNanoseconds
    for (ms, act) in plan {
        let due = start + UInt64(ms * 1_000_000)
        let now = DispatchTime.now().uptimeNanoseconds
        if due > now { usleep(UInt32((due - now) / 1000)) }
        switch act {
        case .move(let p):
            at = p
            move(p)
        case .step(let d):
            guard let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: d, wheel2: 0, wheel3: 0) else { exit(1) }
            // A smooth-scrolling wheel's steps: continuous, no phase, no keys.
            e.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            e.location = at
            e.flags = []
            e.post(tap: .cghidEventTap)
        }
    }
    exit(0)
}
guard rest.count >= 3, let x = Double(rest[0]), let y = Double(rest[1]), let notches = Int32(rest[2]) else { usage() }
rest.removeFirst(3)
let cmd = rest.first == "cmd"
if cmd { rest.removeFirst() }
var legs: [(CGPoint, Int32)] = [(CGPoint(x: x, y: y), notches)]
if rest.first == "then" {
    guard rest.count == 4, let x2 = Double(rest[1]), let y2 = Double(rest[2]), let n2 = Int32(rest[3]) else { usage() }
    legs.append((CGPoint(x: x2, y: y2), n2))
} else if !rest.isEmpty {
    usage()
}

move(legs[0].0)
usleep(300_000)
for (i, (p, n)) in legs.enumerated() {
    if i > 0 { move(p) }
    let step: Int32 = n > 0 ? 1 : -1
    for _ in 0..<abs(n) {
        guard let e = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: step, wheel2: 0, wheel3: 0) else { exit(1) }
        e.location = p
        // Set either way: a nil source takes the session's keys, and a stuck
        // Command (Tinker Desk, 1 Dec) turned every plain notch into a zoom.
        e.flags = cmd ? .maskCommand : []
        e.post(tap: .cghidEventTap)
        usleep(60_000)
    }
}
