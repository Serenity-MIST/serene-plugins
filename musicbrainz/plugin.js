/// <reference path="../../types/serene-plugin.d.ts" />
// MusicBrainz metadata provider. https://musicbrainz.org/doc/MusicBrainz_API
// Ids used by this plugin: tracks = recording MBID, albums = release-group MBID,
// artists = artist MBID. Rate limit: 1 request/second (enforced by the host).

const API = "https://musicbrainz.org/ws/2";
const CAA = "https://coverartarchive.org";

async function mb(path, params = {}) {
  const q = Object.entries({ ...params, fmt: "json" })
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const url = `${API}/${path}?${q}`;
  const hit = host.cache.get(url);
  if (hit !== undefined) return hit;
  const res = await host.fetch(url, { headers: { accept: "application/json" }, timeoutMs: 15000 });
  if (res.status === 404) {
    host.cache.set(url, null, CACHE_MISS_TTL);
    return null;
  }
  if (res.status === 503) throw Object.assign(new Error("MusicBrainz is rate limiting"), { code: "rate_limited" });
  if (!res.ok) throw Object.assign(new Error(`MusicBrainz HTTP ${res.status}`), { code: "bad_response" });
  const body = res.json();
  // Searches change as the database grows; entity lookups barely change.
  host.cache.set(url, body, path.includes("/") ? CACHE_LOOKUP_TTL : CACHE_SEARCH_TTL);
  return body;
}

const CACHE_SEARCH_TTL = 24 * 3600;
const CACHE_LOOKUP_TTL = 7 * 24 * 3600;
const CACHE_MISS_TTL = 6 * 3600;

// Lucene query escaping for MusicBrainz search.
function lq(s) {
  return '"' + String(s).replace(/([\\"])/g, "\\$1") + '"';
}

function artistsFromCredit(credit) {
  return (credit ?? []).map((c) => ({ id: c.artist?.id, mbid: c.artist?.id, name: c.name || c.artist?.name }));
}

function rgArtwork(rgId) {
  return rgId
    ? [
        { url: `${CAA}/release-group/${rgId}/front-500`, width: 500, height: 500 },
        { url: `${CAA}/release-group/${rgId}/front-1200`, width: 1200, height: 1200 },
      ]
    : undefined;
}

function albumType(rg) {
  const primary = (rg?.["primary-type"] || "").toLowerCase();
  const secondary = (rg?.["secondary-types"] || []).map((s) => s.toLowerCase());
  if (secondary.includes("compilation")) return "compilation";
  if (secondary.includes("live")) return "live";
  if (secondary.includes("soundtrack")) return "soundtrack";
  if (primary === "album" || primary === "single" || primary === "ep") return primary;
  return primary ? "other" : undefined;
}

function genresOf(obj) {
  const g = (obj?.genres ?? []).slice().sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  return g.length ? g.map((x) => x.name) : undefined;
}

// Pick the release most people mean: official, earliest, prefer albums over compilations.
function bestRelease(releases) {
  if (!releases?.length) return undefined;
  const score = (r) => {
    const rg = r["release-group"] ?? {};
    let s = 0;
    if (r.status === "Official") s += 4;
    if ((rg["primary-type"] || "") === "Album") s += 2;
    if ((rg["secondary-types"] || []).length === 0) s += 2;
    return s;
  };
  return releases.slice().sort((a, b) => score(b) - score(a) || String(a.date || "9999").localeCompare(String(b.date || "9999")))[0];
}

function recordingToTrack(r) {
  const rel = bestRelease(r.releases);
  const rg = rel?.["release-group"];
  const media = rel?.media?.[0];
  return {
    id: r.id,
    mbid: r.id,
    title: r.title,
    artists: artistsFromCredit(r["artist-credit"]),
    album: rel ? { id: rg?.id, mbid: rg?.id, title: rel.title, artwork: rgArtwork(rg?.id) } : undefined,
    durationMs: r.length ?? undefined,
    isrc: r.isrcs?.[0],
    releaseDate: r["first-release-date"] || rel?.date || undefined,
    trackNumber: media?.track?.[0]?.number ? Number(media.track[0].number) || undefined : undefined,
    genres: genresOf(r),
    artwork: rgArtwork(rg?.id),
    url: `https://musicbrainz.org/recording/${r.id}`,
  };
}

function rgToAlbum(rg) {
  return {
    id: rg.id,
    mbid: rg.id,
    title: rg.title,
    artists: artistsFromCredit(rg["artist-credit"]),
    type: albumType(rg),
    releaseDate: rg["first-release-date"] || undefined,
    genres: genresOf(rg),
    artwork: rgArtwork(rg.id),
    url: `https://musicbrainz.org/release-group/${rg.id}`,
  };
}

function artistToArtist(a) {
  return {
    id: a.id,
    mbid: a.id,
    name: a.name,
    genres: genresOf(a),
    url: `https://musicbrainz.org/artist/${a.id}`,
  };
}

export async function search(query) {
  const limit = Math.min(query.limit ?? 10, 50);
  const offset = query.offset ?? 0;
  const out = {};

  if (query.types.includes("track")) {
    if (query.isrc) {
      const res = await mb(`isrc/${encodeURIComponent(query.isrc.toUpperCase())}`, { inc: "artist-credits+releases+isrcs" });
      out.tracks = (res?.recordings ?? []).slice(0, limit).map(recordingToTrack);
    } else {
      const parts = [];
      if (query.title) parts.push(`recording:${lq(query.title)}`);
      if (query.artist) parts.push(`artist:${lq(query.artist)}`);
      if (query.album) parts.push(`release:${lq(query.album)}`);
      if (query.durationMs) {
        const s = query.durationMs;
        parts.push(`dur:[${Math.max(0, s - 5000)} TO ${s + 5000}]`);
      }
      const q = parts.length ? parts.join(" AND ") : query.text;
      if (q) {
        const res = await mb("recording", { query: q, limit, offset });
        out.tracks = (res?.recordings ?? []).map(recordingToTrack);
      }
    }
  }
  const text = query.text ?? [query.album, query.artist].filter(Boolean).join(" ");
  if (query.types.includes("album") && text) {
    const q = query.album ? `releasegroup:${lq(query.album)}${query.artist ? ` AND artist:${lq(query.artist)}` : ""}` : text;
    const res = await mb("release-group", { query: q, limit, offset });
    out.albums = (res?.["release-groups"] ?? []).map(rgToAlbum);
  }
  if (query.types.includes("artist") && (query.artist || query.text)) {
    const res = await mb("artist", { query: query.artist ? `artist:${lq(query.artist)}` : query.text, limit, offset });
    out.artists = (res?.artists ?? []).map(artistToArtist);
  }
  if (query.types.includes("playlist")) out.playlists = [];
  return out;
}

export async function getTrack(id) {
  const r = await mb(`recording/${id}`, {
    inc: "artist-credits+releases+release-groups+isrcs+genres+artist-rels+work-rels+work-level-rels",
  });
  if (!r) return null;
  const track = recordingToTrack(r);

  // Credits: producers/performers/engineers on the recording, writers on the work.
  const credits = [];
  const seen = new Set();
  const add = (name, role, detail, mbid) => {
    const key = `${role}|${name}|${detail ?? ""}`;
    if (!name || seen.has(key)) return;
    seen.add(key);
    credits.push({ name, role, detail, mbid });
  };
  const roleMap = { producer: "producer", engineer: "engineer", mix: "mixer", arranger: "arranger", vocal: "performer", instrument: "performer", performer: "performer", composer: "composer", lyricist: "lyricist", writer: "writer" };
  for (const rel of r.relations ?? []) {
    if (rel["target-type"] === "artist" && roleMap[rel.type]) {
      add(rel.artist?.name, roleMap[rel.type], rel.attributes?.join(", ") || undefined, rel.artist?.id);
    }
    if (rel["target-type"] === "work") {
      for (const wr of rel.work?.relations ?? []) {
        if (wr["target-type"] === "artist" && roleMap[wr.type]) add(wr.artist?.name, roleMap[wr.type], undefined, wr.artist?.id);
      }
    }
  }
  if (credits.length) track.credits = credits;
  return track;
}

export async function getAlbum(id) {
  const rg = await mb(`release-group/${id}`, { inc: "artist-credits+releases+genres" });
  if (!rg) return null;
  const album = rgToAlbum(rg);
  const rel = bestRelease((rg.releases ?? []).map((r) => ({ ...r, "release-group": rg })));
  if (rel) {
    const full = await mb(`release/${rel.id}`, { inc: "recordings+artist-credits+isrcs+labels" });
    if (full) {
      album.upc = full.barcode || undefined;
      album.label = full["label-info"]?.[0]?.label?.name;
      album.tracks = [];
      (full.media ?? []).forEach((m, di) => {
        for (const t of m.tracks ?? []) {
          const rec = t.recording ?? {};
          album.tracks.push({
            id: rec.id,
            mbid: rec.id,
            title: t.title || rec.title,
            artists: artistsFromCredit(t["artist-credit"] ?? rec["artist-credit"]),
            album: { id: rg.id, mbid: rg.id, title: rg.title },
            durationMs: t.length ?? rec.length ?? undefined,
            isrc: rec.isrcs?.[0],
            trackNumber: Number(t.number) || t.position,
            discNumber: m.position ?? di + 1,
            artwork: album.artwork,
          });
        }
      });
      album.trackCount = album.tracks.length;
    }
  }
  return album;
}

export async function getArtist(id) {
  const a = await mb(`artist/${id}`, { inc: "genres" });
  if (!a) return null;
  const artist = artistToArtist(a);
  const groups = await mb("release-group", { artist: id, type: "album|ep|single", limit: 50 });
  artist.albums = (groups?.["release-groups"] ?? [])
    .map((rg) => ({ ...rgToAlbum(rg), artists: [{ id: a.id, mbid: a.id, name: a.name }] }))
    .sort((x, y) => String(y.releaseDate || "").localeCompare(String(x.releaseDate || "")));
  return artist;
}

export async function newReleases(query) {
  const since = query.since;
  const out = [];
  for (const ref of (query.artists ?? []).slice(0, 25)) {
    const mbid = ref.mbid ?? ref.id;
    if (!mbid || !/^[0-9a-f-]{36}$/.test(mbid)) continue;
    // Search lets us filter by date server-side, unlike browse.
    const res = await mb("release-group", {
      query: `arid:${mbid} AND firstreleasedate:[${since} TO *]`,
      limit: 25,
    });
    for (const rg of res?.["release-groups"] ?? []) {
      if ((rg["first-release-date"] || "") >= since) out.push(rgToAlbum(rg));
    }
  }
  out.sort((a, b) => String(b.releaseDate).localeCompare(String(a.releaseDate)));
  return out.slice(0, query.limit ?? 50);
}
