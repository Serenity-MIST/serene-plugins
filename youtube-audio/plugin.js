/// <reference path="../../plugin-sdk/types/serene-plugin.d.ts" />
// YouTube audio source, through public Invidious and Piped servers.
//
// This is a "matcher" source. Song info comes from the metadata plugins
// (Deezer, iTunes, MusicBrainz). When a song is played, the core asks this
// plugin to search for its title, artist and length, scores the results
// itself, and calls resolveStream with the best video id.
//
// Track id: the 11-character YouTube video id. It means the same thing on
// every server, so a search on one server can be played from another.
//
// Servers are volunteer-run and come and go. Each call tries them in turn,
// skips one that failed recently and remembers the one that worked.

const SERVERS = [
  { kind: "invidious", host: "yt.chocolatemoo53.com" },
  { kind: "piped", host: "api.piped.private.coffee" },
  { kind: "piped", host: "pipedapi.ducks.party" },
];

// Default order per job. Piped's "music_songs" search gives clean song titles
// and the real artist; Invidious gives working audio links more often.
const PREFER = { search: "piped", stream: "invidious" };

// Invidious builds the audio list from YouTube on each request: 7-19 s seen.
const SEARCH_TIMEOUT_MS = 12000;
const STREAM_TIMEOUT_MS = 25000;
const SEARCH_TTL = 24 * 3600;
const EMPTY_TTL = 3 * 3600;
const GOOD_TTL = 30 * 60;
const BAD_TTL = 10 * 60;
// Some audio servers refuse requests without a normal player user-agent.
const PLAYER_UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

/** Servers to try for a job, best first. */
function serverOrder(job, setting = host.settings.server) {
  const chosen = String(setting || "auto");
  if (chosen !== "auto") {
    const [kind, h] = chosen.split(":");
    const s = SERVERS.find((x) => x.kind === kind && x.host === h);
    if (s) return [s];
  }
  const good = host.cache.get(`good:${job}`);
  const rank = (s) =>
    (s.host === good ? 0 : 4) + (host.cache.get(`bad:${job}:${s.host}`) ? 8 : 0) + (s.kind === PREFER[job] ? 0 : 1);
  return SERVERS.map((s, i) => ({ s, i })).sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i).map((x) => x.s);
}

async function tryOne(job, s, fn) {
  try {
    const out = await fn(s);
    host.cache.set(`good:${job}`, s.host, GOOD_TTL);
    host.cache.delete(`bad:${job}:${s.host}`);
    return out;
  } catch (e) {
    if (!(e && e.final)) {
      host.cache.set(`bad:${job}:${s.host}`, true, BAD_TTL);
      host.log("warn", `${s.host} failed for ${job}: ${e && e.message}`);
    }
    throw e;
  }
}

/**
 * Run `fn(server)` on each server in turn until one returns. A thrown error
 * with `final: true` stops the loop (the song itself is missing, not the server).
 */
async function tryServers(job, fn) {
  let last;
  const order = serverOrder(job);
  while (order.length) {
    // An audio link can take one server 20 s, too long to wait for each in
    // turn: ask two at once and take the first that answers.
    const now = order.splice(0, job === "stream" ? 2 : 1);
    try {
      return await Promise.any(now.map((s) => tryOne(job, s, fn)));
    } catch (e) {
      const all = e?.errors ?? [e];
      const final = all.find((x) => x && x.final);
      if (final) throw final;
      last = all[all.length - 1];
    }
  }
  throw fail(last?.code === "timeout" ? "timeout" : "network", `No YouTube server worked (${last && last.message})`);
}

async function getJson(url, timeoutMs = SEARCH_TIMEOUT_MS) {
  const res = await host.fetch(url, { headers: { accept: "application/json" }, timeoutMs });
  let body;
  try {
    body = res.json();
  } catch {
    throw fail("bad_response", `HTTP ${res.status}, not JSON`);
  }
  return { status: res.status, ok: res.ok, body };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/** "Daft Punk - Topic" and "DaftPunkVEVO" are channels, not artist names. */
function cleanArtist(name) {
  return String(name ?? "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\s*VEVO$/i, "")
    .replace(/\s*[-–]\s*(Archives|Official)$/i, "")
    .trim();
}

/** Tags that other providers add and YouTube titles rarely have. */
function cleanQueryTitle(title) {
  return String(title)
    .replace(/\s*[([][^)\]]*remaster[^)\]]*[)\]]/gi, "")
    .replace(/\s+-\s+[^-]*remaster.*$/i, "")
    .trim();
}

function queryText(query) {
  if (query.text && query.text.trim()) return query.text.trim();
  const title = query.title ? cleanQueryTitle(query.title) : "";
  return [query.artist, title].filter(Boolean).join(" ").trim();
}

function artworkFor(id) {
  return [
    { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360 },
    { url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, width: 320, height: 180 },
  ];
}

function track(id, title, artist, seconds) {
  return {
    id,
    title: String(title),
    artists: [{ name: cleanArtist(artist) || "Unknown artist" }],
    durationMs: seconds > 0 ? Math.round(seconds * 1000) : undefined,
    artwork: artworkFor(id),
    url: `https://www.youtube.com/watch?v=${id}`,
  };
}

/** Piped search results (filter=music_songs) into tracks. */
function pipedTracks(body) {
  return (body?.items ?? [])
    .filter((x) => x.type === "stream" && !x.isShort && x.duration > 0)
    .map((x) => [String(x.url ?? "").match(/[?&]v=([A-Za-z0-9_-]{11})/)?.[1], x])
    .filter(([id]) => id)
    .map(([id, x]) => track(id, x.title, x.uploaderName, x.duration));
}

/** Invidious search results (type=video) into tracks. */
function invidiousTracks(body) {
  return (Array.isArray(body) ? body : [])
    .filter((x) => x.type === "video" && VIDEO_ID.test(x.videoId ?? "") && !x.liveNow && !x.isUpcoming && x.lengthSeconds > 0)
    .map((x) => track(x.videoId, x.title, x.author, x.lengthSeconds));
}

async function searchOn(s, text) {
  const q = encodeURIComponent(text);
  if (s.kind === "piped") {
    const r = await getJson(`https://${s.host}/search?q=${q}&filter=music_songs`);
    if (!r.ok || r.body?.error) throw fail("bad_response", `HTTP ${r.status}`);
    return pipedTracks(r.body);
  }
  const r = await getJson(`https://${s.host}/api/v1/search?q=${q}&type=video`);
  if (!r.ok || !Array.isArray(r.body)) throw fail("bad_response", `HTTP ${r.status}`);
  return invidiousTracks(r.body);
}

export async function search(query) {
  const types = query.types ?? ["track"];
  const out = {};
  if (types.includes("album")) out.albums = [];
  if (types.includes("artist")) out.artists = [];
  if (types.includes("playlist")) out.playlists = [];
  if (!types.includes("track")) return out;

  const text = queryText(query);
  if (!text) {
    out.tracks = [];
    return out;
  }
  const key = `search:${text.toLowerCase()}`;
  let tracks = host.cache.get(key);
  if (tracks === undefined) {
    tracks = await tryServers("search", (s) => searchOn(s, text));
    host.cache.set(key, tracks, tracks.length ? SEARCH_TTL : EMPTY_TTL);
  }
  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.min(Math.max(1, query.limit ?? 20), 50);
  out.tracks = tracks.slice(offset, offset + limit);
  return out;
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

function absolute(url, h) {
  const u = String(url ?? "");
  if (u.startsWith("https://")) return u;
  if (u.startsWith("/")) return `https://${h}${u}`;
  return "";
}

function formatOf(mime) {
  const m = String(mime).toLowerCase();
  if (m.includes("webm")) return "webm";
  if (m.includes("mp4") || m.includes("m4a")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("mpeg")) return "mp3";
  return "";
}

/** "Stable volume" copies say so in their link too (`xtags=drc%3D1`). Servers in between often drop the field that says it. */
function squeezed(url) {
  const tags = String(url).match(/[?&/]xtags[=/]([^&/]*)/i)?.[1] ?? "";
  return /drc/i.test(tags);
}

/** Invidious /api/v1/videos audio formats into a common shape. */
function invidiousAudio(body, h) {
  return (body?.adaptiveFormats ?? [])
    .filter((f) => String(f.type ?? "").startsWith("audio/"))
    .map((f) => ({
      url: absolute(f.url, h),
      format: formatOf(f.type),
      kbps: Math.round(Number(f.bitrate) / 1000) || undefined,
      original: f.audioTrack ? Boolean(f.audioTrack.audioIsDefault) : true,
      drc: /drc/i.test(String(f.audioQuality ?? "")) || Boolean(f.isDrc) || squeezed(f.url),
    }))
    .filter((a) => a.url && a.format);
}

/** Piped /streams audio streams into the same shape. */
function pipedAudio(body, h) {
  return (body?.audioStreams ?? [])
    .map((a) => ({
      url: absolute(a.url, h),
      format: formatOf(a.mimeType),
      kbps: Math.round(Number(a.bitrate) / 1000) || undefined,
      original: a.audioTrackType ? /original/i.test(a.audioTrackType) : true,
      drc: Boolean(a.isDrc) || /drc/i.test(String(a.quality ?? "")) || squeezed(a.url),
    }))
    .filter((a) => a.url && a.format);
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

/** Unix ms from the link's `expire=` (seconds), or three hours from now. */
function expiryOf(url, now = Date.now()) {
  const m = String(url).match(/[?&]expire=(\d{9,11})/);
  return m ? Number(m[1]) * 1000 : now + 3 * 3600 * 1000;
}

const GONE = /unavailable|private|removed|deleted|terminated|does not exist|not available/i;

async function streamsOn(s, id) {
  if (s.kind === "invidious") {
    const r = await getJson(`https://${s.host}/api/v1/videos/${id}?local=true`, STREAM_TIMEOUT_MS);
    if (!r.ok || r.body?.error) {
      const msg = String(r.body?.error ?? `HTTP ${r.status}`);
      // The video itself is gone: no other server will have it either.
      if (r.status === 404 || (GONE.test(msg) && !/bot|sign in/i.test(msg))) throw Object.assign(fail("not_found", msg), { final: true });
      throw fail("bad_response", msg.slice(0, 200));
    }
    return invidiousAudio(r.body, s.host);
  }
  const r = await getJson(`https://${s.host}/streams/${id}`, STREAM_TIMEOUT_MS);
  if (!r.ok || r.body?.error) {
    const msg = String(r.body?.message ?? r.body?.error ?? `HTTP ${r.status}`).split("\n")[0];
    if (GONE.test(msg) && !/bot|sign in/i.test(msg)) throw Object.assign(fail("not_found", msg), { final: true });
    throw fail("bad_response", msg.slice(0, 200));
  }
  return pipedAudio(r.body, s.host);
}

export async function resolveStream(request) {
  const id = String(request?.id ?? "");
  if (!VIDEO_ID.test(id)) return null;
  const quality = request.quality ?? "normal";
  const key = `stream:${id}:${quality}`;
  const now = Date.now();
  const hit = host.cache.get(key);
  if (hit && hit.expiresAt - now > 20 * 60 * 1000) return hit;

  let audio;
  try {
    audio = await tryServers("stream", async (s) => {
      const list = await streamsOn(s, id);
      if (!list.length) throw fail("bad_response", "no audio formats");
      return list;
    });
  } catch (e) {
    if (e.code === "not_found") return null;
    throw e;
  }
  const a = pickAudio(audio, quality);
  if (!a) return null;
  host.log("info", `copy of ${id}: ${a.format} ${a.kbps ?? "?"} kbps, stable volume: ${a.drc ? "yes" : "no"}, of ${audio.length}`);
  const stream = {
    url: a.url,
    format: a.format,
    bitrateKbps: a.kbps,
    expiresAt: expiryOf(a.url, now),
    headers: { "User-Agent": PLAYER_UA },
  };
  const ttl = Math.floor((stream.expiresAt - now) / 1000) - 30 * 60;
  if (ttl > 60) host.cache.set(key, stream, Math.min(ttl, 2 * 3600));
  return stream;
}
