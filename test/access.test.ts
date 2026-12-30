import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type RequestListener, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { type Access, basic, isRisky, isTrusted, NO_ACCESS, validateAccess } from '../src/access.ts';
import { DEFAULTS, type Options, validate } from '../src/config.ts';
import { mimic } from '../src/engine.ts';

const SECRETS = ['pa55-word', 'c00kie-value', 'h3ader-value', 'pr0xy-word'];
const access: Access = {
  ...NO_ACCESS,
  username: 'preview',
  password: 'pa55-word',
  cookies: 'session=c00kie-value',
  headers: ['X-Preview: h3ader-value'],
};
const secretsIn = (text: string) =>
  [...SECRETS, basic('preview', 'pa55-word').slice(6), basic('gate', 'pr0xy-word').slice(6)].filter((s) => text.includes(s));

const servers: Server[] = [];
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let site: string;
let other: string;
let proxy: string;
let out: string;
let visited: string[] = [];
let foreign: { url: string; headers: string }[] = [];
let proxied: string[] = [];
let languages: (string | undefined)[] = [];
let busy = 0;

const allowed = ({ headers: h }: IncomingMessage) =>
  h.authorization === basic('preview', 'pa55-word') &&
  /(^|; )session=c00kie-value(;|$)/.test(h.cookie ?? '') &&
  h['x-preview'] === 'h3ader-value';
const options = (o: Partial<Options> = {}): Options => ({ ...DEFAULTS, delay: 0, thumbnails: false, render: 'http', out, ...o });

/** Every file of a clone, joined. */
async function everything(dir: string): Promise<string> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return (await Promise.all(entries.filter((e) => e.isFile()).map((e) => readFile(path.join(e.parentPath, e.name), 'latin1')))).join('\n');
}

before(async () => {
  out = await mkdtemp(path.join(tmpdir(), 'mimic-access-'));
  other = await serve((req, res) => {
    foreign.push({ url: req.url!, headers: JSON.stringify(req.rawHeaders) });
    res.writeHead(200, { 'content-type': 'image/png', 'access-control-allow-origin': '*' }).end('x');
  });
  const html = (body: string) => `<!doctype html><title>t</title><body>${body}</body>`;
  site = await serve((req, res) => {
    const url = req.url!;
    if (url.startsWith('/open/')) {
      languages.push(req.headers['accept-language']);
      if (url === '/open/busy' && busy-- > 0) return void res.writeHead(503).end();
      if (url === '/open/big.png') return void res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.alloc(200 * 1024));
      return void res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(html('<h1>Open page</h1><img src="/open/big.png"><p>Plenty of text to show here, enough.</p>'));
    }
    visited.push(url);
    if (!allowed(req)) return void res.writeHead(401, { 'www-authenticate': 'Basic' }).end();
    const pages: Record<string, string> = {
      '/': html(`<h1>Private home</h1><img src="${other}/direct.png"><img src="/moved.png"><a href="/in/">In</a><a href="/away">Away</a>
        <a href="/logout">Bye</a><a href="/shop/customer-logout/">Bye</a><a href="/x?action=delete">Del</a>`),
      '/in/': html('<main><h1>Inside</h1></main>'),
      '/app': html(`<div id="root"></div><img src="${other}/app.png"><img src="/moved.png"><script>
        fetch('/api').then((r) => r.text()).then((t) => { document.getElementById('root').innerHTML = '<h1>' + t + '</h1>'; });
        fetch('${other}/cors');</script>`),
      '/api': 'From the private API',
    };
    if (url === '/moved.png' || url === '/away') return void res.writeHead(302, { location: `${other}${url}-target` }).end();
    if (!pages[url]) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': url === '/api' ? 'text/plain' : 'text/html' }).end(pages[url]);
  });
  // Knows the site as site.test, a name that resolves nowhere else.
  proxy = await serve((req, res) => {
    if (req.headers['proxy-authorization'] !== basic('gate', 'pr0xy-word')) {
      return void res.writeHead(407, { 'proxy-authenticate': 'Basic realm="p"' }).end();
    }
    const target = new URL(req.url!);
    if (target.hostname !== 'site.test') return void res.writeHead(502).end();
    proxied.push(target.pathname);
    const { 'proxy-authorization': _, ...headers } = req.headers;
    req.pipe(request(site + target.pathname, { method: req.method!, headers }, (r) => r.pipe(res.writeHead(r.statusCode!, r.headers))));
  });
});
after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await rm(out, { recursive: true, force: true });
});

test('access goes only to the site itself and is never saved', async () => {
  await assert.rejects(mimic(site, options(), true), /401.*login/);
  visited = [];
  foreign = [];
  const logs: string[] = [];
  const { dir, manifest } = await mimic(site, options(), true, { log: (m) => logs.push(m) }, access);
  assert.ok(visited.includes('/in/'));
  assert.deepEqual(manifest.access, ['login', 'cookies', 'headers']);
  assert.ok(foreign.some((r) => r.url === '/direct.png'));
  assert.ok(
    foreign.some((r) => r.url === '/moved.png-target'),
    'the redirect was followed',
  );
  assert.deepEqual(secretsIn(JSON.stringify(foreign)), []);
  assert.deepEqual(
    visited.filter((u) => /logout|delete/.test(u)),
    [],
    'links that end the session are skipped',
  );
  assert.deepEqual(secretsIn(`${await everything(dir)}${JSON.stringify(manifest)}${logs.join()}`), []);
});

test('the browser gets into a private site without showing the access to others', async () => {
  foreign = [];
  const { dir } = await mimic(`${site}/app`, options({ render: 'browser' }), true, {}, access);
  const saved = await everything(dir);
  assert.match(saved, /From the private API/);
  assert.ok(foreign.some((r) => r.url === '/cors'));
  assert.ok(foreign.some((r) => r.url === '/moved.png-target'));
  assert.deepEqual(secretsIn(JSON.stringify(foreign) + saved), []);
});

test('uses a proxy with a login, with and without a browser', async () => {
  const gate = { ...NO_ACCESS, proxyUsername: 'gate', proxyPassword: 'pr0xy-word' };
  await assert.rejects(mimic('http://site.test/open/', options({ proxy }), true), /407.*proxy/);
  for (const render of ['http', 'browser'] as const) {
    proxied = [];
    const { dir, manifest } = await mimic('http://site.test/open/', options({ proxy, render }), true, {}, gate);
    assert.ok(proxied.includes('/open/'), render);
    assert.deepEqual(manifest.access, ['proxy login']);
    assert.deepEqual(secretsIn(await everything(dir)), []);
  }
});

test('retries, language and speed limit are applied', async () => {
  busy = 1;
  await assert.rejects(mimic(`${site}/open/busy`, options({ retries: 0 }), true), /503/);
  busy = 1;
  languages = [];
  const started = performance.now();
  await mimic(`${site}/open/busy`, options({ retries: 1, language: 'fr-FR,fr;q=0.9', bandwidth: 100 }), true);
  assert.ok(performance.now() - started > 1900, '200 KB at 100 KB/s takes about two seconds');
  assert.deepEqual([...new Set(languages)], ['fr-FR,fr;q=0.9']);
});

test('the command line takes access from flags and the environment, and does not print it', async () => {
  const run = (args: string[], env = {}) =>
    new Promise<{ code: number | null; text: string }>((done) => {
      const child = spawn(
        process.execPath,
        [path.resolve('src/cli.ts'), site, '-f', '-o', out, '--render', 'http', '--no-thumbnails', '-v', ...args],
        {
          env: { ...process.env, ...env },
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: out,
        },
      );
      let text = '';
      child.stdout.on('data', (d) => (text += d));
      child.stderr.on('data', (d) => (text += d));
      child.on('close', (code) => done({ code, text }));
    });
  const rest = ['--cookie', access.cookies, '--header', access.headers[0]!];
  const [good, inline, noPassword] = await Promise.all([
    run(['--login', 'preview', ...rest, '-o', path.join(out, 'a')], { MIMIC_PASSWORD: 'pa55-word' }),
    run(['--login', 'preview:pa55-word', ...rest, '--json', '-o', path.join(out, 'b')]),
    run(['--login', 'preview', ...rest, '-o', path.join(out, 'c')]),
  ]);
  assert.equal(good.code, 0, good.text);
  assert.equal(inline.code, 0, inline.text);
  assert.equal(noPassword.code, 1);
  assert.match(noPassword.text, /MIMIC_PASSWORD/);
  assert.deepEqual(secretsIn(good.text + inline.text + noPassword.text), []);
});

test('access is checked without repeating it', () => {
  const bad = [
    { password: 'pa55-word' },
    { cookies: 'a=pa55-word\nX: y' },
    { headers: ['pa55-word'] },
    { headers: ['Host: pa55-word'] },
    { username: 'a:pa55-word' },
    { 'pa55-word': 1 },
  ];
  for (const input of bad)
    assert.throws(
      () => validateAccess(input),
      (e: Error) => !e.message.includes('pa55-word'),
    );
  assert.throws(
    () => validate({ proxy: 'http://u:pa55-word@p.test' }),
    (e: Error) => !e.message.includes('pa55-word'),
  );
  assert.throws(() => validate({ username: 'x' }), 'access cannot be saved as a setting');
  assert.deepEqual(validate({ proxy: '', language: '' }), { proxy: '', language: '' });
});

test('trusts only the same host, never over a weaker connection', () => {
  const start = new URL('https://example.com/');
  const trusted = (url: string) => isTrusted(new URL(url), start);
  assert.ok(trusted('https://www.example.com/x'));
  for (const url of ['http://example.com/', 'https://cdn.example.com/', 'https://example.com:8443/', 'https://example.com.evil.test/']) {
    assert.equal(trusted(url), false, url);
  }
  assert.ok(isTrusted(new URL('https://example.com/'), new URL('http://example.com/')));
  for (const url of ['/logout', '/wp-login.php?action=logout', '/customer-logout/', '/sign-out', '/a/delete/3']) {
    assert.ok(isRisky(new URL(url, start)), url);
  }
  for (const url of ['/deleted-scenes', '/blog/logouts', '/removed']) assert.equal(isRisky(new URL(url, start)), false, url);
});
