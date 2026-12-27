import { HttpError } from "./http";

const COOKIE = "__Host-session";
const SESSION_SECONDS = 180 * 24 * 60 * 60;

const FREE_FAILURES = 5; // wrong guesses allowed before the first wait
const FIRST_WAIT_SECONDS = 30; // doubles with each further wrong guess
const MAX_WAIT_SECONDS = 15 * 60;
const FORGET_AFTER_SECONDS = 24 * 60 * 60;

export type Role = "reviewer" | "agent";

const encoder = new TextEncoder();

async function hmac(key: string, message: string): Promise<ArrayBuffer> {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const imported = await crypto.subtle.importKey("raw", encoder.encode(key), algorithm, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, encoder.encode(message));
}

/** Compares without revealing, through timing, how much of the value matched. */
async function safeEqual(env: Env, a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([hmac(env.SITE_PASSWORD, a), hmac(env.SITE_PASSWORD, b)]);
  return crypto.subtle.timingSafeEqual(x, y);
}

// The cookie key comes from the password, so changing the password logs every device out.
async function sign(env: Env, expires: string): Promise<string> {
  const bytes = new Uint8Array(await hmac(env.SITE_PASSWORD, `session:${expires}`));
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

async function hasValidCookie(request: Request, env: Env): Promise<boolean> {
  const cookies = (request.headers.get("Cookie") ?? "").split(/;\s*/);
  const value = cookies.find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [expires, signature] = value?.split(".") ?? [];
  if (!expires || !signature || !(Number(expires) > Date.now() / 1000)) return false;
  return safeEqual(env, signature, await sign(env, expires));
}

export async function sessionCookie(env: Env): Promise<string> {
  const expires = String(Math.floor(Date.now() / 1000) + SESSION_SECONDS);
  const value = `${expires}.${await sign(env, expires)}`;
  return `${COOKIE}=${value}; Path=/; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

export const clearedCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

function clientKey(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!ip.includes(":")) return ip;
  // One IPv6 connection usually owns a whole /64, so count that as one client.
  const [head = "", tail] = ip.split("::");
  const start = head ? head.split(":") : [];
  const end = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  return [...start, ...Array<string>(zeros).fill("0"), ...end].slice(0, 4).join(":");
}

/** Throws unless the password is right. While a client is waiting, even the right one is refused. */
export async function checkPassword(request: Request, env: Env, password: string): Promise<void> {
  const ip = clientKey(request);
  const now = Math.floor(Date.now() / 1000);
  const correct = await safeEqual(env, password, env.SITE_PASSWORD);

  const row = await env.DB.prepare("SELECT locked_until FROM login_failures WHERE ip = ?")
    .bind(ip)
    .first<{ locked_until: number }>();
  if (row && row.locked_until > now) throw tooMany(row.locked_until - now);

  if (correct) {
    if (row) await env.DB.prepare("DELETE FROM login_failures WHERE ip = ?").bind(ip).run();
    return;
  }

  const failure = await env.DB.prepare(
    `INSERT INTO login_failures (ip, count, locked_until, last_at) VALUES (?1, 1, 0, ?2)
     ON CONFLICT (ip) DO UPDATE SET
       count = CASE WHEN last_at < ?2 - ${FORGET_AFTER_SECONDS} THEN 1 ELSE count + 1 END,
       last_at = ?2
     RETURNING count`,
  )
    .bind(ip, now)
    .first<{ count: number }>();
  const extra = (failure?.count ?? 1) - FREE_FAILURES;
  if (extra >= 0) {
    const wait = Math.min(FIRST_WAIT_SECONDS * 2 ** Math.min(extra, 10), MAX_WAIT_SECONDS);
    await env.DB.prepare("UPDATE login_failures SET locked_until = ? WHERE ip = ?").bind(now + wait, ip).run();
  }
  throw new HttpError(401, "Wrong password.");
}

function tooMany(wait: number): HttpError {
  return new HttpError(429, `Too many wrong passwords. Try again in ${wait} seconds.`, {
    "Retry-After": String(wait),
  });
}

/** Browsers use the cookie and are the reviewer; bearer tokens are the agent. */
export async function authenticate(request: Request, env: Env): Promise<Role> {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (bearer) {
    await checkPassword(request, env, bearer);
    return "agent";
  }
  if (await hasValidCookie(request, env)) {
    const origin = request.headers.get("Origin");
    if (origin && !["GET", "HEAD"].includes(request.method) && origin !== new URL(request.url).origin) {
      throw new HttpError(403, "Requests from other sites are not allowed.");
    }
    return "reviewer";
  }
  throw new HttpError(401, "Log in first.", { "WWW-Authenticate": "Bearer" });
}
