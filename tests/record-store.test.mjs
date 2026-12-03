import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRecordStore } from "../record-store.mjs";

const DAY = 86_400_000;
const START = Date.parse("2026-12-03T08:00:00Z");
const records = (count = 80, genre = "Rock") => Array.from({ length: count }, (_, index) => ({
  id: `release-${genre}-${index}`, artist: `Artist ${index}`, title: `Album ${index}`,
  year: "2000", genres: [genre], source: "musicbrainz", popularity: 0.5,
  cover: `https://coverartarchive.org/release-group/${index}/front-250`
}));

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "format-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let time = START;
  const file = join(root, "record-store.json");
  const configuration = { file, now: () => time, random: () => 0.125, ...options };
  const store = await createRecordStore(configuration);
  return { root, file, store, configuration, at: (value) => { time = value; }, advance: (days) => { time += days * DAY; } };
}

const inventory = (snapshot) => snapshot.stock.map(({ id, stockedAt, genres }) => ({ id, stockedAt, genres })).sort((a, b) => a.id.localeCompare(b.id));

test("local records seed finite genre crates and keep owned playback metadata", async (t) => {
  const { store } = await fixture(t, { crateSize: 2, dailyTurnover: 0 });
  const library = {
    albums: [
      { id: "a", artist: "One", title: "First", genre: "Rock; Alternative", trackIds: ["track-1"] },
      { id: "b", artist: "Two", title: "Second", genre: "Rock", trackIds: ["track-2"] },
      { id: "c", artist: "Three", title: "Third", genre: "Rock", trackIds: ["track-3"] },
      { id: "d", artist: "Four", title: "Fourth", genre: "Jazz", trackIds: ["track-4"] }
    ],
    tracks: [1, 2, 3, 4].map((number) => ({ id: `track-${number}` }))
  };
  const snapshot = await store.snapshot(library);
  assert.equal(snapshot.profile.albumCount, 4);
  assert.equal(snapshot.profile.artistCount, 4);
  assert.equal(snapshot.genres.find((genre) => genre.name === "Rock").count, 2);
  assert(snapshot.stock.every((record) => record.owned && record.playable && record.localAlbumId));
  assert(snapshot.stock.every((record) => record.cover.startsWith("/api/cover?id=")));
  assert.equal(new Set(snapshot.stock.map((record) => record.id)).size, snapshot.stock.length);
});

test("refreshes and restarts preserve the exact inventory and stored configuration", async (t) => {
  const { store, file, configuration, advance } = await fixture(t, { crateSize: 12 });
  await store.ingest(records());
  const first = await store.snapshot();
  const second = await store.snapshot();
  assert.deepEqual(inventory(second), inventory(first));
  advance(0.001);
  assert.deepEqual(inventory(await store.snapshot()), inventory(first));
  const restarted = await createRecordStore({ file, now: configuration.now });
  const restored = await restarted.snapshot();
  assert.deepEqual(inventory(restored), inventory(first));
  assert.equal(restored.settings.crateSize, 12);
});

test("daily visits and a single fortnight absence produce the same elapsed-time stock", async (t) => {
  const f = await fixture(t, { crateSize: 12 });
  await f.store.ingest(records(100));
  const original = await f.store.snapshot();
  const secondFile = join(f.root, "other.json");
  await writeFile(secondFile, await readFile(f.file));
  const other = await createRecordStore({ ...f.configuration, file: secondFile });
  let frequent;
  for (let day = 1; day <= 14; day += 1) {
    f.at(START + day * DAY);
    frequent = await f.store.snapshot();
  }
  const absent = await other.snapshot();
  assert.deepEqual(inventory(frequent), inventory(absent));
  assert.notDeepEqual(inventory(absent), inventory(original));
  assert.equal(absent.visit.elapsedDays, 14);
  assert(absent.visit.soldCount > 0 && absent.visit.newCount > 0);
  assert.equal(absent.stock.length, 12);
});

test("epoch catch-up stays deterministic across years offline", { timeout: 10_000 }, async (t) => {
  const f = await fixture(t, { crateSize: 8 });
  await f.store.ingest(records(80));
  const secondFile = join(f.root, "other.json");
  await writeFile(secondFile, await readFile(f.file));
  const other = await createRecordStore({ ...f.configuration, file: secondFile });
  for (const days of [90, 181, 360, 600, 1000, 10_000, 18_250]) {
    f.at(START + days * DAY);
    await f.store.snapshot();
  }
  const oneJump = await other.snapshot();
  assert.deepEqual(inventory(await f.store.snapshot()), inventory(oneJump));
  assert.equal(oneJump.stock.length, 8);
  assert(oneJump.stock.every((record) => Date.parse(record.stockedAt) <= START + 18_250 * DAY));
});

test("zero turnover preserves stock through years and a backwards clock", async (t) => {
  const f = await fixture(t, { crateSize: 4, dailyTurnover: 0 });
  await f.store.ingest(records());
  const first = inventory(await f.store.snapshot());
  f.advance(1000);
  assert.deepEqual(inventory(await f.store.snapshot()), first);
  f.at(START - DAY);
  assert.deepEqual(inventory(await f.store.snapshot()), first);
});

test("orders keep their delivery dates, reject early collection, and stay reserved", async (t) => {
  const f = await fixture(t, { crateSize: 2 });
  await f.store.ingest(records(10));
  const special = { id: "special", artist: "Special Artist", title: "Rare Record", genres: ["Rock"], source: "musicbrainz" };
  await f.store.ingest([special], { catalogueOnly: true });
  assert.equal(f.store.getRecord("special").inStock, false);
  const first = await f.store.placeOrder("special");
  assert.equal(first.order.status, "ordered");
  const delay = (Date.parse(first.order.arrivesAt) - START) / DAY;
  assert(delay >= 2 && delay <= 5);
  const duplicates = await Promise.all(Array.from({ length: 6 }, () => f.store.placeOrder("special")));
  assert(duplicates.every(({ order }) => order.id === first.order.id && order.arrivesAt === first.order.arrivesAt));
  await assert.rejects(f.store.collect("special"), (error) => error.status === 409 && /not arrived/.test(error.message));
  const restarted = await createRecordStore(f.configuration);
  assert.equal((await restarted.placeOrder("special")).order.arrivesAt, first.order.arrivesAt);
  f.at(Date.parse(first.order.arrivesAt));
  assert.equal((await restarted.snapshot()).orders[0].status, "ready");
  f.advance(3000);
  const later = await restarted.snapshot();
  assert.equal(later.orders[0].status, "ready");
  assert(!later.stock.some((record) => record.id === "special"));
  const collected = await restarted.collect("special");
  assert.equal(collected.snapshot.orders[0].status, "collected");
  assert.equal(collected.receipt.source, "special-order");
  assert.equal(collected.snapshot.collection.length, 1);
  assert.deepEqual((await restarted.collect("special")).receipt, collected.receipt);
});

test("availability checks reject forged IDs and ordering stock; concurrent collection is idempotent", async (t) => {
  const { store } = await fixture(t, { crateSize: 3, dailyTurnover: 0 });
  await store.ingest(records(20));
  const before = await store.snapshot();
  const id = before.stock[0].id;
  await assert.rejects(store.placeOrder(id), (error) => error.status === 409);
  await assert.rejects(store.collect("untrusted-client-record"), (error) => error.status === 404);
  await assert.rejects(store.placeOrder("untrusted-client-record"), (error) => error.status === 404);
  const unavailable = records(20).find((record) => !before.stock.some((stock) => stock.id === record.id));
  await assert.rejects(store.collect(unavailable.id), (error) => error.status === 409);
  const collected = await Promise.all(Array.from({ length: 8 }, () => store.collect(id)));
  assert(collected.every((result) => result.receipt.selectedAt === collected[0].receipt.selectedAt));
  const after = await store.snapshot();
  assert.equal(after.collection.length, 1);
  assert.equal(after.stock.length, 3);
  assert(!after.stock.some((record) => record.id === id));
});

test("staff picks are stocked and genre capacities apply to multi-genre records", async (t) => {
  const { store } = await fixture(t, { crateSize: 3, dailyTurnover: 0 });
  await store.ingest([...records(10), ...records(10, "Jazz")]);
  const picks = [
    { id: "pick-1", artist: "A pick", title: "First pick", genres: ["Rock", "Jazz"], reason: "Related to a library artist." },
    { id: "pick-2", artist: "B pick", title: "Second pick", genres: ["Rock"], reason: "Another related artist." }
  ];
  const snapshot = await store.ingest(picks, { staffPickIds: picks.map((record) => record.id) });
  assert.equal(snapshot.staffPicks.length, 2);
  assert(snapshot.staffPicks.every((pick) => snapshot.stock.some((record) => record.id === pick.id)));
  assert(snapshot.genres.every((genre) => genre.count <= 3));
  const collected = await store.collect("pick-1");
  assert(!collected.snapshot.stock.some((record) => record.id === "pick-1"));
  assert(!collected.snapshot.staffPicks.some((record) => record.id === "pick-1"));
  await store.ingest([{ id: "other", artist: "Other", title: "Other", genres: ["Folk"] }]);
  assert((await store.snapshot()).staffPicks.some((record) => record.id === "pick-2"));
});

test("promoting a canonical staff pick preserves its stocked alias's filing and shelf dates", async (t) => {
  const f = await fixture(t, { crateSize: 1 });
  await f.store.ingest([
    { id: "local-alias", artist: "Artist A", title: "Album A", genres: ["Rock"] },
    { id: "jazz", artist: "Artist J", title: "Album J", genres: ["Jazz"] }
  ]);
  const original = JSON.parse(await readFile(f.file, "utf8")).stock.find((entry) => entry.recordId === "local-alias");
  const snapshot = await f.store.ingest([
    { id: "canonical", artist: "Artist A", title: "Album A", genres: ["Jazz"], reason: "Related to a library artist.", basedOn: "Library Artist" }
  ], { staffPickIds: ["canonical"] });
  assert.deepEqual(snapshot.genres, [{ name: "Jazz", count: 1 }, { name: "Rock", count: 1 }]);
  assert.equal(snapshot.stock.length, 2);
  assert.equal(snapshot.staffPicks[0].id, "canonical");
  assert.deepEqual(snapshot.staffPicks[0].genres, ["Rock"]);
  const promoted = JSON.parse(await readFile(f.file, "utf8")).stock.find((entry) => entry.recordId === "canonical");
  assert.deepEqual(promoted, { ...original, recordId: "canonical" });
  const restarted = await createRecordStore(f.configuration);
  assert.deepEqual(inventory(await restarted.snapshot()), inventory(snapshot));
});

test("library rescans update ownership without losing external records or playable collection", async (t) => {
  const { store } = await fixture(t, { dailyTurnover: 0 });
  const remote = { id: "remote", artist: "The Artist", title: "The Album", genres: ["Rock"], cover: "https://example.com/art.jpg" };
  await store.ingest([remote]);
  const library = { albums: [{ id: "owned", artist: "The Artist", title: "The Album", genre: "Rock", trackIds: ["audio"] }], tracks: [{ id: "audio" }] };
  const snapshot = await store.snapshot(library);
  assert.equal(snapshot.stock.length, 1);
  assert.equal(store.getRecord("remote").localAlbumId, "owned");
  assert.equal(store.getRecord("remote").playable, true);
  const collected = await store.collect("remote");
  assert.equal(collected.record.owned, true);
  assert.equal(collected.record.localAlbumId, "owned");
  await store.snapshot({ albums: [], tracks: [] });
  assert.equal(store.getRecord("remote").owned, false);
  assert.equal(store.getRecord("remote").localAlbumId, null);
  assert.equal(store.getRecord("remote").cover, "https://example.com/art.jpg");
  await store.snapshot(library);
  assert.equal((await store.collect("remote")).record.playable, true);
  assert.equal((await store.snapshot()).collection.length, 1);
});

test("sold staff picks yield to other stocked matches without recommending generic genre stock", async (t) => {
  const { store } = await fixture(t, { crateSize: 12, dailyTurnover: 0 });
  const matched = records(8).map((record) => ({ ...record, reason: "For fans of a library artist.", basedOn: "Library Artist", source: "listenbrainz" }));
  await store.ingest(matched, { staffPickIds: matched.slice(0, 2).map((record) => record.id) });
  await store.ingest([{ id: "genre-only", artist: "Unrelated", title: "Genre stock", genres: ["Rock"], reason: "Filed under Rock in the MusicBrainz catalogue.", basedOn: "Rock" }]);
  let snapshot = await store.snapshot();
  assert.equal(snapshot.staffPicks.length, 6);
  assert.equal(snapshot.staffPicks[0].id, matched[0].id);
  await store.collect(matched[0].id);
  snapshot = await store.snapshot();
  assert.equal(snapshot.staffPicks.length, 6);
  assert(snapshot.staffPicks.every((record) => record.id !== "genre-only" && record.id !== matched[0].id));
  await store.ingest([{ ...matched[1], reason: "Filed under Rock in the MusicBrainz catalogue.", basedOn: "Rock" }]);
  assert.equal(store.getRecord(matched[1].id).reason, "For fans of a library artist.");
});

test("recommendation batches replace fallback candidates while genre and search ingests preserve them", async (t) => {
  const { store } = await fixture(t, { crateSize: 24, dailyTurnover: 0 });
  const oldMatches = records(6).map((record) => ({ ...record, reason: "For fans of Old Seed.", basedOn: "Old Seed", source: "listenbrainz" }));
  await store.ingest(oldMatches, { staffPickIds: oldMatches.slice(0, 2).map((record) => record.id) });
  const currentMatches = records(8).map((record, index) => ({
    ...record, id: `current-${index}`, artist: `Current Artist ${index}`, title: `Current Album ${index}`,
    reason: "For fans of Current Seed.", basedOn: "Current Seed", source: "listenbrainz"
  }));
  let snapshot = await store.ingest(currentMatches, { staffPickIds: currentMatches.slice(0, 2).map((record) => record.id) });
  assert.equal(snapshot.staffPicks.length, 6);
  assert(snapshot.staffPicks.every((record) => record.basedOn === "Current Seed"));
  assert(oldMatches.every((record) => snapshot.stock.some((entry) => entry.id === record.id)));
  await store.collect(currentMatches[0].id);
  snapshot = (await store.collect(currentMatches[1].id)).snapshot;
  assert.deepEqual(snapshot.staffPicks.map((record) => record.id).sort(), currentMatches.slice(2).map((record) => record.id).sort());
  await store.ingest([{ ...currentMatches[2], reason: "Filed under Rock in the MusicBrainz catalogue.", basedOn: "Rock" }]);
  snapshot = await store.ingest([{ ...currentMatches[3], reason: "", basedOn: "" }], { catalogueOnly: true });
  assert.equal(snapshot.staffPicks.length, 6);
  assert(snapshot.staffPicks.every((record) => record.reason === "For fans of Current Seed." && record.basedOn === "Current Seed"));
  const cleared = await store.ingest([], { staffPickIds: [] });
  assert.deepEqual(cleared.staffPicks, []);
  assert.deepEqual(inventory(cleared), inventory(snapshot));
});

test("a completed empty library clears cached recommendations without losing external stock or orders", async (t) => {
  const f = await fixture(t, { dailyTurnover: 0 });
  await f.store.snapshot({
    albums: [{ id: "seed", artist: "Library Artist", title: "Owned Album", genre: "Rock", trackIds: ["audio"] }],
    tracks: [{ id: "audio" }]
  });
  const matched = records(4).map((record) => ({ ...record, reason: "For fans of Library Artist.", basedOn: "Library Artist", source: "listenbrainz" }));
  await f.store.ingest(matched, {
    staffPickIds: matched.slice(0, 2).map((record) => record.id),
    recommendations: { status: "ready", attemptedAt: new Date(START).toISOString(), updatedAt: new Date(START).toISOString(), librarySignature: "old-library" }
  });
  await f.store.ingest([{ id: "special", artist: "Special Artist", title: "Special Album", genres: ["Rock"] }], { catalogueOnly: true });
  const { order } = await f.store.placeOrder("special");
  const before = await f.store.snapshot();
  const restarted = await createRecordStore(f.configuration);
  const scanning = await restarted.snapshot(undefined);
  assert.deepEqual(scanning.staffPicks.map((record) => record.id), before.staffPicks.map((record) => record.id));
  assert.equal(scanning.recommendations.status, "ready");
  const empty = await restarted.snapshot({ albums: [], tracks: [] });
  assert.deepEqual(empty.staffPicks, []);
  assert.equal(empty.recommendations.status, "idle");
  assert.match(empty.recommendations.message, /Add albums to your library/);
  assert.equal(empty.recommendations.attemptedAt, null);
  assert.equal(empty.recommendations.updatedAt, null);
  assert.equal(empty.recommendations.librarySignature, null);
  assert.deepEqual(inventory(empty), inventory(before).filter((record) => record.id !== "local:seed"));
  assert.equal(empty.orders[0].id, order.id);
  assert.equal(empty.orders[0].status, "ordered");
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual(saved.staffPickIds, []);
  assert(saved.records.every((record) => !record.staffCandidate));
});

test("refreshing staff picks never resurrects a recently sold record or refiles the stock", async (t) => {
  const f = await fixture(t, { crateSize: 4, dailyTurnover: 0.5 });
  const matched = records(20).map((record) => ({ ...record, reason: "For fans of a library artist.", basedOn: "Library Artist", source: "listenbrainz" }));
  const selected = matched.slice(0, 2).map((record) => record.id);
  await f.store.ingest(matched, { staffPickIds: selected });
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  const due = saved.stock.find((record) => record.recordId === selected[0]).soldAt;
  f.at(due + 300_000);
  const afterSale = await f.store.snapshot();
  assert(!afterSale.stock.some((record) => record.id === selected[0]));
  await f.store.ingest(matched.map((record) => ({ ...record, genres: ["Jazz"] })), { staffPickIds: selected });
  const samePicks = await f.store.snapshot();
  assert(!samePicks.stock.some((record) => record.id === selected[0]));
  for (const record of afterSale.stock) assert.deepEqual(samePicks.stock.find((entry) => entry.id === record.id)?.genres, record.genres);
  // Reordering the same recommendation set is not a delivery either.
  await f.store.ingest(matched, { staffPickIds: [...selected].reverse() });
  assert(!f.store.getRecord(selected[0]).inStock);
  // A genuinely different list must still respect a sold sleeve's restock delay.
  await f.store.ingest(matched, { staffPickIds: [selected[0], matched[2].id] });
  assert(!f.store.getRecord(selected[0]).inStock);
});

test("fallback staff picks preserve preference order and limit each normalized artist to two records", async (t) => {
  const { store } = await fixture(t, { crateSize: 12, dailyTurnover: 0 });
  const matched = records(12).map((record, index) => ({
    ...record,
    artist: index < 4 ? (index % 2 ? "Known-Artist" : "known artist") : index < 8 ? "Second Artist" : "Third Artist",
    reason: "For fans of an artist in your library.", basedOn: "Library Artist",
    source: "listenbrainz", metadataSource: "musicbrainz"
  }));
  const preferred = [matched[0].id, matched[1].id, matched[2].id, matched[4].id];
  const { staffPicks } = await store.ingest(matched, { staffPickIds: preferred });
  assert.equal(staffPicks.length, 6);
  assert.deepEqual(staffPicks.slice(0, 3).map((record) => record.id), [matched[0].id, matched[1].id, matched[4].id]);
  const counts = new Map();
  for (const record of staffPicks) {
    const key = record.artist.toLowerCase().replace(/[^a-z]+/g, " ").trim();
    counts.set(key, (counts.get(key) || 0) + 1);
    assert.equal(record.metadataSource, "musicbrainz");
  }
  assert.deepEqual([...counts.values()], [2, 2, 2]);
});

test("MusicBrainz IDs identify owned media even when names differ", async (t) => {
  const { store } = await fixture(t);
  const id = "12345678-1234-1234-1234-123456789012";
  await store.ingest([{ id, artist: "Alternate credit", title: "Canonical title", genres: ["Jazz"] }]);
  await store.snapshot({ albums: [{ id: "local-id", artist: "File artist", title: "Tagged title", trackIds: ["t"] }], tracks: [{ id: "t", musicBrainzReleaseGroupId: id }] });
  assert.equal(store.getRecord(id).localAlbumId, "local-id");
  assert.equal(store.getRecord(id).playable, true);
});

test("counter enquiries cannot refile or reshuffle established inventory", async (t) => {
  const { store } = await fixture(t, { crateSize: 4, dailyTurnover: 0 });
  const candidates = records(8);
  await store.ingest(candidates);
  const before = await store.snapshot();
  const stocked = before.stock[0];
  await store.ingest([{ id: stocked.id, artist: stocked.artist, title: stocked.title }], { catalogueOnly: true });
  const after = await store.snapshot();
  assert.deepEqual(inventory(after), inventory(before));
  assert.equal(store.getRecord(stocked.id).cover, stocked.cover);
  assert.equal(store.getRecord(stocked.id).year, stocked.year);
});

test("cancelled orders are idempotent and can be reordered with a new server date", async (t) => {
  const f = await fixture(t);
  await f.store.ingest(records(1), { catalogueOnly: true });
  const first = await f.store.placeOrder(records(1)[0].id);
  const cancelled = await f.store.cancelOrder(first.order.id);
  assert.equal(cancelled.order.status, "cancelled");
  assert.equal((await f.store.cancelOrder(first.order.id)).order.cancelledAt, cancelled.order.cancelledAt);
  f.advance(1);
  const next = await f.store.placeOrder(records(1)[0].id);
  assert.notEqual(next.order.id, first.order.id);
  assert.equal(next.order.orderedAt, new Date(START + DAY).toISOString());
  await assert.rejects(f.store.cancelOrder("missing"), (error) => error.status === 404);
});

test("cancelling after an absence advances reserved stock before releasing it", async (t) => {
  const f = await fixture(t, { crateSize: 1, dailyTurnover: 0.5 });
  const record = records(1)[0];
  await f.store.ingest([record]);
  const soldAt = JSON.parse(await readFile(f.file, "utf8")).stock[0].soldAt;
  f.at(soldAt + 1);
  const { order } = await f.store.placeOrder(record.id);
  const secondFile = join(f.root, "absent.json");
  await writeFile(secondFile, await readFile(f.file));
  const absent = await createRecordStore({ ...f.configuration, file: secondFile });
  const cancelledAt = soldAt + 1 + 30 * DAY;
  f.at(cancelledAt);
  assert.equal((await f.store.snapshot()).stock.length, 0);
  const frequentResult = await f.store.cancelOrder(order.id);
  const absentResult = await absent.cancelOrder(order.id);
  assert.deepEqual(inventory(absentResult.snapshot), inventory(frequentResult.snapshot));
  assert.equal(absentResult.order.cancelledAt, new Date(cancelledAt).toISOString());
  assert.equal(absentResult.snapshot.lastUpdatedAt, absentResult.order.cancelledAt);
  assert.equal(absentResult.snapshot.stock.length, 1);
  assert.equal(absentResult.snapshot.stock[0].stockedAt, absentResult.order.cancelledAt);
  assert.deepEqual(JSON.parse(await readFile(secondFile, "utf8")).stock, JSON.parse(await readFile(f.file, "utf8")).stock);
});

test("recommendation status and cached profile survive restarts; returned objects are isolated", async (t) => {
  const f = await fixture(t);
  const recommendations = { status: "offline", attemptedAt: new Date(START).toISOString(), librarySignature: "abc123", message: "Cached staff picks remain available." };
  await f.store.setRecommendations(recommendations);
  await f.store.ingest(records(2));
  const record = f.store.getRecord(records(2)[0].id);
  record.title = "A client cannot replace the catalogue";
  record.genres.push("Forged");
  const restarted = await createRecordStore(f.configuration);
  const snapshot = await restarted.snapshot();
  assert.equal(snapshot.recommendations.librarySignature, "abc123");
  assert.equal(snapshot.recommendations.attemptedAt, recommendations.attemptedAt);
  assert.equal(restarted.getRecord(records(2)[0].id).title, "Album 0");
  assert(!restarted.getRecord(records(2)[0].id).genres.includes("Forged"));
});

test("invalid writes roll back cleanly and never erase a malformed saved store", async (t) => {
  const f = await fixture(t);
  await f.store.ingest(records(2));
  const saved = await readFile(f.file, "utf8");
  await assert.rejects(f.store.ingest([{ id: "new", title: "Missing artist" }]), (error) => error.status === 400);
  await assert.rejects(f.store.ingest(records(4), { staffPickIds: ["nonexistent"] }), (error) => error.status === 400);
  assert.equal(await readFile(f.file, "utf8"), saved);
  assert.equal(f.store.getRecord(records(4)[3].id), null);
  assert.equal((await f.store.snapshot()).stock.length, 2);
  await writeFile(f.file, "{corrupt");
  await assert.rejects(createRecordStore(f.configuration));
  assert.equal(await readFile(f.file, "utf8"), "{corrupt");
});

test("unsafe artwork is discarded and changed crate limits are enforced on restart", async (t) => {
  const f = await fixture(t, { crateSize: 5 });
  await f.store.ingest(records(20).map((record) => ({ ...record, cover: "javascript:alert(1)" })));
  assert((await f.store.snapshot()).stock.every((record) => record.cover === ""));
  const restarted = await createRecordStore({ ...f.configuration, crateSize: 2 });
  assert.equal((await restarted.snapshot()).stock.length, 2);
  await assert.rejects(createRecordStore({ ...f.configuration, dailyTurnover: NaN }), (error) => error.status === 400);
});
