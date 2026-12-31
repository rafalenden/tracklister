//
//  SetPlayer.swift
//  Tracklister
//
//  Plays the file that is being scanned, so its songs can be jumped to.
//

import AVFoundation
import Observation

@Observable
final class SetPlayer {
    private(set) var isPlaying = false {
        didSet { if isPlaying != oldValue { onChange?() } }
    }
    /// Where the player is in the file, in seconds.
    private(set) var time = 0.0
    /// Length of the file in seconds; 0 until it is known, or if it cannot be played.
    private(set) var duration = 0.0
    /// Played or moved at least once, so there is a place in the set to show.
    private(set) var isEngaged = false

    var canPlay: Bool { duration > 0 }

    /// Runs whenever `time` has changed.
    @ObservationIgnored var onTime: (() -> Void)?
    /// Runs when it starts or stops, has jumped, or has another file.
    @ObservationIgnored var onChange: (() -> Void)?

    @ObservationIgnored private var player: AVPlayer?
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var endObserver: NSObjectProtocol?
    /// Where a jump that has not landed yet is going. Until it has, the player
    /// still reports the old place.
    @ObservationIgnored private var seekTarget: Double?

    /// Takes the asset that the scanner reads, so that both count time alike.
    func load(_ file: AVURLAsset) {
        unload()
        let item = AVPlayerItem(asset: file)
        let player = AVPlayer(playerItem: item)
        self.player = player

        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(value: 1, timescale: 4), queue: .main
        ) { [weak self] time in
            MainActor.assumeIsolated { self?.tick(time.seconds) }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.isPlaying = false }
        }
        Task {
            let seconds = (try? await item.asset.load(.duration).seconds) ?? 0
            let playable = (try? await item.asset.load(.isPlayable)) ?? false
            // Another file may have been opened in the meantime.
            guard self.player === player, playable, seconds.isFinite else { return }
            duration = max(0, seconds)
            onChange?()
        }
    }

    func unload() {
        if let timeObserver { player?.removeTimeObserver(timeObserver) }
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        player?.pause()
        player = nil
        timeObserver = nil
        endObserver = nil
        seekTarget = nil
        isPlaying = false
        isEngaged = false
        time = 0
        duration = 0
        onChange?()
    }

    func play() {
        guard let player, canPlay else { return }
        // At the end, it starts over.
        if time >= duration - 0.5 { seek(to: 0) }
        isEngaged = true
        player.play()
        isPlaying = true
    }

    func pause() {
        player?.pause()
        isPlaying = false
    }

    func toggle() {
        if isPlaying { pause() } else { play() }
    }

    /// Jumps to `seconds`, and starts playing there if `play` is set.
    func seek(to seconds: Double, play: Bool = false) {
        guard let player, canPlay else { return }
        let target = min(max(0, seconds), duration)
        isEngaged = true
        seekTarget = target
        // Shown at once, not only when the player has got there.
        setTime(target)
        player.seek(
            to: CMTime(seconds: target, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                // A newer jump may be under way.
                if self?.seekTarget == target { self?.seekTarget = nil }
            }
        }
        if play { self.play() }
        onChange?()
    }

    /// Moves `seconds` on from where it is, or back.
    func skip(by seconds: Double) {
        seek(to: time + seconds, play: isPlaying)
    }

    private func tick(_ seconds: Double) {
        guard let player else { return }
        let playing = player.rate != 0
        if playing != isPlaying { isPlaying = playing }
        if seekTarget == nil, seconds.isFinite { setTime(seconds) }
    }

    private func setTime(_ seconds: Double) {
        guard seconds != time else { return }
        time = seconds
        onTime?()
    }
}
