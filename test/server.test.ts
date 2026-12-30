import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { unzipSync } from 'fflate';
import { startPanel } from '../src/server.ts';

let base: string;
let port: number;
let code: string;
const opened: string[] = [];
let cwd: string;
const start = process.cwd();
const JSON_TYPE = { 'content-type': 'application/json' };

/**
 * Finds a port whose neighbour is free too, since the preview uses the next one.
 * Stays below the ports that systems hand out, which the other tests use at the same time.
 */
async function freePorts(): Promise<number> {
  const probe = (p: number) =>
    new Promise<number>((done, fail) => {
      const s = createServer().once('error', fail);
      s.listen(p, '127.0.0.1', () => {
        const { port: found } = s.address() as { port: number };
        s.close(() => done(found));
      });
    });
  for (;;) {
    const p = 20_000 + Math.floor(Math.random() * 10_000);
    if ((await probe(p).catch(() => 0)) && (await probe(p + 1).catch(() => 0))) return p;
  }
}

/** fetch() normalises paths and hides Host, so attacks are sent raw. */
const raw = (options: { port: number; path: string; host?: string }) =>
  new Promise<number>((done, fail) => {
    request(
      { hostname: '127.0.0.1', port: options.port, path: options.path, headers: { host: options.host ?? `127.0.0.1:${options.port}` } },
      (res) => {
        res.resume();
        done(res.statusCode!);
      },
    )
      .on('error', fail)
      .end();
  });

before(async () => {
  cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'mimic-panel-')));
  process.chdir(cwd);
  const site = path.join(cwd, 'mimics', 'demo.test');
  await mkdir(path.join(site, '.thumbnails'), { recursive: true });
  await mkdir(path.join(cwd, 'mimics', 'not-a-clone'));
  await writeFile(path.join(site, 'home.html'), '<h1>Demo</h1>');
  await writeFile(path.join(site, '.thumbnails', 'home.jpg'), 'x');
  const manifest = {
    source: 'https://demo.test/',
    createdAt: '2026-01-01T00:00:00Z',
    templates: [{ file: 'home.html', title: '', source: 'https://demo.test/', pages: ['https://demo.test/'] }],
    partials: [],
    stats: { pages: 1, assets: 0, bytes: 0 },
    failedPages: [],
    failedAssets: [],
  };
  await writeFile(path.join(site, 'mimic.json'), JSON.stringify(manifest));
  port = await freePorts();
  code = path.join(cwd, 'code');
  await mkdir(code);
  await writeFile(path.join(code, 'cli.js'), 'old');
  base = await startPanel(port, code, async (dir) => void opened.push(dir));
});
after(async () => {
  process.chdir(start);
  await rm(cwd, { recursive: true, force: true });
  setImmediate(() => process.exit()); // the panel has no stop method: it runs until Ctrl+C
});

test('serves the panel and lists only real clones', async () => {
  for (const file of [
    '/',
    '/app.js',
    '/app.css',
    '/manifest.json',
    '/icons/mark.svg',
    '/icons/favicon.svg',
    '/icons/icon.svg',
    '/icons/icon-1024.png',
  ])
    assert.equal((await fetch(base + file)).status, 200);
  const state = (await (await fetch(`${base}/api/state`)).json()) as any;
  assert.deepEqual(
    state.sites.map((s: any) => s.name),
    ['demo.test'],
  );
});

test('refuses other hosts, other origins and paths outside the output folder', async () => {
  assert.equal(await raw({ port, path: '/api/state', host: 'evil.test' }), 403);
  assert.equal(await raw({ port: port + 1, path: '/..%2f..%2fetc%2fpasswd' }), 404);
  const headers = { ...JSON_TYPE, origin: `http://127.0.0.1:${port + 1}` };
  assert.equal((await fetch(`${base}/api/jobs`, { method: 'POST', headers, body: '{"url":"a.test"}' })).status, 403);
  assert.equal((await fetch(`${base}/api/sites/demo.test`, { method: 'DELETE', headers })).status, 403);
});

test('says when the program was updated while the panel runs', async () => {
  const outdated = async () => ((await (await fetch(`${base}/api/state`)).json()) as any).outdated;
  assert.equal(await outdated(), false);
  await writeFile(path.join(code, 'cli.js'), 'new');
  assert.equal(await outdated(), true);
  await writeFile(path.join(code, 'cli.js'), 'old');
  assert.equal(await outdated(), false);
});

test('validates and saves settings', async () => {
  const put = (body: unknown) => fetch(`${base}/api/config`, { method: 'PUT', headers: JSON_TYPE, body: JSON.stringify(body) });
  assert.equal((await put({ maxPages: -1 })).status, 400);
  assert.equal((await put({ maxPages: 7 })).status, 200);
  assert.equal(((await (await fetch(`${base}/api/config`)).json()) as any).config.maxPages, 7);
});

test('runs with access details without showing or saving them', async () => {
  const body = JSON.stringify({ url: 'http://127.0.0.1:9', options: { retries: 0 }, access: { username: 'me', password: 'pa55-word' } });
  const res = await fetch(`${base}/api/jobs`, { method: 'POST', headers: JSON_TYPE, body });
  assert.equal(res.status, 201);
  const job = await res.text();
  assert.deepEqual(JSON.parse(job).access, ['login']);
  const seen = job + (await (await fetch(`${base}/api/state`)).text()) + (await readFile(path.join(cwd, 'mimic.config.json'), 'utf8'));
  assert.ok(!seen.includes('pa55-word'));
  const saved = await fetch(`${base}/api/config`, { method: 'PUT', headers: JSON_TYPE, body: '{"password":"pa55-word"}' });
  assert.equal(saved.status, 400);
});

test('downloads a ZIP without internal files', async () => {
  const res = await fetch(`${base}/api/sites/demo.test/zip`);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(files).sort(), ['demo.test/home.html', 'demo.test/mimic.json']);
  assert.equal(new TextDecoder().decode(files['demo.test/home.html']), '<h1>Demo</h1>');
});

test('opens the folder of a clone, and no other', async () => {
  const open = (name: string, headers = {}) => fetch(`${base}/api/sites/${name}/open`, { method: 'POST', headers });
  assert.equal((await open('demo.test', { origin: 'http://evil.test' })).status, 403);
  assert.equal((await open('..')).status, 404);
  assert.equal((await open('not-a-clone')).status, 404);
  assert.equal((await fetch(`${base}/api/sites/demo.test/open`)).status, 404);
  assert.deepEqual(opened, []);
  assert.equal((await open('demo.test')).status, 200);
  assert.deepEqual(opened, [await realpath(path.join(cwd, 'mimics', 'demo.test'))]);
});

test('serves projects whose folder is not plain ASCII', async () => {
  const dir = path.join(cwd, 'mimics', 'پروژه');
  await mkdir(dir);
  await writeFile(path.join(dir, 'home.html'), 'x');
  await writeFile(path.join(dir, 'mimic.json'), await readFile(path.join(cwd, 'mimics', 'demo.test', 'mimic.json')));
  const url = `${base}/api/sites/${encodeURIComponent('پروژه')}`;
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(`${url}/zip`)).status, 200);
  assert.equal((await fetch(`${base}/api/sites/..%2Fmimics`)).status, 404);
  assert.equal((await fetch(`${base}/api/sites/%ff`)).status, 400);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 200);
});

test('deletes clones, and nothing else', async () => {
  const del = (name: string) => fetch(`${base}/api/sites/${name}`, { method: 'DELETE' });
  assert.equal((await del('not-a-clone')).status, 404);
  assert.equal((await del('..')).status, 404);
  await access(path.join(cwd, 'mimics', 'not-a-clone'));
  assert.equal((await del('demo.test')).status, 200);
  await assert.rejects(access(path.join(cwd, 'mimics', 'demo.test')));
});
