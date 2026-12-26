/// <reference path="../../plugin-sdk/types/serene-plugin.d.ts" />
// Serene DLP: plays songs straight from YouTube Music, the way yt-dlp does.
//
// This is a "matcher" source. Song info comes from the metadata plugins
// (Deezer, iTunes, MusicBrainz). When a song is played, the core asks this
// plugin to search for its title, artist and length, scores the results
// itself, and calls resolveStream with the best video id.
//
// Search: YouTube Music's "Songs" results (official audio). A matcher search
// (title + artist) also asks the "Videos" results at the same time and adds up
// to 5 of them after the songs, for the "Switch source" screen. Every track
// carries a `kind`: official_audio, music_video, live, lyric_video, remix, cover,
// sped_up, extended or upload (see kindOf).
// A wider search (`uploads`, when the normal one finds nothing good) also
// reads YouTube's own video search, for songs other people put online.
// Audio: YouTube's player API as the Apple Vision Pro app (VISIONOS). It needs
// no proof token and no player-script decoding, only an anonymous visitor id.
// The link must be opened with the same user agent (see streamBy and WAYS).
// Client settings are taken from yt-dlp 2026.12.06 (public domain). When
// YouTube changes something, check yt-dlp's yt_dlp/extractor/youtube/_base.py.
//
// Track id: the 11-character YouTube video id.

const WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const MUSIC = { name: "WEB_REMIX", id: "67", version: "1.20260707.12.00" };
const VISION = {
  id: "101",
  ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  client: {
    clientName: "VISIONOS",
    clientVersion: "1.02",
    deviceMake: "Apple",
    deviceModel: "RealityDevice17,1",
    osName: "visionOS",
    osVersion: "26.5.23O471",
  },
};
// Second way in when links from the first are refused: YouTube's creator app.
const PRODUCER = {
  id: "92",
  ua: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
  client: {
    clientName: "IOS_PRODUCER",
    clientVersion: "0.147.945",
    deviceMake: "Apple",
    deviceModel: "iPhone16,2",
    osName: "iPhone",
    osVersion: "18.3.2.22D82",
  },
};
// The ways to get a song's audio, tried in turn. A song asked for again soon
// after a link was given means that link failed (the app drops it), so the
// next way is used.
const WAYS = [
  { app: VISION, hls: false },
  { app: PRODUCER, hls: false },
  { app: VISION, hls: true },
];
const WAY_TTL = 15 * 60;
// YouTube Music search filters: "Songs" and "Videos".
const SONGS_FILTER = "EgWKAQIIAWoMEA4QChADEAQQCRAF";
const VIDEOS_FILTER = "EgWKAQIQAWoMEA4QChADEAQQCRAF";

const REQUEST_TIMEOUT_MS = 15000;
const SEARCH_TTL = 24 * 3600;
const EMPTY_TTL = 3 * 3600;
// An answer with a part missing, because one of its searches failed.
const PARTIAL_TTL = 10 * 60;
const VISITOR_TTL = 6 * 3600;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const BOT = /\bbot\b|sign in to confirm you(?!r age)/i;
const GONE = /unavailable|private|removed|deleted|terminated|does not exist|not available/i;

function fail(code, message, final = false) {
  return Object.assign(new Error(message), { code, final });
}

function region() {
  const r = String(host.env?.country ?? "").toUpperCase();
  return /^[A-Z]{2}$/.test(r) ? r : "US";
}

async function postJson(url, headers, body) {
  const res = await host.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify(body),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  let json;
  try {
    json = res.json();
  } catch {
    throw fail("bad_response", `HTTP ${res.status}, not JSON`);
  }
  if (!res.ok) throw fail(res.status === 429 ? "rate_limited" : "bad_response", `HTTP ${res.status}`);
  return json;
}

/** Anonymous visitor id from YouTube's small service-worker config (about 3 KB). */
async function visitorData(fresh = false) {
  if (!fresh) {
    const hit = host.cache.get("visitor");
    if (hit) return hit;
  }
  const res = await host.fetch("https://www.youtube.com/sw.js_data", {
    headers: { "user-agent": VISION.ua },
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  let vd;
  try {
    vd = JSON.parse(String(res.text).replace(/^\)\]\}'\s*/, ""))?.[0]?.[2]?.[0]?.[0]?.[13];
  } catch {
    vd = undefined;
  }
  if (typeof vd !== "string" || !vd) throw fail("bad_response", `No visitor id from YouTube (HTTP ${res.status})`);
  host.cache.set("visitor", vd, VISITOR_TTL);
  return vd;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** Tags that other providers add and YouTube titles rarely have. */
function cleanQueryTitle(title) {
  return String(title ?? "")
    .replace(/\s*[([][^)\]]*remaster[^)\]]*[)\]]/gi, "")
    .replace(/\s+-\s+[^-]*remaster.*$/i, "")
    .trim();
}

function queryText(query) {
  if (query.text && query.text.trim()) return query.text.trim();
  const title = query.title ? cleanQueryTitle(query.title) : "";
  return [query.artist, title].filter(Boolean).join(" ").trim();
}

function norm(s) {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const runs = (col) => col?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [];
const pageType = (run) =>
  run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;

function seconds(text) {
  const m = String(text ?? "").trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0;
}

const MVT = (w) => w?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;

/** YouTube's own label for a row (ATV, OMV, UGC, ...), or undefined. */
function videoTypeOf(m) {
  const fromPlay = MVT(
    m.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint,
  );
  if (fromPlay) return fromPlay;
  for (const r of runs(m.flexColumns?.[0])) {
    const t = MVT(r?.navigationEndpoint?.watchEndpoint);
    if (t) return t;
  }
  return undefined;
}

// Title rules for kindOf(), checked in this order.
const LYRIC_VIDEO = /\blyrics?\s+video\b|[([]\s*lyrics?\s*[)\]]/i;
const SPED_UP = /\bsped\s*up\b|\bspeed(?:ed)?\s*up\b|\bslowed\b|\bnightcore\b|\breverb\b/i;
const EXTENDED = /\bextended\b|\b[1-9]\d\s*(?:minutes?|mins?)\b|\b\d+\s*hours?\b|\bloop(?:ed|able)?\b/i;
const LIVE = /[([]\s*live\b|\blive\s+(?:at|from|in|on)\b|-\s*live\b|\blive\s*(?:$|[([])/i;
const LIVE_WORD = /\blive\b/i;
const REMIX =
  /\bremix\b|\brmx\b|(?<!\b(?:single|radio|album|original|clean|explicit|short|video|tv|mono|stereo)\s)\bedit\s*[)\]]|\bbootleg\b|\bflip\b|\brework\b|\bmashup\b/i;
const COVER_WORDS =
  /\bkaraoke\b|\boriginally performed\b|\bmade (?:famous|popular) by\b|\bin the style of\b|\btribute\b|\bpiano version\b|\binstrumental version\b|[([][^)\]]*\bcover\b[^)\]]*[)\]]|\bcover\b[\s.!]*$|\bcover (?:by|version)\b/i;
const OFFICIAL_VIDEO = /\bofficial (?:music )?video\b|\bmusic video\b|[([]\s*mv\s*[)\]]/i;
const OFFICIAL_AUDIO = /\bofficial audio\b/i;

/** "A & B feat. C" into normalized names. An "X - Topic" channel counts as X. */
function nameList(s) {
  return String(s ?? "")
    .replace(/\s+-\s+topic\s*$/i, "")
    .split(/\s*(?:,|&|\/|\band\b|\bfeat\b\.?|\bft\b\.?|\bfeaturing\b|\bwith\b)\s*/i)
    .map(norm)
    .filter(Boolean);
}

/** Does any row artist equal, or contain as whole words, any searched-for artist (or the reverse)? */
function artistMatches(rowNames, queryArtist) {
  const want = nameList(queryArtist);
  const have = rowNames.flatMap(nameList);
  return want.some((w) => have.some((h) => h === w || ` ${h} `.includes(` ${w} `) || ` ${w} `.includes(` ${h} `)));
}

/** Is the row's title the searched-for song (either title holds the other as whole words)? */
function sameSong(rowTitle, queryTitle) {
  const strip = (t) => norm(cleanQueryTitle(t).replace(/\s+(?:feat|ft)\b\.?.*$/i, ""));
  const want = strip(queryTitle);
  if (!want) return true;
  const have = strip(rowTitle);
  return ` ${have} `.includes(` ${want} `) || ` ${want} `.includes(` ${have} `);
}

/** `text` without the first mention of the searched song's plain name. */
function withoutName(text, queryTitle) {
  const all = String(text ?? "");
  const name = cleanQueryTitle(queryTitle).replace(/\s*[([].*$/, "").replace(/\s+-\s.*$/, "").trim();
  const at = name ? all.toLowerCase().indexOf(name.toLowerCase()) : -1;
  if (at < 0) return all;
  const letter = (c) => /[\p{L}\p{N}]/u.test(c ?? "");
  if (letter(all[at - 1]) || letter(all[at + name.length])) return all;
  return `${all.slice(0, at)} ${all.slice(at + name.length)}`;
}

/**
 * official_audio | music_video | live | lyric_video | remix | cover | sped_up | extended | upload
 *
 * YouTube Music marks every "Songs" row ATV, even karaoke and other artists'
 * recordings, so ATV alone is not proof of official audio. `x` is the row:
 * title, albumTitle, videoType, hasAlbum, channel, channelType (the page type
 * of the first subtitle run) and names (the row's artists). `queryArtist` is
 * the artist searched for, or empty when unknown (search-box text).
 */
function kindOf(x, queryArtist, queryTitle = "") {
  const { albumTitle, hasAlbum, channel, channelType, names } = x;
  // Words of the song's own name ("Long Live", "Flip") say nothing about the version.
  const title = withoutName(x.title, queryTitle);
  const known = nameList(queryArtist).length > 0;
  const topic = /\s-\stopic\s*$/i.test(channel ?? "");
  const match = known && (artistMatches(names, queryArtist) || (topic && artistMatches([channel], queryArtist)));
  let type = x.videoType;
  // A row with no or a new type but an album page is a song, as before.
  if (!/^MUSIC_VIDEO_TYPE_(ATV|OMV|OFFICIAL_SOURCE_MUSIC|UGC)$/.test(type ?? "") && hasAlbum) type = "MUSIC_VIDEO_TYPE_ATV";
  const atv = type === "MUSIC_VIDEO_TYPE_ATV";
  const omv = type === "MUSIC_VIDEO_TYPE_OMV" || type === "MUSIC_VIDEO_TYPE_OFFICIAL_SOURCE_MUSIC";

  const lastBracket = [...title.matchAll(/[([]([^)\]]*)[)\]]/g)].pop()?.[1] ?? "";
  if (LYRIC_VIDEO.test(title) || /\blyrics?\b/i.test(lastBracket)) return "lyric_video";
  if (SPED_UP.test(title)) return "sped_up";
  if (EXTENDED.test(title)) return "extended";
  if (LIVE.test(title) || LIVE_WORD.test(withoutName(albumTitle, queryTitle))) return "live";
  if (REMIX.test(title)) return "remix";
  // A karaoke album is a karaoke record, even under the artist's own name.
  if ((COVER_WORDS.test(title) && !match) || /\bkaraoke\b/i.test(albumTitle ?? "")) return "cover";
  // Someone else's recording of the same song, sold as a song or a video.
  // Another artist with another song's title is not a cover: it's an upload.
  if (known && !match && (atv || omv)) return sameSong(x.title, queryTitle) ? "cover" : "upload";
  const artistPage = channelType === "MUSIC_PAGE_TYPE_ARTIST";
  if (artistPage && ((omv && (match || !known)) || OFFICIAL_VIDEO.test(title))) return "music_video";
  if (atv && (!known || match || topic || OFFICIAL_AUDIO.test(title))) return "official_audio";
  return "upload";
}

/** One YouTube Music "song" or "video" row into a Track, or null. */
function musicTrack(item, queryArtist, queryTitle) {
  const m = item?.musicResponsiveListItemRenderer;
  if (!m) return null;
  const id =
    m.playlistItemData?.videoId ??
    m.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId;
  if (!VIDEO_ID.test(id ?? "")) return null;
  const title = runs(m.flexColumns?.[0]).map((r) => r.text).join("").trim();
  if (!title) return null;
  const sub = runs(m.flexColumns?.[1]);
  // Video rows lead with the channel: an artist page, or an uploader's channel.
  let artists = sub.filter((r) => pageType(r) === "MUSIC_PAGE_TYPE_ARTIST").map((r) => ({ name: r.text }));
  if (!artists.length && sub[0]?.text && !/^\s*•\s*$/.test(sub[0].text)) artists = [{ name: sub[0].text }];
  const albumRun = sub.find((r) => pageType(r) === "MUSIC_PAGE_TYPE_ALBUM");
  // The "1M views" run is not a duration; only m:ss or h:mm:ss counts.
  const secs = seconds([...sub].reverse().find((r) => !/views?\b/i.test(r.text ?? "") && seconds(r.text))?.text);
  const thumbs = m.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
  const big = thumbs[thumbs.length - 1];
  const kind = kindOf(
    {
      title,
      albumTitle: albumRun?.text,
      videoType: videoTypeOf(m),
      hasAlbum: Boolean(albumRun),
      channel: artists[0]?.name,
      channelType: pageType(sub[0]),
      names: artists.map((a) => a.name),
    },
    queryArtist,
    queryTitle,
  );
  const withAlbum = albumRun && (kind === "official_audio" || kind === "live");
  return {
    id,
    title,
    artists: artists.length ? artists : [{ name: "Unknown artist" }],
    album: withAlbum ? { id: albumRun.navigationEndpoint.browseEndpoint.browseId, title: albumRun.text } : undefined,
    durationMs: secs ? secs * 1000 : undefined,
    artwork: artworkOf(big, id),
    url: `https://music.youtube.com/watch?v=${id}`,
    kind,
  };
}

function artworkOf(thumb, id) {
  const url = String(thumb?.url ?? "");
  // Song covers can be asked for in any size; video stills can't.
  const SIZE = /=w\d+-h\d+[^&]*$/;
  if (SIZE.test(url)) return [{ url: url.replace(SIZE, "=w544-h544-l90-rj"), width: 544, height: 544 }];
  if (url.startsWith("https://")) return [{ url, width: thumb.width, height: thumb.height }];
  return [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360 }];
}

/** YouTube Music search with the "Songs" (default) or "Videos" filter. */
async function musicSearch(text, params = SONGS_FILTER, queryArtist = "", queryTitle = "") {
  const body = await postJson(
    "https://music.youtube.com/youtubei/v1/search?prettyPrint=false",
    {
      "user-agent": WEB_UA,
      origin: "https://music.youtube.com",
      "x-youtube-client-name": MUSIC.id,
      "x-youtube-client-version": MUSIC.version,
    },
    {
      context: { client: { clientName: MUSIC.name, clientVersion: MUSIC.version, hl: "en", gl: region() } },
      query: text,
      params,
    },
  );
  const sections =
    body?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents ?? [];
  const seen = new Set();
  return sections
    .flatMap((s) => s.musicShelfRenderer?.contents ?? [])
    .map((item) => musicTrack(item, queryArtist, queryTitle))
    .filter((t) => t && !seen.has(t.id) && seen.add(t.id));
}

/** YouTube's own search, videos only: finds uploads YouTube Music leaves out. */
const WEB = { name: "WEB", id: "1", version: "2.20260707.01.00" };
const WEB_VIDEOS = "EgIQAQ==";

/** One plain YouTube search row into a Track, or null. */
function videoTrack(item, queryArtist, queryTitle) {
  const v = item?.videoRenderer;
  if (!VIDEO_ID.test(v?.videoId ?? "")) return null;
  const title = (v.title?.runs ?? []).map((r) => r.text).join("").trim();
  const secs = seconds(v.lengthText?.simpleText);
  if (!title || !secs) return null; // no length: a live stream or a premiere
  const by = (v.ownerText ?? v.longBylineText)?.runs?.[0]?.text?.trim() || "Unknown artist";
  const x = { title, hasAlbum: false, channel: by, names: [by] };
  const thumbs = v.thumbnail?.thumbnails ?? [];
  return {
    id: v.videoId,
    title,
    artists: [{ name: by }],
    durationMs: secs * 1000,
    artwork: artworkOf(thumbs[thumbs.length - 1], v.videoId),
    url: `https://www.youtube.com/watch?v=${v.videoId}`,
    kind: kindOf(x, queryArtist, queryTitle),
  };
}

async function videoSearch(text, queryArtist = "", queryTitle = "") {
  const body = await postJson(
    "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
    {
      "user-agent": WEB_UA,
      origin: "https://www.youtube.com",
      "x-youtube-client-name": WEB.id,
      "x-youtube-client-version": WEB.version,
    },
    {
      context: { client: { clientName: WEB.name, clientVersion: WEB.version, hl: "en", gl: region() } },
      query: text,
      params: WEB_VIDEOS,
    },
  );
  const sections =
    body?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ?? [];
  return sections
    .flatMap((s) => s.itemSectionRenderer?.contents ?? [])
    .map((item) => videoTrack(item, queryArtist, queryTitle))
    .filter(Boolean);
}

/** A wider search: YouTube Music's songs and videos and YouTube's own videos, in turns. */
async function withUploads(text, query) {
  const asked = await Promise.allSettled([
    videoSearch(text, query.artist, query.title),
    musicSearch(text, VIDEOS_FILTER, query.artist, query.title),
    musicSearch(text, SONGS_FILTER, query.artist, query.title),
  ]);
  const lists = asked.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!lists.length) throw asked[0].reason;
  const out = [];
  const seen = new Set();
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      if (l[i] && !seen.has(l[i].id)) {
        seen.add(l[i].id);
        out.push(l[i]);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Other versions (remixes, slowed, sped up, live, covers)
// ---------------------------------------------------------------------------

/** Words that make a title another version of a song. */
const VERSION_WORDS =
  /\b(remix|rmx|slowed|reverb|sped up|speed up|nightcore|live|acoustic|unplugged|instrumental|cover|lo-?fi|flip|piano|acapella|a cappella|bootleg|rework|version)\b/i;
/** Not worth offering: loops, karaoke backing tracks and sound-alike filler. */
const NOT_A_VERSION =
  /\b(loop|\d+\s*hours?|8d|bass boosted|karaoke|backing|made (?:popular|famous) by|originally performed|in the style of|tribute|lullaby|lyrics? video)\b/i;

const lower = (s) => String(s ?? "").toLowerCase();

/**
 * Other versions of one song: everything whose title holds the song's title
 * and either names a version (remix, slowed, live, ...) or is sung by someone
 * else (a cover). The original itself is left out.
 */
async function otherVersions(query) {
  const title = cleanQueryTitle(query.title);
  const artist = String(query.artist ?? "").trim();
  const want = norm(title);
  const who = norm(artist);
  if (!want) return { found: [], whole: true };
  const base = [title, artist].filter(Boolean).join(" ");
  // Each kind shows up under a different search, so ask a few at once.
  const asked = await Promise.allSettled(
    [
      [base, SONGS_FILTER],
      [`${base} remix`, SONGS_FILTER],
      [`${base} live acoustic`, SONGS_FILTER],
      [`${base} slowed reverb`, VIDEOS_FILTER],
      [`${base} sped up`, VIDEOS_FILTER],
    ].map(([text, params]) => musicSearch(text, params, artist, title)),
  );
  const lists = asked.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!lists.length) throw asked[0].reason;
  const keep = (t) => {
    if (!` ${norm(t.title)} `.includes(` ${want} `)) return false;
    if (NOT_A_VERSION.test(t.title)) return false;
    const by = norm(t.artists.map((a) => a.name).join(" "));
    const named = VERSION_WORDS.test(t.title) || VERSION_WORDS.test(t.album?.title ?? "");
    if (named) return true;
    // No version word: a cover when someone else sings it and the title
    // doesn't just name the original artist (a re-upload).
    return Boolean(who) && !by.includes(who) && !norm(t.title).includes(who);
  };
  // Take turns between the searches so every kind gets a place near the top.
  const out = [];
  const seen = new Set();
  for (let i = 0; lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      const t = l[i];
      if (t && !seen.has(t.id) && keep(t)) {
        seen.add(t.id);
        out.push(t);
      }
    }
  }
  return { found: out, whole: lists.length === asked.length };
}

export async function search(query) {
  const types = query.types ?? ["track"];
  const out = {};
  if (types.includes("album")) out.albums = [];
  if (types.includes("artist")) out.artists = [];
  if (types.includes("playlist")) out.playlists = [];
  if (!types.includes("track")) return out;

  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.min(Math.max(1, query.limit ?? 20), 50);

  // Other versions of title + artist instead of the song itself.
  if (query.versions) {
    const vkey = `versions:${lower(query.title)}|${lower(query.artist)}`;
    let found = host.cache.get(vkey);
    if (found === undefined) {
      const got = await otherVersions(query);
      found = got.found;
      host.cache.set(vkey, found, !got.whole ? PARTIAL_TTL : found.length ? SEARCH_TTL : EMPTY_TTL);
    }
    out.tracks = found.slice(offset, offset + limit);
    return out;
  }

  const text = queryText(query);
  if (!text) {
    out.tracks = [];
    return out;
  }
  if (query.uploads) {
    const ukey = `uploads:${text.toLowerCase()}`;
    let found = host.cache.get(ukey);
    if (found === undefined) {
      found = await withUploads(text, query);
      host.cache.set(ukey, found, found.length ? SEARCH_TTL : EMPTY_TTL);
    }
    out.tracks = found.slice(offset, offset + limit);
    return out;
  }
  // Search-box text stays one Songs request. A matcher search (title + artist)
  // also asks the Videos results, for the "Switch source" screen.
  const matcher = !(query.text && query.text.trim());
  const key = `search2:${matcher ? "m" : "t"}:${text.toLowerCase()}`;
  let tracks = host.cache.get(key);
  if (tracks === undefined) {
    let whole = true;
    const [songs, videos] = await Promise.all([
      musicSearch(text, SONGS_FILTER, query.artist, query.title),
      matcher ? musicSearch(text, VIDEOS_FILTER, query.artist, query.title).catch(() => ((whole = false), [])) : Promise.resolve([]),
    ]);
    const have = new Set(songs.map((t) => t.id));
    // The core usually asks for about 10: the first 5 songs, then the videos, then the other songs.
    const extra = videos.filter((t) => !have.has(t.id)).slice(0, 5);
    tracks = [...songs.slice(0, 5), ...extra, ...songs.slice(5)];
    host.cache.set(key, tracks, !whole ? PARTIAL_TTL : tracks.length ? SEARCH_TTL : EMPTY_TTL);
  }
  out.tracks = tracks.slice(offset, offset + limit);
  return out;
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

/** Ask YouTube for a video's audio as one of its apps. */
function askPlayer(app, id, vd) {
  return postJson(
    "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
    {
      "user-agent": app.ua,
      origin: "https://www.youtube.com",
      "x-youtube-client-name": app.id,
      "x-youtube-client-version": app.client.clientVersion,
      "x-goog-visitor-id": vd,
    },
    {
      context: { client: { ...app.client, userAgent: app.ua, visitorData: vd, hl: "en", gl: region() } },
      videoId: id,
      contentCheckOk: true,
      racyCheckOk: true,
    },
  );
}

function formatOf(mime) {
  const m = String(mime).toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  return "";
}

/** "Stable volume" copies say so in their link too (`xtags=drc%3D1`). Servers in between often drop the field that says it. */
function squeezed(url) {
  const tags = String(url).match(/[?&/]xtags[=/]([^&/]*)/i)?.[1] ?? "";
  return /drc/i.test(tags);
}

/** Player reply into { audio: [...], hls }. Throws when the video can't be played. */
function audioFrom(reply) {
  const ps = reply?.playabilityStatus ?? {};
  if (ps.status !== "OK") {
    const why = String(ps.reason ?? ps.status ?? "not playable");
    // The video itself is gone: say "no stream" instead of an error.
    if ((ps.status === "ERROR" || ps.status === "UNPLAYABLE") && GONE.test(why) && !BOT.test(why)) {
      throw fail("not_found", why, true);
    }
    throw fail(BOT.test(why) ? "auth" : "bad_response", `YouTube: ${why.slice(0, 200)}`);
  }
  const sd = reply.streamingData ?? {};
  const audio = (sd.adaptiveFormats ?? [])
    .filter((f) => String(f.mimeType ?? "").startsWith("audio/") && String(f.url ?? "").startsWith("https://"))
    .map((f) => ({
      url: f.url,
      format: formatOf(f.mimeType),
      kbps: Math.round(Number(f.bitrate) / 1000) || undefined,
      original: f.audioTrack ? Boolean(f.audioTrack.audioIsDefault) : true,
      drc: Boolean(f.isDrc) || /drc/i.test(String(f.xtags ?? "")) || squeezed(f.url),
    }))
    .filter((a) => a.format);
  const loudnessLufs = loudnessOf(reply.playerConfig?.audioConfig);
  return { audio, loudnessLufs, hls: typeof sd.hlsManifestUrl === "string" ? sd.hlsManifestUrl : "" };
}

/** How loud YouTube says the song is, in LUFS: straight, or as dB above -14. */
function loudnessOf(config) {
  const own = config?.perceptualLoudnessDb;
  const over = config?.loudnessDb;
  const lufs = Number.isFinite(own) ? own : Number.isFinite(over) ? over - 14 : undefined;
  return lufs > -60 && lufs < 0 ? lufs : undefined;
}

/**
 * Pick one audio file for the wanted quality: low = smallest, normal = AAC
 * near 128 kbps (plays everywhere), high/lossless = the biggest. Prefers the
 * original-language track and skips "stable volume" (DRC) copies.
 */
function pickAudio(list, quality) {
  let pool = list.filter((a) => a.original && !a.drc);
  if (!pool.length) pool = list.filter((a) => !a.drc);
  if (!pool.length) pool = list;
  if (!pool.length) return null;
  const kb = (a) => a.kbps ?? 0;
  const sorted = [...pool].sort((a, b) => kb(a) - kb(b));
  if (quality === "low") return sorted[0];
  if (quality === "high" || quality === "lossless") {
    const top = kb(sorted[sorted.length - 1]);
    // Same size: Opus sounds better than AAC at equal bitrate.
    return sorted.filter((a) => kb(a) >= top - 8).sort((a, b) => (b.format === "webm") - (a.format === "webm"))[0];
  }
  const aac = sorted.filter((a) => a.format === "m4a");
  const from = aac.length ? aac : sorted;
  return [...from].sort((a, b) => Math.abs(kb(a) - 128) - Math.abs(kb(b) - 128))[0];
}

/** Unix ms from a link's `expire=` or `/expire/` (seconds), or three hours from now. */
function expiryOf(url, now = Date.now()) {
  const m = String(url).match(/[?&/]expire[=/](\d{9,11})/);
  return m ? Number(m[1]) * 1000 : now + 3 * 3600 * 1000;
}

/** Audio-only playlist from YouTube's HLS master playlist (fallback). */
async function hlsAudio(master, quality) {
  const res = await host.fetch(master, { headers: { "user-agent": VISION.ua }, timeoutMs: REQUEST_TIMEOUT_MS });
  if (!res.ok) throw fail("bad_response", `HLS HTTP ${res.status}`);
  const renditions = String(res.text)
    .split("\n")
    .filter((l) => l.startsWith("#EXT-X-MEDIA") && l.includes("TYPE=AUDIO"))
    .map((l) => ({ group: l.match(/GROUP-ID="([^"]+)"/)?.[1] ?? "", uri: l.match(/URI="([^"]+)"/)?.[1] ?? "" }))
    .filter((r) => r.uri.startsWith("https://"));
  if (!renditions.length) return null;
  // Group 234 is about 128 kbps AAC, 233 about 48 kbps.
  const want = quality === "low" ? "233" : "234";
  const r = renditions.find((x) => x.group === want) ?? renditions[0];
  return { url: r.uri, format: "hls", bitrateKbps: r.group === "233" ? 48 : r.group === "234" ? 128 : undefined };
}

export async function resolveStream(request) {
  const id = String(request?.id ?? "");
  if (!VIDEO_ID.test(id)) return null;
  const quality = request.quality ?? "normal";
  const key = `stream:${id}:${quality}`;
  const now = Date.now();
  const hit = host.cache.get(key);
  if (hit && hit.expiresAt - now > 20 * 60 * 1000) return hit;

  const wayKey = `way:${id}:${quality}`;
  const first = Number(host.cache.get(wayKey) ?? 0) % WAYS.length;
  let stream = null;
  let error = null;
  for (let i = 0; i < WAYS.length && !stream; i++) {
    const n = (first + i) % WAYS.length;
    try {
      stream = await streamBy(WAYS[n], id, quality, now);
      if (stream) host.cache.set(wayKey, n + 1, WAY_TTL);
    } catch (e) {
      if (e.final) return null;
      // The first way's reason is the one worth telling.
      error = error ?? e;
      // Only "this app gets nothing" is worth another app; a dead connection is not.
      if (!["auth", "bad_response"].includes(e.code)) throw e;
    }
  }
  if (!stream) {
    if (error) throw error;
    return null;
  }
  const ttl = Math.floor((stream.expiresAt - now) / 1000) - 30 * 60;
  if (ttl > 60) host.cache.set(key, stream, Math.min(ttl, 2 * 3600));
  return stream;
}

/** One way to a song's audio. Null when there is no audio that way. */
async function streamBy(way, id, quality, now) {
  let got;
  try {
    got = audioFrom(await askPlayer(way.app, id, await visitorData()));
  } catch (e) {
    if (e.code !== "auth") throw e;
    // A stale or flagged visitor id: get a fresh one and try once more.
    got = audioFrom(await askPlayer(way.app, id, await visitorData(true)));
  }
  // YouTube refuses (403) a link opened by another app than the one that asked for it.
  const same = { headers: { "user-agent": way.app.ua }, loudnessLufs: got.loudnessLufs };
  const a = way.hls && got.hls ? null : pickAudio(got.audio, quality);
  host.log("info", a ? `copy of ${id}: ${a.format} ${a.kbps ?? "?"} kbps, stable volume: ${a.drc ? "yes" : "no"}, of ${got.audio.length}` : `copy of ${id}: hls ${got.hls ? "yes" : "no"}`);
  if (a) return { url: a.url, format: a.format, bitrateKbps: a.kbps, expiresAt: expiryOf(a.url, now), ...same };
  if (got.hls) {
    const h = await hlsAudio(got.hls, quality);
    return h && { ...h, expiresAt: expiryOf(got.hls, now), ...same };
  }
  throw fail("bad_response", "YouTube gave no audio formats");
}
