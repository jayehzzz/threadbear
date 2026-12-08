import AppKit

let screen = CGRect(x: 0, y: 0, width: 1920, height: 1080)
let point = CGPoint(x: 150, y: 142)
let dockPID: Int32 = 10, sourcePID: Int32 = 20, otherPID: Int32 = 30
let notificationPID: Int32 = 40, betterDisplayPID: Int32 = 50, windowServerPID: Int32 = 60
func window(_ pid: Int32, _ owner: String, _ name: String = "", layer: Int = 0, frame: CGRect = screen, alpha: Double = 1) -> [String: Any] {
    [kCGWindowOwnerPID as String: pid, kCGWindowOwnerName as String: owner,
     kCGWindowName as String: name, kCGWindowLayer as String: layer,
     kCGWindowAlpha as String: alpha,
     kCGWindowBounds as String: ["X": Double(frame.minX), "Y": Double(frame.minY), "Width": Double(frame.width), "Height": Double(frame.height)]]
}
let dock = window(dockPID, "Dock", "Dock", layer: 20)
let source = window(sourcePID, "Source")
let other = window(otherPID, "Other")

func expect(_ label: String, _ windows: [[String: Any]], _ expected: Int32?, ax: Int32? = sourcePID, query: Bool = false, displays: [CGRect] = [screen], identity: Int32? = dockPID, at: CGPoint = point) {
    var queried = false
    let result = windowAt(windows, point: at, displays: displays, dockPID: identity, notificationPIDs: [notificationPID], betterDisplayPIDs: [betterDisplayPID], windowServerPIDs: [windowServerPID]) {
        queried = true
        return ax
    }
    precondition(result?[kCGWindowOwnerPID as String] as? Int32 == expected, label)
    precondition(queried == query, "\(label): unexpected AX query")
}

expect("proved pass-through Dock", [dock, source], sourcePID, query: true)
expect("AX unavailable fails closed", [dock, source], dockPID, ax: nil, query: true)
expect("interactive Dock fails closed", [dock, source], dockPID, ax: dockPID, query: true)
expect("AX disagreement fails closed", [dock, source], dockPID, ax: otherPID, query: true)
expect("unknown Dock identity fails closed", [dock, source], dockPID, identity: nil)
expect("unknown display bounds fail closed", [dock, source], dockPID, displays: [])
expect("right Dock reveal edge stays blocked", [dock, source], dockPID, at: CGPoint(x: 1919, y: 500))
expect("left Dock reveal edge stays blocked", [dock, source], dockPID, at: CGPoint(x: 1, y: 500))
expect("bottom Dock reveal edge stays blocked", [dock, source], dockPID, at: CGPoint(x: 500, y: 1079))
expect("top edge stays blocked", [dock, source], dockPID, at: CGPoint(x: 500, y: 1))
expect("no window beneath Dock", [dock], dockPID)
expect("cannot skip a real window", [dock, other, source], dockPID, query: true)
expect("an exposed other app is still the target", [dock, other, source], otherPID, ax: otherPID, query: true)
expect("unknown overlay stays blocking", [window(otherPID, "Overlay", layer: 22), dock, source], otherPID)
expect("overlay beneath Dock stays blocking", [dock, window(otherPID, "Overlay", layer: 19), source], dockPID)
expect("Mission Control stays blocking", [window(dockPID, "Dock", "Mission Control", layer: 20), source], dockPID)
expect("another Dock layer stays blocking", [window(dockPID, "Dock", "Dock", layer: 25), source], dockPID)
expect("partial Dock stays blocking", [window(dockPID, "Dock", "Dock", layer: 20, frame: CGRect(x: 0, y: 0, width: 200, height: 1080)), source], dockPID)
expect("owner name alone is not Dock identity", [window(otherPID, "Dock", "Dock", layer: 20), source], otherPID)
expect("ordinary front window", [other, source], otherPID)
expect("transparent windows do not cover", [window(otherPID, "Overlay", alpha: 0), source], sourcePID)
expect("off-point windows do not cover", [window(otherPID, "Other", frame: CGRect(x: 500, y: 500, width: 100, height: 100)), source], sourcePID)
expect("existing Notification Center sentinel", [window(notificationPID, "Notification Centre", "Notification Center", layer: 21), dock, source], sourcePID, query: true)
expect("notification banners stay blocking", [window(notificationPID, "Notification Centre", "Banner", layer: 21), dock, source], notificationPID)
expect("another app cannot bypass by Notification Center title", [window(otherPID, "Other", "Notification Center", layer: 21), source], otherPID)
expect("another app cannot bypass by owner name and title", [window(otherPID, "Notification Centre", "Notification Center", layer: 21), source], otherPID)
let dimmer = window(betterDisplayPID, "BetterDisplay", "BetterDisplay Overlay for Display 15", layer: 2147483629)
expect("proved pass-through BetterDisplay overlay", [dimmer, source], sourcePID, query: true)
expect("BetterDisplay overlay over the Dock's, proved", [dimmer, dock, source], sourcePID, query: true)
expect("BetterDisplay over the Dock's with AX disagreeing fails closed", [dimmer, dock, source], betterDisplayPID, ax: otherPID, query: true)
expect("a real window between the overlays stays blocking", [dimmer, other, dock, source], betterDisplayPID, query: true)
expect("BetterDisplay overlay with AX unavailable fails closed", [dimmer, source], betterDisplayPID, ax: nil, query: true)
expect("BetterDisplay overlay AX disagreement fails closed", [dimmer, source], betterDisplayPID, ax: otherPID, query: true)
expect("another app cannot pass as BetterDisplay's overlay", [window(otherPID, "BetterDisplay", "BetterDisplay Overlay for Display 15", layer: 2147483629), source], otherPID)
expect("BetterDisplay's other windows stay blocking", [window(betterDisplayPID, "BetterDisplay", "Settings"), source], betterDisplayPID)
// One left at a display's old size (1 Dec): passes only with AX proof, well inside it.
let stale = window(betterDisplayPID, "BetterDisplay", "BetterDisplay Overlay for Display 15", layer: 2147483629, frame: CGRect(x: 0, y: 80, width: 1600, height: 1000))
expect("BetterDisplay overlay at a display's old size, proved", [stale, source], sourcePID, query: true)
expect("BetterDisplay overlay at an old size with AX disagreeing fails closed", [stale, source], betterDisplayPID, ax: otherPID, query: true)
expect("BetterDisplay overlay at an old size, near its edge, stays blocking", [stale, source], betterDisplayPID, at: CGPoint(x: 1590, y: 500))
expect("BetterDisplay overlay past a display's edge stays blocking", [window(betterDisplayPID, "BetterDisplay", "BetterDisplay Overlay for Display 15", layer: 2147483629, frame: CGRect(x: 1000, y: 0, width: 1600, height: 1000)), source], betterDisplayPID, at: CGPoint(x: 1200, y: 500))
expect("BetterDisplay overlay reveal edge stays blocked", [dimmer, source], betterDisplayPID, at: CGPoint(x: 500, y: 1079))
expect("empty screen", [], nil)
let cursorLevel = Int(CGWindowLevelForKey(.cursorWindow))
let pointer = CGRect(x: 145, y: 137, width: 28, height: 40)
expect("the pointer over the app doesn't cover it", [window(windowServerPID, "Window Server", "Cursor", layer: cursorLevel, frame: pointer), source], sourcePID)
expect("another app's Cursor window stays blocking", [window(otherPID, "Window Server", "Cursor", layer: cursorLevel, frame: pointer), source], otherPID)
expect("a big Cursor window stays blocking", [window(windowServerPID, "Window Server", "Cursor", layer: cursorLevel), source], windowServerPID)
expect("a Cursor window at another level stays blocking", [window(windowServerPID, "Window Server", "Cursor", layer: 25, frame: pointer), source], windowServerPID)
expect("other window server windows stay blocking", [window(windowServerPID, "Window Server", "Shield", layer: cursorLevel, frame: pointer), source], windowServerPID)
print("screen guard checks passed")
