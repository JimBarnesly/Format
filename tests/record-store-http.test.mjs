import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRecordStore } from "../record-store.mjs";
import { createRecordStoreHandler } from "../record-store-http.mjs";

const DAY = 86_400_000;
const record = (number, extra = {}) => ({
  id: `11111111-1111-4111-8111-${String(number).padStart(12, "0")}`,
  artist: `Fixture Artist ${number}`, title: `Fixture Record ${number}`, year: "2020",
  genres: ["rock"], source: "musicbrainz", ...extra
});

async function harness(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "format-store-http-"));
  let time = Date.parse("2026-12-03T04:00:00Z");
  let library = options.library || { albums: [], tracks: [] };
  const acquisitions = new Map();
  const store = await createRecordStore({
    file: join(directory, "store.json"), now: () => time, random: () => 0.45,
    crateSize: 3, dailyTurnover: 0.08, orderMinDays: 2, orderMaxDays: 5
  });
  const handler = createRecordStoreHandler({
    store,
    catalogue: {
      recommendations: async () => ({ records: [], provider: "musicbrainz", profile: {} }),
      search: async () => [record(100)], genre: async () => [record(101)],
      ...options.catalogue
    },
    getLibrary: () => library,
    acquire: options.acquire || (async (item) => {
      if (!acquisitions.has(item.id)) acquisitions.set(item.id, { id: item.id, status: "queued" });
      return acquisitions.get(item.id);
    }),
    getAcquisition: (id) => acquisitions.get(id), now: () => time, onError: () => {}
  });
  const server = createServer(async (request, response) => {
    const handled = await handler(request, response, new URL(request.url, `http://${request.headers.host}`));
    if (!handled) { response.writeHead(404); response.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await handler.idle();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const request = async (path = "", body, overrides = {}) => {
    const response = await fetch(`${base}/api/store${path}`, {
      ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      ...overrides
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { store, handler, acquisitions, request, advance: (ms) => { time += ms; }, setLibrary: (value) => { library = value; } };
}

test("counter search registers trusted metadata without putting requested albums straight onto the shelf", async (t) => {
  const { request, acquisitions } = await harness(t);
  const found = await request("/search?q=Fixture");
  assert.equal(found.status, 200);
  assert.equal(found.body.records[0].id, record(100).id);
  const stock = await request();
  assert.equal(stock.body.stock.some((item) => item.id === record(100).id), false);
  const premature = await request("/collect", { recordId: record(100).id, arrivesAt: "2000-01-01", owned: true });
  assert.equal(premature.status, 409);
  assert.equal(acquisitions.size, 0);
  assert.equal(stock.headers.get("cache-control"), "no-store");
});

test("special orders keep their delivery dates, cannot be collected early, and queue once after arrival", async (t) => {
  const { request, advance, acquisitions } = await harness(t);
  await request("/search?q=Fixture");
  const first = await request("/orders", { recordId: record(100).id, arrivesAt: "2000-01-01" });
  assert.equal(first.status, 201);
  const second = await request("/orders", { recordId: record(100).id });
  assert.equal(first.body.order.id, second.body.order.id);
  assert.equal(first.body.order.arrivesAt, second.body.order.arrivesAt);
  assert.equal((await request("/collect", { recordId: record(100).id })).status, 409);
  advance(6 * DAY);
  assert.equal((await request()).body.orders[0].status, "ready");
  const collected = await request("/collect", { recordId: record(100).id });
  assert.equal(collected.status, 202);
  assert.equal(collected.body.acquisition.status, "queued");
  const retry = await request("/collect", { recordId: record(100).id });
  assert.equal(retry.status, 202);
  assert.equal(acquisitions.size, 1);
  assert.equal(retry.body.snapshot.orders[0].status, "collected");
  assert.equal(retry.body.snapshot.collection.length, 1);
});

test("choosing playable local stock returns its real album identity without acquisition", async (t) => {
  const library = {
    albums: [{ id: "local-a", artist: "Local Fixture", title: "Owned Fixture", genre: "rock", trackIds: ["track-a"] }],
    tracks: [{ id: "track-a", album: "Owned Fixture", artist: "Local Fixture" }]
  };
  const { request, handler, acquisitions } = await harness(t, { library });
  await request();
  await handler.idle();
  const stock = (await request()).body.stock.find((item) => item.localAlbumId === "local-a");
  assert.ok(stock);
  const selected = await request("/collect", { recordId: stock.id });
  assert.equal(selected.status, 200);
  assert.equal(selected.body.localAlbumId, "local-a");
  assert.equal(acquisitions.size, 0);
});

test("failed audio acquisition keeps a durable selection that can be retried", async (t) => {
  let fail = true;
  const { request, store } = await harness(t, { acquire: async (item) => {
    if (fail) throw new Error("fixture downloader unavailable");
    return { id: item.id, status: "queued" };
  } });
  await store.ingest([record(1)]);
  const first = await request("/collect", { recordId: record(1).id });
  assert.equal(first.status, 503);
  assert.equal(first.body.selected, true);
  assert.equal(first.body.snapshot.collection.length, 1);
  fail = false;
  const second = await request("/collect", { recordId: record(1).id });
  assert.equal(second.status, 202);
  assert.equal(second.body.snapshot.collection.length, 1);
});

test("recommendation work runs in the background, is coalesced, and cannot be spammed by refresh", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  let calls = 0;
  const { request, handler, store } = await harness(t, {
    library: { albums: [{ id: "seed", artist: "Seed Artist", title: "Seed Album", genre: "rock", trackIds: [] }], tracks: [] },
    catalogue: { recommendations: async () => {
      calls += 1;
      await pending;
      return { records: [record(2)], staffPickIds: [record(2).id], provider: "listenbrainz", message: "Matched to Seed Artist" };
    } }
  });
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.body.recommendations.status, "loading");
  for (let index = 0; index < 3; index += 1) await request("/refresh", {});
  assert.equal(calls, 1);
  finish();
  await handler.idle();
  assert.equal((await store.snapshot()).recommendations.status, "ready");
  await request("/refresh", {});
  assert.equal(calls, 1);
});

test("an interrupted refresh immediately retries a non-empty library once and retains existing stock", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  t.after(() => finish());
  let calls = 0;
  const picked = record(2, { reason: "Matched to Seed Artist.", basedOn: "Seed Artist" });
  const { request, handler, store } = await harness(t, {
    library: { albums: [{ id: "seed", artist: "Seed Artist", title: "Seed Album", trackIds: [] }], tracks: [] },
    catalogue: { recommendations: async () => {
      calls += 1;
      await pending;
      return { records: [picked], staffPickIds: [picked.id], provider: "listenbrainz" };
    } }
  });
  await store.ingest([record(1)]);
  await store.setRecommendations({
    status: "loading", attemptedAt: "2026-12-03T04:00:00.000Z", librarySignature: "interrupted"
  });
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.body.recommendations.status, "loading");
  assert.ok(first.body.stock.some((item) => item.id === record(1).id));
  assert.equal(calls, 1);
  await request();
  await request("/refresh", {});
  assert.equal(calls, 1);
  finish();
  await handler.idle();
  const current = (await request()).body;
  assert.equal(current.recommendations.status, "ready");
  assert.deepEqual(current.staffPicks.map((item) => item.id), [picked.id]);
  assert.ok(current.stock.some((item) => item.id === record(1).id));
  assert.equal(calls, 1);
});

test("unavailable providers leave persisted stock and orders intact", async (t) => {
  const { request, handler, store } = await harness(t, {
    library: { albums: [{ id: "seed", artist: "Seed", title: "Seed", trackIds: [] }], tracks: [] },
    catalogue: { recommendations: async () => { throw new Error("offline"); } }
  });
  const cachedPick = record(1, { reason: "Matched to Seed through listener similarity.", basedOn: "Seed" });
  await store.ingest([cachedPick, record(2)], { staffPickIds: [cachedPick.id] });
  await store.ingest([record(100)], { catalogueOnly: true });
  await store.placeOrder(record(100).id);
  await request();
  await handler.idle();
  const current = (await request()).body;
  assert.equal(current.recommendations.status, "offline");
  assert.ok(current.stock.find((item) => item.id === record(1).id));
  assert.deepEqual(current.staffPicks.map((item) => item.id), [cachedPick.id]);
  assert.equal(current.orders.length, 1);
});

test("successful recommendations replace prior candidates and successful no-matches clear picks without removing stock", async (t) => {
  const oldPick = record(1, { reason: "Matched to Old Seed.", basedOn: "Old Seed" });
  const newPick = record(2, { reason: "Matched to New Seed.", basedOn: "New Seed" });
  let result = { records: [oldPick], staffPickIds: [oldPick.id], provider: "listenbrainz" };
  const { request, handler, store, setLibrary, advance } = await harness(t, {
    library: { albums: [{ id: "old-seed", artist: "Old Seed", title: "Old Album", trackIds: [] }], tracks: [] },
    catalogue: { recommendations: async () => result }
  });
  await request();
  await handler.idle();
  assert.deepEqual((await request()).body.staffPicks.map((item) => item.id), [oldPick.id]);
  await store.ingest([record(100)], { catalogueOnly: true });
  await store.placeOrder(record(100).id);

  setLibrary({ albums: [{ id: "new-seed", artist: "New Seed", title: "New Album", trackIds: [] }], tracks: [] });
  result = { records: [newPick], staffPickIds: [newPick.id], provider: "listenbrainz" };
  advance(6 * 60_000);
  await request();
  await handler.idle();
  let current = (await request()).body;
  assert.deepEqual(current.staffPicks.map((item) => item.id), [newPick.id]);
  assert.ok(current.stock.some((item) => item.id === oldPick.id));

  result = { records: [], staffPickIds: [], provider: "unavailable", message: "No new matching albums were found for this library yet." };
  advance(6 * 60_000);
  await request("/refresh", {});
  await handler.idle();
  current = (await request()).body;
  assert.equal(current.recommendations.status, "empty");
  assert.deepEqual(current.staffPicks, []);
  assert.ok(current.stock.some((item) => item.id === oldPick.id));
  assert.ok(current.stock.some((item) => item.id === newPick.id));
  assert.equal(current.orders.length, 1);
});

test("successful empty batches clear previous picks even when the provider omits preferred IDs", async (t) => {
  const cachedPick = record(1, { reason: "Matched to Seed.", basedOn: "Seed" });
  const { request, handler, store } = await harness(t, {
    library: { albums: [{ id: "seed", artist: "Seed", title: "Album", trackIds: [] }], tracks: [] },
    catalogue: { recommendations: async () => ({ records: [], provider: "musicbrainz" }) }
  });
  await store.ingest([cachedPick], { staffPickIds: [cachedPick.id] });
  await request();
  await handler.idle();
  const current = (await request()).body;
  assert.deepEqual(current.staffPicks, []);
  assert.ok(current.stock.some((item) => item.id === cachedPick.id));
});

test("an empty completed library clears old picks and cannot be overwritten by an earlier refresh", async (t) => {
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  t.after(() => finish());
  const cachedPick = record(1, { reason: "Matched to Old Seed.", basedOn: "Old Seed" });
  const stalePick = record(2, { reason: "Also matched to Old Seed.", basedOn: "Old Seed" });
  let calls = 0;
  const { request, handler, store, setLibrary, advance } = await harness(t, {
    library: { albums: [{ id: "seed", artist: "Old Seed", title: "Album", trackIds: [] }], tracks: [] },
    catalogue: { recommendations: async () => {
      calls += 1;
      await pending;
      return { records: [stalePick], staffPickIds: [stalePick.id], provider: "listenbrainz" };
    } }
  });
  await store.ingest([cachedPick], { staffPickIds: [cachedPick.id] });
  await store.ingest([record(100)], { catalogueOnly: true });
  await store.placeOrder(record(100).id);
  await request();
  setLibrary(undefined);
  assert.deepEqual((await request()).body.staffPicks.map((item) => item.id), [cachedPick.id]);
  setLibrary({ albums: [], tracks: [] });
  assert.deepEqual((await request()).body.staffPicks, []);
  finish();
  await handler.idle();
  advance(6 * 60_000);
  const current = (await request()).body;
  assert.equal(current.profile.albumCount, 0);
  assert.equal(current.recommendations.status, "idle");
  assert.match(current.recommendations.message, /Add albums/);
  assert.deepEqual(current.staffPicks, []);
  assert.ok(current.stock.some((item) => item.id === cachedPick.id));
  assert.equal(current.orders.length, 1);
  assert.equal(store.getRecord(stalePick.id), null);
  assert.equal(calls, 1);
});

test("changed libraries discard stale recommendation success or failure and can refresh immediately", async (t) => {
  for (const fail of [false, true]) {
    await t.test(fail ? "stale failure" : "stale success", async (t) => {
      let finish;
      const pending = new Promise((resolve) => { finish = resolve; });
      t.after(() => finish());
      const oldPick = record(1, { reason: "Matched to Old Seed.", basedOn: "Old Seed" });
      const newPick = record(2, { reason: "Matched to New Seed.", basedOn: "New Seed" });
      const seeds = [];
      const { request, handler, store, setLibrary } = await harness(t, {
        library: { albums: [{ id: "old-seed", artist: "Old Seed", title: "Old Album", trackIds: [] }], tracks: [] },
        catalogue: { recommendations: async (profile) => {
          seeds.push(profile.albums[0].artist);
          if (seeds.length === 1) {
            await pending;
            if (fail) throw new Error("Old profile lookup failed.");
            return { records: [oldPick], staffPickIds: [oldPick.id], provider: "listenbrainz" };
          }
          return { records: [newPick], staffPickIds: [newPick.id], provider: "listenbrainz" };
        } }
      });
      await request();
      setLibrary({ albums: [{ id: "new-seed", artist: "New Seed", title: "New Album", trackIds: [] }], tracks: [] });
      await request();
      finish();
      await handler.idle();
      const discarded = await store.snapshot();
      assert.equal(discarded.recommendations.status, "idle");
      assert.equal(discarded.profile.artists[0].name, "New Seed");
      assert.equal(store.getRecord(oldPick.id), null);
      await request();
      await handler.idle();
      const current = (await request()).body;
      assert.deepEqual(seeds, ["Old Seed", "New Seed"]);
      assert.equal(current.recommendations.status, "ready");
      assert.deepEqual(current.staffPicks.map((item) => item.id), [newPick.id]);
    });
  }
});

test("store HTTP boundary rejects forged records, wrong methods, forms, and cross-origin mutations", async (t) => {
  const { request } = await harness(t);
  assert.equal((await request("/collect", { recordId: "unknown", artist: "Injected", title: "Injected" })).status, 404);
  assert.equal((await request("/orders", undefined)).status, 405);
  assert.equal((await request("/missing")).status, 404);
  assert.equal((await request("/collect", {}, { headers: { "content-type": "application/json", origin: "https://external.invalid" } })).status, 403);
  assert.equal((await request("/orders", {}, { headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await request("/orders", {}, { body: "{broken" })).status, 400);
  assert.equal((await request("/browse", { genre: "" })).status, 400);
  assert.equal((await request("/search?q=" + "a".repeat(201))).status, 400);
});
