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
