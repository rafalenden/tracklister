//
//  BeatTempo.swift
//  Shared by the app and the Safari extension.
//
//  Shazam does not say what tempo a song has, so it is measured: the moments
//  where the sound gets louder are compared with themselves a number of beats
//  later, and the tempo at which they line up best wins.
//

import Accelerate
import Foundation

nonisolated enum BeatTempo {

    /// Tempos that can be told apart by listening, in beats per minute. A beat
    /// lines up with itself at half its tempo just as well, so this spans one
    /// doubling; which half a song is said to have goes by its style.
    private static let heard = 65.0..<130.0

    /// Where DJs count dance music: drum and bass at 174, not at 87.
    static let danceRange = 95.0..<190.0
    /// Where other music is counted: hip-hop at 90, not at 180.
    static let otherRange = 80.0..<160.0

    /// Styles counted the way dance music is, and those that are not even
    /// when Shazam files them under dance or electronic as well.
    private static let danceWords = [
        "dance", "electro", "house", "techno", "trance", "drum", "jungle", "break", "garage", "hardcore", "dubstep", "bass",
    ]
    private static let otherWords = ["hip-hop", "hip hop", "rap", "r&b", "reggae", "dancehall", "downtempo", "ambient", "lounge", "chill"]

    /// How well the beats have to line up (1 is perfectly) to count as a beat.
    private static let threshold = 0.1
    private static let framesPerSecond = 100.0
    private static let fftSize = 1024
    /// Edges of the frequency bands, in Hz. Kicks, snares and hats each get a
    /// say, however loud the rest is.
    private static let bandEdges = [30.0, 60, 120, 200, 300, 450, 700, 1000, 1500, 2200, 3200, 4700, 7000, 10_000, 15_000]

    /// Beats per minute of mono audio, or nil when no steady beat is heard.
    /// Whether it is this or half of it cannot be heard: see `range(genres:)`.
    static func measure(_ samples: [Float], sampleRate: Double) -> Double? {
        let onsets = onsets(samples, sampleRate: sampleRate)
        let longest = min(Int(8.2 * framesPerSecond), onsets.count * 3 / 4)
        guard longest > Int(2.5 * framesPerSecond) else { return nil }

        // How much the onsets resemble themselves a number of frames later.
        var likeness = [Double](repeating: 0, count: longest + 1)
        onsets.withUnsafeBufferPointer { all in
            for lag in 0...longest {
                var sum: Float = 0
                let count = all.count - lag
                vDSP_dotpr(all.baseAddress!, 1, all.baseAddress! + lag, 1, &sum, vDSP_Length(count))
                likeness[lag] = Double(sum) / Double(count)
            }
        }
        guard likeness[0] > 1e-9 else { return nil }

        // Average likeness after 1, 2, 3... beats, as far as `beats` or the audio goes.
        func score(_ bpm: Double, beats: Int) -> Double {
            let period = 60 * framesPerSecond / bpm
            var sum = 0.0, count = 0.0
            for beat in 1...beats {
                let lag = Double(beat) * period
                let frame = Int(lag)
                guard frame < longest else { break }
                let part = lag - Double(frame)
                sum += likeness[frame] * (1 - part) + likeness[frame + 1] * part
                count += 1
            }
            return count > 0 ? sum / count / likeness[0] : 0
        }

        // Other tempos line up with some of the beats too: two thirds of the
        // real one with every third beat, for instance. Only the real one also
        // lines up at every second beat and halfway between beats, so all
        // three count.
        func fit(_ bpm: Double) -> Double {
            score(bpm / 2, beats: 8) + score(bpm, beats: 8) + score(bpm * 2, beats: 8)
        }
        let rough = stride(from: heard.lowerBound, to: heard.upperBound, by: 0.25).max { fit($0) < fit($1) }!
        guard score(rough, beats: 8) >= threshold else { return nil }

        // Looking further ahead then makes it precise.
        let tempo = fold(rough, into: danceRange)
        return stride(from: tempo * 0.985, through: tempo * 1.015, by: 0.02)
            .max { score($0, beats: 32) < score($1, beats: 32) }!
    }

    /// The range a song's tempo is given in. Half and double a tempo fit the
    /// same beat, and which of them a song is said to have is a habit that
    /// goes with its style. Nothing known about it counts as dance music,
    /// which is what DJ sets mostly are.
    static func range(genres: [String]) -> Range<Double> {
        let names = genres.map { $0.lowercased() }
        func has(_ words: [String]) -> Bool {
            names.contains { name in words.contains { name.contains($0) } }
        }
        return names.isEmpty || (has(danceWords) && !has(otherWords)) ? danceRange : otherRange
    }

    /// Half or double `tempo`, as often as it takes to be within `range`.
    static func fold(_ tempo: Double, into range: Range<Double>) -> Double {
        guard tempo.isFinite, tempo > 0, range.lowerBound > 0, range.upperBound >= range.lowerBound * 2 else { return tempo }
        var tempo = tempo
        while tempo < range.lowerBound { tempo *= 2 }
        while tempo >= range.upperBound { tempo /= 2 }
        return tempo
    }

    /// How much louder the sound gets, 100 times a second.
    private static func onsets(_ samples: [Float], sampleRate: Double) -> [Float] {
        let hop = sampleRate / framesPerSecond
        let frames = Int(Double(samples.count - fftSize) / hop)
        let half = fftSize / 2
        guard frames > 10, let fft = vDSP.FFT(log2n: vDSP_Length(log2(Double(fftSize))), radix: .radix2, ofType: DSPSplitComplex.self)
        else { return [] }
        let window = vDSP.window(ofType: Float.self, usingSequence: .hanningDenormalized, count: fftSize, isHalfWindow: false)
        let bins = bandEdges.map { min(half, max(1, Int(($0 * Double(fftSize) / sampleRate).rounded()))) }
        let bands = zip(bins, bins.dropFirst()).filter { $0 < $1 }

        var real = [Float](repeating: 0, count: half), imaginary = real, power = real
        var windowed = [Float](repeating: 0, count: fftSize)
        var levels = [[Float]](repeating: [], count: bands.count)
        for frame in 0..<frames {
            let start = Int(Double(frame) * hop)
            vDSP.multiply(samples[start..<start + fftSize], window, result: &windowed)
            real.withUnsafeMutableBufferPointer { real in
                imaginary.withUnsafeMutableBufferPointer { imaginary in
                    var split = DSPSplitComplex(realp: real.baseAddress!, imagp: imaginary.baseAddress!)
                    windowed.withUnsafeBytes {
                        vDSP_ctoz($0.bindMemory(to: DSPComplex.self).baseAddress!, 2, &split, 1, vDSP_Length(half))
                    }
                    fft.forward(input: split, output: &split)
                    vDSP.squareMagnitudes(split, result: &power)
                }
            }
            for (index, band) in bands.enumerated() {
                levels[index].append(vDSP.mean(power[band.0..<band.1]))
            }
        }

        var result = [Float](repeating: 0, count: frames)
        for level in levels {
            // Relative to the band's own loudness, so that near silence does not count.
            let floor = vDSP.mean(level) * 0.01 + 1e-9
            let loudness = level.map { log(1 + $0 / floor) }
            // Two frames apart, because an onset takes longer than one.
            for frame in 2..<frames { result[frame] += max(0, loudness[frame] - loudness[frame - 2]) }
        }
        // Only what stands out from the half second around it.
        let reach = Int(framesPerSecond / 4)
        var sums: [Float] = [0]
        for value in result { sums.append(sums.last! + value) }
        return result.indices.map { frame in
            let from = max(0, frame - reach), to = min(frames, frame + reach + 1)
            return max(0, result[frame] - (sums[to] - sums[from]) / Float(to - from))
        }.centred()
    }

    /// The tempo most samples agree on, within 2%. Single ones can be off,
    /// during a transition for instance. Half and double count as the same
    /// tempo here, and the answer is the one most samples were measured at.
    static func agreed(_ tempos: [Double]) -> Double? {
        let tempos = tempos.filter { $0 > 0 }
        let groups = tempos.map { tempo -> (count: Int, unchanged: Int, tempos: [Double]) in
            // Every sample at the doubling nearest to this one.
            let near = tempos.map { (measured: $0, moved: $0 / pow(2, log2($0 / tempo).rounded())) }
                .filter { abs($0.moved / tempo - 1) <= 0.02 }
            return (near.count, near.filter { $0.measured == $0.moved }.count, near.map(\.moved))
        }
        guard let group = groups.max(by: { ($0.count, $0.unchanged) < ($1.count, $1.unchanged) }) else { return nil }
        return median(group.tempos)
    }

    static func median(_ values: [Double]) -> Double? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted(), middle = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
    }
}

private extension Array where Element == Float {
    /// Shifted to an average of zero, so that unrelated onsets score zero.
    nonisolated func centred() -> [Float] {
        isEmpty ? [] : vDSP.add(-vDSP.mean(self), self)
    }
}
