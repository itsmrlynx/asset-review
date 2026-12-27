import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PASSWORD, client, startServer } from "./server.js";

let server;
before(async () => (server = await startServer()));
after(() => server?.stop());

// These run in order: the last test leaves this client locked out.

test("everything is refused without the password", async () => {
  const photo = server.ffmpeg("photo.webp", "-frames:v", "1");
  const agent = client(server.url, { Authorization: `Bearer ${PASSWORD}` });
  const { data } = await agent.upload(photo);

  const expired = `__Host-session=1000.${"A".repeat(43)}`;
  const forged = `__Host-session=9999999999.${"A".repeat(43)}`;
  for (const headers of [{}, { Cookie: expired }, { Cookie: forged }]) {
    const stranger = client(server.url, headers);
    for (const path of ["/api/work", "/api/instructions", "/api/requests", "/api/requests/1", "/api/nothing", `/media/${data.id}`]) {
      assert.equal((await stranger.get(path)).status, 401, path);
    }
    for (const path of ["requests", "requests/1/versions", "requests/1/comments", "requests/1/status", "logout"]) {
      assert.equal((await stranger.post(`/api/${path}`)).status, 401, path);
    }
    assert.equal((await stranger.upload(photo)).status, 401);
  }
});

test("another website cannot use the login cookie, and the agent cannot create requests", async () => {
  const login = await client(server.url).post("/api/login", { password: PASSWORD });
  const Cookie = login.headers.get("Set-Cookie").split(";")[0];
  assert.equal((await client(server.url, { Cookie }).get("/api/requests")).status, 200);
  assert.equal((await client(server.url, { Cookie, Origin: "https://evil.example" }).post("/api/logout")).status, 403);
  assert.equal((await client(server.url, { Cookie, Origin: server.url }).post("/api/logout")).status, 200);
  const agent = client(server.url, { Authorization: `Bearer ${PASSWORD}` });
  assert.equal((await agent.post("/api/requests", { title: "x" })).status, 403);
});

test("the agent can read its instructions, without the password in them", async () => {
  const response = await fetch(`${server.url}/api/instructions`, { headers: { Authorization: `Bearer ${PASSWORD}` } });
  const text = await response.text();
  assert.ok(text.includes(`${server.url}/api/work`) && text.includes("Never approve"));
  assert.ok(!text.includes(PASSWORD));
});

test("pages have security headers", async () => {
  const page = await fetch(`${server.url}/requests/1`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy"), /default-src 'none'/);
});

test("repeated wrong passwords have to wait, on login and bearer alike", async () => {
  const visitor = client(server.url);
  for (let i = 0; i < 3; i++) assert.equal((await visitor.post("/api/login", { password: "wrong" })).status, 401);
  const guesser = client(server.url, { Authorization: "Bearer wrong" });
  for (let i = 0; i < 2; i++) assert.equal((await guesser.get("/api/work")).status, 401);

  const blocked = await visitor.post("/api/login", { password: PASSWORD });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("Retry-After")) > 0);
  assert.equal((await client(server.url, { Authorization: `Bearer ${PASSWORD}` }).get("/api/work")).status, 429);
});
