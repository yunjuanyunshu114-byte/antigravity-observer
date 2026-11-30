import AppKit
import Foundation
import UniformTypeIdentifiers
import WebKit

let targetBundleID = "com.google.antigravity"
let bootAnimBundleID = "io.github.celestewynne0506-pixel.antigravity-boot-animation"
let appBundleID = "io.github.yunjuanyunshu114-byte.gemini-neko-observer"
let petFloatingLevel = NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue + 1)
let openSettingsNote = Notification.Name("\(appBundleID).open-settings")
let themeChangedNote = Notification.Name("AppleInterfaceThemeChangedNotification")

let pluginDir = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent(".gemini/config/plugins/gemini-neko-cockpit")
let logURL = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/GeminiNekoObserver.log")

func log(_ msg: String) {
    let f = DateFormatter()
    f.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
    let line = "\(f.string(from: Date())) \(msg)\n"
    if let data = line.data(using: .utf8) {
        if let h = try? FileHandle(forWritingTo: logURL) {
            h.seekToEndOfFile()
            h.write(data)
            try? h.close()
        } else {
            try? FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? data.write(to: logURL)
        }
    }
}

// MARK: - Target Window Discovery (zero-permission CGWindowListCopyWindowInfo)

struct TargetWindow {
    let number: Int
    let orderAnchorNumber: Int
    let cocoaFrame: NSRect
    let coveredByOtherApp: Bool
    let fullyCovered: Bool
    let overlayNeedsOrdering: Bool
}

func findTargetWindow(pid: pid_t, overlayNumber: Int?, ignoredPIDs: Set<pid_t>) -> TargetWindow? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else { return nil }
    var best: (Int, CGRect)?
    for w in list {
        guard (w[kCGWindowOwnerPID as String] as? Int32) == pid,
              (w[kCGWindowLayer as String] as? Int) == 0,
              let num = w[kCGWindowNumber as String] as? Int,
              let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
        if let a = w[kCGWindowAlpha as String] as? Double, a <= 0 { continue }
        let r = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
        if r.width < 300 || r.height < 200 { continue }
        if best == nil || r.width * r.height > best!.1.width * best!.1.height {
            best = (num, r)
        }
    }
    guard let (num, r) = best, let primary = NSScreen.screens.first else { return nil }

    let me = getpid()
    var covered = false
    var fullyCovered = false
    var overlayAboveTarget = false
    var coveringWindowBelowOverlay = false
    var bootAnimOverlayNumber: Int? = nil

    for w in list {
        let number = w[kCGWindowNumber as String] as? Int
        if number == num { break }
        if let overlayNumber, number == overlayNumber { overlayAboveTarget = true }
        guard let owner = w[kCGWindowOwnerPID as String] as? Int32, owner != pid, owner != me,
              (w[kCGWindowLayer as String] as? Int) == 0,
              let b = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
        if let a = w[kCGWindowAlpha as String] as? Double, a <= 0 { continue }
        let bounds = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
        if ignoredPIDs.contains(owner) {
            if bootAnimOverlayNumber == nil, bounds.intersects(r), let number {
                bootAnimOverlayNumber = number
            }
            continue
        }
        if bounds.intersects(r) {
            covered = true
            if overlayAboveTarget { coveringWindowBelowOverlay = true }
            if bounds.contains(r), (w[kCGWindowAlpha as String] as? Double ?? 1) >= 1 { fullyCovered = true }
        }
    }

    let y = primary.frame.height - r.origin.y - r.height
    return TargetWindow(
        number: num,
        orderAnchorNumber: bootAnimOverlayNumber ?? num,
        cocoaFrame: NSRect(x: r.origin.x, y: y, width: r.width, height: r.height),
        coveredByOtherApp: covered,
        fullyCovered: fullyCovered,
        overlayNeedsOrdering: !overlayAboveTarget || coveringWindowBelowOverlay
    )
}

// MARK: - Node Bridge Subprocess

final class BridgeProcess {
    private var process: Process?
    private var stdinPipe: Pipe?
    private var stdoutBuf = ""
    var port: Int = 0
    var token: String = ""
    var onReady: ((Int, String) -> Void)?
    var onExit: ((Int32) -> Void)?

    private func resolveNodeExecutable() -> String? {
        var candidates: [String] = []
        if let url = Bundle.main.url(forResource: "node_path", withExtension: "txt"),
           let text = try? String(contentsOf: url, encoding: .utf8) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { candidates.append(trimmed) }
        }
        candidates.append(contentsOf: [
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin/node").path,
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node"
        ])
        for p in candidates where FileManager.default.isExecutableFile(atPath: p) {
            return p
        }
        return nil
    }

    func start() {
        stop()
        guard let nodePath = resolveNodeExecutable() else {
            log("ERROR: node executable not found")
            return
        }
        guard let resURL = Bundle.main.resourceURL else {
            log("ERROR: missing Bundle.main.resourceURL")
            return
        }
        let bridgeScript = resURL.appendingPathComponent("macos/bridge_server.cjs").path
        guard FileManager.default.fileExists(atPath: bridgeScript) else {
            log("ERROR: missing bridge_server.cjs at \(bridgeScript)")
            return
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodePath)
        proc.arguments = [bridgeScript]
        var env = ProcessInfo.processInfo.environment
        env["NEKO_REPO_ROOT"] = resURL.path
        proc.environment = env

        let inPipe = Pipe()
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        stdoutBuf = ""
        outPipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            let data = h.availableData
            if data.isEmpty {
                h.readabilityHandler = nil
                return
            }
            guard let s = String(data: data, encoding: .utf8) else { return }
            DispatchQueue.main.async {
                self?.handleStdout(s)
            }
        }
        errPipe.fileHandleForReading.readabilityHandler = { h in
            let data = h.availableData
            if data.isEmpty {
                h.readabilityHandler = nil
                return
            }
            if let s = String(data: data, encoding: .utf8) {
                for line in s.split(separator: "\n") {
                    log("[bridge stderr] \(line)")
                }
            }
        }
        proc.terminationHandler = { [weak self] p in
            outPipe.fileHandleForReading.readabilityHandler = nil
            errPipe.fileHandleForReading.readabilityHandler = nil
            DispatchQueue.main.async {
                self?.onExit?(p.terminationStatus)
            }
        }

        do {
            try proc.run()
            self.process = proc
            self.stdinPipe = inPipe
            log("Bridge started (pid=\(proc.processIdentifier), node=\(nodePath))")
        } catch {
            log("ERROR: failed to launch bridge: \(error)")
        }
    }

    private func handleStdout(_ chunk: String) {
        stdoutBuf += chunk
        while let nl = stdoutBuf.firstIndex(of: "\n") {
            let line = String(stdoutBuf[..<nl]).trimmingCharacters(in: .whitespacesAndNewlines)
            stdoutBuf.removeSubrange(...nl)
            if line.hasPrefix("READY ") {
                let jsonStr = String(line.dropFirst(6))
                if let data = jsonStr.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let p = obj["port"] as? Int,
                   let t = obj["token"] as? String {
                    self.port = p
                    self.token = t
                    log("Bridge ready on 127.0.0.1:\(p)")
                    onReady?(p, t)
                }
            } else if !line.isEmpty {
                log("[bridge] \(line)")
            }
        }
    }

    func stop() {
        if let p = stdinPipe {
            try? p.fileHandleForWriting.close()
        }
        stdinPipe = nil
        if let proc = process, proc.isRunning {
            proc.terminate()
        }
        process = nil
        port = 0
        token = ""
    }
}

// MARK: - Transparent Overlay Window & WKWebView

final class OverlayWindow: NSPanel {
    var allowKeyFocus = false
    override var canBecomeKey: Bool { allowKeyFocus }
    override var canBecomeMain: Bool { false }
}

final class NekoWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        menu.removeAllItems()
    }
}

// MARK: - AppDelegate

enum DisplayMode: String {
    case smartFollow
    case windowOnly
    case alwaysDesktop
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate, NSMenuDelegate {
    var statusItem: NSStatusItem!
    var showPetItem: NSMenuItem!
    var modeSmartItem: NSMenuItem!
    var modeWindowItem: NSMenuItem!
    var modeDesktopItem: NSMenuItem!

    var overlay: OverlayWindow!
    var webView: NekoWebView!
    let bridge = BridgeProcess()

    var hitRects: [CGRect] = []
    var modalOpen = false
    var panelOpen = false
    var dragging = false
    var allowKeyFocus = false
    var pickingFile = false
    var webReady = false

    var petVisible = true
    var displayMode: DisplayMode {
        get {
            guard let raw = UserDefaults.standard.string(forKey: "displayMode"),
                  let mode = DisplayMode(rawValue: raw) else {
                return .smartFollow
            }
            return mode
        }
        set {
            UserDefaults.standard.set(newValue.rawValue, forKey: "displayMode")
        }
    }

    var trackTimer: Timer?
    var globalMouseMonitor: Any?
    var localMouseMonitor: Any?
    var workspaceObservers: [NSObjectProtocol] = []
    var themeObserver: NSObjectProtocol?
    var settingsNoteObserver: NSObjectProtocol?

    var targetPID: pid_t?
    var lastTargetNumber = -1
    var lastOrderAnchor = -1
    var lastFrame = NSRect.zero
    var lastScreen: NSScreen?
    var parkedOnDesktop = false
    var minimizedSince: Date?
    var restoringFromPark = false
    var restoreFrame = NSRect.zero
    var restoreStableSince = Date()
    var sysAnim = false
    var stableSince = Date()
    var lastOtherActivation = Date.distantPast
    var dragTrackingUntil: TimeInterval = 0
    var sleeping = false

    static let posKey = "NSStatusItem Preferred Position neko_observer"
    static let savedPosKey = "iconPosition"
    static let defaultPos = 326

    func applicationDidFinishLaunching(_ notification: Notification) {
        try? FileManager.default.createDirectory(at: pluginDir, withIntermediateDirectories: true)
        let lockPath = pluginDir.appendingPathComponent(".macos_overlay.lock").path
        let lockFD = open(lockPath, O_CREAT | O_RDWR, 0o644)
        if lockFD < 0 || flock(lockFD, LOCK_EX | LOCK_NB) != 0 {
            DistributedNotificationCenter.default().postNotificationName(openSettingsNote, object: nil, userInfo: nil, deliverImmediately: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { exit(0) }
            return
        }

        setupEditMenu()
        setupMenu()
        setupOverlay()
        setupMonitors()
        setupWorkspaceObservers()

        settingsNoteObserver = DistributedNotificationCenter.default().addObserver(
            forName: openSettingsNote, object: nil, queue: .main
        ) { [weak self] _ in
            self?.openSettings()
        }
        themeObserver = DistributedNotificationCenter.default().addObserver(
            forName: themeChangedNote, object: nil, queue: .main
        ) { [weak self] _ in
            self?.syncThemeToWeb()
        }

        bridge.onReady = { [weak self] port, token in
            self?.loadHud(port: port, token: token)
        }
        bridge.onExit = { [weak self] code in
            log("Bridge exited with code \(code)")
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                guard let self else { return }
                if self.bridge.port == 0 {
                    self.bridge.start()
                }
            }
        }
        bridge.start()

        refreshTargetPID()
        scheduleFollow(every: 0.1)
        log("GeminiNekoObserver launched (displayMode=\(displayMode.rawValue))")
    }

    func applicationWillTerminate(_ notification: Notification) {
        trackTimer?.invalidate()
        if let m = globalMouseMonitor { NSEvent.removeMonitor(m) }
        if let m = localMouseMonitor { NSEvent.removeMonitor(m) }
        for o in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(o) }
        if let o = themeObserver { DistributedNotificationCenter.default().removeObserver(o) }
        if let o = settingsNoteObserver { DistributedNotificationCenter.default().removeObserver(o) }
        bridge.stop()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openSettings()
        return false
    }

    // MARK: - Overlay & WKWebView Setup

    func setupOverlay() {
        let initialFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 100, y: 100, width: 1200, height: 800)
        overlay = OverlayWindow(
            contentRect: initialFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        overlay.isFloatingPanel = true
        overlay.hidesOnDeactivate = false
        overlay.becomesKeyOnlyIfNeeded = false
        overlay.isOpaque = false
        overlay.backgroundColor = .clear
        overlay.hasShadow = false
        overlay.isReleasedWhenClosed = false
        overlay.level = petFloatingLevel
        overlay.ignoresMouseEvents = true
        overlay.collectionBehavior = [.moveToActiveSpace, .transient, .fullScreenAuxiliary, .ignoresCycle]

        let cfg = WKWebViewConfiguration()
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(self, name: "nekoMac")

        webView = NekoWebView(frame: NSRect(origin: .zero, size: initialFrame.size), configuration: cfg)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        overlay.contentView = webView
    }

    func loadHud(port: Int, token: String) {
        webReady = false
        guard let url = URL(string: "http://127.0.0.1:\(port)/hud.html?token=\(token)") else { return }
        webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10))
    }

    func isSystemDarkMode() -> Bool {
        let match = NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])
        return match == .darkAqua
    }

    func syncThemeToWeb() {
        guard webReady else { return }
        let dark = isSystemDarkMode() ? "true" : "false"
        webView.evaluateJavaScript("window.__nekoSetTheme && window.__nekoSetTheme(\(dark));", completionHandler: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webReady = true
        syncThemeToWeb()
        log("WKWebView loaded hud.html")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        log("WKWebView navigation failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        log("WKWebView provisional navigation failed: \(error.localizedDescription)")
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "nekoMac", let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else { return }

        if type == "hitState" {
            var nextRects: [CGRect] = []
            if let rawRects = dict["rects"] as? [[String: Any]] {
                for r in rawRects {
                    let x = (r["x"] as? NSNumber)?.doubleValue ?? 0
                    let y = (r["y"] as? NSNumber)?.doubleValue ?? 0
                    let w = (r["w"] as? NSNumber)?.doubleValue ?? 0
                    let h = (r["h"] as? NSNumber)?.doubleValue ?? 0
                    if w > 0 && h > 0 {
                        nextRects.append(CGRect(x: x, y: y, width: w, height: h))
                    }
                }
            }
            let wasModalOpen = modalOpen
            let wasAllowKeyFocus = allowKeyFocus
            hitRects = nextRects
            modalOpen = (dict["modalOpen"] as? Bool) ?? false
            panelOpen = (dict["panelOpen"] as? Bool) ?? false
            dragging = (dict["dragging"] as? Bool) ?? false
            allowKeyFocus = (dict["allowKeyFocus"] as? Bool) ?? false
            overlay.allowKeyFocus = allowKeyFocus
            updateMouseInteractivity()
            if !wasModalOpen && modalOpen {
                overlay.makeKey()
                overlay.makeFirstResponder(webView)
            } else if wasAllowKeyFocus && !allowKeyFocus && overlay.isKeyWindow {
                overlay.resignKey()
            }
        } else if type == "pickFile" {
            let reqId = (dict["reqId"] as? NSNumber)?.intValue ?? 0
            let kind = (dict["kind"] as? String) ?? "image"
            DispatchQueue.main.async { [weak self] in
                self?.presentFilePicker(reqId: reqId, kind: kind)
            }
        } else if type == "jsError" {
            let msg = (dict["message"] as? String) ?? "unknown"
            log("[hud jsError] \(msg)")
        }
    }

    func presentFilePicker(reqId: Int, kind: String) {
        pickingFile = true
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        if kind == "audio" {
            panel.title = "选择 Gemini 猫娘戳一戳音效文件"
            panel.allowedContentTypes = ["wav", "mp3", "ogg", "m4a", "aac", "flac", "webm"].compactMap { UTType(filenameExtension: $0) }
        } else {
            panel.title = "选择自定义猫娘形象图片"
            panel.allowedContentTypes = ["png", "webp", "jpg", "jpeg", "gif"].compactMap { UTType(filenameExtension: $0) }
        }
        panel.begin { [weak self] resp in
            guard let self else { return }
            self.pickingFile = false
            let selectedPath = (resp == .OK) ? (panel.url?.path ?? "") : ""
            let pathJson: String
            if let data = try? JSONSerialization.data(withJSONObject: [selectedPath]),
               let arrStr = String(data: data, encoding: .utf8),
               arrStr.count >= 2 {
                pathJson = String(arrStr.dropFirst().dropLast())
            } else {
                pathJson = "\"\""
            }
            self.webView.evaluateJavaScript("window.__nekoResolvePick && window.__nekoResolvePick(\(reqId), \(pathJson));", completionHandler: nil)
        }
    }

    // MARK: - Precision Click-Through

    func isMouseOverInteractiveRect() -> Bool {
        guard overlay.isVisible else { return false }
        let m = NSEvent.mouseLocation
        let f = overlay.frame
        guard f.contains(m) else { return false }
        let lx = m.x - f.origin.x
        let ly = f.maxY - m.y
        let pt = CGPoint(x: lx, y: ly)
        for r in hitRects {
            if r.insetBy(dx: -2, dy: -2).contains(pt) {
                return true
            }
        }
        return false
    }

    func updateMouseInteractivity() {
        let shouldCapture = overlay.isVisible && (modalOpen || dragging || isMouseOverInteractiveRect())
        if overlay.ignoresMouseEvents == shouldCapture {
            overlay.ignoresMouseEvents = !shouldCapture
        }
    }

    func setupMonitors() {
        let globalMask: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .leftMouseDown, .rightMouseDown]
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: globalMask) { [weak self] ev in
            self?.handleMouseEvent(ev, isLocal: false)
        }
        let localMask: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDragged, .leftMouseDown, .leftMouseUp, .rightMouseDown]
        localMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: localMask) { [weak self] ev in
            self?.handleMouseEvent(ev, isLocal: true)
            return ev
        }
    }

    func handleMouseEvent(_ ev: NSEvent, isLocal: Bool) {
        if ev.type == .leftMouseDown && isLocal && allowKeyFocus {
            overlay.makeKey()
            overlay.makeFirstResponder(webView)
        }
        if ev.type == .leftMouseDown && !isLocal && !pickingFile && panelOpen && !modalOpen && !isMouseOverInteractiveRect() {
            webView.evaluateJavaScript("window.__nekoClosePanel && window.__nekoClosePanel();", completionHandler: nil)
        }
        if ev.type == .leftMouseDown || ev.type == .leftMouseDragged {
            if isLocal || isMouseOverInteractiveRect() {
                dragTrackingUntil = ProcessInfo.processInfo.systemUptime + 0.08
                refreshTracking()
            }
        }
        updateMouseInteractivity()
    }

    // MARK: - Window Tracking

    func refreshTargetPID() {
        targetPID = NSRunningApplication.runningApplications(withBundleIdentifier: targetBundleID).first?.processIdentifier
    }

    func setupWorkspaceObservers() {
        let ws = NSWorkspace.shared.notificationCenter
        workspaceObservers.append(ws.addObserver(forName: NSWorkspace.didLaunchApplicationNotification, object: nil, queue: .main) { [weak self] n in
            guard let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier == targetBundleID else { return }
            self?.targetPID = app.processIdentifier
            self?.refreshTracking()
        })
        workspaceObservers.append(ws.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { [weak self] n in
            guard let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
                  app.bundleIdentifier == targetBundleID else { return }
            self?.refreshTargetPID()
            self?.refreshTracking()
        })
        workspaceObservers.append(ws.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] n in
            guard let self else { return }
            let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            if let pid = self.targetPID,
               let app,
               app.processIdentifier != pid,
               app.processIdentifier != getpid(),
               app.bundleIdentifier != bootAnimBundleID {
                self.lastOtherActivation = Date()
                if self.displayMode == .windowOnly && self.overlay.level != .normal {
                    self.overlay.level = .normal
                    if self.lastOrderAnchor >= 0 {
                        self.overlay.order(.above, relativeTo: self.lastOrderAnchor)
                    }
                }
            }
            self.refreshTracking()
        })
        workspaceObservers.append(ws.addObserver(forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.refreshTracking()
        })
        workspaceObservers.append(ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            self?.sleeping = true
            self?.trackTimer?.invalidate()
        })
        workspaceObservers.append(ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.sleeping = false
            self?.refreshTracking()
        })
    }

    func scheduleFollow(every interval: TimeInterval) {
        if let t = trackTimer, t.isValid, t.timeInterval == interval { return }
        trackTimer?.invalidate()
        let timer = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            self?.refreshTracking()
        }
        timer.tolerance = interval >= 0.1 ? interval / 10 : 0
        trackTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func refreshTracking() {
        guard !sleeping else { return }
        let nextInterval = follow()
        scheduleFollow(every: nextInterval)
        updateMouseInteractivity()
    }

    func placeOverlay(_ frame: NSRect) {
        guard frame != lastFrame else { return }
        overlay.setFrame(frame, display: true)
        lastFrame = frame
    }

    func preferredDesktopFrame() -> NSRect {
        if let s = lastScreen, NSScreen.screens.contains(s) {
            return s.visibleFrame
        }
        return (NSScreen.screens.first ?? NSScreen.main)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }

    func setParkedOnDesktop(_ parked: Bool) {
        guard parked != parkedOnDesktop else { return }
        parkedOnDesktop = parked
        overlay.collectionBehavior = parked
            ? [.canJoinAllSpaces, .transient, .fullScreenAuxiliary, .ignoresCycle]
            : [.moveToActiveSpace, .transient, .fullScreenAuxiliary, .ignoresCycle]
    }

    func parkOnDesktop() {
        setParkedOnDesktop(true)
        placeOverlay(preferredDesktopFrame())
        if overlay.level != petFloatingLevel { overlay.level = petFloatingLevel }
        if !overlay.isVisible { overlay.orderFront(nil) }
    }

    func follow() -> TimeInterval {
        guard petVisible else {
            if overlay.isVisible { overlay.orderOut(nil) }
            return 0.5
        }

        if displayMode == .alwaysDesktop {
            sysAnim = false
            minimizedSince = nil
            restoringFromPark = false
            parkOnDesktop()
            return 0.2
        }

        if targetPID == nil { refreshTargetPID() }
        guard let pid = targetPID else {
            lastTargetNumber = -1
            lastOrderAnchor = -1
            if displayMode == .smartFollow {
                sysAnim = false
                restoringFromPark = false
                parkOnDesktop()
            } else {
                if overlay.isVisible { overlay.orderOut(nil) }
                setParkedOnDesktop(false)
            }
            return 0.5
        }

        let bootPIDs = Set(NSRunningApplication.runningApplications(withBundleIdentifier: bootAnimBundleID).map(\.processIdentifier))
        guard let t = findTargetWindow(pid: pid, overlayNumber: overlay.windowNumber, ignoredPIDs: bootPIDs) else {
            if NSRunningApplication(processIdentifier: pid) == nil { targetPID = nil }
            if displayMode == .windowOnly {
                if overlay.isVisible { overlay.orderOut(nil) }
                sysAnim = true
                stableSince = Date()
                return 0.15
            }
            if !parkedOnDesktop {
                if minimizedSince == nil {
                    minimizedSince = Date()
                    if overlay.isVisible { overlay.orderOut(nil) }
                }
                if Date().timeIntervalSince(minimizedSince!) < 0.25 {
                    return 0.1
                }
                sysAnim = false
                restoringFromPark = false
                parkOnDesktop()
                log("Antigravity minimized/hidden -> parked on desktop")
            } else {
                parkOnDesktop()
            }
            return 0.25
        }

        minimizedSince = nil
        let center = NSPoint(x: t.cocoaFrame.midX, y: t.cocoaFrame.midY)
        if let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) {
            lastScreen = screen
        }

        if parkedOnDesktop {
            if !restoringFromPark || t.cocoaFrame != restoreFrame {
                restoringFromPark = true
                restoreFrame = t.cocoaFrame
                restoreStableSince = Date()
                return 0.08
            }
            if Date().timeIntervalSince(restoreStableSince) < 0.18 {
                return 0.08
            }
            restoringFromPark = false
            setParkedOnDesktop(false)
            lastFrame = .zero
            log("Antigravity restored -> docked back to window \(t.number)")
        }

        let now = ProcessInfo.processInfo.systemUptime
        let frameChanged = t.cocoaFrame != lastFrame
        let mouseDown = NSEvent.pressedMouseButtons & 1 != 0
        if mouseDown && (frameChanged || now <= dragTrackingUntil) {
            dragTrackingUntil = now + 0.08
        }
        let trackingDrag = now <= dragTrackingUntil

        if frameChanged {
            if !trackingDrag && !sysAnim && overlay.isVisible {
                sysAnim = true
            }
            if sysAnim {
                stableSince = Date()
                lastFrame = t.cocoaFrame
            }
        }
        if sysAnim {
            if overlay.isVisible { overlay.orderOut(nil) }
            if Date().timeIntervalSince(stableSince) < 0.18 { return 0.1 }
            sysAnim = false
            lastFrame = .zero
        }

        placeOverlay(t.cocoaFrame)
        if overlay.isVisible && !parkedOnDesktop && !overlay.isOnActiveSpace { overlay.orderOut(nil) }

        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let otherJustActivated = frontPID != pid && Date().timeIntervalSince(lastOtherActivation) < 0.3
        let shouldDemote = (displayMode == .windowOnly) && (t.coveredByOtherApp || otherJustActivated)
        let level: NSWindow.Level = shouldDemote ? .normal : petFloatingLevel
        let levelChanged = overlay.level != level
        if levelChanged { overlay.level = level }

        lastOrderAnchor = t.orderAnchorNumber
        let wasVisible = overlay.isVisible
        if level == .normal {
            if !wasVisible || levelChanged || t.overlayNeedsOrdering {
                overlay.order(.above, relativeTo: t.orderAnchorNumber)
            }
        } else if !wasVisible {
            overlay.orderFront(nil)
        }

        if t.number != lastTargetNumber {
            lastTargetNumber = t.number
            log("Tracking Antigravity window \(t.number) \(t.cocoaFrame)")
        }

        if t.fullyCovered { return displayMode == .windowOnly ? 0.5 : 0.2 }
        guard trackingDrag else { return 0.1 }
        let hz = overlay.screen?.maximumFramesPerSecond ?? 60
        return 1.0 / Double(min(120, max(60, hz)))
    }

    // MARK: - Menu Bar

    func setupEditMenu() {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appSubmenu = NSMenu()
        appMenuItem.submenu = appSubmenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        NSApp.mainMenu = mainMenu
    }

    func setupMenu() {
        let d = UserDefaults.standard
        if d.object(forKey: Self.savedPosKey) == nil {
            d.set(d.object(forKey: Self.posKey) ?? Self.defaultPos, forKey: Self.savedPosKey)
        }
        d.set(d.object(forKey: Self.savedPosKey)!, forKey: Self.posKey)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.autosaveName = "neko_observer"
        statusItem.behavior = []
        let icon = NSImage(systemSymbolName: "cat.fill", accessibilityDescription: "Gemini 猫娘观察台")
            ?? NSImage(systemSymbolName: "pawprint.fill", accessibilityDescription: "Gemini 猫娘观察台")
        statusItem.button?.image = icon
        if icon == nil { statusItem.button?.title = "🐱" }

        let m = NSMenu()
        m.delegate = self

        let header = NSMenuItem(title: "Gemini 猫娘观察台 (macOS)", action: nil, keyEquivalent: "")
        header.isEnabled = false
        m.addItem(header)
        m.addItem(.separator())

        addItem("戳一下猫娘", #selector(pokeCat), m)
        addItem("遥测详情卡片", #selector(openCard), m)
        addItem("挂件设置…", #selector(openSettings), m)
        addItem("上下文观察窗口…", #selector(openObserver), m)
        addItem("每日 Token 统计…", #selector(openDaily), m)
        m.addItem(.separator())

        showPetItem = addItem("显示猫娘挂件", #selector(togglePetVisible), m)
        m.addItem(.separator())

        let modeHeader = NSMenuItem(title: "显示模式", action: nil, keyEquivalent: "")
        modeHeader.isEnabled = false
        m.addItem(modeHeader)
        modeSmartItem = addItem("智能跟随（始终置顶，最小化驻留桌面）", #selector(selectSmartFollow), m)
        modeWindowItem = addItem("仅限 Antigravity 窗口（切应用退后）", #selector(selectWindowOnly), m)
        modeDesktopItem = addItem("始终常驻桌面（全屏跨桌面）", #selector(selectAlwaysDesktop), m)
        m.addItem(.separator())

        addItem("打开 Sidecar 网页观察台…", #selector(openSidecarBrowser), m)
        addItem("重新加载挂件", #selector(reloadHud), m)
        addItem("查看日志…", #selector(openLog), m)
        m.addItem(.separator())
        addItem("卸载 Gemini 猫娘观察台…", #selector(uninstall), m)

        statusItem.menu = m
        refreshMenuStates()
    }

    @discardableResult
    func addItem(_ title: String, _ sel: Selector, _ m: NSMenu) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: sel, keyEquivalent: "")
        i.target = self
        m.addItem(i)
        return i
    }

    func menuWillOpen(_ menu: NSMenu) {
        refreshMenuStates()
    }

    func refreshMenuStates() {
        showPetItem.state = petVisible ? .on : .off
        let mode = displayMode
        modeSmartItem.state = mode == .smartFollow ? .on : .off
        modeWindowItem.state = mode == .windowOnly ? .on : .off
        modeDesktopItem.state = mode == .alwaysDesktop ? .on : .off
    }

    func ensureVisibleForAction(_ js: String) {
        if !petVisible {
            petVisible = true
            webView.evaluateJavaScript("window.__nekoSetVisible && window.__nekoSetVisible(true);", completionHandler: nil)
        }
        refreshTracking()
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    @objc func pokeCat() { ensureVisibleForAction("window.__nekoPoke && window.__nekoPoke();") }
    @objc func openCard() { ensureVisibleForAction("window.__nekoOpenCard && window.__nekoOpenCard();") }
    @objc func openSettings() { ensureVisibleForAction("window.__nekoOpenSettings && window.__nekoOpenSettings();") }
    @objc func openObserver() { ensureVisibleForAction("window.__nekoOpenObserver && window.__nekoOpenObserver();") }
    @objc func openDaily() { ensureVisibleForAction("window.__nekoOpenDaily && window.__nekoOpenDaily();") }

    @objc func togglePetVisible() {
        petVisible.toggle()
        let v = petVisible ? "true" : "false"
        webView.evaluateJavaScript("window.__nekoSetVisible && window.__nekoSetVisible(\(v));", completionHandler: nil)
        refreshMenuStates()
        refreshTracking()
    }

    func setDisplayMode(_ mode: DisplayMode) {
        displayMode = mode
        lastFrame = .zero
        minimizedSince = nil
        restoringFromPark = false
        sysAnim = false
        if mode != .alwaysDesktop && parkedOnDesktop {
            setParkedOnDesktop(false)
        }
        refreshMenuStates()
        refreshTracking()
        log("Display mode -> \(mode.rawValue)")
    }

    @objc func selectSmartFollow() { setDisplayMode(.smartFollow) }
    @objc func selectWindowOnly() { setDisplayMode(.windowOnly) }
    @objc func selectAlwaysDesktop() { setDisplayMode(.alwaysDesktop) }

    @objc func openSidecarBrowser() {
        guard bridge.port > 0,
              let url = URL(string: "http://127.0.0.1:\(bridge.port)/api/mac/ui-url?token=\(bridge.token)") else { return }
        URLSession.shared.dataTask(with: url) { data, _, _ in
            guard let data,
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let urlStr = obj["url"] as? String,
                  let targetURL = URL(string: urlStr) else { return }
            DispatchQueue.main.async {
                NSWorkspace.shared.open(targetURL)
            }
        }.resume()
    }

    @objc func reloadHud() {
        if bridge.port > 0 {
            loadHud(port: bridge.port, token: bridge.token)
        } else {
            bridge.start()
        }
    }

    @objc func openLog() {
        NSWorkspace.shared.open(logURL)
    }

    @objc func uninstall() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "卸载 Gemini 猫娘观察台？"
        alert.informativeText = "会停止并删除桌宠浮层 App、登录自启项和日志；Antigravity.app 本体从未被修改。个人配置（~/.gemini/config/plugins/gemini-neko-cockpit）默认保留。"
        alert.addButton(withTitle: "卸载")
        alert.addButton(withTitle: "取消")
        alert.buttons[0].hasDestructiveAction = true
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        bridge.stop()
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser
        try? fm.removeItem(at: home.appendingPathComponent("Library/LaunchAgents/\(appBundleID).plist"))
        try? fm.removeItem(at: logURL)
        try? fm.removeItem(at: pluginDir.appendingPathComponent(".macos_overlay.lock"))
        let bundle = Bundle.main.bundleURL
        if bundle.pathExtension == "app" { try? fm.removeItem(at: bundle) }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = ["bootout", "gui/\(getuid())/\(appBundleID)"]
        try? p.run()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { exit(0) }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
