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
            name: "FileScanning",
            path: "Tracklister/Tracklister",
            exclude: ["Assets.xcassets", "Base.lproj", "Info.plist", "Resources", "Tracklister.entitlements"],
            sources: ["FileScanner.swift"]),
        .target(
            name: "TrackIdentifying",
            path: "Tracklister/Tracklister Extension",
            exclude: ["Info.plist", "Tracklister Extension.entitlements"],
            sources: ["TrackIdentifier.swift"]),
        .testTarget(
            name: "TracklisterTests",
            dependencies: ["FileScanning", "TrackIdentifying"],
            path: "tests/swift"),
    ],
    swiftLanguageModes: [.v5]
)
