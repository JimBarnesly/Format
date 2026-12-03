import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createRecordStore } from "../record-store.mjs";

const project = dirname(dirname(fileURLToPath(import.meta.url)));

async function launch(t, prepare) {
  const directory = await mkdtemp(join(tmpdir(), "format-store-startup-"));
  const data = join(directory, "data");
  const music = join(directory, "music");
  await mkdir(data);
  await mkdir(music);
  const file = join(data, "record-store.json");
  await prepare(file);
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: project,
    env: { ...process.env, NODE_ENV: "test", PORT: String(port), DATA_DIR: data, MUSIC_ROOT: music,
      CACHE_DIR: join(directory, "cache"), DOWNLOAD_ROOT: join(directory, "downloads"),
      DOWNLOAD_STAGING_ROOT: join(directory, "staging"), SHADOW_REPAIR_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await Promise.race([exited, delay(1500, undefined, { ref: false }).then(() => child.kill("SIGKILL"))]);
      if (child.exitCode === null && child.signalCode === null) await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Format did not start: ${output}`);
    try {
      const response = await fetch(`${base}/api/bootstrap`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return { base, file };
    } catch { /* The listener is still starting. */ }
    await delay(50);
  }
  throw new Error(`Format startup timed out: ${output}`);
}

test("a damaged store is preserved while the owned-library API and UI still start", { timeout: 10_000 }, async (t) => {
  const damaged = '{"schemaVersion":1,"orders":[{"id":"do-not-erase"}';
  const { base, file } = await launch(t, (path) => writeFile(path, damaged));
  const shop = await fetch(`${base}/api/store`);
  assert.equal(shop.status, 503);
  assert.match((await shop.json()).error, /preserved for recovery/);
  assert.equal((await fetch(`${base}/api/bootstrap`)).status, 200);
  assert.equal((await fetch(`${base}/api/library`)).status, 200);
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /id="page-library"/);
  assert.equal(await readFile(file, "utf8"), damaged);
});

test("an interrupted refresh settles after an empty library scan without dropping saved stock", { timeout: 10_000 }, async (t) => {
  const { base, file } = await launch(t, async (path) => {
    const store = await createRecordStore({ file: path, dailyTurnover: 0 });
    await store.ingest([{ id: "12345678-1234-1234-1234-123456789012", artist: "Fixture", title: "Preserved Sleeve", genres: ["rock"], source: "musicbrainz" }]);
    await store.setRecommendations({ status: "loading", attemptedAt: new Date().toISOString(), librarySignature: "interrupted" });
  });
  const response = await fetch(`${base}/api/store`);
  assert.equal(response.status, 200);
  const shop = await response.json();
  assert.equal(shop.recommendations.status, "idle");
  assert.match(shop.recommendations.message, /Add albums to your library/);
  assert.equal(shop.profile.albumCount, 0);
  assert.deepEqual(shop.staffPicks, []);
  assert.equal(shop.stock[0].title, "Preserved Sleeve");
  assert.equal(JSON.parse(await readFile(file, "utf8")).recommendations.status, "idle");
});
