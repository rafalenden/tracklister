//
//  BrowserList.swift
//  Tracklister
//
//  The browsers on this Mac that the extension is made for, and whether it is on in each.
//

import AppKit
import SafariServices
import SwiftUI

/// A browser on this Mac.
struct ListedBrowser: Identifiable {
    /// Its bundle identifier.
    let id: String
    let app: URL
    var status: ExtensionStatus

    static let safari = "com.apple.Safari"
    var isSafari: Bool { id == Self.safari }

    var name: String { app.deletingPathExtension().lastPathComponent }
    var icon: NSImage { NSWorkspace.shared.icon(forFile: app.path) }

    /// Safari first, as it has the extension from the app.
    static func installed(safari: ExtensionStatus) -> [ListedBrowser] {
        func browser(_ id: String, _ status: @autoclosure () -> ExtensionStatus) -> ListedBrowser? {
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: id).map { ListedBrowser(id: id, app: $0, status: status()) }
        }
        var found = [browser(Self.safari, safari)]
        #if BROWSER_SUPPORT
        let reports = ExtensionReports()
        found += Browser.all.map { browser($0.id, reports.status(in: $0.id, opened: ExtensionReports.opened($0.id))) }
        #endif
        return found.compactMap(\.self)
    }

    /// Safari now and then says that it does not know the extension although it does, so it is
    /// asked a few times before that counts.
    static func statusInSafari() async -> ExtensionStatus {
        for attempt in 1...5 {
            let isOn: Bool? = await withCheckedContinuation { continuation in
                SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { state, _ in
                    continuation.resume(returning: state?.isEnabled)
                }
            }
            if isOn == true { return .on }
            #if BROWSER_SUPPORT
            if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: safari), SafariVersion.isTooOld(at: app) { return .outdated }
            #endif
            if isOn == false { return .off }
            if attempt < 5 { try? await Task.sleep(for: .milliseconds(300)) }
        }
        return .unknown
    }

    /// The extension for it, inside the app, which the user has to give the browser by hand: see
    /// `InstallSteps`. Always offered, as these browsers do not tell when it is switched off.
    var extensionFile: URL? {
        #if BROWSER_SUPPORT
        Browser.all.first { $0.id == id }.flatMap { $0.isFirefox ? Browser.firefoxFile : Browser.chromeFolder }
        #else
        nil
        #endif
    }
    var isFirefox: Bool { id == "org.mozilla.firefox" }
    /// Where the user installs it. On any other page Firefox blocks the file.
    var extensionsPage: String { isFirefox ? "about:addons" : "chrome://extensions" }

    /// Opens that page, and tells whether it did. macOS only opens web addresses in a browser, so
    /// the browser itself is asked to, which the user has to allow once for each of them.
    func openExtensionsPage() async -> Bool {
        _ = try? await NSWorkspace.shared.openApplication(at: app, configuration: .init())
        let (id, page) = (id, extensionsPage)
        // It waits for the user's answer.
        return await Task.detached {
            let event = NSAppleEventDescriptor(
                eventClass: AEEventClass(kInternetEventClass), eventID: AEEventID(kAEGetURL),
                targetDescriptor: NSAppleEventDescriptor(bundleIdentifier: id),
                returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
            event.setParam(NSAppleEventDescriptor(string: page), forKeyword: AEKeyword(keyDirectObject))
            return (try? event.sendEvent(options: .waitForReply, timeout: 120)) != nil
        }.value
    }

    /// Shows the extension in Safari's settings, or where to update a Safari that is too old. The
    /// sandbox does not let the app open that page in other browsers, so they only come to the front.
    func open() {
        if status == .outdated {
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Software-Update-Settings.extension")!)
        } else if isSafari {
            SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
        } else {
            NSWorkspace.shared.openApplication(at: app, configuration: .init())
        }
    }
}

struct BrowserList: View {
    /// Shows the steps for a browser. Not in here, as this list closes with the next click elsewhere.
    let onInstall: (ListedBrowser) -> Void
    @State private var browsers = ListedBrowser.installed(safari: .checking)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Tracklister in Your Browsers")
                    .font(.headline)
                Text("Install the extension to see the tracklist right on SoundCloud, YouTube and Mixcloud.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(browsers) { BrowserRow(browser: $0, onInstall: onInstall) }
        }
        .padding(16)
        .frame(width: 370)
        .task {
            // Something may be switched on, or a browser opened, while the list is shown.
            var safari = ExtensionStatus.unknown
            while !Task.isCancelled {
                let answer = await ListedBrowser.statusInSafari()
                if answer != .unknown { safari = answer }
                browsers = ListedBrowser.installed(safari: safari)
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }
}

struct BrowserRow: View {
    let browser: ListedBrowser
    let onInstall: (ListedBrowser) -> Void

    var body: some View {
        HStack(spacing: 10) {
            Image(nsImage: browser.icon)
                .resizable()
                .frame(width: 32, height: 32)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(browser.name)
                HStack(spacing: 5) {
                    Circle()
                        .fill(color)
                        .frame(width: 7, height: 7)
                        .accessibilityHidden(true)
                    Text(status)
                        .font(.callout)
                        .lineLimit(1)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if browser.extensionFile != nil {
                Button("Install…") { onInstall(browser) }
                    .accessibilityLabel("Install the extension in \(browser.name)")
            } else {
                let isOutdated = browser.status == .outdated
                Button(isOutdated ? "Update…" : browser.isSafari ? "Settings…" : "Open") { browser.open() }
                    .accessibilityLabel(isOutdated ? "Update \(browser.name)" : browser.isSafari ? "Safari extension settings" : "Open \(browser.name)")
            }
        }
    }

    private var status: String {
        switch browser.status {
        case .on: browser.isSafari ? "On" : "On when last opened"
        case .off: browser.isSafari ? "Off" : "Off or not installed"
        case .checking: "Checking…"
        case .closed(nil): "Open it to check"
        case .closed(let lastOn?): "Last on \(lastOn.formatted(.relative(presentation: .named)))"
        case .outdated: "Needs Safari \(SafariVersion.needed) or later"
        case .unknown: "Could not be checked"
        }
    }

    private var color: Color {
        switch browser.status {
        case .on: .green
        case .off, .outdated: .orange
        case .checking, .closed, .unknown: .secondary.opacity(0.5)
        }
    }
}

/// How to install the extension in a browser other than Safari. They only let the user do that.
/// It stays open meanwhile, and the folder opens when the user knows what it is for.
struct InstallSteps: View {
    let browser: ListedBrowser
    @Environment(\.dismiss) private var dismiss
    /// The page could not be opened, so its address was copied.
    @State private var hasCopied = false

    private var fileName: String { browser.extensionFile?.lastPathComponent ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                Image(nsImage: browser.icon)
                    .resizable()
                    .frame(width: 40, height: 40)
                    .accessibilityHidden(true)
                Text("Install the Extension in \(browser.name)")
                    .font(.headline)
            }
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 8, verticalSpacing: 12) {
                GridRow {
                    Text("1.")
                    HStack(alignment: .firstTextBaseline) {
                        Text(hasCopied ? "Paste the address **\(browser.extensionsPage)** in \(browser.name). It is copied." : "Open the page **\(browser.extensionsPage)** in \(browser.name).")
                        Spacer(minLength: 8)
                        Button("Open Page") {
                            Task {
                                hasCopied = await !browser.openExtensionsPage()
                                if hasCopied { copyToClipboard(browser.extensionsPage) }
                            }
                        }
                    }
                }
                if !browser.isFirefox {
                    GridRow {
                        Text("2.")
                        Text("Turn on **Developer mode** on that page.")
                    }
                }
                GridRow {
                    Text(browser.isFirefox ? "2." : "3.")
                    HStack(alignment: .firstTextBaseline) {
                        Text("Drag **\(fileName)** from the folder onto that page.")
                        Spacer(minLength: 8)
                        Button("Open Folder") {
                            // Not selected in there: for anything inside an app the Finder shows the app.
                            if let folder = browser.extensionFile?.deletingLastPathComponent() { NSWorkspace.shared.open(folder) }
                        }
                    }
                }
                if browser.isFirefox {
                    GridRow {
                        Text("3.")
                        Text("Click **Add** when Firefox asks.")
                    }
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Text(browser.isFirefox ? "Firefox then keeps it up to date by itself." : "Leave Tracklister where it is, as \(browser.name) loads the extension from the app.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("Done") { dismiss() }
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 420)
    }
}
