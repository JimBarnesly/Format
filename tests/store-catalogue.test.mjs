import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreCatalogue, StoreCatalogueUnavailableError } from "../store-catalogue.mjs";

const DAY = 86_400_000;
const uuid = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const seedId = uuid(1);
const similarId = uuid(2);
const secondId = uuid(3);
const sourceLibrary = { albums: [{ artist: "Seed Artist", title: "Local album", genre: "Rock · R&B" }], tracks: [] };
const json = (data, options) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" }, ...options });

function mbAlbum(number, artist = "Other Artist", title = `Album ${number}`) {
  return { id: uuid(number), title, "primary-type": "Album", "artist-credit": [{ name: artist, artist: { name: artist } }], "first-release-date": "1994-03-08" };
}

function lbAlbum(number, artist = "Matched Artist", title = `Album ${number}`) {
  return {
    release_group_mbid: uuid(number), artist: { name: artist },
    release_group: { name: title, type: "Album", date: "1994-03-08", caa_release_mbid: uuid(999), caa_id: 1234 },
    tag: { release_group: [{ tag: "industrial rock", genre_mbid: uuid(2001), count: 10 }, { tag: "moody", count: 1 }], artist: [{ tag: "electronic", genre_mbid: uuid(2002), count: 5 }] },
    total_listen_count: 10000 - number
  };
}

function fakeClock() {
  let value = Date.UTC(2026, 11, 1);
  return { now: () => value, advance: (ms) => { value += ms; } };
}

function catalogueFixture({ clock = fakeClock(), cacheFile, fail = false } = {}) {
  const calls = [];
  return {
    calls, clock,
    options: {
      cacheFile, now: clock.now,
      musicBrainz: async (path, options) => {
        calls.push({ service: "mb", path, options });
        clock.advance(1100);
        if (fail) throw new Error("offline");
        if (path.startsWith("/artist")) return { artists: [{ id: uuid(7), name: "Wrong Artist", score: 100 }, { id: seedId, name: "Seed Artist", score: 100 }] };
        return { "release-groups": [] };
      },
      fetchImpl: async (url, options) => {
        calls.push({ service: "lb", url, options });
        clock.advance(1100);
        if (fail) throw new Error("offline");
        if (url.includes("lb-radio")) return json({
          [seedId]: [{ similar_artist_name: "Seed Artist", similar_artist_mbid: seedId, total_listen_count: 90000 }],
          [similarId]: [{ similar_artist_name: "Matched Artist", similar_artist_mbid: similarId, total_listen_count: 10000 }],
          [secondId]: [{ similar_artist_name: "Second Artist", similar_artist_mbid: secondId, total_listen_count: 5000 }]
        });
        if (url.endsWith(similarId)) return json([lbAlbum(100), lbAlbum(101), lbAlbum(102), lbAlbum(103), lbAlbum(104), lbAlbum(105), lbAlbum(106), lbAlbum(101)]);
        if (url.endsWith(secondId)) return json([lbAlbum(200, "Second Artist"), lbAlbum(201, "Second Artist"), lbAlbum(202, "Second Artist"), lbAlbum(203, "Second Artist"), lbAlbum(204, "Second Artist")]);
        throw new Error(`Unexpected fixture URL: ${url}`);
      }
    }
  };
}

test("profile counts unique albums instead of tracks and test mode never calls providers", async () => {
  let calls = 0;
  const provider = createStoreCatalogue({
    testMode: true,
    musicBrainz: async () => { calls += 1; throw new Error("Unexpected network"); },
    fetchImpl: async () => { calls += 1; throw new Error("Unexpected network"); }
  });
  const result = await provider.recommendations({
    albums: [
      { artist: "Björk", title: "Debut", genre: "Electronic; Trip Hop · R&B" },
      { artist: "BJORK", title: "DEBUT", genre: "Electronic" },
      { artist: "Björk", title: "Post", genres: ["Electronic", "Drum & Bass"] }
    ],
    tracks: Array.from({ length: 30 }, (_, index) => ({ id: String(index), artist: "Björk", album: "Debut" }))
  });
  assert.equal(calls, 0);
  assert.equal(result.profile.albumCount, 2);
  assert.equal(result.profile.artistCount, 1);
  assert.equal(result.profile.artists[0].count, 2);
  assert.deepEqual(result.profile.genres.map(({ name, count }) => [name, count]), [["Electronic", 2], ["Drum & Bass", 1], ["R&B", 1], ["Trip Hop", 1]]);
  assert.equal(result.provider, "unavailable");
  assert.match(result.message, /test mode/);
  await assert.rejects(provider.genre("Rock"), StoreCatalogueUnavailableError);
  await assert.rejects(provider.search("An album"), StoreCatalogueUnavailableError);
  assert.equal(calls, 0);
});

test("similar artists become real album picks with owned, duplicate, and self matches removed", async () => {
  const fixture = catalogueFixture();
  const provider = createStoreCatalogue(fixture.options);
  const library = {
    albums: [...sourceLibrary.albums, { artist: "MATCHED ARTIST", title: "ALBUM 101 (Deluxe Edition)" }],
    tracks: [{ musicBrainzReleaseGroupId: uuid(100) }]
  };
  const result = await provider.recommendations(library);
  assert.equal(result.provider, "listenbrainz");
  assert.ok(result.records.length > result.staffPickIds.length);
  assert.ok(!result.records.some((record) => [uuid(100), uuid(101)].includes(record.id)));
  assert.equal(new Set(result.records.map((record) => record.id)).size, result.records.length);
  assert.equal(result.staffPickIds.length, 4);
  const pickArtists = result.staffPickIds.map((id) => result.records.find((record) => record.id === id).artist);
  assert.equal(pickArtists.filter((name) => name === "Matched Artist").length, 2);
  assert.equal(pickArtists.filter((name) => name === "Second Artist").length, 2);
  assert.ok(fixture.calls.filter((call) => call.service === "lb").every((call) => !call.url.endsWith(seedId)));
  const first = result.records[0];
  assert.deepEqual(first.genres, ["industrial rock", "electronic"]);
  assert.equal(first.year, "1994");
  assert.equal(first.source, "listenbrainz");
  assert.ok(result.records.every((record) => record.popularity >= 0 && record.popularity <= 1));
  assert.equal(first.basedOn, "Seed Artist");
  assert.match(first.reason, /ListenBrainz/);
  assert.equal(first.cover, `https://coverartarchive.org/release-group/${first.id}/front-500`);
  assert.equal(first.musicBrainzUrl, `https://musicbrainz.org/release-group/${first.id}`);
  for (const call of fixture.calls.filter((call) => call.service === "mb")) {
    assert.ok(call.options.timeoutMs > 0 && call.options.timeoutMs <= 8000);
    assert.ok(call.options.signal instanceof AbortSignal);
  }
});

test("response cache survives restart, serves stale data during outages, and filters newly owned records", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "format-store-catalogue-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cacheFile = join(directory, "cache.json");
  const first = catalogueFixture({ cacheFile });
  const initial = await createStoreCatalogue(first.options).recommendations(sourceLibrary);
  assert.equal(initial.provider, "listenbrainz");
  assert.equal(JSON.parse(await readFile(cacheFile, "utf8")).version, 1);

  const second = catalogueFixture({ cacheFile, clock: first.clock, fail: true });
  const warm = await createStoreCatalogue(second.options).recommendations(sourceLibrary);
  assert.equal(second.calls.length, 0);
  assert.deepEqual(warm.staffPickIds, initial.staffPickIds);

  first.clock.advance(8 * DAY);
  const third = catalogueFixture({ cacheFile, clock: first.clock, fail: true });
  const stale = await createStoreCatalogue(third.options).recommendations({
    ...sourceLibrary, tracks: [{ musicBrainzReleaseGroupId: initial.staffPickIds[0] }]
  });
  assert.equal(stale.provider, "cached");
  assert.match(stale.message, /cached matches/);
  assert.ok(third.calls.length > 0);
  assert.ok(!stale.records.some((record) => record.id === initial.staffPickIds[0]));
  assert.ok(stale.records.length > 0);
});

test("ambiguous artist matches fall back to explicitly labelled MusicBrainz genre matches", async () => {
  const queries = [];
  let listenCalls = 0;
  const provider = createStoreCatalogue({
    musicBrainz: async (path) => {
      const query = new URL(`https://musicbrainz.org/ws/2${path}`).searchParams.get("query");
      queries.push(query);
      if (path.startsWith("/artist")) return { artists: [{ id: seedId, name: "Seed Artist", score: 100 }, { id: uuid(8), name: "Seed Artist", score: 100 }] };
      return { "release-groups": [mbAlbum(501)] };
    },
    fetchImpl: async () => { listenCalls += 1; throw new Error("Should not guess ambiguous artist"); }
  });
  const result = await provider.recommendations(sourceLibrary);
  assert.equal(listenCalls, 0);
  assert.equal(result.provider, "musicbrainz");
  assert.match(result.message, /MusicBrainz genre tags/);
  assert.equal(result.records[0].source, "musicbrainz");
  assert.equal(result.records[0].basedOn, "R&B");
  assert.ok(queries.some((query) => query === 'tag:"Rock" AND primarytype:album'));
});

test("partial service failure keeps successful recommendations and reports the degraded lookup", async () => {
  const fixture = catalogueFixture();
  const fetchOriginal = fixture.options.fetchImpl;
  fixture.options.fetchImpl = async (url, options) => {
    if (url.endsWith(secondId)) {
      fixture.clock.advance(1100);
      return json({ error: "maintenance" }, { status: 503 });
    }
    return fetchOriginal(url, options);
  };
  const result = await createStoreCatalogue(fixture.options).recommendations(sourceLibrary);
  assert.ok(result.records.length);
  assert.equal(result.provider, "listenbrainz");
  assert.match(result.message, /Some catalogue lookups failed/);
  assert.ok(result.records.every((record) => record.artist === "Matched Artist"));
});

test("a real ListenBrainz ranking authentication denial falls back to matched MusicBrainz discographies without credentials", async () => {
  const clock = fakeClock();
  const queries = [];
  let rankingCalls = 0;
  const provider = createStoreCatalogue({
    now: clock.now,
    musicBrainz: async (path) => {
      clock.advance(1100);
      const query = new URL(`https://musicbrainz.org/ws/2${path}`).searchParams.get("query");
      queries.push(query);
      if (path.startsWith("/artist")) return { artists: [{ id: seedId, name: "Seed Artist", score: 100 }] };
      if (query.includes(`arid:${similarId}`)) return { "release-groups": [900, 901, 902, 903].map((id) => mbAlbum(id, "Matched Artist")) };
      if (query.includes(`arid:${secondId}`)) return { "release-groups": [904, 905, 906, 907].map((id) => mbAlbum(id, "Second Artist")) };
      return { "release-groups": [] };
    },
    fetchImpl: async (url, options) => {
      clock.advance(1100);
      assert.equal(options.headers.authorization, undefined);
      if (url.includes("lb-radio")) return json({
        [similarId]: [{ similar_artist_name: "Matched Artist", total_listen_count: 10 }],
        [secondId]: [{ similar_artist_name: "Second Artist", total_listen_count: 5 }]
      });
      rankingCalls += 1;
      return json({ code: 401, error: "Due to bad actors and AI scrapers causing undue traffic on our sites, you need to provide an Auth token for this endpoint. Sorry for this mess." }, { status: 401 });
    }
  });
  const result = await provider.recommendations(sourceLibrary);
  assert.equal(result.provider, "listenbrainz");
  assert.equal(result.records.length, 8);
  assert.equal(result.staffPickIds.length, 4);
  assert.equal(rankingCalls, 1, "one auth denial prevents repeat ranked reads while public similarity stays available");
  assert.ok(result.records.every((record) => record.source === "listenbrainz" && record.metadataSource === "musicbrainz"));
  assert.ok(result.records.every((record) => record.popularity === 0));
  assert.ok(result.records.every((record) => record.reason.includes("ListenBrainz") && record.reason.includes("Album details supplied by MusicBrainz")));
  assert.match(result.message, /album details supplied by MusicBrainz while ListenBrainz album ranking is unavailable/);
  assert.ok(queries.includes(`arid:${similarId} AND primarytype:album`));
  assert.ok(queries.includes(`arid:${secondId} AND primarytype:album`));
});

test("genre and order searches escape Lucene user input and reject malformed external albums", async () => {
  const paths = [];
  const provider = createStoreCatalogue({
    musicBrainz: async (path) => {
      paths.push(path);
      return { "release-groups": [
        mbAlbum(600, "Artist", "Valid"),
        { ...mbAlbum(601), id: "https://evil.invalid/x" },
        { ...mbAlbum(602), "primary-type": "Single" },
        { ...mbAlbum(603), title: { malformed: true } }
      ] };
    }
  });
  const genre = await provider.genre('Rock" OR *:*');
  assert.equal(genre.length, 1);
  const expression = new URL(`https://musicbrainz.org/ws/2${paths[0]}`).searchParams.get("query");
  assert.equal(expression, 'tag:"Rock\\" OR \\*\\:\\*" AND primarytype:album');
  assert.deepEqual(genre[0].genres, ['Rock" OR *:*']);
  await provider.search('Portishead Dummy" OR *:*');
  const search = new URL(`https://musicbrainz.org/ws/2${paths[1]}`).searchParams.get("query");
  assert.ok(search.includes('releasegroup:"Portishead" OR artist:"Portishead"'));
  assert.ok(search.includes('releasegroup:"Dummy\\""'));
  assert.ok(search.includes('releasegroup:"\\*\\:\\*"'));
  assert.ok(search.endsWith("AND primarytype:album"));
  await provider.search("Massive Attack - Mezzanine");
  const orderedSearch = new URL(`https://musicbrainz.org/ws/2${paths[2]}`).searchParams.get("query");
  assert.equal(orderedSearch, 'artist:"Massive Attack" AND releasegroup:"Mezzanine" AND primarytype:album');
});

test("malformed provider payloads are failures, while real empty results remain empty", async () => {
  const bad = createStoreCatalogue({ musicBrainz: async () => ({ error: "temporarily down" }) });
  await assert.rejects(bad.genre("Rock"), StoreCatalogueUnavailableError);
  const invalid = createStoreCatalogue({ musicBrainz: async () => ({ "release-groups": [{ ...mbAlbum(700), id: "invalid" }] }) });
  await assert.rejects(invalid.search("Some Album"), StoreCatalogueUnavailableError);
  const empty = createStoreCatalogue({ musicBrainz: async () => ({ "release-groups": [] }) });
  assert.deepEqual(await empty.genre("Unknown Genre"), []);
});

test("corrupted caches are ignored instead of leaking unchecked metadata into the store", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "format-store-cache-invalid-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cacheFile = join(directory, "cache.json");
  await writeFile(cacheFile, JSON.stringify({ version: 1, entries: [null, ["mb:genre:rock", { savedAt: Date.now(), data: [{ id: uuid(800), title: "Injected", artist: "Data", source: "unknown", cover: "javascript:alert(1)" }] }]] }));
  let calls = 0;
  const provider = createStoreCatalogue({ cacheFile, musicBrainz: async () => { calls += 1; return { "release-groups": [mbAlbum(801)] }; } });
  assert.deepEqual((await provider.genre("Rock")).map((record) => record.id), [uuid(801)]);
  assert.equal(calls, 1);
});

test("ListenBrainz requests and retries are serialized, paced, and respect long cooldowns", async () => {
  const starts = [];
  let active = 0;
  let peak = 0;
  let requestCount = 0;
  const provider = createStoreCatalogue({
    musicBrainz: async (path) => path.startsWith("/artist") ? { artists: [{ id: seedId, name: "Seed Artist", score: 100 }] } : { "release-groups": [] },
    fetchImpl: async () => {
      active += 1;
      peak = Math.max(peak, active);
      starts.push(performance.now());
      requestCount += 1;
      await Promise.resolve();
      active -= 1;
      if (requestCount === 1) return json({}, { status: 429, headers: { "retry-after": "1.2" } });
      return json({ [similarId]: [{ similar_artist_name: "Matched Artist", total_listen_count: 1 }] });
    }
  });
  const [first, second] = await Promise.all([provider.recommendations(sourceLibrary), provider.recommendations(sourceLibrary)]);
  assert.equal(peak, 1);
  assert.ok(starts.length >= 2);
  assert.ok(starts[1] - starts[0] >= 1150);
  for (let index = 2; index < starts.length; index += 1) assert.ok(starts[index] - starts[index - 1] >= 1050);
  assert.equal(first.provider, "unavailable");
  assert.equal(second.provider, "unavailable");

  let limitedCalls = 0;
  const limited = createStoreCatalogue({
    musicBrainz: async (path) => path.startsWith("/artist") ? { artists: [{ id: seedId, name: "Seed Artist", score: 100 }] } : { "release-groups": [] },
    fetchImpl: async () => { limitedCalls += 1; return json({}, { status: 429, headers: { "retry-after": "120", "x-ratelimit-remaining": "0", "x-ratelimit-reset-in": "120" } }); }
  });
  const started = performance.now();
  const result = await limited.recommendations(sourceLibrary);
  assert.equal(limitedCalls, 1);
  assert.ok(performance.now() - started < 1000);
  assert.equal(result.provider, "unavailable");
  assert.match(result.message, /temporarily unavailable/);
});
