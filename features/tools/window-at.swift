import AppKit
import ApplicationServices

private func frame(_ window: [String: Any]) -> CGRect? {
    guard let b = window[kCGWindowBounds as String] as? [String: Double],
          let x = b["X"], let y = b["Y"], let w = b["Width"], let h = b["Height"] else { return nil }
    return CGRect(x: x, y: y, width: w, height: h)
}

// The injected hit-test keeps the fail-closed decision testable without a
// desktop, Accessibility permission or real input events.
func windowAt(_ windows: [[String: Any]], point: CGPoint, displays: [CGRect], dockPID: Int32?, notificationPIDs: Set<Int32> = [], betterDisplayPIDs: Set<Int32> = [], windowServerPIDs: Set<Int32> = [], hitPID: () -> Int32?) -> [String: Any]? {
    let covering = windows.filter {
        // Only the system process's sentinel is see-through. An ordinary
        // app can use the same title, and notification banners still block.
        if $0[kCGWindowName as String] as? String == "Notification Center",
           let pid = $0[kCGWindowOwnerPID as String] as? Int32,
           notificationPIDs.contains(pid) { return false }
        // The pointer itself, which the window server lists as a small
        // window at the cursor level where the pointer sits (Tinker Desk, 4
        // Dec): a press there reaches the window under it. A tool's last
        // click left the pointer on the composer, and the next run's check
        // refused it. Only the window server's own, and pointer-sized.
        if $0[kCGWindowName as String] as? String == "Cursor",
           $0[kCGWindowLayer as String] as? Int == Int(CGWindowLevelForKey(.cursorWindow)),
           let pid = $0[kCGWindowOwnerPID as String] as? Int32,
           windowServerPIDs.contains(pid),
           let bounds = frame($0), bounds.width <= 256, bounds.height <= 256 { return false }
        return ($0[kCGWindowAlpha as String] as? Double ?? 1) > 0
            && (frame($0)?.contains(point) ?? false)
    }
    guard let top = covering.first else { return nil }
    // The Dock can leave an almost transparent, display-sized layer-20 window
    // above every app. Bounds alone then refuse every drag (13 Nov). Only
    // accept the ordinary window directly beneath it when AX proves input at
    // this point reaches that same process. Mission Control, AX failures and
    // other overlays must keep blocking input.
    // BetterDisplay's own display-sized overlay (its software dimming), at
    // the top window level, is the same case on Tinker Desk (19 Nov): only
    // the real app's, named as it names them, and with the same AX proof.
    // Both can be up at once (BetterDisplay's over the Dock's, 19 Nov), so
    // skip each in turn; the first other window must still be an ordinary
    // one that AX proves input reaches.
    func passThrough(_ w: [String: Any]) -> Bool {
        let ownerPID = w[kCGWindowOwnerPID as String] as? Int32
        let isDock = dockPID != nil && ownerPID == dockPID
            && w[kCGWindowOwnerName as String] as? String == "Dock"
            && w[kCGWindowName as String] as? String == "Dock"
            && w[kCGWindowLayer as String] as? Int == 20
        let isBetterDisplay = ownerPID.map(betterDisplayPIDs.contains) ?? false
            && w[kCGWindowOwnerName as String] as? String == "BetterDisplay"
            && (w[kCGWindowName as String] as? String)?.hasPrefix("BetterDisplay Overlay for Display ") == true
        guard isDock || isBetterDisplay, let bounds = frame(w) else { return false }
        // Moving the pointer to an edge can reveal an auto-hidden Dock
        // after this preflight. Never allow that through the exception.
        if isDock { return displays.contains(bounds) && bounds.insetBy(dx: 24, dy: 24).contains(point) }
        // BetterDisplay leaves overlays sized for a display's old mode after
        // it changes (1600x1000 ones on a 1920x1080 screen, 1 Dec), so one
        // need only lie within a display, the point well in from both edges.
        guard let display = displays.first(where: { $0.contains(bounds) }) else { return false }
        return display.insetBy(dx: 24, dy: 24).contains(point) && bounds.insetBy(dx: 24, dy: 24).contains(point)
    }
    let overlays = covering.prefix(while: passThrough)
    guard !overlays.isEmpty,
          let beneath = covering.dropFirst(overlays.count).first,
          beneath[kCGWindowLayer as String] as? Int == 0,
          let pid = beneath[kCGWindowOwnerPID as String] as? Int32,
          hitPID() == pid else { return top }
    return beneath
}

#if !TESTING
let point = CGPoint(x: Double(CommandLine.arguments[1])!, y: Double(CommandLine.arguments[2])!)
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
var ids = [CGDirectDisplayID](repeating: 0, count: 32)
var count: UInt32 = 0
let displayError = CGGetActiveDisplayList(UInt32(ids.count), &ids, &count)
let displays = displayError == .success ? ids.prefix(Int(count)).map { CGDisplayBounds($0) } : []
let dockPID = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock")
    .first { $0.bundleURL?.path == "/System/Library/CoreServices/Dock.app" }?.processIdentifier
let notificationPIDs = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.notificationcenterui")
    .filter { $0.bundleURL?.path == "/System/Library/CoreServices/NotificationCenter.app" }
    .map { $0.processIdentifier })
let betterDisplayPIDs = Set(NSRunningApplication.runningApplications(withBundleIdentifier: "pro.betterdisplay.BetterDisplay")
    .filter { $0.bundleURL?.path == "/Applications/BetterDisplay.app" }
    .map { $0.processIdentifier })
// The window server runs as _windowserver (uid 88), which nothing else can.
func runsAsWindowServer(_ pid: Int32) -> Bool {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return false }
    return info.kp_eproc.e_ucred.cr_uid == 88
}
let windowServerPIDs = Set(windows.compactMap { w -> Int32? in
    guard w[kCGWindowName as String] as? String == "Cursor", let pid = w[kCGWindowOwnerPID as String] as? Int32 else { return nil }
    return runsAsWindowServer(pid) ? pid : nil
})
let result = windowAt(windows, point: point, displays: displays, dockPID: dockPID, notificationPIDs: notificationPIDs, betterDisplayPIDs: betterDisplayPIDs, windowServerPIDs: windowServerPIDs) {
    guard AXIsProcessTrusted() else {
        fputs("Pass-through overlay: Accessibility access is unavailable; refusing input.\n", stderr)
        return nil
    }
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 1)
    var element: AXUIElement?
    let error = AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element)
    guard error == .success, let element else {
        fputs("Pass-through overlay: Accessibility hit-test failed (\(error.rawValue)); refusing input.\n", stderr)
        return nil
    }
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, pid > 0 else { return nil }
    return pid
}
if let result, let pid = result[kCGWindowOwnerPID as String] as? Int32 {
    print(pid, result[kCGWindowOwnerName as String] as? String ?? "?")
}
#endif
