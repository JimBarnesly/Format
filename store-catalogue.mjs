import { readFile, mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const DAY = 86_400_000;
const CACHE_TTL = 7 * DAY;
const MAX_STALE_AGE = 60 * DAY;
const MAX_CACHE_BYTES = 5_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_AGENT = "Format/0.1 (https://github.com/JimBarnesly/Format)";
const SOURCES = new Set(["musicbrainz", "listenbrainz"]);

export class StoreCatalogueUnavailableError extends Error {
  constructor(message = "The music catalogue is temporarily unavailable. Your existing stock is unchanged.") {
    super(message);
    this.name = "StoreCatalogueUnavailableError";
    this.code = "STORE_CATALOGUE_UNAVAILABLE";
  }
}

const text = (value, limit = 300) => typeof value === "string"
  ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)
  : "";
const normalized = (value) => text(value).normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase("en").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const mbid = (value) => typeof value === "string" && UUID.test(value) ? value.toLowerCase() : "";
const numeric = (value) => Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
const year = (value) => /^(?:1[0-9]{3}|20[0-9]{2})/.test(text(value, 10)) ? text(value, 10).slice(0, 4) : "";
const lucene = (value) => `"${text(value).replace(/([+\-!(){}\[\]^"~*?:\\/]|&&|\|\|)/g, "\\$1")}"`;
const albumTitle = (value) => text(value)
  .replace(/\s*[([](?:\d{4}\s+)?(?:re)?master(?:ed)?(?:\s+version)?[^)\]]*[)\]]\s*$/i, "")
  .replace(/\s*[([](?:deluxe|expanded|anniversary|special)\s+(?:edition|version)[^)\]]*[)\]]\s*$/i, "").trim();
const identity = (artist, title) => `${normalized(artist)}\0${normalized(albumTitle(title))}`;

function genreNames(value) {
  const values = (Array.isArray(value) ? value : typeof value === "string" ? [value] : []).flatMap((item) => typeof item === "string" ? item.split(/[;·|]/) : [item]);
  const result = new Map();
  for (const item of values) {
    const name = text(typeof item === "string" ? item : item?.name || item?.tag, 80);
    const key = normalized(name);
    if (key && !["unknown", "other", "none", "unclassified"].includes(key) && !/^\d+$/.test(key)) result.set(key, name);
    if (result.size >= 12) break;
  }
  return [...result.values()];
}

function validRecord(value) {
  if (!value || typeof value !== "object") return null;
  const id = mbid(value.id);
  const artist = text(value.artist);
  const title = text(value.title);
  if (!id || !artist || !title || !SOURCES.has(value.source)) return null;
  return {
    id, artist, title, year: year(value.year), genres: genreNames(value.genres),
    cover: `https://coverartarchive.org/release-group/${id}/front-500`,
    musicBrainzUrl: `https://musicbrainz.org/release-group/${id}`,
    source: value.source, reason: text(value.reason, 600), basedOn: text(value.basedOn),
    metadataSource: SOURCES.has(value.metadataSource) ? value.metadataSource : value.source,
    popularity: Math.min(1, numeric(value.popularity))
  };
}

function records(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const result = value.slice(0, 100).map(validRecord).filter((record) => {
    if (!record || seen.has(record.id)) return false;
    seen.add(record.id);
    return true;
  });
  return value.length && !result.length ? null : result;
}

function creditName(credits) {
  return Array.isArray(credits) ? text(credits.slice(0, 12).map((credit) => typeof credit === "string" ? credit : `${text(credit?.name || credit?.artist?.name)}${typeof credit?.joinphrase === "string" ? credit.joinphrase.slice(0, 30) : ""}`).join("")) : "";
}

function musicBrainzRecords(response, genre = "") {
  if (!response || !Array.isArray(response["release-groups"])) throw new StoreCatalogueUnavailableError("MusicBrainz returned an unreadable album catalogue.");
  return records(response["release-groups"].filter((group) => group?.["primary-type"] === "Album").map((group) => ({
    id: group.id, artist: creditName(group["artist-credit"]), title: group.title,
    year: group["first-release-date"], genres: genreNames([...(Array.isArray(group.genres) ? group.genres : []), ...(genre ? [genre] : [])]),
    source: "musicbrainz", reason: genre ? `Filed under ${genre} in the MusicBrainz catalogue.` : "", basedOn: genre
  })));
}

function listenBrainzRecords(response, artistName) {
  if (!Array.isArray(response)) throw new StoreCatalogueUnavailableError("ListenBrainz returned an unreadable album catalogue.");
  const maximum = response.reduce((highest, item) => Math.max(highest, numeric(item?.total_listen_count)), 0);
  return records(response.filter((item) => item?.release_group?.type === "Album").map((item) => ({
    id: item.release_group_mbid,
    artist: item.artist?.name || artistName,
    title: item.release_group.name,
    year: item.release_group.date,
    genres: genreNames([...(Array.isArray(item.tag?.release_group) ? item.tag.release_group : []), ...(Array.isArray(item.tag?.artist) ? item.tag.artist : [])].filter((tag) => mbid(tag?.genre_mbid))),
    source: "listenbrainz", popularity: maximum ? Math.log1p(numeric(item.total_listen_count)) / Math.log1p(maximum) : 0
  })));
}

function artists(value) {
  if (!Array.isArray(value)) return null;
  const result = value.slice(0, 8).filter((item) => mbid(item?.id) && text(item?.name)).map((item) => ({
    id: mbid(item.id), name: text(item.name), genres: genreNames(item.genres), popularity: numeric(item.popularity)
  }));
  return value.length && !result.length ? null : result;
}

function tasteProfile(library) {
  const albumList = Array.isArray(library?.albums) ? library.albums : [];
  const artistMap = new Map();
  const genreMap = new Map();
  const seen = new Set();
  for (const album of albumList) {
    const artist = text(album?.artist || album?.albumArtist);
    const title = text(album?.title);
    if (!artist || !title) continue;
    const key = identity(artist, title);
    if (seen.has(key)) continue;
    seen.add(key);
    const genres = genreNames(album.genres || album.genre);
    const artistKey = normalized(artist);
    const entry = artistMap.get(artistKey) || { name: artist, count: 0, genres: [], id: "" };
    entry.count += 1;
    entry.genres = genreNames([...entry.genres, ...genres]);
    entry.id ||= mbid(album.musicBrainzArtistId || album.musicBrainzAlbumArtistId || album.artistMbid);
    artistMap.set(artistKey, entry);
    for (const genre of genres) {
      const genreKey = normalized(genre);
      const prior = genreMap.get(genreKey) || { name: genre, count: 0 };
      prior.count += 1;
      genreMap.set(genreKey, prior);
    }
  }
  const byCount = (left, right) => right.count - left.count || left.name.localeCompare(right.name);
  return {
    albumCount: seen.size, artistCount: artistMap.size,
    artists: [...artistMap.values()].sort(byCount).map((artist) => ({ ...artist, albumCount: artist.count })),
    genres: [...genreMap.values()].sort(byCount).map((genre) => ({ ...genre, albumCount: genre.count }))
  };
}

function seedArtists(profile) {
  const remaining = profile.artists.filter((artist) => !["various artists", "unknown artist", "unknown"].includes(normalized(artist.name))).slice(0, 30);
  const chosen = [];
  const usedGenres = new Set();
  while (remaining.length && chosen.length < 3) {
    const score = (artist) => Math.log2(artist.count + 1) * (artist.genres.some((genre) => !usedGenres.has(normalized(genre))) ? 1.5 : 1);
    remaining.sort((left, right) => score(right) - score(left) || left.name.localeCompare(right.name));
    const artist = remaining.shift();
    chosen.push(artist);
    artist.genres.forEach((genre) => usedGenres.add(normalized(genre)));
  }
  return chosen;
}

function ownedRecords(library) {
  const ids = new Set();
  const names = new Set();
  for (const album of Array.isArray(library?.albums) ? library.albums : []) {
    names.add(identity(album?.artist || album?.albumArtist, album?.title));
    for (const id of [album?.id, album?.musicBrainzReleaseGroupId, album?.releaseGroupId, album?.musicBrainzId]) if (mbid(id)) ids.add(mbid(id));
  }
  for (const track of Array.isArray(library?.tracks) ? library.tracks : []) {
    if (mbid(track?.musicBrainzReleaseGroupId)) ids.add(mbid(track.musicBrainzReleaseGroupId));
    if (track?.album && (track.albumArtist || track.artist)) names.add(identity(track.albumArtist || track.artist, track.album));
  }
  return (record) => ids.has(record.id) || names.has(identity(record.artist, record.title));
}

function context() {
  return { deadline: performance.now() + 30_000, requests: 0, failures: new Set(), stale: new Set(), cacheFailed: false, rankingFallback: false };
}

function remainingTime(ctx) {
  const remaining = ctx.deadline - performance.now();
  if (remaining <= 0 || ctx.requests >= 18) throw new StoreCatalogueUnavailableError("The catalogue refresh reached its time limit. Existing stock is unchanged.");
  return remaining;
}

async function bounded(callback, ctx) {
  const timeoutMs = Math.max(1, Math.min(8_000, remainingTime(ctx)));
  ctx.requests += 1;
  const controller = new AbortController();
  let rejectTimeout;
  const timeout = new Promise((_, reject) => { rejectTimeout = reject; });
  const timer = setTimeout(() => {
    const error = new StoreCatalogueUnavailableError("The music catalogue took too long to respond.");
    controller.abort(error);
    rejectTimeout(error);
  }, timeoutMs);
  try { return await Promise.race([callback({ signal: controller.signal, timeoutMs }), timeout]); }
  finally { clearTimeout(timer); }
}

function delay(ms, ctx) {
  if (ms <= 0) return Promise.resolve();
  if (ms >= remainingTime(ctx)) throw new StoreCatalogueUnavailableError("The music catalogue is rate limited. Existing stock is unchanged.");
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(response, currentTime) {
  const retryAfter = response.headers?.get?.("retry-after");
  const parsed = Number(retryAfter);
  const retryMs = retryAfter ? Number.isFinite(parsed) ? Math.max(0, parsed * 1000) : Math.max(0, Date.parse(retryAfter) - currentTime) : 0;
  const rateMs = response.headers?.get?.("x-ratelimit-remaining") === "0"
    ? numeric(response.headers?.get?.("x-ratelimit-reset-in")) * 1000 : 0;
  return Math.max(Number.isFinite(retryMs) ? retryMs : 0, rateMs);
}

/** Keyless album discovery. The supplied MusicBrainz client owns its global pacing. */
export function createStoreCatalogue({ musicBrainz, cacheFile, fetchImpl = fetch, now = Date.now, testMode = false } = {}) {
  if (typeof musicBrainz !== "function") throw new TypeError("A shared MusicBrainz client is required.");
  const cache = new Map();
  const inFlight = new Map();
  let loaded;
  let writeQueue = Promise.resolve();
  let listenQueue = Promise.resolve();
  let nextListenRequestAt = 0;
  let rankedAlbumsRequireToken = false;
  let writeCount = 0;

  async function loadCache() {
    if (!loaded) loaded = (async () => {
      if (!cacheFile) return;
      try {
        const file = await readFile(cacheFile, "utf8");
        if (file.length > MAX_CACHE_BYTES) return;
        const stored = JSON.parse(file);
        if (stored?.version !== 1 || !Array.isArray(stored.entries)) return;
        for (const pair of stored.entries.slice(-100)) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          const [key, entry] = pair;
          if (typeof key !== "string" || key.length > 1000 || !Number.isFinite(entry?.savedAt)) continue;
          if (entry.savedAt > now() + 300_000 || now() - entry.savedAt > MAX_STALE_AGE) continue;
          cache.set(key, entry);
        }
      } catch { /* Missing or damaged caches do not prevent discovery. */ }
    })();
    return loaded;
  }

  async function saveCache(ctx) {
    if (!cacheFile) return;
    writeQueue = writeQueue.catch(() => {}).then(async () => {
      const entries = [...cache.entries()].filter(([, entry]) => now() - entry.savedAt <= MAX_STALE_AGE).sort((a, b) => a[1].savedAt - b[1].savedAt).slice(-100);
      let serialized = JSON.stringify({ version: 1, entries });
      while (serialized.length > MAX_CACHE_BYTES && entries.length) {
        entries.shift();
        serialized = JSON.stringify({ version: 1, entries });
      }
      const temporary = `${cacheFile}.${process.pid}.${++writeCount}.tmp`;
      try {
        await mkdir(dirname(cacheFile), { recursive: true });
        await writeFile(temporary, `${serialized}\n`, "utf8");
        await rename(temporary, cacheFile);
      } catch {
        ctx.cacheFailed = true;
        await unlink(temporary).catch(() => {});
      }
    });
    await writeQueue;
  }

  async function memo(key, service, validator, load, ctx, ttl = CACHE_TTL) {
    await loadCache();
    const entry = cache.get(key);
    const existing = entry && validator(entry.data);
    if (existing !== null && existing !== undefined && now() - entry.savedAt <= ttl) return structuredClone(existing);
    if (testMode) {
      if (existing !== null && existing !== undefined) {
        ctx.stale.add(service);
        return structuredClone(existing);
      }
      throw new StoreCatalogueUnavailableError("External catalogue access is disabled in test mode.");
    }
    try {
      remainingTime(ctx);
      if (!inFlight.has(key)) {
        const task = (async () => {
          const value = validator(await load());
          if (value === null || value === undefined) throw new StoreCatalogueUnavailableError(`${service} returned unreadable catalogue data.`);
          cache.set(key, { savedAt: now(), data: value });
          if (cache.size > 100) {
            const oldest = [...cache.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt)[0];
            if (oldest) cache.delete(oldest[0]);
          }
          await saveCache(ctx);
          return value;
        })();
        inFlight.set(key, task);
      }
      return structuredClone(await inFlight.get(key));
    } catch {
      ctx.failures.add(service);
      if (existing !== null && existing !== undefined && now() - entry.savedAt <= MAX_STALE_AGE) {
        ctx.stale.add(service);
        return structuredClone(existing);
      }
      throw new StoreCatalogueUnavailableError(`${service} is temporarily unavailable. Your existing stock is unchanged.`);
    } finally { inFlight.delete(key); }
  }

  function mb(path, ctx) {
    if (testMode) return Promise.reject(new StoreCatalogueUnavailableError("External catalogue access is disabled in test mode."));
    return bounded((options) => musicBrainz(path, options), ctx);
  }

  function lb(path, ctx) {
    if (testMode) return Promise.reject(new StoreCatalogueUnavailableError("External catalogue access is disabled in test mode."));
    const task = listenQueue.catch(() => {}).then(async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await delay(Math.max(0, nextListenRequestAt - now()), ctx);
        nextListenRequestAt = now() + 1100;
        let response;
        try {
          response = await bounded(async ({ signal }) => {
            const reply = await fetchImpl(`https://api.listenbrainz.org${path}`, {
              headers: { accept: "application/json", "user-agent": USER_AGENT }, signal
            });
            nextListenRequestAt = Math.max(nextListenRequestAt, now() + retryDelay(reply, now()));
            if (!reply.ok) return { reply, body: null };
            const raw = await reply.text();
            if (raw.length > 2_000_000) throw new StoreCatalogueUnavailableError("ListenBrainz returned an oversized response.");
            return { reply, body: JSON.parse(raw) };
          }, ctx);
        } catch (error) {
          if (attempt === 1 || error?.name === "AbortError") throw error;
          continue;
        }
        if (response.reply.ok) return response.body;
        if (response.reply.status === 401 && path.startsWith("/1/popularity/top-release-groups-for-artist/")) rankedAlbumsRequireToken = true;
        if (attempt === 0 && [429, 500, 502, 503, 504].includes(response.reply.status)) continue;
        throw new StoreCatalogueUnavailableError("ListenBrainz is temporarily unavailable.");
      }
      throw new StoreCatalogueUnavailableError("ListenBrainz is temporarily unavailable.");
    });
    listenQueue = task;
    return task;
  }

  async function resolveArtist(seed, ctx) {
    if (seed.id) return { id: seed.id, name: seed.name, genres: seed.genres };
    const matched = await memo(`mb:artist:${normalized(seed.name)}`, "MusicBrainz", artists, async () => {
      const result = await mb(`/artist?query=${encodeURIComponent(`artist:${lucene(seed.name)}`)}&fmt=json&limit=5`, ctx);
      if (!Array.isArray(result?.artists)) throw new StoreCatalogueUnavailableError();
      const candidates = result.artists.filter((artist) => mbid(artist?.id)
        && (normalized(artist.name) === normalized(seed.name) || (Array.isArray(artist.aliases) && artist.aliases.some((alias) => normalized(alias.name) === normalized(seed.name))))
        && (artist.score === undefined || numeric(artist.score) >= 90));
      const overlap = (artist) => genreNames(artist.genres || artist.tags).filter((genre) => seed.genres.some((local) => normalized(local) === normalized(genre))).length;
      candidates.sort((a, b) => overlap(b) - overlap(a));
      const candidate = candidates.length === 1 || (candidates.length > 1 && overlap(candidates[0]) > overlap(candidates[1])) ? candidates[0] : null;
      return candidate ? [{ id: candidate.id, name: candidate.name, genres: genreNames(candidate.tags || candidate.genres) }] : [];
    }, ctx, 30 * DAY);
    return matched[0] || null;
  }

  async function similarArtists(seed, ctx) {
    return memo(`lb:similar:${seed.id}`, "ListenBrainz", artists, async () => {
      const response = await lb(`/1/lb-radio/artist/${seed.id}?mode=easy&max_similar_artists=4&max_recordings_per_artist=1&pop_begin=0&pop_end=100`, ctx);
      if (!response || typeof response !== "object" || Array.isArray(response) || response.error) throw new StoreCatalogueUnavailableError();
      return Object.entries(response).filter(([id, items]) => mbid(id) && id !== seed.id && Array.isArray(items) && items.length).map(([id, items]) => ({
        id, name: items[0].similar_artist_name,
        popularity: items.reduce((sum, item) => sum + numeric(item?.total_listen_count), 0)
      })).sort((a, b) => b.popularity - a.popularity);
    }, ctx);
  }

  async function albumsForArtist(artist, ctx) {
    try {
      return await memo(`lb:albums:${artist.id}`, "ListenBrainz", records, async () => {
        if (rankedAlbumsRequireToken) throw new StoreCatalogueUnavailableError("ListenBrainz album ranking requires an account token.");
        return listenBrainzRecords(await lb(`/1/popularity/top-release-groups-for-artist/${artist.id}`, ctx), artist.name);
      }, ctx);
    } catch {
      // Similarity remains a public read even when ranked album reads require a
      // token. Resolve the matched artist's discography through MusicBrainz.
      const fallback = await memo(`mb:albums:${artist.id}`, "MusicBrainz", records, async () => musicBrainzRecords(
        await mb(`/release-group?query=${encodeURIComponent(`arid:${artist.id} AND primarytype:album`)}&fmt=json&limit=50`, ctx)
      ), ctx);
      ctx.rankingFallback ||= fallback.length > 0;
      return fallback.map((record) => ({ ...record, source: "listenbrainz", metadataSource: "musicbrainz" }));
    }
  }

  async function genreRecords(name, ctx) {
    return memo(`mb:genre:${normalized(name)}`, "MusicBrainz", records, async () => musicBrainzRecords(
      await mb(`/release-group?query=${encodeURIComponent(`tag:${lucene(name)} AND primarytype:album`)}&fmt=json&limit=100`, ctx), name
    ), ctx);
  }

  async function recommendations(library) {
    const profile = tasteProfile(library);
    const ctx = context();
    const owned = ownedRecords(library);
    const found = new Map();
    const titleKeys = new Set();
    const add = (record) => {
      const key = identity(record.artist, record.title);
      if (!owned(record) && !found.has(record.id) && !titleKeys.has(key)) {
        found.set(record.id, record);
        titleKeys.add(key);
      }
    };
    if (profile.albumCount) {
      for (const seed of seedArtists(profile)) {
        try {
          const resolved = await resolveArtist(seed, ctx);
          if (!resolved) continue;
          const similar = await similarArtists(resolved, ctx);
          for (const artist of similar.slice(0, 2)) {
            try {
              const candidates = await albumsForArtist(artist, ctx);
              candidates.filter((record) => !owned(record)).slice(0, 5).forEach((record) => add({
                ...record,
                reason: `For fans of ${seed.name}: ListenBrainz listeners connect ${artist.name} with this artist in your collection.${record.metadataSource === "musicbrainz" ? " Album details supplied by MusicBrainz." : ""}`,
                basedOn: seed.name
              }));
            } catch { /* Continue with another matched artist or genre fallback. */ }
          }
        } catch { /* A failure for one seed must not discard other useful matches. */ }
      }
      if (found.size < 6) {
        for (const genre of profile.genres.slice(0, 2)) {
          try {
            const candidates = await genreRecords(genre.name, ctx);
            candidates.slice(0, 30).forEach((record) => add({
              ...record, reason: `Matches the ${genre.name} records in your collection through MusicBrainz genre tags.`, basedOn: genre.name
            }));
          } catch { /* Keep any previously successful candidates. */ }
        }
      }
    }
    const result = [...found.values()].slice(0, 60);
    const staffPickIds = [];
    const artistCounts = new Map();
    for (const perArtist of [1, 2]) {
      for (const record of result) {
        const artist = normalized(record.artist);
        if (staffPickIds.length >= 6) break;
        if (staffPickIds.includes(record.id) || (artistCounts.get(artist) || 0) >= perArtist) continue;
        staffPickIds.push(record.id);
        artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
      }
    }
    const provider = !result.length ? "unavailable" : ctx.stale.size ? "cached" : result.some((record) => record.source === "listenbrainz") ? "listenbrainz" : "musicbrainz";
    let message = !profile.albumCount ? "Add albums to your library so the staff can get to know your taste."
      : testMode && !result.length ? "External catalogue access is disabled in test mode."
      : !result.length && ctx.failures.size ? "The recommendation services are temporarily unavailable. Existing stock is unchanged."
      : !result.length ? "No new matching albums were found for this library yet."
      : ctx.stale.size ? `Showing cached matches while ${[...ctx.stale].join(" and ")} is unavailable.`
      : ctx.rankingFallback ? "Artists matched by ListenBrainz; album details supplied by MusicBrainz while ListenBrainz album ranking is unavailable."
      : ctx.failures.size ? `Some catalogue lookups failed; showing the matches that were available${provider === "musicbrainz" ? " from MusicBrainz genre tags" : ""}.`
      : provider === "listenbrainz" ? "Matched to your library with ListenBrainz listener similarity."
      : "Matched to your library using MusicBrainz genre tags.";
    if (ctx.cacheFailed) message += " The catalogue cache could not be saved.";
    return { records: result, staffPickIds, profile, provider, message };
  }

  return {
    recommendations,
    async genre(value) {
      const name = text(value, 80);
      if (!name) return [];
      return genreRecords(name, context());
    },
    async search(value) {
      const query = text(value, 200);
      if (query.length < 2) return [];
      const artistAndAlbum = query.split(/\s+[-–—]\s+/, 2);
      const terms = query.split(/\s+/).filter(Boolean).slice(0, 20);
      const expression = artistAndAlbum.length === 2
        ? `artist:${lucene(artistAndAlbum[0])} AND releasegroup:${lucene(artistAndAlbum[1])} AND primarytype:album`
        : `${terms.map((term) => `(releasegroup:${lucene(term)} OR artist:${lucene(term)})`).join(" AND ")} AND primarytype:album`;
      const ctx = context();
      return memo(`mb:search:${normalized(query)}`, "MusicBrainz", records, async () => musicBrainzRecords(
        await mb(`/release-group?query=${encodeURIComponent(expression)}&fmt=json&limit=30`, ctx)
      ), ctx, DAY);
    }
  };
}
