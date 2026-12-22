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
    /// Found by listening for it underneath a louder song.
    var under = false
    /// Tempo of the slice as it plays in the file, if it has a steady beat.
    var bpm: Double?
    /// Styles Shazam files the song under, which say how its tempo is counted.
    var genres: [String] = []

    /// The same for every sample of a song.
    var songKey: String { TempoSearch.songKey(artist: artist, title: title) }
}

/// One song in the finished tracklist.
nonisolated struct DetectedTrack: Identifiable, Equatable, Sendable {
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
    var tempo: SongTempo?

    /// "Artist - Title", the way a song is written in a tracklist.
    var name: String { [artist, title].filter { !$0.isEmpty }.joined(separator: " - ") }
}

/// Tempo of a song in beats per minute.
nonisolated struct SongTempo: Equatable, Sendable {
    /// At the song's normal speed.
    var own: Double
    /// As it plays in the file, where the DJ may have changed it.
    var played: Double
    /// Whether the speed it plays at is known precisely. If not, `own` can be
    /// a few percent off.
    var exact: Bool

    var label: String { "\(exact ? "" : "~")\(Int(own.rounded())) BPM" }
    var detail: String { String(format: "%.1f BPM, played here at %.1f", own, played) }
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
    /// A song heard within this many seconds of its beginning was played from there.
    static let lead = 40.0
    /// Seconds a song may play underneath another before Shazam names it.
    static let blend = 150.0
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
        let samples = try await decode(url: url, at: time, duration: window)
        var match = try await shazam(samples, time: time)
        if match != nil { match?.bpm = BeatTempo.measure(samples, sampleRate: sampleRate) }
        return match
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
        match.bpm = BeatTempo.measure(samples, sampleRate: sampleRate)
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
            switch await ShazamGate.shared.run({ await SHSession().result(from: signature) }) {
            case .match(let match):
                guard let item = match.mediaItems.first else { return nil }
                return SampleMatch(
                    time: time,
                    title: item.title ?? "",
                    artist: item.artist ?? "",
                    matchOffset: item.matchOffset,
                    appleMusicURL: item.appleMusicURL,
                    artworkURL: item.artworkURL,
                    genres: item.genres)
            case .noMatch:
                return nil
            case .error(let error, _):
                let ns = error as NSError
                let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError
                let status = (underlying?.userInfo["AMSStatusCode"] as? NSNumber)?.intValue
                guard status == 401 else {
                    // Now and then a request just fails, so it gets a second try.
                    if attempt == 1 { continue }
                    throw ScanError(message: "Shazam error: \(ns.localizedDescription) [\(ns.domain) \(ns.code)]")
                }
                await ShazamGate.shared.slowDown()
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
        return try await AudioReading.run {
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

    /// How a song moves through the file: when its very beginning played (or
    /// would have, if it was started partway through) and its speed. Two
    /// samples in step tell precisely; otherwise it is the tempo the first one
    /// was recognised at.
    private static func course(of samples: [SampleMatch]) -> (begin: Double, speed: Double) {
        for a in samples {
            guard let b = samples.last(where: { $0.time > a.time && inStep(a, $0) }) else { continue }
            let speed = (b.matchOffset - a.matchOffset) / (b.time - a.time)
            return (a.time - max(0, a.matchOffset) / speed, speed)
        }
        let first = samples[0]
        return (first.time - max(0, first.matchOffset) * first.rate, 1 / first.rate)
    }

    /// Tempo of a song. What is measured is the tempo it plays at; how fast its
    /// samples move through the song tells what that is at normal speed.
    static func tempo(of samples: [SampleMatch]) -> SongTempo? {
        // Underneath another song, that one's beat is measured.
        let own = samples.filter { !$0.under }
        guard let measured = BeatTempo.agreed(own.compactMap(\.bpm)) else { return nil }
        let speeds = own.flatMap { a in
            own.filter { $0.time > a.time && inStep(a, $0) }.map { ($0.matchOffset - a.matchOffset) / ($0.time - a.time) }
        }
        let exact = BeatTempo.median(speeds)
        let speed = exact ?? 1 / own[0].rate
        // Half and double the tempo fit the same beat: the song's style says
        // which of them it is.
        let tempo = BeatTempo.fold(measured / speed, into: BeatTempo.range(genres: own.flatMap(\.genres)))
        // Doubled or halved along with it.
        return SongTempo(own: tempo, played: measured * (tempo / (measured / speed)), exact: exact != nil)
    }

    /// A song first recognised well into it, which was either mixed in quietly
    /// or started partway through.
    struct LateSong: Sendable {
        var title: String
        /// Where to listen for it, from where its beginning would be.
        var times: [Double]
        fileprivate var sample: SampleMatch
        fileprivate var begin: Double
        fileprivate var speed: Double
    }

    static func lateSongs(in samples: [SampleMatch]) -> [LateSong] {
        tracklist(from: samples).filter(\.sure).compactMap { track in
            let own = samples.filter { track.id.hasPrefix($0.songKey + "#") && (track.first...track.last).contains($0.time) }
                .sorted { $0.time < $1.time }
            guard let first = own.first else { return nil }
            let (begin, speed) = course(of: own)
            guard first.time - begin > lead else { return nil }
            return LateSong(title: track.title, times: Array(stride(from: max(0, begin, first.time - blend), to: first.time - 5, by: 10)),
                            sample: first, begin: begin, speed: speed)
        }
    }

    /// The earliest place `song` is heard underneath the one before it.
    @concurrent
    static func findStart(of song: LateSong, url: URL) async throws -> SampleMatch? {
        for time in song.times {
            do {
                if let match = try await listen(for: song, url: url, at: time) { return match }
            } catch let error as ScanError where !error.fatal {
                continue
            }
        }
        return nil
    }

    /// Asks Shazam about the slice at `time` with the louder song held back.
    @concurrent
    private static func listen(for song: LateSong, url: URL, at time: Double) async throws -> SampleMatch? {
        let length = window * max(1, 1 / song.speed) + 0.5
        let samples = try await decode(url: url, at: time, duration: length)
        for variant in try TempoSearch.variants(samples, speed: song.speed, sampleRate: sampleRate, seconds: window) {
            try Task.checkCancellation()
            guard let match = try await shazam(variant, time: time), match.songKey == song.sample.songKey,
                  abs(match.matchOffset - (time - song.begin) * song.speed) <= 3 else { continue }
            var found = song.sample
            found.time = time
            found.matchOffset = match.matchOffset
            found.rate = 1 / song.speed
            found.weak = false
            found.under = true
            return found
        }
        return nil
    }

    /// Merges per-slice matches into a tracklist (same rules as the extension).
    static func tracklist(from samples: [SampleMatch]) -> [DetectedTrack] {
        var entries: [(key: String, track: DetectedTrack, samples: [SampleMatch])] = []
        var seen: [String: Int] = [:]
        let sameSong = Dictionary(grouping: samples, by: \.songKey)
        // Samples from underneath another song come last and only extend the
        // entry their song already has.
        let sorted = samples.sorted { $0.time < $1.time }
        for sample in sorted.filter({ !$0.under }) + sorted.filter(\.under) {
            let key = sample.songKey
            // A weak match needs support: the song is clearly heard elsewhere,
            // or another weak match is in step with it.
            if sample.weak, !sameSong[key, default: []].contains(where: { !$0.weak || inStep($0, sample) }) { continue }
            // Tolerate a couple of foreign hits in between (transitions, misfires),
            // and any number while the song just plays on.
            let recent = (sample.under ? nil : entries.indices.suffix(3).first { entries[$0].key == key })
                ?? entries.indices.last { entries[$0].key == key && entries[$0].samples.contains { inStep($0, sample) } }
                ?? (sample.under ? entries.indices.first { entries[$0].key == key } : nil)
            if let index = recent {
                entries[index].track.hits += 1
                entries[index].track.first = min(entries[index].track.first, sample.time)
                entries[index].track.last = max(entries[index].track.last, sample.time)
                entries[index].samples.append(sample)
                if sample.under { entries[index].samples.sort { $0.time < $1.time } }
                // Samples can name different releases, not all with a cover.
                entries[index].track.artworkURL = entries[index].track.artworkURL ?? sample.artworkURL
            } else {
                let ordinal = seen[key, default: 0]
                seen[key] = ordinal + 1
                entries.append((key, DetectedTrack(
                    id: "\(key)#\(ordinal)", start: sample.time, first: sample.time, last: sample.time, hits: 1,
                    title: sample.title, artist: sample.artist,
                    appleMusicURL: sample.appleMusicURL, artworkURL: sample.artworkURL), [sample]))
            }
        }
        for index in entries.indices {
            let own = entries[index].samples
            entries[index].track.sure = own.count > 2 || own.contains { a in own.contains { inStep(a, $0) } }
            entries[index].track.tempo = tempo(of: own)
        }
        let kept = entries.filter { entry in
            if entry.track.sure { return true }
            // Doubtful, and the samples next to it did not back it up.
            if entry.samples.allSatisfy({ $0.checked || $0.extra }) { return false }
            // Doubtful, in the middle of a song that was heard both before and
            // after it: almost always a wrong guess.
            return !entries.contains {
                $0.track.id != entry.track.id && $0.track.hits > 1
                    && $0.track.first < entry.track.first && $0.track.last > entry.track.last
            }
        }
        // Shazam names the louder song, so one that is mixed in is caught late
        // and its start has to be back-dated. Only songs in the list count as
        // the one before it, not guesses left out above, nor one that was still
        // underneath.
        let tracks = kept.map { entry in
            var track = entry.track
            let before = kept.filter { $0.track.id != track.id }.flatMap(\.samples)
                .filter { !$0.under && $0.time < track.first }.map(\.time).max() ?? 0
            let begin = course(of: entry.samples).begin
            // Far into the song, it may as well have been started partway
            // through: then it counts from where the previous one was last heard.
            let start = track.sure && track.first - begin <= lead ? begin : max(before, begin)
            track.start = min(track.first, max(0, start))
            return track
        }
        return tracks.sorted { ($0.start, $0.first) < ($1.start, $1.first) }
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
        tracks.map { "\(timestamp($0.start)) \($0.name)" }.joined(separator: "\n")
    }

    /// The song that plays `position` seconds into the file: the last one that
    /// has begun by then. A second early counts, as in the extension, so that a
    /// jump to a song is on it even if it lands just short.
    ///
    /// Songs that begin together cannot be told apart by the time, which would
    /// always give the last of them. `picked`, the id of the song that was
    /// jumped to, counts for as long as the time does not tell it from that one.
    static func playingIndex(in tracks: [DetectedTrack], at position: Double, picked: String? = nil) -> Int? {
        guard let index = tracks.lastIndex(where: { $0.start <= position + 1 }) else { return nil }
        if let own = tracks.firstIndex(where: { $0.id == picked }), own < index, tracks[index].start - tracks[own].start <= 1 {
            return own
        }
        return index
    }
}
