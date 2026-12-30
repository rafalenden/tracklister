//
//  ExtensionStatus.swift
//  Tracklister
//
//  Tells in which browsers the extension is on. Safari can be asked. The others cannot,
//  and macOS keeps apps out of their folders, so there the extension reports by itself:
//  it starts the app as soon as it runs (see background.js), which is whenever the
//  browser is opened, and the app notes which browser that was.
//

import AppKit

/// Whether the extension is on in a browser, as far as the app can tell.
nonisolated enum ExtensionStatus: Equatable, Sendable {
    case on
    /// In browsers other than Safari also when it is not installed: there is no report either way.
    case off
    /// It is too early to tell.
    case checking
    /// The browser is closed. It was last seen to be on then, if ever.
    case closed(lastOn: Date?)
    /// Safari gave no answer.
    case unknown
}

#if BROWSER_SUPPORT
/// When the extension last reported from each browser.
nonisolated struct ExtensionReports {

    /// Shared by the app and the processes that browsers start, as they are the same program.
    var store = UserDefaults.standard

    /// How long after a browser was opened there must have been a report, in seconds.
    static let patience: TimeInterval = 20

    private func key(for browser: String) -> String { "Extension last on in \(browser)" }

    /// Notes the browser that has started this process.
    func noteCaller() {
        guard let browser = NSRunningApplication(processIdentifier: getppid())?.bundleIdentifier else { return }
        note(browser)
    }

    func note(_ browser: String, at date: Date = .now) {
        store.set(date, forKey: key(for: browser))
    }

    /// - Parameter opened: when the browser was opened, or nil if it is closed.
    func status(in browser: String, opened: Date?, now: Date = .now) -> ExtensionStatus {
        let lastOn = store.object(forKey: key(for: browser)) as? Date
        guard let opened else { return .closed(lastOn: lastOn) }
        // Switching it off is not reported, so that only shows once the browser was opened again.
        if let lastOn, lastOn >= opened { return .on }
        return now.timeIntervalSince(opened) < Self.patience ? .checking : .off
    }

    /// When a browser was opened, or nil if it is closed. If it runs several times, the first time.
    static func opened(_ browser: String) -> Date? {
        NSRunningApplication.runningApplications(withBundleIdentifier: browser)
            .compactMap { start(of: $0.processIdentifier) }
            .min()
    }

    /// When a process was started. `NSRunningApplication.launchDate` is often empty.
    static func start(of process: pid_t) -> Date? {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, process]
        guard sysctl(&name, u_int(name.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
        let time = info.kp_proc.p_starttime
        return Date(timeIntervalSince1970: Double(time.tv_sec) + Double(time.tv_usec) / 1_000_000)
    }
}
#endif
