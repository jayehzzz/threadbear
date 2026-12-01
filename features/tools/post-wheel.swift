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
import CoreGraphics
import Foundation

func usage() -> Never {
    FileHandle.standardError.write("usage: post-wheel <x> <y> <notches> [cmd] [then <x2> <y2> <notches2>]\n".data(using: .utf8)!)
    exit(2)
}

var rest = Array(CommandLine.arguments.dropFirst())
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

func move(_ p: CGPoint) {
    CGWarpMouseCursorPosition(p)
    CGAssociateMouseAndMouseCursorPosition(1)
    // A warp alone sends no move, and WebKit hit-tests the wheel where it last saw the pointer.
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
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
