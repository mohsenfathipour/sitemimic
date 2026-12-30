import assert from 'node:assert/strict';
import { test } from 'node:test';
import { load } from 'cheerio';
import { validate } from '../src/config.ts';
import { needsJavaScript } from '../src/fetcher.ts';
import { fingerprint, nameLayouts, similarity } from '../src/layout.ts';
import { rewriteSrcset } from '../src/template.ts';
import { pageKey, sectionOf, startUrls } from '../src/url.ts';

test('start URLs default to https, then http, and reject other schemes', () => {
  assert.deepEqual(startUrls('example.com'), ['https://example.com/', 'http://example.com/']);
  assert.deepEqual(startUrls('localhost:3000'), ['http://localhost:3000/']);
  assert.throws(() => startUrls('file:///etc/passwd'), /Only http/);
  assert.throws(() => startUrls('https://u:p@example.com'), /credentials/);
});

test('page identity ignores www, trailing slash, fragment and tracking parameters', () => {
  assert.equal(pageKey('https://www.a.com/x/?utm_source=z#top'), pageKey('http://a.com/x'));
  assert.notEqual(pageKey('https://a.com/x?id=1'), pageKey('https://a.com/x?id=2'));
});

test('dated URLs share a section', () => {
  assert.equal(sectionOf('https://a.com/2024/01/x'), sectionOf('https://a.com/2025/12/y'));
});

test('index files count as their folder', () => {
  assert.equal(pageKey('https://a.com/x/index.html'), pageKey('https://a.com/x/'));
  assert.equal(sectionOf('https://a.com/shop/one/index.html'), sectionOf('https://a.com/shop/two/index.html'));
});

test('templates are named after their section, not a page number', () => {
  const layout = (...urls: string[]) => {
    const members = urls.map((u) => ({ url: `https://a.com${u}`, isArticle: false }));
    return { representative: members[0]!, members };
  };
  assert.deepEqual(
    nameLayouts([layout('/'), layout('/blog/2024/a', '/blog/2025/b'), layout('/js/page/2'), layout('/shop/cat/x', '/shop/cat/y'), layout('/a', '/b')]),
    ['home', 'blog-post', 'page', 'cat-detail', 'page-2'],
  );
});

test('srcset keeps commas inside URLs', async () => {
  const seen: string[] = [];
  const out = await rewriteSrcset('/w_1,h_2/a.jpg 1x, /b.jpg 2x', async (u) => (seen.push(u), `L${seen.length}`));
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
  assert.throws(() => validate({ maxPages: 0 }), /maxPages/);
  assert.throws(() => validate({ maxPages: '5' }), /maxPages/);
  assert.deepEqual(validate({ maxPages: 5 }), { maxPages: 5 });
});
