/// <reference path="../../types/serene-plugin.d.ts" />
// LRCLIB lyrics provider. https://lrclib.net/docs

const API = "https://lrclib.net/api";

function qs(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
}

async function get(path, params) {
  const url = `${API}/${path}?${qs(params)}`;
  const hit = host.cache.get(url);
  if (hit !== undefined) return hit;
  const res = await host.fetch(url, { headers: { accept: "application/json" } });
  if (res.status === 404) {
    // Lyrics get added over time, so retry misses after a day.
    host.cache.set(url, null, 24 * 3600);
    return null;
  }
  if (!res.ok) throw Object.assign(new Error(`LRCLIB HTTP ${res.status}`), { code: "bad_response" });
  const body = res.json();
  host.cache.set(url, body, 30 * 24 * 3600);
  return body;
}

function toLyrics(r) {
  if (!r) return null;
  if (r.instrumental) return { instrumental: true };
  if (!r.syncedLyrics && !r.plainLyrics) return null;
  return { synced: r.syncedLyrics || undefined, plain: r.plainLyrics || undefined, instrumental: false };
}

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\(.*?\)|\[.*?\]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function getLyrics(query) {
  const seconds = query.durationMs ? Math.round(query.durationMs / 1000) : undefined;

  // 1. Exact signature lookup (needs duration; LRCLIB matches within ±2 s).
  if (seconds) {
    const exact = await get("get", {
      track_name: query.title,
      artist_name: query.artist,
      album_name: query.album,
      duration: seconds,
    });
    const l = toLyrics(exact);
    if (l) return l;
  }

  // 2. Search and pick the closest match, preferring synced lyrics.
  const rows = (await get("search", { track_name: query.title, artist_name: query.artist })) ?? [];
  const t = norm(query.title);
  const a = norm(query.artist);
  const scored = rows
    .filter((r) => norm(r.trackName) === t || norm(r.trackName).includes(t) || t.includes(norm(r.trackName)))
    .filter((r) => !a || norm(r.artistName).includes(a) || a.includes(norm(r.artistName)))
    .map((r) => {
      let s = 0;
      if (r.syncedLyrics) s += 10;
      if (norm(r.trackName) === t) s += 5;
      if (seconds && r.duration) s -= Math.min(Math.abs(r.duration - seconds), 30);
      if (query.album && norm(r.albumName) === norm(query.album)) s += 2;
      return { r, s };
    })
    .filter(({ r }) => !seconds || !r.duration || Math.abs(r.duration - seconds) <= 10)
    .sort((x, y) => y.s - x.s);
  return toLyrics(scored[0]?.r ?? null);
}
