//
//  MediaKeys.swift
//  Tracklister
//
//  The keyboard's media keys, and what the Mac shows as playing in Control
//  Centre: the system sends the keys to the app that says it is playing.
//

import MediaPlayer

extension ScanModel {

    /// Has the media keys do what the buttons of the player do.
    func connectMediaKeys() {
        let commands = MPRemoteCommandCenter.shared()
        // The answer is wanted at once, on whatever thread the key came in.
        func on(_ command: MPRemoteCommand, _ action: @escaping @MainActor (ScanModel, MPRemoteCommandEvent) -> Void) {
            command.isEnabled = true
            command.addTarget { [weak self] event in
                Task { @MainActor in
                    if let self { action(self, event) }
                }
                return .success
            }
        }
        on(commands.playCommand) { model, _ in model.player.play() }
        on(commands.pauseCommand) { model, _ in model.player.pause() }
        on(commands.togglePlayPauseCommand) { model, _ in model.player.toggle() }
        on(commands.nextTrackCommand) { model, _ in model.skip(1) }
        on(commands.previousTrackCommand) { model, _ in model.skip(-1) }
        on(commands.changePlaybackPositionCommand) { model, event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return }
            model.player.seek(to: event.positionTime)
        }
    }

    /// Tells the system what plays and where it is. Not needed as the time
    /// moves on by itself: the system counts on from the last place it was told.
    func publishNowPlaying() {
        let center = MPNowPlayingInfoCenter.default()
        guard let fileName, player.canPlay else {
            center.nowPlayingInfo = nil
            center.playbackState = .stopped
            return
        }
        let track = tracks.first { $0.id == playingID }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: track.map { $0.title.isEmpty ? "Unknown title" : $0.title } ?? fileName,
            MPMediaItemPropertyPlaybackDuration: player.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: player.time,
            MPNowPlayingInfoPropertyPlaybackRate: player.isPlaying ? 1.0 : 0.0,
        ]
        if let track {
            info[MPMediaItemPropertyArtist] = track.artist
            info[MPMediaItemPropertyAlbumTitle] = fileName
        }
        center.nowPlayingInfo = info
        center.playbackState = player.isPlaying ? .playing : .paused
    }
}
