import AVFAudio
import UIKit
import WebKit

enum HostError: String, Error { case invalid, unavailable }

private final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: WebHostController?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let owner, owner.permits(message.frameInfo),
              let request = message.body as? [String: Any], let command = request["command"] as? String,
              !command.isEmpty, command.utf8.count <= 128, let payload = request["payload"] as? [String: Any],
              let encoded = try? JSONSerialization.data(withJSONObject: payload), encoded.count <= 1024 * 1024
        else { replyHandler(nil, "invalid-request"); return }
        Task { @MainActor in
            do { replyHandler(try await owner.handle(command, payload), nil) }
            catch let error as IOSServiceError { replyHandler(nil, error.code) }
            catch let error as HostError { replyHandler(nil, error.rawValue) }
            catch {
                NSLog("EffeTune operation %@ failed: %@", command, String(describing: error))
                replyHandler(nil, "unavailable")
            }
        }
    }
}

final class WebHostController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private static let pages: Set<String> = [
        "/effetune.html", "/features/measurement/measurement.html", "/features/effetune_bench.html",
        "/features/room-tuning/room-tuning.html"
    ]
    private let bridge = Bridge()
    private var browser: WKWebView!
    private var server: BundleServer?
    private var sharedFilesButton: UIButton?
    lazy var services = IOSServices(presenter: self, emit: { [weak self] in self?.emit($0, $1) })
    private lazy var audio = AudioSession(emit: { [weak self] in self?.emit($0, $1) })
    private lazy var measurement = IOSMeasurementHost(emit: { [weak self] in self?.emit($0, $1) })
    private var motion: IOSMotionCapture?
    private lazy var nativeEngine = IOSAudioEngineHost(audio: audio, catalog: { [weak self] in self?.audioUnits.catalog() ?? [:] }, emit: { [weak self] in self?.emit($0, $1) })
    private lazy var midi = MidiHost(emit: { [weak self] in self?.emit($0, $1) })
    private lazy var output = IOSNetworkOutput(emit: { [weak self] in self?.emit($0, $1) })
    private lazy var openHome = IOSOpenHome(emit: { [weak self] in self?.emit($0, $1) })
    private lazy var audioUnits = AudioUnits(presenter: self, emit: { [weak self] in self?.emit($0, $1) })
    override func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(self, selector: #selector(stopMotion),
                                               name: UIApplication.didEnterBackgroundNotification, object: nil)
        view.backgroundColor = .black
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.defaultWebpagePreferences.preferredContentMode = .mobile
        bridge.owner = self
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "effetuneIOS")
        browser = WKWebView(frame: .zero, configuration: config)
        browser.navigationDelegate = self
        browser.uiDelegate = self
        browser.isOpaque = false
        browser.scrollView.backgroundColor = .black
        browser.scrollView.contentInsetAdjustmentBehavior = .never
        browser.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(browser)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([browser.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
                                     browser.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
                                     browser.topAnchor.constraint(equalTo: safe.topAnchor),
                                     browser.bottomAnchor.constraint(equalTo: safe.bottomAnchor)])
        start()
    }

    private func start() {
        guard let root = Bundle.main.url(forResource: "web", withExtension: nil) else { showFailure(); return }
        let host = BundleServer(root: root)
        do { try host.start() }
        catch { NSLog("EffeTune could not bind its app origin: %@", String(describing: error)); showFailure(); return }
        server = host
        let url = URL(string: BundleServer.origin + "/effetune.html")!
        Task {
            do { try await restoreBundleSession() }
            catch { showFailure(); return }
            browser.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    // The page and the native server may outlive WebKit's session cookie.
    func restoreBundleSession() async throws {
        guard let server, let url = URL(string: BundleServer.origin),
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: [
                  "Set-Cookie": "EffeTuneSession=\(server.token); Path=/; HttpOnly; SameSite=Strict"
              ], for: url).first else { throw HostError.unavailable }
        await browser.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
    }

    private func showFailure() {
        let label = UILabel()
        label.text = NSLocalizedString("EffeTune could not open. Close the app and try again.", comment: "")
        label.textColor = .white
        label.textAlignment = .center
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([label.centerYAnchor.constraint(equalTo: view.centerYAnchor),
                                     label.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
                                     label.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor)])
    }

    private static func isPage(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "http" && url.host == "127.0.0.1" && url.port == Int(BundleServer.port)
            && url.user == nil && url.password == nil && pages.contains(url.path)
    }

    fileprivate func permits(_ frame: WKFrameInfo) -> Bool {
        frame.isMainFrame && Self.isPage(frame.request.url) && Self.isPage(browser.url)
            && frame.securityOrigin.protocol == "http" && frame.securityOrigin.host == "127.0.0.1"
            && frame.securityOrigin.port == Int(BundleServer.port)
    }

    private func updateSharedFilesButton() {
        guard isViewLoaded, Self.isPage(browser.url), browser.url?.path != "/effetune.html", services.hasIncoming else {
            sharedFilesButton?.removeFromSuperview()
            sharedFilesButton = nil
            return
        }
        guard sharedFilesButton == nil else { return }
        var config = UIButton.Configuration.filled()
        config.title = NSLocalizedString("Open received files…", comment: "")
        let button = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
            self?.confirmOpenSharedFiles()
        })
        button.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(button)
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([button.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
                                     button.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -12),
                                     button.leadingAnchor.constraint(greaterThanOrEqualTo: safe.leadingAnchor, constant: 12)])
        sharedFilesButton = button
    }

    private func confirmOpenSharedFiles() {
        guard services.hasIncoming, presentedViewController == nil else { return }
        let alert = UIAlertController(title: NSLocalizedString("Open received files…", comment: ""),
            message: NSLocalizedString("Opening the files will leave this page and stop its current task.", comment: ""),
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: NSLocalizedString("Cancel", comment: ""), style: .cancel))
        alert.addAction(UIAlertAction(title: NSLocalizedString("Open files", comment: ""), style: .default) { [weak self] _ in
            guard let self, let url = URL(string: BundleServer.origin + "/effetune.html") else { return }
            self.browser.load(URLRequest(url: url))
        })
        present(alert, animated: true)
    }

    private func emit(_ event: String, _ data: [String: Any]) {
        if event == "audio.interruption" && data["began"] as? Bool == true { nativeEngine.interrupt() }
        if event == "au.catalogChanged" { nativeEngine.updateCatalog(data) }
        if event == "openhome-status" { services.pairingPlayerChanged(openHome.pairingPlayerID, enabled: data["enabled"] as? Bool == true) }
        if event == "shared-document" {
            updateSharedFilesButton()
            guard browser?.url?.path == "/effetune.html" else { return }
        }
        guard isViewLoaded, Self.isPage(browser.url) else { return }
        browser.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('effetune-ios',{detail:{event,data}}))",
                                    arguments: ["event": event, "data": data], in: nil, in: .page, completionHandler: nil)
    }

    @objc private func stopMotion() { motion = nil }

    fileprivate func handle(_ command: String, _ payload: [String: Any]) async throws -> Any {
        if command.hasPrefix("engine.") {
            let path = browser.url?.path
            guard path == "/effetune.html" || path == "/features/effetune_bench.html" else { throw HostError.invalid }
            return try await nativeEngine.handle(command, payload, benchmark: path == "/features/effetune_bench.html")
        }
        if command.hasPrefix("measurement.") || command.hasPrefix("motion.") {
            guard browser.url?.path == "/features/measurement/measurement.html" else { throw HostError.invalid }
            if command.hasPrefix("motion.") {
                guard payload.isEmpty else { throw HostError.invalid }
                switch command {
                case "motion.start":
                    stopMotion()
                    guard UIApplication.shared.applicationState == .active else { throw HostError.unavailable }
                    motion = try IOSMotionCapture()
                case "motion.read":
                    guard let motion else { throw HostError.unavailable }
                    return ["samples": try motion.read()]
                case "motion.stop": stopMotion()
                default: throw HostError.invalid
                }
                return [String: Any]()
            }
            return try await measurement.handle(String(command.dropFirst("measurement.".count)), payload)
        }
        if command.hasPrefix("midi.") { return try midi.handle(command, payload) }
        if command.hasPrefix("openhome.") { return try await openHome.handle(command, payload) }
        if command.hasPrefix("au.") { return try await audioUnits.handle(command, payload) }
        switch command {
        case "bundle.restoreSession": try await restoreBundleSession()
        case "documents.takeShared":
            guard browser.url?.path == "/effetune.html" else { throw HostError.invalid }
            return try await services.handle(command, payload: payload)
        case "upnp.http": return try await IOSUPnP.shared.http(payload)
        case "upnp.search":
            try IOSUPnP.shared.setSearch(payload["enabled"] as? Bool ?? true) { [weak self] packet in
                guard let self, !self.openHome.owns(packet["usn"] as? String ?? "") else { return }
                self.emit("upnp-device", packet)
            }
        case "gateway.register": return try IOSUPnP.shared.register(payload)
        case "gateway.registerLibraryMedia": return try await IOSUPnP.shared.registerLibraryMedia(payload)
        case "stream.open": return try await output.open(payload)
        case "stream.castDevices": return output.castDevices(search: payload["search"] as? Bool == true)
        case "stream.close":
            guard let id = payload["id"] as? String, let generation = payload["generation"] as? String else { throw HostError.invalid }
            output.close(id, generation: generation)
        case "stream.packet": try output.packet(payload)
        case "stream.flac": try output.flac(payload)
        case "audio.configure": return try audio.configure(payload)
        case "audio.prepareOutput": return try audio.prepareOutput(payload)
        case "audio.routes": return audio.routes()
        case "audio.diagnostics": return audio.diagnostics()
        case "audio.listInputs": return try audio.listInputs()
        case "audio.setBuffer": return try audio.setBuffer(payload["ms"] as? Int)
        case "audio.resumeAfterInterruption":
            let resumed = try audio.resumeAfterInterruption(payload["id"] as? Int)
            if resumed { nativeEngine.resumeInterruptedStream() }
            return resumed
        case "audio.selectInput": return try audio.selectInput(payload["id"] as? String)
        case "audio.showRoutes":
            guard presentedViewController == nil else { throw IOSServiceError("busy") }
            let navigation = UINavigationController(rootViewController: RoutePickerController())
            navigation.sheetPresentationController?.detents = [.medium()]
            present(navigation, animated: true)
        case "window.keepScreenOn":
            guard let enabled = payload["enabled"] as? Bool else { throw HostError.invalid }
            UIApplication.shared.isIdleTimerDisabled = enabled
        case "window.openExternal":
            guard let value = payload["url"] as? String, let url = URL(string: value),
                  ["https", "http"].contains(url.scheme), url.host != nil, url.user == nil, url.password == nil,
                  await UIApplication.shared.open(url) else { throw HostError.invalid }
        default: return try await services.handle(command, payload: payload)
        }
        return [:] as [String: Any]
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if Self.isPage(url) && action.targetFrame?.isMainFrame == true {
            decisionHandler(.allow)
            return
        }
        if action.targetFrame?.isMainFrame == false, permits(action.sourceFrame),
           url.absoluteString == BundleServer.origin + "/remote.html?integrated=1" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if Self.isPage(url), action.targetFrame == nil {
            webView.load(action.request)
        } else if (action.navigationType == .linkActivated || action.targetFrame == nil),
                  ["http", "https"].contains(url.scheme), url.host != nil, url.host != "127.0.0.1",
                  permits(action.sourceFrame) { UIApplication.shared.open(url) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        stopMotion()
        IOSPlaybackStages.shared.reset()
        nativeEngine.reset()
        measurement.reset()
        openHome.rendererLeft()
        output.reset()
        IOSUPnP.shared.stopSearch()
        UIApplication.shared.isIdleTimerDisabled = false
        services.rendererLeft()
        audioUnits.reset()
        webView.reload()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        stopMotion()
        IOSPlaybackStages.shared.reset()
        updateSharedFilesButton()
        nativeEngine.reset()
        measurement.reset()
        openHome.rendererLeft()
        output.reset()
        IOSUPnP.shared.stopSearch()
        UIApplication.shared.isIdleTimerDisabled = false
        services.rendererLeft()
        audioUnits.reset()
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        guard permits(frame), type == .microphone, origin.protocol == "http", origin.host == "127.0.0.1",
              origin.port == Int(BundleServer.port) else { decisionHandler(.deny); return }
        AVAudioApplication.requestRecordPermission { allowed in
            DispatchQueue.main.async { decisionHandler(allowed ? .grant : .deny) }
        }
    }

    private func dialog(_ message: String, frame: WKFrameInfo) -> UIAlertController? {
        guard permits(frame), presentedViewController == nil else { return nil }
        return UIAlertController(title: "EffeTune", message: message, preferredStyle: .alert)
    }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping () -> Void) {
        guard let alert = dialog(message, frame: frame) else { completionHandler(); return }
        alert.addAction(UIAlertAction(title: NSLocalizedString("OK", comment: ""), style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        guard let alert = dialog(message, frame: frame) else { completionHandler(false); return }
        alert.addAction(UIAlertAction(title: NSLocalizedString("Cancel", comment: ""), style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: NSLocalizedString("OK", comment: ""), style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }
    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        guard let alert = dialog(prompt, frame: frame) else { completionHandler(nil); return }
        alert.addTextField { $0.text = defaultText }
        alert.addAction(UIAlertAction(title: NSLocalizedString("Cancel", comment: ""), style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: NSLocalizedString("OK", comment: ""), style: .default) { [weak alert] _ in
            completionHandler(alert?.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}
