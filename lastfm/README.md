# Last.fm

Plugin id `serene.lastfm`. A Serene **Better picks** plugin: it gives similar songs and similar artists from Last.fm's listening data, which Serene uses for mixes and radio. It needs your own free Last.fm API key.

## Get a key

1. Sign in at [last.fm](https://www.last.fm) (a free account is fine).
2. Open [last.fm/api/account/create](https://www.last.fm/api/account/create). Any app name works, for example "Serene". Leave the callback empty.
3. Copy the **API key**. It's 32 letters and digits. You don't need the "shared secret".

## Add it in the app

1. Open **Music sources** and tap **Add repo**.
2. Paste `https://raw.githubusercontent.com/Serenity-MIST/serene-plugins/main/repo.json`. Skip this if the repo is already added: just refresh.
3. Install **Last.fm**.
4. Under **Better picks**, tap **Add key** on Last.fm and paste the key. Serene keeps it encrypted, and it's encrypted again before it syncs.

## How it works

- **Similar songs:** `track.getSimilar` with the song's title and artist, with Last.fm's autocorrect on.
- **Similar artists:** `artist.getSimilar` with the artist's name.
- Answers are cached for 7 days. A song Last.fm doesn't know gives no picks, and that's not counted as an error.
- With no key or a wrong key, the plugin says so and Serene uses your other plugins.

## Tests

From the Serene repo root (Node 22.12 or newer, no packages):

```sh
# Offline: 6 tests against saved replies in Last.fm's format
node --experimental-vm-modules --no-warnings --test plugins/lastfm/test/plugin.test.mjs

# Live, with your key in the environment (never in the command)
cd plugin-sdk
SERENE_SETTING_SERENE_LASTFM_apiKey=<your key> node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/lastfm related '{"type":"track","id":"","title":"Blinding Lights","artist":"The Weeknd","limit":5}'
```
