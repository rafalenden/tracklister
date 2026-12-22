//
//  TrackIdentifier.swift
//  Tracklister Extension
//
//  Downloads a short slice of an HLS audio stream (or is handed one), decodes
//  it, and matches it against the Shazam catalogue with ShazamKit.
//

import AVFoundation
import Foundation
import ShazamKit

struct IdentifyError: Error {
    let message: String
    var status: Int?
    /// True when retrying other samples cannot succeed either.
    var fatal = false
}

enum TrackIdentifier {

    /// Hosts audio may be downloaded from. Tests may widen this.
    nonisolated(unsafe) static var allowedHostSuffixes = ["sndcdn.com", "soundcloud.cloud", "soundcloud.com"]

    private static let sampleRate = 44_100.0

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
            let window = min(12, max(3, (message["window"] as? NSNumber)?.doubleValue ?? 12))
            let skip = max(0, (message["skip"] as? NSNumber)?.doubleValue ?? 0)

            let audio = try await slice(message)
            var reply: [String: Any] = ["ok": true]
            /// Adds the tempo of the slice, if it has a steady beat.
            func measure(_ samples: [Float]) {
                if let bpm = BeatTempo.measure(samples, sampleRate: sampleRate) { reply["bpm"] = bpm }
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
            } else if let speed = (message["under"] as? NSNumber)?.doubleValue, speed > 0 {
                // Listen for a song underneath a louder one.
                let length = window * max(1, 1 / speed) + 0.5
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: length)
                var matches: [[String: Any]] = []
                for variant in try TempoSearch.variants(samples, speed: speed, sampleRate: sampleRate, seconds: window) {
                    if let match = try await shazam(variant) { matches.append(match) }
                }
                reply["matches"] = matches
            } else if message["tempos"] as? Bool == true {
                // Second look at a slice that was not recognised as it is.
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: TempoSearch.sourceLength(for: window))
                let found = try await TempoSearch.search(key: songKey) { rate in
                    try await shazam(TempoSearch.stretch(samples, rate: rate, sampleRate: sampleRate, seconds: window))
                }
                if let found {
                    reply["match"] = found.match
                    reply["rate"] = found.rate
                    if !found.confirmed { reply["weak"] = true }
                    measure(samples)
                }
            } else {
                let samples = try await decode(audio, fileExtension: ext, skip: skip, duration: window)
                if let match = try await shazam(samples) {
                    reply["match"] = match
                    measure(samples)
                }
            }
            return reply
        } catch let error as IdentifyError {
            var reply: [String: Any] = ["ok": false, "error": error.message]
            if let status = error.status { reply["status"] = status }
            if error.fatal { reply["fatal"] = true }
            return reply
        } catch {
            return ["ok": false, "error": describe(error)]
        }
    }

    /// Largest slice that is accepted in a message: far more than a minute of audio.
    private static let largestSlice = 8_000_000

    /// The audio file a message is about: sent along with it, or else downloaded.
    private static func slice(_ message: [String: Any]) async throws -> Data {
        if let encoded = message["audio"] as? String {
            guard encoded.utf8.count <= largestSlice, let audio = Data(base64Encoded: encoded), !audio.isEmpty else {
                throw IdentifyError(message: "The audio in the message could not be read.")
            }
            return audio
        }
        let segments = try (message["segments"] as? [String] ?? []).map(validatedURL)
        guard !segments.isEmpty, segments.count <= 12 else {
            throw IdentifyError(message: "Expected between 1 and 12 audio segments.")
        }
        let initURL = try (message["init"] as? String).map(validatedURL)
        return try await download(initURL: initURL, segments: segments)
    }

    // MARK: - Download

    private static func validatedURL(_ string: String) throws -> URL {
        guard let url = URL(string: string), url.scheme == "https" || isLoopback(url), let host = url.host?.lowercased(),
              allowedHostSuffixes.contains(where: { host == $0 || host.hasSuffix("." + $0) })
        else {
            throw IdentifyError(message: "Refusing to download from an unexpected address.")
        }
        return url
    }

    private static func isLoopback(_ url: URL) -> Bool {
        url.scheme == "http" && url.host == "127.0.0.1" && allowedHostSuffixes.contains("127.0.0.1")
    }

    private static func fetch(_ url: URL) async throws -> Data {
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(from: url)
        } catch is URLError {
            // Usually a passing problem, so it gets a second try.
            (data, response) = try await session.data(from: url)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 200
        guard (200..<300).contains(status) else {
            throw IdentifyError(message: "Audio download failed (HTTP \(status)).", status: status)
        }
        return data
    }

    private static func download(initURL: URL?, segments: [URL]) async throws -> Data {
        var audio = Data()
        if let initURL {
            audio.append(try await initSegments.data(for: initURL, fetch: fetch))
        }
        // Fetch in parallel, then stitch back together in playlist order.
        let parts = try await withThrowingTaskGroup(of: (Int, Data).self) { group in
            for (index, url) in segments.enumerated() {
                group.addTask { (index, try await fetch(url)) }
            }
            var parts = [Data](repeating: Data(), count: segments.count)
            for try await (index, data) in group { parts[index] = data }
            return parts
        }
        parts.forEach { audio.append($0) }
        return audio
    }

    // MARK: - Decode

    /// Decodes `duration` seconds of mono PCM starting `skip` seconds into the data.
    private static func decode(_ data: Data, fileExtension: String, skip: Double, duration: Double) async throws -> [Float] {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("tracklister-\(UUID().uuidString)")
            .appendingPathExtension(fileExtension)
        try data.write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }

        let asset = AVURLAsset(url: file)
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
            throw IdentifyError(message: "The downloaded audio could not be read.")
        }
        return try await AudioReading.run {
            let reader = try AVAssetReader(asset: asset)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
                AVFormatIDKey: kAudioFormatLinearPCM,
                AVSampleRateKey: sampleRate,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 32,
                AVLinearPCMIsFloatKey: true,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsNonInterleaved: false,
            ])
            output.alwaysCopiesSampleData = false
            guard reader.canAdd(output) else {
                throw IdentifyError(message: "The downloaded audio could not be decoded.")
            }
            reader.add(output)
            guard reader.startReading() else {
                throw IdentifyError(message: "Decoding failed: \(describe(reader.error))")
            }

            let skipFrames = Int(skip * sampleRate)
            let wantFrames = Int(duration * sampleRate)
            var samples = [Float]()
            samples.reserveCapacity(skipFrames + wantFrames)

            while samples.count < skipFrames + wantFrames, let sampleBuffer = output.copyNextSampleBuffer() {
                guard let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { continue }
                let length = CMBlockBufferGetDataLength(block)
                let count = length / MemoryLayout<Float>.size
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

            let available = samples.count - skipFrames
            guard available >= Int(3 * sampleRate) else {
                throw IdentifyError(message: "Not enough audio decoded (\(max(0, available)) frames). \(describe(reader.error))")
            }
            return Array(samples[skipFrames..<skipFrames + min(available, wantFrames)])
        }
    }

    // MARK: - Comparing with a given song

    /// Longest song that is fingerprinted, in seconds.
    private static let longestReference = 12.0 * 60
    private static let references = ReferenceCache()

    private static func reference(_ message: [String: Any]) async throws -> SHSignature {
        let segments = try (message["segments"] as? [String] ?? []).map(validatedURL)
        guard let first = segments.first, segments.count <= 90 else {
            throw IdentifyError(message: "Expected between 1 and 90 segments of the song to compare with.")
        }
        let initURL = try (message["init"] as? String).map(validatedURL)
        let ext = (message["ext"] as? String) == "mp3" ? "mp3" : "mp4"
        // Signed query strings change, the path identifies the stream.
        return try await references.signature(for: (first.host ?? "") + first.path) {
            let audio = try await download(initURL: initURL, segments: segments)
            return try signature(of: await decode(audio, fileExtension: ext, skip: 0, duration: longestReference))
        }
    }

    /// Finds where in `reference` the audio comes from, trying several tempos.
    static func locate(_ samples: [Float], in reference: SHSignature, window: Double) async throws -> (offset: Double, rate: Double)? {
        let catalog = SHCustomCatalog()
        try catalog.addReferenceSignature(reference, representing: [SHMediaItem(properties: [.title: "reference"])])
        for rate in [1] + TempoSearch.rates {
            let audio = rate == 1
                ? Array(samples.prefix(Int(window * sampleRate)))
                : try TempoSearch.stretch(samples, rate: rate, sampleRate: sampleRate, seconds: window)
            if case .match(let match) = await SHSession(catalog: catalog).result(from: try signature(of: audio)),
               let item = match.mediaItems.first {
                return (item.matchOffset, rate)
            }
        }
        return nil
    }

    static func signature(of samples: [Float]) throws -> SHSignature {
        guard let buffer = TempoSearch.buffer(samples, sampleRate: sampleRate) else {
            throw IdentifyError(message: "Could not allocate an audio buffer.")
        }
        let generator = SHSignatureGenerator()
        try generator.append(buffer, at: nil)
        return generator.signature()
    }

    // MARK: - Shazam

    /// Shazam's servers answer HTTP 401 to some requests even for a correctly
    /// configured app, so a 401 is retried before it is believed.
    private static func shazam(_ samples: [Float]) async throws -> [String: Any]? {
        let signature = try signature(of: samples)

        return try await ShazamGate.shared.run {
            var attempt = 0
            while true {
                attempt += 1
                switch await SHSession().result(from: signature) {
                case .match(let match):
                    return match.mediaItems.first.map(describe)
                case .noMatch:
                    return nil
                case .error(let error, _):
                    let ns = error as NSError
                    let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError
                    let httpStatus = (underlying?.userInfo["AMSStatusCode"] as? NSNumber)?.intValue
                    guard httpStatus == 401 else {
                        // Now and then a request just fails, so it gets a second try.
                        if attempt == 1 { continue }
                        throw IdentifyError(message: "Shazam error: \(describe(error))")
                    }
                    await ShazamGate.shared.slowDown()
                    if attempt < 4 {
                        try? await Task.sleep(nanoseconds: UInt64(attempt) * 700_000_000)
                        continue
                    }
                    // Shazam names the identifier it checked, which for an app
                    // extension is the containing app's, not the extension's.
                    let debug = ns.userInfo[NSDebugDescriptionErrorKey] as? String ?? ""
                    let reported = debug.range(of: #"\(([^)]+)\)"#, options: .regularExpression)
                        .map { String(debug[$0].dropFirst().dropLast()) }
                    let bundleID = reported ?? Bundle.main.bundleIdentifier ?? "this app"
                    throw IdentifyError(
                        message: "Shazam keeps refusing requests (HTTP 401). If this never works, check that the ShazamKit App Service "
                            + "is enabled for \(bundleID) at developer.apple.com → Identifiers → App Services.",
                        fatal: true)
                }
            }
        }
    }

    private static func songKey(_ match: [String: Any]) -> String {
        TempoSearch.songKey(artist: match["artist"] as? String ?? "", title: match["title"] as? String ?? "")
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

    private static func describe(_ error: Error?) -> String {
        guard let error else { return "" }
        let ns = error as NSError
        return "\(ns.localizedDescription) [\(ns.domain) \(ns.code)]"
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
