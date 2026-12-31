//
//  PlayerBar.swift
//  Tracklister
//
//  The player at the bottom of the window: a bar over the whole set that is
//  divided where its songs begin, the song that plays, and the buttons.
//

import SwiftUI

struct PlayerBar: View {
    let model: ScanModel

    var body: some View {
        // The bar over the set comes first: what it says about the place that
        // is pointed at then shows above the player, not over the song's name.
        VStack(spacing: 6) {
            Timeline(model: model)
            HStack(spacing: 12) {
                NowPlaying(model: model)
                Spacer(minLength: 8)
                Transport(model: model)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 8)
        .padding(.bottom, 12)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }
}

/// The song the player is in. A click scrolls the list to it.
private struct NowPlaying: View {
    let model: ScanModel

    var body: some View {
        let track = model.tracks.first { $0.id == model.playingID }
        Button {
            model.revealPlaying()
        } label: {
            HStack(spacing: 10) {
                Artwork(url: track?.artworkURL, size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    Text(track.map { $0.title.isEmpty ? "Unknown title" : $0.title } ?? model.fileName ?? "")
                        .fontWeight(.semibold)
                        .lineLimit(1)
                        .truncationMode(track == nil ? .middle : .tail)
                    Text(track?.artist ?? (model.player.isEngaged ? "No song identified here" : "Ready to play"))
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        // Not ready before the file has been read.
                        .opacity(model.player.canPlay ? 1 : 0)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(track == nil)
        .help(track == nil ? "" : "Show in the list")
    }
}

private struct Transport: View {
    let model: ScanModel

    var body: some View {
        let player = model.player
        HStack(spacing: 14) {
            Button("Previous Song", systemImage: "backward.end.fill") { model.skip(-1) }
                .keyboardShortcut(.upArrow, modifiers: [])
                .help("Previous song (↑)")
                .disabled(model.tracks.isEmpty)
            Button(player.isPlaying ? "Pause" : "Play", systemImage: player.isPlaying ? "pause.fill" : "play.fill") {
                player.toggle()
            }
            .font(.system(size: 22))
            .frame(width: 30)
            .keyboardShortcut(.space, modifiers: [])
            .help(player.isPlaying ? "Pause (Space)" : "Play (Space)")
            Button("Next Song", systemImage: "forward.end.fill") { model.skip(1) }
                .keyboardShortcut(.downArrow, modifiers: [])
                .help("Next song (↓)")
                .disabled(model.tracks.isEmpty)
        }
        .font(.system(size: 15))
        .labelStyle(.iconOnly)
        .buttonStyle(.plain)
        // The keys for ten seconds back and on have no button to show.
        .background {
            Group {
                Button("Back 10 Seconds") { player.skip(by: -10) }
                    .keyboardShortcut(.leftArrow, modifiers: [])
                Button("Forward 10 Seconds") { player.skip(by: 10) }
                    .keyboardShortcut(.rightArrow, modifiers: [])
            }
            .opacity(0)
            .accessibilityHidden(true)
        }
        .disabled(!player.canPlay)
    }
}

/// The clock and the bar. Kept apart from the rest: it is the only part that
/// is redrawn as the time moves on.
private struct Timeline: View {
    let model: ScanModel
    /// Where the bar is being dragged to, until it is let go.
    @State private var dragTime: Double?

    var body: some View {
        let player = model.player
        let tracks = model.tracks
        HStack(spacing: 10) {
            Text(FileScanner.timestamp(dragTime ?? player.time))
                .frame(minWidth: 48, alignment: .trailing)
            Scrubber(
                time: player.time, duration: player.duration, marks: tracks.map(\.start), dragTime: $dragTime,
                label: { time in
                    let song = FileScanner.playingIndex(in: tracks, at: time).map { tracks[$0].name }
                    return [FileScanner.timestamp(time), song].compactMap(\.self).joined(separator: "  ")
                },
                seek: { player.seek(to: $0) })
            Text(FileScanner.timestamp(player.duration))
                .frame(minWidth: 48, alignment: .leading)
        }
        .font(.caption)
        .monospacedDigit()
        .foregroundStyle(.secondary)
        .disabled(!player.canPlay)
    }
}

/// The set from beginning to end, with a gap wherever a song begins.
private struct Scrubber: View {
    let time: Double
    let duration: Double
    let marks: [Double]
    @Binding var dragTime: Double?
    /// What to say about a place in the set while it is pointed at.
    let label: (Double) -> String
    let seek: (Double) -> Void

    @State private var hoverX: Double?
    @Environment(\.isEnabled) private var isEnabled

    private let thickness = 4.0

    var body: some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            let shown = duration > 0 ? min(1, max(0, (dragTime ?? time) / duration)) : 0
            let active = hoverX != nil || dragTime != nil
            Canvas { context, size in
                let y = (size.height - thickness) / 2
                let inner = marks.filter { $0 > 0 && $0 < duration }.map { $0 / duration * size.width }
                let edges = [0] + inner + [size.width]
                let played = shown * size.width
                for (from, to) in zip(edges, edges.dropFirst()) {
                    // Songs that begin within a point or two of each other share a piece.
                    guard to - from >= 3 || to == size.width else { continue }
                    let piece = CGRect(x: from + 1, y: y, width: max(1, to - from - 2), height: thickness)
                    context.fill(Path(roundedRect: piece, cornerRadius: thickness / 2), with: .color(.primary.opacity(0.16)))
                    guard played > piece.minX else { continue }
                    let done = CGRect(x: piece.minX, y: y, width: min(piece.maxX, played) - piece.minX, height: thickness)
                    context.fill(Path(roundedRect: done, cornerRadius: thickness / 2), with: .color(.primary.opacity(0.75)))
                }
            }
            .overlay(alignment: .leading) {
                Circle()
                    .fill(.primary)
                    .frame(width: 11, height: 11)
                    .offset(x: shown * width - 5.5)
                    .opacity(active ? 1 : 0)
            }
            .overlay(alignment: .top) {
                if let x = dragTime.map({ $0 / max(duration, 1) * width }) ?? hoverX, duration > 0 {
                    Text(label(x / width * duration))
                        .lineLimit(1)
                        .foregroundStyle(.primary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
                        .overlay { RoundedRectangle(cornerRadius: 6).strokeBorder(.quaternary) }
                        .frame(maxWidth: min(width, 320))
                        .fixedSize()
                        // Above the pointer, but not out of the window at the ends.
                        .alignmentGuide(HorizontalAlignment.center) { size in
                            let centre = min(max(x, size.width / 2), width - size.width / 2)
                            return size.width / 2 + width / 2 - centre
                        }
                        .offset(y: -28)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { dragTime = place($0.location.x, in: width) }
                    .onEnded {
                        seek(place($0.location.x, in: width))
                        dragTime = nil
                    },
                isEnabled: isEnabled && duration > 0)
            .onContinuousHover { phase in
                switch phase {
                case .active(let point): hoverX = min(max(0, point.x), width)
                case .ended: hoverX = nil
                }
            }
        }
        .frame(height: 18)
        .accessibilityRepresentation {
            Slider(value: Binding(get: { time }, set: { seek($0) }), in: 0...max(duration, 1)) {
                Text("Position in the set")
            }
            .accessibilityValue(FileScanner.timestamp(time))
        }
    }

    private func place(_ x: Double, in width: Double) -> Double {
        guard width > 0 else { return 0 }
        return min(1, max(0, x / width)) * duration
    }
}
