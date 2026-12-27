// Reads a zip in the browser and turns it into a list of requests. Files are unpacked one at a time.

const MB = 1024 * 1024;
const TYPES = { mp4: "video/mp4", mov: "video/quicktime", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" };
const MAX_REQUESTS = 200;
const MAX_FILES = 10;
const MAX_NOTES = 10_000;
const MAX_FILE = 50 * MB;

const damaged = () => new Error("This zip file is damaged or not a zip.");
const extension = (name) => (/\.([^.]+)$/.exec(name)?.[1] ?? "").toLowerCase();
const byName = new Intl.Collator("en", { numeric: true }).compare;

/** Lists the files in a zip as { path, size, read() }. Only the index is loaded here. */
export async function readZip(zip) {
  const view = async (start, end) => new DataView(await zip.slice(start, end).arrayBuffer());

  // The index position is in a record at the very end, before an optional comment.
  const tailStart = Math.max(0, zip.size - 65_557);
  const tail = await view(tailStart, zip.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw damaged();
  const count = tail.getUint16(end + 10, true);
  const indexSize = tail.getUint32(end + 12, true);
  const indexStart = tail.getUint32(end + 16, true);
  if (count === 0xffff || indexStart === 0xffffffff) throw new Error("This zip is too large. Split it into smaller ones.");
  if (indexStart + indexSize > zip.size) throw damaged();

  const index = await view(indexStart, indexStart + indexSize);
  const files = [];
  for (let i = 0, at = 0; i < count; i++) {
    if (at + 46 > index.byteLength || index.getUint32(at, true) !== 0x02014b50) throw damaged();
    const flags = index.getUint16(at + 8, true);
    const method = index.getUint16(at + 10, true);
    const packed = index.getUint32(at + 20, true);
    const size = index.getUint32(at + 24, true);
    const nameLength = index.getUint16(at + 28, true);
    const header = index.getUint32(at + 42, true);
    if (at + 46 + nameLength > index.byteLength) throw damaged();
    const path = new TextDecoder().decode(new Uint8Array(index.buffer, at + 46, nameLength)).replaceAll("\\", "/");
    at += 46 + nameLength + index.getUint16(at + 30, true) + index.getUint16(at + 32, true);
    if (path.endsWith("/")) continue;

    const read = async () => {
      if (flags & 1) throw new Error("the zip is password protected");
      if (method !== 0 && method !== 8) throw new Error("the zip uses an unusual compression; use normal zip");
      const local = await view(header, header + 30);
      if (local.byteLength < 30 || local.getUint32(0, true) !== 0x04034b50) throw damaged();
      const start = header + 30 + local.getUint16(26, true) + local.getUint16(28, true);
      const data = zip.slice(start, start + packed);
      const stream = method === 8 ? data.stream().pipeThrough(new DecompressionStream("deflate-raw")) : data.stream();
      // Stop early if the file unpacks to more than the zip claims.
      const parts = [];
      let total = 0;
      for (const reader = stream.getReader(); ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > size) throw damaged();
        parts.push(value);
      }
      if (total !== size) throw damaged();
      return new Blob(parts);
    };
    files.push({ path, size, read });
  }
  return files;
}

/**
 * Groups files into requests: { title, notes, files: [{ name, size, load() }], warnings: [] }.
 * A folder is one request. A file outside any folder is one too, and "crate.txt" holds the notes for "crate.png".
 */
export async function requestsFromZip(zip) {
  let entries = (await readZip(zip))
    .map((file) => ({ ...file, parts: file.path.split("/").filter(Boolean) }))
    .filter(({ parts }) => parts.length && !parts.some((part) => part.startsWith(".") || part === "__MACOSX"))
    .filter(({ parts }) => !["thumbs.db", "desktop.ini"].includes(parts.at(-1).toLowerCase()));

  // Zipping one folder that holds all request folders adds an extra level. Ignore it.
  const root = entries[0]?.parts[0];
  if (entries.length && entries.every(({ parts }) => parts[0] === root && parts.length > 2)) {
    entries = entries.map((entry) => ({ ...entry, parts: entry.parts.slice(1) }));
  }

  const groups = Map.groupBy(entries, ({ parts }) =>
    parts.length > 1 ? `folder:${parts[0]}` : `file:${parts[0].replace(/\.[^.]+$/, "")}`);
  if (!groups.size) throw new Error("This zip has no files in it.");
  if (groups.size > MAX_REQUESTS) throw new Error(`A zip can hold at most ${MAX_REQUESTS} requests. This one has ${groups.size}.`);

  const requests = [];
  for (const [key, group] of groups) {
    const title = key.slice(key.indexOf(":") + 1).trim();
    const request = { title: title.slice(0, 200), notes: "", files: [], warnings: [] };
    const notes = [];
    for (const entry of group.sort((a, b) => byName(a.path, b.path))) {
      const name = entry.parts.at(-1);
      const type = TYPES[extension(name)];
      if (["txt", "md"].includes(extension(name))) {
        if (entry.size > MB) request.warnings.push(`${name} is too long and was skipped.`);
        else {
          try {
            notes.push((await (await entry.read()).text()).replace(/^\uFEFF/, "").trim());
          } catch (error) {
            request.warnings.push(`${name} was skipped: ${error.message}.`);
          }
        }
      } else if (!type) request.warnings.push(`${name} was skipped. Use MP4, MOV, WebP, JPG or PNG.`);
      else if (entry.size > MAX_FILE) request.warnings.push(`${name} was skipped. It is over 50 MB.`);
      else if (request.files.length >= MAX_FILES) request.warnings.push(`${name} was skipped. The most is ${MAX_FILES} files.`);
      else {
        request.files.push({
          name,
          size: entry.size,
          load: async () => {
            try {
              return new File([await entry.read()], name, { type });
            } catch (error) {
              throw new Error(`${name}: ${error.message}`);
            }
          },
        });
      }
    }
    request.notes = notes.filter(Boolean).join("\n\n");
    if (request.notes.length > MAX_NOTES) {
      request.notes = request.notes.slice(0, MAX_NOTES);
      request.warnings.push(`The notes were cut to ${MAX_NOTES} characters.`);
    }
    requests.push(request);
  }
  return requests.sort((a, b) => byName(a.title, b.title));
}
