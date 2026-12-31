// semantic-release, run by the Release workflow (.github/workflows/release.yml).
//
// It reads the commits since the last `v*` tag and picks the next version:
//   fix: / perf:        -> patch
//   feat:               -> minor
//   BREAKING CHANGE     -> major
// Other types (chore, docs, test, ci, refactor...) do not cause a release.
//
// The preset (conventional-changelog-conventionalcommits) stays on version 9 for as long as
// the notes generator uses conventional-changelog-writer 8, which version 10 does not take.

import { prepare, updateKey } from './scripts/downloads.mjs';

// What was reverted before it was released is no news. Found by the number of the commit, as
// the title of a revert lacks the type: `revert: show ...` takes back `feat: show ...`.
const parserOpts = { revertPattern: /This reverts commit (\w+)/, revertCorrespondence: ['hash'] };

export default {
  branches: ['main'],
  tagFormat: 'v${version}',
  plugins: [
    ['@semantic-release/commit-analyzer', { parserOpts }],
    [
      '@semantic-release/release-notes-generator',
      {
        preset: 'conventionalcommits',
        parserOpts,
        presetConfig: {
          types: [
            { type: 'feat', section: 'Features' },
            { type: 'fix', section: 'Bug Fixes' },
            { type: 'perf', section: 'Performance Improvements' },
            { type: 'revert', section: 'Reverts' },
          ],
        },
      },
    ],
    // Builds, signs and notarises with the new version. If that fails, nothing is tagged.
    ['@semantic-release/exec', { prepareCmd: 'node scripts/version.mjs ${nextRelease.version} && bash scripts/package.sh' }],
    // What the app and Firefox look at for a new version. The key is checked at the start, also in
    // a rehearsal: without it, nobody's app would find or accept this version.
    { verifyConditions: () => void updateKey(), prepare: (_, { nextRelease }) => prepare(nextRelease) },
    [
      '@semantic-release/git',
      {
        assets: ['webext/manifest.json', 'Tracklister/Tracklister.xcodeproj/project.xcproj'],
        message: 'chore(release): ${nextRelease.version} [skip ci]',
      },
    ],
    [
      '@semantic-release/github',
      {
        assets: [
          { path: 'build/release/Tracklister.zip', label: 'Tracklister for Mac, with the extensions for all browsers' },
          { path: 'build/release/appcast.xml', label: 'For updates of the app' },
          { path: 'build/release/updates.json', label: 'For updates in Firefox' },
        ],
        successComment: false,
        failComment: false,
        releasedLabels: false,
      },
    ],
  ],
};
