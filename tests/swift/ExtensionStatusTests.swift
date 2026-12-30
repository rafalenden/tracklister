import XCTest
@testable import Scanning

/// Keeps everything in memory: macOS leaves a file behind for settings that were removed.
private final class SettingsInMemory: UserDefaults {
    private var values: [String: Any] = [:]
    override func object(forKey key: String) -> Any? { values[key] }
    override func set(_ value: Any?, forKey key: String) { values[key] = value }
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
