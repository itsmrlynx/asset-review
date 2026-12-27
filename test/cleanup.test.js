import assert from "node:assert/strict";
import { test } from "node:test";
import { PASSWORD, client, startServer } from "./server.js";

/** Starts a server with one approved request and one that is still in review, then runs the hourly job. */
async function scenario(hours, check) {
  const server = await startServer("--var", `DELETE_FILES_AFTER_HOURS:${hours}`);
  try {
    const login = await client(server.url).post("/api/login", { password: PASSWORD });
    const reviewer = client(server.url, { Cookie: login.headers.get("Set-Cookie").split(";")[0] });
    const auth = { Authorization: `Bearer ${PASSWORD}` };
    const agent = client(server.url, auth);
    const video = server.ffmpeg("clip.mp4", "-c:v", "libx264", "-pix_fmt", "yuv420p");
    const photo = server.ffmpeg("photo.webp", "-frames:v", "1");
    const upload = async (bytes) => (await agent.upload(bytes)).data.id;
    const uploadStills = async () => {
      const body = Buffer.concat([photo, photo]);
      const path = `/api/uploads?parts=${photo.length},${photo.length}`;
      const response = await fetch(server.url + path, { method: "POST", body, headers: auth });
      return (await response.json()).ids.map((id, i) => ({ id, time: i }));
    };

    const make = async (title) => {
      const references = [{ id: await upload(video), stills: await uploadStills() }];
      const { data } = await reviewer.post("/api/requests", { title, notes: "Keep me", references });
      await agent.post(`/api/requests/${data.id}/versions`, { note: "v1", media: [await upload(video)] });
      const path = `/api/requests/${data.id}`;
      await reviewer.post(`${path}/comments`, { text: "Nice", time: 1 });
      return path;
    };
    const [approved, open] = [await make("Approved"), await make("Open")];
    const act = (action) => reviewer.post(`${approved}/status`, { action, version: 1 });
    assert.equal((await act("approve")).status, 200);
    const before = (await reviewer.get(approved)).data;
    const files = [before.versions[0].media[0].url, before.references[0].url, before.references[0].stills[1].url];
    const runJob = async () => assert.ok((await fetch(`${server.url}/cdn-cgi/handler/scheduled`)).ok);
    const fileStatus = async () => {
      const statuses = await Promise.all(files.map(async (file) => (await fetch(file, { headers: auth })).status));
      assert.equal(new Set(statuses).size, 1, "all files share one fate");
      return statuses[0];
    };
    await check({ reviewer, approved, open, act, runJob, fileStatus });
  } finally {
    await server.stop();
  }
}

test("files go after the waiting time, text stays, and other requests are untouched", () =>
  scenario(0, async ({ reviewer, approved, open, act, runJob, fileStatus }) => {
    const before = (await reviewer.get("/api/requests")).data.storage.used;
    await runJob();
    const { data } = await reviewer.get(approved);
    assert.ok(data.files_deleted_at);
    assert.equal(data.notes, "Keep me");
    assert.deepEqual(data.references, []);
    assert.deepEqual(data.versions.map((v) => [v.note, v.media]), [["v1", []]]);
    assert.deepEqual(data.comments.map((c) => [c.text, c.time, c.media_id]), [["Nice", 1, null]]);
    assert.equal(await fileStatus(), 404);
    assert.equal((await act("reopen")).status, 409);

    const other = (await reviewer.get(open)).data;
    assert.equal(other.references[0].stills.length, 2);
    assert.equal(other.versions[0].media.length, 1);
    assert.equal((await reviewer.get("/api/requests")).data.storage.used, before / 2);
    await runJob(); // Nothing left to do.
  }));

test("files stay before the waiting time is over, and reopening cancels it", () =>
  scenario(24, async ({ reviewer, approved, act, runJob, fileStatus }) => {
    await runJob();
    assert.equal(await fileStatus(), 200);
    const { data } = await reviewer.get(approved);
    const hours = (Date.parse(data.files_delete_at) - Date.now()) / 3_600_000;
    assert.ok(hours > 23.9 && hours <= 24);
    assert.equal((await act("reopen")).data.files_delete_at, null);
  }));

test("without a waiting time, files are never deleted", () =>
  scenario("", async ({ runJob, fileStatus }) => {
    await runJob();
    assert.equal(await fileStatus(), 200);
  }));
