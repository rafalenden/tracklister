// Writes a new version everywhere it is kept: the manifest of the extension, and the app and
// its Safari extension in the Xcode project. The Release workflow runs it.
//
//   node scripts/version.mjs 1.2.3
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PLACES = [
  { file: 'webext/manifest.json', line: /^( {2}"version": ")([^"]*)(")/gm, times: 1 },
  { file: 'Tracklister/Tracklister.xcodeproj/project.xcproj', line: /^( +"MARKETING_VERSION": ")([^"]*)(")/gm, times: 2 },
];

export function setVersion(text, version, { file, line, times }) {
  const found = text.match(line)?.length ?? 0;
  if (found !== times) throw new Error(`Expected ${times} version(s) in ${file}, found ${found}`);
  return text.replace(line, `$1${version}$3`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2] ?? '';
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    console.error(`Expected a version like 1.2.3, got: ${version}`);
    process.exit(1);
  }
  const files = PLACES.map((place) => {
    const url = new URL(`../${place.file}`, import.meta.url);
    return [url, setVersion(readFileSync(url, 'utf8'), version, place)];
  });
  for (const [url, text] of files) writeFileSync(url, text);
}
