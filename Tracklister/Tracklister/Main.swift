//
//  Main.swift
//  Tracklister
//
//  The app is started in two ways: by the user, or without a window by a browser
//  whose extension has something to ask. Both are the same program because
//  ShazamKit only answers to the app's own identifier.
//
//  Everything for browsers is only there with BROWSER_SUPPORT, which the build for
//  the Mac App Store goes without. A browser may still know it from before, and
//  must not make it open a window for every question.
//

import Cocoa
#if DEBUG
import SafariServices
#endif

@main
enum Main {
    static func main() {
        #if DEBUG
        if CommandLine.arguments.dropFirst().first == "--safari-status" {
            for browser in ListedBrowser.installed(safari: .unknown) where !browser.isSafari {
                print("\(browser.name): \(browser.status)")
            }
            SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { state, error in
                if let state {
                    print("Tracklister Safari extension enabled = \(state.isEnabled)")
                    exit(EXIT_SUCCESS)
                }
                print("Safari state unavailable: \(String(describing: error))")
                exit(EXIT_FAILURE)
            }
            RunLoop.main.run(until: Date().addingTimeInterval(10))
            exit(EXIT_FAILURE)
        }
        #endif
        if let caller = NativeHost.caller(in: CommandLine.arguments) {
            #if BROWSER_SUPPORT
            NativeHost.run(for: caller)
            #else
            exit(EXIT_FAILURE)
            #endif
        }
        AppDelegate.main()
    }
}
