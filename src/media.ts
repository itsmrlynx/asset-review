import { HttpError, json } from "./http";

const MB = 1024 * 1024;
export const MAX_VIDEO_BYTES = 50 * MB;
export const MAX_PHOTO_BYTES = 10 * MB;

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
async function isH264(env: Env, key: string, size: number): Promise<boolean> {
  let offset = 0;
  for (let box = 0; box < 100 && offset + 8 <= size; box++) {
    const header = await readPart(env, key, offset, Math.min(16, size - offset));
    if (header.length < 8) return false;
    const view = new DataView(header.buffer, header.byteOffset, header.length);
    let length = view.getUint32(0);
    if (length === 1 && header.length === 16) length = Number(view.getBigUint64(8));
    if (length === 0) length = size - offset;
    if (length < 8 || offset + length > size) return false;

    if (new TextDecoder("latin1").decode(header.subarray(4, 8)) === "moov") {
      const moov = new TextDecoder("latin1").decode(await readPart(env, key, offset, Math.min(length, 8 * MB)));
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

async function hasRoom(env: Env, size: number): Promise<boolean> {
  const { used, limit } = await storage(env);
  return used + size <= limit; // Also false if the limit is missing or not a number.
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
  if (!(await hasRoom(env, size))) {
    await deleteUnused(env);
    if (!(await hasRoom(env, size))) {
      throw new HttpError(507, `The site's ${env.MAX_STORAGE_GB} GB storage limit is reached. Nothing was uploaded.`);
    }
  }

  const id = crypto.randomUUID();
  let found: Sniffed | null;
  try {
    await env.MEDIA.put(id, request.body);
    found = sniff(await readPart(env, id, 0, Math.min(size, 16)));
    if (!found) throw new HttpError(415, "Only MP4 (H.264), WebP, JPG and PNG files are accepted.");
    if (found.kind === "photo" && size > MAX_PHOTO_BYTES) throw new HttpError(413, "Photos can be at most 10 MB.");
    if (found.kind === "video" && !(await isH264(env, id, size))) {
      throw new HttpError(415, `This MP4 is damaged or not H.264, so some browsers cannot play it. ${REENCODE}`);
    }
    await env.DB.prepare("INSERT INTO media (id, kind, type, size, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, found.kind, found.type, size, new Date().toISOString())
      .run();
  } catch (error) {
    await env.MEDIA.delete(id);
    throw error;
  }

  ctx.waitUntil(deleteUnused(env));
  return json({ id, kind: found.kind, type: found.type, size, url: `${new URL(request.url).origin}/media/${id}` }, 201);
}

/** Removes files that were uploaded over a day ago but never used in a request or version. */
async function deleteUnused(env: Env): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { results } = await env.DB.prepare(
    `DELETE FROM media WHERE id IN
       (SELECT id FROM media WHERE request_id IS NULL AND created_at < ? LIMIT 50)
     RETURNING id`,
  )
    .bind(cutoff)
    .all<{ id: string }>();
  if (results.length) await env.MEDIA.delete(results.map((row) => row.id));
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
  const media = await env.DB.prepare("SELECT type, size FROM media WHERE id = ?")
    .bind(id)
    .first<{ type: string; size: number }>();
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

  const object = await env.MEDIA.get(id, range ? { range } : undefined);
  if (!object) throw new HttpError(404, "Media not found.");
  return new Response(object.body, { status, headers });
}
