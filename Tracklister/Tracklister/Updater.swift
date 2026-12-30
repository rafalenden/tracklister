//
//  Updater.swift
//  Tracklister
//
//  Looks for a new version whenever the app is started, and once a day while it stays open, and
//  installs it after a click. The extension for Safari comes along, as it is inside the app. Where
//  it looks and whose signature it accepts is in Info.plist.
//

#if BROWSER_SUPPORT // The Mac App Store updates its apps itself.
import Cocoa
import Combine
import Sparkle

final class Updater {

    private let controller: SPUStandardUpdaterController
    private var waiting: AnyCancellable?

    init() {
        #if DEBUG
        let starts = false // Or a copy that is being worked on would be replaced.
        #else
        let starts = true
        #endif
        controller = SPUStandardUpdaterController(startingUpdater: starts, updaterDelegate: nil, userDriverDelegate: nil)
    }

    /// Says nothing if there is none, or if the user has skipped it.
    func look() {
        whenFree { updater in
            if !updater.sessionInProgress { updater.checkForUpdatesInBackground() }
        }
    }

    /// For someone who has asked for the update: shows at once that it looks, and then what there is.
    /// What look() finds while the app is in use only comes up when the user returns to the app.
    func show() {
        whenFree { $0.checkForUpdates() }
    }

    /// Sparkle is busy for a moment when the app starts, and ignores what it is asked meanwhile.
    private func whenFree(_ action: @escaping (SPUUpdater) -> Void) {
        let updater = controller.updater
        waiting = updater.publisher(for: \.canCheckForUpdates)
            .receive(on: DispatchQueue.main)
            .first { _ in updater.canCheckForUpdates }
            .sink { _ in action(updater) }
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
