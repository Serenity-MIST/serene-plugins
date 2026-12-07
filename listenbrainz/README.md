# ListenBrainz

Plugin id `serene.listenbrainz`. A Serene **Better picks** plugin: it gives similar songs and similar artists, which Serene uses for mixes and radio. The picks come from what [ListenBrainz](https://listenbrainz.org) listeners play together. It's free and open, and you don't need a key.

## How it works

- **Similar songs.** The core gives a song's title and artist.
  1. The plugin finds the song's MusicBrainz recording through ListenBrainz's own search.
  2. It asks ListenBrainz Labs for the songs people play in the same listening sessions.
  3. Each result comes with its album and cover (from the Cover Art Archive).
- **Similar artists.** The plugin finds the artist's MusicBrainz id (exact name only) and asks ListenBrainz Labs for similar artists.
- Answers are cached for 7 days, and ids for 30 days.

## Be aware

- ListenBrainz's main API now asks for a user token. This plugin only uses the open Labs API, which still needs none. If ListenBrainz closes Labs too, this plugin stops giving picks and Serene uses your other plugins.
- MusicBrainz sometimes says it's busy. Then this plugin skips that one request, and it works again on the next try.
- Very new or very rare songs may have no listening data yet.

## Add it in the app

1. Open **Music sources** and tap **Add repo**.
2. Paste `https://raw.githubusercontent.com/Serenity-MIST/serene-plugins/main/repo.json`. Skip this if the repo is already added: just refresh.
3. Install **ListenBrainz**. It shows as Connected under **Better picks** straight away.

## Tests

From the Serene repo root (Node 22.12 or newer, no packages):

```sh
# Offline: 9 tests against saved replies
node --experimental-vm-modules --no-warnings --test plugins/listenbrainz/test/plugin.test.mjs

# Live
cd plugin-sdk
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/listenbrainz related '{"type":"track","id":"","title":"Blinding Lights","artist":"The Weeknd","limit":5}'
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/listenbrainz related '{"type":"artist","id":"","artist":"The Weeknd","limit":5}'
```
