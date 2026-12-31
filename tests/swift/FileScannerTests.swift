import AVFoundation
import XCTest
@testable import Scanning

/// The cases in tests/fixtures/tracklist.json also run against the web
/// extension in tests/js, because both must build the same tracklist.
private struct Fixtures: Decodable {
    struct Tempo: Decodable { var genres: [String], bpm: Double, expected: Double }
    var tempos: [Tempo]
    struct Timestamp: Decodable { var seconds: Double, text: String }
    struct Sample: Decodable {
        var time: Double, artist: String, title: String, matchOffset: Double
        var weak: Bool?, rate: Double?, extra: Bool?, checked: Bool?, under: Bool?
        var match: SampleMatch {
            SampleMatch(time: time, title: title, artist: artist, matchOffset: matchOffset, weak: weak ?? false,
                        rate: rate ?? 1, extra: extra ?? false, checked: checked ?? false, under: under ?? false)
        }
    }
    struct Entry: Decodable, Equatable { var artist: String, title: String, start: Double, first: Double, last: Double, hits: Int, sure: Bool }
    struct Tracklist: Decodable { var name: String, samples: [Sample], expected: [Entry] }
    struct Song: Decodable, Equatable { var title: String, sure: Bool }
    struct Heard: Decodable { var name: String, samples: [Sample], expected: [Song] }
    struct Text: Decodable { var samples: [Sample], expected: String }
    var timestamps: [Timestamp], tracklists: [Tracklist], heard: [Heard], text: Text

    static func load() throws -> Fixtures {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../fixtures/tracklist.json")
        return try JSONDecoder().decode(Fixtures.self, from: Data(contentsOf: file))
    }
}

final class FileScannerTests: XCTestCase {

    func testSharedTempoRules() throws {
        for item in try Fixtures.load().tempos {
            let match = SampleMatch(time: 0, title: "One", artist: "A", matchOffset: 0, bpm: item.bpm, genres: item.genres)
            XCTAssertEqual(FileScanner.tempo(of: [match])?.own, item.expected)
        }
    }

    func testTimestamps() throws {
        for item in try Fixtures.load().timestamps {
            XCTAssertEqual(FileScanner.timestamp(item.seconds), item.text)
        }
    }

    func testTracklists() throws {
        for item in try Fixtures.load().tracklists {
            let got = FileScanner.tracklist(from: item.samples.map(\.match)).map {
                Fixtures.Entry(artist: $0.artist, title: $0.title, start: $0.start, first: $0.first, last: $0.last, hits: $0.hits, sure: $0.sure)
            }
            XCTAssertEqual(got, item.expected, item.name)
        }
    }

    func testSongsHeard() throws {
        for item in try Fixtures.load().heard {
            let got = FileScanner.songsHeard(in: item.samples.map(\.match)).map { Fixtures.Song(title: $0.title, sure: $0.sure) }
            XCTAssertEqual(got, item.expected, item.name)
        }
    }

    func testCopiedText() throws {
        let text = try Fixtures.load().text
        XCTAssertEqual(FileScanner.text(for: FileScanner.tracklist(from: text.samples.map(\.match))), text.expected)
    }

    func testPlayingIndex() {
        let samples = ["A", "B", "C"].enumerated().flatMap { index, name in
            [0.0, 30].map { SampleMatch(time: Double(index) * 300 + 10 + $0, title: name, artist: name, matchOffset: $0) }
        }
        let tracks = FileScanner.tracklist(from: samples)
        XCTAssertEqual(tracks.map(\.start), [10, 310, 610])
        XCTAssertNil(FileScanner.playingIndex(in: tracks, at: 0))
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 10), 0)
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 308), 0)
        // A jump to a song may land just short of it.
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 309.5), 1)
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 5000), 2)
        XCTAssertNil(FileScanner.playingIndex(in: [], at: 10))
    }

    func testPlayingIndexOfSongsThatBeginTogether() {
        func track(_ id: String, _ start: Double) -> DetectedTrack {
            DetectedTrack(id: id, start: start, first: start, last: start, hits: 1, title: id, artist: id)
        }
        let tracks = [track("A", 0), track("B", 340), track("C", 340), track("D", 400)]
        // By the time alone it is the last of them.
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 340), 2)
        // The one that was jumped to stays, until another song begins.
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 340, picked: "B"), 1)
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 380, picked: "B"), 1)
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 400, picked: "B"), 3)
        // A song picked earlier in the set has no say here.
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 340, picked: "A"), 2)
        XCTAssertEqual(FileScanner.playingIndex(in: tracks, at: 10, picked: "D"), 0)
    }

    func testSongListedTwiceHasDistinctIDs() {
        let samples = ["A", "B", "C", "D", "A"].enumerated().map { index, name in
            SampleMatch(time: Double(index) * 60, title: name, artist: name, matchOffset: 0)
        }
        let ids = FileScanner.tracklist(from: samples).map(\.id)
        XCTAssertEqual(ids.count, 5)
        XCTAssertEqual(Set(ids).count, 5)
    }

    func testDoubtfulSamples() {
        let samples = [(10.0, "A", 0.0), (40, "A", 30), (70, "X", 5)].map {
            SampleMatch(time: $0.0, title: $0.1, artist: $0.1, matchOffset: $0.2)
        }
        XCTAssertEqual(FileScanner.doubtfulSamples(in: samples), [2])
    }

    func testLateSongsAreListenedForFromTheirBeginning() throws {
        let samples = [(10.0, "A", 0.0), (40, "A", 30), (100, "A", 90), (130, "B", 100), (160, "B", 130)].map {
            SampleMatch(time: $0.0, title: $0.1, artist: $0.1, matchOffset: $0.2)
        }
        let late = FileScanner.lateSongs(in: samples)
        XCTAssertEqual(late.map(\.title), ["B"])
        XCTAssertEqual(late.first?.times, [30, 40, 50, 60, 70, 80, 90, 100, 110, 120])
    }

    func testSampleTimesGoFromCoarseToFine() {
        let times = FileScanner.sampleTimes(duration: 300)
        XCTAssertEqual(times, [10, 130, 250, 70, 190, 40, 100, 160, 220, 280])
    }

    func testSampleTimesOfShortFiles() {
        XCTAssertEqual(FileScanner.sampleTimes(duration: 16), [8])
        for seconds in [4.0, 10, 12] {
            XCTAssertEqual(FileScanner.sampleTimes(duration: seconds), [0])
            XCTAssertTrue(FileScanner.checkTimes(around: 0, duration: seconds).isEmpty)
        }
        XCTAssertEqual(FileScanner.sampleTimes(duration: 3), [])
        XCTAssertEqual(FileScanner.checkTimes(around: 40, duration: 60), [30, 50])
    }

    func testDurationOfAudioFile() async throws {
        let duration = try await FileScanner.duration(of: FileScanner.open(silence(seconds: 5)))
        XCTAssertEqual(duration, 5, accuracy: 0.05)
    }

    func testTooShortFileIsRefused() async throws {
        let file = try FileScanner.open(silence(seconds: 1))
        do {
            _ = try await FileScanner.duration(of: file)
            XCTFail("Expected an error")
        } catch let error as ScanError {
            XCTAssertTrue(error.fatal)
            XCTAssertEqual(error.localizedDescription, "This file is too short to analyse.")
        }
    }

    func testPlacesInAFLACFileAreExact() async throws {
        let file = try FileScanner.open(risingTone(seconds: 60))
        let duration = try await FileScanner.duration(of: file)
        XCTAssertEqual(duration, 60, accuracy: 0.1)
        for place in [2.0, 18, 30, 42, 50, 55] {
            let slice = try await FileScanner.decode(file, at: place, duration: 4)
            let tone = TempoSearch.filter(slice, cutoff: 2000, highPass: false, sampleRate: AudioReading.sampleRate)
            let waves = zip(tone, tone.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
            // The waves of the whole slice give the pitch in the middle of it.
            XCTAssertEqual((Double(waves) / 4 - 300) / 10 - 2, place, accuracy: 0.1)
        }
    }

    /// A tone that rises by 10 Hz every second, from 300 Hz on, so its pitch tells the place. The first
    /// and the last quarter have noise as well, which takes up far more of a FLAC file than the tone.
    private func risingTone(seconds: Int) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).flac")
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        let rate = AudioReading.sampleRate
        let file = try AVAudioFile(forWriting: url, settings: [
            AVFormatIDKey: kAudioFormatFLAC, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1,
        ])
        for second in 0..<seconds {
            let noise: Float = (seconds / 4..<seconds * 3 / 4).contains(second) ? 0 : 0.05
            let samples = (0..<Int(rate)).map { index in
                let time = Double(second) + Double(index) / rate
                return 0.5 * Float(sin(2 * .pi * (300 * time + 5 * time * time))) + Float.random(in: -noise...noise)
            }
            try file.write(from: XCTUnwrap(TempoSearch.buffer(samples, sampleRate: rate)))
        }
        return url
    }

    private func silence(seconds: Double) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).wav")
        addTeardownBlock { try? FileManager.default.removeItem(at: url) }
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1))
        let frames = AVAudioFrameCount(seconds * 44_100)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        buffer.frameLength = frames
        try AVAudioFile(forWriting: url, settings: format.settings).write(from: buffer)
        return url
    }
}
