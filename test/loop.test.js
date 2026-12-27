import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PASSWORD, client, startServer } from "./server.js";

let server, reviewer, agent, video, photo;

before(async () => {
  server = await startServer();
  video = server.ffmpeg("clip.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p");
  photo = server.ffmpeg("photo.webp", "-frames:v", "1");
  const login = await client(server.url).post("/api/login", { password: PASSWORD });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("Set-Cookie");
  for (const flag of ["HttpOnly", "Secure", "SameSite=Lax"]) assert.ok(cookie.includes(flag), flag);
  reviewer = client(server.url, { Cookie: cookie.split(";")[0] });
  agent = client(server.url, { Authorization: `Bearer ${PASSWORD}` });
});
after(() => server?.stop());

const uploaded = async (who, bytes) => {
  const result = await who.upload(bytes);
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.id;
};

test("the whole review loop", async () => {
  const [clip, still, picture] = [
    await uploaded(reviewer, video), await uploaded(reviewer, photo), await uploaded(reviewer, photo),
  ];
  const created = await reviewer.post("/api/requests", {
    title: "Wooden crate", notes: "Worn edges",
    references: [{ id: clip, stills: [{ id: still, time: 1 }] }, { id: picture }],
  });
  assert.equal(created.status, 201);
  const path = `/api/requests/${created.data.id}`;

  let { work } = (await agent.get("/api/work")).data;
  assert.equal(work.length, 1);
  assert.equal(work[0].status, "requested");
  assert.deepEqual(work[0].references.map((r) => r.kind), ["video", "photo"]);
  assert.equal(work[0].references[0].stills[0].time, 1);
  assert.equal(work[0].references[0].url, `${server.url}/media/${clip}`);

  assert.equal((await reviewer.post(`${path}/comments`, { text: "Too early" })).status, 409);
  assert.equal((await reviewer.post(`${path}/status`, { action: "approve", version: 1 })).status, 409);

  const v1Video = await uploaded(agent, video);
  const v1 = await agent.post(`${path}/versions`, { note: "First version", media: [v1Video] });
  assert.equal(v1.status, 201);
  assert.equal(v1.data.status, "ready");
  assert.equal((await agent.get("/api/work")).data.work.length, 0);
  assert.equal((await agent.post(`${path}/versions`, { note: "Retry", media: [v1Video] })).status, 409);

  assert.equal((await reviewer.post(`${path}/status`, { action: "request_changes", version: 1 })).status, 400);
  const comment = await reviewer.post(`${path}/comments`, { text: "Darker wood", time: 1.25 });
  assert.equal(comment.status, 201);
  const changes = await reviewer.post(`${path}/status`, {
    action: "request_changes", version: 1, comment: { text: "Bigger nails" },
  });
  assert.equal(changes.data.status, "changes_requested");

  ({ work } = (await agent.get("/api/work")).data);
  assert.deepEqual(
    work[0].comments.map((c) => [c.version, c.author, c.text, c.time, c.media_id]),
    [[1, "reviewer", "Darker wood", 1.25, v1Video], [1, "reviewer", "Bigger nails", null, null]],
  );

  const v2 = await agent.post(`${path}/versions`, { note: "Darker, bigger nails", media: [await uploaded(agent, photo)] });
  assert.deepEqual(v2.data.versions.map((v) => v.number), [1, 2]);
  assert.equal(v2.data.versions[0].media[0].id, v1Video);
  assert.equal((await reviewer.post(`${path}/comments`, { text: "Photo", time: 1 })).status, 400);

  for (const action of ["approve", "request_changes", "reopen"]) {
    assert.equal((await agent.post(`${path}/status`, { action, version: 2 })).status, 403);
  }
  assert.equal((await reviewer.post(`${path}/status`, { action: "approve", version: 1 })).status, 409);
  assert.equal((await reviewer.post(`${path}/status`, { action: "approve", version: 2 })).data.status, "approved");
  const late = await uploaded(agent, photo);
  assert.equal((await agent.post(`${path}/versions`, { note: "Late", media: [late] })).status, 409);

  assert.equal((await reviewer.post(`${path}/status`, { action: "reopen", version: 2 })).data.status, "ready");
  assert.equal((await agent.post(`${path}/versions`, { note: "Again", media: [late] })).data.versions.length, 3);
  assert.equal((await reviewer.get(path)).data.comments.length, 2);
});

test("work is oldest first and the home list is newest update first", async () => {
  const ids = [];
  for (const title of ["A", "B"]) {
    const references = [{ id: await uploaded(reviewer, photo) }];
    ids.push((await reviewer.post("/api/requests", { title, references })).data.id);
  }
  assert.deepEqual((await agent.get("/api/work")).data.work.map((r) => r.id), ids);
  const list = (await reviewer.get("/api/requests")).data.requests.map((r) => r.id);
  assert.deepEqual(list.slice(0, 2), ids.toReversed());
});

test("references are optional", async () => {
  for (const extra of [{}, { references: [] }]) {
    const created = await reviewer.post("/api/requests", { title: "Notes only", ...extra });
    assert.equal(created.status, 201);
    assert.deepEqual(created.data.references, []);
  }
  assert.ok((await agent.get("/api/work")).data.work.some((r) => r.title === "Notes only"));
});

test("bad requests are explained, not stored", async () => {
  const before = (await reviewer.get("/api/requests")).data.requests.length;
  const id = await uploaded(reviewer, photo);
  const bad = [
    { title: "", references: [{ id }] },
    { title: "x", references: "nope" },
    { title: "x", references: [{ id: "nope" }] },
    { title: "x", references: [null] },
    { title: "x", references: [{ id }, { id }] },
    { title: "x", references: [{ id, stills: [{ id, time: 0 }] }] },
  ];
  for (const body of bad) assert.equal((await reviewer.post("/api/requests", body)).status, 400, JSON.stringify(body));
  assert.equal((await reviewer.get("/api/requests")).data.requests.length, before);
  assert.equal((await reviewer.get("/api/requests/9999")).status, 404);
});

test("media supports ranges", async () => {
  const url = `${server.url}/media/${await uploaded(agent, video)}`;
  const get = (headers = {}, method = "GET") =>
    fetch(url, { method, headers: { Authorization: `Bearer ${PASSWORD}`, ...headers } });
  const bytes = async (response) => Buffer.from(await response.arrayBuffer());
  const size = video.length;

  const whole = await get();
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("Content-Type"), "video/mp4");
  assert.ok(video.equals(await bytes(whole)));

  for (const [range, start, end] of [["bytes=100-199", 100, 199], ["bytes=500-", 500, size - 1], ["bytes=-50", size - 50, size - 1]]) {
    const part = await get({ Range: range });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("Content-Range"), `bytes ${start}-${end}/${size}`);
    assert.ok(video.subarray(start, end + 1).equals(await bytes(part)), range);
  }
  const outside = await get({ Range: `bytes=${size}-` });
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get("Content-Range"), `bytes */${size}`);
  assert.equal((await get({}, "HEAD")).headers.get("Accept-Ranges"), "bytes");
});

test("photos can share one stored file", async () => {
  const jpg = server.ffmpeg("part.jpg", "-frames:v", "1");
  const send = (parts, ...files) =>
    fetch(`${server.url}/api/uploads?parts=${parts}`, {
      method: "POST", body: Buffer.concat(files), headers: { Authorization: `Bearer ${PASSWORD}` },
    });
  const response = await send([photo.length, jpg.length], photo, jpg);
  assert.equal(response.status, 201);
  const { ids } = await response.json();
  const load = (id, headers) =>
    fetch(`${server.url}/media/${id}`, { headers: { Authorization: `Bearer ${PASSWORD}`, ...headers } });
  for (const [id, original, type] of [[ids[0], photo, "image/webp"], [ids[1], jpg, "image/jpeg"]]) {
    const whole = await load(id);
    assert.equal(whole.headers.get("Content-Type"), type);
    assert.ok(original.equals(Buffer.from(await whole.arrayBuffer())));
    const part = await load(id, { Range: "bytes=5-14" });
    assert.ok(original.subarray(5, 15).equals(Buffer.from(await part.arrayBuffer())));
  }
  assert.equal((await send([photo.length, 5], photo, jpg)).status, 400, "wrong total");
  assert.equal((await send(["x"], photo)).status, 400);
  assert.equal((await send([photo.length, video.length], photo, video)).status, 415, "video inside");
});

test("file types and size limits are enforced", async () => {
  const MB = 1024 * 1024;
  const padded = (start, size) => {
    const file = Buffer.alloc(size);
    start.copy(file);
    return file;
  };
  // A "free" box fills an MP4 up to an exact size while keeping it valid.
  const videoOf = (size) => {
    const box = Buffer.alloc(size - video.length);
    box.writeUInt32BE(box.length);
    box.write("free", 4);
    return Buffer.concat([video, box]);
  };
  assert.equal((await agent.upload(videoOf(50 * MB), "video/mp4")).status, 201);
  assert.equal((await agent.upload(videoOf(50 * MB + 1), "video/mp4")).status, 413);
  assert.equal((await agent.upload(padded(photo, 10 * MB), "image/webp")).status, 201);
  assert.equal((await agent.upload(padded(photo, 10 * MB + 1), "image/webp")).status, 413);
  assert.equal((await agent.upload(padded(photo, 10 * MB + 1), "video/mp4")).status, 413, "photo claiming to be a video");

  for (const name of ["a.jpg", "a.png"]) {
    assert.equal((await agent.upload(server.ffmpeg(name, "-frames:v", "1"))).status, 201, name);
  }
  assert.equal((await agent.upload(Buffer.from("<script>alert(1)</script>"), "image/png")).status, 415);
  assert.equal((await agent.upload(server.ffmpeg("old.mp4", "-c:v", "mpeg4"), "video/mp4")).status, 415, "not H.264");
  assert.equal((await agent.upload(server.ffmpeg("a.mov", "-c:v", "libx264"), "video/mp4")).status, 415, "MOV");
  assert.equal((await agent.upload(video.subarray(0, 2000), "video/mp4")).status, 415, "cut off");
});
