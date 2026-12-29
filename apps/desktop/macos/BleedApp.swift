import AppKit
import UniformTypeIdentifiers
import WebKit

@main
@MainActor
final class BleedApp: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private static let fileExtensions = ["bleed", "psd", "psb", "fig", "svg", "json", "zip"]
    private static let offlineKey = "offlineMode"
    /// Edits autosave 1.5 s after the last change, so a closed page gets this long to finish.
    private static let autosaveGrace: TimeInterval = 3

    private var windows: [BrowserWindow] = []
    private var closing: [BrowserWindow] = []
    private var statusItem: NSStatusItem?
    private var signalSources: [DispatchSourceSignal] = []
    private var isStoppedBySignal = false
    private var isOffline = UserDefaults.standard.bool(forKey: offlineKey)
        || CommandLine.arguments.contains("--local")
        || ProcessInfo.processInfo.environment["BLEED_DESKTOP_LOCAL"] == "1"

    static func main() {
        let app = NSApplication.shared
        let delegate = BleedApp()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    // MARK: Lifecycle

    func applicationWillFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
        handleSignals()
        LocalServer.shared.onUnexpectedExit = { [weak self] deadGen in
            guard let self else { return }
            for w in self.closing where w.origin.isLocal && w.localGeneration == deadGen {
                w.invalidateLocalServer(generation: deadGen, showPrompt: false)
            }
            self.closing.removeAll { $0.origin.isLocal && $0.localGeneration == 0 }
            for w in self.windows where w.origin.isLocal && w.localGeneration == deadGen {
                w.invalidateLocalServer(generation: deadGen, showPrompt: true)
            }
        }
        NSApp.mainMenu = makeMainMenu()
        statusItem = makeStatusItem()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if windows.isEmpty { openWindow("/app") } // Not empty when launched by a file or link.
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        openBleed(nil)
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if isStoppedBySignal || !(windows + closing).contains(where: \.hasLoaded) { return .terminateNow }
        windows.forEach { $0.window.orderOut(nil) }
        // Runs in the modal mode AppKit waits in; a main-actor task would not.
        let timer = Timer(timeInterval: Self.autosaveGrace, repeats: false) { _ in
            MainActor.assumeIsolated { NSApp.reply(toApplicationShouldTerminate: true) }
        }
        RunLoop.main.add(timer, forMode: .common)
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        LocalServer.shared.stop()
    }

    /// AppKit ignores POSIX signals, which would leave the bundled server running.
    private func handleSignals() {
        signalSources = [SIGTERM, SIGINT].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in
                MainActor.assumeIsolated {
                    self?.isStoppedBySignal = true
                    LocalServer.shared.stop()
                    NSApp.terminate(nil)
                }
            }
            source.resume()
            return source
        }
    }

    // MARK: Windows

    private func openWindow(_ entry: String, file: URL? = nil) {
        // An offline window learns its real port once the bundled server is up.
        let window = BrowserWindow(origin: isOffline ? .local(port: 48990) : .remote)
        add(window)
        window.load(entry, file: file)
    }

    private func add(_ window: BrowserWindow) {
        let front = frontWindow?.window
        window.onClose = { [weak self] in self?.retire($0) }
        window.onPopup = { [weak self] configuration, origin in
            let popup = BrowserWindow(origin: origin, configuration: configuration)
            self?.add(popup)
            return popup.webView
        }
        windows.append(window)
        window.show(after: front)
        NSApp.activate()
    }

    private func retire(_ window: BrowserWindow) {
        windows.removeAll { $0 === window }
        guard window.hasLoaded else { return }
        closing.append(window)
        Task {
            try? await Task.sleep(for: .seconds(Self.autosaveGrace))
            closing.removeAll { $0 === window }
        }
    }

    private var frontWindow: BrowserWindow? {
        windows.first { $0.window.isKeyWindow } ?? windows.first { $0.window.isMainWindow } ?? windows.last
    }

    // MARK: Files and links

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls {
            if url.isFileURL { openFile(url) } else if let entry = Self.entry(forLink: url) { openWindow(entry) }
        }
    }

    private func openFile(_ url: URL) {
        let file = url.resolvingSymlinksInPath()
        let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard Self.fileExtensions.contains(file.pathExtension.lowercased()), values?.isRegularFile == true else {
            return showAlert("Bleed can’t open “\(url.lastPathComponent)”")
        }
        guard let size = values?.fileSize, size <= BrowserWindow.maxFileBytes else {
            return showAlert("“\(url.lastPathComponent)” is too large", "Bleed opens files up to 256 MB.")
        }
        openWindow("/app?new=1", file: file)
    }

    /// Any website can trigger a `bleed://` link, so only a fixed set of app pages is accepted:
    /// no file paths, queries or other hosts.
    private static func entry(forLink url: URL) -> String? {
        guard let link = URLComponents(url: url, resolvingAgainstBaseURL: false), link.scheme?.lowercased() == "bleed",
              link.user == nil, link.password == nil, link.port == nil, link.query == nil,
              ["", "/"].contains(link.percentEncodedPath), let host = link.host?.lowercased() else { return nil }
        let fragment = link.percentEncodedFragment ?? ""
        let kinds = ["room", "drop", "pair", "s"]
        switch host {
        case "new": return "/app?new=1"
        case "open" where fragment.isEmpty: return "/app"
        case "open": return kinds.contains { isValid(fragment, kind: $0) } ? "/app#\(fragment)" : nil
        case _ where kinds.contains(host): return isValid(fragment, kind: host) ? "/app#\(fragment)" : nil
        default: return nil
        }
    }

    private static func isValid(_ fragment: String, kind: String) -> Bool {
        let safe = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~=&%-".utf8)
        return fragment.hasPrefix("\(kind)=") && fragment.utf8.count <= 1 << 20 && fragment.utf8.allSatisfy(safe.contains)
    }

    private func showAlert(_ message: String, _ detail: String = "") {
        let alert = NSAlert()
        alert.messageText = message
        alert.informativeText = detail
        NSApp.activate()
        alert.runModal()
    }

    // MARK: Menu actions

    @objc private func openBleed(_ sender: Any?) {
        guard let front = frontWindow?.window else { return openWindow("/app") }
        front.makeKeyAndOrderFront(nil) // Also restores a minimized window.
        NSApp.activate()
    }

    @objc private func newFile(_ sender: Any?) {
        openWindow("/app?new=1")
    }

    @objc private func openDocument(_ sender: Any?) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.allowedContentTypes = Self.fileExtensions.compactMap { UTType(filenameExtension: $0) }
        NSApp.activate()
        if panel.runModal() == .OK { panel.urls.forEach(openFile) }
    }

    @objc private func reloadPage(_ sender: Any?) {
        frontWindow?.reload()
    }

    @objc private func toggleOffline(_ sender: Any?) {
        isOffline.toggle()
        UserDefaults.standard.set(isOffline, forKey: Self.offlineKey)
        openWindow("/app") // Open windows keep their page, so nothing in progress is lost.
    }

    private static let cliLink = FileManager.default.homeDirectoryForCurrentUser.appending(path: ".local/bin/bleed")

    private var isCLIInstalled: Bool {
        (try? FileManager.default.destinationOfSymbolicLink(atPath: Self.cliLink.path)) == LocalServer.helper.path
    }

    @objc private func copyMCPConfig(_ sender: Any?) {
        let hasLink = FileManager.default.isExecutableFile(atPath: Self.cliLink.path)
        let server: [String: Any] = ["command": hasLink ? Self.cliLink.path : LocalServer.helper.path, "args": ["mcp"]]
        guard let json = try? JSONSerialization.data(
            withJSONObject: ["mcpServers": ["bleed": server]], options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        ) else { return }
        copyText(String(decoding: json, as: UTF8.self))
    }

    @objc private func copyRemoteMCPURL(_ sender: Any?) {
        copyText("https://bleed.build/mcp")
    }

    private func copyText(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    @objc private func installCLI(_ sender: Any?) {
        let files = FileManager.default
        let link = Self.cliLink
        if LocalServer.helper.path.contains("/AppTranslocation/") {
            return showAlert("Move Bleed to Applications first")
        }
        do {
            try files.createDirectory(at: link.deletingLastPathComponent(), withIntermediateDirectories: true)
            if (try? files.destinationOfSymbolicLink(atPath: link.path)) != nil {
                try files.removeItem(at: link)
            } else if files.fileExists(atPath: link.path) {
                return showAlert("~/.local/bin/bleed already exists", "Remove it, then install again.")
            }
            try files.createSymbolicLink(at: link, withDestinationURL: LocalServer.helper)
            showAlert("CLI installed", "~/.local/bin/bleed")
        } catch {
            showAlert("Couldn’t install the CLI", error.localizedDescription)
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(toggleOffline): item.state = isOffline ? .on : .off
        case #selector(installCLI):
            item.title = isCLIInstalled ? "CLI Installed" : "Install CLI"
            return !isCLIInstalled
        case #selector(reloadPage): return frontWindow != nil
        default: break
        }
        return true
    }

    // MARK: Menus

    private func item(_ title: String, _ action: Selector, _ key: String = "", _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        if responds(to: action) { item.target = self } // Everything else goes through the responder chain.
        return item
    }

    private func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenu {
        let menu = NSMenu(title: title)
        items.forEach(menu.addItem)
        return menu
    }

    private func makeMainMenu() -> NSMenu {
        let window = menu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize), "m"),
            item("Zoom", #selector(NSWindow.performZoom)),
        ])
        NSApp.windowsMenu = window
        let menus = [
            menu("Bleed", [
                item("About Bleed", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
                .separator(),
                item("Copy MCP Config", #selector(copyMCPConfig)),
                item("Install CLI", #selector(installCLI)),
                .separator(),
                item("Hide Bleed", #selector(NSApplication.hide), "h"),
                item("Hide Others", #selector(NSApplication.hideOtherApplications), "h", [.command, .option]),
                item("Show All", #selector(NSApplication.unhideAllApplications)),
                .separator(),
                item("Quit Bleed", #selector(NSApplication.terminate), "q"),
            ]),
            menu("File", [
                item("New Window", #selector(newFile), "n"),
                item("Open…", #selector(openDocument), "o"),
                .separator(),
                item("Close Window", #selector(NSWindow.performClose), "w"),
            ]),
            menu("Edit", [
                item("Undo", Selector(("undo:")), "z"),
                item("Redo", Selector(("redo:")), "z", [.command, .shift]),
                .separator(),
                item("Cut", #selector(NSText.cut), "x"),
                item("Copy", #selector(NSText.copy(_:)), "c"),
                item("Paste", #selector(NSText.paste), "v"),
                item("Select All", #selector(NSResponder.selectAll), "a"),
            ]),
            menu("View", [
                item("Reload", #selector(reloadPage), "r"),
                item("Toggle Full Screen", #selector(NSWindow.toggleFullScreen), "f", [.command, .control]),
            ]),
            window,
        ]
        let bar = NSMenu()
        for submenu in menus {
            let holder = NSMenuItem(title: submenu.title, action: nil, keyEquivalent: "")
            holder.submenu = submenu
            bar.addItem(holder)
        }
        return bar
    }

    private func makeStatusItem() -> NSStatusItem {
        let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        status.button?.image = Self.statusImage()
        status.button?.setAccessibilityLabel("Bleed")
        status.menu = menu("Bleed", [
            item("Open Bleed", #selector(openBleed)),
            item("New File", #selector(newFile)),
            item("Open File…", #selector(openDocument)),
            .separator(),
            item("Copy MCP Config", #selector(copyMCPConfig)),
            item("Copy Remote MCP URL", #selector(copyRemoteMCPURL)),
            item("Install CLI", #selector(installCLI)),
            item("Offline Mode", #selector(toggleOffline)),
            .separator(),
            item("Quit Bleed", #selector(NSApplication.terminate)),
        ])
        return status
    }

    /// The drop-nib from `web/public/brand/logo.svg`, whose 32×32 viewBox has Y pointing down.
    private static func statusImage() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            let center = CGPoint(x: 16, y: 19)
            func angle(_ x: CGFloat, _ y: CGFloat) -> CGFloat { atan2(y - center.y, x - center.x) }
            let path = CGMutablePath()
            path.move(to: CGPoint(x: 13, y: 2))
            path.addLine(to: CGPoint(x: 15, y: 2))
            path.addLine(to: CGPoint(x: 15, y: 16.17))
            path.addArc(center: center, radius: 3, startAngle: angle(15, 16.17), endAngle: angle(17, 16.17), clockwise: true)
            path.addLine(to: CGPoint(x: 17, y: 2))
            path.addLine(to: CGPoint(x: 19, y: 2))
            path.addLine(to: CGPoint(x: 25.57, y: 13.57))
            path.addArc(center: center, radius: 11, startAngle: angle(25.57, 13.57), endAngle: angle(6.43, 13.57), clockwise: false)
            path.closeSubpath()
            context.scaleBy(x: rect.width / 32, y: rect.height / 32)
            context.addPath(path)
            context.setFillColor(.black)
            context.fillPath()
            return true
        }
        image.isTemplate = true
        return image
    }
}
