//
//  FileScanView.swift
//  Tracklister
//
//  The app window: drop or choose an audio file to detect its tracklist, and
//  play it meanwhile.
//

import AppKit
import Observation
import SwiftUI
import UniformTypeIdentifiers

@Observable
final class ScanModel {
    private(set) var fileName: String?

    private let scan = FileScan()
    var tracks: [DetectedTrack] { scan.tracks }
    var progress: Double { scan.progress }
    var status: String { scan.status }
    var isScanning: Bool { scan.isScanning }
    var errorMessage: String? { scan.errorMessage }

    let player = SetPlayer()
    /// The song the player is in, once it has played or been moved.
    private(set) var playingID: String?
    /// Counts the requests to scroll to the song that plays.
    private(set) var reveals = 0

    @ObservationIgnored private var scopedURL: URL?
    /// The song that was jumped to, which tells it from one that begins with it.
    @ObservationIgnored private var pickedID: String?

    init() {
        scan.onTracks = { [weak self] in self?.updatePlaying() }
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
        let file = FileScanner.open(url)
        player.load(file)
        previous?.stopAccessingSecurityScopedResource()
        fileName = url.lastPathComponent
        scan.start(.init(file: file))
    }

    func stop() {
        scan.stop()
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
}

struct FileScanView: View {
    let model: ScanModel
    @State private var isChoosingFile = false
    @State private var isDropTargeted = false
    @State private var justCopied = false
    @State private var isShowingBrowsers = false
    @State private var installing: ListedBrowser?
    /// Whether the list of browsers has opened by itself, as it does once.
    @AppStorage("Browser list shown") private var hasShownBrowsers = false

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
        .sheet(item: $installing) { InstallSteps(browser: $0) }
        .task {
            // The extension is easy to miss, so the app begins with it. Only once the app is in
            // front, or the list would close at once, and not over a file or the steps.
            guard !hasShownBrowsers else { return }
            repeat {
                try? await Task.sleep(for: .seconds(1))
                if Task.isCancelled { return }
            } while !NSApp.isActive
            guard model.fileName == nil, installing == nil else { return }
            hasShownBrowsers = true
            isShowingBrowsers = true
        }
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
            Button("Browsers", systemImage: "puzzlepiece.extension") { isShowingBrowsers.toggle() }
                .help("The extension in your browsers")
                .popover(isPresented: $isShowingBrowsers, arrowEdge: .bottom) {
                    BrowserList { browser in
                        isShowingBrowsers = false
                        installing = browser
                    }
                }
        }
    }
}

func copyToClipboard(_ text: String) {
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
