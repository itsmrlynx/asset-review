import { authenticate, checkPassword, clearedCookie, sessionCookie } from "./auth";
import { HttpError, json, readJson } from "./http";
import { instructions } from "./instructions";
import { cleanUp, serveMedia, upload } from "./media";
import {
  addComment,
  addVersion,
  changeStatus,
  createRequest,
  getRequest,
  getWork,
  listRequests,
} from "./requests";

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.SITE_PASSWORD) throw new HttpError(500, "SITE_PASSWORD is not set on the server.");

  const { pathname, origin } = new URL(request.url);
  const method = request.method;

  if (pathname === "/api/login" && method === "POST") {
    const { password } = await readJson(request);
    if (typeof password !== "string") throw new HttpError(400, "Send a password.");
    await checkPassword(request, env, password);
    return json({ ok: true }, 200, { "Set-Cookie": await sessionCookie(env) });
  }

  // Everything below needs the password.
  const role = await authenticate(request, env);
  const reviewerOnly = () => {
    if (role !== "reviewer") throw new HttpError(403, "Only the reviewer can do this, in the browser.");
  };

  const media = /^\/media\/([0-9a-f-]{36})$/.exec(pathname);
  if (media?.[1] && (method === "GET" || method === "HEAD")) return serveMedia(request, env, media[1]);

  switch (`${method} ${pathname}`) {
    case "POST /api/logout":
      return json({ ok: true }, 200, { "Set-Cookie": clearedCookie });
    case "GET /api/instructions":
      return new Response(instructions(origin), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    case "GET /api/work":
      return getWork(env, origin);
    case "POST /api/uploads":
      return upload(request, env, ctx);
    case "GET /api/requests":
      return listRequests(env);
    case "POST /api/requests":
      reviewerOnly();
      return createRequest(request, env, origin);
  }

  const match = /^\/api\/requests\/(\d{1,15})(?:\/(versions|comments|status))?$/.exec(pathname);
  if (match) {
    const id = Number(match[1]);
    switch (`${method} ${match[2] ?? ""}`) {
      case "GET ":
        return getRequest(env, origin, id);
      case "POST versions":
        return addVersion(request, env, origin, id);
      case "POST comments":
        return addComment(request, env, origin, id, role);
      case "POST status":
        reviewerOnly();
        return changeStatus(request, env, origin, id);
    }
  }
  throw new HttpError(404, "Not found.");
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status, error.headers);
      console.error(error);
      return json({ error: "Something went wrong on the server." }, 500);
    }
  },
  async scheduled(_controller, env) {
    await cleanUp(env);
  },
} satisfies ExportedHandler<Env>;
