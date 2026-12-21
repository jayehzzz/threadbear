import SwiftUI
import ThreadbearKit
import UserNotifications

@main
struct ThreadbearApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(model.accentColor)
                // Every link in the app: a web page opens, another app's
                // link asks first (LinkGate).
                .linksThroughGate()
                .onAppear {
                    delegate.model = model
                    DictationWords.shared.onUserChange = { [model] before, after in
                        model.saveDictationWords(before: before, after: after)
                    }
                    delegate.pushTaps.open = { [model] threadId in model.openThreadId = threadId }
                }
                .onChange(of: scenePhase, initial: true) { _, phase in
                    switch phase {
                    case .background:
                        model.wentToBackground()
                        // About 1.2 GB, and the GPU's off limits in the background.
                        WhisperEngine.shared.wentToBackground()
                    case .active:
                        model.comingBack()
                        WhisperEngine.shared.cameBack()
                        Dictation.prepare()
                    default: break
                    }
                }
                // Ask for notifications once paired, including straight
                // after pairing, not only on a launch that was already paired.
                .onChange(of: model.isPaired, initial: true) { _, paired in
                    if paired, !model.isFake {
                        // Not for a backend that can't send any (a self-hosted one):
                        // the permission would be for nothing.
                        Task {
                            if await model.backendSendsNotifications() { delegate.askForNotifications() }
                        }
                    }
                }
                // threadbear://pair links are never taken from here: any app can
                // claim the scheme, so the Mac's code is read by the app's own
                // scanner instead (Daybreak 127), and an opened one says so.
                // threadbear://open is Voice Type's keyboard button: coming forward is all
                // it wants, and passing it on would show a "not a pairing link" error.
                .onOpenURL { url in
                    if url.host() == "open" { return }
                    // threadbear://new?text= (Earshot's Ask Claude): the new thread
                    // sheet with the words in it. It only fills the box; nothing
                    // starts until Mike taps Start, so any app may send one.
                    if let text = NewThreadLink.text(from: url) {
                        if model.isPaired { model.composeText = text }
                        return
                    }
                    // A pairing link from outside is refused, saying to scan
                    // the code in the app; anything else is "not a pairing code".
                    model.askToPair(url.absoluteString, from: .opened)
                }
                // Cancel leaves the saved pairing and the kept runner keys as they were:
                // nothing is saved until the yes, and then only once the token works.
                .alert(model.pairingGate.pending?.title ?? "",
                       isPresented: Binding(get: { model.pairingGate.pending != nil }, set: { if !$0 { model.pairingGate.cancel() } }),
                       presenting: model.pairingGate.pending) { request in
                    // Takes this request, the one shown, at once: a Task here ran
                    // after the dismissal had cancelled it.
                    Button("Pair") { model.acceptPairing(request) }
                    Button("Cancel", role: .cancel) { model.pairingGate.cancel() }
                } message: { request in
                    Text(request.message)
                }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if model.isPaired {
                InboxView()
            } else {
                PairView()
            }
        }
    }
}

/// Push: asks once it's paired, hands the APNs token to the model, and
/// opens the thread a notification is about.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    weak var model: AppModel?
    /// Opens a tapped push's thread, once `model` is there to open it.
    let pushTaps = PushTaps()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        // First, to catch a crash at launch. App Store builds only.
        CrashReporting.start()
        UNUserNotificationCenter.current().delegate = self
        WhisperModel.shared.reconnect()
        _ = DictationWords.shared  // takes -ThreadbearAddWords
        #if DEBUG
        WhisperEngine.testFromLaunchArguments()
        SelfShot.fromLaunchArguments()
        #endif
        return true
    }

    func askForNotifications() {
        Task { @MainActor in
            let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            if granted { UIApplication.shared.registerForRemoteNotifications() }
        }
    }

    /// Whisper's download finishing with the app closed (WhisperModel).
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        guard identifier == WhisperModel.sessionId else { completionHandler(); return }
        Task { @MainActor in
            WhisperModel.shared.backgroundCompletion = completionHandler
            WhisperModel.shared.reconnect()
        }
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in model?.didRegister(apnsToken: deviceToken) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in model?.report(error) }
    }

    // The completion-handler forms, not `async`: Swift calls an async
    // delegate method's handler from a background thread when its task
    // ends, and UIKit asserts it's on main, which crashed the app on a
    // tapped push (THREADBEAR-12). Each handler is called on the main actor.

    /// Banners show while the app's open too, since the push is usually
    /// about a thread other than the one on screen.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping @Sendable (UNNotificationPresentationOptions) -> Void) {
        Task { @MainActor in completionHandler([.banner, .sound]) }
    }

    /// The backend's silent push:clear: the thread no longer needs you, so its
    /// notification comes down (DeliveredNotifications). Background pushes
    /// need the remote-notification background mode (Info.plist).
    func application(_ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
                     fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void) {
        guard let threadId = userInfo["clear"] as? String else { completionHandler(.noData); return }
        Task { @MainActor in
            await DeliveredNotifications.clear(threadId: threadId)
            completionHandler(.newData)
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping @Sendable () -> Void) {
        let threadId = response.notification.request.content.userInfo["threadId"] as? String
        pushTaps.tapped(threadId: threadId, done: completionHandler)
    }
}

/// `threadbear://new?text=…` from another app: the words for a new thread's
/// box. `project` and `folder` are the Mac's (the phone starts threads in the
/// runner's default folder), so they're left for the words to mention.
enum NewThreadLink {
    static let maxText = 20_000

    static func text(from url: URL) -> String? {
        guard url.scheme?.lowercased() == "threadbear", url.host()?.lowercased() == "new",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedQueryItems else { return nil }
        // Read as the Mac's `thread_link::new_thread` does, so a link puts the
        // same words in the box on both: of a `text` given twice the last
        // counts, a form's `+` is a space, and a byte that isn't UTF-8 shows
        // as � rather than emptying the box.
        let text = decoded(items.last { $0.name == "text" }?.value ?? "")
        // Counted in scalars, as the Mac does: a character can stack any number.
        return String(String.UnicodeScalarView(plain(text).unicodeScalars.prefix(maxText)))
    }

    /// A query value percent-decoded as the Mac's `open_policy::percent_decode`
    /// does after turning `+` into a space: a `%` not followed by two hex
    /// digits stays as it is.
    static func decoded(_ value: String) -> String {
        let hex = { (b: UInt8) -> UInt8? in
            switch b {
            case 0x30...0x39: b - 0x30
            case 0x41...0x46: b - 0x37
            case 0x61...0x66: b - 0x57
            default: nil
            }
        }
        let raw = Array(value.utf8)
        var bytes: [UInt8] = []
        var i = 0
        while i < raw.count {
            if raw[i] == UInt8(ascii: "+") {
                bytes.append(UInt8(ascii: " "))
            } else if raw[i] == UInt8(ascii: "%"), i + 2 < raw.count, let h = hex(raw[i + 1]), let l = hex(raw[i + 2]) {
                bytes.append(h << 4 | l)
                i += 3
                continue
            } else {
                bytes.append(raw[i])
            }
            i += 1
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// Unicode's Default_Ignorable_Code_Point: what draws as nothing.
    private static let drawsAsNothing: [ClosedRange<UInt32>] = [
        0x00AD...0x00AD, 0x034F...0x034F, 0x061C...0x061C, 0x115F...0x1160, 0x17B4...0x17B5, 0x180B...0x180F,
        0x200B...0x200F, 0x202A...0x202E, 0x2060...0x206F, 0x3164...0x3164, 0xFE00...0xFE0F,
        0xFEFF...0xFEFF, 0xFFA0...0xFFA0, 0xFFF0...0xFFF8, 0x1BCA0...0x1BCA3, 0x1D173...0x1D17A,
        0xE0000...0xE0FFF,
    ]

    /// The words as plain lines, as the Mac's `thread_link::plain_words`:
    /// control characters and anything that draws as nothing out, so a link
    /// from any page can't hide or reorder what's read before Send.
    static func plain(_ text: String) -> String {
        var kept = String.UnicodeScalarView()
        var lastCR = false
        for s in text.unicodeScalars {
            defer { lastCR = s == "\r" }
            if s == "\n" && lastCR { continue }
            if s == "\r" || s.value == 0x2028 || s.value == 0x2029 { kept.append("\n"); continue }
            if s == "\n" || s == "\t" { kept.append(s); continue }
            if s.properties.generalCategory == .control || drawsAsNothing.contains(where: { $0.contains(s.value) }) { continue }
            kept.append(s)
        }
        return String(kept)
    }
}
