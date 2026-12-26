//
//  AudioReading.swift
//  Shared by the app and the browser extensions.
//
//  Decodes slices of audio, from a file or from a piece of a stream.
//

import AVFoundation
import Foundation

/// Where audio is read. `AVAssetReader` blocks its thread while other threads
/// do the work, so several at once on Swift's own few threads can wait for each
/// other forever.
nonisolated enum AudioReading {

    /// All audio is analysed at this rate.
    static let sampleRate = 44_100.0
    /// Seconds of audio that anything can be said about.
    static let shortest = 3.0

    private static let queue: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "Audio reading"
        queue.maxConcurrentOperationCount = 3
        queue.qualityOfService = .userInitiated
        return queue
    }()

    static func run<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.addOperation { continuation.resume(with: Result(catching: work)) }
        }
    }

    /// Decodes up to `duration` seconds of a track as mono PCM.
    ///
    /// In a file, `start` is where to begin. A piece of a stream still has the
    /// times of the whole stream, so there it is read from its first sample on
    /// and `skip` seconds of that are left out.
    static func samples(
        of track: AVAssetTrack, in asset: AVAsset, from start: Double? = nil, skip: Double = 0, duration: Double
    ) async throws -> [Float] {
        try await run {
            let reader = try AVAssetReader(asset: asset)
            if let start {
                reader.timeRange = CMTimeRange(
                    start: CMTime(seconds: start, preferredTimescale: CMTimeScale(sampleRate)),
                    duration: CMTime(seconds: duration, preferredTimescale: CMTimeScale(sampleRate)))
            }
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
            guard reader.canAdd(output) else { throw ScanError(message: "This audio format cannot be decoded.") }
            reader.add(output)
            guard reader.startReading() else {
                throw ScanError(message: "Decoding failed: \(ScanError.describe(reader.error))")
            }

            let skipped = Int(skip * sampleRate)
            let wanted = skipped + Int(duration * sampleRate)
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

            let available = min(samples.count, wanted) - skipped
            guard available >= Int(shortest * sampleRate) else {
                throw ScanError(message: "Not enough audio could be decoded (\(max(0, available)) frames). \(ScanError.describe(reader.error))")
            }
            return Array(samples[skipped..<skipped + available])
        }
    }
}
