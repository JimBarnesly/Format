import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const DAY = 86_400_000;
const EPOCH = 180 * DAY;
const RESTOCK_DELAY = 7 * DAY;
const DEFAULTS = { crateSize: 24, dailyTurnover: 0.08, orderMinDays: 2, orderMaxDays: 5 };
const normal = (value) => String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const albumKey = (record) => `${normal(record.artist)}\0${normal(record.title)}`;
const iso = (time) => new Date(time).toISOString();
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const clone = (value) => structuredClone(value);
const hash = (value) => createHash("sha256").update(String(value)).digest().readUInt32LE(0) || 1;

function text(value, name, maximum = 512, optional = false) {
  if (optional && (value === undefined || value === null)) return "";
  if (typeof value !== "string" || (!optional && !value.trim()) || value.length > maximum) throw fail(`Invalid record ${name}.`);
  return value.trim();
}

function genresFor(value) {
  const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[;·,|/]/) : [];
  const seen = new Set();
  const result = [];
  for (const item of values.slice(0, 16)) {
    if (typeof item !== "string") continue;
    const label = item.trim().replace(/\s+/g, " ").slice(0, 80);
    const key = normal(label);
    if (!key || ["unknown", "unknown genre", "other"].includes(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(label);
  }
  return result.length ? result : ["Unfiled"];
}

function safeUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return "";
  if (value.startsWith("/api/cover?")) return value;
  try { return ["https:", "http:"].includes(new URL(value).protocol) ? value : ""; } catch { return ""; }
}

function normalizeRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw fail("Invalid catalogue record.");
  const record = {
    id: text(input.id, "id", 2048),
    artist: text(input.artist, "artist"),
    title: text(input.title, "title"),
    year: String(input.year || "").slice(0, 10),
    genres: genresFor(input.genres || input.genre),
    cover: safeUrl(input.cover),
    musicBrainzUrl: safeUrl(input.musicBrainzUrl),
    source: text(input.source, "source", 100, true) || "catalogue",
    reason: text(input.reason, "reason", 2000, true),
    basedOn: typeof input.basedOn === "string" ? input.basedOn.slice(0, 1000) : input.basedOn && typeof input.basedOn === "object" ? clone(input.basedOn) : "",
    popularity: Number.isFinite(Number(input.popularity)) ? Math.max(0, Math.min(1, Number(input.popularity))) : 0.5
  };
  if (["musicbrainz", "listenbrainz"].includes(input.metadataSource)) record.metadataSource = input.metadataSource;
  if (input.musicBrainzReleaseGroupId) record.musicBrainzReleaseGroupId = text(input.musicBrainzReleaseGroupId, "release group", 100);
  if (input.localAlbumId) record.localAlbumId = text(input.localAlbumId, "local album id", 2048);
  return record;
}

function validateSettings(settings) {
  if (!Number.isInteger(settings.crateSize) || settings.crateSize < 1 || settings.crateSize > 100) throw fail("crateSize must be an integer between 1 and 100.");
  if (!Number.isFinite(settings.dailyTurnover) || settings.dailyTurnover < 0 || settings.dailyTurnover >= 1) throw fail("dailyTurnover must be at least zero and less than one.");
  if (!Number.isInteger(settings.orderMinDays) || !Number.isInteger(settings.orderMaxDays) || settings.orderMinDays < 0 || settings.orderMaxDays < settings.orderMinDays || settings.orderMaxDays > 365) throw fail("Order delays must be whole days between zero and 365, with the minimum no greater than the maximum.");
}

function validateSaved(state) {
  if (!state || state.schemaVersion !== 1 || !Number.isFinite(state.openedAt) || !Number.isFinite(state.advancedAt) || !Number.isInteger(state.seed) || !Number.isInteger(state.rngState) || !Number.isInteger(state.epoch) || !Number.isInteger(state.orderSequence)) throw new Error("Invalid persisted record store state; the existing file has been preserved.");
  for (const key of ["records", "stock", "cooldowns", "staffPickIds", "orders", "collection"]) {
    if (!Array.isArray(state[key])) throw new Error(`Invalid persisted record store ${key}; the existing file has been preserved.`);
  }
  validateSettings(state.settings);
  const ids = new Set();
  for (const record of state.records) {
    normalizeRecord(record);
    if (ids.has(record.id) || typeof record.stockEligible !== "boolean") throw new Error("Invalid persisted record store catalogue; the existing file has been preserved.");
    ids.add(record.id);
  }
  for (const entry of state.stock) {
    if (!ids.has(entry.recordId) || !Number.isFinite(entry.stockedAt) || !(entry.soldAt === null || Number.isFinite(entry.soldAt))) throw new Error("Invalid persisted record store inventory; the existing file has been preserved.");
  }
  for (const order of state.orders) {
    if (!ids.has(order.recordId) || typeof order.id !== "string" || !["ordered", "ready", "collected", "cancelled"].includes(order.status) || !Number.isFinite(Date.parse(order.orderedAt)) || !Number.isFinite(Date.parse(order.arrivesAt))) throw new Error("Invalid persisted record store orders; the existing file has been preserved.");
  }
  for (const receipt of state.collection) {
    if (!ids.has(receipt.recordId) || !Number.isFinite(Date.parse(receipt.selectedAt))) throw new Error("Invalid persisted record store collection; the existing file has been preserved.");
  }
  for (const entry of state.cooldowns) {
    if (typeof entry.key !== "string" || !Number.isFinite(entry.until)) throw new Error("Invalid persisted record store restock dates; the existing file has been preserved.");
  }
}

/**
 * Persistent, single-process store. Album metadata is supplied only by trusted
 * server providers; HTTP callers pass record IDs, never replacement metadata.
 * A six-month epoch bounds catch-up after years offline. Every path crosses the
 * same deterministic epoch boundary, so polling frequency cannot change stock.
 */
export async function createRecordStore(options = {}) {
  const { file, now = Date.now, random = Math.random } = options;
  if (typeof file !== "string" || !file) throw fail("A record store file is required.");
  const clock = () => {
    const value = Number(now());
    if (!Number.isFinite(value) || !Number.isFinite(new Date(value).getTime())) throw fail("Invalid store clock.");
    return value;
  };
  let state;
  try {
    state = JSON.parse(await readFile(file, "utf8"));
    validateSaved(state);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const created = clock();
    const seed = Math.floor(Math.max(0, Math.min(0.999999999, Number(random()) || 0)) * 0xffffffff) || 1;
    state = {
      schemaVersion: 1, openedAt: created, advancedAt: created, lastVisitAt: null,
      seed, rngState: hash(`${seed}:0`), epoch: 0, orderSequence: 0,
      settings: { ...DEFAULTS }, records: [], stock: [], cooldowns: [], staffPickIds: [], orders: [], collection: [],
      profile: { albumCount: 0, artistCount: 0, artists: [], genres: [] },
      recommendations: { status: "idle", provider: "ListenBrainz + MusicBrainz", updatedAt: null, message: "" }
    };
  }
  for (const name of Object.keys(DEFAULTS)) if (Object.hasOwn(options, name)) state.settings[name] = options[name];
  validateSettings(state.settings);
  let library = { albums: [], tracks: [] };
  let recordIndex = new Map(state.records.map((record) => [record.id, record]));
  let localById = new Map();
  let localByKey = new Map();
  let localByRelease = new Map();
  let serial = Promise.resolve();
  let visit = { previousVisitAt: state.lastVisitAt, elapsedDays: 0, soldCount: 0, newCount: 0 };

  const find = (id) => recordIndex.get(id);
  const keyFor = (id) => { const record = find(id); return record ? albumKey(record) : null; };
  const nextRandom = () => {
    state.rngState = (Math.imul(state.rngState, 1664525) + 1013904223) >>> 0;
    return (state.rngState + 0.5) / 4294967296;
  };
  const localMatch = (record) => {
    const releaseId = record.musicBrainzReleaseGroupId || (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(record.id) ? record.id : null);
    return localById.get(record.localAlbumId) || localByKey.get(albumKey(record)) || (releaseId && localByRelease.get(releaseId));
  };
  const decorate = (record) => {
    const { stockEligible, staffCandidate, ...publicRecord } = record;
    const local = localMatch(record);
    const trackIds = local?.trackIds || [];
    const playable = Boolean(local && trackIds.length);
    const entry = state.stock.find((item) => keyFor(item.recordId) === albumKey(record));
    const order = state.orders.find((item) => keyFor(item.recordId) === albumKey(record) && ["ordered", "ready"].includes(item.status));
    return {
      ...clone(publicRecord), localAlbumId: local?.id || null, owned: Boolean(local), playable,
      cover: playable ? `/api/cover?id=${encodeURIComponent(trackIds[0])}` : record.cover,
      inStock: Boolean(entry), stockedAt: entry ? iso(entry.stockedAt) : null,
      orderId: order?.id || null, orderStatus: order?.status || null,
      selected: state.collection.some((item) => keyFor(item.recordId) === albumKey(record))
    };
  };

  function syncLibrary(value) {
    if (!value || !Array.isArray(value.albums) || !Array.isArray(value.tracks)) throw fail("Invalid local library snapshot.");
    library = value;
    indexLibrary();
    for (const record of state.records) if (record.source === "library") record.stockEligible = false;
    const artists = new Map();
    const genres = new Map();
    for (const album of library.albums) {
      if (typeof album.id !== "string" || !album.artist || !album.title) continue;
      const releaseId = album.musicBrainzReleaseGroupId || library.tracks.find((track) => album.trackIds?.includes(track.id) && track.musicBrainzReleaseGroupId)?.musicBrainzReleaseGroupId;
      const id = releaseId || `local:${album.id}`;
      const previous = find(id);
      if (!previous || previous.source === "library") {
        const record = { ...normalizeRecord({ id, artist: album.artist, title: album.title, year: album.year, genres: genresFor(album.genre || album.genres), source: "library", localAlbumId: album.id, musicBrainzReleaseGroupId: releaseId }), stockEligible: true };
        if (previous) Object.assign(previous, record); else { state.records.push(record); recordIndex.set(record.id, record); }
      }
      const artistKey = normal(album.artist);
      const artist = artists.get(artistKey) || { name: album.artist, count: 0 };
      artist.count += 1;
      artists.set(artistKey, artist);
      for (const name of genresFor(album.genre || album.genres)) {
        const genreKey = normal(name);
        const genre = genres.get(genreKey) || { name, count: 0 };
        genre.count += 1;
        genres.set(genreKey, genre);
      }
    }
    const ranked = (map) => [...map.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    state.profile = { ...state.profile, albumCount: library.albums.length, artistCount: artists.size, artists: ranked(artists), genres: ranked(genres) };
    state.stock = state.stock.filter((entry) => find(entry.recordId)?.stockEligible);
    if (!library.albums.length) {
      state.staffPickIds = [];
      for (const record of state.records) record.staffCandidate = false;
      state.recommendations = {
        ...state.recommendations, status: "idle", attemptedAt: null, updatedAt: null, librarySignature: null,
        message: "Add albums to your library so the staff can get to know your taste."
      };
    }
  }

  function indexLibrary() {
    localById = new Map(library.albums.map((album) => [album.id, album]));
    localByKey = new Map(library.albums.map((album) => [albumKey(album), album]));
    localByRelease = new Map();
    const trackIndex = new Map(library.tracks.map((track) => [track.id, track]));
    for (const album of library.albums) {
      if (album.musicBrainzReleaseGroupId) localByRelease.set(album.musicBrainzReleaseGroupId, album);
      for (const id of album.trackIds || []) {
        const releaseId = trackIndex.get(id)?.musicBrainzReleaseGroupId;
        if (releaseId) localByRelease.set(releaseId, album);
      }
    }
  }

  function reservedKeys() {
    return new Set([
      ...state.orders.filter((order) => ["ordered", "ready"].includes(order.status)).map((order) => keyFor(order.recordId)),
      ...state.collection.map((receipt) => keyFor(receipt.recordId))
    ]);
  }

  function fits(record) {
    return record.genres.every((genre) => state.stock.filter((entry) => find(entry.recordId).genres.some((value) => normal(value) === normal(genre))).length < state.settings.crateSize);
  }

  function enforceCapacity() {
    const counts = new Map();
    const keys = new Set();
    state.stock = state.stock.filter((entry) => {
      const record = find(entry.recordId);
      const key = albumKey(record);
      if (keys.has(key) || record.genres.some((genre) => (counts.get(normal(genre)) || 0) >= state.settings.crateSize)) return false;
      keys.add(key);
      for (const genre of record.genres) counts.set(normal(genre), (counts.get(normal(genre)) || 0) + 1);
      return true;
    });
  }

  function putOnShelf(record, time) {
    const rate = state.settings.dailyTurnover;
    // More familiar records tend to move faster, without making obscure stock immortal.
    const hazard = rate > 0 ? -Math.log1p(-rate) * (0.75 + record.popularity * 0.5) : 0;
    const residence = hazard ? Math.max(3_600_000, -Math.log1p(-nextRandom()) / hazard * DAY) : null;
    state.stock.push({ recordId: record.id, stockedAt: time, soldAt: residence === null ? null : time + residence });
  }

  function fill(time) {
    const reserved = reservedKeys();
    const occupied = new Set(state.stock.map((entry) => keyFor(entry.recordId)));
    const cooldown = new Set(state.cooldowns.filter((entry) => entry.until > time).map((entry) => entry.key));
    const counts = new Map();
    for (const entry of state.stock) for (const genre of find(entry.recordId).genres) counts.set(normal(genre), (counts.get(normal(genre)) || 0) + 1);
    const candidates = state.records.filter((record) => record.stockEligible && !reserved.has(albumKey(record)) && !occupied.has(albumKey(record)) && !cooldown.has(albumKey(record))).sort((a, b) => a.id.localeCompare(b.id));
    while (candidates.length) {
      const eligible = candidates.filter((record) => !occupied.has(albumKey(record)) && record.genres.every((genre) => (counts.get(normal(genre)) || 0) < state.settings.crateSize));
      if (!eligible.length) break;
      const preferred = state.staffPickIds.map((id) => eligible.find((record) => record.id === id)).find(Boolean);
      const record = preferred || eligible[Math.floor(nextRandom() * eligible.length)];
      putOnShelf(record, time);
      occupied.add(albumKey(record));
      for (const genre of record.genres) counts.set(normal(genre), (counts.get(normal(genre)) || 0) + 1);
      candidates.splice(candidates.indexOf(record), 1);
    }
  }

  function promotePicks(time) {
    const reserved = reservedKeys();
    const preferredKeys = new Set(state.staffPickIds.map(keyFor));
    for (const id of state.staffPickIds.slice(0, 6)) {
      const record = find(id);
      if (!record?.stockEligible || reserved.has(albumKey(record))) continue;
      if (state.cooldowns.some((entry) => entry.key === albumKey(record) && entry.until > time)) continue;
      const existing = state.stock.find((entry) => keyFor(entry.recordId) === albumKey(record));
      if (existing) {
        record.genres = [...find(existing.recordId).genres];
        existing.recordId = record.id;
        continue;
      }
      while (!fits(record)) {
        const crowded = record.genres.filter((genre) => state.stock.filter((entry) => find(entry.recordId).genres.some((value) => normal(value) === normal(genre))).length >= state.settings.crateSize);
        const evict = state.stock.find((entry) => !preferredKeys.has(keyFor(entry.recordId)) && find(entry.recordId).genres.some((genre) => crowded.some((value) => normal(value) === normal(genre))));
        if (!evict) break;
        state.stock.splice(state.stock.indexOf(evict), 1);
        state.cooldowns.push({ key: keyFor(evict.recordId), until: time + RESTOCK_DELAY });
      }
      if (fits(record)) putOnShelf(record, time);
    }
  }

  function advance(time) {
    time = Math.max(state.advancedAt, time);
    const before = new Map(state.stock.map((entry) => [albumKey(find(entry.recordId)), entry.stockedAt]));
    for (const order of state.orders) if (order.status === "ordered" && Date.parse(order.arrivesAt) <= time) order.status = "ready";
    const targetEpoch = Math.floor((time - state.openedAt) / EPOCH);
    if (targetEpoch > state.epoch && state.settings.dailyTurnover > 0) {
      state.epoch = targetEpoch;
      state.rngState = hash(`${state.seed}:${targetEpoch}`);
      state.stock = [];
      state.cooldowns = [];
      state.advancedAt = state.openedAt + targetEpoch * EPOCH;
      fill(state.advancedAt);
    }
    // No more than one epoch is replayed, including after an arbitrarily long absence.
    while (true) {
      const dates = [...state.stock.map((entry) => entry.soldAt).filter((value) => value !== null), ...state.cooldowns.map((entry) => entry.until)];
      const next = dates.length ? Math.min(...dates) : Infinity;
      if (next > time) break;
      const sold = state.stock.filter((entry) => entry.soldAt !== null && entry.soldAt <= next);
      state.stock = state.stock.filter((entry) => !sold.includes(entry));
      state.cooldowns = state.cooldowns.filter((entry) => entry.until > next);
      for (const entry of sold) state.cooldowns.push({ key: keyFor(entry.recordId), until: next + RESTOCK_DELAY });
      fill(next);
    }
    state.cooldowns = state.cooldowns.filter((entry) => entry.until > time);
    fill(time);
    state.advancedAt = time;
    const after = new Map(state.stock.map((entry) => [albumKey(find(entry.recordId)), entry.stockedAt]));
    return {
      soldCount: [...before].filter(([key, stockedAt]) => !after.has(key) || after.get(key) !== stockedAt).length,
      newCount: [...after].filter(([key, stockedAt]) => !before.has(key) || before.get(key) !== stockedAt).length
    };
  }

  function view() {
    const stock = state.stock.map((entry) => decorate(find(entry.recordId)));
    const preferred = state.staffPickIds.map((id) => stock.find((record) => record.id === id)).filter(Boolean);
    const preferredIds = new Set(preferred.map((record) => record.id));
    const artistCounts = new Map();
    const staffPicks = [];
    for (const record of [...preferred, ...stock.filter((item) => !preferredIds.has(item.id) && find(item.id).staffCandidate)]) {
      const artist = normal(record.artist);
      if ((artistCounts.get(artist) || 0) >= 2) continue;
      staffPicks.push(record);
      artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
      if (staffPicks.length === 6) break;
    }
    const genres = new Map();
    for (const record of state.records.filter((record) => record.stockEligible)) for (const name of record.genres) {
      if (!genres.has(normal(name))) genres.set(normal(name), { name, count: 0 });
    }
    for (const record of stock) for (const name of record.genres) genres.get(normal(name)).count += 1;
    return {
      genres: [...genres.values()].sort((a, b) => a.name.localeCompare(b.name)), stock,
      staffPicks,
      orders: state.orders.map((order) => ({ ...clone(order), record: decorate(find(order.recordId)) })),
      collection: state.collection.map((receipt) => ({ ...clone(receipt), record: decorate(find(receipt.recordId)) })),
      profile: clone(state.profile), recommendations: clone(state.recommendations), settings: clone(state.settings),
      storeOpenedAt: iso(state.openedAt), lastUpdatedAt: iso(state.advancedAt), lastVisitAt: state.lastVisitAt, visit: clone(visit)
    };
  }

  async function persist() {
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
  }

  function transact(operation) {
    const result = serial.then(async () => {
      const previous = clone(state);
      const previousVisit = clone(visit);
      const previousLibrary = library;
      try {
        const result = operation();
        if (JSON.stringify(previous) !== JSON.stringify(state)) await persist();
        return clone(result);
      } catch (error) {
        state = previous;
        recordIndex = new Map(state.records.map((record) => [record.id, record]));
        visit = previousVisit;
        library = previousLibrary;
        indexLibrary();
        throw error;
      }
    });
    serial = result.catch(() => {});
    return result;
  }

  enforceCapacity();
  await persist();
  return {
    snapshot(value) {
      return transact(() => {
        const time = Math.max(state.advancedAt, clock());
        const changes = advance(time);
        if (value !== undefined) { syncLibrary(value); enforceCapacity(); fill(time); }
        visit = { previousVisitAt: state.lastVisitAt, elapsedDays: state.lastVisitAt ? Math.max(0, (time - Date.parse(state.lastVisitAt)) / DAY) : 0, ...changes };
        state.lastVisitAt = iso(time);
        return view();
      });
    },
    ingest(records, settings = {}) {
      return transact(() => {
        if (!Array.isArray(records) || records.length > 2000) throw fail("Invalid catalogue batch.");
        const canonical = records.map(normalizeRecord);
        const time = Math.max(state.advancedAt, clock());
        advance(time);
        const replacesStaffPicks = settings.staffPickIds !== undefined;
        if (replacesStaffPicks) for (const record of state.records) record.staffCandidate = false;
        for (const record of canonical) {
          const previous = find(record.id);
          const stockEligible = Boolean(previous?.stockEligible || !settings.catalogueOnly);
          const matched = replacesStaffPicks && record.source !== "library" && Boolean(record.reason && record.basedOn) && !/^Filed under\b/i.test(record.reason);
          const staffCandidate = Boolean(previous?.staffCandidate || matched);
          // A later genre lookup must not erase a real personalised explanation.
          const explanation = previous?.staffCandidate && !matched ? { reason: previous.reason, basedOn: previous.basedOn } : {};
          // Counter searches often return less metadata. An enquiry must not
          // refile an existing sleeve into Unfiled or remove its known artwork.
          const retained = previous ? {
            genres: settings.catalogueOnly || state.stock.some((entry) => keyFor(entry.recordId) === albumKey(previous))
              || (record.genres.length === 1 && record.genres[0] === "Unfiled") ? previous.genres : record.genres,
            year: record.year || previous.year,
            cover: record.cover || previous.cover,
            musicBrainzUrl: record.musicBrainzUrl || previous.musicBrainzUrl
          } : {};
          if (previous) Object.assign(previous, record, retained, explanation, { stockEligible, staffCandidate }); else {
            const created = { ...record, stockEligible, staffCandidate };
            state.records.push(created);
            recordIndex.set(created.id, created);
          }
        }
        enforceCapacity();
        if (settings.staffPickIds !== undefined) {
          if (!Array.isArray(settings.staffPickIds) || settings.staffPickIds.some((id) => typeof id !== "string" || !find(id))) throw fail("Staff picks must reference known records.");
          const selected = [...new Set(settings.staffPickIds)].slice(0, 6);
          const changed = selected.length !== state.staffPickIds.length || selected.some((id) => !state.staffPickIds.includes(id));
          state.staffPickIds = selected;
          if (changed) promotePicks(time);
        }
        if (settings.profile && typeof settings.profile === "object") state.profile = clone(settings.profile);
        if (settings.recommendations && typeof settings.recommendations === "object") state.recommendations = { ...state.recommendations, ...clone(settings.recommendations) };
        fill(time);
        return view();
      });
    },
    setRecommendations(value) {
      return transact(() => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw fail("Invalid recommendation status.");
        state.recommendations = { ...state.recommendations, ...clone(value) };
        return view();
      });
    },
    getRecord(id) { const record = find(id); return record ? decorate(record) : null; },
    placeOrder(recordId) {
      return transact(() => {
        const record = find(recordId);
        if (!record) throw fail("Record not found. Search the catalogue before placing an order.", 404);
        const time = Math.max(state.advancedAt, clock());
        advance(time);
        const key = albumKey(record);
        const active = state.orders.find((order) => keyFor(order.recordId) === key && ["ordered", "ready"].includes(order.status));
        if (active) return { order: { ...clone(active), record: decorate(record) }, snapshot: view() };
        if (state.collection.some((receipt) => keyFor(receipt.recordId) === key)) throw fail("This record is already in your collection.", 409);
        if (state.stock.some((entry) => keyFor(entry.recordId) === key)) throw fail("This record is in stock. Choose it from the crate.", 409);
        state.orderSequence += 1;
        const fraction = hash(`${state.seed}:order:${state.orderSequence}`) / 4294967296;
        const days = state.settings.orderMinDays + Math.floor(fraction * (state.settings.orderMaxDays - state.settings.orderMinDays + 1));
        const order = { id: `order-${state.orderSequence}`, recordId: record.id, status: days === 0 ? "ready" : "ordered", orderedAt: iso(time), arrivesAt: iso(time + days * DAY) };
        state.orders.push(order);
        return { order: { ...clone(order), record: decorate(record) }, snapshot: view() };
      });
    },
    cancelOrder(orderId) {
      return transact(() => {
        const order = state.orders.find((item) => item.id === orderId);
        if (!order) throw fail("Order not found.", 404);
        if (order.status === "collected") throw fail("A collected order cannot be cancelled.", 409);
        const time = Math.max(state.advancedAt, clock());
        advance(time);
        if (order.status !== "cancelled") { order.status = "cancelled"; order.cancelledAt = iso(time); }
        fill(time);
        return { order: { ...clone(order), record: decorate(find(order.recordId)) }, snapshot: view() };
      });
    },
    collect(recordId) {
      return transact(() => {
        const record = find(recordId);
        if (!record) throw fail("Record not found.", 404);
        const time = Math.max(state.advancedAt, clock());
        advance(time);
        const key = albumKey(record);
        const existing = state.collection.find((receipt) => keyFor(receipt.recordId) === key);
        if (existing) return { record: decorate(find(existing.recordId)), receipt: clone(existing), snapshot: view() };
        const order = state.orders.find((item) => keyFor(item.recordId) === key && ["ordered", "ready"].includes(item.status));
        if (order?.status === "ordered") throw fail("Your special order has not arrived yet.", 409);
        if (!order && !state.stock.some((entry) => keyFor(entry.recordId) === key)) throw fail("This record is not in stock. Ask the staff to order it.", 409);
        if (order) { order.status = "collected"; order.collectedAt = iso(time); }
        const receipt = { recordId: record.id, selectedAt: iso(time), source: order ? "special-order" : "store", ...(order ? { orderId: order.id } : {}) };
        state.collection.push(receipt);
        state.stock = state.stock.filter((entry) => keyFor(entry.recordId) !== key);
        fill(time);
        return { record: decorate(record), receipt: clone(receipt), snapshot: view() };
      });
    }
  };
}
