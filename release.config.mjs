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
export default {
  branches: ['main'],
  tagFormat: 'v${version}',
  plugins: [
    '@semantic-release/commit-analyzer',
    [
      '@semantic-release/release-notes-generator',
      {
        preset: 'conventionalcommits',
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
          { path: 'build/release/Tracklister-[0-9]*.zip', label: 'Tracklister for Mac, with the Safari extension' },
          { path: 'build/release/Tracklister-for-Chrome-*.zip', label: 'Extension for Chrome, Edge and Brave' },
        ],
        successComment: false,
        failComment: false,
        releasedLabels: false,
      },
    ],
  ],
};
