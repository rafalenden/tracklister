//
//  UpdateNotice.swift
//  Shared by the app and the browser extensions.
//
//  Tells the web extension when there is a newer Tracklister. The app looks for one itself
//  (see Updater.swift), but only while it is open, and many only ever use the extension.
//

import AppKit

nonisolated struct UpdateNotice {

    /// What the app itself looks at, see scripts/downloads.mjs.
    static let feed = URL(string: "https://github.com/rafalenden/tracklister/releases/latest/download/appcast.xml")!
    /// How long an answer counts, in seconds.
    static let interval: TimeInterval = 6 * 3600

    var store = UserDefaults.standard
    /// The build of this copy. The app and its extension for Safari have the same.
    var build = Int(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "") ?? .max
    var load: @Sendable () async -> String? = {
        var request = URLRequest(url: feed, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// The newest version if that is newer than this copy, such as "1.2.0".
    func newerVersion(now: Date = .now) async -> String? {
        let last = store.object(forKey: "Looked for updates") as? Date
        if last.map({ now.timeIntervalSince($0) < Self.interval && $0 <= now }) != true, let newest = await load().flatMap(Self.newest) {
            store.set(newest.build, forKey: "Newest build")
            store.set(newest.version, forKey: "Newest version")
            store.set(now, forKey: "Looked for updates")
        }
        guard store.integer(forKey: "Newest build") > build else { return nil }
        return store.string(forKey: "Newest version")
    }

    /// The version and the build that the feed tells of.
    static func newest(in feed: String) -> (version: String, build: Int)? {
        guard let build = feed.firstMatch(of: #/<sparkle:version>([0-9]+)</#).flatMap({ Int($0.1) }),
              let version = feed.firstMatch(of: #/<sparkle:shortVersionString>([0-9.]+)</#)?.1 else { return nil }
        return (String(version), build)
    }

    /// What the app is opened with to show the update. Its Info.plist has to name the scheme, or macOS
    /// refuses. A page could use it too, after the browser has asked: it only ever looks for updates.
    static let request = URL(string: "tracklister:update")!

    /// Opens the app, which then offers to install the update.
    static func openApp() async -> Bool {
        var app = Bundle.main.bundleURL
        // The extension for Safari is in Contents/PlugIns of the app.
        if app.pathExtension == "appex" { app = app.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() }
        return (try? await NSWorkspace.shared.open([request], withApplicationAt: app, configuration: .init())) != nil
    }
}
