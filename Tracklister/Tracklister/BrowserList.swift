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
        // Not Firefox yet, as there is no extension for it to install.
        found += Browser.all.filter { !$0.isFirefox }.map { browser($0.id, reports.status(in: $0.id, opened: ExtensionReports.opened($0.id))) }
        #endif
        return found.compactMap(\.self)
    }

    static func statusInSafari() async -> ExtensionStatus {
        await withCheckedContinuation { continuation in
            SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { state, _ in
                continuation.resume(returning: state.map { $0.isEnabled ? .on : .off } ?? .unknown)
            }
        }
    }

    /// Shows the extension in Safari's settings. The sandbox does not let the app open that page
    /// in other browsers, so they only come to the front.
    func open() {
        if isSafari {
            SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
        } else {
            NSWorkspace.shared.openApplication(at: app, configuration: .init())
        }
    }
}

struct BrowserList: View {
    @State private var browsers = ListedBrowser.installed(safari: .checking)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Tracklister in Your Browsers")
                .font(.headline)
            ForEach(browsers) { BrowserRow(browser: $0) }
            if browsers.contains(where: { !$0.isSafari }) {
                Text("In other browsers, it is under **chrome://extensions**.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(16)
        .frame(width: 340)
        .task {
            // Something may be switched on, or a browser opened, while the list is shown.
            while !Task.isCancelled {
                browsers = ListedBrowser.installed(safari: await ListedBrowser.statusInSafari())
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }
}

struct BrowserRow: View {
    let browser: ListedBrowser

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
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            Button(browser.isSafari ? "Settings…" : "Open") { browser.open() }
                .accessibilityLabel(browser.isSafari ? "Safari extension settings" : "Open \(browser.name)")
        }
    }

    private var status: String {
        switch browser.status {
        case .on: "On"
        case .off: browser.isSafari ? "Off" : "Off or not installed"
        case .checking: "Checking…"
        case .closed(nil): "Closed. Open it to check."
        case .closed(let lastOn?): "Closed. Last on \(lastOn.formatted(.relative(presentation: .named)))."
        case .unknown: "Could not be checked"
        }
    }

    private var color: Color {
        switch browser.status {
        case .on: .green
        case .off: .orange
        case .checking, .closed, .unknown: .secondary.opacity(0.5)
        }
    }
}
