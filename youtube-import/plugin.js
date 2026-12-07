/// <reference path="../../types/serene-plugin.d.ts" />
// YouTube / YouTube Music playlist importer.
//
// Official route first, always:
// 1. Signed in with Google (official OAuth, run by the core, read-only scope):
//    YouTube Data API with the user's token. Needed for private playlists and
//    Liked videos (LL).
// 2. Own free API key: YouTube Data API v3 (playlistItems + videos for
//    lengths) for public and unlisted playlists. When a key or sign-in is set,
//    only the API is used; errors are reported, never worked around.
// 3. No key and not signed in: the public playlist page (first 100) plus
//    YouTube's "load more" endpoint. Unofficial and best-effort; the import
//    report tells the user to add a key.
//
// YouTube has no ISRCs, so titles are cleaned up here and the core matches
// on title, artist and length.

const MAX_PAGES = 60; // 100 + 60*100 songs is plenty for a playlist

function listId(url) {
  const m = String(url).match(/[?&]list=([A-Za-z0-9_-]+)/);
  if (!m) throw Object.assign(new Error("Not a YouTube playlist link (no list=...)"), { code: "unsupported" });
  if (/^(WL|LM)$/.test(m[1])) {
    throw Object.assign(
      new Error(m[1] === "WL" ? "Google's API doesn't give access to Watch Later" : "YouTube Music's Liked Music list isn't available through Google's API; import Liked videos (LL) instead"),
      { code: "unsupported" },
    );
  }
  if (/^RD/.test(m[1])) {
    throw Object.assign(new Error("This is an auto-generated YouTube Mix, not a saved playlist"), { code: "unsupported" });
  }
  return m[1];
}

// ---- Title cleanup -----------------------------------------------------------

const NOISE = /\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?\s*video|visuali[sz]er|mv)|lyric(?:s)?(?:\s*video)?|audio|video|hd|hq|4k|explicit|clean|visuali[sz]er|music\s*video|m\/v|mv)[^\)\]]*[\)\]]/gi;

/** "Artist - Topic" -> "Artist", "ArtistVEVO" -> "Artist" */
function cleanChannel(name) {
  return String(name || "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/VEVO$/i, "")
    .replace(/\s*(Official)?\s*(YouTube)?\s*Channel$/i, "")
    .trim();
}

function cleanTitle(rawTitle, channel) {
  let title = String(rawTitle || "").replace(NOISE, "").replace(/\s*\|\s*.*$/, "").trim();
  const artistFromChannel = cleanChannel(channel);
  let artists = artistFromChannel ? [artistFromChannel] : [];
  // "Artist - Song" / "Artist – Song" / "Artist — Song"
  const m = title.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (m && !/\s-\s*Topic$/i.test(channel || "")) {
    artists = m[1].split(/\s*(?:,|&|\bx\b|\bfeat\.?|\bft\.?)\s*/i).map((s) => s.trim()).filter(Boolean);
    title = m[2].trim();
  }
  // Pull "feat. X" out of the title into the artist list.
  const f = title.match(/\s*[\(\[]?\s*(?:feat\.?|ft\.?|featuring)\s+([^\)\]]+)[\)\]]?\s*$/i);
  if (f) {
    title = title.slice(0, f.index).trim();
    for (const a of f[1].split(/\s*(?:,|&)\s*/)) if (a && !artists.includes(a.trim())) artists.push(a.trim());
  }
  title = title.replace(/^["“](.+)["”]$/, "$1").trim();
  return { title: title || String(rawTitle || ""), artists };
}

function parseClock(s) {
  const parts = String(s || "").split(":").map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return undefined;
  return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
}

function parseIsoDuration(s) {
  const m = String(s || "").match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return undefined;
  return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000;
}

function toImported(videoId, rawTitle, channel, durationMs, position) {
  const { title, artists } = cleanTitle(rawTitle, channel);
  return {
    position,
    title,
    artists,
    durationMs,
    rawTitle: title !== rawTitle ? rawTitle : undefined,
    sourceId: videoId,
    sourceUrl: `https://music.youtube.com/watch?v=${videoId}`,
  };
}

// ---- Data API ----------------------------------------------------------------

// auth: { token } for a signed-in user, or { key } for an API key.
async function viaApi(id, url, auth) {
  const g = async (path) => {
    const full = `https://www.googleapis.com/youtube/v3/${path}` + (auth.key ? `&key=${encodeURIComponent(auth.key)}` : "");
    const headers = { accept: "application/json" };
    if (auth.token) headers.authorization = `Bearer ${auth.token}`;
    const res = await host.fetch(full, { headers });
    if (!res.ok) {
      const msg = (() => {
        try {
          return res.json().error?.message;
        } catch {
          return "";
        }
      })();
      throw Object.assign(new Error(`YouTube API HTTP ${res.status} ${msg || ""}`.trim()), {
        code: res.status === 403 || res.status === 400 ? "auth" : res.status === 404 ? "not_found" : "bad_response",
      });
    }
    return res.json();
  };
  const meta = await g(`playlists?part=snippet&id=${id}`);
  const pl = meta.items?.[0];
  if (!pl) throw Object.assign(new Error("Playlist not found or private"), { code: "not_found" });

  const items = [];
  let pageToken = "";
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await g(`playlistItems?part=snippet,contentDetails&maxResults=50&playlistId=${id}${pageToken ? `&pageToken=${pageToken}` : ""}`);
    items.push(...(page.items ?? []));
    if (!page.nextPageToken) break;
    pageToken = page.nextPageToken;
  }
  const lengths = {};
  const ids = items.map((it) => it.contentDetails?.videoId).filter(Boolean);
  for (let i = 0; i < ids.length; i += 50) {
    const v = await g(`videos?part=contentDetails&id=${ids.slice(i, i + 50).join(",")}`);
    for (const it of v.items ?? []) lengths[it.id] = parseIsoDuration(it.contentDetails?.duration);
  }
  let skipped = 0;
  const tracks = [];
  for (const it of items) {
    const s = it.snippet ?? {};
    const vid = it.contentDetails?.videoId;
    if (!vid || s.title === "Private video" || s.title === "Deleted video") {
      skipped++;
      continue;
    }
    tracks.push(toImported(vid, s.title, s.videoOwnerChannelTitle, lengths[vid], tracks.length));
  }
  const thumbs = pl.snippet?.thumbnails ?? {};
  return {
    title: pl.snippet?.title,
    description: pl.snippet?.description || undefined,
    owner: cleanChannel(pl.snippet?.channelTitle) || undefined,
    artwork: Object.values(thumbs).map((t) => ({ url: t.url, width: t.width, height: t.height })),
    sourceUrl: url,
    tracks,
    complete: true,
    warnings: skipped ? [`Skipped ${skipped} private or deleted video(s)`] : undefined,
  };
}

// ---- Public page ---------------------------------------------------------------

function findAll(obj, key, out = []) {
  if (obj && typeof obj === "object") {
    for (const k in obj) {
      if (k === key) out.push(obj[k]);
      findAll(obj[k], key, out);
    }
  }
  return out;
}

function extractJson(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = i + marker.length;
  const end = html.indexOf(";</script>", start);
  try {
    return JSON.parse(html.slice(start, end));
  } catch {
    return null;
  }
}

// Newer layout: lockupViewModel. Older layout: playlistVideoRenderer. Support both.
function readItems(root) {
  const out = [];
  for (const l of findAll(root, "lockupViewModel")) {
    if (l.contentType && l.contentType !== "LOCKUP_CONTENT_TYPE_VIDEO") continue;
    const md = l.metadata?.lockupMetadataViewModel;
    const title = md?.title?.content;
    const channel = md?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text?.content;
    const badge = findAll(l.contentImage, "thumbnailBadgeViewModel").map((b) => b.text).find((t) => /^\d+(:\d+)+$/.test(t || ""));
    if (l.contentId && title) out.push({ id: l.contentId, title, channel, durationMs: parseClock(badge) });
  }
  for (const r of findAll(root, "playlistVideoRenderer")) {
    const title = r.title?.runs?.map((x) => x.text).join("") ?? r.title?.simpleText;
    const channel = r.shortBylineText?.runs?.map((x) => x.text).join("");
    if (r.videoId && title) out.push({ id: r.videoId, title, channel, durationMs: r.lengthSeconds ? Number(r.lengthSeconds) * 1000 : undefined });
  }
  return out;
}

function continuationToken(root) {
  for (const c of findAll(root, "continuationCommand")) if (c?.token) return c.token;
  return null;
}

async function viaPage(id, url) {
  const res = await host.fetch(`https://www.youtube.com/playlist?list=${id}&hl=en`, {
    headers: { accept: "text/html", "accept-language": "en" },
  });
  if (!res.ok) throw Object.assign(new Error(`YouTube HTTP ${res.status}`), { code: "bad_response" });
  if (/consent\.youtube\.com/.test(res.url)) {
    throw Object.assign(new Error("YouTube asked for cookie consent; add a YouTube Data API key in this plugin's settings"), { code: "bad_response" });
  }
  const data = extractJson(res.text, "var ytInitialData = ");
  if (!data) throw Object.assign(new Error("YouTube's page changed; this importer needs an update"), { code: "bad_response" });
  if (findAll(data, "alertRenderer").length && !readItems(data).length) {
    throw Object.assign(new Error("YouTube says this playlist doesn't exist or is private"), { code: "not_found" });
  }

  const header = findAll(data, "playlistHeaderRenderer")[0];
  const pageHeader = findAll(data, "pageHeaderViewModel")[0];
  const title = header?.title?.simpleText ?? header?.title?.runs?.[0]?.text ?? pageHeader?.title?.dynamicTextViewModel?.text?.content ?? data.metadata?.playlistMetadataRenderer?.title ?? "YouTube playlist";
  const owner = header?.ownerText?.runs?.[0]?.text;
  const description = data.metadata?.playlistMetadataRenderer?.description || undefined;

  const items = readItems(data);
  const warnings = ["YouTube has no song codes (ISRC), so songs are matched by cleaned-up title, artist and length"];
  let token = continuationToken(data);
  let complete = !token;

  if (token) {
    const version = (res.text.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/) || [])[1] || "2.20261201.00.00";
    for (let i = 0; i < MAX_PAGES && token; i++) {
      const more = await host.fetch("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://www.youtube.com" },
        body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion: version, hl: "en" } }, continuation: token }),
      });
      if (!more.ok) {
        warnings.push(`Read the first ${items.length} songs; YouTube refused the rest (HTTP ${more.status}). A YouTube Data API key can read the whole list.`);
        break;
      }
      const body = more.json();
      const got = readItems(body);
      if (!got.length) {
        warnings.push(`Read the first ${items.length} songs; YouTube didn't send the rest. A YouTube Data API key can read the whole list.`);
        break;
      }
      items.push(...got);
      token = continuationToken(body);
      if (!token) complete = true;
    }
  }

  const seen = new Set();
  const tracks = [];
  for (const it of items) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    tracks.push(toImported(it.id, it.title, it.channel, it.durationMs, tracks.length));
  }
  const thumb = findAll(header ?? {}, "thumbnails")[0]?.slice(-1)[0];
  return {
    title,
    description,
    owner: owner ? cleanChannel(owner) : undefined,
    artwork: thumb ? [{ url: thumb.url, width: thumb.width, height: thumb.height }] : undefined,
    sourceUrl: url,
    tracks,
    complete,
    warnings,
  };
}

export async function importPlaylist(url) {
  const id = listId(url);
  // Short cache so a retried import doesn't re-download the whole list.
  const cacheKey = `import:${id}`;
  const hit = host.cache.get(cacheKey);
  if (hit) return { ...hit, sourceUrl: url };

  const token = host.auth?.isSignedIn() ? await host.auth.getAccessToken() : null;
  const key = host.settings.apiKey;
  let result;
  if (token) {
    result = await viaApi(id, url, { token });
  } else if (key) {
    if (id === "LL") throw Object.assign(new Error("Liked videos are private: sign in with Google in this plugin's settings"), { code: "auth" });
    result = await viaApi(id, url, { key });
  } else {
    if (id === "LL") throw Object.assign(new Error("Liked videos are private: add an OAuth client and sign in with Google in this plugin's settings"), { code: "auth" });
    result = await viaPage(id, url);
    result.warnings = [
      "Read from YouTube's public page. For reliable imports, add a free YouTube Data API key in this plugin's settings (Google's official route).",
      ...(result.warnings ?? []),
    ];
  }
  host.cache.set(cacheKey, result, 600);
  return result;
}
