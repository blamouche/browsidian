const treeEl = document.getElementById("tree");
const searchEl = document.getElementById("search");
const editorEl = document.getElementById("editor");
const previewEl = document.getElementById("preview");
const saveBtn = document.getElementById("saveBtn");
const editBtn = document.getElementById("editBtn");
const statusEl = document.getElementById("status");
const appEl = document.getElementById("app");
const filesBtn = document.getElementById("filesBtn");
const currentNameEl = document.getElementById("currentName");
const currentPathEl = document.getElementById("currentPath");
const dirtyEl = document.getElementById("dirty");
const vaultNameEl = document.getElementById("vaultName");
const newFileBtn = document.getElementById("newFileBtn");
const newFolderBtn = document.getElementById("newFolderBtn");
const selectVaultBtn = document.getElementById("selectVaultBtn");
const useServerBtn = document.getElementById("useServerBtn");
const createActionsEl = document.getElementById("createActions");
const appVersionEl = document.getElementById("appVersion");
const themeToggleEl = document.getElementById("themeToggle");
const contextMenuEl = document.getElementById("contextMenu");
const contextDeleteFileEl = document.getElementById("contextDeleteFile");
const contextRenameEl = document.getElementById("contextRename");
const contextMoveEl = document.getElementById("contextMove");
const contextDeleteFolderEl = document.getElementById("contextDeleteFolder");

const promptDialog = document.getElementById("promptDialog");
const promptTitle = document.getElementById("promptTitle");
const promptLabel = document.getElementById("promptLabel");
const promptInput = document.getElementById("promptInput");
const promptHelp = document.getElementById("promptHelp");

const moveDialog = document.getElementById("moveDialog");
const moveTitle = document.getElementById("moveTitle");
const moveBreadcrumb = document.getElementById("moveBreadcrumb");
const moveInput = document.getElementById("moveInput");
const moveList = document.getElementById("moveList");

const vaultDialog = document.getElementById("vaultDialog");
const vaultChooseBtn = document.getElementById("vaultChooseBtn");
const vaultDemoBtn = document.getElementById("vaultDemoBtn");
const vaultDropboxBtn = document.getElementById("vaultDropboxBtn");

const dropboxPathDialog = document.getElementById("dropboxPathDialog");
const dropboxPathBreadcrumb = document.getElementById("dropboxPathBreadcrumb");
const dropboxPathInput = document.getElementById("dropboxPathInput");
const dropboxPathHelp = document.getElementById("dropboxPathHelp");
const dropboxPathList = document.getElementById("dropboxPathList");
const dropboxPathUpBtn = document.getElementById("dropboxPathUpBtn");
const dropboxPathNewBtn = document.getElementById("dropboxPathNewBtn");
const dropboxPathSelectBtn = document.getElementById("dropboxPathSelectBtn");

const state = {
  mode: "server", // "server" | "browser" | "demo" | "dropbox"
  vaultLabel: "",
  appVersion: null,
  selectedDir: null,
  rootHandle: null,
  dropbox: null, // { accessToken, refreshToken, expiresAt, accountId, rootPath }
  expandedDirs: new Set([""]),
  childrenByDir: new Map(), // dir -> entries[]
  activeFile: null,
  activeFileContent: "",
  dirty: false,
  filter: "",
  search: null, // { query, results, total, contents, indexing, loading, error }
  autosaveTimer: null,
  draggingPath: null,
  fileIndex: null,
  fileIndexPromise: null
};

const IGNORED_DIRS = new Set([".obsidian", ".git", "node_modules", ".trash", ".DS_Store"]);
const AUTOSAVE_DELAY_MS = 1200;

function setStatus(msg) {
  statusEl.textContent = msg;
}

const dropboxAuthStore = (() => {
  const KEY = "dropboxAuthV1";

  function get() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function set(auth) {
    try {
      localStorage.setItem(KEY, JSON.stringify(auth));
    } catch {}
  }

  function clear() {
    try {
      localStorage.removeItem(KEY);
    } catch {}
  }

  return { get, set, clear };
})();

function normalizeDropboxRootPath(input) {
  const s = (input ?? "").toString().trim();
  if (!s || s === "/") return "";
  const cleaned = s.replaceAll("\\", "/").replaceAll(/\/+$/g, "");
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function dropboxPathFor(relPath) {
  const rel = (relPath ?? "").toString().replaceAll("\\", "/").replaceAll(/^\/+/g, "");
  const root = state.dropbox?.rootPath || "";
  if (!root) return rel ? `/${rel}` : "";
  return rel ? `${root}/${rel}` : root;
}

async function apiPostJson(url, payload) {
  return await apiSend("POST", url, payload);
}

async function dropboxGetConfig() {
  const cfg = await apiGet("/api/dropbox/oauth/config").catch(() => null);
  const key = (cfg?.appKey || "").toString().trim();
  const redirectUri = (cfg?.redirectUri || "").toString().trim();
  return { appKey: key || null, redirectUri: redirectUri || null };
}

function base64Url(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  const b64 = btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return b64;
}

async function sha256Base64Url(input) {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return base64Url(new Uint8Array(hash));
}

function randomString(len = 64) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}

async function dropboxExchangeCode({ code, codeVerifier, redirectUri }) {
  const data = await apiPostJson("/api/dropbox/oauth/exchange", { code, codeVerifier, redirectUri });
  return data;
}

async function dropboxRefresh({ refreshToken }) {
  const data = await apiPostJson("/api/dropbox/oauth/refresh", { refreshToken });
  return data;
}

async function dropboxEnsureAccessToken() {
  if (!state.dropbox) throw new Error("Not connected to Dropbox");
  const now = Date.now();
  const expiresAt = Number(state.dropbox.expiresAt || 0);
  if (expiresAt && now < expiresAt - 30_000) return state.dropbox.accessToken;

  if (!state.dropbox.refreshToken) throw new Error("Dropbox session expired");
  const refreshed = await dropboxRefresh({ refreshToken: state.dropbox.refreshToken });
  const token = (refreshed?.accessToken || "").toString();
  const expiresIn = Number(refreshed?.expiresIn || 0);
  if (!token || !Number.isFinite(expiresIn)) throw new Error("Failed to refresh Dropbox token");
  state.dropbox.accessToken = token;
  state.dropbox.expiresAt = Date.now() + expiresIn * 1000;
  dropboxAuthStore.set(state.dropbox);
  return token;
}

async function dropboxApiJson(path, payload) {
  const token = await dropboxEnsureAccessToken();
  const res = await fetch(`/api/dropbox/files/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-dropbox-access-token": token },
    body: JSON.stringify(payload)
  });
  const raw = await res.text().catch(() => "");
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {}
  if (!res.ok) throw new Error(data?.error || data?.error_summary || raw || `Dropbox HTTP ${res.status}`);
  return data;
}

async function dropboxDownloadText(dropboxPath) {
  const token = await dropboxEnsureAccessToken();
  const res = await fetch("/api/dropbox/files/read", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-dropbox-access-token": token },
    body: JSON.stringify({ path: dropboxPath })
  });
  const raw = await res.text().catch(() => "");
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {}
  if (!res.ok) throw new Error(data?.error || data?.error_summary || raw || `Dropbox HTTP ${res.status}`);
  return (data?.content ?? "").toString();
}

async function dropboxUploadText(dropboxPath, content) {
  const token = await dropboxEnsureAccessToken();
  const res = await fetch("/api/dropbox/files/write", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-dropbox-access-token": token },
    body: JSON.stringify({ path: dropboxPath, content: (content ?? "").toString() })
  });
  const raw = await res.text().catch(() => "");
  let data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {}
  if (!res.ok) throw new Error(data?.error || data?.error_summary || raw || `Dropbox HTTP ${res.status}`);
  return data;
}

const demoVaultStore = (() => {
  const KEY = "demoVaultV1";
  const SEP = "/";
  const WELCOME_PATH = "Welcome.md";
  const WELCOME_UPGRADE_MARKER = "# Browsidian — Demo Vault";
  const DIAGRAMS_PATH = "Diagrams.md";

  function defaultWelcomeMd() {
    return `# Browsidian — Demo Vault

Welcome! This is a **safe, in-browser demo vault** that lets you try the UI without connecting a real folder.

## Why you might like this

- **Fast**: browse, search, create, and edit notes in seconds
- **Familiar**: Obsidian-style wikilinks like \`[[My note]]\`
- **Comfortable**: Markdown editor + preview + auto-save
- **Private**: in Demo mode, everything stays in your browser (stored in \`localStorage\`)
- **Visual**: Mermaid diagrams and charts, right in your notes. See [[Diagrams]] for more

\`\`\`mermaid
flowchart LR
  Write[Write Markdown] --> Preview[Read the preview] --> Link[Link your notes]
\`\`\`

## Quick start (2 minutes)

1. Click **New file**
2. Type \`My first note\` (we’ll create \`My first note.md\`)
3. Write some Markdown, then click **Done** to preview
4. Create a link: \`[[My first note]]\` or \`[[Another note]]\` and click it in preview

## Tips & shortcuts

- **Enter** confirms the create dialog (file/folder)
- **Ctrl+S / Cmd+S** saves immediately
- Auto-save triggers after ~1.2s of inactivity
- Click a **folder name** to select it (new files/folders will default there)
- Drag & drop a file onto a folder to move it

## Demo mode vs real vault

Demo mode is great for testing and automation, but it’s not meant for your real notes.

To work with your actual vault:

- Use **Choose local vault** (Chrome / Edge / Brave), or
- Run the local server with \`OBSIDIAN_VAULT=/path/to/vault npm start\`

---

Have fun exploring Browsidian.`;
  }

  function defaultDiagramsMd() {
    return `# Diagrams

Put [Mermaid](https://mermaid.js.org) code in a \`mermaid\` code block and the preview draws it. Click **Edit** to see how each one is written, or **Copy source** to reuse it.

## Line chart

\`\`\`mermaid
xychart-beta
  title "Notes written per month"
  x-axis [Jan, Feb, Mar, Apr, May, Jun, Jul, Aug]
  y-axis "Notes" 0 --> 60
  line [8, 14, 12, 23, 31, 28, 42, 51]
\`\`\`

## Flowchart

\`\`\`mermaid
flowchart TD
  Idea[New idea] --> Big{Big enough for a project?}
  Big -->|yes| Project[Create a folder]
  Big -->|no| Note[Write one note]
  Project --> Link[Link it from Welcome]
  Note --> Link
\`\`\`

## Sequence diagram

\`\`\`mermaid
sequenceDiagram
  You->>Editor: Type some Markdown
  Editor->>Vault: Auto-save
  Vault-->>Editor: Saved
  Editor-->>You: Show the preview
\`\`\`

## Pie chart

\`\`\`mermaid
pie title Where the notes go
  "Projects" : 45
  "Daily" : 30
  "Reference" : 25
\`\`\`

Back to [[Welcome]].`;
  }

  function normalize(rel) {
    return (rel || "")
      .toString()
      .replaceAll("\\", "/")
      .replaceAll(/^\/+/g, "")
      .replaceAll(/\/+$/g, "");
  }

  function split(rel) {
    const s = normalize(rel);
    return s ? s.split(SEP).filter(Boolean) : [];
  }

  function parentDir(rel) {
    const parts = split(rel);
    parts.pop();
    return parts.join(SEP);
  }

  function basename(rel) {
    const parts = split(rel);
    return parts.length ? parts[parts.length - 1] : "";
  }

  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return null;
      if (!parsed.files || typeof parsed.files !== "object") return null;
      if (!parsed.dirs || typeof parsed.dirs !== "object") return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function save(data) {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch {}
  }

  function ensureSeed() {
    const existing = load();
    if (existing) {
      const files = existing.files || {};
      const currentWelcome = typeof files[WELCOME_PATH] === "string" ? files[WELCOME_PATH] : "";
      const isOldWelcome =
        currentWelcome && !currentWelcome.startsWith(WELCOME_UPGRADE_MARKER) && currentWelcome.startsWith("# Welcome");
      if (!currentWelcome || isOldWelcome) {
        existing.files[WELCOME_PATH] = defaultWelcomeMd();
        save(existing);
      }
      if (!existing.dirs || typeof existing.dirs !== "object") existing.dirs = { "": true };
      if (!existing.dirs[""]) existing.dirs[""] = true;
      // Demo vaults made before this note existed get it once, so deleting it sticks.
      if (!existing.diagramsSeeded) {
        existing.files[DIAGRAMS_PATH] ??= defaultDiagramsMd();
        existing.diagramsSeeded = true;
        save(existing);
      }
      return existing;
    }

    const seeded = {
      files: { [WELCOME_PATH]: defaultWelcomeMd(), [DIAGRAMS_PATH]: defaultDiagramsMd() },
      dirs: { "": true },
      diagramsSeeded: true
    };
    save(seeded);
    return seeded;
  }

  function mkdir(dirRel) {
    const data = ensureSeed();
    const p = normalize(dirRel);
    if (!p) return;
    const parts = split(p);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      data.dirs[cur] = true;
    }
    save(data);
  }

  function listDir(dirRel) {
    const data = ensureSeed();
    const d = normalize(dirRel);
    const entries = [];

    const dirs = Object.keys(data.dirs || {});
    for (const p of dirs) {
      if (!p) continue;
      if (parentDir(p) !== d) continue;
      const name = basename(p);
      if (shouldIgnoreName(name)) continue;
      entries.push({ name, path: p, type: "dir" });
    }

    const files = Object.keys(data.files || {});
    for (const p of files) {
      if (parentDir(p) !== d) continue;
      const name = basename(p);
      if (shouldIgnoreName(name)) continue;
      entries.push({ name, path: p, type: "file" });
    }

    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
    return entries;
  }

  function readFile(fileRel) {
    const data = ensureSeed();
    const p = normalize(fileRel);
    if (!p) throw new Error("Invalid file path");
    const content = data.files[p];
    if (typeof content !== "string") throw new Error("File not found");
    return content;
  }

  function writeFile(fileRel, content) {
    const data = ensureSeed();
    const p = normalize(fileRel);
    if (!p) throw new Error("Invalid file path");
    mkdir(parentDir(p));
    data.files[p] = (content ?? "").toString();
    save(data);
  }

  function deleteFile(fileRel) {
    const data = ensureSeed();
    const p = normalize(fileRel);
    if (!p) throw new Error("Invalid file path");
    if (!(p in data.files)) throw new Error("File not found");
    delete data.files[p];
    save(data);
  }

  function deleteDir(dirRel) {
    const data = ensureSeed();
    const p = normalize(dirRel);
    if (!p) throw new Error("Refusing to delete the vault root");
    if (!data.dirs[p]) throw new Error("Folder not found");
    const prefix = `${p}/`;
    for (const f of Object.keys(data.files)) if (f.startsWith(prefix)) delete data.files[f];
    for (const d of Object.keys(data.dirs)) if (d === p || d.startsWith(prefix)) delete data.dirs[d];
    save(data);
  }

  function moveFile(fromRel, toRel) {
    const data = ensureSeed();
    const from = normalize(fromRel);
    const to = normalize(toRel);
    if (!from || !to) throw new Error("Invalid path");
    if (!(from in data.files)) throw new Error("File not found");
    if (to in data.files) throw new Error("Destination already exists");
    mkdir(parentDir(to));
    data.files[to] = data.files[from];
    delete data.files[from];
    save(data);
  }

  function moveDir(fromRel, toRel) {
    const data = ensureSeed();
    const from = normalize(fromRel);
    const to = normalize(toRel);
    if (!from || !to) throw new Error("Invalid path");
    if (!data.dirs[from]) throw new Error("Folder not found");
    if (to in data.files || data.dirs[to]) throw new Error("Destination already exists");
    const remap = (p) => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
    data.files = Object.fromEntries(Object.entries(data.files).map(([p, v]) => [remap(p), v]));
    data.dirs = Object.fromEntries(Object.entries(data.dirs).map(([p, v]) => [remap(p), v]));
    save(data);
  }

  function clear() {
    try {
      localStorage.removeItem(KEY);
    } catch {}
  }

  return { listDir, readFile, writeFile, mkdir, deleteFile, deleteDir, moveFile, moveDir, clear };
})();

async function tryGetPackageJsonVersion() {
  try {
    const res = await fetch("/package.json", { headers: { "Accept": "application/json" }, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return null;
    const v = (data?.version || "").toString().trim();
    return v || null;
  } catch {
    return null;
  }
}

function getEmbeddedAppVersion() {
  const meta = document.querySelector('meta[name="app-version"]');
  const v = (meta?.getAttribute("content") || "").trim();
  if (!v || v === "__APP_VERSION__") return null;
  return v;
}

function setAppVersion(version) {
  if (!appVersionEl) return;
  const v = (version || "").toString().trim();
  if (!v) {
    appVersionEl.textContent = "v—";
    return;
  }
  appVersionEl.textContent = v.startsWith("v") ? v : `v${v}`;
}

async function resolveAppVersion() {
  if (state.appVersion) return state.appVersion;

  // Prefer server-provided version when available.
  const cfg = await apiGet("/api/config").catch(() => null);
  const fromCfg = (cfg?.version || "").toString().trim();
  if (fromCfg) {
    state.appVersion = fromCfg;
    return fromCfg;
  }

  const embedded = getEmbeddedAppVersion();
  if (embedded) {
    state.appVersion = embedded;
    return embedded;
  }

  const fromPkg = await tryGetPackageJsonVersion();
  if (fromPkg) {
    state.appVersion = fromPkg;
    return fromPkg;
  }

  return null;
}

const vaultHandleStore = (() => {
  const DB_NAME = "obsidian-web";
  const STORE = "vault";
  const KEY = "rootHandle";

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function get() {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const store = tx.objectStore(STORE);
        const req = store.get(KEY);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  async function set(handle) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        const req = store.put(handle, KEY);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  async function clear() {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        const req = store.delete(KEY);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  return { get, set, clear };
})();

function escapeHtml(s) {
  return (s ?? "")
    .toString()
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeHref(href) {
  const raw = (href || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower.startsWith("javascript:")) return "";
  if (lower.startsWith("data:")) return "";
  if (lower.startsWith("vbscript:")) return "";
  return raw;
}

function isImagePath(pathStr) {
  return /\.(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i.test(pathStr || "");
}

function stripMdExtension(pathStr) {
  const s = (pathStr || "").toString();
  return s.toLowerCase().endsWith(".md") ? s.slice(0, -3) : s;
}

function hasExtension(pathStr) {
  const base = basenameOf(pathStr);
  return base.includes(".") && !base.startsWith(".");
}

async function ensureFileIndex() {
  if (state.fileIndex) return state.fileIndex;
  if (state.fileIndexPromise) return await state.fileIndexPromise;

  state.fileIndexPromise = (async () => {
    const index = new Map();
    const walk = async (dir) => {
      const entries = await listDir(dir);
      for (const entry of entries) {
        if (entry.type === "dir") {
          await walk(entry.path);
          continue;
        }
        if (entry.type !== "file") continue;
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith(".md") && !isImagePath(lower)) continue;
        const key = stripMdExtension(entry.name).toLowerCase();
        const existing = index.get(key);
        if (existing) existing.push(entry.path);
        else index.set(key, [entry.path]);
      }
    };
    await walk("");
    state.fileIndex = index;
    state.fileIndexPromise = null;
    return index;
  })();

  return await state.fileIndexPromise;
}

function invalidateFileIndex() {
  state.fileIndex = null;
  state.fileIndexPromise = null;
  // Files changed, so results on screen may be out of date.
  if (state.search) runSearchSoon(600);
}

// "#Heading", "Note" or "Note#Heading"
async function openWikiLinkTarget(target) {
  if (!state.activeFile) return;
  const [note, ...headings] = (target || "").toString().split("#");
  const heading = (headings.pop() || "").trim();
  if (note.trim() && !(await openLinkedNote(note))) return;
  if (heading) scrollToHeading(heading);
}

async function openLinkedNote(target) {
  setStatus("Looking for the linked note…");
  const path = await resolveVaultLink(state.activeFile, target.trim().replaceAll("\\", "/"));
  if (path) await openFile(path);
  else setStatus(`Link not found: [[${target}]]`);
  return Boolean(path);
}

async function resolveVaultLink(from, target) {
  if (state.mode === "server") {
    const params = new URLSearchParams({ from, target });
    const found = await apiGet(`/api/resolve?${params}`).catch(() => null);
    if (found?.path || found?.complete) return found.path;
  }
  const candidates = (await ensureFileIndex()).get(vaultSearch.linkKey(target)) || [];
  return vaultSearch.resolveLink(from, target, candidates);
}

// Scrolls now, and again once images and diagrams above have their size, unless the reader moved on.
function scrollPreviewTo(el, block = "start") {
  const scroll = () => el.scrollIntoView({ block });
  scroll();
  const top = previewEl.scrollTop;
  void previewReady.then(() => {
    if (el.isConnected && previewEl.scrollTop === top) scroll();
  });
}

function scrollToHeading(heading) {
  // Links leave out some punctuation, so only compare letters and digits.
  const plain = (s) => s.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, "");
  const wanted = plain(heading);
  const found = [...previewEl.querySelectorAll("h1, h2, h3, h4, h5, h6")].find((h) => plain(h.textContent) === wanted);
  if (found) scrollPreviewTo(found);
  else setStatus(`Heading not found: ${heading}`);
}

// The properties block at the top of a note: simple YAML, one "key: value" or list per property.
function parseProperties(lines) {
  if (!/^---\s*$/.test(lines[0] || "")) return null;
  const end = lines.findIndex((line, idx) => idx > 0 && /^---\s*$/.test(line));
  if (end === -1) return null;
  const unquote = (v) => v.trim().replace(/^(["'])(.*)\1$/, "$2");
  const props = [];
  for (const line of lines.slice(1, end)) {
    const current = props[props.length - 1];
    const pair = line.match(/^([^\s#:-][^:]*):(?:\s+(.*))?$/);
    if (pair) {
      const raw = (pair[2] || "").trim();
      const list = raw.match(/^\[(?!\[)(.*)\]$/);
      const values = list ? list[1].match(/"[^"]*"|'[^']*'|[^,]+/g) || [] : /^[|>][+-]?$/.test(raw) ? [] : [raw];
      props.push({ key: unquote(pair[1]), values: values.map(unquote).filter(Boolean) });
    } else if (!line.trim() || /^\s*#/.test(line)) continue;
    else if (current) current.values.push(unquote(line.replace(/^\s*-\s+/, "")));
    else return null;
  }
  return { end, props };
}

const FOOTNOTE_LINE = /^\[\^([^\]\s]+)\]:\s+(.*)$/;
const TASK_LINE = /^((?:\s*>)*\s*(?:[-*+]|\d+[.)])\s+\[)(.)(\](?:\s|$))/;

const CALLOUT_LINE = /^\[!([\w-]+)\]([+-]?)\s*(.*)$/;
const CALLOUT_COLORS = {
  warning: "warn", caution: "warn", attention: "warn", question: "warn", help: "warn", faq: "warn",
  danger: "danger", error: "danger", bug: "danger", failure: "danger", fail: "danger", missing: "danger",
  info: "info", todo: "info", example: "info", important: "info", quote: "plain", cite: "plain"
};

// "outer" is set for the inside of a quote: { firstLine, notes }
function renderMarkdownBasic(md, outer = null) {
  const lines = (md ?? "").toString().replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
  let i = 0;
  let html = "";
  let fence = null; // open code block: { marker, indent, lang, lines }
  const lists = []; // open lists, outermost first: { type: "ul" | "ol", indent }
  let listGap = false; // a blank line inside a list, which may or may not end it
  const notes = outer?.notes || { footnotes: new Map(), count: 0 }; // footnotes: id -> { number, text }
  const { footnotes } = notes;
  const firstLine = outer?.firstLine || 0;

  const closeList = () => {
    while (lists.length) html += `</li></${lists.pop().type}>`;
    listGap = false;
  };
  const closeFence = () => {
    const code = fence.lines.join("\n");
    let block = `<pre><code>${escapeHtml(code)}</code></pre>`;
    // Diagrams start as their source and are drawn by renderDiagrams().
    if (fence.lang === "mermaid") block = `<div class="diagram" data-mermaid="${encodeURIComponent(code)}">${block}</div>`;
    html += block;
    fence = null;
  };

  const imageHtml = (src, label) => {
    // Obsidian puts the size in the label: "300", "300x200" or "Caption|300".
    const parts = (label || "").split("|");
    const size = parts[parts.length - 1].trim().match(/^(\d+)(?:x(\d+))?$/);
    if (size) parts.pop();
    const attrs = [`alt="${escapeHtml(parts.join("|").trim())}"`];
    if (size) attrs.push(`width="${size[1]}"`);
    if (size?.[2]) attrs.push(`height="${size[2]}"`);
    // Files in the vault are loaded by renderVaultImages().
    const external = /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(src);
    attrs.push(external ? `src="${escapeHtml(src)}" loading="lazy"` : `data-vault-image="${escapeHtml(src)}"`);
    return `<img ${attrs.join(" ")} />`;
  };

  const wikilinkHtml = (target, labelHtml) =>
    `<a href="#" data-wikilink="${escapeHtml(encodeURIComponent(target))}">${labelHtml}</a>`;

  const inline = (text, outerTokens = null) => {
    const tokens = outerTokens || [];
    const tokenFor = (htmlFragment) => {
      const id = `\u0000T${tokens.length}\u0000`;
      tokens.push({ id, html: htmlFragment });
      return id;
    };

    let s = (text ?? "").toString();

    // Inline code first to avoid parsing tags/links inside it.
    s = s.replaceAll(/`([^`]+)`/g, (_m, code) => tokenFor(`<code>${escapeHtml(code)}</code>`));

    // Images: ![[image.png]], ![[image.png|300]] and ![alt](image.png)
    s = s.replaceAll(/!\[\[([^\]]+)\]\]/g, (match, inner) => {
      const [target, ...rest] = inner.split("|");
      const src = target.split("#")[0].trim();
      return isImagePath(src) ? tokenFor(imageHtml(src, rest.join("|"))) : match;
    });
    s = s.replaceAll(/!\[([^\]]*)\]\(\s*(<[^>]+>|[^)]+?)(?:\s+"[^"]*")?\s*\)/g, (_m, alt, href) => {
      const src = safeHref(href.replace(/^<(.*)>$/, "$1"));
      if (!src) return "";
      let decoded = src;
      try {
        decoded = decodeURIComponent(src);
      } catch {}
      return tokenFor(imageHtml(/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(src) ? src : decoded, alt));
    });

    s = s.replaceAll(/\[\[([^\]]+)\]\]/g, (_m, inner) => {
      const [left, ...rest] = (inner || "").split("|");
      const target = (left || "").trim();
      // Obsidian shows [[Note#Heading]] as "Note > Heading".
      const label = rest.join("|").trim() || target.replace(/^#/, "").replaceAll("#", " > ");
      return target.replaceAll("#", "") ? tokenFor(wikilinkHtml(target, escapeHtml(label))) : escapeHtml(label);
    });

    s = s.replaceAll(/\[\^([^\]\s]+)\]/g, (match, id) => {
      const note = footnotes.get(id);
      if (!note) return match;
      note.number ??= ++notes.count;
      return tokenFor(`<sup><a href="#" data-footnote="${note.number}">${note.number}</a></sup>`);
    });

    // [label](target)
    const linkPattern = /\[([^\]]+)\]\(\s*(<[^>]+>|(?:[^()]|\([^()]*\))+?)(?:\s+"[^"]*")?\s*\)/g;
    if (!outerTokens) {
      s = s.replaceAll(linkPattern, (_m, label, rawHref) => {
        const labelHtml = inline(label, tokens);
        const href = safeHref(rawHref.replace(/^<(.*)>$/, "$1"));
        if (!href) return tokenFor(labelHtml);
        // A relative link to a note works like a wikilink.
        if (!/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href) && /\.md(#.*)?$/i.test(href)) {
          let target = href;
          try {
            target = decodeURIComponent(href);
          } catch {}
          return tokenFor(wikilinkHtml(target, labelHtml));
        }
        const rel = href.startsWith("#") ? "" : ' rel="noreferrer noopener" target="_blank"';
        return tokenFor(`<a href="${escapeHtml(href)}"${rel}>${labelHtml}</a>`);
      });

      // Plain web addresses, without the punctuation that ends a sentence.
      s = s.replaceAll(/\bhttps?:\/\/[^\s<>"\u0000]+/gi, (match) => {
        let url = match.replace(/[.,;:!?'*_~=\]]+$/, "");
        while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1).replace(/[.,;:!?'*_~=\]]+$/, "");
        const link = `<a href="${escapeHtml(url)}" rel="noreferrer noopener" target="_blank">${escapeHtml(url)}</a>`;
        return tokenFor(link) + match.slice(url.length);
      });
    }

    // Obsidian tags: #tag or #tag/sub-tag
    s = s.replaceAll(new RegExp(vaultSearch.TAG_PATTERN, "gu"), (_m, prefix, tag) => {
      const tagEsc = escapeHtml(tag);
      return `${prefix}${tokenFor(`<span class="tag" data-tag="${tagEsc}">#${tagEsc}</span>`)}`;
    });

    s = escapeHtml(s);
    s = s.replaceAll(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replaceAll(/\*([^*]+)\*/g, "<em>$1</em>");
    // Underscores inside a word (snake_case) are not emphasis.
    s = s.replaceAll(/(^|[^\p{L}\p{N}_])__([^\s_](?:[^_]*[^\s_])?)__(?![\p{L}\p{N}_])/gu, "$1<strong>$2</strong>");
    s = s.replaceAll(/(^|[^\p{L}\p{N}_])_([^\s_](?:[^_]*[^\s_])?)_(?![\p{L}\p{N}_])/gu, "$1<em>$2</em>");
    s = s.replaceAll(/~~([^\s~](?:[^~]*[^\s~])?)~~/g, "<del>$1</del>");
    s = s.replaceAll(/==([^\s=](?:[^=]*[^\s=])?)==/g, "<mark>$1</mark>");

    // Later tokens can contain earlier ones, never the other way round.
    if (!outerTokens) for (const t of [...tokens].reverse()) s = s.replaceAll(t.id, () => t.html);
    return s;
  };

  const isTableSeparator = (line) => {
    const s = (line || "").trim();
    if (!s.includes("|")) return false;
    const compact = s.replaceAll(/\s+/g, "");
    if (!/^[\|\-:\.]+$/.test(compact)) return false;
    // Require at least one dash group like --- between pipes.
    return /\-/.test(compact);
  };

  const parseTableRow = (line) => {
    let s = (line || "").trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|")) s = s.slice(0, -1);
    // "\\|" is a literal pipe, as in [[Note\\|Alias]].
    return s
      .replaceAll("\\|", "\u0001")
      .split("|")
      .map((c) => c.trim().replaceAll("\u0001", "|"));
  };

  const flushParagraph = (buf) => {
    if (!buf.length) return;
    html += `<p>${buf.map((l) => inline(l)).join("<br />")}</p>`;
    buf.length = 0;
  };

  const paragraph = [];

  // Footnote texts can come after the place that uses them.
  let codeMarker = null;
  for (const line of lines) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker && (!codeMarker || marker.startsWith(codeMarker))) codeMarker = codeMarker ? null : marker;
    const note = !codeMarker && line.match(FOOTNOTE_LINE);
    if (note) footnotes.set(note[1], { number: null, text: note[2] });
  }

  const properties = outer ? null : parseProperties(lines);
  if (properties) {
    i = properties.end + 1;
    const valueHtml = (key, value) => {
      if (!/^tags?$/i.test(key)) return `<div>${inline(value)}</div>`;
      const tag = escapeHtml(value.replace(/^#/, ""));
      return `<span class="tag" data-tag="${tag}">#${tag}</span> `;
    };
    const rows = properties.props.map(
      ({ key, values }) => `<dt>${escapeHtml(key)}</dt><dd>${values.map((v) => valueHtml(key, v)).join("") || "—"}</dd>`
    );
    if (rows.length) html += `<details class="properties"><summary>Properties</summary><dl>${rows.join("")}</dl></details>`;
  }

  while (i < lines.length) {
    const raw = lines[i];
    const line = raw;
    i += 1;

    if (fence) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1].startsWith(fence.marker)) closeFence();
      else fence.lines.push(line.replace(fence.indent, ""));
      continue;
    }

    const fenceMatch = line.match(/^(\s*)(`{3,}|~{3,})\s*([^`]*)$/);
    if (fenceMatch) {
      const [, indent, marker, info] = fenceMatch;
      flushParagraph(paragraph);
      // An indented block belongs to the list item above it.
      if (!indent) closeList();
      listGap = false;
      fence = {
        marker,
        indent: new RegExp(`^\\s{0,${indent.length}}`),
        lang: info.trim().split(/\s+/)[0].toLowerCase(),
        lines: []
      };
      continue;
    }

    if (/^\s*$/.test(line)) {
      flushParagraph(paragraph);
      listGap = lists.length > 0;
      continue;
    }

    if (FOOTNOTE_LINE.test(line)) {
      flushParagraph(paragraph);
      closeList();
      continue;
    }

    if (/^---\s*$/.test(line) || /^\*\*\*\s*$/.test(line)) {
      flushParagraph(paragraph);
      closeList();
      html += "<hr />";
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      flushParagraph(paragraph);
      closeList();
      const start = i - 1;
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) i += 1;
      const quoted = lines.slice(start, i).map((l) => l.replace(/^\s{0,3}>\s?/, ""));
      const callout = quoted[0].match(CALLOUT_LINE);
      const body = renderMarkdownBasic(quoted.slice(callout ? 1 : 0).join("\n"), {
        firstLine: firstLine + start + (callout ? 1 : 0),
        notes
      });
      if (!callout) {
        html += `<blockquote>${body}</blockquote>`;
        continue;
      }
      const [, type, fold, title] = callout;
      const name = type.toLowerCase();
      const titleHtml = title ? inline(title) : escapeHtml(name[0].toUpperCase() + name.slice(1).replaceAll("-", " "));
      const attributes = `class="callout" data-color="${CALLOUT_COLORS[name] || "accent"}"`;
      html += fold
        ? `<details ${attributes}${fold === "+" ? " open" : ""}><summary class="callout-title">${titleHtml}</summary>${body}</details>`
        : `<div ${attributes}><div class="callout-title">${titleHtml}</div>${body}</div>`;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph(paragraph);
      closeList();
      const level = heading[1].length;
      html += `<h${level}>${inline(heading[2].trim())}</h${level}>`;
      continue;
    }

    // Tables (GitHub/Obsidian style): header row + separator row.
    if (line.includes("|") && i < lines.length && isTableSeparator(lines[i])) {
      flushParagraph(paragraph);
      closeList();

      const headerCells = parseTableRow(line);
      const sepCells = parseTableRow(lines[i]);
      i += 1;

      const colCount = Math.max(headerCells.length, sepCells.length);
      const header = Array.from({ length: colCount }, (_, idx) => headerCells[idx] ?? "");

      html += "<table><thead><tr>";
      for (const cell of header) html += `<th>${inline(cell)}</th>`;
      html += "</tr></thead><tbody>";

      while (i < lines.length) {
        const rowLine = lines[i];
        if (/^\s*$/.test(rowLine)) break;
        if (!rowLine.includes("|")) break;
        if (isTableSeparator(rowLine)) break;
        const rowCells = parseTableRow(rowLine);
        html += "<tr>";
        for (let c = 0; c < colCount; c += 1) html += `<td>${inline(rowCells[c] ?? "")}</td>`;
        html += "</tr>";
        i += 1;
      }

      html += "</tbody></table>";
      continue;
    }

    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (item) {
      flushParagraph(paragraph);
      const type = /\d/.test(item[2]) ? "ol" : "ul";
      const indent = item[1].replaceAll("\t", "    ").length;
      while (lists.length > 1 && indent < lists[lists.length - 1].indent) html += `</li></${lists.pop().type}>`;
      const current = lists[lists.length - 1];
      const nested = current && indent > current.indent + 1;
      const sameList = current && !nested && current.type === type;
      if (current && !nested) html += "</li>";
      if (!sameList) {
        if (current && !nested) html += `</${lists.pop().type}>`;
        lists.push({ type, indent });
        const start = type === "ol" ? Number.parseInt(item[2], 10) : 1;
        html += start === 1 ? `<${type}>` : `<ol start="${start}">`;
      }
      listGap = false;
      const task = line.match(TASK_LINE);
      if (task) {
        const done = task[2] !== " ";
        const label = inline(line.slice(task[0].length));
        html += `<li class="task${done ? " done" : ""}"><input type="checkbox" data-line="${firstLine + i - 1}" aria-label="Done"${done ? " checked" : ""} />${label}`;
      } else html += `<li>${inline(item[3])}`;
      continue;
    }

    // An indented line continues the list item above it.
    if (lists.length && /^(\s{2,}|\t)/.test(line)) {
      html += listGap ? `<p>${inline(line.trim())}</p>` : `<br />${inline(line.trim())}`;
      listGap = false;
      continue;
    }

    closeList();
    paragraph.push(line.trim());
  }

  if (fence) closeFence();
  flushParagraph(paragraph);
  closeList();

  if (notes.count && !outer) {
    // A footnote can use another one, so the list may grow while it is written out.
    const items = [];
    for (let n = 1; n <= notes.count; n += 1) {
      const note = [...footnotes.values()].find((f) => f.number === n);
      items.push(`<li data-footnote-text="${n}">${inline(note.text)}</li>`);
    }
    html += `<section class="footnotes"><hr /><ol>${items.join("")}</ol></section>`;
  }
  if (!html) return `<div class="muted">Empty document. Click Edit to start writing.</div>`;
  return html;
}

let imageRun = 0;
let imageUrls = [];

async function readImage(rel) {
  if (state.mode === "browser") return await (await getFileHandleByPath(rel, { create: false })).getFile();
  if (state.mode !== "server") throw new Error("Images are not supported in this mode");
  const res = await fetch(`/api/image?path=${encodeURIComponent(rel)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.blob();
}

// "../img/a.png" seen from "Notes/Sub" -> "Notes/img/a.png"; null when it leaves the vault.
function resolveVaultPath(baseDir, target) {
  const out = splitPath(baseDir);
  for (const part of splitPath(target)) {
    if (part === ".") continue;
    if (part !== "..") out.push(part);
    else if (!out.length) return null;
    else out.pop();
  }
  return out.join("/");
}

// Looks next to the note, then from the vault root, then (like Obsidian) by name anywhere.
async function findImage(noteDir, target) {
  const candidates = [target.startsWith("/") ? null : resolveVaultPath(noteDir, target), resolveVaultPath("", target)];
  for (const path of new Set(candidates.filter((p) => isImagePath(p)))) {
    try {
      return await readImage(path);
    } catch {}
  }
  const match = await resolveVaultLink(state.activeFile || "", basenameOf(target));
  return match && isImagePath(match) ? await readImage(match) : null;
}

async function renderVaultImages() {
  const run = ++imageRun;
  imageUrls.forEach((url) => URL.revokeObjectURL(url));
  imageUrls = [];
  const noteDir = parentDirOf(state.activeFile || "");
  await Promise.all(
    [...previewEl.querySelectorAll("img[data-vault-image]")].map(async (img) => {
      const target = img.dataset.vaultImage;
      const blob = await findImage(noteDir, target).catch(() => null);
      if (run !== imageRun) return;
      if (blob) {
        const url = URL.createObjectURL(blob);
        imageUrls.push(url);
        img.src = url;
      } else if (target.startsWith("/")) {
        img.src = target; // Not in the vault: an asset of the app itself, or a missing file.
      } else {
        const missing = document.createElement("span");
        missing.className = "muted";
        missing.textContent = `Image not found: ${target}`;
        img.replaceWith(missing);
      }
    })
  );
}

const MERMAID_SRC = "/vendor/mermaid-13.0.0.min.js";
let mermaidPromise = null;
let diagramRun = 0;
let diagramSeq = 0;

// Mermaid is large, so it is only loaded once a note contains a diagram.
function loadMermaid() {
  mermaidPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = MERMAID_SRC;
    script.onload = () => resolve(window.mermaid);
    script.onerror = () => {
      script.remove();
      mermaidPromise = null;
      reject(new Error("Could not load the diagram library"));
    };
    document.head.appendChild(script);
  });
  return mermaidPromise;
}

function mermaidConfig() {
  const css = getComputedStyle(document.documentElement);
  const token = (name) => css.getPropertyValue(name).trim();
  const [panel, panel2, text, muted, accent, accent2] = ["--panel", "--panel-2", "--text", "--muted", "--accent", "--accent-2"].map(token);
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: {
      darkMode: document.documentElement.dataset.theme !== "light",
      fontFamily: token("--sans"),
      background: panel,
      primaryColor: panel2,
      primaryTextColor: text,
      primaryBorderColor: accent,
      textColor: text,
      lineColor: muted,
      edgeLabelBackground: panel,
      pie1: accent,
      pie2: accent2,
      pie3: token("--danger"),
      pie4: muted,
      pieOpacity: "1",
      pieSectionTextColor: panel,
      pieStrokeColor: panel,
      pieOuterStrokeColor: panel,
      xyChart: { backgroundColor: panel, plotColorPalette: [accent, accent2, token("--danger"), muted].join(",") }
    }
  };
}

function fitDiagram(svg) {
  const width = svg.viewBox?.baseVal?.width;
  if (!width) return;
  // Shrink to fit, but only down to 60%: past that, scroll instead of becoming unreadable.
  svg.style.width = "100%";
  svg.style.maxWidth = `${width}px`;
  svg.style.minWidth = `${Math.round(width * 0.6)}px`;
}

async function renderDiagrams() {
  const run = ++diagramRun;
  const blocks = [...previewEl.querySelectorAll("[data-mermaid]")];
  if (!blocks.length) return;

  const showError = (block, source, message) => {
    const error = document.createElement("div");
    error.className = "diagram-error";
    error.textContent = `Diagram error: ${message}`;
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = source;
    pre.appendChild(code);
    block.replaceChildren(error, pre);
  };

  let mermaid = null;
  let loadError = null;
  try {
    mermaid = await loadMermaid();
  } catch (err) {
    loadError = err;
  }
  if (run !== diagramRun) return;
  mermaid?.initialize(mermaidConfig());

  for (const block of blocks) {
    const source = decodeURIComponent(block.dataset.mermaid);
    try {
      if (loadError) throw loadError;
      const { svg } = await mermaid.render(`diagram-${++diagramSeq}`, source);
      // Another note, or the other theme, is being shown by now.
      if (run !== diagramRun) return;
      const canvas = document.createElement("div");
      canvas.className = "diagram-canvas";
      canvas.innerHTML = svg;
      canvas.querySelectorAll("svg").forEach(fitDiagram);
      canvas.querySelectorAll("a").forEach((a) => {
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noreferrer noopener");
      });
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "btn diagram-copy";
      copy.textContent = "Copy source";
      block.replaceChildren(canvas, copy);
    } catch (err) {
      if (run !== diagramRun) return;
      showError(block, source, err?.message || String(err));
    }
  }
}

function canEditActiveFile() {
  return Boolean(state.activeFile) && state.activeFile.toLowerCase().endsWith(".md");
}

function isEditing() {
  return !editorEl.hidden;
}

function updateEditBtn() {
  const editing = isEditing();
  editBtn.disabled = !canEditActiveFile();
  editBtn.title = editing ? "Done (Ctrl+E or Esc)" : "Edit (Ctrl+E)";
  editBtn.setAttribute("aria-pressed", String(editing));
  editBtn.querySelector(".btn-label").textContent = editing ? "Done" : "Edit";
  editBtn.querySelector("use").setAttribute("href", editing ? "#i-check" : "#i-edit");
}

let previewReady = Promise.resolve();

function showPreview() {
  editorEl.hidden = true;
  previewEl.hidden = false;
  const content = state.activeFile ? editorEl.value : "";
  previewEl.innerHTML = state.activeFile
    ? canEditActiveFile()
      ? renderMarkdownBasic(content)
      : `<div class="muted">File not supported</div>`
    : `<div class="muted">Select a file on the left…</div>`;
  const properties = previewEl.querySelector(".properties");
  if (properties) properties.open = arePropertiesOpen();
  updateEditBtn();
  previewReady = Promise.allSettled([renderVaultImages(), renderDiagrams()]);
  void renderBacklinks();
}

let backlinksRun = 0;

// Lists the notes that link to this one, below the note.
async function renderBacklinks() {
  const run = ++backlinksRun;
  const path = state.activeFile;
  if (!path || !canEditActiveFile() || state.mode === "dropbox") return;
  const section = document.createElement("details");
  section.className = "backlinks";
  const summary = document.createElement("summary");
  const list = document.createElement("div");
  section.append(summary, list);
  const isCurrent = () => run === backlinksRun;

  const load = async (limit = 20) => {
    const found =
      state.mode === "server"
        ? await apiGet(`/api/backlinks?${new URLSearchParams({ path, limit })}`)
        : await findBacklinksInBrowser(path, limit, isCurrent);
    if (!isCurrent() || !found) return;
    const { results, total, indexing } = found;
    const count = total ? `Linked from ${total} note${total === 1 ? "" : "s"}` : "No notes link here";
    summary.textContent = indexing ? `${count} (still reading your notes)` : count;
    list.replaceChildren(...results.map(createBacklink));
    if (total > results.length && limit < 1000) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "btn";
      more.textContent = "Show more";
      more.addEventListener("click", () => {
        more.disabled = true;
        load(Math.min(1000, limit * 5)).catch((err) => setStatus(`Error: ${err.message}`));
      });
      list.append(more);
    }
    if (total && !section.isConnected) {
      section.open = true;
      previewEl.append(section);
    }
    if (indexing) window.setTimeout(() => isCurrent() && load(limit).catch(() => {}), 3000);
  };

  try {
    if (state.mode === "browser") {
      // Here every note has to be read, so only when asked.
      summary.textContent = "Find notes that link here";
      previewEl.append(section);
      section.addEventListener(
        "toggle",
        () => {
          summary.textContent = "Reading notes…";
          load().catch((err) => (summary.textContent = `Error: ${err.message}`));
        },
        { once: true }
      );
    } else await load();
  } catch (err) {
    if (isCurrent()) setStatus(`Error: ${err.message}`);
  }
}

async function findBacklinksInBrowser(note, limit, isCurrent) {
  const key = vaultSearch.linkKey(note);
  const index = await ensureFileIndex();
  const results = [];
  for (const path of [...index.values()].flat()) {
    if (!isCurrent()) return null;
    if (path === note || !path.toLowerCase().endsWith(".md")) continue;
    const pointsHere = (target) =>
      vaultSearch.linkKey(target) === key && vaultSearch.resolveLink(path, target, index.get(key) || []) === note;
    const text = await readFile(path).catch(() => "");
    if (![...vaultSearch.extractLinks(text)].some(pointsHere)) continue;
    results.push({ path, name: basenameOf(path), snippet: vaultSearch.makeLinkSnippet(text, pointsHere) });
  }
  return { results: results.slice(0, limit), total: results.length };
}

function createBacklink({ path, name, snippet }) {
  const row = document.createElement("a");
  row.className = "backlink";
  row.href = `?note=${encodeURIComponent(path)}`;
  row.dataset.backlink = path;
  const title = document.createElement("div");
  title.className = "backlink-name";
  title.textContent = stripMdExtension(name);
  row.append(title);
  const folder = parentDirOf(path);
  if (folder) {
    const where = document.createElement("div");
    where.className = "result-folder";
    where.textContent = folder;
    row.append(where);
  }
  if (snippet) row.append(createSnippet(snippet));
  return row;
}

function createSnippet({ before, match, after }) {
  const snippet = document.createElement("div");
  snippet.className = "result-snippet";
  const mark = document.createElement("mark");
  mark.textContent = match;
  snippet.append(before, mark, after);
  return snippet;
}

// Opens a note from the list and shows where it links back.
async function openBacklink(path) {
  const target = state.activeFile;
  await openFile(path);
  if (state.activeFile !== path) return;
  const key = vaultSearch.linkKey(target);
  const link = [...previewEl.querySelectorAll("a[data-wikilink]")].find(
    (a) => vaultSearch.linkKey(decodeURIComponent(a.dataset.wikilink).split("#")[0].trim()) === key
  );
  if (link) scrollPreviewTo(link, "center");
}

// Properties are open on wide screens until the reader decides otherwise.
function arePropertiesOpen() {
  try {
    const saved = localStorage.getItem("propertiesOpen");
    if (saved) return saved === "true";
  } catch {}
  return !narrowScreen.matches;
}

function showEditor({ focus } = { focus: true }) {
  if (!canEditActiveFile()) return;
  previewEl.hidden = true;
  editorEl.hidden = false;
  updateEditBtn();
  if (focus) editorEl.focus({ preventScroll: true });
}

// Long notes: keep roughly the same place on screen when switching views.
function switchKeepingScroll(from, to, show) {
  const range = from.scrollHeight - from.clientHeight;
  const ratio = range > 0 ? from.scrollTop / range : 0;
  show();
  to.scrollTop = ratio * (to.scrollHeight - to.clientHeight);
}

// Narrow screens show one pane at a time: the file list or the note (see styles.css).
const narrowScreen = window.matchMedia("(max-width: 900px)");
const paneScroll = new Map();

function showPane(pane) {
  if (appEl.dataset.pane === pane) return;
  const scrollers = [treeEl, previewEl, editorEl];
  // A hidden element forgets its scroll position.
  for (const el of scrollers) if (el.offsetParent) paneScroll.set(el, el.scrollTop);
  appEl.dataset.pane = pane;
  for (const el of scrollers) if (el.offsetParent) el.scrollTop = paneScroll.get(el) || 0;
}

filesBtn.addEventListener("click", () => showPane("files"));

// iOS keeps the page at full height under the on-screen keyboard, which would push
// the top bar (and Done) out of view.
function fitToVisualViewport() {
  const vv = window.visualViewport;
  if (!vv || vv.scale > 1.01) return;
  document.documentElement.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
  if (narrowScreen.matches && vv.offsetTop > 0) window.scrollTo(0, 0);
}

window.visualViewport?.addEventListener("resize", fitToVisualViewport);
window.visualViewport?.addEventListener("scroll", fitToVisualViewport);

function startEditing() {
  if (!canEditActiveFile() || isEditing()) return;
  switchKeepingScroll(previewEl, editorEl, () => showEditor({ focus: true }));
}

async function stopEditing() {
  if (!isEditing()) return;
  switchKeepingScroll(editorEl, previewEl, showPreview);
  await saveCurrent();
}

function showVaultModal() {
  if (!vaultDialog) return;
  if (vaultDialog.open) return;
  const supported = "showDirectoryPicker" in window;
  if (vaultChooseBtn) {
    vaultChooseBtn.disabled = !supported;
    vaultChooseBtn.textContent = supported ? "Choose local vault" : "Choose local vault (Chrome/Edge/Brave)";
  }
  vaultDialog.showModal();
}

async function openDemoVault() {
  if (state.dirty) {
    const ok = confirm("You have unsaved changes. Continue without saving?");
    if (!ok) return;
  }
  setStatus("Opening demo vault…");
  state.rootHandle = null;
  state.vaultLabel = "Demo (local)";
  setMode("demo");
  setAppVersion(state.appVersion || getEmbeddedAppVersion() || (await tryGetPackageJsonVersion()));
  vaultNameEl.textContent = `Vault: ${state.vaultLabel}`;
  setVaultUiEnabled(true);
  resetUiState();
  await ensureDirLoaded("");
  renderTree();
  await openFile("Welcome.md").catch(() => {});
  setStatus("Ready.");
  if (vaultDialog?.open) vaultDialog.close();
}

async function openDropboxVault() {
  const cfg = await dropboxGetConfig();
  if (!cfg?.appKey) {
    alert("Dropbox is not configured on this server. Set DROPBOX_APP_KEY and DROPBOX_APP_SECRET (and redirect URI).");
    return;
  }
  if (state.dirty) {
    const ok = confirm("You have unsaved changes. Continue without saving?");
    if (!ok) return;
  }

  const redirectUri = cfg.redirectUri || `${window.location.origin}/dropbox-oauth.html`;
  if (cfg.redirectUri && !redirectUri.startsWith(window.location.origin)) {
    alert(`Invalid DROPBOX_REDIRECT_URI (must match this origin):\n\n${window.location.origin}`);
    return;
  }

  const PROD_ORIGIN = "https://browsidian.app.lamouche.fr";
  const isProdOrigin = window.location.origin === PROD_ORIGIN;
  const usingFallbackRedirect = !cfg.redirectUri;

  // On prod, don't show the "fallback redirect URI" notice popup.
  if (!(isProdOrigin && usingFallbackRedirect)) {
    const noticeKey = `dropboxRedirectNotice:${redirectUri}`;
    if (!localStorage.getItem(noticeKey)) {
      const ok = confirm(
        `Dropbox redirect URI must be configured in your Dropbox app settings.\n\nAdd this redirect URI:\n${redirectUri}\n\nContinue?`
      );
      if (!ok) return;
      try {
        localStorage.setItem(noticeKey, "1");
      } catch {}
    }
  }

  const oauthState = randomString(16);
  const codeVerifier = randomString(64);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  sessionStorage.setItem("dropboxOauthState", oauthState);
  sessionStorage.setItem("dropboxCodeVerifier", codeVerifier);

  const authorizeUrl =
    `https://www.dropbox.com/oauth2/authorize` +
    `?client_id=${encodeURIComponent(cfg.appKey)}` +
    `&response_type=code` +
    `&token_access_type=offline` +
    `&code_challenge_method=S256` +
    `&code_challenge=${encodeURIComponent(codeChallenge)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&state=${encodeURIComponent(oauthState)}`;

  setStatus("Opening Dropbox auth…");
  const w = 520;
  const h = 680;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
  const popup = window.open(authorizeUrl, "dropbox-oauth", `width=${w},height=${h},left=${left},top=${top}`);
  if (!popup) {
    alert("Popup blocked. Please allow popups and try again.");
    setStatus("Popup blocked.");
    return;
  }

  if (vaultDialog?.open) vaultDialog.close();
}

function setVaultUiEnabled(enabled) {
  const on = Boolean(enabled);
  if (searchEl) searchEl.hidden = !on;
  if (createActionsEl) createActionsEl.hidden = !on;
}

function hideContextMenu() {
  if (!contextMenuEl) return;
  contextMenuEl.hidden = true;
  contextMenuEl.style.left = "0px";
  contextMenuEl.style.top = "0px";
  contextMenuEl.dataset.path = "";
}

function showContextMenu({ x, y, path, type }) {
  if (!contextMenuEl) return;
  contextMenuEl.hidden = false;
  contextMenuEl.dataset.path = path || "";
  contextMenuEl.dataset.type = type || "";
  for (const item of contextMenuEl.querySelectorAll(".context-item")) {
    item.hidden = !item.dataset.for.split(" ").includes(type);
  }

  const padding = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  contextMenuEl.style.left = "0px";
  contextMenuEl.style.top = "0px";
  const rect = contextMenuEl.getBoundingClientRect();
  const left = Math.min(Math.max(padding, x), vw - rect.width - padding);
  const top = Math.min(Math.max(padding, y), vh - rect.height - padding);
  contextMenuEl.style.left = `${left}px`;
  contextMenuEl.style.top = `${top}px`;
}

function applyTheme(theme) {
  const t = theme === "light" ? "light" : "dark";
  if (t === "light") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
  if (themeToggleEl) themeToggleEl.checked = t === "light";
  try {
    localStorage.setItem("theme", t);
  } catch {}
  void renderDiagrams();
}

function setMode(nextMode) {
  state.mode = nextMode;
  selectVaultBtn.disabled = false;
  const setIconBtn = (btn, { label, title }) => {
    if (!btn) return;
    const labelEl = btn.querySelector(".icon-btn-label");
    if (labelEl) labelEl.textContent = label;
    else btn.textContent = label;
    if (typeof title === "string") {
      btn.title = title;
      btn.setAttribute("aria-label", title);
    }
  };

  if (nextMode === "browser") setIconBtn(selectVaultBtn, { label: "Change", title: "Change local vault" });
  else if (nextMode === "demo") setIconBtn(selectVaultBtn, { label: "Reset", title: "Reset demo vault" });
  else if (nextMode === "dropbox") setIconBtn(selectVaultBtn, { label: "Change", title: "Change Dropbox vault" });
  else setIconBtn(selectVaultBtn, { label: "Choose", title: "Choose local vault" });

  useServerBtn.hidden = nextMode === "server";
  if (nextMode === "demo") setIconBtn(useServerBtn, { label: "Exit", title: "Exit demo" });
  else setIconBtn(useServerBtn, { label: "Disconnect", title: "Disconnect" });
}

function setDirty(isDirty) {
  state.dirty = isDirty;
  dirtyEl.hidden = !isDirty;
  saveBtn.disabled = !state.activeFile || !isDirty;
}

function setActivePath(path, { replace = false } = {}) {
  currentNameEl.textContent = stripMdExtension(basenameOf(path));
  currentPathEl.textContent = path || "—";
  syncUrlToNote(path, { replace });
}

const NOTE_PARAM = "note";

function getUrlNote() {
  const raw = new URL(window.location.href).searchParams.get(NOTE_PARAM) || "";
  return raw.replaceAll("\\", "/").replaceAll(/^\/+/g, "").replaceAll(/\/+$/g, "");
}

function noteUrl(path) {
  const url = new URL(window.location.href);
  url.searchParams.delete(NOTE_PARAM);
  const params = [];
  for (const [k, v] of url.searchParams) params.push(v ? `${encodeURIComponent(k)}=${encodeURIComponent(v)}` : encodeURIComponent(k));
  // Keep "/" readable in the address bar so the link looks like the vault path.
  if (path) params.push(`${NOTE_PARAM}=${encodeURIComponent(path).replaceAll("%2F", "/")}`);
  return `${url.pathname}${params.length ? `?${params.join("&")}` : ""}${url.hash}`;
}

function syncUrlToNote(path, { replace = false } = {}) {
  if (!state.urlSyncReady) return;
  const next = path || "";
  if (getUrlNote() === next) return;
  try {
    if (replace) window.history.replaceState(null, "", noteUrl(next));
    else window.history.pushState(null, "", noteUrl(next));
  } catch {}
}

async function openNoteFromUrl() {
  const target = getUrlNote();
  if (target === (state.activeFile || "")) return;
  if (!target) {
    if (!(await leaveCurrentNote())) {
      syncUrlToNote(state.activeFile, { replace: true });
      return;
    }
    clearActiveFile();
    renderTree();
    return;
  }
  try {
    const parts = target.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      await ensureDirLoaded(dir);
      state.expandedDirs.add(dir);
    }
    await openFile(target);
  } catch {
    setStatus(`Note not found: ${target}`);
  }
  // Opening was refused or failed: point the URL back at what is actually shown.
  if ((state.activeFile || "") !== target) syncUrlToNote(state.activeFile || "", { replace: true });
}

window.addEventListener("popstate", () => void openNoteFromUrl());

async function apiGet(url) {
  const res = await fetch(url, { headers: { "Accept": "application/json" } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function apiSend(method, url, payload) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function shouldIgnoreName(name) {
  if (!name) return true;
  if (name === ".DS_Store") return true;
  return IGNORED_DIRS.has(name);
}

function joinPath(a, b) {
  if (!a) return b;
  if (!b) return a;
  return `${a}/${b}`;
}

function splitPath(relPath) {
  return (relPath || "")
    .replaceAll("\\", "/")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function getDirHandleByPath(dirRel, { create } = { create: false }) {
  if (!state.rootHandle) throw new Error("No local vault selected");
  let current = state.rootHandle;
  for (const part of splitPath(dirRel)) {
    current = await current.getDirectoryHandle(part, { create: Boolean(create) });
  }
  return current;
}

async function getFileHandleByPath(fileRel, { create } = { create: false }) {
  const parts = splitPath(fileRel);
  const filename = parts.pop();
  if (!filename) throw new Error("Chemin de fichier invalide");
  const parentDir = parts.length ? parts.join("/") : "";
  const dirHandle = await getDirHandleByPath(parentDir, { create: Boolean(create) });
  return await dirHandle.getFileHandle(filename, { create: Boolean(create) });
}

async function listDirBrowser(dirRel) {
  const dirHandle = await getDirHandleByPath(dirRel, { create: false });
  const entries = [];
  for await (const [name, handle] of dirHandle.entries()) {
    if (shouldIgnoreName(name)) continue;
    const relPath = joinPath(normalizeDir(dirRel), name);
    if (handle.kind === "directory") entries.push({ name, path: relPath, type: "dir" });
    else entries.push({ name, path: relPath, type: "file" });
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return entries;
}

async function listDirDropbox(dirRel) {
  const dbxPath = dropboxPathFor(normalizeDir(dirRel));
  const data = await dropboxApiJson("list", { path: dbxPath });
  const entries = [];
  for (const ent of data.entries || []) {
    const tag = ent[".tag"];
    const name = ent.name;
    if (shouldIgnoreName(name)) continue;
    if (tag === "folder") {
      const relPath = joinPath(normalizeDir(dirRel), name);
      entries.push({ name, path: relPath, type: "dir" });
    } else if (tag === "file") {
      const relPath = joinPath(normalizeDir(dirRel), name);
      entries.push({ name, path: relPath, type: "file" });
    }
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return entries;
}

async function readFileBrowser(fileRel) {
  const handle = await getFileHandleByPath(fileRel, { create: false });
  const file = await handle.getFile();
  return await file.text();
}

async function readFileDropbox(fileRel) {
  const dbxPath = dropboxPathFor(fileRel);
  return await dropboxDownloadText(dbxPath);
}

async function writeFileBrowser(fileRel, content) {
  const handle = await getFileHandleByPath(fileRel, { create: true });
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();
}

async function writeFileDropbox(fileRel, content) {
  const dbxPath = dropboxPathFor(fileRel);
  await dropboxUploadText(dbxPath, content);
}

async function mkdirBrowser(dirRel) {
  await getDirHandleByPath(dirRel, { create: true });
}

async function mkdirDropbox(dirRel) {
  const dbxPath = dropboxPathFor(normalizeDir(dirRel));
  await dropboxApiJson("mkdir", { path: dbxPath });
}

async function listDir(dirRel) {
  const d = normalizeDir(dirRel);
  if (state.mode === "demo") return demoVaultStore.listDir(d);
  if (state.mode === "dropbox") return await listDirDropbox(d);
  if (state.mode === "browser") return await listDirBrowser(d);
  const data = await apiGet(`/api/list?dir=${encodeURIComponent(d)}`);
  return data.entries;
}

async function readFile(rel) {
  if (state.mode === "demo") return demoVaultStore.readFile(rel);
  if (state.mode === "dropbox") return await readFileDropbox(rel);
  if (state.mode === "browser") return await readFileBrowser(rel);
  const data = await apiGet(`/api/read?path=${encodeURIComponent(rel)}`);
  return data.content;
}

async function writeFile(rel, content) {
  if (state.mode === "demo") return demoVaultStore.writeFile(rel, content);
  if (state.mode === "dropbox") return await writeFileDropbox(rel, content);
  if (state.mode === "browser") return await writeFileBrowser(rel, content);
  await apiSend("PUT", "/api/write", { path: rel, content });
}

async function mkdir(rel) {
  if (state.mode === "demo") return demoVaultStore.mkdir(rel);
  if (state.mode === "dropbox") return await mkdirDropbox(rel);
  if (state.mode === "browser") return await mkdirBrowser(rel);
  await apiSend("POST", "/api/mkdir", { path: rel });
}

function basenameOf(relPath) {
  const s = (relPath || "").replaceAll(/\/+$/g, "");
  const idx = s.lastIndexOf("/");
  return idx === -1 ? s : s.slice(idx + 1);
}

async function pathExistsBrowser(relPath) {
  try {
    const parts = splitPath(relPath);
    if (parts.length === 0) return true;
    const name = parts.pop();
    const parent = parts.length ? parts.join("/") : "";
    const dir = await getDirHandleByPath(parent, { create: false });
    // Try directory first, then file.
    try {
      await dir.getDirectoryHandle(name, { create: false });
      return true;
    } catch {}
    try {
      await dir.getFileHandle(name, { create: false });
      return true;
    } catch {}
    return false;
  } catch {
    return false;
  }
}

async function deleteFileBrowser(fileRel) {
  const parts = splitPath(fileRel);
  const name = parts.pop();
  if (!name) throw new Error("Invalid file path");
  const parent = parts.length ? parts.join("/") : "";
  const dir = await getDirHandleByPath(parent, { create: false });
  await dir.removeEntry(name);
}

async function deleteFilePath(fileRel) {
  if (state.mode === "demo") {
    demoVaultStore.deleteFile(fileRel);
    return;
  }
  if (state.mode === "dropbox") {
    const dbxPath = dropboxPathFor(fileRel);
    await dropboxApiJson("delete", { path: dbxPath });
    return;
  }
  if (state.mode === "browser") {
    await deleteFileBrowser(fileRel);
    return;
  }
  await apiSend("POST", "/api/delete", { path: fileRel });
}

async function deleteDirPath(dirRel) {
  const d = normalizeDir(dirRel);
  if (!d) throw new Error("Refusing to delete the vault root");
  if (state.mode === "demo") {
    demoVaultStore.deleteDir(d);
    return;
  }
  if (state.mode === "dropbox") {
    await dropboxApiJson("delete", { path: dropboxPathFor(d) });
    return;
  }
  if (state.mode === "browser") {
    const parts = splitPath(d);
    const name = parts.pop();
    const dir = await getDirHandleByPath(parts.join("/"), { create: false });
    await dir.removeEntry(name, { recursive: true });
    return;
  }
  await apiSend("POST", "/api/rmdir", { path: d });
}

// Both resolve to what happened to links in Server mode: { updated, failed, open }, where "open" has the
// changes made to the open note.
async function moveFilePath(fromRel, toRel, open) {
  if (fromRel === toRel) return;
  if (state.mode === "demo") {
    demoVaultStore.moveFile(fromRel, toRel);
    return;
  }
  if (state.mode === "dropbox") {
    const fromPath = dropboxPathFor(fromRel);
    const toPath = dropboxPathFor(toRel);
    await dropboxApiJson("move", { fromPath, toPath });
    return;
  }
  if (state.mode === "browser") {
    const exists = await pathExistsBrowser(toRel);
    if (exists) throw new Error("Destination already exists");
    await copyFileBrowser(fromRel, toRel);
    await deleteFileBrowser(fromRel);
    return;
  }
  return (await apiSend("POST", "/api/move", { from: fromRel, to: toRel, open })).links;
}

// Copies bytes, not text, so images and other attachments survive a move.
async function copyFileBrowser(fromRel, toRel) {
  const source = await (await getFileHandleByPath(fromRel, { create: false })).getFile();
  const target = await getFileHandleByPath(toRel, { create: true });
  const writable = await target.createWritable();
  await writable.write(source);
  await writable.close();
}

async function copyDirBrowser(fromRel, toRel) {
  const source = await getDirHandleByPath(fromRel, { create: false });
  await getDirHandleByPath(toRel, { create: true });
  for await (const [name, handle] of source.entries()) {
    if (handle.kind === "directory") await copyDirBrowser(joinPath(fromRel, name), joinPath(toRel, name));
    else await copyFileBrowser(joinPath(fromRel, name), joinPath(toRel, name));
  }
}

async function moveDirPath(fromRel, toRel, open) {
  const from = normalizeDir(fromRel);
  const to = normalizeDir(toRel);
  if (from === to) return;
  if (!from) throw new Error("Refusing to move the vault root");
  if (to.startsWith(`${from}/`)) throw new Error("Can't move a folder into itself");
  if (state.mode === "demo") {
    demoVaultStore.moveDir(from, to);
    return;
  }
  if (state.mode === "dropbox") {
    await dropboxApiJson("move", { fromPath: dropboxPathFor(from), toPath: dropboxPathFor(to) });
    return;
  }
  if (state.mode === "browser") {
    if (await pathExistsBrowser(to)) throw new Error("Destination already exists");
    // The original is only removed once everything has been copied.
    await copyDirBrowser(from, to);
    await deleteDirPath(from);
    return;
  }
  return (await apiSend("POST", "/api/movedir", { from, to, open })).links;
}

function iconFor(entry) {
  if (entry.type === "dir") return state.expandedDirs.has(entry.path) ? "i-chevron-down" : "i-chevron-right";
  return "i-file-text";
}

function normalizeDir(dir) {
  if (!dir || dir === "/") return "";
  return dir.replaceAll(/\/+$/g, "");
}

async function ensureDirLoaded(dir) {
  const d = normalizeDir(dir);
  if (state.childrenByDir.has(d)) return;
  const entries = await listDir(d);
  state.childrenByDir.set(d, entries);
}

// Touch screens have no right-click, so each row gets a button for its menu.
function createRowMenuBtn(entry) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "row-menu";
  btn.setAttribute("aria-label", `Actions for ${entry.name}`);
  btn.innerHTML = `<svg class="icon-svg" aria-hidden="true"><use href="#i-more"></use></svg>`;
  return btn;
}

function createRow(entry) {
  const row = document.createElement("div");
  row.className = "tree-item";
  row.setAttribute("role", "treeitem");
  row.dataset.path = entry.path;
  row.dataset.type = entry.type;
  // On touch screens a long press must not start a drag.
  if (entry.type === "file" && !window.matchMedia("(pointer: coarse)").matches) {
    row.draggable = true;
    row.setAttribute("draggable", "true");
  }

  if (entry.type === "file" && entry.path === state.activeFile) row.classList.add("active");
  if (entry.type === "dir" && entry.path === normalizeDir(state.selectedDir || "")) row.classList.add("selected");

  const icon = document.createElement("div");
  icon.className = "icon";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${iconFor(entry)}`);
  svg.appendChild(use);
  icon.appendChild(svg);

  const name = document.createElement("div");
  name.className = "name";
  name.textContent = entry.name;

  row.append(icon, name, createRowMenuBtn(entry));
  return row;
}

function renderTree() {
  if (state.filter.trim()) {
    renderSearchResults();
    return;
  }
  treeEl.innerHTML = "";
  const frag = document.createDocumentFragment();

  const renderDirChildren = (dir, container) => {
    for (const entry of state.childrenByDir.get(dir) || []) {
      container.appendChild(createRow(entry));
      if (entry.type !== "dir") continue;
      const childrenWrap = document.createElement("div");
      childrenWrap.className = "tree-children";
      childrenWrap.hidden = !state.expandedDirs.has(entry.path);
      container.appendChild(childrenWrap);
      if (state.expandedDirs.has(entry.path)) renderDirChildren(entry.path, childrenWrap);
    }
  };

  renderDirChildren("", frag);
  treeEl.appendChild(frag);
}

let searchTimer = null;
let searchRun = 0;

function runSearchSoon(delay = 150) {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void runSearch(), delay);
}

async function runSearch() {
  const run = ++searchRun;
  const query = state.filter.trim();
  window.clearTimeout(searchTimer);
  if (!query) {
    state.search = null;
    renderTree();
    return;
  }
  const isCurrent = () => run === searchRun;
  let found;
  try {
    found =
      state.mode === "server"
        ? await apiGet(`/api/search?q=${encodeURIComponent(query)}`)
        : await searchInBrowser(query, isCurrent);
  } catch (err) {
    found = { results: [], total: 0, contents: true, error: err.message };
  }
  if (!isCurrent()) return;
  state.search = { query, ...found };
  renderTree();
  if (found.indexing) runSearchSoon(2000);
}

// Browser, Demo and Dropbox modes have no server-side index. Reading every note from Dropbox
// would mean one download each, so there only names are searched.
async function searchInBrowser(query, isCurrent) {
  const terms = vaultSearch.parseQuery(query);
  const contents = state.mode !== "dropbox";
  const inName = [];
  const inText = [];
  const pending = terms.length ? [""] : [];
  while (pending.length && isCurrent()) {
    for (const entry of await listDir(pending.pop())) {
      if (!isCurrent()) break;
      if (entry.type === "dir") pending.push(entry.path);
      const isNote = entry.type === "file" && entry.name.toLowerCase().endsWith(".md");
      const text = contents && isNote ? await readFile(entry.path).catch(() => null) : null;
      const match = vaultSearch.matches(terms, entry.path, text);
      if (!match || (entry.type === "dir" && !match.inName)) continue;
      const result = { ...entry, snippet: text === null ? null : vaultSearch.makeSnippet(text, terms) };
      (match.inName ? inName : inText).push(result);
    }
  }
  const byPath = (a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "dir" ? -1 : 1);
  const results = [...inName.sort(byPath), ...inText.sort(byPath)];
  return { results: results.slice(0, 50), total: results.length, contents };
}

function renderSearchResults() {
  const { search } = state;
  const note = document.createElement("div");
  note.className = "search-note";
  note.setAttribute("role", "status");
  const messages = [];
  if (!search) messages.push("Searching…");
  else if (search.error) messages.push(`Search failed: ${search.error}`);
  else {
    const { results, total } = search;
    if (!total) messages.push("No notes found.");
    else messages.push(total > results.length ? `Showing ${results.length} of ${total} results.` : `${total} result${total === 1 ? "" : "s"}.`);
    if (search.indexing) messages.push(`Still reading your notes (${search.indexed} so far), so some may be missing.`);
    if (!search.contents) messages.push("Only file names are searched here.");
  }
  note.textContent = messages.join(" ");
  treeEl.replaceChildren(note);

  for (const result of search?.results || []) {
    const row = createRow(result);
    row.classList.add("search-result");
    const text = document.createElement("div");
    text.className = "result-text";
    const nameEl = row.querySelector(".name");
    nameEl.replaceWith(text);
    text.append(nameEl);
    const folder = parentDirOf(result.path);
    if (folder) {
      const where = document.createElement("div");
      where.className = "result-folder";
      where.textContent = folder;
      text.append(where);
    }
    if (result.snippet) text.append(createSnippet(result.snippet));
    treeEl.append(row);
  }
}

function setSearch(query) {
  searchEl.value = query;
  state.filter = query;
  state.search = null;
  renderTree();
  void runSearch();
}

// Shows where the words of the current search are in the note that was just opened.
function revealSearchMatches() {
  const terms = vaultSearch.parseQuery(state.filter).filter((t) => t.type === "text" && !t.exclude);
  if (!terms.length || previewEl.hidden) return;
  const ranges = [];
  const walker = document.createTreeWalker(previewEl, NodeFilter.SHOW_TEXT);
  while (walker.nextNode() && ranges.length < 500) {
    const node = walker.currentNode;
    if (node.parentElement.closest(".properties, .diagram, .backlinks")) continue;
    for (const term of terms) {
      for (const found of node.data.matchAll(vaultSearch.termPattern(term, "giu"))) {
        const range = document.createRange();
        range.setStart(node, found.index + found[1].length);
        range.setEnd(node, found.index + found[0].length);
        ranges.push(range);
      }
    }
  }
  if (window.Highlight && CSS.highlights) CSS.highlights.set("search-match", new Highlight(...ranges));
  const first = ranges.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b))[0];
  if (first) scrollPreviewTo(first.startContainer.parentElement, "center");
}

// A folder in the results: leave the search and show it in the tree.
async function showFolderInTree(dir) {
  const parts = splitPath(dir);
  for (let n = 1; n <= parts.length; n += 1) {
    const parent = parts.slice(0, n).join("/");
    await ensureDirLoaded(parent);
    state.expandedDirs.add(parent);
  }
  state.selectedDir = dir;
  setSearch("");
  treeEl.querySelector(".tree-item.selected")?.scrollIntoView({ block: "center" });
}

async function toggleDir(dir) {
  const d = normalizeDir(dir);
  if (state.expandedDirs.has(d)) {
    state.expandedDirs.delete(d);
    renderTree();
    return;
  }
  setStatus(`Loading: ${d || "/"}`);
  await ensureDirLoaded(d);
  state.expandedDirs.add(d);
  setStatus("Ready.");
  renderTree();
}

async function openFile(filePath) {
  if (!filePath) return;
  if (!(await leaveCurrentNote())) return;
  setStatus(`Opening: ${filePath}`);
  let content = await readFile(filePath);
  // The current note stays editable while the next one loads.
  if (state.dirty) {
    if (!(await leaveCurrentNote())) return;
    if (state.activeFile === filePath) content = editorEl.value;
  }
  state.activeFile = filePath;
  state.selectedDir = parentDirOf(filePath);
  state.activeFileContent = content;
  editorEl.value = content;
  editorEl.setSelectionRange(0, 0);
  editorEl.scrollTop = 0;
  setActivePath(filePath);
  setDirty(false);
  showPane("note");
  showPreview();
  previewEl.scrollTop = 0;
  setStatus("Ready.");
  renderTree();
}

// Vault writes run one at a time, so a save can't overlap another save, or
// recreate a file that is being moved or deleted.
let vaultQueue = Promise.resolve();

function runExclusive(fn) {
  const run = vaultQueue.then(fn);
  vaultQueue = run.catch(() => {});
  return run;
}

// Only call from inside runExclusive().
async function writeActiveFile() {
  const path = state.activeFile;
  if (!path || !state.dirty) return;
  const content = editorEl.value;
  await writeFile(path, content);
  if (state.activeFile !== path) return;
  // Text typed while the write was in flight is still unsaved.
  state.activeFileContent = content;
  setDirty(editorEl.value !== content);
  if (state.dirty) scheduleAutosave();
}

async function saveCurrent() {
  if (!state.activeFile) return;
  clearAutosaveTimer();
  setStatus("Saving…");
  await runExclusive(writeActiveFile);
  setStatus("Saved.");
}

// Saves pending edits before another note (or none) is shown.
async function leaveCurrentNote() {
  try {
    while (state.dirty) await saveCurrent();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
    if (!confirm("Your changes could not be saved. Continue without saving?")) return false;
    setDirty(false);
  }
  clearAutosaveTimer();
  return true;
}

function clearAutosaveTimer() {
  if (state.autosaveTimer) window.clearTimeout(state.autosaveTimer);
  state.autosaveTimer = null;
}

function scheduleAutosave() {
  if (!state.activeFile) return;
  if (!state.dirty) return;
  clearAutosaveTimer();
  state.autosaveTimer = window.setTimeout(() => {
    state.autosaveTimer = null;
    void autosaveNow();
  }, AUTOSAVE_DELAY_MS);
}

async function autosaveNow() {
  if (!state.activeFile || !state.dirty) return;
  try {
    setStatus("Auto-saving…");
    await runExclusive(writeActiveFile);
    setStatus("Auto-saved.");
  } catch (err) {
    setStatus(`Auto-save error: ${err.message}`);
  }
}

function showPrompt({ title, label, help, placeholder, value }) {
  promptTitle.textContent = title;
  promptLabel.textContent = label;
  promptHelp.textContent = help || "";
  promptInput.value = value || "";
  promptInput.placeholder = placeholder || "";
  promptDialog.returnValue = ""; // Esc keeps the previous value otherwise
  promptDialog.showModal();
  promptInput.focus();
  const len = promptInput.value.length;
  if (promptInput.value.endsWith("/")) {
    promptInput.setSelectionRange(len, len);
  } else {
    promptInput.select();
  }
  return new Promise((resolve) => {
    const onKeyDown = (e) => {
      if (e.isComposing) return;
      if (e.key !== "Enter") return;
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      promptDialog.close("ok");
    };
    promptInput.addEventListener("keydown", onKeyDown);
    promptDialog.addEventListener(
      "close",
      () => {
        promptInput.removeEventListener("keydown", onKeyDown);
        const ok = promptDialog.returnValue === "ok";
        resolve(ok ? promptInput.value : null);
      },
      { once: true }
    );
  });
}

function dropboxDisplayPath(pathStr) {
  return pathStr ? pathStr : "/";
}

function dropboxParentPath(pathStr) {
  const s = normalizeDropboxRootPath(pathStr);
  if (!s) return "";
  const idx = s.lastIndexOf("/");
  if (idx <= 0) return "";
  return s.slice(0, idx);
}

function dropboxJoinPath(parentPath, childName) {
  const base = normalizeDropboxRootPath(parentPath);
  const name = (childName ?? "").toString().trim().replaceAll("\\", "/");
  if (!name) return base;
  if (name.startsWith("/")) return normalizeDropboxRootPath(name);
  return normalizeDropboxRootPath(base ? `${base}/${name}` : `/${name}`);
}

function dropboxPathSegments(pathStr) {
  const s = normalizeDropboxRootPath(pathStr);
  if (!s) return [];
  return s.replaceAll(/^\/+/g, "").split("/").filter(Boolean);
}

function renderDropboxBreadcrumb(currentPath, { onNavigate }) {
  if (!dropboxPathBreadcrumb) return;
  const crumbs = [{ label: "/", path: "" }];
  const segments = dropboxPathSegments(currentPath);
  let acc = "";
  for (const seg of segments) {
    acc = dropboxJoinPath(acc, seg);
    crumbs.push({ label: seg, path: acc });
  }

  dropboxPathBreadcrumb.innerHTML = "";
  for (const c of crumbs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dbx-crumb";
    btn.textContent = c.label;
    btn.addEventListener("click", () => onNavigate?.(c.path));
    dropboxPathBreadcrumb.appendChild(btn);
  }
}

function showDropboxPathPicker({ initialPath } = {}) {
  if (!dropboxPathDialog || !dropboxPathInput || !dropboxPathList) {
    return showPrompt({
      title: "Dropbox vault",
      label: "Folder path in Dropbox (optional)",
      help: "Example: /Apps/ObsidianVault (leave empty for root).",
      placeholder: "/Apps/ObsidianVault",
      value: initialPath || ""
    }).then((v) => (v === null ? null : normalizeDropboxRootPath(v)));
  }

  const form = dropboxPathDialog.querySelector("form");
  const selectBtn = dropboxPathSelectBtn || dropboxPathDialog.querySelector("#dropboxPathSelectBtn");
  let currentPath = normalizeDropboxRootPath(initialPath);
  let selectedPath = currentPath;
  let chosenPath = null;
  let busy = false;
  let lastError = "";

  function setHelp(text) {
    if (!dropboxPathHelp) return;
    dropboxPathHelp.textContent = text;
  }

  function setInput(pathStr) {
    dropboxPathInput.value = dropboxDisplayPath(pathStr);
  }

  function setSelected(nextSelected) {
    selectedPath = normalizeDropboxRootPath(nextSelected);
    for (const el of dropboxPathList.querySelectorAll(".dbx-item")) {
      const p = normalizeDropboxRootPath(el.dataset.path || "");
      el.classList.toggle("selected", p === selectedPath);
    }
    setInput(selectedPath);
  }

  function renderItems(entries) {
    dropboxPathList.innerHTML = "";

    if (lastError) {
      const msg = document.createElement("div");
      msg.className = "dbx-item dbx-muted";
      msg.textContent = lastError;
      dropboxPathList.appendChild(msg);
      return;
    }

    if (!entries.length) {
      const msg = document.createElement("div");
      msg.className = "dbx-item dbx-muted";
      msg.textContent = "No subfolders.";
      dropboxPathList.appendChild(msg);
      return;
    }

    for (const f of entries) {
      const item = document.createElement("div");
      item.className = "dbx-item";
      item.setAttribute("role", "option");
      item.dataset.path = f.path;

      const icon = document.createElement("div");
      icon.className = "dbx-item-icon";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("class", "icon-svg");
      svg.setAttribute("aria-hidden", "true");
      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", "#i-chevron-right");
      svg.appendChild(use);
      icon.appendChild(svg);

      const name = document.createElement("div");
      name.className = "dbx-item-name";
      name.textContent = f.name;

      item.appendChild(icon);
      item.appendChild(name);

      item.addEventListener("click", () => setSelected(f.path));
      item.addEventListener("dblclick", async () => {
        if (busy) return;
        currentPath = normalizeDropboxRootPath(f.path);
        lastError = "";
        setInput(currentPath);
        setSelected(currentPath);
        await load();
      });

      dropboxPathList.appendChild(item);
    }

    setSelected(selectedPath);
  }

  async function load() {
    busy = true;
    setHelp("Loading folders…");
    if (dropboxPathUpBtn) dropboxPathUpBtn.disabled = currentPath === "";
    if (dropboxPathNewBtn) dropboxPathNewBtn.disabled = true;
    dropboxPathList.innerHTML = "";

    try {
      const data = await dropboxApiJson("list", { path: currentPath });
      const folders = (data?.entries || [])
        .filter((e) => e && typeof e === "object" && e[".tag"] === "folder")
        .map((e) => ({
          name: (e.name || "").toString(),
          path: normalizeDropboxRootPath((e.path_display || e.path_lower || "").toString())
        }))
        .filter((e) => e.name && typeof e.path === "string")
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

      lastError = "";
      renderDropboxBreadcrumb(currentPath, {
        onNavigate: async (p) => {
          if (busy) return;
          currentPath = normalizeDropboxRootPath(p);
          lastError = "";
          setInput(currentPath);
          setSelected(currentPath);
          await load();
        }
      });
      renderItems(folders);
      setHelp("Select a folder for your vault (this is a Dropbox path, not a local path).");
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      lastError = `Error: ${msg}`;
      renderDropboxBreadcrumb(currentPath, { onNavigate: () => {} });
      renderItems([]);
      setHelp("Could not list folders.");
    } finally {
      busy = false;
      if (dropboxPathUpBtn) dropboxPathUpBtn.disabled = currentPath === "";
      if (dropboxPathNewBtn) dropboxPathNewBtn.disabled = false;
    }
  }

  async function ensureFolderExists(targetPath) {
    try {
      await dropboxApiJson("list", { path: targetPath });
      return true;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (targetPath && msg.includes("path/not_found")) {
        const create = confirm(`Dropbox folder not found:\n${targetPath}\n\nCreate it?`);
        if (!create) return false;
        await dropboxApiJson("mkdir", { path: targetPath });
        await dropboxApiJson("list", { path: targetPath });
        return true;
      }
      alert(`Dropbox folder error:\n${msg}`);
      return false;
    }
  }

  dropboxPathDialog.showModal();
  renderDropboxBreadcrumb(currentPath, { onNavigate: () => {} });
  setInput(currentPath);
  setSelected(currentPath);
  dropboxPathInput.focus();
  const len = dropboxPathInput.value.length;
  dropboxPathInput.setSelectionRange(len, len);

  load().catch(() => {});

  return new Promise((resolve) => {
    const attemptSelect = async () => {
      if (busy) return;
      const raw = dropboxPathInput.value;
      const target = normalizeDropboxRootPath(raw === "/" ? "" : raw);
      const ok = await ensureFolderExists(target);
      if (!ok) return;
      chosenPath = target;
      dropboxPathDialog.close("ok");
    };

    const onUp = async () => {
      if (busy) return;
      currentPath = dropboxParentPath(currentPath);
      lastError = "";
      setInput(currentPath);
      setSelected(currentPath);
      await load();
    };

    const onNew = async () => {
      if (busy) return;
      const name = await showPrompt({
        title: "New Dropbox folder",
        label: "Folder name",
        help: `Create a folder under ${dropboxDisplayPath(currentPath)}`,
        placeholder: "New folder",
        value: ""
      });
      if (!name) return;
      const newPath = dropboxJoinPath(currentPath, name);
      try {
        await dropboxApiJson("mkdir", { path: newPath });
        currentPath = normalizeDropboxRootPath(newPath);
        lastError = "";
        setInput(currentPath);
        setSelected(currentPath);
        await load();
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        alert(`Failed to create folder:\n${msg}`);
      }
    };

    const onInput = () => {
      const raw = dropboxPathInput.value;
      const normalized = normalizeDropboxRootPath(raw === "/" ? "" : raw);
      selectedPath = normalized;
    };

    const onSubmit = async (e) => {
      const submitter = e.submitter;
      const rv = (submitter?.getAttribute?.("value") || "").toString();
      if (rv !== "ok") return;
      e.preventDefault();
      await attemptSelect();
    };

    const onKeyDown = async (e) => {
      if (e.isComposing) return;
      if (e.key !== "Enter") return;
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      if (selectBtn) {
        selectBtn.focus();
      }
      await attemptSelect();
    };

    dropboxPathUpBtn?.addEventListener("click", onUp);
    dropboxPathNewBtn?.addEventListener("click", onNew);
    dropboxPathInput.addEventListener("input", onInput);
    dropboxPathInput.addEventListener("keydown", onKeyDown);
    form?.addEventListener("submit", onSubmit);

    dropboxPathDialog.addEventListener(
      "close",
      () => {
        dropboxPathUpBtn?.removeEventListener("click", onUp);
        dropboxPathNewBtn?.removeEventListener("click", onNew);
        dropboxPathInput.removeEventListener("input", onInput);
        dropboxPathInput.removeEventListener("keydown", onKeyDown);
        form?.removeEventListener("submit", onSubmit);
        const ok = dropboxPathDialog.returnValue === "ok";
        resolve(ok ? chosenPath ?? selectedPath : null);
      },
      { once: true }
    );
  });
}

function parentDirOf(pathStr) {
  const s = (pathStr || "").replaceAll(/\/+$/g, "");
  const idx = s.lastIndexOf("/");
  return idx === -1 ? "" : s.slice(0, idx);
}

function setSelectedDir(dirRel) {
  state.selectedDir = normalizeDir(dirRel);
  renderTree();
}

function clearActiveFile() {
  clearAutosaveTimer();
  state.activeFile = null;
  state.activeFileContent = "";
  editorEl.value = "";
  setActivePath("");
  setDirty(false);
  showPane("files");
  showPreview();
}

async function selectFolder(dirRel) {
  if (!(await leaveCurrentNote())) return;
  if (state.activeFile) clearActiveFile();
  setSelectedDir(dirRel);
  setStatus("Ready.");
}

async function createFolder() {
  const base = normalizeDir((state.selectedDir ?? (state.activeFile ? parentDirOf(state.activeFile) : "")) || "");
  const rel = await showPrompt({
    title: "New folder",
    label: "Path (relative to the vault)",
    help: "Example: Notes/Projects",
    placeholder: base ? `${base}/New folder` : "New folder",
    value: base ? `${base}/` : ""
  });
  if (!rel) return;
  setStatus("Creating folder…");
  await mkdir(rel);
  invalidateFileIndex();
  const parent = parentDirOf(rel);
  state.childrenByDir.delete(parent);
  await ensureDirLoaded(parent);
  state.expandedDirs.add(parent);
  setStatus("Folder created.");
  renderTree();
}

async function createFile() {
  const base = normalizeDir((state.selectedDir ?? (state.activeFile ? parentDirOf(state.activeFile) : "")) || "");
  const rel = await showPrompt({
    title: "New file",
    label: "Path (relative to the vault)",
    help: "Example: Notes/my-note.md",
    placeholder: base ? `${base}/new.md` : "new.md",
    value: base ? `${base}/` : ""
  });
  if (!rel) return;
  const trimmed = rel.trim();
  const baseName = basenameOf(trimmed);
  const lower = trimmed.toLowerCase();
  let finalPath = trimmed;

  if (!lower.endsWith(".md")) {
    if (baseName.includes(".")) {
      alert("Only .md files are allowed.");
      setStatus("Error: only .md files are allowed.");
      return;
    }
    finalPath = `${trimmed}.md`;
  }

  setStatus("Creating file…");
  await writeFile(finalPath, "");
  invalidateFileIndex();
  const parent = parentDirOf(finalPath);
  state.childrenByDir.delete(parent);
  await ensureDirLoaded(parent);
  state.expandedDirs.add(parent);
  setStatus("File created.");
  renderTree();
  await openFile(finalPath);
  if (state.activeFile === finalPath) startEditing();
}

treeEl.addEventListener("click", async (e) => {
  const row = e.target.closest(".tree-item");
  if (!row) return;
  const type = row.dataset.type;
  const p = row.dataset.path;
  const menuBtn = e.target.closest(".row-menu");
  if (menuBtn) {
    e.stopPropagation(); // A click anywhere else closes the menu.
    const rect = menuBtn.getBoundingClientRect();
    showContextMenu({ x: rect.right, y: rect.bottom, path: p, type });
    return;
  }
  const clickedIcon = Boolean(e.target.closest(".icon"));
  try {
    if (state.filter.trim()) {
      if (type === "dir") await showFolderInTree(p);
      else {
        await openFile(p);
        if (state.activeFile === p) revealSearchMatches();
      }
      return;
    }
    if (type === "dir") {
      if (narrowScreen.matches) {
        // The whole row opens the folder, and the open note stays open.
        state.selectedDir = normalizeDir(p);
        await toggleDir(p);
      } else if (clickedIcon) await toggleDir(p);
      else await selectFolder(p);
      return;
    }
    await openFile(p);
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
});

// Reloads every open folder, dropping the ones that no longer exist.
async function reloadTree() {
  state.childrenByDir = new Map();
  await ensureDirLoaded("");
  await Promise.all(
    [...state.expandedDirs].map((dir) => ensureDirLoaded(dir).catch(() => state.expandedDirs.delete(dir)))
  );
}

// Moves or renames a file or folder, and keeps the open note and tree in step.
// Resolves to a sentence about updated links, or "".
async function moveEntry(from, to, type) {
  let links = null;
  await runExclusive(async () => {
    await writeActiveFile();
    const remap = (p) => (p === from || p?.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
    links = await (type === "dir" ? moveDirPath : moveFilePath)(from, to, remap(state.activeFile));

    state.expandedDirs = new Set([...state.expandedDirs].map(remap));
    state.selectedDir = remap(state.selectedDir);
    const active = remap(state.activeFile);
    if (active !== state.activeFile) {
      state.activeFile = active;
      setActivePath(active, { replace: true });
    }
    if (links?.open) await updateOpenLinks(links.open);
  });
  invalidateFileIndex();
  const parts = splitPath(parentDirOf(to));
  for (let i = 1; i <= parts.length; i++) state.expandedDirs.add(parts.slice(0, i).join("/"));
  await reloadTree();
  renderTree();
  if (!links) return "";
  const notes = (n) => `${n} note${n === 1 ? "" : "s"}`;
  const updated = links.updated ? ` Updated links in ${notes(links.updated)}.` : "";
  return links.failed ? `${updated} Links that could not be updated: ${links.failed}.` : updated;
}

// The server changed links in the open note. Makes the same change here, so text typed meanwhile is kept.
async function updateOpenLinks(changes) {
  const { selectionStart, scrollTop } = editorEl;
  const before = vaultSearch.rewriteLinks(editorEl.value.slice(0, selectionStart), changes).length;
  editorEl.value = vaultSearch.rewriteLinks(editorEl.value, changes);
  editorEl.setSelectionRange(before, before);
  editorEl.scrollTop = scrollTop;
  state.activeFileContent = vaultSearch.rewriteLinks(state.activeFileContent, changes);
  setDirty(editorEl.value !== state.activeFileContent);
  if (isEditing()) return;
  const top = previewEl.scrollTop;
  showPreview();
  previewEl.scrollTop = top;
}

// Resolves to a folder path ("" is the vault root), or null when cancelled.
function showFolderPicker({ title, initialDir, excludeDir }) {
  let loadId = 0;

  const navigate = async (dir) => {
    const id = ++loadId;
    moveInput.value = dir;
    const parts = splitPath(dir);
    moveBreadcrumb.replaceChildren(
      ...["Vault", ...parts].map((label, i) => {
        const crumb = document.createElement("button");
        crumb.type = "button";
        crumb.className = "dbx-crumb";
        crumb.textContent = label;
        crumb.addEventListener("click", () => void navigate(parts.slice(0, i).join("/")));
        return crumb;
      })
    );
    const message = (text) => {
      const el = document.createElement("div");
      el.className = "dbx-item dbx-muted";
      el.textContent = text;
      moveList.replaceChildren(el);
    };
    message("Loading…");
    try {
      const folders = (await listDir(dir)).filter((e) => e.type === "dir" && e.path !== excludeDir);
      if (id !== loadId) return;
      if (!folders.length) return message("No subfolders.");
      moveList.replaceChildren(
        ...folders.map((f) => {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "dbx-item move-item";
          item.textContent = f.name;
          item.addEventListener("click", () => void navigate(f.path));
          return item;
        })
      );
    } catch (err) {
      if (id === loadId) message(`Error: ${err.message}`);
    }
  };

  moveTitle.textContent = title;
  moveDialog.returnValue = ""; // Esc keeps the previous value otherwise
  moveDialog.showModal();
  void navigate(normalizeDir(initialDir));
  // On touch screens, focusing the field would cover the folder list with the keyboard.
  if (window.matchMedia("(pointer: coarse)").matches) moveDialog.querySelector(".btn-primary").focus();
  else moveInput.focus();

  return new Promise((resolve) => {
    const onKeyDown = (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      moveDialog.close("ok");
    };
    moveInput.addEventListener("keydown", onKeyDown);
    moveDialog.addEventListener(
      "close",
      () => {
        loadId += 1;
        moveInput.removeEventListener("keydown", onKeyDown);
        resolve(moveDialog.returnValue === "ok" ? splitPath(moveInput.value).join("/") : null);
      },
      { once: true }
    );
  });
}

async function promptMove(from, type) {
  const name = basenameOf(from);
  const dir = await showFolderPicker({
    title: `Move ${name}`,
    initialDir: parentDirOf(from),
    excludeDir: type === "dir" ? from : null
  });
  if (dir === null) return;
  const to = joinPath(dir, name);
  if (to === from) {
    setStatus("No move.");
    return;
  }
  if (dir.split("/").some((p) => p === "." || p === "..")) throw new Error("Invalid folder path");
  if (type === "dir" && `${dir}/`.startsWith(`${from}/`)) throw new Error("Can't move a folder into itself");
  setStatus("Moving…");
  if (dir) await mkdir(dir);
  const links = await moveEntry(from, to, type);
  setStatus(`Moved to ${dir || "the vault root"}.${links}`);
}

function clearDropTargets() {
  treeEl.querySelectorAll(".tree-item.drop-target").forEach((el) => el.classList.remove("drop-target"));
}

treeEl.addEventListener("dragstart", (e) => {
  const row = e.target.closest(".tree-item");
  if (!row) return;
  if (row.dataset.type !== "file") return;
  state.draggingPath = row.dataset.path;
  const dt = e.dataTransfer;
  if (!dt) return;
  dt.effectAllowed = "move";
  try {
    dt.setData("text/plain", row.dataset.path);
  } catch {}
  try {
    dt.setData("text", row.dataset.path);
  } catch {}
  try {
    dt.setData("application/x-obsidian-web-path", row.dataset.path);
  } catch {}
});

treeEl.addEventListener("dragend", () => {
  state.draggingPath = null;
  clearDropTargets();
});

treeEl.addEventListener("dragenter", (e) => {
  if (!state.draggingPath) return;
  e.preventDefault();
});

treeEl.addEventListener("dragover", (e) => {
  const draggingPath = state.draggingPath;
  if (!draggingPath) return;
  const row = e.target.closest(".tree-item");
  if (row) {
    const targetType = row.dataset.type;
    if (targetType !== "dir" && targetType !== "file") return;
    clearDropTargets();
    row.classList.add("drop-target");
  }
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
});

treeEl.addEventListener("dragleave", (e) => {
  const row = e.target.closest(".tree-item");
  if (!row) return;
  row.classList.remove("drop-target");
});

treeEl.addEventListener("drop", async (e) => {
  const row = e.target.closest(".tree-item");
  e.preventDefault();
  clearDropTargets();
  const from = state.draggingPath;
  if (!from) return;

  let targetDir = "";
  if (row) {
    if (row.dataset.type !== "dir" && row.dataset.type !== "file") return;
    targetDir = row.dataset.type === "dir" ? row.dataset.path : parentDirOf(row.dataset.path);
  } else {
    targetDir = state.selectedDir || "";
  }

  const to = joinPath(normalizeDir(targetDir), basenameOf(from));
  if (to === from) {
    setStatus("No move.");
    return;
  }

  try {
    const ok = confirm(`Move\n\n${from}\n\n→ ${to}\n\nConfirm?`);
    if (!ok) return;
    setStatus("Moving…");
    const links = await moveEntry(from, to, "file");
    setStatus(`Moved.${links}`);
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  } finally {
    state.draggingPath = null;
  }
});

editorEl.addEventListener("input", () => {
  if (!state.activeFile) return;
  setDirty(editorEl.value !== state.activeFileContent);
  if (state.dirty) scheduleAutosave();
});

const suggestEl = document.getElementById("suggest");
let suggestRun = 0;
let suggestions = []; // { path, target }
let suggestIndex = 0;

// The start of a link the cursor is in: "[[" and what has been typed since.
function linkBeingTyped() {
  if (editorEl.selectionStart !== editorEl.selectionEnd) return null;
  const caret = editorEl.selectionStart;
  const typed = editorEl.value.slice(Math.max(0, caret - 200), caret).match(/\[\[([^[\]\n#|]*)$/);
  return typed ? { start: caret - typed[1].length, caret, query: typed[1] } : null;
}

async function suggestLinks() {
  const run = ++suggestRun;
  const typed = linkBeingTyped();
  if (!typed) return hideSuggestions();
  const from = state.activeFile;
  let found;
  try {
    if (state.mode === "server") found = await apiGet(`/api/names?${new URLSearchParams({ q: typed.query.trim(), from })}`);
    found ??= await suggestFromFileIndex(typed.query.trim().toLowerCase(), from);
  } catch {
    found = [];
  }
  if (run !== suggestRun) return;
  suggestions = found;
  suggestIndex = 0;
  if (!found.length || !isEditing()) return hideSuggestions();
  suggestEl.replaceChildren(
    ...found.map(({ path }, i) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "context-item";
      item.setAttribute("role", "option");
      item.tabIndex = -1;
      const name = document.createElement("div");
      name.textContent = stripMdExtension(basenameOf(path));
      const folder = document.createElement("div");
      folder.className = "result-folder";
      folder.textContent = parentDirOf(path);
      item.append(name, folder);
      // Keeps the cursor, and the keyboard on phones, in the text.
      item.addEventListener("pointerdown", (e) => e.preventDefault());
      item.addEventListener("mousedown", (e) => e.preventDefault());
      item.addEventListener("click", () => insertSuggestion(i));
      return item;
    })
  );
  suggestEl.hidden = false;
  markSuggestion();
  placeSuggestions(typed.start);
}

async function suggestFromFileIndex(query, from) {
  const index = await ensureFileIndex();
  const starts = [];
  const contains = [];
  for (const [key, paths] of index) {
    const at = key.indexOf(query);
    if (at === -1) continue;
    for (const path of paths) {
      if (!path.toLowerCase().endsWith(".md")) continue;
      const target = vaultSearch.wikiTarget(from, path, paths);
      if (target) (at === 0 ? starts : contains).push({ path, target });
    }
  }
  return [...starts, ...contains].slice(0, 8);
}

function hideSuggestions() {
  suggestRun += 1;
  suggestEl.hidden = true;
}

function markSuggestion() {
  [...suggestEl.children].forEach((item, i) => item.setAttribute("aria-selected", String(i === suggestIndex)));
  suggestEl.children[suggestIndex]?.scrollIntoView({ block: "nearest" });
}

// A text field can't tell where a character is, so an invisible copy of it is measured.
function placeSuggestions(position) {
  const style = getComputedStyle(editorEl);
  const copy = document.createElement("div");
  for (const name of ["font", "letterSpacing", "lineHeight", "padding", "borderWidth", "tabSize", "boxSizing"]) copy.style[name] = style[name];
  Object.assign(copy.style, {
    position: "absolute",
    visibility: "hidden",
    borderStyle: "solid",
    whiteSpace: "pre-wrap",
    overflowWrap: "break-word",
    width: `${editorEl.clientWidth + editorEl.clientLeft * 2}px`
  });
  copy.textContent = editorEl.value.slice(0, position);
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  copy.append(marker);
  document.body.append(copy);
  const { offsetLeft, offsetTop, offsetHeight } = marker;
  copy.remove();
  const box = editorEl.getBoundingClientRect();
  const visible = window.visualViewport;
  const bottom = visible ? visible.offsetTop + visible.height : window.innerHeight;
  const top = box.top + offsetTop - editorEl.scrollTop;
  const below = top + offsetHeight + 4;
  const { offsetWidth: width, offsetHeight: height } = suggestEl;
  suggestEl.style.left = `${Math.max(8, Math.min(box.left + offsetLeft, window.innerWidth - width - 8))}px`;
  suggestEl.style.top = `${below + height > bottom ? Math.max(8, top - height - 4) : below}px`;
}

function insertSuggestion(i) {
  const typed = linkBeingTyped();
  const chosen = suggestions[i];
  hideSuggestions();
  if (!typed || !chosen) return;
  const closed = editorEl.value.startsWith("]]", typed.caret);
  editorEl.focus({ preventScroll: true });
  editorEl.setSelectionRange(typed.start, typed.caret + (closed ? 2 : 0));
  const text = `${chosen.target}]]`;
  // Unlike setting the value, this can be undone with Ctrl+Z.
  if (!document.execCommand("insertText", false, text)) {
    editorEl.setRangeText(text, editorEl.selectionStart, editorEl.selectionEnd, "end");
    editorEl.dispatchEvent(new Event("input"));
  }
  hideSuggestions();
}

editorEl.addEventListener("input", () => void suggestLinks());
editorEl.addEventListener("blur", hideSuggestions);
editorEl.addEventListener("scroll", hideSuggestions);
editorEl.addEventListener("click", hideSuggestions);

editorEl.addEventListener("keydown", (e) => {
  if (suggestEl.hidden || e.isComposing) return;
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step) {
    suggestIndex = (suggestIndex + step + suggestions.length) % suggestions.length;
    markSuggestion();
  } else if (e.key === "Enter" || e.key === "Tab") insertSuggestion(suggestIndex);
  else {
    if (e.key === "Escape" || e.key.startsWith("Arrow")) hideSuggestions();
    if (e.key !== "Escape") return;
  }
  e.preventDefault();
  e.stopImmediatePropagation();
});

editorEl.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing) return;
  e.preventDefault();
  void toggleEditing();
});

async function toggleEditing() {
  try {
    if (isEditing()) await stopEditing();
    else startEditing();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
}

editBtn.addEventListener("click", () => void toggleEditing());

previewEl.addEventListener("click", (e) => {
  if (!e.target.closest(".properties > summary")) return;
  try {
    localStorage.setItem("propertiesOpen", String(!e.target.closest(".properties").open));
  } catch {}
});

// Ticks a checkbox in the note's text. The file is read again first, because it may have been
// changed somewhere else since it was opened.
async function toggleTask(input) {
  const path = state.activeFile;
  const checked = input.checked;
  const lineNumber = Number(input.dataset.line);
  const normalize = (text) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  try {
    await runExclusive(async () => {
      await writeActiveFile();
      const latest = await readFile(path);
      if (state.activeFile !== path || isEditing()) return;
      const parts = latest.split(/(\r\n|\r|\n)/); // lines, with their line endings in between
      const shown = editorEl.value.split("\n")[lineNumber];
      const changedElsewhere = normalize(latest) !== editorEl.value;
      const canTick = parts[lineNumber * 2] === shown && TASK_LINE.test(shown);
      if (canTick) {
        parts[lineNumber * 2] = shown.replace(TASK_LINE, `$1${checked ? "x" : " "}$3`);
        await writeFile(path, parts.join(""));
        if (state.activeFile !== path) return;
      }
      const content = canTick ? parts.join("") : latest;
      editorEl.value = content;
      state.activeFileContent = content;
      setDirty(false);
      input.closest("li").classList.toggle("done", checked);
      if (changedElsewhere) {
        const top = previewEl.scrollTop;
        showPreview();
        previewEl.scrollTop = top;
      }
      setStatus(canTick ? "Saved." : "This note was changed somewhere else and has been reloaded. Try again.");
    });
  } catch (err) {
    input.checked = !checked;
    setStatus(`Error: ${err.message}`);
  }
}

previewEl.addEventListener("click", async (e) => {
  const copyBtn = e.target.closest(".diagram-copy");
  if (copyBtn) {
    try {
      await navigator.clipboard.writeText(decodeURIComponent(copyBtn.closest("[data-mermaid]").dataset.mermaid));
      setStatus("Diagram source copied.");
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
    return;
  }
  if (e.target.matches("input[data-line]")) {
    await toggleTask(e.target);
    return;
  }
  const tag = e.target.closest("[data-tag]");
  if (tag) {
    showPane("files");
    setSearch(`tag:${tag.dataset.tag}`);
    return;
  }
  const a = e.target.closest("a");
  // Ctrl or Cmd click opens a new tab, as with any link.
  if (a?.dataset.backlink) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    await openBacklink(a.dataset.backlink).catch((err) => setStatus(`Error: ${err.message}`));
    return;
  }
  if (a?.dataset.footnote) {
    e.preventDefault();
    scrollPreviewTo(previewEl.querySelector(`[data-footnote-text="${a.dataset.footnote}"]`), "center");
    return;
  }
  if (a) {
    const wl = a.dataset.wikilink;
    if (wl) {
      e.preventDefault();
      try {
        await openWikiLinkTarget(decodeURIComponent(wl));
      } catch (err) {
        setStatus(`Error: ${err.message}`);
      }
    }
  }
});

saveBtn.addEventListener("click", async () => {
  try {
    await saveCurrent();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
});

document.addEventListener("keydown", async (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    try {
      await saveCurrent();
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "e") {
    if (document.querySelector("dialog[open]") || !canEditActiveFile()) return;
    e.preventDefault();
    await toggleEditing();
  }
});

// Ctrl+K: search from anywhere, then arrow keys and Enter.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
  if (document.querySelector("dialog[open]") || searchEl.hidden) return;
  e.preventDefault();
  showPane("files");
  searchEl.focus();
  searchEl.select();
});

searchEl.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  const rows = [...treeEl.querySelectorAll(".search-result")];
  const current = rows.findIndex((row) => row.classList.contains("focused"));
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (step && rows.length) {
    rows[current]?.classList.remove("focused");
    const next = rows[Math.max(0, Math.min(rows.length - 1, current + step))];
    next.classList.add("focused");
    next.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && rows.length) (rows[current] || rows[0]).click();
  else if (e.key === "Escape" && state.filter) setSearch("");
  else return;
  e.preventDefault();
});

searchEl.addEventListener("input", () => {
  const wasSearching = Boolean(state.filter.trim());
  state.filter = searchEl.value;
  // Earlier results stay until the new ones are in, so the list doesn't flicker.
  if (!state.filter.trim()) void runSearch();
  else {
    if (!wasSearching) renderTree();
    runSearchSoon();
  }
});

newFolderBtn.addEventListener("click", async () => {
  try {
    await createFolder();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
});

newFileBtn.addEventListener("click", async () => {
  try {
    await createFile();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
});

window.addEventListener("beforeunload", (e) => {
  if (!state.dirty) return;
  e.preventDefault();
  e.returnValue = "";
});

function resetUiState() {
  clearAutosaveTimer();
  invalidateFileIndex();
  state.expandedDirs = new Set([""]);
  state.childrenByDir = new Map();
  state.activeFile = null;
  state.activeFileContent = "";
  state.dirty = false;
  state.selectedDir = null;
  searchEl.value = "";
  state.filter = "";
  state.search = null;
  searchRun += 1;
  editorEl.value = "";
  setActivePath("");
  setDirty(false);
  showPane("files");
  showPreview();
}

async function selectLocalVault() {
  if (!("showDirectoryPicker" in window)) {
    alert("Your browser does not support folder selection (File System Access API). Try Chrome/Edge/Brave.");
    return;
  }
  if (state.dirty) {
    const ok = confirm("You have unsaved changes. Continue without saving?");
    if (!ok) return;
  }
  setStatus("Selecting folder…");
  const handle = await window.showDirectoryPicker({ mode: "readwrite" });
  await vaultHandleStore.set(handle).catch(() => {});
  state.rootHandle = handle;
  state.vaultLabel = handle?.name ? `${handle.name} (local)` : "Local";
  setAppVersion(state.appVersion || getEmbeddedAppVersion() || (await tryGetPackageJsonVersion()));
  setMode("browser");
  vaultNameEl.textContent = state.vaultLabel ? `Vault: ${state.vaultLabel}` : "Vault: (local)";
  setVaultUiEnabled(true);
  resetUiState();
  await ensureDirLoaded("");
  renderTree();
  setStatus("Ready.");
}

async function switchToServerMode() {
  if (state.dirty) {
    const ok = confirm("You have unsaved changes. Continue without saving?");
    if (!ok) return;
  }
  setStatus("Disconnecting…");
  state.rootHandle = null;
  await vaultHandleStore.clear().catch(() => {});
  setMode("server");
  resetUiState();
  const cfg = await apiGet("/api/config").catch(() => null);
  state.appVersion = (cfg?.version || "").toString().trim() || state.appVersion;
  if (!state.appVersion) state.appVersion = getEmbeddedAppVersion() || (await tryGetPackageJsonVersion());
  setAppVersion(state.appVersion);
  vaultNameEl.textContent = cfg?.vault ? `Vault: ${cfg.vault}` : "";
  if (!cfg?.vault) {
    setVaultUiEnabled(false);
    treeEl.innerHTML = "";
    setStatus("Choose a local vault, or start the server with OBSIDIAN_VAULT/--vault.");
    showVaultModal();
    return;
  }
  setVaultUiEnabled(true);
  await ensureDirLoaded("");
  renderTree();
  setStatus("Ready.");
}

async function restoreLocalVaultFromStorage() {
  if (!("showDirectoryPicker" in window)) return false;
  const handle = await vaultHandleStore.get().catch(() => null);
  if (!handle) return false;

  const opts = { mode: "readwrite" };
  let perm = "prompt";
  if (typeof handle.queryPermission === "function") perm = await handle.queryPermission(opts);
  if (perm !== "granted" && typeof handle.requestPermission === "function") perm = await handle.requestPermission(opts);
  if (perm !== "granted") return false;

  state.rootHandle = handle;
  state.vaultLabel = handle?.name ? `${handle.name} (local)` : "Local";
  setAppVersion(state.appVersion || getEmbeddedAppVersion() || (await tryGetPackageJsonVersion()));
  setMode("browser");
  vaultNameEl.textContent = state.vaultLabel ? `Vault: ${state.vaultLabel}` : "Vault: (local)";
  setVaultUiEnabled(true);
  resetUiState();
  await ensureDirLoaded("");
  renderTree();
  setStatus("Ready.");
  if (vaultDialog?.open) vaultDialog.close();
  return true;
}

selectVaultBtn.addEventListener("click", async () => {
  try {
    if (state.mode === "demo") {
      demoVaultStore.clear();
      await openDemoVault();
      return;
    }
    if (state.mode === "dropbox") {
      if (!state.dropbox) throw new Error("Not connected to Dropbox");
      const rootPath = await showDropboxPathPicker({ initialPath: state.dropbox.rootPath || "" });
      if (rootPath === null) return;
      state.dropbox.rootPath = normalizeDropboxRootPath(rootPath);
      dropboxAuthStore.set(state.dropbox);
      state.vaultLabel = `Dropbox${state.dropbox.rootPath ? `: ${state.dropbox.rootPath}` : ""}`;
      vaultNameEl.textContent = `Vault: ${state.vaultLabel}`;
      resetUiState();
      await ensureDirLoaded("");
      renderTree();
      return;
    }
    await selectLocalVault();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
});

useServerBtn.addEventListener("click", async () => {
  try {
    if (state.mode === "dropbox") {
      state.dropbox = null;
      dropboxAuthStore.clear();
    }
    await switchToServerMode();
  } catch (err) {
    setStatus(`Error: ${err.message}`);
  }
});

async function bootstrap() {
  setStatus("Connecting to server…");
  const cfg = await apiGet("/api/config").catch(() => null);
  state.vaultLabel = cfg?.vault ? cfg.vault : "";
  vaultNameEl.textContent = state.vaultLabel ? `Vault: ${state.vaultLabel}` : "";
  state.appVersion = (cfg?.version || "").toString().trim() || state.appVersion;
  if (!state.appVersion) state.appVersion = getEmbeddedAppVersion() || (await tryGetPackageJsonVersion());
  setAppVersion(state.appVersion);
  setMode("server");

  const savedDropbox = dropboxAuthStore.get();
  if (savedDropbox && typeof savedDropbox === "object") {
    state.dropbox = savedDropbox;
  }

  const restored = await restoreLocalVaultFromStorage().catch(() => false);
  if (restored) {
    state.urlSyncReady = true;
    await openNoteFromUrl();
    return;
  }

  if (!cfg?.vault) {
    setVaultUiEnabled(false);
    treeEl.innerHTML = "";
    setStatus("Choose a local vault, or start the server with OBSIDIAN_VAULT/--vault.");
    showVaultModal();
    state.urlSyncReady = true;
    return;
  }
  setVaultUiEnabled(true);
  await ensureDirLoaded("");
  renderTree();
  setStatus("Ready.");
  state.urlSyncReady = true;
  await openNoteFromUrl();
}

try {
  const saved = localStorage.getItem("theme");
  applyTheme(saved === "light" ? "light" : "dark");
} catch {
  applyTheme("dark");
}

if (themeToggleEl) {
  themeToggleEl.addEventListener("change", () => applyTheme(themeToggleEl.checked ? "light" : "dark"));
}

if (vaultChooseBtn) {
  vaultChooseBtn.addEventListener("click", async () => {
    try {
      await selectLocalVault();
      if (vaultDialog?.open) vaultDialog.close();
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  });
}

if (vaultDemoBtn) {
  vaultDemoBtn.addEventListener("click", async () => {
    try {
      await openDemoVault();
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  });
}

if (vaultDropboxBtn) {
  const params = new URL(window.location.href).searchParams;
  const showDropboxButton = params.has("dropbox");
  vaultDropboxBtn.hidden = !showDropboxButton;

  vaultDropboxBtn.addEventListener("click", async () => {
    try {
      await openDropboxVault();
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  });
}

window.addEventListener("message", async (ev) => {
  if (ev.origin !== window.location.origin) return;
  const data = ev.data || {};
  if (data.type !== "dropbox-oauth") return;
  try {
    if (data.error) {
      setStatus(`Dropbox auth error: ${data.errorDescription || data.error}`);
      return;
    }
    const expectedState = sessionStorage.getItem("dropboxOauthState");
    const codeVerifier = sessionStorage.getItem("dropboxCodeVerifier");
    sessionStorage.removeItem("dropboxOauthState");
    sessionStorage.removeItem("dropboxCodeVerifier");
    if (!expectedState || !codeVerifier || data.state !== expectedState) {
      setStatus("Dropbox auth failed (state mismatch).");
      return;
    }
    const code = (data.code || "").toString();
    if (!code) {
      setStatus("Dropbox auth failed (missing code).");
      return;
    }

    setStatus("Connecting to Dropbox…");
    const cfg = await dropboxGetConfig();
    const redirectUri = cfg?.redirectUri || `${window.location.origin}/dropbox-oauth.html`;
    const exchanged = await dropboxExchangeCode({ code, codeVerifier, redirectUri });
    const accessToken = (exchanged?.accessToken || "").toString();
    const refreshToken = (exchanged?.refreshToken || "").toString();
    const expiresIn = Number(exchanged?.expiresIn || 0);
    const accountId = (exchanged?.accountId || "").toString();
    if (!accessToken || !refreshToken || !Number.isFinite(expiresIn)) {
      setStatus("Dropbox auth failed (invalid token response).");
      return;
    }

    if (vaultDialog?.open) vaultDialog.close();

    // Set a temporary session so we can validate the chosen Dropbox folder.
    state.dropbox = {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      accountId,
      rootPath: ""
    };

    const chosenRoot = await showDropboxPathPicker({ initialPath: state.dropbox.rootPath || "" });
    if (chosenRoot === null) {
      setStatus("Canceled.");
      state.dropbox = null;
      dropboxAuthStore.clear();
      return;
    }
    state.dropbox.rootPath = normalizeDropboxRootPath(chosenRoot);

    dropboxAuthStore.set(state.dropbox);

    setMode("dropbox");
    state.vaultLabel = `Dropbox${state.dropbox.rootPath ? `: ${state.dropbox.rootPath}` : ""}`;
    vaultNameEl.textContent = `Vault: ${state.vaultLabel}`;
    setVaultUiEnabled(true);
    resetUiState();
    await ensureDirLoaded("");
    renderTree();
    setStatus("Ready.");
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    setStatus(`Dropbox connect failed: ${msg}`);
  }
});

bootstrap().catch((err) => setStatus(`Error: ${err.message}`));

document.addEventListener("click", () => hideContextMenu());
window.addEventListener("blur", () => hideContextMenu());
window.addEventListener("scroll", () => hideContextMenu(), true);

treeEl.addEventListener("contextmenu", (e) => {
  const row = e.target.closest(".tree-item");
  if (!row) return;
  if (row.dataset.type !== "file" && row.dataset.type !== "dir") return;
  e.preventDefault();
  showContextMenu({ x: e.clientX, y: e.clientY, path: row.dataset.path, type: row.dataset.type });
});

async function renameEntry(p, type) {
  const isFile = type === "file";
  const oldName = basenameOf(p);
  const pending = showPrompt({
    title: isFile ? "Rename file" : "Rename folder",
    label: "New name",
    help: "Stays in the same folder. Use Move… to put it somewhere else.",
    placeholder: oldName,
    value: oldName
  });
  // Pre-select the name without its extension, like Finder/Obsidian.
  const dot = isFile ? oldName.lastIndexOf(".") : -1;
  if (dot > 0) promptInput.setSelectionRange(0, dot);
  const input = await pending;
  if (input === null) return;

  let name = input.trim();
  if (!name || name === oldName) return;
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    alert("A name can't contain '/'. Use Move… to put it in another folder.");
    return;
  }
  if (isFile && oldName.toLowerCase().endsWith(".md") && !name.toLowerCase().endsWith(".md")) name = `${name}.md`;

  setStatus("Renaming…");
  const links = await moveEntry(p, joinPath(parentDirOf(p), name), type);
  setStatus(`Renamed to ${name}.${links}`);
}

async function deleteFolder(d) {
  const inside = (p) => p === d || p.startsWith(`${d}/`);
  const ok = confirm(`Delete folder\n\n${d}\n\nand everything inside it? This cannot be undone.`);
  if (!ok) return;

  if (state.activeFile && inside(state.activeFile)) clearActiveFile();
  setStatus("Deleting folder…");
  await runExclusive(() => deleteDirPath(d));
  invalidateFileIndex();

  for (const key of [...state.childrenByDir.keys()]) if (inside(key)) state.childrenByDir.delete(key);
  for (const key of [...state.expandedDirs]) if (inside(key)) state.expandedDirs.delete(key);
  const parent = parentDirOf(d);
  state.childrenByDir.delete(parent);
  await ensureDirLoaded(parent);
  if (state.selectedDir && inside(state.selectedDir)) state.selectedDir = parent;

  renderTree();
  setStatus("Folder deleted.");
}

for (const [item, action] of [
  [contextRenameEl, renameEntry],
  [contextMoveEl, promptMove]
]) {
  item?.addEventListener("click", async (e) => {
    e.preventDefault();
    const { path: p, type } = contextMenuEl.dataset;
    hideContextMenu();
    if (!p) return;
    try {
      await action(p, type);
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  });
}

if (contextDeleteFolderEl) {
  contextDeleteFolderEl.addEventListener("click", async (e) => {
    e.preventDefault();
    const p = contextMenuEl?.dataset?.path;
    hideContextMenu();
    if (!p) return;
    try {
      await deleteFolder(p);
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  });
}

if (contextDeleteFileEl) {
  contextDeleteFileEl.addEventListener("click", async (e) => {
    e.preventDefault();
    const p = contextMenuEl?.dataset?.path;
    hideContextMenu();
    if (!p) return;
    const ok = confirm(`Delete\n\n${p}\n\nThis cannot be undone. Continue?`);
    if (!ok) return;
    try {
      setStatus("Deleting…");
      if (state.activeFile === p) clearActiveFile();
      await runExclusive(() => deleteFilePath(p));
      invalidateFileIndex();
      const parent = parentDirOf(p);
      state.childrenByDir.delete(parent);
      await ensureDirLoaded(parent);

      renderTree();
      setStatus("Deleted.");
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  });
}
