# Releasing

Open [Actions > Release](https://github.com/rafalenden/tracklister/actions/workflows/release.yml), click **Run workflow**, and confirm. The [workflow](.github/workflows/release.yml) then:

1. runs all tests;
2. lets [semantic-release](https://semantic-release.gitbook.io/) read the commits since the last `v*` tag and pick the next version;
3. writes that version into the manifest and the Xcode project, builds the app, signs it and has Apple notarise it;
4. commits the version, tags it and makes a [GitHub release](https://github.com/rafalenden/tracklister/releases) with release notes, the app, and what installed copies look at for updates;
5. has Mozilla sign the extension for Firefox, without listing it, and adds that file to the release;
6. tells copies up to 0.8.0 of it, which still look for updates on GitHub Pages.

If one of the first four fails, nothing is tagged or released, and the workflow can be run again. If only one of the last two fails, use **Re-run failed jobs**: it goes on where it was. Mozilla usually takes minutes, but can take a day.

GitHub often has no Mac free, and gives up after 15 minutes. The run then starts again by itself, up to 20 times, which is some five hours. To stop that, cancel the run while it waits. What gets released is `main` as it is when a Mac is there.

Without a `feat:`, `fix:` or `perf:` commit since the last release it ends with "Nothing to release". Run `git pull` afterwards, as the version is committed on GitHub.

**Only rehearse** does the same without the last three steps, and checks Mozilla's key. The run's summary page shows the version and the release notes, and has the files for a week. It is also the way to check the secrets.

| File | For |
| --- | --- |
| `Tracklister.zip` | Everyone: the app for Mac, with the extensions for all browsers in it |
| `Tracklister-for-Firefox.xpi` | Firefox 140 or newer. The next release has it inside the app |
| `appcast.xml`, `updates.json` | What the app and Firefox look at for a new version, see `scripts/downloads.mjs` |

The names have no version in them, so that `https://github.com/rafalenden/tracklister/releases/latest/download/<file>` always gives out the newest one. [enden.com/download/tracklister](https://enden.com/download/tracklister) leads to the app there (`public/_redirects` in the project of enden.com). The stores are separate, see [webext/PUBLISHING.md](webext/PUBLISHING.md).

## Updates

The app updates itself with [Sparkle](https://sparkle-project.org), together with the extensions in it. It looks for a new version whenever it is started, and once a day while it stays open. For those who only use the extension, the panel on the page tells of a new version too, and opens the app for it (`UpdateNotice.swift`). Safari takes the new one at once, and Chrome and those based on it at their next start, as they load it from the folder in the app. Firefox updates its extension itself. Copies that are installed keep looking at the newest release, so the repository has to stay public and keep its name, and the files theirs.

Copies up to 0.8.0 look on GitHub Pages instead. The workflow [Old address for updates](.github/workflows/downloads.yml) leads them to the release. Once they all have a newer version, turn GitHub Pages off, and remove that workflow and its job in `release.yml`.

Sparkle only accepts files that are signed with our key, whose public half is `SUPublicEDKey` in the app's `Info.plist`. A build for the Mac App Store has to go without Sparkle.

## Commit messages

The version comes from the commit messages, which follow [Conventional Commits](https://www.conventionalcommits.org/):

| Commit | Release |
| --- | --- |
| `fix: ...`, `perf: ...` | patch (0.2.0 → 0.2.1) |
| `feat: ...` | minor (0.2.0 → 0.3.0) |
| a `BREAKING CHANGE:` footer, or `feat!: ...` | major (0.2.0 → 1.0.0) |
| `chore:`, `docs:`, `test:`, `ci:`, `refactor:`, `style:`, `build:` | none |

A hook refuses other messages. `npm install` sets it up, once for every copy of the repository, unless the shell sets `HUSKY=0`. GitHub checks them too, after a push. The subjects of `feat`, `fix` and `perf` are the release notes.

## One-time setup

The workflow needs these [secrets](https://github.com/rafalenden/tracklister/settings/secrets/actions):

| Secret | What it is |
| --- | --- |
| `DEVELOPER_ID_CERTIFICATE` | The certificate "Developer ID Application: EndCode Ltd" with its key, as a `.p12` file in base64. In Keychain Access: login > My Certificates, right-click it, Export |
| `DEVELOPER_ID_CERTIFICATE_PASSWORD` | The password given to that file |
| `APP_STORE_CONNECT_KEY` | The contents of the `.p8` file of a team key from [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api) (Users and Access > Integrations), with the role Developer or higher |
| `APP_STORE_CONNECT_KEY_ID` | The ID of that key |
| `APP_STORE_CONNECT_ISSUER_ID` | The issuer ID above the list of keys |
| `FIREFOX_JWT_ISSUER`, `FIREFOX_JWT_SECRET` | The key and the secret from [Mozilla](https://addons.mozilla.org/developers/addon/api/key/). Making new ones there turns off the old ones, which AMP for Bandcamp uses too. Without these two, a release has no file for Firefox |
| `SPARKLE_PRIVATE_KEY` | The key for updates of the app, made once with Sparkle's `generate_keys` and exported with `generate_keys -x <file>`. Keep a copy: without it, nobody's app accepts another update |

The certificate is valid until 25 January 2028. The two files in `Tracklister/Profiles` tie the app to it, and are in every copy of the app anyway. With a new certificate, or when the app gets another capability from Apple, they need to be replaced: archive the app in Xcode, choose Distribute App > Direct Distribution, and take `Contents/embedded.provisionprofile` out of the app and out of the extension in `Contents/PlugIns`.

`npm run package -- --skip-notary` builds the app on your own Mac too, as `Tracklister-test.zip`, as Apple has not notarised it.
