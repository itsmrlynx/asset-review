import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { requestsFromZip } from "../public/zip.js";

/** Builds a zip from { path: content }. */
function makeZip(files, { flags = 0, claim } = {}) {
  const [bodies, index] = [[], []];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const [name, data] = [Buffer.from(path), Buffer.from(content)];
    const packed = deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(flags, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(claim ?? data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const position = Buffer.alloc(14);
    position.writeUInt32LE(offset, 10);
    index.push(Buffer.from("PK\x01\x02\x14\x00"), common, position, name);
    bodies.push(Buffer.from("PK\x03\x04"), common, name, packed);
    offset += 30 + name.length + packed.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Blob([...bodies, directory, end]);
}
const short = (requests) => requests.map((r) => [r.title, r.notes, r.files.map((f) => f.name)]);

test("folders and loose files become requests, in natural order", async () => {
  const requests = await requestsFromZip(makeZip({
    "Item 10/notes.txt": "Ten", "Item 2/b.png": "b", "Item 2/a.MP4": "a", "Item 2/notes.md": " Größe ✓ ",
    "lamp.png": "x", "lamp.txt": "Warm light", "__MACOSX/Item 2/._a.png": "junk", "Item 2/.DS_Store": "junk",
  }));
  assert.deepEqual(short(requests), [
    ["Item 2", "Größe ✓", ["a.MP4", "b.png"]], ["Item 10", "Ten", []], ["lamp", "Warm light", ["lamp.png"]],
  ]);
  const file = await requests[0].files[0].load();
  assert.equal(file.type, "video/mp4");
  assert.equal(await file.text(), "a");
});

test("one folder around all request folders is ignored", async () => {
  const requests = await requestsFromZip(makeZip({ "All/Crate/a.png": "a", "All/Arch/notes.txt": "n" }));
  assert.deepEqual(short(requests), [["Arch", "n", []], ["Crate", "", ["a.png"]]]);
});

test("files that cannot be used are skipped with a reason", async () => {
  const files = { "A/model.fbx": "x" };
  for (let i = 0; i < 11; i++) files[`A/${i}.png`] = "x";
  const [request] = await requestsFromZip(makeZip(files));
  assert.equal(request.files.length, 10);
  assert.equal(request.warnings.length, 2);
});

test("broken, empty, locked and lying zips are refused", async () => {
  await assert.rejects(requestsFromZip(new Blob(["not a zip"])), /not a zip/);
  await assert.rejects(requestsFromZip(makeZip({})), /no files/);
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`${i}/a.png`, "x"]));
  await assert.rejects(requestsFromZip(makeZip(many)), /at most 200/);
  const [locked] = await requestsFromZip(makeZip({ "A/a.png": "x" }, { flags: 1 }));
  await assert.rejects(locked.files[0].load(), /password protected/);
  const [lying] = await requestsFromZip(makeZip({ "A/a.png": "x".repeat(9999) }, { claim: 10 }));
  await assert.rejects(lying.files[0].load(), /damaged/);
});

test("the example zip works", async () => {
  const requests = await requestsFromZip(new Blob([readFileSync(new URL("../public/example.zip", import.meta.url))]));
  assert.deepEqual(requests.map((r) => r.title), ["Stone archway", "Wooden crate"]);
});
