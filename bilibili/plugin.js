/// <reference path="../../plugin-sdk/types/serene-plugin.d.ts" />
// Bilibili audio: plays the audio track of Bilibili videos. A "matcher" source:
// the core searches with a song's title and artist (or the user's search-box
// text), scores the results itself and calls resolveStream with the best id.
//
// Everything is anonymous: no login, no account cookies. Bilibili's risk
// control answers code -412 or -352 when it dislikes the caller; this plugin
// reports that as rate_limited and does nothing clever about it.
//
// Search: GET api.bilibili.com/x/web-interface/wbi/search/type, signed with
// Bilibili's "WBI" scheme (keys from the nav endpoint, an MD5 over the sorted
// query). Audio: the pagelist endpoint gives the cid, the playurl endpoint
// (DASH) gives the audio files. The CDN link needs no signature. (The view
// endpoint also gives the cid, but it answered HTTP 412 to every anonymous call
// in live checks while pagelist and playurl kept working, so it is not used.)
//
// Track id: the video's bvid ("BV" plus 10 characters).
// Every result is a user upload, so `kind` comes from title words and is never
// official_audio.

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const API = "https://api.bilibili.com";
const REQUEST_HEADERS = { "user-agent": BROWSER_UA, referer: "https://www.bilibili.com/", accept: "application/json" };
const STREAM_HEADERS = { "user-agent": BROWSER_UA, referer: "https://www.bilibili.com/" };

const REQUEST_TIMEOUT_MS = 15000;
const WBI_TTL = 12 * 3600;
const SEARCH_TTL = 6 * 3600;
const EMPTY_TTL = 1800;
const CID_TTL = 24 * 3600;
const STREAM_MARGIN_S = 600;
const DEFAULT_STREAM_MS = 3600 * 1000;
const MAX_MIX_SECONDS = 20 * 60;

const BVID = /^BV[0-9A-Za-z]{10}$/;
// Index table that mixes the two WBI keys into one 32-character key.
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];
// Audio ids on Bilibili's DASH list (about 48, 96 and 150 kbps).
const AUDIO_LOW = 30216;
const AUDIO_NORMAL = 30232;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---------------------------------------------------------------------------
// MD5 (RFC 1321), written for this plugin: the sandbox has no crypto.
// ---------------------------------------------------------------------------

const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
const MD5_S = [
  [7, 12, 17, 22],
  [5, 9, 14, 20],
  [4, 11, 16, 23],
  [6, 10, 15, 21],
].flatMap((r) => [...r, ...r, ...r, ...r]);

function utf8Bytes(text) {
  const out = [];
  for (const ch of String(text)) {
    let cp = ch.codePointAt(0);
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd; // lone surrogate
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

/** Lower-case hex MD5 of a string (UTF-8). */
function md5(text) {
  const bytes = utf8Bytes(text);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 8; i++) bytes.push(i < 4 ? (bitLen >>> (8 * i)) & 255 : 0);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  for (let off = 0; off < bytes.length; off += 64) {
    const m = [];
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      m.push((bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) >>> 0);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + m[g]) >>> 0;
      const rot = MD5_S[i];
      a = d;
      d = c;
      c = b;
      b = (b + ((sum << rot) | (sum >>> (32 - rot)))) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((w) => [0, 8, 16, 24].map((s) => ((w >>> s) & 255).toString(16).padStart(2, "0")).join(""))
    .join("");
}

// ---------------------------------------------------------------------------
// Bilibili API calls
// ---------------------------------------------------------------------------

/** GET a Bilibili API URL, parse the JSON, and turn risk-control answers into rate_limited. */
async function apiGet(url) {
  const res = await host.fetch(url, { headers: REQUEST_HEADERS, timeoutMs: REQUEST_TIMEOUT_MS });
  if (res.status === 412 || res.status === 429) throw fail("rate_limited", `Bilibili refused the request (HTTP ${res.status})`);
  let json;
  try {
    json = res.json();
  } catch {
    throw fail("bad_response", `HTTP ${res.status}, not JSON`);
  }
  if (json?.code === -412 || json?.code === -352) throw fail("rate_limited", `Bilibili risk control (code ${json.code})`);
  return json;
}

const fileStem = (u) => String(u ?? "").split("/").pop().split("?")[0].replace(/\.[^.]*$/, "");

/** The 32-character WBI key, from the nav endpoint (it answers -101 when signed out; the keys are still there). */
async function mixinKey(fresh = false) {
  if (!fresh) {
    const hit = host.cache.get("wbi");
    if (typeof hit === "string" && hit.length === 32) return hit;
  }
  const json = await apiGet(`${API}/x/web-interface/nav`);
  const img = fileStem(json?.data?.wbi_img?.img_url);
  const sub = fileStem(json?.data?.wbi_img?.sub_url);
  if (!img || !sub) throw fail("bad_response", "No WBI keys from Bilibili");
  const raw = img + sub;
  const key = MIXIN_TAB.map((i) => raw[i] ?? "").join("").slice(0, 32);
  if (key.length !== 32) throw fail("bad_response", "WBI keys have the wrong length");
  host.cache.set("wbi", key, WBI_TTL);
  return key;
}

/** Query string for `params` plus wts and w_rid. */
function signedQuery(params, key) {
  const all = { ...params, wts: Math.floor(Date.now() / 1000) };
  const query = Object.keys(all)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ""))}`)
    .join("&");
  return `${query}&w_rid=${md5(query + key)}`;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function cleanTitle(s) {
  return decodeEntities(String(s ?? "").replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

function seconds(text) {
  const parts = String(text ?? "").trim().split(":");
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return 0;
  return parts.reduce((total, p) => total * 60 + Number(p), 0);
}

// Title rules for kindOf(), checked in this order. All Bilibili results are uploads.
const LYRIC = /\blyrics?\b|歌词|歌詞/i;
const SPED_UP = /\bsped\s*up\b|\bspeed(?:ed)?\s*up\b|\bnightcore\b|加速/i;
const EXTENDED = /\bextended\b|\bloop(?:ed|able)?\b|\b\d+\s*hours?\b|[1-9一二三]\s*小时|循环/i;
const LIVE = /\blive\b|现场|演唱会/i;
const REMIX = /\bremix\b|\brmx\b|\bbootleg\b|\bmashup\b/i;
const COVER = /\bcover\b|翻唱|\binstrumental\b|\bkaraoke\b|伴奏/i;

/** lyric_video | sped_up | extended | live | remix | cover | upload (never official_audio) */
function kindOf(title) {
  if (LYRIC.test(title)) return "lyric_video";
  if (SPED_UP.test(title)) return "sped_up";
  if (EXTENDED.test(title)) return "extended";
  if (LIVE.test(title)) return "live";
  if (REMIX.test(title)) return "remix";
  if (COVER.test(title)) return "cover";
  return "upload";
}

function toTrack(item, dropMixes) {
  const id = item?.bvid;
  if (!BVID.test(id ?? "")) return null;
  const title = cleanTitle(item.title);
  if (!title) return null;
  const secs = seconds(item.duration);
  if (dropMixes && secs > MAX_MIX_SECONDS) return null;
  const pic = String(item.pic ?? "");
  const url = pic.startsWith("//") ? `https:${pic}` : pic.replace(/^http:/, "https:");
  return {
    id,
    title,
    artists: [{ name: cleanTitle(item.author) || "Unknown artist" }],
    durationMs: secs ? secs * 1000 : undefined,
    artwork: /^https:\/\//.test(url) ? [{ url }] : undefined,
    kind: kindOf(title),
    url: `https://www.bilibili.com/video/${id}`,
  };
}

function queryText(query) {
  if (query.text && query.text.trim()) return query.text.trim();
  return [query.artist, query.title].filter(Boolean).join(" ").trim();
}

async function searchPage(keyword) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const key = await mixinKey(attempt > 0);
    const url = `${API}/x/web-interface/wbi/search/type?${signedQuery({ search_type: "video", keyword, page: 1 }, key)}`;
    const json = await apiGet(url);
    if (json?.code === 0) {
      // "Please check you are human" comes as a good answer without results.
      if (!json.data?.result && json.data?.v_voucher) throw fail("rate_limited", "Bilibili asks for a check");
      return json.data?.result ?? [];
    }
    // -403: the signature or keys were refused. Fetch fresh keys once.
    if (json?.code !== -403 || attempt > 0) throw fail("bad_response", `Bilibili search answered code ${json?.code}`);
  }
  return [];
}

export async function search(query) {
  if (query.types && !query.types.includes("track")) return {};
  const keyword = queryText(query);
  if (!keyword) return { tracks: [] };
  const dropMixes = Boolean(query.artist && query.artist.trim());
  const cacheKey = `search:${dropMixes ? "a" : "t"}:${keyword}`;
  let tracks = host.cache.get(cacheKey);
  if (!tracks) {
    const items = await searchPage(keyword);
    const seen = new Set();
    tracks = [];
    for (const item of items) {
      const t = toTrack(item, dropMixes);
      if (t && !seen.has(t.id)) {
        seen.add(t.id);
        tracks.push(t);
      }
    }
    host.cache.set(cacheKey, tracks, tracks.length ? SEARCH_TTL : EMPTY_TTL);
  }
  const offset = Math.max(0, query.offset ?? 0);
  return { tracks: tracks.slice(offset, offset + (query.limit ?? 20)) };
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

// Codes that mean the video is gone, private, under review or region-locked.
// pagelist answers -400 for an id that doesn't exist.
const GONE_CODES = new Set([-400, -404, 62002, 62004, 62012]);

async function cidOf(bvid) {
  const cached = host.cache.get(`cid:${bvid}`);
  if (cached) return cached;
  const json = await apiGet(`${API}/x/player/pagelist?bvid=${bvid}`);
  if (GONE_CODES.has(json?.code)) return null;
  if (json?.code !== 0) throw fail("bad_response", `Bilibili pagelist answered code ${json?.code}`);
  const cid = json.data?.[0]?.cid;
  if (!cid) throw fail("bad_response", "No cid for this video");
  host.cache.set(`cid:${bvid}`, cid, CID_TTL);
  return cid;
}

/** The AAC file for `quality`, or the lossless file. Returns {file, format} or null. */
function pickAudio(dash, quality) {
  const aac = (dash?.audio ?? []).filter((a) => a?.baseUrl && a.bandwidth > 0);
  const flac = dash?.flac?.audio;
  const lossless = quality === "lossless" && flac?.baseUrl ? flac : null;
  if (lossless) return { file: lossless, format: "flac" };
  if (!aac.length) return null;
  const byRate = [...aac].sort((a, b) => a.bandwidth - b.bandwidth);
  let file;
  if (quality === "low") file = aac.find((a) => a.id === AUDIO_LOW) ?? byRate[0];
  else if (quality === "normal") file = aac.find((a) => a.id === AUDIO_NORMAL) ?? byRate[Math.min(1, byRate.length - 1)];
  else file = byRate[byRate.length - 1];
  return { file, format: "m4a" };
}

function expiryOf(url, now) {
  const m = /[?&]deadline=(\d+)/.exec(url);
  const ms = m ? Number(m[1]) * 1000 : 0;
  return ms > now ? ms : now + DEFAULT_STREAM_MS;
}

export async function resolveStream(request) {
  const bvid = String(request?.id ?? "");
  if (!BVID.test(bvid)) return null;
  const quality = ["low", "normal", "high", "lossless"].includes(request.quality) ? request.quality : "normal";

  const cacheKey = `stream:${bvid}:${quality}`;
  const hit = host.cache.get(cacheKey);
  if (hit && hit.expiresAt - STREAM_MARGIN_S * 1000 > Date.now()) return hit;

  const cid = await cidOf(bvid);
  if (!cid) return null;
  const json = await apiGet(`${API}/x/player/playurl?bvid=${bvid}&cid=${cid}&fnval=16&otype=json`);
  if (GONE_CODES.has(json?.code)) return null;
  if (json?.code !== 0) throw fail("bad_response", `Bilibili playurl answered code ${json?.code}`);
  const pick = pickAudio(json.data?.dash, quality);
  if (!pick) throw fail("bad_response", "Bilibili gave no audio file for this video");

  const now = Date.now();
  const stream = {
    url: pick.file.baseUrl,
    format: pick.format,
    bitrateKbps: Math.round(pick.file.bandwidth / 1000),
    expiresAt: expiryOf(pick.file.baseUrl, now),
    headers: { ...STREAM_HEADERS },
  };
  const ttl = Math.floor((stream.expiresAt - STREAM_MARGIN_S * 1000 - now) / 1000);
  if (ttl > 60) host.cache.set(cacheKey, stream, ttl);
  return stream;
}
