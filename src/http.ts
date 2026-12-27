export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
}

export type Body = Record<string, unknown>;

const MAX_JSON_BYTES = 100_000;

export async function readJson(request: Request): Promise<Body> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_JSON_BYTES) {
    throw new HttpError(413, "JSON body is too large.");
  }
  let data: unknown;
  try {
    data = await request.json();
  } catch {
    throw new HttpError(400, "The body must be valid JSON.");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new HttpError(400, "The body must be a JSON object.");
  }
  return data as Body;
}

export function text(body: Body, name: string, max: number, required = false): string {
  const value = body[name] ?? "";
  if (typeof value !== "string") throw new HttpError(400, `"${name}" must be text.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `"${name}" is required.`);
  if (trimmed.length > max) throw new HttpError(400, `"${name}" can be at most ${max} characters.`);
  return trimmed;
}

export function seconds(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 86_400) {
    throw new HttpError(400, `"${name}" must be a number of seconds.`);
  }
  return Math.round(value * 100) / 100;
}
