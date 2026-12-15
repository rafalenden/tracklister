import XCTest
@testable import Scanning

final class TempoSearchTests: XCTestCase {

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
}
