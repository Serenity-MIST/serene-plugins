/// <reference path="../../plugin-sdk/types/serene-plugin.d.ts" />
// Last.fm "Better picks": similar songs and similar artists from Last.fm's
// listening data, for mixes and radio. Needs your own free API key
// (https://www.last.fm/api/account/create), kept in the plugin's secrets.
//
// The core calls `related` with a song's title and artist (or an artist's
// name). Last.fm matches names, with its autocorrect on.
//
// Ids: Last.fm has no ids, so a track id is its Last.fm page path
// ("Dua+Lipa/_/Levitating") and an artist id is its name.

const API = "https://ws.audioscrobbler.com/2.0/";
const DAY = 24 * 3600;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function apiKey() {
  const key = String(host.settings?.apiKey ?? "").trim();
  if (!/^[0-9a-f]{32}$/i.test(key)) throw fail("auth", "Add your Last.fm API key in this plugin's settings");
  return key;
}

/** Calls one Last.fm method. Returns null when Last.fm doesn't know the song or artist. */
async function call(method, params) {
  const qs = Object.entries({ method, ...params, api_key: apiKey(), format: "json", autocorrect: 1 })
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const res = await host.fetch(`${API}?${qs}`, { headers: { accept: "application/json" }, timeoutMs: 15000 });
  let body;
  try {
    body = res.json();
  } catch {
    throw fail("bad_response", `HTTP ${res.status}, not JSON`);
  }
  const code = Number(body?.error ?? 0);
  if (code === 6 || code === 7) return null; // not found
  if (code === 10 || code === 26 || code === 4 || code === 9) throw fail("auth", `Last.fm: ${body.message ?? "bad API key"}`);
  if (code === 29 || res.status === 429) throw fail("rate_limited", "Last.fm: too many requests");
  if (code || !res.ok) throw fail("bad_response", `Last.fm ${code || res.status}: ${body?.message ?? ""}`.trim());
  return body;
}

const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanTitle(title) {
  return String(title ?? "")
    .replace(/\s*[([][^)\]]*(feat\.?|ft\.|remaster)[^)\]]*[)\]]/gi, "")
    .trim();
}

function pathOf(url) {
  const m = String(url ?? "").match(/last\.fm\/music\/(.+)$/);
  return m ? m[1] : "";
}

async function similarSongs(query, limit) {
  const title = cleanTitle(query.title);
  const artist = String(query.artist ?? "").trim();
  if (!title || !artist) return [];
  const key = `simtrack:${artist.toLowerCase()}|${title.toLowerCase()}|${limit}`;
  let tracks = host.cache.get(key);
  if (!Array.isArray(tracks)) {
    const body = await call("track.getSimilar", { artist, track: title, limit });
    tracks = list(body?.similartracks?.track)
      .filter((t) => t?.name && t?.artist?.name)
      .map((t) => {
        const secs = Number(t.duration) || 0;
        const out = {
          id: pathOf(t.url) || `${t.artist.name}/_/${t.name}`,
          title: t.name,
          artists: [{ id: t.artist.name, name: t.artist.name, ...(MBID.test(t.artist.mbid ?? "") ? { mbid: t.artist.mbid } : {}) }],
          url: t.url,
        };
        if (secs) out.durationMs = secs * 1000;
        if (MBID.test(t.mbid ?? "")) out.mbid = t.mbid;
        return out;
      });
    host.cache.set(key, tracks, tracks.length ? 7 * DAY : DAY);
  }
  return tracks;
}

async function similarArtists(query, limit) {
  const artist = String(query.artist ?? query.id ?? "").trim();
  if (!artist) return [];
  const key = `simartist:${artist.toLowerCase()}|${limit}`;
  let artists = host.cache.get(key);
  if (!Array.isArray(artists)) {
    const body = await call("artist.getSimilar", { artist, limit });
    artists = list(body?.similarartists?.artist)
      .filter((a) => a?.name)
      .map((a) => ({ id: a.name, name: a.name, ...(MBID.test(a.mbid ?? "") ? { mbid: a.mbid } : {}) }));
    host.cache.set(key, artists, artists.length ? 7 * DAY : DAY);
  }
  return artists;
}

export async function related(query) {
  const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
  if (query.type === "track") return { tracks: await similarSongs(query, limit) };
  if (query.type === "artist") return { artists: await similarArtists(query, limit) };
  return {};
}
