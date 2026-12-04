// Trinity Agency — macOS 메뉴 막대 앱
//
// Dock 아이콘 없이 메뉴 막대에 상주하면서 Trinity Agency 서버(node server/index.js)를
// 백그라운드 자식 프로세스로 실행·감시한다.
//   - 서버가 죽으면 자동 재시작 (1분에 5번 넘게 죽으면 멈추고 오류 표시)
//   - 웹 UI / 작업 폴더 / 로그 열기, 서버 시작·중지·재시작
//   - 로그인 시 자동 실행 (~/Library/LaunchAgents)
//   - 앱을 종료하면 서버도 함께 종료 (앱이 비정상 종료돼도 서버가 AGENCY_PARENT_PID 로 감지해 내려감)
//
// 빌드: bash desktop/macos/build.sh  (README 의 "백그라운드 앱" 참고)

import AppKit
import Foundation

// MARK: - 설정

enum Settings {
    static let defaults = UserDefaults.standard
    static let bundleId = Bundle.main.bundleIdentifier ?? "com.trinity-agency.menubar"

    /// 빌드 스크립트가 Info.plist 에 기록한 프로젝트 폴더 (사용자가 바꿀 수 있음)
    static var projectDir: String {
        get {
            defaults.string(forKey: "projectDir")
                ?? (Bundle.main.object(forInfoDictionaryKey: "TrinityProjectDir") as? String)
                ?? ""
        }
        set { defaults.set(newValue, forKey: "projectDir") }
    }

    static var port: Int {
        let p = defaults.integer(forKey: "port")
        return p > 0 ? p : 4317
    }

    static var openUIOnStart: Bool {
        get { defaults.object(forKey: "openUIOnStart") as? Bool ?? true }
        set { defaults.set(newValue, forKey: "openUIOnStart") }
    }

    static var buildNodePath: String? { Bundle.main.object(forInfoDictionaryKey: "TrinityNodePath") as? String }
    static var buildPath: String? { Bundle.main.object(forInfoDictionaryKey: "TrinityPath") as? String }

    static var logDir: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/TrinityAgency")
    }
    static var logFile: URL { logDir.appendingPathComponent("server.log") }
    static var launchAgentFile: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(bundleId).plist")
    }
}

// MARK: - 환경 (GUI 앱은 셸의 PATH 를 물려받지 못하므로 로그인 셸에서 가져온다)

enum ShellEnv {
    static func loginPath() -> String? {
        let shell = ProcessInfo.processInfo.environment["SHELL"] ?? "/bin/zsh"
        let p = Process()
        p.executableURL = URL(fileURLWithPath: shell)
        // -i: .zshrc 까지 읽어야 nvm·npm 전역 경로가 잡힌다. 표식으로 출력 잡음을 걸러낸다.
        p.arguments = ["-ilc", "printf '\\n__TRINITY_PATH__%s\\n' \"$PATH\""]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let deadline = Date().addingTimeInterval(8)
        while p.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
        if p.isRunning { p.terminate(); return nil }
        let text = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        for line in text.split(separator: "\n") where line.hasPrefix("__TRINITY_PATH__") {
            let v = String(line.dropFirst("__TRINITY_PATH__".count))
            if !v.isEmpty { return v }
        }
        return nil
    }

    static func buildEnvironment() -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        var parts: [String] = []
        for source in [loginPath(), Settings.buildPath, env["PATH"]] {
            for item in (source ?? "").split(separator: ":").map(String.init) where !item.isEmpty && !parts.contains(item) {
                parts.append(item)
            }
        }
        for extra in ["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin", "\(home)/.npm-global/bin",
                      "/usr/bin", "/bin", "/usr/sbin", "/sbin"] where !parts.contains(extra) {
            parts.append(extra)
        }
        env["PATH"] = parts.joined(separator: ":")
        env["AGENCY_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        env["FORCE_COLOR"] = "0"
        return env
    }

    static func findNode(in env: [String: String]) -> String? {
        let fm = FileManager.default
        if let p = Settings.buildNodePath, fm.isExecutableFile(atPath: p) { return p }
        for dir in (env["PATH"] ?? "").split(separator: ":") {
            let candidate = "\(dir)/node"
            if fm.isExecutableFile(atPath: candidate) { return candidate }
        }
        return nil
    }
}

// MARK: - 서버 상태 (GET /api/health)

struct Health: Decodable {
    let app: String?
    let status: String?
    let phaseName: String?
    let goal: String?
    let active: Int?
    let quota: Int?
    let workspace: String?
    let project: String?
}

// MARK: - 서버 프로세스 관리

final class ServerController {
    enum State: Equatable {
        case stopped
        case waiting(String)   // Google Drive 마운트 대기 등
        case starting
        case running
        case external          // 다른 곳에서 이미 실행 중인 서버에 연결됨
        case failed(String)
    }

    private(set) var state: State = .stopped { didSet { if state != oldValue { onChange?() } } }
    private(set) var health: Health? { didSet { onChange?() } }
    var onChange: (() -> Void)?
    var onFirstReady: (() -> Void)?

    private var process: Process?
    private var logHandle: FileHandle?
    private var wantRunning = false
    private var crashTimes: [Date] = []
    private var pollTimer: Timer?
    private var waitTimer: Timer?
    private var waitStarted: Date?
    private var env: [String: String]?
    private var announcedReady = false

    var url: URL { URL(string: "http://localhost:\(Settings.port)")! }
    var workspace: String? { health?.workspace }

    init() {
        pollTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in self?.poll() }
    }

    // 시작
    func start() {
        wantRunning = true
        crashTimes.removeAll()
        launch()
    }

    private func launch() {
        guard wantRunning, process == nil else { return }
        waitTimer?.invalidate()
        let dir = Settings.projectDir
        let entry = (dir as NSString).appendingPathComponent("server/index.js")
        guard !dir.isEmpty else { state = .failed("프로젝트 폴더가 지정되지 않았습니다"); return }

        // 로그인 직후에는 Google Drive 가 아직 마운트되지 않았을 수 있다 → 최대 10분 대기
        guard FileManager.default.fileExists(atPath: entry) else {
            if waitStarted == nil { waitStarted = Date() }
            if Date().timeIntervalSince(waitStarted!) > 600 {
                waitStarted = nil
                state = .failed("프로젝트 폴더를 찾을 수 없습니다: \(dir)")
                return
            }
            state = .waiting("프로젝트 폴더 대기 중 (Google Drive 연결 확인)")
            waitTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: false) { [weak self] _ in self?.launch() }
            return
        }
        waitStarted = nil
        state = .starting

        // 이미 같은 포트에 Trinity 서버가 떠 있으면 새로 띄우지 않고 그 서버를 쓴다
        fetchHealth { [weak self] h in
            guard let self, self.wantRunning, self.process == nil else { return }
            if h?.app == "trinity-agency" {
                self.health = h
                self.state = .external
                self.readyOnce()
                return
            }
            self.spawn(dir: dir, entry: entry)
        }
    }

    private func spawn(dir: String, entry: String) {
        if env == nil { env = ShellEnv.buildEnvironment() }
        guard let env, let node = ShellEnv.findNode(in: env) else {
            state = .failed("node 를 찾을 수 없습니다. Node.js 20 이상을 설치하세요.")
            wantRunning = false
            return
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [entry, "--port", String(Settings.port)]
        p.currentDirectoryURL = URL(fileURLWithPath: dir)
        p.environment = env
        p.standardInput = FileHandle.nullDevice
        if let h = openLog() {
            p.standardOutput = h
            p.standardError = h
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.exited(proc) }
        }
        do {
            appendLog("\n===== \(Date()) 서버 시작: \(node) \(entry) --port \(Settings.port) =====\n")
            try p.run()
            process = p
        } catch {
            state = .failed("서버 실행 실패: \(error.localizedDescription)")
            wantRunning = false
        }
    }

    private func exited(_ proc: Process) {
        guard proc === process else { return }
        process = nil
        health = nil
        appendLog("===== \(Date()) 서버 종료 (code \(proc.terminationStatus)) =====\n")
        guard wantRunning else { state = .stopped; return }

        let now = Date()
        crashTimes = crashTimes.filter { now.timeIntervalSince($0) < 60 } + [now]
        if crashTimes.count > 5 {
            wantRunning = false
            state = .failed("서버가 반복해서 종료됩니다. 로그를 확인하세요.")
            return
        }
        state = .starting
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.launch() }
    }

    // 중지 — SIGTERM 후 5초 안에 안 내려가면 SIGKILL
    func stop(completion: (() -> Void)? = nil) {
        wantRunning = false
        waitTimer?.invalidate()
        waitStarted = nil
        guard let p = process, p.isRunning else {
            process = nil
            health = nil
            state = .stopped
            completion?()
            return
        }
        p.terminate()
        let pid = p.processIdentifier
        DispatchQueue.global().async {
            let deadline = Date().addingTimeInterval(5)
            while p.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
            if p.isRunning { kill(pid, SIGKILL); p.waitUntilExit() }
            DispatchQueue.main.async {
                self.process = nil
                self.health = nil
                self.state = .stopped
                completion?()
            }
        }
    }

    func restart() {
        stop { [weak self] in self?.start() }
    }

    func stopSync() {
        wantRunning = false
        guard let p = process, p.isRunning else { return }
        p.terminate()
        let deadline = Date().addingTimeInterval(5)
        while p.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
    }

    var isManaged: Bool { process != nil }

    // 상태 폴링
    private func poll() {
        guard state == .starting || state == .running || state == .external else { return }
        fetchHealth { [weak self] h in
            guard let self else { return }
            if let h, h.app == "trinity-agency" {
                self.health = h
                if self.state == .starting { self.state = .running }
                self.readyOnce()
            } else if self.state == .external {
                // 외부 서버가 내려갔다 → 직접 띄운다
                self.health = nil
                self.state = .starting
                self.launch()
            } else if self.state == .running {
                self.health = nil
            }
        }
    }

    private func readyOnce() {
        guard !announcedReady else { return }
        announcedReady = true
        onFirstReady?()
    }

    private func fetchHealth(_ done: @escaping (Health?) -> Void) {
        var req = URLRequest(url: url.appendingPathComponent("api/health"))
        req.timeoutInterval = 2
        URLSession.shared.dataTask(with: req) { data, resp, _ in
            var h: Health?
            if let data, (resp as? HTTPURLResponse)?.statusCode == 200 {
                h = try? JSONDecoder().decode(Health.self, from: data)
            }
            DispatchQueue.main.async { done(h) }
        }.resume()
    }

    // 로그
    private func openLog() -> FileHandle? {
        if let logHandle { return logHandle }
        let fm = FileManager.default
        try? fm.createDirectory(at: Settings.logDir, withIntermediateDirectories: true)
        // 10MB 넘으면 하나만 보관하고 새로 시작
        if let size = (try? fm.attributesOfItem(atPath: Settings.logFile.path))?[.size] as? Int, size > 10_000_000 {
            let old = Settings.logDir.appendingPathComponent("server.old.log")
            try? fm.removeItem(at: old)
            try? fm.moveItem(at: Settings.logFile, to: old)
        }
        if !fm.fileExists(atPath: Settings.logFile.path) {
            fm.createFile(atPath: Settings.logFile.path, contents: nil)
        }
        guard let h = try? FileHandle(forWritingTo: Settings.logFile) else { return nil }
        h.seekToEndOfFile()
        logHandle = h
        return h
    }

    private func appendLog(_ s: String) {
        guard let h = openLog(), let d = s.data(using: .utf8) else { return }
        h.seekToEndOfFile()
        h.write(d)
    }
}

// MARK: - 로그인 시 자동 실행 (LaunchAgent)

enum LoginItem {
    static var isEnabled: Bool { FileManager.default.fileExists(atPath: Settings.launchAgentFile.path) }

    static func setEnabled(_ on: Bool) throws {
        let file = Settings.launchAgentFile
        if on {
            let plist: [String: Any] = [
                "Label": Settings.bundleId,
                "ProgramArguments": ["/usr/bin/open", "-g", "-a", Bundle.main.bundlePath, "--args", "--login"],
                "RunAtLoad": true,
                "ProcessType": "Interactive",
            ]
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            try data.write(to: file, options: .atomic)
        } else if FileManager.default.fileExists(atPath: file.path) {
            try FileManager.default.removeItem(at: file)
        }
    }
}

// MARK: - 메뉴 막대 UI

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    let server = ServerController()
    var statusItem: NSStatusItem!
    let menu = NSMenu()

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.toolTip = "Trinity Agency"
        menu.delegate = self
        statusItem.menu = menu
        server.onChange = { [weak self] in self?.refreshIcon() }
        server.onFirstReady = { [weak self] in
            if Settings.openUIOnStart && !launchedHidden { self?.openUI() }
        }
        refreshIcon()
        server.start()
    }

    // 이미 실행 중일 때 Finder/Launchpad 에서 다시 열면 웹 UI 를 띄운다
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openUI()
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        server.stopSync()
    }

    // 상태 아이콘
    func refreshIcon() {
        let symbol: String
        switch server.state {
        case .running, .external:
            let busy = ["running", "paused"].contains(server.health?.status ?? "")
            symbol = busy ? "person.3.sequence.fill" : "person.3.fill"
        case .starting, .waiting: symbol = "person.3"
        case .stopped: symbol = "person.3"
        case .failed: symbol = "exclamationmark.triangle"
        }
        let img = NSImage(systemSymbolName: symbol, accessibilityDescription: "Trinity Agency")
        img?.isTemplate = true
        statusItem.button?.image = img
        statusItem.button?.appearsDisabled = (server.state == .stopped)
    }

    // 메뉴는 열 때마다 새로 그린다
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let title = NSMenuItem(title: "Trinity Agency", action: nil, keyEquivalent: "")
        title.isEnabled = false
        menu.addItem(title)
        for line in statusLines() {
            let item = NSMenuItem(title: line, action: nil, keyEquivalent: "")
            item.isEnabled = false
            menu.addItem(item)
        }
        menu.addItem(.separator())

        let up = server.state == .running || server.state == .external
        add("웹 UI 열기", #selector(openUI), key: "o", enabled: up)
        add("새 프로젝트 / 프로젝트 바꾸기…", #selector(openProjects), key: "n", enabled: up)
        add("작업 폴더 열기 (결과물)", #selector(openWorkspace), key: "f")
        menu.addItem(.separator())

        switch server.state {
        case .stopped, .failed:
            add("서버 시작", #selector(startServer), key: "s")
        default:
            add("서버 중지", #selector(stopServer), key: "s", enabled: server.state != .external)
        }
        add("서버 재시작", #selector(restartServer), key: "r", enabled: server.state != .external)
        add("로그 보기", #selector(openLog), key: "l")
        menu.addItem(.separator())

        let login = add("로그인 시 자동 실행", #selector(toggleLogin), key: "")
        login.state = LoginItem.isEnabled ? .on : .off
        let openOnStart = add("시작할 때 웹 UI 열기", #selector(toggleOpenOnStart), key: "")
        openOnStart.state = Settings.openUIOnStart ? .on : .off
        add("프로젝트 폴더 변경…", #selector(chooseProject), key: "")
        menu.addItem(.separator())
        add("Trinity Agency 종료", #selector(quit), key: "q")
    }

    func statusLines() -> [String] {
        var lines: [String] = []
        switch server.state {
        case .stopped: lines.append("○ 서버 중지됨")
        case .waiting(let why): lines.append("… \(why)")
        case .starting: lines.append("… 서버 시작 중")
        case .running: lines.append("● 실행 중 · localhost:\(Settings.port)")
        case .external: lines.append("● 실행 중 (외부에서 띄운 서버) · localhost:\(Settings.port)")
        case .failed(let why): lines.append("⚠ \(why)")
        }
        if let h = server.health {
            let label: [String: String] = [
                "idle": "대기 중", "running": "작업 진행 중", "paused": "일시정지", "completed": "납품 완료",
                "unresolved": "합의 실패로 종료", "failed": "실패", "stopped": "중단됨", "interrupted": "중단됨 (서버 재시작)",
            ]
            var s = "\(h.project ?? "프로젝트") · \(label[h.status ?? ""] ?? (h.status ?? "-"))"
            if let p = h.phaseName, !p.isEmpty, h.status == "running" { s += " · \(p)" }
            if let a = h.active, a > 0 { s += " · 세션 \(a)개 작업 중" }
            lines.append(s)
            if let g = h.goal, !g.isEmpty {
                lines.append("목표: " + (g.count > 40 ? String(g.prefix(40)) + "…" : g))
            }
            if let q = h.quota, q > 0 { lines.append("⛽ 한도 도달 CLI \(q)개 (다른 CLI 가 백업 중)") }
        }
        return lines
    }

    @discardableResult
    func add(_ title: String, _ action: Selector, key: String, enabled: Bool = true) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: enabled ? action : nil, keyEquivalent: key)
        item.target = self
        item.isEnabled = enabled
        menu.addItem(item)
        return item
    }

    // 동작
    @objc func openUI() { NSWorkspace.shared.open(server.url) }

    /// 웹 UI 의 프로젝트 창을 바로 연다 (새 프로젝트 시작·이전 프로젝트 열기)
    @objc func openProjects() {
        if let url = URL(string: "\(server.url.absoluteString)/?new=1") { NSWorkspace.shared.open(url) }
    }

    @objc func openWorkspace() {
        let path = server.workspace ?? (Settings.projectDir as NSString).appendingPathComponent("workspace")
        let url = URL(fileURLWithPath: path)
        if FileManager.default.fileExists(atPath: path) {
            NSWorkspace.shared.open(url)
        } else {
            alert("작업 폴더가 아직 없습니다", path)
        }
    }

    @objc func startServer() { server.start() }
    @objc func stopServer() { server.stop() }
    @objc func restartServer() { server.restart() }

    @objc func openLog() {
        let file = Settings.logFile
        if !FileManager.default.fileExists(atPath: file.path) {
            try? FileManager.default.createDirectory(at: Settings.logDir, withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: file.path, contents: nil)
        }
        // Console 앱으로 열어 실시간으로 이어지는 로그를 본다
        let console = URL(fileURLWithPath: "/System/Applications/Utilities/Console.app")
        if FileManager.default.fileExists(atPath: console.path) {
            NSWorkspace.shared.open([file], withApplicationAt: console, configuration: NSWorkspace.OpenConfiguration())
        } else {
            NSWorkspace.shared.open(file)
        }
    }

    @objc func toggleLogin() {
        do { try LoginItem.setEnabled(!LoginItem.isEnabled) } catch { alert("설정을 바꾸지 못했습니다", error.localizedDescription) }
    }

    @objc func toggleOpenOnStart() { Settings.openUIOnStart.toggle() }

    @objc func chooseProject() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.title = "Trinity Agency 프로젝트 폴더 선택 (package.json 과 server/ 가 있는 폴더)"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        if !Settings.projectDir.isEmpty { panel.directoryURL = URL(fileURLWithPath: Settings.projectDir) }
        guard panel.runModal() == .OK, let url = panel.url else { return }
        guard FileManager.default.fileExists(atPath: url.appendingPathComponent("server/index.js").path) else {
            alert("Trinity Agency 프로젝트 폴더가 아닙니다", "server/index.js 가 없습니다: \(url.path)")
            return
        }
        Settings.projectDir = url.path
        server.restart()
    }

    @objc func quit() {
        server.stop { NSApp.terminate(nil) }
    }

    func alert(_ title: String, _ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let a = NSAlert()
        a.messageText = title
        a.informativeText = text
        a.runModal()
    }
}

// MARK: - 아이콘 생성 (빌드 스크립트가 `--render-iconset <dir>` 로 호출)

func renderIconset(to dir: String) {
    let fm = FileManager.default
    try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let specs: [(String, Int)] = [
        ("icon_16x16", 16), ("icon_16x16@2x", 32), ("icon_32x32", 32), ("icon_32x32@2x", 64),
        ("icon_128x128", 128), ("icon_128x128@2x", 256), ("icon_256x256", 256), ("icon_256x256@2x", 512),
        ("icon_512x512", 512), ("icon_512x512@2x", 1024),
    ]
    for (name, px) in specs {
        let s = CGFloat(px)
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8,
                                         samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                         colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { continue }
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        let inset = s * 0.1
        let rect = NSRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
        let bg = NSBezierPath(roundedRect: rect, xRadius: rect.width * 0.225, yRadius: rect.width * 0.225)
        NSGradient(colors: [NSColor(srgbRed: 0.20, green: 0.22, blue: 0.45, alpha: 1),
                            NSColor(srgbRed: 0.09, green: 0.10, blue: 0.20, alpha: 1)])?.draw(in: bg, angle: -90)
        // 세 모델을 뜻하는 세 개의 원
        let colors = [NSColor(srgbRed: 0.85, green: 0.47, blue: 0.34, alpha: 1),  // Claude
                      NSColor(srgbRed: 0.30, green: 0.75, blue: 0.55, alpha: 1),  // GPT
                      NSColor(srgbRed: 0.36, green: 0.55, blue: 0.95, alpha: 1)]  // Gemini
        let r = rect.width * 0.17
        let c = NSPoint(x: rect.midX, y: rect.midY - rect.height * 0.02)
        let d = rect.width * 0.19
        for (i, color) in colors.enumerated() {
            let a = CGFloat.pi / 2 + CGFloat(i) * 2 * .pi / 3
            let p = NSPoint(x: c.x + cos(a) * d, y: c.y + sin(a) * d)
            color.withAlphaComponent(0.92).setFill()
            NSBezierPath(ovalIn: NSRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2)).fill()
        }
        NSGraphicsContext.restoreGraphicsState()
        if let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
        }
    }
}

// MARK: - 진입점

/// 로그인 항목(open -g)으로 실행된 경우에는 웹 UI 를 자동으로 띄우지 않는다
let args = CommandLine.arguments
let launchedHidden = args.contains("--login")
if let i = args.firstIndex(of: "--render-iconset"), i + 1 < args.count {
    renderIconset(to: args[i + 1])
    exit(0)
}

// 점검용: 메뉴 구성을 텍스트로 출력 (빌드 스크립트의 자체 점검에 사용)
if args.contains("--dump-menu") {
    let d = AppDelegate()
    d.menuNeedsUpdate(d.menu)
    for item in d.menu.items {
        if item.isSeparatorItem { print("---"); continue }
        let mark = item.state == .on ? "[v] " : ""
        let key = item.keyEquivalent.isEmpty ? "" : "  (⌘\(item.keyEquivalent.uppercased()))"
        print("\(mark)\(item.title)\(item.isEnabled ? "" : "  · 비활성")\(key)")
    }
    exit(0)
}

// 이미 실행 중이면 그 인스턴스를 쓰고 이 인스턴스는 끝낸다
let others = NSRunningApplication.runningApplications(withBundleIdentifier: Settings.bundleId)
    .filter { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
if !others.isEmpty {
    if let url = URL(string: "http://localhost:\(Settings.port)") { NSWorkspace.shared.open(url) }
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
