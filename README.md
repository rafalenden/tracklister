<img src="webext/images/icon-256.png" alt="" width="96" height="96">

# Tracklister

Finds out what was played in a DJ set. Open a set on [SoundCloud](https://soundcloud.com), [YouTube](https://www.youtube.com) or [Mixcloud](https://www.mixcloud.com), and its tracklist appears on the page, made with Shazam and without playing the set. For recordings on your Mac there is an app that does the same with a file.

![A Boiler Room set on SoundCloud with its tracklist over the cover: 17 songs with their covers and tempos, links to music services on one of them, and a glowing line over the waveform that shows how the tempo rises](docs/soundcloud.webp)

> **Disclaimer**: Tracklister is an independent project. It is not affiliated with, endorsed by, or connected to SoundCloud, YouTube, Mixcloud, Shazam or Apple.

## Features

- **Tracklist of the whole set** – starts by itself when you open a set. It listens to a slice every 30 seconds, and songs appear as they are found. An hour of music takes about two minutes
- **Made for mixes** – DJs rarely play a song at its original speed, so slices that Shazam does not know are tried again at other tempos. Songs that remain uncertain are dimmed
- **Jump to a song** – click one to play the set from there. The song that plays is marked in the list
- **BPM of every song, and of the set** – a line over the waveform shows where the DJ gets faster or slower. Point at it to see the BPM
- **Take a song elsewhere** – point at one for links to Apple Music, Shazam, Spotify, YouTube, Bandcamp, Beatport, SoundCloud and Tidal, more services and [links of your own](#links-of-your-own) in the settings, or to copy its name
- **Copy the tracklist** – as text with timestamps, one line per song, ready for a comment or a description
- **Live streams** – on YouTube, songs are listed as they play
- **Saved lists** – a set that was scanned before shows its list at once

On SoundCloud and Mixcloud, anything under 10 minutes is probably a single song and is only scanned when you ask. A single song on SoundCloud shows its cover: click the corner to turn it over to the tracklist. On YouTube, the list is there on videos that look like a set, by their title, their channel or the songs in them.

### On YouTube

The list is next to the video. YouTube shows no waveform, so Tracklister draws one in place of the player's progress bar.

![The same set on YouTube, with the tracklist next to the video and a waveform with the BPM line in the player. The pointer is at 42:39, where the set is at 150 BPM](docs/youtube.webp)

### On Mixcloud

The list is over the cover, as on SoundCloud. Point at it to open it, or click its corner to turn it over and see the cover.

![A Mixcloud show with the tracklist over its cover and the BPM line over its waveform. The line rises, drops and climbs again, to 146.5 BPM where the pointer is](docs/mixcloud.webp)

### Settings

<img src="docs/settings.webp" alt="The settings: the BPM line and its color, the music services, and whether to copy uncertain songs" width="230" align="right">

The gear in the list opens them:

- **BPM line** – turn it off, or pick another color for the site you are on
- **Services** – choose which ones a song has links to, drag them into your order, and add links of your own
- **Copy tracklist** – leave out the uncertain songs

<br clear="right">

#### Links of your own

A song can have a link to any website or app that can be searched through an address. Click **Add a link** below the services, and enter a name and the address, with a placeholder where the song goes:

| Placeholder | Becomes |
| --- | --- |
| `{query}` | The artist and the title |
| `{artist}` | The artist |
| `{title}` | The title |

For example, `https://hardwax.com/?find={query}` searches Hard Wax, and `spotify:search:{query}` searches in the Spotify app instead of on its website. Without a placeholder, as in `myapp://open`, a click copies the artist and title too, ready to paste into the app's search.

On a song, the link shows as the first letter of its name.

### The Mac app

Drop an audio or video file onto the window to get its tracklist, and play the set meanwhile.

<p><picture>
  <source srcset="docs/app-dark.webp" media="(prefers-color-scheme: dark)">
  <img src="docs/app-light.webp" alt="The Mac app with the tracklist of a recording, every song with its tempo and start time. The song that plays is marked, and the player is at the bottom">
</picture></p>

| Key | Action |
| --- | --- |
| <kbd>Space</kbd> | Play/pause |
| <kbd>↑</kbd> <kbd>↓</kbd> | Previous/next song |
| <kbd>←</kbd> <kbd>→</kbd> | 10 seconds back/forward |
| <kbd>⌘</kbd> <kbd>O</kbd> | Open a file |
| <kbd>⇧</kbd> <kbd>⌘</kbd> <kbd>C</kbd> | Copy the tracklist |

The keyboard's media keys work too.

## Installation

You need a Mac with macOS 14 or later, also for the extension: the app is what recognises the songs.

1. Download [Tracklister.zip](https://github.com/rafalenden/tracklister/releases/latest/download/Tracklister.zip), or [build the app](#development) yourself.
2. Move Tracklister to your Applications folder and open it once. It connects itself with the browsers on your Mac.
3. Add the extension to your browser:
   - **Safari 18.4 or later** – it comes with the app. Turn it on in Safari > Settings > Extensions, and allow it on the three sites. If it is not in that list, Safari is probably older, as on many Macs with macOS 14. You can update Safari without macOS: open System Settings > General > Software Update and look under **More info…**.
   - **Chrome, Edge, Brave, Arc, Vivaldi, Opera, and Firefox 140 or later** – the extension is in the app. Click **Install…** next to the browser in the app's list, which shows the steps.
4. Reload the pages that were open already.

## Privacy

- The extension gives the audio of the set to the app on your Mac. The app sends fingerprints of it to Apple's Shazam, never the recording itself.
- For songs without a cover, the artist and title are sent to Apple's iTunes search to find one.
- The music services learn of a song only when you click its link.
- Tracklists and settings are kept in your browser. There is no account and no tracking.

## Development

You need Xcode 27 and Node.js 22.14 or later.

```bash
npm install          # also sets up the hook that checks commit messages
npm run extensions   # the extension for Chrome and Firefox, in build/extensions
```

Open `Tracklister/Tracklister.xcodeproj` in Xcode to build and run the app with the Safari extension. With an Apple account other than ours, choose your own team under Signing & Capabilities.

| Folder | What is in it |
| --- | --- |
| `webext` | The extension, the same files for all browsers. [`content.js`](webext/content.js) says which part does what |
| `Tracklister/Tracklister` | The Mac app, which also answers Chrome and Firefox |
| `Tracklister/Tracklister Extension` | What answers Safari |
| `Tracklister/Shared` | Shazam and the tempo, for both |
| `scripts` | Building the extensions and the releases |
| `tests` | Tests of the extension and of the app |

### Tests

```bash
npm test             # everything
npm run test:js      # only the extension
npm run test:swift   # only the app
```

They need neither the internet nor a browser. GitHub runs them after a push as well.

### Releases

The version and the release notes come from the commit messages, which follow [Conventional Commits](https://www.conventionalcommits.org/). [RELEASING.md](RELEASING.md) says how to make a release, and [webext/PUBLISHING.md](webext/PUBLISHING.md) what the browsers' stores need.

## License

You may read the source code and use Tracklister for free, also for paid work as a DJ. You may not distribute it, change it, or make something new out of it. The terms are in [LICENSE.md](LICENSE.md): the [PolyForm Strict License 1.0.0](https://polyformproject.org/licenses/strict/1.0.0), with a permission for commercial use of the released app and extensions.
