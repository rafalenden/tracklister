import XCTest
@testable import Scanning

/// Holds answers back until the test lets them through.
private actor Gate {
    private var isOpen = false
    private var waiting: [CheckedContinuation<Void, Never>] = []

    func pass() async {
        if isOpen { return }
        await withCheckedContinuation { waiting.append($0) }
    }

    func open() {
        isOpen = true
        for one in waiting { one.resume() }
        waiting = []
    }
}

/// What a scan has asked, in the order it did.
private actor Asked {
    private(set) var samples: [Double] = []
    private(set) var gaps: [Double] = []
    private(set) var late: [String] = []

    func sample(_ time: Double) { samples.append(time) }
    func gap(_ time: Double) { gaps.append(time) }
    func late(_ title: String) { late.append(title) }
}

/// Scans of a file of five minutes, which is sampled every 30 seconds from 10 on. The
/// tests answer in place of Shazam.
@MainActor
final class FileScanTests: XCTestCase {

    private typealias Answer = @Sendable (Double) async throws -> SampleMatch?

    private let asked = Asked()
    private let scan = FileScan()

    /// A song that began at `begin`, as it is recognised at `time`.
    private nonisolated static func song(_ title: String, from begin: Double, at time: Double) -> SampleMatch {
        SampleMatch(time: time, title: title, artist: title, matchOffset: time - begin)
    }

    /// One song, and another from 2:30 on.
    private nonisolated static let twoSongs: Answer = { time in
        time < 150 ? song("A", from: 0, at: time) : song("B", from: 150, at: time)
    }

    private func requests(
        duration: @escaping @Sendable () async throws -> Double = { 300 },
        _ identify: @escaping Answer = twoSongs,
        atOtherTempos: @escaping Answer = { _ in nil },
        findStart: @escaping @Sendable (FileScanner.LateSong) async throws -> SampleMatch? = { _ in nil }
    ) -> FileScan.Requests {
        let asked = asked
        return FileScan.Requests(
            duration: duration,
            identify: { await asked.sample($0); return try await identify($0) },
            identifyAtOtherTempos: { await asked.gap($0); return try await atOtherTempos($0) },
            findStart: { await asked.late($0.title); return try await findStart($0) })
    }

    private func finish(_ requests: FileScan.Requests) async {
        scan.start(requests)
        await scan.task?.value
    }

    private func wait(for what: String, until isSo: () async -> Bool) async throws {
        for _ in 0..<1000 {
            if await isSo() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Waited in vain for \(what)")
    }

    // MARK: From beginning to end

    func testAFinishedScanListsTheSongs() async {
        scan.start(requests())
        XCTAssertTrue(scan.isScanning)
        XCTAssertEqual(scan.status, "Reading file…")
        await scan.task?.value
        XCTAssertEqual(scan.tracks.map(\.title), ["A", "B"])
        XCTAssertEqual(scan.tracks.map(\.start), [0, 150])
        XCTAssertEqual(scan.status, "2 tracks")
        XCTAssertEqual(scan.progress, 1)
        XCTAssertFalse(scan.isScanning)
        XCTAssertNil(scan.errorMessage)
        let (samples, gaps, late) = await (asked.samples, asked.gaps, asked.late)
        XCTAssertEqual(samples.sorted(), FileScanner.sampleTimes(duration: 300).sorted())
        XCTAssertEqual(gaps, [])
        XCTAssertEqual(late, [])
    }

    func testOnlyWhatIsNotRecognisedIsTriedAtOtherTempos() async {
        await finish(requests({ $0 == 100 || $0 == 190 ? nil : try await Self.twoSongs($0) }, atOtherTempos: { time in
            time == 100 ? Self.song("A", from: 0, at: time) : nil
        }))
        let gaps = await asked.gaps
        XCTAssertEqual(gaps.sorted(), [100, 190])
        XCTAssertEqual(scan.tracks.map(\.hits), [5, 4])
        XCTAssertEqual(scan.progress, 1)
        XCTAssertEqual(scan.status, "2 tracks")
    }

    /// X is named once, at 160, between two songs.
    private nonisolated static let doubtful: Answer = { time in
        switch time {
        case ..<140: song("A", from: 0, at: time)
        case 160: song("X", from: 140, at: time)
        case 190...: song("B", from: 185, at: time)
        default: nil
        }
    }

    func testADoubtfulSongIsDroppedWhenNothingAroundItAgrees() async {
        await finish(requests(Self.doubtful))
        let (samples, gaps) = await (asked.samples, asked.gaps)
        XCTAssertEqual(samples.suffix(2).sorted(), [150, 170])
        XCTAssertEqual(gaps.sorted(), [150, 170])
        XCTAssertEqual(scan.tracks.map(\.title), ["A", "B"])
    }

    func testAnotherGuessBesideADoubtfulSongIsDroppedToo() async {
        await finish(requests({ $0 == 150 ? Self.song("Y", from: 100, at: $0) : try await Self.doubtful($0) }))
        XCTAssertEqual(scan.tracks.map(\.title), ["A", "B"])
    }

    func testADoubtfulSongStaysWhenItIsHeardAroundIt() async {
        await finish(requests({ try await Self.doubtful($0) ?? Self.song("X", from: 140, at: $0) }))
        XCTAssertEqual(scan.tracks.map(\.title), ["A", "X", "B"])
        XCTAssertEqual(scan.tracks.map(\.sure), [true, true, true])
    }

    func testASongCaughtLateStartsWhereItIsHeardUnderneath() async {
        // B is in its second minute when Shazam first names it.
        let caughtLate: Answer = { $0 < 150 ? Self.song("A", from: 0, at: $0) : Self.song("B", from: 60, at: $0) }
        await finish(requests(caughtLate))
        XCTAssertEqual(scan.tracks.map(\.start), [0, 130])

        await finish(requests(caughtLate, findStart: { _ in
            var match = Self.song("B", from: 60, at: 70)
            match.under = true
            return match
        }))
        XCTAssertEqual(scan.tracks.map(\.start), [0, 60])
        XCTAssertEqual(scan.status, "2 tracks")
        let late = await asked.late
        XCTAssertEqual(late, ["B", "B"])
    }

    // MARK: What goes wrong

    func testAFewFailuresDoNotEndTheScan() async {
        await finish(requests({ time in
            if [40, 130, 220].contains(time) { throw ScanError(message: "Busy") }
            return try await Self.twoSongs(time)
        }))
        // Those are asked about once more, like what was not recognised.
        let gaps = await asked.gaps
        XCTAssertEqual(gaps.sorted(), [40, 130, 220])
        XCTAssertEqual(scan.status, "2 tracks")
        XCTAssertNil(scan.errorMessage)
    }

    func testSevenFailuresInARowDoNotEndTheScan() async {
        let asked = asked
        await finish(requests({ time in
            if await asked.samples.count <= 7 { throw ScanError(message: "Busy") }
            return try await Self.twoSongs(time)
        }))
        let gaps = await asked.gaps
        XCTAssertGreaterThanOrEqual(gaps.count, 4)
        XCTAssertNil(scan.errorMessage)
        XCTAssertEqual(scan.progress, 1)
    }

    func testFailuresThatAreFarApartDoNotAddUp() async {
        let fail = Set(FileScanner.sampleTimes(duration: 3000).enumerated().filter { $0.offset % 5 == 0 }.map(\.element))
        await finish(requests(duration: { 3000 }, { time in
            if fail.contains(time) { throw ScanError(message: "Busy") }
            return try await Self.twoSongs(time)
        }))
        let gaps = await asked.gaps
        XCTAssertEqual(gaps.sorted(), fail.sorted())
        XCTAssertEqual(fail.count, 20)
        XCTAssertNil(scan.errorMessage)
        XCTAssertEqual(scan.status, "2 tracks")
    }

    func testEightFailuresInARowEndTheScan() async {
        await finish(requests({ _ in throw ScanError(message: "Busy") }))
        XCTAssertEqual(scan.status, "Failed")
        XCTAssertEqual(scan.errorMessage, "Busy")
        XCTAssertFalse(scan.isScanning)
        let samples = await asked.samples
        XCTAssertLessThanOrEqual(samples.count, 8 + 3)
    }

    func testAFatalErrorKeepsWhatWasFound() async {
        await finish(requests({ $0 == 100 ? nil : try await Self.twoSongs($0) }, atOtherTempos: { _ in
            throw ScanError(message: "Refused", fatal: true)
        }))
        XCTAssertEqual(scan.tracks.map(\.title), ["A", "B"])
        XCTAssertEqual(scan.status, "2 tracks (interrupted)")
        XCTAssertEqual(scan.errorMessage, "Refused")
        XCTAssertFalse(scan.isScanning)
    }

    func testAFileThatCannotBeReadFails() async {
        await finish(requests(duration: { throw ScanError(message: "No audio", fatal: true) }))
        XCTAssertEqual(scan.status, "Failed")
        XCTAssertEqual(scan.errorMessage, "No audio")
        XCTAssertEqual(scan.tracks, [])
        let samples = await asked.samples
        XCTAssertEqual(samples, [])

        // The next file starts afresh.
        await finish(requests())
        XCTAssertNil(scan.errorMessage)
        XCTAssertEqual(scan.status, "2 tracks")
    }

    // MARK: Stopping

    /// The first three samples are answered, the others only once the gate opens.
    private func held(by gate: Gate) -> FileScan.Requests {
        requests({ time in
            if ![10, 130, 250].contains(time) { await gate.pass() }
            return try await Self.twoSongs(time)
        })
    }

    func testStoppingKeepsWhatWasFoundAndDropsLateAnswers() async throws {
        let gate = Gate()
        scan.start(held(by: gate))
        let task = scan.task
        try await wait(for: "three answers") { scan.status.hasPrefix("3/10 samples") }
        scan.stop()
        // Also the answers that came too soon after another to be shown yet.
        XCTAssertEqual(scan.tracks.map(\.hits), [2, 1])
        XCTAssertEqual(scan.status, "2 tracks (stopped early)")
        XCTAssertFalse(scan.isScanning)

        await gate.open()
        await task?.value
        XCTAssertEqual(scan.tracks.map(\.hits), [2, 1])
        XCTAssertEqual(scan.status, "2 tracks (stopped early)")
        XCTAssertNil(scan.errorMessage)
    }

    func testAnotherFileTakesThePlaceOfTheOneBefore() async throws {
        let gate = Gate()
        scan.start(held(by: gate))
        let before = scan.task
        try await wait(for: "three answers") { scan.status.hasPrefix("3/10 samples") }
        await finish(requests({ Self.song("C", from: 0, at: $0) }))
        XCTAssertEqual(scan.tracks.map(\.title), ["C"])

        await gate.open()
        await before?.value
        XCTAssertEqual(scan.tracks.map(\.title), ["C"])
        XCTAssertEqual(scan.status, "1 tracks")
    }

    // MARK: Going easy

    func testFourSlicesAreAskedAboutAtOnce() async throws {
        let gate = Gate()
        scan.start(requests({ await gate.pass(); return try await Self.twoSongs($0) }))
        try await wait(for: "four questions") { await asked.samples.count == 4 }
        try await Task.sleep(for: .milliseconds(30))
        let samples = await asked.samples
        XCTAssertEqual(samples.sorted(), FileScanner.sampleTimes(duration: 300).prefix(4).sorted())
        await gate.open()
        await scan.task?.value
        XCTAssertEqual(scan.status, "2 tracks")
    }

    func testABurstOfAnswersIsShownAFewTimesASecond() async {
        var shown = 0
        scan.onTracks = { shown += 1 }
        let began = ContinuousClock.now
        await finish(requests(duration: { 3000 }))
        let seconds = (ContinuousClock.now - began) / .seconds(1)
        let samples = await asked.samples
        XCTAssertEqual(samples.count, 100)
        // Five times a second, and at the start and the end of the steps.
        XCTAssertLessThanOrEqual(Double(shown), seconds / 0.2 + 5)
        XCTAssertEqual(scan.tracks.map(\.hits), [5, 95])
    }
}
