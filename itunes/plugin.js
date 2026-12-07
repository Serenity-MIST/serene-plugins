/// <reference path="../../types/serene-plugin.d.ts" />
// iTunes Search API metadata provider.
// Ids: iTunes trackId / collectionId / artistId as strings.
// Apple asks for roughly 20 calls per minute; the manifest's rateLimit enforces it.

const API = "https://itunes.apple.com";

function country() {
  const c = String(host.settings.country || host.env.country || "US").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : "US";
}

async function it(path, params) {
  const qs = Object.entries({ ...params, country: country() })
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const url = `${API}/${path}?${qs}`;
  const hit = host.cache.get(url);
  if (hit !== undefined) return hit;
  const res = await host.fetch(url, { headers: { accept: "application/json" } });
  if (res.status === 403 || res.status === 429) throw Object.assign(new Error("iTunes is rate limiting"), { code: "rate_limited" });
  if (!res.ok) throw Object.assign(new Error(`iTunes HTTP ${res.status}`), { code: "bad_response" });
  const results = res.json().results ?? [];
  // Apple's limit is tight (~20/min), so cache generously: searches 1 day, lookups 7 days.
  host.cache.set(url, results, path === "search" ? 24 * 3600 : 7 * 24 * 3600);
  return results;
}

// artworkUrl100 can be resized by rewriting the size in the path.
function art(url) {
  if (!url) return undefined;
  return [300, 600, 1200, 3000].map((px) => ({ url: url.replace(/\/\d+x\d+(bb)?\.(jpg|png|webp)$/, `/${px}x${px}bb.jpg`), width: px, height: px }));
}

function date(s) {
  return s ? s.slice(0, 10) : undefined;
}

function albumType(c) {
  const name = c.collectionName || "";
  if (/ - Single$/i.test(name)) return "single";
  if (/ - EP$/i.test(name)) return "ep";
  if (c.collectionType === "Compilation") return "compilation";
  return "album";
}

function cleanAlbumTitle(t) {
  return t ? t.replace(/ - (Single|EP)$/i, "") : t;
}

function toTrack(t) {
  return {
    id: String(t.trackId),
    title: t.trackName,
    artists: [{ id: t.artistId ? String(t.artistId) : undefined, name: t.artistName }],
    album: t.collectionId ? { id: String(t.collectionId), title: cleanAlbumTitle(t.collectionName), artwork: art(t.artworkUrl100) } : undefined,
    durationMs: t.trackTimeMillis || undefined,
    trackNumber: t.trackNumber || undefined,
    discNumber: t.discNumber || undefined,
    explicit: t.trackExplicitness ? t.trackExplicitness === "explicit" : undefined,
    releaseDate: date(t.releaseDate),
    genres: t.primaryGenreName ? [t.primaryGenreName] : undefined,
    artwork: art(t.artworkUrl100),
    url: t.trackViewUrl,
  };
}

function toAlbum(c) {
  return {
    id: String(c.collectionId),
    title: cleanAlbumTitle(c.collectionName),
    artists: [{ id: c.artistId ? String(c.artistId) : undefined, name: c.artistName }],
    type: albumType(c),
    releaseDate: date(c.releaseDate),
    trackCount: c.trackCount || undefined,
    genres: c.primaryGenreName ? [c.primaryGenreName] : undefined,
    artwork: art(c.artworkUrl100),
    url: c.collectionViewUrl,
  };
}

function toArtist(a) {
  return {
    id: String(a.artistId),
    name: a.artistName,
    genres: a.primaryGenreName ? [a.primaryGenreName] : undefined,
    url: a.artistLinkUrl,
  };
}

export async function search(query) {
  const limit = Math.min(query.limit ?? 20, 200);
  const out = {};
  const text = query.text ?? [query.title ?? query.album, query.artist].filter(Boolean).join(" ");
  if (!text) return out;

  if (query.types.includes("track")) {
    const rows = await it("search", { term: text, media: "music", entity: "song", limit });
    let tracks = rows.filter((r) => r.wrapperType === "track").map(toTrack);
    if (query.durationMs) {
      // Structured match: drop results whose length is far off.
      tracks = tracks.filter((t) => !t.durationMs || Math.abs(t.durationMs - query.durationMs) < 8000);
    }
    out.tracks = tracks;
  }
  if (query.types.includes("album")) {
    const rows = await it("search", { term: query.text ?? [query.album, query.artist].filter(Boolean).join(" "), media: "music", entity: "album", limit });
    out.albums = rows.filter((r) => r.wrapperType === "collection").map(toAlbum);
  }
  if (query.types.includes("artist")) {
    const rows = await it("search", { term: query.artist ?? text, media: "music", entity: "musicArtist", limit });
    out.artists = rows.filter((r) => r.wrapperType === "artist").map(toArtist);
  }
  if (query.types.includes("playlist")) out.playlists = [];
  return out;
}

export async function getTrack(id) {
  const rows = await it("lookup", { id });
  const t = rows.find((r) => r.wrapperType === "track");
  return t ? toTrack(t) : null;
}

export async function getAlbum(id) {
  const rows = await it("lookup", { id, entity: "song", limit: 200 });
  const c = rows.find((r) => r.wrapperType === "collection");
  if (!c) return null;
  const album = toAlbum(c);
  album.tracks = rows
    .filter((r) => r.wrapperType === "track")
    .sort((a, b) => (a.discNumber - b.discNumber) || (a.trackNumber - b.trackNumber))
    .map(toTrack);
  return album;
}

export async function getArtist(id) {
  const rows = await it("lookup", { id, entity: "album", limit: 100 });
  const a = rows.find((r) => r.wrapperType === "artist");
  if (!a) return null;
  const artist = toArtist(a);
  // iTunes has no artist photos; other providers fill artwork.
  artist.albums = rows.filter((r) => r.wrapperType === "collection").map(toAlbum);
  return artist;
}

export async function newReleases(query) {
  const ids = (query.artists ?? []).map((a) => a.id).filter((id) => id && /^\d+$/.test(id));
  if (!ids.length) return [];
  const out = [];
  // lookup accepts up to ~50 comma-separated ids.
  for (let i = 0; i < ids.length; i += 50) {
    const rows = await it("lookup", { id: ids.slice(i, i + 50).join(","), entity: "album", limit: 20, sort: "recent" });
    for (const r of rows) if (r.wrapperType === "collection" && date(r.releaseDate) >= query.since) out.push(toAlbum(r));
  }
  out.sort((a, b) => String(b.releaseDate).localeCompare(String(a.releaseDate)));
  return out.slice(0, query.limit ?? 50);
}
