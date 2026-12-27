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
