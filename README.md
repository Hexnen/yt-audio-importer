# Moinen's YouTube Audio Importer

[![Foundry VTT v13-v14](https://img.shields.io/badge/Foundry_VTT-v13--v14-f06a2f)](https://foundryvtt.com)
[![Latest release](https://img.shields.io/github/v/release/Hexnen/yt-audio-importer?label=release)](https://github.com/Hexnen/yt-audio-importer/releases/latest)

Import audio from YouTube straight into your Foundry assets and playlists. Paste a link, pick a folder, format and
playlist, and the track lands in Foundry with the original link in its description. Whole YouTube playlists and
Spotify links work too. A small helper program on your computer does the download, because a browser cannot.

![The Import audio from YouTube window](docs/images/import.webp)
<sub>The import window recognises the link, shows whether the helper is running and lets you choose where the file goes.</sub>

## Features

| | |
|---|---|
| **Import from YouTube** | A button in the Playlists tab: link, target folder, format, playlist, progress bars |
| **Paste from YouTube** | Right-click a playlist: the link from your clipboard goes straight into that playlist |
| **Any link shape** | `watch`, `youtu.be`, `shorts`, `live`, `embed`, `music.`, `m.`, `youtube-nocookie`, tracking or time parameters, bare video IDs |
| **Playlists** | A YouTube playlist becomes a Foundry playlist of the same name, with its own subfolder (up to 300 videos) |
| **Spotify links** | Tracks, albums and public playlists: the matching YouTube video is found and imported |
| **Formats** | Opus (default, best quality for the size), Ogg Vorbis, MP3, M4A |
| **Source kept** | The sound's description links to the original video |

## Spotify links

Spotify audio is DRM-protected and is never downloaded. For a Spotify link the helper reads the public title, artists
and duration, searches YouTube for the matching video (the duration must match; live, remix and cover versions are
ranked lower) and imports that. The match is a search, so it can be wrong; the description says when it is only
approximate. Albums and playlists list what Spotify's embed page shows (about the first 100 tracks); private playlists
and `spotify.link` short links do not work.

## Installation

In Foundry: **Add-on Modules → Install Module**, paste this manifest URL and click **Install**:

```
https://github.com/Hexnen/yt-audio-importer/releases/latest/download/module.json
```

Then enable **Moinen's YouTube Audio Importer** in your world.

**Requirements**

- Foundry VTT **v13** or **v14**, as GM.
- Windows and the helper: **foundry-yt-helper-v1.3.0.exe** from the
  [v1.3.0 release](https://github.com/Hexnen/yt-audio-importer/releases/tag/v1.3.0) (the import window links to it).
  It must run on the same computer as the browser you GM from.

## Getting started

1. Download the helper and run it. Keep its window open while you import; close it to stop. The first run downloads
   `yt-dlp` and `ffmpeg` into `%LOCALAPPDATA%\yt-audio-helper`.
2. In Foundry, open the **Playlists** tab and click **Import from YouTube**.
3. Paste a link, choose the folder, the format and the playlist, and click **Import sound** (or **Import playlist** for a whole playlist).
4. The sound appears in the playlist, ready to play.

Windows may show a SmartScreen warning because the helper is not signed; its source is in `helper/`.

## The helper

Foundry modules run only in the browser and cannot start `yt-dlp`, so the helper does the download. It listens on
`127.0.0.1:30077` only and accepts YouTube links only. It uses a pinned `yt-dlp` version checked against its
published SHA-256 sums; **Update yt-dlp** in the import window fetches a newer release and checks it the same way,
keeping the current one if anything fails. The module warns when the helper is older than it needs.

Respect YouTube's terms of service and copyright: import only what you may legally use.

## For module developers

Build the helper with `cd helper && npm ci && node build.mjs` (Node 22; it makes
`helper/dist/foundry-yt-helper-v<version>.exe` as a Node single executable, version from `helper/package.json`).
Keep `HELPER_REQUIRED` in `scripts/module.mjs` in step with the helper. Tagging `vX.Y.Z` builds `module.zip` in CI;
attach a new helper exe to a release only when the helper changes.

## Credits

Downloads are done by [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org), fetched by the
helper on its first run (not bundled). MIT licensed, see [LICENSE](LICENSE). Made by Hexnen. Bugs and ideas:
[issues](https://github.com/Hexnen/yt-audio-importer/issues).
