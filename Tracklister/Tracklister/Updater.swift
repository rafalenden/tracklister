//
//  Updater.swift
//  Tracklister
//
//  Looks for a new version on the page with the downloads once a day, and installs it after
//  a click. The extension for Safari comes along, as it is inside the app. Where it looks and
//  whose signature it accepts is in Info.plist.
//

#if BROWSER_SUPPORT // The Mac App Store updates its apps itself.
import Cocoa
import Sparkle

final class Updater {

    private let controller: SPUStandardUpdaterController

    init() {
        #if DEBUG
        let starts = false // Or a copy that is being worked on would be replaced.
        #else
        let starts = true
        #endif
        controller = SPUStandardUpdaterController(startingUpdater: starts, updaterDelegate: nil, userDriverDelegate: nil)
    }

    /// Below "About Tracklister". Sparkle greys it out while it cannot look.
    func addMenuItem() {
        guard let menu = NSApp.mainMenu?.items.first?.submenu else { return }
        let item = NSMenuItem(title: "Check for Updates…", action: #selector(SPUStandardUpdaterController.checkForUpdates(_:)), keyEquivalent: "")
        item.target = controller
        menu.insertItem(item, at: 1)
    }
}
#endif
