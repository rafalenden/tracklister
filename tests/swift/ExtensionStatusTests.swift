import XCTest
@testable import Scanning

/// Keeps everything in memory: macOS leaves a file behind for settings that were removed.
private final class SettingsInMemory: UserDefaults {
    private var values: [String: Any] = [:]
    override func object(forKey key: String) -> Any? { values[key] }
    override func set(_ value: Any?, forKey key: String) { values[key] = value }
}

final class SafariVersionTests: XCTestCase {

    func testSafariIsTooOldBefore18Point4() {
        for version in ["17.6", "18", "18.3.1", "9.1"] { XCTAssertTrue(SafariVersion.isTooOld(version), version) }
        for version in ["18.4", "18.4.1", "18.10", "26.0", "27.0.1"] { XCTAssertFalse(SafariVersion.isTooOld(version), version) }
    }

    func testTheVersionIsReadAnewAfterAnUpdate() throws {
        let app = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).app")
        defer { try? FileManager.default.removeItem(at: app) }
        // Without a version nobody is told to update.
        XCTAssertFalse(SafariVersion.isTooOld(at: app))
        try FileManager.default.createDirectory(at: app.appending(path: "Contents"), withIntermediateDirectories: true)
        func install(_ version: String) throws {
            try PropertyListEncoder().encode(["CFBundleShortVersionString": version]).write(to: app.appending(path: "Contents/Info.plist"))
        }
        try install("17.6")
        XCTAssertTrue(SafariVersion.isTooOld(at: app))
        try install("18.6")
        XCTAssertFalse(SafariVersion.isTooOld(at: app))
    }
}

final class ExtensionStatusTests: XCTestCase {

    private let reports = ExtensionReports(store: SettingsInMemory())
    private let chrome = "com.google.Chrome"
    private let opened = Date(timeIntervalSince1970: 1_000_000)

    private func status(after seconds: TimeInterval) -> ExtensionStatus {
        reports.status(in: chrome, opened: opened, now: opened + seconds)
    }

    func testItIsOnOnceItHasReportedSinceTheBrowserWasOpened() {
        reports.note(chrome, at: opened + 2)
        XCTAssertEqual(status(after: 3), .on)
        XCTAssertEqual(status(after: 100_000), .on)
    }

    func testItIsOffWhenThereIsNoReportForAWhile() {
        XCTAssertEqual(status(after: 1), .checking)
        XCTAssertEqual(status(after: ExtensionReports.patience), .off)
        // Also if it was on the last time.
        reports.note(chrome, at: opened - 60)
        XCTAssertEqual(status(after: 1), .checking)
        XCTAssertEqual(status(after: ExtensionReports.patience), .off)
    }

    func testAClosedBrowserHasTheTimeOfItsLastReport() {
        XCTAssertEqual(reports.status(in: chrome, opened: nil), .closed(lastOn: nil))
        reports.note(chrome, at: opened)
        XCTAssertEqual(reports.status(in: chrome, opened: nil), .closed(lastOn: opened))
    }

    func testBrowsersAreToldApart() {
        reports.note("org.mozilla.firefox", at: opened + 2)
        XCTAssertEqual(status(after: 60), .off)
    }

    func testKnowsWhenAProcessWasStarted() throws {
        let start = try XCTUnwrap(ExtensionReports.start(of: getpid()))
        XCTAssertLessThan(start, .now)
        XCTAssertGreaterThan(start, .now - 3600)
        XCTAssertNil(ExtensionReports.start(of: .max))
        XCTAssertNil(ExtensionReports.opened("com.example.not-there"))
    }
}
