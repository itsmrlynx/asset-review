import type { Role } from "./auth";
import { storage } from "./media";
import { type Body, HttpError, json, readJson, seconds, text } from "./http";

type Status = "requested" | "ready" | "changes_requested" | "approved";

type RequestRow = {
  id: number;
  title: string;
  notes: string;
  status: Status;
  last_event: string;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
  files_deleted_at: string | null;
};
type VersionRow = { id: string; request_id: number; number: number; note: string; created_at: string };
type MediaRow = {
  id: string;
  kind: "video" | "photo";
  type: string;
  size: number;
  request_id: number | null;
  version_id: string | null;
  still_of: string | null;
  still_time: number | null;
};
type CommentRow = {
  id: string;
  request_id: number;
  version: number;
  author: Role;
  text: string;
  media_id: string | null;
  time: number | null;
  created_at: string;
};

const MAX_MEDIA = 10;
const MAX_STILLS = 8;

const now = () => new Date().toISOString();

/** When the files of a request will be deleted, or null if that is not planned. */
function filesDeleteAt(env: Env, request: RequestRow): string | null {
  const hours = Number(env.DELETE_FILES_AFTER_HOURS || NaN);
  if (request.status !== "approved" || !request.approved_at || request.files_deleted_at || !(hours >= 0)) return null;
  return new Date(Date.parse(request.approved_at) + hours * 3_600_000).toISOString();
}

// ---------- Reading ----------

/** Loads full requests. `where` is always a fixed string from this file, never user input. */
async function loadRequests(env: Env, origin: string, where: string, ...binds: unknown[]) {
  const ids = `(SELECT id FROM requests WHERE ${where})`;
  const query = (sql: string) => env.DB.prepare(sql).bind(...binds);
  const results = await env.DB.batch([
    query(`SELECT * FROM requests WHERE ${where} ORDER BY id`),
    query(`SELECT * FROM versions WHERE request_id IN ${ids} ORDER BY number`),
    query(`SELECT * FROM media WHERE request_id IN ${ids} ORDER BY position`),
    query(
      `SELECT c.*, v.number AS version FROM comments c JOIN versions v ON v.id = c.version_id
       WHERE c.request_id IN ${ids} ORDER BY c.created_at`,
    ),
  ]);
  const requests = (results[0]?.results ?? []) as RequestRow[];
  const versions = Map.groupBy((results[1]?.results ?? []) as VersionRow[], (row) => row.request_id);
  const media = Map.groupBy((results[2]?.results ?? []) as MediaRow[], (row) => row.request_id);
  const comments = Map.groupBy((results[3]?.results ?? []) as CommentRow[], (row) => row.request_id);

  return requests.map((request) => {
    const files = media.get(request.id) ?? [];
    const file = (m: MediaRow) => ({
      id: m.id,
      kind: m.kind,
      type: m.type,
      size: m.size,
      url: `${origin}/media/${m.id}`,
    });
    return {
      id: request.id,
      title: request.title,
      notes: request.notes,
      status: request.status,
      url: `${origin}/requests/${request.id}`,
      created_at: request.created_at,
      updated_at: request.updated_at,
      files_delete_at: filesDeleteAt(env, request),
      files_deleted_at: request.files_deleted_at,
      references: files
        .filter((m) => !m.version_id && !m.still_of)
        .map((m) => ({
          ...file(m),
          stills: files.filter((s) => s.still_of === m.id).map((s) => ({ ...file(s), time: s.still_time })),
        })),
      versions: (versions.get(request.id) ?? []).map((v) => ({
        number: v.number,
        note: v.note,
        created_at: v.created_at,
        media: files.filter((m) => m.version_id === v.id).map(file),
      })),
      comments: (comments.get(request.id) ?? []).map((c) => ({
        id: c.id,
        version: c.version,
        author: c.author,
        text: c.text,
        media_id: c.media_id,
        time: c.time,
        created_at: c.created_at,
      })),
    };
  });
}

async function loadRequest(env: Env, origin: string, id: number) {
  const [request] = await loadRequests(env, origin, "id = ?1", id);
  if (!request) throw new HttpError(404, "Request not found.");
  return request;
}

type FullRequest = Awaited<ReturnType<typeof loadRequest>>;

export async function getRequest(env: Env, origin: string, id: number): Promise<Response> {
  return json(await loadRequest(env, origin, id));
}

/** Everything the agent should act on, oldest first. */
export async function getWork(env: Env, origin: string): Promise<Response> {
  return json({ work: await loadRequests(env, origin, "status IN ('requested', 'changes_requested')") });
}

/** Short summaries for the home page, newest update first. */
export async function listRequests(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, r.status, r.last_event, r.updated_at,
       (SELECT MAX(number) FROM versions WHERE request_id = r.id) AS version,
       (SELECT id FROM media WHERE request_id = r.id AND kind = 'photo'
        ORDER BY version_id IS NOT NULL, position LIMIT 1) AS cover
     FROM requests r ORDER BY r.updated_at DESC, r.id DESC`,
  ).all();
  return json({ requests: results, storage: await storage(env) });
}

// ---------- Writing ----------

/** Checks a list of upload IDs from a request body and returns their rows in the same order. */
async function findUploads(env: Env, ids: unknown, name: string, max: number): Promise<MediaRow[]> {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    throw new HttpError(400, `"${name}" must be a list of upload IDs.`);
  }
  if (ids.length === 0) throw new HttpError(400, `"${name}" needs at least one upload.`);
  if (ids.length > max) throw new HttpError(400, `"${name}" can hold at most ${max} uploads.`);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, `"${name}" lists the same upload twice.`);

  const { results } = await env.DB.prepare("SELECT * FROM media WHERE id IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(ids))
    .all<MediaRow>();
  const rows = new Map(results.map((row) => [row.id, row]));
  return ids.map((id: string) => {
    const row = rows.get(id);
    if (!row) throw new HttpError(400, `Upload ${id} does not exist. Upload the file first.`);
    if (row.request_id !== null) throw new HttpError(409, `Upload ${id} is already used.`);
    return row;
  });
}

/** POST /api/requests { title, notes, references?: [{ id, stills?: [{ id, time }] }] } */
export async function createRequest(request: Request, env: Env, origin: string): Promise<Response> {
  const body = await readJson(request);
  const title = text(body, "title", 200, true);
  const notes = text(body, "notes", 10_000);
  if (body.references !== undefined && !Array.isArray(body.references)) {
    throw new HttpError(400, '"references" must be a list.');
  }
  const references = (body.references ?? []) as Body[];
  const uploads = references.length
    ? await findUploads(env, references.map((r) => r?.id), "references", MAX_MEDIA)
    : [];

  const stills: { id: string; of: string; time: number }[] = [];
  for (const [index, reference] of references.entries()) {
    if (reference.stills === undefined) continue;
    const list = (Array.isArray(reference.stills) ? reference.stills : []) as Body[];
    if (list.length === 0) continue;
    if (uploads[index]?.kind !== "video") throw new HttpError(400, "Only videos can have stills.");
    const rows = await findUploads(env, list.map((s) => s?.id), "stills", MAX_STILLS);
    for (const [i, row] of rows.entries()) {
      if (row.kind !== "photo") throw new HttpError(400, "Stills must be photos.");
      stills.push({ id: row.id, of: reference.id as string, time: seconds(list[i]?.time, "time") });
    }
  }
  const all = [...uploads.map((u) => u.id), ...stills.map((s) => s.id)];
  if (new Set(all).size !== all.length) throw new HttpError(400, "The same upload is listed twice.");

  const at = now();
  const created = await env.DB.prepare(
    `INSERT INTO requests (title, notes, status, last_event, created_at, updated_at)
     VALUES (?1, ?2, 'requested', 'New request', ?3, ?3) RETURNING id`,
  )
    .bind(title, notes, at)
    .first<{ id: number }>();
  if (!created) throw new Error("Insert returned no row");

  const attach = [
    ...uploads.map((u, i) =>
      env.DB.prepare("UPDATE media SET request_id = ?, position = ? WHERE id = ?").bind(created.id, i, u.id),
    ),
    ...stills.map((s, i) =>
      env.DB.prepare(
        "UPDATE media SET request_id = ?, position = ?, still_of = ?, still_time = ? WHERE id = ?",
      ).bind(created.id, i, s.of, s.time, s.id),
    ),
  ];
  if (attach.length) await env.DB.batch(attach); // D1 refuses an empty batch.
  return json(await loadRequest(env, origin, created.id), 201);
}

/** POST /api/requests/{id}/versions { note, media: [uploadId] } */
export async function addVersion(request: Request, env: Env, origin: string, id: number): Promise<Response> {
  const body = await readJson(request);
  const note = text(body, "note", 5_000, true);
  const current = await loadRequest(env, origin, id);
  if (current.status === "approved") throw new HttpError(409, "This request is approved and locked.");
  const uploads = await findUploads(env, body.media, "media", MAX_MEDIA);

  const versionId = crypto.randomUUID();
  const at = now();
  // The batch is one transaction. The status is checked again inside it in case of an approval just now.
  const [inserted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO versions (id, request_id, number, note, created_at)
       SELECT ?1, r.id, (SELECT COALESCE(MAX(number), 0) + 1 FROM versions WHERE request_id = r.id), ?3, ?4
       FROM requests r WHERE r.id = ?2 AND r.status != 'approved'`,
    ).bind(versionId, id, note, at),
    ...uploads.map((u, i) =>
      env.DB.prepare(
        `UPDATE media SET request_id = ?1, version_id = ?2, position = ?3
         WHERE id = ?4 AND EXISTS (SELECT 1 FROM versions WHERE id = ?2)`,
      ).bind(id, versionId, i, u.id),
    ),
    env.DB.prepare(
      `UPDATE requests SET status = 'ready', updated_at = ?3,
         last_event = 'v' || (SELECT number FROM versions WHERE id = ?2) || ' uploaded'
       WHERE id = ?1 AND EXISTS (SELECT 1 FROM versions WHERE id = ?2)`,
    ).bind(id, versionId, at),
  ]);
  if (!inserted?.meta.changes) throw new HttpError(409, "This request is approved and locked.");
  return json(await loadRequest(env, origin, id), 201);
}

/** Validates a comment and returns the statement that saves it. */
function commentStatement(env: Env, current: FullRequest, body: Body, role: Role, at: string) {
  const comment = text(body, "text", 5_000, true);
  const latest = current.versions.at(-1);
  if (!latest) throw new HttpError(409, "Comments belong to a version, and there is none yet.");
  const version = body.version === undefined ? latest : current.versions.find((v) => v.number === body.version);
  if (!version) throw new HttpError(400, "That version does not exist.");

  let time: number | null = null;
  let mediaId: string | null = null;
  if (body.time !== undefined && body.time !== null) {
    time = seconds(body.time, "time");
    const videos = version.media.filter((m) => m.kind === "video");
    const video = body.media_id === undefined ? videos[0] : videos.find((m) => m.id === body.media_id);
    if (!video) throw new HttpError(400, "A timestamp needs a video in that version.");
    mediaId = video.id;
  }
  const statement = env.DB.prepare(
    `INSERT INTO comments (id, request_id, version_id, author, text, media_id, time, created_at)
     SELECT ?1, ?2, id, ?4, ?5, ?6, ?7, ?8 FROM versions WHERE request_id = ?2 AND number = ?3`,
  ).bind(crypto.randomUUID(), current.id, version.number, role, comment, mediaId, time, at);
  return { statement, version: version.number };
}

/** POST /api/requests/{id}/comments { text, version?, time?, media_id? } */
export async function addComment(
  request: Request,
  env: Env,
  origin: string,
  id: number,
  role: Role,
): Promise<Response> {
  const body = await readJson(request);
  const current = await loadRequest(env, origin, id);
  const at = now();
  const { statement, version } = commentStatement(env, current, body, role, at);
  const event = `${role === "agent" ? "Agent" : "Reviewer"} commented on v${version}`;
  await env.DB.batch([
    statement,
    env.DB.prepare("UPDATE requests SET updated_at = ?, last_event = ? WHERE id = ?").bind(at, event, id),
  ]);
  return json(await loadRequest(env, origin, id), 201);
}

const ACTIONS: Record<string, { from: Status[]; to: Status; event: string }> = {
  approve: { from: ["ready", "changes_requested"], to: "approved", event: "Approved" },
  request_changes: { from: ["ready"], to: "changes_requested", event: "Changes requested" },
  reopen: { from: ["approved"], to: "ready", event: "Reopened" },
};

/** POST /api/requests/{id}/status { action, version, comment? }. Reviewer only. */
export async function changeStatus(request: Request, env: Env, origin: string, id: number): Promise<Response> {
  const body = await readJson(request);
  const action = typeof body.action === "string" && Object.hasOwn(ACTIONS, body.action) ? ACTIONS[body.action] : null;
  if (!action) throw new HttpError(400, `"action" must be one of: ${Object.keys(ACTIONS).join(", ")}.`);

  const current = await loadRequest(env, origin, id);
  const latest = current.versions.at(-1)?.number;
  if (!action.from.includes(current.status) || latest === undefined) {
    throw new HttpError(409, "The request changed in the meantime, so this is no longer possible.");
  }
  if (current.files_deleted_at) {
    throw new HttpError(409, "The files were deleted after approval, so this can no longer be reopened.");
  }
  if (body.version !== latest) {
    throw new HttpError(409, `The latest version is v${latest}. Look at it before you decide.`);
  }

  const at = now();
  const statements: D1PreparedStatement[] = [];
  if (body.comment !== undefined) {
    const comment = { ...(body.comment as Body), version: latest };
    statements.push(commentStatement(env, current, comment, "reviewer", at).statement);
  } else if (action.to === "changes_requested" && !current.comments.some((c) => c.version === latest)) {
    throw new HttpError(400, `Add a comment on v${latest} first, so the agent knows what to change.`);
  }

  const update = env.DB.prepare(
    `UPDATE requests SET status = ?1, last_event = ?2, updated_at = ?3,
       approved_at = CASE WHEN ?1 = 'approved' THEN ?3 END
     WHERE id = ?4 AND status = ?5 AND files_deleted_at IS NULL AND (SELECT MAX(number) FROM versions WHERE request_id = ?4) = ?6`,
  ).bind(action.to, action.event, at, id, current.status, latest);
  const results = await env.DB.batch([...statements, update]);
  if (!results.at(-1)?.meta.changes) {
    throw new HttpError(409, "The request changed just now. Any comment was saved; reload and look again.");
  }
  return json(await loadRequest(env, origin, id));
}
