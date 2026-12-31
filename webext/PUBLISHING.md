# The extension in Chrome and Firefox

Safari gets the extension with the app. The other browsers use the same files with a manifest of their own, which `npm run extensions` makes from `manifest.json`. It writes to `build/extensions`:

- `chrome` and `firefox`, to load while working on it
- `tracklister-chrome-<version>.zip` and `tracklister-firefox-<version>.zip`, to upload

## Trying it out

1. Run `npm run extensions`, and build and open the app. Each time it is opened, it tells every browser on this Mac where it is. Of several copies, the one opened last is used.
2. Load the extension:
   - **Chrome, Edge, Brave and others:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose `build/extensions/chrome`.
   - **Firefox:** open `about:debugging`, click **This Firefox**, then **Load Temporary Add-on**, and choose `build/extensions/firefox/manifest.json`. It is gone after a restart.

After a change, run `npm run extensions` again, reload the extension, and then the pages that are open.

The extension is only for people we give it to: it is listed in no store.

## How people get it

- **Safari:** it is in the app.
- **Chrome and those based on it:** it is in the app too, as the folder `Contents/Resources/Browser Extension/Tracklister for Chrome`, which `scripts/embed.mjs` puts there. In the app's list of browsers, **Install…** says what to do with it, and shows it in the Finder. It is loaded as an unpacked extension, which Chrome reads again at every start. The background script then loads the extension anew once, as Chrome would keep the old one (`finishUpdate` in `background.js`).
- **Firefox:** the app has the newest file that Mozilla had signed when it was built, and **Install…** says what to do with it. It has to be dropped onto `about:addons`: macOS does not hand such a file to Firefox, and on other pages Firefox blocks it.

A copy that was only built by Xcode has neither. `node scripts/embed.mjs <app>` puts them in, and the app has to be signed again after it.

The privacy policy still has to cover the extension: it gives the audio of the page to the app, and the app sends Shazam a fingerprint of it. The extension also sends the artist and title of songs that have no cover to Apple's iTunes search, to find one.

## Chrome Web Store

Not used so far. What it would take:

Reviewed like any other, as the rules are the same for private items.

1. Upload the zip as a new item, without publishing it.
2. The store now shows an id and, under **Package > View public key**, a key. Put the key in `CHROME_KEY` in `scripts/extensions.mjs`, and the id in `chromeExtension` in `Browsers.swift`. A test checks that they belong together.
3. Release the app with that id. Until people have it, the extension from the store cannot reach their app.
4. Fill in the listing, set **Visibility** to **Private** with the e-mail addresses of the people who get it, and submit it. That list is the same for all items of the account.

Once it is there, the app can also add it to Chrome by itself, so that people only have to confirm it there. For that it writes `{ "external_update_url": "https://clients2.google.com/service/update2/crx" }` to `~/Library/Application Support/Google/Chrome/External Extensions/<id>.json`, which then has to be in the entitlements. Google [describes this](https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions). It is not built yet, and does not work with a `.crx` file of our own: Chrome on the Mac keeps those turned off.

Edge, Brave, Arc and Vivaldi can install it from the store too. On the Mac, Brave and Opera look for the app in Chrome's folder, so the app writes its file there for them too.

| Field | Answer |
|---|---|
| Single purpose | Shows the tracklist of a DJ set on its SoundCloud, YouTube or Mixcloud page |
| `nativeMessaging` | The Tracklister app for Mac recognises the songs. The extension sends it the audio of the page and gets the names back. It also tells the app that it is on, which lists the browsers that have it |
| `storage`, `unlimitedStorage` | Keeps finished tracklists and settings on the computer. A list can take over 100 KB |
| `soundcloud.com`, `www.youtube.com`, `www.mixcloud.com` | The only pages it works on: it finds the audio of the set there and shows the list |
| Remote code | No |
| Data | Website content: the audio, given to the app, and a fingerprint of it, sent to Apple's Shazam. For songs without a cover, artist and title are sent to Apple's iTunes search. Not sold, and used for nothing else |
| Test instructions | Needs a Mac. Where to get the app, to open it once from the Applications folder, and a set to open |

It also needs a screenshot of 1280 × 800 and the address of the privacy policy.

## Firefox

The Release workflow has Mozilla sign it for our own distribution, see `scripts/firefox.mjs`. The file is in the GitHub release and is not listed anywhere, but Mozilla may review it at any time. The id stays `tracklister@enden.com`, and the scripts are as we wrote them, so no separate source code is needed. Once a day Firefox looks for a new version in [updates.json](https://github.com/rafalenden/tracklister/releases/latest/download/updates.json) and installs it.

The manifest already declares what leaves the browser (`websiteContent`), as Mozilla counts what an app is given. It needs Firefox 140, the first version that asks the user about that.

## Every release

The Release workflow raises the version, see [RELEASING.md](../RELEASING.md). To get the zips for the stores with it, run `git pull` and `npm run extensions` after a release. If the extension needs something that older apps do not do, raise `version` in `ExtensionMessages.swift` as well and send it with those messages, so that older apps ask to be updated.
