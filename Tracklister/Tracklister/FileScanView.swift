//
//  FileScanView.swift
//  Tracklister
//
//  The app window: drop or choose an audio file to detect its tracklist, and
//  play it meanwhile.
//

import AppKit
import Observation
import SafariServices
import SwiftUI
import UniformTypeIdentifiers

@Observable
final class ScanModel {
    var fileName: String?
    var tracks: [DetectedTrack] = [] {
        didSet { updatePlaying() }
    }
    var progress = 0.0
    var status = ""
    var isScanning = false
    var errorMessage: String?

    let player = SetPlayer()
    /// The song the player is in, once it has played or been moved.
    private(set) var playingID: String?
    /// Counts the requests to scroll to the song that plays.
    private(set) var reveals = 0

    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var pendingPreview: [SampleMatch]?
    @ObservationIgnored private var scopedURL: URL?
    /// The song that was jumped to, which tells it from one that begins with it.
    @ObservationIgnored private var pickedID: String?

    init() {
        player.onTime = { [weak self] in self?.updatePlaying() }
        player.onChange = { [weak self] in self?.publishNowPlaying() }
        connectMediaKeys()
    }

    /// Loads the file into the player and starts looking for its songs.
    func open(_ url: URL) {
        // Files from the open panel are security-scoped in the sandbox, and the
        // player needs the file for as long as it is loaded.
        let previous = scopedURL
        scopedURL = url.startAccessingSecurityScopedResource() ? url : nil
        player.load(url)
        previous?.stopAccessingSecurityScopedResource()
        scan(url)
    }

    /// Jumps to a song and plays it, like a click on it in the extension.
    func play(_ track: DetectedTrack) {
        go(to: track, play: true)
    }

    /// Moves to the next song (1) or to the one before (-1).
    func skip(_ direction: Int) {
        guard let current = FileScanner.playingIndex(in: tracks, at: player.time, picked: pickedID) else {
            // Before the first song.
            if direction > 0, let first = tracks.first { go(to: first, play: player.isPlaying) }
            return
        }
        let target = current + direction
        guard target < tracks.count else { return }
        // From the first song there is only its own beginning to go back to.
        go(to: tracks[max(0, target)], play: player.isPlaying)
    }

    private func go(to track: DetectedTrack, play: Bool) {
        pickedID = track.id
        player.seek(to: track.start, play: play)
        // The time may not have changed, if the song begins where another does.
        updatePlaying()
    }

    func revealPlaying() {
        reveals += 1
    }

    private func updatePlaying() {
        let index = player.isEngaged ? FileScanner.playingIndex(in: tracks, at: player.time, picked: pickedID) : nil
        let id = index.map { tracks[$0].id }
        // Once the set has moved on from the song that was jumped to, the time decides again.
        if id != pickedID { pickedID = nil }
        // Left alone while it stays the same: setting it redraws the list.
        guard id != playingID else { return }
        playingID = id
        publishNowPlaying()
    }

    private func scan(_ url: URL) {
        task?.cancel()
        pendingPreview = nil
        fileName = url.lastPathComponent
        tracks = []
        progress = 0
        status = "Reading file…"
        errorMessage = nil
        isScanning = true

        task = Task {
            var samples: [SampleMatch] = []
            var gaps: [Double] = []
            var failures = 0
            // Publish at most five previews per second during a burst of matches.
            // Always flush pending results at the end of a pass.
            var lastPreview: ContinuousClock.Instant?
            @MainActor func preview(_ match: SampleMatch?, final: Bool) {
                guard match != nil || pendingPreview != nil else { return }
                pendingPreview = nil
                if let match { samples.append(match) }
                let now = ContinuousClock.now
                if !final, let lastPreview, now - lastPreview < .milliseconds(200) {
                    pendingPreview = samples
                    return
                }
                tracks = FileScanner.tracklist(from: samples)
                lastPreview = now
            }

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
                    if match == nil { gaps.append(time) }
                    preview(match, final: count == times.count)
                    // Each gap gets a second look below, so it is only half done.
                    progress = (Double(count) - Double(gaps.count) / 2) / Double(times.count)
                    status = "\(count)/\(times.count) samples · \(tracks.count) tracks"
                }
                let found = progress
                try await each(gaps) { try await FileScanner.identifyAtOtherTempos(url: url, at: $0) } done: { count, _, match in
                    preview(match, final: count == gaps.count)
                    progress = found + (1 - found) * Double(count) / Double(gaps.count)
                    status = "\(count)/\(gaps.count) gaps · \(tracks.count) tracks"
                }
                // A doubtful song is settled by listening right before and after it.
                let doubtful = FileScanner.doubtfulSamples(in: samples)
                let checks = doubtful.map { FileScanner.checkTimes(around: samples[$0].time, duration: duration) }
                let nearby = checks.flatMap { $0 }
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
                for (index, times) in zip(doubtful, checks) where !times.isEmpty { samples[index].checked = true }
                tracks = FileScanner.tracklist(from: samples)
                // Songs caught late may have been playing underneath the one before.
                let late = FileScanner.lateSongs(in: samples)
                if !late.isEmpty { status = "Validating timestamps 0/\(late.count)" }
                try await each(late) { try await FileScanner.findStart(of: $0, url: url) } done: { count, _, match in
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
    }

    func stop() {
        task?.cancel()
        task = nil
        if let pendingPreview { tracks = FileScanner.tracklist(from: pendingPreview) }
        pendingPreview = nil
        isScanning = false
        status = "\(tracks.count) tracks (stopped early)"
    }
}


struct FileScanView: View {
    let model: ScanModel
    @State private var isChoosingFile = false
    @State private var isDropTargeted = false
    @State private var justCopied = false

    var body: some View {
        VStack(spacing: 0) {
            ScanProgress(model: model)
            if model.fileName == nil {
                DropZone(isTargeted: isDropTargeted) { isChoosingFile = true }
            } else {
                TrackList(model: model)
                PlayerBar(model: model)
            }
        }
        .frame(minWidth: 480, minHeight: 420)
        .navigationTitle(model.fileName ?? "Tracklister")
        .navigationSubtitle(model.status)
        .toolbar { toolbar }
        .fileImporter(isPresented: $isChoosingFile, allowedContentTypes: [.audio, .movie]) { result in
            if case .success(let url) = result { model.open(url) }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard let url = urls.first else { return false }
            model.open(url)
            return true
        } isTargeted: { isDropTargeted = $0 }
        .overlay {
            // The drop zone shows it itself.
            if isDropTargeted, model.fileName != nil {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.accentColor, lineWidth: 3)
                    .padding(6)
                    .allowsHitTesting(false)
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            if model.isScanning {
                Button("Stop Scanning", systemImage: "stop.fill") { model.stop() }
                    .help("Stop scanning")
            }
            Button(justCopied ? "Copied" : "Copy Tracklist", systemImage: justCopied ? "checkmark" : "doc.on.doc") {
                copyToClipboard(FileScanner.text(for: model.tracks))
                justCopied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    justCopied = false
                }
            }
            .disabled(model.tracks.isEmpty)
            .keyboardShortcut("c", modifiers: [.command, .shift])
            .help("Copy the tracklist")
            Button("Open…", systemImage: "folder") { isChoosingFile = true }
                .keyboardShortcut("o")
                .help("Open a set")
        }
        ToolbarItem(placement: .primaryAction) {
            Button("Safari Extension Settings…", systemImage: "safari") {
                SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
            }
            .help("Safari extension settings")
        }
    }
}

private func copyToClipboard(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}

/// A thin line under the toolbar that fills up while the file is scanned.
private struct ScanProgress: View {
    let model: ScanModel

    var body: some View {
        GeometryReader { geometry in
            Rectangle()
                .fill(Color.accentColor)
                .frame(width: geometry.size.width * min(1, max(0, model.progress)))
                .animation(.easeOut(duration: 0.2), value: model.progress)
        }
        .frame(height: 2)
        .opacity(model.isScanning ? 1 : 0)
        .accessibilityElement()
        .accessibilityLabel("Scanning")
        .accessibilityValue(model.isScanning ? "\(Int(model.progress * 100)) percent" : "")
        .accessibilityHidden(!model.isScanning)
    }
}

/// What the window shows before a file has been opened.
private struct DropZone: View {
    let isTargeted: Bool
    let choose: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: "waveform.badge.magnifyingglass")
                .font(.system(size: 46, weight: .light))
                .foregroundStyle(isTargeted ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.secondary))
                .padding(.bottom, 4)
            Text("Drop a DJ set here")
                .font(.title2.weight(.semibold))
            Text("Tracklister listens to a slice of the file every 30 seconds and names each song with Shazam. You can play the set and jump to any song while it works.")
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
            Button("Choose File…", action: choose)
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .padding(.top, 8)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background {
            RoundedRectangle(cornerRadius: 16)
                .fill(Color.accentColor.opacity(isTargeted ? 0.1 : 0))
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(
                    isTargeted ? AnyShapeStyle(Color.accentColor) : AnyShapeStyle(.quaternary),
                    style: StrokeStyle(lineWidth: 2, dash: [7, 6]))
        }
        .padding(20)
        .animation(.easeOut(duration: 0.15), value: isTargeted)
    }
}

/// The songs found so far. A click on one plays the set from there.
private struct TrackList: View {
    let model: ScanModel

    var body: some View {
        let playingID = model.playingID
        let isPlaying = model.player.isPlaying
        if model.tracks.isEmpty {
            placeholder
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 2) {
                        if let message = model.errorMessage {
                            Label(message, systemImage: "exclamationmark.triangle.fill")
                                .symbolRenderingMode(.multicolor)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(10)
                        }
                        ForEach(model.tracks) { track in
                            TrackRow(
                                track: track,
                                state: track.id != playingID ? .idle : isPlaying ? .playing : .paused
                            ) { model.play(track) }
                        }
                    }
                    .padding(8)
                }
                // Only as far as it takes to see the song, so that a click on
                // one that is in view moves nothing.
                .onChange(of: playingID) { _, id in
                    guard let id else { return }
                    withAnimation(.easeInOut(duration: 0.25)) { proxy.scrollTo(id) }
                }
                .onChange(of: model.reveals) {
                    guard let playingID else { return }
                    withAnimation(.easeInOut(duration: 0.25)) { proxy.scrollTo(playingID, anchor: .center) }
                }
            }
        }
    }

    @ViewBuilder
    private var placeholder: some View {
        if let message = model.errorMessage {
            notice(symbol: "exclamationmark.triangle", title: "Couldn’t detect tracks", detail: message)
        } else if model.isScanning {
            VStack(spacing: 12) {
                ProgressView()
                Text("Listening…").font(.title3.weight(.semibold))
                Text("Songs appear here as they are identified.")
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            notice(symbol: "waveform", title: "Nothing recognised", detail: "Shazam did not recognise anything in this file.")
        }
    }

    private func notice(symbol: String, title: String, detail: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 40, weight: .light))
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
}

/// The cover of a song, or a note where there is none.
struct Artwork: View {
    let url: URL?
    var size = 40.0

    var body: some View {
        AsyncImage(url: url) { image in
            image.resizable().scaledToFill()
        } placeholder: {
            // Also what stays when a song has no cover.
            Rectangle().fill(.quaternary)
                .overlay { Image(systemName: "music.note").foregroundStyle(.secondary) }
        }
        // Starts over for another cover: the last one would stay when there is none.
        .id(url)
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.15))
        .accessibilityHidden(true)
    }
}

private struct TrackRow: View {
    enum PlayState { case idle, playing, paused }

    let track: DetectedTrack
    let state: PlayState
    let play: () -> Void

    @State private var isHovered = false
    @State private var justCopied = false

    var body: some View {
        HStack(spacing: 12) {
            Artwork(url: track.artworkURL)
                .overlay { artworkBadge }
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .fontWeight(.semibold)
                    .lineLimit(1)
                Text(track.artist)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            actions
                .opacity(isHovered ? 1 : 0)
            if let tempo = track.tempo {
                Text(tempo.label)
                    .font(.caption.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 5))
                    .fixedSize()
                    .help(tempo.detail)
            }
            Text(FileScanner.timestamp(track.start))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .frame(minWidth: 52, alignment: .trailing)
        }
        // Less certain: same dimming as the extension.
        .opacity(track.sure ? 1 : 0.6)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(background, in: RoundedRectangle(cornerRadius: 8))
        .overlay(alignment: .leading) {
            // The mark of the song that plays, as in the extension.
            Capsule()
                .fill(Color.accentColor)
                .frame(width: 3)
                .padding(.vertical, 12)
                .opacity(state == .idle ? 0 : 1)
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: play)
        .onHover { isHovered = $0 }
        .contextMenu {
            Button("Play from Here", action: play)
            Button("Copy Song", action: copy)
            if let url = track.appleMusicURL {
                Link("Open in Apple Music", destination: url)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityHint("Plays the set from this song")
        // The tap above is not reached by VoiceOver or by other apps that press it.
        .accessibilityAction(.default, play)
        .accessibilityAction(named: "Copy Song", copy)
    }

    private var title: String { track.title.isEmpty ? "Unknown title" : track.title }

    private var background: Color {
        if state != .idle { return Color.accentColor.opacity(0.16) }
        return Color.primary.opacity(isHovered ? 0.06 : 0)
    }

    /// Over the cover: that the song plays, or that a click plays it.
    @ViewBuilder
    private var artworkBadge: some View {
        if isHovered || state != .idle {
            ZStack {
                RoundedRectangle(cornerRadius: 6).fill(.black.opacity(0.55))
                if isHovered {
                    Image(systemName: "play.fill")
                } else {
                    Image(systemName: "waveform")
                        .symbolEffect(.variableColor.iterative, isActive: state == .playing)
                }
            }
            .foregroundStyle(.white)
        }
    }

    private var actions: some View {
        HStack(spacing: 2) {
            Button(justCopied ? "Copied" : "Copy Song", systemImage: justCopied ? "checkmark" : "doc.on.doc", action: copy)
                .help("Copy artist and title")
            if let url = track.appleMusicURL {
                Link(destination: url) {
                    Label("Open in Apple Music", systemImage: "music.note")
                }
                .help("Open in Apple Music")
            }
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderless)
    }

    private func copy() {
        copyToClipboard(track.name)
        justCopied = true
        Task {
            try? await Task.sleep(for: .seconds(1.5))
            justCopied = false
        }
    }
}
