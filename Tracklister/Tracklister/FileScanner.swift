//
//  FileScanner.swift
//  Tracklister
//
//  Detects the tracklist of a local audio file: short slices spread across the
//  file are decoded and matched against the Shazam catalogue, the same way the
//  Safari extension does for SoundCloud streams.
//

import AVFoundation
import Foundation
import ShazamKit

/// One slice of the file that Shazam recognised.
nonisolated struct SampleMatch: Sendable {
    var time: Double
    var title: String
    var artist: String
    var matchOffset: Double
    var appleMusicURL: URL?
    var artworkURL: URL?
    /// Named at a single corrected tempo only, so possibly a wrong guess.
    var weak = false
    /// Tempo correction it was recognised at.
    var rate = 1.0
    /// Taken next to a doubtful song, to settle it.
    var extra = false
    /// Doubtful, and the samples next to it have been taken.
    var checked = false

    /// Shazam returns a different id per release of the same recording, so
    /// songs are told apart by artist and title.
    var songKey: String {
        "\(artist)|\(title)".lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

/// One song in the finished tracklist.
nonisolated struct DetectedTrack: Identifiable, Sendable {
    var id: String
    var start: Double
    var first: Double
    var last: Double
    var hits: Int
    /// Backed up by several samples; otherwise it may be a wrong guess.
    var sure = false
    var title: String
    var artist: String
    var appleMusicURL: URL?
    var artworkURL: URL?
}

nonisolated struct ScanError: LocalizedError {
    var message: String
    /// True when trying further samples cannot succeed either.
    var fatal = false
    var errorDescription: String? { message }
}

nonisolated enum FileScanner {

    static let step = 30.0
    static let window = 12.0
    private static let sampleRate = 44_100.0

    /// Length of the file's audio in seconds.
    @concurrent
    static func duration(of url: URL) async throws -> Double {
        let asset = AVURLAsset(url: url)
        guard try await !asset.loadTracks(withMediaType: .audio).isEmpty else {
            throw ScanError(message: "This file has no audio that can be read.", fatal: true)
        }
        let seconds = try await asset.load(.duration).seconds
        guard seconds.isFinite, seconds > 3 else {
            throw ScanError(message: "This file is too short to analyse.", fatal: true)
        }
        return seconds
    }

    /// Sample times in coarse-to-fine order, so the whole file gets an outline
    /// first and the detail fills in afterwards.
    static func sampleTimes(duration: Double) -> [Double] {
        let times = Array(stride(from: min(10, duration / 2), to: duration - window / 2, by: step))
        var order: [Double] = []
        for (mod, rem) in [(4, 0), (4, 2), (2, 1)] {
            for (index, time) in times.enumerated() where index % mod == rem { order.append(time) }
        }
        return order
    }

    /// Decodes the slice starting at `time` and asks Shazam what it is.
    @concurrent
    static func identify(url: URL, at time: Double) async throws -> SampleMatch? {
        try await shazam(decode(url: url, at: time, duration: window), time: time)
    }

    /// Second look at a slice that was not recognised as it is: asks again
    /// with the tempo corrected.
    @concurrent
    static func identifyAtOtherTempos(url: URL, at time: Double) async throws -> SampleMatch? {
        let samples = try await decode(url: url, at: time, duration: TempoSearch.sourceLength(for: window))
        let found = try await TempoSearch.search(key: \.songKey) { rate in
            try Task.checkCancellation()
            return try await shazam(
                TempoSearch.stretch(samples, rate: rate, sampleRate: sampleRate, seconds: window), time: time)
        }
        guard let found else { return nil }
        var match = found.match
        match.weak = !found.confirmed
        match.rate = found.rate
        return match
    }

    private static func shazam(_ samples: [Float], time: Double) async throws -> SampleMatch? {
        guard let buffer = TempoSearch.buffer(samples, sampleRate: sampleRate) else {
            throw ScanError(message: "Not enough audio could be decoded at \(Int(time))s.")
        }
        let generator = SHSignatureGenerator()
        try generator.append(buffer, at: nil)
        let signature = generator.signature()

        // Shazam answers HTTP 401 to some requests even for a correctly
        // configured app, so a 401 is retried before it is believed.
        var attempt = 0
        while true {
            attempt += 1
            switch await SHSession().result(from: signature) {
            case .match(let match):
                guard let item = match.mediaItems.first else { return nil }
                return SampleMatch(
                    time: time,
                    title: item.title ?? "",
                    artist: item.artist ?? "",
                    matchOffset: item.matchOffset,
                    appleMusicURL: item.appleMusicURL,
                    artworkURL: item.artworkURL)
            case .noMatch:
                return nil
            case .error(let error, _):
                let ns = error as NSError
                let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError
                let status = (underlying?.userInfo["AMSStatusCode"] as? NSNumber)?.intValue
                guard status == 401 else {
                    throw ScanError(message: "Shazam error: \(ns.localizedDescription) [\(ns.domain) \(ns.code)]")
                }
                if attempt < 4 {
                    try await Task.sleep(nanoseconds: UInt64(attempt) * 700_000_000)
                    continue
                }
                throw ScanError(
                    message: "Shazam keeps refusing requests (HTTP 401). Check that the ShazamKit App Service is enabled for "
                        + "\(Bundle.main.bundleIdentifier ?? "this app") at developer.apple.com.",
                    fatal: true)
            }
        }
    }

    private static func decode(url: URL, at time: Double, duration: Double) async throws -> [Float] {
        let asset = AVURLAsset(url: url)
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
            throw ScanError(message: "This file has no audio that can be read.", fatal: true)
        }
        let reader = try AVAssetReader(asset: asset)
        reader.timeRange = CMTimeRange(
            start: CMTime(seconds: time, preferredTimescale: 44_100),
            duration: CMTime(seconds: duration, preferredTimescale: 44_100))
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ])
        guard reader.canAdd(output) else { throw ScanError(message: "This audio format cannot be decoded.", fatal: true) }
        reader.add(output)
        guard reader.startReading() else {
            throw ScanError(message: "Decoding failed: \(reader.error?.localizedDescription ?? "unknown error")")
        }

        let wanted = Int(duration * sampleRate)
        var samples = [Float]()
        samples.reserveCapacity(wanted)
        while samples.count < wanted, let sampleBuffer = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { continue }
            let count = CMBlockBufferGetDataLength(block) / MemoryLayout<Float>.size
            guard count > 0 else { continue }
            let old = samples.count
            samples.append(contentsOf: repeatElement(0, count: count))
            let status = samples.withUnsafeMutableBytes { raw in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: count * MemoryLayout<Float>.size,
                                           destination: raw.baseAddress! + old * MemoryLayout<Float>.size)
            }
            if status != kCMBlockBufferNoErr { samples.removeLast(count) }
        }
        reader.cancelReading()

        let frames = min(samples.count, wanted)
        guard frames >= Int(3 * sampleRate) else {
            throw ScanError(message: "Not enough audio could be decoded at \(Int(time))s.")
        }
        return Array(samples.prefix(frames))
    }

    /// Two samples of a song that is really playing move through it in step
    /// with the set (allowing for the tempo it was recognised at); wrong
    /// guesses land on random positions.
    private static func inStep(_ x: SampleMatch, _ y: SampleMatch) -> Bool {
        let (a, b) = x.time <= y.time ? (x, y) : (y, x)
        let passed = b.time - a.time
        guard passed > 0, passed <= 120 else { return false }
        let rate = b.rate != 1 ? b.rate : a.rate
        return abs(b.matchOffset - a.matchOffset - passed / rate) <= passed * 0.12 + 1
    }

    /// Merges per-slice matches into a tracklist (same rules as the extension).
    static func tracklist(from samples: [SampleMatch]) -> [DetectedTrack] {
        var entries: [(key: String, track: DetectedTrack, samples: [SampleMatch])] = []
        var seen: [String: Int] = [:]
        var lastHitEnd = 0.0
        let sameSong = Dictionary(grouping: samples, by: \.songKey)
        for sample in samples.sorted(by: { $0.time < $1.time }) {
            let key = sample.songKey
            // A weak match needs support: the song is clearly heard elsewhere,
            // or another weak match is in step with it.
            if sample.weak, !sameSong[key, default: []].contains(where: { !$0.weak || inStep($0, sample) }) { continue }
            // Tolerate a couple of foreign hits in between (transitions, misfires).
            if let index = entries.indices.suffix(3).first(where: { entries[$0].key == key }) {
                entries[index].track.hits += 1
                entries[index].track.last = sample.time
                entries[index].samples.append(sample)
                // Samples can name different releases, not all with a cover.
                entries[index].track.artworkURL = entries[index].track.artworkURL ?? sample.artworkURL
            } else {
                // Shazam reports where in the song the slice sits, which lets
                // the start be back-dated to before the first slice that caught it.
                let start = min(sample.time, max(lastHitEnd, sample.time - max(0, sample.matchOffset)))
                let ordinal = seen[key, default: 0]
                seen[key] = ordinal + 1
                entries.append((key, DetectedTrack(
                    id: "\(key)#\(ordinal)", start: start, first: sample.time, last: sample.time, hits: 1,
                    title: sample.title, artist: sample.artist,
                    appleMusicURL: sample.appleMusicURL, artworkURL: sample.artworkURL), [sample]))
            }
            lastHitEnd = sample.time
        }
        for index in entries.indices {
            let own = entries[index].samples
            entries[index].track.sure = own.count > 2 || own.contains { a in own.contains { inStep(a, $0) } }
        }
        return entries.filter { entry in
            if entry.track.sure { return true }
            // Doubtful, and the samples next to it did not back it up.
            if entry.samples.allSatisfy({ $0.checked || $0.extra }) { return false }
            // Doubtful, in the middle of a song that was heard both before and
            // after it: almost always a wrong guess.
            return !entries.contains {
                $0.track.id != entry.track.id && $0.track.hits > 1
                    && $0.track.first < entry.track.first && $0.track.last > entry.track.last
            }
        }.map(\.track)
    }

    /// Indices of the samples behind songs that are in the list but doubtful.
    static func doubtfulSamples(in samples: [SampleMatch]) -> [Int] {
        let doubtful = tracklist(from: samples).filter { !$0.sure }
        return samples.indices.filter { index in
            doubtful.contains { track in
                track.id.hasPrefix(samples[index].songKey + "#") && (track.first...track.last).contains(samples[index].time)
            }
        }
    }

    static func timestamp(_ seconds: Double) -> String {
        let total = max(0, Int(seconds))
        let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60)
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }

    /// One "1:05:30 Artist - Title" line per song, the same text the extension copies.
    static func text(for tracks: [DetectedTrack]) -> String {
        tracks.map { track in
            let name = [track.artist, track.title].filter { !$0.isEmpty }.joined(separator: " - ")
            return "\(timestamp(track.start)) \(name)"
        }.joined(separator: "\n")
    }
}
