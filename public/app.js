import { agentPrompt } from "/agent-prompt.js";
import { prepare } from "/media-prep.js";
import { planningPrompt } from "/planning-prompt.js";
import { requestsFromZip } from "/zip.js";

const app = document.getElementById("app");
const STATUS = {
  requested: "Requested",
  ready: "Ready for review",
  changes_requested: "Changes requested",
  approved: "Finished",
};

// ---------- Small helpers ----------

/** Builds an element. Text is always inserted as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) element.addEventListener(key.slice(2), value);
    else if (key in element && typeof value !== "string") element[key] = value;
    else element.setAttribute(key, value === true ? "" : value);
  }
  element.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

let toastTimer;
function toast(message, isError = false) {
  const element = document.getElementById("toast");
  element.textContent = message;
  element.className = isError ? "show error" : "show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.className = ""), isError ? 7000 : 3000);
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
function ago(iso) {
  const minutes = (new Date(iso) - Date.now()) / 60_000;
  if (minutes > -1) return "just now";
  if (minutes > -60) return relative.format(Math.round(minutes), "minute");
  if (minutes > -60 * 24) return relative.format(Math.round(minutes / 60), "hour");
  if (minutes > -60 * 24 * 14) return relative.format(Math.round(minutes / 60 / 24), "day");
  return new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" });
}

/** "in 23 hours", for a moment in the future. */
function until(iso) {
  const minutes = Math.max(1, (new Date(iso) - Date.now()) / 60_000);
  return minutes < 60 ? "within the hour" : relative.format(Math.round(minutes / 60), "hour");
}

function timecode(time) {
  const tenths = Math.floor(time * 10 + 0.001);
  const pad = String(Math.floor(tenths / 10) % 60).padStart(2, "0");
  return `${Math.floor(tenths / 600)}:${pad}.${tenths % 10}`;
}

const pill = (status) => h("span", { class: `pill ${status}` }, STATUS[status]);

class LoggedOut extends Error {}

/** Marks an error that would hit every other request in a zip as well. */
const stopsImport = (error) => Object.assign(error, { stopsImport: true });

async function api(path, body) {
  const options = body && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw stopsImport(new Error("No connection. Check your internet and try again."));
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== "/api/login") throw new LoggedOut();
  if (!response.ok) {
    const error = new Error(data.error ?? `The server answered with error ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return data;
}

/** fetch() cannot report upload progress, so this uses XMLHttpRequest. */
function uploadFile(blob, onProgress = () => {}, query = "") {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", `/api/uploads${query}`);
    request.responseType = "json";
    request.setRequestHeader("Content-Type", blob.type || "application/octet-stream");
    request.upload.onprogress = (event) => onProgress(event.loaded / event.total);
    request.onerror = () => reject(stopsImport(new Error("The upload was interrupted. Try again.")));
    request.onload = () => {
      if (request.status === 201) resolve(request.response);
      else if (request.status === 401) reject(new LoggedOut());
      else {
        const error = new Error(request.response?.error ?? `Upload failed with error ${request.status}.`);
        reject([429, 507].includes(request.status) ? stopsImport(error) : error);
      }
    };
    request.send(blob);
  });
}

/** Runs a button's action: blocks double clicks and shows errors. */
async function run(button, action) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    if (error instanceof LoggedOut) showLogin();
    else toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

// ---------- "New" badges: what this device has already seen ----------

const seen = {
  all() {
    try {
      return JSON.parse(localStorage.getItem("seen")) ?? {};
    } catch {
      return {};
    }
  },
  isNew: (request) => (seen.all()[request.id] ?? "") < request.updated_at,
  mark(request) {
    try {
      localStorage.setItem("seen", JSON.stringify({ ...seen.all(), [request.id]: request.updated_at }));
    } catch {
      // Storage is blocked: badges simply stay.
    }
  },
};

// ---------- Navigation ----------

let filter = "all";
let queue = null; // Request IDs that next/previous steps through, fixed while reviewing.
let waiting = []; // IDs of all requests that are ready for review, refreshed with every review page.
let renderCount = 0;

function go(path) {
  history.pushState(null, "", path);
  render();
}
addEventListener("popstate", () => render());

document.addEventListener("click", (event) => {
  const link = event.target.closest?.("a[data-nav]");
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  go(link.getAttribute("href"));
});

async function render() {
  const current = ++renderCount;
  const isCurrent = () => current === renderCount;
  const path = location.pathname;
  const id = /^\/requests\/(\d+)$/.exec(path)?.[1];
  try {
    let page;
    if (path === "/new") {
      await api("/api/requests"); // Only to ask for the password before anything is typed.
      page = newPage();
    } else if (path === "/import") {
      await api("/api/requests");
      page = importPage();
    } else if (id) {
      const [request] = await Promise.all([api(`/api/requests/${id}`), ensureQueue(Number(id))]);
      page = reviewPage(request);
    } else {
      const { requests, storage } = await api("/api/requests");
      page = homePage(requests, storage);
    }
    if (!isCurrent()) return;
    app.replaceChildren(...page);
    scrollTo(0, 0);
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof LoggedOut) showLogin();
    else {
      app.replaceChildren(
        h("main", { class: "message" },
          h("h1", {}, "This page could not be loaded"),
          h("p", {}, error.message),
          h("a", { href: "/", "data-nav": true, class: "button" }, "Go to all requests"),
        ),
      );
    }
  }
}

async function ensureQueue(id) {
  const { requests } = await api("/api/requests");
  waiting = requests.filter((r) => r.status === "ready").map((r) => r.id);
  if (queue?.includes(id)) return;
  queue = waiting.includes(id) ? waiting : requests.map((r) => r.id);
}

// ---------- Login ----------

function showLogin() {
  document.title = "Log in";
  const password = h("input", {
    type: "password", id: "password", name: "password", autocomplete: "current-password", required: true,
  });
  const button = h("button", { class: "button primary" }, "Log in");
  const error = h("p", { class: "form-error", role: "alert" });
  app.replaceChildren(
    h("main", { class: "login" },
      h("h1", {}, "Log in"),
      h("form", {
        onsubmit: (event) => {
          event.preventDefault();
          run(button, async () => {
            error.textContent = "";
            try {
              await api("/api/login", { password: password.value });
            } catch (failure) {
              error.textContent = failure.message;
              password.select();
              return;
            }
            await render();
          });
        },
      },
        h("label", { for: "password" }, "Password"),
        password, error, button,
      ),
    ),
  );
  password.focus();
}

// ---------- Home ----------

function homePage(requests, storage) {
  const ready = requests.filter((r) => r.status === "ready");
  document.title = ready.length ? `(${ready.length}) Requests` : "Requests";

  const list = h("ul", { class: "list" });
  const chips = h("div", { class: "chips", role: "group", "aria-label": "Filter by status" });
  const shown = () => requests.filter((r) => filter === "all" || r.status === filter);

  const drawList = () => {
    chips.replaceChildren(
      ...["all", ...Object.keys(STATUS)].map((key) => {
        const count = key === "all" ? requests.length : requests.filter((r) => r.status === key).length;
        return h("button", {
          class: "chip",
          "aria-pressed": String(filter === key),
          onclick: () => {
            filter = key;
            drawList();
          },
        }, key === "all" ? "All" : STATUS[key], h("span", { class: "count" }, String(count)));
      }),
    );
    const rows = shown().map((r) =>
      h("li", {},
        h("a", {
          href: `/requests/${r.id}`, "data-nav": true, class: "row",
          onclick: () => (queue = shown().map((item) => item.id)),
        },
          h("span", { class: "thumb" }, r.cover && h("img", { src: `/media/${r.cover}`, alt: "", loading: "lazy" })),
          h("span", { class: "row-text" },
            h("span", { class: "row-title" }, seen.isNew(r) && h("span", { class: "badge" }, "New"), r.title),
            h("span", { class: "muted" }, `${r.last_event}, ${ago(r.updated_at)}`),
          ),
          pill(r.status),
        ),
      ),
    );
    list.replaceChildren(
      ...(rows.length
        ? rows
        : [h("li", { class: "empty" }, requests.length
            ? "No requests with this status."
            : "No requests yet. Create the first one.")]),
    );
  };
  drawList();

  const start = () => {
    queue = ready.map((r) => r.id);
    go(`/requests/${queue[0]}`);
  };
  const copy = () => copyPrompt(agentPrompt(location.origin), "Agent prompt copied. It does not contain the password.");
  const logout = async (event) => {
    await run(event.currentTarget, () => api("/api/logout", {}));
    showLogin();
  };

  return [
    h("header", { class: "bar home-bar" },
      h("button", { class: "button quiet", onclick: logout }, "Log out"),
    ),
    h("main", { class: "home" },
      h("section", { class: "summary" },
        h("h1", {}, ready.length
          ? `${ready.length} ${ready.length === 1 ? "result is" : "results are"} waiting for your review`
          : "Nothing is waiting for your review"),
        h("div", { class: "actions" },
          ready.length > 0 && h("button", { class: "button primary", onclick: start }, "Start reviewing"),
          h("a", { href: "/new", "data-nav": true, class: ready.length ? "button" : "button primary" }, "New request"),
          h("a", { href: "/import", "data-nav": true, class: "button" }, "Import zip"),
          h("button", { class: "button", onclick: copy }, "Copy agent prompt"),
        ),
      ),
      chips,
      list,
      h("p", { class: "muted storage" },
        `Storage: ${(storage.used / 1e9).toFixed(2)} of ${storage.limit / 1e9} GB used`),
    ),
  ];
}

async function copyPrompt(prompt, message) {
  try {
    await navigator.clipboard.writeText(prompt);
    toast(message);
  } catch {
    showPrompt(prompt);
  }
}

/** Fallback for browsers that block copying. */
function showPrompt(prompt) {
  const area = h("textarea", { readOnly: true, rows: 14, "aria-label": "Agent prompt" });
  area.value = prompt;
  const dialog = h("dialog", { onclose: () => dialog.remove() },
    h("h2", {}, "Copy this prompt"),
    area,
    h("button", { class: "button", onclick: () => dialog.close() }, "Close"),
  );
  document.body.append(dialog);
  dialog.showModal();
  area.select();
}

// ---------- New request ----------

/**
 * Uploads a prepared file with its stills and returns the reference for the API.
 * Finished uploads are remembered on the item, so trying again after a failure continues where it stopped.
 */
async function uploadReference(item, setStatus) {
  const percent = (part) => setStatus(`Uploading ${Math.round(part * 100)}%`);
  percent(0);
  item.uploadedId ??= (await uploadFile(item.prepared.blob, percent)).id;
  const { stills } = item.prepared;
  if (stills.length && !item.uploadedStills) {
    // Sent as one file, which saves storage writes.
    setStatus("Uploading still frames…");
    const joined = new Blob(stills.map((still) => still.blob));
    const { ids } = await uploadFile(joined, undefined, `?parts=${stills.map((still) => still.blob.size)}`);
    item.uploadedStills = ids.map((id, i) => ({ id, time: stills[i].time }));
  }
  setStatus("Uploaded");
  return { id: item.uploadedId, ...(item.uploadedStills && { stills: item.uploadedStills }) };
}

/** Resolves to true only if the user chooses to go on without a reference. */
function confirmNoReference(question = "Create this request without a reference?") {
  return new Promise((resolve) => {
    const dialog = h("dialog", {
      "aria-labelledby": "confirm-title",
      onclose: () => {
        dialog.remove();
        resolve(dialog.returnValue === "yes");
      },
    },
      h("h2", { id: "confirm-title" }, question),
      h("p", {}, "The agent will only have your title and notes to work from."),
      h("div", { class: "actions" },
        h("button", { type: "button", class: "button primary", onclick: () => dialog.close() }, "Go back and add one"),
        h("button", { type: "button", class: "button", onclick: () => dialog.close("yes") }, "Create without reference"),
      ),
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}

function newPage() {
  document.title = "New request";
  let items = []; // { file, preview, status, ready: Promise, prepared, uploadedId, uploadedStills }

  const title = h("input", { id: "title", maxLength: 200, required: true, autocomplete: "off" });
  const notes = h("textarea", { id: "notes", rows: 7, maxLength: 10000 });
  const picker = h("input", {
    type: "file", id: "files", multiple: true, accept: "video/mp4,video/quicktime,image/webp,image/jpeg,image/png",
    onchange: () => {
      add(picker.files);
      picker.value = "";
    },
  });
  const files = h("ul", { class: "files" });
  const button = h("button", { class: "button primary" }, "Create request");

  const setStatus = (item, message, isError = false) => {
    item.status.textContent = message;
    item.status.classList.toggle("form-error", isError);
  };

  function add(fileList) {
    for (const file of fileList) {
      if (items.length >= 10) {
        toast("A request can have at most 10 references.", true);
        break;
      }
      const url = URL.createObjectURL(file);
      const isVideo = file.type.startsWith("video/");
      const item = { file, status: h("span", { class: "muted" }) };
      item.row = h("li", {},
        h("span", { class: "thumb" }, isVideo
          ? h("video", { src: `${url}#t=0.1`, muted: true, playsInline: true, preload: "metadata" })
          : h("img", { src: url, alt: "" })),
        h("span", { class: "row-text" }, h("span", { class: "file-name" }, file.name), item.status),
        h("button", {
          type: "button", class: "button quiet", "aria-label": `Remove ${file.name}`,
          onclick: () => {
            items = items.filter((other) => other !== item);
            item.row.remove();
            URL.revokeObjectURL(url);
          },
        }, "Remove"),
      );
      setStatus(item, isVideo ? "Preparing video…" : "Shrinking photo…");
      const progress = (part) => setStatus(item, `Compressing video ${Math.round(part * 100)}%`);
      item.ready = prepare(file, progress).then(
        (prepared) => {
          item.prepared = prepared;
          const size = `${(prepared.blob.size / 1024 / 1024).toFixed(1)} MB`;
          setStatus(item, prepared.stills.length ? `${size}, ${prepared.stills.length} still frames` : size);
        },
        (error) => setStatus(item, error.message, true),
      );
      items.push(item);
      files.append(item.row);
    }
  }

  const submit = (event) => {
    event.preventDefault();
    run(button, async () => {
      if (!items.length && !(await confirmNoReference())) return;
      const chosen = [...items];
      form.inert = true;
      try {
        await Promise.all(chosen.map((item) => item.ready));
        if (chosen.some((item) => !item.prepared)) throw new Error("Remove the files that cannot be used first.");
        const references = [];
        for (const item of chosen) references.push(await uploadReference(item, (message) => setStatus(item, message)));
        const created = await api("/api/requests", { title: title.value, notes: notes.value, references });
        seen.mark(created);
        queue = null;
        toast("Request created");
        go("/");
      } finally {
        form.inert = false;
      }
    });
  };

  const drop = h("label", {
    for: "files", class: "drop",
    ondragover: (event) => {
      event.preventDefault();
      drop.classList.add("over");
    },
    ondragleave: () => drop.classList.remove("over"),
    ondrop: (event) => {
      event.preventDefault();
      drop.classList.remove("over");
      add(event.dataTransfer.files);
    },
  },
    h("strong", {}, "Add videos or photos"),
    h("span", { class: "muted" }, "MP4, MOV, WebP, JPG or PNG. Large files are made smaller for you."),
  );

  const form = h("form", { class: "new-form", onsubmit: submit },
    h("label", { for: "title" }, "Title"), title,
    h("label", { for: "notes" }, "Notes"), notes,
    h("span", { class: "label" }, "References"),
    picker, drop, files, button,
  );
  return [
    h("header", { class: "bar" }, h("a", { href: "/", "data-nav": true, class: "button quiet" }, "All requests")),
    h("main", { class: "narrow" }, h("h1", {}, "New request"), form),
  ];
}

// ---------- Import a zip with many requests ----------

function importPage() {
  document.title = "Import zip";
  let rows = []; // { request, items, status, element, done }
  let working = false;

  const list = h("ul", { class: "list imports" });
  const summary = h("p", { role: "status" });
  const button = h("button", { type: "button", class: "button primary", onclick: () => run(button, createAll) });
  const picker = h("input", {
    type: "file", id: "files", accept: ".zip,application/zip",
    onchange: () => {
      open(picker.files[0]);
      picker.value = "";
    },
  });
  const drop = h("label", {
    for: "files", class: "drop",
    ondragover: (event) => {
      event.preventDefault();
      drop.classList.add("over");
    },
    ondragleave: () => drop.classList.remove("over"),
    ondrop: (event) => {
      event.preventDefault();
      drop.classList.remove("over");
      open(event.dataTransfer.files[0]);
    },
  },
    h("strong", {}, "Choose a zip file"),
    h("span", { class: "muted" }, "You can check everything before it is created."),
  );

  const remaining = () => rows.filter((row) => !row.done);
  const draw = () => {
    const left = remaining().length;
    const done = rows.length - left;
    list.hidden = summary.hidden = !rows.length;
    button.hidden = !left;
    button.textContent = `Create ${left} ${left === 1 ? "request" : "requests"}`;
    summary.textContent = done ? `${done} of ${rows.length} created` : `${rows.length} found in the zip`;
  };
  const setStatus = (row, message, isError = false) => {
    row.status.textContent = message;
    row.status.classList.toggle("form-error", isError);
  };

  async function open(file) {
    if (!file || working) return;
    try {
      const requests = await requestsFromZip(file);
      rows = requests.map((request) => {
        const row = { request, items: [], done: false, status: h("span", { class: "muted" }) };
        const count = request.files.length;
        setStatus(row, count ? `${count} ${count === 1 ? "reference" : "references"}` : "No reference");
        row.element = h("li", {},
          h("span", { class: "row-text" },
            h("span", { class: "row-title" }, request.title),
            request.notes ? h("span", { class: "import-notes" }, request.notes) : h("span", { class: "muted" }, "No notes"),
            request.warnings.map((warning) => h("span", { class: "form-error" }, warning)),
            row.status,
          ),
          h("button", {
            type: "button", class: "button quiet", "aria-label": `Leave out ${request.title}`,
            onclick: () => {
              if (working) return;
              rows = rows.filter((other) => other !== row);
              row.element.remove();
              draw();
            },
          }, "Leave out"),
        );
        return row;
      });
      list.replaceChildren(...rows.map((row) => row.element));
      draw();
    } catch (error) {
      toast(error.message, true);
    }
  }

  async function createOne(row) {
    const references = [];
    for (const [index, file] of row.request.files.entries()) {
      const label = `File ${index + 1} of ${row.request.files.length}: `;
      const item = (row.items[index] ??= {});
      if (!item.prepared) {
        setStatus(row, `${label}preparing…`);
        const progress = (part) => setStatus(row, `${label}compressing video ${Math.round(part * 100)}%`);
        item.prepared = await prepare(await file.load(), progress);
      }
      references.push(await uploadReference(item, (message) => setStatus(row, label + message.toLowerCase())));
    }
    const { title, notes } = row.request;
    seen.mark(await api("/api/requests", { title, notes, references }));
    row.done = true;
    row.items = []; // Frees the memory.
    row.element.classList.add("done");
    setStatus(row, "Created");
  }

  async function createAll() {
    const empty = remaining().filter((row) => !row.request.files.length).length;
    const question = `Create ${empty} of these requests without a reference?`;
    if (empty && !(await confirmNoReference(question))) return;
    working = drop.inert = true;
    list.classList.add("working");
    let failed = 0;
    try {
      // In order, so the agent works through them in the same order.
      for (const row of remaining()) {
        try {
          await createOne(row);
        } catch (error) {
          setStatus(row, error.message, true);
          // Logged out, a site limit or no connection: the others would fail as well.
          if (error instanceof LoggedOut || error.stopsImport) throw error;
          failed++;
        }
        draw();
      }
    } finally {
      working = drop.inert = false;
      list.classList.remove("working");
      queue = null;
    }
    if (failed) toast(`${failed} could not be created. See the list for the reason.`, true);
    else if (list.isConnected) {
      toast("All requests created");
      go("/");
    }
  }

  // Warns before closing the tab halfway.
  const warn = (event) => {
    if (!list.isConnected) removeEventListener("beforeunload", warn);
    else if (working) event.preventDefault();
  };
  addEventListener("beforeunload", warn);

  draw();
  return [
    h("header", { class: "bar" }, h("a", { href: "/", "data-nav": true, class: "button quiet" }, "All requests")),
    h("main", { class: "narrow" },
      h("h1", {}, "Import many requests from a zip"),
      h("div", { class: "help" },
        h("p", {}, "Make one folder per request, then zip them together:"),
        h("ul", {},
          h("li", {}, "The folder name becomes the title."),
          h("li", {}, "A text file in the folder, such as notes.txt, becomes the notes."),
          h("li", {}, "Videos and photos in the folder become the references, up to 10."),
        ),
        h("p", {}, "A video or photo outside any folder becomes its own request. Its file name is the title."),
        h("a", { href: "/example.zip", download: "example.zip" }, "Download an example zip"),
        h("p", {}, "Planning with an AI agent? Give it this prompt and it will write the zip for you."),
        h("button", {
          type: "button", class: "button",
          onclick: () => copyPrompt(planningPrompt, "Planning prompt copied"),
        }, "Copy planning prompt"),
      ),
      picker, drop, summary, list, button,
    ),
  ];
}

// ---------- Review ----------

const drafts = new Map(); // Unsent comment text per request, kept while moving around.

// Small videos are loaded once and completely, so playing, looping and seeking cost no further storage reads.
const LOAD_WHOLE = 15 * 1024 * 1024;
const loadedVideos = new Map();
function videoUrl(file) {
  const direct = `/media/${file.id}`;
  if (file.size > LOAD_WHOLE) return Promise.resolve(direct);
  const url = loadedVideos.get(file.id) ?? fetch(direct)
    .then((response) => (response.ok ? response.blob() : Promise.reject(response.status)))
    .then((blob) => URL.createObjectURL(blob))
    .catch(() => {
      loadedVideos.delete(file.id);
      return direct;
    });
  // Keeps the most recently used ones and frees the memory of the others.
  loadedVideos.delete(file.id);
  loadedVideos.set(file.id, url);
  if (loadedVideos.size > 8) {
    const [oldest, old] = loadedVideos.entries().next().value;
    loadedVideos.delete(oldest);
    old.then((address) => address.startsWith("blob:") && URL.revokeObjectURL(address));
  }
  return url;
}

/** Shows one file large, with small buttons to switch when there are several. */
function viewer(files, label) {
  const stage = h("div", { class: "stage" });
  const strip = h("div", { class: "strip" });
  let video = null;

  const show = (index) => {
    const file = files[index];
    video = null;
    if (file.kind === "video") {
      video = h("video", {
        poster: file.stills?.length ? `/media/${file.stills[0].id}` : null, controls: true, playsInline: true, loop: true, preload: "metadata",
        "aria-label": `${label} video ${index + 1}`,
      });
      stage.replaceChildren(video);
      const element = video;
      // The tiny offset makes phones show the first frame instead of a blank box.
      videoUrl(file).then((url) => (element.src = `${url}#t=0.01`));
      stage.dispatchEvent(new CustomEvent("video", { detail: video }));
    } else {
      stage.replaceChildren(
        h("a", { href: `/media/${file.id}`, target: "_blank", title: "Open full size" },
          h("img", { src: `/media/${file.id}`, alt: `${label} photo ${index + 1}` })),
      );
      stage.dispatchEvent(new CustomEvent("video", { detail: null }));
    }
    strip.replaceChildren(
      ...files.map((other, i) =>
        h("button", {
          type: "button", "aria-pressed": String(i === index),
          "aria-label": `${label} ${other.kind} ${i + 1}`, onclick: () => show(i),
        },
          other.kind === "photo"
            ? h("img", { src: `/media/${other.id}`, alt: "", loading: "lazy" })
            : other.stills?.length
              ? h("img", { src: `/media/${other.stills[0].id}`, alt: "", loading: "lazy" })
              : null,
          other.kind === "video" && h("span", { class: "play", "aria-hidden": "true" }, "▶"),
        ),
      ),
    );
    strip.hidden = files.length < 2;
    view.file = file;
  };
  const view = {
    stage, strip, show, file: null,
    get video() {
      return video;
    },
  };
  return view;
}

function reviewPage(initial) {
  let request = initial;
  let shownVersion = request.versions.at(-1)?.number;
  document.title = request.title;
  seen.mark(request);

  const root = h("main", { class: "review" });
  const top = h("header", { class: "bar review-bar" });

  // Reference
  const reference = request.references.length ? viewer(request.references, "Reference") : null;
  reference?.show(0);
  const referencePane = h("section", { class: "pane reference-pane" },
    h("div", { class: "pane-head" }, h("h2", {}, "Reference")),
    reference ? [reference.stage, reference.strip] : h("div", { class: "stage waiting" },
      request.files_deleted_at ? "Files were deleted after approval." : "No reference was added."),
    request.notes && h("p", { class: "note" }, request.notes),
  );

  const versionPane = h("section", { class: "pane version-pane" });
  let result = null;

  // Comment box: created once so that text and focus survive redraws.
  const text = h("textarea", {
    id: "comment", rows: 3, maxLength: 5000,
    oninput: () => drafts.set(request.id, text.value),
    onfocus: () => result?.video?.pause(),
  });
  text.value = drafts.get(request.id) ?? "";
  const pin = h("input", { type: "checkbox", id: "pin" });
  const pinTime = h("span", { class: "timecode" }, "0:00.0");
  const pinLabel = h("label", { class: "pin", for: "pin" }, pin, "Pin to ", pinTime);
  const send = h("button", { type: "button", class: "button" }, "Comment");
  const commentLabel = h("label", { for: "comment" });
  const comments = h("div", { class: "comments" });
  const decisions = h("div", { class: "decisions" });
  const composer = h("div", { class: "composer" },
    commentLabel, text, h("div", { class: "composer-row" }, pinLabel, send));
  const side = h("section", { class: "side" }, h("h2", {}, "Comments"), comments, composer, decisions);

  const trackVideo = (video) => {
    pinLabel.hidden = !video;
    pin.checked = false;
    if (!video) return;
    const update = () => (pinTime.textContent = timecode(video.currentTime));
    for (const name of ["timeupdate", "seeking", "loadedmetadata"]) video.addEventListener(name, update);
    update();
  };

  const draft = () => ({
    text: text.value,
    ...(pin.checked && result?.video && { time: result.video.currentTime, media_id: result.file.id }),
  });
  const clearDraft = () => {
    text.value = "";
    pin.checked = false;
    drafts.delete(request.id);
  };
  const update = (next) => {
    request = next;
    seen.mark(request);
    draw();
  };

  function showVersion(number, mediaId) {
    shownVersion = number;
    const version = request.versions.find((v) => v.number === number);
    const tabs = h("div", { class: "tabs", role: "group", "aria-label": "Versions" },
      request.versions.map((v) =>
        h("button", {
          type: "button", "aria-pressed": String(v.number === number),
          onclick: () => {
            showVersion(v.number);
            drawSide();
          },
        }, `v${v.number}`),
      ),
    );
    if (!version) {
      result = null;
      trackVideo(null);
      versionPane.replaceChildren(
        h("div", { class: "pane-head" }, h("h2", {}, "Result")),
        h("div", { class: "stage waiting" }, "No version yet. It appears here once the agent uploads one."),
      );
      return;
    }
    if (!version.media.length) {
      result = null;
      trackVideo(null);
      versionPane.replaceChildren(
        h("div", { class: "pane-head" }, h("h2", {}, "Result"), tabs),
        h("div", { class: "stage waiting" }, "Files were deleted after approval."),
        h("p", { class: "note" }, version.note, h("span", { class: "muted" }, ` ${ago(version.created_at)}`)),
      );
      return;
    }
    result = viewer(version.media, `Version ${number}`);
    result.stage.addEventListener("video", (event) => trackVideo(event.detail));
    result.show(Math.max(0, version.media.findIndex((m) => m.id === mediaId)));
    versionPane.replaceChildren(
      h("div", { class: "pane-head" }, h("h2", {}, "Result"), tabs),
      result.stage, result.strip,
      h("p", { class: "note" }, version.note, h("span", { class: "muted" }, ` ${ago(version.created_at)}`)),
    );
  }

  function jumpTo(comment) {
    if (shownVersion !== comment.version || result?.file.id !== comment.media_id) {
      showVersion(comment.version, comment.media_id);
      drawSide();
    }
    const { video } = result;
    const seek = () => {
      video.pause();
      video.currentTime = comment.time;
    };
    if (video.readyState >= 1) seek();
    else video.addEventListener("loadedmetadata", seek, { once: true });
    video.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function drawSide() {
    const latest = request.versions.at(-1)?.number;
    const groups = request.versions
      .map((v) => ({ version: v.number, items: request.comments.filter((c) => c.version === v.number) }))
      .filter((group) => group.items.length);
    comments.replaceChildren(
      ...(groups.length
        ? groups.map((group) =>
            h("div", { class: "comment-group" },
              h("h3", {}, `On v${group.version}`),
              group.items.map((c) =>
                h("article", { class: `comment ${c.author}` },
                  h("p", { class: "comment-meta" },
                    h("strong", {}, c.author === "agent" ? "Agent" : "Reviewer"),
                    h("span", { class: "muted" }, ago(c.created_at)),
                    c.time !== null && !c.media_id && h("span", { class: "timecode muted" }, timecode(c.time)),
                    c.time !== null && c.media_id && h("button", {
                      type: "button", class: "timecode link",
                      "aria-label": `Go to ${timecode(c.time)} in version ${c.version}`,
                      onclick: () => jumpTo(c),
                    }, timecode(c.time)),
                  ),
                  h("p", { class: "comment-text" }, c.text),
                ),
              ),
            ),
          )
        : [h("p", { class: "muted" }, latest ? "No comments yet." : "You can comment once there is a version.")]),
    );

    composer.hidden = !latest;
    commentLabel.textContent = `Comment on v${shownVersion}`;

    const act = (action, message) => (event) =>
      run(event.currentTarget, async () => {
        const body = { action, version: latest };
        const hasDraft = text.value.trim() !== "";
        if (hasDraft && action !== "reopen") body.comment = draft();
        const next = await api(`/api/requests/${request.id}/status`, body).catch(async (error) => {
          if (error.status === 409) await render(); // Something changed meanwhile: show the current state.
          throw error;
        });
        if (body.comment) clearDraft();
        update(next);
        toast(message);
      });
    const isLatest = shownVersion === latest;
    // Once there is nothing to decide here, the next request is the main thing to do.
    const review = nextReview();
    const following = review ?? queue[queue.indexOf(request.id) + 1];
    const nextOnly = following !== undefined && request.status !== "ready"
      ? [h("a", { class: "button primary", href: `/requests/${following}`, "data-nav": true },
          review ? "Next review" : "Next request")]
      : [];
    if (!latest) decisions.replaceChildren(...nextOnly);
    else if (request.status === "approved") {
      decisions.replaceChildren(...[
        h("p", { class: "muted" }, request.files_deleted_at
          ? "Finished. The videos and photos were deleted to save space. The notes and comments are kept."
          : request.files_delete_at
            ? `Finished and locked. Its videos and photos will be deleted ${until(request.files_delete_at)}. Reopen it to keep them.`
            : "Finished and locked. Reopen it to allow new versions."),
        !request.files_deleted_at &&
          h("button", { class: "button", onclick: act("reopen", "Reopened, ready for review") }, "Reopen"),
        ...nextOnly,
      ].filter(Boolean));
    } else if (!isLatest) {
      decisions.replaceChildren(
        h("p", { class: "muted" }, `You are looking at an old version. Switch to v${latest} to decide.`),
        h("button", {
          class: "button",
          onclick: () => {
            showVersion(latest);
            drawSide();
          },
        }, `Show v${latest}`),
      );
    } else {
      decisions.replaceChildren(
        ...(request.status === "ready"
          ? [h("button", { class: "button changes", onclick: act("request_changes", "Changes requested") },
              "Request changes")]
          : [h("p", { class: "muted" }, "Waiting for the agent's next version.")]),
        h("button", { class: "button approve", onclick: act("approve", "Approved") }, `Approve v${latest}`),
        ...nextOnly,
      );
    }
  }

  /** The next request in the queue that waits for review, or else any other one that does. */
  function nextReview() {
    const others = waiting.filter((id) => id !== request.id);
    return queue.slice(queue.indexOf(request.id) + 1).find((id) => others.includes(id)) ?? others[0];
  }

  function drawTop() {
    const review = nextReview();
    const index = queue.indexOf(request.id);
    const step = (offset, label) => {
      const target = queue[index + offset];
      return target === undefined
        ? h("button", { class: "button", disabled: true, title: "No more requests in this direction" }, label)
        : h("a", { class: "button", href: `/requests/${target}`, "data-nav": true, rel: offset > 0 ? "next" : "prev" }, label);
    };
    top.replaceChildren(
      h("a", { href: "/", "data-nav": true, class: "button quiet" }, "All requests"),
      h("span", { class: "position" }, `${index + 1} of ${queue.length}`),
      h("nav", { class: "steps", "aria-label": "Requests" }, 
        step(-1, "Previous"),
        step(1, "Next request"),
        review === undefined
          ? h("button", { class: "button", disabled: true, title: "Nothing else is waiting for review" }, "Next review")
          : h("a", { class: "button", href: `/requests/${review}`, "data-nav": true }, "Next review"),
      ),
    );
    heading.replaceChildren(h("h1", {}, request.title), pill(request.status));
  }

  send.addEventListener("click", () =>
    run(send, async () => {
      if (!text.value.trim()) return text.focus();
      const next = await api(`/api/requests/${request.id}/comments`, { ...draft(), version: shownVersion });
      clearDraft();
      update(next);
      toast("Comment saved");
    }),
  );

  // Redraws everything except the media, so a playing video is not interrupted.
  const heading = h("div", { class: "review-title" });
  function draw() {
    if (request.versions.length && !request.versions.some((v) => v.number === shownVersion)) {
      showVersion(request.versions.at(-1).number);
    }
    drawTop();
    drawSide();
  }
  showVersion(shownVersion);
  draw();
  root.append(heading, h("div", { class: "panes" }, referencePane, versionPane, side));
  return [top, root];
}

// Left and right arrow keys step through requests, unless they are needed for typing or for a video.
document.addEventListener("keydown", (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target.closest?.("input, textarea, video, dialog")) return;
  const rel = { ArrowRight: "next", ArrowLeft: "prev" }[event.key];
  if (rel) document.querySelector(`.steps a[rel="${rel}"]`)?.click();
});

// Refresh the home page when coming back to the tab.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && location.pathname === "/" && document.querySelector(".home")) render();
});

render();
