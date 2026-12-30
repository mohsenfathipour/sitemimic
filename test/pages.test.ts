import assert from 'node:assert/strict';
import { access, appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { load } from 'cheerio';
import { chromium } from 'playwright';
import { DEFAULTS, type Options } from '../src/config.ts';
import { mimic } from '../src/engine.ts';
import { OFFLINE } from '../src/fetcher.ts';
import { PageFiles } from '../src/paths.ts';
import { getUnfinished, listUnfinished } from '../src/store.ts';
import { TrapGuard } from '../src/traps.ts';
import { canonical, pageKey } from '../src/url.ts';

let server: Server;
let origin: string;
let name: string;
let out: string;
let requests: string[] = [];
let isDown = false;

const html = (title: string, body: string) =>
  `<!doctype html><title>${title}</title><link rel="stylesheet" href="/css/site.css"><body><nav><a href="/">Home</a><a href="/blog/">Blog</a></nav>
  <h1>${title}</h1><p>Some words about ${title} that are long enough to tell this page from the others.</p><img src="/img/logo.png">${body}</body>`;
const word = (n: number) => [...String(n)].map((d) => 'abcdefghij'[Number(d)]).join('');

function pageFor(url: URL): string | null {
  const p = url.pathname;
  const post = /^\/blog\/post-(\d+)$/.exec(p);
  if (p === '/') {
    return html(
      'Welcome',
      `<a href="/about">About</a><a href="/old">Old</a><a href="/shop?sort=price&color=red">Shop</a><a href="/calendar/2026-01">Dates</a><a href="/loop/a/">Loop</a>
      <a href="/files/guide.pdf#page=2">Guide</a><a href="/copy?ref=1">Copy</a><a href="/gone">Gone</a><a href="https://other.test/">Out</a><iframe src="/widget"></iframe>`,
    );
  }
  if (p === '/about') return html('About', '<a href="/blog/post-1?utm_source=x&PHPSESSID=9#top">First</a>');
  if (p === '/copy') return html('About', '<a href="/copy?ref=2">First</a>');
  if (p === '/modules/')
    return html('Modules', '<script type="module" src="/app/main-a1.js"></script><script type="module">import "../app/map-a1.js"</script>');
  if (p === '/names/') return html('Names', '<i></i><i></i><script src="/app/names-a1.js"></script>');
  if (p === '/disk/' || p === '/disk/deep/page')
    return html(
      `Disk ${p.length > 6 ? 'deep' : 'top'}`,
      `<script type="module" src="/app/first-a1.js"></script><!-- kept --><script type="module" async src="/app/second-a1.js"></script>
      <script defer src="/app/plain-a1.js"></script><a href="/disk/deep/page">Deep</a>`,
    );
  if (p === '/disk/inline')
    return html('Inline', '<script type="module">import{state}from"../app/state-a1.js";document.body.dataset.done=state.length</script>');
  if (p === '/widget') return html('Widget', '');
  if (p === '/blog/') return html('Blog', Array.from({ length: 12 }, (_, i) => `<a href="post-${i}">${word(i)}</a>`).join(''));
  if (post && Number(post[1]) < 12)
    return html(`Post ${word(Number(post[1]))}`, `<a href="../about">About</a><div style="background:url('/img/bg.png')"></div>`);
  if (p === '/shop') {
    const q = url.search;
    const links = ['red', 'blue', 'green'].flatMap((c) =>
      ['s', 'm', 'l'].map((s) => `<a href="/shop?color=${c}&size=${s}&n=${q.length}&sort=${word(q.length)}x">f</a>`),
    );
    return html(`Shop ${word(q.length)} ${q.replace(/[^a-z]/g, ' ')}`, links.join(''));
  }
  const month = /^\/calendar\/(\d+)-(\d+)$/.exec(p);
  if (month) {
    const next = Number(month[2]) === 12 ? `${Number(month[1]) + 1}-01` : `${month[1]}-${String(Number(month[2]) + 1).padStart(2, '0')}`;
    return html(`Events ${month[1]}-${month[2]}`, `<a href="/calendar/${next}">Next</a>`);
  }
  // A broken relative link that nests for ever, with new words on each level.
  if (p.startsWith('/loop/')) return html(`Loop ${word(p.length)}`, '<a href="a/">Deeper</a>');
  return null;
}

const MODULES: Record<string, string> = {
  '/app/main-a1.js': `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./map-a1.js","../css/site.css"])))=>i.map(i=>d[i]);
import{a as b}from"./shared-a1.js";import"vue";export*from"/app/shared-a1.js";const x=()=>import("./lazy-a1.js"),y=()=>import(\`./lazy-a1.js\`),z=x=>import("./"+x);
const w=new URL("worker-a1.js",import.meta.url),s="./not-a-file.js";`,
  '/app/shared-a1.js': 'import"./main-a1.js";export const a=1;',
  '/app/lazy-a1.js': 'import{a}from"./shared-a1.js";export default a;',
  '/app/map-a1.js': 'export const map=1;',
  '/app/worker-a1.js': 'postMessage(1)',
  '/app/first-a1.js': 'import{state}from"./state-a1.js";state.push("first");',
  '/app/second-a1.js': `const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./later-a1.js"])))=>i.map(i=>d[i]);
import{state}from"./state-a1.js";state.push("second");import("./later-a1.js").then(m=>m.default(new URL("/img/logo.png",import.meta.url).href));`,
  '/app/state-a1.js': 'export const state=window.state=[];',
  '/app/later-a1.js': 'import{state}from"./state-a1.js";export default u=>{state.push("later");document.body.dataset.done=u}',
  '/app/names-a1.js': `const n=["one","two"];document.querySelectorAll("i").forEach((e,i)=>{const m=new Image();m.src="../img/made/"+n[i]+".png";e.append(m)});
const l=document.createElement("link");l.rel="stylesheet";l.href="themes/"+n[0]+".css";document.head.append(l);
new Image().src="../img/made/gone.png";new Image().src="../img/lo"+"go.png";fetch("../about").catch(()=>{});fetch("../../../../etc/x.json").catch(()=>{});
fetch("../img/post.png",{method:"POST"}).catch(()=>{});`,
  '/app/plain-a1.js': 'window.state.push("plain")',
};

const options = (o: Partial<Options> = {}): Options => ({
  ...DEFAULTS,
  save: 'pages',
  maxPages: 0,
  delay: 0,
  thumbnails: false,
  render: 'http',
  out,
  ...o,
});
const inFolder = async (folder: string) => ({ out: path.join(out, folder), dir: path.join(out, folder, name) });

/** Every local reference in every HTML and CSS file must lead to a file. */
async function brokenLinks(dir: string): Promise<string[]> {
  const broken: string[] = [];
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const e of entries.filter((e) => e.isFile() && /\.(html|css)$/.test(e.name))) {
    const file = path.join(e.parentPath, e.name);
    const text = await readFile(file, 'utf8');
    const refs = [...text.replaceAll('&quot;', '"').matchAll(/url\("?([^")]+)"?\)/g)].map((m) => m[1]!);
    if (e.name.endsWith('.html')) {
      const $ = load(text);
      $('iframe[src^="http"]').remove(); // frames that were not saved stay live
      $('[href], [src]').each((_, el) => void refs.push($(el).attr('href') ?? $(el).attr('src')!));
    }
    for (const ref of refs) {
      if (/^(#|data:|https:\/\/other\.test)/.test(ref)) continue;
      const target = path.resolve(e.parentPath, decodeURIComponent(ref.split('#')[0]!));
      await access(target).catch(() => broken.push(`${path.relative(dir, file)} -> ${ref}`));
    }
  }
  return broken;
}

before(async () => {
  out = await mkdtemp(path.join(tmpdir(), 'mimic-pages-'));
  server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    requests.push(req.url!);
    if (isDown) return void req.socket.destroy();
    const send = (type: string, body: string) => void res.writeHead(200, { 'content-type': type }).end(body);
    if (url.pathname === '/old') return void res.writeHead(301, { location: '/about' }).end();
    if (url.pathname === '/css/site.css') return send('text/css', '@font-face{src:url(../fonts/f.woff2)} .x{background:url(/img/bg.png)}');
    if (url.pathname === '/img/made/gone.png') return void res.writeHead(404).end();
    if (url.pathname === '/names/themes/one.css') return send('text/css', '.t{background:url(../../img/theme.png)}');
    if (url.pathname.startsWith('/img/')) return send('image/png', url.pathname);
    if (url.pathname === '/fonts/f.woff2') return send('font/woff2', 'font');
    if (MODULES[url.pathname]) return send('text/javascript', MODULES[url.pathname]!);
    if (url.pathname === '/files/guide.pdf') return send('application/pdf', 'pdf');
    const page = pageFor(url);
    // Late, so that the original is always the first of the two.
    if (url.pathname === '/copy') return void setTimeout(() => send('text/html', page!), 60);
    if (page) return send('text/html', page);
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  name = new URL(origin).host.replace(':', '_');
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(out, { recursive: true, force: true });
});

test('saves every page at its own path with working local links, and gets out of endless ones', async () => {
  const to = await inFolder('all');
  requests = [];
  const { dir, manifest } = await mimic(origin, options({ out: to.out }), false);
  const files = manifest.templates.map((t) => t.file);
  for (const file of [
    'index.html',
    'about/index.html',
    'blog/index.html',
    'blog/post-0/index.html',
    'blog/post-11/index.html',
    'widget/index.html',
  ]) {
    assert.ok(files.includes(file), `${file} in ${files.slice(0, 40)}`);
  }
  assert.deepEqual(await brokenLinks(dir), []);

  const $ = load(await readFile(path.join(dir, 'index.html'), 'utf8'));
  const href = (text: string, page = $) => page(`a:contains("${text}")`).last().attr('href');
  assert.equal(href('About'), 'about/index.html');
  assert.equal(href('Old'), 'about/index.html', 'a redirect leads to the page it ends at');
  assert.equal(href('Copy'), 'about/index.html', 'a copy leads to the original');
  assert.match(href('Guide')!, /^assets\/other\/guide\.pdf#page=2$/);
  assert.equal(href('Gone'), '#');
  assert.equal($('iframe').attr('src'), 'widget/index.html');
  const about = load(await readFile(path.join(dir, 'about/index.html'), 'utf8'));
  assert.equal(href('First', about), '../blog/post-1/index.html#top');
  assert.equal(about('img').attr('src'), '../assets/img/logo.png');

  // Pages share their files, and each is fetched once.
  for (const file of ['/css/site.css', '/img/logo.png', '/img/bg.png', '/fonts/f.woff2']) {
    assert.equal(requests.filter((r) => r === file).length, 1, file);
  }
  assert.ok(manifest.stats.pages < 120, `${manifest.stats.pages} pages`);
  assert.ok(manifest.stats.duplicates! >= 1);
  const rules = manifest.traps!.map((t) => t.rule).join('\n');
  assert.match(rules, /shop/);
  assert.match(rules, /calendar/);
  assert.match(rules, /repeat/);
  assert.equal(manifest.stats.stopped, undefined);
  assert.deepEqual(await listUnfinished(to.out), [], 'nothing is left behind by a complete run');
});

test('stops at the limit, says what is left, and continues without fetching anything twice', async () => {
  const to = await inFolder('limit');
  // Without /old: finding out where it redirects to means opening /about again.
  const rules = { out: to.out, exclude: ['/shop*', '/calendar/*', '/loop/*', '/old'] };
  const logs: string[] = [];
  const first = await mimic(origin, options({ ...rules, maxPages: 5 }), false, { log: (m) => logs.push(m) });
  assert.equal(first.manifest.stats.pages, 5);
  assert.equal(first.manifest.stats.stopped, 'pages');
  assert.ok(first.manifest.stats.unvisited! > 0);
  assert.match(logs.join('\n'), new RegExp(`page limit of 5\\. ${first.manifest.stats.unvisited} found page`));
  assert.deepEqual(await brokenLinks(first.dir), []);

  const before = requests.length;
  await assert.rejects(mimic(origin, options(rules), false, {}, undefined, true), /--force/, 'the finished clone is not replaced silently');
  requests = [];
  const { dir, manifest } = await mimic(origin, options(rules), true, {}, undefined, true);
  assert.ok(before > 0);
  for (const page of first.manifest.templates) assert.ok(!requests.includes(new URL(page.source).pathname), `${page.source} again`);
  assert.ok(!requests.includes('/img/logo.png'));
  assert.equal(manifest.stats.pages, 16);
  assert.equal(manifest.stats.stopped, undefined);
  assert.deepEqual(await brokenLinks(dir), []);
  await access(path.join(dir, 'assets/img/logo.png'));
  assert.deepEqual(await listUnfinished(to.out), []);
});

test('a cancelled or killed run can be resumed, and is not lost by accident', async () => {
  const to = await inFolder('cancel');
  const rules = options({ out: to.out, exclude: ['/shop*', '/calendar/*', '/loop/*'], delay: 5 });
  const abort = new AbortController();
  await assert.rejects(
    mimic(origin, rules, false, { signal: abort.signal, progress: (p) => p.pages >= 6 && abort.abort(new Error('Cancelled')) }),
    /Cancelled/,
  );
  const stopped = await getUnfinished(to.out, name);
  assert.ok(stopped!.pages >= 6 && stopped!.left! > 0, JSON.stringify(stopped));
  await assert.rejects(mimic(origin, rules, false), /--resume/);
  await assert.rejects(mimic(`${origin}/blog/`, rules, false, {}, undefined, true), /started at/);

  // Starting over must not cost the saved pages while the site cannot be reached.
  isDown = true;
  await assert.rejects(mimic(origin, { ...rules, retries: 0 }, true), /Could not open/);
  isDown = false;
  assert.equal((await getUnfinished(to.out, name))!.pages, stopped!.pages);

  // As left by a crash: no summary, and a line that was cut off.
  const work = path.join(to.out, `.partial-${name}`);
  const { pages: _, left: __, stoppedAt: ___, name: ____, ...info } = stopped!;
  await writeFile(path.join(work, 'run.json'), JSON.stringify(info));
  await appendFile(path.join(work, 'pages.jsonl'), '{"id":99,"url":"http');
  assert.equal((await getUnfinished(to.out, name))!.pages, stopped!.pages);

  requests = [];
  const { dir, manifest } = await mimic(origin, rules, false, {}, undefined, true);
  assert.equal(manifest.stats.pages, 16, manifest.templates.map((t) => t.source).join(' '));
  assert.ok(!requests.includes('/'), 'the start page is not fetched again');
  assert.deepEqual(await brokenLinks(dir), []);
  assert.deepEqual(
    (await readdir(to.out)).filter((n) => n.startsWith('.')),
    [],
  );
});

test('a stop while files are being saved can be resumed too', async () => {
  const to = await inFolder('files');
  const rules = options({ out: to.out, exclude: ['/shop*', '/calendar/*', '/loop/*'] });
  const abort = new AbortController();
  const progress = (p: { phase: string; assets: number }) => p.phase === 'building' && p.assets >= 2 && abort.abort(new Error('Cancelled'));
  await assert.rejects(mimic(origin, rules, false, { signal: abort.signal, progress }), /Cancelled/);
  const { dir, manifest } = await mimic(origin, rules, false, {}, undefined, true);
  assert.deepEqual(await brokenLinks(dir), []);
  assert.deepEqual(manifest.failedAssets, []);
  await access(path.join(dir, 'assets/fonts/f.woff2'));
});

test('named projects of one site live side by side', async () => {
  const to = await inFolder('names');
  const rules = options({ out: to.out, exclude: ['/shop*', '/calendar/*', '/loop/*'], maxPages: 3 });
  const plain = await mimic(origin, rules, false);
  const named = await mimic(origin, { ...rules, name: 'طرح New Look' }, false);
  assert.equal(path.basename(plain.dir), name);
  assert.equal(path.basename(named.dir), 'طرح-new-look');
  assert.equal((await listUnfinished(to.out)).length, 2, 'each can be resumed on its own');
  const more = await mimic(origin, { ...rules, name: 'طرح New Look', maxPages: 0 }, true, {}, undefined, true);
  assert.equal(more.manifest.stats.pages, 16);
  assert.deepEqual(
    (await listUnfinished(to.out)).map((u) => u.name),
    [name],
  );
});

test('a resumed run asks again for access it never saved', async () => {
  const to = await inFolder('login');
  const rules = options({ out: to.out, maxPages: 2 });
  const secret = { username: 'me', password: 'pa55-word', cookies: '', headers: [], proxyUsername: '', proxyPassword: '' };
  await mimic(origin, rules, false, {}, secret);
  const work = path.join(to.out, `.partial-${name}`);
  for (const file of ['run.json', 'pages.jsonl']) assert.doesNotMatch(await readFile(path.join(work, file), 'utf8'), /pa55/);
  await assert.rejects(mimic(origin, rules, true, {}, undefined, true), /used: login/);
});

test('templates mode reports what it left out and keeps nothing to resume', async () => {
  const to = await inFolder('templates');
  const { manifest } = await mimic(origin, options({ out: to.out, save: 'templates', maxPages: 4 }), false);
  assert.equal(manifest.stats.stopped, 'pages');
  assert.ok(manifest.stats.unvisited! > 0);
  assert.deepEqual(
    (await readdir(to.out)).filter((n) => n.startsWith('.')),
    [],
  );
  await assert.rejects(mimic(origin, options({ out: to.out, save: 'templates' }), true, {}, undefined, true), /--save pages/);
  const shallow = await mimic(origin, options({ out: to.out, save: 'templates', maxPages: 200, maxDepth: 1 }), true);
  assert.ok(shallow.manifest.stats.tooDeep! > 0);
});

test('scripts bring the scripts they load later', async () => {
  const { out } = await inFolder('modules');
  const { dir, manifest } = await mimic(`${origin}/modules/`, options({ out, name: 'modules' }), false);
  assert.deepEqual(manifest.failedAssets, []);
  assert.deepEqual((await readdir(path.join(dir, 'assets/js'))).sort(), [
    'lazy-a1.js',
    'main-a1.js',
    'map-a1.js',
    'shared-a1.js',
    'worker-a1.js',
  ]);
  const main = await readFile(path.join(dir, 'assets/js/main-a1.js'), 'utf8');
  assert.match(main, /m\.f=\["\.\/map-a1\.js","\.\.\/css\/site\.css"\]/);
  assert.match(main, /from"\.\/shared-a1\.js";import"vue";export\*from"\.\/shared-a1\.js"/);
  assert.match(main, /import\("\.\/lazy-a1\.js"\).*import\(`\.\/lazy-a1\.js`\).*import\("\.\/"\+x\)/);
  assert.match(main, /new URL\("\.\/worker-a1\.js",import\.meta\.url\),s="\.\/not-a-file\.js"/);
  const pages = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith('.html'));
  const $ = load(await readFile(path.join(dir, pages[0]!), 'utf8'));
  const [inline] = /"[^"]+map-a1\.js"/.exec($('script:not([src])').text()) ?? [];
  assert.equal(path.join(dir, path.dirname(pages[0]!), inline!.slice(1, -1)), path.join(dir, 'assets/js/map-a1.js'));
});

test('pages work when opened from the folder', async () => {
  const { out } = await inFolder('disk');
  const { dir, manifest } = await mimic(`${origin}/disk/`, options({ out, name: 'disk', alsoVisit: ['/disk/inline'] }), false);
  assert.equal(manifest.stats.pages, 3);
  const bundles = (await readdir(path.join(dir, 'assets/js'))).filter((f) => f.includes('.bundle-'));
  assert.equal(bundles.length, 2, 'pages with the same scripts share a file');
  const browser = await chromium.launch();
  try {
    for (const { file } of manifest.templates) {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('console', (m) => void (m.type() === 'error' && errors.push(m.text())));
      await page.goto(pathToFileURL(path.join(dir, file)).href);
      await page.waitForSelector('[data-done]');
      assert.deepEqual(errors, []);
      if (file.includes('inline')) continue;
      assert.deepEqual(await page.evaluate('state'), ['first', 'second', 'plain', 'later']);
      assert.equal(await page.getAttribute('body', 'data-done'), pathToFileURL(path.join(dir, 'assets/img/logo.png')).href);
      assert.match(await readFile(path.join(dir, file), 'utf8'), /<!-- kept -->/);
    }
  } finally {
    await browser.close();
  }
});

test('running scripts finds the files they name', async () => {
  const { out } = await inFolder('names');
  for (const save of ['pages', 'templates'] as const) {
    requests = [];
    const settings = options({ out, save, name: save, runScripts: true });
    const { dir, manifest } = await mimic(`${origin}/names/`, settings, false);
    const page = path.dirname(path.join(dir, manifest.templates[0]!.file));
    if (save === 'templates') {
      // The page sits at the top, so "../" leads out of the clone and is left alone.
      await assert.rejects(access(path.join(page, '../img/made/one.png')));
    } else {
      for (const file of ['one', 'two']) await access(path.join(page, `../img/made/${file}.png`));
      await access(path.join(page, '../img/logo.png'));
      assert.equal(requests.filter((r) => r === '/img/logo.png').length, 1, 'a file that was already saved is copied');
    }
    const css = await readFile(path.join(page, 'themes/one.css'), 'utf8');
    await access(path.join(page, 'themes', /url\("([^"]+)"\)/.exec(css)![1]!));
    assert.deepEqual(manifest.failedAssets, []);
    assert.ok(!requests.includes('/about') && !requests.some((r) => r.includes('x.json') || r.includes('post.png')));
  }
  const { manifest } = await mimic(`${origin}/names/`, options({ out, name: 'off' }), false);
  await assert.rejects(access(path.join(out, 'off', 'names/themes/one.css')));
  assert.equal(manifest.options.runScripts, false);
});

test('waits for a lost connection, and tries dropped pages again at the end', async (t) => {
  const { out } = await inFolder('offline');
  const real = globalThis.fetch;
  const { poll, limit } = OFFLINE;
  t.after(() => {
    globalThis.fetch = real;
    Object.assign(OFFLINE, { poll, limit });
  });
  OFFLINE.poll = 5;
  let lost = 0;
  let dropped = 0;
  const fail = (code: string) => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code } }));
  globalThis.fetch = (url, init) => {
    if (String(url).endsWith('/blog/post-3') && lost++ < 20) return fail('ENOTFOUND');
    if (String(url).endsWith('/blog/post-5') && dropped++ < 1) return fail('ECONNRESET');
    if (String(url).endsWith('/blog/post-7')) return fail('ECONNRESET');
    return real(url, init);
  };
  const logs: string[] = [];
  const settings = options({ out, retries: 0, concurrency: 1 });
  const { manifest } = await mimic(`${origin}/blog/`, settings, false, { log: (m) => void logs.push(m) });
  assert.equal(manifest.stats.pages, 12); // the list and all posts but one
  assert.deepEqual(manifest.failedPages, [{ url: `${origin}/blog/post-7`, error: 'ECONNRESET' }]);
  assert.equal(logs.filter((m) => m.startsWith('The connection')).length, 2);

  // After the limit it gives up, and so does an address that never worked.
  lost = -Infinity;
  OFFLINE.limit = 20;
  const second = await mimic(`${origin}/blog/`, settings, true);
  assert.ok(second.manifest.failedPages.some((p) => p.error === 'ENOTFOUND'));
  globalThis.fetch = () => fail('ENOTFOUND');
  OFFLINE.limit = limit;
  await assert.rejects(mimic(`${origin}/blog/`, settings, true), /ENOTFOUND/);
});

test('addresses that name the same page are equal', () => {
  assert.equal(pageKey('https://a.com/x?b=2&a=1'), pageKey('https://a.com/x?a=1&b=2'));
  assert.equal(pageKey('https://a.com/x?a=1&a=1&PHPSESSID=3'), pageKey('https://a.com/x?a=1'));
  assert.equal(pageKey('https://a.com/x;jsessionid=AB?'), pageKey('https://a.com/x'));
  assert.notEqual(pageKey('https://a.com/x?a=1&a=2'), pageKey('https://a.com/x?a=1'));
  assert.equal(canonical(new URL('https://a.com/x?q=a%20b')), 'https://a.com/x?q=a%20b', 'untouched when nothing has to go');
});

test('page files are safe and never collide', () => {
  const files = new PageFiles(new URL('https://a.com/'));
  const add = (p: string) => files.add(`https://a.com${p}`);
  assert.equal(add('/'), 'index.html');
  assert.equal(add('/a/b.html'), 'a/b.html');
  assert.equal(add('/a/b'), 'a/b/index.html');
  assert.equal(add('/a/b.html/c'), 'a/b.html_/c/index.html');
  assert.equal(add('/list?page=2'), 'list/index-page-2.html');
  assert.notEqual(add('/list?page-2'), 'list/index-page-2.html');
  assert.notEqual(add('/LIST/').toLowerCase(), add('/list/').toLowerCase());
  assert.equal(add('/x.php'), 'x.php/index.html');
  assert.equal(files.add('https://blog.a.com/x'), 'blog.a.com/x/index.html');
  for (const p of ['/..%2f..%2fetc/passwd', '/%2e%2e%5cwindows', '/.git/config', '/con', '/a%00b', `/${'é'.repeat(300)}`]) {
    const file = add(p);
    assert.ok(!path.posix.normalize(file).startsWith('..') && !/(^|\/)\.|\\|\0/.test(file), file);
    assert.ok(
      file.split('/').every((part) => Buffer.byteLength(part) < 255),
      file,
    );
  }
});

test('the trap guard leaves ordinary numbered pages alone', () => {
  const admitted = (urls: string[]) => {
    const guard = new TrapGuard(true);
    return urls.filter((u) => guard.admits(new URL(u, 'https://a.com'))).length;
  };
  const many = (make: (n: number) => string) => Array.from({ length: 500 }, (_, i) => make(i));
  assert.equal(admitted(many((n) => `/viewtopic.php?f=2&t=${n}`)), 500);
  assert.equal(admitted(many((n) => `/index.php?option=com_content&view=article&id=${n}`)), 500);
  assert.equal(admitted(many((n) => `/blog?page=${n}`)), 500);
  assert.equal(admitted(many((n) => `/2026/01/${n}`)), 500);
  assert.ok(admitted(many((n) => `/shop?color=${n}&size=1`)) <= 20);
  assert.ok(admitted(many((n) => `/events?date=2026-${n}`)) <= 60);
  const off = new TrapGuard(false);
  assert.ok(many((n) => `/shop?color=${n}`).every((u) => off.admits(new URL(u, 'https://a.com'))));
});
