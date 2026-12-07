/// <reference path="../../types/serene-plugin.d.ts" />
// Deezer metadata provider. https://developers.deezer.com/api
// Ids: Deezer's numeric ids as strings. Limit: 50 requests / 5 s per IP.

const API = "https://api.deezer.com";

// Cache: searches and charts 1 day, entity lookups 7 days, "not found" 6 hours.
const TTL = { search: 24 * 3600, lookup: 7 * 24 * 3600, miss: 6 * 3600 };

async function dz(path) {
  const url = `${API}/${path}`;
  const hit = host.cache.get(url);
  if (hit !== undefined) return hit;
  const res = await host.fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw Object.assign(new Error(`Deezer HTTP ${res.status}`), { code: "bad_response" });
  const body = res.json();
  if (!body?.error) {
    host.cache.set(url, body, /^(search|artist\/\d+\/(radio|top|albums))/.test(path) ? TTL.search : TTL.lookup);
    return body;
  }
  // code 800 = no data (not found); 4 = quota
  if (body.error.code === 800) {
    host.cache.set(url, null, TTL.miss);
    return null;
  }
  if (body.error.code === 4) throw Object.assign(new Error("Deezer quota exceeded"), { code: "rate_limited" });
  throw Object.assign(new Error(`Deezer: ${body.error.message}`), { code: "bad_response" });
}

function covers(obj, kind = "cover") {
  const out = [];
  for (const [size, px] of [["medium", 250], ["big", 500], ["xl", 1000]]) {
    const url = obj?.[`${kind}_${size}`];
    if (url) out.push({ url, width: px, height: px });
  }
  return out.length ? out : undefined;
}

function artistRef(a) {
  return a ? { id: String(a.id), name: a.name } : undefined;
}

function albumType(t) {
  return { album: "album", single: "single", ep: "ep", compile: "compilation" }[t] ?? (t ? "other" : undefined);
}

function toTrack(t, albumOverride) {
  const album = albumOverride ?? t.album;
  const artists = t.contributors?.length ? t.contributors.map(artistRef) : [artistRef(t.artist)].filter(Boolean);
  return {
    id: String(t.id),
    title: t.title,
    artists,
    album: album ? { id: String(album.id), title: album.title, upc: album.upc || undefined, artwork: covers(album) } : undefined,
    durationMs: t.duration ? t.duration * 1000 : undefined,
    isrc: t.isrc || undefined,
    trackNumber: t.track_position || undefined,
    discNumber: t.disk_number || undefined,
    explicit: t.explicit_lyrics ?? undefined,
    releaseDate: t.release_date || album?.release_date || undefined,
    bpm: t.bpm ? Math.round(t.bpm) : undefined,
    artwork: covers(album),
    url: t.link,
  };
}

function toAlbum(a) {
  return {
    id: String(a.id),
    title: a.title,
    artists: a.contributors?.length ? a.contributors.map(artistRef) : [artistRef(a.artist)].filter(Boolean),
    type: albumType(a.record_type),
    releaseDate: a.release_date || undefined,
    trackCount: a.nb_tracks || undefined,
    upc: a.upc || undefined,
    label: a.label || undefined,
    genres: a.genres?.data?.map((g) => g.name),
    artwork: covers(a),
    url: a.link,
  };
}

function toArtist(a) {
  return { id: String(a.id), name: a.name, artwork: covers(a, "picture"), url: a.link };
}

function toPlaylist(p) {
  return {
    id: String(p.id),
    title: p.title,
    description: p.description || undefined,
    owner: p.creator?.name ?? p.user?.name,
    trackCount: p.nb_tracks,
    artwork: covers(p, "picture"),
    url: p.link,
  };
}

const q = (s) => encodeURIComponent(s);

export async function search(query) {
  const limit = Math.min(query.limit ?? 20, 100);
  const index = query.offset ?? 0;
  const out = {};

  if (query.types.includes("track")) {
    if (query.isrc) {
      const t = await dz(`track/isrc:${q(query.isrc.toUpperCase())}`);
      out.tracks = t ? [toTrack(t)] : [];
    } else {
      const adv = [];
      if (query.title) adv.push(`track:"${query.title}"`);
      if (query.artist) adv.push(`artist:"${query.artist}"`);
      if (query.album) adv.push(`album:"${query.album}"`);
      if (query.durationMs) {
        const s = Math.round(query.durationMs / 1000);
        adv.push(`dur_min:${s - 4} dur_max:${s + 4}`);
      }
      const term = adv.length ? adv.join(" ") : query.text;
      if (term) {
        const res = await dz(`search/track?q=${q(term)}&limit=${limit}&index=${index}`);
        out.tracks = (res?.data ?? []).map((t) => toTrack(t));
      }
    }
  }
  const text = query.text ?? [query.album ?? query.title, query.artist].filter(Boolean).join(" ");
  if (query.types.includes("album") && text) {
    const res = await dz(`search/album?q=${q(text)}&limit=${limit}&index=${index}`);
    out.albums = (res?.data ?? []).map(toAlbum);
  }
  if (query.types.includes("artist") && (query.artist || query.text)) {
    const res = await dz(`search/artist?q=${q(query.artist ?? query.text)}&limit=${limit}&index=${index}`);
    out.artists = (res?.data ?? []).map(toArtist);
  }
  if (query.types.includes("playlist") && query.text) {
    const res = await dz(`search/playlist?q=${q(query.text)}&limit=${limit}&index=${index}`);
    out.playlists = (res?.data ?? []).map(toPlaylist);
  }
  return out;
}

export async function getTrack(id) {
  const t = await dz(`track/${q(id)}`);
  if (!t) return null;
  const track = toTrack(t);
  if (t.contributors?.length) {
    track.credits = t.contributors.map((c) => ({ name: c.name, role: c.role === "Featured" ? "featured" : "performer" }));
  }
  return track;
}

export async function getAlbum(id) {
  const a = await dz(`album/${q(id)}`);
  if (!a) return null;
  const album = toAlbum(a);
  let tracks = a.tracks?.data ?? [];
  // The album object embeds at most ~25-50 tracks; page the rest.
  if (a.nb_tracks > tracks.length) {
    const rest = await dz(`album/${q(id)}/tracks?limit=500&index=0`);
    if (rest?.data?.length) tracks = rest.data;
  }
  album.tracks = tracks.map((t) => toTrack(t, a));
  return album;
}

export async function getArtist(id) {
  const [a, top, albums, related] = await Promise.all([
    dz(`artist/${q(id)}`),
    dz(`artist/${q(id)}/top?limit=10`),
    dz(`artist/${q(id)}/albums?limit=100`),
    dz(`artist/${q(id)}/related?limit=20`),
  ]);
  if (!a) return null;
  const artist = toArtist(a);
  artist.topTracks = (top?.data ?? []).map((t) => toTrack(t));
  artist.albums = (albums?.data ?? []).map((al) => ({ ...toAlbum(al), artists: [{ id: String(a.id), name: a.name }] }));
  artist.similar = (related?.data ?? []).map(artistRef);
  return artist;
}

export async function getPlaylist(id) {
  const p = await dz(`playlist/${q(id)}`);
  if (!p) return null;
  const pl = toPlaylist(p);
  pl.tracks = (p.tracks?.data ?? []).map((t) => toTrack(t));
  return pl;
}

// Seeds can arrive without a Deezer id (a song or artist only known from
// another provider). Deezer answers `track/` or `artist/` with an error then,
// so look the id up by name first.
async function deezerTrackId(query) {
  if (/^\d+$/.test(query.id ?? "")) return String(query.id);
  if (!query.title) return null;
  // Plain text search: Deezer's field syntax is fuzzy on titles with commas.
  const res = await dz(`search/track?q=${q([query.artist, query.title].filter(Boolean).join(" "))}&limit=5`);
  const want = (query.artist ?? "").toLowerCase();
  const hits = res?.data ?? [];
  const best = hits.find((t) => want && String(t.artist?.name ?? "").toLowerCase() === want) ?? hits[0];
  return best ? String(best.id) : null;
}

async function deezerArtistId(query) {
  if (/^\d+$/.test(query.id ?? "")) return String(query.id);
  if (!query.artist) return null;
  const res = await dz(`search/artist?q=${q(query.artist)}&limit=1`);
  return res?.data?.[0] ? String(res.data[0].id) : null;
}

export async function related(query) {
  const limit = query.limit ?? 25;
  if (query.type === "artist") {
    const id = await deezerArtistId(query);
    if (!id) return { artists: [], tracks: [] };
    const res = await dz(`artist/${q(id)}/related?limit=${limit}`);
    const radio = await dz(`artist/${q(id)}/radio?limit=${limit}`);
    return { artists: (res?.data ?? []).map(artistRef), tracks: (radio?.data ?? []).map((t) => toTrack(t)) };
  }
  if (query.type === "track") {
    const id = await deezerTrackId(query);
    if (!id) return { tracks: [] };
    const t = await dz(`track/${q(id)}`);
    if (!t?.artist?.id) return { tracks: [] };
    const radio = await dz(`artist/${t.artist.id}/radio?limit=${limit + 5}`);
    return { tracks: (radio?.data ?? []).filter((x) => String(x.id) !== id).slice(0, limit).map((x) => toTrack(x)) };
  }
  if (query.type === "album") {
    if (!/^\d+$/.test(query.id ?? "")) return { tracks: [] };
    const a = await dz(`album/${q(query.id)}`);
    if (!a?.artist?.id) return { tracks: [] };
    return related({ type: "artist", id: String(a.artist.id), limit });
  }
  return {};
}

export async function newReleases(query) {
  const out = [];
  for (const ref of (query.artists ?? []).slice(0, 50)) {
    let id = ref.id && /^\d+$/.test(ref.id) ? ref.id : null;
    if (!id && ref.name) {
      const s = await dz(`search/artist?q=${q(ref.name)}&limit=1`);
      const hit = s?.data?.[0];
      if (hit && hit.name.toLowerCase() === ref.name.toLowerCase()) id = String(hit.id);
    }
    if (!id) continue;
    const res = await dz(`artist/${id}/albums?limit=50`);
    for (const al of res?.data ?? []) {
      if ((al.release_date || "") >= query.since) out.push({ ...toAlbum(al), artists: [{ id, name: ref.name }] });
    }
  }
  out.sort((a, b) => String(b.releaseDate).localeCompare(String(a.releaseDate)));
  return out.slice(0, query.limit ?? 50);
}
