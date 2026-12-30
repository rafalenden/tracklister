//
//  TrackIdentifier.swift
//  Shared by the app and the browser extensions.
//
//  Downloads a short slice of an HLS audio stream (or is handed one), decodes
//  it, and matches it against the Shazam catalogue with ShazamKit.
//

import Accelerate
import AVFoundation
import Foundation
import ShazamKit

nonisolated enum TrackIdentifier {

    /// Hosts audio may be downloaded from. Tests may widen this.
    nonisolated(unsafe) static var allowedHostSuffixes = ["sndcdn.com", "soundcloud.cloud", "soundcloud.com"]

    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.httpAdditionalHeaders = [
            "Origin": "https://soundcloud.com",
            "Referer": "https://soundcloud.com/",
        ]
        return URLSession(configuration: config)
    }()

    private static let initSegments = InitSegmentCache()

    // MARK: - Message entry point

    /// Handles one `identify` message from the web extension and always
    /// returns a JSON-compatible reply.
    static func handle(_ message: [String: Any]) async -> [String: Any] {
        do {
            let ext = (message["ext"] as? String) == "mp3" ? "mp3" : "mp4"
            let window = number(message["window"], in: AudioReading.shortest...12) ?? 12
            let skip = number(message["skip"], in: 0...60) ?? 0

            let audio = try await slice(message)
            var reply: [String: Any] = ["ok": true]
            /// Adds the tempo of the slice, if it has a steady beat.
            func measure(_ samples: [Float]) {
                if let bpm = BeatTempo.measure(samples, sampleRate: AudioReading.sampleRate) { reply["bpm"] = bpm }
            }
            if message["measure"] as? Bool == true {
                // Only the tempo is wanted: the song is known already.
                measure(try await decode(audio, fileExtension: ext, skip: skip, duration: window))
            } else if let reference = message["reference"] as? [String: Any] {
                // Compare with one given song instead of asking Shazam.
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: TempoSearch.sourceLength(for: window))
                if let found = try await locate(samples, in: self.reference(reference), window: window) {
                    reply["match"] = ["matchOffset": found.offset]
                    reply["rate"] = found.rate
                    measure(samples)
                }
            } else if let speed = number(message["under"], in: 0.5...2) {
                // Listen for a song underneath a louder one.
                let length = window * max(1, 1 / speed) + 0.5
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: length)
                var matches: [[String: Any]] = []
                for variant in try TempoSearch.variants(samples, speed: speed, sampleRate: AudioReading.sampleRate, seconds: window) {
                    if let match = try await shazam(variant) { matches.append(match) }
                }
                reply["matches"] = matches
            } else if message["tempos"] as? Bool == true {
                // Second look at a slice that was not recognised as it is.
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: TempoSearch.sourceLength(for: window))
                if let found = try await Shazam.atOtherTempos(samples, window: window) {
                    reply["match"] = describe(found.match)
                    reply["rate"] = found.rate
                    if !found.confirmed { reply["weak"] = true }
                }
                measure(samples)
            } else {
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: window)
                if let match = try await shazam(samples) { reply["match"] = match }
                measure(samples)
            }
            // Of all the audio that came along, also what is before and after the window.
            if let seconds = number(message["levels"], in: 0.5...10) {
                let samples = try? await decode(audio, fileExtension: ext, skip: 0, duration: 60)
                let bands = message["bands"] as? Bool == true
                reply["levels"] = bands ? Self.bands(of: samples ?? [], every: seconds) : levels(of: samples ?? [], every: seconds)
            }
            return reply
        } catch let error as ScanError {
            var reply: [String: Any] = ["ok": false, "error": error.message]
            if let status = error.status { reply["status"] = status }
            if error.fatal { reply["fatal"] = true }
            return reply
        } catch {
            return ["ok": false, "error": ScanError.describe(error)]
        }
    }

    /// A number in a message, moved into the range that makes sense for it: more
    /// audio than there is memory for must not be asked for.
    static func number(_ value: Any?, in range: ClosedRange<Double>) -> Double? {
        guard let number = (value as? NSNumber)?.doubleValue, number.isFinite else { return nil }
        return min(range.upperBound, max(range.lowerBound, number))
    }

    /// How loud each `seconds` of mono audio are, in thousandths of the loudest there is.
    static func levels(of samples: [Float], every seconds: Double) -> [Int] {
        let length = Int(seconds * AudioReading.sampleRate)
        return samples.withUnsafeBufferPointer { all in
            stride(from: 0, through: all.count - length, by: length).map { start in
                var level: Float = 0
                vDSP_rmsqv(all.baseAddress! + start, 1, &level, vDSP_Length(length))
                return Int((level * 1000).rounded())
            }
        }
    }

    /// The same for the lows, the mids and the highs on their own, as DJs know them from their mixers.
    static func bands(of samples: [Float], every seconds: Double) -> [[Int]] {
        func filter(_ samples: [Float], _ cutoff: Double, highPass: Bool) -> [Float] {
            TempoSearch.filter(samples, cutoff: cutoff, highPass: highPass, sampleRate: AudioReading.sampleRate)
        }
        let rest = filter(samples, 200, highPass: true)
        let (low, mid, high) = (
            levels(of: filter(samples, 200, highPass: false), every: seconds),
            levels(of: filter(rest, 2500, highPass: false), every: seconds),
            levels(of: filter(rest, 2500, highPass: true), every: seconds))
        return low.indices.map { [low[$0], mid[$0], high[$0]] }
    }

    /// Largest slice that is accepted in a message: far more than a minute of audio.
    private static let largestSlice = 8_000_000

    /// The audio file a message is about: sent along with it, or else downloaded.
    private static func slice(_ message: [String: Any]) async throws -> Data {
        if let encoded = message["audio"] as? String {
            guard encoded.utf8.count <= largestSlice, let audio = Data(base64Encoded: encoded), !audio.isEmpty else {
                throw ScanError(message: "The audio in the message could not be read.")
            }
            return audio
        }
        let segments = try (message["segments"] as? [String] ?? []).map(validatedURL)
        guard !segments.isEmpty, segments.count <= 12 else {
            throw ScanError(message: "Expected between 1 and 12 audio segments.")
        }
        let initURL = try (message["init"] as? String).map(validatedURL)
        return try await download(initURL: initURL, segments: segments)
    }

    // MARK: - Download

    private static func validatedURL(_ string: String) throws -> URL {
        guard let url = URL(string: string), isAllowed(url) else {
            throw ScanError(message: "Refusing to download from an unexpected address.")
        }
        return url
    }

    fileprivate static func isAllowed(_ url: URL) -> Bool {
        guard url.scheme == "https" || isLoopback(url), let host = url.host?.lowercased() else { return false }
        return allowedHostSuffixes.contains { host == $0 || host.hasSuffix("." + $0) }
    }

    private static func isLoopback(_ url: URL) -> Bool {
        url.scheme == "http" && url.host == "127.0.0.1" && allowedHostSuffixes.contains("127.0.0.1")
    }

    private static let oversized = ScanError(message: "The downloaded audio is too large.")

    private static func fetch(_ url: URL, limit: Int) async throws -> Data {
        for attempt in 0...1 {
            do {
                let (bytes, response) = try await session.bytes(from: url, delegate: RedirectGuard())
                defer { bytes.task.cancel() }
                let status = (response as? HTTPURLResponse)?.statusCode ?? 200
                guard (200..<300).contains(status) else {
                    throw ScanError(message: "Audio download failed (HTTP \(status)).", status: status)
                }
                guard response.expectedContentLength <= limit else { throw oversized }
                // Content-Length can be missing or reflect the compressed size.
                var data = Data()
                for try await byte in bytes {
                    guard data.count < limit else { throw oversized }
                    data.append(byte)
                }
                return data
            } catch is URLError where attempt == 0 {
                try Task.checkCancellation()
            }
        }
        throw URLError(.cannotLoadFromNetwork)
    }

    /// Keep a bounded number of segments in flight, including for whole songs.
    static func download(initURL: URL?, segments: [URL], limit: Int = largestSlice) async throws -> Data {
        var audio = Data()
        if let initURL {
            audio = try await initSegments.data(for: initURL) { try await fetch($0, limit: 1_000_000) }
            guard audio.count <= limit else { throw oversized }
        }
        for start in stride(from: 0, to: segments.count, by: 4) {
            let batch = segments[start..<min(start + 4, segments.count)]
            let remaining = limit - audio.count
            let parts = try await withThrowingTaskGroup(of: (Int, Data).self) { group in
                for (index, url) in batch.enumerated() {
                    group.addTask { (index, try await fetch(url, limit: min(remaining, largestSlice))) }
                }
                var parts = [Data](repeating: Data(), count: batch.count)
                var available = remaining
                for try await (index, data) in group {
                    guard data.count <= available else { throw oversized }
                    available -= data.count
                    parts[index] = data
                }
                return parts
            }
            for part in parts { audio.append(part) }
        }
        return audio
    }

    // MARK: - Decode

    private static let filePrefix = "tracklister-"

    /// Deletes slices that were left behind by a process that was ended while it
    /// decoded them. Newer ones may be in use by another one.
    static func removeLeftovers(in folder: URL = FileManager.default.temporaryDirectory, olderThan age: TimeInterval = 3600) {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for file in files where file.lastPathComponent.hasPrefix(filePrefix) {
            guard let changed = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
                  -changed.timeIntervalSinceNow > age else { continue }
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// Decodes `duration` seconds of mono PCM starting `skip` seconds into the data.
    private static func decode(_ data: Data, fileExtension: String, skip: Double, duration: Double) async throws -> [Float] {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent(filePrefix + UUID().uuidString)
            .appendingPathExtension(fileExtension)
        try data.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }

        // A slice is whole: one that refers to other files on this Mac is not from a stream.
        let asset = AVURLAsset(url: file, options: [AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
            throw ScanError(message: "The downloaded audio could not be read.")
        }
        return try await AudioReading.samples(of: track, in: asset, skip: skip, duration: duration)
    }

    // MARK: - Comparing with a given song

    /// Longest song that is fingerprinted, in seconds.
    private static let longestReference = 12.0 * 60
    private static let references = ReferenceCache()

    private static func reference(_ message: [String: Any]) async throws -> SHSignature {
        let segments = try (message["segments"] as? [String] ?? []).map(validatedURL)
        guard let first = segments.first, segments.count <= 90 else {
            throw ScanError(message: "Expected between 1 and 90 segments of the song to compare with.")
        }
        let initURL = try (message["init"] as? String).map(validatedURL)
        let ext = (message["ext"] as? String) == "mp3" ? "mp3" : "mp4"
        // Signed query strings change, the path identifies the stream.
        return try await references.signature(for: (first.host ?? "") + first.path) {
            // Up to twelve minutes at 320 kbps plus container overhead.
            let audio = try await download(initURL: initURL, segments: segments, limit: 32_000_000)
            return try Shazam.signature(of: await decode(audio, fileExtension: ext, skip: 0, duration: longestReference))
        }
    }

    /// Finds where in `reference` the audio comes from, trying several tempos.
    static func locate(_ samples: [Float], in reference: SHSignature, window: Double) async throws -> (offset: Double, rate: Double)? {
        let catalog = SHCustomCatalog()
        try catalog.addReferenceSignature(reference, representing: [SHMediaItem(properties: [.title: "reference"])])
        for rate in [1] + TempoSearch.rates {
            let audio = rate == 1
                ? Array(samples.prefix(Int(window * AudioReading.sampleRate)))
                : try TempoSearch.stretch(samples, rate: rate, sampleRate: AudioReading.sampleRate, seconds: window)
            if case .match(let match) = await SHSession(catalog: catalog).result(from: try Shazam.signature(of: audio)),
               let item = match.mediaItems.first {
                return (item.matchOffset, rate)
            }
        }
        return nil
    }

    // MARK: - Shazam

    private static func shazam(_ samples: [Float]) async throws -> [String: Any]? {
        try await Shazam.song(in: samples).map(describe)
    }

    private static func describe(_ item: SHMatchedMediaItem) -> [String: Any] {
        var info: [String: Any] = [
            "title": item.title ?? "",
            "artist": item.artist ?? "",
            "matchOffset": item.matchOffset,
            "frequencySkew": Double(item.frequencySkew),
        ]
        if let id = item.shazamID { info["shazamID"] = id }
        if let isrc = item.isrc { info["isrc"] = isrc }
        if let url = item.appleMusicURL { info["appleMusicURL"] = url.absoluteString }
        if let url = item.webURL { info["webURL"] = url.absoluteString }
        if let url = item.artworkURL { info["artworkURL"] = url.absoluteString }
        if !item.genres.isEmpty { info["genres"] = item.genres }
        return info
    }
}

/// Keeps a download from being sent on to an address that would not be allowed.
/// (With a completion handler: the async form crashes the compiler of Xcode 27.3.)
private nonisolated final class RedirectGuard: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(request.url.map(TrackIdentifier.isAllowed) == true ? request : nil)
    }
}

/// fMP4 streams share one init segment across every sample; fetch it once.
private actor InitSegmentCache {
    private var cache: [String: Data] = [:]

    func data(for url: URL, fetch: @Sendable (URL) async throws -> Data) async throws -> Data {
        // Signed query strings change, the path identifies the stream.
        let key = (url.host ?? "") + url.path
        if let hit = cache[key] { return hit }
        let data = try await fetch(url)
        if cache.count > 8 { cache.removeAll() }
        cache[key] = data
        return data
    }
}

/// Fingerprints of the last few songs compared with. Requests for the same
/// song arrive together, so later ones wait for the first one's download.
private actor ReferenceCache {
    private var tasks: [(key: String, task: Task<SHSignature, Error>)] = []

    func signature(for key: String, make: @escaping @Sendable () async throws -> SHSignature) async throws -> SHSignature {
        if let hit = tasks.first(where: { $0.key == key }) { return try await hit.task.value }
        let task = Task { try await make() }
        tasks.append((key, task))
        if tasks.count > 6 { tasks.removeFirst() }
        do {
            return try await task.value
        } catch {
            tasks.removeAll { $0.key == key }
            throw error
        }
    }
}
