import XCTest
@testable import Scanning

final class NativeHostTests: XCTestCase {

    private let chrome = "chrome-extension://\(Browser.chromeExtension)/"

    func testTellsWhoStartedTheApp() {
        let file = "/Users/me/Library/Application Support/Mozilla/NativeMessagingHosts/com.enden.tracklister.json"
        XCTAssertEqual(NativeHost.caller(in: ["Tracklister", chrome]), chrome)
        XCTAssertEqual(NativeHost.caller(in: ["Tracklister", file, "tracklister@enden.com"]), "tracklister@enden.com")
        // The user, and Xcode.
        XCTAssertNil(NativeHost.caller(in: ["Tracklister"]))
        XCTAssertNil(NativeHost.caller(in: ["Tracklister", "-NSDocumentRevisionsDebugMode", "YES"]))
        XCTAssertNil(NativeHost.caller(in: []))
    }

    func testOnlyOurOwnExtensionIsLetIn() {
        XCTAssertTrue(Browser.callers.contains(chrome))
        XCTAssertTrue(Browser.callers.contains("tracklister@enden.com"))
        // Started by a browser all the same, so there is a caller: it must not open the window.
        for stranger in ["chrome-extension://\(String(repeating: "a", count: 32))/", "chrome-extension://"] {
            XCTAssertEqual(NativeHost.caller(in: ["Tracklister", stranger]), stranger)
            XCTAssertFalse(Browser.callers.contains(stranger))
        }
        XCTAssertEqual(NativeHost.caller(in: ["Tracklister", "/x/com.enden.tracklister.json"]), "")
        XCTAssertFalse(Browser.callers.contains(""))
    }

    func testMessagesAreReadHoweverTheyArrive() throws {
        let pipe = Pipe()
        let sent = NativeHost.framed(Data("first".utf8)) + NativeHost.framed(Data("second".utf8))
        Thread.detachNewThread {
            for byte in sent {
                pipe.fileHandleForWriting.write(Data([byte]))
                usleep(500)
            }
            try? pipe.fileHandleForWriting.close()
        }
        let read = { NativeHost.nextMessage(from: pipe.fileHandleForReading).map { String(decoding: $0, as: UTF8.self) } }
        XCTAssertEqual(read(), "first")
        XCTAssertEqual(read(), "second")
        XCTAssertNil(read())
    }

    func testBrokenInputEndsTheConversation() throws {
        func length(_ value: UInt32) -> Data { withUnsafeBytes(of: value) { Data($0) } }
        let broken = [
            "nothing": Data(),
            "half a length": length(5).prefix(2),
            "no content": length(0),
            "cut off": length(5) + Data("abc".utf8),
            "far too long": length(.max) + Data("abc".utf8),
        ]
        for (name, input) in broken {
            let pipe = Pipe()
            pipe.fileHandleForWriting.write(input)
            try pipe.fileHandleForWriting.close()
            XCTAssertNil(NativeHost.nextMessage(from: pipe.fileHandleForReading), name)
        }
    }

    func testRepliesCarryTheIdOfTheirMessage() async throws {
        func answer(_ message: String) async throws -> [String: Any] {
            let reply = await NativeHost.answer(to: Data(message.utf8))
            return try XCTUnwrap(JSONSerialization.jsonObject(with: reply) as? [String: Any])
        }
        let hello = try await answer(#"{"id":7,"type":"hello"}"#)
        XCTAssertEqual(hello["id"] as? Int, 7)
        XCTAssertEqual(hello["ok"] as? Bool, true)
        XCTAssertEqual(hello["version"] as? Int, ExtensionMessages.version)
        for message in ["not json", "[1, 2]", #"{"id":"text"}"#, "{}"] {
            let reply = try await answer(message)
            XCTAssertEqual(reply["id"] as? Int, 0, message)
            XCTAssertEqual(reply["ok"] as? Bool, false, message)
        }
    }

    func testAnExtensionThatIsNewerThanTheAppIsTold() async {
        let reply = await ExtensionMessages.reply(to: ["type": "identify", "version": ExtensionMessages.version + 1])
        XCTAssertEqual(reply["ok"] as? Bool, false)
        // Ends the scan at once: the next slice would get the same answer.
        XCTAssertEqual(reply["native"] as? Bool, false)
        XCTAssertTrue((reply["error"] as? String)?.contains("newer version") == true)
    }
}
