# YouTube audio (Invidious / Piped)

Plugin id `serene.youtube-audio`. A Serene **source** plugin: it finds a song on YouTube and plays its audio track. It doesn't provide song info. Names, covers and lyrics still come from your metadata plugins (Deezer, iTunes, MusicBrainz).

## How it works

1. You play a song that Serene found through Deezer or iTunes.
2. The core asks this plugin to `search` for the song's title, artist and length.
3. The plugin asks a public Piped server for YouTube Music songs, and falls back to an Invidious server.
4. The core scores the results (title, artist, length, live and remix tags) and picks the best one.
5. The core calls `resolveStream` with that video id. The plugin asks the Invidious server for the audio files and picks one:
   - low: the smallest file
   - normal: AAC at about 128 kbps
   - high: the biggest file, Opus if it's the same size
6. The link expires after a few hours. The core asks again before that.

Servers it knows (setting **Server**, default **Automatic**):

| Server | Kind | Search | Audio (7 Dec 2026) |
|---|---|---|---|
| yt.chocolatemoo53.com | Invidious | yes | yes |
| api.piped.private.coffee | Piped | yes | no: blocked by YouTube |
| pipedapi.ducks.party | Piped | yes | no: blocked by YouTube |

**Automatic** tries each server in turn, skips one that failed in the last 10 minutes and remembers the one that worked. To add a server, add its host to `domains` in `manifest.json`, then to `SERVERS` in `plugin.js` and the setting's options.

## Be aware

- **Using YouTube this way may break YouTube's terms of service.** Use it at your own risk.
- These servers are run by volunteers. YouTube blocks them often, and when they're all down this source plays nothing. Serene then moves on to your next source.
- Getting an audio link takes 7–20 seconds, because the Invidious server fetches it from YouTube each time. Links are cached until shortly before they expire.
- The audio server needs a normal player user-agent. The plugin returns one in the stream's `headers`.

## Add it in the app

1. Open **Music sources** and tap **Add repo**.
2. Paste `https://raw.githubusercontent.com/Serenity-MIST/serene-plugins/main/repo.json`. Skip this if the repo is already added: just refresh.
3. Install **YouTube audio (Invidious / Piped)**.
4. Play any song. If another source is also installed, use the source order to choose which one is tried first.

## Tests

From the Serene repo root (Node 22.12 or newer, no packages):

```sh
# Offline: 11 tests against saved server replies
node --experimental-vm-modules --no-warnings --test plugins/youtube-audio/test/plugin.test.mjs

# Live: one search and one audio link
cd plugin-sdk
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/youtube-audio search '{"title":"Get Lucky","artist":"Daft Punk","durationMs":369000,"types":["track"],"limit":3}'
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/youtube-audio resolveStream '{"id":"4D7u5KF7SP8","quality":"normal"}'
```
