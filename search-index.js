// Full-text search and links between notes for a vault. The index is an SQLite FTS5 database on disk, outside the vault,
// and lives in a worker thread so indexing never slows down the web server.
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const {
  UNSPACED,
  extractLinks,
  extractTags,
  linkKey,
  makeLinkSnippet,
  makeSnippet,
  markdownTarget,
  parseQuery,
  resolveLink,
  wikiTarget
} = require("./public/search.js");

const SCHEMA_VERSION = 2;
const RESULT_LIMIT = 50;
const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const BATCH = 200;
// Watchers report changes right away. A full check catches what they miss, and does all the work
// on drives that report nothing (some network drives).
const CHECK_EVERY_MS = 10 * 60 * 1000;
const CHECK_EVERY_UNWATCHED_MS = 60 * 1000;

function indexFileFor(vaultReal, dir) {
  const base = dir || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "browsidian");
  return path.join(base, `${crypto.createHash("sha256").update(vaultReal).digest("hex").slice(0, 16)}.db`);
}

function supportsIndex() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 16); // the first with node:sqlite and FTS5
}

// Returns null when this Node.js version can't index.
// The questions it answers resolve to null once the index has stopped working.
function createSearchIndex(vaultReal, { dir, shouldIgnoreName }) {
  if (!supportsIndex()) return null;
  const file = indexFileFor(vaultReal, dir);
  const waiting = new Map();
  let failure = null;
  let nextId = 1;
  const ignored = [".obsidian", ".git", "node_modules", ".trash", ".DS_Store"].filter(shouldIgnoreName);
  const worker = new Worker(__filename, { workerData: { vault: vaultReal, file, ignored } });
  worker.unref();
  const fail = (err) => {
    if (failure) return;
    failure = err;
    console.error(`Search index stopped: ${err.message}`);
    for (const { reject } of waiting.values()) reject(err);
    waiting.clear();
  };
  worker.on("error", fail);
  worker.on("exit", (code) => fail(new Error(`worker exited (${code})`)));
  worker.on("message", ({ id, result, error }) => {
    const request = waiting.get(id);
    waiting.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(result);
  });
  const ask = (question, ...args) => {
    if (failure) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, question, args });
    });
  };
  return {
    file,
    search: (query) => ask("search", query),
    backlinks: (note, limit) => ask("backlinks", note, limit),
    resolve: (from, target) => ask("resolve", from, target),
    names: (query, from) => ask("names", query, from),
    beforeMove: (from, to) => ask("beforeMove", from, to),
    afterMove: (from, to, links) => ask("afterMove", from, to, links),
    // The app changed these paths itself: index them without waiting for a watcher.
    touch(...paths) {
      if (!failure) worker.postMessage({ touch: paths });
    }
  };
}

function runWorker({ vault, file, ignored }) {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    if (!String(warning).includes("SQLite")) emitWarning.call(process, warning, ...rest);
  };
  const { DatabaseSync } = require("node:sqlite");
  const ignoredNames = new Set(ignored);

  function open() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16000");
    const { user_version: version } = db.prepare("PRAGMA user_version").get();
    if (version && version !== SCHEMA_VERSION) {
      db.close();
      throw new Error("old index");
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, parent TEXT NOT NULL, type TEXT NOT NULL,
        name_lower TEXT NOT NULL, path_lower TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS files_parent ON files (parent);
      CREATE TABLE IF NOT EXISTS tags (tag TEXT NOT NULL, file INTEGER NOT NULL, PRIMARY KEY (tag, file)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS tags_file ON tags (file);
      CREATE INDEX IF NOT EXISTS files_name ON files (name_lower);
      CREATE TABLE IF NOT EXISTS links (
        name TEXT NOT NULL, file INTEGER NOT NULL, target TEXT NOT NULL, PRIMARY KEY (name, file, target)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS links_file ON links (file);
      CREATE VIRTUAL TABLE IF NOT EXISTS notes USING fts5 (
        name, body, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
      );
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
    return db;
  }

  let db;
  try {
    db = open();
  } catch (err) {
    // The index only holds copies, so an unreadable or outdated one is rebuilt.
    console.error(`Rebuilding the search index (${err.message}).`);
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
    db = open();
  }

  const sql = {
    children: db.prepare("SELECT id, path, type, mtime, size FROM files WHERE parent = ?"),
    one: db.prepare("SELECT id, path, type, mtime, size FROM files WHERE path = ?"),
    subtree: db.prepare("SELECT id FROM files WHERE path = ? OR (path > ? AND path < ?)"),
    upsert: db.prepare(`
      INSERT INTO files (path, parent, type, name_lower, path_lower, mtime, size) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (path) DO UPDATE SET type = excluded.type, mtime = excluded.mtime, size = excluded.size RETURNING id`),
    removeFile: db.prepare("DELETE FROM files WHERE id = ?"),
    removeTags: db.prepare("DELETE FROM tags WHERE file = ?"),
    removeNote: db.prepare("DELETE FROM notes WHERE rowid = ?"),
    addNote: db.prepare("INSERT INTO notes (rowid, name, body) VALUES (?, ?, ?)"),
    addTag: db.prepare("INSERT OR IGNORE INTO tags (tag, file) VALUES (?, ?)"),
    removeLinks: db.prepare("DELETE FROM links WHERE file = ?"),
    addLink: db.prepare("INSERT OR IGNORE INTO links (name, file, target) VALUES (?, ?, ?)"),
    named: db.prepare("SELECT path FROM files WHERE name_lower = ? AND type = 'file'"),
    under: db.prepare("SELECT id, path, type FROM files WHERE path = ? OR (path > ? AND path < ?)"),
    rename: db.prepare("UPDATE files SET path = ?, parent = ?, path_lower = ?, name_lower = ? WHERE id = ?"),
    linksFrom: db.prepare("SELECT target FROM links WHERE file = ?"),
    namesLike: db.prepare(`
      SELECT path FROM files WHERE type = 'file' AND path_lower LIKE '%.md' AND instr(name_lower, ?) > 0
      ORDER BY name_lower = ? DESC, substr(path, 1, length(?)) = ? DESC, instr(name_lower, ?) = 1 DESC, mtime DESC LIMIT 8`),
    linksTo: db.prepare("SELECT f.path, f.mtime, l.target FROM links l JOIN files f ON f.id = l.file WHERE l.name = ?"),
    count: db.prepare("SELECT count(*) AS n FROM files WHERE type = 'file'")
  };

  // The tokenizer splits on spaces. Chinese, Japanese and Thai have none, so index each character.
  const splitUnspaced = (s) => (UNSPACED.test(s) ? s.replace(new RegExp(UNSPACED.source, "gu"), " $& ") : s);
  const isNote = (rel) => rel.toLowerCase().endsWith(".md");
  const join = (dir, name) => (dir ? `${dir}/${name}` : name);

  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function removeTree(rel) {
    transaction(() => {
      for (const { id } of sql.subtree.all(rel, `${rel}/`, `${rel}0`)) {
        for (const remove of [sql.removeFile, sql.removeTags, sql.removeLinks, sql.removeNote]) remove.run(id);
      }
    });
  }

  let batch = [];

  async function flush() {
    const entries = batch;
    batch = [];
    if (!entries.length) return;
    await Promise.all(
      entries.map(async (entry) => {
        entry.text = "";
        if (entry.type === "file" && isNote(entry.rel) && entry.size <= MAX_NOTE_BYTES) {
          entry.text = await fsp.readFile(path.join(vault, entry.rel), "utf8").catch(() => null);
        }
      })
    );
    transaction(() => {
      for (const { rel, type, mtime, size, text } of entries) {
        if (text === null) continue; // deleted or unreadable: the next check sorts it out
        const slash = rel.lastIndexOf("/");
        const name = rel.slice(slash + 1).replace(/\.md$/i, "");
        const { id } = sql.upsert.get(rel, rel.slice(0, Math.max(0, slash)), type, name.toLowerCase(), rel.toLowerCase(), mtime, size);
        sql.removeTags.run(id);
        sql.removeLinks.run(id);
        sql.removeNote.run(id);
        if (type !== "file" || !isNote(rel)) continue;
        sql.addNote.run(id, splitUnspaced(name), splitUnspaced(text));
        for (const tag of extractTags(text)) sql.addTag.run(tag, id);
        for (const target of extractLinks(text)) sql.addLink.run(linkKey(target), id, target);
      }
    });
    // Let searches in between batches.
    await new Promise((resolve) => setImmediate(resolve));
  }

  async function add(entry) {
    batch.push(entry);
    if (batch.length >= BATCH) await flush();
  }

  const watchers = new Map();
  let unwatched = false;

  function watch(dir) {
    if (watchers.has(dir)) return;
    try {
      const watcher = fs.watch(path.join(vault, dir), { persistent: false }, (_event, name) => changed(name ? join(dir, name.toString()) : dir));
      watcher.on("error", () => unwatch(dir));
      watchers.set(dir, watcher);
    } catch {
      unwatched = true; // no support here, or out of watchers
    }
  }

  function unwatch(dir) {
    for (const [key, watcher] of watchers) {
      if (key !== dir && !key.startsWith(`${dir}/`)) continue;
      watcher.close();
      watchers.delete(key);
    }
  }

  async function syncFile(rel, known) {
    const st = await fsp.stat(path.join(vault, rel)).catch(() => null);
    if (!st) return;
    if (known && known.type === "file" && known.mtime === st.mtimeMs && known.size === st.size) return;
    if (known && known.type !== "file") removeTree(rel);
    await add({ rel, type: "file", mtime: st.mtimeMs, size: st.size });
  }

  async function syncDir(start) {
    const pending = [start];
    while (pending.length) {
      const dir = pending.pop();
      watch(dir); // before reading, so nothing slips in between
      let entries;
      try {
        entries = await fsp.readdir(path.join(vault, dir), { withFileTypes: true });
      } catch (err) {
        // Only forget a folder that is really gone, not a drive that is briefly unavailable.
        if (err.code === "ENOENT" && dir) {
          unwatch(dir);
          removeTree(dir);
        }
        continue;
      }
      const known = new Map(sql.children.all(dir).map((row) => [row.path, row]));
      const files = [];
      for (const entry of entries) {
        if (ignoredNames.has(entry.name) || !(entry.isDirectory() || entry.isFile())) continue;
        const rel = join(dir, entry.name);
        const row = known.get(rel);
        known.delete(rel);
        if (entry.isDirectory()) {
          if (row && row.type !== "dir") removeTree(rel);
          if (row?.type !== "dir") await add({ rel, type: "dir", mtime: 0, size: 0 });
          pending.push(rel);
        } else files.push([rel, row]);
      }
      for (let i = 0; i < files.length; i += 32) await Promise.all(files.slice(i, i + 32).map((args) => syncFile(...args)));
      for (const rel of known.keys()) {
        unwatch(rel);
        removeTree(rel);
      }
    }
    await flush();
  }

  async function syncPath(rel) {
    if (rel.split("/").some((name) => ignoredNames.has(name))) return;
    if (!rel) return syncDir("");
    const st = await fsp.lstat(path.join(vault, rel)).catch((err) => (err.code === "ENOENT" || err.code === "ENOTDIR" ? null : undefined));
    if (st === undefined || st?.isSymbolicLink()) return;
    if (!st) {
      unwatch(rel);
      if (sql.one.get(rel)) removeTree(rel);
      return;
    }
    const row = sql.one.get(rel);
    if (st.isDirectory()) {
      if (row && row.type !== "dir") removeTree(rel);
      if (row?.type !== "dir") await add({ rel, type: "dir", mtime: 0, size: 0 });
      return syncDir(rel);
    }
    if (st.isFile()) await syncFile(rel, row);
    await flush();
  }

  // Index updates run one at a time.
  let queue = Promise.resolve();
  const enqueue = (fn) => {
    queue = queue.then(fn).catch((err) => console.error(`Search index: ${err.message}`));
    return queue;
  };

  const changedPaths = new Set();
  let changedTimer = null;
  function changed(...paths) {
    for (const p of paths) changedPaths.add(p);
    changedTimer ??= setTimeout(syncChanged, 200);
  }

  function syncChanged() {
    clearTimeout(changedTimer);
    changedTimer = null;
    const batchOfPaths = [...changedPaths];
    changedPaths.clear();
    return enqueue(async () => {
      for (const p of batchOfPaths) await syncPath(p);
    });
  }

  let ready = false;
  async function checkAll() {
    const started = Date.now();
    unwatched = false;
    await enqueue(() => syncDir(""));
    ready = true;
    const pause = Math.max(unwatched ? CHECK_EVERY_UNWATCHED_MS : CHECK_EVERY_MS, 20 * (Date.now() - started));
    setTimeout(checkAll, pause);
  }

  // FTS5 query for one term: a quoted phrase, open-ended unless the user quoted it.
  function ftsTerm({ value, exact }) {
    if (!/[\p{L}\p{N}]/u.test(value)) return null;
    return `"${splitUnspaced(value).trim()}"${exact || UNSPACED.test(value) ? "" : "*"}`;
  }

  function find(terms) {
    const text = terms.filter((t) => t.type === "text");
    const wanted = text.filter((t) => !t.exclude);
    const unwanted = text.filter((t) => t.exclude);

    // Conditions that apply however a file is found.
    const where = [];
    const args = [];
    for (const { type, value, exclude } of terms) {
      const not = exclude ? "NOT " : "";
      if (type === "path") {
        where.push(`${not}instr(f.path_lower, ?) > 0`);
        args.push(value);
      } else if (type === "tag") {
        where.push(`f.id ${not}IN (SELECT file FROM tags WHERE tag = ? OR (tag > ? AND tag < ?))`);
        args.push(value, `${value}/`, `${value}0`);
      }
    }
    for (const term of unwanted) {
      where.push("instr(f.name_lower, ?) = 0");
      args.push(term.value);
      const fts = ftsTerm(term);
      if (!fts) continue;
      where.push("f.id NOT IN (SELECT rowid FROM notes WHERE notes MATCH ?)");
      args.push(fts);
    }
    const run = (from, conditions, values, limit) => {
      const all = [...conditions, ...where];
      const rows = db
        .prepare(
          `SELECT f.path, f.type, f.mtime, count(*) OVER () AS total FROM ${from}
           WHERE ${all.join(" AND ") || "1"} ORDER BY f.type = 'dir' DESC, f.mtime DESC, f.path LIMIT ?`
        )
        .all(...values, ...args, limit);
      return { rows, total: rows[0]?.total || 0 };
    };

    if (!wanted.length) return run("files f", ["f.type = 'file'"], [], RESULT_LIMIT);
    const nameHas = wanted.map(() => "instr(f.name_lower, ?) > 0");
    const values = wanted.map((t) => t.value);
    const byName = run("files f", nameHas, values, RESULT_LIMIT);
    const fts = wanted.map(ftsTerm);
    if (fts.includes(null)) return byName;
    // LIMIT 1 still reports the total when the names already fill the page.
    const byText = run(
      "notes JOIN files f ON f.id = notes.rowid",
      ["notes MATCH ?", `NOT (${nameHas.join(" AND ")})`],
      [fts.join(" AND "), ...values],
      Math.max(1, RESULT_LIMIT - byName.rows.length)
    );
    return { rows: [...byName.rows, ...byText.rows].slice(0, RESULT_LIMIT), total: byName.total + byText.total };
  }

  async function search(query) {
    const terms = parseQuery(query);
    const { rows, total } = terms.length ? find(terms) : { rows: [], total: 0 };
    const results = await Promise.all(
      rows.map(async ({ path: rel, type, mtime }) => {
        const result = { path: rel, name: path.posix.basename(rel), type, mtime };
        if (type !== "file" || !isNote(rel)) return result;
        const text = await fsp.readFile(path.join(vault, rel), "utf8").catch(() => null);
        return { ...result, snippet: text === null ? null : makeSnippet(text, terms) };
      })
    );
    return { results, total, contents: true, indexing: !ready, indexed: ready ? undefined : sql.count.get().n };
  }

  const namedLike = (target) => sql.named.all(linkKey(target)).map((row) => row.path);

  // The path is null when no file fits. "complete" says if every file has been looked at.
  function resolve(from, target) {
    return { path: resolveLink(from, target, namedLike(target)), complete: ready };
  }

  async function backlinks(note, limit) {
    // The reader may come straight from the note where they just added the link.
    if (ready && changedPaths.size) await syncChanged();
    const candidates = namedLike(note);
    const pointsHere = (from, target) => linkKey(target) === linkKey(note) && resolveLink(from, target, candidates) === note;
    const found = new Map();
    for (const row of sql.linksTo.all(linkKey(note))) {
      if (row.path !== note && !found.has(row.path) && pointsHere(row.path, row.target)) found.set(row.path, row.mtime);
    }
    const newest = [...found].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).slice(0, limit);
    const results = await Promise.all(
      newest.map(async ([rel, mtime]) => {
        const text = await fsp.readFile(path.join(vault, rel), "utf8").catch(() => null);
        const snippet = text === null ? null : makeLinkSnippet(text, (target) => pointsHere(rel, target));
        return { path: rel, name: path.posix.basename(rel), type: "file", mtime, snippet };
      })
    );
    return { results, total: found.size, indexing: !ready };
  }

  // Notes to suggest while a link is being typed, with the text that links to them.
  function names(query, from) {
    const value = query.toLowerCase();
    // Notes in the same top-level folder are the likeliest.
    const area = from.slice(0, from.indexOf("/") + 1);
    return sql.namesLike.all(value, value, area, area, value).flatMap(({ path: rel }) => {
      const target = wikiTarget(from, rel, namedLike(rel));
      return target ? [{ path: rel, target }] : [];
    });
  }

  const under = (rel) => sql.under.all(rel, `${rel}/`, `${rel}0`);

  // The links that a move could break or point elsewhere, and the file each one means now:
  // links to the old or new names, and links inside the notes that move.
  async function beforeMove(from, to) {
    if (!ready) return null;
    if (changedPaths.size) await syncChanged();
    const moving = under(from).filter((row) => row.type === "file");
    const keys = new Set(moving.map((row) => linkKey(row.path)));
    keys.add(linkKey(to));
    const links = new Map();
    const files = new Map();
    const note = (file, target) => {
      const key = linkKey(target);
      if (!files.has(key)) files.set(key, namedLike(target));
      const wanted = resolveLink(file, target, files.get(key));
      if (wanted) links.set(`${file}\n${target}`, { file, target, wanted });
    };
    for (const key of keys) for (const row of sql.linksTo.all(key)) note(row.path, row.target);
    for (const { id, path: rel } of moving) for (const row of sql.linksFrom.all(id)) note(rel, row.target);
    return [...links.values()];
  }

  // Moved files keep their text, so a folder doesn't have to be read again.
  function renameFolder(from, to) {
    if (sql.one.get(from)?.type !== "dir") return;
    transaction(() => {
      for (const { id, path: old } of under(from)) {
        const rel = to + old.slice(from.length);
        const beaten = sql.one.get(rel); // a watcher was faster
        if (beaten) for (const remove of [sql.removeFile, sql.removeTags, sql.removeLinks, sql.removeNote]) remove.run(beaten.id);
        const slash = rel.lastIndexOf("/");
        const name = rel.slice(slash + 1).replace(/\.md$/i, "");
        sql.rename.run(rel, rel.slice(0, Math.max(0, slash)), rel.toLowerCase(), name.toLowerCase(), id);
      }
    });
  }

  // Which links have to change so that they still mean the same file.
  async function afterMove(from, to, links) {
    await enqueue(() => renameFolder(from, to));
    changedPaths.add(from).add(to);
    await syncChanged();
    const moved = (p) => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
    const edits = new Map();
    let skipped = 0;
    for (const { file, target, wanted } of links) {
      const rel = moved(file);
      const path = moved(wanted);
      if (resolveLink(rel, target, namedLike(target)) === path) continue;
      const candidates = namedLike(path);
      const change = {
        wiki: wikiTarget(rel, path, candidates, { full: target.replace(/^\/+/, "").includes("/") }),
        markdown: markdownTarget(rel, path, candidates)
      };
      if (!change.wiki) skipped += 1;
      if (!edits.has(rel)) edits.set(rel, {});
      edits.get(rel)[target] = change;
    }
    return { edits: [...edits], skipped };
  }

  const answers = { search, backlinks, resolve, names, beforeMove, afterMove };

  parentPort.on("message", async ({ id, question, args, touch }) => {
    if (touch) return changed(...touch);
    try {
      parentPort.postMessage({ id, result: await answers[question](...args) });
    } catch (err) {
      parentPort.postMessage({ id, error: err.message });
    }
  });
  void checkAll();
}

if (isMainThread) module.exports = { createSearchIndex };
else runWorker(workerData);
