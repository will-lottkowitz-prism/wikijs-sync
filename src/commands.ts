import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import {
  AssetFolder,
  AssetFolderRef,
  AssetIsPageExtensionError,
  PageId,
  ROOT_ASSET_FOLDER,
  createPage,
  ensureAssetFolder,
  getPage,
  getPageByPath,
  getPageStub,
  listAssetFolders,
  deletePage,
  listAssets,
  isForeignPageId,
  listPages,
  updatePage,
  uploadAsset,
} from './wikijsClient';
import {
  PageMeta,
  V3_UPDATED_AT_TOLERANCE_MS,
  pageDigest,
  sameInstant,
} from './pageFile';
import {
  MetaLocation,
  loadPage,
  pageNeedsRewrite,
  relocateMetadata,
  savePage,
} from './pageStore';
import { assetNeedsUpload } from './assetSync';
import { symlinkedAncestor } from './fsGuards';
import {
  followFolderRenames,
  renameFileToServerName,
  serverAssetDir,
} from './assetRename';
import {
  addPending,
  findPending,
  listPending,
  removePending,
} from './pendingDeletes';
import { pruneCentralOrphans } from './centralStore';
import { isSidecarName } from './sidecar';
import {
  AutoRenameMode,
  CONFIG_FILENAME,
  SyncContext,
  assetDirForFile,
  assetLinkForFile,
  fileForPagePath,
  fileMatchesContext,
  findConfigFile,
  getSettings,
  pagePathForFile,
  resolveContext,
  resolveLegacyContext,
  resolveMetadataLocation,
  resolveToken,
  serverAssetName,
  slugifyFolderSegment,
  slugOptionsFor,
} from './config';

const TOKEN_KEY = 'wikijsSync.token';
const CONTENT_ROOT_CONTEXT_KEY = 'wikijsSync.contentDirs';

// -- context / target helpers -------------------------------------------------

function resolveTargetPath(uri?: vscode.Uri): string {
  if (uri) return uri.fsPath;
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active && active.scheme === 'file') return active.fsPath;
  throw new Error(
    'No file selected. Right-click a .md file, or open one in the editor, then retry.'
  );
}

// A best-effort path to resolve a context for the "All" commands and the token
// dialog: the active editor's folder, else the first workspace folder.
function ambientPath(): string {
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active && active.scheme === 'file') return active.fsPath;
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error('Open a workspace folder before using Wiki.js Sync.');
  }
  return folder.uri.fsPath;
}

interface FolderScope {
  /** Absolute path of the right-clicked folder. */
  folderPath: string;
  /** Wiki path prefix for pages under that folder ('' = the context's whole tree). */
  wikiPrefix: string;
}

function resolveFolderScope(
  ctx: SyncContext,
  uri: vscode.Uri | undefined,
  verb: string
): FolderScope {
  const folderPath = uri?.fsPath;
  if (!folderPath) {
    throw new Error(`Right-click a folder in the Explorer to ${verb} it.`);
  }
  const rel = path.relative(ctx.root, folderPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `"${folderPath}" is outside ${describeRoot(ctx)}. ${verb} from within that folder instead.`
    );
  }
  const relPosix = rel === '' ? '' : rel.split(path.sep).join('/');
  const wikiPrefix = [ctx.wikiPath, relPosix].filter(Boolean).join('/');
  return {
    folderPath,
    wikiPrefix: ctx.lowercasePaths ? wikiPrefix.toLowerCase() : wikiPrefix,
  };
}

function describeRoot(ctx: SyncContext): string {
  return ctx.configPath
    ? `the folder configured by ${path.relative(ctx.root, ctx.configPath) || CONFIG_FILENAME} (${ctx.root})`
    : `the content dir (${ctx.root})`;
}

// The remote pages at or under a wiki-path prefix ('' = all). With
// `ignoreCase`, pages still at a mixed-case path are found too, so they can be
// moved to their lowercase path.
function pagesUnder<T extends { path: string }>(
  pages: T[],
  prefix: string,
  ignoreCase = false
): T[] {
  const pre = ignoreCase ? prefix.toLowerCase() : prefix;
  return pages.filter((p) => {
    const pp = ignoreCase ? p.path.toLowerCase() : p.path;
    return pre === '' || pp === pre || pp.startsWith(`${pre}/`);
  });
}

// A page whose server path differs from the target only in letter case: with
// `lowercasePaths` on this is the migration to lowercase, not a real move.
function isCaseOnlyMove(ctx: SyncContext, from: string, to: string): boolean {
  return ctx.lowercasePaths && from !== to && from.toLowerCase() === to;
}

// `folder/index` or `folder/home` -> `folder`: the landing-page mapping, not a real move.
function isLandingMove(from: string, to: string): boolean {
  return from === `${to}/index` || from === `${to}/home`;
}

// Where a page's metadata is stored, for the context it syncs under.
function metaLoc(ctx: SyncContext): MetaLocation {
  return { storage: ctx.metadataStorage, root: ctx.root };
}

// -- registration -----------------------------------------------------------

export function registerCommands(context: vscode.ExtensionContext) {
  const out = vscode.window.createOutputChannel('Wiki.js Sync');

  context.subscriptions.push(
    out,
    vscode.commands.registerCommand('wikijsSync.setToken', () =>
      setToken(context)
    ),
    vscode.commands.registerCommand(
      'wikijsSync.initConfig',
      (uri?: vscode.Uri) => guarded(() => initConfig(out, uri))
    ),
    vscode.commands.registerCommand('wikijsSync.downloadAll', () =>
      guarded(() => downloadAll(context, out))
    ),
    vscode.commands.registerCommand('wikijsSync.pickAndDownload', () =>
      guarded(() => pickAndDownload(context, out))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.uploadFile',
      (uri?: vscode.Uri) => guarded(() => uploadFileCommand(context, out, uri))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.downloadFile',
      (uri?: vscode.Uri) =>
        guarded(() => downloadFileCommand(context, out, uri))
    ),
    vscode.commands.registerCommand('wikijsSync.uploadAll', () =>
      guarded(() => uploadAll(context, out))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.uploadAsset',
      (uri?: vscode.Uri) => guarded(() => uploadAssetCommand(context, out, uri))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.syncFolder',
      (uri?: vscode.Uri) => guarded(() => syncFolder(context, out, uri))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.uploadFolder',
      (uri?: vscode.Uri) => guarded(() => uploadFolder(context, out, uri))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.downloadFolder',
      (uri?: vscode.Uri) => guarded(() => downloadFolder(context, out, uri))
    ),
    vscode.commands.registerCommand(
      'wikijsSync.normalizeFolder',
      (uri?: vscode.Uri) => guarded(() => normalizeFolder(out, uri))
    ),
    vscode.workspace.onDidSaveTextDocument((doc) => onSave(context, out, doc)),
    // Keep a page's metadata with it when a `.md` file or a folder of them is
    // renamed or moved in the Explorer: sidecars follow their `.md`, and entries
    // in `.wikijs.metadata.json` are re-keyed to the new path.
    vscode.workspace.onDidRenameFiles((e) => onRenamed(out, e.files)),
    // Remember deleted pages (read before the file is gone) so the next sync can
    // offer to delete them on the server too.
    vscode.workspace.onWillDeleteFiles((e) =>
      e.waitUntil(onWillDelete(context, out, e.files))
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('wikijsSync')) updateContentRootContext();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() =>
      updateContentRootContext()
    )
  );

  updateContentRootContext();
}

// Lets "Download/Upload All Pages" appear only on the exact legacy contentDir
// folder (the `.wikisync.json` workflow uses the per-folder commands instead).
function updateContentRootContext() {
  try {
    const settings = getSettings();
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!settings.url || !folder) throw new Error('not configured');
    const contentDir = path.isAbsolute(settings.contentDir)
      ? settings.contentDir
      : path.join(folder, settings.contentDir);
    vscode.commands.executeCommand('setContext', CONTENT_ROOT_CONTEXT_KEY, {
      [contentDir]: true,
    });
  } catch {
    vscode.commands.executeCommand('setContext', CONTENT_ROOT_CONTEXT_KEY, {});
  }
}

async function guarded(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err: any) {
    vscode.window.showErrorMessage(`Wiki.js Sync: ${err.message ?? err}`);
  }
}

async function setToken(context: vscode.ExtensionContext) {
  const token = await vscode.window.showInputBox({
    prompt: 'Wiki.js API token (Administration -> API Access -> New API Key)',
    password: true,
    ignoreFocusOut: true,
  });
  if (token) {
    await context.secrets.store(TOKEN_KEY, token.trim());
    vscode.window.showInformationMessage(
      'Wiki.js Sync: API token saved to SecretStorage.'
    );
  }
}

// -- init config -----------------------------------------------------------

async function initConfig(out: vscode.OutputChannel, uri?: vscode.Uri) {
  const folderPath = uri?.fsPath;
  if (!folderPath) {
    throw new Error(
      `Right-click a folder in the Explorer to add a ${CONFIG_FILENAME} to it.`
    );
  }
  const configPath = path.join(folderPath, CONFIG_FILENAME);
  try {
    await fs.access(configPath);
    const doc = await vscode.workspace.openTextDocument(configPath);
    await vscode.window.showTextDocument(doc);
    return;
  } catch {
    /* does not exist yet - create it */
  }

  const existing = findConfigFile(folderPath);
  if (existing && path.dirname(existing) !== folderPath) {
    const proceed = await vscode.window.showWarningMessage(
      `A ${CONFIG_FILENAME} already applies here (${existing}). Add another one for this folder anyway?`,
      { modal: true },
      'Add anyway'
    );
    if (proceed !== 'Add anyway') return;
  }

  const settings = getSettings();
  const wikiPath = await vscode.window.showInputBox({
    prompt: `Wiki.js path this folder maps to (e.g. "Products/my-project"). Leave blank for the wiki root.`,
    ignoreFocusOut: true,
  });
  if (wikiPath === undefined) return; // cancelled

  const template: Record<string, unknown> = {};
  if (!settings.url) template.url = 'http://your-wiki:3000';
  template.wikiPath = wikiPath.replace(/^\/+|\/+$/g, '');
  template.assets = settings.defaultAssets;

  await fs.writeFile(
    configPath,
    JSON.stringify(template, null, 2) + '\n',
    'utf8'
  );
  out.appendLine(`created ${configPath}`);
  const doc = await vscode.workspace.openTextDocument(configPath);
  await vscode.window.showTextDocument(doc);
  vscode.window.showInformationMessage(
    `Wiki.js Sync: created ${CONFIG_FILENAME}. If you add a "token", add this file to .gitignore.`
  );
}

// -- downloads ------------------------------------------------------------

async function downloadAll(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel
) {
  const ctx = await resolveLegacyContext();
  const token = await resolveToken(context, ctx);

  const pages = pagesUnder(
    await listPages(ctx.url, token),
    ctx.wikiPath,
    ctx.lowercasePaths
  );
  if (pages.length === 0) {
    throw new Error(
      `No Wiki.js pages found at or under "${ctx.wikiPath || '/'}".`
    );
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Wiki.js Sync: downloading pages',
      cancellable: false,
    },
    async (progress) => {
      for (const p of pages) {
        progress.report({ message: p.path, increment: 100 / pages.length });
        const full = await getPage(ctx.url, token, p.id);
        const filePath = fileForPagePath(ctx, full.path);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await savePage(filePath, full, full.content, {
          ...metaLoc(ctx),
          stampSyncHash: true,
        });
        out.appendLine(`downloaded ${full.path} -> ${filePath}`);
      }
    }
  );
  vscode.window.showInformationMessage(
    `Wiki.js Sync: downloaded ${pages.length} page(s).`
  );
}

async function pickAndDownload(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel
) {
  const ctx = await resolveLegacyContext();
  const token = await resolveToken(context, ctx);

  const pages = await listPages(ctx.url, token);
  const picked = await vscode.window.showQuickPick(
    pages.map((p) => ({ label: p.path, description: p.title, id: p.id })),
    { placeHolder: 'Select a Wiki.js page to download' }
  );
  if (!picked) return;

  const full = await getPage(ctx.url, token, picked.id);
  const filePath = fileForPagePath(ctx, full.path);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await savePage(filePath, full, full.content, {
    ...metaLoc(ctx),
    stampSyncHash: true,
  });
  out.appendLine(`downloaded ${full.path} -> ${filePath}`);

  const doc = await vscode.workspace.openTextDocument(filePath);
  await vscode.window.showTextDocument(doc);
}

async function downloadFileCommand(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uri?: vscode.Uri
) {
  const filePath = resolveTargetPath(uri);
  const ctx = await resolveContext(filePath);
  const token = await resolveToken(context, ctx);

  const { meta } = await loadPage(filePath, metaLoc(ctx));
  dropForeignId(ctx, meta);
  if (!meta.id) {
    throw new Error(
      `${filePath} has no page id yet (it was never uploaded). Use "Download Page..." to fetch by path instead.`
    );
  }

  const full = await getPage(ctx.url, token, meta.id);
  await savePage(filePath, full, full.content, {
    ...metaLoc(ctx),
    stampSyncHash: true,
  });
  out.appendLine(
    `downloaded ${full.path} -> ${filePath} (overwrote local copy)`
  );
  vscode.window.setStatusBarMessage(
    `Wiki.js: refreshed ${full.path} from server`,
    3000
  );
}

// -- uploads -------------------------------------------------------------

async function uploadFileCommand(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uri?: vscode.Uri
) {
  const filePath = resolveTargetPath(uri);
  const ctx = await resolveContext(filePath);
  await syncUpload(context, out, ctx, filePath, { silent: false });
}

async function uploadAll(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel
) {
  out.show(true);
  const ctx = await resolveLegacyContext();
  const token = await resolveToken(context, ctx);

  const files = (await findMarkdownFiles(ctx.root)).filter((f) =>
    fileMatchesContext(ctx, f)
  );
  const assetFiles = ctx.assets
    ? (await findAssetFiles(ctx.root)).filter((f) => fileMatchesContext(ctx, f))
    : [];
  if (files.length === 0 && assetFiles.length === 0) {
    throw new Error(
      `No .md files${ctx.assets ? ' or assets' : ''} found under ${ctx.root}`
    );
  }

  const stats = newStats();
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Wiki.js Sync: uploading pages & assets',
      cancellable: false,
    },
    (progress) =>
      runUpload(
        context,
        out,
        ctx,
        token,
        files,
        assetFiles,
        stats,
        progress,
        false
      )
  );

  finish(out, `Wiki.js Sync: uploaded ${files.length} page(s)`, stats);
}

// -- asset helpers -----------------------------------------------------------

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.exe': 'application/octet-stream',
};

function guessMime(filename: string): string {
  return (
    MIME_BY_EXT[path.extname(filename).toLowerCase()] ??
    'application/octet-stream'
  );
}

// Resolves the Wiki.js asset folder for a wiki-relative directory path,
// creating any missing folders along the way (2.x; 3.x creates it on upload).
// '' resolves to the root.
async function ensureAssetFolderPath(
  ctx: SyncContext,
  token: string,
  relDir: string
): Promise<AssetFolderRef> {
  const opts = slugOptionsFor(ctx);
  const slugs = relDir
    .split('/')
    .filter(Boolean)
    .map((seg) => slugifyFolderSegment(seg, opts))
    .filter(Boolean);
  return ensureAssetFolder(ctx.url, token, slugs);
}

// With `lowercasePaths`, renames a local asset's folders to their slug and the
// file to the name Wiki.js stores it under (lowercase, spaces -> `_`) so local
// and server agree. Returns the file's path afterwards; unchanged when already
// matching, when a target name is taken, or when the file sits under a symlinked
// folder (that would rename files in another repo).
// Folder-slug rules for renaming local asset folders: only reached under
// `lowercasePaths`, so a 3.x slug is lowercased like a 2.x one.
const serverDirOpts = (ctx: SyncContext) => ({
  ...slugOptionsFor(ctx),
  lowercase: true,
});

async function renameAssetToServerName(
  ctx: SyncContext,
  filePath: string,
  out: vscode.OutputChannel
): Promise<string> {
  if (!ctx.lowercasePaths) return filePath;
  filePath = await followFolderRenames(ctx.root, filePath, serverDirOpts(ctx));
  if ((await symlinkedAncestor(ctx.root, filePath)) !== undefined)
    return filePath;

  const relDir = path.relative(ctx.root, path.dirname(filePath));
  const target = path.join(
    ctx.root,
    serverAssetDir(relDir, serverDirOpts(ctx)),
    serverAssetName(path.basename(filePath), ctx.strictPaths)
  );
  filePath = await renameCaseFolders(ctx, filePath, target, out, false);

  const result = await renameFileToServerName(filePath, ctx.strictPaths);
  if (result.renamed) {
    out.appendLine(
      `renamed asset ${path.relative(ctx.root, filePath)} -> ${path.relative(ctx.root, result.path)}`
    );
  }
  return result.path;
}

// Uploads a local non-.md file to the Wiki.js asset folder that mirrors its
// path within `ctx` (creating folders as needed), skipping it if the asset is
// already there unchanged. The server lowercases names, so a local file is
// matched to its server copy by `serverAssetName`; with `lowercasePaths` the
// local file is renamed to that name first. Returns whether an upload happened.
// Extensions (per wiki URL) that 3.x refused as attachments because they are
// page extensions; later files with one go straight to the page route.
const pageExtensions = new Set<string>();
const pageExtKey = (ctx: SyncContext, filePath: string): string =>
  `${ctx.url}|${path.extname(filePath).toLowerCase()}`;

// The editor a non-Markdown page extension is stored with on 3.x.
const editorForExtension = (filePath: string): string =>
  path.extname(filePath).toLowerCase() === '.html' ? 'html' : 'code';

// Uploads a local file the site refuses as an asset (its extension is a page
// extension, e.g. `.html`) as a page instead: `<asset link without extension>`,
// editor `html` / `code`, the file's text as content. An unchanged page is left
// alone. Returns whether the page was created or updated.
async function uploadFileAsPage(
  ctx: SyncContext,
  token: string,
  filePath: string,
  out: vscode.OutputChannel
): Promise<boolean> {
  const ext = path.extname(filePath);
  const pagePath = assetLinkForFile(ctx, filePath)
    .replace(/^\//, '')
    .slice(0, -ext.length || undefined);
  const content = await fs.readFile(filePath, 'utf8');
  const editor = editorForExtension(filePath);
  const meta = {
    path: pagePath,
    title: path.basename(filePath, ext),
    description: '',
    editor,
    locale: 'en',
    isPublished: true,
    isPrivate: false,
    tags: [] as string[],
  };

  const existing = await getPageByPath(ctx.url, token, pagePath, meta.locale);
  if (existing) {
    if (existing.content === content && existing.editor === editor) {
      out.appendLine(
        `asset ${path.basename(filePath)} unchanged as page ${pagePath}; skipping`
      );
      return false;
    }
    await updatePage(ctx.url, token, existing.id, meta, content);
    out.appendLine(
      `updated ${path.basename(filePath)} as page ${pagePath} (site refuses ${ext} as an asset)`
    );
    return true;
  }
  await createPage(ctx.url, token, meta, content);
  out.appendLine(
    `created ${path.basename(filePath)} as page ${pagePath} (site refuses ${ext} as an asset)`
  );
  return true;
}

async function uploadAssetMirrored(
  ctx: SyncContext,
  token: string,
  filePath: string,
  out: vscode.OutputChannel,
  folderCache: Map<string, AssetFolderRef>,
  forceReupload = false
): Promise<boolean> {
  filePath = await renameAssetToServerName(ctx, filePath, out);
  if (pageExtensions.has(pageExtKey(ctx, filePath))) {
    return uploadFileAsPage(ctx, token, filePath, out);
  }
  const relDir = assetDirForFile(ctx, filePath);
  const filename = path.basename(filePath);
  const link = assetLinkForFile(ctx, filePath);

  let folder = folderCache.get(relDir);
  if (folder === undefined) {
    folder = await ensureAssetFolderPath(ctx, token, relDir);
    folderCache.set(relDir, folder);
  }

  const serverName = serverAssetName(filename, ctx.strictPaths);
  const existing = (await listAssets(ctx.url, token, folder)).find(
    (a) => serverAssetName(a.filename, ctx.strictPaths) === serverName
  );
  if (existing && forceReupload) {
    out.appendLine(`asset ${filename}: re-uploading (forced) over ${link}`);
  } else if (existing) {
    const stat = await fs.stat(filePath);
    if (!assetNeedsUpload(stat, existing)) {
      out.appendLine(`asset ${filename} unchanged at ${link}; skipping`);
      return false;
    }
    out.appendLine(`asset ${filename} changed locally; replacing ${link}`);
  }

  const fileContent = await fs.readFile(filePath);
  try {
    await uploadAsset(
      ctx.url,
      token,
      folder,
      filename,
      fileContent,
      guessMime(filename)
    );
  } catch (err) {
    if (!(err instanceof AssetIsPageExtensionError)) throw err;
    pageExtensions.add(pageExtKey(ctx, filePath));
    return uploadFileAsPage(ctx, token, filePath, out);
  }
  out.appendLine(
    `uploaded asset ${path.relative(ctx.root, filePath)} -> ${link}`
  );
  return true;
}

// Browse Wiki.js's asset folder tree one level at a time, land on a folder.
async function pickAssetFolder(
  url: string,
  token: string
): Promise<{ folder: AssetFolderRef; folderPath: string } | undefined> {
  const stack: AssetFolderRef[] = [ROOT_ASSET_FOLDER];

  for (;;) {
    const current = stack[stack.length - 1];
    const folderPath = current.path;
    const folders = await listAssetFolders(url, token, current);

    type Item = vscode.QuickPickItem & {
      action: 'select' | 'up' | 'enter';
      folder?: AssetFolder;
    };
    const items: Item[] = [
      {
        label: '$(cloud-upload) Upload to this folder',
        description: `/${folderPath}`,
        action: 'select',
      },
    ];
    if (stack.length > 1) {
      items.push({ label: '$(arrow-left) ..', action: 'up' });
    }
    items.push(
      ...folders.map((f): Item => ({
        label: `$(folder) ${f.name}`,
        action: 'enter',
        folder: f,
      }))
    );

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: `Wiki.js asset folder: /${folderPath}`,
      ignoreFocusOut: true,
    });
    if (!picked) return undefined;

    if (picked.action === 'select') {
      return { folder: current, folderPath };
    }
    if (picked.action === 'up') {
      stack.pop();
      continue;
    }
    if (picked.action === 'enter' && picked.folder) {
      stack.push({ id: picked.folder.id, path: picked.folder.path });
    }
  }
}

async function uploadAssetCommand(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uri?: vscode.Uri
) {
  const filePath = resolveTargetPath(uri);
  const ctx = await resolveContext(filePath);
  const token = await resolveToken(context, ctx);
  const filename = path.basename(filePath);

  const rel = path.relative(ctx.root, filePath);
  const insideRoot = !rel.startsWith('..') && !path.isAbsolute(rel);

  let folder: AssetFolderRef;
  let folderPath: string;

  if (insideRoot) {
    folderPath = assetDirForFile(ctx, filePath);
    folder = await ensureAssetFolderPath(ctx, token, folderPath);

    const existing = await listAssets(ctx.url, token, folder);
    if (
      existing.some(
        (a) =>
          serverAssetName(a.filename, ctx.strictPaths) ===
          serverAssetName(filename, ctx.strictPaths)
      )
    ) {
      const choice = await vscode.window.showWarningMessage(
        `Wiki.js Sync: an asset named "${filename}" already exists at /${folderPath}. Upload anyway (as a duplicate)?`,
        { modal: true },
        'Upload Anyway'
      );
      if (choice !== 'Upload Anyway') return;
    }
  } else {
    const target = await pickAssetFolder(ctx.url, token);
    if (!target) return;
    folder = target.folder;
    folderPath = target.folderPath;
  }

  const fileContent = await fs.readFile(filePath);
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Wiki.js Sync: uploading ${filename}`,
        cancellable: false,
      },
      () =>
        uploadAsset(
          ctx.url,
          token,
          folder,
          filename,
          fileContent,
          guessMime(filename)
        )
    );
  } catch (err) {
    if (!(err instanceof AssetIsPageExtensionError) || !insideRoot) throw err;
    pageExtensions.add(pageExtKey(ctx, filePath));
    await uploadFileAsPage(ctx, token, filePath, out);
    vscode.window.showInformationMessage(
      `Wiki.js Sync: "${filename}" can't be an attachment on this wiki, so it was uploaded as a page.`
    );
    return;
  }

  const link = folderPath ? `/${folderPath}/${filename}` : `/${filename}`;
  out.appendLine(`uploaded asset ${filePath} -> ${link}`);

  const activeMdEditor = vscode.window.visibleTextEditors.find(
    (e) => e.document.languageId === 'markdown'
  );
  const isImage = /^image\//.test(guessMime(filename));
  const snippet = isImage
    ? `![${filename}](${link})`
    : `[${filename}](${link})`;

  const choice = await vscode.window.showInformationMessage(
    `Wiki.js Sync: uploaded "${filename}" to /${folderPath || ''}. Link: ${link}`,
    'Copy Link Markdown',
    ...(activeMdEditor ? ['Insert at Cursor'] : [])
  );
  if (choice === 'Copy Link Markdown') {
    await vscode.env.clipboard.writeText(snippet);
  } else if (choice === 'Insert at Cursor' && activeMdEditor) {
    await activeMdEditor.edit((editBuilder) => {
      editBuilder.insert(activeMdEditor.selection.active, snippet);
    });
  }
}

// -- folder commands ---------------------------------------------------------

interface Stats {
  uploaded: number;
  downloaded: number;
  skipped: number;
  /** Unchanged files whose front matter was rewritten to canonical form. */
  tidied: number;
  conflicts: number;
  /** Server pages deleted after a local deletion was confirmed. */
  deleted: number;
  failed: number;
  assetsUploaded: number;
  assetsSkipped: number;
  assetsFailed: number;
}
const newStats = (): Stats => ({
  uploaded: 0,
  downloaded: 0,
  skipped: 0,
  tidied: 0,
  conflicts: 0,
  deleted: 0,
  failed: 0,
  assetsUploaded: 0,
  assetsSkipped: 0,
  assetsFailed: 0,
});

function finish(out: vscode.OutputChannel, lead: string, s: Stats) {
  const summary =
    `${lead}` +
    (s.downloaded ? `, ${s.downloaded} downloaded` : '') +
    (s.skipped ? `, ${s.skipped} unchanged` : '') +
    (s.tidied ? `, ${s.tidied} tidied` : '') +
    (s.deleted ? `, ${s.deleted} deleted on the server` : '') +
    (s.conflicts ? `, ${s.conflicts} conflict(s) left unresolved` : '') +
    `, ${s.assetsUploaded} asset(s) uploaded` +
    (s.assetsSkipped ? `, ${s.assetsSkipped} already present` : '') +
    (s.assetsFailed ? `, ${s.assetsFailed} asset(s) FAILED` : '') +
    (s.failed ? `, ${s.failed} FAILED (see "Wiki.js Sync" output)` : '') +
    '.';
  out.appendLine(summary);
  if (s.failed || s.assetsFailed || s.conflicts) {
    vscode.window.showWarningMessage(summary);
  } else {
    vscode.window.showInformationMessage(summary);
  }
}

// One-way push of a subtree: every eligible .md file uploaded, every eligible
// non-.md file uploaded as an asset (when the context allows assets). Nothing
// is pulled.
async function runUpload(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  ctx: SyncContext,
  token: string,
  files: string[],
  assetFiles: string[],
  stats: Stats,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  skipConflictPrompt: boolean,
  forceAssets = false
) {
  const total = files.length + assetFiles.length || 1;
  const moveResolver = new MoveResolver(true);
  const renameResolver = new RenameResolver(true);
  for (const filePath of files) {
    const relFilePath = path.relative(ctx.root, filePath);
    progress.report({ message: relFilePath, increment: 100 / total });
    try {
      const pushed = await syncUpload(context, out, ctx, filePath, {
        silent: true,
        skipConflictPrompt,
        moveResolver,
        renameResolver,
      });
      if (pushed) stats.uploaded++;
      else stats.skipped++;
    } catch (err: any) {
      stats.failed++;
      out.appendLine(`FAILED ${relFilePath}: ${err?.message ?? err}`);
    }
  }

  const folderCache = new Map<string, AssetFolderRef>();
  for (const filePath of assetFiles) {
    const relFilePath = path.relative(ctx.root, filePath);
    progress.report({ message: relFilePath, increment: 100 / total });
    try {
      if (
        await uploadAssetMirrored(
          ctx,
          token,
          filePath,
          out,
          folderCache,
          forceAssets
        )
      ) {
        stats.assetsUploaded++;
      } else {
        stats.assetsSkipped++;
      }
    } catch (err: any) {
      stats.assetsFailed++;
      out.appendLine(`FAILED asset ${relFilePath}: ${err?.message ?? err}`);
    }
  }
}

async function uploadFolder(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uri?: vscode.Uri
) {
  out.show(true);
  const ctx = await resolveContext(uri ?? ambientPath());
  const token = await resolveToken(context, ctx);
  const { folderPath, wikiPrefix } = resolveFolderScope(ctx, uri, 'upload');

  const files = (await findMarkdownFiles(folderPath)).filter((f) =>
    fileMatchesContext(ctx, f)
  );
  const assetFiles = ctx.assets
    ? (await findAssetFiles(folderPath)).filter((f) =>
        fileMatchesContext(ctx, f)
      )
    : [];
  if (files.length === 0 && assetFiles.length === 0) {
    throw new Error(
      `No .md files${ctx.assets ? ' or assets' : ''} found under ${folderPath}`
    );
  }

  let forceAssets = false;
  if (assetFiles.length > 0) {
    const reupload = 'Re-upload all assets';
    const skip = 'Skip unchanged assets';
    const choice = await vscode.window.showQuickPick([reupload, skip], {
      title: `Wiki.js Sync: ${assetFiles.length} asset(s) in "${wikiPrefix || '/'}"`,
      placeHolder:
        'Re-upload every asset, or skip those already on the server unchanged?',
      ignoreFocusOut: true,
    });
    if (!choice) return;
    forceAssets = choice === reupload;
  }

  const stats = newStats();
  out.appendLine(
    `upload: "${wikiPrefix || '/'}" — ${files.length} page(s), ${assetFiles.length} asset(s)`
  );
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Wiki.js Sync: uploading ${wikiPrefix || '/'}`,
      cancellable: false,
    },
    (progress) =>
      runUpload(
        context,
        out,
        ctx,
        token,
        files,
        assetFiles,
        stats,
        progress,
        false,
        forceAssets
      )
  );
  finish(
    out,
    `Wiki.js Sync: uploaded "${wikiPrefix || '/'}" — ${stats.uploaded} page(s)`,
    stats
  );
}

async function downloadFolder(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uri?: vscode.Uri
) {
  out.show(true);
  const ctx = await resolveContext(uri ?? ambientPath());
  const token = await resolveToken(context, ctx);
  const { wikiPrefix } = resolveFolderScope(ctx, uri, 'download');

  const inScope = pagesUnder(
    await listPages(ctx.url, token),
    wikiPrefix,
    ctx.lowercasePaths
  );
  if (inScope.length === 0) {
    throw new Error(
      `No Wiki.js pages found at or under "${wikiPrefix || '/'}".`
    );
  }

  const stats = newStats();
  out.appendLine(
    `download: "${wikiPrefix || '/'}" — ${inScope.length} remote page(s)`
  );
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Wiki.js Sync: downloading ${wikiPrefix || '/'}`,
      cancellable: false,
    },
    async (progress) => {
      for (const page of inScope) {
        progress.report({
          message: page.path,
          increment: 100 / inScope.length,
        });
        const filePath = fileForPagePath(ctx, page.path);
        try {
          const full = await getPage(ctx.url, token, page.id);
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await savePage(filePath, full, full.content, {
            ...metaLoc(ctx),
            stampSyncHash: true,
          });
          out.appendLine(`download: ${full.path} -> ${filePath}`);
          stats.downloaded++;
        } catch (err: any) {
          stats.failed++;
          out.appendLine(`FAILED ${page.path}: ${err?.message ?? err}`);
        }
      }
    }
  );
  finish(
    out,
    `Wiki.js Sync: downloaded "${wikiPrefix || '/'}" — ${stats.downloaded} page(s)`,
    stats
  );
}

// Two-way sync for a subtree: local .md pushed unless the server copy is newer
// than the last-synced `updatedAt` (then pulled); remote-only pages downloaded;
// eligible non-.md files pushed as assets.
async function syncFolder(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uri?: vscode.Uri
) {
  out.show(true);
  const ctx = await resolveContext(uri ?? ambientPath());
  const token = await resolveToken(context, ctx);
  const { folderPath, wikiPrefix } = resolveFolderScope(ctx, uri, 'sync');

  const [localFiles, remotePages] = await Promise.all([
    findMarkdownFiles(folderPath),
    listPages(ctx.url, token),
  ]);
  const eligible = localFiles.filter((f) => fileMatchesContext(ctx, f));
  const remoteInScope = pagesUnder(remotePages, wikiPrefix, ctx.lowercasePaths);
  const remoteByPath = new Map(remoteInScope.map((p) => [p.path, p]));
  const remoteById = new Map(remoteInScope.map((p) => [p.id, p]));
  // Pages still at a mixed-case path, by lowercase path (pre-`lowercasePaths` leftovers).
  const remoteMixedCase = new Map(
    remoteInScope
      .filter((p) => p.path !== p.path.toLowerCase())
      .map((p) => [p.path.toLowerCase(), p])
  );
  const matchedRemotePaths = new Set<string>();
  const matchedRemoteIds = new Set<PageId>();
  const moveResolver = new MoveResolver(true);
  const renameResolver = new RenameResolver(true);
  const conflictResolver = new ConflictResolver(true);
  const renameMode = getSettings().autoRenameIllegalPaths;

  const stats = newStats();
  out.appendLine(
    `sync: "${wikiPrefix || '/'}" — ${eligible.length} local file(s), ${remoteInScope.length} remote page(s)`
  );

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Wiki.js Sync: syncing ${wikiPrefix || '/'}`,
      cancellable: false,
    },
    async (progress) => {
      for (const originalPath of eligible) {
        progress.report({
          message: path.relative(folderPath, originalPath),
          increment: 100 / (eligible.length || 1),
        });

        const legal = await ensureLegalLocation(
          ctx,
          originalPath,
          out,
          renameMode,
          renameResolver
        );
        if (legal === undefined) {
          stats.skipped++;
          continue;
        }
        const filePath = legal;
        const relFilePath = path.relative(folderPath, filePath);

        const loaded = await loadPage(filePath, metaLoc(ctx));
        const { meta, content, hadFrontMatter } = loaded;
        dropForeignId(ctx, meta);
        if (!hadFrontMatter) {
          out.appendLine(
            `sync: ${relFilePath} had no metadata; generating defaults for first upload`
          );
        }

        meta.path = pagePathForFile(ctx, filePath);

        // This local file is the live source for the page it carries an id for,
        // wherever the pre-sync `listPages` snapshot thinks that id lives. Mark
        // the id handled so the end-of-run "download pages with no local file"
        // pass can't re-materialise it under its old (stale) filename after a
        // rename or move. The page still gets matched by path below if its
        // genuine file is also in scope this run.
        if (meta.id !== undefined) matchedRemoteIds.add(meta.id);

        const pushLocal = (extra?: {
          forceCreate?: boolean;
          adoptId?: PageId;
        }) =>
          syncUpload(context, out, ctx, filePath, {
            silent: true,
            skipConflictPrompt: true,
            skipRenameCheck: true,
            ...extra,
          });
        const pullRemote = async (id: PageId, note: string) => {
          const full = await getPage(ctx.url, token, id);
          await savePage(filePath, full, full.content, {
            ...metaLoc(ctx),
            stampSyncHash: true,
          });
          out.appendLine(
            `sync: downloaded ${full.path} -> ${filePath} ${note}`
          );
        };

        try {
          const remotePath = meta.path;
          const remote = remoteByPath.get(remotePath);
          if (remote) {
            matchedRemotePaths.add(remotePath);
            matchedRemoteIds.add(remote.id);
          }

          // No remote page at this file's location.
          if (!remote) {
            // Same page, old mixed-case path, file has no id yet (e.g. a
            // regenerated mirror): adopt that page (a case-only move) instead
            // of creating a duplicate beside it.
            // Likewise a legacy `<folder>/index` (or `/home`) page for a landing file.
            const lowerPath = remotePath.toLowerCase();
            const twin =
              (ctx.lowercasePaths
                ? remoteMixedCase.get(lowerPath)
                : undefined) ??
              [`${remotePath}/index`, `${remotePath}/home`]
                .map((q) => remoteByPath.get(q))
                .find((q) => q !== undefined && !matchedRemoteIds.has(q.id));
            if (twin && !(meta.id && remoteById.has(meta.id))) {
              matchedRemoteIds.add(twin.id);
              await pushLocal({ adoptId: twin.id });
              stats.uploaded++;
              out.appendLine(
                `sync: moved page id ${twin.id} "${twin.path}" -> "${remotePath}"`
              );
              continue;
            }
            // The file carries an id whose page lives elsewhere on the server:
            // it was moved (rename the page, keep its id/history) or copied from
            // another page (stale id — make it a new page). Ask once; a reorg
            // can answer for everything with "…All".
            if (meta.id && remoteById.has(meta.id)) {
              const from = remoteById.get(meta.id)!;
              const choice =
                isCaseOnlyMove(ctx, from.path, remotePath) ||
                isLandingMove(from.path.toLowerCase(), remotePath.toLowerCase())
                  ? 'move'
                  : await moveResolver.resolve(
                      relFilePath,
                      meta.id,
                      from.path,
                      remotePath
                    );
              if (choice === 'skip') {
                stats.conflicts++;
                out.appendLine(
                  `sync: ${relFilePath}: move/copy of page id ${meta.id} unresolved, left untouched`
                );
                continue;
              }
              if (choice === 'move') {
                matchedRemoteIds.add(meta.id);
                await pushLocal();
                stats.uploaded++;
                out.appendLine(
                  `sync: moved page id ${meta.id} "${from.path}" -> "${remotePath}"`
                );
                continue;
              }
              // 'new'
              await pushLocal({ forceCreate: true });
              stats.uploaded++;
              continue;
            }
            // First upload (create).
            await pushLocal();
            stats.uploaded++;
            continue;
          }

          // Three-way sync: compare the file against its last-synced state
          // (syncHash for the body/metadata, updatedAt for the server clock).
          const localChanged =
            !meta.syncHash || pageDigest(meta, content) !== meta.syncHash;
          const remoteChanged = !sameInstant(
            meta.updatedAt,
            remote.updatedAt,
            updatedAtSlack(ctx)
          );

          if (!localChanged && !remoteChanged) {
            // Nothing to sync, but an older version may have left a `path:` line
            // (or other non-canonical front matter). Tidy it in place — no
            // network, no history bump (pageDigest ignores everything this
            // rewrites, so syncHash still matches next run).
            if (
              hadFrontMatter &&
              pageNeedsRewrite(loaded, ctx.metadataStorage)
            ) {
              await savePage(filePath, meta, content, {
                ...metaLoc(ctx),
                stampSyncHash: false,
              });
              stats.tidied++;
              out.appendLine(`sync: ${relFilePath} unchanged; tidied metadata`);
            } else {
              stats.skipped++;
              out.appendLine(`sync: ${relFilePath} unchanged; skipped`);
            }
            continue;
          }

          if (localChanged && remoteChanged) {
            const choice = await conflictResolver.resolve(remotePath);
            if (choice === 'upload') {
              await pushLocal({ adoptId: remote.id });
              stats.uploaded++;
            } else if (choice === 'download') {
              await pullRemote(remote.id, '(conflict; server copy kept)');
              stats.downloaded++;
            } else {
              stats.conflicts++;
              out.appendLine(
                `sync: CONFLICT ${relFilePath}: unresolved, left untouched`
              );
            }
            continue;
          }

          if (remoteChanged) {
            await pullRemote(remote.id, '(server was newer)');
            stats.downloaded++;
          } else {
            await pushLocal({ adoptId: remote.id });
            stats.uploaded++;
          }
        } catch (err: any) {
          stats.failed++;
          out.appendLine(`sync: FAILED ${relFilePath}: ${err?.message ?? err}`);
        }
      }

      // Mixed-case pages whose lowercase twin now exists on the server are stale
      // duplicates (left by an earlier case change). Never download them over the
      // twin's local file; offer to delete them, once, for the whole run.
      const staleDupes = [...remoteByPath.values()].filter(
        (p) =>
          ctx.lowercasePaths &&
          p.path !== p.path.toLowerCase() &&
          !matchedRemoteIds.has(p.id) &&
          remoteByPath.has(p.path.toLowerCase())
      );
      if (staleDupes.length > 0) {
        const pick = await vscode.window.showWarningMessage(
          `Wiki.js Sync: ${staleDupes.length} page(s) exist twice on the server, ` +
            `once at a mixed-case path (e.g. "${staleDupes[0].path}") and once lowercase. ` +
            `Delete the mixed-case duplicates? (Keep leaves them untouched.)`,
          { modal: true },
          'Delete',
          'Keep'
        );
        for (const dupe of staleDupes) {
          matchedRemoteIds.add(dupe.id); // never re-downloaded this run
          if (pick !== 'Delete') continue;
          try {
            await deletePage(ctx.url, token, dupe.id);
            stats.deleted++;
            out.appendLine(
              `sync: deleted duplicate page "${dupe.path}" (id ${dupe.id})`
            );
          } catch (err: any) {
            stats.failed++;
            out.appendLine(
              `sync: FAILED to delete ${dupe.path}: ${err?.message ?? err}`
            );
          }
        }
      }

      const deleteResolver = new DeleteResolver();
      for (const [remotePath, page] of remoteByPath) {
        if (matchedRemotePaths.has(remotePath) || matchedRemoteIds.has(page.id))
          continue;
        // 3.x html / code pages (made from `.html` / `.txt` files the site would
        // not take as assets) have no Markdown to download into.
        if (page.editor === 'html' || page.editor === 'code') {
          out.appendLine(
            `sync: left ${remotePath} on the server (${page.editor} page, not Markdown)`
          );
          continue;
        }
        const filePath = fileForPagePath(ctx, remotePath);
        if (
          await confirmServerDelete(
            context,
            out,
            ctx,
            token,
            page,
            filePath,
            deleteResolver
          )
        ) {
          stats.deleted++;
          continue;
        }
        try {
          const full = await getPage(ctx.url, token, page.id);
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await savePage(filePath, full, full.content, {
            ...metaLoc(ctx),
            stampSyncHash: true,
          });
          out.appendLine(
            `sync: downloaded new page ${full.path} -> ${filePath}`
          );
          stats.downloaded++;
        } catch (err: any) {
          stats.failed++;
          out.appendLine(
            `sync: FAILED to download ${remotePath}: ${err?.message ?? err}`
          );
        }
      }

      await dropStalePending(context, ctx, wikiPrefix, remotePages);

      if (ctx.assets) {
        const assetFiles = (await findAssetFiles(folderPath)).filter((f) =>
          fileMatchesContext(ctx, f)
        );
        const folderCache = new Map<string, AssetFolderRef>();
        for (const filePath of assetFiles) {
          const relFilePath = path.relative(folderPath, filePath);
          progress.report({
            message: relFilePath,
            increment: 100 / (assetFiles.length || 1),
          });
          try {
            if (
              await uploadAssetMirrored(ctx, token, filePath, out, folderCache)
            ) {
              stats.assetsUploaded++;
            } else {
              stats.assetsSkipped++;
            }
          } catch (err: any) {
            stats.assetsFailed++;
            out.appendLine(
              `sync: FAILED asset ${relFilePath}: ${err?.message ?? err}`
            );
          }
        }
      }
    }
  );

  finish(
    out,
    `Wiki.js Sync: synced "${wikiPrefix || '/'}" — ${stats.uploaded} uploaded`,
    stats
  );
}

// -- normalize metadata (local only, no network) --------------------

// Rewrite every Markdown file under a folder so its metadata is in canonical
// on-disk form for the folder's storage mode — in `frontmatter` mode: drops a
// stale `path:` line, unknown keys and any field that is just its default, fixes
// key order and stray blank lines; in `sidecar` mode: moves a leftover
// front-matter block into (or refreshes) the `.wikisync.yaml` sidecar and leaves
// the `.md` as pure Markdown; in `single-file` mode: moves everything into the
// root's `.wikijs.metadata.json` (and prunes entries whose page file is gone).
// Also migrates files between the modes. The page body is left byte-for-byte.
// Touches nothing on the wiki; needs no token or URL.
async function normalizeFolder(out: vscode.OutputChannel, uri?: vscode.Uri) {
  out.show(true);
  const folderPath = uri?.fsPath;
  if (!folderPath) {
    throw new Error(
      'Right-click a folder in the Explorer to normalize its metadata.'
    );
  }
  const loc = await resolveMetadataLocation(folderPath);
  if (!loc) {
    throw new Error('Open a workspace folder before using Wiki.js Sync.');
  }
  const { storage } = loc;

  const files = await findMarkdownFiles(folderPath);
  out.appendLine(
    `normalize: "${folderPath}" — ${files.length} file(s), ${storage} mode`
  );
  let tidied = 0;
  let clean = 0;
  let skipped = 0;
  for (const filePath of files) {
    const rel = path.relative(folderPath, filePath);
    try {
      const loaded = await loadPage(filePath, loc);
      if (loaded.metaSource === 'none') {
        skipped++;
        out.appendLine(`normalize: skipped ${rel} (no metadata)`);
        continue;
      }
      if (pageNeedsRewrite(loaded, storage)) {
        await savePage(filePath, loaded.meta, loaded.content, {
          ...loc,
          stampSyncHash: false,
        });
        tidied++;
        out.appendLine(`normalize: rewrote ${rel}`);
      } else {
        clean++;
      }
    } catch (err: any) {
      skipped++;
      out.appendLine(`normalize: skipped ${rel} (${err?.message ?? err})`);
    }
  }

  let pruned = 0;
  if (storage === 'single-file') {
    pruned = await pruneCentralOrphans(loc.root, folderPath);
    if (pruned) out.appendLine(`normalize: pruned ${pruned} orphaned entries`);
  }

  const summary =
    `Wiki.js Sync: normalized "${folderPath}" — ${tidied} rewritten, ` +
    `${clean} already canonical` +
    (skipped ? `, ${skipped} skipped (no metadata)` : '') +
    (pruned ? `, ${pruned} orphaned entries pruned` : '') +
    '.';
  out.appendLine(summary);
  vscode.window.showInformationMessage(summary);
}

// -- upload-on-save --------------------------------------------------------

async function onSave(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  doc: vscode.TextDocument
) {
  if (!doc.fileName.endsWith('.md') || doc.uri.scheme !== 'file') return;
  if (!getSettings().uploadOnSave) return;

  let ctx: SyncContext;
  try {
    ctx = await resolveContext(doc.fileName);
  } catch {
    return; // not configured for this file; say nothing on every save
  }
  const rel = path.relative(ctx.root, doc.fileName);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return; // outside this context
  if (!fileMatchesContext(ctx, doc.fileName)) return;

  await guarded(async () => {
    await syncUpload(context, out, ctx, doc.fileName, { silent: true });
  });
}

// -- rename / move follow-through ------------------------------------------

// A `.md` (or a folder of them) was renamed or moved in the editor: carry its
// metadata along. Best effort by design — a failure here must never surface as
// an error on someone's drag-and-drop, and the next sync recovers what it can.
async function onRenamed(
  out: vscode.OutputChannel,
  files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]
) {
  for (const { oldUri, newUri } of files) {
    const oldPath = oldUri.fsPath;
    const newPath = newUri.fsPath;
    try {
      let isDir: boolean;
      try {
        isDir = (await fs.stat(newPath)).isDirectory();
      } catch {
        continue; // gone again already
      }
      if (!isDir && !(oldPath.endsWith('.md') && newPath.endsWith('.md'))) {
        continue;
      }
      const [oldLoc, newLoc] = await Promise.all([
        resolveMetadataLocation(oldPath),
        resolveMetadataLocation(newPath),
      ]);
      await relocateMetadata({
        oldPath,
        newPath,
        isDir,
        oldRoot: oldLoc?.root,
        newLoc,
      });
    } catch (err: any) {
      out.appendLine(
        `rename: could not carry metadata for ${oldPath} -> ${newPath}: ${err?.message ?? err}`
      );
    }
  }
}

// -- local deletions ------------------------------------------------------

// Before a `.md` file or folder is deleted, note the page(s) it carried (id +
// path) so the next sync can ask about deleting them on the server. Runs before
// the delete because the file's metadata is gone afterwards.
async function onWillDelete(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  uris: readonly vscode.Uri[]
) {
  if (getSettings().trackDeletions === 'off') return;
  for (const uri of uris) {
    try {
      let files: string[];
      if (uri.fsPath.endsWith('.md')) files = [uri.fsPath];
      else if ((await fs.stat(uri.fsPath)).isDirectory())
        files = await findMarkdownFiles(uri.fsPath);
      else continue;
      for (const filePath of files) {
        const ctx = await resolveContext(filePath).catch(() => undefined);
        if (!ctx || !fileMatchesContext(ctx, filePath)) continue;
        const { meta } = await loadPage(filePath, metaLoc(ctx));
        dropForeignId(ctx, meta);
        await addPending(context.workspaceState, {
          url: ctx.url,
          root: ctx.root,
          path: pagePathForFile(ctx, filePath),
          id: meta.id,
          updatedAt: meta.updatedAt,
        });
      }
    } catch (err: any) {
      out.appendLine(
        `delete: could not record ${uri.fsPath}: ${err?.message ?? err}`
      );
    }
  }
}

type DeleteChoice = 'delete' | 'keep';

class DeleteResolver {
  private sticky?: DeleteChoice;

  async resolve(page: string, serverChanged: boolean): Promise<DeleteChoice> {
    if (this.sticky) return this.sticky;
    const choice = await vscode.window.showWarningMessage(
      `Wiki.js Sync: you deleted "${page}" locally. Delete the page on the server too?` +
        (serverChanged
          ? ' It was edited on the server since you last synced.'
          : '') +
        ' (Wiki.js keeps its history. Keep re-downloads it.)',
      { modal: true },
      'Delete',
      'Delete All',
      'Keep',
      'Keep All'
    );
    switch (choice) {
      case 'Delete All':
        this.sticky = 'delete';
        return 'delete';
      case 'Keep All':
        this.sticky = 'keep';
        return 'keep';
      case 'Delete':
        return 'delete';
      default:
        return 'keep';
    }
  }
}

// If `page` (a server page with no local file) was deleted locally, asks whether
// to delete it on the server. Returns true when it was deleted, so the caller
// must not re-download it; false means carry on as usual.
async function confirmServerDelete(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  ctx: SyncContext,
  token: string,
  page: { id: PageId; path: string; updatedAt: string },
  filePath: string,
  resolver: DeleteResolver
): Promise<boolean> {
  if (getSettings().trackDeletions === 'off') return false;
  const pending = findPending(
    listPending(context.workspaceState).filter(
      (e) => e.url === ctx.url && e.root === ctx.root
    ),
    page
  );
  if (!pending) return false;
  try {
    await fs.access(filePath);
    await removePending(context.workspaceState, pending); // restored since
    return false;
  } catch {
    /* still gone */
  }
  try {
    const choice = await resolver.resolve(
      page.path,
      pending.updatedAt !== undefined &&
        !sameInstant(pending.updatedAt, page.updatedAt, updatedAtSlack(ctx))
    );
    await removePending(context.workspaceState, pending);
    if (choice === 'keep') return false;
    await deletePage(ctx.url, token, page.id);
    out.appendLine(
      `sync: deleted page "${page.path}" (id ${page.id}) on the server`
    );
    return true;
  } catch (err: any) {
    out.appendLine(
      `sync: FAILED to delete ${page.path}: ${err?.message ?? err}`
    );
    return false;
  }
}

// Forget recorded deletions in this sync's scope whose page is gone from the
// server (nothing left to ask) or whose file is back.
async function dropStalePending(
  context: vscode.ExtensionContext,
  ctx: SyncContext,
  wikiPrefix: string,
  remotePages: { id: PageId; path: string }[]
) {
  const pre = wikiPrefix.toLowerCase();
  for (const e of listPending(context.workspaceState)) {
    if (e.url !== ctx.url || e.root !== ctx.root) continue;
    const p = e.path.toLowerCase();
    if (pre !== '' && p !== pre && !p.startsWith(`${pre}/`)) continue;
    const fileBack = await fs
      .access(fileForPagePath(ctx, e.path))
      .then(() => true)
      .catch(() => false);
    if (fileBack || !remotePages.some((r) => findPending([e], r))) {
      await removePending(context.workspaceState, e);
    }
  }
}

// -- move / copy resolution ----------------------------------------------

// When a local file carries a page `id` but sits at a path that doesn't match
// where that page lives on the server, it was either moved (rename the page and
// keep its id) or copied from another page (the id is stale — it should become
// its own new page). Only the user knows which. This asks once per file, but
// lets a big reorganisation answer once for everything with a "…all" button.
type MoveChoice = 'move' | 'new' | 'skip';

class MoveResolver {
  private sticky?: MoveChoice;

  /** `batch` enables the "apply to all" buttons (pointless for a single file). */
  constructor(private readonly batch = false) {}

  async resolve(
    fileLabel: string,
    id: PageId,
    serverPath: string,
    localPath: string
  ): Promise<MoveChoice> {
    if (this.sticky) return this.sticky;

    const buttons = this.batch
      ? ['Move', 'Move All', 'New Page', 'New Page for All']
      : ['Move', 'New Page'];
    const choice = await vscode.window.showWarningMessage(
      `Wiki.js Sync: "${fileLabel}" carries page id ${id}, which is at ` +
        `"${serverPath}" on the server, but the file now lives at "${localPath}". ` +
        `Move the page (keep its id and history), or upload it as a new page ` +
        `(it was copied from another page)?`,
      { modal: true },
      ...buttons
    );
    switch (choice) {
      case 'Move':
        return 'move';
      case 'Move All':
        this.sticky = 'move';
        return 'move';
      case 'New Page':
        return 'new';
      case 'New Page for All':
        this.sticky = 'new';
        return 'new';
      default:
        return 'skip';
    }
  }
}

// -- illegal-path rename resolution -------------------------------------

const updatedAtSlack = (ctx: SyncContext): number =>
  ctx.serverApi === 'v3' ? V3_UPDATED_AT_TOLERANCE_MS : 0;

// An id saved by the other Wiki.js generation (an integer from 2.x on a 3.x
// wiki, say) names nothing here: forget it, and the bookkeeping that went with
// it, so the page is matched by path instead (a first-contact conflict prompt
// rather than a failed update).
function dropForeignId(ctx: SyncContext, meta: PageMeta): void {
  if (
    meta.id === undefined ||
    !ctx.serverApi ||
    !isForeignPageId(ctx.serverApi, meta.id)
  ) {
    return;
  }
  meta.id = undefined;
  meta.updatedAt = undefined;
  meta.syncHash = undefined;
}

// Wiki.js rejects a page path containing `.`, a space, `\` or `//`, so a local
// file whose location would produce one has to be renamed before it can sync.
// Asks once per file; a reorg can answer for everything with "…All".
type RenameChoice = 'rename' | 'skip';

class RenameResolver {
  private sticky?: RenameChoice;

  /** `batch` enables the "apply to all" buttons (pointless for a single file). */
  constructor(private readonly batch = false) {}

  async resolve(relFrom: string, relTo: string): Promise<RenameChoice> {
    if (this.sticky) return this.sticky;

    const buttons = this.batch
      ? ['Rename', 'Rename All', 'Skip', 'Skip All']
      : ['Rename', 'Skip'];
    const choice = await vscode.window.showWarningMessage(
      `Wiki.js Sync: "${relFrom}" maps to a Wiki.js page path that Wiki.js won't ` +
        `accept (paths can't contain ".", spaces, "\\" or "//"). Rename the local ` +
        `file to "${relTo}"?`,
      { modal: true },
      ...buttons
    );
    switch (choice) {
      case 'Rename':
        return 'rename';
      case 'Rename All':
        this.sticky = 'rename';
        return 'rename';
      case 'Skip All':
        this.sticky = 'skip';
        return 'skip';
      default:
        return 'skip';
    }
  }
}

// -- both-sides conflict resolution ------------------------------------

// A file changed both locally and on the server since the last sync — only the
// user can say which copy wins. Asks once per file; a batch reorg can answer for
// everything with "…All".
type ConflictChoice = 'upload' | 'download' | 'skip';

class ConflictResolver {
  private sticky?: ConflictChoice;

  /** `batch` enables the "apply to all" buttons (pointless for a single file). */
  constructor(private readonly batch = false) {}

  async resolve(fileLabel: string): Promise<ConflictChoice> {
    if (this.sticky) return this.sticky;

    const buttons = this.batch
      ? ['Upload', 'Upload All', 'Download', 'Download All']
      : ['Upload', 'Download'];
    const choice = await vscode.window.showWarningMessage(
      `Wiki.js Sync: "${fileLabel}" changed both locally and on the server ` +
        `since the last sync. Keep your local copy (Upload) or the server copy ` +
        `(Download)?`,
      { modal: true },
      ...buttons
    );
    switch (choice) {
      case 'Upload':
        return 'upload';
      case 'Upload All':
        this.sticky = 'upload';
        return 'upload';
      case 'Download':
        return 'download';
      case 'Download All':
        this.sticky = 'download';
        return 'download';
      default:
        return 'skip';
    }
  }
}

// With `lowercasePaths`, renames the existing folders on `filePath`'s way down
// from the sync root to what `target` wants (e.g. `Services` -> `services`),
// when only the case differs (or, with `caseOnly` false, whatever differs) and
// the target folder isn't already there.
// Returns the file's path after any folder renames. A symlinked folder is renamed
// as a link; what it points to is left alone.
async function renameCaseFolders(
  ctx: SyncContext,
  filePath: string,
  target: string,
  out: vscode.OutputChannel,
  caseOnly = true
): Promise<string> {
  if (!ctx.lowercasePaths) return filePath;
  const from = path.relative(ctx.root, path.dirname(filePath)).split(path.sep);
  const to = path.relative(ctx.root, path.dirname(target)).split(path.sep);
  if (from.length !== to.length || from[0] === '') return filePath;

  let cur = ctx.root;
  for (let i = 0; i < from.length; i++) {
    const oldDir = path.join(cur, from[i]);
    const newDir = path.join(cur, to[i]);
    if (from[i] !== to[i]) {
      if (caseOnly && from[i].toLowerCase() !== to[i]) return filePath; // not a case-only change
      let free = false;
      try {
        const [a, b] = await Promise.all([fs.lstat(oldDir), fs.lstat(newDir)]);
        free = a.ino === b.ino && a.dev === b.dev; // same dir on a case-insensitive fs
      } catch {
        free = true;
      }
      if (!free) return filePath; // a lowercase twin exists: fall back to per-file moves
      await fs.rename(oldDir, newDir);
      await relocateMetadata({
        oldPath: oldDir,
        newPath: newDir,
        isDir: true,
        oldRoot: ctx.root,
        newLoc: metaLoc(ctx),
      });
      out.appendLine(
        `renamed folder ${path.relative(ctx.root, oldDir)} -> ${path.relative(ctx.root, newDir)}`
      );
    }
    cur = newDir;
  }
  return path.join(cur, path.basename(filePath));
}

// If `filePath`'s location maps to a Wiki.js-legal path, returns it unchanged.
// Otherwise renames the file (honoring `mode`: prompt / auto / off) to the
// sanitized location so local and remote agree and round-trips stay stable, and
// returns the new path — or `undefined` if the file should be skipped this run.
async function ensureLegalLocation(
  ctx: SyncContext,
  filePath: string,
  out: vscode.OutputChannel,
  mode: AutoRenameMode,
  resolver: RenameResolver
): Promise<string | undefined> {
  // 3.x slugifies server-side and the page path is derived with the same slug,
  // so no file is ever "illegal": it matches its page by path where it is.
  if (ctx.strictPaths) return filePath;
  const legalPath = pagePathForFile(ctx, filePath);
  const target = fileForPagePath(ctx, legalPath);
  if (path.resolve(target) === path.resolve(filePath)) return filePath;

  const relFrom = path.relative(ctx.root, filePath);
  const relTo = path.relative(ctx.root, target);

  if (mode === 'off') {
    out.appendLine(
      `skipped ${relFrom}: location maps to the Wiki.js-illegal path "${legalPath}" ` +
        `(wikijsSync.autoRenameIllegalPaths is "off")`
    );
    return undefined;
  }
  if (mode === 'prompt') {
    if ((await resolver.resolve(relFrom, relTo)) === 'skip') {
      out.appendLine(`skipped ${relFrom}: rename to "${relTo}" declined`);
      return undefined;
    }
  }

  // Fix the case of folders first, as one folder rename (keeping everything else
  // in them, such as images), rather than leaving a mixed-case folder behind and
  // creating a lowercase twin beside it.
  filePath = await renameCaseFolders(ctx, filePath, target, out);

  // Never rename a file *through* a symlinked folder: that renames the real file
  // in whatever repo the link points to. The page path is still derived from the
  // file's location, so the page syncs fine under its legal path.
  const linked = await symlinkedAncestor(ctx.root, filePath);
  if (linked !== undefined) {
    out.appendLine(
      `left ${path.relative(ctx.root, filePath)} in place: "${path.relative(ctx.root, linked)}" is a symlink, ` +
        `so the page syncs as "${legalPath}" without renaming the file`
    );
    return filePath;
  }
  if (path.resolve(target) === path.resolve(filePath)) return filePath;

  // A case-only rename "exists" on a case-insensitive filesystem; it is the file itself.
  if (target.toLowerCase() !== filePath.toLowerCase()) {
    try {
      await fs.access(target);
      out.appendLine(
        `skipped ${relFrom}: cannot rename to "${relTo}" — a file is already there`
      );
      return undefined;
    } catch {
      /* target free */
    }
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  const edit = new vscode.WorkspaceEdit();
  edit.renameFile(vscode.Uri.file(filePath), vscode.Uri.file(target), {
    overwrite: false,
  });
  if (!(await vscode.workspace.applyEdit(edit))) {
    await fs.rename(filePath, target);
  }
  await relocateMetadata({
    oldPath: filePath,
    newPath: target,
    isDir: false,
    oldRoot: ctx.root,
    newLoc: metaLoc(ctx),
  });
  out.appendLine(`renamed ${relFrom} -> ${relTo} (Wiki.js-legal path)`);
  return target;
}

// -- core upload (create / update one page) -------------------------------

// Serialize uploads per local file so two near-simultaneous triggers can't both
// read the file before either has written the newly-assigned id back to disk.
const uploadLocks = new Map<string, Promise<void>>();

function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const prior = uploadLocks.get(filePath) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  uploadLocks.set(
    filePath,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

interface SyncUploadOpts {
  silent: boolean;
  /** Skip the per-file server probe + prompts (the caller already reconciled). */
  skipConflictPrompt?: boolean;
  /** Drop any local `id` and create a fresh page (resolved "copied from"). */
  forceCreate?: boolean;
  /** Force this page id, overriding whatever the file carries (the caller
   * matched the file to an existing page by location). */
  adoptId?: PageId;
  /** Shared across a batch so "apply to all" sticks. */
  moveResolver?: MoveResolver;
  /** Shared across a batch so the illegal-path "…All" answer sticks. */
  renameResolver?: RenameResolver;
  /** The caller already ran `ensureLegalLocation` (e.g. syncFolder). */
  skipRenameCheck?: boolean;
}

async function syncUpload(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  ctx: SyncContext,
  filePath: string,
  opts: SyncUploadOpts
) {
  return withFileLock(filePath, () =>
    syncUploadLocked(context, out, ctx, filePath, opts)
  );
}

// Returns true if the page was pushed, false if the file was skipped (an
// unresolved move/copy, a newer server copy, or a declined illegal-path rename).
async function syncUploadLocked(
  context: vscode.ExtensionContext,
  out: vscode.OutputChannel,
  ctx: SyncContext,
  filePath: string,
  opts: SyncUploadOpts
): Promise<boolean> {
  const token = await resolveToken(context, ctx);

  if (!opts.skipRenameCheck) {
    const legal = await ensureLegalLocation(
      ctx,
      filePath,
      out,
      getSettings().autoRenameIllegalPaths,
      opts.renameResolver ?? new RenameResolver(false)
    );
    if (legal === undefined) return false;
    filePath = legal;
  }

  const { meta, content, hadFrontMatter } = await loadPage(
    filePath,
    metaLoc(ctx)
  );
  dropForeignId(ctx, meta);
  if (!hadFrontMatter) {
    out.appendLine(
      `note: ${filePath} had no metadata; generated defaults (title: "${meta.title}") for first upload`
    );
  }
  // The page path is always the file's location relative to the sync root — it
  // is never read from the front matter.
  meta.path = pagePathForFile(ctx, filePath);
  if (opts.forceCreate) meta.id = undefined;
  else if (opts.adoptId !== undefined) meta.id = opts.adoptId;

  if (meta.id && !opts.skipConflictPrompt) {
    const stub = await getPageStub(ctx.url, token, meta.id);
    if (stub && stub.path !== meta.path) {
      const choice = isCaseOnlyMove(ctx, stub.path, meta.path)
        ? 'move'
        : await (opts.moveResolver ?? new MoveResolver(false)).resolve(
            path.basename(filePath),
            meta.id,
            stub.path,
            meta.path
          );
      if (choice === 'skip') {
        out.appendLine(
          `skipped ${filePath}: move/copy of page id ${meta.id} not resolved`
        );
        return false;
      }
      if (choice === 'new') meta.id = undefined;
    }
    if (
      meta.id &&
      stub &&
      meta.updatedAt &&
      !sameInstant(stub.updatedAt, meta.updatedAt, updatedAtSlack(ctx))
    ) {
      const choice = await vscode.window.showWarningMessage(
        `Wiki.js Sync: "${meta.path}" was changed on the server since you last synced (server copy updated ${stub.updatedAt}). Overwrite the server copy with your local file?`,
        { modal: true },
        'Overwrite'
      );
      if (choice !== 'Overwrite') {
        out.appendLine(
          `skipped ${meta.path}: server copy is newer, upload cancelled`
        );
        return false;
      }
    }
  }

  if (meta.id) {
    const updated = await updatePage(ctx.url, token, meta.id, meta, content);
    meta.updatedAt = updated.updatedAt;
    await savePage(filePath, meta, content, {
      ...metaLoc(ctx),
      stampSyncHash: true,
    });
    out.appendLine(`updated ${meta.path} (id ${meta.id})`);
    if (!opts.silent)
      vscode.window.setStatusBarMessage(`Wiki.js: updated ${meta.path}`, 3000);
    return true;
  }

  let created;
  try {
    created = await createPage(ctx.url, token, meta, content);
  } catch (err: any) {
    if (!String(err?.message ?? err).includes('already exists')) throw err;

    const existing = await getPageByPath(
      ctx.url,
      token,
      meta.path,
      meta.locale
    );
    if (!existing) throw err;

    out.appendLine(
      `create failed because ${meta.path} already exists on the server (id ${existing.id}); adopting that id and updating instead`
    );
    const updated = await updatePage(
      ctx.url,
      token,
      existing.id,
      meta,
      content
    );
    meta.id = existing.id;
    meta.updatedAt = updated.updatedAt;
    await savePage(filePath, meta, content, {
      ...metaLoc(ctx),
      stampSyncHash: true,
    });
    out.appendLine(`updated ${meta.path} (id ${meta.id})`);
    if (!opts.silent)
      vscode.window.setStatusBarMessage(`Wiki.js: updated ${meta.path}`, 3000);
    return true;
  }

  meta.id = created.id;
  meta.updatedAt = created.updatedAt;
  await savePage(filePath, meta, content, {
    ...metaLoc(ctx),
    stampSyncHash: true,
  });
  out.appendLine(`created ${meta.path} (id ${meta.id})`);
  if (!opts.silent)
    vscode.window.setStatusBarMessage(`Wiki.js: created ${meta.path}`, 3000);
  return true;
}

// -- filesystem walks -----------------------------------------------------

async function findMarkdownFiles(dir: string): Promise<string[]> {
  return walk(dir, (name) => name.endsWith('.md'));
}

async function findAssetFiles(dir: string): Promise<string[]> {
  return walk(
    dir,
    (name) =>
      !name.endsWith('.md') && name !== CONFIG_FILENAME && !isSidecarName(name)
  );
}

async function walk(
  dir: string,
  keep: (name: string) => boolean,
  seen: Set<string> = new Set()
): Promise<string[]> {
  // Guard against a symlink cycle (and walking the same real directory twice
  // when two links point at it).
  let realDir: string;
  try {
    realDir = await fs.realpath(dir);
  } catch {
    return [];
  }
  if (seen.has(realDir)) return [];
  seen.add(realDir);

  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);

    // A symlink's Dirent reports neither isFile() nor isDirectory(), so an
    // unresolved link was silently skipped — and for a symlinked page (a wiki
    // page kept as a link to, say, a README in another repo) syncFolder's
    // "download pages with no local file" pass then wrote the server copy
    // *through* the link, clobbering its target. Resolve links so they walk
    // like the real thing.
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const st = await fs.stat(full); // follows the link
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue; // dangling link
      }
    }

    if (isDir) {
      results.push(...(await walk(full, keep, seen)));
    } else if (isFile && keep(entry.name)) {
      results.push(full);
    }
  }
  return results;
}
