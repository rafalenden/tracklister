import AVFoundation
import Network
import XCTest
@testable import Scanning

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

    func testAudioCanComeWithTheMessage() async throws {
        // Six seconds of a tone as AAC, which is what YouTube has.
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        let rate = 44_100.0
        do {
            let file = try AVAudioFile(forWriting: url, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1,
            ])
            let frames = AVAudioFrameCount(6 * rate)
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames))
            buffer.frameLength = frames
            for i in 0..<Int(frames) { buffer.floatChannelData![0][i] = Float(sin(Double(i) / 10) / 2) }
            try file.write(from: buffer)
        }

        let audio = try Data(contentsOf: url).base64EncodedString()
        let whole = await TrackIdentifier.handle(["audio": audio, "measure": true])
        XCTAssertEqual(whole["ok"] as? Bool, true, "\(whole)")
        XCTAssertNil(whole["levels"])
        // The levels are those of all the audio, whatever is skipped of it.
        let loud = await TrackIdentifier.handle(["audio": audio, "measure": true, "skip": 2, "levels": 2])
        let levels = try XCTUnwrap(loud["levels"] as? [Int])
        XCTAssertEqual(levels.count, 3)
        for level in levels { XCTAssertEqual(Double(level), 354, accuracy: 15) } // half as high as it can be, over √2
        let split = await TrackIdentifier.handle(["audio": audio, "measure": true, "levels": 2, "bands": true])
        XCTAssertEqual((split["levels"] as? [[Int]])?.map(\.count), [3, 3, 3])
        // Less than three seconds are left after skipping four.
        for skip in [4, 1e300] {
            let short = await TrackIdentifier.handle(["audio": audio, "measure": true, "skip": skip])
            XCTAssertEqual(short["ok"] as? Bool, false)
        }
    }

    func testLevels() {
        let second = Int(AudioReading.sampleRate)
        let samples = [Float](repeating: 0, count: 2 * second) + [Float](repeating: -0.25, count: 2 * second) + [Float](repeating: 1, count: 100)
        XCTAssertEqual(TrackIdentifier.levels(of: samples, every: 2), [0, 250]) // what is left over is too short to tell
        XCTAssertEqual(TrackIdentifier.levels(of: [], every: 2), [])
    }

    func testBandsTellLowsMidsAndHighsApart() {
        let second = Int(AudioReading.sampleRate)
        func tone(_ pitch: Double) -> [Float] {
            let step = 2 * Double.pi * pitch / AudioReading.sampleRate
            return (0..<2 * second).map { Float(sin(step * Double($0)) / 2) }
        }
        let samples = tone(60) + tone(800) + tone(8000)
        let bands = TrackIdentifier.bands(of: samples, every: 2)
        XCTAssertEqual(bands.count, 3)
        for (part, band) in bands.enumerated() {
            for (index, level) in band.enumerated() {
                if index == part { XCTAssertEqual(Double(level), 354, accuracy: 15) } else { XCTAssertLessThan(level, 25) }
            }
        }
        XCTAssertEqual(TrackIdentifier.bands(of: [], every: 2), [])
    }

    func testUnreadableAudioInTheMessageIsAnError() async {
        for audio in ["", "not base64!", String(repeating: "A", count: 8_000_004)] {
            let reply = await TrackIdentifier.handle(["audio": audio])
            XCTAssertEqual(reply["error"] as? String, "The audio in the message could not be read.")
        }
    }

    func testOnlyOldLeftoversAreRemoved() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        for (name, age) in [("tracklister-old.mp4", 7200.0), ("tracklister-new.mp4", 60), ("other.mp4", 7200)] {
            let file = folder.appending(path: name)
            try Data().write(to: file)
            try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: -age)], ofItemAtPath: file.path)
        }
        TrackIdentifier.removeLeftovers(in: folder)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted(), ["other.mp4", "tracklister-new.mp4"])
    }

    func testNumbersInMessagesAreKeptInRange() {
        // More samples than fit into memory, or into a number, would end the app.
        XCTAssertEqual(TrackIdentifier.number(1e300, in: 0...60), 60)
        XCTAssertEqual(TrackIdentifier.number(-1e300, in: 0...60), 0)
        XCTAssertEqual(TrackIdentifier.number(1e-300, in: 0.5...2), 0.5)
        XCTAssertEqual(TrackIdentifier.number(12.5, in: 0...60), 12.5)
        for value in [nil, "12", Double.nan, Double.infinity, [1]] as [Any?] {
            XCTAssertNil(TrackIdentifier.number(value, in: 0...60))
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

    func testDownloadBudgetIncludesAllParts() async throws {
        _ = try await withServer(status: 200, body: Data([1, 2, 3])) { address in
            let url = URL(string: address)!
            for limit in [2, 5, 6] {
                do {
                    let data = try await TrackIdentifier.download(initURL: nil, segments: [url, url], limit: limit)
                    XCTAssertEqual(limit, 6)
                    XCTAssertEqual(data, Data([1, 2, 3, 1, 2, 3]))
                } catch {
                    XCTAssertLessThan(limit, 6)
                    XCTAssertEqual(error.localizedDescription, "The downloaded audio is too large.")
                }
            }
            return [:]
        }
    }

    func testHTTPStatusIsReported() async throws {
        // The web extension relies on this to refresh expired addresses.
        let reply = try await withServer(status: 403, body: Data()) { await TrackIdentifier.handle(["segments": [$0]]) }
        XCTAssertEqual(reply["ok"] as? Bool, false)
        XCTAssertEqual(reply["status"] as? Int, 403)
        XCTAssertNil(reply["fatal"])
    }

    func testDownloadsAreNotSentOnToOtherAddresses() async throws {
        let reply = try await withServer(status: 302, body: Data(), headers: "Location: http://localhost:9/audio\r\n") {
            await TrackIdentifier.handle(["segments": [$0]])
        }
        XCTAssertEqual(reply["ok"] as? Bool, false)
        XCTAssertEqual(reply["status"] as? Int, 302)
    }

    func testUnreadableAudioIsAnError() async throws {
        let reply = try await withServer(status: 200, body: Data("not audio".utf8)) {
            await TrackIdentifier.handle(["segments": [$0], "ext": "mp3"])
        }
        XCTAssertEqual(reply["ok"] as? Bool, false)
        XCTAssertNotNil(reply["error"] as? String)
        XCTAssertNil(reply["status"])
    }

    func testReferenceAddressesAreCheckedToo() async throws {
        let reply = try await withServer(status: 200, body: Data("not audio".utf8)) {
            await TrackIdentifier.handle(["segments": [$0], "ext": "mp3", "reference": ["segments": [String]()]])
        }
        XCTAssertEqual(reply["ok"] as? Bool, false)
    }

    func testSongIsLocatedInItsReference() async throws {
        // A minute of tones that change pitch at random, so every spot is unique.
        var random = SystemRandomNumberGenerator()
        let rate = 44_100.0
        var song: [Float] = []
        while song.count < Int(60 * rate) {
            let tones = (0..<4).map { _ in Double.random(in: 300...4000, using: &random) }
            song += (0..<Int(0.2 * rate)).map { i in
                Float(tones.reduce(0) { $0 + sin(2 * .pi * $1 * Double(i) / rate) } / 8)
            }
        }
        let reference = try Shazam.signature(of: song)
        let slice = Array(song[Int(20 * rate)..<Int(34 * rate)])
        let found = try await TrackIdentifier.locate(slice, in: reference, window: 12)
        XCTAssertEqual(try XCTUnwrap(found).offset, 20, accuracy: 0.5)

        let noise = (0..<Int(14 * rate)).map { _ in Float.random(in: -0.5...0.5, using: &random) }
        let nothing = try await TrackIdentifier.locate(noise, in: reference, window: 12)
        XCTAssertNil(nothing)
    }

    private func assertRefused(_ message: [String: Any], _ label: String) async {
        let reply = await TrackIdentifier.handle(message)
        XCTAssertEqual(reply["error"] as? String, "Refusing to download from an unexpected address.", label)
    }

    /// Answers every request on a loopback port with one fixed response.
    private func withServer(status: Int, body: Data, headers: String = "", _ run: (String) async -> [String: Any]) async throws -> [String: Any] {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { _, _, _, _ in
                let head = "HTTP/1.1 \(status) Test\r\n\(headers)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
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
