//
//  FileScan.swift
//  Tracklister
//
//  Scans an audio file from beginning to end: takes the samples, settles what is
//  doubtful, and tells the window how far it is. What is asked about a slice, and
//  the rules that make a tracklist of the answers, are in FileScanner.swift.
//

import AVFoundation
import Foundation
import Observation

@MainActor
@Observable
final class FileScan {

    /// What a scan asks about its file. Everything that needs the audio or Shazam is in
    /// here, so that the scan itself can be tested without them.
    nonisolated struct Requests: Sendable {
        /// Length of the audio in seconds.
        var duration: @Sendable () async throws -> Double
        /// The song at a time in the file.
        var identify: @Sendable (_ time: Double) async throws -> SampleMatch?
        /// The same with the tempo corrected.
        var identifyAtOtherTempos: @Sendable (_ time: Double) async throws -> SampleMatch?
        /// Where a song that was caught late is first heard.
        var findStart: @Sendable (_ song: FileScanner.LateSong) async throws -> SampleMatch?
    }

    private(set) var tracks: [DetectedTrack] = [] {
        didSet { onTracks?() }
    }
    private(set) var progress = 0.0
    private(set) var status = ""
    private(set) var isScanning = false
    private(set) var errorMessage: String?

    /// Called each time the list of songs is set.
    @ObservationIgnored var onTracks: (() -> Void)?
    @ObservationIgnored private(set) var task: Task<Void, Never>?
    @ObservationIgnored private var pendingPreview: [SampleMatch]?

    /// Starts a scan, in place of the one that runs.
    func start(_ requests: Requests) {
        task?.cancel()
        pendingPreview = nil
        tracks = []
        progress = 0
        status = "Reading file…"
        errorMessage = nil
        isScanning = true
        task = Task { await run(requests) }
    }

    func stop() {
        task?.cancel()
        task = nil
        if let pendingPreview { tracks = FileScanner.songsHeard(in: pendingPreview) }
        pendingPreview = nil
        isScanning = false
        status = "\(tracks.count) tracks (stopped early)"
    }

    private func run(_ requests: Requests) async {
        var samples: [SampleMatch] = []
        var gaps: [Double] = []
        var failures = 0
        // Publish at most five previews per second during a burst of matches.
        // Always flush pending results at the end of a pass.
        var lastPreview: ContinuousClock.Instant?
        func preview(_ match: SampleMatch?, final: Bool) {
            guard match != nil || pendingPreview != nil else { return }
            pendingPreview = nil
            if let match { samples.append(match) }
            let now = ContinuousClock.now
            if !final, let lastPreview, now - lastPreview < .milliseconds(200) {
                pendingPreview = samples
                return
            }
            tracks = FileScanner.songsHeard(in: samples)
            lastPreview = now
        }

        do {
            let duration = try await requests.duration()
            let times = FileScanner.sampleTimes(duration: duration)
            try await Self.each(times, failures: &failures, requests.identify) { count, time, match in
                if match == nil { gaps.append(time) }
                preview(match, final: count == times.count)
                // Each gap gets a second look below, so it is only half done.
                progress = (Double(count) - Double(gaps.count) / 2) / Double(times.count)
                status = "\(count)/\(times.count) samples · \(tracks.count) tracks"
            }
            let found = progress
            try await Self.each(gaps, failures: &failures, requests.identifyAtOtherTempos) { count, _, match in
                preview(match, final: count == gaps.count)
                progress = found + (1 - found) * Double(count) / Double(gaps.count)
                status = "\(count)/\(gaps.count) gaps · \(tracks.count) tracks"
            }
            // A doubtful song is settled by listening right before and after it.
            let doubtful = FileScanner.doubtfulSamples(in: samples)
            let checks = doubtful.map { FileScanner.checkTimes(around: samples[$0].time, duration: duration) }
            let nearby = checks.flatMap { $0 }
            try await Self.each(nearby, failures: &failures, { time in
                if let match = try await requests.identify(time) { return match }
                return try await requests.identifyAtOtherTempos(time)
            }) { count, _, match in
                if var match {
                    match.extra = true
                    samples.append(match)
                }
                status = "\(count)/\(nearby.count) checks · \(tracks.count) tracks"
            }
            for (index, times) in zip(doubtful, checks) where !times.isEmpty { samples[index].checked = true }
            tracks = FileScanner.songsHeard(in: samples)
            // Songs caught late may have been playing underneath the one before.
            let late = FileScanner.lateSongs(in: samples)
            if !late.isEmpty { status = "Validating timestamps 0/\(late.count)" }
            try await Self.each(late, failures: &failures, requests.findStart) { count, _, match in
                preview(match, final: count == late.count)
                status = "Validating timestamps \(count)/\(late.count)"
            }
            status = "\(tracks.count) tracks"
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            preview(nil, final: true)
            errorMessage = error.localizedDescription
            status = tracks.isEmpty ? "Failed" : "\(tracks.count) tracks (interrupted)"
        }
        isScanning = false
    }

    /// Runs a few requests at once and hands over each result as it comes in. Only a
    /// fatal or a repeated error ends the scan. `failures` counts those in a row.
    private static func each<Item: Sendable>(
        _ items: [Item], failures: inout Int, _ request: @escaping @Sendable (Item) async throws -> SampleMatch?,
        done: (_ count: Int, _ item: Item, _ match: SampleMatch?) -> Void
    ) async throws {
        try await withThrowingTaskGroup(of: (Item, Result<SampleMatch?, ScanError>).self) { group in
            var waiting = items.makeIterator()
            func start() {
                guard let item = waiting.next() else { return }
                group.addTask {
                    do { return (item, .success(try await request(item))) }
                    catch let error as ScanError { return (item, .failure(error)) }
                }
            }
            for _ in 0..<4 { start() }
            var count = 0
            while let (item, result) = try await group.next() {
                try Task.checkCancellation()
                count += 1
                switch result {
                case .success(let match):
                    failures = 0
                    done(count, item, match)
                case .failure(let error):
                    failures += 1
                    if error.fatal || failures >= 8 { throw error }
                    done(count, item, nil)
                }
                start()
            }
        }
    }
}

extension FileScan.Requests {
    /// About an audio file, with the real Shazam.
    nonisolated init(file: AVURLAsset) {
        self.init(
            duration: { try await FileScanner.duration(of: file) },
            identify: { try await FileScanner.identify(in: file, at: $0) },
            identifyAtOtherTempos: { try await FileScanner.identifyAtOtherTempos(in: file, at: $0) },
            findStart: { try await FileScanner.findStart(of: $0, in: file) })
    }
}
