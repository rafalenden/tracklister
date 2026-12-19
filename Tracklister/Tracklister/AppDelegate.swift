//
//  AppDelegate.swift
//  Tracklister
//
//  Created by Rafał Enden on 15/12/2026.
//

import Cocoa
import SwiftUI

@main
class AppDelegate: NSObject, NSApplicationDelegate {

    private let model = ScanModel()

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The storyboard window is reused for the file scanner; the Safari
        // extension is reached from a button inside it.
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
    }

    /// A file dropped on the app's icon, or opened with it from the Finder.
    func application(_ application: NSApplication, open urls: [URL]) {
        guard let url = urls.first else { return }
        model.open(url)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

}
