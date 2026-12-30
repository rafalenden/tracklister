//
//  Browsers.swift
//  Tracklister
//
//  Connects browsers with the app. Safari finds the extension inside the app.
//  Chrome and those based on it load theirs from a folder inside the app, and Firefox
//  gets a file that Mozilla has signed. They learn where the app is from a small file
//  in a folder of theirs, which also says that only our extension may use it. The app
//  writes that file by itself, so that there is nothing to set up.
//

#if BROWSER_SUPPORT
import AppKit
import os

/// A browser other than Safari that the extension is made for.
nonisolated struct Browser: Sendable {
    /// Its bundle identifier.
    let id: String
    /// Where it looks for the file, inside the user's Application Support folder.
    let folder: String
    var isFirefox = false

    /// A new folder also has to be in "Tracklister Browsers.entitlements", as the
    /// sandbox only lets the app write its own file there.
    static let all = [
        Browser(id: "com.google.Chrome", folder: "Google/Chrome"),
        Browser(id: "org.mozilla.firefox", folder: "Mozilla", isFirefox: true),
        Browser(id: "com.microsoft.edgemac", folder: "Microsoft Edge"),
        Browser(id: "company.thebrowser.Browser", folder: "Arc/User Data"),
        Browser(id: "com.vivaldi.Vivaldi", folder: "Vivaldi"),
        // These look in Chrome's folder, even on a Mac without Chrome.
        Browser(id: "com.brave.Browser", folder: "Google/Chrome"),
        Browser(id: "com.operasoftware.Opera", folder: "Google/Chrome"),
    ]

    /// The ids of our extension, as in scripts/extensions.mjs. Once it is in the
    /// Chrome Web Store it has the id that the store gives it.
    static let chromeExtension = "mggjpmncoapegookofpbleihlhdfhfnm"
    static let firefoxExtension = "tracklister@enden.com"

    /// The extension for Chrome and those based on it. They read this folder again at every
    /// start, so that it is updated with the app. scripts/embed.mjs puts it there, and also the
    /// file for Firefox. A copy that was only built by Xcode has neither.
    static var chromeFolder: URL? { inside("Browser Extension/Tracklister for Chrome", isFolder: true) }
    /// The extension for Firefox, signed by Mozilla. Firefox copies it, and updates it by itself.
    static var firefoxFile: URL? { inside("Browser Extension/Tracklister for Firefox.xpi", isFolder: false) }

    private static func inside(_ path: String, isFolder: Bool) -> URL? {
        guard let url = Bundle.main.resourceURL?.appending(path: path, directoryHint: isFolder ? .isDirectory : .notDirectory),
              BrowserLinks.isInPlace(url), FileManager.default.fileExists(atPath: url.path) else { return nil }
        return url
    }

    /// How browsers name our extension when they start the app.
    static let callers = ["chrome-extension://\(chromeExtension)/", firefoxExtension]
}

/// The files that tell browsers where the app is.
nonisolated struct BrowserLinks {

    /// What a browser reads. The names are the browsers' own.
    private struct Manifest: Encodable {
        let name = NativeHost.name
        let description = "Recognises the songs of DJ sets for the Tracklister extension"
        let path: String
        let type = "stdio"
        var allowed_origins: [String]?
        var allowed_extensions: [String]?
    }

    /// The user's Application Support folder. In the sandbox, Foundation gives the app's own one.
    var support = getpwuid(getuid()).map { URL(fileURLWithPath: String(cString: $0.pointee.pw_dir)) }?
        .appending(path: "Library/Application Support", directoryHint: .isDirectory)
    /// The program that a browser has to start.
    var program = Bundle.main.executableURL
    /// Whether a browser is on this Mac.
    var isInstalled = { (browser: Browser) in NSWorkspace.shared.urlForApplication(withBundleIdentifier: browser.id) != nil }

    /// Tells every browser on this Mac to use this copy of the app. Of several copies,
    /// that is the one opened last. To be done again whenever the app is opened: it may
    /// have been moved or updated, and there may be a new browser.
    func connect() {
        guard let support, let program, Self.isInPlace(program) else { return }
        for browser in Browser.all where isInstalled(browser) {
            do {
                try connect(browser, with: program, in: support)
            } catch {
                // Such as a browser that was never opened, so that it has no folder yet.
                Logger(subsystem: NativeHost.name, category: "browsers")
                    .error("\(browser.id, privacy: .public) is not connected: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    private func connect(_ browser: Browser, with program: URL, in support: URL) throws {
        let manifest = browser.isFirefox
            ? Manifest(path: program.path, allowed_extensions: [Browser.firefoxExtension])
            : Manifest(path: program.path, allowed_origins: ["chrome-extension://\(Browser.chromeExtension)/"])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let content = try encoder.encode(manifest)

        let folder = support.appending(path: "\(browser.folder)/NativeMessagingHosts", directoryHint: .isDirectory)
        let file = folder.appending(path: "\(NativeHost.name).json")
        if (try? Data(contentsOf: file)) == content { return }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try content.write(to: file, options: .atomic)
    }

    /// Whether the app will still be there next time. macOS runs a download that was
    /// not moved from a temporary place, and a disk image goes away.
    static func isInPlace(_ file: URL) -> Bool {
        if file.path.contains("/AppTranslocation/") { return false }
        return (try? file.resourceValues(forKeys: [.volumeIsReadOnlyKey]))?.volumeIsReadOnly != true
    }
}
#endif
