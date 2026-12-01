import SwiftUI
import CryptoKit
import ThreadbearKit
import WebKit
import UIKit

/// A ```mermaid or ```html block in a reply, drawn as what it shows: a box
/// like a code block, with the language on the left, a Diagram / Source
/// switch (Preview / Source for a page) and a button that opens it full
/// screen. The Mac draws the same box (Mike picked it, 6 Nov).
///
/// Both are drawn in a web view with no way out (RichWebSandbox): no
/// network, no storage kept, nowhere to navigate. A diagram runs only the
/// app's own script (Pele, bundled), with the source handed over as a
/// string; a page's own scripts never run.
struct RichBlockView: View {
    let kind: MarkdownBlock.RichKind
    let source: String

    @State private var showSource = false
    @State private var expanded = false
    /// Keep a web view only while visible; rows themselves are not lazy.
    @State private var seen = false
    @State private var height: CGFloat = 160

    /// Taller than this, the inline view is cut off; expanding shows it all.
    static let maxInlineHeight: CGFloat = 420

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider().opacity(0.6)
            if showSource {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(source).font(.system(.footnote, design: .monospaced)).textSelection(.enabled).padding(10)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else if seen {
                RichWebView(kind: kind, source: source, fullScreen: false, height: $height, onFailure: { showSource = true })
                    // A new view for a new kind: scripts are set when it's made.
                    .id(kind)
                    .frame(height: min(height, Self.maxInlineHeight))
                    .overlay(alignment: .bottom) {
                        if height > Self.maxInlineHeight {
                            // Says there's more below, which expanding shows.
                            LinearGradient(colors: [.clear, Color(.secondarySystemBackground)], startPoint: .top, endPoint: .bottom)
                                .frame(height: 36).allowsHitTesting(false)
                        }
                    }
            } else {
                Color.clear.frame(height: height)
            }
        }
        .frame(maxWidth: .infinity)
        .background(Color(.secondarySystemBackground))
        // A page with its own background reaches the box's corners.
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.primary.opacity(0.12), lineWidth: 1))
        .onScrollVisibilityChange(threshold: 0.01) { visible in
            seen = visible
        }
        .fullScreenCover(isPresented: $expanded) {
            RichBlockSheet(kind: kind, source: source)
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Text(kind.rawValue).font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            Picker("Show", selection: $showSource) {
                Text(kind == .mermaid ? "Diagram" : "Preview").tag(false)
                Text("Source").tag(true)
            }
            .pickerStyle(.segmented)
            .controlSize(.small)
            .fixedSize()
            .accessibilityLabel(kind == .mermaid ? "Show the diagram or its source" : "Show the page or its source")
            Button {
                expanded = true
            } label: {
                Image(systemName: "arrow.up.left.and.arrow.down.right").font(.footnote)
            }
            .buttonStyle(.borderless)
            .foregroundStyle(.secondary)
            .accessibilityLabel(kind == .mermaid ? "Open the diagram full screen" : "Open the page full screen")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
    }
}

/// The block full screen: pinch to zoom and scroll, with its source a tap away.
private struct RichBlockSheet: View {
    let kind: MarkdownBlock.RichKind
    let source: String
    @State private var showSource = false
    @State private var height: CGFloat = 0
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if showSource {
                    ScrollView([.horizontal, .vertical]) {
                        Text(source).font(.system(.footnote, design: .monospaced)).textSelection(.enabled).padding()
                    }
                } else {
                    RichWebView(kind: kind, source: source, fullScreen: true, height: $height, onFailure: { showSource = true })
                        .id(kind)
                }
            }
            .navigationTitle(kind == .mermaid ? "Diagram" : "Page")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Done") { dismiss() }.accessibilityLabel("Close")
                }
                ToolbarItem(placement: .principal) {
                    Picker("Show", selection: $showSource) {
                        Text(kind == .mermaid ? "Diagram" : "Preview").tag(false)
                        Text("Source").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .fixedSize()
                    .accessibilityLabel(kind == .mermaid ? "Show the diagram or its source" : "Show the page or its source")
                }
            }
        }
    }
}

/// The web view under a rich block. Inline it doesn't scroll and reports its
/// content's height (a diagram is scaled to fit under maxInlineHeight; a
/// taller page is cut off there); full screen it scrolls and zooms.
nonisolated final class RichImageScheme: NSObject, WKURLSchemeHandler {
    private let store: RichImageStore
    init(_ files: [String: Data]) { store = RichImageStore(files) }
    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url, let data = store.take(url) else {
            urlSchemeTask.didFailWithError(URLError(.resourceUnavailable))
            return
        }
        urlSchemeTask.didReceive(URLResponse(url: url, mimeType: "image/png", expectedContentLength: data.count, textEncodingName: nil))
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }
    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}
}

@MainActor final class RichSnapshotContainer: UIScrollView, UIScrollViewDelegate {
    let picture = UIImageView()
    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 5
        addSubview(picture)
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        for child in subviews where child is WKWebView || child is UILabel { child.frame = bounds }
        if let image = picture.image, abs(picture.bounds.width - bounds.width) > 1 { show(image) }
    }
    func reset() {
        picture.image = nil
        for child in subviews where child is WKWebView || child is UILabel { child.removeFromSuperview() }
        contentOffset = .zero
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }
    func show(_ image: UIImage) {
        picture.image = image
        let width = max(1, bounds.width)
        let height = width * image.size.height / max(1, image.size.width)
        picture.frame = CGRect(x: 0, y: 0, width: width, height: height)
        contentSize = picture.frame.size
    }
    func fallback(_ source: String) {
        let label = UILabel(frame: bounds)
        label.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        label.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        label.numberOfLines = 12
        label.text = source
        addSubview(label)
    }
}

struct RichWebView: UIViewRepresentable {
    let kind: MarkdownBlock.RichKind
    let source: String
    let fullScreen: Bool
    @Binding var height: CGFloat
    var onFailure: @MainActor () -> Void = {}

    func makeCoordinator() -> Coordinator { Coordinator(height: $height, onFailure: onFailure) }

    func makeUIView(context: Context) -> RichSnapshotContainer {
        let container = RichSnapshotContainer(frame: .zero)
        container.isScrollEnabled = fullScreen
        context.coordinator.start(container, kind: kind, source: source, fullScreen: fullScreen)
        return container
    }

    func updateUIView(_ view: RichSnapshotContainer, context: Context) {
        if context.coordinator.source != source {
            context.coordinator.start(view, kind: kind, source: source, fullScreen: fullScreen)
        }
    }

    static func dismantleUIView(_ view: RichSnapshotContainer, coordinator: Coordinator) {
        coordinator.finish()
        view.picture.image = nil
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        @Binding var height: CGFloat
        private let onFailure: @MainActor () -> Void
        var kind: MarkdownBlock.RichKind = .mermaid
        var source = ""
        /// The one navigation allowed: the page loadHTMLString starts.
        var loading = false
        var fullScreen = false
        /// The rule list is on the view, so it may load.
        var ready = false
        private static let queue = RichRenderQueue()
        private let slot = UUID()
        private enum Phase: Equatable { case idle, queued, preparing, rendering }
        private var phase = Phase.idle
        private var active: Bool { phase == .preparing || phase == .rendering }
        private func transition(_ next: Phase) {
            switch (phase, next) {
            case (_, .idle), (.idle, .queued), (.queued, .preparing), (.preparing, .rendering): phase = next
            default: assertionFailure("Invalid rich preview transition")
            }
        }
        private var failureKey = ""
        private var renderedSource = ""
        private var preparing: Task<RichImageResources?, Never>?
        private static let preparationSlots = ConcurrencyLimit(2)
        private weak var container: RichSnapshotContainer?
        private var renderer: WKWebView?
        private var deadline: Task<Void, Never>?
        private var generation = UUID()

        func start(_ container: RichSnapshotContainer, kind: MarkdownBlock.RichKind, source: String, fullScreen: Bool) {
            finish()
            container.reset()
            self.container = container
            self.kind = kind
            self.source = source
            self.fullScreen = fullScreen
            generation = UUID()
            let thisGeneration = generation
            failureKey = SHA256.hash(data: Data("\(kind.rawValue)\n\(source)".utf8)).map { String(format: "%02x", $0) }.joined()
            transition(.queued)
            let owner = slot
            let accepted = Self.queue.request(owner, key: failureKey) { [weak self, weak container] in
                guard let self, let container, self.generation == thisGeneration, self.phase == .queued else { Self.queue.release(owner); return }
                self.begin(container, generation: thisGeneration)
            }
            if !accepted { transition(.idle); container.fallback(source) }
        }

        private func begin(_ container: RichSnapshotContainer, generation thisGeneration: UUID) {
            transition(.preparing)
            deadline = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(3))
                guard !Task.isCancelled, let self, self.generation == thisGeneration else { return }
                self.fail()
            }
            let source = kind == .html ? self.source : ""
            let work = Task.detached(priority: .utility) {
                try? await Self.preparationSlots.run { RichImageResources(source) }
            }
            preparing = work
            Task { @MainActor [weak self, weak container] in
                let images = await work.value
                guard let self, let container, self.active, self.generation == thisGeneration else { return }
                self.preparing = nil
                guard let images else { self.fail(); return }
                self.makeRenderer(container, images: images, generation: thisGeneration)
            }
        }

        private func makeRenderer(_ container: RichSnapshotContainer, images: RichImageResources, generation thisGeneration: UUID) {
            transition(.rendering)
            let config = RichWebSandbox.configuration(scripts: kind == .mermaid)
            renderedSource = kind == .html ? images.source : source
            config.setURLSchemeHandler(RichImageScheme(images.files), forURLScheme: "tbrich")
            let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 400, height: 420), configuration: config)
            renderer = view
            view.isOpaque = false
            view.backgroundColor = .clear
            view.navigationDelegate = self
            view.uiDelegate = self
            container.addSubview(view)
            view.frame = container.bounds.isEmpty ? CGRect(x: 0, y: 0, width: 400, height: 420) : container.bounds
            RichWebSandbox.withRules { [weak self, weak view] rules in
                guard let self, let view, self.generation == thisGeneration, self.active else { return }
                guard let rules else { self.fail(); return }
                view.configuration.userContentController.add(rules)
                self.ready = true
                self.load(view)
            }
        }

        private func fail() {
            Self.queue.failed(failureKey)
            onFailure()
            container?.fallback(source)
            finish()
        }

        func finish() {
            preparing?.cancel()
            preparing = nil
            deadline?.cancel()
            deadline = nil
            renderer?.stopLoading()
            renderer?.navigationDelegate = nil
            renderer?.uiDelegate = nil
            renderer?.removeFromSuperview()
            renderer = nil
            ready = false
            let registered = phase != .idle
            transition(.idle)
            if registered { Self.queue.release(slot) }
        }

        func load(_ view: WKWebView) {
            let page = kind == .mermaid ? RichWebSandbox.diagramPage(fullScreen: fullScreen) : RichWebSandbox.htmlPage(renderedSource, fullScreen: fullScreen)
            loading = true
            view.loadHTMLString(page, baseURL: nil)
        }

        init(height: Binding<CGFloat>, onFailure: @escaping @MainActor () -> Void) { _height = height; self.onFailure = onFailure }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            // Only the page itself, once; no link, form, reload or frame
            // goes anywhere, and nothing downloads.
            let isPage = loading && action.targetFrame?.isMainFrame == true && action.request.url?.absoluteString == "about:blank"
                && !action.shouldPerformDownload
            if isPage { loading = false }
            decisionHandler(isPage ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                     decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
            decisionHandler(response.canShowMIMEType && response.isForMainFrame ? .allow : .cancel)
        }

        /// No new windows.
        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard ready, phase == .rendering, renderer === webView else { return }
            let thisGeneration = generation
            if kind == .mermaid {
                webView.callAsyncJavaScript("return threadbearDraw(source)", arguments: ["source": source], in: nil, in: .page) { [weak self, weak webView] _ in
                    guard let self, let webView, self.active, self.generation == thisGeneration else { return }
                    self.capture(webView, generation: thisGeneration)
                }
            } else { capture(webView, generation: thisGeneration) }
        }

        private func capture(_ webView: WKWebView, generation thisGeneration: UUID) {
            // No task holds a strong browser reference across an unresponsive
            // engine callback: the deadline can dispose of the renderer.
            webView.evaluateJavaScript(Self.contentHeight, in: nil, in: .defaultClient) { [weak self, weak webView] result in
                guard let self, let webView, self.active, self.generation == thisGeneration else { return }
                if case let .success(value) = result, let number = value as? NSNumber {
                    self.height = max(24, min(CGFloat(number.doubleValue), 2048))
                }
                webView.evaluateJavaScript("document.getAnimations().forEach(a => a.cancel())", in: nil, in: .defaultClient, completionHandler: nil)
                let width = min(max(webView.bounds.width, 1), 1024)
                let capture = WKSnapshotConfiguration()
                capture.rect = CGRect(x: 0, y: 0, width: width, height: min(max(self.height, 1), 2048))
                capture.snapshotWidth = NSNumber(value: Double(width / max(webView.traitCollection.displayScale, 1)))
                webView.takeSnapshot(with: capture) { [weak self] image, _ in
                    guard let self, self.active, self.generation == thisGeneration else { return }
                    if let image, let pixels = image.cgImage, pixels.width * pixels.height <= 1024 * 2048 {
                        self.container?.show(image)
                        self.finish()
                    } else { self.fail() }
                }
            }
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            fail()
        }

        static let contentHeight = """
        (() => {
          const range = document.createRange();
          range.selectNodeContents(document.body);
          const style = getComputedStyle(document.body);
          return Math.ceil(range.getBoundingClientRect().bottom + window.scrollY + parseFloat(style.paddingBottom || 0) + parseFloat(style.marginBottom || 0));
        })()
        """


    }
}

/// How rich blocks' web views are locked down, as the Mac's local previews
/// are (WebPanelPool.webView(for:) and LocalPreviewSchemeHandler there).
@MainActor enum RichWebSandbox {
    /// `pele`: a diagram's page, which runs only Pele and the draw script;
    /// off for a live page (LivePageView.swift), whose own scripts run.
    static func configuration(scripts: Bool, pele: Bool = true) -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        let store = WKWebsiteDataStore.nonPersistent()
        // Any connection WebKit would open goes to a port on this phone that
        // nothing listens on, so no name is looked up and nothing leaves,
        // even before the rule list or the navigation policy get a say.
        store.proxyConfigurations = [ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: 9))]
        config.websiteDataStore = store
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.allowsInlineMediaPlayback = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        config.dataDetectorTypes = []
        // In every frame, first: a tap on any link (HTML or SVG, in a shadow
        // root too) is cancelled in the page, before WebKit starts the
        // navigation, which is when it would open a connection. Loopback
        // skips the proxy, so the policy below would be too late for a
        // link to a server on this phone (cross-lab review, 6 Nov). User
        // scripts run with the page's scripts off.
        config.userContentController.addUserScript(WKUserScript(source: linkGuard, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        // A page's own scripts never run. A diagram's page runs only Pele and
        // the draw function, which the app put there.
        config.defaultWebpagePreferences.allowsContentJavaScript = scripts
        if scripts, pele, let pele = peleSource {
            config.userContentController.addUserScript(WKUserScript(source: pele, injectionTime: .atDocumentStart, forMainFrameOnly: true))
            config.userContentController.addUserScript(WKUserScript(source: drawScript, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        // WebRTC goes round proxies and content rules alike. WebKit only
        // offers the switch privately; KVC finds `_setPeerConnectionEnabled:`.
        if config.preferences.responds(to: NSSelectorFromString("_setPeerConnectionEnabled:")) {
            config.preferences.setValue(false, forKey: "peerConnectionEnabled")
        }
        return config
    }

    static let linkGuard = """
    (() => {
      addEventListener('click', (e) => {
        for (const node of e.composedPath()) {
          const name = (node && node.localName || '').toLowerCase();
          if (name === 'a' || name === 'area') { e.preventDefault(); return; }
        }
        // A link inside a closed shadow root isn't in the path: the click
        // is retargeted to its host. An element that can host one has no
        // default action of its own, so cancelling it costs nothing.
        const at = e.target && e.target.localName || '';
        if (at.includes('-') || ['article','aside','blockquote','body','div','footer','h1','h2','h3','h4','h5','h6','header','main','nav','p','section','span'].includes(at)) e.preventDefault();
      }, true);
      addEventListener('submit', (e) => e.preventDefault(), true);
    })();
    """

    /// Pele, read once from the app, for every diagram after.
    static let peleSource: String? = {
        let url = Bundle.main.url(forResource: "pele", withExtension: "js")
            ?? Bundle.main.url(forResource: "pele", withExtension: "js", subdirectory: "Rich")
        return url.flatMap { try? String(contentsOf: $0, encoding: .utf8) }
    }()

    /// Only the page and native-validated private image resources load.
    static let ruleList = """
    [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
     {"trigger":{"url-filter":"^about:"},"action":{"type":"ignore-previous-rules"}},
     {"trigger":{"url-filter":"^tbrich:"},"action":{"type":"ignore-previous-rules"}}]
    """

    /// A live page's: the same, and blob: too, for the workers and
    /// pictures a page makes for itself.
    static let liveRuleList = """
    [{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
     {"trigger":{"url-filter":"^about:"},"action":{"type":"ignore-previous-rules"}},
     {"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
     {"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}}]
    """

    private static var liveRules: WKContentRuleList?
    private static var liveWaiting: [(WKContentRuleList?) -> Void]?

    static func withLiveRules(_ use: @escaping (WKContentRuleList?) -> Void) {
        if let liveRules { return use(liveRules) }
        if liveWaiting != nil { liveWaiting?.append(use); return }
        liveWaiting = [use]
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "threadbear-live-page", encodedContentRuleList: liveRuleList) { list, _ in
            MainActor.assumeIsolated {
                liveRules = list
                let all = liveWaiting ?? []
                liveWaiting = nil
                all.forEach { $0(list) }
            }
        }
    }

    private static var rules: WKContentRuleList?
    private static var waiting: [(WKContentRuleList?) -> Void]?

    static func withRules(_ use: @escaping (WKContentRuleList?) -> Void) {
        if let rules { return use(rules) }
        if waiting != nil { waiting?.append(use); return }
        waiting = [use]
        WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "threadbear-rich-block", encodedContentRuleList: ruleList) { list, _ in
            MainActor.assumeIsolated {
                rules = list
                let all = waiting ?? []
                waiting = nil
                all.forEach { $0(list) }
            }
        }
    }

    /// Authored data URLs and fonts never decode inside WebKit. Raster
    /// resources have already passed the native picture budget.
    static let policy = "default-src 'none'; style-src 'unsafe-inline'; img-src tbrich:; font-src 'none'; form-action 'none'; base-uri 'none'"

    private static func head(fullScreen: Bool) -> String {
        let zoom = fullScreen ? "maximum-scale=5, user-scalable=yes" : "maximum-scale=1, user-scalable=no"
        return """
        <meta http-equiv="Content-Security-Policy" content="\(policy)">
        <meta name="viewport" content="width=device-width, initial-scale=1, \(zoom)">
        """
    }

    /// A page from an ```html block: the agent's markup after the app's
    /// policy and viewport, which the parser puts in the head.
    static func htmlPage(_ source: String, fullScreen: Bool) -> String {
        // The doctype first, so it isn't drawn in quirks mode whatever the
        // agent wrote (theirs comes too late to count).
        "<!doctype html>\n" + head(fullScreen: fullScreen) + "<style>html,body{margin:0;padding:0;background:transparent;-webkit-text-size-adjust:100%}</style>\n" + source
    }

    /// The page a diagram is drawn into, themed with Pele's CSS variables to
    /// the phone's greys, light or dark with the system.
    static func diagramPage(fullScreen: Bool) -> String {
        """
        <!doctype html><html><head>\(head(fullScreen: fullScreen))
        <style>
        html,body{margin:0;padding:0;background:transparent;font:14px -apple-system,system-ui}
        #d{padding:14px;display:flex;justify-content:center}
        #d svg{max-width:100%;height:auto\(fullScreen ? "" : ";max-height:\(Int(RichBlockView.maxInlineHeight) - 28)px")}
        #d.err{display:block;color:#d0453a;font:13px ui-monospace,Menlo,monospace;white-space:pre-wrap}
        .pele{--pele-bg:#f2f2f7;--pele-fg:#1d1d1f;--pele-muted:#6e6e73;--pele-line:#86868b;--pele-surface:#ffffff;
          --pele-surface-alt:#f0f0f2;--pele-border:#c7c7cc;--pele-accent:#007aff;--pele-radius:6px}
        @media (prefers-color-scheme: dark){
          .pele{--pele-bg:#1c1c1e;--pele-fg:#ececec;--pele-muted:#9a9a9a;--pele-line:#8e8e93;--pele-surface:#333335;
            --pele-surface-alt:#3a3a3c;--pele-border:#5a5a5e;--pele-accent:#0a84ff}
          #d.err{color:#ff6961}
        }
        </style></head><body><div id="d"></div></body></html>
        """
    }

    /// Draws a diagram's source with Pele: no links, no pictures, so the
    /// SVG names nothing outside itself. A diagram Pele can't read shows
    /// its message as text.
    static let drawScript = """
    window.threadbearDraw = function (source) {
      const box = document.getElementById('d');
      try {
        box.className = '';
        box.innerHTML = pele.render(String(source), { links: false, images: false, fontFamily: '-apple-system, system-ui', fontSize: 14, idPrefix: 'd' }).svg;
      } catch (error) {
        box.className = 'err';
        box.textContent = "This diagram couldn't be drawn: " + (error && error.message ? error.message : String(error));
      }
      return true;
    };
    """
}
