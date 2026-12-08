# Serene plugins

Plugins for the Serene music app: metadata providers (song info, covers, lyrics), playlist importers, and one free example audio source (the Internet Archive).

The six metadata and importer plugins are already built into the app. This repo holds their newest versions (reinstall one from here to get updates between app releases) and shows how a source plugin is put together. Each plugin is a folder with a `manifest.json` and a `plugin.js`. `repo.json` lists every file with its SHA-256, and Serene refuses to install anything that does not match.

| Folder | Name | Kind | Version |
|---|---|---|---|
| `deezer` | Deezer | metadata | 0.1.1 |
| `itunes` | iTunes | metadata | 0.1.0 |
| `lrclib` | LRCLIB | metadata | 0.1.0 |
| `musicbrainz` | MusicBrainz | metadata | 0.1.0 |
| `spotify-import` | Spotify import | importer | 0.1.0 |
| `youtube-import` | YouTube import | importer | 0.1.0 |
| `archive-org` | Internet Archive (example) | source | 0.2.0 |
| `youtube-audio` | YouTube audio (Invidious / Piped) | source | 0.1.0 |
| `serene-dlp` | Serene DLP | source | 0.3.1 |
| `lastfm` | Last.fm | metadata | 0.1.0 |
| `listenbrainz` | ListenBrainz | metadata | 0.1.0 |
| `bilibili` | Bilibili audio | source | 0.1.0 |

## Add it to Serene

Open Sources, choose Add repo, and paste this address:

```
https://raw.githubusercontent.com/Serenity-MIST/serene-plugins/main/repo.json
```

## Push this folder to GitHub

You need Git and a GitHub account. Run these in this folder:

```sh
git init -b main
git add .
git commit -m "first release"
gh repo create Serenity-MIST/serene-plugins --public --source . --push
```

No `gh` tool? Create an empty public repo named `serene-plugins` on github.com, then:

```sh
git remote add origin https://github.com/Serenity-MIST/serene-plugins.git
git push -u origin main
```

The repo must be public so the address above works without signing in.

## Updating

This folder is generated from the Serene source, so don't edit it by hand. Re-export it, copy the new files over, and push again. Bumping a plugin's `version` makes Serene offer the update.

Licensed as in `LICENSE`.
