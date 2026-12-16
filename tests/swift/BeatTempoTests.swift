import XCTest
@testable import Scanning

final class BeatTempoTests: XCTestCase {

    private let sampleRate = 44_100.0

    /// A kick on every beat, a clap on every second one and a hat in between.
    private func beat(_ bpm: Double, seconds: Double = 12) -> [Float] {
        var samples = [Float](repeating: 0, count: Int(seconds * sampleRate))
        func add(at time: Double, length: Double, _ sound: (Double) -> Double) {
            let start = Int(time * sampleRate)
            for i in 0..<Int(length * sampleRate) where start + i < samples.count {
                let t = Double(i) / sampleRate
                samples[start + i] += Float(sound(t) * exp(-t * 5 / length))
            }
        }
        let period = 60 / bpm
        for n in 0..<Int(seconds / period) {
            let time = 0.1 + Double(n) * period
            add(at: time, length: 0.2) { 0.6 * sin(2 * .pi * 55 * $0) }
            if n % 2 == 1 { add(at: time, length: 0.1) { _ in .random(in: -0.3...0.3) } }
            add(at: time + period / 2, length: 0.04) { _ in .random(in: -0.15...0.15) }
        }
        return samples
    }

    func testTempoIsMeasured() throws {
        for bpm in [95, 110, 122.5, 124, 128, 140] {
            let found = try XCTUnwrap(BeatTempo.measure(beat(bpm), sampleRate: sampleRate), "\(bpm)")
            XCTAssertEqual(found, bpm, accuracy: 0.3)
        }
    }

    func testNoBeatNoTempo() {
        let length = Int(12 * sampleRate)
        XCTAssertNil(BeatTempo.measure([], sampleRate: sampleRate))
        XCTAssertNil(BeatTempo.measure(beat(124, seconds: 1), sampleRate: sampleRate))
        XCTAssertNil(BeatTempo.measure([Float](repeating: 0, count: length), sampleRate: sampleRate))
        XCTAssertNil(BeatTempo.measure((0..<length).map { _ in .random(in: -0.5...0.5) }, sampleRate: sampleRate))
    }

    func testMostSamplesDecide() {
        XCTAssertEqual(BeatTempo.agreed([62, 124, 124.2, 93, 123.9]), 124)
        XCTAssertNil(BeatTempo.agreed([]))
    }

    private func sample(_ time: Double, _ offset: Double, bpm: Double?, under: Bool = false) -> SampleMatch {
        var sample = SampleMatch(time: time, title: "One", artist: "A", matchOffset: offset)
        sample.bpm = bpm
        sample.under = under
        return sample
    }

    func testSongTempoIsTheOneAtNormalSpeed() throws {
        // Played 5% faster than it is.
        let samples = [sample(10, 0, bpm: 126), sample(40, 31.5, bpm: 126), sample(70, 63, bpm: 63), sample(0, 0, bpm: 99, under: true)]
        let tempo = try XCTUnwrap(FileScanner.tracklist(from: samples).first?.tempo)
        XCTAssertEqual(tempo.own, 120, accuracy: 0.01)
        XCTAssertEqual(tempo.played, 126)
        XCTAssertEqual(tempo.label, "120 BPM")
    }

    func testSongTempoIsApproximateWhenItsSpeedIsNotKnown() throws {
        var single = sample(10, 5, bpm: 130)
        single.rate = 0.965
        let tempo = try XCTUnwrap(FileScanner.tempo(of: [single]))
        XCTAssertEqual(tempo.label, "~125 BPM")
        XCTAssertNil(FileScanner.tempo(of: [sample(10, 5, bpm: nil)]))
    }
}
