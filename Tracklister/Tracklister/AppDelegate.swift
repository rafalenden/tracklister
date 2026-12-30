//
//  AppDelegate.swift
//  Tracklister
//
//  Created by Rafał Enden on 15/12/2026.
//

import Cocoa
import SwiftUI

class AppDelegate: NSObject, NSApplicationDelegate {

    private let model = ScanModel()
    #if BROWSER_SUPPORT
    private let updater = Updater()
    /// Whether the app is ready to show an update, and whether the extension has asked for that.
    private var hasLaunched = false
    private var wantsUpdate = false
    #endif

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The storyboard window is reused for the file scanner; the browsers and
        // their extension are listed behind a button inside it.
        guard let window = NSApp.windows.first else { return }
        let host = NSHostingController(rootView: FileScanView(model: model))
        // The view names the window and fills its toolbar.
        host.sceneBridgingOptions = [.title, .toolbars]
        window.contentViewController = host
        window.styleMask.insert([.resizable, .miniaturizable])
        window.toolbarStyle = .unified
        window.setContentSize(NSSize(width: 600, height: 680))
        window.center()
        // Opens where and as large as it was left.
        window.setFrameAutosaveName("Tracklister")
        connectBrowsers()
        #if BROWSER_SUPPORT
        updater.addMenuItem()
        hasLaunched = true
        if wantsUpdate { updater.show() } else { updater.look() }
        #endif
    }

    /// Someone whose browser asked them to open the app may have had it open already.
    func applicationDidBecomeActive(_ notification: Notification) {
        connectBrowsers()
    }

    private func connectBrowsers() {
        #if BROWSER_SUPPORT
        Task.detached(priority: .utility) { BrowserLinks().connect() }
        #endif
    }

    /// A file dropped on the app's icon, or opened with it from the Finder. Or the extension, in
    /// which the user has clicked on "Update…"; if that starts the app, this comes before the window.
    func application(_ application: NSApplication, open urls: [URL]) {
        guard let url = urls.first else { return }
        #if BROWSER_SUPPORT
        if url == UpdateNotice.request {
            wantsUpdate = true
            if hasLaunched { updater.show() }
            return
        }
        #endif
        guard url.isFileURL else { return }
        model.open(url)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

}
