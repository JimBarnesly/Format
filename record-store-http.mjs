import { createHash } from "node:crypto";

const DAY = 86_400_000;
const errorWithStatus = (message, status) => Object.assign(new Error(message), { status });
const clean = (value) => typeof value === "string" ? value.trim() : "";

function librarySignature(library) {
  return createHash("sha256").update(JSON.stringify((library?.albums || []).map((album) =>
    [album.id, album.artist, album.title, album.genre, album.trackIds?.length || 0]
  ).sort((left, right) => String(left[0]).localeCompare(String(right[0]))))).digest("hex");
}

function send(response, status, value, extraHeaders = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders
  });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
    throw errorWithStatus("Send the request as JSON.", 415);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 8192) throw errorWithStatus("The request is too large.", 413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw errorWithStatus("The request must contain a JSON object.", 400);
  }
}

function identifier(value) {
  const id = clean(value);
  if (!id || id.length > 1024 || /[\u0000-\u001f]/.test(id)) {
    throw errorWithStatus("Choose a record from the store.", 400);
  }
  return id;
}

/** HTTP boundary for the store. Provider work never holds the inventory lock. */
export function createRecordStoreHandler({
  store, catalogue, getLibrary, acquire, getAcquisition = () => null,
  now = Date.now, refreshIntervalMs = DAY, retryIntervalMs = 5 * 60_000,
  onError = (error) => console.error("Record store:", error.message)
}) {
  let refreshJob = null;
  const genreJobs = new Map();
  const genreAttempts = new Map();
  const searchJobs = new Map();
  let lastSearchAt = -Infinity;

  async function snapshot() {
    let value = await store.snapshot(getLibrary());
    if (value.recommendations?.status === "loading" && !refreshJob) {
      // A process may have stopped mid-refresh; persisted progress is not a live job.
      await store.setRecommendations({
        ...value.recommendations, status: "idle", attemptedAt: "1970-01-01T00:00:00.000Z",
        message: "The previous catalogue refresh was interrupted. The staff will try again."
      });
      value = await store.snapshot(getLibrary());
    }
    return {
      ...value,
      collection: value.collection.map((item) => ({
        ...item,
        acquisition: getAcquisition(item.recordId, item.record) || null
      })),
      loadingGenres: [...genreJobs.keys()],
      genreErrors: Object.fromEntries([...genreAttempts.entries()]
        .filter(([, value]) => value.error).map(([genre, value]) => [genre, value.error]))
    };
  }

  function startRefresh(current, force = false) {
    if (refreshJob) return false;
    const profile = getLibrary();
    if (!profile?.albums?.length) return false;
    const signature = librarySignature(profile);
    const previous = current.recommendations || {};
    const attempted = Date.parse(previous.attemptedAt || previous.updatedAt || "");
    const age = Number.isFinite(attempted) ? Math.max(0, now() - attempted) : Infinity;
    const unchanged = previous.librarySignature === signature;
    // A refresh button cannot overwhelm a provider or bypass its cache.
    if (age < retryIntervalMs || (!force && unchanged && ["ready", "empty"].includes(previous.status) && age < refreshIntervalMs)) return false;
    const attemptedAt = new Date(now()).toISOString();
    const status = { ...previous, attemptedAt, librarySignature: signature };
    const discardIfLibraryChanged = async () => {
      const latest = getLibrary();
      if (latest && librarySignature(latest) === signature) return false;
      // A completed empty scan clears personalised picks in the store. An
      // unavailable scan preserves them until the current library is known.
      await store.snapshot(latest);
      if (!latest || latest.albums.length) {
        await store.setRecommendations({
          status: "idle", attemptedAt: "1970-01-01T00:00:00.000Z", librarySignature: null,
          message: latest
            ? "Your collection changed. The staff will find fresh matches on your next visit."
            : "Your library is scanning. The staff will try again when it is ready."
        });
      }
      return true;
    };
    refreshJob = (async () => {
      await store.setRecommendations({ ...status, status: "loading", message: "The staff are finding records for your shelves." });
      try {
        const result = await catalogue.recommendations(profile);
        if (await discardIfLibraryChanged()) return;
        if (result?.provider === "unavailable" && result.message?.startsWith("No new matching albums")) {
          await store.ingest([], {
            staffPickIds: [], profile: result.profile,
            recommendations: { ...status, status: "empty", updatedAt: new Date(now()).toISOString(), message: result.message }
          });
          return;
        }
        if (!result || result.provider === "unavailable") {
          throw errorWithStatus(result?.message || "External recommendations are temporarily unavailable.", 503);
        }
        await store.ingest(result.records || [], {
          staffPickIds: result.staffPickIds || [],
          profile: result.profile,
          recommendations: {
            ...status, status: "ready", provider: result.provider,
            updatedAt: new Date(now()).toISOString(), message: result.message || "Matched to your collection."
          }
        });
      } catch (error) {
        if (await discardIfLibraryChanged()) return;
        onError(error);
        await store.setRecommendations({
          ...status, status: "offline",
          message: "Recommendations are temporarily unavailable. Existing stock and orders are still here."
        });
      }
    })().catch(onError).finally(() => { refreshJob = null; });
    return true;
  }

  function browseGenre(genre) {
    if (genreJobs.has(genre)) return;
    const last = genreAttempts.get(genre);
    if (last && now() - last.at < (last.error ? retryIntervalMs : refreshIntervalMs)) return;
    // Keep arbitrary custom genre submissions from building an unbounded queue.
    if (genreJobs.size >= 3) throw errorWithStatus("The staff are filling a few crates. Try this genre again shortly.", 429);
    genreAttempts.set(genre, { at: now(), error: null });
    const job = (async () => {
      try {
        const records = await catalogue.genre(genre);
        await store.ingest(records);
        genreAttempts.set(genre, {
          at: now(), error: records.length ? null : "No catalogue matches for this genre yet. Try a broader genre."
        });
      } catch (error) {
        onError(error);
        genreAttempts.set(genre, { at: now(), error: "This crate could not be restocked online. Its existing records are still available." });
      }
    })().catch(onError).finally(() => { genreJobs.delete(genre); });
    genreJobs.set(genre, job);
  }

  async function searchCatalogue(query) {
    const key = query.toLocaleLowerCase();
    if (searchJobs.has(key)) return searchJobs.get(key);
    if (searchJobs.size >= 2 || now() - lastSearchAt < 1000) {
      throw errorWithStatus("Please wait a moment before searching again.", 429);
    }
    lastSearchAt = now();
    const job = (async () => {
      const records = await catalogue.search(query);
      // Searching is an enquiry, not a delivery: results must not enter stock.
      await store.ingest(records, { catalogueOnly: true });
      await store.snapshot(getLibrary());
      return records.map((record) => store.getRecord(record.id)).filter(Boolean);
    })().finally(() => { searchJobs.delete(key); });
    searchJobs.set(key, job);
    return job;
  }

  const handle = async (request, response, url) => {
    if (url.pathname !== "/api/store" && !url.pathname.startsWith("/api/store/")) return false;
    const route = url.pathname;
    const cancelMatch = route.match(/^\/api\/store\/orders\/([^/]+)\/cancel$/);
    const expected = route === "/api/store" || route === "/api/store/search" ? "GET"
      : ["/api/store/refresh", "/api/store/browse", "/api/store/orders", "/api/store/collect"].includes(route) || cancelMatch ? "POST" : null;
    if (!expected) { send(response, 404, { error: "Store endpoint not found." }); return true; }
    if (request.method !== expected) {
      send(response, 405, { error: `Use ${expected} for this store endpoint.` }, { allow: expected });
      return true;
    }
    try {
      if (expected === "POST" && request.headers.origin) {
        let origin;
        try { origin = new URL(request.headers.origin); } catch { throw errorWithStatus("Invalid request origin.", 403); }
        if (origin.host !== request.headers.host) throw errorWithStatus("Open the record store directly to make a selection.", 403);
      }
      if (route === "/api/store") {
        const current = await snapshot();
        const started = startRefresh(current);
        send(response, 200, started ? { ...await snapshot(), visit: current.visit } : current);
      } else if (route === "/api/store/search") {
        const query = clean(url.searchParams.get("q"));
        if (query.length > 200) throw errorWithStatus("Use a shorter album or artist name.", 400);
        if (query.length < 2) { send(response, 200, { records: [] }); return true; }
        send(response, 200, { records: await searchCatalogue(query) });
      } else {
        const body = await readBody(request);
        if (route === "/api/store/collect" && !getLibrary()) {
          send(response, 503, { error: "Your library is still scanning. The record is still on the shelf; try again in a moment." }, { "retry-after": "2" });
          return true;
        }
        const current = await snapshot();
        if (route === "/api/store/refresh") {
          startRefresh(current, true);
          send(response, 202, { snapshot: await snapshot(), refreshing: Boolean(refreshJob) });
        } else if (route === "/api/store/browse") {
          const genre = clean(body.genre).toLocaleLowerCase();
          if (genre.length < 2 || genre.length > 80 || /[\u0000-\u001f]/.test(genre)) throw errorWithStatus("Choose a genre between 2 and 80 characters.", 400);
          browseGenre(genre);
          send(response, 200, await snapshot());
        } else if (route === "/api/store/orders") {
          const result = await store.placeOrder(identifier(body.recordId));
          send(response, 201, { ...result, snapshot: await snapshot() });
        } else if (cancelMatch) {
          const result = await store.cancelOrder(identifier(decodeURIComponent(cancelMatch[1])));
          send(response, 200, { ...result, snapshot: await snapshot() });
        } else if (route === "/api/store/collect") {
          const result = await store.collect(identifier(body.recordId));
          if (result.record.playable && result.record.localAlbumId) {
            send(response, 200, { ...result, localAlbumId: result.record.localAlbumId, snapshot: await snapshot() });
          } else {
            // The durable receipt allows safe retries after a crash or failed acquisition.
            try {
              const acquisition = await acquire(result.record);
              send(response, 202, { ...result, acquisition, snapshot: await snapshot() });
            } catch (error) {
              onError(error);
              send(response, 503, {
                ...result, snapshot: await snapshot(), selected: true,
                error: "Your record is held at the counter, but audio acquisition could not start. You can retry from the counter."
              });
            }
          }
        }
      }
    } catch (error) {
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
      if (status >= 500) onError(error);
      send(response, status, { error: status < 500 ? error.message : "The store service is temporarily unavailable. Please try again." });
    }
    return true;
  };
  // Await background work in tests and graceful shutdown without exposing a test HTTP API.
  handle.idle = async () => { await Promise.allSettled([refreshJob, ...genreJobs.values(), ...searchJobs.values()].filter(Boolean)); };
  return handle;
}
