// Rexurrect: a menu bar and Dock app around ~/.local/bin/rexurrect.
// Saves which agent conversation runs in each Rex pane, schedules a save every
// 15 minutes, and resumes the panes after a reboot. Both schedules are LaunchAgents
// inside this app (Contents/Library/LaunchAgents), registered with SMAppService, so
// System Settings shows them as one "Rexurrect" switch under Allow in Background.
// Clicking the Dock icon opens the restore window. Opening this app also opens Rex
// when it is closed, so a restore never fails because Rex was not running.
// Build: app/build.sh (icons go in ./icons/)

import AppKit
import OSLog
import ServiceManagement
import SwiftUI

private let home = FileManager.default.homeDirectoryForCurrentUser.path
private let runnerPath = home + "/.local/bin/rexurrect-run"
private let stateDir = home + "/.local/state/rexurrect"
private let autoSaveLabel = "io.github.charlesrhoward.rexurrect.autosave"
private let autoRestoreLabel = "io.github.charlesrhoward.rexurrect.autorestore"
private let autoRestoreKey = "wantsAutoRestore"
private let autoOpenWithinSecondsOfBoot: TimeInterval = 30 * 60
private let autoRestoreGiveUpSeconds: TimeInterval = 12 * 60
private let autoRestoreStartGraceSeconds: TimeInterval = 2 * 60
private let fallbackMenuBarSymbol = "arrow.triangle.2.circlepath"
private let menuBarIconSize = NSSize(width: 18, height: 18)
private let openAtLoginKey = "wantsOpenAtLogin"
private let rexBundleID = "com.superlogical.rex"
private let rexCLIPath = home + "/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"
private let rexServerWaitAttempts = 40
private let rexServerWaitIntervalNanoseconds: UInt64 = 500_000_000

/// The custom menu bar icon bundled by build.sh (MenuBarIcon.pdf/.svg/.png), drawn as a template image.
private let customMenuBarIcon: NSImage? = {
    // Prefer the pre-rendered template. AppKit logs graphics errors decoding the SVG mask.
    for fileExtension in ["png", "pdf", "svg"] {
        guard let url = Bundle.main.url(forResource: "MenuBarIcon", withExtension: fileExtension),
              let image = NSImage(contentsOf: url) else { continue }
        image.isTemplate = true
        image.size = menuBarIconSize
        return image
    }
    return nil
}()

// MARK: - Background agents

/// The app's LaunchAgents (Contents/Library/LaunchAgents/<label>.plist, written by build.sh).
enum BackgroundAgent {
    static let log = Logger(subsystem: "io.github.charlesrhoward.rexurrect", category: "agents")

    static func service(_ label: String) -> SMAppService { SMAppService.agent(plistName: "\(label).plist") }

    static func describe(_ status: SMAppService.Status) -> String {
        switch status {
        case .enabled: "enabled"
        case .notRegistered: "notRegistered"
        case .requiresApproval: "requiresApproval"
        case .notFound: "notFound"
        @unknown default: "unknown(\(status.rawValue))"
        }
    }

    /// Registers (or unregisters) and logs the outcome; returns the error text, if any.
    @discardableResult
    static func set(_ label: String, _ enabled: Bool) -> String? {
        let service = service(label)
        do {
            if enabled { try service.register() } else { try service.unregister() }
            log.notice("\(enabled ? "register" : "unregister", privacy: .public) \(label, privacy: .public): \(describe(service.status), privacy: .public)")
            return nil
        } catch {
            log.error("\(enabled ? "register" : "unregister", privacy: .public) \(label, privacy: .public) failed: \(error.localizedDescription, privacy: .public); status \(describe(service.status), privacy: .public)")
            return error.localizedDescription
        }
    }

    static func isEnabled(_ label: String) -> Bool { service(label).status == .enabled }

    /// Whether launchd is running the job right now, or hasn't run it yet this session ("runs = 0").
    static func isRunningOrPending(_ label: String) -> Bool {
        let launchctl = Process()
        let pipe = Pipe()
        launchctl.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        launchctl.arguments = ["print", "gui/\(getuid())/\(label)"]
        launchctl.standardOutput = pipe
        launchctl.standardError = FileHandle.nullDevice
        guard (try? launchctl.run()) != nil else { return false }
        let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        launchctl.waitUntilExit()
        return output.contains("state = running") || output.range(of: #"runs = 0\b"#, options: .regularExpression) != nil
    }

    /// Whether launchd has the job loaded. SMAppService can report .enabled for an agent that
    /// launchd never loaded (right after a loose copy with the same label was removed).
    static func isLoaded(_ label: String) -> Bool {
        let launchctl = Process()
        launchctl.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        launchctl.arguments = ["print", "gui/\(getuid())/\(label)"]
        launchctl.standardOutput = FileHandle.nullDevice
        launchctl.standardError = FileHandle.nullDevice
        guard (try? launchctl.run()) != nil else { return false }
        launchctl.waitUntilExit()
        return launchctl.terminationStatus == 0
    }

    /// Remembered so a rebuild, which can drop the registration, puts it back.
    static func wanted(_ label: String) -> Bool { UserDefaults.standard.bool(forKey: "wants.\(label)") }
    static func setWanted(_ label: String, _ wanted: Bool) { UserDefaults.standard.set(wanted, forKey: "wants.\(label)") }

    /// Unloads and deletes a loose ~/Library/LaunchAgents plist from an older install.
    /// Returns true when one was there, so the caller can register the app's own copy instead.
    static func removeLegacy(_ label: String) -> Bool {
        let path = home + "/Library/LaunchAgents/\(label).plist"
        guard FileManager.default.fileExists(atPath: path) else { return false }
        let launchctl = Process()
        launchctl.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        launchctl.arguments = ["bootout", "gui/\(getuid())/\(label)"]
        launchctl.standardOutput = FileHandle.nullDevice
        launchctl.standardError = FileHandle.nullDevice
        if (try? launchctl.run()) != nil {
            launchctl.waitUntilExit()
        }
        try? FileManager.default.removeItem(atPath: path)
        return true
    }
}

// MARK: - CLI output

struct CheckpointStatus: Decodable {
    let latestSavedAt: String?
    let latestPanes: Int
    let bootTime: String
    let restoreFile: String?
    let restoreSavedAt: String?
    // Absent from older CLIs.
    let restoredThisBoot: Bool?
    let restoreRunning: Bool?
    let autoRestoreStarted: Bool?
    let autoRestoreFinished: Bool?
    /// Why the last save was refused (most agent panes vanished at once), if it still is.
    let saveHeld: String?
}

struct PlanItem: Decodable, Identifiable {
    var id: String {
        listID ?? [blockId ?? "", sessionLabel, windowLabel, command].joined(separator: "\u{0}")
    }
    var listID: String?
    let blockId: String?
    let sessionLabel: String
    let windowLabel: String
    let program: String
    let source: String
    let command: String
    let action: String
    let detail: String
    let reason: String?
    let note: String?

    private enum CodingKeys: String, CodingKey {
        case blockId, sessionLabel, windowLabel, program, source, command, action, detail, reason, note
    }
}

struct RestoreResult: Decodable {
    let file: String
    let savedAt: String
    let applied: Bool
    let items: [PlanItem]

    private enum CodingKeys: String, CodingKey {
        case file, savedAt, applied, items
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        file = try container.decode(String.self, forKey: .file)
        savedAt = try container.decode(String.self, forKey: .savedAt)
        applied = try container.decode(Bool.self, forKey: .applied)
        let decoded = try container.decode([PlanItem].self, forKey: .items)
        items = decoded.enumerated().map { index, item in
            var copy = item
            copy.listID = "\(index)\u{0}\(item.blockId ?? "")\u{0}\(item.sessionLabel)\u{0}\(item.windowLabel)\u{0}\(item.command)"
            return copy
        }
    }
}

private struct CLIError: Decodable { let error: String }

// MARK: - Helpers

private struct ProcessOutput {
    let code: Int32
    let stdout: String
    let stderr: String
}

/// Runs a command off the main thread and returns its exit code, stdout, and stderr separately.
private func runProcess(_ path: String, _ arguments: [String]) async -> ProcessOutput {
    await withCheckedContinuation { continuation in
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: path)
            process.arguments = arguments
            let stdoutPipe = Pipe()
            let stderrPipe = Pipe()
            process.standardOutput = stdoutPipe
            process.standardError = stderrPipe
            do {
                try process.run()
            } catch {
                continuation.resume(returning: ProcessOutput(code: -1, stdout: "", stderr: "Could not run \(path): \(error.localizedDescription)"))
                return
            }
            var stdoutData = Data()
            var stderrData = Data()
            let group = DispatchGroup()
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                stdoutData = stdoutPipe.fileHandleForReading.readDataToEndOfFile()
                group.leave()
            }
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                stderrData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
                group.leave()
            }
            group.wait()
            process.waitUntilExit()
            continuation.resume(returning: ProcessOutput(
                code: process.terminationStatus,
                stdout: String(decoding: stdoutData, as: UTF8.self),
                stderr: String(decoding: stderrData, as: UTF8.self)
            ))
        }
    }
}

/// Runs rexurrect with --json and decodes stdout, or returns the CLI's error message.
private func runCheckpointJSON<T: Decodable>(_ type: T.Type, _ arguments: [String]) async -> Result<T, Error> {
    let result = await runProcess(runnerPath, arguments + ["--json"])
    let data = Data(result.stdout.utf8)
    if let value = try? JSONDecoder().decode(T.self, from: data) { return .success(value) }
    let fallback = [result.stdout, result.stderr]
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .first { !$0.isEmpty } ?? "CLI exited with status \(result.code)"
    let message = (try? JSONDecoder().decode(CLIError.self, from: data))?.error ?? fallback
    return .failure(NSError(domain: "Rexurrect", code: 1, userInfo: [NSLocalizedDescriptionKey: message]))
}

private let isoParser: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
}()

private func parseDate(_ text: String?) -> Date? { text.flatMap { isoParser.date(from: $0) } }

private func describe(_ date: Date?) -> String {
    guard let date else { return "never" }
    let formatter = DateFormatter()
    formatter.dateFormat = Calendar.current.isDateInToday(date) ? "HH:mm" : "MMM d, HH:mm"
    return formatter.string(from: date)
}

// MARK: - Model

@MainActor
final class CheckpointModel: ObservableObject {
    static let shared = CheckpointModel()

    @Published var status: CheckpointStatus?
    @Published var plan: RestoreResult?
    @Published var planError: String?
    @Published var lastMessage: String?
    @Published private var busyCount = 0
    var isBusy: Bool { busyCount > 0 }
    private var mutatingOperationInFlight = false
    private var waitingForAutoRestore = false
    private var statusGeneration = 0
    private var appliedStatusGeneration = 0
    private var planGeneration = 0
    private var appliedPlanGeneration = 0
    @Published var autoSaveEnabled = BackgroundAgent.isEnabled(autoSaveLabel)
    @Published var autoRestoreEnabled = BackgroundAgent.isEnabled(autoRestoreLabel)
    @Published var openAtLogin = SMAppService.mainApp.status == .enabled

    private var directoryWatcher: DispatchSourceFileSystemObject?
    private var watcherDebounceWorkItem: DispatchWorkItem?
    private var statusRefreshTask: Task<Void, Never>?
    private var needsAnotherStatusRefresh = false
    private var restoreWindow: NSWindow?

    private func withBusy<T>(_ body: () async -> T) async -> T {
        busyCount += 1
        defer { busyCount -= 1 }
        return await body()
    }

    var pendingCount: Int { plan?.items.filter { $0.action == "run" }.count ?? 0 }
    var closedCount: Int { plan?.items.filter { $0.reason == "closed" }.count ?? 0 }
    var failedCount: Int { plan?.items.filter { $0.reason == "failed" }.count ?? 0 }

    private init() {
        Task { await start() }
    }

    private func start() async {
        firstLaunchSetup()
        adoptLegacyAgents()
        keepLoginItemRegistered()
        watchStateDirectory()
        await openRexIfClosed()
        await refreshStatus()
        guard shouldOfferRestoreAtLaunch() else { return }
        // Restore at Login is bringing the panes back: don't race it with a second restore.
        // Offer what is left once it has finished (or after 12 minutes, if it never does).
        if autoRestoreEnabled, !autoRestoreSettled {
            waitingForAutoRestore = true
            lastMessage = "Restore at Login is bringing your panes back…"
            scheduleAutoRestoreFallback(after: autoRestoreGiveUpSeconds)
            scheduleAutoRestoreStartCheck()
            // The login restore may have finished between the first status read and now.
            await refreshStatus()
            return
        }
        await offerRestoreIfAnythingLeft()
    }

    /// The login restore has finished (restored, gave up, or found nothing) and no restore runs.
    /// An older CLI reports none of this: then don't wait at all.
    private var autoRestoreSettled: Bool {
        guard let status else { return false }
        guard status.restoredThisBoot != nil, status.autoRestoreFinished != nil else { return true }
        return status.restoreRunning != true && (status.restoredThisBoot == true || status.autoRestoreFinished == true)
    }

    /// The login agent can be registered yet never run: if it hasn't started within 2 minutes of
    /// launch, stop waiting for it.
    private func scheduleAutoRestoreStartCheck() {
        DispatchQueue.main.asyncAfter(deadline: .now() + autoRestoreStartGraceSeconds) { [weak self] in
            Task { @MainActor in
                guard let self, self.waitingForAutoRestore else { return }
                await self.refreshStatus()
                guard self.waitingForAutoRestore, self.status?.autoRestoreStarted != true, self.status?.restoreRunning != true else { return }
                // Under heavy load launchd may start the job late: keep waiting while it runs or hasn't run yet.
                let label = autoRestoreLabel
                let pending = await Task.detached { BackgroundAgent.isRunningOrPending(label) }.value
                if pending {
                    self.scheduleAutoRestoreStartCheck()
                    return
                }
                await self.finishWaitingForAutoRestore()
            }
        }
    }

    /// If the login restore never reports back, offer Resume anyway; never while a restore runs.
    private func scheduleAutoRestoreFallback(after seconds: TimeInterval) {
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            Task { @MainActor in
                guard let self, self.waitingForAutoRestore else { return }
                await self.refreshStatus()
                guard self.waitingForAutoRestore else { return }
                if self.status?.restoreRunning == true {
                    self.scheduleAutoRestoreFallback(after: 120)
                    return
                }
                await self.finishWaitingForAutoRestore()
            }
        }
    }

    private func offerRestoreIfAnythingLeft() async {
        await loadPlan()
        // Rex may have brought every conversation back itself: then there is nothing to ask.
        guard pendingCount > 0 || failedCount > 0 || planError != nil else { return }
        showRestoreWindow()
    }

    private func finishWaitingForAutoRestore() async {
        guard waitingForAutoRestore else { return }
        waitingForAutoRestore = false
        lastMessage = nil
        await offerRestoreIfAnythingLeft()
    }

    /// Auto-save and Open at Login default to on the first time the app runs.
    private func firstLaunchSetup() {
        let key = "didFirstLaunchSetup"
        guard !UserDefaults.standard.bool(forKey: key) else { return }
        UserDefaults.standard.set(true, forKey: key)
        setAutoSave(true)
        setOpenAtLogin(true)
    }

    /// Older installs wrote loose plists to ~/Library/LaunchAgents, which System Settings lists
    /// as anonymous "rexurrect-run" items. Move each one that is on into this app.
    /// `install.sh --auto-restore` asks for auto-restore through the wantsAutoRestore default.
    private func adoptLegacyAgents() {
        // Right after the loose copy goes, status can still read .enabled from its old record,
        // so register by what the user asked for, not by status.
        if BackgroundAgent.removeLegacy(autoSaveLabel) { setAutoSave(true) }
        let legacyRestore = BackgroundAgent.removeLegacy(autoRestoreLabel)
        if legacyRestore || (UserDefaults.standard.bool(forKey: autoRestoreKey) && !BackgroundAgent.wanted(autoRestoreLabel)) {
            setAutoRestore(true)
        }
    }

    /// A rebuild re-signs the app, which can drop its login item and agents; register them again if wanted.
    private func keepLoginItemRegistered() {
        if UserDefaults.standard.bool(forKey: openAtLoginKey), SMAppService.mainApp.status != .enabled {
            try? SMAppService.mainApp.register()
            openAtLogin = SMAppService.mainApp.status == .enabled
        }
        // Status alone can't be trusted: a new build (new ad-hoc signature) leaves launchd unable
        // to spawn the old registration (EX_CONFIG), and a register right after a loose copy was
        // removed can read .enabled without loading. Re-register on a new build or when launchd
        // doesn't have the job.
        let build = Bundle.main.object(forInfoDictionaryKey: "RexurrectBuild") as? String ?? ""
        let previousBuild = UserDefaults.standard.string(forKey: "registeredBuild")
        let upgradedBuild = previousBuild != nil && previousBuild != build
        for label in [autoSaveLabel, autoRestoreLabel] where BackgroundAgent.wanted(label) {
            guard upgradedBuild || !BackgroundAgent.isLoaded(label) else { continue }
            BackgroundAgent.set(label, false)
            BackgroundAgent.set(label, true)
            if !BackgroundAgent.isLoaded(label) {
                BackgroundAgent.log.error("\(label, privacy: .public) still not loaded after registering")
                lastMessage = "Background saving is off: open Login Items and allow Rexurrect"
            }
        }
        UserDefaults.standard.set(build, forKey: "registeredBuild")
        autoSaveEnabled = BackgroundAgent.isEnabled(autoSaveLabel)
        autoRestoreEnabled = BackgroundAgent.isEnabled(autoRestoreLabel)
    }

    /// After a reboot, offer the restore when a checkpoint from before the boot exists.
    private func shouldOfferRestoreAtLaunch() -> Bool {
        guard let status, let boot = parseDate(status.bootTime), let saved = parseDate(status.restoreSavedAt) else { return false }
        return saved < boot && Date().timeIntervalSince(boot) < autoOpenWithinSecondsOfBoot
    }

    /// Refresh the menu whenever a save writes into the checkpoint folder.
    private func watchStateDirectory() {
        try? FileManager.default.createDirectory(atPath: stateDir, withIntermediateDirectories: true)
        let descriptor = open(stateDir, O_EVTONLY)
        guard descriptor >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: .write, queue: .main)
        source.setEventHandler { [weak self] in self?.scheduleWatchedStatusRefresh() }
        source.setCancelHandler { close(descriptor) }
        source.resume()
        directoryWatcher = source
    }

    private func scheduleWatchedStatusRefresh() {
        watcherDebounceWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.watcherDebounceWorkItem = nil
            self?.triggerCoalescedStatusRefresh()
        }
        watcherDebounceWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
    }

    private func triggerCoalescedStatusRefresh() {
        if statusRefreshTask != nil {
            needsAnotherStatusRefresh = true
            return
        }
        statusRefreshTask = Task { [weak self] in
            guard let self else { return }
            repeat {
                self.needsAnotherStatusRefresh = false
                await self.refreshStatus()
            } while self.needsAnotherStatusRefresh
            self.statusRefreshTask = nil
        }
    }

    var isRexRunning: Bool { !NSRunningApplication.runningApplications(withBundleIdentifier: rexBundleID).isEmpty }

    /// Opens Rex.app when it is not running, and waits until its server answers.
    /// - Parameter bringToFront: true shows Rex; false opens it behind the restore window.
    func openRexIfClosed(bringToFront: Bool = false) async {
        if isRexRunning {
            if bringToFront { NSRunningApplication.runningApplications(withBundleIdentifier: rexBundleID).first?.activate() }
            // At login Rex can be open seconds before its server answers.
            _ = await waitForRexServer()
            return
        }
        guard let rexURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: rexBundleID) else {
            lastMessage = "Rex.app is not installed"
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = bringToFront
        lastMessage = "Opening Rex…"
        do {
            _ = try await NSWorkspace.shared.openApplication(at: rexURL, configuration: configuration)
        } catch {
            lastMessage = "Could not open Rex: \(error.localizedDescription)"
            return
        }
        lastMessage = await waitForRexServer() ? "Opened Rex" : "Rex is open but its server is not answering yet"
    }

    /// Rex has no "server ready" event, so try a cheap command a bounded number of times (20 s at most).
    private func waitForRexServer() async -> Bool {
        for _ in 0..<rexServerWaitAttempts {
            if await runProcess(rexCLIPath, ["--autostart=false", "ls", "--json"]).code == 0 { return true }
            try? await Task.sleep(nanoseconds: rexServerWaitIntervalNanoseconds)
        }
        return false
    }

    func refreshStatus() async {
        // Overlapping refreshes (launch + folder watcher) can finish out of order. Apply a result
        // unless a newer one was already applied, so the first answer is never thrown away.
        statusGeneration += 1
        let generation = statusGeneration
        let result = await runCheckpointJSON(CheckpointStatus.self, ["status"])
        guard generation > appliedStatusGeneration else { return }
        switch result {
        case .success(let value):
            status = value
            appliedStatusGeneration = generation
        case .failure(let error):
            lastMessage = error.localizedDescription
        }
        if waitingForAutoRestore, autoRestoreSettled {
            await finishWaitingForAutoRestore()
        }
    }

    func saveNow(force: Bool = false) async {
        guard !mutatingOperationInFlight else { return }
        mutatingOperationInFlight = true
        defer { mutatingOperationInFlight = false }
        await withBusy {
            let result = await runProcess(runnerPath, force ? ["save", "--force"] : ["save"])
            let text = result.code == 0
                ? result.stdout
                : (result.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? result.stdout : result.stderr)
            let lastLine = text.split(separator: "\n").last.map(String.init) ?? ""
            lastMessage = result.code == 0 ? (lastLine.hasPrefix("Unchanged") ? "No changes since the last save" : "Saved") : lastLine
            await refreshStatus()
        }
    }

    func loadPlan() async {
        // Overlapping plan loads can finish out of order. Apply a result (or error)
        // unless a newer generation was already applied.
        planGeneration += 1
        let generation = planGeneration
        await withBusy {
            let result = await runCheckpointJSON(RestoreResult.self, ["restore"])
            guard generation > appliedPlanGeneration else { return }
            appliedPlanGeneration = generation
            switch result {
            case .success(let value):
                plan = value
                planError = nil
            case .failure(let error):
                plan = nil
                planError = error.localizedDescription
            }
        }
    }

    func applyRestore(reopenClosed: Bool = false) async {
        guard !mutatingOperationInFlight, let file = plan?.file else { return }
        mutatingOperationInFlight = true
        defer { mutatingOperationInFlight = false }
        // Discard any pre-apply loadPlan() still in flight; this method reloads the plan on completion.
        planGeneration += 1
        appliedPlanGeneration = planGeneration
        await withBusy {
            await openRexIfClosed()
            switch await runCheckpointJSON(RestoreResult.self, ["restore", file, "--apply"] + (reopenClosed ? ["--reopen-closed"] : [])) {
            case .success(let value):
                let resumed = value.items.filter { $0.action == "run" }.count
                let failures = value.items.filter { $0.reason == "failed" }
                if let first = failures.first {
                    lastMessage = "Sent \(resumed), failed \(failures.count). \(first.windowLabel) — \(first.detail)"
                } else {
                    lastMessage = "Resumed \(resumed) pane\(resumed == 1 ? "" : "s")"
                    await openRexIfClosed(bringToFront: true)
                }
            case .failure(let error):
                // lastMessage, not planError: the plan reload below would clear planError at once.
                lastMessage = error.localizedDescription
            }
            await loadPlan()
        }
    }

    func setAutoSave(_ enabled: Bool) {
        autoSaveEnabled = setAgent(autoSaveLabel, enabled, name: "Auto-save")
    }

    func setAutoRestore(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: autoRestoreKey)
        autoRestoreEnabled = setAgent(autoRestoreLabel, enabled, name: "Restore at Login")
    }

    private func setAgent(_ label: String, _ enabled: Bool, name: String) -> Bool {
        BackgroundAgent.setWanted(label, enabled)
        try? FileManager.default.createDirectory(atPath: stateDir, withIntermediateDirectories: true)
        if let error = BackgroundAgent.set(label, enabled) { lastMessage = "\(name): \(error)" }
        return BackgroundAgent.isEnabled(label)
    }

    func setOpenAtLogin(_ enabled: Bool) {
        UserDefaults.standard.set(enabled, forKey: openAtLoginKey)
        do {
            if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            lastMessage = "Open at Login: \(error.localizedDescription)"
        }
        openAtLogin = SMAppService.mainApp.status == .enabled
    }

    func showRestoreWindow() {
        if restoreWindow == nil {
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 760, height: 520),
                styleMask: [.titled, .closable, .resizable, .miniaturizable],
                backing: .buffered,
                defer: false
            )
            window.title = "Restore Rex Panes"
            window.isReleasedWhenClosed = false
            window.contentView = NSHostingView(rootView: RestoreView().environmentObject(self))
            window.center()
            restoreWindow = window
        }
        NSApp.activate(ignoringOtherApps: true)
        restoreWindow?.makeKeyAndOrderFront(nil)
        guard !mutatingOperationInFlight else { return }
        Task {
            await withBusy {
                await openRexIfClosed()
                guard !mutatingOperationInFlight else { return }
                await loadPlan()
            }
        }
    }
}

// MARK: - Views

struct RestoreView: View {
    @EnvironmentObject private var model: CheckpointModel

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            if let error = model.planError {
                Text(error).foregroundStyle(.red).textSelection(.enabled)
            }
            if let plan = model.plan {
                List(plan.items) { item in PlanRow(item: item) }
                    .listStyle(.inset(alternatesRowBackgrounds: true))
            } else {
                Spacer()
            }
            footer
        }
        .padding(16)
        .frame(minWidth: 560, minHeight: 360)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Checkpoint from \(describe(parseDate(model.plan?.savedAt)))").font(.headline)
            Text("Panes already running their agent are skipped. Missing tabs are recreated.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
    }

    private var footer: some View {
        HStack {
            if let message = model.lastMessage { Text(message).foregroundStyle(.secondary) }
            Spacer()
            if model.isBusy { ProgressView().controlSize(.small) }
            Button(model.failedCount > 0 ? "Refresh to Retry" : "Refresh") { Task { await model.loadPlan() } }
                .disabled(model.isBusy)
            if model.closedCount > 0 {
                // Tabs closed since the reboot stay closed unless asked for.
                // Runs a full restore that also recreates the closed ones, so say so.
                Button(model.pendingCount == 0
                    ? "Reopen \(model.closedCount) Closed Tab\(model.closedCount == 1 ? "" : "s")"
                    : "Resume All, Including \(model.closedCount) Closed") {
                    Task { await model.applyRestore(reopenClosed: true) }
                }
                .disabled(model.isBusy)
            }
            Button(model.pendingCount == 0 ? "Nothing to Resume" : "Resume \(model.pendingCount) Pane\(model.pendingCount == 1 ? "" : "s")") {
                Task { await model.applyRestore() }
            }
            .keyboardShortcut(.defaultAction)
            .disabled(model.isBusy || model.pendingCount == 0)
        }
    }
}

struct PlanRow: View {
    let item: PlanItem

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack {
                Image(systemName: item.reason == "failed" ? "exclamationmark.triangle" : (item.action == "run" ? "play.circle.fill" : "checkmark.circle"))
                    .foregroundStyle(item.reason == "failed" ? Color.red : (item.action == "run" ? Color.accentColor : Color.secondary))
                Text("\(item.sessionLabel) › \(item.windowLabel)").fontWeight(.medium)
                Spacer()
                Text(item.action == "run" ? "will resume (\(item.detail))" : item.detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Text(item.command)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
            if let note = item.note {
                Text(note).font(.caption).foregroundStyle(.orange)
            }
        }
        .padding(.vertical, 2)
    }
}

struct MenuContent: View {
    @EnvironmentObject private var model: CheckpointModel

    var body: some View {
        let saved = parseDate(model.status?.latestSavedAt)
        Text("Last saved \(describe(saved)) · \(model.status?.latestPanes ?? 0) panes")
        if let message = model.lastMessage { Text(message) }
        if model.status?.saveHeld != nil {
            Text("Save held: most agent panes are gone. Restore them, or save anyway.")
            Button("Save Anyway") { Task { await model.saveNow(force: true) } }
                .disabled(model.isBusy)
        }
        Divider()
        Button("Save Now") { Task { await model.saveNow() } }
            .keyboardShortcut("s")
            .disabled(model.isBusy)
        Button("Restore Panes…") { model.showRestoreWindow() }
            .keyboardShortcut("r")
        Button("Open Rex") { Task { await model.openRexIfClosed(bringToFront: true) } }
            .keyboardShortcut("o")
        Divider()
        Toggle("Auto-save Every 15 Minutes", isOn: Binding(get: { model.autoSaveEnabled }, set: { model.setAutoSave($0) }))
        Toggle("Restore at Login", isOn: Binding(get: { model.autoRestoreEnabled }, set: { model.setAutoRestore($0) }))
        Toggle("Open at Login", isOn: Binding(get: { model.openAtLogin }, set: { model.setOpenAtLogin($0) }))
        Button("Show Checkpoints in Finder") { NSWorkspace.shared.open(URL(fileURLWithPath: stateDir)) }
        Divider()
        // The schedules are launchd agents, not this process: quitting leaves them running.
        if model.autoSaveEnabled || model.autoRestoreEnabled {
            Text("Saving and restore keep running after you quit")
        }
        Button("Quit Rexurrect") { NSApp.terminate(nil) }
            .keyboardShortcut("q")
    }
}

/// Clicking the Dock icon opens the restore window (and Rex, if it is closed).
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        Task { @MainActor in CheckpointModel.shared.showRestoreWindow() }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

@main
struct RexurrectApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @ObservedObject private var model = CheckpointModel.shared

    var body: some Scene {
        MenuBarExtra {
            MenuContent().environmentObject(model)
        } label: {
            if let icon = customMenuBarIcon {
                Image(nsImage: icon)
            } else {
                Image(systemName: fallbackMenuBarSymbol)
            }
        }
    }
}
