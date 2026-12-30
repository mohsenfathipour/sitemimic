import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { load } from 'cheerio';
import { DEFAULTS, type Options } from '../src/config.ts';
import { mimic } from '../src/engine.ts';

const shell = (
  cls: string,
  body: string,
) => `<!doctype html><!--[if IE 8]><html class="ie"><![endif]--><!--[if gt IE 8]><!--><html><!--<![endif]--><head><!-- keep --><title>${cls}</title>
<link rel="stylesheet" href="/css/main.css"><script async src="https://www.googletagmanager.com/gtag/js?id=G-1"></script>
<script>window.dataLayer=window.dataLayer||[];gtag('js',new Date())</script><script src="/app.js"></script></head>
<body class="${cls}"><header class="site-header"><nav><a href="/">Home</a><a href="/about/">About</a><a href="/blog/">Blog</a></nav></header>
${body}<footer>f</footer></body></html>`;
const post = (n: number) =>
  shell(
    'single',
    `<article class="post"><h1 class="post-title">Post ${n}</h1><div class="post-body">${'<p>Text</p>'.repeat((n % 4) + 1)}${n % 3 ? '<ul><li>x</li></ul>' : ''}</div><aside class="author-box">A</aside></article>`,
  );

const requests: string[] = [];
const files: Record<string, [type: string, body: string]> = {
  '/': [
    'text/html',
    shell(
      'home',
      `<section class="hero" style="background:url('/img/hero.png')"><h1 class="hero-title">Welcome</h1></section>
    <img src="/img/a.png" srcset="/img/a.png 1x, /img/b.png 2x"><a href="/blog/post-1?utm_source=x#c">Read</a><a href="https://other.test/">Out</a>
    <a href="/private/x">Private</a><a href="/hidden/never">Broken</a><form action="/subscribe" method="post"></form><img src="/img/missing.png">`,
    ),
  ],
  '/about/': ['text/html', shell('page', '<main class="about"><div class="team"><p class="bio">We are.</p></div></main>')],
  '/blog/': [
    'text/html',
    shell(
      'archive',
      `<main class="posts">${Array.from({ length: 40 }, (_, i) => `<div class="card"><a class="card-link" href="/blog/post-${i}">p</a></div>`).join('')}</main>`,
    ),
  ],
  '/private/x': ['text/html', shell('secret', 'secret')],
  '/robots.txt': ['text/plain', 'User-agent: *\nDisallow: /private/'],
  '/css/main.css': [
    'text/css',
    '@import "sub/extra.css";\n@font-face{src:url(../fonts/f.woff2?v=1#x)}\n/* url(/img/comment.png) */ .a{background:url(data:image/png;base64,AA==)}',
  ],
  '/css/sub/extra.css': ['text/css', '@import url("../main.css"); .b{background:url("../../img/a.png")}'],
  '/fonts/f.woff2': ['font/woff2', 'font'],
  '/img/hero.png': ['image/png', 'hero'],
  '/img/a.png': ['image/png', 'a'],
  '/img/b.png': ['image/png', 'b'],
  '/theme/v1/': [
    'text/html',
    shell('kit', `<a href="one.html">One</a><a href="gone-1.html">Gone</a><a href="list.html">List</a><a href="/about/">Outside</a>`),
  ],
  '/theme/v1/one.html': ['text/html', shell('one', '<main class="shop"><div class="deal"><p class="price">1</p></div></main>')],
  '/theme/v1/list.html': ['text/html', shell('list', '<main class="folio"><ul class="works"><li class="work">1</li></ul></main>')],
  '/app.js': ['text/javascript', 'console.log(1)'],
  '/spa': [
    'text/html',
    '<!doctype html><title>spa</title><div id="root"></div><script>document.getElementById("root").innerHTML="<h1 class=x>Rendered by script</h1>"</script>',
  ],
};

let server: Server;
let origin: string;
let out: string;
const options = (o: Partial<Options> = {}): Options => ({ ...DEFAULTS, delay: 0, thumbnails: false, out, ...o });

before(async () => {
  out = await mkdtemp(path.join(tmpdir(), 'mimic-'));
  server = createServer((req, res) => {
    const { pathname } = new URL(req.url!, 'http://x');
    requests.push(pathname);
    const n = /^\/blog\/post-(\d+)$/.exec(pathname)?.[1];
    const file = n && Number(n) < 40 ? (['text/html', post(Number(n))] as const) : files[pathname];
    if (!file) return void res.writeHead(404, { 'content-type': 'text/html' }).end('nope');
    res.writeHead(200, { 'content-type': file[0] }).end(file[1]);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await rm(out, { recursive: true, force: true });
});

test('clones a site into one template per layout', async () => {
  const { dir, manifest } = await mimic(origin, options({ maxPages: 20, render: 'http' }), false);
  assert.deepEqual(manifest.templates.map((t) => t.file).sort(), ['about.html', 'blog-list.html', 'blog-post.html', 'home.html']);
  assert.equal(manifest.stats.pages, 20);
  assert.ok(!requests.includes('/private/x'), 'robots.txt is respected');

  const $ = load(await readFile(path.join(dir, 'home.html'), 'utf8'));
  assert.equal($('a:contains("Read")').attr('href'), 'blog-post.html#c');
  assert.equal($('a:contains("About")').attr('href'), 'about.html');
  assert.equal($('a:contains("Out")').attr('href'), 'https://other.test/');
  assert.equal($('a:contains("Broken")').attr('href'), '#');
  assert.equal($('form').attr('action'), '#');
  assert.equal($('img').first().attr('srcset'), 'assets/img/a.png 1x, assets/img/b.png 2x');
  assert.match($('.hero').attr('style')!, /url\("assets\/img\/hero\.png"\)/);
  assert.equal($('script').length, 1, 'only the site script survives');
  assert.deepEqual(
    manifest.failedAssets.map((a) => new URL(a.url).pathname),
    ['/img/missing.png'],
  );

  assert.doesNotMatch($.html(), /\[(end)?if/);
  assert.match($.html(), /<!-- keep -->/);

  // The header and footer are the same everywhere, so they are also saved once.
  assert.deepEqual(
    manifest.partials.map((p) => [p.file, p.templates.length]),
    [
      ['partials/header.html', 4],
      ['partials/footer.html', 4],
    ],
  );
  assert.match(await readFile(path.join(dir, 'partials/header.html'), 'utf8'), /href="blog-list\.html"/);

  // Posts beyond the page limit still link to the post template.
  const list = load(await readFile(path.join(dir, 'blog-list.html'), 'utf8'));
  assert.ok(
    list('.card-link')
      .toArray()
      .every((a) => list(a).attr('href') === 'blog-post.html'),
  );

  // Stylesheets that import each other must not hang, and paths must resolve.
  const css = await readFile(path.join(dir, 'assets/css/main.css'), 'utf8');
  assert.match(css, /@import "extra\.css"/);
  assert.match(css, /url\("\.\.\/fonts\/f\.woff2#x"\)/);
  assert.match(css, /comment\.png/);
  assert.match(css, /url\(data:image/);
  assert.match(await readFile(path.join(dir, 'assets/css/extra.css'), 'utf8'), /url\("\.\.\/img\/a\.png"\)/);
  await access(path.join(dir, 'assets/fonts/f.woff2'));
});

test('never replaces an existing folder without permission', async () => {
  await assert.rejects(mimic(origin, options({ render: 'http' }), false), /already exists/);
  await mimic(origin, options({ render: 'http', maxPages: 2 }), true);

  const other = await mkdtemp(path.join(out, 'other-'));
  const foreign = path.join(other, new URL(origin).host.replace(':', '_'));
  await mkdir(foreign);
  await writeFile(path.join(foreign, 'mine.txt'), 'keep');
  await assert.rejects(mimic(origin, options({ out: other }), true), /not created by Site Mimic/);
  assert.deepEqual(await readdir(foreign), ['mine.txt']);
});

test('cancelling leaves nothing behind', async () => {
  const dir = path.join(out, 'cancel');
  const abort = new AbortController();
  const run = mimic(origin, options({ out: dir, render: 'http', delay: 5000 }), false, {
    signal: abort.signal,
    progress: () => abort.abort(new Error('Cancelled')),
  });
  await assert.rejects(run, /Cancelled/);
  assert.deepEqual(await readdir(dir).catch(() => []), []);
});

test('renders pages that need JavaScript in a browser', async () => {
  const { dir, manifest } = await mimic(`${origin}/spa`, options({ out: path.join(out, 'spa'), maxPages: 1, thumbnails: true }), false);
  const $ = load(await readFile(path.join(dir, 'home.html'), 'utf8'));
  assert.equal($('#root h1').text(), 'Rendered by script');
  assert.equal($('script').length, 0);
  assert.equal(manifest.templates[0]!.thumbnail, '.thumbnails/home.jpg');
  await access(path.join(dir, '.thumbnails/home.jpg'));
});

test('stays in the starting folder and does not guess between different designs', async () => {
  requests.length = 0;
  const { dir, manifest } = await mimic(`${origin}/theme/v1/`, options({ out: path.join(out, 'folder'), render: 'http' }), false);
  assert.deepEqual(manifest.templates.map((t) => t.file).sort(), ['home.html', 'list.html', 'one.html']);
  assert.ok(!requests.some((r) => r === '/about/' || r.startsWith('/blog')), 'nothing outside the folder is visited');
  const $ = load(await readFile(path.join(dir, 'home.html'), 'utf8'));
  assert.equal($('a:contains("One")').attr('href'), 'one.html');
  assert.equal($('a:contains("Gone")').attr('href'), '#');
  assert.equal($('a:contains("Gone")').attr('data-mimic-href'), `${origin}/theme/v1/gone-1.html`);
  assert.equal($('a:contains("Outside")').attr('href'), `${origin}/about/`);

  const whole = await mimic(
    `${origin}/theme/v1/`,
    options({ out: path.join(out, 'whole'), render: 'http', wholeSite: true, maxPages: 12 }),
    false,
  );
  assert.ok(whole.manifest.templates.some((t) => t.source.endsWith('/about/')));
});

test('patterns and extra pages control what is visited', async () => {
  requests.length = 0;
  const { manifest } = await mimic(
    `${origin}/theme/v1/`,
    options({ out: path.join(out, 'rules'), render: 'http', exclude: ['*/list.html'], alsoVisit: ['/about/'] }),
    false,
  );
  assert.deepEqual(manifest.templates.map((t) => t.file).sort(), ['about.html', 'home.html', 'one.html']);
  assert.ok(!requests.some((r) => r.endsWith('/list.html') || r.startsWith('/blog')));
  const elsewhere = options({ out: path.join(out, 'rules2'), render: 'http', alsoVisit: ['https://other.test/'] });
  await assert.rejects(mimic(origin, elsewhere, false), /not on/);
});

test('skipped files and size limits leave files on the live site', async () => {
  const skip = await mimic(origin, options({ out: path.join(out, 'skip'), render: 'http', maxPages: 1, skipTypes: ['images'] }), false);
  const $ = load(await readFile(path.join(skip.dir, 'home.html'), 'utf8'));
  assert.equal($('img').first().attr('src'), `${origin}/img/a.png`);
  assert.deepEqual(skip.manifest.failedAssets, []);
  assert.ok(skip.manifest.stats.skipped! > 0);
  await access(path.join(skip.dir, 'assets/fonts/f.woff2'));

  const small = await mimic(origin, options({ out: path.join(out, 'small'), render: 'http', maxPages: 1, maxTotalMb: 0.000001 }), false);
  assert.deepEqual((await readdir(path.join(small.dir, 'assets'))).sort(), ['css', 'js'], 'CSS and scripts are always saved');
});

test('a time limit stops the crawl but still builds templates', async () => {
  const run = options({ out: path.join(out, 'time'), render: 'http', delay: 150, maxMinutes: 0.01 });
  const { manifest } = await mimic(origin, run, false);
  assert.ok(manifest.stats.pages < 20, `visited ${manifest.stats.pages}`);
  assert.equal(manifest.templates[0]!.file, 'home.html');
});
