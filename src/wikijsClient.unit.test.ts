import * as http from 'http';
import { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PageId,
  ROOT_ASSET_FOLDER,
  createPage,
  deletePage,
  detectApiKind,
  ensureAssetFolder,
  AssetIsPageExtensionError,
  getPageByPath,
  getPageStub,
  isForeignPageId,
  listAssets,
  listPages,
  updatePage,
  uploadAsset,
} from './wikijsClient';

// A stand-in for a Wiki.js 3.x server, shaped from its OpenAPI spec
// (`/_api/json`), plus a 2.x one that only answers HTML 404s. It checks the
// client's requests and wire format, not the real server's behaviour.
const SITE = '1d2dbee2-677b-4eb6-8f75-e24eea233b02';
const PAGE = 'aaaaaaaa-0000-4000-8000-000000000001';
const FOLDER = 'bbbbbbbb-0000-4000-8000-000000000002';

interface Seen {
  method: string;
  url: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}
let seen: Seen[] = [];
let movedTo: string | undefined;

const tree = (u: URL) => {
  const parentId = u.searchParams.get('parentId');
  const parentPath = u.searchParams.get('parentPath');
  const types = u.searchParams.get('types');
  if (types === 'asset') {
    return parentPath === 'missing'
      ? undefined
      : [
          {
            id: 'a1',
            type: 'asset',
            fileName: 'pic.png',
            fileSize: 10,
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ];
  }
  if (parentPath === 'docs' && types === 'page') {
    return [{ id: PAGE, type: 'page', fileName: 'guide', title: 'Guide' }];
  }
  if (!parentId && !parentPath) {
    return [
      { id: FOLDER, type: 'folder', fileName: 'docs', title: 'docs' },
      {
        id: PAGE,
        type: 'page',
        fileName: 'home',
        title: 'Home',
        updatedAt: '2026-01-02T00:00:00Z',
      },
    ];
  }
  if (parentId === FOLDER) {
    return [
      {
        id: 'p2',
        type: 'page',
        fileName: 'guide.md',
        title: 'Guide',
        updatedAt: '2026-01-03T00:00:00Z',
      },
    ];
  }
  return [];
};

const v3Server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const u = new URL(req.url ?? '/', 'http://x');
    seen.push({
      method: req.method ?? '',
      url: req.url ?? '',
      body,
      headers: req.headers,
    });
    const json = (status: number, data?: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    const p = u.pathname;
    if (p === '/_api/sites/current') return json(200, { id: SITE });
    if (p === `/_api/sites/${SITE}/tree`) {
      const t = tree(u);
      return t ? json(200, t) : json(404, { message: 'no such folder' });
    }
    if (p === `/_api/sites/${SITE}/pages` && req.method === 'POST') {
      const b = JSON.parse(body);
      if (b.path === 'taken') return json(409, { message: 'path taken' });
      return json(200, {
        ok: true,
        page: { id: PAGE, path: b.path, updatedAt: 'T1' },
      });
    }
    if (p === `/_api/sites/${SITE}/pages/${PAGE}`) {
      if (req.method === 'GET')
        return json(200, { id: PAGE, path: '/docs/guide', updatedAt: 'T2' });
      if (req.method === 'PATCH') {
        return json(200, {
          ok: true,
          page: {
            id: PAGE,
            path: movedTo ? 'new/place' : 'old/place',
            updatedAt: 'T3',
          },
        });
      }
      if (req.method === 'DELETE') return json(204);
    }
    if (p === `/_api/sites/${SITE}/pages/${PAGE}/render`) {
      return json(202, { ok: true });
    }
    if (p === `/_api/sites/${SITE}/pages/${PAGE}/path`) {
      movedTo = JSON.parse(body).path;
      return json(200, {
        ok: true,
        page: { id: PAGE, path: movedTo, updatedAt: 'T4' },
      });
    }
    if (p === `/_api/sites/${SITE}/pages/missing`)
      return json(404, { message: 'nope' });
    if (
      p === `/_api/sites/${SITE}/assets` &&
      u.searchParams.get('fileName')?.endsWith('.html')
    ) {
      return json(409, {
        ok: false,
        error: 'assetIsPageExtension',
        message: '.html is a page extension',
      });
    }
    if (p === `/_api/sites/${SITE}/assets` && req.method === 'POST') {
      return json(200, { ok: true, asset: { id: 'a9' } });
    }
    return json(404, { message: `unexpected ${req.method} ${req.url}` });
  });
});

const v2Server = http.createServer((_req, res) => {
  res.writeHead(404, { 'Content-Type': 'text/html' });
  res.end('<html>not found</html>');
});

let v3Url = '';
let v2Url = '';
const listen = (s: http.Server) =>
  new Promise<string>((resolve) =>
    s.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    )
  );

beforeAll(async () => {
  v3Url = await listen(v3Server);
  v2Url = await listen(v2Server);
});
afterAll(() => {
  v3Server.close();
  v2Server.close();
});

const meta = {
  path: 'new/place',
  title: 'T',
  description: 'ignored on 3.x',
  editor: 'markdown',
  locale: 'en',
  isPublished: true,
  isPrivate: true,
  tags: ['a'],
};

describe('server detection', () => {
  it('recognises a 3.x server by /_api/sites/current', async () => {
    expect(await detectApiKind(v3Url)).toBe('v3');
  });
  it('treats an HTML 404 as 2.x', async () => {
    expect(await detectApiKind(v2Url)).toBe('v2');
  });
  it('returns undefined for an unreachable server, without throwing', async () => {
    expect(await detectApiKind('http://127.0.0.1:1')).toBeUndefined();
  });
  it('flags ids from the other generation as foreign', () => {
    expect(isForeignPageId('v3', 42)).toBe(true);
    expect(isForeignPageId('v3', PAGE)).toBe(false);
    expect(isForeignPageId('v2', PAGE)).toBe(true);
    expect(isForeignPageId('v2', 42)).toBe(false);
  });
});

describe('3.x client', () => {
  it('lists pages by walking the tree, stripping page extensions', async () => {
    const pages = await listPages(v3Url, 'tok');
    expect(
      pages
        .map((p): [PageId, string] => [p.id, p.path])
        .sort((a, b) => a[1].localeCompare(b[1]))
    ).toEqual([
      ['p2', 'docs/guide'],
      [PAGE, 'home'],
    ]);
  });

  it('sends the bearer token', async () => {
    seen = [];
    await listPages(v3Url, 'secret-token');
    const call = seen.find((s) => s.url.startsWith(`/_api/sites/${SITE}/tree`));
    expect(call?.headers.authorization).toBe('Bearer secret-token');
  });

  it('create sends publishState and no 2.x-only fields', async () => {
    seen = [];
    const r = await createPage(v3Url, 'tok', meta, 'body');
    expect(r).toMatchObject({ id: PAGE, updatedAt: 'T1' });
    const b = JSON.parse(seen.find((s) => s.method === 'POST')!.body);
    expect(b).toMatchObject({
      path: 'new/place',
      publishState: 'published',
      content: 'body',
      tags: ['a'],
    });
    expect(b).not.toHaveProperty('description');
    expect(b).not.toHaveProperty('isPrivate');
  });

  it('create reports a clash as "already exists" so the caller can adopt the page', async () => {
    await expect(
      createPage(v3Url, 'tok', { ...meta, path: 'taken' }, 'x')
    ).rejects.toThrow(/already exists/);
  });

  it('update PATCHes, then moves the page when its path differs', async () => {
    movedTo = undefined;
    seen = [];
    const r = await updatePage(v3Url, 'tok', PAGE, meta, 'body');
    expect(seen.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual([
      `PATCH /_api/sites/${SITE}/pages/${PAGE}`,
      `PUT /_api/sites/${SITE}/pages/${PAGE}/path`,
      `POST /_api/sites/${SITE}/pages/${PAGE}/render`,
    ]);
    expect(JSON.parse(seen[0].body)).not.toHaveProperty('path');
    expect(r.updatedAt).toBe('T4');
  });

  it('update does not move when the path already matches', async () => {
    movedTo = 'x';
    seen = [];
    await updatePage(v3Url, 'tok', PAGE, meta, 'body');
    expect(seen.map((s) => s.method)).toEqual(['PATCH', 'POST']);
  });

  it('stub returns the path without a leading slash; 404 is undefined', async () => {
    expect(await getPageStub(v3Url, 'tok', PAGE)).toEqual({
      updatedAt: 'T2',
      path: 'docs/guide',
    });
    expect(await getPageStub(v3Url, 'tok', 'missing')).toBeUndefined();
  });

  it('delete accepts an empty 204', async () => {
    await expect(deletePage(v3Url, 'tok', PAGE)).resolves.toBeUndefined();
  });

  it('uploads the raw bytes with the folder path in the query', async () => {
    seen = [];
    const folder = await ensureAssetFolder(v3Url, 'tok', ['docs', 'img']);
    expect(folder).toEqual({ id: 0, path: 'docs/img' });
    await uploadAsset(
      v3Url,
      'tok',
      folder,
      'a b.png',
      Buffer.from('BYTES'),
      'image/png'
    );
    const up = seen.find((s) => s.method === 'POST')!;
    const u = new URL(up.url, 'http://x');
    expect(u.pathname).toBe(`/_api/sites/${SITE}/assets`);
    expect(u.searchParams.get('fileName')).toBe('a b.png');
    expect(u.searchParams.get('folderPath')).toBe('docs/img');
    expect(u.searchParams.has('folderId')).toBe(false);
    expect(up.headers['content-type']).toBe('image/png');
    expect(up.body).toBe('BYTES');
  });

  it('lists assets; a folder that does not exist yet holds none', async () => {
    const a = await listAssets(v3Url, 'tok', ROOT_ASSET_FOLDER);
    expect(a).toEqual([
      {
        id: 'a1',
        filename: 'pic.png',
        fileSize: 10,
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ]);
    expect(await listAssets(v3Url, 'tok', { id: 0, path: 'missing' })).toEqual(
      []
    );
  });

  it('reports a page-extension refusal as AssetIsPageExtensionError', async () => {
    await expect(
      uploadAsset(
        v3Url,
        'tok',
        { id: 0, path: 'docs' },
        'r.html',
        Buffer.from('<p>'),
        'text/html'
      )
    ).rejects.toBeInstanceOf(AssetIsPageExtensionError);
  });

  it('finds a page by path from its own folder only', async () => {
    seen = [];
    const p = await getPageByPath(v3Url, 'tok', 'Docs/guide', 'en');
    expect(p?.id).toBe(PAGE);
    expect(
      seen
        .filter((x) => x.url.includes('/tree'))
        .map((x) => new URL(x.url, 'http://x').searchParams.get('parentPath'))
    ).toEqual(['docs']);
    expect(
      await getPageByPath(v3Url, 'tok', 'docs/none', 'en')
    ).toBeUndefined();
  });
});
