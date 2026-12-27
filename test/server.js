// Starts the real Worker with throwaway local storage, so tests never touch your own local data.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const PASSWORD = "test-password-only";
const cwd = join(import.meta.dirname, "..");
const wrangler = join(cwd, "node_modules/.bin/wrangler");

const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

export async function startServer(...extraArgs) {
  const dir = mkdtempSync(join(tmpdir(), "asset-review-test-"));
  const envFile = join(dir, "vars");
  writeFileSync(envFile, `SITE_PASSWORD="${PASSWORD}"\n`);
  const state = ["--persist-to", join(dir, "state")];
  execFileSync(wrangler, ["d1", "migrations", "apply", "DB", "--local", ...state], { cwd, stdio: "pipe" });

  const [port, inspector] = [await freePort(), await freePort()];
  const args = ["dev", "--port", port, "--inspector-port", inspector, "--env-file", envFile, ...state, ...extraArgs];
  const child = spawn(wrangler, args.map(String), { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  child.stdout.on("data", (data) => (log += data));
  child.stderr.on("data", (data) => (log += data));

  const url = `http://localhost:${port}`;
  const stop = async () => {
    const exited = child.exitCode === null && new Promise((resolve) => child.once("exit", resolve));
    if (exited) process.kill(-child.pid, "SIGTERM");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  };
  for (let i = 0; ; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) break;
    if (i > 150 || child.exitCode !== null) {
      await stop();
      throw new Error(`The server did not start:\n${log}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  /** Makes a file with ffmpeg and returns its bytes. */
  const ffmpeg = (name, ...options) => {
    const file = join(dir, name);
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24:duration=2", ...options, file]);
    return readFileSync(file);
  };
  return { url, stop, ffmpeg };
}

/** A small client. `auth` is the headers that identify the caller. */
export function client(url, auth = {}) {
  const send = async (method, path, body, headers = {}) => {
    const raw = body instanceof Uint8Array;
    const response = await fetch(url + path, {
      method,
      headers: { ...auth, ...(body && !raw && { "Content-Type": "application/json" }), ...headers },
      body: raw || !body ? body : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, headers: response.headers, data };
  };
  return {
    get: (path) => send("GET", path),
    post: (path, body = {}, headers) => send("POST", path, body, headers),
    upload: (bytes, type = "application/octet-stream") => send("POST", "/api/uploads", bytes, { "Content-Type": type }),
  };
}
