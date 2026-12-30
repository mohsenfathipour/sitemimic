import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { load } from 'cheerio';
import robotsParserModule from 'robots-parser';
import { type Access, accessKinds, isPrivate, isRisky, NO_ACCESS } from './access.ts';
import { AssetStore } from './assets.ts';
import type { Options } from './config.ts';
import { type FetchedPage, Fetcher, sleep } from './fetcher.ts';
import { prettify } from './format.ts';
import { type Fingerprint, fingerprint, groupLayouts, nameLayouts, type PageKind, pageKind } from './layout.ts';
import { extractPartials, type Partial as SharedPart } from './partials.ts';
import { buildTemplate } from './template.ts';
import { canonical, inScope, looksLikePage, pageFilter, pageKey, resolve, sameSite, sectionOf, siteDir, startUrls } from './url.ts';

// The package is CommonJS and its types do not describe the default export correctly.
const robotsParser = robotsParserModule as unknown as (
  url: string,
  body: string,
) => {
  isAllowed(url: string, ua: string): boolean | undefined;
  getCrawlDelay(ua: string): number | undefined;
  getSitemaps(): string[];
};

const THUMBNAILS = '.thumbnails';
export const ROBOTS_AGENT = 'SiteMimic';

export interface Progress {
  phase: 'crawling' | 'building' | 'capturing' | 'done';
  /** Progress within the phase. While crawling, the total grows as links are found. */
  done: number;
  total: number;
  pages: number;
  assets: number;
}

export interface Hooks {
  signal?: AbortSignal;
  log?: (message: string, level: 'info' | 'warn') => void;
  progress?: (progress: Progress) => void;
}

export interface Manifest {
  source: string;
  createdAt: string;
  options: Options;
  /** Kinds of access used, such as "login". The details themselves are never saved. */
  access?: string[];
  templates: { file: string; title: string; source: string; pages: string[]; thumbnail?: string }[];
  partials: SharedPart[];
  stats: { pages: number; assets: number; bytes: number; skipped?: number };
  failedPages: { url: string; error: string }[];
  failedAssets: { url: string; error: string }[];
}

export interface Result {
  dir: string;
  manifest: Manifest;
}

interface Page extends FetchedPage {
  title: string;
  kind: PageKind;
  fingerprint: Fingerprint;
  depth: number;
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** Refuses to replace anything Site Mimic did not create. */
async function checkTarget(dir: string, force: boolean): Promise<void> {
  if (!(await exists(dir)) || !(await readdir(dir)).length) return;
  if (!(await exists(path.join(dir, 'mimic.json')))) {
    throw new Error(`${dir} already exists and was not created by Site Mimic. Move it, or choose another output folder.`);
  }
  if (!force) throw new Error(`${dir} already exists. Turn on overwrite (--force) to replace it, including any edits you made.`);
}

export async function mimic(
  input: string,
  options: Options,
  force: boolean,
  hooks: Hooks = {},
  access: Access = NO_ACCESS,
): Promise<Result> {
  const signal = hooks.signal ?? new AbortController().signal;
  const log = hooks.log ?? (() => {});
  // Private details are not tried over plain http unless the address asks for it.
  const candidates = startUrls(input).slice(0, isPrivate(access) ? 1 : undefined);
  const outRoot = path.resolve(options.out);
  // Checked now to fail fast, and again below in case the site redirects elsewhere.
  await checkTarget(path.join(outRoot, siteDir(new URL(candidates[0]!))), force);

  const fetcher = new Fetcher(options, access, new URL(candidates[0]!), signal, (m) => log(m, 'warn'));
  const temp = path.join(outRoot, `.tmp-${randomUUID()}`);
  try {
    const home = await openHome(candidates, fetcher, signal);
    const site = new URL(home.url);
    const dir = path.join(outRoot, siteDir(site));
    await checkTarget(dir, force);
    log(`Cloning ${site.href}`, 'info');
    if (!options.wholeSite && site.pathname.lastIndexOf('/') > 0) {
      log(`Staying inside ${new URL('.', site).pathname}`, 'info');
    }

    const crawl = await crawlSite(home, site, options, isPrivate(access), fetcher, signal, hooks);
    signal.throwIfAborted();

    const layouts = groupLayouts(crawl.pages, options.similarity);
    const names = nameLayouts(layouts, crawl.known);
    log(`Found ${layouts.length} layout(s) in ${crawl.pages.length} page(s)`, 'info');

    await mkdir(temp, { recursive: true });
    let done = 0;
    const report = (phase: Progress['phase']) =>
      hooks.progress?.({ phase, done, total: layouts.length, pages: crawl.pages.length, assets: assets.stats.saved });
    const assets = new AssetStore(fetcher, temp, options, () => report('building'));
    report('building');

    const linkFor = createLinker(layouts, names, crawl.aliases, site, options);
    const templates: Manifest['templates'] = [];
    const built = new Map<string, string>();
    for (const [i, { representative, members }] of layouts.entries()) {
      signal.throwIfAborted();
      const file = `${names[i]}.html`;
      built.set(file, await buildTemplate(representative, options, assets, linkFor));
      templates.push({ file, title: representative.title, source: representative.url, pages: members.map((m) => m.url) });
      log(`${file}: ${members.length} page(s), from ${representative.url}`, 'info');
      done++;
      report('building');
    }
    const { files: partFiles, partials } = extractPartials(built);
    if (partials.length) await mkdir(path.join(temp, 'partials'), { recursive: true });
    for (const [file, html] of [...built, ...partFiles]) {
      signal.throwIfAborted();
      await writeFile(path.join(temp, file), options.format ? await prettify(html, 'html') : html);
    }
    await assets.drain();
    signal.throwIfAborted();

    if (options.thumbnails) {
      done = 0;
      report('capturing');
      const shots = path.join(temp, THUMBNAILS);
      await mkdir(shots, { recursive: true });
      const thumb = (file: string) => file.replace(/html$/, 'jpg');
      await fetcher.screenshots(
        templates.map((t) => ({ from: path.join(temp, t.file), to: path.join(shots, thumb(t.file)) })),
        () => {
          done++;
          report('capturing');
        },
      );
      for (const t of templates) if (await exists(path.join(shots, thumb(t.file)))) t.thumbnail = `${THUMBNAILS}/${thumb(t.file)}`;
    }

    const { saved, bytes, skipped, failed } = assets.stats;
    if (skipped) log(`${skipped} file(s) left on the live site, as set in the options`, 'info');
    if (failed.length) log(`${failed.length} asset(s) could not be saved and still point to the live site (see mimic.json)`, 'warn');
    const manifest: Manifest = {
      source: site.href,
      createdAt: new Date().toISOString(),
      options,
      ...(accessKinds(access).length ? { access: accessKinds(access) } : {}),
      templates,
      partials,
      stats: { pages: crawl.pages.length, assets: saved, bytes, skipped },
      failedPages: crawl.failed,
      failedAssets: failed,
    };
    await writeFile(path.join(temp, 'mimic.json'), JSON.stringify(manifest, null, 2) + '\n');

    // Swapped in only now, so a failed or cancelled run leaves the old copy alone.
    await checkTarget(dir, force);
    await rm(dir, { recursive: true, force: true });
    await rename(temp, dir);
    done = layouts.length;
    report('done');
    return { dir, manifest };
  } finally {
    await fetcher.close();
    await rm(temp, { recursive: true, force: true });
  }
}

async function openHome(candidates: string[], fetcher: Fetcher, signal: AbortSignal): Promise<FetchedPage> {
  let error: unknown;
  for (const url of candidates) {
    try {
      const page = await fetcher.page(url);
      if (page) return page;
      throw new Error('Not an HTML page');
    } catch (e) {
      signal.throwIfAborted();
      error ??= e;
    }
  }
  throw new Error(`Could not open ${candidates[0]}: ${(error as Error).message}`);
}

async function crawlSite(
  home: FetchedPage,
  site: URL,
  options: Options,
  isLoggedIn: boolean,
  fetcher: Fetcher,
  signal: AbortSignal,
  hooks: Hooks,
) {
  const log = hooks.log ?? (() => {});
  const pages: Page[] = [];
  const failed: Manifest['failedPages'] = [];
  /** Every URL key that led to a page, including redirects. */
  const aliases = new Map<string, Page>();
  const seen = new Set<string>();
  const queue: { url: string; depth: number; requested?: boolean }[] = [];
  const sectionCount = new Map<string, number>();
  let active = 0;
  let attempts = 0;
  let nextSlot = 0;
  const deadline = options.maxMinutes ? Date.now() + options.maxMinutes * 60_000 : Infinity;
  const matches = pageFilter(options);
  const wanted = (url: URL) => inScope(url, site, options) && matches(url) && !(isLoggedIn && isRisky(url));

  const text = (url: string) =>
    fetcher.get(url, 10 * 1024 * 1024).then(
      (r) => (/html/i.test(r.contentType) ? '' : r.body.toString('utf8')),
      () => '',
    );
  const robotsUrl = new URL('/robots.txt', site).href;
  const robots = robotsParser(robotsUrl, await text(robotsUrl));
  signal.throwIfAborted();
  const allowed = (url: string) => {
    if (!options.respectRobots) return true;
    // Rules only cover the host they came from; undefined means "no rule applies".
    return robots.isAllowed(new URL(new URL(url).pathname + new URL(url).search, site).href, ROBOTS_AGENT) !== false;
  };
  if (!allowed(home.url)) {
    throw new Error(
      'robots.txt does not allow cloning this site. If you have permission, turn off "respect robots.txt" (--ignore-robots).',
    );
  }
  const delay = options.respectRobots
    ? Math.max(options.delay, Math.min((robots.getCrawlDelay(ROBOTS_AGENT) ?? 0) * 1000, 30_000))
    : options.delay;

  const enqueue = (url: URL, depth: number) => {
    if (depth > options.maxDepth || queue.length >= 20_000) return;
    if (!wanted(url) || !looksLikePage(url)) return;
    const href = canonical(sameScheme(url));
    const key = pageKey(href);
    if (seen.has(key)) return;
    seen.add(key);
    if (allowed(href)) queue.push({ url: href, depth });
  };

  /** Some sites still link or redirect to http:// on the same host; treat it as one site. */
  const sameScheme = (href: string | URL) => {
    const url = new URL(href);
    if (url.host === site.host) url.protocol = site.protocol;
    return url;
  };

  const add = (result: FetchedPage, requested: string, depth: number) => {
    const fetched = { ...result, url: sameScheme(result.url).href };
    const key = pageKey(fetched.url);
    const known = aliases.get(key);
    if (known) {
      aliases.set(pageKey(requested), known);
      return;
    }
    const $ = load(fetched.html);
    const page: Page = {
      ...fetched,
      depth,
      title: $('title').first().text().trim(),
      kind: pageKind($),
      fingerprint: fingerprint($),
    };
    pages.push(page);
    seen.add(key);
    aliases.set(key, page).set(pageKey(requested), page);
    const base = resolve($('base[href]').attr('href'), fetched.url)?.href ?? fetched.url;
    $('a[href], area[href]').each((_, el) => {
      const url = resolve($(el).attr('href'), base);
      if (url) enqueue(url, depth + 1);
    });
    log(`Fetched ${fetched.url}${fetched.rendered ? ' (browser)' : ''}`, 'info');
    hooks.progress?.({
      phase: 'crawling',
      done: pages.length,
      total: Math.min(options.maxPages, pages.length + active + queue.length),
      pages: pages.length,
      assets: 0,
    });
  };

  /** Takes the next URL from the least-visited section, so 1,000 blog posts cannot crowd out other layouts. */
  const take = () => {
    let best = 0;
    let bestScore = Infinity;
    for (const [i, item] of queue.entries()) {
      const score = item.requested ? -1 : (sectionCount.get(sectionOf(item.url)) ?? 0) * 100 + item.depth;
      if (score < bestScore) {
        best = i;
        bestScore = score;
      }
    }
    const [item] = queue.splice(best, 1);
    const section = sectionOf(item!.url);
    sectionCount.set(section, (sectionCount.get(section) ?? 0) + 1);
    return item!;
  };

  // Read first, so a mistake here is reported before any crawling.
  const requested = options.alsoVisit.map((address) => {
    const text = address.trim();
    const url = resolve(/^[a-z\d.-]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(text) ? `${site.protocol}//${text}` : text, site.href);
    if (!url || !sameSite(url, site, options.subdomains)) throw new Error(`Extra page is not on ${site.host}: ${address}`);
    return canonical(sameScheme(url));
  });

  add(home, home.url, 0);
  for (const url of requested) {
    if (aliases.has(pageKey(url))) continue;
    seen.add(pageKey(url));
    const waiting = queue.find((item) => pageKey(item.url) === pageKey(url));
    if (waiting) waiting.requested = true;
    else if (allowed(url)) queue.push({ url, depth: 0, requested: true });
    else log(`robots.txt does not allow ${url}`, 'warn');
  }
  const sitemaps = robots.getSitemaps();
  for (const url of await readSitemaps(sitemaps.length ? sitemaps : [new URL('/sitemap.xml', site).href], text)) {
    const parsed = resolve(url, site.href);
    if (parsed) enqueue(parsed, 1);
  }

  const maxAttempts = options.maxPages * 2 + 20;
  const worker = async () => {
    for (;;) {
      signal.throwIfAborted();
      if (pages.length >= options.maxPages || attempts >= maxAttempts || Date.now() >= deadline) return;
      if (!queue.length || pages.length + active >= options.maxPages) {
        if (!active) return;
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      const { url, depth, requested } = take();
      active++;
      attempts++;
      try {
        const now = Date.now();
        const slot = Math.max(now, nextSlot);
        nextSlot = slot + delay;
        if (slot > now) await sleep(slot - now, signal);
        const page = await fetcher.page(url);
        if (!page) continue;
        const target = new URL(page.url);
        if (requested ? sameSite(target, site, options.subdomains) : wanted(target)) add(page, url, depth);
      } catch (e) {
        signal.throwIfAborted();
        failed.push({ url, error: (e as Error).message });
        log(`Skipped ${url}: ${(e as Error).message}`, 'warn');
      } finally {
        active--;
      }
    }
  };
  await Promise.all(Array.from({ length: options.concurrency }, worker));
  if (Date.now() >= deadline) log(`Time limit reached after ${pages.length} page(s)`, 'warn');
  else if (queue.length) log(`Page limit reached with ${queue.length} URL(s) left`, 'info');
  // Parallel fetches finish in any order; sorting makes results repeatable.
  const [first, ...rest] = pages;
  rest.sort((a, b) => a.depth - b.depth || (a.url < b.url ? -1 : 1));
  return { pages: [first!, ...rest], aliases, failed, known: [...seen].map((key) => `${site.protocol}//${key}`) };
}

async function readSitemaps(urls: string[], text: (url: string) => Promise<string>): Promise<string[]> {
  const found: string[] = [];
  const todo = urls.slice(0, 10);
  for (let i = 0; i < todo.length && i < 20 && found.length < 10_000; i++) {
    const $ = load(await text(todo[i]!), { xml: true });
    $('sitemap > loc').each((_, el) => void todo.push($(el).text().trim()));
    $('url > loc').each((_, el) => void found.push($(el).text().trim()));
  }
  return found.slice(0, 10_000);
}

/**
 * The template nearly all visited pages of a section use, if there is one. A folder
 * of different designs says nothing about the pages that were not visited.
 */
function usualTemplate(counts: Map<string, number> | undefined): string | undefined {
  if (!counts) return undefined;
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  return total < 2 ? undefined : [...counts].find(([, n]) => n / total >= 0.8)?.[0];
}

/**
 * Maps a link to the template that stands in for its target. A page that was not
 * visited uses its siblings' template when they agree on one, and "#" otherwise.
 * Returns null for links that leave the clone.
 */
function createLinker(
  layouts: { members: Page[] }[],
  names: string[],
  aliases: Map<string, Page>,
  site: URL,
  options: Options,
): (url: URL) => string | null {
  const fileOf = new Map<Page, string>();
  const bySection = new Map<string, Map<string, number>>();
  layouts.forEach(({ members }, i) => {
    const file = `${names[i]}.html`;
    for (const page of members) {
      fileOf.set(page, file);
      if (i === 0) continue;
      const section = sectionOf(page.url);
      const counts = bySection.get(section) ?? new Map<string, number>();
      counts.set(file, (counts.get(file) ?? 0) + 1);
      bySection.set(section, counts);
    }
  });
  return (url) => {
    const page = aliases.get(pageKey(url.href));
    if (page) return fileOf.get(page)! + url.hash;
    if (!inScope(url, site, options) || !looksLikePage(url)) return null;
    return usualTemplate(bySection.get(sectionOf(canonical(url)))) ?? '#';
  };
}
