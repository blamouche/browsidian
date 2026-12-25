const http = require("http");
const fsp = require("fs/promises");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const { createSearchIndex } = require("./search-index.js");
const { matches, parseQuery, rewriteLinks } = require("./public/search.js");

const DEFAULT_PORT = 5173;
const STATIC_DIR = path.join(__dirname, "public");
const IGNORED_DIRS = new Set([".obsidian", ".git", "node_modules", ".trash", ".DS_Store"]);

async function getAppVersion() {
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(__dirname, "package.json"), "utf8"));
    return pkg && typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--vault") args.vault = argv[++i];
    else if (item === "--port") args.port = Number(argv[++i]);
    else if (item === "--host") args.host = argv[++i];
    else if (item === "--index-dir") args.indexDir = argv[++i];
  }
  return args;
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function text(res, status, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readBody(req, limitBytes = 5 * 1024 * 1024) {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error("Payload too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function safeRelPath(input) {
  const rel = (input ?? "").toString();
  if (rel.includes("\0")) throw Object.assign(new Error("Invalid path"), { statusCode: 400 });
  return rel.replaceAll("\\", "/");
}

function ensureInsideVault(vaultReal, relPath) {
  const rel = safeRelPath(relPath);
  const abs = path.resolve(vaultReal, rel);
  const vaultPrefix = vaultReal.endsWith(path.sep) ? vaultReal : vaultReal + path.sep;
  if (abs === vaultReal) return abs;
  if (!abs.startsWith(vaultPrefix)) throw Object.assign(new Error("Path escapes vault"), { statusCode: 400 });
  return abs;
}

function shouldIgnoreName(name) {
  if (!name) return true;
  if (name === ".DS_Store") return true;
  return IGNORED_DIRS.has(name);
}

async function listDir(vaultReal, dirRel) {
  const absDir = ensureInsideVault(vaultReal, dirRel);
  const entries = await fsp.readdir(absDir, { withFileTypes: true });
  const mapped = [];
  for (const ent of entries) {
    if (shouldIgnoreName(ent.name)) continue;
    const entRel = path.posix.join(safeRelPath(dirRel || "").replaceAll(/\/+$/g, ""), ent.name);
    if (ent.isDirectory()) {
      mapped.push({ name: ent.name, path: entRel, type: "dir" });
      continue;
    }
    if (ent.isFile()) {
      mapped.push({ name: ent.name, path: entRel, type: "file" });
    }
  }
  mapped.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return mapped;
}

// Moves a file or folder and updates the links that would otherwise break. "links" is null without a search index.
async function moveWithLinks(vaultReal, searchIndex, { from, to, open }, move) {
  from = safeRelPath(from);
  to = safeRelPath(to);
  const logged = (err) => console.error(`Links: ${err.message}`);
  const before = await searchIndex?.beforeMove(from, to).catch(logged);
  const result = await move(vaultReal, from, to);
  if (!before) {
    searchIndex?.touch(from, to);
    return { result, links: null };
  }
  const after = await searchIndex.afterMove(from, to, before).catch(logged);
  if (!after) return { result, links: null };
  const links = { updated: 0, failed: after.skipped, open: null };
  for (const [file, changes] of after.edits) {
    try {
      const text = await readFileUtf8(vaultReal, file);
      const updated = rewriteLinks(text, changes);
      if (updated === text) continue;
      await writeFileUtf8(vaultReal, file, updated);
      searchIndex.touch(file);
      links.updated += 1;
      if (file === open) links.open = changes;
    } catch (err) {
      logged(err);
      links.failed += 1;
    }
  }
  return { result, links };
}

// Without a search index (older Node.js), only names can be searched.
async function searchNames(vaultReal, query, limit = 50) {
  const terms = parseQuery(query);
  const results = [];
  const pending = terms.length ? [""] : [];
  while (pending.length) {
    for (const entry of await listDir(vaultReal, pending.pop()).catch(() => [])) {
      if (entry.type === "dir") pending.push(entry.path);
      if (matches(terms, entry.path, null)) results.push(entry);
    }
  }
  results.sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "dir" ? -1 : 1));
  return { results: results.slice(0, limit), total: results.length, contents: false, indexing: false };
}

async function readFileUtf8(vaultReal, fileRel) {
  const abs = ensureInsideVault(vaultReal, fileRel);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw Object.assign(new Error("Not a file"), { statusCode: 400 });
  return await fsp.readFile(abs, "utf8");
}

async function writeFileUtf8(vaultReal, fileRel, content) {
  const abs = ensureInsideVault(vaultReal, fileRel);
  const dir = path.dirname(abs);
  const dirSt = await fsp.stat(dir);
  if (!dirSt.isDirectory()) throw Object.assign(new Error("Parent is not a directory"), { statusCode: 400 });
  await fsp.writeFile(abs, content, "utf8");
}

async function moveFile(vaultReal, fromRel, toRel) {
  const fromAbs = ensureInsideVault(vaultReal, fromRel);
  const toAbs = ensureInsideVault(vaultReal, toRel);
  const fromSt = await fsp.stat(fromAbs);
  if (!fromSt.isFile()) throw Object.assign(new Error("Source is not a file"), { statusCode: 400 });
  const toDir = path.dirname(toAbs);
  const toDirSt = await fsp.stat(toDir).catch(() => null);
  if (!toDirSt || !toDirSt.isDirectory()) throw Object.assign(new Error("Destination directory not found"), { statusCode: 400 });
  const existing = await fsp.stat(toAbs).catch(() => null);
  if (existing) throw Object.assign(new Error("Destination already exists"), { statusCode: 409 });
  await fsp.rename(fromAbs, toAbs);
}

async function deleteFile(vaultReal, fileRel) {
  const abs = ensureInsideVault(vaultReal, fileRel);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw Object.assign(new Error("Not a file"), { statusCode: 400 });
  await fsp.unlink(abs);
}

async function deleteDir(vaultReal, dirRel) {
  const abs = ensureInsideVault(vaultReal, dirRel);
  if (abs === vaultReal) throw Object.assign(new Error("Refusing to delete the vault root"), { statusCode: 400 });
  const st = await fsp.lstat(abs);
  if (!st.isDirectory()) throw Object.assign(new Error("Not a directory"), { statusCode: 400 });
  // Unlink file-by-file (deepest first) so tools watching the vault (sync, backup)
  // see a delete event for every note, not just for the folder.
  let files = 0;
  const walk = async (dir) => {
    for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
      const entAbs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(entAbs);
      } else {
        await fsp.unlink(entAbs);
        files += 1;
      }
    }
    await fsp.rmdir(dir);
  };
  await walk(abs);
  return files;
}

async function moveDir(vaultReal, fromRel, toRel) {
  const fromAbs = ensureInsideVault(vaultReal, fromRel);
  const toAbs = ensureInsideVault(vaultReal, toRel);
  if (fromAbs === vaultReal) throw Object.assign(new Error("Refusing to move the vault root"), { statusCode: 400 });
  if (toAbs === fromAbs || toAbs.startsWith(fromAbs + path.sep)) {
    throw Object.assign(new Error("Can't move a folder into itself"), { statusCode: 400 });
  }
  const fromSt = await fsp.lstat(fromAbs).catch(() => null);
  if (!fromSt || !fromSt.isDirectory()) throw Object.assign(new Error("Source is not a directory"), { statusCode: 400 });
  const parentSt = await fsp.stat(path.dirname(toAbs)).catch(() => null);
  if (!parentSt || !parentSt.isDirectory()) throw Object.assign(new Error("Destination directory not found"), { statusCode: 400 });
  const existing = await fsp.lstat(toAbs).catch(() => null);
  if (existing) throw Object.assign(new Error("Destination already exists"), { statusCode: 409 });
  // Move file-by-file so tools watching the vault (sync, backup) see an event for
  // every note, not just for the folder.
  let files = 0;
  const walk = async (src, dest) => {
    await fsp.mkdir(dest);
    for (const ent of await fsp.readdir(src, { withFileTypes: true })) {
      const srcEnt = path.join(src, ent.name);
      const destEnt = path.join(dest, ent.name);
      if (ent.isDirectory()) {
        await walk(srcEnt, destEnt);
      } else {
        await fsp.rename(srcEnt, destEnt);
        files += 1;
      }
    }
    await fsp.rmdir(src);
  };
  await walk(fromAbs, toAbs);
  return files;
}

async function mkdirp(vaultReal, dirRel) {
  const abs = ensureInsideVault(vaultReal, dirRel);
  await fsp.mkdir(abs, { recursive: true });
}

function guessContentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".js") return "application/javascript; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".ico") return "image/x-icon";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".avif") return "image/avif";
  if (ext === ".bmp") return "image/bmp";
  return "application/octet-stream";
}

async function sendImage(vaultReal, fileRel, res) {
  const abs = ensureInsideVault(vaultReal, fileRel);
  const type = guessContentType(abs);
  if (!type.startsWith("image/")) throw Object.assign(new Error("Not an image"), { statusCode: 400 });
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw Object.assign(new Error("Image not found"), { statusCode: 404 });
  const content = await fsp.readFile(abs);
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": content.length,
    "Cache-Control": "no-store",
    // An SVG opened directly must not be able to run scripts on this origin.
    "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(content);
}

async function serveStatic(reqUrl, res) {
  let pathname = reqUrl.pathname;
  if (pathname === "/") pathname = "/index.html";
  const abs = path.resolve(STATIC_DIR, "." + pathname);
  const staticPrefix = STATIC_DIR.endsWith(path.sep) ? STATIC_DIR : STATIC_DIR + path.sep;
  if (!abs.startsWith(staticPrefix)) return false;
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) return false;
    if (pathname === "/index.html") {
      const version = await getAppVersion();
      const raw = await fsp.readFile(abs, "utf8");
      let body = raw.replaceAll("__APP_VERSION__", version);
      body = body.replace(
        /<meta\s+name="app-version"\s+content="[^"]*"\s*\/?>/i,
        `<meta name="app-version" content="${version}" />`
      );
      body = body.replace(
        /<span\s+id="appVersion"([^>]*)>[^<]*<\/span>/i,
        `<span id="appVersion"$1>v${version}</span>`
      );
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store"
      });
      res.end(body);
      return true;
    }

    res.writeHead(200, {
      "Content-Type": guessContentType(abs),
      "Content-Length": st.size,
      // Vendored files carry their version in the name, so they can be cached for good.
      "Cache-Control": pathname.startsWith("/vendor/") ? "public, max-age=31536000, immutable" : "no-store"
    });
    fs.createReadStream(abs).pipe(res);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const vault = args.vault ?? process.env.OBSIDIAN_VAULT;
  const vaultReal = vault ? await fsp.realpath(vault) : null;
  const port = Number.isFinite(args.port) ? args.port : Number(process.env.PORT || DEFAULT_PORT);
  const host = args.host ?? process.env.HOST ?? "127.0.0.1";
  const indexDir = args.indexDir ?? process.env.BROWSIDIAN_INDEX_DIR;
  const searchIndex = vaultReal ? createSearchIndex(vaultReal, { dir: indexDir, shouldIgnoreName }) : null;

  const server = http.createServer(async (req, res) => {
    try {
      if (!req.url) return text(res, 400, "Bad Request");
      const reqUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);

      if (reqUrl.pathname.startsWith("/api/dropbox/oauth/")) {
        const appKey = (process.env.DROPBOX_APP_KEY || "").toString().trim();
        const appSecret = (process.env.DROPBOX_APP_SECRET || "").toString().trim();
        const redirectUri = (process.env.DROPBOX_REDIRECT_URI || "").toString().trim();

        if (req.method === "GET" && reqUrl.pathname === "/api/dropbox/oauth/config") {
          return json(res, 200, { appKey: appKey || null, redirectUri: redirectUri || null });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/oauth/exchange") {
          if (!appKey || !appSecret) return json(res, 400, { error: "Dropbox not configured" });
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const code = payload?.code;
          const codeVerifier = payload?.codeVerifier;
          const redirectUri = payload?.redirectUri;
          if (!code || !codeVerifier || !redirectUri) {
            return json(res, 400, { error: "Expected { code, codeVerifier, redirectUri }" });
          }

          const params = new URLSearchParams();
          params.set("grant_type", "authorization_code");
          params.set("code", code);
          params.set("client_id", appKey);
          params.set("client_secret", appSecret);
          params.set("code_verifier", codeVerifier);
          params.set("redirect_uri", redirectUri);

          const r = await fetch("https://api.dropboxapi.com/oauth2/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString()
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) return json(res, 400, { error: data?.error_description || data?.error || "OAuth exchange failed" });

          return json(res, 200, {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            expiresIn: data.expires_in,
            accountId: data.account_id
          });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/oauth/refresh") {
          if (!appKey || !appSecret) return json(res, 400, { error: "Dropbox not configured" });
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const refreshToken = payload?.refreshToken;
          if (!refreshToken) return json(res, 400, { error: "Expected { refreshToken }" });

          const params = new URLSearchParams();
          params.set("grant_type", "refresh_token");
          params.set("refresh_token", refreshToken);
          params.set("client_id", appKey);
          params.set("client_secret", appSecret);

          const r = await fetch("https://api.dropboxapi.com/oauth2/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString()
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) return json(res, 400, { error: data?.error_description || data?.error || "OAuth refresh failed" });

          return json(res, 200, { accessToken: data.access_token, expiresIn: data.expires_in, accountId: data.account_id });
        }
      }

      if (reqUrl.pathname.startsWith("/api/dropbox/files/")) {
        const token = (req.headers["x-dropbox-access-token"] || "").toString().trim();
        if (!token) return json(res, 401, { error: "Missing x-dropbox-access-token" });

        const callJson = async (path, payload) => {
          const r = await fetch(`https://api.dropboxapi.com/2/${path}`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json"
            },
            body: JSON.stringify(payload)
          });
          const raw = await r.text().catch(() => "");
          let data = {};
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {}
          if (!r.ok) throw new Error(data?.error_summary || data?.error || raw || `Dropbox HTTP ${r.status}`);
          return data;
        };

        const downloadText = async (dropboxPath) => {
          const r = await fetch("https://content.dropboxapi.com/2/files/download", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Dropbox-API-Arg": JSON.stringify({ path: dropboxPath }) }
          });
          const raw = await r.text().catch(() => "");
          if (!r.ok) throw new Error(raw || `Dropbox HTTP ${r.status}`);
          return raw;
        };

        const uploadText = async (dropboxPath, content) => {
          const r = await fetch("https://content.dropboxapi.com/2/files/upload", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/octet-stream",
              "Dropbox-API-Arg": JSON.stringify({ path: dropboxPath, mode: "overwrite", autorename: false, mute: true })
            },
            body: (content ?? "").toString()
          });
          const raw = await r.text().catch(() => "");
          let data = {};
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {}
          if (!r.ok) throw new Error(data?.error_summary || data?.error || raw || `Dropbox HTTP ${r.status}`);
          return data;
        };

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/files/list") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const p = payload?.path;
          if (typeof p !== "string") return json(res, 400, { error: "Expected { path }" });
          const data = await callJson("files/list_folder", {
            path: p,
            recursive: false,
            include_deleted: false,
            include_non_downloadable_files: false
          });
          return json(res, 200, { entries: data.entries || [] });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/files/read") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const p = payload?.path;
          if (typeof p !== "string") return json(res, 400, { error: "Expected { path }" });
          const content = await downloadText(p);
          return json(res, 200, { content });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/files/write") {
          const bodyBuf = await readBody(req, 10 * 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const p = payload?.path;
          const content = payload?.content;
          if (typeof p !== "string" || typeof content !== "string") return json(res, 400, { error: "Expected { path, content }" });
          await uploadText(p, content);
          return json(res, 200, { ok: true });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/files/mkdir") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const p = payload?.path;
          if (typeof p !== "string") return json(res, 400, { error: "Expected { path }" });
          await callJson("files/create_folder_v2", { path: p, autorename: false });
          return json(res, 200, { ok: true });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/files/move") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const fromPath = payload?.fromPath;
          const toPath = payload?.toPath;
          if (typeof fromPath !== "string" || typeof toPath !== "string") return json(res, 400, { error: "Expected { fromPath, toPath }" });
          await callJson("files/move_v2", { from_path: fromPath, to_path: toPath, autorename: false });
          return json(res, 200, { ok: true });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/dropbox/files/delete") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          const p = payload?.path;
          if (typeof p !== "string") return json(res, 400, { error: "Expected { path }" });
          await callJson("files/delete_v2", { path: p });
          return json(res, 200, { ok: true });
        }

        return json(res, 404, { error: "Not found" });
      }

      if (reqUrl.pathname.startsWith("/api/")) {
        if (req.method === "GET" && reqUrl.pathname === "/api/health") {
          return json(res, 200, { ok: true });
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/config") {
          const version = await getAppVersion();
          return json(res, 200, { vault: vaultReal ? path.basename(vaultReal) : null, version });
        }

        if (!vaultReal) {
          return json(res, 400, {
            error:
              "No vault configured. Start the server with --vault /path/to/vault, or use 'Choose local vault' in the UI."
          });
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/search") {
          const query = (reqUrl.searchParams.get("q") || "").slice(0, 500);
          const found = await searchIndex?.search(query).catch((err) => console.error(`Search: ${err.message}`));
          return json(res, 200, found || (await searchNames(vaultReal, query)));
        }

        // These answer null without a search index.
        if (req.method === "GET" && reqUrl.pathname === "/api/names") {
          const [query, from] = ["q", "from"].map((key) => (reqUrl.searchParams.get(key) || "").slice(0, 500));
          const found = await searchIndex?.names(query, from).catch((err) => console.error(`Names: ${err.message}`));
          return json(res, 200, found || null);
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/backlinks") {
          const limit = Math.min(1000, Math.max(1, Number.parseInt(reqUrl.searchParams.get("limit"), 10) || 20));
          const found = await searchIndex
            ?.backlinks(safeRelPath(reqUrl.searchParams.get("path") || ""), limit)
            .catch((err) => console.error(`Backlinks: ${err.message}`));
          return json(res, 200, found || null);
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/resolve") {
          const [from, target] = ["from", "target"].map((key) => (reqUrl.searchParams.get(key) || "").slice(0, 2000));
          const found = await searchIndex?.resolve(from, target).catch((err) => console.error(`Links: ${err.message}`));
          return json(res, 200, found || null);
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/list") {
          const dir = reqUrl.searchParams.get("dir") || "";
          const entries = await listDir(vaultReal, dir);
          return json(res, 200, { dir, entries });
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/read") {
          const filePath = reqUrl.searchParams.get("path");
          if (!filePath) return json(res, 400, { error: "Missing path" });
          const content = await readFileUtf8(vaultReal, filePath);
          return json(res, 200, { path: filePath, content });
        }

        if (req.method === "GET" && reqUrl.pathname === "/api/image") {
          const filePath = reqUrl.searchParams.get("path");
          if (!filePath) return json(res, 400, { error: "Missing path" });
          return await sendImage(vaultReal, filePath, res);
        }

        if (req.method === "PUT" && reqUrl.pathname === "/api/write") {
          const bodyBuf = await readBody(req);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          if (!payload || typeof payload.path !== "string" || typeof payload.content !== "string") {
            return json(res, 400, { error: "Expected { path, content }" });
          }
          await writeFileUtf8(vaultReal, payload.path, payload.content);
          searchIndex?.touch(safeRelPath(payload.path));
          return json(res, 200, { ok: true });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/move") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          if (!payload || typeof payload.from !== "string" || typeof payload.to !== "string") {
            return json(res, 400, { error: "Expected { from, to }" });
          }
          const { links } = await moveWithLinks(vaultReal, searchIndex, payload, moveFile);
          return json(res, 200, { ok: true, links });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/movedir") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          if (!payload || typeof payload.from !== "string" || typeof payload.to !== "string") {
            return json(res, 400, { error: "Expected { from, to }" });
          }
          const { result: files, links } = await moveWithLinks(vaultReal, searchIndex, payload, moveDir);
          return json(res, 200, { ok: true, files, links });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/delete") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          if (!payload || typeof payload.path !== "string") {
            return json(res, 400, { error: "Expected { path }" });
          }
          await deleteFile(vaultReal, payload.path);
          searchIndex?.touch(safeRelPath(payload.path));
          return json(res, 200, { ok: true });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/rmdir") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          if (!payload || typeof payload.path !== "string") {
            return json(res, 400, { error: "Expected { path }" });
          }
          const files = await deleteDir(vaultReal, payload.path);
          searchIndex?.touch(safeRelPath(payload.path));
          return json(res, 200, { ok: true, files });
        }

        if (req.method === "POST" && reqUrl.pathname === "/api/mkdir") {
          const bodyBuf = await readBody(req, 1024 * 1024);
          let payload;
          try {
            payload = JSON.parse(bodyBuf.toString("utf8") || "{}");
          } catch {
            return json(res, 400, { error: "Invalid JSON" });
          }
          if (!payload || typeof payload.path !== "string") return json(res, 400, { error: "Expected { path }" });
          await mkdirp(vaultReal, payload.path);
          searchIndex?.touch(safeRelPath(payload.path));
          return json(res, 200, { ok: true });
        }

        return json(res, 404, { error: "Not found" });
      }

      if (req.method === "GET" && reqUrl.pathname === "/package.json") {
        const version = await getAppVersion();
        return json(res, 200, { version });
      }

      const served = await serveStatic(reqUrl, res);
      if (!served) text(res, 404, "Not Found");
    } catch (err) {
      const statusCode = err && typeof err.statusCode === "number" ? err.statusCode : 500;
      const message = err && err.message ? err.message : "Internal Server Error";
      json(res, statusCode, { error: message });
    }
  });

  server.listen(port, host, () => {
    console.log(`Vault: ${vaultReal ?? "(none)"}`);
    console.log(`Server: http://${host}:${port}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
