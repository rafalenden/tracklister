import Network
import XCTest
@testable import TrackIdentifying

/// Covers everything up to the Shazam request itself, which needs the signed
/// app and the network.
final class TrackIdentifierTests: XCTestCase {

    func testSegmentCountIsChecked() async {
        let url = "https://cf-hls-media.sndcdn.com/a.mp3"
        for message in [[:], ["segments": [String]()], ["segments": Array(repeating: url, count: 13)]] as [[String: Any]] {
            let reply = await TrackIdentifier.handle(message)
            XCTAssertEqual(reply["ok"] as? Bool, false)
            XCTAssertEqual(reply["error"] as? String, "Expected between 1 and 12 audio segments.")
        }
    }

    func testOnlySoundCloudAddressesAreDownloaded() async {
        let refused = [
            "https://example.com/a.mp3",
            "https://evilsndcdn.com/a.mp3",
            "https://sndcdn.com.example.com/a.mp3",
            "http://cf-hls-media.sndcdn.com/a.mp3",
            "http://127.0.0.1/a.mp3",
            "file:///etc/hosts",
            "",
        ]
        for url in refused {
            await assertRefused(["segments": [url]], url)
            await assertRefused(["segments": ["https://cf-hls-media.sndcdn.com/a.mp3"], "init": url], "init \(url)")
        }
    }

    func testHTTPStatusIsReported() async throws {
        // The web extension relies on this to refresh expired addresses.
        let reply = try await withServer(status: 403, body: Data()) { await TrackIdentifier.handle(["segments": [$0]]) }
        XCTAssertEqual(reply["ok"] as? Bool, false)
        XCTAssertEqual(reply["status"] as? Int, 403)
        XCTAssertNil(reply["fatal"])
    }

    func testUnreadableAudioIsAnError() async throws {
        let reply = try await withServer(status: 200, body: Data("not audio".utf8)) {
            await TrackIdentifier.handle(["segments": [$0], "ext": "mp3"])
        }
        XCTAssertEqual(reply["ok"] as? Bool, false)
        XCTAssertNotNil(reply["error"] as? String)
        XCTAssertNil(reply["status"])
    }

    private func assertRefused(_ message: [String: Any], _ label: String) async {
        let reply = await TrackIdentifier.handle(message)
        XCTAssertEqual(reply["error"] as? String, "Refusing to download from an unexpected address.", label)
    }

    /// Answers every request on a loopback port with one fixed response.
    private func withServer(status: Int, body: Data, _ run: (String) async -> [String: Any]) async throws -> [String: Any] {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { _, _, _, _ in
                let head = "HTTP/1.1 \(status) Test\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        let ready = expectation(description: "server is listening")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.start(queue: .global())
        await fulfillment(of: [ready], timeout: 5)
        defer { listener.cancel() }

        let hosts = TrackIdentifier.allowedHostSuffixes
        TrackIdentifier.allowedHostSuffixes = ["127.0.0.1"]
        defer { TrackIdentifier.allowedHostSuffixes = hosts }
        return await run("http://127.0.0.1:\(try XCTUnwrap(listener.port).rawValue)/audio")
    }
}
