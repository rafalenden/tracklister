//
//  Shazam.swift
//  Shared by the app and the browser extensions.
//
//  Asks Shazam which song a few seconds of audio are from.
//

import AVFoundation
import Foundation
import ShazamKit

/// Why a slice of audio could not be analysed.
nonisolated struct ScanError: LocalizedError {
    var message: String
    /// What a server answered, when that is the reason.
    var status: Int?
    /// True when trying further samples cannot succeed either.
    var fatal = false
    var errorDescription: String? { message }

    /// What the system says about an error, with its code to look it up by.
    static func describe(_ error: Error?) -> String {
        guard let error else { return "" }
        let ns = error as NSError
        return "\(ns.localizedDescription) [\(ns.domain) \(ns.code)]"
    }
}

nonisolated enum Shazam {

    static func signature(of samples: [Float]) throws -> SHSignature {
        guard let buffer = TempoSearch.buffer(samples, sampleRate: AudioReading.sampleRate) else {
            throw ScanError(message: "Could not allocate an audio buffer.")
        }
        let generator = SHSignatureGenerator()
        try generator.append(buffer, at: nil)
        return generator.signature()
    }

    /// Retry an unrecognised slice at corrected tempos, comparing releases
    /// by artist and title before converting the result for either client.
    static func atOtherTempos(
        _ samples: [Float], window: Double
    ) async throws -> (match: SHMatchedMediaItem, rate: Double, confirmed: Bool)? {
        try await TempoSearch.search(key: { item in
            TempoSearch.songKey(artist: item.artist ?? "", title: item.title ?? "")
        }) { rate in
            try Task.checkCancellation()
            return try await song(in: TempoSearch.stretch(samples, rate: rate, sampleRate: AudioReading.sampleRate, seconds: window))
        }
    }

    /// The song in Shazam's catalogue that the audio is from, or nil if it does
    /// not know it.
    ///
    /// Shazam's servers answer HTTP 401 to some requests even for a correctly
    /// configured app, so a 401 is retried before it is believed.
    static func song(in samples: [Float]) async throws -> SHMatchedMediaItem? {
        try Task.checkCancellation()
        let signature = try signature(of: samples)
        var attempt = 0
        while true {
            attempt += 1
            // Only the request itself has a place in the gate. Requests that were refused
            // together would otherwise be repeated together, and refused again.
            switch try await ShazamGate.shared.run({ await SHSession().result(from: signature) }) {
            case .match(let match):
                return match.mediaItems.first
            case .noMatch:
                return nil
            case .error(let error, _):
                let ns = error as NSError
                let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError
                let httpStatus = (underlying?.userInfo["AMSStatusCode"] as? NSNumber)?.intValue
                guard httpStatus == 401 else {
                    // Now and then a request just fails, so it gets a second try.
                    if attempt == 1 { continue }
                    throw ScanError(message: "Shazam error: \(ScanError.describe(error))")
                }
                await ShazamGate.shared.slowDown()
                if attempt < 4 {
                    try await Task.sleep(nanoseconds: UInt64(attempt) * 700_000_000)
                    continue
                }
                // Shazam names the identifier it checked, which for an app
                // extension is the containing app's, not the extension's.
                let debug = ns.userInfo[NSDebugDescriptionErrorKey] as? String ?? ""
                let reported = debug.range(of: #"\(([^)]+)\)"#, options: .regularExpression)
                    .map { String(debug[$0].dropFirst().dropLast()) }
                let bundleID = reported ?? Bundle.main.bundleIdentifier ?? "this app"
                throw ScanError(
                    message: "Shazam keeps refusing requests (HTTP 401). If this never works, check that the ShazamKit App Service "
                        + "is enabled for \(bundleID) at developer.apple.com → Identifiers → App Services.",
                    fatal: true)
            }
        }
    }
}

/// Lets a few Shazam requests through at once. Shazam's servers sometimes
/// answer HTTP 401 when several arrive together, even for a correctly
/// configured app; from then on requests go one at a time.
actor ShazamGate {
    static let shared = ShazamGate()

    private var limit: Int
    private var running = 0
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Void, Error>)] = []
    var pendingCount: Int { waiters.count }

    private func cancel(_ id: UUID) {
        guard let index = waiters.firstIndex(where: { $0.id == id }) else { return }
        waiters.remove(at: index).continuation.resume(throwing: CancellationError())
    }

    init(limit: Int = 6) { self.limit = limit }

    func run<T>(_ operation: @Sendable () async throws -> T) async throws -> T {
        try Task.checkCancellation()
        if running < limit {
            running += 1
        } else {
            let id = UUID()
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { waiters.append((id, $0)) }
            } onCancel: {
                Task { await self.cancel(id) }
            }
        }
        defer {
            running -= 1
            while running < limit, !waiters.isEmpty {
                running += 1
                waiters.removeFirst().continuation.resume()
            }
        }
        // Cancellation can race with receiving a place. Release it via defer.
        try Task.checkCancellation()
        return try await operation()
    }

    func slowDown() { limit = 1 }
}
