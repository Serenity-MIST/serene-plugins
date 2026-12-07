/// <reference path="../../types/serene-plugin.d.ts" />
// Example source plugin: the Internet Archive.
//
// A source plugin finds playable items and turns its own track ids into
// stream URLs. Here an "album" is an archive.org item (one concert or one
// netlabel release) and a "track" is one audio file inside it.
//
// Track id format: "<item identifier>/<file name>". Ids are opaque to the
// core: it only stores them and hands them back to resolveStream.

const SEARCH = "https://archive.org/advancedsearch.php";
const META = "https://archive.org/metadata";

const AUDIO_FORMATS = {
  Flac: { format: "flac", kbps: undefined, quality: "lossless" },
  "VBR MP3": { format: "mp3", kbps: 192, quality: "normal" },
  "128Kbps MP3": { format: "mp3", kbps: 128, quality: "low" },
  "64Kbps MP3": { format: "mp3", kbps: 64, quality: "low" },
  "Ogg Vorbis": { format: "ogg", kbps: 160, quality: "normal" },
};

function first(v) {
  return Array.isArray(v) ? v[0] : v;
}

async function getJson(url) {
  const hit = host.cache.get(url);
  if (hit !== undefined) return hit;
  const res = await host.fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw Object.assign(new Error(`archive.org HTTP ${res.status}`), { code: "bad_response" });
  const body = res.json();
  // Item metadata rarely changes; searches can.
  host.cache.set(url, body, url.startsWith(META) ? 7 * 24 * 3600 : 3600);
  return body;
}

function itemArtwork(identifier) {
  return [{ url: `https://archive.org/services/img/${identifier}` }];
}

export async function search(query) {
  const text = query.text ?? [query.title, query.artist].filter(Boolean).join(" ");
  const out = {};
  if (!text) return out;
  const collection = String(host.settings.collection || "etree");
  // The Live Music Archive files its concerts as mediatype "etree", not "audio".
  const q = `(${text}) AND mediatype:(audio OR etree) AND collection:${collection}`;
  const rows = Math.min(query.limit ?? 20, 50);
  const page = Math.floor((query.offset ?? 0) / rows) + 1;
  const url =
    `${SEARCH}?q=${encodeURIComponent(q)}` +
    ["identifier", "title", "creator", "date"].map((f) => `&fl[]=${f}`).join("") +
    `&rows=${rows}&page=${page}&output=json`;
  const docs = (await getJson(url)).response?.docs ?? [];

  const albums = docs.map((d) => ({
    id: d.identifier,
    title: first(d.title) ?? d.identifier,
    artists: [{ name: first(d.creator) ?? "Unknown artist" }],
    releaseDate: d.date ? String(d.date).slice(0, 10) : undefined,
    artwork: itemArtwork(d.identifier),
    url: `https://archive.org/details/${d.identifier}`,
  }));
  if (query.types.includes("album")) out.albums = albums;
  if (query.types.includes("artist")) out.artists = [];
  if (query.types.includes("playlist")) out.playlists = [];
  if (query.types.includes("track")) {
    // Archive search is per item, not per file. Expand the top item into its tracks
    // so a song search returns something playable.
    const top = albums[0] ? await getAlbum(albums[0].id) : null;
    out.tracks = (top?.tracks ?? []).slice(0, rows);
  }
  return out;
}

export async function getAlbum(id) {
  const m = await getJson(`${META}/${encodeURIComponent(id)}`);
  if (!m?.metadata) return null;
  const md = m.metadata;
  const artist = first(md.creator) ?? "Unknown artist";
  // One entry per original recording; prefer the original file's tags.
  const originals = (m.files ?? []).filter((f) => f.source === "original" && AUDIO_FORMATS[f.format]);
  const derived = (m.files ?? []).filter((f) => AUDIO_FORMATS[f.format]);
  const files = (originals.length ? originals : derived)
    .filter((f, i, arr) => arr.findIndex((g) => baseName(g.name) === baseName(f.name)) === i)
    .sort((a, b) => (Number(a.track) || 0) - (Number(b.track) || 0) || a.name.localeCompare(b.name));
  const album = {
    id,
    title: first(md.title) ?? id,
    artists: [{ name: artist }],
    releaseDate: md.date ? String(md.date).slice(0, 10) : undefined,
    artwork: itemArtwork(id),
    url: `https://archive.org/details/${id}`,
  };
  album.tracks = files.map((f, i) => ({
    id: `${id}/${f.name}`,
    title: f.title || baseName(f.name),
    artists: [{ name: f.creator || f.artist || artist }],
    album: { id, title: album.title },
    durationMs: parseLength(f.length),
    trackNumber: Number(f.track) || i + 1,
    artwork: album.artwork,
  }));
  album.trackCount = album.tracks.length;
  return album;
}

function baseName(name) {
  return String(name).replace(/\.[^.]+$/, "").replace(/^.*\//, "");
}

function parseLength(len) {
  if (!len) return undefined;
  if (String(len).includes(":")) return String(len).split(":").map(Number).reduce((a, n) => a * 60 + n, 0) * 1000;
  const s = Number(len);
  return Number.isFinite(s) ? Math.round(s * 1000) : undefined;
}

export async function resolveStream(request) {
  const slash = request.id.indexOf("/");
  if (slash < 0) return null;
  const identifier = request.id.slice(0, slash);
  const name = request.id.slice(slash + 1);
  const m = await getJson(`${META}/${encodeURIComponent(identifier)}`);
  const want = baseName(name);
  const candidates = (m.files ?? []).filter((f) => AUDIO_FORMATS[f.format] && baseName(f.name) === want);
  if (!candidates.length) return null;

  // Pick the file closest to the requested quality.
  const order = { lossless: ["Flac", "VBR MP3", "Ogg Vorbis", "128Kbps MP3"], high: ["VBR MP3", "Ogg Vorbis", "Flac", "128Kbps MP3"], normal: ["VBR MP3", "Ogg Vorbis", "128Kbps MP3", "Flac"], low: ["64Kbps MP3", "128Kbps MP3", "VBR MP3", "Ogg Vorbis", "Flac"] }[request.quality] ?? ["VBR MP3"];
  candidates.sort((a, b) => order.indexOf(a.format) - order.indexOf(b.format));
  const f = candidates.find((c) => order.includes(c.format)) ?? candidates[0];
  const info = AUDIO_FORMATS[f.format];
  const path = f.name.split("/").map(encodeURIComponent).join("/");
  return {
    url: `https://archive.org/download/${encodeURIComponent(identifier)}/${path}`,
    format: info.format,
    bitrateKbps: info.kbps,
    // archive.org download links don't expire.
  };
}
