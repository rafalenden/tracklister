import XCTest
@testable import Scanning

final class UpdateNoticeTests: XCTestCase {
    private let feed = "<item><sparkle:version>1002000</sparkle:version><sparkle:shortVersionString>1.2.0</sparkle:shortVersionString></item>"
    private var store: UserDefaults!

    // One for each test, as they run at the same time.
    private var suite: String { "UpdateNoticeTests \(name)" }

    override func setUp() {
        store = UserDefaults(suiteName: suite)
        store.removePersistentDomain(forName: suite)
    }

    override func tearDown() {
        store.removePersistentDomain(forName: suite)
    }

    func testTellsOfNewerVersionsOnly() async {
        let feed = feed
        for (build, expected) in [(1_001_999, "1.2.0"), (1_002_000, nil), (2_000_000, nil)] {
            store.removePersistentDomain(forName: suite)
            let version = await UpdateNotice(store: store, build: build, load: { feed }).newerVersion()
            XCTAssertEqual(version, expected)
        }
    }

    func testLooksAFewTimesADay() async {
        let feed = feed
        let looks = Counter()
        let notice = UpdateNotice(store: store, build: 1, load: { await looks.add(); return feed })
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        for hours in [0, 1, 5.9, 6.1, 7] {
            let version = await notice.newerVersion(now: start.addingTimeInterval(hours * 3600))
            XCTAssertEqual(version, "1.2.0")
        }
        let count = await looks.count
        XCTAssertEqual(count, 2)
    }

    func testKeepsQuietWithoutAnAnswer() async {
        for answer in [nil, "", "<html>Not found</html>", "<sparkle:version>x</sparkle:version>"] {
            let version = await UpdateNotice(store: store, build: 1, load: { answer }).newerVersion()
            XCTAssertNil(version)
        }
        // It is asked again the next time, not only after hours.
        let feed = feed
        let version = await UpdateNotice(store: store, build: 1, load: { feed }).newerVersion()
        XCTAssertEqual(version, "1.2.0")
    }

    private actor Counter {
        private(set) var count = 0
        func add() { count += 1 }
    }
}
