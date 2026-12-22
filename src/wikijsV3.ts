// Wiki.js 3.x backend: REST under `<url>/_api/sites/{siteId}/...` (OpenAPI spec
// at `<url>/_api/json`, Swagger UI at `<url>/_api`). The 2.x GraphQL backend
// lives in wikijsClient.ts, which dispatches here once it has detected a 3.x
// server. Differences that matter to the rest of the extension:
//  - ids are UUID strings;
//  - `GET /pages` is not implemented, so pages are listed by walking the tree;
//  - there is no separate asset-folder API: folders are tree folders, and an
//    upload names its folder by path (created on demand);
//  - pages have no `description` / `isPrivate`; `isPublished` is `publishState`.
import { URL } from 'url';
import { assetUploadFailure } from './assetSync';
import { httpRequest } from './http';
import type {
  AssetFolder,
  AssetFolderRef,
  AssetSummary,
  PageInput,
  RemotePage,
  RemotePageSummary,
} from './wikijsClient';

const TREE_PAGE_SIZE = 1000;
const PAGE_EXT_RE = /\.(md|html|txt)$/i;

/** HTTP error from the v3 API, keeping the status so callers can branch on 404 etc. */
export class V3Error extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

/**
 * The site refuses this file as an attachment because its extension is one of
 * the site's page extensions (`md`, `html`, `txt` by default); the caller can
 * create a page from it instead.
 */
export class AssetIsPageExtensionError extends Error {
  constructor(
    readonly filename: string,
    detail: string
  ) {
    super(detail);
  }
}

const noLeadingSlash = (p: string): string => p.replace(/^\/+/, '');
const joinPath = (a: string, b: string): string => (a ? `${a}/${b}` : b);

async function call<T>(
  baseUrl: string,
  token: string,
  method: string,
  pathAndQuery: string,
  body?: unknown
): Promise<T> {
  const url = new URL(`/_api${pathAndQuery}`, baseUrl);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string | number> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  const { status, text } = await httpRequest(url, method, headers, payload);
  return parseResponse<T>(status, text);
}

function parseResponse<T>(status: number, text: string): T {
  let parsed: any;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new V3Error(
        `Wiki.js API returned a non-JSON response (HTTP ${status}): ${text.slice(0, 300)}`,
        status
      );
    }
  }
  if (status < 200 || status >= 300) {
    const msg = parsed?.message ?? parsed?.error ?? `HTTP ${status}`;
    throw new V3Error(`Wiki.js API error (HTTP ${status}): ${msg}`, status);
  }
  return parsed as T;
}

const q = (params: Record<string, string | number | boolean | undefined>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
};

// -- tree --------------------------------------------------------------------

interface TreeItem {
  id: string;
  type: 'folder' | 'page' | 'asset';
  fileName?: string;
  title?: string;
  editor?: string;
  fileSize?: number;
  updatedAt?: string;
}

/** Where to list: a folder by id, else by path, else the site root. */
interface TreeParent {
  id?: string;
  path?: string;
}

const isUuidId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0;

async function listTree(
  url: string,
  token: string,
  siteId: string,
  parent: TreeParent,
  types: string
): Promise<TreeItem[]> {
  const all: TreeItem[] = [];
  for (let offset = 0; ; offset += TREE_PAGE_SIZE) {
    const page = await call<TreeItem[]>(
      url,
      token,
      'GET',
      `/sites/${siteId}/tree` +
        q({
          parentId: parent.id,
          parentPath: parent.id ? undefined : parent.path,
          types,
          limit: TREE_PAGE_SIZE,
          offset,
        })
    );
    all.push(...page);
    if (page.length < TREE_PAGE_SIZE) return all;
  }
}

// -- pages -------------------------------------------------------------------

/**
 * Every page of the site as `{id, path, title, updatedAt}`. The tree only lists
 * one folder at a time, so this walks it. A page's path is its folder's path
 * (tracked here, not trusted from the server) plus its tree name without a page
 * extension.
 */
export async function listPages(
  url: string,
  token: string,
  siteId: string
): Promise<RemotePageSummary[]> {
  const pages = new Map<string, RemotePageSummary>();
  const queue: { id?: string; path: string }[] = [{ path: '' }];
  const seenFolders = new Set<string>();

  while (queue.length) {
    const dir = queue.shift()!;
    const items = await listTree(url, token, siteId, dir, 'folder,page');
    for (const it of items) {
      const name = (it.fileName ?? it.title ?? '').replace(PAGE_EXT_RE, '');
      if (!name) continue;
      const itemPath = joinPath(dir.path, name);
      if (it.type === 'folder') {
        if (seenFolders.has(it.id)) continue;
        seenFolders.add(it.id);
        queue.push({
          id: it.id,
          path: joinPath(dir.path, it.fileName ?? name),
        });
      } else if (it.type === 'page' && !pages.has(it.id)) {
        pages.set(it.id, {
          id: it.id,
          path: itemPath,
          title: it.title ?? name,
          updatedAt: it.updatedAt ?? '',
          editor: it.editor,
        });
      }
    }
  }
  return [...pages.values()];
}

function toRemotePage(p: any): RemotePage {
  return {
    id: p.id,
    path: noLeadingSlash(p.path ?? ''),
    title: p.title ?? '',
    description: '',
    content: p.content ?? '',
    editor: p.editor ?? 'markdown',
    locale: p.locale ?? 'en',
    isPublished: p.publishState ? p.publishState === 'published' : true,
    isPrivate: false,
    updatedAt: p.updatedAt ?? '',
    tags: Array.isArray(p.tags) ? p.tags.map((t: any) => t?.tag ?? t) : [],
  };
}

export async function getPage(
  url: string,
  token: string,
  siteId: string,
  id: string
): Promise<RemotePage> {
  const p = await call<any>(
    url,
    token,
    'GET',
    `/sites/${siteId}/pages/${encodeURIComponent(id)}?withContent=true`
  );
  return toRemotePage(p);
}

export async function getPageByPath(
  url: string,
  token: string,
  siteId: string,
  path: string,
  locale: string
): Promise<RemotePage | undefined> {
  // Only the page's own folder is listed, not the whole tree.
  const want = noLeadingSlash(path).toLowerCase();
  const cut = want.lastIndexOf('/');
  const dir = cut < 0 ? '' : want.slice(0, cut);
  const name = want.slice(cut + 1);
  let items: TreeItem[];
  try {
    items = await listTree(url, token, siteId, { path: dir }, 'page');
  } catch (err) {
    if (err instanceof V3Error && err.status === 404) return undefined;
    throw err;
  }
  const hit = items.find(
    (p) => (p.fileName ?? '').replace(PAGE_EXT_RE, '').toLowerCase() === name
  );
  if (!hit) return undefined;
  const full = await getPage(url, token, siteId, hit.id);
  return full.locale === locale || !locale ? full : undefined;
}

export async function getPageStub(
  url: string,
  token: string,
  siteId: string,
  id: string
): Promise<{ updatedAt: string; path: string } | undefined> {
  try {
    const p = await call<any>(
      url,
      token,
      'GET',
      `/sites/${siteId}/pages/${encodeURIComponent(id)}`
    );
    return { updatedAt: p.updatedAt ?? '', path: noLeadingSlash(p.path ?? '') };
  } catch (err) {
    if (err instanceof V3Error && err.status === 404) return undefined;
    throw err;
  }
}

const pageBody = (meta: PageInput, content: string) => ({
  title: meta.title,
  editor: meta.editor,
  locale: meta.locale,
  content,
  publishState: meta.isPublished ? 'published' : 'draft',
  tags: meta.tags,
});

interface PageResult {
  ok?: boolean;
  message?: string;
  page: { id: string; path: string; updatedAt: string };
}

export async function createPage(
  url: string,
  token: string,
  siteId: string,
  meta: PageInput,
  content: string
): Promise<{ id: string; updatedAt: string }> {
  try {
    const r = await call<PageResult>(
      url,
      token,
      'POST',
      `/sites/${siteId}/pages`,
      { ...pageBody(meta, content), path: meta.path }
    );
    if (r.ok === false) throw new Error(r.message ?? 'create refused');
    return r.page;
  } catch (err: any) {
    // The caller adopts the existing page when the message says "already exists".
    const clash =
      (err instanceof V3Error && err.status === 409) ||
      /exist|taken|duplicate/i.test(err?.message ?? '');
    const msg = clash
      ? `page already exists: ${err.message}`
      : (err?.message ?? String(err));
    throw new Error(`Create failed for ${meta.path}: ${msg}`);
  }
}

export async function updatePage(
  url: string,
  token: string,
  siteId: string,
  id: string,
  meta: PageInput,
  content: string
): Promise<{ id: string; updatedAt: string }> {
  try {
    const r = await call<PageResult>(
      url,
      token,
      'PATCH',
      `/sites/${siteId}/pages/${encodeURIComponent(id)}`,
      pageBody(meta, content)
    );
    if (r.ok === false) throw new Error(r.message ?? 'update refused');
    let page = r.page;
    // PATCH carries the content; a changed path is a separate "move" call.
    if (noLeadingSlash(page.path ?? '') !== noLeadingSlash(meta.path)) {
      const moved = await call<PageResult>(
        url,
        token,
        'PUT',
        `/sites/${siteId}/pages/${encodeURIComponent(id)}/path`,
        { path: meta.path, locale: meta.locale }
      );
      page = moved.page ?? page;
    }
    // A content-only PATCH keeps the previous render, so the page would go on
    // showing the old text. Queue a re-render; best effort, as the server rate
    // limits it and needs its Puppeteer extension (503 without).
    await call(
      url,
      token,
      'POST',
      `/sites/${siteId}/pages/${encodeURIComponent(id)}/render`
    ).catch(() => undefined);
    return page;
  } catch (err: any) {
    throw new Error(
      `Update failed for ${meta.path} (id ${id}): ${err?.message ?? err}`
    );
  }
}

export async function deletePage(
  url: string,
  token: string,
  siteId: string,
  id: string
): Promise<void> {
  try {
    await call<void>(
      url,
      token,
      'DELETE',
      `/sites/${siteId}/pages/${encodeURIComponent(id)}`
    );
  } catch (err: any) {
    throw new Error(`Delete failed for page id ${id}: ${err?.message ?? err}`);
  }
}

// -- assets ------------------------------------------------------------------

const parentOf = (ref: AssetFolderRef): TreeParent =>
  isUuidId(ref.id) ? { id: ref.id, path: ref.path } : { path: ref.path };

export async function listAssetFolders(
  url: string,
  token: string,
  siteId: string,
  parent: AssetFolderRef
): Promise<AssetFolder[]> {
  const items = await listTree(url, token, siteId, parentOf(parent), 'folder');
  return items.map((f) => {
    const name = f.fileName ?? f.title ?? '';
    return { id: f.id, name, slug: name, path: joinPath(parent.path, name) };
  });
}

export async function createAssetFolder(
  url: string,
  token: string,
  siteId: string,
  parent: AssetFolderRef,
  slug: string
): Promise<void> {
  const where = isUuidId(parent.id)
    ? { parentId: parent.id }
    : parent.path
      ? { parentPath: parent.path }
      : {};
  await call(url, token, 'POST', `/sites/${siteId}/tree/folders`, {
    pathName: slug,
    title: slug,
    ...where,
  });
}

/**
 * v3 creates the folder when the upload names its path, so resolving a folder
 * is just building the reference — no round trips, and nothing left behind if
 * the upload never happens.
 */
export const ensureAssetFolder = (slugs: string[]): AssetFolderRef => ({
  id: 0,
  path: slugs.join('/'),
});

export async function listAssets(
  url: string,
  token: string,
  siteId: string,
  folder: AssetFolderRef
): Promise<AssetSummary[]> {
  try {
    const items = await listTree(url, token, siteId, parentOf(folder), 'asset');
    return items.map((a) => ({
      id: a.id,
      filename: a.fileName ?? a.title ?? '',
      fileSize: a.fileSize ?? 0,
      updatedAt: a.updatedAt ?? '',
    }));
  } catch (err) {
    // A folder that is yet to be created simply holds nothing.
    if (err instanceof V3Error && err.status === 404) return [];
    throw err;
  }
}

// The body is the file itself (not multipart); the folder is named by path and
// created if missing. The site's upload conflict behaviour (default `overwrite`)
// settles a same-named asset.
export async function uploadAsset(
  baseUrl: string,
  token: string,
  siteId: string,
  folder: AssetFolderRef,
  filename: string,
  fileContent: Buffer,
  mime: string
): Promise<void> {
  const url = new URL(
    `/_api/sites/${siteId}/assets` +
      q({
        fileName: filename,
        folderId: isUuidId(folder.id) ? folder.id : undefined,
        folderPath: folder.path,
      }),
    baseUrl
  );
  const { status, text } = await httpRequest(
    url,
    'POST',
    {
      'Content-Type': mime,
      'Content-Length': fileContent.length,
      Authorization: `Bearer ${token}`,
    },
    fileContent
  );
  if (status < 200 || status >= 300) {
    if (status === 409 && text.includes('assetIsPageExtension')) {
      throw new AssetIsPageExtensionError(
        filename,
        assetUploadFailure(status, text)
      );
    }
    throw new Error(assetUploadFailure(status, text));
  }
}
