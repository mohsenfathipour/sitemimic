import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import path from 'node:path';
import { type Access, accessKinds, validateAccess } from './access.ts';
import { DEFAULTS, loadConfig, type Options, RANGES, saveConfig, VERSION, validate } from './config.ts';
import { describeStop, type Manifest, mimic, type Progress } from './engine.ts';
import { openFolder } from './open.ts';
import { deleteSite, getSite, listSites, zipSite } from './sites.ts';
import { discardUnfinished, listUnfinished, projectDir } from './store.ts';

const PANEL_DIR = path.join(import.meta.dirname, '..', 'panel');
const PANEL_FILES: Record<string, string> = {
  '/': 'index.html',
  '/app.css': 'app.css',
  '/app.js': 'app.js',
  '/manifest.json': 'manifest.json',
  '/icons/mark.svg': 'icons/mark.svg',
  '/icons/favicon.svg': 'icons/favicon.svg',
  '/icons/icon.svg': 'icons/icon.svg',
  '/icons/icon-1024.png': 'icons/icon-1024.png',
};
const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
};

interface Job {
  id: string;
  url: string;
  options: Options;
  /** Kinds of access used. The details stay out of the job, which the panel can read. */
  access: string[];
  status: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  progress: Progress;
  logs: { level: string; message: string }[];
  error?: string;
  /** Name of a stopped run of this site, which matches one in the list of unfinished runs. */
  name: string;
  /** Folder name of the finished clone. */
  site?: string;
  /** What the run left out, in a sentence. */
  notice?: string;
  stats?: Manifest['stats'];
  traps?: Manifest['traps'];
}

class BadRequest extends Error {}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new BadRequest('Bad path');
  }
}

/** A fingerprint of the program's files, to notice an update while the panel is running. */
async function fingerprint(dir: string): Promise<string> {
  const hash = createHash('sha256');
  for (const file of (await readdir(dir)).filter((f) => /\.[jt]s$/.test(f)).sort()) {
    hash.update(`${file}\0`).update(await readFile(path.join(dir, file)));
  }
  return hash.digest('hex');
}

/** Starts the panel and, on the next port, a preview server for finished clones. */
export async function startPanel(port: number, codeDir = import.meta.dirname, showFolder = openFolder): Promise<string> {
  const startedWith = await fingerprint(codeDir);
  // Files can be missing for a moment during an update.
  const isOutdated = async () => (await fingerprint(codeDir).catch(() => '')) !== startedWith;
  const jobs = new Map<string, { job: Job; abort: AbortController; key: string }>();
  const previewOrigin = `http://127.0.0.1:${port + 1}`;

  const startJob = async (body: any): Promise<Job> => {
    if (typeof body?.url !== 'string' || !body.url.trim()) throw new BadRequest('Enter a site address');
    let key: string;
    let overrides: Partial<Options>;
    let access: Access;
    try {
      overrides = validate(body.options ?? {});
      key = projectDir(body.url, overrides.name ?? '');
      access = validateAccess(body.access ?? {});
    } catch (e) {
      throw new BadRequest((e as Error).message);
    }
    const options = { ...(await loadConfig()), name: '', ...overrides };
    if ([...jobs.values()].some((j) => j.key === key && j.job.status === 'running')) {
      throw new BadRequest(`${key} is already being cloned`);
    }
    const job: Job = {
      id: randomUUID(),
      url: body.url.trim(),
      name: key,
      options,
      access: accessKinds(access),
      status: 'running',
      startedAt: new Date().toISOString(),
      progress: {
        phase: 'crawling',
        done: 0,
        total: 0,
        pages: 0,
        found: 0,
        failed: 0,
        duplicates: 0,
        assets: 0,
        bytes: 0,
        perMinute: null,
        secondsLeft: null,
      },
      logs: [],
    };
    const abort = new AbortController();
    jobs.set(job.id, { job, abort, key });
    const finished = [...jobs.values()].filter((j) => j.job.status !== 'running');
    for (const old of finished.slice(0, -20)) jobs.delete(old.job.id);

    mimic(
      job.url,
      options,
      body.force === true,
      {
        signal: abort.signal,
        log: (message, level) => {
          job.logs.push({ message, level });
          if (job.logs.length > 300) job.logs.shift();
        },
        progress: (p) => void (job.progress = p),
      },
      access,
      body.resume === true,
    )
      .finally(() => (job.finishedAt = new Date().toISOString()))
      .then(
        ({ dir, manifest }) => {
          job.stats = manifest.stats;
          job.traps = manifest.traps;
          job.notice = describeStop(manifest.stats, options) ?? undefined;
          job.site = path.basename(dir);
          job.status = 'done';
        },
        (e: Error) => {
          job.status = abort.signal.aborted ? 'cancelled' : 'failed';
          job.error = e.message;
        },
      );
    return job;
  };

  const outRoot = async () => path.resolve((await loadConfig()).out);
  const summaries = async () =>
    (await listSites(await outRoot())).map(({ name, manifest: m }) => ({
      name,
      title: m.options?.name || name,
      source: m.source,
      createdAt: m.createdAt,
      stats: m.stats,
      templates: m.templates.length,
      save: m.options?.save ?? 'templates',
      problems: m.failedAssets.length + m.failedPages.length,
      thumbnail: m.templates[0]?.thumbnail,
    }));

  const panel: RequestListener = async (req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${pathname}`;
    const asset = req.method === 'GET' ? PANEL_FILES[pathname] : undefined;
    if (asset) {
      res.setHeader(
        'content-security-policy',
        `default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; frame-src ${previewOrigin}; img-src 'self' data: ${previewOrigin}; base-uri 'none'; frame-ancestors 'none'`,
      );
      return send(res, 200, await readFile(path.join(PANEL_DIR, asset)), MIME[path.extname(asset).slice(1)]!);
    }
    if (route === 'GET /api/state') {
      const [sites, unfinished, outdated] = await Promise.all([summaries(), listUnfinished(await outRoot()), isOutdated()]);
      return json(res, 200, { jobs: [...jobs.values()].map((j) => j.job).reverse(), sites, unfinished, previewOrigin, outdated });
    }
    if (route === 'GET /api/config')
      return json(res, 200, { config: await loadConfig(), defaults: DEFAULTS, ranges: RANGES, version: VERSION, out: await outRoot() });
    if (route === 'PUT /api/config') {
      const body = await readJson(req);
      let options: Partial<Options>;
      try {
        options = validate(body);
      } catch (e) {
        throw new BadRequest((e as Error).message);
      }
      const config = { ...(await loadConfig()), ...options };
      await saveConfig(config);
      return json(res, 200, { config });
    }
    if (route === 'POST /api/jobs') return json(res, 201, await startJob(await readJson(req)));
    const cancel = /^POST \/api\/jobs\/([\w-]+)\/cancel$/.exec(route);
    if (cancel) {
      const entry = jobs.get(cancel[1]!);
      if (!entry) return json(res, 404, { error: 'No such job' });
      entry.abort.abort(new Error('Cancelled'));
      return json(res, 200, entry.job);
    }
    const discard = /^DELETE \/api\/unfinished\/([^/]+)$/.exec(route);
    if (discard) {
      return (await discardUnfinished(await outRoot(), decode(discard[1]!)))
        ? json(res, 200, {})
        : json(res, 404, { error: 'No such run' });
    }
    const siteRoute = /^(GET|DELETE|POST) \/api\/sites\/([^/]+)(\/zip|\/open)?$/.exec(route);
    if (siteRoute) {
      const [, method, encoded, action] = siteRoute as unknown as [string, string, string, string?];
      const name = decode(encoded);
      const site = await getSite(await outRoot(), name);
      if (!site) return json(res, 404, { error: 'No such site' });
      if (method === 'POST' && action === '/open') {
        await showFolder(site.dir, 'mimic.json');
        return json(res, 200, {});
      }
      if (method === 'DELETE' && !action) {
        if ([...jobs.values()].some((j) => j.key === name && j.job.status === 'running')) throw new BadRequest(`${name} is being cloned`);
        await deleteSite(await outRoot(), name);
        return json(res, 200, {});
      }
      if (method === 'GET' && action === '/zip') {
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}.zip"; filename*=UTF-8''${encodeURIComponent(name)}.zip`,
        });
        return zipSite(site, res);
      }
      if (method === 'GET' && !action) return json(res, 200, { ...site, notice: describeStop(site.manifest.stats, site.manifest.options) });
    }
    json(res, 404, { error: 'Not found' });
  };

  const preview: RequestListener = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Read only' });
    const root = await outRoot();
    let relative: string;
    try {
      relative = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    } catch {
      throw new BadRequest('Bad path');
    }
    const file = path.join(root, relative);
    if (relative.includes('\0') || !file.startsWith(root + path.sep)) return json(res, 404, { error: 'Not found' });
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream',
      'content-length': info.size,
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') return void res.end();
    createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
  };

  await listen(preview, port + 1);
  await listen(panel, port);
  return `http://127.0.0.1:${port}`;
}

function listen(handler: RequestListener, port: number): Promise<void> {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const server = createServer(async (req, res) => {
    // The Host check stops DNS rebinding; the Origin check stops other websites,
    // and cloned pages in the preview, from driving the panel.
    const origin = req.headers.origin;
    const foreign = origin !== undefined && !hosts.some((h) => origin === `http://${h}`);
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    if (!hosts.includes(req.headers.host ?? '') || (foreign && !readOnly)) return json(res, 403, { error: 'Forbidden' });
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      await handler(req, res);
    } catch (e) {
      if (res.headersSent) res.destroy();
      else json(res, e instanceof BadRequest ? 400 : 500, { error: (e as Error).message });
    }
  });
  return new Promise((done, fail) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      fail(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use. Choose another with --port.`) : e),
    );
    server.listen(port, '127.0.0.1', done);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new BadRequest('Send JSON');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 100_000) throw new BadRequest('Request too large');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest('Invalid JSON');
  }
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
}
const json = (res: ServerResponse, status: number, data: unknown) => send(res, status, JSON.stringify(data), 'application/json');
