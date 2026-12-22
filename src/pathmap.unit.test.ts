import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import {
  assetDirForFile,
  assetLinkForFile,
  serverAssetName,
  fileForPagePath,
  fileMatchesContext,
  matchGlob,
  normalizeWikiPath,
  pagePathForFile,
  sanitizeWikiPath,
  slugifyFolderSegment,
} from './pathmap';

const posix = (p: string) => p.replace(/\\/g, '/');
const ctx = { root: '/w/docs', wikiPath: 'Products/x' };
const legacy = { root: '/w/content', wikiPath: '' };

describe('pagePathForFile', () => {
  it('maps a nested file under the wiki path', () => {
    expect(pagePathForFile(ctx, '/w/docs/guide/intro.md')).toBe(
      'Products/x/guide/intro'
    );
  });
  it('maps top-level index.md to the wiki path itself', () => {
    expect(pagePathForFile(ctx, '/w/docs/index.md')).toBe('Products/x');
  });
  it('legacy (empty wikiPath) maps to a bare relative path', () => {
    expect(pagePathForFile(legacy, '/w/content/Blog/hi.md')).toBe('Blog/hi');
  });
  it('leaves an already-legal mixed-case path untouched', () => {
    expect(
      pagePathForFile(legacy, '/w/content/Servers/District/router.md')
    ).toBe('Servers/District/router');
  });
  it('sanitizes dots and spaces in the file name', () => {
    expect(pagePathForFile(ctx, '/w/docs/Node.js Notes.md')).toBe(
      'Products/x/Node-js-Notes'
    );
  });
  it('sanitizes an illegal folder segment', () => {
    expect(pagePathForFile(legacy, '/w/content/deep/v1.2/thing.md')).toBe(
      'deep/v1-2/thing'
    );
  });
  it('does not reserved-word-guard a non-first segment', () => {
    expect(pagePathForFile(ctx, '/w/docs/js/api.md')).toBe('Products/x/js/api');
  });
  it('leaves characters Wiki.js accepts verbatim (+, parens, #, comma)', () => {
    expect(pagePathForFile(legacy, '/w/content/Trac/V/OwnC++Notes.md')).toBe(
      'Trac/V/OwnC++Notes'
    );
    expect(
      pagePathForFile(legacy, '/w/content/oam/webadmin(secondrun).md')
    ).toBe('oam/webadmin(secondrun)');
  });
});

describe('sanitizeWikiPath', () => {
  const cases: Array<[string, string]> = [
    ['Servers/District/router', 'Servers/District/router'],
    ['Node.js Notes', 'Node-js-Notes'],
    ['abc//b', 'abc/b'],
    ['weird\\name', 'weirdname'], // Wiki.js parsePath strips '\' entirely
    ['dots...everywhere', 'dots-everywhere'],
    ['  spaced  ', 'spaced'], // spaces -> '-', then leading/trailing '-' trimmed
    ['trailing-', 'trailing'],
    ['café/über', 'café/über'], // accented letters kept
    ['Trac/V/OwnC++Notes', 'Trac/V/OwnC++Notes'], // '+' is legal in Wiki.js
    ['oam/webadmin(secondrun)', 'oam/webadmin(secondrun)'], // parens are legal
    ['a#b,c!d=e&f', 'a#b,c!d=e&f'], // none of these are rejected or stripped
    ['quote"pipe|lt<gt>colon:star*q?', 'quotepipeltgtcolonstarq'], // stripped set
  ];
  it.each(cases)('%s -> %s', (input, expected) => {
    expect(sanitizeWikiPath(input)).toBe(expected);
  });

  it('prefixes a reserved / locale / 1-char first segment with _', () => {
    expect(sanitizeWikiPath('js/api')).toBe('_js/api');
    expect(sanitizeWikiPath('en/intro')).toBe('_en/intro');
    expect(sanitizeWikiPath('x/y')).toBe('_x/y');
  });

  it('is idempotent', () => {
    for (const [input] of cases) {
      expect(sanitizeWikiPath(sanitizeWikiPath(input))).toBe(
        sanitizeWikiPath(input)
      );
    }
    expect(sanitizeWikiPath(sanitizeWikiPath('js/api'))).toBe('_js/api');
  });

  it('produces a path Wiki.js accepts (no ., space, \\ or //)', () => {
    for (const messy of [
      'a.b.c/d e/f\\g',
      'v1.2.3/notes',
      'My Docs//Sub Section',
    ]) {
      const out = sanitizeWikiPath(messy);
      expect(out).not.toMatch(/[.\s\\]/);
      expect(out).not.toContain('//');
    }
  });
});

describe('fileForPagePath', () => {
  it('maps a page under the wiki path back to a local file', () => {
    expect(posix(fileForPagePath(ctx, 'Products/x/guide/intro'))).toBe(
      '/w/docs/guide/intro.md'
    );
  });
  it('maps the wiki path itself to index.md', () => {
    expect(posix(fileForPagePath(ctx, 'Products/x'))).toBe('/w/docs/index.md');
  });
  it('legacy maps a page path straight under the content dir', () => {
    expect(posix(fileForPagePath(legacy, 'Blog/hi'))).toBe(
      '/w/content/Blog/hi.md'
    );
  });
});

describe('assets', () => {
  it('builds a server-absolute asset link with lowercase folder slugs', () => {
    expect(assetLinkForFile(ctx, '/w/docs/images/topo.png')).toBe(
      '/products/x/images/topo.png'
    );
  });
  it('lowercases the filename (as the server does) and slugifies every folder segment', () => {
    const c = { root: '/w/docs', wikiPath: 'Services/KeyCloak' };
    expect(assetLinkForFile(c, '/w/docs/Images/Admin Create.PNG')).toBe(
      '/services/keycloak/images/admin_create.png'
    );
  });
  it('maps a local asset name to the name Wiki.js stores', () => {
    expect(serverAssetName('FLEX Thesis.pdf')).toBe('flex_thesis.pdf');
    expect(serverAssetName('gmake--4p4p1--manual.pdf')).toBe(
      'gmake--4p4p1--manual.pdf'
    );
    expect(serverAssetName('A  B\tC.PNG')).toBe('a_b_c.png');
  });
  it('builds the wiki-relative asset folder', () => {
    expect(assetDirForFile(ctx, '/w/docs/images/topo.png')).toBe(
      'products/x/images'
    );
    expect(assetDirForFile(ctx, '/w/docs/topo.png')).toBe('products/x');
  });
  it('slugifies folder segments', () => {
    expect(slugifyFolderSegment('Key Cloak.v2')).toBe('key-cloak-v2');
  });
  it('keeps characters Wiki.js accepts in folder slugs (+ # ( ) ,)', () => {
    expect(slugifyFolderSegment('Ticketing+Forgejo_git')).toBe(
      'ticketing+forgejo_git'
    );
    expect(slugifyFolderSegment('a#b (c),d')).toBe('a#b-(c),d');
    expect(slugifyFolderSegment('a:b*c')).toBe('abc');
  });
});

describe('normalizeWikiPath', () => {
  it('trims slashes and whitespace', () => {
    expect(normalizeWikiPath('  /Products/x/  ')).toBe('Products/x');
    expect(normalizeWikiPath(undefined)).toBe('');
  });
});

describe('matchGlob', () => {
  const cases: Array<[string, string, boolean]> = [
    ['**/*.md', 'docs/a/b.md', true],
    ['**/*.md', 'a.md', true],
    ['**/*.md', 'a.txt', false],
    ['drafts/**', 'drafts/x/y.md', true],
    ['drafts/**', 'drafts', true],
    ['drafts/**', 'draftsfoo/x', false],
    ['*.tmp', 'x.tmp', true],
    ['*.tmp', 'sub/x.tmp', false],
    ['**/.*', 'a/.secret', true],
    ['**/node_modules/**', 'a/node_modules/b/c.js', true],
    ['docs/**/*.md', 'docs/deep/x.md', true],
  ];
  it.each(cases)('%s vs %s -> %s', (glob, rel, expected) => {
    expect(matchGlob(glob, rel)).toBe(expected);
  });
});

describe('fileMatchesContext', () => {
  const base = { root: '/w/docs', wikiPath: '', exclude: ['**/.*'] };
  it('excludes dotfiles', () => {
    expect(fileMatchesContext(base, '/w/docs/.wikisync.json')).toBe(false);
  });
  it('allows normal files with no include list', () => {
    expect(fileMatchesContext(base, '/w/docs/page.md')).toBe(true);
  });
  it('applies a whitelist', () => {
    const wl = { ...base, include: ['**/*.md'] };
    expect(fileMatchesContext(wl, '/w/docs/page.md')).toBe(true);
    expect(fileMatchesContext(wl, '/w/docs/image.png')).toBe(false);
  });
  it('exclude wins over include', () => {
    const both = { ...base, include: ['**/*.md'], exclude: ['drafts/**'] };
    expect(fileMatchesContext(both, '/w/docs/drafts/wip.md')).toBe(false);
  });
});

describe('lowercasePaths', () => {
  const lc = {
    root: '/w/docs',
    wikiPath: 'Services/KeyCloak',
    lowercasePaths: true,
  };
  it('lowercases the page path, prefix included', () => {
    expect(pagePathForFile(lc, '/w/docs/Admin/adminDocumentation.md')).toBe(
      'services/keycloak/admin/admindocumentation'
    );
  });
  it('leaves case alone when off', () => {
    expect(
      pagePathForFile({ ...lc, lowercasePaths: false }, '/w/docs/A/B.md')
    ).toBe('Services/KeyCloak/A/B');
  });
  it('guards a lowercased first segment that becomes reserved', () => {
    expect(
      pagePathForFile(
        { root: '/w', wikiPath: '', lowercasePaths: true },
        '/w/API/x.md'
      )
    ).toBe('_api/x');
  });
  it('maps a mixed-case remote path to a lowercase file under a mixed-case prefix', () => {
    expect(posix(fileForPagePath(lc, 'Services/KeyCloak/Admin/Foo'))).toBe(
      '/w/docs/admin/foo.md'
    );
    expect(posix(fileForPagePath(lc, 'Services/KeyCloak'))).toBe(
      '/w/docs/index.md'
    );
  });
});

describe('landing pages (index.md / home.md)', () => {
  const c = (files: string[] = []) => ({
    root: '/w/docs',
    wikiPath: '',
    lowercasePaths: true,
    exists: (p: string) => files.includes(p.replace(/\\/g, '/')),
  });
  it('maps nested index.md and home.md to the folder', () => {
    expect(pagePathForFile(c(), '/w/docs/services/vpn/index.md')).toBe(
      'services/vpn'
    );
    expect(pagePathForFile(c(), '/w/docs/services/vpn/home.md')).toBe(
      'services/vpn'
    );
  });
  it('home beats index when both exist; index keeps its own page', () => {
    const x = c(['/w/docs/services/vpn/home.md']);
    expect(pagePathForFile(x, '/w/docs/services/vpn/index.md')).toBe(
      'services/vpn/index'
    );
    expect(pagePathForFile(x, '/w/docs/services/vpn/home.md')).toBe(
      'services/vpn'
    );
  });
  it('root landing files stay index/home without a wikiPath', () => {
    expect(pagePathForFile(c(), '/w/docs/index.md')).toBe('index');
    expect(pagePathForFile(c(), '/w/docs/home.md')).toBe('home');
  });
  it('fileForPagePath prefers home, then index, then folder, then flat', () => {
    expect(
      posix(
        fileForPagePath(
          c(['/w/docs/a/b/home.md', '/w/docs/a/b/index.md']),
          'a/b'
        )
      )
    ).toBe('/w/docs/a/b/home.md');
    expect(posix(fileForPagePath(c(['/w/docs/a/b/index.md']), 'a/b'))).toBe(
      '/w/docs/a/b/index.md'
    );
    expect(posix(fileForPagePath(c(['/w/docs/a/b']), 'a/b'))).toBe(
      '/w/docs/a/b/index.md'
    );
    expect(posix(fileForPagePath(c(), 'a/b'))).toBe('/w/docs/a/b.md');
  });
});

describe('strictPaths (Wiki.js 3.x)', () => {
  const strict = { root: '/w/docs', wikiPath: '', strictPaths: true };

  // Pairs probed against a live 3.11 server (what it returned for each path).
  it.each([
    ['ZzProbe/Mixed_Case-Under_score', 'zzprobe/mixed-case-under-score'],
    ['zzprobe/a b/Ünï_Çafé', 'zzprobe/a-b/ünï-çafé'],
    ['zzprobe/UPPER9/x--y_-z', 'zzprobe/upper9/x-y-z'],
    ['zzprobe/-lead-/trail_', 'zzprobe/lead/trail'],
  ])('slugifies %s like the server -> %s', (raw, want) => {
    expect(sanitizeWikiPath(raw, true)).toBe(want);
  });
  it('leaves 2.x output alone when not strict', () => {
    expect(sanitizeWikiPath('a+b/(c)')).toBe('a+b/(c)');
  });
  it('is idempotent', () => {
    const once = sanitizeWikiPath('A+b/c d_e', true);
    expect(sanitizeWikiPath(once, true)).toBe(once);
  });
  it('applies to page paths derived from files, wikiPath included', () => {
    expect(pagePathForFile(strict, '/w/docs/Q&A (old)/NOTES_1.md')).toBe(
      'q-a-old/notes-1'
    );
    expect(
      pagePathForFile({ ...strict, wikiPath: 'Prism_X' }, '/w/docs/A_b.md')
    ).toBe('prism-x/a-b');
  });
  it('slugs asset folders the same way (always lowercase)', () => {
    expect(slugifyFolderSegment('My+Images_2', { strict: true })).toBe(
      'my-images-2'
    );
    expect(slugifyFolderSegment('My+Images')).toBe('my+images');
  });
  it('asset dir equals the page folder path', () => {
    expect(assetDirForFile(strict, '/w/docs/Net (v2)/img_x/a.png')).toBe(
      'net-v2/img-x'
    );
  });
});

describe('serverAssetName on 3.x', () => {
  it.each([
    ['My File_Name (1).PNG', 'my-file-name-1.png'],
    ['Ünï_Çafé.Pdf', 'ünï-çafé.pdf'],
    ['omi_schema.sql', 'omi-schema.sql'],
    ['noext_File', 'noext-file'],
  ])('%s -> %s (as probed on 3.11)', (name, want) => {
    expect(serverAssetName(name, true)).toBe(want);
  });
  it('keeps the 2.x rule by default', () => {
    expect(serverAssetName('FLEX Thesis.pdf')).toBe('flex_thesis.pdf');
  });
});

describe('fileForPagePath on 3.x reuses existing local case', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wjs-'));
  fs.mkdirSync(path.join(tmp, 'Prism_Apps', 'ControlR', 'docs'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(tmp, 'Prism_Apps', 'ControlR', 'docs', 'NOTES_1.md'),
    'x'
  );
  const strict = { root: tmp, wikiPath: '', strictPaths: true };

  it('maps onto an existing mixed-case file', () => {
    expect(fileForPagePath(strict, 'prism-apps/controlr/docs/notes-1')).toBe(
      path.join(tmp, 'Prism_Apps', 'ControlR', 'docs', 'NOTES_1.md')
    );
  });
  it('puts a new page in the existing mixed-case folder', () => {
    expect(fileForPagePath(strict, 'prism-apps/controlr/docs/fresh-page')).toBe(
      path.join(tmp, 'Prism_Apps', 'ControlR', 'docs', 'fresh-page.md')
    );
  });
  it('uses the slug as given where nothing exists', () => {
    expect(fileForPagePath(strict, 'other/thing')).toBe(
      path.join(tmp, 'other', 'thing.md')
    );
  });
});
