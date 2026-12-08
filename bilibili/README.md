# Bilibili audio

Plugin id `serene.bilibili`. A Serene **source** plugin: it plays the audio track of Bilibili videos. It doesn't provide song info: names, covers and lyrics still come from your metadata plugins (Deezer, iTunes, MusicBrainz).

Everything on Bilibili is a user upload: covers, live clips, re-uploads, fan edits. Most of it is Chinese. Use it as a fallback source after a better one, or for songs the others don't have (for example Chinese pop).

## How it works

1. You play a song that Serene found through Deezer or iTunes.
2. The core asks this plugin to `search` for the song's title, artist and length. Search-box text works too.
3. The plugin searches Bilibili videos. The search endpoint needs a signature ("WBI"): the plugin reads two public keys from `api.bilibili.com/x/web-interface/nav` (cached for 12 hours), mixes them into one key and signs the query with MD5. The sandbox has no crypto, so the plugin carries its own small MD5 (tested against Node's).
4. Results come back as tracks. Titles are cleaned of search highlighting and HTML entities. When the query has an artist, results longer than 20 minutes are dropped (they are mixes and compilations, useless for matching). Search-box text keeps them. Results are cached for 6 hours.
5. Every result has a `kind`, read from title words: `live` (live, 现场, 演唱会), `cover` (cover, 翻唱, instrumental, karaoke, 伴奏), `remix`, `lyric_video` (lyrics, 歌词), `sped_up` (sped up, nightcore, 加速), `extended` (loop, hours, 1小时, 循环) or `upload`. It is never `official_audio`, because Bilibili has no way to tell.
6. The core scores the results and picks the best one, then calls `resolveStream` with its id (the `BV...` video id).
7. The plugin asks `x/player/pagelist` for the video's first part (`cid`), then `x/player/playurl` (DASH) for the audio files. It picks one:
   - low: the smallest file (about 48 kbps AAC)
   - normal: about 96 kbps AAC
   - high: the biggest AAC file (about 150 kbps; some videos reach 190)
   - lossless: the FLAC file if the video has one, otherwise the same as high
8. The answer carries the `User-Agent` and `Referer` headers the player should send. The audio links last about 20 minutes (Bilibili's `deadline`); the core asks again before that.

## Be aware

- **Bilibili's API `robots.txt` disallows automated access, and Bilibili's terms may not allow this.** Use it at your own risk.
- No login and no account cookies. If Bilibili's risk control answers (HTTP 412, or code -412 or -352), the plugin fails with `rate_limited` and does nothing else: no retries, no tricks. Serene then moves on to your next source. Waiting a while usually clears it.
- Some videos are region-locked, private or removed. The plugin returns nothing for them.
- Only the first part of a multi-part video is played.
- `x/web-interface/view` answers HTTP 412 to anonymous callers, so `pagelist` is used to find the `cid` instead.
- The player downloads the audio from Bilibili's CDN (`upos-*.akamaized.net`, `*.bilivideo.com` and similar). The plugin's `domains` list covers only what the plugin itself fetches, so it holds `api.bilibili.com` and nothing else.

## Add it in the app

1. Open **Music sources** and tap **Add repo**.
2. Paste `https://raw.githubusercontent.com/Serenity-MIST/serene-plugins/main/repo.json`. Skip this if the repo is already added: just refresh.
3. Install **Bilibili audio**.
4. Put it after your main source in the source order.

## Tests

From the Serene repo root (Node 22.12 or newer, no packages):

```sh
# Offline: 19 tests against saved Bilibili replies (about 35 s: the rate limit is real)
node --experimental-vm-modules --no-warnings --test plugins/bilibili/test/plugin.test.mjs

# Live: one search and one audio link
cd plugin-sdk
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/bilibili search '{"title":"Blinding Lights","artist":"The Weeknd","durationMs":200000,"types":["track"],"limit":3}'
node --experimental-vm-modules --no-warnings runner/cli.mjs ../plugins/bilibili resolveStream '{"id":"BV1k794Y9Eaf","quality":"normal"}'
```

## Credits

Endpoints learned from zgy342/spotube-plugin-bilibili (AGPL-3.0); no code was copied.
