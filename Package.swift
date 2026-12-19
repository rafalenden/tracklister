// swift-tools-version: 6.2
// Only for `swift test`: compiles the app's and the extension's UI-free
// sources so they can be tested without Xcode. The app itself is built from
// Tracklister/Tracklister.xcodeproj.
import PackageDescription

let package = Package(
    name: "TracklisterTests",
    platforms: [.macOS(.v14)],
    targets: [
        .target(
            name: "Scanning",
            path: "Tracklister",
            exclude: [
                "Tracklister.xcodeproj",
                "Tracklister/AppDelegate.swift", "Tracklister/FileScanView.swift", "Tracklister/ViewController.swift",
                "Tracklister/SetPlayer.swift", "Tracklister/PlayerBar.swift", "Tracklister/MediaKeys.swift",
                "Tracklister/Assets.xcassets", "Tracklister/Base.lproj", "Tracklister/Info.plist",
                "Tracklister/Resources", "Tracklister/Tracklister.entitlements",
                "Tracklister Extension/SafariWebExtensionHandler.swift",
                "Tracklister Extension/Info.plist", "Tracklister Extension/Tracklister Extension.entitlements",
            ],
            sources: [
                "Shared/BeatTempo.swift",
                "Shared/TempoSearch.swift",
                "Tracklister/FileScanner.swift",
                "Tracklister Extension/TrackIdentifier.swift",
            ]),
        .testTarget(
            name: "TracklisterTests",
            dependencies: ["Scanning"],
            path: "tests/swift"),
    ],
    swiftLanguageModes: [.v5]
)
