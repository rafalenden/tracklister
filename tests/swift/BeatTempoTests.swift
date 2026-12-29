import XCTest
@testable import Scanning

final class BeatTempoTests: XCTestCase {

    func testStationaryOffsetsDoNotDetermineSpeed() throws {
        let samples = [sample(10, 5, bpm: 120), sample(11, 5, bpm: 120)]
        let tempo = try XCTUnwrap(FileScanner.tempo(of: samples))
        XCTAssertEqual(tempo.label, "~120 BPM")
        XCTAssertEqual(BeatTempo.fold(.infinity, into: 95..<190), .infinity)
    }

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

    /// The beat of drum and bass: kicks on the first beat and between the third
    /// and fourth, snares on the second and fourth, and a hat on every half beat.
    private func twoStep(_ bpm: Double, seconds: Double = 12) -> [Float] {
        var samples = [Float](repeating: 0, count: Int(seconds * sampleRate))
        func add(at time: Double, length: Double, _ sound: (Double) -> Double) {
            let start = Int(time * sampleRate)
            for i in 0..<Int(length * sampleRate) where start + i < samples.count {
                let t = Double(i) / sampleRate
                samples[start + i] += Float(sound(t) * exp(-t * 5 / length))
            }
        }
        let period = 60 / bpm
        for bar in 0..<Int(seconds / period / 4) {
            let time = 0.1 + Double(bar) * period * 4
            for beat in [0, 2.5] { add(at: time + beat * period, length: 0.15) { 0.6 * sin(2 * .pi * 55 * $0) } }
            for beat in [1.0, 3] { add(at: time + beat * period, length: 0.1) { _ in .random(in: -0.3...0.3) } }
            for half in 0..<8 { add(at: time + Double(half) * period / 2, length: 0.03) { _ in .random(in: -0.1...0.1) } }
        }
        return samples
    }

    func testTempoIsMeasured() throws {
        for bpm in [100, 110, 122.5, 124, 128, 140, 174] {
            let found = try XCTUnwrap(BeatTempo.measure(beat(bpm), sampleRate: sampleRate), "\(bpm)")
            XCTAssertEqual(found, bpm, accuracy: 0.3)
        }
    }

    func testHalfTheTempoIsNotToldApart() throws {
        // The same beat at half the tempo: every second kick is as good a beat.
        for bpm in [70.0, 87] {
            let found = try XCTUnwrap(BeatTempo.measure(beat(bpm), sampleRate: sampleRate), "\(bpm)")
            XCTAssertEqual(found, bpm * 2, accuracy: 0.6)
        }
    }

    func testDrumAndBassIsNotTakenForASlowerBeat() throws {
        // Its kicks and snares line up at half and at two thirds of its tempo too.
        for bpm in [170.0, 174, 180] {
            let found = try XCTUnwrap(BeatTempo.measure(twoStep(bpm), sampleRate: sampleRate), "\(bpm)")
            XCTAssertEqual(found, bpm, accuracy: 0.5)
        }
    }

    /// Techno with a kick on every beat, hats on the sixteenths and, in each bar, a stab on every third of them.
    private func threeAgainstFour(_ bpm: Double, seconds: Double = 12) -> [Float] {
        var samples = [Float](repeating: 0, count: Int(seconds * sampleRate))
        func add(at time: Double, length: Double, _ sound: (Double) -> Double) {
            let start = Int(time * sampleRate)
            for i in 0..<Int(length * sampleRate) where start + i < samples.count {
                let t = Double(i) / sampleRate
                samples[start + i] += Float(sound(t) * exp(-t * 5 / length))
            }
        }
        let sixteenth = 60 / bpm / 4
        for n in 0..<Int(seconds / sixteenth) {
            let time = 0.1 + Double(n) * sixteenth
            if n % 4 == 0 { add(at: time, length: 0.2) { 0.6 * sin(2 * .pi * 55 * $0) } }
            if n % 16 % 3 == 0 { add(at: time, length: 0.1) { 0.4 * sin(2 * .pi * 400 * $0) + 0.3 * sin(2 * .pi * 900 * $0) } }
            add(at: time, length: 0.03) { _ in .random(in: -0.1...0.1) }
        }
        return samples
    }

    func testTechnoIsNotTakenForAFasterBeat() throws {
        // Every third sixteenth is a beat of four thirds of its tempo.
        for bpm in [128.0, 134.2, 140] {
            let found = try XCTUnwrap(BeatTempo.measure(threeAgainstFour(bpm), sampleRate: sampleRate), "\(bpm)")
            XCTAssertEqual(found, bpm, accuracy: 0.3)
        }
    }

    func testStyleSaysWhetherItIsHalfOrDouble() {
        let dance = BeatTempo.danceRange, other = BeatTempo.otherRange
        XCTAssertEqual(BeatTempo.range(genres: ["Dance"]), dance)
        XCTAssertEqual(BeatTempo.range(genres: ["Jungle/Drum'n'bass", "Music"]), dance)
        XCTAssertEqual(BeatTempo.range(genres: ["Electronic"]), dance)
        XCTAssertEqual(BeatTempo.range(genres: ["Deep House"]), dance)
        // Nothing known: DJ sets are mostly dance music.
        XCTAssertEqual(BeatTempo.range(genres: []), dance)
        XCTAssertEqual(BeatTempo.range(genres: ["Hip-Hop/Rap"]), other)
        XCTAssertEqual(BeatTempo.range(genres: ["Hip-Hop/Rap", "Dance"]), other)
        XCTAssertEqual(BeatTempo.range(genres: ["Dancehall"]), other)
        XCTAssertEqual(BeatTempo.range(genres: ["Downtempo", "Electronic"]), other)
        XCTAssertEqual(BeatTempo.range(genres: ["Pop"]), other)

        XCTAssertEqual(BeatTempo.fold(87, into: dance), 174)
        XCTAssertEqual(BeatTempo.fold(180, into: other), 90)
        XCTAssertEqual(BeatTempo.fold(43.5, into: dance), 174)
        XCTAssertEqual(BeatTempo.fold(125, into: dance), 125)
        XCTAssertEqual(BeatTempo.fold(0, into: dance), 0)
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
        // Half and double are the same tempo, at whichever most were measured.
        XCTAssertEqual(BeatTempo.agreed([116, 174, 87, 87.2]), 87)
        XCTAssertEqual(BeatTempo.agreed([174, 87]), 174)
        XCTAssertNil(BeatTempo.agreed([]))
    }

    private func sample(
        _ time: Double, _ offset: Double, bpm: Double?, under: Bool = false, genres: [String] = []
    ) -> SampleMatch {
        var sample = SampleMatch(time: time, title: "One", artist: "A", matchOffset: offset, genres: genres)
        sample.bpm = bpm
        sample.under = under
        return sample
    }

    func testSongTempoIsCountedTheWayItsStyleIs() throws {
        func tempo(_ bpm: Double, _ genres: [String]) throws -> Double {
            try XCTUnwrap(FileScanner.tempo(of: [sample(10, 0, bpm: bpm, genres: genres), sample(40, 30, bpm: bpm, genres: genres)])).own
        }
        XCTAssertEqual(try tempo(87, ["Dance"]), 174)
        XCTAssertEqual(try tempo(174, ["Dance"]), 174)
        XCTAssertEqual(try tempo(70, ["Electronic"]), 140)
        XCTAssertEqual(try tempo(180, ["Hip-Hop/Rap"]), 90)
        XCTAssertEqual(try tempo(90, ["Hip-Hop/Rap"]), 90)
        XCTAssertEqual(try tempo(87, []), 174)
    }

    func testTempoAsPlayedIsDoubledAlongWithTheSongs() throws {
        // Drum and bass played 3% faster, measured at half its tempo.
        let samples = [sample(10, 0, bpm: 89.6, genres: ["Dance"]), sample(40, 30.9, bpm: 89.6, genres: ["Dance"])]
        let tempo = try XCTUnwrap(FileScanner.tempo(of: samples))
        XCTAssertEqual(tempo.own, 179.2 / 1.03, accuracy: 0.01)
        XCTAssertEqual(tempo.played, 179.2)
        XCTAssertEqual(tempo.label, "174 BPM")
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
