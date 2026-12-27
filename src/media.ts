import { HttpError, json } from "./http";

const MB = 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * MB;
export const MAX_PHOTO_BYTES = 10 * MB;

const START_BYTES = 256 * 1024;
const MAX_PARTS = 8;
const MAX_BOXES = 30;
// Checking an upload reads its start, at most MAX_BOXES box headers, and the index.
const READS_PER_UPLOAD = MAX_BOXES + 2;

const REENCODE = "Re-encode it with: ffmpeg -i in.mp4 -c:v libx264 -pix_fmt yuv420p -movflags +faststart out.mp4";

type Sniffed = { kind: "video" | "photo"; type: string };

/** Identifies a file by its content; the name and claimed type are not trusted. */
function sniff(bytes: Uint8Array): Sniffed | null {
  const ascii = String.fromCharCode(...bytes);
  if (ascii.startsWith("\xff\xd8\xff")) return { kind: "photo", type: "image/jpeg" };
  if (ascii.startsWith("\x89PNG\r\n\x1a\n")) return { kind: "photo", type: "image/png" };
  if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP") return { kind: "photo", type: "image/webp" };
  if (ascii.slice(4, 8) === "ftyp" && ascii.slice(8, 12) !== "qt  ") return { kind: "video", type: "video/mp4" };
  return null;
}

async function readPart(env: Env, key: string, offset: number, length: number): Promise<Uint8Array> {
  const object = await env.MEDIA.get(key, { range: { offset, length } });
  return object ? new Uint8Array(await object.arrayBuffer()) : new Uint8Array();
}

/** Finds the MP4 index ("moov") and checks that it lists an H.264 track. */
async function isH264(env: Env, key: string, size: number, start: Uint8Array): Promise<boolean> {
  // Most indexes are near the start, which is loaded already. Only the rest costs another read.
  const read = async (offset: number, length: number) =>
    offset + length <= start.length ? start.subarray(offset, offset + length) : readPart(env, key, offset, length);
  let offset = 0;
  for (let box = 0; box < MAX_BOXES && offset + 8 <= size; box++) {
    const header = await read(offset, Math.min(16, size - offset));
    if (header.length < 8) return false;
    const view = new DataView(header.buffer, header.byteOffset, header.length);
    let length = view.getUint32(0);
    if (length === 1 && header.length === 16) length = Number(view.getBigUint64(8));
    if (length === 0) length = size - offset;
    if (length < 8 || offset + length > size) return false;

    if (new TextDecoder("latin1").decode(header.subarray(4, 8)) === "moov") {
      const moov = new TextDecoder("latin1").decode(await read(offset, Math.min(length, 8 * MB)));
      // Each track has an "stsd" box; its first entry's codec name sits 16 bytes after that word.
      for (let at = moov.indexOf("stsd"); at !== -1; at = moov.indexOf("stsd", at + 4)) {
        if (["avc1", "avc3"].includes(moov.slice(at + 16, at + 20))) return true;
      }
      return false;
    }
    offset += length;
  }
  return false;
}

/** Total size of all stored files, and the limit, in bytes. */
export async function storage(env: Env): Promise<{ used: number; limit: number }> {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(size), 0) AS used FROM media").first<{ used: number }>();
  return { used: row?.used ?? 0, limit: Number(env.MAX_STORAGE_GB) * 1e9 };
}

/** Counts R2 operations before they happen, and refuses them once today's limit is reached. */
async function countOperations(env: Env, writes: number, reads: number): Promise<void> {
  const now = new Date();
  const maxWrites = Number(env.MAX_DAILY_WRITES);
  const maxReads = Number(env.MAX_DAILY_READS);
  const row = await env.DB.prepare(
    `INSERT INTO r2_usage (day, writes, reads) SELECT ?1, ?2, ?3 WHERE ?2 <= ?4 AND ?3 <= ?5
     ON CONFLICT (day) DO UPDATE SET writes = writes + ?2, reads = reads + ?3
       WHERE writes + ?2 <= ?4 AND reads + ?3 <= ?5
     RETURNING day`,
  )
    .bind(now.toISOString().slice(0, 10), writes, reads, maxWrites, maxReads)
    .first();
  if (row) return;
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  throw new HttpError(429, "The site's daily limit for media is reached, to avoid costs. It resets at midnight UTC.", {
    "Retry-After": String(Math.ceil((midnight - now.getTime()) / 1000)),
  });
}

/** Claims space for an upload in one step, so simultaneous uploads cannot pass the limit together. */
async function reserve(env: Env, id: string, size: number): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    `INSERT INTO media (id, kind, type, size, created_at)
     SELECT ?1, 'video', 'pending', ?2, ?3 WHERE (SELECT COALESCE(SUM(size), 0) FROM media) + ?2 <= ?4`,
  )
    .bind(id, size, new Date().toISOString(), Number(env.MAX_STORAGE_GB) * 1e9)
    .run();
  return meta.changes > 0;
}

/** Reserves space and returns the ID for a new upload. */
async function claimSpace(env: Env, size: number): Promise<string> {
  const id = crypto.randomUUID();
  if (await reserve(env, id, size)) return id;
  await deleteUnused(env);
  if (await reserve(env, id, size)) return id;
  throw new HttpError(507, `The site's ${env.MAX_STORAGE_GB} GB storage limit is reached. Nothing was uploaded.`);
}

async function discard(env: Env, id: string): Promise<void> {
  // The file goes first, so that a file in storage is always counted.
  await env.MEDIA.delete(id);
  await env.DB.prepare("DELETE FROM media WHERE id = ?").bind(id).run();
}

/**
 * POST /api/uploads?parts=1200,3400: several photos joined into one body, with the size of each.
 * They are stored as one file, so they cost one write together, but each gets its own ID.
 */
async function uploadParts(body: ReadableStream, env: Env, size: number, list: string): Promise<Response> {
  const sizes = list.split(",").map(Number);
  if (sizes.length > MAX_PARTS || !sizes.every((n) => Number.isInteger(n) && n > 0)) {
    throw new HttpError(400, `"parts" must list the sizes of 1 to ${MAX_PARTS} photos.`);
  }
  if (sizes.reduce((sum, n) => sum + n, 0) !== size) throw new HttpError(400, '"parts" must add up to the body size.');
  if (size > MAX_PHOTO_BYTES) throw new HttpError(413, "Photos sent together can be at most 10 MB in total.");

  await countOperations(env, 1, 1);
  const key = await claimSpace(env, size);
  try {
    await env.MEDIA.put(key, body);
    const bytes = await readPart(env, key, 0, size);
    let start = 0;
    const photos = sizes.map((length) => {
      const found = sniff(bytes.subarray(start, start + 16));
      if (found?.kind !== "photo") throw new HttpError(415, "Only WebP, JPG and PNG photos can be sent together.");
      const photo = { id: crypto.randomUUID(), type: found.type, length, start };
      start += length;
      return photo;
    });
    const at = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("DELETE FROM media WHERE id = ?").bind(key), // The reservation, replaced by the photos.
      ...photos.map((photo) =>
        env.DB.prepare(
          `INSERT INTO media (id, kind, type, size, created_at, file_key, file_start)
           VALUES (?, 'photo', ?, ?, ?, ?, ?)`,
        ).bind(photo.id, photo.type, photo.length, at, key, photo.start),
      ),
    ]);
    return json({ ids: photos.map((photo) => photo.id) }, 201);
  } catch (error) {
    await discard(env, key);
    throw error;
  }
}

/** POST /api/uploads: the raw file is the request body and is streamed straight to R2. */
export async function upload(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const size = Number(request.headers.get("Content-Length") ?? NaN);
  if (!Number.isInteger(size)) throw new HttpError(411, "Send a Content-Length header.");
  if (size === 0 || !request.body) throw new HttpError(400, "Send the file itself as the request body.");
  if (size > MAX_VIDEO_BYTES) throw new HttpError(413, "Files can be at most 50 MB for a video and 10 MB for a photo.");
  if (size > MAX_PHOTO_BYTES && request.headers.get("Content-Type")?.startsWith("image/")) {
    throw new HttpError(413, "Photos can be at most 10 MB.");
  }
  const parts = new URL(request.url).searchParams.get("parts");
  if (parts !== null) return uploadParts(request.body, env, size, parts);

  await countOperations(env, 1, READS_PER_UPLOAD);
  const id = await claimSpace(env, size);
  let found: Sniffed | null;
  try {
    await env.MEDIA.put(id, request.body);
    const start = await readPart(env, id, 0, Math.min(size, START_BYTES));
    found = sniff(start.subarray(0, 16));
    if (!found) throw new HttpError(415, "Only MP4 (H.264), WebP, JPG and PNG files are accepted.");
    if (found.kind === "photo" && size > MAX_PHOTO_BYTES) throw new HttpError(413, "Photos can be at most 10 MB.");
    if (found.kind === "video" && !(await isH264(env, id, size, start))) {
      throw new HttpError(415, `This MP4 is damaged or not H.264, so some browsers cannot play it. ${REENCODE}`);
    }
    await env.DB.prepare("UPDATE media SET kind = ?, type = ? WHERE id = ?").bind(found.kind, found.type, id).run();
  } catch (error) {
    await discard(env, id);
    throw error;
  }

  ctx.waitUntil(deleteUnused(env));
  return json({ id, kind: found.kind, type: found.type, size, url: `${new URL(request.url).origin}/media/${id}` }, 201);
}

/** Removes files that were uploaded over a day ago but never used in a request or version. */
async function deleteUnused(env: Env): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id, COALESCE(file_key, id) AS file FROM media m WHERE request_id IS NULL AND created_at < ?
     AND NOT EXISTS (SELECT 1 FROM media o WHERE o.file_key = m.file_key AND o.request_id IS NOT NULL) LIMIT 50`,
  )
    .bind(cutoff)
    .all<{ id: string; file: string }>();
  if (!results.length) return;
  const ids = results.map((row) => row.id);
  await env.MEDIA.delete([...new Set(results.map((row) => row.file))]);
  await env.DB.prepare("DELETE FROM media WHERE request_id IS NULL AND id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .run();
}

/** Deletes the files of requests approved long enough ago. Title, notes, versions and comments stay. */
async function deleteApproved(env: Env): Promise<void> {
  const hours = Number(env.DELETE_FILES_AFTER_HOURS || NaN);
  if (!(hours >= 0)) return; // Not set: keep everything.
  const now = Date.now();
  // Marking comes first and in one step, so a request cannot be reopened while its files disappear.
  await env.DB.prepare(
    `UPDATE requests SET files_deleted_at = ?
     WHERE status = 'approved' AND files_deleted_at IS NULL AND approved_at <= ?`,
  )
    .bind(new Date(now).toISOString(), new Date(now - hours * 3_600_000).toISOString())
    .run();

  // Also picks up files that a previous run could not finish.
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT r.id FROM requests r JOIN media m ON m.request_id = r.id
     WHERE r.files_deleted_at IS NOT NULL LIMIT 100`,
  ).all<{ id: number }>();
  for (const { id } of results) {
    // A shared file stays while anything outside this request still uses it.
    const media = await env.DB.prepare(
      `SELECT DISTINCT COALESCE(file_key, id) AS file FROM media m WHERE request_id = ?1
       AND NOT EXISTS (SELECT 1 FROM media o WHERE o.file_key = m.file_key AND o.request_id IS NOT ?1)`,
    )
      .bind(id)
      .all<{ file: string }>();
    const keys = media.results.map((row) => row.file);
    for (let i = 0; i < keys.length; i += 1000) await env.MEDIA.delete(keys.slice(i, i + 1000));
    await env.DB.batch([
      env.DB.prepare("UPDATE comments SET media_id = NULL WHERE request_id = ?").bind(id),
      env.DB.prepare("DELETE FROM media WHERE request_id = ?").bind(id),
    ]);
  }
}

/** Runs every hour, see "triggers" in wrangler.jsonc. */
export async function cleanUp(env: Env): Promise<void> {
  await deleteApproved(env);
  await deleteUnused(env);
}

/** Returns null for "send the whole file" and "invalid" when the range lies outside the file. */
function parseRange(header: string | null, size: number): { offset: number; length: number } | "invalid" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (match[1] && match[2] && Number(match[2]) < start) return null;
  return start >= size ? "invalid" : { offset: start, length: end - start + 1 };
}

/** GET /media/{id}, with range support so that video seeking works. */
export async function serveMedia(request: Request, env: Env, id: string): Promise<Response> {
  const media = await env.DB.prepare("SELECT type, size, file_key, file_start FROM media WHERE id = ?")
    .bind(id)
    .first<{ type: string; size: number; file_key: string | null; file_start: number }>();
  if (!media) throw new HttpError(404, "Media not found.");

  const etag = `"${id}"`;
  const headers = new Headers({
    "Content-Type": media.type,
    "Accept-Ranges": "bytes",
    ETag: etag,
    // Files never change, so the browser may keep its own copy. Shared caches may not.
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
  });
  if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });

  const ifRange = request.headers.get("If-Range");
  const range = ifRange && ifRange !== etag ? null : parseRange(request.headers.get("Range"), media.size);
  if (range === "invalid") {
    headers.set("Content-Range", `bytes */${media.size}`);
    headers.delete("Cache-Control");
    return new Response(null, { status: 416, headers });
  }

  if (range) {
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${media.size}`);
  }
  headers.set("Content-Length", String(range?.length ?? media.size));
  const status = range ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });

  await countOperations(env, 0, 1);
  const { offset, length } = range ?? { offset: 0, length: media.size };
  const part = range || media.file_key ? { range: { offset: media.file_start + offset, length } } : undefined;
  const object = await env.MEDIA.get(media.file_key ?? id, part);
  if (!object) throw new HttpError(404, "Media not found.");
  return new Response(object.body, { status, headers });
}
