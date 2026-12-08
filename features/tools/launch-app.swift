// Opens an app bundle the way ADEMark's open trigger does (NSWorkspace, made
// active), for relaunch-perf.ts: prints the time just before asking, on
// CLOCK_UPTIME_RAW (ADEMark's t0, the app's launch marks), then the new pid.
//
//   launch-app <bundle>
//
// Run from an app in front (relaunch-perf.ts's Terminal window): macOS lets
// the opened app come to the front only when what asked for it is.
import AppKit

let url = URL(fileURLWithPath: CommandLine.arguments[1])
let configuration = NSWorkspace.OpenConfiguration()
configuration.activates = true
print(clock_gettime_nsec_np(CLOCK_UPTIME_RAW))
fflush(stdout)
var finished = false
NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
    print(app.map { String($0.processIdentifier) } ?? "error \(error?.localizedDescription ?? "?")")
    fflush(stdout)
    finished = true
}
let until = Date().addingTimeInterval(30)
while !finished && Date() < until { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
