// Drives the packaged app: starts it, clones a small site in it, and checks the result.
// Usage: node smoke.js [folder of the build] [screenshot file]
import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { _electron } from '../node_modules/playwright/index.mjs';

const release = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, 'release'));
const folders = await readdir(release);
const unpacked = folders.find((f) =>
  (process.platform === 'darwin' ? /^mac/ : process.platform === 'win32' ? /^win.*unpacked$/ : /^linux.*unpacked$/).test(f),
);
const program = { darwin: 'Site Mimic.app/Contents/MacOS/Site Mimic', win32: 'Site Mimic.exe', linux: 'sitemimic' }[process.platform];

const text = (word) => `<p>${`Some ${word} words that fill the page. `.repeat(8)}</p>`;
const pages = {
  '/': `<title>Smoke</title><h1>Home</h1>${text('first')}<a href="/about">About</a><script type="module" src="/main.js"></script>`,
  '/about': `<title>About</title><h1>About</h1>${text('other')}<a href="/">Home</a>`,
};
const site = createServer((req, res) => {
  if (req.url === '/main.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end('import("./later.js")');
  if (req.url === '/later.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end('document.body.dataset.done = 1');
  if (!pages[req.url]) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html' }).end(pages[req.url]);
});
await new Promise((done) => site.listen(0, '127.0.0.1', done));

const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'site-mimic-app-')));
const clones = path.join(temp, 'Clones');
const app = await _electron.launch({
  executablePath: path.join(release, unpacked, program),
  args: [`--user-data-dir=${path.join(temp, 'data')}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])],
  env: { ...process.env, SITE_MIMIC_FOLDER: clones },
  timeout: 60_000,
});
try {
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), path.join(temp, 'data'));
  const page = await app.firstWindow({ timeout: 60_000 });
  page.setDefaultTimeout(60_000);
  await page.click('text=New clone');
  await page.fill('#url', `127.0.0.1:${site.address().port}`);
  await page.fill('#name', 'Smoke test');
  await page.click('.card:has-text("Every page")');
  await page.click('text=Start clone');
  await page.click('text=View pages');
  await page.waitForSelector('text=Open folder');
  if (process.argv[3]) await page.screenshot({ path: process.argv[3] });
  const dir = path.join(clones, 'smoke-test');
  const manifest = JSON.parse(await readFile(path.join(dir, 'mimic.json'), 'utf8'));
  assert.equal(manifest.stats.pages, 2);
  assert.deepEqual(manifest.failedAssets, []);
  await access(path.join(dir, 'assets/js/later.js'));
  assert.match(await readFile(path.join(dir, 'index.html'), 'utf8'), /main\.bundle-\w+\.js/, 'esbuild runs inside the app');
  console.log(
    `OK: ${process.platform} ${process.arch}, version ${await app.evaluate(({ app }) => app.getVersion())}, thumbnail: ${manifest.templates[0].thumbnail ?? 'none'}`,
  );
} finally {
  await app.close();
  site.close();
  site.closeAllConnections();
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
