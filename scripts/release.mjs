// Runs semantic-release for the Release workflow and shows its result on the run's summary
// page. With --dry-run it only says what the next version would be. Sets the step output
// `next` to the version that was, or would be, released, and leaves it empty without one.
import { appendFileSync } from 'node:fs';
import semanticRelease from 'semantic-release';

const dryRun = process.argv.includes('--dry-run');
const append = (file, text) => (file ? appendFileSync(file, text) : process.stdout.write(text));
const summary = (lines) => append(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);

const result = await semanticRelease({ dryRun });
if (!result) {
  summary(['## Nothing to release', '', 'There are no `feat:`, `fix:` or `perf:` commits since the last release, so no version was made.']);
  process.exit(0);
}

const { lastRelease, nextRelease, commits } = result;
const releases = `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY ?? 'rafalenden/tracklister'}/releases/tag`;
summary([
  dryRun ? `## Rehearsal: the next release would be ${nextRelease.version}` : `## Released ${nextRelease.version}`,
  '',
  dryRun
    ? 'Nothing was tagged or released. The files are under "Artifacts" on this page, for a week.'
    : `[Download it from the release](${releases}/${nextRelease.gitTag}).`,
  '',
  `${commits.length} commit${commits.length === 1 ? '' : 's'} since ${lastRelease?.gitTag || 'the start'}.`,
  '',
  '### Release notes',
  '',
  // They start with a heading that names the version, which is said above.
  nextRelease.notes.replace(/^#{1,2} .*\n+/, '').replace(/^### /gm, '#### ').trim(),
]);
append(process.env.GITHUB_OUTPUT, `next=${nextRelease.version}\n`);
