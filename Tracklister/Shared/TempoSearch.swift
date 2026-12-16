//
//  TempoSearch.swift
//  Shared by the app and the Safari extension.
//
//  DJs change a song's tempo while key lock keeps its pitch. Shazam copes with
//  a few percent of that at most, so a slice it does not know is asked about
//  again at several corrected tempos.
//

import AVFoundation
import Foundation

nonisolated enum TempoSearch {

    /// Playback rates to try. Each covers roughly 4% to either side, so a song
    /// that is really there tends to match at two neighbouring rates.
    /// The last two are for songs played much faster or slower.
    static let rates = [0.965, 0.93, 1.035, 1.07, 0.86, 1.14]

    /// Seconds of audio needed to fill a window of `seconds` at every rate.
    static func sourceLength(for seconds: Double) -> Double { seconds * (rates.max() ?? 1) }

    /// Shazam returns a different id per release of the same recording, so
    /// songs are told apart by artist and title. Only letters and digits count,
    /// because "En:vy" and "Envy" are the same artist.
    static func songKey(artist: String, title: String) -> String {
        "\(plain(artist))|\(plain(title))"
    }

    private static func plain(_ text: String) -> String {
        var result = String.UnicodeScalarView()
        for scalar in text.decomposedStringWithCanonicalMapping.lowercased().unicodeScalars {
            switch scalar.properties.generalCategory {
            case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
                 .decimalNumber, .letterNumber, .otherNumber:
                result.append(scalar)
            default:
                break
            }
        }
        return result.isEmpty ? text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : String(result)
    }

    /// Asks `query` about each rate until two of them name the same song.
    /// A song named at one rate only is returned as not confirmed: those are
    /// often wrong guesses. `rate` is the one the song was first named at.
    static func search<Match>(
        key: (Match) -> String, query: (Double) async throws -> Match?
    ) async throws -> (match: Match, rate: Double, confirmed: Bool)? {
        var found: [(match: Match, rate: Double)] = []
        for rate in rates {
            guard let match = try await query(rate) else { continue }
            if let earlier = found.first(where: { key($0.match) == key(match) }) {
                return (earlier.match, earlier.rate, true)
            }
            found.append((match, rate))
        }
        return found.first.map { ($0.match, $0.rate, false) }
    }

    /// Changes the tempo of mono audio without changing its pitch. The result
    /// is cut to `seconds`, or shorter when there is not enough audio.
    static func stretch(_ samples: [Float], rate: Double, sampleRate: Double, seconds: Double) throws -> [Float] {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let pitch = AVAudioUnitTimePitch()
        pitch.rate = Float(rate)
        let chunk: AVAudioFrameCount = 4096
        guard let source = buffer(samples, sampleRate: sampleRate),
              let output = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: chunk)
        else { return [] }

        // Offline rendering: nothing reaches the speakers.
        try engine.enableManualRenderingMode(.offline, format: source.format, maximumFrameCount: chunk)
        engine.attach(player)
        engine.attach(pitch)
        engine.connect(player, to: pitch, format: source.format)
        engine.connect(pitch, to: engine.mainMixerNode, format: source.format)
        try engine.start()
        defer { engine.stop() }
        player.scheduleBuffer(source, completionHandler: nil)
        player.play()

        let wanted = Int(min(seconds * sampleRate, Double(samples.count) / rate))
        var result: [Float] = []
        result.reserveCapacity(wanted + Int(chunk))
        while result.count < wanted {
            guard try engine.renderOffline(chunk, to: output) == .success,
                  output.frameLength > 0, let channel = output.floatChannelData?[0] else { break }
            result.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
        }
        return Array(result.prefix(wanted))
    }

    /// Versions of a slice in which a song that plays at `speed` times its
    /// normal speed stands out from a louder one: at its own tempo, with only
    /// the bass left, and at its own tempo with only the treble left.
    static func variants(_ samples: [Float], speed: Double, sampleRate: Double, seconds: Double) throws -> [[Float]] {
        let plain = Array(samples.prefix(Int(seconds * sampleRate)))
        let own = abs(speed - 1) < 0.005
            ? plain : try stretch(samples, rate: min(1.2, max(0.8, 1 / speed)), sampleRate: sampleRate, seconds: seconds)
        return [
            own,
            filter(plain, cutoff: 400, highPass: false, sampleRate: sampleRate),
            filter(own, cutoff: 2000, highPass: true, sampleRate: sampleRate),
        ]
    }

    /// Fourth-order low- or high-pass filter.
    static func filter(_ samples: [Float], cutoff: Double, highPass: Bool, sampleRate: Double) -> [Float] {
        let w = 2 * Double.pi * cutoff / sampleRate
        let alpha = sin(w) / 2.0.squareRoot()
        let a0 = 1 + alpha, a1 = -2 * cos(w) / a0, a2 = (1 - alpha) / a0
        let b0 = (highPass ? 1 + cos(w) : 1 - cos(w)) / 2 / a0, b1 = highPass ? -2 * b0 : 2 * b0
        var result = samples
        for _ in 0..<2 {
            var (x1, x2, y1, y2) = (0.0, 0.0, 0.0, 0.0)
            for index in result.indices {
                let x = Double(result[index])
                let y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2
                (x2, x1, y2, y1) = (x1, x, y1, y)
                result[index] = Float(y)
            }
        }
        return result
    }

    /// Wraps mono samples in the buffer type ShazamKit takes.
    static func buffer(_ samples: [Float], sampleRate: Double) -> AVAudioPCMBuffer? {
        guard !samples.isEmpty,
              let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?[0]
        else { return nil }
        samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: samples.count) }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        return buffer
    }
}

/// Where audio is read. `AVAssetReader` blocks its thread while other threads
/// do the work, so several at once on Swift's own few threads can wait for each
/// other forever.
nonisolated enum AudioReading {
    private static let queue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "Audio reading"
        queue.maxConcurrentOperationCount = 3
        queue.qualityOfService = .userInitiated
        return queue
    }()

    static func run<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.addOperation { continuation.resume(with: Result(catching: work)) }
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
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(limit: Int = 6) { self.limit = limit }

    func run<T>(_ operation: @Sendable () async throws -> T) async rethrows -> T {
        if running < limit {
            running += 1
        } else {
            // Whoever finishes hands its place over, so `running` stays as it is.
            await withCheckedContinuation { waiters.append($0) }
        }
        defer {
            running -= 1
            while running < limit, !waiters.isEmpty {
                running += 1
                waiters.removeFirst().resume()
            }
        }
        return try await operation()
    }

    func slowDown() { limit = 1 }
}
