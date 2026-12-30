// Writes a new version everywhere it is kept: the manifest of the extension, and the app and
// its Safari extension in the Xcode project. The Release workflow runs it.
//
//   node scripts/version.mjs 1.2.3
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// macOS and the updater compare builds, which have to be whole numbers that go up: 1.2.3 is 1002003.
export const buildOf = (version) => version.split('.').reduce((build, part) => build * 1000 + Number(part), 0).toString();

export const PLACES = [
  { file: 'webext/manifest.json', line: /^( {2}"version": ")([^"]*)(")/gm, times: 1 },
  { file: 'Tracklister/Tracklister.xcodeproj/project.xcproj', line: /^( +"MARKETING_VERSION": ")([^"]*)(")/gm, times: 2 },
  { file: 'Tracklister/Tracklister.xcodeproj/project.xcproj', line: /^( +"CURRENT_PROJECT_VERSION": ")([^"]*)(")/gm, times: 2, of: buildOf },
];

export function setVersion(text, version, { file, line, times, of = String }) {
  const found = text.match(line)?.length ?? 0;
  if (found !== times) throw new Error(`Expected ${times} version(s) in ${file}, found ${found}`);
  return text.replace(line, (_, before, old, after) => before + of(version) + after);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2] ?? '';
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    console.error(`Expected a version like 1.2.3, got: ${version}`);
    process.exit(1);
  }
  const texts = new Map();
  for (const place of PLACES) texts.set(place.file, setVersion(texts.get(place.file) ?? readFileSync(new URL(`../${place.file}`, import.meta.url), 'utf8'), version, place));
  for (const [file, text] of texts) writeFileSync(new URL(`../${file}`, import.meta.url), text);
}
