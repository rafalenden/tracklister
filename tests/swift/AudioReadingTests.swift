import AVFoundation
import XCTest
@testable import Scanning

final class AudioReadingTests: XCTestCase {

    /// Ten seconds in which every moment sounds different, as a file.
    private func rising() async throws -> (track: AVAssetTrack, asset: AVAsset) {
        let url = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString).wav")
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: AudioReading.sampleRate, channels: 1))
        let frames = AVAudioFrameCount(10 * AudioReading.sampleRate)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        buffer.frameLength = frames
        for i in 0..<Int(frames) { buffer.floatChannelData![0][i] = Float(i) / Float(frames) }
        try AVAudioFile(forWriting: url, settings: format.settings).write(from: buffer)
        let asset = AVURLAsset(url: url)
        let track = try await asset.loadTracks(withMediaType: .audio).first
        return (try XCTUnwrap(track), asset)
    }

    func testAPlaceInAFileAndPartOfASliceAreTheSame() async throws {
        let (track, asset) = try await rising()
        let place = try await AudioReading.samples(of: track, in: asset, from: 4, duration: 5)
        let part = try await AudioReading.samples(of: track, in: asset, skip: 4, duration: 5)
        XCTAssertEqual(place.count, Int(5 * AudioReading.sampleRate))
        XCTAssertEqual(place.count, part.count)
        XCTAssertEqual(try XCTUnwrap(place.first), 0.4, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(place.last), 0.9, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(part.first), 0.4, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(part.last), 0.9, accuracy: 0.0001)
    }

    func testWhatIsLeftHasToBeLongEnough() async throws {
        let (track, asset) = try await rising()
        let short = try await AudioReading.samples(of: track, in: asset, skip: 6, duration: 12)
        XCTAssertEqual(short.count, Int(4 * AudioReading.sampleRate))
        do {
            _ = try await AudioReading.samples(of: track, in: asset, skip: 8, duration: 12)
            XCTFail("Expected an error")
        } catch let error as ScanError {
            XCTAssertFalse(error.fatal)
            XCTAssertTrue(error.message.hasPrefix("Not enough audio"))
        }
    }
}
