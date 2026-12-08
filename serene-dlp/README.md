# Serene DLP

Plugin id `serene.dlp`. A Serene **source** plugin: it plays each song straight from YouTube Music, the same way [yt-dlp](https://github.com/yt-dlp/yt-dlp) does. No middle server is involved. It doesn't provide song info: names, covers and lyrics still come from your metadata plugins (Deezer, iTunes, MusicBrainz).

## How it works

1. You play a song that Serene found through Deezer or iTunes.
2. The core asks this plugin to `search` for the song's title, artist and length.
3. The plugin searches YouTube Music's **Songs** results (official audio). At the same time it runs one **Videos** search with the same text. The reply holds the first 5 songs, then up to 5 videos that aren't already in it, then the rest of the songs (the core usually asks for only 10, so the videos must come early). If the Videos search fails, the songs still come back. Search-box text (no title and artist) only runs the Songs search. Results are cached for a day (3 hours when empty).
4. Every result has a `kind`: `official_audio`, `music_video`, `live`, `lyric_video`, `remix`, `cover`, `sped_up`, `extended` or `upload`. YouTube Music marks every Songs row as audio, even karaoke and other artists' recordings, so the plugin also compares the row's artist with the searched-for artist (a "- Topic" channel counts as its artist) and reads the title (lyric video, sped up, extended, live, remix, cover words) before it trusts the label. A user-channel "Official Video" is an `upload`. Search-box text has no artist, so there an audio row is still `official_audio`. Only official audio and live results carry an album.
5. The core scores the results (title, artist, length, live and remix tags) and picks the best one. The Switch source screen lists the others with their kind.
6. The core calls `resolveStream` with that video id. The plugin asks YouTube for the audio as the Apple Vision Pro app, which needs no proof token. It takes about 1–2 seconds and makes 2 requests. It then picks a file:
   - low: the smallest file (about 50 kbps)
   - normal: AAC at about 128 kbps
   - high: the biggest file, Opus if it's the same size (about 130–160 kbps)
7. If YouTube gives no single audio files, it plays YouTube's HLS audio stream instead.
8. The link lasts about 6 hours. The core asks again before that.

The plugin needs an anonymous YouTube visitor id. It gets one from `www.youtube.com/sw.js_data` (about 3 KB) and keeps it for 6 hours. If YouTube asks "are you a bot?", the plugin gets a fresh id and tries once more.

## Other versions

When the core calls `search` with `versions: true` plus a title and artist, the plugin returns other versions of that song instead of the song itself:
- remixes, slowed, sped up and nightcore
- live, acoustic and instrumental
- covers by other artists

It runs 5 searches at once:
- Songs: the song, its remixes, and its live or acoustic versions
- Videos: slowed and sped up, because those are mostly uploads

It keeps titles that contain the song's title and either name a version or are sung by someone else. It leaves out the original, re-uploads, loops and karaoke backing tracks. It takes turns between the searches, so each kind shows near the top. This takes about 1–2 seconds and is cached for a day.

## Be aware

- **Using YouTube this way may break YouTube's terms of service.** Use it at your own risk.
- YouTube changes its apps often. When this plugin stops working, the fix is usually new client settings at the top of `plugin.js`. yt-dlp (public domain) is the place to copy them from: `yt_dlp/extractor/youtube/_base.py`. The settings here match yt-dlp 2026.12.06.
- If it fails, Serene moves on to your next source, for example **YouTube audio (Invidious / Piped)** if that's installed too.

## Add it in the app

1. Open **Music sources** and tap **Add repo**.
2. Paste `https://raw.githubusercontent.com/Serenity-MIST/serene-plugins/main/repo.json`. Skip this if the repo is already added: just refresh.
3. Install **Serene DLP**.
4. Play any song. If **YouTube audio** is also installed, put **Serene DLP** first in the source order. It's much faster.

## Tests

From the Serene repo root (Node 22.12 or newer, no packages):

```sh
# Offline: 16 tests against saved YouTube replies
node --experimental-vm-modules --no-warnings --test plugins/serene-dlp/test/plugin.test.mjs

# Live: one search and one audio link
cd plugin-sdk
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/serene-dlp search '{"title":"Get Lucky","artist":"Daft Punk","durationMs":369000,"types":["track"],"limit":3}'
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/serene-dlp resolveStream '{"id":"4D7u5KF7SP8","quality":"normal"}'
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/serene-dlp search '{"title":"Blinding Lights","artist":"The Weeknd","versions":true,"types":["track"],"limit":10}'
```
