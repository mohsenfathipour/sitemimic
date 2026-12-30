import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from 'cheerio';
import { validate } from '../src/config.ts';
import { needsJavaScript } from '../src/fetcher.ts';
import { fingerprint, groupLayouts, nameLayouts, similarity } from '../src/layout.ts';
import { rewriteSrcset } from '../src/template.ts';
import { checkPattern, inScope, pageFilter, pageKey, sectionOf, siteDir, startUrls } from '../src/url.ts';

test('start URLs default to https, then http, and reject other schemes', () => {
  assert.deepEqual(startUrls('example.com'), ['https://example.com/', 'http://example.com/']);
  assert.deepEqual(startUrls('localhost:3000'), ['http://localhost:3000/']);
  assert.throws(() => startUrls('file:///etc/passwd'), /Only http/);
  assert.throws(() => startUrls('https://u:p@example.com'), /--login/);
});

test('page identity ignores www, trailing slash, fragment and tracking parameters', () => {
  assert.equal(pageKey('https://www.a.com/x/?utm_source=z#top'), pageKey('http://a.com/x'));
  assert.notEqual(pageKey('https://a.com/x?id=1'), pageKey('https://a.com/x?id=2'));
});

test('dated URLs share a section', () => {
  assert.equal(sectionOf('https://a.com/2024/01/x'), sectionOf('https://a.com/2025/12/y'));
});

test('a start address inside a folder limits the clone to that folder', () => {
  const check = (url: string, site: string, wholeSite = false, subdomains = false) =>
    inScope(new URL(url), new URL(site), { wholeSite, subdomains });
  const docs = 'https://a.com/docs/v1/';
  assert.equal(check('https://www.a.com/docs/v1/x.html', docs), true);
  assert.equal(check('https://a.com/docs/v1', docs), true);
  assert.equal(check('https://a.com/docs/v10/x', docs), false);
  assert.equal(check('https://a.com/blog/', docs), false);
  assert.equal(check('https://a.com/blog/', docs, true), true);
  assert.equal(check('https://a.com/docs/v1/b', 'https://a.com/docs/v1/index.html'), true);
  assert.equal(check('https://a.com/blog/', 'https://a.com/about'), true);
  assert.equal(check('https://b.a.com/x', docs), false);
  assert.equal(check('https://b.a.com/x', docs, false, true), true);
});

test('index files count as their folder', () => {
  assert.equal(pageKey('https://a.com/x/index.html'), pageKey('https://a.com/x/'));
  assert.equal(sectionOf('https://a.com/shop/one/index.html'), sectionOf('https://a.com/shop/two/index.html'));
});

test('templates are named after their section, not a page number', () => {
  const layout = (...urls: string[]) => {
    const members = urls.map((u) => ({ url: `https://a.com${u}`, kind: 'other' as const }));
    return { representative: members[0]!, members };
  };
  assert.deepEqual(
    nameLayouts([
      layout('/'),
      layout('/blog/2024/a', '/blog/2025/b'),
      layout('/js/page/2'),
      layout('/page/2'),
      layout('/shop/cat/x', '/shop/cat/y'),
      layout('/a', '/b'),
    ]),
    ['home', 'blog-post', 'js-page', 'page', 'cat-detail', 'page-2'],
  );
});

test('srcset keeps commas inside URLs', async () => {
  const seen: string[] = [];
  const out = await rewriteSrcset('/w_1,h_2/a.jpg 1x, /b.jpg 2x', async (u) => `L${seen.push(u)}`);
  assert.deepEqual(seen, ['/w_1,h_2/a.jpg', '/b.jpg']);
  assert.equal(out, 'L1 1x, L2 2x');
});

test('empty app shells need a browser; content pages do not', () => {
  assert.equal(needsJavaScript(load('<div id="root"></div><script src="a.js"></script>')), true);
  assert.equal(needsJavaScript(load(`<div id="root">${'Real words here. '.repeat(10)}</div><script src="a.js"></script>`)), false);
  assert.equal(needsJavaScript(load('<p>Hi</p>')), false);
});

test('list length does not change a layout', () => {
  const page = (n: number) => fingerprint(load(`<main class="grid">${'<div class="card"><h2 class="t">x</h2></div>'.repeat(n)}</main>`));
  assert.equal(similarity(page(3), page(30)), 1);
});

test('config rejects unknown keys and out-of-range values', () => {
  assert.throws(() => validate({ nope: 1 }), /Unknown/);
  assert.throws(() => validate({ maxPages: -1 }), /maxPages/);
  assert.deepEqual(validate({ maxPages: 0 }), { maxPages: 0 }, '0 means no limit');
  assert.throws(() => validate({ save: 'all' }), /save/);
  assert.throws(() => validate({ maxPages: '5' }), /maxPages/);
  assert.deepEqual(validate({ maxPages: 5 }), { maxPages: 5 });
});

test('a lone page joins its siblings when it is only missing a block', () => {
  const page = (url: string, classes: string) => ({
    url: `https://a.com${url}`,
    fingerprint: new Map([...classes].map((c) => [c, 1] as const)),
  });
  const pages = [
    page('/', 'z'),
    page('/shop/a', 'abcdefghij'),
    page('/shop/b', 'abcdefghij'),
    page('/shop/c', 'abcdef'),
    page('/team/d', 'efghij'),
  ];
  const groups = groupLayouts(pages, 0.65).map((l) => l.members.map((m) => new URL(m.url).pathname));
  assert.deepEqual(groups, [['/'], ['/shop/a', '/shop/b', '/shop/c'], ['/team/d']]);
});

test('include and exclude patterns decide which pages are visited', () => {
  const filter = pageFilter({ include: ['/blog/*', 'shop.a.com/*'], exclude: ['*/tag/*', '/blog/*?print=*'] });
  const check = (url: string) => filter(new URL(url));
  assert.equal(check('https://www.a.com/blog/x'), true);
  assert.equal(check('https://a.com/blog'), true, 'the folder itself matches');
  assert.equal(check('https://a.com/blogs'), false);
  assert.equal(check('https://a.com/about'), false);
  assert.equal(check('https://shop.a.com/x'), true);
  assert.equal(check('https://a.com/blog/tag/x'), false, 'exclude wins');
  assert.equal(check('https://a.com/blog/x?print=1'), false);
  assert.equal(pageFilter({ include: [], exclude: ['/a.b'] })(new URL('https://a.com/axb')), true, 'dots are literal');
});

test('project names make safe folder names', () => {
  const site = new URL('https://www.example.com:8080/');
  assert.equal(siteDir(site), 'example.com_8080');
  assert.equal(siteDir(site, 'Client Redesign (v2)'), 'client-redesign-v2');
  assert.equal(siteDir(site, 'پروژه من'), 'پروژه-من');
  assert.equal(siteDir(site, '../../etc/passwd'), 'etc-passwd');
  assert.equal(siteDir(site, '.hidden'), 'hidden');
  for (const name of ['../', '...', '!!', 'a\nb', 'x'.repeat(81)]) assert.throws(() => validate({ name }), /project name/, name);
});

test('patterns that could never match are refused', () => {
  assert.throws(() => checkPattern('forum/*'), /start with "\/"/);
  for (const ok of ['/forum/*', '*.php', 'a.com/x', 'https://a.com/x', 'localhost:3000/x']) checkPattern(ok);
  assert.throws(() => validate({ exclude: ['forum/*'] }), /start with/);
  assert.throws(() => validate({ skipTypes: ['css'] }), /can contain/);
  assert.throws(() => validate({ include: '/x' }), /list/);
});
