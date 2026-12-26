import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import '../webext/tempo.js';

const { dance, other, danceWords, otherWords, tolerance } = globalThis.tracklisterTempo;
const range = ([low, high]) => {
  if (!(low > 0 && high === 2 * low)) throw new Error('Tempo ranges must cover one doubling');
  return `${low}.0..<${high}.0`;
};

export const swift = `// Generated from webext/tempo.js by npm run tempo.
extension BeatTempo {
    nonisolated static let danceRange = ${range(dance)}
    nonisolated static let otherRange = ${range(other)}
    nonisolated static let danceWords = ${JSON.stringify(danceWords)}
    nonisolated static let otherWords = ${JSON.stringify(otherWords)}
    nonisolated static let tolerance = ${tolerance}
}
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../Tracklister/Shared/TempoRules.swift', import.meta.url), swift);
}
