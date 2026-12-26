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

@main
enum Main {
    static func main() {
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
