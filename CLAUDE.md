# Tracklister

## Commit messages

Write every commit message as a [Conventional Commit](https://www.conventionalcommits.org/): `type(scope): subject`. The Release workflow makes the version and the release notes out of them (see [RELEASING.md](RELEASING.md)), and a hook refuses anything else.

- `feat:` for something new for users (minor release), `fix:` or `perf:` for a correction that they notice (patch release).
- `chore:`, `docs:`, `test:`, `ci:`, `refactor:`, `style:`, `build:` for everything that should not cause a release.
- The subjects of `feat`, `fix` and `perf` are the release notes, so write them for users.

Never change the version by hand: it is in `webext/manifest.json` and in the Xcode project, and the Release workflow raises it.

## Tests

Before committing a change to Swift code, run `npm test`, which runs the tests of the extension and of the app. GitHub tests the app after a push too, but often has no Mac free for it.
