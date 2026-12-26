import XCTest
@testable import Scanning

final class BrowsersTests: XCTestCase {

    private var support: URL!
    private var links: BrowserLinks!
    private var installed: [Browser] = []
    private let chrome = Browser.all.first { $0.id == "com.google.Chrome" }!
    private let firefox = Browser.all.first(where: \.isFirefox)!
    private let edge = Browser.all.first { $0.id == "com.microsoft.edgemac" }!

    override func setUpWithError() throws {
        support = FileManager.default.temporaryDirectory.appending(path: "Tracklister tests \(UUID().uuidString)")
        try FileManager.default.createDirectory(at: support, withIntermediateDirectories: true)
        installed = [chrome, firefox]
        links = BrowserLinks(support: support, program: program(in: "Tracklister.app")) { [unowned self] browser in
            installed.contains { $0.id == browser.id }
        }
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: support)
    }

    private func program(in app: String) -> URL {
        support.appending(path: "\(app)/Contents/MacOS/Tracklister")
    }

    private func file(_ browser: Browser) -> URL {
        support.appending(path: "\(browser.folder)/NativeMessagingHosts/com.enden.tracklister.json")
    }

    private func content(_ browser: Browser) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file(browser))) as? [String: Any])
    }

    func testBrowsersAreToldWhereTheAppIs() throws {
        links.connect()
        let written = try content(chrome)
        XCTAssertEqual(written["name"] as? String, "com.enden.tracklister")
        XCTAssertEqual(written["type"] as? String, "stdio")
        XCTAssertEqual(written["path"] as? String, links.program?.path)
        XCTAssertEqual(written["allowed_origins"] as? [String], ["chrome-extension://\(Browser.chromeExtension)/"])
        XCTAssertNil(written["allowed_extensions"])
    }

    func testFirefoxIsToldInItsOwnWay() throws {
        links.connect()
        let written = try content(firefox)
        XCTAssertEqual(written["path"] as? String, links.program?.path)
        XCTAssertEqual(written["allowed_extensions"] as? [String], ["tracklister@enden.com"])
        XCTAssertNil(written["allowed_origins"])
    }

    func testBrowsersThatAreNotThereAreLeftOut() throws {
        links.connect()
        XCTAssertEqual(Set(try FileManager.default.contentsOfDirectory(atPath: support.path)), ["Google", "Mozilla"])
        // Until they are installed.
        installed.append(edge)
        links.connect()
        XCTAssertEqual(try content(edge)["path"] as? String, links.program?.path)
    }

    func testBrowsersThatLookInChromesFolderDoNotNeedChrome() throws {
        for id in ["com.brave.Browser", "com.operasoftware.Opera"] {
            installed = Browser.all.filter { $0.id == id }
            XCTAssertEqual(installed.count, 1)
            links.connect()
            XCTAssertEqual(try content(chrome)["path"] as? String, links.program?.path)
            try FileManager.default.removeItem(at: file(chrome))
        }
    }

    func testTheCopyThatWasOpenedLastIsUsed() throws {
        links.connect()
        var second = links!
        second.program = program(in: "Second copy.app")
        second.connect()
        for browser in installed { XCTAssertEqual(try content(browser)["path"] as? String, second.program?.path) }
    }

    func testAFileThatIsRightIsNotWrittenAgain() throws {
        links.connect()
        let long = Date(timeIntervalSince1970: 1_000_000_000)
        try FileManager.default.setAttributes([.modificationDate: long], ofItemAtPath: file(chrome).path)
        links.connect()
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: file(chrome).path)[.modificationDate] as? Date, long)
    }

    func testADamagedFileIsReplacedAndThoseOfOtherAppsStay() throws {
        links.connect()
        let other = file(chrome).deletingLastPathComponent().appending(path: "com.example.other.json")
        try Data("{}".utf8).write(to: other)
        try Data("{".utf8).write(to: file(chrome))
        links.connect()
        XCTAssertEqual(try content(chrome)["path"] as? String, links.program?.path)
        XCTAssertEqual(try Data(contentsOf: other), Data("{}".utf8))
    }

    func testAnAppThatIsAboutToGoAwayChangesNothing() throws {
        links.connect()
        var passing = links!
        passing.program = URL(fileURLWithPath: "/private/var/folders/x/AppTranslocation/1/d/Tracklister.app/Contents/MacOS/Tracklister")
        passing.connect()
        XCTAssertEqual(try content(chrome)["path"] as? String, links.program?.path)
    }

    func testABrowserThatCannotBeConnectedDoesNotHoldUpTheOthers() throws {
        // The first one: a file is where its folder would be.
        try Data().write(to: support.appending(path: "Google"))
        links.connect()
        XCTAssertEqual(try content(firefox)["path"] as? String, links.program?.path)
    }
}
