/// <reference path="../../types/serene-plugin.d.ts" />
// Spotify playlist/album importer.
//
// 1. With clientId + clientSecret: Web API (client-credentials token). Full
//    list, ISRCs. Spotify restricts what developer keys can read and changes
//    it from time to time (e.g. Spotify-owned editorial playlists), so any API
//    refusal falls back to step 2.
// 2. No key, or the API refused: the public embed page
//    (open.spotify.com/embed/...), which carries the list as JSON. No ISRCs.
//    Unofficial, so it may break when Spotify changes the page.

const API = "https://api.spotify.com/v1";

function parseUrl(url) {
  const m =
    String(url).match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(playlist|album)\/([A-Za-z0-9]{22})/) ||
    String(url).match(/^spotify:(playlist|album):([A-Za-z0-9]{22})$/);
  if (!m) throw Object.assign(new Error("Not a Spotify playlist or album link"), { code: "unsupported" });
  return { type: m[1], id: m[2] };
}

// ---- Web API ---------------------------------------------------------------

async function token() {
  const id = host.settings.clientId;
  const secret = host.settings.clientSecret;
  if (!id || !secret) return null;
  const cached = host.cache.get("token");
  if (cached) return cached;
  const res = await host.fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      authorization: "Basic " + host.util.base64Encode(`${id}:${secret}`),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) throw Object.assign(new Error(`Spotify rejected the key (HTTP ${res.status})`), { code: "auth" });
  const body = res.json();
  host.cache.set("token", body.access_token, Math.max(60, (body.expires_in ?? 3600) - 120));
  return body.access_token;
}

async function api(path, tok) {
  const res = await host.fetch(path.startsWith("http") ? path : `${API}${path}`, {
    headers: { authorization: `Bearer ${tok}`, accept: "application/json" },
  });
  if (!res.ok) {
    const err = new Error(`Spotify API HTTP ${res.status}`);
    err.code = res.status === 401 || res.status === 403 ? "auth" : res.status === 404 ? "not_found" : "bad_response";
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function apiTrack(t, position) {
  return {
    position,
    title: t.name,
    artists: (t.artists ?? []).map((a) => a.name),
    album: t.album?.name,
    durationMs: t.duration_ms,
    isrc: t.external_ids?.isrc ? t.external_ids.isrc.toUpperCase() : undefined,
    sourceId: t.id ? `spotify:track:${t.id}` : t.uri,
    sourceUrl: t.external_urls?.spotify,
  };
}

async function viaApi({ type, id }, url, tok) {
  if (type === "album") {
    const a = await api(`/albums/${id}`, tok);
    const tracks = [];
    let page = a.tracks;
    // Album track objects are "simplified" and have no ISRC; fetch full tracks in batches of 50.
    while (page) {
      for (const t of page.items ?? []) tracks.push(t);
      page = page.next ? await api(page.next, tok) : null;
    }
    const full = [];
    for (let i = 0; i < tracks.length; i += 50) {
      const ids = tracks.slice(i, i + 50).map((t) => t.id).filter(Boolean).join(",");
      try {
        const res = await api(`/tracks?ids=${ids}`, tok);
        full.push(...(res.tracks ?? []));
      } catch {
        full.push(...tracks.slice(i, i + 50));
      }
    }
    return {
      title: a.name,
      owner: (a.artists ?? []).map((x) => x.name).join(", "),
      artwork: (a.images ?? []).map((im) => ({ url: im.url, width: im.width ?? undefined, height: im.height ?? undefined })),
      sourceUrl: url,
      tracks: full.map((t, i) => apiTrack({ ...t, album: t.album ?? { name: a.name } }, i)),
      complete: true,
    };
  }

  const p = await api(`/playlists/${id}?fields=name,description,owner(display_name),images`, tok);
  const tracks = [];
  const warnings = [];
  // Spotify renamed /tracks to /items in 2026; try the new one first.
  let next = `/playlists/${id}/items?limit=100`;
  try {
    await api(`${next}&offset=0&limit=1`, tok);
  } catch (e) {
    if (e.status === 404) next = `/playlists/${id}/tracks?limit=100`;
    else throw e;
  }
  let skipped = 0;
  while (next) {
    const page = await api(next, tok);
    for (const it of page.items ?? []) {
      const t = it.item ?? it.track;
      if (!t || t.type === "episode" || t.is_local) {
        skipped++;
        continue;
      }
      tracks.push(apiTrack(t, tracks.length));
    }
    next = page.next;
  }
  if (skipped) warnings.push(`Skipped ${skipped} podcast episode(s) or local file(s)`);
  return {
    title: p.name,
    description: p.description ? host.util.htmlDecode(p.description.replace(/<[^>]+>/g, "")) : undefined,
    owner: p.owner?.display_name,
    artwork: (p.images ?? []).map((im) => ({ url: im.url, width: im.width ?? undefined, height: im.height ?? undefined })),
    sourceUrl: url,
    tracks,
    complete: true,
    warnings: warnings.length ? warnings : undefined,
  };
}

// ---- Public embed page -----------------------------------------------------

async function viaEmbed({ type, id }, url) {
  const res = await host.fetch(`https://open.spotify.com/embed/${type}/${id}`, {
    headers: { accept: "text/html", "accept-language": "en" },
  });
  if (res.status === 404) throw Object.assign(new Error("Spotify says this playlist doesn't exist or is private"), { code: "not_found" });
  if (!res.ok) throw Object.assign(new Error(`Spotify embed HTTP ${res.status}`), { code: "bad_response" });
  const m = res.text.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw Object.assign(new Error("Spotify's embed page changed; this importer needs an update"), { code: "bad_response" });
  const entity = JSON.parse(m[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity?.trackList) throw Object.assign(new Error("No song list on Spotify's embed page"), { code: "bad_response" });

  const tracks = entity.trackList
    .filter((t) => (t.entityType ?? "track") === "track")
    .map((t, i) => ({
      position: i,
      title: t.title,
      // The embed only gives a display string like "Artist A, Artist B".
      artists: String(t.subtitle ?? "")
        .split(/,\s*/)
        .map((s) => s.trim())
        .filter(Boolean),
      album: type === "album" ? entity.name : undefined,
      durationMs: t.duration || undefined,
      sourceId: t.uri,
      sourceUrl: t.uri?.startsWith("spotify:track:") ? `https://open.spotify.com/track/${t.uri.slice(14)}` : undefined,
    }));

  const warnings = ["Read from Spotify's public page: no ISRCs, so songs are matched by title, artist and length"];
  // The embed page shows at most 100 items.
  const complete = tracks.length < 100;
  if (!complete) warnings.push("Spotify's public page shows only the first 100 songs. Add a Spotify Client ID and secret in this plugin's settings to import the rest.");
  return {
    title: entity.name ?? entity.title,
    owner: entity.subtitle || undefined,
    artwork: (entity.coverArt?.sources ?? []).map((s) => ({ url: s.url, width: s.width ?? undefined, height: s.height ?? undefined })),
    sourceUrl: url,
    tracks,
    complete,
    warnings,
  };
}

export async function importPlaylist(url) {
  const ref = parseUrl(url);
  // Short cache so a retried import doesn't re-download the whole list.
  const cacheKey = `import:${ref.type}:${ref.id}`;
  const hit = host.cache.get(cacheKey);
  if (hit) return { ...hit, sourceUrl: url };

  let result = null;
  let apiError = null;
  try {
    const tok = await token();
    if (tok) result = await viaApi(ref, url, tok);
  } catch (e) {
    apiError = e;
    host.log("warn", `Spotify API failed, using the public page instead: ${e.message}`);
  }
  if (!result) {
    result = await viaEmbed(ref, url);
    if (apiError) result.warnings = [`Spotify API refused (${apiError.message}); used the public page instead`, ...(result.warnings ?? [])];
  }
  host.cache.set(cacheKey, result, 600);
  return result;
}
