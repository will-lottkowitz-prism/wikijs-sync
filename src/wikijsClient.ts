import { URL } from 'url';
import { assetUploadFailure } from './assetSync';
import { httpRequest } from './http';
import type { PageId } from './pageFile';
import * as v3 from './wikijsV3';

export type { PageId } from './pageFile';
export { AssetIsPageExtensionError } from './wikijsV3';

// One client for two servers. Wiki.js 2.x speaks GraphQL (`/graphql`, plus a
// multipart `POST /u` for assets); 3.x speaks REST under `/_api` (wikijsV3.ts).
// Every exported function below detects which one `url` is (once, cached) and
// dispatches, so callers never branch on the version. Ids are numbers on 2.x
// and UUID strings on 3.x (`PageId`).

export type ApiKind = 'v2' | 'v3';

interface ServerInfo {
  kind: ApiKind;
  /** 3.x only: the site every page/asset call is scoped to. */
  siteId?: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROBE_TIMEOUT_MS = 5000;
const FAILED_PROBE_RETRY_MS = 15000;

const detected = new Map<string, ServerInfo>();
const failedAt = new Map<string, number>();

async function probeServer(baseUrl: string): Promise<ServerInfo> {
  const url = new URL('/_api/sites/current', baseUrl);
  const { status, text } = await httpRequest(
    url,
    'GET',
    { Accept: 'application/json' },
    undefined,
    PROBE_TIMEOUT_MS
  );
  if (status === 200) {
    try {
      const id = JSON.parse(text)?.id;
      if (typeof id === 'string' && UUID_RE.test(id)) {
        return { kind: 'v3', siteId: id };
      }
    } catch {
      // not JSON: a 2.x wiki answers unknown routes with its HTML page
    }
  }
  return { kind: 'v2' };
}

async function serverFor(baseUrl: string): Promise<ServerInfo> {
  const hit = detected.get(baseUrl);
  if (hit) return hit;
  const info = await probeServer(baseUrl);
  detected.set(baseUrl, info);
  return info;
}

/**
 * Which Wiki.js generation `baseUrl` is, or `undefined` when it cannot be
 * reached. Never throws (used while resolving a context, before any call), and
 * after a failed probe waits a few seconds before probing again so an offline
 * editor does not pay a timeout on every keystroke-driven refresh.
 */
export async function detectApiKind(
  baseUrl: string
): Promise<ApiKind | undefined> {
  const hit = detected.get(baseUrl);
  if (hit) return hit.kind;
  const last = failedAt.get(baseUrl);
  if (last !== undefined && Date.now() - last < FAILED_PROBE_RETRY_MS) {
    return undefined;
  }
  try {
    return (await serverFor(baseUrl)).kind;
  } catch {
    failedAt.set(baseUrl, Date.now());
    return undefined;
  }
}

/** True when a stored page id cannot belong to a server of this kind (a 2.x integer on 3.x, or vice versa). */
export const isForeignPageId = (kind: ApiKind, id: PageId): boolean =>
  kind === 'v3' ? typeof id !== 'string' : typeof id !== 'number';

export interface RemotePageSummary {
  id: PageId;
  path: string;
  title: string;
  updatedAt: string;
  /** 3.x only: the page's editor (`markdown`, `visual`, `html`, `code`). */
  editor?: string;
}

export interface RemotePage {
  id: PageId;
  path: string;
  title: string;
  description: string;
  content: string;
  editor: string;
  locale: string;
  isPublished: boolean;
  isPrivate: boolean;
  updatedAt: string;
  tags: string[];
}

export interface PageInput {
  path: string;
  title: string;
  description: string;
  editor: string;
  locale: string;
  isPublished: boolean;
  isPrivate: boolean;
  tags: string[];
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: { message: string }[];
}

async function graphqlRequest<T>(
  baseUrl: string,
  token: string,
  query: string,
  variables?: Record<string, unknown>
): Promise<T> {
  const url = new URL('/graphql', baseUrl);
  const body = JSON.stringify({ query, variables: variables ?? {} });

  const { text: responseText } = await httpRequest(
    url,
    'POST',
    {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: `Bearer ${token}`,
    },
    body
  );

  let payload: GraphQLResponse<T>;
  try {
    payload = JSON.parse(responseText);
  } catch {
    throw new Error(
      `Wiki.js API returned a non-JSON response: ${responseText.slice(0, 300)}`
    );
  }

  if (payload.errors?.length) {
    throw new Error(
      'Wiki.js API error: ' + payload.errors.map((e) => e.message).join('; ')
    );
  }
  if (!payload.data) {
    throw new Error('Wiki.js API returned no data.');
  }
  return payload.data;
}

const PAGE_FIELDS = `
  id path title description content editor locale
  isPublished isPrivate updatedAt
  tags { tag }
`;

export async function listPages(
  url: string,
  token: string
): Promise<RemotePageSummary[]> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') return v3.listPages(url, token, srv.siteId!);
  const data = await graphqlRequest<{ pages: { list: RemotePageSummary[] } }>(
    url,
    token,
    'query { pages { list { id path title updatedAt } } }'
  );
  return data.pages.list;
}

export async function getPage(
  url: string,
  token: string,
  id: PageId
): Promise<RemotePage> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') return v3.getPage(url, token, srv.siteId!, String(id));
  const data = await graphqlRequest<{ pages: { single: any } }>(
    url,
    token,
    `query($id: Int!) { pages { single(id: $id) { ${PAGE_FIELDS} } } }`,
    { id }
  );
  const p = data.pages.single;
  return { ...p, tags: (p.tags ?? []).map((t: { tag: string }) => t.tag) };
}

export async function getPageByPath(
  url: string,
  token: string,
  path: string,
  locale: string
): Promise<RemotePage | undefined> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') {
    return v3.getPageByPath(url, token, srv.siteId!, path, locale);
  }
  const data = await graphqlRequest<{ pages: { singleByPath: any } }>(
    url,
    token,
    `query($path: String!, $locale: String!) { pages { singleByPath(path: $path, locale: $locale) { ${PAGE_FIELDS} } } }`,
    { path, locale }
  );
  const p = data.pages.singleByPath;
  if (!p) return undefined;
  return { ...p, tags: (p.tags ?? []).map((t: { tag: string }) => t.tag) };
}

// A cheap "where does this page id live now, and when was it last touched"
// probe — used before an update to catch a server-side edit (updatedAt) or a
// local move/copy (path) without fetching the whole page.
export async function getPageStub(
  url: string,
  token: string,
  id: PageId
): Promise<{ updatedAt: string; path: string } | undefined> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') {
    return v3.getPageStub(url, token, srv.siteId!, String(id));
  }
  const data = await graphqlRequest<{
    pages: { single: { updatedAt: string; path: string } | null };
  }>(
    url,
    token,
    'query($id: Int!) { pages { single(id: $id) { updatedAt path } } }',
    { id }
  );
  return data.pages.single ?? undefined;
}

interface MutationResult {
  responseResult: { succeeded: boolean; errorCode: number; message: string };
  page: { id: number; path: string; updatedAt: string };
}

const CREATE_MUTATION = `
mutation($content:String!,$description:String!,$editor:String!,$isPublished:Boolean!,
         $isPrivate:Boolean!,$locale:String!,$path:String!,$tags:[String]!,$title:String!) {
  pages {
    create(content:$content, description:$description, editor:$editor,
           isPublished:$isPublished, isPrivate:$isPrivate, locale:$locale,
           path:$path, tags:$tags, title:$title) {
      responseResult { succeeded errorCode message }
      page { id path updatedAt }
    }
  }
}`;

const UPDATE_MUTATION = `
mutation($id:Int!,$content:String!,$description:String!,$editor:String!,$isPublished:Boolean!,
         $isPrivate:Boolean!,$locale:String!,$path:String!,$tags:[String]!,$title:String!) {
  pages {
    update(id:$id, content:$content, description:$description, editor:$editor,
           isPublished:$isPublished, isPrivate:$isPrivate, locale:$locale,
           path:$path, tags:$tags, title:$title) {
      responseResult { succeeded errorCode message }
      page { id path updatedAt }
    }
  }
}`;

export async function createPage(
  url: string,
  token: string,
  meta: PageInput,
  content: string
): Promise<{ id: PageId; updatedAt: string }> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') {
    return v3.createPage(url, token, srv.siteId!, meta, content);
  }
  const data = await graphqlRequest<{ pages: { create: MutationResult } }>(
    url,
    token,
    CREATE_MUTATION,
    {
      ...meta,
      content,
    }
  );
  const result = data.pages.create;
  if (!result.responseResult.succeeded) {
    throw new Error(
      `Create failed for ${meta.path}: ${result.responseResult.message}`
    );
  }
  return result.page;
}

/**
 * Where an asset folder is. `id` is the 2.x folder id (0 = root) or, on 3.x, the
 * folder's UUID (0 = root, or not yet created); `path` is its slug path from the
 * root ('' = root), which is how 3.x addresses it.
 */
export interface AssetFolderRef {
  id: number | string;
  path: string;
}

export const ROOT_ASSET_FOLDER: AssetFolderRef = { id: 0, path: '' };

export interface AssetFolder extends AssetFolderRef {
  name: string;
  slug: string;
}

export async function listAssetFolders(
  url: string,
  token: string,
  parent: AssetFolderRef
): Promise<AssetFolder[]> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') {
    return v3.listAssetFolders(url, token, srv.siteId!, parent);
  }
  const data = await graphqlRequest<{
    assets: { folders: { id: number; name: string; slug: string }[] };
  }>(
    url,
    token,
    'query($parentFolderId: Int!) { assets { folders(parentFolderId: $parentFolderId) { id name slug } } }',
    { parentFolderId: parent.id }
  );
  return data.assets.folders.map((f) => ({
    ...f,
    path: parent.path ? `${parent.path}/${f.slug}` : f.slug,
  }));
}

export async function createAssetFolder(
  url: string,
  token: string,
  parent: AssetFolderRef,
  slug: string
): Promise<void> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') {
    return v3.createAssetFolder(url, token, srv.siteId!, parent, slug);
  }
  const data = await graphqlRequest<{
    assets: {
      createFolder: { responseResult: { succeeded: boolean; message: string } };
    };
  }>(
    url,
    token,
    'mutation($parentFolderId: Int!, $slug: String!) { assets { createFolder(parentFolderId: $parentFolderId, slug: $slug) { responseResult { succeeded message } } } }',
    { parentFolderId: parent.id, slug }
  );
  const result = data.assets.createFolder;
  if (!result.responseResult.succeeded) {
    throw new Error(
      `Create folder failed for "${slug}": ${result.responseResult.message}`
    );
  }
}

/**
 * Resolves the asset folder for already-slugified path segments, creating any
 * that are missing on 2.x ('' / no segments = the root). On 3.x the upload
 * creates the folder itself, so this makes no request.
 */
export async function ensureAssetFolder(
  url: string,
  token: string,
  slugs: string[]
): Promise<AssetFolderRef> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') return v3.ensureAssetFolder(slugs);

  let parent = ROOT_ASSET_FOLDER;
  for (const slug of slugs) {
    let folders = await listAssetFolders(url, token, parent);
    let match = folders.find((f) => f.slug === slug);
    if (!match) {
      await createAssetFolder(url, token, parent, slug);
      folders = await listAssetFolders(url, token, parent);
      match = folders.find((f) => f.slug === slug);
      if (!match) {
        throw new Error(
          `Could not create or locate asset folder "${slug}" under parent folder ${parent.id}.`
        );
      }
    }
    parent = { id: match.id, path: match.path };
  }
  return parent;
}

export interface AssetSummary {
  id: number | string;
  filename: string;
  fileSize: number;
  updatedAt: string;
}

export async function listAssets(
  url: string,
  token: string,
  folder: AssetFolderRef
): Promise<AssetSummary[]> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') return v3.listAssets(url, token, srv.siteId!, folder);
  const data = await graphqlRequest<{ assets: { list: AssetSummary[] } }>(
    url,
    token,
    'query($folderId: Int!) { assets { list(folderId: $folderId, kind: ALL) { id filename fileSize updatedAt } } }',
    { folderId: folder.id }
  );
  return data.assets.list;
}

// Wiki.js 2.x's asset upload isn't a GraphQL mutation (it's a plain multipart
// route, since GraphQL isn't well suited to binary bodies): POST /u with a
// "mediaUpload" text part carrying {folderId} JSON and a "mediaUpload" file
// part carrying the bytes. A successful response is plain text "ok". (3.x takes
// the raw bytes instead: see wikijsV3.uploadAsset.)
export async function uploadAsset(
  baseUrl: string,
  token: string,
  folder: AssetFolderRef,
  filename: string,
  fileContent: Buffer,
  mime: string
): Promise<void> {
  const srv = await serverFor(baseUrl);
  if (srv.kind === 'v3') {
    return v3.uploadAsset(
      baseUrl,
      token,
      srv.siteId!,
      folder,
      filename,
      fileContent,
      mime
    );
  }

  const boundary = `----wikijsSyncBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const textPart = (s: string) => Buffer.from(s, 'utf8');

  const body = Buffer.concat([
    textPart(`--${boundary}\r\n`),
    textPart('Content-Disposition: form-data; name="mediaUpload"\r\n\r\n'),
    textPart(`${JSON.stringify({ folderId: folder.id })}\r\n`),

    textPart(`--${boundary}\r\n`),
    textPart(
      `Content-Disposition: form-data; name="mediaUpload"; filename="${filename}"\r\n`
    ),
    textPart(`Content-Type: ${mime}\r\n\r\n`),
    fileContent,
    textPart(`\r\n--${boundary}--\r\n`),
  ]);

  const { status, text } = await httpRequest(
    new URL('/u', baseUrl),
    'POST',
    {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
      Authorization: `Bearer ${token}`,
    },
    body
  );

  if (status !== 200 || text.trim().toLowerCase() !== 'ok') {
    throw new Error(assetUploadFailure(status, text));
  }
}

export async function updatePage(
  url: string,
  token: string,
  id: PageId,
  meta: PageInput,
  content: string
): Promise<{ id: PageId; updatedAt: string }> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3') {
    return v3.updatePage(url, token, srv.siteId!, String(id), meta, content);
  }
  const data = await graphqlRequest<{ pages: { update: MutationResult } }>(
    url,
    token,
    UPDATE_MUTATION,
    // `id` last: callers pass a PageMeta whose own `id` field (often undefined
    // on a page being adopted by path) would otherwise clobber the real id and
    // send `$id: null` — Wiki.js then rejects the whole mutation.
    {
      ...meta,
      content,
      id,
    }
  );
  const result = data.pages.update;
  if (!result.responseResult.succeeded) {
    throw new Error(
      `Update failed for ${meta.path} (id ${id}): ${result.responseResult.message}`
    );
  }
  return result.page;
}

export async function deletePage(
  url: string,
  token: string,
  id: PageId
): Promise<void> {
  const srv = await serverFor(url);
  if (srv.kind === 'v3')
    return v3.deletePage(url, token, srv.siteId!, String(id));
  const data = await graphqlRequest<{
    pages: {
      delete: { responseResult: { succeeded: boolean; message: string } };
    };
  }>(
    url,
    token,
    'mutation($id: Int!) { pages { delete(id: $id) { responseResult { succeeded message } } } }',
    { id }
  );
  const result = data.pages.delete.responseResult;
  if (!result.succeeded) {
    throw new Error(`Delete failed for page id ${id}: ${result.message}`);
  }
}
