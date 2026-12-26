import XCTest
@testable import Scanning

final class TempoSearchTests: XCTestCase {

    private actor Counter {
        var now = 0, most = 0
        func enter() { now += 1; most = max(most, now) }
        func leave() { now -= 1 }
    }

    private func mostAtOnce(_ gate: ShazamGate) async -> Int {
        let counter = Counter()
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<12 {
                group.addTask {
                    try? await gate.run {
                        await counter.enter()
                        try? await Task.sleep(nanoseconds: 10_000_000)
                        await counter.leave()
                    }
                }
            }
        }
        return await counter.most
    }

    func testCancelledWaiterLeavesGateBeforeRunningRequestFinishes() async throws {
        let gate = ShazamGate(limit: 1)
        try await gate.run {
            let waiting = Task {
                try await gate.run { XCTFail("Cancelled work started") }
            }
            while await gate.pendingCount == 0 { await Task.yield() }
            waiting.cancel()
            do {
                try await waiting.value
                XCTFail("Expected cancellation")
            } catch is CancellationError {}
            let pending = await gate.pendingCount
            XCTAssertEqual(pending, 0)
        }
        let result = try await gate.run { 42 }
        XCTAssertEqual(result, 42)
    }

    func testGateLimitsRequestsAndSlowsDown() async {
        let gate = ShazamGate(limit: 4)
        let before = await mostAtOnce(gate)
        XCTAssertEqual(before, 4)
        await gate.slowDown()
        let after = await mostAtOnce(gate)
        XCTAssertEqual(after, 1)
    }

    private func search(_ answers: [Double: String]) async throws -> (match: String, confirmed: Bool, asked: Int)? {
        var asked = 0
        let found = try await TempoSearch.search(key: { $0 }) { rate -> String? in
            asked += 1
            return answers[rate]
        }
        return found.map { ($0.match, $0.confirmed, asked) }
    }

    func testTwoTemposThatAgreeConfirmASong() async throws {
        let found = try await search([0.965: "A", 0.93: "A"])
        XCTAssertEqual(found?.match, "A")
        XCTAssertEqual(found?.confirmed, true)
        XCTAssertEqual(found?.asked, 2, "no further tempos are needed")
    }

    func testAgreementWinsOverAnEarlierGuess() async throws {
        let found = try await search([0.965: "X", 1.035: "A", 1.07: "A"])
        XCTAssertEqual(found?.match, "A")
        XCTAssertEqual(found?.confirmed, true)
    }

    func testOneTempoAloneIsNotConfirmed() async throws {
        let found = try await search([1.035: "A"])
        XCTAssertEqual(found?.match, "A")
        XCTAssertEqual(found?.confirmed, false)
        XCTAssertEqual(found?.asked, TempoSearch.rates.count)
    }

    func testNothingFound() async throws {
        let found = try await search([:])
        XCTAssertNil(found)
    }

    func testStretchChangesTheLengthButNotThePitch() throws {
        let sampleRate = 44_100.0
        let tone = (0..<Int(sampleRate * 4)).map { Float(sin(2 * .pi * 440 * Double($0) / sampleRate)) }
        for rate in TempoSearch.rates {
            let full = try TempoSearch.stretch(tone, rate: rate, sampleRate: sampleRate, seconds: 60)
            XCTAssertEqual(Double(full.count) / sampleRate, 4 / rate, accuracy: 0.01)

            let cut = try TempoSearch.stretch(tone, rate: rate, sampleRate: sampleRate, seconds: 3)
            XCTAssertEqual(cut.count, Int(sampleRate * 3))
            // Zero crossings in the middle second give the frequency.
            let middle = cut[Int(sampleRate)..<Int(sampleRate * 2)]
            let crossings = zip(middle, middle.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
            XCTAssertEqual(Double(crossings), 440, accuracy: 5)
        }
    }

    func testFilterKeepsOneSideOfTheCutoff() {
        let sampleRate = 44_100.0
        func level(_ frequency: Double, highPass: Bool) -> Double {
            let tone = (0..<Int(sampleRate)).map { Float(sin(2 * .pi * frequency * Double($0) / sampleRate)) }
            let out = TempoSearch.filter(tone, cutoff: 1000, highPass: highPass, sampleRate: sampleRate).suffix(Int(sampleRate / 2))
            return Double(out.map(abs).max() ?? 0)
        }
        XCTAssertEqual(level(100, highPass: false), 1, accuracy: 0.05)
        XCTAssertLessThan(level(8000, highPass: false), 0.05)
        XCTAssertEqual(level(8000, highPass: true), 1, accuracy: 0.05)
        XCTAssertLessThan(level(100, highPass: true), 0.05)
    }
}
