import AppKit
import WebKit

/// Which Bleed a window talks to: the hosted site, or the server bundled in this app.
struct Origin: Equatable {
    let url: URL
    let isLocal: Bool

    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"

    /// `https://bleed.build`, or `BLEED_DESKTOP_URL` (https, or http on loopback only).
    static let remote: Origin = {
        if let raw = ProcessInfo.processInfo.environment["BLEED_DESKTOP_URL"],
           let given = URLComponents(string: raw), let scheme = given.scheme?.lowercased(), let host = given.host?.lowercased(),
           scheme == "https" || (scheme == "http" && ["127.0.0.1", "localhost"].contains(host)) {
            var clean = URLComponents()
            clean.scheme = scheme
            clean.host = host
            clean.port = given.port
            if let url = clean.url { return Origin(url: url, isLocal: false) }
        }
        return Origin(url: URL(string: "https://bleed.build")!, isLocal: false)
    }()

    static func local(port: UInt16) -> Origin {
        Origin(url: URL(string: "http://127.0.0.1:\(port)")!, isLocal: true)
    }

    /// Exact origins treated as Bleed. Everything else opens in the default browser.
    var trusted: Set<String> {
        let own = Origin.key(url).map { Set([$0]) } ?? []
        let hosted: Set = ["https://bleed.build", "https://www.bleed.build"]
        return own.isDisjoint(with: hosted) ? own : hosted
    }

    func contains(_ url: URL) -> Bool {
        guard let key = Origin.key(url) else { return false }
        return trusted.contains(key)
    }

    /// `scheme://host[:port]` without default ports, matching `location.origin`.
    private static func key(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
              let host = url.host()?.lowercased(), !host.isEmpty else { return nil }
        guard let port = url.port, port != (scheme == "https" ? 443 : 80) else { return "\(scheme)://\(host)" }
        return "\(scheme)://\(host):\(port)"
    }
}

/// Runs the bundled `bleed serve` on loopback for offline use.
@MainActor
final class LocalServer {
    static let shared = LocalServer()
    static let helper = Bundle.main.bundleURL.appending(path: "Contents/Helpers/bleed")

    struct Unavailable: LocalizedError {
        var errorDescription: String? { "The offline server didn’t start." }
    }

    private static let pidKey = "localServerPID"
    private var process: Process?
    private var origin: Origin?
    private var startup: Task<Origin, Error>?
    private var isStopped = false
    private(set) var generation: UInt64 = 0
    private var invalidatedGenerations: Set<UInt64> = []
    /// Fired with the exited helper's generation before the editor's 500 ms reconnect backoff,
    /// and synchronously before any replacement helper is launched.
    var onUnexpectedExit: ((UInt64) -> Void)?

    private func markExited(generation deadGen: UInt64, exited: Process?) {
        guard !isStopped, deadGen != 0, invalidatedGenerations.insert(deadGen).inserted else { return }
        if exited == nil || process === exited {
            process = nil
            origin = nil
            UserDefaults.standard.removeObject(forKey: Self.pidKey)
        }
        onUnexpectedExit?(deadGen)
    }

    func start() async throws -> Origin {
        if let origin, process?.isRunning == true { return origin }
        if origin != nil, process?.isRunning != true {
            markExited(generation: generation, exited: process)
        }
        if let startup { return try await startup.value }
        let task = Task { try await launch() }
        startup = task
        defer { startup = nil }
        return try await task.value
    }

    /// SIGTERM, a short wait, then SIGKILL. Blocks so it can finish during app termination.
    func stop() {
        isStopped = true
        guard let process else { return }
        shutDown(process)
        self.process = nil
        UserDefaults.standard.removeObject(forKey: Self.pidKey)
    }

    private func launch() async throws -> Origin {
        reapOrphan()
        // Web storage is per origin, port included, so always prefer the same port.
        for port in UInt16(48990)...48994 where !isStopped && !Self.isListening(port) {
            let child = Process()
            child.executableURL = Self.helper
            child.arguments = [
                "serve", "--host", "127.0.0.1", "--port", "\(port)",
                "--dist", Bundle.main.bundleURL.appending(path: "Contents/Resources/dist").path,
                "--static-cache", "--max-ws-per-ip", "256",
            ]
            let instanceID = UUID().uuidString.lowercased() + UUID().uuidString.lowercased()
            var env = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("BLEED_") }
            env["BLEED_INSTANCE_ID"] = instanceID
            child.environment = env
            child.standardInput = FileHandle.nullDevice
            child.standardOutput = FileHandle.nullDevice
            child.standardError = FileHandle.nullDevice
            generation &+= 1
            let childGen = generation
            child.terminationHandler = { [weak self] exited in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        self?.markExited(generation: childGen, exited: exited)
                    }
                }
            }
            try child.run()
            process = child
            UserDefaults.standard.set(Int(child.processIdentifier), forKey: Self.pidKey)

            let candidate = Origin.local(port: port)
            let deadline = Date.now.addingTimeInterval(10)
            while child.isRunning, !isStopped, Date.now < deadline {
                if await Self.isHealthy(candidate, instanceID: instanceID), child.isRunning {
                    origin = candidate
                    if child.isRunning { return candidate }
                    origin = nil
                }
                try await Task.sleep(for: .milliseconds(50))
            }
            child.terminationHandler = nil
            if process === child { process = nil }
            shutDown(child)
        }
        throw Unavailable()
    }

    private func shutDown(_ child: Process) {
        guard child.isRunning else { return }
        child.terminate()
        let deadline = Date.now.addingTimeInterval(2)
        while child.isRunning, Date.now < deadline { usleep(20_000) }
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
    }

    /// A force-quit app leaves its server holding the port. Stop it only when it is provably ours:
    /// the recorded PID, running this bundle's helper, with no parent left.
    private func reapOrphan() {
        let pid = pid_t(truncatingIfNeeded: UserDefaults.standard.integer(forKey: Self.pidKey))
        guard pid > 1 else { return }
        var path = [UInt8](repeating: 0, count: 4096)
        let length = Int(proc_pidpath(pid, &path, UInt32(path.count)))
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard length > 0,
              String(decoding: path.prefix(length), as: UTF8.self) == Self.helper.resolvingSymlinksInPath().path,
              proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_ppid == 1 else { return }
        kill(pid, SIGTERM)
        for _ in 0..<50 where kill(pid, 0) == 0 { usleep(20_000) }
    }

    private static func isListening(_ port: UInt16) -> Bool {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0
            }
        }
    }

    private static func isHealthy(_ origin: Origin, instanceID: String) async -> Bool {
        let request = URLRequest(url: origin.url.appending(path: "healthz"), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              let http = response as? HTTPURLResponse else { return false }
        return http.statusCode == 200 && http.value(forHTTPHeaderField: "X-Bleed-Instance") == instanceID
    }
}

/// One Bleed window: a native frame around a `WKWebView` using the shared persistent data store.
@MainActor
final class BrowserWindow: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    static let chrome = NSColor(srgbRed: 0x11 / 255, green: 0x11 / 255, blue: 0x12 / 255, alpha: 1)
    static let maxFileBytes = 256 * 1024 * 1024
    private static let chunkBytes = 2 * 1024 * 1024
    /// Keeps the file-transfer buffer out of the page's own globals.
    private static let fileWorld = WKContentWorld.world(name: "bleed-desktop-files")
    private static let offlineCodes: Set<Int> = [
        NSURLErrorNotConnectedToInternet, NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost,
        NSURLErrorTimedOut, NSURLErrorDNSLookupFailed, NSURLErrorNetworkConnectionLost,
    ]

    let window: NSWindow
    let webView: WKWebView
    private(set) var hasLoaded = false
    var onClose: ((BrowserWindow) -> Void)?
    var onPopup: ((WKWebViewConfiguration, Origin) -> WKWebView)?

    private(set) var origin: Origin
    private(set) var localGeneration: UInt64 = 0
    private var pendingFile: URL?
    private var titleObservation: NSKeyValueObservation?
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var finishedDownloads: [URL] = []
    private var isSaving = false

    init(origin: Origin, configuration: WKWebViewConfiguration? = nil) {
        self.origin = origin
        if origin.isLocal, configuration != nil { self.localGeneration = LocalServer.shared.generation }
        let configuration = configuration ?? {
            let fresh = WKWebViewConfiguration()
            fresh.websiteDataStore = .default()
            fresh.preferences.isElementFullscreenEnabled = true
            fresh.preferences.javaScriptCanOpenWindowsAutomatically = true
            fresh.defaultWebpagePreferences.allowsContentJavaScript = true
            return fresh
        }()
        configuration.userContentController = WKUserContentController()

        let frame = NSRect(x: 0, y: 0, width: 1360, height: 860)
        window = NSWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        webView = WKWebView(frame: frame, configuration: configuration)
        super.init()

        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.title = "Bleed"
        if origin.isLocal { window.subtitle = "Offline" }
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = Self.chrome
        window.titlebarAppearsTransparent = true
        window.contentMinSize = NSSize(width: 900, height: 600)
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.contentView = NSView(frame: frame)
        window.delegate = self

        webView.autoresizingMask = [.width, .height]
        webView.underPageBackgroundColor = Self.chrome
        webView.isHidden = true // Shown on first commit, so there is no white flash.
        webView.navigationDelegate = self
        webView.uiDelegate = self
        window.contentView?.addSubview(webView)
        installDesktopFlag()

        titleObservation = webView.observe(\.title) { [weak self] webView, _ in
            MainActor.assumeIsolated {
                let title = webView.title ?? ""
                self?.window.title = title.isEmpty ? "Bleed" : title
            }
        }
    }

    /// The first window owns the saved frame; later ones cascade from it.
    func show(after front: NSWindow?) {
        window.center()
        if !window.setFrameAutosaveName("Bleed"), let front {
            window.setContentSize(front.contentLayoutRect.size)
            window.setFrameTopLeftPoint(NSPoint(x: front.frame.minX + 24, y: front.frame.maxY - 24))
        }
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(webView)
    }

    // MARK: Loading

    /// Loads an app-relative `entry` such as `/app?new=1`, then drops `file` onto the canvas.
    func load(_ entry: String, file: URL? = nil) {
        if let file { pendingFile = file }
        if origin.isLocal { return loadLocal(entry) }
        guard let url = URL(string: origin.url.absoluteString + entry, encodingInvalidCharacters: false) else { return }
        webView.load(URLRequest(url: url, timeoutInterval: 15))
    }

    /// Tears down an offline page immediately when the bundled helper exits so it cannot
    /// reconnect and hand credentials or metadata to a replacement listener on the same port.
    func invalidateLocalServer(generation deadGen: UInt64, showPrompt: Bool) {
        guard origin.isLocal, localGeneration == deadGen, localGeneration != 0 else { return }
        localGeneration = 0
        hasLoaded = false
        pendingFile = nil
        webView.stopLoading()
        webView.load(URLRequest(url: URL(string: "about:blank")!))
        guard showPrompt else { return }
        let alert = NSAlert()
        alert.messageText = "Offline server stopped"
        alert.informativeText = "This window was disconnected to keep your local files safe."
        alert.addButton(withTitle: "Restart")
        alert.addButton(withTitle: "Close")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            if response == .alertFirstButtonReturn { loadLocal("/app") } else { window.close() }
        }
    }

    func reload() {
        guard let url = webView.url, origin.contains(url) else { return load("/app") }
        // The bundled server may have stopped since this page loaded.
        if origin.isLocal { loadLocal(Self.entry(of: url)) } else { webView.reload() }
    }

    private func loadLocal(_ entry: String) {
        Task {
            do {
                let local = try await LocalServer.shared.start()
                origin = local
                localGeneration = LocalServer.shared.generation
                window.subtitle = "Offline"
                installDesktopFlag()
                guard let url = URL(string: local.url.absoluteString + entry, encodingInvalidCharacters: false) else { return }
                // Loading the current URL again would only jump to its fragment.
                if hasLoaded, webView.url == url { webView.reload() } else { webView.load(URLRequest(url: url)) }
            } catch {
                showLoadFailure(error, entry: entry)
            }
        }
    }

    private func installDesktopFlag() {
        guard let originsData = try? JSONSerialization.data(withJSONObject: origin.trusted.sorted(), options: [.withoutEscapingSlashes]),
              let metaData = try? JSONSerialization.data(withJSONObject: ["platform": "macos", "version": Origin.version], options: [.sortedKeys]) else { return }
        let origins = String(decoding: originsData, as: UTF8.self)
        let meta = String(decoding: metaData, as: UTF8.self)
        let source = "if (\(origins).includes(location.origin)) window.__bdDesktop = Object.freeze(\(meta));"
        let scripts = webView.configuration.userContentController
        scripts.removeAllUserScripts()
        scripts.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    private static func entry(of url: URL) -> String {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return "/app" }
        return parts.percentEncodedPath
            + (parts.percentEncodedQuery.map { "?\($0)" } ?? "")
            + (parts.percentEncodedFragment.map { "#\($0)" } ?? "")
    }

    private func showLoadFailure(_ error: Error, entry: String) {
        let alert = NSAlert()
        alert.messageText = "Bleed couldn’t load"
        alert.informativeText = error.localizedDescription
        alert.addButton(withTitle: "Try Again")
        alert.addButton(withTitle: hasLoaded ? "Cancel" : "Close")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self else { return }
            if response == .alertFirstButtonReturn { load(entry) } else if !hasLoaded { window.close() }
        }
    }

    // MARK: Opening files

    private func deliverPendingFile() {
        guard let file = pendingFile, let current = webView.url, origin.contains(current) else { return }
        pendingFile = nil
        Task {
            do { try await drop(file) } catch {
                let alert = NSAlert()
                alert.messageText = "Couldn’t open “\(file.lastPathComponent)”"
                alert.informativeText = error.localizedDescription
                _ = await alert.beginSheetModal(for: window)
            }
        }
    }

    /// Streams the file in chunks (one large IPC message would stall) and drops it on the page.
    private func drop(_ file: URL) async throws {
        try await runInPage("""
            const ready = () => document.documentElement.dataset.ready === "true" || document.getElementById("app")?.dataset.ready === "true";
            const until = Date.now() + 60000;
            while (!ready()) {
              if (Date.now() > until) throw new Error("Bleed took too long to start.");
              await new Promise((r) => setTimeout(r, 50));
            }
            globalThis.parts = [];
            """)
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var total = 0
        while let chunk = try handle.read(upToCount: Self.chunkBytes), !chunk.isEmpty {
            total += chunk.count
            guard total <= Self.maxFileBytes else { throw CocoaError(.fileReadTooLarge) }
            try await runInPage("""
                const text = atob(chunk), bytes = new Uint8Array(text.length);
                for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
                globalThis.parts.push(bytes);
                """, ["chunk": chunk.base64EncodedString()])
        }
        try await runInPage("""
            const parts = globalThis.parts;
            delete globalThis.parts;
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(new File(parts, name, { type }));
            window.dispatchEvent(new DragEvent("drop", {
              dataTransfer, bubbles: true, cancelable: true, clientX: innerWidth / 2, clientY: innerHeight / 2,
            }));
            """, ["name": file.lastPathComponent, "type": Self.mimeType(file)])
    }

    private func runInPage(_ body: String, _ arguments: [String: Any] = [:]) async throws {
        _ = try await webView.callAsyncJavaScript(body, arguments: arguments, in: nil, contentWorld: Self.fileWorld)
    }

    private static func mimeType(_ file: URL) -> String {
        switch file.pathExtension.lowercased() {
        case "bleed": "application/vnd.bleed.document+zip"
        case "psd", "psb": "image/vnd.adobe.photoshop"
        case "svg": "image/svg+xml"
        case "json": "application/json"
        case "zip": "application/zip"
        default: "application/octet-stream"
        }
    }

    // MARK: Navigation

    private func openExternally(_ url: URL) {
        if ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") { NSWorkspace.shared.open(url) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        let scheme = url.scheme?.lowercased() ?? ""
        if action.shouldPerformDownload {
            return ["blob", "data"].contains(scheme) || origin.contains(url) ? .download : .cancel
        }
        guard let target = action.targetFrame else { return .allow } // Decided in createWebViewWith.
        if !target.isMainFrame { return ["https", "http", "about", "blob", "data"].contains(scheme) ? .allow : .cancel }
        if origin.contains(url) || url.absoluteString == "about:blank" { return .allow }
        openExternally(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let http = response.response as? HTTPURLResponse
        let isAttachment = http?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment") == true
        let mime = response.response.mimeType?.lowercased() ?? ""
        let isPage = ["text/html", "application/xhtml+xml", "text/plain", ""].contains(mime)
        return isAttachment || !response.canShowMIMEType || (response.isForMainFrame && !isPage) ? .download : .allow
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if let url = webView.url, origin.contains(url) { hasLoaded = true }
        webView.isHidden = false
        window.makeFirstResponder(webView)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        deliverPendingFile()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain, failure.code == NSURLErrorCancelled { return }
        if failure.domain == "WebKitErrorDomain", failure.code == 102 { return } // Became a download or external link.
        let entry = (failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL).map(Self.entry(of:)) ?? "/app"
        // A live link offline would open an empty room, so only plain pages fall back.
        let isLive = ["#room=", "#drop=", "#pair="].contains { entry.contains($0) }
        if !hasLoaded, !origin.isLocal, !isLive, failure.domain == NSURLErrorDomain, Self.offlineCodes.contains(failure.code) {
            loadLocal(entry)
        } else {
            showLoadFailure(error, entry: entry)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        reload()
    }

    // MARK: Windows, panels and dialogs

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        let address = action.request.url?.absoluteString ?? ""
        if address.isEmpty || address == "about:blank" { return onPopup?(configuration, origin) }
        guard let url = action.request.url else { return nil }
        if origin.contains(url) { return onPopup?(configuration, origin) }
        openExternally(url)
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
        window.close()
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        let alert = NSAlert()
        alert.messageText = message
        _ = await alert.beginSheetModal(for: window)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        return await alert.beginSheetModal(for: window) == .alertFirstButtonReturn
    }

    func windowWillClose(_ notification: Notification) {
        onClose?(self)
    }

    // MARK: Downloads

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    /// Downloads land in a temporary folder first: the page revokes blob URLs after 30 s,
    /// which a save panel left open would outlast.
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let folder = FileManager.default.temporaryDirectory.appending(path: "Bleed-\(UUID().uuidString)")
        guard (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil else { return nil }
        let name = (suggestedFilename as NSString).lastPathComponent
        let safe = (name.isEmpty || name == "/" || name == "." || name == "..") ? "Untitled" : name
        let file = folder.appending(path: safe)
        downloads[ObjectIdentifier(download)] = file
        return file
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        finishedDownloads.append(file)
        saveNextDownload()
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) { discard(file) }
        if (error as NSError).code == NSURLErrorCancelled { return }
        NSAlert(error: error).beginSheetModal(for: window)
    }

    private func saveNextDownload() {
        guard !isSaving, !finishedDownloads.isEmpty else { return }
        isSaving = true
        let file = finishedDownloads.removeFirst()
        Task {
            let panel = NSSavePanel()
            panel.directoryURL = .downloadsDirectory
            panel.nameFieldStringValue = file.lastPathComponent
            panel.isExtensionHidden = false
            if await panel.beginSheetModal(for: window) == .OK, let destination = panel.url {
                do {
                    // The panel has already asked before replacing a file.
                    let files = FileManager.default
                    if files.fileExists(atPath: destination.path) {
                        _ = try files.replaceItemAt(destination, withItemAt: file)
                    } else {
                        try files.moveItem(at: file, to: destination)
                    }
                } catch {
                    _ = await NSAlert(error: error).beginSheetModal(for: window)
                }
            }
            discard(file)
            isSaving = false
            saveNextDownload()
        }
    }

    private func discard(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
}
