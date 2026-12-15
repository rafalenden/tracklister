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

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The storyboard window is reused for the file scanner; the Safari
        // extension is reached from a button inside it.
        guard let window = NSApp.windows.first else { return }
        window.contentViewController = NSHostingController(rootView: FileScanView())
        window.title = "Tracklister"
        window.styleMask.insert(.resizable)
        window.setContentSize(NSSize(width: 560, height: 640))
        window.center()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

}
