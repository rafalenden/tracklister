//
//  FileScanView.swift
//  Tracklister
//
//  The app window: drop or choose an audio file to detect its tracklist.
//

import AppKit
import Observation
import SafariServices
import SwiftUI
import UniformTypeIdentifiers

@Observable
final class ScanModel {
    var fileName: String?
    var tracks: [DetectedTrack] = []
    var progress = 0.0
    var status = ""
    var isScanning = false
    var errorMessage: String?

    private var task: Task<Void, Never>?

    func scan(_ url: URL) {
        task?.cancel()
        fileName = url.lastPathComponent
        tracks = []
        progress = 0
        status = "Reading file…"
        errorMessage = nil
        isScanning = true

        task = Task {
            // Files from the open panel are security-scoped in the sandbox.
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }

            var samples: [SampleMatch] = []
            var gaps: [Double] = []
            var failures = 0

            // Runs a few requests at once and hands over each result as it comes
            // in. Only a fatal or a repeated error ends the scan.
            func each<Item: Sendable>(
                _ items: [Item], _ request: @escaping @Sendable (Item) async throws -> SampleMatch?,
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

            do {
                let duration = try await FileScanner.duration(of: url)
                let times = FileScanner.sampleTimes(duration: duration)
                try await each(times) { try await FileScanner.identify(url: url, at: $0) } done: { count, time, match in
                    if let match { samples.append(match) } else { gaps.append(time) }
                    // Each gap gets a second look below, so it is only half done.
                    progress = (Double(count) - Double(gaps.count) / 2) / Double(times.count)
                    tracks = FileScanner.tracklist(from: samples)
                    status = "\(count)/\(times.count) samples · \(tracks.count) tracks"
                }
                let found = progress
                try await each(gaps) { try await FileScanner.identifyAtOtherTempos(url: url, at: $0) } done: { count, _, match in
                    if let match { samples.append(match) }
                    progress = found + (1 - found) * Double(count) / Double(gaps.count)
                    tracks = FileScanner.tracklist(from: samples)
                    status = "\(count)/\(gaps.count) gaps · \(tracks.count) tracks"
                }
                // A doubtful song is settled by listening right before and after it.
                let doubtful = FileScanner.doubtfulSamples(in: samples)
                let latest = duration - FileScanner.window / 2
                var nearby: [Double] = []
                for index in doubtful {
                    for time in [samples[index].time - 10, samples[index].time + 10] where time >= 0 && time < latest {
                        nearby.append(time)
                    }
                }
                try await each(nearby) { time in
                    if let match = try await FileScanner.identify(url: url, at: time) { return match }
                    return try await FileScanner.identifyAtOtherTempos(url: url, at: time)
                } done: { count, _, match in
                    if var match {
                        match.extra = true
                        samples.append(match)
                    }
                    status = "\(count)/\(nearby.count) checks · \(tracks.count) tracks"
                }
                for index in doubtful { samples[index].checked = true }
                tracks = FileScanner.tracklist(from: samples)
                // Songs caught late may have been playing underneath the one before.
                let late = FileScanner.lateSongs(in: samples)
                if !late.isEmpty { status = "Validating timestamps 0/\(late.count)" }
                try await each(late) { try await FileScanner.findStart(of: $0, url: url) } done: { count, _, match in
                    if let match { samples.append(match) }
                    tracks = FileScanner.tracklist(from: samples)
                    status = "Validating timestamps \(count)/\(late.count)"
                }
                tracks = FileScanner.tracklist(from: samples)
                status = "\(tracks.count) tracks"
            } catch is CancellationError {
                return
            } catch {
                errorMessage = error.localizedDescription
                status = tracks.isEmpty ? "Failed" : "\(tracks.count) tracks (interrupted)"
            }
            isScanning = false
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        isScanning = false
        status = "\(tracks.count) tracks (stopped early)"
    }
}

struct FileScanView: View {
    @State private var model = ScanModel()
    @State private var isChoosingFile = false
    @State private var isDropTargeted = false
    @State private var justCopied = false

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            content
            Divider()
            footer
        }
        .frame(minWidth: 480, minHeight: 420)
        .fileImporter(isPresented: $isChoosingFile, allowedContentTypes: [.audio, .movie]) { result in
            if case .success(let url) = result { model.scan(url) }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard let url = urls.first else { return false }
            model.scan(url)
            return true
        } isTargeted: { isDropTargeted = $0 }
        .overlay {
            if isDropTargeted {
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(Color.accentColor, lineWidth: 3)
                    .padding(6)
                    .allowsHitTesting(false)
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(model.fileName ?? "Tracklister")
                    .font(.headline)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer()
                Text(model.status)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            if model.isScanning {
                ProgressView(value: model.progress)
            }
        }
        .padding(12)
    }

    @ViewBuilder
    private var content: some View {
        if let message = model.errorMessage, model.tracks.isEmpty {
            placeholder(symbol: "exclamationmark.triangle", title: "Couldn’t detect tracks", detail: message)
        } else if model.tracks.isEmpty {
            if model.fileName == nil {
                placeholder(
                    symbol: "waveform.badge.magnifyingglass",
                    title: "Drop a DJ set here",
                    detail: "Tracklister samples the file every 30 seconds and identifies each slice with Shazam. Nothing is played.")
            } else {
                placeholder(
                    symbol: "waveform",
                    title: model.isScanning ? "Listening…" : "Nothing recognised",
                    detail: model.isScanning ? "Tracks appear here as they are identified." : "Shazam did not recognise anything in this file.")
            }
        } else {
            List(model.tracks) { track in
                TrackRow(track: track)
            }
            .listStyle(.inset)
        }
    }

    private func placeholder(symbol: String, title: String, detail: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 40))
                .foregroundStyle(.secondary)
            Text(title).font(.title3.weight(.semibold))
            Text(detail)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 360)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var footer: some View {
        HStack {
            Button("Choose Audio File…") { isChoosingFile = true }
            if model.isScanning {
                Button("Stop") { model.stop() }
            }
            Button(justCopied ? "Copied" : "Copy Tracklist") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(FileScanner.text(for: model.tracks), forType: .string)
                justCopied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    justCopied = false
                }
            }
            .disabled(model.tracks.isEmpty)
            Spacer()
            Button("Safari Extension Settings…") {
                SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
            }
        }
        .padding(12)
    }
}

private struct TrackRow: View {
    let track: DetectedTrack

    var body: some View {
        HStack(spacing: 10) {
            Text(FileScanner.timestamp(track.start))
                .monospacedDigit()
                .frame(width: 62, alignment: .trailing)
                .foregroundStyle(.secondary)
            AsyncImage(url: track.artworkURL) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                // Also what stays when a song has no cover.
                Rectangle().fill(.quaternary)
                    .overlay { Image(systemName: "music.note").foregroundStyle(.secondary) }
            }
            .frame(width: 36, height: 36)
            .clipShape(RoundedRectangle(cornerRadius: 4))
            VStack(alignment: .leading, spacing: 1) {
                Text(track.title.isEmpty ? "Unknown title" : track.title)
                    .fontWeight(.semibold)
                    .lineLimit(1)
                Text(track.artist)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            if let tempo = track.tempo {
                Text(tempo.label)
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .fixedSize()
                    .help(tempo.detail)
            }
            if let url = track.appleMusicURL {
                Link(destination: url) {
                    Image(systemName: "music.note")
                }
                .help("Open in Apple Music")
            }
        }
        // Less certain: same dimming as the extension.
        .opacity(track.sure ? 1 : 0.6)
        .padding(.vertical, 2)
    }
}
