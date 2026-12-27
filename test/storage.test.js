import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PASSWORD, client, startServer } from "./server.js";

const LIMIT = 100_000;
let server;
before(async () => (server = await startServer("--var", `MAX_STORAGE_GB:${LIMIT / 1e9}`)));
after(() => server?.stop());

test("uploads stop at the total storage limit", async () => {
  const agent = client(server.url, { Authorization: `Bearer ${PASSWORD}` });
  const photo = server.ffmpeg("photo.webp", "-frames:v", "1");
  const fits = Math.floor(LIMIT / photo.length);
  assert.ok(fits >= 1 && fits < 50, `photo is ${photo.length} bytes`);

  for (let i = 0; i < fits; i++) assert.equal((await agent.upload(photo)).status, 201);
  const refused = await agent.upload(photo);
  assert.equal(refused.status, 507);
  assert.match(refused.data.error, /storage limit/);

  const { storage } = (await agent.get("/api/requests")).data;
  assert.deepEqual(storage, { used: fits * photo.length, limit: LIMIT });
});

test("simultaneous uploads cannot pass the limit together", async () => {
  const other = await startServer("--var", "MAX_STORAGE_GB:0.0001");
  try {
    const agent = client(other.url, { Authorization: `Bearer ${PASSWORD}` });
    const photo = other.ffmpeg("photo.webp", "-frames:v", "1");
    const fits = Math.floor(LIMIT / photo.length);
    const results = await Promise.all(Array.from({ length: fits + 5 }, () => agent.upload(photo)));
    assert.equal(results.filter((r) => r.status === 201).length, fits);
    // A refused file gives its space back.
    assert.equal((await agent.get("/api/requests")).data.storage.used, fits * photo.length);
  } finally {
    await other.stop();
  }
});

test("reads and writes stop at the daily limits", async () => {
  // Each upload reserves 1 write and 32 reads.
  const other = await startServer("--var", "MAX_DAILY_WRITES:2", "--var", "MAX_DAILY_READS:67");
  try {
    const auth = { Authorization: `Bearer ${PASSWORD}` };
    const agent = client(other.url, auth);
    const photo = other.ffmpeg("photo.webp", "-frames:v", "1");
    const { data } = await agent.upload(photo);
    assert.equal((await agent.upload(photo)).status, 201);
    const refused = await agent.upload(photo);
    assert.equal(refused.status, 429, "third write");
    assert.ok(Number(refused.headers.get("Retry-After")) > 0);

    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(`${other.url}/media/${data.id}`, { headers: auth })).status);
    assert.deepEqual(statuses, [200, 200, 200, 429]);
  } finally {
    await other.stop();
  }
});
