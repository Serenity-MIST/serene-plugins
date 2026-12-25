/// <reference path="../../plugin-sdk/types/serene-plugin.d.ts" />
// ListenBrainz "Better picks": similar songs and similar artists from what
// ListenBrainz listeners play together. Free and open, no key needed.
//
// The core calls `related` with a song's title and artist (or an artist's
// name). This plugin finds the song's MusicBrainz recording id through
// ListenBrainz's own search, then asks ListenBrainz Labs for songs people play
// in the same listening sessions. Artist ids come from MusicBrainz search and
// are kept for 30 days.
//
// Ids: MusicBrainz ids (recording ids for tracks, artist ids for artists).

const LABS = "https://labs.api.listenbrainz.org";
const MB = "https://musicbrainz.org/ws/2";
const UA = "SerenePlugins/1.0 ( https://github.com/Serenity-MIST/serene-plugins )";
// The datasets ListenBrainz Labs serves (both use 7500 days of listening).
const SONG_ALGO = "session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30";
const ARTIST_ALGO = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";

const DAY = 24 * 3600;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

async function getJson(url) {
  const res = await host.fetch(url, { headers: { accept: "application/json", "user-agent": UA }, timeoutMs: 15000 });
  if (res.status === 429 || res.status === 503) throw fail("rate_limited", `${res.status}: the server is busy`);
  if (!res.ok) throw fail("bad_response", `HTTP ${res.status}`);
  try {
    return res.json();
  } catch {
    throw fail("bad_response", "not JSON");
  }
}

// "Come Together - Remastered 2009", "... - 2019 Remaster"
const REMASTER_TAIL = /\s+-\s+[^-]*remaster.*$/i;

function norm(s) {
  return String(s ?? "")
    .replace(REMASTER_TAIL, "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s*[([][^)\]]*(feat|ft\.|with |remaster)[^)\]]*[)\]]/gi, "")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function cached(key) {
  return host.cache.get(key);
}

/**
 * Up to 3 MusicBrainz recording ids for title + artist, through ListenBrainz's
 * search. A song has many recordings (album, single, compilations), and only
 * the well-played ones have listening data.
 */
async function recordingIds(title, artist) {
  const key = `recs:${norm(artist)}|${norm(title)}`;
  const hit = cached(key);
  if (Array.isArray(hit)) return hit;
  // The search does badly with "(feat. ...)" and remaster tags, so leave them out.
  const plain = String(title)
    .replace(/\s*[([][^)\]]*(feat|ft\.|with |remaster)[^)\]]*[)\]]/gi, "")
    .replace(REMASTER_TAIL, "")
    .trim();
  const q = encodeURIComponent(`${artist ?? ""} ${plain}`.trim());
  const rows = await getJson(`${LABS}/recording-search/json?query=${q}`);
  const t = norm(title);
  const a = norm(artist);
  const ids = (Array.isArray(rows) ? rows : [])
    .filter((r) => norm(r.recording_name) === t && (!a || norm(r.artist_credit_name).includes(a)))
    .map((r) => r.recording_mbid)
    .filter((id) => UUID.test(id ?? ""))
    .slice(0, 3);
  host.cache.set(key, ids, ids.length ? 30 * DAY : DAY);
  return ids;
}

/** Songs played in the same sessions as one recording (cached). */
async function similarRows(id) {
  const key = `simrec:${id}`;
  let rows = cached(key);
  if (!Array.isArray(rows)) {
    rows = await getJson(`${LABS}/similar-recordings/json?recording_mbids=${id}&algorithm=${SONG_ALGO}`);
    if (!Array.isArray(rows)) rows = [];
    host.cache.set(key, rows, rows.length ? 7 * DAY : DAY);
  }
  return rows;
}

/** MusicBrainz artist id for a name (exact name, score 90 or more). */
async function artistId(name) {
  const key = `artist:${norm(name)}`;
  const hit = cached(key);
  if (hit !== undefined) return hit;
  const q = encodeURIComponent(`artist:"${String(name).replace(/"/g, "")}"`);
  const body = await getJson(`${MB}/artist/?query=${q}&limit=5&fmt=json`);
  const want = norm(name);
  const a = (body?.artists ?? []).find((x) => Number(x.score) >= 90 && norm(x.name) === want);
  const id = a && UUID.test(a.id) ? a.id : null;
  host.cache.set(key, id, id ? 30 * DAY : DAY);
  return id;
}

function coverOf(r) {
  if (!r.caa_id || !UUID.test(r.caa_release_mbid ?? "")) return undefined;
  return [{ url: `https://coverartarchive.org/release/${r.caa_release_mbid}/${r.caa_id}-500.jpg`, width: 500, height: 500 }];
}

async function similarSongs(query, limit) {
  const ids = UUID.test(query.id ?? "") ? [query.id] : query.title ? await recordingIds(query.title, query.artist) : [];
  // The first recording that has listening data wins.
  let rows = [];
  for (const id of ids) {
    rows = await similarRows(id);
    if (rows.length) break;
  }
  const seen = new Set(ids);
  const out = [];
  for (const r of rows) {
    if (!UUID.test(r.recording_mbid ?? "") || seen.has(r.recording_mbid) || !r.recording_name) continue;
    seen.add(r.recording_mbid);
    out.push({
      id: r.recording_mbid,
      mbid: r.recording_mbid,
      title: r.recording_name,
      artists: [{ name: r.artist_credit_name || "Unknown artist" }],
      album: r.release_name ? { id: r.release_mbid, title: r.release_name, mbid: r.release_mbid } : undefined,
      artwork: coverOf(r),
      url: `https://musicbrainz.org/recording/${r.recording_mbid}`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function similarArtists(query, limit) {
  const name = query.artist;
  const id = UUID.test(query.id ?? "") ? query.id : name ? await artistId(name) : null;
  if (!id) return [];
  const key = `simart:${id}`;
  let rows = cached(key);
  if (!Array.isArray(rows)) {
    rows = await getJson(`${LABS}/similar-artists/json?artist_mbids=${id}&algorithm=${ARTIST_ALGO}`);
    if (!Array.isArray(rows)) rows = [];
    host.cache.set(key, rows, rows.length ? 7 * DAY : DAY);
  }
  return rows
    .filter((r) => UUID.test(r.artist_mbid ?? "") && r.artist_mbid !== id && r.name)
    .slice(0, limit)
    .map((r) => ({ id: r.artist_mbid, name: r.name, mbid: r.artist_mbid }));
}

export async function related(query) {
  const limit = Math.min(Math.max(1, query.limit ?? 20), 100);
  if (query.type === "track") return { tracks: await similarSongs(query, limit) };
  if (query.type === "artist") return { artists: await similarArtists(query, limit) };
  return {};
}
