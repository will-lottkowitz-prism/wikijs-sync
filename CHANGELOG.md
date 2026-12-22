# Changelog
- 3.0.2 update - fixes rendering refresh bug

- **Wiki.js 3.x support** (dual): the server generation is detected per URL (`/_api/sites/current`) and calls go to GraphQL (2.x) or REST `/_api/sites/{siteId}/...` (3.x). Pages are listed by walking the 3.x tree (its `GET /pages` is unimplemented); assets upload as raw bodies by folder path; a changed path is a separate move call.
- Page ids may be UUID strings; an id from the other generation is dropped and the page re-matched by path.
- 3.x path rules (`strictPaths`), matched to the server's own slugging (probed on 3.11): lowercase, non letters/digits -> `-`; asset folder and file names likewise; no illegal-path renames; `fileForPagePath` reuses existing mixed-case local folders.
- 3.x: a file the site refuses as an attachment (`assetIsPageExtension`, e.g. `.html`) is uploaded as an `html`/`code` page instead; those pages are not downloaded back as Markdown. `getPageByPath` lists only the page's own folder.
- 3.x listing timestamps differ from the page's own by ms: `updatedAt` compared with 1 s slack.
- Verified end to end on a live 3.11 wiki (193 pages, 19 assets): create, no-op re-sync, edit, remote edit, delete, restore; 3.x needs a *personal access token* (an API key gets 401 on save).

- Upload Folder now asks whether to re-upload all assets or skip unchanged ones (previously always skipped unchanged). Sync Folder is unchanged.
- Asset folder slugs now keep `+ # ( ) ,` (Wiki.js accepts them), so a folder like `ticketing+forgejo_git` matches its page path and relative asset links resolve. Previously every non `[a-z0-9_-]` char became `-`. Existing flattened asset folders on the server are orphaned on next sync; remove them in Admin > Assets.

## 1.0.2 — 2026-12-23

- CHANGME


## 1.0.1 — 2026-12-23

- CHANGME


## 1.0.0 — 2026-12-23

- Wiki.js 3.x support (auto-detected alongside 2.x): REST client, UUID page ids, 3.x path/asset slugging, html/txt files uploaded as pages


## 0.15.5 — 2026-11-17

- Asset folder slugs keep + # ( ) , so asset folders match page paths


## 0.15.4 — 2026-11-10

- Fixed handling of index.md and home.md links:


## 0.15.3 — 2026-10-23

- Failed asset uploads (HTTP 500/413) now note the Wiki.js upload size limit; unit tests for asset rename helpers


## 0.15.2 — 2026-10-23

- lowercasePaths also renames asset folders to their server slug (lowercase, spaces -> -), and fixes stale asset paths after a folder rename


## 0.15.1 — 2026-10-22

- **Assets are matched to the server by Wiki.js's stored name** (lowercase,
  spaces -> `_`). Previously a file like `FLEX Thesis.pdf` was never found
  (the server holds `flex_thesis.pdf`), so it re-uploaded on every sync. With
  `lowercasePaths` on, local asset files are renamed to that name (not through
  symlinked folders); with it off they are only compared by it.
- **Never renames files through a symlinked folder.** The illegal-path /
  `lowercasePaths` rename left the real file in another repo renamed (and lost
  track of it). A file under a symlinked folder is now left where it is and
  syncs under its legal page path.
- **`lowercasePaths` renames a mixed-case folder once** (`Services` ->
  `services`, keeping images and everything else in it, and re-keying the
  metadata) instead of creating a lowercase twin beside it. If a lowercase twin
  already exists it falls back to per-file moves.

## 0.15.0 — 2026-10-22

- Lowercase page paths setting (lowercasePaths) with auto-move of mixed-case pages; changed assets are replaced (size/mtime check) instead of skipped; local deletions are remembered and the next sync offers to delete the server page (trackDeletions).


## 0.14.1 — 2026-10-22

- Fix asset links: folder segments are slugified (lowercase) to match the Wiki.js asset folders, so logged/linked asset URLs resolve; slugifyFolderSegment moved to pathmap with tests.


## 0.14.0 — 2026-09-21

- **New `single-file` metadata storage.** `wikijsSync.metadataStorage` (and
  `"metadataStorage"` in `.wikisync.json`, per folder) now also accepts
  `"single-file"`: one **`.wikijs.metadata.json`** at the sync root (the folder
  holding the `.wikisync.json`; `contentDir` in legacy mode) holds the metadata
  for every page beneath it, keyed by path relative to the file. The `.md` files
  stay pure Markdown and there is no dotfile per page. Commit the file.
  - Written atomically, edits serialized so concurrent saves can't drop an entry,
    and never overwritten while it can't be parsed.
  - **Normalize Metadata (Folder)** also prunes entries whose page file is gone.
- **Every storage mode now stores only non-default values.** A field is written
  only when it differs from what the extension computes for the file anyway —
  `title` from the first `# Heading` (else the filename), empty `description`,
  `markdown`/`en`, published, public, no tags. `id`, `updatedAt` and `syncHash`
  are always stored. Because a default is calculated, not stored, it follows the
  file: rename a page's `.md` or edit its heading and a default title updates on
  the next sync with nothing to migrate. A typical page's whole front matter is
  now three lines. Files written by earlier versions are tidied to the short form
  the next time they sync (no network call, no page-history bump).
- **Renaming or moving a page carries its metadata with it — now for folders
  too, and for the single file.** In the Explorer, a renamed/moved `.md` keeps its
  sidecar (as before); a renamed/moved *folder* re-keys every page under it in
  `.wikijs.metadata.json`; a move that crosses sync roots, or lands in a folder
  with a different storage mode, writes the metadata into the destination's mode.
  A rename outside VS Code (`mv`, `git mv`) fires no event and can't be followed.
- An unknown `metadataStorage` value now falls back to `frontmatter` instead of
  being passed through.
- An empty front-matter block (`---` straight into `---`) is now recognised, so a
  page with nothing to store still round-trips.

## 0.13.0 — 2026-09-11

- **Metadata can be kept in a sidecar file instead of front matter.** New
  `wikijsSync.metadataStorage` setting (and a `"metadataStorage"` field in
  `.wikisync.json`, per folder): `"frontmatter"` (default, unchanged) or
  `"sidecar"`. In sidecar mode a page's `.md` file is **pure Markdown** — the
  `id`, `title`, `tags`, `updatedAt`, `syncHash` and the rest live in a hidden
  sibling `.<name>.md.wikisync.yaml`. Useful when the same `.md` files are also
  published somewhere other than the wiki and shouldn't carry a block of sync
  bookkeeping. Commit the `.wikisync.yaml` files alongside the `.md` files.
  - Switching a folder's mode migrates each file the next time it syncs (no
    network call, no page-history bump), or run **Normalize Metadata (Folder)**
    to convert a whole tree offline.
  - Sidecars are renamed/moved automatically when their `.md` is renamed or
    moved in the Explorer, and are skipped by the folder walk and asset upload.
- **"Normalize Front Matter (Folder)" is now "Normalize Metadata (Folder)"** and
  is storage-mode aware (it also migrates files between the two modes).


## 0.12.0 — 2026-09-09

- **Symlinked pages and folders are followed when syncing a folder.**
  `fs.readdir` doesn't resolve links and reports a symlink as neither a file nor
  a directory, so the folder walk silently skipped every symlinked `.md` and
  every symlinked subfolder. For a wiki page kept as a symlink into another repo
  (e.g. an extension README), **Sync Folder** then treated it as having no local
  file and, in its end-of-run download pass, wrote the server copy straight
  *through* the link — repeatedly overwriting the real file with a stale server
  revision. The walk now resolves a link to classify its target, with a
  realpath guard against symlink cycles.


## 0.11.0 — 2026-09-09

- **Page paths no longer mangle characters Wiki.js actually accepts.** 0.10.0's
  sanitizer was an allow-list — anything but a letter, digit or `_ ~ -` became
  `-` — so a file named with `+`, `#`, `(`, `)`, `,`, `!`, `'`, `&` or `=` was
  treated as an illegal location and renamed, even though Wiki.js stores all of
  those verbatim. If the file had already adopted a page `id`, that forced
  rename knocked it off its page: the next **Sync Folder** saw "id lives
  elsewhere", the move/copy prompt fired, and the page was left duplicated while
  the original re-downloaded under its old name — so the prompt came back every
  run. The sanitizer is now a deny-list matched to Wiki.js's real rules
  (`server/models/pages.js` rejects only `.`, space, `\`, `//`;
  `server/helpers/page.js` strips `" \ | < > : * ?` and control chars; the first
  segment still can't be a single char, locale code or reserved word).
- **Sync Folder no longer re-creates a renamed/moved page under its old
  filename.** The end-of-run "download pages with no local file" pass now skips
  any page id a local file in the run already claims.


## 0.10.1 — 2026-09-09

- **Sync Folder's "changed both locally and on the server" prompt now has
  "Upload All" / "Download All"** — pick one resolution once and it applies to
  every remaining conflict in the run (same as the move/copy and rename
  prompts). Cancelling still leaves that file untouched.

## 0.10.0 — 2026-09-08

- **Page paths are always sanitized to a form Wiki.js accepts.** Wiki.js rejects
  a path containing `.`, a space, `\` or `//`, and a first segment that's a
  single character, a locale code, or a reserved word (`js`, `api`, …). The path
  derived from a file's location now has those mapped out (illegal characters →
  `-`, case preserved), so a page like `Node.js Notes.md` uploads cleanly
  instead of failing.
- **Local files with an illegal location are renamed.** When a file's name or
  folder would produce a path Wiki.js won't take, the extension renames the
  local file to the sanitized form so local and remote agree and round-trips
  stay stable. New setting `wikijsSync.autoRenameIllegalPaths`: `prompt`
  (default — asks, with a "Rename All" button for bulk runs), `auto` (rename +
  log), `off` (skip the file and report it). Renaming does **not** fix
  `[links](/other/page.md)` in other files that point at the old name.
- **`path:` is stripped from files that were otherwise unchanged.** Older
  versions stored a `path:` line in the front matter; 0.9.0 stopped writing it
  but only rewrote a file when it actually synced, so untouched files kept the
  stale line. **Sync Folder** now tidies those in place (reported as `tidied`) —
  no network call, no page-history bump.
- **New command: Normalize Front Matter (Folder).** Rewrites every `.md` under a
  folder so its front-matter block is canonical (drops `path:` and any unknown
  keys, fixes key order) — page bodies untouched, no network access at all. A
  one-shot cleanup that needs no token or wiki URL.

## 0.9.0 — 2026-09-03

- **`path` is gone from the front matter.** A page's Wiki.js path is now derived
  entirely from where the file lives relative to the folder its `.wikisync.json`
  maps to (the same rule that already decided where downloads land). Move or
  rename a file and the page moves with it on the next sync — its `id` still
  travels in the front matter, so history is preserved. A stale `path:` line in
  an older file is ignored and dropped the next time the file is written.
  - `syncHash` no longer folds in the path, so every file gets **one re-upload**
    on the first sync after upgrading, then settles (same as the 0.8.0 change).
- **"Move or new page?" now has an "…All" button.** When a file carries an `id`
  but sits where that page isn't on the server, the extension still asks whether
  it's a genuine move or a copy that should become its own new page — but during
  a bulk reorganisation you can answer once (**Move All** / **New Page for All**)
  and it applies to every remaining file in that run.
- Fixed a moved file being re-created at its **old** path locally after
  **Sync Folder** pushed the move (the stale entry in the page list was
  re-downloaded).

## 0.8.3 — 2026-09-03

- **Fix: sync repeatedly failed for a page that exists on the server but has no
  `id` in the local file** — `Variable "$id" of required type "Int!" was not
  provided`. When `createPage` reported "already exists" and the extension
  adopted the server id to update instead, the `PageMeta`'s own (undefined)
  `id` field clobbered the real id in the GraphQL variables, so Wiki.js got
  `$id: null` and rejected the whole mutation. The id is now applied last.

## 0.8.1 — 2026-09-02

- **Self-update.** On startup the extension checks a release manifest for a
  newer sideloaded build and can install it itself, then offers a reload.
  Settings: `wikijsSync.updateFeeds` (an `http(s)` URL or a local synced path to
  a `latest.json`), `wikijsSync.autoUpdate` (`auto` / `prompt` / `off`),
  `wikijsSync.updateCheckIntervalHours`. Command: **Wiki.js Sync: Check for
  Updates**. Marketplace installs update natively and can leave this `off`.

## 0.8.0 — 2026-09-02

Fixed **Sync Folder with Wiki (Two-Way)** never settling — a re-sync of an
untouched folder used to re-upload (or re-download) every file, bumping page
history on the wiki and churning the local front matter each time.

- **Real three-way sync.** Each `.md` is compared against its last-synced state:
  unchanged both sides → **skipped**; changed only locally → pushed; changed only
  on the server → pulled; changed on **both** → a prompt to pick the winner. The
  run summary now reports how many files were skipped as unchanged.
- **`syncHash` front-matter field** — a sha256 of the page body + stored metadata
  at the last sync, so "unchanged" can be detected without fetching and diffing
  the remote copy. Extension-managed; don't hand-edit. Files synced before this
  release get one re-upload on the next sync, then settle.
- **Timestamps compared by parsed instant**, not raw string. Wiki.js's GraphQL
  serializes `updatedAt` differently between `pages.list`, `pages.single` and
  mutation results (ms precision / timezone), which previously made every sync
  see a phantom change and flip-flop between upload and download.

## 0.7.0 — 2026-09-02

Ported the sftp plugin's per-folder config model.

- **`.wikisync.json` per-folder config.** Drop one into any folder to map it to a
  Wiki.js path (`wikiPath`), pick a wiki (`url`) and token (`token`), and choose
  which files sync. The nearest one walking up from the file/folder you act on
  wins. JSON schema + completion in the editor. Main use case: a `.wikisync.json`
  in each project's `docs/` folder so the project owns its slice of the wiki.
- **File selection in the same file:** `assets` (`true` = non-`.md` files upload
  as assets, `false` = only `.md` syncs), `include` (whitelist globs), `exclude`
  (ignorelist globs).
- **Settings** are all native now: added `wikijsSync.token`,
  `wikijsSync.syncNonMarkdownAsAssets`, `wikijsSync.exclude`. `wikijsSync.url`
  and `wikijsSync.contentDir` still work as fallbacks when there's no
  `.wikisync.json`.
- **Token** resolution: `.wikisync.json` `"token"` → **Set API Token**
  (SecretStorage) → `wikijsSync.token` setting.
- New command **Wiki.js Sync: Add .wikisync.json to This Folder** (right-click a
  folder).
- Status-bar item showing which wiki / path the active Markdown file resolves to
  (like the sftp plugin's profile indicator); click to open the governing
  `.wikisync.json`.
- `index.md` at a synced folder's root maps to the folder's `wikiPath` itself
  (section landing page).
- The folder commands (**Sync / Upload / Download Folder**) now work anywhere,
  scoped by the resolved `.wikisync.json`. **Download/Upload All Pages** stay as
  the legacy whole-wiki mirror over `wikijsSync.contentDir`.
- chore: bundled with `esbuild` (one `dist/extension.js` instead of a `tsc` file
  tree); added `eslint` + `prettier`; pure path/glob logic extracted to
  `pathmap.ts` and covered by the monorepo `vitest` suite. Removed the unused
  `"private": true`.

## 0.6.0

- Added **Wiki.js Sync: Upload Folder (Push Subtree)** and **Download Folder
  (Pull Subtree)** — one-way sync of a right-clicked subfolder and everything
  under it.

## 0.5.0 and earlier

- Download/upload Wiki.js pages as local Markdown with YAML front matter,
  two-way folder sync, asset mirroring, upload-on-save, conflict detection via
  `updatedAt`.
