#!/usr/bin/env node
// MCP (Model Context Protocol) server for a vault, over stdio: one JSON-RPC message per line.
// stdout carries the protocol only, so anything meant for people goes to stderr.
const fsp = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { ensureInsideVault, getAppVersion, mkdirp, readFileUtf8, shouldIgnoreName } = require("./server.js");

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const LIST_LIMIT = 200;
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 50;
const MAX_NOTE_BYTES = 5 * 1024 * 1024;

// A problem the assistant can act on. It is returned as a tool error, not a protocol error.
class ToolError extends Error {}

const TOOLS = [
  {
    name: "notes_list",
    title: "List notes",
    description: `List Markdown notes, most recently modified first, at most ${LIST_LIMIT}. Pass "dir" to stay inside one folder.`,
    inputSchema: {
      type: "object",
      properties: { dir: { type: "string", description: 'Folder relative to the vault, e.g. "Projects". Omit for the whole vault.' } }
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: listNotes
  },
  {
    name: "notes_search",
    title: "Search notes",
    description:
      "Search note paths and contents, most recently modified first. Case-insensitive. The query is matched as one phrase, so prefer a distinctive word.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Word or exact phrase to find." },
        dir: { type: "string", description: "Only search inside this folder." },
        limit: { type: "integer", minimum: 1, maximum: SEARCH_MAX_LIMIT, description: `Default ${SEARCH_DEFAULT_LIMIT}.` }
      },
      required: ["query"]
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: searchNotes
  },
  {
    name: "notes_read",
    title: "Read a note",
    description: "Read one Markdown note.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: 'Path relative to the vault, ending in .md, e.g. "Projects/Plan.md".' } },
      required: ["path"]
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: readNote
  },
  {
    name: "notes_write",
    title: "Write a note",
    description:
      "Create a Markdown note. Missing folders are created. An existing note is only replaced, in full, when overwrite is true: read it first.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the vault, ending in .md." },
        content: { type: "string", description: "The whole note, as Markdown." },
        overwrite: { type: "boolean", description: "Replace the note if it exists. Default false." }
      },
      required: ["path", "content"]
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: writeNote
  }
];

function parseArgs(argv) {
  const args = { vault: process.env.OBSIDIAN_VAULT, readOnly: false };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--vault") args.vault = argv[++i];
    else if (argv[i] === "--read-only") args.readOnly = true;
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return args;
}

const isNote = (name) => name.toLowerCase().endsWith(".md");

// ensureInsideVault only looks at the text of a path. This also follows symbolic links, and keeps
// out of the folders the app hides (.obsidian, .git…).
async function resolveInVault(vault, input) {
  let abs;
  try {
    abs = ensureInsideVault(vault, input);
  } catch {
    throw new ToolError(`Path must stay inside the vault: ${input}`);
  }
  let existing = abs;
  let real = null;
  while (real === null) {
    try {
      real = await fsp.realpath(existing);
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      const danglingLink = await fsp.lstat(existing).then(() => true, () => false);
      if (danglingLink) throw new ToolError(`Path goes through a broken link: ${input}`);
      existing = path.dirname(existing);
    }
  }
  const outside = (p) => p !== vault && !p.startsWith(vault.endsWith(path.sep) ? vault : vault + path.sep);
  if (outside(real)) throw new ToolError(`Path must stay inside the vault: ${input}`);
  const hidden = (p) => path.relative(vault, p).split(path.sep).some((name) => name && shouldIgnoreName(name.toLowerCase()));
  if (hidden(abs) || hidden(real)) throw new ToolError(`Path is in a folder Browsidian ignores: ${input}`);
  return { abs, rel: path.relative(vault, abs).split(path.sep).join("/") };
}

async function resolveNote(vault, input) {
  if (typeof input !== "string" || !input.trim()) throw new ToolError('"path" is required.');
  if (!isNote(input)) throw new ToolError(`Path must end in .md: ${input}`);
  return resolveInVault(vault, input);
}

// Every note under a folder, newest first. Links are not followed.
async function collectNotes(vault, dir) {
  if (dir !== undefined && typeof dir !== "string") throw new ToolError('"dir" must be a string.');
  const root = await resolveInVault(vault, (dir || "").replace(/^\/+/, ""));
  const st = await fsp.stat(root.abs).catch(() => null);
  if (!st || !st.isDirectory()) throw new ToolError(`No folder at ${dir}.`);

  const notes = [];
  const pending = [root.abs];
  while (pending.length) {
    const current = pending.pop();
    const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (shouldIgnoreName(entry.name)) continue;
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(abs);
      if (!entry.isFile() || !isNote(entry.name)) continue;
      const noteStat = await fsp.stat(abs).catch(() => null);
      if (!noteStat) continue;
      notes.push({ abs, rel: path.relative(vault, abs).split(path.sep).join("/"), size: noteStat.size, mtime: noteStat.mtime });
    }
  }
  return notes.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
}

const day = (date) => date.toISOString().slice(0, 10);

async function listNotes(vault, { dir }) {
  const notes = await collectNotes(vault, dir);
  if (!notes.length) return "No notes found.";
  const lines = notes.slice(0, LIST_LIMIT).map((n) => `${n.rel}  (${n.size} bytes, modified ${day(n.mtime)})`);
  if (notes.length > LIST_LIMIT) lines.push("", `Showing ${LIST_LIMIT} of ${notes.length} notes. Pass a narrower "dir" to see the rest.`);
  return lines.join("\n");
}

async function searchNotes(vault, { query, dir, limit = SEARCH_DEFAULT_LIMIT }) {
  if (typeof query !== "string" || !query.trim()) throw new ToolError('"query" is required.');
  if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) {
    throw new ToolError(`"limit" must be a whole number from 1 to ${SEARCH_MAX_LIMIT}.`);
  }
  const pattern = new RegExp(query.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const hits = [];
  let more = false;
  for (const note of await collectNotes(vault, dir)) {
    const content = note.size > MAX_NOTE_BYTES ? "" : await fsp.readFile(note.abs, "utf8").catch(() => "");
    const at = content.search(pattern);
    if (at < 0 && !pattern.test(note.rel)) continue;
    if (hits.length === limit) {
      more = true;
      break;
    }
    const snippet = at < 0 ? "" : content.slice(Math.max(0, at - 80), at + 160).replace(/\s+/g, " ").trim();
    hits.push(`${note.rel}  (modified ${day(note.mtime)})${snippet ? `\n  ${snippet}` : ""}`);
  }
  if (!hits.length) return "No notes found.";
  if (more) hits.push("", `Showing the ${limit} most recent matches. There are more.`);
  return hits.join("\n");
}

async function readNote(vault, { path: input }) {
  const { abs, rel } = await resolveNote(vault, input);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new ToolError(`No note at ${rel}.`);
  if (st.size > MAX_NOTE_BYTES) throw new ToolError(`${rel} is too large to read (${st.size} bytes).`);
  return readFileUtf8(vault, rel);
}

async function writeNote(vault, { path: input, content, overwrite = false }) {
  const { abs, rel } = await resolveNote(vault, input);
  if (typeof content !== "string" || !content.trim()) throw new ToolError('"content" is empty. Nothing was written.');
  if (typeof overwrite !== "boolean") throw new ToolError('"overwrite" must be true or false.');
  const existed = await fsp.stat(abs).then(() => true, () => false);
  try {
    await mkdirp(vault, path.posix.dirname(rel));
    // "wx" fails if the file exists, so a note that appears in the meantime is not lost either.
    await fsp.writeFile(abs, content, { encoding: "utf8", flag: overwrite ? "w" : "wx" });
  } catch (err) {
    if (err.code === "EEXIST" && existed) {
      throw new ToolError(`A note already exists at ${rel}. Pass overwrite: true to replace it.`);
    }
    throw new ToolError(`Could not write ${rel} (${err.code || err.message}).`);
  }
  return `${existed ? "Replaced" : "Created"} ${rel} (${Buffer.byteLength(content)} bytes).`;
}

const rpcError = (code, message) => Object.assign(new Error(message), { rpcCode: code });

async function handle(message, { vault, tools, version }) {
  const params = message.params || {};
  switch (message.method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "browsidian", version },
        instructions: `Markdown notes in the Obsidian vault "${path.basename(vault)}". Paths are relative to the vault. Notes link to each other as [[Note]].`
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: tools.map(({ run, ...tool }) => tool) };
    case "tools/call": {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) throw rpcError(-32602, `Unknown tool: ${params.name}`);
      try {
        return { content: [{ type: "text", text: await tool.run(vault, params.arguments || {}) }] };
      } catch (err) {
        if (!(err instanceof ToolError)) console.error(err);
        const reason = err instanceof ToolError ? err.message : `${tool.name} failed (${err.code || err.message}).`;
        return { content: [{ type: "text", text: reason }], isError: true };
      }
    }
    default:
      throw rpcError(-32601, `Method not found: ${message.method}`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.vault) throw new Error("No vault configured. Pass --vault /path/to/vault or set OBSIDIAN_VAULT.");
  const vault = await fsp.realpath(args.vault);
  if (!(await fsp.stat(vault)).isDirectory()) throw new Error(`Not a folder: ${args.vault}`);
  const context = {
    vault,
    version: await getAppVersion(),
    tools: TOOLS.filter((tool) => !args.readOnly || tool.annotations.readOnlyHint)
  };
  const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "Parse error" } });
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return send({ id: null, error: { code: -32600, message: "Invalid Request" } });
    }
    if (message.id === undefined || typeof message.method !== "string") return; // a notification or a response
    try {
      send({ id: message.id, result: await handle(message, context) });
    } catch (err) {
      send({ id: message.id, error: { code: err.rpcCode || -32603, message: err.message } });
    }
  });
  console.error(`Browsidian MCP server: ${vault}${args.readOnly ? " (read-only)" : ""}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
