// The panel's server and the clone engine, in a process of their own so that the window stays responsive.
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { DEFAULTS } from '../dist/config.js';
import { BROWSER, hasBrowser } from '../dist/fetcher.js';
import { startPanel } from '../dist/server.js';

DEFAULTS.out = process.env.SITE_MIMIC_FOLDER;
BROWSER.hint = 'No browser was found. Install Google Chrome, or choose Help > Download a Browser';

// esbuild starts a program, which cannot run from inside the app's archive.
const name = process.platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild';
const esbuild = path
  .join(import.meta.dirname, '../node_modules/@esbuild', `${process.platform}-${process.arch}`, name)
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
if (existsSync(esbuild)) process.env.ESBUILD_BINARY_PATH = esbuild;

const isFree = (port) =>
  new Promise((done) => {
    const server = createServer().once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });

/** The preview uses the next port. The first choice differs from the command line's, so both can run. */
async function freePort() {
  for (let port = 4331; port < 65_000; port += 2) {
    if ((await isFree(port)) && (await isFree(port + 1))) return port;
  }
  throw new Error('No free port was found');
}

process.parentPort.on('message', async ({ data }) => {
  if (data === 'has-browser') process.parentPort.postMessage({ hasBrowser: await hasBrowser() });
});
try {
  process.parentPort.postMessage({ url: await startPanel(await freePort()) });
} catch (e) {
  process.parentPort.postMessage({ error: e.message });
}
