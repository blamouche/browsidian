<p align="center">
  <img src="img/browsidian.png" alt="Browsidian" width="96" />
</p>

# Browsidian

Browsidian is a local web app to browse and edit an Obsidian vault directly in your browser.

![Screenshot](img/screenshot.png)

It supports four working modes:

- **Server mode**: a local Node.js server reads/writes files on disk in a configured vault folder.
- **Browser mode**: the browser accesses a folder you pick (File System Access API) and edits it directly (no vault configured on the server).
- **Demo mode**: a small in-browser “vault” stored in `localStorage` (useful for agents or browsers without folder picker support).
- **Dropbox mode**: connect to Dropbox and work on a remote vault (all file operations happen in the cloud).

## Features

- Browse vault folders and files (tree view)
- **Full-text search** over note contents and file names, with `"exact phrases"`, `-exclusions`, `path:folder` and `tag:name`
- Create folders and files
- In creation dialogs, press Enter to confirm
- New files must be Markdown (`.md`)
- Edit Markdown with **auto-save** (~1s inactivity) and **Ctrl+S**
- **Preview mode** (basic Markdown → HTML) by default, so text can be selected and copied; **Edit** button (or **Ctrl+E**) to edit Markdown
- Non-`.md` files show "File not supported" in preview
- Obsidian **wikilinks** in preview: `[[Note]]`, `[[Note|Alias]]` (click to navigate)
- Basic Markdown tables in preview
- **Properties** (the YAML block at the top of a note) shown as a list
- **Checkboxes** that can be ticked in preview, nested lists, footnotes, `==highlights==` and `~~strikethrough~~`
- Click a **tag** to find the notes that use it
- **Callouts** (`> [!note] Title`)
- Suggestions while typing a `[[link]]`
- **Links follow a note** that is renamed or moved (Server mode)
- **Ctrl+K** to search, then the arrow keys and Enter
- **Backlinks**: below each note, the notes that link to it
- **Images** from the vault in preview: `![[image.png]]`, `![alt](image.png)` (Server and Browser modes)
- **Mermaid diagrams** in preview (flowcharts, sequence diagrams, charts…), following the Dark / Light theme
- Drag & drop a file onto a folder to move it
- Right-click a file or folder to **rename**, **move** or **delete** it
- Click a folder to select it (used as default destination for new files/folders)
- Dark / Light mode toggle (persisted in `localStorage`)
- **Phone-friendly**: one screen at a time (files or note), with a **⋯** button for rename / move / delete
- Subtle, consistent UI styling (dark + light)
- Flat, subtle SVG icon set (no external dependencies)
- App logo + favicon
- Footer shows app version (from `/api/config` when available)

## Requirements

- Node.js 18+ (recommended)
- For **Browser mode**: Chrome / Edge / Brave (File System Access API)

## Production

Use the hosted app (Browser + Demo modes):

- https://browsidian.app.lamouche.fr/

Notes:

- The hosted app cannot access your filesystem in Server mode. Use Browser mode (folder picker) or Demo mode.
- The hosted app exposes `/api/config` (for the version), but not the vault file APIs.
- Dropbox mode requires server-side OAuth endpoints and `DROPBOX_APP_KEY`/`DROPBOX_APP_SECRET` env vars.

## Getting started

### Server mode (recommended for full Obsidian vault access)

Start the server with a vault:

```bash
node server.js --vault /path/to/your/vault
```

Or via env var:

```bash
OBSIDIAN_VAULT=/path/to/your/vault npm start
```

Open: `http://127.0.0.1:5173`

### Browser mode (no server vault)

Start the server without `OBSIDIAN_VAULT`/`--vault`:

```bash
npm start
```

Open the app, then click **Choose local vault** and select your vault folder.

### Demo mode

If your browser (or an automation agent) cannot use the folder picker, click **Try demo vault** in the “Open a vault” dialog.
The demo opens `Welcome.md` by default. `Diagrams.md` shows examples of Mermaid diagrams and charts.

### Dropbox mode

To use a vault stored on Dropbox, click **Connect Dropbox** in the “Open a vault” dialog and follow the OAuth flow.
Then pick the vault folder using the built-in Dropbox folder navigator (browse subfolders, go up, and optionally create a new folder).

Server configuration (local or Vercel):

- `DROPBOX_APP_KEY`
- `DROPBOX_APP_SECRET`
- `DROPBOX_REDIRECT_URI` (must be whitelisted in your Dropbox app, e.g. `https://your-domain/dropbox-oauth.html`)

Note: Dropbox file operations are proxied through the app backend (`/api/dropbox/files/*`) to avoid browser CORS limitations.

Troubleshooting:

- If Dropbox connect fails with an HTTP error, check the status bar message (it includes the backend error body when available).
- The Dropbox folder path is a Dropbox path (e.g. `/Apps/ObsidianVault`), not a local path like `/Applications/...`.
- If the folder doesn’t exist, the app can create it for you (optional prompt).

## Contributing (GitHub workflow)

This project uses a simple GitHub collaboration flow: work on a dedicated branch, then open a Pull Request (PR) to merge into `main`.

### 1) Create a working branch

Always branch from `main` and use the `features/my-feature` naming convention:

```bash
git checkout main
git pull --ff-only
git checkout -b features/my-feature
```

### 2) Develop and commit

- Keep changes focused (small PRs are easier to review).
- Use clear commit messages (what/why). If you rewrite history on your branch, use `git push --force-with-lease` (never on `main`).
- Update documentation (`README.md`) when behavior/usage changes.
- Avoid committing personal vault content or secrets (this app is meant to run locally).

### 3) Push and open a Pull Request

```bash
git push -u origin features/my-feature
```

Then on GitHub:

- Open a **Pull Request** from `features/my-feature` → `main`.
- Describe the change, add screenshots if UI changes, and list any manual checks you ran (e.g. `npm start`).
- Request a review and address feedback with follow-up commits.

### 4) Keep your branch up to date (optional)

If `main` moved while you were working:

```bash
git fetch origin
git rebase origin/main
```

## UI behavior

- **Preview vs Edit**
  - When a file is opened, the app shows an HTML preview.
  - Click **Edit** (or press **Ctrl+E**) to switch to Markdown editing. Clicking the preview only follows links, so text can be selected and copied.
  - The editor stays open until you click **Done** (or press **Ctrl+E** / **Esc**), including after a save or when the window loses focus.
  - New files open directly in the editor.
- **Small screens** (up to 900px wide)
  - Shows either the file list or the note. Opening a note shows it; **Files** goes back to the list without closing the note.
  - Tapping a folder opens or closes it. Tap **⋯** on a row for **Rename…**, **Move…** and **Delete**.
- **Note links**
  - Opening a note puts it in the address bar as `?note=<path relative to the vault>` (for example `/?note=Projects/Plan.md`).
  - Loading that URL opens the note directly and expands its folders in the tree, so the URL can be shared or bookmarked.
  - Browser Back/Forward move between the notes you opened; renaming or moving the open note updates the URL in place.
- **Vault controls**
  - Change/Disconnect actions are shown next to the current vault name.
- **Folder selection**
  - Click a folder row (name) to select it.
  - Selecting a folder clears the currently selected file.
  - Creating a new file/folder pre-fills its path using the selected folder.
  - Click the folder icon to expand/collapse.
  - When a folder path is pre-filled (ending with `/`), the cursor is placed at the end (no auto-selection).
- **Saving**
  - Auto-save runs after ~1.2s without typing (when a file is dirty).
  - Pending changes are saved when you click **Done** or open another note.
  - You can always press **Ctrl+S** (or click **Save**) to save immediately.
- **Renaming, moving and deleting**
  - Right-click a file or folder in the tree for **Rename…**, **Move…** and **Delete**.
  - **Move…** lets you type a destination folder or click through folders to it. A folder that doesn't exist is created.
  - Moving or renaming the open note (or a folder containing it) keeps it open. Existing files are never overwritten.
  - Wikilinks in other notes are not rewritten.
  - Drag a file from the tree and drop it on a folder to move it there (a confirmation dialog is shown).
  - You can also drop on empty tree space to move into the selected folder (or the vault root if none is selected).

## Markdown preview support (basic)

The preview is intentionally simple (no external dependencies; Mermaid is bundled in `public/vendor`). It supports:

- Properties: simple YAML (text, lists). A block it cannot read is shown as plain text.
- Headings (`#` to `######`)
- Paragraphs
- Line breaks inside paragraphs (single newline → line break)
- Bold/italic, `~~strikethrough~~`, `==highlight==`
- Quotes, and callouts: `> [!warning] Title`. With `[!note]-` or `[!note]+` they can be folded.
- Nested lists, and `- [ ]` checkboxes: ticking one saves the note
- Footnotes: `[^1]` with `[^1]: text`
- Inline code and fenced code blocks (```` ``` ```` or `~~~`), including blocks indented inside a list
- Mermaid diagrams in ```` ```mermaid ```` blocks
- Blockquotes
- Horizontal rules
- Links: `[label](https://example.com)`, plain web addresses, and relative links to notes: `[label](Note.md)`
- Images: `![alt](https://example.com/image.png)`, `![alt](images/photo.png)`, `![[photo.png]]`, with an optional width: `![[photo.png|300]]`
- Tables (header + separator row)
- Obsidian wikilinks: `[[Note]]`, `[[Note|Alias]]`, `[[Note#Heading]]`, `[[#Heading]]`

Notes:

- Mermaid is only downloaded when a note contains a diagram. A diagram with a syntax error shows the error and its source.
- Hover a diagram for **Copy source**.
- Vault images are looked up next to the note, then from the vault root, then by file name anywhere in the vault. They are not available in Demo and Dropbox modes yet.
- Table alignment markers are ignored (rendered as a normal table).

## Search

| Type | To find |
|---|---|
| `travel plan` | Notes with both words, or words that start with them |
| `"travel plan"` | The exact phrase |
| `travel -work` | Notes with the first word but not the second |
| `path:projects plan` | Only in files whose path contains `projects` |
| `tag:idea` | Notes with the tag `#idea` or `#idea/...` |

A single letter only matches as a word of its own. Upper and lower case are the same. Files whose name matches come first, then the most recently changed.

In **Server mode**, notes are searched with an index on disk, so searches stay fast in large vaults (a few milliseconds with 30,000 notes). It is built in the background the first time the server starts and then follows your changes, including those made in Obsidian.

- Searching inside notes needs Node.js 22.16 or newer. With older versions, only file names are searched.
- The index is stored outside the vault, in `~/.cache/browsidian`. It contains the words of your notes. Change the folder with `--index-dir` or `BROWSIDIAN_INDEX_DIR`. It is safe to delete while the server is stopped.
- On drives that do not report changes (some network drives), changes made outside the app can take a few minutes to show up in search.

In **Browser** and **Demo** modes, notes are read one by one for each search, which is slower in large vaults. In **Dropbox mode**, only file names are searched.

## Links between notes

A link such as `[[Plan]]` opens the note with that name: first one in the same folder, then anywhere in the vault, the least deeply nested one first. `[[Work/Plan]]` and `[[../Plan]]` also work.

When you rename or move a note or folder in Server mode, links that would no longer lead to the same note are updated, in all notes. Labels and headings are kept, and code blocks are not changed. This needs Node.js 22.16 or newer, and does not cover images added with `![](picture.png)`. In other modes links are not updated.

Below each note is a list of the notes that link to it. In Server mode it comes from the search index, so it needs Node.js 22.16 or newer. In Browser mode the list is made when you open it, because every note has to be read. It is not available in Dropbox mode.

## Security model

- In **Server mode**, file operations are restricted to the configured vault root (prevents `..` path traversal).
- In both modes, some directories are hidden from the tree: `.obsidian`, `.git`, `node_modules`, `.trash`, `.DS_Store`.
- In **Demo mode**, files are stored in your browser `localStorage` (no disk access).
- This app is meant to run locally on your laptop. Do not expose it publicly.

## Troubleshooting

- **I still see old UI text / behavior**
  - Hard refresh the page (disable cache).
  - Ensure you restarted the running `node server.js` process.
- **Choose local vault button is disabled**
  - Use Chrome/Edge/Brave and serve the app from `http://127.0.0.1` (recommended).
- **I can’t edit files in Browser mode**
  - The browser will ask for permission to read/write the selected folder. Accept it.

## License

Not specified.
